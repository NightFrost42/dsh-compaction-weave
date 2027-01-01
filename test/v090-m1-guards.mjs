// M1 offline guards exercise the production status, history, budget, JIT and diagnostic boundaries.
// Fixtures are synthetic. No model, live workspace or shared archive is required.
// Only test names and failures leave the disposable directories.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtempDisposable, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { publicOrphanedPendingSummary, resolvePendingStatusState, writeResumableCompaction } from '../lib/state.js';
import { assertPendingStructure, bindContinuationProgress, freezeContinuation } from '../lib/continuation-pending.js';
import { CompactionArchive } from '../lib/history.js';
import { __test as tools } from '../lib/tools.js';
import { computeContinuationRetention, computeTopRetainedContributor } from '../lib/engine/routing-budget.js';
import { failureExplanation, FailureDiagnostics } from '../lib/failure-diagnostics.js';
import { collectActiveWorkspaceFiles } from '../lib/file-reinject.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { applyEvents, buildMessage, buildToolBatch, computeMeasurement, createHarness, createSession } from './m0-bench/session.mjs';
import { createStatusReader, runPending, pendingCases } from './m0-bench/pending.mjs';
import { runValidation, validationCases } from './m0-bench/recall.mjs';
import { runRoute, routeCases } from './m0-bench/budgets.mjs';

const results = [];
async function runCheck(name, verify) {
  try {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'm1-'));
    await verify(scratch.path);
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

for (const input of pendingCases) {
  await runCheck(input.id, async root => {
    const { actual, expected, evidence } = await runPending(structuredClone(input), root);
    assert.deepEqual(actual, expected);
    const { status } = evidence;
    const states = { mutated: 'source_changed', deleted: 'source_changed', invalid: 'invalid', unloaded: 'unverified_unloaded' };
    assert.equal(status.verificationState, states[input.id.split('.').at(-1)] ?? 'verified_valid');
    if (!input.job) assert.deepEqual([status.remainingTokens, status.initialTotalTokens], [null, null]);
  });
}

await runCheck('an empty orphan status uses the unloaded defaults', () => {
  const state = { continuationPending: { id: 'pending', seqs: [1] } };
  const status = publicOrphanedPendingSummary(state, {});
  assert.deepEqual(status, publicOrphanedPendingSummary(state));
  assert.deepEqual([status.verificationState, status.sourceChanged, status.lastErrorCode, status.lastErrorMessage],
    ['unverified_unloaded', false, null, null]);
});

for (const reason of ['POLICY_CHANGED', 'FOCUS_CONFLICT', 'RANGE', 'SOURCE_CHANGED', 'INVALID']) {
  await runCheck('pending RPC after successful source verification: ' + reason, async root => {
    const { events, seqs, job } = structuredClone(pendingCases.find(input => input.job));
    const harness = createHarness(root, createSession(events));
    const { engine, session } = harness;
    const lastErrorCode = 'CONTINUATION_PENDING_' + reason;
    try {
      freezeContinuation(engine.sessionState, session, seqs, 4096);
      writeResumableCompaction(engine.sessionState, session.id, { ...job, remainingSeqs: seqs,
        remainingSourceSha256: engine._sourceHashForSeqs(session, seqs), lastErrorCode, lastErrorMessage: reason });
      const status = await createStatusReader(root, harness)();
      assert.equal(status.verificationState, 'verified_valid');
      assert.equal(status.lastErrorCode, ['POLICY_CHANGED', 'FOCUS_CONFLICT'].includes(reason) ? lastErrorCode : null);
    } finally {
      engine.dispose();
    }
  });
}

await runCheck('current range conflict preserves the frozen range', () => {
  const code = 'CONTINUATION_PENDING_RANGE';
  assert.deepEqual(resolvePendingStatusState({ loaded: true, errorCode: code }),
    { verificationState: 'range_conflict', sourceChanged: false, lastErrorCode: code });
  assert.match(failureExplanation({ code }), /冲突.*\/compact.*\/compact discard/);
  const valid = { version: 1, id: 'valid', seqs: [0], sourceSha256: 'a'.repeat(64) };
  for (const damage of [{ budgetTokens: 0 }, { progressKey: 'bad' }, { seqs: [1, -1] }]) {
    assert.throws(() => assertPendingStructure({ ...valid, ...damage }), { code: 'CONTINUATION_PENDING_INVALID' });
  }
});

// The RPC, client and transaction must agree on the same persisted receipt, including legacy omissions.
for (const field of ['progressHistory', 'policyRestarts', 'progressKey', 'sourceSha256']) {
  await runCheck('status and binding reject malformed ' + field, async root => {
    const { events, seqs, job } = structuredClone(pendingCases.find(input => input.job));
    const harness = createHarness(root, createSession(events));
    const { engine, session } = harness;
    const store = engine.sessionState;
    try {
      const pending = freezeContinuation(store, session, seqs, 4096);
      writeResumableCompaction(store, session.id, { ...job, remainingSeqs: seqs,
        remainingSourceSha256: engine._sourceHashForSeqs(session, seqs) });
      const readStatus = createStatusReader(root, harness);
      const healthy = await readStatus();
      assert.equal(healthy.canAutoResume, true);
      assert.equal(healthy.discardOnly, false);
      const key = 'a'.repeat(64);
      const damage = { progressHistory: ['bad'], policyRestarts: [1], progressKey: [key], sourceSha256: [pending.sourceSha256] };
      const broken = { ...pending, [field]: damage[field] };
      store.update(session.id, state => ({ ...state, continuationPending: broken }));
      const status = await readStatus();
      assert.deepEqual([status.verificationState, status.canAutoResume, status.discardOnly], ['invalid', false, true]);
      assert.equal(status.lastErrorCode, 'CONTINUATION_PENDING_INVALID');
      assert.throws(() => bindContinuationProgress(store, session, pending.id, key), { code: status.lastErrorCode });
      assert.deepEqual(store.read(session.id).continuationPending, broken);
    } finally {
      engine.dispose();
    }
  });
}

for (const input of validationCases) {
  await runCheck(input.id, async root => {
    const { actual, expected } = await runValidation(input, root);
    assert.deepEqual(actual, expected);
    if (!input.damaged) return;
    // The benchmark truncates evidence for reporting. Verify the full preview at the tool boundary.
    const store = { readSpan: async () => ({ ok: false, reason: 'checksum', entries: input.entries }) };
    const preview = await tools.runTool(input.tool, store, input.first, { session: createSession() });
    assert.match(preview, /INCOMPLETE/);
    assert.match(preview, /apple/);
  });
}

// Bind each body to its own source. Context hints can put the old value beside the correction.
function assertSearchEntry(output, id, entry) {
  const header = `[${id} seq=${entry.seq} user]`;
  const block = output.split('\n\n').find(part => part.startsWith(header));
  assert.ok(block?.split('\n')[1]?.startsWith(entry.text), header + ' missing expected body');
}

const portRecord = { seq: 12, role: 'user', type: 'user/message', text: '端口 8123' };
const portCorrection = { ...portRecord, seq: 18, text: '改用 8128，仅限测试目录，禁止改动生产配置' };

// Damage disposable zstd bytes so both the search index and the turn tracker see a real recovery.
async function runCorrectionRetry(root, mode) {
  const archive = new CompactionArchive({ root });
  const session = createSession();
  const separate = mode === 'unreadable correction span';
  const id = separate ? 'revision' : 'port';
  const saveSpan = (compactionId, entries) => archive.writeSpan({ sessionId: session.id, compactionId, entries });
  const port = await saveSpan('port', separate ? [portRecord] : [portRecord, portCorrection]);
  const file = separate ? await saveSpan(id, [portCorrection]) : port;
  const original = await readFile(file);
  // Keep the header and first record of a shared span, or leave only a broken frame in the other span.
  await writeFile(file, separate ? original.subarray(0, 5)
    : zstdCompressSync(zstdDecompressSync(original).toString().split('\n').slice(0, 2).join('\n') + '\n'));
  const read = archive.readSpan.bind(archive);
  let reads = 0;
  archive.readSpan = (sessionId, compactionId, options) => {
    if (compactionId === id) reads++;
    return read(sessionId, compactionId, options);
  };
  // Some adapters expose only the hit's reason string, without the span list.
  const store = mode === 'hit marker only'
    ? { search: async (...args) => ({ ...await archive.search(...args), unreadable: [] }) }
    : archive;
  const tracker = tools.createTurnRecallTracker();
  const runSearch = () => tools.runTool('history_search', store, { queries: ['端口', '改用'] }, { session, turn: 1 }, tracker);
  const first = await runSearch();
  assertSearchEntry(first, 'port', portRecord);
  assert.doesNotMatch(first, /8128|seq=18|测试目录|生产配置/);
  assert.match(first, separate ? /could not be read completely \(revision/ : /⚠️\(incomplete archive\)/);
  assert.ok(reads > 0);
  const beforeRetry = reads;
  await writeFile(file, original);
  const second = await runSearch();
  assert.doesNotMatch(second, /Already retrieved|⚠️/);
  assert.ok(reads > beforeRetry);
  assertSearchEntry(second, 'port', portRecord);
  assertSearchEntry(second, id, portCorrection);
  assert.match(second, /\[complete entry; no follow-up history_read needed\]/);
  const beforeReuse = reads;
  assert.match(await runSearch(), /Already retrieved/);
  assert.equal(reads, beforeReuse);
  assert.doesNotMatch(first, /no follow-up history_read needed/);
  assert.match(first, /entry shown in full/);
  assert.equal(first.match(/later corrections may be missing/gi)?.length, 1);

  // A precise read has no obligation to discover a different coordinate.
  const readHistory = args => tools.runTool('history_read', archive, args, { session });
  const single = await readHistory({ seq: portRecord.seq });
  assert.match(single, /--- seq 12 \[user\/message\] ---\n端口 8123/);
  assert.doesNotMatch(single, /8128|seq 18/);
  const batch = await readHistory({ seqs: [portRecord.seq, portCorrection.seq] });
  for (const entry of [portRecord, portCorrection]) {
    assert.ok(batch.includes(`--- seq ${entry.seq} [user/message] ---\n${entry.text}`));
  }
}

for (const mode of ['truncated hit span', 'unreadable correction span', 'hit marker only']) {
  await runCheck('same-turn correction after ' + mode, root => runCorrectionRetry(root, mode));
}

// Only a checkpoint authorizes the parent. Count physical reads so cached text cannot fake recovery.
const parentLookups = {
  search: { queries: ['端口', '改用'] },
  seq: { seq: 18 },
  seqs: { seqs: [12, 18] },
  raw: { seq: 18, raw: true },
  lineStart: { seq: 18, lineStart: 1 },
};
for (const [mode, args] of Object.entries(parentLookups)) {
  await runCheck('five-byte parent recovery for ' + mode, async root => {
    const archive = new CompactionArchive({ root });
    const session = createSession([buildMessage('user', 'summary', { kind: 'compact-checkpoint', compactionId: 'revision' })],
      { header: { parentSession: 'parent' } });
    await archive.writeSpan({ sessionId: session.id, compactionId: 'port', entries: [portRecord] });
    const file = await archive.writeSpan({ sessionId: 'parent', compactionId: 'revision', entries: [portCorrection] });
    const original = await readFile(file);
    await writeFile(file, original.subarray(0, 5));
    const read = archive._readSpanFromDir.bind(archive);
    let reads = 0;
    archive._readSpanFromDir = (...params) => {
      if (params[2] === 'revision') reads++;
      return read(...params);
    };
    const tracker = tools.createTurnRecallTracker();
    const tool = mode === 'search' ? 'history_search' : 'history_read';
    const runLookup = () => tools.runTool(tool, archive, args, { session, turn: 1 }, tracker);
    const first = await runLookup();
    assert.match(first, /could not be read completely \(revision/);
    assert.doesNotMatch(first, /8128|生产配置|no follow-up history_read needed|s-[a-f0-9]{64}/);
    if (mode === 'search') assertSearchEntry(first, 'port', portRecord);
    if (mode === 'seqs') assert.match(first, /端口 8123/);
    assert.equal(archive._scopedOwnerDirCache.has('revision'), false);
    const beforeRetry = reads;
    assert.ok(beforeRetry > 0);
    await writeFile(file, original);
    const second = await runLookup();
    assert.ok(reads > beforeRetry);
    assert.doesNotMatch(second, /Already retrieved|⚠️/);
    assert.ok(second.includes(portCorrection.text), second);
    if (mode === 'search') assertSearchEntry(second, 'revision', portCorrection);
    if (mode === 'seqs') assert.match(second, /端口 8123/);
    const beforeReuse = reads;
    assert.match(await runLookup(), /Already retrieved/);
    assert.equal(reads, beforeReuse);
  });
}

await runCheck('unverified parent hides bodies and yields to a verified copy', async root => {
  const archive = new CompactionArchive({ root });
  const scope = { allowedCompactionIds: ['revision'], parentSessionHints: ['parent', 'other'] };
  const span = { compactionId: 'revision', entries: [portCorrection] };
  const file = await archive.writeSpan({ ...span, sessionId: 'parent' });
  const original = await readFile(file);
  const locate = () => archive._locateAndReadExternalScopedSpan('child', 'revision', scope);
  // An explicit foreign identity must stay invisible even when the id is authorized.
  const forged = zstdDecompressSync(original).toString().replace('"sessionId":"parent"', '"sessionId":"foreign"');
  await writeFile(file, zstdCompressSync(forged));
  assert.equal(await locate(), null);
  // A headerless row can parse successfully. It still cannot establish an owner.
  await writeFile(file, zstdCompressSync(JSON.stringify(portCorrection)));
  assert.deepEqual(await locate(), { unverified: true, read: { ok: false, entries: [], reason: 'unverified' } });
  assert.equal((await archive.readSpanScoped('child', 'revision', scope)).reason, 'missing');
  assert.equal(archive._scopedOwnerDirCache.size, 0);
  await writeFile(file, original);
  assert.equal((await locate()).ownerDir, archive.dirFor('parent'));
  // Even an owner already in the LRU can become damaged after it was verified.
  await writeFile(file, original.subarray(0, 5));
  await archive.writeSpan({ ...span, sessionId: 'other' });
  const verified = await locate();
  assert.equal(verified.read.ok, true);
  assert.equal(verified.ownerDir, archive.dirFor('other'));
});

await runCheck('invalid modes never enter the tracker, verified budget previews do', async () => {
  const exec = { session: createSession(), turn: 1 };
  const invalid = { beforeCall: () => assert.fail('invalid input reached beforeCall') };
  for (const args of [{ seqs: [1, -1] }, { seqs: [1, 2], raw: true }, { seqs: [1, 2], pattern: 'x' }, { seq: 1, lineStart: -1 }]) {
    assert.match(await tools.runTool('history_read', {}, args, exec, invalid), /history_read/);
  }
  for (const args of [{ query: 'x', queries: ['1', '2', '3', '4', '5', '6', '7'] }, { queries: [' '] }, { query: 'x', order: 'bad' }]) {
    assert.match(await tools.runTool('history_search', {}, args, exec, invalid), /history_search/);
  }
  const tracker = tools.createTurnRecallTracker();
  const store = { readSpan: async () => ({ ok: true, entries: [{ seq: 1, text: 'a'.repeat(150000) }] }) };
  const read = () => tools.runTool('history_read', store, { compactionId: 'huge', seq: 1 }, exec, tracker);
  assert.match(await read(), /budget/i);
  assert.match(await read(), /Already retrieved/);
});

await runCheck('one inventory per batch, verified local before allowed parent, ordered results', async root => {
  const store = new CompactionArchive({ root });
  const session = createSession([buildMessage('user', 'summary', { kind: 'compact-checkpoint', compactionId: 'shared' })],
    { header: { parentSession: 'parent' } });
  const write = (sessionId, compactionId, seqs) => store.writeSpan({ sessionId, compactionId,
    entries: seqs.map(seq => ({ seq, text: compactionId + '-' + seq, role: 'user', type: 'user/message' })) });
  await write(session.id, 'local', [2, 4]);
  await write('parent', 'shared', [1, 2, 3]);
  await write('parent', 'private', [5]);
  const counts = new Map();
  for (const name of ['listSpans', '_candidateExternalDirs', '_readSpanFromDir']) {
    const original = store[name].bind(store);
    store[name] = (...args) => {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      return original(...args);
    };
  }
  const read = () => tools.runTool('history_read', store, { seqs: [3, 2, 1, 4, 5] }, { session });
  const output = await read();
  assert.match(output, /shared-3[\s\S]*local-2[\s\S]*shared-1[\s\S]*local-4[\s\S]*seq 5: not found/);
  assert.doesNotMatch(output, /private-5|shared-2/);
  assert.deepEqual([...counts.values()].sort(), [1, 1, 2]);
  await read();
  assert.equal(counts.get('listSpans'), 2);
  assert.equal(counts.get('_readSpanFromDir'), 4);
});

for (const method of ['searchBatchScoped', 'searchBatch', 'search', 'findSpanBySeqScoped', 'findSpanBySeq']) {
  await runCheck(method + ' timeout releases tracker and permits retry', async () => {
    const search = method.startsWith('search');
    const tool = search ? 'history_search' : 'history_read';
    const args = search ? { queries: ['fruit', 'kiwi'] } : { seqs: [1, 2] };
    const session = createSession();
    const tracker = tools.createTurnRecallTracker();
    const controller = new AbortController();
    let calls = 0;
    const store = { [method]: async (...params) => {
      calls++;
      const { signal } = params.at(-1);
      if (calls === 1) {
        assert.equal(signal, controller.signal);
        controller.abort(new DOMException('timeout', 'TimeoutError'));
      }
      if (!search) return { found: true, compactionId: 'fruit', result: { ok: true, entries: [{ seq: params[1], text: 'kiwi' }] } };
      const result = { hits: [{ seq: 1, compactionId: 'fruit', excerpt: 'kiwi' }] };
      return method === 'search' ? result : [{ query: 'fruit', result }];
    } };
    const run = signal => tools.runTool(tool, store, args, { session, signal }, tracker);
    await assert.rejects(run(controller.signal), error => error === controller.signal.reason);
    assert.equal(calls, 1);
    const prep = tracker.beforeCall({ sessionId: session.id, toolName: tool, args, exec: { session } });
    assert.equal(prep.projectedStreak, 1);
    tracker.afterFailure(session.id, prep);
    assert.match(await run(), /kiwi/);
    assert.match(await run(), /Already retrieved/);
  });
}

// Immediate adapter promises never yield to a timer on their own.
for (const mode of ['search', 'listSpans', 'listSpansScoped']) {
  await runCheck('bounded cancellation for immediate ' + mode, async () => {
    const controller = new AbortController();
    const session = createSession();
    const tracker = tools.createTurnRecallTracker();
    let calls = 0;
    const search = mode === 'search';
    const runImmediateLookup = async () => {
      if (++calls === 1) setImmediate(() => controller.abort());
      return search ? { hits: [] } : { ok: true, entries: [] };
    };
    const store = search ? { search: runImmediateLookup } : {
      [mode]: async () => Array.from({ length: 512 }, (_, i) => ({ compactionId: 'span-' + i })),
      [mode === 'listSpansScoped' ? 'readSpanScoped' : 'readSpan']: runImmediateLookup,
    };
    const args = search ? { queries: ['one', 'two', 'three', 'four'] } : { seq: 18 };
    const runLookup = signal => tools.runTool(search ? 'history_search' : 'history_read', store, args,
      { session, turn: 1, signal }, tracker);
    await assert.rejects(runLookup(controller.signal), error => error === controller.signal.reason);
    assert.ok(calls > 0 && calls <= (search ? 1 : 32), String(calls));
    assert.doesNotMatch(await runLookup(), /Already retrieved/);
    assert.match(await runLookup(), /Already retrieved/);
  });
}

await runCheck('independent parent timeout stops all four workers', async root => {
  const archive = new CompactionArchive({ root });
  const controller = new AbortController();
  const timeout = new DOMException('parent timed out', 'TimeoutError');
  const allowedCompactionIds = Array.from({ length: 32 }, (_, i) => 'parent-' + i);
  const peers = Promise.withResolvers();
  const calls = [];
  archive._locateAndReadExternalScopedSpan = async (_, cid) => {
    calls.push(cid);
    if (cid === allowedCompactionIds[0]) throw timeout;
    return peers.promise;
  };
  const search = archive.searchBatchScoped('child', ['fruit'], { allowedCompactionIds }, { signal: controller.signal });
  await assert.rejects(search, error => error === timeout);
  assert.equal(controller.signal.aborted, false);
  peers.resolve(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, allowedCompactionIds.slice(0, 4));
});

await runCheck('late cancellation leaves the next turn cache intact', async () => {
  const tracker = tools.createTurnRecallTracker();
  const session = createSession();
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  const store = { readSpan: async (_, id) => id === 'wait' ? pending.promise : { ok: true, entries: [{ seq: 1, text: 'body' }] } };
  const read = (compactionId, turn, signal) => tools.runTool('history_read', store, { compactionId, seq: 1 },
    { session, turn, signal }, tracker);
  const cancelled = assert.rejects(read('wait', 1, controller.signal), error => error === controller.signal.reason);
  assert.match(await read('current', 2), /body/);
  controller.abort();
  pending.resolve({ ok: true, entries: [] });
  await cancelled;
  assert.match(await read('current', 2), /Already retrieved/);
});

// Synthetic ready reads force cancellation to rely on a real event-loop turn, even in streaming mode.
for (const size of [510000, 540000]) {
  await runCheck('concurrent search cancellation at ' + size + ' chars per span', async root => {
    const archive = new CompactionArchive({ root, maxSearchCacheSessionBytes: 16 * 1024 * 1024 });
    const spans = Array.from({ length: 8 }, (_, i) => ({ compactionId: 'span-' + i }));
    archive._listSpansForSearch = async () => spans;
    const controller = new AbortController();
    // Start the peer only after the cold reader has entered its first batch.
    const started = Promise.withResolvers();
    let dispatched = 0;
    archive.readSpan = async (id, cid, options) => {
      if (options.signal && ++dispatched === 1) {
        started.resolve();
        setImmediate(() => controller.abort());
      }
      return { ok: true, entries: [{ seq: 1, role: 'user', text: 'fruit ' + '.'.repeat(size) }] };
    };
    const search = signal => archive.search('test', 'fruit', { signal });
    const cancelled = assert.rejects(search(controller.signal), error => error === controller.signal.reason);
    await started.promise;
    const [, concurrent] = await Promise.all([cancelled, search()]);
    assert.ok(dispatched > 0 && dispatched <= 4);
    assert.ok(concurrent.hits.length);
    assert.ok((await search()).hits.length);
    const hot = new AbortController();
    setImmediate(() => hot.abort());
    await assert.rejects(search(hot.signal), error => error === hot.signal.reason);
  });
}

await runCheck('retained attribution excludes archived and never labels aggregate overhead with seq', () => {
  const session = createSession([buildMessage('system', 'private'), buildMessage('user', 'private'),
    ...buildToolBatch(['private']), buildMessage('user', 'private', { kind: 'compact-checkpoint' })]);
  const categories = ['system-head', 'user-message', 'assistant-tool-call', 'tool-result', 'checkpoint'];
  for (const [index, seq] of session.surface.nodes.entries()) {
    const nodes = session.surface.nodes.map(id => ({ seq: id, tokens: id === seq ? 90 : 1 }));
    const top = computeTopRetainedContributor(session, { nodes }, [], { retainedTokens: 94 });
    assert.deepEqual(top, { category: categories[index], tokens: 90, ...(index ? { seq } : {}) });
    assert.deepEqual(computeTopRetainedContributor(session, { nodes }, [seq], { retainedTokens: 104 }),
      { category: 'unattributed-overhead', tokens: 100 });
  }
});

for (const mode of ['estimated', 'rebased', 'empty']) {
  await runCheck('retained MCP definitions without meter breakdown: ' + mode, () => {
    const session = createSession(mode === 'empty' ? [] : [buildMessage('user', 'short')]);
    session.requestHeader = () => ({ system: 'system header', tools: Array.from({ length: 40 },
      (_, i) => ({ name: 'mcp_tool_' + i, description: 'x'.repeat(500) })) });
    const fresh = { nodes: session.surface.nodes.map(seq => ({ seq, tokens: 2 })), totalTokens: 6500,
      baseline: { kind: mode === 'estimated' ? 'estimated' : 'usage' }, breakdown: undefined,
      staleAnchorRebasedTokens: mode === 'rebased' ? 100 : 0 };
    const retention = computeContinuationRetention({}, session, fresh, fresh, [], 0, 0);
    assert.equal(retention.retainedTokens, fresh.totalTokens);
    assert.ok(retention.headerSysTokens > 0 && retention.toolsTokens > 4000);
    assert.deepEqual(computeTopRetainedContributor(session, fresh, [], retention),
      { category: 'tool-definitions', tokens: retention.toolsTokens });
  });
}

for (const [field, category] of [['toolsTokens', 'tool-definitions'], ['systemTokens', 'system-head']]) {
  await runCheck('usage keeps fixed costs when archiving every anchor: ' + field, () => {
    const session = createSession([buildMessage('assistant', 'anchor'), buildMessage('user', 'tail')]);
    delete session.requestHeader;
    const fresh = { nodes: [{ seq: 0, tokens: 1000 }, { seq: 1, tokens: 10 }], totalTokens: 8000,
      raw: { baseline: { kind: 'usage', coveredThroughSeq: 0 }, breakdown: { [field]: 6500 } } };
    const retention = computeContinuationRetention({}, session, fresh, fresh, [0], 1000, 0);
    assert.equal(retention.retainedTokens, 6510);
    assert.deepEqual(computeTopRetainedContributor(session, fresh, [0], retention), { category, tokens: 6500 });
  });

  await runCheck('usage preflight rejects fixed costs above the pressure threshold: ' + field, async root => {
    const session = createSession([buildMessage('user', 'Inspect logs.'), buildMessage('assistant', 'evidence '.repeat(1800))]);
    const { engine, agent, calls } = createHarness(root, session, { window: 64000, config: { language: 'en' },
      respond: () => '## Goal\nInspect logs.\n## State\nEvidence archived.\n## Next\nContinue review.\n## Uncertain\nPending verification.' });
    try {
      await engine.compactNow(agent, new AbortController().signal, undefined, true);
      calls.length = 0;
      applyEvents(session, [{ type: 'turn/start', data: { turn: 1 } }, buildMessage('user', 'Inspect again.'),
        buildMessage('assistant', 'x'.repeat(4000))]);
      const before = [...session.surface.nodes];
      engine.ctx.tokenMeter.measure = s => ({ ...computeMeasurement(s), totalTokens: 45000,
        baseline: { kind: 'usage', coveredThroughSeq: before.at(-1) }, breakdown: { [field]: 43000 } });
      const result = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
      assert.equal(calls.length, 0);
      assert.equal(result?.reasonCode, 'CONTINUATION_TOO_LARGE');
      assert.deepEqual(session.surface.nodes, before);
      assert.ok(!engine.sessionState.read(session.id).continuationPending);
    } finally {
      engine.dispose();
    }
  });
}

for (const mode of ['estimated', 'rebased']) {
  await runCheck('retained attribution honors explicit meter prices without a request header: ' + mode, () => {
    const session = createSession([buildMessage('user', 'short')]);
    delete session.requestHeader;
    for (const [field, category] of [['toolsTokens', 'tool-definitions'], ['systemTokens', 'system-head']]) {
      const fresh = { nodes: [{ seq: 0, tokens: 2 }], totalTokens: 6502,
        raw: { baseline: { kind: mode === 'estimated' ? 'estimated' : 'usage' }, breakdown: { [field]: 6500 } },
        staleAnchorRebasedTokens: mode === 'rebased' ? 100 : 0 };
      const retention = computeContinuationRetention({}, session, fresh, fresh, [], 0, 0);
      assert.equal(retention.headerSysTokens, 0);
      assert.equal(retention.toolsTokens, 0);
      assert.deepEqual(computeTopRetainedContributor(session, fresh, [], retention), { category, tokens: 6500 });
    }
  });
}

await runCheck('retained attribution tolerates a missing assistant payload and counts the system only once', () => {
  const session = createSession([buildMessage('system', 'header'), { type: 'assistant/message', surfaceOp: 'append' }]);
  session.requestHeader = () => ({ system: 'header' });
  const fresh = { nodes: [{ seq: 0, tokens: 2 }, { seq: 1, tokens: 90 }], totalTokens: 92 };
  const retention = computeContinuationRetention({}, session, fresh, fresh, [], 0, 0);
  assert.deepEqual(computeTopRetainedContributor(session, fresh, [], retention),
    { category: 'assistant-message', tokens: 90, seq: 1 });
  assert.equal(retention.headerSysTokens, 0);
});

await runCheck('retained attribution reconciles prices with the effective total', () => {
  const session = createSession([buildMessage('user', 'private')]);
  const measured = { nodes: [{ seq: 0, tokens: 1 }], baseline: { kind: 'usage' }, totalTokens: 10 };
  session.requestHeader = () => ({ tools: [{ description: 'private'.repeat(120) }] });
  const small = computeContinuationRetention({}, session, measured, measured, [], 0, 0);
  assert.equal(small.retainedTokens, 10);
  assert.ok(small.toolsTokens > small.retainedTokens);
  assert.deepEqual(computeTopRetainedContributor(session, measured, [], small),
    { category: 'unattributed-overhead', tokens: 10 });
  // Each component fits individually, but the sum still exceeds the retained total.
  assert.deepEqual(computeTopRetainedContributor(session, measured, [], { retainedTokens: 10, toolsTokens: 6, headerSysTokens: 4 }),
    { category: 'unattributed-overhead', tokens: 10 });
  measured.totalTokens = small.toolsTokens + small.headerSysTokens + 1;
  const retention = computeContinuationRetention({}, session, measured, measured, [], 0, 0);
  assert.deepEqual(computeTopRetainedContributor(session, measured, [], retention),
    { category: 'tool-definitions', tokens: retention.toolsTokens });
});

await runCheck('threshold minus one is an inclusive arithmetic limit', () => {
  const error = { code: 'CONTINUATION_TOO_LARGE', throwSite: 'budget-arith-exhausted', thresholdTokens: 100,
    committedChunks: 2, topRetainedContributor: { category: 'tool-result', seq: 5, tokens: 80, text: 'secret' } };
  for (const retainedTokens of [99, 100]) {
    const explanation = failureExplanation({ ...error, retainedTokens });
    assert.match(explanation, /未发起本块摘要请求.*前 2 块已提交.*tool-result.*seq=5.*80.*minimumReductionRatio 无法解决/);
    assert.doesNotMatch(explanation, /secret|retainRatio/);
  }
  assert.match(failureExplanation({ ...error, retainedTokens: 98 }), /tool-result.*建议.*retainRatio/);
  assert.match(failureExplanation({ ...error, retainedTokens: 99, topRetainedContributor: null }), /新会话/);
});

for (const reason of ['aborted', 'archive-required', 'planning-error', 'up-to-date']) {
  await runCheck('JIT trace ' + reason, async root => {
    const session = createSession(Array.from({ length: reason === 'up-to-date' ? 1 : 24 }, (_, index) =>
      buildMessage(index % 2 ? 'assistant' : 'user', 'Please implement feature ' + index + ' ' + 'x'.repeat(300))));
    const { engine, agent, calls } = createHarness(root, session, {
      unitCost: 10000, window: reason === 'planning-error' ? 8192 : 200000,
    });
    try {
      const policy = { sessionMemoryMode: 'jit', archiveEnabled: false, preserveRecentMessages: 1,
        retainTokens: 2000, preserveUserTokens: 30, cachePreservePrefix: false };
      engine._resolveSpec = async () => ({ thresholdTokens: 5000, messageBudgetTokens: 6000, retainTokens: 2000, policy });
      if (reason === 'aborted') engine.ctx.llm.resolveModelInfo = async () => {
        engine.sessionMemory.cancel(session.id);
        return { contextWindow: 200000 };
      };
      const trace = [];
      const result = await withStageTraceContext({ enabled: true, onEvent: event => trace.push(event) },
        () => engine.sessionMemory.maybeSchedule({ session, agent, policy, triggerSource: 'turn-end' }));
      assert.deepEqual(result, { scheduled: false, reason: reason === 'planning-error' ? 'up-to-date' : reason });
      assert.deepEqual(trace.filter(e => e.stage === 'sessionMemorySchedule').map(e => e.reason), [reason]);
      assert.equal(calls.length, 0);
    } finally {
      engine.dispose();
    }
  });
}

await runCheck('foreground and JIT budgets agree after mapped window scaling', async root => {
  for (const count of [38, 40]) {
    const input = routeCases.find(item => item.id === 'S6.route.1000000.128000.' + count);
    const { expected, actual } = await runRoute(input, root);
    assert.deepEqual([expected.retain, actual.retain], [27904, 27904]);
    assert.deepEqual(actual.range, expected.range);
    assert.deepEqual([actual.range.start, actual.range.end], [1, count - 10]);
  }
});

// Exercise the actual clipboard projection, without granting the test VM access to host files.
async function buildShareReport(status) {
  const client = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const start = client.indexOf('function shareableSessionReport(');
  const end = client.indexOf('function normalizeRuntimeDetails(', start);
  assert.ok(start >= 0 && end > start);
  return runInNewContext(client.slice(start, end) + '\nshareableSessionReport(status)', { status });
}

await runCheck('D4 workspace, diagnostic, clipboard and immutable archive', async root => {
  const workspace = join(root, 'project');
  const outside = join(root, '.ssh');
  await mkdir(workspace);
  await mkdir(outside);
  const markers = ['api', 'bearer', 'private', 'environment'].map(label => label + 'SyntheticOnly'.repeat(3));
  const secrets = ['sk-' + markers[0], 'Authorization: Bearer ' + markers[1],
    ['-----BEGIN ', 'PRIVATE KEY-----\n', markers[2], '\n-----END ', 'PRIVATE KEY-----'].join(''),
    'OPENAI_API_KEY=' + markers[3]].join('\n');
  const host = join(root, 'host', 'storages', 'private-storage', 'hidden.json');
  await mkdir(join(root, 'host', 'storages', 'private-storage'), { recursive: true });
  const absolute = join(workspace, 'absolute.js');
  await writeFile(join(workspace, 'relative.js'), 'relative-marker\n' + secrets);
  await writeFile(absolute, 'absolute-marker');
  await writeFile(join(outside, 'id_rsa'), 'external-marker');
  await writeFile(host, 'host-marker');
  const paths = ['relative.js', absolute, join(outside, 'id_rsa'), '~/.ssh/id_rsa', '/etc/shadow', host];
  try {
    await symlink(outside, join(workspace, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    paths.push('escape/id_rsa');
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
  }
  const events = paths.map((path, seq) => ({ type: 'tool/call',
    data: { callId: 'read-' + seq, name: 'read_file', arguments: JSON.stringify({ file_path: path }) } }));
  const session = createSession(events);
  const text = [secrets, ...paths].join('\n');
  const archive = new CompactionArchive({ root: join(root, 'archive') });
  const file = await archive.writeSpan({ sessionId: session.id, compactionId: 'source', entries: [{ seq: 0, text }] });
  assert.match(file, /\.jsonl\.zstd$/);
  const original = await readFile(file);
  // The archive writer already redacts credentials. Freeze its actual bytes before running diagnostics.
  const saved = await archive.readSpan(session.id, 'source');
  assert.ok(saved.ok);
  assert.match(saved.entries[0].text, /relative\.js/);
  for (const marker of markers) assert.ok(!saved.entries[0].text.includes(marker));
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const reinjected = collectActiveWorkspaceFiles({ session, shadowedSeqs: events.map((_, seq) => seq), workspaceRoots: [workspace] });
  assert.deepEqual(reinjected.files.map(item => item.path).sort(), ['absolute.js', 'relative.js']);
  assert.match(reinjected.text, /absolute-marker/);
  assert.match(reinjected.text, /relative-marker/);
  assert.doesNotMatch(reinjected.text, /external-marker|host-marker/);
  const error = Object.assign(new Error(text), {
    code: 'CONTINUATION_TOO_LARGE', throwSite: 'budget-arith-exhausted', retainedTokens: 200, thresholdTokens: 100,
    topRetainedContributor: { category: 'system-head', seq: 4, tokens: 200, path: host, content: text },
  });
  const receipt = await new FailureDiagnostics(root).capture(session, error, { trigger: 'auto' });
  assert.equal(receipt.status, 'saved');
  const diagnostic = JSON.parse(await readFile(receipt.path, 'utf8'));
  assert.deepEqual(diagnostic.errors[0].topRetainedContributor, { category: 'system-head', tokens: 200 });
  const report = await buildShareReport({ error, lastFailureCode: text, diagnosticPath: host,
    resumable: { lastErrorMessage: text, remainingNodes: 1 } });
  assert.equal(report.currentErrorCode, error.code);
  for (const fragment of [...markers, '.ssh', 'id_rsa', 'etc/shadow', 'escape/', 'private-storage', 'storages', root]) {
    assert.ok(!JSON.stringify([report, diagnostic]).includes(fragment), 'sensitive data escaped report boundary');
  }
  for (const marker of markers) assert.ok(!reinjected.text.includes(marker), 'credential in workspace excerpt');
  const restored = await archive.readSpan(session.id, 'source');
  assert.ok(restored.ok);
  assert.deepEqual(restored.entries, saved.entries);
  const after = await readFile(file);
  assert.equal(digest(after), digest(original));
  assert.ok(original.equals(after));
});

const failed = results.filter(result => !result.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, results }));
if (failed) process.exitCode = 1;
