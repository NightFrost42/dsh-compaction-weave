import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decorateCompactCommand } from '../lib/command-compact.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import {
  FailureDiagnostics,
  diagnosticContext,
  failureExplanation,
  sanitizeCompactionTelemetry,
  sanitizeWindowLookupFailure,
} from '../lib/failure-diagnostics.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { capacityLimit, resolveSummaryCapacity } from '../lib/summary-budget.js';
import { SessionStateStore } from '../lib/state.js';
import { lockWindow, lookupProviderWindow, resetWindowCache, resolveScaledReservedCompletionTokens } from '../lib/window.js';

const testBaseRoot = process.env.WEAVE_TEST_ROOT ?? tmpdir();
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

function validV2Summary(rule = 'Preserve invariants.', body = 'Completed check cleanly.') {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  return headings
    .map((h, i) => {
      if (i === 0) return `${h}\n${rule}`;
      if (i === 1) return `${h}\n${body}`;
      if (i === 3) return `${h}\n[filled by engine]`;
      return `${h}\nContinue safely.`;
    })
    .join('\n\n');
}

function makeSessionHarness(root, { provider = 'p', model = 'm', resolveModelInfo = async () => ({}), extraConfig = {}, logs = [] } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
  const session = {
    id: `i36-${randomUUID()}`,
    surface,
    get seq() { return events.length; },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider, model, maxTokens: 4096 }, tools: [] }),
    toolHistory: () => [],
    deriveEventMessage(e) {
      if (!e) return undefined;
      if (e.type === 'system/message') return e.data?.message;
      if (e.type === 'assistant/message') return e.data?.message;
      if (e.type === 'user/message') return e.data;
      return undefined;
    },
    append(type, data, options = {}) {
      const ev = { seq: events.length, time: Date.now(), type, data };
      events.push(ev);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const a = surface.nodes.indexOf(op.startSeq);
        const b = surface.nodes.indexOf(op.endSeq);
        surface.nodes.splice(a, b - a + 1, ev.seq);
        surface.replaceGeneration += 1;
      } else if (op === 'append') {
        surface.nodes.push(ev.seq);
      }
      return ev;
    },
  };
  session.append('turn/start', { turn: 1 });
  const add = (role, text, kind) =>
    session.append(
      `${role}/message`,
      role === 'user'
        ? { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: kind ?? 'user' } }
        : { message: { id: randomUUID(), role, content: [{ type: 'text', text }], source: { kind: kind ?? (role === 'system' ? 'system-prompt' : 'model') } } },
      { surfaceOp: 'append' },
    );

  const measure = () => {
    const nodes = surface.nodes.map((seq) => ({
      seq,
      tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
    }));
    return { nodes, totalTokens: nodes.reduce((a, b) => a + b.tokens, 0) };
  };

  let preStep;
  const engine = new WeaveCompactionEngine(
    {
      on(event, fn) { if (event === 'agent/pre-step') preStep = fn; },
      provide() {},
      logger: {
        info: (m) => logs.push({ level: 'info', msg: String(m) }),
        warn: (m) => logs.push({ level: 'warn', msg: String(m) }),
        error: (m) => logs.push({ level: 'error', msg: String(m) }),
      },
      sessions: { async flush() {} },
      tokenMeter: { measure },
      llm: {
        ...(resolveModelInfo ? { resolveModelInfo } : {}),
        async *stream() {
          yield { type: 'text-delta', text: validV2Summary() };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    },
    resolveConfig({
      archiveDir: join(root, 'archive'),
      language: 'en',
      sessionMemoryMode: 'off',
      preserveRecentMessages: 1,
      ...extraConfig,
    }).config,
  );
  engine.historyToolsAvailable = true;
  const agent = { session, options: { provider, model, maxTokens: 4096 }, runMaintenance: (fn) => fn(new AbortController().signal) };
  return { engine, session, agent, add, measure, logs, preStep };
}

// ── 1. windowProviderMap Key Sanitization & Slash-Safe Lookup ────────────────

await test('windowProviderMap-sanitizes-invalid-keys-and-handles-slash-routes', () => {
  const { config } = resolveConfig({
    windowProviderMap: {
      '': 128000,
      '*': 128000,
      '*/*': 128000,
      '/*': 128000,
      '*/model': 128000,
      'anthropic/claude-*': 128000,
      ' p/m ': 128000,
      provider: 128000,
      'p//': 128000,
      '/m': 128000,
      'p/': 128000,
      'openrouter//*': 128000,
      'anthropic/*': 200_000,
      'anthropic/claude-opus-4': 1_000_000,
      'openrouter/us/*': 256_000,
      'openrouter/us/model': 512_000,
    },
  });

  const keys = Object.keys(config.windowProviderMap).sort();
  assert.deepEqual(keys, ['anthropic/*', 'anthropic/claude-opus-4', 'openrouter/us/*', 'openrouter/us/model']);

  // Direct invalid key passed to lookupProviderWindow cannot match wildcard or masquerade as config
  assert.equal(lookupProviderWindow({ '*': 999_999, '*/*': 999_999, 'anthropic/claude-*': 999_999 }, 'anthropic', 'claude-sonnet'), null);

  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'anthropic', 'claude-opus-4'), {
    value: 1_000_000,
    matchKind: 'exact',
  });
  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'anthropic', 'claude-sonnet'), {
    value: 200_000,
    matchKind: 'provider-wildcard',
  });
  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'openrouter/us', 'model'), {
    value: 512_000,
    matchKind: 'exact',
  });
  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'openrouter', 'us/model'), {
    value: 512_000,
    matchKind: 'exact',
  });
  assert.deepEqual(lookupProviderWindow(config.windowProviderMap, 'openrouter/us', 'other'), {
    value: 256_000,
    matchKind: 'provider-wildcard',
  });
});

// ── 2. Tiered Priority & Conservative Safety Min (ADR 2) ─────────────────────

await test('lockWindow-and-summary-capacity-tier-priority-and-conservative-min', async () => {
  resetWindowCache();
  // Case 1: provider/*: 1M + adapter: 128k -> window = 128k, safetyWindow = 128k, source = 'adapter' (must not inflate to 1M)
  const map1M = resolveConfig({ windowProviderMap: { 'acme/*': 1_000_000 } }).config.windowProviderMap;
  const r1 = lockWindow({
    session: { id: 'i36-r1' },
    provider: 'acme',
    model: 'mini-128k',
    adapterWindow: 128_000,
    providerMap: map1M,
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(r1.window, 128_000);
  assert.equal(r1.safetyWindow, 128_000);
  assert.equal(r1.source, 'adapter');

  // Case 2: provider/*: 200k + adapter: 1M -> safetyWindow = 200k (tightens inflated adapter)
  const map200k = resolveConfig({ windowProviderMap: { 'acme/*': 200_000 } }).config.windowProviderMap;
  const r2 = lockWindow({
    session: { id: 'i36-r2' },
    provider: 'acme',
    model: 'proxy-inflated',
    adapterWindow: 1_000_000,
    providerMap: map200k,
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(r2.window, 1_000_000);
  assert.equal(r2.safetyWindow, 200_000);
  assert.equal(r2.source, 'adapter');

  // Case 3: provider/*: 128k + provider/big: 1M + adapter: undefined -> window = 1M, safetyWindow = 1M (exact beats wildcard)
  const mapBoth = resolveConfig({ windowProviderMap: { 'acme/*': 128_000, 'acme/big': 1_000_000 } }).config.windowProviderMap;
  const r3 = lockWindow({
    session: { id: 'i36-r3' },
    provider: 'acme',
    model: 'big',
    adapterWindow: undefined,
    providerMap: mapBoth,
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(r3.window, 1_000_000);
  assert.equal(r3.safetyWindow, 1_000_000);
  assert.equal(r3.source, 'config');

  // Case 4: provider/*: 1M + adapter: undefined -> window = 1M, safetyWindow = 1M, source = 'config' & zero missing-window
  const r4 = lockWindow({
    session: { id: 'i36-r4' },
    provider: 'acme',
    model: 'custom-1m',
    adapterWindow: undefined,
    providerMap: map1M,
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(r4.window, 1_000_000);
  assert.equal(r4.safetyWindow, 1_000_000);
  assert.equal(r4.source, 'config');

  const capWildcard = await resolveSummaryCapacity(
    { llm: { resolveModelInfo: async () => ({}) } },
    { targets: [{ provider: 'acme', model: 'custom-1m' }] },
    resolveConfig({ windowProviderMap: { 'acme/*': 1_000_000 } }).config,
  );
  assert.equal(capWildcard.targets[0].window, 1_000_000);
  assert.equal(capWildcard.targets[0].source, 'target-metadata/config');
  assert.equal(capWildcard.windowLookupFailure, undefined);
});

for (const [key, cap, budget, headerMax] of [
  ['p/m', 196608, 148608], ['p/m', 200000, 151172], ['p/m', 196608, 148608, 256000], ['p/*', 200000, 151172],
]) {
  await test(`mapped-reserve-${key}-${cap}-${headerMax ? 'header' : 'default'}-survives-reopen`, async () => {
    const root = await mkdtemp(join(testBaseRoot, 'weave-mapped-reserve-'));
    const open = () => {
      const h = makeSessionHarness(root, {
        resolveModelInfo: async () => ({ contextWindow: 1048576, defaultMaxTokens: headerMax ? 8192 : 256000 }),
        extraConfig: { windowProviderMap: { [key]: cap }, manualRetainTokens: 0 },
      });
      h.session.requestHeader = () => ({ config: { provider: 'p', model: 'm', maxTokens: headerMax } });
      return h;
    };
    let h = open();
    try {
      const id = h.session.id;
      for (const reopened of [false, true]) {
        if (reopened) {
          h.engine.dispose();
          resetWindowCache();
          h = open();
          h.session.id = id;
          assert.equal(h.engine.sessionState.read(id).window.byRoute['p/m'].safetyWindow, cap);
        }
        await h.engine._preStepCache.run({ measures: new Map(), specs: new Map() }, async () => {
          const resolve = (budgetOnly) => h.engine._resolveSpec(h.agent, h.measure(), undefined, { budgetOnly });
          if (reopened) assert.equal((await resolve(true)).messageBudgetTokens, budget);
          const spec = await resolve(false);
          assert.equal(spec.windowSource, reopened ? 'locked' : key === 'p/*' ? 'adapter' : 'config');
          assert.equal(spec.messageBudgetTokens, budget);
          assert.equal(spec.thresholdTokens, budget - 33000);
          assert.equal((await resolve(true)).messageBudgetTokens, budget);
          assert.equal(await resolve(false), spec);
        });
        assert.equal(h.logs.filter(l => l.level === 'info' && l.msg.includes('reservedCompletionTokens')).length, 1);
      }
      const input = { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello' }] };
      const entered = await h.preStep({ agent: h.agent, signal: new AbortController().signal, messages: [input] }, async () => true);
      assert.equal(entered, true);
      h.add('system', 'System prompt.');
      h.add('user', 'Preserve invariants.');
      h.add('assistant', 'Detailed analysis block. '.repeat(400));
      h.add('user', 'Tail check.');
      h.session.append('turn/end', { turn: 1 });
      const cmd = decorateCompactCommand({ name: 'compact', async handler(inv) {
        const result = await h.engine.compactNow(inv.agent, inv.signal, inv.commandId);
        assert.ok(result?.shadowedSeqs?.length);
        return { kind: 'success', text: 'Compaction completed.' };
      } }, h.engine);
      const receipt = await cmd.handler({ rawInput: '/compact', agent: h.agent, signal: new AbortController().signal, commandId: 'cmd-cap' });
      assert.equal(receipt.kind, 'success', receipt.text);
      assert.ok(h.session.surface.replaceGeneration > 0);
      assert.equal(h.session.requestHeader().config.maxTokens, headerMax);
      assert.equal(h.logs.filter(l => l.level === 'info' && l.msg.includes('reservedCompletionTokens')).length, 1);
    } finally {
      h.engine.dispose();
      resetWindowCache();
      await rm(root, { recursive: true, force: true });
    }
  });
}

await test('mapped-reserve-never-hides-unknown-or-impossible-physical-budgets', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-invalid-reserve-'));
  try {
    for (const [contextWindow, defaultMaxTokens, cap] of [
      [4096, 8192], [4096, 8192, 2048], [256000, 256000, 196608],
      [undefined, 256000], [undefined, 256000, 196608],
    ]) {
      const h = makeSessionHarness(root, {
        resolveModelInfo: async () => ({ contextWindow, defaultMaxTokens }),
        extraConfig: { windowFallback: 196608, windowProviderMap: cap ? { 'p/m': cap } : {} },
      });
      h.session.requestHeader = () => ({ config: { provider: 'p', model: 'm' } });
      await assert.rejects(h.engine._resolveSpec(h.agent, null), {
        code: 'COMPACTION_INVALID_BUDGET', reservedCompletionTokens: defaultMaxTokens,
      });
      await assert.rejects(h.engine._resolveSpec(h.agent, null, undefined, { budgetOnly: true }), {
        code: 'COMPACTION_REQUEST_BUDGET_EXCEEDED',
      });
      h.engine.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('mapped reserve grows monotonically in both inputs and leaves room for messages', () => {
  const scale = (rawReserved, safetyWindow, adapterWindow = 1000000) =>
    resolveScaledReservedCompletionTokens({ rawReserved, safetyWindow, adapterWindow, matchedMap: { value: safetyWindow } });
  for (const safety of [1, 2, 4096, 200000, 600000, 999999]) {
    let previous = 0;
    for (const raw of [1, 8192, 65536, 99999, 100000, 100001, 131072, 299999, 300000, 300001, 700000, 999999]) {
      const scaled = scale(raw, safety);
      assert.ok(previous <= scaled && scaled <= raw && safety - scaled >= 1);
      previous = scaled;
    }
  }
  for (const raw of [1, 63, 128, 255]) {
    let previous = 0;
    for (let safety = 1; safety <= 256; safety++) {
      const scaled = scale(raw, safety, 256);
      assert.ok(scaled >= previous && scaled <= previous + 1);
      previous = scaled;
    }
    assert.equal(previous, raw);
  }
  assert.deepEqual([299999, 300000, 300001].map(raw => scale(raw, 600000)), [179999, 180000, 180000]);
  assert.deepEqual([999999, 1000000].map(safety => scale(700000, safety)), [699999, 700000]);
  assert.equal(scale(9000, 96000), 864);
  assert.equal(scale(500000001, 499999999, 1000000000), 249999999);
  assert.equal(scale(10.9, 96, 100), 10);
  assert.equal(scale(90, 96.8, 100), 87);
  assert.equal(scale(50, 96, 100.5), 47);
  for (const safety of [NaN, Infinity, -Infinity, 0, -1, undefined]) {
    assert.equal(scale(9000, safety), 9000);
  }
});

await test('reserve scaling requires an active cap and a physically valid reserve', () => {
  const route = { adapterWindow: 1000000, safetyWindow: 200000, rawReserved: 128000, matchedMap: { value: 200000 } };
  for (const change of [
    { matchedMap: null }, { matchedMap: { value: 300000 } }, { adapterWindow: NaN }, { adapterWindow: Infinity },
    { adapterWindow: 200000 }, { adapterWindow: 180000 },
    ...[0, -1, NaN, Infinity, 1000000, 1000001].map(rawReserved => ({ rawReserved })),
  ]) {
    const input = { ...route, ...change };
    assert.equal(resolveScaledReservedCompletionTokens(input), input.rawReserved);
  }
});

await test('unmapped hard reserves stay unchanged and mapped reserves scale on both sides of half', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-reserve-baseline-'));
  try {
    for (const [contextWindow, defaultMaxTokens, budget, threshold, cap, largeWindowSoftCapTokens] of [
      [128000, 8192, 119808, 86808], [200000, 8192, 191808, 158808],
      [1048576, 8192, 1040384, 838860, undefined, 0], [1048576, 256000, 792576, 759576, undefined, 0],
      [1048576, 8192, 1040384, 480000], [1048576, 256000, 792576, 420516],
      [1048576, 100000, 180927, 147927, 200000], [1048576, 100001, 180927, 147927, 200000],
      [1000000, 100000, 180000, 147000, 200000], [1000000, 100001, 180000, 147000, 200000],
      [1000000, 256000, 148800, 115800, 200000], [1000000, 384000, 123200, 90200, 200000],
      [1000000, 700000, 60000, 45000, 200000],
      [200000, 120000, 80000, 56500, 200000],
    ]) {
      const h = makeSessionHarness(root, {
        resolveModelInfo: async () => ({ contextWindow, defaultMaxTokens }),
        extraConfig: { largeWindowSoftCapTokens, windowProviderMap: cap ? { 'p/m': cap } : {} },
      });
      h.session.requestHeader = () => ({ config: { provider: 'p', model: 'm' } });
      const spec = await h.engine._resolveSpec(h.agent, null);
      assert.equal(spec.messageBudgetTokens, budget);
      assert.equal(spec.thresholdTokens, threshold);
      h.engine.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── 3. missing-window First-Class Status, Zero-Noise on Match & Guidance Text ─

await test('missing-window-surfaces-on-fallback-only-and-cites-cordis-patch', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-i36-missing-'));
  try {
    // 3A. resolveModelInfo returns {} with no mapping -> missing-window on both session-window and summary-capacity
    const hFallback = makeSessionHarness(root, { provider: 'custom', model: 'unknown-x', resolveModelInfo: async () => ({}) });
    const traceEvents = [];
    const specFallback = await withStageTraceContext(
      { enabled: true, onEvent: (e) => traceEvents.push(e) },
      () => hFallback.engine._resolveSpec(hFallback.agent, null, new AbortController().signal),
    );
    assert.equal(specFallback.windowSource, 'fallback');
    assert.equal(specFallback.windowLookupFailure?.reason, 'missing-window');
    assert.equal(specFallback.windowLookupFailure?.source, 'session-window');
    assert.equal(specFallback.windowLookupFailure?.usedFallback, true);
    assert.equal(hFallback.engine._diagnosticContext(hFallback.agent).windowLookupFailure?.reason, 'missing-window');

    const rwTrace = traceEvents.find((e) => e.stage === 'resolveWindow');
    assert.ok(rwTrace);
    assert.equal(rwTrace.windowSource, 'fallback');
    assert.equal(rwTrace.windowLookupReason, 'missing-window');
    assert.equal(rwTrace.fallbackWindow, 200_000);

    const capMissingWin = await resolveSummaryCapacity(
      { llm: { resolveModelInfo: async () => ({}) } },
      { targets: [{ provider: 'custom', model: 'unknown-x' }] },
      resolveConfig({}).config,
    );
    assert.equal(capMissingWin.targets[0].source, 'configured-fallback');
    assert.equal(capMissingWin.windowLookupFailure?.reason, 'missing-window');
    assert.equal(capMissingWin.windowLookupFailure?.source, 'summary-capacity');
    assert.equal(capMissingWin.windowLookupFailure?.usedFallback, true);

    const msgCap = failureExplanation(
      Object.assign(new Error('too big'), { code: 'CONTEXT_WINDOW_EXCEEDED', localCapacityRejection: true, windowLookupFailure: capMissingWin.windowLookupFailure }),
    );
    assert.match(msgCap, /missing-window/);
    assert.match(msgCap, /windowProviderMap/);
    assert.doesNotMatch(msgCap, /在设置中通过/);

    const sanitizedMissing = sanitizeWindowLookupFailure({
      reason: 'missing-window',
      provider: 'custom',
      model: 'unknown-x',
      fallbackWindow: 200_000,
      source: 'session-window',
      usedFallback: true,
    });
    assert.equal(sanitizedMissing?.reason, 'missing-window');

    // 3B. provider/* hit -> zero missing-window noise
    const hMapped = makeSessionHarness(root, {
      provider: 'custom',
      model: 'unknown-x',
      resolveModelInfo: async () => ({}),
      extraConfig: { archiveDir: join(root, 'arch-mapped'), windowProviderMap: { 'custom/*': 128_000 } },
    });
    const specMapped = await hMapped.engine._resolveSpec(hMapped.agent, null, new AbortController().signal);
    assert.equal(specMapped.windowSource, 'config');
    assert.equal(specMapped.lockedWindow, 128_000);
    assert.equal(specMapped.windowLookupFailure, undefined);
    assert.equal(hMapped.engine._diagnosticContext(hMapped.agent).windowLookupFailure, undefined);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── 4. budgetOnly Pre-Step Cache Regression ──────────────────────────────────

await test('budgetOnly-cache-hit-preserves-_lastWindowLookupFailure', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-i36-cachebug-'));
  try {
    const h = makeSessionHarness(root, { provider: 'custom', model: 'no-meta', resolveModelInfo: async () => ({}) });
    h.add('system', 'Sys.');
    h.add('user', 'Hello');
    const measured = h.measure();

    await h.engine._preStepCache.run({ measures: new Map(), specs: new Map() }, async () => {
      const full = await h.engine._resolveSpec(h.agent, measured, new AbortController().signal, { budgetOnly: false });
      assert.equal(full.windowLookupFailure?.reason, 'missing-window');
      assert.equal(h.engine._lastWindowLookupFailure?.get(h.session)?.reason, 'missing-window');

      const budget = await h.engine._resolveSpec(h.agent, measured, new AbortController().signal, { budgetOnly: true });
      assert.equal(budget.windowLookupFailure?.reason, 'missing-window');
      assert.equal(
        h.engine._lastWindowLookupFailure?.get(h.session)?.reason,
        'missing-window',
        'budgetOnly cache hit after fullSpec must not delete _lastWindowLookupFailure',
      );
    });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── 5. Tier 2 Bounded Dedup Log & /compact Fallback Receipt Footnote ─────────

await test('dedup-fallback-log-and-compact-receipt-footnote', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-i36-tier2-'));
  try {
    const h = makeSessionHarness(root, { provider: 'custom', model: 'unknown-m', resolveModelInfo: async () => ({}), extraConfig: { manualRetainTokens: 0 } });
    h.add('system', 'System prompt.');
    h.add('user', 'Preserve invariants.');
    h.add('assistant', 'Detailed analysis block. '.repeat(400));
    h.add('user', 'Tail check.');
    h.session.append('turn/end', { turn: 1 });

    // Repeated _resolveSpec on same session+route emits only 1 fallback warning
    await h.engine._resolveSpec(h.agent, null, new AbortController().signal);
    await h.engine._resolveSpec(h.agent, null, new AbortController().signal);
    const fbLogs = h.logs.filter((l) => l.msg.includes('using fallbackWindow=200000'));
    assert.equal(fbLogs.length, 1);

    // Bounded set caps at 256 across many routes
    for (let i = 0; i < 300; i += 1) {
      const sTmp = { ...h.session, id: `s-${i}` };
      await h.engine._resolveSpec({ ...h.agent, session: sTmp, options: { provider: 'custom', model: `m-${i}`, maxTokens: 4096 } }, null, new AbortController().signal);
    }
    assert.ok(h.engine._loggedFallbackWindowRoutes.size <= 256, `expected <=256 bounded entries, got ${h.engine._loggedFallbackWindowRoutes.size}`);

    // /compact manual receipt appends brief fallback footnote ONLY on fallback window
    const decorated = decorateCompactCommand(
      {
        name: 'compact',
        handler: async (inv) => {
          await h.engine.compactNow(inv.agent, inv.signal, inv.commandId);
          return { kind: 'success', text: 'Compaction completed.' };
        },
      },
      h.engine,
    );
    const fallbackRes = await decorated.handler({ agent: h.agent, signal: new AbortController().signal, commandId: 'cmd-fb' });
    assert.equal(fallbackRes.kind, 'success', fallbackRes.text);
    assert.match(fallbackRes.text, /window source: fallback 200000|窗口来源：回退上限 200000/);
    assert.match(fallbackRes.text, /cordis\.patch\.yml/);

    // Known adapter window produces ZERO fallback footnote and ZERO windowSource telemetry
    assert.equal(sanitizeCompactionTelemetry({ stagePath: 's2-llm', windowSource: 'adapter', fallbackWindow: 200000 }).windowSource, undefined);

    const hKnown = makeSessionHarness(root, {
      provider: 'known',
      model: 'm-128k',
      resolveModelInfo: async () => ({ contextWindow: 128_000 }),
      extraConfig: { archiveDir: join(root, 'arch-known'), manualRetainTokens: 0 },
    });
    hKnown.add('system', 'System prompt.');
    hKnown.add('user', 'Preserve invariants.');
    hKnown.add('assistant', 'Detailed analysis block. '.repeat(400));
    hKnown.add('user', 'Tail check.');
    hKnown.session.append('turn/end', { turn: 1 });
    const decoratedKnown = decorateCompactCommand(
      {
        name: 'compact',
        handler: async (inv) => {
          await hKnown.engine.compactNow(inv.agent, inv.signal, inv.commandId);
          return { kind: 'success', text: 'Compaction completed.' };
        },
      },
      hKnown.engine,
    );
    const knownRes = await decoratedKnown.handler({ agent: hKnown.agent, signal: new AbortController().signal, commandId: 'cmd-known' });
    assert.equal(knownRes.kind, 'success', knownRes.text);
    assert.doesNotMatch(knownRes.text, /回退上限/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── 6. Multi-Target Primary-Target Isolation (ADR 4) ─────────────────────────

await test('multi-target-backup-fallback-never-pollutes-primary-diagnostics-or-singleTarget', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-i36-adr4-'));
  try {
    const cfg = resolveConfig({}).config;
    const chain = {
      targets: [
        { provider: 'big', model: 'primary-1m' },
        { provider: 'backup', model: 'unknown-backup' },
      ],
    };
    const ctx = {
      llm: {
        resolveModelInfo: async (provider, model) => {
          if (provider === 'big' && model === 'primary-1m') return { contextWindow: 1_000_000 };
          throw Object.assign(new Error('backup lookup failed'), { code: 'UNKNOWN_MODEL' });
        },
      },
    };

    // singleTarget: true resolves ONLY primary -> 1M capacity, zero lookup failure
    const singleCap = await resolveSummaryCapacity(ctx, chain, cfg, undefined, { singleTarget: true });
    assert.equal(singleCap.targets.length, 1);
    assert.equal(singleCap.targets[0].window, 1_000_000);
    assert.equal(singleCap.windowLookupFailure, undefined);
    assert.ok(capacityLimit(singleCap) > 400_000);

    // Explicit multi-target API still resolves backup in targets[1] WITHOUT polluting capacity.windowLookupFailure or FailureDiagnostics scope
    const diag = new FailureDiagnostics(join(root, 'diag'));
    const session = { id: 'adr4-sess' };
    await assert.rejects(
      diag.run(session, { trigger: 'manual', reportContext: diagnosticContext({ session, options: { provider: 'big', model: 'primary-1m' } }, cfg) }, async () => {
        const multiCap = await resolveSummaryCapacity(ctx, chain, cfg, undefined, { singleTarget: false });
        assert.equal(multiCap.targets.length, 2);
        assert.equal(multiCap.targets[0].window, 1_000_000);
        assert.equal(multiCap.targets[1].window, 200_000);
        assert.equal(multiCap.targets[1].windowLookupFailure?.code, 'UNKNOWN_MODEL');
        assert.equal(multiCap.windowLookupFailure, undefined, 'secondary target fallback must not set primary windowLookupFailure');
        throw Object.assign(new Error('force log write'), { code: 'UNKNOWN' });
      }),
      { code: 'UNKNOWN', message: 'force log write' },
    );
    const diagFiles = await (await import('node:fs/promises')).readdir(diag.root);
    const log = JSON.parse(await readFile(join(diag.root, diagFiles.find((f) => f.endsWith('.json'))), 'utf8'));
    assert.equal(log.context.windowLookupFailure, undefined, 'backup target lookup failure must not pollute global diagnostic context');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await test('issue73-exact-window-map-lifts-legacy-and-small-locked-safetyWindow-and-persists-across-restarts', async () => {
  resetWindowCache();
  const root = await mkdtemp(join(testBaseRoot, 'weave-i73-'));
  try {
    const store = new SessionStateStore(join(root, 'state'));

    // (a) Legacy 0.8.16 / 0.8.20 record without mappedWindow: window=1M, safetyWindow=524288
    const legacySid = 'i73-legacy-' + randomUUID();
    const legacyPersisted = {
      window: 1_000_000,
      firstResolved: 1_000_000,
      safetyWindow: 524_288,
      source: 'locked',
      trusted: true,
      provider: 'acme',
      model: 'big-1m',
    };
    const liftedLegacy = lockWindow({
      session: { id: legacySid },
      persisted: legacyPersisted,
      provider: 'acme',
      model: 'big-1m',
      adapterWindow: 1_000_000,
      providerMap: { 'acme/big-1m': 1_000_000 },
      fallback: 200_000,
      clampMin: 65536,
    });
    assert.equal(liftedLegacy.safetyWindow, 1_000_000);
    assert.equal(liftedLegacy.window, 1_000_000);
    assert.equal(liftedLegacy.firstResolved, 1_000_000);
    assert.equal(liftedLegacy.source, 'locked');

    // (b) Session initially locked with window=524288, safetyWindow=524288 (adapter unavailable)
    const smallSid = 'i73-small-' + randomUUID();
    const initialSmall = lockWindow({
      session: { id: smallSid },
      provider: 'acme',
      model: 'big-1m',
      adapterWindow: undefined,
      providerMap: { 'acme/big-1m': 524_288 },
      fallback: 200_000,
      clampMin: 65536,
    });
    assert.equal(initialSmall.window, 524_288);
    assert.equal(initialSmall.safetyWindow, 524_288);
    store.update(smallSid, (s) => ({ ...s, window: initialSmall }));

    // Restart with bumped exact windowProviderMap -> safetyWindow & window/firstResolved lift cleanly to 1M
    resetWindowCache();
    const persistedBeforeBump = store.read(smallSid).window;
    const liftedSmall = lockWindow({
      session: { id: smallSid },
      persisted: persistedBeforeBump,
      provider: 'acme',
      model: 'big-1m',
      adapterWindow: undefined,
      providerMap: { 'acme/big-1m': 1_000_000 },
      fallback: 200_000,
      clampMin: 65536,
    });
    assert.equal(liftedSmall.safetyWindow, 1_000_000);
    assert.equal(liftedSmall.window, 1_000_000);
    assert.equal(liftedSmall.firstResolved, 1_000_000);
    assert.ok(liftedSmall.safetyWindow <= liftedSmall.window);
    assert.equal(liftedSmall.source, 'locked');
    store.update(smallSid, (s) => ({ ...s, window: liftedSmall }));

    // Reopen again after restart: persisted record passes validateWindowRecord and remains 1M
    resetWindowCache();
    const reopened = lockWindow({
      session: { id: smallSid },
      persisted: store.read(smallSid).window,
      provider: 'acme',
      model: 'big-1m',
      adapterWindow: 1_000_000,
      providerMap: { 'acme/big-1m': 1_000_000 },
      fallback: 200_000,
      clampMin: 65536,
    });
    assert.equal(reopened.safetyWindow, 1_000_000);
    assert.equal(reopened.window, 1_000_000);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

await test('issue73-physical-adapter-ceiling-and-q13-monotonicity-and-clear-exact-map', async () => {
  resetWindowCache();

  // (a) Over-configured exact map 1M against real 128k adapter must stay capped at 128k
  const s1 = { id: 'i73-cap-' + randomUUID() };
  const l1 = lockWindow({
    session: s1,
    provider: 'acme',
    model: 'mini',
    adapterWindow: 128_000,
    providerMap: { 'acme/mini': 524_288 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(l1.safetyWindow, 128_000);
  const l2 = lockWindow({
    session: s1,
    persisted: l1,
    provider: 'acme',
    model: 'mini',
    adapterWindow: 128_000,
    providerMap: { 'acme/mini': 1_000_000 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(l2.safetyWindow, 128_000, 'real adapter ceiling must constrain safetyWindow even when exact map is raised');
  assert.ok(l2.safetyWindow <= l2.window && l2.firstResolved === l2.window);

  // (b) Unchanged exact map must still obey Q13 monotonic tightening on adapter jitter
  const s2 = { id: 'i73-q13-' + randomUUID() };
  const q1 = lockWindow({
    session: s2,
    provider: 'acme',
    model: 'jit',
    adapterWindow: 524_288,
    providerMap: { 'acme/jit': 524_288 },
    fallback: 200_000,
    clampMin: 65536,
  });
  const q2 = lockWindow({
    session: s2,
    persisted: q1,
    provider: 'acme',
    model: 'jit',
    adapterWindow: 200_000,
    providerMap: { 'acme/jit': 524_288 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(q2.safetyWindow, 200_000);
  const q3 = lockWindow({
    session: s2,
    persisted: q2,
    provider: 'acme',
    model: 'jit',
    adapterWindow: 524_288,
    providerMap: { 'acme/jit': 524_288 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(q3.safetyWindow, 200_000, 'unchanged exact map must not bounce safetyWindow back up after tightening');

  // (c) Clearing an older small exact map does not clobber on untrusted timeout, and recovers on trusted adapter
  const s3 = { id: 'i73-clear-' + randomUUID() };
  const c1 = lockWindow({
    session: s3,
    provider: 'acme',
    model: 'clearable',
    adapterWindow: 1_000_000,
    providerMap: { 'acme/clearable': 524_288 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(c1.safetyWindow, 524_288);
  const cTimeout = lockWindow({
    session: s3,
    persisted: c1,
    provider: 'acme',
    model: 'clearable',
    adapterWindow: undefined,
    providerMap: {},
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(cTimeout.safetyWindow, 524_288, 'transient missing adapter must not downgrade or override with untrusted fallback');
  const cRecovered = lockWindow({
    session: s3,
    persisted: cTimeout,
    provider: 'acme',
    model: 'clearable',
    adapterWindow: 1_000_000,
    providerMap: {},
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(cRecovered.safetyWindow, 1_000_000, 'clearing old small exact map restores trusted adapter capacity');
  assert.equal(cRecovered.window, 1_000_000);
  assert.equal(cRecovered.firstResolved, 1_000_000);
  assert.equal('mappedWindow' in cRecovered, false);
});

await test('issue73-legacy-and-known-physical-ceiling-survive-adapter-failure-and-config-clear-recovers', async () => {
  resetWindowCache();

  // 1. Legacy record (window=1M, safetyWindow=128k, no mappedWindow/adapterCeiling) with exact 1M
  //    must NOT lift safetyWindow to 1M when adapter lookup fails (adapterWindow === undefined).
  const legacySmall = lockWindow({
    session: { id: 'i73-leg-ceil-' + randomUUID() },
    persisted: {
      window: 1_000_000,
      firstResolved: 1_000_000,
      safetyWindow: 128_000,
      source: 'locked',
      trusted: true,
      provider: 'acme',
      model: 'leg-small',
    },
    provider: 'acme',
    model: 'leg-small',
    adapterWindow: undefined,
    providerMap: { 'acme/leg-small': 1_000_000 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(legacySmall.safetyWindow, 128_000, 'legacy safetyWindow < window must stay pinned when adapter fails');

  // 2. Known physical 128k adapterCeiling remains enforced even after bumping exact map when adapter fails.
  const knownSid = 'i73-known-ceil-' + randomUUID();
  const knownFirst = lockWindow({
    session: { id: knownSid },
    provider: 'acme',
    model: 'known-mini',
    adapterWindow: 128_000,
    providerMap: { 'acme/known-mini': 524_288 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(knownFirst.adapterCeiling, 128_000);
  assert.equal(knownFirst.safetyWindow, 128_000);
  const knownAfterBump = lockWindow({
    session: { id: knownSid },
    persisted: knownFirst,
    provider: 'acme',
    model: 'known-mini',
    adapterWindow: undefined,
    providerMap: { 'acme/known-mini': 1_000_000 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(knownAfterBump.safetyWindow, 128_000, 'persisted adapterCeiling must constrain bumped exact map without live adapter');
  assert.equal(knownAfterBump.adapterCeiling, 128_000);

  // 3. Legacy source:'config' small record (no mappedWindow) recovers when cleared against 1M+ adapter.
  const legacyCleared = lockWindow({
    session: { id: 'i73-leg-cfg-clear-' + randomUUID() },
    persisted: {
      window: 524_288,
      firstResolved: 524_288,
      safetyWindow: 524_288,
      source: 'config',
      trusted: true,
      provider: 'acme',
      model: 'cfg-clear',
    },
    provider: 'acme',
    model: 'cfg-clear',
    adapterWindow: 1_048_576,
    providerMap: {},
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(legacyCleared.safetyWindow, 1_048_576);
  assert.equal(legacyCleared.window, 1_048_576);
  assert.equal(legacyCleared.firstResolved, 1_048_576);
  assert.equal(legacyCleared.source, 'locked');

  // 4. Legacy config record (window=1M, safetyWindow=128k) clearing exact map against wildcard 1M
  //    with adapterWindow === undefined must stay safely pinned at 128k.
  const legacyCfgWildcard = lockWindow({
    session: { id: 'i73-leg-cfg-wc-' + randomUUID() },
    persisted: {
      window: 1_000_000,
      firstResolved: 1_000_000,
      safetyWindow: 128_000,
      source: 'config',
      trusted: true,
      provider: 'acme',
      model: 'cfg-wc',
    },
    provider: 'acme',
    model: 'cfg-wc',
    adapterWindow: undefined,
    providerMap: { 'acme/*': 1_000_000 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(legacyCfgWildcard.safetyWindow, 128_000, 'cleared legacy config record with safetyWindow < window must not inflate on wildcard without adapter');

  // 5. Legacy adapter record (source:'adapter', window=128k, safetyWindow=128k, no adapterCeiling)
  //    must inherit physical ceiling 128k when an exact 1M map is added while adapter fails.
  const legacyAdapterPinned = lockWindow({
    session: { id: 'i73-leg-adp-' + randomUUID() },
    persisted: {
      window: 128_000,
      firstResolved: 128_000,
      safetyWindow: 128_000,
      source: 'adapter',
      trusted: true,
      provider: 'acme',
      model: 'adp-128',
    },
    provider: 'acme',
    model: 'adp-128',
    adapterWindow: undefined,
    providerMap: { 'acme/adp-128': 1_000_000 },
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(legacyAdapterPinned.safetyWindow, 128_000, 'legacy adapter record must inherit 128k ceiling against exact 1M map when adapter fails');
  assert.equal(legacyAdapterPinned.adapterCeiling, 128_000);

  // 6. Legacy config record (source:'config', window=196608, safetyWindow=196608) clearing exact map:
  //    transient adapterWindow === undefined preserves 196608 & 'config', then 1,048,576 adapter lifts cleanly.
  const clearSeqSid = 'i73-leg-cfg-retry-' + randomUUID();
  const afterTimeout = lockWindow({
    session: { id: clearSeqSid },
    persisted: {
      window: 196_608,
      firstResolved: 196_608,
      safetyWindow: 196_608,
      source: 'config',
      trusted: true,
      provider: 'acme',
      model: 'cfg-retry',
    },
    provider: 'acme',
    model: 'cfg-retry',
    adapterWindow: undefined,
    providerMap: {},
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(afterTimeout.safetyWindow, 196_608);
  assert.equal(afterTimeout.source, 'config');
  const afterRecover = lockWindow({
    session: { id: clearSeqSid },
    persisted: afterTimeout,
    provider: 'acme',
    model: 'cfg-retry',
    adapterWindow: 1_048_576,
    providerMap: {},
    fallback: 200_000,
    clampMin: 65536,
  });
  assert.equal(afterRecover.safetyWindow, 1_048_576);
  assert.equal(afterRecover.window, 1_048_576);
  assert.equal(afterRecover.firstResolved, 1_048_576);
  assert.equal(afterRecover.source, 'locked');
});

console.log(
  JSON.stringify(
    {
      passed: results.filter((r) => r.pass).length,
      failed: results.filter((r) => !r.pass).length,
      results,
    },
    null,
    2,
  ),
);
if (results.some((r) => !r.pass)) process.exitCode = 1;
