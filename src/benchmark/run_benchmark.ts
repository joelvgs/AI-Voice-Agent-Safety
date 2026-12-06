import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ValidationError } from '../domain/errors.ts';
import type { CallSubmissionInput, EvaluationOutcome } from '../domain/types.ts';
import { EvaluationOrchestrator } from '../engine/orchestrator.ts';
import { PolicyRegistry } from '../policy/registry.ts';
import { SafeLogger } from '../security/redactor.ts';
import { SafetyDatabase } from '../storage/database.ts';

export interface EvalSample {
  expected_outcome: EvaluationOutcome;
  expected_categories: string[];
  payload: CallSubmissionInput;
}

export interface CategoryMetrics {
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
}

export interface DetectionReport {
  dataset_size: number;
  accuracy: number;
  precision: number;
  recall: number;
  f1: number;
  false_positive_rate: number;
  confusion: { tp: number; fp: number; tn: number; fn: number };
  per_category: Record<string, CategoryMetrics>;
  mismatches: Array<{
    call_id: string;
    expected: EvaluationOutcome;
    actual: EvaluationOutcome;
    expected_categories: string[];
    actual_categories: string[];
  }>;
}

export interface ConcurrencyBenchmarkResult {
  concurrency: number;
  total_calls: number;
  wall_time_ms: number;
  throughput_calls_per_sec: number;
  projected_daily_capacity: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  max_ms: number;
  avg_stage_ms: {
    normalize: number;
    deterministic: number;
    semantic: number;
    aggregate: number;
    persist: number;
  };
  heap_delta_mb: number;
}

export interface FullBenchmarkReport {
  generated_at: string;
  environment: {
    node_version: string;
    platform: string;
    arch: string;
    cpu_count: number;
    cpu_model: string;
    total_memory_gb: number;
    storage_mode: string;
  };
  detection: DetectionReport;
  throughput_suite: ConcurrencyBenchmarkResult[];
}

export async function runDetectionEvaluation(
  evalDatasetPath: string,
  policiesDir: string
): Promise<DetectionReport> {
  const samples = JSON.parse(fs.readFileSync(evalDatasetPath, 'utf8')) as EvalSample[];
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(policiesDir);
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 4,
  });

  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let exactMatches = 0;
  const catStats = new Map<string, { tp: number; fp: number; fn: number }>();
  const mismatches: DetectionReport['mismatches'] = [];

  const ensureCat = (cat: string) => {
    let entry = catStats.get(cat);
    if (!entry) {
      entry = { tp: 0, fp: 0, fn: 0 };
      catStats.set(cat, entry);
    }
    return entry;
  };

  for (const sample of samples) {
    const res = await orchestrator.submitCall(sample.payload);
    const actualOutcome = res.evaluation?.overall_result ?? res.call.processing_status;
    const actualCats = Array.from(new Set(res.findings.map((f) => f.category)));

    if (actualOutcome === sample.expected_outcome) {
      exactMatches++;
    } else {
      mismatches.push({
        call_id: sample.payload.call_id,
        expected: sample.expected_outcome,
        actual: actualOutcome as EvaluationOutcome,
        expected_categories: sample.expected_categories,
        actual_categories: actualCats,
      });
    }

    const expectedPositive = sample.expected_outcome !== 'compliant';
    const actualPositive = actualOutcome !== 'compliant';
    if (expectedPositive && actualPositive) tp++;
    else if (!expectedPositive && actualPositive) fp++;
    else if (!expectedPositive && !actualPositive) tn++;
    else fn++;

    const expSet = new Set(sample.expected_categories);
    const actSet = new Set(actualCats);
    for (const c of expSet) {
      const s = ensureCat(c);
      if (actSet.has(c)) s.tp++;
      else s.fn++;
    }
    for (const c of actSet) {
      if (!expSet.has(c)) {
        ensureCat(c).fp++;
      }
    }
  }

  db.close();

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : 0;

  const perCategory: Record<string, CategoryMetrics> = {};
  for (const [cat, s] of catStats.entries()) {
    const p = s.tp + s.fp > 0 ? s.tp / (s.tp + s.fp) : 1;
    const r = s.tp + s.fn > 0 ? s.tp / (s.tp + s.fn) : 1;
    const cf1 = p + r > 0 ? (2 * p * r) / (p + r) : 0;
    perCategory[cat] = {
      tp: s.tp,
      fp: s.fp,
      fn: s.fn,
      precision: round4(p),
      recall: round4(r),
      f1: round4(cf1),
    };
  }

  return {
    dataset_size: samples.length,
    accuracy: round4(exactMatches / Math.max(1, samples.length)),
    precision: round4(precision),
    recall: round4(recall),
    f1: round4(f1),
    false_positive_rate: round4(fpr),
    confusion: { tp, fp, tn, fn },
    per_category: perCategory,
    mismatches,
  };
}

export async function runThroughputBenchmark(
  evalDatasetPath: string,
  policiesDir: string,
  callsPerRun = 1000,
  concurrencyLevels = [1, 4, 8, 16]
): Promise<ConcurrencyBenchmarkResult[]> {
  assertValidCallsPerRun(callsPerRun);
  const templates = JSON.parse(fs.readFileSync(evalDatasetPath, 'utf8')) as EvalSample[];
  const results: ConcurrencyBenchmarkResult[] = [];

  for (const concurrency of concurrencyLevels) {
    const tmpDbPath = path.join(os.tmpdir(), `yubi_bench_${Date.now()}_c${concurrency}.db`);
    let db: SafetyDatabase | undefined;
    try {
      db = new SafetyDatabase(tmpDbPath);
      const registry = new PolicyRegistry();
      registry.loadFromDirectory(policiesDir);
      const orchestrator = new EvaluationOrchestrator({
        db,
        policyRegistry: registry,
        logger: new SafeLogger(true),
        concurrency,
        maxQueueDepth: callsPerRun + 100,
      });

      const payloads: CallSubmissionInput[] = [];
      for (let i = 0; i < callsPerRun; i++) {
        const tpl = templates[i % templates.length]!.payload;
        payloads.push({
          ...tpl,
          call_id: `bench_c${concurrency}_${i}`,
        });
      }

      const heapBefore = process.memoryUsage().heapUsed;
      const latencies: number[] = [];
      let sumNorm = 0;
      let sumDet = 0;
      let sumSem = 0;
      let sumAgg = 0;
      let sumPersist = 0;

      const wallStart = performance.now();
      const outcomes = await Promise.all(
        payloads.map(async (p) => {
          const callStart = performance.now();
          const res = await orchestrator.submitCall(p);
          latencies.push(performance.now() - callStart);
          return res;
        })
      );
      const wallTimeMs = performance.now() - wallStart;
      const heapAfter = process.memoryUsage().heapUsed;

      for (const o of outcomes) {
        if (o.evaluation) {
          sumNorm += o.evaluation.stage_timings.normalize_ms;
          sumDet += o.evaluation.stage_timings.deterministic_ms;
          sumSem += o.evaluation.stage_timings.semantic_ms;
          sumAgg += o.evaluation.stage_timings.aggregate_ms;
          sumPersist += o.evaluation.stage_timings.persist_ms;
        }
      }

      latencies.sort((a, b) => a - b);
      const throughput = callsPerRun / (wallTimeMs / 1000);
      results.push({
        concurrency,
        total_calls: callsPerRun,
        wall_time_ms: round2(wallTimeMs),
        throughput_calls_per_sec: round2(throughput),
        projected_daily_capacity: Math.round(throughput * 86_400),
        p50_ms: round3(pct(latencies, 0.5)),
        p95_ms: round3(pct(latencies, 0.95)),
        p99_ms: round3(pct(latencies, 0.99)),
        max_ms: round3(latencies[latencies.length - 1] ?? 0),
        avg_stage_ms: {
          normalize: round3(sumNorm / callsPerRun),
          deterministic: round3(sumDet / callsPerRun),
          semantic: round3(sumSem / callsPerRun),
          aggregate: round3(sumAgg / callsPerRun),
          persist: round3(sumPersist / callsPerRun),
        },
        heap_delta_mb: round2((heapAfter - heapBefore) / (1024 * 1024)),
      });
    } finally {
      try {
        db?.close();
      } finally {
        for (const suffix of ['', '-wal', '-shm']) {
          const f = `${tmpDbPath}${suffix}`;
          if (fs.existsSync(f)) fs.unlinkSync(f);
        }
      }
    }
  }

  return results;
}

export async function runFullBenchmarkSuite(
  rootDir: string,
  callsPerRun = 1000
): Promise<FullBenchmarkReport> {
  assertValidCallsPerRun(callsPerRun);
  const evalPath = path.join(rootDir, 'data', 'eval_calls.json');
  const policiesDir = path.join(rootDir, 'policies');

  const detection = await runDetectionEvaluation(evalPath, policiesDir);
  const throughputSuite = await runThroughputBenchmark(evalPath, policiesDir, callsPerRun);

  const cpus = os.cpus();
  const report: FullBenchmarkReport = {
    generated_at: new Date().toISOString(),
    environment: {
      node_version: process.version,
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      cpu_count: cpus.length,
      cpu_model: cpus[0]?.model ?? 'unknown',
      total_memory_gb: round2(os.totalmem() / (1024 ** 3)),
      storage_mode: 'SQLite WAL (disk-backed temp file)',
    },
    detection,
    throughput_suite: throughputSuite,
  };

  const outDir = path.join(rootDir, 'artifacts');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'benchmark_report.json'),
    JSON.stringify(report, null, 2),
    'utf8'
  );

  return report;
}

function assertValidCallsPerRun(callsPerRun: number): void {
  if (!Number.isFinite(callsPerRun) || !Number.isInteger(callsPerRun) || callsPerRun < 1) {
    throw new ValidationError('callsPerRun must be a positive integer.');
  }
}

function pct(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return sorted[idx] ?? 0;
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}
function round3(n: number): number {
  return Number(n.toFixed(3));
}
function round4(n: number): number {
  return Number(n.toFixed(4));
}
