import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../lib/config.js';
import { readPendingContinuation } from '../lib/continuation-pending.js';
import { planBoundedContinuationMemory, planContinuationMemory, selectContinuationWave } from '../lib/continuation.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { measureEffectiveRangeTokens, resolveEffectiveCapacityMeasurement } from '../lib/engine/routing-budget.js';
import { approxTokens, estimateHostHeuristicMessage } from '../lib/meter.js';
import { estimateStage1Sweep, resolveParallelProtectionWallTokens, resolveStage1HardWallTokens } from '../lib/microcompact.js';

const results = [];
const signal = new AbortController().signal;
const NOTES =
  '## Goal\nContinue the active task.\n' +
  '## State\nVerified context archived in this session.\n' +
  '## Next\nComplete remaining steps.\n' +
  '## Uncertain\nCheck archived details if exact wording is needed.';

function createSession({ route = { provider: 'deepseek', model: 'deepseek-flash' }, maxTokens = 16_384 } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const listeners = new Map();
  const session = {
    id: randomUUID(),
    surface,
    get seq() { return events.length; },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    deriveEventMessage(ev) {
      if (!ev) return undefined;
      if (ev.type === 'assistant/message') return ev.data?.message ?? ev.data;
      if (ev.type === 'tool/result') {
        const msg = ev.data?.message ?? ev.data;
        return {
          role: 'tool',
          toolCallId: msg?.toolCallId ?? ev.data?.callId,
          content: msg?.content ?? ev.data?.content ?? [],
          source: msg?.source ?? ev.data?.source ?? { kind: 'tool' },
        };
      }
      if (ev.type?.endsWith('/message')) return ev.data?.message ?? ev.data;
      return undefined;
    },
    requestHeader: () => ({ config: { ...route, maxTokens } }),
    toolHistory: () => [],
    append(type, data, options = {}) {
      const seq = events.length;
      const op = options.surfaceOp;
      const event = { seq, type, data, ...(op ? { surfaceOp: op } : {}), time: Date.now() };
      events.push(event);
      if (op && typeof op === 'object' && op.op === 'replace') {
        const start = surface.nodes.indexOf(op.startSeq);
        const end = surface.nodes.indexOf(op.endSeq);
        assert.ok(start >= 0 && end >= start, `invalid replace range ${op.startSeq}..${op.endSeq}`);
        surface.nodes.splice(start, end - start + 1, seq);
        surface.replaceGeneration += 1;
      } else if (op === 'append') {
        surface.nodes.push(seq);
      }
      surface.contentGeneration += 1;
      const handler = listeners.get('session/event');
      if (handler) handler(session, event);
      return event;
    },
  };
  return { session, events, surface, listeners };
}

function createHarness(root, {
  route = { provider: 'openai', model: 'gpt-6.2-sol' },
  config = {},
  spec = {},
  respond = () => NOTES,
  estimate = (msg) => (typeof msg?.cost === 'number' ? msg.cost : estimateHostHeuristicMessage(msg)),
} = {}) {
  const { session, events, surface, listeners } = createSession({ route });
  const calls = [];
  const meter = {
    estimateMessage: estimate,
    measure() {
      const nodes = surface.nodes.map((seq) => {
        const msg = session.deriveEventMessage(events[seq]);
        const tokens = meter.estimateMessage(msg);
        return { seq, tokens, heuristicTokens: tokens };
      });
      const surfaceTokens = nodes.reduce((sum, node) => sum + node.tokens, 0);
      return { nodes, surfaceTokens, totalTokens: surfaceTokens, baseline: { kind: 'estimated' } };
    },
  };
  const ctx = {
    on(name, fn) { listeners.set(name, fn); },
    provide() {},
    get() {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    sessions: { async flush() {} },
    tokenMeter: meter,
    llm: {
      async resolveModelInfo() { return { contextWindow: 200_000, maxTokens: 16_384 }; },
      async *stream(options) {
        calls.push(options);
        const text = await respond(options, calls.length);
        yield { type: 'text-delta', text };
        yield { type: 'finish', kind: 'stop' };
      },
    },
  };
  const resolvedConfig = resolveConfig({
    archiveDir: join(root, 'archive'),
    auto: true,
    windowFallback: 200_000,
    summaryRetryCount: 2,
    summaryRetryDelayMs: 0,
    ...config,
  }).config;
  const engine = new WeaveCompactionEngine(ctx, resolvedConfig);
  engine.historyToolsAvailable = true;
  const agent = { session, options: { ...route }, runMaintenance: (fn) => fn(signal) };
  engine._agentBySession.set(session, agent);
  const fullSpec = {
    contextWindow: 200_000,
    messageBudgetTokens: 183_616,
    thresholdTokens: 18_000,
    retainTokens: 5_141,
    policy: { ...engine.config },
    ...spec,
  };
  engine._resolveSpec = async () => fullSpec;
  return { engine, session, events, surface, listeners, agent, meter, calls, spec: fullSpec };
}

async function test(name, fn) {
  const root = await mkdtemp(join(process.env.WEAVE_TEST_ROOT ?? tmpdir(), 'weave-tight-'));
  try {
    await fn(root);
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

await test('suite1-low-bpe-drift-sudden-spike-triggers-and-compacts-undiscounted', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 18_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: false, observationMaskingEnabled: false, microcompactEnabled: false },
    respond: () =>
      '## 1. Active Constraints and Parameters\nKeep strict budget.\n## 2. Verified State and Artifacts\nSummarized.\n## 3. Decisions, Open Issues and Next\nContinue.\n## 4. Verbatim User Anchors\n(filled by engine)',
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'Sys.' }], cost: 200 }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Seed history.' }], source: { kind: 'user' }, cost: 10_000 }, { surfaceOp: 'append' });
  h.engine._lastThreshold.set(h.session, h.spec.thresholdTokens);
  for (let i = 0; i < 16; i += 1) {
    h.session.append('assistant/message', {
      message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Ok.' }], cost: 200 },
      usage: { inputTokens: Math.round(h.meter.measure().surfaceTokens * 0.65) },
    }, { surfaceOp: 'append' });
  }
  assert.ok(h.engine._bpeDriftState.get(h.session).factor < 0.72);
  // Sudden spike: hardTotal=24,000 (>= 1.15 * 18,000 = 20,700) while discounted effectiveTotal < 18,000.
  const spikeCost = 24_000 - h.meter.measure().surfaceTokens;
  assert.ok(spikeCost > 0);
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Spike.' }], source: { kind: 'user' }, cost: spikeCost }, { surfaceOp: 'append' });
  const preCap = resolveEffectiveCapacityMeasurement(h.engine, h.session, h.meter.measure(), h.agent);
  assert.equal(preCap.hardBudgetTotalTokens, 24_000);
  assert.ok(preCap.effectiveTotalTokens < h.spec.thresholdTokens, `expected discounted total < 18000, got ${preCap.effectiveTotalTokens}`);

  const result = await h.engine.compactIfNeeded(h.agent, 'pressure', signal);
  assert.ok(result, 'pressure compaction must fire once hardTotal >= 1.15 * thresholdTokens');
  assert.ok(h.calls.length >= 1);
  const postRaw = h.meter.measure();
  assert.ok(postRaw.totalTokens < h.spec.thresholdTokens, `expected undiscounted post total < 18000, got ${postRaw.totalTokens}`);
});

await test('suite1-low-bpe-drift-below-threshold-wall-still-suppresses-redundant-trigger', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 130_000, retainTokens: 10_000, messageBudgetTokens: 160_000 },
    config: { continuationEnabled: false },
  });
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Base.' }], source: { kind: 'user' }, cost: 120_000 }, { surfaceOp: 'append' });
  for (let i = 0; i < 16; i += 1) {
    h.session.append('assistant/message', {
      message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Ok.' }], cost: 1_000 },
      usage: { inputTokens: Math.round(h.meter.measure().surfaceTokens * 0.65) },
    }, { surfaceOp: 'append' });
  }
  const extra = 148_100 - h.meter.measure().surfaceTokens;
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'More.' }], source: { kind: 'user' }, cost: extra }, { surfaceOp: 'append' });
  const result = await h.engine.compactIfNeeded(h.agent, 'pressure', signal);
  assert.equal(result, null, '148,100 < ceil(130,000 * 1.15) = 149,500 should stay suppressed under low bpeDriftFactor');
  assert.equal(h.calls.length, 0);
});

await test('suite2-b09-long-multiline-prompt-continuation-succeeds-and-archives-original', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false },
    estimate: (msg) => approxTokens((Array.isArray(msg?.content) ? msg.content : []).map((b) => b?.text ?? '').join('\n')),
  });
  const longPrompt = Array.from(
    { length: 700 },
    (_, i) => `API endpoint /v1/items/${i} accepts filter_${i} and returns JSON schema status field count_${i}.`,
  ).join('\n');
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: longPrompt }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  h.session.append('assistant/message', {
    message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Working on task.\n'.repeat(300) }] },
  }, { surfaceOp: 'append' });
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep response concise.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  assert.ok(h.meter.measure().totalTokens >= 16_000);

  // Force continuation mode directly on the same B09-like 4-message shape.
  const nodes = [...h.surface.nodes];
  const res = await h.engine._compactRegionCore(nodes[1], nodes.at(-1), h.agent, signal, {
    manual: false,
    trigger: 'pressure',
    policy: h.engine.config,
    budgetSpec: h.spec,
    continuation: true,
    continuationBudgetTokens: 7_500,
  });
  assert.ok(res?.compactionId);
  assert.ok(h.calls.length >= 1, 'continuation must send summary request instead of failing preflight with 0 calls');
  const cpText = h.surface.nodes.map((seq) => h.session.deriveEventMessage(h.events[seq])).filter((m) => m?.source?.kind === 'compact-checkpoint').map((m) => m.content[0].text).join('\n');
  assert.ok(cpText.includes('## Preserved source requirements'));
  assert.ok(!cpText.includes('API endpoint /v1/items/399'), 'oversized multi-line prompt must not be dumped verbatim into Preserved source requirements');
  assert.ok(cpText.includes('Keep response concise.'), 'recent concise user directive must stay verbatim');
  const archived = await h.engine.archive.readSpan(h.session.id, res.compactionId);
  assert.ok(JSON.stringify(archived).includes('/v1/items/399'), 'full original prompt must remain in lossless archive');
});

await test('suite2-b12-many-short-user-messages-continuation-stays-bounded', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 8_000, retainTokens: 1_836, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false },
    estimate: (msg) => approxTokens((Array.isArray(msg?.content) ? msg.content : []).map((b) => b?.text ?? '').join('\n')),
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  for (let i = 0; i < 120; i += 1) {
    h.session.append('user/message', {
      role: 'user',
      content: [{ type: 'text', text: `Rule ${i}: limit retries to ${i + 1} and retain marker_${i}.` }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' });
  }
  const nodes = [...h.surface.nodes];
  const res = await h.engine._compactRegionCore(nodes[1], nodes.at(-1), h.agent, signal, {
    manual: false,
    trigger: 'pressure',
    policy: h.engine.config,
    budgetSpec: h.spec,
    continuation: true,
    continuationBudgetTokens: 3_800,
  });
  assert.ok(res?.compactionId);
  assert.ok(h.calls.length >= 1);
  const cpText = h.surface.nodes
    .map((seq) => h.session.deriveEventMessage(h.events[seq]))
    .filter((m) => m?.source?.kind === 'compact-checkpoint')
    .map((m) => m.content[0].text)
    .join('\n');
  assert.ok(cpText.includes('Rule 119:'), 'latest concise user rule must be retained');
  const reqCount = (cpText.match(/\[Source seq=/g) || []).length;
  assert.ok(reqCount <= 4, `expected bounded preserved source entries <= 4, got ${reqCount}`);
});

await test('suite2-b05-tier2-continuation-too-large-widens-to-tier3-without-double-record', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false },
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 200 }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  const cpOld = h.session.append('user/message', {
    role: 'user',
    content: [{ type: 'text', text: NOTES }],
    source: {
      kind: 'compact-checkpoint',
      compactionId: 'cp-0',
      preserved: [],
      memorySources: [],
      continuation: { version: 1, messageBudgetTokens: 183_616 },
    },
    cost: 2_000,
  }, { surfaceOp: 'append' });
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Task details.' }], source: { kind: 'user' }, cost: 10_000 }, { surfaceOp: 'append' });
  h.session.append('assistant/message', {
    message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Tail.' }], cost: 5_000 },
  }, { surfaceOp: 'append' });

  const tierAttempts = [];
  const recordedFailures = [];
  const origRecordFailure = h.engine._recordFailure.bind(h.engine);
  h.engine._recordFailure = (agent, session, error) => {
    recordedFailures.push(error?.code);
    return origRecordFailure(agent, session, error);
  };
  h.engine._compactRegionCore = async (start, end, _agent, _sig, opts) => {
    tierAttempts.push({
      mode: opts.checkpointMeta?.cacheSelection?.mode,
      start,
      end,
      suppress: Boolean(opts.suppressNotSmallerFailureRecord),
      deferWiden: Boolean(opts.deferWidenableSizeFailureRecord),
    });
    if (tierAttempts.length === 1) {
      assert.equal(opts.checkpointMeta?.cacheSelection?.mode, 'continuation-tail-bounded');
      assert.equal(opts.deferWidenableSizeFailureRecord, true);
      throw Object.assign(new Error('Working notes exceed budget'), {
        code: 'CONTINUATION_TOO_LARGE',
        _deferredFailureRecord: true,
      });
    }
    assert.equal(opts.checkpointMeta?.cacheSelection?.mode, 'continuation-full');
    return { compactionId: 'cp-full', replacementSeq: cpOld.seq, shadowedTokenCount: 14_000 };
  };

  const result = await h.engine.compactIfNeeded(h.agent, 'pressure', signal);
  assert.equal(result?.compactionId, 'cp-full');
  assert.equal(tierAttempts.length, 2);
  assert.equal(recordedFailures.length, 0, 'widened Tier 2 size failure must not record failure before Tier 3 resolves');
});

await test('suite2-safety-explicit-byte-cap-and-unbudgeted-directives-stay-strict', async (root) => {
  const defaults = resolveConfig({}).config;
  const hugeReq = [{ seq: 1, text: 'Do not delete records.\n'.repeat(10_000) }];
  assert.throws(
    () => planContinuationMemory(hugeReq, defaults),
    (err) => err?.code === 'CONTINUATION_REQUIREMENTS_TOO_LARGE',
  );
  // Explicit tiny continuationMaxBytes rejects with 0 LLM calls.
  const hByte = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, continuationMaxBytes: 4096 },
  });
  hByte.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
  hByte.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep rule ' + ('A'.repeat(1499) + '\n').repeat(4) }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  hByte.session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Body '.repeat(400) }] } }, { surfaceOp: 'append' });
  const byteNodes = [...hByte.surface.nodes];
  await assert.rejects(
    hByte.engine._compactRegionCore(byteNodes[1], byteNodes.at(-1), hByte.agent, signal, {
      manual: true,
      policy: hByte.engine.config,
      continuation: true,
      continuationBudgetTokens: 16_000,
    }),
    (err) => err?.code === 'CONTINUATION_REQUIREMENTS_TOO_LARGE',
  );
  assert.equal(hByte.calls.length, 0);

  // Unbudgeted continuation (checkpointBudgetTokens undefined) preserves concise directives even with preserveRecentUserTokens=1.
  const hUnbud = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, preserveRecentMessages: 1, preserveRecentUserTokens: 1 },
  });
  hUnbud.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
  hUnbud.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'connection timeout must be 5000ms.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  hUnbud.session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Log trace '.repeat(600) }] } }, { surfaceOp: 'append' });
  const unbudNodes = [...hUnbud.surface.nodes];
  const unbudRes = await hUnbud.engine._compactRegionCore(unbudNodes[1], unbudNodes.at(-1), hUnbud.agent, signal, {
    manual: true,
    policy: hUnbud.engine.config,
    continuation: true,
  });
  assert.ok(unbudRes?.compactionId);
  const unbudCp = hUnbud.surface.nodes
    .map((seq) => hUnbud.session.deriveEventMessage(hUnbud.events[seq]))
    .filter((m) => m?.source?.kind === 'compact-checkpoint')
    .map((m) => m.content[0].text)
    .join('\n');
  assert.match(unbudCp, /5000ms/);

  // selectContinuationWave succeeds on a B09-style oversized multi-line prompt under tight checkpointBudgetTokens
  // using recognized capacity fields (shrinkTokenLimit / shrinkLimit / targets).
  const hWave = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, summaryInputMaxBytes: 50_000, maxSummaryChunks: 4 },
  });
  hWave.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
  const b09Prompt = Array.from({ length: 420 }, (_, i) => `Requirement line ${i}: preserve api_endpoint_${i} with exact validation.`).join('\n');
  const uPrompt = hWave.session.append('user/message', { role: 'user', content: [{ type: 'text', text: b09Prompt }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const aLog = hWave.session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Working log '.repeat(1200) }] } }, { surfaceOp: 'append' });
  const uDir = hWave.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Do not deploy.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const wave = selectContinuationWave(hWave.session, {
    policy: hWave.engine.config,
    budgetSpec: hWave.spec,
    checkpointBudgetTokens: 4_500,
    capacity: {
      singleTarget: true,
      shrinkTokenLimit: 12_000,
      shrinkLimit: 50_000,
      targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 16_384, scale: 1, maxInputBytes: 50_000, inputRatio: 0.85 }],
    },
  });
  assert.deepEqual(wave?.seqs, [uPrompt.seq, aLog.seq, uDir.seq], `expected full B09 wave, got ${JSON.stringify(wave)}`);
  assert.ok(wave.pages >= 1 && wave.pages <= 4, `expected 1..4 pages, got ${wave.pages}`);

  // Genuinely tiny checkpointBudgetTokens still rejects with 0 LLM calls.
  const h = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true },
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Rule.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  h.session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Body '.repeat(400) }] } }, { surfaceOp: 'append' });
  const nodes = [...h.surface.nodes];
  await assert.rejects(
    h.engine._compactRegionCore(nodes[1], nodes.at(-1), h.agent, signal, {
      manual: true,
      policy: h.engine.config,
      continuation: true,
      continuationBudgetTokens: 500,
    }),
    (err) => err?.code === 'CONTINUATION_TOO_LARGE' && err?.throwSite === 'continuation-preflight-budget',
  );
  assert.equal(h.calls.length, 0);
});

await test('suite3-parallel-wall-clamps-low-ratio-windows-and-preserves-hard-wall', () => {
  // Physical hard wall remains at 0.92 * messageBudgetTokens.
  assert.equal(
    resolveStage1HardWallTokens({ messageBudgetTokens: 183_616, thresholdTokens: 18_000 }),
    Math.floor(183_616 * 0.92),
  );
  assert.equal(
    resolveStage1HardWallTokens({ messageBudgetTokens: 53_952, thresholdTokens: 28_000 }),
    Math.floor(53_952 * 0.92),
  );
  // Parallel protection wall clamps low thresholdRatio windows below strict overflow,
  // preserves #81/fake-host 1.20x cases, and collapses to budgetWall for >= 0.76 ratio.
  assert.equal(
    resolveParallelProtectionWallTokens({ messageBudgetTokens: 183_616, thresholdTokens: 18_000 }),
    21_960,
  );
  assert.ok(21_960 < 22_500);
  assert.equal(
    resolveParallelProtectionWallTokens({ messageBudgetTokens: 55_808, thresholdTokens: 41_856 }),
    Math.ceil(41_856 * 1.22),
  );
  assert.ok(Math.ceil(41_856 * 1.22) > 50_174);
  assert.equal(
    resolveParallelProtectionWallTokens({ messageBudgetTokens: 100_000, thresholdTokens: 50_000 }),
    61_000,
  );
  assert.ok(61_000 > 60_000);
  assert.equal(
    resolveParallelProtectionWallTokens({ messageBudgetTokens: 250_000, thresholdTokens: 200_000 }),
    Math.floor(250_000 * 0.92),
  );
  assert.equal(
    resolveParallelProtectionWallTokens({ messageBudgetTokens: 600_000, thresholdTokens: 480_000 }),
    Math.floor(600_000 * 0.92),
  );
});

await test('suite3-b07-tight-window-parallel-batch-masks-above-wall-and-protects-below-wall', async (root) => {
  const buildParallel = (toolChars) => {
    const h = createHarness(root, {
      spec: { thresholdTokens: 18_000, retainTokens: 5_141, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: false, observationMaskingEnabled: true, microcompactEnabled: false },
      estimate: (msg) => approxTokens((Array.isArray(msg?.content) ? msg.content : []).map((b) => b?.text ?? b?.arguments ?? '').join('\n')),
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Inspect files.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    h.session.append('assistant/message', {
      message: {
        role: 'assistant',
        source: { kind: 'model', ...h.agent.options },
        content: [
          { type: 'tool-call', id: 'tc-1', name: 'read_file', arguments: '{"path":"a.ts"}' },
          { type: 'tool-call', id: 'tc-2', name: 'read_file', arguments: '{"path":"b.ts"}' },
        ],
      },
    }, { surfaceOp: 'append' });
    const huge = 'line of source code for parallel batch testing 0123456789\n'.repeat(Math.ceil(toolChars / 58));
    h.session.append('tool/result', {
      turn: 1,
      message: { role: 'tool', toolCallId: 'tc-1', content: [{ type: 'text', text: huge }], source: { kind: 'tool', callId: 'tc-1', toolName: 'read_file' } },
    }, { surfaceOp: 'append' });
    h.session.append('tool/result', {
      turn: 1,
      message: { role: 'tool', toolCallId: 'tc-2', content: [{ type: 'text', text: huge }], source: { kind: 'tool', callId: 'tc-2', toolName: 'read_file' } },
    }, { surfaceOp: 'append' });
    // Trailing non-assistant context > retainTokens (5,141) keeps the parallel batch unserved while making it eligible once atWall is hit.
    h.session.append('user/message', {
      role: 'user',
      content: [{ type: 'text', text: 'z'.repeat(22_000) }],
      source: { kind: 'runtime-context' },
    }, { surfaceOp: 'append' });
    return h;
  };

  // Below parallelWallTokens (21,960): unserved parallel batch stays protected via deferForParallel.
  const low = buildParallel(27_000);
  const lowMeasure = low.meter.measure();
  assert.ok(lowMeasure.totalTokens >= 18_000 && lowMeasure.totalTokens < 21_960, `expected 18000 <= ${lowMeasure.totalTokens} < 21960`);
  const lowSweep = estimateStage1Sweep({ session: low.session, measurement: lowMeasure, retainTokens: 5_141, policy: low.spec.policy, spec: low.spec, mode: 'pressure' });
  assert.equal(lowSweep.hardWallTokens, Math.floor(183_616 * 0.92));
  assert.equal(lowSweep.parallelWallTokens, 21_960);
  assert.equal(lowSweep.deferForParallel, true, 'below parallelWallTokens parallel batch must defer');
  const lowRes = await low.engine.compactIfNeeded(low.agent, 'pressure', signal);
  assert.equal(lowRes, null, 'unserved parallel batch below parallelWallTokens must remain protected');

  // Above parallelWallTokens (21,960, e.g. ~31K): Stage 1 must mask oversized results below threshold.
  const high = buildParallel(52_000);
  const highMeasure = high.meter.measure();
  assert.ok(highMeasure.totalTokens > 25_000, `expected > 25000, got ${highMeasure.totalTokens}`);
  const highSweep = estimateStage1Sweep({ session: high.session, measurement: highMeasure, retainTokens: 5_141, policy: high.spec.policy, spec: high.spec, mode: 'pressure' });
  assert.equal(highSweep.deferForParallel, false, 'above parallelWallTokens parallel batch must not defer');
  const highRes = await high.engine.compactIfNeeded(high.agent, 'pressure', signal);
  assert.ok(highRes, 'unserved parallel batch above parallelWallTokens must trigger masking instead of returning null');
  assert.equal(highRes.deferred, undefined, `expected real masking, got deferred: ${JSON.stringify(highRes)}`);
  assert.equal(high.calls.length, 0, 'Stage 1 masking should clear oversized tool outputs without LLM calls');
  assert.ok(high.meter.measure().totalTokens < 18_000, `expected post-mask < 18000, got ${high.meter.measure().totalTokens}`);
});

await test('astra-p1-1-undiscounted-continuation-budget-rejects-discounted-tier2', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 18_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false },
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'Sys.' }], cost: 200 }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  h.session.append('user/message', {
    role: 'user',
    content: [{ type: 'text', text: NOTES }],
    source: {
      kind: 'compact-checkpoint',
      compactionId: 'cp-prior',
      preserved: [],
      memorySources: [],
      continuation: { version: 1, messageBudgetTokens: 183_616 },
    },
    cost: 1_500,
  }, { surfaceOp: 'append' });
  h.session.append('assistant/message', {
    message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'History detail. '.repeat(200) }], cost: 10_000 },
  }, { surfaceOp: 'append' });
  for (let i = 0; i < 16; i += 1) {
    h.session.append('assistant/message', {
      message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Ok.' }], cost: 200 },
      usage: { inputTokens: Math.round(h.meter.measure().surfaceTokens * 0.65) },
    }, { surfaceOp: 'append' });
  }
  assert.ok(h.engine._bpeDriftState.get(h.session)?.factor < 0.72, `expected downward BPE drift factor < 0.72, got ${h.engine._bpeDriftState.get(h.session)?.factor}`);
  const tailCost = 22_400;
  h.session.append('assistant/message', {
    message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Large tail detail. '.repeat(200) }], cost: tailCost },
  }, { surfaceOp: 'append' });
  h.engine._lastThreshold.set(h.session, h.spec.thresholdTokens);
  const rawNow = h.meter.measure();
  assert.ok(rawNow.totalTokens >= 26_000);
  // Confirm measureEffectiveRangeTokens honors allowDownwardBpeDrift: false.
  const disc = measureEffectiveRangeTokens(h.engine, h.session, rawNow, h.agent, { seqs: [h.surface.nodes.at(-1)] });
  const undisc = measureEffectiveRangeTokens(h.engine, h.session, rawNow, h.agent, { seqs: [h.surface.nodes.at(-1)] }, { allowDownwardBpeDrift: false });
  assert.ok(disc.tokens < undisc.tokens, `expected discounted ${disc.tokens} < undiscounted ${undisc.tokens}`);

  const res = await h.engine.compactIfNeeded(h.agent, 'pressure', signal);
  assert.ok(res?.compactionId, `expected committed compaction, got ${JSON.stringify(res)} (calls=${h.calls.length})`);
  const postRaw = h.meter.measure();
  assert.ok(postRaw.totalTokens < 22_500, `expected undiscounted post-commit < 22500 (full continuation), got ${postRaw.totalTokens}`);
});

await test('astra-p2-4-min-growth-does-not-suppress-threshold-wall-spike', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 18_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: false, observationMaskingEnabled: false, microcompactEnabled: false, minGrowthTokens: 1_000 },
    respond: () =>
      '## 1. Active Constraints and Parameters\nKeep strict budget.\n## 2. Verified State and Artifacts\nSummarized.\n## 3. Decisions, Open Issues and Next\nContinue.\n## 4. Verbatim User Anchors\n(filled by engine)',
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'Sys.' }], cost: 200 }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Seed.' }], source: { kind: 'user' }, cost: 10_000 }, { surfaceOp: 'append' });
  h.engine._lastThreshold.set(h.session, h.spec.thresholdTokens);
  h.engine._lastTotal.set(h.session, 16_500);
  for (let i = 0; i < 16; i += 1) {
    h.session.append('assistant/message', {
      message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Ok.' }], cost: 200 },
      usage: { inputTokens: Math.round(h.meter.measure().surfaceTokens * 0.65) },
    }, { surfaceOp: 'append' });
  }
  const spikeCost = 24_000 - h.meter.measure().surfaceTokens;
  h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Spike.' }], source: { kind: 'user' }, cost: spikeCost }, { surfaceOp: 'append' });
  const pre = resolveEffectiveCapacityMeasurement(h.engine, h.session, h.meter.measure(), h.agent);
  assert.equal(pre.hardBudgetTotalTokens, 24_000);
  assert.ok(pre.effectiveTotalTokens - 16_500 < 1_000, 'discounted growth must fall below minGrowthTokens');

  const res = await h.engine.compactIfNeeded(h.agent, 'pressure', signal);
  assert.ok(res, 'thresholdWall spike must bypass minGrowthTokens under low BPE drift');
  assert.ok(h.meter.measure().totalTokens < h.spec.thresholdTokens);
});

await test('astra-p1-2-tier2-cleanup-verifies-identity-and-propagates-storage-errors', async (root) => {
  // Case A: Concurrent replacement receipt must NOT be deleted and Tier 3 must NOT proceed.
  const hRace = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false },
  });
  hRace.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 200 }, { surfaceOp: 'append' });
  hRace.session.append('turn/start', { turn: 1 });
  hRace.session.append('user/message', {
    role: 'user',
    content: [{ type: 'text', text: NOTES }],
    source: { kind: 'compact-checkpoint', compactionId: 'cp-0', preserved: [], memorySources: [], continuation: { version: 1, messageBudgetTokens: 183_616 } },
    cost: 2_000,
  }, { surfaceOp: 'append' });
  hRace.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Task.' }], source: { kind: 'user' }, cost: 10_000 }, { surfaceOp: 'append' });
  hRace.session.append('assistant/message', {
    message: { role: 'assistant', source: { kind: 'model', ...hRace.agent.options }, content: [{ type: 'text', text: 'Tail.' }], cost: 5_000 },
  }, { surfaceOp: 'append' });
  let tierCalls = 0;
  let recorded = 0;
  const origRecord = hRace.engine._recordFailure.bind(hRace.engine);
  hRace.engine._recordFailure = (agent, session, error) => { recorded++; return origRecord(agent, session, error); };
  const replacementPending = {
    version: 1,
    id: 'concurrent-receipt-id',
    seqs: [hRace.surface.nodes[1], hRace.surface.nodes[2]],
    sourceSha256: 'a'.repeat(64),
  };
  hRace.engine._compactRegionCore = async () => {
    tierCalls++;
    hRace.engine.sessionState.update(hRace.session.id, (st) => ({ ...st, continuationPending: replacementPending }));
    throw Object.assign(new Error('Working notes exceed budget'), {
      code: 'CONTINUATION_TOO_LARGE',
      _deferredFailureRecord: true,
      _continuationPendingId: 'original-failed-id',
      _continuationPendingSourceSha256: 'b'.repeat(64),
    });
  };
  await assert.rejects(
    hRace.engine.compactIfNeeded(hRace.agent, 'pressure', signal),
    (err) => err?.code === 'CONTINUATION_PENDING_CHANGED',
  );
  assert.equal(tierCalls, 1, 'must abort widening when pending receipt identity changed');
  assert.equal(recorded, 1, 'must record terminal failure exactly once');
  assert.equal(hRace.engine.sessionState.read(hRace.session.id).continuationPending?.id, 'concurrent-receipt-id');

  // Case B: Storage exception during cleanup must abort Tier 3 instead of being swallowed.
  const hErr = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false },
  });
  hErr.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 200 }, { surfaceOp: 'append' });
  hErr.session.append('turn/start', { turn: 1 });
  hErr.session.append('user/message', {
    role: 'user',
    content: [{ type: 'text', text: NOTES }],
    source: { kind: 'compact-checkpoint', compactionId: 'cp-0', preserved: [], memorySources: [], continuation: { version: 1, messageBudgetTokens: 183_616 } },
    cost: 2_000,
  }, { surfaceOp: 'append' });
  hErr.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Task.' }], source: { kind: 'user' }, cost: 10_000 }, { surfaceOp: 'append' });
  hErr.session.append('assistant/message', {
    message: { role: 'assistant', source: { kind: 'model', ...hErr.agent.options }, content: [{ type: 'text', text: 'Tail.' }], cost: 5_000 },
  }, { surfaceOp: 'append' });
  let errTierCalls = 0;
  let errRecorded = 0;
  const origErrRecord = hErr.engine._recordFailure.bind(hErr.engine);
  hErr.engine._recordFailure = (agent, session, error) => { errRecorded++; return origErrRecord(agent, session, error); };
  hErr.engine._compactRegionCore = async () => {
    errTierCalls++;
    hErr.engine.sessionState.update = () => {
      throw Object.assign(new Error('disk offline'), { code: 'STATE_UNAVAILABLE' });
    };
    throw Object.assign(new Error('Working notes exceed budget'), {
      code: 'CONTINUATION_TOO_LARGE',
      _deferredFailureRecord: true,
    });
  };
  await assert.rejects(
    hErr.engine.compactIfNeeded(hErr.agent, 'pressure', signal),
    (err) => err?.code === 'STATE_UNAVAILABLE',
  );
  assert.equal(errTierCalls, 1, 'must not proceed to Tier 3 after cleanup storage error');
  assert.equal(errRecorded, 1);
});

await test('astra-p2-1-production-run-continuation-waves-passes-budget-and-commits-b09', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, summaryInputMaxBytes: 50_000, maxSummaryChunks: 4 },
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  const b09Prompt = Array.from({ length: 420 }, (_, i) => `Requirement line ${i}: preserve api_endpoint_${i} with exact validation.`).join('\n');
  const uPrompt = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: b09Prompt }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const aLog = h.session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Working log '.repeat(1200) }] } }, { surfaceOp: 'append' });
  const uDir = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Do not deploy.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const waveRes = await h.engine._runContinuationWaves({
    session: h.session,
    agent: h.agent,
    policy: h.engine.config,
    maxTokens: h.engine.config.maxTokens,
    signal,
    capacityContext: {
      current: {
        singleTarget: true,
        shrinkTokenLimit: 12_000,
        shrinkLimit: 50_000,
        targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 16_384, scale: 1, maxInputBytes: 50_000, inputRatio: 0.85 }],
      },
    },
    manual: false,
    trigger: 'pressure',
    continuationBudgetFor: async () => 4_500,
  });
  assert.equal(waveRes.entered, true);
  assert.ok(waveRes.results.length >= 1);
  assert.deepEqual(waveRes.results[0].shadowedSeqs, [uPrompt.seq, aLog.seq, uDir.seq]);
});

await test('astra-p2-2-continuous-allowance-and-optional-report-priority', () => {
  const policy = resolveConfig({ continuationEnabled: true }).config;
  const b09 = Array.from({ length: 420 }, (_, i) => `Requirement line ${i}: preserve api_endpoint_${i}.`).join('\n');
  const residents = [
    { seq: 1, text: b09 },
    { seq: 2, text: 'Do not deploy.' },
  ];
  for (const budgetTokens of [2_554, 2_555, 2_558, 2_559]) {
    const out = planBoundedContinuationMemory(residents, policy, { budgetTokens });
    assert.ok(
      out.preserved.some((m) => m.text.includes('Do not deploy.')),
      `budget=${budgetTokens} must continuously retain concise latest directive`,
    );
  }
  const workReport = {
    seq: 10,
    sha256: 'a'.repeat(64),
    text: Array.from({ length: 60 }, (_, i) => `Completed verification item ${i} for module_${i}: checked invariant and recorded logs.`).join('\n'),
  };
  const withReport = planBoundedContinuationMemory(residents, policy, {
    budgetTokens: 1_517,
    workReport,
  });
  assert.ok(
    withReport.preserved.some((m) => m.text.includes('Do not deploy.')),
    'must omit optional workReport before dropping fitting concise directive',
  );
  assert.equal(withReport.plan.workReportOmitted, true);
});

await test('astra-p2-3-rendered-overhead-bounds-many-tiny-short-rules', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 8_000, retainTokens: 1_836, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false },
    estimate: (msg) => approxTokens((Array.isArray(msg?.content) ? msg.content : []).map((b) => b?.text ?? '').join('\n')),
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'Sys.' }] }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  for (let i = 0; i < 140; i += 1) {
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: `No #${i}` }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  }
  h.session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Long log '.repeat(1500) }] } }, { surfaceOp: 'append' });
  const nodes = [...h.surface.nodes];
  const res = await h.engine._compactRegionCore(nodes[1], nodes.at(-1), h.agent, signal, {
    manual: false,
    trigger: 'pressure',
    policy: h.engine.config,
    budgetSpec: h.spec,
    continuation: true,
    continuationBudgetTokens: 1_700,
  });
  assert.ok(res?.compactionId);
  assert.ok(h.calls.length >= 1);
  const cpText = h.surface.nodes
    .map((seq) => h.session.deriveEventMessage(h.events[seq]))
    .filter((m) => m?.source?.kind === 'compact-checkpoint')
    .map((m) => m.content[0].text)
    .join('\n');
  assert.ok(cpText.includes('No #139'), 'latest concise rule must survive bounding');
});

await test('astra-p3-1-retry-loop-rethrows-non-recoverable-estimator-error', () => {
  const policy = resolveConfig({ continuationEnabled: true }).config;
  const residents = [
    { seq: 1, text: Array.from({ length: 400 }, (_, i) => `Rule ${i}: preserve api_endpoint_${i}.`).join('\n') },
    { seq: 2, text: 'Do not deploy.' },
  ];
  for (const [errName, errCode] of [['Error', 'STATE_UNAVAILABLE'], ['AbortError', 'ABORTED']]) {
    let calls = 0;
    const estimateTokens = () => {
      calls += 1;
      if (calls === 4) {
        throw Object.assign(new Error(`injected ${errCode}`), { name: errName, code: errCode });
      }
      return calls === 1 ? 10_000 : 120;
    };
    assert.throws(
      () => planBoundedContinuationMemory(residents, policy, { budgetTokens: 3_000, estimateTokens }),
      (err) => err?.code === errCode,
      `must rethrow ${errCode} verbatim instead of masking with CONTINUATION_TOO_LARGE`,
    );
  }
});

await test('round2-p1-1-fallback-waves-preserve-concurrent-and-mutated-receipts', async (root) => {
  async function runScenario(mode) {
    const subRoot = join(root, mode);
    let contAttempt = 0;
    let sawWidenedCall = false;
    const h = createHarness(subRoot, {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false, summaryRetryCount: 0 },
      respond: (options) => {
        const serialized = JSON.stringify(options?.messages ?? []);
        if (!serialized.includes('BEGIN ARCHIVED TRANSCRIPT DATA')) {
          throw Object.assign(new Error('group too large'), { code: 'SUMMARY_GROUP_TOO_LARGE' });
        }
        contAttempt += 1;
        if (serialized.includes('Tail work.')) sawWidenedCall = true;
        if (contAttempt === 1) {
          if (mode === 'replace') {
            const cur = h.engine.sessionState.read(h.session.id)?.continuationPending;
            assert.ok(cur?.id, 'bounded wave must freeze continuationPending before model call');
            h.engine.sessionState.update(h.session.id, (st) => ({
              ...st,
              continuationPending: { ...cur, id: 'new-owner' },
            }));
          } else if (mode === 'mutate') {
            const cur = h.engine.sessionState.read(h.session.id)?.continuationPending;
            assert.ok(cur?.seqs?.includes(aMid.seq), `expected frozen seqs to include aMid (${aMid.seq}), got ${JSON.stringify(cur?.seqs)}`);
            const target = h.events[aMid.seq];
            target.data = {
              ...target.data,
              message: {
                ...target.data.message,
                content: [{ type: 'text', text: 'Mutated source after freeze.' }],
              },
            };
          }
          return '## Goal\n' + 'oversized '.repeat(4000) + '\n## State\nx\n## Next\ny\n## Uncertain\nz';
        }
        return NOTES;
      },
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 100 }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Requirement: keep invariants.\n'.repeat(40) }], source: { kind: 'user' }, cost: 7_000 }, { surfaceOp: 'append' });
    const aMid = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Middle work details.\n'.repeat(40) }], cost: 6_000 } }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Tail work.\n'.repeat(20) }], cost: 5_000 } }, { surfaceOp: 'append' });
    return { h, getAttempts: () => contAttempt, getSawWidenedCall: () => sawWidenedCall };
  }

  // Normal bounded failure widens to full continuation and clears the receipt.
  {
    const { h, getAttempts, getSawWidenedCall } = await runScenario('normal');
    const res = await h.engine.compactIfNeeded(h.agent, 'pressure', signal);
    assert.ok(res?.compactionId);
    assert.ok(getAttempts() >= 2);
    assert.equal(getSawWidenedCall(), true, 'normal bounded failure must widen to full continuation');
    assert.equal(h.engine.sessionState.read(h.session.id)?.continuationPending ?? null, null);
  }

  // Concurrent replacement receipt covering the same seqs MUST abort widening and survive.
  {
    const { h, getSawWidenedCall } = await runScenario('replace');
    await assert.rejects(
      h.engine.compactIfNeeded(h.agent, 'pressure', signal),
      (err) => err?.code === 'CONTINUATION_PENDING_CHANGED',
    );
    assert.equal(getSawWidenedCall(), false, 'must stop before widening when receipt identity changed');
    assert.equal(readPendingContinuation(h.engine.sessionState, h.session)?.id, 'new-owner');
  }

  // Source content mutated after freeze MUST abort widening and keep original receipt intact.
  {
    const { h, getSawWidenedCall } = await runScenario('mutate');
    await assert.rejects(
      h.engine.compactIfNeeded(h.agent, 'pressure', signal),
      (err) => err?.code === 'CONTINUATION_PENDING_SOURCE_CHANGED',
    );
    assert.equal(getSawWidenedCall(), false, 'must stop before widening when source hash changed');
    assert.ok(h.engine.sessionState.read(h.session.id)?.continuationPending?.id, 'original receipt must remain');
  }

  // Verify span-commit attaches exact frozen partial-wave seqs to thrown errors.
  {
    const h = createHarness(join(root, 'partial-seqs'), {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false },
      respond: () => '## Goal\n' + 'oversized '.repeat(4000) + '\n## State\nx\n## Next\ny\n## Uncertain\nz',
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 100 }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    const u1 = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Part 1.' }], source: { kind: 'user' }, cost: 5_000 }, { surfaceOp: 'append' });
    const a2 = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Part 2.' }], cost: 5_000 } }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Part 3.' }], cost: 7_000 } }, { surfaceOp: 'append' });
    await assert.rejects(
      h.engine._compactRegionCore(u1.seq, a2.seq, h.agent, signal, {
        manual: false,
        trigger: 'pressure',
        policy: h.engine.config,
        budgetSpec: h.spec,
        continuation: true,
        continuationBudgetTokens: 5_000,
      }),
      (err) => {
        assert.deepEqual(err?._continuationPendingSeqs, [u1.seq, a2.seq]);
        assert.equal(typeof err?._continuationPendingId, 'string');
        assert.equal(typeof err?._continuationPendingSourceSha256, 'string');
        return true;
      },
    );
  }
});

await test('round2-p2-1-partial-wave-candidate-specific-budget-matches-execution', async (root) => {
  for (const byteCap of [18_000, 20_000, 22_000, 24_000, 25_000]) {
    const h = createHarness(join(root, `cap-${byteCap}`), {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, summaryInputMaxBytes: byteCap, maxSummaryChunks: 4 },
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 0 }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    const u1 = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Prefix rule line '.repeat(450) }], source: { kind: 'user' }, cost: 904 }, { surfaceOp: 'append' });
    const u2 = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Prefix detail line '.repeat(450) }], source: { kind: 'user' }, cost: 905 }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Huge tail '.repeat(6_000) }], cost: 15_000 } }, { surfaceOp: 'append' });
    const capacity = {
      singleTarget: true,
      shrinkTokenLimit: Math.ceil(byteCap / 3),
      shrinkLimit: byteCap,
      targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 16_384, scale: 1, maxInputBytes: byteCap, inputRatio: 0.85 }],
    };
    const wave = selectContinuationWave(h.session, {
      policy: h.engine.config,
      budgetSpec: h.spec,
      capacity,
      maxPages: 4,
      checkpointBudgetTokens: 8_000,
      estimateCheckpointTokens: (blocks) => h.engine._estimateCheckpointTokens(blocks),
      resolveCheckpointBudgetTokens: (candidateSeqs, isFullSpan) => {
        if (isFullSpan) return 8_000;
        const sum = candidateSeqs.reduce((acc, seq) => acc + (h.session.deriveEventMessage(h.events[seq])?.cost ?? 0), 0);
        return Math.min(8_000, Math.max(1, sum));
      },
    });
    assert.ok(wave, `byteCap=${byteCap}: expected selectable prefix`);
    assert.deepEqual(wave.seqs, [u1.seq, u2.seq], `byteCap=${byteCap}: selector must pick [1,2] using candidate budget 1809`);

    const direct = await h.engine._compactRegionCore(u1.seq, u2.seq, h.agent, signal, {
      manual: false,
      trigger: 'pressure',
      policy: h.engine.config,
      budgetSpec: h.spec,
      continuation: true,
      continuationBudgetTokens: 1_809,
      capacityContext: { current: capacity },
    });
    assert.ok(direct?.compactionId, `byteCap=${byteCap}: direct execution of [1,2] at 1809 must succeed`);
    assert.ok(h.meter.measure().totalTokens < 16_000, `byteCap=${byteCap}: post total must drop below 16000`);
  }

  // Also verify real _runContinuationWaves selects & commits [1,2] at the tightest cap (18,000 bytes).
  {
    const h = createHarness(join(root, 'waves-18000'), {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, summaryInputMaxBytes: 18_000, maxSummaryChunks: 4 },
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 0 }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    const u1 = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Prefix rule line '.repeat(450) }], source: { kind: 'user' }, cost: 904 }, { surfaceOp: 'append' });
    const u2 = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Prefix detail line '.repeat(450) }], source: { kind: 'user' }, cost: 905 }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Huge tail '.repeat(6_000) }], cost: 15_000 } }, { surfaceOp: 'append' });
    const capacity = {
      singleTarget: true,
      shrinkTokenLimit: Math.ceil(18_000 / 3),
      shrinkLimit: 18_000,
      targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 16_384, scale: 1, maxInputBytes: 18_000, inputRatio: 0.85 }],
    };
    const waveRes = await h.engine._runContinuationWaves({
      session: h.session,
      agent: h.agent,
      policy: h.engine.config,
      maxTokens: h.engine.config.maxTokens,
      signal,
      capacityContext: { current: capacity },
      manual: false,
      trigger: 'pressure',
      stopBelowTokens: 16_000,
      continuationBudgetFor: async () => 8_000,
    });
    assert.equal(waveRes.entered, true);
    assert.deepEqual(waveRes.results[0].shadowedSeqs, [u1.seq, u2.seq]);
    assert.ok(h.meter.measure().totalTokens < 16_000);
  }
});

await test('round2-p2-2-fits-capacity-upper-bound-preserves-full-b09-wave', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, summaryInputMaxBytes: 45_000, maxSummaryChunks: 4 },
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  const b09Prompt = Array.from({ length: 313 }, (_, i) => `Requirement line ${i}: preserve api_endpoint_${i} with exact validation.`).join('\n');
  const uPrompt = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: b09Prompt }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const aLog = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Working log '.repeat(1200) }] } }, { surfaceOp: 'append' });
  const uDir = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Do not deploy.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const capacity = {
    singleTarget: true,
    shrinkTokenLimit: null,
    shrinkLimit: null,
    targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 32_000, scale: 1, maxInputBytes: 45_000, inputRatio: 0.85, cjkTokensPerChar: 0.75 }],
  };
  const selected = selectContinuationWave(h.session, {
    policy: h.engine.config,
    budgetSpec: h.spec,
    capacity,
    maxPages: 4,
    checkpointBudgetTokens: 8_000,
    estimateCheckpointTokens: (blocks) => h.engine._estimateCheckpointTokens(blocks),
  });
  assert.ok(selected);
  assert.deepEqual(selected.seqs, [uPrompt.seq, aLog.seq, uDir.seq], 'optimistic upper bound must not prune full valid span');
  assert.ok(selected.pages <= 4);

  const waveRes = await h.engine._runContinuationWaves({
    session: h.session,
    agent: h.agent,
    policy: h.engine.config,
    maxTokens: h.engine.config.maxTokens,
    signal,
    capacityContext: { current: capacity },
    manual: false,
    trigger: 'pressure',
    continuationBudgetFor: async () => 8_000,
  });
  assert.equal(waveRes.entered, true);
  assert.deepEqual(waveRes.results[0].shadowedSeqs, [uPrompt.seq, aLog.seq, uDir.seq]);
});

await test('round2-p2-3-multi-directive-priority-over-production-work-report', () => {
  const policy = resolveConfig({ continuationEnabled: true }).config;
  const b09 = Array.from({ length: 420 }, (_, i) => `Requirement line ${i}: preserve api_endpoint_${i}.`).join('\n');
  const residents = [
    { seq: 1, text: b09 },
    { seq: 2, text: 'Use v2.' },
    { seq: 3, text: 'Do not deploy without approval.' },
  ];
  const reportText = 'Checks passed.\n' + 'Verified invariant details in module output.\n'.repeat(48);
  assert.ok(Buffer.byteLength(reportText, 'utf8') <= 3072, 'report fixture must stay within production MAX_REPORT_BYTES');
  const workReport = { seq: 10, sha256: 'b'.repeat(64), text: reportText };
  let sawOmittedKeepingBoth = false;
  let sawRetainedKeepingBoth = false;
  for (let budgetTokens = 1_490; budgetTokens <= 1_625; budgetTokens += 1) {
    const out = planBoundedContinuationMemory(residents, policy, { budgetTokens, workReport });
    assert.ok(
      out.preserved.some((m) => m.text === 'Do not deploy without approval.'),
      `budget=${budgetTokens} must retain newest concise directive instead of displacing it with optional workReport`,
    );
    if (out.preserved.some((m) => m.text === 'Use v2.')) {
      if (out.plan.workReportOmitted === true) sawOmittedKeepingBoth = true;
      else sawRetainedKeepingBoth = true;
    }
  }
  assert.equal(sawOmittedKeepingBoth, true, 'must omit optional report when needed to keep both concise directives');
  assert.equal(sawRetainedKeepingBoth, true, 'must keep optional report once budget fits both directives and report');
  // Exercise the exact Astra multi-directive gap using a 2,200-byte report with an extra English prefix
  // and verify the newest directive is preserved whenever withReport drops it.
  const exactReport = { seq: 10, sha256: 'c'.repeat(64), text: 'Checks passed. ' + 'detail '.repeat(315) };
  assert.ok(Buffer.byteLength(exactReport.text, 'utf8') <= 3072);
  let sawOmittedAtExactGap = false;
  for (let budgetTokens = 1_515; budgetTokens <= 1_620; budgetTokens += 1) {
    const out = planBoundedContinuationMemory(residents, policy, { budgetTokens, workReport: exactReport });
    assert.ok(
      out.preserved.some((m) => m.text === 'Do not deploy without approval.'),
      `exactReport budget=${budgetTokens} must never drop newest concise directive`,
    );
    if (out.plan.workReportOmitted === true) sawOmittedAtExactGap = true;
  }
  assert.equal(sawOmittedAtExactGap, true, 'exactReport sweep must cover the report-omission transition');
});

await test('round2-p3-1-select-continuation-wave-propagates-non-budget-estimator-errors', async (root) => {
  for (const [errName, errCode] of [['AbortError', 'ABORTED'], ['Error', 'STATE_UNAVAILABLE'], ['Error', 'SNAPSHOT_VERSION_MISMATCH']]) {
    const h = createHarness(join(root, errCode), {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, summaryInputMaxBytes: 50_000, maxSummaryChunks: 4 },
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Initial context.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Working log '.repeat(200) }] } }, { surfaceOp: 'append' });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Require approval.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    const injected = Object.assign(new Error(`injected ${errCode}`), { name: errName, code: errCode });
    const capacity = {
      singleTarget: true,
      shrinkTokenLimit: 12_000,
      shrinkLimit: 50_000,
      targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 16_384, scale: 1, maxInputBytes: 50_000, inputRatio: 0.85 }],
    };
    assert.throws(
      () => selectContinuationWave(h.session, {
        policy: h.engine.config,
        budgetSpec: h.spec,
        capacity,
        maxPages: 4,
        checkpointBudgetTokens: 8_000,
        estimateCheckpointTokens: (blocks) => {
          const text = (Array.isArray(blocks) ? blocks : []).map((b) => b?.text ?? '').join('\n');
          if (text.includes('Require approval.')) throw injected;
          return approxTokens(text);
        },
      }),
      (err) => err === injected,
      `selectContinuationWave must propagate ${errCode} verbatim instead of shrinking prefix`,
    );
  }
});

await test('round3-p1-1-below-threshold-auth-failure-preserves-replacement-receipt', async (root) => {
  async function runAuthRolloverScenario(mode) {
    let modelCall = 0;
    const h = createHarness(join(root, mode), {
      spec: { contextWindow: 200_000, messageBudgetTokens: 200_000, thresholdTokens: 160_000, retainTokens: 140_000 },
      config: {
        continuationEnabled: true,
        observationMaskingEnabled: false,
        microcompactEnabled: false,
        summaryConcurrency: 1,
        summaryInputMaxBytes: 120_000,
        minimumReductionRatio: 0.5,
        continuationMaxExtraCalls: 0,
        summaryRetryCount: 0,
      },
      respond: (options) => {
        modelCall += 1;
        const serialized = JSON.stringify(options?.messages ?? []);
        if (modelCall === 1 && !serialized.includes('BEGIN ARCHIVED TRANSCRIPT DATA')) {
          return (
            '## 1. Active Constraints and Parameters\nPreserve strict integer cents.\n' +
            '## 2. Verified State and Artifacts\nChunk 0 summarized.\n' +
            '## 3. Decisions, Open Issues and Next\nContinue.\n' +
            '## 4. Verbatim User Anchors\n(filled by engine)'
          );
        }
        if (mode === 'replace-during-request') {
          const cur = h.engine.sessionState.read(h.session.id)?.continuationPending;
          assert.ok(cur?.id, 'continuation page 0 must have frozen a receipt');
          h.engine.sessionState.update(h.session.id, (st) => ({
            ...st,
            continuationPending: { ...cur, id: 'new-owner' },
          }));
        } else if (mode === 'replace-with-accepted-page') {
          const cur = h.engine.sessionState.read(h.session.id)?.continuationPending;
          assert.ok(cur?.id, 'continuation page 0 must have frozen a receipt');
          h.engine.sessionState.update(h.session.id, (st) => ({
            ...st,
            continuationPending: { ...cur, id: 'new-owner' },
          }));
          h.engine._readPendingContinuationAcceptedPages = (_s, pending) => (pending?.id === 'new-owner' ? 1 : 0);
        }
        throw Object.assign(new Error('HTTP 401 Unauthorized on continuation page 0'), { status: 401, code: 'UNAUTHORIZED' });
      },
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'Stable system prompt.' }], cost: 50 }, { surfaceOp: 'append' });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Initial requirement: Preserve strict integer cents.' }], source: { kind: 'user' }, cost: 50 }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Chunk 0 payload: ' + 'b'.repeat(80_000) }], cost: 20_000 } }, { surfaceOp: 'append' });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Large retained tail: ' + 'c'.repeat(584_000) }], source: { kind: 'user' }, cost: 146_000 }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    return h;
  }

  const isAuth401 = (err) =>
    err?.code === 'UNAUTHORIZED' ||
    err?.status === 401 ||
    (Array.isArray(err?.failures) && err.failures.some((f) => f?.code === 'UNAUTHORIZED' || f?.status === 401)) ||
    /UNAUTHORIZED|HTTP 401/.test(String(err?.message ?? ''));

  // Original owner with 0 accepted pages is cleared cleanly.
  {
    const h = await runAuthRolloverScenario('original-owner');
    await assert.rejects(
      h.engine.compactIfNeeded(h.agent, 'pressure', signal),
      isAuth401,
    );
    assert.equal(h.surface.replaceGeneration, 1);
    assert.equal(h.meter.measure().totalTokens < 160_000, true);
    assert.equal(readPendingContinuation(h.engine.sessionState, h.session), null);
  }

  // Replacement owner (0 or 1 accepted page) MUST survive while original 401 propagates.
  for (const mode of ['replace-during-request', 'replace-with-accepted-page']) {
    const h = await runAuthRolloverScenario(mode);
    await assert.rejects(
      h.engine.compactIfNeeded(h.agent, 'pressure', signal),
      isAuth401,
    );
    assert.equal(readPendingContinuation(h.engine.sessionState, h.session)?.id, 'new-owner', `${mode} must preserve new-owner`);
  }
});

await test('round3-p2-1-exact-cleanup-rejects-reordered-and-gapped-live-surface', async (root) => {
  async function runSurfaceScenario(mode) {
    let contAttempt = 0;
    let sawWidenedCall = false;
    const h = createHarness(join(root, mode), {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, observationMaskingEnabled: false, microcompactEnabled: false, summaryRetryCount: 0 },
      respond: (options) => {
        const serialized = JSON.stringify(options?.messages ?? []);
        if (!serialized.includes('BEGIN ARCHIVED TRANSCRIPT DATA')) {
          throw Object.assign(new Error('group too large'), { code: 'SUMMARY_GROUP_TOO_LARGE' });
        }
        contAttempt += 1;
        if (serialized.includes('Tail work.')) sawWidenedCall = true;
        if (contAttempt === 1) {
          const cur = h.engine.sessionState.read(h.session.id)?.continuationPending;
          assert.deepEqual(cur?.seqs, [uPrompt.seq, aMid.seq]);
          if (mode === 'reorder') {
            h.surface.nodes.splice(0, h.surface.nodes.length, sys.seq, aMid.seq, uPrompt.seq, aTail.seq);
          } else if (mode === 'gap') {
            const extra = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Gap msg.' }], cost: 50 } });
            h.surface.nodes.splice(0, h.surface.nodes.length, sys.seq, uPrompt.seq, extra.seq, aMid.seq, aTail.seq);
          } else if (mode === 'append') {
            const extra = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Appended suffix.' }], cost: 50 } }, { surfaceOp: 'append' });
            assert.equal(h.surface.nodes.at(-1), extra.seq);
          }
          return '## Goal\n' + 'oversized '.repeat(4000) + '\n## State\nx\n## Next\ny\n## Uncertain\nz';
        }
        return NOTES;
      },
    });
    const sys = h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 100 }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    const uPrompt = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Requirement: keep invariants.\n'.repeat(40) }], source: { kind: 'user' }, cost: 7_000 }, { surfaceOp: 'append' });
    const aMid = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Middle work details.\n'.repeat(40) }], cost: 6_000 } }, { surfaceOp: 'append' });
    const aTail = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Tail work.\n'.repeat(20) }], cost: 5_000 } }, { surfaceOp: 'append' });
    return { h, getSawWidenedCall: () => sawWidenedCall };
  }

  for (const mode of ['reorder', 'gap']) {
    const { h, getSawWidenedCall } = await runSurfaceScenario(mode);
    await assert.rejects(
      h.engine.compactIfNeeded(h.agent, 'pressure', signal),
      (err) => err?.code === 'CONTINUATION_PENDING_SOURCE_CHANGED',
      `${mode} live surface must reject cleanup`,
    );
    assert.equal(getSawWidenedCall(), false, `${mode} must not widen`);
    assert.ok(h.engine.sessionState.read(h.session.id)?.continuationPending?.id, `${mode} must preserve receipt`);
  }

  // Ordinary append-only suffix growth still widens cleanly.
  {
    const { h, getSawWidenedCall } = await runSurfaceScenario('append');
    const res = await h.engine.compactIfNeeded(h.agent, 'pressure', signal);
    assert.ok(res?.compactionId);
    assert.equal(getSawWidenedCall(), true);
    assert.equal(h.engine.sessionState.read(h.session.id)?.continuationPending ?? null, null);
  }
});

await test('round3-p2-2-initial-pager-uses-optimistic-dynamic-budget-minimum', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, summaryInputMaxBytes: 10_240, maxSummaryChunks: 4 },
    estimate: (msg) => approxTokens((Array.isArray(msg?.content) ? msg.content : []).map((b) => b?.text ?? '').join('\n')),
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  const uLog = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Log '.repeat(1_050) }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Large file contents '.repeat(3_000) }] } }, { surfaceOp: 'append' });
  const capacity = {
    singleTarget: true,
    shrinkTokenLimit: null,
    shrinkLimit: null,
    targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 32_000, scale: 1, maxInputBytes: 10_240, inputRatio: 0.85, cjkTokensPerChar: 0.75 }],
  };
  let resolverCalls = 0;
  const selected = selectContinuationWave(h.session, {
    policy: h.engine.config,
    budgetSpec: h.spec,
    capacity,
    maxPages: 4,
    checkpointBudgetTokens: 8_000,
    estimateCheckpointTokens: (blocks) => h.engine._estimateCheckpointTokens(blocks),
    resolveCheckpointBudgetTokens: (_seqs, isFull) => {
      resolverCalls += 1;
      return isFull ? 8_000 : 1_050;
    },
  });
  assert.ok(selected, 'dynamic budget minimum must let initial pager evaluate first message');
  assert.deepEqual(selected.seqs, [uLog.seq]);
  assert.ok(resolverCalls >= 1);

  const waveRes = await h.engine._runContinuationWaves({
    session: h.session,
    agent: h.agent,
    policy: h.engine.config,
    maxTokens: h.engine.config.maxTokens,
    signal,
    capacityContext: { current: capacity },
    manual: false,
    trigger: 'pressure',
    stopBelowTokens: 16_000,
    continuationBudgetFor: async () => 8_000,
  });
  assert.equal(waveRes.entered, true);
  assert.deepEqual(waveRes.results[0].shadowedSeqs, [uLog.seq]);
  assert.ok(h.meter.measure().totalTokens < 16_000);
});

await test('round3-p2-3-requirements-prefilter-allows-adaptive-byte-allocation', async (root) => {
  async function makeCase(sub, padBytes) {
    const h = createHarness(join(root, sub), {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, continuationMaxBytes: 4_096, summaryInputMaxBytes: 18_000, maxSummaryChunks: 4 },
      estimate: (msg) => approxTokens((Array.isArray(msg?.content) ? msg.content : []).map((b) => b?.text ?? '').join('\n')),
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    const uReq = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Preserve scope. ' + 'b'.repeat(padBytes) }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    const aLog = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Log '.repeat(1_300) }] } }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Large file contents '.repeat(3_000) }] } }, { surfaceOp: 'append' });
    const capacity = {
      singleTarget: true,
      shrinkTokenLimit: null,
      shrinkLimit: null,
      targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 32_000, scale: 1, maxInputBytes: 18_000, inputRatio: 0.85, cjkTokensPerChar: 0.75 }],
    };
    return { h, uReq, aLog, capacity };
  }

  // Valid 816-character requirement commits via adaptive working-note minimum.
  {
    const { h, uReq, aLog, capacity } = await makeCase('valid-800', 800);
    const waveRes = await h.engine._runContinuationWaves({
      session: h.session,
      agent: h.agent,
      policy: h.engine.config,
      maxTokens: h.engine.config.maxTokens,
      signal,
      capacityContext: { current: capacity },
      manual: false,
      trigger: 'pressure',
      stopBelowTokens: 16_000,
      continuationBudgetFor: async () => 8_000,
    });
    assert.equal(waveRes.entered, true);
    assert.deepEqual(waveRes.results[0].shadowedSeqs, [uReq.seq, aLog.seq]);
    const cpText = h.surface.nodes
      .map((seq) => h.session.deriveEventMessage(h.events[seq]))
      .filter((m) => m?.source?.kind === 'compact-checkpoint')
      .map((m) => m.content[0].text)
      .join('\n');
    assert.ok(cpText.includes('Preserve scope. ' + 'b'.repeat(800)), 'all 816 chars must stay intact');
  }

  // Control: oversized 1,100-byte padding still rejects with CONTINUATION_REQUIREMENTS_TOO_LARGE.
  {
    const { h, capacity } = await makeCase('oversized-1100', 1_100);
    await assert.rejects(
      h.engine._runContinuationWaves({
        session: h.session,
        agent: h.agent,
        policy: h.engine.config,
        maxTokens: h.engine.config.maxTokens,
        signal,
        capacityContext: { current: capacity },
        manual: false,
        trigger: 'pressure',
        stopBelowTokens: 16_000,
        continuationBudgetFor: async () => 8_000,
      }),
      (err) => err?.code === 'CONTINUATION_REQUIREMENTS_TOO_LARGE',
    );
  }
});

await test('round3-p2-4-committed-partial-wave-stops-cleanly-on-checkpoint-only-wave2', async (root) => {
  const h = createHarness(root, {
    spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
    config: { continuationEnabled: true, summaryInputMaxBytes: 25_000, maxSummaryChunks: 4 },
  });
  h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 0 }, { surfaceOp: 'append' });
  h.session.append('turn/start', { turn: 1 });
  const u1 = h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Investigate the cause of the errors.' }], source: { kind: 'user' }, cost: 9 }, { surfaceOp: 'append' });
  const a1 = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Working log '.repeat(600) }], cost: 1_800 } }, { surfaceOp: 'append' });
  const a2 = h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Large file contents '.repeat(3_400) }], cost: 17_000 } }, { surfaceOp: 'append' });
  const capacity = {
    singleTarget: true,
    shrinkTokenLimit: null,
    shrinkLimit: null,
    targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 32_000, scale: 1, maxInputBytes: 25_000, inputRatio: 0.85, cjkTokensPerChar: 0.75 }],
  };
  let recordedFailures = 0;
  const origRecord = h.engine._recordFailure.bind(h.engine);
  h.engine._recordFailure = (...args) => { recordedFailures += 1; return origRecord(...args); };

  const waveRes = await h.engine._runContinuationWaves({
    session: h.session,
    agent: h.agent,
    policy: h.engine.config,
    maxTokens: h.engine.config.maxTokens,
    signal,
    capacityContext: { current: capacity },
    manual: false,
    trigger: 'pressure',
    stopBelowTokens: 16_000,
    recordSelectionFailure: true,
    continuationBudgetFor: async () => 8_000,
  });
  assert.equal(waveRes.entered, true);
  assert.equal(waveRes.results.length, 1);
  assert.deepEqual(waveRes.results[0].shadowedSeqs, [u1.seq, a1.seq]);
  assert.deepEqual(waveRes.retainedOriginalSeqs, [a2.seq]);
  assert.equal(recordedFailures, 0, 'checkpoint-only wave 2 must not record a failure');
});

await test('round3-p2-5-and-p2-6-budget-and-estimator-errors-propagate-through-engine', async (root) => {
  // P2-5: STATE_UNAVAILABLE from continuationBudgetFor propagates verbatim across capacities & wave 2.
  for (const byteCap of [16_384, 18_000, 20_000, 30_000]) {
    const h = createHarness(join(root, `p25-${byteCap}`), {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, summaryInputMaxBytes: byteCap, maxSummaryChunks: 4 },
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 0 }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Req.' }], source: { kind: 'user' }, cost: 900 }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Work '.repeat(2_000) }], cost: 17_000 } }, { surfaceOp: 'append' });
    const injected = Object.assign(new Error('state offline'), { code: 'STATE_UNAVAILABLE' });
    const capacity = {
      singleTarget: true,
      shrinkTokenLimit: null,
      shrinkLimit: null,
      targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 32_000, scale: 1, maxInputBytes: byteCap, inputRatio: 0.85, cjkTokensPerChar: 0.75 }],
    };
    await assert.rejects(
      h.engine._runContinuationWaves({
        session: h.session,
        agent: h.agent,
        policy: h.engine.config,
        maxTokens: h.engine.config.maxTokens,
        signal,
        capacityContext: { current: capacity },
        manual: false,
        trigger: 'pressure',
        continuationBudgetFor: async () => { throw injected; },
      }),
      (err) => err === injected,
      `byteCap=${byteCap}: must propagate STATE_UNAVAILABLE verbatim`,
    );
    assert.equal(h.calls.length, 0);
  }

  // P2-5 wave 2: second budget call throwing STATE_UNAVAILABLE must NOT be swallowed by no-progress break.
  {
    const h = createHarness(join(root, 'p25-wave2'), {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, summaryInputMaxBytes: 25_000, maxSummaryChunks: 4 },
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }], cost: 0 }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Investigate.' }], source: { kind: 'user' }, cost: 9 }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Working log '.repeat(600) }], cost: 1_800 } }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Large file contents '.repeat(3_400) }], cost: 17_000 } }, { surfaceOp: 'append' });
    const capacity = {
      singleTarget: true,
      shrinkTokenLimit: null,
      shrinkLimit: null,
      targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 32_000, scale: 1, maxInputBytes: 25_000, inputRatio: 0.85, cjkTokensPerChar: 0.75 }],
    };
    const injected = Object.assign(new Error('wave2 state offline'), { code: 'STATE_UNAVAILABLE' });
    let budgetCalls = 0;
    await assert.rejects(
      h.engine._runContinuationWaves({
        session: h.session,
        agent: h.agent,
        policy: h.engine.config,
        maxTokens: h.engine.config.maxTokens,
        signal,
        capacityContext: { current: capacity },
        manual: false,
        trigger: 'pressure',
        stopBelowTokens: 16_000,
        continuationBudgetFor: async () => {
          budgetCalls += 1;
          if (budgetCalls >= 2) throw injected;
          return 8_000;
        },
      }),
      (err) => err === injected,
    );
  }

  // P2-6: _runContinuationWaves propagates ABORTED, STATE_UNAVAILABLE, SNAPSHOT_VERSION_MISMATCH, and unexpected errors.
  for (const [label, injected] of [
    ['ABORTED', Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORTED' })],
    ['STATE_UNAVAILABLE', Object.assign(new Error('offline'), { code: 'STATE_UNAVAILABLE' })],
    ['SNAPSHOT_VERSION_MISMATCH', Object.assign(new Error('drifted'), { code: 'SNAPSHOT_VERSION_MISMATCH' })],
    ['UNEXPECTED', new Error('estimator boom')],
  ]) {
    const h = createHarness(join(root, `p26-${label}`), {
      spec: { thresholdTokens: 16_000, retainTokens: 4_590, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: true, summaryInputMaxBytes: 50_000, maxSummaryChunks: 4 },
    });
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System.' }] }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Initial context.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Working log '.repeat(200) }] } }, { surfaceOp: 'append' });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Require approval.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
    const origEst = h.engine._estimateCheckpointTokens.bind(h.engine);
    let threw = false;
    h.engine._estimateCheckpointTokens = (blocks) => {
      const text = (Array.isArray(blocks) ? blocks : []).map((b) => b?.text ?? '').join('\n');
      if (!threw && text.includes('Require approval.')) {
        threw = true;
        throw injected;
      }
      return origEst(blocks);
    };
    const capacity = {
      singleTarget: true,
      shrinkTokenLimit: null,
      shrinkLimit: null,
      targets: [{ provider: 'openai', model: 'gpt-6.2-sol', window: 128_000, output: 8_192, margin: 32_000, scale: 1, maxInputBytes: 50_000, inputRatio: 0.85, cjkTokensPerChar: 0.75 }],
    };
    await assert.rejects(
      h.engine._runContinuationWaves({
        session: h.session,
        agent: h.agent,
        policy: h.engine.config,
        maxTokens: h.engine.config.maxTokens,
        signal,
        capacityContext: { current: capacity },
        manual: false,
        trigger: 'pressure',
        continuationBudgetFor: async () => 8_000,
      }),
      (err) => err === injected,
      `P2-6 ${label}: _runContinuationWaves must propagate error verbatim`,
    );
    assert.equal(h.calls.length, 0, `P2-6 ${label}: zero model calls expected`);
    assert.equal(h.surface.replaceGeneration, 0, `P2-6 ${label}: zero surface replacements expected`);
  }
});

await test('v092-fix2b-summary-structure-invalid-defers-under-soft-pressure-and-blocks-manual-overflow-hard-budget', async (root) => {
  const seed = (h, tailCost) => {
    h.session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'System rules.' }], cost: 500 }, { surfaceOp: 'append' });
    h.session.append('turn/start', { turn: 1 });
    h.session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Keep strict audit logs.' }], source: { kind: 'user' }, cost: 1_500 }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Verbose history '.repeat(400) }], cost: 14_000 } }, { surfaceOp: 'append' });
    h.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'model', ...h.agent.options }, content: [{ type: 'text', text: 'Tail context.' }], cost: tailCost } }, { surfaceOp: 'append' });
  };
  const badSummary = 'Plain malformed summary with no markdown headings or slot tags at all.';

  // 1) Soft pressure well below messageBudgetTokens defers cleanly without blocking or tripping breaker.
  {
    const h = createHarness(join(root, 'soft-pressure'), {
      spec: { thresholdTokens: 18_000, retainTokens: 4_000, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: false, observationMaskingEnabled: false, microcompactEnabled: false, summaryRetryCount: 1, failureThreshold: 1 },
      respond: () => badSummary,
    });
    seed(h, 4_000);
    const beforeNodes = [...h.surface.nodes];
    const outcome = await h.engine.compactIfNeeded(h.agent, 'pressure', signal);
    assert.equal(outcome?.deferred, true);
    assert.equal(outcome?.reasonCode, 'SUMMARY_STRUCTURE_INVALID');
    assert.deepEqual(h.surface.nodes, beforeNodes, 'bad summary must never mutate surface');
    assert.equal(h.engine._stopped.has(h.engine._keyOf(h.session)), false, 'deferred pressure structure invalid must not trip breaker');
    assert.equal(h.calls.length, 2, 'retries still run before deferring');
    h.engine.dispose();
  }

  // 2) Manual /compact strictly throws and does not commit bad summary.
  {
    const h = createHarness(join(root, 'manual'), {
      spec: { thresholdTokens: 18_000, retainTokens: 4_000, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: false, observationMaskingEnabled: false, microcompactEnabled: false, summaryRetryCount: 0 },
      respond: () => badSummary,
    });
    seed(h, 4_000);
    h.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    const beforeNodes = [...h.surface.nodes];
    await assert.rejects(
      h.engine.compactNow(h.agent, signal),
      (err) => err?.code === 'SUMMARY_STRUCTURE_INVALID' || err?.cause?.code === 'SUMMARY_STRUCTURE_INVALID' || /SUMMARY_STRUCTURE_INVALID/.test(`${err?.code}:${err?.message}`),
    );
    assert.deepEqual(h.surface.nodes, beforeNodes);
    h.engine.dispose();
  }

  // 3) context-overflow trigger strictly throws and does not commit bad summary.
  {
    const h = createHarness(join(root, 'overflow'), {
      spec: { thresholdTokens: 18_000, retainTokens: 4_000, messageBudgetTokens: 183_616 },
      config: { continuationEnabled: false, observationMaskingEnabled: false, microcompactEnabled: false, summaryRetryCount: 0 },
      respond: () => badSummary,
    });
    seed(h, 4_000);
    const beforeNodes = [...h.surface.nodes];
    await assert.rejects(
      h.engine.compactIfNeeded(h.agent, 'context-overflow', signal),
      (err) => err?.code === 'SUMMARY_STRUCTURE_INVALID' || err?.cause?.code === 'SUMMARY_STRUCTURE_INVALID' || /SUMMARY_STRUCTURE_INVALID/.test(`${err?.code}:${err?.message}`),
    );
    assert.deepEqual(h.surface.nodes, beforeNodes);
    h.engine.dispose();
  }

  // 4) Hard budget (hardTotal >= messageBudgetTokens) strictly throws and does not defer.
  {
    const h = createHarness(join(root, 'hard-budget'), {
      spec: { thresholdTokens: 18_000, retainTokens: 4_000, messageBudgetTokens: 19_000 },
      config: { continuationEnabled: false, observationMaskingEnabled: false, microcompactEnabled: false, summaryRetryCount: 0 },
      respond: () => badSummary,
    });
    seed(h, 4_000);
    const beforeNodes = [...h.surface.nodes];
    await assert.rejects(
      h.engine.compactIfNeeded(h.agent, 'pressure', signal),
      (err) => err?.code === 'SUMMARY_STRUCTURE_INVALID' || err?.cause?.code === 'SUMMARY_STRUCTURE_INVALID' || /SUMMARY_STRUCTURE_INVALID/.test(`${err?.code}:${err?.message}`),
    );
    assert.deepEqual(h.surface.nodes, beforeNodes);
    h.engine.dispose();
  }
});

console.log(JSON.stringify({ passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, results }, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
