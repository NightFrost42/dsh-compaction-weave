import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CompactionArchive, archiveFailedError, describeArchiveFailure } from '../lib/history.js';
import { failureExplanation } from '../lib/failure-diagnostics.js';
import { isStageTraceEnabled, traceStageAsync, traceStageSync, withStageTraceContext } from '../lib/stage-trace.js';
import { resolveConfig } from '../lib/config.js';

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({ name, pass: false, ms: Date.now() - started, error: error?.message ?? String(error), stack: error?.stack });
  }
}

const TEST_BASE = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const entry = (seq, text) => ({ seq, role: 'user', text });

await test('write-span-records-size-cap-failure', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-archive-size-'));
  try {
    const archive = new CompactionArchive({ root, maxDecompressedBytes: 64 });
    const out = await archive.writeSpan({ sessionId: 's-size', compactionId: 'c-1', entries: [entry(1, 'x'.repeat(200))] });
    assert.equal(out, null);
    const info = archive.takeWriteFailure('s-size', 'c-1');
    assert.equal(info.stage, 'size');
    assert.equal(info.limit, 64);
    assert.ok(info.bytes > 64);
    assert.equal(archive.takeWriteFailure('s-size', 'c-1'), null, 'a failure is reported once');
  } finally { await rm(root, { recursive: true, force: true }); }
});

await test('write-span-records-filesystem-failure-without-paths', async () => {
  const base = await mkdtemp(join(TEST_BASE, 'weave-archive-fs-'));
  try {
    const blocker = join(base, 'not-a-directory');
    await writeFile(blocker, 'x');
    const archive = new CompactionArchive({ root: join(blocker, 'archive') });
    const out = await archive.writeSpan({ sessionId: 's-fs', compactionId: 'c-2', entries: [entry(1, 'hello')] });
    assert.equal(out, null);
    const info = archive.takeWriteFailure('s-fs', 'c-2');
    assert.equal(info.stage, 'mkdir');
    assert.match(info.code, /^E[A-Z]+$/);
    assert.ok(!JSON.stringify(info).includes(base), 'failure info carries no path');
    const error = archiveFailedError('compaction: archiving the shadowed span failed', info);
    assert.equal(error.code, 'ARCHIVE_FAILED');
    assert.match(error.message, /stage=mkdir, code=E[A-Z]+/);
    assert.match(failureExplanation(error), /归档失败环节：创建归档目录，错误码 E[A-Z]+/);
  } finally { await rm(base, { recursive: true, force: true }); }
});

await test('archive-failure-explanation-reports-size-and-keeps-generic-text', () => {
  const sized = archiveFailedError('x', { stage: 'size', bytes: 40 * 1048576, limit: 32 * 1048576 });
  assert.match(failureExplanation(sized), /归档段超过大小上限，段大小 40\.0 MiB，上限 32\.0 MiB/);
  const plain = Object.assign(new Error('x'), { code: 'ARCHIVE_FAILED' });
  assert.doesNotMatch(failureExplanation(plain), /归档失败环节/);
  assert.equal(describeArchiveFailure(null), '');
});

await test('perf-trace-records-archive-stages-and-main-thread-stalls', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-perf-'));
  const tracePath = join(root, 'stage-trace.jsonl');
  try {
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    await withStageTraceContext({ enabled: true, filePath: tracePath, sessionId: 's-perf' }, async () => {
      await archive.writeSpan({ sessionId: 's-perf', compactionId: 'c-3', entries: [entry(1, 'hello'), entry(2, 'world')] });
      traceStageSync('test.block', null, () => { const until = Date.now() + 450; while (Date.now() < until) {} });
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    const records = (await readFile(tracePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const stages = new Set(records.filter((r) => r.phase === 'end').map((r) => r.stage));
    for (const stage of ['archive.serialize', 'archive.attachments', 'archive.compress', 'archive.write', 'archive.index', 'test.block']) {
      assert.ok(stages.has(stage), `missing ${stage}: ${[...stages]}`);
    }
    const lag = records.find((r) => r.stage === 'eventloop.lag');
    assert.ok(lag, 'a main-thread stall is reported');
    assert.ok(lag.lagMs >= 200, JSON.stringify(lag));
    assert.equal(lag.lastStage, 'test.block');
    const raw = await readFile(tracePath, 'utf8');
    assert.ok(!raw.includes(root) && !raw.includes('hello'), 'trace carries no paths or content');
  } finally { await rm(root, { recursive: true, force: true }); }
});

await test('perf-trace-samples-stalls-of-background-work-after-entry-returns', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-perf-bg-'));
  const tracePath = join(root, 'stage-trace.jsonl');
  try {
    let background;
    // Like an async migration: the entry returns once the run has started.
    await withStageTraceContext({ enabled: true, filePath: tracePath, sessionId: 's-bg' }, async () => {
      background = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        traceStageSync('bg.block', null, () => { const until = Date.now() + 450; while (Date.now() < until) {} });
        await new Promise((resolve) => setTimeout(resolve, 400));
      })();
    });
    await background;
    const records = (await readFile(tracePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const lag = records.find((r) => r.stage === 'eventloop.lag');
    assert.ok(lag, 'stall after the entry returned is sampled');
    assert.equal(lag.lastStage, 'bg.block');
    assert.equal(lag.sessionHash, records.find((r) => r.stage === 'bg.block').sessionHash);
  } finally { await rm(root, { recursive: true, force: true }); }
});

await test('write-span-keeps-the-event-loop-responsive', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-archive-slice-'));
  try {
    const archive = new CompactionArchive({ root });
    const entries = [];
    for (let i = 0; i < 3000; i += 1) entries.push(entry(i, `line ${i} token=abc `.repeat(400)));
    let maxGap = 0;
    let last = performance.now();
    const timer = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
    const started = performance.now();
    const out = await archive.writeSpan({ sessionId: 's-slice', compactionId: 'c-slice', entries });
    const total = performance.now() - started;
    clearInterval(timer);
    assert.ok(out, 'span written');
    assert.ok(total > 200, `work is large enough to matter: ${Math.round(total)} ms`);
    assert.ok(maxGap < 150, `longest event-loop gap ${Math.round(maxGap)} ms of ${Math.round(total)} ms`);
    const verified = await archive.readSpan('s-slice', 'c-slice');
    assert.equal(verified.ok, true);
    assert.equal(verified.entries.length, entries.length);
  } finally { await rm(root, { recursive: true, force: true }); }
});

await test('perf-trace-splits-stalls-into-traced-and-untraced-time', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-perf-split-'));
  const tracePath = join(root, 'stage-trace.jsonl');
  const spin = (ms) => { const until = Date.now() + ms; while (Date.now() < until) {} };
  try {
    await withStageTraceContext({ enabled: true, filePath: tracePath, sessionId: 's-split' }, async () => {
      await traceStageAsync('outer.async', null, async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        traceStageSync('traced.block', null, () => spin(500));
        await new Promise((resolve) => setTimeout(resolve, 600));
        spin(500); // untraced
        await new Promise((resolve) => setTimeout(resolve, 600));
      });
    });
    const lags = (await readFile(tracePath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)).filter((r) => r.stage === 'eventloop.lag');
    assert.equal(lags.length, 2, JSON.stringify(lags));
    const [traced, untraced] = lags;
    assert.equal(traced.topStage, 'traced.block');
    assert.ok(traced.tracedMs >= 450, JSON.stringify(traced));
    assert.equal(untraced.topStage, 'none');
    assert.ok(untraced.tracedMs < 50, JSON.stringify(untraced));
    for (const lag of lags) assert.equal(lag.asyncStage, 'outer.async');
  } finally { await rm(root, { recursive: true, force: true }); }
});

await test('perf-trace-off-writes-nothing', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-perf-off-'));
  const tracePath = join(root, 'stage-trace.jsonl');
  try {
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    await withStageTraceContext({ enabled: false, filePath: tracePath, sessionId: 's-off' }, async () => {
      await archive.writeSpan({ sessionId: 's-off', compactionId: 'c-4', entries: [entry(1, 'hello')] });
    });
    await assert.rejects(readFile(tracePath, 'utf8'), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

await test('perf-trace-setting-is-a-boolean-switch', () => {
  assert.equal(resolveConfig({}).config.perfTrace, false);
  assert.equal(resolveConfig({ perfTrace: true }).config.perfTrace, true);
  assert.throws(() => resolveConfig({ perfTrace: 'yes' }));
  assert.equal(isStageTraceEnabled({ perfTrace: true }), true);
  assert.equal(isStageTraceEnabled({ perfTrace: false }), false);
});

console.log(JSON.stringify({
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
}, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
