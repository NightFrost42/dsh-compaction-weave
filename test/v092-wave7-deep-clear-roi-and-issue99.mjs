// Wave 7 regressions: 200K+ Stage 1 cache-ROI guard, weak-prefix & DeepSeek
// reasoning-strip broken-head deep clear, JIT co-source parity, and Issue #99
// tiered continuation tail protection with non-visible cacheSelection telemetry.
import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  computeBrokenHeadDeepClearTarget,
  computeEffectivePreservedPrefix,
  planPrefixOrDeepClearRange,
  selectCachePreservingRange,
} from '../lib/cache-policy.js';
import { resolveConfig, resolveEffectiveCacheMaxCheckpoints } from '../lib/config.js';
import { hasContinuation, shouldStayInContinuationMode } from '../lib/continuation.js';
import { memorySourceRefs } from '../lib/memory-policy.js';
import { estimateStage1Sweep } from '../lib/microcompact.js';
import { readResumableCompaction, writeResumableCompaction } from '../lib/state.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { readPrivateExports } from './m0-bench/private-exports.mjs';
import {
  applyEvents,
  buildDraft,
  buildMessage,
  buildToolBatch,
  computeMeasurement,
  createHarness,
  createSession,
  resolveBudget,
} from './m0-bench/session.mjs';

const results = [];
async function test(name, verify) {
  try {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'wave7-'));
    await verify(scratch.path);
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack ?? String(error) });
    process.exitCode = 1;
  }
}

function makeCheckpoint(text = 'Prior stable summary.', extraSource = {}) {
  return buildMessage('user', text, {
    kind: 'compact-checkpoint',
    compactionId: `cp-${Math.random().toString(36).slice(2, 8)}`,
    preserved: [],
    memorySources: [],
    ...extraSource,
  });
}

function makeMeasured(session, prices) {
  const nodes = [...session.surface.nodes];
  const pricedBySeq = new Map(nodes.map((seq, i) => [seq, prices[i] ?? 0]));
  const totalTokens = nodes.reduce((sum, seq) => sum + (pricedBySeq.get(seq) ?? 0), 0);
  return { nodes, pricedBySeq, totalTokens };
}

function estimatePressure200k({ total = 195000, saved = 25000, suffix = 65000, thresholdTokens = 160000, messageBudgetTokens = 192000, hasStage2Candidates = true, atWall = false } = {}) {
  const session = createSession([buildMessage('user', 'Inspect workspace.')]);
  const nodes0 = session.surface.nodes;
  applyEvents(session, buildToolBatch(['x'.repeat(120000)]));
  const trSeq = session.surface.nodes.at(-1);
  applyEvents(session, [buildMessage('assistant', 'Analyzed.')]);
  session.append('turn/start', { turn: 2 });
  const nodes = [...session.surface.nodes];
  const head = Math.max(0, total - saved - suffix);
  const pricedBySeq = new Map(nodes.map((seq) => [seq, 0]));
  pricedBySeq.set(nodes0[0], head);
  pricedBySeq.set(trSeq, saved);
  pricedBySeq.set(nodes.at(-1), suffix);
  return estimateStage1Sweep({
    session,
    measurement: {
      nodes,
      pricedBySeq,
      totalTokens: total,
      hardBudgetTotalTokens: atWall ? messageBudgetTokens - 100 : total,
    },
    retainTokens: 0,
    spec: { thresholdTokens, messageBudgetTokens, contextWindow: 200000, workingWindow: 200000 },
    policy: resolveConfig({}).config,
    mode: 'pressure',
    hasStage2Candidates,
  });
}

// ── Module A: 200K+ Stage 1 cache-ROI guard ──

await test('A1: 200K blocks 2.03x-7.67x inverted trims and allows 0.38x/1.08x profitable trims', () => {
  const inv203 = estimatePressure200k({ total: 170000, saved: 20000, suffix: 40600 });
  assert.equal(inv203.skippedForLowCacheRoi, true);
  const inv767 = estimatePressure200k({ total: 165000, saved: 15000, suffix: 115050 });
  assert.equal(inv767.skippedForLowCacheRoi, true);
  const good038 = estimatePressure200k({ total: 170000, saved: 30000, suffix: 11400 });
  assert.equal(good038.skippedForLowCacheRoi, false);
  assert.equal(good038.shouldEnter, true);
  const good108 = estimatePressure200k({ total: 170000, saved: 40000, suffix: 43200 });
  assert.equal(good108.skippedForLowCacheRoi, false);
  assert.equal(good108.shouldEnter, true);
});

await test('A2: Stage 1 cache-ROI never blocks hard-wall rescue or when no Stage 2 candidates exist', () => {
  assert.equal(estimatePressure200k({ total: 195000, saved: 15000, suffix: 120000, atWall: true }).skippedForLowCacheRoi, false);
  assert.equal(estimatePressure200k({ total: 190000, saved: 15000, suffix: 120000, hasStage2Candidates: false }).skippedForLowCacheRoi, false);
});

// ── Module B: weak-prefix, DeepSeek reasoning break, stacking caps, deep clear & JIT parity ──

await test('B1: narrow window caps default cacheMaxCheckpoints at 2, mid at 3, large at 4, explicit override honored', () => {
  const defaultPolicy = resolveConfig({}).config;
  assert.equal(resolveEffectiveCacheMaxCheckpoints(defaultPolicy, { workingWindow: 200000 }), 2);
  assert.equal(resolveEffectiveCacheMaxCheckpoints(defaultPolicy, { workingWindow: 250000 }), 2);
  assert.equal(resolveEffectiveCacheMaxCheckpoints(defaultPolicy, { workingWindow: 350000 }), 3);
  assert.equal(resolveEffectiveCacheMaxCheckpoints(defaultPolicy, { workingWindow: 500000 }), 4);
  assert.equal(resolveEffectiveCacheMaxCheckpoints(defaultPolicy, { workingWindow: 600000 }), 4);
  assert.equal(resolveEffectiveCacheMaxCheckpoints(defaultPolicy, null), 4);
  const explicit4 = resolveConfig({ cacheMaxCheckpoints: 4 }).config;
  assert.equal(resolveEffectiveCacheMaxCheckpoints(explicit4, { workingWindow: 200000 }), 4);
  const explicit6 = resolveConfig({ cacheMaxCheckpoints: 6 }).config;
  assert.equal(resolveEffectiveCacheMaxCheckpoints(explicit6, { workingWindow: 200000 }), 6);
});

await test('B2: root checkpoint 12K on 200K window misses with weak-prefix and triggers broken-head deep clear', () => {
  const session = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('Small root checkpoint.'),
    buildMessage('assistant', 'Heavy turn 1.'),
    buildMessage('assistant', 'Heavy turn 2.'),
    buildMessage('user', 'Recent tail question.'),
    buildMessage('assistant', 'Recent tail answer.'),
  ]);
  const measurement = makeMeasured(session, [2000, 11500, 75000, 65000, 15000, 15000]);
  const policy = resolveConfig({}).config;
  const spec = { contextWindow: 200000, workingWindow: 200000, thresholdTokens: 160000, messageBudgetTokens: 192000 };
  let outcome = null;
  const range = selectCachePreservingRange(session, measurement, 30000, policy, 128000, {
    spec,
    onOutcome: (o) => { outcome = o; },
  });
  assert.equal(range, null);
  assert.equal(outcome?.reason, 'weak-prefix');
  assert.equal(outcome?.preservedPrefixTokens, 13500);
  assert.ok(outcome?.minPreservablePrefixTokens >= 45875);

  const plan = planPrefixOrDeepClearRange({
    session,
    measurement,
    retainTokens: 30000,
    policy,
    spec,
    targetTokens: 128000,
  });
  assert.equal(plan.cacheRangeSelected, false);
  assert.equal(plan.deepClearActive, true);
  assert.equal(plan.mode, 'broken-head-deep-clear');
  assert.ok(plan.deepClearTargetTokens < 128000, `expected deep target < 128000, got ${plan.deepClearTargetTokens}`);
  assert.equal(plan.range?.start, session.surface.nodes[1], 'deep clear must consolidate the weak root checkpoint');
  assert.ok(plan.range.end < session.surface.nodes[4], 'deep clear must protect the 30K tail');
});

await test('B2b: 100K (80K threshold) scales weak-prefix floor to 20K, keeps 24K-30K prefixes, and deep-clears 15K', () => {
  const policy = resolveConfig({}).config;
  const spec80k = { contextWindow: 100000, workingWindow: 100000, thresholdTokens: 80000, messageBudgetTokens: 96000 };
  const make80kSession = () => createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('Stable root checkpoint.'),
    buildMessage('assistant', 'Heavy turn 1.'),
    buildMessage('assistant', 'Heavy turn 2.'),
    buildMessage('user', 'Recent tail question.'),
    buildMessage('assistant', 'Recent tail answer.'),
  ]);

  // total 76000 => max(min(32768, 20000), floor(76000*0.25)=19000) = 20000
  const s76 = make80kSession();
  const m76 = makeMeasured(s76, [2000, 14000, 20000, 16000, 12000, 12000]);
  let o76 = null;
  assert.equal(selectCachePreservingRange(s76, m76, 16000, policy, 64000, { spec: spec80k, onOutcome: (o) => { o76 = o; } }), null);
  assert.equal(o76?.reason, 'weak-prefix');
  assert.equal(o76?.minPreservablePrefixTokens, 20000);

  // total 84000 => max(20000, floor(84000*0.25)=21000) = 21000; healthy 24K and 30K prefixes must survive.
  for (const cpTokens of [22000, 28000]) {
    const sHealthy = make80kSession();
    const tail = 16000;
    const bulk = 84000 - 2000 - cpTokens - tail;
    const mHealthy = makeMeasured(sHealthy, [2000, cpTokens, Math.floor(bulk / 2), bulk - Math.floor(bulk / 2), 8000, 8000]);
    let oHealthy = null;
    const kept = selectCachePreservingRange(sHealthy, mHealthy, tail, policy, 60000, {
      spec: spec80k,
      onOutcome: (o) => { oHealthy = o; },
    });
    assert.ok(kept, `expected healthy ${2000 + cpTokens} prefix to be preserved on 80K threshold`);
    assert.equal(oHealthy?.outcome, 'selected');
  }

  // Weak 15K prefix at total 84000 misses with weak-prefix and enters broken-head deep clear.
  const sWeak = make80kSession();
  const mWeak = makeMeasured(sWeak, [2000, 13000, 28000, 25000, 8000, 8000]);
  let oWeak = null;
  assert.equal(selectCachePreservingRange(sWeak, mWeak, 16000, policy, 60000, { spec: spec80k, onOutcome: (o) => { oWeak = o; } }), null);
  assert.equal(oWeak?.reason, 'weak-prefix');
  assert.equal(oWeak?.minPreservablePrefixTokens, 21000);
  const weakPlan = planPrefixOrDeepClearRange({
    session: sWeak, measurement: mWeak, retainTokens: 16000, policy, spec: spec80k, targetTokens: 60000,
  });
  assert.equal(weakPlan.deepClearActive, true);
  assert.equal(weakPlan.mode, 'broken-head-deep-clear');

  // Tight 40K threshold keeps weak-prefix gate disabled.
  const spec40k = { contextWindow: 50000, workingWindow: 50000, thresholdTokens: 40000, messageBudgetTokens: 48000 };
  const sTight = make80kSession();
  const mTight = makeMeasured(sTight, [1000, 2000, 16000, 14000, 4000, 4000]);
  let oTight = null;
  const keptTight = selectCachePreservingRange(sTight, mTight, 8000, policy, 30000, {
    spec: spec40k,
    onOutcome: (o) => { oTight = o; },
  });
  assert.ok(keptTight);
  assert.equal(oTight?.outcome, 'selected');
});

await test('B3: DeepSeek thinking route accounts for reasoning-strip cache break; non-DeepSeek and signed reasoning do not', () => {
  const policy = resolveConfig({}).config;
  const spec = { provider: 'deepseek-account', contextWindow: 200000, workingWindow: 200000, thresholdTokens: 160000, messageBudgetTokens: 192000 };

  // Open turn without a trailing user message so inserting a user checkpoint advances wire lastUserIdx past seq=2.
  const openSession = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('Root checkpoint.'),
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'unsigned chain of thought' },
          { type: 'text', text: 'Step 1 analysis.' },
        ],
      },
    },
    buildMessage('assistant', 'Step 2 bulky work.'),
    buildMessage('assistant', 'Step 3 tail work.'),
  ]);
  const openNodes = openSession.surface.nodes;
  const openMeas = makeMeasured(openSession, [2000, 12000, 60000, 90000, 25000]);
  const tokensFn = (seq) => openMeas.pricedBySeq.get(seq) ?? 0;

  // Directly verify effective prefix drops at unsigned reasoning seq=2 on DeepSeek routes only.
  const dsPrefix = computeEffectivePreservedPrefix(openSession, openNodes, 3, tokensFn, true);
  assert.equal(dsPrefix.reasoningBreakSeq, openNodes[2]);
  assert.equal(dsPrefix.effectivePrefixTokens, 14000);
  const nonDsPrefix = computeEffectivePreservedPrefix(openSession, openNodes, 3, tokensFn, false);
  assert.equal(nonDsPrefix.reasoningBreakSeq, null);
  assert.equal(nonDsPrefix.effectivePrefixTokens, 74000);

  let dsOutcome = null;
  const dsRes = selectCachePreservingRange(openSession, openMeas, 25000, policy, 120000, {
    spec,
    priorReasoningStripped: true,
    onOutcome: (o) => { dsOutcome = o; },
  });
  assert.equal(dsRes, null);
  assert.equal(dsOutcome?.reason, 'weak-prefix');
  assert.equal(dsOutcome?.reasoningBreakSeq, openNodes[2]);

  let nonDsOutcome = null;
  const nonDsRes = selectCachePreservingRange(openSession, openMeas, 25000, policy, 120000, {
    spec: { ...spec, provider: 'openai' },
    priorReasoningStripped: false,
    onOutcome: (o) => { nonDsOutcome = o; },
  });
  assert.ok(nonDsRes, 'non-DeepSeek route keeps strong 74K prefix');
  assert.equal(nonDsOutcome?.outcome, 'selected');
  assert.equal(nonDsOutcome?.preservedPrefixTokens, 74000);

  // When a newer user message already follows the unsigned reasoning message, inserting at index=3 does NOT advance lastUserIdx.
  const closedSession = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('Root checkpoint.'),
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'unsigned chain of thought' },
          { type: 'text', text: 'Step 1 analysis.' },
        ],
      },
    },
    buildMessage('assistant', 'Step 2 bulky work.'),
    buildMessage('user', 'Tail user already stripped reasoning.'),
  ]);
  const closedMeas = makeMeasured(closedSession, [2000, 12000, 60000, 90000, 20000]);
  const closedPrefix = computeEffectivePreservedPrefix(
    closedSession,
    closedSession.surface.nodes,
    3,
    (seq) => closedMeas.pricedBySeq.get(seq) ?? 0,
    true,
  );
  assert.equal(closedPrefix.reasoningBreakSeq, null);
  assert.equal(closedPrefix.effectivePrefixTokens, 74000);

  // Signed/protected reasoning blocks must NOT trigger a false reasoning break
  const signedSession = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('Root checkpoint.'),
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'signed thought', signature: 'sig-123' },
          { type: 'text', text: 'Step 1 analysis.' },
        ],
      },
    },
    buildMessage('assistant', 'Step 2 bulky work.'),
    buildMessage('assistant', 'Step 3 tail work.'),
  ]);
  const signedMeas = makeMeasured(signedSession, [2000, 12000, 60000, 90000, 25000]);
  const signedRes = selectCachePreservingRange(signedSession, signedMeas, 25000, policy, 120000, {
    spec,
    priorReasoningStripped: true,
  });
  assert.ok(signedRes, 'signed thinking block must not trigger reasoning-strip break');
});

await test('B4: >=500K large window keeps 4 checkpoints and strong prefix cache reuse without regression', () => {
  const session = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('CP 1'),
    makeCheckpoint('CP 2'),
    makeCheckpoint('CP 3'),
    buildMessage('assistant', 'Incremental work since CP 3.'),
    buildMessage('user', 'Recent tail.'),
  ]);
  const measurement = makeMeasured(session, [4000, 60000, 60000, 60000, 220000, 80000]);
  const policy = resolveConfig({}).config;
  const spec = { contextWindow: 1000000, workingWindow: 600000, thresholdTokens: 480000, messageBudgetTokens: 991808 };
  const res = selectCachePreservingRange(session, measurement, 80000, policy, 360000, { spec });
  assert.ok(res, 'large window with 3 checkpoints and 184K strong prefix must preserve cache');
  assert.equal(res.start, session.surface.nodes[4]);
  assert.equal(res.end, session.surface.nodes[4]);
});

await test('B5: broken-head deep clear relaxes openTurn (while keeping retainTokens tail) and never escalates below-threshold failures', async (root) => {
  // Mirrors M2:180 / M4:75: 2 checkpoints hit narrow-window checkpoint-cap while closed prefix
  // alone satisfies the shallow 0.75x target, leaving a 120K open-turn fat tail unless deep-clear relaxes openTurn.
  const session = createSession([
    buildMessage('system', 'System baseline.'),
    makeCheckpoint('Checkpoint 1.'),
    makeCheckpoint('Checkpoint 2.'),
    buildMessage('assistant', 'Closed prefix work.'),
    { type: 'turn/start', data: { turn: 2 } },
    buildMessage('user', 'Long open turn task.'),
    buildMessage('assistant', 'Open turn chunk A. '.repeat(200)),
    buildMessage('assistant', 'Open turn chunk B. '.repeat(200)),
    buildMessage('assistant', 'Tail keep me.'),
  ]);
  const nodes = [...session.surface.nodes];
  const prices = new Map([
    [nodes[0], 2000],
    [nodes[1], 25000],
    [nodes[2], 25000],
    [nodes[3], 15000],
    [nodes[4], 5000],
    [nodes[5], 45000],
    [nodes[6], 45000],
    [nodes[7], 25000],
  ]);
  let llmCallCount = 0;
  let forceFailChunk2 = false;
  const fixture = createHarness(root, session, {
    window: 200000,
    config: {
      language: 'en',
      thresholdRatio: 0.8,
      headroomTokens: 0,
      retainTokens: 25000,
      minimumReductionRatio: 0.25,
      observationMaskingEnabled: false,
      microcompactEnabled: false,
      continuationEnabled: true,
      summaryRetryCount: 0,
      summaryRetryDelayMs: 0,
      failureThreshold: 2,
    },
    respond: () => {
      llmCallCount += 1;
      if (forceFailChunk2 && llmCallCount >= 2) {
        throw Object.assign(new Error('transient chunk 2 failure'), { code: 'ECONNRESET' });
      }
      return buildDraft(['Checkpoint 1.', 'Checkpoint 2.', 'Long open turn task.']);
    },
  });
  const { engine, agent } = fixture;
  try {
    engine.ctx.tokenMeter.measure = (target) => {
      const mNodes = target.surface.nodes.map((seq) => {
        const ev = target.eventAt(seq);
        if (ev?.data?.source?.kind === 'compact-checkpoint' && seq !== nodes[1] && seq !== nodes[2]) {
          return { seq, tokens: 6000, heuristicTokens: 6000 };
        }
        const tok = prices.get(seq) ?? computeMeasurement(target).pricedBySeq?.get(seq) ?? 500;
        return { seq, tokens: tok, heuristicTokens: tok };
      });
      return { nodes: mNodes, totalTokens: mNodes.reduce((sum, n) => sum + n.tokens, 0) };
    };
    const { spec, measurement } = await resolveBudget(fixture);
    const plan = planPrefixOrDeepClearRange({
      session,
      measurement,
      retainTokens: spec.retainTokens,
      policy: spec.policy,
      spec,
      targetTokens: Math.floor(measurement.totalTokens * 0.75),
    });
    assert.equal(plan.deepClearActive, true);
    assert.equal(plan.openTurnRelaxedForDeepClear, true);
    assert.equal(plan.range.start, nodes[1]);
    assert.equal(plan.range.end, nodes[6], 'must clear deep into open turn while preserving the 25K tail');
    assert.equal(plan.range.end < nodes[7], true);

    const trace = [];
    const result = await withStageTraceContext(
      { enabled: true, onEvent: (e) => trace.push(e) },
      () => engine.compactIfNeeded(agent, 'pressure', new AbortController().signal),
    );
    assert.ok(result?.replacementSeq !== undefined);
    assert.equal(hasContinuation(session), false);
    assert.ok(session.surface.nodes.includes(nodes[7]), 'retainTokens tail must remain live');
    assert.equal(session.surface.nodes.includes(nodes[6]), false, 'open-turn fat body must be deep-cleared');
    const summaryEv = session.snapshotEvents().findLast((e) => e.type === 'compaction/summary');
    assert.equal(summaryEv?.data?.cacheSelection?.mode, 'broken-head-deep-clear');
    assert.equal(summaryEv?.data?.cacheSelection?.missReason, 'checkpoint-cap');
    const cpMsg = session.deriveEventMessage(session.eventAt(result.replacementSeq));
    assert.equal(cpMsg?.source?.cacheSelection?.mode, 'broken-head-deep-clear');
    assert.equal(JSON.stringify(cpMsg.content).includes('cacheSelection'), false);
    assert.equal(JSON.stringify(cpMsg.content).includes('checkpoint-cap'), false);
    assert.ok(trace.some((e) => e.stage === 'openTurnProtectionRelaxed' && e.reason === 'broken-head-deep-clear'));

    // Second test: interruptible soft deep-clear failure below threshold never enters continuation or trips breaker
    const { runAutoSummaryBatchLoop } = await readPrivateExports('engine/auto-pressure.js', ['runAutoSummaryBatchLoop']);
    const softSess = createSession([
      buildMessage('system', 'System baseline.'),
      makeCheckpoint('Weak cp.'),
      buildMessage('assistant', 'Old bulk 1.'),
      buildMessage('assistant', 'Old bulk 2.'),
      buildMessage('assistant', 'Tail keep.'),
    ]);
    const softFixture = createHarness(root, softSess, {
      window: 200000,
      config: {
        language: 'en',
        thresholdRatio: 0.8,
        headroomTokens: 0,
        retainTokens: 25000,
        minimumReductionRatio: 0.25,
        observationMaskingEnabled: false,
        microcompactEnabled: false,
        continuationEnabled: true,
        summaryRetryCount: 0,
        summaryRetryDelayMs: 0,
        failureThreshold: 1,
      },
    });
    try {
      const sNodes = softSess.surface.nodes;
      const sPrices = new Map([[sNodes[0], 2000], [sNodes[1], 11000], [sNodes[2], 70000], [sNodes[3], 60000], [sNodes[4], 30000]]);
      let chunkCalls = 0;
      softFixture.engine._compactRegionCore = async (start, end, a, sig, opts) => {
        chunkCalls += 1;
        if (chunkCalls === 2) {
          throw Object.assign(new Error('optional deep-clear chunk 2 failed'), { code: 'ECONNRESET' });
        }
        const replacementSeq = softSess.append('user/message', {
          role: 'user',
          content: [{ type: 'text', text: 'Compressed chunk 1' }],
          source: { kind: 'compact-checkpoint', compactionId: 'c1', preserved: [], memorySources: [] },
        }, { surfaceOp: { op: 'replace', startSeq: start, endSeq: end } });
        sPrices.set(replacementSeq, 10000);
        return { compactionId: 'c1', replacementSeq, shadowedSeqs: [start, end], shadowedTokenCount: 100000 };
      };
      softFixture.engine.ctx.tokenMeter.measure = (target) => {
        const mNodes = target.surface.nodes.map((seq) => ({ seq, tokens: sPrices.get(seq) ?? 5000 }));
        return { nodes: mNodes, totalTokens: mNodes.reduce((sum, n) => sum + n.tokens, 0) };
      };
      const softSpec = (await resolveBudget(softFixture)).spec;
      const { handleAutoBatchFailure } = await readPrivateExports('engine/auto-pressure.js', ['handleAutoBatchFailure']);
      const fakeState = {
        trigger: 'pressure',
        deepClearActive: true,
        deepClearTargetTokens: 60000,
        reductionTarget: 129000,
        chunkResults: [{ compactionId: 'c1', replacementSeq: 999, shadowedSeqs: [sNodes[1], sNodes[2]], shadowedTokenCount: 81000 }],
        foldResults: [],
        lastResult: { compactionId: 'c1', replacementSeq: 999, shadowedSeqs: [sNodes[1], sNodes[2]], shadowedTokenCount: 81000 },
        resumableJob: { jobId: 'job-soft', trigger: 'pressure', status: 'running', remainingSeqs: [sNodes[3]], initialTotalNodes: 2, completedNodes: 1, initialTotalTokens: 130000, completedTokens: 81000, completedChunks: 1, waveCount: 0, batchCheckpointSeqs: [], allowForeignFallback: false, checkpointMeta: null, originalBackupId: null, consecutiveFailures: 0 },
        lastMeasurement: { nodes: sNodes, pricedBySeq: sPrices, totalTokens: 102000 },
        pendingOriginals: [sNodes[3]],
      };
      let contWavesCalled = false;
      softFixture.engine._runContinuationWaves = async () => {
        contWavesCalled = true;
        throw new Error('must not escalate soft deep-clear failure to continuation');
      };
      // Drop surface below threshold (160000) while still above deepClearTargetTokens (60000)
      sPrices.set(sNodes[1], 4000);
      sPrices.set(sNodes[2], 6000);
      const softRes = await handleAutoBatchFailure(softFixture.engine, {
        error: Object.assign(new Error('optional deep-clear chunk 2 failed'), { code: 'ECONNRESET' }),
        agent: softFixture.agent,
        session: softSess,
        spec: softSpec,
        trigger: 'pressure',
        runSignal: new AbortController().signal,
        cancelController: new AbortController(),
        capacityContext: {},
        continuationBudget: async () => 10000,
        effectiveFocus: '',
        additionalContext: '',
        softenCoverageForFocus: false,
        syncAutoResumable: () => {},
        hadPendingContinuationAtEntry: false,
        state: fakeState,
      });
      assert.equal(softRes?.compactionId, 'c1');
      assert.equal(contWavesCalled, false, 'below-threshold soft deep-clear failure must not enter continuation');
      assert.equal(readResumableCompaction(softFixture.engine.sessionState, softSess.id), null, 'must clear stale resumable job');
      assert.equal(softFixture.engine._stopped.has(softFixture.engine._keyOf(softSess)), false, 'must not trip breaker');
    } finally {
      softFixture.engine.dispose();
    }
    void runAutoSummaryBatchLoop;
  } finally {
    engine.dispose();
  }
});

await test('B6: JIT selectRefreshRange shares weak-prefix/checkpoint-cap break and defers strong prefix miss', async (root) => {
  const weakSess = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('Small root checkpoint.'),
    buildMessage('assistant', 'Heavy work 1.'),
    buildMessage('assistant', 'Heavy work 2.'),
    buildMessage('user', 'Tail user.'),
  ]);
  const fixture = createHarness(root, weakSess, {
    window: 200000,
    config: { language: 'en', sessionMemoryMode: 'jit' },
  });
  try {
    const { spec } = await resolveBudget(fixture);
    const policy = fixture.engine.config;
    const weakMeas = makeMeasured(weakSess, [2000, 11000, 65000, 60000, 35000]);
    const weakRefresh = fixture.engine.sessionMemory.selectRefreshRange({
      targetSession: weakSess,
      effectiveAgent: fixture.agent,
      effectivePolicy: policy,
      capacityMeasurement: weakMeas,
      mode: 'jit',
      minTokens: 1000,
      resolvedSpec: spec,
    });
    const fgWeak = planPrefixOrDeepClearRange({
      session: weakSess,
      measurement: weakMeas,
      retainTokens: spec.retainTokens,
      policy,
      spec,
      targetTokens: Math.min(spec.thresholdTokens - 1, Math.floor(weakMeas.totalTokens * 0.8)),
    });
    assert.deepEqual(weakRefresh.candidateRange, fgWeak.range, 'JIT and foreground must choose the same weak-prefix deep-clear range');

    const strongSess = createSession([
      buildMessage('system', 'System rules.'),
      makeCheckpoint('Large stable checkpoint.'),
      buildMessage('assistant', 'Small delta.'),
      buildMessage('user', 'Tail user.'),
    ]);
    const strongMeas = makeMeasured(strongSess, [2000, 100000, 15000, 38000]);
    const strongRefresh = fixture.engine.sessionMemory.selectRefreshRange({
      targetSession: strongSess,
      effectiveAgent: fixture.agent,
      effectivePolicy: policy,
      capacityMeasurement: strongMeas,
      mode: 'jit',
      minTokens: 1000,
      resolvedSpec: spec,
    });
    assert.equal(strongRefresh.scheduled, false);
    assert.equal(strongRefresh.reason, 'prefix-cache-deferred');
  } finally {
    fixture.engine.dispose();
  }
});

// ── Module C: Issue #99 continuation tail protection, exit hygiene & handleAutoBatchFailure ──

await test('C1: planAutoContinuationRegion protects retainTokens tail across checkpoint-cap, retired-prefix, insufficient-saving, weak-prefix, and preflight size error', async (root) => {
  const { planAutoContinuationRegion } = await readPrivateExports('engine/auto-pressure.js', ['planAutoContinuationRegion']);
  const cases = [
    { name: 'checkpoint-cap', cps: 4, prices: [2000, 30000, 30000, 30000, 30000, 80000, 55000], cancel: false, forcePreflightFailOnce: false, expectedMiss: 'checkpoint-cap' },
    { name: 'weak-prefix', cps: 1, prices: [2000, 12000, 140000, 55000], cancel: false, forcePreflightFailOnce: false, expectedMiss: 'weak-prefix' },
    { name: 'insufficient-saving', cps: 1, prices: [2000, 180000, 12000, 55000], cancel: false, forcePreflightFailOnce: false, expectedMiss: 'insufficient-saving' },
    { name: 'retired-prefix', cps: 1, prices: [2000, 100000, 100000, 55000], cancel: true, forcePreflightFailOnce: false, expectedMiss: 'retired-prefix' },
    { name: 'cached-preflight-oversized', cps: 1, prices: [2000, 100000, 100000, 55000], cancel: false, forcePreflightFailOnce: true, expectedMiss: null },
  ];
  for (const tc of cases) {
    let session;
    if (tc.cancel) {
      session = createSession([buildMessage('system', 'System rules.')]);
      session.append('user/message', {
        role: 'user',
        content: [{ type: 'text', text: 'deploy=false' }],
        source: { kind: 'user' },
      });
      const origSeq = session.seq - 1;
      const origMsg = { seq: origSeq, text: 'deploy=false', blocks: [{ type: 'text', text: 'deploy=false' }] };
      applyEvents(session, [
        makeCheckpoint('CP with old rule.', { memorySources: memorySourceRefs([origMsg], session) }),
        buildMessage('assistant', 'Post-checkpoint work block.'),
        buildMessage('user', 'deploy=true'),
      ]);
    } else {
      const events = [buildMessage('system', 'System rules.')];
      for (let i = 0; i < tc.cps; i += 1) events.push(makeCheckpoint(`CP ${i}`));
      events.push(buildMessage('assistant', 'Post-checkpoint work block.'));
      events.push(buildMessage('assistant', 'Recent tail tool output.'));
      session = createSession(events);
    }
    const tailSeq = session.surface.nodes.at(-1);
    const firstNonSys = session.surface.nodes[1];
    const fixture = createHarness(root, session, { window: 600000, config: { language: 'en' } });
    try {
      const measurement = makeMeasured(session, tc.prices);
      const spec = {
        contextWindow: 1048576,
        workingWindow: 600000,
        thresholdTokens: 311000,
        messageBudgetTokens: 344000,
        retainTokens: 55000,
        policy: fixture.engine.config,
      };
      let budgetCalls = 0;
      const plan = await planAutoContinuationRegion(fixture.engine, {
        agent: fixture.agent,
        session,
        spec,
        trigger: 'pressure',
        pendingContinuation: null,
        currentMeasurement: measurement,
        continuationBudget: async () => {
          budgetCalls += 1;
          if (tc.forcePreflightFailOnce && budgetCalls === 1) {
            throw Object.assign(new Error('cached too big'), { code: 'CONTINUATION_TOO_LARGE' });
          }
          return 12000;
        },
        state: { reductionTarget: 248800 },
      }, null);
      assert.ok(plan, `${tc.name} must produce a plan`);
      assert.equal(plan.range.start, firstNonSys, `${tc.name} must allow merging old checkpoints (start not locked)`);
      assert.equal(plan.range.end < tailSeq, true, `${tc.name} must protect the 55K recent tail`);
      assert.equal(plan.rangeSeqs.includes(tailSeq), false, `${tc.name} must NOT swallow tail seq`);
      assert.equal(plan.selectionTier, 'continuation-tail-bounded', `${tc.name} must select Tier 2`);
      if (tc.expectedMiss && !tc.cancel) {
        assert.equal(plan.cacheOutcome?.reason, tc.expectedMiss, `${tc.name} miss reason mismatch`);
      }
    } finally {
      fixture.engine.dispose();
    }
  }
});

await test('C2: context-overflow still widens to Tier 3 full continuation when tail-bounded cannot fit', async (root) => {
  const { planAutoContinuationRegion } = await readPrivateExports('engine/auto-pressure.js', ['planAutoContinuationRegion']);
  const session = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('CP 1'),
    buildMessage('assistant', 'Post-cp work.'),
    buildMessage('assistant', 'Giant tail.'),
  ]);
  const fixture = createHarness(root, session, { window: 600000, config: { language: 'en' } });
  try {
    const measurement = makeMeasured(session, [2000, 100000, 100000, 120000]);
    const spec = {
      contextWindow: 600000,
      workingWindow: 600000,
      thresholdTokens: 311000,
      messageBudgetTokens: 344000,
      retainTokens: 55000,
      policy: fixture.engine.config,
    };
    const seenEnds = [];
    const plan = await planAutoContinuationRegion(fixture.engine, {
      agent: fixture.agent,
      session,
      spec,
      trigger: 'context-overflow',
      pendingContinuation: null,
      currentMeasurement: measurement,
      continuationBudget: async (candidate) => {
        seenEnds.push(candidate.end);
        if (candidate.end < session.surface.nodes.at(-1)) {
          throw Object.assign(new Error('tail-bounded still too large'), { code: 'CONTINUATION_TOO_LARGE' });
        }
        return 12000;
      },
      state: { reductionTarget: 248800 },
    }, null);
    assert.equal(plan.selectionTier, 'continuation-full');
    assert.equal(plan.range.end, session.surface.nodes.at(-1));
    assert.ok(seenEnds.length >= 2, 'must attempt tail-bounded before widening to Tier 3');
  } finally {
    fixture.engine.dispose();
  }
});

await test('C3: handleAutoBatchFailure runs tail-bounded continuation waves first and preserves tail seqs in resumableJob', async (root) => {
  const { handleAutoBatchFailure } = await readPrivateExports('engine/auto-pressure.js', ['handleAutoBatchFailure']);
  const session = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('CP 1'),
    buildMessage('assistant', 'Old work 1.'),
    buildMessage('assistant', 'Old work 2.'),
    buildMessage('assistant', 'Recent tail.'),
  ]);
  const nodes = [...session.surface.nodes];
  const fixture = createHarness(root, session, { window: 600000, config: { language: 'en' } });
  try {
    const prices = [2000, 100000, 90000, 90000, 55000];
    const measurement = makeMeasured(session, prices);
    fixture.engine.ctx.tokenMeter.measure = () => ({
      nodes: nodes.map((seq, i) => ({ seq, tokens: prices[i] })),
      totalTokens: 337000,
    });
    const recordedCalls = [];
    let recordedRemaining = null;
    fixture.engine._runContinuationWaves = async (opts) => {
      recordedCalls.push(opts);
      opts.onWaveCommitted?.({ compactionId: 'w1' });
      return { entered: true, results: [{ compactionId: 'w1', replacementSeq: 99, shadowedSeqs: opts.originalSeqs, shadowedTokenCount: 180000 }] };
    };
    const spec = {
      contextWindow: 600000,
      workingWindow: 600000,
      thresholdTokens: 311000,
      messageBudgetTokens: 344000,
      retainTokens: 55000,
      policy: { ...fixture.engine.config, continuationEnabled: true, archiveEnabled: true },
    };
    const state = {
      trigger: 'pressure',
      chunkResults: [],
      foldResults: [],
      lastMeasurement: measurement,
      reductionTarget: 248800,
      resumableJob: { jobId: 'j1', completedChunks: 0, waveCount: 0, remainingSeqs: [] },
    };
    await handleAutoBatchFailure(fixture.engine, {
      error: Object.assign(new Error('not smaller'), { code: 'SUMMARY_NOT_SMALLER' }),
      agent: fixture.agent,
      session,
      spec,
      trigger: 'pressure',
      runSignal: new AbortController().signal,
      cancelController: new AbortController(),
      capacityContext: {},
      continuationBudget: async () => 12000,
      effectiveFocus: '',
      additionalContext: '',
      softenCoverageForFocus: false,
      syncAutoResumable: (rem) => { recordedRemaining = rem; },
      hadPendingContinuationAtEntry: false,
      state,
    });
    assert.equal(recordedCalls.length, 1);
    assert.equal(recordedCalls[0].endSeq, nodes[3], 'must pass retainTokens endSeq boundary');
    assert.equal(recordedCalls[0].originalSeqs.includes(nodes[4]), false, 'must exclude tail seq');
    assert.equal(recordedRemaining.includes(nodes[4]), false, 'onWaveCommitted must not dump untouched tail into remainingSeqs');
  } finally {
    fixture.engine.dispose();
  }
});

await test('C4: shouldStayInContinuationMode exits cleanly after continuation checkpoint is merged away', () => {
  const session = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('Ordinary merged checkpoint without continuation flag.'),
    buildMessage('assistant', 'Fresh healthy work.'),
  ]);
  const measurement = makeMeasured(session, [2000, 10000, 20000]);
  const spec = { thresholdTokens: 160000, messageBudgetTokens: 192000, retainTokens: 25000 };
  assert.equal(hasContinuation(session), false);
  assert.equal(shouldStayInContinuationMode(session, { spec, measurement }), false);
});

await test('C5: handleAutoBatchFailure widens from tail-bounded to full continuation without breaker pollution', async (root) => {
  const { handleAutoBatchFailure } = await readPrivateExports('engine/auto-pressure.js', ['handleAutoBatchFailure']);
  for (const failureCode of ['CONTINUATION_NOT_SMALLER', 'CONTINUATION_TOO_LARGE']) {
    const subRoot = join(root, failureCode);
    const session = createSession([
      buildMessage('system', 'System rules.'),
      makeCheckpoint('CP 1'),
      buildMessage('assistant', 'Old work 1.'),
      buildMessage('assistant', 'Old work 2.'),
      buildMessage('assistant', 'Recent tail.'),
    ]);
    const nodes = [...session.surface.nodes];
    const fixture = createHarness(subRoot, session, { window: 600000, config: { language: 'en' } });
    try {
      const prices = [2000, 100000, 90000, 90000, 55000];
      const measurement = makeMeasured(session, prices);
      fixture.engine.ctx.tokenMeter.measure = () => ({
        nodes: nodes.map((seq, i) => ({ seq, tokens: prices[i] })),
        totalTokens: 337000,
      });
      const recordedCalls = [];
      let failureRecords = 0;
      fixture.engine._recordFailure = () => {
        failureRecords += 1;
      };
      fixture.engine._runContinuationWaves = async (opts) => {
        recordedCalls.push(opts);
        if (recordedCalls.length === 1) {
          const err = Object.assign(new Error(`bounded ${failureCode}`), {
            code: failureCode,
            _enteredContinuation: true,
          });
          throw err;
        }
        return {
          entered: true,
          results: [{ compactionId: 'full-w1', replacementSeq: 101, shadowedSeqs: nodes.slice(1), shadowedTokenCount: 335000 }],
        };
      };
      const spec = {
        contextWindow: 600000,
        workingWindow: 600000,
        thresholdTokens: 311000,
        messageBudgetTokens: 344000,
        retainTokens: 55000,
        policy: { ...fixture.engine.config, continuationEnabled: true, archiveEnabled: true },
      };
      const state = {
        trigger: 'pressure',
        chunkResults: [],
        foldResults: [],
        lastMeasurement: measurement,
        reductionTarget: 248800,
        resumableJob: null,
      };
      const out = await handleAutoBatchFailure(fixture.engine, {
        error: Object.assign(new Error('not smaller'), { code: 'SUMMARY_NOT_SMALLER' }),
        agent: fixture.agent,
        session,
        spec,
        trigger: 'pressure',
        runSignal: new AbortController().signal,
        cancelController: new AbortController(),
        capacityContext: {},
        continuationBudget: async () => 12000,
        effectiveFocus: '',
        additionalContext: '',
        softenCoverageForFocus: false,
        syncAutoResumable: () => {},
        hadPendingContinuationAtEntry: false,
        state,
      });
      assert.equal(recordedCalls.length, 2, `${failureCode} must widen to full runWaves`);
      assert.equal(recordedCalls[0].endSeq, nodes[3], `${failureCode} first attempt must be tail-bounded`);
      assert.equal(recordedCalls[0].recordSelectionFailure, false, 'bounded attempt must defer selection failure recording');
      assert.equal(recordedCalls[0].suppressNotSmallerFailureRecord, true, 'bounded attempt must suppress premature not-smaller failure recording');
      assert.equal(recordedCalls[1].endSeq, undefined, `${failureCode} widened attempt must omit endSeq`);
      assert.equal(failureRecords, 0, `${failureCode} widening must not pollute breaker`);
      assert.equal(out?.compactionId, 'full-w1');
    } finally {
      fixture.engine.dispose();
    }
  }
});

await test('C6: tryAutoContinuationRegion widens Tier 2 to continuation-full on CONTINUATION_NOT_SMALLER (context-overflow)', async (root) => {
  const { tryAutoContinuationRegion } = await readPrivateExports('engine/auto-pressure.js', ['tryAutoContinuationRegion']);
  const session = createSession([
    buildMessage('system', 'System rules.'),
    makeCheckpoint('CP 1'),
    buildMessage('assistant', 'Old work 1.'),
    buildMessage('assistant', 'Old work 2.'),
    buildMessage('assistant', 'Recent tail.'),
  ]);
  const nodes = [...session.surface.nodes];
  const fixture = createHarness(root, session, { window: 600000, config: { language: 'en' } });
  try {
    const prices = [2000, 10000, 90000, 90000, 55000];
    const measurement = makeMeasured(session, prices);
    const coreCalls = [];
    fixture.engine._compactRegionCore = async (start, end, _agent, _sig, opts) => {
      coreCalls.push({ start, end, tier: opts?.checkpointMeta?.cacheSelection?.mode });
      if (coreCalls.length === 1) {
        throw Object.assign(new Error('not smaller'), { code: 'CONTINUATION_NOT_SMALLER' });
      }
      return { compactionId: 'tier3-ok', replacementSeq: 120 };
    };
    const spec = {
      contextWindow: 600000,
      workingWindow: 600000,
      thresholdTokens: 311000,
      messageBudgetTokens: 344000,
      retainTokens: 55000,
      maxTokens: 8192,
      policy: {
        ...fixture.engine.config,
        cachePreservePrefix: true,
        cacheMaxCheckpoints: 1,
        continuationEnabled: true,
        archiveEnabled: true,
      },
    };
    const outcome = await tryAutoContinuationRegion(fixture.engine, {
      agent: fixture.agent,
      session,
      spec,
      trigger: 'context-overflow',
      pendingContinuation: null,
      currentMeasurement: measurement,
      continuationBudget: async () => 12000,
      capacityContext: {},
      effectiveFocus: '',
      additionalContext: '',
      softenCoverageForFocus: false,
      runSignal: new AbortController().signal,
      state: { trigger: 'context-overflow', reductionTarget: 248800, chunkResults: [], foldResults: [] },
    });
    assert.equal(outcome.handled, true);
    assert.equal(outcome.result?.compactionId, 'tier3-ok');
    assert.equal(coreCalls.length, 2);
    assert.deepEqual(coreCalls[0], { start: nodes[1], end: nodes[3], tier: 'continuation-tail-bounded' });
    assert.deepEqual(coreCalls[1], { start: nodes[1], end: nodes[4], tier: 'continuation-full' });
  } finally {
    fixture.engine.dispose();
  }
});

await test('R1 (P1-1): deep-clear soft failure deferral rejects STATE_UNAVAILABLE and wrapped RECOVERY_REQUIRED / surfaceMutated', async (root) => {
  const { handleAutoBatchFailure } = await readPrivateExports('engine/auto-pressure.js', ['handleAutoBatchFailure']);
  const cases = [
    { label: 'STATE_UNAVAILABLE', err: Object.assign(new Error('state down'), { code: 'STATE_UNAVAILABLE' }) },
    {
      label: 'wrapped RECOVERY_REQUIRED',
      err: Object.assign(new Error('all failed'), {
        code: 'SUMMARY_ALL_FAILED',
        failures: [{ code: 'RECOVERY_REQUIRED', cause: Object.assign(new Error('partial'), { surfaceMutated: true }) }],
      }),
    },
    { label: 'COMPACTION_STOPPED', err: Object.assign(new Error('stopped'), { code: 'COMPACTION_STOPPED' }) },
    { label: 'userCancelled', err: Object.assign(new Error('cancelled'), { code: 'SUMMARY_TIMEOUT', userCancelled: true }) },
  ];
  for (const { label, err } of cases) {
    const session = createSession([buildMessage('system', 'Sys.'), makeCheckpoint('CP1'), buildMessage('assistant', 'Tail.')]);
    const fixture = createHarness(join(root, label.replace(/[^a-z0-9]/gi, '_')), session, { window: 200000, config: { language: 'en' } });
    try {
      const belowThreshold = makeMeasured(session, [2000, 10000, 120000]);
      fixture.engine.ctx.tokenMeter.measure = () => ({
        nodes: belowThreshold.nodes.map((seq) => ({ seq, tokens: belowThreshold.pricedBySeq.get(seq) })),
        totalTokens: belowThreshold.totalTokens,
      });
      const spec = {
        contextWindow: 200000,
        workingWindow: 200000,
        thresholdTokens: 160000,
        messageBudgetTokens: 192000,
        retainTokens: 30000,
        policy: { ...fixture.engine.config, continuationEnabled: false, archiveEnabled: true },
      };
      const state = {
        trigger: 'pressure',
        deepClearActive: true,
        deepClearTargetTokens: 50000,
        reductionTarget: 136000,
        chunkResults: [{ compactionId: 'c1' }],
        foldResults: [],
        lastResult: { compactionId: 'c1' },
        lastMeasurement: belowThreshold,
        resumableJob: { jobId: 'j1', remainingSeqs: [2] },
      };
      await assert.rejects(
        () => handleAutoBatchFailure(fixture.engine, {
          error: err,
          agent: fixture.agent,
          session,
          spec,
          trigger: 'pressure',
          runSignal: new AbortController().signal,
          cancelController: new AbortController(),
          capacityContext: {},
          continuationBudget: async () => 10000,
          effectiveFocus: '',
          additionalContext: '',
          softenCoverageForFocus: false,
          syncAutoResumable: () => {},
          hadPendingContinuationAtEntry: false,
          state,
        }),
        (caught) => caught === err,
        `${label} must not be swallowed by deep-clear soft deferral`,
      );
    } finally {
      fixture.engine.dispose();
    }
  }
});

await test('R2 (P2-1): finishAutoBatch preserves resumableJob and skips deferral trace when batchCause is fatal', async (root) => {
  const { finishAutoBatch } = await readPrivateExports('engine/auto-pressure.js', ['finishAutoBatch']);
  const session = createSession([buildMessage('system', 'Sys.'), makeCheckpoint('CP1'), buildMessage('assistant', 'Tail.')]);
  const fixture = createHarness(root, session, { window: 200000, config: { language: 'en' } });
  try {
    const job = { jobId: 'keep-me', status: 'running', trigger: 'pressure', remainingSeqs: [2], initialTotalNodes: 1, completedNodes: 0, initialTotalTokens: 120000, completedTokens: 0, completedChunks: 1, waveCount: 1, batchCheckpointSeqs: [], allowForeignFallback: false, checkpointMeta: null, originalBackupId: null, consecutiveFailures: 0 };
    writeResumableCompaction(fixture.engine.sessionState, session.id, job);
    const spec = {
      contextWindow: 200000,
      workingWindow: 200000,
      thresholdTokens: 160000,
      messageBudgetTokens: 192000,
      retainTokens: 30000,
      policy: { ...fixture.engine.config, continuationEnabled: false, archiveEnabled: true },
    };
    for (const total of [145000, 110000]) {
      const measured = { nodes: [...session.surface.nodes], pricedBySeq: new Map([[0, 2000], [1, 10000], [2, total - 12000]]), totalTokens: total };
      const state = {
        trigger: 'pressure',
        deepClearActive: true,
        deepClearTargetTokens: 50000,
        reductionTarget: 136000,
        chunkResults: [{ compactionId: 'c1' }],
        lastResult: { compactionId: 'c1' },
        resumableJob: job,
      };
      const trace = [];
      const fatalAuth = Object.assign(new Error('401 unauthorized'), { status: 401 });
      const res = await withStageTraceContext(
        { enabled: true, onEvent: (e) => trace.push(e.stage) },
        () => finishAutoBatch(fixture.engine, session, spec, state, measured, fatalAuth),
      );
      assert.equal(res?.compactionId, 'c1');
      assert.equal(trace.includes('autoBatchSoftTargetDeferred'), false, `total=${total} must not emit soft deferral on fatal batchCause`);
      assert.equal(state.resumableJob?.jobId, 'keep-me');
      assert.equal(readResumableCompaction(fixture.engine.sessionState, session.id)?.jobId, 'keep-me');
    }
  } finally {
    fixture.engine.dispose();
  }
});

await test('R3 (P2-2): tryAutoContinuationRegion with real _compactRegionCore suppresses premature Tier 2 breaker failure', async (root) => {
  const { tryAutoContinuationRegion } = await readPrivateExports('engine/auto-pressure.js', ['tryAutoContinuationRegion']);
  for (const tier3Shrinks of [true, false]) {
    const subRoot = join(root, tier3Shrinks ? 'ok' : 'fail');
    const session = createSession([
      { type: 'turn/start', data: { turn: 1 } },
      buildMessage('system', 'System rules.'),
      makeCheckpoint('CP 1'),
      buildMessage('assistant', 'Old work ' + 'alpha '.repeat(250)),
      buildMessage('assistant', 'Old work ' + 'beta '.repeat(250)),
      buildMessage('assistant', 'Recent tail ' + 'gamma '.repeat(2500)),
    ]);
    const nodes = [...session.surface.nodes];
    let callIdx = 0;
    const fixture = createHarness(subRoot, session, {
      window: 600000,
      config: {
        language: 'en',
        failureThreshold: 1,
        summaryRetryCount: 0,
        auditEnabled: false,
        cachePreservePrefix: true,
        cacheMaxCheckpoints: 1,
        continuationEnabled: true,
        continuationMemoryBytes: 65536,
        archiveEnabled: true,
      },
      respond: () => {
        callIdx += 1;
        if (callIdx === 1 || !tier3Shrinks) {
          return '## Goal\nKeep rules.\n## State\n' + 'verbose note '.repeat(1550) + '\n## Next\nContinue.\n## Uncertain\nNone.';
        }
        return '## Goal\nKeep rules.\n## State\nShort merged summary.\n## Next\nContinue.\n## Uncertain\nNone.';
      },
    });
    try {
      const prices = [2000, 1000, 1000, 1000, 1500];
      const measurement = makeMeasured(session, prices);
      fixture.engine.ctx.tokenMeter.measure = (target) => ({
        nodes: target.surface.nodes.map((seq) => {
          const idx = nodes.indexOf(seq);
          return { seq, tokens: idx >= 0 ? prices[idx] : 500 };
        }),
        totalTokens: target.surface.nodes.reduce((sum, seq) => {
          const idx = nodes.indexOf(seq);
          return sum + (idx >= 0 ? prices[idx] : 500);
        }, 0),
      });
      const recorded = [];
      const origRecord = fixture.engine._recordFailure.bind(fixture.engine);
      fixture.engine._recordFailure = (ag, s, err) => {
        recorded.push(err?.code);
        return origRecord(ag, s, err);
      };
      const spec = {
        contextWindow: 600000,
        workingWindow: 600000,
        thresholdTokens: 6000,
        messageBudgetTokens: 12000,
        retainTokens: 1200,
        maxTokens: 8192,
        policy: fixture.engine.config,
      };
      const invoke = () => tryAutoContinuationRegion(fixture.engine, {
        agent: fixture.agent,
        session,
        spec,
        trigger: 'pressure',
        pendingContinuation: null,
        currentMeasurement: measurement,
        continuationBudget: async () => 12000,
        capacityContext: {},
        effectiveFocus: '',
        additionalContext: '',
        softenCoverageForFocus: false,
        runSignal: new AbortController().signal,
        state: { trigger: 'pressure', reductionTarget: 4800, chunkResults: [], foldResults: [] },
      });
      if (tier3Shrinks) {
        const out = await invoke();
        assert.equal(out.handled, true);
        assert.equal(recorded.length, 0, 'Tier 2 widening must record 0 breaker failures when Tier 3 succeeds');
        assert.equal(fixture.engine._stopped.has(fixture.engine._keyOf(session)), false);
      } else {
        await assert.rejects(invoke, (e) => e?.code === 'CONTINUATION_NOT_SMALLER');
        assert.equal(recorded.length, 1, 'Tier 2 + Tier 3 both failing must record only 1 failure, not double-count');
      }
    } finally {
      fixture.engine.dispose();
    }
  }
});

await test('R4 (P2-3): JIT selectRefreshRange honors resolveProtectedParallelBoundary identically to foreground', async (root) => {
  const position = { turn: 2, step: 2 };
  const pending = buildToolBatch(Array(4).fill('p'.repeat(20000)), 2);
  for (const ev of pending) Object.assign(ev.data, position);
  const session = createSession([
    buildMessage('system', 'System rules.'),
    { type: 'turn/start', data: { turn: 1 } },
    buildMessage('user', 'Start.'),
    makeCheckpoint('Small root CP.'),
    buildMessage('assistant', 'Heavy closed turn work.'),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', data: { turn: 2 } },
    buildMessage('user', 'Run parallel tools.'),
    { type: 'step/start', data: position },
    ...pending,
    { type: 'step/end', data: position },
  ]);
  const fixture = createHarness(root, session, {
    window: 200000,
    config: { language: 'en', sessionMemoryMode: 'jit' },
  });
  try {
    const nodes = [...session.surface.nodes];
    const toolSeqs = nodes.filter((seq) => session.eventAt(seq)?.type === 'tool/result');
    const prices = new Map(nodes.map((seq) => [seq, 1000]));
    prices.set(nodes[0], 1000); // system
    prices.set(nodes[1], 1000); // start user
    prices.set(nodes[2], 12000); // weak root checkpoint
    prices.set(nodes[3], 60000); // heavy closed turn
    for (const seq of toolSeqs) prices.set(seq, 19500); // 78K parallel unserved tools
    const totalTokens = nodes.reduce((sum, seq) => sum + (prices.get(seq) ?? 0), 0);
    const measurement = { nodes, pricedBySeq: prices, totalTokens };
    const spec = {
      contextWindow: 200000,
      workingWindow: 200000,
      thresholdTokens: 158808,
      messageBudgetTokens: 191808,
      retainTokens: 30000,
      maxTokens: 8192,
      policy: fixture.engine.config,
    };
    const out = fixture.engine.sessionMemory.selectRefreshRange({
      targetSession: session,
      effectiveAgent: fixture.agent,
      effectivePolicy: fixture.engine.config,
      capacityMeasurement: measurement,
      mode: 'jit',
      minTokens: 16384,
      resolvedSpec: spec,
    });
    const firstPendingIdx = nodes.indexOf(toolSeqs[0]);
    assert.ok(out.candidateRange, 'weak root checkpoint with heavy closed turn must schedule JIT range');
    const jitEndIdx = nodes.indexOf(out.candidateRange.end);
    assert.ok(jitEndIdx < firstPendingIdx, `JIT endIdx ${jitEndIdx} must stay strictly before pending parallel tool idx ${firstPendingIdx}`);
  } finally {
    fixture.engine.dispose();
  }
});

await test('R5 (P2-4): handleAutoBatchFailure skips single-checkpoint tail-bounded wave and falls back on empty results', async (root) => {
  const { handleAutoBatchFailure } = await readPrivateExports('engine/auto-pressure.js', ['handleAutoBatchFailure']);
  // Part 1: single-checkpoint span before tail skips tail-bounded wave.
  {
    const session = createSession([
      buildMessage('system', 'Sys.'),
      makeCheckpoint('CP 1'),
      buildMessage('assistant', 'Giant tail.'),
    ]);
    const nodes = [...session.surface.nodes];
    const fixture = createHarness(join(root, 'single-cp'), session, { window: 200000, config: { language: 'en' } });
    try {
      const measurement = makeMeasured(session, [2000, 20000, 150000]);
      fixture.engine.ctx.tokenMeter.measure = () => ({
        nodes: nodes.map((seq) => ({ seq, tokens: measurement.pricedBySeq.get(seq) })),
        totalTokens: 172000,
      });
      const calls = [];
      fixture.engine._runContinuationWaves = async (opts) => {
        calls.push(opts);
        return { entered: true, results: [{ compactionId: 'full-1' }] };
      };
      const spec = {
        contextWindow: 200000, workingWindow: 200000, thresholdTokens: 160000, messageBudgetTokens: 192000, retainTokens: 55000,
        policy: { ...fixture.engine.config, continuationEnabled: true, archiveEnabled: true },
      };
      await handleAutoBatchFailure(fixture.engine, {
        error: Object.assign(new Error('not smaller'), { code: 'SUMMARY_NOT_SMALLER' }),
        agent: fixture.agent, session, spec, trigger: 'pressure',
        runSignal: new AbortController().signal, cancelController: new AbortController(),
        capacityContext: {}, continuationBudget: async () => 12000,
        effectiveFocus: '', additionalContext: '', softenCoverageForFocus: false,
        syncAutoResumable: () => {}, hadPendingContinuationAtEntry: false,
        state: { trigger: 'pressure', chunkResults: [], foldResults: [], lastMeasurement: measurement, reductionTarget: 136000, resumableJob: null },
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].endSeq, undefined, 'single checkpoint span must skip tail-bounded self-recompaction');
    } finally {
      fixture.engine.dispose();
    }
  }
  // Part 2: bounded runWaves returning { entered: false, results: [] } still falls back to full runWaves.
  {
    const session = createSession([
      buildMessage('system', 'Sys.'),
      makeCheckpoint('CP 1'),
      buildMessage('assistant', 'Old work.'),
      buildMessage('assistant', 'Recent tail.'),
    ]);
    const nodes = [...session.surface.nodes];
    const fixture = createHarness(join(root, 'empty-bounded'), session, { window: 600000, config: { language: 'en' } });
    try {
      const measurement = makeMeasured(session, [2000, 100000, 180000, 55000]);
      fixture.engine.ctx.tokenMeter.measure = () => ({
        nodes: nodes.map((seq) => ({ seq, tokens: measurement.pricedBySeq.get(seq) })),
        totalTokens: 337000,
      });
      const calls = [];
      fixture.engine._runContinuationWaves = async (opts) => {
        calls.push(opts);
        if (calls.length === 1) return { entered: false, results: [] };
        return { entered: true, results: [{ compactionId: 'full-2' }] };
      };
      const spec = {
        contextWindow: 600000, workingWindow: 600000, thresholdTokens: 311000, messageBudgetTokens: 344000, retainTokens: 55000,
        policy: { ...fixture.engine.config, continuationEnabled: true, archiveEnabled: true },
      };
      const res = await handleAutoBatchFailure(fixture.engine, {
        error: Object.assign(new Error('not smaller'), { code: 'SUMMARY_NOT_SMALLER' }),
        agent: fixture.agent, session, spec, trigger: 'pressure',
        runSignal: new AbortController().signal, cancelController: new AbortController(),
        capacityContext: {}, continuationBudget: async () => 12000,
        effectiveFocus: '', additionalContext: '', softenCoverageForFocus: false,
        syncAutoResumable: () => {}, hadPendingContinuationAtEntry: false,
        state: { trigger: 'pressure', chunkResults: [], foldResults: [], lastMeasurement: measurement, reductionTarget: 248800, resumableJob: null },
      });
      assert.equal(calls.length, 2, 'empty bounded results must fall back to full runWaves');
      assert.equal(calls[0].endSeq, nodes[2]);
      assert.equal(calls[1].endSeq, undefined);
      assert.equal(res?.compactionId, 'full-2');
    } finally {
      fixture.engine.dispose();
    }
  }
});

await test('R6 (P2-5): softCapacityTarget below threshold absorbs bounded budget-arith-exhausted cleanly', async (root) => {
  const { handleAutoBatchFailure } = await readPrivateExports('engine/auto-pressure.js', ['handleAutoBatchFailure']);
  const session = createSession([
    buildMessage('system', 'Sys.'),
    makeCheckpoint('CP 1'),
    buildMessage('assistant', 'Old work.'),
    buildMessage('assistant', 'Tail.'),
  ]);
  const nodes = [...session.surface.nodes];
  const fixture = createHarness(root, session, { window: 200000, config: { language: 'en' } });
  try {
    const measurement = makeMeasured(session, [2000, 10000, 88000, 50000]);
    fixture.engine.ctx.tokenMeter.measure = () => ({
      nodes: nodes.map((seq) => ({ seq, tokens: measurement.pricedBySeq.get(seq) })),
      totalTokens: 150000,
    });
    let failureRecords = 0;
    fixture.engine._recordFailure = () => { failureRecords += 1; };
    fixture.engine._runContinuationWaves = async () => {
      throw Object.assign(new Error('arith exhausted'), {
        code: 'CONTINUATION_TOO_LARGE',
        throwSite: 'budget-arith-exhausted',
      });
    };
    const spec = {
      contextWindow: 200000, workingWindow: 200000, thresholdTokens: 160000, messageBudgetTokens: 192000, retainTokens: 50000,
      policy: { ...fixture.engine.config, continuationEnabled: true, archiveEnabled: true },
    };
    const res = await handleAutoBatchFailure(fixture.engine, {
      error: Object.assign(new Error('reduction unmet'), {
        code: 'COMPACTION_CAPACITY_BLOCKED',
        softCapacityTarget: true,
        capacityReason: 'reduction-target-not-met',
        softFallbackResult: { compactionId: 'committed-r1' },
      }),
      agent: fixture.agent, session, spec, trigger: 'pressure',
      runSignal: new AbortController().signal, cancelController: new AbortController(),
      capacityContext: {}, continuationBudget: async () => 1000,
      effectiveFocus: '', additionalContext: '', softenCoverageForFocus: false,
      syncAutoResumable: () => {}, hadPendingContinuationAtEntry: false,
      state: {
        trigger: 'pressure', deepClearActive: false, chunkResults: [{ compactionId: 'committed-r1' }], foldResults: [],
        lastResult: { compactionId: 'committed-r1' }, lastMeasurement: measurement, reductionTarget: 136000, resumableJob: null,
      },
    });
    assert.equal(res?.compactionId, 'committed-r1');
    assert.equal(failureRecords, 0);
  } finally {
    fixture.engine.dispose();
  }
});

const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, results }, null, 2));
if (failed) process.exitCode = 1;
