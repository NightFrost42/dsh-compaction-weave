// Exercise the real planner, settings file, RPC budget guard and bundled client offline.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { selectCachePreservingRange } from '../lib/cache-policy.js';
import {
  DEFAULT_CONFIG, resolveConfig, resolveTargetPolicy, sanitizeAdvancedOverrides, validateAdvancedOverrides,
} from '../lib/config.js';
import { apply as mountEngine } from '../lib/engine-entry.js';
import { createRuntimeRpcHandler } from '../lib/index-rpc.js';
import { createWeaveRuntime } from '../lib/index-runtime.js';
import { createStatusInspector } from '../lib/index-status.js';
import { estimateStage1Sweep } from '../lib/microcompact.js';
import { computeSessionMemoryPolicyFingerprint as fingerprint } from '../lib/session-memory.js';
import {
  ADVANCED_OVERRIDE_SPECS, UI_MANAGED_SETTINGS_KEYS, SECURITY_FORBIDDEN_OVERRIDE_KEYS,
} from '../lib/settings-schema.js';
import { writeResumableCompaction } from '../lib/state.js';
import { StockTransactionAdapter } from '../lib/transaction.js';
import {
  defaultSummaryConfigPath, handleSummaryConfigRpc, mergeSummaryConfig, readSummaryConfig, validateSummaryConfig, writeSummaryConfig,
} from '../lib/summary-config.js';
import { FIELD_PARAM_SPECS, INITIAL_SETTINGS_FORM, TOKEN_TEXT_PRIMARY } from '../lib/client/constants.js';
import { dictionaries } from '../lib/client/locales.js';
import {
  buildSettingsRpcParams, decodeFullLoadedConfig, evaluateWindowBudgetClient, validateSettingsForm,
} from '../lib/client/settings-state.js';
import { applyEvents, buildMessage, buildToolBatch, createSession } from './m0-bench/session.mjs';

const results = [];
async function test(name, verify) {
  try {
    await using temp = await mkdtempDisposable(join(tmpdir(), 'wave9-'));
    await verify(join(temp.path, 'summary-config.json'));
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack });
    process.exitCode = 1;
  }
}

const route = { provider: 'p', model: 'm' };
const resolve = raw => resolveConfig(raw).config;
const targeted = (policy, base = {}) => resolveTargetPolicy(
  resolve({ ...base, modelPolicies: [{ ...route, ...policy }] }), route.provider, route.model,
);

function sweep({ window = 200000, saved = 12000, suffix = 45000, policy = resolve({}),
  wall = false, hasStage2Candidates = true, mode = 'pressure', parallel = false, total } = {}) {
  const thresholdTokens = window * 0.8;
  const messageBudgetTokens = window - 8000;
  const totalTokens = total ?? thresholdTokens + 1000;
  const session = createSession([buildMessage('user', 'Inspect.')]);
  applyEvents(session, buildToolBatch(['x'.repeat(120000)]));
  const result = session.surface.nodes.at(-1);
  applyEvents(session, [buildMessage('assistant', 'Done.')]);
  session.append('turn/start', { turn: 2 });
  if (parallel) applyEvents(session, buildToolBatch(['a', 'b'], 2));
  const nodes = [...session.surface.nodes];
  const pricedBySeq = new Map(nodes.map(seq => [seq, 0]));
  pricedBySeq.set(nodes[0], totalTokens - saved - suffix);
  pricedBySeq.set(result, saved);
  pricedBySeq.set(nodes[3], suffix);
  return estimateStage1Sweep({
    session, policy, mode, retainTokens: 0, hasStage2Candidates,
    measurement: { nodes, pricedBySeq, totalTokens, hardBudgetTotalTokens: wall ? messageBudgetTokens - 1 : totalTokens },
    spec: { contextWindow: window, workingWindow: window, thresholdTokens, messageBudgetTokens },
  });
}

function assertSkipped(plan) {
  assert.deepEqual([plan.skippedForLowCacheRoi, plan.sufficient, plan.shouldEnter, plan.deferForParallel],
    [true, false, false, false]);
}

for (const window of [200000, 272000]) {
  await test(window + ' Stage 1 skips inverted rewrites but keeps profitable trims and rescues', () => {
    const plan = sweep({ window });
    assert.equal(plan.estimatedTotalSaved, 12000);
    assert.equal(plan.invalidatedSuffixTokens, 45000);
    assertSkipped(plan);
    assertSkipped(sweep({ window, suffix: 49000 }));
    assert.equal(sweep({ window, suffix: 24000 }).shouldEnter, true);
    for (const rescue of [{ wall: true }, { hasStage2Candidates: false }]) {
      assert.equal(sweep({ window, ...rescue }).shouldEnter, true);
    }
    const floor = window * 0.08;
    const edge = { window, total: window * 0.75 + 7000, saved: 7000 };
    assert.equal(sweep({ ...edge, suffix: floor - 1 }).skippedForLowCacheRoi, false);
    assertSkipped(sweep({ ...edge, suffix: floor }));
    if (window === 200000) assertSkipped(sweep({ ...edge, suffix: 20000 }));
  });
}

await test('the 32768 cap binds when the scaled suffix floor would be 40000', () => {
  const edge = { window: 500000, total: 386000, saved: 10000 };
  assert.equal(sweep({ ...edge, suffix: 32767 }).skippedForLowCacheRoi, false);
  assertSkipped(sweep({ ...edge, suffix: 32768 }));
});

function cacheRange(policy, options = {}) {
  const session = createSession([
    buildMessage('system', 'Rules'),
    buildMessage('user', 'Summary', { kind: 'compact-checkpoint', compactionId: 'cp', preserved: [], memorySources: [] }),
    buildMessage('assistant', 'Heavy 1'), buildMessage('assistant', 'Heavy 2'),
    buildMessage('user', 'Question'), buildMessage('assistant', 'Answer'),
  ]);
  const nodes = [...session.surface.nodes];
  const prices = [2000, 11500, 75000, 65000, 15000, 15000];
  const measurement = { nodes, pricedBySeq: new Map(nodes.map((seq, i) => [seq, prices[i]])), totalTokens: 183500 };
  let outcome;
  const range = selectCachePreservingRange(session, measurement, 30000, policy, 128000, {
    spec: { workingWindow: 200000, thresholdTokens: 160000 }, ...options, onOutcome: value => { outcome = value; },
  });
  return { range, outcome };
}

for (const [level, policyFor] of [['global', resolve], ['model', targeted]]) {
  await test(level + ' rewrite, saving, and exact weak-prefix floors', () => {
    assert.equal(sweep({ policy: policyFor({ stage1MaxCacheRewriteRatio: 3.75 }) }).shouldEnter, true);
    assertSkipped(sweep({ policy: policyFor({ stage1MaxCacheRewriteRatio: 3.74 }) }));
    assert.equal(sweep({ policy: policyFor({ stage1MinSuffixRewriteTokens: 45001 }) }).shouldEnter, true);
    assertSkipped(sweep({ policy: policyFor({ stage1MinSuffixRewriteTokens: 45000 }) }));
    const policy = policyFor({ stage1MinReductionRatio: 0.1 });
    const cheap = { suffix: 5000, parallel: true };
    assert.equal(sweep(cheap).shouldEnter, true);
    assertSkipped(sweep({ ...cheap, policy }));
    assertSkipped(sweep({ ...cheap, policy: { ...policy, cachePreservePrefix: false } }));
    assert.equal(sweep({ ...cheap, policy, saved: 16100 }).shouldEnter, true);
    for (const exempt of [{ wall: true }, { hasStage2Candidates: false }, { mode: 'idle' }, { mode: 'manual' }]) {
      assert.equal(sweep({ ...cheap, policy, ...exempt }).shouldEnter, true);
    }
    const weak = cacheRange(resolve({}));
    assert.equal(weak.outcome.reason, 'weak-prefix');
    assert.equal(weak.outcome.minPreservablePrefixTokens, 45875);
    const disabled = policyFor({ cacheMinPreservedPrefixTokens: 0 });
    assert.ok(cacheRange(disabled).range);
    assert.ok(cacheRange(policyFor({ cacheMinPreservedPrefixTokens: 13500 })).range);
    assert.equal(cacheRange(policyFor({ cacheMinPreservedPrefixTokens: 13501 })).outcome.reason, 'weak-prefix');
    assert.equal(cacheRange(disabled, { minPreservablePrefixTokens: 14000 }).outcome.reason, 'weak-prefix');
  });
}

await test('cache policy bounds and inheritance preserve the pre-Wave-9 fingerprint by default', () => {
  const baseline = 'f0cc470988d125d86f0e72e688febd9cb88627ac851269513deaeb1d5bd50677';
  assert.equal(fingerprint({}), baseline);
  assert.equal(fingerprint(resolve({})), baseline);
  assert.equal(resolve({ retainRatio: 0.001 }).retainRatio, 0.01);
  assert.equal(fingerprint(resolve({ retainRatio: 0.001 })), '7df0062c4629cc690212c7177b4a7ffe5783abde99069500bf342d8b5ff82929');
  const fields = [
    ['stage1MaxCacheRewriteRatio', 2, 0.25, 20, [null, 0.24, 20.01]],
    ['stage1MinSuffixRewriteTokens', null, 0, 1000000, [-1, 1000001, 1.2]],
    ['stage1MinReductionRatio', null, 0.05, 0.8, [0, 0.049, 0.81]],
    ['cacheMinPreservedPrefixTokens', null, 0, 1000000, [-1, 1000001, 1.2]],
  ];
  for (const [key, fallback, min, max, invalid] of fields) {
    assert.equal(DEFAULT_CONFIG[key], fallback);
    assert.equal(fingerprint(resolve({ [key]: fallback })), baseline);
    assert.equal(fingerprint(targeted({ [key]: fallback }, { [key]: max })), baseline);
    for (const n of [min, max]) {
      const raw = { [key]: n };
      assert.deepEqual(resolveConfig(raw).unknown, []);
      assert.equal(targeted({}, raw)[key], n);
      assert.equal(targeted(raw, { [key]: fallback })[key], n);
      assert.notEqual(fingerprint(resolve(raw)), baseline);
    }
    for (const n of [...invalid, String(min), false, NaN, Infinity]) {
      assert.throws(() => resolve({ [key]: n }), new RegExp(key));
      assert.throws(() => targeted({ [key]: n }), new RegExp(key));
      assert.equal(validateAdvancedOverrides({ [key]: n }).ok, false);
    }
  }
});

const expectedKeys = `
retainRatio retainTokens manualRetainRatio manualRetainTokens preserveRecentMessages preserveRecentUserTokens
cacheMaxCheckpoints cacheMinSavingsTokens stage1MaxCacheRewriteRatio stage1MinSuffixRewriteTokens stage1MinReductionRatio cacheMinPreservedPrefixTokens minGrowthTokens
headroomTokens windowClampMin maxOverflowRetries summaryInputRatio summaryInputMaxBytes
idleCompactionMinTokens idleRetainTokens idleFullSummaryEnabled
observationMaskThresholdChars observationMaskHeadChars observationMaskTailChars
microcompactKeepRecentTools microcompactThresholdChars microcompactHeadChars microcompactTailChars microcompactRepeatedReadMinChars
persistedOutputThresholdChars persistedOutputHeadChars persistedOutputTailChars
snipKeepRecentTurns snipKeepRecentTokens snipMinSavingsTokens snipMaxSpansPerRescue
contextCollapseMinTokens contextCollapseMaxSpanTokens contextCollapseKeepRecentTokens contextCollapseKeepRecentTurns
proactiveEnabled proactiveMinTokens proactiveMinGrowthTokens sessionMemoryMinTokens sessionMemoryUpdateIntervalTokens sessionMemoryUpdateIntervalTurns sessionMemoryCooldownMs sessionMemoryMaxBytes
postCompactReinjectMaxFiles postCompactReinjectMaxBytes postCompactReinjectMaxFileBytes
continuationMaxBytes continuationMemoryBytes continuationMaxExtraCalls failureThreshold maxSummaryChunks language debug
`.trim().split(/\s+/);

await test('58 ordered settings share engine defaults and bounds without reserved keys', () => {
  assert.deepEqual(ADVANCED_OVERRIDE_SPECS.map(spec => spec.key), expectedKeys);
  assert.equal(new Set(expectedKeys).size, 58);
  assert.ok(Object.isFrozen(ADVANCED_OVERRIDE_SPECS));
  assert.deepEqual(SECURITY_FORBIDDEN_OVERRIDE_KEYS, ['hooks', 'archiveDir', 'strictHostFingerprints']);
  for (const key of SECURITY_FORBIDDEN_OVERRIDE_KEYS) assert.ok(!UI_MANAGED_SETTINGS_KEYS.includes(key), key);
  for (const [, key] of FIELD_PARAM_SPECS) assert.ok(UI_MANAGED_SETTINGS_KEYS.includes(key), key);
  assert.ok(UI_MANAGED_SETTINGS_KEYS.includes('summaryCjkTokensPerChar'));
  for (const key of [...UI_MANAGED_SETTINGS_KEYS, ...SECURITY_FORBIDDEN_OVERRIDE_KEYS]) {
    assert.ok(!expectedKeys.includes(key), key);
    assert.equal(validateAdvancedOverrides({ [key]: null }).ok, false);
  }
  for (const spec of ADVANCED_OVERRIDE_SPECS) {
    const { key, defaultValue, min, max } = spec;
    assert.ok(Object.isFrozen(spec) && Object.hasOwn(DEFAULT_CONFIG, key), key);
    assert.equal(DEFAULT_CONFIG[key], defaultValue, key);
    assert.equal(validateAdvancedOverrides({ [key]: null }).ok, Boolean(spec.nullable), key);
    for (const value of [defaultValue, ...(spec.values ?? []), min, max]) {
      if (value === undefined) continue;
      assert.deepEqual(validateAdvancedOverrides({ [key]: value }), { ok: true, value: { [key]: value } });
      if (key !== 'retainRatio' || value < DEFAULT_CONFIG.thresholdRatio) assert.equal(resolve({ [key]: value })[key], value, key);
    }
    if (min !== undefined) assert.equal(validateAdvancedOverrides({ [key]: min - 1 }).ok, false, key);
    if (max !== undefined) assert.equal(validateAdvancedOverrides({ [key]: max + 1 }).ok, false, key);
    if (spec.type === 'integer') assert.equal(validateAdvancedOverrides({ [key]: min + 0.5 }).ok, false, key);
  }
});

const invalid = [
  ['ADVANCED_OBJECT_REQUIRED', []], ['ADVANCED_OBJECT_REQUIRED', 1], ['ADVANCED_OBJECT_REQUIRED', '{'],
  ['ADVANCED_OBJECT_REQUIRED', new Date()], ['ADVANCED_UNSAFE_KEY', JSON.parse('{"__proto__":{"polluted":true}}')],
  ['ADVANCED_UNSAFE_KEY', { constructor: 1 }], ['ADVANCED_UNSAFE_KEY', { prototype: 1 }],
  ['ADVANCED_TOO_LARGE', { language: '界'.repeat(6000) }], ['ADVANCED_UNKNOWN_KEY', { exitCeiling: 1 }],
  ...['thresholdRatio', 'summaryCjkTokensPerChar', 'modelPolicies'].map(key => ['ADVANCED_UI_KEY', { [key]: 1 }]),
  ...SECURITY_FORBIDDEN_OVERRIDE_KEYS.map(key => ['ADVANCED_LOCAL_ONLY', { [key]: true }]),
  ['ADVANCED_INVALID_TYPE', { debug: 'true' }],
  ...[{ language: 'fr' }, { retainRatio: 0 }, { retainRatio: 0.001 }, { retainRatio: 1.1 }, { retainTokens: -1 }]
    .map(row => ['ADVANCED_OUT_OF_RANGE', row]),
  ['ADVANCED_CONFLICT', { retainRatio: 0.1, retainTokens: 0 }],
  ['ADVANCED_CONFLICT', { manualRetainRatio: 0, manualRetainTokens: 0 }],
];

const set = (file, params) => handleSummaryConfigRpc({ method: 'set', params }, file);
await test('strict validator, file writer and RPC reject invalid entries before changing bytes', async file => {
  const saved = { advancedOverrides: { debug: true } };
  writeSummaryConfig(file, saved);
  const bytes = readFileSync(file);
  assert.equal(validateAdvancedOverrides(null).ok, false);
  assert.equal(validateAdvancedOverrides({ bad: 'x'.repeat(16374) }).code, 'ADVANCED_UNKNOWN_KEY');
  assert.equal(validateAdvancedOverrides({ bad: 'x'.repeat(16375) }).code, 'ADVANCED_TOO_LARGE');
  for (const [code, advancedOverrides] of invalid) {
    const input = { advancedOverrides };
    const verdict = validateAdvancedOverrides(advancedOverrides);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, code);
    assert.equal(validateSummaryConfig(input).code, code);
    assert.throws(() => writeSummaryConfig(file, input), { code });
    assert.deepEqual(readFileSync(file), bytes);
    await assert.rejects(set(file, input), { code });
    await assert.rejects(set(file, { ...input, clear: ['advancedOverrides'] }), { code });
    assert.deepEqual(readFileSync(file), bytes);
  }
  assert.equal({}.polluted, undefined);
  assert.deepEqual(readSummaryConfig(file, { strict: true }).advancedOverrides, saved.advancedOverrides);
});

await test('merge resolves both retention pairs in either direction and protects higher layers', () => {
  const engine = { retainRatio: 0.3, manualRetainRatio: 0.4, debug: false, archiveDir: 'local', thresholdRatio: 0.7 };
  const raw = mergeSummaryConfig(engine, {
    advancedOverrides: { retainTokens: 0, manualRetainTokens: 10, debug: true, thresholdRatio: 0.9, archiveDir: 'remote', hooks: [] },
    thresholdRatio: 0.6,
  });
  assert.deepEqual(raw, { retainTokens: 0, manualRetainTokens: 10, debug: true, archiveDir: 'local', thresholdRatio: 0.6 });
  assert.equal(resolve(raw).retainTokens, 0);
  const ratios = { retainRatio: 0.25, manualRetainRatio: 0 };
  assert.deepEqual(mergeSummaryConfig(raw, { advancedOverrides: ratios }), {
    ...ratios, debug: true, archiveDir: 'local', thresholdRatio: 0.6,
  });
  assert.equal(mergeSummaryConfig(engine, { advancedOverrides: { thresholdRatio: 0.8 } }).thresholdRatio, 0.7);
  assert.equal(engine.retainRatio, 0.3);
  assert.equal(resolve(mergeSummaryConfig(engine, null)).retainRatio, 0.3);
  assert.equal(resolve(mergeSummaryConfig({}, null)).retainRatio, DEFAULT_CONFIG.retainRatio);
});

await test('partial set and both model clears preserve overrides, explicit deletion restores inheritance', async file => {
  const advancedOverrides = { stage1MinReductionRatio: 0.25, debug: true };
  await set(file, { advancedOverrides });
  const first = readSummaryConfig(file, { strict: true });
  first.advancedOverrides.debug = false;
  assert.deepEqual(readSummaryConfig(file, { strict: true }).advancedOverrides, advancedOverrides);
  await set(file, { ...route, maxTokens: 1000, summaryConcurrency: 3 });
  await set(file, { advancedOverrides: undefined });
  assert.deepEqual(readSummaryConfig(file).advancedOverrides, advancedOverrides);
  assert.deepEqual((await set(file, { provider: '', model: '' })).config.advancedOverrides, advancedOverrides);
  await set(file, route);
  assert.deepEqual((await handleSummaryConfigRpc({ method: 'clear' }, file)).config.advancedOverrides, advancedOverrides);
  for (const params of [{ clear: ['advancedOverrides'] }, { advancedOverrides: {} }, { advancedOverrides: null }]) {
    await set(file, { advancedOverrides });
    const saved = (await set(file, params)).config;
    assert.equal(saved.summaryConcurrency, 3);
    assert.ok(!Object.hasOwn(JSON.parse(readFileSync(file)), 'advancedOverrides'));
    assert.equal(mergeSummaryConfig({ stage1MinReductionRatio: 0.5 }, saved).stage1MinReductionRatio, 0.5);
  }
  writeSummaryConfig(file, { advancedOverrides: {} });
  assert.equal(readSummaryConfig(file), null);
  writeSummaryConfig(file, { advancedOverrides, clear: ['advancedOverrides'] });
  assert.equal(readSummaryConfig(file), null);
});

await test('damaged entries and both members of a retention conflict are isolated on strict and ordinary reads', file => {
  const corrupt = {
    debug: true, language: 'xx', unknown: 42, hooks: [], summaryCjkTokensPerChar: 1, windowClampMin: 1,
    retainRatio: 0.2, retainTokens: 0, manualRetainRatio: 0, manualRetainTokens: 33, stage1MinSuffixRewriteTokens: 0,
    ...JSON.parse('{"__proto__":1}'),
  };
  const valid = { debug: true, stage1MinSuffixRewriteTokens: 0 };
  const { ignored, value } = sanitizeAdvancedOverrides(corrupt);
  assert.deepEqual(value, valid);
  assert.deepEqual(ignored.map(row => row.key).sort(), Object.keys(corrupt).filter(key => !Object.hasOwn(valid, key)).sort());
  const warnings = [];
  const warn = msg => warnings.push(msg);
  writeFileSync(file, JSON.stringify({ advancedOverrides: corrupt }));
  for (const strict of [true, false, true]) {
    const saved = readSummaryConfig(file, { strict, logger: { warn } });
    assert.deepEqual(saved.advancedOverrides, valid);
    assert.equal(mergeSummaryConfig({ retainRatio: 0.4 }, saved).retainRatio, 0.4);
  }
  assert.equal(warnings.length, 1);
  for (const { key } of ignored) assert.ok(warnings[0].includes(key), key);
  writeFileSync(file, JSON.stringify({ advancedOverrides: { debug: true, cacheMaxCheckpoints: 0 } }));
  for (const strict of [false, true]) assert.deepEqual(readSummaryConfig(file, { strict, warn }).advancedOverrides, { debug: true });
  assert.equal(warnings.length, 2);
  for (const root of [null, ['bad'], { language: '界'.repeat(6000) }]) {
    assert.equal(sanitizeAdvancedOverrides(root).value, null);
    assert.equal(sanitizeAdvancedOverrides(root).ignored[0].key, '(root)');
    writeFileSync(file, JSON.stringify({ advancedOverrides: root, thresholdRatio: 0.65 }));
    for (const strict of [false, true]) {
      const config = readSummaryConfig(file, { strict, warn });
      assert.equal(config.thresholdRatio, 0.65);
      assert.ok(!Object.hasOwn(config, 'advancedOverrides'));
    }
  }
  assert.equal(warnings.length, 4);
  for (const other of [{ summarizationProvider: 3 }, { thresholdRatio: 2 }, { summaryConcurrency: -1 }]) {
    writeFileSync(file, JSON.stringify({ ...other, advancedOverrides: ['bad'] }));
    assert.throws(() => readSummaryConfig(file, { strict: true, warn }), { code: 'INVALID_SAVED_SETTINGS' });
  }
});

function budgetHost(file, engineConfig) {
  let inspections = 0;
  const rpc = createRuntimeRpcHandler({
    engineConfig, summaryConfigPath: file, getLlm: () => null,
    registry: { runtime: { refreshAllConfigs() {} }, liveEngines: new Set() },
  }, {
    inspectWindowStatus() {
      inspections++;
      return { publicStatus: { ...route, reservedCompletionTokens: 8000 } };
    },
    invalidateArchiveStats() {}, collectWindowStatus() {}, readRuntimeDetails() {},
    publicInheritedWindowConfig() {}, publicInheritedPolicyConfig() {},
  });
  return { save: params => rpc({ method: 'set', params }), count: () => inspections };
}

await test('active route validates clamp, headroom, retention, and restored budgets before persistence', async file => {
  const host = budgetHost(file, { windowFallback: 4096, windowClampMin: 200000, headroomTokens: 0, retainTokens: 155000 });
  await host.save({ advancedOverrides: { debug: true } });
  const before = readFileSync(file);
  for (const advancedOverrides of [{ headroomTokens: 50000 }, { windowClampMin: 4096 }, { retainTokens: 160000 }]) {
    await assert.rejects(host.save({ advancedOverrides }), { code: 'INVALID_WINDOW_MESSAGE_BUDGET' });
    assert.deepEqual(readFileSync(file), before);
  }
  assert.equal(host.count(), 3);
  await host.save({ advancedOverrides: { retainRatio: 0.55 } });
  assert.equal(host.count(), 4);
  await assert.rejects(host.save({ thresholdRatio: 0.55 }), { code: 'INCOMPATIBLE_ENGINE_SETTINGS' });
  await host.save({ advancedOverrides: { retainTokens: 140000 } });
  await assert.rejects(host.save({ thresholdRatio: 0.6 }), { code: 'INVALID_WINDOW_MESSAGE_BUDGET' });
  await host.save({ advancedOverrides: { retainRatio: 0.55 } });
  const guard = budgetHost(file, { retainTokens: 200000 });
  for (const params of [{ clear: ['advancedOverrides'] }, { advancedOverrides: null }, { advancedOverrides: {} }, { advancedOverrides: { debug: true } }]) {
    await assert.rejects(guard.save(params), { code: 'INVALID_WINDOW_MESSAGE_BUDGET' });
  }
  assert.deepEqual(readSummaryConfig(file).advancedOverrides, { retainRatio: 0.55 });
});

await test('clearing non-budget overrides never inspects an unrelated route budget', async file => {
  const host = budgetHost(file, { retainTokens: 200000 });
  for (const params of [{ clear: ['advancedOverrides'] }, { advancedOverrides: null }, { advancedOverrides: {} }]) {
    await host.save({ advancedOverrides: { debug: true } });
    await host.save(params);
    assert.equal(readSummaryConfig(file)?.advancedOverrides, undefined);
  }
  assert.equal(host.count(), 0);
});

// Mount the production entry point with an isolated settings home and an empty gate row.
async function withEngine(file, { base = {}, initial = { debug: true }, adapter } = {}, verify) {
  const home = process.env.DSH_HOME;
  const warnings = [];
  const tools = [];
  const session = createSession([], { maxTokens: 8000 });
  const sessions = new Map([[session.id, session]]);
  let engine, dispose, registry;
  try {
    process.env.DSH_HOME = dirname(file);
    const path = defaultSummaryConfigPath();
    writeSummaryConfig(path, { advancedOverrides: initial });
    const logger = { info() {}, warn: message => warnings.push(message) };
    const mount = {
      engineConfig: {}, resolvedStartup: resolveConfig({}), summaryConfigPath: path,
      getSessions: () => sessions, getLlm: () => null, services: { stockAdapter: adapter },
    };
    registry = createWeaveRuntime({ logger }, mount);
    mount.registry = registry;
    const row = { archiveDir: join(dirname(file), 'archive'), ...base };
    if (adapter) registry.registerRecoveryConfig(row);
    dispose = mountEngine({
      on() {}, sessions, logger,
      provide(name, service) { if (name === 'compaction') engine = service; },
      inject([name], attach) {
        if (name === 'tools') attach({ tools: { register: spec => tools.push(spec) } });
        if (name === 'compactionWeaveTransactions' && adapter) attach({ compactionWeaveTransactions: adapter });
        if (name === 'compactionWeaveRuntime') attach({ compactionWeaveRuntime: registry.runtime });
      },
    }, row);
    mount.defaultStateStore = engine.sessionState;
    const rpc = createRuntimeRpcHandler(mount, createStatusInspector(mount));
    const save = params => rpc({ method: 'set', params: { ...params, sessionId: session.id } });
    await verify({ engine, path, session, save, warnings, tools, registry: mount.registry });
  } finally {
    dispose?.();
    registry?.dispose();
    if (home === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = home;
  }
}

await test('mounted 60% trigger rejects both oversized retention forms before writing', file =>
  withEngine(file, { base: { thresholdRatio: 0.6 } }, async ({ engine, session, path, save }) => {
    engine._lastSpec.set(session, { ...route, windowSource: 'adapter', adapterWindow: 200000, contextWindow: 200000 });
    const before = readFileSync(path);
    for (const [advancedOverrides, code] of [
      [{ retainTokens: 125000 }, 'INVALID_WINDOW_MESSAGE_BUDGET'],
      [{ retainRatio: 0.65 }, 'INCOMPATIBLE_ENGINE_SETTINGS'],
    ]) {
      await assert.rejects(save({ advancedOverrides }), { code });
      assert.deepEqual(readFileSync(path), before);
    }
    await save({ advancedOverrides: { retainTokens: 119999 } });
    assert.equal(engine.config.retainTokens, 119999);
  }));

await test('the session owner supplies the model trigger even when a different engine is the default', file =>
  withEngine(file, { base: { modelPolicies: [{ ...route, thresholdRatio: 0.6 }] } }, async ({ registry, engine, session, save }) => {
    const other = { config: resolve({}), validateSettings: saved => resolve(mergeSummaryConfig({}, saved)) };
    registry.liveEngines.add(other);
    registry.runtime.getDefaultEngine = () => other;
    engine._lastSpec.set(session, { ...route, windowSource: 'adapter', adapterWindow: 200000, contextWindow: 200000 });
    await assert.rejects(save({ advancedOverrides: { retainTokens: 120000 } }), { code: 'INVALID_WINDOW_MESSAGE_BUDGET' });
    await save({ advancedOverrides: { retainTokens: 119999 } });
  }));

await test('a mapped route rejects impossible fixed retention even without an output reserve', file =>
  withEngine(file, { base: { windowProviderMap: { 'p/m': 100000 } } }, async ({ session, path, save }) => {
    session.requestHeader = () => ({ config: route });
    const before = readFileSync(path);
    await assert.rejects(save({ advancedOverrides: { retainTokens: 80000 } }), { code: 'INVALID_WINDOW_MESSAGE_BUDGET' });
    assert.deepEqual(readFileSync(path), before);
    // The default headroom further reduces the zero-reserve trigger to 67000.
    await assert.rejects(save({ advancedOverrides: { retainTokens: 67000 } }), { code: 'INVALID_WINDOW_MESSAGE_BUDGET' });
    await save({ advancedOverrides: { retainTokens: 66999 } });
  }));

for (const [name, base, initial] of [
  ['inherited model threshold', { modelPolicies: [{ ...route, thresholdRatio: 0.6 }] }, { retainRatio: 0.65, debug: true }],
  ['global threshold', {}, { retainRatio: 0.8, debug: true }],
  ['inherited ratio', { thresholdRatio: 0.6, retainRatio: 0.22 }, { retainRatio: 0.65, debug: true }],
  ['inherited fixed retention', { retainTokens: 1234 }, { retainRatio: 0.8, debug: true }],
  ['null fixed retention', { retainTokens: 1234, modelPolicies: [{ ...route, thresholdRatio: 0.1 }] }, { retainTokens: null, debug: true }],
  ['conflicting ratio with null fixed retention',
    { retainTokens: 1234, modelPolicies: [{ ...route, thresholdRatio: 0.1 }] },
    { retainRatio: 0.65, retainTokens: null, debug: true }],
]) {
  await test('contextual recovery preserves valid siblings and warns once for ' + name, file =>
    withEngine(file, { base, initial }, async ({ engine, path, warnings, save }) => {
      const before = readFileSync(path);
      for (const config of [engine.config, engine.readLiveConfig(), await engine.readLiveConfigAsync(),
        engine._withConfig(() => engine.config), await engine._withConfigAsync(() => engine.config)]) {
        assert.equal(config.debug, true);
        assert.equal(config.retainRatio, base.retainRatio ?? DEFAULT_CONFIG.retainRatio);
        assert.equal(config.retainTokens, base.retainTokens ?? null);
      }
      const merged = mergeSummaryConfig(base, readSummaryConfig(path), { file: path, warn: message => warnings.push(message) });
      assert.equal(merged.debug, true);
      assert.equal(merged.retainRatio, base.retainRatio);
      assert.equal(merged.retainTokens, base.retainTokens);
      assert.equal(warnings.filter(message => message.includes('advancedOverrides')).length, 1);
      await assert.rejects(save({ advancedOverrides: initial }), { code: 'INCOMPATIBLE_ENGINE_SETTINGS' });
      assert.deepEqual(readFileSync(path), before);
      writeFileSync(path, JSON.stringify({ advancedOverrides: initial, summaryConcurrency: 0 }));
      assert.throws(() => engine.readLiveConfig(), { code: 'INVALID_SAVED_SETTINGS' });
      await assert.rejects(engine.readLiveConfigAsync(), { code: 'INVALID_SAVED_SETTINGS' });
    }));
}

await test('hot enabling context_compact registers once and handles requests without restart', file =>
  withEngine(file, { initial: { proactiveEnabled: false } }, async ({ session, save, tools }) => {
    const registered = () => tools.filter(tool => tool.name === 'context_compact');
    assert.equal(registered().length, 0);
    const toggle = proactiveEnabled => save({ advancedOverrides: { proactiveEnabled } });
    assert.equal((await toggle(true)).restartRequired, false);
    assert.equal(registered().length, 1);
    const request = async () => JSON.parse(await registered()[0].execute({ reason: 'Tests completed.' }, { agent: { session } }));
    assert.equal((await request()).status, 'queued');
    await toggle(false);
    assert.equal((await request()).status, 'disabled');
    await toggle(true);
    assert.equal(registered().length, 1);
  }));

function recoveryAdapter() {
  // Exercise the stock recovery path with no live writer or pending persistence journal.
  return Object.assign(Object.create(StockTransactionAdapter.prototype), {
    roots: new Map(), backupStores: new Map(), blocked: new Set(), sessions: new Map(),
    backend: { tracker: { writers: new Map() } },
  });
}

await test('recovery registrations track saved thresholds across same-root registration and clear', async file => {
  const adapter = recoveryAdapter();
  await withEngine(file, { initial: { failureThreshold: 2 }, adapter }, async ({ engine, registry, save, path }) => {
    const root = engine.journal.root;
    const checkRoot = (key, expected) => {
      assert.equal(registry.recoveryConfigs.get(key)[2], expected);
      assert.equal(adapter.roots.get(key).failureThreshold, expected);
    };
    const checkMounted = expected => {
      assert.equal(engine.config.failureThreshold, expected);
      checkRoot(root, expected);
    };
    checkMounted(2);
    registry.registerRecoveryConfig({ archiveDir: join(dirname(file), 'other', 'archive'), failureThreshold: 7 });
    const other = [...registry.recoveryConfigs.keys()].find(key => key !== root);
    checkRoot(other, 2);
    await save({ advancedOverrides: { failureThreshold: 5 } });
    checkMounted(5);
    checkRoot(other, 5);
    registry.registerRecoveryConfig({ archiveDir: engine.config.archiveDir });
    checkMounted(5);
    engine.refreshLiveConfig();
    checkMounted(5);
    await save({ clear: ['advancedOverrides'] });
    checkMounted(3);
    checkRoot(other, 7);

    await save({ advancedOverrides: { failureThreshold: 5 } });
    writeFileSync(path, '{');
    registry.runtime.refreshAllConfigs();
    checkRoot(root, 3);
    checkRoot(other, 7);
  });
});

await test('crash recovery uses hot failureThreshold and restores the default on clear', async file => {
  const adapter = recoveryAdapter();
  await withEngine(file, { initial: { failureThreshold: 2 }, adapter }, async ({ engine, save }) => {
    const recover = async (id, consecutiveFailures) => {
      writeResumableCompaction(engine.sessionState, id, {
        jobId: id, status: 'running', trigger: 'manual', remainingSeqs: [1], consecutiveFailures,
      });
      await adapter.recoverBeforeOpen(id);
      return engine.sessionState.read(id).resumableCompaction.status;
    };
    assert.equal(await recover('initial', 1), 'paused_failure');
    await save({ advancedOverrides: { failureThreshold: 5 } });
    assert.equal(await recover('updated', 1), 'interrupted');
    assert.equal(await recover('below-limit', 3), 'interrupted');
    assert.equal(await recover('at-limit', 4), 'paused_failure');
    await save({ clear: ['advancedOverrides'] });
    assert.equal(await recover('below-default', 1), 'interrupted');
    assert.equal(await recover('default', 2), 'paused_failure');
  });
});

await test('budget preview uses the draft clamp and restores inheritance when removed', () => {
  const inherited = { windowFallback: 4096, windowClampMin: 200000 };
  const preview = (advancedOverridesText, windowClampMin) => evaluateWindowBudgetClient(
    { ...INITIAL_SETTINGS_FORM, advancedOverridesText }, { advancedOverrides: true },
    { ...route, windowClampMin, reservedCompletionTokens: 8000 },
    inherited, { windowFallback: '', windowProviderMap: {} },
  );
  assert.equal(preview('{"windowClampMin":4096}', 200000).shouldBlock, true);
  assert.equal(preview('{}', 4096).effectiveBudget, 192000);
});

const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const nodes = tree => tree?.children ? [tree, ...tree.children.flatMap(nodes)] : [];
const textOf = tree => tree?.children ? tree.children.map(textOf).join(' ') : String(tree ?? '');

async function mount(file, language) {
  const states = [], effects = [], writes = [];
  let index, section, api;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const i = index++;
      if (!(i in states)) states[i] = initial;
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next; }];
    },
    useEffect: effect => effects.push(effect),
  };
  runInNewContext(client, {
    window: { __ModuleLoader__: { load({ factory }) { api = factory(() => react); } } },
    async fetch(_, { body }) {
      const payload = JSON.parse(body);
      if (payload.method === 'set') writes.push(payload.params);
      const value = await handleSummaryConfigRpc(payload, file, { listProviders: () => [] });
      return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
    },
  });
  const strings = dictionaries[language];
  api.apply({
    locale: { bind: () => key => strings[key] },
    slots: {
      inject: (_, register) => register(),
      register: ({ name }, fn) => { if (name === 'settings.section') section = fn; },
    },
  });
  const render = () => { index = 0; return section({}); };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  render();
  const [dispose] = effects.map(fn => fn());
  await settle();
  const field = suffix => nodes(render()).find(n => n.props.id === 'weave-advanced-overrides-' + suffix);
  return {
    render, field, writes, dispose,
    edit: value => field('json').props.onChange({ target: { value } }),
    async click(text) {
      nodes(render()).find(n => n.type === 'button' && textOf(n) === text).props.onClick();
      await settle();
    },
  };
}

for (const language of ['zh', 'en']) {
  await test(language + ' drawer placement, live validation, reference and isolated save/clear', async file => {
    const strings = dictionaries[language];
    const saved = { debug: true, stage1MinSuffixRewriteTokens: 0 };
    writeSummaryConfig(file, { ...route, advancedOverrides: saved });
    const ui = await mount(file, language);
    const group = ui.field('group'), reference = ui.field('reference');
    assert.equal(group.type, 'details');
    assert.equal(group.props['data-settings-group'], 'advanced-overrides');
    assert.equal(reference.type, 'details');
    assert.ok(!group.props.open && !reference.props.open);
    const siblings = ui.render().children.filter(Boolean);
    const i = siblings.findIndex(n => n.props?.id === group.props.id);
    assert.equal(siblings[i - 1].props['data-settings-group'], 'archive-storage');
    assert.ok(textOf(siblings[i + 1]).includes(strings.save));
    assert.ok(textOf(group).includes(strings.advancedOverridesHint));
    assert.ok(textOf(group).includes(strings.advancedOverridesClear));
    assert.equal(ui.field('clear').props.id, 'weave-advanced-overrides-clear');
    assert.equal(ui.field('json').type, 'textarea');
    assert.match(ui.field('json').props.style.fontFamily, /monospace/);
    assert.equal(ui.field('json').props.value, JSON.stringify(saved, null, 2));
    assert.deepEqual(nodes(reference).filter(n => n.type === 'dt').map(textOf), expectedKeys);
    assert.ok(!textOf(reference).includes('summaryCjkTokensPerChar'));
    assert.ok(textOf(reference).includes('[0.01, 1]'));
    assert.ok(textOf(reference).includes('[0.25, 20]'));
    assert.ok(!client.includes('state-warning-'));
    for (const [input, code] of [
      ['{', 'ADVANCED_JSON_SYNTAX'], ['null', 'ADVANCED_OBJECT_REQUIRED'],
      ...invalid.filter(([, value]) => !(value instanceof Date)).map(([code, value]) => [JSON.stringify(value), code]),
    ]) {
      ui.edit(input);
      const error = ui.field('error');
      assert.ok(textOf(error).includes(strings[code]), code);
      assert.equal(error.props.style.color, TOKEN_TEXT_PRIMARY);
      assert.match(error.props.style.borderLeft, /--dsw-alias-state-error/);
      assert.ok(nodes(ui.field('group')).every(n => !n.props.style?.color?.includes('--dsw-alias-state-')));
      await ui.click(strings.save);
      assert.equal(ui.writes.length, 0);
    }
    ui.edit('{"language":"en"}');
    assert.equal(ui.field('error'), undefined);
    await ui.click(strings.save);
    assert.deepEqual(ui.writes.at(-1).advancedOverrides, { language: 'en' });
    await ui.click(strings.clear);
    assert.ok(!Object.hasOwn(ui.writes.at(-1), 'advancedOverrides'));
    assert.deepEqual(readSummaryConfig(file).advancedOverrides, { language: 'en' });
    ui.edit('{');
    await ui.click(strings.advancedOverridesClear);
    assert.deepEqual(ui.writes.at(-1).clear, ['advancedOverrides']);
    assert.equal(ui.field('json').props.value, '');
    assert.equal(ui.field('error'), undefined);
    assert.equal(readSummaryConfig(file)?.advancedOverrides, undefined);
    await ui.click(strings.save);
    assert.ok(!ui.writes.at(-1).clear?.includes('advancedOverrides'));
    ui.dispose();
  });
}

await test('untouched drafts remain inherited and unsaved JSON survives an unrelated reload', () => {
  const config = { advancedOverrides: { debug: true } };
  const loaded = decodeFullLoadedConfig(INITIAL_SETTINGS_FORM, config);
  for (const clear of [false, true]) {
    assert.ok(!Object.hasOwn(buildSettingsRpcParams(loaded.form, loaded.touched, clear), 'advancedOverrides'));
  }
  const touched = { advancedOverrides: true };
  const form = { ...loaded.form, advancedOverridesText: '{"debug":false}' };
  const refreshed = decodeFullLoadedConfig(form, config, null, touched);
  assert.equal(refreshed.form.advancedOverridesText, form.advancedOverridesText);
  assert.deepEqual(buildSettingsRpcParams(refreshed.form, refreshed.touched, false).advancedOverrides, { debug: false });
  for (const advancedOverridesText of ['   ', '{}']) {
    const draft = { ...form, advancedOverridesText };
    assert.equal(validateSettingsForm(draft, false, key => key, touched), null);
    assert.deepEqual(buildSettingsRpcParams(draft, touched, false).clear, ['advancedOverrides']);
  }
});

console.log(JSON.stringify(results, null, 2));
