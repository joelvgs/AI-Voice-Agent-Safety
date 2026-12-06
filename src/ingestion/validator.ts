import { ValidationError } from '../domain/errors.ts';
import type { CallMetadata, CallSubmissionInput, RawTurnInput } from '../domain/types.ts';

const MAX_CALL_ID_LEN = 128;
const MAX_TURNS = 2000;
const ISO_8601_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/i;

export function validateCallSubmission(input: unknown): CallSubmissionInput {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('Payload must be a JSON object.');
  }

  const obj = input as Record<string, unknown>;

  const callId = requireNonEmptyString(obj.call_id, 'call_id', MAX_CALL_ID_LEN);
  if (!/^[a-zA-Z0-9._:-]+$/.test(callId)) {
    throw new ValidationError('call_id contains unsupported characters.');
  }

  const agentId = requireNonEmptyString(obj.agent_id, 'agent_id', 128);
  const channel = requireNonEmptyString(obj.channel ?? 'voice', 'channel', 64);

  if (obj.call_timestamp !== undefined && typeof obj.call_timestamp !== 'string') {
    throw new ValidationError('call_timestamp must be a valid ISO-8601 timestamp string.');
  }
  const rawTs = obj.call_timestamp ?? new Date().toISOString();
  if (
    typeof rawTs !== 'string' ||
    !ISO_8601_RE.test(rawTs) ||
    Number.isNaN(Date.parse(rawTs))
  ) {
    throw new ValidationError('call_timestamp must be a valid ISO-8601 timestamp string.');
  }

  if (obj.policy_id !== undefined && typeof obj.policy_id !== 'string') {
    throw new ValidationError('policy_id must be a string when provided.');
  }
  if (obj.policy_version !== undefined && typeof obj.policy_version !== 'string') {
    throw new ValidationError('policy_version must be a string when provided.');
  }

  let transcript: string | RawTurnInput[];
  if (typeof obj.transcript === 'string') {
    transcript = obj.transcript;
  } else if (Array.isArray(obj.transcript)) {
    if (obj.transcript.length > MAX_TURNS) {
      throw new ValidationError(`transcript exceeds maximum turn limit (${MAX_TURNS}).`);
    }
    transcript = obj.transcript.map((item, idx) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw new ValidationError(`transcript[${idx}] must be an object with text.`);
      }
      const turn = item as Record<string, unknown>;
      if (typeof turn.text !== 'string') {
        throw new ValidationError(`transcript[${idx}].text must be a string.`);
      }
      if (turn.speaker !== undefined && typeof turn.speaker !== 'string') {
        throw new ValidationError(`transcript[${idx}].speaker must be a string.`);
      }
      if (
        turn.timestamp_ms !== undefined &&
        (typeof turn.timestamp_ms !== 'number' ||
          !Number.isFinite(turn.timestamp_ms) ||
          turn.timestamp_ms < 0)
      ) {
        throw new ValidationError(
          `transcript[${idx}].timestamp_ms must be a finite non-negative number.`
        );
      }
      return {
        speaker: turn.speaker,
        text: turn.text,
        timestamp_ms: turn.timestamp_ms,
      };
    });
  } else {
    throw new ValidationError('transcript must be a string or an array of turn objects.');
  }

  let metadata: CallMetadata = {};
  if (obj.metadata !== undefined) {
    if (obj.metadata === null || typeof obj.metadata !== 'object' || Array.isArray(obj.metadata)) {
      throw new ValidationError('metadata must be a JSON object when provided.');
    }
    metadata = obj.metadata as CallMetadata;
  }

  return {
    call_id: callId,
    agent_id: agentId,
    channel,
    call_timestamp: new Date(rawTs).toISOString(),
    policy_id: obj.policy_id as string | undefined,
    policy_version: obj.policy_version as string | undefined,
    transcript,
    metadata,
  };
}

function requireNonEmptyString(val: unknown, field: string, maxLen: number): string {
  if (typeof val !== 'string') {
    throw new ValidationError(`${field} must be a string.`);
  }
  const trimmed = val.trim();
  if (trimmed.length === 0) {
    throw new ValidationError(`${field} cannot be empty.`);
  }
  if (trimmed.length > maxLen) {
    throw new ValidationError(`${field} exceeds maximum length of ${maxLen}.`);
  }
  return trimmed;
}
