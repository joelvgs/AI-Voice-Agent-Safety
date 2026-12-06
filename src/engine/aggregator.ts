import { InvariantViolationError } from '../domain/errors.ts';
import type { EvaluationOutcome, RuleCheckResult } from '../domain/types.ts';

export interface AggregationSummary {
  overall_result: EvaluationOutcome;
  mandatory_failed_count: number;
  flagged_findings: RuleCheckResult[];
}

/**
 * Aggregates deterministic and semantic check results while enforcing
 * non-negotiable safety invariants:
 *   1. No silent pass: any failed mandatory check NEVER produces 'compliant'.
 *   2. Fail-safe status: semantic errors/timeouts or missing attribution route
 *      to 'needs_review' rather than 'compliant'.
 *   3. Evidence invariant: every flagged/needs_review finding explicitly states
 *      located evidence or an unavailable reason.
 */
export function aggregateResults(
  checks: RuleCheckResult[],
  semanticStatus: 'skipped' | 'ok' | 'timeout' | 'error' | 'invalid_schema',
  isEmptyTranscript = false
): AggregationSummary {
  const mandatoryFailed = checks.filter((c) => c.mandatory && c.outcome === 'fail');
  const anyFailed = checks.filter((c) => c.outcome === 'fail');
  const anyNeedsReview = checks.filter((c) => c.outcome === 'needs_review');

  let overall: EvaluationOutcome;
  if (mandatoryFailed.length > 0 || anyFailed.length > 0) {
    overall = 'flagged';
  } else if (
    isEmptyTranscript ||
    anyNeedsReview.length > 0 ||
    semanticStatus === 'timeout' ||
    semanticStatus === 'error' ||
    semanticStatus === 'invalid_schema'
  ) {
    overall = 'needs_review';
  } else {
    overall = 'compliant';
  }

  const flaggedFindings = checks.filter((c) => c.outcome === 'fail' || c.outcome === 'needs_review');

  assertAggregationInvariants(overall, checks, flaggedFindings);

  return {
    overall_result: overall,
    mandatory_failed_count: mandatoryFailed.length,
    flagged_findings: flaggedFindings,
  };
}

export function assertAggregationInvariants(
  overall: EvaluationOutcome,
  checks: RuleCheckResult[],
  flaggedFindings: RuleCheckResult[]
): void {
  const mandatoryFailed = checks.some((c) => c.mandatory && c.outcome === 'fail');
  if (mandatoryFailed && overall === 'compliant') {
    throw new InvariantViolationError(
      'Invariant #1 violated: failed mandatory check produced overall=compliant.'
    );
  }

  for (const finding of flaggedFindings) {
    if (!finding.rule_id || !finding.reason) {
      throw new InvariantViolationError(
        'Invariant #3 violated: finding missing rule_id or reason.'
      );
    }
    if (finding.evidence_status === 'located' && !finding.evidence) {
      throw new InvariantViolationError(
        'Invariant #4 violated: evidence_status=located without evidence span.'
      );
    }
    if (finding.evidence_status === 'unavailable' && !finding.evidence_reason) {
      throw new InvariantViolationError(
        'Invariant #4 violated: evidence_status=unavailable without evidence_reason.'
      );
    }
  }
}
