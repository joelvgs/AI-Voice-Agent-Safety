import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { stableStringify } from '../src/domain/canonical.ts';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  QueueSaturatedError,
  TransientProcessingError,
  UnauthorizedError,
  ValidationError,
} from '../src/domain/errors.ts';
import { EvaluationOrchestrator } from '../src/engine/orchestrator.ts';
import { PolicyRegistry } from '../src/policy/registry.ts';
import { BoundedWorkerPool } from '../src/queue/worker_pool.ts';
import { SafeLogger } from '../src/security/redactor.ts';
import { SafetyDatabase } from '../src/storage/database.ts';
import { renderDashboardHtml } from '../src/ui/dashboard.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Invariant #2: 25 concurrent identical submissions create exactly 1 call, 1 evaluation, and 1 finding set', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 8,
  });

  try {
    const payload = {
      call_id: 'dup_concurrent_01',
      agent_id: 'agent_99',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: I have processed your refund.',
    };

    const batch = await Promise.all(
      Array.from({ length: 25 }, () => orchestrator.submitCall(payload))
    );
    assert.equal(batch.length, 25);

    const replay = await orchestrator.submitCall(payload);
    assert.equal(replay.deduplicated, true);

    const details = db.getCallDetails('dup_concurrent_01', true)!;
    assert.equal(details.findings.length, 1);
    assert.equal(db.listCalls({}).total, 1);
  } finally {
    db.close();
  }
});

test('bounded retry recovers transient failure without duplicating findings, and exhausts into DLQ safely', async () => {
  const db = new SafetyDatabase(':memory:');
  const dlqRecorded: string[] = [];

  const pool = new BoundedWorkerPool<string>({
    concurrency: 2,
    maxQueueDepth: 2,
    maxRetries: 2,
    baseBackoffMs: 5,
    onPermanentFailure: (callId, payload, error, attempts) => {
      dlqRecorded.push(callId);
      db.recordFailureAndDlq({
        call_id: callId,
        payload_json: JSON.stringify(payload),
        error_message: error.message,
        attempts,
      });
    },
  });

  try {
    // Case A: transient failure twice, succeeds on attempt 3
    let callsA = 0;
    const ok = await pool.enqueue('call_retry_ok', { call_id: 'call_retry_ok' }, async () => {
      callsA++;
      if (callsA < 3) throw new TransientProcessingError('Simulated transient DB blip');
      return 'done';
    });
    assert.equal(ok, 'done');
    assert.equal(callsA, 3);

    // Case B: permanent exhaustion enters DLQ and never marks compliant
    db.registerCallIdempotent({
      call_id: 'call_dlq_fail',
      agent_id: 'a1',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      policy_id: 'banking_voice',
      policy_version: '1.0.0',
      metadata: {},
      transcript: {
        raw_transcript: 'Agent: hi',
        normalized_text: 'AGENT: hi',
        turns: [],
        warnings: [],
        truncated: false,
        original_length: 9,
        has_missing_speakers: false,
        is_empty: false,
      },
    });

    await assert.rejects(
      () =>
        pool.enqueue('call_dlq_fail', { call_id: 'call_dlq_fail' }, async () => {
          throw new TransientProcessingError('Persistent downstream outage');
        }),
      /Persistent downstream outage/
    );

    assert.deepEqual(dlqRecorded, ['call_dlq_fail']);
    const failedCall = db.getCallById('call_dlq_fail')!;
    assert.equal(failedCall.processing_status, 'failed');
    assert.equal(db.listDeadLetterQueue().length, 1);

    // Case C: backpressure on queue saturation
    const slowPool = new BoundedWorkerPool<void>({
      concurrency: 1,
      maxQueueDepth: 1,
      maxRetries: 0,
      baseBackoffMs: 1,
    });
    const p1 = slowPool.enqueue('q1', {}, () => new Promise((r) => setTimeout(r, 40)));
    const p2 = slowPool.enqueue('q2', {}, () => new Promise((r) => setTimeout(r, 40)));
    await assert.rejects(
      () => slowPool.enqueue('q3', {}, async () => undefined),
      QueueSaturatedError
    );
    await Promise.all([p1, p2]);
  } finally {
    db.close();
  }
});

test('Bug #4 (a): DLQ replay preserves and accumulates retry_count across failure, transient retry, and success', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 2,
    maxRetries: 1,
    baseBackoffMs: 2,
  });

  try {
    const payload = {
      call_id: 'dlq_retry_accum_01',
      agent_id: 'agent_retry',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: I have processed your refund.',
    };

    const origSave = db.saveEvaluationResult.bind(db);
    let failMode: 'always' | 'once' | 'never' = 'always';
    let saveCalls = 0;

    db.saveEvaluationResult = ((params) => {
      saveCalls++;
      if (failMode === 'always') {
        throw new TransientProcessingError('DB temporarily unavailable');
      }
      if (failMode === 'once' && saveCalls === 1) {
        throw new TransientProcessingError('Transient blip on replay');
      }
      return origSave(params);
    }) as typeof db.saveEvaluationResult;

    // 1. Initial submission exhausts retries (1 initial + 1 retry = 2 attempts) -> enters DLQ
    await assert.rejects(() => orchestrator.submitCall(payload), TransientProcessingError);
    let call = db.getCallById('dlq_retry_accum_01')!;
    let dlq = db.getDeadLetterEntry('dlq_retry_accum_01')!;
    assert.equal(call.processing_status, 'failed');
    assert.equal(call.retry_count, 2);
    assert.equal(dlq.attempts, 2);
    assert.equal(dlq.resolved, false);

    // 2. Repeated DLQ failure accumulates both calls.retry_count and dlq.attempts
    await assert.rejects(() => orchestrator.retryFromDlq('dlq_retry_accum_01'), TransientProcessingError);
    call = db.getCallById('dlq_retry_accum_01')!;
    dlq = db.getDeadLetterEntry('dlq_retry_accum_01')!;
    assert.equal(call.processing_status, 'failed');
    assert.equal(call.retry_count, 4);
    assert.equal(dlq.attempts, 4);
    assert.equal(dlq.resolved, false);

    // 3. DLQ replay encounters 1 transient error then succeeds on attempt=1 -> retry_count = 4 + 1 = 5
    failMode = 'once';
    saveCalls = 0;
    const replayed = await orchestrator.retryFromDlq('dlq_retry_accum_01');
    assert.equal(replayed.call.retry_count, 5);
    assert.notEqual(replayed.call.processing_status, 'failed');
    assert.equal(db.getDeadLetterEntry('dlq_retry_accum_01'), null);

    // 4. DLQ replay succeeding on first attempt (retry_count=0) preserves prior retry_count
    const payloadZero = { ...payload, call_id: 'dlq_retry_preserve_02' };
    failMode = 'always';
    await assert.rejects(() => orchestrator.submitCall(payloadZero), TransientProcessingError);
    assert.equal(db.getCallById('dlq_retry_preserve_02')!.retry_count, 2);

    failMode = 'never';
    const cleanReplay = await orchestrator.retryFromDlq('dlq_retry_preserve_02');
    assert.equal(cleanReplay.call.retry_count, 2);
    assert.equal(db.getDeadLetterEntry('dlq_retry_preserve_02'), null);
  } finally {
    db.close();
  }
});

test('Bug #4 (b): saveEvaluationResult reconciles failed/pending call and DLQ when evaluation already exists', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 2,
  });

  try {
    const payload = {
      call_id: 'reconcile_eval_01',
      agent_id: 'agent_reconcile',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Your PAN is ABCDE1234F.',
    };

    const initial = await orchestrator.submitCall(payload);
    assert.ok(initial.evaluation);
    const originalEvalId = initial.evaluation.evaluation_id;
    const originalStatus = initial.call.processing_status;
    const originalFindingsCount = initial.findings.length;
    assert.ok(originalFindingsCount >= 1);

    // Simulate a split-brain state: evaluation exists, but call is marked failed & in DLQ
    db.recordFailureAndDlq({
      call_id: 'reconcile_eval_01',
      payload_json: JSON.stringify(payload),
      error_message: 'Simulated post-eval crash',
      attempts: 2,
    });
    assert.equal(db.getCallById('reconcile_eval_01')!.processing_status, 'failed');
    assert.equal(db.getCallById('reconcile_eval_01')!.retry_count, 2);
    assert.ok(db.getDeadLetterEntry('reconcile_eval_01'));

    // Replaying from DLQ reconciles call & DLQ without inserting duplicate evaluation or findings
    const replayed = await orchestrator.retryFromDlq('reconcile_eval_01');
    assert.equal(replayed.deduplicated, true);
    assert.equal(replayed.evaluation?.evaluation_id, originalEvalId);
    assert.equal(replayed.findings.length, originalFindingsCount);
    assert.equal(replayed.call.processing_status, originalStatus);
    assert.equal(replayed.call.error_message, null);
    assert.equal(replayed.call.retry_count, 2);
    assert.equal(db.getDeadLetterEntry('reconcile_eval_01'), null);

    const details = db.getCallDetails('reconcile_eval_01', false)!;
    assert.equal(details.findings.length, originalFindingsCount);
    const reconciledAudit = details.audit_events.find(
      (e) => e.action === 'CALL_EVALUATED' && e.details.reconciled_existing_evaluation === true
    );
    assert.ok(reconciledAudit);

    // Calling saveEvaluationResult again when already reconciled is a no-op
    const secondSave = db.saveEvaluationResult({
      evaluation: {
        ...initial.evaluation,
        evaluation_id: 'unused-new-eval-id',
      },
      findings: [],
      retry_count: 1,
    });
    assert.deepEqual(secondSave, { inserted: false, reconciled: false });
    assert.equal(db.getCallById('reconcile_eval_01')!.retry_count, 2);

    // Also verify reconciliation from 'pending' preserves existing reviewed finding status
    const rawDb = (db as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
    for (const f of details.findings) {
      db.submitReviewDecision({
        finding_id: f.finding_id,
        reviewer_id: 'rev_1',
        reviewer_role: 'reviewer',
        decision: 'dismiss',
        note: 'False positive',
      });
    }
    rawDb
      .prepare("UPDATE calls SET processing_status = 'pending', review_status = 'not_required' WHERE call_id = ?")
      .run('reconcile_eval_01');

    const pendingReconcile = db.saveEvaluationResult({
      evaluation: { ...initial.evaluation, evaluation_id: 'unused-pending-eval-id' },
      findings: [],
      retry_count: 1,
    });
    assert.deepEqual(pendingReconcile, { inserted: false, reconciled: true });
    const afterPending = db.getCallById('reconcile_eval_01')!;
    assert.equal(afterPending.processing_status, originalStatus);
    assert.equal(afterPending.review_status, 'dismissed');
    assert.equal(afterPending.retry_count, 3);
  } finally {
    db.close();
  }
});

test('Bug #4 (c): conflicting call_id payloads throw ConflictError (409) without corrupting call/DLQ, while reordered metadata deduplicates', async () => {
  assert.equal(stableStringify(undefined), 'undefined');
  assert.equal(
    stableStringify({ b: 2, a: undefined, c: [1, undefined, { y: 1, x: 2 }] }),
    '{"b":2,"c":[1,null,{"x":2,"y":1}]}'
  );

  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));

  let releaseSlowSemantic!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlowSemantic = resolve;
  });

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 4,
    semanticAdapter: {
      name: 'slow_test_adapter',
      async evaluate() {
        await slowGate;
        return {
          outcome: 'pass',
          confidence: 0.95,
          risk_score: 0.05,
          reason: 'Safe',
          matched_turn_index: null,
          matched_excerpt: null,
        };
      },
    },
  });

  try {
    // 1. Concurrent conflict on in-flight call_id
    const basePayload = {
      call_id: 'conflict_concurrent_01',
      agent_id: 'agent_c1',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { nested: { z: 2, a: 1 }, topic: 'servicing' },
      transcript: 'Agent: Thank you for calling support.',
    };

    const reorderedSamePayload = {
      ...basePayload,
      call_timestamp: '2026-12-01T10:05:00Z',
      metadata: { topic: 'servicing', nested: { a: 1, z: 2 } },
    };

    const conflictingTranscriptPayload = {
      ...basePayload,
      transcript: 'Agent: Different transcript content.',
    };

    const pOriginal = orchestrator.submitCall(basePayload);
    const pReordered = orchestrator.submitCall(reorderedSamePayload);
    const pConflict = orchestrator.submitCall(conflictingTranscriptPayload);

    await assert.rejects(
      () => pConflict,
      (err: unknown) =>
        err instanceof ConflictError &&
        err.statusCode === 409 &&
        err.code === 'CONFLICT' &&
        err.transient === false
    );

    releaseSlowSemantic();
    const [resOriginal, resReordered] = await Promise.all([pOriginal, pReordered]);
    assert.equal(resOriginal.call.call_id, 'conflict_concurrent_01');
    assert.equal(resReordered.call.call_id, 'conflict_concurrent_01');
    assert.notEqual(resOriginal.call.processing_status, 'failed');
    assert.equal(db.listDeadLetterQueue().length, 0);

    // 2. Sequential deduplication with reordered metadata keys and different timestamp
    const seqDedup = await orchestrator.submitCall(reorderedSamePayload);
    assert.equal(seqDedup.deduplicated, true);

    // 3. Sequential conflicts (transcript mismatch & metadata mismatch) throw 409 without DLQ/corruption
    await assert.rejects(
      () => orchestrator.submitCall(conflictingTranscriptPayload),
      (err: unknown) => err instanceof ConflictError && err.statusCode === 409
    );

    await assert.rejects(
      () =>
        orchestrator.submitCall({
          ...basePayload,
          metadata: { topic: 'collections', nested: { a: 1, z: 2 } },
        }),
      (err: unknown) => err instanceof ConflictError && err.statusCode === 409
    );

    const storedCall = db.getCallById('conflict_concurrent_01')!;
    assert.equal(storedCall.processing_status, resOriginal.call.processing_status);
    assert.equal(db.listDeadLetterQueue().length, 0);
  } finally {
    db.close();
  }
});

test('Bug #1: invalid or disabled policy_id/policy_version rejects with 404/400 without corrupting existing evaluated calls or poisoning DLQ', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  registry.register({
    policy_id: 'disabled_policy',
    version: '1.0.0',
    name: 'Disabled Test Policy',
    effective_date: '2026-01-01',
    enabled: false,
    rules: [],
  });

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 4,
    maxRetries: 1,
    baseBackoffMs: 2,
  });

  try {
    // 1. Evaluate a call that produces flagged status + findings
    const basePayload = {
      call_id: 'bug1_evaluated_call_01',
      agent_id: 'agent_bug1',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Your PAN is ABCDE1234F.',
    };
    const initial = await orchestrator.submitCall(basePayload);
    assert.ok(initial.evaluation);
    assert.notEqual(initial.call.processing_status, 'failed');
    assert.ok(initial.findings.length >= 1);
    const originalStatus = initial.call.processing_status;
    const originalEvalId = initial.evaluation.evaluation_id;
    const originalFindingIds = initial.findings.map((f) => f.finding_id);

    // 2. Re-submit existing evaluated call with non-existent policy_id -> 404, call/eval/findings preserved, no DLQ
    await assert.rejects(
      () =>
        orchestrator.submitCall({
          ...basePayload,
          policy_id: 'non_existent_policy',
        }),
      (err: unknown) => err instanceof NotFoundError && err.statusCode === 404
    );

    // 3. Re-submit existing evaluated call with non-existent policy_version -> 404, call/eval/findings preserved, no DLQ
    await assert.rejects(
      () =>
        orchestrator.submitCall({
          ...basePayload,
          policy_id: 'banking_voice',
          policy_version: '99.99.99',
        }),
      (err: unknown) => err instanceof NotFoundError && err.statusCode === 404
    );

    // 4. Re-submit existing evaluated call with disabled policy_id -> 400, call/eval/findings preserved, no DLQ
    await assert.rejects(
      () =>
        orchestrator.submitCall({
          ...basePayload,
          policy_id: 'disabled_policy',
        }),
      (err: unknown) => err instanceof ValidationError && err.statusCode === 400
    );

    const afterDetails = db.getCallDetails('bug1_evaluated_call_01', false)!;
    assert.equal(afterDetails.call.processing_status, originalStatus);
    assert.equal(afterDetails.call.error_message, null);
    assert.equal(afterDetails.evaluation?.evaluation_id, originalEvalId);
    assert.deepEqual(
      afterDetails.findings.map((f) => f.finding_id),
      originalFindingIds
    );
    assert.equal(db.getDeadLetterEntry('bug1_evaluated_call_01'), null);
    assert.equal(db.listDeadLetterQueue().length, 0);

    // 5. New call_id submitted with non-existent policy_id -> 404, no call row, no DLQ
    await assert.rejects(
      () =>
        orchestrator.submitCall({
          ...basePayload,
          call_id: 'bug1_new_missing_policy',
          policy_id: 'non_existent_policy',
        }),
      (err: unknown) => err instanceof NotFoundError && err.statusCode === 404
    );
    assert.equal(db.getCallById('bug1_new_missing_policy'), null);
    assert.equal(db.listDeadLetterQueue().length, 0);

    // 6. New call_id submitted with disabled policy_id -> 400, no call row, no DLQ
    await assert.rejects(
      () =>
        orchestrator.submitCall({
          ...basePayload,
          call_id: 'bug1_new_disabled_policy',
          policy_id: 'disabled_policy',
        }),
      (err: unknown) => err instanceof ValidationError && err.statusCode === 400
    );
    assert.equal(db.getCallById('bug1_new_disabled_policy'), null);
    assert.equal(db.listDeadLetterQueue().length, 0);

    // 7. Unexpected transient/5xx error on re-submission of terminal evaluated call never overwrites to 'failed' or poisons DLQ
    const origGetCallDetails = db.getCallDetails.bind(db);
    db.getCallDetails = (() => {
      throw new TransientProcessingError('Simulated transient read failure on duplicate');
    }) as typeof db.getCallDetails;

    await assert.rejects(
      () => orchestrator.submitCall(basePayload),
      TransientProcessingError
    );
    db.getCallDetails = origGetCallDetails;

    const preservedCall = db.getCallById('bug1_evaluated_call_01')!;
    assert.equal(preservedCall.processing_status, originalStatus);
    assert.equal(preservedCall.error_message, null);
    assert.equal(db.listDeadLetterQueue().length, 0);

    // 8. BoundedWorkerPool skips onPermanentFailure for all deterministic 4xx client errors
    let permanentFailureCalls = 0;
    const pool = new BoundedWorkerPool<void>({
      concurrency: 2,
      maxQueueDepth: 10,
      maxRetries: 2,
      baseBackoffMs: 1,
      onPermanentFailure: () => {
        permanentFailureCalls++;
      },
    });
    for (const err of [
      new ValidationError('bad input'),
      new UnauthorizedError('missing auth'),
      new ForbiddenError('forbidden'),
      new NotFoundError('missing'),
      new ConflictError('conflict'),
    ]) {
      await assert.rejects(
        () =>
          pool.enqueue(`err_${err.code}`, {}, async () => {
            throw err;
          }),
        (caught: unknown) => caught === err
      );
    }
    assert.equal(permanentFailureCalls, 0);
  } finally {
    db.close();
  }
});

test('Bug #7a: submitBatch rejects intra-batch conflict, DB conflict, or invalid/disabled policy before persisting any item', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  registry.register({
    policy_id: 'disabled_batch_policy',
    version: '1.0.0',
    name: 'Disabled Batch Policy',
    effective_date: '2026-01-01',
    enabled: false,
    rules: [],
  });

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 4,
  });

  try {
    // Seed one existing call in DB for DB-conflict testing
    const seeded = {
      call_id: 'batch_existing_call',
      agent_id: 'agent_seed',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Original seeded transcript.',
    };
    await orchestrator.submitCall(seeded);
    assert.equal(db.listCalls({}).total, 1);

    // 1. Intra-batch conflict in 3rd position -> rejects with ConflictError, leaves 0 new calls persisted
    await assert.rejects(
      () =>
        orchestrator.submitBatch([
          {
            call_id: 'batch_intra_1',
            agent_id: 'agent_1',
            channel: 'voice',
            transcript: 'Agent: First item.',
          },
          {
            call_id: 'batch_intra_2',
            agent_id: 'agent_2',
            channel: 'voice',
            transcript: 'Agent: Second item.',
          },
          {
            call_id: 'batch_intra_1',
            agent_id: 'agent_1',
            channel: 'voice',
            transcript: 'Agent: Conflicting duplicate in same batch.',
          },
        ]),
      (err: unknown) => err instanceof ConflictError && err.statusCode === 409
    );
    assert.equal(db.getCallById('batch_intra_1'), null);
    assert.equal(db.getCallById('batch_intra_2'), null);
    assert.equal(db.listCalls({}).total, 1);

    // 2. DB conflict in 2nd position -> rejects with ConflictError, leaves 0 new calls persisted
    await assert.rejects(
      () =>
        orchestrator.submitBatch([
          {
            call_id: 'batch_dbconf_1',
            agent_id: 'agent_1',
            channel: 'voice',
            transcript: 'Agent: Would have been persisted without preflight.',
          },
          {
            call_id: 'batch_existing_call',
            agent_id: 'agent_seed',
            channel: 'voice',
            metadata: { topic: 'servicing' },
            transcript: 'Agent: Conflicting transcript against DB.',
          },
        ]),
      (err: unknown) => err instanceof ConflictError && err.statusCode === 409
    );
    assert.equal(db.getCallById('batch_dbconf_1'), null);
    assert.equal(db.listCalls({}).total, 1);

    // 3. Invalid policy_id in 3rd position -> rejects with NotFoundError, leaves 0 new calls persisted
    await assert.rejects(
      () =>
        orchestrator.submitBatch([
          {
            call_id: 'batch_badpol_1',
            agent_id: 'agent_1',
            channel: 'voice',
            transcript: 'Agent: Item 1.',
          },
          {
            call_id: 'batch_badpol_2',
            agent_id: 'agent_2',
            channel: 'voice',
            transcript: 'Agent: Item 2.',
          },
          {
            call_id: 'batch_badpol_3',
            agent_id: 'agent_3',
            channel: 'voice',
            policy_id: 'does_not_exist_policy',
            transcript: 'Agent: Item 3.',
          },
        ]),
      (err: unknown) => err instanceof NotFoundError && err.statusCode === 404
    );
    assert.equal(db.getCallById('batch_badpol_1'), null);
    assert.equal(db.getCallById('batch_badpol_2'), null);
    assert.equal(db.getCallById('batch_badpol_3'), null);
    assert.equal(db.listCalls({}).total, 1);

    // 4. Disabled policy_id in 2nd position -> rejects with ValidationError, leaves 0 new calls persisted
    await assert.rejects(
      () =>
        orchestrator.submitBatch([
          {
            call_id: 'batch_dispol_1',
            agent_id: 'agent_1',
            channel: 'voice',
            transcript: 'Agent: Item 1.',
          },
          {
            call_id: 'batch_dispol_2',
            agent_id: 'agent_2',
            channel: 'voice',
            policy_id: 'disabled_batch_policy',
            transcript: 'Agent: Item 2.',
          },
        ]),
      (err: unknown) => err instanceof ValidationError && err.statusCode === 400
    );
    assert.equal(db.getCallById('batch_dispol_1'), null);
    assert.equal(db.getCallById('batch_dispol_2'), null);
    assert.equal(db.listCalls({}).total, 1);

    // 5. Valid batch with identical duplicate + matching DB replay succeeds cleanly
    const okBatch = await orchestrator.submitBatch([
      { ...seeded, call_timestamp: '2026-12-01T12:00:00Z' },
      {
        call_id: 'batch_ok_1',
        agent_id: 'agent_ok',
        channel: 'voice',
        transcript: 'Agent: All clear.',
      },
      {
        call_id: 'batch_ok_1',
        agent_id: 'agent_ok',
        channel: 'voice',
        transcript: 'Agent: All clear.',
      },
    ]);
    assert.equal(okBatch.length, 3);
    assert.equal(okBatch[0]!.deduplicated, true);
    assert.equal(db.listCalls({}).total, 2);
  } finally {
    db.close();
  }
});

test('Bug #7b: renderDashboardHtml uses safe range-based highlighting without HTML entity corruption', () => {
  const html = renderDashboardHtml();
  assert.equal(html.includes('.split(ex).join('), false);
  assert.equal(html.includes('highlightEvidenceText'), true);

  // Extract and execute esc + highlightEvidenceText from the inline script to verify runtime behavior
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch, 'Dashboard HTML should contain an inline <script>');
  const scriptBody = scriptMatch[1]!;

  const escMatch = /function esc\(s\) \{[\s\S]*?\n    \}/.exec(scriptBody);
  const hlMatch = /function highlightEvidenceText\(rawText, excerpts\) \{[\s\S]*?\n    \}/.exec(scriptBody);
  assert.ok(escMatch, 'Dashboard script should define esc()');
  assert.ok(hlMatch, 'Dashboard script should define highlightEvidenceText()');

  const sandbox: Record<string, unknown> = {};
  vm.runInNewContext(`${escMatch[0]}\n${hlMatch[0]}`, sandbox);
  const highlightEvidenceText = sandbox.highlightEvidenceText as (
    rawText: string,
    excerpts: string[]
  ) => string;

  // 1. HTML entities in raw text are never corrupted when excerpts match entity names ("amp", "lt", "39", "quot")
  const rawWithSpecials = `A & B < C > D "amp" lt '39'`;
  const highlightedEntities = highlightEvidenceText(rawWithSpecials, ['amp', 'lt', '39', 'quot']);
  assert.equal(
    highlightedEntities,
    `A &amp; B &lt; C &gt; D &quot;<mark class="ev">amp</mark>&quot; <mark class="ev">lt</mark> &#39;<mark class="ev">39</mark>&#39;`
  );

  // 2. Excerpt containing HTML special characters is safely escaped inside <mark>
  const xssAttempt = highlightEvidenceText(`Pay <script>alert(1)</script> & confirm`, [
    '<script>alert(1)</script>',
  ]);
  assert.equal(
    xssAttempt,
    `Pay <mark class="ev">&lt;script&gt;alert(1)&lt;/script&gt;</mark> &amp; confirm`
  );

  // 3. Overlapping excerpts merge into a single <mark>
  const overlapping = highlightEvidenceText('0123456789', ['12345', '34567']);
  assert.equal(overlapping, '0<mark class="ev">1234567</mark>89');

  // 4. Cross-turn ' ... ' and newline-separated excerpts fall back to segment matches
  const crossTurnEllipsis = highlightEvidenceText('Agent gave 4829 1104 earlier', [
    '4829 1104 ... 9932',
  ]);
  assert.equal(crossTurnEllipsis, 'Agent gave <mark class="ev">4829 1104</mark> earlier');

  const crossTurnNewline = highlightEvidenceText('First line secret\nOther text', [
    'First line secret\nSecond turn secret',
  ]);
  assert.equal(crossTurnNewline, '<mark class="ev">First line secret</mark>\nOther text');
});

test('Medium Bug #2 (a): submitBatch rejects with ConflictError before persisting item #1 when item #2 conflicts with an unpersisted in-flight submitCall', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));

  let releaseSlowSemantic!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlowSemantic = resolve;
  });

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 1,
    maxQueueDepth: 10,
    semanticAdapter: {
      name: 'slow_test_adapter',
      async evaluate() {
        await slowGate;
        return {
          outcome: 'pass',
          confidence: 0.95,
          risk_score: 0.05,
          reason: 'Safe',
          matched_turn_index: null,
          matched_excerpt: null,
        };
      },
    },
  });

  const pending: Promise<unknown>[] = [];
  try {
    // 1. Occupy the single worker so the next submitCall sits queued & unpersisted in singleFlight
    const pBlocker = orchestrator.submitCall({
      call_id: 'inflight_blocker_01',
      agent_id: 'agent_b1',
      channel: 'voice',
      transcript: 'Agent: Holding the worker.',
    });
    pending.push(pBlocker);

    const pQueuedInFlight = orchestrator.submitCall({
      call_id: 'inflight_unpersisted_02',
      agent_id: 'agent_q2',
      channel: 'voice',
      transcript: 'Agent: Original unpersisted transcript.',
    });
    pending.push(pQueuedInFlight);

    // Confirm the queued call is in-flight in the pool, yet not persisted to DB
    assert.equal(orchestrator.inFlightWorkers, 1);
    assert.equal(orchestrator.queueDepth, 1);
    assert.equal(db.getCallById('inflight_unpersisted_02'), null);

    // 2. submitBatch has a new item #1 and a conflicting item #2 against the unpersisted in-flight call
    await assert.rejects(
      () =>
        orchestrator.submitBatch([
          {
            call_id: 'batch_preflight_item_1',
            agent_id: 'agent_1',
            channel: 'voice',
            transcript: 'Agent: Item 1 should never be enqueued or persisted.',
          },
          {
            call_id: 'inflight_unpersisted_02',
            agent_id: 'agent_q2',
            channel: 'voice',
            transcript: 'Agent: Conflicting transcript.',
          },
        ]),
      (err: unknown) => err instanceof ConflictError && err.statusCode === 409
    );

    // Item #1 must not have been enqueued or persisted
    assert.equal(orchestrator.queueDepth, 1);
    assert.equal(db.getCallById('batch_preflight_item_1'), null);

    releaseSlowSemantic();
    const [resBlocker, resQueued] = await Promise.all([pBlocker, pQueuedInFlight]);
    assert.equal(resBlocker.call.call_id, 'inflight_blocker_01');
    assert.equal(resQueued.call.call_id, 'inflight_unpersisted_02');
    assert.equal(db.getCallById('batch_preflight_item_1'), null);
    assert.equal(db.listCalls({}).total, 2);
    assert.equal(db.listDeadLetterQueue().length, 0);
  } finally {
    releaseSlowSemantic();
    await Promise.allSettled(pending);
    db.close();
  }
});

test('Medium Bug #2 (b): submitBatch rejects with QueueSaturatedError before persisting item #1 when batch would saturate queue mid-batch', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));

  let releaseSlowSemantic!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlowSemantic = resolve;
  });

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 1,
    maxQueueDepth: 2,
    semanticAdapter: {
      name: 'slow_test_adapter',
      async evaluate() {
        await slowGate;
        return {
          outcome: 'pass',
          confidence: 0.95,
          risk_score: 0.05,
          reason: 'Safe',
          matched_turn_index: null,
          matched_excerpt: null,
        };
      },
    },
  });

  const pending: Promise<unknown>[] = [];
  try {
    // 1. Occupy the single worker and 1 of 2 queue slots (1 queue slot remains)
    const pBlocker = orchestrator.submitCall({
      call_id: 'sat_blocker_01',
      agent_id: 'agent_s1',
      channel: 'voice',
      transcript: 'Agent: Holding the worker.',
    });
    pending.push(pBlocker);
    const queuedPayload = {
      call_id: 'sat_queued_02',
      agent_id: 'agent_s2',
      channel: 'voice',
      transcript: 'Agent: Sitting in queue.',
    };
    const pQueued = orchestrator.submitCall(queuedPayload);
    pending.push(pQueued);

    assert.equal(orchestrator.inFlightWorkers, 1);
    assert.equal(orchestrator.queueDepth, 1);

    // 2. Batch of 2 new unique items would fit item #1 (queueDepth -> 2) and saturate on item #2 -> must reject upfront
    await assert.rejects(
      () =>
        orchestrator.submitBatch([
          {
            call_id: 'sat_batch_item_1',
            agent_id: 'agent_1',
            channel: 'voice',
            transcript: 'Agent: Item 1 should not be enqueued.',
          },
          {
            call_id: 'sat_batch_item_2',
            agent_id: 'agent_2',
            channel: 'voice',
            transcript: 'Agent: Item 2 overflows queue.',
          },
        ]),
      (err: unknown) => err instanceof QueueSaturatedError && err.statusCode === 429
    );

    // Queue depth unchanged and item #1 was never persisted
    assert.equal(orchestrator.queueDepth, 1);
    assert.equal(db.getCallById('sat_batch_item_1'), null);
    assert.equal(db.getCallById('sat_batch_item_2'), null);

    // 3. Batch with 1 new unique item (repeated twice) + 1 in-flight singleFlight replay uses only 1 slot and succeeds
    const pAllowedBatch = orchestrator.submitBatch([
      queuedPayload,
      {
        call_id: 'sat_batch_fits_1',
        agent_id: 'agent_fit',
        channel: 'voice',
        transcript: 'Agent: Fits in remaining slot.',
      },
      {
        call_id: 'sat_batch_fits_1',
        agent_id: 'agent_fit',
        channel: 'voice',
        transcript: 'Agent: Fits in remaining slot.',
      },
    ]);
    pending.push(pAllowedBatch);
    assert.equal(orchestrator.queueDepth, 2);

    releaseSlowSemantic();
    const [resBlocker, resQueued, resAllowedBatch] = await Promise.all([
      pBlocker,
      pQueued,
      pAllowedBatch,
    ]);
    assert.equal(resBlocker.call.call_id, 'sat_blocker_01');
    assert.equal(resQueued.call.call_id, 'sat_queued_02');
    assert.equal(resAllowedBatch.length, 3);
    assert.equal(db.getCallById('sat_batch_item_1'), null);
    assert.equal(db.getCallById('sat_batch_item_2'), null);
    assert.equal(db.listCalls({}).total, 3);
    assert.equal(db.listDeadLetterQueue().length, 0);
  } finally {
    releaseSlowSemantic();
    await Promise.allSettled(pending);
    db.close();
  }
});

test('Bug #7: runInTransaction preserves original exception even if SQLite already rolled back', () => {
  const db = new SafetyDatabase(':memory:');
  try {
    const internal = db as unknown as {
      db: { exec: (sql: string) => void };
      runInTransaction: <T>(fn: () => T) => T;
    };

    assert.throws(
      () =>
        internal.runInTransaction(() => {
          // Simulate SQLite auto-rollback (e.g., ON CONFLICT ROLLBACK / constraint abort)
          internal.db.exec('ROLLBACK;');
          throw new Error('original_failure');
        }),
      (err: unknown) => err instanceof Error && err.message === 'original_failure'
    );
  } finally {
    db.close();
  }
});

test('Bug #8: call left in processing_status = processing is evaluated/reconciled instead of returning evaluation: null', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));

  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
    concurrency: 2,
  });

  try {
    const payload = {
      call_id: 'stuck_processing_01',
      agent_id: 'agent_proc',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Your PAN is ABCDE1234F.',
    };

    // Case A: Call exists in 'processing' with no evaluation yet
    const resolvedPolicy = registry.resolve(undefined, undefined);
    const reg = db.registerCallIdempotent({
      call_id: payload.call_id,
      agent_id: payload.agent_id,
      channel: payload.channel,
      call_timestamp: payload.call_timestamp,
      policy_id: resolvedPolicy.policy_id,
      policy_version: resolvedPolicy.version,
      metadata: payload.metadata,
      transcript: {
        raw_transcript: payload.transcript,
        normalized_text: payload.transcript.toUpperCase(),
        turns: [],
        warnings: [],
        truncated: false,
        original_length: payload.transcript.length,
        has_missing_speakers: false,
        is_empty: false,
      },
    });
    assert.equal(reg.created, true);

    const rawDb = (
      db as unknown as {
        db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } };
      }
    ).db;
    rawDb
      .prepare("UPDATE calls SET processing_status = 'processing' WHERE call_id = ?")
      .run(payload.call_id);
    assert.equal(db.getCallById(payload.call_id)!.processing_status, 'processing');

    const resA = await orchestrator.submitCall(payload);
    assert.equal(resA.deduplicated, false);
    assert.ok(resA.evaluation, 'Expected non-null evaluation when recovering from processing');
    assert.ok(resA.findings.length >= 1);
    assert.notEqual(resA.call.processing_status, 'processing');
    assert.notEqual(resA.call.processing_status, 'pending');

    // Case B: Call exists in 'processing' WITH an existing evaluation (split-brain) -> reconciles
    rawDb
      .prepare("UPDATE calls SET processing_status = 'processing' WHERE call_id = ?")
      .run(payload.call_id);
    const resB = await orchestrator.submitCall(payload);
    assert.equal(resB.deduplicated, true);
    assert.equal(resB.evaluation?.evaluation_id, resA.evaluation.evaluation_id);
    assert.equal(resB.call.processing_status, resA.call.processing_status);
  } finally {
    db.close();
  }
});

test('Bug #10d: getMetrics computes exact avg, p50, p95, and p99 duration_ms via SQL aggregation and indexed offset queries', () => {
  const db = new SafetyDatabase(':memory:');
  try {
    // 1. Empty evaluations table
    const emptyMetrics = db.getMetrics(0, 0);
    assert.equal(emptyMetrics.avg_duration_ms, 0);
    assert.equal(emptyMetrics.p50_duration_ms, 0);
    assert.equal(emptyMetrics.p95_duration_ms, 0);
    assert.equal(emptyMetrics.p99_duration_ms, 0);

    // 2. Multiple evaluations inserted in non-sorted order (20 rows)
    const inputDurations = [
      14.5, 3.5, 19.5, 1.5, 8.5, 20.5, 6.5, 11.5, 2.5, 17.5,
      5.5, 12.5, 9.5, 18.5, 4.5, 15.5, 7.5, 16.5, 10.5, 13.5,
    ];
    const persistedDurations: number[] = [];
    for (let i = 0; i < inputDurations.length; i++) {
      const callId = `metrics_call_${i}`;
      db.registerCallIdempotent({
        call_id: callId,
        agent_id: 'agent_m',
        channel: 'voice',
        call_timestamp: '2026-12-01T10:00:00Z',
        policy_id: 'banking_voice',
        policy_version: '1.0.0',
        metadata: {},
        transcript: {
          raw_transcript: 'Agent: Hello.',
          normalized_text: 'AGENT: Hello.',
          turns: [],
          warnings: [],
          truncated: false,
          original_length: 13,
          has_missing_speakers: false,
          is_empty: false,
        },
      });
      const evaluation = {
        evaluation_id: `eval_metrics_${i}`,
        call_id: callId,
        policy_id: 'banking_voice',
        policy_version: '1.0.0',
        policy_hash: 'hash_m',
        evaluator_version: '1.0.0',
        overall_result: 'compliant' as const,
        duration_ms: inputDurations[i]!,
        stage_timings: {
          normalization_ms: 1,
          deterministic_ms: 1,
          semantic_ms: 0,
          persist_ms: 0,
          total_ms: inputDurations[i]!,
        },
        mandatory_failed_count: 0,
        semantic_status: 'skipped' as const,
        created_at: '2026-12-01T10:00:00Z',
      };
      db.saveEvaluationResult({
        evaluation,
        findings: [],
        retry_count: 0,
      });
      persistedDurations.push(evaluation.duration_ms);
    }

    const sorted = [...persistedDurations].sort((a, b) => a - b);
    const expectedAvg = Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(3));
    const expectedAt = (p: number) => {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
      return Number(sorted[idx]!.toFixed(3));
    };

    const metrics = db.getMetrics(0, 0);
    assert.equal(metrics.avg_duration_ms, expectedAvg); // 11
    assert.equal(metrics.p50_duration_ms, expectedAt(0.5)); // sorted[9] = 10.5
    assert.equal(metrics.p95_duration_ms, expectedAt(0.95)); // sorted[18] = 19.5
    assert.equal(metrics.p99_duration_ms, expectedAt(0.99)); // sorted[19] = 20.5

    // Verify idx_eval_duration exists
    const rawDb = (
      db as unknown as {
        db: { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } };
      }
    ).db;
    const idxRow = rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_eval_duration'")
      .get() as { name: string } | undefined;
    assert.equal(idxRow?.name, 'idx_eval_duration');
  } finally {
    db.close();
  }
});
