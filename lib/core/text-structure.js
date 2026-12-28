// Pure text boundaries for memory slices, source replay and continuation input.
// Preserve exact substrings and legacy quote offsets. Labels are opaque.
// No interpretation of instructions or authority belongs in the splitter.

/** @param {string} text */
export function stripFencedCodeBlocks(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  let fenceChar = '';
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.replace(/^[ ]{0,3}/, '');
    if (fenceChar) {
      let closeLen = 0;
      while (closeLen < trimmed.length && trimmed[closeLen] === fenceChar) closeLen += 1;
      if (closeLen >= fenceLen && /^[ \t]*$/.test(trimmed.slice(closeLen))) {
        fenceChar = '';
        fenceLen = 0;
      }
      out.push('');
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0];
      let openLen = 0;
      while (openLen < trimmed.length && trimmed[openLen] === ch) openLen += 1;
      if (ch === '~' || !trimmed.slice(openLen).includes('`')) {
        fenceChar = ch;
        fenceLen = openLen;
        out.push('');
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n');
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
