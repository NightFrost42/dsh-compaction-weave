import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { deriveCheckpointSourceMessage, withVerifiedCheckpointSources } from '../lib/checkpoint-source.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { memoryDecisionsForSource, memorySourceRefs, restoreRetiredDecisions, selectMemoryMessages } from '../lib/memory-policy.js';
import { collectProgressFacts, progressSourceRefs } from '../lib/progress-facts.js';
import { buildSummarizationInput, collectInstructionMessages, selectSessionMemory } from '../lib/region.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

await using scratch = await mkdtempDisposable(join(resolve(tmpdir()), 'weave-checkpoint-sources-'));
let fixtureCount = 0;
const textBlocks = (...texts) => texts.map(text => ({ type: 'text', text }));
const event = (seq, type, data) => ({ seq, type, time: 1_700_000_000_000 + seq, data });
const otherHash = '0'.repeat(64);

function fixture({ slim = true } = {}) {
  const id = `synthetic-${++fixtureCount}`;
  const cwd = join(scratch.path, id);
  const header = { id, cwd };
  const surface = { nodes: [0], replaceGeneration: 1 };
  const originalBlocks = textBlocks(`Keep specimen 🧪 ${id}.\nOmitted background.`, '```txt\n  exactly this\n```');
  const original = event(1, 'user/message', { id: 'original-user-message', role: 'user', source: { kind: 'user' }, content: originalBlocks });
  const events = [event(0, 'system/message', { message: { id: 'system-message', role: 'system', source: { kind: 'system-prompt' }, content: textBlocks('Synthetic system prompt.') } }), original];
  const session = {
    id, cwd, header, surface,
    get seq() { return events.length; },
    eventAt: seq => events[seq],
    snapshotEvents: () => events,
    deriveEventMessage: e => e?.data?.message ?? e?.data,
  };
  const blocks = textBlocks(originalBlocks[0].text.split('\n')[0], originalBlocks[1].text);
  const projection = { seq: original.seq, blocks, text: blocks.map(b => b.text).join('\n') };
  // The checkpoint stores coordinates and digests, never the omitted bytes.
  const [ref] = memorySourceRefs([projection], session);
  assert.equal(ref.layout.version, 2);
  function addCheckpoint(memoryRef) {
    const seq = events.length;
    const checkpoint = event(seq, 'user/message', {
      id: `checkpoint-${seq}`, role: 'user', content: textBlocks('Synthetic summary, not source evidence.'),
      source: { kind: 'compact-checkpoint', compactionId: `compaction-${seq}`, memorySources: [memoryRef], preserved: [] },
    });
    events.push(checkpoint);
    surface.nodes.push(seq);
    return checkpoint;
  }
  const checkpoint = addCheckpoint(ref);
  if (slim) events[original.seq] = { ...original, data: { ...original.data, content: textBlocks('', '') } };
  return { session, events, original, checkpoint, ref, projection, addCheckpoint };
}

async function persisted(f, { zstd = false, edit, finalNewline = true } = {}) {
  const { session, events, original } = f;
  const header = { type: 'session', version: 4, ...session.header };
  const rows = structuredClone(events.with(original.seq, original));
  edit?.(header, rows);
  const raw = Buffer.from([header, ...rows].map(row => JSON.stringify(row)).join('\n') + (finalNewline ? '\n' : ''));
  let bytes = raw;
  if (zstd) {
    const symbol = raw.indexOf('🧪');
    assert.ok(symbol >= 0);
    // Split a JSONL row and a UTF-8 character across two independent frames.
    bytes = Buffer.concat([zstdCompressSync(raw.subarray(0, symbol + 2)), zstdCompressSync(raw.subarray(symbol + 2))]);
  }
  await mkdir(session.cwd);
  const path = join(session.cwd, `session.v4.jsonl${zstd ? '.zstd' : ''}`);
  await writeFile(path, bytes, { flag: 'wx' });
  const statCalls = [];
  const metadata = { header: { ...session.header }, formatStatus: 'current', location: { kind: 'jsonl', path } };
  const persistence = { async stat(id) { statCalls.push(id); return metadata; } };
  return { bytes, path, statCalls, persistence, metadata };
}

const withScope = (f, disk, run, signal = new AbortController().signal) =>
  withVerifiedCheckpointSources({ session: f.session, persistence: disk.persistence, signal }, run);
const collect = (f, nodes = f.session.surface.nodes) => collectInstructionMessages(f.session, nodes);
const isShaMismatch = error => error?.code === 'MEMORY_SOURCE_UNAVAILABLE' && error.memorySourceReason === 'sha_mismatch';

function assertRecovered(f) {
  const messages = collect(f);
  assert.deepEqual(messages.map(({ seq, blocks, text, sourceKind }) => ({ seq, blocks, text, sourceKind })),
    [{ ...f.projection, sourceKind: 'user' }]);
  assert.deepEqual(memorySourceRefs(messages, f.session), [f.ref]);
}

async function assertOriginalMismatch(f, disk, nodes) {
  assert.throws(() => collect(f, nodes), isShaMismatch);
  let calls = 0;
  await assert.rejects(async () => withScope(f, disk, () => { calls += 1; return collect(f, nodes); }), isShaMismatch);
  assert.equal(calls, 1);
}

for (const [encoding, zstd] of [['jsonl', false], ['concatenated-zstd', true]]) {
  await test(`${encoding}-recovers-only-inside-scope-and-rebuilds-the-same-reference`, async () => {
    const f = fixture();
    const disk = await persisted(f, { zstd });
    const before = structuredClone(f.events);
    const { eventAt } = f.session;
    const sentinel = {};
    let calls = 0;
    assert.throws(() => collect(f), isShaMismatch);
    assert.equal(await withScope(f, disk, async () => {
      calls += 1;
      await Promise.resolve();
      assertRecovered(f);
      assert.equal(f.session.eventAt, eventAt);
      assert.deepEqual(f.events, before);
      return sentinel;
    }), sentinel);
    assert.equal(calls, 1);
    assert.deepEqual([...new Set(disk.statCalls)], [f.session.id]);
    assert.deepEqual(f.events, before);
    assert.deepEqual(await readFile(disk.path), disk.bytes);
    assert.throws(() => collect(f), isShaMismatch);
  });
}

function correctedPortFixture() {
  const f = fixture({ slim: false });
  f.original.data.content = textBlocks('port=8123. Keep notes 🧪.\nscanCompleted=true\ncheckedFileCount=149');
  const correction = event(2, 'user/message', {
    id: 'correction', role: 'user', source: { kind: 'user' }, content: textBlocks('port=8128.'),
  });
  f.events.splice(2, 0, correction);
  f.checkpoint.seq = 3;
  f.session.surface.nodes = [0, 1, 2];
  const selection = selectMemoryMessages(collectInstructionMessages(f.session, [1, 2]));
  const source = f.checkpoint.data.source;
  source.memorySources = memorySourceRefs(selection.active, f.session);
  source.memoryDecisions = memoryDecisionsForSource(selection.decisions, f.session);
  source.progressFacts = progressSourceRefs(collectProgressFacts(f.session, [1, 2]));
  assert.equal(source.memoryDecisions[0].reason, 'superseded');
  assert.equal(source.progressFacts.sources[0].ids.length, 2);
  f.session.surface.nodes = [0, 3];
  f.session.surface.replaceGeneration++;
  f.events[1] = { ...f.original, data: { ...f.original.data, content: textBlocks('') } };
  return f;
}

await test('verified-user-progress-survives-reopening-and-remains-hash-checked', async () => {
  const f = correctedPortFixture();
  const disk = await persisted(f, { zstd: true });
  const read = () => buildSummarizationInput(f.session, [3]).progress;
  const unavailable = { code: 'PROGRESS_SOURCE_UNAVAILABLE' };
  assert.throws(read, unavailable);
  await withScope(f, disk, () => {
    const progress = read();
    assert.deepEqual(Object.fromEntries(progress.local.map(fact => [fact.key, fact.value])),
      { scanCompleted: true, checkedFileCount: 149 });
    const refs = f.checkpoint.data.source.progressFacts;
    assert.deepEqual(progressSourceRefs(progress), refs);
    refs.sources[0].sha256 = otherHash;
    assert.throws(read, unavailable);
  });
  assert.deepEqual(f.events[1].data.content, textBlocks(''));
});

await test('verified-retirement-replays-the-latest-correction-without-reviving-old-values', async () => {
  const f = correctedPortFixture();
  const disk = await persisted(f);
  const correction = f.events[2];
  f.events[2] = { ...correction, data: { ...correction.data, content: textBlocks('') } };
  const saved = f.checkpoint.data.source.memoryDecisions;
  const replay = () => restoreRetiredDecisions(saved, f.session, 3);
  assert.throws(replay, isShaMismatch);
  await withScope(f, disk, () => {
    assert.deepEqual(memoryDecisionsForSource(replay(), f.session), saved);
    const current = selectSessionMemory(f.session, [3]).active.map(m => m.text).join('\n');
    assert.match(current, /port=8128/);
    assert.doesNotMatch(current, /port=8123/);
    assert.throws(() => restoreRetiredDecisions([{ ...saved[0], sourceSha256: otherHash }], f.session, 3), isShaMismatch);
    assert.throws(() => restoreRetiredDecisions([{ ...saved[0], bySha256: otherHash }], f.session, 3), isShaMismatch);
  });
  assert.throws(replay, isShaMismatch);
});

await test('callback-error-propagates-without-leaking-recovered-text', async () => {
  const f = fixture();
  const disk = await persisted(f);
  const reason = new Error('Synthetic callback failure');
  let calls = 0;
  await assert.rejects(async () => withScope(f, disk, () => {
    calls += 1;
    assertRecovered(f);
    throw reason;
  }), error => error === reason);
  assert.equal(calls, 1);
  assert.throws(() => collect(f), isShaMismatch);
});

for (const [name, edit] of [
  ['changed-omitted-text', (_header, rows) => { rows[1].data.content[0].text = rows[1].data.content[0].text.replace('Omitted', 'Altered'); }],
  ['empty-raw-text', (_header, rows) => { rows[1].data.content = textBlocks('', ''); }],
  ['wrong-file-session-id', header => { header.id = 'other-synthetic-session'; }],
  ['wrong-file-cwd', header => { header.cwd = join(header.cwd, 'other-synthetic-cwd'); }],
  ['wrong-message-id', (_header, rows) => { rows[1].data.id = 'other-message'; }],
  ['wrong-message-time', (_header, rows) => { rows[1].time += 1; }],
  ['wrong-message-provenance', (_header, rows) => { rows[1].data.source.kind = 'wechat'; }],
  ['wrong-message-role', (_header, rows) => { rows[1].data.role = 'assistant'; }],
  ['non-contiguous-seq', (_header, rows) => { rows[0].seq = 8; }],
]) {
  await test(`refuses-persisted-${name}`, async () => {
    const f = fixture();
    const disk = await persisted(f, { edit });
    await assertOriginalMismatch(f, disk);
    assert.deepEqual([...new Set(disk.statCalls)], [f.session.id]);
  });
}

await test('refuses-unterminated-source-record', async () => {
  const f = fixture();
  const disk = await persisted(f, { edit: (_header, rows) => rows.splice(2), finalNewline: false });
  await assertOriginalMismatch(f, disk);
});

await test('refuses-non-current-persistence-location', async () => {
  const f = fixture();
  const disk = await persisted(f);
  disk.metadata.formatStatus = 'legacy';
  await assertOriginalMismatch(f, disk);
});

await test('requires-every-visible-layout-origin-hash-for-the-same-source', async () => {
  const f = fixture();
  const conflict = structuredClone(f.ref);
  conflict.layout.originSha256 = otherHash;
  f.addCheckpoint(conflict);
  const disk = await persisted(f);
  // Read only the matching checkpoint in the callback: the other visible
  // checkpoint must prevent the source from being exposed even here.
  await assertOriginalMismatch(f, disk, [f.checkpoint.seq]);
});

await test('verified-original-still-requires-the-existing-slice-hashes', async () => {
  const f = fixture();
  f.ref.layout.blocks[0].parts[0].sha256 = otherHash;
  await assertOriginalMismatch(f, await persisted(f));
});

await test('unchanged-runtime-source-avoids-persistence', async () => {
  const f = fixture({ slim: false });
  const disk = await persisted(f);
  let calls = 0;
  await withScope(f, disk, () => { calls += 1; assertRecovered(f); });
  assert.equal(calls, 1);
  assert.deepEqual(disk.statCalls, []);
});

for (const [name, edit] of [
  ['nonempty-text-block', f => { f.events[1].data.content[1].text = 'Different, nonempty runtime text.'; }],
  ['whitespace-is-not-empty', f => { f.events[1].data.content[0].text = ' '; }],
  ['missing-message-id', f => { f.events[1].data.id = ''; }],
  ['missing-user-provenance', f => { f.events[1].data.source = {}; }],
  ['unrecognized-origin-hash', f => { f.ref.layout.originSha256 = 'not-a-sha256'; }],
  ['hidden-checkpoint', f => { f.session.surface.nodes = [0]; }],
]) {
  await test(`${name}-does-not-consult-persistence`, async () => {
    const f = fixture();
    edit(f);
    const disk = await persisted(f);
    await assertOriginalMismatch(f, disk, [f.checkpoint.seq]);
    assert.deepEqual(disk.statCalls, []);
  });
}

await test('external-script-checkpoint-does-not-consult-persistence', async () => {
  const f = fixture();
  f.checkpoint.data.source.provider = 'local-script';
  const disk = await persisted(f);
  let calls = 0;
  await withScope(f, disk, () => { calls += 1; assert.deepEqual(collect(f), []); });
  assert.equal(calls, 1);
  assert.deepEqual(disk.statCalls, []);
});

await test('concurrent-sessions-and-unscoped-callers-do-not-share-recovered-text', async () => {
  const a = fixture(), b = fixture();
  const [aDisk, bDisk] = await Promise.all([persisted(a), persisted(b, { zstd: true })]);
  const gate = Promise.withResolvers();
  const inside = [];
  function enter(f, disk, other) {
    const entered = Promise.withResolvers();
    const operation = withScope(f, disk, async () => {
      inside.push(f.session.id);
      entered.resolve();
      await gate.promise;
      assertRecovered(f);
      assert.throws(() => collect(other), isShaMismatch);
    });
    return { entered: Promise.race([entered.promise, operation]), operation };
  }
  const first = enter(a, aDisk, b), second = enter(b, bDisk, a);
  const settled = Promise.allSettled([first.operation, second.operation]);
  try {
    await Promise.all([first.entered, second.entered]);
    assert.deepEqual(inside.toSorted(), [a.session.id, b.session.id].toSorted());
    for (const f of [a, b]) assert.throws(() => collect(f), isShaMismatch);
  } finally {
    gate.resolve();
    await settled;
  }
  await Promise.all([first.operation, second.operation]);
});

for (const stage of ['before-recovery', 'during-stat']) {
  await test(`abort-${stage}-propagates-without-running-callback`, async () => {
    const f = fixture();
    const disk = await persisted(f);
    const controller = new AbortController();
    const reason = new Error('Synthetic abort');
    if (stage === 'before-recovery') controller.abort(reason);
    else {
      const stat = disk.persistence.stat;
      disk.persistence.stat = async id => {
        const metadata = await stat(id);
        controller.abort(reason);
        return metadata;
      };
    }
    let calls = 0;
    await assert.rejects(async () => withScope(f, disk, () => { calls += 1; }, controller.signal), error => error === reason);
    assert.equal(calls, 0);
  });
}

await test('detached-retry-keeps-verified-sources-after-the-acceptance-reply', async () => {
  const f = fixture();
  const disk = await persisted(f, { zstd: true });
  const engine = new WeaveCompactionEngine({ on() {}, provide() {} },
    resolveConfig({ archiveDir: join(f.session.cwd, 'archive') }).config);
  const finish = Promise.withResolvers();
  const agent = { session: f.session, options: {} };
  let runPromise;
  engine.checkpointSourcePersistence = disk.persistence;
  engine._resolveLiveAgent = () => agent;
  engine.recoverPending = async () => null;
  engine._trackRun = (_session, _progress, run) => (runPromise = Promise.resolve().then(() => run('test-run')));
  engine._runWithCancel = (_session, _runId, signal, run) => run(signal);
  engine._compactManualInner = async () => {
    await finish.promise;
    assertRecovered(f);
    return 'completed';
  };
  try {
    const receipt = await engine.retryCompactionFor(f.session, { agent, asyncRollingWave: true });
    assert.equal(receipt.accepted, true);
    assert.equal(receipt.completed, false);
    assert.throws(() => collect(f), isShaMismatch);
    finish.resolve();
    assert.equal(await runPromise, 'completed');
    assert.deepEqual(disk.statCalls, [f.session.id]);
  } finally {
    finish.resolve();
    await runPromise?.catch(() => {});
    engine.dispose();
  }
});

await test('early-exit-across-multi-chunk-plaintext-and-zstd-before-eof', async () => {
  for (const [label, zstd] of [['jsonl', false], ['zstd', true]]) {
    const f = fixture();
    // Append incompressible trailing JSONL events (> 96 KiB even after zstd compression)
    // well after the needed seq=1 message so readVerifiedSources exits early across
    // multiple 64 KiB read chunks before EOF.
    const trailingCount = 120;
    const disk = await persisted(f, {
      zstd,
      edit(_header, rows) {
        const baseSeq = rows.length;
        for (let i = 0; i < trailingCount; i += 1) {
          rows.push(event(baseSeq + i, 'assistant/message', {
            id: `trailing-${i}`,
            role: 'assistant',
            content: textBlocks(`${label}-${randomBytes(512).toString('hex')}-${i}`),
          }));
        }
      },
    });
    assert.ok(disk.bytes.length > 64 * 1024, `${label}: expected multi-chunk file > 64 KiB`);
    await withScope(f, disk, async () => {
      assertRecovered(f);
    });
  }
});

await test('mixed-image-and-empty-text-placeholder-preserves-non-text-blocks', async () => {
  const f = fixture({ slim: false });
  const imageBlock = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
  const fileBlock = { type: 'file', uri: 'file:///example.txt', name: 'example.txt' };
  const origText0 = f.original.data.content[0];
  const origText1 = f.original.data.content[1];
  const mixedOriginal = event(f.original.seq, 'user/message', {
    ...f.original.data,
    content: [imageBlock, origText0, fileBlock, origText1],
  });
  f.events[f.original.seq] = mixedOriginal;
  // Rebuild projection/ref from the original text blocks (mixed with non-text blocks).
  const [mixedRef] = memorySourceRefs([f.projection], f.session);
  f.events[f.checkpoint.seq].data.source.memorySources = [mixedRef];
  const disk = await persisted(f, {
    zstd: true,
    edit(_header, rows) {
      rows[f.original.seq] = structuredClone(mixedOriginal);
    },
  });
  // Slim ONLY text blocks, leaving image & file blocks in live memory as host optimizer does.
  f.events[f.original.seq] = {
    ...mixedOriginal,
    data: {
      ...mixedOriginal.data,
      content: [imageBlock, { type: 'text', text: '' }, fileBlock, { type: 'text', text: '' }],
    },
  };

  assert.throws(() => collect(f), isShaMismatch);
  await withScope(f, disk, async () => {
    const recoveredMsg = deriveCheckpointSourceMessage(f.session, f.events[f.original.seq]);
    assert.equal(recoveredMsg.content.length, 4);
    assert.deepEqual(recoveredMsg.content[0], imageBlock);
    assert.equal(recoveredMsg.content[1].type, 'text');
    assert.equal(recoveredMsg.content[1].text, origText0.text);
    assert.deepEqual(recoveredMsg.content[2], fileBlock);
    assert.equal(recoveredMsg.content[3].type, 'text');
    assert.equal(recoveredMsg.content[3].text, origText1.text);
    assertRecovered(f);
  });
});

await test('decompressed-scan-cap-exceeds-64mib-while-physical-zstd-stays-under-cap', async () => {
  // Build ~66 MiB of decompressed JSONL before the needed original user message,
  // compressed via zstd into < 1 MiB so MAX_DECOMPRESSED_BYTES (256 MiB) succeeds
  // while physical read remains well below MAX_COMPRESSED_BYTES (64 MiB).
  const id = `synthetic-${++fixtureCount}`;
  const cwd = join(scratch.path, id);
  const header = { id, cwd };
  const paddingCount = 16600;
  const targetSeq = paddingCount + 1;
  const origText = `Survive 66MiB decompressed prefix 🧪 ${id}.`;
  const origBlocks = textBlocks(origText);
  const paddingText = 'p'.repeat(4000);
  const sysEvent = event(0, 'system/message', {
    message: { id: 'sys-0', role: 'system', source: { kind: 'system-prompt' }, content: textBlocks('Sys') },
  });
  const targetEvent = event(targetSeq, 'user/message', {
    id: 'target-user-after-66mib',
    role: 'user',
    source: { kind: 'user' },
    content: origBlocks,
  });
  const eventsBySeq = new Map([[0, sysEvent], [targetSeq, targetEvent]]);
  const session = {
    id, cwd, header,
    surface: { nodes: [0], replaceGeneration: 1 },
    get seq() { return targetSeq + 2; },
    eventAt: s => eventsBySeq.get(s),
    snapshotEvents: () => [],
    deriveEventMessage: e => e?.data?.message ?? e?.data,
  };
  const projection = { seq: targetSeq, blocks: origBlocks, text: origText };
  const [ref] = memorySourceRefs([projection], session);
  const cpSeq = targetSeq + 1;
  const checkpoint = event(cpSeq, 'user/message', {
    id: `checkpoint-${cpSeq}`,
    role: 'user',
    content: textBlocks('Summary'),
    source: { kind: 'compact-checkpoint', compactionId: `cmp-${cpSeq}`, memorySources: [ref], preserved: [] },
  });
  eventsBySeq.set(cpSeq, checkpoint);
  session.surface.nodes.push(cpSeq);

  const lines = [JSON.stringify({ type: 'session', version: 4, ...header }), JSON.stringify(sysEvent)];
  for (let i = 1; i <= paddingCount; i += 1) {
    lines.push(JSON.stringify(event(i, 'assistant/message', {
      id: `pad-${i}`,
      role: 'assistant',
      content: [{ type: 'text', text: paddingText }],
    })));
  }
  lines.push(JSON.stringify(targetEvent), JSON.stringify(checkpoint));
  const raw = Buffer.from(lines.join('\n') + '\n');
  assert.ok(raw.length > 64 * 1024 * 1024, `expected raw > 64 MiB, got ${raw.length}`);
  const compressed = zstdCompressSync(raw);
  assert.ok(compressed.length < 1024 * 1024, `expected compressed < 1 MiB, got ${compressed.length}`);

  await mkdir(cwd);
  const path = join(cwd, 'session.v4.jsonl.zstd');
  await writeFile(path, compressed, { flag: 'wx' });
  const persistence = {
    async stat() {
      return { header: { ...header }, formatStatus: 'current', location: { kind: 'jsonl', path } };
    },
  };

  // Slim in-memory text after writing durable log.
  eventsBySeq.set(targetSeq, {
    ...targetEvent,
    data: { ...targetEvent.data, content: textBlocks('') },
  });

  const f = { session, projection, ref };
  await withScope(f, { persistence }, async () => {
    assertRecovered(f);
  });
});

await test('issue-102-zstd-stream-listeners-symmetric-and-multi-chunk-clean', async () => {
  const source = await readFile(new URL('../lib/checkpoint-source.js', import.meta.url), 'utf8');
  assert.equal(source.includes('decompressor.once('), false, 'decompressor.once( must not be mixed with decompressor.off(');
  for (const eventName of ['error', 'end', 'close']) {
    const onCount = source.split(`decompressor.on('${eventName}',`).length - 1;
    const offCount = source.split(`decompressor.off('${eventName}',`).length - 1;
    assert.ok(onCount >= 2, `expected at least 2 decompressor.on('${eventName}') registrations, got ${onCount}`);
    assert.ok(offCount >= 2, `expected at least 2 decompressor.off('${eventName}') removals, got ${offCount}`);
  }

  // Exercise multiple 64 KiB compressed chunks and independent zstd frames.
  const f = fixture();
  await using root = await mkdtempDisposable(join(resolve(tmpdir()), 'weave-issue102-zstd-'));
  const sessionId = 'session-issue102-multi-chunk';
  const cwd = join(root.path, sessionId);
  const header = { id: sessionId, timestamp: 1, cwd };
  const noise = randomBytes(160 * 1024).toString('base64');
  const paddingEvent = event(0, 'assistant/message', {
    id: 'pad-0',
    role: 'assistant',
    content: [{ type: 'text', text: noise }],
  });
  const shiftedOrig = { ...f.original, seq: 1 };
  const shiftedCp = {
    ...f.checkpoint,
    seq: 2,
    data: {
      ...f.checkpoint.data,
      source: {
        ...f.checkpoint.data.source,
        memorySources: [{ ...f.ref, seq: 1 }],
      },
    },
  };
  const eventsBySeq = new Map([
    [0, paddingEvent],
    [1, { ...shiftedOrig, data: { ...shiftedOrig.data, content: textBlocks('', '') } }],
    [2, shiftedCp],
  ]);
  const session = {
    id: sessionId,
    header,
    cwd,
    surface: { nodes: [0, 2] },
    eventAt: (seq) => eventsBySeq.get(seq),
    deriveEventMessage: (e) => e?.data?.message ?? e?.data,
  };
  const rawPart1 = Buffer.from([
    JSON.stringify({ type: 'session', version: 4, ...header }),
    JSON.stringify(paddingEvent),
  ].join('\n') + '\n');
  const rawPart2 = Buffer.from([
    JSON.stringify(shiftedOrig),
    JSON.stringify(shiftedCp),
  ].join('\n') + '\n');
  const compressed = Buffer.concat([zstdCompressSync(rawPart1), zstdCompressSync(rawPart2)]);
  assert.ok(compressed.length > 128 * 1024, `expected >128 KiB compressed stream, got ${compressed.length}`);
  await mkdir(cwd);
  const path = join(cwd, 'session.v4.jsonl.zstd');
  await writeFile(path, compressed, { flag: 'wx' });
  const persistence = {
    async stat() {
      return { header: { ...header }, formatStatus: 'current', location: { kind: 'jsonl', path } };
    },
  };
  await withVerifiedCheckpointSources({ session, persistence, signal: new AbortController().signal }, async () => {
    const messages = collectInstructionMessages(session, session.surface.nodes);
    assert.deepEqual(messages.map(({ seq, text }) => ({ seq, text })), [{ seq: 1, text: f.projection.text }]);
  });
});

const passed = results.filter(result => result.pass).length;
const failed = results.length - passed;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed) process.exitCode = 1;
