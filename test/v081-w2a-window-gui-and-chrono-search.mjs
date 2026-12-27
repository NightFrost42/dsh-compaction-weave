import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import vm from 'node:vm';

import {
  DEFAULT_CONFIG,
  isValidProviderMapKey,
  normalizeWindowFallbackSetting,
  normalizeWindowProviderMapSetting,
  resolveConfig,
} from '../lib/config.js';
import {
  MAX_WINDOW_FALLBACK,
  MAX_WINDOW_PROVIDER_MAP_ENTRIES,
  MAX_WINDOW_PROVIDER_MAP_KEY_CHARS,
  MAX_WINDOW_PROVIDER_MAP_TOKENS,
  MIN_WINDOW_FALLBACK,
  MIN_WINDOW_PROVIDER_MAP_TOKENS,
} from '../lib/settings-schema.js';
import {
  handleSummaryConfigRpc,
  mergeSummaryConfig,
  readSummaryConfig,
  validateSummaryConfig,
} from '../lib/summary-config.js';
import { apply } from '../lib/index.js';
import { apply as applyEngine } from '../lib/engine-entry.js';
import { CompactionArchive, HISTORY_TOOLS } from '../lib/history.js';
import { CompactBM25FIndex, prepareSpanForSearch } from '../lib/history-search.js';
import { evaluateWindowBudgetGuard, lockWindow } from '../lib/window.js';
import { __test as toolsTest } from '../lib/tools.js';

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

function collectText(node, out = []) {
  if (node == null || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out);
    return out;
  }
  if (node.children) collectText(node.children, out);
  return out;
}

const textOf = node => collectText(node).join(' ');

function find(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (predicate(node)) return node;
  return node.children ? find(node.children, predicate) : null;
}

async function mountSettings({ language = 'zh', file, rpcHandler = null, sessionId = '' }) {
  const clientSource = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  let mod = null;
  let Section = null;
  let dictionaries = null;
  const requests = [];
  const states = [];
  const effects = [];
  let stateIndex = 0;
  let effectIndex = 0;
  const pendingFetches = new Set();

  const React = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
    }),
    useState: init => {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof init === 'function' ? init() : init;
      return [
        states[index],
        value => {
          states[index] = typeof value === 'function' ? value(states[index]) : value;
        },
      ];
    },
    useEffect: (callback, deps) => {
      const index = effectIndex++;
      if (!effects[index] || (deps && deps.length > 0)) {
        effects[index] = { callback, pending: true };
      }
    },
  };

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: declaration => {
          mod = declaration.factory(name => {
            assert.equal(name, 'react');
            return React;
          });
        },
      },
    },
    console,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => {
      throw new Error('Settings must never use setInterval');
    },
    clearInterval: () => {},
    fetch: (url, options) => {
      assert.equal(url, '/plugins/dsh-compaction-weave/rpc');
      const payload = JSON.parse(options.body);
      requests.push(payload);
      const task = (async () => {
        try {
          let value;
          if (payload.method === 'models') {
            value = { providers: [{ provider: 'p', name: 'Provider P', models: [{ id: 'm' }] }] };
          } else if (rpcHandler) {
            value = await rpcHandler(payload);
          } else {
            value = await handleSummaryConfigRpc(payload, file);
          }
          return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
        } catch (error) {
          return { status: 200, text: async () => JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }) };
        }
      })();
      pendingFetches.add(task);
      void task.finally(() => pendingFetches.delete(task));
      return task;
    },
  };

  vm.runInNewContext(clientSource, sandbox);
  mod.apply({
    slots: {
      inject: (_name, cb) => cb(),
      register: (desc, component) => {
        if (desc.name === 'settings.section') Section = component;
        return () => {};
      },
    },
    effect: cb => cb(),
    locale: {
      register: (_ns, values) => {
        dictionaries = values;
        return () => {};
      },
      bind: () => key => {
        assert.equal(typeof dictionaries?.[language]?.[key], 'string', `Missing ${language}.${key}`);
        return dictionaries[language][key];
      },
    },
  });

  const render = () => {
    stateIndex = 0;
    effectIndex = 0;
    const tree = Section(sessionId ? { sessionId } : undefined);
    for (const slot of effects) {
      if (slot?.pending) {
        slot.pending = false;
        slot.callback();
      }
    }
    return tree;
  };
  const settle = async () => {
    for (let i = 0; i < 4; i += 1) {
      if (pendingFetches.size > 0) await Promise.all([...pendingFetches]);
      await new Promise(resolve => setImmediate(resolve));
      render();
    }
    return render();
  };

  render();
  await settle();
  const field = id => find(render(), node => node.props?.id === id);
  const buttonByText = label => find(render(), node => node.type === 'button' && node.children.includes(label));
  const clickIdOrKey = async key => {
    buttonByText(dictionaries[language][key]).props.onClick();
    return settle();
  };
  const change = (id, value) => {
    field(id).props.onChange({ target: { value: String(value) } });
    return render();
  };
  return { dictionaries, requests, render, field, buttonByText, click: clickIdOrKey, change, settle };
}

await test('window-key-validator-supports-multi-segment-wildcards-and-rejects-invalid-patterns', () => {
  for (const good of [
    'openai/gpt-5',
    'openrouter/*',
    'openrouter/us/*',
    'openrouter/us/anthropic/claude-3.5',
    'bedrock/us.anthropic/claude-sonnet/*',
  ]) {
    assert.equal(isValidProviderMapKey(good), true, `expected valid key: ${good}`);
  }
  for (const bad of [
    '',
    '   ',
    '*',
    '*/*',
    '/*',
    '*/gpt-5',
    'anthropic/claude-*',
    'bareprovider',
    ' openai/gpt-5',
    'openai/gpt-5 ',
  ]) {
    assert.equal(isValidProviderMapKey(bad), false, `expected invalid key: ${JSON.stringify(bad)}`);
  }

  assert.throws(() =>
    normalizeWindowProviderMapSetting({ [`p/${'a'.repeat(MAX_WINDOW_PROVIDER_MAP_KEY_CHARS)}`]: 128000 }),
  );

  // Hot normalizers enforce strict errors while resolveConfig keeps silent startup behavior
  assert.equal(normalizeWindowFallbackSetting(MIN_WINDOW_FALLBACK), MIN_WINDOW_FALLBACK);
  assert.equal(normalizeWindowFallbackSetting(MAX_WINDOW_FALLBACK), MAX_WINDOW_FALLBACK);
  assert.throws(() => normalizeWindowFallbackSetting(MIN_WINDOW_FALLBACK - 1));
  assert.throws(() => normalizeWindowFallbackSetting(MAX_WINDOW_FALLBACK + 1));
  assert.throws(() => normalizeWindowFallbackSetting('128000'));

  const validMap = normalizeWindowProviderMapSetting({
    'openrouter/us/*': MIN_WINDOW_PROVIDER_MAP_TOKENS,
    'deepseek/deepseek-reasoner': 131072,
  });
  assert.deepEqual(validMap, {
    'openrouter/us/*': MIN_WINDOW_PROVIDER_MAP_TOKENS,
    'deepseek/deepseek-reasoner': 131072,
  });

  assert.throws(() => normalizeWindowProviderMapSetting({ 'anthropic/claude-*': 200000 }));
  assert.throws(() => normalizeWindowProviderMapSetting({ 'openai/gpt-5': MIN_WINDOW_PROVIDER_MAP_TOKENS - 1 }));
  assert.throws(() => normalizeWindowProviderMapSetting({ 'openai/gpt-5': MAX_WINDOW_PROVIDER_MAP_TOKENS + 1 }));

  const tooMany = {};
  for (let i = 0; i <= MAX_WINDOW_PROVIDER_MAP_ENTRIES; i += 1) {
    tooMany[`p/m-${i}`] = 128000;
  }
  assert.throws(() => normalizeWindowProviderMapSetting(tooMany));

  const startup = resolveConfig({
    windowProviderMap: {
      'openrouter/us/*': 160000,
      'anthropic/claude-*': 200000,
      '*/*': 200000,
    },
  });
  assert.deepEqual(startup.config.windowProviderMap, { 'openrouter/us/*': 160000 });
});

await test('summary-config-roundtrip-shallow-merge-and-clear-without-materializing-200000', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2a-cfg-'));
  try {
    const file = join(root, 'summary-config.json');

    const hotRes = validateSummaryConfig({
      windowFallback: '160000',
      windowProviderMap: { 'openrouter/us/*': 180000, 'openai/gpt-5': 400000 },
    });
    assert.equal(hotRes.ok, true);
    const hot = hotRes.value;
    assert.equal(hot.windowFallback, 160000);
    assert.deepEqual(hot.windowProviderMap, { 'openrouter/us/*': 180000, 'openai/gpt-5': 400000 });

    // Invalid keys/values throw or return ok:false via validateSummaryConfig / RPC set
    assert.equal(validateSummaryConfig({ windowProviderMap: { 'anthropic/claude-*': 128000 } }).ok, false);
    assert.equal(validateSummaryConfig({ windowFallback: 1024 }).ok, false);
    await assert.rejects(() =>
      handleSummaryConfigRpc({ method: 'set', params: { windowProviderMap: { 'anthropic/claude-*': 128000 } } }, file),
    );

    // Save valid overrides + clear preserves independent keys on method: 'clear'
    await handleSummaryConfigRpc(
      {
        method: 'set',
        params: {
          provider: 'p',
          model: 'm',
          windowFallback: 150000,
          windowProviderMap: { 'openrouter/us/*': 180000, 'custom/m': 96000 },
        },
      },
      file,
    );
    await handleSummaryConfigRpc({ method: 'clear' }, file);
    const afterSummaryClear = readSummaryConfig(file);
    assert.equal(afterSummaryClear.provider, '');
    assert.equal(afterSummaryClear.windowFallback, 150000);
    assert.deepEqual(afterSummaryClear.windowProviderMap, { 'openrouter/us/*': 180000, 'custom/m': 96000 });

    // Mutating returned object from readSummaryConfig must not poison the internal cache (cloneSummaryConfigEntry)
    afterSummaryClear.windowProviderMap['custom/m'] = 999999;
    const secondRead = readSummaryConfig(file);
    assert.equal(secondRead.windowProviderMap['custom/m'], 96000);

    // Shallow merge combines inherited + saved overrides
    const merged = mergeSummaryConfig(
      { windowFallback: 200000, windowProviderMap: { 'legacy/a': 64000, 'custom/m': 80000 } },
      secondRead,
    );
    assert.equal(merged.windowFallback, 150000);
    assert.deepEqual(merged.windowProviderMap, {
      'legacy/a': 64000,
      'custom/m': 96000,
      'openrouter/us/*': 180000,
    });

    // Clearing window overrides removes keys without materializing default 200000
    await handleSummaryConfigRpc(
      {
        method: 'set',
        params: { clear: ['windowProviderMap', 'windowFallback'] },
      },
      file,
    );
    const rawSaved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(Object.hasOwn(rawSaved, 'windowFallback'), false);
    assert.equal(Object.hasOwn(rawSaved, 'windowProviderMap'), false);
    assert.equal(readSummaryConfig(file), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('index-rpc-returns-sanitized-locked-windowStatus-inheritedConfig-and-zero-prose', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2a-rpc-'));
  const secretProse = 'CONFIDENTIAL_PROMPT_PROSE_MUST_NEVER_LEAK_TO_RPC';
  const secretHostPath = join(root, 'secret-cwd-repo');
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(root, 'dsh');
  let engine = null;
  let routeHandler = null;
  try {
    const engineRaw = {
      archiveDir: join(root, 'archive'),
      windowFallback: 196000,
      windowClampMin: 65536,
      windowProviderMap: { 'inherited/model': 128000 },
    };

    const sessionId = `w2a-locked-${randomUUID()}`;
    const events = [{ seq: 0, time: Date.now(), type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: secretProse }] } }];
    const session = {
      id: sessionId,
      cwd: secretHostPath,
      surface: { nodes: [0], replaceGeneration: 0, contentGeneration: 0 },
      get seq() { return events.length; },
      eventAt: i => events[i],
      snapshotEvents: () => [...events],
      requestHeader: () => ({ config: { provider: 'openrouter', model: 'us/custom-model' }, tools: [] }),
    };

    let runtime = null;
    let engineDispose = null;
    const sessions = new Map([[sessionId, session]]);
    const ctx = {
      on: () => () => {},
      provide: (_name, svc) => {
        if (svc && typeof svc.registerEngine === 'function') runtime = svc;
        if (svc && typeof svc.compactNow === 'function') engine = svc;
      },
      inject: (deps, cb) => {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          cb({
            webServer: {
              register: spec => {
                routeHandler = spec.handler;
                return () => {};
              },
            },
            effect: fn => fn(),
            on: () => () => {},
          });
        } else if (Array.isArray(deps) && deps.includes('sessions')) {
          cb({ sessions });
        } else if (Array.isArray(deps) && deps.includes('compactionWeaveRuntime')) {
          return cb({ compactionWeaveRuntime: runtime });
        }
      },
      logger: { info: () => {}, warn: () => {} },
      sessions: Object.assign(sessions, { flush: async () => {} }),
      tokenMeter: { measure: () => ({ nodes: [{ seq: 0, tokens: 120 }], totalTokens: 120 }) },
      llm: { async resolveModelInfo() { return {}; } },
    };

    apply(ctx, { engine: engineRaw });
    assert.ok(runtime && typeof runtime.registerEngine === 'function', 'apply must expose runtime service');

    engineDispose = applyEngine(ctx, engineRaw);
    assert.ok(engine && typeof engine.refreshLiveConfig === 'function', 'applyEngine must provide engine');

    // Associate session via _lastSpec only (verifying WeakMap lookup works without iteration)
    engine._lastSpec.set(session, { contextWindow: 196000 });
    engine._lastWindowLookupFailure = engine._lastWindowLookupFailure ?? new WeakMap();
    engine._lastWindowLookupFailure.set(session, {
      reason: 'missing-window',
      usedFallback: true,
      provider: 'openrouter',
      model: 'us/custom-model',
    });
    engine.sessionState.update(sessionId, cur => ({
      ...cur,
      window: {
        provider: 'openrouter',
        model: 'us/custom-model',
        window: 131072,
        safetyWindow: 131072,
        source: 'locked',
        trusted: true,
        lockedAt: Date.now(),
        routes: {
          'openrouter::us/custom-model': {
            provider: 'openrouter',
            model: 'us/custom-model',
            window: 131072,
            safetyWindow: 131072,
            source: 'locked',
            trusted: true,
            lockedAt: Date.now(),
          },
        },
      },
    }));

    assert.equal(runtime.getEngineForSession(session), engine);
    assert.ok(typeof routeHandler === 'function');

    const callRpc = async payload => {
      const bodyStr = JSON.stringify(payload);
      let statusCode = 0;
      let rawOut = '';
      const req = Object.assign(Readable.from([Buffer.from(bodyStr, 'utf8')]), {
        method: 'POST',
        headers: {
          host: '127.0.0.1',
          'content-type': 'application/json',
          origin: 'http://127.0.0.1',
        },
      });
      const res = {
        statusCode: 0,
        headersSent: false,
        setHeader() {},
        end(chunk) {
          statusCode = this.statusCode;
          rawOut = String(chunk ?? '');
        },
      };
      await routeHandler(req, res, { principal: { kind: 'owner' } });
      assert.equal(statusCode, 200);
      return JSON.parse(rawOut);
    };

    const getRes = await callRpc({ method: 'get', params: { sessionId } });
    assert.equal(getRes.ok, true);
    const val = getRes.value;
    assert.equal(val.windowStatus.source, 'locked');
    assert.equal(val.windowStatus.window, 131072);
    assert.equal(val.windowStatus.windowClampMin, 65536);
    assert.equal(val.windowStatus.provider, 'openrouter');
    assert.equal(val.windowStatus.model, 'us/custom-model');
    assert.equal(val.windowStatus.lookupFailure?.reason, 'missing-window');
    assert.equal(val.windowStatus.lookupFailure?.usedFallback, true);
    assert.equal(val.inheritedWindowConfig.windowFallback, 196000);
    assert.deepEqual(val.inheritedWindowConfig.windowProviderMap, { 'inherited/model': 128000 });

    const serialized = JSON.stringify(val);
    assert.equal(serialized.includes(secretProse), false, 'RPC response must never include conversation prose');
    assert.equal(serialized.includes(secretHostPath), false, 'RPC response must never include host filesystem paths');
    assert.equal(serialized.includes('summary-config.json'), false);

    // Saving invalid overrides fails cleanly without mutating live config
    const badSet = await callRpc({
      method: 'set',
      params: { windowProviderMap: { 'anthropic/claude-*': 200000 } },
    });
    assert.equal(badSet.ok, false);

    // Valid set refreshes live engine config immediately
    const goodSet = await callRpc({
      method: 'set',
      params: {
        sessionId,
        windowFallback: 140000,
        windowProviderMap: { 'openrouter/us/*': 160000 },
      },
    });
    assert.equal(goodSet.ok, true);
    assert.equal(engine.config.windowFallback, 140000);
    assert.deepEqual(engine.config.windowProviderMap, { 'inherited/model': 128000, 'openrouter/us/*': 160000 });

    // Clear removes overrides without materializing 200000
    const clearSet = await callRpc({
      method: 'set',
      params: { sessionId, clear: ['windowProviderMap', 'windowFallback'] },
    });
    assert.equal(clearSet.ok, true);
    assert.equal(engine.config.windowFallback, 196000);
    assert.deepEqual(engine.config.windowProviderMap, { 'inherited/model': 128000 });
  } finally {
    if (typeof engineDispose === 'function') engineDispose();
    else engine?.dispose();
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    await rm(root, { recursive: true, force: true });
  }
});

await test('client-js-zero-top-level-esm-and-window-governance-ui-zh-en', async () => {
  const clientSource = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(clientSource, /^\s*(import|export)\s/m, 'lib/client.js must have 0 top-level ESM imports/exports');

  for (const language of ['zh', 'en']) {
    const root = await mkdtemp(join(testBaseRoot, `weave-w2a-ui-${language}-`));
    try {
      const file = join(root, 'summary-config.json');
      await writeFile(file, JSON.stringify({ windowFallback: 150000, windowProviderMap: { 'openrouter/us/*': 180000 } }), 'utf8');

      const rpc = async payload => {
        const res = await handleSummaryConfigRpc(payload, file);
        if (payload.method === 'get' || payload.method === 'set' || payload.method === 'clear') {
          return {
            ...res,
            inheritedWindowConfig: {
              windowFallback: 200000,
              windowClampMin: 65536,
              windowProviderMap: { 'inherited/p': 128000 },
            },
            windowStatus: {
              source: 'fallback',
              window: 150000,
              safetyWindow: 150000,
              trusted: false,
              provider: 'openrouter',
              model: 'us/unknown',
              windowClampMin: 65536,
              effectiveWindowFallback: 150000,
              clamped: false,
            },
          };
        }
        return res;
      };

      const h = await mountSettings({ language, file, rpcHandler: rpc });
      assert.deepEqual(Object.keys(h.dictionaries.zh).sort(), Object.keys(h.dictionaries.en).sort());

      const fallbackInput = h.field('weave-window-fallback');
      const mapInput = h.field('weave-window-provider-map');
      const clearWindowBtn = h.field('weave-window-clear-overrides');
      assert.ok(fallbackInput, 'missing #weave-window-fallback');
      assert.ok(mapInput, 'missing #weave-window-provider-map');
      assert.ok(clearWindowBtn, 'missing #weave-window-clear-overrides');
      assert.equal(fallbackInput.props.value, '150000');
      assert.match(mapInput.props.value, /openrouter\/us\/\*=180000/);

      const pageText = textOf(h.render());
      assert.match(pageText, /inherited\/p/);
      assert.match(pageText, /200000/);
      assert.match(pageText, /openrouter\/us\/unknown/);

      // Clicking clear overrides calls { method: 'set', params: { clear: ['windowProviderMap', 'windowFallback'] } } (NEVER method: 'clear')
      clearWindowBtn.props.onClick();
      await h.settle();
      const lastReq = h.requests.at(-1);
      assert.equal(lastReq.method, 'set');
      assert.deepEqual(lastReq.params.clear, ['windowProviderMap', 'windowFallback']);
      const savedAfterClear = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(Object.hasOwn(savedAfterClear, 'windowFallback'), false);
      assert.equal(Object.hasOwn(savedAfterClear, 'windowProviderMap'), false);

      // Client validation rejects unsupported wildcard pattern without calling RPC set
      const reqCountBeforeInvalid = h.requests.length;
      h.change('weave-window-provider-map', 'anthropic/claude-*=200000');
      await h.click('save');
      assert.equal(h.requests.length, reqCountBeforeInvalid);

      // Valid line-based map & fallback save cleanly
      h.change('weave-window-fallback', '160000');
      h.change('weave-window-provider-map', 'openrouter/us/*=190000');
      await h.click('save');
      const saveReq = h.requests.at(-1);
      assert.equal(saveReq.method, 'set');
      assert.equal(saveReq.params.windowFallback, 160000);
      assert.deepEqual(saveReq.params.windowProviderMap, { 'openrouter/us/*': 190000 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

await test('history-search-schema-normalization-and-chronological-index-semantics', () => {
  const hsTool = HISTORY_TOOLS.find(t => t.name === 'history_search');
  assert.ok(hsTool, 'HISTORY_TOOLS must contain history_search');
  assert.equal(hsTool.parameters.additionalProperties, false);
  assert.deepEqual(hsTool.parameters.properties.order.enum, ['relevance', 'chronological']);

  assert.deepEqual(toolsTest.normalizeSearchOrderArg(undefined), { ok: true, order: 'relevance', error: null });
  assert.deepEqual(toolsTest.normalizeSearchOrderArg(''), { ok: true, order: 'relevance', error: null });
  assert.deepEqual(toolsTest.normalizeSearchOrderArg('   '), { ok: true, order: 'relevance', error: null });
  assert.deepEqual(toolsTest.normalizeSearchOrderArg('relevance'), { ok: true, order: 'relevance', error: null });
  assert.deepEqual(toolsTest.normalizeSearchOrderArg('chronological'), { ok: true, order: 'chronological', error: null });
  assert.equal(toolsTest.normalizeSearchOrderArg('newest_first').ok, false);

  const sigRel = toolsTest.normalizeRecallCallSignature('history_search', { queries: ['alpha'] });
  const sigRelEmpty = toolsTest.normalizeRecallCallSignature('history_search', { queries: ['alpha'], order: '' });
  const sigChrono = toolsTest.normalizeRecallCallSignature('history_search', { queries: ['alpha'], order: 'chronological' });
  assert.equal(sigRel, sigRelEmpty);
  assert.notEqual(sigRel, sigChrono);

  // Build spans exercising:
  // - seq 1 & 2 sharing compactionId/unit + user-superseded earlier token alongside newer update (tests bypassing 2-hop / latestUpdate)
  // - seq 4 matching BOTH query tokens heavily (highest BM25 relevance)
  // - seq 1 matching lightly (earliest seq)
  // - seq 3 duplicate/chunked entries mapping to same docId when single long entry splits
  const longText = `alpha gateway token policy. ${'padding word '.repeat(260)} alpha tail verification.`;
  const spanA = prepareSpanForSearch({
    compactionId: 'cmp-a',
    entries: [
      { seq: 1, role: 'user', kind: 'user', timestamp: '2026-01-01T00:01:00Z', text: 'alpha initial port 8080 setup note' },
      { seq: 2, role: 'assistant', kind: 'assistant', timestamp: '2026-01-01T00:02:00Z', text: 'gateway config details unrelated to token' },
      { seq: 3, role: 'assistant', kind: 'assistant', timestamp: '2026-01-01T00:03:00Z', text: longText },
      { seq: 4, role: 'user', kind: 'user', timestamp: '2026-01-01T00:04:00Z', text: 'alpha alpha alpha alpha latest port 9090 update' },
    ],
  });

  const index = new CompactBM25FIndex([spanA]);

  // Default relevance puts highest-BM25 / newer seq=4 first and reports exact distinct doc totalMatches
  const rel = index.search('alpha', { limit: 1 });
  assert.equal(rel.hits.length, 1);
  assert.equal(rel.hits[0].seq, 4);
  assert.equal(rel.totalMatches, 3, 'distinct matching docs: seq 1, 3, 4');

  // Chronological deduplicates by docId first, bypasses latestUpdate / submodular / 2-hop, and sorts seq ascending
  const chrono = index.search('alpha', { limit: 2, order: 'chronological' });
  assert.equal(chrono.hits.length, 2);
  assert.deepEqual(chrono.hits.map(h => h.seq), [1, 3]);
  assert.equal(chrono.totalMatches, 3);

  const chronoAll = index.search('alpha', { limit: 10, order: 'chronological' });
  assert.deepEqual(chronoAll.hits.map(h => h.seq), [1, 3, 4]);
  assert.equal(chronoAll.totalMatches, 3);
});

await test('compaction-archive-streaming-chronological-preserves-earliest-minSeq-and-tiebreaks-maxSeq', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2a-stream-'));
  try {
    const archive = new CompactionArchive(root);
    archive.maxSearchCacheSessionBytes = 1; // force streaming comparator path
    const sessionId = 'stream-chrono-sess';

    // Span 1: seq 1..10 (earliest minSeq, lower relevance: only 1 match)
    await archive.writeSpan({
      sessionId,
      compactionId: 'cmp-01',
      entries: [
        { seq: 2, role: 'user', kind: 'user', text: 'chronomarker early root decision' },
        { seq: 9, role: 'assistant', kind: 'assistant', text: 'filler work entry '.repeat(20) },
      ],
    });
    // Span 2: seq 1..20 (equal minSeq to cmp-01 via entry seq 2, higher maxSeq)
    await archive.writeSpan({
      sessionId,
      compactionId: 'cmp-02',
      entries: [
        { seq: 2, role: 'user', kind: 'user', text: 'chronomarker second sibling decision' },
        { seq: 20, role: 'assistant', kind: 'assistant', text: 'chronomarker chronomarker extra mention' },
      ],
    });
    // Span 3: seq 30..40 (much higher BM25 frequency, latest seq)
    await archive.writeSpan({
      sessionId,
      compactionId: 'cmp-03',
      entries: [
        { seq: 31, role: 'user', kind: 'user', text: 'chronomarker '.repeat(12) + 'final summary' },
        { seq: 35, role: 'assistant', kind: 'assistant', text: 'chronomarker '.repeat(8) + 'confirmation' },
      ],
    });

    const relRes = await archive.search(sessionId, 'chronomarker', { limit: 2, order: 'relevance' });
    assert.ok(relRes.hits.some(h => h.seq >= 30), 'relevance search prefers high-TF latest span');
    assert.equal(relRes.totalMatches, 5);

    const chronoRes = await archive.search(sessionId, 'chronomarker', { limit: 2, order: 'chronological' });
    assert.deepEqual(chronoRes.hits.map(h => h.seq), [2, 2]);
    assert.deepEqual(chronoRes.hits.map(h => h.compactionId), ['cmp-01', 'cmp-02']);
    assert.equal(chronoRes.totalMatches, 5, 'streaming totalMatches must count all scanned matching docs across spans');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('tools-batch-chronological-sorts-before-36k-truncation-and-reports-per-query-totalMatches', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2a-tools-'));
  try {
    const archive = new CompactionArchive(root);
    const sessionId = 'tools-chrono-sess';
    const hugeMiddle = 'ZETA_LATE_BLURB '.repeat(1500); // > 20 KB single excerpt when matched
    const hugeSecond = 'ALPHA_MEDIUM_BLURB '.repeat(1500);

    await archive.writeSpan({
      sessionId,
      compactionId: 'cmp-t1',
      entries: [
        { seq: 5, role: 'user', kind: 'user', text: 'early_anchor root requirement value=42' },
        { seq: 15, role: 'assistant', kind: 'assistant', text: hugeSecond },
        { seq: 25, role: 'assistant', kind: 'assistant', text: hugeMiddle },
      ],
    });
    // Also add an unreadable span file so caveat preservation is verified end-to-end
    const corruptPath = await archive.writeSpan({
      sessionId,
      compactionId: 'cmp-t2-corrupt',
      entries: [{ seq: 40, role: 'user', kind: 'user', text: 'early_anchor corrupt placeholder' }],
    });
    assert.ok(corruptPath, 'expected writeSpan to return span file path');
    await writeFile(corruptPath, '{not-valid-json\n', 'utf8');

    const tracker = toolsTest.createTurnRecallTracker();
    const res = await toolsTest.runTool(
      'history_search',
      archive,
      { queries: ['ZETA_LATE_BLURB', 'ALPHA_MEDIUM_BLURB', 'early_anchor'], order: 'chronological', limit: 3 },
      { session: { id: sessionId } },
      tracker,
    );
    assert.equal(typeof res, 'string');
    assert.ok(res.includes('Batch search (3 queries, chronological):'), `expected batch chronological header, got:\n${res.slice(0, 300)}`);
    assert.ok(res.includes('"early_anchor"=1/1'), `per-query shown/totalMatches must be reported, got:\n${res.slice(0, 300)}`);
    assert.ok(res.includes('seq=5'), 'earliest seq 5 hit must survive because sort runs BEFORE 36K truncation');
    assert.ok(res.includes('early_anchor root requirement value=42'));
    assert.ok(/incomplete|corrupt|unreadable|damaged/i.test(res), 'unreadable/corrupt span caveat must be preserved');

    // Invalid order returns clear validation string
    const badRes = await toolsTest.runTool(
      'history_search',
      archive,
      { query: 'early_anchor', order: 'invalid_order' },
      { session: { id: sessionId } },
      toolsTest.createTurnRecallTracker(),
    );
    assert.equal(typeof badRes, 'string');
    assert.match(badRes, /order/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('v0822-window-budget-guard-blocks-negative-allows-1m-map-and-warns-narrow-ui-rpc', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-v0822-wguard-'));
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = join(root, 'dsh');
  let engine = null;
  let routeHandler = null;
  let engineDispose = null;
  try {
    const engineRaw = { archiveDir: join(root, 'archive') };
    const sessionId = `wguard-${randomUUID()}`;
    const events = [{ seq: 0, time: Date.now(), type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Hello' }] } }];
    let headerConfig = { provider: 'p', model: 'm-1m', maxTokens: 256000 };
    const session = {
      id: sessionId,
      surface: { nodes: [0], replaceGeneration: 0, contentGeneration: 0 },
      get seq() { return events.length; },
      eventAt: i => events[i],
      snapshotEvents: () => [...events],
      requestHeader: () => ({ config: headerConfig, tools: [] }),
    };
    let runtime = null;
    const sessions = new Map([[sessionId, session]]);
    let resolveModelCalls = 0;
    const ctx = {
      on: () => () => {},
      provide: (_n, svc) => {
        if (svc && typeof svc.registerEngine === 'function') runtime = svc;
        if (svc && typeof svc.compactNow === 'function') engine = svc;
      },
      inject: (deps, cb) => {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          cb({
            webServer: { register: spec => { routeHandler = spec.handler; return () => {}; } },
            effect: fn => fn(),
            on: () => () => {},
          });
        } else if (Array.isArray(deps) && deps.includes('sessions')) {
          cb({ sessions });
        } else if (Array.isArray(deps) && deps.includes('compactionWeaveRuntime')) {
          return cb({ compactionWeaveRuntime: runtime });
        }
      },
      logger: { info: () => {}, warn: () => {} },
      sessions: Object.assign(sessions, { flush: async () => {} }),
      tokenMeter: { measure: () => ({ nodes: [{ seq: 0, tokens: 100 }], totalTokens: 100 }) },
      llm: {
        async resolveModelInfo() {
          resolveModelCalls += 1;
          return { contextWindow: 1048576, defaultMaxTokens: 256000 };
        },
      },
    };
    apply(ctx, { engine: engineRaw });
    engineDispose = applyEngine(ctx, engineRaw);

    // Populate _lastSpec once, then reset resolveModelCalls to confirm collectWindowStatus never calls network resolveModelInfo
    await engine._resolveSpec(
      { session, options: { provider: 'p', model: 'm-1m' } },
      { nodes: [{ seq: 0, tokens: 100 }], totalTokens: 100 },
      new AbortController().signal,
    );
    resolveModelCalls = 0;

    const callRpc = async payload => {
      let rawOut = '';
      await routeHandler(
        Object.assign(Readable.from([Buffer.from(JSON.stringify(payload), 'utf8')]), {
          method: 'POST',
          headers: { host: '127.0.0.1', origin: 'http://127.0.0.1', 'content-type': 'application/json' },
        }),
        { statusCode: 0, setHeader() {}, end(c) { rawOut = String(c ?? ''); } },
        { principal: { kind: 'owner' } },
      );
      return JSON.parse(rawOut);
    };

    const getRes = await callRpc({ method: 'get', params: { sessionId } });
    assert.equal(getRes.ok, true);
    assert.equal(resolveModelCalls, 0, 'collectWindowStatus must stay local without calling resolveModelInfo');
    assert.equal(getRes.value.windowStatus.liveAdapterWindow, 1048576);
    assert.equal(getRes.value.windowStatus.adapterWindow, 1048576);
    assert.equal(getRes.value.windowStatus.reservedCompletionTokens, 256000);

    // 1) A 200000 cap on 1048576 scales the 256000 reserve to 48828.
    const allowMapRes = await callRpc({
      method: 'set',
      params: { sessionId, windowProviderMap: { 'p/m-1m': 200000 } },
    });
    assert.equal(allowMapRes.ok, true, '1M model with p/m-1m=200000 must be allowed via reserve scaling');
    assert.equal(allowMapRes.value.windowStatus.thresholdTokens, 118172);

    // 2) Active 1M adapter route is NOT blocked by windowFallback=196608 (runtime stays at 1048576 -> 792576 > 0),
    //    while switching to an unknown fallback route drops stale 1M/256K spec AND blocks windowFallback=196608 when rawReserved=256000!
    await callRpc({ method: 'set', params: { sessionId, clear: ['windowProviderMap', 'windowFallback'] } });
    const allowFallbackOnAdapterRes = await callRpc({
      method: 'set',
      params: { sessionId, windowFallback: 196608 },
    });
    assert.equal(allowFallbackOnAdapterRes.ok, true, 'adapter-backed 1M route must not diverge from runtime on fallback edit');

    // Switch header to q/m-small (no maxTokens) -> stale p/m-1m spec MUST NOT leak 1048576 or 256000
    headerConfig = { provider: 'q', model: 'm-small' };
    const switchedGet = await callRpc({ method: 'get', params: { sessionId } });
    assert.equal(switchedGet.value.windowStatus.provider, 'q');
    assert.equal(switchedGet.value.windowStatus.model, 'm-small');
    assert.equal(switchedGet.value.windowStatus.liveAdapterWindow, null, 'stale adapterWindow must not leak across route switch');
    assert.equal(switchedGet.value.windowStatus.adapterWindow, null);
    assert.equal(switchedGet.value.windowStatus.reservedCompletionTokens, null, 'stale reservedCompletionTokens must not leak across route switch');

    // Switch to unknown/fallback route with explicit maxTokens=256000 -> windowFallback=196608 MUST be hard-rejected (-59392 <= 0)
    await callRpc({ method: 'set', params: { sessionId, clear: ['windowProviderMap', 'windowFallback'] } });
    headerConfig = { provider: 'unknown', model: 'm-unknown', maxTokens: 256000 };
    const blockFallbackRes = await callRpc({
      method: 'set',
      params: { sessionId, windowFallback: 196608 },
    });
    assert.equal(blockFallbackRes.ok, false, 'fallback route with windowFallback=196608 and rawReserved=256000 must be hard-rejected');
    assert.equal(blockFallbackRes.error?.code, 'INVALID_WINDOW_MESSAGE_BUDGET');

    // 2b) Locked wildcard cap p/*=200000 raised to p/*=300000 stays locked at safetyWindow=200000 without reserve scaling (-56000 <= 0) -> hard-rejected!
    //     Unchanged window fields (e.g., saving summaryRetryCount) and unrelated route q/m=100000 MUST STILL save cleanly!
    headerConfig = { provider: 'p', model: 'm-1m', maxTokens: 256000 };
    await callRpc({ method: 'set', params: { sessionId, clear: ['windowProviderMap', 'windowFallback'] } });
    engine.sessionState.update(sessionId, (state) => ({
      ...state,
      window: {
        window: 200000,
        firstResolved: 200000,
        safetyWindow: 200000,
        source: 'locked',
        trusted: true,
        provider: 'p',
        model: 'm-1m',
        adapterCeiling: 1048576,
        byRoute: {
          'p/m-1m': {
            window: 200000,
            firstResolved: 200000,
            safetyWindow: 200000,
            source: 'locked',
            trusted: true,
            provider: 'p',
            model: 'm-1m',
            adapterCeiling: 1048576,
          },
        },
      },
    }));
    // Save valid p/*=200000 seed directly so prevSaved has p/*=200000 (then try raising to 300000 vs unrelated save)
    const lockOkRes = await callRpc({
      method: 'set',
      params: { sessionId, windowProviderMap: { 'p/*': 200000 } },
    });
    assert.equal(lockOkRes.ok, true);
    const raiseWildcardFail = await callRpc({
      method: 'set',
      params: { sessionId, windowProviderMap: { 'p/*': 300000 } },
    });
    assert.equal(raiseWildcardFail.ok, false, 'raising locked p/*=200000 wildcard to 300000 must fail (-56000 <= 0)');
    assert.equal(raiseWildcardFail.error?.code, 'INVALID_WINDOW_MESSAGE_BUDGET');

    const unrelatedRouteRes = await callRpc({
      method: 'set',
      params: { sessionId, summaryRetryCount: 2, windowProviderMap: { 'p/*': 200000, 'q/m-other': 100000 } },
    });
    assert.equal(unrelatedRouteRes.ok, true, 'adding unrelated q/m-other=100000 or saving retryCount must not be blocked');

    // 2c) Removing the 200000 wildcard on a locked route restores the raw reserve and leaves -56000.
    //     MUST be hard-rejected across clear:['windowProviderMap'], {}, and null!
    for (const clearParams of [
      { sessionId, clear: ['windowProviderMap'] },
      { sessionId, windowProviderMap: {} },
      { sessionId, windowProviderMap: null },
    ]) {
      const clearFail = await callRpc({ method: 'set', params: clearParams });
      assert.equal(clearFail.ok, false, `clearing/emptying p/*=200000 must fail (${JSON.stringify(clearParams)})`);
      assert.equal(clearFail.error?.code, 'INVALID_WINDOW_MESSAGE_BUDGET');
    }

    // 2d) Real lockWindow fallback lock (200k) + changing windowFallback (400k / 40k):
    //     evaluateWindowBudgetGuard must stay 100% identical to the next real engine._resolveSpec()!
    {
      const fbSessionId = `fb-lock-${randomUUID()}`;
      const fbSession = {
        id: fbSessionId,
        surface: { nodes: [0], replaceGeneration: 0, contentGeneration: 0 },
        get seq() { return events.length; },
        eventAt: i => events[i],
        snapshotEvents: () => [...events],
        requestHeader: () => ({ config: { provider: 'unk', model: 'm-fb', maxTokens: 48000 }, tools: [] }),
      };
      sessions.set(fbSessionId, fbSession);
      const realFbLock = lockWindow({
        session: fbSession,
        provider: 'unk',
        model: 'm-fb',
        adapterWindow: undefined,
        providerMap: {},
        fallback: 200000,
        clampMin: 65536,
      });
      engine.sessionState.update(fbSessionId, st => ({ ...st, window: realFbLock }));
      const fbWs = (await callRpc({ method: 'get', params: { sessionId: fbSessionId } })).value.windowStatus;
      assert.equal(fbWs.lockedEntry?.safetyWindow, 200000);
      const origResolve = ctx.llm.resolveModelInfo;
      ctx.llm.resolveModelInfo = async (p, m, ...rest) => (p === 'unk' ? undefined : origResolve(p, m, ...rest));
      try {
        for (const candFallback of [400000, 40000]) {
          engine.config = { ...engine.config, windowFallback: candFallback, windowProviderMap: {} };
          const guardPred = evaluateWindowBudgetGuard({
            provider: fbWs.provider,
            model: fbWs.model,
            liveAdapterWindow: fbWs.liveAdapterWindow,
            rawReserved: fbWs.reservedCompletionTokens,
            effectiveFallback: candFallback,
            clampMin: 65536,
            effectiveMap: {},
            lockedEntry: fbWs.lockedEntry,
          });
          const realSpec = await engine._resolveSpec(
            { session: fbSession, options: { provider: 'unk', model: 'm-fb' } },
            { nodes: [{ seq: 0, tokens: 100 }], totalTokens: 100 },
            new AbortController().signal,
          );
          assert.equal(guardPred.window, realSpec.safetyWindow, `fallback=${candFallback} prediction must match real resolveSpec`);
          assert.equal(guardPred.effectiveBudget, realSpec.messageBudgetTokens);
        }
      } finally {
        ctx.llm.resolveModelInfo = origResolve;
        sessions.delete(fbSessionId);
        engine.config = { ...engine.config, windowFallback: 200000 };
      }
    }

    // 2e) Same-route first lookup succeeds (adapterWindow=1048576), second lookup fails and resolveSpec throws:
    //     stale liveAdapterWindow MUST be invalidated so collectWindowStatus sees liveAdapterWindow=null and no scaling!
    {
      const failSessionId = `fail-after-ok-${randomUUID()}`;
      const failSession = {
        id: failSessionId,
        surface: { nodes: [0], replaceGeneration: 0, contentGeneration: 0 },
        get seq() { return events.length; },
        eventAt: i => events[i],
        snapshotEvents: () => [...events],
        requestHeader: () => ({ config: { provider: 'p', model: 'm-1m', maxTokens: 256000 }, tools: [] }),
      };
      sessions.set(failSessionId, failSession);
      let failLookup = false;
      const origResolve = ctx.llm.resolveModelInfo;
      ctx.llm.resolveModelInfo = async (...a) => (failLookup ? undefined : origResolve(...a));
      try {
        // Turn 1 succeeds with 1048576
        await engine._resolveSpec(
          { session: failSession, options: { provider: 'p', model: 'm-1m' } },
          { nodes: [{ seq: 0, tokens: 100 }], totalTokens: 100 },
          new AbortController().signal,
        );
        const okWs = (await callRpc({ method: 'get', params: { sessionId: failSessionId } })).value.windowStatus;
        assert.equal(okWs.liveAdapterWindow, 1048576);

        // Turn 2: configure p/*=200000 on locked 200000 (so losing liveAdapterWindow -> 200000 - 256000 <= 0 throws!)
        engine.sessionState.update(failSessionId, st => ({
          ...st,
          window: {
            window: 200000,
            firstResolved: 200000,
            safetyWindow: 200000,
            source: 'locked',
            trusted: true,
            provider: 'p',
            model: 'm-1m',
            adapterCeiling: 1048576,
          },
        }));
        engine.config = { ...engine.config, windowProviderMap: { 'p/*': 200000 } };
        failLookup = true;
        await assert.rejects(
          () => engine._resolveSpec(
            { session: failSession, options: { provider: 'p', model: 'm-1m' } },
            { nodes: [{ seq: 0, tokens: 100 }], totalTokens: 100 },
            new AbortController().signal,
          ),
          (e) => e?.code === 'COMPACTION_INVALID_BUDGET' || e?.code === 'COMPACTION_REQUEST_BUDGET_EXCEEDED',
        );
        const failWs = (await callRpc({ method: 'get', params: { sessionId: failSessionId } })).value.windowStatus;
        assert.equal(failWs.liveAdapterWindow, null, 'stale liveAdapterWindow must be invalidated when same-route lookup fails');
        assert.equal(failWs.adapterWindow, null);
        assert.equal(failWs.lockedEntry?.adapterCeiling, 1048576, 'persisted adapterCeiling stays preserved separately');
        const guardAfterFail = evaluateWindowBudgetGuard({
          provider: failWs.provider,
          model: failWs.model,
          liveAdapterWindow: failWs.liveAdapterWindow,
          rawReserved: failWs.reservedCompletionTokens,
          effectiveFallback: 200000,
          clampMin: 65536,
          effectiveMap: { 'p/*': 200000 },
          lockedEntry: failWs.lockedEntry,
        });
        assert.equal(guardAfterFail.scaled, false, 'invalidated liveAdapterWindow must not trigger reserve scaling');
        assert.equal(guardAfterFail.effectiveBudget, -56000);
      } finally {
        ctx.llm.resolveModelInfo = origResolve;
        sessions.delete(failSessionId);
        engine.config = { ...engine.config, windowProviderMap: {} };
      }
    }

    // 3) UI test across zh & en: 1M map allowed, adapter fallback gives non-blocking warn, fallback route blocks -59392,
    //    locked wildcard 200k->300k blocks -56000, clear/empty blocks -56000 (while unstick >0 clears!),
    //    clampMin=65536 (fallback=40000, reserved=48000 -> 17536) gives yellow warn + saves,
    //    and non-window edits / cross-route saves + sessionId pass-through work cleanly!
    for (const language of ['zh', 'en']) {
      const uiRoot = await mkdtemp(join(testBaseRoot, `weave-v0822-ui-guard-${language}-`));
      try {
        const file = join(uiRoot, 'summary-config.json');
        const customSessionId = `ui-sess-${language}`;
        const makeFallbackStatus = (reserved = 256000, lockedEntry = null) => ({
          source: 'fallback',
          window: lockedEntry ? lockedEntry.window : 200000,
          safetyWindow: lockedEntry ? lockedEntry.safetyWindow : 200000,
          adapterWindow: null,
          liveAdapterWindow: null,
          lockedEntry,
          reservedCompletionTokens: reserved,
          trusted: false,
          provider: 'other',
          model: 'small',
          windowClampMin: 65536,
          effectiveWindowFallback: 200000,
          clamped: false,
        });
        const adapterStatus = {
          source: 'adapter',
          window: 1048576,
          safetyWindow: 1048576,
          adapterWindow: 1048576,
          liveAdapterWindow: 1048576,
          lockedEntry: { window: 1048576, safetyWindow: 1048576, source: 'adapter', trusted: true, adapterCeiling: 1048576 },
          reservedCompletionTokens: 256000,
          trusted: true,
          provider: 'p',
          model: 'm-1m',
          windowClampMin: 65536,
          effectiveWindowFallback: 200000,
          clamped: false,
        };

        // (a) On active fallback route (no adapter): windowFallback=196608 -> red error alert (-59392) AND blocks Save without calling RPC set
        const hFallbackErr = await mountSettings({
          language,
          file,
          sessionId: customSessionId,
          rpcHandler: async payload => {
            const res = await handleSummaryConfigRpc(payload, file);
            if (['get', 'set', 'clear'].includes(payload.method)) {
              return {
                ...res,
                inheritedWindowConfig: { windowFallback: null, defaultWindowFallback: 200000, windowClampMin: 65536, windowProviderMap: {} },
                windowStatus: makeFallbackStatus(256000),
              };
            }
            return res;
          },
        });
        assert.equal(hFallbackErr.requests.find(r => r.method === 'get')?.params?.sessionId, customSessionId);
        const reqsBefore = hFallbackErr.requests.length;
        hFallbackErr.change('weave-window-fallback', '196608');
        let tree = hFallbackErr.render();
        const errAlert = find(tree, n => n.props?.['data-window-budget-alert'] === 'error');
        assert.ok(errAlert, `${language} error alert must render when fallback route effectiveBudget <= 0`);
        assert.match(textOf(errAlert), /-59392/);
        await hFallbackErr.click('save');
        assert.equal(hFallbackErr.requests.length, reqsBefore, 'UI must block RPC set when effectiveBudget <= 0 on fallback route');

        // (b) On adapter-backed 1M route: p/m-1m=200000 clears error and saves cleanly; windowFallback=196608 shows gentle warning and still allows Save
        const hAdapter = await mountSettings({
          language,
          file,
          sessionId: customSessionId,
          rpcHandler: async payload => {
            const res = await handleSummaryConfigRpc(payload, file);
            if (['get', 'set', 'clear'].includes(payload.method)) {
              return {
                ...res,
                inheritedWindowConfig: { windowFallback: null, defaultWindowFallback: 200000, windowClampMin: 65536, windowProviderMap: {} },
                windowStatus: adapterStatus,
              };
            }
            return res;
          },
        });
        hAdapter.change('weave-window-fallback', '196608');
        tree = hAdapter.render();
        assert.equal(find(tree, n => n.props?.['data-window-budget-alert'] === 'error'), null, '1M adapter route must not show blocking error on fallback edit');
        assert.ok(find(tree, n => n.props?.['data-window-budget-alert'] === 'warning'), '1M adapter route shows non-blocking warning on exhausted fallback');
        hAdapter.change('weave-window-fallback', '');
        hAdapter.change('weave-window-provider-map', 'p/m-1m=200000');
        tree = hAdapter.render();
        assert.equal(find(tree, n => n.props?.['data-window-budget-alert'] !== undefined), null);
        await hAdapter.click('save');
        assert.equal(hAdapter.requests.at(-1).method, 'set');
        assert.equal(hAdapter.requests.at(-1).params.sessionId, customSessionId);
        assert.deepEqual(hAdapter.requests.at(-1).params.windowProviderMap, { 'p/m-1m': 200000 });

        // (c) Locked wildcard p/*=200000 -> raising to p/*=300000 blocks with -56000 error; saving retryCount or q/m-other=100000 succeeds!
        await writeFile(file, JSON.stringify({ windowProviderMap: { 'p/*': 200000 } }), 'utf8');
        const lockedWildStatus = {
          source: 'locked',
          window: 200000,
          safetyWindow: 200000,
          adapterWindow: 1048576,
          liveAdapterWindow: 1048576,
          lockedEntry: { window: 200000, safetyWindow: 200000, source: 'locked', trusted: true, adapterCeiling: 1048576 },
          reservedCompletionTokens: 256000,
          trusted: true,
          provider: 'p',
          model: 'm-1m',
          windowClampMin: 65536,
          effectiveWindowFallback: 200000,
          clamped: false,
        };
        const hLocked = await mountSettings({
          language,
          file,
          sessionId: customSessionId,
          rpcHandler: async payload => {
            const res = await handleSummaryConfigRpc(payload, file);
            if (['get', 'set', 'clear'].includes(payload.method)) {
              return {
                ...res,
                inheritedWindowConfig: { windowFallback: null, defaultWindowFallback: 200000, windowClampMin: 65536, windowProviderMap: {} },
                windowStatus: lockedWildStatus,
              };
            }
            return res;
          },
        });
        // Unrelated field edit (summaryRetryCount) when existing saved p/*=200000 has -56000 must NOT be blocked!
        hLocked.change('weave-summary-retry-count', '3');
        await hLocked.click('save');
        assert.equal(hLocked.requests.at(-1).method, 'set');
        assert.equal(hLocked.requests.at(-1).params.summaryRetryCount, 3);

        // Adding unrelated route q/m-other=100000 while keeping p/*=200000 must NOT be blocked!
        hLocked.change('weave-window-provider-map', 'p/*=200000\nq/m-other=100000');
        await hLocked.click('save');
        assert.equal(hLocked.requests.at(-1).method, 'set');
        assert.deepEqual(hLocked.requests.at(-1).params.windowProviderMap, { 'p/*': 200000, 'q/m-other': 100000 });

        // Raising p/*=200000 to p/*=300000 MUST render error alert (-56000) and block Save!
        const reqsBeforeWild = hLocked.requests.length;
        hLocked.change('weave-window-provider-map', 'p/*=300000');
        tree = hLocked.render();
        const wildErr = find(tree, n => n.props?.['data-window-budget-alert'] === 'error');
        assert.ok(wildErr, `${language} raising locked p/*=200000 to 300000 must show error alert`);
        assert.match(textOf(wildErr), /-56000/);
        await hLocked.click('save');
        assert.equal(hLocked.requests.length, reqsBeforeWild);

        // Clearing map input to '' + Save OR clicking dedicated Clear Overrides button MUST ALSO block (-56000) with 0 RPC calls!
        hLocked.change('weave-window-provider-map', '');
        await hLocked.click('save');
        assert.equal(hLocked.requests.length, reqsBeforeWild, 'clearing map input must block Save when losing scaling gives -56000');
        hLocked.change('weave-window-provider-map', 'p/*=200000');
        hLocked.field('weave-window-clear-overrides').props.onClick();
        await hLocked.settle();
        assert.equal(hLocked.requests.length, reqsBeforeWild, 'dedicated clear-overrides button must block when clearing gives -56000');

        // Unstick path: before <= 0 (fallback=150000, reserved=180000 -> -30000), clearing restores inherited 200000 (+20000 > 0) cleanly!
        await writeFile(file, JSON.stringify({ windowFallback: 150000 }), 'utf8');
        const hUnstick = await mountSettings({
          language,
          file,
          rpcHandler: async payload => {
            const res = await handleSummaryConfigRpc(payload, file);
            if (['get', 'set', 'clear'].includes(payload.method)) {
              return {
                ...res,
                inheritedWindowConfig: { windowFallback: 200000, defaultWindowFallback: 200000, windowClampMin: 65536, windowProviderMap: {} },
                windowStatus: makeFallbackStatus(180000, null),
              };
            }
            return res;
          },
        });
        hUnstick.field('weave-window-clear-overrides').props.onClick();
        await hUnstick.settle();
        assert.equal(hUnstick.requests.at(-1).method, 'set');
        assert.deepEqual(hUnstick.requests.at(-1).params.clear, ['windowProviderMap', 'windowFallback']);

        // Existing fallback-locked session preserves safetyWindow=200000 when windowFallback is raised to 400000 in UI
        await writeFile(file, JSON.stringify({}), 'utf8');
        const lockedFbStatus = makeFallbackStatus(256000, { window: 200000, safetyWindow: 200000, source: 'fallback', trusted: false });
        const hFbLocked = await mountSettings({
          language,
          file,
          rpcHandler: async payload => {
            const res = await handleSummaryConfigRpc(payload, file);
            if (['get', 'set', 'clear'].includes(payload.method)) {
              return {
                ...res,
                inheritedWindowConfig: { windowFallback: null, defaultWindowFallback: 200000, windowClampMin: 65536, windowProviderMap: {} },
                windowStatus: lockedFbStatus,
              };
            }
            return res;
          },
        });
        hFbLocked.change('weave-window-fallback', '400000');
        tree = hFbLocked.render();
        const fbLockErr = find(tree, n => n.props?.['data-window-budget-alert'] === 'error');
        assert.ok(fbLockErr, 'fallback-locked 200k session with reserved=256k must still predict -56000 even when windowFallback raised to 400k');
        assert.match(textOf(fbLockErr), /-56000/);

        // (d) clampMin=65536 with fallback=40000 and reserved=48000 -> 65536 - 48000 = 17536 > 0 (< 32768) shows yellow warning and allows Save!
        await writeFile(file, JSON.stringify({}), 'utf8');
        const hNarrow = await mountSettings({
          language,
          file,
          rpcHandler: async payload => {
            const res = await handleSummaryConfigRpc(payload, file);
            if (['get', 'set', 'clear'].includes(payload.method)) {
              return {
                ...res,
                inheritedWindowConfig: { windowFallback: null, defaultWindowFallback: 200000, windowClampMin: 65536, windowProviderMap: {} },
                windowStatus: makeFallbackStatus(48000),
              };
            }
            return res;
          },
        });
        hNarrow.change('weave-window-provider-map', '');
        hNarrow.change('weave-window-fallback', '40000');
        tree = hNarrow.render();
        const warnAlert = find(tree, n => n.props?.['data-window-budget-alert'] === 'warning');
        assert.ok(warnAlert, `${language} warning alert must render for clamped fallback 65536 - 48000 = 17536`);
        assert.match(textOf(warnAlert), /17536/);
        await hNarrow.click('save');
        assert.equal(hNarrow.requests.at(-1).params.windowFallback, 40000);
      } finally {
        await rm(uiRoot, { recursive: true, force: true });
      }
    }
  } finally {
    if (typeof engineDispose === 'function') engineDispose();
    else engine?.dispose();
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    await rm(root, { recursive: true, force: true });
  }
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
