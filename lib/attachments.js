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
  const refs=attachmentReferences(entries, options);if(!refs.length)return [];
  await mkdir(join(dir,'attachments'),{recursive:true,mode:0o700});
  const preserved=[];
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
    let sourceReadComplete = false;
    try {
      const stream=type==='file'?provider.readFileStream(ref,signal):[ (await provider.readImage(ref,signal)).data ];
      sourceReadComplete = true;
      handle=await open(temp,'wx',0o600);let count=0;const hash=createHash('sha256');
      for await(const data of stream) {
        signal?.throwIfAborted();const chunk=Buffer.from(data);hash.update(chunk);count+=chunk.length;
        if(count>ref.bytes)throw new Error('attachment exceeds its declared size');
        let offset=0;while(offset<chunk.length){const {bytesWritten}=await handle.write(chunk,offset,chunk.length-offset,count-chunk.length+offset);if(!bytesWritten)throw new Error('short attachment write');offset+=bytesWritten;}
      }
      if(count!==ref.bytes || hash.digest('hex')!==digest)throw new Error('attachment source size/SHA-256 mismatch');
      await handle.sync();await handle.close();handle=null;await rename(temp,file);
      preserved.push({type,attachmentId:ref.attachmentId,bytes:ref.bytes});
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
      // Exempt missing host blobs only when source read failed with NOT_FOUND/ENOENT and all refs in this span are offloaded images.
      if (!sourceReadComplete && type === 'image' && offloadedImageIds?.has(ref.attachmentId) && isMissingAttachmentError(error)) {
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
        const missingRecord = { type: 'image', attachmentId: ref.attachmentId, bytes: ref.bytes };
        missingOffloaded?.push(missingRecord);
        onMissingOffloaded?.(missingRecord);
        continue;
      }
      if (!allowForeignFallback) throw error;
    } finally {if(handle)await handle.close().catch(()=>{});await rm(temp,{force:true}).catch(()=>{});}
  }
  return preserved;
}
