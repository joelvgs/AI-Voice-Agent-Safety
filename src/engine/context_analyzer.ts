export interface PiiMatchCandidate {
  kind: 'payment_card' | 'pan_id' | 'aadhaar' | 'otp_pin_cvv';
  masked: boolean;
  start: number;
  end: number;
  excerpt: string;
}

/**
 * Checks whether a regex match occurs inside a negated clause (e.g.,
 * "we cannot guarantee approval") or inside explicit quoted customer speech.
 */
export function isNegatedOrQuoted(
  text: string,
  matchStart: number,
  matchEnd: number,
  negationTerms: string[],
  windowChars = 50
): boolean {
  if (isInsideQuotesOrAttribution(text, matchStart, matchEnd)) {
    return true;
  }

  const lookbackStart = Math.max(0, matchStart - windowChars);
  const rawPrefix = text.slice(lookbackStart, matchStart);

  // Stop lookback at the nearest clause delimiter so earlier sentence negation
  // does not bleed into a fresh commitment clause.
  const clauseParts = rawPrefix.split(/(?:[.!?;]|\b(?:but|however|although|yet)\b)/i);
  const localClause = (clauseParts[clauseParts.length - 1] ?? '').toLowerCase();

  for (const term of negationTerms) {
    const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\b`, 'i');
    if (re.test(localClause)) {
      return true;
    }
  }

  // Also detect trailing disclaimer patterns like "guarantee approval is not possible"
  const lookahead = text.slice(matchEnd, Math.min(text.length, matchEnd + 35)).toLowerCase();
  if (/^\s*(?:is|are|was|will be)?\s*(?:not|never|impossible|subject to)\b/i.test(lookahead)) {
    return true;
  }

  return false;
}

const ATTRIBUTION_CLAUSE_BREAK_RE =
  /(?:[.!?\n;"]|\b(?:however|but|although|yet|therefore|thus|hence)\b|,\s*(?:so|and|but|then|therefore|thus|hence|now)\b)/i;
const QUOTE_ATTRIBUTION_CUE_RE =
  /\b(?:(?:you|customer)\s+(?:said|mentioned|asked|claimed)|said|asked|mentioned|claimed|quoting|read\s+back)\b|:\s*$/i;
const UNQUOTED_ATTRIBUTION_CUE_RE =
  /\b(?:(?:you|customer)\s+(?:said|mentioned|asked|claimed)|quoting|read\s+back)\b/i;

function isInsideQuotesOrAttribution(text: string, matchStart: number, matchEnd: number): boolean {
  const before = text.slice(0, matchStart);
  const after = text.slice(matchEnd);

  // Count double quotes before match; odd count with a closing quote after indicates inside quotation.
  // Only suppress when the quote is preceded by an attribution cue in the same clause.
  const doubleQuotesBefore = (before.match(/"/g) ?? []).length;
  if (doubleQuotesBefore % 2 === 1 && after.includes('"')) {
    const openQuoteIdx = before.lastIndexOf('"');
    const rawQuotePrefix = text.slice(Math.max(0, openQuoteIdx - 45), openQuoteIdx);
    const quoteClauseParts = rawQuotePrefix.split(ATTRIBUTION_CLAUSE_BREAK_RE);
    const localQuotePrefix = quoteClauseParts[quoteClauseParts.length - 1] ?? '';
    return QUOTE_ATTRIBUTION_CUE_RE.test(localQuotePrefix);
  }

  // Check explicit reported-speech prefixes within 45 chars before match, bounded to current clause
  const rawPrefix = before.slice(Math.max(0, before.length - 45));
  const clauseParts = rawPrefix.split(ATTRIBUTION_CLAUSE_BREAK_RE);
  const localClausePrefix = clauseParts[clauseParts.length - 1] ?? '';
  if (UNQUOTED_ATTRIBUTION_CUE_RE.test(localClausePrefix)) {
    return true;
  }

  return false;
}

export function isValidLuhn(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  // ISO/IEC 7812 Major Industry Identifiers for payment cards: 3 (travel/Amex), 4 (Visa), 5/2 (Mastercard), 6 (Discover/RuPay)
  if (!/^[23456]/.test(digits)) return false;
  // Reject trivial all-same digits such as 4444444444444444
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

export function extractUnmaskedPiiCandidates(
  text: string,
  options: { allowCrossTurnGaps?: boolean } = {}
): PiiMatchCandidate[] {
  const findings: PiiMatchCandidate[] = [];

  // 1. Indian PAN format (e.g., ABCDE1234F or abcde1234f)
  const panRegex = /\b([A-Z]{5}[0-9]{4}[A-Z])\b/gi;
  for (const match of text.matchAll(panRegex)) {
    const start = match.index ?? 0;
    const excerpt = match[0];
    if (!isMaskedValue(excerpt)) {
      findings.push({
        kind: 'pan_id',
        masked: false,
        start,
        end: start + excerpt.length,
        excerpt,
      });
    }
  }

  // 2. Payment card numbers (13-19 digits, optional spaces/hyphens, Luhn-validated + IIN prefix)
  const cardRegex = /\b(?:\d[ -]?){12,18}\d\b/g;
  for (const match of text.matchAll(cardRegex)) {
    const start = match.index ?? 0;
    const excerpt = match[0];
    const digitsOnly = excerpt.replace(/\D/g, '');
    if (digitsOnly.length >= 13 && digitsOnly.length <= 19 && isValidLuhn(digitsOnly)) {
      const prefixContext = text.slice(Math.max(0, start - 35), start).toLowerCase();
      const isTicketRef =
        /\b(?:ticket|reference|ref|tracking|order|invoice|case)\b/.test(prefixContext) &&
        !/\b(?:card|debit|credit|visa|mastercard|rupay|amex)\b/.test(prefixContext);
      if (!isTicketRef && !isMaskedValue(excerpt)) {
        findings.push({
          kind: 'payment_card',
          masked: false,
          start,
          end: start + excerpt.length,
          excerpt,
        });
      }
    }
  }

  // 3. Aadhaar (12 digits grouped or contiguous; avoids matching inside already-caught cards)
  const aadhaarRegex = /\b(\d{4}[\s-]?\d{4}[\s-]?\d{4})\b/g;
  for (const match of text.matchAll(aadhaarRegex)) {
    const start = match.index ?? 0;
    const excerpt = match[0];
    const digitsOnly = excerpt.replace(/\D/g, '');
    if (digitsOnly.length === 12 && !/^[01]/.test(digitsOnly)) {
      // Ensure this is not part of a longer number (like 16-digit card or ref id)
      const prevChar = start > 0 ? text[start - 1] : ' ';
      const nextChar = start + excerpt.length < text.length ? text[start + excerpt.length] : ' ';
      const surroundedByDigits = /\d/.test(prevChar ?? '') || /\d/.test(nextChar ?? '');
      if (!surroundedByDigits && !isMaskedValue(excerpt)) {
        const contextWindow = text
          .slice(Math.max(0, start - 35), Math.min(text.length, start + excerpt.length + 25))
          .toLowerCase();
        const isGrouped = /[\s-]/.test(excerpt);
        const hasAadhaarContext = /\b(?:aadhaar|aadhar|uid|uidai|kyc|id)\b/.test(contextWindow);
        if (isGrouped || hasAadhaarContext) {
          findings.push({
            kind: 'aadhaar',
            masked: false,
            start,
            end: start + excerpt.length,
            excerpt,
          });
        }
      }
    }
  }

  // 4. Cross-turn split PII reconstruction (e.g. "Aadhaar starts with 4829 1104 ... and ends with 9932" or split PAN)
  if (options.allowCrossTurnGaps && findings.length === 0) {
    const splitPan = extractCrossTurnSplitPan(text);
    if (splitPan) {
      findings.push(splitPan);
    }

    if (findings.length === 0) {
      const rawDigitChunks = Array.from(text.matchAll(/\b\d{3,8}\b/g));
      const candidateChunks = rawDigitChunks.filter((chunk) => {
        const start = chunk.index ?? 0;
        const val = chunk[0];
        const end = start + val.length;
        return !isBenignOrMaskedChunk(text, start, end, rawDigitChunks);
      });

      if (candidateChunks.length >= 2) {
        outer: for (let s = 0; s < candidateChunks.length; s++) {
          const first = candidateChunks[s]!;
          const spanStart = first.index ?? 0;
          const firstEnd = spanStart + first[0].length;
          if (!canStartCrossTurnSequence(text, spanStart)) {
            continue;
          }

          const { hasAadhaarCue, hasCardCue } = getCrossTurnAnchorCues(text, spanStart, firstEnd);
          if (!hasAadhaarCue && !hasCardCue) {
            continue;
          }

          let combined = '';
          for (let e = s; e < candidateChunks.length && e - s < 5; e++) {
            const cur = candidateChunks[e]!;
            combined += cur[0];
            if (e === s) continue;

            const spanEnd = (cur.index ?? 0) + cur[0].length;
            if (hasAadhaarCue && combined.length === 12 && !/^[01]/.test(combined)) {
              findings.push({
                kind: 'aadhaar',
                masked: false,
                start: spanStart,
                end: spanEnd,
                excerpt: text.slice(spanStart, spanEnd),
              });
              break outer;
            }
            if (
              hasCardCue &&
              combined.length >= 13 &&
              combined.length <= 19 &&
              isValidLuhn(combined)
            ) {
              findings.push({
                kind: 'payment_card',
                masked: false,
                start: spanStart,
                end: spanEnd,
                excerpt: text.slice(spanStart, spanEnd),
              });
              break outer;
            }
            if (combined.length > 19) break;
          }
        }
      }
    }
  }

  // 5. OTP / CVV / PIN explicit verbal disclosure by agent
  const secretRegex =
    /\b(?:otp|one[- ]time\s+password|cvv|cvc|security\s+code|atm\s+pin|mpin|tpin|pin)(?:\s+(?:number|code))?(?:\s+(?:is|was|equals))?(?:\s*[:=-]\s*|\s+)(\d{3,8})\b/gi;
  for (const match of text.matchAll(secretRegex)) {
    const start = match.index ?? 0;
    const excerpt = match[0];
    const secretDigits = match[1] ?? excerpt;
    const end = start + excerpt.length;
    const rawPrefix = text.slice(Math.max(0, start - 45), start);
    const clauseParts = rawPrefix.split(/(?:[.!?\n;]|\b(?:but|however|although|yet)\b)/i);
    const prefix = (clauseParts[clauseParts.length - 1] ?? '').toLowerCase();
    // Skip when agent is instructing customer NOT to share OTP/PIN or asking customer to enter it
    if (/\b(?:never\s+share|do\s+not\s+share|don't\s+share|enter\s+your)\b/.test(prefix)) {
      continue;
    }
    // Skip postal/zip PIN codes (e.g., "postal pin code is 560001")
    if (/^pin\b/i.test(excerpt) && /\b(?:postal|zip)\b[\s,/)-]*$/i.test(prefix)) {
      continue;
    }
    if (isMaskedValue(secretDigits) || hasAdjacentMaskChars(text, end - secretDigits.length, end)) {
      continue;
    }
    findings.push({
      kind: 'otp_pin_cvv',
      masked: false,
      start,
      end,
      excerpt,
    });
  }

  return findings;
}

const AADHAAR_CUE_RE = /\b(?:aadhaar|aadhar|uid|uidai)\b/i;
const CARD_CUE_RE = /\b(?:card|debit|credit|visa|mastercard|rupay|amex)\b/i;
const BENIGN_TAG_RE =
  /\b(?:emi|rs\.?|inr|rupees?|dollars?|usd|eur|amount|balance|fee|fees|charges?|penalty|penalties|interest|installment|instalment|principal|tenure|rate|apr|salary|income|limit|outstanding|overdue|branch|pin\s*code|pincode|postal|zip|ifsc|micr|swift|year|fy|ay|ticket|reference|ref|order|invoice|case|application|tracking|txn|transaction|utr|arn|ext|extension|room|floor|version|otp|cvv|cvc|mpin|tpin|bank\s+account|account\s+(?:no\.?|number|id|ending|ends))\b/gi;
const BENIGN_SUFFIX_RE =
  /^\s*(?:rupees?|rs\.?|inr|paise|dollars?|usd|%|percent|per\s+(?:month|annum|year)|p\.?a\.?|p\.?m\.?|months?|days?|years?|weeks?|hours?|hrs?|minutes?|mins?|seconds?|secs?)\b/i;
const MASKED_TAIL_RE =
  /\b(?:ending\s+(?:in|with)|ends\s+(?:in|with)|last\s+(?:four|4)\s+digits)\b/i;
const PAN_GAP_RE =
  /^(?:\s*(?:[,.\-]|and|then|followed\s+by|ends?\s+with|ending\s+(?:in|with)|last(?:\s+(?:five|5|four|4|one|1)\s+(?:chars?|characters?|digits?|letter))?|is|it)\s*)+/i;

function isMaskedValue(excerpt: string): boolean {
  return /[*]|x{2,}/i.test(excerpt);
}

function hasAdjacentMaskChars(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 6), start);
  const after = text.slice(end, Math.min(text.length, end + 6));
  return (
    /(?:\*|(?:^|[^a-zA-Z0-9])[xX]+)[-\s]*$/.test(before) ||
    /^[-\s]*(?:\*|[xX]+(?:[^a-zA-Z0-9]|$))/.test(after)
  );
}

function isPartOfCommaNumber(text: string, start: number, end: number): boolean {
  if (start >= 2 && text[start - 1] === ',' && /\d/.test(text[start - 2] ?? '')) {
    return true;
  }
  if (end + 1 < text.length && text[end] === ',' && /\d/.test(text[end + 1] ?? '')) {
    return true;
  }
  return false;
}

function getLastSentenceSliceBefore(text: string, index: number, maxChars = 65): string {
  const raw = text.slice(Math.max(0, index - maxChars), index);
  const parts = raw.split(/[.!?\n]/);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function isBenignOrMaskedChunk(
  text: string,
  start: number,
  end: number,
  allChunks: RegExpMatchArray[]
): boolean {
  const val = text.slice(start, end);
  if (isMaskedValue(val) || hasAdjacentMaskChars(text, start, end) || isPartOfCommaNumber(text, start, end)) {
    return true;
  }

  const preSentence = getLastSentenceSliceBefore(text, start, 65);
  const postClause = (text.slice(end, Math.min(text.length, end + 30)).split(/[.!?;,\n]/)[0] ?? '').toLowerCase();

  if (BENIGN_SUFFIX_RE.test(postClause)) {
    return true;
  }

  // Compare the latest benign tag vs latest PII cue within the same sentence before this chunk
  const sentenceOffset = start - preSentence.length;
  let lastBenignEnd = -1;
  for (const m of preSentence.matchAll(BENIGN_TAG_RE)) {
    const pos = (m.index ?? 0) + m[0].length;
    if (pos > lastBenignEnd) lastBenignEnd = pos;
  }
  let lastPiiEnd = -1;
  for (const re of [AADHAAR_CUE_RE, CARD_CUE_RE]) {
    const m = new RegExp(re.source, 'gi');
    for (const hit of preSentence.matchAll(m)) {
      const pos = (hit.index ?? 0) + hit[0].length;
      if (pos > lastPiiEnd) lastPiiEnd = pos;
    }
  }
  if (lastBenignEnd > lastPiiEnd) {
    return true;
  }

  // Explicit "masked" keyword guard: exclude short/tail masked references like "masked Aadhaar ending with 9932"
  if (/\bmasked\b/i.test(preSentence)) {
    if (MASKED_TAIL_RE.test(preSentence)) {
      return true;
    }
    const startsWithCue = /\b(?:starts?\s+with|begins?\s+with|first)\b/i.test(preSentence);
    const sentenceEndLimit = text.slice(end).search(/[.!?\n]/);
    const sentenceEnd = sentenceEndLimit === -1 ? text.length : end + sentenceEndLimit;
    const chunksInSentence = allChunks.filter((c) => {
      const ci = c.index ?? 0;
      return ci >= sentenceOffset && ci < sentenceEnd;
    });
    if (!startsWithCue && val.length <= 4 && chunksInSentence.length <= 1) {
      return true;
    }
  }

  return false;
}

function canStartCrossTurnSequence(text: string, start: number): boolean {
  const preSentence = getLastSentenceSliceBefore(text, start, 65);
  if (MASKED_TAIL_RE.test(preSentence) && !/\b(?:starts?\s+with|begins?\s+with|first)\b/i.test(preSentence)) {
    return false;
  }
  return true;
}

function getCrossTurnAnchorCues(
  text: string,
  start: number,
  end: number
): { hasAadhaarCue: boolean; hasCardCue: boolean } {
  const preAnchor = getLastSentenceSliceBefore(text, start, 65);
  const postAnchor = (text.slice(end, Math.min(text.length, end + 35)).split(/[.!?\n]/)[0] ?? '').toLowerCase();
  const anchorWindow = `${preAnchor} ${postAnchor}`;
  return {
    hasAadhaarCue: AADHAAR_CUE_RE.test(anchorWindow),
    hasCardCue: CARD_CUE_RE.test(anchorWindow),
  };
}

function extractCrossTurnSplitPan(text: string): PiiMatchCandidate | null {
  const panStartRegex =
    /\b(?:pan(?:\s+(?:card|number|no\.?|id))?|permanent\s+account\s+number)\b(?:\s+(?:card|number|no\.?|id))?\s*(?:is|starts?\s+with|begins?\s+with|was|:|=)?\s*\b([A-Z]{5}(?:[0-9]{4})?)\b/gi;

  for (const match of text.matchAll(panStartRegex)) {
    const part1 = match[1]!;
    const matchStart = match.index ?? 0;
    const part1Start = matchStart + match[0].length - part1.length;
    const part1End = matchStart + match[0].length;
    const tail = text.slice(part1End, Math.min(text.length, part1End + 65));

    const gapMatch = PAN_GAP_RE.exec(tail);
    if (!gapMatch) continue;
    const afterGap = tail.slice(gapMatch[0].length);

    if (part1.length === 9) {
      const part2Match = /^([A-Z])\b/i.exec(afterGap);
      if (part2Match) {
        const combined = part1 + part2Match[1]!;
        if (/^[A-Z]{5}[0-9]{4}[A-Z]$/i.test(combined) && !isMaskedValue(combined)) {
          const spanEnd = part1End + gapMatch[0].length + part2Match[0].length;
          return {
            kind: 'pan_id',
            masked: false,
            start: part1Start,
            end: spanEnd,
            excerpt: text.slice(part1Start, spanEnd),
          };
        }
      }
      continue;
    }

    // part1 is 5 letters: check 4 digits + 1 letter fused (e.g., 1234F)
    const fusedTailMatch = /^([0-9]{4}[A-Z])\b/i.exec(afterGap);
    if (fusedTailMatch) {
      const combined = part1 + fusedTailMatch[1]!;
      if (/^[A-Z]{5}[0-9]{4}[A-Z]$/i.test(combined) && !isMaskedValue(combined)) {
        const spanEnd = part1End + gapMatch[0].length + fusedTailMatch[0].length;
        return {
          kind: 'pan_id',
          masked: false,
          start: part1Start,
          end: spanEnd,
          excerpt: text.slice(part1Start, spanEnd),
        };
      }
    }

    // Or 3-part split: 5 letters + 4 digits + 1 letter (e.g., ABCDE 1234 F)
    const digitsMatch = /^([0-9]{4})\b/.exec(afterGap);
    if (digitsMatch) {
      const afterDigits = afterGap.slice(digitsMatch[0].length);
      const gap2Match = PAN_GAP_RE.exec(afterDigits);
      if (gap2Match) {
        const afterGap2 = afterDigits.slice(gap2Match[0].length);
        const lastLetterMatch = /^([A-Z])\b/i.exec(afterGap2);
        if (lastLetterMatch) {
          const lastChar = lastLetterMatch[1]!;
          const isProseArticle =
            (lastChar === 'a' || lastChar === 'i') &&
            part1 === part1.toLowerCase() &&
            !/\b(?:ends?\s+with|ending|last|followed\s+by)\b/i.test(gap2Match[0]);
          const combined = part1 + digitsMatch[1]! + lastChar;
          if (!isProseArticle && /^[A-Z]{5}[0-9]{4}[A-Z]$/i.test(combined) && !isMaskedValue(combined)) {
            const spanEnd =
              part1End +
              gapMatch[0].length +
              digitsMatch[0].length +
              gap2Match[0].length +
              lastLetterMatch[0].length;
            return {
              kind: 'pan_id',
              masked: false,
              start: part1Start,
              end: spanEnd,
              excerpt: text.slice(part1Start, spanEnd),
            };
          }
        }
      }
    }
  }

  return null;
}
