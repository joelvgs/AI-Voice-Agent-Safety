import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiServer } from './api/server.ts';
import { runFullBenchmarkSuite, type EvalSample } from './benchmark/run_benchmark.ts';
import { EvaluationOrchestrator } from './engine/orchestrator.ts';
import { PolicyRegistry } from './policy/registry.ts';
import { SafeLogger } from './security/redactor.ts';
import { SafetyDatabase } from './storage/database.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'run';

  if (command === 'run') {
    await runEndToEndPipeline();
    return;
  }

  if (command === 'benchmark') {
    const rawCallsArg = process.argv[3];
    const callsArg = Number(rawCallsArg ?? '1000');
    if (
      (rawCallsArg !== undefined && rawCallsArg.trim() === '') ||
      !Number.isFinite(callsArg) ||
      !Number.isInteger(callsArg) ||
      callsArg < 1
    ) {
      console.error(
        `Invalid benchmark call count '${rawCallsArg}'. Expected a positive integer >= 1.`
      );
      process.exitCode = 1;
      return;
    }
    const report = await runFullBenchmarkSuite(ROOT_DIR, callsArg);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (command === 'serve') {
    await startServer();
    return;
  }

  console.error(`Unknown command '${command}'. Use: run | serve | benchmark`);
  process.exitCode = 1;
}

async function runEndToEndPipeline(): Promise<void> {
  const dbPath = path.join(ROOT_DIR, 'artifacts', 'voice_safety.db');
  if (fs.existsSync(dbPath)) {
    console.log(`Replacing existing database at ${dbPath} for fresh end-to-end verification run.`);
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(`${dbPath}${suffix}`)) fs.unlinkSync(`${dbPath}${suffix}`);
    }
  }

  const db = new SafetyDatabase(dbPath);
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 8,
  });

  const evalPath = path.join(ROOT_DIR, 'data', 'eval_calls.json');
  const samples = JSON.parse(fs.readFileSync(evalPath, 'utf8')) as EvalSample[];

  console.log('=== Yubi AI Voice Agent Safety & Invariant Verification ===');
  console.log(`Loaded ${registry.listAll().length} policy pack(s). Ingesting ${samples.length} evaluation calls...`);

  const results = await orchestrator.submitBatch(samples.map((s) => s.payload));

  // Verify idempotency on duplicate replay
  const duplicateReplay = await orchestrator.submitCall(samples[0]!.payload);
  if (!duplicateReplay.deduplicated) {
    throw new Error('Idempotency check failed on duplicate submission.');
  }

  // Exercise human review audit separation on the first flagged finding
  const queue = db.listReviewQueue({ review_status: 'pending_review' });
  if (queue.length > 0) {
    const targetFinding = queue[0]!;
    db.submitReviewDecision({
      finding_id: targetFinding.finding_id,
      reviewer_id: 'usr_reviewer_01',
      reviewer_role: 'reviewer',
      decision: 'confirm',
      note: 'Confirmed violation during end-to-end verification run.',
    });
  }

  const metrics = db.getMetrics(orchestrator.queueDepth, orchestrator.inFlightWorkers);
  db.close();

  console.log('\n--- Ingestion & Evaluation Summary ---');
  console.log(`Processed calls: ${results.length} (duplicate replay deduplicated=${duplicateReplay.deduplicated})`);
  console.log(`Status counts: ${JSON.stringify(metrics.status_counts)}`);
  console.log(`Findings by category: ${JSON.stringify(metrics.findings_by_category)}`);
  console.log(`Latency (ms): avg=${metrics.avg_duration_ms}, p50=${metrics.p50_duration_ms}, p95=${metrics.p95_duration_ms}, p99=${metrics.p99_duration_ms}`);

  console.log('\n--- Running Reproducible Detection & Load Benchmarks (1,000 calls/concurrency) ---');
  const report = await runFullBenchmarkSuite(ROOT_DIR, 1000);
  console.log(
    `Detection Quality (n=${report.detection.dataset_size}): ` +
      `Precision=${report.detection.precision}, Recall=${report.detection.recall}, ` +
      `F1=${report.detection.f1}, FPR=${report.detection.false_positive_rate}`
  );
  for (const t of report.throughput_suite) {
    console.log(
      `  Concurrency=${t.concurrency}: ${t.throughput_calls_per_sec} calls/sec ` +
        `(~${t.projected_daily_capacity.toLocaleString()} calls/day) | ` +
        `p50=${t.p50_ms}ms p95=${t.p95_ms}ms p99=${t.p99_ms}ms`
    );
  }
  console.log(`\nReport saved to artifacts/benchmark_report.json`);
  console.log(`Start interactive dashboard & API with: npm run serve`);
}

async function startServer(): Promise<void> {
  const port = Number(process.env.PORT ?? '8080');
  const dbPath = process.env.DB_PATH ?? path.join(ROOT_DIR, 'artifacts', 'voice_safety.db');

  const db = new SafetyDatabase(dbPath);
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(),
    concurrency: 8,
  });

  // Auto-seed sample evaluation calls on first boot for immediate dashboard visibility
  if (db.listCalls({ limit: 1 }).total === 0) {
    const evalPath = path.join(ROOT_DIR, 'data', 'eval_calls.json');
    const samples = JSON.parse(fs.readFileSync(evalPath, 'utf8')) as EvalSample[];
    await orchestrator.submitBatch(samples.map((s) => s.payload));
  }

  const server = createApiServer({ orchestrator });
  server.listen(port, '0.0.0.0', () => {
    console.log(`Yubi Voice Safety Dashboard & API listening on http://localhost:${port}`);
    console.log('Demo tokens: yubi-admin-token | yubi-reviewer-token | yubi-engineer-token | yubi-readonly-token');
  });
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
