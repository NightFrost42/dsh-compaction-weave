import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { withVerifiedCheckpointSources } from '../lib/checkpoint-source.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { memorySourceRefs } from '../lib/memory-policy.js';
import { collectInstructionMessages } from '../lib/region.js';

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

const passed = results.filter(result => result.pass).length;
const failed = results.length - passed;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed) process.exitCode = 1;
