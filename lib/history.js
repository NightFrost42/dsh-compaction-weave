import { redactCredentials, safeErrorText } from './redact.js';
import {atomicReplace} from './atomic-replace.js';
import {
  attachmentReferences,
  collectEntryFileIds,
  collectEntryImageIds,
  collectOffloadedOnlyImageIds,
  formatMissingFileAttachmentsNotice,
  preserveAttachments,
  readAttachmentPage,
  statAttachment,
  verifyAttachment,
} from './attachments.js';
import {
  CompactBM25FIndex,
  prepareSpanForSearch,
  prepareStreamingBatchFromRawSpan,
  prepareStreamingSpanCandidate,
  searchPreparedSpans,
} from './history-search.js';
import { ARCHIVE_PLANNING_BYTES, MAX_SPAN_UNCOMPRESSED_BYTES, sessionDirectory } from './storage-path.js';
import { historySourceSeqs, toolResultMessage } from './history-source.js';
// 被压掉的原文落盘 + 三个回查工具。
//
// 压缩前归档完整原文，模型通过 history 工具按序号和关键词读取细节。
//
// 落盘位置：<DSH_HOME>/storages/dsh-compaction-weave/sessions/<sessionId>/<compactionId>.jsonl.zstd
// 每行保留完整 event、blocks/source/tool 及检索文本；宿主接纳的附件字节单独 SHA-256 归档。

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, lstat, open, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { zstdCompress as zstdCompressCb, zstdDecompress as zstdDecompressCb, constants as zlibConstants } from 'node:zlib';

const zstdCompress = promisify(zstdCompressCb);
const zstdDecompress = promisify(zstdDecompressCb);
const ZSTD_OPTIONS = { params: { [zlibConstants.ZSTD_c_compressionLevel]: 3 } };
const SPAN_ZSTD_EXT = '.jsonl.zstd';
const SPAN_PLAIN_EXT = '.jsonl';
const SHA256_HEX_RE = /^s-([a-f0-9]{64})$/;
const MAX_INDEX_FILES = 5;
const MAX_INDEX_FILE_CHARS = 160;
const MAX_INDEX_LABEL_CHARS = 72;
const MAX_SEARCH_CACHE_SESSIONS = 8;
const DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES = 8 * 1024 * 1024;
const SEARCH_READ_CONCURRENCY = 4;

// Cancellation must escape IO error translation, including adapter timeouts.
export function assertRecallActive(signal, error) {
  signal?.throwIfAborted();
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') throw error;
}

// Cached reads can complete entirely in microtasks. Give host timers a turn between batches.
export async function yieldToRecallCancellation(signal) {
  signal.throwIfAborted();
  await new Promise(resolve => setImmediate(resolve));
  signal.throwIfAborted();
}

// Only this call owns the inventory and verified fragments. Keep misses cheap and discard unrelated text.
export function createBatchSpanReader(seqs, signal) {
  const requested = new Set(seqs);
  const spans = new Map();
  let remainingBytes = DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES;
  return {
    async readSpan(id, read) {
      signal?.throwIfAborted();
      if (spans.has(id)) return spans.get(id);
      const result = await read();
      signal?.throwIfAborted();
      if (!result?.ok) return result;
      const entries = result.entries.filter(entry => requested.has(entry?.seq));
      const selected = { ok: true, entries, totalEntries: result.entries.length };
      if (entries.length) {
        selected.header = result.header;
        selected.ownerDir = result.ownerDir;
      }
      // Whole-span sizes overcharge a few selected entries from a large legacy span.
      const bytes = entries.length ? Buffer.byteLength(JSON.stringify(selected)) : 0;
      if (bytes <= remainingBytes) {
        spans.set(id, selected);
        remainingBytes -= bytes;
      }
      return selected;
    },
  };
}

// A malformed body can fail before identity checks. Never preview it under a different parent or id.
function hasMatchingSpanOwner(read, ownerDir, compactionId) {
  const owner = read.header?.sessionId;
  return read.header?.compactionId === compactionId && typeof owner === 'string' && owner.length > 0 &&
    basename(ownerDir) === 's-' + createHash('sha256').update(owner).digest('hex');
}

// A cached text hit still depends on every referenced attachment being present.
async function canReuseSearchSpan(dir, cached, signal) {
  try {
    for (const ref of cached.attachmentRefs) {
      signal?.throwIfAborted();
      await statAttachment(dir, ref);
    }
    signal?.throwIfAborted();
    return true;
  } catch (error) {
    assertRecallActive(signal, error);
    return false;
  }
}

async function mapWithConcurrency(items, concurrency, fn, signal) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, list.length));
  const out = new Array(list.length);
  let nextIdx = 0;
  let failed = false;
  const worker = async () => {
    try {
      while (!failed && nextIdx < list.length) {
        signal?.throwIfAborted();
        const idx = nextIdx++;
        out[idx] = await fn(list[idx], idx);
        signal?.throwIfAborted();
      }
    } catch (error) {
      // Promise.all rejects without stopping peers. A worker timeout need not abort the caller's signal.
      failed = true;
      throw error;
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return out;
}

const STRUCTURAL_METADATA_KEYS = new Set([
  'type',
  'callId',
  'call_id',
  'toolCallId',
  'tool_call_id',
  'name',
  'toolName',
  'tool_name',
  'role',
  'kind',
  'mediaType',
  'mimeType',
  'encoding',
  'attachmentId',
  'compactionId',
  'surfaceOp',
]);
const SOURCE_METADATA_KEYS = new Set([
  'kind',
  'callId',
  'call_id',
  'toolCallId',
  'tool_call_id',
  'compactionId',
  'surfaceOp',
]);
const ATTACHMENT_METADATA_KEYS = new Set(['attachmentId', 'mediaType', 'mimeType', 'encoding', 'kind']);
const RESULT_BLOCK_METADATA_KEYS = new Set(['type', 'mediaType', 'mimeType', 'encoding', 'attachmentId']);

function isCompleteArchiveRedaction(val) {
  return (
    val === '[redacted]' ||
    val === '[redacted-private-key]' ||
    /^(?:Token|Bearer|Basic)\s+\[redacted\]$/i.test(val)
  );
}

function redactArchiveLeaf(value, propertyKey = '') {
  const redacted = redactCredentials(value, { redactBase64Blobs: false });
  if (typeof propertyKey !== 'string' || !propertyKey || !redacted || /[\r\n"':=]/.test(propertyKey)) {
    return redacted;
  }
  const authMatch = /^(Token|Bearer|Basic)\s+/i.exec(redacted);
  const completeFallback = authMatch ? `${authMatch[1]} [redacted]` : '[redacted]';
  const jsonProbe = `${JSON.stringify(propertyKey)}:${JSON.stringify(redacted)}`;
  const redactedJson = redactCredentials(jsonProbe, { redactBase64Blobs: false });
  if (redactedJson !== jsonProbe) {
    try {
      const parsed = JSON.parse(`{${redactedJson}}`);
      if (typeof parsed?.[propertyKey] === 'string' && isCompleteArchiveRedaction(parsed[propertyKey])) {
        return parsed[propertyKey];
      }
    } catch {
      /* fall through to complete replacement */
    }
    return completeFallback;
  }
  const headerProbe = `${propertyKey}: ${redacted}`;
  const redactedHeader = redactCredentials(headerProbe, { redactBase64Blobs: false });
  if (redactedHeader !== headerProbe && redactedHeader.startsWith(`${propertyKey}: `)) {
    const headerRest = redactedHeader.slice(propertyKey.length + 2);
    return isCompleteArchiveRedaction(headerRest) ? headerRest : completeFallback;
  }
  return redacted;
}

function isToolResultContainer(obj) {
  return obj?.role === 'tool' || obj?.type === 'tool/result' || obj?.type === 'tool-result';
}

function childArchiveMode(mode, parentObj, propName, propValue) {
  if (typeof propValue === 'string') {
    if (mode === 'redact-all') return 'redact-all';
    if (mode === 'attachment') {
      return ATTACHMENT_METADATA_KEYS.has(propName) ? 'structural-leaf' : 'redact-all';
    }
    if (mode === 'result-block') {
      return RESULT_BLOCK_METADATA_KEYS.has(propName) ? 'structural-leaf' : 'redact-all';
    }
    if (mode === 'source') {
      return SOURCE_METADATA_KEYS.has(propName) ? 'structural-leaf' : 'redact-all';
    }
    if (mode === 'snapshot') {
      return propName === 'kind' ? 'structural-leaf' : 'redact-all';
    }
    return STRUCTURAL_METADATA_KEYS.has(propName) ? 'structural-leaf' : 'redact-all';
  }
  if (!propValue || typeof propValue !== 'object') return 'redact-all';
  if (Array.isArray(propValue)) {
    if (mode === 'root') {
      if (propName === 'tool') return 'block-list';
      if (propName === 'blocks' || propName === 'content') {
        return isToolResultContainer(parentObj) ? 'result-block-list' : 'block-list';
      }
      return 'redact-all';
    }
    if (mode === 'message' && propName === 'content') {
      return isToolResultContainer(parentObj) ? 'result-block-list' : 'block-list';
    }
    if (mode === 'event-data' && propName === 'content') {
      return isToolResultContainer(parentObj) ? 'result-block-list' : 'block-list';
    }
    if (mode === 'source' && propName === 'preserved') return 'preserved-list';
    if (mode === 'preserved-message' && (propName === 'blocks' || propName === 'content')) {
      return isToolResultContainer(parentObj) ? 'result-block-list' : 'block-list';
    }
    return 'redact-all';
  }
  if (mode === 'root') {
    if (propName === 'event') return 'event';
    if (propName === 'snapshot') return 'snapshot';
    if (propName === 'source') return 'source';
    return 'redact-all';
  }
  if (mode === 'event') {
    if (propName === 'data') return isToolResultContainer(parentObj) ? 'result-event-data' : 'event-data';
    if (propName === 'source') return 'source';
    return 'redact-all';
  }
  if (mode === 'event-data' || mode === 'result-event-data' || mode === 'message') {
    if ((mode === 'event-data' || mode === 'result-event-data') && propName === 'message') return 'message';
    if (propName === 'source') return 'source';
    return 'redact-all';
  }
  if (mode === 'block' || mode === 'result-block') {
    if ((parentObj?.type === 'image' || parentObj?.type === 'file') && propName === 'attachment') {
      return 'attachment';
    }
    return 'redact-all';
  }
  return 'redact-all';
}

function sanitizeArchiveEntry(value, mode = 'root', propertyKey = '') {
  if (typeof value === 'string') {
    return mode === 'structural-leaf' ? value : redactArchiveLeaf(value, propertyKey);
  }
  if (Array.isArray(value)) {
    const elementMode =
      mode === 'block-list'
        ? 'block'
        : mode === 'result-block-list'
          ? 'result-block'
          : mode === 'preserved-list'
            ? 'preserved-message'
            : 'redact-all';
    return value.map((item) => sanitizeArchiveEntry(item, elementMode, propertyKey));
  }
  if (!value || typeof value !== 'object') return value;
  // Preserve binary payloads and native JSON serialization (for example dates).
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const sanitized = Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      name,
      sanitizeArchiveEntry(item, childArchiveMode(mode, value, name, item), name),
    ]),
  );
  if (
    mode === 'root' &&
    sanitized.snapshot?.kind === 'historical-session-event' &&
    typeof sanitized.text === 'string' &&
    Array.isArray(sanitized.blocks)
  ) {
    const derivedText = messageToText({ content: sanitized.blocks }) ?? (sanitized.event ? eventToText(sanitized.event) : null);
    if (typeof derivedText === 'string') {
      sanitized.text = redactCredentials(derivedText, { redactBase64Blobs: false });
    }
  }
  return sanitized;
}

function estimatePreparedSpanBytes(prepared) {
  if (!prepared || !Array.isArray(prepared.docs)) return 256;
  let bytes = 256;
  for (const doc of prepared.docs) {
    if (!doc) continue;
    bytes += 128;
    if (typeof doc.primary === 'string') bytes += doc.primary.length * 2;
    if (typeof doc.meta === 'string') bytes += doc.meta.length * 2;
    if (typeof doc.primaryLower === 'string') bytes += doc.primaryLower.length * 2;
    if (typeof doc.metaLower === 'string') bytes += doc.metaLower.length * 2;
    if (typeof doc.prevNonEmptySnippet === 'string') bytes += doc.prevNonEmptySnippet.length * 2;
    if (Array.isArray(doc.callIds)) {
      bytes += 32;
      for (const callId of doc.callIds) {
        if (typeof callId === 'string') bytes += callId.length * 2 + 16;
      }
    }
    for (const tfMap of [doc.userTf, doc.assistantTf, doc.toolTf, doc.causalTf]) {
      if (tfMap instanceof Map) {
        bytes += 32 + tfMap.size * 64;
      }
    }
  }
  return bytes;
}

export { ARCHIVE_PLANNING_BYTES, MAX_SPAN_UNCOMPRESSED_BYTES };

const ROOT_DIR_NAME = 'dsh-compaction-weave';

// 头部格式版本。读到别的版本说明这段归档不是当前代码写的 —— 字段含义可能变了，
// 不能按现在的规则解读它，也不能当成"内容完整"。
const SPAN_VERSION = 3;

export const HISTORY_SNAPSHOT_WARNING = 'Historical session snapshot; checksums verify archived bytes, not current workspace files (re-read files before editing).';

function dshHome() {
  const fromEnv = process.env.DSH_HOME;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  return join(homedir(), '.dsh');
}

export function defaultArchiveRoot() {
  return join(dshHome(), 'storages', ROOT_DIR_NAME, 'sessions');
}

function safeSegment(value) {
  return String(value ?? 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
}

function normalizeIndexPath(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length > MAX_INDEX_FILE_CHARS || /[\r\n\x00-\x1f\x7f]/.test(cleaned)) return null;
  return cleaned;
}

function collectToolArgFiles(args, out) {
  let parsed = args;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return; }
  }
  if (!parsed || typeof parsed !== 'object') return;
  for (const key of ['path', 'filePath', 'file_path', 'file', 'target', 'filename', 'dest', 'source']) {
    const clean = normalizeIndexPath(parsed[key]);
    if (clean) out.add(clean);
    if (out.size >= MAX_INDEX_FILES) return;
  }
  if (Array.isArray(parsed.files)) {
    for (const item of parsed.files) {
      const clean = normalizeIndexPath(typeof item === 'string' ? item : (item?.path ?? item?.file_path ?? item?.filePath));
      if (clean) out.add(clean);
      if (out.size >= MAX_INDEX_FILES) return;
    }
  }
}

function firstArgHint(args) {
  let parsed = args;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { return ''; }
  }
  if (!parsed || typeof parsed !== 'object') return '';
  for (const key of ['path', 'filePath', 'file_path', 'file', 'target', 'command', 'pattern', 'query']) {
    if (typeof parsed[key] === 'string' && parsed[key].trim().length > 0) {
      return parsed[key].trim().replace(/\s+/g, ' ');
    }
  }
  return '';
}

function sanitizeLabelCandidate(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return '';
  const stripped = raw
    .replace(/<compacted-summary\b[^>]*>[\s\S]*?<\/compacted-summary>/gi, ' ')
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<missing-file-attachments\b[^>]*>[\s\S]*?<\/missing-file-attachments>/gi, ' ')
    .replace(/<untrusted_reference\b[^>]*>[\s\S]*?<\/untrusted_reference>/gi, ' ')
    .replace(/<pinned-source-rules\b[^>]*>[\s\S]*?<\/pinned-source-rules>/gi, ' ');
  for (const rawLine of stripped.split(/\r?\n/)) {
    const clean = rawLine.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    if (/^(?:History archive:|Archived files:|Folded archives:|Same-session continuation|\[Tool output|#+\s*$|[-=*]{3,}$|>)/.test(clean)) {
      continue;
    }
    if (clean.length <= MAX_INDEX_LABEL_CHARS) return clean;
    return `${clean.slice(0, MAX_INDEX_LABEL_CHARS - 1).trimEnd()}…`;
  }
  return '';
}

/**
 * Extract compact, zero-LLM index metadata (`startSeq`, `endSeq`, up to 5 `files`,
 * and deterministic short `label`) from archived span entries.
 *
 * @param {readonly any[]} entries
 * @param {{ files?: readonly string[], label?: string }} [extra]
 */
export function extractSpanIndexMetadata(entries, extra = {}) {
  const list = Array.isArray(entries) ? entries : [];
  let startSeq;
  let endSeq;
  let firstSurfaceSeq;
  let lastSurfaceSeq;
  let prevSurfaceSeq = null;
  let nonMonotonicSeqs = false;
  const files = new Set();
  if (Array.isArray(extra?.files)) {
    for (const f of extra.files) {
      const clean = normalizeIndexPath(f);
      if (clean) files.add(clean);
      if (files.size >= MAX_INDEX_FILES) break;
    }
  }

  let userLabel = '';
  let toolLabel = '';
  let fallbackLabel = '';

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    if (Number.isSafeInteger(entry.seq) && entry.seq >= 0) {
      startSeq = startSeq === undefined ? entry.seq : Math.min(startSeq, entry.seq);
      endSeq = endSeq === undefined ? entry.seq : Math.max(endSeq, entry.seq);
      if (firstSurfaceSeq === undefined) firstSurfaceSeq = entry.seq;
      lastSurfaceSeq = entry.seq;
      if (prevSurfaceSeq !== null && entry.seq < prevSurfaceSeq) {
        nonMonotonicSeqs = true;
      }
      prevSurfaceSeq = entry.seq;
    }
    if (files.size < MAX_INDEX_FILES) {
      if (Array.isArray(entry.tool)) {
        for (const ref of entry.tool) {
          if (ref?.kind === 'call') collectToolArgFiles(ref.arguments, files);
          if (files.size >= MAX_INDEX_FILES) break;
        }
      }
      if (files.size < MAX_INDEX_FILES && Array.isArray(entry.blocks)) {
        for (const block of entry.blocks) {
          if (block?.type === 'tool-call') collectToolArgFiles(block.arguments ?? block.args, files);
          if (files.size >= MAX_INDEX_FILES) break;
        }
      }
      if (files.size < MAX_INDEX_FILES && entry.event?.type === 'tool/call') {
        collectToolArgFiles(entry.event.data?.arguments, files);
      }
    }
    const isCheckpoint = entry.source?.kind === 'compact-checkpoint';
    if (!userLabel && entry.role === 'user' && !isCheckpoint && typeof entry.text === 'string') {
      userLabel = sanitizeLabelCandidate(entry.text);
    }
    if (!toolLabel && Array.isArray(entry.tool)) {
      const callRef = entry.tool.find((r) => r?.kind === 'call' && typeof r.name === 'string' && r.name.trim());
      if (callRef) {
        const hint = firstArgHint(callRef.arguments);
        const rawTool = hint ? `tool: ${callRef.name.trim()} ${hint}` : `tool: ${callRef.name.trim()}`;
        toolLabel = sanitizeLabelCandidate(rawTool);
      }
    }
    if (!fallbackLabel && !isCheckpoint && typeof entry.text === 'string') {
      fallbackLabel = sanitizeLabelCandidate(entry.text);
    }
  }

  const explicitLabel = typeof extra?.label === 'string' ? sanitizeLabelCandidate(extra.label) : '';
  const label = explicitLabel || userLabel || toolLabel || fallbackLabel || undefined;
  return {
    ...(startSeq !== undefined ? { startSeq } : {}),
    ...(endSeq !== undefined ? { endSeq } : {}),
    ...(firstSurfaceSeq !== undefined ? { firstSurfaceSeq } : {}),
    ...(lastSurfaceSeq !== undefined ? { lastSurfaceSeq } : {}),
    ...(nonMonotonicSeqs ? { nonMonotonicSeqs: true } : {}),
    ...(files.size > 0 ? { files: [...files].slice(0, MAX_INDEX_FILES) } : {}),
    ...(label ? { label } : {}),
  };
}

export class CompactionArchive {
  /** @param {{ root?: string|null, maxDecompressedBytes?: number }} [options] */
  constructor(options = {}) {
    this.root = options.root ? resolve(options.root) : defaultArchiveRoot();
    this.maxDecompressedBytes =
      Number.isSafeInteger(options.maxDecompressedBytes) && options.maxDecompressedBytes > 0
        ? options.maxDecompressedBytes
        : MAX_SPAN_UNCOMPRESSED_BYTES;
    this.maxSearchCacheSessionBytes =
      Number.isSafeInteger(options.maxSearchCacheSessionBytes) && options.maxSearchCacheSessionBytes > 0
        ? options.maxSearchCacheSessionBytes
        : DEFAULT_MAX_SEARCH_CACHE_SESSION_BYTES;
    this.log = typeof options.log === 'function' ? options.log : null;
    this._indexLocks = new Map();
    this._searchCache = new Map();
    this._storageRevision = 0;
    this._lastWriteFailures = new Map();
    this._lastWriteMissingFiles = new Map();
    this._scopedOwnerDirCache = new Map();
  }

  _getCachedScopedOwnerDir(compactionId) {
    if (typeof compactionId !== 'string' || compactionId.length === 0) return null;
    const hit = this._scopedOwnerDirCache.get(compactionId);
    if (!hit) return null;
    this._scopedOwnerDirCache.delete(compactionId);
    this._scopedOwnerDirCache.set(compactionId, hit);
    return hit;
  }

  _setCachedScopedOwnerDir(compactionId, ownerDir) {
    if (typeof compactionId !== 'string' || compactionId.length === 0) return;
    if (typeof ownerDir !== 'string' || ownerDir.length === 0) return;
    this._scopedOwnerDirCache.delete(compactionId);
    while (this._scopedOwnerDirCache.size >= 256) {
      const oldestKey = this._scopedOwnerDirCache.keys().next().value;
      this._scopedOwnerDirCache.delete(oldestKey);
    }
    this._scopedOwnerDirCache.set(compactionId, ownerDir);
  }

  _invalidateScopedOwnerDirCache(sessionId, compactionId = null) {
    if (!this._scopedOwnerDirCache || this._scopedOwnerDirCache.size === 0) return;
    const sessionDir = typeof sessionId === 'string' && sessionId.length > 0 ? this.dirFor(sessionId) : null;
    if (compactionId !== null && typeof compactionId === 'string' && compactionId.length > 0) {
      const cached = this._scopedOwnerDirCache.get(compactionId);
      if (cached && (!sessionDir || cached === sessionDir)) {
        this._scopedOwnerDirCache.delete(compactionId);
      }
      return;
    }
    if (!sessionDir) return;
    for (const [cid, ownerDir] of this._scopedOwnerDirCache.entries()) {
      if (ownerDir === sessionDir) this._scopedOwnerDirCache.delete(cid);
    }
  }

  _recordWriteFailure(sessionId, compactionId, failure) {
    if (!failure) return;
    const key = `${String(sessionId ?? '')}:${String(compactionId ?? '')}`;
    this._lastWriteFailures.delete(key);
    while (this._lastWriteFailures.size >= 64) {
      const oldestKey = this._lastWriteFailures.keys().next().value;
      this._lastWriteFailures.delete(oldestKey);
    }
    this._lastWriteFailures.set(key, failure);
  }

  consumeLastWriteFailure(sessionId, compactionId) {
    const key = `${String(sessionId ?? '')}:${String(compactionId ?? '')}`;
    const failure = this._lastWriteFailures.get(key) ?? null;
    this._lastWriteFailures.delete(key);
    return failure;
  }

  _recordWriteMissingFiles(sessionId, compactionId, items) {
    if (!Array.isArray(items) || items.length === 0) return;
    const key = `${String(sessionId ?? '')}:${String(compactionId ?? '')}`;
    this._lastWriteMissingFiles.delete(key);
    while (this._lastWriteMissingFiles.size >= 64) {
      const oldestKey = this._lastWriteMissingFiles.keys().next().value;
      this._lastWriteMissingFiles.delete(oldestKey);
    }
    this._lastWriteMissingFiles.set(key, items);
  }

  consumeLastWriteMissingFiles(sessionId, compactionId) {
    const key = `${String(sessionId ?? '')}:${String(compactionId ?? '')}`;
    const items = this._lastWriteMissingFiles.get(key) ?? [];
    this._lastWriteMissingFiles.delete(key);
    return items;
  }

  _invalidateSearchCache(sessionId, compactionId = null) {
    this._storageRevision += 1;
    this._invalidateScopedOwnerDirCache(sessionId, compactionId);
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (compactionId === null) {
      this._searchCache.delete(sessionId);
      return;
    }
    if (typeof compactionId !== 'string' || compactionId.length === 0) return;
    const entry = this._searchCache.get(sessionId);
    if (!entry) return;
    const prev = entry.spans.get(compactionId);
    if (prev) {
      entry.totalBytes = Math.max(0, (entry.totalBytes ?? 0) - (prev.bytes ?? 0));
      entry.spans.delete(compactionId);
    }
    entry.combinedSig = null;
    this._dropSearchIndex(entry);
  }

  _dropSearchIndex(sessionCache) {
    sessionCache.totalBytes = Math.max(0, (sessionCache.totalBytes ?? 0) - (sessionCache.indexBytes ?? 0));
    sessionCache.indexBytes = 0;
    sessionCache.index = null;
    sessionCache.combinedSig = null;
  }

  _deleteCachedSearchSpan(sessionCache, compactionId) {
    const prev = sessionCache.spans.get(compactionId);
    if (!prev) return;
    this._dropSearchIndex(sessionCache);
    sessionCache.totalBytes = Math.max(0, (sessionCache.totalBytes ?? 0) - (prev.bytes ?? 0));
    sessionCache.spans.delete(compactionId);
  }

  _setCachedSearchSpan(sessionCache, compactionId, spanEntry) {
    this._dropSearchIndex(sessionCache);
    const bytes = estimatePreparedSpanBytes(spanEntry?.prepared);
    if (bytes > this.maxSearchCacheSessionBytes) {
      this._deleteCachedSearchSpan(sessionCache, compactionId);
      return false;
    }
    this._deleteCachedSearchSpan(sessionCache, compactionId);
    sessionCache.spans.set(compactionId, { ...spanEntry, bytes });
    sessionCache.totalBytes = (sessionCache.totalBytes ?? 0) + bytes;
    while (sessionCache.totalBytes > this.maxSearchCacheSessionBytes && sessionCache.spans.size > 0) {
      let evictKey = null;
      for (const candidateKey of sessionCache.spans.keys()) {
        if (candidateKey !== compactionId) {
          evictKey = candidateKey;
          break;
        }
      }
      if (!evictKey) break;
      this._deleteCachedSearchSpan(sessionCache, evictKey);
    }
    return true;
  }

  _touchSearchSessionCache(sessionId) {
    let entry = this._searchCache.get(sessionId);
    if (entry) {
      this._searchCache.delete(sessionId);
      this._searchCache.set(sessionId, entry);
      return entry;
    }
    entry = { spans: new Map(), totalBytes: 0, indexBytes: 0, combinedSig: null, index: null };
    this._searchCache.set(sessionId, entry);
    while (this._searchCache.size > MAX_SEARCH_CACHE_SESSIONS) {
      const oldestKey = this._searchCache.keys().next().value;
      this._searchCache.delete(oldestKey);
    }
    return entry;
  }

  async _withIndexLock(sessionId, fn) {
    const key = String(sessionId ?? '');
    const prev = this._indexLocks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = prev.then(() => gate, () => gate);
    this._indexLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this._indexLocks.get(key) === tail) {
        this._indexLocks.delete(key);
      }
    }
  }

  dirFor(sessionId) {
    return sessionDirectory(this.root, sessionId, 'archive');
  }

  /**
   * 把一段被摘要覆盖的原文写盘。
   *
   * ⚠️ 失败返回 `null`，由调用方决定怎么办 —— 引擎那边会**中止压缩**。
   * 压缩一旦提交，被折叠的消息就从 surface 上消失了，归档是唯一还能读到原文的
   * 地方；悄悄吞掉失败等于把"可回查"这个保证单方面作废。
   *
   * @param {object} args
   * @param {string} args.sessionId
   * @param {string} args.compactionId
   * @param {{seq:number, type:string, role:string, text:string}[]} args.entries
   * @returns {Promise<string|null>} 落盘路径；失败返回 null
   */
  async writeSpan({ sessionId, compactionId, entries, signal, allowForeignFallback = false, files, label, parentSession = null }) {
    const writeKey = `${String(sessionId ?? '')}:${String(compactionId ?? '')}`;
    this._lastWriteFailures.delete(writeKey);
    this._lastWriteMissingFiles.delete(writeKey);
    let stage = 'write';
    try {
      signal?.throwIfAborted?.();
      entries = entries.map(entry => sanitizeArchiveEntry(entry));
      // Strip caller-supplied body missing markers so only genuinely skipped blobs enter checksum(body).
      for (const entry of entries) {
        if (entry?.snapshot && typeof entry.snapshot === 'object') {
          if (Object.hasOwn(entry.snapshot, 'offloadedMissingImageIds')) {
            delete entry.snapshot.offloadedMissingImageIds;
          }
          if (Object.hasOwn(entry.snapshot, 'missingFileAttachmentIds')) {
            delete entry.snapshot.missingFileAttachmentIds;
          }
        }
      }
      let body = entries.map((entry) => JSON.stringify(entry)).join('\n');
      let bodyBytes = Buffer.byteLength(body, 'utf8');
      if (bodyBytes > this.maxDecompressedBytes) {
        this._recordWriteFailure(
          sessionId,
          compactionId,
          Object.assign(
            new Error(`span body size (${bodyBytes} bytes) exceeds maxDecompressedBytes (${this.maxDecompressedBytes} bytes)`),
            {
              code: 'ARCHIVE_OVERSIZE',
              archiveOversize: true,
              archiveFailureStage: 'oversize',
              estimatedBytes: bodyBytes,
              maxBytes: this.maxDecompressedBytes,
            },
          ),
        );
        return null;
      }
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const dir = this.dirFor(sessionId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const foreignFallback = allowForeignFallback === true;
      stage = 'attachments';
      const offloadedImageIds = collectOffloadedOnlyImageIds(
        entries,
        foreignFallback ? { allowForeignFallback: true } : undefined,
      );
      const missingOffloaded = [];
      const missingFiles = [];
      const missingFileDetails = [];
      const foreignMissingFileDetails = [];
      const attachments = await preserveAttachments(
        dir,
        entries,
        this.attachments,
        signal,
        {
          ...(foreignFallback ? { allowForeignFallback: true, foreignMissingFileDetails } : {}),
          ...(offloadedImageIds.size > 0 ? { offloadedImageIds, missingOffloaded } : {}),
          ...(!foreignFallback ? { allowMissingFiles: true, missingFiles, missingFileDetails } : {}),
        },
      );
      if (missingOffloaded.length > 0 || missingFiles.length > 0) {
        const missingImgIdSet = missingOffloaded.length > 0 ? new Set(missingOffloaded.map((item) => item.attachmentId)) : null;
        const missingFileIdSet = missingFiles.length > 0 ? new Set(missingFiles.map((item) => item.attachmentId)) : null;
        const fallbackOpts = foreignFallback ? { allowForeignFallback: true } : undefined;
        for (const entry of entries) {
          if (missingImgIdSet) {
            const matchedImg = [...collectEntryImageIds(entry, fallbackOpts)].filter((id) => missingImgIdSet.has(id));
            if (matchedImg.length > 0) {
              matchedImg.sort();
              if (!entry.snapshot || typeof entry.snapshot !== 'object') entry.snapshot = {};
              entry.snapshot.offloadedMissingImageIds = matchedImg;
            }
          }
          if (missingFileIdSet) {
            const matchedFile = [...collectEntryFileIds(entry, fallbackOpts)].filter((id) => missingFileIdSet.has(id));
            if (matchedFile.length > 0) {
              matchedFile.sort();
              if (!entry.snapshot || typeof entry.snapshot !== 'object') entry.snapshot = {};
              entry.snapshot.missingFileAttachmentIds = matchedFile;
            }
          }
        }
        body = entries.map((entry) => JSON.stringify(entry)).join('\n');
        bodyBytes = Buffer.byteLength(body, 'utf8');
        if (missingOffloaded.length > 0) {
          this.log?.(
            'warn',
            `archive skipped ${missingOffloaded.length} offloaded image(s) missing from host storage (compactionId=${compactionId}, sessionId=${sessionId})`,
          );
        }
        if (missingFiles.length > 0) {
          this.log?.(
            'warn',
            `archive skipped ${missingFiles.length} historical file attachment(s) missing from host storage (compactionId=${compactionId}, sessionId=${sessionId})`,
          );
        }
      } else {
        // Keep V3 spans byte-identical when every attachment was preserved.
        let stripped = false;
        for (const entry of entries) {
          if (entry?.snapshot && typeof entry.snapshot === 'object' && Object.hasOwn(entry.snapshot, 'offloadedImageIndexes')) {
            delete entry.snapshot.offloadedImageIndexes;
            stripped = true;
          }
        }
        if (stripped) {
          body = entries.map((entry) => JSON.stringify(entry)).join('\n');
          bodyBytes = Buffer.byteLength(body, 'utf8');
        }
      }
      stage = 'write';
      signal?.throwIfAborted?.();
      const file = join(dir, `${safeSegment(compactionId)}${SPAN_ZSTD_EXT}`);
      // 第一行是**头部**：写清版本、条数与校验和。没有它，读的时候没法区分
      // "这个段本来就只有 3 条"和"文件被截断了"。校验和覆盖所有条目原文，
      // 用来发现"行数对得上但内容被改过"的情况。
      const normalizedParentSession = typeof parentSession === 'string' && parentSession.trim().length > 0 ? parentSession.trim() : null;
      const header = JSON.stringify({
        kind: 'compaction-weave/span',
        attachments,
        ...(missingOffloaded.length > 0 ? { offloadedMissingAttachments: missingOffloaded } : {}),
        ...(missingFiles.length > 0 ? { missingFileAttachments: missingFiles } : {}),
        ...(foreignFallback ? { foreignFallback: true } : {}),
        ...(normalizedParentSession ? { parentSession: normalizedParentSession } : {}),
        version: SPAN_VERSION,
        compactionId,
        sessionId,
        entries: entries.length,
        bytes: bodyBytes,
        checksum: checksum(body),
        at: new Date().toISOString(),
      });
      const payloadBuf = Buffer.from(`${header}\n${body}\n`, 'utf8');
      if (payloadBuf.byteLength > this.maxDecompressedBytes) {
        this._recordWriteFailure(
          sessionId,
          compactionId,
          Object.assign(
            new Error(`span payload size (${payloadBuf.byteLength} bytes) exceeds maxDecompressedBytes (${this.maxDecompressedBytes} bytes)`),
            {
              code: 'ARCHIVE_OVERSIZE',
              archiveOversize: true,
              archiveFailureStage: 'oversize',
              estimatedBytes: payloadBuf.byteLength,
              maxBytes: this.maxDecompressedBytes,
            },
          ),
        );
        return null;
      }
      const compressed = await zstdCompress(payloadBuf, ZSTD_OPTIONS);
      signal?.throwIfAborted?.();
      await atomicArchiveWrite(file, compressed, signal);
      if (signal?.aborted) {
        await rm(file, { force: true }).catch(() => {});
        signal.throwIfAborted?.();
      }
      const meta = extractSpanIndexMetadata(entries, { files, label });
      await this._touchIndex(sessionId, compactionId, file, entries.length, meta);
      if (signal?.aborted) {
        await this.deleteSpan(sessionId, compactionId).catch(() => {});
        signal.throwIfAborted?.();
      }
      this._invalidateSearchCache(sessionId, compactionId);
      const pendingMissingDetails = missingFiles.length > 0 ? missingFileDetails : foreignMissingFileDetails;
      if (pendingMissingDetails.length > 0) {
        this._recordWriteMissingFiles(sessionId, compactionId, pendingMissingDetails);
      }
      return file;
    } catch (err) {
      this._lastWriteMissingFiles.delete(writeKey);
      if (signal?.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError') throw err;
      const recorded =
        err && typeof err === 'object'
          ? Object.assign(new Error(safeErrorText(err)), {
              ...(err.code !== undefined ? { code: err.code } : {}),
              ...(err.syscall !== undefined ? { syscall: err.syscall } : {}),
              ...(err.cause !== undefined ? { cause: err.cause } : {}),
              archiveFailureStage: stage,
            })
          : Object.assign(new Error(safeErrorText(err)), { archiveFailureStage: stage });
      this._recordWriteFailure(sessionId, compactionId, recorded);
      return null;
    }
  }

  /** Read only an attachment owned by this verified session/span; never an arbitrary path. */
  async readAttachment(sessionId, compactionId, attachmentId, offset, limit, signal) {
    return this.readAttachmentScoped(sessionId, compactionId, attachmentId, offset, limit, null, signal);
  }

  async _resolveOwnedAttachment(sessionId, compactionId, attachmentId, scope, signal) {
    const span = scope
      ? await this.readSpanScoped(sessionId, compactionId, scope, { signal })
      : await this.readSpan(sessionId, compactionId, { signal });
    if (!span.ok) throw new Error('attachment owner archive is incomplete: ' + span.reason);
    const foreignFallback = span.header?.foreignFallback === true;
    const owned = attachmentReferences(
      span.entries,
      foreignFallback ? { allowForeignFallback: true } : undefined,
    ).find(item => item.ref.attachmentId === attachmentId);
    if (!owned) throw new Error('attachment does not belong to this span');
    const isOffloadedMissing =
      span.header?.version === 3 &&
      owned.type === 'image' &&
      Array.isArray(span.header?.offloadedMissingAttachments) &&
      span.header.offloadedMissingAttachments.some((item) => item?.attachmentId === attachmentId);
    const isMissingFile =
      span.header?.version === 3 &&
      owned.type === 'file' &&
      Array.isArray(span.header?.missingFileAttachments) &&
      span.header.missingFileAttachments.some((item) => item?.attachmentId === attachmentId);
    return { owned, ownerDir: span.ownerDir ?? this.dirFor(sessionId), isOffloadedMissing, isMissingFile };
  }

  /** Read a verified attachment from either the active session or an allowlisted fork ancestor span (read-only). */
  async readAttachmentScoped(sessionId, compactionId, attachmentId, offset, limit, scope, signal) {
    const { owned, ownerDir, isOffloadedMissing, isMissingFile } = await this._resolveOwnedAttachment(sessionId, compactionId, attachmentId, scope, signal);
    try {
      return await readAttachmentPage(ownerDir, owned.ref, offset, limit, signal);
    } catch (error) {
      if (isOffloadedMissing && error?.code === 'ARCHIVED_BLOB_MISSING') {
        throw new Error('archived image was already offloaded and removed from host storage before compaction');
      }
      if (isMissingFile && error?.code === 'ARCHIVED_BLOB_MISSING') {
        throw new Error('archived file attachment was already removed from host storage before compaction and is unavailable');
      }
      throw error;
    }
  }

  /** Inspect verified attachment metadata owned by this session/span without exposing base64 bytes or host paths. */
  async inspectAttachment(sessionId, compactionId, attachmentId, signal) {
    return this.inspectAttachmentScoped(sessionId, compactionId, attachmentId, null, signal);
  }

  /** Inspect verified attachment metadata across the active session or an allowlisted fork ancestor span (read-only). */
  async inspectAttachmentScoped(sessionId, compactionId, attachmentId, scope, signal) {
    const { owned, ownerDir, isOffloadedMissing, isMissingFile } = await this._resolveOwnedAttachment(sessionId, compactionId, attachmentId, scope, signal);
    try {
      await verifyAttachment(ownerDir, owned.ref, signal);
    } catch (error) {
      if (isOffloadedMissing && error?.code === 'ARCHIVED_BLOB_MISSING') {
        throw new Error('archived image was already offloaded and removed from host storage before compaction');
      }
      if (isMissingFile && error?.code === 'ARCHIVED_BLOB_MISSING') {
        throw new Error('archived file attachment was already removed from host storage before compaction and is unavailable');
      }
      throw error;
    }
    const ref = owned.ref;
    return {
      type: owned.type,
      attachmentId: ref.attachmentId,
      mediaType: typeof ref.mediaType === 'string' && ref.mediaType.length > 0
        ? ref.mediaType
        : (typeof ref.mimeType === 'string' && ref.mimeType.length > 0 ? ref.mimeType : null),
      width: typeof ref.width === 'number' && Number.isFinite(ref.width) ? ref.width : null,
      height: typeof ref.height === 'number' && Number.isFinite(ref.height) ? ref.height : null,
      bytes: ref.bytes,
      name: typeof ref.name === 'string' && ref.name.length > 0 ? ref.name : null,
      verified: true,
    };
  }

  async _touchIndex(sessionId, compactionId, file, count, meta = undefined) {
    return this._withIndexLock(sessionId, async () => {
      const dir = this.dirFor(sessionId);
      const indexPath = join(dir, 'index.jsonl');
      const payload = {
        compactionId,
        file,
        entries: count,
        at: new Date().toISOString(),
      };
      if (Number.isSafeInteger(meta?.startSeq) && meta.startSeq >= 0) payload.startSeq = meta.startSeq;
      if (Number.isSafeInteger(meta?.endSeq) && meta.endSeq >= 0) payload.endSeq = meta.endSeq;
      if (Number.isSafeInteger(meta?.firstSurfaceSeq) && meta.firstSurfaceSeq >= 0) payload.firstSurfaceSeq = meta.firstSurfaceSeq;
      if (Number.isSafeInteger(meta?.lastSurfaceSeq) && meta.lastSurfaceSeq >= 0) payload.lastSurfaceSeq = meta.lastSurfaceSeq;
      if (meta?.nonMonotonicSeqs === true) payload.nonMonotonicSeqs = true;
      if (Array.isArray(meta?.files) && meta.files.length > 0) payload.files = meta.files.slice(0, MAX_INDEX_FILES);
      if (typeof meta?.label === 'string' && meta.label.trim().length > 0) payload.label = meta.label.trim();
      const line = JSON.stringify(payload);
      const handle = await open(indexPath, 'a', 0o600);
      try { await handle.writeFile(line + '\n', 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      await syncDirBestEffort(dir);
    });
  }

  /**
   * Atomically remove both the archived span files and any `index.jsonl` entries
   * matching `compactionId` so aborted/rolled-back writes never leave ghost warnings.
   *
   * @param {string} sessionId
   * @param {string} compactionId
   * @returns {Promise<boolean>}
   */
  async deleteSpan(sessionId, compactionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    if (typeof compactionId !== 'string' || compactionId.length === 0) return false;
    this._lastWriteMissingFiles.delete(`${sessionId}:${compactionId}`);
    this._invalidateSearchCache(sessionId, compactionId);
    const dir = this.dirFor(sessionId);
    const seg = safeSegment(compactionId);
    await rm(join(dir, `${seg}${SPAN_ZSTD_EXT}`), { force: true }).catch(() => {});
    await rm(join(dir, `${seg}${SPAN_PLAIN_EXT}`), { force: true }).catch(() => {});

    return this._withIndexLock(sessionId, async () => {
      const indexPath = join(dir, 'index.jsonl');
      let raw;
      try {
        raw = await readFile(indexPath, 'utf8');
      } catch (error) {
        if (error?.code === 'ENOENT') {
          this._invalidateSearchCache(sessionId, compactionId);
          return true;
        }
        throw error;
      }
      const kept = [];
      let removedAny = false;
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && parsed.compactionId === compactionId) {
            removedAny = true;
            continue;
          }
        } catch {
          // Preserve corrupt/unparseable lines verbatim so `_readIndex` still detects corruption.
        }
        kept.push(line);
      }
      if (removedAny) {
        const nextText = kept.length > 0 ? `${kept.join('\n')}\n` : '';
        await atomicArchiveWrite(indexPath, nextText);
      }
      this._invalidateSearchCache(sessionId, compactionId);
      return true;
    });
  }

  async _resolveSpanFile(dir, compactionId, signal) {
    signal?.throwIfAborted();
    const seg = safeSegment(compactionId);
    const zstdPath = join(dir, `${seg}${SPAN_ZSTD_EXT}`);
    try {
      const info = await stat(zstdPath);
      signal?.throwIfAborted();
      return { path: zstdPath, compressed: true, info };
    } catch (error) {
      assertRecallActive(signal, error);
      if (error?.code !== 'ENOENT') return { error };
    }
    const plainPath = join(dir, `${seg}${SPAN_PLAIN_EXT}`);
    try {
      const info = await stat(plainPath);
      signal?.throwIfAborted();
      return { path: plainPath, compressed: false, info };
    } catch (error) {
      assertRecallActive(signal, error);
      if (error?.code !== 'ENOENT') return { error };
    }
    return null;
  }

  async _collectSpanInventory(sessionId, { includeStatMeta = false, signal } = {}) {
    signal?.throwIfAborted();
    const dir = this.dirFor(sessionId);
    const indexed = await this._readIndex(sessionId, signal);
    signal?.throwIfAborted();
    let names = [];
    let readable = true;
    try {
      names = await readdir(dir);
      signal?.throwIfAborted();
    } catch (error) {
      assertRecallActive(signal, error);
      if (error?.code !== 'ENOENT') throw new Error(`archive directory unreadable (${error?.code ?? 'I/O error'})`);
      readable = false;
    }

    // Deduplicate index.jsonl keeping the LATEST record per compactionId so
    // lossless conversion (.jsonl -> .jsonl.zstd) or re-compaction resolves cleanly.
    const latestById = new Map();
    for (const record of indexed) {
      const id = record?.compactionId;
      if (typeof id !== 'string' || id.length === 0) continue;
      latestById.set(id, record);
    }

    const seen = new Set();
    const spans = [];
    const indexedMeta = (record) => {
      const out = {};
      if (Number.isSafeInteger(record?.entries) && record.entries >= 0) out.entries = record.entries;
      if (Number.isSafeInteger(record?.startSeq) && record.startSeq >= 0) out.startSeq = record.startSeq;
      if (Number.isSafeInteger(record?.endSeq) && record.endSeq >= 0) out.endSeq = record.endSeq;
      if (Number.isSafeInteger(record?.firstSurfaceSeq) && record.firstSurfaceSeq >= 0) out.firstSurfaceSeq = record.firstSurfaceSeq;
      if (Number.isSafeInteger(record?.lastSurfaceSeq) && record.lastSurfaceSeq >= 0) out.lastSurfaceSeq = record.lastSurfaceSeq;
      if (record?.nonMonotonicSeqs === true) out.nonMonotonicSeqs = true;
      if (Array.isArray(record?.files) && record.files.length > 0) {
        const cleanFiles = record.files.filter((f) => typeof f === 'string' && f.trim().length > 0).slice(0, MAX_INDEX_FILES);
        if (cleanFiles.length > 0) out.files = cleanFiles;
      }
      if (typeof record?.label === 'string' && record.label.trim().length > 0) out.label = record.label.trim();
      return out;
    };
    const statFields = (info) =>
      includeStatMeta
        ? {
            mtimeMs: info?.mtimeMs ?? null,
            ctimeMs: info?.ctimeMs ?? null,
            ino: info?.ino ?? null,
          }
        : {};
    const latestResults = await mapWithConcurrency(
      [...latestById.entries()],
      SEARCH_READ_CONCURRENCY,
      async ([id, record]) => ({ id, record, resolved: await this._resolveSpanFile(dir, id, signal) }), signal,
    );
    for (const { id, record, resolved } of latestResults) {
      seen.add(id);
      const fallbackPath = typeof record?.file === 'string' && record.file ? record.file : join(dir, `${safeSegment(id)}${SPAN_ZSTD_EXT}`);
      if (resolved && !resolved.error) {
        spans.push({
          compactionId: id,
          path: resolved.path,
          bytes: resolved.info.size,
          modified: resolved.info.mtime?.toISOString() ?? record?.at ?? '',
          present: true,
          ...statFields(resolved.info),
          ...indexedMeta(record),
        });
      } else {
        spans.push({
          compactionId: id,
          path: fallbackPath,
          bytes: 0,
          modified: record?.at ?? '',
          present: false,
          ...statFields(null),
          ...indexedMeta(record),
        });
      }
    }

    if (readable) {
      const discovered = new Map();
      for (const name of names) {
        if (name === 'index.jsonl') continue;
        if (name.endsWith(SPAN_ZSTD_EXT)) {
          const id = name.slice(0, -SPAN_ZSTD_EXT.length);
          if (id) discovered.set(id, { name, compressed: true });
        } else if (name.endsWith(SPAN_PLAIN_EXT)) {
          const id = name.slice(0, -SPAN_PLAIN_EXT.length);
          if (id && !discovered.has(id)) discovered.set(id, { name, compressed: false });
        }
      }
      const unindexed = [];
      for (const [id, entry] of discovered.entries()) {
        if (seen.has(id)) continue;
        seen.add(id);
        unindexed.push({ id, path: join(dir, entry.name) });
      }
      const unindexedStats = await mapWithConcurrency(unindexed, SEARCH_READ_CONCURRENCY, async ({ id, path }) => {
        try {
          const info = await stat(path);
          return { id, path, ok: true, info };
        } catch (error) {
          assertRecallActive(signal, error);
          return { id, path, ok: false, info: null };
        }
      }, signal);
      for (const { id, path, ok, info } of unindexedStats) {
        if (ok) {
          spans.push({
            compactionId: id,
            path,
            bytes: info.size,
            modified: info.mtime.toISOString(),
            present: true,
            ...statFields(info),
          });
        } else {
          spans.push({
            compactionId: id,
            path,
            bytes: 0,
            modified: '',
            present: false,
            ...statFields(null),
          });
        }
      }
    }

    spans.sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
    return spans;
  }

  /**
   * 列出某会话归档过的所有压缩段（新的在前）。
   *
   * ⚠️ 只扫目录是不够的。`index.jsonl` 记着"这个会话本该有哪些段"，
   * 而目录只反映"现在还在哪些文件"。两者不一致时（文件被删、被挪走、
   * 目录读不出来），只扫目录会得出"这里本来就只有这些"的结论 ——
   * 于是搜索对一个已经丢失的段说"历史里没有"。这里以索引为准枚举，
   * 用 `present` 标出文件还在不在。
   */
  async listSpans(sessionId, { signal } = {}) {
    return this._collectSpanInventory(sessionId, { includeStatMeta: false, signal });
  }

  async _listSpansForSearch(sessionId, { signal } = {}) {
    return this._collectSpanInventory(sessionId, { includeStatMeta: true, signal });
  }

  /**
   * 读 `index.jsonl` 的全部记录。坏行/读失败明确报错；不能据残缺索引宣称无历史。
   */
  async _readIndex(sessionId, signal) {
    const indexPath = join(this.dirFor(sessionId), 'index.jsonl');
    let raw;
    try { raw = await readFile(indexPath, { encoding: 'utf8', signal }); }
    catch (error) {
      assertRecallActive(signal, error);
      if (error?.code === 'ENOENT') return [];
      throw new Error(`archive index unreadable (${error?.code ?? 'I/O error'})`);
    }
    const out = [];
    for (const [i, line] of raw.split('\n').entries()) {
      if (signal && i % 256 === 0) await yieldToRecallCancellation(signal);
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (!record || typeof record.compactionId !== 'string' || !record.compactionId || !Number.isSafeInteger(record.entries) || record.entries < 0) throw new Error('invalid record');
        out.push(record);
      } catch { throw new Error(`archive index is incomplete or corrupt at line ${i + 1}; search cannot prove absence`); }
    }
    return out;
  }

  /**
   * 读一个归档段的全部条目。
   *
   * ⚠️ 坏行**不能静默跳过**。以前 `catch {}` 一吞，用户拿到的是"看起来完整"的
   * 部分原文 —— 回查的人无从判断少了什么。现在返回结构化结果：
   *   - `ok: true`  → 头部、条数、校验和三者都对得上
   *   - `ok: false` → 带上 `reason` 与 `damaged` 明细，调用方必须把它告诉用户
   *
   * @param {string} sessionId
   * @param {string} compactionId
   * @returns {Promise<{ok:boolean, entries:any[], reason?:string, expected?:number, actual?:number, damaged?:number[], header?:any}>}
   */
  async readSpan(sessionId, compactionId, options = {}) {
    const dir = this.dirFor(sessionId);
    return this._readSpanFromDir(dir, sessionId, compactionId, options);
  }

  async _readSpanFromDir(dir, expectedSessionId, compactionId, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const seg = safeSegment(compactionId);
    const zstdFile = join(dir, `${seg}${SPAN_ZSTD_EXT}`);
    const plainFile = join(dir, `${seg}${SPAN_PLAIN_EXT}`);
    let raw;
    let compressedBuf = null;
    try {
      compressedBuf = await readFile(zstdFile, { signal });
      signal?.throwIfAborted();
    } catch (error) {
      assertRecallActive(signal, error);
      if (error?.code !== 'ENOENT') {
        return { ok: false, entries: [], reason: 'unreadable' };
      }
    }
    if (compressedBuf !== null) {
      const maxOutputLength =
        Number.isSafeInteger(options?.maxDecompressedBytes) && options.maxDecompressedBytes > 0
          ? options.maxDecompressedBytes
          : this.maxDecompressedBytes;
      try {
        const plainBuf = await zstdDecompress(compressedBuf, { maxOutputLength });
        signal?.throwIfAborted();
        raw = plainBuf.toString('utf8');
      } catch (error) {
        assertRecallActive(signal, error);
        return { ok: false, entries: [], reason: 'damaged' };
      }
    } else {
      try {
        raw = await readFile(plainFile, { encoding: 'utf8', signal });
        signal?.throwIfAborted();
      } catch (error) {
        assertRecallActive(signal, error);
        return { ok: false, entries: [], reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
      }
    }

    const lines = raw.split('\n');
    let header;
    let start = 0;
    if (lines.length > 0 && lines[0].trim().length > 0) {
      try {
        const first = JSON.parse(lines[0]);
        if (first && typeof first === 'object' && first.kind === 'compaction-weave/span') {
          header = first;
          start = 1;
        }
      } catch {
        // 第一行不是 JSON：按旧格式（无头部）处理，下面会按"无头部"判定。
      }
    }

    const includeRawLines = options?.includeRawLines === true;
    const entries = [];
    const rawLines = includeRawLines ? [] : null;
    const damaged = [];
    for (let index = start; index < lines.length; index += 1) {
      if (signal && (index - start) % 64 === 0) await yieldToRecallCancellation(signal);
      const trimmed = lines[index].trim();
      if (trimmed.length === 0) continue;
      try {
        entries.push(JSON.parse(trimmed));
        if (rawLines) rawLines.push(trimmed);
      } catch {
        damaged.push(index + 1);
      }
    }

    if (damaged.length > 0) {
      return { ok: false, entries, damaged, reason: 'damaged', header };
    }
    if (header === undefined) {
      // 没有头部 = 旧格式或外部写入。条数无从校验，明确说"未校验"而不是"完整"。
      return { ok: false, entries, reason: 'unverified', header };
    }
    // ⚠️ 头部里的每一个字段都要**核对**，不能只看它存在。
    // 只核 `entries` 与 `checksum` 时，把 `version` 改成 999、`bytes` 改成 0
    // 仍然读成 `ok: true` —— 头部退化成一个可以随便写的注释，校验和也就
    // 只剩"内容没被改过"，说不出"这是不是我写的那一段"。
    if (header.version !== SPAN_VERSION && header.version !== 2) {
      return { ok: false, entries, reason: 'version', expected: SPAN_VERSION, actual: header.version, header };
    }
    const headerSessionId = typeof header.sessionId === 'string' && header.sessionId.length > 0 ? header.sessionId : null;
    if (header.compactionId !== compactionId || !headerSessionId) {
      return {
        ok: false,
        entries,
        reason: 'identity',
        expected: { sessionId: expectedSessionId, compactionId },
        actual: { sessionId: header.sessionId, compactionId: header.compactionId },
        header,
      };
    }
    if (typeof expectedSessionId === 'string') {
      if (headerSessionId !== expectedSessionId) {
        return {
          ok: false,
          entries,
          reason: 'identity',
          expected: { sessionId: expectedSessionId, compactionId },
          actual: { sessionId: headerSessionId, compactionId: header.compactionId },
          header,
        };
      }
    } else {
      const expectedOwnerDirName = `s-${createHash('sha256').update(headerSessionId).digest('hex')}`;
      if (basename(dir) !== expectedOwnerDirName) {
        return {
          ok: false,
          entries,
          reason: 'identity',
          expected: { ownerDir: expectedOwnerDirName, compactionId },
          actual: { ownerDir: basename(dir), compactionId: header.compactionId },
          header,
        };
      }
    }
    if (header.entries !== entries.length) {
      return { ok: false, entries, reason: 'truncated', expected: header.entries, actual: entries.length, header };
    }
    const body = entries.map((entry) => JSON.stringify(entry)).join('\n');
    if (header.bytes !== Buffer.byteLength(body, 'utf8')) {
      return { ok: false, entries, reason: 'bytes', expected: header.bytes, actual: Buffer.byteLength(body, 'utf8'), header };
    }
    // ⚠️ 校验和必须**存在且合法**。
    // 早先只在"checksum 是字符串"时才核对，缺失就直接跳到 ok —— 于是把校验和
    // 整行删掉、再把正文改成等长内容，仍然读成"完整"。校验和是可选的装饰时，
    // 它保护的就不是内容，而是"没改过头部的人"。
    if (typeof header.checksum !== 'string' || !/^[0-9a-f]{8}$/i.test(header.checksum)) {
      return { ok: false, entries, reason: 'checksum', header };
    }
    if (header.checksum !== checksum(body)) {
      return { ok: false, entries, reason: 'checksum', header };
    }
    // Reject V3 missing-file metadata fields if injected into legacy Version 2 spans.
    if (
      header.version === 2 &&
      (header.missingFileAttachments !== undefined ||
        entries.some((entry) => entry?.snapshot && typeof entry.snapshot === 'object' && Object.hasOwn(entry.snapshot, 'missingFileAttachmentIds')))
    ) {
      return { ok: false, entries, reason: 'attachment', detail: 'attachment manifest mismatch', header };
    }
    // Version 2 verified text/structure only. Version 3 also verifies every binary.
    if (header.version === 3) {
      try {
        const foreignFallback = header.foreignFallback === true;
        const fallbackOpts = foreignFallback ? { allowForeignFallback: true } : undefined;
        const refs = attachmentReferences(entries, fallbackOpts);
        const bodyMissingImageIds = collectVerifiedBodyMissingImageIds(entries, { allowForeignFallback: foreignFallback });
        const bodyMissingFileIds = collectVerifiedBodyMissingFileIds(entries, { allowForeignFallback: foreignFallback });
        if (foreignFallback && (bodyMissingFileIds.size > 0 || header.missingFileAttachments !== undefined)) {
          throw new Error('attachment manifest mismatch');
        }
        const expectedPreserved = [];
        const expectedMissingOffloaded = [];
        const expectedMissingFiles = [];
        const preservedRefs = [];
        for (const item of refs) {
          const record = { type: item.type, attachmentId: item.ref.attachmentId, bytes: item.ref.bytes };
          if (item.type === 'image' && bodyMissingImageIds.has(item.ref.attachmentId)) {
            expectedMissingOffloaded.push(record);
          } else if (item.type === 'file' && bodyMissingFileIds.has(item.ref.attachmentId)) {
            expectedMissingFiles.push(record);
          } else {
            expectedPreserved.push(record);
            preservedRefs.push(item);
          }
        }
        verifyMissingAttachmentsHeader(header.offloadedMissingAttachments, expectedMissingOffloaded, 'image');
        verifyMissingAttachmentsHeader(header.missingFileAttachments, expectedMissingFiles, 'file');

        let toVerify = preservedRefs;
        if (foreignFallback) {
          if (!Array.isArray(header.attachments)) throw new Error('attachment manifest mismatch');
          const refByKey = new Map(preservedRefs.map(item => [`${item.type}:${item.ref.attachmentId}`, item]));
          const seenKeys = new Set();
          toVerify = [];
          for (const recorded of header.attachments) {
            if (!isCanonicalAttachmentRecord(recorded)) throw new Error('attachment manifest mismatch');
            const key = `${recorded.type}:${recorded.attachmentId}`;
            if (seenKeys.has(key)) throw new Error('attachment manifest mismatch');
            seenKeys.add(key);
            if (
              (recorded.type === 'image' && bodyMissingImageIds.has(recorded.attachmentId)) ||
              (recorded.type === 'file' && bodyMissingFileIds.has(recorded.attachmentId))
            ) {
              throw new Error('attachment manifest mismatch');
            }
            const matched = refByKey.get(key);
            if (!matched || matched.ref.bytes !== recorded.bytes) {
              throw new Error('attachment manifest mismatch');
            }
            toVerify.push(matched);
          }
        } else if (JSON.stringify(expectedPreserved) !== JSON.stringify(header.attachments)) {
          throw new Error('attachment manifest mismatch');
        }
        if (options.verifyAttachments === 'stat') {
          for (const {ref} of toVerify) {
            signal?.throwIfAborted();
            await statAttachment(dir, ref);
          }
          signal?.throwIfAborted();
          return {
            ok: true,
            entries,
            header,
            binaryVerified: false,
            ownerDir: dir,
            ownerSessionId: headerSessionId,
            ...(rawLines ? { rawLines } : {}),
          };
        }
        for (const {ref} of toVerify) await readAttachmentPage(dir, ref, 0, 1, signal);
        signal?.throwIfAborted();
      } catch (error) {
        assertRecallActive(signal, error);
        return { ok: false, entries, reason: 'attachment', detail: error.message, header };
      }
    }
    return {
      ok: true,
      entries,
      header,
      binaryVerified: header.version === 3,
      ownerDir: dir,
      ownerSessionId: headerSessionId,
      ...(rawLines ? { rawLines } : {}),
    };
  }

  _normalizeArchiveScope(scope) {
    const allowedSet = new Set();
    const rawIds = Array.isArray(scope?.allowedCompactionIds)
      ? scope.allowedCompactionIds
      : scope?.allowedCompactionIds instanceof Set
        ? [...scope.allowedCompactionIds]
        : [];
    for (const rawId of rawIds) {
      if (typeof rawId !== 'string') continue;
      const trimmed = rawId.trim();
      if (!trimmed) continue;
      try {
        if (safeSegment(trimmed) === trimmed) allowedSet.add(trimmed);
      } catch {
        /* ignore unsafe ids */
      }
    }
    const parentHints = [];
    const seenHints = new Set();
    const rawHints = Array.isArray(scope?.parentSessionHints) ? scope.parentSessionHints : [];
    for (const hint of rawHints) {
      if (typeof hint !== 'string' || !hint.trim() || seenHints.has(hint.trim())) continue;
      seenHints.add(hint.trim());
      parentHints.push(hint.trim());
    }
    return { allowedSet, parentHints };
  }

  async _candidateExternalDirs(sessionId, parentHints = [], signal) {
    signal?.throwIfAborted();
    const currentDirName = basename(this.dirFor(sessionId));
    let entries;
    try {
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      assertRecallActive(signal, error);
      return [];
    }
    signal?.throwIfAborted();
    const byName = new Map();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!SHA256_HEX_RE.test(entry.name)) continue;
      if (entry.name === currentDirName) continue;
      byName.set(entry.name, join(this.root, entry.name));
    }
    if (byName.size === 0) return [];
    const ordered = [];
    const picked = new Set();
    for (const hint of parentHints) {
      if (hint === sessionId) continue;
      const dirName = `s-${createHash('sha256').update(hint).digest('hex')}`;
      const candidatePath = byName.get(dirName);
      if (!candidatePath || picked.has(dirName)) continue;
      try {
        signal?.throwIfAborted();
        const info = await lstat(candidatePath);
        signal?.throwIfAborted();
        if (!info.isDirectory()) continue;
      } catch (error) {
        assertRecallActive(signal, error);
        continue;
      }
      picked.add(dirName);
      ordered.push(candidatePath);
    }
    for (const [dirName, candidatePath] of byName.entries()) {
      if (picked.has(dirName)) continue;
      try {
        signal?.throwIfAborted();
        const info = await lstat(candidatePath);
        signal?.throwIfAborted();
        if (!info.isDirectory()) continue;
      } catch (error) {
        assertRecallActive(signal, error);
        continue;
      }
      ordered.push(candidatePath);
    }
    return ordered;
  }

  async _locateAndReadExternalScopedSpan(sessionId, compactionId, scope, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const normalizedScope =
      options.normalizedScope ?? this._normalizeArchiveScope(scope);
    const { allowedSet, parentHints } = normalizedScope;
    if (!allowedSet.has(compactionId)) return null;

    // A verified copy wins over any partial one, including an owner that was healthy when cached.
    let partial = null;
    let unverified = false;
    const readCandidate = async (ownerDir, resolved) => {
      if (!resolved || resolved.error) return null;
      const read = await this._readSpanFromDir(ownerDir, null, compactionId, options);
      signal?.throwIfAborted();
      if (read.ok) return { read, resolved, ownerDir };
      if (read.reason === 'missing' || read.reason === 'identity') return null;
      if (hasMatchingSpanOwner(read, ownerDir, compactionId)) partial ??= { read, resolved, ownerDir };
      else unverified = true;
      return null;
    };

    // An ID can be reused by unrelated sessions. A warm lookup must honor
    // the same parent order as a cold lookup, including partial-copy fallback.
    const cached = this._getCachedScopedOwnerDir(compactionId);
    const cachedOwnerDir = !parentHints.length || cached === this.dirFor(parentHints[0]) ? cached : null;
    if (cachedOwnerDir && basename(cachedOwnerDir) !== basename(this.dirFor(sessionId))) {
      const resolved = await this._resolveSpanFile(cachedOwnerDir, compactionId, signal);
      signal?.throwIfAborted();
      const hit = await readCandidate(cachedOwnerDir, resolved);
      if (hit) return hit;
      this._scopedOwnerDirCache.delete(compactionId);
    }

    const candidateDirs =
      typeof options.getCandidateExternalDirs === 'function'
        ? await options.getCandidateExternalDirs()
        : Array.isArray(options.candidateExternalDirs)
          ? options.candidateExternalDirs
          : await this._candidateExternalDirs(sessionId, parentHints, signal);
    signal?.throwIfAborted();
    const dirs = Array.isArray(candidateDirs) ? candidateDirs : [];
    for (let offset = 0; offset < dirs.length; offset += SEARCH_READ_CONCURRENCY) {
      const slice = dirs.slice(offset, offset + SEARCH_READ_CONCURRENCY).filter(dir => dir !== cachedOwnerDir);
      const probes = await mapWithConcurrency(slice, SEARCH_READ_CONCURRENCY, async (ownerDir) => ({
        ownerDir,
        resolved: await this._resolveSpanFile(ownerDir, compactionId, signal),
      }), signal);
      for (const { ownerDir, resolved } of probes) {
        const hit = await readCandidate(ownerDir, resolved);
        if (!hit) continue;
        this._setCachedScopedOwnerDir(compactionId, ownerDir);
        return hit;
      }
    }
    // A headerless file can only establish uncertainty. Never project its body, path or owner.
    if (partial || !unverified) return partial;
    return { unverified: true, read: { ok: false, entries: [], reason: 'unverified' } };
  }

  /** Read a span from the active session or, if allowlisted by session pointers, read-only from its verified owner dir. */
  async readSpanScoped(sessionId, compactionId, scope, options = {}) {
    options.signal?.throwIfAborted();
    const local = await this.readSpan(sessionId, compactionId, options);
    options.signal?.throwIfAborted();
    if (local.ok || local.reason !== 'missing') return local;
    const ext = await this._locateAndReadExternalScopedSpan(sessionId, compactionId, scope, options);
    options.signal?.throwIfAborted();
    // Direct reads disclose no evidence of a file until its owner is established.
    return ext && !ext.unverified ? ext.read : local;
  }

  /** List spans in the active session plus any read-only allowlisted spans cited from parent/forked checkpoints. */
  async listSpansScoped(sessionId, scope, { signal } = {}) {
    signal?.throwIfAborted();
    const localSpans = await this.listSpans(sessionId, { signal });
    signal?.throwIfAborted();
    const normalizedScope = this._normalizeArchiveScope(scope);
    const { allowedSet, parentHints } = normalizedScope;
    const localIds = new Set(localSpans.map((span) => span.compactionId));
    const missingAllowed = [...allowedSet].filter((cid) => !localIds.has(cid));
    if (missingAllowed.length === 0) return localSpans;

    let candidateDirsPromise = null;
    const readParentDirs = () => {
      candidateDirsPromise ??= this._candidateExternalDirs(sessionId, parentHints, signal);
      return candidateDirsPromise;
    };

    const externalResults = await mapWithConcurrency(missingAllowed, SEARCH_READ_CONCURRENCY, async (cid) => {
      const ext = await this._locateAndReadExternalScopedSpan(sessionId, cid, scope, {
        verifyAttachments: 'stat',
        signal, normalizedScope,
        getCandidateExternalDirs: readParentDirs,
      });
      if (!ext || !ext.read?.ok) return null;
      const meta = extractSpanIndexMetadata(ext.read.entries ?? []);
      return {
        compactionId: cid,
        path: ext.resolved.path,
        bytes: ext.resolved.info?.size ?? 0,
        modified: ext.resolved.info?.mtime?.toISOString() ?? '',
        present: true,
        inherited: true,
        ...(Number.isSafeInteger(meta.startSeq) ? { startSeq: meta.startSeq } : {}),
        ...(Number.isSafeInteger(meta.endSeq) ? { endSeq: meta.endSeq } : {}),
        ...(Array.isArray(meta.files) && meta.files.length > 0 ? { files: meta.files } : {}),
      };
    }, signal);
    const merged = [...localSpans, ...externalResults.filter(Boolean)];
    merged.sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
    return merged;
  }

  /** Locate `seq` across local spans first, then allowlisted external fork-ancestor spans (read-only). */
  async findSpanBySeqScoped(sessionId, seq, scope, { signal, batch } = {}) {
    signal?.throwIfAborted();
    const spans = batch?.inventory ?? await this.listSpans(sessionId, { signal });
    signal?.throwIfAborted();
    if (batch) batch.inventory = spans;
    const local = await this.findSpanBySeq(sessionId, seq, { signal, batch, spans });
    signal?.throwIfAborted();
    if (local.found || !Number.isSafeInteger(seq) || seq < 0) return local;

    // Never let a parent with an overlapping coordinate or local id mask local evidence.
    const normalizedScope = this._normalizeArchiveScope(scope);
    const { allowedSet, parentHints } = normalizedScope;
    if (!allowedSet.size) return local;
    const localIds = new Set(spans.map(span => span.compactionId));
    let dirs = batch?.parentDirs;
    const readParentDirs = () => {
      dirs ??= this._candidateExternalDirs(sessionId, parentHints, signal);
      if (batch) batch.parentDirs = dirs;
      return dirs;
    };
    const unreadable = [...local.unreadable];
    for (const compactionId of allowedSet) {
      if (localIds.has(compactionId)) continue;
      signal?.throwIfAborted();
      const read = async () => {
        const ext = await this._locateAndReadExternalScopedSpan(sessionId, compactionId, scope, {
          signal, verifyAttachments: 'stat', normalizedScope, getCandidateExternalDirs: readParentDirs,
        });
        if (!ext || ext.unverified) return ext?.read;
        return { ...ext.read, ownerDir: ext.ownerDir };
      };
      const result = batch ? await batch.readSpan(compactionId, read) : await read();
      signal?.throwIfAborted();
      if (!result) continue;
      if (!result.ok) unreadable.push({ compactionId, reason: result.reason ?? 'unknown' });
      if (result.entries?.some(entry => entry?.seq === seq)) {
        return { found: true, compactionId, result, unreadable, ownerDir: result.ownerDir, inherited: true };
      }
    }
    return { found: false, unreadable };
  }

  /** Batch-search local spans plus allowlisted external fork-ancestor spans (read-only, without polluting parent caches). */
  async searchBatchScoped(sessionId, queriesInput, scope, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const normalizedScope = this._normalizeArchiveScope(scope);
    const { allowedSet, parentHints } = normalizedScope;
    if (allowedSet.size === 0) return this.searchBatch(sessionId, queriesInput, options);

    const localSpans = await this.listSpans(sessionId, { signal });
    signal?.throwIfAborted();
    const localIds = new Set(localSpans.map((span) => span.compactionId));
    const missingAllowed = [...allowedSet].filter((cid) => !localIds.has(cid));
    if (missingAllowed.length === 0) return this.searchBatch(sessionId, queriesInput, options);

    let candidateDirsPromise = null;
    const readParentDirs = () => {
      candidateDirsPromise ??= this._candidateExternalDirs(sessionId, parentHints, signal);
      return candidateDirsPromise;
    };

    const externalPrepared = [];
    const extUnreadable = [];
    let extScanned = 0;
    const extReads = await mapWithConcurrency(missingAllowed, SEARCH_READ_CONCURRENCY, async (cid) => ({
      cid,
      ext: await this._locateAndReadExternalScopedSpan(sessionId, cid, scope, {
        verifyAttachments: 'stat',
        includeRawLines: true,
        signal, normalizedScope,
        getCandidateExternalDirs: readParentDirs,
      }),
    }), signal);
    for (const { cid, ext } of extReads) {
      if (signal) await yieldToRecallCancellation(signal);
      if (!ext) continue;
      extScanned += 1;
      if (ext.read?.ok === true) {
        externalPrepared.push(
          prepareSpanForSearch({
            compactionId: cid,
            entries: Array.isArray(ext.read.entries) ? ext.read.entries : [],
          }),
        );
      } else {
        extUnreadable.push({ compactionId: cid, reason: ext.read?.reason ?? 'unknown' });
      }
    }
    if (externalPrepared.length === 0 && extUnreadable.length === 0) {
      return this.searchBatch(sessionId, queriesInput, options);
    }

    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20;
    const searchOrder = options.order === 'chronological' ? 'chronological' : 'relevance';
    const contextChars =
      Number.isFinite(options.contextChars) && options.contextChars > 0
        ? Math.max(120, Math.min(1200, Math.round(options.contextChars)))
        : undefined;
    const excerptFn = contextChars !== undefined
      ? (text, at, len) => excerptAround(text, at, len, contextChars)
      : excerptAround;
    const stripAddedScore = options.includeScores !== true;
    const localOutcomes = await this.searchBatch(sessionId, queriesInput, {
      ...options,
      includeScores: true,
    });
    signal?.throwIfAborted();
    const extIndex = externalPrepared.length > 0 ? new CompactBM25FIndex(externalPrepared) : null;

    const outcomes = [];
    for (const { query, result } of localOutcomes) {
      if (signal) await yieldToRecallCancellation(signal);
      const baseResult = result ?? { hits: [], totalMatches: 0, scanned: 0, unreadable: [] };
      const localHits = Array.isArray(baseResult.hits) ? baseResult.hits : [];
      const extResult = extIndex
        ? extIndex.search(query, {
            limit,
            order: searchOrder,
            excerptFn,
            ...(contextChars !== undefined ? { contextChars } : {}),
            includeScores: true,
          })
        : { hits: [], totalMatches: 0 };
      const extHits = Array.isArray(extResult?.hits) ? extResult.hits : [];
      const combined = [...localHits, ...extHits];
      if (searchOrder === 'chronological') {
        combined.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      } else {
        combined.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.seq ?? 0) - (a.seq ?? 0));
      }
      const sliced = combined.slice(0, limit).map((hit) => {
        if (!stripAddedScore || !hit || typeof hit !== 'object' || !('score' in hit)) return hit;
        const { score: _omit, ...rest } = hit;
        return rest;
      });
      const localTotal = Number.isSafeInteger(baseResult.totalMatches) ? baseResult.totalMatches : localHits.length;
      const extTotal = Number.isSafeInteger(extResult?.totalMatches) ? extResult.totalMatches : extHits.length;
      const mergedUnreadable = [...(Array.isArray(baseResult.unreadable) ? baseResult.unreadable : [])];
      for (const bad of extUnreadable) {
        if (!mergedUnreadable.some((item) => item?.compactionId === bad.compactionId)) {
          mergedUnreadable.push(bad);
        }
      }
      outcomes.push({
        query,
        result: {
          hits: sliced,
          totalMatches: localTotal + extTotal,
          scanned: (baseResult.scanned ?? 0) + extScanned,
          unreadable: mergedUnreadable,
        },
      });
    }
    if (signal) await yieldToRecallCancellation(signal);
    return outcomes;
  }

  /**
   * Locate the archived span containing `seq` (using indexed `[startSeq, endSeq]` hints
   * first and falling back to unindexed/legacy spans). Reports unreadable spans on miss.
   *
   * @param {string} sessionId
   * @param {number} seq
   * @returns {Promise<{found:boolean, compactionId?:string, result?:any, unreadable:Array<{compactionId:string, reason:string}>}>}
   */
  async findSpanBySeq(sessionId, seq, { signal, batch, spans: inventory } = {}) {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return { found: false, unreadable: [] };
    }
    const spans = inventory ?? batch?.inventory ?? await this.listSpans(sessionId, { signal });
    signal?.throwIfAborted();
    if (batch) batch.inventory = spans;
    const unreadable = [];
    const seen = new Set();

    const tryRead = async (span) => {
      if (signal && seen.size % 32 === 0) await yieldToRecallCancellation(signal);
      seen.add(span.compactionId);
      if (span.present === false) {
        unreadable.push({ compactionId: span.compactionId, reason: 'missing' });
        return null;
      }
      signal?.throwIfAborted();
      const read = () => this.readSpan(sessionId, span.compactionId, { verifyAttachments: 'stat', signal });
      const result = batch ? await batch.readSpan(span.compactionId, read) : await read();
      signal?.throwIfAborted();
      if (!result?.ok) {
        unreadable.push({ compactionId: span.compactionId, reason: result?.reason ?? 'unknown' });
      }
      const entries = Array.isArray(result?.entries) ? result.entries : [];
      if (entries.some((entry) => entry?.seq === seq)) {
        return { found: true, compactionId: span.compactionId, result, unreadable };
      }
      return null;
    };

    const indexedMatches = [];
    const legacyOrUnbounded = [];
    const nonMatchingIndexed = [];
    for (const [index, span] of spans.entries()) {
      if (signal && index > 0 && index % 256 === 0) await yieldToRecallCancellation(signal);
      const hasBounds = Number.isSafeInteger(span?.startSeq) && Number.isSafeInteger(span?.endSeq);
      if (hasBounds) {
        if (seq >= span.startSeq && seq <= span.endSeq) indexedMatches.push(span);
        else nonMatchingIndexed.push(span);
      } else {
        legacyOrUnbounded.push(span);
      }
    }

    for (const span of indexedMatches) {
      const hit = await tryRead(span);
      if (hit) return hit;
    }
    for (const span of legacyOrUnbounded) {
      if (seen.has(span.compactionId)) continue;
      const hit = await tryRead(span);
      if (hit) return hit;
    }
    for (const span of nonMatchingIndexed) {
      if (span.present === false) {
        unreadable.push({ compactionId: span.compactionId, reason: 'missing' });
      }
    }
    return { found: false, unreadable };
  }

  /**
   * 在一个会话的全部归档里做全文搜索。
   *
   * ⚠️ 返回值不能只是命中数组。"没搜到"有两种完全不同的含义：
   * - 所有归档都**完整**读过了，确实没有 → 用户可以直接相信"历史里没有"；
   * - 有归档读**不完整**（截断/校验和不对/坏行）→ 那一段里可能有，
   *   只是看不见。
   * 早先只在命中时附 `incomplete`，无命中就把读取失败状态丢了，于是
   * `history_search` 会对着一个截断的归档说"No archived span contains …" ——
   * 比不作答更糟，因为用户会据此认为那条约束从来没存在过。
   *
   * @returns {Promise<{hits: any[], scanned: number, unreadable: {compactionId:string, reason:string}[]}>}
   */
  async search(sessionId, query, options = {}) {
    const [outcome] = await this.searchBatch(sessionId, [query], options);
    return outcome?.result ?? { hits: [], totalMatches: 0, scanned: 0, unreadable: [] };
  }

  // Cached and fresh spans share a memory limit. Only return a prepared span while the batch still fits.
  async _collectSearchSpan(batch, { span, cached, read }, incomplete) {
    const { preparedSpans, queryStates, streamOptions, collectStreamResultForState, signal } = batch;
    const { compactionId } = span;
    const entries = read?.entries ?? [];
    if (batch.streaming && !cached) {
      const results = prepareStreamingBatchFromRawSpan({
        compactionId, entries, rawLines: read.rawLines ?? null, queries: batch.queryTexts, incomplete, ...streamOptions,
      });
      queryStates.forEach((state, index) => collectStreamResultForState(state, results[index]));
      return null;
    }

    const prepared = cached?.prepared ?? prepareSpanForSearch({ compactionId, entries, incomplete });
    const bytes = cached?.bytes ?? estimatePreparedSpanBytes(prepared);
    preparedSpans.push(prepared);
    if (!batch.streaming && batch.preparedBytes + bytes <= this.maxSearchCacheSessionBytes) {
      batch.preparedBytes += bytes;
      return prepared;
    }

    // Flush the prefix and the crossing span in order before admitting raw streaming candidates.
    if (!batch.streaming) {
      batch.streaming = true;
      this._dropSearchIndex(batch.sessionCache);
    }
    for (const candidate of preparedSpans) {
      for (const state of queryStates) {
        if (signal) await yieldToRecallCancellation(signal);
        collectStreamResultForState(state, prepareStreamingSpanCandidate(candidate, state.query, streamOptions));
      }
    }
    preparedSpans.length = 0;
    return null;
  }

  /**
   * Single-pass batch search across `queries` for a session archive.
   * Each span is read/decompressed/verified at most once across all queries with
   * controlled read concurrency, stopping cache insertion once streaming triggers,
   * and raw-JSONL pre-screening uncached streaming spans before full tokenization.
   *
   * @param {string} sessionId
   * @param {readonly string[]} queries
   * @param {object} [options]
   * @returns {Promise<Array<{ query: string, result: { hits: any[], totalMatches: number, scanned: number, unreadable: {compactionId:string, reason:string}[] } }>>}
   */
  async searchBatch(sessionId, queriesInput, options = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20;
    const searchOrder = options.order === 'chronological' ? 'chronological' : 'relevance';
    const contextChars =
      Number.isFinite(options.contextChars) && options.contextChars > 0
        ? Math.max(120, Math.min(1200, Math.round(options.contextChars)))
        : undefined;
    const excerptFn = contextChars !== undefined
      ? (text, at, len) => excerptAround(text, at, len, contextChars)
      : excerptAround;
    const rawQueries = Array.isArray(queriesInput) ? queriesInput : [queriesInput];
    const queryStrings = rawQueries.map((q) => String(q ?? ''));
    const activeEntries = [];
    for (let i = 0; i < queryStrings.length; i += 1) {
      if (queryStrings[i].trim().length > 0) {
        activeEntries.push({ outIdx: i, query: queryStrings[i] });
      }
    }
    if (activeEntries.length === 0) {
      return queryStrings.map((q) => ({
        query: q,
        result: { hits: [], totalMatches: 0, scanned: 0, unreadable: [] },
      }));
    }

    const spans = await this._listSpansForSearch(sessionId, { signal });
    signal?.throwIfAborted();
    const sessionCache = this._touchSearchSessionCache(sessionId);
    const unreadable = [];
    const preparedSpans = [];
    const compactTextChars = Math.max(512, Math.min(2048, Math.floor(this.maxSearchCacheSessionBytes / 8)));
    const maxDocsPerSpan = Math.max(limit * 4, 40);

    const makeEmptyCorpusStats = () => ({
      totalDocs: 0,
      totalUserLen: 0,
      totalAssistantLen: 0,
      totalToolLen: 0,
      totalCausalLen: 0,
      countUserDocs: 0,
      countAssistantDocs: 0,
      countToolDocs: 0,
      countCausalDocs: 0,
    });

    const queryStates = activeEntries.map(({ outIdx, query }) => ({
      outIdx,
      query,
      streamCandidateSpans: [],
      streamCandidateBytes: 0,
      droppedStreamingExactMatches: 0,
      droppedStreamingFuzzyMatches: 0,
      corpusStats: makeEmptyCorpusStats(),
    }));

    const collectStreamResultForState = (state, { candidateSpan, stats, matchedDocCount, relevance }) => {
      state.corpusStats.totalDocs += stats.totalDocs;
      state.corpusStats.totalUserLen += stats.totalUserLen;
      state.corpusStats.totalAssistantLen += stats.totalAssistantLen;
      state.corpusStats.totalToolLen += stats.totalToolLen;
      state.corpusStats.totalCausalLen += stats.totalCausalLen;
      state.corpusStats.countUserDocs += stats.countUserDocs;
      state.corpusStats.countAssistantDocs += stats.countAssistantDocs;
      state.corpusStats.countToolDocs += stats.countToolDocs;
      state.corpusStats.countCausalDocs += stats.countCausalDocs;
      if (!candidateSpan) return;
      const candBytes = estimatePreparedSpanBytes(candidateSpan);
      const keptCount = candidateSpan.docs.length;
      const spanDropped = Math.max(0, (matchedDocCount ?? keptCount) - keptCount);
      if ((relevance?.bestExact ?? 0) > 0) state.droppedStreamingExactMatches += spanDropped;
      else state.droppedStreamingFuzzyMatches += spanDropped;
      let minSeq = Infinity;
      let maxSeq = -Infinity;
      for (const d of candidateSpan.docs) {
        if (Number.isFinite(d.seq)) {
          if (d.seq < minSeq) minSeq = d.seq;
          if (d.seq > maxSeq) maxSeq = d.seq;
        }
      }
      state.streamCandidateSpans.push({
        span: candidateSpan,
        bytes: candBytes,
        minSeq,
        maxSeq,
        keptCount,
        bestExact: relevance?.bestExact ?? 0,
        bestTermHits: relevance?.bestTermHits ?? 0,
        bestTokenHits: relevance?.bestTokenHits ?? 0,
      });
      state.streamCandidateBytes += candBytes;
      while (state.streamCandidateBytes > this.maxSearchCacheSessionBytes && state.streamCandidateSpans.length > 2) {
        let dropIdx = 0;
        for (let idx = 1; idx < state.streamCandidateSpans.length; idx += 1) {
          const cur = state.streamCandidateSpans[idx];
          const weak = state.streamCandidateSpans[dropIdx];
          if (searchOrder === 'chronological') {
            const weakHasExact = weak.bestExact > 0 ? 1 : 0;
            const curHasExact = cur.bestExact > 0 ? 1 : 0;
            const cmpChrono =
              weakHasExact - curHasExact ||
              cur.minSeq - weak.minSeq ||
              cur.maxSeq - weak.maxSeq ||
              weak.bestExact - cur.bestExact ||
              weak.bestTermHits - cur.bestTermHits ||
              weak.bestTokenHits - cur.bestTokenHits;
            if (cmpChrono > 0) dropIdx = idx;
          } else {
            const cmp =
              cur.bestExact - weak.bestExact ||
              cur.bestTermHits - weak.bestTermHits ||
              cur.bestTokenHits - weak.bestTokenHits ||
              cur.maxSeq - weak.maxSeq;
            if (cmp < 0) dropIdx = idx;
          }
        }
        const [dropped] = state.streamCandidateSpans.splice(dropIdx, 1);
        state.streamCandidateBytes -= dropped.bytes;
        if ((dropped.bestExact ?? 0) > 0) state.droppedStreamingExactMatches += dropped.keptCount ?? 0;
        else state.droppedStreamingFuzzyMatches += dropped.keptCount ?? 0;
      }
    };

    const batch = {
      signal, sessionCache, queryStates, collectStreamResultForState,
      queryTexts: queryStates.map(state => state.query),
      streamOptions: { maxDocsPerSpan, compactTextChars, order: searchOrder },
      preparedSpans, preparedBytes: 0, streaming: false,
    };
    const activeCompactionIds = new Set();
    const sigParts = [];
    let scanned = 0;
    let allCompleteFromCache = true;
    let allSpansCached = true;
    const spanDir = this.dirFor(sessionId);

    for (let offset = 0; offset < spans.length; offset += SEARCH_READ_CONCURRENCY) {
      const slice = spans.slice(offset, offset + SEARCH_READ_CONCURRENCY);
      if (signal) await yieldToRecallCancellation(signal);
      const fetched = await mapWithConcurrency(slice, SEARCH_READ_CONCURRENCY, async (span) => {
        if (span.present === false) return { kind: 'missing', span };
        const sig = `${span.compactionId}\0${span.path}\0${span.bytes}\0${span.mtimeMs ?? ''}\0${span.ctimeMs ?? ''}\0${span.ino ?? ''}`;
        const cached = sessionCache.spans.get(span.compactionId);
        if (cached && cached.sig === sig) {
          if (await canReuseSearchSpan(spanDir, cached, signal)) return { kind: 'cached', span, sig, cached };
        }
        signal?.throwIfAborted();
        const read = await this.readSpan(sessionId, span.compactionId, {
          signal, verifyAttachments: 'stat', includeRawLines: true,
        });
        return { kind: 'read', span, sig, read };
      }, signal);

      for (const item of fetched) {
        if (signal) await yieldToRecallCancellation(signal);
        const { span, cached, sig, read } = item;
        const { compactionId } = span;
        scanned += 1;
        if (!cached) allCompleteFromCache = false;
        const complete = Boolean(cached) || read?.ok === true;
        const incomplete = item.kind === 'missing' ? 'missing' : read?.reason ?? 'unknown';
        if (!complete) {
          unreadable.push({ compactionId, reason: incomplete });
          this._deleteCachedSearchSpan(sessionCache, compactionId);
          allSpansCached = false;
          if (!read?.entries?.length) continue;
        }
        activeCompactionIds.add(compactionId);
        if (complete) sigParts.push(sig);
        const prepared = await this._collectSearchSpan(batch, item, complete ? null : incomplete);
        signal?.throwIfAborted();
        if (prepared && !cached && complete) {
          const attachmentRefs = read.header?.version === 3 ? read.header.attachments ?? [] : [];
          const stored = this._setCachedSearchSpan(sessionCache, compactionId, { sig, prepared, attachmentRefs });
          allSpansCached &&= stored;
        }
      }
    }

    if (signal) await yieldToRecallCancellation(signal);
    for (const cachedId of [...sessionCache.spans.keys()]) {
      if (!activeCompactionIds.has(cachedId)) {
        this._deleteCachedSearchSpan(sessionCache, cachedId);
      }
    }

    const outputs = queryStrings.map((q) => ({
      query: q,
      result: { hits: [], totalMatches: 0, scanned, unreadable },
    }));

    const commonOpts = {
      limit,
      order: searchOrder,
      excerptFn,
      ...(contextChars !== undefined ? { contextChars } : {}),
      ...(options.includeScores === true ? { includeScores: true } : {}),
    };

    if (batch.streaming) {
      this._dropSearchIndex(sessionCache);
      for (const state of queryStates) {
        if (signal) await yieldToRecallCancellation(signal);
        if (state.streamCandidateSpans.length === 0) {
          outputs[state.outIdx].result = {
            hits: [],
            totalMatches: state.droppedStreamingExactMatches + state.droppedStreamingFuzzyMatches,
            scanned,
            unreadable,
          };
          continue;
        }
        const result = searchPreparedSpans(
          state.streamCandidateSpans.map((entry) => entry.span),
          state.query,
          { ...commonOpts, corpusStats: state.corpusStats },
        );
        const hits = Array.isArray(result?.hits) ? result.hits : [];
        const retainedMatches = Number.isSafeInteger(result?.totalMatches) ? result.totalMatches : hits.length;
        const droppedTotal =
          searchOrder === 'chronological' && state.streamCandidateSpans.some((entry) => entry.bestExact > 0)
            ? state.droppedStreamingExactMatches
            : state.droppedStreamingExactMatches + state.droppedStreamingFuzzyMatches;
        outputs[state.outIdx].result = {
          hits,
          totalMatches: retainedMatches + droppedTotal,
          scanned,
          unreadable,
        };
      }
      if (signal) await yieldToRecallCancellation(signal);
      return outputs;
    }

    if (preparedSpans.length === 0) {
      if (unreadable.length > 0) {
        this._dropSearchIndex(sessionCache);
      }
      return outputs;
    }

    let index;
    if (unreadable.length === 0) {
      const combinedSig = sigParts.join('\n');
      const canRetainCombinedIndex =
        allSpansCached &&
        sessionCache.spans.size === activeCompactionIds.size &&
        (sessionCache.totalBytes ?? 0) <= this.maxSearchCacheSessionBytes;
      index = allCompleteFromCache && sessionCache.combinedSig === combinedSig ? sessionCache.index : null;
      if (!index) {
        this._dropSearchIndex(sessionCache);
        index = new CompactBM25FIndex(preparedSpans);
        const indexBytes = index.estimateRetainedBytes();
        if (canRetainCombinedIndex && sessionCache.totalBytes + indexBytes <= this.maxSearchCacheSessionBytes) {
          sessionCache.combinedSig = combinedSig;
          sessionCache.index = index;
          sessionCache.indexBytes = indexBytes;
          sessionCache.totalBytes += indexBytes;
        }
      } else if (!canRetainCombinedIndex) {
        this._dropSearchIndex(sessionCache);
      }
    } else {
      this._dropSearchIndex(sessionCache);
      index = new CompactBM25FIndex(preparedSpans);
    }

    for (const state of queryStates) {
      if (signal) await yieldToRecallCancellation(signal);
      const result = index.search(state.query, commonOpts);
      const hits = Array.isArray(result?.hits) ? result.hits : [];
      const totalMatches = Number.isSafeInteger(result?.totalMatches) ? result.totalMatches : hits.length;
      outputs[state.outIdx].result = { hits, totalMatches, scanned, unreadable };
    }
    if (signal) await yieldToRecallCancellation(signal);
    return outputs;
  }

  /**
   * Read-only archive storage inventory & conservative orphan classification.
   * Never modifies disk state and never guesses host paths.
   */
  async getStorageStats({
    backupRoot = null,
    stateRoot = null,
    journal = null,
    sessions = null,
    backend = null,
    sessionPersistence = null,
    sessionQuery = null,
    probeSessionExists = null,
    activeSessionIds = null,
    signal = null,
  } = {}) {
    const resolvedStateRoot = stateRoot ? resolve(stateRoot) : join(dirname(this.root), 'state');
    const resolvedBackupRoot = backupRoot ? resolve(backupRoot) : null;
    const hostEnum = await collectHostSessionLineage({
      sessions,
      backend,
      sessionPersistence,
      sessionQuery,
      activeSessionIds,
      signal,
    });
    const orphanProbeAvailable = !hostEnum.enumerationFailed && Boolean(
      typeof probeSessionExists === 'function' ||
      typeof sessionPersistence?.stat === 'function' ||
      typeof backend?.findLog === 'function' ||
      typeof sessionPersistence?.list === 'function' ||
      typeof backend?.list === 'function' ||
      typeof sessionQuery?.listSessions === 'function',
    );

    const backupBytes = resolvedBackupRoot ? await sumDirectoryBytes(resolvedBackupRoot, signal) : 0;
    let dirEntries = [];
    try {
      dirEntries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return {
          totalBytes: 0,
          backupBytes,
          sessionCount: 0,
          spanCount: 0,
          legacyPlainSpanCount: 0,
          legacyPlainSpanBytes: 0,
          orphanProbeAvailable,
          orphanSessionCount: 0,
          orphanBytes: 0,
          ambiguousSessionCount: 0,
          sessions: [],
          orphanPreview: [],
        };
      }
      throw error;
    }

    let totalBytes = 0;
    let spanCount = 0;
    let legacyPlainSpanCount = 0;
    let legacyPlainSpanBytes = 0;
    let orphanSessionCount = 0;
    let orphanBytes = 0;
    let ambiguousSessionCount = 0;
    const sessionSummaries = [];
    const orphanPreview = [];
    const parentOf = new Map(hostEnum.parentOf);
    const protectedSeeds = new Set(hostEnum.aliveIds);

    for (const entry of dirEntries) {
      signal?.throwIfAborted?.();
      const entryPath = join(this.root, entry.name);
      if (entry.isSymbolicLink?.()) continue;
      if (entry.isFile()) {
        try {
          totalBytes += (await stat(entryPath)).size;
        } catch {}
        continue;
      }
      if (!entry.isDirectory()) continue;

      const disk = await scanArchiveDir(entryPath, signal, 1);
      totalBytes += disk.bytes;
      spanCount += disk.spanFiles.length;
      legacyPlainSpanCount += disk.plainCount;
      legacyPlainSpanBytes += disk.plainBytes;

      const resolved = await resolveSessionIdForArchiveDir({
        dirPath: entryPath,
        dirName: entry.name,
        spanFiles: disk.spanFiles,
        stateRoot: resolvedStateRoot,
      });

      let status = 'retained';
      let lastProbeParent = null;
      if (!resolved.sessionId || resolved.ambiguous) {
        status = 'ambiguous';
        ambiguousSessionCount += 1;
      } else {
        const sid = resolved.sessionId;
        if (resolved.parentSession && !parentOf.has(sid)) {
          parentOf.set(sid, resolved.parentSession);
        }
        const hasPendingJournal = await checkPendingJournalForSession(sid, journal, dirname(this.root));
        if (hasPendingJournal) {
          status = 'active';
          protectedSeeds.add(sid);
        } else if (hostEnum.enumerationFailed) {
          status = 'probe_unavailable';
        } else if (hostEnum.aliveIds.has(sid)) {
          status = 'active';
          protectedSeeds.add(sid);
        } else {
          const probe = await probeHostSession({
            sessionId: sid,
            probeSessionExists,
            sessions,
            backend,
            sessionPersistence,
            activeSessionIds,
            listedMissing: hostEnum.authoritativePersistenceList,
            onParent: (parentSid) => {
              lastProbeParent = parentSid;
              if (parentSid && !parentOf.has(sid)) parentOf.set(sid, parentSid);
            },
            signal,
          });
          if (probe === 'active' || probe === 'exists') {
            status = 'active';
            protectedSeeds.add(sid);
          } else if (probe === 'missing') {
            status = 'orphan';
          } else {
            status = probe === 'unavailable' ? 'probe_unavailable' : 'ambiguous';
            if (status === 'ambiguous') ambiguousSessionCount += 1;
            protectedSeeds.add(sid);
          }
        }
      }

      const summary = {
        dirName: entry.name,
        sessionId: resolved.sessionId,
        bytes: disk.bytes,
        spanCount: disk.spanFiles.length,
        legacyPlainSpanCount: disk.plainCount,
        legacyPlainSpanBytes: disk.plainBytes,
        lastModified: disk.mtimeMs > 0 ? new Date(disk.mtimeMs).toISOString() : null,
        status,
        ...(lastProbeParent ? { parentSession: lastProbeParent } : {}),
      };
      Object.defineProperty(summary, 'spanCompactionIds', {
        value: resolved.spanCompactionIds ?? [],
        enumerable: false,
      });
      sessionSummaries.push(summary);
    }

    const protectedAncestors = collectProtectedAncestorIds(protectedSeeds, parentOf);
    for (const summary of sessionSummaries) {
      if (
        summary.status === 'orphan' &&
        ((summary.sessionId && protectedAncestors.has(summary.sessionId)) ||
          summary.spanCompactionIds?.some((cid) => hostEnum.referencedCompactionIds.has(cid)))
      ) {
        summary.status = 'active';
      }
      if (summary.status === 'orphan') {
        orphanSessionCount += 1;
        orphanBytes += summary.bytes;
        orphanPreview.push({
          dirName: summary.dirName,
          sessionId: summary.sessionId,
          bytes: summary.bytes,
          spanCount: summary.spanCount,
          lastModified: summary.lastModified,
        });
      }
    }

    const statsResult = {
      totalBytes,
      backupBytes,
      sessionCount: sessionSummaries.length,
      spanCount,
      legacyPlainSpanCount,
      legacyPlainSpanBytes,
      orphanProbeAvailable,
      orphanSessionCount,
      orphanBytes,
      ambiguousSessionCount,
      sessions: sessionSummaries,
      orphanPreview,
    };
    Object.defineProperty(statsResult, '_collectedParentOf', { value: parentOf, enumerable: false });
    return statsResult;
  }

  /**
   * Losslessly convert verified legacy plaintext `.jsonl` spans to `.jsonl.zstd`,
   * verify exact roundtrip decompression + checksum + readSpan BEFORE touching
   * index or removing the plaintext `.jsonl`. Never deletes unverified/corrupt files.
   */
  async compressLegacySpans({ signal = null } = {}) {
    let dirEntries = [];
    try {
      dirEntries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { compressedCount: 0, skippedCount: 0, failedCount: 0, bytesBefore: 0, bytesAfter: 0, bytesSaved: 0 };
      }
      throw error;
    }

    let compressedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let bytesBefore = 0;
    let bytesAfter = 0;

    for (const entry of dirEntries) {
      signal?.throwIfAborted?.();
      if (!entry.isDirectory() || entry.isSymbolicLink?.()) continue;
      const entryPath = join(this.root, entry.name);
      let fileNames = [];
      try {
        fileNames = await readdir(entryPath);
      } catch {
        continue;
      }

      const plainNames = fileNames.filter((n) => n !== 'index.jsonl' && n.endsWith(SPAN_PLAIN_EXT));
      if (plainNames.length === 0) continue;

      const resolved = await resolveSessionIdForArchiveDir({
        dirPath: entryPath,
        dirName: entry.name,
        spanFiles: plainNames.map((name) => ({ name, path: join(entryPath, name), compressed: false })),
        stateRoot: join(dirname(this.root), 'state'),
      });
      if (!resolved.sessionId || resolved.ambiguous) {
        skippedCount += plainNames.length;
        continue;
      }
      const sid = resolved.sessionId;
      let targetDir;
      try {
        targetDir = this.dirFor(sid);
      } catch {
        skippedCount += plainNames.length;
        continue;
      }

      for (const plainName of plainNames) {
        signal?.throwIfAborted?.();
        const plainPath = join(targetDir, plainName);
        const compactionIdFromName = plainName.slice(0, -SPAN_PLAIN_EXT.length);
        let zstdCreated = false;
        const zstdPath = join(targetDir, `${safeSegment(compactionIdFromName)}${SPAN_ZSTD_EXT}`);
        try {
          const rawPlainBuf = await readFile(plainPath);
          const rawText = rawPlainBuf.toString('utf8');
          const firstLine = rawText.split('\n', 1)[0]?.trim() ?? '';
          const header = firstLine ? JSON.parse(firstLine) : null;
          if (
            !header ||
            header.kind !== 'compaction-weave/span' ||
            header.sessionId !== sid ||
            typeof header.compactionId !== 'string' ||
            safeSegment(header.compactionId) !== compactionIdFromName
          ) {
            skippedCount += 1;
            continue;
          }

          // Verify plaintext integrity (including checksum/entries/bytes/attachments) BEFORE converting.
          let preCheckZstdExisted = true;
          try { await stat(zstdPath); } catch { preCheckZstdExisted = false; }
          if (!preCheckZstdExisted) {
            const plainRead = await this.readSpan(sid, header.compactionId, { verifyAttachments: 'stat' });
            if (!plainRead.ok) {
              skippedCount += 1;
              continue;
            }
            const compressed = await zstdCompress(rawPlainBuf, ZSTD_OPTIONS);
            await atomicArchiveWrite(zstdPath, compressed);
            zstdCreated = true;
          }

          // Mandatory lossless roundtrip verification + full readSpan check before deleting `.jsonl`.
          const zstdDiskBuf = await readFile(zstdPath);
          const decompressed = await zstdDecompress(zstdDiskBuf, { maxOutputLength: this.maxDecompressedBytes });
          if (Buffer.compare(decompressed, rawPlainBuf) !== 0) {
            throw new Error('zstd roundtrip buffer mismatch');
          }
          const readCheck = await this.readSpan(sid, header.compactionId, { verifyAttachments: 'stat' });
          if (!readCheck.ok) {
            throw new Error(`compressed readSpan failed: ${readCheck.reason ?? 'unknown'}`);
          }

          await this._touchIndex(
            sid,
            header.compactionId,
            zstdPath,
            header.entries,
            extractSpanIndexMetadata(readCheck.entries),
          );
          await rm(plainPath);
          this._invalidateSearchCache(sid);
          compressedCount += 1;
          bytesBefore += rawPlainBuf.length;
          bytesAfter += zstdDiskBuf.length;
        } catch (error) {
          if (signal?.aborted) throw error;
          if (zstdCreated) {
            await rm(zstdPath, { force: true }).catch(() => {});
          }
          failedCount += 1;
        }
      }
    }

    return {
      compressedCount,
      skippedCount,
      failedCount,
      bytesBefore,
      bytesAfter,
      bytesSaved: Math.max(0, bytesBefore - bytesAfter),
    };
  }

  /**
   * Explicitly delete ONLY verified orphan whole session directories after `confirmDelete: true`.
   * Fail-closed when host probe is unavailable or ownership/liveness is uncertain.
   */
  async cleanupOrphanArchives({
    confirmDelete = false,
    backupRoot = null,
    stateRoot = null,
    journal = null,
    sessions = null,
    backend = null,
    sessionPersistence = null,
    sessionQuery = null,
    probeSessionExists = null,
    activeSessionIds = null,
    signal = null,
  } = {}) {
    if (confirmDelete !== true) {
      throw Object.assign(new Error('Orphan archive cleanup requires explicit confirmDelete: true confirmation.'), {
        code: 'CONFIRMATION_REQUIRED',
      });
    }
    const stats = await this.getStorageStats({
      backupRoot,
      stateRoot,
      journal,
      sessions,
      backend,
      sessionPersistence,
      sessionQuery,
      probeSessionExists,
      activeSessionIds,
      signal,
    });
    if (!stats.orphanProbeAvailable) {
      return {
        supported: false,
        deletedSessions: 0,
        freedBytes: 0,
        skippedCount: stats.sessionCount,
        reason: 'ORPHAN_PROBE_UNAVAILABLE',
      };
    }

    let deletedSessions = 0;
    let freedBytes = 0;
    let skippedCount = 0;
    const rootResolved = resolve(this.root);

    for (const item of stats.sessions) {
      signal?.throwIfAborted?.();
      if (item.status !== 'orphan' || !item.sessionId || !item.dirName) {
        skippedCount += 1;
        continue;
      }
      const targetDir = resolve(rootResolved, item.dirName);
      if (dirname(targetDir) !== rootResolved) {
        skippedCount += 1;
        continue;
      }
      // Double-check live session, live/archive fork lineage, journal & probe right before rm to eliminate TOCTOU races.
      const recheck = await collectHostSessionLineage({
        sessions,
        backend,
        sessionPersistence,
        sessionQuery,
        activeSessionIds,
        signal,
      });
      if (recheck.enumerationFailed) {
        skippedCount += 1;
        continue;
      }
      const mergedParentOf = new Map(stats._collectedParentOf ?? []);
      for (const [childSid, parentSid] of recheck.parentOf) mergedParentOf.set(childSid, parentSid);
      const recheckProtected = collectProtectedAncestorIds(recheck.aliveIds, mergedParentOf);
      if (
        recheck.aliveIds.has(item.sessionId) ||
        recheckProtected.has(item.sessionId) ||
        sessions?.get?.(item.sessionId) ||
        item.spanCompactionIds?.some((cid) => recheck.referencedCompactionIds.has(cid))
      ) {
        skippedCount += 1;
        continue;
      }
      if (await checkPendingJournalForSession(item.sessionId, journal, dirname(rootResolved))) {
        skippedCount += 1;
        continue;
      }
      const recheckProbe = await probeHostSession({
        sessionId: item.sessionId,
        probeSessionExists,
        sessions,
        backend,
        sessionPersistence,
        activeSessionIds,
        listedMissing: recheck.authoritativePersistenceList,
        signal,
      });
      if (recheckProbe !== 'missing') {
        skippedCount += 1;
        continue;
      }
      await rm(targetDir, { recursive: true, force: true });
      this._invalidateSearchCache(item.sessionId);
      deletedSessions += 1;
      freedBytes += item.bytes;
    }

    return {
      supported: true,
      deletedSessions,
      freedBytes,
      skippedCount,
    };
  }
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function sumDirectoryBytes(rootDir, signal = null, depth = 0) {
  if (depth > 8) return 0;
  let total = 0;
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    signal?.throwIfAborted?.();
    if (entry.isSymbolicLink?.()) continue;
    const p = join(rootDir, entry.name);
    if (entry.isFile()) {
      try { total += (await stat(p)).size; } catch {}
    } else if (entry.isDirectory()) {
      total += await sumDirectoryBytes(p, signal, depth + 1);
    }
  }
  return total;
}

// The dock needs sizes and legacy counts only. Ownership checks read and
// decompress span bodies and belong exclusively to the full storage audit.
export async function measureArchiveUsage(root) {
  const { bytes, plainCount } = await scanArchiveDir(root, null, 0, true);
  return { totalBytes: bytes, legacyPlainSpanCount: plainCount };
}

// Depth 0 is the archive root, depth 1 a session, then up to four nested levels.
async function scanArchiveDir(dirPath, signal, depth, usageOnly = false) {
  let bytes = 0;
  let mtimeMs = 0;
  let plainCount = 0;
  let plainBytes = 0;
  const spanFiles = usageOnly ? null : [];
  if (depth > 5) return { bytes, mtimeMs, plainCount, plainBytes, spanFiles };
  let entries = [];
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (usageOnly && !(depth === 0 && error?.code === 'ENOENT')) throw error;
    return { bytes, mtimeMs, plainCount, plainBytes, spanFiles };
  }
  for (const entry of entries) {
    signal?.throwIfAborted?.();
    if (entry.isSymbolicLink?.()) continue;
    const p = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const sub = await scanArchiveDir(p, signal, depth + 1, usageOnly);
      bytes += sub.bytes;
      plainCount += sub.plainCount;
      if (sub.mtimeMs > mtimeMs) mtimeMs = sub.mtimeMs;
      continue;
    }
    if (!entry.isFile()) continue;
    let info;
    try { info = await stat(p); } catch (error) {
      if (usageOnly) throw error;
      continue;
    }
    bytes += info.size;
    if (info.mtimeMs > mtimeMs) mtimeMs = info.mtimeMs;
    if (depth === 1 && entry.name !== 'index.jsonl') {
      if (entry.name.endsWith(SPAN_ZSTD_EXT)) {
        spanFiles?.push({ name: entry.name, path: p, size: info.size, compressed: true });
      } else if (entry.name.endsWith(SPAN_PLAIN_EXT)) {
        plainCount += 1;
        plainBytes += info.size;
        spanFiles?.push({ name: entry.name, path: p, size: info.size, compressed: false });
      }
    }
  }
  return { bytes, mtimeMs, plainCount, plainBytes, spanFiles };
}

async function readSpanHeaderOnly(filePath, compressed, maxDecompressedBytes = MAX_SPAN_UNCOMPRESSED_BYTES) {
  try {
    let text;
    if (compressed) {
      const buf = await readFile(filePath);
      text = (await zstdDecompress(buf, { maxOutputLength: maxDecompressedBytes })).toString('utf8');
    } else {
      const handle = await open(filePath, 'r');
      try {
        const buf = Buffer.alloc(65536);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        text = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
    }
    const line = text.split('\n', 1)[0]?.trim() ?? '';
    if (!line) return null;
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === 'object' && parsed.kind === 'compaction-weave/span') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveSessionIdForArchiveDir({ dirPath, dirName, spanFiles, stateRoot }) {
  const hashMatch = SHA256_HEX_RE.exec(dirName);
  const expectedHex = hashMatch ? hashMatch[1] : null;
  const ids = new Set();
  const spanCompactionIds = [];
  let parentSession = null;
  const recordParentCandidate = (obj) => {
    if (parentSession || !obj || typeof obj !== 'object') return;
    const cand = obj.parentSession ?? obj.parentSessionId;
    if (typeof cand === 'string' && cand.trim().length > 0) parentSession = cand.trim();
  };
  const ordered = [...spanFiles].sort((a, b) => (a.compressed === b.compressed ? 0 : a.compressed ? -1 : 1));
  for (const sf of ordered) {
    const header = await readSpanHeaderOnly(sf.path, sf.compressed);
    if (!header || typeof header.sessionId !== 'string' || !header.sessionId) continue;
    if (expectedHex && sha256Hex(header.sessionId) !== expectedHex) {
      return { sessionId: null, ambiguous: true, parentSession: null, spanCompactionIds: [] };
    }
    ids.add(header.sessionId);
    if (typeof header.compactionId === 'string' && header.compactionId.length > 0) {
      spanCompactionIds.push(header.compactionId);
    }
    recordParentCandidate(header);
    if (ids.size > 1) return { sessionId: null, ambiguous: true, parentSession: null, spanCompactionIds: [] };
  }
  let stateParent = null;
  let stateSessionId = null;
  if (expectedHex && stateRoot) {
    try {
      const raw = await readFile(join(stateRoot, `${expectedHex}.json`), 'utf8');
      const parsed = JSON.parse(raw);
      if (
        parsed?.kind === 'compaction-weave/state' &&
        typeof parsed.sessionId === 'string' &&
        parsed.sessionId.length > 0 &&
        sha256Hex(parsed.sessionId) === expectedHex
      ) {
        stateSessionId = parsed.sessionId;
        const cand = parsed.data?.parentSession ?? parsed.data?.parentSessionId ?? parsed.parentSession ?? parsed.parentSessionId;
        if (typeof cand === 'string' && cand.trim().length > 0) stateParent = cand.trim();
      }
    } catch {}
  }
  if (ids.size === 1) {
    return { sessionId: [...ids][0], ambiguous: false, parentSession: parentSession ?? stateParent, spanCompactionIds };
  }
  if (stateSessionId) {
    return { sessionId: stateSessionId, ambiguous: false, parentSession: stateParent, spanCompactionIds };
  }
  return { sessionId: null, ambiguous: true, parentSession: null, spanCompactionIds: [] };
}

async function checkPendingJournalForSession(sessionId, journal, storageRoot) {
  if (journal && typeof journal.pending === 'function') {
    try {
      const pending = await journal.pending(sessionId);
      if (Array.isArray(pending) && pending.length > 0) return true;
    } catch {
      return true;
    }
  }
  const jFile =
    typeof journal?.file === 'function'
      ? journal.file(sessionId)
      : join(storageRoot, 'journal', `${sha256Hex(sessionId)}.json`);
  try {
    await stat(jFile);
    return true;
  } catch (error) {
    return error?.code !== 'ENOENT';
  }
}

const MAX_LINEAGE_ANCESTOR_DEPTH = 64;

function extractParentSessionId(obj, sessionId = null) {
  if (!obj || typeof obj !== 'object') return null;
  const candidates = [
    obj.parentSession,
    obj.parentSessionId,
    obj.header?.parentSession,
    obj.header?.parentSessionId,
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && trimmed !== sessionId) return trimmed;
    }
  }
  return null;
}

function collectProtectedAncestorIds(seeds, parentOf) {
  const protectedIds = new Set();
  for (const seed of seeds) {
    if (typeof seed !== 'string' || !seed) continue;
    let cur = seed;
    const visited = new Set([cur]);
    for (let depth = 0; depth < MAX_LINEAGE_ANCESTOR_DEPTH; depth += 1) {
      const parent = parentOf.get(cur);
      if (!parent || visited.has(parent)) break;
      visited.add(parent);
      protectedIds.add(parent);
      cur = parent;
    }
  }
  return protectedIds;
}

function collectLiveSessionCompactionRefs(sourceObj, out) {
  if (!sourceObj || typeof sourceObj !== 'object' || typeof sourceObj.eventAt !== 'function') return;
  const addRef = (cid) => {
    if (typeof cid === 'string' && cid.trim().length > 0) out.add(cid.trim());
  };
  const addRefList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) addRef(item);
  };
  const seqs = Array.isArray(sourceObj.surface?.nodes) ? sourceObj.surface.nodes : [];
  for (const seq of seqs) {
    try {
      const ev = sourceObj.eventAt(seq);
      const src = ev?.data?.source ?? ev?.data?.message?.source;
      if (src && typeof src === 'object') {
        addRef(src.compactionId);
        addRef(src.archive?.compactionId);
        addRefList(src.archive?.childIds);
        addRefList(src.childIds);
        addRefList(src.childArchiveIds);
        addRefList(src.continuation?.parents);
      }
    } catch {}
  }
}

async function collectHostSessionLineage({
  sessions,
  backend,
  sessionPersistence,
  sessionQuery,
  activeSessionIds,
  signal,
}) {
  const aliveIds = new Set();
  const parentOf = new Map();
  const referencedCompactionIds = new Set();
  let enumerationFailed = false;
  let authoritativePersistenceList = false;

  const recordSession = (sid, sourceObj) => {
    if (typeof sid !== 'string' || !sid) return;
    aliveIds.add(sid);
    collectLiveSessionCompactionRefs(sourceObj, referencedCompactionIds);
    let parent = extractParentSessionId(sourceObj, sid);
    if (!parent && typeof sourceObj?.eventAt === 'function') {
      const count = typeof sourceObj.seq === 'number' ? Math.min(sourceObj.seq, 8) : 8;
      for (let i = 0; i < count; i += 1) {
        try {
          const ev = sourceObj.eventAt(i);
          if (ev?.type === 'session/header') {
            parent = extractParentSessionId(ev.data, sid);
            if (parent) break;
          }
        } catch {
          break;
        }
      }
    }
    if (parent && !parentOf.has(sid)) parentOf.set(sid, parent);
  };

  if (activeSessionIds) {
    for (const sid of activeSessionIds) {
      if (typeof sid !== 'string' || !sid) continue;
      let liveObj = null;
      try {
        liveObj = typeof sessions?.get === 'function' ? sessions.get(sid) : null;
      } catch {}
      recordSession(sid, liveObj);
    }
  }

  if (typeof sessions?.list === 'function') {
    try {
      const listed = await sessions.list();
      if (!Array.isArray(listed)) {
        enumerationFailed = true;
      } else {
        for (const s of listed) {
          recordSession(s?.id ?? s?.header?.id, s);
        }
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORTED') throw error;
      enumerationFailed = true;
    }
  } else if (sessions && typeof sessions.values === 'function') {
    try {
      for (const s of sessions.values()) {
        recordSession(s?.id ?? s?.header?.id, s);
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORTED') throw error;
      enumerationFailed = true;
    }
  }

  const persistenceListProviders = [];
  if (typeof sessionPersistence?.list === 'function') persistenceListProviders.push(sessionPersistence);
  if (backend && backend !== sessionPersistence && typeof backend?.list === 'function') persistenceListProviders.push(backend);
  for (const provider of persistenceListProviders) {
    try {
      const snapshots = await provider.list(signal ? { signal } : undefined);
      if (!Array.isArray(snapshots)) {
        enumerationFailed = true;
        continue;
      }
      authoritativePersistenceList = true;
      for (const snap of snapshots) {
        const hdr = snap?.header ?? snap;
        recordSession(hdr?.id ?? snap?.id ?? snap?.sessionId, hdr);
      }
    } catch (error) {
      assertRecallActive(signal, error);
      enumerationFailed = true;
    }
  }

  if (typeof sessionQuery?.listSessions === 'function') {
    try {
      const res = await sessionQuery.listSessions(signal);
      let rows = null;
      if (Array.isArray(res)) {
        rows = res;
      } else if (res && typeof res === 'object' && Array.isArray(res.sessions) && !res.nextCursor && !res.hasMore) {
        rows = res.sessions;
      } else {
        enumerationFailed = true;
      }
      if (rows) {
        for (const row of rows) {
          const hdr = row?.header ?? row;
          recordSession(hdr?.id ?? row?.id ?? row?.sessionId, hdr);
        }
      }
    } catch (error) {
      assertRecallActive(signal, error);
      enumerationFailed = true;
    }
  }

  return { aliveIds, parentOf, referencedCompactionIds, enumerationFailed, authoritativePersistenceList };
}

async function probeHostSession({
  sessionId,
  probeSessionExists,
  sessions,
  backend,
  sessionPersistence,
  activeSessionIds,
  listedMissing = false,
  onParent = null,
  signal,
}) {
  const liveSession = sessions?.get?.(sessionId);
  if (activeSessionIds?.has?.(sessionId) || liveSession) {
    const parent = extractParentSessionId(liveSession, sessionId);
    if (parent) onParent?.(parent);
    return 'active';
  }
  if (typeof probeSessionExists === 'function') {
    try {
      const res = await probeSessionExists(sessionId, { signal });
      if (res === true) return 'exists';
      if (res === false) return 'missing';
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }
  const hasStat = typeof sessionPersistence?.stat === 'function';
  const hasFindLog = typeof backend?.findLog === 'function';
  if (!hasStat && !hasFindLog && !listedMissing) return 'unavailable';
  if (hasStat) {
    try {
      const st = await sessionPersistence.stat(sessionId, signal ? { signal } : undefined);
      if (st) {
        const parent = extractParentSessionId(st, sessionId);
        if (parent) onParent?.(parent);
        return 'exists';
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') return 'unknown';
    }
  }
  if (hasFindLog) {
    try {
      const found = await backend.findLog(sessionId, signal);
      if (found && (found.sourcePath || found.currentPath)) return 'exists';
    } catch (error) {
      if (error?.code !== 'ENOENT') return 'unknown';
    }
  }
  return 'missing';
}

function excerptAround(text, at, length, contextChars = 240) {
  const pad = Number.isFinite(contextChars) && contextChars > 0
    ? Math.max(60, Math.min(600, Math.floor(contextChars / 2)))
    : 120;
  const from = Math.max(0, at - pad);
  const to = Math.min(text.length, at + length + pad);
  const prefix = from > 0 ? '…' : '';
  const suffix = to < text.length ? '…' : '';
  return prefix + text.slice(from, to).replace(/\s+/g, ' ') + suffix;
}

/**
 * 内容校验和。不是密码学用途，只需要"改一个字节就能发现"。
 * 用 FNV-1a 32 位，纯 JS 无依赖、几十毫秒能算完几 MB。
 * @param {string} text
 */
function checksum(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index) & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
    hash ^= (text.charCodeAt(index) >>> 8) & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * 把会话 surface 上的一段区间抽成可落盘的条目。
 *
 * ⚠️ 只存 `{seq, type, role, text}` 是不够的：`text` 是给搜索用的**投影**，
 * 图片块被压成 `[image]`、reasoning 被压成 `[reasoning]`、工具调用只留名字 ——
 * 压缩之后 surface 上已经没有原始事件了，归档是唯一的副本。一旦投影丢信息，
 * 就再也取不回来，而 `history_read` 还会把它当成"原文"给用户看。
 *
 * 所以每条额外保存：
 * - `blocks`：消息 content 的**结构化副本**（原样 JSON，不投影）；
 * - `source`：事件来源（含 checkpoint 的 compactionId / preserved 等）；
 * - `tool`：工具调用的 name / callId / arguments 或 tool-result 的 callId，
 *   让调用与结果能重新配对。
 * 选区条目保持原序作为前缀；随后追加其不可变工具来源闭包。不会把来源事件
 * 纳入实际替换范围，也不沿 checkpoint 来源扩张到整个会话历史。
 *
 * @param {object} session
 * @param {readonly number[]} seqs
 */
export function spanEntries(session, seqs, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const { selected, sources } = historySourceSeqs(
    session,
    seqs,
    allowForeignFallback ? { allowForeignFallback: true } : undefined,
  );
  const entries = [];
  for (const seq of [...selected, ...sources]) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (!event) throw new Error(`archive source event ${seq} is missing`);
    // A projection is allowed to omit output. Original results must come from
    // the immutable accepted event, including the entire pre-pruner content.
    const message = toolResultMessage(event) ??
      (typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : undefined);
    const rawText = messageToText(message) ?? eventToText(event);
    if (rawText === null && !allowForeignFallback) throw new Error(`archive source event ${seq} cannot be represented`);
    const text = rawText ?? '';
    const entry = {
      event: jsonSafeCopy(event),
      seq,
      type: typeof event.type === 'string' ? event.type : 'unknown',
      role: typeof message?.role === 'string' ? message.role : roleOfEvent(event),
      text,
      snapshot: { kind: 'historical-session-event', scope: entries.length < selected.length ? 'selected' : 'tool-source', currentFileVersion: 'not-checked' },
    };
    const blocks = structuralBlocks(message, event);
    if (blocks !== undefined) entry.blocks = blocks;
    const source = event?.data?.source ?? message?.source;
    if (source !== undefined && source !== null) entry.source = jsonSafeCopy(source);
    const tool = toolRefsOf(blocks);
    if (event.type === 'tool/result') {
      const callId = message?.toolCallId ?? message?.source?.callId;
      if (callId !== undefined) tool.push({ kind: 'result', callId });
    } else if (event.type === 'tool/call' && event.data?.callId !== undefined) {
      const ref = { kind: 'call', callId: event.data.callId };
      if (event.data.name !== undefined) ref.name = jsonSafeCopy(event.data.name);
      if (event.data.arguments !== undefined) ref.arguments = jsonSafeCopy(event.data.arguments);
      tool.push(ref);
    }
    if (tool.length > 0) entry.tool = tool;
    entries.push(entry);
  }
  annotateOffloadedImageEntries(session, entries);
  return entries;
}

const isNonNegSafeInt = (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);

function isCanonicalAttachmentRecord(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  return (
    Object.keys(item).length === 3 &&
    (item.type === 'image' || item.type === 'file') &&
    typeof item.attachmentId === 'string' &&
    item.attachmentId.length > 0 &&
    isNonNegSafeInt(item.bytes)
  );
}

function collectVerifiedBodyMissingAttachmentIds(entries, { field, validAssetIds = null, collectEntryIds }) {
  const bodyMissingIds = new Set();
  const entryMeta = [];

  for (const entry of Array.isArray(entries) ? entries : []) {
    const entryAssetIds = collectEntryIds(entry);
    const declaredRaw = entry?.snapshot?.[field];
    let declaredSet = null;
    if (declaredRaw !== undefined) {
      if (!Array.isArray(declaredRaw) || declaredRaw.length === 0) {
        throw new Error('attachment manifest mismatch');
      }
      declaredSet = new Set();
      for (let i = 0; i < declaredRaw.length; i += 1) {
        const id = declaredRaw[i];
        if (typeof id !== 'string' || id.length === 0) throw new Error('attachment manifest mismatch');
        if (i > 0 && declaredRaw[i - 1] >= id) throw new Error('attachment manifest mismatch');
        if ((validAssetIds && !validAssetIds.has(id)) || !entryAssetIds.has(id)) {
          throw new Error('attachment manifest mismatch');
        }
        declaredSet.add(id);
        bodyMissingIds.add(id);
      }
    }
    entryMeta.push({ entryAssetIds, declaredSet });
  }

  for (const { entryAssetIds, declaredSet } of entryMeta) {
    for (const id of entryAssetIds) {
      if (bodyMissingIds.has(id) && !declaredSet?.has(id)) {
        throw new Error('attachment manifest mismatch');
      }
    }
  }
  return bodyMissingIds;
}

function collectVerifiedBodyMissingImageIds(entries, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const fallbackOpts = allowForeignFallback ? { allowForeignFallback: true } : undefined;
  return collectVerifiedBodyMissingAttachmentIds(entries, {
    field: 'offloadedMissingImageIds',
    validAssetIds: collectOffloadedOnlyImageIds(entries, fallbackOpts),
    collectEntryIds: (entry) => collectEntryImageIds(entry, fallbackOpts),
  });
}

function collectVerifiedBodyMissingFileIds(entries, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const fallbackOpts = allowForeignFallback ? { allowForeignFallback: true } : undefined;
  return collectVerifiedBodyMissingAttachmentIds(entries, {
    field: 'missingFileAttachmentIds',
    collectEntryIds: (entry) => collectEntryFileIds(entry, fallbackOpts),
  });
}

function verifyMissingAttachmentsHeader(missingRecorded, expectedMissing, expectedType = 'image') {
  if (expectedMissing.length === 0) {
    if (missingRecorded !== undefined) throw new Error('attachment manifest mismatch');
    return;
  }
  if (!Array.isArray(missingRecorded) || missingRecorded.length === 0) {
    throw new Error('attachment manifest mismatch');
  }
  const seenIds = new Set();
  for (const item of missingRecorded) {
    if (!isCanonicalAttachmentRecord(item) || item.type !== expectedType || seenIds.has(item.attachmentId)) {
      throw new Error('attachment manifest mismatch');
    }
    seenIds.add(item.attachmentId);
  }
  if (JSON.stringify(expectedMissing) !== JSON.stringify(missingRecorded)) {
    throw new Error('attachment manifest mismatch');
  }
}

export { formatMissingFileAttachmentsNotice, sanitizeLabelCandidate };

function collectEntryImages(blocks) {
  if (!Array.isArray(blocks)) return [];
  const images = [];
  for (const block of blocks) {
    if (block?.type === 'image') images.push(block);
  }
  return images;
}

function countEntryImages(blocks) {
  if (!Array.isArray(blocks)) return 0;
  let count = 0;
  for (const block of blocks) {
    if (block?.type === 'image') count += 1;
  }
  return count;
}

function hasImageBlockInEntry(entry) {
  for (const content of [entry?.blocks, entry?.event?.data?.content, entry?.event?.data?.message?.content]) {
    if (Array.isArray(content) && content.some((block) => block?.type === 'image')) return true;
  }
  return false;
}

function verifiedToolResultCallId(entry) {
  const msg = entry?.event?.data?.message;
  const msgCallId = msg?.toolCallId;
  const srcCallId = msg?.source?.callId;
  if (msgCallId !== undefined && srcCallId !== undefined && msgCallId !== srcCallId) return null;
  const id = msgCallId ?? srcCallId ?? entry?.source?.callId;
  if (entry?.source?.callId !== undefined && id !== undefined && entry.source.callId !== id) return null;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function toolResultTopLevelImages(entry) {
  const content = Array.isArray(entry?.event?.data?.message?.content)
    ? entry.event.data.message.content
    : entry?.blocks;
  return collectEntryImages(content);
}

function toolResultImageListsMatch(curImgs, prevImgs) {
  if (curImgs.length === 0 || curImgs.length !== prevImgs.length) return false;
  for (let i = 0; i < curImgs.length; i += 1) {
    const cRef = curImgs[i]?.attachment;
    const pRef = prevImgs[i]?.attachment;
    if (
      typeof cRef?.attachmentId !== 'string' ||
      cRef.attachmentId.length === 0 ||
      !isNonNegSafeInt(cRef?.bytes) ||
      pRef?.attachmentId !== cRef.attachmentId ||
      pRef?.bytes !== cRef.bytes
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Record confirmed offloaded depth-first `imageIndex` positions onto `entry.snapshot.offloadedImageIndexes`
 * (protected inside the body checksum), propagating across single-node `tool/result` replacement chains.
 */
function annotateOffloadedImageEntries(session, entries) {
  const imageEntries = entries.filter(
    (entry) => (entry.type === 'user/message' || entry.type === 'tool/result') && hasImageBlockInEntry(entry),
  );
  if (imageEntries.length === 0) return;

  const targetSeqs = new Set();
  let minSeq = Infinity;
  for (const entry of imageEntries) {
    if (isNonNegSafeInt(entry.seq)) {
      targetSeqs.add(entry.seq);
      if (entry.seq < minSeq) minSeq = entry.seq;
    }
  }

  const logOffloadedBySeq = new Map();
  const totalSeq = Number.isSafeInteger(session?.seq) && session.seq >= 0
    ? session.seq
    : (Array.isArray(session?.events) ? session.events.length : 0);
  const readEvent = typeof session?.eventAt === 'function'
    ? (s) => session.eventAt(s)
    : (Array.isArray(session?.events) ? (s) => session.events[s] : null);

  if (readEvent && targetSeqs.size > 0 && totalSeq > minSeq + 1) {
    for (let s = minSeq + 1; s < totalSeq; s += 1) {
      const ev = readEvent(s);
      if (ev?.type !== 'image/offload' || !Array.isArray(ev?.data?.targets)) continue;
      const offloadSeq = Number.isSafeInteger(ev.seq) ? ev.seq : s;
      for (const target of ev.data.targets) {
        const targetSeq = target?.seq;
        if (!isNonNegSafeInt(targetSeq) || !targetSeqs.has(targetSeq) || offloadSeq <= targetSeq) continue;
        if (!Array.isArray(target?.imageIndexes)) continue;
        let indexSet = logOffloadedBySeq.get(targetSeq);
        if (!indexSet) {
          indexSet = new Set();
          logOffloadedBySeq.set(targetSeq, indexSet);
        }
        for (const idx of target.imageIndexes) {
          if (isNonNegSafeInt(idx)) indexSet.add(idx);
        }
      }
    }
  }

  const offloadedSetByEntry = new Map();
  for (const entry of imageEntries) {
    const liveEvent = typeof session?.eventAt === 'function' && isNonNegSafeInt(entry.seq)
      ? (session.eventAt(entry.seq) ?? entry.event)
      : entry.event;
    const derivedMsg = typeof session?.deriveEventMessage === 'function' && liveEvent
      ? session.deriveEventMessage(liveEvent)
      : undefined;
    const derivedImages = collectEntryImages(derivedMsg?.content);
    const rawContent = Array.isArray(entry.event?.data?.content)
      ? entry.event.data.content
      : (Array.isArray(entry.event?.data?.message?.content) ? entry.event.data.message.content : entry.blocks);
    const rawImages = collectEntryImages(rawContent);
    const maxImages = Math.max(rawImages.length, countEntryImages(entry.blocks), derivedImages.length);
    const logOffloadedSet = isNonNegSafeInt(entry.seq) ? logOffloadedBySeq.get(entry.seq) : undefined;
    const offloadedSet = new Set();
    for (let idx = 0; idx < maxImages; idx += 1) {
      const derivedBlock = derivedImages[idx];
      const derivedOffloaded = derivedBlock?.offloaded === true;
      // Conservative fallback: if deriveEventMessage still explicitly renders this slot as live, do not exempt it.
      const derivedExplicitLive = derivedBlock !== undefined && derivedBlock?.offloaded !== true;
      const rawOffloaded = rawImages[idx]?.offloaded === true;
      const logOffloaded = logOffloadedSet?.has(idx) === true;
      if (derivedOffloaded || ((rawOffloaded || logOffloaded) && !derivedExplicitLive)) {
        offloadedSet.add(idx);
      }
    }
    if (offloadedSet.size > 0) {
      offloadedSetByEntry.set(entry, offloadedSet);
    }
  }

  // Propagate offloaded slots backwards along strict single-node tool/result replacement chains (descending seq).
  const entryBySeq = new Map();
  const toolResultEntries = [];
  for (const entry of entries) {
    if (!isNonNegSafeInt(entry?.seq)) continue;
    entryBySeq.set(entry.seq, entry);
    if (entry.type === 'tool/result') toolResultEntries.push(entry);
  }
  toolResultEntries.sort((a, b) => b.seq - a.seq);

  for (const cur of toolResultEntries) {
    const curOffloaded = offloadedSetByEntry.get(cur);
    if (!curOffloaded || curOffloaded.size === 0) continue;
    const surfaceOp = cur.event?.surfaceOp;
    if (surfaceOp?.op !== 'replace') continue;
    const startSeq = surfaceOp.startSeq;
    const endSeq = surfaceOp.endSeq;
    if (!isNonNegSafeInt(startSeq) || !isNonNegSafeInt(endSeq) || startSeq !== endSeq || startSeq >= cur.seq) continue;
    const srcSeqs = cur.event?.sourceEventSeqs;
    if (!Array.isArray(srcSeqs) || !srcSeqs.includes(startSeq)) continue;
    // Reject if any other predecessor in sourceEventSeqs is a tool/result.
    const hasOtherToolResultPred = srcSeqs.some((s) => {
      if (s === startSeq) return false;
      const srcType = entryBySeq.get(s)?.type ?? (typeof session?.eventAt === 'function' ? session.eventAt(s)?.type : undefined);
      return srcType === 'tool/result';
    });
    if (hasOtherToolResultPred) continue;

    const prev = entryBySeq.get(startSeq);
    if (!prev || prev.type !== 'tool/result' || prev.snapshot?.scope !== 'tool-source') continue;

    const curCallId = verifiedToolResultCallId(cur);
    const prevCallId = verifiedToolResultCallId(prev);
    if (!curCallId || !prevCallId || curCallId !== prevCallId) continue;

    const curImgs = toolResultTopLevelImages(cur);
    const prevImgs = toolResultTopLevelImages(prev);
    if (!toolResultImageListsMatch(curImgs, prevImgs)) continue;

    let prevOffloaded = offloadedSetByEntry.get(prev);
    if (!prevOffloaded) {
      prevOffloaded = new Set();
      offloadedSetByEntry.set(prev, prevOffloaded);
    }
    for (const idx of curOffloaded) {
      if (idx < prevImgs.length) prevOffloaded.add(idx);
    }
  }

  for (const entry of imageEntries) {
    const offloadedSet = offloadedSetByEntry.get(entry);
    if (offloadedSet && offloadedSet.size > 0) {
      entry.snapshot.offloadedImageIndexes = [...offloadedSet].sort((a, b) => a - b);
    }
  }
}

/** 结构化块副本：优先取消息 content，其次取事件 data 本身（tool/result 之类）。 */
function structuralBlocks(message, event) {
  const content = message?.content;
  if (Array.isArray(content)) return content.map((block) => jsonSafeCopy(block));
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  const data = event?.data;
  if (data && typeof data === 'object') return [jsonSafeCopy(data)];
  return undefined;
}

/** 把工具调用与结果里的关联字段单独提出来，便于重新配对。 */
function toolRefsOf(blocks) {
  if (!Array.isArray(blocks)) return [];
  const refs = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'tool-call') {
      refs.push({
        kind: 'call',
        name: typeof block.name === 'string' ? block.name : undefined,
        callId: block.callId ?? block.toolCallId ?? block.id,
        arguments: jsonSafeCopy(block.arguments ?? block.args),
      });
    } else if (block.type === 'tool-result') {
      refs.push({
        kind: 'result',
        callId: block.callId ?? block.toolCallId ?? block.id,
      });
    }
  }
  return refs.filter((ref) => ref.callId !== undefined || ref.name !== undefined);
}

/**
 * 归档快照的最大嵌套深度。
 *
 * 宿主已经用无损 JSON 校验过事件数据（`dsh-llm/lib/typert.host.js` 的
 * `snapshotJsonValue` 接受任意深度的普通对象），所以这里遇到深结构是**正常**的，
 * 不是损坏。真正的风险是递归爆栈，用显式上限兜住。
 */
const MAX_SNAPSHOT_DEPTH = 64;

/**
 * 深拷贝成可无损 JSON 序列化的值。
 *
 * ⚠️ 超出资源上限时必须**显式失败**，不能悄悄写个 `null` 顶替原值。
 * 以前的写法是 `if (depth > 12) return null`：归档照写、校验和照算，
 * 磁盘上那份"完整归档"里已经躺着一片 null，而读回来的人看不出少了什么 ——
 * 这比拒绝归档糟得多，因为拒绝至少是可见的。
 *
 * 非 JSON 值、稀疏数组、特殊原型与循环均显式拒绝，不悄悄丢字段。
 */
function jsonSafeCopy(value, depth = 0, path = new Set()) {
  if (depth > MAX_SNAPSHOT_DEPTH) {
    const error = new Error(
      `archive snapshot exceeded the maximum nesting depth (${MAX_SNAPSHOT_DEPTH}); ` +
        'refusing to replace deeper values with null and call the archive complete',
    );
    error.code = 'SNAPSHOT_TOO_DEEP';
    throw error;
  }
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
  if (typeof value !== 'object' || value === undefined) throw new Error('archive source is not lossless JSON');
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) throw new Error('archive source is not a plain JSON object');

  if (path.has(value)) {
    const error = new Error('archive snapshot hit a circular reference; JSON cannot represent it losslessly');
    error.code = 'SNAPSHOT_CYCLIC';
    throw error;
  }
  path.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) if (!(i in value)) throw new Error('archive source has a sparse array');
      return value.map((item) => jsonSafeCopy(item, depth + 1, path));
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(out, key, { value: jsonSafeCopy(item, depth + 1, path), enumerable: true, writable: true, configurable: true });
    }
    return out;
  } finally {
    // 只挡**当前路径**上的环，同一个对象出现在兄弟分支是合法的 DAG，不该判错。
    path.delete(value);
  }
}

function roleOfEvent(event) {
  const type = event?.type;
  if (type === 'user/message') return 'user';
  if (type === 'assistant/message') return 'assistant';
  if (type === 'tool/result') return 'tool';
  if (type === 'system/message') return 'system';
  return 'other';
}

function messageToText(message) {
  if (!message || typeof message !== 'object') return null;
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'tool-call') {
      parts.push(`[tool-call ${block.name ?? '?'}] ${safeJson(block.arguments ?? block.args)}`);
    }
    else if (block.type === 'tool-result') {
      parts.push(`[tool-result ${block.callId ?? block.toolCallId ?? '?'}] ${blocksToPlain(block.content)}`);
    }
    else if (typeof block.type === 'string') parts.push(`[${block.type}]`);
  }
  return parts.length === 0 ? null : parts.join('\n');
}

function eventToText(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data;
  if (data === undefined) return null;
  if (typeof data === 'string') return data;
  if (typeof data === 'object' && typeof data.text === 'string') return data.text;
  return safeJson(data);
}

function blocksToPlain(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return safeJson(content);
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.length === 0 ? safeJson(content) : parts.join('\n');
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * PTC 只接受 JSON Schema 子集，范围写入描述，注册和运行时约束由 lib/tools.js 负责。
 */
export const HISTORY_TOOLS = Object.freeze([
  {
    name: 'history_list',
    description: 'List archived spans (skip if compactionId is already shown; prefer history_search).',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'Limit (1-100).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'history_read',
    description:
      'Read span/entry/attachment (prefer search/pattern/seqs; raw:true=JSON).',
    parameters: {
      type: 'object',
      properties: {
        compactionId: { type: 'string', description: 'Span id.' },
        attachmentId: { type: 'string', description: 'Id.' },
        rawBase64: { type: 'boolean', description: 'Base64.' },
        byteOffset: { type: 'integer', description: 'Byte offset (>=0).' },
        byteLimit: { type: 'integer', description: 'Byte limit (1-32768).' },
        offset: { type: 'integer', description: 'Offset (>=0).' },
        limit: { type: 'integer', description: 'Limit (1-40).' },
        seq: { type: 'integer', description: 'Seq (>=0).' },
        seqs: {
          type: 'array',
          items: { type: 'integer' },
          description: '<=8 non-negative seqs.',
        },
        lineStart: { type: 'integer', description: 'Start (>=1).' },
        lineEnd: { type: 'integer', description: 'End (>=1).' },
        pattern: { type: 'string', description: 'Filter pattern (1-200 chars).' },
        raw: {
          type: 'boolean',
          description: 'Raw.',
        },
        charOffset: { type: 'integer', description: 'Char offset (>=0).' },
        charLimit: { type: 'integer', description: 'Char limit (1-24000).' },
        full: {
          type: 'boolean',
          description: 'Non-text.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'history_search',
    description:
      'Search spans (exact+BM25F) with excerpts & lines. Batch up to 6 topics in queries:[...].',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Query.' },
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: '1-6 queries.',
        },
        limit: { type: 'integer', description: 'Limit (1-100).' },
        order: { type: 'string', enum: ['relevance', 'chronological'], description: 'Order.' },
        contextChars: { type: 'integer', description: 'Context chars (120-1200).' },
        inlineShortEntries: { type: 'boolean', description: 'Inline.' },
      },
      additionalProperties: false,
    },
  },
]);

/** Best-effort POSIX parent-directory fsync after atomic archive replacement or index update. */
async function syncDirBestEffort(dir) {
  if (process.platform === 'win32') return;
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch {
    // Directory fsync is unsupported on some platforms/filesystems; never interrupt commit.
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/** A complete span replaces its file only after the temporary file is fsynced. */
async function atomicArchiveWrite(file, content, signal) {
  signal?.throwIfAborted?.();
  const temp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  let handle;
  try {
    handle = await open(temp, 'wx', 0o600);
    if (typeof content === 'string') await handle.writeFile(content, 'utf8');
    else await handle.writeFile(content);
    await handle.sync(); await handle.close(); handle = null;
    signal?.throwIfAborted?.();
    await atomicReplace(temp, file, { storageTarget: `history/${basename(file)}` });
    await syncDirBestEffort(dirname(file));
  } finally { if (handle) await handle.close().catch(() => {}); await rm(temp, { force: true }).catch(() => {}); }
}
