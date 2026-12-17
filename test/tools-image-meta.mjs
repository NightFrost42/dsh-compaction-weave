import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { zstdCompress as zstdCompressCb, zstdDecompress as zstdDecompressCb } from 'node:zlib';
import { collectOffloadedOnlyImageIds, preserveAttachments, verifyAttachment } from '../lib/attachments.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { CompactionArchive, HISTORY_TOOLS, spanEntries } from '../lib/history.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { __test } from '../lib/tools.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';

const zstdCompress = promisify(zstdCompressCb);
const zstdDecompress = promisify(zstdDecompressCb);

const { runTool } = __test;
const baseRoot = process.env.WEAVE_TEST_ROOT ?? tmpdir();

const results = [];
async function test(name, fn) {
  const start = performance.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Math.round(performance.now() - start) });
  } catch (error) {
    results.push({
      name,
      pass: false,
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

await test('history-tools-schema-declares-rawBase64', () => {
  const readSpec = HISTORY_TOOLS.find((t) => t.name === 'history_read');
  assert.ok(readSpec);
  assert.equal(readSpec.parameters.additionalProperties, false);
  assert.deepEqual(readSpec.parameters.properties.rawBase64?.type, 'boolean');
});

await test('image-attachment-defaults-to-verified-metadata-without-base64-or-host-paths', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-img-meta-'));
  try {
    const imgBytes = Buffer.alloc(65536, 0x2a);
    const fileBytes = Buffer.alloc(40960, 0x4b);
    const imgDigest = createHash('sha256').update(imgBytes).digest('hex');
    const fileDigest = createHash('sha256').update(fileBytes).digest('hex');
    const imgRef = {
      attachmentId: `sha256:${imgDigest}`,
      mediaType: 'image/png',
      width: 1280,
      height: 720,
      bytes: imgBytes.length,
      name: 'shot.png',
    };
    const fileRef = {
      attachmentId: `sha256:${fileDigest}`,
      mediaType: 'application/octet-stream',
      bytes: fileBytes.length,
      name: 'report.bin',
    };

    const archiveDir = join(root, 'archive');
    const archive = new CompactionArchive({ root: archiveDir });
    archive.attachments = {
      async readImage(ref) {
        assert.equal(ref.attachmentId, imgRef.attachmentId);
        return { data: imgBytes };
      },
      async *readFileStream(ref) {
        assert.equal(ref.attachmentId, fileRef.attachmentId);
        yield fileBytes;
      },
    };

    const sid = 'session-img-meta';
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-1',
      entries: [
        {
          seq: 1,
          type: 'user/message',
          role: 'user',
          text: 'inspect screenshot and report',
          blocks: [
            { type: 'image', attachment: imgRef },
            { type: 'file', attachment: fileRef },
          ],
        },
      ],
    });
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-other',
      entries: [{ seq: 2, type: 'user/message', role: 'user', text: 'empty span' }],
    });

    // Default history_read on image attachment -> compact verified metadata only
    const metaOut = await runTool(
      'history_read',
      archive,
      { compactionId: 'cmp-1', attachmentId: imgRef.attachmentId },
      { session: { id: sid } },
    );
    assert.ok(metaOut.length < 1024, `expected compact metadata JSON (<1024 chars), got ${metaOut.length}`);
    const parsedMeta = JSON.parse(metaOut);
    assert.equal(parsedMeta.type, 'image');
    assert.equal(parsedMeta.attachmentId, imgRef.attachmentId);
    assert.equal(parsedMeta.mediaType, 'image/png');
    assert.equal(parsedMeta.width, 1280);
    assert.equal(parsedMeta.height, 720);
    assert.equal(parsedMeta.bytes, imgBytes.length);
    assert.equal(parsedMeta.name, 'shot.png');
    assert.equal(parsedMeta.verified, true);
    assert.equal(parsedMeta.encoding, 'metadata-only');
    assert.equal(parsedMeta.base64, undefined);
    assert.match(parsedMeta.note, /rawBase64:\s*true/);
    assert.ok(!metaOut.includes(archiveDir), 'must never expose host archive path');
    assert.ok(!metaOut.includes('.blob'), 'must never expose internal blob filename');

    // Explicit rawBase64: true on image attachment -> paginated base64 chunks
    const imgChunks = [];
    let offset = 0;
    do {
      const pageStr = await runTool(
        'history_read',
        archive,
        {
          compactionId: 'cmp-1',
          attachmentId: imgRef.attachmentId,
          rawBase64: true,
          byteOffset: offset,
          byteLimit: 32768,
        },
        { session: { id: sid } },
      );
      const page = JSON.parse(pageStr);
      assert.equal(page.verified, true);
      assert.equal(page.encoding, 'base64');
      imgChunks.push(Buffer.from(page.base64, 'base64'));
      offset = page.nextByteOffset;
    } while (offset !== null);
    assert.deepEqual(Buffer.concat(imgChunks), imgBytes);

    // Non-image file without rawBase64 keeps original base64 paging
    const fileChunks = [];
    let fileOffset = 0;
    do {
      const pageStr = await runTool(
        'history_read',
        archive,
        {
          compactionId: 'cmp-1',
          attachmentId: fileRef.attachmentId,
          byteOffset: fileOffset,
          byteLimit: 16384,
        },
        { session: { id: sid } },
      );
      const page = JSON.parse(pageStr);
      assert.equal(page.verified, true);
      assert.equal(page.encoding, 'base64');
      fileChunks.push(Buffer.from(page.base64, 'base64'));
      fileOffset = page.nextByteOffset;
    } while (fileOffset !== null);
    assert.deepEqual(Buffer.concat(fileChunks), fileBytes);

    // CompactionArchive.readAttachment legacy contract unchanged
    const directPage = await archive.readAttachment(sid, 'cmp-1', imgRef.attachmentId, 0, 128);
    assert.equal(directPage.verified, true);
    assert.equal(directPage.encoding, 'base64');
    assert.equal(directPage.totalBytes, imgBytes.length);
    assert.deepEqual(Buffer.from(directPage.base64, 'base64'), imgBytes.subarray(0, 128));

    // Cross-span access refused
    await assert.rejects(archive.inspectAttachment(sid, 'cmp-other', imgRef.attachmentId), /does not belong/);
    const crossToolOut = await runTool(
      'history_read',
      archive,
      { compactionId: 'cmp-other', attachmentId: imgRef.attachmentId },
      { session: { id: sid } },
    );
    assert.match(crossToolOut, /^Cannot read archived attachment: .*does not belong/);

    // Strict-schema default pattern: '' with attachmentId succeeds; non-empty pattern with attachmentId rejects
    const strictAttachmentMeta = await runTool(
      'history_read',
      archive,
      {
        compactionId: 'cmp-1',
        attachmentId: imgRef.attachmentId,
        pattern: '',
        raw: false,
        charOffset: 0,
        charLimit: 60000,
      },
      { session: { id: sid } },
    );
    assert.equal(JSON.parse(strictAttachmentMeta).attachmentId, imgRef.attachmentId);
    assert.equal(
      await runTool(
        'history_read',
        archive,
        { compactionId: 'cmp-1', attachmentId: imgRef.attachmentId, pattern: 'abc' },
        { session: { id: sid } },
      ),
      'history_read lineStart/lineEnd/pattern cannot be combined with attachmentId.',
    );

    // Tampered .blob rejected cleanly (full SHA-256 verification)
    const blobPath = join(archive.dirFor(sid), 'attachments', `${imgDigest}.blob`);
    const corrupted = Buffer.from(imgBytes);
    corrupted[0] ^= 0xff;
    await writeFile(blobPath, corrupted);
    await assert.rejects(verifyAttachment(archive.dirFor(sid), imgRef), /SHA-256|verification/);
    await assert.rejects(archive.inspectAttachment(sid, 'cmp-1', imgRef.attachmentId), /attachment|verification/);
    const corruptToolOut = await runTool(
      'history_read',
      archive,
      { compactionId: 'cmp-1', attachmentId: imgRef.attachmentId },
      { session: { id: sid } },
    );
    assert.match(corruptToolOut, /^Cannot read archived attachment:/);
    assert.ok(!corruptToolOut.includes(archiveDir));

    // Missing .blob rejected cleanly without exposing host path
    await unlink(blobPath);
    await assert.rejects(verifyAttachment(archive.dirFor(sid), imgRef), (err) => {
      assert.match(err.message, /missing/);
      assert.ok(!err.message.includes(archiveDir));
      return true;
    });
    await assert.rejects(archive.inspectAttachment(sid, 'cmp-1', imgRef.attachmentId), /attachment|missing/);
    const missingToolOut = await runTool(
      'history_read',
      archive,
      { compactionId: 'cmp-1', attachmentId: imgRef.attachmentId },
      { session: { id: sid } },
    );
    assert.match(missingToolOut, /^Cannot read archived attachment:/);
    assert.ok(!missingToolOut.includes(archiveDir), 'missing blob error must not leak host path');
    assert.ok(!missingToolOut.includes('.blob'), 'missing blob error must not leak blob path');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('history-read-treats-null-and-blank-optional-args-as-omitted', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-strict-tool-args-'));
  try {
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const sid = 'session-strict-args';
    await archive.writeSpan({
      sessionId: sid,
      compactionId: 'cmp-1',
      entries: [
        { seq: 1, type: 'user/message', role: 'user', text: 'strict schema keeps null and empty optional args' },
        { seq: 2, type: 'tool/result', role: 'tool', text: 'busyTimeoutMs: 4750, lockCode: SQLITE_BUSY_SNAPSHOT_517' },
      ],
    });

    const spanRead = await runTool(
      'history_read',
      archive,
      { compactionId: 'cmp-1', seq: null, attachmentId: '' },
      { session: { id: sid } },
    );
    assert.match(spanRead, /# cmp-1 \(entries 1-2 of 2\)/);
    assert.match(spanRead, /SQLITE_BUSY_SNAPSHOT_517/);

    const seqFormatted = await runTool(
      'history_read',
      archive,
      {
        compactionId: ' cmp-1 ',
        seq: 1,
        attachmentId: null,
        charOffset: null,
        charLimit: null,
        offset: null,
        limit: null,
        raw: null,
        full: null,
        rawBase64: null,
      },
      { session: { id: sid } },
    );
    assert.match(seqFormatted, /^[\s\S]*# cmp-1 seq 1 \(1 of 2 entries\)/);
    assert.ok(!seqFormatted.startsWith('{"compactionId":'));

    const locateBySeq = await runTool(
      'history_read',
      archive,
      { compactionId: '   ', seq: 2, attachmentId: '   ' },
      { session: { id: sid } },
    );
    assert.match(locateBySeq, /# cmp-1 seq 2 \(1 of 2 entries\)/);
    assert.match(locateBySeq, /busyTimeoutMs: 4750/);

    const missingTarget = await runTool(
      'history_read',
      archive,
      { compactionId: null, seq: '', attachmentId: '' },
      { session: { id: sid } },
    );
    assert.equal(missingTarget, 'history_read requires a compactionId (or a seq to locate its archived span; see history_list).');

    assert.equal(
      await runTool('history_read', archive, { compactionId: 'cmp-1', seq: -1 }, { session: { id: sid } }),
      'history_read seq must be a non-negative safe integer.',
    );
    assert.equal(
      await runTool('history_read', archive, { compactionId: 'cmp-1', seq: 'abc' }, { session: { id: sid } }),
      'history_read seq must be a non-negative safe integer.',
    );
    assert.match(
      await runTool('history_read', archive, { compactionId: 'cmp-1', attachmentId: 123 }, { session: { id: sid } }),
      /attachmentId must be a string/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function makeOffloadTestImg(seed, tag = seed) {
  const bytes = Buffer.from(`png-payload-${seed}-${tag}`, 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  return {
    bytes,
    ref: {
      attachmentId: `sha256:${digest}`,
      mediaType: 'image/png',
      bytes: bytes.length,
      width: 640,
      height: 480,
      name: `shot-${seed}.png`,
    },
  };
}

function makeOffloadTestFileRef(seed) {
  const bytes = Buffer.from(`file-payload-${seed}`, 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  return {
    bytes,
    ref: {
      attachmentId: `sha256:${digest}`,
      bytes: bytes.length,
      name: `doc-${seed}.txt`,
    },
  };
}

function makeOffloadSessionHarness() {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const projectedMessages = new Map();
  const prunedSeqs = new Set();

  const session = {
    id: `sess-${randomUUID()}`,
    header: { version: 4, id: 'placeholder', createdAt: Date.now() - 60000, isSeeded: false },
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    toolHistory: () => [],
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (prunedSeqs.has(event.seq)) {
        return {
          role: 'toolResult',
          content: [{ type: 'text', text: '[pruned by tool-result-pruner]' }],
          toolCallId: event.data?.message?.toolCallId,
        };
      }
      if (projectedMessages.has(event.seq)) return projectedMessages.get(event.seq);
      if (event.type === 'user/message') return event.data;
      if (event.type === 'assistant/message') return event.data.message;
      if (event.type === 'system/message') return event.data.message;
      if (event.type === 'tool/result') return event.data.message;
      return null;
    },
    markPruned(seq) {
      prunedSeqs.add(seq);
    },
    append(type, data, meta = {}) {
      const seq = events.length;
      if (type === 'image/offload') {
        for (const target of data?.targets ?? []) {
          const ev = events[target.seq];
          const cur = session.deriveEventMessage(ev);
          const idxSet = new Set(target.imageIndexes);
          let imgIdx = 0;
          const nextContent = cur.content.map((b) => {
            if (b?.type !== 'image') return b;
            const curIdx = imgIdx++;
            return idxSet.has(curIdx) ? { ...b, offloaded: true } : b;
          });
          projectedMessages.set(target.seq, { ...cur, content: nextContent });
        }
        surface.contentGeneration += 1;
        const ev = { seq, type, data, ts: Date.now() };
        events.push(ev);
        return ev;
      }
      const ev = {
        seq,
        type,
        data,
        ts: Date.now(),
        ...(meta.surfaceOp ? { surfaceOp: meta.surfaceOp } : {}),
        ...(meta.sourceEventSeqs ? { sourceEventSeqs: meta.sourceEventSeqs } : {}),
      };
      events.push(ev);
      if (meta.surfaceOp === 'append') {
        surface.nodes.push(seq);
      } else if (meta.surfaceOp && meta.surfaceOp.op === 'replace') {
        const sIdx = surface.nodes.indexOf(meta.surfaceOp.startSeq);
        const eIdx = surface.nodes.indexOf(meta.surfaceOp.endSeq);
        assert.ok(sIdx >= 0 && eIdx >= sIdx);
        surface.nodes.splice(sIdx, eIdx - sIdx + 1, seq);
        surface.replaceGeneration += 1;
        surface.contentGeneration += 1;
      }
      return ev;
    },
  };

  return { session, events, projectedMessages };
}

function makeOffloadValidV2Summary(bodyText = 'Archived screenshots and constraints preserved cleanly.') {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  return headings
    .map((h, i) => `${h}\n${i === 3 ? '[filled by engine]' : i === 2 ? bodyText : 'Keep all constraints intact.'}`)
    .join('\n\n');
}

await test('offloaded-missing-images-archived-and-verified-cleanly', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-offload-missing-1-'));
  try {
    const { session } = makeOffloadSessionHarness();
    const uImg0 = makeOffloadTestImg('u0');
    const uImg1 = makeOffloadTestImg('u1');
    const tImg0 = makeOffloadTestImg('t0');
    const tImg1 = makeOffloadTestImg('t1');

    const uEv = session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [
          { type: 'text', text: 'Analyze both screenshots.' },
          { type: 'image', attachment: uImg0.ref },
          { type: 'image', attachment: uImg1.ref },
        ],
        source: { kind: 'user' },
      },
      { surfaceOp: 'append' },
    );
    const tcEv = session.append(
      'tool/call',
      { callId: 'call-shot-1', name: 'take_screenshot', arguments: '{}' },
      { surfaceOp: 'append' },
    );
    const trEv = session.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: {
          role: 'toolResult',
          toolCallId: 'call-shot-1',
          content: [
            { type: 'text', text: 'Captured 2 screenshots.' },
            { type: 'image', attachment: tImg0.ref },
            { type: 'image', attachment: tImg1.ref },
          ],
          source: { kind: 'tool-result', callId: 'call-shot-1' },
        },
      },
      { surfaceOp: 'append', sourceEventSeqs: [tcEv.seq] },
    );
    const txtEv = session.append(
      'assistant/message',
      {
        turn: 1,
        step: 2,
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done reviewing screenshots.' }] },
        stream: [],
      },
      { surfaceOp: 'append' },
    );

    session.append('image/offload', {
      targets: [
        { seq: uEv.seq, imageIndexes: [0] },
        { seq: trEv.seq, imageIndexes: [0, 1] },
      ],
    });

    const warns = [];
    const archive = new CompactionArchive({
      root: join(root, 'archive'),
      log: (lvl, msg) => warns.push({ lvl, msg }),
    });
    archive.attachments = {
      async readImage(ref) {
        if (ref.attachmentId === uImg0.ref.attachmentId) {
          throw Object.assign(new Error('Image blob deleted by ScreenshotCache.clean'), { code: 'ATTACHMENT_NOT_FOUND' });
        }
        if (ref.attachmentId === tImg0.ref.attachmentId) {
          throw Object.assign(new Error('Read failed'), { cause: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) });
        }
        if (ref.attachmentId === uImg1.ref.attachmentId) return { data: uImg1.bytes };
        if (ref.attachmentId === tImg1.ref.attachmentId) return { data: tImg1.bytes };
        throw Object.assign(new Error('unexpected id'), { code: 'ATTACHMENT_NOT_FOUND' });
      },
    };

    const entries = spanEntries(session, [uEv.seq, tcEv.seq, trEv.seq, txtEv.seq]);
    assert.deepEqual(entries[0].snapshot.offloadedImageIndexes, [0]);
    assert.equal(entries[1].snapshot.offloadedImageIndexes, undefined);
    assert.deepEqual(entries[2].snapshot.offloadedImageIndexes, [0, 1]);
    assert.equal(entries[3].snapshot.offloadedImageIndexes, undefined);

    const outPath = await archive.writeSpan({
      sessionId: session.id,
      compactionId: 'cmp-offload-1',
      entries,
    });
    assert.ok(outPath);
    assert.equal(warns.some((w) => w.lvl === 'warn' && w.msg.includes('skipped 2 offloaded image(s)')), true);

    const fullRead = await archive.readSpan(session.id, 'cmp-offload-1');
    assert.equal(fullRead.ok, true, fullRead.detail ?? fullRead.reason);
    assert.equal(fullRead.binaryVerified, true);
    assert.deepEqual(fullRead.header.attachments, [
      { type: 'image', attachmentId: uImg1.ref.attachmentId, bytes: uImg1.ref.bytes },
      { type: 'image', attachmentId: tImg1.ref.attachmentId, bytes: tImg1.ref.bytes },
    ]);
    assert.deepEqual(fullRead.header.offloadedMissingAttachments, [
      { type: 'image', attachmentId: uImg0.ref.attachmentId, bytes: uImg0.ref.bytes },
      { type: 'image', attachmentId: tImg0.ref.attachmentId, bytes: tImg0.ref.bytes },
    ]);

    const statRead = await archive.readSpan(session.id, 'cmp-offload-1', { verifyAttachments: 'stat' });
    assert.equal(statRead.ok, true, statRead.detail ?? statRead.reason);

    const pageU1 = await archive.readAttachment(session.id, 'cmp-offload-1', uImg1.ref.attachmentId, 0, 1024);
    assert.equal(Buffer.from(pageU1.base64, 'base64').toString('utf8'), uImg1.bytes.toString('utf8'));
    const metaT1 = await archive.inspectAttachment(session.id, 'cmp-offload-1', tImg1.ref.attachmentId);
    assert.equal(metaT1.verified, true);
    assert.equal(metaT1.bytes, tImg1.ref.bytes);

    await assert.rejects(
      archive.readAttachment(session.id, 'cmp-offload-1', uImg0.ref.attachmentId, 0, 1024),
      /already offloaded and removed from host storage/,
    );
    await assert.rejects(
      archive.inspectAttachment(session.id, 'cmp-offload-1', tImg0.ref.attachmentId),
      /already offloaded and removed from host storage/,
    );
    const toolMissingMsg = await runTool(
      'history_read',
      archive,
      { compactionId: 'cmp-offload-1', attachmentId: uImg0.ref.attachmentId },
      { session: { id: session.id } },
    );
    assert.match(toolMissingMsg, /already offloaded and removed from host storage/);

    const legacySpanPath = join(archive.dirFor(session.id), 'cmp-legacy-1.jsonl');
    const headerLine = JSON.stringify({ ...fullRead.header, compactionId: 'cmp-legacy-1' });
    const bodyText = entries.map((e) => JSON.stringify(e)).join('\n');
    await writeFile(legacySpanPath, `${headerLine}\n${bodyText}\n`, 'utf8');
    const compRes = await archive.compressLegacySpans();
    assert.equal(compRes.failedCount, 0);
    assert.equal(compRes.compressedCount, 1);
    const afterCompress = await archive.readSpan(session.id, 'cmp-legacy-1', { verifyAttachments: 'stat' });
    assert.equal(afterCompress.ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('pruned-tool-result-uses-log-image-offload-union', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-offload-missing-2-'));
  try {
    const { session } = makeOffloadSessionHarness();
    const img0 = makeOffloadTestImg('pruned0');
    const img1 = makeOffloadTestImg('pruned1');
    const tc = session.append('tool/call', { callId: 'call-prune', name: 'shot', arguments: '{}' }, { surfaceOp: 'append' });
    const tr = session.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: {
          role: 'toolResult',
          toolCallId: 'call-prune',
          content: [
            { type: 'image', attachment: img0.ref },
            { type: 'text', text: 'between' },
            { type: 'image', attachment: img1.ref },
          ],
          source: { kind: 'tool-result', callId: 'call-prune' },
        },
      },
      { surfaceOp: 'append', sourceEventSeqs: [tc.seq] },
    );

    session.append('image/offload', { targets: [{ seq: tr.seq, imageIndexes: [0] }] });
    session.append('image/offload', { targets: [{ seq: tr.seq, imageIndexes: [1] }] });
    session.markPruned(tr.seq);

    const archive = new CompactionArchive({ root: join(root, 'archive') });
    archive.attachments = {
      async readImage() {
        throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
      },
    };

    const entries = spanEntries(session, [tc.seq, tr.seq]);
    const trEntry = entries.find((e) => e.seq === tr.seq);
    assert.deepEqual(trEntry.snapshot.offloadedImageIndexes, [0, 1]);

    const written = await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-pruned', entries });
    assert.ok(written);
    const read = await archive.readSpan(session.id, 'cmp-pruned');
    assert.equal(read.ok, true, read.detail ?? read.reason);
    assert.deepEqual(read.header.attachments, []);
    assert.deepEqual(read.header.offloadedMissingAttachments, [
      { type: 'image', attachmentId: img0.ref.attachmentId, bytes: img0.ref.bytes },
      { type: 'image', attachmentId: img1.ref.attachmentId, bytes: img1.ref.bytes },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('text-only-zero-overhead-and-readable-offloaded-kept-normal', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-offload-missing-3-'));
  try {
    const { session } = makeOffloadSessionHarness();
    const u0 = session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
      { surfaceOp: 'append' },
    );
    const a0 = session.append(
      'assistant/message',
      { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] }, stream: [] },
      { surfaceOp: 'append' },
    );
    let touchedUnrelated = false;
    const origEventAt = session.eventAt;
    session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'later' }], source: { kind: 'user' } },
      { surfaceOp: 'append' },
    );
    session.eventAt = (s) => {
      if (s > a0.seq) touchedUnrelated = true;
      return origEventAt(s);
    };
    const textEntries = spanEntries(session, [u0.seq, a0.seq]);
    assert.equal(touchedUnrelated, false, 'text-only spans must not scan tail log events');
    assert.equal(textEntries[0].snapshot.offloadedImageIndexes, undefined);
    session.eventAt = origEventAt;

    const keptImg = makeOffloadTestImg('kept');
    const uImg = session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'image', attachment: keptImg.ref }],
        source: { kind: 'user' },
      },
      { surfaceOp: 'append' },
    );
    session.append('image/offload', { targets: [{ seq: uImg.seq, imageIndexes: [0] }] });

    const archive = new CompactionArchive({ root: join(root, 'archive') });
    archive.attachments = {
      async readImage(ref) {
        assert.equal(ref.attachmentId, keptImg.ref.attachmentId);
        return { data: keptImg.bytes };
      },
    };
    const imgEntries = spanEntries(session, [uImg.seq]);
    const written = await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-kept', entries: imgEntries });
    assert.ok(written);
    const read = await archive.readSpan(session.id, 'cmp-kept');
    assert.equal(read.ok, true);
    assert.equal(read.header.offloadedMissingAttachments, undefined);
    assert.deepEqual(read.header.attachments, [
      { type: 'image', attachmentId: keptImg.ref.attachmentId, bytes: keptImg.ref.bytes },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('e2e-engine-compaction-succeeds-with-deleted-offloaded-screenshots', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-offload-missing-e2e-'));
  try {
    const { session, events } = makeOffloadSessionHarness();
    session.append('turn/start', { turn: 1 });
    const deletedShot = makeOffloadTestImg('e2e-deleted');
    const liveShot = makeOffloadTestImg('e2e-live');

    session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: `Take a screenshot and check step ${'alpha '.repeat(400)}` }],
        source: { kind: 'user' },
      },
      { surfaceOp: 'append' },
    );
    session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'c1', name: 'computer_use', arguments: '{}' }],
        },
        stream: [],
      },
      { surfaceOp: 'append' },
    );
    const tc1 = session.append('tool/call', { callId: 'c1', name: 'computer_use', arguments: '{}' });
    const tr1 = session.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: {
          role: 'toolResult',
          toolCallId: 'c1',
          content: [
            { type: 'text', text: `Screenshot captured ${'beta '.repeat(400)}` },
            { type: 'image', attachment: deletedShot.ref },
          ],
          source: { kind: 'tool-result', callId: 'c1' },
        },
      },
      { surfaceOp: 'append', sourceEventSeqs: [tc1.seq] },
    );
    session.append(
      'assistant/message',
      { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: `Clicked button A. ${'gamma '.repeat(300)}` }] }, stream: [] },
      { surfaceOp: 'append' },
    );
    session.append('turn/end', { turn: 1, reason: 'completed' });
    session.append('turn/start', { turn: 2 });
    session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [
          { type: 'text', text: `Now check step 2 and inspect this live screenshot. ${'delta '.repeat(300)}` },
          { type: 'image', attachment: liveShot.ref },
        ],
        source: { kind: 'user' },
      },
      { surfaceOp: 'append' },
    );
    session.append(
      'assistant/message',
      { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Acknowledged step 2.' }] }, stream: [] },
      { surfaceOp: 'append' },
    );
    session.append('turn/end', { turn: 2, reason: 'completed' });
    session.append('turn/start', { turn: 3 });
    session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: 'Final check turn 3.' }],
        source: { kind: 'user' },
      },
      { surfaceOp: 'append' },
    );
    session.append(
      'assistant/message',
      { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Ready.' }] }, stream: [] },
      { surfaceOp: 'append' },
    );
    session.append('turn/end', { turn: 3, reason: 'completed' });

    session.append('image/offload', { targets: [{ seq: tr1.seq, imageIndexes: [0] }] });

    const logs = [];
    const ctx = {
      logger: {
        info: (msg) => logs.push({ lvl: 'info', msg: String(msg) }),
        warn: (msg) => logs.push({ lvl: 'warn', msg: String(msg) }),
        error: (msg) => logs.push({ lvl: 'error', msg: String(msg) }),
      },
      tokenMeter: {
        measure() {
          const nodes = session.surface.nodes.map((seq) => {
            const m = session.deriveEventMessage(events[seq]);
            return { seq, tokens: approxTokens(blocksToText(m?.content)) };
          });
          return { nodes, totalTokens: nodes.reduce((a, b) => a + b.tokens, 0) };
        },
      },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: 200000, defaultMaxTokens: 8192 }),
        async *stream() {
          yield { type: 'text-delta', index: 0, text: makeOffloadValidV2Summary('Keep rule K99 and clicked button A.') };
          yield { type: 'finish', kind: 'stop', usage: { inputTokens: 120, outputTokens: 80 } };
        },
      },
      sessions: { flush: async () => {} },
      on() {},
      provide() {},
    };

    const { config } = resolveConfig({
      archiveDir: join(root, 'archive'),
      archiveEnabled: true,
      language: 'en',
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 10,
      maxSummaryTokens: 512,
      headroomTokens: 512,
      auditEnabled: false,
      offloadImages: false,
      observationMaskEnabled: false,
      snipEnabled: false,
      proactiveEnabled: false,
      continuationEnabled: false,
      sessionMemoryMode: 'off',
    });
    const engine = new WeaveCompactionEngine(ctx, config);
    engine.archive.attachments = {
      async readImage(ref) {
        if (ref.attachmentId === deletedShot.ref.attachmentId) {
          throw Object.assign(new Error('Cleaned screenshot blob missing'), { code: 'ATTACHMENT_NOT_FOUND' });
        }
        if (ref.attachmentId === liveShot.ref.attachmentId) return { data: liveShot.bytes };
        throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
      },
    };
    const agent = {
      session,
      options: { provider: 'p', model: 'm' },
      runMaintenance: (fn) => fn(new AbortController().signal),
    };
    const result = await engine.compactNow(agent, new AbortController().signal, 'cmd-offload-missing');
    assert.ok(result?.compactionId, `expected compactionId from compactNow, got ${JSON.stringify(result)}`);
    assert.equal(logs.some((l) => l.lvl === 'warn' && l.msg.includes('skipped 1 offloaded image(s)')), true);

    const verified = await engine.archive.readSpan(session.id, result.compactionId);
    assert.equal(verified.ok, true, verified.detail ?? verified.reason);
    assert.deepEqual(verified.header.offloadedMissingAttachments, [
      { type: 'image', attachmentId: deletedShot.ref.attachmentId, bytes: deletedShot.ref.bytes },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('fail-closed-on-live-mixed-file-io-no-provider-and-live-projection', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-offload-missing-neg-'));
  try {
    const archiveDir = join(root, 'archive');
    const missingLive = makeOffloadTestImg('live-miss');
    const dupShared = makeOffloadTestImg('dup-shared');
    const fileItem = makeOffloadTestFileRef('file-miss');

    {
      const { session } = makeOffloadSessionHarness();
      const u = session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'image', attachment: missingLive.ref }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      const archive = new CompactionArchive({ root: archiveDir });
      archive.attachments = {
        async readImage() {
          throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
        },
      };
      const entries = spanEntries(session, [u.seq]);
      assert.equal(collectOffloadedOnlyImageIds(entries).size, 0);
      const res = await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-live', entries });
      assert.equal(res, null);
      assert.equal(archive.consumeLastWriteFailure(session.id, 'cmp-live')?.archiveFailureStage, 'attachments');
    }

    {
      const { session } = makeOffloadSessionHarness();
      const u1 = session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'image', attachment: dupShared.ref }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      const u2 = session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'image', attachment: dupShared.ref }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      session.append('image/offload', { targets: [{ seq: u1.seq, imageIndexes: [0] }] });

      const archive = new CompactionArchive({ root: archiveDir });
      archive.attachments = {
        async readImage() {
          throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
        },
      };
      const entries = spanEntries(session, [u1.seq, u2.seq]);
      assert.equal(collectOffloadedOnlyImageIds(entries).size, 0);
      const res = await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-dup', entries });
      assert.equal(res, null);
    }

    {
      const fileEntries = [
        {
          blocks: [
            { type: 'image', attachment: fileItem.ref, offloaded: true },
            { type: 'file', attachment: fileItem.ref },
          ],
          snapshot: { kind: 'historical-session-event', offloadedImageIndexes: [0] },
        },
        {
          blocks: [{ type: 'file', attachment: makeOffloadTestFileRef('file-forged').ref, offloaded: true }],
        },
      ];
      assert.equal(collectOffloadedOnlyImageIds(fileEntries).size, 0);
      const preservedOff = makeOffloadTestImg('preserved-off');
      assert.deepEqual(
        [...collectOffloadedOnlyImageIds([
          {
            source: {
              kind: 'compact-checkpoint',
              preserved: [{ role: 'user', blocks: [{ type: 'image', attachment: preservedOff.ref, offloaded: true }] }],
            },
          },
        ])],
        [preservedOff.ref.attachmentId],
      );
      assert.equal(
        collectOffloadedOnlyImageIds([
          {
            blocks: [{ type: 'image', attachment: preservedOff.ref, offloaded: true }],
            snapshot: { kind: 'historical-session-event', offloadedImageIndexes: [0] },
          },
          {
            source: {
              kind: 'compact-checkpoint',
              preserved: [{ role: 'user', blocks: [{ type: 'image', attachment: preservedOff.ref }] }],
            },
          },
        ]).size,
        0,
      );
      const missingOut = [];
      await assert.rejects(
        preserveAttachments(
          join(root, 'att-file-neg'),
          [{ blocks: [{ type: 'file', attachment: fileItem.ref, offloaded: true }] }],
          {
            async *readFileStream() {
              throw Object.assign(new Error('missing file'), { code: 'ENOENT' });
            },
          },
          new AbortController().signal,
          { offloadedImageIds: new Set([fileItem.ref.attachmentId]), missingOffloaded: missingOut },
        ),
        /missing file/,
      );
      assert.equal(missingOut.length, 0);
    }

    {
      const { session } = makeOffloadSessionHarness();
      const staleImg = makeOffloadTestImg('stale-live');
      const u = session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'image', attachment: staleImg.ref }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      session.append('image/offload', { targets: [{ seq: u.seq, imageIndexes: [0] }] });
      const origDerive = session.deriveEventMessage.bind(session);
      session.deriveEventMessage = (ev) => (ev.seq === u.seq ? ev.data : origDerive(ev));

      const entries = spanEntries(session, [u.seq]);
      assert.equal(entries[0].snapshot.offloadedImageIndexes, undefined);
      const archive = new CompactionArchive({ root: archiveDir });
      archive.attachments = {
        async readImage() {
          throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
        },
      };
      assert.equal(await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-stale', entries }), null);
    }

    {
      const { session } = makeOffloadSessionHarness();
      const offImg = makeOffloadTestImg('io-err');
      const u = session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'image', attachment: offImg.ref }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      session.append('image/offload', { targets: [{ seq: u.seq, imageIndexes: [0] }] });
      const entries = spanEntries(session, [u.seq]);

      for (const errFactory of [
        () => Object.assign(new Error('EACCES denied'), { code: 'EACCES' }),
        () => Object.assign(new Error('EIO fault'), { code: 'EIO' }),
        () => Object.assign(new Error('wrapped EIO'), { cause: Object.assign(new Error('EIO'), { code: 'EIO' }) }),
        () => Object.assign(new Error('aborted'), { name: 'AbortError' }),
      ]) {
        const archive = new CompactionArchive({ root: join(root, 'archive-errs') });
        archive.attachments = {
          async readImage() {
            throw errFactory();
          },
        };
        if (errFactory().name === 'AbortError') {
          await assert.rejects(
            archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-abort', entries }),
            (e) => e?.name === 'AbortError',
          );
        } else {
          assert.equal(await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-err', entries }), null);
        }
      }

      const badDigestArchive = new CompactionArchive({ root: join(root, 'archive-sha') });
      badDigestArchive.attachments = {
        async readImage() {
          return { data: Buffer.alloc(offImg.ref.bytes, 0x7a) };
        },
      };
      assert.equal(await badDigestArchive.writeSpan({ sessionId: session.id, compactionId: 'cmp-sha', entries }), null);

      const noProviderArchive = new CompactionArchive({ root: join(root, 'archive-noprovider') });
      assert.equal(await noProviderArchive.writeSpan({ sessionId: session.id, compactionId: 'cmp-noprovider', entries }), null);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('tampering-header-offloadedMissingAttachments-rejected-with-manifest-mismatch', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-offload-missing-tamper-'));
  try {
    const { session } = makeOffloadSessionHarness();
    const offImg = makeOffloadTestImg('t-off');
    const liveImg = makeOffloadTestImg('t-live');

    const uOff = session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'image', attachment: offImg.ref }], source: { kind: 'user' } },
      { surfaceOp: 'append' },
    );
    const uLive = session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'image', attachment: liveImg.ref }], source: { kind: 'user' } },
      { surfaceOp: 'append' },
    );
    session.append('image/offload', { targets: [{ seq: uOff.seq, imageIndexes: [0] }] });

    const archive = new CompactionArchive({ root: join(root, 'archive') });
    archive.attachments = {
      async readImage(ref) {
        if (ref.attachmentId === offImg.ref.attachmentId) {
          throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
        }
        return { data: liveImg.bytes };
      },
    };

    const entries = spanEntries(session, [uOff.seq, uLive.seq]);
    const file = await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-tamper', entries });
    assert.ok(file);

    const origCompressed = await readFile(file);
    const origText = (await zstdDecompress(origCompressed)).toString('utf8');
    const firstNl = origText.indexOf('\n');
    const origHeader = JSON.parse(origText.slice(0, firstNl));
    const rest = origText.slice(firstNl);

    const tamperedHeader1 = {
      ...origHeader,
      attachments: [],
      offloadedMissingAttachments: [
        ...origHeader.offloadedMissingAttachments,
        { type: 'image', attachmentId: liveImg.ref.attachmentId, bytes: liveImg.ref.bytes },
      ],
    };
    await writeFile(file, await zstdCompress(Buffer.from(`${JSON.stringify(tamperedHeader1)}${rest}`, 'utf8')));
    const res1 = await archive.readSpan(session.id, 'cmp-tamper');
    assert.equal(res1.ok, false);
    assert.equal(res1.reason, 'attachment');
    assert.equal(res1.detail, 'attachment manifest mismatch');

    const tamperedHeader2 = {
      ...origHeader,
      offloadedMissingAttachments: [
        ...origHeader.offloadedMissingAttachments,
        ...origHeader.offloadedMissingAttachments,
      ],
    };
    await writeFile(file, await zstdCompress(Buffer.from(`${JSON.stringify(tamperedHeader2)}${rest}`, 'utf8')));
    const res2 = await archive.readSpan(session.id, 'cmp-tamper');
    assert.equal(res2.ok, false);
    assert.equal(res2.reason, 'attachment');
    assert.equal(res2.detail, 'attachment manifest mismatch');

    const tamperedHeader3 = {
      ...origHeader,
      offloadedMissingAttachments: [],
    };
    await writeFile(file, await zstdCompress(Buffer.from(`${JSON.stringify(tamperedHeader3)}${rest}`, 'utf8')));
    const res3 = await archive.readSpan(session.id, 'cmp-tamper');
    assert.equal(res3.ok, false);
    assert.equal(res3.reason, 'attachment');
    assert.equal(res3.detail, 'attachment manifest mismatch');

    const tamperedHeader4 = {
      ...origHeader,
      attachments: [
        { type: 'image', attachmentId: offImg.ref.attachmentId, bytes: offImg.ref.bytes },
        ...origHeader.attachments,
      ],
    };
    await writeFile(file, await zstdCompress(Buffer.from(`${JSON.stringify(tamperedHeader4)}${rest}`, 'utf8')));
    const res4 = await archive.readSpan(session.id, 'cmp-tamper');
    assert.equal(res4.ok, false);
    assert.equal(res4.reason, 'attachment');
    assert.equal(res4.detail, 'attachment manifest mismatch');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
