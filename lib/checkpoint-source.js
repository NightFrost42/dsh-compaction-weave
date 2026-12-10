// A lossy host cache is not original user evidence. For existing v2 references,
// recover only exact, hash-verified JSONL text and only for this compaction run.
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import { open, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { createZstdDecompress } from 'node:zlib';
import { isExternalFoldEvent, isExternalScriptSource, isReferenceContextKind } from './source-provenance.js';
import { originalTextSha256 } from './source-refs.js';

const recovery = new AsyncLocalStorage();
const MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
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

function createPrefixScanner(header, missing, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const recovered = new Map();
  let bytes = 0, retainedBytes = 0, pending = '', seq = -1;
  let state = 'continue';

  function fail() {
    state = 'abort';
    return state;
  }

  function pushChunk(chunk) {
    if (state !== 'continue') return state;
    bytes += chunk.length;
    if (bytes > maxDecompressedBytes) return fail();
    pending += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end; (end = pending.indexOf('\n', start)) >= 0; start = end + 1) {
      if (end - start > MAX_LINE_CHARS) return fail();
      const record = JSON.parse(pending.slice(start, end));
      if (seq === -1) {
        if (record?.type !== 'session' || record.version !== 4 ||
            record.id !== header.id || record.cwd !== header.cwd) return fail();
      } else {
        if (record?.seq !== seq) return fail();
        const target = missing.get(seq);
        if (target) {
          if (!sameUserEvent(target.event, record)) return fail();
          const blocks = textBlocks(record.data);
          if (blocks?.length !== target.count) return fail();
          const texts = blocks.map((block) => block.text);
          for (const text of texts) retainedBytes += Buffer.byteLength(text, 'utf8');
          if (retainedBytes > MAX_SOURCE_BYTES || originalTextSha256(texts) !== target.sha) return fail();
          recovered.set(seq, { ...target, blocks: texts.map((text) => Object.freeze({ type: 'text', text })) });
          if (recovered.size === missing.size) {
            state = 'done';
            return state;
          }
        }
      }
      seq++;
    }
    pending = pending.slice(start);
    if (pending.length > MAX_LINE_CHARS) return fail();
    return state;
  }

  return {
    pushChunk,
    get state() { return state; },
    result() { return state === 'done' && recovered.size === missing.size ? recovered : null; },
  };
}

function writeZstdChunk(decompressor, chunk, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      decompressor.off('error', onError);
      decompressor.off('end', onEnd);
      decompressor.off('close', onClose);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => {
      const reason = signal.reason;
      decompressor.destroy();
      finish(reason);
    };
    const onError = (err) => finish(err);
    const onEnd = () => finish();
    const onClose = () => finish();
    signal?.addEventListener('abort', onAbort, { once: true });
    decompressor.once('error', onError);
    decompressor.once('end', onEnd);
    decompressor.once('close', onClose);
    decompressor.write(chunk, (err) => finish(err));
  });
}

function endZstdStream(decompressor, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      decompressor.off('error', onError);
      decompressor.off('end', onEnd);
      decompressor.off('close', onClose);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => {
      const reason = signal.reason;
      decompressor.destroy();
      finish(reason);
    };
    const onError = (err) => finish(err);
    const onEnd = () => finish();
    const onClose = () => finish();
    signal?.addEventListener('abort', onAbort, { once: true });
    decompressor.once('error', onError);
    decompressor.once('end', onEnd);
    decompressor.once('close', onClose);
    decompressor.end();
  });
}

async function scanZstdPrefix(handle, limit, scanner, signal) {
  const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limit));
  let physicalOffset = 0;
  let buffered = null;
  let bufferedPos = 0;
  let streamError = null;

  while (scanner.state === 'continue' && !streamError) {
    signal?.throwIfAborted();
    if ((!buffered || bufferedPos >= buffered.length) && physicalOffset >= limit) break;

    const decompressor = createZstdDecompress();
    const closed = once(decompressor, 'close').catch(() => {});
    let stoppedEarly = false;
    let frameEnded = false;

    decompressor.on('error', (error) => {
      if (!stoppedEarly) streamError ??= error;
    });
    decompressor.on('end', () => {
      frameEnded = true;
    });
    decompressor.on('data', (chunk) => {
      if (scanner.state !== 'continue') return;
      try {
        const nextState = scanner.pushChunk(chunk);
        if (nextState !== 'continue') {
          stoppedEarly = true;
          decompressor.destroy();
        }
      } catch (error) {
        streamError ??= error;
        stoppedEarly = true;
        decompressor.destroy();
      }
    });

    try {
      while (scanner.state === 'continue' && !streamError && !frameEnded && !decompressor.destroyed) {
        signal?.throwIfAborted();
        if (!buffered || bufferedPos >= buffered.length) {
          if (physicalOffset >= limit) break;
          const toRead = Math.min(buf.length, limit - physicalOffset);
          const { bytesRead } = await handle.read(buf, 0, toRead, physicalOffset);
          if (bytesRead <= 0) break;
          physicalOffset += bytesRead;
          buffered = Buffer.from(buf.subarray(0, bytesRead));
          bufferedPos = 0;
        }
        const slice = buffered.subarray(bufferedPos);
        const beforeWritten = decompressor.bytesWritten;
        await writeZstdChunk(decompressor, slice, signal);
        const delta = Math.max(0, decompressor.bytesWritten - beforeWritten);
        bufferedPos += frameEnded ? Math.min(slice.length, delta) : slice.length;
      }
      if (scanner.state === 'continue' && !streamError && !frameEnded && !decompressor.destroyed) {
        await endZstdStream(decompressor, signal);
      }
    } finally {
      if (!decompressor.destroyed) {
        stoppedEarly = true;
        decompressor.destroy();
      }
      await closed;
    }

    if (!frameEnded || decompressor.bytesWritten <= 0) break;
  }
  return streamError ? null : scanner.result();
}

async function scanPlainPrefix(handle, limit, scanner, signal) {
  const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, limit));
  let offset = 0;
  while (offset < limit && scanner.state === 'continue') {
    signal?.throwIfAborted();
    const toRead = Math.min(buf.length, limit - offset);
    const { bytesRead } = await handle.read(buf, 0, toRead, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
    scanner.pushChunk(buf.subarray(0, bytesRead));
  }
  return scanner.result();
}

async function readVerifiedSources(
  path,
  header,
  missing,
  signal,
  { maxCompressedBytes = MAX_COMPRESSED_BYTES, maxDecompressedBytes = MAX_DECOMPRESSED_BYTES } = {},
) {
  const handle = await open(path, 'r');
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size === 0n) return null;
    signal?.throwIfAborted();
    const limit = Number(before.size > BigInt(maxCompressedBytes) ? BigInt(maxCompressedBytes) : before.size);
    if (limit <= 0) return null;
    const scanner = createPrefixScanner(header, missing, maxDecompressedBytes);
    const sources = path.endsWith('.zstd')
      ? await scanZstdPrefix(handle, limit, scanner, signal)
      : await scanPlainPrefix(handle, limit, scanner, signal);
    if (!sources) return null;
    // An append, replacement, or repair during the scan invalidates this view.
    const [after, named] = await Promise.all([handle.stat({ bigint: true }), stat(path, { bigint: true })]);
    return sameFileRevision(before, after) && sameFileRevision(before, named) ? sources : null;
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
  let textIndex = 0;
  return {
    ...message,
    content: message.content.map((block) => (block?.type === 'text' ? stored.blocks[textIndex++] : block)),
  };
}
