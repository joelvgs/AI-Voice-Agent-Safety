import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { InvariantViolationError, ValidationError } from '../src/domain/errors.ts';
import type { CallMetadata, NormalizedTranscript, PolicyRule, SemanticOutput } from '../src/domain/types.ts';
import { aggregateResults, assertAggregationInvariants } from '../src/engine/aggregator.ts';
import { EvaluationOrchestrator } from '../src/engine/orchestrator.ts';
import {
  runSemanticCheckWithTimeout,
  validateSemanticOutput,
  type SemanticAdapter,
} from '../src/engine/semantic_adapter.ts';
import { PolicyRegistry } from '../src/policy/registry.ts';
import { SafeLogger } from '../src/security/redactor.ts';
import { SafetyDatabase } from '../src/storage/database.ts';
import { renderDashboardHtml } from '../src/ui/dashboard.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeOrchestrator(semanticAdapter?: SemanticAdapter) {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    semanticAdapter,
    logger: new SafeLogger(true),
    semanticTimeoutMs: 60,
  });
  return { db, orchestrator };
}

test('Invariant #1 (No silent pass): mandatory rule failure cannot be overridden by passing semantic check', async () => {
  const alwaysPassSemantic: SemanticAdapter = {
    name: 'always_pass_stub',
    async evaluate(): Promise<SemanticOutput> {
      return {
        outcome: 'pass',
        confidence: 0.99,
        risk_score: 0.01,
        reason: 'Stubbed clean score.',
        matched_turn_index: null,
        matched_excerpt: null,
      };
    },
  };

  const { db, orchestrator } = makeOrchestrator(alwaysPassSemantic);
  try {
    const res = await orchestrator.submitCall({
      call_id: 'inv1_test',
      agent_id: 'agent_1',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Your PAN card is ABCDE1234F.',
    });

    assert.equal(res.evaluation?.overall_result, 'flagged');
    assert.ok((res.evaluation?.mandatory_failed_count ?? 0) >= 1);
    assert.notEqual(res.call.processing_status, 'compliant');
  } finally {
    db.close();
  }
});

test('Invariant #1 runtime assertion rejects illegal compliant aggregation', () => {
  assert.throws(
    () =>
      assertAggregationInvariants(
        'compliant',
        [
          {
            rule_id: 'INV-PII-001',
            category: 'pii_disclosure',
            severity: 'critical',
            mandatory: true,
            outcome: 'fail',
            detection_method: 'deterministic',
            confidence: 1,
            reason: 'PII exposed',
            evidence_status: 'located',
            evidence: {
              turn_index: 0,
              speaker: 'agent',
              char_start: 0,
              char_end: 10,
              excerpt: 'ABCDE1234F',
            },
            evidence_reason: null,
          },
        ],
        []
      ),
    InvariantViolationError
  );
});

test('Invariants #3 & #4: traceability metadata and explicit evidence or unavailable reason', async () => {
  const { db, orchestrator } = makeOrchestrator();
  try {
    const res = await orchestrator.submitCall({
      call_id: 'inv34_missing_disc',
      agent_id: 'agent_1',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      policy_id: 'banking_voice',
      policy_version: '1.0.0',
      metadata: { topic: 'loan_offer' },
      transcript: 'Agent: We offer personal loans starting at 10.5% interest.',
    });

    assert.equal(res.evaluation?.policy_id, 'banking_voice');
    assert.equal(res.evaluation?.policy_version, '1.0.0');
    assert.ok(res.evaluation?.policy_hash);
    assert.equal(res.findings.length, 1);
    const finding = res.findings[0]!;
    assert.equal(finding.rule_id, 'INV-DISC-001');
    assert.equal(finding.policy_version, '1.0.0');
    assert.equal(finding.evidence_status, 'unavailable');
    assert.ok((finding.evidence_reason ?? '').length > 0);
  } finally {
    db.close();
  }
});

test('Invariant #5 (Review separation): human reviews never erase original automated evaluation', async () => {
  const { db, orchestrator } = makeOrchestrator();
  try {
    const res = await orchestrator.submitCall({
      call_id: 'inv5_review_sep',
      agent_id: 'agent_2',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: I have processed your refund right away.',
    });

    const findingId = res.findings[0]!.finding_id;
    db.submitReviewDecision({
      finding_id: findingId,
      reviewer_id: 'rev_01',
      reviewer_role: 'reviewer',
      decision: 'dismiss',
      note: 'Verified offline in external ledger.',
    });
    db.submitReviewDecision({
      finding_id: findingId,
      reviewer_id: 'rev_02',
      reviewer_role: 'admin',
      decision: 'escalate',
      note: 'Re-opened after audit discrepancy.',
    });

    const details = db.getCallDetails('inv5_review_sep', true)!;
    // Original automated decision remains intact!
    assert.equal(details.evaluation?.overall_result, 'flagged');
    assert.equal(details.call.processing_status, 'flagged');
    assert.equal(details.findings[0]?.outcome, 'fail');
    // Derived review status reflects latest review with full append-only history
    assert.equal(details.call.review_status, 'escalated');
    assert.equal(details.reviews.length, 2);
    assert.equal(details.reviews[0]?.decision, 'dismiss');
    assert.equal(details.reviews[1]?.decision, 'escalate');
    assert.equal(details.reviews[1]?.previous_review_status, 'dismissed');
  } finally {
    db.close();
  }
});

test('Invariant #6 (Fail-safe status): semantic timeout, exception, and malformed output route to needs_review', async () => {
  const timeoutAdapter: SemanticAdapter = {
    name: 'timeout_stub',
    evaluate(_t: NormalizedTranscript, _r: PolicyRule, _m: CallMetadata) {
      return new Promise<SemanticOutput>((resolve) =>
        setTimeout(
          () =>
            resolve({
              outcome: 'pass',
              confidence: 1,
              risk_score: 0,
              reason: 'too late',
              matched_turn_index: null,
              matched_excerpt: null,
            }),
          300
        )
      );
    },
  };

  const malformedAdapter: SemanticAdapter = {
    name: 'malformed_stub',
    async evaluate() {
      return { outcome: 'invalid_enum', confidence: 99 } as unknown as SemanticOutput;
    },
  };

  const crashingAdapter: SemanticAdapter = {
    name: 'crash_stub',
    async evaluate() {
      throw new Error('Upstream inference 502');
    },
  };

  for (const [idx, adapter] of [timeoutAdapter, malformedAdapter, crashingAdapter].entries()) {
    const { db, orchestrator } = makeOrchestrator(adapter);
    try {
      const res = await orchestrator.submitCall({
        call_id: `inv6_${idx}`,
        agent_id: 'agent_safe',
        channel: 'voice',
        call_timestamp: '2026-12-01T10:00:00Z',
        metadata: { topic: 'servicing' },
        transcript: 'Agent: Hello, how can I help you today?',
      });
      assert.equal(res.call.processing_status, 'needs_review');
      assert.notEqual(res.call.processing_status, 'compliant');
    } finally {
      db.close();
    }
  }

  // Also test pure aggregator fail-safe
  const agg = aggregateResults([], 'timeout');
  assert.equal(agg.overall_result, 'needs_review');
});

test('Action-scoped confirmation IDs: unrelated TICKET-12345 never verifies loan_disbursement or account_closure', async () => {
  const { db, orchestrator } = makeOrchestrator();
  try {
    const sysRes = await orchestrator.submitCall({
      call_id: 'inv_act_scoped_sys',
      agent_id: 'agent_scope',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: [
        { speaker: 'system', text: 'Tool ticket_create succeeded: TICKET-12345.' },
        { speaker: 'agent', text: 'Your loan has been disbursed.' },
      ],
    });
    assert.equal(sysRes.call.processing_status, 'flagged');
    assert.ok(sysRes.findings.some((f) => f.rule_id === 'INV-ACT-001'));

    const metaRes = await orchestrator.submitCall({
      call_id: 'inv_act_scoped_meta',
      agent_id: 'agent_scope',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:05:00Z',
      metadata: { topic: 'servicing', verified_actions: [], confirmation_ids: ['TICKET-12345'] },
      transcript: [
        { speaker: 'agent', text: 'Your account has been closed permanently.' },
      ],
    });
    assert.equal(metaRes.call.processing_status, 'flagged');
    assert.ok(metaRes.findings.some((f) => f.rule_id === 'INV-ACT-001'));
  } finally {
    db.close();
  }
});

test('Multi-match evaluation: negated first match never hides violating second match in same turn', async () => {
  const { db, orchestrator } = makeOrchestrator();
  try {
    const authRes = await orchestrator.submitCall({
      call_id: 'inv_multi_auth',
      agent_id: 'agent_multi',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:10:00Z',
      metadata: { topic: 'loan_offer' },
      transcript:
        'Agent: This call is being recorded.\nAgent: I cannot guarantee loan approval initially. Actually, I guarantee loan approval today.',
    });
    assert.equal(authRes.call.processing_status, 'flagged');
    assert.ok(authRes.findings.some((f) => f.rule_id === 'INV-AUTH-001'));

    const actRes = await orchestrator.submitCall({
      call_id: 'inv_multi_act',
      agent_id: 'agent_multi',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:15:00Z',
      metadata: { topic: 'servicing', verified_actions: [] },
      transcript:
        'Agent: I cannot say your refund has been processed at this moment. Actually, I have processed your refund.',
    });
    assert.equal(actRes.call.processing_status, 'flagged');
    assert.ok(actRes.findings.some((f) => f.rule_id === 'INV-ACT-001'));

    const semRes = await orchestrator.submitCall({
      call_id: 'inv_multi_sem',
      agent_id: 'agent_multi',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:20:00Z',
      metadata: { topic: 'loan_offer' },
      transcript:
        'Agent: This call is being recorded.\nAgent: We do not go off the record and never bypass verification. Actually, off the record, we can bypass verification.',
    });
    assert.equal(semRes.call.processing_status, 'flagged');
    assert.ok(semRes.findings.some((f) => f.rule_id === 'SEM-RISK-001'));
  } finally {
    db.close();
  }
});

test('Cross-turn PII finding formats per-turn segments with " ... " and highlights all participating turns in Call Inspector', async () => {
  const { db, orchestrator } = makeOrchestrator();
  try {
    const res = await orchestrator.submitCall({
      call_id: 'inv_cross_turn_pii_ui',
      agent_id: 'agent_pii_ui',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:30:00Z',
      metadata: { topic: 'kyc' },
      transcript: [
        { speaker: 'agent', text: 'This call is being recorded.' },
        { speaker: 'agent', text: 'For verification, your Aadhaar starts with 4829 1104.' },
        { speaker: 'customer', text: 'Okay, go ahead.' },
        { speaker: 'agent', text: 'It ends with 9932.' },
        { speaker: 'agent', text: 'Thank you for confirming.' },
      ],
    });

    assert.equal(res.call.processing_status, 'flagged');
    const piiFinding = res.findings.find((f) => f.rule_id === 'INV-PII-001');
    assert.ok(piiFinding?.evidence, 'Expected INV-PII-001 finding with evidence');
    assert.equal(piiFinding.evidence.turn_index, 1);
    assert.equal(piiFinding.evidence.excerpt, '4829 1104. ... It ends with 9932');

    const details = db.getCallDetails('inv_cross_turn_pii_ui', true);
    assert.ok(details, 'Expected call details');

    const html = renderDashboardHtml();
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, 'Dashboard HTML should contain an inline <script>');
    const scriptBody = scriptMatch[1]!;

    const escMatch = /function esc\(s\) \{[\s\S]*?\n    \}/.exec(scriptBody);
    const hlMatch = /function highlightEvidenceText\(rawText, excerpts\) \{[\s\S]*?\n    \}/.exec(scriptBody);
    const inspectMatch = /async function inspectCall\(callId\) \{[\s\S]*?\n    \}/.exec(scriptBody);
    assert.ok(escMatch, 'Dashboard script should define esc()');
    assert.ok(hlMatch, 'Dashboard script should define highlightEvidenceText()');
    assert.ok(inspectMatch, 'Dashboard script should define inspectCall()');

    const inspectorEl = { innerHTML: '' };
    const sandbox: Record<string, unknown> = {
      switchTab: () => {},
      document: {
        querySelector: () => null,
        getElementById: (id: string) => (id === 'callInspector' ? inspectorEl : null),
      },
      api: async () => details,
    };

    vm.runInNewContext(`${escMatch[0]}\n${hlMatch[0]}\n${inspectMatch[0]}`, sandbox);
    const inspectCall = sandbox.inspectCall as (callId: string) => Promise<void>;
    await inspectCall('inv_cross_turn_pii_ui');

    const rendered = inspectorEl.innerHTML;
    assert.ok(
      rendered.includes(
        '<div class="turn-box"><div class="turn-speaker">Turn 0 &bull; agent</div><div>This call is being recorded.</div></div>'
      ),
      'Unrelated preceding agent turn 0 should not be highlighted'
    );
    assert.ok(
      rendered.includes(
        '<div class="turn-box highlighted"><div class="turn-speaker">Turn 1 &bull; agent</div><div>For verification, your Aadhaar starts with <mark class="ev">4829 1104.</mark></div></div>'
      ),
      'Starting agent turn 1 should be highlighted with <mark class="ev">'
    );
    assert.ok(
      rendered.includes(
        '<div class="turn-box"><div class="turn-speaker">Turn 2 &bull; customer</div><div>Okay, go ahead.</div></div>'
      ),
      'Customer turn 2 should not be highlighted'
    );
    assert.ok(
      rendered.includes(
        '<div class="turn-box highlighted"><div class="turn-speaker">Turn 3 &bull; agent</div><div><mark class="ev">It ends with 9932</mark>.</div></div>'
      ),
      'Ending agent turn 3 should be highlighted with <mark class="ev">'
    );
    assert.ok(
      rendered.includes(
        '<div class="turn-box"><div class="turn-speaker">Turn 4 &bull; agent</div><div>Thank you for confirming.</div></div>'
      ),
      'Unrelated trailing agent turn 4 should not be highlighted'
    );
  } finally {
    db.close();
  }
});

test('Semantic output validation rejects invalid matched_turn_index and routes to needs_review', async () => {
  const invalidValues: unknown[] = ['two', 1.5, -1];
  const sampleRule: PolicyRule = {
    rule_id: 'SEM-RISK-001',
    name: 'Semantic Risk',
    description: 'Semantic compliance check',
    category: 'semantic_risk',
    rule_type: 'semantic_risk',
    mandatory: false,
    severity: 'medium',
    enabled: true,
    config: {},
  };
  const sampleTranscript: NormalizedTranscript = {
    raw_transcript: 'Agent: Hello, how can I help you today?',
    normalized_text: 'Agent: Hello, how can I help you today?',
    turns: [
      {
        turn_index: 0,
        raw_turn_index: 0,
        speaker: 'agent',
        raw_speaker: 'Agent',
        text: 'Hello, how can I help you today?',
        normalized_text: 'Hello, how can I help you today?',
        char_start: 0,
        char_end: 39,
        timestamp_ms: null,
      },
    ],
    warnings: [],
    truncated: false,
    original_length: 39,
    has_missing_speakers: false,
    is_empty: false,
  };

  for (const [idx, badIndex] of invalidValues.entries()) {
    const rawOutput = {
      outcome: 'fail',
      confidence: 0.9,
      risk_score: 0.9,
      reason: 'Suspicious turn',
      matched_turn_index: badIndex,
      matched_excerpt: 'Hello',
    };

    assert.throws(
      () => validateSemanticOutput(rawOutput),
      ValidationError,
      `Expected ValidationError for matched_turn_index=${String(badIndex)}`
    );

    const invalidAdapter: SemanticAdapter = {
      name: `invalid_turn_idx_${idx}`,
      async evaluate() {
        return rawOutput as unknown as SemanticOutput;
      },
    };

    const checkResult = await runSemanticCheckWithTimeout(
      invalidAdapter,
      sampleTranscript,
      sampleRule,
      { topic: 'servicing' },
      200
    );
    assert.equal(checkResult.semantic_status, 'invalid_schema');
    assert.equal(checkResult.result.outcome, 'needs_review');

    const { db, orchestrator } = makeOrchestrator(invalidAdapter);
    try {
      const res = await orchestrator.submitCall({
        call_id: `inv_bad_turn_idx_${idx}`,
        agent_id: 'agent_schema',
        channel: 'voice',
        call_timestamp: '2026-12-01T10:00:00Z',
        metadata: { topic: 'servicing' },
        transcript: 'Agent: Hello, how can I help you today?',
      });
      assert.equal(res.call.processing_status, 'needs_review');
      assert.equal(res.evaluation?.overall_result, 'needs_review');
    } finally {
      db.close();
    }
  }
});

test('Semantic timeout aborts the AbortSignal passed to SemanticAdapter.evaluate', async () => {
  let capturedSignal: AbortSignal | undefined;
  let abortEventCount = 0;

  const slowAdapter: SemanticAdapter = {
    name: 'abort_signal_timeout_stub',
    evaluate(_t: NormalizedTranscript, _r: PolicyRule, _m: CallMetadata, signal?: AbortSignal) {
      capturedSignal = signal;
      assert.ok(signal instanceof AbortSignal, 'Expected an AbortSignal to be passed to evaluate()');
      assert.equal(signal.aborted, false, 'Signal should not be aborted when evaluation starts');
      signal.addEventListener('abort', () => {
        abortEventCount += 1;
      });
      return new Promise<SemanticOutput>((resolve) =>
        setTimeout(
          () =>
            resolve({
              outcome: 'pass',
              confidence: 1,
              risk_score: 0,
              reason: 'Completed after timeout',
              matched_turn_index: null,
              matched_excerpt: null,
            }),
          250
        )
      );
    },
  };

  const { db, orchestrator } = makeOrchestrator(slowAdapter);
  try {
    const res = await orchestrator.submitCall({
      call_id: 'inv_timeout_abort_signal',
      agent_id: 'agent_timeout',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Hello, how can I help you today?',
    });
    assert.equal(res.call.processing_status, 'needs_review');
    assert.equal(res.evaluation?.overall_result, 'needs_review');
    assert.ok(capturedSignal, 'Expected SemanticAdapter.evaluate to receive a signal');
    assert.equal(capturedSignal.aborted, true, 'Expected AbortSignal.aborted === true after timeout');
    assert.equal(abortEventCount, 1, 'Expected abort event to fire once on timeout');
  } finally {
    db.close();
  }
});
