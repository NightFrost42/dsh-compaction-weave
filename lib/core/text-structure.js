// Pure text boundaries for memory slices, source replay and continuation input.
// Preserve exact substrings and legacy quote offsets. Labels are opaque.
// No interpretation of instructions or authority belongs in the splitter.

const INVISIBLE_FORMAT = '\u200B\u200C\u200D\u2060\uFEFF';
const INVISIBLE_FORMAT_CHARS = /* @__PURE__ */ new RegExp('[' + INVISIBLE_FORMAT + ']+', 'g');
const LEADING_BLANK = /* @__PURE__ */ new RegExp('^[\\s' + INVISIBLE_FORMAT + ']+');

/** Keep indentation intact even when format characters alternate with spaces.
 * @param {string} text */
export function stripLeadingInvisibleFormatChars(text) {
  return text.replace(LEADING_BLANK, edge => edge.replace(INVISIBLE_FORMAT_CHARS, ''));
}

/** @param {string} text @param {boolean} [preserveJoiners] A wrapped Markdown value can end in a ligature. */
export function stripEdgeInvisibleFormatChars(text, preserveJoiners = false) {
  text = stripLeadingInvisibleFormatChars(text);
  let end = text.length;
  while (end > 0 && LEADING_BLANK.test(text[end - 1])) {
    if (preserveJoiners && /[\u200C\u200D]/.test(text[end - 1])) break;
    end--;
  }
  const tail = text.slice(end);
  if (tail.search(INVISIBLE_FORMAT_CHARS) < 0) return text;
  const body = text.slice(0, end);
  // An unclosed fence owns the rest of the document, including invisible literals at EOF.
  if (/`{3}|~{3}/.test(body)) {
    if (/(?:`{3}|~{3})$/.test(body) && /^[ \t]*[^ \t\r\n]/.test(tail)) return text;
    const isFenced = createFenceTracker();
    for (const line of text.split(/\r\n?|\n/)) isFenced(line);
    if (isFenced()) return text;
  }
  return body + tail.replace(INVISIBLE_FORMAT_CHARS, '');
}

/** @param {string} text */
export function isBlankIgnoringInvisibleFormatChars(text) {
  return text === '' || LEADING_BLANK.exec(text)?.[0].length === text.length;
}

/** Trim blank lines and at most three initial spaces. Keep indented code indented.
 * @param {string} text */
export function trimMarkdownEdges(text) {
  // trimEnd() also drops U+FEFF, which can manufacture a fence closer.
  let end = text.length;
  while (end && /[^\S\uFEFF]/.test(text[end - 1])) end--;
  return text.slice(0, end).replace(/^(?:[^\S\r\n\uFEFF]*\n)*[^\S\r\n\uFEFF\t]{0,3}(?![^\S\r\n\uFEFF])/, '');
}

/** For callers that already track fences and offsets in the original text.
 * @param {string} line */
export function normalizeHeadingBoundaryLine(line) {
  if (!line.includes('##') || line.search(INVISIBLE_FORMAT_CHARS) < 0) return line;
  const clean = line.replace(/^[\u200B\u200C\u200D\u2060\uFEFF]+(?= {0,3}##[ \t]+)/, '');
  if (!/^##[ \t]+/.test(clean)) return clean;
  let end = clean.length;
  while (end && (INVISIBLE_FORMAT.includes(clean[end - 1]) || /[ \t]/.test(clean[end - 1]))) end--;
  return clean.slice(end).search(INVISIBLE_FORMAT_CHARS) < 0 ? clean : clean.slice(0, end);
}

export function createFenceTracker() {
  let fence = '';
  /** @param {string} [line] */
  return (line) => {
    if (line === undefined) return !!fence;
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close?.[1].startsWith(fence)) fence = '';
      return true;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!open || (open[1][0] === '`' && line.slice(open[0].length).includes('`'))) return false;
    fence = open[1];
    return true;
  };
}

/** @param {string} line @param {number} startIdx @param {number} tickLen */
export function findExactBacktickRun(line, startIdx, tickLen) {
  let i = startIdx;
  while (i < line.length) {
    if (line[i] === '`') {
      let len = 1;
      while (line[i + len] === '`') len += 1;
      if (len === tickLen) return i;
      i += len;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** @param {string[]} lines @param {number} lineIdx @param {number} tickLen */
export function hasClosingBacktickInParagraph(lines, lineIdx, tickLen) {
  const isFenced = createFenceTracker();
  for (let j = lineIdx + 1; j < lines.length; j += 1) {
    const nextLine = lines[j];
    if (nextLine.trim() === '' || isFenced(nextLine)) return false;
    if (findExactBacktickRun(nextLine, 0, tickLen) !== -1) return true;
  }
  return false;
}

/** @param {string[]} lines @param {number} i @param {number} len */
export function endBacktickLength(lines, i, len) {
  const line = lines[i];
  const runs = /\\.|`+/g;
  if (len) {
    const end = findExactBacktickRun(line, 0, len);
    if (end === -1) return len;
    runs.lastIndex = end + len;
  }
  let run;
  while ((run = runs.exec(line))) {
    if (run[0][0] !== '`') continue;
    const size = run[0].length;
    const end = findExactBacktickRun(line, runs.lastIndex, size);
    if (end !== -1) runs.lastIndex = end + size;
    else if (hasClosingBacktickInParagraph(lines, i, size)) return size;
  }
  return 0;
}

/** Heading candidates retain their original offsets even when shortened.
 * @param {string} text */
export function* unfencedHeadingLines(text) {
  const lines = text.split(/\r\n?|\n/);
  const isFenced = createFenceTracker();
  let inlineBacktickLen = 0;
  let at = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const bodyAt = at + line.length;
    if (isFenced(line) || line.trim() === '') {
      inlineBacktickLen = 0;
    } else {
      if (line.includes('##')) {
        yield { line: inlineBacktickLen === 0 ? normalizeHeadingBoundaryLine(line) : line, at, bodyAt };
      }
      if (line.includes('`')) inlineBacktickLen = endBacktickLength(lines, i, inlineBacktickLen);
    }
    at = bodyAt + (text.startsWith('\r\n', bodyAt) ? 2 : 1);
  }
}

/** @param {string} text */
export function normalizeUnfencedHeadingBoundaryLines(text) {
  if (text.search(INVISIBLE_FORMAT_CHARS) < 0) return text;
  let out = '';
  let start = 0;
  for (const { line, at, bodyAt } of unfencedHeadingLines(text)) {
    if (line.length === bodyAt - at) continue;
    out += text.slice(start, at) + line;
    start = bodyAt;
  }
  return out + text.slice(start);
}

/** @param {string} text */
export function stripFencedCodeBlocks(text) {
  const isFenced = createFenceTracker();
  return String(text ?? '').split(/\r\n?|\n/).map(line => isFenced(line) ? '' : line).join('\n');
}

/** @param {string} text */
export function stripCodeAndCommentBlocks(text) {
  return stripFencedCodeBlocks(text)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^\s*\/\/[^\n]*$/gm, '');
}

const INLINE_ORDINAL_MASK_RE = /(^|[:：,，、(（]\s*)(\d{1,2}\.)(?=\s+\S)/g;

/** @param {string} raw */
function pickSafeSentinels(raw) {
  if (!raw.includes('\uE000') && !raw.includes('\uE001')) {
    return { openTok: '\uE000', closeTok: '\uE001' };
  }
  let n = 1;
  for (;;) {
    const mid = `\uE002${'\uE003'.repeat(n)}\uE002`;
    const openTok = `\uE000${mid}`;
    const closeTok = `\uE001${mid}`;
    if (!raw.includes(openTok) && !raw.includes(closeTok)) {
      return { openTok, closeTok };
    }
    n += 1;
  }
}

/** @param {number} code */
function isAsciiWordChar(code) {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 // _
  );
}

/** @param {number} code */
function isDottedRunChar(code) {
  return isAsciiWordChar(code) || code === 45 || code === 46; // - or .
}

/** @param {string} text @param {(literal:string)=>string} maskFn */
function maskDottedIdentifiers(text, maskFn) {
  let out = '';
  let lastFlush = 0;
  let i = 0;
  const len = text.length;
  while (i < len) {
    if (!isDottedRunChar(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let firstWord = -1;
    let lastWord = -1;
    while (i < len && isDottedRunChar(text.charCodeAt(i))) {
      if (isAsciiWordChar(text.charCodeAt(i))) {
        if (firstWord === -1) firstWord = i;
        lastWord = i;
      }
      i += 1;
    }
    if (firstWord !== -1 && lastWord > firstWord) {
      let hasDot = false;
      for (let k = firstWord + 1; k < lastWord; k += 1) {
        if (text.charCodeAt(k) === 46) {
          hasDot = true;
          break;
        }
      }
      if (hasDot) {
        if (firstWord > lastFlush) out += text.slice(lastFlush, firstWord);
        out += maskFn(text.slice(firstWord, lastWord + 1));
        lastFlush = lastWord + 1;
      }
    }
  }
  return lastFlush === 0 ? text : out + text.slice(lastFlush);
}

const SECTION_BRACKET_HEADING_RE = /^【([^【】\n]{1,80})】\s*$/;
const SECTION_MD_HEADING_RE = /^#{1,6}\s+([^\n]{1,80})\s*$/;
const SECTION_BOLD_HEADING_RE = /^\*\*([^\n*]{1,80})\*\*\s*$/;
const MAX_SECTION_LABEL_CHARS = 64;

/** @param {string} rawLine */
function extractSectionHeading(rawLine) {
  const trimmed = String(rawLine ?? '').trim();
  if (!trimmed || trimmed.length > 96) return null;
  const m =
    SECTION_BRACKET_HEADING_RE.exec(trimmed) ??
    SECTION_MD_HEADING_RE.exec(trimmed) ??
    SECTION_BOLD_HEADING_RE.exec(trimmed);
  if (!m) return null;
  const label = m[1].replace(/[:：]\s*$/, '').trim();
  if (!label) return null;
  const clipped = label.length > MAX_SECTION_LABEL_CHARS ? `${label.slice(0, MAX_SECTION_LABEL_CHARS)}…` : label;
  return clipped;
}

/**
 * Split text strictly on newlines and sentence-terminal punctuation (`. ! ? 。 ！ ？`),
 * tracking the active section heading for each emitted sentence.
 * NEVER splits on `;` or `；` so compound semicolon lists cannot fabricate positive sub-clauses.
 * @param {string} text @param {boolean} [includeTrailingQuotes]
 */
export function sourceEvidenceSentencesWithSections(text, includeTrailingQuotes = true) {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const { openTok, closeTok } = pickSafeSentinels(raw);
  const restoreRe = new RegExp(`${openTok}(\\d+)${closeTok}`, 'g');
  /** @type {string[]} */
  const literals = [];
  const literalMasked = raw.replace(/`+[^`\n]*`+|(?<![\w.])\.\.?(?=\/[\w.-])/g, (m) => {
    literals.push(m);
    return `${openTok}${literals.length - 1}${closeTok}`;
  });
  const masked = maskDottedIdentifiers(literalMasked, (m) => {
    literals.push(m);
    return `${openTok}${literals.length - 1}${closeTok}`;
  });
  const partRe = includeTrailingQuotes
    ? /[^.!?。！？]+[.!?。！？]*["”’'」』]*|["”’'」』]*[^.!?。！？]+$/g
    : /[^.!?。！？]+[.!?。！？]*|[^.!?。！？]+$/g;
  const out = [];
  let currentSection = null;
  for (const line of masked.split(/\r?\n/)) {
    const restoredLine = line.replace(restoreRe, (_, idx) => literals[Number(idx)] ?? '');
    const heading = extractSectionHeading(restoredLine);
    if (heading) {
      currentSection = heading;
      out.push({ text: restoredLine.trim(), section: null, isHeading: true });
      continue;
    }
    const clean = line.replace(/^\s*(?:\d+[.)](?=\s)|\(\d+\)\s+|[-*•+]\s+)/, '');
    if (!clean.trim()) continue;
    const ordMasked = clean.replace(INLINE_ORDINAL_MASK_RE, (_full, prefix, ord) => {
      literals.push(ord);
      return `${prefix}${openTok}${literals.length - 1}${closeTok}`;
    });
    const parts = ordMasked.match(partRe) ?? [ordMasked];
    for (const part of parts) {
      const restored = part.replace(restoreRe, (_, idx) => literals[Number(idx)] ?? '');
      if (restored.trim()) out.push({ text: restored, section: currentSection, isHeading: false });
    }
  }
  return out;
}

/**
 * Split text strictly on newlines and sentence-terminal punctuation (`. ! ? 。 ！ ？`).
 * NEVER splits on `;` or `；` so compound semicolon lists cannot fabricate positive sub-clauses.
 * @param {string} text @param {boolean} [includeTrailingQuotes]
 */
export function sourceEvidenceSentences(text, includeTrailingQuotes = true) {
  return sourceEvidenceSentencesWithSections(text, includeTrailingQuotes).map((item) => item.text);
}

/** @param {string} text */
export function sourceEvidenceSentencesLegacyQuoteSplit(text) {
  return sourceEvidenceSentences(text, false);
}

export const PINNED_SOURCE_RULES_BLOCK_RE = /<pinned-source-rules\b[^>]*>[\s\S]*?<\/pinned-source-rules>\s*/gi;

/** @param {unknown} text */
export function stripPinnedSourceRules(text) {
  if (typeof text !== 'string' || !/<pinned-source-rules\b/i.test(text)) return String(text ?? '');
  return text.replace(PINNED_SOURCE_RULES_BLOCK_RE, '').replace(/^\n+/, '');
}
