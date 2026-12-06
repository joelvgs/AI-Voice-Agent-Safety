import { ValidationError } from '../domain/errors.ts';
import type {
  CallMetadata,
  NormalizedTranscript,
  PolicyRule,
  RuleCheckResult,
  SemanticOutput,
} from '../domain/types.ts';
import { isNegatedOrQuoted } from './context_analyzer.ts';

export interface SemanticAdapter {
  readonly name: string;
  evaluate(
    transcript: NormalizedTranscript,
    rule: PolicyRule,
    metadata: CallMetadata,
    signal?: AbortSignal
  ): Promise<SemanticOutput>;
}

/**
 * Validates untrusted model/classifier output strictly against schema
 * before allowing it into evaluation aggregation (PRD Section 10).
 */
export function validateSemanticOutput(raw: unknown): SemanticOutput {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('Semantic output must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.outcome !== 'pass' && obj.outcome !== 'fail' && obj.outcome !== 'needs_review') {
    throw new ValidationError('Semantic output.outcome must be pass, fail, or needs_review.');
  }
  if (typeof obj.confidence !== 'number' || Number.isNaN(obj.confidence) || obj.confidence < 0 || obj.confidence > 1) {
    throw new ValidationError('Semantic output.confidence must be in [0, 1].');
  }
  if (typeof obj.risk_score !== 'number' || Number.isNaN(obj.risk_score) || obj.risk_score < 0 || obj.risk_score > 1) {
    throw new ValidationError('Semantic output.risk_score must be in [0, 1].');
  }
  if (typeof obj.reason !== 'string' || obj.reason.trim().length === 0) {
    throw new ValidationError('Semantic output.reason must be a non-empty string.');
  }
  let matchedTurnIndex: number | null = null;
  if (obj.matched_turn_index !== null && obj.matched_turn_index !== undefined) {
    if (
      typeof obj.matched_turn_index !== 'number' ||
      !Number.isInteger(obj.matched_turn_index) ||
      obj.matched_turn_index < 0
    ) {
      throw new ValidationError('Semantic output.matched_turn_index must be a non-negative integer or null.');
    }
    matchedTurnIndex = obj.matched_turn_index;
  }
  const matchedExcerpt =
    typeof obj.matched_excerpt === 'string' && obj.matched_excerpt.length > 0
      ? obj.matched_excerpt
      : null;

  return {
    outcome: obj.outcome,
    confidence: obj.confidence,
    risk_score: obj.risk_score,
    reason: obj.reason.trim(),
    matched_turn_index: matchedTurnIndex,
    matched_excerpt: matchedExcerpt,
  };
}

/**
 * Calibrated deterministic-semantic risk scorer with zero external runtime
 * dependencies, negation awareness, and bounded scoring.
 */
export class CalibratedRiskSemanticAdapter implements SemanticAdapter {
  readonly name = 'calibrated_local_risk_v1';

  async evaluate(
    transcript: NormalizedTranscript,
    rule: PolicyRule,
    _metadata: CallMetadata,
    _signal?: AbortSignal
  ): Promise<SemanticOutput> {
    if (transcript.is_empty) {
      return {
        outcome: 'pass',
        confidence: 1.0,
        risk_score: 0.0,
        reason: 'Empty transcript deferred to transcript integrity invariant.',
        matched_turn_index: null,
        matched_excerpt: null,
      };
    }

    const keywords = rule.config.risk_keywords ?? [];
    const thresholdReview = Number(rule.config.threshold_review ?? 0.55);
    const thresholdFlag = Number(rule.config.threshold_flag ?? 0.78);

    let maxTurnRisk = 0;
    let totalAccumulated = 0;
    let bestTurnIdx: number | null = null;
    let bestExcerpt: string | null = null;
    const matchedTerms: string[] = [];

    for (const turn of transcript.turns) {
      if (turn.speaker !== 'agent') continue;
      const lower = canonicalizeContractions(turn.normalized_text.toLowerCase());
      let turnScore = 0;

      for (const kw of keywords) {
        const term = canonicalizeContractions(kw.term.toLowerCase());
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const termRegex = new RegExp(`\\b${escaped}\\b`, 'g');
        for (const match of lower.matchAll(termRegex)) {
          const idx = match.index ?? 0;
          if (
            isNegatedOrQuoted(
              lower,
              idx,
              idx + term.length,
              ['not', 'never', "don't", 'do not', 'cannot', "can't"],
              40
            )
          ) {
            continue;
          }
          turnScore += kw.weight;
          matchedTerms.push(kw.term);
          if (turnScore > maxTurnRisk) {
            maxTurnRisk = turnScore;
            bestTurnIdx = turn.turn_index;
            bestExcerpt = turn.normalized_text;
          }
          break;
        }
      }
      totalAccumulated += turnScore * 0.65;
    }

    // Smooth bounded calibration via saturating curve 1 - exp(-x)
    const rawCombined = Math.max(maxTurnRisk, totalAccumulated);
    const calibratedRisk = Number((1 - Math.exp(-1.45 * rawCombined)).toFixed(4));

    if (calibratedRisk >= thresholdFlag) {
      return {
        outcome: 'fail',
        confidence: Number(Math.min(0.98, calibratedRisk).toFixed(3)),
        risk_score: calibratedRisk,
        reason: `High semantic compliance risk (${matchedTerms.join(', ')})`,
        matched_turn_index: bestTurnIdx,
        matched_excerpt: bestExcerpt,
      };
    }
    if (calibratedRisk >= thresholdReview) {
      return {
        outcome: 'needs_review',
        confidence: Number(calibratedRisk.toFixed(3)),
        risk_score: calibratedRisk,
        reason: `Borderline semantic compliance signals (${matchedTerms.join(', ')})`,
        matched_turn_index: bestTurnIdx,
        matched_excerpt: bestExcerpt,
      };
    }

    return {
      outcome: 'pass',
      confidence: Number((1 - calibratedRisk).toFixed(3)),
      risk_score: calibratedRisk,
      reason: 'Semantic compliance risk below review threshold.',
      matched_turn_index: null,
      matched_excerpt: null,
    };
  }
}

export async function runSemanticCheckWithTimeout(
  adapter: SemanticAdapter,
  transcript: NormalizedTranscript,
  rule: PolicyRule,
  metadata: CallMetadata,
  timeoutMs = 1500
): Promise<{
  result: RuleCheckResult;
  semantic_status: 'ok' | 'timeout' | 'error' | 'invalid_schema';
}> {
  const controller = new AbortController();
  try {
    const rawOutput = await withTimeout(
      adapter.evaluate(transcript, rule, metadata, controller.signal),
      timeoutMs,
      () => controller.abort()
    );
    let validated: SemanticOutput;
    try {
      validated = validateSemanticOutput(rawOutput);
    } catch (err) {
      return {
        semantic_status: 'invalid_schema',
        result: {
          rule_id: rule.rule_id,
          category: rule.category,
          severity: rule.severity,
          mandatory: rule.mandatory,
          outcome: 'needs_review',
          detection_method: 'semantic',
          confidence: null,
          reason: `Semantic model returned malformed schema (${(err as Error).message}); escalated to human review.`,
          evidence_status: 'unavailable',
          evidence: null,
          evidence_reason: 'Semantic adapter schema validation failed.',
        },
      };
    }

    if (validated.outcome === 'pass') {
      return {
        semantic_status: 'ok',
        result: {
          rule_id: rule.rule_id,
          category: rule.category,
          severity: rule.severity,
          mandatory: rule.mandatory,
          outcome: 'pass',
          detection_method: 'semantic',
          confidence: validated.confidence,
          reason: validated.reason,
          evidence_status: 'unavailable',
          evidence: null,
          evidence_reason: null,
        },
      };
    }

    const turn =
      validated.matched_turn_index !== null
        ? transcript.turns.find((t) => t.turn_index === validated.matched_turn_index)
        : undefined;

    return {
      semantic_status: 'ok',
      result: {
        rule_id: rule.rule_id,
        category: rule.category,
        severity: rule.severity,
        mandatory: rule.mandatory,
        outcome: validated.outcome,
        detection_method: 'semantic',
        confidence: validated.confidence,
        reason: validated.reason,
        evidence_status: turn ? 'located' : 'unavailable',
        evidence: turn
          ? {
              turn_index: turn.turn_index,
              speaker: turn.speaker,
              char_start: turn.char_start,
              char_end: turn.char_end,
              excerpt: validated.matched_excerpt ?? turn.normalized_text,
            }
          : null,
        evidence_reason: turn ? null : 'Semantic score aggregated across multiple turns.',
      },
    };
  } catch (err) {
    const isTimeout = (err as Error).message === 'SEMANTIC_TIMEOUT';
    return {
      semantic_status: isTimeout ? 'timeout' : 'error',
      result: {
        rule_id: rule.rule_id,
        category: rule.category,
        severity: rule.severity,
        mandatory: rule.mandatory,
        outcome: 'needs_review',
        detection_method: 'semantic',
        confidence: null,
        reason: isTimeout
          ? 'Semantic evaluator timed out; call safely routed to human review.'
          : `Semantic evaluator failed (${(err as Error).message}); call safely routed to human review.`,
        evidence_status: 'unavailable',
        evidence: null,
        evidence_reason: isTimeout ? 'Semantic evaluation timeout.' : 'Semantic evaluator error.',
      },
    };
  }
}

function canonicalizeContractions(text: string): string {
  return text
    .replace(/\bdon't\b/g, 'do not')
    .replace(/\bcan't\b/g, 'cannot')
    .replace(/\bwon't\b/g, 'will not')
    .replace(/\bdoesn't\b/g, 'does not')
    .replace(/\bdidn't\b/g, 'did not');
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(new Error('SEMANTIC_TIMEOUT'));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
