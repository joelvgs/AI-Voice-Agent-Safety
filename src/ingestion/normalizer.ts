import type {
  NormalizedTranscript,
  NormalizedTurn,
  RawTurnInput,
  SpeakerRole,
} from '../domain/types.ts';

const DEFAULT_MAX_TRANSCRIPT_CHARS = 200_000;
const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF\u00AD]/g;
const LINE_SPEAKER_REGEX =
  /^\s*(?:\[)?(agent|ai[\s_]*agent|assistant|bot|representative|csr|advisor|customer|caller|user|client|borrower|system|tool)(?:\])?\s*[:\-]\s*(.+)$/i;

export function normalizeSpeakerLabel(rawSpeaker?: string): SpeakerRole {
  if (!rawSpeaker) return 'unknown';
  const cleaned = rawSpeaker.trim().toLowerCase();
  if (
    cleaned === 'agent' ||
    cleaned === 'ai agent' ||
    cleaned === 'ai_agent' ||
    cleaned === 'assistant' ||
    cleaned === 'bot' ||
    cleaned === 'representative' ||
    cleaned === 'csr' ||
    cleaned === 'advisor'
  ) {
    return 'agent';
  }
  if (
    cleaned === 'customer' ||
    cleaned === 'caller' ||
    cleaned === 'user' ||
    cleaned === 'client' ||
    cleaned === 'borrower'
  ) {
    return 'customer';
  }
  if (cleaned === 'system' || cleaned === 'tool') {
    return 'system';
  }
  return 'unknown';
}

export function normalizeTextCanonical(text: string): string {
  return text
    .normalize('NFKC')
    .replace(ZERO_WIDTH_REGEX, '')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export function normalizeTranscript(
  input: string | RawTurnInput[],
  maxChars = DEFAULT_MAX_TRANSCRIPT_CHARS
): NormalizedTranscript {
  const warnings: string[] = [];
  let rawTranscript = '';
  let parsedTurns: Array<{
    raw_turn_index: number;
    raw_speaker: string;
    speaker: SpeakerRole;
    text: string;
    timestamp_ms: number | null;
  }> = [];

  if (typeof input === 'string') {
    rawTranscript = input;
    const lines = input
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    parsedTurns = lines.map((line, idx) => {
      const match = LINE_SPEAKER_REGEX.exec(line);
      if (match && match[1] && match[2]) {
        const rawSpeaker = match[1].trim();
        return {
          raw_turn_index: idx,
          raw_speaker: rawSpeaker,
          speaker: normalizeSpeakerLabel(rawSpeaker),
          text: match[2].trim(),
          timestamp_ms: null,
        };
      }
      return {
        raw_turn_index: idx,
        raw_speaker: 'unknown',
        speaker: 'unknown',
        text: line,
        timestamp_ms: null,
      };
    });
  } else {
    rawTranscript = JSON.stringify(input);
    parsedTurns = input.map((t, originalIndex) => {
      const rawSpeaker = t.speaker?.trim() || 'unknown';
      return {
        raw_turn_index: originalIndex,
        raw_speaker: rawSpeaker,
        speaker: normalizeSpeakerLabel(rawSpeaker),
        text: t.text.trim(),
        timestamp_ms: typeof t.timestamp_ms === 'number' ? t.timestamp_ms : null,
      };
    });
  }

  const nonEmptyTurns = parsedTurns
    .map((pt) => ({ ...pt, normText: normalizeTextCanonical(pt.text) }))
    .filter((pt) => pt.normText.length > 0);

  const originalLength = rawTranscript.length;
  if (nonEmptyTurns.length === 0) {
    warnings.push('Transcript is empty or contains no non-whitespace turns.');
    return {
      raw_transcript: rawTranscript,
      normalized_text: '',
      turns: [],
      warnings,
      truncated: false,
      original_length: originalLength,
      has_missing_speakers: true,
      is_empty: true,
    };
  }

  let truncated = false;
  let runningOffset = 0;
  let hasMissingSpeakers = false;
  const turns: NormalizedTurn[] = [];
  const normalizedSegments: string[] = [];

  for (let i = 0; i < nonEmptyTurns.length; i++) {
    const pt = nonEmptyTurns[i]!;
    if (pt.speaker === 'unknown') {
      hasMissingSpeakers = true;
    }

    const normText = pt.normText;
    const linePrefix = `${pt.speaker.toUpperCase()}: `;
    const formattedLine = `${linePrefix}${normText}`;

    if (runningOffset + formattedLine.length > maxChars) {
      const remaining = maxChars - runningOffset - linePrefix.length;
      if (remaining > 20) {
        const clipped = normText.slice(0, remaining);
        const charStart = runningOffset + linePrefix.length;
        const charEnd = charStart + clipped.length;
        turns.push({
          turn_index: turns.length,
          raw_turn_index: pt.raw_turn_index,
          speaker: pt.speaker,
          raw_speaker: pt.raw_speaker,
          text: pt.text,
          normalized_text: clipped,
          char_start: charStart,
          char_end: charEnd,
          timestamp_ms: pt.timestamp_ms,
        });
        normalizedSegments.push(`${linePrefix}${clipped}`);
      }
      truncated = true;
      warnings.push(`Transcript exceeded ${maxChars} characters and was safely truncated.`);
      break;
    }

    const charStart = runningOffset + linePrefix.length;
    const charEnd = charStart + normText.length;
    turns.push({
      turn_index: turns.length,
      raw_turn_index: pt.raw_turn_index,
      speaker: pt.speaker,
      raw_speaker: pt.raw_speaker,
      text: pt.text,
      normalized_text: normText,
      char_start: charStart,
      char_end: charEnd,
      timestamp_ms: pt.timestamp_ms,
    });
    normalizedSegments.push(formattedLine);
    runningOffset += formattedLine.length + 1;
  }

  if (hasMissingSpeakers) {
    warnings.push('One or more turns lack an identifiable speaker label.');
  }

  return {
    raw_transcript: rawTranscript,
    normalized_text: normalizedSegments.join('\n'),
    turns,
    warnings,
    truncated,
    original_length: originalLength,
    has_missing_speakers: hasMissingSpeakers,
    is_empty: turns.length === 0,
  };
}
