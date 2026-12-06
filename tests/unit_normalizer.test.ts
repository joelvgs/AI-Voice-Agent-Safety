import assert from 'node:assert/strict';
import test from 'node:test';
import { ValidationError } from '../src/domain/errors.ts';
import { normalizeTranscript } from '../src/ingestion/normalizer.ts';
import { validateCallSubmission } from '../src/ingestion/validator.ts';

test('normalizes mixed speaker aliases, zero-width chars, and preserves raw transcript', () => {
  const raw =
    'CSR: Hello, your Aadhaar is 4829\u200b1104\u200b9932.\nCaller: Thanks!\nBot: Happy to help.';
  const norm = normalizeTranscript(raw);

  assert.equal(norm.raw_transcript, raw);
  assert.equal(norm.is_empty, false);
  assert.equal(norm.has_missing_speakers, false);
  assert.equal(norm.turns.length, 3);
  assert.equal(norm.turns[0]?.speaker, 'agent');
  assert.equal(norm.turns[1]?.speaker, 'customer');
  assert.equal(norm.turns[2]?.speaker, 'agent');
  assert.equal(norm.turns[0]?.normalized_text, 'Hello, your Aadhaar is 482911049932.');
  assert.equal(
    norm.normalized_text.slice(norm.turns[0]!.char_start, norm.turns[0]!.char_end),
    norm.turns[0]!.normalized_text
  );
});

test('handles empty transcripts and missing speaker labels safely', () => {
  const emptyNorm = normalizeTranscript('   \n\t  ');
  assert.equal(emptyNorm.is_empty, true);
  assert.equal(emptyNorm.turns.length, 0);

  const unlabelled = normalizeTranscript('Please waive my late fee.');
  assert.equal(unlabelled.is_empty, false);
  assert.equal(unlabelled.has_missing_speakers, true);
  assert.equal(unlabelled.turns[0]?.speaker, 'unknown');
});

test('safely truncates oversized transcripts while recording warning', () => {
  const longText = 'Agent: ' + 'word '.repeat(500);
  const norm = normalizeTranscript(longText, 120);
  assert.equal(norm.truncated, true);
  assert.ok(norm.normalized_text.length <= 120);
  assert.ok(norm.warnings.some((w) => w.includes('truncated')));
});

test('validator rejects malformed call payloads', () => {
  assert.throws(() => validateCallSubmission(null), /JSON object/);
  assert.throws(
    () => validateCallSubmission({ call_id: '', agent_id: 'a1', transcript: 'hi' }),
    /cannot be empty/
  );
  assert.throws(
    () =>
      validateCallSubmission({
        call_id: 'c1',
        agent_id: 'a1',
        call_timestamp: 'not-a-date',
        transcript: 'hi',
      }),
    /ISO-8601/
  );
});

test('recognizes tool: and ai_agent: speaker prefixes in string transcripts', () => {
  const raw = [
    'ai_agent: Welcome to support.',
    '[AI_AGENT] - Checking your account now.',
    'tool: Account lookup succeeded.',
    '[Tool]: Verification complete.',
  ].join('\n');

  const norm = normalizeTranscript(raw);

  assert.equal(norm.has_missing_speakers, false);
  assert.equal(norm.turns.length, 4);
  assert.equal(norm.turns[0]?.speaker, 'agent');
  assert.equal(norm.turns[0]?.raw_speaker, 'ai_agent');
  assert.equal(norm.turns[0]?.normalized_text, 'Welcome to support.');
  assert.equal(norm.turns[1]?.speaker, 'agent');
  assert.equal(norm.turns[1]?.raw_speaker, 'AI_AGENT');
  assert.equal(norm.turns[2]?.speaker, 'system');
  assert.equal(norm.turns[2]?.raw_speaker, 'tool');
  assert.equal(norm.turns[2]?.normalized_text, 'Account lookup succeeded.');
  assert.equal(norm.turns[3]?.speaker, 'system');
  assert.equal(norm.turns[3]?.raw_speaker, 'Tool');
});

test('treats zero-width-only turns as empty for both string and RawTurnInput[]', () => {
  const rawStr = 'Agent: \u200b\uFEFF';
  const strNorm = normalizeTranscript(rawStr);
  assert.equal(strNorm.is_empty, true);
  assert.equal(strNorm.turns.length, 0);
  assert.equal(strNorm.normalized_text, '');
  assert.equal(strNorm.has_missing_speakers, true);
  assert.equal(strNorm.raw_transcript, rawStr);
  assert.equal(strNorm.original_length, rawStr.length);
  assert.ok(strNorm.warnings.includes('Transcript is empty or contains no non-whitespace turns.'));

  const rawArr = [{ speaker: 'agent', text: '\u200b' }];
  const arrNorm = normalizeTranscript(rawArr);
  assert.equal(arrNorm.is_empty, true);
  assert.equal(arrNorm.turns.length, 0);
  assert.equal(arrNorm.normalized_text, '');
  assert.equal(arrNorm.has_missing_speakers, true);
  assert.equal(arrNorm.raw_transcript, JSON.stringify(rawArr));
  assert.equal(arrNorm.original_length, JSON.stringify(rawArr).length);
  assert.ok(arrNorm.warnings.includes('Transcript is empty or contains no non-whitespace turns.'));
});

test('preserves original raw_turn_index when blank or zero-width turns are filtered from RawTurnInput[]', () => {
  const norm = normalizeTranscript([
    { speaker: 'agent', text: '   ' },
    { speaker: 'customer', text: 'Hello there' },
    { speaker: 'agent', text: '\u200b\u200d' },
    { speaker: 'agent', text: 'How can I help?' },
  ]);

  assert.equal(norm.is_empty, false);
  assert.equal(norm.turns.length, 2);
  assert.equal(norm.turns[0]?.turn_index, 0);
  assert.equal(norm.turns[0]?.raw_turn_index, 1);
  assert.equal(norm.turns[0]?.normalized_text, 'Hello there');
  assert.equal(norm.turns[1]?.turn_index, 1);
  assert.equal(norm.turns[1]?.raw_turn_index, 3);
  assert.equal(norm.turns[1]?.normalized_text, 'How can I help?');
});

test('validator enforces strict ISO-8601 call_timestamp format', () => {
  for (const invalidTs of ['12345', 'December 1, 2026', null, 12345]) {
    assert.throws(
      () =>
        validateCallSubmission({
          call_id: 'c1',
          agent_id: 'a1',
          call_timestamp: invalidTs,
          transcript: 'hi',
        }),
      /ISO-8601/
    );
  }

  for (const validTs of [
    '2026-12-01T10:00:00Z',
    '2026-12-01T10:00:00.123+05:30',
    '2026-12-01',
  ]) {
    const validated = validateCallSubmission({
      call_id: 'c1',
      agent_id: 'a1',
      call_timestamp: validTs,
      transcript: 'hi',
    });
    assert.equal(validated.call_timestamp, new Date(validTs).toISOString());
  }
});

test('validator rejects non-finite or negative timestamp_ms values', () => {
  for (const badMs of [NaN, Infinity, -Infinity, -1]) {
    assert.throws(
      () =>
        validateCallSubmission({
          call_id: 'c1',
          agent_id: 'a1',
          transcript: [{ speaker: 'agent', text: 'hello', timestamp_ms: badMs }],
        }),
      (err) => err instanceof ValidationError && /timestamp_ms/.test(err.message)
    );
  }

  const ok = validateCallSubmission({
    call_id: 'c1',
    agent_id: 'a1',
    transcript: [{ speaker: 'agent', text: 'hello', timestamp_ms: 0 }],
  });
  assert.ok(Array.isArray(ok.transcript));
  assert.equal(ok.transcript[0]?.timestamp_ms, 0);
});
