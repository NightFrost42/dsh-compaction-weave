import {createHash, randomUUID} from 'node:crypto';
import {link, mkdir, open, readdir, rename, rm, stat} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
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
/** Collect every nested image/file block without flattening or mutating the original events. */
export function attachmentReferences(entries, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const found = new Map();
  const blocks = [];
  for (const entry of entries) {
    for (const content of [entry?.blocks, entry?.event?.data?.content, entry?.event?.data?.message?.content]) if (Array.isArray(content)) for (const block of content) blocks.push(block);
    for (const source of [entry?.source,entry?.event?.data?.source,entry?.event?.data?.message?.source])
      if (Array.isArray(source?.preserved)) for (const message of source.preserved) if (Array.isArray(message?.blocks)) for (const block of message.blocks) blocks.push(block);
  }
  for (const item of blocks) {
    if (item?.type !== 'image' && item?.type !== 'file') continue;
    const ref = item.attachment;
    if (allowForeignFallback) {
      if (!tryDigestOf(ref)) continue;
    } else {
      digestOf(ref);
    }
    const key = item.type + ':' + ref.attachmentId;
    if (found.has(key) && found.get(key).ref.bytes !== ref.bytes) throw new Error('conflicting attachment byte counts');
    found.set(key, {type:item.type, ref});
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
    if (error?.code === 'ENOENT') throw new Error('archived attachment blob missing');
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
    if (error?.code === 'ENOENT') throw new Error('archived attachment blob missing');
    throw new Error(`archived attachment unreadable (${error?.code ?? 'I/O error'})`);
  }
  const hash = createHash('sha256');
  let count = 0;
  try {
    const buffer = Buffer.alloc(65536);
    for (;;) {
      signal?.throwIfAborted?.();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, count);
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
async function sha256OfFile(path, signal) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    signal?.throwIfAborted?.();
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

/** Path of a content-addressed object in the host attachment store. */
export function hostAttachmentObjectPath(objectsRoot, digest) {
  return join(objectsRoot, digest.slice(0, 2), digest);
}

/**
 * Publish `file` as a hard link to the host's copy of the same object. The host
 * store is content addressed and immutable, so both names share one copy on
 * disk; if the host later removes its name, this one keeps the data. Returns
 * false (nothing changed) when the host object is absent, differs, or cannot
 * be linked (another volume, no permission); callers then copy instead.
 */
async function linkFromHostStore(objectsRoot, ref, file, signal) {
  if (typeof objectsRoot !== 'string' || !objectsRoot) return false;
  const digest = digestOf(ref);
  const source = hostAttachmentObjectPath(objectsRoot, digest);
  let info;
  try { info = await stat(source); } catch { return false; }
  if (!info.isFile() || info.size !== ref.bytes) return false;
  const verified = await sha256OfFile(source, signal).catch(() => null);
  if (!verified || verified.sha256 !== digest || verified.bytes !== ref.bytes) return false;
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await link(source, temp);
    await rename(temp, file);
    return true;
  } catch {
    await rm(temp, { force: true }).catch(() => {});
    return false;
  }
}

/**
 * Replace archived attachment blobs that duplicate host attachment objects with
 * hard links to them. Each host object is verified (size and SHA-256) before
 * the swap, which is an atomic rename; blobs in use or on another volume are
 * left as they are. Returns counts and the bytes no longer stored twice.
 */
export async function linkArchivedAttachmentsToHostStore(archiveRoot, objectsRoot, { signal = null, dryRun = false } = {}) {
  const result = { scanned: 0, linked: 0, alreadyShared: 0, notInHost: 0, failed: 0, bytesSaved: 0 };
  let sessionDirs = [];
  try { sessionDirs = await readdir(archiveRoot, { withFileTypes: true }); } catch { return result; }
  for (const dir of sessionDirs) {
    if (!dir.isDirectory() || dir.isSymbolicLink?.()) continue;
    const attachmentsDir = join(archiveRoot, dir.name, 'attachments');
    let blobs = [];
    try { blobs = await readdir(attachmentsDir, { withFileTypes: true }); } catch { continue; }
    for (const blob of blobs) {
      signal?.throwIfAborted?.();
      const match = /^([a-f0-9]{64})\.blob$/.exec(blob.name);
      if (!blob.isFile() || !match) continue;
      result.scanned += 1;
      const file = join(attachmentsDir, blob.name);
      let info;
      try { info = await stat(file); } catch { result.failed += 1; continue; }
      if (info.nlink > 1) { result.alreadyShared += 1; continue; }
      const ref = { attachmentId: 'sha256:' + match[1], bytes: info.size };
      let hostInfo;
      try { hostInfo = await stat(hostAttachmentObjectPath(objectsRoot, match[1])); } catch { result.notInHost += 1; continue; }
      if (!hostInfo.isFile() || hostInfo.size !== info.size) { result.notInHost += 1; continue; }
      if (dryRun) { result.linked += 1; result.bytesSaved += info.size; continue; }
      if (await linkFromHostStore(objectsRoot, ref, file, signal)) { result.linked += 1; result.bytesSaved += info.size; }
      else result.failed += 1;
    }
  }
  return result;
}

/** Back up admitted image bytes / verbatim file bytes before publishing the text archive. */
export async function preserveAttachments(dir, entries, provider, signal, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const refs=attachmentReferences(entries, options);if(!refs.length)return [];
  await mkdir(join(dir,'attachments'),{recursive:true,mode:0o700});
  const preserved=[];
  for(const {type,ref} of refs) {
    // Blobs are content addressed and only published after a full SHA-256 check
    // (temp file + rename below), and every read verifies them again. A present
    // blob of the declared size is reused without re-reading it on each span.
    try {await statAttachment(dir,ref);preserved.push({type,attachmentId:ref.attachmentId,bytes:ref.bytes});continue;}catch(error){if(signal?.aborted)throw error;}
    // Share the host's verified copy instead of storing the bytes twice.
    if(await linkFromHostStore(options?.hostObjectsRoot,ref,join(dir,'attachments',digestOf(ref)+'.blob'),signal)){preserved.push({type,attachmentId:ref.attachmentId,bytes:ref.bytes});continue;}
    if(!provider) {
      if(allowForeignFallback) continue;
      throw new Error('attachments service is unavailable; refusing to discard unarchived binary content');
    }
    const digest=digestOf(ref),file=join(dir,'attachments',digest+'.blob'),temp=file+'.'+randomUUID()+'.tmp';let handle;
    try {
      handle=await open(temp,'wx',0o600);let count=0;const hash=createHash('sha256');
      const stream=type==='file'?provider.readFileStream(ref,signal):[ (await provider.readImage(ref,signal)).data ];
      for await(const data of stream) {
        signal?.throwIfAborted();const chunk=Buffer.from(data);hash.update(chunk);count+=chunk.length;
        if(count>ref.bytes)throw new Error('attachment exceeds its declared size');
        let offset=0;while(offset<chunk.length){const {bytesWritten}=await handle.write(chunk,offset,chunk.length-offset,count-chunk.length+offset);if(!bytesWritten)throw new Error('short attachment write');offset+=bytesWritten;}
      }
      if(count!==ref.bytes || hash.digest('hex')!==digest)throw new Error('attachment source size/SHA-256 mismatch');
      await handle.sync();await handle.close();handle=null;await rename(temp,file);
      preserved.push({type,attachmentId:ref.attachmentId,bytes:ref.bytes});
    } catch (error) {
      if (signal?.aborted || !allowForeignFallback) throw error;
    } finally {if(handle)await handle.close().catch(()=>{});await rm(temp,{force:true}).catch(()=>{});}
  }
  return preserved;
}
