import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SummaryAssembler, approxTokens, blocksToText } from '../lib/meter.js';
import {
  applyEmptySummaryEffortDowngrade,
  buildReasoningEffortFallbackChain,
  getReasoningRouteHint,
  hasToolIsolationRoute,
  isReasoningExhaustedError,
  rememberReasoningRouteHint,
  rememberToolIsolationRoute,
  summarizeWithChain,
  summarizeWithTarget,
} from '../lib/summary.js';
import {
  assertSummaryCapacity,
  buildSummaryRequest,
  deriveRequestCapacityForMaxTokens,
  resolveSummaryCapacity,
  tokenRequestLimit,
} from '../lib/summary-budget.js';
import { flattenToolInputForIsolation } from '../lib/region.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { FailureDiagnostics, diagnosticFor, failureExplanation } from '../lib/failure-diagnostics.js';
import { memoryPolicyInstruction } from '../lib/memory-policy.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { resolveConfig } from '../lib/config.js';
import { RouteCacheHealthTracker } from '../lib/cache-health.js';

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

function validV2Summary(body = 'Summarized prior steps cleanly.') {
  const headings = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
  return headings
    .map((h, i) => {
      if (i === 0) return `${h}\nKeep existing session constraints.`;
      if (i === 1) return `${h}\n${body}`;
      if (i === 3) return `${h}\n[filled by engine]`;
      return `${h}\nProceed carefully.`;
    })
    .join('\n\n');
}

function makeChainArgs({ stream, resolveModelInfo, extraOptions = {}, extraInput = {}, toolHistory = () => [{ id: 'hist-1' }] } = {}) {
  const calls = [];
  const llm = {
    ...(resolveModelInfo ? { resolveModelInfo } : {}),
    async *stream(req) {
      calls.push(req);
      yield* stream(req, calls.length);
    },
  };
  return {
    calls,
    llm,
    args: {
      ctx: { llm },
      agent: { session: { id: `sess-${randomUUID()}`, toolHistory } },
      input: {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Initial constraint: never mutate ledger rows.' }] }],
        ...extraInput,
      },
      chain: { targets: [{ provider: 'p', model: 'm' }], source: 'session' },
      options: {
        maxTokens: 8192,
        timeoutMs: 120000,
        language: 'en',
        retryCount: 2,
        retryDelayMs: 0,
        summaryReasoningEffort: 'auto',
        primary: { provider: 'p', model: 'm', reasoningEffort: 'low' },
        ...extraOptions,
      },
      signal: new AbortController().signal,
    },
  };
}

await test('SummaryAssembler-block-end-no-double-count-finish-usage-and-tool-call', async () => {
  // 1) deltas + identical block-end must NOT double count reasoningChars
  const a1 = new SummaryAssembler();
  a1.push({ type: 'reasoning-delta', index: 0, text: 'x'.repeat(300) });
  a1.push({ type: 'reasoning-delta', index: 0, text: 'y'.repeat(200) });
  const endChange = a1.push({
    type: 'block-end',
    index: 0,
    block: { type: 'reasoning', text: 'x'.repeat(300) + 'y'.repeat(200) },
  });
  assert.equal(a1.reasoningChars, 500, 'identical block-end text must not double count deltas');
  assert.equal(endChange.reasoningChanged, false);

  // 2) block-end-only reasoning/thinking block still counts full length
  const a2 = new SummaryAssembler();
  a2.push({ type: 'block-start', index: 0, blockType: 'thinking' });
  const c2 = a2.push({ type: 'block-end', index: 0, block: { type: 'thinking', thinking: 'z'.repeat(420) } });
  assert.equal(c2.reasoningChanged, true);
  assert.equal(a2.reasoningChars, 420);

  // 3) usage + finish.usage merge cleanly
  a2.push({ type: 'usage', usage: { inputTokens: 200, outputTokens: 10 } });
  a2.push({ type: 'finish', kind: 'stop', usage: { reasoning_tokens: 1500, cache_read_input_tokens: 80 } });
  assert.equal(a2.usage.inputTokens, 200);
  assert.equal(a2.usage.outputTokens, 10);
  assert.equal(a2.usage.reasoningTokens, 1500);
  assert.equal(a2.usage.cacheReadTokens, 80);

  // 4) tool call without visible text throws SUMMARY_TOOL_CALL in throwIfFailed() before completed=true
  for (const variant of [
    [{ type: 'block-start', index: 0, blockType: 'tool-call' }, { type: 'finish', kind: 'stop' }],
    [{ type: 'tool-call-delta', index: 0, delta: '{}' }, { type: 'finish', kind: 'tool-calls' }],
    [{ type: 'reasoning-delta', index: 0, text: 'pondering tool' }, { type: 'block-end', index: 1, block: { type: 'tool_use', name: 'bash' } }, { type: 'finish', kind: 'tool_use' }],
  ]) {
    const at = new SummaryAssembler();
    for (const ch of variant) at.push(ch);
    assert.equal(at.sawToolCall, true);
    assert.throws(() => at.throwIfFailed(), (err) => err?.code === 'SUMMARY_TOOL_CALL');
  }
});

await test('all-noncancel-non4xx-exits-attach-telemetry-while-cancel-and-4xx-do-not', async () => {
  const exitCases = [
    {
      name: 'EMPTY_SUMMARY',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4200) };
        yield { type: 'finish', kind: 'stop', usage: { reasoningTokens: 1100 } };
      },
      expectedCode: 'EMPTY_SUMMARY',
    },
    {
      name: 'PI_AI_ERROR',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4100) };
        yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'stream failed after thinking' } };
      },
      expectedCode: 'PI_AI_ERROR',
    },
    {
      name: 'STREAM_ERROR',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4100) };
        yield { type: 'finish', kind: 'error', failure: { code: 'STREAM_ERROR', message: 'broken stream' } };
      },
      expectedCode: 'STREAM_ERROR',
    },
    {
      name: 'MAX_TOKENS',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4100) };
        yield { type: 'finish', kind: 'max-tokens', usage: { reasoningTokens: 1200 } };
      },
      expectedCode: 'MAX_TOKENS',
    },
    {
      name: 'INCOMPLETE',
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4100) };
        yield { type: 'finish', kind: 'incomplete', failure: { code: 'INCOMPLETE', message: 'max-tokens hit' } };
      },
      expectedCode: 'INCOMPLETE',
    },
  ];

  for (const tc of exitCases) {
    const f = makeChainArgs({
      stream: tc.stream,
      extraOptions: { retryCount: 0 },
    });
    let err;
    try {
      await summarizeWithTarget({
        ctx: f.args.ctx,
        agent: f.args.agent,
        input: f.args.input,
        target: f.args.chain.targets[0],
        options: f.args.options,
        signal: f.args.signal,
      });
    } catch (e) {
      err = e;
    }
    assert.equal(err?.code, tc.expectedCode, tc.name);
    assert.equal(err?.zeroTextReasoning, true, `${tc.name} zeroTextReasoning`);
    assert.equal(err?.textChars, 0, `${tc.name} textChars`);
    assert.ok(err?.reasoningChars >= 4100, `${tc.name} reasoningChars`);
    assert.equal(err?.attemptedMaxTokens, 8192, `${tc.name} attemptedMaxTokens`);
    assert.equal(err?.effectiveReasoningEffort, 'low', `${tc.name} effectiveReasoningEffort`);
    assert.equal(isReasoningExhaustedError(err), true, `${tc.name} isReasoningExhaustedError`);
  }

  // SUMMARY_TIMEOUT exit (via fast stall timer in unit test)
  const ft = makeChainArgs({
    stream() {
      return {
        [Symbol.asyncIterator]() {
          let i = 0;
          return {
            next() {
              if (i === 0) {
                i += 1;
                return Promise.resolve({ done: false, value: { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4500) } });
              }
              return new Promise(() => {});
            },
            return() {
              return Promise.resolve({ done: true });
            },
          };
        },
      };
    },
    extraOptions: { retryCount: 0, stallTimeoutMs: 110, timeoutMs: 15000 },
  });
  let tErr;
  try {
    await summarizeWithTarget({
      ctx: ft.args.ctx,
      agent: ft.args.agent,
      input: ft.args.input,
      target: ft.args.chain.targets[0],
      options: ft.args.options,
      signal: ft.args.signal,
    });
  } catch (e) {
    tErr = e;
  }
  assert.equal(tErr?.code, 'SUMMARY_TIMEOUT');
  assert.equal(tErr?.zeroTextReasoning, true);
  assert.equal(tErr?.textChars, 0);
  assert.equal(tErr?.reasoningChars, 4500);
  assert.equal(tErr?.attemptedMaxTokens, 8192);
  assert.equal(tErr?.effectiveReasoningEffort, 'low');
  assert.equal(isReasoningExhaustedError(tErr), true);

  // Caller cancel & explicit HTTP 4xx MUST NOT mark reasoningExhausted or rescue
  const ac = new AbortController();
  const fc = makeChainArgs({
    async *stream() {
      yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(5000) };
      ac.abort(new Error('user cancel'));
      yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'aborted' } };
    },
  });
  fc.args.signal = ac.signal;
  await assert.rejects(
    () => summarizeWithChain(fc.args),
    (e) => {
      assert.equal(isReasoningExhaustedError(e), false);
      assert.equal(e.reasoningExhausted, undefined);
      return true;
    },
  );
  assert.equal(fc.calls.length, 1);

  const f400 = makeChainArgs({
    async *stream() {
      yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(5000) };
      throw Object.assign(new Error('Bad Request 400'), { code: 'HTTP_ERROR', status: 400 });
    },
  });
  await assert.rejects(
    () => summarizeWithChain(f400.args),
    (e) => {
      assert.equal(isReasoningExhaustedError(e), false);
      return true;
    },
  );
  assert.equal(f400.calls.length, 1);
});

await test('reasoningExhausted-precedes-retryableSummaryError-accounts-budget-and-preserves-legacy-ladder', async () => {
  // 1) PI_AI_ERROR with reasoningChars >= 4000 triggers 4-step self-healing BEFORE retryableSummaryError,
  // appends brake hint, consumes extraGenerationBudget, and preserves >360s timeoutMs!
  const budget = { used: 0, max: 1 };
  const timeoutsSeen = [];
  const f1 = makeChainArgs({
    stream(req, n) {
      return (async function* () {
        if (n === 1) {
          yield { type: 'reasoning-delta', index: 0, text: 't'.repeat(4200) };
          yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'server hiccup during reasoning' } };
          return;
        }
        yield { type: 'text-delta', index: 0, text: 'accepted summary' };
        yield { type: 'finish', kind: 'stop' };
      })();
    },
    extraOptions: {
      timeoutMs: 480000,
      extraGenerationBudget: budget,
      afterRequest: (meta) => {
        if (meta?.requestStarted) timeoutsSeen.push(meta?.effort);
      },
    },
  });
  const res1 = await summarizeWithChain(f1.args);
  assert.equal(res1.rawText, 'accepted summary');
  assert.equal(f1.calls.length, 2);
  assert.equal(budget.used, 1, 'reasoningExhausted rescue must account in extraGenerationBudget');
  assert.equal(f1.calls[0].reasoningEffort, 'low');
  assert.equal(f1.calls[0].maxTokens, 8192);
  assert.equal(f1.calls[1].reasoningEffort, 'none');
  assert.equal(f1.calls[1].maxTokens, 24576);
  const lastMsgText = blocksToText(f1.calls[1].messages.at(-1).content);
  assert.match(lastMsgText, /internal reasoning/i);

  // Verify timeout escalation formula keeps >360s unchanged while doubling 120s -> 240s and clamping 250s -> 360s
  const f2 = makeChainArgs({
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 't'.repeat(4100) };
        yield { type: 'finish', kind: 'error', failure: { code: 'STREAM_ERROR', message: 'stream cut off' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
    resolveModelInfo: async () => ({ id: 'm', provider: 'p', maxOutputTokens: 28000, reasoning: { efforts: ['low', 'minimal'] } }),
    extraOptions: { timeoutMs: 480000 },
  });
  const diagRoot = await mkdtemp(join(testBaseRoot, 'weave-w2c-tmo-'));
  try {
    const diag = new FailureDiagnostics(diagRoot);
    await diag.run(f2.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(f2.args));
    const files = await readdir(diag.root);
    assert.equal(files.length, 1);
    const report = JSON.parse(await readFile(join(diag.root, files[0]), 'utf8'));
    assert.equal(report.attempts[0].timeoutMs, 480000);
    assert.equal(report.attempts[1].timeoutMs, 480000, '>360s timeout must never be shortened');
    assert.equal(report.attempts[1].maxTokens, 24576);
    assert.equal('reasoningEffort' in f2.calls[1], false, 'unsupported "none" omits reasoningEffort instead of throwing');
  } finally {
    await rm(diagRoot, { recursive: true, force: true });
  }

  // Double timeout check on 120s -> 240s
  const f3 = makeChainArgs({
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 't'.repeat(4100) };
        yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'fail' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: { timeoutMs: 120000 },
  });
  const diagRoot2 = await mkdtemp(join(testBaseRoot, 'weave-w2c-tmo2-'));
  try {
    const diag2 = new FailureDiagnostics(diagRoot2);
    await diag2.run(f3.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(f3.args));
    const files = await readdir(diag2.root);
    const report = JSON.parse(await readFile(join(diag2.root, files[0]), 'utf8'));
    assert.equal(report.attempts[0].timeoutMs, 120000);
    assert.equal(report.attempts[1].timeoutMs, 240000);
  } finally {
    await rm(diagRoot2, { recursive: true, force: true });
  }
});

await test('output-cap-uses-local-tokenRequestLimit-and-route-cache-writes-only-after-validate', async () => {
  // 1) Request-local capacity derives real tokenRequestLimit without mutating shared capacity
  const baseCap = await resolveSummaryCapacity(
    { llm: { resolveModelInfo: async () => ({ contextWindow: 40000 }) } },
    { targets: [{ provider: 'p', model: 'm' }] },
    resolveConfig({}).config,
  );
  const beforeOut = baseCap.targets[0].output;
  const beforeLimit = tokenRequestLimit(baseCap.targets[0]);
  const derivedCap = deriveRequestCapacityForMaxTokens(baseCap, { provider: 'p', model: 'm' }, 24576);
  assert.equal(baseCap.targets[0].output, beforeOut, 'shared capacity must remain unmutated');
  assert.equal(tokenRequestLimit(baseCap.targets[0]), beforeLimit);
  assert.equal(derivedCap.targets[0].output, 24576);
  assert.ok(tokenRequestLimit(derivedCap.targets[0]) < beforeLimit);

  // Input fits 8192 output cap (window 40k, margin 8k, ratio 0.85 -> 20298 tok)
  // but exceeds 24576 output cap (window 40k - 24576 = 15424, margin 7712 -> 6555 tok)!
  const midInput = { messages: [{ role: 'user', content: [{ type: 'text', text: 'word '.repeat(9000) }] }] };
  const fitBase = buildSummaryRequest(midInput, { language: 'en' });
  assertSummaryCapacity(fitBase, baseCap, { provider: 'p', model: 'm' });
  assert.throws(
    () => assertSummaryCapacity(fitBase, derivedCap, { provider: 'p', model: 'm' }),
    (err) => err?.code === 'CONTEXT_WINDOW_EXCEEDED' && err?.localCapacityRejection === true,
  );

  // 2) Route cache must NOT be written when validate() rejects rescue output!
  const rejF = makeChainArgs({
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4200) };
        yield { type: 'finish', kind: 'error', failure: { code: 'EMPTY_SUMMARY', message: 'empty' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'bad invalid prose' };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: {
      validate: () => ({ ok: false, code: 'CONSTRAINT_LOST', message: 'missing rule' }),
    },
  });
  await assert.rejects(() => summarizeWithChain(rejF.args));
  assert.equal(getReasoningRouteHint(rejF.llm, 'p/m'), null, 'unvalidated output must NOT pollute route cache');

  // 3) Route cache writes ONLY after validate() passes, caps at 128 routes, and expires after 60m
  const okF = makeChainArgs({
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4200) };
        yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'err' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'accepted clean summary' };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: {
      validate: (r) => ({ ok: r.rawText === 'accepted clean summary' }),
    },
  });
  await summarizeWithChain(okF.args);
  const cachedHint = getReasoningRouteHint(okF.llm, 'p/m');
  assert.deepEqual({ preferEffortNone: cachedHint?.preferEffortNone, minMaxTokens: cachedHint?.minMaxTokens }, { preferEffortNone: true, minMaxTokens: 24576 });

  // Expired after 60 min
  const t0 = Date.now();
  assert.equal(getReasoningRouteHint(okF.llm, 'p/m', t0 + 61 * 60 * 1000), null);

  // Bounded at 128 routes
  const boundLlm = { id: 'bounded-llm' };
  for (let i = 0; i < 140; i += 1) {
    rememberReasoningRouteHint(boundLlm, `p/model-${i}`, { preferEffortNone: true, minMaxTokens: 24576 }, t0 + i);
  }
  assert.equal(getReasoningRouteHint(boundLlm, 'p/model-0', t0 + 200), null, 'oldest route beyond 128 cap must be evicted');
  assert.ok(getReasoningRouteHint(boundLlm, 'p/model-139', t0 + 200), 'newest route within 128 cap must remain cached');

  // 4) Large first-attempt span with cached minMaxTokens falls back cleanly to options.maxTokens instead of self-rejecting
  const fallbackCalls = [];
  const fbLlm = {
    async resolveModelInfo() {
      return { contextWindow: 40000, maxOutputTokens: 16384 };
    },
    async *stream(req) {
      fallbackCalls.push(req);
      yield { type: 'text-delta', index: 0, text: 'large span summary' };
      yield { type: 'finish', kind: 'stop' };
    },
  };
  rememberReasoningRouteHint(fbLlm, 'p/m', { preferEffortNone: true, minMaxTokens: 24576 });
  const fbRes = await summarizeWithTarget({
    ctx: { llm: fbLlm },
    agent: { session: { id: `sess-${randomUUID()}`, toolHistory: () => [] } },
    input: midInput,
    target: { provider: 'p', model: 'm' },
    options: { maxTokens: 8192, timeoutMs: 120000, language: 'en', capacity: baseCap, summaryReasoningEffort: 'auto' },
    signal: new AbortController().signal,
  });
  assert.equal(fbRes.rawText, 'large span summary');
  assert.equal(fallbackCalls[0].maxTokens, 8192, 'must fall back cleanly to options.maxTokens when cached minMaxTokens shrinks local request limit below input');

  // 5) Reasoning rescue accounts for reasoningBrakeHint overhead when selecting candidate maxTokens
  // On 40k window with 24576 output cap, tokenRequestLimit is 6555. Craft input ~6530 tokens so attempt 1 (8192)
  // fits, adding reasoningBrakeHint (+~49 tok) pushes retry > 6555 under 24576, so rescue MUST step down to 16384!
  const brakeCap = await resolveSummaryCapacity(
    { llm: { resolveModelInfo: async () => ({ contextWindow: 40000 }) } },
    { targets: [{ provider: 'p', model: 'm' }] },
    resolveConfig({}).config,
  );
  const req24kLimit = tokenRequestLimit(deriveRequestCapacityForMaxTokens(brakeCap, { provider: 'p', model: 'm' }, 24576).targets[0]);
  let padWords = 9000;
  let brakeBoundaryInput;
  while (padWords < 20000) {
    brakeBoundaryInput = { messages: [{ role: 'user', content: [{ type: 'text', text: 'w '.repeat(padWords) }] }] };
    const probe = buildSummaryRequest(brakeBoundaryInput, { language: 'en' });
    if (probe.inputTokens >= req24kLimit - 15) break;
    padWords += Math.max(10, Math.floor((req24kLimit - probe.inputTokens) * 1.5));
  }
  const reqNoBrake = buildSummaryRequest(brakeBoundaryInput, { language: 'en' });
  const reqWithBrake = buildSummaryRequest(brakeBoundaryInput, { language: 'en', reasoningBrakeHint: true });
  assert.ok(reqNoBrake.inputTokens <= req24kLimit && reqWithBrake.inputTokens > req24kLimit, `fixture must straddle ${req24kLimit}: noBrake=${reqNoBrake.inputTokens}, withBrake=${reqWithBrake.inputTokens}`);
  const rescueF = makeChainArgs({
    extraInput: brakeBoundaryInput,
    extraOptions: { capacity: brakeCap, retryCount: 1 },
    async *stream(_req, n) {
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4200) };
        yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'starved' } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'rescued at 16384' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  const rescueRes = await summarizeWithChain(rescueF.args);
  assert.equal(rescueRes.rawText, 'rescued at 16384');
  assert.deepEqual(rescueF.calls.map((c) => c.maxTokens), [8192, 16384]);
});

await test('stall-timer-keeps-active-stream-alive-and-aborts-silent-hang', async () => {
  // Active slow stream every 45ms for 225ms with stallTimeoutMs=110 must succeed
  const activeF = makeChainArgs({
    async *stream() {
      for (let i = 0; i < 5; i += 1) {
        await new Promise((r) => setTimeout(r, 45));
        yield { type: 'reasoning-delta', index: 0, text: `step-${i} ` };
      }
      yield { type: 'text-delta', index: 1, text: 'completed active stream' };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: { stallTimeoutMs: 110, timeoutMs: 10000 },
  });
  const res = await summarizeWithTarget({
    ctx: activeF.args.ctx,
    agent: activeF.args.agent,
    input: activeF.args.input,
    target: activeF.args.chain.targets[0],
    options: activeF.args.options,
    signal: activeF.args.signal,
  });
  assert.equal(res.rawText, 'completed active stream');

  // Silent hang after chunk aborts at stallTimeoutMs=100ms
  const hangF = makeChainArgs({
    stream() {
      return {
        [Symbol.asyncIterator]() {
          let first = true;
          return {
            next() {
              if (first) {
                first = false;
                return Promise.resolve({ done: false, value: { type: 'reasoning-delta', index: 0, text: 'initial' } });
              }
              return new Promise(() => {});
            },
            return() {
              return Promise.resolve({ done: true });
            },
          };
        },
      };
    },
    extraOptions: { stallTimeoutMs: 100, timeoutMs: 15000, retryCount: 0 },
  });
  const t0 = performance.now();
  await assert.rejects(
    () =>
      summarizeWithTarget({
        ctx: hangF.args.ctx,
        agent: hangF.args.agent,
        input: hangF.args.input,
        target: hangF.args.chain.targets[0],
        options: hangF.args.options,
        signal: hangF.args.signal,
      }),
    (e) => e?.code === 'SUMMARY_TIMEOUT' && /stalled/i.test(e.message),
  );
  assert.ok(performance.now() - t0 < 2000, 'stall timer must abort long before 15s total deadline');
});

await test('foreground-single-span-decompress-uses-stripUnsignedReasoning-once-and-ignores-continuation', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2c-decomp-'));
  try {
    const events = [];
    const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
    const calls = [];
    const session = {
      id: `decomp-${randomUUID()}`,
      surface,
      get seq() { return events.length; },
      eventAt: (seq) => events[seq],
      snapshotEvents: () => [...events],
      requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 4096 }, tools: [] }),
      toolHistory: () => [],
      deriveEventMessage(e) {
        if (!e) return undefined;
        if (e.type === 'system/message' || e.type === 'assistant/message') return e.data?.message ?? e.data;
        if (e.type === 'user/message') return e.data;
        return undefined;
      },
      append(type, data, opts = {}) {
        const ev = { seq: events.length, time: Date.now(), type, data };
        events.push(ev);
        if (opts.surfaceOp?.op === 'replace') {
          const a = surface.nodes.indexOf(opts.surfaceOp.startSeq);
          const b = surface.nodes.indexOf(opts.surfaceOp.endSeq);
          surface.nodes.splice(a, b - a + 1, ev.seq);
          surface.replaceGeneration += 1;
        } else if (opts.surfaceOp === 'append') {
          surface.nodes.push(ev.seq);
        }
        return ev;
      },
    };
    const add = (role, content, kind = role) =>
      session.append(
        `${role}/message`,
        role === 'user'
          ? { id: randomUUID(), role, content, source: { kind: kind === 'user' ? 'user' : kind } }
          : { message: { id: randomUUID(), role, content } },
        { surfaceOp: 'append' },
      );

    add('system', [{ type: 'text', text: 'Sys.' }]);
    add('user', [{ type: 'text', text: 'Always keep database checksum verification enabled.' }]);
    add('assistant', [
      { type: 'reasoning', text: 'unsigned old chain of thought '.repeat(1200) },
      { type: 'text', text: 'Work summary step 1. ' + 'detail '.repeat(400) },
    ]);
    add('user', [{ type: 'text', text: 'Continue with step 2.' }]);
    add('assistant', [
      { type: 'reasoning', text: 'more unsigned thoughts '.repeat(1200) },
      { type: 'text', text: 'Work summary step 2. ' + 'detail '.repeat(400) },
    ]);
    add('user', [{ type: 'text', text: 'Tail question.' }]);

    let phase = 0;
    const ctx = {
      on: () => () => {},
      provide: () => {},
      logger: { info: () => {}, warn: () => {} },
      sessions: { flush: async () => {} },
      tokenMeter: {
        measure: () => {
          const nodes = surface.nodes.map((seq) => {
            const msg = session.deriveEventMessage(events[seq]);
            const raw = (msg?.content ?? []).map((b) => b.text ?? '').join('\n');
            return { seq, tokens: Math.max(1, approxTokens(raw)) };
          });
          return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
        },
      },
      llm: {
        async resolveModelInfo() { return { contextWindow: 200000 }; },
        async *stream(req) {
          calls.push(req);
          phase += 1;
          const hasUnsigned = JSON.stringify(req.messages).includes('unsigned old chain of thought') ||
            JSON.stringify(req.messages).includes('more unsigned thoughts');
          // Calls 1 & 2 (initial + rescue) fail with zero-text reasoningExhausted while unsigned reasoning is present;
          // Call 3 happens after foreground decompression reselect strips unsigned reasoning!
          if (phase <= 2 && hasUnsigned) {
            yield { type: 'reasoning-delta', index: 0, text: 'x'.repeat(4200) };
            yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'thinking exhausted' } };
            return;
          }
          yield { type: 'text-delta', index: 0, text: validV2Summary() };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    const cfg = resolveConfig({
      archiveDir: join(root, 'archive'),
      language: 'en',
      cachePreservePrefix: true,
      summaryRetryCount: 2,
      summaryRetryDelayMs: 0,
      manualRetainTokens: 0,
      continuationEnabled: false,
      auditBlockOnLoss: false,
    }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine.historyToolsAvailable = true;
    const agent = { session, options: { provider: 'p', model: 'm', reasoningEffort: 'low' }, runMaintenance: (fn) => fn(new AbortController().signal) };

    const res = await engine.compactNow(agent, new AbortController().signal);
    assert.ok(res?.compactionId);
    assert.equal(calls.length, 3, '2 failed calls + 1 decompressed foreground retry');
    assert.ok(JSON.stringify(calls[0].messages).includes('unsigned old chain of thought'), 'first attempt uses verbatim prefix');
    assert.equal(JSON.stringify(calls[2].messages).includes('unsigned old chain of thought'), false, 'decompressed retry must force stripUnsignedReasoning: true');
    assert.equal(JSON.stringify(calls[2].messages).includes('more unsigned thoughts'), false);

    // At most 1 decompression even if decompressed retry STILL fails with reasoningExhausted
    const callsAlwaysFail = [];
    const ctxFail = {
      ...ctx,
      llm: {
        async resolveModelInfo() { return { contextWindow: 200000 }; },
        async *stream(req) {
          callsAlwaysFail.push(req);
          yield { type: 'reasoning-delta', index: 0, text: 'x'.repeat(4200) };
          yield { type: 'finish', kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'still exhausted' } };
        },
      },
    };
    const surfaceFail = { nodes: [...events.map((e) => e.seq)], replaceGeneration: 0, contentGeneration: 0 };
    const sessFail = { ...session, id: `decomp-fail-${randomUUID()}`, surface: surfaceFail };
    const engFail = new WeaveCompactionEngine(ctxFail, cfg);
    engFail.historyToolsAvailable = true;
    await assert.rejects(() =>
      engFail.compactNow({ session: sessFail, options: { provider: 'p', model: 'm', reasoningEffort: 'low' }, runMaintenance: (fn) => fn(new AbortController().signal) }, new AbortController().signal),
    );
    // Attempt 0: initial + rescue (2 calls), Decompress Attempt 1: initial + rescue (at most 2 calls) = 4 total max (no 2nd decompression!)
    assert.ok(callsAlwaysFail.length <= 4, `expected at most 4 calls across initial + 1 decompression, got ${callsAlwaysFail.length}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('summary-tool-call-isolates-input-removes-tools-and-toolHistory-and-never-poisons-cacheHealth', async () => {
  const sampleTools = [{ name: 'bash', description: 'run command', parameters: { type: 'object' } }];
  const input = {
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'System prompt.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Run test.' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-1', name: 'bash', arguments: '{"cmd":"npm test"}' }] },
      { role: 'tool', toolCallId: 'tc-1', toolName: 'bash', content: [{ type: 'text', text: 'ALL 10 TESTS PASSED' }] },
      { role: 'user', content: [{ type: 'text', text: 'Proceed.' }] },
    ],
    tools: sampleTools,
  };

  // Pure flattenToolInputForIsolation keeps role alternation valid & removes tools/toolCallId
  const flat = flattenToolInputForIsolation(input);
  assert.equal('tools' in flat, false);
  assert.equal(flat.messages.some((m) => m.role === 'tool'), false);
  assert.equal(flat.messages[2].content[0].text.includes('[Historical tool call: bash id=tc-1'), true);
  // Tool result (turned user) + following user merged cleanly into single user message
  assert.equal(flat.messages.length, 4);
  assert.equal(flat.messages[3].role, 'user');
  assert.match(blocksToText(flat.messages[3].content), /\[Historical tool result tool=bash id=tc-1\]/);
  assert.match(blocksToText(flat.messages[3].content), /ALL 10 TESTS PASSED/);
  assert.match(blocksToText(flat.messages[3].content), /Proceed\./);

  const cacheHealth = new RouteCacheHealthTracker();
  const observedEvents = [];
  const f = makeChainArgs({
    extraInput: input,
    async *stream(req, n) {
      if (n === 1 && Array.isArray(req.tools) && req.tools.length > 0) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, delta: '{"cmd":"ls"}' };
        yield { type: 'finish', kind: 'tool-calls', usage: { inputTokens: 10000, outputTokens: 20, cacheReadTokens: 0 } };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'clean text summary' };
      yield { type: 'usage', usage: { inputTokens: 12000, outputTokens: 40, cacheReadTokens: 0 } };
      yield { type: 'finish', kind: 'stop' };
    },
    extraOptions: {
      preservePrefixCache: true,
      rebuildIsolatedInput: () => flattenToolInputForIsolation(input),
      onUsageObserved: (evt) => {
        observedEvents.push(evt);
        if (evt.isolatedTranscript === true) return;
        cacheHealth.recordObservation(evt.routeKey, { inputTokens: evt.inputTokens, usage: evt.usage, preservePrefixCache: evt.preservePrefixCache });
      },
    },
  });

  const res1 = await summarizeWithChain(f.args);
  assert.equal(res1.rawText, 'clean text summary');
  assert.equal(res1.isolatedTranscript, true);
  assert.equal(f.calls.length, 2);
  // Call 1 had tools & toolHistory; Call 2 (isolated retry) omitted BOTH tools and toolHistory!
  assert.ok(Array.isArray(f.calls[0].tools) && f.calls[0].tools.length === 1);
  assert.ok(Array.isArray(f.calls[0].toolHistory));
  assert.equal('tools' in f.calls[1], false, 'isolated retry must omit tools');
  assert.equal('toolHistory' in f.calls[1], false, 'isolated retry must omit toolHistory');
  assert.equal(hasToolIsolationRoute(f.llm, 'p/m'), true, 'SUMMARY_TOOL_CALL must populate 30m route cache');
  assert.equal(observedEvents.length, 1);
  assert.equal(observedEvents[0].isolatedTranscript, true);
  assert.equal(cacheHealth.shouldAdaptCompact('p/m'), false, 'isolated retry must NEVER poison cacheHealth');

  // Subsequent call within 30m hits route cache immediately on attempt 1 without hitting tools
  f.calls.length = 0;
  const res2 = await summarizeWithChain(f.args);
  assert.equal(res2.isolatedTranscript, true);
  assert.equal(f.calls.length, 1);
  assert.equal('tools' in f.calls[0], false);
  assert.equal('toolHistory' in f.calls[0], false);

  // Non-isolated call with preservePrefixCache: true must forward preservePrefixCache: true to onUsageObserved
  const verbatimObs = [];
  const vf = makeChainArgs({
    stream: async function* () {
      yield { type: 'text-delta', index: 0, text: 'verbatim summary' };
      yield { type: 'finish', kind: 'stop', usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 900 } };
    },
    extraOptions: {
      preservePrefixCache: true,
      onUsageObserved: (obs) => verbatimObs.push(obs),
    },
  });
  await summarizeWithChain(vf.args);
  assert.equal(verbatimObs.length, 1);
  assert.equal(verbatimObs[0].isolatedTranscript, false);
  assert.equal(verbatimObs[0].preservePrefixCache, true);
});

await test('localCheckpointBudgetTokens-single-span-trailing-fixedText-and-diagnostics-explanations', async () => {
  // 1) localCheckpointBudgetTokens appended in fixedText, NOT when instruction (continuation) is supplied
  const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'History item.' }] }] };
  const reqSingle = buildSummaryRequest(input, { language: 'en', localCheckpointBudgetTokens: 1850 });
  const reqCont = buildSummaryRequest(input, { language: 'en', instruction: 'Continue pages.', localCheckpointBudgetTokens: 1850 });
  assert.match(blocksToText(reqSingle.messages.at(-1).content), /roughly 1850 tokens/);
  assert.doesNotMatch(blocksToText(reqCont.messages.at(-1).content), /1850 tokens/);

  // 2) FailureDiagnostics numericKeys, attempts[].effort, SUMMARY_TOOL_CALL, and timeout explanation precedence
  const diagRoot = await mkdtemp(join(testBaseRoot, 'weave-w2c-diag-'));
  try {
    const diag = new FailureDiagnostics(diagRoot);
    const f = makeChainArgs({
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: 't'.repeat(4200) };
        yield { type: 'finish', kind: 'error', failure: { code: 'SUMMARY_TIMEOUT', message: 'timeout' } };
      },
      extraOptions: { retryCount: 1 },
    });
    let thrown;
    try {
      await diag.run(f.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(f.args));
    } catch (e) {
      thrown = e;
    }
    const receipt = diagnosticFor(thrown);
    assert.ok(receipt?.path);
    const report = JSON.parse(await readFile(receipt.path, 'utf8'));
    assert.equal(report.attempts[0].effort, 'low');
    assert.equal(report.attempts[1].effort, 'none');
    assert.equal(report.attempts[0].progress.attemptedMaxTokens, 8192);
    assert.equal(report.attempts[1].progress.attemptedMaxTokens, 24576);
    assert.match(receipt.explanation, /内部推理|summaryReasoningEffort/);

    // Direct failureExplanation checks
    const toolErr = Object.assign(new Error('tool call attempted'), { code: 'SUMMARY_TOOL_CALL' });
    assert.match(failureExplanation(toolErr), /SUMMARY_TOOL_CALL/);

    // scope.attempts fallback triggers zero-text reasoning timeout explanation even when outer error lacks reasoningChars
    const plainTimeout = Object.assign(new Error('timed out after 120000ms'), { code: 'SUMMARY_TIMEOUT', timeoutMs: 120000 });
    const explainedFromScope = failureExplanation(plainTimeout, null, [
      { effort: 'low', maxTokens: 8192, zeroTextReasoning: true, progress: { textChars: 0, reasoningChars: 5100 } },
    ]);
    assert.match(explainedFromScope, /5100/);
    assert.match(explainedFromScope, /effort=low/);
  } finally {
    await rm(diagRoot, { recursive: true, force: true });
  }
});

await test('v0822-non-prefix-initial-isolation-default-rebuild-and-partial-tool-call-guard', async () => {
  const toolInput = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Inspect config.' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-1', name: 'read_file', arguments: { path: 'a.js' } }] },
      { role: 'tool', toolCallId: 'tc-1', toolName: 'read_file', content: [{ type: 'text', text: 'ok' }] },
    ],
    tools: [{ name: 'read_file', description: 'Read a file' }],
  };

  // 1) Explicit preservePrefixCache: false isolates immediately on attempt #1 even without rebuildIsolatedInput;
  //    explicit preservePrefixCache: true leaves original messages/tools/toolHistory intact (zero KV loss!).
  for (const preservePrefixCache of [false, true]) {
    const f = makeChainArgs({
      extraInput: toolInput,
      extraOptions: { preservePrefixCache, retryCount: 0 },
      async *stream() {
        yield { type: 'text-delta', text: validV2Summary() };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    const out = await summarizeWithChain(f.args);
    assert.equal(f.calls.length, 1);
    const req = f.calls[0];
    if (preservePrefixCache === false) {
      assert.equal(out.isolatedTranscript, true);
      assert.equal(req.tools, undefined, 'tools must be stripped on preservePrefixCache=false');
      assert.equal(req.toolHistory, undefined, 'toolHistory must be stripped on preservePrefixCache=false');
      assert.equal(req.messages.some((m) => m.role === 'tool'), false, 'tool messages must be flattened on preservePrefixCache=false');
    } else {
      assert.equal(out.isolatedTranscript, false);
      assert.ok(Array.isArray(req.tools) && req.tools.length === 1, 'preservePrefixCache=true must keep tools on 1st attempt');
      assert.ok(Array.isArray(req.toolHistory) && req.toolHistory.length === 1, 'preservePrefixCache=true must keep toolHistory on 1st attempt');
    }
  }

  // 2) Omitted rebuildIsolatedInput defaults to flattenToolInputForIsolation on SUMMARY_TOOL_CALL; null disables it.
  {
    const fDefault = makeChainArgs({
      extraInput: toolInput,
      extraOptions: { retryCount: 1 },
      async *stream(_req, n) {
        if (n === 1) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' };
          yield { type: 'finish', kind: 'tool-calls' };
          return;
        }
        yield { type: 'text-delta', text: validV2Summary('Recovered via default isolation.') };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    const res = await summarizeWithChain(fDefault.args);
    assert.equal(fDefault.calls.length, 2);
    assert.equal(res.isolatedTranscript, true);
    assert.equal(fDefault.calls[1].tools, undefined);
    assert.equal(fDefault.calls[1].toolHistory, undefined);
    assert.equal(hasToolIsolationRoute(fDefault.llm, 'p/m'), true);

    const fDisabled = makeChainArgs({
      extraInput: toolInput,
      extraOptions: { retryCount: 1, rebuildIsolatedInput: null },
      async *stream() {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'finish', kind: 'tool-calls' };
      },
    });
    await assert.rejects(() => summarizeWithChain(fDisabled.args), (e) => e?.code === 'SUMMARY_TOOL_CALL');
    assert.equal(fDisabled.calls.length, 1, 'explicit rebuildIsolatedInput: null disables isolation retry');
  }

  // 3) Partial text + tool call failing validation skips onExhaustionFallback, caches route, and retries isolated;
  //    valid summary with sawToolCall (verdict.ok === true) passes without false rejection.
  {
    let fallbackCalls = 0;
    const onExhaustionFallback = async () => {
      fallbackCalls += 1;
      return { rawText: 'SHOULD_NOT_BE_USED', summary: [{ type: 'text', text: 'SHOULD_NOT_BE_USED' }] };
    };
    const fPartial = makeChainArgs({
      extraInput: toolInput,
      extraOptions: {
        retryCount: 1,
        onExhaustionFallback,
        validate: (res) => {
          if (res.rawText.includes('HALF_SENTENCE')) {
            assert.equal(res.sawToolCall, true, 'attempt 1 must report sawToolCall === true');
            return { ok: false, code: 'SUMMARY_STRUCTURE_INVALID', message: 'truncated before tool call' };
          }
          assert.equal(res.sawToolCall, false, 'attempt 2 isolated retry must report sawToolCall === false');
          return { ok: true };
        },
      },
      async *stream(req, n) {
        if (n === 1) {
          yield { type: 'text-delta', index: 0, text: 'HALF_SENTENCE ' };
          yield { type: 'block-start', index: 1, blockType: 'tool-call' };
          yield { type: 'finish', kind: 'tool-calls' };
          return;
        }
        assert.equal(req.tools, undefined);
        assert.equal(req.toolHistory, undefined);
        yield { type: 'text-delta', index: 0, text: validV2Summary('Clean summary after tool isolation.') };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    const out = await summarizeWithChain(fPartial.args);
    assert.equal(fallbackCalls, 0, 'truncated text with tool call must NEVER enter onExhaustionFallback');
    assert.equal(fPartial.calls.length, 2);
    assert.equal(out.isolatedTranscript, true);
    assert.equal(hasToolIsolationRoute(fPartial.llm, 'p/m'), true);

    // Valid output passes even when sawToolCall is true (verdict.ok === true)
    const fValid = makeChainArgs({
      extraInput: toolInput,
      extraOptions: {
        retryCount: 1,
        validate: () => ({ ok: true }),
      },
      async *stream() {
        yield { type: 'text-delta', index: 0, text: validV2Summary('Complete summary.') };
        yield { type: 'block-start', index: 1, blockType: 'tool-call' };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    const validOut = await summarizeWithChain(fValid.args);
    assert.equal(fValid.calls.length, 1);
    assert.equal(validOut.sawToolCall, true);
  }

  // 4) Long multiline tool args (>600 chars) preserved verbatim, isError=true marked status=error,
  //    language='auto' locks 'zh' from pre-flattened Chinese messages, and SUMMARY_TOOL_CALL honors extraGenerationBudget!
  {
    const longArgPayload = '{\n  "sql": "SELECT id, balance\\nFROM ledger_entries",\n  "note": "' + 'A'.repeat(900) + '"\n}';
    const zhToolInput = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '请排查这个错误并保持账本只读。' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'tc-long', name: 'query_db', arguments: longArgPayload }],
        },
        {
          role: 'tool',
          toolCallId: 'tc-long',
          toolName: 'query_db',
          isError: true,
          content: [{ type: 'text', text: 'permission denied' }],
        },
      ],
      tools: [{ name: 'query_db', description: 'Run read-only query' }],
    };

    const flatZh = flattenToolInputForIsolation(zhToolInput);
    const flatCallText = flatZh.messages[1].content[0].text;
    assert.ok(flatCallText.includes('A'.repeat(900)), 'tool call arguments >600 chars must not be truncated');
    assert.ok(flatCallText.includes('{\n  "sql": '), 'tool call argument multiline formatting must be preserved');
    const flatResultText = blocksToText(flatZh.messages[2].content);
    assert.match(flatResultText, /\[Historical tool result tool=query_db id=tc-long status=error\]/);

    // language='auto' with real appended English memoryPolicyInstruction() tail must lock 'zh'
    // on BOTH preservePrefixCache: false (pre-flattened isolation) and preservePrefixCache: true!
    const policyTailMsg = {
      role: 'user',
      content: [{ type: 'text', text: memoryPolicyInstruction({ active: [], retained: [], governing: [], decisions: [] }) }],
    };
    const zhPolicyInput = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '请排查这个错误。' }] },
        zhToolInput.messages[1],
        zhToolInput.messages[2],
        policyTailMsg,
      ],
      tools: zhToolInput.tools,
    };
    for (const preservePrefixCache of [false, true]) {
      const zhFix = makeChainArgs({
        extraInput: zhPolicyInput,
        extraOptions: { language: 'auto', preservePrefixCache, retryCount: 0 },
        async *stream(req) {
          const systemText = blocksToText(req.messages[0]?.content ?? []);
          assert.match(systemText, /[\u4e00-\u9fff]/, `preservePrefixCache=${preservePrefixCache} prompt must stay Chinese`);
          yield { type: 'text-delta', text: '## 1. 当前约束与参数\n保持账本只读。' };
          yield { type: 'finish', kind: 'stop' };
        },
      });
      const zhOut = await summarizeWithChain(zhFix.args);
      assert.equal(zhOut.language, 'zh', `preservePrefixCache=${preservePrefixCache} must lock zh with memoryPolicyInstruction`);
    }

    // SUMMARY_TOOL_CALL retry counts against extraGenerationBudget and stops when exhausted
    const budgetOk = { used: 0, max: 1 };
    const fBudgetOk = makeChainArgs({
      extraInput: toolInput,
      extraOptions: { retryCount: 2, extraGenerationBudget: budgetOk },
      async *stream(_req, n) {
        if (n === 1) {
          yield { type: 'block-start', index: 0, blockType: 'tool-call' };
          yield { type: 'finish', kind: 'tool-calls' };
          return;
        }
        yield { type: 'text-delta', text: validV2Summary('Allowed within extraGenerationBudget.') };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    await summarizeWithChain(fBudgetOk.args);
    assert.equal(budgetOk.used, 1, 'SUMMARY_TOOL_CALL isolated retry must consume extraGenerationBudget');

    const budgetExhausted = { used: 1, max: 1 };
    const fBudgetCap = makeChainArgs({
      extraInput: toolInput,
      extraOptions: { retryCount: 2, extraGenerationBudget: budgetExhausted },
      async *stream() {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'finish', kind: 'tool-calls' };
      },
    });
    await assert.rejects(() => summarizeWithChain(fBudgetCap.args), (e) => e?.code === 'SUMMARY_TOOL_CALL');
    assert.equal(fBudgetCap.calls.length, 1, 'must NOT exceed extraGenerationBudget.max on SUMMARY_TOOL_CALL');
  }
});

await test('issue79-disabled-effort-mapping-and-no-default-escalation', async () => {
  const deepseekModelInfo = async () => ({
    id: 'deepseek-reasoner',
    provider: 'deepseek',
    maxOutputTokens: 32768,
    reasoning: { efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'max' },
  });
  const noDisableModelInfo = async () => ({
    id: 'thinking-only',
    provider: 'p',
    maxOutputTokens: 32768,
    reasoning: { efforts: ['low', 'high', 'max'], defaultEffort: 'max' },
  });

  // 1) Issue #79 repro: summaryReasoningEffort='none' maps to 'off' on ['off','low','high','max'] (not omitted -> max)
  const noneCalls = [];
  const fNone = makeChainArgs({
    resolveModelInfo: deepseekModelInfo,
    extraOptions: {
      summaryReasoningEffort: 'none',
      reasoningEffortPolicy: 'none',
      primary: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'max' },
    },
    async *stream(req) {
      noneCalls.push(req.reasoningEffort);
      yield { type: 'text-delta', index: 0, text: 'clean summary' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  fNone.args.chain = { targets: [{ provider: 'deepseek', model: 'deepseek-reasoner' }], source: 'config' };
  await summarizeWithChain(fNone.args);
  assert.deepEqual(noneCalls, ['off']);

  // Case-preserving adapter effort id ('Off')
  const mixedCaseCalls = [];
  const fMixed = makeChainArgs({
    resolveModelInfo: async () => ({
      id: 'm-case',
      provider: 'p',
      reasoning: { efforts: [{ id: 'Off' }, { id: 'High' }], defaultEffort: 'High' },
    }),
    extraOptions: { summaryReasoningEffort: 'none', reasoningEffortPolicy: 'none' },
    async *stream(req) {
      mixedCaseCalls.push(req.reasoningEffort);
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  await summarizeWithChain(fMixed.args);
  assert.deepEqual(mixedCaseCalls, ['Off']);

  // 2) Issue #79 repro: high + MAX_TOKENS reasoning exhaustion rescues to 'off' (never undefined -> max) + caches route hint
  const rescueCalls = [];
  const diagRoot = await mkdtemp(join(testBaseRoot, 'weave-i79-diag-'));
  try {
    const diag = new FailureDiagnostics(diagRoot);
    const fRescue = makeChainArgs({
      resolveModelInfo: deepseekModelInfo,
      extraOptions: {
        summaryReasoningEffort: 'high',
        reasoningEffortPolicy: 'high',
        primary: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'max' },
      },
      async *stream(req, n) {
        rescueCalls.push('reasoningEffort' in req ? req.reasoningEffort : '(omitted)');
        if (n === 1) {
          yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4500) };
          yield { type: 'finish', kind: 'error', failure: { code: 'MAX_TOKENS', message: 'hit max tokens' } };
          return;
        }
        yield { type: 'text-delta', index: 0, text: 'rescued summary' };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    fRescue.args.chain = { targets: [{ provider: 'deepseek', model: 'deepseek-reasoner' }], source: 'config' };
    await diag.run(fRescue.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(fRescue.args));
    assert.deepEqual(rescueCalls, ['high', 'off']);
    const hint = getReasoningRouteHint(fRescue.llm, 'deepseek/deepseek-reasoner');
    assert.equal(hint?.preferEffortNone, true);

    // Subsequent call honors cached route hint by sending 'off' (not omitting into defaultEffort='max')
    const thirdDiagMeta = [];
    await diag.run(fRescue.args.agent.session, { trigger: 'manual' }, () =>
      summarizeWithTarget({
        ctx: { llm: fRescue.llm },
        agent: fRescue.args.agent,
        input: fRescue.args.input,
        target: { provider: 'deepseek', model: 'deepseek-reasoner' },
        options: {
          maxTokens: 8192,
          timeoutMs: 120000,
          language: 'en',
          summaryReasoningEffort: 'auto',
          reasoningEffortPolicy: 'auto',
          afterRequest: (meta) => {
            thirdDiagMeta.push({
              effort: meta.effort,
              appliedEffort: meta.appliedEffort,
              effortReason: meta.effortReason,
            });
          },
        },
        signal: new AbortController().signal,
      }),
    );
    assert.deepEqual(rescueCalls, ['high', 'off', 'off']);
    assert.equal(thirdDiagMeta[0]?.effortReason, 'route-hint');
    assert.equal(thirdDiagMeta[0]?.appliedEffort, 'off');
    // Also verify FailureDiagnostics kept 'off' without washing to null and recorded pure metadata fields
    const diagFiles = (await readdir(diag.root)).sort();
    assert.ok(diagFiles.length >= 1);
    const reports = await Promise.all(
      diagFiles.map((fn) => readFile(join(diag.root, fn), 'utf8').then((s) => JSON.parse(s))),
    );
    const rescueReport = reports.find((r) => r.attempts.length === 2);
    assert.ok(rescueReport);
    assert.equal(rescueReport.attempts[0].effort, 'high');
    assert.equal(rescueReport.attempts[0].effortPolicy, 'high');
    assert.equal(rescueReport.attempts[0].appliedEffort, 'high');
    assert.equal(rescueReport.attempts[0].effortReason, 'policy');
    assert.equal(rescueReport.attempts[1].effort, 'off');
    assert.equal(rescueReport.attempts[1].effortPolicy, 'high');
    assert.equal(rescueReport.attempts[1].appliedEffort, 'off');
    assert.equal(rescueReport.attempts[1].effortReason, 'reasoning-rescue');
  } finally {
    await rm(diagRoot, { recursive: true, force: true });
  }

  // Subsequent route-hint call verification directly inspecting stream args
  const hintCalls = [];
  const hintLlm = {
    resolveModelInfo: deepseekModelInfo,
    async *stream(req) {
      hintCalls.push('reasoningEffort' in req ? req.reasoningEffort : '(omitted)');
      yield { type: 'text-delta', index: 0, text: 'hint ok' };
      yield { type: 'finish', kind: 'stop' };
    },
  };
  rememberReasoningRouteHint(hintLlm, 'deepseek/deepseek-reasoner', { preferEffortNone: true, minMaxTokens: 16384 });
  await summarizeWithTarget({
    ctx: { llm: hintLlm },
    agent: { session: { id: `sess-${randomUUID()}`, toolHistory: () => [] } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
    target: { provider: 'deepseek', model: 'deepseek-reasoner' },
    options: { maxTokens: 8192, timeoutMs: 120000, language: 'en', summaryReasoningEffort: 'auto', reasoningEffortPolicy: 'auto' },
    signal: new AbortController().signal,
  });
  assert.deepEqual(hintCalls, ['off']);

  // 3) Model without disabled tier & high defaultEffort ('low','high','max', defaultEffort='max'):
  //    none -> 'low'; high rescue -> 'low'; low rescue -> holds 'low' (never omits -> max)
  const runNoDisable = async (policy, failCount = 0) => {
    const seen = [];
    const f = makeChainArgs({
      resolveModelInfo: noDisableModelInfo,
      extraOptions: {
        summaryReasoningEffort: policy,
        reasoningEffortPolicy: policy,
        retryCount: 2,
        primary: { provider: 'p', model: 'thinking-only', reasoningEffort: 'high' },
      },
      async *stream(req, n) {
        seen.push('reasoningEffort' in req ? req.reasoningEffort : '(omitted)');
        if (n <= failCount) {
          yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4500) };
          yield { type: 'finish', kind: 'error', failure: { code: 'MAX_TOKENS', message: 'cap' } };
          return;
        }
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    f.args.chain = { targets: [{ provider: 'p', model: 'thinking-only' }], source: 'config' };
    await summarizeWithChain(f.args);
    return seen;
  };
  assert.deepEqual(await runNoDisable('none', 0), ['low']);
  assert.deepEqual(await runNoDisable('high', 1), ['high', 'low']);
  assert.deepEqual(await runNoDisable('low', 1), ['low', 'low']);

  // 4) Non-thinking model (no reasoning metadata) still omits under 'none' without UNSUPPORTED_REASONING_EFFORT
  const nonThinkingCalls = [];
  const fNonThinking = makeChainArgs({
    resolveModelInfo: async () => ({ id: 'plain-chat', provider: 'p', contextWindow: 128000 }),
    extraOptions: { summaryReasoningEffort: 'none', reasoningEffortPolicy: 'none' },
    async *stream(req) {
      nonThinkingCalls.push('reasoningEffort' in req ? req.reasoningEffort : '(omitted)');
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  await summarizeWithChain(fNonThinking.args);
  assert.deepEqual(nonThinkingCalls, ['(omitted)']);

  // 5) Primary session disabled ('off' / 'disabled') under 'auto' & 'low' stays disabled same-route and maps cross-route
  for (const policy of ['auto', 'low']) {
    const sameCalls = [];
    const fSame = makeChainArgs({
      resolveModelInfo: deepseekModelInfo,
      extraOptions: {
        summaryReasoningEffort: policy,
        reasoningEffortPolicy: policy,
        primary: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'off' },
      },
      async *stream(req) {
        sameCalls.push(req.reasoningEffort);
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    fSame.args.chain = { targets: [{ provider: 'deepseek', model: 'deepseek-reasoner' }], source: 'session' };
    await summarizeWithChain(fSame.args);
    assert.deepEqual(sameCalls, ['off'], `same-route primary='off' under policy=${policy} must stay 'off'`);

    const crossCalls = [];
    const fCross = makeChainArgs({
      resolveModelInfo: async () => ({
        id: 'other-reasoner',
        provider: 'other',
        reasoning: { efforts: ['none', 'low', 'high'], defaultEffort: 'high' },
      }),
      extraOptions: {
        summaryReasoningEffort: policy,
        reasoningEffortPolicy: policy,
        primary: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'disabled' },
      },
      async *stream(req) {
        crossCalls.push(req.reasoningEffort);
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    fCross.args.chain = { targets: [{ provider: 'other', model: 'other-reasoner' }], source: 'config' };
    await summarizeWithChain(fCross.args);
    assert.deepEqual(crossCalls, ['none'], `cross-route primary='disabled' under policy=${policy} must map to target disable tier`);
  }

  // 6) Truncation retry (short reasoning < 4000), emptyStarved, downgrade helper, and UNSUPPORTED_REASONING_EFFORT fallback
  const truncCalls = [];
  const fTrunc = makeChainArgs({
    resolveModelInfo: deepseekModelInfo,
    extraOptions: { summaryReasoningEffort: 'high', reasoningEffortPolicy: 'high', retryCount: 2 },
    async *stream(req, n) {
      truncCalls.push('reasoningEffort' in req ? req.reasoningEffort : '(omitted)');
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'short thinking' };
        yield { type: 'finish', kind: 'length' };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  await summarizeWithChain(fTrunc.args);
  assert.deepEqual(truncCalls, ['high', 'off'], 'truncation rescue must pick off instead of omitting into max');

  const starvedCalls = [];
  const fStarved = makeChainArgs({
    resolveModelInfo: deepseekModelInfo,
    extraOptions: { summaryReasoningEffort: 'high', reasoningEffortPolicy: 'high', retryCount: 2 },
    async *stream(req, n) {
      starvedCalls.push('reasoningEffort' in req ? req.reasoningEffort : '(omitted)');
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'short' };
        yield { type: 'usage', usage: { outputTokens: 120, reasoningTokens: 120 } };
        yield { type: 'finish', kind: 'stop' };
        return;
      }
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  await summarizeWithChain(fStarved.args);
  assert.deepEqual(starvedCalls, ['high', 'off'], 'emptyStarved retry must pick off instead of omitting into max');

  // UNSUPPORTED_REASONING_EFFORT rejecting 'off' falls back safely to 'low' -> '(omitted)'
  const rejCalls = [];
  const fRej = makeChainArgs({
    resolveModelInfo: deepseekModelInfo,
    extraOptions: { summaryReasoningEffort: 'none', reasoningEffortPolicy: 'none' },
    async *stream(req) {
      rejCalls.push('reasoningEffort' in req ? req.reasoningEffort : '(omitted)');
      if (req.reasoningEffort === 'off') {
        throw Object.assign(new Error('unsupported reasoning effort: off'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
      }
      yield { type: 'text-delta', index: 0, text: 'recovered at low' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  fRej.args.chain = { targets: [{ provider: 'deepseek', model: 'deepseek-reasoner' }], source: 'config' };
  await summarizeWithChain(fRej.args);
  assert.deepEqual(rejCalls, ['off', 'low']);

  // Direct unit checks on applyEmptySummaryEffortDowngrade & buildReasoningEffortFallbackChain
  assert.equal(
    applyEmptySummaryEffortDowngrade('high', 2, { supportedEfforts: ['off', 'low', 'high', 'max'], defaultEffort: 'max' }),
    'off',
  );
  assert.equal(
    applyEmptySummaryEffortDowngrade('low', 1, { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'max' }),
    'low',
  );
  assert.deepEqual(
    buildReasoningEffortFallbackChain('none', { supportedEfforts: ['off', 'low', 'high', 'max'], defaultEffort: 'max' }),
    ['off', 'low'],
  );
  assert.deepEqual(
    buildReasoningEffortFallbackChain('none', { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'max' }),
    ['low'],
  );

  // Diagnostic omitted case records appliedEffort='omitted' and effortReason='no-reasoning-capability'
  const omitDiagRoot = await mkdtemp(join(testBaseRoot, 'weave-i79-omit-'));
  try {
    const diagOmit = new FailureDiagnostics(omitDiagRoot);
    const fOmitFail = makeChainArgs({
      resolveModelInfo: async () => ({ id: 'plain-chat', provider: 'p' }),
      extraOptions: { summaryReasoningEffort: 'none', reasoningEffortPolicy: 'none', retryCount: 0 },
      async *stream() {
        throw Object.assign(new Error('boom'), { code: 'STREAM_ERROR' });
      },
    });
    await assert.rejects(() => diagOmit.run(fOmitFail.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(fOmitFail.args)));
    const files = await readdir(diagOmit.root);
    const report = JSON.parse(await readFile(join(diagOmit.root, files[0]), 'utf8'));
    assert.equal(report.attempts[0].effortPolicy, 'none');
    assert.equal(report.attempts[0].appliedEffort, 'omitted');
    assert.equal(report.attempts[0].effortReason, 'no-reasoning-capability');
  } finally {
    await rm(omitDiagRoot, { recursive: true, force: true });
  }

  // 7) policy='minimal' on ['low','high','max'] (defaultEffort='max') picks 'low', and rejecting all safe tiers throws instead of omitting->max
  const minCalls = [];
  const fMin = makeChainArgs({
    resolveModelInfo: noDisableModelInfo,
    extraOptions: { summaryReasoningEffort: 'minimal', reasoningEffortPolicy: 'minimal', retryCount: 0 },
    async *stream(req) {
      minCalls.push({
        requested: req.reasoningEffort,
        effective: req.reasoningEffort ?? 'max',
      });
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  fMin.args.chain = { targets: [{ provider: 'p', model: 'thinking-only' }], source: 'config' };
  await summarizeWithChain(fMin.args);
  assert.deepEqual(minCalls, [{ requested: 'low', effective: 'low' }]);

  const blockedEscalationCalls = [];
  const fAllSafeRejected = makeChainArgs({
    resolveModelInfo: async () => ({
      id: 'low-or-max',
      provider: 'p',
      reasoning: { efforts: ['low', 'max'], defaultEffort: 'max' },
    }),
    extraOptions: { summaryReasoningEffort: 'none', reasoningEffortPolicy: 'none', retryCount: 0 },
    async *stream(req) {
      blockedEscalationCalls.push({
        requested: req.reasoningEffort ?? null,
        effective: req.reasoningEffort ?? 'max',
      });
      throw Object.assign(new Error('unsupported reasoning effort'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
    },
  });
  fAllSafeRejected.args.chain = { targets: [{ provider: 'p', model: 'low-or-max' }], source: 'config' };
  const isUnsupportedErr = (e) =>
    e?.code === 'UNSUPPORTED_REASONING_EFFORT' ||
    e?.cause?.code === 'UNSUPPORTED_REASONING_EFFORT' ||
    /UNSUPPORTED_REASONING_EFFORT/.test(e?.message ?? '');
  await assert.rejects(() => summarizeWithChain(fAllSafeRejected.args), isUnsupportedErr);
  await assert.rejects(() => summarizeWithChain(fAllSafeRejected.args), isUnsupportedErr);
  assert.deepEqual(
    blockedEscalationCalls,
    [{ requested: 'low', effective: 'low' }],
    'must throw UNSUPPORTED_REASONING_EFFORT instead of silently omitting into defaultEffort=max',
  );

  // 8) Mixed consecutive retries: truncation/emptyStarved followed by ECONNRESET preserves downgraded effort and maxTokens
  const truncNetCalls = [];
  const fTruncNet = makeChainArgs({
    resolveModelInfo: deepseekModelInfo,
    extraOptions: { summaryReasoningEffort: 'high', reasoningEffortPolicy: 'high', retryCount: 3 },
    async *stream(req, n) {
      truncNetCalls.push({ effort: req.reasoningEffort, maxTokens: req.maxTokens });
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'short thinking' };
        yield { type: 'finish', kind: 'length' };
        return;
      }
      if (n === 2) {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
      yield { type: 'text-delta', index: 0, text: 'ok after econnreset' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  await summarizeWithChain(fTruncNet.args);
  assert.deepEqual(truncNetCalls, [
    { effort: 'high', maxTokens: 8192 },
    { effort: 'off', maxTokens: 16384 },
    { effort: 'off', maxTokens: 16384 },
  ]);

  const starvedNetCalls = [];
  const fStarvedNet = makeChainArgs({
    resolveModelInfo: deepseekModelInfo,
    extraOptions: { summaryReasoningEffort: 'high', reasoningEffortPolicy: 'high', retryCount: 3 },
    async *stream(req, n) {
      starvedNetCalls.push({ effort: req.reasoningEffort, maxTokens: req.maxTokens });
      if (n === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'short' };
        yield { type: 'usage', usage: { outputTokens: 100, reasoningTokens: 100 } };
        yield { type: 'finish', kind: 'stop' };
        return;
      }
      if (n === 2) {
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      }
      yield { type: 'text-delta', index: 0, text: 'ok' };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  await summarizeWithChain(fStarvedNet.args);
  assert.deepEqual(starvedNetCalls, [
    { effort: 'high', maxTokens: 8192 },
    { effort: 'off', maxTokens: 8192 },
    { effort: 'off', maxTokens: 8192 },
  ]);

  // 9) applyEmptySummaryEffortDowngrade(undefined, 1) without supportedEfforts remains undefined
  assert.equal(applyEmptySummaryEffortDowngrade(undefined, 1), undefined);

  // 10) Negative allowlist diagnostics checks: no secrets/prose, custom effort -> 'custom', step fallback clears stale row.effort
  const negDiagRoot = await mkdtemp(join(testBaseRoot, 'weave-i79-neg-'));
  try {
    const diagNeg = new FailureDiagnostics(negDiagRoot);
    const secretMarker = ['sk', 'secret1234567890abcdef123456'].join('-');
    const customEffortSecret = 'custom-secret-effort-xyz';
    const fCustomFail = makeChainArgs({
      extraInput: {
        messages: [{ role: 'user', content: [{ type: 'text', text: `PRIVATE_PROSE_${secretMarker}` }] }],
      },
      extraOptions: {
        summaryReasoningEffort: 'inherit',
        reasoningEffortPolicy: 'inherit',
        primary: { provider: 'p', model: 'm', reasoningEffort: customEffortSecret },
        retryCount: 0,
      },
      async *stream() {
        yield { type: 'reasoning-delta', index: 0, text: `REASONING_SECRET_${secretMarker}` };
        throw Object.assign(new Error('transport failed'), { code: 'STREAM_ERROR' });
      },
    });
    await assert.rejects(() => diagNeg.run(fCustomFail.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(fCustomFail.args)));

    // Same outer attempt inner fallback: step 1 'low' -> step 2 omitted (should clear row.effort, appliedEffort='omitted')
    const fInnerOmit = makeChainArgs({
      resolveModelInfo: async () => ({ id: 'm', provider: 'p', reasoning: { efforts: ['low'] } }),
      extraOptions: { summaryReasoningEffort: 'low', reasoningEffortPolicy: 'low', retryCount: 0 },
      async *stream(req) {
        if (req.reasoningEffort === 'low') {
          throw Object.assign(new Error('unsupported reasoning effort'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
        }
        throw Object.assign(new Error('failed after omit'), { code: 'STREAM_ERROR' });
      },
    });
    await assert.rejects(() => diagNeg.run(fInnerOmit.args.agent.session, { trigger: 'manual' }, () => summarizeWithChain(fInnerOmit.args)));

    const files = (await readdir(diagNeg.root)).sort();
    assert.equal(files.length, 2);
    const rawAll = await Promise.all(files.map((fn) => readFile(join(diagNeg.root, fn), 'utf8')));
    for (const raw of rawAll) {
      assert.equal(raw.includes(secretMarker), false, 'diagnostics must never contain prose/reasoning/secrets');
      assert.equal(raw.includes('PRIVATE_PROSE'), false);
      assert.equal(raw.includes('REASONING_SECRET'), false);
      assert.equal(raw.includes(customEffortSecret), false, 'custom effort must never leak raw string');
    }
    const parsedAll = rawAll.map((s) => JSON.parse(s));
    const customRep = parsedAll.find((r) => r.attempts[0]?.effortPolicy === 'inherit');
    assert.ok(customRep);
    assert.equal(customRep.attempts[0].appliedEffort, 'custom');
    assert.equal('effort' in customRep.attempts[0], false);

    const innerOmitRep = parsedAll.find((r) => r.attempts[0]?.effortPolicy === 'low');
    assert.ok(innerOmitRep);
    assert.equal(innerOmitRep.attempts[0].appliedEffort, 'omitted');
    assert.equal(innerOmitRep.attempts[0].effortReason, 'unsupported-fallback');
    assert.equal('effort' in innerOmitRep.attempts[0], false, 'row.effort must not contradict appliedEffort=omitted');
  } finally {
    await rm(negDiagRoot, { recursive: true, force: true });
  }

  // 11) Route-hint preferEffortNone + all safe tiers rejected must throw UNSUPPORTED_REASONING_EFFORT on 3rd call (0 dispatches, never omitted->high)
  const hintRejectCalls = [];
  let hintPhase = 1;
  const hintRejectLlm = {
    resolveModelInfo: async () => ({
      id: 'm-hint-rej',
      provider: 'p',
      reasoning: { efforts: ['off', 'low', 'high'], defaultEffort: 'high' },
    }),
    async *stream(req) {
      hintRejectCalls.push({ phase: hintPhase, requested: req.reasoningEffort ?? null, effective: req.reasoningEffort ?? 'high' });
      if (hintPhase === 1) {
        yield { type: 'reasoning-delta', index: 0, text: 'r'.repeat(4500) };
        yield { type: 'finish', kind: 'error', failure: { code: 'MAX_TOKENS', message: 'cap' } };
        hintPhase = 1.5;
        return;
      }
      if (hintPhase === 1.5) {
        yield { type: 'text-delta', index: 0, text: 'rescued ok' };
        yield { type: 'finish', kind: 'stop' };
        return;
      }
      throw Object.assign(new Error('unsupported reasoning effort'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
    },
  };
  await summarizeWithChain({
    ctx: { llm: hintRejectLlm },
    agent: { session: { id: `sess-${randomUUID()}`, toolHistory: () => [] } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep rule.' }] }] },
    chain: { targets: [{ provider: 'p', model: 'm-hint-rej' }], source: 'session' },
    options: {
      maxTokens: 8192,
      timeoutMs: 120000,
      language: 'en',
      retryCount: 1,
      retryDelayMs: 0,
      summaryReasoningEffort: 'auto',
      reasoningEffortPolicy: 'auto',
      primary: { provider: 'p', model: 'm-hint-rej', reasoningEffort: 'high' },
    },
    signal: new AbortController().signal,
  });
  assert.equal(getReasoningRouteHint(hintRejectLlm, 'p/m-hint-rej')?.preferEffortNone, true);

  hintPhase = 2;
  await assert.rejects(
    () =>
      summarizeWithTarget({
        ctx: { llm: hintRejectLlm },
        agent: { session: { id: `sess-${randomUUID()}`, toolHistory: () => [] } },
        input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
        target: { provider: 'p', model: 'm-hint-rej' },
        options: {
          maxTokens: 8192,
          timeoutMs: 120000,
          language: 'en',
          summaryReasoningEffort: 'auto',
          reasoningEffortPolicy: 'auto',
          primary: { provider: 'p', model: 'm-hint-rej', reasoningEffort: 'high' },
        },
        signal: new AbortController().signal,
      }),
    (e) => e?.code === 'UNSUPPORTED_REASONING_EFFORT',
  );
  const callsBeforeThird = hintRejectCalls.length;
  hintPhase = 3;
  await assert.rejects(
    () =>
      summarizeWithTarget({
        ctx: { llm: hintRejectLlm },
        agent: { session: { id: `sess-${randomUUID()}`, toolHistory: () => [] } },
        input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
        target: { provider: 'p', model: 'm-hint-rej' },
        options: {
          maxTokens: 8192,
          timeoutMs: 120000,
          language: 'en',
          summaryReasoningEffort: 'auto',
          reasoningEffortPolicy: 'auto',
          primary: { provider: 'p', model: 'm-hint-rej', reasoningEffort: 'high' },
        },
        signal: new AbortController().signal,
      }),
    (e) => e?.code === 'UNSUPPORTED_REASONING_EFFORT',
  );
  assert.equal(hintRejectCalls.length, callsBeforeThird, '3rd call must throw pre-flight with 0 dispatches');
  assert.deepEqual(hintRejectCalls, [
    { phase: 1, requested: 'low', effective: 'low' },
    { phase: 1.5, requested: 'off', effective: 'off' },
    { phase: 2, requested: 'off', effective: 'off' },
    { phase: 2, requested: 'low', effective: 'low' },
  ]);

  // 12) Model without disabled tier whose defaultEffort is already lowest ('low','medium','high', default='low')
  const lowFloorModelInfo = async () => ({
    id: 'low-floor',
    provider: 'p',
    reasoning: { efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
  });
  const lowFloorCombos = [
    { policy: 'none', primary: { provider: 'p', model: 'low-floor', reasoningEffort: 'high' }, source: 'config' },
    { policy: 'minimal', primary: { provider: 'p', model: 'low-floor', reasoningEffort: 'high' }, source: 'config' },
    { policy: 'auto', primary: { provider: 'other', model: 'main', reasoningEffort: 'off' }, source: 'config' },
    { policy: 'low', primary: { provider: 'other', model: 'main', reasoningEffort: 'off' }, source: 'config' },
    { policy: 'low', primary: { provider: 'p', model: 'low-floor', reasoningEffort: 'high' }, source: 'session' },
  ];
  for (const combo of lowFloorCombos) {
    const seen = [];
    const fLowFloor = makeChainArgs({
      resolveModelInfo: lowFloorModelInfo,
      extraOptions: {
        summaryReasoningEffort: combo.policy,
        reasoningEffortPolicy: combo.policy,
        primary: combo.primary,
      },
      async *stream(req) {
        seen.push(req.reasoningEffort);
        yield { type: 'text-delta', index: 0, text: 'ok' };
        yield { type: 'finish', kind: 'stop' };
      },
    });
    fLowFloor.args.chain = { targets: [{ provider: 'p', model: 'low-floor' }], source: combo.source };
    await summarizeWithChain(fLowFloor.args);
    assert.deepEqual(seen, ['low'], `low-floor model must dispatch 'low' for ${JSON.stringify(combo)}`);
  }

  // 13) Rejection cache never escalates legal 'low' -> 'medium' on ['low','medium','high'] (default='high')
  for (const combo of [
    { policy: 'low', primary: { provider: 'p', model: 'm-med-high', reasoningEffort: 'high' }, source: 'config' },
    { policy: 'auto', primary: { provider: 'p', model: 'm-med-high', reasoningEffort: 'high' }, source: 'session' },
    { policy: 'none', primary: { provider: 'p', model: 'm-med-high', reasoningEffort: 'high' }, source: 'config' },
    { policy: 'minimal', primary: { provider: 'p', model: 'm-med-high', reasoningEffort: 'high' }, source: 'config' },
  ]) {
    const noEscCalls = [];
    const fNoEsc = makeChainArgs({
      resolveModelInfo: async () => ({
        id: 'm-med-high',
        provider: 'p',
        reasoning: { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
      }),
      extraOptions: {
        summaryReasoningEffort: combo.policy,
        reasoningEffortPolicy: combo.policy,
        primary: combo.primary,
        retryCount: 0,
      },
      async *stream(req) {
        noEscCalls.push(req.reasoningEffort ?? '(omitted)');
        throw Object.assign(new Error('unsupported reasoning effort'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
      },
    });
    fNoEsc.args.chain = { targets: [{ provider: 'p', model: 'm-med-high' }], source: combo.source };
    await assert.rejects(() => summarizeWithChain(fNoEsc.args), isUnsupportedErr);
    await assert.rejects(() => summarizeWithChain(fNoEsc.args), isUnsupportedErr);
    assert.deepEqual(
      noEscCalls,
      ['low'],
      `must dispatch only 'low' on 1st call and 0 dispatches on 2nd call without escalating to medium/omitted (${combo.policy})`,
    );
  }

  // 14) Consecutive ordinary EMPTY_SUMMARY retries step cleanly past rejected efforts ('high' -> 'low'[rejected] -> 'minimal'[empty] -> 'off'[ok])
  const emptyLadderCalls = [];
  const fEmptyLadder = makeChainArgs({
    resolveModelInfo: async () => ({
      id: 'm-empty-ladder',
      provider: 'p',
      reasoning: { efforts: ['off', 'minimal', 'low', 'medium', 'high'], defaultEffort: 'high' },
    }),
    extraOptions: {
      summaryReasoningEffort: 'high',
      reasoningEffortPolicy: 'high',
      retryCount: 2,
      primary: { provider: 'p', model: 'm-empty-ladder', reasoningEffort: 'high' },
    },
    async *stream(req) {
      emptyLadderCalls.push(req.reasoningEffort ?? '(omitted)');
      if (req.reasoningEffort === 'low') {
        throw Object.assign(new Error('unsupported reasoning effort: low'), { code: 'UNSUPPORTED_REASONING_EFFORT' });
      }
      if (req.reasoningEffort === 'high' || req.reasoningEffort === 'minimal') {
        yield { type: 'text-delta', index: 0, text: '   ' };
        yield { type: 'usage', usage: { outputTokens: 0 } };
        yield { type: 'finish', kind: 'stop' };
        return;
      }
      if (req.reasoningEffort === 'off') {
        yield { type: 'text-delta', index: 0, text: 'clean summary at off' };
        yield { type: 'finish', kind: 'stop' };
        return;
      }
      throw new Error(`unexpected effort ${req.reasoningEffort}`);
    },
  });
  fEmptyLadder.args.chain = { targets: [{ provider: 'p', model: 'm-empty-ladder' }], source: 'config' };
  const emptyLadderRes = await summarizeWithChain(fEmptyLadder.args);
  assert.equal(emptyLadderRes.rawText, 'clean summary at off');
  assert.deepEqual(emptyLadderCalls, ['high', 'low', 'minimal', 'off']);
});

let passed = 0;
let failed = 0;
for (const r of results) {
  if (r.pass) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`  FAIL ${r.name}: ${r.error}`);
    if (r.stack) console.error(r.stack);
  }
}

console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
