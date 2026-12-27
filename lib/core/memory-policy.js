import { isForeignFoldMessage, isHumanMessage } from './provenance.js';
import { createSnapshotReader, getMessageTextBlocks, getCheckpointMetadata } from './types.js';

/** @import { UniversalMessage, UniversalSnapshot, TextBlock } from './types.js' */
/**
 * @typedef {{seq:number,text?:string,blocks?:TextBlock[],sourceKind?:string,externalFold?:boolean,
 *   source?:{kind?:string,actor?:string},role?:string,content?:unknown,previousUserWasNonText?:boolean,previousUserSeq?:number,
 *   preserveVerbatim?:boolean,[verifiedReply]?:boolean}} MemoryMessage
 * @typedef {{block:number,start:number,end:number}} Slice
 * @typedef {{text:string,blockIndex:number,start:number,end:number,hash:string,keep:boolean,
 *   parentHash?:string,reference?:boolean,systemReminder?:boolean,referencePrefix?:boolean}} Part
 * @typedef {{seq:number,reason:string,by?:number,fragmentHash?:string,byFragmentHash?:string,
 *   text?:string,sourcePart?:Slice,sourceSha256?:string,bySha256?:string}} Decision
 * @typedef {{active:MemoryMessage[],retained?:MemoryMessage[],governing?:MemoryMessage[],decisions:Decision[]}} Selection
 * @typedef {{maxMessages?:number,maxBytes?:number,maxTokens?:number,maxSingleQuoteBytes?:number,
 *   maxSingleQuoteTokens?:number,approxTokens?:(text:string)=>number,archiveEnabled?:boolean}} QuoteOptions
 * @typedef {{seq?:number|null,sourceKind?:string,blockTypes?:Record<string,number>|null}} ErrorMeta
 * @typedef {{fragments?:string[],layout?:object}} MemoryRef
 * @typedef {{key:string,negative?:boolean}} Action
 * @typedef {{subject:string,family:string,value:unknown,unit:unknown,bare?:boolean}} Scalar
 * @typedef {{message:MemoryMessage,emptyContinuation:boolean}} PolicyRow
 * @typedef {{order:number,row:PolicyRow,part:Part,partKey:string,act:string,cond:boolean,singleLineCode:boolean,
 *   actState:Action|null,sw:[string,unknown]|null,cli:[string,unknown]|null,scalar:Scalar|null,
 *   fieldAssign:string[]|null,overrideKeys:string[],scopesKey?:string|null,identifiers?:string,eligibleOverride?:boolean}} LiveEntry
 * @typedef {Map<number|string,Set<LiveEntry>>} Bucket
 * @typedef {(text:string)=>string[]} Split
 * @typedef {(message:MemoryMessage)=>boolean} Predicate
 * @typedef {Map<string,Set<unknown>>} Settings
 * @typedef {{sha256:(text:string)=>string, actionState:(text:string, options?:{summary:boolean})=>Action|null,
 *   sameAction:(a:Action,b:Action)=>boolean, scalarRequirement:(s:string,options?:{allowBareSetting:boolean})=>Scalar|null,
 *   sourceConstraintEvidence:(s:string,options:object)=>string[], sourceEvidenceSentences:Split,
 *   sourceEvidenceSentencesLegacyQuoteSplit:Split, isConditionalInstruction:(s:string)=>boolean,
 *   isPureQuestion:(s:string)=>boolean,scopeSetOf:(s:string)=>Set<string>, isSingleLineCodeStatement:(s:string)=>boolean,
 *   extractBooleanSwitches:(s:string)=>Settings,extractCliFlags:(s:string)=>Settings,
 *   isEligibleKeyOverrideLine:(s:string)=>boolean,laterScopeDominates:(a:string,b:string)=>boolean,
 *   copyInstructionBoundaries:(original:MemoryMessage,selected:MemoryMessage)=>MemoryMessage,
 *   instructionRanges:(m:MemoryMessage)=>{start:number,end:number,reference:boolean,systemReminder?:boolean,referencePrefix?:boolean}[][],
 *   instructionText:(m:MemoryMessage)=>string,isReferencePrefixOnly:Predicate,isSystemReminderOnly:Predicate,
 *   projectInstructionBoundaries:(selected:MemoryMessage,original:MemoryMessage,layout:object)=>MemoryMessage,
 *   isReferenceContextKind:(kind?:string)=>boolean,getExtraReferenceContextKey:()=>string,
 *   getSourceLayout:(m:MemoryMessage)=>object|null,projectSourceLayout:(selected:MemoryMessage,original:MemoryMessage,layout:object)=>void,
 *   restoreSourceLayout:(m:MemoryMessage,layout:object)=>MemoryMessage|null,
 *   sourceLayout:(m:MemoryMessage,original:MemoryMessage)=>object,sourcePartCoordinates:(m:MemoryMessage,p:Part)=>Slice,
 *   traceStageSync:<T>(name:string,meta:object,run:()=>T,end:(result:T)=>object)=>T,summaryProse:(s:string)=>string}} PolicyServices
 */

const verifiedReply = Symbol('verified-reply');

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

const encoder = new TextEncoder();
/** @param {string} text */
const byteLength = text => encoder.encode(text).length;

/** @typedef {{index:number,seq:number,tok:number,bytes:number,isShort:boolean,hasDigit:boolean,
 *   item:MemoryMessage,preserveVerbatim:boolean}} QuoteEntry
 * @typedef {typeof DEFAULT_POLICY_BYTE_CAPS} Caps
 * @typedef {(map:Bucket,k:number|string,entry:LiveEntry)=>void} Toggle
 */

/** @param {unknown} text */
export function isEmptyContinuation(text) {
  return /^(?:继续|请继续|继续执行|继续吧|(?:please\s+)?(?:go on|continue|proceed|carry on|keep going))[。.!！]?$/i.test(String(text ?? '').trim());
}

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
    actionState, sameAction,
    scalarRequirement, sourceConstraintEvidence, sourceEvidenceSentences, sourceEvidenceSentencesLegacyQuoteSplit,
    isConditionalInstruction, isPureQuestion, scopeSetOf,
    isSingleLineCodeStatement,
    extractBooleanSwitches, extractCliFlags, isEligibleKeyOverrideLine, laterScopeDominates,
    copyInstructionBoundaries, instructionRanges, instructionText, isReferencePrefixOnly, isSystemReminderOnly, projectInstructionBoundaries,
    isReferenceContextKind, getExtraReferenceContextKey,
    getSourceLayout, projectSourceLayout, restoreSourceLayout, sourceLayout, sourcePartCoordinates,
    traceStageSync,
    summaryProse,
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
  /** @param {string} normalized */
  const actionFromKey = (normalized) => normalized.toLowerCase().replace(/^['"“‘「『](.*)['"”’」』]$/, '$1').replace(/[。.!！?？;；，,]+$/g, '').replace(/^(?:并且|然后|并)\s*/, '').replace(/^(?:(?:请|帮我|麻烦|必须|务必|现在)\s*|(?:please|must)\s+)+/, '').trim();
  /** @param {string} text */
  const action = (text) => actionFromKey(key(text));
  /** @param {string} text */
  const scopesKey = (text) => { const s = scopeSetOf(text); return s.size ? JSON.stringify([...s].sort()) : null; };
  /** @param {string} text */
  const identifiers = (text) => JSON.stringify([...String(text ?? '').matchAll(/`[^`]+`|(?:[a-z]:[/\\]|https?:\/\/)[^\s，。；]+|(?<![a-z0-9_.-])[a-z_][a-z0-9_.-]*\d[a-z0-9_.-]*|(?:服务器|文件|目录|模型|角色|项目|实例|设备|节点|任务|第)\s*\d+/gi)].map((m) => m[0]));
  /** @param {string} text @param {Part} [parent] */
  const fragmentHash = (text, parent) => parent && text === parent.text
    ? parent.hash
    : sha256(key(text));

  const KEY_UPDATE_CN_RE = /^(?:[^。；;\n]{0,30}[，,:：]\s*)?(?:请|请将|请把|把|将|现将|现在把)?\s*([A-Za-z_][A-Za-z0-9_.-]{1,63})\s*(?:的值|设置为|设为)?(?:从\s*[^，,。；;\n]{1,32}\s*)?(?:改为|改成|设为|设置为|调整为|更新为|变更为)\s*([^\s，,。；;（(]{1,48})/i;
  const KEY_UPDATE_EN_RE = /^(?:please\s+)?(?:set|change|update)\s+([A-Za-z_][A-Za-z0-9_.-]{1,63})\s+(?:from\s+\S{1,32}\s+)?to\s+([^\s,;()]{1,48})/i;
  /** @param {string} text */
  const field = (text) => (/^[a-z]:[/\\]/i.test(String(text ?? '').trim()) ? null : /^\s*([\p{L}_][\p{L}\p{N}_ ./-]{1,40})\s*[:=：]\s*(.+)$/u.exec(text));
  /** @param {string} text */
  const fieldOrKeyAssign = (text) => {
    const t = String(text ?? '').trim();
    if (!t) return null;
    if (t.length <= 512) {
      const direct = KEY_UPDATE_CN_RE.exec(t) ?? KEY_UPDATE_EN_RE.exec(t);
      if (direct) return [t, direct[1], direct[2]];
    }
    // A repeated heading can introduce independent constraints, unlike a named setting.
    if (/^(?:要求|注意|约束|规则|补充|说明|任务|task|notes?|requirements?|constraints?|instructions?)\s*[:：]/i.test(t)) return null;
    return field(t);
  };
  /** @param {string} val */
  const normalizeAssignVal = (val) => key(String(val ?? '')).toLowerCase().replace(/[（(][^()（）]{0,48}[)）]\s*$/u, '').replace(/[。.!！?？;；，,]+$/g, '').replace(/^["'“‘](.*)["'”’]$/, '$1').trim();

  /** @param {string} text */
  function cancellation(text) {
    return cancellationForAction(action(text));
  }

  /** @param {string} v */
  function cancellationForAction(v) {
    if (/^(?:算了|不用了|取消上一条|撤销上一条|never mind|cancel that)$/.test(v)) return { previous: true };
    if (/^(?:算了[，,]?\s*)?(?:(?:取消|撤销)(?:刚才|前面|上面|上一条|这个|那个)(?:的)?(?:请求|任务|操作)?|(?:这个|那个|刚才的)?(?:不用|不必)做了?)$/.test(v)) return { previous: true };
    const m = /^(?:取消|撤销|不用再|不必再|不要再|别再|cancel\s+)(.+?)(?:了)?$/i.exec(v) ?? /^(?:不用|不必|不要)(.+?)了$/.exec(v);
    return m ? { target: action(m[1]).replace(/的(?:任务|请求|操作)$/, '') } : null;
  }

  /** @param {Bucket} map @param {number|string} k @param {LiveEntry} entry */
  const addBucket = (map, k, entry) => { let s = map.get(k); if (!s) { s = new Set(); map.set(k, s); } s.add(entry); };
  /** @param {Bucket} map @param {number|string} k @param {LiveEntry} entry */
  const delBucket = (map, k, entry) => { const s = map.get(k); if (s) { s.delete(entry); if (!s.size) map.delete(k); } };
  /** @param {Settings} map @returns {[string,unknown]|null} */
  const singleMapEntry = (map) => { if (map.size !== 1) return null; const [[k, vals]] = map; return vals.size === 1 ? [k, vals.values().next().value] : null; };

  /** @param {number} order @param {PolicyRow} row @param {Part} part @returns {LiveEntry} */
  function makeLiveEntry(order, row, part) {
    const text = part.text, cond = isConditionalInstruction(text), singleLineCode = isSingleLineCodeStatement(text);
    const overrideKeys = [];
    let sw = null, cli = null, scalar = null, fieldAssign = null;
    if (!singleLineCode && !cond) {
      sw = singleMapEntry(extractBooleanSwitches(text));
      if (sw) overrideKeys.push(`sw:${sw[0]}`);
      cli = singleMapEntry(extractCliFlags(text));
      if (cli) overrideKeys.push(`cli:${cli[0]}`);
      scalar = scalarRequirement(text, { allowBareSetting: true });
      if (scalar) overrideKeys.push(`sc:${scalar.subject}\0${scalar.family}`);
      const fa = fieldOrKeyAssign(text);
      if (fa) { const fk = key(fa[1]); fieldAssign = [fk, normalizeAssignVal(fa[2])]; overrideKeys.push(`fld:${fk}`); }
    }
    const partKey = key(text);
    return { order, row, part, partKey, act: actionFromKey(partKey), cond, singleLineCode, actState: actionState(text), sw, cli, scalar, fieldAssign, overrideKeys, scopesKey: undefined, identifiers: undefined, eligibleOverride: undefined };
  }

  /** @param {LiveEntry} older @param {LiveEntry} newer */
  function explicitKeyUpdateSupersedes(older, newer) {
    if (older.singleLineCode || newer.singleLineCode || older.cond || newer.cond) return false;
    if (
      ((older.sw && newer.sw && older.sw[0] === newer.sw[0] && older.sw[1] !== newer.sw[1]) ||
        (older.cli && newer.cli && older.cli[0] === newer.cli[0] && older.cli[1] !== newer.cli[1])) &&
      (newer.eligibleOverride ??= isEligibleKeyOverrideLine(newer.part.text)) &&
      laterScopeDominates(older.part.text, newer.part.text)
    ) return true;
    const a = older.scopesKey !== undefined ? older.scopesKey : (older.scopesKey = scopesKey(older.part.text));
    const b = newer.scopesKey !== undefined ? newer.scopesKey : (newer.scopesKey = scopesKey(newer.part.text));
    if (a && b && a !== b) return false;
    if ((older.identifiers ??= identifiers(older.part.text)) !== (newer.identifiers ??= identifiers(newer.part.text))) return false;
    const oScalar = older.scalar, nScalar = newer.scalar;
    if (oScalar && nScalar && oScalar.subject === nScalar.subject && oScalar.family === nScalar.family) {
      return oScalar.value !== nScalar.value || oScalar.unit !== nScalar.unit;
    }
    return Boolean(older.fieldAssign && newer.fieldAssign && older.fieldAssign[0] === newer.fieldAssign[0] && older.fieldAssign[1] !== newer.fieldAssign[1]);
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

  const BING_SPLIT_RE = /^([\u4e00-\u9fffA-Za-z0-9_./-]{3,}?)((?<![兼合归吞])并(?:上传|发送|推送|发布|部署|删除|写入|修改|重启|执行|运行|生成|导出|保存|保留)[\u4e00-\u9fffA-Za-z0-9_./-].*)$/;
  /** @param {string} chunk */
  const splitConjunction = (chunk) => { const m = BING_SPLIT_RE.exec(chunk); return m ? [m[1], m[2]] : [chunk]; };

  /** @param {string} part */
  function isIndependentSetting(part) {
    if (part.length > 160 || isPureQuestion(part)) return false;
    const text = part.trim().replace(/[，,]$/, '');
    return Boolean(scalarRequirement(text, { allowBareSetting: true }) ||
      fieldOrKeyAssign(text) || extractBooleanSwitches(text).size);
  }

  // Retain exact coordinates and punctuation. Adjacent prose must stay together
  // when a setting in the same sentence is replaced on a later turn.
  /** @param {string[]} parts */
  function splitMixedSettings(parts) {
    const result = [];
    let prose = '';
    for (const part of parts) {
      if (!isIndependentSetting(part)) {
        // A leading environment narrows every following setting in the sentence.
        if (scopeSetOf(part).size) return [];
        prose += part;
        continue;
      }
      if (prose) result.push(prose);
      prose = '';
      result.push(part);
    }
    if (prose) result.push(prose);
    return result;
  }

  /** @param {string} text @returns {string[]} */
  function policyParts(text) {
    if (text.length <= 2048 && !isConditionalInstruction(text) && !/```|~~~/.test(text)) {
      const semis = text.match(/[^；;]+[；;]\s*|[^；;]+$/g);
      if (semis && semis.length > 1 && semis.join('') === text && semis.every((p) => fieldOrKeyAssign(p) || scalarRequirement(p) || extractBooleanSwitches(p).size > 0 || cancellation(p))) {
        return semis.flatMap(splitConjunction);
      }
      const parts = text.match(/[^，,]+[，,]\s*|[^，,]+$/g);
      if (parts && parts.length > 1 && parts.join('') === text && parts.every((p) => scalarRequirement(p) || extractBooleanSwitches(p).size > 0 || /^\s*(?:取消|撤销|cancel\s)/i.test(p))) return parts.flatMap(splitConjunction);
      if (parts && parts.length > 1 && parts.join('') === text && !isPureQuestion(text) && !/^\s*>/.test(text)) {
        const settings = splitMixedSettings(parts);
        if (settings.length > 1) return settings;
      }
      const comma = /[，,]\s*/.exec(text);
      if (comma) {
        const left = text.slice(0, comma.index + comma[0].length), right = text.slice(comma.index + comma[0].length);
        if (cancellation(left) && right.trim() && !cancellation(right)) return [left, ...policyParts(right)];
        if (cancellation(right) && right.trim() && !cancellation(left)) return [left, right];
      }
      const bing = splitConjunction(text);
      if (bing.length > 1) return bing;
    }
    return [text];
  }

  /** @param {MemoryMessage} message @param {Split} [splitSentences] */
  function policyFragments(message, splitSentences = sourceEvidenceSentences) {
    const ranges = instructionRanges(message);
    return fragments(message, splitSentences).flatMap((parent) =>
      ranges[parent.blockIndex].flatMap((range) => {
        const start = Math.max(parent.start, range.start), end = Math.min(parent.end, range.end);
        if (end <= start) return [];
        const source = parent.text.slice(start - parent.start, end - parent.start);
        if (range.reference) return [{ ...parent, text: source, start, end, hash: fragmentHash(source, parent), parentHash: parent.hash, reference: true, systemReminder: Boolean(range.systemReminder), referencePrefix: Boolean(range.referencePrefix), emptyContinuation: false }];
        const chunks = parent.text !== source && !/```|~~~/.test(source) ? splitSentences(source) : [source];
        let cur = 0;
        return chunks.flatMap((chunk) => {
          const found = source.indexOf(chunk, cur);
          if (found < 0) return [];
          cur = found + chunk.length;
          let offset = start + found;
          return policyParts(chunk).map((text) => {
            const part = { ...parent, text, start: offset, end: offset + text.length, hash: fragmentHash(text, parent), parentHash: parent.hash, reference: false, systemReminder: false, referencePrefix: false, emptyContinuation: false };
            offset = part.end;
            return part;
          });
        });
      }),
    );
  }

  // Only the live fragment that performed a revision acquires extra coverage.
  // Other assignments in the same long message can be unrelated status reports.
  /** @param {MemoryMessage[]} messages @param {Decision[]} [decisions] */
  function collectRevisions(messages, decisions = []) {
    const actors = new Map();
    for (const d of decisions) {
      if (d.reason !== 'superseded' || d.by === undefined || !(d.seq < d.by)) continue;
      if (!actors.has(d.by)) actors.set(d.by, new Set());
      actors.get(d.by).add(d.byFragmentHash);
    }
    const revisedFields = [];
    for (const message of messages) {
      const hashes = actors.get(message.seq);
      if (!hashes) continue;
      for (const part of policyFragments(message)) {
        if (part.reference || !hashes.has(part.hash)) continue;
        const assignment = fieldOrKeyAssign(part.text);
        if (!assignment || scalarRequirement(part.text) || extractBooleanSwitches(part.text).size) continue;
        revisedFields.push({ seq: message.seq, line: part.text, field: assignment[1], value: normalizeAssignVal(assignment[2]) });
      }
    }
    return { revisions: new Set(actors.keys()), revisedFields };
  }

  /** @param {MemoryMessage} message */
  function hasPreviousCancellation(message) {
    return /取消|撤销|算了|不用|不必|never mind|cancel that/i.test(message?.text ?? '') && policyFragments(message).some((p) => !p.reference && cancellation(p.text)?.previous);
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
      if (allowEmptyText && Array.isArray(content)) return { kind, msg: null, nonTextUser: true };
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
    let previousUserWasNonText = false;
    let previousUserSeq;
    for (let seq = 0; seq <= maxBy; seq += 1) {
      onScan?.();
      const row = read(seq), kind = row?.source.kind;
      if (row?.role !== 'user' || row.kind === 'checkpoint' || isReferenceContextKind(kind) || isForeignFoldMessage(row)) continue;
      const { msg, nonTextUser } = extractTextBlocks(
        row,
        false,
        'Retired instruction evidence is unavailable; original context retained.',
        { allowEmptyText: true },
      );
      const isUserActor = revisionActor(row);
      if (!msg) {
        if (isUserActor && nonTextUser) {
          previousUserWasNonText = true;
          previousUserSeq = seq;
        }
        continue;
      }
      if (isUserActor) {
        if (previousUserWasNonText) msg.previousUserWasNonText = true;
        if (previousUserSeq !== undefined && hasPreviousCancellation(msg)) msg.previousUserSeq = previousUserSeq;
        previousUserWasNonText = false;
        previousUserSeq = seq;
      }
      seqTextHash.set(seq, sourceHash(msg));
      messages.push(msg);
    }
    return { sortedMessages: messages.sort((a, b) => a.seq - b.seq), seqTextHash };
  }

  /** @param {MemoryMessage[]} sortedMessages @param {Split} [splitSentences] */
  function buildReplayByMap(sortedMessages, splitSentences = sourceEvidenceSentences) {
    const byMap = new Map();
    for (const item of selectMemoryMessagesWithParser(sortedMessages, { maxMessages: Infinity, maxTokens: Infinity }, splitSentences).decisions) {
      if (item.by === undefined) continue;
      let b = byMap.get(item.by);
      if (!b) { b = []; byMap.set(item.by, b); }
      b.push(item);
    }
    return byMap;
  }

  /** @param {Decision[]} bucket @param {Decision} d */
  const matchReplay = (bucket, d) => (bucket ?? []).filter((x) => x.reason === d.reason && x.seq === d.seq && x.by === d.by && x.fragmentHash === d.fragmentHash && (!d.byFragmentHash || x.byFragmentHash === d.byFragmentHash) && (!d.sourcePart || (x.sourcePart?.block === d.sourcePart.block && x.sourcePart.start === d.sourcePart.start && x.sourcePart.end === d.sourcePart.end)));
  /** @param {TextBlock[]} blocks @param {Slice|undefined} a @param {Slice|undefined} b */
  function hasMeaningfulSliceOverlap(blocks, a, b) {
    if (!a || !b || a.block !== b.block || a.start >= b.end || a.end <= b.start) return false;
    const s = blocks?.[a.block]?.text?.slice(Math.max(a.start, b.start), Math.min(a.end, b.end));
    return Boolean(s?.trim()) && !/^[」』”’"'\s]+$/.test(s);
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
      /** @type {Map<number,Decision[]>} */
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
        const bucket = byMap.get(d.by) ?? [], exact = matchReplay(bucket, d);
        if (exact.length && new Set(exact.map((x) => key(x.text))).size === 1) { pushRestored({ ...d, sourcePart: exact[0].sourcePart, byFragmentHash: exact[0].byFragmentHash, text: exact[0].text }); continue; }
        const verifiedSlice = hasBothShas && hasVerifiedSourcePartSlice(seqInfo.msg, d, { requireNonReference: true });
        if (verifiedSlice) {
          const upList = bucket.filter((x) => x.reason === d.reason && x.seq === d.seq && x.by === d.by && hasMeaningfulSliceOverlap(seqInfo.msg.blocks, x.sourcePart, d.sourcePart));
          if (upList.length && new Set(upList.map((x) => key(x.text))).size === 1) { const u = upList[0]; pushRestored({ ...d, fragmentHash: u.fragmentHash, sourcePart: u.sourcePart, byFragmentHash: u.byFragmentHash, text: u.text }); continue; }
        }
        if (d.reason !== 'superseded' || LEGACY_QUOTE_END_RE.test(seqInfo.msg?.text ?? '') || LEGACY_QUOTE_END_RE.test(byMsg?.text ?? '') || [...byMap.values()].some((l) => l.some((i) => i.seq === d.seq && i.by !== undefined && i.by < d.by))) {
          const legM = matchReplay(getLegacyByMap().get(d.by), d);
          if (legM.length && new Set(legM.map((x) => key(x.text))).size === 1) {
            const leg = legM[0], upList = bucket.filter((x) => x.reason === d.reason && x.seq === d.seq && x.by === d.by && hasMeaningfulSliceOverlap(seqInfo.msg.blocks, x.sourcePart, leg.sourcePart));
            if (upList.length && new Set(upList.map((x) => key(x.text))).size === 1) { const u = upList[0]; pushRestored({ ...d, fragmentHash: u.fragmentHash, sourcePart: u.sourcePart, byFragmentHash: u.byFragmentHash, text: u.text }); }
            else pushRestored({ ...d, sourcePart: leg.sourcePart, byFragmentHash: leg.byFragmentHash, text: leg.text });
            continue;
          }
        }
        if (verifiedSlice) {
          const sp = /** @type {Slice} */ (d.sourcePart);
          const seqOk = policyFragments(seqInfo.msg).some((p) => !p.reference && p.hash === d.fragmentHash && p.blockIndex === sp.block && p.start === sp.start && p.end === sp.end);
          const byOk = !d.byFragmentHash || policyFragments(byMsg).some((p) => !p.reference && p.hash === d.byFragmentHash);
          if (!seqOk || !byOk || (d.reason === 'superseded' && Boolean(d.byFragmentHash) && byOk)) continue;
        }
        const samePair = bucket.filter((x) => x.reason === d.reason && x.seq === d.seq && x.by === d.by);
        const subReason = samePair.length ? (samePair.some((x) => x.fragmentHash === d.fragmentHash) ? 'source_part_mismatch' : 'fragment_mismatch') : (d.sourcePart && !hasVerifiedSourcePartSlice(seqInfo.msg, d) ? 'source_part_mismatch' : 'decision_replay_mismatch');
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
    /** @type {Map<number,Decision[]>} */
    const bySeq = new Map();
    for (const d of decisions ?? []) {
      if (d?.reason !== 'cancellation-applied') continue;
      const bucket = bySeq.get(d.seq) ?? [];
      bucket.push(d);
      bySeq.set(d.seq, bucket);
    }
    if (!bySeq.size) return [...messages];
    return messages.flatMap((message) => {
      const consumed = bySeq.get(message.seq);
      if (!consumed?.length) return [message];
      const parts = policyFragments(message);
      for (const part of parts) if (consumed.some((d) => (d.fragmentHash ? d.fragmentHash === part.hash || d.fragmentHash === part.parentHash : !!cancellation(part.text)))) part.keep = false;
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
      !isSystemReminderOnly(message) && !isReferencePrefixOnly(message);
  }

  /** @param {MemoryMessage[]} messages @param {QuoteOptions} options @param {Split} [splitSentences] */
  function selectMemoryMessagesWithParser(messages, options, splitSentences = sourceEvidenceSentences) {
    const sorted = [...messages].sort((a, b) => a.seq - b.seq).map((m) => copyInstructionBoundaries(m, { ...m }));
    const rows = sorted
      .filter((m) => !isReferenceContextKind(m.sourceKind) && !m.externalFold && !isReferencePrefixOnly(m))
      .map((message, index) => {
        const parts = policyFragments(message, splitSentences);
        const hasUser = parts.some((p) => !p.systemReminder && !p.referencePrefix), hasRef = parts.some((p) => p.reference && !p.systemReminder && !p.referencePrefix);
        return { message, index, parts, hasUser, emptyContinuation: hasUser && !hasRef && isEmptyContinuation(instructionText(message)) };
      })
      .sort((a, b) => a.message.seq - b.message.seq || a.index - b.index);

    /** @type {Decision[]} */
    const decisions = rows.filter((r) => r.emptyContinuation).map((r) => ({ reason: 'empty-continuation', seq: r.message.seq }));
    const bySeq = new Map(), byKey = new Map(), byActionText = new Map(), byActionPrefix2 = new Map(), byAction = new Map(), byOverrideKey = new Map();
    /** @param {LiveEntry} e @param {Toggle} fn */
    const toggleEntry = (e, fn) => {
      fn(bySeq, e.row.message.seq, e); fn(byKey, e.partKey, e);
      if (e.act) fn(byActionText, e.act, e);
      if (e.act.length >= 2) fn(byActionPrefix2, e.act.slice(0, 2), e);
      if (e.actState && !e.actState.negative && !e.cond) fn(byAction, e.actState.key, e);
      for (const ok of e.overrideKeys) fn(byOverrideKey, ok, e);
    };
    let prevRow = null, nextOrder = 0;

    for (const row of rows) {
      const mayRevise = row.message[verifiedReply] ?? mayReviseLegacyMessage(row.message);
      if (row.emptyContinuation) { for (const p of row.parts) p.keep = false; if (mayRevise) prevRow = row; continue; }
      let rowLive = 0;
      for (const part of row.parts) {
        if (part.systemReminder || part.referencePrefix) { part.keep = false; decisions.push({ reason: part.systemReminder ? 'system-reminder' : 'reference-prefix', seq: row.message.seq, fragmentHash: part.hash }); continue; }
        if (part.reference) continue;

        const entry = makeLiveEntry(nextOrder++, row, part);
        const cancel = mayRevise ? cancellationForAction(entry.act) : null;
        const prevBlockedByNonText = rowLive === 0 && row.message.previousUserWasNonText === true;
        const targetSeq =
          rowLive > 0
            ? row.message.seq
            : prevBlockedByNonText
              ? undefined
              : (Number.isSafeInteger(row.message.previousUserSeq) ? row.message.previousUserSeq : prevRow?.message.seq);
        const canonical = cancel?.target ? actionState(cancel.target) : null;
        let uniquePrefixEntry = null;
        if (cancel && cancel.target && cancel.target.length >= 2) {
          let hits = 0;
          for (const old of byActionPrefix2.get(cancel.target.slice(0, 2)) ?? []) {
            if (old.act.startsWith(cancel.target) && (!old.cond || old.act === cancel.target)) {
              if (++hits > 1) { uniquePrefixEntry = null; break; }
              uniquePrefixEntry = old;
            }
          }
        }
        let cancelled = Boolean(
          cancel?.previous &&
            rowLive === 0 &&
            (prevBlockedByNonText ||
              prevRow?.emptyContinuation ||
              (Number.isSafeInteger(row.message.previousUserSeq) && !(bySeq.get(targetSeq)?.size > 0))),
        );

        const candidates = /** @type {Set<LiveEntry>} */ (new Set());
        /** @param {Set<LiveEntry>|undefined} set */
        const addAll = (set) => { if (set) for (const item of set) candidates.add(item); };
        addAll(byKey.get(entry.partKey));
        if (cancel?.previous) addAll(bySeq.get(targetSeq));
        else if (cancel) {
          if (cancel.target) addAll(byActionText.get(cancel.target));
          if (canonical) addAll(byAction.get(canonical.key));
          if (uniquePrefixEntry) candidates.add(uniquePrefixEntry);
        } else if (mayRevise && !entry.scalar?.bare && entry.overrideKeys.length > 0) {
          // A bare label and number may be a numbered item. Index it as a
          // possible target, but require a binding before retiring prior text.
          for (const ok of entry.overrideKeys) addAll(byOverrideKey.get(ok));
        }

        const ordered = candidates.size > 1 ? [...candidates].sort((a, b) => a.order - b.order) : candidates;
        for (const old of ordered) {
          if (!old.part.keep) continue;
          const cancels = cancel && (cancel.previous ? old.row.message.seq === targetSeq : !old.cond && (old.act === cancel.target || (canonical && old.actState && sameAction(canonical, old.actState) && !old.actState.negative) || old === uniquePrefixEntry));
          if (cancels) {
            old.part.keep = false; toggleEntry(old, delBucket); if (old.row === row) rowLive -= 1; cancelled = true;
            decisions.push({ reason: 'cancelled', seq: old.row.message.seq, by: row.message.seq, fragmentHash: old.part.hash, sourcePart: sourcePartCoordinates(old.row.message, old.part), byFragmentHash: part.hash, text: old.part.text });
          } else if (old.partKey === entry.partKey) {
            if (!mayRevise && (old.row.message.sourceKind === undefined || old.row.message.sourceKind === 'user')) { part.keep = false; decisions.push({ reason: 'duplicate', seq: row.message.seq, by: old.row.message.seq }); }
            else { old.part.keep = false; toggleEntry(old, delBucket); if (old.row === row) rowLive -= 1; decisions.push({ reason: 'duplicate', seq: old.row.message.seq, by: row.message.seq }); }
          } else if (mayRevise && !cancel && explicitKeyUpdateSupersedes(old, entry)) {
            old.part.keep = false; toggleEntry(old, delBucket); if (old.row === row) rowLive -= 1;
            decisions.push({ reason: 'superseded', seq: old.row.message.seq, by: row.message.seq, fragmentHash: old.part.hash, sourcePart: sourcePartCoordinates(old.row.message, old.part), byFragmentHash: part.hash, text: old.part.text });
          }
        }
        if (cancelled) { part.keep = false; decisions.push({ reason: 'cancellation-applied', seq: row.message.seq, fragmentHash: part.hash }); }
        if (part.keep) { toggleEntry(entry, addBucket); rowLive += 1; }
      }
      if (mayRevise && row.hasUser) prevRow = row;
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

  // Resolve relative cancellation before the parser loses textless messages
  // and nudges omitted by a checkpoint. A visible-only host can have sparse ids.
  /** @param {MemoryMessage[]} messages @param {readonly UniversalMessage[]} visible
   * @param {ReturnType<typeof readSources>} [read] */
  function withPreviousUserContext(messages, visible, read) {
    /** @type {UniversalMessage[]|undefined} */
    let actors;
    return messages.map(message => {
      if (!hasPreviousCancellation(message)) return message;
      let previous;
      if (read) {
        for (let seq = message.seq - 1; seq >= 0; seq--) {
          const row = read(seq);
          if (row && revisionActor(row)) { previous = row; break; }
        }
      } else {
        actors ??= visible.filter(revisionActor).sort((a, b) => b.seq - a.seq);
        previous = actors.find(row => row.seq < message.seq);
      }
      if (!previous) return message;
      return copyInstructionBoundaries(message, { ...message, previousUserSeq: previous.seq,
        ...(!getMessageTextBlocks(previous).length && { previousUserWasNonText: true }) });
    });
  }

  /** @param {(MemoryMessage|UniversalMessage)[]|UniversalSnapshot} input @param {QuoteOptions} [options] */
  function selectMemoryMessages(input, options = {}) {
    if (Array.isArray(input)) {
      const messages = input.flatMap(item => {
        if (!('kind' in item && 'role' in item)) return [item];
        const message = instructionFromRow(item);
        return message ? [message] : [];
      });
      return selectMemoryMessagesWithParser(input.every(item => 'kind' in item && 'role' in item)
        ? withPreviousUserContext(messages, input) : messages, options);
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
    const current = removeConsumedCancellations(messages, checkpoints.flatMap(entry => entry.decisions));
    const selection = selectMemoryMessagesWithParser(withPreviousUserContext(current, input.visible, input.history && read), options);
    return { ...selection, instructionSeqsByNode, decisions: [...retired, ...selection.decisions] };
  }

  /** @param {MemoryMessage[]} messages @param {WeakMap<MemoryMessage,MemoryMessage|null>|null} [cache] */
  function memoryRequirements(messages, cache = null) {
    const out = [];
    for (const m of messages ?? []) {
      if (isReferenceContextKind(m.sourceKind) || m.externalFold || isSystemReminderOnly(m) || isReferencePrefixOnly(m)) continue;
      if (cache?.has(m)) { const c = cache.get(m); if (c) out.push(c); continue; }
      const text = sourceConstraintEvidence(instructionText(m), { includeSectionScope: true, allowSemicolon: true }).map((s) => s.trim()).join('\n');
      /** @type {MemoryMessage|null} */
      const rec = text ? { seq: m.seq, text, blocks: [{ type: 'text', text }], ...(m.sourceKind === undefined ? {} : { sourceKind: m.sourceKind }) } : null;
      if (cache) cache.set(m, rec);
      if (rec) out.push(rec);
    }
    return out;
  }

  /** @param {Selection} selection @param {{requirements?:boolean,requirementsCache?:WeakMap<MemoryMessage,MemoryMessage|null>,sectionByteCaps?:Partial<Caps>}} [options] */
  function memoryPolicyInstruction(selection, options = {}) {
    const live = selection.active.map(instructionText).join('\n');
    const retired = selection.decisions.filter((d) => d.text && !live.includes(d.text));
    const reqCache = options.requirementsCache instanceof WeakMap ? options.requirementsCache : null;
    const caps = { ...DEFAULT_POLICY_BYTE_CAPS, ...(options.sectionByteCaps ?? {}) };
    const governingLines = capPolicyLines((selection.governing ?? []).map((m) => `[seq ${m.seq}] ${instructionText(m)}`), caps.governing);
    const retainedLines = capPolicyLines(memoryRequirements(selection.retained ?? [], reqCache).map((m) => `[seq ${m.seq}] ${m.text}`), caps.retained);
    const cur = options.requirements === false ? [] : capPolicyLines(memoryRequirements(selection.active, reqCache).map((m) => `[seq ${m.seq}] ${m.text}`), caps.current);
    const ret = capPolicyLines(retired.map((d) => `[${d.reason}, seq ${d.seq}, revised by ${d.by}] ${d.text}`), caps.retired);
    const hasScopedReqs = [...cur, ...retainedLines].some((line) => /\[seq \d+\]\s*\[[^\]\n]{2,80}\]\s+/.test(line) || /\n\[[^\]\n]{2,80}\]\s+/.test(line));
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

  const RETIRED_CONTEXT_RE = /(?:已被[^。！？\n]{0,48}(?:取代|替代|覆盖|废弃|撤销|取消|改为|改成|更新为|替换为|淘汰)|已(?:取代|替代|废弃|过时|失效|过期|撤销|取消|淘汰|改用|改为|改成|更新为|替换为|替换)|不再(?:使用|有效|生效|适用|执行|采用)|放弃旧值?|丢弃旧值?|废[除止]|作废|(?:不要|切勿|严禁|禁止|不得|不可|请勿|不应)恢复|\b(?:superseded(?:\s+by)?|replaced(?:\s+by)?|obsolete|deprecated|canceled|cancelled|dropped\s+old\s+value|instead\s+of|no\s+longer\s+(?:active|valid|used|applicable|applies|required)|do\s+not\s+restore|never\s+(?:restore|revert\s+to)|must\s+not\s+(?:restore|revert\s+to))\b)/i;
  const ACTIVE_REASSERTION_RE = /(?:(?:当前|现行|最终|有效)(?:仍|继续|必须|务必|配置|要求|规则|值|执行|使用|生效)|仍(?:需|须|要|然)?(?:执行|使用|采用|保留|生效|保持)|继续(?:执行|使用|采用|保留)|(?:必须|务必)(?:执行|使用|保留|维持)|\b(?:current(?:ly)?\s+(?:active|required|config|setting|value)|still\s+(?:active|required|enforced|use)|must\s+(?:use|keep|enforce|execute)|active\s+requirement)\b)/i;

  /** @param {string} text @param {Selection} selection */
  function retiredMemoryPresent(text, selection) {
    const live = key([...selection.active, ...(selection.retained ?? [])].map(instructionText).join('\n')), prose = summaryProse(text);
    /** @param {string} haystack @param {string} needle */
    const phrasePresent = (haystack, needle) => { const p = key(needle); return Boolean(p && new RegExp(`${/^[a-zA-Z0-9_]/.test(p) ? '(?<![a-zA-Z0-9_])' : ''}${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${/[a-zA-Z0-9_]$/.test(p) ? '(?![a-zA-Z0-9_])' : ''}`).test(haystack)); };
    /** @param {string} proseText @param {string} needle */
    const retiredActive = (proseText, needle) => {
      const p = key(needle);
      if (!p || !phrasePresent(key(proseText), needle)) return false;
      for (const rawLine of String(proseText ?? '').split(/\r?\n/)) {
        const norm = key(rawLine);
        if (norm?.includes(p) && (!RETIRED_CONTEXT_RE.test(norm) || ACTIVE_REASSERTION_RE.test(norm))) return true;
      }
      return false;
    };
    const exact = selection.decisions.find((d) => d.text && (d.reason !== 'cancelled' || !actionState(d.text)) && !phrasePresent(live, d.text) && retiredActive(prose, d.text));
    if (exact) return exact;
    const current = [...selection.active, ...(selection.retained ?? [])].flatMap((m) => sourceEvidenceSentences(instructionText(m)).map((v) => actionState(v))).filter((a) => a && !a.negative);
    const candidates = sourceEvidenceSentences(prose).filter((s) => !RETIRED_CONTEXT_RE.test(s) || ACTIVE_REASSERTION_RE.test(s)).map((v) => actionState(v, { summary: true })).filter((a) => a && !a.negative);
    return selection.decisions.find((d) => {
      if (d.reason !== 'cancelled' || !d.text) return false;
      const retired = actionState(d.text);
      return retired && !current.some((a) => a && sameAction(a, retired)) && candidates.some((a) => a && sameAction(a, retired));
    });
  }

  return { collectRevisions, hasPreviousCancellation, memorySourceRefs, restoreMemorySource, memoryDecisionsForSource, restoreRetiredDecisionsBatch, restoreRetiredDecisions, removeConsumedCancellations, selectMemoryMessages, memoryRequirements, memoryPolicyInstruction, retiredMemoryPresent };
}
