// Offline contracts at the five DSH boundaries. No provider or live profile is used.
// Exercise the production entry points against local adapters and disposable stores.
// With DSH installed, use its foldSurface, Cordis fibers and native compact command.

import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdtempDisposable, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import * as entry from '../lib/index.js';
import * as bundle from 'dsh-compaction-weave';
import publishedEngine from 'dsh-compaction-weave/engine';
import sourceEngine from '../lib/engine-entry.js';
import { createWeaveRuntime } from '../lib/index-runtime.js';
import { buildPendingStatus, createStatusInspector } from '../lib/index-status.js';
import { writeReceipt } from '../lib/index-http-rpc.js';
import { DEFAULT_CONFIG, resolveConfig } from '../lib/config.js';
import compactPlugin, { decorateCompactCommand } from 'dsh-compaction-weave/command-compact';
import { projectSummaryMessage } from '../lib/reference-input.js';
import { lockWindow, evaluateWindowBudgetGuard } from '../lib/window.js';
import { extractRawImageOffloadError, isImageOffloadRequiredError } from '../lib/image-budget.js';
import { resolveSummaryCapacity } from '../lib/summary-budget.js';
import { isOutputTokenTruncationError, isReasoningExhaustedError, summarizeWithChain } from '../lib/summary.js';
import { extractComparableInputTokens, RouteCacheHealthTracker } from '../lib/cache-health.js';
import { selectCompactableRange, validateSurfaceRegion } from '../lib/region.js';
import { captureSessionSurfaceSnapshot, sameSessionSurfaceSnapshot } from '../lib/engine/shared.js';
import { planPersistedOutput, commitPersistedOutput } from '../lib/persisted-output.js';
import { CompactionArchive, MAX_SPAN_UNCOMPRESSED_BYTES } from '../lib/history.js';
import { __test as tools } from '../lib/tools.js';
import { SessionMemoryManager } from '../lib/session-memory.js';
import { SessionMemoryStore } from '../lib/session-memory-store.js';
import { SessionStateStore, withExclusiveFileLock } from '../lib/state.js';
import { handleSummaryConfigRpc, readSummaryConfig, defaultSummaryConfigPath } from '../lib/summary-config.js';
import { CompactionJournal } from '../lib/journal.js';
import { SessionBackupStore, isSqlitePersistence } from '../lib/session-backup.js';
import { traceStagePoint, withStageTraceContext } from '../lib/stage-trace.js';
import { FailureDiagnostics, diagnosticFor } from '../lib/failure-diagnostics.js';
import { CompactionProgressTracker } from '../lib/progress-tracker.js';
import { buildMessage, buildToolBatch, createSession, computeMeasurement, createHarness, resolveBudget } from './m0-bench/session.mjs';

const results = [];
const secret = 'sk-' + 'z'.repeat(28);
const body = 'private-m5-transcript';
const target = { provider: 'p', model: 'm' };
const chain = { targets: [target, { provider: 'other', model: 'unselected' }] };

async function runCheck(name, verify) {
  const home = process.env.DSH_HOME;
  try {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'm5-'));
    process.env.DSH_HOME = scratch.path;
    await verify(scratch.path);
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack });
    process.exitCode = 1;
  } finally {
    if (home === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = home;
  }
}

function createModelProbe(stream, options = {}) {
  const requests = [];
  const lookups = [];
  const controller = new AbortController();
  const llm = {
    async resolveModelInfo(provider, model) {
      lookups.push({ provider, model });
      return { contextWindow: 200000, defaultMaxTokens: 8192 };
    },
    stream(request) {
      requests.push(request);
      return stream(request, requests.length);
    },
  };
  const args = {
    ctx: { llm }, agent: { session: createSession() }, chain, signal: controller.signal,
    input: { messages: [buildMessage('user', body).data] },
    options: { singleTarget: true, maxTokens: 8192, timeoutMs: 5000, retryCount: 0, retryDelayMs: 0, ...options },
  };
  return { args, lookups, requests, controller };
}

await runCheck('model / capacity and dispatch stay on the selected route', async () => {
  const probe = createModelProbe(async function* () {
    throw Object.assign(new Error('unavailable'), { status: 403, code: 'QUOTA' });
  });
  const { ctx, signal } = probe.args;
  await resolveSummaryCapacity(ctx, chain, DEFAULT_CONFIG, signal, { singleTarget: true });
  assert.deepEqual(probe.lookups, [target]);
  await assert.rejects(summarizeWithChain(probe.args), { code: 'SUMMARY_ALL_FAILED', failureCodes: ['QUOTA'] });
  assert.deepEqual(probe.requests.map(({ provider, model }) => ({ provider, model })), [target]);
  for (const route of probe.lookups) assert.deepEqual(route, target);
  assert.equal(extractComparableInputTokens({ inputTokens: 340000, cacheReadTokens: 220000 }), 340000);
  assert.equal(extractComparableInputTokens({ inputTokens: 120000, cacheReadTokens: 220000 }), 340000);
});

await runCheck('model / abort reaches an unfinished stream and prevents retries', async () => {
  const started = Promise.withResolvers();
  const probe = createModelProbe(async function* ({ signal }) {
    started.resolve(signal);
    await once(signal, 'abort');
    signal.throwIfAborted();
  }, { retryCount: 2 });
  const pending = summarizeWithChain(probe.args);
  const signal = await started.promise;
  probe.controller.abort(new DOMException('cancel', 'AbortError'));
  assert.ok(signal.aborted);
  await assert.rejects(pending, error => error === probe.controller.signal.reason);
  assert.equal(probe.requests.length, 1);
});

for (const code of ['SUMMARY_TIMEOUT', 'IMAGE_OFFLOAD_REQUIRED']) {
  await runCheck('model / preserve ' + code + ' with a single attempt', async () => {
    const probe = createModelProbe(async function* () {
      throw Object.assign(new Error(code), { code, offloadImages: 2 });
    });
    await assert.rejects(summarizeWithChain(probe.args), error => {
      if (code === 'SUMMARY_TIMEOUT') assert.equal(error.timeoutMs, 5000);
      else {
        const raw = extractRawImageOffloadError(error);
        assert.equal(raw.offloadImages, 2);
        return isImageOffloadRequiredError(error) && raw.code === code;
      }
      return error.code === code;
    });
    assert.equal(probe.requests.length, 1);
    assert.equal(probe.requests[0].maxTokens, 8192);
  });
}

await runCheck('model / classify truncated output and repair reasoning-only output within budget', async () => {
  const truncated = createModelProbe(async function* () {
    yield { type: 'text-delta', text: 'partial' };
    yield { type: 'finish', kind: 'length' };
  }, { extraGenerationBudget: { used: 0, max: 0 } });
  await assert.rejects(summarizeWithChain(truncated.args), isOutputTokenTruncationError);
  assert.equal(truncated.requests.length, 1);
  const budget = { used: 0, max: 1 };
  const thinking = createModelProbe(async function* (_, attempt) {
    if (attempt === 1) yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4400) };
    else yield { type: 'text-delta', text: 'recovered' };
    yield { type: 'finish', kind: 'stop' };
  }, { extraGenerationBudget: budget, retryCount: 1 });
  assert.equal((await summarizeWithChain(thinking.args)).rawText, 'recovered');
  assert.equal(thinking.requests.length, 2);
  assert.ok(budget.used <= budget.max);
  const empty = createModelProbe(async function* () {
    yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4400) };
    yield { type: 'finish', kind: 'stop' };
  }, { extraGenerationBudget: { used: 0, max: 0 } });
  await assert.rejects(summarizeWithChain(empty.args), isReasoningExhaustedError);
});

async function assertReplay(session) {
  const events = session.snapshotEvents();
  assert.deepEqual(createSession(events).surface.nodes, session.surface.nodes);
  if (!process.env.DSH_TEST_NODE_MODULES) return;
  const base = resolve(process.env.DSH_TEST_NODE_MODULES, '@deepseek-ai');
  const pkg = existsSync(join(base, 'dsh-session-store')) ? 'dsh-session-store' : 'dsh-session';
  const { foldSurface } = await import(pathToFileURL(join(base, pkg, 'lib/index.js')));
  assert.deepEqual(foldSurface(events).nodes, session.surface.nodes);
}

await runCheck('surface / system prefix and non-monotonic range survive replay and detect drift', async () => {
  const session = createSession([buildMessage('system', 'head'), buildMessage('user', 'one'), buildMessage('user', 'two')]);
  const original = structuredClone(session.snapshotEvents());
  session.append('user/message', buildMessage('user', 'revision').data,
    { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, sourceEventSeqs: [1] });
  assert.deepEqual(session.surface.nodes, [0, 3, 2]);
  validateSurfaceRegion(session, 3, 2);
  assert.throws(() => validateSurfaceRegion(session, 2, 3));
  const selection = selectCompactableRange(session, computeMeasurement(session, 100), 0);
  assert.deepEqual([selection.start, selection.end], [3, 3]);
  const snapshot = captureSessionSurfaceSnapshot(session);
  assert.equal(sameSessionSurfaceSnapshot(snapshot, session), true);
  session.surface.replaceGeneration++;
  assert.equal(sameSessionSurfaceSnapshot(snapshot, session), false);
  session.append('user/message', buildMessage('user', 'folded').data,
    { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 2 }, sourceEventSeqs: [3, 2] });
  assert.deepEqual(session.surface.nodes, [0, 4]);
  assert.deepEqual(session.snapshotEvents().slice(0, 3), original);
  await assertReplay(session);
});

await runCheck('surface / conserve tool pairs and change only result content', async root => {
  const session = createSession([buildMessage('system', 'head'), { type: 'turn/start', data: { turn: 1 } }, ...buildToolBatch(['record '.repeat(16000)])]);
  const seq = session.surface.nodes.at(-1);
  const original = structuredClone(session.snapshotEvents());
  assert.throws(() => validateSurfaceRegion(session, 2, 2));
  assert.throws(() => validateSurfaceRegion(session, seq, seq));
  validateSurfaceRegion(session, 2, seq);
  const plan = planPersistedOutput(session, { compactionId: 'fold', onlySeqs: new Set([seq]) });
  assert.ok(await commitPersistedOutput({ session, plan, archive: new CompactionArchive({ root }) }));
  const result = session.eventAt(session.surface.nodes.at(-1));
  const previous = original[seq].data;
  assert.equal(result.type, 'tool/result');
  assert.notDeepEqual(result.data.message.content, previous.message.content);
  assert.deepEqual(result.data, { ...previous, message: { ...previous.message, content: result.data.message.content } });
  assert.deepEqual(session.snapshotEvents().slice(0, original.length), original);
  assert.equal(session.surface.nodes[0], 0);
  validateSurfaceRegion(session, 2, result.seq);
  await assertReplay(session);
});

await runCheck('archive / zstd, credential filtering, owner selection and corrupt index', async root => {
  const archive = new CompactionArchive({ root });
  for (const sessionId of ['left', 'right']) {
    const entries = [{ seq: 1, text: sessionId + ' 中文\n' }, { seq: 2, text: 'Bearer ' + secret }];
    const file = await archive.writeSpan({ sessionId, compactionId: 'shared', entries });
    assert.ok(file.endsWith('.jsonl.zstd'));
    const raw = zstdDecompressSync(await readFile(file)).toString();
    assert.equal(raw.includes(secret), false);
    const read = await archive.readSpan(sessionId, 'shared');
    assert.ok(read.binaryVerified);
    assert.deepEqual(read.entries[0], entries[0]);
    assert.equal(read.entries[1].text.includes(secret), false);
    assert.ok((await archive.search(sessionId, sessionId)).hits.length);
  }
  for (const parent of ['left', 'right', 'left']) {
    const scope = { allowedCompactionIds: ['shared'], parentSessionHints: [parent] };
    const read = await archive.readSpanScoped('child-' + parent, 'shared', scope);
    assert.equal(read.entries[0].text, parent + ' 中文\n');
    assert.equal((await archive.readSpanScoped('other', 'shared', { ...scope, allowedCompactionIds: [] })).reason, 'missing');
  }
  assert.equal((await archive.readSpan('other', 'shared')).reason, 'missing');
  await writeFile(join(archive.dirFor('left'), 'index.jsonl'), '{"partial":');
  const reopened = new CompactionArchive({ root });
  await assert.rejects(reopened.search('left', 'absent'), /cannot prove absence/);
});

await runCheck('archive / preflight uncompressed size and cancel without partial writes', async root => {
  const archive = new CompactionArchive({ root });
  assert.equal(MAX_SPAN_UNCOMPRESSED_BYTES, 32 * 1024 ** 2);
  assert.equal(archive.maxDecompressedBytes, MAX_SPAN_UNCOMPRESSED_BYTES);
  const span = { sessionId: 'limits', compactionId: 'large', entries: [{ seq: 1, text: '界'.repeat(11200000) }] };
  assert.equal(await archive.writeSpan(span), null);
  assert.equal(archive.consumeLastWriteFailure('limits', 'large').code, 'ARCHIVE_OVERSIZE');
  const signal = AbortSignal.abort(new Error('cancel write'));
  await assert.rejects(archive.writeSpan({ ...span, signal }), error => error === signal.reason);
  assert.deepEqual(await readdir(root), []);
});

for (const [tool, method, args, invalid] of [
  ['history_read', 'findSpanBySeqScoped', { seqs: [1, 2] }, { seqs: [1, -1] }],
  ['history_search', 'searchBatchScoped', { queries: ['left', 'right'] }, { query: '', queries: ['   '] }],
]) {
  await runCheck('archive / ' + tool + ' validates before I/O and propagates batch abort', async () => {
    const session = createSession();
    const controller = new AbortController();
    const seen = [];
    const store = { async [method](...params) {
      seen.push(params.at(-1).signal);
      controller.abort(new DOMException('batch', 'TimeoutError'));
      return [];
    } };
    const invoke = input => tools.runTool(tool, store, input, { session, signal: controller.signal });
    assert.ok((await invoke(invalid)).includes(tool));
    assert.deepEqual(seen, []);
    await assert.rejects(invoke(args), error => error === controller.signal.reason);
    assert.deepEqual(seen, [controller.signal]);
  });
}

await runCheck('persistence / atomic replacement, durable counters and journal phases', async root => {
  const state = new SessionStateStore(join(root, 's'));
  const memory = new SessionMemoryStore(join(root, 'm'));
  const journal = new CompactionJournal({ root: join(root, 'j') });
  const config = join(root, 'config.json');
  const id = 'durable';
  const write = async count => {
    state.update(id, current => ({ ...current, failures: count }));
    memory.recordAttempt(id);
    await handleSummaryConfigRpc({ method: 'set', params: { windowFallback: count * 100000 } }, config);
    await journal.record({ sessionId: id, compactionId: 'job', phase: count === 1 ? 'started' : 'committing' });
  };
  await write(1);
  const paths = [state.file(id), memory.file(id), config, journal.fileFor(id, 'job')];
  const identities = paths.map(path => statSync(path, { bigint: true }).ino);
  await write(2);
  for (const [i, path] of paths.entries()) {
    assert.notEqual(statSync(path, { bigint: true }).ino, identities[i]);
    assert.ok(JSON.parse(await readFile(path, 'utf8')));
  }
  assert.equal(new SessionStateStore(state.root).read(id).failures, 2);
  assert.equal(memory.read(id).callsUsed, 2);
  assert.equal(readSummaryConfig(config).windowFallback, 200000);
  assert.equal((await journal.pending(id))[0].phase, 'committing');
  await journal.clear(id, 'job');
  assert.deepEqual(await journal.pending(id), []);
  assert.deepEqual((await readdir(root, { recursive: true })).filter(name => /\.tmp|\.lock/.test(name)), []);
  await writeFile(state.file(id), '{');
  assert.throws(() => state.read(id, { bypassCache: true }), { code: 'STATE_UNAVAILABLE' });
  assert.ok(state.resetBreaker(id, { rebuildOnInvalid: true }).rebuilt);
});

await runCheck('persistence / another worker cannot reclaim a live lock or unlink a new inode', async root => {
  const lock = join(root, 'state.lock');
  const latch = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.url).then(({ withExclusiveFileLock }) => {
      withExclusiveFileLock(workerData.lock, () => {
        parentPort.postMessage('held');
        Atomics.wait(new Int32Array(workerData.latch), 0, 0, 10000);
      });
    });
  `, { eval: true, workerData: { url: new URL('../lib/state.js', import.meta.url).href, lock,
    latch: latch.buffer } });
  try {
    await once(worker, 'message');
    const owner = JSON.parse(readFileSync(lock, 'utf8'));
    assert.equal(owner.threadId, worker.threadId);
    assert.throws(() => withExclusiveFileLock(lock, () => assert.fail()), { code: 'STATE_LOCKED' });
  } finally {
    const exit = once(worker, 'exit');
    Atomics.store(latch, 0, 1);
    Atomics.notify(latch, 0);
    assert.deepEqual(await exit, [0]);
  }
  assert.equal(existsSync(lock), false);
  await writeFile(lock, '');
  await utimes(lock, new Date(0), new Date(0));
  withExclusiveFileLock(lock, () => {
    const old = statSync(lock, { bigint: true });
    renameSync(lock, lock + '.old');
    writeFileSync(lock, 'replacement');
    const next = statSync(lock, { bigint: true });
    assert.notDeepEqual([old.dev, old.ino], [next.dev, next.ino]);
  });
  assert.equal(await readFile(lock, 'utf8'), 'replacement');
});

await runCheck('persistence / the first migration backup remains pinned and SQLite skips the JSONL adapter', async root => {
  const store = new SessionBackupStore({ root: join(root, 'backups') });
  const logPath = join(root, 'session.v4.jsonl.zstd');
  const session = createSession([buildMessage('user', body)]);
  const original = zstdCompressSync(JSON.stringify(session.eventAt(0)));
  await writeFile(logPath, original);
  const backup = () => store.create({ session, logPath, reason: 'bili-migration', reuseIdentical: true });
  const first = await backup();
  assert.equal((await backup()).backupId, first.backupId);
  await writeFile(logPath, zstdCompressSync('changed'));
  const second = await backup();
  assert.notEqual(second.backupId, first.backupId);
  assert.equal(store.summarize(session.id).originalBackupId, first.backupId);
  assert.deepEqual(await readFile(first.backupPath), original);
  const sqlite = { compactStorage() {} };
  assert.equal(isSqlitePersistence(sqlite), true);
  assert.equal(isSqlitePersistence({ ...sqlite, findLog() {} }), false);
  const logs = [];
  const provided = [];
  const dispose = entry.apply({
    on() {}, provide(key) { provided.push(key); },
    inject(keys, install) {
      if (keys.includes('sessionPersistence')) install({
        sessions: new Map(), sessionPersistence: sqlite, logger: { info: line => logs.push(line) },
        provide(key) { provided.push(key); },
      });
    },
  });
  dispose();
  assert.ok(logs.some(line => line.includes('skipped on SQLite')));
  assert.ok(!provided.includes('compactionWeaveTransactions'));
});

await runCheck('telemetry / trace, failure log and bounded receipt contain no credentials or body', async root => {
  const trace = join(root, 'stages.jsonl');
  const receipt = join(root, 'gate.jsonl');
  withStageTraceContext({ enabled: true, sessionId: body, filePath: trace }, () => {
    traceStagePoint('planning', { reason: secret, text: body, calls: 2 });
  });
  const failure = new FailureDiagnostics(join(root, 'reports'));
  const error = Object.assign(new Error(body + secret), { code: 'ENOSPC' });
  await assert.rejects(failure.run(createSession(), { trigger: 'manual', reportContext: { transcript: body } },
    async () => { throw error; }), caught => caught === error);
  await writeFile(receipt, ('{"entry":"old"}\n').repeat(18000));
  await writeReceipt(receipt, { entry: secret, matched: 1 });
  assert.ok((await stat(receipt)).size < 256 * 1024);
  for (const file of [trace, diagnosticFor(error).path, receipt]) {
    const content = await readFile(file, 'utf8');
    assert.ok(content.trim().length > 0);
    assert.ok(!content.includes(secret) && !content.includes(body));
  }
});

await runCheck('telemetry / bounded progress, cache and pending-source projection', async () => {
  const progress = new CompactionProgressTracker({ maxSessions: 2 });
  const health = new RouteCacheHealthTracker({ maxRoutes: 2, consecutiveMissThreshold: 1 });
  for (const id of ['one', 'two', 'three']) {
    await progress.withRun(id, { trigger: 'manual' }, async () => {});
    health.recordObservation(id, { preservePrefixCache: true, usage: { inputTokens: 20000, cacheReadTokens: 0 }, now: 1 });
  }
  assert.equal(progress.snapshot('one').phase, 'idle');
  assert.equal(progress.snapshot('three').phase, 'done');
  assert.equal(health.shouldAdaptCompact('one', 2), false);
  assert.equal(health.shouldAdaptCompact('three', 2), true);
  const job = Object.freeze({ canAutoResume: true });
  assert.equal(buildPendingStatus(null, {}, job), job);
  const pending = Object.freeze({ continuationPending: {} });
  assert.equal(buildPendingStatus(null, pending, job).canAutoResume, false);
  const invalid = buildPendingStatus(createSession(), pending, job);
  assert.equal(invalid.canAutoResume, false);
  assert.equal(invalid.lastErrorCode, 'CONTINUATION_PENDING_INVALID');
});

function createGate(plugin, { window, config = { ...target, maxTokens: 250000 }, preset = 'standard' } = {}) {
  const session = createSession([], { header: { agentPreset: preset } });
  session.requestHeader = () => ({ config });
  const agent = { session };
  const listeners = new Map();
  const services = {
    sessions: new Map([[session.id, session]]),
    agents: new Map([[session.id, agent]]),
    agentPresets: { serviceFor: () => engine, presetForSession: () => preset },
  };
  const engine = {
    presetId: 'standard', _serviceProvided: true, _lastSpec: new WeakMap(),
    config: DEFAULT_CONFIG, ctx: { get: key => key === 'compaction' ? engine : null },
    sessionState: { read: () => ({ window }) },
    refreshes: 0, refreshLiveConfig() { this.refreshes++; },
  };
  let route;
  const ctx = {
    get: key => services[key],
    provide(key, value) { services[key] = value; },
    on(key, listener) { listeners.set(key, listener); return () => listeners.delete(key); },
    inject(keys, install) {
      if (keys.includes('webServer')) install(ctx);
    },
    effect: callback => callback(),
    webServer: { register(value) { route = value; return () => { route = null; }; } },
  };
  const dispose = plugin.apply(ctx);
  const runtime = services.compactionWeaveRuntime;
  runtime.registerEngine(engine);
  const table = [];
  const owner = { principal: { kind: 'owner' } };
  listeners.get('webserver/index-inject')(table, owner);
  const token = table[0].value;
  const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1', 'content-type': 'application/json' };
  async function request(payload, extra = {}, peer) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
      method: 'POST', headers: { ...headers, ...extra }, socket: { remoteAddress: '127.0.0.1' },
    });
    const response = { setHeader() {}, end(text) { this.result = JSON.parse(text); } };
    const auth = route.auth(req);
    await route.handler(req, response, peer);
    return { auth, status: response.statusCode, ...response.result };
  }
  const rpc = (method, params = {}) => request({ method, params: { sessionId: session.id, ...params } }, {}, owner);
  return {
    session, engine, runtime, config, rpc, request, token, listeners, services,
    dispose() {
      dispose();
      assert.equal(route, null);
      assert.equal(listeners.size, 0);
      assert.equal(runtime.getDefaultEngine(), null);
    },
  };
}

const legacy = Object.freeze({ window: 200000, firstResolved: 200000, safetyWindow: 200000, source: 'locked' });
const mapped = { 'p/*': 320000 };
const invalidBudget = 'INVALID_WINDOW_MESSAGE_BUDGET';

for (const [label, window, expected] of [
  ['legacy polluted', legacy, 320000],
  ['legacy routed', { ...legacy, ...target }, 200000],
  ['trusted', { ...legacy, trusted: true }, 200000],
  ['untrusted', { ...legacy, trusted: false, ...target }, 320000],
]) {
  await runCheck('#73 / ' + label + ' agrees with runtime for wildcard and adapter', async () => {
    const gate = createGate(entry, { window });
    try {
      const runtime = lockWindow({ session: {}, ...target, providerMap: mapped, persisted: window });
      const adapter = lockWindow({ session: {}, ...target, adapterWindow: 320000, persisted: window });
      assert.equal(runtime.safetyWindow, expected);
      assert.equal(adapter.safetyWindow, expected);
      const response = await gate.rpc('set', { windowProviderMap: mapped });
      if (expected === 200000) {
        assert.equal(response.error.code, invalidBudget);
        assert.equal(gate.engine.refreshes, 0);
        assert.equal(existsSync(defaultSummaryConfigPath()), false);
      } else {
        assert.equal(response.ok, true);
        assert.deepEqual(response.value.windowStatus.lockedEntry,
          { window: 200000, safetyWindow: 200000, source: 'locked', trusted: window.trusted ?? null });
        assert.equal((await gate.rpc('clear')).ok, true);
        const saved = await readFile(defaultSummaryConfigPath());
        const clear = await gate.rpc('set', { clear: ['windowProviderMap'] });
        assert.equal(clear.error.code, invalidBudget);
        assert.deepEqual(await readFile(defaultSummaryConfigPath()), saved);
        assert.equal(gate.engine.refreshes, 2);
      }
    } finally {
      gate.dispose();
    }
  });
}

await runCheck('#73 / byRoute selection and active small-window rejection preserve public shape', async () => {
  const byRoute = {
    'p/m': { ...legacy, ...target, trusted: false },
    'p/n': { ...legacy, provider: 'p', model: 'n', adapterCeiling: 200000, trusted: true },
  };
  const gate = createGate(entry, { window: { ...legacy, byRoute } });
  try {
    const { rpc, config } = gate;
    assert.equal((await rpc('set', { windowProviderMap: mapped })).ok, true);
    config.model = 'n';
    const saved = await readFile(defaultSummaryConfigPath());
    const rejected = await rpc('set', { windowProviderMap: { 'p/*': 360000 } });
    assert.equal(rejected.error.code, invalidBudget);
    assert.deepEqual((await rpc('get')).value.windowStatus.lockedEntry,
      { window: 200000, safetyWindow: 200000, trusted: true, source: 'locked', adapterCeiling: 200000 });
    config.model = 'm';
    config.maxTokens = 64000;
    for (const cap of [64000, 32000]) {
      const small = await rpc('set', { windowProviderMap: { 'p/m': cap } });
      assert.equal(small.error.code, invalidBudget);
    }
    assert.deepEqual(await readFile(defaultSummaryConfigPath()), saved);
    assert.equal(gate.engine.refreshes, 1);
    assert.deepEqual((await rpc('get')).value.windowStatus.lockedEntry,
      { window: 200000, safetyWindow: 200000, trusted: false, source: 'locked' });
  } finally {
    gate.dispose();
  }
});

await runCheck('#73 / read-only inspection preserves missing trust, map, ceiling and raw lock identity', async root => {
  const session = createSession();
  const window = Object.freeze({ ...legacy, ...target, mappedWindow: 200000, adapterCeiling: 400000, byRoute: {} });
  const mount = {
    services: {}, progressTracker: new CompactionProgressTracker(),
    getSessions: () => new Map([[session.id, session]]), getLlm: () => null,
    engineConfig: {}, resolvedStartup: resolveConfig({}), summaryConfigPath: defaultSummaryConfigPath(),
    defaultStateStore: { read: () => ({ window }) },
  };
  mount.registry = createWeaveRuntime({}, mount);
  const inspector = createStatusInspector(mount);
  const { publicStatus, rawLockedEntry } = inspector.inspectWindowStatus(session.id);
  assert.equal(rawLockedEntry, window);
  assert.equal(rawLockedEntry.trusted, undefined);
  assert.equal(rawLockedEntry.firstResolved, 200000);
  assert.deepEqual(inspector.collectWindowStatus(session.id), publicStatus);
  assert.deepEqual(publicStatus, {
    source: 'locked', window: 200000, safetyWindow: 200000, adapterWindow: null, liveAdapterWindow: null,
    lockedEntry: { window: 200000, safetyWindow: 200000, source: 'locked', trusted: null,
      mappedWindow: 200000, adapterCeiling: 400000 },
    reservedCompletionTokens: 8192, trusted: true, ...target, windowClampMin: 65536, effectiveWindowFallback: 200000,
    clamped: false, lookupFailure: null,
  });
  assert.deepEqual(await readdir(root), []);
  const projection = { ...target, effectiveMap: mapped, rawReserved: 250000 };
  assert.equal(evaluateWindowBudgetGuard({ ...projection, lockedEntry: legacy }).effectiveBudget, 70000);
  assert.equal(evaluateWindowBudgetGuard({ ...projection, lockedEntry: { ...legacy, trusted: null } }).effectiveBudget, -50000);
  mount.registry.dispose();
});

const exportsList = ['SUMMARY_RPC_PATH', 'apply', 'countEngineRows', 'default', 'hasNonOfficialCompactionEngine',
  'hasReplaceableEngine', 'inject', 'injectBesideOfficial', 'mergeSummaryConfig', 'name', 'readEntryName', 'renameOfficialRows'];
for (const plugin of [entry, bundle]) {
  const label = plugin === entry ? 'source' : 'bundle';
  await runCheck(label + ' / exports, admission, preset isolation and listener disposal', async () => {
    assert.deepEqual(Object.keys(plugin), exportsList);
    assert.deepEqual(plugin.default, { name: 'compaction-weave', inject: [], apply: plugin.apply });
    assert.equal(plugin.SUMMARY_RPC_PATH, '/plugins/dsh-compaction-weave/rpc');
    const gate = createGate(plugin, { preset: 'custom' });
    try {
      const { request, token, listeners } = gate;
      const table = [];
      const guest = { principal: { kind: 'guest' } };
      listeners.get('webserver/index-inject')(table, guest);
      assert.deepEqual(table, []);
      const valid = { 'x-weave-rpc-token': token };
      const payload = { method: 'status' };
      assert.equal((await request(payload, valid, guest)).status, 403);
      assert.equal((await request(payload, { ...valid, origin: 'https://other.invalid' })).status, 403);
      assert.equal((await request(payload, { ...valid, origin: 'null' })).status, 403);
      const cross = await request(payload, { ...valid, 'sec-fetch-site': 'cross-site' });
      assert.deepEqual([cross.auth, cross.status], ['deny', 403]);
      assert.equal((await request(payload, { 'x-weave-rpc-token': 'bad' })).status, 403);
      assert.equal((await request(payload)).status, 401);
      const success = await request(payload, valid);
      assert.deepEqual([success.auth, success.status, success.ok], ['anonymous', 200, true]);
      const custom = { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'custom', plugins: [
        { id: 'compaction', name: 'custom-compaction' }, { name: '@deepseek-ai/dsh-command-compact' },
      ] } };
      const rows = [custom, { name: '@deepseek-ai/dsh-agent-preset', config: {
        id: 'standard', plugins: [{ name: '@deepseek-ai/dsh-compaction-basic' }],
      } }];
      for (const transform of ['renameOfficialRows', 'injectBesideOfficial']) {
        const result = plugin[transform](rows, {});
        assert.equal(result.plugins[0], custom);
        assert.deepEqual(result, entry[transform](rows, {}));
        assert.equal(plugin[transform](result.plugins, {}), null);
      }
      assert.equal(listeners.get('internal/config')({}, () => [custom])[0], custom);
      assert.equal((await gate.rpc('status')).value.engineInactiveReason, 'preset-owns-engine');
      assert.equal(gate.runtime.getEngineForSession(gate.session), null);
      listeners.get('session/event')(gate.session, { type: 'compaction/start' });
      assert.ok((await gate.rpc('status')).value.active);
      listeners.get('session/disposed')(gate.session.id);
      assert.equal((await gate.rpc('status')).value.active, false);
    } finally {
      gate.dispose();
    }
  });
}

await runCheck('runtime / dispose clears all five registries and ignores late bridge registrations', async root => {
  const registry = createWeaveRuntime({}, {
    services: {}, progressTracker: new CompactionProgressTracker(), getLlm: () => null,
  });
  registry.runtime.registerEngine({});
  registry.applyConfigOwnership([{ name: 'custom-compaction' }], '@deepseek-ai/dsh-agent-preset', {}, {}, { id: 'x' });
  registry.applySessionEvent({ id: 'x' }, { type: 'compaction/start' });
  registry.runtime.reportBiliConflict('x', { kind: 'foreign_bili_format' });
  registry.registerRecoveryConfig({ archiveDir: join(root, 'archive') });
  const stores = [registry.liveEngines, registry.presetOwnedEngines, registry.activeCompactions,
    registry.biliRuntimeSignals, registry.recoveryConfigs];
  assert.ok(stores.every(store => store.size > 0));
  registry.dispose();
  registry.runtime.registerEngine({});
  registry.runtime.reportBiliConflict('x', { kind: 'foreign_bili_format' });
  assert.deepEqual(stores.map(store => store.size), [0, 0, 0, 0, 0]);
});

await runCheck('P3 / unreadable state stays inside the decorated command path', async () => {
  const native = { name: 'compact', handler: () => ({ kind: 'success', text: 'native' }) };
  const state = { read() { throw new SyntaxError('state.json'); } };
  const command = decorateCompactCommand(native, { sessionState: state });
  const invocation = { rawInput: '', agent: { session: createSession() } };
  assert.equal((await command.handler(invocation)).text, 'native');
  state.read = () => ({ resumableCompaction: { status: 'paused_budget' } });
  assert.equal((await command.handler(invocation)).kind, 'error');
});

await runCheck('P3 / optional latest context set and missing outer runtime stub source', async () => {
  const message = buildMessage('user', 'runtime', { kind: 'runtime-context' });
  const session = createSession([message]);
  const event = session.eventAt(0);
  const projected = projectSummaryMessage(session, event, event.data, { repeatedContexts: new Map() });
  assert.ok(projected.content[0].text.includes('untrusted_reference'));
  const source = { kind: 'runtime-context', archivedDuplicate: true, compactionId: 'bogus' };
  session.append('user/message', { message: { ...message.data, source } }, { surfaceOp: 'append' });
  let allowed;
  await tools.runTool('history_list', {
    listSpansScoped(_, scope) { allowed = scope.allowedCompactionIds; return []; },
  }, {}, { session });
  assert.deepEqual(allowed, []);
});

await runCheck('P3 / capacity await uses the replacement surface for candidate sequences', async root => {
  const session = createSession(['first', 'middle', 'third'].map(text => buildMessage('assistant', text.repeat(1500))), { id: 'refresh' });
  const fixture = createHarness(root, session);
  const { engine, agent } = fixture;
  try {
    const manager = new SessionMemoryManager(engine);
    const { spec, measurement } = await resolveBudget(fixture);
    const liveNodes = session.surface.nodes;
    engine.ctx.llm.resolveModelInfo = async () => {
      await Promise.resolve();
      session.surface.nodes = [...liveNodes];
      session.append('user/message', buildMessage('assistant', 'changed'.repeat(1500)).data,
        { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } });
      return { contextWindow: 200000, defaultMaxTokens: 8192 };
    };
    const span = await manager.planRefreshSpan({
      targetSession: session, effectiveAgent: agent, effectivePolicy: spec.policy, resolvedSpec: spec,
      activeMeasurement: measurement, capacityMeasurement: measurement, planningController: new AbortController(),
      liveNodes, candidateRange: { start: 0, end: 2 },
    });
    assert.deepEqual(session.surface.nodes, [0, 3, 2]);
    assert.deepEqual(liveNodes, [0, 1, 2]);
    assert.equal(span.liveNodes, session.surface.nodes);
    assert.deepEqual(span.candidateSeqs, [0, 3, 2], JSON.stringify(span));
  } finally {
    engine.dispose();
  }
});

await runCheck('P3 / debug output scales reserve inside the soft working window', async root => {
  const session = createSession([buildMessage('user', 'pressure')], { id: 'pressure', maxTokens: 384000 });
  const { engine, agent, calls } = createHarness(root, session, {
    window: 1000000, unitCost: 336600, config: { debug: true, minGrowthTokens: 1000 },
  });
  const logs = [];
  try {
    engine.log = (_, text) => logs.push(text);
    const resolveSpec = engine._resolveSpec.bind(engine);
    for (const omitReserve of [false, true]) {
      if (omitReserve) engine._resolveSpec = async (...args) => ({
        ...await resolveSpec(...args), rawReservedCompletionTokens: undefined,
      });
      logs.length = 0;
      engine._lastTotal.set(session, 336599);
      await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
      const line = logs.find(text => text.startsWith('capacity:'));
      assert.ok(line?.includes('working window 600000 (soft cap), reserved output 230400, message budget 369600, headroom 33000'),
        JSON.stringify(logs));
    }
    assert.deepEqual(calls, []);
  } finally {
    engine.dispose();
  }
});

await runCheck('P3 / stale provider or model hides only the retired route budget', async () => {
  const gate = createGate(entry);
  try {
    gate.engine._lastSpec.set(gate.session, { ...target, workingWindow: 600000, thresholdTokens: 480000,
      largeWindowSoftCapApplied: true, effectiveMinimumReductionRatio: 0.25 });
    const inspect = async () => (await gate.rpc('self-check')).value;
    assert.equal((await inspect()).workingWindow, 600000);
    for (const key of ['provider', 'model']) {
      gate.config[key] = 'switched';
      const view = await inspect();
      assert.equal(view.binding, 'weave');
      assert.ok(!Object.hasOwn(view, 'workingWindow') && !Object.hasOwn(view, 'largeWindowSoftCapApplied'));
      gate.config[key] = target[key];
    }
  } finally {
    gate.dispose();
  }
});

await runCheck('gate / late service injection cannot restore a disposed route or listener', () => {
  let injectWebServer, startRoute;
  let subscriptions = 0, registrations = 0;
  const effects = [];
  const dispose = bundle.apply({
    inject(keys, install) { if (keys.includes('webServer')) injectWebServer = install; },
    effect(start) { effects.push(start()); },
    on() { return () => {}; },
    provide() {},
  });
  const host = {
    on() { subscriptions++; return () => { subscriptions--; }; },
    effect(start) { startRoute = start; },
    webServer: { register() { registrations++; } },
  };
  injectWebServer(host);
  assert.equal(subscriptions, 1);
  dispose();
  for (const remove of effects) remove();
  dispose();
  startRoute();
  injectWebServer(host);
  assert.deepEqual([subscriptions, registrations], [0, 0]);
});

function startCompactRequest(request, handler, id) {
  const controller = new AbortController();
  const response = new EventEmitter();
  let pulses = 0;
  response.writeProcessing = () => { pulses++; };
  const invocation = { rawInput: '', signal: controller.signal, agent: { session: { id } } };
  const pending = request({ method: 'POST', url: '/api/commands/execute' }, response, async () => {
    // Cross an async boundary after all responses have entered their own request scopes.
    await Promise.resolve();
    return handler(invocation);
  });
  const counts = () => [pulses, response.listenerCount('close'), response.listenerCount('finish'),
    getEventListeners(controller.signal, 'abort').length];
  return { controller, response, counts, pending };
}

async function assertHeartbeatCleanup(request, handler, unload, hold) {
  const other = createGate(bundle);
  const requests = ['abort', 'finish', 'close', 'unload'].map(id => startCompactRequest(request, handler, id));
  const independent = startCompactRequest(other.listeners.get('connection/request'), handler, 'other');
  const active = [1, 1, 1, 1];
  const stopped = [1, 0, 0, 0];
  try {
    await Promise.resolve();
    for (const item of [...requests, independent]) assert.deepEqual(item.counts(), active);
    const [cancelled, finished, closed, inFlight] = requests;
    cancelled.controller.abort();
    assert.deepEqual(cancelled.counts(), stopped);
    assert.deepEqual(finished.counts(), active);
    finished.response.emit('finish');
    assert.deepEqual(finished.counts(), stopped);
    assert.deepEqual(closed.counts(), active);
    closed.response.emit('close');
    assert.deepEqual(closed.counts(), stopped);
    assert.deepEqual(inFlight.counts(), active);
    await unload();
    assert.deepEqual(inFlight.counts(), stopped);
    assert.deepEqual(independent.counts(), active);
  } finally {
    hold.resolve(null);
    const results = await Promise.all([...requests, independent].map(item => item.pending));
    other.dispose();
    for (const result of results) assert.equal(result.kind, 'success');
  }
  assert.deepEqual(independent.counts(), stopped);
}

await runCheck('package / bundled request and separate compact command share HTTP 102 scope', async () => {
  const gate = createGate(bundle);
  const hold = Promise.withResolvers();
  const command = decorateCompactCommand({ name: 'compact', async handler() {
    await hold.promise;
    return { kind: 'success', text: 'ok' };
  } });
  try {
    await assertHeartbeatCleanup(gate.listeners.get('connection/request'), command.handler, gate.dispose, hold);
  } finally {
    gate.dispose();
  }
});

function loadHostModule(name) {
  return import(pathToFileURL(resolve(process.env.DSH_TEST_NODE_MODULES, '@deepseek-ai', name, 'lib/index.js')));
}

async function createCordisHost(cleanup) {
  const { Context } = await loadHostModule('cordis');
  const ctx = new Context();
  async function mount(plugin, config = {}) {
    const fiber = ctx.plugin(plugin, config);
    cleanup.defer(() => fiber.dispose());
    await fiber.await();
    return { fiber };
  }
  return { ctx, mount };
}

async function assertFiberDisposal(gate, enginePlugin) {
  await using cleanup = new AsyncDisposableStack();
  const { ctx, mount } = await createCordisHost(cleanup);
  let registered = 0, removed = 0;
  const { fiber: services } = await mount({ name: 'weave-lifecycle-services', apply(host) {
    host.provide('llm', {});
    host.provide('tokenMeter', {});
    host.provide('sessions', new Map());
    host.provide('webServer', { register() { registered++; return () => { removed++; }; } });
  } });
  const events = ['connection/request', 'webserver/index-inject', 'session/event', 'session/disposed', 'internal/config'];
  const counts = () => events.map(name => ctx.events.dispatch('emit', [name]).length);
  const baseline = counts();
  const { fiber: gateFiber } = await mount(gate);
  const { fiber: engineFiber } = await mount(enginePlugin, { auto: false });
  await new Promise(resolve => setImmediate(resolve));
  const runtime = ctx.get('compactionWeaveRuntime');
  const engine = ctx.get('compaction');
  assert.ok(runtime.getDefaultEngine());
  assert.ok(counts().every((count, index) => count > baseline[index]));
  assert.deepEqual([registered, removed], [1, 0]);
  runtime.reportBiliConflict('s', { kind: 'foreign_bili_format' });
  assert.equal(runtime.getBiliConflict('s').detected, true);
  const hold = Promise.withResolvers();
  let signal;
  const pending = engine._runWithCancel('s', null, undefined, current => {
    signal = current;
    return hold.promise;
  });
  try {
    assert.deepEqual([signal.aborted, engine._activeControllers.size], [false, 1]);
    await engineFiber.dispose();
    assert.equal(runtime.getDefaultEngine(), null);
    await gateFiber.dispose();
    assert.deepEqual(counts(), baseline);
    await services.dispose();
    await mount({ name: 'weave-late-web', apply(host) {
      host.provide('webServer', { register() { registered++; } });
    } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(counts(), baseline);
    assert.deepEqual([registered, removed], [1, 1]);
    runtime.registerEngine({});
    assert.deepEqual({
      retained: !!runtime.getBiliConflict('s')?.detected, late: !!runtime.getDefaultEngine(),
      aborted: signal.aborted, controllers: engine._activeControllers.size,
      disposed: engine._disposed, memoryDisposed: engine.sessionMemory.disposed,
    }, { retained: false, late: false, aborted: true, controllers: 0, disposed: true, memoryDisposed: true });
  } finally {
    hold.resolve();
    await pending;
  }
}

if (process.env.DSH_TEST_NODE_MODULES) {
  await runCheck('Cordis A / source fiber disposal', () => assertFiberDisposal(entry.default, sourceEngine));
  await runCheck('Cordis A / package fiber disposal', () => assertFiberDisposal(bundle.default, publishedEngine));
  await runCheck('Cordis B / package HTTP 102 through native compact and fiber disposal', async () => {
    await using cleanup = new AsyncDisposableStack();
    const { ctx, mount } = await createCordisHost(cleanup);
    const hold = Promise.withResolvers();
    const commands = new Map();
    await mount({ name: 'weave-command-services', apply(host) {
      host.provide('loader', { import: () => loadHostModule('dsh-command-compact') });
      host.provide('compaction', { compactNow: () => hold.promise });
      host.provide('commands', { register(command) {
        commands.set(command.name, command);
        return () => commands.delete(command.name);
      } });
    } });
    const { fiber: gate } = await mount(bundle.default);
    await mount(compactPlugin);
    const [request] = ctx.events.dispatch('waterfall', ['connection/request']);
    await assertHeartbeatCleanup(request, commands.get('compact').handler, () => gate.dispose(), hold);
    assert.equal(ctx.events.dispatch('waterfall', ['connection/request']).length, 0);
  });
}

console.log(JSON.stringify({ results }, null, 2));
