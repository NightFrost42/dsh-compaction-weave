// Select user quotes and replay explicit revisions in source order.
// Keep source slices and verified instruction boundaries intact across generations.
// The selector reads user events only. It never evaluates generated prose.
import { sourceEvidenceSentences, sourceEvidenceSentencesLegacyQuoteSplit, stripFencedCodeBlocks } from './text-structure.js';
import { approxTokens } from './meter.js';
import { isForeignFoldMessage, isHumanMessage } from './provenance.js';
import { createSnapshotReader, getMessageTextBlocks, getCheckpointMetadata } from './types.js';

/** @import { UniversalMessage, UniversalSnapshot, TextBlock } from './types.js' */
/**
 * @typedef {{seq:number,text?:string,blocks?:TextBlock[],sourceKind?:string,externalFold?:boolean,
 *   source?:{kind?:string,actor?:string},role?:string,content?:unknown,
 *   preserveVerbatim?:boolean,[verifiedReply]?:boolean}} MemoryMessage
 * @typedef {{block:number,start:number,end:number}} Slice
 * @typedef {{text:string,blockIndex:number,start:number,end:number,hash:string,keep:boolean,
 *   parentHash?:string,reference?:boolean,systemReminder?:boolean,referencePrefix?:boolean}} Part
 * @typedef {{seq:number,reason:string,by?:number,fragmentHash?:string,byFragmentHash?:string,
 *   text?:string,sourcePart?:Slice,sourceSha256?:string,bySha256?:string,[actorConsumed]?:boolean}} Decision
 * @typedef {{active:MemoryMessage[],retained?:MemoryMessage[],instructionSeqsByNode?:Map<number,number[]>,governing?:MemoryMessage[],decisions:Decision[]}} Selection
 * @typedef {{maxMessages?:number,maxBytes?:number,maxTokens?:number,maxSingleQuoteBytes?:number,
 *   maxSingleQuoteTokens?:number,approxTokens?:(text:string)=>number,archiveEnabled?:boolean}} QuoteOptions
 * @typedef {{seq?:number|null,sourceKind?:string,blockTypes?:Record<string,number>|null}} ErrorMeta
 * @typedef {{fragments?:string[],layout?:object}} MemoryRef
 * @typedef {{message:MemoryMessage}} PolicyRow
 * @typedef {{order:number,row:PolicyRow,part:Part,partKey:string,setting:{name:string,value:string}|null}} LiveEntry
 * @typedef {Map<number|string,Set<LiveEntry>>} Bucket
 * @typedef {(text:string)=>string[]} Split
 * @typedef {(message:MemoryMessage)=>boolean} Predicate
 * @typedef {{sha256:(text:string)=>string,
 *   copyInstructionBoundaries:(original:MemoryMessage,selected:MemoryMessage)=>MemoryMessage,
 *   instructionRanges:(m:MemoryMessage)=>{start:number,end:number,reference:boolean,systemReminder?:boolean,referencePrefix?:boolean}[][],
 *   instructionText:(m:MemoryMessage)=>string,canGrantHumanAuthorization?:Predicate,isReferencePrefixOnly:Predicate,isSystemReminderOnly:Predicate,
 *   projectInstructionBoundaries:(selected:MemoryMessage,original:MemoryMessage,layout:object)=>MemoryMessage,
 *   isReferenceContextKind:(kind?:string)=>boolean,getExtraReferenceContextKey:()=>string,
 *   getSourceLayout:(m:MemoryMessage)=>object|null,projectSourceLayout:(selected:MemoryMessage,original:MemoryMessage,layout:object)=>void,
 *   restoreSourceLayout:(m:MemoryMessage,layout:object)=>MemoryMessage|null,
 *   sourceLayout:(m:MemoryMessage,original:MemoryMessage)=>object,sourcePartCoordinates:(m:MemoryMessage,p:Part)=>Slice,
 *   traceStageSync:<T>(name:string,meta:object,run:()=>T,end:(result:T)=>object)=>T}} PolicyServices
 */

const verifiedReply = Symbol('verified-reply');
const actorConsumed = Symbol('actor-consumed');

/** @param {UniversalMessage} row @param {MemoryMessage} message @returns {MemoryMessage|null} */
export function selectRevisionSource(row, message) {
  const texts = row?.source?.verifiedReply;
  if (!texts) {
    if (!row) return message;
    const human = isHumanMessage(row);
    // Keep the veto when a user-shaped memory record loses its typed source.
    if (human && row.source.kind !== 'human') return message;
    return { ...message, ...(row.source.kind !== undefined && { sourceKind: row.source.kind }), [verifiedReply]: human };
  }
  if (!revisionActor(row)) return null;
  return { seq: row.seq, sourceKind: row.source.kind, blocks: texts.map(text => ({ type: 'text', text })),
    text: texts.join('\n'), [verifiedReply]: true };
}

/** @param {UniversalMessage} row */
function sourceContent(row) {
  if (row.rawMeta?.missingProjection) return undefined;
  if (row.rawMeta && Object.hasOwn(row.rawMeta, 'originalContent')) return row.rawMeta.originalContent;
  return row.blocks;
}

/** @param {UniversalSnapshot} snapshot */
function readSources(snapshot) {
  const read = createSnapshotReader(snapshot, 'checkpoint-source');
  return (/** @type {number} */ seq) => {
    const row = read(seq);
    return row?.rawMeta?.missingEvent ? null : row;
  };
}

/** @param {UniversalMessage} row */
function revisionActor(row) {
  if (row.source.verifiedReply === undefined) return isHumanMessage(row);
  if (!row.source.verifiedReply.length || row.source.actor !== 'human') return false;
  // A verified reply authenticates the free text only. Keep every other veto,
  // including conflicting flattened or projected source labels.
  return isHumanMessage(row.source.kind === 'user-question-reply'
    ? { ...row, source: { actor: row.source.actor } } : row);
}

/** @param {unknown} text */
const key = (text) => String(text ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');

const encoder = /* @__PURE__ */ new TextEncoder();
/** @param {string} text */
const byteLength = text => encoder.encode(text).length;

export const DEFAULT_MAX_SINGLE_QUOTE_BYTES = 2304;
export const DEFAULT_MAX_SINGLE_QUOTE_TOKENS = 384;

// Oversized lines stay in the paged source. Never truncate a condition mid-line.
/** @param {string} text */
export function residentInstructionText(text) {
  let inComment = false;
  return stripFencedCodeBlocks(text).split(/\r?\n/).filter(line => {
    // A comment can span lines. Dropping just its body would splice two
    // unrelated substrings into a line that never appeared in the source.
    let cursor = 0;
    const intersects = inComment || line.includes('<!--');
    while (cursor < line.length) {
      const marker = inComment ? '-->' : '<!--';
      const index = line.indexOf(marker, cursor);
      if (index < 0) break;
      cursor = index + marker.length;
      inComment = !inComment;
    }
    return !intersects;
  }).map(line => line.trim())
    .filter(line => line && !line.startsWith('//') && byteLength(line) <= DEFAULT_MAX_SINGLE_QUOTE_BYTES && approxTokens(line) <= DEFAULT_MAX_SINGLE_QUOTE_TOKENS)
    .join('\n');
}

/** @typedef {{index:number,seq:number,tok:number,bytes:number,isShort:boolean,hasDigit:boolean,
 *   item:MemoryMessage,preserveVerbatim:boolean}} QuoteEntry
 * @typedef {typeof DEFAULT_POLICY_BYTE_CAPS} Caps
 * @typedef {(map:Bucket,k:number|string,entry:LiveEntry)=>void} Toggle
 */

// Deterministic short vs medium-long quote boundary for 4-tier verbatim anchor packing:
// concise directives/constraints fit within <= 128 estimated tokens and <= 512 UTF-8 bytes;
// longer eligible messages (up to maxSingleQuoteTokens/Bytes) are classified as medium-long.
export const SHORT_QUOTE_MAX_TOKENS = 128;
export const SHORT_QUOTE_MAX_BYTES = 512;
const LOCKED_RECENT_SHORT_QUOTES = 2;

/** @param {MemoryMessage[]} active @param {QuoteOptions} [options] */
export function boundMemoryQuotes(active, options = {}) {
  /** @type {Decision[]} */
  const decisions = [];
  const list = Array.isArray(active) ? active : [];
  const maxMessages = options.maxMessages ?? 4;
  const maxTokens = options.maxTokens ?? 600;
  const maxBytes = options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : Infinity;
  const estimate = options.approxTokens ?? ((t) => byteLength(t));
  const byteLen = (/** @type {MemoryMessage} */ m) => byteLength(String(m?.text ?? ''));
  const singleLimit = options.maxSingleQuoteTokens !== undefined && Number.isFinite(options.maxSingleQuoteTokens) && options.maxSingleQuoteTokens > 0 ? options.maxSingleQuoteTokens : Infinity;
  const singleByteLimit = options.maxSingleQuoteBytes !== undefined && Number.isFinite(options.maxSingleQuoteBytes) && options.maxSingleQuoteBytes > 0 ? options.maxSingleQuoteBytes : Infinity;

  if (list.length === 0 || maxMessages <= 0 || maxTokens <= 0) {
    for (const item of list) decisions.push({ reason: 'oldest-quote-evicted', seq: item.seq });
    return { active, preserved: [], decisions };
  }

  /** @type {QuoteEntry[]} */
  const eligible = [];
  let eligibleTokens = 0;
  let eligibleBytes = 0;
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    const text = String(item?.text ?? '');
    const tok = Math.max(0, Number(estimate(text)) || 0);
    const bytes = byteLen(item);
    // Never accept an item that exceeds the total quote budget (even if preserveVerbatim === true),
    // preventing negative remaining budget or needless eviction of smaller valid quotes.
    const fitsTotal = tok <= maxTokens && bytes <= maxBytes;
    const fitsSingle = (tok <= singleLimit && bytes <= singleByteLimit) || item?.preserveVerbatim === true;
    if (!fitsTotal || !fitsSingle) continue;
    const isShort = tok <= SHORT_QUOTE_MAX_TOKENS && bytes <= SHORT_QUOTE_MAX_BYTES;
    const hasDigit = /\d/.test(text);
    const seq = Number.isFinite(item?.seq) ? item.seq : index;
    eligible.push({ item, index, seq, tok, bytes, isShort, hasDigit, preserveVerbatim: item?.preserveVerbatim === true });
    eligibleTokens += tok;
    eligibleBytes += bytes;
  }

  const picked = new Set();
  if (eligible.length <= maxMessages && eligibleTokens <= maxTokens && eligibleBytes <= maxBytes) {
    for (const entry of eligible) picked.add(entry.index);
  } else {
    const chrono = [...eligible].sort((a, b) => a.seq - b.seq || a.index - b.index);
    let usedTokens = 0;
    let usedBytes = 0;
    /** @param {QuoteEntry} entry */
    const tryPick = (entry) => {
      if (picked.has(entry.index)) return false;
      if (picked.size >= maxMessages) return false;
      if (usedTokens + entry.tok > maxTokens || usedBytes + entry.bytes > maxBytes) return false;
      picked.add(entry.index);
      usedTokens += entry.tok;
      usedBytes += entry.bytes;
      return true;
    };

    // 1. Honor explicit preserveVerbatim flags newest-first within total budget.
    for (let i = chrono.length - 1; i >= 0; i -= 1) {
      if (chrono[i].preserveVerbatim) tryPick(chrono[i]);
    }

    // 2. Lock the latest 2 valid short messages so immediate conversational context stays verbatim.
    let lockedShort = 0;
    for (let i = chrono.length - 1; i >= 0 && lockedShort < LOCKED_RECENT_SHORT_QUOTES; i -= 1) {
      const entry = chrono[i];
      if (!entry.isShort) continue;
      if (picked.has(entry.index) || tryPick(entry)) {
        lockedShort += 1;
      }
    }

    // 3. Greedily pack remaining quota across 4 structured tiers (newest seq first within each tier,
    //    skipping items that exceed remaining budget so later fitting items can still be kept):
    //    Tier 1: short + digit, Tier 2: short + no digit, Tier 3: medium-long + digit, Tier 4: medium-long + no digit.
    /** @type {((e:QuoteEntry)=>boolean)[]} */
    const tiers = [
      (e) => e.isShort && e.hasDigit,
      (e) => e.isShort && !e.hasDigit,
      (e) => !e.isShort && e.hasDigit,
      (e) => !e.isShort && !e.hasDigit,
    ];
    for (const matchesTier of tiers) {
      if (picked.size >= maxMessages) break;
      for (let i = chrono.length - 1; i >= 0 && picked.size < maxMessages; i -= 1) {
        const entry = chrono[i];
        if (!picked.has(entry.index) && matchesTier(entry)) {
          tryPick(entry);
        }
      }
    }
  }

  const keptEntries = eligible
    .filter((entry) => picked.has(entry.index))
    .sort((a, b) => a.seq - b.seq || a.index - b.index);
  const preserved = keptEntries.map((entry) => entry.item);
  for (let index = 0; index < list.length; index += 1) {
    if (!picked.has(index)) {
      decisions.push({ reason: 'oldest-quote-evicted', seq: list[index].seq });
    }
  }
  return { active, preserved, decisions };
}

/**
 * Bound channel-verified resident continuation requirements with the same
 * quota/tier packing rules as Section 4 verbatim anchors.
 * Oversized multi-line prompts remain intact in the lossless archive and source pages.
 * @param {MemoryMessage[]} residents
 * @param {QuoteOptions} [options]
 * @returns {{ preserved: MemoryMessage[], decisions: Decision[] }}
 */
export function boundContinuationRequirements(residents, options = {}) {
  const { preserved, decisions } = boundMemoryQuotes(residents, options);
  return { preserved, decisions };
}

/** @param {string} text @param {number} maxUnits */
function safeSliceUtf16Head(text, maxUnits) {
  if (maxUnits <= 0) return '';
  if (maxUnits >= text.length) return text;
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
  return text.slice(0, end);
}

/** @param {string} text @param {number} maxUnits */
function safeSliceUtf16Tail(text, maxUnits) {
  if (maxUnits <= 0) return '';
  if (maxUnits >= text.length) return text;
  let start = text.length - maxUnits;
  const code = text.charCodeAt(start);
  if (code >= 0xDC00 && code <= 0xDFFF) start += 1;
  return text.slice(start);
}

const EXCERPT_MIN_REM_TOKENS = 64;
const EXCERPT_MIN_REM_BYTES = 256;

/**
 * Build bounded head+tail excerpts strictly inside remaining Section 4 budget for
 * oversized valid user quotes excluded by single-quote token/byte caps.
 * Never evicts short verbatim quotes, and returns [] when `archiveEnabled === false`.
 */
/** @param {MemoryMessage[]} active @param {MemoryMessage[]} [preserved] @param {QuoteOptions} [options] */
export function buildOversizedQuoteExcerpts(active, preserved = [], options = {}) {
  if (options?.archiveEnabled === false) return [];
  if (!Array.isArray(active) || active.length === 0) return [];
  const maxMessages = options.maxMessages ?? 4;
  const maxTokens = options.maxTokens ?? 600;
  const maxBytes = options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : Infinity;
  const singleLimit = options.maxSingleQuoteTokens !== undefined && Number.isFinite(options.maxSingleQuoteTokens) && options.maxSingleQuoteTokens > 0 ? options.maxSingleQuoteTokens : Infinity;
  const singleByteLimit = options.maxSingleQuoteBytes !== undefined && Number.isFinite(options.maxSingleQuoteBytes) && options.maxSingleQuoteBytes > 0 ? options.maxSingleQuoteBytes : Infinity;
  if (!Number.isFinite(singleLimit) && !Number.isFinite(singleByteLimit)) return [];

  const estimate = options.approxTokens ?? ((t) => byteLength(t));
  const byteLen = (/** @type {string|undefined} */ str) => byteLength(String(str ?? ''));
  const keptList = Array.isArray(preserved) ? preserved : [];
  const preservedSeqs = new Set(keptList.map((m) => m?.seq));

  let remMessages = Math.max(0, maxMessages - keptList.length);
  const usedTokens = keptList.reduce((n, m) => n + estimate(String(m?.text ?? '')), 0);
  const usedBytes = keptList.reduce((n, m) => n + byteLen(m?.text), 0);
  let remTokens = Math.max(0, maxTokens - usedTokens);
  let remBytes = Number.isFinite(maxBytes) ? Math.max(0, maxBytes - usedBytes) : Infinity;
  if (remMessages <= 0 || remTokens < EXCERPT_MIN_REM_TOKENS || remBytes < EXCERPT_MIN_REM_BYTES) return [];

  const candidates = [];
  for (let i = active.length - 1; i >= 0; i -= 1) {
    const item = active[i];
    if (!item || preservedSeqs.has(item.seq)) continue;
    const text = String(item.text ?? '');
    if (!text.trim()) continue;
    const tok = estimate(text);
    const bytes = byteLen(text);
    if (tok <= singleLimit && bytes <= singleByteLimit) continue;
    if (item.preserveVerbatim === true && tok <= maxTokens && bytes <= maxBytes) continue;
    candidates.push(item);
  }
  if (candidates.length === 0) return [];

  const excerpts = [];
  for (const item of candidates) {
    if (remMessages <= 0 || remTokens < EXCERPT_MIN_REM_TOKENS || remBytes < EXCERPT_MIN_REM_BYTES) break;
    const capTokens = Math.min(singleLimit, remTokens);
    const capBytes = Math.min(singleByteLimit, remBytes);
    const text = String(item.text ?? '');
    const marker = `\n[... excerpt omitted; use history_read seq ${item.seq} ...]\n`;
    if (estimate(marker) >= capTokens || byteLen(marker) >= capBytes) continue;

    let lo = 1;
    let hi = Math.floor((text.length - 1) / 2);
    let best = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const head = safeSliceUtf16Head(text, mid);
      const tail = safeSliceUtf16Tail(text, mid);
      if (!head || !tail || head.length + tail.length >= text.length) {
        hi = mid - 1;
        continue;
      }
      const candidate = `${head}${marker}${tail}`;
      const tok = estimate(candidate);
      const bytes = byteLen(candidate);
      if (tok <= capTokens && bytes <= capBytes) {
        best = { text: candidate, tok, bytes };
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (!best) continue;
    excerpts.push({
      ...item,
      text: best.text,
      blocks: [{ type: 'text', text: best.text }],
      excerpted: true,
    });
    remMessages -= 1;
    remTokens -= best.tok;
    remBytes -= best.bytes;
  }

  return excerpts.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/** @param {string} text @param {{text:string}[]} [quotes] */
export function deduplicateNotes(text, quotes = []) {
  /** @param {string} line */
  const plain = (line) => line.trim() && !/^(?:\(none\)|（无）|none\.?|unknown\.?)$/i.test(line.trim()) && (/[。.!！?？]$/.test(line) && !/^\s|^#|^[-*+>]|^\d+[.)、]|[{}\[\]()`~:：=;<>|\\]/.test(line));
  const seen = new Set(quotes.flatMap((m) => m.text.split('\n')).filter(plain).map(key));
  const out = [];
  let fence = null;
  for (const line of String(text ?? '').split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) { if (!fence) fence = { c: marker[1][0], n: marker[1].length }; else if (marker[1][0] === fence.c && marker[1].length >= fence.n && /^\s*(?:`+|~+)\s*$/.test(line)) fence = null; out.push(line); continue; }
    if (!fence && plain(line) && seen.has(key(line))) continue;
    if (!fence && plain(line)) seen.add(key(line));
    out.push(line);
  }
  let lit = null;
  for (let i = 0; i < out.length; i += 1) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(out[i]);
    if (marker) { if (!lit) lit = { c: marker[1][0], n: marker[1].length }; else if (marker[1][0] === lit.c && marker[1].length >= lit.n && /^\s*(?:`+|~+)\s*$/.test(out[i])) lit = null; continue; }
    if (lit || !/^ {0,3}##[ \t]+/.test(out[i])) continue;
    let next = i + 1; while (next < out.length && !out[next].trim()) next += 1;
    if (next === out.length || /^ {0,3}##[ \t]+/.test(out[next])) out.splice(i + 1, 0, '(none)');
  }
  return out.join('\n');
}

const DEFAULT_POLICY_BYTE_CAPS = { current: 16384, governing: 4096, retained: 6144, retired: 4096 };

/** @param {number} omitted @param {number} style */
function formatPolicyOmittedNotice(omitted, style) {
  if (style === 0) return `... (${omitted} item(s) omitted from policy prompt; full source preserved in archive)`;
  if (style === 1) return `... (${omitted} omitted)`;
  return '...';
}

/** @param {string[]} lines @param {number} maxBytes */
export function capPolicyLines(lines, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || !lines.length) return lines;
  let totalBytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    totalBytes += byteLength(lines[i]) + (i > 0 ? 1 : 0);
  }
  if (totalBytes <= maxBytes) return lines;

  let best = null;
  for (const style of [0, 1, 2]) {
    const keptRev = [];
    let keptBytes = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const lineBytes = byteLength(lines[i]);
      const nextKeptBytes = keptBytes + lineBytes + (keptRev.length > 0 ? 1 : 0);
      const nextOmitted = lines.length - (keptRev.length + 1);
      const notice = nextOmitted > 0 ? formatPolicyOmittedNotice(nextOmitted, style) : '';
      const noticeReserve = nextOmitted > 0 ? 1 + byteLength(notice) : 0;
      if (nextKeptBytes + noticeReserve <= maxBytes) {
        keptRev.push(lines[i]);
        keptBytes = nextKeptBytes;
      }
    }
    const kept = keptRev.reverse();
    const omitted = lines.length - kept.length;
    if (omitted <= 0) return kept;
    const result = [...kept, formatPolicyOmittedNotice(omitted, style)];
    if (byteLength(result.join('\n')) <= maxBytes) {
      // Preserve the descriptive style 0 notice whenever at least one real entry survives;
      // only fall through to compact notices when style 0 would drop all real entries.
      if (style === 0 && kept.length > 0) {
        return result;
      }
      if (!best || kept.length > best.keptCount) {
        best = { keptCount: kept.length, result };
      }
    }
  }
  return best ? best.result : [];
}

// Bind stateless text, layout and evidence operations once. No provider or
// conversation handle is available to the policy.
/** @param {PolicyServices} services */
export function createMemoryPolicy(services) {
  const { sha256,
    copyInstructionBoundaries, instructionRanges, instructionText, isReferencePrefixOnly, isSystemReminderOnly, projectInstructionBoundaries,
    isReferenceContextKind, getExtraReferenceContextKey,
    getSourceLayout, projectSourceLayout, restoreSourceLayout, sourceLayout, sourcePartCoordinates,
    traceStageSync,
  } = services;

  const SHA256_RE = /^[a-f0-9]{64}$/;
  /** @param {unknown} content */
  function summarizeBlockTypes(content) {
    if (typeof content === 'string') return { text: 1 };
    if (!Array.isArray(content)) return null;
    const counts = /** @type {Record<string,number>} */ ({});
    for (const block of content) {
      const rawType = typeof block?.type === 'string' && /^[a-z0-9_-]{1,24}$/i.test(block.type.trim())
        ? block.type.trim().toLowerCase()
        : 'unknown';
      counts[rawType] = (counts[rawType] ?? 0) + 1;
    }
    return Object.keys(counts).length > 0 ? counts : { empty: 0 };
  }
  /** @param {ErrorMeta|null} meta */
  function sanitizeMemorySourceMeta(meta) {
    if (!meta || typeof meta !== 'object') return null;
    const out = /** @type {ErrorMeta} */ ({});
    if (meta.seq != null && Number.isSafeInteger(meta.seq) && meta.seq >= 0) out.seq = meta.seq;
    if (typeof meta.sourceKind === 'string' && /^[a-z0-9_.:-]{1,48}$/i.test(meta.sourceKind.trim())) {
      out.sourceKind = meta.sourceKind.trim();
    }
    if (meta.blockTypes && typeof meta.blockTypes === 'object' && !Array.isArray(meta.blockTypes)) {
      const cleaned = /** @type {Record<string,number>} */ ({});
      for (const [k, v] of Object.entries(meta.blockTypes).slice(0, 12)) {
        if (/^[a-z0-9_-]{1,24}$/i.test(k) && Number.isSafeInteger(v) && v >= 0) cleaned[k] = v;
      }
      if (Object.keys(cleaned).length > 0) out.blockTypes = cleaned;
    }
    return Object.keys(out).length > 0 ? out : null;
  }
  /** @param {string} message @param {string} reason @param {ErrorMeta|null} [meta] */
  const memorySourceError = (message, reason, meta = null) => {
    const safeMeta = sanitizeMemorySourceMeta(meta);
    return Object.assign(new Error(message), {
      code: 'MEMORY_SOURCE_UNAVAILABLE',
      memorySourceReason: reason,
      reason,
      ...(safeMeta ? { memorySourceMeta: safeMeta } : {}),
    });
  };
  /** @param {string} text @param {Part} [parent] */
  const fragmentHash = (text, parent) => parent && text === parent.text
    ? parent.hash
    : sha256(key(text));

  // Only a complete, unambiguous binding can retire an earlier setting.
  // Keep prose, questions, labels introducing sentences and code as verbatim input.
  /** @param {string} text */
  function parseSetting(text) {
    const token = text.trim().replace(/^(?:[-*+]|\d+[.)、])\s+/, '').replace(/[。.;；,，]$/, '');
    const flag = /^--(no-)?([a-zA-Z][\w-]*)(?:[= \t]([^\s,，;；?？=]+))?$/.exec(token);
    if (flag && !(flag[1] && flag[3])) {
      return { name: '--' + flag[2], value: flag[3] ?? String(!flag[1]) };
    }
    const indexed = /^([\w.-]+):\s+\x60([^\x60\n]+)\x60\s+([\w.+/-]+)$/.exec(token);
    if (indexed) return { name: indexed[1] + ':' + indexed[2], value: indexed[3] };
    const field = /^([\p{L}_][\p{L}\p{N}_.-]*(?:[ \t]+[\p{L}\p{N}_.-]+)*)[ \t]*[=:：][ \t]*("[^"\n]*"|'[^'\n]*'|[\p{L}\p{M}\p{N}_./+-]+)$/u.exec(token);
    if (!field || /^[a-z]:[/\\]/i.test(token)) return null;
    // A colon can introduce an entire sentence. Require a scalar token or
    // an explicitly quoted literal there. '=' is an unambiguous binding.
    if (!token.includes('=') && !/^(?:["']|[\p{Script=Latin}\p{M}\d_./+-]+$)/u.test(field[2])) return null;
    return { name: field[1], value: field[2] };
  }

  /** @param {Bucket} map @param {number|string} k @param {LiveEntry} entry */
  const addBucket = (map, k, entry) => { let s = map.get(k); if (!s) { s = new Set(); map.set(k, s); } s.add(entry); };
  /** @param {Bucket} map @param {number|string} k @param {LiveEntry} entry */
  const delBucket = (map, k, entry) => { const s = map.get(k); if (s) { s.delete(entry); if (!s.size) map.delete(k); } };
  /** @param {number} order @param {PolicyRow} row @param {Part} part @returns {LiveEntry} */
  function makeLiveEntry(order, row, part) {
    const partKey = key(part.text);
    return { order, row, part, partKey, setting: parseSetting(part.text) };
  }

  /** @param {MemoryMessage} message @param {Split} [splitSentences] */
  function fragments(message, splitSentences = sourceEvidenceSentences) {
    const blocks = message.blocks?.length ? message.blocks : [{ type: 'text', text: message.text ?? '' }];
    return blocks.flatMap((block, blockIndex) => {
      const text = String(block.text ?? '');
      if (/```|~~~/.test(text)) return [{ text, blockIndex, start: 0, end: text.length, hash: fragmentHash(text), keep: true }];
      let cursor = 0;
      return splitSentences(text).map((part) => {
        const start = text.indexOf(part, cursor);
        if (start < 0) throw new Error('Memory fragment must be an exact source substring.');
        cursor = start + part.length;
        return { text: part, blockIndex, start, end: cursor, hash: fragmentHash(part), keep: true };
      });
    });
  }

  // Keep offsets in the original block, including delimiters and whitespace.
  /** @param {string} text */
  function policyParts(text) {
    if (text.length > 2048 || /[\x60~]|[?？]$/.test(text.trim())) return [text];
    const parts = text.match(/[^；;，,]+[；;，,]?\s*/g);
    if (!parts || parts.length < 2 || parts.join('') !== text) return [text];
    let suffix = parts.length;
    while (suffix && parseSetting(parts[suffix - 1])) suffix--;
    if (!suffix) return parts;
    return suffix < parts.length ? [parts.slice(0, suffix).join(''), ...parts.slice(suffix)] : [text];
  }

  /** @param {MemoryMessage} message @param {Split} [splitSentences] */
  function policyFragments(message, splitSentences = sourceEvidenceSentences) {
    const ranges = instructionRanges(message);
    return fragments(message, splitSentences).flatMap((parent) =>
      ranges[parent.blockIndex].flatMap((range) => {
        const start = Math.max(parent.start, range.start), end = Math.min(parent.end, range.end);
        if (end <= start) return [];
        const source = parent.text.slice(start - parent.start, end - parent.start);
        if (range.reference) return [{ ...parent, text: source, start, end, hash: fragmentHash(source, parent), parentHash: parent.hash, reference: true, systemReminder: Boolean(range.systemReminder), referencePrefix: Boolean(range.referencePrefix) }];
        const chunks = parent.text !== source && !/```|~~~/.test(source) ? splitSentences(source) : [source];
        let cur = 0;
        return chunks.flatMap((chunk) => {
          const found = source.indexOf(chunk, cur);
          if (found < 0) return [];
          cur = found + chunk.length;
          let offset = start + found;
          return policyParts(chunk).map((text) => {
            const part = { ...parent, text, start: offset, end: offset + text.length, hash: fragmentHash(text, parent), parentHash: parent.hash, reference: false, systemReminder: false, referencePrefix: false };
            offset = part.end;
            return part;
          });
        });
      }),
    );
  }

  /** @param {MemoryMessage} message @param {Part[]} parts */
  function filteredMessage(message, parts) {
    if (parts.every((p) => p.keep)) return message;
    const sourceBlocks = message.blocks?.length ? message.blocks : [{ type: 'text', text: message.text ?? '' }];
    const layouts = /** @type {{parts:Slice[]}[]} */ ([]);
    /** @type {TextBlock[]} */
    const blocks = sourceBlocks.flatMap((block, index) => {
      let text = String(block.text ?? '');
      const deleted = parts.filter((p) => p.blockIndex === index && !p.keep), slices = [];
      let cursor = 0;
      for (const part of deleted) { if (part.start > cursor) slices.push({ block: index, start: cursor, end: part.start }); cursor = part.end; }
      if (cursor < text.length) slices.push({ block: index, start: cursor, end: text.length });
      for (const p of [...deleted].reverse()) text = text.slice(0, p.start) + text.slice(p.end);
      const blockParts = parts.filter((p) => p.blockIndex === index);
      if (!text.trim() || (deleted.length > 0 && blockParts.every((p) => !p.keep) && !/[\p{L}\p{N}]/u.test(text))) return [];
      layouts.push({ parts: slices });
      return [{ type: 'text', text }];
    });
    if (!blocks.length) return null;
    const selected = { ...message, blocks, text: blocks.map((b) => b.text).join('\n') };
    projectSourceLayout(selected, message, { blocks: layouts });
    return projectInstructionBoundaries(selected, message, { blocks: layouts });
  }

  /** @param {MemoryMessage[]} messages @param {UniversalSnapshot|null} [snapshot] @param {MemoryMessage|null} [delegatedTask] */
  function memorySourceRefs(messages, snapshot, delegatedTask = null) {
    const read = snapshot && readSources(snapshot);
    const sources = delegatedTask ? [...messages, delegatedTask] : messages;
    return sources.map((m) => {
      /** @type {MemoryRef & {seq:number,delegated?:boolean}} */
      const ref = { seq: m.seq, fragments: fragments(m).map((p) => p.hash) };
      if (m === delegatedTask) ref.delegated = true;
      if (!read) return ref;
      const row = read(m.seq);
      if (!row) throw memorySourceError('Cannot resolve checkpoint memory source.', 'missing_event', { seq: m?.seq });
      if (row.role !== 'user') {
        throw memorySourceError('Cannot resolve checkpoint memory source.', 'non_user_source', {
          seq: row?.seq ?? m?.seq,
          sourceKind: row?.source.kind,
        });
      }
      const msg = { content: sourceContent(row) };
      const blocks = Array.isArray(msg?.content) ? msg.content.filter((b) => b?.type === 'text') : typeof msg?.content === 'string' ? [{ type: 'text', text: msg.content }] : [];
      if (!blocks.length) {
        throw memorySourceError('Cannot resolve checkpoint memory source.', 'missing_text', {
          seq: row?.seq ?? m?.seq,
          sourceKind: row?.source.kind,
          blockTypes: summarizeBlockTypes(msg?.content),
        });
      }
      const original = selectRevisionSource(row, { seq: m.seq, blocks });
      if (!original) throw memorySourceError('Invalid question reply.', 'non_user_source', { seq: m.seq });
      return { ...ref, layout: sourceLayout(m, original) };
    });
  }

  /** @param {MemoryMessage} message @param {MemoryRef} ref */
  function restoreMemorySource(message, ref) {
    if (ref.layout) { const restored = restoreSourceLayout(message, ref.layout); return restored && projectInstructionBoundaries(restored, message, getSourceLayout(restored) ?? ref.layout); }
    if (!Array.isArray(ref.fragments) || ref.fragments.some((h) => typeof h !== 'string' || !SHA256_RE.test(h))) throw new Error('Invalid memory source fragment references.');
    const counts = new Map();
    for (const h of ref.fragments) counts.set(h, (counts.get(h) ?? 0) + 1);
    const ranges = instructionRanges(message);
    /** @param {Part[]} parts */
    const tryMatch = (parts) => {
      for (const [h, cnt] of counts) {
        const matching = parts.filter((p) => p.hash === h);
        if (matching.length === 0) return { ok: false, reason: 'fragment_mismatch' };
        const scopes = new Set(matching.map((part) => JSON.stringify(ranges[part.blockIndex].flatMap((r) => {
          const start = Math.max(part.start, r.start), end = Math.min(part.end, r.end), t = part.text.slice(start - part.start, end - part.start);
          return end > start && t.trim() ? [[r.reference, key(t)]] : [];
        }))));
        if (matching.length < cnt || (matching.length > cnt && scopes.size > 1)) return { ok: false, reason: 'legacy_occurrence_ambiguous' };
      }
      const rem = new Map(counts);
      for (const part of [...parts].reverse()) { const c = rem.get(part.hash) ?? 0; part.keep = c > 0; if (c) rem.set(part.hash, c - 1); }
      return { ok: true, restored: filteredMessage(message, parts) };
    };
    const restoreMeta = {
      seq: message?.seq,
      sourceKind: message?.sourceKind ?? message?.source?.kind,
      blockTypes: summarizeBlockTypes(message?.content ?? message?.blocks),
    };
    for (const cand of [tryMatch(fragments(message)), tryMatch(fragments(message, sourceEvidenceSentencesLegacyQuoteSplit))]) {
      if (cand.ok) return cand.restored;
      if (cand.reason === 'legacy_occurrence_ambiguous') throw memorySourceError('Legacy memory source occurrence is ambiguous.', 'legacy_occurrence_ambiguous', restoreMeta);
    }
    throw memorySourceError('Compaction source fragment identity failed verification.', 'fragment_mismatch', restoreMeta);
  }

  /** @param {MemoryMessage} message */
  const sourceHash = (message) => sha256(JSON.stringify(message.blocks?.map((b) => b.text)));

  /** @param {UniversalMessage|null} row @param {boolean} [actor] @param {string} [missingMsg] @param {{allowEmptyText?:boolean,seqHint?:number|null}} [options] */
  function extractTextBlocks(
    row,
    actor = false,
    missingMsg = 'Retirement source is not an original user message.',
    { allowEmptyText = false, seqHint = null } = {},
  ) {
    if (!row) throw memorySourceError('Retirement source event is missing.', 'missing_event', { seq: seqHint });
    const kind = row.source.kind;
    if (row.role !== 'user' || row.kind === 'checkpoint' || isForeignFoldMessage(row) || (actor && !revisionActor(row))) {
      throw memorySourceError(missingMsg, 'non_user_source', {
        seq: row?.seq ?? seqHint,
        sourceKind: kind,
      });
    }
    const content = sourceContent(row);
    const blocks = typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : Array.isArray(content) && !content.some((b) => !b || typeof b !== 'object' || typeof b.type !== 'string' || !b.type)
        ? content.filter((b) => b.type === 'text')
        : null;
    if (!blocks || blocks.some((b) => typeof b.text !== 'string')) {
      throw memorySourceError('Retirement source text is unavailable.', 'missing_text', {
        seq: row?.seq ?? seqHint,
        sourceKind: kind,
        blockTypes: summarizeBlockTypes(content),
      });
    }
    if (blocks.length === 0) {
      if (allowEmptyText && Array.isArray(content)) return { kind, msg: null };
      throw memorySourceError('Retirement source text is unavailable.', 'missing_text', {
        seq: row?.seq ?? seqHint,
        sourceKind: kind,
        blockTypes: summarizeBlockTypes(content),
      });
    }
    const raw = { seq: row.seq, ...(kind === undefined ? {} : { sourceKind: kind }), blocks, text: blocks.map(b => b.text).join('\n') };
    const msg = selectRevisionSource(row, raw);
    if (!msg && !allowEmptyText) throw memorySourceError(missingMsg, 'non_user_source', { seq: row.seq });
    return { kind, msg };
  }

  /** @param {ReturnType<typeof readSources>} read @param {number} seq @param {boolean} [actor] */
  function decisionSource(read, seq, actor = false) {
    const row = read(seq);
    if (isReferenceContextKind(row?.source.kind)) {
      throw memorySourceError('Retirement source is not an original user message.', 'non_user_source', {
        seq: row?.seq ?? seq,
        sourceKind: row?.source.kind,
      });
    }
    return /** @type {MemoryMessage} */ (extractTextBlocks(row, actor, undefined, { seqHint: seq }).msg);
  }

  /** @param {ReturnType<typeof readSources>} read @param {number} seq */
  function inspectRetiredSource(read, seq) {
    const { kind, msg } = /** @type {{kind?:string,msg:MemoryMessage}} */ (extractTextBlocks(read(seq), false, undefined, { seqHint: seq }));
    const migratedRefChannel = isReferenceContextKind(kind);
    return { msg, hash: sourceHash(msg), migratedRefChannel, migratedRefPrefix: !migratedRefChannel && (isReferencePrefixOnly(msg) || isSystemReminderOnly(msg)) };
  }

  /** @param {MemoryMessage} msg @param {Decision} decision @param {{requireNonReference?:boolean}} [options] */
  function hasVerifiedSourcePartSlice(msg, decision, { requireNonReference = false } = {}) {
    const sp = decision?.sourcePart;
    if (!sp || !Number.isSafeInteger(sp.block) || !Number.isSafeInteger(sp.start) || !Number.isSafeInteger(sp.end)) return false;
    const blockText = msg?.blocks?.[sp.block]?.text;
    if (typeof blockText !== 'string' || sp.block < 0 || sp.start < 0 || sp.end <= sp.start || sp.end > blockText.length) return false;
    const slice = blockText.slice(sp.start, sp.end);
    if (!slice.trim() || fragmentHash(slice) !== decision.fragmentHash) return false;
    return !requireNonReference || (instructionRanges(msg)?.[sp.block] ?? []).some((r) => !r.reference && r.start <= sp.start && r.end >= sp.end);
  }

  /** @param {Decision[]} decisions @param {UniversalSnapshot} snapshot */
  function memoryDecisionsForSource(decisions, snapshot) {
    const read = readSources(snapshot);
    return (decisions ?? []).map(({ text, ...decision }) =>
      ['cancelled', 'superseded'].includes(decision.reason)
        ? { ...decision, sourceSha256: sourceHash(decisionSource(read, decision.seq)), bySha256: sourceHash(decisionSource(read, /** @type {number} */ (decision.by), true)) }
        : decision,
    );
  }

  const replayCache = new WeakMap();
  const LEGACY_QUOTE_END_RE = /[.!?。！？；;][」』”’"']/;

  /** @param {ReturnType<typeof readSources>} read @param {number} maxBy @param {()=>void} onScan */
  function buildReplayTimeline(read, maxBy, onScan) {
    const messages = [], seqTextHash = new Map();
    for (let seq = 0; seq <= maxBy; seq += 1) {
      onScan?.();
      const row = read(seq), kind = row?.source.kind;
      if (row?.role !== 'user' || row.kind === 'checkpoint' || isReferenceContextKind(kind) || isForeignFoldMessage(row)) continue;
      const { msg } = extractTextBlocks(
        row,
        false,
        'Retired instruction evidence is unavailable; original context retained.',
        { allowEmptyText: true },
      );
      if (!msg) continue;
      seqTextHash.set(seq, sourceHash(msg));
      messages.push(msg);
    }
    return { sortedMessages: messages.sort((a, b) => a.seq - b.seq), seqTextHash };
  }

  /** @param {MemoryMessage[]} sortedMessages @param {Split} [splitSentences] */
  function buildReplayByMap(sortedMessages, splitSentences = sourceEvidenceSentences) {
    const byMap = new Map();
    for (const message of sortedMessages) {
      const hashes = new Set();
      for (const part of policyFragments(message, splitSentences)) {
        if (part.reference) continue;
        hashes.add(part.hash);
        // Older layouts could split mixed fields at punctuation. Verify the
        // recorded actor bytes without interpreting any of the clauses.
        if (part.text.length <= 2048 && /[，,；;]/.test(part.text)) {
          for (const clause of part.text.match(/[^，,；;]+[，,；;]?\s*/g) ?? []) hashes.add(fragmentHash(clause));
        }
      }
      byMap.set(message.seq, hashes);
    }
    return byMap;
  }

  // A marker can travel separately from the retirement, but its actor must
  // predate the checkpoint carrying the marker.
  /** @param {{checkpointSeq:number,decisions:Decision[]}[]} entries @param {Decision[]} allCancellations */
  function validateCancellationMarkers(entries, allCancellations) {
    /** @type {Set<Decision>} */
    const matched = new Set();
    for (const entry of entries) {
      if (!Array.isArray(entry?.decisions)) continue;
      for (const marker of entry.decisions) {
        if (marker?.reason !== 'cancellation-applied') continue;
        const matches = allCancellations.filter(d => d.by === marker.seq && d.byFragmentHash === marker.fragmentHash);
        if (!Number.isSafeInteger(marker.seq) || marker.seq < 0 || !(marker.seq < entry.checkpointSeq) ||
            typeof marker.fragmentHash !== 'string' || !SHA256_RE.test(marker.fragmentHash) || !matches.length) {
          throw memorySourceError('Cancellation marker does not match its actor.', 'decision_replay_mismatch', { seq: marker.seq });
        }
        for (const decision of matches) matched.add(decision);
      }
    }
    return matched;
  }

  /** @param {MemoryMessage} source @param {MemoryMessage} actor @param {Decision} target */
  function assertCancellationReason(source, actor, target) {
    const { decisions } = selectMemoryMessages([source, actor], { maxMessages: Infinity, maxTokens: Infinity });
    const sp = target.sourcePart;
    /** @param {Decision} d */
    const conflicts = (d) => {
      if (d.reason !== 'superseded' || d.seq !== source.seq || d.by !== actor.seq) return false;
      const samePart = sp && d.sourcePart
        ? d.sourcePart.block === sp.block && d.sourcePart.start < sp.end && sp.start < d.sourcePart.end
        : Boolean(d.fragmentHash && d.fragmentHash === target.fragmentHash);
      const sameActor = Boolean(d.byFragmentHash && d.byFragmentHash === target.byFragmentHash);
      return samePart || sameActor;
    };
    if (decisions.some(conflicts)) {
      throw memorySourceError('Retired instruction reason conflicts with structured setting revision.',
        'decision_replay_mismatch', { seq: source.seq });
    }
  }

  /** @param {{checkpointSeq:number,decisions:Decision[]}[]} checkpointEntries @param {UniversalSnapshot} snapshot @param {object} [revision] */
  function restoreRetiredDecisionsBatch(checkpointEntries, snapshot, revision = snapshot) {
    const entries = Array.isArray(checkpointEntries) ? checkpointEntries : [];
    /** @type {{decision:Decision & {by:number},checkpointSeq:number}[]} */
    const items = [];
    let maxBy = 0;
    for (const entry of entries) for (const d of Array.isArray(entry?.decisions) ? entry.decisions : []) {
      if (d && ['cancelled', 'superseded'].includes(d.reason)) { items.push({ decision: /** @type {Decision & {by:number}} */ (d), checkpointSeq: entry?.checkpointSeq }); if (d.by !== undefined && Number.isSafeInteger(d.by) && d.by > maxBy) maxBy = d.by; }
    }
    const allCancellations = items.map(item => item.decision).filter(d => d.reason === 'cancelled');
    const matched = validateCancellationMarkers(entries, allCancellations);
    if (!items.length) return [];
    const read = readSources(snapshot);
    let hitCache = false, scanned = 0;
    return traceStageSync('restoreRetiredDecisions', { checkpoints: entries.length, decisions: items.length, maxBy }, () => {
      for (const { decision: d, checkpointSeq } of items) {
        if (!Number.isSafeInteger(d.seq) || d.seq < 0 || !Number.isSafeInteger(d.by) || d.seq > d.by || !(d.by < checkpointSeq)) {
          throw memorySourceError('Retired instruction evidence is unavailable; original context retained.', 'decision_replay_mismatch', { seq: d?.seq });
        }
      }
      const seqCache = new Map(), actorCache = new Map();
      const activePairs = items.map(({ decision: d }) => {
        if (!seqCache.has(d.seq)) seqCache.set(d.seq, inspectRetiredSource(read, d.seq));
        if (!actorCache.has(d.by)) { const msg = decisionSource(read, d.by, true); actorCache.set(d.by, { msg, hash: sourceHash(msg) }); }
        const sInfo = seqCache.get(d.seq), aInfo = actorCache.get(d.by);
        if ((d.sourceSha256 && sInfo.hash !== d.sourceSha256) || (d.bySha256 && aInfo.hash !== d.bySha256)) {
          const badSource = Boolean(d.sourceSha256 && sInfo.hash !== d.sourceSha256);
          const badInfo = badSource ? sInfo : aInfo;
          throw memorySourceError('Retired instruction evidence is unavailable; original context retained.', 'sha_mismatch', {
            seq: badSource ? d.seq : d.by,
            sourceKind: badInfo?.msg?.sourceKind,
            blockTypes: summarizeBlockTypes(badInfo?.msg?.blocks),
          });
        }
        const hasBothShas = SHA256_RE.test(d.sourceSha256 ?? '') && SHA256_RE.test(d.bySha256 ?? '');
        let skipObsolete = false;
        if (sInfo.migratedRefChannel) {
          if (hasBothShas && hasVerifiedSourcePartSlice(sInfo.msg, d)) skipObsolete = true;
          else throw memorySourceError('Retirement source is not an original user message.', 'non_user_source', {
            seq: d.seq,
            sourceKind: sInfo.msg?.sourceKind,
            blockTypes: summarizeBlockTypes(sInfo.msg?.blocks),
          });
        }
        else if (sInfo.migratedRefPrefix && hasBothShas && hasVerifiedSourcePartSlice(sInfo.msg, d)) skipObsolete = true;
        return { decision: d, seqInfo: sInfo, byMsg: aInfo.msg, sHash: sInfo.hash, aHash: aInfo.hash, hasBothShas, skipObsolete };
      }).filter((p) => !p.skipObsolete);
      if (!activePairs.length) return [];

      const policyKey = getExtraReferenceContextKey();
      let policyMap = replayCache.get(revision);
      let cached = policyMap?.get(policyKey);
      /** @type {Map<number,Set<string>>} */
      let byMap = new Map();
      /** @type {MemoryMessage[]|null} */
      let sortedTimeline = null;
      if (cached && cached.lastSeq >= maxBy && (revision !== snapshot || cached.version === snapshot.snapshotVersion)) {
        if (activePairs.every(({ decision: d, sHash, aHash }) => cached.seqTextHash.get(d.seq) === sHash && cached.seqTextHash.get(d.by) === aHash)) {
          hitCache = true; byMap = cached.byMap;
          policyMap.delete(policyKey); policyMap.set(policyKey, cached);
        } else { policyMap.delete(policyKey); cached = undefined; }
      }
      if (!hitCache) {
        const tl = buildReplayTimeline(read, maxBy, () => scanned++);
        sortedTimeline = tl.sortedMessages; byMap = buildReplayByMap(sortedTimeline, sourceEvidenceSentences);
        if (!policyMap) { policyMap = new Map(); replayCache.set(revision, policyMap); }
        else if (policyMap.has(policyKey)) policyMap.delete(policyKey);
        else if (policyMap.size >= 4) policyMap.delete(policyMap.keys().next().value);
        cached = { version: snapshot.snapshotVersion, lastSeq: maxBy, byMap, byMapLegacy: null, legacyLastSeq: null, seqTextHash: tl.seqTextHash };
        policyMap.set(policyKey, cached);
      }
      const getLegacyByMap = () => {
        if (cached?.byMapLegacy && cached.legacyLastSeq !== null && cached.legacyLastSeq >= maxBy) return cached.byMapLegacy;
        if (!sortedTimeline) sortedTimeline = buildReplayTimeline(read, maxBy, () => scanned++).sortedMessages;
        const leg = buildReplayByMap(sortedTimeline, sourceEvidenceSentencesLegacyQuoteSplit);
        if (cached) { cached.byMapLegacy = leg; cached.legacyLastSeq = maxBy; }
        return leg;
      };
      /** @type {Decision[]} */
      const restored = [];
      const seenKeys = new Set();
      /** @param {Decision} item */
      const pushRestored = (item) => { const k = JSON.stringify([item.reason, item.seq, item.by, item.fragmentHash, item.byFragmentHash, item.sourcePart]); if (!seenKeys.has(k)) { seenKeys.add(k); restored.push(item); } };
      for (const { decision: d, seqInfo, byMsg, hasBothShas } of activePairs) {
        const sp = d.sourcePart;
        const verifiedSlice = hasBothShas && sp && hasVerifiedSourcePartSlice(seqInfo.msg, d, { requireNonReference: true });
        const actorHash = d.byFragmentHash;
        const verifiedActor = actorHash && SHA256_RE.test(actorHash) &&
          (byMap.get(d.by)?.has(actorHash) ||
            (LEGACY_QUOTE_END_RE.test(byMsg.text) && getLegacyByMap().get(d.by)?.has(actorHash)));
        if (verifiedSlice && verifiedActor) {
          if (d.reason === 'cancelled') assertCancellationReason(seqInfo.msg, byMsg, d);
          // Preserve exactly the authenticated occurrence, including historical
          // punctuation. Never expand a retirement to a larger current clause.
          const item = { ...d, text: seqInfo.msg.blocks[sp.block].text.slice(sp.start, sp.end) };
          if (matched.has(d)) Object.defineProperty(item, actorConsumed, { value: true });
          pushRestored(item);
          continue;
        }
        const subReason = sp && !hasVerifiedSourcePartSlice(seqInfo.msg, d) ? 'source_part_mismatch' : 'decision_replay_mismatch';
        throw memorySourceError('Retired instruction evidence is unavailable; original context retained.', subReason, {
          seq: d.seq,
          sourceKind: seqInfo.msg?.sourceKind,
          blockTypes: summarizeBlockTypes(seqInfo.msg?.blocks),
        });
      }
      return restored;
    }, (r) => ({ hitCache, scanned, restored: r.length }));
  }

  /** @param {Decision[]} decisions @param {UniversalSnapshot} snapshot @param {number} checkpointSeq */
  const restoreRetiredDecisions = (decisions, snapshot, checkpointSeq) => restoreRetiredDecisionsBatch([{ checkpointSeq, decisions }], snapshot);

  /** @param {MemoryMessage[]} messages @param {Decision[]} decisions */
  function removeConsumedCancellations(messages, decisions) {
    // A historical retirement survives even after its actor marker leaves the surface.
    /** @type {Map<number,Set<string>>} */
    const bySeq = new Map();
    for (const d of decisions) {
      if (!d[actorConsumed] || d.reason !== 'cancelled' || d.by === undefined || !d.byFragmentHash) continue;
      const hashes = bySeq.get(d.by) ?? new Set();
      hashes.add(d.byFragmentHash);
      bySeq.set(d.by, hashes);
    }
    if (!bySeq.size) return [...messages];
    return messages.flatMap((message) => {
      const consumed = bySeq.get(message.seq);
      if (!consumed) return [message];
      const parts = policyFragments(message);
      for (const part of parts) {
        if (!part.reference && (consumed.has(part.hash) || (part.parentHash && consumed.has(part.parentHash)))) part.keep = false;
      }
      const retained = filteredMessage(message, parts);
      return retained ? [retained] : [];
    });
  }

  // Legacy text records may carry their provenance on the original envelope.
  // Only untyped records use this fallback. Typed rows have already been classified.
  /** @param {MemoryMessage} message */
  function mayReviseLegacyMessage(message) {
    const kind = message.source?.kind ?? message.sourceKind;
    return message.source?.actor === undefined && (!message.role || message.role === 'user') &&
      (kind === undefined || kind === 'user') && !message.externalFold &&
      (services.canGrantHumanAuthorization?.(message) ?? true) && !isSystemReminderOnly(message) && !isReferencePrefixOnly(message);
  }

  /** @param {MemoryMessage[]} messages @param {QuoteOptions} options @param {Split} [splitSentences] */
  function selectMemoryMessagesWithParser(messages, options, splitSentences = sourceEvidenceSentences) {
    const sorted = [...messages].sort((a, b) => a.seq - b.seq).map((m) => copyInstructionBoundaries(m, { ...m }));
    const rows = sorted
      .filter((m) => !isReferenceContextKind(m.sourceKind) && !m.externalFold && !isReferencePrefixOnly(m))
      .map(message => ({ message, parts: policyFragments(message, splitSentences) }));

    /** @type {Decision[]} */
    const decisions = [];
    const byKey = new Map(), byOverrideKey = new Map();
    /** @param {LiveEntry} e @param {Toggle} fn */
    const toggleEntry = (e, fn) => {
      fn(byKey, e.partKey, e);
      if (e.setting) fn(byOverrideKey, e.setting.name, e);
    };
    let nextOrder = 0;

    for (const row of rows) {
      const mayRevise = row.message[verifiedReply] ?? mayReviseLegacyMessage(row.message);
      for (const part of row.parts) {
        if (part.systemReminder || part.referencePrefix) { part.keep = false; decisions.push({ reason: part.systemReminder ? 'system-reminder' : 'reference-prefix', seq: row.message.seq, fragmentHash: part.hash }); continue; }
        if (part.reference) continue;

        const entry = makeLiveEntry(nextOrder++, row, part);
        const candidates = /** @type {Set<LiveEntry>} */ (new Set());
        /** @param {Set<LiveEntry>|undefined} set */
        const addAll = (set) => { if (set) for (const item of set) candidates.add(item); };
        addAll(byKey.get(entry.partKey));
        if (mayRevise && entry.setting) addAll(byOverrideKey.get(entry.setting.name));

        const ordered = candidates.size > 1 ? [...candidates].sort((a, b) => a.order - b.order) : candidates;
        for (const old of ordered) {
          if (!old.part.keep) continue;
          if (old.partKey === entry.partKey) {
            if (!mayRevise && (old.row.message.sourceKind === undefined || old.row.message.sourceKind === 'user')) { part.keep = false; decisions.push({ reason: 'duplicate', seq: row.message.seq, by: old.row.message.seq }); }
            else { old.part.keep = false; toggleEntry(old, delBucket); decisions.push({ reason: 'duplicate', seq: old.row.message.seq, by: row.message.seq }); }
          } else if (mayRevise && old.setting && old.setting.name === entry.setting?.name && old.setting.value !== entry.setting.value) {
            old.part.keep = false; toggleEntry(old, delBucket);
            decisions.push({ reason: 'superseded', seq: old.row.message.seq, by: row.message.seq, fragmentHash: old.part.hash, sourcePart: sourcePartCoordinates(old.row.message, old.part), byFragmentHash: part.hash, text: old.part.text });
          }
        }
        if (part.keep) toggleEntry(entry, addBucket);
      }
    }

    const active = rows.flatMap((r) => { const m = filteredMessage(r.message, r.parts); return m ? [m] : []; });
    const bounded = boundMemoryQuotes(active, options);
    const excerpts = buildOversizedQuoteExcerpts(active, bounded.preserved, options);
    return { ...bounded, excerpts, decisions: [...decisions, ...bounded.decisions] };
  }

  /** @param {UniversalMessage} row */
  function instructionFromRow(row) {
    if (row.role !== 'user' || row.kind !== 'message' || isForeignFoldMessage(row) ||
        row.rawMeta?.missingProjection || row.rawMeta?.missingEvent) return null;
    const blocks = getMessageTextBlocks(row);
    if (!blocks.length) return null;
    return selectRevisionSource(row, { seq: row.seq,
      ...(row.source.kind !== undefined && { sourceKind: row.source.kind }),
      blocks, text: blocks.map(b => b.text).join('\n') });
  }

  /** @param {(MemoryMessage|UniversalMessage)[]|UniversalSnapshot} input @param {QuoteOptions} [options] */
  function selectMemoryMessages(input, options = {}) {
    if (Array.isArray(input)) {
      const messages = input.flatMap(item => {
        if (!('kind' in item && 'role' in item)) return [item];
        const message = instructionFromRow(item);
        return message ? [message] : [];
      });
      return selectMemoryMessagesWithParser(messages, options);
    }
    const read = readSources(input);
    /** @type {MemoryMessage[]} */
    const messages = [];
    /** @type {{checkpointSeq:number,decisions:Decision[]}[]} */
    const checkpoints = [];
    const instructionSeqsByNode = new Map();
    for (const row of input.visible) {
      if (isForeignFoldMessage(row)) continue;
      if (row.kind !== 'checkpoint') {
        const message = instructionFromRow(row);
        if (message) messages.push(message);
        continue;
      }
      const meta = getCheckpointMetadata(row);
      const decisions = Array.isArray(meta.memoryDecisions) ? meta.memoryDecisions : [];
      checkpoints.push({ checkpointSeq: row.seq, decisions });
      const structured = Array.isArray(meta.memorySources);
      const preserved = Array.isArray(meta.preserved) ? meta.preserved : [];
      const identities = new Set(preserved.map(item => item?.seq));
      const extra = Array.isArray(meta.memoryRequirements) && Array.isArray(meta.preserved)
        ? meta.memoryRequirements.filter(item => !identities.has(item?.seq)) : [];
      const refs = Array.isArray(meta.memorySources) ? meta.memorySources : [...preserved, ...extra];
      const carried = [];
      for (const ref of refs) {
        if (ref?.delegated) continue;
        const original = Number.isSafeInteger(ref?.seq) && ref.seq >= 0 && ref.seq < row.seq ? read(ref.seq) : null;
        if (original && (isForeignFoldMessage(original) || isReferenceContextKind(original.source.kind))) continue;
        const message = original && instructionFromRow(original);
        if (!message) throw Object.assign(new Error('Cannot resolve checkpoint memory source.'),
          { code: 'CHECKPOINT_PRESERVED_UNREADABLE' });
        // Legacy preserved excerpts have no layout. Locate them in the original
        // before using them, so a checkpoint cannot supply invented instructions.
        let verified = ref;
        if (!structured) {
          const blocks = Array.isArray(ref.blocks) ? ref.blocks :
            typeof ref.text === 'string' ? [{ type: 'text', text: ref.text }] : [];
          if (!blocks.length || !blocks.every((/** @type {TextBlock} */ b) => b?.type === 'text' && typeof b.text === 'string')) {
            throw Object.assign(new Error('Missing original memory source blocks.'), { code: 'CHECKPOINT_PRESERVED_UNREADABLE' });
          }
          verified = { layout: sourceLayout({ seq: ref.seq, blocks }, message) };
        }
        const restored = restoreMemorySource(message, verified);
        if (restored) {
          messages.push(restored);
          carried.push(restored.seq);
        }
      }
      instructionSeqsByNode.set(row.seq, carried);
    }
    const retired = restoreRetiredDecisionsBatch(checkpoints, input);
    const current = removeConsumedCancellations(messages, retired);
    const selection = selectMemoryMessagesWithParser(current, options);
    return { ...selection, instructionSeqsByNode, decisions: [...retired, ...selection.decisions] };
  }

  /** @param {MemoryMessage[]} messages @param {WeakMap<MemoryMessage,MemoryMessage|null>|null} [cache] */
  function memoryRequirements(messages, cache = null) {
    const out = [];
    for (const m of messages ?? []) {
      if (isReferenceContextKind(m.sourceKind) || m.externalFold || isSystemReminderOnly(m) || isReferencePrefixOnly(m)) continue;
      if (!(m[verifiedReply] ?? (services.canGrantHumanAuthorization?.(m) ?? mayReviseLegacyMessage(m)))) continue;
      if (cache?.has(m)) { const c = cache.get(m); if (c) out.push(c); continue; }
      const text = residentInstructionText(instructionText(m));
      /** @type {MemoryMessage|null} */
      const rec = text ? { seq: m.seq, text, blocks: [{ type: 'text', text }], ...(m.sourceKind === undefined ? {} : { sourceKind: m.sourceKind }) } : null;
      if (cache) cache.set(m, rec);
      if (rec) out.push(rec);
    }
    return out;
  }

  /** @param {Selection} selection @param {{requirements?:boolean,includeRetained?:boolean,requirementsCache?:WeakMap<MemoryMessage,MemoryMessage|null>,sectionByteCaps?:Partial<Caps>}} [options] */
  function memoryPolicyInstruction(selection, options = {}) {
    const live = selection.active.map(instructionText).join('\n');
    const retired = selection.decisions.filter((d) => d.text && !live.includes(d.text));
    const reqCache = options.requirementsCache instanceof WeakMap ? options.requirementsCache : null;
    const caps = { ...DEFAULT_POLICY_BYTE_CAPS, ...(options.sectionByteCaps ?? {}) };
    const governingLines = capPolicyLines((selection.governing ?? []).map((m) => `[seq ${m.seq}] ${instructionText(m)}`), caps.governing);
    // Do not duplicate unrelated visible transcripts in a span request.
    // Restore earlier checkpoint context and carry explicit settings across
    // the boundary. New bindings change the identity of a pending request.
    const retained = options.includeRetained === false ? [] : (selection.retained ?? [])
      .filter(m => !selection.instructionSeqsByNode?.has(m.seq) || parseSetting(instructionText(m)));
    // Long retained messages are already outside the span. Repeating them
    // in every slice can crowd out the source being summarized.
    const retainedHints = memoryRequirements(retained, reqCache)
      .filter(m => !selection.instructionSeqsByNode || parseSetting(m.text ?? '') ||
        (byteLength(m.text ?? '') <= SHORT_QUOTE_MAX_BYTES && approxTokens(m.text ?? '') <= SHORT_QUOTE_MAX_TOKENS));
    const retainedLines = capPolicyLines(retainedHints.map(m => `[seq ${m.seq}] ${m.text}`), caps.retained);
    // Direct inputs already contain the user's exact words. Reserve the
    // extra policy budget for restored history and explicit bindings.
    const current = selection.active.filter(m => !selection.instructionSeqsByNode?.has(m.seq) || parseSetting(instructionText(m)));
    const cur = options.requirements === false ? [] : capPolicyLines(memoryRequirements(current, reqCache).map((m) => `[seq ${m.seq}] ${m.text}`), caps.current);
    const ret = capPolicyLines(retired.map((d) => `[${d.reason}, seq ${d.seq}, revised by ${d.by}] ${d.text}`), caps.retired);
    const hasScopedReqs = [...cur, ...retainedLines].some((line) => /(?:^|\n|^\[seq \d+\]\s*)(?:#{1,6}\s|【)/.test(line) || /\[seq \d+\]\s*\[[^\]\n]{2,80}\]\s+/.test(line) || /\n\[[^\]\n]{2,80}\]\s+/.test(line));
    return (
      'Working-memory policy: keep goal, verified progress/evidence paths, open issues and next actions once. Revisions replace SAME object/scope.' +
      (hasScopedReqs ? ' Respect [section] scopes on requirements: never escalate a section-scoped prohibition into a global ban or invent a conflict with work authorized for other sections.' : '') +
      ' State only the latest active value; do not restate superseded old values. Exclude cancelled requests. Invent no evidence.' +
      (options.requirements === false ? '' : '\nCurrent requirements:\n' + cur.join('\n')) +
      (governingLines.length ? '\nLater instructions outside this span (already visible separately; govern revisions, do not copy into the notes):\n' + governingLines.join('\n') : '') +
      (retainedLines.length ? '\nOther active requirements already visible outside this span (respect them; do not duplicate them in notes):\n' + retainedLines.join('\n') : '') +
      '\nRetired requests (exclude these, never execute them; record only the latest active value and do not repeat superseded old values):\n' + ret.join('\n')
    );
  }

  return { memorySourceRefs, restoreMemorySource, memoryDecisionsForSource, restoreRetiredDecisionsBatch, restoreRetiredDecisions, removeConsumedCancellations, selectMemoryMessages, memoryRequirements, memoryPolicyInstruction };
}
