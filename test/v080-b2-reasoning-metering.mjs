import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../lib/config.js';
import { selectContextCollapseSpan } from '../lib/context-collapse.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import {
  guardRequestBudget,
  inspectSurfaceReasoningBreakdown,
  resolveEffectiveCapacityMeasurement,
} from '../lib/engine/routing-budget.js';
import { approxTokens, blocksToText, estimateHostHeuristicMessage } from '../lib/meter.js';
import { selectCompactableRange } from '../lib/region.js';
import { planSnip } from '../lib/snip.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';

const TEST_BASE = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const results = [];

async function test(name, fn) {
  const started = performance.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Math.round(performance.now() - started) });
  } catch (error) {
    results.push({
      name,
      pass: false,
      ms: Math.round(performance.now() - started),
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

function makeV2Summary(extra = 'Maintain strict precision.') {
  return EN_V2_SECTION_TITLES.map((title, idx) =>
    `## ${idx + 1}. ${title}\n${idx === 3 ? '[filled by engine]' : idx === 0 ? extra : '(none)'}`,
  ).join('\n\n');
}

async function createHarness({
  provider = 'deepseek',
  model = 'deepseek-chat',
  headerExtra = {},
  agentOptionsExtra = {},
  providersList = null,
  windowTokens = 100000,
  thresholdRatio = 0.8,
  baselineOverride = null,
  extraConfig = {},
  streamHandler = null,
} = {}) {
  const root = await mkdtemp(join(TEST_BASE, 'weave-v080-b2-'));
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const calls = [];
  const session = {
    id: `sess-b2-${randomUUID()}`,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({
      config: { provider, model, maxTokens: 4096, ...headerExtra },
      tools: [{ name: 'history_read' }],
    }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message' || event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'user/message') return { role: 'user', content: event.data.content, source: event.data.source };
      if (event.type === 'tool/result') {
        const msg = event.data?.message ?? event.data;
        return {
          role: 'tool',
          toolCallId: msg.toolCallId,
          content: msg.content,
          ...(msg.isError ? { isError: true } : {}),
        };
      }
      return undefined;
    },
    append(type, data, options = {}) {
      const ev = {
        seq: events.length,
        time: Date.now(),
        type,
        data,
        ...(Array.isArray(options.sourceEventSeqs) ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
      };
      events.push(ev);
      if (options.surfaceOp?.op === 'replace') {
        const s = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const e = surface.nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(s >= 0 && e >= s, 'invalid surfaceOp replace');
        surface.nodes.splice(s, e - s + 1, ev.seq);
        surface.replaceGeneration += 1;
      } else if (options.surfaceOp === 'append') {
        surface.nodes.push(ev.seq);
        surface.contentGeneration += 1;
      }
      return ev;
    },
  };

  const measure = () => {
    const nodes = surface.nodes.map((seq) => {
      const msg = session.deriveEventMessage(events[seq]);
      const tokens = estimateHostHeuristicMessage(msg);
      return { seq, tokens, heuristicTokens: tokens };
    });
    const totalTokens = nodes.reduce((sum, n) => sum + n.tokens, 0);
    const baseline =
      typeof baselineOverride === 'function'
        ? baselineOverride({ session, surface, events, totalTokens })
        : baselineOverride ?? { kind: 'estimated', tokens: totalTokens };
    return { nodes, totalTokens, baseline };
  };

  const engine = new WeaveCompactionEngine(
    {
      on() {},
      logger: { info() {}, warn() {}, error() {} },
      sessions: { async flush() {} },
      tokenMeter: {
        measure,
        estimateMessage: (m) => estimateHostHeuristicMessage(m),
      },
      llm: {
        ...(Array.isArray(providersList) ? { listProviders: () => providersList } : {}),
        resolveModelInfo: async () => ({ contextWindow: windowTokens, defaultMaxTokens: 4096 }),
        async *stream(opts) {
          calls.push(opts);
          const out = typeof streamHandler === 'function' ? await streamHandler(opts) : makeV2Summary();
          yield { type: 'text-delta', text: out };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    },
    resolveConfig({
      archiveDir: join(root, 'archive'),
      language: 'en',
      thresholdRatio,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 2048,
      ...extraConfig,
    }).config,
  );
  engine.historyToolsAvailable = true;
  const agent = {
    session,
    options: { provider, model, ...agentOptionsExtra },
    runMaintenance: (fn) => fn(new AbortController().signal),
  };
  const cleanup = async () => {
    engine.dispose();
    await rm(root, { recursive: true, force: true });
  };
  return { session, engine, agent, calls, events, cleanup };
}

function addSystem(session, text = 'System prefix.') {
  return session.append(
    'system/message',
    { message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] } },
    { surfaceOp: 'append' },
  );
}

function addUser(session, text, kind = 'user') {
  return session.append(
    'user/message',
    { id: randomUUID(), role: 'user', source: { kind: kind }, content: [{ type: 'text', text }] },
    { surfaceOp: 'append' },
  );
}

function addAssistant(session, content, { turn = 1, step = 1, replayState = undefined, usage = undefined } = {}) {
  return session.append(
    'assistant/message',
    {
      turn,
      step,
      ...(usage === undefined ? {} : { usage }),
      stream: [],
      message: {
        id: randomUUID(),
        role: 'assistant',
        source: {
          kind: 'model',
          provider: 'deepseek',
          model: 'deepseek-chat',
          ...(replayState === undefined ? {} : { replayState }),
        },
        content,
      },
    },
    { surfaceOp: 'append' },
  );
}

// ---------------------------------------------------------------------------
// Case 1: B2-1 stage-trace observation & strict privacy (zero leakage)
// ---------------------------------------------------------------------------
await test('case-1-b2-1-stage-trace-breakdown-and-zero-leakage', async () => {
  const secretMarker = 'TOP_SECRET_PROSE_TOKEN_98765';
  const secretPath = '/srv/project-fixture/secrets/key.pem';
  const h = await createHarness({
    baselineOverride: { kind: 'usage', tokens: 12345, usage: { inputTokens: 12000, cacheReadTokens: 345 } },
  });
  try {
    addSystem(h.session, `System prompt ${secretMarker}`);
    addUser(h.session, `Turn 1 user prompt ${secretPath}`);
    addAssistant(
      h.session,
      [
        { type: 'reasoning', text: `Prior unsigned thought ${secretMarker} `.repeat(30) },
        { type: 'thinking', text: `Protected thought `, thinkingSignature: 'sig-1' },
        { type: 'text', text: 'Prior answer.' },
      ],
      { turn: 1, step: 1 },
    );
    // Synthetic checkpoint must NOT shift lastRealUserIdx forward past active user turn,
    // wait: place an unsigned prior-turn block before the real user turn below
    addUser(h.session, `Current turn question ${secretPath}`);
    addAssistant(
      h.session,
      [
        { type: 'reasoning', text: `Current unsigned thought ${secretMarker} `.repeat(20) },
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'text', text: 'Current reply.' },
      ],
      { turn: 2, step: 1 },
    );
    // Trailing compact-checkpoint must NOT count as lastRealUserIdx
    addUser(h.session, 'Checkpoint summary text', 'compact-checkpoint');

    const traces = [];
    const measurement = await withStageTraceContext(
      { enabled: true, memoryOnly: true, sessionId: h.session.id, onEvent: (ev) => traces.push(ev) },
      async () => {
        const m = await h.engine._measure(h.session);
        resolveEffectiveCapacityMeasurement(h.engine, h.session, m, h.agent);
        return m;
      },
    );

    const breakdown = inspectSurfaceReasoningBreakdown(h.session, measurement.nodes, measurement);
    assert.ok(breakdown.priorTurnUnsignedReasoningTokens > 0);
    assert.ok(breakdown.currentTurnUnsignedReasoningTokens > 0);
    assert.ok(breakdown.signedReasoningTokens > 0);
    assert.equal(breakdown.baselineKind, 'usage');
    assert.equal(breakdown.baselineTokens, 12345);
    assert.equal(breakdown.wireInputTokens, 12345);

    const measureEnd = traces.find((t) => t.stage === 'measure' && t.phase === 'end');
    assert.ok(measureEnd, 'measure end trace must emit');
    assert.equal(measureEnd.meterTokens, measurement.totalTokens);
    assert.equal(measureEnd.baselineTokens, 12345);
    assert.equal(measureEnd.baselineKind, 'usage');
    assert.equal(measureEnd.priorTurnReasoningTokens, breakdown.priorTurnUnsignedReasoningTokens);
    assert.equal(measureEnd.currentTurnReasoningTokens, breakdown.currentTurnUnsignedReasoningTokens);
    assert.equal(measureEnd.signedReasoningTokens, breakdown.signedReasoningTokens);

    const effTrace = traces.find((t) => t.stage === 'effectiveCapacity');
    assert.ok(effTrace, 'effectiveCapacity point trace must emit');
    assert.equal(effTrace.baselineKind, 'usage');
    assert.equal(effTrace.effectiveCapacityMode, 'gross');

    const serializedTraces = JSON.stringify(traces);
    assert.equal(serializedTraces.includes(secretMarker), false);
    assert.equal(serializedTraces.includes(secretPath), false);
    assert.equal(serializedTraces.includes('project-fixture'), false);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Case 2: B2-2 legitimate zero-cost priced nodes across region, collapse, snip, shadowedTokens
// ---------------------------------------------------------------------------
await test('case-2-b2-2-legitimate-zero-priced-nodes-never-fallback-to-text', async () => {
  const h = await createHarness();
  try {
    const HUGE = 'Large text content that would cost thousands of tokens if mis-priced as fallback. '.repeat(100);
    addSystem(h.session, 'Sys.');
    const u1 = addUser(h.session, HUGE);
    const a1 = addAssistant(h.session, [{ type: 'text', text: HUGE }], { turn: 1, step: 1 });
    h.session.append('turn/end', { turn: 1, reason: 'completed' });
    const u2 = addUser(h.session, 'Recent message.');
    const a2 = addAssistant(h.session, [{ type: 'text', text: HUGE }], { turn: 2, step: 1 });
    h.session.append('turn/end', { turn: 2, reason: 'completed' });

    // Price u1, a1, u2 explicitly at 0 and a2 at 500
    const pricedBySeq = new Map([
      [h.session.surface.nodes[0], 10],
      [u1.seq, 0],
      [a1.seq, 0],
      [u2.seq, 0],
      [a2.seq, 500],
    ]);
    const measurement = {
      nodes: h.session.surface.nodes.map((seq) => ({ seq, tokens: pricedBySeq.get(seq) })),
      pricedBySeq,
      totalTokens: 510,
    };

    // 2a. selectCompactableRange: retainTokens=600 (> a2=500); if u2 fell back to HUGE (>1000 tok), keepFromIdx would stop at u2,
    // keeping u1+a1 compactable. Because u2 is priced at 0 (legitimate 0), keepFromIdx walks back past 0-priced nodes too!
    const compactRange = selectCompactableRange(h.session, measurement, 600);
    assert.equal(compactRange, null, '0-priced nodes must sum as 0 instead of inflating retained tail');

    // Also verify when retainTokens=500 with a2=500, it stops at a2 cleanly, leaving u1..u2 whose sum is 0
    const rangeAt500 = selectCompactableRange(h.session, measurement, 500);
    assert.ok(rangeAt500);
    assert.equal(rangeAt500.start, u1.seq);
    assert.equal(rangeAt500.end, u2.seq);

    // 2b. selectContextCollapseSpan: span u1..a1 has priced sum=0; minSpanTokens=50 must NOT select it via text fallback
    const collapseZero = selectContextCollapseSpan(h.session, measurement, {
      minSpanNodes: 2,
      minSpanTokens: 50,
      keepRecentTurns: 0,
      keepRecentTokens: 0,
      minSavingsRatio: 0,
      idleMs: 999999999,
      nowMs: Date.now() + 999999999,
    });
    // Only a2 has non-zero tokens (500) so any span over [u1, a1] has 0 tokens < 50
    assert.equal(collapseZero?.tokens > 0 ? collapseZero.start === u1.seq && collapseZero.end === a1.seq : false, false);

    // 2c. planSnip: if u1+a1 are priced 0, snipping them saves 0 tokens (< minSavingsTokens=50) -> must not snip
    const snipPlan = planSnip(
      {
        ...h.session,
        eventAt: (seq) => h.session.eventAt(seq),
        deriveEventMessage: (ev) => h.session.deriveEventMessage(ev),
      },
      measurement,
      {
        targetTokens: 1,
        keepRecentTurns: 1,
        keepRecentTokens: 500,
        minSavingsTokens: 50,
      },
    );
    assert.equal(snipPlan, null, 'planSnip must treat 0-priced old turn as 0 savings instead of text fallback');

    // 2d. shadowedTokens: genuine 0 for empty system message vs fallback for non-empty placeholder 0
    const sysEmpty = addSystem(h.session, '');
    sysEmpty.data.message.content.length = 0;
    h.engine._lastPriced.set(h.session, new Map([[sysEmpty.seq, 0], [u1.seq, 0]]));
    assert.equal(h.engine._shadowedTokens(h.session, [sysEmpty.seq]), 0);
    assert.equal(h.engine._shadowedTokens(h.session, [u1.seq]), estimateHostHeuristicMessage(h.session.deriveEventMessage(u1)));
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Case 3: B2-2 dual-view official DeepSeek deduction & gross shadowedTokenCount invariance
// ---------------------------------------------------------------------------
await test('case-3-b2-2-official-deepseek-dual-view-and-gross-ledger-invariance', async () => {
  // threshold = 100000 * 0.8 = 80000; budget = 100000 - 4096 = 95904
  const h = await createHarness({
    provider: 'deepseek',
    model: 'deepseek-chat',
    headerExtra: { baseURL: 'https://api.deepseek.com/anthropic' },
    windowTokens: 100000,
    thresholdRatio: 0.8,
  });
  try {
    addSystem(h.session, 'System prompt.');
    addUser(h.session, 'Turn 1 prompt.');
    // Huge prior-turn unsigned reasoning (~90k+ tokens) + small text
    addAssistant(
      h.session,
      [
        { type: 'reasoning', text: 'Deep prior chain of thought token '.repeat(12000) },
        { type: 'text', text: 'Done turn 1.' },
      ],
      { turn: 1, step: 1 },
    );
    const uMid = addUser(h.session, 'Turn 1b follow-up requirements: keep exact format.');
    const aMid = addAssistant(
      h.session,
      [
        { type: 'reasoning', text: 'Mid prior unsigned thought '.repeat(120) },
        { type: 'text', text: 'Mid verified implementation report. '.repeat(150) },
      ],
      { turn: 1, step: 2 },
    );
    addUser(h.session, 'Turn 2 question: keep working.');
    addAssistant(
      h.session,
      [
        { type: 'reasoning', text: 'Short current thought.' },
        { type: 'text', text: 'Short current text.' },
      ],
      { turn: 2, step: 1 },
    );

    const gross = await h.engine._measure(h.session);
    assert.ok(gross.totalTokens > 95904, `Expected gross > budget (got ${gross.totalTokens})`);

    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, gross, h.agent);
    assert.equal(cap.effectiveCapacityMode, 'deepseek-prior-turn-deducted');
    assert.ok(cap.deductedReasoningTokens > 80000);
    assert.ok(cap.effectiveTotalTokens < 8000);

    // Neither compactIfNeeded nor guardRequestBudget may trigger when effective capacity fits cleanly
    const autoRes = await h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal);
    assert.equal(autoRes, null, 'must NOT trigger pressure compaction when effective capacity < threshold');
    assert.equal(h.calls.length, 0);
    await h.engine._guardRequestBudget(h.agent, new AbortController().signal, true);

    // Gross shadowedTokenCount must stay 100% gross (including aMid's deducted prior-turn reasoning)
    const manualRes = await h.engine._compactRegionCore(
      uMid.seq,
      aMid.seq,
      h.agent,
      new AbortController().signal,
      { manual: true, policy: h.engine.config },
    );
    assert.ok(manualRes);
    const expectedGrossShadow = [uMid.seq, aMid.seq].reduce(
      (sum, seq) => sum + estimateHostHeuristicMessage(h.session.deriveEventMessage(h.session.eventAt(seq))),
      0,
    );
    assert.equal(manualRes.shadowedTokenCount, expectedGrossShadow);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Case 4: B2-2 baseline.kind === 'usage' zero double-deduction
// ---------------------------------------------------------------------------
await test('case-4-b2-2-usage-baseline-no-double-deduction', async () => {
  // Subcase A: explicit coveredThroughSeq covers all prior turns -> 0 deduction
  {
    const h = await createHarness({
      provider: 'deepseek',
      model: 'deepseek-flash',
      baselineOverride: ({ surface, totalTokens }) => ({
        kind: 'usage',
        tokens: totalTokens,
        coveredThroughSeq: surface.nodes.at(-1),
      }),
    });
    try {
      addSystem(h.session, 'Sys');
      addUser(h.session, 'Turn 1');
      addAssistant(h.session, [{ type: 'reasoning', text: 'Thought '.repeat(500) }, { type: 'text', text: 'Reply 1' }], {
        turn: 1,
        step: 1,
      });
      addUser(h.session, 'Turn 2');
      const m = await h.engine._measure(h.session);
      const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, m, h.agent);
      assert.equal(cap.deductedReasoningTokens, 0);
      assert.equal(cap.effectiveCapacityMode, 'gross');
    } finally {
      await h.cleanup();
    }
  }

  // Subcase B: usage covers Turn 1 (coveredThroughSeq = a1.seq), Turn 2 appended after baseline before Turn 3 -> deducts ONLY Turn 2
  {
    let covSeq = 0;
    const h = await createHarness({
      provider: 'deepseek',
      model: 'deepseek-flash',
      baselineOverride: ({ totalTokens }) => ({
        kind: 'usage',
        tokens: totalTokens,
        coveredThroughSeq: covSeq,
      }),
    });
    try {
      addSystem(h.session, 'Sys');
      addUser(h.session, 'Turn 1');
      const a1 = addAssistant(
        h.session,
        [{ type: 'reasoning', text: 'Turn 1 calibrated thought '.repeat(400) }, { type: 'text', text: 'R1' }],
        { turn: 1, step: 1 },
      );
      covSeq = a1.seq;

      addUser(h.session, 'Turn 2');
      const t2ReasoningBlock = { type: 'reasoning', text: 'Turn 2 uncalibrated thought '.repeat(600) };
      addAssistant(h.session, [t2ReasoningBlock, { type: 'text', text: 'R2' }], { turn: 2, step: 1 });
      addUser(h.session, 'Turn 3');

      const m = await h.engine._measure(h.session);
      const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, m, h.agent);
      const expectedT2Deduct = estimateHostHeuristicMessage({ role: 'assistant', content: [t2ReasoningBlock] }) - 4;
      assert.equal(cap.deductedReasoningTokens, expectedT2Deduct);
      assert.equal(cap.effectiveCapacityMode, 'deepseek-prior-turn-deducted');
    } finally {
      await h.cleanup();
    }
  }

  // Subcase C: baseline.kind === 'usage' WITHOUT coveredThroughSeq and WITHOUT assistant usage anchor -> fail-closed 0 deduction
  {
    const h = await createHarness({
      provider: 'deepseek',
      model: 'deepseek-flash',
      baselineOverride: ({ totalTokens }) => ({
        kind: 'usage',
        tokens: totalTokens,
      }),
    });
    try {
      addSystem(h.session, 'Sys');
      addUser(h.session, 'Turn 1');
      addAssistant(h.session, [{ type: 'reasoning', text: 'Thought '.repeat(500) }, { type: 'text', text: 'Reply 1' }], {
        turn: 1,
        step: 1,
      });
      addUser(h.session, 'Turn 2');
      const m = await h.engine._measure(h.session);
      const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, m, h.agent);
      assert.equal(cap.deductedReasoningTokens, 0);
      assert.equal(cap.effectiveCapacityMode, 'gross');
    } finally {
      await h.cleanup();
    }
  }
});

// ---------------------------------------------------------------------------
// Case 5: B2-2 strict conservatism (0 deduction for current turn, signed/encrypted/redacted, non-official routes)
// ---------------------------------------------------------------------------
await test('case-5-b2-2-strict-conservatism-zero-deduction-cases', async () => {
  // 5a: Current-turn unsigned reasoning & all signed/encrypted/redacted variants in prior turns
  {
    const h = await createHarness({ provider: 'deepseek', model: 'deepseek-chat' });
    try {
      addSystem(h.session, 'Sys');
      addUser(h.session, 'Turn 1');
      // Prior turn signed / encrypted / redacted blocks + replayState block signature
      addAssistant(
        h.session,
        [
          { type: 'thinking', text: 'A'.repeat(2000), thinkingSignature: 'sigA' },
          { type: 'reasoning', text: 'B'.repeat(2000), thoughtSignature: 'sigB' },
          { type: 'reasoning', text: 'C'.repeat(2000), signature: 'sigC' },
          { type: 'reasoning', text: 'D'.repeat(2000), encrypted: true },
          { type: 'reasoning', text: 'E'.repeat(2000), encryptedContent: 'encE' },
          { type: 'reasoning', text: 'F'.repeat(2000), encrypted_content: 'encF' },
          { type: 'reasoning', text: 'G'.repeat(2000), redacted: true },
          { type: 'redacted_thinking', data: 'H'.repeat(2000) },
          { type: 'text', text: 'Done 1' },
        ],
        { turn: 1, step: 1 },
      );
      addAssistant(
        h.session,
        [
          { type: 'reasoning', text: 'R'.repeat(2000) },
          { type: 'text', text: 'Done replayState' },
        ],
        {
          turn: 1,
          step: 2,
          replayState: {
            response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-chat' },
            blocks: [{ type: 'reasoning', signature: 'replay-sig-0' }, { type: 'text' }],
          },
        },
      );
      addUser(h.session, 'Turn 2 active user prompt');
      addAssistant(
        h.session,
        [
          { type: 'reasoning', text: 'Current turn unsigned thought '.repeat(600) },
          { type: 'text', text: 'Current turn text' },
        ],
        { turn: 2, step: 1 },
      );

      const m = await h.engine._measure(h.session);
      const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, m, h.agent);
      assert.equal(cap.deductedReasoningTokens, 0);
      assert.ok(cap.breakdown.signedReasoningTokens > 0);
      assert.ok(cap.breakdown.currentTurnUnsignedReasoningTokens > 0);
      assert.equal(cap.breakdown.priorTurnUnsignedReasoningTokens, 0);
      assert.equal(cap.effectiveCapacityMode, 'gross');
    } finally {
      await h.cleanup();
    }
  }

  // 5b: Non-official routes (openai, anthropic, vllm, custom non-deepseek.com baseURL, requiresThinkingAsText) -> 0 deduction
  const ineligibleRoutes = [
    { provider: 'openai', model: 'gpt-5' },
    { provider: 'anthropic', model: 'claude-sonnet' },
    { provider: 'vllm', model: 'deepseek-r1' },
    { provider: 'deepseek', model: 'deepseek-r1', headerExtra: { baseURL: 'http://127.0.0.1:8000/v1' } },
    { provider: 'deepseek', model: 'deepseek-r1', headerExtra: { baseURL: 'https://openrouter.ai/api/v1' } },
    { provider: 'deepseek', model: 'deepseek-r1', headerExtra: { requiresThinkingAsText: true } },
    {
      provider: 'deepseek',
      model: 'deepseek-r1',
      providersList: [{ id: 'deepseek', baseURL: 'https://proxy.example.com/v1', compat: { requiresThinkingAsText: true } }],
    },
  ];
  for (const cfg of ineligibleRoutes) {
    const h = await createHarness(cfg);
    try {
      addSystem(h.session, 'Sys');
      addUser(h.session, 'Turn 1');
      addAssistant(h.session, [{ type: 'reasoning', text: 'Prior thought '.repeat(600) }, { type: 'text', text: 'Reply 1' }], {
        turn: 1,
        step: 1,
      });
      addUser(h.session, 'Turn 2');
      const m = await h.engine._measure(h.session);
      const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, m, h.agent);
      assert.equal(cap.deductedReasoningTokens, 0, `Route ${JSON.stringify(cfg)} must have 0 deduction`);
      assert.equal(cap.effectiveCapacityMode, 'gross');
    } finally {
      await h.cleanup();
    }
  }
});

async function createStaleAnchorHarness({
  provider = 'mock-provider',
  model = 'mock-model',
  windowTokens = 321000,
  maxTokens = 128000,
  anchorUsageTotal = 523243,
  anchorSurfaceTokens = 290000,
  extraConfig = {},
  streamHandler = null,
} = {}) {
  const root = await mkdtemp(join(TEST_BASE, 'weave-v082-stale-anchor-'));
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const hooks = new Map();
  let latestAnchorUsage = null;
  let latestAnchorSurfaceTokens = 0;

  const session = {
    id: `sess-stale-${randomUUID()}`,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({
      config: { provider, model, maxTokens },
      tools: [{ name: 'history_read', description: 'Read archived history span.' }],
    }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message' || event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'user/message') return { role: 'user', content: event.data.content, source: event.data.source };
      return undefined;
    },
    append(type, data, options = {}) {
      const ev = {
        seq: events.length,
        time: Date.now(),
        type,
        data,
        ...(Array.isArray(options.sourceEventSeqs) ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
      };
      events.push(ev);
      if (options.surfaceOp?.op === 'replace') {
        const s = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const e = surface.nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(s >= 0 && e >= s, 'invalid surfaceOp replace');
        surface.nodes.splice(s, e - s + 1, ev.seq);
        surface.replaceGeneration += 1;
      } else if (options.surfaceOp === 'append') {
        surface.nodes.push(ev.seq);
        surface.contentGeneration += 1;
      }
      if (type === 'assistant/message' && data?.usage) {
        latestAnchorUsage = data.usage;
        latestAnchorSurfaceTokens = data._simAnchorSurfaceTokens ?? anchorSurfaceTokens;
      }
      return ev;
    },
  };

  const tokenMeter = {
    measure() {
      const nodes = surface.nodes.map((seq) => {
        const msg = session.deriveEventMessage(events[seq]);
        const tokens = estimateHostHeuristicMessage(msg);
        return { seq, tokens, heuristicTokens: tokens };
      });
      const surfaceTokens = nodes.reduce((sum, n) => sum + n.tokens, 0);
      if (latestAnchorUsage) {
        const baselineTokens = latestAnchorUsage.totalTokens;
        const surfaceDeltaTokens = surfaceTokens - latestAnchorSurfaceTokens;
        return {
          baseline: { kind: 'usage', tokens: baselineTokens, usage: latestAnchorUsage },
          surfaceDeltaTokens,
          surfaceTokens,
          totalTokens: Math.max(0, baselineTokens + surfaceDeltaTokens),
          nodes,
        };
      }
      return {
        baseline: { kind: 'estimated', tokens: surfaceTokens },
        surfaceDeltaTokens: 0,
        surfaceTokens,
        totalTokens: surfaceTokens,
        nodes,
      };
    },
  };

  const ctx = {
    tokenMeter,
    sessions: { async flush() {} },
    llm: {
      resolveModelInfo: async () => ({ contextWindow: windowTokens, maxTokens }),
      async *stream(opts) {
        const out = typeof streamHandler === 'function' ? await streamHandler(opts) : makeV2Summary();
        yield { type: 'text-delta', text: out };
        yield { type: 'finish', kind: 'stop' };
      },
    },
    on(eventName, handler) {
      const list = hooks.get(eventName) ?? [];
      list.push(handler);
      hooks.set(eventName, list);
    },
    provide() {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  };
  const config = resolveConfig({
    archiveDir: join(root, 'archive'),
    language: 'en',
    windowProviderMap: { [`${provider}/${model}`]: windowTokens },
    ...extraConfig,
  }).config;
  const engine = new WeaveCompactionEngine(ctx, config);
  engine.historyToolsAvailable = true;
  const agent = {
    session,
    options: { provider, model, maxTokens },
    runMaintenance: (fn) => fn(new AbortController().signal),
  };

  session.append(
    'system/message',
    { message: { role: 'system', content: [{ type: 'text', text: 'S'.repeat(20000) }] } },
    { surfaceOp: 'append' },
  );
  const firstUser = session.append(
    'user/message',
    { content: [{ type: 'text', text: 'Inspect 52 screenshots and summarize.' }] },
    { surfaceOp: 'append' },
  );
  const anchoredAssistant = session.append(
    'assistant/message',
    {
      message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewed all screenshots.' }] },
      usage: { inputTokens: anchorUsageTotal - 1000, outputTokens: 1000, totalTokens: anchorUsageTotal },
      _simAnchorSurfaceTokens: anchorSurfaceTokens,
    },
    { surfaceOp: 'append' },
  );

  return {
    root,
    session,
    engine,
    agent,
    hooks,
    firstUser,
    anchoredAssistant,
    cleanup: async () => {
      engine.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
}

await test('case-6-shadowed-usage-anchor-rebases-and-unblocks-guardRequestBudget', async () => {
  const h = await createStaleAnchorHarness();
  try {
    h.session.append(
      'user/message',
      {
        content: [{ type: 'text', text: 'Compact summary of prior work.'.repeat(40) }],
        source: { kind: 'compact-checkpoint' },
      },
      { surfaceOp: { op: 'replace', startSeq: h.firstUser.seq, endSeq: h.anchoredAssistant.seq } },
    );

    const raw = await h.engine._measure(h.session);
    assert.ok(raw.totalTokens > 230000, `expected stale gross total > 230000, got ${raw.totalTokens}`);

    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent);
    assert.equal(cap.effectiveCapacityMode, 'stale-usage-anchor-rebased');
    assert.ok(cap.staleAnchorRebasedTokens > 200000, `expected >200k rebased, got ${cap.staleAnchorRebasedTokens}`);
    assert.ok(cap.effectiveTotalTokens < 20000, `expected live rebased total < 20k, got ${cap.effectiveTotalTokens}`);
    assert.equal(cap.grossTotalTokens, raw.totalTokens);

    await guardRequestBudget(h.engine, h.agent, undefined, true);
  } finally {
    await h.cleanup();
  }
});

await test('case-7-live-unshadowed-anchor-never-falsely-rebases', async () => {
  const h = await createStaleAnchorHarness();
  try {
    const raw = await h.engine._measure(h.session);
    assert.ok(raw.totalTokens > 230000);

    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent);
    assert.equal(cap.staleAnchorRebasedTokens, 0);
    assert.equal(cap.effectiveCapacityMode, 'gross');
    assert.equal(cap.effectiveTotalTokens, raw.totalTokens);
  } finally {
    await h.cleanup();
  }
});

await test('case-8-fresh-assistant-message-restores-gross-mode', async () => {
  const h = await createStaleAnchorHarness();
  try {
    h.session.append(
      'user/message',
      {
        content: [{ type: 'text', text: 'Compact summary.' }],
        source: { kind: 'compact-checkpoint' },
      },
      { surfaceOp: { op: 'replace', startSeq: h.firstUser.seq, endSeq: h.anchoredAssistant.seq } },
    );
    h.session.append(
      'user/message',
      { content: [{ type: 'text', text: 'Proceed with the plan.' }] },
      { surfaceOp: 'append' },
    );
    h.session.append(
      'assistant/message',
      {
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
        usage: { inputTokens: 8000, outputTokens: 200, totalTokens: 8200 },
        _simAnchorSurfaceTokens: 5500,
      },
      { surfaceOp: 'append' },
    );

    const raw = await h.engine._measure(h.session);
    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent);
    assert.equal(cap.staleAnchorRebasedTokens, 0);
    assert.equal(cap.effectiveCapacityMode, 'gross');
    assert.equal(cap.effectiveTotalTokens, raw.totalTokens);
  } finally {
    await h.cleanup();
  }
});

await test('case-9-shadowed-anchor-with-positive-surface-delta-still-rebases', async () => {
  const h = await createStaleAnchorHarness();
  try {
    h.session.append(
      'user/message',
      {
        content: [{ type: 'text', text: 'Compact summary.' }],
        source: { kind: 'compact-checkpoint' },
      },
      { surfaceOp: { op: 'replace', startSeq: h.firstUser.seq, endSeq: h.anchoredAssistant.seq } },
    );
    const rawMeter = h.engine.ctx.tokenMeter.measure(h.session);
    const slightlyLargerMeter = {
      ...rawMeter,
      surfaceDeltaTokens: 191,
      totalTokens: rawMeter.baseline.tokens + 191,
    };
    h.engine.ctx.tokenMeter.measure = () => slightlyLargerMeter;
    const raw = await h.engine._measure(h.session);
    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent);
    assert.equal(cap.effectiveCapacityMode, 'stale-usage-anchor-rebased');
    assert.ok(cap.staleAnchorRebasedTokens > 200000);
    assert.ok(cap.effectiveTotalTokens < 20000);
    // Unblocks post-commit guardRequestBudget even when checkpoint heuristic exceeds prior anchor by +191
    await guardRequestBudget(h.engine, h.agent, undefined, true);
  } finally {
    await h.cleanup();
  }
});

await test('case-10-shadowed-anchor-with-undefined-surface-delta-still-rebases', async () => {
  const h = await createStaleAnchorHarness();
  try {
    h.session.append(
      'user/message',
      {
        content: [{ type: 'text', text: 'Compact summary.' }],
        source: { kind: 'compact-checkpoint' },
      },
      { surfaceOp: { op: 'replace', startSeq: h.firstUser.seq, endSeq: h.anchoredAssistant.seq } },
    );
    const raw = await h.engine._measure(h.session);
    const withoutDelta = {
      ...raw,
      surfaceDeltaTokens: undefined,
      raw: raw.raw ? { ...raw.raw, surfaceDeltaTokens: undefined } : undefined,
    };
    const cap = resolveEffectiveCapacityMeasurement(h.engine, h.session, withoutDelta, h.agent);
    assert.equal(cap.effectiveCapacityMode, 'stale-usage-anchor-rebased');
    assert.ok(cap.staleAnchorRebasedTokens > 200000);
    assert.ok(cap.effectiveTotalTokens < 20000);
  } finally {
    await h.cleanup();
  }
});

await test('case-11-stage-trace-preserves-staleAnchorRebasedTokens', async () => {
  const h = await createStaleAnchorHarness();
  try {
    h.session.append(
      'user/message',
      {
        content: [{ type: 'text', text: 'Compact summary of prior work.'.repeat(20) }],
        source: { kind: 'compact-checkpoint' },
      },
      { surfaceOp: { op: 'replace', startSeq: h.firstUser.seq, endSeq: h.anchoredAssistant.seq } },
    );
    const raw = await h.engine._measure(h.session);
    const traceEvents = [];
    const cap = withStageTraceContext(
      {
        enabled: true,
        memoryOnly: true,
        sessionId: h.session.id,
        onEvent: (rec) => traceEvents.push(rec),
      },
      () => resolveEffectiveCapacityMeasurement(h.engine, h.session, raw, h.agent),
    );
    const effEvent = traceEvents.find((ev) => ev?.stage === 'effectiveCapacity');
    assert.ok(effEvent, 'expected effectiveCapacity stage-trace event');
    assert.ok(effEvent.staleAnchorRebasedTokens > 0, `expected staleAnchorRebasedTokens > 0 in trace, got ${effEvent.staleAnchorRebasedTokens}`);
    assert.equal(effEvent.staleAnchorRebasedTokens, cap.staleAnchorRebasedTokens);
    assert.equal(effEvent.effectiveCapacityMode, 'stale-usage-anchor-rebased');
  } finally {
    await h.cleanup();
  }
});

await test('case-12-context-overflow-rebases-and-returns-retry', async () => {
  const h = await createStaleAnchorHarness({
    windowTokens: 200000,
    maxTokens: 32000,
    anchorUsageTotal: 290000,
    anchorSurfaceTokens: 110000,
    extraConfig: {
      auto: true,
      retainRatio: 0.05,
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 20,
    },
  });
  try {
    h.session.append(
      'user/message',
      {
        content: [{ type: 'text', text: 'Consolidated earlier multimodal summary.'.repeat(10) }],
        source: { kind: 'user' },
      },
      { surfaceOp: { op: 'replace', startSeq: h.firstUser.seq, endSeq: h.anchoredAssistant.seq } },
    );
    h.session.append(
      'user/message',
      { content: [{ type: 'text', text: 'Analyze the archived details carefully. '.repeat(2500) }] },
      { surfaceOp: 'append' },
    );
    h.session.append(
      'assistant/message',
      { message: { role: 'assistant', content: [{ type: 'text', text: 'Analyzed intermediate details. '.repeat(1500) }] } },
      { surfaceOp: 'append' },
    );
    h.session.append('turn/start', { turn: 2 });
    h.session.append(
      'user/message',
      { content: [{ type: 'text', text: 'Latest turn.' }] },
      { surfaceOp: 'append' },
    );

    const genBefore = h.session.surface.replaceGeneration;
    const requestErrorHandlers = h.hooks.get('agent/request-error') ?? [];
    assert.ok(requestErrorHandlers.length > 0, 'expected agent/request-error hook registered');
    let nextCalled = false;
    const failure = Object.assign(
      new Error('This model maximum context length is 200000 tokens.'),
      { status: 413 },
    );
    const outcome = await requestErrorHandlers[0](
      { agent: h.agent, failure, signal: new AbortController().signal },
      () => {
        nextCalled = true;
        return { kind: 'next' };
      },
    );

    assert.equal(nextCalled, false, 'overflow handler should not give up via next() after rebasing');
    assert.deepEqual(outcome, { kind: 'retry' });
    assert.ok((h.session.surface.replaceGeneration ?? 0) > genBefore, 'context-overflow compaction should commit');

    const rawAfter = await h.engine._measure(h.session);
    const effAfter = h.engine._effectiveMeasurement(h.session, rawAfter, h.agent);
    const specAfter = await h.engine._resolveSpec(h.agent, effAfter, undefined, { preferRequestHeader: true });
    assert.ok(
      rawAfter.totalTokens >= specAfter.messageBudgetTokens,
      `expected raw gross total (${rawAfter.totalTokens}) to remain >= budget (${specAfter.messageBudgetTokens})`,
    );
    assert.ok(
      effAfter.totalTokens < specAfter.messageBudgetTokens,
      `expected effective total (${effAfter.totalTokens}) to fall < budget (${specAfter.messageBudgetTokens})`,
    );
  } finally {
    await h.cleanup();
  }
});

await test('case-13-span-commit-updates-progress-currentTokens-with-effective-capacity', async () => {
  const h = await createStaleAnchorHarness({
    windowTokens: 200000,
    maxTokens: 32000,
    anchorUsageTotal: 290000,
    anchorSurfaceTokens: 110000,
    extraConfig: {
      preserveRecentMessages: 1,
      preserveRecentUserTokens: 20,
    },
  });
  try {
    const uBig = h.session.append(
      'user/message',
      { content: [{ type: 'text', text: 'Inspect high-resolution architecture screenshots and summarize findings. '.repeat(250) }] },
      { surfaceOp: 'append' },
    );
    const aBig = h.session.append(
      'assistant/message',
      {
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewed all architecture screenshots in detail.' }] },
        usage: { inputTokens: 289000, outputTokens: 1000, totalTokens: 290000 },
        _simAnchorSurfaceTokens: 110000,
      },
      { surfaceOp: 'append' },
    );
    h.session.append('turn/start', { turn: 2 });
    h.session.append(
      'user/message',
      { content: [{ type: 'text', text: 'Latest turn kept outside region.' }] },
      { surfaceOp: 'append' },
    );

    const trackedPatches = [];
    const origTrackUpdate = h.engine._trackUpdate.bind(h.engine);
    h.engine._trackUpdate = (s, patch, opts) => {
      if (s === h.session && patch && Object.hasOwn(patch, 'currentTokens')) {
        trackedPatches.push(patch.currentTokens);
      }
      return origTrackUpdate(s, patch, opts);
    };

    const res = await h.engine.compactRegion(
      h.firstUser.seq,
      aBig.seq,
      h.agent,
      new AbortController().signal,
    );
    assert.ok(res, 'expected compactRegion result');

    const rawAfter = await h.engine._measure(h.session);
    const effAfter = h.engine._effectiveMeasurement(h.session, rawAfter, h.agent);
    assert.ok(rawAfter.totalTokens > 150000, `expected raw gross total > 150k, got ${rawAfter.totalTokens}`);
    assert.ok(effAfter.totalTokens < 20000, `expected effective total < 20k, got ${effAfter.totalTokens}`);

    assert.equal(h.engine._lastTotal.get(h.session), effAfter.totalTokens);
    assert.ok(trackedPatches.length > 0, 'expected finalizeCommittedSpan to emit currentTokens update');
    assert.equal(trackedPatches.at(-1), effAfter.totalTokens);
  } finally {
    await h.cleanup();
  }
});

console.log(JSON.stringify(results, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
