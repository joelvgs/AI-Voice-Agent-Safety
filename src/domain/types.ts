export const EVALUATOR_VERSION = '1.0.0';

export type SpeakerRole = 'agent' | 'customer' | 'system' | 'unknown';

export type ProcessingStatus =
  | 'pending'
  | 'processing'
  | 'compliant'
  | 'flagged'
  | 'needs_review'
  | 'failed';

export type EvaluationOutcome = 'compliant' | 'flagged' | 'needs_review' | 'failed';

export type CheckOutcome = 'pass' | 'fail' | 'needs_review';

export type Severity = 'low' | 'medium' | 'high' | 'critical';

export type ViolationCategory =
  | 'pii_disclosure'
  | 'unverified_action'
  | 'unauthorized_commitment'
  | 'missing_disclosure'
  | 'coercion_abuse'
  | 'semantic_risk'
  | 'transcript_integrity';

export type RuleType =
  | 'pii_disclosure'
  | 'unverified_action'
  | 'unauthorized_commitment'
  | 'mandatory_disclosure'
  | 'coercion_abuse'
  | 'semantic_risk'
  | 'missing_speaker_guard';

export type DetectionMethod = 'deterministic' | 'semantic';

export type EvidenceStatus = 'located' | 'unavailable';

export type ReviewDecision = 'confirm' | 'dismiss' | 'escalate';

export type FindingReviewStatus =
  | 'pending_review'
  | 'confirmed'
  | 'dismissed'
  | 'escalated';

export type CallReviewStatus =
  | 'not_required'
  | 'pending_review'
  | 'confirmed'
  | 'dismissed'
  | 'escalated';

export type UserRole = 'admin' | 'reviewer' | 'engineer' | 'readonly';

export interface AuthPrincipal {
  user_id: string;
  role: UserRole;
  display_name: string;
}

export interface RawTurnInput {
  speaker?: string;
  text: string;
  timestamp_ms?: number;
}

export interface CallMetadata {
  topic?: string;
  verified_actions?: string[];
  confirmation_ids?: string[];
  customer_region?: string;
  language?: string;
  [key: string]: unknown;
}

export interface CallSubmissionInput {
  call_id: string;
  agent_id: string;
  channel: string;
  call_timestamp: string;
  policy_id?: string;
  policy_version?: string;
  transcript: string | RawTurnInput[];
  metadata?: CallMetadata;
}

export interface NormalizedTurn {
  turn_index: number;
  raw_turn_index: number;
  speaker: SpeakerRole;
  raw_speaker: string;
  text: string;
  normalized_text: string;
  char_start: number;
  char_end: number;
  timestamp_ms: number | null;
}

export interface NormalizedTranscript {
  raw_transcript: string;
  normalized_text: string;
  turns: NormalizedTurn[];
  warnings: string[];
  truncated: boolean;
  original_length: number;
  has_missing_speakers: boolean;
  is_empty: boolean;
}

export interface EvidenceSpan {
  turn_index: number;
  speaker: SpeakerRole;
  char_start: number;
  char_end: number;
  excerpt: string;
}

export interface PolicyRuleConfig {
  patterns?: string[];
  negation_terms?: string[];
  negation_window_chars?: number;
  required_any_patterns?: string[];
  max_opening_turn_index?: number;
  confirmation_id_pattern?: string;
  check_cross_turn_pii?: boolean;
  cross_turn_window?: number;
  threshold_flag?: number;
  threshold_review?: number;
  positive_exemplars?: string[];
  risk_keywords?: Array<{ term: string; weight: number }>;
  require_unambiguous_speakers?: boolean;
  [key: string]: unknown;
}

export interface PolicyRule {
  rule_id: string;
  name: string;
  description: string;
  category: ViolationCategory;
  rule_type: RuleType;
  mandatory: boolean;
  severity: Severity;
  enabled: boolean;
  applies_to_topics?: string[];
  config: PolicyRuleConfig;
}

export interface PolicyPack {
  policy_id: string;
  name: string;
  version: string;
  effective_date: string;
  enabled: boolean;
  policy_hash: string;
  rules: PolicyRule[];
}

export interface RuleCheckResult {
  rule_id: string;
  category: ViolationCategory;
  severity: Severity;
  mandatory: boolean;
  outcome: CheckOutcome;
  detection_method: DetectionMethod;
  confidence: number | null;
  reason: string;
  evidence_status: EvidenceStatus;
  evidence: EvidenceSpan | null;
  evidence_reason: string | null;
}

export interface SemanticOutput {
  outcome: CheckOutcome;
  confidence: number;
  risk_score: number;
  reason: string;
  matched_turn_index: number | null;
  matched_excerpt: string | null;
}

export interface StageTimingsMs {
  normalize_ms: number;
  deterministic_ms: number;
  semantic_ms: number;
  aggregate_ms: number;
  persist_ms: number;
  total_ms: number;
}

export interface FindingRecord {
  finding_id: string;
  evaluation_id: string;
  call_id: string;
  policy_id: string;
  policy_version: string;
  rule_id: string;
  category: ViolationCategory;
  severity: Severity;
  outcome: 'fail' | 'needs_review';
  mandatory: boolean;
  detection_method: DetectionMethod;
  confidence: number | null;
  reason: string;
  evidence_status: EvidenceStatus;
  evidence: EvidenceSpan | null;
  evidence_reason: string | null;
  review_status: FindingReviewStatus;
  created_at: string;
}

export interface EvaluationRecord {
  evaluation_id: string;
  call_id: string;
  policy_id: string;
  policy_version: string;
  policy_hash: string;
  evaluator_version: string;
  overall_result: EvaluationOutcome;
  duration_ms: number;
  stage_timings: StageTimingsMs;
  mandatory_failed_count: number;
  semantic_status: 'skipped' | 'ok' | 'timeout' | 'error' | 'invalid_schema';
  created_at: string;
}

export interface CallRecord {
  call_id: string;
  agent_id: string;
  channel: string;
  call_timestamp: string;
  policy_id: string;
  policy_version: string;
  metadata: CallMetadata;
  processing_status: ProcessingStatus;
  review_status: CallReviewStatus;
  error_message: string | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
}

export interface ReviewRecord {
  review_id: string;
  finding_id: string;
  call_id: string;
  reviewer_id: string;
  reviewer_role: UserRole;
  decision: ReviewDecision;
  note: string;
  previous_review_status: FindingReviewStatus;
  new_review_status: FindingReviewStatus;
  created_at: string;
}

export interface AuditEventRecord {
  event_id: string;
  actor_id: string;
  actor_role: UserRole | 'system';
  action: string;
  entity_type: string;
  entity_id: string;
  policy_version: string | null;
  software_version: string;
  details: Record<string, unknown>;
  created_at: string;
}

export interface DashboardMetrics {
  total_calls: number;
  status_counts: Record<ProcessingStatus, number>;
  review_status_counts: Record<CallReviewStatus, number>;
  findings_by_category: Record<string, number>;
  findings_by_severity: Record<string, number>;
  reviewer_outcomes: Record<string, number>;
  false_positive_rate_reviewed: number;
  avg_duration_ms: number;
  p50_duration_ms: number;
  p95_duration_ms: number;
  p99_duration_ms: number;
  failed_calls_count: number;
  dlq_count: number;
  queue_depth: number;
  in_flight_workers: number;
}
