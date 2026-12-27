// M4 exercises the production budget, queue, archive and continuation paths.
// Requests use deterministic local adapters and disposable storage.
// Host replay also runs when the local release matrix is installed.
import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { apply as mountCommands, decorateCompactCommand } from '../lib/command-compact.js';
import { apply as mountGate } from '../lib/index.js';
import { DEFAULT_CONFIG, EXPLICIT_CONFIG_KEYS, resolveConfig, resolveTargetPolicy, resolveCompactSpec,
  resolveEffectiveMinimumReductionRatio, computeAutomaticTargetTokens } from '../lib/config.js';
import { diagnosticFor } from '../lib/failure-diagnostics.js';
import { resolveEffectiveCompactSpec } from '../lib/window.js';
import { selectCompactableRange } from '../lib/region.js';
import { selectCachePreservingRange } from '../lib/cache-policy.js';
import { measureSummaryRange, planSummaryRange } from '../lib/summary-budget.js';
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

const { resolveRetainTokens, mergePolicy } = await readPrivateExports('session-memory.js', ['resolveRetainTokens', 'mergePolicy']);
const { planRegionForCommit } = await readPrivateExports('engine/span-commit.js', ['planRegionForCommit']);
const { createPageValidators } = await readPrivateExports('continuation-runner.js', ['createPageValidators']);
const {
  finishAutoBatch, shouldDeferPressure, buildCapacityBlockedMeta,
  prepareAutoCompaction, planAdmittedAutoCompaction, runAutoStage1Masking,
} = await readPrivateExports('engine/auto-pressure.js', [
  'buildCapacityBlockedMeta',
  'finishAutoBatch',
  'shouldDeferPressure',
  'prepareAutoCompaction',
  'planAdmittedAutoCompaction',
  'runAutoStage1Masking',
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
    assert.equal(actual.retain, 27904);
    assert.equal(actual.range.start, 1);
    assert.equal(actual.range.end, 28 + index * 2);
  }
  const input = routeCases[0];
  await withHarness(root, input.events, input, async (fixture) => {
    const { spec, measurement } = await resolveBudget(fixture);
    const { engine, session, agent } = fixture;
    engine._lastSpec.delete(session);
    const resolveRetain = (policy, candidate) => resolveRetainTokens(engine, session, agent, measurement, policy, candidate);
    assert.equal(resolveRetain(spec.policy), 27904);
    assert.equal(resolveRetain({ ...spec.policy, retainTokens: 0 }, spec), 0);
    assert.equal(resolveRetain(spec.policy, { ...spec, retainTokens: 0 }), 0);
    assert.equal(resolveRetain(spec.policy, { ...spec, provider: 'other', retainTokens: 1 }), 27904);
    assert.equal(resolveRetain(spec.policy, { ...spec, safetyWindow: 10000, retainTokens: 1 }), 27904);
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
await test('large routes share hard capacity, soft pressure and cold background range', async (root) => {
  const events = Array.from({ length: 40 }, (_, i) => assistant('step ' + i));
  for (const [window, maxTokens, hard, threshold, retain] of [
    [1000000, 8192, 991808, 480000, 95213],
    [1000000, 65536, 934464, 480000, 89708],
    [1000000, 128000, 872000, 480000, 83712],
    [1000000, 131072, 868928, 480000, 83417],
    [1000000, 256000, 744000, 413400, 71424],
    [1000000, 300000, 700000, 387000, 67200],
    [1000000, 300001, 699999, 387000, 67200],
    [1000000, 384000, 616000, 336600, 59136],
    [1000000, 700000, 300000, 147000, 28800],
    [512000, 8192, 503808, 409600, 80609],
    [511999, 8192, 503807, 409599, 80609],
  ]) {
    const options = { id: 'large-' + window + '-' + maxTokens, window, maxTokens, unitCost: 10000 };
    await withHarness(root, events, options, async (fixture) => {
      const { engine, session, agent } = fixture;
      const { spec, measurement } = await resolveBudget(fixture);
      const large = window >= 512000;
      const soft = large && window > 600000;
      assert.deepEqual([spec.contextWindow, spec.safetyWindow, spec.lockedWindow], [window, window, window]);
      assert.deepEqual([spec.workingWindow, spec.largeWindowSoftCapApplied], [soft ? 600000 : window, soft]);
      assert.deepEqual([spec.messageBudgetTokens, spec.thresholdTokens, spec.retainTokens], [hard, threshold, retain]);
      assert.equal(spec.effectiveMinimumReductionRatio, large ? 0.25 : 0.2);
      assert.equal((await engine._resolveSpec(agent, measurement, signal(), { budgetOnly: true })).messageBudgetTokens, hard);
      assert.equal(engine.sessionState.read(session.id).window.safetyWindow, window);
      if (maxTokens === 384000) assert.equal(spec.pressureBudgetTokens, 336600);
      engine._lastSpec.delete(session);
      const background = resolveRetainTokens(engine, session, agent, measurement, spec.policy);
      assert.equal(background, retain);
      const selected = selectCompactableRange(session, measurement, retain);
      assert.ok(selected);
      assert.deepEqual(selectCompactableRange(session, measurement, background), selected);
    });
  }
});

await test('soft window respects mapped locks, global and model overrides, and hard retention errors', async (root) => {
  const model = { provider: 'p', model: 'm' };
  for (const [index, [config, working, threshold]] of [
    [{ windowProviderMap: { 'p/m': 1000000 } }, 1000000, 800000],
    [{ windowProviderMap: { 'p/*': 900000 } }, 900000, 720000],
    [{ largeWindowSoftCapTokens: 0 }, 1000000, 800000],
    [{ largeWindowSoftCapTokens: 300000 }, 300000, 240000],
    [{ largeWindowSoftCapTokens: 0, modelPolicies: [{ ...model, largeWindowSoftCapTokens: 600000 }] }, 600000, 480000],
    [{ modelPolicies: [{ ...model, largeWindowSoftCapTokens: 0 }] }, 1000000, 800000],
    [{ retainTokens: 490000 }, 1000000, 800000],
  ].entries()) {
    await withHarness(root, longTurn, { id: 'override-' + index, window: 1000000, config }, async (fixture) => {
      const { engine, session, agent } = fixture;
      const { spec, measurement } = await resolveBudget(fixture);
      assert.deepEqual([spec.workingWindow, spec.thresholdTokens], [working, threshold]);
      assert.equal(spec.largeWindowSoftCapApplied, working < spec.safetyWindow);
      assert.equal(spec.effectiveMinimumReductionRatio, 0.25);
      engine._lastSpec.delete(session);
      assert.equal(resolveRetainTokens(engine, session, agent, measurement, spec.policy), spec.retainTokens);
      assert.equal((await resolveBudget(fixture)).spec.thresholdTokens, threshold);
    });
  }
  const route = { policy: DEFAULT_CONFIG, safetyWindow: 1000000, rawReserved: 8192 };
  assert.equal(resolveEffectiveCompactSpec({ ...route, windowSource: 'config' }).largeWindowSoftCapApplied, false);
  assert.equal(resolveEffectiveCompactSpec({ ...route, rawReserved: 700000 }).thresholdTokens, 147000);
  assert.equal(resolveCompactSpec(DEFAULT_CONFIG, 1000000, 8192).thresholdTokens, 800000);
  assert.throws(() => resolveEffectiveCompactSpec({ ...route, policy: { ...DEFAULT_CONFIG, retainTokens: 800000 } }),
    { code: 'COMPACTION_RETAIN_EXCEEDS_THRESHOLD' });
});

await test('advanced window settings validate both levels and preserve explicit default values', () => {
  const route = { provider: 'p', model: 'm' };
  for (const value of [-1, 1, 65535, 65536.5, 4000001, '500000', null, NaN, Infinity]) {
    const field = { largeWindowSoftCapTokens: value };
    assert.throws(() => resolveConfig(field), /compaction-weave: largeWindowSoftCapTokens/);
    assert.throws(() => resolveConfig({ modelPolicies: [{ ...route, ...field }] }), /compaction-weave: modelPolicies\[0\].largeWindowSoftCapTokens/);
  }
  for (const value of [0, 65536, 500000, 4000000]) {
    const { config, unknown } = resolveConfig({ largeWindowSoftCapTokens: value });
    assert.deepEqual(unknown, []);
    assert.equal(config.largeWindowSoftCapTokens, value);
    assert.ok(config[EXPLICIT_CONFIG_KEYS].has('largeWindowSoftCapTokens'));
  }
  assert.throws(() => resolveConfig({ modelPolicies: [{ ...route, minimumReductionRatio: 1 }] }), /minimumReductionRatio/);
  const spec = { contextWindow: 1000000, workingWindow: 600000 };
  const policy = resolveTargetPolicy(resolveConfig({ modelPolicies: [
    { ...route, minimumReductionRatio: 0.2, largeWindowSoftCapTokens: 600000 },
  ] }).config, 'p', 'm');
  assert.ok(policy[EXPLICIT_CONFIG_KEYS].has('largeWindowSoftCapTokens'));
  assert.ok(policy[EXPLICIT_CONFIG_KEYS].has('minimumReductionRatio'));
  assert.equal(resolveEffectiveMinimumReductionRatio(policy, spec), 0.2);
  assert.equal(resolveEffectiveMinimumReductionRatio(DEFAULT_CONFIG, spec), 0.25);
  assert.equal(resolveEffectiveMinimumReductionRatio(DEFAULT_CONFIG, { ...spec, safetyWindow: 511999 }), 0.2);
  assert.equal(resolveEffectiveMinimumReductionRatio({ minimumReductionRatio: 0.42 }, spec), 0.42);
});

await test('weave-status appends only a verified soft budget and keeps the original first line', (root) =>
  withHarness(root, longTurn, { id: 'status-private', window: 1000000 }, async (fixture) => {
    const { engine, agent, session, calls } = fixture;
    const services = new Map([
      ['sessions', new Map([[session.id, session]])],
      ['agents', new Map([[session.id, agent]])],
      ['agentPresets', { serviceFor: () => engine }],
    ]);
    const dispose = mountGate({ on() {}, get: name => services.get(name), provide: (name, value) => services.set(name, value) },
      { engine: { archiveDir: join(root, 'archive') } });
    try {
      engine._runtime = services.get('compactionWeaveRuntime');
      engine._runtime.registerEngine(engine);
      engine.ctx.get = name => name === 'compaction' ? engine : undefined;
      engine.pluginVersion = '1.2.3';
      const commands = new Map();
      await mountCommands({
        compaction: engine, commands: { register: def => commands.set(def.name, def) },
        effect: fn => fn(), loader: { import: async () => ({ apply() {} }) },
      });
      const status = async () => (await commands.get('weave-status').handler({ agent })).text;
      const first = '当前会话已绑定 Weave 1.2.3 · auto=true';
      assert.equal((await status()).split('\n')[0], first);
      const { spec } = await resolveBudget(fixture);
      const lines = (await status()).split('\n');
      assert.ok(lines.length >= 2);
      assert.equal(lines[0], first);
      for (const part of ['600,000', '480,000', '25%', 'windowProviderMap', 'largeWindowSoftCapTokens: 0']) {
        assert.ok(lines[1].includes(part), part);
      }
      assert.ok(!lines[1].includes(session.id));
      engine._lastSpec.set(session, { ...spec, largeWindowSoftCapApplied: false });
      const nonCapLines = (await status()).split('\n');
      assert.equal(nonCapLines[0], first);
      assert.ok(!nonCapLines.join('\n').includes('largeWindowSoftCapTokens: 0'));
      assert.equal(calls.length, 0);
    } finally {
      dispose();
    }
  }));

for (const [label, overrides, ratio, target] of [
  ['default', {}, 0.25, 360000],
  ['global', { minimumReductionRatio: 0.2 }, 0.2, 384000],
  ['model', { modelPolicies: [{ provider: 'p', model: 'm', minimumReductionRatio: 0.2 }] }, 0.2, 384000],
]) {
  await test('pressure, cache, JIT and diagnostics agree on ' + label + ' large-window depth', async (root) => {
    const events = [
      user(draft, { kind: 'compact-checkpoint', compactionId: 'initial', preserved: [], memorySources: [] }),
      ...Array.from({ length: 19 }, (_, i) => assistant('private evidence ' + i)),
    ];
    const config = { language: 'en', sessionMemoryMode: 'jit', ...overrides };
    await withHarness(root, events, { id: 'depth-' + label, window: 1000000, unitCost: 24000, config }, async (fixture) => {
      const { engine, agent, session, calls } = fixture;
      const { spec, measurement } = await resolveBudget(fixture);
      assert.equal(spec.effectiveMinimumReductionRatio, ratio);
      assert.equal(computeAutomaticTargetTokens(measurement.totalTokens, spec), target);
      const trace = [];
      const range = withStageTraceContext({ enabled: true, onEvent: event => trace.push(event) }, () =>
        selectCachePreservingRange(session, measurement, spec.retainTokens, spec.policy, undefined, { spec }));
      assert.ok(range);
      assert.equal(trace.findLast(e => e.stage === 'selectCachePreservingRange').savingNeededTokens, 480000 - target);
      const refresh = engine.sessionMemory.selectRefreshRange({
        targetSession: session, effectiveAgent: agent, resolvedSpec: spec, capacityMeasurement: measurement,
        effectivePolicy: mergePolicy(engine.config, spec.policy), mode: 'jit',
      });
      assert.deepEqual(refresh.candidateRange, range);

      // Stop at the real admission hook so the diagnostic captures the selected pressure target.
      const error = Object.assign(new Error('stop after selection'), { code: 'COMPACTION_CAPACITY_BLOCKED' },
        buildCapacityBlockedMeta(session, spec, {}, measurement, 'reduction-target-not-met'));
      let admitted;
      engine._runPreCompactHook = async input => {
        admitted = input.range;
        throw error;
      };
      await assert.rejects(engine.compactIfNeeded(agent, 'pressure', signal()), error);
      assert.deepEqual(admitted, range);
      const report = JSON.parse(await readFile(diagnosticFor(error).path, 'utf8'));
      assert.equal(report.context.settings.largeWindowSoftCapTokens, 600000);
      assert.equal(report.measurements.before.effectiveMinimumReductionRatio, ratio);
      assert.equal(report.measurements.before.thresholdTokens, 480000);
      assert.equal(report.measurements.before.targetTokens, target);
      assert.equal(report.errors[0].minimumReductionRatio, ratio);
      assert.ok(!JSON.stringify(report).includes('private evidence'));
      assert.equal(calls.length, 0);
    });
  });
}

function buildWaveCapacity(window = 200000) {
  return { targets: [{ window, output: 0, margin: 0, inputRatio: 1, scale: 1 }], shrinkLimit: Infinity };
}

// Calibrate host prices against the complete request, including the current instruction envelope.
function buildPricedWave(tokens, events = [assistant('a'.repeat(12000)), assistant('b'.repeat(12000))]) {
  const session = createSession(events);
  const nodes = session.surface.nodes;
  const range = { start: nodes[0], end: nodes.at(-1) };
  const options = { boundedWave: true, language: 'en' };
  let pricedCount;
  const overhead = measureSummaryRange(session, range, { ...options, pricedInput: seqs => {
    pricedCount = seqs.length;
    return tokens;
  } }).inputTokens - tokens;
  options.pricedInput = seqs => Math.floor((tokens - overhead) * seqs.length / pricedCount);
  const measured = measureSummaryRange(session, range, options);
  assert.equal(measured.inputTokens, tokens);
  const plan = (capacity, extra) => planSummaryRange(session, range, capacity, { ...options, ...extra });
  return { session, range, plan, measured };
}

await test('#75 only combines a known-capacity pair through 176000 complete request tokens', () => {
  const capacity = buildWaveCapacity();
  for (const tokens of [160000, 160001, 168000, 176000, 176001]) {
    const { plan } = buildPricedWave(tokens);
    const standard = plan(capacity, { maxChunkTokens: 160000 });
    assert.equal(standard.limited, tokens > 160000);
    const result = plan(capacity);
    assert.equal(result.limited, tokens > 176000);
    if (tokens > 160000 && tokens <= 176000) {
      assert.equal(result.softWaveToleranceApplied, true);
      assert.equal(result.inputTokens, tokens);
      assert.equal(result.end, 1);
    } else {
      assert.deepEqual(result, standard);
    }
  }
  const { plan, measured } = buildPricedWave(168000);
  const fallback = buildWaveCapacity();
  fallback.targets[0].source = 'configured-fallback';
  const chain = { ...capacity, targets: [...capacity.targets, ...fallback.targets] };
  assert.equal(plan(chain).limited, true);
  assert.equal(plan(chain, { singleTarget: true }).softWaveToleranceApplied, true);
  for (const limited of [null, { targets: [], shrinkTokenLimit: 200000 }, buildWaveCapacity(165000),
    fallback, { ...capacity, shrinkTokenLimit: 169000 }, { ...capacity, shrinkLimit: measured.inputBytes - 1 },
    { ...capacity, shrinkLimit: measured.inputBytes + 100 }]) {
    assert.equal(plan(limited).limited, true);
    assert.deepEqual(plan(limited), plan(limited, { maxChunkTokens: 160000 }));
  }
  assert.equal(plan(capacity, { maxArchiveBytes: 36000 }).limited, true);
  assert.equal(plan(capacity, { maxChunkTokens: 161000 }).limited, true);
  assert.equal(plan(capacity, { boundedWave: false }).softWaveToleranceApplied, undefined);
});

await test('#75 keeps user, pairing, provenance and three-chunk barriers', () => {
  const capacity = buildWaveCapacity();
  const turns = Array.from({ length: 49 }, (_, i) => [user('task ' + i), assistant('x'.repeat(1500))]).flat();
  for (const count of [48, 49]) {
    const { plan } = buildPricedWave(168000, turns.slice(0, count * 2));
    assert.equal(plan(capacity).limited, count > 48);
  }
  const tools = buildToolBatch(['x'.repeat(8000), 'y'.repeat(8000)]);
  const events = [assistant('a'.repeat(8000)), assistant('b'.repeat(8000)), ...tools];
  const { session, plan } = buildPricedWave(168000, events);
  assert.equal(plan(capacity).softWaveToleranceApplied, true);
  assert.equal(plan(capacity, { balancedNodesRef: session.surface.nodes, balancedIndices: [0, 1] }).limited, true);
  session.eventAt(5).sourceEventSeqs = [3];
  session.eventAt(6).sourceEventSeqs = [4];
  assert.equal(plan(capacity, { maxToolSourceRefs: 2 }).toolSourceRefs, 2);
  assert.equal(plan(capacity, { maxToolSourceRefs: 1 }).limited, true);

  const triple = buildPricedWave(168000, [assistant('a'.repeat(8000)), assistant('b'.repeat(8000)), assistant('c'.repeat(8000))]);
  const pricedInput = seqs => [0, 82000, 163000, 167000][seqs.length];
  const standard = triple.plan(capacity, { pricedInput, maxChunkTokens: 160000 });
  assert.equal(standard.end, 0);
  assert.deepEqual(triple.plan(capacity, { pricedInput }), standard);
});

const waveHistory = ['a', 'b', 'c'].map(letter => assistant(letter.repeat(12000)));
await test('#75 parallel planning yields to one commit and overflow reselect cannot reuse the soft limit', (root) =>
  withHarness(root, waveHistory, {
    id: 'merge-commit', window: 1000000, unitCost: 55000, config: { language: 'en', summaryConcurrency: 2 },
  }, async (fixture) => {
    const { engine, session, agent, calls } = fixture;
    const { spec } = await resolveBudget(fixture);
    const args = { session, agent, signal: signal(), policy: spec.policy, budgetSpec: spec };
    const batch = await engine._compactChunksConcurrent({
      ...args, pending: [0, 1, 2], maxSlices: 3, results: [], foldResults: [], manual: true,
    });
    assert.equal(batch.used, false);
    assert.deepEqual(batch.pending, [0, 1, 2]);
    const { planned, capacity, reselect } = await planRegionForCommit(engine, {
      ...args, start: 0, end: 2, options: { manual: true },
    });
    assert.equal(planned.softWaveToleranceApplied, true);
    assert.equal(planned.end, 2);
    const retry = await reselect(null, planned);
    assert.ok(capacity.shrinkTokenLimit < 160000);
    assert.ok(retry?.limited && retry.inputTokens <= capacity.shrinkTokenLimit);
    assert.equal(retry.softWaveToleranceApplied, undefined);
    assert.equal(calls.length, 0);
    const committed = await engine.compactNow(agent, signal(), 'merged', false, { fullFold: true });
    assert.deepEqual(committed.shadowedSeqs, [0, 1, 2]);
    assert.equal(calls.length, 1);
    assert.equal(session.surface.nodes.length, 1);
  }));

await test('#75 JIT summarizes and stores the complete two-chunk prefix in one request', (root) =>
  withHarness(root, [...waveHistory, assistant('current')], {
    id: 'merge-jit', window: 1000000,
    config: { language: 'en', sessionMemoryMode: 'jit', observationMaskingEnabled: false, microcompactEnabled: false },
  }, async (fixture) => {
    const { engine, agent, session, calls } = fixture;
    engine.ctx.tokenMeter.measure = target => {
      const measurement = computeMeasurement(target, 55000);
      measurement.nodes.at(-1).tokens = 285000;
      measurement.totalTokens = 450000;
      return measurement;
    };
    const { spec, measurement } = await resolveBudget(fixture);
    const ticket = await engine.sessionMemory.maybeSchedule({ agent, measurement, policy: spec.policy, triggerSource: 'turn-end' });
    assert.ok(ticket.scheduled, JSON.stringify(ticket));
    const outcome = await ticket.promise;
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(ticket.coveredSeqs, [0, 1, 2]);
    assert.equal(calls.length, 1);
    assert.equal(engine.sessionMemory.matchForSpan(session, ticket.coveredSeqs, spec.policy)?.mode, 'exact');
    assert.deepEqual(session.surface.nodes, [0, 1, 2, 3]);
  }));

// A 32K reserve scales to the native 8192. With raw 8192 the next 1K message
// moves the retained tail across the 40624 boundary, exposing one more exchange.
for (const [label, window, config, maxTokens, retain, jitEnd] of [
  ['native', 256000, {}, 8192, 39649, 39],
  ['mapped', 1000000, { windowProviderMap: { 'p/m': 256000 } }, 32000, 39649, 39],
  ['soft cap', 1000000, { largeWindowSoftCapTokens: 256000 }, 32000, 39649, 39],
  ['mapped prefix', 1000000, { windowProviderMap: { 'p/m': 256000 } }, 8192, 40624, 37],
  ['soft cap prefix', 1000000, { largeWindowSoftCapTokens: 256000 }, 8192, 40624, 37],
]) {
  await test('#75 pressure reuses JIT through a completed answer without a checkpoint, ' + label, async (root) => {
    const events = Array.from({ length: 21 }, () => [user('u'.repeat(2048)), assistant('a'.repeat(30720))]).flat();
    events.push(user('u'.repeat(104000)), assistant('a'.repeat(24000)));
    await withHarness(root, events, { id: 'jit-answer-' + window + '-' + label, window, config, maxTokens }, async (fixture) => {
      const { engine, agent, session } = fixture;
      const { spec, measurement } = await resolveBudget(fixture);
      assert.deepEqual([measurement.totalTokens, spec.thresholdTokens, spec.retainTokens], [204032, 204800, retain]);
      const manager = engine.sessionMemory;
      // Hold the refresh until foreground admission so the actual wait and cancellation paths run.
      const release = Promise.withResolvers();
      const runRefresh = manager.runRefresh.bind(manager);
      manager.runRefresh = plan => release.promise.then(() => runRefresh(plan));
      const waitForWithin = manager.waitForWithin.bind(manager);
      let outcome;
      manager.waitForWithin = async (...args) => {
        const pending = waitForWithin(...args);
        release.resolve();
        outcome = await pending;
        return outcome;
      };
      const ticket = await manager.maybeSchedule({ agent, measurement, policy: spec.policy, triggerSource: 'turn-end' });
      assert.ok(ticket.scheduled, JSON.stringify(ticket));
      const { controller } = manager.inFlight.get(session.id);
      try {
        session.append('turn/start', { turn: 23 });
        applyEvents(session, [user('u'.repeat(4000))]);
        const runSignal = signal();
        const admission = await prepareAutoCompaction(engine, agent, session, 'pressure', runSignal);
        assert.equal(admission?.measurement.totalTokens, 205032);
        const prep = await planAdmittedAutoCompaction(engine, agent, session, 'pressure', runSignal, admission);
        const { planned } = await planRegionForCommit(engine, {
          ...prep.initialTargetRange, agent, session, signal: runSignal, options: {},
          policy: prep.spec.policy, budgetSpec: prep.spec,
        });
        await runAutoStage1Masking(engine, {
          ...prep, ...prep.preHookResult, agent, session, trigger: 'pressure', currentMeasurement: prep.measurement, runSignal,
        });
        assert.deepEqual([planned.start, planned.end, planned.softWaveToleranceApplied], [0, 39, true]);
        assert.deepEqual([ticket.range.start, ticket.range.end, outcome?.status, outcome?.reason, controller.signal.aborted],
          [planned.start, jitEnd, 'completed', undefined, false]);
        assert.ok(outcome.result.ok, JSON.stringify(outcome.result));
        const match = manager.matchForSpan(session, prep.initialTargetSeqs, prep.spec.policy, { allowPrefixSplit: true, spec });
        assert.deepEqual(match.coveredSeqs, ticket.coveredSeqs);
        assert.deepEqual([match.mode, match.tailSeqs], jitEnd === planned.end ? ['exact', []] : ['prefix', [38, 39]]);
      } finally {
        engine._busy.delete(session);
        release.resolve();
        await ticket.promise;
      }
    });
  });
}

await test('failed live lookup keeps the raw reserve after mapping a locked 1M route to 200K', (root) =>
  withHarness(root, longTurn, { id: 'mapped-lookup-failure', window: 1000000, maxTokens: 128000 }, async (fixture) => {
    const { engine, agent, session } = fixture;
    assert.equal((await resolveBudget(fixture)).spec.lockedWindow, 1000000);
    engine.config = resolveConfig({ windowProviderMap: { 'p/m': 200000 }, archiveDir: engine.config.archiveDir }).config;
    engine.ctx.llm.resolveModelInfo = async () => { throw new Error('metadata unavailable'); };
    const { spec, measurement } = await resolveBudget(fixture);
    const policy = mergePolicy(engine.config, spec.policy);
    const resolveBackgroundRetain = (effective, candidate) =>
      resolveRetainTokens(engine, session, agent, measurement, effective, candidate);
    assert.equal(engine.sessionState.read(session.id).window.adapterCeiling, 1000000);
    assert.deepEqual([spec.adapterWindow, spec.safetyWindow, spec.rawReservedCompletionTokens], [null, 200000, 128000]);
    assert.deepEqual([spec.retainTokens, resolveBackgroundRetain(policy, spec), resolveBackgroundRetain(policy)],
      [11520, 11520, 11520]);
    // An equivalent clone can reuse a resolved zero. A different ratio must recompute without the stale ceiling.
    assert.equal(resolveBackgroundRetain(policy, { ...spec, retainTokens: 0 }), 0);
    assert.equal(resolveBackgroundRetain({ ...policy, retainRatio: 0.25 }, spec), 18000);
  }));

const shortTailHistory = [
  ...Array.from({ length: 9 }, (_, i) => [user('Inspect record ' + i), assistant('a'.repeat(70584))]).flat(),
  user('u'.repeat(400)), assistant('b'.repeat(600)),
];

await test('#75 merges a small final exchange that cannot shrink on its own', () => {
  const session = createSession(shortTailHistory);
  const capacity = buildWaveCapacity();
  const options = { boundedWave: true, language: 'en' };
  const range = { start: 0, end: 19 };
  const standard = planSummaryRange(session, range, capacity, { ...options, maxChunkTokens: 160000 });
  assert.equal(standard.end, 17);
  const tail = measureSummaryRange(session, { start: 18, end: 19 }, options);
  assert.ok(tail.minimumCheckpointBytes >= tail.sourceBytes && tail.sourceBytes < 2048);
  const merged = planSummaryRange(session, range, capacity, options);
  assert.deepEqual([merged.end, merged.limited, merged.softWaveToleranceApplied], [19, false, true]);
  assert.ok(merged.inputTokens > 160000 && merged.inputTokens <= 176000);
  assert.ok(merged.minimumCheckpointBytes < merged.sourceBytes);
});

await test('#75 leaves three physical chunks of 5K, 156K and 5K separate', () => {
  const session = createSession([5000, 156000, 5000].map(tokens => assistant('x'.repeat(tokens * 4))));
  const range = { start: 0, end: 2 };
  const options = { boundedWave: true, language: 'en' };
  const capacity = buildWaveCapacity();
  const whole = measureSummaryRange(session, range, options);
  assert.ok(whole.inputTokens > 160000 && whole.inputTokens <= 176000);
  assert.ok(measureSummaryRange(session, { start: 1, end: 2 }, options).inputTokens > 160000);
  const standard = planSummaryRange(session, range, capacity, { ...options, maxChunkTokens: 160000 });
  assert.equal(standard.end, 0);
  assert.deepEqual(planSummaryRange(session, range, capacity, options), standard);
});

await test('#75 full fold includes the small final exchange in a single checkpoint', (root) =>
  withHarness(root, shortTailHistory, {
    id: 'short-tail-full', window: 1000000, config: { language: 'en' },
  }, async ({ engine, agent, session, calls }) => {
    const expected = [...session.surface.nodes];
    const result = await engine.compactNow(agent, signal(), '', false, { fullFold: true });
    assert.deepEqual(result.shadowedSeqs, expected);
    assert.deepEqual(session.surface.nodes, [result.replacementSeq]);
    assert.equal(calls.length, 1);
  }));

await test('#75 JIT covers the small final exchange before the retained turn', (root) =>
  withHarness(root, [...shortTailHistory, user('v'.repeat(4000)), assistant('r'.repeat(156000))], {
    id: 'short-tail-jit', window: 256000, config: { language: 'en', sessionMemoryMode: 'jit' },
  }, async (fixture) => {
    const { engine, agent, session, calls } = fixture;
    const { spec, measurement } = await resolveBudget(fixture);
    const expected = session.surface.nodes.slice(0, shortTailHistory.length);
    const ticket = await engine.sessionMemory.maybeSchedule({ agent, measurement, policy: spec.policy, triggerSource: 'turn-end' });
    assert.ok(ticket.scheduled, JSON.stringify(ticket));
    const outcome = await ticket.promise;
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(ticket.coveredSeqs, expected);
    assert.equal(engine.sessionMemory.matchForSpan(session, expected, spec.policy)?.mode, 'exact');
    assert.equal(calls.length, 1);
  }));

await test('a locked 1M route invalidates retention when an equal-sized mapping is added or removed', (root) =>
  withHarness(root, longTurn, { id: 'hot-map-retention', window: 1000000 }, async (fixture) => {
    const { engine, session, agent } = fixture;
    const initial = await resolveBudget(fixture);
    const { spec, measurement } = await resolveBudget(fixture);
    assert.deepEqual([initial.spec.windowSource, spec.windowSource], ['adapter', 'locked']);
    const resolveBackgroundRetain = (policy, candidate) =>
      resolveRetainTokens(engine, session, agent, measurement, policy, candidate);
    const archiveDir = engine.config.archiveDir;
    engine.config = resolveConfig({ archiveDir, windowProviderMap: { 'p/m': 1000000 } }).config;
    const mappedRetain = resolveBackgroundRetain(engine.config, spec);
    const mapped = (await resolveBudget(fixture)).spec;
    engine.config = resolveConfig({ archiveDir }).config;
    const unmappedRetain = resolveBackgroundRetain(engine.config);
    assert.deepEqual([spec.safetyWindow, mapped.safetyWindow, mapped.windowSource], [1000000, 1000000, 'locked']);
    assert.deepEqual([mapped.retainTokens, spec.retainTokens], [158689, 95213]);
    assert.deepEqual([mappedRetain, unmappedRetain], [mapped.retainTokens, spec.retainTokens]);
    assert.equal(resolveBackgroundRetain(spec.policy, { ...initial.spec, retainTokens: 0 }), spec.retainTokens);
  }));

await test('W1-1 JIT defers full-prefix fallback while checkpoints are below cacheMaxCheckpoints and keeps valid fallbacks', async (root) => {
  const checkpointNode = (id) => user(draft, { kind: 'compact-checkpoint', compactionId: id, preserved: [], memorySources: [] });
  const tail = [assistant('small incremental work 1 '.repeat(1200)), assistant('small incremental work 2')];
  const makeEvents = (cpCount) => [
    ...Array.from({ length: cpCount }, (_, i) => checkpointNode('cp-' + i)),
    ...tail,
  ];
  // 1) Existing checkpoint (< cacheMaxCheckpoints) + insufficient post-checkpoint delta -> prefix-cache-deferred, 0 LLM calls.
  await withHarness(root, makeEvents(1), {
    id: 'w1-1-defer', window: 200000, unitCost: 55000, config: { language: 'en', sessionMemoryMode: 'jit' },
  }, async (fixture) => {
    const { engine, agent, session, calls } = fixture;
    engine.ctx.tokenMeter.measure = (target) => {
      const prices = [102000, 15000, 38000];
      const nodes = target.surface.nodes.map((seq, idx) => ({ seq, tokens: prices[idx] ?? 2500 }));
      return { nodes, totalTokens: 155000 };
    };
    const { spec, measurement } = await resolveBudget(fixture);
    assert.equal(selectCachePreservingRange(session, measurement, spec.retainTokens, spec.policy, undefined, { spec }), null);
    assert.ok(selectCompactableRange(session, measurement, spec.retainTokens, {
      alignToCompletedAssistantBoundary: true,
      protectOpenTurn: true,
      currentTotalTokens: measurement.totalTokens,
      minimumReductionRatio: spec.effectiveMinimumReductionRatio,
    }), 'precondition: legacy selectCompactableRange fallback would have swallowed checkpoint #1');
    const beforeNodes = [...session.surface.nodes];
    const ticket = await engine.sessionMemory.maybeSchedule({ agent, measurement, policy: spec.policy, triggerSource: 'turn-end' });
    assert.deepEqual(ticket, { scheduled: false, reason: 'prefix-cache-deferred' });
    assert.equal(calls.length, 0);
    assert.deepEqual(session.surface.nodes, beforeNodes);
  });

  // 2) Zero checkpoints -> initial JIT warmup still schedules cleanly.
  await withHarness(root, [
    user('Start task.'), assistant('initial turn 1 '.repeat(1200)),
    user('Next step.'), assistant('initial turn 2 '.repeat(1200)),
    user('Tail question.'), assistant('tail'),
  ], {
    id: 'w1-1-zero-cp', window: 200000, unitCost: 30000, config: { language: 'en', sessionMemoryMode: 'jit' },
  }, async (fixture) => {
    const { engine, agent, calls } = fixture;
    const { spec, measurement } = await resolveBudget(fixture);
    const ticket = await engine.sessionMemory.maybeSchedule({ agent, measurement, policy: spec.policy, triggerSource: 'turn-end' });
    assert.equal(ticket.scheduled, true, JSON.stringify(ticket));
    const outcome = await ticket.promise;
    assert.equal(outcome.ok, true);
    assert.equal(calls.length, 1);
  });

  // 3) checkpoints >= cacheMaxCheckpoints -> allows checkpoint consolidation fallback.
  await withHarness(root, makeEvents(4), {
    id: 'w1-1-cap-reached', window: 200000, unitCost: 30000, config: { language: 'en', sessionMemoryMode: 'jit', cacheMaxCheckpoints: 4 },
  }, async (fixture) => {
    const { engine, agent, calls } = fixture;
    const { spec, measurement } = await resolveBudget(fixture);
    const ticket = await engine.sessionMemory.maybeSchedule({ agent, measurement, policy: spec.policy, triggerSource: 'turn-end' });
    assert.equal(ticket.scheduled, true, JSON.stringify(ticket));
    const outcome = await ticket.promise;
    assert.equal(outcome.ok, true);
    assert.equal(calls.length, 1);
  });

  // 4) cachePreservePrefix === false -> allows full-range fallback even with 1 checkpoint.
  await withHarness(root, makeEvents(1), {
    id: 'w1-1-preserve-off', window: 200000, unitCost: 55000, config: { language: 'en', sessionMemoryMode: 'jit', cachePreservePrefix: false },
  }, async (fixture) => {
    const { engine, agent, calls } = fixture;
    const { spec, measurement } = await resolveBudget(fixture);
    const ticket = await engine.sessionMemory.maybeSchedule({ agent, measurement, policy: spec.policy, triggerSource: 'turn-end' });
    assert.equal(ticket.scheduled, true, JSON.stringify(ticket));
    const outcome = await ticket.promise;
    assert.equal(outcome.ok, true);
    assert.equal(calls.length, 1);
  });
});

const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, hosts, results }, null, 2));
if (failed) process.exitCode = 1;
