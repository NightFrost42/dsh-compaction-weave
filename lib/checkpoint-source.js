// A lossy host cache is not original user evidence. For existing v2 references,
// recover only exact, hash-verified JSONL text and only for this compaction run.
import { AsyncLocalStorage } from 'node:async_hooks';
import { open, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { createZstdDecompress } from 'node:zlib';
import { isExternalFoldEvent, isExternalScriptSource, isReferenceContextKind } from './source-provenance.js';
import { originalTextSha256 } from './source-refs.js';

const recovery = new AsyncLocalStorage();
const MAX_PREFIX_BYTES = 64 * 1024 * 1024;
const MAX_LINE_CHARS = 16 * 1024 * 1024;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_SOURCES = 256;
const SHA256 = /^[a-f0-9]{64}$/;

function originalUserEvent(event) {
  return event?.type === 'user/message' && Number.isSafeInteger(event.seq) && event.seq >= 0 &&
    Number.isSafeInteger(event.time) && event.data?.role === 'user' &&
    typeof event.data.id === 'string' && event.data.id.length > 0 &&
    event.data.source?.kind === 'user' && !isReferenceContextKind('user');
}

function sameUserEvent(a, b) {
  return originalUserEvent(a) && originalUserEvent(b) &&
    a.seq === b.seq && a.time === b.time && a.data.id === b.data.id;
}

function textBlocks(message) {
  if (!Array.isArray(message?.content)) return null;
  const blocks = message.content.filter((block) => block?.type === 'text');
  return blocks.length > 0 && blocks.every((block) => typeof block.text === 'string') ? blocks : null;
}

function placeholderBlockCount(message) {
  const blocks = textBlocks(message);
  return blocks?.every((block) => block.text === '') ? blocks.length : 0;
}

function collectMissingSources(session) {
  const missing = new Map();
  for (const seq of session.surface?.nodes ?? []) {
    const checkpoint = session.eventAt(seq);
    const source = checkpoint?.data?.source;
    if (checkpoint?.type !== 'user/message' || checkpoint.seq !== seq ||
        source?.kind !== 'compact-checkpoint' || isExternalScriptSource(source) || isExternalFoldEvent(checkpoint, session)) continue;
    const refs = source.memorySources;
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      if (!Number.isSafeInteger(ref?.seq) || ref.seq < 0 || ref.seq >= seq ||
          ref.layout?.version !== 2 || !SHA256.test(ref.layout.originSha256 ?? '')) continue;
      const event = session.eventAt(ref.seq);
      if (!originalUserEvent(event) || event.seq !== ref.seq) continue;
      const count = placeholderBlockCount(event.data);
      // Do not undo a host message projection which intentionally differs from the event.
      if (count === 0 || placeholderBlockCount(session.deriveEventMessage(event)) !== count ||
          originalTextSha256(Array(count).fill('')) === ref.layout.originSha256) continue;
      const previous = missing.get(ref.seq);
      if (previous && previous.sha !== ref.layout.originSha256) return null;
      missing.set(ref.seq, { event, count, sha: ref.layout.originSha256 });
      if (missing.size > MAX_SOURCES) return null;
    }
  }
  return missing;
}

function sameFileRevision(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function readRawPrefix(stream, header, missing, signal) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const recovered = new Map();
  let bytes = 0, retainedBytes = 0, pending = '', seq = -1;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    signal?.throwIfAborted();
    bytes += chunk.length;
    if (bytes > MAX_PREFIX_BYTES) return null;
    pending += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end; (end = pending.indexOf('\n', start)) >= 0; start = end + 1) {
      if (end - start > MAX_LINE_CHARS) return null;
      const record = JSON.parse(pending.slice(start, end));
      if (seq === -1) {
        if (record?.type !== 'session' || record.version !== 4 ||
            record.id !== header.id || record.cwd !== header.cwd) return null;
      } else {
        if (record?.seq !== seq) return null;
        const target = missing.get(seq);
        if (target) {
          if (!sameUserEvent(target.event, record)) return null;
          const blocks = textBlocks(record.data);
          if (blocks?.length !== target.count) return null;
          const texts = blocks.map((block) => block.text);
          for (const text of texts) retainedBytes += Buffer.byteLength(text, 'utf8');
          if (retainedBytes > MAX_SOURCE_BYTES || originalTextSha256(texts) !== target.sha) return null;
          recovered.set(seq, { ...target, blocks: texts.map((text) => Object.freeze({ type: 'text', text })) });
          if (recovered.size === missing.size) return recovered;
        }
      }
      seq++;
    }
    pending = pending.slice(start);
    if (pending.length > MAX_LINE_CHARS) return null;
  }
  return null;
}

async function readVerifiedSources(path, header, missing, signal) {
  const handle = await open(path, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size === 0n) return null;
    signal?.throwIfAborted();
    const end = Number(before.size > BigInt(MAX_PREFIX_BYTES) ? BigInt(MAX_PREFIX_BYTES) : before.size) - 1;
    const input = handle.createReadStream({ start: 0, end, autoClose: false, signal });
    const decompressor = path.endsWith('.zstd') ? createZstdDecompress() : null;
    // Keep an error listener through teardown even after the prefix iterator
    // stops: cancellation can arrive while the file revision is being checked.
    let streamError;
    input.on('error', (error) => { streamError ??= error; decompressor?.destroy(error); });
    decompressor?.on('error', (error) => { streamError ??= error; });
    if (decompressor) input.pipe(decompressor);
    try {
      const sources = await readRawPrefix(decompressor ?? input, header, missing, signal);
      if (!sources) return null;
      // An append, replacement, or repair during the scan invalidates this view.
      const [after, named] = await Promise.all([handle.stat({ bigint: true }), stat(path, { bigint: true })]);
      return !streamError && sameFileRevision(before, after) && sameFileRevision(before, named) ? sources : null;
    } finally {
      input.destroy();
      decompressor?.destroy();
    }
  } finally {
    await handle.close();
  }
}

/** Run compaction with a read-only, attempt-local view of verified missing text. */
export async function withVerifiedCheckpointSources({ session, persistence, signal }, run) {
  if (!session?.id || typeof session.header?.cwd !== 'string' ||
      typeof session.eventAt !== 'function' || typeof session.deriveEventMessage !== 'function' ||
      typeof persistence?.stat !== 'function' || recovery.getStore()?.session === session) return run();
  let sources;
  let attempted = false;
  try {
    const seq = session.seq;
    const missing = collectMissingSources(session);
    if (missing?.size > 0) {
      attempted = true;
      signal?.throwIfAborted();
      // Ask the mounted backend for the current session's path, never a path
      // supplied by the checkpoint, a parent session, or a guessed directory.
      const snapshot = await persistence.stat(session.id, signal ? { signal } : undefined);
      const path = snapshot?.location?.path;
      if (snapshot?.formatStatus === 'current' && snapshot.header?.id === session.id &&
          snapshot.header.cwd === session.header.cwd && snapshot.location?.kind === 'jsonl' &&
          typeof path === 'string' && isAbsolute(path) && /^session\.v4\.jsonl(?:\.zstd)?$/.test(basename(path))) {
        sources = await readVerifiedSources(path, snapshot.header, missing, signal);
        if (session.seq !== seq) sources = null;
      }
    }
  } catch {
    // Let the original strict selector fail with its established redacted
    // error; paths and filesystem errors never leave this recovery attempt.
  }
  if (!attempted) return run();
  signal?.throwIfAborted();
  // Do not rescan the same missing source in nested span / continuation calls.
  sources ??= new Map();
  return recovery.run({ session, sources }, async () => {
    try { return await run(); }
    finally { sources.clear(); }
  });
}

/** Preserve the normal projection unless this exact empty source has verified text. */
export function deriveCheckpointSourceMessage(session, event) {
  const message = session.deriveEventMessage(event);
  const scope = recovery.getStore();
  const stored = scope?.session === session && scope.sources.get(event?.seq);
  if (!stored || !sameUserEvent(stored.event, event) ||
      placeholderBlockCount(event.data) !== stored.count || placeholderBlockCount(message) !== stored.count) return message;
  return { ...message, content: stored.blocks };
}
