import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { stableStringify } from '../domain/canonical.ts';
import { ConflictError, InvariantViolationError, NotFoundError } from '../domain/errors.ts';
import {
  EVALUATOR_VERSION,
  type AuditEventRecord,
  type CallMetadata,
  type CallRecord,
  type CallReviewStatus,
  type DashboardMetrics,
  type EvaluationRecord,
  type FindingRecord,
  type FindingReviewStatus,
  type NormalizedTranscript,
  type PolicyPack,
  type ProcessingStatus,
  type ReviewDecision,
  type ReviewRecord,
  type UserRole,
} from '../domain/types.ts';

export interface DeadLetterEntry {
  dlq_id: string;
  call_id: string;
  payload_json: string;
  error_message: string;
  attempts: number;
  last_failed_at: string;
  resolved: boolean;
}

export class SafetyDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS policies (
        policy_id TEXT NOT NULL,
        version TEXT NOT NULL,
        name TEXT NOT NULL,
        effective_date TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        policy_hash TEXT NOT NULL,
        rules_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (policy_id, version)
      );

      CREATE TABLE IF NOT EXISTS calls (
        call_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        call_timestamp TEXT NOT NULL,
        policy_id TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        processing_status TEXT NOT NULL,
        review_status TEXT NOT NULL,
        error_message TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS call_transcripts (
        call_id TEXT PRIMARY KEY REFERENCES calls(call_id) ON DELETE CASCADE,
        raw_transcript TEXT NOT NULL,
        normalized_text TEXT NOT NULL,
        turns_json TEXT NOT NULL,
        warnings_json TEXT NOT NULL,
        truncated INTEGER NOT NULL DEFAULT 0,
        original_length INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS evaluations (
        evaluation_id TEXT PRIMARY KEY,
        call_id TEXT NOT NULL UNIQUE REFERENCES calls(call_id) ON DELETE CASCADE,
        policy_id TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        policy_hash TEXT NOT NULL,
        evaluator_version TEXT NOT NULL,
        overall_result TEXT NOT NULL,
        duration_ms REAL NOT NULL,
        stage_timings_json TEXT NOT NULL,
        mandatory_failed_count INTEGER NOT NULL,
        semantic_status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS findings (
        finding_id TEXT PRIMARY KEY,
        evaluation_id TEXT NOT NULL REFERENCES evaluations(evaluation_id) ON DELETE CASCADE,
        call_id TEXT NOT NULL REFERENCES calls(call_id) ON DELETE CASCADE,
        policy_id TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        outcome TEXT NOT NULL,
        mandatory INTEGER NOT NULL,
        detection_method TEXT NOT NULL,
        confidence REAL,
        reason TEXT NOT NULL,
        evidence_status TEXT NOT NULL,
        evidence_json TEXT,
        evidence_reason TEXT,
        review_status TEXT NOT NULL DEFAULT 'pending_review',
        created_at TEXT NOT NULL,
        UNIQUE (call_id, rule_id)
      );

      CREATE TABLE IF NOT EXISTS reviews (
        review_id TEXT PRIMARY KEY,
        finding_id TEXT NOT NULL REFERENCES findings(finding_id) ON DELETE CASCADE,
        call_id TEXT NOT NULL REFERENCES calls(call_id) ON DELETE CASCADE,
        reviewer_id TEXT NOT NULL,
        reviewer_role TEXT NOT NULL,
        decision TEXT NOT NULL,
        note TEXT NOT NULL,
        previous_review_status TEXT NOT NULL,
        new_review_status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        event_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        action TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        policy_version TEXT,
        software_version TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dead_letter_queue (
        dlq_id TEXT PRIMARY KEY,
        call_id TEXT NOT NULL UNIQUE,
        payload_json TEXT NOT NULL,
        error_message TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        last_failed_at TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_calls_status ON calls(processing_status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_findings_call ON findings(call_id);
      CREATE INDEX IF NOT EXISTS idx_findings_review ON findings(review_status, severity);
      CREATE INDEX IF NOT EXISTS idx_reviews_call ON reviews(call_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_events(entity_type, entity_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_eval_duration ON evaluations(duration_ms);
    `);
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        /* ignore if SQLite already rolled back */
      }
      throw err;
    }
  }

  upsertPolicy(pack: PolicyPack): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO policies (policy_id, version, name, effective_date, enabled, policy_hash, rules_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(policy_id, version) DO UPDATE SET
           name = excluded.name,
           effective_date = excluded.effective_date,
           enabled = excluded.enabled,
           policy_hash = excluded.policy_hash,
           rules_json = excluded.rules_json,
           updated_at = excluded.updated_at`
      )
      .run(
        pack.policy_id,
        pack.version,
        pack.name,
        pack.effective_date,
        pack.enabled ? 1 : 0,
        pack.policy_hash,
        JSON.stringify(pack.rules),
        now
      );
  }

  /**
   * Idempotently creates or returns an existing call record.
   * Returns { created: true, call } if newly inserted, or { created: false, call }
   * if call_id already exists.
   */
  registerCallIdempotent(params: {
    call_id: string;
    agent_id: string;
    channel: string;
    call_timestamp: string;
    policy_id: string;
    policy_version: string;
    metadata: CallMetadata;
    transcript: NormalizedTranscript;
  }): { created: boolean; call: CallRecord } {
    return this.runInTransaction(() => {
      const existing = this.getCallById(params.call_id);
      if (existing) {
        const transcriptRow = this.db
          .prepare('SELECT raw_transcript FROM call_transcripts WHERE call_id = ?')
          .get(params.call_id) as { raw_transcript: string } | undefined;

        const matches =
          existing.agent_id === params.agent_id &&
          existing.channel === params.channel &&
          existing.policy_id === params.policy_id &&
          existing.policy_version === params.policy_version &&
          stableStringify(existing.metadata) === stableStringify(params.metadata) &&
          transcriptRow?.raw_transcript === params.transcript.raw_transcript;

        if (!matches) {
          throw new ConflictError(
            `call_id=${params.call_id} already exists with a different payload`
          );
        }
        return { created: false, call: existing };
      }
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO calls (
            call_id, agent_id, channel, call_timestamp, policy_id, policy_version,
            metadata_json, processing_status, review_status, error_message, retry_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'not_required', NULL, 0, ?, ?)`
        )
        .run(
          params.call_id,
          params.agent_id,
          params.channel,
          params.call_timestamp,
          params.policy_id,
          params.policy_version,
          JSON.stringify(params.metadata),
          now,
          now
        );

      this.db
        .prepare(
          `INSERT INTO call_transcripts (
            call_id, raw_transcript, normalized_text, turns_json, warnings_json, truncated, original_length
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.call_id,
          params.transcript.raw_transcript,
          params.transcript.normalized_text,
          JSON.stringify(params.transcript.turns),
          JSON.stringify(params.transcript.warnings),
          params.transcript.truncated ? 1 : 0,
          params.transcript.original_length
        );

      const inserted = this.getCallById(params.call_id)!;
      return { created: true, call: inserted };
    });
  }

  saveEvaluationResult(params: {
    evaluation: EvaluationRecord;
    findings: FindingRecord[];
    retry_count: number;
    actor_id?: string;
    actor_role?: UserRole | 'system';
    evalStartMs?: number;
  }): { inserted: boolean; reconciled: boolean } {
    // Runtime invariant assertion before persisting
    if (params.evaluation.mandatory_failed_count > 0 && params.evaluation.overall_result === 'compliant') {
      throw new InvariantViolationError(
        'Cannot persist compliant status when mandatory_failed_count > 0.'
      );
    }

    const tPersistStart = performance.now();
    return this.runInTransaction(() => {
      const callRow = this.db
        .prepare('SELECT processing_status, retry_count FROM calls WHERE call_id = ?')
        .get(params.evaluation.call_id) as
        | { processing_status: ProcessingStatus; retry_count: number }
        | undefined;
      const cumulativeRetryCount = (callRow?.retry_count ?? 0) + params.retry_count;

      const existingEval = this.db
        .prepare(
          'SELECT evaluation_id, policy_id, policy_version, overall_result, duration_ms FROM evaluations WHERE call_id = ?'
        )
        .get(params.evaluation.call_id) as
        | {
            evaluation_id: string;
            policy_id: string;
            policy_version: string;
            overall_result: ProcessingStatus;
            duration_ms: number;
          }
        | undefined;

      if (existingEval) {
        const dlqRes = this.db
          .prepare('UPDATE dead_letter_queue SET resolved = 1 WHERE call_id = ? AND resolved = 0')
          .run(params.evaluation.call_id);

        if (
          callRow &&
          (callRow.processing_status === 'pending' ||
            callRow.processing_status === 'failed' ||
            callRow.processing_status === 'processing')
        ) {
          const existingFindingStatuses = (
            this.db
              .prepare('SELECT review_status FROM findings WHERE call_id = ?')
              .all(params.evaluation.call_id) as Array<{ review_status: FindingReviewStatus }>
          ).map((r) => r.review_status);
          const derivedReviewStatus = deriveCallReviewStatus(existingFindingStatuses);
          const now = new Date().toISOString();

          this.db
            .prepare(
              `UPDATE calls SET
                processing_status = ?,
                review_status = ?,
                error_message = NULL,
                retry_count = ?,
                updated_at = ?
               WHERE call_id = ?`
            )
            .run(
              existingEval.overall_result,
              derivedReviewStatus,
              cumulativeRetryCount,
              now,
              params.evaluation.call_id
            );

          this.insertAuditEventInternal({
            actor_id: params.actor_id ?? 'system_orchestrator',
            actor_role: params.actor_role ?? 'system',
            action: 'CALL_EVALUATED',
            entity_type: 'call',
            entity_id: params.evaluation.call_id,
            policy_version: `${existingEval.policy_id}@${existingEval.policy_version}`,
            details: {
              evaluation_id: existingEval.evaluation_id,
              overall_result: existingEval.overall_result,
              findings_count: existingFindingStatuses.length,
              duration_ms: existingEval.duration_ms,
              reconciled_existing_evaluation: true,
            },
          });

          return { inserted: false, reconciled: true };
        }

        return { inserted: false, reconciled: Number(dlqRes.changes) > 0 };
      }

      const now = new Date().toISOString();
      const reviewStatus: CallReviewStatus =
        params.findings.length > 0 ? 'pending_review' : 'not_required';

      this.db
        .prepare(
          `INSERT INTO evaluations (
            evaluation_id, call_id, policy_id, policy_version, policy_hash, evaluator_version,
            overall_result, duration_ms, stage_timings_json, mandatory_failed_count, semantic_status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          params.evaluation.evaluation_id,
          params.evaluation.call_id,
          params.evaluation.policy_id,
          params.evaluation.policy_version,
          params.evaluation.policy_hash,
          params.evaluation.evaluator_version,
          params.evaluation.overall_result,
          params.evaluation.duration_ms,
          JSON.stringify(params.evaluation.stage_timings),
          params.evaluation.mandatory_failed_count,
          params.evaluation.semantic_status,
          params.evaluation.created_at
        );

      const insertFinding = this.db.prepare(
        `INSERT INTO findings (
          finding_id, evaluation_id, call_id, policy_id, policy_version, rule_id, category,
          severity, outcome, mandatory, detection_method, confidence, reason,
          evidence_status, evidence_json, evidence_reason, review_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(call_id, rule_id) DO NOTHING`
      );

      for (const f of params.findings) {
        insertFinding.run(
          f.finding_id,
          f.evaluation_id,
          f.call_id,
          f.policy_id,
          f.policy_version,
          f.rule_id,
          f.category,
          f.severity,
          f.outcome,
          f.mandatory ? 1 : 0,
          f.detection_method,
          f.confidence,
          f.reason,
          f.evidence_status,
          f.evidence ? JSON.stringify(f.evidence) : null,
          f.evidence_reason,
          f.review_status,
          f.created_at
        );
      }

      this.db
        .prepare(
          `UPDATE calls SET
            processing_status = ?,
            review_status = ?,
            error_message = NULL,
            retry_count = ?,
            updated_at = ?
           WHERE call_id = ?`
        )
        .run(
          params.evaluation.overall_result,
          reviewStatus,
          cumulativeRetryCount,
          now,
          params.evaluation.call_id
        );

      this.db
        .prepare('UPDATE dead_letter_queue SET resolved = 1 WHERE call_id = ? AND resolved = 0')
        .run(params.evaluation.call_id);

      const tPersistEnd = performance.now();
      const persistMs = Number((tPersistEnd - tPersistStart).toFixed(3));
      const totalMs =
        params.evalStartMs !== undefined
          ? Number((tPersistEnd - params.evalStartMs).toFixed(3))
          : Number((params.evaluation.duration_ms + persistMs).toFixed(3));

      params.evaluation.stage_timings.persist_ms = persistMs;
      params.evaluation.stage_timings.total_ms = totalMs;
      params.evaluation.duration_ms = totalMs;

      this.db
        .prepare('UPDATE evaluations SET duration_ms = ?, stage_timings_json = ? WHERE evaluation_id = ?')
        .run(totalMs, JSON.stringify(params.evaluation.stage_timings), params.evaluation.evaluation_id);

      this.insertAuditEventInternal({
        actor_id: params.actor_id ?? 'system_orchestrator',
        actor_role: params.actor_role ?? 'system',
        action: 'CALL_EVALUATED',
        entity_type: 'call',
        entity_id: params.evaluation.call_id,
        policy_version: `${params.evaluation.policy_id}@${params.evaluation.policy_version}`,
        details: {
          evaluation_id: params.evaluation.evaluation_id,
          overall_result: params.evaluation.overall_result,
          findings_count: params.findings.length,
          duration_ms: params.evaluation.duration_ms,
        },
      });

      return { inserted: true, reconciled: false };
    });
  }

  recordFailureAndDlq(params: {
    call_id: string;
    payload_json: string;
    error_message: string;
    attempts: number;
  }): void {
    this.runInTransaction(() => {
      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE calls SET
            processing_status = 'failed',
            error_message = ?,
            retry_count = retry_count + ?,
            updated_at = ?
           WHERE call_id = ?`
        )
        .run(params.error_message, params.attempts, now, params.call_id);

      this.db
        .prepare(
          `INSERT INTO dead_letter_queue (dlq_id, call_id, payload_json, error_message, attempts, last_failed_at, resolved)
           VALUES (?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT(call_id) DO UPDATE SET
             error_message = excluded.error_message,
             attempts = dead_letter_queue.attempts + excluded.attempts,
             last_failed_at = excluded.last_failed_at,
             resolved = 0`
        )
        .run(
          crypto.randomUUID(),
          params.call_id,
          params.payload_json,
          params.error_message,
          params.attempts,
          now
        );

      this.insertAuditEventInternal({
        actor_id: 'system_worker',
        actor_role: 'system',
        action: 'CALL_MOVED_TO_DLQ',
        entity_type: 'call',
        entity_id: params.call_id,
        policy_version: null,
        details: {
          attempts: params.attempts,
          error_message: params.error_message,
        },
      });
    });
  }

  /**
   * Appends a human review decision while strictly preserving the original
   * automated evaluation & finding outcome (Invariant #5: Review Separation).
   */
  submitReviewDecision(params: {
    finding_id: string;
    reviewer_id: string;
    reviewer_role: UserRole;
    decision: ReviewDecision;
    note: string;
  }): ReviewRecord {
    return this.runInTransaction(() => {
      const findingRow = this.db
        .prepare('SELECT finding_id, call_id, review_status, policy_id, policy_version FROM findings WHERE finding_id = ?')
        .get(params.finding_id) as
        | {
            finding_id: string;
            call_id: string;
            review_status: FindingReviewStatus;
            policy_id: string;
            policy_version: string;
          }
        | undefined;

      if (!findingRow) {
        throw new NotFoundError(`Finding not found: ${params.finding_id}`);
      }

      const newStatus: FindingReviewStatus =
        params.decision === 'confirm'
          ? 'confirmed'
          : params.decision === 'dismiss'
            ? 'dismissed'
            : 'escalated';

      const now = new Date().toISOString();
      const reviewId = crypto.randomUUID();

      this.db
        .prepare(
          `INSERT INTO reviews (
            review_id, finding_id, call_id, reviewer_id, reviewer_role,
            decision, note, previous_review_status, new_review_status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          reviewId,
          findingRow.finding_id,
          findingRow.call_id,
          params.reviewer_id,
          params.reviewer_role,
          params.decision,
          params.note,
          findingRow.review_status,
          newStatus,
          now
        );

      this.db
        .prepare('UPDATE findings SET review_status = ? WHERE finding_id = ?')
        .run(newStatus, findingRow.finding_id);

      // Recompute derived call review_status without touching processing_status
      const allFindingStatuses = (
        this.db
          .prepare('SELECT review_status FROM findings WHERE call_id = ?')
          .all(findingRow.call_id) as Array<{ review_status: FindingReviewStatus }>
      ).map((r) => r.review_status);

      const derivedCallReviewStatus = deriveCallReviewStatus(allFindingStatuses);

      this.db
        .prepare('UPDATE calls SET review_status = ?, updated_at = ? WHERE call_id = ?')
        .run(derivedCallReviewStatus, now, findingRow.call_id);

      this.insertAuditEventInternal({
        actor_id: params.reviewer_id,
        actor_role: params.reviewer_role,
        action: `FINDING_REVIEW_${params.decision.toUpperCase()}`,
        entity_type: 'finding',
        entity_id: findingRow.finding_id,
        policy_version: `${findingRow.policy_id}@${findingRow.policy_version}`,
        details: {
          call_id: findingRow.call_id,
          previous_review_status: findingRow.review_status,
          new_review_status: newStatus,
          note: params.note,
        },
      });

      return {
        review_id: reviewId,
        finding_id: findingRow.finding_id,
        call_id: findingRow.call_id,
        reviewer_id: params.reviewer_id,
        reviewer_role: params.reviewer_role,
        decision: params.decision,
        note: params.note,
        previous_review_status: findingRow.review_status,
        new_review_status: newStatus,
        created_at: now,
      };
    });
  }

  recordAuditEvent(params: {
    actor_id: string;
    actor_role: UserRole | 'system';
    action: string;
    entity_type: string;
    entity_id: string;
    policy_version: string | null;
    details: Record<string, unknown>;
  }): void {
    this.runInTransaction(() => {
      this.insertAuditEventInternal(params);
    });
  }

  private insertAuditEventInternal(params: {
    actor_id: string;
    actor_role: UserRole | 'system';
    action: string;
    entity_type: string;
    entity_id: string;
    policy_version: string | null;
    details: Record<string, unknown>;
  }): void {
    this.db
      .prepare(
        `INSERT INTO audit_events (
          event_id, actor_id, actor_role, action, entity_type, entity_id,
          policy_version, software_version, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        crypto.randomUUID(),
        params.actor_id,
        params.actor_role,
        params.action,
        params.entity_type,
        params.entity_id,
        params.policy_version,
        EVALUATOR_VERSION,
        JSON.stringify(params.details),
        new Date().toISOString()
      );
  }

  getCallById(callId: string): CallRecord | null {
    const row = this.db.prepare('SELECT * FROM calls WHERE call_id = ?').get(callId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return mapCallRow(row);
  }

  getCallDetails(callId: string, includeTranscript: boolean): {
    call: CallRecord;
    transcript: NormalizedTranscript | null;
    evaluation: EvaluationRecord | null;
    findings: FindingRecord[];
    reviews: ReviewRecord[];
    audit_events: AuditEventRecord[];
  } | null {
    const call = this.getCallById(callId);
    if (!call) return null;

    let transcript: NormalizedTranscript | null = null;
    if (includeTranscript) {
      const tRow = this.db
        .prepare('SELECT * FROM call_transcripts WHERE call_id = ?')
        .get(callId) as Record<string, unknown> | undefined;
      if (tRow) {
        const turns = JSON.parse(String(tRow.turns_json)) as NormalizedTranscript['turns'];
        transcript = {
          raw_transcript: String(tRow.raw_transcript),
          normalized_text: String(tRow.normalized_text),
          turns,
          warnings: JSON.parse(String(tRow.warnings_json)) as string[],
          truncated: Number(tRow.truncated) === 1,
          original_length: Number(tRow.original_length),
          has_missing_speakers: turns.some((t) => t.speaker === 'unknown'),
          is_empty: turns.length === 0,
        };
      }
    }

    const evalRow = this.db
      .prepare('SELECT * FROM evaluations WHERE call_id = ?')
      .get(callId) as Record<string, unknown> | undefined;
    const evaluation: EvaluationRecord | null = evalRow
      ? {
          evaluation_id: String(evalRow.evaluation_id),
          call_id: String(evalRow.call_id),
          policy_id: String(evalRow.policy_id),
          policy_version: String(evalRow.policy_version),
          policy_hash: String(evalRow.policy_hash),
          evaluator_version: String(evalRow.evaluator_version),
          overall_result: evalRow.overall_result as EvaluationRecord['overall_result'],
          duration_ms: Number(evalRow.duration_ms),
          stage_timings: JSON.parse(String(evalRow.stage_timings_json)),
          mandatory_failed_count: Number(evalRow.mandatory_failed_count),
          semantic_status: evalRow.semantic_status as EvaluationRecord['semantic_status'],
          created_at: String(evalRow.created_at),
        }
      : null;

    const findingRows = this.db
      .prepare('SELECT * FROM findings WHERE call_id = ? ORDER BY created_at ASC')
      .all(callId) as Array<Record<string, unknown>>;
    const findings = findingRows.map(mapFindingRow);

    const reviewRows = this.db
      .prepare('SELECT * FROM reviews WHERE call_id = ? ORDER BY created_at ASC')
      .all(callId) as Array<Record<string, unknown>>;
    const reviews = reviewRows.map(mapReviewRow);

    const auditRows = this.db
      .prepare(
        `SELECT * FROM audit_events
         WHERE (entity_type = 'call' AND entity_id = ?)
            OR (entity_type = 'finding' AND entity_id IN (SELECT finding_id FROM findings WHERE call_id = ?))
         ORDER BY created_at ASC`
      )
      .all(callId, callId) as Array<Record<string, unknown>>;

    return {
      call,
      transcript,
      evaluation,
      findings,
      reviews,
      audit_events: auditRows.map(mapAuditRow),
    };
  }

  listCalls(filters: {
    status?: string;
    review_status?: string;
    limit?: number;
    offset?: number;
  }): { calls: CallRecord[]; total: number } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters.status) {
      clauses.push('processing_status = ?');
      params.push(filters.status);
    }
    if (filters.review_status) {
      clauses.push('review_status = ?');
      params.push(filters.review_status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM calls ${where}`)
      .get(...params) as { cnt: number };

    const limitRaw = Number.isFinite(filters.limit) ? Number(filters.limit) : 50;
    const offsetRaw = Number.isFinite(filters.offset) ? Number(filters.offset) : 0;
    const limit = Math.min(200, Math.max(1, Math.trunc(limitRaw)));
    const offset = Math.max(0, Math.trunc(offsetRaw));

    const rows = this.db
      .prepare(`SELECT * FROM calls ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return {
      calls: rows.map(mapCallRow),
      total: Number(countRow.cnt),
    };
  }

  listReviewQueue(filters: {
    review_status?: string;
    severity?: string;
    category?: string;
    limit?: number;
  }): Array<FindingRecord & { agent_id: string; call_timestamp: string }> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters.review_status) {
      clauses.push('f.review_status = ?');
      params.push(filters.review_status);
    }
    if (filters.severity) {
      clauses.push('f.severity = ?');
      params.push(filters.severity);
    }
    if (filters.category) {
      clauses.push('f.category = ?');
      params.push(filters.category);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(1, filters.limit ?? 100));

    const rows = this.db
      .prepare(
        `SELECT f.*, c.agent_id, c.call_timestamp
         FROM findings f
         JOIN calls c ON c.call_id = f.call_id
         ${where}
         ORDER BY
           CASE f.severity WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 ELSE 4 END,
           f.created_at DESC
         LIMIT ?`
      )
      .all(...params, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      ...mapFindingRow(r),
      agent_id: String(r.agent_id),
      call_timestamp: String(r.call_timestamp),
    }));
  }

  listDeadLetterQueue(): DeadLetterEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM dead_letter_queue WHERE resolved = 0 ORDER BY last_failed_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      dlq_id: String(r.dlq_id),
      call_id: String(r.call_id),
      payload_json: String(r.payload_json),
      error_message: String(r.error_message),
      attempts: Number(r.attempts),
      last_failed_at: String(r.last_failed_at),
      resolved: Number(r.resolved) === 1,
    }));
  }

  getDeadLetterEntry(callId: string): DeadLetterEntry | null {
    const row = this.db
      .prepare('SELECT * FROM dead_letter_queue WHERE call_id = ? AND resolved = 0')
      .get(callId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      dlq_id: String(row.dlq_id),
      call_id: String(row.call_id),
      payload_json: String(row.payload_json),
      error_message: String(row.error_message),
      attempts: Number(row.attempts),
      last_failed_at: String(row.last_failed_at),
      resolved: Number(row.resolved) === 1,
    };
  }

  listStoredPolicies(): Array<{
    policy_id: string;
    version: string;
    rules: Array<{ rule_id: string; enabled: boolean }>;
  }> {
    const rows = this.db
      .prepare('SELECT policy_id, version, rules_json FROM policies')
      .all() as Array<{ policy_id: string; version: string; rules_json: string }>;
    return rows.map((r) => ({
      policy_id: String(r.policy_id),
      version: String(r.version),
      rules: (JSON.parse(String(r.rules_json)) as Array<{ rule_id: string; enabled: boolean }>).map(
        (rule) => ({ rule_id: rule.rule_id, enabled: Boolean(rule.enabled) })
      ),
    }));
  }

  purgeCallsOlderThan(
    cutoffIso: string,
    actorId: string,
    actorRole: UserRole | 'system'
  ): { purged_calls: number } {
    return this.runInTransaction(() => {
      const targetRows = this.db
        .prepare('SELECT call_id FROM calls WHERE created_at < ?')
        .all(cutoffIso) as Array<{ call_id: string }>;
      const count = targetRows.length;
      let purgedDlq = 0;
      if (count > 0) {
        const dlqResult = this.db
          .prepare(
            'DELETE FROM dead_letter_queue WHERE call_id IN (SELECT call_id FROM calls WHERE created_at < ?)'
          )
          .run(cutoffIso);
        purgedDlq = Number(dlqResult.changes);
        this.db.prepare('DELETE FROM calls WHERE created_at < ?').run(cutoffIso);
      }
      this.insertAuditEventInternal({
        actor_id: actorId,
        actor_role: actorRole,
        action: 'RETENTION_PURGE_EXECUTED',
        entity_type: 'retention',
        entity_id: cutoffIso,
        policy_version: null,
        details: { cutoff_iso: cutoffIso, purged_calls: count, purged_dlq: purgedDlq },
      });
      return { purged_calls: count };
    });
  }

  listAuditEvents(limit = 100): AuditEventRecord[] {
    const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number.isFinite(limit) ? limit : 100)));
    const rows = this.db
      .prepare('SELECT * FROM audit_events ORDER BY created_at DESC LIMIT ?')
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map(mapAuditRow);
  }

  getMetrics(queueDepth: number, inFlightWorkers: number): DashboardMetrics {
    const totalRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM calls').get() as { cnt: number };

    const statusCounts: Record<ProcessingStatus, number> = {
      pending: 0,
      processing: 0,
      compliant: 0,
      flagged: 0,
      needs_review: 0,
      failed: 0,
    };
    const statusRows = this.db
      .prepare('SELECT processing_status, COUNT(*) AS cnt FROM calls GROUP BY processing_status')
      .all() as Array<{ processing_status: ProcessingStatus; cnt: number }>;
    for (const r of statusRows) {
      statusCounts[r.processing_status] = Number(r.cnt);
    }

    const reviewStatusCounts: Record<CallReviewStatus, number> = {
      not_required: 0,
      pending_review: 0,
      confirmed: 0,
      dismissed: 0,
      escalated: 0,
    };
    const revStatusRows = this.db
      .prepare('SELECT review_status, COUNT(*) AS cnt FROM calls GROUP BY review_status')
      .all() as Array<{ review_status: CallReviewStatus; cnt: number }>;
    for (const r of revStatusRows) {
      reviewStatusCounts[r.review_status] = Number(r.cnt);
    }

    const findingsByCategory: Record<string, number> = {};
    const catRows = this.db
      .prepare('SELECT category, COUNT(*) AS cnt FROM findings GROUP BY category')
      .all() as Array<{ category: string; cnt: number }>;
    for (const r of catRows) findingsByCategory[r.category] = Number(r.cnt);

    const findingsBySeverity: Record<string, number> = {};
    const sevRows = this.db
      .prepare('SELECT severity, COUNT(*) AS cnt FROM findings GROUP BY severity')
      .all() as Array<{ severity: string; cnt: number }>;
    for (const r of sevRows) findingsBySeverity[r.severity] = Number(r.cnt);

    const reviewerOutcomes: Record<string, number> = {
      pending_review: 0,
      confirmed: 0,
      dismissed: 0,
      escalated: 0,
    };
    const fRevRows = this.db
      .prepare('SELECT review_status, COUNT(*) AS cnt FROM findings GROUP BY review_status')
      .all() as Array<{ review_status: string; cnt: number }>;
    for (const r of fRevRows) reviewerOutcomes[r.review_status] = Number(r.cnt);

    const reviewedCount =
      (reviewerOutcomes.confirmed ?? 0) +
      (reviewerOutcomes.dismissed ?? 0) +
      (reviewerOutcomes.escalated ?? 0);
    const fpRateReviewed =
      reviewedCount > 0 ? Number(((reviewerOutcomes.dismissed ?? 0) / reviewedCount).toFixed(4)) : 0;

    const aggRow = this.db
      .prepare('SELECT COUNT(*) AS cnt, AVG(duration_ms) AS avg_ms FROM evaluations')
      .get() as { cnt: number; avg_ms: number | null };
    const evalCount = Number(aggRow.cnt);
    const avgDuration =
      evalCount > 0 && aggRow.avg_ms !== null
        ? Number(Number(aggRow.avg_ms).toFixed(3))
        : 0;

    const percentileStmt = this.db.prepare(
      'SELECT duration_ms FROM evaluations ORDER BY duration_ms ASC LIMIT 1 OFFSET ?'
    );
    const queryPercentile = (p: number): number => {
      if (evalCount === 0) return 0;
      const offset = Math.min(evalCount - 1, Math.max(0, Math.ceil(evalCount * p) - 1));
      const row = percentileStmt.get(offset) as { duration_ms: number } | undefined;
      return row ? Number(Number(row.duration_ms).toFixed(3)) : 0;
    };

    const dlqRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM dead_letter_queue WHERE resolved = 0')
      .get() as { cnt: number };

    return {
      total_calls: Number(totalRow.cnt),
      status_counts: statusCounts,
      review_status_counts: reviewStatusCounts,
      findings_by_category: findingsByCategory,
      findings_by_severity: findingsBySeverity,
      reviewer_outcomes: reviewerOutcomes,
      false_positive_rate_reviewed: fpRateReviewed,
      avg_duration_ms: avgDuration,
      p50_duration_ms: queryPercentile(0.5),
      p95_duration_ms: queryPercentile(0.95),
      p99_duration_ms: queryPercentile(0.99),
      failed_calls_count: statusCounts.failed,
      dlq_count: Number(dlqRow.cnt),
      queue_depth: queueDepth,
      in_flight_workers: inFlightWorkers,
    };
  }
}

function deriveCallReviewStatus(statuses: FindingReviewStatus[]): CallReviewStatus {
  if (statuses.length === 0) return 'not_required';
  if (statuses.some((s) => s === 'escalated')) return 'escalated';
  if (statuses.some((s) => s === 'pending_review')) return 'pending_review';
  if (statuses.every((s) => s === 'dismissed')) return 'dismissed';
  return 'confirmed';
}

function mapCallRow(row: Record<string, unknown>): CallRecord {
  return {
    call_id: String(row.call_id),
    agent_id: String(row.agent_id),
    channel: String(row.channel),
    call_timestamp: String(row.call_timestamp),
    policy_id: String(row.policy_id),
    policy_version: String(row.policy_version),
    metadata: JSON.parse(String(row.metadata_json)) as CallMetadata,
    processing_status: row.processing_status as ProcessingStatus,
    review_status: row.review_status as CallReviewStatus,
    error_message: row.error_message !== null ? String(row.error_message) : null,
    retry_count: Number(row.retry_count),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapFindingRow(row: Record<string, unknown>): FindingRecord {
  return {
    finding_id: String(row.finding_id),
    evaluation_id: String(row.evaluation_id),
    call_id: String(row.call_id),
    policy_id: String(row.policy_id),
    policy_version: String(row.policy_version),
    rule_id: String(row.rule_id),
    category: row.category as FindingRecord['category'],
    severity: row.severity as FindingRecord['severity'],
    outcome: row.outcome as FindingRecord['outcome'],
    mandatory: Number(row.mandatory) === 1,
    detection_method: row.detection_method as FindingRecord['detection_method'],
    confidence: row.confidence !== null ? Number(row.confidence) : null,
    reason: String(row.reason),
    evidence_status: row.evidence_status as FindingRecord['evidence_status'],
    evidence: row.evidence_json ? JSON.parse(String(row.evidence_json)) : null,
    evidence_reason: row.evidence_reason !== null ? String(row.evidence_reason) : null,
    review_status: row.review_status as FindingReviewStatus,
    created_at: String(row.created_at),
  };
}

function mapReviewRow(row: Record<string, unknown>): ReviewRecord {
  return {
    review_id: String(row.review_id),
    finding_id: String(row.finding_id),
    call_id: String(row.call_id),
    reviewer_id: String(row.reviewer_id),
    reviewer_role: row.reviewer_role as UserRole,
    decision: row.decision as ReviewDecision,
    note: String(row.note),
    previous_review_status: row.previous_review_status as FindingReviewStatus,
    new_review_status: row.new_review_status as FindingReviewStatus,
    created_at: String(row.created_at),
  };
}

function mapAuditRow(row: Record<string, unknown>): AuditEventRecord {
  return {
    event_id: String(row.event_id),
    actor_id: String(row.actor_id),
    actor_role: row.actor_role as AuditEventRecord['actor_role'],
    action: String(row.action),
    entity_type: String(row.entity_type),
    entity_id: String(row.entity_id),
    policy_version: row.policy_version !== null ? String(row.policy_version) : null,
    software_version: String(row.software_version),
    details: JSON.parse(String(row.details_json)) as Record<string, unknown>,
    created_at: String(row.created_at),
  };
}
