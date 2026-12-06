import http from 'node:http';
import { URL } from 'node:url';
import { AppError, NotFoundError, ValidationError } from '../domain/errors.ts';
import { EVALUATOR_VERSION, type ReviewDecision } from '../domain/types.ts';
import { EvaluationOrchestrator } from '../engine/orchestrator.ts';
import {
  authenticateHeaders,
  hasPermission,
  requirePermission,
  type DEFAULT_TOKEN_DIRECTORY,
} from '../security/rbac.ts';
import { redactFinding, SafeLogger } from '../security/redactor.ts';
import { renderDashboardHtml } from '../ui/dashboard.ts';

export interface ServerConfig {
  orchestrator: EvaluationOrchestrator;
  logger?: SafeLogger;
  tokenDirectory?: typeof DEFAULT_TOKEN_DIRECTORY;
}

const MAX_BODY_BYTES = 1_048_576; // 1 MB

export function createApiServer(config: ServerConfig): http.Server {
  const { orchestrator } = config;
  const logger = config.logger ?? new SafeLogger();
  const startedAt = Date.now();

  return http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
      const pathname = parsedUrl.pathname;

      if (method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, {
          status: 'ok',
          version: EVALUATOR_VERSION,
          uptime_s: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
        });
      }

      if (method === 'GET' && pathname === '/') {
        const html = renderDashboardHtml();
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      // All /api/* endpoints enforce token authentication and RBAC
      const principal = authenticateHeaders(req.headers, config.tokenDirectory);

      if (method === 'POST' && pathname === '/api/v1/calls') {
        requirePermission(principal, 'ingest:call');
        const body = await readJsonBody(req);
        const result = await orchestrator.submitCall(body, principal);
        return sendJson(res, result.deduplicated ? 200 : 201, result);
      }

      if (method === 'POST' && pathname === '/api/v1/calls/batch') {
        requirePermission(principal, 'ingest:call');
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || !Array.isArray((body as { calls?: unknown[] }).calls)) {
          throw new ValidationError('Batch payload must be { "calls": [...] }.');
        }
        const rawCalls = (body as { calls: unknown[] }).calls;
        if (rawCalls.length > 500) {
          throw new ValidationError('Batch payload exceeds maximum 500 calls per request.');
        }
        const results = await orchestrator.submitBatch(rawCalls, principal);
        return sendJson(res, 200, { count: results.length, results });
      }

      if (method === 'GET' && pathname === '/api/v1/calls') {
        requirePermission(principal, 'read:call_summary');
        const status = parsedUrl.searchParams.get('status') ?? undefined;
        const reviewStatus = parsedUrl.searchParams.get('review_status') ?? undefined;
        const limit = parseOptionalInt(parsedUrl.searchParams.get('limit'), 50);
        const offset = parseOptionalInt(parsedUrl.searchParams.get('offset'), 0);
        const data = orchestrator.db.listCalls({ status, review_status: reviewStatus, limit, offset });
        return sendJson(res, 200, data);
      }

      const callMatch = /^\/api\/v1\/calls\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && callMatch && callMatch[1]) {
        requirePermission(principal, 'read:call_summary');
        const callId = decodeURIComponent(callMatch[1]);
        const canReadTranscript = hasPermission(principal.role, 'read:transcript');
        const canReadAudit = hasPermission(principal.role, 'audit:read');
        const details = orchestrator.db.getCallDetails(callId, canReadTranscript);
        if (!details) {
          throw new NotFoundError(`Call not found: ${callId}`);
        }
        return sendJson(res, 200, {
          ...details,
          findings: canReadTranscript ? details.findings : details.findings.map(redactFinding),
          reviews: canReadTranscript
            ? details.reviews
            : details.reviews.map((review) => ({ ...review, note: '[REDACTED]' })),
          audit_events: canReadAudit ? details.audit_events : [],
          ...(canReadTranscript
            ? {}
            : {
                transcript_redacted_reason:
                  `Role '${principal.role}' is restricted from unredacted transcript access.`,
              }),
          ...(canReadAudit
            ? {}
            : {
                audit_redacted_reason: `Role '${principal.role}' lacks 'audit:read' permission.`,
              }),
        });
      }

      if (method === 'GET' && pathname === '/api/v1/reviews/queue') {
        requirePermission(principal, 'read:call_summary');
        const canReadTranscript = hasPermission(principal.role, 'read:transcript');
        const reviewStatus = parsedUrl.searchParams.get('review_status') ?? undefined;
        const severity = parsedUrl.searchParams.get('severity') ?? undefined;
        const category = parsedUrl.searchParams.get('category') ?? undefined;
        const rawItems = orchestrator.db.listReviewQueue({
          review_status: reviewStatus,
          severity,
          category,
        });
        const items = canReadTranscript ? rawItems : rawItems.map(redactFinding);
        return sendJson(res, 200, { count: items.length, items });
      }

      const reviewMatch = /^\/api\/v1\/findings\/([^/]+)\/review$/.exec(pathname);
      if (method === 'POST' && reviewMatch && reviewMatch[1]) {
        requirePermission(principal, 'review:finding');
        const findingId = decodeURIComponent(reviewMatch[1]);
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const decision = body?.decision;
        const note = body?.note;
        if (decision !== 'confirm' && decision !== 'dismiss' && decision !== 'escalate') {
          throw new ValidationError('decision must be confirm, dismiss, or escalate.');
        }
        if (typeof note !== 'string' || note.trim().length < 3) {
          throw new ValidationError('A non-empty reviewer note (min 3 chars) is required.');
        }
        const review = orchestrator.db.submitReviewDecision({
          finding_id: findingId,
          reviewer_id: principal.user_id,
          reviewer_role: principal.role,
          decision: decision as ReviewDecision,
          note: note.trim(),
        });
        return sendJson(res, 201, { review });
      }

      if (method === 'GET' && pathname === '/api/v1/policies') {
        requirePermission(principal, 'policy:read');
        return sendJson(res, 200, { policies: orchestrator.policyRegistry.listAll() });
      }

      const policyRuleMatch = /^\/api\/v1\/policies\/([^/]+)\/([^/]+)\/rules\/([^/]+)$/.exec(
        pathname
      );
      if (method === 'PATCH' && policyRuleMatch && policyRuleMatch[1] && policyRuleMatch[2] && policyRuleMatch[3]) {
        requirePermission(principal, 'policy:write');
        const policyId = decodeURIComponent(policyRuleMatch[1]);
        const version = decodeURIComponent(policyRuleMatch[2]);
        const ruleId = decodeURIComponent(policyRuleMatch[3]);
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        if (typeof body?.enabled !== 'boolean') {
          throw new ValidationError('Body must contain boolean "enabled".');
        }
        const updatedPack = orchestrator.policyRegistry.setRuleEnabled(
          policyId,
          version,
          ruleId,
          body.enabled
        );
        orchestrator.db.upsertPolicy(updatedPack);
        orchestrator.db.recordAuditEvent({
          actor_id: principal.user_id,
          actor_role: principal.role,
          action: 'POLICY_RULE_TOGGLED',
          entity_type: 'policy_rule',
          entity_id: `${policyId}@${version}:${ruleId}`,
          policy_version: `${policyId}@${version}`,
          details: { enabled: body.enabled, policy_hash: updatedPack.policy_hash },
        });
        return sendJson(res, 200, { policy: updatedPack });
      }

      if (method === 'GET' && pathname === '/api/v1/metrics') {
        requirePermission(principal, 'metrics:read');
        const metrics = orchestrator.db.getMetrics(
          orchestrator.queueDepth,
          orchestrator.inFlightWorkers
        );
        return sendJson(res, 200, metrics);
      }

      if (method === 'GET' && pathname === '/api/v1/audit') {
        requirePermission(principal, 'audit:read');
        const limit = parseOptionalInt(parsedUrl.searchParams.get('limit'), 100);
        return sendJson(res, 200, { events: orchestrator.db.listAuditEvents(limit) });
      }

      if (method === 'GET' && pathname === '/api/v1/dlq') {
        requirePermission(principal, 'audit:read');
        return sendJson(res, 200, { entries: orchestrator.db.listDeadLetterQueue() });
      }

      const dlqRetryMatch = /^\/api\/v1\/dlq\/([^/]+)\/retry$/.exec(pathname);
      if (method === 'POST' && dlqRetryMatch && dlqRetryMatch[1]) {
        requirePermission(principal, 'dlq:retry');
        const callId = decodeURIComponent(dlqRetryMatch[1]);
        const result = await orchestrator.retryFromDlq(callId, principal);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/v1/retention/purge') {
        requirePermission(principal, 'retention:purge');
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const days = Number(body?.retention_days);
        if (!Number.isFinite(days) || days < 1 || days > 3650) {
          throw new ValidationError('retention_days must be a number between 1 and 3650.');
        }
        const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
        const result = orchestrator.db.purgeCallsOlderThan(
          cutoffIso,
          principal.user_id,
          principal.role
        );
        return sendJson(res, 200, { cutoff_iso: cutoffIso, ...result });
      }

      throw new NotFoundError(`Route not found: ${method} ${pathname}`);
    } catch (err) {
      if (err instanceof AppError) {
        return sendJson(res, err.statusCode, {
          error: err.message,
          code: err.code,
        });
      }
      logger.log('error', 'unhandled_api_error', {
        error: err instanceof Error ? err.message : String(err),
      });
      return sendJson(res, 500, {
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      });
    }
  });
}

function parseOptionalInt(raw: string | null, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new ValidationError(`Expected numeric query parameter, received '${raw}'.`);
  }
  return Math.trunc(parsed);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new ValidationError(`Request body exceeds ${MAX_BODY_BYTES} bytes.`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    throw new ValidationError('Request body cannot be empty.');
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError('Invalid JSON payload.');
  }
}
