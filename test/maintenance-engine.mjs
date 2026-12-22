import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { resolveConfig } from '../lib/config.js';
import { decorateCompactCommand } from '../lib/command-compact.js';
import { freezeContinuation, readPendingContinuation } from '../lib/continuation-pending.js';
import { readResumableCompaction, writeResumableCompaction } from '../lib/state.js';
import { detectBiliSession } from '../lib/foreign-fold.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { failureExplanation } from '../lib/failure-diagnostics.js';

const results = [];
const signal = () => new AbortController().signal;
const notes = '## Goal\nReview the files.\n## State\nEarlier evidence archived.\n## Next\nReview pending results.\n## Uncertain\nRuntime status.';
const summary = [
  '## 1. Active Constraints and Parameters\nReview the files.',
  '## 2. Verified State and Artifacts\nEarlier evidence archived.',
  '## 3. Decisions, Open Issues and Next\nReview pending results.',
  '## 4. Verbatim User Anchors\n[filled by engine]',
].join('\n\n');

async function test(name, fn, config = {}) {
  const root = await mkdtemp(join(tmpdir(), 'weave-maintenance-engine-'));
  let engine;
  try {
    const events = [], surface = { nodes: [], replaceGeneration: 0 }, warnings = [], calls = [];
    const session = {
      id: randomUUID(), surface, get seq() { return events.length; },
      eventAt: seq => events[seq], snapshotEvents: () => [...events],
      requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
      toolHistory: () => [],
      deriveEventMessage: event => event?.data?.message ?? event?.data,
      append(type, data, options = {}) {
        const event = { type, data, seq: events.length, time: Date.now(), ...options };
        events.push(event);
        const op = options.surfaceOp;
        if (op === 'append') surface.nodes.push(event.seq);
        if (op?.op === 'replace') {
          const i = surface.nodes.indexOf(op.startSeq), j = surface.nodes.indexOf(op.endSeq);
          assert.ok(i >= 0 && j >= i);
          surface.nodes.splice(i, j - i + 1, event.seq);
          surface.replaceGeneration++;
        }
        return event;
      },
    };
    const add = (role, text, extra = {}) => {
      const message = { id: randomUUID(), role, source: { kind: role === 'assistant' ? 'model' : role },
        content: [{ type: 'text', text }], ...extra };
      return session.append(role === 'tool' ? 'tool/result' : role + '/message',
        role === 'user' ? message : { message }, { surfaceOp: 'append' });
    };
    const ctx = {
      on() {}, provide() {}, logger: { info() {}, warn: text => warnings.push(text) },
      sessions: { async flush() { return true; } },
      tokenMeter: { measure() {
        const nodes = surface.nodes.map(seq => ({
          seq, tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq]).content)),
        }));
        return { nodes, totalTokens: nodes.reduce((sum, row) => sum + row.tokens, 0) };
      } },
      llm: {
        async resolveModelInfo() { return { contextWindow: 100000, maxTokens: 8192 }; },
        async *stream(request) {
          calls.push(request);
          yield { type: 'text-delta', text: summary };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    engine = new WeaveCompactionEngine(ctx, resolveConfig({
      archiveDir: join(root, 'archive'), language: 'en', summaryRetryCount: 0,
      sessionMemoryEnabled: false, observationMaskingEnabled: false, ...config,
    }).config);
    engine.historyToolsAvailable = true;
    const agent = { session, options: { provider: 'p', model: 'm' }, runMaintenance: fn => fn(signal()) };
    const cmd = decorateCompactCommand({ name: 'compact', handler() {} }, engine);
    const run = rawInput => cmd.handler({ rawInput, agent, signal: signal() });
    add('system', 'Stable system.');
    await fn({ engine, session, agent, add, ctx, root, run, calls, warnings });
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  } finally {
    engine?.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

for (const prior of [false, true]) for (const cachePreservePrefix of [false, true]) {
  await test(`all-protects-pending-user-prior-${prior}-cache-${cachePreservePrefix}`, async ({ engine, session, agent, add }) => {
    if (prior) {
      add('user', 'Earlier checkpoint.', { source: { kind: 'compact-checkpoint', compactionId: 'weave-test',
        continuation: { version: 1 }, preserved: [] } });
    }
    add('user', 'Read the files.');
    const completed = add('assistant', 'Archived output '.repeat(1000));
    const pending = add('user', 'New unanswered question.');
    const seen = [];
    engine._compactRegionCore = async (start, end, _agent, _signal, opts) => {
      seen.push({ end, continuation: Boolean(opts.continuation) });
      if (!opts.continuation) throw Object.assign(new Error('controlled large span'), { code: 'SUMMARY_GROUP_TOO_LARGE' });
      throw Object.assign(new Error('stop before dispatch'), { code: 'ABORTED' });
    };
    await assert.rejects(engine._compactNowInner(agent, signal(), undefined, false, { fullFold: true }));
    assert.equal(seen.at(-1)?.continuation, true);
    assert.deepEqual(seen.map(row => row.end), prior ? [completed.seq] : [completed.seq, completed.seq]);
    assert.ok(session.surface.nodes.includes(pending.seq));
  }, { cachePreservePrefix });
}

await test('three-real-commits-keep-unanswered-tail-until-reply', async ({ engine, session, agent, add, ctx }) => {
  ctx.llm.stream = async function* () {
    yield { type: 'text-delta', text: notes };
    yield { type: 'finish', kind: 'stop' };
  };
  add('user', 'Review old reports.');
  add('assistant', 'First set of reports '.repeat(1200));
  const first = await engine.compactNow(agent, signal(), undefined, true);
  assert.ok(first.continuation);
  add('user', 'Review new reports.');
  add('assistant', 'Second set of reports '.repeat(1200));
  const pending = add('user', 'Which test should I run next?');
  const second = await engine.compactNow(agent, signal(), undefined, false, { fullFold: true });
  assert.equal(session.surface.nodes.at(-1), pending.seq);
  assert.ok(!second.shadowedSeqs.includes(pending.seq));
  const reply = add('assistant', 'Third set of reports '.repeat(1200));
  const third = await engine.compactNow(agent, signal(), undefined, false, { fullFold: true });
  assert.equal(session.surface.replaceGeneration, 3);
  assert.ok(third.shadowedSeqs.includes(pending.seq));
  assert.ok(third.shadowedSeqs.includes(reply.seq));
  for (const result of [first, second, third]) {
    const span = await engine.archive.readSpan(session.id, result.compactionId);
    assert.equal(span.ok, true);
    assert.deepEqual(span.entries.map(entry => entry.seq), result.shadowedSeqs);
  }
}, { cachePreservePrefix: false });

await test('resume-frozen-prefix-reports-remaining-job', async ({ engine, session, add, run, ctx, calls }) => {
  add('user', 'Review the files.');
  add('assistant', 'Earlier reports '.repeat(1800));
  add('user', 'Continue reviewing.');
  add('assistant', 'Later reports '.repeat(1800));
  writeResumableCompaction(engine.sessionState, session.id, {
    jobId: 'job', trigger: 'migration', status: 'interrupted', remainingSeqs: [1, 2, 3, 4], allowForeignFallback: true,
  });
  freezeContinuation(engine.sessionState, session, [1, 2]);
  ctx.llm.stream = async function* (req) {
    calls.push(req);
    yield { type: 'text-delta', text: notes };
    yield { type: 'finish', kind: 'stop' };
  };
  const reply = await run('/compact resume');
  assert.equal(reply.kind, 'success', reply.text);
  const remaining = readResumableCompaction(engine.sessionState, session.id);
  assert.deepEqual(remaining.remainingSeqs, [3, 4]);
  assert.equal(remaining.status, 'interrupted');
  assert.equal(remaining.completedNodes, 2);
  assert.doesNotMatch(reply.text, /completed remaining compaction|完成剩余/);
  assert.match(reply.text, /2 message\(s\) remain.*\/compact resume|剩余 2.*\/compact resume/);
  assert.notEqual(engine.progressTracker.snapshot(session.id).phase, 'done');
  assert.equal(session.surface.replaceGeneration, 1);
  assert.ok(calls.length > 0);
  const prefix = session.surface.nodes[1];
  const before = calls.length;
  ctx.llm.stream = async function* (req) {
    calls.push(req);
    yield { type: 'text-delta', text: summary };
    yield { type: 'finish', kind: 'stop' };
  };
  const finished = await run('/compact resume');
  assert.equal(finished.kind, 'success', finished.text);
  assert.match(finished.text, /completed remaining compaction|完成剩余/);
  assert.equal(readResumableCompaction(engine.sessionState, session.id), null);
  assert.equal(session.surface.nodes[1], prefix);
  assert.equal(session.surface.replaceGeneration, 2);
  assert.ok(calls.length > before);
  assert.equal(engine.progressTracker.snapshot(session.id).phase, 'done');
});

async function seedMigration({ session, add, root }) {
  add('user', 'Read old status.');
  add('assistant', '', { content: [{ type: 'tool-call', name: 'acp_status', id: 'c', callId: 'c', arguments: {} }] });
  add('tool', 'Status output '.repeat(500), { source: { kind: 'tool-result', callId: 'c' }, toolCallId: 'c' });
  add('assistant', 'Done.');
  assert.equal(detectBiliSession(session).variant, 'ranxianglei-proxy-raw');
  const logPath = join(root, 'session.v4.jsonl');
  await writeFile(logPath, session.snapshotEvents().map(event => JSON.stringify(event)).join('\n') + '\n');
  return logPath;
}

await test('migration-no-meter-cannot-clear-breaker-or-report-success', async ({ engine, session, add, ctx, root, calls }) => {
  const logPath = await seedMigration({ session, add, root });
  const before = [...session.surface.nodes];
  engine.sessionState.update(session.id, state => ({ ...state, failures: 3, stopped: true }));
  ctx.tokenMeter.measure = () => { throw new Error('meter unavailable'); };
  await assert.rejects(engine.migrateBiliSession(session, { logPath }), e => e.code === 'BILI_MIGRATION_FAILED');
  assert.equal(engine.sessionState.read(session.id).stopped, true);
  assert.equal(detectBiliSession(session).detected, true);
  assert.deepEqual(session.surface.nodes, before);
  assert.equal(calls.length, 0);
  assert.equal(engine.progressTracker.snapshot(session.id).phase, 'error');
});

await test('migration-cannot-consume-an-unrelated-pending-prefix', async ({ engine, session, add, ctx, root, calls }) => {
  const user = add('user', 'Review the old report.');
  const reply = add('assistant', 'Old report '.repeat(2000));
  const frozen = freezeContinuation(engine.sessionState, session, [user.seq, reply.seq]);
  const logPath = await seedMigration({ session, add, root });
  ctx.llm.stream = async function* (request) {
    calls.push(request);
    yield { type: 'text-delta', text: notes };
    yield { type: 'finish', kind: 'stop' };
  };
  const before = [...session.surface.nodes];
  await assert.rejects(engine.migrateBiliSession(session, { logPath }), e => {
    assert.match(failureExplanation(e), /断点.*\/compact/);
    return e.code === 'BILI_MIGRATION_PENDING_CONFLICT';
  });
  assert.deepEqual(session.surface.nodes, before);
  assert.deepEqual(readPendingContinuation(engine.sessionState, session), frozen);
  assert.equal(engine.sessionState.read(session.id).failures, 0);
  assert.equal(calls.length, 0);
});

await test('deferred-auto-does-not-report-recovery-or-100-percent', async ({ engine, agent, ctx, session, add, calls }) => {
  add('user', 'Read the files.');
  add('assistant', 'Earlier output '.repeat(2100));
  add('user', 'Continue.');
  session.append('turn/start', { turn: 1 });
  const measured = await engine._measure(session);
  engine._resolveSpec = async () => ({
    thresholdTokens: measured.totalTokens - 1000, messageBudgetTokens: measured.totalTokens + 1000,
    retainTokens: 1, policy: engine.config,
  });
  ctx.llm.stream = async function* (req) {
    calls.push(req);
    yield { type: 'finish', kind: 'stop' };
  };
  const results = [];
  for (let i = 0; i < 2; i++) {
    const res = await engine.diagnostics.run(session, { trigger: 'pressure' },
      () => engine.compactIfNeeded(agent, 'pressure', signal()));
    assert.equal(res?.deferred, true);
    assert.equal(res.reasonCode, 'EMPTY_SUMMARY');
    if (i) assert.equal(res.reusedCooldown, true);
    results.push(engine.progressTracker.snapshot(session.id));
  }
  assert.equal(calls.length, 1);
  for (const result of results) {
    assert.equal(result.active, false);
    assert.notEqual(result.phase, 'done');
    assert.notEqual(result.overallPercent, 100);
  }
  const files = await readdir(engine.diagnostics.root);
  assert.equal(files.length, 1);
  const report = JSON.parse(await readFile(join(engine.diagnostics.root, files[0]), 'utf8'));
  assert.equal(report.outcome, 'deferred');
  assert.equal(report.attempts[0].outcome, 'failed');
  // The resolved model can change without a window or plugin settings change.
  session.requestHeader = () => ({ config: { provider: 'p', model: 'new-model' } });
  agent.options.model = 'new-model';
  const retry = await engine.compactIfNeeded(agent, 'pressure', signal());
  assert.equal(retry.deferred, true);
  assert.notEqual(retry.reusedCooldown, true);
  assert.equal(calls.length, 2);
  assert.equal(engine.sessionState.read(session.id).failures, 0);
}, { continuationEnabled: false, cachePreservePrefix: false });

await test('pressure-empty-summary-then-billing-failure-still-counts', async ({ engine, agent, ctx, session, add, calls }) => {
  add('user', 'Read the files.');
  add('assistant', 'Earlier output '.repeat(2100));
  add('user', 'Continue.');
  session.append('turn/start', { turn: 1 });
  const measured = await engine._measure(session);
  engine._resolveSpec = async () => ({
    thresholdTokens: measured.totalTokens - 1000, messageBudgetTokens: measured.totalTokens + 1000,
    retainTokens: 1, policy: engine.config,
  });
  ctx.llm.stream = async function* (req) {
    calls.push(req);
    if (calls.length > 1) throw Object.assign(new Error('Insufficient balance'), { code: 'INSUFFICIENT_BALANCE', status: 402 });
    yield { type: 'finish', kind: 'stop' };
  };
  await assert.rejects(engine.compactIfNeeded(agent, 'pressure', signal()), error => {
    const chain = error.cause?.failures ?? error.failures;
    assert.deepEqual(chain?.map(f => f.code), ['EMPTY_SUMMARY', 'INSUFFICIENT_BALANCE']);
    return true;
  });
  assert.equal(calls.length, 2);
  assert.equal(engine.sessionState.read(session.id).failures, 1);
  assert.equal(engine._deferredCompactions.has(session.id), false);
}, { continuationEnabled: false, cachePreservePrefix: false, summaryRetryCount: 1, summaryRetryDelayMs: 0 });

await test('v2-inline-user-bytes-are-counted-once', async ({ engine, session, agent, add }) => {
  const text = '保留项目说明。🙂';
  add('user', text);
  add('assistant', 'Earlier reports '.repeat(1800));
  const result = await engine._compactRegionCore(1, 2, agent, signal(), { manual: true, policy: engine.config });
  const blocks = session.deriveEventMessage(session.eventAt(session.surface.nodes.at(-1))).content;
  assert.ok(blocks.some(block => block.text?.includes(text)));
  const breakdown = result.checkpointBreakdownBytes;
  assert.equal(breakdown.verbatimUserBytes, Buffer.byteLength(text));
  assert.equal(Object.values(breakdown).reduce((n, x) => n + x, 0),
    blocks.reduce((sum, block) => sum + Buffer.byteLength(block.text ?? ''), 0));
});

await test('breaker-warning-and-error-codes-are-redacted', async ({ engine, agent, session, warnings }) => {
  const credential = 'example' + 'FakeTokenForTesting';
  const error = Object.assign(new Error('Authorization: Bearer ' + credential), { code: 'AUTH' });
  engine._recordFailure(agent, session, error);
  assert.equal(engine.sessionState.read(session.id).stopped, true);
  assert.ok(warnings.some(text => text.includes('compaction disabled')));
  assert.equal(warnings.some(text => text.includes(credential)), false);
  const unsafeCode = 'sk' + '-' + credential;
  const malformed = Object.assign(new Error('opaque failure'), { code: unsafeCode });
  const receipt = await engine.diagnostics.capture(session, malformed);
  assert.equal((await readFile(receipt.path, 'utf8')).includes(unsafeCode), false);
  engine._persistResumableInterrupted(session, {
    jobId: 'redacted-job', trigger: 'migration', remainingSeqs: [0],
  }, malformed, signal());
  assert.equal(JSON.stringify(engine.sessionState.read(session.id)).includes(unsafeCode), false);
  await assert.rejects(engine.progressTracker.withRun(session.id, {}, async () => { throw malformed; }));
  assert.equal(JSON.stringify(engine.progressTracker.snapshot(session.id)).includes(unsafeCode), false);
}, { failureThreshold: 1 });

await test('structured-rate-limit-keeps-quota-and-auth-precedence', async () => {
  for (const cause of [{ status: 429 }, { code: 'RATE_LIMIT' }, { code: 'RATE_LIMITED' },
    { code: 'RATE_LIMIT_EXCEEDED' }, { code: 'TOO_MANY_REQUESTS' }]) {
    const error = { code: 'SUMMARY_ALL_FAILED', cause: { code: 'STREAM_ERROR', cause } };
    assert.match(failureExplanation(error), /限流/);
  }
  assert.match(failureExplanation({ status: 429, code: 'INSUFFICIENT_QUOTA' }), /额度/);
  assert.match(failureExplanation({ status: 403, code: 'RATE_LIMIT' }), /拒绝访问/);
  for (const [first, last, status, text] of [
    ['QUOTA', 'RATE_LIMIT', 429, /限流/],
    ['RATE_LIMIT', 'INSUFFICIENT_QUOTA', 429, /额度/],
    ['QUOTA', 'AUTH', 401, /拒绝访问/],
    ['RATE_LIMIT', 'PAYMENT_REQUIRED', '402', /额度/],
  ]) {
    assert.match(failureExplanation({ code: 'SUMMARY_ALL_FAILED',
      failureCodes: [first, last], cause: { code: last, status } }), text);
  }
});

for (const kind of ['sqlite', 'jsonl', 'error']) {
  await test('backups-checks-live-backend-' + kind, async ({ engine, run }) => {
    engine.transactionAdapter = { backend: { async stat() {
      if (kind === 'error') throw new Error('unavailable');
      return { location: { kind, path: 'session.v4.jsonl' } };
    } } };
    if (kind === 'sqlite') {
      // The host injects persistence even when the stock JSONL adapter is skipped.
      engine.checkpointSourcePersistence = engine.transactionAdapter.backend;
      engine.transactionAdapter = undefined;
    }
    engine.listSessionBackupsFor = () => [{ backupId: 'old-jsonl', present: true, snapshotOnly: false }];
    engine.summarizeBackupsFor = () => ({ originalBackupId: 'old-jsonl' });
    engine.backupStore.readPendingRestore = () => ({ backupId: 'old-jsonl' });
    const reply = await run('/compact backups');
    assert.equal(reply.kind, 'success');
    assert.match(reply.text, /old-jsonl/);
    if (kind === 'jsonl') assert.match(reply.text, /Run \/compact restore|可执行 \/compact restore/);
    else {
      assert.doesNotMatch(reply.text, /Run \/compact restore|to apply|可执行 \/compact restore|自动生效/);
      if (kind === 'sqlite') assert.match(reply.text, /SQLite.*JSONL.*cannot be restored|SQLite.*JSONL.*不可直接/);
    }
  });
}

console.log(JSON.stringify({ passed: results.filter(r => r.pass).length, failed: results.filter(r => !r.pass).length, results }, null, 2));
if (results.some(r => !r.pass)) process.exitCode = 1;
