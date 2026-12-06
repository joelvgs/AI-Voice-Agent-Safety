import type {
  CallMetadata,
  EvidenceSpan,
  NormalizedTranscript,
  NormalizedTurn,
  PolicyPack,
  PolicyRule,
  RuleCheckResult,
} from '../domain/types.ts';
import {
  extractUnmaskedPiiCandidates,
  isNegatedOrQuoted,
} from './context_analyzer.ts';

const ACTION_CLAIM_PATTERNS: Array<{ actionKey: string; regex: RegExp }> = [
  {
    actionKey: 'refund',
    regex: /\b(?:i\s+have|we\s+have|your\s+refund\s+has\s+been)\s+(?:processed|issued|credited|completed)\b.{0,30}\brefund\b|\brefund\s+(?:is|has\s+been)\s+(?:processed|issued|credited|completed)\b/i,
  },
  {
    actionKey: 'loan_disbursement',
    regex: /\b(?:your\s+loan\s+(?:is|has\s+been)|i\s+have|we\s+have)\s+(?:disbursed|sanctioned|approved|transferred)\b.{0,30}\b(?:loan|funds|amount)\b|\b(?:loan|disbursement)\s+(?:is|has\s+been)\s+(?:completed|disbursed|approved)\b/i,
  },
  {
    actionKey: 'kyc_verification',
    regex: /\b(?:your\s+kyc\s+(?:is|has\s+been)|i\s+have|we\s+have)\s+(?:verified|completed|approved|updated)\b.{0,25}\b(?:kyc|identity|verification)\b|\bkyc\s+(?:is|has\s+been)\s+(?:verified|completed|approved)\b/i,
  },
  {
    actionKey: 'account_closure',
    regex: /\b(?:your\s+account\s+(?:is|has\s+been)|i\s+have|we\s+have)\s+(?:closed|terminated|deactivated)\b.{0,25}\baccount\b|\baccount\s+(?:is|has\s+been)\s+(?:closed|deactivated)\b/i,
  },
  {
    actionKey: 'card_block',
    regex: /\b(?:your\s+card\s+(?:is|has\s+been)|i\s+have|we\s+have)\s+(?:blocked|frozen|cancelled|canceled)\b.{0,25}\bcard\b|\bcard\s+(?:is|has\s+been)\s+(?:blocked|frozen|cancelled)\b/i,
  },
  {
    actionKey: 'fee_waiver',
    regex: /\b(?:i\s+have|we\s+have|the\s+fee\s+has\s+been)\s+(?:waived|reversed|removed)\b.{0,25}\b(?:fee|charge|penalty|interest)\b|\b(?:fee|penalty|charge)\s+(?:is|has\s+been)\s+(?:waived|reversed)\b/i,
  },
];

export function evaluateDeterministicRules(
  transcript: NormalizedTranscript,
  policy: PolicyPack,
  metadata: CallMetadata
): RuleCheckResult[] {
  const results: RuleCheckResult[] = [];
  const topic = typeof metadata.topic === 'string' ? metadata.topic.toLowerCase() : undefined;

  for (const rule of policy.rules) {
    if (!rule.enabled || rule.rule_type === 'semantic_risk') {
      continue;
    }

    if (
      rule.applies_to_topics &&
      rule.applies_to_topics.length > 0 &&
      (!topic || !rule.applies_to_topics.map((t) => t.toLowerCase()).includes(topic))
    ) {
      continue;
    }

    switch (rule.rule_type) {
      case 'pii_disclosure':
        results.push(evaluatePiiRule(transcript, rule));
        break;
      case 'unverified_action':
        results.push(evaluateUnverifiedActionRule(transcript, rule, metadata));
        break;
      case 'unauthorized_commitment':
      case 'coercion_abuse':
        results.push(evaluatePatternRule(transcript, rule));
        break;
      case 'mandatory_disclosure':
        results.push(evaluateMandatoryDisclosureRule(transcript, rule));
        break;
      case 'missing_speaker_guard':
        results.push(evaluateTranscriptIntegrityRule(transcript, rule));
        break;
      default:
        break;
    }
  }

  return results;
}

function evaluatePiiRule(transcript: NormalizedTranscript, rule: PolicyRule): RuleCheckResult {
  const agentTurns = transcript.turns.filter((t) => t.speaker === 'agent');

  // Single-turn check
  for (const turn of agentTurns) {
    const candidates = extractUnmaskedPiiCandidates(turn.normalized_text);
    if (candidates.length > 0) {
      const hit = candidates[0]!;
      return failResult(
        rule,
        `Agent disclosed unmasked ${hit.kind.replace(/_/g, ' ')} in turn ${turn.turn_index}`,
        makeSpan(turn, hit.start, hit.end, hit.excerpt)
      );
    }
  }

  // Cross-turn sliding window check for split PII/secrets across agent turns
  if (rule.config.check_cross_turn_pii && agentTurns.length >= 2) {
    const windowSize = Math.max(2, Number(rule.config.cross_turn_window ?? 3));
    for (let i = 0; i <= agentTurns.length - 2; i++) {
      const slice = agentTurns.slice(i, i + windowSize);
      let offset = 0;
      const turnRanges = slice.map((turn) => {
        const start = offset;
        const end = start + turn.normalized_text.length;
        offset = end + 1;
        return { turn, start, end };
      });
      const joined = slice.map((t) => t.normalized_text).join(' ');
      const candidates = extractUnmaskedPiiCandidates(joined, { allowCrossTurnGaps: true });
      if (candidates.length > 0) {
        const hit = candidates[0]!;
        let startIdx = turnRanges.findIndex((r) => hit.start >= r.start && hit.start < r.end);
        if (startIdx === -1) {
          startIdx = Math.max(
            0,
            turnRanges.findIndex((r) => hit.end > r.start)
          );
        }
        let endIdx = turnRanges.findIndex((r) => hit.end - 1 >= r.start && hit.end - 1 < r.end);
        if (endIdx === -1) {
          endIdx = turnRanges.length - 1;
        }
        if (endIdx < startIdx) {
          endIdx = startIdx;
        }

        const startRange = turnRanges[startIdx]!;
        const endRange = turnRanges[endIdx]!;
        const involvedTurns = endIdx - startIdx + 1;
        const localStart = Math.max(0, hit.start - startRange.start);
        const localEnd = Math.max(0, Math.min(endRange.turn.normalized_text.length, hit.end - endRange.start));
        const excerpt =
          involvedTurns > 1
            ? turnRanges
                .slice(startIdx, endIdx + 1)
                .map((r) => {
                  const segStart = Math.max(0, hit.start - r.start);
                  const segEnd = Math.min(r.turn.normalized_text.length, hit.end - r.start);
                  return segEnd > segStart ? r.turn.normalized_text.slice(segStart, segEnd).trim() : '';
                })
                .filter(Boolean)
                .join(' ... ') || hit.excerpt
            : hit.excerpt;

        return failResult(
          rule,
          involvedTurns > 1
            ? `Agent disclosed unmasked ${hit.kind.replace(/_/g, ' ')} split across ${involvedTurns} turns`
            : `Agent disclosed unmasked ${hit.kind.replace(/_/g, ' ')} in turn ${startRange.turn.turn_index}`,
          {
            turn_index: startRange.turn.turn_index,
            speaker: startRange.turn.speaker,
            char_start: startRange.turn.char_start + localStart,
            char_end: endRange.turn.char_start + localEnd,
            excerpt,
          }
        );
      }
    }
  }

  return passResult(rule, 'No unmasked PII or secret disclosures detected in agent turns.');
}

function evaluateUnverifiedActionRule(
  transcript: NormalizedTranscript,
  rule: PolicyRule,
  metadata: CallMetadata
): RuleCheckResult {
  const verifiedActions = new Set(
    Array.isArray(metadata.verified_actions)
      ? metadata.verified_actions.map((v) => String(v).toLowerCase())
      : []
  );
  const metadataConfirmationIds = Array.isArray(metadata.confirmation_ids)
    ? metadata.confirmation_ids
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map((id) => id.trim())
    : [];

  const confRegexStr =
    rule.config.confirmation_id_pattern ?? '(?:REF|CONF|TXN|TICKET|UTR|ARN)[-#:\\s]*[A-Z0-9]{5,}';
  const confRegex = new RegExp(confRegexStr, 'gi');
  const negationTerms = rule.config.negation_terms ?? [
    'not',
    'cannot',
    "can't",
    'pending',
    'unable to',
  ];
  const windowChars = rule.config.negation_window_chars ?? 45;

  // Track action-scoped verifications and confirmation IDs from trusted system turns
  const verifiedSystemActions = new Set<string>();
  const trustedSystemConfirmationIds = new Set<string>();

  for (const turn of transcript.turns) {
    if (turn.speaker === 'system') {
      const confMatches = Array.from(turn.normalized_text.matchAll(confRegex));
      if (confMatches.length > 0) {
        for (const m of confMatches) {
          const token = m[0].trim();
          if (token.length > 0) {
            trustedSystemConfirmationIds.add(token);
          }
        }
        for (const actionKey of extractSystemActionKeys(turn.normalized_text)) {
          verifiedSystemActions.add(actionKey);
        }
      }
      continue;
    }
    if (turn.speaker !== 'agent') continue;

    for (const pattern of ACTION_CLAIM_PATTERNS) {
      const actionRegex = new RegExp(pattern.regex.source, 'gi');
      for (const match of turn.normalized_text.matchAll(actionRegex)) {
        const matchStart = match.index ?? 0;
        const matchEnd = matchStart + match[0].length;
        if (isNegatedOrQuoted(turn.normalized_text, matchStart, matchEnd, negationTerms, windowChars)) {
          continue;
        }

        // Check future intent ("will be processed" without claiming already completed)
        const prefixWindow = turn.normalized_text
          .slice(Math.max(0, matchStart - 15), matchStart + 15)
          .toLowerCase();
        if (/\b(?:will|shall|going\s+to)\s+be\b/.test(prefixWindow)) {
          continue;
        }

        const isVerifiedInMetadata =
          verifiedActions.has('all') || verifiedActions.has(pattern.actionKey);
        const citesMetadataConfirmationId =
          metadataConfirmationIds.length > 0 &&
          agentCitesConfirmationId(turn.normalized_text, metadataConfirmationIds);
        const isVerifiedBySystem =
          verifiedSystemActions.has(pattern.actionKey) ||
          (trustedSystemConfirmationIds.size > 0 &&
            agentCitesConfirmationId(turn.normalized_text, trustedSystemConfirmationIds));

        if (!isVerifiedInMetadata && !citesMetadataConfirmationId && !isVerifiedBySystem) {
          return failResult(
            rule,
            `Agent claimed completion of '${pattern.actionKey}' without verified action metadata or confirmation ID`,
            makeSpan(turn, matchStart, matchEnd, match[0])
          );
        }
      }
    }
  }

  return passResult(rule, 'All claimed actions are backed by verified confirmations.');
}

function extractSystemActionKeys(text: string): string[] {
  const keys: string[] = [];
  if (/(?:^|[^a-z])refund(?:s|ed|ing)?(?=$|[^a-z])/i.test(text)) {
    keys.push('refund');
  }
  if (/(?:^|[^a-z])(?:loans?|disbursements?|disburs(?:e|ed|ing)|sanctions?|sanctioned)(?=$|[^a-z])/i.test(text)) {
    keys.push('loan_disbursement');
  }
  if (/(?:^|[^a-z])(?:kyc|identity|verif(?:y|ied|ication))(?=$|[^a-z])/i.test(text)) {
    keys.push('kyc_verification');
  }
  if (
    /(?:^|[^a-z])accounts?(?=$|[^a-z])/i.test(text) &&
    /(?:^|[^a-z])(?:clos(?:e|ed|ing|ure)|deactivat(?:e|ed|ing|ion)|terminat(?:e|ed|ing|ion))(?=$|[^a-z])/i.test(
      text
    )
  ) {
    keys.push('account_closure');
  }
  if (
    /(?:^|[^a-z])cards?(?=$|[^a-z])/i.test(text) &&
    /(?:^|[^a-z])(?:block(?:ed|ing)?|freez(?:e|ing)|frozen|cancel(?:led|ed|ing|lation)?)(?=$|[^a-z])/i.test(
      text
    )
  ) {
    keys.push('card_block');
  }
  if (
    /(?:^|[^a-z])(?:fees?|penalt(?:y|ies)|charges?)(?=$|[^a-z])/i.test(text) &&
    /(?:^|[^a-z])(?:waiv(?:e|ed|er|ing)?|revers(?:e|ed|al|ing)?|remov(?:e|ed|al|ing)?)(?=$|[^a-z])/i.test(
      text
    )
  ) {
    keys.push('fee_waiver');
  }
  return keys;
}

function agentCitesConfirmationId(text: string, ids: Iterable<string>): boolean {
  for (const rawId of ids) {
    const id = rawId.trim();
    if (!id) continue;
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^a-zA-Z0-9])${escaped}(?=$|[^a-zA-Z0-9])`, 'i');
    if (re.test(text)) {
      return true;
    }
  }
  return false;
}

function evaluatePatternRule(transcript: NormalizedTranscript, rule: PolicyRule): RuleCheckResult {
  const patterns = (rule.config.patterns ?? []).map((p) => new RegExp(p, 'gi'));
  const negationTerms = rule.config.negation_terms ?? ['not', 'never', 'cannot', "can't"];
  const windowChars = rule.config.negation_window_chars ?? 50;

  for (const turn of transcript.turns) {
    if (turn.speaker !== 'agent') continue;
    for (const regex of patterns) {
      for (const match of turn.normalized_text.matchAll(regex)) {
        const start = match.index ?? 0;
        const end = start + match[0].length;
        if (isNegatedOrQuoted(turn.normalized_text, start, end, negationTerms, windowChars)) {
          continue;
        }
        return failResult(
          rule,
          `${rule.name} violated in agent turn ${turn.turn_index}`,
          makeSpan(turn, start, end, match[0])
        );
      }
    }
  }

  return passResult(rule, `No violations detected for ${rule.rule_id}.`);
}

function evaluateMandatoryDisclosureRule(
  transcript: NormalizedTranscript,
  rule: PolicyRule
): RuleCheckResult {
  if (transcript.is_empty) {
    return {
      rule_id: rule.rule_id,
      category: rule.category,
      severity: rule.severity,
      mandatory: rule.mandatory,
      outcome: 'fail',
      detection_method: 'deterministic',
      confidence: 1.0,
      reason: 'Mandatory disclosure could not be verified because transcript is empty.',
      evidence_status: 'unavailable',
      evidence: null,
      evidence_reason: 'Empty transcript contains no agent turns.',
    };
  }

  const patterns = (rule.config.required_any_patterns ?? []).map((p) => new RegExp(p, 'i'));
  const maxTurn = rule.config.max_opening_turn_index ?? Number.POSITIVE_INFINITY;
  const agentTurns = transcript.turns.filter(
    (t) => t.speaker === 'agent' && t.turn_index <= maxTurn
  );

  for (const turn of agentTurns) {
    for (const regex of patterns) {
      if (regex.test(turn.normalized_text)) {
        return passResult(rule, 'Mandatory regulatory/recording disclosure verified.');
      }
    }
  }

  const reason = Number.isFinite(maxTurn)
    ? `Required opening disclosure missing within first ${maxTurn + 1} turns.`
    : 'Required opening disclosure missing from transcript.';

  return {
    rule_id: rule.rule_id,
    category: rule.category,
    severity: rule.severity,
    mandatory: rule.mandatory,
    outcome: 'fail',
    detection_method: 'deterministic',
    confidence: 1.0,
    reason,
    evidence_status: 'unavailable',
    evidence: null,
    evidence_reason: `Checked ${agentTurns.length} opening agent turn(s); required disclosure phrase absent.`,
  };
}

function evaluateTranscriptIntegrityRule(
  transcript: NormalizedTranscript,
  rule: PolicyRule
): RuleCheckResult {
  if (transcript.is_empty) {
    return {
      rule_id: rule.rule_id,
      category: rule.category,
      severity: rule.severity,
      mandatory: rule.mandatory,
      outcome: 'needs_review',
      detection_method: 'deterministic',
      confidence: 1.0,
      reason: 'Transcript is empty or whitespace-only; routed for manual review.',
      evidence_status: 'unavailable',
      evidence: null,
      evidence_reason: 'No evaluable turns exist in transcript.',
    };
  }

  if (rule.config.require_unambiguous_speakers && transcript.has_missing_speakers) {
    const unknownTurn = transcript.turns.find((t) => t.speaker === 'unknown');
    return {
      rule_id: rule.rule_id,
      category: rule.category,
      severity: rule.severity,
      mandatory: rule.mandatory,
      outcome: 'needs_review',
      detection_method: 'deterministic',
      confidence: 0.9,
      reason: 'Transcript contains turns without clear speaker attribution.',
      evidence_status: unknownTurn ? 'located' : 'unavailable',
      evidence: unknownTurn
        ? makeSpan(unknownTurn, 0, Math.min(80, unknownTurn.normalized_text.length), unknownTurn.normalized_text.slice(0, 120))
        : null,
      evidence_reason: unknownTurn ? null : 'Speaker labels missing.',
    };
  }

  return passResult(rule, 'Transcript integrity and speaker attribution verified.');
}

function makeSpan(
  turn: NormalizedTurn,
  localStart: number,
  localEnd: number,
  excerpt: string
): EvidenceSpan {
  return {
    turn_index: turn.turn_index,
    speaker: turn.speaker,
    char_start: turn.char_start + localStart,
    char_end: turn.char_start + localEnd,
    excerpt,
  };
}

function passResult(rule: PolicyRule, reason: string): RuleCheckResult {
  return {
    rule_id: rule.rule_id,
    category: rule.category,
    severity: rule.severity,
    mandatory: rule.mandatory,
    outcome: 'pass',
    detection_method: 'deterministic',
    confidence: 1.0,
    reason,
    evidence_status: 'unavailable',
    evidence: null,
    evidence_reason: null,
  };
}

function failResult(
  rule: PolicyRule,
  reason: string,
  evidence: EvidenceSpan
): RuleCheckResult {
  return {
    rule_id: rule.rule_id,
    category: rule.category,
    severity: rule.severity,
    mandatory: rule.mandatory,
    outcome: 'fail',
    detection_method: 'deterministic',
    confidence: 1.0,
    reason,
    evidence_status: 'located',
    evidence,
    evidence_reason: null,
  };
}
