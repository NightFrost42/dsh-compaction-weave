import {createHash, randomUUID} from 'node:crypto';
import {mkdir, open, rename, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';

const tryDigestOf = ref => {
  const match = /^sha256:([a-f0-9]{64})$/.exec(ref?.attachmentId ?? '');
  if (!match || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) return null;
  return match[1];
};
const digestOf = ref => {
  const digest = tryDigestOf(ref);
  if (!digest) throw new Error('attachment reference is not a verified host content address');
  return digest;
};
const isMissingAttachmentCode = code => code === 'ATTACHMENT_NOT_FOUND' || code === 'ENOENT';
const isMissingAttachmentError = error => {
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return false;
  if (isMissingAttachmentCode(error.code)) return true;
  const cause = error.cause;
  if (cause && typeof cause === 'object' && cause.name !== 'AbortError' && cause.name !== 'TimeoutError') {
    return isMissingAttachmentCode(cause.code);
  }
  return false;
};
const isNonNegSafeInt = value => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const archivedBlobMissingError = (message = 'archived attachment blob missing') =>
  Object.assign(new Error(message), { code: 'ARCHIVED_BLOB_MISSING' });

function visitEntryBlocks(entry, onBlock) {
  for (const content of [entry?.blocks, entry?.event?.data?.content, entry?.event?.data?.message?.content]) {
    if (!Array.isArray(content)) continue;
    let imageIndex = 0;
    for (const block of content) {
      if (block?.type === 'image') {
        onBlock(block, { scope: 'content', imageIndex });
        imageIndex += 1;
      } else if (block?.type === 'file') {
        onBlock(block, { scope: 'content', imageIndex: -1 });
      }
    }
  }
  for (const source of [entry?.source, entry?.event?.data?.source, entry?.event?.data?.message?.source]) {
    if (!Array.isArray(source?.preserved)) continue;
    for (const message of source.preserved) {
      if (!Array.isArray(message?.blocks)) continue;
      for (const block of message.blocks) {
        if (block?.type === 'image' || block?.type === 'file') {
          onBlock(block, { scope: 'preserved', imageIndex: -1 });
        }
      }
    }
  }
}

/** Collect verified image `attachmentId` values referenced within a single archive entry. */
export function collectEntryImageIds(entry, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const ids = new Set();
  visitEntryBlocks(entry, (block) => {
    if (block?.type !== 'image') return;
    const ref = block.attachment;
    const digest = allowForeignFallback ? tryDigestOf(ref) : digestOf(ref);
    if (digest) ids.add(ref.attachmentId);
  });
  return ids;
}

/** Collect verified `type === 'file'` attachment IDs referenced within a single archive entry. */
export function collectEntryFileIds(entry, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const ids = new Set();
  visitEntryBlocks(entry, (block) => {
    if (block?.type !== 'file') return;
    const ref = block.attachment;
    const digest = allowForeignFallback ? tryDigestOf(ref) : digestOf(ref);
    if (digest) ids.add(ref.attachmentId);
  });
  return ids;
}

/** Sanitize a file attachment display name into a bounded basename without host directory paths. */
export function sanitizeAttachmentBasename(name) {
  if (typeof name !== 'string') return '';
  const cleaned = name
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/[<>]/g, '')
    .trim();
  if (!cleaned) return '';
  const segments = cleaned.split(/[\\/]+/).filter(Boolean);
  const leaf = (segments.length > 0 ? segments[segments.length - 1] : cleaned).trim();
  if (!leaf || leaf === '.' || leaf === '..') return '';
  return leaf.length > 80 ? leaf.slice(0, 80).trimEnd() : leaf;
}

function sanitizeAttachmentMediaType(mediaType) {
  if (typeof mediaType !== 'string') return '';
  return mediaType
    .replace(/[\r\n\t\x00-\x1f\x7f<>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function buildMissingFileNoticeMeta(ref) {
  const name = sanitizeAttachmentBasename(ref?.name);
  const mediaType = sanitizeAttachmentMediaType(ref?.mediaType || ref?.mimeType || '');
  return {
    type: 'file',
    attachmentId: ref.attachmentId,
    bytes: ref.bytes,
    ...(name ? { name } : {}),
    ...(mediaType ? { mediaType } : {}),
  };
}

/** Deduplicate and sanitize missing file attachment metadata across spans/batches. */
export function sanitizeMissingFileAttachments(...lists) {
  const seen = new Set();
  const merged = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = item.attachmentId;
      if (typeof id !== 'string' || !id || seen.has(id)) continue;
      if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) continue;
      seen.add(id);
      merged.push(buildMissingFileNoticeMeta(item));
    }
  }
  return merged;
}

/** Format a compact, path-free notice block warning the model about skipped missing file attachments. */
export function formatMissingFileAttachmentsNotice(missingFiles) {
  if (!Array.isArray(missingFiles) || missingFiles.length === 0) return '';
  const shown = missingFiles.slice(0, 5).map((item) => {
    const id = typeof item?.attachmentId === 'string'
      ? item.attachmentId.replace(/[\r\n\t\x00-\x1f\x7f<>]+/g, '').slice(0, 120)
      : '?';
    const name = sanitizeAttachmentBasename(item?.name);
    const mediaType = sanitizeAttachmentMediaType(item?.mediaType);
    const bytes = Number.isSafeInteger(item?.bytes) && item.bytes >= 0 ? `${item.bytes} bytes` : '? bytes';
    const parts = [
      name ? `name=${JSON.stringify(name)}` : null,
      mediaType ? `mediaType=${mediaType}` : null,
      `attachmentId=${id}`,
      `bytes=${bytes}`,
    ].filter(Boolean);
    return `- ${parts.join(', ')}`;
  });
  if (missingFiles.length > 5) {
    shown.push(`(+${missingFiles.length - 5} more)`);
  }
  return [
    '<missing-file-attachments>',
    'Historical file attachments listed below were already removed from host storage before compaction; their binary contents were NOT archived and are unavailable. Do not assume these files still exist or attempt to read their bytes unless re-supplied by the user:',
    ...shown,
    '</missing-file-attachments>',
  ].join('\n');
}

/** Format an ultra-compact count-only notice block when full filenames would breach tight budgets. */
export function formatCompactMissingFileAttachmentsNotice(missingFiles) {
  if (!Array.isArray(missingFiles) || missingFiles.length === 0) return '';
  return `<missing-file-attachments>${missingFiles.length} historical file attachment(s) were missing from host storage before compaction and could not be archived.</missing-file-attachments>`;
}

/** Format a compact one-line suffix for Stage-1 mask / snip stubs when missing files were skipped. */
export function formatMissingFilesStubSuffix(missingFiles) {
  if (!Array.isArray(missingFiles) || missingFiles.length === 0) return '';
  const preview = missingFiles
    .slice(0, 3)
    .map((item) => sanitizeAttachmentBasename(item?.name) || item?.attachmentId || '?')
    .join(', ');
  const more = missingFiles.length > 3 ? ` (+${missingFiles.length - 3} more)` : '';
  return `[Missing file attachments skipped before archiving (${missingFiles.length}: ${preview}${more}); original files were already removed from host storage and their bytes are unavailable.]`;
}

/** Format a count-only suffix for tight Stage-1 mask / snip size budgets. */
export function formatShortMissingFilesStubSuffix(missingFiles) {
  if (!Array.isArray(missingFiles) || missingFiles.length === 0) return '';
  return `[Note: ${missingFiles.length} file attachment(s) missing before archiving]`;
}

/**
 * Collect image attachment IDs whose EVERY occurrence across `entries` is a confirmed
 * offloaded `image` block (never a live image or `file` block). Used identically by
 * `writeSpan` and `readSpan` to enforce tamper-resistant attachment manifests.
 */
export function collectOffloadedOnlyImageIds(entries, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const candidateOffloaded = new Set();
  const blocked = new Set();

  for (const entry of Array.isArray(entries) ? entries : []) {
    const offloadedIndexes = new Set(
      Array.isArray(entry?.snapshot?.offloadedImageIndexes)
        ? entry.snapshot.offloadedImageIndexes.filter(isNonNegSafeInt)
        : [],
    );
    visitEntryBlocks(entry, (block, { scope, imageIndex }) => {
      const ref = block.attachment;
      const digest = allowForeignFallback ? tryDigestOf(ref) : digestOf(ref);
      if (!digest) return;
      const attachmentId = ref.attachmentId;
      if (block.type === 'file') {
        blocked.add(attachmentId);
        return;
      }
      const isOffloadedImage = scope === 'preserved'
        ? block.offloaded === true
        : (block.offloaded === true || offloadedIndexes.has(imageIndex));
      if (isOffloadedImage) candidateOffloaded.add(attachmentId);
      else blocked.add(attachmentId);
    });
  }

  for (const id of blocked) candidateOffloaded.delete(id);
  return candidateOffloaded;
}
/** Collect every nested image/file block without flattening or mutating the original events. */
export function attachmentReferences(entries, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const found = new Map();
  for (const entry of entries) {
    visitEntryBlocks(entry, (item) => {
      const ref = item.attachment;
      if (allowForeignFallback) {
        if (!tryDigestOf(ref)) return;
      } else {
        digestOf(ref);
      }
      const key = item.type + ':' + ref.attachmentId;
      if (found.has(key) && found.get(key).ref.bytes !== ref.bytes) throw new Error('conflicting attachment byte counts');
      found.set(key, { type: item.type, ref });
    });
  }
  return [...found.values()];
}
/** Check that an attachment blob exists on disk with its declared byte size. */
export async function statAttachment(dir, ref) {
  const digest = digestOf(ref);
  let info;
  try {
    info = await stat(join(dir, 'attachments', digest + '.blob'));
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('attachment missing or size mismatch');
    throw new Error(`archived attachment unreadable (${error?.code ?? 'I/O error'})`);
  }
  if (!info.isFile() || info.size !== ref.bytes) throw new Error('attachment missing or size mismatch');
  return info;
}
/** Verify the whole object through one open handle and retain at most one bounded page. */
export async function readAttachmentPage(dir, ref, offset=0, limit=32768, signal) {
  const digest = digestOf(ref);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > ref.bytes || !Number.isSafeInteger(limit) || limit < 1 || limit > 32768) throw new Error('invalid attachment byte page');
  let handle;
  try {
    handle = await open(join(dir, 'attachments', digest + '.blob'), 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') throw archivedBlobMissingError('archived attachment blob missing');
    throw new Error(`archived attachment unreadable (${error?.code ?? 'I/O error'})`);
  }
  const hash = createHash('sha256'), chunks=[];let count=0;
  try {
    const buffer = Buffer.alloc(65536);
    for (;;) {
      signal?.throwIfAborted();
      let bytesRead;
      try {
        ({ bytesRead } = await handle.read(buffer, 0, buffer.length, count));
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw error;
        throw new Error(`archived attachment unreadable (${error?.code ?? 'I/O error'})`);
      }
      if(!bytesRead)break;
      const chunk=buffer.subarray(0,bytesRead);hash.update(chunk);
      const start=Math.max(0,offset-count),end=Math.min(bytesRead,offset+limit-count);
      if(end>start)chunks.push(Buffer.from(chunk.subarray(start,end)));
      count+=bytesRead;
    }
    if(count!==ref.bytes || hash.digest('hex')!==digest)throw new Error('archived attachment failed full size/SHA-256 verification');
    const bytes=Buffer.concat(chunks);const next=offset+bytes.length;
    return {attachmentId:ref.attachmentId,verified:true,encoding:'base64',byteOffset:offset,totalBytes:count,nextByteOffset:next<count?next:null,base64:bytes.toString('base64')};
  } finally {await handle.close();}
}
/** Verify the complete blob size and SHA-256 digest without retaining bytes or exposing host paths. */
export async function verifyAttachment(dir, ref, signal) {
  const digest = digestOf(ref);
  let handle;
  try {
    handle = await open(join(dir, 'attachments', digest + '.blob'), 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') throw archivedBlobMissingError('archived attachment blob missing');
    throw new Error(`archived attachment unreadable (${error?.code ?? 'I/O error'})`);
  }
  const hash = createHash('sha256');
  let count = 0;
  try {
    const buffer = Buffer.alloc(65536);
    for (;;) {
      signal?.throwIfAborted?.();
      let bytesRead;
      try {
        ({ bytesRead } = await handle.read(buffer, 0, buffer.length, count));
      } catch (error) {
        if (error?.name === 'AbortError' || signal?.aborted) throw error;
        throw new Error(`archived attachment unreadable (${error?.code ?? 'I/O error'})`);
      }
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      count += bytesRead;
    }
    if (count !== ref.bytes || hash.digest('hex') !== digest) {
      throw new Error('archived attachment failed full size/SHA-256 verification');
    }
    return { attachmentId: ref.attachmentId, bytes: count, verified: true };
  } finally {
    await handle.close();
  }
}
/** Back up admitted image bytes / verbatim file bytes before publishing the text archive. */
export async function preserveAttachments(dir, entries, provider, signal, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const offloadedImageIds = options?.offloadedImageIds instanceof Set ? options.offloadedImageIds : null;
  const missingOffloaded = Array.isArray(options?.missingOffloaded) ? options.missingOffloaded : null;
  const onMissingOffloaded = typeof options?.onMissingOffloaded === 'function' ? options.onMissingOffloaded : null;
  const allowMissingFiles = options?.allowMissingFiles === true;
  const missingFiles = Array.isArray(options?.missingFiles) ? options.missingFiles : null;
  const missingFileDetails = Array.isArray(options?.missingFileDetails) ? options.missingFileDetails : null;
  const foreignMissingFileDetails = Array.isArray(options?.foreignMissingFileDetails) ? options.foreignMissingFileDetails : null;
  const onMissingFile = typeof options?.onMissingFile === 'function' ? options.onMissingFile : null;
  const refs=attachmentReferences(entries, options);if(!refs.length)return [];
  await mkdir(join(dir,'attachments'),{recursive:true,mode:0o700});
  let preserved=[];
  const writeAndVerifyChunk = async (chunkData, handle, hash, state, declaredBytes, expectedDigest, signalArg) => {
    signalArg?.throwIfAborted?.();
    const chunk = Buffer.from(chunkData);
    hash.update(chunk);
    state.count += chunk.length;
    if (state.count > declaredBytes) throw new Error('attachment exceeds its declared size');
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesWritten } = await handle.write(
        chunk,
        offset,
        chunk.length - offset,
        state.count - chunk.length + offset,
      );
      if (!bytesWritten) throw new Error('short attachment write');
      offset += bytesWritten;
    }
    return expectedDigest;
  };
  for(const {type,ref} of refs) {
    let localProbeError = null;
    try {
      await readAttachmentPage(dir, ref, 0, 1, signal);
      preserved.push({ type, attachmentId: ref.attachmentId, bytes: ref.bytes });
      continue;
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
      localProbeError = error;
    }
    if(!provider) {
      if(allowForeignFallback) continue;
      throw new Error('attachments service is unavailable; refusing to discard unarchived binary content');
    }
    const digest=digestOf(ref),file=join(dir,'attachments',digest+'.blob'),temp=file+'.'+randomUUID()+'.tmp';
    let handle;
    let sourcePhase = 'read';
    let fileIterator = null;
    let streamDone = false;
    try {
      const writeState = { count: 0 };
      const hash = createHash('sha256');
      if (type === 'file') {
        sourcePhase = 'read';
        const stream = provider.readFileStream(ref, signal);
        fileIterator = stream?.[Symbol.asyncIterator]?.();
        if (!fileIterator || typeof fileIterator.next !== 'function') {
          throw new Error('attachment file stream is not async-iterable');
        }
        const firstStep = await fileIterator.next();
        if (firstStep.done) streamDone = true;
        // Delay creating the staging file until the first async source read resolves cleanly.
        sourcePhase = 'local';
        handle = await open(temp, 'wx', 0o600);
        if (!firstStep.done) {
          await writeAndVerifyChunk(firstStep.value, handle, hash, writeState, ref.bytes, digest, signal);
          while (true) {
            sourcePhase = 'read';
            const step = await fileIterator.next();
            sourcePhase = 'local';
            if (step.done) {
              streamDone = true;
              break;
            }
            await writeAndVerifyChunk(step.value, handle, hash, writeState, ref.bytes, digest, signal);
          }
        }
      } else {
        sourcePhase = 'read';
        const imgRes = await provider.readImage(ref, signal);
        sourcePhase = 'local';
        handle = await open(temp, 'wx', 0o600);
        await writeAndVerifyChunk(imgRes.data, handle, hash, writeState, ref.bytes, digest, signal);
      }
      if(writeState.count!==ref.bytes || hash.digest('hex')!==digest)throw new Error('attachment source size/SHA-256 mismatch');
      await handle.sync();await handle.close();handle=null;await rename(temp,file);
      preserved.push({type,attachmentId:ref.attachmentId,bytes:ref.bytes});
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
      const canExemptMissingOffloaded =
        sourcePhase === 'read' &&
        type === 'image' &&
        offloadedImageIds?.has(ref.attachmentId) &&
        isMissingAttachmentError(error);
      const canExemptMissingFile =
        allowMissingFiles &&
        missingFiles &&
        sourcePhase === 'read' &&
        type === 'file' &&
        isMissingAttachmentError(error);
      if (canExemptMissingOffloaded || canExemptMissingFile) {
        // Re-check shared local .blob before exempting in case a concurrent writer already committed it; never mask local corruption/I/O faults.
        try {
          await readAttachmentPage(dir, ref, 0, 1, signal);
          preserved.push({ type, attachmentId: ref.attachmentId, bytes: ref.bytes });
          continue;
        } catch (recheckError) {
          if (signal?.aborted || recheckError?.name === 'AbortError' || recheckError?.name === 'TimeoutError') throw recheckError;
          if (recheckError?.code !== 'ARCHIVED_BLOB_MISSING') throw recheckError;
        }
        if (localProbeError?.code !== 'ARCHIVED_BLOB_MISSING') throw localProbeError;
        if (canExemptMissingOffloaded) {
          const missingRecord = { type: 'image', attachmentId: ref.attachmentId, bytes: ref.bytes };
          missingOffloaded?.push(missingRecord);
          onMissingOffloaded?.(missingRecord);
        } else {
          const missingRecord = { type: 'file', attachmentId: ref.attachmentId, bytes: ref.bytes };
          missingFiles.push(missingRecord);
          const detail = buildMissingFileNoticeMeta(ref);
          missingFileDetails?.push(detail);
          onMissingFile?.(detail);
        }
        continue;
      }
      if (!allowForeignFallback) throw error;
      if (
        foreignMissingFileDetails &&
        sourcePhase === 'read' &&
        type === 'file' &&
        localProbeError?.code === 'ARCHIVED_BLOB_MISSING' &&
        isMissingAttachmentError(error)
      ) {
        try {
          await readAttachmentPage(dir, ref, 0, 1, signal);
          preserved.push({ type, attachmentId: ref.attachmentId, bytes: ref.bytes });
          continue;
        } catch (recheckError) {
          if (signal?.aborted || recheckError?.name === 'AbortError' || recheckError?.name === 'TimeoutError') throw recheckError;
          if (recheckError?.code === 'ARCHIVED_BLOB_MISSING') {
            foreignMissingFileDetails.push(buildMissingFileNoticeMeta(ref));
          } else {
            throw recheckError;
          }
        }
      }
    } finally {
      if (!streamDone && fileIterator && typeof fileIterator.return === 'function') {
        await Promise.resolve().then(() => fileIterator.return()).catch(() => {});
      }
      if(handle)await handle.close().catch(()=>{});
      await rm(temp,{force:true}).catch(()=>{});
    }
  }
  // Reconcile same-digest .blobs written later in this batch (e.g., file before live image with identical SHA-256).
  if ((missingFiles && missingFiles.length > 0) || (foreignMissingFileDetails && foreignMissingFileDetails.length > 0)) {
    const recoveredFileIds = new Set();
    const candidateIds = new Set([
      ...(missingFiles ?? []).map((item) => item.attachmentId),
      ...(foreignMissingFileDetails ?? []).map((item) => item.attachmentId),
    ]);
    for (const { type, ref } of refs) {
      if (type !== 'file' || !candidateIds.has(ref.attachmentId)) continue;
      try {
        await readAttachmentPage(dir, ref, 0, 1, signal);
        recoveredFileIds.add(ref.attachmentId);
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError') throw err;
        if (err?.code !== 'ARCHIVED_BLOB_MISSING') throw err;
      }
    }
    if (recoveredFileIds.size > 0) {
      const preservedKeys = new Set(preserved.map((item) => `${item.type}:${item.attachmentId}`));
      for (const id of recoveredFileIds) preservedKeys.add(`file:${id}`);
      preserved = refs
        .filter(({ type, ref }) => preservedKeys.has(`${type}:${ref.attachmentId}`))
        .map(({ type, ref }) => ({ type, attachmentId: ref.attachmentId, bytes: ref.bytes }));
      if (missingFiles) {
        const remaining = missingFiles.filter((item) => !recoveredFileIds.has(item.attachmentId));
        missingFiles.splice(0, missingFiles.length, ...remaining);
      }
      if (missingFileDetails) {
        const remainingDetails = missingFileDetails.filter((item) => !recoveredFileIds.has(item.attachmentId));
        missingFileDetails.splice(0, missingFileDetails.length, ...remainingDetails);
      }
      if (foreignMissingFileDetails) {
        const remainingForeign = foreignMissingFileDetails.filter((item) => !recoveredFileIds.has(item.attachmentId));
        foreignMissingFileDetails.splice(0, foreignMissingFileDetails.length, ...remainingForeign);
      }
    }
  }
  return preserved;
}
