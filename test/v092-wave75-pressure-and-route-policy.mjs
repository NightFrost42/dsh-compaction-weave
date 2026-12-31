// Wave 7.5 pressure regressions run against disposable sessions and state stores.
// All provider output is local. The continuation regressions exercise the engine
// from pressure admission through span validation, persistence and breaker updates.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempDisposable } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planPrefixOrDeepClearRange, selectCachePreservingRange } from '../lib/cache-policy.js';
import { decodeModelPoliciesRows, parseAndValidateModelPolicyRows } from '../lib/client/model-policies-editor.js';
import { computeAutomaticTargetTokens, normalizeModelPolicies, resolveConfig, resolveTargetPolicy } from '../lib/config.js';
import { readPendingContinuation, freezeContinuation } from '../lib/continuation-pending.js';
import { isOfficialDeepSeekPriorReasoningStrippedRoute, resolveEffectiveCapacityMeasurement } from '../lib/engine/routing-budget.js';
import { canDeferBelowThresholdRound2Failure, isUserCancelledError } from '../lib/engine/shared.js';
import { resolveProtectedParallelBoundary } from '../lib/microcompact.js';
import { computeSessionMemoryPolicyFingerprint } from '../lib/session-memory.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { publicResumableSummary, readResumableCompaction, writeResumableCompaction } from '../lib/state.js';
import { readPrivateExports } from './m0-bench/private-exports.mjs';
import { applyEvents, buildDraft, buildMessage, buildToolBatch, createHarness, createSession, resolveBudget } from './m0-bench/session.mjs';

const { handleAutoBatchFailure, measureAutoBatch, finishAutoBatch, tryRunConcurrentAutoChunks, resolveAutoStopTargetTokens, tryAutoContinuationRegion } = await readPrivateExports(
  'engine/auto-pressure.js', ['handleAutoBatchFailure', 'measureAutoBatch', 'finishAutoBatch', 'tryRunConcurrentAutoChunks', 'resolveAutoStopTargetTokens', 'tryAutoContinuationRegion'],
);
const results = [];
async function test(name, verify) {
  try {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'wave75-'));
    await verify(scratch.path);
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack ?? String(error) });
    process.exitCode = 1;
  }
}

function checkpoint(text = 'Previous status.') {
  return buildMessage('user', text, { kind: 'compact-checkpoint', compactionId: 'old-cp', preserved: [], memorySources: [] });
}

function priceSurface(session, costs) {
  const nodes = [...session.surface.nodes];
  assert.equal(nodes.length, costs.length);
  const pricedBySeq = new Map(nodes.map((seq, i) => [seq, costs[i]]));
  return { nodes, pricedBySeq, totalTokens: costs.reduce((sum, cost) => sum + cost, 0) };
}

function installMeter(engine, measurement) {
  engine.ctx.tokenMeter.measure = target => {
    const nodes = target.surface.nodes.map(seq => ({ seq, tokens: measurement.pricedBySeq.get(seq) ?? 500 }));
    return { nodes, totalTokens: nodes.reduce((sum, node) => sum + node.tokens, 0) };
  };
}

function pressureContext(root, { committed = true, session, costs } = {}) {
  session ??= createSession([buildMessage('system', 'Rules.'), checkpoint(), buildMessage('assistant', 'Old work.'),
    buildMessage('assistant', 'Tail.')]);
  const { engine, agent } = createHarness(root, session, { config: { language: 'en', continuationEnabled: true, archiveEnabled: true } });
  const lastMeasurement = priceSurface(session, costs ?? [2000, 12000, 56000, 40000]);
  installMeter(engine, lastMeasurement);
  const spec = {
    policy: engine.config, contextWindow: 200000, workingWindow: 200000, thresholdTokens: 160000,
    messageBudgetTokens: 192000, retainTokens: 40000, maxTokens: 8192,
  };
  const lastResult = committed ? { compactionId: 'first' } : null;
  const state = {
    trigger: 'pressure', chunkResults: committed ? [lastResult] : [], lastResult, foldResults: [],
    deepClearActive: committed, deepClearTargetTokens: 50000, reductionTarget: 136000, lastMeasurement,
    resumableJob: null,
  };
  const context = {
    agent, session, spec, state, trigger: 'pressure', runSignal: new AbortController().signal,
    cancelController: new AbortController(), capacityContext: {}, hadPendingContinuationAtEntry: false,
    syncAutoResumable() {}, continuationBudget: async () => 12000,
    error: Object.assign(new Error('did not shrink'), { code: 'SUMMARY_NOT_SMALLER' }),
  };
  return { engine, context };
}

function persistSecondChunk(engine, { session, state }, seq) {
  const job = {
    jobId: 'second', trigger: 'pressure', status: 'running', remainingSeqs: [seq], initialTotalNodes: 2,
    completedNodes: 1, initialTotalTokens: 170000, completedTokens: 60000, completedChunks: 1, waveCount: 1,
    batchCheckpointSeqs: [], allowForeignFallback: false, checkpointMeta: null, originalBackupId: null, consecutiveFailures: 0,
  };
  writeResumableCompaction(engine.sessionState, session.id, job);
  state.resumableJob = job;
  return job;
}

await test('P1-1 failed durable cleanup keeps the running job and propagates STATE_UNAVAILABLE', async root => {
  const { engine, context } = pressureContext(root);
  try {
    const job = persistSecondChunk(engine, context, 2);
    const failure = Object.assign(new Error('write unavailable'), { code: 'STATE_UNAVAILABLE' });
    engine.sessionState.update = () => { throw failure; };
    await assert.rejects(handleAutoBatchFailure(engine, context), error => error === failure);
    assert.equal(context.state.resumableJob, job);
    assert.equal(readResumableCompaction(engine.sessionState, context.session.id)?.status, 'running');
  } finally {
    engine.dispose();
  }
});

await test('P1-1 fatal bounded failures override the initial summary cause even under the hard budget', async root => {
  for (const [index, detail] of [
    { code: 'STATE_UNAVAILABLE' }, { status: 401 },
    { code: 'CONTINUATION_TOO_LARGE', cause: { statusCode: 401 } },
    { code: 'CONTINUATION_NOT_SMALLER', failures: [{ failureCode: 'RECOVERY_REQUIRED' }] },
    { cause: { code: 'SUMMARY_INVALID' } }, { failures: [{ surfaceMutated: true }] },
  ].entries()) {
    const { engine, context } = pressureContext(join(root, String(index)), { committed: false, costs: [2000, 12000, 118000, 40000] });
    try {
      const fatal = Object.assign(new Error('terminal'), detail);
      const ranges = [];
      context.continuationBudget = async range => { ranges.push(range.end); throw fatal; };
      await assert.rejects(handleAutoBatchFailure(engine, context), error => error === fatal);
      assert.deepEqual(ranges, [2]);
      assert.equal(engine._deferredCompactions.has(context.session.id), false);
    } finally {
      engine.dispose();
    }
  }
});

function createPressureHarness(root, respond, { twoChunks = false, summaryRetryCount = 0 } = {}) {
  const session = createSession([
    { type: 'turn/start', data: { turn: 1 } }, buildMessage('system', 'Rules.'), checkpoint(),
    buildMessage('assistant', 'alpha '.repeat(400)), buildMessage('assistant', 'beta '.repeat(400)),
    buildMessage('assistant', 'tail '.repeat(4000)),
  ]);
  // The larger first span makes the planner split after seq 3, leaving 110K after its commit.
  const costs = twoChunks ? [2000, 12000, 69000, 67500, 40000] : [2000, 12000, 64000, 54000, 40000];
  const measurement = priceSurface(session, costs);
  const attempts = [];
  const { engine, agent } = createHarness(root, session, {
    window: 200000,
    config: {
      language: 'en', failureThreshold: 1, summaryRetryCount, summaryRetryDelayMs: 0, compactionRetries: 0, reactiveStep: 0,
      summaryConcurrency: 1, auditEnabled: false, cachePreservePrefix: false, continuationEnabled: true,
      continuationMemoryBytes: 2048, archiveEnabled: true, observationMaskingEnabled: false,
      microcompactEnabled: false, retainTokens: 40000,
    },
    respond() {
      const { failures, stopped, continuationPending } = engine.sessionState.read(session.id);
      const seqs = continuationPending?.seqs;
      attempts.push({ seqs, failures, stopped, breakerOpen: engine._stopped.has(engine._keyOf(session)) });
      return respond(seqs);
    },
  });
  installMeter(engine, measurement);
  return { engine, agent, session, measurement, attempts };
}

function oversizedSummary() {
  return buildDraft(['Working notes.', 'verbose '.repeat(1800)]);
}

function continuationNotes(body = 'Short.') {
  return '## Goal\nKeep rules.\n## State\n' + body + '\n## Next\nContinue.\n## Uncertain\nNone.';
}

await test('P1-1 direct frozen continuation propagates post-commit cleanup failure and retains the interrupted job', async root => {
  const { engine, agent, session, attempts } = createPressureHarness(root, () => continuationNotes());
  try {
    const store = engine.sessionState;
    const seqs = [2, 3, 4];
    freezeContinuation(store, session, seqs, 12000);
    writeResumableCompaction(store, session.id, {
      jobId: 'frozen', trigger: 'pressure', status: 'interrupted', remainingSeqs: seqs, initialTotalNodes: 3,
      completedNodes: 0, initialTotalTokens: 172000, completedTokens: 0, completedChunks: 0, waveCount: 0,
      batchCheckpointSeqs: [], allowForeignFallback: false, checkpointMeta: null, originalBackupId: null, consecutiveFailures: 0,
    });
    const saved = store.read(session.id).resumableCompaction;
    const failure = Object.assign(new Error('cleanup unavailable'), { code: 'STATE_UNAVAILABLE' });
    const write = store._writeRecordSync.bind(store);
    store._writeRecordSync = (file, id, data) => {
      if (session.surface.replaceGeneration === 1 && !data.resumableCompaction) throw failure;
      return write(file, id, data);
    };
    await assert.rejects(engine.compactIfNeeded(agent, 'pressure', new AbortController().signal), error => error === failure);
    assert.deepEqual(attempts.map(a => a.seqs), [seqs]);
    assert.equal(session.surface.replaceGeneration, 1);
    const durable = store.read(session.id, { bypassCache: true });
    assert.deepEqual(durable.resumableCompaction, saved);
    assert.ok(!durable.continuationPending);
  } finally {
    engine.dispose();
  }
});

for (const twoChunks of [true, false]) {
  const phase = twoChunks ? 'second chunk at 110K' : 'bounded continuation';
  for (const kind of ['ABORTED', 'AbortError']) {
    await test('P2-1 wrapped ' + kind + ' keeps both breakers clear during ' + phase, async root => {
      const cause = kind === 'ABORTED' ? Object.assign(new Error('cancelled'), { code: kind }) : new DOMException('cancelled', kind);
      const signal = new AbortController().signal;
      const { engine, agent, session, attempts } = createPressureHarness(root, () => {
        if (attempts.length === 1) return twoChunks ? buildDraft(['Short.']) : oversizedSummary();
        throw cause;
      }, { twoChunks });
      try {
        await assert.rejects(engine.compactIfNeeded(agent, 'pressure', signal),
          error => error.code === 'SUMMARY_ALL_FAILED' && error.cause === cause);
        assert.equal(signal.aborted, false);
        assert.deepEqual(attempts.map(a => a.seqs), [undefined, twoChunks ? undefined : [2, 3, 4]]);
        assert.equal(session.surface.replaceGeneration, twoChunks ? 1 : 0);
        if (twoChunks) assert.equal(engine.ctx.tokenMeter.measure(session).totalTokens, 110000);
        const durable = engine.sessionState.read(session.id, { bypassCache: true });
        assert.equal(durable.resumableCompaction.interruptReason, 'cancelled');
        assert.equal(durable.resumableCompaction.consecutiveFailures, 0);
        assert.equal(durable.failures, 0);
        assert.equal(durable.stopped, false);
        const key = engine._keyOf(session);
        assert.equal(engine._failures.get(key) ?? 0, 0);
        assert.equal(engine._stopped.has(key), false);
      } finally {
        engine.dispose();
      }
    });
  }

  for (const [firstCode, terminalCode] of [
    ['ABORTED', 'UNAUTHORIZED'],
    ['ABORTED', 'ECONNRESET'],
    ['ECONNRESET', 'ABORTED'],
  ]) {
    await test('P2-1 ' + firstCode + ' then ' + terminalCode + ' during ' + phase, async root => {
      const signal = new AbortController().signal;
      const first = Object.assign(new Error(firstCode), { code: firstCode });
      const terminal = Object.assign(new Error(terminalCode), { code: terminalCode });
      if (terminalCode === 'UNAUTHORIZED') terminal.status = 401;
      let attempt = 0;
      const { engine, agent, session, attempts } = createPressureHarness(root, seqs => {
        if (twoChunks && attempts.length === 1) return buildDraft(['Short.']);
        if (!twoChunks && !seqs) return oversizedSummary();
        throw ++attempt === 1 ? first : terminal;
      }, { twoChunks, summaryRetryCount: 1 });
      try {
        await assert.rejects(engine.compactIfNeeded(agent, 'pressure', signal), error => {
          assert.equal(error.code, 'SUMMARY_ALL_FAILED');
          assert.equal(error.cause, terminal);
          assert.deepEqual(error.failures.map(f => f.code), [firstCode, terminalCode]);
          assert.equal(canDeferBelowThresholdRound2Failure(error, signal), false);
          return true;
        });
        assert.equal(signal.aborted, false);
        assert.deepEqual(attempts.map(a => a.seqs), twoChunks
          ? [undefined, undefined, undefined]
          : [undefined, undefined, [2, 3, 4], [2, 3, 4]]);
        assert.equal(session.surface.replaceGeneration, twoChunks ? 1 : 0);
        if (twoChunks) assert.equal(engine.ctx.tokenMeter.measure(session).totalTokens, 110000);
        const cancelled = terminalCode === 'ABORTED';
        const expectedFailures = cancelled ? 0 : 1;
        const durable = engine.sessionState.read(session.id, { bypassCache: true });
        const job = durable.resumableCompaction;
        assert.equal(job.status, cancelled ? 'interrupted' : 'paused_failure');
        assert.equal(job.interruptReason, cancelled ? 'cancelled' : 'error');
        assert.equal(job.consecutiveFailures, expectedFailures);
        assert.equal(durable.failures, expectedFailures);
        assert.equal(durable.stopped, !cancelled);
        const key = engine._keyOf(session);
        assert.equal(engine._failures.get(key) ?? 0, expectedFailures);
        assert.equal(engine._stopped.has(key), !cancelled);
      } finally {
        engine.dispose();
      }
    });
  }
}

await test('P2-1 terminal causes take precedence over historical aborts and preserve signal identity', () => {
  const controller = new AbortController();
  const { signal } = controller;
  const reset = { code: 'ECONNRESET' };
  const aggregate = { cause: { cause: reset }, failures: [{ code: 'ABORTED' }] };
  assert.equal(isUserCancelledError(aggregate, signal), false);
  assert.equal(canDeferBelowThresholdRound2Failure(aggregate, signal), false);
  assert.equal(isUserCancelledError({ failures: [{ code: 'ABORTED' }, reset, null] }, signal), false);
  assert.equal(isUserCancelledError({ failures: [null, undefined] }, signal), false);
  controller.abort(new Error('outer cancellation'));
  assert.equal(isUserCancelledError(aggregate, signal), false);
  assert.equal(isUserCancelledError({ cause: { cause: signal.reason } }, signal), true);
});

await test('P2-1 a cyclic cause stops traversal and an absent cause selects the last non-null failure', async root => {
  const { engine, context } = pressureContext(root);
  try {
    const error = { code: 'SUMMARY_ALL_FAILED', failures: [{ code: 'ETIMEDOUT' }] };
    error.cause = error;
    assert.equal(isUserCancelledError(error, context.runSignal), false);
    error.failures.push({ cause: { failureCode: 'ABORTED' } }, null, undefined);
    assert.equal(isUserCancelledError(error, context.runSignal), false);
    assert.equal(canDeferBelowThresholdRound2Failure(error, context.runSignal), false);
    delete error.cause;
    assert.equal(isUserCancelledError(error, context.runSignal), true);
    assert.equal(canDeferBelowThresholdRound2Failure(error, context.runSignal), false);
    engine._recordFailure(context.agent, context.session, error);
    assert.equal(engine.sessionState.read(context.session.id).failures, 0);
  } finally {
    engine.dispose();
  }
});

for (const code of ['ENOSPC', 'EBUSY', 'ARCHIVE_FAILED', 'CONTINUATION_ARCHIVE_INVALID', 'UNEXPECTED_RUNTIME']) {
  await test('P2-2 bounded ' + code + ' cannot inherit SUMMARY_NOT_SMALLER', async root => {
    const { engine, agent, session, attempts } = createPressureHarness(root, seqs => seqs ? continuationNotes() : oversizedSummary());
    const write = fs.writeFileSync;
    const stateFailure = code === 'ENOSPC' || code === 'EBUSY';
    let frozenSeqs;
    try {
      if (stateFailure) {
        // Fail only the receipt write inside SessionStateStore.update, leaving lock and interruption writes intact.
        fs.writeFileSync = (fd, data, ...args) => {
          if (typeof data === 'string' && data.includes('"continuationPending":{')) {
            frozenSeqs = JSON.parse(data).data.continuationPending.seqs;
            throw Object.assign(new Error('state write refused'), { code, errno: -1 });
          }
          return write(fd, data, ...args);
        };
        syncBuiltinESMExports();
      } else if (code === 'ARCHIVE_FAILED') {
        engine.archive.writeSpan = async () => null;
      } else if (code === 'CONTINUATION_ARCHIVE_INVALID') {
        engine.archive.readSpan = async () => ({ ok: false });
      } else {
        engine.archive.writeSpan = async () => { throw Object.assign(new Error('unexpected runtime failure'), { code }); };
      }
      await assert.rejects(engine.compactIfNeeded(agent, 'pressure', new AbortController().signal), error => {
        assert.equal(error.code, code);
        if (stateFailure) {
          assert.equal(error.failureCode, 'STATE_UNAVAILABLE');
          assert.equal(error.errno, -1);
        }
        return true;
      });
      const firstEnd = session.snapshotEvents().find(e => e.type === 'compaction/end');
      assert.match(firstEnd.data.error, /^SUMMARY_NOT_SMALLER/);
      assert.deepEqual(stateFailure ? frozenSeqs : attempts[1].seqs, [2, 3, 4]);
      assert.equal(engine._deferredCompactions.has(session.id), false);
      assert.equal(session.surface.replaceGeneration, 0);
    } finally {
      if (stateFailure) {
        fs.writeFileSync = write;
        syncBuiltinESMExports();
      }
      engine.dispose();
    }
  });
}

await test('P2-2 bounded capacity limits can still inherit an eligible initial summary reason', async root => {
  const { engine, context } = pressureContext(root, { committed: false, costs: [2000, 12000, 118000, 40000] });
  try {
    context.continuationBudget = async () => { throw Object.assign(new Error('no space for notes'), { code: 'CONTINUATION_CAPACITY' }); };
    const result = await handleAutoBatchFailure(engine, context);
    assert.equal(result.deferred, true);
    assert.equal(result.reasonCode, 'SUMMARY_NOT_SMALLER');
  } finally {
    engine.dispose();
  }
});

for (const tier3Shrinks of [true, false]) {
  await test('P2-1 real oversized bounded wave followed by ' + (tier3Shrinks ? 'full commit' : 'oversized full wave'), async root => {
    const { engine, agent, session, measurement, attempts } = createPressureHarness(root, seqs => {
      if (!seqs) return oversizedSummary();
      const shrinks = tier3Shrinks && seqs.includes(measurement.nodes.at(-1));
      return continuationNotes(shrinks ? 'Short.' : 'verbose '.repeat(500));
    });
    try {
      const result = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
      const ends = session.snapshotEvents().filter(e => e.type === 'compaction/end');
      assert.match(ends[0].data.error, /^SUMMARY_NOT_SMALLER/);
      assert.match(ends[1].data.error, /^CONTINUATION_TOO_LARGE/);
      assert.deepEqual(attempts.map(a => a.seqs), [undefined, [2, 3, 4], [2, 3, 4, 5]]);
      assert.ok(attempts.every(a => a.failures === 0 && !a.stopped && !a.breakerOpen));
      const durable = engine.sessionState.read(session.id, { bypassCache: true });
      assert.equal(durable.failures, tier3Shrinks ? 0 : 1);
      assert.equal(durable.stopped, !tier3Shrinks);
      assert.equal(engine._stopped.has(engine._keyOf(session)), !tier3Shrinks);
      if (tier3Shrinks) {
        assert.deepEqual(result.shadowedSeqs, [2, 3, 4, 5]);
        assert.equal(session.surface.replaceGeneration, 1);
      } else {
        assert.match(ends[2].data.error, /^CONTINUATION_TOO_LARGE/);
        assert.equal(durable.lastFailureCode, 'CONTINUATION_TOO_LARGE');
        assert.deepEqual(session.surface.nodes, measurement.nodes);
      }
    } finally {
      engine.dispose();
    }
  });
}

await test('P2-2 nested provider aborts veto an optional chunk even with an active outer signal', async root => {
  const { engine, context } = pressureContext(root);
  try {
    for (const detail of [
      { cause: { code: 'ABORTED' } }, { failures: [{ code: 'ABORTED' }] },
      { failures: [{ cause: { failureCode: 'ABORTED' } }] }, { cause: { name: 'AbortError' } },
      { failures: [{ cause: { userCancelled: true } }] },
    ]) {
      const error = Object.assign(new Error('wrapped'), { code: 'SUMMARY_ALL_FAILED', ...detail });
      assert.equal(canDeferBelowThresholdRound2Failure(error, context.runSignal), false);
      await assert.rejects(handleAutoBatchFailure(engine, { ...context, error }), caught => caught === error);
    }
    const cyclic = { code: 'SUMMARY_TIMEOUT' };
    cyclic.cause = cyclic;
    assert.equal(canDeferBelowThresholdRound2Failure(cyclic, context.runSignal), true);
    cyclic.failures = [{ name: 'AbortError' }];
    assert.equal(canDeferBelowThresholdRound2Failure(cyclic, context.runSignal), false);
  } finally {
    engine.dispose();
  }
});

await test('P2-3 110K then missing refresh reuses only the unchanged surface below 160K', async root => {
  for (const changed of ['', 'append', 'content']) {
    const { engine, context } = pressureContext(join(root, String(changed)));
    try {
      const { agent, session, state } = context;
      const measured = await measureAutoBatch(engine, session, agent, state);
      assert.equal(measured.totalTokens, 110000);
      if (changed === 'append') applyEvents(session, [buildMessage('user', 'Appended after measurement.')]);
      if (changed === 'content') session.surface.contentGeneration = 1;
      engine.ctx.tokenMeter.measure = () => null;
      let waves = 0;
      context.continuationBudget = async () => { waves++; return 12000; };
      const attempt = handleAutoBatchFailure(engine, context);
      if (changed) await assert.rejects(attempt, error => error === context.error);
      else assert.equal(await attempt, state.lastResult);
      assert.equal(waves, 0);
      assert.equal(engine.sessionState.read(session.id).continuationPending, undefined);
      assert.equal(session.surface.replaceGeneration, 0);
    } finally {
      engine.dispose();
    }
  }
});

await test('P2-1/P2-3 a missing post-wave price cannot authorize widening and charges the terminal size failure once', async root => {
  const { engine, context } = pressureContext(root, { committed: false, costs: [2000, 12000, 118000, 40000] });
  try {
    const ranges = [];
    const failure = Object.assign(new Error('too large'), { code: 'CONTINUATION_TOO_LARGE' });
    context.continuationBudget = async range => {
      ranges.push(range.end);
      engine.ctx.tokenMeter.measure = () => null;
      throw failure;
    };
    await assert.rejects(handleAutoBatchFailure(engine, context), error => error === failure);
    assert.deepEqual(ranges, [2]);
    assert.equal(engine.sessionState.read(context.session.id).failures, 1);
  } finally {
    engine.dispose();
  }
});

await test('P2-4 protected parallel boundary retains chunk two on fatal auth until interruption is persisted', async root => {
  const position = { turn: 2, step: 2 };
  const tools = buildToolBatch(Array(4).fill('p'.repeat(20000)), 2);
  for (const event of tools) Object.assign(event.data, position);
  const session = createSession([
    buildMessage('system', 'Rules.'), { type: 'turn/start', data: { turn: 1 } },
    checkpoint(), buildMessage('assistant', 'Remaining closed work.'),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } }, buildMessage('user', 'Run tools.'),
    { type: 'step/start', data: position }, ...tools, { type: 'step/end', data: position },
  ]);
  const costs = [1000, 12000, 78000, 1000, 1000, 19500, 19500, 19500, 19500];
  const { engine, context } = pressureContext(root, { session, costs });
  try {
    const { state, spec } = context;
    state.deepClearActive = false;
    assert.ok(resolveProtectedParallelBoundary(session, state.lastMeasurement, spec));
    const job = persistSecondChunk(engine, context, session.surface.nodes[2]);
    const error = Object.assign(new Error('second chunk failed'), { code: 'SUMMARY_NOT_SMALLER', cause: { status: 401 } });
    assert.equal(finishAutoBatch(engine, session, spec, state, state.lastMeasurement, error), state.lastResult);
    assert.equal(state.resumableJob, job);
    assert.equal(readResumableCompaction(engine.sessionState, session.id)?.status, 'running');
    await assert.rejects(handleAutoBatchFailure(engine, { ...context, error }), caught => caught === error);
    const saved = readResumableCompaction(engine.sessionState, session.id);
    assert.equal(saved.jobId, job.jobId);
    assert.equal(saved.status, 'paused_failure');
    assert.deepEqual(saved.remainingSeqs, job.remainingSeqs);
  } finally {
    engine.dispose();
  }
});

await test('P2-5 200K JIT, pre-compact hook and first summary reuse the same dynamic tool span and policy', async root => {
  const session = createSession([
    { type: 'turn/start', data: { turn: 1 } }, checkpoint('c'.repeat(48000)),
    ...buildToolBatch(['x'.repeat(320000)], 1), ...buildToolBatch(['y'.repeat(161200)], 2),
    buildMessage('assistant', 'Completed the comparison. All checks passed.'),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } }, buildMessage('user', 'u'.repeat(158000)),
  ]);
  const route = { provider: 'my-gateway', model: 'm' };
  session.requestHeader = () => ({ config: route });
  const fixture = createHarness(root, session, {
    window: 200000, config: {
      language: 'en', sessionMemoryMode: 'jit', observationMaskingEnabled: false, microcompactEnabled: false,
      auditEnabled: false, retainTokens: 30000, modelPolicies: [{ ...route, stripsPriorTurnReasoning: true }],
    },
    respond: () => buildDraft(['Checked the tools.', 'No further work.']),
  });
  const { engine, agent, calls } = fixture;
  agent.options = { ...route };
  try {
    const { measurement, spec } = await resolveBudget(fixture);
    assert.equal(spec.contextWindow, 200000);
    const { policy, retainTokens } = spec;
    assert.equal(policy.stripsPriorTurnReasoning, true);
    const targetTokens = computeAutomaticTargetTokens(measurement.totalTokens, spec);
    const fixed = planPrefixOrDeepClearRange({ session, measurement, retainTokens, policy, spec, targetTokens, dynamicEstimate: false });
    assert.equal(fixed.mode, 'broken-head-deep-clear');
    const memory = engine.sessionMemory;
    const expected = { start: 5, end: 8 };
    const expectedSeqs = [5, 7, 8];
    const selections = [];
    const hooks = [];
    const runHook = engine._runPreCompactHook.bind(engine);
    engine._runPreCompactHook = options => {
      hooks.push(options.range);
      return runHook(options);
    };
    const onEvent = event => {
      if (event.stage === 'selectCachePreservingRange' && event.phase === 'end') {
        selections.push([event.estimateMode, event.outcome, event.startSeq, event.endSeq]);
      }
    };
    await withStageTraceContext({ enabled: true, onEvent }, async () => {
      const refresh = memory.selectRefreshRange({
        targetSession: session, effectiveAgent: agent, effectivePolicy: policy, capacityMeasurement: measurement,
        mode: 'jit', minTokens: 16384, resolvedSpec: spec,
      });
      assert.deepEqual(refresh.candidateRange, expected);
      const ticket = await memory.maybeSchedule({ agent, measurement, policy, triggerSource: 'turn-end' });
      assert.ok(ticket.scheduled, ticket.reason);
      assert.equal((await ticket.promise).ok, true);
      assert.deepEqual(ticket.coveredSeqs, expectedSeqs);
      const match = memory.matchForSpan(session, expectedSeqs, policy, { spec });
      assert.equal(match?.mode, 'exact');
      assert.equal(match.memory.policyFingerprint, computeSessionMemoryPolicyFingerprint(policy, { spec }));
      assert.equal(memory.matchForSpan(session, expectedSeqs, { ...policy, stripsPriorTurnReasoning: false }, { spec }), null);
      const result = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
      assert.deepEqual(hooks, [expected]);
      assert.deepEqual(result.shadowedSeqs, expectedSeqs);
      assert.equal(calls.length, 1, 'foreground must adopt the JIT summary');
    });
    // Direct selection, scheduled JIT, hook and foreground must all preserve the same checkpoint.
    assert.deepEqual(selections, Array(4).fill(['dynamic', 'selected', expected.start, expected.end]));
  } finally {
    engine.dispose();
  }
});

await test('P3-2 count a priced system header once, excluding surface duplicates and unverified drift', () => {
  const policy = resolveConfig({}).config;
  const spec = { thresholdTokens: 160000, messageBudgetTokens: 192000, contextWindow: 200000, workingWindow: 200000 };
  for (const [surface, attributed, expected] of [[false, true, 42000], [true, true, 42000], [false, false, 12000]]) {
    const session = createSession([
      ...(surface ? [buildMessage('system', 'Rules.')] : []), checkpoint(),
      buildMessage('assistant', 'Heavy work.'), buildMessage('user', 'Tail.'),
    ]);
    session.requestHeader = () => ({ system: 'Rules.' });
    const measurement = priceSurface(session, [...(surface ? [30000] : []), 12000, 88000, 30000]);
    measurement.totalTokens = 160000;
    measurement.raw = { baseline: { kind: 'usage' }, breakdown: attributed ? { systemTokens: 30000 } : {} };
    const plan = planPrefixOrDeepClearRange({ session, measurement, retainTokens: 30000, policy, spec, targetTokens: 128000 });
    assert.equal(plan.cacheOutcome.preservedPrefixTokens, expected);
    assert.equal(plan.cacheRangeSelected, attributed);
    if (!attributed) assert.equal(plan.cacheOutcome.reason, 'weak-prefix');
  }
});

await test('P3-4 concurrent chunks stop at the same inclusive deep-clear target as serial chunks', async root => {
  const { engine, context } = pressureContext(root);
  try {
    const { state, spec } = context;
    spec.policy = { ...spec.policy, summaryConcurrency: 2 };
    Object.assign(state, { attempts: 2, pendingOriginals: [2, 3], batchCheckpointSeqs: [], waveCount: 0 });
    engine._compactChunksConcurrent = async options => {
      assert.equal(options.maxSlices, 3);
      assert.equal(options.stopBelowTokens, 50001);
      return { used: true, committedCount: 1, pending: [3], batchCheckpointSeqs: [], waveCount: 1 };
    };
    const step = await tryRunConcurrentAutoChunks(engine, context, { maxAttempts: 4, maxWaves: 8, foldThreshold: 4 });
    assert.equal(step.done, false, '110K meets the shallow target but still exceeds the deep target');
    assert.deepEqual(state.pendingOriginals, [3]);
    assert.equal(resolveAutoStopTargetTokens(state), 50000);
    state.deepClearActive = false;
    assert.equal(resolveAutoStopTargetTokens(state), 136000);
  } finally {
    engine.dispose();
  }
});

await test('modelPolicies strictly validate and preserve explicit booleans when another editor field changes', () => {
  const route = { provider: 'my-gateway', model: 'm' };
  for (const invalid of [null, 'yes', 1, 0, {}]) {
    assert.throws(() => normalizeModelPolicies([{ ...route, stripsPriorTurnReasoning: invalid }]),
      /modelPolicies\[0\]\.stripsPriorTurnReasoning must be a boolean/);
  }
  const fingerprints = new Set();
  for (const value of [undefined, true, false]) {
    const { config } = resolveConfig({ modelPolicies: [{ ...route, stripsPriorTurnReasoning: value }] });
    const policy = resolveTargetPolicy(config, route.provider, route.model);
    assert.equal(policy.stripsPriorTurnReasoning, value);
    assert.equal(resolveTargetPolicy(config, route.provider, 'other').stripsPriorTurnReasoning, undefined);
    const fingerprint = computeSessionMemoryPolicyFingerprint(policy);
    fingerprints.add(fingerprint);
    if (value === undefined) assert.equal(fingerprint, computeSessionMemoryPolicyFingerprint(config));
    const rows = decodeModelPoliciesRows(config.modelPolicies);
    rows[0].thresholdRatio = '0.72';
    const saved = parseAndValidateModelPolicyRows(rows, key => key);
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.value, [{ ...route, thresholdRatio: 0.72, ...(value === undefined ? {} : { stripsPriorTurnReasoning: value }) }]);
  }
  assert.equal(fingerprints.size, 3);
});

await test('route overrides and official defaults agree for capacity deduction and cache reasoning breaks', async root => {
  for (const [provider, value, strips] of [
    ['deepseek', undefined, true], ['openrouter', undefined, false], ['my-gateway', undefined, false],
    ['my-gateway', true, true], ['deepseek', false, false],
  ]) {
    const reason = buildMessage('assistant', 'Step one.');
    reason.data.message.content.unshift({ type: 'reasoning', text: 'unsigned '.repeat(200) });
    const session = createSession([
      buildMessage('system', 'Rules.'), checkpoint(), reason, buildMessage('assistant', 'Heavy work.'),
      buildMessage('assistant', 'Recent tail.'),
    ]);
    const route = { provider, model: 'm' };
    session.requestHeader = () => ({ config: route });
    const fixture = createHarness(join(root, provider + String(value)), session, {
      config: { modelPolicies: [{ ...route, stripsPriorTurnReasoning: value }] },
    });
    const { engine, agent } = fixture;
    agent.options = { ...route };
    try {
      assert.equal(isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent), strips);
      const { spec } = await resolveBudget(fixture);
      assert.equal(spec.policy.stripsPriorTurnReasoning, value);
      const measurement = priceSurface(session, [2000, 12000, 60000, 90000, 25000]);
      let outcome;
      selectCachePreservingRange(session, measurement, 25000, spec.policy, 120000, {
        spec, onOutcome: result => { outcome = result; },
      });
      assert.equal(outcome.reasoningBreakSeq, strips ? 2 : undefined);
      assert.equal(outcome.preservedPrefixTokens, strips ? 14000 : 74000);
      // Inserting a user message turns the same unsigned block into prior-turn reasoning.
      applyEvents(session, [buildMessage('user', 'Next question.')]);
      const priced = priceSurface(session, [2000, 12000, 60000, 90000, 25000, 200]);
      const view = resolveEffectiveCapacityMeasurement(engine, session, priced, agent);
      assert.ok(view.breakdown.priorTurnUnsignedReasoningTokens > 0);
      assert.equal(view.deductedReasoningTokens > 0, strips);
      assert.equal(view.effectiveMeasurement.totalTokens, priced.totalTokens - view.deductedReasoningTokens);
    } finally {
      engine.dispose();
    }
  }
});

await test('v092-astra-p1-1-replacement-receipt-preserves-owner-job-and-budget-pause', async root => {
  for (const [label, withPausedJob, acceptedPages] of [
    ['paused-job-0-pages', true, 0],
    ['paused-job-1-page', true, 1],
    ['no-job-0-pages', false, 0],
  ]) {
    const { engine, context } = pressureContext(join(root, label), { committed: false, costs: [2000, 12000, 118000, 40000] });
    try {
      const replacement = freezeContinuation(engine.sessionState, context.session, [2, 3], 12000);
      if (withPausedJob) {
        writeResumableCompaction(engine.sessionState, context.session.id, {
          jobId: 'new-owner-job',
          trigger: 'pressure',
          status: 'paused_budget',
          interruptReason: 'budget_exhausted',
          remainingSeqs: [2, 3],
          remainingSourceSha256: engine._sourceHashForSeqs(context.session, [2, 3]),
          consecutiveFailures: 0,
        });
      }
      engine._readPendingContinuationAcceptedPages = () => acceptedPages;
      const staleError = Object.assign(new Error('stale oversized wave'), {
        code: 'CONTINUATION_TOO_LARGE',
        _continuationPendingId: 'old-owner',
        _continuationPendingSourceSha256: '0'.repeat(64),
        _continuationPendingSeqs: [2, 3],
      });
      await assert.rejects(
        handleAutoBatchFailure(engine, { ...context, error: staleError, hadPendingContinuationAtEntry: false }),
        err => err === staleError,
      );
      assert.equal(readPendingContinuation(engine.sessionState, context.session)?.id, replacement.id);
      const jobAfter = readResumableCompaction(engine.sessionState, context.session.id);
      if (withPausedJob) {
        assert.equal(jobAfter?.jobId, 'new-owner-job');
        assert.equal(jobAfter?.status, 'paused_budget');
        assert.equal(jobAfter?.interruptReason, 'budget_exhausted');
        assert.equal(jobAfter?.consecutiveFailures, 0);
        assert.equal(publicResumableSummary(jobAfter).canAutoResume, false);
      } else {
        assert.equal(jobAfter, null);
      }
    } finally {
      engine.dispose();
    }
  }
});

await test('v092-astra-p1-2-protected-parallel-cleanup-respects-accepted-pages', async root => {
  for (const [label, acceptedPages, continuationCompleted, shouldDelete] of [
    ['zero-pages', 0, false, true],
    ['one-page-mid-wave', 1, false, false],
    ['one-page-completed', 1, true, true],
    ['unknown-null-mid-wave', null, false, false],
    ['unknown-null-completed', null, true, false],
  ]) {
    const position = { turn: 2, step: 2 };
    const tools = buildToolBatch(Array(4).fill('p'.repeat(20000)), 2);
    for (const event of tools) Object.assign(event.data, position);
    const session = createSession([
      buildMessage('system', 'Rules.'), { type: 'turn/start', data: { turn: 1 } },
      checkpoint(), buildMessage('assistant', 'Remaining closed work.'),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', data: { turn: 2 } }, buildMessage('user', 'Run tools.'),
      { type: 'step/start', data: position }, ...tools, { type: 'step/end', data: position },
    ]);
    const costs = [1000, 12000, 78000, 1000, 1000, 19500, 19500, 19500, 19500];
    const { engine, context } = pressureContext(join(root, label), { session, costs });
    try {
      const prefixSeqs = [session.surface.nodes[1], session.surface.nodes[2]];
      assert.ok(resolveProtectedParallelBoundary(session, context.state.lastMeasurement, context.spec));
      const pending = freezeContinuation(engine.sessionState, session, prefixSeqs, 12000);
      writeResumableCompaction(engine.sessionState, session.id, {
        jobId: `protected-${label}`,
        trigger: 'pressure',
        status: 'interrupted',
        interruptReason: 'error',
        remainingSeqs: prefixSeqs,
        remainingSourceSha256: engine._sourceHashForSeqs(session, prefixSeqs),
        consecutiveFailures: 0,
      });
      engine._readPendingContinuationAcceptedPages = () => acceptedPages;
      const terminalError = Object.assign(new Error('not smaller'), {
        code: 'CONTINUATION_NOT_SMALLER',
        ...(continuationCompleted ? { continuationCompleted: true } : {}),
        _continuationPendingId: pending.id,
        _continuationPendingSourceSha256: pending.sourceSha256,
        _continuationPendingSeqs: prefixSeqs,
      });
      engine._compactRegionCore = async () => { throw terminalError; };
      await assert.rejects(
        tryAutoContinuationRegion(engine, {
          ...context,
          pendingContinuation: pending,
          currentMeasurement: context.state.lastMeasurement,
          continuationBudget: async () => 12000,
        }),
        err => err === terminalError,
      );
      const pendingAfter = readPendingContinuation(engine.sessionState, session);
      const jobAfter = readResumableCompaction(engine.sessionState, session.id);
      if (shouldDelete) {
        assert.equal(pendingAfter, null);
        assert.equal(jobAfter, null);
      } else {
        assert.equal(pendingAfter?.id, pending.id);
        assert.equal(jobAfter?.jobId, `protected-${label}`);
      }
    } finally {
      engine.dispose();
    }
  }
});

await test('v092-astra-p2-nested-recovery-required-does-not-materialize-resumable-job', async root => {
  const { engine, context } = pressureContext(root, { committed: false, costs: [2000, 12000, 118000, 40000] });
  try {
    const pending = freezeContinuation(engine.sessionState, context.session, [2, 3], 12000);
    const nestedRecovery = Object.assign(new Error('nested recovery'), {
      code: 'CONTINUATION_NOT_SMALLER',
      failures: [{ failureCode: 'RECOVERY_REQUIRED' }],
      _continuationPendingId: pending.id,
      _continuationPendingSourceSha256: pending.sourceSha256,
      _continuationPendingSeqs: [2, 3],
    });
    await assert.rejects(
      handleAutoBatchFailure(engine, {
        ...context,
        error: nestedRecovery,
        hadPendingContinuationAtEntry: true,
        entryPending: pending,
      }),
      err => err === nestedRecovery,
    );
    assert.equal(readPendingContinuation(engine.sessionState, context.session)?.id, pending.id);
    assert.equal(readResumableCompaction(engine.sessionState, context.session.id), null);
  } finally {
    engine.dispose();
  }
});

await test('v092-astra-r2-p1-1-running-job-enforces-pending-ownership-on-replacement', async root => {
  for (const [label, withOwnerJob] of [
    ['interrupted-owner-job', true],
    ['orphaned-replacement-receipt', false],
  ]) {
    const { engine, context } = pressureContext(join(root, label), { committed: false, costs: [2000, 12000, 118000, 40000] });
    try {
      const replacement = freezeContinuation(engine.sessionState, context.session, [2, 3], 12000);
      if (withOwnerJob) {
        writeResumableCompaction(engine.sessionState, context.session.id, {
          jobId: 'owner-job-b',
          trigger: 'pressure',
          status: 'interrupted',
          interruptReason: 'error',
          remainingSeqs: [2, 3],
          remainingSourceSha256: engine._sourceHashForSeqs(context.session, [2, 3]),
          consecutiveFailures: 1,
        });
      }
      context.state.resumableJob = {
        jobId: 'stale-running-job-a',
        trigger: 'pressure',
        status: 'running',
        remainingSeqs: [2, 3],
        initialTotalNodes: 2,
        completedNodes: 0,
        initialTotalTokens: 158000,
        completedTokens: 0,
        completedChunks: 0,
        waveCount: 0,
        batchCheckpointSeqs: [],
        allowForeignFallback: false,
        checkpointMeta: null,
        originalBackupId: null,
        consecutiveFailures: 0,
      };
      engine._readPendingContinuationAcceptedPages = () => 0;
      const staleError = Object.assign(new Error('stale oversized wave'), {
        code: 'CONTINUATION_TOO_LARGE',
        _continuationPendingId: 'old-owner-a',
        _continuationPendingSourceSha256: '0'.repeat(64),
        _continuationPendingSeqs: [2, 3],
      });
      await assert.rejects(
        handleAutoBatchFailure(engine, { ...context, error: staleError, hadPendingContinuationAtEntry: false }),
        err => err === staleError,
      );
      assert.equal(readPendingContinuation(engine.sessionState, context.session)?.id, replacement.id);
      const jobAfter = readResumableCompaction(engine.sessionState, context.session.id);
      if (withOwnerJob) {
        assert.equal(jobAfter?.jobId, 'owner-job-b');
        assert.equal(jobAfter?.status, 'interrupted');
        assert.equal(jobAfter?.consecutiveFailures, 1);
      } else {
        assert.equal(jobAfter, null);
      }
    } finally {
      engine.dispose();
    }
  }
});

await test('v092-astra-r2-p1-2-running-job-with-retained-receipt-persists-interrupted-instead-of-orphaning', async root => {
  for (const [label, acceptedPages] of [
    ['accepted-1-page', 1],
    ['accepted-unknown-null', null],
  ]) {
    const { engine, context } = pressureContext(join(root, label), { committed: false, costs: [2000, 12000, 118000, 40000] });
    try {
      const pending = freezeContinuation(engine.sessionState, context.session, [2, 3], 12000);
      const runningJob = writeResumableCompaction(engine.sessionState, context.session.id, {
        jobId: `running-${label}`,
        trigger: 'pressure',
        status: 'running',
        remainingSeqs: [2, 3],
        initialTotalNodes: 2,
        completedNodes: 0,
        initialTotalTokens: 158000,
        completedTokens: 0,
        completedChunks: 0,
        waveCount: 0,
        batchCheckpointSeqs: [],
        allowForeignFallback: false,
        checkpointMeta: null,
        originalBackupId: null,
        consecutiveFailures: 0,
        remainingSourceSha256: engine._sourceHashForSeqs(context.session, [2, 3]),
      });
      context.state.resumableJob = runningJob;
      engine._readPendingContinuationAcceptedPages = () => acceptedPages;
      const midWaveError = Object.assign(new Error('mid-wave oversized'), {
        code: 'CONTINUATION_TOO_LARGE',
        _continuationPendingId: pending.id,
        _continuationPendingSourceSha256: pending.sourceSha256,
        _continuationPendingSeqs: [2, 3],
      });
      await assert.rejects(
        handleAutoBatchFailure(engine, { ...context, error: midWaveError, hadPendingContinuationAtEntry: false }),
        err => err === midWaveError,
      );
      const stateAfter = engine.sessionState.read(context.session.id, { bypassCache: true });
      assert.equal(stateAfter.continuationPending?.id, pending.id);
      assert.equal(stateAfter.resumableCompaction?.jobId, `running-${label}`);
      assert.equal(stateAfter.resumableCompaction?.status, 'interrupted');
    } finally {
      engine.dispose();
    }
  }
});

await test('v092-astra-r2-p2-protected-parallel-cleanup-is-single-atomic-update', async root => {
  for (const [label, replacedByConcurrent] of [
    ['owned-completed-atomic-delete', false],
    ['concurrent-replacement-preserved', true],
  ]) {
    const position = { turn: 2, step: 2 };
    const tools = buildToolBatch(Array(4).fill('p'.repeat(20000)), 2);
    for (const event of tools) Object.assign(event.data, position);
    const session = createSession([
      buildMessage('system', 'Rules.'), { type: 'turn/start', data: { turn: 1 } },
      checkpoint(), buildMessage('assistant', 'Remaining closed work.'),
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', data: { turn: 2 } }, buildMessage('user', 'Run tools.'),
      { type: 'step/start', data: position }, ...tools, { type: 'step/end', data: position },
    ]);
    const costs = [1000, 12000, 78000, 1000, 1000, 19500, 19500, 19500, 19500];
    const { engine, context } = pressureContext(join(root, label), { session, costs });
    try {
      const prefixSeqs = [session.surface.nodes[1], session.surface.nodes[2]];
      assert.ok(resolveProtectedParallelBoundary(session, context.state.lastMeasurement, context.spec));
      const pendingA = freezeContinuation(engine.sessionState, session, prefixSeqs, 12000);
      const jobA = writeResumableCompaction(engine.sessionState, session.id, {
        jobId: 'job-a',
        trigger: 'pressure',
        status: 'interrupted',
        interruptReason: 'error',
        remainingSeqs: prefixSeqs,
        remainingSourceSha256: engine._sourceHashForSeqs(session, prefixSeqs),
        consecutiveFailures: 0,
      });
      context.state.resumableJob = jobA;
      let updateCalls = 0;
      const origUpdate = engine.sessionState.update.bind(engine.sessionState);
      let pendingB = null;
      if (replacedByConcurrent) {
        engine._compactRegionCore = async () => {
          pendingB = { ...pendingA, id: 'concurrent-pending-b' };
          origUpdate(session.id, (current) => ({ ...current, continuationPending: pendingB }));
          writeResumableCompaction(engine.sessionState, session.id, {
            jobId: 'job-b-paused-budget',
            trigger: 'pressure',
            status: 'paused_budget',
            interruptReason: 'budget_exhausted',
            remainingSeqs: prefixSeqs,
            remainingSourceSha256: engine._sourceHashForSeqs(session, prefixSeqs),
            consecutiveFailures: 0,
          });
          updateCalls = 0;
          throw Object.assign(new Error('not smaller'), {
            code: 'CONTINUATION_NOT_SMALLER',
            continuationCompleted: true,
            _continuationPendingId: pendingA.id,
            _continuationPendingSourceSha256: pendingA.sourceSha256,
            _continuationPendingSeqs: prefixSeqs,
          });
        };
      } else {
        engine._compactRegionCore = async () => {
          updateCalls = 0;
          throw Object.assign(new Error('not smaller'), {
            code: 'CONTINUATION_NOT_SMALLER',
            continuationCompleted: true,
            _continuationPendingId: pendingA.id,
            _continuationPendingSourceSha256: pendingA.sourceSha256,
            _continuationPendingSeqs: prefixSeqs,
          });
        };
      }
      engine._readPendingContinuationAcceptedPages = () => 1;
      engine.sessionState.update = (...args) => {
        updateCalls += 1;
        return origUpdate(...args);
      };
      await assert.rejects(
        tryAutoContinuationRegion(engine, {
          ...context,
          pendingContinuation: pendingA,
          currentMeasurement: context.state.lastMeasurement,
          continuationBudget: async () => 12000,
        }),
        err => err?.code === 'CONTINUATION_NOT_SMALLER',
      );
      assert.equal(updateCalls, 1);
      const pendingAfter = readPendingContinuation(engine.sessionState, session);
      const jobAfter = readResumableCompaction(engine.sessionState, session.id);
      if (replacedByConcurrent) {
        assert.equal(pendingAfter?.id, pendingB.id);
        assert.equal(jobAfter?.jobId, 'job-b-paused-budget');
        assert.equal(jobAfter?.status, 'paused_budget');
        assert.equal(context.state.resumableJob?.jobId, 'job-a');
      } else {
        assert.equal(pendingAfter, null);
        assert.equal(jobAfter, null);
        assert.equal(context.state.resumableJob, null);
      }
    } finally {
      engine.dispose();
    }
  }
});

const failed = results.filter(row => !row.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, results }, null, 2));
