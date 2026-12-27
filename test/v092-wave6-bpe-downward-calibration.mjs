import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import {
  decayBpeDriftOnStage2Commit,
  recordBpeDriftFromAssistantEvent,
  resetBpeDriftState,
  resolveEffectiveCapacityMeasurement,
} from '../lib/engine/routing-budget.js';
import { estimateHostHeuristicMessage } from '../lib/meter.js';
import { inspectCheckpointOnlyPrefix } from '../lib/microcompact.js';
import { planObservationMask, resolveNodeEffectiveScale } from '../lib/observation-mask.js';
import { withStageTraceContext } from '../lib/stage-trace.js';

const results = [];
const signal = new AbortController().signal;
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, actual + ' vs ' + expected);

// Fixed per-message heuristic prices make the wire/local ratios and budget boundaries exact.
function harness(root) {
  const events = [];
  const listeners = new Map();
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const route = { provider: 'deepseek', model: 'deepseek-flash' };
  const session = {
    id: randomUUID(), surface,
    get seq() { return events.length; },
    eventAt: seq => events[seq],
    snapshotEvents: () => [...events],
    deriveEventMessage: event => event?.data.message,
    requestHeader: () => ({ config: { ...route, maxTokens: 40_000 } }),
    toolHistory: () => [],
  };
  const agent = { session, options: route };
  const meter = {
    estimateMessage: msg => msg.cost ?? estimateHostHeuristicMessage(msg),
    measure() {
      const nodes = surface.nodes.map(seq => {
        const tokens = meter.estimateMessage(events[seq].data.message);
        return { seq, tokens, heuristicTokens: tokens };
      });
      const surfaceTokens = nodes.reduce((sum, node) => sum + node.tokens, 0);
      return { nodes, surfaceTokens, totalTokens: surfaceTokens, baseline: { kind: 'estimated' } };
    },
  };
  const engine = new WeaveCompactionEngine({
    on(name, fn) { listeners.set(name, fn); },
    provide() {}, get() {},
    tokenMeter: meter,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }, resolveConfig({ archiveDir: join(root, 'archive'), auto: true, pressureBreakerAction: 'degrade' }).config);
  engine._agentBySession.set(session, agent);
  const spec = {
    contextWindow: 200_000, messageBudgetTokens: 160_000, thresholdTokens: 130_000, retainTokens: 10_000,
    policy: { ...engine.config, continuationEnabled: false },
  };
  engine._resolveSpec = async () => spec;
  const admitted = [];
  engine._runPreCompactHook = async request => {
    admitted.push(request);
    return { cancelled: true };
  };

  function append(message, { usage, replaceFrom, replaceThrough, notify = true } = {}) {
    const seq = events.length;
    const type = message.role === 'tool' ? 'tool/result' : message.role + '/message';
    const data = { message, source: message.source, content: message.content, usage };
    const event = { seq, type, data, surfaceOp: 'append', time: Date.now() };
    events.push(event);
    if (replaceFrom !== undefined) {
      const start = surface.nodes.indexOf(replaceFrom);
      const end = surface.nodes.indexOf(replaceThrough ?? surface.nodes.at(-1));
      assert.ok(start >= 0 && end >= start);
      event.surfaceOp = { op: 'replace', startSeq: replaceFrom, endSeq: surface.nodes[end] };
      surface.nodes.splice(start, end - start + 1, seq);
      surface.replaceGeneration++;
    } else {
      surface.nodes.push(seq);
    }
    surface.contentGeneration++;
    if (notify) listeners.get('session/event')(session, event);
    return event;
  }
  const user = (cost, kind = 'user', replaceFrom, replaceThrough) => append({
    role: 'user', cost, source: { kind }, content: [{ type: 'text', text: 'History' }],
  }, { replaceFrom, replaceThrough });
  function sample(ratio, notify = true) {
    const inputTokens = Math.round(meter.measure().surfaceTokens * ratio);
    return append({
      role: 'assistant', source: { kind: 'model', ...route }, cost: 1000, content: [{ type: 'text', text: 'Done' }],
    }, { usage: { inputTokens }, notify });
  }
  const state = () => engine._bpeDriftState.get(session);
  const capacity = (raw = meter.measure(), opts) => resolveEffectiveCapacityMeasurement(engine, session, raw, agent, opts);
  const pressure = () => engine.compactIfNeeded(agent, 'pressure', signal);
  return { engine, session, agent, route, meter, listeners, events, spec, admitted, append, user, sample, state, capacity, pressure };
}

async function test(name, fn) {
  const root = await mkdtemp(join(process.env.WEAVE_TEST_ROOT ?? tmpdir(), 'weave-w6-'));
  try {
    await fn(harness(root));
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

await test('graphql-pilot-v4 stacked checkpoints retain calibration without redundant Stage 2', async h => {
  h.user(60_000, 'compact-checkpoint');
  h.engine._lastThreshold.set(h.session, h.spec.thresholdTokens);
  let anchor;
  for (const checkpointPrice of [30_000, 30_000, 28_100]) {
    const start = h.user(20_000);
    for (let turn = 0; turn < 16; turn++) {
      anchor = h.sample(0.65);
      assert.ok(h.state().factor >= 0.65);
    }
    const before = h.state().factor;
    assert.ok(before >= 0.7025 && before < 0.71);
    h.user(checkpointPrice, 'compact-checkpoint', start.seq);
    const after = decayBpeDriftOnStage2Commit(h.engine, h.session);
    close(after, 1 - (1 - before) * 0.8);
    assert.ok(before < after && after < 0.77);
    assert.equal(h.state().lowRatioStreak, 1);
  }
  assert.equal(h.session.surface.replaceGeneration, 3);
  assert.equal(h.session.surface.nodes.includes(anchor.seq), false);
  const raw = h.meter.measure();
  assert.equal(raw.totalTokens, 148_100);
  const wireEstimate = raw.totalTokens * 0.65;
  assert.ok(wireEstimate >= 92_000 && wireEstimate <= 105_000);
  const cap = h.capacity(raw);
  assert.equal(cap.hardBudgetTotalTokens, 148_100);
  assert.equal(cap.effectiveCapacityMode, 'bpe-drift-calibrated');
  assert.ok(wireEstimate < cap.effectiveTotalTokens && cap.effectiveTotalTokens < h.spec.thresholdTokens);
  assert.equal(cap.effectiveTotalTokens, raw.nodes.reduce((n, row) => n + Math.round(row.tokens * h.state().factor), 0));
  const stale = {
    ...raw, totalTokens: 173_100,
    baseline: { kind: 'usage', tokens: 165_000, coveredThroughSeq: anchor.seq },
  };
  const rebased = h.capacity(stale);
  assert.equal(rebased.effectiveCapacityMode, 'stale-usage-anchor-rebased-bpe-drift');
  assert.equal(rebased.staleAnchorRebasedTokens, 25_000);
  assert.equal(rebased.hardBudgetTotalTokens, 148_100);
  assert.equal(rebased.effectiveTotalTokens, cap.effectiveTotalTokens);
  for (const reading of [raw, stale]) {
    h.meter.measure = () => reading;
    assert.equal(await h.pressure(), null);
    assert.equal(h.admitted.length, 0);
  }
  // Positive control: the same stacked surface with calibration cleared crosses the trigger.
  resetBpeDriftState(h.engine, h.session, { floorToCurrentSeq: true });
  await h.pressure();
  assert.equal(h.admitted.length, 1);
  assert.equal(h.admitted[0].totalTokens, 148_100);
});

await test('negative surface delta preserves the live usage share without a second Stage 2 or continuation', async h => {
  const start = h.user(108_000);
  const end = h.sample(1);
  h.user(29_420);
  const anchor = h.sample(1);
  const measureSurface = h.meter.measure;
  const baseline = { kind: 'usage', tokens: 139_420, coveredThroughSeq: anchor.seq };
  h.meter.measure = () => {
    const raw = measureSurface();
    const surfaceDeltaTokens = raw.surfaceTokens - 139_420;
    return { ...raw, baseline, surfaceDeltaTokens, totalTokens: baseline.tokens + surfaceDeltaTokens };
  };
  Object.assign(h.state(), { factor: 0.70, lowRatioStreak: 2 });
  h.spec.policy.continuationEnabled = true;
  h.engine.historyToolsAvailable = true;
  h.engine._runPreCompactHook = async () => ({ cancelled: false });
  const calls = [];
  h.engine._compactRegionCore = async (first, last, agent, signal, options) => {
    calls.push({ first, last, continuation: Boolean(options.continuation) });
    assert.equal(calls.length, 1, 'unexpected follow-up compaction');
    const checkpoint = h.user(11_000, 'compact-checkpoint', first, last);
    decayBpeDriftOnStage2Commit(h.engine, h.session);
    return { compactionId: 'prefix', replacementSeq: checkpoint.seq, shadowedTokenCount: 109_000 };
  };
  const result = await h.pressure();
  assert.deepEqual(calls, [{ first: start.seq, last: end.seq, continuation: false }]);
  assert.equal(h.meter.measure().surfaceDeltaTokens, -98_000);
  const cap = h.capacity();
  assert.equal(cap.hardBudgetTotalTokens, 41_420);
  assert.equal(cap.effectiveTotalTokens, 30_420 + Math.round(11_000 * 0.76));
  assert.ok(cap.effectiveTotalTokens >= 30_420 && cap.effectiveTotalTokens <= cap.hardBudgetTotalTokens);
  assert.deepEqual([...cap.effectiveMeasurement.bpeDriftScaledSeqs], [result.replacementSeq]);
  assert.equal(cap.effectiveMeasurement.pricedBySeq.get(anchor.seq), 1000);
  assert.equal(await h.pressure(), null);
  assert.equal(calls.length, 1);
});

await test('shadowed usage anchor becomes estimated even when the live total equals the gross meter', h => {
  const kept = h.user(30_000);
  const start = h.user(108_000);
  const anchor = h.sample(1);
  h.user(11_000, 'compact-checkpoint', start.seq);
  assert.equal(h.session.surface.nodes.includes(anchor.seq), false);
  h.state().factor = 0.75;
  const raw = {
    ...h.meter.measure(), surfaceDeltaTokens: -98_000,
    baseline: { kind: 'usage', tokens: 139_000, coveredThroughSeq: anchor.seq },
  };
  const cap = h.capacity(raw);
  assert.equal(cap.staleAnchorRebasedTokens, 0);
  assert.equal(cap.hardBudgetTotalTokens, 41_000);
  assert.equal(cap.effectiveTotalTokens, 30_750);
  assert.equal(cap.effectiveMeasurement.pricedBySeq.get(kept.seq), 22_500);
  assert.equal(cap.effectiveMeasurement.effectiveBaselineKind, 'estimated');
  assert.equal(cap.breakdown.baselineKind, 'usage');
  assert.equal(h.capacity(raw, { allowDownwardBpeDrift: false }).effectiveTotalTokens, 41_000);
});

await test('low-ratio noise and duplicate measurements do not constitute a streak', h => {
  h.user(60_000);
  const first = h.sample(0.833);
  const cap = h.capacity();
  assert.equal(cap.bpeDriftFactor, 1);
  assert.equal(cap.effectiveCapacityMode, 'gross');
  assert.equal(cap.effectiveMeasurement.hardBudgetTotalTokens, 61_000);
  assert.equal(cap.effectiveMeasurement.bpeDriftReducedTokens, 0);
  recordBpeDriftFromAssistantEvent(h.engine, h.session, first, h.agent);
  assert.equal(h.state().lowRatioStreak, 1);
  assert.equal(h.state().samples, 0);
  h.sample(0.88);
  assert.equal(h.state().lowRatioStreak, 0);
  h.sample(0.65);
  assert.equal(h.state().factor, 1);
  h.sample(0.65);
  close(h.state().factor, 0.925625);
  assert.equal(h.state().samples, 1);
});

await test('partial usage cannot establish drift against a larger visible same-route text reply', h => {
  h.user(60_000);
  h.sample(0.65);
  const reply = h.append({
    role: 'assistant', source: { kind: 'model', ...h.route }, cost: 20_000,
    content: [{ type: 'text', text: 'response' }],
  }, { usage: { inputTokens: 61_000, outputTokens: 12_000 } });
  h.sample(0.1);
  h.sample(0.1);
  assert.equal(h.state().lowRatioStreak, 0);
  assert.equal(h.state().factor, 1);
  // The same billed output with hidden reasoning has only 4000 visible tokens.
  reply.data.usage.reasoningTokens = 8000;
  h.sample(0.1);
  h.sample(0.1);
  close(h.state().factor, 0.9125);
});

await test('bounded downward EMA, Stage 2 rebound and unconfirmed decay', h => {
  h.user(60_000);
  for (let i = 0; i < 80; i++) {
    h.sample(0.1);
    assert.ok(h.state().factor >= 0.65);
  }
  close(h.state().factor, 0.65);
  h.state().factor = 0.70;
  close(decayBpeDriftOnStage2Commit(h.engine, h.session), 0.76);
  close(decayBpeDriftOnStage2Commit(h.engine, h.session), 0.808);
  assert.equal(h.state().lowRatioStreak, 1);
  h.state().factor = 0.4;
  assert.equal(h.capacity().bpeDriftFactor, 0.65);
  h.state().factor = 2;
  assert.equal(h.capacity().bpeDriftFactor, 1.65);
});

await test('deadzone endpoints recover gently, wire excess pulls back immediately', h => {
  h.user(60_000);
  for (const ratio of [0.88, 0.95, 1, 1.001, 1.12, 1.5, 4]) {
    h.sample(0.65);
    h.sample(0.65);
    const before = h.state().factor;
    assert.ok(before < 1);
    const samples = h.state().samples;
    h.sample(ratio);
    assert.equal(h.state().lowRatioStreak, 0);
    assert.equal(h.state().samples, samples + (ratio > 1.12 ? 1 : 0));
    if (ratio <= 1) close(h.state().factor, before * 0.75 + 0.25);
    else if (ratio <= 1.12) assert.equal(h.state().factor, 1);
    else close(h.state().factor, ratio === 1.5 ? 1.18 : 1.26);
  }
  const cap = h.capacity(undefined, { allowDownwardBpeDrift: false });
  assert.ok(cap.bpeDriftAddedTokens > 0);
  assert.equal(cap.bpeDriftReducedTokens, 0);
  assert.equal(cap.hardBudgetTotalTokens, cap.effectiveTotalTokens);
});

for (const ratio of [1.05, 1.50]) {
  await test('undersized post-commit prompt at ' + ratio + 'x removes the discount without learning drift', async h => {
    h.spec.thresholdTokens = 16_000;
    h.engine._lastThreshold.set(h.session, h.spec.thresholdTokens);
    const start = h.user(20_000);
    h.sample(0.65);
    h.sample(0.65);
    h.user(5200, 'compact-checkpoint', start.seq);
    const discounted = decayBpeDriftOnStage2Commit(h.engine, h.session);
    assert.ok(discounted < 1);
    assert.equal(h.state().lowRatioStreak, 1);
    const samples = h.state().samples;
    const reply = h.sample(ratio);
    assert.equal(reply.data.usage.inputTokens, 5200 * ratio);
    assert.equal(h.state().factor, 1);
    assert.equal(h.state().lowRatioStreak, 0);
    assert.equal(h.state().samples, samples);
    reply.data.content.push({ type: 'tool-call', callId: 'read', toolName: 'read', args: {} });
    h.append({ role: 'tool', toolCallId: 'read', cost: 10_000, content: [{ type: 'text', text: 'result' }] });
    assert.ok(16_200 * discounted < h.spec.thresholdTokens);
    await h.pressure();
    assert.deepEqual(h.admitted.map(request => request.totalTokens), [16_200]);
  });
}

await test('provider and model changes clear the learned factor and streak', h => {
  h.user(60_000);
  for (const change of [{ model: 'deepseek-reasoner' }, { provider: 'other' }]) {
    h.sample(0.65);
    const last = h.sample(0.65);
    assert.ok(h.state().factor < 1);
    Object.assign(h.route, change);
    assert.equal(h.capacity().bpeDriftFactor, 1);
    assert.deepEqual(h.state(), {
      routeKey: h.route.provider + '/' + h.route.model, factor: 1, samples: 0, lowRatioStreak: 0, lastAssistantSeq: last.seq,
    });
  }
});

for (const hook of ['agent/request-error', 'agent/request-finish']) {
  await test(hook + ' resets before early exits and prevents overflow replay', async h => {
    h.user(60_000);
    const emit = failure => h.listeners.get(hook)({
      agent: h.agent, signal, ...(hook === 'agent/request-error' ? { failure } : { reason: { kind: 'error', failure } }),
    }, () => 'next');
    for (const gate of ['auto-off', 'retries-spent', 'reactive']) {
      h.sample(0.65);
      h.sample(0.65);
      const factor = h.state().factor;
      assert.ok(factor < 1);
      await emit({ status: 503 });
      assert.equal(h.state().factor, factor);
      // A missed live event is still discoverable by the measurement supplement.
      h.sample(0.65, false);
      const last = h.user(1000);
      h.engine.config = { ...h.engine.config, auto: gate !== 'auto-off' };
      if (gate === 'retries-spent') h.engine._overflowRetries.set(h.agent, 100);
      let during;
      h.engine.compactIfNeeded = async (_, trigger) => {
        during = { trigger, ...h.state(), measuredFactor: h.capacity().bpeDriftFactor };
        return {};
      };
      const result = await emit(hook === 'agent/request-error' ? { status: 413 } : { cause: { code: 'context_length_exceeded' } });
      if (gate === 'reactive') {
        assert.equal(result.kind, 'retry');
        assert.equal(during.trigger, 'context-overflow');
        assert.equal(during.factor, 1);
        assert.equal(during.measuredFactor, 1);
        assert.equal(during.lastAssistantSeq, last.seq);
      } else {
        assert.equal(result, 'next');
        assert.equal(during, undefined);
      }
      assert.equal(h.capacity().bpeDriftFactor, 1);
      assert.equal(h.state().samples, 0);
      assert.equal(h.state().lowRatioStreak, 0);
      assert.equal(h.state().lastAssistantSeq, last.seq);
    }
    h.sample(0.65);
    assert.equal(h.state().factor, 1);
    assert.equal(h.state().lowRatioStreak, 1);
  });
}

await test('only new heuristic nodes receive discounts, trace and Stage 1 use the same prices', h => {
  h.user(60_000);
  h.sample(0.65);
  const anchor = h.sample(0.65);
  anchor.data.content.push({ type: 'tool-call', callId: 'read-1', toolName: 'read', args: {} });
  const tool = h.append({
    role: 'tool', cost: 10_000, toolCallId: 'read-1', content: [{ type: 'text', text: 'x'.repeat(24000) }],
  });
  const tail = h.user(1000);
  const raw = h.meter.measure();
  raw.baseline = { kind: 'usage', tokens: 40_000, coveredThroughSeq: anchor.seq };
  raw.totalTokens = 51_000;
  raw.pricedBySeq = new Map(raw.nodes.map(row => [row.seq, row.tokens]));
  raw.pricedNodes = raw.nodes.slice();
  const traces = [];
  const cap = withStageTraceContext({ enabled: true, onEvent: e => traces.push(e) }, () => h.capacity(raw));
  const eff = cap.effectiveMeasurement;
  const scaled = Math.round(10_000 * h.state().factor);
  const newTokens = scaled + Math.round(1000 * h.state().factor);
  assert.equal(cap.effectiveTotalTokens, 40_000 + newTokens);
  assert.equal(eff.hardBudgetTotalTokens, 51_000);
  assert.equal(cap.bpeDriftAddedTokens, 0);
  assert.equal(eff.bpeDriftReducedTokens, 11_000 - newTokens);
  assert.equal(cap.bpeDriftReducedTokens, eff.bpeDriftReducedTokens);
  assert.equal(traces.find(e => e.stage === 'effectiveCapacity').bpeDriftReducedTokens, 11_000 - newTokens);
  assert.deepEqual([...eff.bpeDriftScaledSeqs], [tool.seq, tail.seq]);
  for (const row of raw.nodes) {
    const scale = row.seq > anchor.seq ? h.state().factor : 1;
    assert.equal(eff.pricedBySeq.get(row.seq), Math.round(row.tokens * scale));
    assert.equal(resolveNodeEffectiveScale(eff, row.seq), scale);
  }
  assert.equal(eff.nodes.at(-2).tokens, scaled);
  assert.equal(eff.pricedNodes.at(-2).tokens, scaled);
  assert.equal(raw.nodes.at(-2).tokens, 10_000);
  assert.equal(raw.pricedBySeq.get(tool.seq), 10_000);
  const options = { compactionId: 'stage1', thresholdChars: 4000 };
  const fullPlan = planObservationMask(h.session, raw, 0, options);
  const scaledPlan = planObservationMask(h.session, eff, 0, options);
  assert.ok(fullPlan.totalTokensSaved > 0);
  assert.equal(scaledPlan.totalTokensSaved, Math.round(fullPlan.totalTokensSaved * h.state().factor));
  // A net delta of +1 can include 11,000 new tokens and 10,999 removed from the anchor.
  const changed = h.capacity({ ...raw, totalTokens: 40_001, surfaceDeltaTokens: 1 });
  assert.equal(changed.effectiveTotalTokens, 29_001 + newTokens);
  const hard = h.capacity(raw, { allowDownwardBpeDrift: false });
  assert.equal(hard.bpeDriftFactor, 1);
  assert.equal(hard.effectiveTotalTokens, 51_000);
  assert.equal(hard.bpeDriftReducedTokens, 0);
  assert.ok(h.state().factor < 1);
});

await test('prior-turn reasoning is deducted before BPE scaling and remains deducted at the hard wall', h => {
  h.user(60_000);
  h.sample(0.65);
  h.sample(0.65);
  h.append({ role: 'assistant', cost: 5000, content: [
    { type: 'thinking', thinking: 'reason '.repeat(1000) }, { type: 'text', text: 'answer' },
  ] });
  h.user(1000);
  const raw = h.meter.measure();
  delete raw.baseline;
  const cap = h.capacity(raw);
  assert.ok(cap.deductedReasoningTokens > 0);
  assert.equal(cap.effectiveCapacityMode, 'deepseek-prior-turn-deducted-bpe-drift');
  assert.equal(cap.hardBudgetTotalTokens, raw.totalTokens - cap.deductedReasoningTokens);
  assert.equal(cap.effectiveTotalTokens, cap.hardBudgetTotalTokens - cap.bpeDriftReducedTokens);
  assert.equal(h.capacity(raw, { allowDownwardBpeDrift: false }).effectiveTotalTokens, cap.hardBudgetTotalTokens);
});

await test('hard request guard rechecks the unscaled budget after emergency snip', async h => {
  h.user(159_000);
  h.sample(0.65);
  h.sample(0.65);
  assert.ok(h.capacity().effectiveTotalTokens < h.spec.messageBudgetTokens);
  const reasons = [];
  h.engine._emergencySnip = async (agent, spec, signal, reason) => {
    reasons.push(reason);
    h.session.surface.nodes.pop();
    return true;
  };
  const guard = () => h.engine._guardRequestBudget(h.agent, signal);
  await assert.rejects(guard, { failureCode: 'COMPACTION_REQUEST_BUDGET_EXCEEDED' });
  assert.equal(h.capacity().hardBudgetTotalTokens, 160_000);
  await guard();
  assert.equal(h.capacity().hardBudgetTotalTokens, 159_000);
  assert.deepEqual(reasons, ['budget-wall', 'budget-wall']);
});

await test('hard wall overrides soft threshold, breaker bypass, hysteresis, minGrowth and checkpoint-only skips', async h => {
  h.user(158_000);
  h.sample(0.65);
  h.sample(0.65);
  h.user(160_000, 'compact-checkpoint', 0);
  assert.ok(inspectCheckpointOnlyPrefix(h.session, h.session.surface.nodes));
  h.state().factor = 0.7;
  assert.equal(h.capacity().effectiveTotalTokens, 112_000);
  h.engine.sessionState.update(h.session.id, state => ({ ...state, stopped: true, failures: 3 }));
  await assert.rejects(h.pressure, { failureCode: 'COMPACTION_STOPPED' });
  h.engine.sessionState.update(h.session.id, state => ({ ...state, stopped: false, failures: 0 }));
  h.engine.config = { ...h.engine.config, minGrowthTokens: 5000 };
  h.engine._lastTotal.set(h.session, 129_000);
  h.engine._softHysteresisFloor.set(h.session, {
    thresholdTokens: 130_000, messageBudgetTokens: 160_000, replaceGeneration: 1, floorTokens: 112_000,
  });
  await h.pressure();
  assert.equal(h.admitted.length, 1);
  h.state().factor = 0.82;
  await h.pressure();
  assert.equal(h.admitted.length, 2);
  h.spec.messageBudgetTokens++;
  await h.pressure();
  assert.equal(h.admitted.length, 2);
});

await test('paused pressure can only pass below both limits and never bypasses recovery', async h => {
  h.user(158_000);
  h.sample(0.65);
  h.sample(0.65);
  h.state().factor = 0.70;
  const allowed = failureCode => h.engine._allowPausedBelowThreshold(h.agent, {
    code: 'COMPACTION_AUTOMATIC_BLOCKED', failureCode,
  }, signal);
  assert.equal(await allowed('COMPACTION_STOPPED'), false);
  h.spec.messageBudgetTokens++;
  assert.equal(await allowed('COMPACTION_STOPPED'), true);
  assert.equal(await allowed('COMPACTION_REQUEST_BUDGET_EXCEEDED'), false);
  assert.equal(await allowed('RECOVERY_REQUIRED'), false);
});

await test('idle STREAM_ERROR propagates at or above the undiscounted half-budget watermark', async h => {
  h.engine.config = { ...h.engine.config, idleCompactionMinutes: 30, idleFullSummaryEnabled: true,
    microcompactEnabled: false, contextCollapseEnabled: false };
  h.user(82_000);
  h.sample(0.65);
  h.sample(0.65);
  const now = Date.now();
  for (const event of h.events) event.time = now - 31 * 60_000;
  const messages = [{ id: 'resume', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue' }] }];
  h.events.push({ seq: h.session.seq, type: 'agent/inbox/spliced', time: now, data: { target: 'next-turn', start: 0, inserted: messages } });
  h.events.push({ seq: h.session.seq, type: 'turn/start', time: now, data: { turn: 2 } });
  h.engine._compactManual = async () => { throw Object.assign(new Error('upstream 502'), { code: 'STREAM_ERROR' }); };
  const resume = () => h.engine._compactBeforeResume(h.agent, signal, messages);
  assert.equal(h.capacity().hardBudgetTotalTokens, 84_000);
  assert.ok(h.capacity().effectiveTotalTokens < 80_000);
  await assert.rejects(resume, { code: 'STREAM_ERROR' });
  h.spec.messageBudgetTokens = 168_000;
  await assert.rejects(resume, { code: 'STREAM_ERROR' });
  h.spec.messageBudgetTokens = 168_002;
  assert.equal((await resume()).skippedError.code, 'STREAM_ERROR');
});

console.log(JSON.stringify(results, null, 2));
if (results.some(row => !row.pass)) process.exitCode = 1;
