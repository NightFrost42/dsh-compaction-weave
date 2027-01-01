import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { zstdCompress as zstdCompressCb, zstdDecompress as zstdDecompressCb } from 'node:zlib';
import { collectEntryFileIds, collectOffloadedOnlyImageIds, formatMissingFileAttachmentsNotice, preserveAttachments, verifyAttachment } from '../lib/attachments.js';
import { decorateCompactCommand } from '../lib/command-compact.js';
import { resolveConfig } from '../lib/config.js';
import { probeDiskLiveness } from '../lib/disk-liveness.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { buildSpanCheckpointWithMetadata } from '../lib/engine/checkpoint-build.js';
import { appendMissingFileNoticeToCheckpointBlocks, canonicalMessageBytes, combineBatchResults } from '../lib/engine/shared.js';
import { buildBiliMigrationPlan, detectBiliSession } from '../lib/foreign-fold.js';
import { CompactionArchive, HISTORY_TOOLS, sanitizeLabelCandidate, spanEntries } from '../lib/history.js';
import { commitVisibleImageOffload } from '../lib/image-budget.js';
import { approxTokens, blocksToText, estimateHostHeuristicMessage } from '../lib/meter.js';
import { planMicrocompact } from '../lib/microcompact.js';
import { commitObservationMask, planObservationMask } from '../lib/observation-mask.js';
import { planPersistedOutput } from '../lib/persisted-output.js';
import { commitSnip, planSnip } from '../lib/snip.js';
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
    assert.match(
      await runTool(
        'history_read',
        archive,
        { compactionId: 'cmp-1', attachmentId: imgRef.attachmentId, pattern: 'abc' },
        { session: { id: sid } },
      ),
      /^history_read lineStart\/lineEnd\/pattern cannot be combined with attachmentId\. Example: history_read\(/,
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
    assert.match(missingTarget, /^history_read requires a compactionId \(or a seq to locate its archived span; see history_list\)\. Example: history_read\(/);

    assert.match(
      await runTool('history_read', archive, { compactionId: 'cmp-1', seq: -1 }, { session: { id: sid } }),
      /^history_read seq must be a non-negative safe integer\. Example: history_read\(/,
    );
    assert.match(
      await runTool('history_read', archive, { compactionId: 'cmp-1', seq: 'abc' }, { session: { id: sid } }),
      /^history_read seq must be a non-negative safe integer\. Example: history_read\(/,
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
    const bodyText = fullRead.entries.map((e) => JSON.stringify(e)).join('\n');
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
    assert.deepEqual(imgEntries[0].snapshot.offloadedImageIndexes, [0]);
    const baselineEntries = JSON.parse(JSON.stringify(imgEntries));
    delete baselineEntries[0].snapshot.offloadedImageIndexes;

    const written = await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-kept', entries: imgEntries });
    assert.ok(written);
    assert.ok(await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-kept-base', entries: baselineEntries }));

    const read = await archive.readSpan(session.id, 'cmp-kept');
    const readBase = await archive.readSpan(session.id, 'cmp-kept-base');
    assert.equal(read.ok, true);
    assert.equal(readBase.ok, true);
    assert.equal(read.header.offloadedMissingAttachments, undefined);
    assert.equal(Object.hasOwn(read.header, 'offloadedMissingAttachments'), false);
    assert.equal(read.entries[0].snapshot.offloadedImageIndexes, undefined);
    assert.equal(read.entries[0].snapshot.offloadedMissingImageIds, undefined);
    assert.equal(
      Buffer.compare(
        Buffer.from(read.entries.map((e) => JSON.stringify(e)).join('\n'), 'utf8'),
        Buffer.from(readBase.entries.map((e) => JSON.stringify(e)).join('\n'), 'utf8'),
      ),
      0,
    );
    assert.equal(read.header.bytes, readBase.header.bytes);
    assert.equal(read.header.checksum, readBase.header.checksum);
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

function makePrunerReplacement(session, prevEv, prunedText = '[pruned middle]') {
  const original = session.deriveEventMessage(prevEv);
  const nextContent = [];
  let textReplaced = false;
  for (const block of original.content) {
    if (block?.type === 'text') {
      if (!textReplaced) {
        nextContent.push({ ...block, text: prunedText });
        textReplaced = true;
      }
      continue;
    }
    nextContent.push(block);
  }
  if (!textReplaced) nextContent.unshift({ type: 'text', text: prunedText });
  session.append('compaction/prune', {
    shadowedRange: { start: prevEv.seq, end: prevEv.seq },
    shadowedSeqs: [prevEv.seq],
    shadowedTokenCount: 100,
  });
  return session.append(
    'tool/result',
    {
      ...prevEv.data,
      message: {
        ...original,
        content: nextContent,
      },
    },
    {
      surfaceOp: { op: 'replace', startSeq: prevEv.seq, endSeq: prevEv.seq },
      sourceEventSeqs: [prevEv.seq],
    },
  );
}

await test('tool-result-pruner-replacement-chains-and-negative-boundaries', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-pruner-chain-'));
  try {
    // 1. All 4 real ToolResultPruner + image/offload orders
    for (const order of ['offload-offload', 'prune-offload-offload', 'offload-prune-offload', 'offload-offload-prune']) {
      const { session } = makeOffloadSessionHarness();
      const img0 = makeOffloadTestImg(`${order}-0`);
      const img1 = makeOffloadTestImg(`${order}-1`);
      const tc = session.append('tool/call', { callId: `call-${order}`, name: 'shot', arguments: '{}' }, { surfaceOp: 'append' });
      const orig = session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: `call-${order}`,
            content: [
              { type: 'text', text: 'A'.repeat(200) },
              { type: 'image', attachment: img0.ref },
              { type: 'image', attachment: img1.ref },
            ],
            source: { kind: 'tool-result', callId: `call-${order}` },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tc.seq] },
      );

      let surfaceEv = orig;
      if (order === 'offload-offload') {
        session.append('image/offload', { targets: [{ seq: orig.seq, imageIndexes: [0] }] });
        session.append('image/offload', { targets: [{ seq: orig.seq, imageIndexes: [1] }] });
      } else if (order === 'prune-offload-offload') {
        surfaceEv = makePrunerReplacement(session, orig);
        session.append('image/offload', { targets: [{ seq: surfaceEv.seq, imageIndexes: [0] }] });
        session.append('image/offload', { targets: [{ seq: surfaceEv.seq, imageIndexes: [1] }] });
      } else if (order === 'offload-prune-offload') {
        session.append('image/offload', { targets: [{ seq: orig.seq, imageIndexes: [0] }] });
        surfaceEv = makePrunerReplacement(session, orig);
        session.append('image/offload', { targets: [{ seq: surfaceEv.seq, imageIndexes: [1] }] });
      } else if (order === 'offload-offload-prune') {
        session.append('image/offload', { targets: [{ seq: orig.seq, imageIndexes: [0] }] });
        session.append('image/offload', { targets: [{ seq: orig.seq, imageIndexes: [1] }] });
        surfaceEv = makePrunerReplacement(session, orig);
      }

      const archive = new CompactionArchive({ root: join(root, `archive-${order}`) });
      archive.attachments = {
        async readImage() {
          throw Object.assign(new Error('deleted by ScreenshotCache'), { code: 'ATTACHMENT_NOT_FOUND' });
        },
      };
      const entries = spanEntries(session, [surfaceEv.seq]);
      for (const e of entries.filter((x) => x.type === 'tool/result')) {
        assert.deepEqual(e.snapshot.offloadedImageIndexes, [0, 1], `${order} seq=${e.seq} must mark [0,1]`);
      }
      const cid = `cmp-${order}`;
      assert.ok(await archive.writeSpan({ sessionId: session.id, compactionId: cid, entries }), `${order} writeSpan failed`);
      const read = await archive.readSpan(session.id, cid);
      assert.equal(read.ok, true, `${order} readSpan failed: ${read.detail ?? read.reason}`);
      assert.equal(read.header.offloadedMissingAttachments.length, 2);
    }

    // 2. Multi-hop replacement chain (orig -> rep1 -> rep2, offload only on rep2)
    {
      const { session } = makeOffloadSessionHarness();
      const img0 = makeOffloadTestImg('multihop-0');
      const tc = session.append('tool/call', { callId: 'call-hop', name: 'shot', arguments: '{}' }, { surfaceOp: 'append' });
      const orig = session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'call-hop',
            content: [{ type: 'text', text: 'raw' }, { type: 'image', attachment: img0.ref }],
            source: { kind: 'tool-result', callId: 'call-hop' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tc.seq] },
      );
      const rep1 = makePrunerReplacement(session, orig, '[pruned hop 1]');
      const rep2 = makePrunerReplacement(session, rep1, '[pruned hop 2]');
      session.append('image/offload', { targets: [{ seq: rep2.seq, imageIndexes: [0] }] });

      const archive = new CompactionArchive({ root: join(root, 'archive-hop') });
      archive.attachments = {
        async readImage() {
          throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
        },
      };
      const entries = spanEntries(session, [rep2.seq]);
      assert.equal(entries.filter((x) => x.type === 'tool/result').every((x) => JSON.stringify(x.snapshot.offloadedImageIndexes) === '[0]'), true);
      assert.ok(await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-hop', entries }));
      assert.equal((await archive.readSpan(session.id, 'cmp-hop')).ok, true);
    }

    // 3. Negative boundaries: partial offload, callId mismatch, image-list mismatch, multi tool/result predecessors
    {
      // (a) Partial offload on rep1: [0] offloaded, [1] still live -> missing [1] must fail closed
      const { session } = makeOffloadSessionHarness();
      const img0 = makeOffloadTestImg('part-0');
      const img1 = makeOffloadTestImg('part-1');
      const tc = session.append('tool/call', { callId: 'call-part', name: 'shot', arguments: '{}' }, { surfaceOp: 'append' });
      const orig = session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'call-part',
            content: [{ type: 'image', attachment: img0.ref }, { type: 'image', attachment: img1.ref }],
            source: { kind: 'tool-result', callId: 'call-part' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tc.seq] },
      );
      const rep1 = makePrunerReplacement(session, orig);
      session.append('image/offload', { targets: [{ seq: rep1.seq, imageIndexes: [0] }] });
      const entries = spanEntries(session, [rep1.seq]);
      assert.deepEqual(entries.find((e) => e.seq === orig.seq).snapshot.offloadedImageIndexes, [0]);
      const archive = new CompactionArchive({ root: join(root, 'archive-neg-chain') });
      archive.attachments = {
        async readImage() {
          throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
        },
      };
      assert.equal(await archive.writeSpan({ sessionId: session.id, compactionId: 'cmp-part-fail', entries }), null);

      // (b) Mismatched image attachment bytes or callId on replacement must NOT back-propagate
      const imgA = makeOffloadTestImg('mm-a');
      const imgB = makeOffloadTestImg('mm-b');
      const { session: sMm, events: evMm } = makeOffloadSessionHarness();
      const tcM = sMm.append('tool/call', { callId: 'call-mm', name: 'shot', arguments: '{}' }, { surfaceOp: 'append' });
      const origM = sMm.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'call-mm',
            content: [{ type: 'image', attachment: imgA.ref }],
            source: { kind: 'tool-result', callId: 'call-mm' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcM.seq] },
      );
      const repWrong = sMm.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'call-mm',
            content: [{ type: 'image', attachment: imgB.ref }],
            source: { kind: 'tool-result', callId: 'call-mm' },
          },
        },
        { surfaceOp: { op: 'replace', startSeq: origM.seq, endSeq: origM.seq }, sourceEventSeqs: [origM.seq] },
      );
      sMm.append('image/offload', { targets: [{ seq: repWrong.seq, imageIndexes: [0] }] });
      const mmEntries = spanEntries(sMm, [repWrong.seq]);
      assert.equal(mmEntries.find((e) => e.seq === origM.seq).snapshot.offloadedImageIndexes, undefined);

      // Also verify multiple tool/result predecessors block back-propagation
      const { session: sMulti } = makeOffloadSessionHarness();
      const tcMu = sMulti.append('tool/call', { callId: 'call-mu', name: 'shot', arguments: '{}' }, { surfaceOp: 'append' });
      const orig1 = sMulti.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'call-mu',
            content: [{ type: 'image', attachment: imgA.ref }],
            source: { kind: 'tool-result', callId: 'call-mu' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcMu.seq] },
      );
      const orig2 = sMulti.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'call-mu',
            content: [{ type: 'image', attachment: imgA.ref }],
            source: { kind: 'tool-result', callId: 'call-mu' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcMu.seq] },
      );
      const repMulti = sMulti.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'call-mu',
            content: [{ type: 'image', attachment: imgA.ref }],
            source: { kind: 'tool-result', callId: 'call-mu' },
          },
        },
        { surfaceOp: { op: 'replace', startSeq: orig1.seq, endSeq: orig1.seq }, sourceEventSeqs: [orig1.seq, orig2.seq] },
      );
      sMulti.append('image/offload', { targets: [{ seq: repMulti.seq, imageIndexes: [0] }] });
      const multiEntries = spanEntries(sMulti, [repMulti.seq]);
      assert.equal(multiEntries.find((e) => e.seq === orig1.seq).snapshot.offloadedImageIndexes, undefined);
      assert.equal(evMm.length > 0, true);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('local-blob-reuse-corruption-race-and-content-addressed-recovery', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-blob-race-'));
  try {
    const img = makeOffloadTestImg('race');
    const digest = img.ref.attachmentId.slice('sha256:'.length);
    const { session } = makeOffloadSessionHarness();
    const u = session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'image', attachment: img.ref }], source: { kind: 'user' } },
      { surfaceOp: 'append' },
    );
    session.append('image/offload', { targets: [{ seq: u.seq, imageIndexes: [0] }] });
    const entries = spanEntries(session, [u.seq]);

    // (a) Pre-existing valid local .blob is reused even if host readImage throws ATTACHMENT_NOT_FOUND
    const archiveReuse = new CompactionArchive({ root: join(root, 'archive-reuse') });
    const reuseSessionDir = archiveReuse.dirFor(session.id);
    await mkdir(join(reuseSessionDir, 'attachments'), { recursive: true });
    await writeFile(join(reuseSessionDir, 'attachments', `${digest}.blob`), img.bytes);
    archiveReuse.attachments = {
      async readImage() {
        throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
      },
    };
    assert.ok(await archiveReuse.writeSpan({ sessionId: session.id, compactionId: 'cmp-reuse', entries }));
    const rReuse = await archiveReuse.readSpan(session.id, 'cmp-reuse');
    assert.equal(rReuse.ok, true);
    assert.equal(rReuse.header.offloadedMissingAttachments, undefined);
    assert.equal(rReuse.header.attachments.length, 1);

    // (b) Corrupt local .blob + missing host image MUST fail closed (never exempt!)
    const archiveCorrupt = new CompactionArchive({ root: join(root, 'archive-corrupt') });
    const corruptDir = archiveCorrupt.dirFor(session.id);
    await mkdir(join(corruptDir, 'attachments'), { recursive: true });
    await writeFile(join(corruptDir, 'attachments', `${digest}.blob`), Buffer.alloc(img.ref.bytes, 0xaa));
    archiveCorrupt.attachments = {
      async readImage() {
        throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
      },
    };
    assert.equal(await archiveCorrupt.writeSpan({ sessionId: session.id, compactionId: 'cmp-corrupt', entries }), null);

    // (b2) Unreadable local .blob (directory at .blob path -> EISDIR/read fault) + missing host image MUST fail closed
    const archiveUnreadable = new CompactionArchive({ root: join(root, 'archive-unreadable') });
    const unreadableDir = archiveUnreadable.dirFor(session.id);
    await mkdir(join(unreadableDir, 'attachments', `${digest}.blob`), { recursive: true });
    archiveUnreadable.attachments = {
      async readImage() {
        throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
      },
    };
    assert.equal(await archiveUnreadable.writeSpan({ sessionId: session.id, compactionId: 'cmp-eisdir', entries }), null);

    // (c) Dual concurrent writeSpan race: Writer A commits valid .blob while Writer B's readImage hits ATTACHMENT_NOT_FOUND;
    // Writer B re-probes local .blob and promotes it into preserved without marking offloadedMissingAttachments.
    const archiveRace = new CompactionArchive({ root: join(root, 'archive-race') });
    let releaseB = null;
    let bStarted = false;
    const waitB = new Promise((resolve) => { releaseB = resolve; });
    archiveRace.attachments = {
      async readImage() {
        if (!bStarted) {
          bStarted = true;
          await waitB;
          throw Object.assign(new Error('cleaned right after A'), { code: 'ATTACHMENT_NOT_FOUND' });
        }
        return { data: img.bytes };
      },
    };
    const writeB = archiveRace.writeSpan({ sessionId: session.id, compactionId: 'cmp-race-b', entries });
    await new Promise((r) => setTimeout(r, 25));
    const writeA = archiveRace.writeSpan({ sessionId: session.id, compactionId: 'cmp-race-a', entries });
    assert.ok(await writeA);
    releaseB();
    assert.ok(await writeB);
    const readB = await archiveRace.readSpan(session.id, 'cmp-race-b');
    assert.equal(readB.ok, true);
    assert.equal(readB.header.offloadedMissingAttachments, undefined);
    assert.equal(readB.header.attachments.length, 1);

    // (d) Subsequent content-addressed .blob recovery on readAttachmentScoped / inspectAttachmentScoped
    const archiveRec = new CompactionArchive({ root: join(root, 'archive-recover') });
    archiveRec.attachments = {
      async readImage() {
        throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
      },
    };
    assert.ok(await archiveRec.writeSpan({ sessionId: session.id, compactionId: 'cmp-rec', entries }));
    await assert.rejects(
      archiveRec.inspectAttachmentScoped(session.id, 'cmp-rec', img.ref.attachmentId, null),
      /already offloaded and removed from host storage/,
    );
    const blobTarget = join(archiveRec.dirFor(session.id), 'attachments', `${digest}.blob`);
    // Corrupt blob placed later must surface SHA-256 verification error (not "already offloaded")
    await writeFile(blobTarget, Buffer.alloc(img.ref.bytes, 0x11));
    await assert.rejects(
      archiveRec.readAttachmentScoped(session.id, 'cmp-rec', img.ref.attachmentId, 0, 128, null),
      /SHA-256 verification/,
    );
    // Valid blob placed later restores read & inspect cleanly
    await writeFile(blobTarget, img.bytes);
    const recMeta = await archiveRec.inspectAttachmentScoped(session.id, 'cmp-rec', img.ref.attachmentId, null);
    assert.equal(recMeta.verified, true);
    const recPage = await archiveRec.readAttachmentScoped(session.id, 'cmp-rec', img.ref.attachmentId, 0, 128, null);
    assert.equal(Buffer.from(recPage.base64, 'base64').toString('utf8'), img.bytes.toString('utf8'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('body-missing-checksum-tamper-foreignFallback-v2-isolation-and-fork-scope', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-manifest-hardening-'));
  try {
    const ancestorSid = 'sess-ancestor-fork';
    const childSid = 'sess-child-fork';
    const offMissImg = makeOffloadTestImg('m-miss');
    const offSavedImg = makeOffloadTestImg('m-saved');
    const liveImg = makeOffloadTestImg('m-live');
    const { session } = makeOffloadSessionHarness();
    session.id = ancestorSid;

    const u0 = session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [
          { type: 'image', attachment: offMissImg.ref },
          { type: 'image', attachment: offSavedImg.ref },
          { type: 'image', attachment: liveImg.ref },
        ],
        source: { kind: 'user' },
      },
      { surfaceOp: 'append' },
    );
    session.append('image/offload', { targets: [{ seq: u0.seq, imageIndexes: [0, 1] }] });

    const archive = new CompactionArchive({ root: join(root, 'archive') });
    archive.attachments = {
      async readImage(ref) {
        if (ref.attachmentId === offMissImg.ref.attachmentId) {
          throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
        }
        if (ref.attachmentId === offSavedImg.ref.attachmentId) return { data: offSavedImg.bytes };
        return { data: liveImg.bytes };
      },
    };

    // Pre-populated offloadedMissingImageIds from caller must be stripped by writeSpan
    const entries = spanEntries(session, [u0.seq]);
    entries[0].snapshot.offloadedMissingImageIds = [offSavedImg.ref.attachmentId, liveImg.ref.attachmentId];
    const spanFile = await archive.writeSpan({ sessionId: ancestorSid, compactionId: 'cmp-ancestor', entries });
    assert.ok(spanFile);

    const readOk = await archive.readSpan(ancestorSid, 'cmp-ancestor');
    assert.equal(readOk.ok, true);
    assert.deepEqual(readOk.entries[0].snapshot.offloadedMissingImageIds, [offMissImg.ref.attachmentId]);
    assert.deepEqual(readOk.header.offloadedMissingAttachments, [
      { type: 'image', attachmentId: offMissImg.ref.attachmentId, bytes: offMissImg.ref.bytes },
    ]);

    // Fork-ancestor scoped read & inspect + content-addressed recovery
    const forkScope = {
      parentSessionHints: [ancestorSid],
      allowedCompactionIds: ['cmp-ancestor'],
    };
    const scopedMetaSaved = await archive.inspectAttachmentScoped(childSid, 'cmp-ancestor', offSavedImg.ref.attachmentId, forkScope);
    assert.equal(scopedMetaSaved.verified, true);
    await assert.rejects(
      archive.readAttachmentScoped(childSid, 'cmp-ancestor', offMissImg.ref.attachmentId, 0, 128, forkScope),
      /already offloaded and removed from host storage/,
    );
    const missDigest = offMissImg.ref.attachmentId.slice('sha256:'.length);
    await writeFile(join(archive.dirFor(ancestorSid), 'attachments', `${missDigest}.blob`), offMissImg.bytes);
    const scopedRecovered = await archive.readAttachmentScoped(childSid, 'cmp-ancestor', offMissImg.ref.attachmentId, 0, 128, forkScope);
    assert.equal(Buffer.from(scopedRecovered.base64, 'base64').toString('utf8'), offMissImg.bytes.toString('utf8'));
    await unlink(join(archive.dirFor(ancestorSid), 'attachments', `${missDigest}.blob`));

    // Tamper header ONLY to move saved offloaded image (offSavedImg) into offloadedMissingAttachments:
    // MUST fail BOTH full readSpan and verifyAttachments:'stat' because body offloadedMissingImageIds locks missing set!
    const origBuf = await readFile(spanFile);
    const origText = (await zstdDecompress(origBuf)).toString('utf8');
    const nl = origText.indexOf('\n');
    const origHeader = JSON.parse(origText.slice(0, nl));
    const bodyRest = origText.slice(nl);
    const tamperedSavedMove = {
      ...origHeader,
      attachments: [{ type: 'image', attachmentId: liveImg.ref.attachmentId, bytes: liveImg.ref.bytes }],
      offloadedMissingAttachments: [
        { type: 'image', attachmentId: offMissImg.ref.attachmentId, bytes: offMissImg.ref.bytes },
        { type: 'image', attachmentId: offSavedImg.ref.attachmentId, bytes: offSavedImg.ref.bytes },
      ],
    };
    await writeFile(spanFile, await zstdCompress(Buffer.from(`${JSON.stringify(tamperedSavedMove)}${bodyRest}`, 'utf8')));
    for (const mode of [{}, { verifyAttachments: 'stat' }]) {
      const res = await archive.readSpan(ancestorSid, 'cmp-ancestor', mode);
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'attachment');
      assert.equal(res.detail, 'attachment manifest mismatch');
    }

    // foreignFallback branch validation: valid missing passes; overlap/forged/duplicate fails
    const ffFile = await archive.writeSpan({
      sessionId: ancestorSid,
      compactionId: 'cmp-ff',
      entries: spanEntries(session, [u0.seq], { allowForeignFallback: true }),
      allowForeignFallback: true,
    });
    assert.ok(ffFile);
    assert.equal((await archive.readSpan(ancestorSid, 'cmp-ff')).ok, true);
    assert.equal((await archive.readSpan(ancestorSid, 'cmp-ff', { verifyAttachments: 'stat' })).ok, true);

    const ffOrigText = (await zstdDecompress(await readFile(ffFile))).toString('utf8');
    const ffNl = ffOrigText.indexOf('\n');
    const ffOrigHeader = JSON.parse(ffOrigText.slice(0, ffNl));
    const ffBodyRest = ffOrigText.slice(ffNl);
    // Overlap in foreignFallback (attachments also contains offMissImg) -> rejected
    const ffOverlap = {
      ...ffOrigHeader,
      attachments: [
        { type: 'image', attachmentId: offMissImg.ref.attachmentId, bytes: offMissImg.ref.bytes },
        ...ffOrigHeader.attachments,
      ],
    };
    await writeFile(ffFile, await zstdCompress(Buffer.from(`${JSON.stringify(ffOverlap)}${ffBodyRest}`, 'utf8')));
    assert.equal((await archive.readSpan(ancestorSid, 'cmp-ff')).detail, 'attachment manifest mismatch');
    // Forged missing entry in foreignFallback -> rejected
    const ffForged = {
      ...ffOrigHeader,
      attachments: [{ type: 'image', attachmentId: liveImg.ref.attachmentId, bytes: liveImg.ref.bytes }],
      offloadedMissingAttachments: [
        ...ffOrigHeader.offloadedMissingAttachments,
        { type: 'image', attachmentId: offSavedImg.ref.attachmentId, bytes: offSavedImg.ref.bytes },
      ],
    };
    await writeFile(ffFile, await zstdCompress(Buffer.from(`${JSON.stringify(ffForged)}${ffBodyRest}`, 'utf8')));
    assert.equal((await archive.readSpan(ancestorSid, 'cmp-ff', { verifyAttachments: 'stat' })).detail, 'attachment manifest mismatch');

    // V2 span with injected offloadedMissingAttachments must be ignored by _resolveOwnedAttachment
    const v2Entries = spanEntries(session, [u0.seq]);
    const v2Body = v2Entries.map((e) => JSON.stringify(e)).join('\n');
    let hash = 0x811c9dc5;
    for (let i = 0; i < v2Body.length; i += 1) {
      hash ^= v2Body.charCodeAt(i) & 0xff;
      hash = Math.imul(hash, 0x01000193) >>> 0;
      hash ^= (v2Body.charCodeAt(i) >>> 8) & 0xff;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    const v2Checksum = hash.toString(16).padStart(8, '0');
    const v2Header = JSON.stringify({
      kind: 'compaction-weave/span',
      version: 2,
      compactionId: 'cmp-v2-injected',
      sessionId: ancestorSid,
      entries: v2Entries.length,
      bytes: Buffer.byteLength(v2Body, 'utf8'),
      checksum: v2Checksum,
      offloadedMissingAttachments: [
        { type: 'image', attachmentId: offMissImg.ref.attachmentId, bytes: offMissImg.ref.bytes },
      ],
    });
    await writeFile(
      join(archive.dirFor(ancestorSid), 'cmp-v2-injected.jsonl.zstd'),
      await zstdCompress(Buffer.from(`${v2Header}\n${v2Body}\n`, 'utf8')),
    );
    await assert.rejects(
      archive.readAttachmentScoped(ancestorSid, 'cmp-v2-injected', offMissImg.ref.attachmentId, 0, 128, null),
      (err) => err?.code === 'ARCHIVED_BLOB_MISSING' && /archived attachment blob missing/.test(err.message),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('stage1-planners-and-commit-preserve-offloaded-images-and-toctou', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-stage1-offload-'));
  try {
    const measureSession = (session) => {
      const nodes = session.surface.nodes.map((seq) => {
        const m = session.deriveEventMessage(session.eventAt(seq));
        return { seq, tokens: approxTokens(blocksToText(m?.content)) };
      });
      return { nodes, totalTokens: nodes.reduce((a, b) => a + b.tokens, 0) };
    };

    // (1) Single offloaded+deleted screenshot: planObservationMask -> commitObservationMask -> engine.compactNow
    {
      const { session } = makeOffloadSessionHarness();
      const deletedShot = makeOffloadTestImg('om-single-del');
      session.append('turn/start', { turn: 1 });
      session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'text', text: `Take shot. ${'u1 '.repeat(600)}` }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      session.append(
        'assistant/message',
        { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-om-1', name: 'bash', arguments: '{"command":"run"}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const tc1 = session.append('tool/call', { callId: 'c-om-1', name: 'bash', arguments: '{"command":"run"}' });
      const tr1 = session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'c-om-1',
            content: [
              { type: 'text', text: `Long output ${'L'.repeat(2500)}` },
              { type: 'image', attachment: deletedShot.ref },
            ],
            source: { kind: 'tool-result', callId: 'c-om-1' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tc1.seq] },
      );
      session.append(
        'assistant/message',
        { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done turn 1.' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      session.append('turn/end', { turn: 1, reason: 'completed' });
      session.append('turn/start', { turn: 2 });
      session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'text', text: `Recent turn 2. ${'t2 '.repeat(250)}` }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      session.append(
        'assistant/message',
        { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `Tail kept. ${'a2 '.repeat(250)}` }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      session.append('turn/end', { turn: 2, reason: 'completed' });
      session.append('turn/start', { turn: 3 });
      session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'text', text: `Recent turn 3. ${'t3 '.repeat(250)}` }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      session.append(
        'assistant/message',
        { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Final tail kept.' }] }, stream: [] },
        { surfaceOp: 'append' },
      );

      session.append('image/offload', { targets: [{ seq: tr1.seq, imageIndexes: [0] }] });

      const archive = new CompactionArchive({ root: join(root, 'arch-om-1') });
      archive.attachments = {
        async readImage() {
          throw Object.assign(new Error('deleted by clean()'), { code: 'ATTACHMENT_NOT_FOUND' });
        },
      };

      const maskPlan = planObservationMask(session, measureSession(session), 10, {
        compactionId: 'cmp-om-single',
        onlySeqs: new Set([tr1.seq]),
        thresholdChars: 500,
        headChars: 100,
        tailChars: 100,
      });
      assert.ok(maskPlan && maskPlan.targets.length === 1);
      assert.equal(maskPlan.targets[0].nextContent[1].offloaded, true);

      const maskRes = await commitObservationMask({ session, plan: maskPlan, archive });
      assert.ok(maskRes);
      const repSeq = session.surface.nodes.find((s) => session.eventAt(s)?.type === 'tool/result');
      assert.ok(repSeq > tr1.seq);
      const repEv = session.eventAt(repSeq);
      assert.equal(repEv.data.message.content[1].offloaded, true, 'replacement tool/result must preserve offloaded:true');

      // Subsequent full engine compaction must cover the replaced tool/result node repSeq and its source tr1.seq
      session.append('turn/end', { turn: 3, reason: 'completed' });
      const engine = new WeaveCompactionEngine(
        {
          logger: { info() {}, warn() {}, error() {} },
          tokenMeter: { measure: () => measureSession(session) },
          llm: {
            resolveModelInfo: async () => ({ contextWindow: 200000, defaultMaxTokens: 8192 }),
            async *stream() {
              yield { type: 'text-delta', index: 0, text: makeOffloadValidV2Summary('Turn 1 masked and compacted.') };
              yield { type: 'finish', kind: 'stop', usage: { inputTokens: 80, outputTokens: 50 } };
            },
          },
          sessions: { flush: async () => {} },
          on() {},
          provide() {},
        },
        resolveConfig({
          archiveDir: join(root, 'arch-om-1'),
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
        }).config,
      );
      engine.archive.attachments = archive.attachments;
      const cmpRes = await engine.compactNow(
        { session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) },
        new AbortController().signal,
        'cmd-after-om',
      );
      assert.ok(cmpRes?.compactionId);
      const spanCheck = await engine.archive.readSpan(session.id, cmpRes.compactionId);
      assert.equal(spanCheck.ok, true, spanCheck.detail ?? spanCheck.reason);
      assert.equal(spanCheck.entries.some((e) => e.seq === repSeq), true, 'archived span must include replacement node repSeq');
      assert.equal(spanCheck.entries.some((e) => e.seq === tr1.seq), true, 'archived span must include original source tr1.seq');
      assert.deepEqual(spanCheck.header.attachments, []);
      assert.deepEqual(spanCheck.header.offloadedMissingAttachments, [
        { type: 'image', attachmentId: deletedShot.ref.attachmentId, bytes: deletedShot.ref.bytes },
      ]);
    }

    // (2) Dual images (slot 0 offloaded+deleted, slot 1 live+readable): slot 0 keeps offloaded:true, slot 1 stays live,
    // then offloading slot 1 on the replacement node works cleanly
    {
      const { session } = makeOffloadSessionHarness();
      const img0 = makeOffloadTestImg('dual-0');
      const img1 = makeOffloadTestImg('dual-1');
      session.append('turn/start', { turn: 1 });
      session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Inspect two images.' }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      session.append(
        'assistant/message',
        { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-dual', name: 'bash', arguments: '{}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const tc = session.append('tool/call', { callId: 'c-dual', name: 'bash', arguments: '{}' });
      const tr = session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'c-dual',
            content: [
              { type: 'text', text: `Dual output ${'D'.repeat(2500)}` },
              { type: 'image', attachment: img0.ref },
              { type: 'image', attachment: img1.ref },
            ],
            source: { kind: 'tool-result', callId: 'c-dual' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tc.seq] },
      );
      session.append(
        'assistant/message',
        { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewed dual images.' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      session.append('turn/end', { turn: 1, reason: 'completed' });
      session.append('turn/start', { turn: 2 });
      session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Tail.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      session.append(
        'assistant/message',
        { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Tail done.' }] }, stream: [] },
        { surfaceOp: 'append' },
      );

      session.append('image/offload', { targets: [{ seq: tr.seq, imageIndexes: [0] }] });

      const archive = new CompactionArchive({ root: join(root, 'arch-dual') });
      archive.attachments = {
        async readImage(ref) {
          if (ref.attachmentId === img0.ref.attachmentId) {
            throw Object.assign(new Error('deleted'), { code: 'ATTACHMENT_NOT_FOUND' });
          }
          return { data: img1.bytes };
        },
      };
      const plan = planObservationMask(session, measureSession(session), 10, {
        compactionId: 'cmp-dual',
        thresholdChars: 500,
        headChars: 100,
        tailChars: 100,
      });
      assert.ok(plan && plan.targets.length === 1);
      await commitObservationMask({ session, plan, archive });

      const repSeq = session.surface.nodes.find((s) => session.eventAt(s)?.type === 'tool/result');
      const repBlocks = session.eventAt(repSeq).data.message.content;
      assert.equal(repBlocks[1].offloaded, true);
      assert.equal(repBlocks[2].offloaded, undefined);

      // Now offload slot 1 on the replacement node (img0 already offloaded:true, img1 live)
      session.append('image/offload', { targets: [{ seq: repSeq, imageIndexes: [1] }] });
      const derivedAfter = session.deriveEventMessage(session.eventAt(repSeq));
      assert.equal(derivedAfter.content[1].offloaded, true);
      assert.equal(derivedAfter.content[2].offloaded, true);
      const entriesAfter = spanEntries(session, [repSeq]);
      assert.deepEqual(entriesAfter.find((e) => e.seq === tr.seq).snapshot.offloadedImageIndexes, [0, 1]);
    }

    // (3) planMicrocompact Pass A + Pass A.2 + Pass B + planPersistedOutput preserve offloaded:true
    {
      const { session } = makeOffloadSessionHarness();
      const imgA = makeOffloadTestImg('mc-passA');
      const imgA2 = makeOffloadTestImg('mc-passA2');
      const imgB = makeOffloadTestImg('mc-passB');
      const imgTail = makeOffloadTestImg('po-tail');
      session.append('turn/start', { turn: 1 });
      session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Run checks.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });

      // Pass A older read_file(a.txt)
      session.append(
        'assistant/message',
        { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'mc-a', name: 'read_file', arguments: '{"path":"a.txt"}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const tcA = session.append('tool/call', { callId: 'mc-a', name: 'read_file', arguments: '{"path":"a.txt"}' });
      const trA = session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'mc-a',
            content: [{ type: 'text', text: `file a ${'X'.repeat(2500)}` }, { type: 'image', attachment: imgA.ref }],
            source: { kind: 'tool-result', callId: 'mc-a' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcA.seq] },
      );
      // Pass A.2 older rg query
      session.append(
        'assistant/message',
        { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'mc-a2', name: 'rg', arguments: '{"pattern":"needle"}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const tcA2 = session.append('tool/call', { callId: 'mc-a2', name: 'rg', arguments: '{"pattern":"needle"}' });
      const trA2 = session.append(
        'tool/result',
        {
          turn: 1,
          step: 2,
          message: {
            role: 'toolResult',
            toolCallId: 'mc-a2',
            content: [{ type: 'text', text: `rg 1 ${'Y'.repeat(2500)}` }, { type: 'image', attachment: imgA2.ref }],
            source: { kind: 'tool-result', callId: 'mc-a2' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcA2.seq] },
      );
      // Pass B oversized bash output
      session.append(
        'assistant/message',
        { turn: 1, step: 3, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'mc-b', name: 'bash', arguments: '{"command":"make"}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const tcB = session.append('tool/call', { callId: 'mc-b', name: 'bash', arguments: '{"command":"make"}' });
      const trB = session.append(
        'tool/result',
        {
          turn: 1,
          step: 3,
          message: {
            role: 'toolResult',
            toolCallId: 'mc-b',
            content: [{ type: 'text', text: `build ${'Z'.repeat(3000)}` }, { type: 'image', attachment: imgB.ref }],
            source: { kind: 'tool-result', callId: 'mc-b' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcB.seq] },
      );
      // Newer duplicates in hot tail (> 500 chars so repeatedReadMinChars: 500 triggers Pass A & Pass A.2)
      session.append(
        'assistant/message',
        { turn: 1, step: 4, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'mc-a-dup', name: 'read_file', arguments: '{"path":"a.txt"}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const tcADup = session.append('tool/call', { callId: 'mc-a-dup', name: 'read_file', arguments: '{"path":"a.txt"}' });
      session.append(
        'tool/result',
        {
          turn: 1,
          step: 4,
          message: {
            role: 'toolResult',
            toolCallId: 'mc-a-dup',
            content: [{ type: 'text', text: `file a latest ${'F'.repeat(600)}` }],
            source: { kind: 'tool-result', callId: 'mc-a-dup' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcADup.seq] },
      );
      session.append(
        'assistant/message',
        { turn: 1, step: 5, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'mc-a2-dup', name: 'rg', arguments: '{"pattern":"needle"}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const tcA2Dup = session.append('tool/call', { callId: 'mc-a2-dup', name: 'rg', arguments: '{"pattern":"needle"}' });
      session.append(
        'tool/result',
        {
          turn: 1,
          step: 5,
          message: {
            role: 'toolResult',
            toolCallId: 'mc-a2-dup',
            content: [{ type: 'text', text: `rg latest ${'R'.repeat(600)}` }],
            source: { kind: 'tool-result', callId: 'mc-a2-dup' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcA2Dup.seq] },
      );

      // New open turn tail for planPersistedOutput
      session.append('turn/end', { turn: 1, reason: 'completed' });
      session.append('turn/start', { turn: 2 });
      const tcPo = session.append('tool/call', { callId: 'po-1', name: 'bash', arguments: '{"command":"cat big"}' });
      const trPo = session.append(
        'tool/result',
        {
          turn: 2,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'po-1',
            content: [{ type: 'text', text: `tail ${'T'.repeat(3000)}` }, { type: 'image', attachment: imgTail.ref }],
            source: { kind: 'tool-result', callId: 'po-1' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcPo.seq] },
      );

      session.append('image/offload', {
        targets: [
          { seq: trA.seq, imageIndexes: [0] },
          { seq: trA2.seq, imageIndexes: [0] },
          { seq: trB.seq, imageIndexes: [0] },
          { seq: trPo.seq, imageIndexes: [0] },
        ],
      });

      const archive = new CompactionArchive({ root: join(root, 'arch-mc-po') });
      archive.attachments = {
        async readImage() {
          throw Object.assign(new Error('deleted'), { code: 'ATTACHMENT_NOT_FOUND' });
        },
      };

      const mcPlan = planMicrocompact(session, measureSession(session), {
        compactionId: 'cmp-mc-offload',
        keepRecentTools: 3,
        thresholdChars: 500,
        repeatedReadMinChars: 500,
        headChars: 100,
        tailChars: 100,
      });
      assert.ok(mcPlan && mcPlan.targets.length === 3, `expected 3 microcompact targets, got ${mcPlan?.targets?.length}`);
      assert.equal(mcPlan.repeatedReadCount, 2, 'Pass A and Pass A.2 must both hit');
      assert.equal(mcPlan.maskedToolCount, 1, 'Pass B must mask remaining oversized output');
      for (const t of mcPlan.targets) {
        const imgs = t.nextContent.filter((b) => b.type === 'image');
        assert.equal(imgs.length, 1);
        assert.equal(imgs[0].offloaded, true);
      }
      await commitObservationMask({ session, plan: mcPlan, archive });
      for (const origSeq of [trA.seq, trA2.seq, trB.seq]) {
        const repSeq = session.surface.nodes.find((s) => session.eventAt(s)?.sourceEventSeqs?.includes(origSeq));
        assert.ok(repSeq, `replacement for seq ${origSeq} missing`);
        const imgs = session.eventAt(repSeq).data.message.content.filter((b) => b.type === 'image');
        assert.equal(imgs[0].offloaded, true, `microcompact replacement for ${origSeq} must retain offloaded:true`);
      }

      const poPlan = planPersistedOutput(session, {
        compactionId: 'cmp-po-offload',
        thresholdChars: 500,
        explicitThreshold: true,
        headChars: 100,
        tailChars: 100,
      });
      assert.ok(poPlan && poPlan.targets.length === 1);
      assert.equal(poPlan.targets[0].nextContent[1].offloaded, true);
      await commitObservationMask({ session, plan: poPlan, archive });
      const poRepSeq = session.surface.nodes.find((s) => session.eventAt(s)?.sourceEventSeqs?.includes(trPo.seq));
      assert.equal(session.eventAt(poRepSeq).data.message.content[1].offloaded, true);
    }

    // (4) Async TOCTOU + frozen block protection + mismatched image-budget fallback count guard
    {
      const { session } = makeOffloadSessionHarness();
      const imgToctou = makeOffloadTestImg('toctou');
      session.append('turn/start', { turn: 1 });
      session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Run.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      session.append(
        'assistant/message',
        { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-toctou', name: 'bash', arguments: '{}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const tc = session.append('tool/call', { callId: 'c-toctou', name: 'bash', arguments: '{}' });
      const tr = session.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'c-toctou',
            content: [
              Object.freeze({ type: 'text', text: `Output ${'Q'.repeat(2500)}` }),
              Object.freeze({ type: 'image', attachment: Object.freeze({ ...imgToctou.ref }) }),
            ],
            source: { kind: 'tool-result', callId: 'c-toctou' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tc.seq] },
      );
      session.append(
        'assistant/message',
        { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      session.append('turn/end', { turn: 1, reason: 'completed' });
      session.append('turn/start', { turn: 2 });
      session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Tail.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      session.append(
        'assistant/message',
        { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Tail done.' }] }, stream: [] },
        { surfaceOp: 'append' },
      );

      // Plan BEFORE image/offload arrives
      const plan = planObservationMask(session, measureSession(session), 10, {
        compactionId: 'cmp-toctou',
        onlySeqs: new Set([tr.seq]),
        thresholdChars: 500,
        headChars: 100,
        tailChars: 100,
      });
      assert.ok(plan && plan.targets.length === 1);
      assert.equal(plan.targets[0].nextContent[1].offloaded, undefined);
      // Freeze planned nextContent image block to guarantee commitObservationMask clones rather than mutates in place
      Object.freeze(plan.targets[0].nextContent[1]);

      // image/offload lands AFTER planObservationMask and BEFORE commitObservationMask!
      session.append('image/offload', { targets: [{ seq: tr.seq, imageIndexes: [0] }] });

      const archive = new CompactionArchive({ root: join(root, 'arch-toctou') });
      archive.attachments = {
        async readImage() {
          return { data: imgToctou.bytes };
        },
      };
      await commitObservationMask({ session, plan, archive });
      const repSeq = session.surface.nodes.find((s) => session.eventAt(s)?.sourceEventSeqs?.includes(tr.seq));
      assert.equal(session.eventAt(repSeq).data.message.content[1].offloaded, true, 'TOCTOU offload must merge into committed replacement');

      // Also verify image-budget fallback (missing image projection): only replaces un-offloaded slot 1, preserves offloaded slot 0
      const imgFb0 = makeOffloadTestImg('fb-0');
      const imgFb1 = makeOffloadTestImg('fb-1');
      const { session: sFb } = makeOffloadSessionHarness();
      sFb.append('turn/start', { turn: 1 });
      const tcFb = sFb.append('tool/call', { callId: 'c-fb', name: 'bash', arguments: '{}' });
      const trFb = sFb.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'c-fb',
            content: [{ type: 'image', attachment: imgFb0.ref }, { type: 'image', attachment: imgFb1.ref }],
            source: { kind: 'tool-result', callId: 'c-fb' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcFb.seq] },
      );
      sFb.append('image/offload', { targets: [{ seq: trFb.seq, imageIndexes: [0] }] });
      const archFb = new CompactionArchive({ root: join(root, 'arch-fb') });
      archFb.attachments = {
        async readImage(ref) {
          if (ref.attachmentId === imgFb0.ref.attachmentId) {
            throw Object.assign(new Error('not found'), { code: 'ATTACHMENT_NOT_FOUND' });
          }
          return { data: imgFb1.bytes };
        },
      };
      // Test specifically via no-native-projection path:
      const origAppendFb = sFb.append.bind(sFb);
      sFb.append = (type, data, meta) => {
        if (type === 'image/offload') throw new Error('missing imageOffloadProjection');
        return origAppendFb(type, data, meta);
      };
      const fbRes = await commitVisibleImageOffload({
        session: sFb,
        plan: { targets: [{ seq: trFb.seq, imageIndexes: [0, 1] }], stats: { visibleImageCount: 2 } },
        policy: { offloadImages: true, archiveEnabled: true },
        archive: archFb,
      });
      assert.ok(fbRes);
      const fbRepSeq = sFb.surface.nodes.find((s) => sFb.eventAt(s)?.sourceEventSeqs?.includes(trFb.seq));
      const fbContent = sFb.eventAt(fbRepSeq).data.message.content;
      assert.equal(fbContent[0].type, 'image');
      assert.equal(fbContent[0].offloaded, true, 'already offloaded slot 0 must stay offloaded:true and not be text-replaced');
      assert.equal(fbContent[1].type, 'text', 'only live slot 1 should be replaced in fallback');

      // Mismatch-count guard in commitObservationMask: nextContent has fewer images than origMessage -> must NOT mislabel slot 1
      const { session: sMis } = makeOffloadSessionHarness();
      sMis.append('turn/start', { turn: 1 });
      const tcMis = sMis.append('tool/call', { callId: 'c-mis', name: 'bash', arguments: '{}' });
      const trMis = sMis.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'c-mis',
            content: [{ type: 'image', attachment: imgFb0.ref }, { type: 'image', attachment: imgFb1.ref }],
            source: { kind: 'tool-result', callId: 'c-mis' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcMis.seq] },
      );
      sMis.append('image/offload', { targets: [{ seq: trMis.seq, imageIndexes: [0] }] });
      await commitObservationMask({
        session: sMis,
        plan: {
          compactionId: 'cmp-mis',
          targets: [{ seq: trMis.seq, nextContent: [{ type: 'text', text: '[img0 stripped]' }, { type: 'image', attachment: imgFb1.ref }], savedTokens: 256 }],
        },
        archive: archFb,
      });
      const misRepSeq = sMis.surface.nodes.find((s) => sMis.eventAt(s)?.sourceEventSeqs?.includes(trMis.seq));
      assert.equal(sMis.eventAt(misRepSeq).data.message.content[1].offloaded, undefined, 'mismatched image count must never mislabel surviving live image');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('issue-84-missing-file-attachments-timing-safety-recovery-and-notices', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-missing-files-'));
  try {
    const fileA = Buffer.from('missing host file A bytes');
    const fileADigest = createHash('sha256').update(fileA).digest('hex');
    const fileARef = {
      attachmentId: `sha256:${fileADigest}`,
      mediaType: 'application/pdf',
      bytes: fileA.length,
      name: 'C:\\Users\\alice\\Desktop\\secret\r\n<report>_very_long_' + 'x'.repeat(90) + '.pdf',
    };
    const fileB = Buffer.from('present host file B bytes');
    const fileBDigest = createHash('sha256').update(fileB).digest('hex');
    const fileBRef = {
      attachmentId: `sha256:${fileBDigest}`,
      mediaType: 'text/plain',
      bytes: fileB.length,
      name: 'notes.txt',
    };
    const emptyDigest = createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    const emptyRef = {
      attachmentId: `sha256:${emptyDigest}`,
      mediaType: 'text/plain',
      bytes: 0,
      name: 'empty.txt',
    };
    const liveImg = Buffer.from('live-image-bytes');
    const liveImgDigest = createHash('sha256').update(liveImg).digest('hex');
    const liveImgRef = {
      attachmentId: `sha256:${liveImgDigest}`,
      mediaType: 'image/png',
      width: 64,
      height: 64,
      bytes: liveImg.length,
      name: 'live.png',
    };

    const makeFileEntry = (seq, ref) => ({
      seq,
      type: 'user/message',
      role: 'user',
      text: `upload ${ref.name ?? ref.attachmentId}`,
      blocks: [{ type: 'text', text: `upload ${ref.name ?? ref.attachmentId}` }, { type: 'file', attachment: ref }],
    });

    // 1. Async generator readFileStream timing + 0-byte empty file + path sanitization
    {
      const dir1 = join(root, 'preserve-async');
      const missingFiles = [];
      const missingFileDetails = [];
      let emptyCalls = 0;
      const provider = {
        async *readFileStream(ref) {
          if (ref.attachmentId === fileARef.attachmentId) {
            throw Object.assign(new Error('not found in storage'), { code: 'ATTACHMENT_NOT_FOUND' });
          }
          if (ref.attachmentId === emptyRef.attachmentId) {
            emptyCalls += 1;
            if (emptyCalls === 1) return; // immediate done generator
            yield Buffer.alloc(0);
            return;
          }
          yield fileB;
        },
      };
      const preserved = await preserveAttachments(
        dir1,
        [makeFileEntry(1, fileARef), makeFileEntry(2, fileBRef), makeFileEntry(3, emptyRef)],
        provider,
        undefined,
        { allowMissingFiles: true, missingFiles, missingFileDetails },
      );
      assert.equal(preserved.length, 2, 'fileB and 0-byte file preserved');
      assert.deepEqual(missingFiles, [{ type: 'file', attachmentId: fileARef.attachmentId, bytes: fileA.length }]);
      assert.equal(missingFileDetails.length, 1);
      assert.ok(!missingFileDetails[0].name.includes('Users'), 'host prefix stripped from name');
      assert.ok(!missingFileDetails[0].name.includes('<') && !missingFileDetails[0].name.includes('>'));
      assert.ok(missingFileDetails[0].name.length <= 80, 'name capped at <= 80 chars');
      const emptyVerify = await verifyAttachment(dir1, emptyRef);
      assert.equal(emptyVerify.bytes, 0);
      assert.equal(collectEntryFileIds(makeFileEntry(1, fileARef)).has(fileARef.attachmentId), true);
    }

    // 2. ENOENT async generator also exempted; EACCES / EIO / SHA mismatch / AbortError / TimeoutError / !provider / local corrupt .blob / live image NOT exempted
    {
      const dir2 = join(root, 'strict-boundaries');
      const missingEnoent = [];
      await preserveAttachments(
        dir2,
        [makeFileEntry(1, fileARef)],
        {
          async *readFileStream() {
            throw Object.assign(new Error('enoent'), { code: 'ENOENT' });
          },
        },
        undefined,
        { allowMissingFiles: true, missingFiles: missingEnoent },
      );
      assert.equal(missingEnoent.length, 1);

      // !provider must fail
      await assert.rejects(
        () => preserveAttachments(dir2, [makeFileEntry(1, fileARef)], null, undefined, { allowMissingFiles: true, missingFiles: [] }),
        /attachments service is unavailable/,
      );

      // EACCES / EIO from readFileStream must NOT exempt
      for (const err of [
        Object.assign(new Error('eacces'), { code: 'EACCES' }),
        Object.assign(new Error('eio'), { code: 'EIO' }),
        Object.assign(new Error('aborted'), { name: 'AbortError' }),
        Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
      ]) {
        await assert.rejects(
          () =>
            preserveAttachments(
              dir2,
              [makeFileEntry(1, fileARef)],
              {
                async *readFileStream() {
                  throw err;
                },
              },
              undefined,
              { allowMissingFiles: true, missingFiles: [] },
            ),
        );
      }

      // SHA mismatch must fail
      await assert.rejects(
        () =>
          preserveAttachments(
            dir2,
            [makeFileEntry(1, fileBRef)],
            {
              async *readFileStream() {
                yield Buffer.from('corrupt-different-bytes!');
              },
            },
            undefined,
            { allowMissingFiles: true, missingFiles: [] },
          ),
        /SHA-256 mismatch|declared size/,
      );

      // Live un-offloaded image missing must NEVER exempt
      await assert.rejects(
        () =>
          preserveAttachments(
            dir2,
            [{ seq: 1, type: 'user/message', role: 'user', text: 'img', blocks: [{ type: 'image', attachment: liveImgRef }] }],
            {
              async readImage() {
                throw Object.assign(new Error('gone'), { code: 'ATTACHMENT_NOT_FOUND' });
              },
            },
            undefined,
            { allowMissingFiles: true, missingFiles: [] },
          ),
      );

      // Same attachmentId appearing as BOTH live image and file must still throw for image:<id>
      const dualImgRef = { ...fileARef, width: 10, height: 10 };
      await assert.rejects(
        () =>
          preserveAttachments(
            dir2,
            [
              makeFileEntry(1, fileARef),
              { seq: 2, type: 'user/message', role: 'user', text: 'dual', blocks: [{ type: 'image', attachment: dualImgRef }] },
            ],
            {
              async *readFileStream() {
                throw Object.assign(new Error('gone'), { code: 'ATTACHMENT_NOT_FOUND' });
              },
              async readImage() {
                throw Object.assign(new Error('gone'), { code: 'ATTACHMENT_NOT_FOUND' });
              },
            },
            undefined,
            { allowMissingFiles: true, missingFiles: [] },
          ),
      );

      // Existing corrupt local .blob must NOT be exempted even if provider returns ENOENT
      const dirCorrupt = join(root, 'corrupt-blob');
      await mkdir(join(dirCorrupt, 'attachments'), { recursive: true });
      await writeFile(join(dirCorrupt, 'attachments', `${fileADigest}.blob`), Buffer.from('tampered-bytes'));
      await assert.rejects(
        () =>
          preserveAttachments(
            dirCorrupt,
            [makeFileEntry(1, fileARef)],
            {
              async *readFileStream() {
                throw Object.assign(new Error('gone'), { code: 'ENOENT' });
              },
            },
            undefined,
            { allowMissingFiles: true, missingFiles: [] },
          ),
        /failed full size\/SHA-256 verification/,
      );

      // Concurrent writer drops valid .blob during readFileStream -> re-check recovers into preserved
      const dirRace = join(root, 'concurrent-blob');
      const raceMissing = [];
      const racePreserved = await preserveAttachments(
        dirRace,
        [makeFileEntry(1, fileARef)],
        {
          async *readFileStream() {
            await writeFile(join(dirRace, 'attachments', `${fileADigest}.blob`), fileA);
            throw Object.assign(new Error('enoent'), { code: 'ENOENT' });
          },
        },
        undefined,
        { allowMissingFiles: true, missingFiles: raceMissing },
      );
      assert.equal(racePreserved.length, 1);
      assert.equal(raceMissing.length, 0);
    }

    // 3. CompactionArchive V3 integrity, tamper detection, byte-identity when 0 missing, and auto-recovery
    {
      const archDir = join(root, 'arch-tamper');
      const archive = new CompactionArchive({ root: archDir });
      let failFileA = true;
      archive.attachments = {
        async *readFileStream(ref) {
          if (ref.attachmentId === fileARef.attachmentId && failFileA) {
            throw Object.assign(new Error('gone'), { code: 'ATTACHMENT_NOT_FOUND' });
          }
          if (ref.attachmentId === fileARef.attachmentId) {
            yield fileA;
            return;
          }
          yield fileB;
        },
      };

      // Byte-identical V3 when 0 missing files (should NOT include missingFileAttachments / missingFileAttachmentIds)
      const normalPath = await archive.writeSpan({
        sessionId: 's-v3',
        compactionId: 'cmp-normal',
        entries: [makeFileEntry(1, fileBRef)],
      });
      const normalRaw = (await zstdDecompress(await readFile(normalPath))).toString('utf8');
      const normalHeader = JSON.parse(normalRaw.split('\n')[0]);
      assert.equal(Object.hasOwn(normalHeader, 'missingFileAttachments'), false);
      assert.equal(archive.consumeLastWriteMissingFiles('s-v3', 'cmp-normal').length, 0);

      // Missing file writeSpan succeeds, records missingFileAttachments + body missingFileAttachmentIds
      const missPath = await archive.writeSpan({
        sessionId: 's-v3',
        compactionId: 'cmp-miss',
        entries: [
          {
            ...makeFileEntry(1, fileARef),
            snapshot: { missingFileAttachmentIds: ['sha256:' + 'f'.repeat(64)] }, // caller-spoofed must be stripped
          },
          makeFileEntry(2, fileARef),
          makeFileEntry(3, fileBRef),
        ],
      });
      assert.ok(missPath);
      const consumed = archive.consumeLastWriteMissingFiles('s-v3', 'cmp-miss');
      assert.equal(consumed.length, 1);
      assert.equal(archive.consumeLastWriteMissingFiles('s-v3', 'cmp-miss').length, 0, 'consumed once');
      const readOk = await archive.readSpan('s-v3', 'cmp-miss');
      assert.equal(readOk.ok, true);
      assert.deepEqual(readOk.entries[0].snapshot.missingFileAttachmentIds, [fileARef.attachmentId]);
      assert.deepEqual(readOk.entries[1].snapshot.missingFileAttachmentIds, [fileARef.attachmentId]);
      assert.equal(readOk.entries[2].snapshot?.missingFileAttachmentIds, undefined);

      // readAttachmentScoped / inspectAttachmentScoped explain unavailability until valid blob is restored
      await assert.rejects(
        () => archive.readAttachmentScoped('s-v3', 'cmp-miss', fileARef.attachmentId, 0, 100),
        /archived file attachment was already removed from host storage before compaction and is unavailable/,
      );
      await assert.rejects(
        () => archive.inspectAttachmentScoped('s-v3', 'cmp-miss', fileARef.attachmentId),
        /archived file attachment was already removed from host storage before compaction and is unavailable/,
      );
      await writeFile(join(archive.dirFor('s-v3'), 'attachments', `${fileADigest}.blob`), fileA);
      const recoveredPage = await archive.readAttachmentScoped('s-v3', 'cmp-miss', fileARef.attachmentId, 0, 100);
      assert.equal(Buffer.from(recoveredPage.base64, 'base64').toString('utf8'), fileA.toString('utf8'));
      const recoveredMeta = await archive.inspectAttachmentScoped('s-v3', 'cmp-miss', fileARef.attachmentId);
      assert.equal(recoveredMeta.verified, true);

      // Tamper matrix using exact FNV-1a checksum matching lib/history.js
      const fnv1aChecksum = (text) => {
        let hash = 0x811c9dc5;
        for (let i = 0; i < text.length; i += 1) {
          hash ^= text.charCodeAt(i) & 0xff;
          hash = Math.imul(hash, 0x01000193) >>> 0;
          hash ^= (text.charCodeAt(i) >>> 8) & 0xff;
          hash = Math.imul(hash, 0x01000193) >>> 0;
        }
        return hash.toString(16).padStart(8, '0');
      };
      const rawText = (await zstdDecompress(await readFile(missPath))).toString('utf8').trimEnd();
      const [hdrStr, ...bodyLines] = rawText.split('\n');
      const origHdr = JSON.parse(hdrStr);
      const origBodyEntries = bodyLines.map((l) => JSON.parse(l));
      const writeTampered = async (name, hdrPatch, nextEntries = origBodyEntries) => {
        const bodyStr = nextEntries.map((e) => JSON.stringify(e)).join('\n');
        const nextHdr = {
          ...origHdr,
          ...hdrPatch,
          bytes: Buffer.byteLength(bodyStr, 'utf8'),
          checksum: fnv1aChecksum(bodyStr),
          entries: nextEntries.length,
        };
        const cid = `cmp-${name}`;
        nextHdr.compactionId = cid;
        const out = join(archive.dirFor('s-v3'), `${cid}.jsonl.zstd`);
        await writeFile(out, await zstdCompress(Buffer.from(`${JSON.stringify(nextHdr)}\n${bodyStr}\n`, 'utf8')));
        return archive.readSpan('s-v3', cid);
      };

      // Control: untampered FNV-1a clone reads ok: true
      const controlRes = await writeTampered('tamper-control', {});
      assert.equal(controlRes.ok, true, 'FNV-1a untampered control must pass');

      // T1: forged empty missingFileAttachments: [] on normal span
      const normalLines = normalRaw.trimEnd().split('\n');
      const normalHdr = JSON.parse(normalLines[0]);
      const normalBody = normalLines.slice(1).join('\n');
      await writeFile(
        join(archive.dirFor('s-v3'), 'cmp-tamper-empty.jsonl.zstd'),
        await zstdCompress(Buffer.from(`${JSON.stringify({ ...normalHdr, compactionId: 'cmp-tamper-empty', missingFileAttachments: [] })}\n${normalBody}\n`, 'utf8')),
      );
      const emptyHdrRes = await archive.readSpan('s-v3', 'cmp-tamper-empty');
      assert.equal(emptyHdrRes.ok, false);
      assert.equal(emptyHdrRes.reason, 'attachment');
      assert.equal(emptyHdrRes.detail, 'attachment manifest mismatch');

      // T1b: body empty array missingFileAttachmentIds: [] rejected as attachment manifest mismatch
      const bodyEmptyEntries = origBodyEntries.map((e, idx) => (idx === 0 ? { ...e, snapshot: { missingFileAttachmentIds: [] } } : e));
      const bodyEmptyRes = await writeTampered('tamper-body-empty', {}, bodyEmptyEntries);
      assert.equal(bodyEmptyRes.ok, false);
      assert.equal(bodyEmptyRes.reason, 'attachment');
      assert.equal(bodyEmptyRes.detail, 'attachment manifest mismatch');

      // T2: move fileB from attachments -> missingFileAttachments in header only (body missing declaration absent)
      const movedRes = await writeTampered('tamper-move', {
        attachments: [],
        missingFileAttachments: [...origHdr.missingFileAttachments, { type: 'file', attachmentId: fileBRef.attachmentId, bytes: fileB.length }],
      });
      assert.equal(movedRes.ok, false);
      assert.equal(movedRes.reason, 'attachment');
      assert.equal(movedRes.detail, 'attachment manifest mismatch');

      // T3: half-declared entry (strip entry[1].snapshot.missingFileAttachmentIds)
      const halfEntries = origBodyEntries.map((e, idx) => (idx === 1 ? { ...e, snapshot: undefined } : e));
      const halfRes = await writeTampered('tamper-half', {}, halfEntries);
      assert.equal(halfRes.ok, false);
      assert.equal(halfRes.reason, 'attachment');
      assert.equal(halfRes.detail, 'attachment manifest mismatch');

      // T4: overlap in both attachments and missingFileAttachments
      const overlapRes = await writeTampered('tamper-overlap', {
        attachments: [...origHdr.attachments, { type: 'file', attachmentId: fileARef.attachmentId, bytes: fileA.length }],
      });
      assert.equal(overlapRes.ok, false);
      assert.equal(overlapRes.reason, 'attachment');
      assert.equal(overlapRes.detail, 'attachment manifest mismatch');

      // T5: V2 span carrying missingFileAttachments / missingFileAttachmentIds rejected
      const v2Res = await writeTampered('tamper-v2', { version: 2 });
      assert.equal(v2Res.ok, false);
      assert.equal(v2Res.reason, 'attachment');
      assert.equal(v2Res.detail, 'attachment manifest mismatch');

      // T6: foreignFallback span with missingFileAttachments rejected
      const ffRes = await writeTampered('tamper-ff', { foreignFallback: true });
      assert.equal(ffRes.ok, false);
      assert.equal(ffRes.reason, 'attachment');
      assert.equal(ffRes.detail, 'attachment manifest mismatch');

      // Same-digest file BEFORE live image must promote file to preserved when live image writes .blob
      const dirSameDigest = join(root, 'same-digest-order');
      const sharedMissing = [];
      const dualImgSameDigest = { ...fileARef, width: 32, height: 32 };
      const sameDigestPreserved = await preserveAttachments(
        dirSameDigest,
        [
          makeFileEntry(1, fileARef),
          { seq: 2, type: 'user/message', role: 'user', text: 'img', blocks: [{ type: 'image', attachment: dualImgSameDigest }] },
        ],
        {
          async *readFileStream() {
            throw Object.assign(new Error('missing file stream'), { code: 'ATTACHMENT_NOT_FOUND' });
          },
          async readImage() {
            return { data: fileA };
          },
        },
        undefined,
        { allowMissingFiles: true, missingFiles: sharedMissing },
      );
      assert.equal(sharedMissing.length, 0, 'file promoted when same-digest image wrote blob');
      assert.deepEqual(
        sameDigestPreserved.map((x) => `${x.type}:${x.attachmentId}`),
        [`file:${fileARef.attachmentId}`, `image:${fileARef.attachmentId}`],
      );

      // writeSpan failure (ARCHIVE_OVERSIZE) & deleteSpan clear consumeLastWriteMissingFiles
      const tinyLimitArch = new CompactionArchive({ root: join(root, 'arch-tiny-limit'), maxDecompressedBytes: 600 });
      tinyLimitArch.attachments = archive.attachments;
      const failWrite = await tinyLimitArch.writeSpan({
        sessionId: 's-fail',
        compactionId: 'cmp-oversize',
        entries: [{ ...makeFileEntry(1, fileARef), text: 'z'.repeat(1000) }],
      });
      assert.equal(failWrite, null);
      assert.equal(tinyLimitArch.consumeLastWriteMissingFiles('s-fail', 'cmp-oversize').length, 0, 'oversize write failure must not leave missing file record');
      await archive.deleteSpan('s-v3', 'cmp-miss');
      assert.equal(archive.consumeLastWriteMissingFiles('s-v3', 'cmp-miss').length, 0);
    }

    // 4. End-to-end engine (/compact), disk-liveness/metadataBytes, history_read, observation-mask, snip, & historyToolsAvailableFor
    {
      const engineDir = join(root, 'e2e-engine');
      const archDir = join(engineDir, 'arch');
      const hostModulesPath = [];
      let allowList = null;
      const allFakeTools = [{ name: 'web_search' }, { name: 'web_fetch' }, { name: 'history_list' }, { name: 'history_read' }, { name: 'history_search' }, { name: 'run_code' }];
      const fakeCtx = {
        logger: { info() {}, warn() {}, error() {} },
        tokenMeter: {
          measure: (s) => {
            const nodes = s.surface.nodes;
            const total = nodes.length * 600;
            return { surfaceTokens: total, totalTokens: total, nodes: nodes.map((seq) => ({ seq, tokens: 600 })) };
          },
        },
        tools: {
          getAll: (agent) => (agent?.allow ? allFakeTools.filter((t) => agent.allow.includes(t.name)) : allFakeTools),
        },
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 40000, defaultMaxTokens: 2048 }),
          async *stream() {
            yield { type: 'text-delta', index: 0, text: makeOffloadValidV2Summary('User uploaded PDF report; verified workflow.') };
            yield { type: 'finish', kind: 'stop', usage: { inputTokens: 80, outputTokens: 40 } };
          },
        },
        sessions: { flush: async () => {} },
        on() {},
        provide() {},
      };
      const cfg = resolveConfig({
        archiveDir: archDir,
        archiveEnabled: true,
        language: 'en',
        preserveRecentMessages: 1,
        preserveRecentUserTokens: 10,
        maxSummaryTokens: 512,
        headroomTokens: 512,
        auditEnabled: false,
        offloadImages: false,
        observationMaskingEnabled: false,
        snipEnabled: false,
        proactiveEnabled: false,
        continuationEnabled: false,
        sessionMemoryMode: 'off',
      }).config;
      const engine = new WeaveCompactionEngine(fakeCtx, cfg);
      engine.historyToolsAvailable = true;
      engine.archive.attachments = {
        async *readFileStream() {
          throw Object.assign(new Error('missing in host'), { code: 'ATTACHMENT_NOT_FOUND' });
        },
      };

      // historyToolsAvailableFor scopes (strict 3-tool check + PTC + error fallback)
      assert.equal(engine.historyToolsAvailableFor({ ctx: fakeCtx, allow: ['web_search', 'web_fetch'] }), false);
      assert.equal(engine.historyToolsAvailableFor({ ctx: fakeCtx, allow: ['history_read'] }), false, 'partial allowlist missing list/search -> false');
      assert.equal(engine.historyToolsAvailableFor({ ctx: fakeCtx, allow: ['history_search'] }), false, 'partial allowlist missing list/read -> false');
      assert.equal(engine.historyToolsAvailableFor({ ctx: fakeCtx, allow: ['history_list', 'history_read', 'history_search'] }), true);
      assert.equal(engine.historyToolsAvailableFor({ ctx: fakeCtx, allow: ['run_code'] }), true);
      assert.equal(engine.historyToolsAvailableFor({ ctx: fakeCtx }), true);
      assert.equal(
        engine.historyToolsAvailableFor({
          ctx: { tools: { getAll() { throw new Error('unavailable'); } } },
        }),
        true,
      );

      const { session } = makeOffloadSessionHarness('sess-e2e-missing');
      session.append('turn/start', { turn: 1 });
      session.append(
        'user/message',
        {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: 'Analyze attached secret PDF. ' + 'x '.repeat(200) }, { type: 'file', attachment: fileARef }],
          source: { kind: 'user' },
        },
        { surfaceOp: 'append' },
      );
      session.append(
        'assistant/message',
        { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Analyzed. ' + 'a '.repeat(200) }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      session.append('turn/end', { turn: 1, reason: 'completed' });
      session.append('turn/start', { turn: 2 });
      session.append(
        'user/message',
        { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Keep working on next item. ' + 'y '.repeat(200) }], source: { kind: 'user' } },
        { surfaceOp: 'append' },
      );
      session.append(
        'assistant/message',
        { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Working.' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      session.append('turn/end', { turn: 2, reason: 'completed' });

      const agent = { session, runMaintenance: async (fn) => fn(new AbortController().signal) };
      const wrappedCmd = decorateCompactCommand(
        {
          name: 'compact',
          handler: async (inv) => {
            await engine.compactNow(inv.agent, inv.signal, inv.commandId);
            return { kind: 'success', text: 'Compacted.' };
          },
        },
        engine,
      );
      const cmdRes = await wrappedCmd.handler({ agent, commandId: 'cmd-84', rawArgs: '', signal: new AbortController().signal });
      assert.equal(cmdRes.kind, 'success');
      assert.ok(
        /Skipped 1 historical file attachment\(s\) missing from host storage|已跳过 1 个宿主存储中已缺失的历史文件附件/.test(cmdRes.text),
        `command output should include missing file count notice, got: ${cmdRes.text}`,
      );

      const cpSeq = session.surface.nodes.find((seq) => session.eventAt(seq)?.data?.source?.kind === 'compact-checkpoint');
      assert.ok(cpSeq !== undefined);
      const cpBlocks = session.eventAt(cpSeq).data.content;
      const noticeBlock = cpBlocks.find((b) => typeof b?.text === 'string' && b.text.includes('<missing-file-attachments>'));
      assert.ok(noticeBlock, 'checkpoint carries <missing-file-attachments> notice block');
      assert.ok(!noticeBlock.text.includes('C:\\Users\\alice'), 'notice omits host directory');
      assert.equal(sanitizeLabelCandidate(noticeBlock.text).includes('missing-file-attachments'), false);

      // Telemetry check: metadataBytes includes notice bytes
      const tel = engine.telemetryForCommand(session, 'cmd-84');
      assert.ok(tel?.checkpointBreakdownBytes?.metadataBytes >= Buffer.byteLength(noticeBlock.text, 'utf8'));
      assert.equal(tel?.skippedMissingFilesCount, 1);

      // disk-liveness check ignores <missing-file-attachments>
      const liveness = probeDiskLiveness({ session, shadowedSeqs: [], archivedFiles: [], summaryText: noticeBlock.text });
      assert.equal(liveness.missing.length, 0);

      // history_read marks missing file status & attachmentId read reports unavailability
      const spanId = session.eventAt(cpSeq).data.source.compactionId;
      const readResText = await runTool('history_read', engine.archive, { compactionId: spanId, seq: 1 }, { session });
      assert.ok(
        readResText.includes('status=missing-before-compaction (original file deleted from host storage; binary unavailable)'),
        `history_read must mark missing file: ${readResText}`,
      );
      const attReadText = await runTool('history_read', engine.archive, { compactionId: spanId, attachmentId: fileARef.attachmentId }, { session });
      assert.ok(attReadText.includes('archived file attachment was already removed from host storage before compaction and is unavailable'));

      // After restoring local .blob on disk, history_read reports recovered locally instead of unavailable
      await writeFile(join(engine.archive.dirFor(session.id), 'attachments', `${fileADigest}.blob`), fileA);
      const readRecoveredText = await runTool('history_read', engine.archive, { compactionId: spanId, seq: 1 }, { session });
      assert.ok(
        readRecoveredText.includes('status=missing-at-compaction (recovered locally; readable)'),
        `history_read must show local recovery status: ${readRecoveredText}`,
      );
      await rm(join(engine.archive.dirFor(session.id), 'attachments', `${fileADigest}.blob`), { force: true });

      // Prose containing <missing-file-attachments> string must NOT suppress appending the real standalone block
      const proseAnnotated = appendMissingFileNoticeToCheckpointBlocks(
        [{ type: 'text', text: 'Prose mentioned <missing-file-attachments> as an example tag.' }],
        [{ type: 'file', attachmentId: fileARef.attachmentId, bytes: fileA.length, name: 'x.pdf' }],
      );
      assert.equal(proseAnnotated.length, 2, 'must append standalone block even when prose mentions tag');
      assert.ok(proseAnnotated[1].text.trim().startsWith('<missing-file-attachments>'));

      // Hierarchical fold inherits child checkpoints' source.missingFileAttachments & combineBatchResults stays accurate
      assert.ok(session.eventAt(cpSeq).data.source.missingFileAttachments.length === 1);
      const { session: sFold } = makeOffloadSessionHarness('sess-fold-inherit');
      sFold.append('turn/start', { turn: 1 });
      const foldCp1 = sFold.append(
        'user/message',
        {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: 'Checkpoint 1 ' + 'word '.repeat(250) }],
          source: {
            kind: 'compact-checkpoint',
            compactionId: 'cmp-c1',
            preserved: [],
            missingFileAttachments: [{ type: 'file', attachmentId: fileARef.attachmentId, bytes: fileA.length, name: 'f1.pdf' }],
          },
        },
        { surfaceOp: 'append' },
      );
      const foldCp2 = sFold.append(
        'user/message',
        {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: 'Checkpoint 2 ' + 'word '.repeat(250) }],
          source: { kind: 'compact-checkpoint', compactionId: 'cmp-c2', preserved: [] },
        },
        { surfaceOp: 'append' },
      );
      sFold.append('turn/end', { turn: 1, reason: 'completed' });
      const foldRes = await engine._tryHierarchicalFold({
        session: sFold,
        agent: { session: sFold },
        signal: new AbortController().signal,
        batchCheckpointSeqs: [foldCp1.seq, foldCp2.seq],
        policy: cfg,
        budgetSpec: { contextWindow: 40000, thresholdTokens: 32000, retainTokens: 4096 },
        manual: true,
        waveIndex: 0,
      });
      assert.ok(foldRes?.replacementSeq !== undefined, 'hierarchical fold committed');
      assert.equal(foldRes.skippedMissingFilesCount, 1);
      const foldedEv = sFold.eventAt(foldRes.replacementSeq);
      assert.ok(blocksToText(foldedEv.data.content).includes('<missing-file-attachments>'));
      assert.equal(foldedEv.data.source.missingFileAttachments.length, 1);
      const batchMerged = combineBatchResults(
        [
          { compactionId: 'cmp-c1', replacementSeq: foldCp1.seq, shadowedSeqs: [1], shadowedTokenCount: 100, missingFileAttachments: [{ type: 'file', attachmentId: fileARef.attachmentId, bytes: fileA.length }] },
          { compactionId: 'cmp-c2', replacementSeq: foldCp2.seq, shadowedSeqs: [2], shadowedTokenCount: 100 },
        ],
        [
          { compactionId: foldRes.compactionId, shadowedSeqs: [foldCp1.seq, foldCp2.seq], missingFileAttachments: [] },
        ],
      );
      assert.equal(batchMerged.skippedMissingFilesCount, undefined, 'combineBatchResults drops child count superseded by fold without notice');

      // Budget protection: small span degrades to compact notice or rolls back archive on overflow (P1-1, P2-8)
      const makeTightSession = (sid, fileRefOrNull, assistantRepeat = 2000) => {
        const { session: s } = makeOffloadSessionHarness(sid);
        s.append('turn/start', { turn: 1 });
        const u = s.append(
          'user/message',
          {
            id: randomUUID(),
            role: 'user',
            content: [
              { type: 'text', text: 'Verify tight budget.' },
              ...(fileRefOrNull ? [{ type: 'file', attachment: fileRefOrNull }] : []),
            ],
            source: { kind: 'user' },
          },
          { surfaceOp: 'append' },
        );
        const a = s.append(
          'assistant/message',
          {
            turn: 1,
            step: 1,
            message: { role: 'assistant', content: [{ type: 'text', text: 'Tight payload. ' + 'word '.repeat(assistantRepeat) }] },
            stream: [],
          },
          { surfaceOp: 'append' },
        );
        s.append('turn/end', { turn: 1, reason: 'completed' });
        s.append('turn/start', { turn: 2 });
        s.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Tail.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
        s.append('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [] }, { surfaceOp: 'append' });
        s.append('turn/end', { turn: 2, reason: 'completed' });
        return { session: s, u, a };
      };

      const { session: sCal } = makeTightSession('sess-tight-cal', null);
      const calEngine = new WeaveCompactionEngine(fakeCtx, cfg);
      calEngine.historyToolsAvailable = false;
      await calEngine.compactNow({ session: sCal, runMaintenance: async (fn) => fn(new AbortController().signal) }, new AbortController().signal, 'cmd-cal');
      const calCpSeq = sCal.surface.nodes.find((seq) => sCal.eventAt(seq)?.data?.source?.kind === 'compact-checkpoint');
      const calCpContent = sCal.eventAt(calCpSeq).data.content;
      const calCpText = blocksToText(calCpContent);
      const baseCpTokens = Math.min(approxTokens(calCpText), estimateHostHeuristicMessage({ role: 'user', content: calCpContent }));

      const makeExactTokenEngine = (uSeq, aSeq, targetShadowedTokens, extraCfg = {}, customSummaryBody = null) => {
        const engineInst = new WeaveCompactionEngine(
          {
            ...fakeCtx,
            llm: customSummaryBody
              ? {
                  ...fakeCtx.llm,
                  async *stream() {
                    yield { type: 'text-delta', index: 0, text: customSummaryBody };
                    yield { type: 'finish', kind: 'stop', usage: { inputTokens: 80, outputTokens: 40 } };
                  },
                }
              : fakeCtx.llm,
            tokenMeter: {
              measure: (s) => ({
                surfaceTokens: s.surface.nodes.length * 600,
                totalTokens: s.surface.nodes.length * 600,
                nodes: s.surface.nodes.map((seq, idx) => ({
                  seq,
                  tokens:
                    idx === s.surface.nodes.length - 1
                      ? 600
                      : seq === uSeq
                        ? 10
                        : seq === aSeq
                          ? Math.max(10, targetShadowedTokens - 15)
                          : 5,
                })),
              }),
            },
          },
          resolveConfig({ ...cfg, ...extraCfg }).config,
        );
        engineInst.historyToolsAvailable = true;
        engineInst.archive.attachments = engine.archive.attachments;
        return engineInst;
      };

      // Case A: full notice exceeds shadowedTokenCount, compact notice fits -> degrades cleanly to compact notice
      const longFileRef = {
        attachmentId: `sha256:${'f'.repeat(64)}`,
        mediaType: 'application/pdf',
        bytes: 4096,
        name: `C:\\Users\\alice\\Desktop\\${'very-long-secret-report-name-'.repeat(4)}.pdf`,
      };
      const { session: sDeg, u: degU, a: degA } = makeTightSession('sess-tight-degrade', longFileRef);
      const degradeEngine = makeExactTokenEngine(degU.seq, degA.seq, baseCpTokens + 65);
      degradeEngine.historyToolsAvailable = false;
      await degradeEngine.compactNow({ session: sDeg, runMaintenance: async (fn) => fn(new AbortController().signal) }, new AbortController().signal, 'cmd-degrade');
      const degCpSeq = sDeg.surface.nodes.find((seq) => sDeg.eventAt(seq)?.data?.source?.kind === 'compact-checkpoint');
      const degNoticeText = blocksToText(sDeg.eventAt(degCpSeq).data.content);
      assert.ok(
        degNoticeText.includes('1 historical file attachment(s) were missing from host storage before compaction and could not be archived.'),
        `tight budget must degrade full notice to compact count-only missing-file notice (baseCpTokens=${baseCpTokens}); got: ${degNoticeText}`,
      );
      assert.ok(!degNoticeText.includes('very-long-secret-report-name'), 'degraded compact notice must omit per-file filename');

      // Case B: compact notice also exceeds shadowedTokenCount -> rolls back uncommitted archive and throws SUMMARY_NOT_SMALLER
      const { session: sTight, u: tightU, a: tightA } = makeTightSession('sess-tight-budget', fileARef);
      const tightTokenEngine = makeExactTokenEngine(tightU.seq, tightA.seq, baseCpTokens + 15);
      tightTokenEngine.historyToolsAvailable = false;
      const tightAgent = { session: sTight, runMaintenance: async (fn) => fn(new AbortController().signal) };
      let tightRes = null;
      let tightErr = null;
      try {
        tightRes = await tightTokenEngine.compactNow(tightAgent, new AbortController().signal, 'cmd-tight');
      } catch (err) {
        tightErr = err;
      }
      assert.ok(
        tightErr && (tightErr?.cause?.code === 'SUMMARY_NOT_SMALLER' || tightErr?.code === 'SUMMARY_NOT_SMALLER' || tightErr?.code === 'capacity'),
        `expected SUMMARY_NOT_SMALLER/capacity error, got res=${JSON.stringify(tightRes)} err=${tightErr?.stack ?? tightErr}, nodes=${JSON.stringify(sTight.surface.nodes.map((q) => sTight.eventAt(q)?.data?.source?.kind ?? sTight.eventAt(q)?.type))}`,
      );
      assert.equal((await tightTokenEngine.archive.listSpans(sTight.id)).length, 0, 'budget rollback must clean up uncommitted archive');
      assert.ok(sTight.surface.nodes.includes(tightU.seq), 'original session surface untouched after budget rollback');

      // Case C: continuation continuationMaxBytes overflow from missing-file notice after archive.writeSpan throws CONTINUATION_TOO_LARGE & rolls back archive
      const makeContNotes = (padLen) =>
        `## Goal\nContinue diagnostics.\n\n## State\nVerified evidence remains archived. ${'b'.repeat(padLen)}\n\n## Next\nReview pending results.\n\n## Uncertain\nRuntime verification remains pending.`;
      const makeContUserSession = (sid, fileRefOrNull) => {
        const { session: s } = makeOffloadSessionHarness(sid);
        s.append('turn/start', { turn: 1 });
        const u1 = s.append(
          'user/message',
          {
            id: randomUUID(),
            role: 'user',
            content: [
              { type: 'text', text: 'Constraint 1: must keep port_7777.' },
              ...(fileRefOrNull ? [{ type: 'file', attachment: fileRefOrNull }] : []),
            ],
            source: { kind: 'user' },
          },
          { surfaceOp: 'append' },
        );
        s.append(
          'user/message',
          {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: 'Prior compacted span summary.' }],
            source: {
              kind: 'compact-checkpoint',
              compactionId: 'weave-parent-00',
              preserved: [],
              memorySources: [],
              memoryDecisions: [],
              childIds: Array.from({ length: 8 }, (_, idx) => `weave-child-${String(idx).padStart(2, '0')}-${'c'.repeat(128)}`),
            },
          },
          { surfaceOp: 'append' },
        );
        const a = s.append(
          'assistant/message',
          { turn: 1, step: 10, message: { role: 'assistant', content: [{ type: 'text', text: 'Tight payload. ' + 'word '.repeat(3500) }] }, stream: [] },
          { surfaceOp: 'append' },
        );
        s.append('turn/end', { turn: 1, reason: 'completed' });
        s.append('turn/start', { turn: 2 });
        s.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Tail.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
        s.append('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [] }, { surfaceOp: 'append' });
        s.append('turn/end', { turn: 2, reason: 'completed' });
        return { session: s, u: u1, a };
      };

      let chosenNotePad = 4200;
      let calContBytes = 0;
      let lastCalErr = '';
      for (let nPad = 4800; nPad <= 6800; nPad += 100) {
        const { session: sContCal, u: contCalU, a: contCalA } = makeContUserSession(`sess-tight-cont-cal-${nPad}`, null);
        const contCalEngine = makeExactTokenEngine(
          contCalU.seq,
          contCalA.seq,
          9000,
          {
            archiveDir: join(root, `e2e-cont-cal-arch-${nPad}`),
            continuationEnabled: true,
            continuationMaxBytes: 8192,
            continuationMemoryBytes: 8192,
            maxSummaryTokens: 4096,
          },
          makeContNotes(nPad),
        );
        try {
          const contCalRes = await contCalEngine._compactRegionCore(
            contCalU.seq,
            contCalA.seq,
            { session: sContCal, runMaintenance: async (fn) => fn(new AbortController().signal) },
            new AbortController().signal,
            { manual: true, policy: contCalEngine.config, continuation: true, continuationBudgetTokens: 8192 },
          );
          const b = contCalRes.continuation?.checkpointBytes ?? Buffer.byteLength(blocksToText(contCalRes.summary), 'utf8');
          if (b >= 8060 && b <= 8160) {
            chosenNotePad = nPad;
            calContBytes = b;
            break;
          }
          if (b > calContBytes && b <= 8160) {
            chosenNotePad = nPad;
            calContBytes = b;
          }
        } catch (err) {
          lastCalErr = err?.message ?? String(err);
          break;
        }
      }
      assert.ok(calContBytes >= 8060 && calContBytes <= 8160, `calibrated continuation bytes ${calContBytes} (err=${lastCalErr}) should sit in 8060..8160`);

      const { session: sCont, u: contU, a: contA } = makeContUserSession('sess-tight-cont-bytes', fileARef);
      const contEngine = makeExactTokenEngine(
        contU.seq,
        contA.seq,
        9000,
        {
          archiveDir: join(root, 'e2e-cont-rollback-arch'),
          continuationEnabled: true,
          continuationMaxBytes: 8192,
          continuationMemoryBytes: 8192,
          maxSummaryTokens: 4096,
        },
        makeContNotes(chosenNotePad),
      );
      const contAgent = { session: sCont, runMaintenance: async (fn) => fn(new AbortController().signal) };
      let contWriteCalls = 0;
      const origContWriteSpan = contEngine.archive.writeSpan.bind(contEngine.archive);
      contEngine.archive.writeSpan = async (...args) => {
        contWriteCalls += 1;
        return origContWriteSpan(...args);
      };
      const contSurfaceBefore = [...sCont.surface.nodes];
      let contErr = null;
      let contOkRes = null;
      try {
        contOkRes = await contEngine._compactRegionCore(
          contU.seq,
          contA.seq,
          contAgent,
          new AbortController().signal,
          { manual: true, policy: contEngine.config, continuation: true, continuationBudgetTokens: 8192 },
        );
      } catch (e) {
        contErr = e;
      }
      assert.equal(
        contErr?.code,
        'CONTINUATION_TOO_LARGE',
        `expected CONTINUATION_TOO_LARGE (calContBytes=${calContBytes}, okBytes=${contOkRes?.continuation?.checkpointBytes}), got ${contErr?.stack ?? contErr}`,
      );
      assert.ok(contWriteCalls >= 1, `Case C must reach archive.writeSpan before final continuation budget check rejects (err=${contErr?.message})`);
      assert.deepEqual(sCont.surface.nodes, contSurfaceBefore, 'Case C rollback must leave session surface untouched');
      assert.equal((await contEngine.archive.listSpans(sCont.id)).length, 0, 'continuation maxBytes rollback must clean up uncommitted archive');

      // Case D: fixed-clock V3 byte-identity determinism with 0 missing files & strict header schema
      const fixedNowIso = '2026-01-02T03:04:05.000Z';
      const RealDate = Date;
      class FixedDate extends RealDate {
        constructor(...args) {
          super(args.length === 0 ? fixedNowIso : args[0]);
        }
        static now() {
          return new RealDate(fixedNowIso).getTime();
        }
      }
      const detEntries = [
        {
          seq: 1,
          type: 'user/message',
          role: 'user',
          text: 'deterministic archive sample',
          blocks: [{ type: 'text', text: 'deterministic archive sample' }],
          mediaRefs: [],
        },
      ];
      globalThis.Date = FixedDate;
      try {
        const detDir = join(root, 'det-v3');
        const detArch1 = new CompactionArchive({ root: detDir });
        const detOut1 = await detArch1.writeSpan({ sessionId: 's-det', compactionId: 'cmp-det', entries: detEntries });
        const idxRaw1 = await readFile(join(detArch1.dirFor('s-det'), 'index.jsonl'));
        const spanRaw1 = await readFile(detOut1);
        await rm(detDir, { recursive: true, force: true });

        const detArch2 = new CompactionArchive({ root: detDir });
        const detOut2 = await detArch2.writeSpan({ sessionId: 's-det', compactionId: 'cmp-det', entries: detEntries });
        const idxRaw2 = await readFile(join(detArch2.dirFor('s-det'), 'index.jsonl'));
        const spanRaw2 = await readFile(detOut2);
        assert.equal(Buffer.compare(idxRaw1, idxRaw2), 0, '0-missing-file index.jsonl must be byte-identical under fixed clock');
        assert.equal(Buffer.compare(spanRaw1, spanRaw2), 0, '0-missing-file V3 archive must be byte-identical under fixed clock');
        const decomp1 = (await zstdDecompress(spanRaw1)).toString('utf8').split('\n').filter(Boolean);
        const parsedDet = JSON.parse(decomp1[0]);
        assert.deepEqual(
          Object.keys(parsedDet).sort(),
          ['at', 'attachments', 'bytes', 'checksum', 'compactionId', 'entries', 'kind', 'sessionId', 'version'],
          '0-missing-file V3 header must not add any extra fields',
        );
      } finally {
        globalThis.Date = RealDate;
      }

      // decorateCompactError & /compact resume propagate missing file notice on partialCommit
      const partialErr = Object.assign(new Error('partial interrupt'), {
        code: 'commit',
        partialCommit: true,
        committedChunks: 1,
        skippedMissingFilesCount: 2,
      });
      const decCmd = decorateCompactCommand(
        {
          name: 'compact',
          handler: async () => {
            throw partialErr;
          },
        },
        { failureForCommand: () => ({ explanation: '部分提交中断。', id: 'diag-1', status: 'missing', code: 'commit', stage: 'commit', attempts: 0, writeError: 'n/a', auditWriteFailures: 0 }) },
      );
      const decErrOut = await decCmd.handler({ agent, commandId: 'cmd-partial', rawArgs: '-- test', signal: new AbortController().signal });
      assert.equal(decErrOut.kind, 'error');
      const resumeCmd = decorateCompactCommand({ name: 'compact', handler: async () => ({ kind: 'success', text: 'ok' }) }, {
        resumeCompactionFor: async () => ({ compactionIds: ['cmp-r1'], skippedMissingFilesCount: 1 }),
      });
      const resumeOut = await resumeCmd.handler({ agent, commandId: 'cmd-res', rawArgs: 'resume', signal: new AbortController().signal });
      assert.ok(resumeOut.text.includes('已跳过 1 个宿主存储中已缺失的历史文件附件（已在检查点提醒 AI 原文件丢失）'));

      // Verify compactNow partialCommit direct error decoration shows missing count via subcommand error handler
      const subPartialCmd = decorateCompactCommand(
        { name: 'compact', handler: async () => ({ kind: 'success', text: 'host' }) },
        {
          compactNow: async () => {
            throw partialErr;
          },
        },
      );
      const subErrRes = await subPartialCmd.handler({ agent, commandId: 'cmd-sub-p', rawArgs: '-- focus', signal: new AbortController().signal });
      assert.ok(subErrRes.text.includes('已跳过 2 个宿主存储中已缺失的历史文件附件（已在检查点提醒 AI 原文件丢失）'));

      // observation-mask stub warning when missing file in tool/result
      const { session: sMask } = makeOffloadSessionHarness('sess-mask-missing');
      sMask.append('turn/start', { turn: 1 });
      const tcM = sMask.append('tool/call', { callId: 'c-mask', name: 'bash', arguments: '{}' });
      const trM = sMask.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'c-mask',
            content: [{ type: 'text', text: 'log line '.repeat(250) }, { type: 'file', attachment: fileARef }],
            source: { kind: 'tool-result', callId: 'c-mask' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcM.seq] },
      );
      const maskPlan = {
        compactionId: 'cmp-mask-84',
        targets: [{ seq: trM.seq, nextContent: [{ type: 'text', text: '[masked stub]' }, { type: 'file', attachment: fileARef }], savedTokens: 100 }],
      };
      const maskOut = await commitObservationMask({ session: sMask, plan: maskPlan, archive: engine.archive });
      assert.equal(maskOut.skippedMissingFilesCount, 1);
      const maskRepSeq = sMask.surface.nodes.find((s) => sMask.eventAt(s)?.type === 'tool/result');
      const maskText = blocksToText(sMask.eventAt(maskRepSeq).data.message.content);
      assert.ok(
        maskText.includes('Missing file attachments skipped before archiving') ||
          maskText.includes('[Note: 1 file attachment(s) missing before archiving]'),
      );

      // snip stub warning when missing file in snipped span
      const { session: sSnip } = makeOffloadSessionHarness('sess-snip-missing');
      sSnip.append('turn/start', { turn: 1 });
      sSnip.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Run snip job.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      const aCallS = sSnip.append(
        'assistant/message',
        { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-snip', name: 'bash', arguments: '{}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const trS = sSnip.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'c-snip',
            content: [{ type: 'text', text: 'snip body '.repeat(300) }, { type: 'file', attachment: fileARef }],
            source: { kind: 'tool-result', callId: 'c-snip' },
          },
        },
        { surfaceOp: 'append' },
      );
      sSnip.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, stream: [] }, { surfaceOp: 'append' });
      const snipOut = await commitSnip({
        session: sSnip,
        plan: {
          precision: 'heuristic',
          spans: [{ compactionId: 'cmp-snip-84', startSeq: aCallS.seq, endSeq: trS.seq, seqs: [aCallS.seq, trS.seq], savedTokens: 500 }],
        },
        archive: engine.archive,
      });
      assert.equal(snipOut.skippedMissingFilesCount, 1);
      const snipStubSeq = snipOut.stubSeqs[0];
      assert.ok(blocksToText(sSnip.eventAt(snipStubSeq).data.content).includes('Missing file attachments skipped before archiving'));

      // snip with tight stub text cap skips detailed suffix -> falls back cleanly or skips span when over 550B / 0 net savings
      const { session: sSnipShort } = makeOffloadSessionHarness('sess-snip-short');
      sSnipShort.append('turn/start', { turn: 1 });
      sSnipShort.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Run short snip.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      const aCallShort = sSnipShort.append(
        'assistant/message',
        { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-sh', name: 'bash', arguments: '{}' }] }, stream: [] },
        { surfaceOp: 'append' },
      );
      const trShort = sSnipShort.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'c-sh',
            content: [{ type: 'text', text: 'short body '.repeat(200) }, { type: 'file', attachment: fileARef }],
            source: { kind: 'tool-result', callId: 'c-sh' },
          },
        },
        { surfaceOp: 'append' },
      );
      sSnipShort.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, stream: [] }, { surfaceOp: 'append' });
      const longBaseStub = '[Archived compact stub ' + 'z'.repeat(450) + ']'; // + detailed ~175B > 550B, while + short [Note: 1 file...] ~52B <= 550B
      const snipShortOut = await commitSnip({
        session: sSnipShort,
        plan: {
          precision: 'heuristic',
          spans: [{ compactionId: 'cmp-snip-short-84', startSeq: aCallShort.seq, endSeq: trShort.seq, seqs: [aCallShort.seq, trShort.seq], savedTokens: 400, stubText: longBaseStub }],
        },
        archive: engine.archive,
      });
      assert.ok(snipShortOut && snipShortOut.stubSeqs.length === 1);
      assert.ok(blocksToText(sSnipShort.eventAt(snipShortOut.stubSeqs[0]).data.content).includes('[Note: 1 file attachment(s) missing before archiving]'));

      // observation-mask where short suffix also exceeds original size cleans up archive and returns null
      const { session: sMaskTiny } = makeOffloadSessionHarness('sess-mask-tiny');
      sMaskTiny.append('turn/start', { turn: 1 });
      const tcTiny = sMaskTiny.append('tool/call', { callId: 'c-tiny', name: 'bash', arguments: '{}' });
      const trTiny = sMaskTiny.append(
        'tool/result',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'toolResult',
            toolCallId: 'c-tiny',
            content: [{ type: 'text', text: 'tiny' }, { type: 'file', attachment: fileARef }],
            source: { kind: 'tool-result', callId: 'c-tiny' },
          },
        },
        { surfaceOp: 'append', sourceEventSeqs: [tcTiny.seq] },
      );
      const tinyArch = new CompactionArchive({ root: join(root, 'arch-mask-tiny') });
      tinyArch.attachments = engine.archive.attachments;
      const tinyMaskOut = await commitObservationMask({
        session: sMaskTiny,
        plan: {
          compactionId: 'cmp-mask-tiny',
          targets: [{ seq: trTiny.seq, nextContent: [{ type: 'text', text: '[ok]' }, { type: 'file', attachment: fileARef }], savedTokens: 1 }],
        },
        archive: tinyArch,
      });
      assert.equal(tinyMaskOut, null, 'observation-mask returns null when notice makes masked output larger');
      assert.equal((await tinyArch.listSpans(sMaskTiny.id)).length, 0, 'aborted mask batch cleans up uncommitted archive');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('issue-84-round3-p1-p2-regressions', async () => {
  const root = await mkdtemp(join(baseRoot, 'weave-round3-reg-'));
  try {
    const fileBytes = Buffer.from('round3 missing host payload content');
    const fileDigest = createHash('sha256').update(fileBytes).digest('hex');
    const missingFileRef = {
      attachmentId: `sha256:${fileDigest}`,
      mediaType: 'application/pdf',
      bytes: fileBytes.length,
      name: 'C:\\Users\\bob\\Desktop\\confidential-spec.pdf',
    };
    const missingOnlyAttachments = {
      async *readFileStream() {
        throw Object.assign(new Error('missing in host'), { code: 'ATTACHMENT_NOT_FOUND' });
      },
    };

    const makeSession = (sid, { cwd, assistantRepeat = 1800, withFile = true, withOpenTurn = true, closeTurn = withOpenTurn } = {}) => {
      const events = [];
      const surface = { nodes: [], replaceGeneration: 0 };
      const session = {
        id: sid,
        header: cwd ? { id: sid, cwd } : { id: sid },
        surface,
        get seq() { return events.length; },
        requestHeader: () => (cwd ? { cwd, config: { provider: 'p', model: 'm' } } : { config: { provider: 'p', model: 'm' } }),
        deriveEventMessage(e) {
          if (!e) return undefined;
          if (e.type === 'user/message') return e.data;
          if (e.type === 'tool/result') return e.data?.message;
          if (e.type === 'assistant/message' || e.type === 'system/message') return e.data?.message;
          return undefined;
        },
        eventAt: (q) => events[q],
        snapshotEvents: () => [...events],
        append(type, data, opts = {}) {
          const ev = { seq: events.length, type, data };
          events.push(ev);
          if (opts?.surfaceOp === 'append') {
            surface.nodes.push(ev.seq);
          } else if (opts?.surfaceOp?.op === 'replace') {
            const i = surface.nodes.indexOf(opts.surfaceOp.startSeq);
            const j = surface.nodes.indexOf(opts.surfaceOp.endSeq);
            if (i >= 0 && j >= i) {
              surface.nodes.splice(i, j - i + 1, ev.seq);
              surface.replaceGeneration += 1;
            }
          }
          return ev;
        },
      };
      if (withOpenTurn) session.append('turn/start', { turn: 1 });
      const u = session.append(
        'user/message',
        {
          id: randomUUID(),
          role: 'user',
          content: [
            { type: 'text', text: 'Keep rule R84.' },
            ...(withFile ? [{ type: 'file', attachment: missingFileRef }] : []),
          ],
          source: { kind: 'user' },
        },
        { surfaceOp: 'append' },
      );
      const a = session.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: 'Processed. ' + 'detail '.repeat(assistantRepeat) }] },
          stream: [],
        },
        { surfaceOp: 'append' },
      );
      if (closeTurn) session.append('turn/end', { turn: 1, reason: 'completed' });
      return { session, u, a };
    };

    const makeBaseCtx = (summaryBody, measureFn) => ({
      logger: { info() {}, warn() {}, error() {} },
      tokenMeter: {
        measure: measureFn ?? ((s) => {
          const nodes = s.surface.nodes.map((seq) => ({ seq, tokens: 600 }));
          return { surfaceTokens: nodes.length * 600, totalTokens: nodes.length * 600, nodes };
        }),
      },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: 40000, defaultMaxTokens: 2048 }),
        async *stream() {
          yield { type: 'text-delta', index: 0, text: summaryBody };
          yield { type: 'finish', kind: 'stop', usage: { inputTokens: 80, outputTokens: 40 } };
        },
      },
      sessions: { flush: async () => {} },
      on() {},
      provide() {},
    });

    const baseContSummary = '## Goal\nContinue task.\n\n## State\nSnipped or masked prior steps are archived.\n\n## Next\nContinue execution.\n\n## Uncertain\nNone.';
    const baseV2Summary = EN_V2_SECTION_TITLES.map(
      (t, i) => `## ${i + 1}. ${t}\n${i === 3 ? '[filled by engine]' : i === 2 ? 'Handled confidential-spec.pdf.' : 'Keep rule R84.'}`,
    ).join('\n\n');

    // 1. P1-1: session-memory reuse propagates applyLocalBudget to _compactSpan / fitCheckpointWithMissingFiles
    {
      const { session, u, a } = makeSession('sess-sm-local-budget');
      session.append('turn/start', { turn: 2 });
      session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Tail turn.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      session.append('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [] }, { surfaceOp: 'append' });
      session.append('turn/end', { turn: 2, reason: 'completed' });
      session.append('turn/start', { turn: 3 });

      const smCfg = resolveConfig({
        archiveDir: join(root, 'arch-sm'),
        storageDir: join(root, 'state-sm'),
        archiveEnabled: true,
        language: 'en',
        preserveRecentMessages: 0,
        preserveRecentUserTokens: 0,
        maxSummaryTokens: 2048,
        headroomTokens: 512,
        auditEnabled: false,
        offloadImages: false,
        observationMaskingEnabled: false,
        snipEnabled: false,
        proactiveEnabled: false,
        continuationEnabled: false,
        sessionMemoryMode: 'jit',
        summarizationProvider: 'p',
        summarizationModel: 'm',
      }).config;
      const smEngine = new WeaveCompactionEngine(makeBaseCtx(baseV2Summary), smCfg);
      smEngine.historyToolsAvailable = false;
      smEngine.archive.attachments = missingOnlyAttachments;

      const longBody = EN_V2_SECTION_TITLES.map(
        (t, i) => `## ${i + 1}. ${t}\n${i === 3 ? '[filled by engine]' : i === 2 ? 'Summary item ' + 'w '.repeat(350) : 'Keep rule R84.'}`,
      ).join('\n\n');
      const rawBlocks = [{ type: 'text', text: longBody }];
      const baseBlocks = buildSpanCheckpointWithMetadata(smEngine, {
        session,
        shadowedSeqs: [u.seq, a.seq],
        policy: smCfg,
        compactionId: 'cmp-sm-probe',
        summaryBlocks: rawBlocks,
        summaryText: longBody,
        preserved: [{ seq: u.seq, role: 'user', text: 'Keep rule R84.' }],
        workReport: null,
        progress: { facts: [], scope: 'span' },
        shadowedTokenCount: 2000,
        shadowedCanonicalBytes: 999999,
      });
      const baseTokens = smEngine._estimateCheckpointTokens(baseBlocks);
      const fullTokens = smEngine._estimateCheckpointTokens(appendMissingFileNoticeToCheckpointBlocks(baseBlocks, [missingFileRef], { compact: false }));
      const compactTokens = smEngine._estimateCheckpointTokens(appendMissingFileNoticeToCheckpointBlocks(baseBlocks, [missingFileRef], { compact: true }));
      assert.ok(fullTokens > compactTokens && baseTokens <= compactTokens);
      const tightLocalBudget = Math.floor((compactTokens + fullTokens) / 2);
      assert.ok(compactTokens <= tightLocalBudget && fullTokens > tightLocalBudget);

      smEngine.sessionMemory = {
        cancel() {},
        matchForSpan: () => ({
          mode: 'exact',
          coveredSeqs: [u.seq, a.seq],
          coveredThroughSeq: a.seq,
          memory: {
            rawText: longBody,
            language: 'en',
          },
        }),
      };
      smEngine._awaitOrCancelSessionMemory = async () => {};
      const smAgent = { session, runMaintenance: async (fn) => fn(new AbortController().signal) };
      const smRes = await smEngine._compactRegionCore(u.seq, a.seq, smAgent, new AbortController().signal, {
        manual: false,
        policy: smCfg,
        singleSpanAutoBudget: {
          expectedStart: u.seq,
          expectedEnd: a.seq,
          localCheckpointBudgetTokens: tightLocalBudget,
        },
      });
      const smCpText = blocksToText(smRes.summary);
      assert.ok(
        smCpText.includes('1 historical file attachment(s) were missing from host storage before compaction and could not be archived.'),
        'session-memory reuse must degrade to compact missing notice within localCheckpointBudgetTokens',
      );
      assert.ok(smEngine._estimateCheckpointTokens(smRes.summary) <= tightLocalBudget);
    }

    // 2. P1-2 & P2-6: adoptBiliFoldSpan enforces token ceiling + chat omits bare history_search/history_read
    {
      const makeFoldSession = (sid) => {
        let seq = 0;
        const events = [];
        const surface = { nodes: [], replaceGeneration: 0 };
        const session = {
          id: sid,
          header: { id: sid },
          surface,
          get seq() { return events.length; },
          eventAt: (q) => events[q - 1],
          snapshotEvents: () => [...events],
          deriveEventMessage(e) {
            if (!e) return undefined;
            if (e.type === 'user/message') return e.data;
            if (e.type === 'assistant/message') return e.data?.message;
            if (e.type === 'custom/context_fold') return { role: 'user', content: [{ type: 'text', text: e.data?.summary ?? '' }], source: { kind: 'custom', customType: 'context_fold' } };
            return undefined;
          },
          append(type, data, opts = {}) {
            const ev = { seq: ++seq, type, data };
            events.push(ev);
            if (opts?.surfaceOp === 'append') surface.nodes.push(ev.seq);
            else if (opts?.surfaceOp?.op === 'replace') {
              const i = surface.nodes.indexOf(opts.surfaceOp.startSeq);
              const j = surface.nodes.indexOf(opts.surfaceOp.endSeq);
              if (i >= 0 && j >= i) {
                surface.nodes.splice(i, j - i + 1, ev.seq);
                surface.replaceGeneration += 1;
              }
            }
            return ev;
          },
        };
        const f = session.append(
          'user/message',
          {
            id: randomUUID(),
            role: 'user',
            content: [
              { type: 'text', text: 'Preamble\n\n<compacted-summary>' },
              { type: 'text', text: '<bili-snapshot v1 conv="conv-abc" seq="1" blocks="b1+b2" />\n\nExternal fold notes preserving port=8080.' },
              { type: 'text', text: '</compacted-summary>' },
            ],
            source: { kind: 'compact-checkpoint', compactionId: 'bili-1' },
          },
          { surfaceOp: 'append' },
        );
        const u = session.append(
          'user/message',
          { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Follow up after fold.' }, { type: 'file', attachment: missingFileRef }], source: { kind: 'user' } },
          { surfaceOp: 'append' },
        );
        const a = session.append(
          'assistant/message',
          { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Acknowledged. ' + 'detail '.repeat(1400) }] }, stream: [] },
          { surfaceOp: 'append' },
        );
        return { session, f, u, a };
      };

      const { session: sChatFold } = makeFoldSession('sess-fold-chat');
      const detChat = detectBiliSession(sChatFold);
      const chatPlan = buildBiliMigrationPlan(sChatFold, detChat, { historyToolsAvailable: false });
      assert.ok(!chatPlan.normalizedSummaryText.includes('history_search'));
      assert.ok(!chatPlan.normalizedSummaryText.includes('history_read'));
      assert.ok(chatPlan.normalizedSummaryText.includes('External fold notes preserving port=8080.'));

      const adoptCfg = resolveConfig({ archiveDir: join(root, 'arch-adopt'), storageDir: join(root, 'state-adopt'), archiveEnabled: false, language: 'en', sessionMemoryMode: 'off' }).config;
      const makeAdoptEngine = (tokenTotal) => {
        const eng = new WeaveCompactionEngine(
          makeBaseCtx(baseV2Summary, (s) => ({
            surfaceTokens: tokenTotal,
            totalTokens: tokenTotal,
            nodes: s.surface.nodes.map((seq, i) => ({ seq, tokens: i === 0 ? Math.max(1, tokenTotal - (s.surface.nodes.length - 1)) : 1 })),
          })),
          adoptCfg,
        );
        eng.historyToolsAvailable = false;
        return eng;
      };
      const backupStub = { backupId: 'bk-1', backupPath: join(root, 'bk') };

      const { session: sAdoptCal } = makeFoldSession('sess-fold-cal');
      const calAdoptPlan = buildBiliMigrationPlan(sAdoptCal, detectBiliSession(sAdoptCal), { historyToolsAvailable: false });
      calAdoptPlan.surfaceRangeSeqs = [...sAdoptCal.surface.nodes];
      calAdoptPlan.startSeq = calAdoptPlan.surfaceRangeSeqs[0];
      calAdoptPlan.endSeq = calAdoptPlan.surfaceRangeSeqs.at(-1);
      const calAdoptEngine = makeAdoptEngine(5000);
      await calAdoptEngine._measure(sAdoptCal);
      const calAdoptRes = await calAdoptEngine._adoptBiliFoldSpan(sAdoptCal, { session: sAdoptCal }, calAdoptPlan, backupStub, new AbortController().signal, {
        missingFileAttachments: [],
      });
      const calAdoptCpTokens = calAdoptEngine._estimateCheckpointTokens(sAdoptCal.eventAt(calAdoptRes.replacementSeq).data.content);
      const longFoldMissingRef = {
        ...missingFileRef,
        name: `C:\\Users\\bob\\Desktop\\${'very-long-confidential-fold-spec-'.repeat(3)}.pdf`,
      };

      const longFoldMissingRef2 = {
        ...missingFileRef,
        attachmentId: `sha256:${'e'.repeat(64)}`,
        name: `C:\\Users\\bob\\Desktop\\${'second-confidential-fold-spec-'.repeat(3)}.pdf`,
      };

      const { session: sAdoptFit } = makeFoldSession('sess-fold-fit');
      const fitDet = detectBiliSession(sAdoptFit);
      const fitPlan = buildBiliMigrationPlan(sAdoptFit, fitDet, { historyToolsAvailable: false });
      fitPlan.surfaceRangeSeqs = [...sAdoptFit.surface.nodes];
      fitPlan.startSeq = fitPlan.surfaceRangeSeqs[0];
      fitPlan.endSeq = fitPlan.surfaceRangeSeqs.at(-1);
      const fitAdoptEngine = makeAdoptEngine(calAdoptCpTokens + 55);
      await fitAdoptEngine._measure(sAdoptFit);
      const fitRes = await fitAdoptEngine._adoptBiliFoldSpan(sAdoptFit, { session: sAdoptFit }, fitPlan, backupStub, new AbortController().signal, {
        missingFileAttachments: [longFoldMissingRef, longFoldMissingRef2],
      });
      assert.ok(fitRes.shadowedTokenCount > 0);
      const adoptedEv = sAdoptFit.eventAt(fitRes.replacementSeq);
      const adoptedText = blocksToText(adoptedEv.data.content);
      assert.ok(!adoptedText.includes('history_read'), 'adopt checkpoint with historyToolsAvailable=false must omit history_read');
      assert.ok(!adoptedText.includes('history_search'), 'adopt checkpoint with historyToolsAvailable=false must omit history_search');
      assert.ok(adoptedText.includes('2 historical file attachment(s) were missing'), `tight token ceiling degrades adopt missing notice to compact form, got: ${adoptedText}`);

      const { session: sAdoptFail } = makeFoldSession('sess-fold-fail');
      const failDet = detectBiliSession(sAdoptFail);
      const failPlan = buildBiliMigrationPlan(sAdoptFail, failDet, { historyToolsAvailable: false });
      failPlan.surfaceRangeSeqs = [...sAdoptFail.surface.nodes];
      failPlan.startSeq = failPlan.surfaceRangeSeqs[0];
      failPlan.endSeq = failPlan.surfaceRangeSeqs.at(-1);
      const failAdoptEngine = makeAdoptEngine(calAdoptCpTokens + 15);
      await failAdoptEngine._measure(sAdoptFail);
      await assert.rejects(
        () => failAdoptEngine._adoptBiliFoldSpan(sAdoptFail, { session: sAdoptFail }, failPlan, backupStub, new AbortController().signal, {
          missingFileAttachments: [missingFileRef],
        }),
        (err) => err?.code === 'SUMMARY_NOT_SMALLER',
      );
    }

    // 3. P2-3: buildSpanCheckpoint skipReinject/skipDiskLiveness saves tight span & continuation trims active-workspace-files tail
    {
      const wsDir = join(root, 'ws-reinject');
      await mkdir(wsDir, { recursive: true });
      const activeFile = join(wsDir, 'notes.txt');
      await writeFile(activeFile, 'workspace active line\n'.repeat(60), 'utf8');

      const reinjectSummary = EN_V2_SECTION_TITLES.map(
        (t, i) => `## ${i + 1}. ${t}\n${i === 3 ? '[filled by engine]' : i === 2 ? `Edited ${activeFile} cleanly.` : 'Keep rule R84.'}`,
      ).join('\n\n');
      const { session: sTrim, u: tU, a: tA } = makeSession('sess-trim-reinject', { cwd: wsDir, assistantRepeat: 2000, withOpenTurn: true, closeTurn: false });
      sTrim.append('assistant/message', {
        turn: 1,
        step: 2,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-ws-trim', name: 'write_file', arguments: JSON.stringify({ file_path: activeFile }) }] },
        stream: [],
      }, { surfaceOp: 'append' });
      sTrim.append('tool/result', {
        turn: 1,
        step: 2,
        message: { role: 'toolResult', toolCallId: 'tc-ws-trim', content: [{ type: 'text', text: `wrote ${activeFile}` }], source: { kind: 'tool-result', callId: 'tc-ws-trim' } },
      }, { surfaceOp: 'append' });
      sTrim.append('turn/end', { turn: 1, reason: 'completed' });
      sTrim.append('turn/start', { turn: 2 });
      sTrim.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Tail.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      sTrim.append('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [] }, { surfaceOp: 'append' });
      sTrim.append('turn/end', { turn: 2, reason: 'completed' });

      const trimCfg = resolveConfig({
        archiveDir: join(root, 'arch-trim'),
        storageDir: join(root, 'state-trim'),
        archiveEnabled: true,
        language: 'en',
        preserveRecentMessages: 0,
        preserveRecentUserTokens: 0,
        maxSummaryTokens: 1024,
        headroomTokens: 512,
        auditEnabled: false,
        offloadImages: false,
        observationMaskingEnabled: false,
        snipEnabled: false,
        proactiveEnabled: false,
        continuationEnabled: false,
        postCompactReinjectEnabled: true,
        sessionMemoryMode: 'off',
        summarizationProvider: 'p',
        summarizationModel: 'm',
      }).config;

      const probeEngine = new WeaveCompactionEngine(makeBaseCtx(reinjectSummary), trimCfg);
      probeEngine.historyToolsAvailable = false;
      const withReinjectBlocks = buildSpanCheckpointWithMetadata(probeEngine, {
        session: sTrim,
        shadowedSeqs: [tU.seq, tA.seq],
        policy: trimCfg,
        compactionId: 'cmp-reinject-1',
        summaryBlocks: [{ type: 'text', text: reinjectSummary }],
        summaryText: reinjectSummary,
        preserved: [{ seq: tU.seq, role: 'user', text: 'Keep rule R84.' }],
        workReport: null,
        progress: { facts: [], scope: 'span' },
        archivedFiles: [activeFile],
        shadowedTokenCount: 5000,
        shadowedCanonicalBytes: 999999,
      });
      const withoutReinjectBlocks = buildSpanCheckpointWithMetadata(probeEngine, {
        session: sTrim,
        shadowedSeqs: [tU.seq, tA.seq],
        policy: trimCfg,
        compactionId: 'cmp-reinject-2',
        summaryBlocks: [{ type: 'text', text: reinjectSummary }],
        summaryText: reinjectSummary,
        preserved: [{ seq: tU.seq, role: 'user', text: 'Keep rule R84.' }],
        workReport: null,
        progress: { facts: [], scope: 'span' },
        archivedFiles: [activeFile],
        shadowedTokenCount: 5000,
        shadowedCanonicalBytes: 999999,
        skipReinject: true,
        skipDiskLiveness: true,
      });
      const withReinjectWithCompact = probeEngine._estimateCheckpointTokens(
        appendMissingFileNoticeToCheckpointBlocks(withReinjectBlocks, [missingFileRef], { compact: true }),
      );
      const withoutReinjectWithFull = probeEngine._estimateCheckpointTokens(
        appendMissingFileNoticeToCheckpointBlocks(withoutReinjectBlocks, [missingFileRef], { compact: false }),
      );
      assert.ok(withReinjectWithCompact > withoutReinjectWithFull, 'dropping optional reinject tail saves tokens');
      const targetMidTokens = Math.floor((withoutReinjectWithFull + withReinjectWithCompact) / 2);

      const trimEngine = new WeaveCompactionEngine(
        makeBaseCtx(reinjectSummary, (s) => ({
          surfaceTokens: s.surface.nodes.length * 600,
          totalTokens: s.surface.nodes.length * 600,
          nodes: s.surface.nodes.map((seq, idx) => ({
            seq,
            tokens: idx === s.surface.nodes.length - 1 ? 600 : seq === tU.seq ? 10 : seq === tA.seq ? Math.max(10, targetMidTokens - 25) : 5,
          })),
        })),
        trimCfg,
      );
      trimEngine.historyToolsAvailable = false;
      trimEngine.archive.attachments = missingOnlyAttachments;
      const trimRes = await trimEngine.compactNow({ session: sTrim, runMaintenance: async (fn) => fn(new AbortController().signal) }, new AbortController().signal, 'cmd-trim');
      const trimmedText = blocksToText(trimRes.summary);
      assert.ok(trimmedText.includes('<missing-file-attachments>'), 'trimmed span keeps missing file notice');
      assert.ok(!trimmedText.includes('<active-workspace-files'), 'buildSpanCheckpoint drops active-workspace-files via skipReinject to save span');
      const trimSnap = trimEngine.progressTracker.snapshot(sTrim.id);
      assert.equal(trimSnap.reinjectFiles, 0, 'P2-4 normal trimmed span resets progressTracker reinjectFiles to 0');
      assert.equal(trimSnap.reinjectBytes, 0, 'P2-4 normal trimmed span resets progressTracker reinjectBytes to 0');
      assert.ok(trimSnap.effectiveReinjectMaxBytes > 0, 'P2-4 normal trimmed span preserves effectiveReinjectMaxBytes');

      const makeContReinjectSess = (sid, withMissingFile) => {
        const { session: s, u } = makeSession(sid, { cwd: wsDir, assistantRepeat: 2500, withFile: withMissingFile, withOpenTurn: true, closeTurn: false });
        s.append('assistant/message', {
          turn: 1,
          step: 2,
          message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-ws-cont', name: 'write_file', arguments: JSON.stringify({ file_path: activeFile }) }] },
          stream: [],
        }, { surfaceOp: 'append' });
        s.append('tool/result', {
          turn: 1,
          step: 2,
          message: { role: 'toolResult', toolCallId: 'tc-ws-cont', content: [{ type: 'text', text: `wrote ${activeFile}` }], source: { kind: 'tool-result', callId: 'tc-ws-cont' } },
        }, { surfaceOp: 'append' });
        const aEnd = s.append('assistant/message', { turn: 1, step: 3, message: { role: 'assistant', content: [{ type: 'text', text: 'Done phase 1.' }] }, stream: [] }, { surfaceOp: 'append' });
        s.append('turn/end', { turn: 1, reason: 'completed' });
        s.append('turn/start', { turn: 2 });
        s.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Tail.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
        s.append('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, stream: [] }, { surfaceOp: 'append' });
        s.append('turn/end', { turn: 2, reason: 'completed' });
        return { session: s, u, aEnd };
      };
      const makeContCalBody = (padLen) =>
        `## Goal\nEdit ${activeFile}.\n\n## State\nKept verified note in ${activeFile}. ${'k'.repeat(padLen)}\n\n## Next\nContinue.\n\n## Uncertain\nNone.`;
      let ctChosenPad = 5600;
      let ctCalBytes = 0;
      for (let nPad = 4000; nPad <= 5600; nPad += 100) {
        const contTrimCalEngine = new WeaveCompactionEngine(makeBaseCtx(makeContCalBody(nPad)), resolveConfig({
          ...trimCfg,
          archiveDir: join(root, `arch-cont-trim-cal-${nPad}`),
          storageDir: join(root, `state-cont-trim-cal-${nPad}`),
          continuationEnabled: true,
          continuationMaxBytes: 8192,
          continuationMemoryBytes: 8192,
          maxSummaryTokens: 4096,
        }).config);
        contTrimCalEngine.historyToolsAvailable = true;
        const { session: sCtCal, u: ctu0, aEnd: cta0 } = makeContReinjectSess(`sess-cont-trim-cal-${nPad}`, false);
        try {
          const ctCalRes = await contTrimCalEngine._compactRegionCore(
            ctu0.seq,
            cta0.seq,
            { session: sCtCal, runMaintenance: async (fn) => fn(new AbortController().signal) },
            new AbortController().signal,
            { manual: true, policy: contTrimCalEngine.config, continuation: true, continuationBudgetTokens: 8192 },
          );
          const b = ctCalRes.continuation?.checkpointBytes ?? Buffer.byteLength(blocksToText(ctCalRes.summary), 'utf8');
          if (blocksToText(ctCalRes.summary).includes('<active-workspace-files') && b >= 8060 && b <= 8160) {
            ctChosenPad = nPad;
            ctCalBytes = b;
            break;
          }
          if (blocksToText(ctCalRes.summary).includes('<active-workspace-files') && b > ctCalBytes && b <= 8160) {
            ctChosenPad = nPad;
            ctCalBytes = b;
          }
        } catch {
          break;
        }
      }
      assert.ok(ctCalBytes >= 8060 && ctCalBytes <= 8160, `calibrated reinject continuation bytes ${ctCalBytes} should sit in 8060..8160`);

      const { session: sContTrim, u: ctU, aEnd: ctA } = makeContReinjectSess('sess-cont-trim-reinject', true);
      const contTrimEngine = new WeaveCompactionEngine(makeBaseCtx(makeContCalBody(ctChosenPad)), resolveConfig({
        ...trimCfg,
        archiveDir: join(root, 'arch-cont-trim'),
        storageDir: join(root, 'state-cont-trim'),
        continuationEnabled: true,
        continuationMaxBytes: 8192,
        continuationMemoryBytes: 8192,
        maxSummaryTokens: 4096,
      }).config);
      contTrimEngine.historyToolsAvailable = true;
      contTrimEngine.archive.attachments = missingOnlyAttachments;
      const ctRes = await contTrimEngine._compactRegionCore(
        ctU.seq,
        ctA.seq,
        { session: sContTrim, runMaintenance: async (fn) => fn(new AbortController().signal) },
        new AbortController().signal,
        { manual: true, policy: contTrimEngine.config, continuation: true, continuationBudgetTokens: 8192 },
      );
      const ctText = blocksToText(ctRes.summary);
      assert.ok(ctText.includes('<missing-file-attachments>'), 'continuation preserves missing file notice after trimming reinject tail');
      assert.ok(!ctText.includes('<active-workspace-files'), 'continuation drops optional reinject tail via rebuildWithoutOptionalTails');
      assert.ok((ctRes.continuation?.checkpointBytes ?? Buffer.byteLength(ctText, 'utf8')) <= 8192);
    }

    // 4. P2-4: real planSnip -> commitSnip persists source.missingFileAttachments -> follow-up /compact --all inherits & dedupes
    {
      const snipArch = new CompactionArchive({ root: join(root, 'arch-snip-e2e') });
      snipArch.attachments = missingOnlyAttachments;
      const events = [];
      const surface = { nodes: [], replaceGeneration: 0 };
      const sSnipAll = {
        id: 'sess-snip-to-all',
        surface,
        get seq() { return events.length; },
        eventAt: (q) => events[q],
        snapshotEvents: () => [...events],
        deriveEventMessage: (e) => (e?.type === 'user/message' ? e.data : e?.type === 'tool/result' ? e.data?.message : e?.data?.message),
        append(type, data, opts = {}) {
          const ev = { seq: events.length, type, data };
          events.push(ev);
          if (opts?.surfaceOp === 'append') surface.nodes.push(ev.seq);
          else if (opts?.surfaceOp?.op === 'replace') {
            const i = surface.nodes.indexOf(opts.surfaceOp.startSeq);
            const j = surface.nodes.indexOf(opts.surfaceOp.endSeq);
            if (i >= 0 && j >= i) {
              surface.nodes.splice(i, j - i + 1, ev.seq);
              surface.replaceGeneration += 1;
            }
          }
          return ev;
        },
      };
      sSnipAll.append('turn/start', { turn: 1 });
      sSnipAll.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Run bash.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      sSnipAll.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-s1', name: 'bash', arguments: '{}' }] }, stream: [] }, { surfaceOp: 'append' });
      sSnipAll.append('tool/result', {
        turn: 1,
        step: 1,
        message: { role: 'toolResult', toolCallId: 'tc-s1', content: [{ type: 'text', text: 'out '.repeat(900) }, { type: 'file', attachment: missingFileRef }], source: { kind: 'tool-result', callId: 'tc-s1' } },
      }, { surfaceOp: 'append' });
      sSnipAll.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done step 1. ' + 'tail '.repeat(600) }] }, stream: [] }, { surfaceOp: 'append' });
      sSnipAll.append('turn/end', { turn: 1, reason: 'completed' });
      sSnipAll.append('turn/start', { turn: 2 });
      sSnipAll.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Turn 2.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      sSnipAll.append('assistant/message', { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 2 done. ' + 'work '.repeat(1200) }] }, stream: [] }, { surfaceOp: 'append' });
      sSnipAll.append('turn/end', { turn: 2, reason: 'completed' });
      sSnipAll.append('turn/start', { turn: 3 });

      const snipPlan = planSnip(
        sSnipAll,
        {
          totalTokens: 5000,
          nodes: sSnipAll.surface.nodes.map((q) => ({ seq: q, tokens: 800 })),
        },
        { keepRecentTurns: 1, keepRecentTokens: 100, minSavingsTokens: 100, compactionIdPrefix: 'cmp-snip-plan' },
      );
      assert.ok(snipPlan && snipPlan.spans.length >= 1, 'planSnip selects span with missing file');
      const snipCommitted = await commitSnip({ session: sSnipAll, plan: snipPlan, archive: snipArch });
      assert.equal(snipCommitted.skippedMissingFilesCount, 1);
      const stubSeq = snipCommitted.stubSeqs[0];
      assert.equal(sSnipAll.eventAt(stubSeq).data.source.missingFileAttachments.length, 1);
      sSnipAll.append('turn/end', { turn: 3, reason: 'completed' });

      const followAllEngine = new WeaveCompactionEngine(makeBaseCtx(baseContSummary), resolveConfig({
        archiveDir: join(root, 'arch-snip-e2e'),
        storageDir: join(root, 'state-snip-e2e'),
        archiveEnabled: true,
        continuationEnabled: false,
        language: 'en',
        preserveRecentMessages: 0,
        preserveRecentUserTokens: 0,
        maxSummaryTokens: 512,
        auditEnabled: false,
        offloadImages: false,
        sessionMemoryMode: 'off',
        summarizationProvider: 'p',
        summarizationModel: 'm',
      }).config);
      followAllEngine.historyToolsAvailable = true;
      followAllEngine.archive.attachments = missingOnlyAttachments;
      const allRes = await followAllEngine.compactNow({ session: sSnipAll, runMaintenance: async (fn) => fn(new AbortController().signal) }, new AbortController().signal, 'cmd-snip-all', '--all');
      assert.equal(allRes.skippedMissingFilesCount, 1, '/compact --all inherits missing file metadata from snipped checkpoint');
      assert.ok(blocksToText(allRes.summary).includes('<missing-file-attachments>'));
    }

    // 5. P2-8: planObservationMask -> commitObservationMask 550B/600B cap & follow-up full compaction
    {
      const { session: sObsOver } = makeSession('sess-obs-over', { withFile: false, closeTurn: false });
      const tcO = sObsOver.append('tool/call', { callId: 'c-o1', name: 'bash', arguments: '{}' });
      const trO = sObsOver.append('tool/result', {
        turn: 1,
        step: 1,
        message: { role: 'toolResult', toolCallId: 'c-o1', content: [{ type: 'text', text: 'line '.repeat(1200) }, { type: 'file', attachment: missingFileRef }], source: { kind: 'tool-result', callId: 'c-o1' } },
      }, { surfaceOp: 'append', sourceEventSeqs: [tcO.seq] });
      const overPlan = planObservationMask(
        sObsOver,
        { nodes: sObsOver.surface.nodes.map((q) => ({ seq: q, tokens: 1200 })) },
        10,
        { compactionId: 'cmp-obs-over', thresholdChars: 1000, headChars: 260, tailChars: 260, onlySeqs: new Set([trO.seq]) },
      );
      assert.ok(overPlan && overPlan.targets.length === 1);
      const overArch = new CompactionArchive({ root: join(root, 'arch-obs-over') });
      overArch.attachments = missingOnlyAttachments;
      const overRes = await commitObservationMask({ session: sObsOver, plan: overPlan, archive: overArch });
      assert.equal(overRes, null, 'observation-mask skips entry exceeding 550B/600B missing-file cap & cleans archive');
      assert.equal((await overArch.listSpans(sObsOver.id)).length, 0);

      const { session: sObsOk } = makeSession('sess-obs-ok', { withFile: false, closeTurn: false });
      const tcK = sObsOk.append('assistant/message', {
        turn: 1,
        step: 2,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-o2', name: 'bash', arguments: '{}' }] },
        stream: [],
      }, { surfaceOp: 'append' });
      const trK = sObsOk.append('tool/result', {
        turn: 1,
        step: 1,
        message: { role: 'toolResult', toolCallId: 'c-o2', content: [{ type: 'text', text: 'line '.repeat(1200) }, { type: 'file', attachment: missingFileRef }], source: { kind: 'tool-result', callId: 'c-o2' } },
      }, { surfaceOp: 'append', sourceEventSeqs: [tcK.seq] });
      // 5a. Standalone commitObservationMask boundary check (explicitly constructed nextContent hits 652B full vs 539B short cap)
      const okPlan = planObservationMask(
        sObsOk,
        { nodes: sObsOk.surface.nodes.map((q) => ({ seq: q, tokens: 1200 })) },
        10,
        { compactionId: 'cmp-obs-ok', thresholdChars: 1000, headChars: 20, tailChars: 20, onlySeqs: new Set([trK.seq]) },
      );
      okPlan.targets[0].nextContent = [{ type: 'text', text: '[ok-mask ' + 'm'.repeat(120) + ']' }, { type: 'file', attachment: missingFileRef }];
      const okArch = new CompactionArchive({ root: join(root, 'arch-obs-ok') });
      okArch.attachments = missingOnlyAttachments;
      const okMaskRes = await commitObservationMask({ session: sObsOk, plan: okPlan, archive: okArch });
      assert.ok(okMaskRes && okMaskRes.skippedMissingFilesCount === 1);
      const maskedTr = sObsOk.eventAt(sObsOk.surface.nodes.find((q) => sObsOk.eventAt(q)?.type === 'tool/result'));
      assert.ok(blocksToText(maskedTr.data.message.content).includes('[Note: 1 file attachment(s) missing before archiving]'));

      sObsOk.append('turn/end', { turn: 1, reason: 'completed' });
      const okEngine = new WeaveCompactionEngine(makeBaseCtx(baseContSummary), resolveConfig({
        archiveDir: join(root, 'arch-obs-ok'),
        storageDir: join(root, 'state-obs-ok'),
        archiveEnabled: true,
        continuationEnabled: false,
        language: 'en',
        preserveRecentMessages: 0,
        preserveRecentUserTokens: 0,
        maxSummaryTokens: 512,
        auditEnabled: false,
        offloadImages: false,
        sessionMemoryMode: 'off',
        summarizationProvider: 'p',
        summarizationModel: 'm',
      }).config);
      okEngine.historyToolsAvailable = true;
      okEngine.archive.attachments = missingOnlyAttachments;
      const fullAfterMask = await okEngine.compactNow({ session: sObsOk, runMaintenance: async (fn) => fn(new AbortController().signal) }, new AbortController().signal, 'cmd-obs-all', '--all');
      assert.equal(fullAfterMask.skippedMissingFilesCount, 1);
      assert.ok(blocksToText(fullAfterMask.summary).includes('<missing-file-attachments>'));

      // 5b. Unmodified production planObservationMask -> commitObservationMask (no manual nextContent rewrite)
      const { session: sProdOver } = makeSession('sess-obs-prod-over', { withFile: false, closeTurn: false });
      const tcPO = sProdOver.append('assistant/message', {
        turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-po', name: 'bash', arguments: '{}' }] }, stream: [],
      }, { surfaceOp: 'append' });
      const trPO = sProdOver.append('tool/result', {
        turn: 1,
        step: 2,
        message: { role: 'toolResult', toolCallId: 'c-po', content: [{ type: 'text', text: 'line '.repeat(1200) }, { type: 'file', attachment: missingFileRef }], source: { kind: 'tool-result', callId: 'c-po' } },
      }, { surfaceOp: 'append', sourceEventSeqs: [tcPO.seq] });
      const prodOverPlan = planObservationMask(
        sProdOver,
        { nodes: sProdOver.surface.nodes.map((q) => ({ seq: q, tokens: 1200 })) },
        10,
        { compactionId: 'cmp-obs-po', thresholdChars: 1000, headChars: 20, tailChars: 20, onlySeqs: new Set([trPO.seq]) },
      );
      assert.ok(prodOverPlan && prodOverPlan.targets.length === 1);
      const prodOverArch = new CompactionArchive({ root: join(root, 'arch-obs-prod-over') });
      prodOverArch.attachments = missingOnlyAttachments;
      const prodOverRes = await commitObservationMask({ session: sProdOver, plan: prodOverPlan, archive: prodOverArch });
      assert.equal(prodOverRes, null, 'unmodified production plan exceeding 550B/600B cap is skipped & archive cleaned');
      assert.equal((await prodOverArch.listSpans(sProdOver.id)).length, 0);

      // Concise attachment + zero head/tail keeps unmodified production stub + short missing notice within 550B/600B
      const conciseMissingRef = {
        attachmentId: `sha256:${fileDigest}`,
        mediaType: 'application/pdf',
        bytes: fileBytes.length,
        name: 'a.pdf',
      };
      const { session: sProdOk } = makeSession('sess-obs-prod-ok', { withFile: false, closeTurn: false });
      const tcPK = sProdOk.append('assistant/message', {
        turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c-pk', name: 'bash', arguments: '{}' }] }, stream: [],
      }, { surfaceOp: 'append' });
      const trPK = sProdOk.append('tool/result', {
        turn: 1,
        step: 2,
        message: { role: 'toolResult', toolCallId: 'c-pk', content: [{ type: 'text', text: 'line '.repeat(1200) }, { type: 'file', attachment: conciseMissingRef }], source: { kind: 'tool-result', callId: 'c-pk' } },
      }, { surfaceOp: 'append', sourceEventSeqs: [tcPK.seq] });
      const prodOkPlan = planObservationMask(
        sProdOk,
        { nodes: sProdOk.surface.nodes.map((q) => ({ seq: q, tokens: 1200 })) },
        10,
        { compactionId: 'cmp-obs-pk', thresholdChars: 1000, headChars: 0, tailChars: 0, onlySeqs: new Set([trPK.seq]) },
      );
      assert.ok(prodOkPlan && prodOkPlan.targets.length === 1);
      const prodOkArch = new CompactionArchive({ root: join(root, 'arch-obs-prod-ok') });
      prodOkArch.attachments = missingOnlyAttachments;
      const prodOkRes = await commitObservationMask({ session: sProdOk, plan: prodOkPlan, archive: prodOkArch });
      assert.ok(prodOkRes && prodOkRes.skippedMissingFilesCount === 1, 'unmodified production plan within 550B/600B succeeds');
      const prodMaskedTr = sProdOk.eventAt(sProdOk.surface.nodes.find((q) => sProdOk.eventAt(q)?.type === 'tool/result'));
      assert.ok(blocksToText(prodMaskedTr.data.message.content).includes('missing before archiving'));
    }

    // 6. P2-5: /compact resume error path still reports partialCommit missing files
    {
      const resumeErrCmd = decorateCompactCommand(
        { name: 'compact', handler: async () => ({ kind: 'success', text: 'host' }) },
        {
          resumeCompactionFor: async () => {
            throw Object.assign(new Error('partial resume interrupt'), {
              code: 'commit',
              partialCommit: true,
              committedChunks: 1,
              skippedMissingFilesCount: 2,
            });
          },
        },
      );
      const resErrOut = await resumeErrCmd.handler({ agent: { session: { id: 's-res-err' } }, commandId: 'cmd-re', rawArgs: 'resume', signal: new AbortController().signal });
      assert.equal(resErrOut.kind, 'error');
      assert.ok(resErrOut.text.includes('已跳过 2 个宿主存储中已缺失的历史文件附件（已在检查点提醒 AI 原文件丢失）'));
    }

    // 7. P2-7: proxy-raw-rolling migration preserves missing file counts (both normal & unshrinkable tail)
    {
      const rawLogs = new Map();
      const makeRawBiliSess = async (sid) => {
        const events = [];
        const surface = { nodes: [], replaceGeneration: 0 };
        const lp = join(root, `${sid}.jsonl`);
        await writeFile(lp, JSON.stringify({ id: sid }) + '\n', 'utf8');
        rawLogs.set(sid, lp);
        const session = {
          id: sid,
          header: { id: sid },
          location: { kind: 'jsonl', path: lp },
          surface,
          get seq() { return events.length; },
          eventAt: (q) => events[q],
          snapshotEvents: () => [...events],
          deriveEventMessage(e) {
            if (!e) return undefined;
            if (e.type === 'user/message') return e.data;
            if (e.type === 'assistant/message' || e.type === 'system/message') return e.data?.message;
            if (e.type === 'tool/result') return e.data?.message;
            return undefined;
          },
          append(type, data, opts = {}) {
            const ev = { seq: events.length, type, data };
            events.push(ev);
            if (opts?.surfaceOp === 'append') surface.nodes.push(ev.seq);
            else if (opts?.surfaceOp?.op === 'replace') {
              const i = surface.nodes.indexOf(opts.surfaceOp.startSeq);
              const j = surface.nodes.indexOf(opts.surfaceOp.endSeq);
              if (i >= 0 && j >= i) {
                surface.nodes.splice(i, j - i + 1, ev.seq);
                surface.replaceGeneration += 1;
              }
            }
            return ev;
          },
        };
        session.append('system/message', { turn: 0, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'System.' }] } }, { surfaceOp: 'append' });
        session.append('turn/start', { turn: 1 });
        session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Keep rule R84.' }, { type: 'file', attachment: missingFileRef }], source: { kind: 'user' } }, { surfaceOp: 'append' });
        session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'b1', name: 'acp_status', arguments: '{}' }] }, stream: [] }, { surfaceOp: 'append' });
        session.append('tool/result', { turn: 1, step: 1, message: { role: 'toolResult', toolCallId: 'b1', content: [{ type: 'text', text: '[ACP] active=true\n' + 'status '.repeat(600) }], source: { kind: 'tool-result', callId: 'b1' } } }, { surfaceOp: 'append' });
        session.append('assistant/message', { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Done ' + 'detail '.repeat(800) }] }, stream: [] }, { surfaceOp: 'append' });
        session.append('turn/end', { turn: 1, reason: 'completed' });
        return session;
      };
      const rawCfg = resolveConfig({
        archiveDir: join(root, 'arch-raw-bili'),
        storageDir: join(root, 'state-raw-bili'),
        archiveEnabled: true,
        continuationEnabled: false,
        language: 'en',
        preserveRecentMessages: 0,
        preserveRecentUserTokens: 0,
        maxSummaryTokens: 512,
        auditEnabled: false,
        offloadImages: false,
        sessionMemoryMode: 'off',
        summarizationProvider: 'p',
        summarizationModel: 'm',
      }).config;
      const makeRawCtx = () => {
        const ctx = makeBaseCtx(baseV2Summary);
        ctx.sessions = {
          flush: async () => {},
          backend: {
            locate: (h) => (rawLogs.has(h?.id) ? { kind: 'jsonl', path: rawLogs.get(h.id) } : null),
            findLog: async (id) => (rawLogs.has(id) ? { sourcePath: rawLogs.get(id), currentPath: rawLogs.get(id) } : null),
            stat: async (id) => (rawLogs.has(id) ? { location: { kind: 'jsonl', path: rawLogs.get(id) } } : null),
          },
        };
        return ctx;
      };
      const rawEngine = new WeaveCompactionEngine(makeRawCtx(), rawCfg);
      rawEngine.historyToolsAvailable = true;
      rawEngine.archive.attachments = missingOnlyAttachments;
      const sRawOk = await makeRawBiliSess('sess-raw-ok');
      const rawMigRes = await rawEngine.migrateBiliSession(sRawOk, {
        logPath: sRawOk.location.path,
        agent: { session: sRawOk, runMaintenance: async (fn) => fn(new AbortController().signal) },
      });
      assert.equal(rawMigRes.skippedMissingFilesCount, 1);
      assert.equal(rawMigRes.missingFileAttachments.length, 1);

      const sRawTail = await makeRawBiliSess('sess-raw-tail');
      const tailEngine = new WeaveCompactionEngine(makeRawCtx(), rawCfg);
      tailEngine.historyToolsAvailable = true;
      tailEngine.archive.attachments = missingOnlyAttachments;
      tailEngine._compactManual = async () => {
        sRawTail.append('user/message', {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: 'rolled checkpoint' }],
          source: { kind: 'compact-checkpoint', compactionId: 'cmp-raw-tail-1', missingFileAttachments: [missingFileRef] },
        }, { surfaceOp: { op: 'replace', startSeq: sRawTail.surface.nodes[1], endSeq: sRawTail.surface.nodes.at(-1) } });
        throw Object.assign(new Error('Current visible history is already minimal relative to preserved requirements; nothing to compact.'), {
          code: 'CONTINUATION_NOT_SMALLER',
          compactionIds: ['cmp-raw-tail-1'],
        });
      };
      const rawTailRes = await tailEngine.migrateBiliSession(sRawTail, {
        logPath: sRawTail.location.path,
        agent: { session: sRawTail, runMaintenance: async (fn) => fn(new AbortController().signal) },
      });
      assert.equal(rawTailRes.skippedMissingFilesCount, 1);
      assert.equal(rawTailRes.missingFileAttachments.length, 1);
    }

    // 8. P2-9: same-length corrupt .blob must NEVER be marked readable by history_read
    {
      const recArch = new CompactionArchive({ root: join(root, 'arch-corrupt-blob') });
      recArch.attachments = missingOnlyAttachments;
      await recArch.writeSpan({
        sessionId: 's-corrupt-rec',
        compactionId: 'cmp-corrupt-rec',
        entries: [{
          seq: 1,
          type: 'user/message',
          role: 'user',
          text: 'Inspect missing attachment',
          blocks: [{ type: 'text', text: 'Inspect missing attachment' }, { type: 'file', attachment: missingFileRef }],
          mediaRefs: [],
        }],
      });
      const blobDir = join(recArch.dirFor('s-corrupt-rec'), 'attachments');
      await mkdir(blobDir, { recursive: true });
      const blobPath = join(blobDir, `${fileDigest}.blob`);
      await writeFile(blobPath, Buffer.alloc(fileBytes.length, 0xaa));
      const corruptRead = await runTool('history_read', recArch, { compactionId: 'cmp-corrupt-rec', seq: 1 }, { session: { id: 's-corrupt-rec' } });
      assert.ok(!corruptRead.includes('recovered locally; readable'), 'same-length corrupt blob must never be marked readable');
      assert.ok(corruptRead.includes('binary unavailable'));
      await writeFile(blobPath, fileBytes);
      const validRead = await runTool('history_read', recArch, { compactionId: 'cmp-corrupt-rec', seq: 1 }, { session: { id: 's-corrupt-rec' } });
      assert.ok(validRead.includes('status=missing-at-compaction (recovered locally; readable)'));
    }

    // 9. P2-10: abort during _touchIndex cleans up archive & index and clears _lastWriteMissingFiles
    {
      const abortArch = new CompactionArchive({ root: join(root, 'arch-abort-index') });
      abortArch.attachments = missingOnlyAttachments;
      const ac = new AbortController();
      const origTouchIndex = abortArch._touchIndex.bind(abortArch);
      abortArch._touchIndex = async (...args) => {
        const res = await origTouchIndex(...args);
        ac.abort(new DOMException('aborted during _touchIndex', 'AbortError'));
        return res;
      };
      await assert.rejects(
        () => abortArch.writeSpan({
          sessionId: 's-abort-idx',
          compactionId: 'cmp-abort-idx',
          entries: [{ seq: 1, type: 'user/message', role: 'user', text: 'x', blocks: [{ type: 'text', text: 'x' }, { type: 'file', attachment: missingFileRef }], mediaRefs: [] }],
          signal: ac.signal,
        }),
        (err) => err?.name === 'AbortError',
      );
      assert.equal(abortArch.consumeLastWriteMissingFiles('s-abort-idx', 'cmp-abort-idx').length, 0);
      assert.equal((await abortArch.listSpans('s-abort-idx')).length, 0);
    }

    // 10. Header pushes serialized payload over maxDecompressedBytes (body fits alone, header+body exceeds)
    {
      const probeArch = new CompactionArchive({ root: join(root, 'arch-hdr-probe') });
      probeArch.attachments = missingOnlyAttachments;
      const sampleEntry = { seq: 1, type: 'user/message', role: 'user', text: 'body text '.repeat(40), blocks: [{ type: 'text', text: 'body text '.repeat(40) }, { type: 'file', attachment: missingFileRef }], mediaRefs: [] };
      const probePath = await probeArch.writeSpan({ sessionId: 's-hdr-p', compactionId: 'cmp-hdr-p', entries: [sampleEntry] });
      const decompLines = (await zstdDecompress(await readFile(probePath))).toString('utf8').split('\n').filter(Boolean);
      const headerBytes = Buffer.byteLength(decompLines[0] + '\n', 'utf8');
      const bodyBytes = Buffer.byteLength(decompLines[1] + '\n', 'utf8');
      const totalBytes = headerBytes + bodyBytes;
      assert.ok(bodyBytes < totalBytes);
      const tightHdrArch = new CompactionArchive({ root: join(root, 'arch-hdr-tight'), maxDecompressedBytes: bodyBytes + 20 });
      tightHdrArch.attachments = missingOnlyAttachments;
      const tightOut = await tightHdrArch.writeSpan({ sessionId: 's-hdr-tight', compactionId: 'cmp-hdr-tight', entries: [sampleEntry] });
      assert.equal(tightOut, null, 'payload where body fits alone but header+body exceeds maxDecompressedBytes must fail cleanly');
      assert.equal(tightHdrArch.consumeLastWriteMissingFiles('s-hdr-tight', 'cmp-hdr-tight').length, 0);
      assert.equal((await tightHdrArch.listSpans('s-hdr-tight')).length, 0);
    }

    // 11. P2-1: cross-parent/child fork batch history_read isolates recovery status per ownerDir in both [12, 1] and [1, 12] orders
    {
      const runBatchOwnerIsolation = async ({ parentState, childState }) => {
        const tag = `${parentState}-${childState}`;
        const forkArch = new CompactionArchive({ root: join(root, `arch-fork-iso-${tag}`) });
        forkArch.attachments = missingOnlyAttachments;
        const parentOwnerDir = forkArch.dirFor('sess-parent');
        const childOwnerDir = forkArch.dirFor('sess-child');
        await forkArch.writeSpan({
          sessionId: 'sess-parent',
          compactionId: 'cmp-parent-1',
          entries: [{ seq: 1, type: 'user/message', role: 'user', text: 'parent msg', blocks: [{ type: 'text', text: 'parent msg' }, { type: 'file', attachment: missingFileRef }], mediaRefs: [] }],
        });
        await forkArch.writeSpan({
          sessionId: 'sess-child',
          compactionId: 'cmp-child-1',
          entries: [{ seq: 12, type: 'user/message', role: 'user', text: 'child msg', blocks: [{ type: 'text', text: 'child msg' }, { type: 'file', attachment: missingFileRef }], mediaRefs: [] }],
        });
        const setupBlob = async (ownerDir, mode) => {
          if (mode === 'missing') return;
          const dir = join(ownerDir, 'attachments');
          await mkdir(dir, { recursive: true });
          const content = mode === 'readable' ? fileBytes : Buffer.alloc(fileBytes.length, 0xbb);
          await writeFile(join(dir, `${fileDigest}.blob`), content);
        };
        await setupBlob(parentOwnerDir, parentState);
        await setupBlob(childOwnerDir, childState);

        const scopedStore = {
          dirFor: (sid) => forkArch.dirFor(sid),
          listSpansScoped: async () => ({
            localIds: ['cmp-child-1'],
            allIds: ['cmp-child-1', 'cmp-parent-1'],
            spans: [{ compactionId: 'cmp-child-1' }, { compactionId: 'cmp-parent-1' }],
          }),
          findSpanBySeq: async (_sid, seq) => {
            if (seq === 12) {
              const res = await forkArch.readSpan('sess-child', 'cmp-child-1');
              return { found: true, compactionId: 'cmp-child-1', result: { ...res, ownerDir: childOwnerDir }, ownerDir: childOwnerDir, inherited: false };
            }
            return { found: false, unreadable: [] };
          },
          findSpanBySeqScoped: async (_sid, seq) => {
            if (seq === 1) {
              const res = await forkArch.readSpan('sess-parent', 'cmp-parent-1');
              return { found: true, compactionId: 'cmp-parent-1', result: { ...res, ownerDir: parentOwnerDir }, ownerDir: parentOwnerDir, inherited: true };
            }
            if (seq === 12) {
              const res = await forkArch.readSpan('sess-child', 'cmp-child-1');
              return { found: true, compactionId: 'cmp-child-1', result: { ...res, ownerDir: childOwnerDir }, ownerDir: childOwnerDir, inherited: false };
            }
            return { found: false, unreadable: [] };
          },
          verifyAttachment: (ownerDir, ref) => verifyAttachment(ownerDir, ref),
        };

        const assertChunkStatus = (output, seqLabel, state) => {
          const idx = output.indexOf(`[compactionId=${seqLabel === 1 ? 'cmp-parent-1' : 'cmp-child-1'}`);
          assert.ok(idx >= 0, `missing ${seqLabel} chunk in ${output}`);
          const nextIdx = output.indexOf('[compactionId=', idx + 1);
          const chunk = nextIdx >= 0 ? output.slice(idx, nextIdx) : output.slice(idx);
          if (state === 'readable') {
            assert.ok(chunk.includes('status=missing-at-compaction (recovered locally; readable)'), `${tag} seq ${seqLabel} must be readable: ${chunk}`);
          } else if (state === 'corrupt') {
            assert.ok(!chunk.includes('recovered locally; readable'), `${tag} seq ${seqLabel} corrupt must not be readable: ${chunk}`);
            assert.ok(chunk.includes('status=missing-at-compaction (local blob verification failed; binary unavailable)'), `${tag} seq ${seqLabel} corrupt must report binary unavailable: ${chunk}`);
          } else {
            assert.ok(!chunk.includes('recovered locally; readable'), `${tag} seq ${seqLabel} missing must not be readable: ${chunk}`);
            assert.ok(chunk.includes('status=missing-before-compaction (original file deleted from host storage; binary unavailable)'), `${tag} seq ${seqLabel} missing must stay plain missing: ${chunk}`);
          }
        };

        for (const seqsOrder of [[12, 1], [1, 12]]) {
          const batchOut = await runTool(
            'history_read',
            scopedStore,
            { seqs: seqsOrder },
            { session: { id: 'sess-child', header: { id: 'sess-child', forkedFrom: { sessionId: 'sess-parent', seq: 11 } } } },
          );
          assertChunkStatus(batchOut, 1, parentState);
          assertChunkStatus(batchOut, 12, childState);
        }
      };
      await runBatchOwnerIsolation({ parentState: 'missing', childState: 'readable' });
      await runBatchOwnerIsolation({ parentState: 'readable', childState: 'corrupt' });
    }

    // 12. P2-2 + P2-3: default /compact (with host error conversion stripping fields) + /compact -- focus + /compact --all
    // retain missing file notices across both ECONNRESET and maintenanceSignal cancellation
    {
      const expectedNotice = 'Skipped 1 historical file attachment(s) missing from host storage (noted in checkpoint).';
      const makeTwoChunkSession = (sid) => {
        const events = [];
        const surface = { nodes: [], replaceGeneration: 0 };
        const s = {
          id: sid,
          surface,
          get seq() { return events.length; },
          requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
          deriveEventMessage(e) {
            if (!e) return undefined;
            if (e.type === 'user/message') return e.data;
            if (e.type === 'assistant/message') return e.data?.message;
            return undefined;
          },
          eventAt: (q) => events[q],
          snapshotEvents: () => [...events],
          append(type, data, opts = {}) {
            const ev = { seq: events.length, type, data };
            events.push(ev);
            if (opts?.surfaceOp === 'append') surface.nodes.push(ev.seq);
            else if (opts?.surfaceOp?.op === 'replace') {
              const i = surface.nodes.indexOf(opts.surfaceOp.startSeq);
              const j = surface.nodes.indexOf(opts.surfaceOp.endSeq);
              if (i >= 0 && j >= i) {
                surface.nodes.splice(i, j - i + 1, ev.seq);
                surface.replaceGeneration += 1;
              }
            }
            return ev;
          },
        };
        s.append('turn/start', { turn: 1 });
        s.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Keep R1.' }, { type: 'file', attachment: missingFileRef }], source: { kind: 'user' } }, { surfaceOp: 'append' });
        s.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Chunk1 ' + 'alpha '.repeat(2500) }] }, stream: [] }, { surfaceOp: 'append' });
        s.append('turn/end', { turn: 1, reason: 'completed' });
        for (let t = 2; t <= 4; t += 1) {
          s.append('turn/start', { turn: t });
          s.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: `Keep R${t}.` }], source: { kind: 'user' } }, { surfaceOp: 'append' });
          s.append('assistant/message', { turn: t, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: `Chunk${t} ` + 'beta '.repeat(2500) }] }, stream: [] }, { surfaceOp: 'append' });
          s.append('turn/end', { turn: t, reason: 'completed' });
        }
        s.append('turn/start', { turn: 5 });
        s.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Tail R5.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
        s.append('assistant/message', { turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Tail ' + 'omega '.repeat(1200) }] }, stream: [] }, { surfaceOp: 'append' });
        s.append('turn/end', { turn: 5, reason: 'completed' });
        return s;
      };

      const makePartialCmdEngine = (tag, onSecondStreamCall) => {
        let calls = 0;
        const ctx = makeBaseCtx(baseV2Summary, (s) => {
          const nodes = s.surface.nodes.map((seq) => {
            const text = blocksToText(s.deriveEventMessage(s.eventAt(seq))?.content ?? []);
            const tokens = text.includes('Chunk') ? 6500 : text.includes('omega') ? 2000 : 120;
            return { seq, tokens };
          });
          const totalTokens = nodes.reduce((acc, n) => acc + n.tokens, 0);
          return { surfaceTokens: totalTokens, totalTokens, nodes };
        });
        ctx.llm = {
          resolveModelInfo: async () => ({ contextWindow: 40000, defaultMaxTokens: 1024 }),
          async *stream() {
            calls += 1;
            if (calls >= 2) {
              await onSecondStreamCall(calls);
            }
            yield { type: 'text-delta', index: 0, text: baseV2Summary };
            yield { type: 'finish', kind: 'stop', usage: { inputTokens: 80, outputTokens: 40 } };
          },
        };
        const eng = new WeaveCompactionEngine(ctx, resolveConfig({
          archiveDir: join(root, `arch-cmd-${tag}`),
          storageDir: join(root, `state-cmd-${tag}`),
          archiveEnabled: true,
          continuationEnabled: false,
          retainRatio: 0.05,
          language: 'en',
          preserveRecentMessages: 0,
          preserveRecentUserTokens: 0,
          maxSummaryTokens: 512,
          auditEnabled: false,
          offloadImages: false,
          sessionMemoryMode: 'off',
          summarizationProvider: 'p',
          summarizationModel: 'm',
        }).config);
        eng.historyToolsAvailable = true;
        eng.archive.attachments = missingOnlyAttachments;
        return eng;
      };

      // Host dsh-command-compact equivalent wrapper catching ManualCompactionError & returning plain { kind: 'error', text }
      const wrapAsHostCompactCmd = (eng) => decorateCompactCommand(
        {
          name: 'compact',
          handler: async (inv) => {
            try {
              await eng.compactNow(inv.agent, inv.signal, inv.commandId);
              return { kind: 'success', text: 'Compacted.' };
            } catch (err) {
              // Real DSH 0.3.0-rc.4 dsh-command-compact converts ManualCompactionError -> { kind: 'error', text } stripping custom fields
              return { kind: 'error', text: `宿主压缩失败：${err?.message ?? String(err)}` };
            }
          },
        },
        eng,
      );

      // 12a. ECONNRESET on chunk 2 after chunk 1 committed missing file
      {
        const netEngine = makePartialCmdEngine('econnreset', async () => {
          throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        });
        const sNet = makeTwoChunkSession('sess-cmd-econnreset');
        const netCmd = wrapAsHostCompactCmd(netEngine);
        const netRes = await netCmd.handler({
          agent: { session: sNet, runMaintenance: async (fn) => fn(new AbortController().signal) },
          commandId: 'cmd-net-1',
          rawArgs: '',
          signal: new AbortController().signal,
        });
        assert.equal(netRes.kind, 'error');
        assert.ok(netRes.text.includes(expectedNotice), `ECONNRESET default /compact must include missing-file notice, got: ${netRes.text}`);
        assert.equal(netRes.text.indexOf(expectedNotice), netRes.text.lastIndexOf(expectedNotice), 'notice must appear exactly once');
      }

      // 12b. maintenanceSignal aborted on chunk 2 across direct compactNow, default /compact, /compact -- focus, and /compact --all
      {
        const makeMaintRunner = (maintCtrl) => ({
          session: null,
          runMaintenance: async (fn) => fn(maintCtrl.signal),
        });
        const engDirect = makePartialCmdEngine('maint-direct', async () => {});
        const sDirect = makeTwoChunkSession('sess-maint-direct');
        const maintCtrlDirect = new AbortController();
        let streamCallsDirect = 0;
        const origStream = engDirect.ctx.llm.stream;
        engDirect.ctx.llm.stream = async function* (...args) {
          streamCallsDirect += 1;
          if (streamCallsDirect >= 2) {
            maintCtrlDirect.abort(new Error('host maintenance cancelled'));
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          }
          yield* origStream.apply(this, args);
        };
        let directErr = null;
        try {
          await engDirect.compactNow({ session: sDirect, runMaintenance: async (fn) => fn(maintCtrlDirect.signal) }, new AbortController().signal, 'cmd-m-direct');
        } catch (err) {
          directErr = err;
        }
        assert.equal(directErr?.code, 'cancelled');
        assert.equal(directErr?.partialCommit, true);
        assert.equal(directErr?.skippedMissingFilesCount, 1, 'P2-3 cancelled error keeps skippedMissingFilesCount');
        assert.equal(directErr?.missingFileAttachments?.length, 1, 'P2-3 cancelled error keeps missingFileAttachments');

        const runMaintWrapped = async (modeArgs, cmdId) => {
          const mc = new AbortController();
          let c = 0;
          const eng = makePartialCmdEngine(`maint-${cmdId}`, async () => {
            c += 1;
            mc.abort(new Error('maintenance shutdown'));
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          });
          const sess = makeTwoChunkSession(`sess-${cmdId}`);
          const cmd = wrapAsHostCompactCmd(eng);
          return cmd.handler({
            agent: { session: sess, runMaintenance: async (fn) => fn(mc.signal) },
            commandId: cmdId,
            rawArgs: modeArgs,
            signal: new AbortController().signal,
          });
        };

        for (const [args, cid] of [['', 'm-default'], ['-- keep port 8080', 'm-focus'], ['--all', 'm-all']]) {
          const res = await runMaintWrapped(args, cid);
          assert.equal(res.kind, 'error', `${cid} returns error result`);
          assert.ok(res.text.includes(expectedNotice), `${cid} on maintenanceSignal cancel must report missing files, got: ${res.text}`);
          assert.equal(res.text.indexOf(expectedNotice), res.text.lastIndexOf(expectedNotice), `${cid} no duplicate notice`);
        }
      }
    }

    // 13. P2-4: fold-adopt migration resets progressTracker reinjectFiles/reinjectBytes to 0 when fitRes.trimmed === true
    {
      const wsDirAdopt = join(root, 'ws-adopt-trim');
      await mkdir(wsDirAdopt, { recursive: true });
      const activeAdoptFile = join(wsDirAdopt, 'adopt-active.txt');
      await writeFile(activeAdoptFile, 'active adopt file line\n'.repeat(120), 'utf8');

      const logPath = join(root, 'sess-adopt-trim.jsonl');
      await writeFile(logPath, JSON.stringify({ id: 'sess-adopt-trim' }) + '\n', 'utf8');
      const adoptCfg = resolveConfig({
        archiveDir: join(root, 'arch-adopt-trim'),
        storageDir: join(root, 'state-adopt-trim'),
        archiveEnabled: true,
        continuationEnabled: false,
        language: 'en',
        preserveRecentMessages: 0,
        preserveRecentUserTokens: 0,
        maxSummaryTokens: 1024,
        auditEnabled: false,
        offloadImages: false,
        postCompactReinjectEnabled: true,
        sessionMemoryMode: 'off',
        summarizationProvider: 'p',
        summarizationModel: 'm',
      }).config;
      const makeAdoptCtx = () => {
        const ctx = makeBaseCtx(baseV2Summary, (s) => {
          const nodes = s.surface.nodes.map((seq) => ({ seq, tokens: 2000 }));
          return { surfaceTokens: nodes.length * 2000, totalTokens: nodes.length * 2000, nodes };
        });
        ctx.sessions = { flush: async () => {} };
        return ctx;
      };
      const adoptEngine = new WeaveCompactionEngine(makeAdoptCtx(), adoptCfg);
      adoptEngine.historyToolsAvailable = true;
      adoptEngine.archive.attachments = missingOnlyAttachments;

      const makeAdoptSess = (sid, bodyPad) => {
        const events = [];
        const surface = { nodes: [], replaceGeneration: 0 };
        const s = {
          id: sid,
          header: { id: sid, cwd: wsDirAdopt },
          location: { kind: 'jsonl', path: logPath },
          surface,
          get seq() { return events.length; },
          requestHeader: () => ({ cwd: wsDirAdopt, config: { provider: 'p', model: 'm' } }),
          deriveEventMessage(e) {
            if (!e) return undefined;
            if (e.type === 'user/message') return e.data;
            if (e.type === 'assistant/message' || e.type === 'system/message') return e.data?.message;
            if (e.type === 'tool/result') return e.data?.message;
            return undefined;
          },
          eventAt: (q) => events[q],
          snapshotEvents: () => [...events],
          append(type, data, opts = {}) {
            const ev = { seq: events.length, type, data };
            events.push(ev);
            if (opts?.surfaceOp === 'append') surface.nodes.push(ev.seq);
            else if (opts?.surfaceOp?.op === 'replace') {
              const i = surface.nodes.indexOf(opts.surfaceOp.startSeq);
              const j = surface.nodes.indexOf(opts.surfaceOp.endSeq);
              if (i >= 0 && j >= i) {
                surface.nodes.splice(i, j - i + 1, ev.seq);
                surface.replaceGeneration += 1;
              }
            }
            return ev;
          },
        };
        s.append('system/message', { turn: 0, step: 1, message: { role: 'system', content: [{ type: 'text', text: 'System.' }] } }, { surfaceOp: 'append' });
        s.append('turn/start', { turn: 1 });
        s.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Fold adopt check.' }, { type: 'file', attachment: missingFileRef }], source: { kind: 'user' } }, { surfaceOp: 'append' });
        s.append('assistant/message', {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-adopt-ws', name: 'write_file', arguments: JSON.stringify({ file_path: activeAdoptFile }) }] },
          stream: [],
        }, { surfaceOp: 'append' });
        s.append('tool/result', {
          turn: 1,
          step: 1,
          message: { role: 'toolResult', toolCallId: 'tc-adopt-ws', content: [{ type: 'text', text: `wrote ${activeAdoptFile}` }], source: { kind: 'tool-result', callId: 'tc-adopt-ws' } },
        }, { surfaceOp: 'append' });
        // Unpaired billion-context tool-call AFTER write_file puts write_file inside fold-adopt shadowedSeqs
        s.append('assistant/message', {
          turn: 1,
          step: 2,
          message: { role: 'assistant', content: [{ type: 'tool-call', id: 'orphan-bili-1', name: 'acp_status', arguments: '{}' }, { type: 'text', text: `[ACP] wrote ${activeAdoptFile}\n` + 'b'.repeat(bodyPad) }] },
          stream: [],
        }, { surfaceOp: 'append' });
        s.append('turn/end', { turn: 1, reason: 'completed' });
        return s;
      };

      // Measure untrimmed adopt checkpoint size via migrate on a non-missing session
      const sNoMissing = makeAdoptSess('sess-adopt-nomiss', 24000);
      sNoMissing.eventAt(sNoMissing.surface.nodes[1]).data.content = [{ type: 'text', text: 'Fold adopt check.' }];
      const nomissEngine = new WeaveCompactionEngine(makeAdoptCtx(), resolveConfig({
        ...adoptCfg,
        archiveDir: join(root, 'arch-adopt-nomiss'),
        storageDir: join(root, 'state-adopt-nomiss'),
      }).config);
      nomissEngine.historyToolsAvailable = true;
      await nomissEngine.migrateBiliSession(sNoMissing, {
        logPath,
        agent: { session: sNoMissing, runMaintenance: async (fn) => fn(new AbortController().signal) },
      });
      const adoptCpEv = sNoMissing.eventAt(sNoMissing.surface.nodes.find((q) => sNoMissing.eventAt(q)?.data?.source?.kind === 'compact-checkpoint'));
      const fullAdoptText = blocksToText(adoptCpEv.data.content);
      assert.ok(fullAdoptText.includes('<active-workspace-files'), `baseline fold-adopt includes active-workspace-files; got: ${fullAdoptText}`);
      const fullAdoptBytes = canonicalMessageBytes([adoptCpEv.data]);
      const baseWithoutReinject = [{
        type: 'text',
        text: fullAdoptText.replace(/\n*<active-workspace-files[\s\S]*?<\/active-workspace-files>\s*/g, '\n').trim(),
      }];
      const trimmedWithNoticeBytes = canonicalMessageBytes([{
        role: 'user',
        content: appendMissingFileNoticeToCheckpointBlocks(baseWithoutReinject, [missingFileRef], { compact: false }),
      }]);
      assert.ok(trimmedWithNoticeBytes < fullAdoptBytes, 'dropping active-workspace-files lowers adopt checkpoint canonical bytes');
      // Choose span canonical bytes strictly above fullAdoptBytes (so reinject fits pre-notice) yet below fullAdoptBytes + compact missing notice
      const targetAdoptSpanBytes = fullAdoptBytes + 30;
      const zeroSess = makeAdoptSess('sess-adopt-zero', 0);
      const baseSpanBytes = canonicalMessageBytes(zeroSess.surface.nodes.slice(1).map((q) => zeroSess.deriveEventMessage(zeroSess.eventAt(q))));
      const neededPad = Math.max(200, targetAdoptSpanBytes - baseSpanBytes);
      const sAdoptTrim = makeAdoptSess('sess-adopt-trim', neededPad);
      const adoptRes = await adoptEngine.migrateBiliSession(sAdoptTrim, {
        logPath,
        agent: { session: sAdoptTrim, runMaintenance: async (fn) => fn(new AbortController().signal) },
      });
      assert.equal(adoptRes.skippedMissingFilesCount, 1);
      const finalAdoptSnap = adoptEngine.progressTracker.snapshot(sAdoptTrim.id);
      assert.equal(finalAdoptSnap.reinjectFiles, 0, 'P2-4 fold-adopt trimmed checkpoint must report reinjectFiles === 0');
      assert.equal(finalAdoptSnap.reinjectBytes, 0, 'P2-4 fold-adopt trimmed checkpoint must report reinjectBytes === 0');
      assert.ok(finalAdoptSnap.effectiveReinjectMaxBytes > 0, 'P2-4 fold-adopt preserves effectiveReinjectMaxBytes');
      const committedAdoptCp = sAdoptTrim.eventAt(sAdoptTrim.surface.nodes.find((q) => sAdoptTrim.eventAt(q)?.data?.source?.kind === 'compact-checkpoint'));
      const committedAdoptText = blocksToText(committedAdoptCp.data.content);
      assert.ok(committedAdoptText.includes('<missing-file-attachments>'));
      assert.ok(!committedAdoptText.includes('<active-workspace-files'));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
