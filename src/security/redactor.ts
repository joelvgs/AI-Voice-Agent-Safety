import type { FindingRecord } from '../domain/types.ts';

export function redactSensitiveText(input: string): string {
  return input
    // Mask email addresses
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    // Mask PAN IDs (case-insensitive)
    .replace(/\b([A-Z]{5})[0-9]{4}([A-Z])\b/gi, '$1****$2')
    // Mask 12-to-19 digit sequences (cards / Aadhaar) keeping last 4 digits
    .replace(/\b(?:\d[\s-]?){8,15}(\d{4})\b/g, '****-****-$1')
    // Mask explicit OTP/PIN/CVV/MPIN/TPIN/security code values (including intervening words)
    .replace(
      /\b((?:otp|one[- ]time\s+password|cvv|cvc|pin|mpin|tpin|security\s+code|atm\s+pin)(?:\s+(?:number|code))?(?:\s+(?:is|was|equals))?(?:\s*[:=-]\s*|\s+))\d{3,8}\b/gi,
      (_match, prefix: string) => `${prefix.trimEnd()} [REDACTED]`
    )
    // Mask unmasked 10-digit phone numbers / 9-to-11 digit account numbers preceded by cues
    .replace(
      /\b((?:phone|mobile|contact|account|acct|a\/c)(?:\s+(?:number|no\.?|id))?(?:\s+(?:is|was|equals))?(?:\s*[:=-]\s*|\s+))(?:\+\d{1,3}[\s-]?)?(?:\d[\s-]?){8,10}\d\b/gi,
      (_match, prefix: string) => `${prefix.trimEnd()} [REDACTED]`
    )
    // Mask bearer tokens
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, 'Bearer [REDACTED]');
}

/**
 * Redacts sensitive PII/secrets inside a FindingRecord for roles lacking `read:transcript`.
 */
export function redactFinding<T extends FindingRecord>(finding: T): T {
  return {
    ...finding,
    reason: redactSensitiveText(finding.reason),
    evidence_reason:
      finding.evidence_reason !== null ? redactSensitiveText(finding.evidence_reason) : null,
    evidence: finding.evidence
      ? {
          ...finding.evidence,
          excerpt:
            finding.category === 'pii_disclosure'
              ? '[REDACTED]'
              : redactSensitiveText(finding.evidence.excerpt),
        }
      : null,
  };
}

export interface SafeLogEntry {
  ts: string;
  level: 'info' | 'warn' | 'error';
  event: string;
  data?: Record<string, unknown>;
}

const SENSITIVE_KEYS = new Set([
  'transcript',
  'raw_transcript',
  'normalized_text',
  'authorization',
  'x-api-key',
  'token',
  'password',
]);

export function sanitizeLogData(data: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(data)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      sanitized[key] = '[OMITTED_SENSITIVE_CONTENT]';
    } else if (typeof val === 'string') {
      sanitized[key] = redactSensitiveText(val);
    } else if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      sanitized[key] = sanitizeLogData(val as Record<string, unknown>);
    } else {
      sanitized[key] = val;
    }
  }
  return sanitized;
}

export class SafeLogger {
  private readonly quiet: boolean;

  constructor(quiet = process.env.LOG_LEVEL === 'silent') {
    this.quiet = quiet;
  }

  log(level: 'info' | 'warn' | 'error', event: string, data?: Record<string, unknown>): void {
    if (this.quiet) return;
    const entry: SafeLogEntry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(data ? { data: sanitizeLogData(data) } : {}),
    };
    const line = JSON.stringify(entry);
    if (level === 'error') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }
}
