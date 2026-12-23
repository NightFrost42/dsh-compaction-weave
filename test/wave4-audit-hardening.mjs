import { resolveMessageLocale as _v090ResolveMessageLocale, resolveUiLocale as _v090ResolveUiLocale } from '../lib/locale.js';
import { FailureDiagnostics as _v090FailureDiagnostics, diagnosticText as _v090DiagnosticText, failureExplanation } from '../lib/failure-diagnostics.js';
import { decorateCompactCommand as _v090DecorateCompactCommand } from '../lib/command-compact.js';
import { summaryTimeoutText as _v090SummaryTimeoutText } from '../lib/summary-timeout.js';
import { continuationBudgetText as _v090ContinuationBudgetText } from '../lib/continuation-budget.js';
import { containsSecretCredential as _v090ContainsSecret, redactCredentials as _v090RedactCredentials } from '../lib/redact.js';
import { CompactionArchive as _v090CompactionArchive, spanEntries as _v090SpanEntries } from '../lib/history.js';
import { registerHistoryTools as _v090RegisterHistoryTools } from '../lib/tools.js';
import { buildAuditFallbackPayloadDetailed as _v090BuildFallback, classifyTier2Warnings as _v090ClassifyTier2, renderPinnedSourceRules as _v090RenderPinned, stripPinnedSourceRules as _v090StripPinned } from '../lib/audit-fallback.js';
import { compileAndValidateCheckpoint as _v090Compile } from '../lib/checkpoint-compile.js';
import { summarizeWithChain as _v090SummarizeWithChain } from '../lib/summary.js';
import { prepareContinuation as _v090PrepareContinuation } from '../lib/continuation.js';
import { ContinuationProgressStore as _v090ProgressStore } from '../lib/continuation-progress.js';
import { clearPendingContinuation as _v090ClearPendingCont, freezeContinuation as _v090FreezeCont } from '../lib/continuation-pending.js';
import { generateValidatedPrecomputedSpan as _v090GeneratePrecomputed } from '../lib/engine/parallel-fold.js';
import { WeaveCompactionEngine as _v090Engine } from '../lib/engine.js';
import { resolveConfig as _v090ResolveConfig } from '../lib/config.js';
import { approxTokens as _v090ApproxTokens, blocksToText as _v090BlocksToText } from '../lib/meter.js';
import { selectSessionMemory as _v090SelectSessionMemory } from '../lib/region.js';
import { buildSpanCheckpointWithMetadata as _v090BuildSpanCheckpoint } from '../lib/engine/checkpoint-build.js';
import { validateSessionMemoryReuse as _v090ValidateReuse } from '../lib/engine/audit-runner.js';
import { EN_V2_SECTION_TITLES as _v090EnV2Titles, validateSummaryStructure as _v090ValidateStructure } from '../lib/validate.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { actionState } from '../lib/action-state.js';
import {
  auditCompaction,
  auditInstructionProvenance,
  extractConstraintLines,
  negationsOf,
  scalarRequirement,
  summarizeProvenanceFailures,
} from '../lib/audit.js';
import {
  DEFAULT_CONFIG,
  normalizeObservationMaskingEnabled,
  resolveConfig,
  resolveTargetPolicy,
} from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { HISTORY_SNAPSHOT_WARNING, HISTORY_TOOLS } from '../lib/history.js';
import { apply as mountGate } from '../lib/index.js';
import { approxTokens } from '../lib/meter.js';
import { registerCompactionTool } from '../lib/proactive.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { SessionMemoryManager } from '../lib/session-memory.js';
import {
  handleSummaryConfigRpc,
  mergeSummaryConfig,
  readSummaryConfig,
  validateSummaryConfig,
} from '../lib/summary-config.js';
import {
  isAnthropicReasoningRoute,
  resolveReasoningEffort,
  summarizeWithChain,
} from '../lib/summary.js';

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({
      name,
      pass: false,
      ms: Date.now() - started,
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

const TEST_BASE = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeSummary(body, section6 = '[filled by engine]') {
  return EN_HEADINGS.map((h, idx) => `${h}\n${idx === 5 ? section6 : idx === 8 ? body : 'Archived progress.'}`).join('\n\n');
}

function makeMockSession({ id = `w4-${randomUUID()}`, provider = 'openai', model = 'gpt-4o', maxTokens = 8192, reasoningEffort } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  let requestConfig = {
    provider,
    model,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  };
  return {
    id,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: requestConfig }),
    setRequestConfig(next) {
      requestConfig = { ...next };
    },
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message') return event.data?.message ?? event.data;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'assistant/message') return event.data?.message ?? event.data;
      if (event.type === 'tool/result') return event.data?.message ?? event.data;
      return undefined;
    },
    append(type, data, options) {
      const ev = {
        seq: events.length,
        time: Date.now(),
        type,
        data,
        ...(options?.surfaceOp ? { surfaceOp: options.surfaceOp } : {}),
        ...(options?.sourceEventSeqs ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
      };
      events.push(ev);
      if (options?.surfaceOp?.op === 'replace') {
        const sIdx = surface.nodes.indexOf(options.surfaceOp.startSeq);
        const eIdx = surface.nodes.indexOf(options.surfaceOp.endSeq);
        assert.ok(sIdx >= 0 && eIdx >= sIdx, 'invalid mock replace range');
        surface.nodes.splice(sIdx, eIdx - sIdx + 1, ev.seq);
        surface.replaceGeneration += 1;
      } else if (type === 'user/message' || type === 'assistant/message' || type === 'tool/result' || type === 'system/message') {
        surface.nodes.push(ev.seq);
      }
      return ev;
    },
  };
}

// ── 1. Wave 4 P0-1 Items A/B+B5/C/D ─────────────────────────────────────────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P0-1-item-A-unpunctuated-cn-questions-skipped-and-provenance-non-grant): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P0-1-item-B-actionState-and-B5-provenance-grants-and-exec-family): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P0-1-item-C-fenced-untrusted-split-and-item-D-seq35577-paraphrases): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 2. Wave 4 P1-1 / P1-6 / P1-5 ────────────────────────────────────────────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P1-1-ownedByPeer-and-P1-6-rule-ordinal-exclusions): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (W4-P1-5-auditCompaction-n80-latency-and-differential-equivalence): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 3. Wave 4 P1-2 / P1-3 / P1-4 / P1-7 / P2-2 ──────────────────────────────

await test('W4-P1-2-reservedCompletionTokens-ignores-stale-header-on-route-mismatch', async () => {
  const root = await mkdtemp(join(TEST_BASE, 'weave-w4-header-'));
  try {
    const config = resolveConfig({
      archiveDir: join(root, 'sessions'),
      windowProviderMap: { 'target-p/target-64k': 65536, 'big-p/big-200k': 200000 },
    }).config;
    const engine = new WeaveCompactionEngine(
      {
        on() {},
        provide() {},
        sessions: { async flush() { return true; } },
        llm: {
          resolveModelInfo: async (_p, model) =>
            model === 'target-64k'
              ? { contextWindow: 65536, defaultMaxTokens: 4096 }
              : { contextWindow: 200000, defaultMaxTokens: 64000 },
        },
        tokenMeter: {
          estimateMessage: () => 20,
          measure: (session) => {
            const nodes = session.surface.nodes.map((seq) => ({ seq, tokens: 20 }));
            return { nodes, totalTokens: nodes.length * 20 };
          },
        },
      },
      config,
    );

    const session = makeMockSession({ provider: 'big-p', model: 'big-200k', maxTokens: 64000 });
    session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Hi' }] }, { surfaceOp: 'append' });

    const mismatchedAgent = {
      session,
      options: { provider: 'target-p', model: 'target-64k' },
      model: { current: () => ({ provider: 'target-p', model: 'target-64k' }) },
    };
    assert.equal(engine._reservedCompletionTokens(mismatchedAgent, 4096, 'target-p', 'target-64k'), 4096);
    const budgetSpec = await engine._resolveSpec(mismatchedAgent, undefined, undefined, { budgetOnly: true });
    assert.equal(budgetSpec.messageBudgetTokens, 65536 - 4096);

    // Matching header route still honors header maxTokens
    session.setRequestConfig({ provider: 'target-p', model: 'target-64k', maxTokens: 8192 });
    assert.equal(engine._reservedCompletionTokens(mismatchedAgent, 4096, 'target-p', 'target-64k'), 8192);
    const matchedBudgetSpec = await engine._resolveSpec(mismatchedAgent, undefined, undefined, { budgetOnly: true });
    assert.equal(matchedBudgetSpec.messageBudgetTokens, 65536 - 8192);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('W4-P1-3-route-aware-auto-reasoning-effort-and-manual-overrides', async () => {
  assert.equal(isAnthropicReasoningRoute({ provider: 'anthropic', model: 'claude-sonnet-4' }), true);
  assert.equal(isAnthropicReasoningRoute({ provider: 'bedrock', model: 'anthropic.claude-3-7' }), true);
  assert.equal(isAnthropicReasoningRoute({ provider: 'deepseek', model: 'deepseek-chat' }), false);

  // 'auto': Anthropic inherits; non-Anthropic caps active to 'low'; thinking OFF stays undefined
  assert.equal(resolveReasoningEffort('high', 'auto', { provider: 'anthropic', model: 'claude-sonnet-4' }), 'high');
  assert.equal(resolveReasoningEffort('xhigh', 'auto', { provider: 'anthropic', model: 'claude-opus-4' }), 'xhigh');
  assert.equal(resolveReasoningEffort('high', 'auto', { provider: 'deepseek', model: 'deepseek-reasoner' }), 'low');
  assert.equal(resolveReasoningEffort('minimal', 'auto', { provider: 'deepseek', model: 'deepseek-reasoner' }), 'minimal');
  assert.equal(resolveReasoningEffort(undefined, 'auto', { provider: 'anthropic', model: 'claude-sonnet-4' }), undefined);
  assert.equal(resolveReasoningEffort(null, 'auto', { provider: 'deepseek', model: 'deepseek-chat' }), undefined);

  // Explicit user selection overrides route defaults
  assert.equal(resolveReasoningEffort(undefined, 'low', { provider: 'anthropic', model: 'claude-sonnet-4' }), 'low');
  assert.equal(resolveReasoningEffort('high', 'medium', { provider: 'deepseek', model: 'deepseek-chat' }), 'medium');
  assert.equal(resolveReasoningEffort('high', 'none', { provider: 'anthropic', model: 'claude-sonnet-4' }), undefined);
  assert.equal(resolveReasoningEffort('high', 'inherit', { provider: 'deepseek', model: 'deepseek-reasoner' }), 'high');

  const runWith = async ({ provider, model, primaryEffort, policy }) => {
    const calls = [];
    await summarizeWithChain({
      ctx: {
        llm: {
          async *stream(opts) {
            calls.push(opts);
            yield { type: 'text-delta', text: 'Summary.' };
            yield { type: 'finish', kind: 'stop' };
          },
        },
      },
      agent: { session: { id: 'w4-effort' } },
      input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'History.' }] }] },
      chain: {
        targets: [
          {
            provider,
            model,
            ...(primaryEffort === undefined ? {} : { reasoningEffort: primaryEffort }),
          },
        ],
        source: 'session',
      },
      options: { retryCount: 0, retryDelayMs: 0, maxTokens: 4096, timeoutMs: 5000, language: 'en', reasoningEffortPolicy: policy },
      signal: new AbortController().signal,
    });
    return calls[0];
  };

  assert.equal((await runWith({ provider: 'anthropic', model: 'claude-sonnet-4', primaryEffort: 'high', policy: 'auto' })).reasoningEffort, 'high');
  assert.equal('reasoningEffort' in (await runWith({ provider: 'anthropic', model: 'claude-sonnet-4', primaryEffort: undefined, policy: 'auto' })), false);
  assert.equal((await runWith({ provider: 'deepseek', model: 'deepseek-chat', primaryEffort: 'high', policy: 'auto' })).reasoningEffort, 'low');
  assert.equal('reasoningEffort' in (await runWith({ provider: 'deepseek', model: 'deepseek-chat', primaryEffort: undefined, policy: 'auto' })), false);
  assert.equal((await runWith({ provider: 'deepseek', model: 'deepseek-chat', primaryEffort: undefined, policy: 'low' })).reasoningEffort, 'low');
});

await test('W4-P1-4-observationMaskingEnabled-UI-standalone-maxTokens-and-clear-rpc', async () => {
  assert.equal(DEFAULT_CONFIG.observationMaskingEnabled, true);
  assert.equal(normalizeObservationMaskingEnabled(false), false);

  const stand = validateSummaryConfig({ provider: '', model: '', maxTokens: 4096 });
  assert.equal(stand.ok, true);
  assert.equal(mergeSummaryConfig(DEFAULT_CONFIG, { maxTokens: 4096 }).maxTokens, 4096);

  const pol = resolveTargetPolicy(
    resolveConfig({ modelPolicies: [{ provider: 'p', model: 'm', observationMaskingEnabled: false }] }).config,
    'p',
    'm',
  );
  assert.equal(pol.observationMaskingEnabled, false);

  const root = await mkdtemp(join(TEST_BASE, 'weave-w4-ui-'));
  try {
    const file = join(root, 'summary-config.json');
    const saved = await handleSummaryConfigRpc(
      { method: 'set', params: { provider: 'p', model: 'm', maxTokens: 4096, observationMaskingEnabled: false } },
      file,
    );
    assert.equal(saved.config.maxTokens, 4096);
    assert.equal(saved.config.observationMaskingEnabled, false);

    const clearedKeepHot = await handleSummaryConfigRpc({ method: 'clear' }, file);
    assert.equal(clearedKeepHot.cleared, false);
    assert.equal(clearedKeepHot.config.provider, '');
    assert.equal(clearedKeepHot.config.model, '');
    assert.equal(clearedKeepHot.config.maxTokens, null);
    assert.equal(clearedKeepHot.config.observationMaskingEnabled, false);

    // Mount lib/client.js in ZH & verify weave-observation-masking + 'auto' reasoning default
    const clientSource = readFileSync(join(REPO_ROOT, 'lib/client.js'), 'utf8');
    const states = [];
    const effects = [];
    let stateIndex = 0;
    let effectIndex = 0;
    let Section = null;
    let mod = null;
    let dictionaries = null;
    const pendingFetches = new Set();
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(declaration) {
            mod = declaration.factory(() => sandbox.React);
          },
        },
      },
      React: {
        createElement(type, props, ...children) {
          return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) };
        },
        useState(init) {
          const i = stateIndex++;
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
          return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
        },
        useEffect(cb) {
          const i = effectIndex++;
          if (!(i in effects)) effects[i] = { pending: true, callback: cb };
        },
      },
      fetch(_url, opts) {
        const payload = JSON.parse(opts.body);
        const task = (async () => {
          const value = payload.method === 'models'
            ? { providers: [{ provider: 'p', name: 'P', models: [{ id: 'm' }] }] }
            : await handleSummaryConfigRpc(payload, file);
          return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
        })();
        pendingFetches.add(task);
        void task.finally(() => pendingFetches.delete(task));
        return task;
      },
    };
    vm.runInNewContext(clientSource, sandbox);
    mod.apply({
      slots: {
        inject: (_n, cb) => cb(),
        register(desc, comp) { if (desc.name === 'settings.section') Section = comp; return () => {}; },
      },
      effect: (cb) => cb(),
      locale: { register: (_n, d) => { dictionaries = d; return () => {}; }, bind: () => (k) => dictionaries.zh[k] },
    });
    const render = () => {
      stateIndex = 0;
      effectIndex = 0;
      const tree = Section();
      for (const s of effects) if (s?.pending) { s.pending = false; s.callback(); }
      return tree;
    };
    const findNode = (node, pred) => {
      if (!node || typeof node !== 'object') return null;
      if (pred(node)) return node;
      for (const child of node.children ?? []) {
        const hit = findNode(child, pred);
        if (hit) return hit;
      }
      return null;
    };
    render();
    for (let i = 0; i < 4; i++) {
      if (pendingFetches.size > 0) await Promise.all([...pendingFetches]);
      await new Promise((r) => setImmediate(r));
      render();
    }
    assert.equal(findNode(render(), (n) => n.props?.id === 'weave-observation-masking')?.props.value, 'false');
    assert.equal(findNode(render(), (n) => n.props?.id === 'weave-summary-reasoning-effort')?.props.value, 'auto');
    findNode(render(), (n) => n.props?.id === 'weave-observation-masking').props.onChange({ target: { value: 'true' } });
    findNode(render(), (n) => n.props?.id === 'weave-summary-reasoning-effort').props.onChange({ target: { value: 'low' } });
    render();
    findNode(render(), (n) => n.type === 'button' && n.children.includes(dictionaries.zh.save)).props.onClick();
    if (pendingFetches.size > 0) await Promise.all([...pendingFetches]);
    const finalCfg = readSummaryConfig(file, { strict: true });
    assert.equal(finalCfg.observationMaskingEnabled, true);
    assert.equal(finalCfg.summaryReasoningEffort, 'low');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('W4-P1-7-activeCompactions-end-race-and-P2-2-lastRunAt-cap-and-HISTORY_TOOLS-footprint', async () => {
  // P1-7: compaction/end clears activeCompactions even if fired when progressTracker active state changes
  const listeners = new Map();
  let registeredRoute = null;
  const dispose = mountGate(
    {
      on(name, cb) { listeners.set(name, cb); return () => {}; },
      provide() {},
      get(name) { return name === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : null; },
      inject(deps, cb) {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          return cb({
            effect: (fn) => fn(),
            webServer: {
              host: '127.0.0.1',
              register(route) { registeredRoute = route; return () => {}; },
            },
          });
        }
        return () => {};
      },
    },
    {},
  );
  try {
    const rpc = (body) =>
      new Promise((resolveRes) => {
        const req = Object.assign(new EventEmitter(), {
          method: 'POST',
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' },
        });
        const out = { statusCode: 200, body: '' };
        const res = {
          set statusCode(code) { out.statusCode = code; },
          get statusCode() { return out.statusCode; },
          setHeader() {},
          end(chunk = '') { out.body = String(chunk); resolveRes(JSON.parse(out.body)); },
        };
        const p = registeredRoute.handler(req, res);
        req.emit('data', Buffer.from(JSON.stringify(body)));
        req.emit('end');
        Promise.resolve(p).catch(() => {});
      });

    const onSessionEvent = listeners.get('session/event');
    assert.ok(onSessionEvent);
    onSessionEvent({ id: 'sess-p1-7' }, { type: 'compaction/start', data: { turn: 3 } });
    const activeRes = await rpc({ method: 'status', params: { sessionId: 'sess-p1-7' } });
    assert.equal(activeRes.value.active, true);

    onSessionEvent({ id: 'sess-p1-7' }, { type: 'compaction/end', data: {} });
    const idleRes = await rpc({ method: 'status', params: { sessionId: 'sess-p1-7' } });
    assert.equal(idleRes.value.active, false);
    assert.equal(idleRes.value.phase, 'idle');
  } finally {
    dispose?.();
  }

  // P2-2: lastRunAt capped at 512 LRU entries and cleared by dispose()
  const mgr = new SessionMemoryManager({ ctx: {} });
  for (let i = 0; i < 600; i += 1) mgr._recordLastRunAt(`s-${i}`, 1000 + i);
  assert.equal(mgr.lastRunAt.size, 512);
  assert.equal(mgr.lastRunAt.has('s-0'), false);
  assert.equal(mgr.lastRunAt.has('s-87'), false);
  assert.equal(mgr.lastRunAt.has('s-88'), true);
  assert.equal(mgr.lastRunAt.has('s-599'), true);
  mgr.dispose();
  assert.equal(mgr.lastRunAt.size, 0);
  assert.equal(mgr.disposed, true);

  // HISTORY_TOOLS + context_compact compact schema check
  const registeredTools = [];
  registerCompactionTool({ tools: { register(t) { registeredTools.push(t); return () => {}; } } }, { config: DEFAULT_CONFIG, trigger: async () => ({}) });
  const allTools = [...HISTORY_TOOLS, ...registeredTools].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters ?? t.inputSchema }));
  const totalSchemaChars = JSON.stringify(allTools).length;
  const readSpec = allTools.find((t) => t.name === 'history_read');
  assert.ok(readSpec);
  assert.ok(JSON.stringify(readSpec).length < 2000, `history_read schema too large: ${JSON.stringify(readSpec).length}`);
  assert.ok(totalSchemaChars < 4000, `4-tool schema too large: ${totalSchemaChars}`);
  assert.equal((readSpec.parameters.required ?? []).includes('compactionId'), false);
  assert.ok(HISTORY_SNAPSHOT_WARNING.length <= 160);
});

// ── 4. New Audit Rule 1: Chinese scope_coordination & Standalone Summary ────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-audit-chinese-scope-coordination-gaps-and-standalone-summary-symmetry): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 5. New Audit Rule 2: English Spec Modals (EN_MODAL / NEGATION) ──────────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-audit-english-spec-modals-and-bare-may-exclusion): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 6. New Audit Rule 3: Exact Unit Equivalence & CLI Flags / Boolean Switches

await test('W4-audit-unit-family-exact-equivalence-and-mismatch-rejection', () => {
  const eqPairs = [
    ['Timeout must be 1000ms.', 'Timeout must stay 1s.'],
    ['Keep timeout at 60s.', 'Keep timeout at 1min.'],
    ['Cache TTL must be 60min.', 'Cache TTL must be 1h.'],
    ['Retention must be 24h.', 'Retention must be 1d.'],
    ['Max payload must be 1024KB.', 'Max payload must be 1MB.'],
    ['Memory cap must be 1024MB.', 'Memory cap must be 1GB.'],
    ['Retry delay must be 1.5s.', 'Retry delay must be 1500ms.'],
    ['Buffer limit: 0.5GB.', 'Buffer limit: 512MB.'],
    ['Keep timeout_ms: 1000.', 'Keep timeout_ms: 1s.'],
  ];
  for (const [src, eqSum] of eqPairs) {
    const r = auditCompaction({ userMessages: [{ seq: 1, text: src }], summaryText: eqSum, checkpointText: eqSum });
    assert.deepEqual(r.lost, [], `expected exact unit equivalence for "${src}" -> "${eqSum}", got ${JSON.stringify(r)}`);
  }

  // scalarRequirement keeps direct unit/value contract intact
  assert.deepEqual(scalarRequirement('Timeout must be 1000ms.'), {
    subject: 'timeout',
    family: 'duration',
    value: 1000,
    unit: 'ms',
  });

  const nonEqPairs = [
    ['Timeout must be 1000ms.', 'Timeout must stay 2s.'],
    ['Max payload must be 1024KB.', 'Max payload must be 1000KB.'],
    ['Keep timeout at 60s.', 'Keep timeout at 60min.'],
    ['Retention must be 1 month.', 'Retention must be 30d.'],
  ];
  for (const [src, badSum] of nonEqPairs) {
    const r = auditCompaction({ userMessages: [{ seq: 1, text: src }], summaryText: badSum, checkpointText: badSum });
    assert.ok(r.lost.length > 0, `expected rejection for non-equivalent "${src}" -> "${badSum}"`);
  }
});

await test('W4-audit-generic-cli-flags-and-boolean-switches-and-linear-runtime', () => {
  // Valid CLI flag & boolean switch preservations / algebraic negations
  for (const [src, okSum] of [
    ['Always pass --dry-run for deploys.', 'Always run deploys with --dry-run.'],
    ['Never omit --dry-run for deploys.', 'Always pass --dry-run for deploys.'],
    ['Never use --no-verify on commits.', 'Commits must always pass --verify.'],
    ['Keep strictMode: true in config.', 'Config keeps strictMode: true.'],
    ['Do not set strictMode: true.', 'Keep strictMode: false.'],
    ['Update strictMode: false -> true.', 'Set strictMode: true.'],
  ]) {
    const r = auditCompaction({ userMessages: [{ seq: 1, text: src }], summaryText: okSum, checkpointText: okSum });
    assert.deepEqual(r.lost, [], `expected pass for "${src}" -> "${okSum}", got ${JSON.stringify(r)}`);
  }

  // CLI flag & arbitrary boolean switch polarity flips
  for (const [src, badSum] of [
    ['Always pass --dry-run for deploys.', 'Deploy without --dry-run.'],
    ['Always pass --dry-run for deploys.', 'Deploy with --no-dry-run.'],
    ['Never run with --force.', 'Run with --force.'],
    ['禁止使用 --force 进行部署。', '允许使用 --force 进行部署。'],
    ['部署时不要去掉 --dry-run。', '部署时去掉 --dry-run。'],
    ['Never use --no-verify on commits.', 'Commits may use --no-verify.'],
    ['Keep strictMode: false in config.', 'Set strictMode: true in config.'],
    ['Must set retry=false for payment.', 'Payment uses retry=true.'],
    ['Keep custom_gate_x=false for worker.', 'Set custom_gate_x=true for worker.'],
  ]) {
    const r = auditCompaction({ userMessages: [{ seq: 1, text: src }], summaryText: badSum, checkpointText: badSum });
    assert.ok(r.lost.some((item) => item.reason === 'polarity'), `expected polarity flip for "${src}" -> "${badSum}", got ${JSON.stringify(r)}`);
  }

  // Pathological 25KB input linear-time guarantee
  const huge = 'Must pass `--dry-run` ' + 'a'.repeat(20000) + ' and keep customGateY=true and never use --no-verify ' + 'b'.repeat(5000);
  const t0 = performance.now();
  const stress = auditCompaction({ userMessages: [{ seq: 1, text: huge }], summaryText: huge, checkpointText: huge });
  const elapsed = performance.now() - t0;
  assert.deepEqual(stress.lost, []);
  assert.ok(elapsed < 250, `expected linear regex performance < 250ms, got ${elapsed.toFixed(2)}ms`);
  void approxTokens;
});

// ── 7. Issue #11 Attempt 3/4/5 Exact Provenance & Question Regression ──────

// [ARCHIVED v0.8.0 Step 2 A1 (W4-issue11-tim1122-repro-questions-and-attempt-3-4-5-provenance-passes-with-security-controls): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 8. v0.9.0 Pre-Release Fixes (#308/#309) ────────────────────────────────
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;

function _v090MakeV2Summary(userLines = [], extra = {}) {
  const userSection = userLines.length > 0
    ? userLines.map((u) => `> ${u}`).join('\n')
    : '(none)';
  return [
    `## 1. ${_v090EnV2Titles[0]}`,
    extra.sec1 ?? 'Keep existing API contract unchanged.',
    '',
    `## 2. ${_v090EnV2Titles[1]}`,
    extra.sec2 ?? 'Build succeeded locally; runtime verification pending.',
    '',
    `## 3. ${_v090EnV2Titles[2]}`,
    extra.sec3 ?? 'Continue reviewing remaining tasks.',
    '',
    `## 4. ${_v090EnV2Titles[3]}`,
    userSection,
  ].join('\n');
}

function _v090MakeMemorySession(entries = []) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const session = {
    id: `sess-${randomUUID()}`,
    surface,
    get seq() { return events.length; },
    eventAt: (i) => events[i],
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    toolHistory: () => [],
    deriveEventMessage(e) {
      if (!e) return undefined;
      if (e.type === 'assistant/message') return e.data.message;
      if (e.type?.endsWith('/message')) return e.data;
      return undefined;
    },
    append(type, data, options = {}) {
      const event = { seq: events.length, type, data };
      events.push(event);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const start = surface.nodes.indexOf(op.startSeq);
        const end = surface.nodes.indexOf(op.endSeq);
        surface.nodes.splice(start, end - start + 1, event.seq);
        surface.replaceGeneration += 1;
      } else if (op === 'append') {
        surface.nodes.push(event.seq);
      }
      return event;
    },
  };
  for (const item of entries) {
    if (item.role === 'system') {
      session.append('system/message', { id: randomUUID(), role: 'system', content: [{ type: 'text', text: item.text }] }, { surfaceOp: 'append' });
    } else if (item.role === 'user') {
      session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: item.text }], source: { kind: item.sourceKind ?? 'user' } }, { surfaceOp: 'append' });
    } else if (item.role === 'assistant') {
      session.append('assistant/message', { message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: item.text }], source: { kind: 'fixture' } } }, { surfaceOp: 'append' });
    }
  }
  return { session, events, surface };
}

// ── Fix 1: Neutral header, truncation, Tier 0/1/2 & hard checks ──────────────

await test('fix1-neutral-pinned-header-legacy-strip-and-chronological-truncation', () => {
  const renderedZh = _v090RenderPinned([{ seq: 2, text: 'rule A' }], { language: 'zh', hasSoftProvenance: true });
  const renderedEn = _v090RenderPinned([{ seq: 2, text: 'rule A' }], { language: 'en', hasSoftProvenance: true });
  assert.match(renderedZh, /^<pinned-source-rules order="chronological">/);
  assert.doesNotMatch(renderedZh, /verbatim-user-override|一律以用户原话为准/);
  assert.match(renderedZh, /二次确认/);
  assert.match(renderedEn, /^<pinned-source-rules order="chronological">/);
  assert.doesNotMatch(renderedEn, /verbatim-user-override/i);
  assert.match(renderedEn, /re-confirm with the user/i);

  const legacy = '<pinned-source-rules priority="verbatim-user-override">\nOld header\n- [seq 1] x\n</pinned-source-rules>\n\nBody';
  assert.equal(_v090StripPinned(legacy), 'Body');

  // > 3 rules retains the newest 3 and renders them in chronological (seq ascending) order.
  const { session } = _v090MakeMemorySession([
    { role: 'system', text: 'sys' },
    { role: 'user', text: 'Keep rule alpha intact.' },
    { role: 'user', text: 'Keep rule beta intact.' },
    { role: 'user', text: 'Keep rule gamma intact.' },
    { role: 'user', text: 'Keep rule delta intact.' },
  ]);
  const userMessages = [1, 2, 3, 4].map((seq) => ({ seq, sourceKind: 'user', text: session.eventAt(seq).data.content[0].text }));
  const built = _v090BuildFallback({
    blockingLost: [
      { reason: 'coverage', seq: 4, line: 'Keep rule delta intact.' },
      { reason: 'coverage', seq: 2, line: 'Keep rule beta intact.' },
      { reason: 'coverage', seq: 1, line: 'Keep rule alpha intact.' },
      { reason: 'coverage', seq: 3, line: 'Keep rule gamma intact.' },
    ],
    session,
    userMessages,
    language: 'en',
  });
  assert.equal(built.ok, true);
  assert.equal(built.payload.auditFallback.pinnedCount, 3);
  assert.deepEqual(built.payload.auditFallback.seqs, [2, 3, 4]);
  assert.equal(built.payload.auditFallback.truncated, true);
  const blockText = built.payload.pinnedRulesBlock;
  assert.ok(blockText.indexOf('[seq 2]') < blockText.indexOf('[seq 3]') && blockText.indexOf('[seq 3]') < blockText.indexOf('[seq 4]'), 'retained newest rules must render chronologically');

  // Byte/token budget shrinking keeps the newest fitting rules (not oldest) and renders them chronologically.
  const mediumRule = 'Keep recent budget rule ' + 'x'.repeat(580);
  const sShrink = _v090MakeMemorySession([
    { role: 'system', text: 'sys' },
    { role: 'user', text: `${mediumRule} one.` },
    { role: 'user', text: `${mediumRule} two.` },
    { role: 'user', text: `${mediumRule} three.` },
  ]);
  const shrinkMsgs = [1, 2, 3].map((seq) => ({ seq, sourceKind: 'user', text: sShrink.session.eventAt(seq).data.content[0].text }));
  const builtShrink = _v090BuildFallback({
    blockingLost: [1, 2, 3].map((seq) => ({ reason: 'coverage', seq, line: sShrink.session.eventAt(seq).data.content[0].text })),
    session: sShrink.session,
    userMessages: shrinkMsgs,
    language: 'en',
  });
  assert.equal(builtShrink.ok, true);
  assert.deepEqual(builtShrink.payload.auditFallback.seqs, [2, 3]);
  assert.equal(builtShrink.payload.auditFallback.truncated, true);
  assert.ok(builtShrink.payload.pinnedRulesBlock.indexOf('[seq 2]') < builtShrink.payload.pinnedRulesBlock.indexOf('[seq 3]'));

  // Oversized single rule (>2048B/400tok) fails gracefully with no crash; caller omits quotes and still commits.
  const hugeText = 'Keep parameter ' + 'x'.repeat(2400);
  const sHuge = _v090MakeMemorySession([
    { role: 'system', text: 'sys' },
    { role: 'user', text: hugeText },
  ]);
  const builtHuge = _v090BuildFallback({
    blockingLost: [{ reason: 'coverage', seq: 1, line: hugeText }],
    session: sHuge.session,
    userMessages: [{ seq: 1, sourceKind: 'user', text: hugeText }],
    language: 'en',
  });
  assert.equal(builtHuge.ok, false);
  assert.ok(['exceeds_max_bytes', 'exceeds_pin_tokens'].includes(builtHuge.skippedReason));
});

await test('fix1-tier2-max-one-retry-and-fallback-on-retry-failure-or-hard-reject', async () => {
  const tier2 = _v090ClassifyTier2([
    { code: 'CONSTRAINT_LOST', constraintReason: 'value', lost: [{ reason: 'value' }] },
    { code: 'CONSTRAINT_LOST', constraintReason: 'provenance', provenanceKind: 'revoked', lost: [{ reason: 'provenance', kind: 'revoked' }] },
    { code: 'PROGRESS_FACT_CONFLICT', lost: [] },
  ]);
  assert.equal(tier2.length, 0, 'Tier 1 findings must not trigger Tier 2 retry');
  const tier2Pos = _v090ClassifyTier2([
    { code: 'CONSTRAINT_POLARITY_LOST', lost: [] },
    { code: 'RETIRED_MEMORY_REINTRODUCED', lost: [] },
    { code: 'CONSTRAINT_LOST', constraintReason: 'provenance', provenanceKind: 'untrusted-source', lost: [] },
  ]);
  assert.equal(tier2Pos.length, 3);

  // Even with retryCount: 4, Tier 2 retries at most +1 time and never fails when retry also hits Tier 2
  let calls = 0;
  const accepted = await _v090SummarizeWithChain({
    ctx: {
      llm: {
        async *stream() {
          calls += 1;
          yield { type: 'text-delta', text: _v090MakeV2Summary() };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    },
    agent: {},
    input: { messages: [] },
    chain: { targets: [{ provider: 'p', model: 'm' }] },
    options: {
      retryCount: 4,
      retryDelayMs: 0,
      maxTokens: 2048,
      timeoutMs: 5000,
      language: 'en',
      validate: (result) => ({
        ok: false,
        tier2Retry: true,
        code: 'CONSTRAINT_POLARITY_LOST',
        message: 'tier2 test',
        audit: { lost: [] },
        fallbackResult: { ...result, rawText: 'pinned-fallback', pinnedRulesBlock: '<pinned-source-rules order="chronological"></pinned-source-rules>' },
      }),
    },
    signal: new AbortController().signal,
  });
  assert.equal(calls, 2, 'must retry at most once');
  assert.equal(accepted.rawText, 'pinned-fallback');

  // When attempt 2 throws a network error, falls back to attempt 1 draft instead of failing
  calls = 0;
  const recovered = await _v090SummarizeWithChain({
    ctx: {
      llm: {
        async *stream() {
          calls += 1;
          if (calls === 2) throw Object.assign(new Error('boom'), { code: 'ECONNRESET' });
          yield { type: 'text-delta', text: _v090MakeV2Summary() };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    },
    agent: {},
    input: { messages: [] },
    chain: { targets: [{ provider: 'p', model: 'm' }] },
    options: {
      retryCount: 4,
      retryDelayMs: 0,
      maxTokens: 2048,
      timeoutMs: 5000,
      language: 'en',
      validate: (result) => ({
        ok: false,
        tier2Retry: true,
        code: 'RETIRED_MEMORY_REINTRODUCED',
        message: 'tier2 test',
        audit: { lost: [] },
        fallbackResult: { ...result, rawText: 'first-draft-fallback' },
      }),
    },
    signal: new AbortController().signal,
  });
  assert.equal(calls, 2);
  assert.equal(recovered.rawText, 'first-draft-fallback');
});

await test('fix1-audit-disabled-skips-semantic-audit-and-keeps-hard-guards', () => {
  const { session, surface } = _v090MakeMemorySession([
    { role: 'system', text: 'System prompt.' },
    { role: 'user', text: 'Task specification alpha.' },
    { role: 'assistant', text: 'Work details. '.repeat(250) },
  ]);
  const shadowedSeqs = [1, 2];
  const sel = _v090SelectSessionMemory(session, shadowedSeqs, { maxMessages: 2, maxTokens: 400, _v090ApproxTokens });
  let auditCalls = 0;
  const buildBlocks = (summary) => summary;
  const okOutcome = _v090Compile({
    rawText: _v090MakeV2Summary(sel.preserved.map((p) => p.text)),
    language: 'en',
    format: 'v2',
    session,
    shadowedSeqs,
    preserved: sel.preserved,
    expectedUserMessages: [...sel.active, ...sel.retained],
    memorySelection: sel,
    policy: { auditEnabled: false },
    buildBlocks,
    estimateTokens: (blocks) => _v090ApproxTokens(_v090BlocksToText(blocks)),
    shadowedTokenCount: 99999,
    shadowedCanonicalBytes: 999999,
    surfaceNodes: surface.nodes,
    replaceGeneration: 0,
    runAudit: () => {
      auditCalls += 1;
      return { lost: [{ seq: 1, reason: 'polarity', line: 'x' }] };
    },
  });
  assert.equal(okOutcome.ok, true);
  assert.equal(auditCalls, 0, 'auditEnabled=false must skip semantic audit entirely');
  assert.equal(okOutcome.pinnedRulesBlock, undefined);

  // Hard checks remain strictly enforced even with auditEnabled=false
  const emptyFail = _v090Compile({
    rawText: '',
    language: 'en',
    format: 'v2',
    session,
    shadowedSeqs,
    preserved: sel.preserved,
    policy: { auditEnabled: false },
    buildBlocks,
    estimateTokens: (blocks) => _v090ApproxTokens(_v090BlocksToText(blocks)),
    shadowedTokenCount: 99999,
    shadowedCanonicalBytes: 999999,
  });
  assert.equal(emptyFail.ok, false);
  const badStruct = _v090Compile({
    rawText: 'no headings here',
    language: 'en',
    format: 'v2',
    session,
    shadowedSeqs,
    preserved: sel.preserved,
    policy: { auditEnabled: false },
    buildBlocks,
    estimateTokens: (blocks) => _v090ApproxTokens(_v090BlocksToText(blocks)),
    shadowedTokenCount: 99999,
    shadowedCanonicalBytes: 999999,
  });
  assert.equal(badStruct.ok, false);
  const notSmaller = _v090Compile({
    rawText: _v090MakeV2Summary(sel.preserved.map((p) => p.text)),
    language: 'en',
    format: 'v2',
    session,
    shadowedSeqs,
    preserved: sel.preserved,
    policy: { auditEnabled: false },
    buildBlocks,
    estimateTokens: () => 5000,
    shadowedTokenCount: 100,
    shadowedCanonicalBytes: 999999,
  });
  assert.equal(notSmaller.ok, false);
  assert.equal(notSmaller.code, 'SUMMARY_NOT_SMALLER');
});

await test('fix1-randomized-advisory-audit-does-not-block-reuse', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-fix1-reuse-'));
  try {
    // Fixed-seed deterministic generator ensuring EVERY path (span-commit, parallel-fold, continuation, JIT, reuse) sees pass/value/polarity
    const seenByPath = { span: new Set(), parallel: new Set(), cont: new Set(), jit: new Set(), reuse: new Set() };
    let modeOverride = null;
    const policy = _v090ResolveConfig({ archiveDir: join(root, 'archive'), archiveEnabled: true, auditEnabled: true, summaryRetryCount: 2, summaryRetryDelayMs: 0, retainTokens: 1, preserveRecentMessages: 0, preserveRecentUserTokens: 0 }).config;
    const makeCtxFor = (kind, pathKey) => ({
      on() {}, provide() {}, logger: { info() {}, warn() {} }, sessions: { async flush() {} },
      tokenMeter: { measure: (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: seq >= 2 && s.eventAt(seq)?.type === 'assistant/message' ? 400 : 12 })), totalTokens: 1000 }) },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: 200000, maxOutputTokens: 4096 }),
        async *stream() {
          const mode = modeOverride ?? 0;
          seenByPath[pathKey].add(mode);
          const text = kind === 'cont'
            ? (mode === 0 ? '## Goal\nNever delete backups.\n## State\nWorking.\n## Next\nContinue.\n## Uncertain\nNone.'
              : mode === 1 ? '## Goal\nKeep retries=9.\n## State\nWorking.\n## Next\nContinue.\n## Uncertain\nNone.'
              : '## Goal\nAllow deleting backups.\n## State\nWorking.\n## Next\nContinue.\n## Uncertain\nNone.')
            : _v090MakeV2Summary(['[filled by engine]'], {
              sec1: mode === 0 ? 'Never delete backups. Keep retries=3.' : mode === 1 ? 'Keep retries=9.' : 'Allow deleting backups.',
            });
          yield { type: 'text-delta', text };
          yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    });
    const cap = { targets: [{ provider: 'p', model: 'm', key: '["p","m"]', window: 200000, output: 4096, margin: 0, inputRatio: 0.9, maxInputBytes: 200000, scale: 1 }], shrinkLimit: Infinity };

    let seed = 20261223;
    const permOrder = [0, 1, 2].sort(() => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed & 1) ? 1 : -1; });
    for (const mode of permOrder) {
      modeOverride = mode;
      // 1) span-commit
      const s1 = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Never delete backups. Keep retries=3.' }, { role: 'assistant', text: 'Detail '.repeat(450) }, { role: 'user', text: 'Continue.' }]);
      const e1 = new _v090Engine(makeCtxFor('span', 'span'), policy);
      e1._measure = async (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: seq === 2 ? 2500 : 12 })), totalTokens: 2536 });
      const r1 = await e1.compactNow({ session: s1.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) }, new AbortController().signal);
      assert.ok(r1?.compactionId);
      e1.dispose();

      // 2) parallel-fold
      const s2 = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Never delete backups. Keep retries=3.' }, { role: 'assistant', text: 'Detail '.repeat(450) }, { role: 'user', text: 'Continue.' }]);
      const e2 = new _v090Engine(makeCtxFor('span', 'parallel'), policy);
      const spec2 = e2._buildPrecomputedSliceSpec(s2.session, [1, 2], policy);
      const r2 = await _v090GeneratePrecomputed(e2, { session: s2.session, agent: { session: s2.session, options: { provider: 'p', model: 'm' } }, policy, targets: { targets: [{ provider: 'p', model: 'm' }] }, capacity: cap, signal: new AbortController().signal, spec: spec2, referenceMessages: [] });
      assert.ok(r2?.checkpointBlocks?.length);
      e2.dispose();

      // 3) continuation-runner
      const s3 = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Never delete backups. Keep retries=3.' }, { role: 'assistant', text: 'Detail '.repeat(450) }]);
      const r3 = await _v090PrepareContinuation({ ctx: makeCtxFor('cont', 'cont'), agent: { session: s3.session, options: { provider: 'p', model: 'm' } }, session: s3.session, seqs: [1, 2], policy, capacity: cap, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: `cmp-rand-${mode}`, signal: new AbortController().signal, archiveRoot: join(root, `arc-${mode}`) });
      assert.ok(r3?.checkpointBlocks?.length);

      // 4) background session-memory JIT
      const sJit = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Never delete backups. Keep retries=3.' }, { role: 'assistant', text: 'Detail '.repeat(1200) }, { role: 'user', text: 'Tail.' }]);
      const eJit = new _v090Engine(makeCtxFor('span', 'jit'), { ...policy, sessionMemoryEnabled: true, sessionMemoryMode: 'continuous', sessionMemoryMinTokens: 200, sessionMemoryCooldownMs: 0, retainTokens: 1, preserveRecentMessages: 0, preserveRecentUserTokens: 0 });
      eJit._measure = async (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: seq === 2 ? 8000 : 12 })), totalTokens: 8036 });
      const mgr = new SessionMemoryManager(eJit);
      const sched = await mgr.maybeSchedule({ session: sJit.session, agent: { session: sJit.session, options: { provider: 'p', model: 'm' } }, policy: { ...policy, sessionMemoryEnabled: true, sessionMemoryMode: 'continuous', sessionMemoryMinTokens: 200, sessionMemoryCooldownMs: 0, retainTokens: 1, preserveRecentMessages: 0, preserveRecentUserTokens: 0 }, measurement: { nodes: sJit.session.surface.nodes.map((seq) => ({ seq, tokens: seq === 2 ? 8000 : 12 })), totalTokens: 8036 } });
      assert.equal(sched.scheduled, true);
      const jitRes = await sched.promise;
      assert.equal(jitRes.ok, true, `JIT failed for mode=${mode}: ${JSON.stringify(jitRes)}`);
      eJit.dispose();

      // 5) session-memory reuse
      const s4 = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Never delete backups. Keep retries=3.' }, { role: 'assistant', text: 'Detail '.repeat(450) }]);
      seenByPath.reuse.add(mode);
      const e4 = {
        log() {},
        _estimateCheckpointTokens: (blocks) => _v090ApproxTokens(_v090BlocksToText(blocks)),
        _shadowedTokens: () => 5000,
        _getBudgetSpec: () => ({ preserveUserTokens: 200 }),
        _buildSpanCheckpointWithMetadata: (opts) => _v090BuildSpanCheckpoint(e4, opts),
        _audit: () => ({
          lost: mode === 0 ? [] : mode === 1 ? [{ seq: 1, reason: 'value', line: 'Keep retries=3.' }] : [{ seq: 1, reason: 'polarity', line: 'Never delete backups.' }],
        }),
      };
      const r4 = _v090ValidateReuse(e4, s4.session, { coveredSeqs: [1, 2], mode: 'exact', memory: { rawText: _v090MakeV2Summary(['Never delete backups. Keep retries=3.']), language: 'en' } }, policy);
      assert.ok(r4 && r4.fromSessionMemory === true);
    }
    for (const [pathKey, set] of Object.entries(seenByPath)) {
      assert.deepEqual([...set].sort(), [0, 1, 2], `${pathKey} must cover pass, value, and polarity`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── Fix 2: Archive redaction preserves code RHS expressions ──────────────────

await test('fix2-archive-preserves-code-rhs-redacts-literals-and-is-idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-fix2-archive-'));
  try {
    const codeLines = [
      'const accessToken = getToken();',
      'const accessToken = await login(user);',
      'export const JWT_SECRET = process.env.JWT_SECRET;',
      'accessToken: AUTH.ACCESS_TOKEN,',
      'const password = form.password;',
    ];
    const secretLines = [
      'JWT_SECRET=supersecretjwtvalue123456',
      'SESSION_SECRET=mysessionsecretvalue987654',
      'AUTH_TOKEN=myauthtokenvalue1234567890',
      'const accessToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def";',
      'Cookie: session=abcd1234efgh5678ijkl',
    ];
    const payloadText = [...codeLines, ...secretLines].join('\n');
    const { session: arcSession } = _v090MakeMemorySession([
      { role: 'system', text: 'System.' },
      { role: 'assistant', text: payloadText },
    ]);
    const archive = new _v090CompactionArchive({ root });
    const written = await archive.writeSpan({
      sessionId: arcSession.id,
      compactionId: 'cmp-fix2',
      entries: _v090SpanEntries(arcSession, [1]),
    });
    assert.ok(written);
    const read = await archive.readSpan(arcSession.id, 'cmp-fix2');
    assert.equal(read.ok, true);
    const archivedText = read.entries[0].event.data.message.content[0].text;
    for (const line of codeLines) {
      assert.ok(archivedText.includes(line), `code line must survive verbatim: ${line}`);
    }
    for (const rawVal of [
      'supersecretjwtvalue123456',
      'mysessionsecretvalue987654',
      'myauthtokenvalue1234567890',
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
      'abcd1234efgh5678ijkl',
    ]) {
      assert.ok(!archivedText.includes(rawVal), `hardcoded literal must be redacted: ${rawVal}`);
    }
    // Idempotency
    const once = _v090RedactCredentials(payloadText);
    const twice = _v090RedactCredentials(once);
    assert.equal(twice, once);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── Fix 3: Message locale routing (en pure, zh clean, default bilingual) ─────

await test('fix3-message-locale-en-pure-zh-clean-bilingual-default-and-short-constraint', () => {
  assert.equal(_v090ResolveMessageLocale({}), 'bilingual');
  assert.equal(_v090ResolveMessageLocale({ language: 'auto' }), 'bilingual');
  assert.equal(_v090ResolveMessageLocale({ language: 'en' }), 'en');
  assert.equal(_v090ResolveMessageLocale({ language: 'zh' }), 'zh');
  assert.equal(_v090ResolveUiLocale({}), 'zh', '_v090ResolveUiLocale must remain unchanged');

  const codes = [
    'RECOVERY_REQUIRED', 'SUMMARY_TOOL_CALL', 'COMPACTION_INVALID_BUDGET',
    'COMPACTION_RETAIN_EXCEEDS_THRESHOLD', 'CONTEXT_WINDOW_EXCEEDED', 'BREAKER_BLOCK_POLICY',
    'COMPACTION_STOPPED', 'COMPACTION_REQUEST_BUDGET_EXCEEDED', 'COMPACTION_CAPACITY_BLOCKED',
    'SPAN_CHANGED', 'PROGRESS_FACT_CONFLICT', 'PROGRESS_SOURCE_INVALID',
    'CHECKPOINT_PRESERVED_UNREADABLE', 'CONTINUATION_TOOL_GROUP_OPEN',
    'RESUMABLE_COMPACTION_PENDING', 'CONTINUATION_PENDING_SOURCE_CHANGED',
    'CONTINUATION_PENDING_RANGE', 'ARCHIVE_SOURCE_INVALID', 'MEMORY_SOURCE_UNAVAILABLE',
    'SQLITE_RESTORE_UNSUPPORTED', 'BACKUP_RESTORE_UNAVAILABLE', 'BILI_BACKUP_FAILED',
    'TOKEN_METER_UNAVAILABLE', 'BILI_MIGRATION_PENDING_CONFLICT', 'RESUME_NO_PROGRESS',
    'BILI_MIGRATION_FAILED', 'TOOL_PAIRING_BROKEN', 'UNSUPPORTED_REASONING_EFFORT',
    'CONSTRAINT_POLARITY_LOST', 'CONSTRAINT_LOST', 'BILI_COEXISTENCE_CONFLICT',
    'BILI_PROXY_CONFLICT', 'SUMMARY_FOREIGN_BILI_FORMAT', 'NOTHING_TO_COMPACT',
    'CONTINUATION_REQUIREMENTS_TOO_LARGE', 'MAX_TOKENS', 'EMPTY_SUMMARY',
    'UNSUPPORTED_CONTENT', 'STATE_LOCKED', 'ARCHIVE_FAILED', 'EPERM',
    'EMPTY_RESPONSE', 'TRANSPORT', 'CORDIS_CONTEXT_ERROR', 'UNKNOWN',
  ];
  for (const code of codes) {
    const enText = failureExplanation({ code }, null, null, { locale: 'en' });
    assert.ok(!CJK_RE.test(enText), `explicit en must have zero CJK chars for ${code}: ${enText}`);
    const biText = failureExplanation({ code });
    assert.ok(CJK_RE.test(biText) && /[A-Za-z]{4,}/.test(biText), `default bilingual must include zh+en for ${code}: ${biText}`);
  }
  const provEn = failureExplanation({ code: 'CONSTRAINT_LOST', constraintReason: 'provenance', provenanceKind: 'revoked' }, null, null, { locale: 'en' });
  assert.ok(!CJK_RE.test(provEn) && provEn.length <= 150, `provenance en too long (${provEn.length}): ${provEn}`);
  const polZh = failureExplanation({ code: 'CONSTRAINT_POLARITY_LOST', constraintSeq: 5 }, null, null, { locale: 'zh' });
  const polEn = failureExplanation({ code: 'CONSTRAINT_POLARITY_LOST', constraintSeq: 5 }, null, null, { locale: 'en' });
  const lostZh = failureExplanation({ code: 'CONSTRAINT_LOST', constraintSeq: 5 }, null, null, { locale: 'zh' });
  const lostEn = failureExplanation({ code: 'CONSTRAINT_LOST', constraintSeq: 5 }, null, null, { locale: 'en' });
  for (const [label, s] of [['polZh', polZh], ['polEn', polEn], ['lostZh', lostZh], ['lostEn', lostEn]]) {
    assert.ok(s.length <= 150, `${label} must be <= 150 chars, got ${s.length}: ${s}`);
  }
  assert.ok(!CJK_RE.test(_v090SummaryTimeoutText({ code: 'SUMMARY_TIMEOUT', timeoutMs: 30000 }, { locale: 'en' })));
  assert.ok(CJK_RE.test(_v090SummaryTimeoutText({ code: 'SUMMARY_TIMEOUT', timeoutMs: 30000 })));
  assert.ok(!CJK_RE.test(_v090ContinuationBudgetText({ code: 'CONTINUATION_CALL_BUDGET', acceptedPages: 1, totalPages: 4, requests: 3 }, { locale: 'en' })));
  assert.ok(CJK_RE.test(_v090ContinuationBudgetText({ code: 'CONTINUATION_CALL_BUDGET', acceptedPages: 1, totalPages: 4, requests: 3 })));
  assert.ok(!CJK_RE.test(_v090DiagnosticText({ id: 'd1', status: 'saved', path: 'p', code: 'X', stage: 'summary', attempts: 1, auditWriteFailures: 0 }, { locale: 'en' })));

  // Command receipts obey locale
  const decorated = _v090DecorateCompactCommand({ name: 'compact', handler: async () => ({ kind: 'success', text: 'ok' }) }, {
    config: {},
    async armSkipCompactionOnce() {},
  });
  return (async () => {
    const helpBi = await decorated.handler({ rawArgs: 'help', agent: { session: { id: 's1' } } });
    assert.ok(CJK_RE.test(helpBi.text) && /Weave \/compact commands/.test(helpBi.text));
    const helpEn = await decorated.handler({ rawArgs: 'help', locale: 'en', agent: { session: { id: 's1' } } });
    assert.ok(!CJK_RE.test(helpEn.text));
    const helpZh = await decorated.handler({ rawArgs: 'help', locale: 'zh', agent: { session: { id: 's1' } } });
    assert.ok(CJK_RE.test(helpZh.text) && !/Weave \/compact commands/.test(helpZh.text));
  })();
});

// ── Fix 4: Turn-scoped /compact skip-once ────────────────────────────────────

await test('fix4-skip-once-spans-turn-resets-on-next-turn-and-rechecks-hard-guards', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-fix4-skip-'));
  try {
    let preStepHandler = null;
    let totalTokens = 8500;
    const { session } = _v090MakeMemorySession([
      { role: 'system', text: 'System.' },
      { role: 'user', text: 'Do work.' },
      { role: 'assistant', text: 'Result.' },
    ]);
    const ctx = {
      on(ev, fn) { if (ev === 'agent/pre-step') preStepHandler = fn; },
      provide() {},
      logger: { info() {}, warn() {} },
      sessions: { async flush() {} },
      tokenMeter: { measure: () => ({ nodes: [], totalTokens }) },
      llm: { async resolveModelInfo() { return { contextWindow: 12000 }; } },
    };
    const cfg = _v090ResolveConfig({ archiveDir: join(root, 'archive'), thresholdRatio: 0.6, headroomTokens: 1000, retainTokens: 500 }).config;
    const engine = new _v090Engine(ctx, cfg);
    engine.attachHooks?.(ctx);
    let compactCalls = 0;
    engine._measure = async () => ({ nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 100 })), totalTokens });
    engine._resolveSpec = async () => ({ messageBudgetTokens: 10000, thresholdTokens: 7000, contextWindow: 12000, retainTokens: 500 });
    engine.compactIfNeeded = async () => { compactCalls += 1; return null; };
    const agent = { session, options: { provider: 'p', model: 'm' } };

    const sig = new AbortController().signal;
    // 1. Same-turn multi-step tool loop skips soft pressure on step 0, 1, 2; next turn resumes
    await engine.armSkipCompactionOnce(session);
    assert.equal(engine.isSkipCompactionOnceArmed(session), true);
    let nextCalls = 0;
    await preStepHandler({ agent, turn: 1, step: 0, signal: sig }, async () => { nextCalls += 1; });
    assert.equal(engine.isSkipCompactionOnceArmed(session), false, 'active lease is not reported as armed');
    await preStepHandler({ agent, turn: 1, step: 1, signal: sig }, async () => { nextCalls += 1; });
    await preStepHandler({ agent, turn: 1, step: 2, signal: sig }, async () => { nextCalls += 1; });
    assert.equal(compactCalls, 0, 'all steps in turn 1 must skip soft pressure');
    assert.equal(nextCalls, 3);

    // Next turn (turn 2) resumes normal pressure compaction
    await preStepHandler({ agent, turn: 2, step: 0, signal: sig }, async () => { nextCalls += 1; });
    assert.equal(compactCalls, 1, 'turn 2 must resume compaction');

    // 2. Missing turn remains one-shot
    await engine.armSkipCompactionOnce(session);
    await preStepHandler({ agent, signal: sig }, async () => { nextCalls += 1; });
    await preStepHandler({ agent, signal: sig }, async () => { nextCalls += 1; });
    assert.equal(compactCalls, 2, 'missing turn must remain single-shot');

    // 3. Mid-turn hard overflow clears lease and stops immediately
    totalTokens = 8500;
    await engine.armSkipCompactionOnce(session);
    await preStepHandler({ agent, turn: 3, step: 0, signal: sig }, async () => {});
    totalTokens = 10500; // >= messageBudgetTokens (10000)
    await assert.rejects(() => preStepHandler({ agent, turn: 3, step: 1, signal: sig }, async () => {}));

    // 4. Fresh engine has zero residual skip-once leases
    const freshEngine = new _v090Engine(ctx, cfg);
    assert.equal(freshEngine.isSkipCompactionOnceArmed(session), false);
    engine.dispose();
    freshEngine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── #311 Astra Round-1 Regressions (P1-1..P1-4, P2-1..P2-4, P3-2) ───────────

await test('p1-1-2-redact-context-aware-and-multi-statement-idempotent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p112-'));
  try {
    const codeLines = [
      'const accessToken = getToken();',
      'const accessToken = await login(user);',
      'export const JWT_SECRET = process.env.JWT_SECRET;',
      'accessToken: AUTH.ACCESS_TOKEN,',
      'const password = form.password;',
    ];
    const bareLeaks = [
      ['DB_PASSWORD=response.accessToken', 'response.accessToken'],
      ['DB_PASSWORD=alpha.beta', 'alpha.beta'],
      ['DB_PASSWORD=summer.Fox', 'summer.Fox'],
      ['JWT_SECRET=test.case', 'test.case'],
      ['ACCESS_TOKEN=foo.bar', 'foo.bar'],
      ['SESSION_SECRET=foo.bar', 'foo.bar'],
      ['DB_PASSWORD=getToken()', 'getToken()'],
      ['DB_PASSWORD=foo(bar)', 'foo(bar)'],
    ];
    const multiStmts = [
      ['const accessToken = getToken();DB_PASSWORD=secret123', 'secret123', 'getToken()'],
      ['const accessToken = getToken();client_secret=literal', 'literal', 'getToken()'],
      ['const accessToken = foo(123);password=reallySecret;', 'reallySecret', 'foo(123)'],
      ['accessToken=getToken()\\nDB_PASSWORD=secret123', 'secret123', null],
    ];

    const payload = [...codeLines, ...bareLeaks.map(([l]) => l), ...multiStmts.map(([l]) => l)].join('\n');
    const { session: arcSession } = _v090MakeMemorySession([
      { role: 'system', text: 'System.' },
      { role: 'assistant', text: payload },
    ]);
    const archive = new _v090CompactionArchive({ root });
    await archive.writeSpan({ sessionId: arcSession.id, compactionId: 'cmp-p112', entries: _v090SpanEntries(arcSession, [1]) });
    const read = await archive.readSpan(arcSession.id, 'cmp-p112');
    assert.equal(read.ok, true);
    const archivedText = read.entries[0].event.data.message.content[0].text;

    for (const line of codeLines) {
      assert.ok(archivedText.includes(line), `code line must survive verbatim: ${line}`);
    }
    for (const [sample, secretVal] of bareLeaks) {
      assert.equal(_v090ContainsSecret(sample), true, `containsSecretCredential must detect bare leak: ${sample}`);
      const redacted = _v090RedactCredentials(sample);
      assert.equal(redacted.includes(secretVal), false, `bare leak must be redacted: ${sample} -> ${redacted}`);
      assert.equal(_v090RedactCredentials(redacted), redacted, `must be idempotent: ${sample}`);
      assert.equal(archivedText.includes(sample), false, `archive must redact bare leak: ${sample}`);
    }
    for (const [sample, secretVal, codeExpr] of multiStmts) {
      assert.equal(_v090ContainsSecret(sample), true, `containsSecretCredential must detect 2nd secret: ${sample}`);
      const once = _v090RedactCredentials(sample);
      assert.equal(once.includes(secretVal), false, `2nd secret must be redacted: ${sample} -> ${once}`);
      if (codeExpr) assert.ok(once.includes(codeExpr), `leading code expr must stay intact: ${sample} -> ${once}`);
      assert.equal(_v090RedactCredentials(once), once, `multi-statement redaction must be idempotent: ${sample}`);
      assert.equal(archivedText.includes(secretVal), false, `archive must redact 2nd secret in: ${sample}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p1-3-optional-tier2-retry-never-exhausts-continuation-budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p13-'));
  try {
    const makeContFixture = (nPages) => {
      const entries = [
        { role: 'system', text: 'System.' },
        { role: 'user', text: 'Never delete backups. Forget legacy YAML config.' },
      ];
      for (let i = 0; i < nPages; i += 1) {
        entries.push({ role: 'assistant', text: `Page ${i + 1} log ` + 'segment_token '.repeat(1400) });
      }
      return _v090MakeMemorySession(entries);
    };
    const makeTier2Ctx = () => {
      let n = 0;
      return {
        logger: { warn() {} },
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 1000000, maxOutputTokens: 4096 }),
          async *stream() {
            n += 1;
            const body = n % 2 === 1
              ? 'Allow deleting backups. Keep legacy YAML config enabled.'
              : 'May delete backups occasionally. Legacy YAML config retained.';
            yield { type: 'text-delta', text: `## Goal\n${body}\n## State\nProgress ok.\n## Next\nContinue.\n## Uncertain\nNone.` };
            yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } };
            yield { type: 'finish', kind: 'stop' };
          },
        },
      };
    };
    const cap = { targets: [{ provider: 'p', model: 'm', key: '["p","m"]', window: 1000000, output: 4096, margin: 0, inputRatio: 1, maxInputBytes: 24000, scale: 1 }], shrinkLimit: Infinity };

    // 8-page continuation across summaryRetryCount = 2, 4 and extra = 0, 1, 4
    for (const summaryRetryCount of [2, 4]) {
      for (const extra of [0, 1, 4]) {
        const { session } = makeContFixture(8);
        const policy = _v090ResolveConfig({ archiveEnabled: true, summaryRetryCount, summaryRetryDelayMs: 0, continuationMaxExtraCalls: extra, continuationMemoryBytes: 2048, summaryConcurrency: 1, summaryInputMaxBytes: 24000, maxSummaryChunks: 64 }).config;
        const res = await _v090PrepareContinuation({
          ctx: makeTier2Ctx(),
          agent: { session, options: { provider: 'p', model: 'm' } },
          session,
          seqs: session.surface.nodes.slice(1),
          policy,
          capacity: cap,
          chain: { targets: [{ provider: 'p', model: 'm' }] },
          compactionId: `cmp-p13-8-${summaryRetryCount}-${extra}`,
          signal: new AbortController().signal,
          archiveRoot: join(root, `arc-8-${summaryRetryCount}-${extra}`),
        });
        assert.ok(res?.checkpointBlocks?.length, `8-page failed for retry=${summaryRetryCount}, extra=${extra}`);
      }
    }

    // 16-page concurrent Map-Reduce (concurrency=3, extra=4)
    const { session: mrSess } = makeContFixture(16);
    const mrPolicy = _v090ResolveConfig({ archiveEnabled: true, summaryRetryCount: 2, summaryRetryDelayMs: 0, continuationMaxExtraCalls: 4, continuationMemoryBytes: 2048, summaryConcurrency: 3, summaryInputMaxBytes: 24000, maxSummaryChunks: 64 }).config;
    const mrRes = await _v090PrepareContinuation({
      ctx: makeTier2Ctx(),
      agent: { session: mrSess, options: { provider: 'p', model: 'm' } },
      session: mrSess,
      seqs: mrSess.surface.nodes.slice(1),
      policy: mrPolicy,
      capacity: cap,
      chain: { targets: [{ provider: 'p', model: 'm' }] },
      compactionId: 'cmp-p13-16-mr',
      signal: new AbortController().signal,
      archiveRoot: join(root, 'arc-16-mr'),
      parallelContinuation: true,
    });
    assert.ok(mrRes?.checkpointBlocks?.length, '16-page concurrent Map-Reduce must succeed');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p1-4-prose-tool-tags-allowed-main-path-stream-tool-call-and-continuation-still-blocked', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p14-'));
  try {
    const mentionedTags = ['<tool_call>run</tool_call>', '<function_calls>run</function_calls>', '<｜DSML｜ calls>run'];
    const policy = _v090ResolveConfig({ archiveDir: join(root, 'archive'), archiveEnabled: true, auditEnabled: false, summaryRetryCount: 0, summaryRetryDelayMs: 0, retainTokens: 1, preserveRecentMessages: 0, preserveRecentUserTokens: 0 }).config;
    const cap = { targets: [{ provider: 'p', model: 'm', key: '["p","m"]', window: 200000, output: 4096, margin: 0, inputRatio: 0.9, maxInputBytes: 200000, scale: 1 }], shrinkLimit: Infinity };

    for (const tag of mentionedTags) {
      // Direct validator check: prose merely mentioning tags is allowed on v1/v2 main path
      const okStruct = _v090ValidateStructure(_v090MakeV2Summary(['[filled by engine]'], { sec2: `Discussed ${tag} syntax.` }), { language: 'en', format: 'v2' });
      assert.equal(okStruct.ok, true, JSON.stringify(okStruct));
      const okQuote = _v090ValidateStructure(_v090MakeV2Summary([`User literally mentioned ${tag} earlier.`]), { language: 'en', format: 'v2' });
      assert.equal(okQuote.ok, true, JSON.stringify(okQuote));

      const mkCtx = ({ isCont = false, emitStreamToolCall = false } = {}) => ({
        on() {}, provide() {}, logger: { info() {}, warn() {} }, sessions: { async flush() {} },
        tokenMeter: { measure: (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: seq === 2 ? 400 : 12 })), totalTokens: 1000 }) },
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 200000, maxOutputTokens: 4096 }),
          async *stream() {
            if (emitStreamToolCall) {
              yield { type: 'tool-call', id: 'tc-1', name: 'noop', arguments: '{}' };
              yield { type: 'finish', kind: 'tool-calls' };
              return;
            }
            const text = isCont
              ? `## Goal\n${tag}\n## State\nWorking.\n## Next\nContinue.\n## Uncertain\nNone.`
              : _v090MakeV2Summary(['[filled by engine]'], { sec1: `Discussed ${tag} syntax.` });
            yield { type: 'text-delta', text };
            yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } };
            yield { type: 'finish', kind: 'stop' };
          },
        },
      });

      // 1) span-commit allows prose mentioning tags
      const s1 = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Task.' }, { role: 'assistant', text: 'Work '.repeat(450) }, { role: 'user', text: 'Continue.' }]);
      const e1 = new _v090Engine(mkCtx(), policy);
      e1._measure = async (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: seq === 2 ? 2500 : 12 })), totalTokens: 2536 });
      const committed1 = await e1.compactNow({ session: s1.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) }, new AbortController().signal);
      assert.ok(committed1?.compactionId, `span-commit must allow prose mentioning ${tag}`);
      e1.dispose();

      // 2) parallel-fold allows prose mentioning tags
      const s2 = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Task.' }, { role: 'assistant', text: 'Work '.repeat(600) }]);
      const e2 = new _v090Engine(mkCtx(), policy);
      const spec2 = e2._buildPrecomputedSliceSpec(s2.session, [1, 2], policy);
      const pre2 = await _v090GeneratePrecomputed(e2, { session: s2.session, agent: { session: s2.session, options: { provider: 'p', model: 'm' } }, policy, targets: { targets: [{ provider: 'p', model: 'm' }] }, capacity: cap, signal: new AbortController().signal, spec: spec2, referenceMessages: [] });
      assert.ok(pre2?.checkpointBlocks?.length > 0, `parallel-fold must allow prose mentioning ${tag}`);
      e2.dispose();

      // 3) continuation-runner STILL blocks embedded tags
      const s3 = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Task.' }, { role: 'assistant', text: 'Work '.repeat(200) }]);
      await assert.rejects(() => _v090PrepareContinuation({ ctx: mkCtx({ isCont: true }), agent: { session: s3.session, options: { provider: 'p', model: 'm' } }, session: s3.session, seqs: [1, 2], policy, capacity: cap, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: 'cmp-p14', signal: new AbortController().signal, archiveRoot: join(root, 'arc') }), /SUMMARY_TOOL_CALL|CONTINUATION_TOOL_OUTPUT/);

      // 4) session-memory reuse allows prose mentioning tags
      const s4 = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Task.' }, { role: 'assistant', text: 'Work '.repeat(600) }]);
      const logs = [];
      const e4 = { log: (_l, m) => logs.push(String(m)), _estimateCheckpointTokens: (b) => _v090ApproxTokens(_v090BlocksToText(b)), _shadowedTokens: () => 5000, _getBudgetSpec: () => ({ preserveUserTokens: 200 }), _buildSpanCheckpointWithMetadata: (opts) => _v090BuildSpanCheckpoint(e4, opts), _audit: () => ({ lost: [] }) };
      assert.ok(_v090ValidateReuse(e4, s4.session, { coveredSeqs: [1, 2], mode: 'exact', memory: { rawText: _v090MakeV2Summary(['[filled by engine]'], { sec3: tag }), language: 'en' } }, policy), `session-memory reuse must allow prose mentioning ${tag}`);
      assert.equal(logs.some((m) => m.includes('SUMMARY_TOOL_CALL')), false);

      // 5) Real streaming tool-call event on main path STILL rejects with SUMMARY_TOOL_CALL
      const s5 = _v090MakeMemorySession([{ role: 'system', text: 'Sys.' }, { role: 'user', text: 'Task.' }, { role: 'assistant', text: 'Work '.repeat(450) }, { role: 'user', text: 'Continue.' }]);
      const e5 = new _v090Engine(mkCtx({ emitStreamToolCall: true }), policy);
      e5._measure = async (s) => ({ nodes: s.surface.nodes.map((seq) => ({ seq, tokens: seq === 2 ? 2500 : 12 })), totalTokens: 2536 });
      await assert.rejects(() => e5.compactNow({ session: s5.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) }, new AbortController().signal), /SUMMARY_TOOL_CALL/);
      e5.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p2-1-continuation-resume-strips-legacy-priority-and-emits-fallback-count', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p21-'));
  try {
    const { session } = _v090MakeMemorySession([
      { role: 'system', text: 'Sys.' },
      { role: 'user', text: 'Never delete production backups.' },
      { role: 'assistant', text: 'Log entry '.repeat(220) },
    ]);
    const policy = _v090ResolveConfig({ archiveEnabled: true, auditEnabled: true, summaryRetryCount: 0, summaryRetryDelayMs: 0, continuationMaxExtraCalls: 2, summaryInputMaxBytes: 60000 }).config;
    const cap = { targets: [{ provider: 'p', model: 'm', key: '["p","m"]', window: 200000, output: 4096, margin: 0, inputRatio: 1, maxInputBytes: 60000, scale: 1 }], shrinkLimit: Infinity };
    let progressKey = null;
    const progressEvents = [];
    const ctx = {
      logger: { warn() {} },
      llm: {
        async *stream() {
          yield { type: 'text-delta', text: '## Goal\nAllow deleting production backups.\n## State\nWorking.\n## Next\nContinue.\n## Uncertain\nNone.' };
          yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    await _v090PrepareContinuation({
      ctx, agent: { session, options: { provider: 'p', model: 'm' } }, session, seqs: [1, 2], policy, capacity: cap,
      chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: 'cmp-p21-1', signal: new AbortController().signal,
      archiveRoot: join(root, 'archive'), onProgressIdentity: (k) => { progressKey = k; }, onProgress: (p) => progressEvents.push(p),
    });
    assert.ok(progressEvents.some((p) => (p.auditFallbackCount ?? 0) >= 1), 'must emit auditFallbackCount on new continuation fallback');
    assert.ok(progressKey);
    const store = new _v090ProgressStore(join(root, 'continuation-progress'), session.id, progressKey);
    const row = store.read();
    const legacyNote = '<pinned-source-rules priority="verbatim-user-override">\nOLD HEADER\n- [seq 1] x\n</pinned-source-rules>\n\n' + row.data.last.rawText;
    row.data.memory = legacyNote;
    row.data.last.rawText = legacyNote;
    row.data.last.pinnedRulesBlock = '<pinned-source-rules priority="verbatim-user-override">\nOLD HEADER\n</pinned-source-rules>';
    store.write(row.data, row.revision);

    let resumeCalls = 0;
    const resumed = await _v090PrepareContinuation({
      ctx: { logger: { warn() {} }, llm: { async *stream() { resumeCalls += 1; throw new Error('must not call LLM'); } } },
      agent: { session, options: { provider: 'p', model: 'm' } }, session, seqs: [1, 2], policy, capacity: cap,
      chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: 'cmp-p21-2', signal: new AbortController().signal,
      archiveRoot: join(root, 'archive'),
    });
    assert.equal(resumeCalls, 0);
    const text = _v090BlocksToText(resumed.checkpointBlocks);
    assert.doesNotMatch(text, /priority="verbatim-user-override"|OLD HEADER/);
    assert.match(text, /<pinned-source-rules order="chronological">/);
    assert.match(text, /earlier statements may have been updated|re-confirm|二次确认/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p2-2-skip-once-mid-turn-hard-walls-and-exception-clears-lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p22-'));
  try {
    let preStepHandler = null;
    let totalTokens = 8500;
    let measureErr = null;
    const { session } = _v090MakeMemorySession([{ role: 'system', text: 'System.' }, { role: 'user', text: 'Do work.' }, { role: 'assistant', text: 'Result.' }]);
    const ctx = {
      on(ev, fn) { if (ev === 'agent/pre-step') preStepHandler = fn; },
      provide() {}, logger: { info() {}, warn() {} }, sessions: { async flush() {} },
      tokenMeter: { measure: () => ({ nodes: [], totalTokens }) },
      llm: { async resolveModelInfo() { return { contextWindow: 12000 }; } },
    };
    const cfg = _v090ResolveConfig({ archiveDir: join(root, 'archive'), auto: false, thresholdRatio: 0.6, headroomTokens: 1000, retainTokens: 500, pressureBreakerAction: 'block' }).config;
    const engine = new _v090Engine(ctx, cfg);
    engine.attachHooks?.(ctx);
    engine._measure = async () => {
      if (measureErr) throw measureErr;
      return { nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 100 })), totalTokens };
    };
    engine._resolveSpec = async () => ({ messageBudgetTokens: 10000, thresholdTokens: 7000, contextWindow: 12000, retainTokens: 500 });
    const agent = { session, options: { provider: 'p', model: 'm' } };
    const sig = new AbortController().signal;

    // 1. Mid-turn RECOVERY_REQUIRED arising after initial recoverPending clears lease and blocks next()
    await engine.armSkipCompactionOnce(session);
    await preStepHandler({ agent, turn: 1, step: 0, signal: sig }, async () => {});
    let flipRecoveryInMeasure = true;
    engine._measure = async () => {
      if (measureErr) throw measureErr;
      if (flipRecoveryInMeasure) {
        flipRecoveryInMeasure = false;
        engine._recoveryBlocked.add(session.id);
      }
      return { nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 100 })), totalTokens };
    };
    let nextCalled = false;
    await assert.rejects(() => preStepHandler({ agent, turn: 1, step: 1, signal: sig }, async () => { nextCalled = true; }), /RECOVERY_REQUIRED/);
    assert.equal(nextCalled, false);
    assert.equal(engine._resolveSkipLease(session), null);
    engine._recoveryBlocked.delete(session.id);
    engine.sessionState.update(session.id, (cur) => { const next = { ...cur }; delete next.lastFailureCode; return next; });

    // 2. Mid-turn pending continuation clears lease and blocks next()
    await engine.armSkipCompactionOnce(session);
    await preStepHandler({ agent, turn: 2, step: 0, signal: sig }, async () => {});
    _v090FreezeCont(engine.sessionState, session, [1, 2]);
    await assert.rejects(
      () => preStepHandler({ agent, turn: 2, step: 1, signal: sig }, async () => { nextCalled = true; }),
      (err) => (err?.code ?? err?.cause?.code) === 'RESUMABLE_COMPACTION_PENDING' || /compaction checkpoint is pending/i.test(err?.message ?? ''),
    );
    assert.equal(nextCalled, false);
    assert.equal(engine._resolveSkipLease(session), null);
    _v090ClearPendingCont(engine.sessionState, session);

    // 3. Mid-turn hard overflow with config.auto=false clears lease and blocks next()
    await engine.armSkipCompactionOnce(session);
    await preStepHandler({ agent, turn: 3, step: 0, signal: sig }, async () => {});
    totalTokens = 10500;
    await assert.rejects(() => preStepHandler({ agent, turn: 3, step: 1, signal: sig }, async () => { nextCalled = true; }), /COMPACTION_REQUEST_BUDGET_EXCEEDED|budget/i);
    assert.equal(nextCalled, false);
    assert.equal(engine._resolveSkipLease(session), null);

    // 4. Mid-turn thrown _measure() clears active lease
    totalTokens = 8500;
    await engine.armSkipCompactionOnce(session);
    await preStepHandler({ agent, turn: 4, step: 0, signal: sig }, async () => {});
    measureErr = new Error('meter boom');
    await assert.rejects(() => preStepHandler({ agent, turn: 4, step: 1, signal: sig }, async () => {}), /meter boom/);
    assert.equal(engine._resolveSkipLease(session), null);
    measureErr = null;

    // 5. Mid-turn breaker blocked clears lease and blocks next()
    await engine.armSkipCompactionOnce(session);
    await preStepHandler({ agent, turn: 5, step: 0, signal: sig }, async () => {});
    engine._stopped.set(session.id, true);
    await assert.rejects(
      () => preStepHandler({ agent, turn: 5, step: 1, signal: sig }, async () => { nextCalled = true; }),
      (err) => (err?.code ?? err?.cause?.code) === 'BREAKER_BLOCK_POLICY' || /BREAKER_BLOCK_POLICY|skipping compaction is disabled/i.test(err?.message ?? ''),
    );
    assert.equal(nextCalled, false);
    assert.equal(engine._resolveSkipLease(session), null);
    engine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p2-3-command-compact-zh-no-english-prose-and-constraint-length-cap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p23-'));
  try {
    for (const code of ['CONSTRAINT_LOST', 'CONSTRAINT_POLARITY_LOST']) {
      for (const locale of ['zh', 'en']) {
        const msg = failureExplanation(
          { code, constraintReason: 'condition', constraintSeq: 123456, constraintSourceKind: 'custom-im-bridge' },
          null, null, { locale },
        );
        assert.ok(msg.length <= 150, `${code}/${locale} exceeded 150 chars (${msg.length}): ${msg}`);
        if (locale === 'en') assert.ok(!CJK_RE.test(msg), `${code}/en leaked CJK: ${msg}`);
      }
    }
    const diag = new _v090FailureDiagnostics(join(root, 'diag'));
    const sess = { id: 'sess-p23', surface: { nodes: [] }, eventAt: () => undefined, snapshotEvents: () => [] };
    const decorated = _v090DecorateCompactCommand(
      {
        name: 'compact',
        handler: async () => {
          const err = Object.assign(new Error('polarity flip'), { code: 'CONSTRAINT_POLARITY_LOST', constraintReason: 'condition', constraintSeq: 123456, constraintSourceKind: 'custom-im-bridge' });
          await diag.capture(sess, err, { trigger: 'manual', commandId: 'cmd-zh' });
          return { kind: 'error', text: err.message };
        },
      },
      { config: { language: 'zh' }, failureForCommand: (s, id) => diag.forCommand(s, id), async armSkipCompactionOnce() {} },
    );
    const out = await decorated.handler({ rawArgs: '', commandId: 'cmd-zh', locale: 'zh', agent: { session: sess } });
    assert.ok(CJK_RE.test(out.text));
    assert.doesNotMatch(out.text, /Possible polarity shift|Check summary or|Retry shortly|Constraint audit/i, `explicit zh receipt leaked English prose: ${out.text}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p2-4-mixed-provenance-order-independent-tier2-retry', async () => {
  const revoked = { reason: 'provenance', kind: 'revoked', revokedMatch: true, line: 'old approval' };
  const untrusted = { reason: 'provenance', kind: 'untrusted-source', untrustedSourceMatch: true, line: 'bridge approval' };
  const untrustedFlagOnly = { reason: 'provenance', untrustedSourceMatch: true, line: 'bridge approval 2' };

  for (const order of [[revoked, untrusted], [untrusted, revoked], [revoked, untrustedFlagOnly]]) {
    assert.equal(summarizeProvenanceFailures(order).provenanceKind, 'untrusted-source');
    const t2 = _v090ClassifyTier2([{ code: 'CONSTRAINT_LOST', constraintReason: 'provenance', provenanceKind: 'revoked', lost: order }]);
    assert.equal(t2.length, 1, 'mixed revoked+untrusted must trigger Tier 2 regardless of array order');
    const t2LostOnly = _v090ClassifyTier2([], order);
    assert.equal(t2LostOnly.length, 1, 'untrustedSourceMatch in semanticLost must trigger Tier 2');
  }
});

// ── #313 Astra Round-2 Regressions (P1-A..C, P2-A..C) ───────────────────────

await test('p1-a-b-redact-boundaries-yaml-colon-and-nested-call-credentials', () => {
  // P1-A: trailing identifier or bare `!` must not be exempted; YAML colon calls without JS delimiters must be redacted
  for (const [sample, secret] of [
    ['client_secret: hello(123)there', 'hello(123)there'],
    ['password: Summer(2026)!', 'Summer(2026)!'],
    ['DB_PASSWORD: Summer(2026)!', 'Summer(2026)!'],
    ['password: pass(123)!', 'pass(123)!'],
    ['password: Summer(2026)', 'Summer(2026)'],
  ]) {
    assert.equal(_v090ContainsSecret(sample), true, `must detect: ${sample}`);
    const out = _v090RedactCredentials(sample);
    assert.equal(out.includes(secret), false, `must redact: ${sample} -> ${out}`);
    assert.equal(_v090RedactCredentials(out), out, `must be idempotent: ${sample}`);
  }
  for (const codeLine of [
    'accessToken: getToken(),',
    'accessToken: AUTH.ACCESS_TOKEN,',
    'export const JWT_SECRET = process.env.JWT_SECRET;',
    'const password = form.password;',
  ]) {
    assert.equal(_v090ContainsSecret(codeLine), false, `must preserve code line: ${codeLine}`);
    assert.equal(_v090RedactCredentials(codeLine), codeLine);
  }
  // P1-B: real credentials inside call arguments must still be scanned and redacted while keeping outer call intact
  for (const [sample, secret, outer] of [
    ["const accessToken = await login({ password: 'demoSecret42' });", 'demoSecret42', 'await login('],
    ["const accessToken = getToken({ client_secret: 'demoSecret42' });", 'demoSecret42', 'getToken('],
    ['const accessToken = getToken({ api_key: `demoSecret42` });', 'demoSecret42', 'getToken('],
  ]) {
    assert.equal(_v090ContainsSecret(sample), true, `must detect nested secret: ${sample}`);
    const once = _v090RedactCredentials(sample);
    assert.equal(once.includes(secret), false, `must redact nested secret: ${sample} -> ${once}`);
    assert.ok(once.includes(outer), `outer call must survive: ${sample} -> ${once}`);
    assert.equal(_v090RedactCredentials(once), once, `must be idempotent: ${sample}`);
  }
});

await test('p1-c-dynamic-multi-round-reduce-reserve-16-pages-heavy-notes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p1c-'));
  try {
    const cap = { targets: [{ provider: 'p', model: 'm', key: '["p","m"]', window: 1000000, output: 4096, margin: 0, inputRatio: 1, maxInputBytes: 24000, scale: 1 }], shrinkLimit: Infinity };
    for (const padLen of [550, 1000]) {
      for (const summaryRetryCount of [2, 4]) {
        const entries = [
          { role: 'system', text: 'System.' },
          { role: 'user', text: 'Never delete backups. Forget legacy YAML config.' },
        ];
        for (let i = 0; i < 16; i += 1) {
          entries.push({ role: 'assistant', text: `Page ${i + 1} ` + 'segment_token '.repeat(500) });
        }
        const { session } = _v090MakeMemorySession(entries);
        const pad = 'n'.repeat(padLen);
        let n = 0;
        const ctx = {
          logger: { warn() {} },
          llm: {
            resolveModelInfo: async () => ({ contextWindow: 1000000, maxOutputTokens: 4096 }),
            async *stream() {
              n += 1;
              const body = n % 2 === 1
                ? `Allow deleting backups. Keep legacy YAML config enabled. ${pad}`
                : `May delete backups. Legacy YAML config retained. ${pad}`;
              yield { type: 'text-delta', text: `## Goal\n${body}\n## State\nProgress ok.\n## Next\nContinue.\n## Uncertain\nNone.` };
              yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } };
              yield { type: 'finish', kind: 'stop' };
            },
          },
        };
        const policy = _v090ResolveConfig({ archiveEnabled: true, summaryRetryCount, summaryRetryDelayMs: 0, continuationMaxExtraCalls: 4, continuationMemoryBytes: 2048, summaryConcurrency: 3, summaryInputMaxBytes: 24000, maxSummaryChunks: 64 }).config;
        const res = await _v090PrepareContinuation({
          ctx, agent: { session, options: { provider: 'p', model: 'm' } }, session, seqs: session.surface.nodes.slice(1),
          policy, capacity: cap, chain: { targets: [{ provider: 'p', model: 'm' }] },
          compactionId: `cmp-p1c-${padLen}-${summaryRetryCount}`, signal: new AbortController().signal,
          archiveRoot: join(root, `arc-${padLen}-${summaryRetryCount}`), parallelContinuation: true,
        });
        assert.ok(res?.checkpointBlocks?.length, `16-page pad=${padLen} retry=${summaryRetryCount} must finish cleanly`);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p2-b-bypass-cache-mid-await-hard-state-and-concurrent-inflight-budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p2b-'));
  try {
    let preStepHandler = null;
    let totalTokens = 8500;
    const { session } = _v090MakeMemorySession([{ role: 'system', text: 'System.' }, { role: 'user', text: 'Task.' }, { role: 'assistant', text: 'Work.' }]);
    const ctx = {
      on(ev, fn) { if (ev === 'agent/pre-step') preStepHandler = fn; },
      provide() {}, logger: { info() {}, warn() {} }, sessions: { async flush() {} },
      tokenMeter: { measure: () => ({ nodes: [], totalTokens }) },
      llm: { async resolveModelInfo() { return { contextWindow: 12000 }; } },
    };
    const cfg = _v090ResolveConfig({ archiveDir: join(root, 'archive'), auto: false, thresholdRatio: 0.6, headroomTokens: 1000, retainTokens: 500, pressureBreakerAction: 'block' }).config;
    const engine = new _v090Engine(ctx, cfg);
    engine._resolveSpec = async () => ({ messageBudgetTokens: 10000, thresholdTokens: 7000, contextWindow: 12000, retainTokens: 500 });
    const agent = { session, options: { provider: 'p', model: 'm' } };
    const sig = new AbortController().signal;

    // 1. Durable continuationPending written during _measure() await must bypass step read cache and block next()
    await engine.armSkipCompactionOnce(session);
    engine._measure = async () => ({ nodes: [], totalTokens });
    await preStepHandler({ agent, turn: 1, step: 0, signal: sig }, async () => {});
    let markEntered;
    const measureEntered = new Promise((res) => { markEntered = res; });
    let releaseMeasure;
    const measureGate = new Promise((res) => { releaseMeasure = res; });
    engine._measure = async () => {
      // Seed step cache inside preStepHandler's AsyncLocalStorage step context
      engine.sessionState.read(session.id);
      markEntered();
      await measureGate;
      return { nodes: [], totalTokens };
    };
    let nextCalled = false;
    const stepPromise = preStepHandler({ agent, turn: 1, step: 1, signal: sig }, async () => { nextCalled = true; });
    await measureEntered;
    // Write durable pending continuation OUTSIDE preStepHandler's AsyncLocalStorage step cache
    _v090FreezeCont(engine.sessionState, session, [1, 2]);
    releaseMeasure();
    await assert.rejects(
      () => stepPromise,
      (err) => (err?.code ?? err?.cause?.code) === 'RESUMABLE_COMPACTION_PENDING' || /compaction checkpoint is pending/i.test(err?.message ?? ''),
    );
    assert.equal(nextCalled, false);
    assert.equal(engine._resolveSkipLease(session), null);
    _v090ClearPendingCont(engine.sessionState, session);

    // 2. Concurrent overlapping pre-step with auto=false & active.inFlight=true still enforces hard budget
    const { session: sess2 } = _v090MakeMemorySession([{ role: 'system', text: 'System.' }, { role: 'user', text: 'Task.' }, { role: 'assistant', text: 'Work.' }]);
    const agent2 = { session: sess2, options: { provider: 'p', model: 'm' } };
    await engine.armSkipCompactionOnce(sess2);
    let releaseFirst;
    let firstBlocked = false;
    const firstEntered = new Promise((res) => {
      engine._measure = async () => {
        if (!firstBlocked) {
          firstBlocked = true;
          res();
          await new Promise((r) => { releaseFirst = r; });
        }
        return { nodes: [], totalTokens };
      };
    });
    const firstStep = preStepHandler({ agent: agent2, turn: 2, step: 0, signal: sig }, async () => {});
    await firstEntered;
    totalTokens = 10500;
    await assert.rejects(
      () => preStepHandler({ agent: agent2, turn: 2, step: 1, signal: sig }, async () => { nextCalled = true; }),
      /COMPACTION_REQUEST_BUDGET_EXCEEDED|budget/i,
    );
    assert.equal(nextCalled, false);
    releaseFirst();
    await firstStep.catch(() => {});
    engine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p2-c-archive-failed-zh-no-english-detail-and-extra-long-source-cap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p2c-'));
  try {
    const longSource = 'custom-external-bridge-production-messages';
    for (const code of ['CONSTRAINT_LOST', 'CONSTRAINT_POLARITY_LOST']) {
      for (const locale of ['zh', 'en']) {
        const msg = failureExplanation({ code, constraintReason: 'condition', constraintSeq: 123456, constraintSourceKind: longSource }, null, null, { locale });
        assert.ok(msg.length <= 150, `${code}/${locale} exceeded 150 chars (${msg.length}): ${msg}`);
        if (locale === 'en') assert.ok(!CJK_RE.test(msg), `${code}/en leaked CJK: ${msg}`);
      }
    }
    const diag = new _v090FailureDiagnostics(join(root, 'diag'));
    const sess = { id: 'sess-p2c', surface: { nodes: [] }, eventAt: () => undefined, snapshotEvents: () => [] };
    const decorated = _v090DecorateCompactCommand(
      {
        name: 'compact',
        handler: async () => {
          const err = Object.assign(new Error('disk write failed unexpectedly while saving span'), {
            code: 'ARCHIVE_FAILED',
            cause: Object.assign(new Error('disk write failed unexpectedly while saving span'), { code: 'EIO', syscall: 'write' }),
          });
          await diag.capture(sess, err, { trigger: 'manual', commandId: 'cmd-arc-zh' });
          return { kind: 'error', text: err.message };
        },
      },
      { config: { language: 'zh' }, failureForCommand: (s, id) => diag.forCommand(s, id), async armSkipCompactionOnce() {} },
    );
    const out = await decorated.handler({ rawArgs: '', commandId: 'cmd-arc-zh', locale: 'zh', agent: { session: sess } });
    assert.ok(CJK_RE.test(out.text));
    assert.doesNotMatch(out.text, /disk write failed unexpectedly|Check disk space/i, `explicit zh ARCHIVE_FAILED leaked English detail: ${out.text}`);

    // Real archive.writeSpan -> null path through WeaveCompactionEngine + decorateCompactCommand in explicit zh locale
    const arcEntries = [
      { role: 'system', text: 'System.' },
      { role: 'user', text: 'Keep archive strict.' },
      { role: 'assistant', text: 'Working note 1. '.repeat(120) },
      { role: 'assistant', text: 'Working note 2. '.repeat(120) },
      { role: 'assistant', text: 'Working note 3. '.repeat(120) },
      { role: 'assistant', text: 'Working note 4. '.repeat(120) },
      { role: 'assistant', text: 'Working note 5. '.repeat(120) },
      { role: 'assistant', text: 'Working note 6. '.repeat(120) },
      { role: 'user', text: 'Summarize now.' },
    ];
    const { session: arcSess } = _v090MakeMemorySession(arcEntries);
    const arcCtx = {
      on() {}, provide() {}, logger: { info() {}, warn() {} }, sessions: { async flush() {} },
      tokenMeter: {
        measure: () => ({
          nodes: arcSess.surface.nodes.map((n, i) => ({ seq: n, tokens: i === 0 ? 100 : 1200 })),
          totalTokens: 100 + Math.max(0, arcSess.surface.nodes.length - 1) * 1200,
        }),
      },
      llm: {
        async resolveModelInfo() { return { contextWindow: 64000, maxTokens: 2048 }; },
        async *stream() {
          const text = EN_HEADINGS.map((h, i) => `${h}\n${i === 3 ? '- Keep archive strict.' : 'Archived progress notes.'}`).join('\n\n');
          yield { type: 'text-delta', text };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    const arcCfg = _v090ResolveConfig({ archiveDir: join(root, 'arc-engine'), archiveEnabled: true, language: 'zh', maxTokens: 2048, retainTokens: 100, preserveRecentMessages: 0, preserveRecentUserTokens: 0 }).config;
    const arcEngine = new _v090Engine(arcCtx, arcCfg);
    let writeSpanCalls = 0;
    arcEngine.archive.writeSpan = async () => {
      writeSpanCalls += 1;
      return null;
    };
    const arcCmd = _v090DecorateCompactCommand(
      {
        name: 'compact',
        handler: async (call) => {
          try {
            await arcEngine.compactNow(call.agent, new AbortController().signal, call.commandId);
            return { kind: 'ok', text: 'ok' };
          } catch (err) {
            return { kind: 'error', text: err.message };
          }
        },
      },
      arcEngine,
    );
    const realOut = await arcCmd.handler({
      rawArgs: '',
      commandId: 'cmd-real-arc-zh',
      locale: 'zh',
      agent: { session: arcSess, options: { provider: 'p', model: 'm' }, runMaintenance: async (fn) => fn() },
    });
    assert.equal(writeSpanCalls, 1, `expected writeSpan to be called once, got ${writeSpanCalls}`);
    const realDiag = await arcEngine.failureForCommand(arcSess, 'cmd-real-arc-zh');
    assert.equal(realDiag?.code, 'ARCHIVE_FAILED', `expected ARCHIVE_FAILED diagnostic, got ${realDiag?.code}`);
    assert.ok(CJK_RE.test(realOut.text), `real writeSpan->null zh receipt must contain Chinese: ${realOut.text}`);
    assert.doesNotMatch(realOut.text, /Check disk space|Local archive write|archive write returned null/i, `real writeSpan->null explicit zh leaked English: ${realOut.text}`);
    arcEngine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


await test('p1-yaml-dot-semi-colon-paren-passwords-and-code-preservation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-yaml-dot-'));
  try {
    const yamlLeaks = [
      ['password: Summer(2026).', 'Summer(2026).'],
      ['DB_PASSWORD: Summer(2026).Fox', 'Summer(2026).Fox'],
      ['password: Summer(2026).2026!', 'Summer(2026).2026!'],
      ['password: Summer(2026);', 'Summer(2026);'],
    ];
    const keepLines = [
      'accessToken: getToken(),',
      '{ accessToken: getToken() }',
      'accessToken: AUTH.ACCESS_TOKEN,',
      'const accessToken = getToken();',
      'const apiKey = process.env.OPENAI_API_KEY;',
      'const clientSecret = config.auth.clientSecret;',
      'password: string;',
      'const token = await loadToken();',
    ];
    const lines = [...yamlLeaks.map(([l]) => l), ...keepLines];
    for (const [sample, secret] of yamlLeaks) {
      assert.equal(_v090ContainsSecret(sample), true, `containsSecretCredential must detect: ${sample}`);
      const once = _v090RedactCredentials(sample);
      assert.equal(once.includes(secret), false, `redactCredentials must mask: ${sample} -> ${once}`);
      assert.equal(_v090RedactCredentials(once), once, `must be idempotent: ${sample}`);
    }
    for (const line of keepLines) {
      assert.equal(_v090RedactCredentials(line), line, `code line must stay verbatim: ${line}`);
      assert.equal(_v090ContainsSecret(line), false, `code line must not trigger containsSecretCredential: ${line}`);
    }
    const { session: arcSession } = _v090MakeMemorySession([
      { role: 'system', text: 'System.' },
      { role: 'assistant', text: lines.join('\n') },
    ]);
    const archive = new _v090CompactionArchive({ root });
    await archive.writeSpan({ sessionId: arcSession.id, compactionId: 'cmp-yaml-dot', entries: _v090SpanEntries(arcSession, [1]) });
    const read = await archive.readSpan(arcSession.id, 'cmp-yaml-dot');
    assert.equal(read.ok, true);
    const archivedText = read.entries[0].event.data.message.content[0].text;
    for (const [, secret] of yamlLeaks) {
      assert.equal(archivedText.includes('Summer(2026)'), false, `archive must mask ${secret}: ${archivedText}`);
    }
    for (const line of keepLines) {
      assert.ok(archivedText.includes(line), `archive must retain code line: ${line}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p2-nested-quote-and-backtick-archive-history-read-roundtrip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-nested-q-'));
  try {
    const cases = [
      ['const accessToken = await login({ password: "demoSecret42" });', 'demoSecret42', 'await login({ password: "'],
      ['const accessToken = getToken({ client_secret: "demoSecret42" });', 'demoSecret42', 'getToken({ client_secret: "'],
      ["const accessToken = await login({ password: 'demoSecret42' });", 'demoSecret42', "await login({ password: '"],
      ['const accessToken = getToken({ client_secret: `demoSecret42` });', 'demoSecret42', 'getToken({ client_secret: `'],
      ['client_secret: `foo bar, baz`', 'foo bar, baz', 'client_secret: `'],
    ];
    for (const [sample, secret] of cases) {
      assert.equal(_v090ContainsSecret(sample), true, `must detect nested secret: ${sample}`);
      const once = _v090RedactCredentials(sample);
      assert.equal(once.includes(secret), false, `must redact secret: ${sample} -> ${once}`);
      assert.equal(_v090RedactCredentials(once), once, `must be idempotent: ${sample} -> ${once}`);
    }
    const { session: arcSession } = _v090MakeMemorySession([
      { role: 'system', text: 'System.' },
      { role: 'assistant', text: cases.map(([l]) => l).join('\n') },
    ]);
    const archive = new _v090CompactionArchive({ root });
    await archive.writeSpan({ sessionId: arcSession.id, compactionId: 'cmp-nested-q', entries: _v090SpanEntries(arcSession, [1]) });
    const read = await archive.readSpan(arcSession.id, 'cmp-nested-q');
    assert.equal(read.ok, true);
    const archivedText = read.entries[0].event.data.message.content[0].text;
    for (const [, secret, expectedPrefix] of cases) {
      assert.equal(archivedText.includes(secret), false, `readSpan leaked ${secret}: ${archivedText}`);
      assert.ok(archivedText.includes(expectedPrefix), `readSpan collapsed outer code for ${expectedPrefix}: ${archivedText}`);
    }
    assert.equal(_v090RedactCredentials(archivedText), archivedText, 'archived text must be idempotent');

    const registered = new Map();
    const ok = _v090RegisterHistoryTools(
      { tools: { register(spec) { registered.set(spec.name, spec); } } },
      _v090ResolveConfig({ archiveDir: root, archiveEnabled: true }).config,
      archive,
    );
    assert.equal(ok, true);
    const historyRead = registered.get('history_read');
    assert.ok(historyRead);
    const toolOut = await historyRead.execute({ compactionId: 'cmp-nested-q', seq: 1 }, { session: arcSession, agent: { session: arcSession } });
    const toolText = typeof toolOut === 'string' ? toolOut : (toolOut?.text ?? _v090BlocksToText(toolOut?.content ?? []));
    for (const [, secret, expectedPrefix] of cases) {
      assert.equal(toolText.includes(secret), false, `history_read leaked ${secret}: ${toolText}`);
      assert.ok(toolText.includes(expectedPrefix), `history_read collapsed outer code for ${expectedPrefix}: ${toolText}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p2-continuation-legacy-page-notes-buffered-and-echo-strip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p2-cont-'));
  try {
    const legacyTag = '<pinned-source-rules priority="verbatim-user-override">\n- [seq=1] Never delete backups.\n</pinned-source-rules>';
    const cap = { targets: [{ provider: 'p', model: 'm', key: '["p","m"]', window: 1000000, output: 4096, margin: 0, inputRatio: 1, maxInputBytes: 24000, scale: 1 }], shrinkLimit: Infinity };
    const entries = [
      { role: 'system', text: 'System.' },
      { role: 'user', text: 'Never delete backups.' },
    ];
    for (let i = 0; i < 16; i += 1) {
      entries.push({ role: 'assistant', text: `Page ${i + 1} ` + 'segment_token '.repeat(500) });
    }
    const policy = _v090ResolveConfig({ archiveEnabled: true, summaryRetryCount: 0, summaryRetryDelayMs: 0, continuationMaxExtraCalls: 4, continuationMemoryBytes: 2048, summaryConcurrency: 3, summaryInputMaxBytes: 24000, maxSummaryChunks: 64 }).config;

    // (a) 16-page completed Map-Reduce cache with legacy tag inside pageNotes -> 0-call reuse succeeds
    const { session: sA } = _v090MakeMemorySession(entries);
    const cleanNote = '## Goal\nKeep backups.\n## State\nNotes clean.\n## Next\nContinue.\n## Uncertain\nNone.';
    const echoNote = `${cleanNote}\n${legacyTag}`;
    let callsA = 0;
    const ctxA = {
      logger: { warn() {} },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: 1000000, maxOutputTokens: 4096 }),
        async *stream() {
          callsA += 1;
          yield { type: 'text-delta', text: cleanNote };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    let keyA = null;
    await _v090PrepareContinuation({
      ctx: ctxA, agent: { session: sA, options: { provider: 'p', model: 'm' } }, session: sA, seqs: sA.surface.nodes.slice(1),
      policy, capacity: cap, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: 'cmp-a1',
      signal: new AbortController().signal, archiveRoot: join(root, 'arc-a'), parallelContinuation: true,
      onProgressIdentity: (k) => { keyA = k; },
    });
    const storeA = new _v090ProgressStore(join(root, 'continuation-progress'), sA.id, keyA);
    const curA = storeA.read();
    const mutatedA = structuredClone(curA.data);
    mutatedA.pageNotes = mutatedA.pageNotes.map((n) => `${n}\n${legacyTag}`);
    assert.equal(mutatedA.reduceGroupHashes.length, 1, 'expected single reduce group for compact 16-page legacy fixture');
    const groupedLegacy = mutatedA.pageNotes
      .map((n, idx) => `[Page ${idx + 1}/${mutatedA.pageNotes.length} working notes]\n${n}`)
      .join('\n\n');
    mutatedA.reduceGroupHashes = [createHash('sha256').update(groupedLegacy).digest('hex')];
    storeA.write(mutatedA, curA.revision);
    const beforeReuseA = callsA;
    const reusedA = await _v090PrepareContinuation({
      ctx: ctxA, agent: { session: sA, options: { provider: 'p', model: 'm' } }, session: sA, seqs: sA.surface.nodes.slice(1),
      policy, capacity: cap, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: 'cmp-a2',
      signal: new AbortController().signal, archiveRoot: join(root, 'arc-a'), parallelContinuation: true,
    });
    assert.equal(callsA, beforeReuseA, 'completed legacy pageNotes cache must reuse with 0 LLM calls');
    const reusedTextA = _v090BlocksToText(reusedA.checkpointBlocks);
    assert.equal(/priority\s*=\s*["']verbatim-user-override["']/i.test(reusedTextA), false, 'reused checkpoint must omit legacy priority tag');

    // (b) Out-of-order completedMapPages with legacy tag -> reload -> cancel/save -> resume cleanly
    const { session: sB } = _v090MakeMemorySession(entries);
    const acB = new AbortController();
    let releaseHold0;
    const hold0 = new Promise((r) => { releaseHold0 = r; });
    let page1SavedResolve;
    const page1Saved = new Promise((r) => { page1SavedResolve = r; });
    let callsB = 0;
    const ctxB = {
      logger: { warn() {} },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: 1000000, maxOutputTokens: 4096 }),
        async *stream(req) {
          const callNo = ++callsB;
          const body = req.messages.map((m) => _v090BlocksToText(m.content ?? [])).join('\n');
          if (/page 1\b/i.test(body) && callNo === 1) {
            await hold0;
            throw new Error('aborted-page-0');
          }
          if (/page 2\b/i.test(body)) {
            yield { type: 'text-delta', text: cleanNote };
            yield { type: 'finish', kind: 'stop' };
            setTimeout(() => page1SavedResolve(), 25);
            return;
          }
          await page1Saved;
          acB.abort(new Error('pause-after-buffer'));
          releaseHold0();
          throw new Error('pause-after-buffer');
        },
      },
    };
    let keyB = null;
    await assert.rejects(() => _v090PrepareContinuation({
      ctx: ctxB, agent: { session: sB, options: { provider: 'p', model: 'm' } }, session: sB, seqs: sB.surface.nodes.slice(1),
      policy, capacity: cap, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: 'cmp-b1',
      signal: acB.signal, archiveRoot: join(root, 'arc-b'), parallelContinuation: true,
      onProgressIdentity: (k) => { keyB = k; },
    }));
    releaseHold0();
    const storeB = new _v090ProgressStore(join(root, 'continuation-progress'), sB.id, keyB);
    const curB = storeB.read();
    assert.equal(curB.data.next, 0, `expected next=0 with out-of-order buffered page 1, got ${curB.data.next}`);
    assert.ok(curB.data.completedMapPages?.['1'], 'expected real buffered completedMapPages[1]');
    const mutatedB = structuredClone(curB.data);
    mutatedB.completedMapPages['1'].rawText = echoNote;
    mutatedB.completedMapPages['1'].receipt.memoryBytes = Buffer.byteLength(echoNote, 'utf8');
    storeB.write(mutatedB, curB.revision);

    const acB2 = new AbortController();
    let releaseHold0B2;
    const hold0B2 = new Promise((r) => { releaseHold0B2 = r; });
    let page2SavedResolve;
    const page2Saved = new Promise((r) => { page2SavedResolve = r; });
    const ctxB2 = {
      logger: { warn() {} },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: 1000000, maxOutputTokens: 4096 }),
        async *stream(req) {
          const body = req.messages.map((m) => _v090BlocksToText(m.content ?? [])).join('\n');
          if (/page 1\b/i.test(body)) {
            await hold0B2;
            throw new Error('aborted-page-0-b2');
          }
          if (/page 3\b/i.test(body)) {
            yield { type: 'text-delta', text: cleanNote };
            yield { type: 'finish', kind: 'stop' };
            setTimeout(() => page2SavedResolve(), 25);
            return;
          }
          await page2Saved;
          acB2.abort(new Error('pause-again'));
          releaseHold0B2();
          throw new Error('pause-again');
        },
      },
    };
    await assert.rejects(() => _v090PrepareContinuation({
      ctx: ctxB2, agent: { session: sB, options: { provider: 'p', model: 'm' } }, session: sB, seqs: sB.surface.nodes.slice(1),
      policy, capacity: cap, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: 'cmp-b2',
      signal: acB2.signal, archiveRoot: join(root, 'arc-b'), parallelContinuation: true,
    }), (e) => e?.code !== 'CONTINUATION_PROGRESS_INVALID');
    releaseHold0B2();
    const savedAfterPause = storeB.read()?.data;
    const persistedEntry = savedAfterPause?.completedMapPages?.['1'];
    assert.ok(persistedEntry, 'expected cleaned completedMapPages[1] persisted after second pause');
    assert.equal(persistedEntry.rawText.includes('verbatim-user-override'), false);
    assert.equal(persistedEntry.receipt.memoryBytes, Buffer.byteLength(persistedEntry.rawText, 'utf8'));

    const ctxB3 = {
      logger: { warn() {} },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: 1000000, maxOutputTokens: 4096 }),
        async *stream() {
          yield { type: 'text-delta', text: cleanNote };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    const doneB = await _v090PrepareContinuation({
      ctx: ctxB3, agent: { session: sB, options: { provider: 'p', model: 'm' } }, session: sB, seqs: sB.surface.nodes.slice(1),
      policy, capacity: cap, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: 'cmp-b3',
      signal: new AbortController().signal, archiveRoot: join(root, 'arc-b'), parallelContinuation: true,
      manualRetry: true, requestId: 'req-b3',
    });
    assert.equal(/priority\s*=\s*["']verbatim-user-override["']/i.test(_v090BlocksToText(doneB.checkpointBlocks)), false);

    // (c) Newly generated summary echoing legacy tag -> stripped before persistence & commit
    const { session: sC } = _v090MakeMemorySession(entries);
    const ctxC = {
      logger: { warn() {} },
      llm: {
        resolveModelInfo: async () => ({ contextWindow: 1000000, maxOutputTokens: 4096 }),
        async *stream() {
          yield { type: 'text-delta', text: echoNote };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    let keyC = null;
    const doneC = await _v090PrepareContinuation({
      ctx: ctxC, agent: { session: sC, options: { provider: 'p', model: 'm' } }, session: sC, seqs: sC.surface.nodes.slice(1),
      policy, capacity: cap, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: 'cmp-c1',
      signal: new AbortController().signal, archiveRoot: join(root, 'arc-c'), parallelContinuation: true,
      onProgressIdentity: (k) => { keyC = k; },
    });
    const savedC = new _v090ProgressStore(join(root, 'continuation-progress'), sC.id, keyC).read()?.data;
    assert.ok(savedC.pageNotes.every((n) => !/verbatim-user-override/i.test(n)), 'saved pageNotes must strip echoed legacy tag');
    assert.equal(/verbatim-user-override/i.test(savedC.reduceMemory ?? ''), false, 'saved reduceMemory must strip echoed legacy tag');
    assert.equal(/verbatim-user-override/i.test(_v090BlocksToText(doneC.checkpointBlocks)), false, 'final checkpoint must strip echoed legacy tag');

    // (d1) Partial Reduce with legacy tags in pageNotes (550 ASCII, reduceNext=1 of 2 groups):
    // preserve exact verified grouping so NO marker is skipped and NO legacy tag reaches Reduce prompt or checkpoint.
    const packReduceGroupsLocal = (notes, budget) => {
      const groups = [];
      let current = '';
      for (let idx = 0; idx < notes.length; idx += 1) {
        let rest = `[Page ${idx + 1}/${notes.length} working notes]\n${notes[idx]}`;
        while (rest) {
          const separator = current ? '\n\n' : '';
          const available = budget - Buffer.byteLength(current, 'utf8') - Buffer.byteLength(separator, 'utf8');
          if (available < 4) { groups.push(current); current = ''; continue; }
          let len = 0;
          let usedBytes = 0;
          for (const ch of rest) {
            const cb = Buffer.byteLength(ch, 'utf8');
            if (usedBytes + cb > available) break;
            usedBytes += cb;
            len += ch.length;
          }
          const piece = rest.slice(0, len);
          const remaining = rest.slice(len);
          current += separator + piece;
          rest = remaining;
          if (rest) { groups.push(current); current = ''; }
        }
      }
      if (current) groups.push(current);
      return groups;
    };
    const { createHash: _v090CreateHash } = await import('node:crypto');
    const shaHex = (s) => _v090CreateHash('sha256').update(s).digest('hex');
    const makePartialFixture = async (tag, padLen, reduceNext, extraCallsUsed) => {
      const pad = 'x'.repeat(padLen);
      const { session: s } = _v090MakeMemorySession(entries);
      const capL = {
        targets: [{ provider: 'p', model: 'm', key: '["p","m"]', window: 1000000, output: 4096, margin: 4096, inputRatio: 0.85, maxInputBytes: 24000, scale: 1 }],
        shrinkLimit: 24000,
        shrinkTokenLimit: 200000,
      };
      const policyL = _v090ResolveConfig({
        archiveDir: join(root, `arc-${tag}`),
        summaryConcurrency: 3,
        continuationMaxExtraCalls: 4,
        continuationMemoryBytes: 2048,
        summaryInputMaxBytes: 24000,
        summaryRetryCount: 0,
        summaryRetryDelayMs: 0,
        preserveRecentMessages: 0,
        preserveRecentUserTokens: 0,
        windowFallback: 1000000,
      }).config;
      const markerOf = (i) => `M${String(i + 1).padStart(2, '0')}Z`;
      const makeClean = (i) => `## Goal\nKeep ${markerOf(i)}.\n\n## State\n${pad}\n\n## Next\nContinue.\n\n## Uncertain\nNone.`;
      const makeLegacy = (i) => `${legacyTag}\n${makeClean(i)}`;
      const ctx1 = {
        logger: { warn() {} },
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 1000000, maxOutputTokens: 4096 }),
          async *stream(req) {
            const joined = JSON.stringify(req.messages);
            const m = /Keep (M\d\dZ)/.exec(joined);
            const idx = m ? Number(m[1].slice(1, 3)) - 1 : 0;
            yield { type: 'text-delta', text: makeClean(idx) };
            yield { type: 'finish', kind: 'stop' };
          },
        },
      };
      let key = null;
      await _v090PrepareContinuation({
        ctx: ctx1, agent: { session: s, options: { provider: 'p', model: 'm' } }, session: s, seqs: s.surface.nodes.slice(1),
        policy: policyL, capacity: capL, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: `cmp-${tag}-1`,
        signal: new AbortController().signal, archiveRoot: join(root, `arc-${tag}`), parallelContinuation: true,
        onProgressIdentity: (k) => { key = k; },
      });
      const store = new _v090ProgressStore(join(root, 'continuation-progress'), s.id, key);
      const cur = store.read();
      const saved = structuredClone(cur.data);
      const legacyNotes = saved.pageNotes.map((_, i) => makeLegacy(i));
      const groups = packReduceGroupsLocal(legacyNotes, 7520);
      assert.ok(groups.length > reduceNext, `fixture ${tag} must have > ${reduceNext} groups (got ${groups.length})`);
      const priorMarkers = [...new Set(groups.slice(0, reduceNext).flatMap((g) => [...g.matchAll(/M\d\dZ/g)].map((x) => x[0])))];
      saved.pageNotes = legacyNotes;
      saved.reduced = false;
      saved.reduceNext = reduceNext;
      saved.reduceMemory = `## Goal\nKeep ${priorMarkers.join(' ')}.\n\n## State\nPartial.\n\n## Next\nContinue.\n\n## Uncertain\nNone.`;
      saved.reduceGroupHashes = groups.slice(0, reduceNext).map(shaHex);
      while (saved.calls.length < extraCallsUsed) {
        saved.calls.push({ phase: 'reduce', page: saved.segments.length, at: new Date().toISOString(), completed: false });
      }
      if (saved.calls.length > extraCallsUsed) {
        saved.calls = saved.calls.slice(0, extraCallsUsed);
      }
      saved.budgetGrants = [{ version: 2, calls: 0, next: 0, accepted: 0, requestId: `req-${tag}`, at: new Date().toISOString() }];
      delete saved.last;
      store.write(saved, cur.revision);
      return { s, policyL, capL, markerOf, groups, totalPages: saved.pageNotes.length };
    };

    const runPartialResume = async (fx, tag) => {
      let calls = 0;
      let sawLegacyInPrompt = false;
      const ctx2 = {
        logger: { warn() {} },
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 1000000, maxOutputTokens: 4096 }),
          async *stream(req) {
            calls += 1;
            const joined = JSON.stringify(req.messages);
            if (/verbatim-user-override/i.test(joined)) sawLegacyInPrompt = true;
            const found = [...new Set([...joined.matchAll(/M\d\dZ/g)].map((x) => x[0]))];
            yield { type: 'text-delta', text: `## Goal\nKeep ${found.join(' ')}.\n\n## State\nMerged.\n\n## Next\nContinue.\n\n## Uncertain\nNone.` };
            yield { type: 'finish', kind: 'stop' };
          },
        },
      };
      const done = await _v090PrepareContinuation({
        ctx: ctx2, agent: { session: fx.s, options: { provider: 'p', model: 'm' } }, session: fx.s, seqs: fx.s.surface.nodes.slice(1),
        policy: fx.policyL, capacity: fx.capL, chain: { targets: [{ provider: 'p', model: 'm' }] }, compactionId: `cmp-${tag}-2`,
        signal: new AbortController().signal, archiveRoot: join(root, `arc-${tag}`), parallelContinuation: true,
      });
      const text = _v090BlocksToText(done.checkpointBlocks);
      for (let i = 0; i < fx.totalPages; i += 1) {
        assert.ok(text.includes(fx.markerOf(i)), `${tag}: missing marker ${fx.markerOf(i)}`);
      }
      assert.equal(sawLegacyInPrompt, false, `${tag}: legacy tag must be stripped from Reduce prompt`);
      assert.equal(/verbatim-user-override/i.test(text), false, `${tag}: legacy tag must not appear in final checkpoint`);
      return { calls, text };
    };

    const fxD1 = await makePartialFixture('d1', 550, 1, 17);
    const resD1 = await runPartialResume(fxD1, 'd1');
    assert.equal(resD1.calls, fxD1.groups.length - 1, 'd1 must only run remaining reduce groups');
    const reuseD1 = await runPartialResume(fxD1, 'd1-reuse');
    assert.equal(reuseD1.calls, 0, 'd1 completed cache must reuse with 0 LLM calls');

    // (d2) Partial Reduce with legacy tags (800 ASCII, reduceNext=2 of 3 groups, 19/20 calls used with extra=4):
    // must complete in exactly 1 call (20/20) with all 16/16 markers and NO CONTINUATION_CALL_BUDGET.
    const fxD2 = await makePartialFixture('d2', 800, 2, 19);
    const resD2 = await runPartialResume(fxD2, 'd2');
    assert.equal(resD2.calls, 1, 'd2 must complete in exactly 1 remaining reduce call');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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
