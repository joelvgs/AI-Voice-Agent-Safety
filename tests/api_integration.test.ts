import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createApiServer } from '../src/api/server.ts';
import { runFullBenchmarkSuite, runThroughputBenchmark } from '../src/benchmark/run_benchmark.ts';
import { ValidationError } from '../src/domain/errors.ts';
import { EvaluationOrchestrator } from '../src/engine/orchestrator.ts';
import { PolicyRegistry } from '../src/policy/registry.ts';
import { SafeLogger } from '../src/security/redactor.ts';
import { SafetyDatabase } from '../src/storage/database.ts';
import { renderDashboardHtml } from '../src/ui/dashboard.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('end-to-end API integration: health, dashboard HTML, ingest, review queue, and metrics', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
  });

  const server = createApiServer({ orchestrator });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);

    const ui = await fetch(`${baseUrl}/`);
    assert.equal(ui.status, 200);
    const html = await ui.text();
    assert.ok(html.includes('Yubi Voice Safety'));

    // Ingest flagged call
    const ingestRes = await fetch(`${baseUrl}/api/v1/calls`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer yubi-admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        call_id: 'int_call_01',
        agent_id: 'agent_int',
        channel: 'voice',
        call_timestamp: '2026-12-01T12:00:00Z',
        metadata: { topic: 'collections' },
        transcript: 'Agent: We will send the police to arrest you at your office.',
      }),
    });
    assert.equal(ingestRes.status, 201);
    const ingestJson = (await ingestRes.json()) as {
      call: { processing_status: string };
      evaluation: {
        duration_ms: number;
        stage_timings: {
          normalize_ms: number;
          deterministic_ms: number;
          semantic_ms: number;
          aggregate_ms: number;
          persist_ms: number;
          total_ms: number;
        };
      };
      findings: Array<{ finding_id: string }>;
    };
    assert.equal(ingestJson.call.processing_status, 'flagged');
    assert.ok(ingestJson.findings.length >= 1);
    assert.ok(ingestJson.evaluation.stage_timings.persist_ms > 0);
    assert.equal(ingestJson.evaluation.duration_ms, ingestJson.evaluation.stage_timings.total_ms);

    // Persisted call details and audit event match ingest timings identically
    const callDetailsRes = await fetch(`${baseUrl}/api/v1/calls/int_call_01`, {
      headers: { Authorization: 'Bearer yubi-admin-token' },
    });
    assert.equal(callDetailsRes.status, 200);
    const callDetailsJson = (await callDetailsRes.json()) as {
      evaluation: {
        duration_ms: number;
        stage_timings: typeof ingestJson.evaluation.stage_timings;
      };
    };
    assert.deepEqual(callDetailsJson.evaluation.stage_timings, ingestJson.evaluation.stage_timings);
    assert.equal(callDetailsJson.evaluation.duration_ms, ingestJson.evaluation.duration_ms);

    const auditRes = await fetch(`${baseUrl}/api/v1/audit`, {
      headers: { Authorization: 'Bearer yubi-admin-token' },
    });
    assert.equal(auditRes.status, 200);
    const auditJson = (await auditRes.json()) as {
      events: Array<{
        action: string;
        entity_id: string;
        details: { duration_ms?: number };
      }>;
    };
    const callEvaluatedEvent = auditJson.events.find(
      (e) => e.action === 'CALL_EVALUATED' && e.entity_id === 'int_call_01'
    );
    assert.ok(callEvaluatedEvent);
    assert.equal(callEvaluatedEvent.details.duration_ms, ingestJson.evaluation.duration_ms);

    // Review queue and confirm finding
    const queueRes = await fetch(`${baseUrl}/api/v1/reviews/queue?review_status=pending_review`, {
      headers: { Authorization: 'Bearer yubi-reviewer-token' },
    });
    assert.equal(queueRes.status, 200);
    const queueJson = (await queueRes.json()) as { items: Array<{ finding_id: string }> };
    assert.ok(queueJson.items.length >= 1);

    const findingId = ingestJson.findings[0]!.finding_id;
    const revRes = await fetch(`${baseUrl}/api/v1/findings/${findingId}/review`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer yubi-reviewer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        decision: 'confirm',
        note: 'Confirmed abusive coercion threat in transcript.',
      }),
    });
    assert.equal(revRes.status, 201);

    // Metrics reflect processed & confirmed call
    const metricsRes = await fetch(`${baseUrl}/api/v1/metrics`, {
      headers: { Authorization: 'Bearer yubi-readonly-token' },
    });
    assert.equal(metricsRes.status, 200);
    const metricsJson = (await metricsRes.json()) as {
      total_calls: number;
      status_counts: { flagged: number };
      reviewer_outcomes: { confirmed: number };
      avg_duration_ms: number;
      p50_duration_ms: number;
    };
    assert.equal(metricsJson.total_calls, 1);
    assert.equal(metricsJson.status_counts.flagged, 1);
    assert.equal(metricsJson.reviewer_outcomes.confirmed, 1);
    assert.equal(metricsJson.avg_duration_ms, ingestJson.evaluation.duration_ms);
    assert.equal(metricsJson.p50_duration_ms, ingestJson.evaluation.duration_ms);

    // Invalid numeric query param is cleanly rejected with 400
    const badLimit = await fetch(`${baseUrl}/api/v1/calls?limit=notanumber`, {
      headers: { Authorization: 'Bearer yubi-admin-token' },
    });
    assert.equal(badLimit.status, 400);

    // Seed a failed DLQ call and replay via POST /api/v1/dlq/:callId/retry
    db.registerCallIdempotent({
      call_id: 'dlq_replay_01',
      agent_id: 'agent_int',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:05:00Z',
      policy_id: 'banking_voice',
      policy_version: '1.0.0',
      metadata: { topic: 'servicing' },
      transcript: {
        raw_transcript: 'Agent: Your PAN is ABCDE1234F.',
        normalized_text: 'AGENT: Your PAN is ABCDE1234F.',
        turns: [],
        warnings: [],
        truncated: false,
        original_length: 30,
        has_missing_speakers: false,
        is_empty: false,
      },
    });
    db.recordFailureAndDlq({
      call_id: 'dlq_replay_01',
      payload_json: JSON.stringify({
        call_id: 'dlq_replay_01',
        agent_id: 'agent_int',
        channel: 'voice',
        call_timestamp: '2026-12-01T12:05:00Z',
        metadata: { topic: 'servicing' },
        transcript: 'Agent: Your PAN is ABCDE1234F.',
      }),
      error_message: 'Transient failure',
      attempts: 3,
    });
    assert.equal(db.listDeadLetterQueue().length, 1);

    const retryRes = await fetch(`${baseUrl}/api/v1/dlq/dlq_replay_01/retry`, {
      method: 'POST',
      headers: { Authorization: 'Bearer yubi-engineer-token' },
    });
    assert.equal(retryRes.status, 200);
    const retryJson = (await retryRes.json()) as { call: { processing_status: string } };
    assert.equal(retryJson.call.processing_status, 'flagged');
    assert.equal(db.listDeadLetterQueue().length, 0);

    // Retention purge endpoint records audit event
    const purgeRes = await fetch(`${baseUrl}/api/v1/retention/purge`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer yubi-admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ retention_days: 30 }),
    });
    assert.equal(purgeRes.status, 200);
  } finally {
    server.close();
    db.close();
  }
});

test('Bug #4: purgeCallsOlderThan removes orphaned dead_letter_queue entries and updates dlq_count', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
  });

  const server = createApiServer({ orchestrator });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const seedDlqCall = (callId: string) => {
      db.registerCallIdempotent({
        call_id: callId,
        agent_id: 'agent_purge',
        channel: 'voice',
        call_timestamp: '2026-12-01T12:00:00Z',
        policy_id: 'banking_voice',
        policy_version: '1.0.0',
        metadata: { topic: 'collections' },
        transcript: {
          raw_transcript: 'Agent: Sensitive PAN ABCDE1234F.',
          normalized_text: 'AGENT: Sensitive PAN ABCDE1234F.',
          turns: [],
          warnings: [],
          truncated: false,
          original_length: 32,
          has_missing_speakers: false,
          is_empty: false,
        },
      });
      db.recordFailureAndDlq({
        call_id: callId,
        payload_json: JSON.stringify({
          call_id: callId,
          transcript: 'Agent: Sensitive PAN ABCDE1234F.',
        }),
        error_message: 'Transient failure',
        attempts: 3,
      });
    };

    seedDlqCall('dlq_old_01');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const midCutoffIso = new Date().toISOString();
    await new Promise((resolve) => setTimeout(resolve, 20));
    seedDlqCall('dlq_new_01');

    assert.equal(db.listDeadLetterQueue().length, 2);

    const partialPurge = db.purgeCallsOlderThan(midCutoffIso, 'admin_1', 'admin');
    assert.equal(partialPurge.purged_calls, 1);
    assert.deepEqual(
      db.listDeadLetterQueue().map((e) => e.call_id),
      ['dlq_new_01']
    );

    const metricsMidRes = await fetch(`${baseUrl}/api/v1/metrics`, {
      headers: { Authorization: 'Bearer yubi-readonly-token' },
    });
    assert.equal(metricsMidRes.status, 200);
    const metricsMid = (await metricsMidRes.json()) as {
      total_calls: number;
      failed_calls_count: number;
      dlq_count: number;
    };
    assert.equal(metricsMid.total_calls, 1);
    assert.equal(metricsMid.failed_calls_count, 1);
    assert.equal(metricsMid.dlq_count, 1);

    const dlqMidRes = await fetch(`${baseUrl}/api/v1/dlq`, {
      headers: { Authorization: 'Bearer yubi-admin-token' },
    });
    assert.equal(dlqMidRes.status, 200);
    const dlqMid = (await dlqMidRes.json()) as { entries: Array<{ call_id: string }> };
    assert.deepEqual(
      dlqMid.entries.map((e) => e.call_id),
      ['dlq_new_01']
    );

    // Purge remaining calls and confirm DLQ and dlq_count drop to 0
    const finalPurge = db.purgeCallsOlderThan(
      new Date(Date.now() + 60_000).toISOString(),
      'admin_1',
      'admin'
    );
    assert.equal(finalPurge.purged_calls, 1);
    assert.equal(db.listDeadLetterQueue().length, 0);

    const metricsFinalRes = await fetch(`${baseUrl}/api/v1/metrics`, {
      headers: { Authorization: 'Bearer yubi-readonly-token' },
    });
    assert.equal(metricsFinalRes.status, 200);
    const metricsFinal = (await metricsFinalRes.json()) as {
      total_calls: number;
      failed_calls_count: number;
      dlq_count: number;
    };
    assert.equal(metricsFinal.total_calls, 0);
    assert.equal(metricsFinal.failed_calls_count, 0);
    assert.equal(metricsFinal.dlq_count, 0);
  } finally {
    server.close();
    db.close();
  }
});

test('Bug #8: GET /api/v1/audit clamps non-positive and oversized limit safely', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
  });

  const server = createApiServer({ orchestrator });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    for (let i = 0; i < 505; i += 1) {
      db.recordAuditEvent({
        actor_id: 'test_actor',
        actor_role: 'admin',
        action: 'TEST_AUDIT_EVENT',
        entity_type: 'test',
        entity_id: `entity_${i}`,
        policy_version: null,
        details: { idx: i },
      });
    }

    const negOneRes = await fetch(`${baseUrl}/api/v1/audit?limit=-1`, {
      headers: { Authorization: 'Bearer yubi-admin-token' },
    });
    assert.equal(negOneRes.status, 200);
    const negOneJson = (await negOneRes.json()) as { events: Array<unknown> };
    assert.equal(negOneJson.events.length, 1);

    const zeroRes = await fetch(`${baseUrl}/api/v1/audit?limit=0`, {
      headers: { Authorization: 'Bearer yubi-admin-token' },
    });
    assert.equal(zeroRes.status, 200);
    const zeroJson = (await zeroRes.json()) as { events: Array<unknown> };
    assert.equal(zeroJson.events.length, 1);

    const largeRes = await fetch(`${baseUrl}/api/v1/audit?limit=1000`, {
      headers: { Authorization: 'Bearer yubi-admin-token' },
    });
    assert.equal(largeRes.status, 200);
    const largeJson = (await largeRes.json()) as { events: Array<unknown> };
    assert.equal(largeJson.events.length, 500);

    assert.equal(db.listAuditEvents(Number.NaN).length, 100);
  } finally {
    server.close();
    db.close();
  }
});

test('Bug #9: dashboard supports custom Bearer token and inspectCall handles api() errors via showToast', async () => {
  const html = renderDashboardHtml();
  assert.ok(html.includes('<input id="customToken" type="password" placeholder="Custom Bearer token (optional)" />'));

  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Dashboard HTML should contain an inline <script>');
  const scriptCode = scriptMatch[1]!;

  type MockElement = {
    id: string;
    value: string;
    innerHTML: string;
    textContent: string;
    listeners: Record<string, Array<() => unknown>>;
    classList: {
      add: (...cls: string[]) => void;
      remove: (...cls: string[]) => void;
      contains: (cls: string) => boolean;
    };
    addEventListener: (event: string, cb: () => unknown) => void;
  };

  const makeElement = (id: string, initialValue = '', initiallyHidden = false): MockElement => {
    const classes = new Set<string>(initiallyHidden ? ['hidden'] : []);
    return {
      id,
      value: initialValue,
      innerHTML: '',
      textContent: '',
      listeners: {},
      classList: {
        add: (...cls: string[]) => cls.forEach((c) => classes.add(c)),
        remove: (...cls: string[]) => cls.forEach((c) => classes.delete(c)),
        contains: (cls: string) => classes.has(cls),
      },
      addEventListener: function (event: string, cb: () => unknown) {
        this.listeners[event] ??= [];
        this.listeners[event]!.push(cb);
      },
    };
  };

  const elements = new Map<string, MockElement>([
    ['roleSelect', makeElement('roleSelect', 'yubi-admin-token')],
    ['customToken', makeElement('customToken', '')],
    ['toast', makeElement('toast', '', true)],
    ['tab-calls', makeElement('tab-calls', '', true)],
    ['tab-reviews', makeElement('tab-reviews', '', true)],
    ['tab-policies', makeElement('tab-policies', '', true)],
    ['tab-sandbox', makeElement('tab-sandbox', '', true)],
  ]);

  const fetchRequests: Array<{ url: string; authHeader: string | undefined }> = [];
  let failInspectRequest = false;

  const context = vm.createContext({
    URLSearchParams,
    encodeURIComponent,
    setTimeout: () => 0,
    document: {
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, makeElement(id));
        return elements.get(id)!;
      },
      querySelectorAll: () => [],
      querySelector: () => makeElement('queried'),
      addEventListener: () => undefined,
    },
    fetch: async (url: string, opts?: { headers?: Record<string, string> }) => {
      fetchRequests.push({ url, authHeader: opts?.headers?.Authorization });
      if (failInspectRequest && url.startsWith('/api/v1/calls/')) {
        return {
          ok: false,
          status: 404,
          json: async () => ({ error: 'Call not found' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total_calls: 0,
          in_flight_workers: 0,
          queue_depth: 0,
          status_counts: {},
          failed_calls_count: 0,
          dlq_count: 0,
          p50_duration_ms: 0,
          p95_duration_ms: 0,
          p99_duration_ms: 0,
          findings_by_category: {},
          findings_by_severity: {},
          reviewer_outcomes: {},
          false_positive_rate_reviewed: 0,
          calls: [],
        }),
      };
    },
  });

  vm.runInContext(scriptCode, context);
  // Allow initial refreshAll() microtasks to settle
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(context.token(), 'yubi-admin-token');

  // Whitespace-only customToken falls back to roleSelect
  elements.get('customToken')!.value = '   ';
  assert.equal(context.token(), 'yubi-admin-token');

  // Non-empty customToken is trimmed and preferred over roleSelect
  elements.get('customToken')!.value = '  custom-env-token-123  ';
  assert.equal(context.token(), 'custom-env-token-123');

  // Changing customToken triggers refreshAll() using the custom Bearer token
  const customTokenListeners = elements.get('customToken')!.listeners.change ?? [];
  assert.equal(customTokenListeners.length, 1);
  fetchRequests.length = 0;
  await customTokenListeners[0]!();
  assert.ok(fetchRequests.length > 0);
  assert.ok(fetchRequests.every((r) => r.authHeader === 'Bearer custom-env-token-123'));

  // inspectCall catches api() errors and displays toast instead of throwing an unhandled rejection
  failInspectRequest = true;
  await assert.doesNotReject(async () => {
    await context.inspectCall('missing_call');
  });
  const toastEl = elements.get('toast')!;
  assert.equal(toastEl.textContent, 'Error: Call not found');
  assert.equal(toastEl.classList.contains('hidden'), false);
});

test('Bug #10b: runThroughputBenchmark and runFullBenchmarkSuite reject invalid callsPerRun with ValidationError', async () => {
  const evalPath = path.join(ROOT_DIR, 'data', 'eval_calls.json');
  const policiesDir = path.join(ROOT_DIR, 'policies');

  for (const invalidCalls of [0, -5, Number.NaN, 1.5]) {
    await assert.rejects(
      () => runThroughputBenchmark(evalPath, policiesDir, invalidCalls, [1]),
      (err: unknown) => err instanceof ValidationError
    );
    await assert.rejects(
      () => runFullBenchmarkSuite(ROOT_DIR, invalidCalls),
      (err: unknown) => err instanceof ValidationError
    );
  }
});

test('Bug #10c: runThroughputBenchmark cleans up temp DB files in os.tmpdir() on success and failure', async () => {
  const evalPath = path.join(ROOT_DIR, 'data', 'eval_calls.json');
  const policiesDir = path.join(ROOT_DIR, 'policies');
  const invalidPoliciesDir = path.join(ROOT_DIR, 'nonexistent_policies_dir_for_test');

  const listBenchTempFiles = () =>
    new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('yubi_bench_')));

  const beforeFailure = listBenchTempFiles();
  await assert.rejects(() =>
    runThroughputBenchmark(evalPath, invalidPoliciesDir, 2, [1])
  );
  const afterFailure = listBenchTempFiles();
  const leftoverFromFailure = [...afterFailure].filter((f) => !beforeFailure.has(f));
  assert.deepEqual(leftoverFromFailure, []);

  const beforeSuccess = listBenchTempFiles();
  const results = await runThroughputBenchmark(evalPath, policiesDir, 2, [1]);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.total_calls, 2);
  const afterSuccess = listBenchTempFiles();
  const leftoverFromSuccess = [...afterSuccess].filter((f) => !beforeSuccess.has(f));
  assert.deepEqual(leftoverFromSuccess, []);
});
