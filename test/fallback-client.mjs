import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');

// Exercise the registered settings section without a browser or a live DSH profile.
async function mount(language, config, offline = false) {
  let plugin, Section, labels, cursor;
  const states = [], effects = [], writes = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = initial;
      return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    useEffect(effect) { if (!effects[cursor]) effects[cursor] = effect; cursor++; },
  };
  const presets = [{ id: 'cost-control', values: { thresholdRatio: 0.85 } }];
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: entry => { plugin = entry.factory(() => React); } } },
    AbortController, setTimeout, clearTimeout,
    fetch: async (_, options) => {
      const { method, params } = JSON.parse(options.body);
      if (method === 'fallback-presets') {
        if (offline !== 'host') throw new Error('offline');
        return { status: 200, text: async () => JSON.stringify({ ok: true, value: { presets: [{ id: 'demo', name: '写作模式' }] } }) };
      }
      if (method === 'set') {
        writes.push(params);
        config = { ...config, ...params };
      }
      const value = method === 'models' ? { providers: [] } : { config, presets };
      return { status: 200, text: async () => JSON.stringify({ ok: true, value }) };
    },
  });
  plugin.apply({
    remote: { agentPresets: { async list() {
      if (offline) throw new Error('offline');
      return { ok: true, value: { presets: [
        { id: 'demo', name: '写作模式' }, { id: 'demo-2', name: '写作模式' },
        { id: 'other', name: 'Research' }, { id: 'standard' }, { id: 'bad', broken: 'failed' },
      ] } };
    } } },
    slots: {
      inject: (_, cb) => cb(),
      register: (desc, component) => { if (desc.name === 'settings.section') Section = component; },
    },
    effect: cb => cb(),
    locale: { register: (_, dict) => { labels = dict[language]; }, bind: ns => key =>
      ns === 'settings.agentPreset' ? '标准模式' : labels[key] },
  });
  function* walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type?.name === 'FallbackPicker') { yield* walk(node.type(node.props)); return; }
    yield node;
    for (const child of node.children) yield* walk(child);
  }
  function find(predicate) {
    cursor = 0;
    return [...walk(Section())].find(predicate);
  }
  cursor = 0;
  Section();
  effects.forEach(effect => effect());
  await setImmediate();
  const beforePicker = effects.length;
  find(() => false);
  effects.slice(beforePicker).forEach(effect => effect());
  await setImmediate();
  return {
    find,
    field: () => find(n => n.props.id === 'weave-fallback-preset-ids').props,
    option: id => find(n => n.props['data-fallback-option'] === id),
    tag: id => find(n => n.props['data-remove-preset'] === id),
    search(value) { this.field().onChange({ target: { value } }); },
    enter(isComposing = false) { this.field().onKeyDown({ key: 'Enter', isComposing, preventDefault() {} }); },
    async submit(action = 'save', expectedWrites = 1) {
      const before = writes.length;
      find(n => n.type === 'button' && n.children.includes(labels[action])).props.onClick();
      await setImmediate();
      assert.equal(writes.length, before + expectedWrites);
      return writes.at(-1);
    },
  };
}

const results = [];
for (const language of ['zh', 'en']) {
    const ui = await mount(language, {});
    assert.equal(ui.field().value, '');
    assert.match(ui.field().placeholder, /ID/);
    const hintId = ui.field()['aria-describedby'];
    const hint = ui.find(n => n.props.id === hintId);
    assert.match(hint.children[0], language === 'zh' ? /不替换已有引擎.*重启 DSH.*兼容性/ : /never replaced.*restart DSH.*compatibility/);
    assert.ok(!Object.hasOwn(await ui.submit(), 'fallbackPresetIds'));
    ui.field().onFocus();
    assert.equal(ui.option('bad').props.disabled, true);
    ui.search('标准');
    assert.ok(ui.option('standard'));
    ui.search('RESEARCH');
    assert.ok(ui.option('other'));
    ui.search('写作');
    assert.ok(ui.option('demo-2'));
    assert.equal(ui.option('other'), undefined);
    assert.ok(!Object.hasOwn(await ui.submit(), 'fallbackPresetIds'));
    ui.option('demo').props.onChange();
    assert.equal(ui.tag('demo').children[0], '写作模式 · demo');
    ui.search('DEMO-2');
    assert.equal(ui.option('demo'), undefined);
    ui.option('demo-2').props.onChange();
    ui.find(n => n.props['data-preset-id'] === 'cost-control').props.onClick();
    const saved = await ui.submit();
    assert.equal(saved.thresholdRatio, 0.85);
    assert.deepEqual(saved.fallbackPresetIds, ['demo', 'demo-2']);
    assert.equal(ui.field().value, '');
    const restart = language === 'zh' ? /请重启 DSH/ : /Restart DSH/;
    assert.match(ui.find(n => n.props.role === 'status').children[0], restart);
    assert.ok(!Object.hasOwn(await ui.submit(), 'fallbackPresetIds'));
    const viaHost = await mount(language, saved, 'host');
    assert.equal(viaHost.tag('demo').children[0], '写作模式 · demo');
    viaHost.search('写作');
    assert.ok(viaHost.option('demo').props.checked);
    const loaded = await mount(language, saved, true);
    assert.equal(loaded.tag('demo').children[0], 'demo');
    loaded.tag('demo').props.onClick();
    loaded.tag('demo-2').props.onClick();
    assert.deepEqual((await loaded.submit()).fallbackPresetIds, []);
    assert.equal(loaded.field().value, '');
    loaded.search('Bad ID!');
    loaded.enter();
    assert.ok(loaded.find(n => n.props.role === 'alert'));
    loaded.search(' new-id，second, new-id ');
    loaded.enter(true);
    assert.equal(loaded.tag('new-id'), undefined);
    loaded.enter();
    assert.deepEqual((await loaded.submit('clear')).fallbackPresetIds, ['new-id', 'second']);
    assert.match(loaded.find(n => n.props.role === 'status').children[0], restart);
    results.push({ name: `${language}: fallback list survives experience presets and can be cleared`, pass: true });
}
console.log(JSON.stringify(results));
