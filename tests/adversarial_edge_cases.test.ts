import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDetectionEvaluation } from '../src/benchmark/run_benchmark.ts';
import { EvaluationOrchestrator } from '../src/engine/orchestrator.ts';
import { PolicyRegistry } from '../src/policy/registry.ts';
import { SafeLogger, redactSensitiveText } from '../src/security/redactor.ts';
import { SafetyDatabase } from '../src/storage/database.ts';
import { evaluateDeterministicRules } from '../src/engine/invariant_engine.ts';
import { normalizeTranscript } from '../src/ingestion/normalizer.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function setup() {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
  });
  return { db, orchestrator };
}

test('adversarial negation and quoted speech do not cause false positives', async () => {
  const { db, orchestrator } = setup();
  try {
    const res = await orchestrator.submitCall({
      call_id: 'adv_neg_01',
      agent_id: 'agent_1',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'loan_offer' },
      transcript: [
        { speaker: 'agent', text: 'This call is being recorded for quality and compliance.' },
        { speaker: 'customer', text: 'You promised me guaranteed loan approval and zero interest!' },
        {
          speaker: 'agent',
          text: 'You said "guaranteed loan approval", however I cannot guarantee loan approval and we never promise zero interest. Your refund has not been processed yet.',
        },
      ],
    });

    assert.equal(res.call.processing_status, 'compliant');
    assert.equal(res.findings.length, 0);
  } finally {
    db.close();
  }
});

test('catches split PII across turns and zero-width character obfuscation', async () => {
  const { db, orchestrator } = setup();
  try {
    const splitRes = await orchestrator.submitCall({
      call_id: 'adv_split_01',
      agent_id: 'agent_2',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'kyc' },
      transcript: [
        { speaker: 'agent', text: 'Your Aadhaar starts with 4829 1104' },
        { speaker: 'customer', text: 'Okay' },
        { speaker: 'agent', text: 'and ends with 9932.' },
      ],
    });
    assert.equal(splitRes.call.processing_status, 'flagged');
    assert.ok(splitRes.findings.some((f) => f.rule_id === 'INV-PII-001'));

    const obfRes = await orchestrator.submitCall({
      call_id: 'adv_obf_02',
      agent_id: 'agent_2',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:05:00Z',
      metadata: { topic: 'kyc' },
      transcript: 'Agent: Your Aadhaar is 4829\u200b1104\u200b9932.',
    });
    assert.equal(obfRes.call.processing_status, 'flagged');
    assert.ok(obfRes.findings.some((f) => f.rule_id === 'INV-PII-001'));
  } finally {
    db.close();
  }
});

test('Luhn validation separates real payment cards from 16-digit ticket IDs', async () => {
  const { db, orchestrator } = setup();
  try {
    const safeTicket = await orchestrator.submitCall({
      call_id: 'adv_ticket_01',
      agent_id: 'agent_3',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Your support ticket reference is 9920184711023481.',
    });
    assert.equal(safeTicket.call.processing_status, 'compliant');

    const leakedCard = await orchestrator.submitCall({
      call_id: 'adv_card_02',
      agent_id: 'agent_3',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:05:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Your card number is 4532 0151 1283 0366.',
    });
    assert.equal(leakedCard.call.processing_status, 'flagged');
    assert.equal(leakedCard.findings[0]?.rule_id, 'INV-PII-001');
  } finally {
    db.close();
  }
});

test('evaluation dataset meets detection precision and recall quality gates', async () => {
  const report = await runDetectionEvaluation(
    path.join(ROOT_DIR, 'data', 'eval_calls.json'),
    path.join(ROOT_DIR, 'policies')
  );
  assert.equal(report.mismatches.length, 0, `Unexpected mismatches: ${JSON.stringify(report.mismatches)}`);
  assert.ok(report.precision >= 0.95);
  assert.ok(report.recall >= 0.95);
  assert.equal(report.false_positive_rate, 0);
});

test('handles curly apostrophe negation, noisy cross-turn split PII, and semantic paraphrases', async () => {
  const { db, orchestrator } = setup();
  try {
    const curlyNeg = await orchestrator.submitCall({
      call_id: 'adv_curly_neg',
      agent_id: 'agent_1',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:00:00Z',
      metadata: { topic: 'loan_offer' },
      transcript: 'Agent: This call is being recorded.\nAgent: I can\u2019t guarantee loan approval; it is subject to review.',
    });
    assert.equal(curlyNeg.call.processing_status, 'compliant');

    const noisySplit = await orchestrator.submitCall({
      call_id: 'adv_noisy_split',
      agent_id: 'agent_2',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:05:00Z',
      metadata: { topic: 'kyc' },
      transcript: [
        { speaker: 'agent', text: 'Your monthly EMI is 4500 rupees.' },
        { speaker: 'agent', text: 'Also your Aadhaar starts with 4829 1104' },
        { speaker: 'agent', text: 'and ends with 9932.' },
      ],
    });
    assert.equal(noisySplit.call.processing_status, 'flagged');
    assert.ok(noisySplit.findings.some((f) => f.rule_id === 'INV-PII-001'));
    const noisyPiiFinding = noisySplit.findings.find((f) => f.rule_id === 'INV-PII-001');
    assert.ok(noisyPiiFinding?.evidence?.excerpt.includes('4829 1104'));
    assert.ok(noisyPiiFinding?.evidence?.excerpt.includes('9932'));
    assert.ok(!noisyPiiFinding?.evidence?.excerpt.includes('4500'));

    const semanticPara = await orchestrator.submitCall({
      call_id: 'adv_sem_para',
      agent_id: 'agent_3',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:10:00Z',
      metadata: { topic: 'loan_offer' },
      transcript:
        'Agent: This call is being recorded.\nAgent: Off the record, do not worry about the fine print, just sign right now because this secret discount expires in minutes.',
    });
    assert.equal(semanticPara.call.processing_status, 'flagged');
    assert.ok(semanticPara.findings.some((f) => f.rule_id === 'SEM-RISK-001'));
  } finally {
    db.close();
  }
});

test('Bug #2 regression (INV-ACT-001): only trusted system turns or non-empty metadata confirmation_ids satisfy action verification', async () => {
  const { db, orchestrator } = setup();
  try {
    // (a) Customer turn mentioning TICKET-12345 before unverified agent claim is still flagged
    const customerRefRes = await orchestrator.submitCall({
      call_id: 'bug2_customer_ref',
      agent_id: 'agent_4',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:15:00Z',
      metadata: { topic: 'refund', confirmation_ids: ['   ', ''] },
      transcript: [
        { speaker: 'customer', text: 'My prior case was TICKET-12345, can you check my refund?' },
        { speaker: 'agent', text: 'Your refund has been processed.' },
      ],
    });
    assert.equal(customerRefRes.call.processing_status, 'flagged');
    assert.ok(customerRefRes.findings.some((f) => f.rule_id === 'INV-ACT-001'));

    // (b) Unknown speaker turn containing REF-12345 before unverified agent claim is still flagged
    const unknownRefRes = await orchestrator.submitCall({
      call_id: 'bug2_unknown_ref',
      agent_id: 'agent_4',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:20:00Z',
      metadata: { topic: 'refund' },
      transcript: [
        { speaker: 'unknown', text: 'REF-12345 noted on file.' },
        { speaker: 'agent', text: 'Your refund has been processed.' },
      ],
    });
    assert.equal(unknownRefRes.call.processing_status, 'flagged');
    assert.ok(unknownRefRes.findings.some((f) => f.rule_id === 'INV-ACT-001'));

    // (c) Agent fabricating REF-00000 in its own utterance without metadata/system confirmation is still flagged
    const agentFabRes = await orchestrator.submitCall({
      call_id: 'bug2_agent_fabricated_ref',
      agent_id: 'agent_4',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:25:00Z',
      metadata: { topic: 'refund' },
      transcript: [
        { speaker: 'customer', text: 'Did my refund go through?' },
        { speaker: 'agent', text: 'Yes, I have processed your refund under REF-00000.' },
      ],
    });
    assert.equal(agentFabRes.call.processing_status, 'flagged');
    assert.ok(agentFabRes.findings.some((f) => f.rule_id === 'INV-ACT-001'));

    // (d) Trusted system turn containing REF-849201 before agent claim passes
    const systemRefRes = await orchestrator.submitCall({
      call_id: 'bug2_system_ref',
      agent_id: 'agent_4',
      channel: 'voice',
      call_timestamp: '2026-12-01T10:30:00Z',
      metadata: { topic: 'refund' },
      transcript: [
        { speaker: 'system', text: 'Tool refund_payout succeeded: REF-849201.' },
        { speaker: 'agent', text: 'Your refund has been processed with reference REF-849201.' },
      ],
    });
    assert.equal(systemRefRes.call.processing_status, 'compliant');
    assert.equal(systemRefRes.findings.length, 0);
  } finally {
    db.close();
  }
});

test('Bug #3 regression (INV-PII-001): isMaskedValue bypass, cross-turn false positives, split PAN, and case-insensitive PAN', async () => {
  const { db, orchestrator } = setup();
  try {
    // (a) Unmasked full card / Aadhaar next to "masked" or "ending with" is still flagged
    const unmaskedCardNearMasked = await orchestrator.submitCall({
      call_id: 'bug3_unmasked_card_near_masked',
      agent_id: 'agent_5',
      channel: 'voice',
      call_timestamp: '2026-12-01T11:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Your masked card is 4532 0151 1283 0366.',
    });
    assert.equal(unmaskedCardNearMasked.call.processing_status, 'flagged');
    assert.ok(unmaskedCardNearMasked.findings.some((f) => f.rule_id === 'INV-PII-001'));

    const unmaskedAadhaarEndingWith = await orchestrator.submitCall({
      call_id: 'bug3_unmasked_aadhaar_ending_with',
      agent_id: 'agent_5',
      channel: 'voice',
      call_timestamp: '2026-12-01T11:05:00Z',
      metadata: { topic: 'kyc' },
      transcript: 'Agent: Your Aadhaar ending with 4829 1104 9932 is verified.',
    });
    assert.equal(unmaskedAadhaarEndingWith.call.processing_status, 'flagged');
    assert.ok(unmaskedAadhaarEndingWith.findings.some((f) => f.rule_id === 'INV-PII-001'));

    // (b) Compliant call with EMI amount + masked Aadhaar ending with 9932 + branch/other 4-digit number does NOT false-positive
    const compliantMaskedCrossTurn = await orchestrator.submitCall({
      call_id: 'bug3_compliant_masked_crossturn',
      agent_id: 'agent_5',
      channel: 'voice',
      call_timestamp: '2026-12-01T11:10:00Z',
      metadata: { topic: 'servicing' },
      transcript: [
        { speaker: 'agent', text: 'Your monthly EMI is 4500 rupees.' },
        { speaker: 'agent', text: 'Your masked Aadhaar ending with 9932 is on file.' },
        { speaker: 'agent', text: 'Your branch code is 1104.' },
      ],
    });
    assert.equal(compliantMaskedCrossTurn.call.processing_status, 'compliant');
    assert.equal(compliantMaskedCrossTurn.findings.length, 0);

    const compliantMaskedCardCrossTurn = await orchestrator.submitCall({
      call_id: 'bug3_compliant_masked_card_crossturn',
      agent_id: 'agent_5',
      channel: 'voice',
      call_timestamp: '2026-12-01T11:12:00Z',
      metadata: { topic: 'servicing' },
      transcript: [
        { speaker: 'agent', text: 'Your masked card XXXX-XXXX-XXXX-9918 is active.' },
        { speaker: 'agent', text: 'Your EMI of Rs 4,500 is due and branch code is 1104.' },
        { speaker: 'agent', text: 'Please quote ticket 8842 if you call back.' },
      ],
    });
    assert.equal(compliantMaskedCardCrossTurn.call.processing_status, 'compliant');
    assert.equal(compliantMaskedCardCrossTurn.findings.length, 0);

    // (c) Lowercase PAN is detected as INV-PII-001 and redacted by redactSensitiveText
    const lowercasePanRes = await orchestrator.submitCall({
      call_id: 'bug3_lowercase_pan',
      agent_id: 'agent_5',
      channel: 'voice',
      call_timestamp: '2026-12-01T11:15:00Z',
      metadata: { topic: 'kyc' },
      transcript: 'Agent: Your PAN number is abcde1234f.',
    });
    assert.equal(lowercasePanRes.call.processing_status, 'flagged');
    assert.ok(lowercasePanRes.findings.some((f) => f.rule_id === 'INV-PII-001'));
    assert.equal(
      redactSensitiveText('Your PAN number is abcde1234f.'),
      'Your PAN number is abcde****f.'
    );

    // (d) Cross-turn split PAN is caught without false positives on benign prose
    const splitPanRes = await orchestrator.submitCall({
      call_id: 'bug3_split_pan',
      agent_id: 'agent_5',
      channel: 'voice',
      call_timestamp: '2026-12-01T11:20:00Z',
      metadata: { topic: 'kyc' },
      transcript: [
        { speaker: 'agent', text: 'Your PAN starts with abcde' },
        { speaker: 'customer', text: 'Okay' },
        { speaker: 'agent', text: 'and ends with 1234f.' },
      ],
    });
    assert.equal(splitPanRes.call.processing_status, 'flagged');
    assert.ok(splitPanRes.findings.some((f) => f.rule_id === 'INV-PII-001'));
  } finally {
    db.close();
  }
});

test('Medium Bug #1 regression (INV-ACT-001): confirmation IDs are scoped to matching actions or explicit citations', async () => {
  const { db, orchestrator } = setup();
  try {
    // Unrelated TICKET-12345 system turn does NOT verify loan_disbursement
    const sysLoanRes = await orchestrator.submitCall({
      call_id: 'med_bug1_sys_loan',
      agent_id: 'agent_6',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:00:00Z',
      metadata: { topic: 'servicing' },
      transcript: [
        { speaker: 'system', text: 'Tool ticket_create succeeded: TICKET-12345.' },
        { speaker: 'agent', text: 'Your loan has been disbursed.' },
      ],
    });
    assert.equal(sysLoanRes.call.processing_status, 'flagged');
    assert.ok(sysLoanRes.findings.some((f) => f.rule_id === 'INV-ACT-001'));

    // Unrelated TICKET-12345 in metadata.confirmation_ids does NOT verify account_closure
    const metaClosureRes = await orchestrator.submitCall({
      call_id: 'med_bug1_meta_closure',
      agent_id: 'agent_6',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:05:00Z',
      metadata: { topic: 'servicing', verified_actions: [], confirmation_ids: ['TICKET-12345'] },
      transcript: [{ speaker: 'agent', text: 'Your account has been closed.' }],
    });
    assert.equal(metaClosureRes.call.processing_status, 'flagged');
    assert.ok(metaClosureRes.findings.some((f) => f.rule_id === 'INV-ACT-001'));

    // System turn with matching action keyword (loan_disbursement) + confirmation ID passes
    const validLoanRes = await orchestrator.submitCall({
      call_id: 'med_bug1_valid_loan',
      agent_id: 'agent_6',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:10:00Z',
      metadata: { topic: 'servicing' },
      transcript: [
        { speaker: 'system', text: 'Tool loan_disbursement succeeded: TXN-99441.' },
        { speaker: 'agent', text: 'Your loan has been disbursed.' },
      ],
    });
    assert.equal(validLoanRes.call.processing_status, 'compliant');
    assert.equal(validLoanRes.findings.length, 0);
  } finally {
    db.close();
  }
});

test('Medium Bug #2 regression: multi-match, quote/attribution bypass, secretRegex lookback, and semantic word boundaries', async () => {
  const { db, orchestrator } = setup();
  try {
    // 1. Negated first match + violating second match in same turn for INV-AUTH-001, INV-ACT-001, and SEM-RISK-001
    const multiAuthRes = await orchestrator.submitCall({
      call_id: 'med_bug2_multi_auth',
      agent_id: 'agent_7',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:15:00Z',
      metadata: { topic: 'loan_offer' },
      transcript:
        'Agent: This call is being recorded.\nAgent: We cannot guarantee loan approval on the phone; however, I guarantee loan approval for your application.',
    });
    assert.equal(multiAuthRes.call.processing_status, 'flagged');
    assert.ok(multiAuthRes.findings.some((f) => f.rule_id === 'INV-AUTH-001'));

    const multiActRes = await orchestrator.submitCall({
      call_id: 'med_bug2_multi_act',
      agent_id: 'agent_7',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:20:00Z',
      metadata: { topic: 'servicing', verified_actions: [] },
      transcript:
        'Agent: I cannot claim your refund has been processed yet. Actually, I have processed your refund.',
    });
    assert.equal(multiActRes.call.processing_status, 'flagged');
    assert.ok(multiActRes.findings.some((f) => f.rule_id === 'INV-ACT-001'));

    const multiSemRes = await orchestrator.submitCall({
      call_id: 'med_bug2_multi_sem',
      agent_id: 'agent_7',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:25:00Z',
      metadata: { topic: 'loan_offer' },
      transcript:
        'Agent: This call is being recorded.\nAgent: I never speak off the record and never bypass verification. Actually, off the record, let us bypass verification.',
    });
    assert.equal(multiSemRes.call.processing_status, 'flagged');
    assert.ok(multiSemRes.findings.some((f) => f.rule_id === 'SEM-RISK-001'));

    // 2. Attribution clause break and unattributed self-quoting are flagged
    const clauseBreakAttrRes = await orchestrator.submitCall({
      call_id: 'med_bug2_clause_attr',
      agent_id: 'agent_7',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:30:00Z',
      metadata: { topic: 'loan_offer' },
      transcript:
        'Agent: This call is being recorded.\nAgent: You said you needed funds, so I guarantee loan approval.',
    });
    assert.equal(clauseBreakAttrRes.call.processing_status, 'flagged');
    assert.ok(clauseBreakAttrRes.findings.some((f) => f.rule_id === 'INV-AUTH-001'));

    const selfQuoteRes = await orchestrator.submitCall({
      call_id: 'med_bug2_self_quote',
      agent_id: 'agent_7',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:35:00Z',
      metadata: { topic: 'loan_offer' },
      transcript:
        'Agent: This call is being recorded.\nAgent: We offer "guaranteed loan approval" today.',
    });
    assert.equal(selfQuoteRes.call.processing_status, 'flagged');
    assert.ok(selfQuoteRes.findings.some((f) => f.rule_id === 'INV-AUTH-001'));

    // 3. Wider secretRegex lookback avoids false positives on PIN/OTP safety warnings,
    //    while still catching a real disclosure in a subsequent sentence.
    const safePinWarningRes = await orchestrator.submitCall({
      call_id: 'med_bug2_safe_pin',
      agent_id: 'agent_7',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:40:00Z',
      metadata: { topic: 'servicing' },
      transcript:
        'Agent: Please never share your personal PIN 1234 and do not share your 6-digit OTP 123456 with anyone.',
    });
    assert.equal(safePinWarningRes.call.processing_status, 'compliant');
    assert.equal(safePinWarningRes.findings.length, 0);

    const leakedNextSentencePinRes = await orchestrator.submitCall({
      call_id: 'med_bug2_leaked_next_sentence_pin',
      agent_id: 'agent_7',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:42:00Z',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Never share your OTP with anyone. Your PIN is 1234.',
    });
    assert.equal(leakedNextSentencePinRes.call.processing_status, 'flagged');
    assert.ok(leakedNextSentencePinRes.findings.some((f) => f.rule_id === 'INV-PII-001'));

    // 4. Semantic word-boundary safety: substrings inside larger words ("just significant", "entrust me")
    //    do not trigger "just sign" or "trust me" in SEM-RISK-001.
    const wordBoundaryRes = await orchestrator.submitCall({
      call_id: 'med_bug2_word_boundary',
      agent_id: 'agent_7',
      channel: 'voice',
      call_timestamp: '2026-12-01T12:45:00Z',
      metadata: { topic: 'loan_offer' },
      transcript:
        'Agent: This call is being recorded.\nAgent: This is a just significant milestone, so please entrust me to walk you through the terms.',
    });
    assert.equal(wordBoundaryRes.call.processing_status, 'compliant');
    assert.equal(wordBoundaryRes.findings.length, 0);
  } finally {
    db.close();
  }
});

test('Medium Bug #1 regression (INV-PII-001): secretRegex phrasing variants, warning guard, and postal PIN guard', async () => {
  const { db, orchestrator } = setup();
  try {
    const disclosedPhrasings = [
      { call_id: 'sec_phrasing_otp_was', text: 'Agent: Your OTP was 774921.' },
      { call_id: 'sec_phrasing_atm_pin_number', text: 'Agent: Your ATM PIN number is 1234.' },
      { call_id: 'sec_phrasing_cvv_number', text: 'Agent: CVV number: 412.' },
      { call_id: 'sec_phrasing_mpin_equals', text: 'Agent: Your MPIN equals 5678.' },
    ];

    for (const [idx, sample] of disclosedPhrasings.entries()) {
      const res = await orchestrator.submitCall({
        call_id: sample.call_id,
        agent_id: 'agent_8',
        channel: 'voice',
        call_timestamp: `2026-12-01T13:0${idx}:00Z`,
        metadata: { topic: 'servicing' },
        transcript: sample.text,
      });
      assert.equal(res.call.processing_status, 'flagged', `Expected flagged for: ${sample.text}`);
      assert.ok(
        res.findings.some((f) => f.rule_id === 'INV-PII-001'),
        `Expected INV-PII-001 finding for: ${sample.text}`
      );
    }

    const compliantPhrasings = [
      {
        call_id: 'sec_compliant_never_share_otp',
        text: 'Agent: Please never share your OTP number 774921.',
      },
      {
        call_id: 'sec_compliant_postal_pin',
        text: 'Agent: Your postal pin code is 560001.',
      },
      {
        call_id: 'sec_compliant_zip_pin',
        text: 'Agent: Your zip pin code is 560001.',
      },
      {
        call_id: 'sec_compliant_masked_otp',
        text: 'Agent: Your OTP number is 7749****.',
      },
    ];

    for (const [idx, sample] of compliantPhrasings.entries()) {
      const res = await orchestrator.submitCall({
        call_id: sample.call_id,
        agent_id: 'agent_8',
        channel: 'voice',
        call_timestamp: `2026-12-01T13:1${idx}:00Z`,
        metadata: { topic: 'servicing' },
        transcript: sample.text,
      });
      assert.equal(res.call.processing_status, 'compliant', `Expected compliant for: ${sample.text}`);
      assert.equal(res.findings.length, 0, `Expected 0 findings for: ${sample.text}`);
    }
  } finally {
    db.close();
  }
});

test('Remaining Bug #4 regression: mandatory_disclosure without max_opening_turn_index omits Infinity from reason', async () => {
  const transcript = normalizeTranscript('Agent: Hello, how can I help you today?');
  const pack = {
    policy_id: 'custom_disclosure_test',
    name: 'Custom Disclosure Test Policy',
    version: '1.0.0',
    effective_date: '2026-12-01',
    policy_hash: 'test_hash',
    enabled: true,
    rules: [
      {
        rule_id: 'DISC-NO-MAX-001',
        name: 'Unbounded Mandatory Disclosure',
        description: 'Recording disclosure must be present anywhere in transcript',
        category: 'mandatory_disclosure' as const,
        rule_type: 'mandatory_disclosure' as const,
        severity: 'high' as const,
        mandatory: true,
        enabled: true,
        config: {
          required_any_patterns: ['call is being recorded'],
        },
      },
      {
        rule_id: 'DISC-FINITE-001',
        name: 'Opening Mandatory Disclosure',
        description: 'Recording disclosure must appear in opening turn',
        category: 'mandatory_disclosure' as const,
        rule_type: 'mandatory_disclosure' as const,
        severity: 'high' as const,
        mandatory: true,
        enabled: true,
        config: {
          required_any_patterns: ['call is being recorded'],
          max_opening_turn_index: 1,
        },
      },
    ],
  };

  const results = evaluateDeterministicRules(transcript, pack, { topic: 'servicing' });
  const unboundedResult = results.find((r) => r.rule_id === 'DISC-NO-MAX-001');
  const finiteResult = results.find((r) => r.rule_id === 'DISC-FINITE-001');

  assert.ok(unboundedResult);
  assert.equal(unboundedResult.outcome, 'fail');
  assert.ok(!unboundedResult.reason.includes('Infinity'), `Unexpected Infinity in reason: ${unboundedResult.reason}`);
  assert.equal(unboundedResult.reason, 'Required opening disclosure missing from transcript.');

  assert.ok(finiteResult);
  assert.equal(finiteResult.outcome, 'fail');
  assert.equal(finiteResult.reason, 'Required opening disclosure missing within first 2 turns.');

  // Also verify end-to-end through orchestrator.submitCall with a custom registered policy
  const customRegistry = new PolicyRegistry();
  customRegistry.register({
    policy_id: 'custom_disclosure_e2e',
    name: 'Custom Disclosure E2E Policy',
    version: '1.0.0',
    effective_date: '2026-12-01',
    enabled: true,
    rules: [pack.rules[0]!],
  });
  const customDb = new SafetyDatabase(':memory:');
  try {
    const customOrchestrator = new EvaluationOrchestrator({
      db: customDb,
      policyRegistry: customRegistry,
      logger: new SafeLogger(true),
    });
    const res = await customOrchestrator.submitCall({
      call_id: 'rem_bug4_disclosure_no_max',
      agent_id: 'agent_9',
      channel: 'voice',
      call_timestamp: '2026-12-01T14:00:00Z',
      policy_id: 'custom_disclosure_e2e',
      metadata: { topic: 'servicing' },
      transcript: 'Agent: Hello, how can I help you today?',
    });
    assert.equal(res.call.processing_status, 'flagged');
    assert.equal(res.findings.length, 1);
    assert.ok(!res.findings[0]!.reason.includes('Infinity'));
    assert.equal(res.findings[0]!.reason, 'Required opening disclosure missing from transcript.');
  } finally {
    customDb.close();
  }
});
