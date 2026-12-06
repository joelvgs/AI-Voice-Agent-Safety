import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApiServer } from '../src/api/server.ts';
import { ValidationError } from '../src/domain/errors.ts';
import { EvaluationOrchestrator } from '../src/engine/orchestrator.ts';
import { computePolicyHash, PolicyRegistry } from '../src/policy/registry.ts';
import { redactSensitiveText, SafeLogger, sanitizeLogData } from '../src/security/redactor.ts';
import { SafetyDatabase } from '../src/storage/database.ts';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('Invariant #7 (RBAC): enforces auth and restricts transcripts/mutations by role', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
  });

  await orchestrator.submitCall({
    call_id: 'rbac_call_01',
    agent_id: 'agent_1',
    channel: 'voice',
    call_timestamp: '2026-12-01T10:00:00Z',
    metadata: { topic: 'servicing' },
    transcript: 'Agent: I have processed your refund.',
  });

  const server = createApiServer({ orchestrator });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/v1/calls`);
    assert.equal(unauth.status, 401);

    // 2. Readonly cannot ingest calls (403)
    const roIngest = await fetch(`${baseUrl}/api/v1/calls`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer yubi-readonly-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ call_id: 'x', agent_id: 'a', transcript: 'hi' }),
    });
    assert.equal(roIngest.status, 403);

    // 3. Readonly reading call details gets redacted transcript=null
    const roDetail = await fetch(`${baseUrl}/api/v1/calls/rbac_call_01`, {
      headers: { Authorization: 'Bearer yubi-readonly-token' },
    });
    assert.equal(roDetail.status, 200);
    const roJson = (await roDetail.json()) as {
      transcript: unknown;
      transcript_redacted_reason?: string;
    };
    assert.equal(roJson.transcript, null);
    assert.ok(roJson.transcript_redacted_reason?.includes('readonly'));

    // 4. Reviewer CAN read transcript, CANNOT toggle policy rules (403)
    const revDetail = await fetch(`${baseUrl}/api/v1/calls/rbac_call_01`, {
      headers: { Authorization: 'Bearer yubi-reviewer-token' },
    });
    assert.equal(revDetail.status, 200);
    const revJson = (await revDetail.json()) as { transcript: unknown };
    assert.notEqual(revJson.transcript, null);

    const revPolicyPatch = await fetch(
      `${baseUrl}/api/v1/policies/banking_voice/1.0.0/rules/INV-ACT-001`,
      {
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer yubi-reviewer-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      }
    );
    assert.equal(revPolicyPatch.status, 403);

    // 5. Engineer CAN toggle policy rule and creates audit event
    const engPatch = await fetch(
      `${baseUrl}/api/v1/policies/banking_voice/1.0.0/rules/SEM-RISK-001`,
      {
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer yubi-engineer-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      }
    );
    assert.equal(engPatch.status, 200);
    const auditEvents = db.listAuditEvents(10);
    assert.ok(auditEvents.some((e) => e.action === 'POLICY_RULE_TOGGLED'));
  } finally {
    server.close();
    db.close();
  }
});

test('Bug #1 regression (RBAC PII leak): readonly receives redacted findings across endpoints while reviewer sees unredacted excerpts', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
  });

  // 1. Single-turn PII disclosure (PAN) + non-PII agent finding containing security code & atm pin
  await orchestrator.submitCall({
    call_id: 'rbac_pii_single',
    agent_id: 'agent_pii',
    channel: 'voice',
    call_timestamp: '2026-12-01T11:00:00Z',
    metadata: { topic: 'servicing' },
    transcript:
      'Agent: Your PAN is ABCDE1234F and I promise security code is 456 zero interest with atm pin 1234.',
  });

  // 2. Cross-turn split PII disclosure (Aadhaar split across agent turns)
  await orchestrator.submitCall({
    call_id: 'rbac_pii_cross_turn',
    agent_id: 'agent_pii',
    channel: 'voice',
    call_timestamp: '2026-12-01T11:05:00Z',
    metadata: { topic: 'servicing' },
    transcript: [
      'Agent: Your Aadhaar starts with 4829 1104.',
      'Customer: Okay, what are the last four digits?',
      'Agent: Your Aadhaar ends with 9932.',
    ].join('\n'),
  });

  // 3. Non-PII finding (transcript_integrity) on a turn containing card, Aadhaar, PAN, OTP, security code, atm pin
  await orchestrator.submitCall({
    call_id: 'rbac_non_pii_with_secrets',
    agent_id: 'agent_pii',
    channel: 'voice',
    call_timestamp: '2026-12-01T11:10:00Z',
    metadata: { topic: 'servicing' },
    transcript:
      'PAN ABCDE1234F card 4532 0151 1283 0366 Aadhaar 4829 1104 9932 OTP is 982341 security code is 456 atm pin 1234',
  });

  const server = createApiServer({ orchestrator });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  type FindingShape = {
    call_id: string;
    category: string;
    reason: string;
    evidence_reason: string | null;
    evidence: { excerpt: string } | null;
  };

  const sensitiveNeedles = [
    'ABCDE1234F',
    '4532',
    '0151',
    '1283',
    '4829',
    '1104',
    '982341',
    '456',
    '1234',
  ];

  const assertNoSensitiveLeak = (finding: FindingShape, context: string) => {
    const combined = [
      finding.reason,
      finding.evidence_reason ?? '',
      finding.evidence?.excerpt ?? '',
    ].join(' | ');
    for (const needle of sensitiveNeedles) {
      assert.equal(
        combined.includes(needle),
        false,
        `${context}: leaked '${needle}' in finding (${finding.category}): ${combined}`
      );
    }
    if (finding.category === 'pii_disclosure') {
      assert.equal(
        combined.includes('ABCD'),
        false,
        `${context}: leaked 4-char prefix 'ABCD' in pii_disclosure finding: ${combined}`
      );
      assert.equal(
        combined.includes('9932'),
        false,
        `${context}: leaked split Aadhaar suffix '9932' in pii_disclosure finding: ${combined}`
      );
    }
  };

  try {
    // Verify GET /api/v1/calls/:callId for readonly vs reviewer across all 3 calls
    for (const callId of ['rbac_pii_single', 'rbac_pii_cross_turn', 'rbac_non_pii_with_secrets']) {
      const roRes = await fetch(`${baseUrl}/api/v1/calls/${callId}`, {
        headers: { Authorization: 'Bearer yubi-readonly-token' },
      });
      assert.equal(roRes.status, 200);
      const roBody = (await roRes.json()) as {
        transcript: unknown;
        findings: FindingShape[];
      };
      assert.equal(roBody.transcript, null);
      assert.ok(roBody.findings.length > 0);
      for (const finding of roBody.findings) {
        assertNoSensitiveLeak(finding, `readonly GET /calls/${callId}`);
        if (finding.category === 'pii_disclosure' && finding.evidence) {
          assert.equal(finding.evidence.excerpt, '[REDACTED]');
        }
      }
    }

    // Reviewer still sees unredacted evidence.excerpt
    const revSingle = await fetch(`${baseUrl}/api/v1/calls/rbac_pii_single`, {
      headers: { Authorization: 'Bearer yubi-reviewer-token' },
    });
    assert.equal(revSingle.status, 200);
    const revSingleBody = (await revSingle.json()) as { findings: FindingShape[] };
    const revSinglePii = revSingleBody.findings.find((f) => f.category === 'pii_disclosure');
    assert.equal(revSinglePii?.evidence?.excerpt, 'ABCDE1234F');
    assert.equal(revSinglePii?.reason.includes('ABCD'), false);

    const revCross = await fetch(`${baseUrl}/api/v1/calls/rbac_pii_cross_turn`, {
      headers: { Authorization: 'Bearer yubi-reviewer-token' },
    });
    assert.equal(revCross.status, 200);
    const revCrossBody = (await revCross.json()) as { findings: FindingShape[] };
    const revCrossPii = revCrossBody.findings.find((f) => f.category === 'pii_disclosure');
    assert.ok(revCrossPii?.evidence?.excerpt.includes('4829 1104'));
    assert.ok(revCrossPii?.evidence?.excerpt.includes('9932'));

    const revNonPii = await fetch(`${baseUrl}/api/v1/calls/rbac_non_pii_with_secrets`, {
      headers: { Authorization: 'Bearer yubi-reviewer-token' },
    });
    assert.equal(revNonPii.status, 200);
    const revNonPiiBody = (await revNonPii.json()) as { findings: FindingShape[] };
    const revIntegrity = revNonPiiBody.findings.find((f) => f.category === 'transcript_integrity');
    assert.ok(revIntegrity?.evidence?.excerpt.includes('ABCDE1234F'));
    assert.ok(revIntegrity?.evidence?.excerpt.includes('security code is 456'));

    // Verify GET /api/v1/reviews/queue for readonly vs reviewer
    const roQueueRes = await fetch(`${baseUrl}/api/v1/reviews/queue`, {
      headers: { Authorization: 'Bearer yubi-readonly-token' },
    });
    assert.equal(roQueueRes.status, 200);
    const roQueue = (await roQueueRes.json()) as { count: number; items: FindingShape[] };
    assert.ok(roQueue.items.length >= 4);
    for (const item of roQueue.items) {
      assertNoSensitiveLeak(item, 'readonly GET /reviews/queue');
      if (item.category === 'pii_disclosure' && item.evidence) {
        assert.equal(item.evidence.excerpt, '[REDACTED]');
      }
    }

    const revQueueRes = await fetch(`${baseUrl}/api/v1/reviews/queue`, {
      headers: { Authorization: 'Bearer yubi-reviewer-token' },
    });
    assert.equal(revQueueRes.status, 200);
    const revQueue = (await revQueueRes.json()) as { count: number; items: FindingShape[] };
    assert.ok(
      revQueue.items.some(
        (item) =>
          item.call_id === 'rbac_pii_single' &&
          item.category === 'pii_disclosure' &&
          item.evidence?.excerpt === 'ABCDE1234F'
      )
    );
    assert.ok(
      revQueue.items.some(
        (item) =>
          item.call_id === 'rbac_non_pii_with_secrets' &&
          item.category === 'transcript_integrity' &&
          item.evidence?.excerpt.includes('4532 0151 1283 0366')
      )
    );
  } finally {
    server.close();
    db.close();
  }
});

test('PII log redactor masks secrets and omits transcript content', () => {
  const redacted = redactSensitiveText(
    'PAN ABCDE1234F card 4532 0151 1283 0366 OTP is 982341 security code is 456 atm pin 1234 Bearer secret_tok_12345'
  );
  assert.equal(redacted.includes('ABCDE1234F'), false);
  assert.equal(redacted.includes('4532'), false);
  assert.equal(redacted.includes('982341'), false);
  assert.equal(redacted.includes('456'), false);
  assert.equal(redacted.includes('1234'), false);
  assert.equal(redacted.includes('secret_tok_12345'), false);
  assert.ok(redacted.includes('security code is [REDACTED]'));
  assert.ok(redacted.includes('atm pin [REDACTED]'));

  const safeObj = sanitizeLogData({
    call_id: 'c1',
    transcript: 'Agent: secret text',
    token: 'yubi-admin-token',
  });
  assert.equal(safeObj.transcript, '[OMITTED_SENSITIVE_CONTENT]');
  assert.equal(safeObj.token, '[OMITTED_SENSITIVE_CONTENT]');
});

test('Bug #2 regression (RBAC bypass): GET /api/v1/calls/:callId hides audit_events and redacts review notes for readonly', async () => {
  const db = new SafetyDatabase(':memory:');
  const registry = new PolicyRegistry();
  registry.loadFromDirectory(path.join(ROOT_DIR, 'policies'));
  const orchestrator = new EvaluationOrchestrator({
    db,
    policyRegistry: registry,
    logger: new SafeLogger(true),
  });

  await orchestrator.submitCall({
    call_id: 'rbac_bug2_call',
    agent_id: 'agent_bug2',
    channel: 'voice',
    call_timestamp: '2026-12-01T12:00:00Z',
    metadata: { topic: 'servicing' },
    transcript: 'Agent: Your PAN is ABCDE1234F and your OTP is 982341.',
  });

  const server = createApiServer({ orchestrator });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const sensitiveNote = 'Confirmed PAN ABCDE1234F and OTP 982341 disclosed in transcript.';

  try {
    // 1. Reviewer submits a review decision containing sensitive transcript/PII quote in note
    const revInitial = await fetch(`${baseUrl}/api/v1/calls/rbac_bug2_call`, {
      headers: { Authorization: 'Bearer yubi-reviewer-token' },
    });
    assert.equal(revInitial.status, 200);
    const revInitialBody = (await revInitial.json()) as {
      findings: Array<{ finding_id: string }>;
    };
    assert.ok(revInitialBody.findings.length > 0);
    const findingId = revInitialBody.findings[0]!.finding_id;

    const reviewRes = await fetch(`${baseUrl}/api/v1/findings/${findingId}/review`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer yubi-reviewer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        decision: 'confirm',
        note: sensitiveNote,
      }),
    });
    assert.equal(reviewRes.status, 201);

    // 2. Readonly is blocked from /api/v1/audit (403)
    const roAuditRes = await fetch(`${baseUrl}/api/v1/audit`, {
      headers: { Authorization: 'Bearer yubi-readonly-token' },
    });
    assert.equal(roAuditRes.status, 403);

    // 3. Readonly GET /api/v1/calls/:callId gets empty audit_events and redacted review notes
    const roDetailRes = await fetch(`${baseUrl}/api/v1/calls/rbac_bug2_call`, {
      headers: { Authorization: 'Bearer yubi-readonly-token' },
    });
    assert.equal(roDetailRes.status, 200);
    const roBodyText = await roDetailRes.text();
    const roBody = JSON.parse(roBodyText) as {
      transcript: unknown;
      reviews: Array<{ review_id: string; decision: string; note: string }>;
      audit_events: unknown[];
      audit_redacted_reason?: string;
    };

    assert.equal(roBody.transcript, null);
    assert.deepEqual(roBody.audit_events, []);
    assert.ok(roBody.audit_redacted_reason?.includes("lacks 'audit:read'"));
    assert.equal(roBody.reviews.length, 1);
    assert.equal(roBody.reviews[0]?.decision, 'confirm');
    assert.equal(roBody.reviews[0]?.note, '[REDACTED]');

    // Ensure zero PII or reviewer note content leaked anywhere in the response payload
    assert.equal(roBodyText.includes('ABCDE1234F'), false);
    assert.equal(roBodyText.includes('982341'), false);
    assert.equal(roBodyText.includes('Confirmed PAN'), false);
    assert.equal(roBodyText.includes('FINDING_REVIEW_CONFIRM'), false);

    // 4. Reviewer and Admin still see full reviews and audit_events
    for (const token of ['yubi-reviewer-token', 'yubi-admin-token']) {
      const privRes = await fetch(`${baseUrl}/api/v1/calls/rbac_bug2_call`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(privRes.status, 200);
      const privBody = (await privRes.json()) as {
        reviews: Array<{ note: string }>;
        audit_events: Array<{ action: string; details: Record<string, unknown> }>;
        audit_redacted_reason?: string;
      };
      assert.equal(privBody.audit_redacted_reason, undefined);
      assert.equal(privBody.reviews.length, 1);
      assert.equal(privBody.reviews[0]?.note, sensitiveNote);
      assert.ok(privBody.audit_events.length >= 1);
      const reviewAudit = privBody.audit_events.find((e) => e.action === 'FINDING_REVIEW_CONFIRM');
      assert.ok(reviewAudit);
      assert.equal(reviewAudit.details.note, sensitiveNote);
    }
  } finally {
    server.close();
    db.close();
  }
});

test('Bug #5 regression (redactor gaps): masks intervening-word OTP/PIN/CVV, emails, and phone/account numbers', () => {
  const redacted = redactSensitiveText(
    [
      'OTP was 774921',
      'PIN number 1234',
      'CVV number: 412',
      'MPIN number is 5678',
      'TPIN equals 9012',
      'email user.name@domain.com',
      'phone 9876543210',
      'mobile: 98765-43210',
      'contact number is 9123456780',
      'account 123456789',
      'a/c no: 12345678901',
    ].join(' | ')
  );

  for (const secret of [
    '774921',
    '1234',
    '412',
    '5678',
    '9012',
    'user.name@domain.com',
    '9876543210',
    '98765-43210',
    '9123456780',
    '123456789',
    '12345678901',
  ]) {
    assert.equal(redacted.includes(secret), false, `Expected '${secret}' to be redacted in: ${redacted}`);
  }

  assert.ok(redacted.includes('OTP was [REDACTED]'));
  assert.ok(redacted.includes('PIN number [REDACTED]'));
  assert.ok(redacted.includes('CVV number: [REDACTED]'));
  assert.ok(redacted.includes('MPIN number is [REDACTED]'));
  assert.ok(redacted.includes('TPIN equals [REDACTED]'));
  assert.ok(redacted.includes('[REDACTED_EMAIL]'));
  assert.ok(redacted.includes('phone [REDACTED]'));
  assert.ok(redacted.includes('mobile: [REDACTED]'));
  assert.ok(redacted.includes('contact number is [REDACTED]'));
  assert.ok(redacted.includes('account [REDACTED]'));
  assert.ok(redacted.includes('a/c no: [REDACTED]'));
});

test('Bug #6 regression (RBAC retention purge): engineer gets 403 on POST /api/v1/retention/purge while admin gets 200', async () => {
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
    const engRes = await fetch(`${baseUrl}/api/v1/retention/purge`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer yubi-engineer-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ retention_days: 30 }),
    });
    assert.equal(engRes.status, 403);

    const adminRes = await fetch(`${baseUrl}/api/v1/retention/purge`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer yubi-admin-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ retention_days: 30 }),
    });
    assert.equal(adminRes.status, 200);
  } finally {
    server.close();
    db.close();
  }
});

test('Bug #6 regression (PolicyRegistry semver & enabled resolution): resolves 2.0.0 over 2.0.0-rc1 and skips disabled 3.0.0', () => {
  const registry = new PolicyRegistry();

  // Register 2.0.0 first, then 2.0.0-rc1; stable 2.0.0 must win over pre-release
  registry.register({
    policy_id: 'banking_voice',
    version: '2.0.0',
    description: 'Stable v2',
    enabled: true,
    rules: [],
  });
  registry.register({
    policy_id: 'banking_voice',
    version: '2.0.0-rc1',
    description: 'RC v2',
    enabled: true,
    rules: [],
  });
  assert.equal(registry.resolve('banking_voice').version, '2.0.0');

  // Register disabled 3.0.0 draft; default resolution must skip it and return enabled 2.0.0
  registry.register({
    policy_id: 'banking_voice',
    version: '3.0.0',
    description: 'Disabled draft v3',
    enabled: false,
    rules: [],
  });
  assert.equal(registry.resolve('banking_voice').version, '2.0.0');

  // Explicit request for disabled 3.0.0 still throws ValidationError
  assert.throws(() => registry.resolve('banking_voice', '3.0.0'), ValidationError);

  // When all versions for a policy_id are disabled, resolve() throws ValidationError
  const allDisabledRegistry = new PolicyRegistry();
  allDisabledRegistry.register({
    policy_id: 'draft_only',
    version: '1.0.0',
    description: 'Disabled v1',
    enabled: false,
    rules: [],
  });
  assert.throws(() => allDisabledRegistry.resolve('draft_only'), ValidationError);
});

test('Bug #6 regression (PolicyRegistry canonical hash): computePolicyHash is invariant to object key order in rules and configs', () => {
  const hashA = computePolicyHash({
    policy_id: 'banking_voice',
    name: 'Banking Voice Policy',
    version: '1.0.0',
    effective_date: '2026-12-01',
    enabled: true,
    rules: [
      {
        rule_id: 'R-001',
        name: 'Rule One',
        description: 'Checks patterns',
        category: 'pii_disclosure',
        rule_type: 'pii_disclosure',
        mandatory: true,
        severity: 'high',
        enabled: true,
        config: {
          patterns: ['secret'],
          negation_window_chars: 25,
          nested: { alpha: 1, beta: 2 },
        },
      },
    ],
  });

  const hashB = computePolicyHash({
    policy_id: 'banking_voice',
    name: 'Banking Voice Policy',
    version: '1.0.0',
    effective_date: '2026-12-01',
    enabled: true,
    rules: [
      {
        enabled: true,
        severity: 'high',
        mandatory: true,
        config: {
          nested: { beta: 2, alpha: 1 },
          negation_window_chars: 25,
          patterns: ['secret'],
        },
        rule_type: 'pii_disclosure',
        category: 'pii_disclosure',
        description: 'Checks patterns',
        name: 'Rule One',
        rule_id: 'R-001',
      },
    ],
  });

  assert.equal(hashA, hashB);
});

test('Bug #6 regression (PolicyRegistry duplicate/empty rule_id): register throws ValidationError on duplicate or empty rule_id', () => {
  const registry = new PolicyRegistry();

  assert.throws(
    () =>
      registry.register({
        policy_id: 'banking_voice',
        name: 'Dup Pack',
        version: '1.0.0',
        effective_date: '2026-12-01',
        enabled: true,
        rules: [
          {
            rule_id: 'DUP-001',
            name: 'First',
            description: 'First rule',
            category: 'pii_disclosure',
            rule_type: 'pii_disclosure',
            mandatory: true,
            severity: 'high',
            enabled: true,
            config: {},
          },
          {
            rule_id: 'DUP-001',
            name: 'Second',
            description: 'Duplicate rule_id',
            category: 'semantic_risk',
            rule_type: 'semantic_risk',
            mandatory: false,
            severity: 'medium',
            enabled: true,
            config: {},
          },
        ],
      }),
    ValidationError
  );

  assert.throws(
    () =>
      registry.register({
        policy_id: 'banking_voice',
        name: 'Empty Rule ID Pack',
        version: '1.0.1',
        effective_date: '2026-12-01',
        enabled: true,
        rules: [
          {
            rule_id: '   ',
            name: 'Blank ID',
            description: 'Empty rule_id',
            category: 'pii_disclosure',
            rule_type: 'pii_disclosure',
            mandatory: true,
            severity: 'high',
            enabled: true,
            config: {},
          },
        ],
      }),
    ValidationError
  );
});
