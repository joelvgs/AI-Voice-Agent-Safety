import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { stableStringify } from '../domain/canonical.ts';
import { ConflictError, NotFoundError, QueueSaturatedError } from '../domain/errors.ts';
import {
  EVALUATOR_VERSION,
  type AuthPrincipal,
  type CallRecord,
  type CallSubmissionInput,
  type EvaluationRecord,
  type FindingRecord,
  type ProcessingStatus,
  type RuleCheckResult,
  type StageTimingsMs,
} from '../domain/types.ts';
import { normalizeTranscript } from '../ingestion/normalizer.ts';
import { validateCallSubmission } from '../ingestion/validator.ts';
import { PolicyRegistry } from '../policy/registry.ts';
import { SafeLogger } from '../security/redactor.ts';
import { SafetyDatabase } from '../storage/database.ts';
import { BoundedWorkerPool } from '../queue/worker_pool.ts';
import { aggregateResults } from './aggregator.ts';
import { evaluateDeterministicRules } from './invariant_engine.ts';
import {
  CalibratedRiskSemanticAdapter,
  runSemanticCheckWithTimeout,
  type SemanticAdapter,
} from './semantic_adapter.ts';

const TERMINAL_EVALUATED_STATUSES: ReadonlySet<ProcessingStatus> = new Set([
  'compliant',
  'flagged',
  'needs_review',
]);

export interface IngestResult {
  deduplicated: boolean;
  call: CallRecord;
  evaluation: EvaluationRecord | null;
  findings: FindingRecord[];
}

export interface OrchestratorOptions {
  db: SafetyDatabase;
  policyRegistry: PolicyRegistry;
  semanticAdapter?: SemanticAdapter;
  logger?: SafeLogger;
  concurrency?: number;
  maxQueueDepth?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  semanticTimeoutMs?: number;
}

export class EvaluationOrchestrator {
  readonly db: SafetyDatabase;
  readonly policyRegistry: PolicyRegistry;
  private semanticAdapter: SemanticAdapter;
  private readonly logger: SafeLogger;
  private readonly pool: BoundedWorkerPool<IngestResult>;
  private readonly semanticTimeoutMs: number;

  constructor(options: OrchestratorOptions) {
    this.db = options.db;
    this.policyRegistry = options.policyRegistry;
    this.semanticAdapter = options.semanticAdapter ?? new CalibratedRiskSemanticAdapter();
    this.logger = options.logger ?? new SafeLogger();
    this.semanticTimeoutMs = options.semanticTimeoutMs ?? 1500;

    // Hydrate any previously persisted rule toggles before syncing registry to DB
    for (const stored of this.db.listStoredPolicies()) {
      for (const r of stored.rules) {
        try {
          this.policyRegistry.setRuleEnabled(stored.policy_id, stored.version, r.rule_id, r.enabled);
        } catch {
          // Ignore stored rules absent from current pack definition
        }
      }
    }
    for (const pack of this.policyRegistry.listAll()) {
      this.db.upsertPolicy(pack);
    }

    this.pool = new BoundedWorkerPool<IngestResult>({
      concurrency: options.concurrency ?? 8,
      maxQueueDepth: options.maxQueueDepth ?? 5000,
      maxRetries: options.maxRetries ?? 2,
      baseBackoffMs: options.baseBackoffMs ?? 15,
      onPermanentFailure: (callId, payload, error, attempts) => {
        const existingCall = this.db.getCallById(callId);
        if (existingCall && TERMINAL_EVALUATED_STATUSES.has(existingCall.processing_status)) {
          this.logger.log('warn', 'call_failure_ignored_terminal_state', {
            call_id: callId,
            processing_status: existingCall.processing_status,
            attempts,
            error: error.message,
          });
          return;
        }
        this.logger.log('error', 'call_evaluation_failed_dlq', {
          call_id: callId,
          attempts,
          error: error.message,
        });
        this.db.recordFailureAndDlq({
          call_id: callId,
          payload_json: JSON.stringify(payload),
          error_message: error.message,
          attempts,
        });
      },
    });
  }

  setSemanticAdapter(adapter: SemanticAdapter): void {
    this.semanticAdapter = adapter;
  }

  get queueDepth(): number {
    return this.pool.queueDepth;
  }

  get inFlightWorkers(): number {
    return this.pool.inFlightWorkers;
  }

  async submitCall(
    rawPayload: unknown,
    principal?: AuthPrincipal
  ): Promise<IngestResult> {
    const input = validateCallSubmission(rawPayload);
    return this.pool.enqueue(
      input.call_id,
      input,
      (attempt) => this.processCallInternal(input, attempt, principal),
      this.buildPayloadKey(input)
    );
  }

  async submitBatch(
    rawPayloads: unknown[],
    principal?: AuthPrincipal
  ): Promise<IngestResult[]> {
    const validated = rawPayloads.map((p) => validateCallSubmission(p));
    const seenPayloadKeys = new Map<string, string>();
    const prepared: Array<{ input: CallSubmissionInput; payloadKey: string }> = [];

    for (const input of validated) {
      const policy = this.policyRegistry.resolve(input.policy_id, input.policy_version);
      const payloadKey = this.buildPayloadKey(input);

      const seenKey = seenPayloadKeys.get(input.call_id);
      if (seenKey !== undefined && seenKey !== payloadKey) {
        throw new ConflictError(
          `Conflicting payloads in batch for call_id=${input.call_id}`
        );
      }
      seenPayloadKeys.set(input.call_id, payloadKey);

      if (this.pool.hasInFlightConflict(input.call_id, payloadKey)) {
        throw new ConflictError(
          `Conflicting payload already in flight for call_id=${input.call_id}`
        );
      }

      const existing = this.db.getCallById(input.call_id);
      if (existing) {
        const existingDetails = this.db.getCallDetails(input.call_id, true);
        const rawTranscript = normalizeTranscript(input.transcript).raw_transcript;
        const matches =
          existing.agent_id === input.agent_id &&
          existing.channel === input.channel &&
          existing.policy_id === policy.policy_id &&
          existing.policy_version === policy.version &&
          stableStringify(existing.metadata) === stableStringify(input.metadata ?? {}) &&
          existingDetails?.transcript?.raw_transcript === rawTranscript;

        if (!matches) {
          throw new ConflictError(
            `call_id=${input.call_id} already exists with a different payload`
          );
        }
      }

      prepared.push({ input, payloadKey });
    }

    let newUniqueItems = 0;
    for (const callId of seenPayloadKeys.keys()) {
      if (!this.pool.hasInFlight(callId)) {
        newUniqueItems++;
      }
    }

    const availableWorkerSlots = Math.max(0, this.pool.concurrency - this.pool.inFlightWorkers);
    if (
      newUniqueItems > 0 &&
      (this.pool.queueDepth >= this.pool.maxQueueDepth ||
        this.pool.queueDepth + Math.max(0, newUniqueItems - availableWorkerSlots) >
          this.pool.maxQueueDepth)
    ) {
      throw new QueueSaturatedError();
    }

    return Promise.all(
      prepared.map(({ input, payloadKey }) =>
        this.pool.enqueue(
          input.call_id,
          input,
          (attempt) => this.processCallInternal(input, attempt, principal),
          payloadKey
        )
      )
    );
  }

  private buildPayloadKey(input: CallSubmissionInput): string {
    let policyId = input.policy_id ?? null;
    let policyVersion = input.policy_version ?? null;
    try {
      const resolved = this.policyRegistry.resolve(input.policy_id, input.policy_version);
      policyId = resolved.policy_id;
      policyVersion = resolved.version;
    } catch {
      // Fallback to input policy fields; policy validation errors surface during processing
    }
    return stableStringify({
      agent_id: input.agent_id,
      channel: input.channel,
      policy_id: policyId,
      policy_version: policyVersion,
      metadata: input.metadata ?? {},
      transcript: input.transcript,
    });
  }

  async retryFromDlq(callId: string, principal?: AuthPrincipal): Promise<IngestResult> {
    const entry = this.db.getDeadLetterEntry(callId);
    if (!entry) {
      throw new NotFoundError(`No unresolved DLQ entry found for call_id=${callId}`);
    }
    const parsed = JSON.parse(entry.payload_json) as unknown;
    let payload = parsed;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const existingCall = this.db.getCallById(callId);
      if (existingCall) {
        const obj = parsed as Record<string, unknown>;
        payload = {
          ...obj,
          policy_id: obj.policy_id ?? existingCall.policy_id,
          policy_version: obj.policy_version ?? existingCall.policy_version,
        };
      }
    }
    return this.submitCall(payload, principal);
  }

  private async processCallInternal(
    input: CallSubmissionInput,
    attempt: number,
    principal?: AuthPrincipal
  ): Promise<IngestResult> {
    const t0 = performance.now();

    const policy = this.policyRegistry.resolve(input.policy_id, input.policy_version);

    const tNormStart = performance.now();
    const normalized = normalizeTranscript(input.transcript);
    const tNormEnd = performance.now();

    const registered = this.db.registerCallIdempotent({
      call_id: input.call_id,
      agent_id: input.agent_id,
      channel: input.channel,
      call_timestamp: input.call_timestamp,
      policy_id: policy.policy_id,
      policy_version: policy.version,
      metadata: input.metadata ?? {},
      transcript: normalized,
    });

    if (!registered.created && TERMINAL_EVALUATED_STATUSES.has(registered.call.processing_status)) {
      const existing = this.db.getCallDetails(input.call_id, false);
      return {
        deduplicated: true,
        call: registered.call,
        evaluation: existing?.evaluation ?? null,
        findings: existing?.findings ?? [],
      };
    }

    const tDetStart = performance.now();
    const deterministicChecks = evaluateDeterministicRules(
      normalized,
      policy,
      input.metadata ?? {}
    );
    const tDetEnd = performance.now();

    const tSemStart = performance.now();
    const semanticRule = policy.rules.find(
      (r) => r.enabled && r.rule_type === 'semantic_risk'
    );
    const allChecks: RuleCheckResult[] = [...deterministicChecks];
    let semanticStatus: EvaluationRecord['semantic_status'] = 'skipped';

    if (semanticRule) {
      const semOutcome = await runSemanticCheckWithTimeout(
        this.semanticAdapter,
        normalized,
        semanticRule,
        input.metadata ?? {},
        this.semanticTimeoutMs
      );
      allChecks.push(semOutcome.result);
      semanticStatus = semOutcome.semantic_status;
    }
    const tSemEnd = performance.now();

    const tAggStart = performance.now();
    const summary = aggregateResults(allChecks, semanticStatus, normalized.is_empty);
    const tAggEnd = performance.now();

    const now = new Date().toISOString();
    const evaluationId = crypto.randomUUID();
    const findings: FindingRecord[] = summary.flagged_findings.map((check) => ({
      finding_id: crypto.randomUUID(),
      evaluation_id: evaluationId,
      call_id: input.call_id,
      policy_id: policy.policy_id,
      policy_version: policy.version,
      rule_id: check.rule_id,
      category: check.category,
      severity: check.severity,
      outcome: check.outcome as 'fail' | 'needs_review',
      mandatory: check.mandatory,
      detection_method: check.detection_method,
      confidence: check.confidence,
      reason: check.reason,
      evidence_status: check.evidence_status,
      evidence: check.evidence,
      evidence_reason: check.evidence_reason,
      review_status: 'pending_review',
      created_at: now,
    }));

    const prelimTotal = performance.now() - t0;
    const timings: StageTimingsMs = {
      normalize_ms: roundMs(tNormEnd - tNormStart),
      deterministic_ms: roundMs(tDetEnd - tDetStart),
      semantic_ms: roundMs(tSemEnd - tSemStart),
      aggregate_ms: roundMs(tAggEnd - tAggStart),
      persist_ms: 0,
      total_ms: roundMs(prelimTotal),
    };

    const evaluation: EvaluationRecord = {
      evaluation_id: evaluationId,
      call_id: input.call_id,
      policy_id: policy.policy_id,
      policy_version: policy.version,
      policy_hash: policy.policy_hash,
      evaluator_version: EVALUATOR_VERSION,
      overall_result: summary.overall_result,
      duration_ms: roundMs(prelimTotal),
      stage_timings: timings,
      mandatory_failed_count: summary.mandatory_failed_count,
      semantic_status: semanticStatus,
      created_at: now,
    };

    const persistResult = this.db.saveEvaluationResult({
      evaluation,
      findings,
      retry_count: attempt,
      actor_id: principal?.user_id ?? 'system_orchestrator',
      actor_role: principal?.role ?? 'system',
      evalStartMs: t0,
    });

    if (!persistResult.inserted) {
      const existing = this.db.getCallDetails(input.call_id, false);
      const persistedCall = existing?.call ?? this.db.getCallById(input.call_id)!;
      return {
        deduplicated: true,
        call: persistedCall,
        evaluation: existing?.evaluation ?? null,
        findings: existing?.findings ?? [],
      };
    }

    const updatedCall = this.db.getCallById(input.call_id)!;
    this.logger.log('info', 'call_evaluated', {
      call_id: input.call_id,
      overall_result: evaluation.overall_result,
      findings_count: findings.length,
      duration_ms: timings.total_ms,
      policy_version: `${policy.policy_id}@${policy.version}`,
    });

    return {
      deduplicated: false,
      call: updatedCall,
      evaluation,
      findings,
    };
  }
}

function roundMs(ms: number): number {
  return Number(ms.toFixed(3));
}
