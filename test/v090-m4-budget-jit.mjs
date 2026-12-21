// M4 exercises the production budget, queue, archive and continuation paths.
// Requests use deterministic local adapters and disposable storage.
// Host replay also runs when the local release matrix is installed.
import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { decorateCompactCommand } from '../lib/command-compact.js';
import { DEFAULT_CONFIG } from '../lib/config.js';
import { CHECKPOINT_PREAMBLE } from '../lib/prompt.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { hasContinuation, planContinuationMemory, shouldStayInContinuationMode } from '../lib/continuation.js';
import { ContinuationProgressStore } from '../lib/continuation-progress.js';
import { readPendingContinuation } from '../lib/continuation-pending.js';
import { readResumableCompaction } from '../lib/state.js';
import { idleResumeDue, canTriggerNonHumanIdleWakeup } from '../lib/idle-compaction.js';
import { canGrantHumanAuthorization } from '../lib/source-provenance.js';
import { planObservationMask, commitObservationMask } from '../lib/observation-mask.js';
import { planMicrocompact } from '../lib/microcompact.js';
import { __test as history } from '../lib/tools.js';
import { computePrefix } from './m0-bench/metrics.mjs';
import { readPrivateExports } from './m0-bench/private-exports.mjs';
import { routeCases, runRoute } from './m0-bench/budgets.mjs';
import { contextCases, runContext } from './m0-bench/tool-context.mjs';
import { compareRecompilation } from './m0-bench/m4-experiments.mjs';
import {
  buildMessage,
  buildToolBatch,
  buildDraft,
  createSession,
  applyEvents,
  getMessages,
  computeMeasurement,
  createHarness,
  resolveBudget,
} from './m0-bench/session.mjs';

const { resolveRetainTokens } = await readPrivateExports('session-memory.js', ['resolveRetainTokens']);
const { createPageValidators } = await readPrivateExports('continuation-runner.js', ['createPageValidators']);
const { finishAutoBatch, shouldDeferPressure } = await readPrivateExports('engine/auto-pressure.js', [
  'finishAutoBatch',
  'shouldDeferPressure',
]);
const signal = () => new AbortController().signal;
const user = (text, source) => buildMessage('user', text, source);
const assistant = (text) => buildMessage('assistant', text);
const notes = '## Goal\nInspect records.\n## State\nLogged.\n## Next\nReview.\n## Uncertain\nPending.';
const draft = buildDraft(['Inspect records.', 'Logged.', 'Review.']);
const longTurn = [user('Inspect records.'), assistant('x'.repeat(52000)), user('Review.'), assistant('done')];
const pressure = {
  language: 'en',
  retainTokens: 0,
  thresholdRatio: 0.18,
  observationMaskingEnabled: false,
  microcompactEnabled: false,
};
const results = [];
const hosts = [];
async function test(name, fn) {
  try {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'weave-m4-'));
    await fn(scratch.path);
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack });
  }
}

async function withHarness(root, events, options, fn) {
  const session = createSession(events, { id: 'm4', ...options });
  const fixture = createHarness(root, session, { respond: () => draft, ...options });
  try {
    await fn(fixture);
  } finally {
    fixture.engine.dispose();
  }
}

await test('scaled reserve, cold lookup, explicit zero and stale route', async (root) => {
  for (const [index, input] of routeCases.slice(0, 2).entries()) {
    const { actual, expected } = await runRoute(input, root);
    assert.deepEqual(actual, expected);
    assert.equal(actual.retain, 24000);
    assert.equal(actual.range.start, 1);
    assert.equal(actual.range.end, 30 + index * 2);
  }
  const input = routeCases[0];
  await withHarness(root, input.events, input, async (fixture) => {
    const { spec, measurement } = await resolveBudget(fixture);
    const { engine, session, agent } = fixture;
    engine._lastSpec.delete(session);
    const resolveRetain = (policy, candidate) => resolveRetainTokens(engine, session, agent, measurement, policy, candidate);
    assert.equal(resolveRetain(spec.policy), 24000);
    assert.equal(resolveRetain({ ...spec.policy, retainTokens: 0 }, spec), 0);
    assert.equal(resolveRetain(spec.policy, { ...spec, retainTokens: 0 }), 0);
    assert.equal(resolveRetain(spec.policy, { ...spec, provider: 'other', retainTokens: 1 }), 24000);
    assert.equal(resolveRetain(spec.policy, { ...spec, safetyWindow: 10000, retainTokens: 1 }), 24000);
  });
});

await test('impossible prefix rejected before zero timer, valid extension completes', (root) =>
  withHarness(root, longTurn, {}, async ({ engine, session }) => {
    const manager = engine.sessionMemory;
    manager.inFlight.set(session.id, { coveredSeqs: [1, 2, 3], promise: Promise.resolve('accepted') });
    const wait = (candidateSeqs, timeoutMs = 0) => manager.waitForWithin(session.id, { candidateSeqs, timeoutMs });
    try {
      for (const seqs of [
        [1, 2],
        [1, 3, 2],
        [1, 2, 4, 5],
      ]) {
        assert.deepEqual(await wait(seqs), { status: 'incompatible', reason: 'range-mismatch' });
      }
      assert.deepEqual(await wait([1, 2, 3, 4], 1000), { status: 'completed', result: 'accepted' });
    } finally {
      manager.inFlight.delete(session.id);
    }
  }));

await test('default subagent bypass precedes all I/O and accounting, foreground remains available', (root) =>
  withHarness(root, longTurn, { header: { origin: 'subagent' }, config: pressure }, async ({ engine, agent, calls }) => {
    const manager = engine.sessionMemory;
    const traces = [];
    const saved = [manager._store, manager._checkGlobalBudget, engine._measure, engine.sessionState.read];
    let touches = 0;
    manager._store =
      manager._checkGlobalBudget =
      engine._measure =
      engine.sessionState.read =
        () => {
          touches++;
        };
    const result = await withStageTraceContext({ enabled: true, onEvent: (e) => traces.push(e) }, () =>
      manager.maybeSchedule({ agent, policy: engine._resolvePolicy(agent), triggerSource: 'turn-end' }),
    );
    [manager._store, manager._checkGlobalBudget, engine._measure, engine.sessionState.read] = saved;
    assert.deepEqual(result, { scheduled: false, reason: 'subagent-default-skip' });
    assert.ok(traces.some((e) => e.stage === 'sessionMemorySchedule' && e.reason === result.reason));
    assert.equal(touches + calls.length, 0);
    const compacted = await engine.compactNow(agent, signal(), 'manual', false, { fullFold: true });
    assert.ok(compacted?.compactionId && calls.length);
  }));

for (const reason of ['aborted', 'failed', 'checkpoint-floor-unshrinkable']) {
  await test('JIT cooldown, reset and high-water margin for ' + reason, (root) =>
    withHarness(
      root,
      longTurn,
      {
        window: 65536,
        config: { ...pressure, sessionMemoryMode: 'jit', sessionMemoryCooldownMs: 60000, summaryRetryCount: 0 },
        respond: () => '',
      },
      async (fixture) => {
        const { engine, agent, session, calls } = fixture;
        const { measurement, spec } = await resolveBudget(fixture);
        const manager = engine.sessionMemory;
        let reserved = 0;
        const reserve = manager._reserveGlobalBudget.bind(manager);
        manager._reserveGlobalBudget = (...args) => {
          reserved++;
          return reserve(...args);
        };
        if (reason === 'checkpoint-floor-unshrinkable') manager._seqTokens = () => 1;
        const schedule = () => manager.maybeSchedule({ agent, measurement, policy: spec.policy, triggerSource: 'turn-end' });
        const ticket = await schedule();
        if (reason === 'checkpoint-floor-unshrinkable') {
          assert.equal(ticket.reason, reason);
          assert.equal(reserved + calls.length, 0);
          assert.equal(manager._store().read(session.id)?.callsUsed ?? 0, 0);
        } else {
          assert.equal(ticket.scheduled, true, JSON.stringify(ticket));
          if (reason === 'aborted') assert.ok(manager.cancel(session.id));
          const outcome = await ticket.promise;
          assert.equal(outcome.ok, false);
          if (reason === 'aborted') assert.equal(outcome.reason, reason);
        }
        assert.equal((await schedule()).reason, 'cooldown');
        const probe = () =>
          manager.measureRefreshPressure({
            effectivePolicy: spec.policy,
            measurement: { ...measurement, totalTokens: Math.ceil(spec.thresholdTokens * 0.9) },
            targetSession: session,
            effectiveAgent: agent,
            planningController: new AbortController(),
            mode: 'jit',
          });
        assert.equal((await probe()).reason, 'below-high-water');
        manager.resetCycle(session.id);
        assert.ok(!manager.lastRunAt.has(session.id));
        assert.ok((await probe()).resolvedSpec);
      },
    ),
  );
}

for (const finishBeforeCommit of [true, false]) {
  await test('checkpoint resets a fileless JIT cycle, planning finishes ' + (finishBeforeCommit ? 'before' : 'after'), (root) =>
    withHarness(
      root,
      longTurn,
      { window: 65536, config: { ...pressure, sessionMemoryMode: 'jit' } },
      async (fixture) => {
        const { engine, session, agent } = fixture;
        const { spec, measurement } = await resolveBudget(fixture);
        const manager = engine.sessionMemory;
        const pending = Promise.withResolvers();
        const measure = engine._measure;
        engine._measure = () => pending.promise;
        const ticket = manager.maybeSchedule({ agent, measurement: null, policy: spec.policy, triggerSource: 'turn-end' });
        engine._measure = measure;
        assert.ok(manager.cancel(session.id));
        const finish = async () => {
          pending.resolve(measurement);
          assert.equal((await ticket).reason, 'aborted');
        };
        if (finishBeforeCommit) {
          await finish();
          assert.equal(manager.lastRunAt.get(session.id).reason, 'aborted');
          assert.equal(manager.lastRunAt.get(session.id).tokens, measurement.totalTokens);
        }
        manager._recordOversizedRun(session.id, { count: 1 });
        assert.ok(!existsSync(manager._store().file(session.id)));
        const committed = await engine.compactNow(agent, signal(), 'finish-cycle', false, { fullFold: true });
        assert.ok(committed.compactionId);
        if (!finishBeforeCommit) await finish();
        assert.ok(!manager.lastRunAt.has(session.id));
        assert.ok(!manager._oversizedRuns.has(session.id));
        assert.ok(!manager._scheduling.has(session.id));
        assert.ok(!existsSync(manager._store().file(session.id)));
        const next = await manager.maybeSchedule({ agent, measurement: null, policy: spec.policy, triggerSource: 'turn-end' });
        assert.equal(next.reason, 'below-high-water');
      },
    ));
}

await test('JIT floor uses measured pressure for hysteresis when the event supplies no measurement', (root) =>
  withHarness(
    root,
    longTurn,
    { window: 65536, config: { ...pressure, sessionMemoryMode: 'jit', sessionMemoryCooldownMs: 60000 } },
    async (fixture) => {
      const { engine, agent, session, calls } = fixture;
      const { spec, measurement } = await resolveBudget(fixture);
      const totalTokens = Math.ceil(spec.thresholdTokens * 0.9);
      engine._measure = async () => ({ ...measurement, totalTokens });
      const manager = engine.sessionMemory;
      manager._seqTokens = () => 1;
      const schedule = () => manager.maybeSchedule({ agent, measurement: null, policy: spec.policy, triggerSource: 'turn-end' });
      assert.equal((await schedule()).reason, 'checkpoint-floor-unshrinkable');
      const last = manager.lastRunAt.get(session.id);
      assert.equal(last.tokens, totalTokens);
      last.at -= 61000;
      assert.equal((await schedule()).reason, 'below-high-water');
      assert.equal(calls.length, 0);
    },
  ));

await test('delegated JIT reuse rebuilds attachments and rejects stale input, policy and local budget', async () => {
  const result = await compareRecompilation();
  assert.equal(result.additionalRequests, 0);
  assert.ok(result.delegatedTask && result.missingFileNotice && result.diskDeletionDetected && result.workspaceRefreshed);
  assert.ok(result.sourceRejected && result.policyRejected && result.budgetRejected);
});

await test('normalized bytes and strict token feedback omit rejected notes', () => {
  const plan = {
    session: createSession(),
    seqs: [],
    selection: { active: [], decisions: [] },
    preserved: [],
    policy: DEFAULT_CONFIG,
    compactionId: 'm4',
    memoryLimit: 60,
    checkpointBudgetTokens: 100,
    estimateCheckpointTokens: () => 107,
  };
  const text = notes.replace('Logged.', '机密草稿。');
  const rawText = '  ' + text.replaceAll('\n', '\r\n') + '\r\n';
  const actual = Buffer.byteLength(text);
  const bytes = createPageValidators(plan).validate({ rawText });
  const tokens = createPageValidators({ ...plan, memoryLimit: actual }).validate({ rawText });
  for (const result of [bytes, tokens]) {
    assert.equal(result.code, 'CONTINUATION_TOO_LARGE');
    assert.ok(!result.message.includes('机密'));
  }
  assert.ok(
    bytes.message.includes(actual + ' UTF-8 bytes') &&
      bytes.message.includes('60 UTF-8') &&
      bytes.message.includes('at least ' + (actual - 60) + ' UTF-8'),
  );
  assert.ok(
    tokens.message.includes('107 tokens') &&
      tokens.message.includes('100 tokens') &&
      tokens.message.includes('at least 8 tokens'),
  );
  assert.throws(
    () => planContinuationMemory([], DEFAULT_CONFIG, { budgetTokens: 1 }),
    (e) => e.code === 'CONTINUATION_REQUIREMENTS_TOO_LARGE' || e.code === 'CONTINUATION_TOO_LARGE',
  );
});

await test('pressure 630245 to 40587 keeps tail once, critical and hard capacity still block', (root) =>
  withHarness(root, longTurn, {}, ({ engine, session }) => {
    const spec = { thresholdTokens: 40000, messageBudgetTokens: 64000, policy: engine.config };
    const state = {
      trigger: 'pressure',
      initialTotalTokens: 630245,
      chunkResults: [{}, {}],
      foldResults: [],
      reductionTarget: 39999,
      lastResult: { compactionId: 'retained' },
    };
    const finish = (totalTokens, overrides = {}) =>
      finishAutoBatch(engine, session, spec, { ...state, ...overrides }, { ...computeMeasurement(session), totalTokens });
    assert.equal(finish(40587), state.lastResult);
    assert.ok(shouldDeferPressure(engine, session, spec, 40587 + 4096));
    assert.ok(!shouldDeferPressure(engine, session, spec, 40587 + 4097));
    assert.ok(!shouldDeferPressure(engine, session, { ...spec, messageBudgetTokens: 60000 }, 40587));
    for (const [total, overrides] of [
      [52000],
      [64000],
      [193749],
      [40587, { trigger: 'context-overflow' }],
      [40587, { chunkResults: [] }],
      [40587, { initialTotalTokens: 41000 }],
    ]) {
      assert.throws(() => finish(total, overrides), { code: 'COMPACTION_CAPACITY_BLOCKED' });
    }
  }));

const delivery = {
  ...user('Review.', { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' }).data,
  id: 'relay',
};
const idlePolicy = { idleNonHumanWakeupEnabled: true, idleCompactionMinutes: 1 };
const arrival = Date.now() - 1000;
const enqueue = (message = delivery, target = 'next-turn', time = arrival) => ({
  type: 'agent/inbox/spliced',
  time,
  data: { target, start: 0, removedCount: 0, inserted: [message] },
});
const startTurn = { type: 'turn/start', time: arrival, data: { turn: 2 } };
const priorActivity = { ...assistant('logged'), time: arrival - 120000 };
await test('next-turn delivery, earliest arrival, cancellation, passive inputs and human priority', () => {
  const due = (events, batch = [delivery], opts = idlePolicy) =>
    idleResumeDue(createSession([priorActivity, ...events, startTurn]), batch, 1, arrival, opts);
  assert.equal(DEFAULT_CONFIG.idleNonHumanWakeupEnabled, false);
  assert.equal(due([enqueue()], [delivery], {}), null);
  assert.equal(due([enqueue()]).trigger, 'non-human-wakeup');
  assert.equal(due([enqueue(delivery, 'next-step')]), null);
  assert.equal(due([enqueue(delivery, 'next-step', arrival - 119000), enqueue()]), null);
  assert.equal(
    due([
      enqueue(),
      {
        type: 'agent/inbox/spliced',
        time: arrival,
        data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' },
      },
    ]),
    null,
  );
  for (const kind of ['runtime-context', 'system-reminder', 'agent-instructions', 'retry', 'external-fold']) {
    assert.equal(canTriggerNonHumanIdleWakeup({ ...delivery, source: { kind } }), false);
  }
  assert.equal(canTriggerNonHumanIdleWakeup({ ...delivery, externalFold: true }), false);
  assert.equal(canTriggerNonHumanIdleWakeup({ ...delivery, content: [] }), false);
  const human = { ...user('Inspect records.').data, id: 'human' };
  assert.equal(due([enqueue(), enqueue(human)], [delivery, human]).trigger, 'user');
  assert.equal(canGrantHumanAuthorization({ type: 'user/message', data: delivery }), false);
});

await test('non-human resume commits only microcompaction', (root) =>
  withHarness(
    root,
    [user('Inspect records.'), ...buildToolBatch(['r'.repeat(50000)]), priorActivity, enqueue(), startTurn],
    { config: { ...idlePolicy, idleFullSummaryEnabled: true, microcompactKeepRecentTools: 0 } },
    async ({ engine, session, agent, calls }) => {
      const result = await engine._compactBeforeResume(agent, signal(), [delivery]);
      assert.equal(calls.length, 0);
      assert.equal(result?.status, 'microcompacted');
      assert.ok(session.surface.replaceGeneration > 0);
      assert.ok(!getMessages(session).some((m) => m.source?.kind === 'compact-checkpoint'));
    },
  ));

await test('softened disk verification and non-prefix snapshot projection', () => {
  assert.ok(
    CHECKPOINT_PREAMBLE.includes(
      'verify current disk state before edits or handoff and when a claim depends on it. Avoid rereading unrelated background files.',
    ),
  );
  const { evidence } = runContext(contextCases[0]);
  assert.equal(evidence.projectedFullCopies, 1);
  assert.equal(evidence.prefixFullCopies, 3);
  const changes = runContext(contextCases[1]);
  assert.deepEqual(changes.actual, changes.expected);
});

async function verifyHostFolds(session) {
  for (const version of ['0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.4']) {
    const root = resolve('.local/host-runtime-' + version);
    if (!existsSync(root)) continue;
    const modules = join(root, 'node_modules/@deepseek-ai');
    const path = join(
      modules,
      existsSync(join(modules, 'dsh-session-store')) ? 'dsh-session-store' : 'dsh-session',
      'lib/index.js',
    );
    const { foldSurface } = await import(pathToFileURL(path).href);
    assert.deepEqual(foldSurface(session.snapshotEvents()).nodes, session.surface.nodes);
    hosts.push(version);
  }
}

const readHistory = (engine, session, compactionId, seq) =>
  history.runTool('history_read', engine.archive, { compactionId, seq, full: true }, { session });
await test('Stage 1 companion rewrite preserves prefix and retained tail, archives the exact original', async (root) => {
  const snapshot = 'runtime '.repeat(440);
  const context = (extra = {}, text = snapshot) => user(text, { kind: 'runtime-context', ...extra });
  const events = [
    user('Inspect records.'),
    context(),
    ...buildToolBatch(['t'.repeat(24000)]),
    context(),
    context({ baseline: false }),
    context({ changes: [] }),
    context({ tag: 'different' }),
    context({}, snapshot + 'extra'),
    assistant('done'),
    user('Review.'),
    context(),
    context(),
    assistant('tail'),
    startTurn,
  ];
  await withHarness(root, events, {}, async ({ engine, session }) => {
    const before = getMessages(session);
    const measurement = computeMeasurement(session, 1000);
    const options = { compactionId: 'weave-m4-snapshot', keepRecentTools: 0, retainTokens: 4000 };
    const plan = planObservationMask(session, measurement, 4000, options);
    assert.deepEqual(
      plan?.targets.map((t) => t.seq),
      [4, 5],
    );
    assert.deepEqual(
      planMicrocompact(session, measurement, options)?.targets.map((t) => t.seq),
      [4, 5],
    );
    assert.deepEqual(
      planObservationMask(session, measurement, 0, { ...options, onlySeqs: new Set([4, 5]) }).targets.map((t) => t.seq),
      [4],
    );
    const plain = createSession([context(), context(), assistant('done'), user('tail'), startTurn]);
    assert.ok(!planObservationMask(plain, computeMeasurement(plain), 0, options)?.targets.length);
    const result = await commitObservationMask({ session, plan, archive: engine.archive, signal: signal() });
    assert.deepEqual(result?.maskedSeqs, [4, 5]);
    assert.equal(computePrefix(before, getMessages(session)).firstDifferentMessage, 3);
    const replacement = session.eventAt(session.surface.nodes[4]);
    assert.deepEqual(replacement.sourceEventSeqs, [5]);
    assert.equal(replacement.data.source.supersededBySeq, 13);
    assert.equal(replacement.data.source.archivedDuplicate, true);
    assert.equal(session.eventAt(replacement.seq - 1).type, 'compaction/prune');
    const recalled = await readHistory(engine, session, result.compactionId, 5);
    assert.ok(recalled.includes(snapshot.trim()), recalled.slice(0, 200));
    await verifyHostFolds(session);
  });
});

for (const [rawInput, reply] of [
  ['/compact --all -- Inspect records.', 'Logged.'],
  ['/compact --all', 'log '.repeat(225)],
]) {
  await test(rawInput + ' rejects an unshrinkable wave without blocking subsequent turns', (root) =>
    withHarness(
      root,
      [
        { type: 'turn/start', data: { turn: 1 } },
        user('Inspect records.'),
        assistant(reply),
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ],
      { respond: (request) => JSON.stringify(request.messages).includes('BEGIN ARCHIVED TRANSCRIPT DATA') ? notes : draft },
      async ({ engine, agent, session, calls }) => {
        let preStep;
        engine._registerPreStepHook({ on: (name, fn) => { if (name === 'agent/pre-step') preStep = fn; } });
        const update = engine.sessionState.update.bind(engine.sessionState);
        let registeredProgress = false;
        engine.sessionState.update = (id, change) => {
          const state = update(id, change);
          if (state.continuationPending || state.resumableCompaction?.status === 'interrupted') registeredProgress = true;
          return state;
        };
        const compact = engine._compactRegionCore.bind(engine);
        let rejection;
        let continuationCalls = 0;
        engine._compactRegionCore = async (start, end, target, abort, options) => {
          const before = calls.length;
          try {
            return await compact(start, end, target, abort, options);
          } catch (error) {
            if (options.continuation) rejection = error.code;
            throw error;
          } finally {
            if (options.continuation) continuationCalls += calls.length - before;
          }
        };
        const command = decorateCompactCommand({ name: 'compact', handler: () => assert.fail('unexpected fallback') }, engine);
        const receipt = await command.handler({ agent, rawInput, signal: signal(), commandId: 'short' });
        assert.equal(receipt.kind, 'error');
        assert.equal(rejection, 'CONTINUATION_NOT_SMALLER', JSON.stringify({ receipt, attempts: calls.length }));
        assert.equal(continuationCalls, 0);
        assert.equal(registeredProgress, false);
        assert.ok(!readPendingContinuation(engine.sessionState, session));
        assert.ok(!readResumableCompaction(engine.sessionState, session.id));
        assert.ok(!existsSync(join(root, 'continuation-progress')));
        assert.deepEqual(session.surface.nodes, [1, 2]);
        const attempts = calls.length;
        assert.equal(engine.sessionState.read(session.id).failures, 0);
        let entered = 0;
        for (const turn of [2, 3]) {
          session.append('turn/start', { turn });
          const message = user('Review.').data;
          await preStep({ agent, signal: signal(), messages: [message] }, async () => { entered++; });
          assert.equal(entered, turn - 1);
          assert.ok(!engine.sessionState.read(session.id).stopped);
          assert.equal(engine.sessionState.read(session.id).failures, 0);
          session.append('turn/end', { turn, reason: { kind: 'completed' } });
        }
        assert.equal(calls.length, attempts);
      },
    ));
}

await test('focused multi-chunk manual summary retains a legal split', (root) =>
  withHarness(
    root,
    Array.from({ length: 6 }, (_, i) => [user('Inspect records. ' + i), assistant('a'.repeat(21000))]).flat(),
    { config: { ...pressure, summaryInputMaxBytes: 50000, cachePreservePrefix: false, summaryConcurrency: 1 } },
    async ({ engine, agent, calls }) => {
      const result = await engine.compactNow(agent, signal(), 'focus', false, {
        fullFold: true,
        focusInstruction: 'Inspect records.',
      });
      assert.ok(result.compactionId && calls.length > 1);
      assert.ok(calls[0].some((message) => JSON.stringify(message.content).includes('Inspect records.')));
    },
  ));

await test('single-span floor defers only without an automatic continuation fallback', async (root) => {
  for (const continuationEnabled of [true, false]) {
    const events = [user('Inspect records.'), assistant('log'), user('latest'), assistant('tail'), startTurn];
    await withHarness(
      join(root, String(continuationEnabled)),
      events,
      { window: 65536, config: { ...pressure, retainTokens: 1000, continuationEnabled } },
      async ({ engine, agent, session, calls }) => {
        engine.ctx.tokenMeter.measure = () => ({
          totalTokens: 12060,
          nodes: session.surface.nodes.map((seq, i) => ({ seq, tokens: [20, 40, 20, 11980][i] })),
        });
        const dispatched = [];
        engine._compactRegionCore = async (start, end, _agent, _signal, options) => {
          dispatched.push({ start, end, canFallback: options.deferCapacityFailureRecord });
          throw Object.assign(new Error('dispatch boundary'), { code: 'SUMMARY_NOT_SMALLER' });
        };
        try {
          await engine.compactIfNeeded(agent, 'pressure', signal());
        } catch (error) {
          assert.ok(
            continuationEnabled && ['SUMMARY_NOT_SMALLER', 'COMPACTION_CAPACITY_BLOCKED'].includes(error.code),
            error.code,
          );
        }
        assert.equal(calls.length, 0);
        if (continuationEnabled) assert.deepEqual(dispatched[0], { start: 0, end: 1, canFallback: true });
        else assert.deepEqual(dispatched, []);
      },
    );
  }
});

await test('unserved parallel tools survive open-turn rescue and aborted work', (root) =>
  withHarness(
    root,
    [startTurn, user('Inspect records.'), ...buildToolBatch(['r'.repeat(18000), 's'.repeat(19000)], 2)],
    {},
    async ({ engine, agent, session, calls }) => {
      const { tryOpenTurnToolRescue } = await readPrivateExports('engine/auto-pressure.js', ['tryOpenTurnToolRescue']);
      const fresh = computeMeasurement(session);
      const spec = { policy: engine.config, thresholdTokens: 9000, messageBudgetTokens: 20000 };
      const options = { agent, session, spec, fresh, currentSurfaceNodes: session.surface.nodes, openTurnIdx: 0, state: {} };
      const before = [...session.surface.nodes];
      assert.equal((await tryOpenTurnToolRescue(engine, { ...options, runSignal: signal() })).handled, false);
      await assert.rejects(tryOpenTurnToolRescue(engine, { ...options, runSignal: AbortSignal.abort() }), {
        name: 'AbortError',
      });
      assert.deepEqual(session.surface.nodes, before);
      assert.equal(calls.length, 0);
    },
  ));

await test('fragmented wave stops on repeated boundary and retains newer seq before older endpoint', (root) =>
  withHarness(
    root,
    [user('a'), assistant('b'), user('c'), assistant('d'), user('tail')],
    {},
    async ({ engine, agent, session, calls }) => {
      const { runContinuationWaves } = await import('../lib/engine/parallel-fold.js');
      session.append('user/message', user('replacement').data, { surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 } });
      const args = { session, agent, policy: engine.config, signal: signal(), endSeq: 3 };
      engine._selectContinuationWaveForSession = () => ({ start: 0, end: 1, limited: true, seqs: [0, 1] });
      engine._idleContinuationCanShrink = () => false;
      const idle = await runContinuationWaves(engine, { ...args, idle: true });
      assert.ok(idle.idleSkipped);
      assert.equal(calls.length, 0);
      let commits = 0;
      engine._compactRegionCore = () => {
        commits++;
        const event = session.append('user/message', user('summary').data, {
          surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
        });
        return { replacementSeq: event.seq };
      };
      const result = await runContinuationWaves(engine, args);
      assert.equal(commits, 1);
      assert.deepEqual(result.retainedOriginalSeqs, [5, 3]);
    },
  ));

await test('paid pages pause at budget, automatic retry spends zero and explicit resume finishes', (root) =>
  withHarness(
    root,
    [user('Inspect records.'), assistant('blob '.repeat(23000))],
    {
      config: {
        language: 'en',
        summaryInputMaxBytes: 50000,
        summaryConcurrency: 1,
        summaryRetryCount: 1,
        summaryRetryDelayMs: 0,
        continuationMaxExtraCalls: 0,
      },
      respond: (_, index) => (index === 1 ? notes : 'invalid'),
    },
    async ({ engine, agent, session, calls }) => {
      await assert.rejects(
        engine.compactNow(agent, signal(), 'begin', true),
        (e) => e.code === 'CONTINUATION_CALL_BUDGET' || e.cause?.code === 'CONTINUATION_CALL_BUDGET',
      );
      const pending = readPendingContinuation(engine.sessionState, session);
      const job = readResumableCompaction(engine.sessionState, session.id);
      assert.equal(job?.status, 'paused_budget');
      assert.equal(engine._readPendingContinuationAcceptedPages(session, pending), 1);
      const ledger = new ContinuationProgressStore(
        join(root, 'continuation-progress'),
        session.id,
        pending.progressKey,
      ).read().data;
      const remaining = ledger.segments.length - ledger.next;
      const spent = calls.length;
      session.append('turn/start', { turn: 3 });
      await assert.rejects(engine.compactIfNeeded(agent, 'pressure', signal()), { code: 'CONTINUATION_CALL_BUDGET' });
      session.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
      assert.equal(await engine.resumeCompactionFor(session, { agent, signal: signal(), insidePreStep: true }), null);
      assert.equal(await engine.resumeCompactionFor(session, { agent, signal: signal() }), null);
      assert.equal(await engine.resumeCompactionFor(session, { agent, signal: signal(), asyncRollingWave: true }), null);
      assert.equal(calls.length, spent);
      const command = decorateCompactCommand({ name: 'compact', handler: () => assert.fail('implicit grant') }, engine);
      for (const rawInput of ['/compact', '/compact --all', '/compact -- focus']) {
        const blocked = await command.handler({ agent, signal: signal(), rawInput });
        assert.equal(blocked.kind, 'error');
        assert.ok(blocked.text.includes('/compact resume'));
      }
      assert.equal(calls.length, spent);
      const resumed = [];
      engine.ctx.llm.stream = async function* (request) {
        resumed.push(request.messages);
        yield { type: 'text-delta', text: notes };
        yield { type: 'finish', reason: { kind: 'stop' } };
      };
      const receipt = await command.handler({ agent, signal: signal(), commandId: 'resume', rawInput: '/compact resume' });
      assert.equal(receipt.kind, 'success', receipt.text);
      assert.equal(resumed.length, remaining);
      assert.notDeepEqual(resumed[0], calls[0]);
      assert.ok(!readPendingContinuation(engine.sessionState, session));
      assert.ok(hasContinuation(session));
    },
  ));

await test('expansion permits ordinary fold with prior source provenance and readable parent archive', (root) =>
  withHarness(
    root,
    [
      buildMessage('system', 'log'),
      user('Inspect records.', delivery.source),
      user('Do not publish.'),
      user('Please build cache'),
      user('Cancel build cache'),
      assistant('x'.repeat(35000)),
      user('继续。'),
      assistant('已完成扫描，图表尚未验证。\nscanCompleted=true'),
    ],
    {
      header: { origin: 'subagent', parentSession: 'parent' },
      window: 65536,
      config: { language: 'en', retainTokens: 1000, cachePreservePrefix: false },
      respond: (_, index) => (index === 1 ? notes : draft),
    },
    async (fixture) => {
      const { engine, session, agent } = fixture;
      const first = await engine.compactNow(agent, signal(), 'small', true);
      const old = getMessages(session).find((m) => m.source?.continuation)?.source;
      assert.ok(old?.continuation?.messageBudgetTokens > 0 && old.continuation.windowTokens === 65536);
      applyEvents(session, [
        user('Inspect records.'),
        assistant('y'.repeat(32000)),
        user('Keep this tail.'),
        assistant('z'.repeat(9000)),
      ]);
      const small = await resolveBudget(fixture);
      assert.ok(shouldStayInContinuationMode(session, small));
      agent.options.model = 'wide';
      session.requestHeader = () => ({ config: { provider: 'p', model: 'wide', maxTokens: 8192 }, tools: [] });
      engine.ctx.llm.resolveModelInfo = async () => ({ contextWindow: 200000, defaultMaxTokens: 8192 });
      const wide = await resolveBudget(fixture);
      assert.equal(wide.budget.W, 200000);
      assert.ok(!shouldStayInContinuationMode(session, wide));
      const recorded = old.continuation.messageBudgetTokens;
      delete old.continuation.messageBudgetTokens;
      assert.ok(!shouldStayInContinuationMode(session, wide));
      assert.ok(shouldStayInContinuationMode(session, small));
      old.continuation.messageBudgetTokens = recorded;
      assert.ok(shouldStayInContinuationMode(session, { ...wide, pendingContinuation: {} }));
      assert.ok(shouldStayInContinuationMode(session, { ...wide, explicitContinuation: true }));
      const second = await engine.compactNow(agent, signal(), 'large', false, { fullFold: true });
      assert.ok(second.compactionId && !hasContinuation(session));
      const next = getMessages(session).find((m) => m.source.compactionId === second.compactionId).source;
      assert.ok(next.childArchiveIds.includes(first.compactionId));
      for (const reason of ['cancelled', 'cancellation-applied']) {
        const decision = old.memoryDecisions.find((item) => item.reason === reason);
        assert.ok(decision, reason);
        assert.deepEqual(next.memoryDecisions.find((item) => item.reason === reason), decision);
      }
      for (const field of ['memorySources', 'preserved', 'memoryRequirements', 'memoryDecisions']) {
        for (const item of old[field]) {
          const inherited = next[field].find((entry) => entry.seq === item.seq);
          assert.ok(inherited, field);
          if (field === 'memoryRequirements') assert.deepEqual(inherited.blocks, item.blocks);
          else assert.deepEqual(inherited, item);
        }
      }
      assert.ok(
        old.memoryDecisions.length && old.progressFacts.sources.length,
        JSON.stringify({ d: old.memoryDecisions, p: old.progressFacts }),
      );
      assert.deepEqual(next.progressFacts, old.progressFacts);
      assert.deepEqual(next.workReport, old.workReport);
      assert.ok(old.memorySources?.length && old.preserved?.length);
      const delegated = old.memorySources.find((ref) => ref.delegated);
      assert.ok(delegated);
      assert.deepEqual(
        next.memorySources.find((ref) => ref.delegated),
        delegated,
      );
      assert.ok(old.workReport && next.workReport);
      assert.ok((await readHistory(engine, session, first.compactionId, 2)).includes('Do not publish.'));
    },
  ));
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, hosts, results }, null, 2));
if (failed) process.exitCode = 1;
