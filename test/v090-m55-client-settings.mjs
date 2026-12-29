// End-to-end Settings checks with the generated client and local RPC handlers.
// Each case owns its config directory. No network, model or live session is used.
// Compare predictions to actual writes and keep the frozen M0 slice executable.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  BUNDLE_TARGETS, assertNoRelativeImports, computeBundleSourceSha256, listBundleSourceFiles, projectRoot,
} from '../scripts/build-bundles.mjs';
import { resolveConfig, resolveEffectiveMinimumReductionRatio } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { createRuntimeRpcHandler } from '../lib/index-rpc.js';
import { createStatusInspector } from '../lib/index-status.js';
import { describeSettings } from '../lib/runtime-report.js';
import { EXPERIENCE_PRESETS, EXPERIENCE_PRESET_KEYS } from '../lib/settings-schema.js';
import { mergeSummaryConfig, readSummaryConfig, validateSummaryConfig } from '../lib/summary-config.js';
import { dictionaries } from '../lib/client/locales.js';
import { evaluateWindowBudgetClient, extractWindowBaseline } from '../lib/client/settings-state.js';

const read = file => readFileSync(join(projectRoot, file), 'utf8');
const client = read('lib/client.js');
const cap = 'largeWindowSoftCapTokens';
const wake = 'idleNonHumanWakeupEnabled';
const ratio = 'minimumReductionRatio';
const route = { provider: 'p', model: 'm' };
const results = [];

async function test(name, verify) {
  try {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'weave-m55-'));
    await verify(join(scratch.path, 'settings.json'));
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack });
    process.exitCode = 1;
  }
}

function createSettingsHost(file, { engineConfig = {}, lock, maxTokens = 8192, contextWindow = 1_000_000 } = {}) {
  const session = { id: 'settings-' + results.length, requestHeader: () => ({ config: { ...route, maxTokens } }) };
  const sessions = new Map([[session.id, session]]);
  const resolvePolicy = saved => resolveConfig(mergeSummaryConfig(engineConfig, saved)).config;
  let state = { window: lock };
  let lookups = 0;
  const engine = Object.assign(Object.create(WeaveCompactionEngine.prototype), {
    ctx: { llm: { resolveModelInfo() { lookups++; return { contextWindow }; } } },
    sessionState: { read: () => state, update: (_, change) => { state = change(state); } },
    _configScope: { getStore: () => undefined },
    _lastSpec: new WeakMap(),
    readLiveConfig: () => resolvePolicy(readSummaryConfig(file)),
    describeSettings: saved => describeSettings(engineConfig, saved, resolvePolicy(saved)),
    log() {},
  });
  engine.refreshLiveConfig();
  const runtime = {
    getEngineForSession: () => engine, getDefaultEngine: () => engine, getBiliConflict: () => null,
    refreshAllConfigs: () => engine.refreshLiveConfig(),
  };
  const mount = {
    engineConfig, resolvedStartup: resolveConfig(engineConfig), summaryConfigPath: file,
    getSessions: () => sessions, getLlm: () => ({ listProviders: () => [] }),
    defaultStateStore: engine.sessionState,
    registry: { runtime, liveEngines: new Set([engine]), activeCompactions: new Map() },
  };
  const rpc = createRuntimeRpcHandler(mount, createStatusInspector(mount));
  return {
    rpc, set: params => rpc({ method: 'set', params }), engine, session,
    resolveSpec: () => engine._resolveSpec({ session, options: route }),
    get lookups() { return lookups; },
  };
}

function loadClient(react, fetch) {
  const required = [];
  let clientModule;
  function load({ id, factory }) {
    assert.equal(id, 'dsh-compaction-weave');
    clientModule = factory(name => {
      required.push(name);
      assert.equal(name, 'react');
      return react;
    });
  }
  runInNewContext(client, { window: { __ModuleLoader__: { load } }, fetch });
  assert.deepEqual(required, ['react']);
  assert.deepEqual(Array.from(clientModule.inject), ['slots', 'locale']);
  assert.equal(typeof clientModule.apply, 'function');
  return clientModule;
}

function nodes(tree) {
  return tree?.children ? [tree, ...tree.children.flatMap(nodes)] : [];
}

function textOf(tree) {
  return tree?.children ? tree.children.map(textOf).join(' ') : String(tree ?? '');
}

async function mountSettings(host, language) {
  const states = [], effects = [], writes = [], pending = new Set();
  let cursor, section, translations, windowStatus;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = initial;
      return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    useEffect: effect => effects.push(effect),
  };
  const module = loadClient(react, (_, { body }) => {
    const payload = JSON.parse(body);
    if (payload.method === 'set') writes.push(payload.params);
    const task = host.rpc(payload).then(value => {
      if (payload.method === 'get' || payload.method === 'set') windowStatus = value.windowStatus;
      return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
    });
    pending.add(task);
    return task;
  });
  module.apply({
    effect: register => register(),
    locale: {
      register: (_, data) => { translations = data[language]; },
      bind: () => key => {
        assert.equal(typeof translations[key], 'string', key);
        return translations[key];
      },
    },
    slots: {
      inject: (_, register) => register(),
      register: ({ name }, component) => { if (name === 'settings.section') section = component; },
    },
  });
  function render() {
    cursor = 0;
    return section({ sessionId: host.session.id });
  }
  async function settle() {
    await Promise.all(pending);
    pending.clear();
    await new Promise(resolve => setImmediate(resolve));
  }
  render();
  const [dispose] = effects.map(effect => effect());
  await settle();
  const find = predicate => nodes(render()).find(predicate);
  const field = suffix => find(n => n.props.id === 'weave-' + suffix);
  return {
    render, field, writes, dispose,
    get windowStatus() { return windowStatus; },
    change(suffix, value) {
      field(suffix).props.onChange({ target: typeof value === 'boolean' ? { checked: value } : { value: String(value) } });
    },
    preset: id => find(n => n.props['data-preset-id'] === id).props.onClick(),
    async save() {
      find(n => n.type === 'button' && n.children.includes(translations.save)).props.onClick();
      await settle();
      return writes.at(-1);
    },
  };
}

await test('three self-contained entries share a source hash that excludes all outputs', () => {
  const files = listBundleSourceFiles();
  const hash = computeBundleSourceSha256();
  const { version } = JSON.parse(read('package.json'));
  assert.deepEqual(BUNDLE_TARGETS.map(t => t.outfile), ['lib/bundle-index.mjs', 'lib/bundle-engine.mjs', 'lib/client.js']);
  for (const { entry, outfile } of BUNDLE_TARGETS) {
    assert.ok(files.includes(entry));
    assert.ok(!files.includes(outfile));
    const code = read(outfile);
    assert.equal(code.split(/\r?\n/)[0], '// @weave-bundle entry=' + entry + ' sourceSha256=' + hash + ' version=' + version);
    assertNoRelativeImports(code, outfile);
  }
  const symbols = new Set();
  for (const file of readdirSync(join(projectRoot, 'lib/client'))) {
    const source = read('lib/client/' + file);
    assert.doesNotMatch(source, /from ['"]node:/);
    for (const [, name] of source.matchAll(/^(?:export )?(?:async )?function (\w+)\(/gm)) {
      assert.ok(!symbols.has(name), name);
      symbols.add(name);
    }
  }
  assert.deepEqual(Object.keys(dictionaries.zh).sort(), Object.keys(dictionaries.en).sort());
});

await test('DSH startup and frozen source consumers', () => {
  loadClient({ createElement() {} });
  assert.doesNotMatch(client, /^\s*(?:import|export)\s|\bsetInterval\b/m);
  assert.deepEqual([...client.matchAll(/\brequire\(['"]([^'"]+)['"]\)/g)].map(m => m[1]), ['react', 'react-dom']);
  const start = client.indexOf('const isMigrationResume = resumable.trigger');
  const end = client.indexOf('const resumePercent =', start);
  assert.ok(start >= 0 && end > start);
  const eligibility = runInNewContext('(resumable) => { ' + client.slice(start, end) + 'return [isSourceChanged, discardOnly]; }');
  assert.deepEqual([...eligibility({ sourceChanged: true })], [true, true]);
  assert.deepEqual([...eligibility({ verificationState: 'unverified_unloaded' })], [false, true]);
  assert.deepEqual([...eligibility({ trigger: 'migration' })], [false, false]);
  for (const literal of [
    "t('loadError')", "id: 'weave-reinject-workspace-overrides'", 'function normalizeSessionMemory(raw)',
    'function sessionMemoryChanged(a, b)', 'Math.round(Number(timeoutText) * 1000)',
    'Math.round(Number(String(form.summaryTimeout).trim()) * 1000)', 'effectiveReinjectMaxBytes',
  ]) assert.ok(client.includes(literal), literal);
});

await test('soft cap and idle wakeup validate before writes and preserve inherited settings', async file => {
  const host = createSettingsHost(file, { engineConfig: { [cap]: 700000, [wake]: true } });
  const initial = await host.rpc({ method: 'get' });
  assert.equal(initial.inheritedPolicyConfig[cap], 700000);
  assert.equal(initial.inheritedPolicyConfig[wake], true);
  assert.deepEqual(initial.runtimeDetails.settings[cap], { source: 'engine', value: 700000 });
  for (const [key, code, invalid] of [
    [cap, 'INVALID_LARGE_WINDOW_SOFT_CAP_TOKENS', [-1, 1, 65535, 4000001, 65536.1, '', '1e5', false, [], {}, NaN, Infinity]],
    [wake, 'INVALID_IDLE_NON_HUMAN_WAKEUP_ENABLED', ['true', 'false', 0, 1, null, [], {}]],
  ]) {
    for (const value of invalid) {
      assert.equal(validateSummaryConfig({ [key]: value }).code, code);
      await assert.rejects(host.set({ [key]: value }), { code });
    }
    assert.equal(existsSync(file), false);
  }
  for (const value of [0, '0', 65536, 500000, ' 700000 ', 4000000]) {
    const result = await host.set({ [cap]: value });
    assert.equal(result.restartRequired, false);
    assert.deepEqual(result.runtimeDetails.settings[cap], { source: 'settings', value: Number(value) });
    assert.equal(host.engine.config[cap], Number(value));
    assert.equal(readSummaryConfig(file)[cap], Number(value));
  }
  for (const value of [true, false]) {
    const result = await host.set({ [wake]: value });
    assert.equal(result.restartRequired, false);
    assert.equal(host.engine.config[wake], value);
    assert.equal(readSummaryConfig(file)[cap], 4000000);
  }
  for (const params of [{ [cap]: null }, { clear: [cap] }]) {
    await host.set({ [cap]: 0 });
    const result = await host.set(params);
    assert.equal(result.config[cap], undefined);
    assert.equal(host.engine.config[cap], 700000);
    assert.equal(host.engine.config[wake], false);
  }
  await host.set({ clear: [wake] });
  assert.equal(host.engine.config[wake], true);
});

for (const [label, fields, trusted] of [
  ['unrouted', {}, false], ['routed', route, true], ['explicit null', { trusted: null }, true],
  ['trusted', { trusted: true }, true], ['untrusted', { ...route, trusted: false }, false],
]) {
  await test('#73 public lock preview and server guard agree for ' + label, async file => {
    const lock = Object.freeze({ window: 200000, safetyWindow: 200000, firstResolved: 200000, source: 'locked', ...fields });
    const host = createSettingsHost(file, { lock, maxTokens: 250000 });
    const { config, windowStatus, inheritedWindowConfig } = await host.rpc({ method: 'get' });
    assert.equal(windowStatus.trusted, trusted);
    assert.deepEqual(windowStatus.lockedEntry, {
      window: 200000, safetyWindow: 200000, source: 'locked', trusted: fields.trusted ?? null,
    });
    const preview = evaluateWindowBudgetClient(
      { windowProviderMap: 'p/*=320000' }, { windowProviderMap: true },
      windowStatus, inheritedWindowConfig, extractWindowBaseline(config),
    );
    assert.equal(preview.effectiveBudget, trusted ? -50000 : 70000);
    assert.equal(preview.shouldBlock, trusted);
    const write = host.set({ windowProviderMap: { 'p/*': 320000 } });
    if (trusted) await assert.rejects(write, { code: 'INVALID_WINDOW_MESSAGE_BUDGET' });
    else assert.equal((await write).config.windowProviderMap['p/*'], 320000);
    assert.equal(existsSync(file), !trusted);
  });
}

for (const language of ['zh', 'en']) {
  await test(language + ' / soft window modes, status, independent reset and idle opt-in', async file => {
    const host = createSettingsHost(file);
    await host.resolveSpec();
    const before = await host.rpc({ method: 'get' });
    assert.equal(before.inheritedPolicyConfig[cap], undefined);
    assert.equal(before.inheritedPolicyConfig[wake], undefined);
    assert.equal(before.windowStatus.largeWindowSoftCapApplied, true);
    const ui = await mountSettings(host, language);
    const mode = 'large-window-soft-cap-mode', custom = 'large-window-soft-cap-custom';
    const checkbox = 'idle-non-human-wakeup';
    const strings = dictionaries[language];
    const groups = nodes(ui.render()).filter(n => n.props['data-settings-group']);
    assert.deepEqual(groups.map(n => n.props['data-settings-group']),
      ['window-governance', 'preheat-idle', 'advanced-summary-policy', 'archive-storage', 'advanced-overrides']);
    assert.ok(groups.every(n => !n.props.open));
    assert.equal(ui.field(mode).props.value, 'default');
    assert.equal(ui.field(custom).props.disabled, true);
    assert.equal(ui.field(checkbox).props.checked, false);
    const hint = textOf(ui.field(checkbox + '-hint'));
    assert.ok(hint.includes('0-LLM'));
    assert.ok(hint.includes(language === 'zh' ? '绝不授予非真人消息任何授权效力' : 'never grant authorization'));
    assert.ok(hint.includes(strings.idleWakeupOff));
    const status = nodes(ui.render()).filter(n => n.props['data-soft-cap-status']);
    assert.equal(status.length, 2);
    for (const key of ['workingWindow', 'thresholdTokens']) assert.ok(textOf(status[0]).includes(before.windowStatus[key]));
    assert.ok(textOf(status[0]).includes('25%'));
    const untouched = await ui.save();
    for (const key of [cap, wake, ratio]) assert.equal(Object.hasOwn(untouched, key), false);
    ui.change(mode, 'custom');
    assert.equal(ui.field(custom).props.disabled, false);
    assert.deepEqual([ui.field(custom).props.min, ui.field(custom).props.max], [65536, 4000000]);
    for (const value of ['', 0, 65535, 4000001, '70000.5', '1e5']) {
      ui.change(custom, value);
      await ui.save();
      assert.equal(ui.writes.length, 1);
      assert.ok(textOf(ui.render()).includes(strings.softCapRange));
    }
    ui.change('idle-compaction', '5');
    ui.change(checkbox, true);
    ui.change(custom, '65536');
    const changed = await ui.save();
    assert.equal(changed[cap], 65536);
    assert.equal(changed[wake], true);
    assert.equal(host.engine.config[wake], true);
    assert.equal(ui.field(checkbox).props.checked, true);
    assert.ok(!textOf(ui.field(checkbox + '-hint')).includes(strings.idleWakeupOff));
    ui.change(custom, 4000000);
    assert.equal((await ui.save())[cap], 4000000);
    ui.change(mode, 'off');
    ui.change(checkbox, false);
    assert.equal((await ui.save())[cap], 0);
    assert.equal(ui.field(custom).props.disabled, true);
    assert.equal(host.engine.config[wake], false);
    assert.equal(nodes(ui.render()).some(n => n.props['data-soft-cap-status']), false);
    ui.change(mode, 'default');
    const reset = await ui.save();
    assert.deepEqual(reset.clear, [cap]);
    assert.equal(Object.hasOwn(reset, cap), false);
    assert.equal(host.engine.config[cap], 600000);
    assert.equal(ui.field(mode).props.value, 'default');
    ui.dispose();
  });

  await test(language + ' / balanced follows physical window defaults until the slider is edited', async file => {
    assert.equal(EXPERIENCE_PRESETS.length, 3);
    assert.equal(EXPERIENCE_PRESET_KEYS.length, 14);
    const host = createSettingsHost(file);
    await host.set({ [ratio]: 0.125, [cap]: 0 });
    await host.resolveSpec();
    const ui = await mountSettings(host, language);
    assert.ok(textOf(ui.render()).includes(dictionaries[language].reductionOverride));
    ui.change('minimum-reduction', 60);
    ui.preset('balanced');
    ui.change('large-window-soft-cap-mode', 'default');
    const automatic = await ui.save();
    assert.deepEqual(automatic.clear, [ratio, cap]);
    assert.equal(Object.hasOwn(automatic, ratio), false);
    assert.equal(readSummaryConfig(file)[ratio], undefined);
    const effective = safetyWindow => resolveEffectiveMinimumReductionRatio(host.engine.config, { safetyWindow });
    assert.deepEqual([effective(511999), effective(512000), effective(1000000)], [0.2, 0.25, 0.25]);
    assert.equal(ui.field('minimum-reduction').props.value, 25);
    const text = textOf(ui.render());
    for (const label of ['20%', '≥512K', '25%', dictionaries[language].reductionAutomatic]) assert.ok(text.includes(label));
    const repeat = await ui.save();
    assert.equal(Object.hasOwn(repeat, ratio), false);
    assert.equal(repeat.clear, undefined);
    ui.preset('balanced');
    ui.change('minimum-reduction', 20);
    const explicit = await ui.save();
    assert.equal(explicit[ratio], 0.2);
    assert.equal(explicit.clear, undefined);
    assert.equal(effective(1000000), 0.2);
    ui.preset('balanced');
    assert.deepEqual((await ui.save()).clear, [ratio]);
    assert.equal(effective(1000000), 0.25);
    ui.preset('cost-control');
    assert.equal((await ui.save())[ratio], 0.25);
    ui.dispose();
  });
}

function budgetOf({ workingWindow, thresholdTokens, largeWindowSoftCapApplied, effectiveMinimumReductionRatio }) {
  return [workingWindow, thresholdTokens, largeWindowSoftCapApplied, effectiveMinimumReductionRatio];
}

function assertBudgetView(ui, language, expected) {
  assert.deepEqual(budgetOf(ui.windowStatus), expected);
  const [working, threshold, applied, reduction] = expected;
  const message = dictionaries[language].softCapActive.replace('{window}', working)
    .replace('{threshold}', threshold).replace('{ratio}', Math.round(reduction * 100));
  const tree = ui.render();
  const group = nodes(tree).find(n => n.props['data-settings-group'] === 'window-governance');
  const hints = list => list.filter(n => n?.props?.['data-soft-cap-status']).map(textOf);
  assert.deepEqual(hints(tree.children), applied ? [message] : []);
  assert.deepEqual(hints(nodes(group)), applied ? [message] : []);
}

// Inspect the save response and a fresh GET before allowing the next route resolution.
async function assertHotBudget(host, ui, language, expected) {
  const snapshot = host.engine._lastSpec.get(host.session);
  const original = budgetOf(snapshot);
  const lock = host.engine.sessionState.read(host.session.id).window;
  const lookups = host.lookups;
  const saved = await ui.save();
  assert.ok(saved);
  assertBudgetView(ui, language, expected);
  if (saved.windowProviderMap || saved.clear?.includes('windowProviderMap')) {
    assert.equal(ui.field('minimum-reduction').props.value, expected[3] * 100);
  }
  ui.dispose();
  const reopened = await mountSettings(host, language);
  assertBudgetView(reopened, language, expected);
  reopened.dispose();
  assert.equal(host.engine._lastSpec.get(host.session), snapshot);
  assert.deepEqual(budgetOf(snapshot), original);
  assert.equal(host.engine.sessionState.read(host.session.id).window, lock);
  assert.equal(host.lookups, lookups);
  const next = await host.resolveSpec();
  assert.equal(host.lookups, lookups + 1);
  assert.deepEqual(budgetOf(next), expected);
  assert.equal(ui.windowStatus.safetyWindow, next.safetyWindow);
  assert.equal(reopened.windowStatus.safetyWindow, next.safetyWindow);
  const resolved = await mountSettings(host, language);
  assertBudgetView(resolved, language, budgetOf(next));
  resolved.dispose();
}

function assertPresetView(ui, language, active, percent, chip, override = false) {
  const all = nodes(ui.render());
  const section = all.find(n => n.props['data-settings-presets']);
  assert.equal(section.props['data-preset-active'], active);
  assert.ok(all.some(n => n.props['data-preset-badge'] === active));
  const selected = all.filter(n => n.props['aria-pressed'] === 'true' && n.props['data-preset-id']);
  assert.deepEqual(selected.map(n => n.props['data-preset-id']), active === 'custom' ? [] : [active]);
  assert.equal(ui.field('minimum-reduction').props.value, percent);
  const diffs = all.filter(n => n.props['data-preset-diff-key']);
  const labels = diffs.filter(n => n.props['data-preset-diff-key'] === ratio).map(textOf);
  const label = language === 'zh' ? '最小压缩幅度 ' + percent + '%' : 'Min reduction ' + percent + '%';
  const suffix = language === 'zh' ? '（显式覆盖）' : ' (override)';
  assert.deepEqual(labels, chip ? [label + (override ? suffix : '')] : []);
  assert.equal(diffs.length === 0, active === 'balanced');
  assert.equal(textOf(section).includes(dictionaries[language].presetDiffSameAsBalanced), active === 'balanced');
}

for (const language of ['zh', 'en']) {
  for (const [action, expected] of [
    ['off', [1000000, 800000, false, 0.25]],
    ['custom', [700000, 560000, true, 0.25]],
    ['balanced', [600000, 480000, true, 0.25]],
    ['threshold', [600000, 450000, true, 0.25]],
  ]) {
    await test(language + ' / hot budget before next resolveSpec / ' + action, async file => {
      const host = createSettingsHost(file);
      if (action === 'balanced') await host.set({ [ratio]: 0.2 });
      await host.resolveSpec();
      const ui = await mountSettings(host, language);
      assertBudgetView(ui, language, [600000, 480000, true, action === 'balanced' ? 0.2 : 0.25]);
      if (action === 'balanced') ui.preset('balanced');
      else if (action === 'threshold') ui.change('summary-threshold', 75);
      else ui.change('large-window-soft-cap-mode', action);
      if (action === 'custom') ui.change('large-window-soft-cap-custom', 700000);
      await assertHotBudget(host, ui, language, expected);
    });
  }

  for (const [size, preset, edit, active, percent, chip, override] of [
    [1000000, 'balanced', null, 'balanced', 25, false],
    [1000000, 'balanced', 20, 'custom', 20, true],
    [1000000, 'balanced', 25, 'custom', 25, true, true],
    [1000000, 'balanced', 42, 'custom', 42, true],
    [1000000, 'fast-long', null, 'fast-long', 20, true],
    [511999, 'balanced', null, 'balanced', 20, false],
    [511999, 'balanced', 20, 'balanced', 20, false],
    [511999, 'balanced', 35, 'custom', 35, true],
    [511999, 'fast-long', null, 'fast-long', 20, false],
  ]) {
    await test([language, size, preset, edit ?? 'untouched'].join(' / '), async file => {
      const host = createSettingsHost(file, { contextWindow: size });
      await host.resolveSpec();
      const ui = await mountSettings(host, language);
      ui.preset(preset);
      const large = size === 1000000;
      const fast = preset === 'fast-long';
      assertPresetView(ui, language, preset, large && !fast ? 25 : 20, large && fast);
      if (edit !== null) {
        ui.change('minimum-reduction', 41);
        ui.change('minimum-reduction', edit);
      }
      assertPresetView(ui, language, active, percent, chip, override);
      const params = await ui.save();
      if (fast || edit !== null) assert.equal(params[ratio], percent / 100);
      else assert.deepEqual(params.clear, [ratio]);
      assertPresetView(ui, language, active, percent, chip, override);
      ui.dispose();
      const reopened = await mountSettings(host, language);
      assertPresetView(reopened, language, active, percent, chip, override);
      reopened.dispose();
    });
  }
}

await test('hot route map suppresses the cap and removal restores it', async file => {
  const host = createSettingsHost(file);
  await host.resolveSpec();
  for (const [mapping, expected] of [
    ['p/m=450000', [450000, 360000, false, 0.2]],
    ['', [600000, 480000, true, 0.25]],
    ['p/*=900000', [900000, 720000, false, 0.25]],
    ['', [600000, 480000, true, 0.25]],
  ]) {
    const ui = await mountSettings(host, 'en');
    ui.change('window-provider-map', mapping);
    await assertHotBudget(host, ui, 'en', expected);
  }
});

await test('model policy still wins over hot global budget settings', async file => {
  const policy = { ...route, [cap]: 600000, thresholdRatio: 0.75, [ratio]: 0.25 };
  const host = createSettingsHost(file, { engineConfig: { modelPolicies: [policy] } });
  await host.resolveSpec();
  const ui = await mountSettings(host, 'en');
  ui.change('large-window-soft-cap-mode', 'off');
  ui.change('minimum-reduction', 42);
  ui.change('summary-threshold', 85);
  await assertHotBudget(host, ui, 'en', [600000, 450000, true, 0.25]);
  assert.equal(host.engine.config[cap], 0);
  assert.equal(host.engine.config[ratio], 0.42);
  assert.equal(host.engine.config.thresholdRatio, 0.85);
});

await test('invalid retention suppresses stale hints without blocking a corrective save', async file => {
  const host = createSettingsHost(file, { engineConfig: { retainTokens: 300000 } });
  await host.resolveSpec();
  const saved = await host.set({ windowProviderMap: { 'p/m': 250000 } });
  assert.equal(saved.windowStatus.workingWindow, undefined);
  assert.equal((await host.rpc({ method: 'get' })).windowStatus.thresholdTokens, undefined);
  await assert.rejects(host.resolveSpec(), { code: 'COMPACTION_RETAIN_EXCEEDS_THRESHOLD' });
  const restored = await host.set({ clear: ['windowProviderMap'] });
  assert.deepEqual(budgetOf(restored.windowStatus), budgetOf(await host.resolveSpec()));
});

await test('balanced comparison follows the inherited ratio', async file => {
  const host = createSettingsHost(file, { engineConfig: { [ratio]: 0.28 } });
  await host.resolveSpec();
  const ui = await mountSettings(host, 'zh');
  ui.preset('balanced');
  assertPresetView(ui, 'zh', 'balanced', 28, false);
  ui.change('minimum-reduction', 28);
  assertPresetView(ui, 'zh', 'custom', 28, true, true);
  ui.dispose();
});

console.log(JSON.stringify({ results }, null, 2));
