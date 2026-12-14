import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';
import { defaultSummaryConfigPath, handleSummaryConfigRpc } from '../lib/summary-config.js';

const home = mkdtempSync(join(tmpdir(), 'weave-engine-test-'));
process.env.DSH_HOME = home;
const name = '@deepseek-ai/dsh-agent-preset';
const persona = { id: 'persona', name: '@deepseek-ai/dsh-persona' };
const preset = { id: 'demo', name: 'Demo', plugins: [persona] };
const save = fallbackPresetIds => handleSummaryConfigRpc({ method: 'set', params: { fallbackPresetIds } }, defaultSummaryConfigPath());
function boot(mode = 'replace') {
  let hook;
  apply({ on(key, cb) { if (key === 'internal/config') hook = cb; }, provide() {}, get() {} }, { mode });
  return (config, options = { name }) => hook.call({}, { entry: { options } }, () => config);
}
const initial = boot();
await save(['demo']);
assert.equal(initial(preset), preset);
for (const mode of ['replace', 'disable-and-inject']) {
  const resolve = boot(mode);
  const next = resolve(preset);
  assert.deepEqual(preset.plugins, [persona]);
  const group = next.plugins[1];
  assert.equal(group.isolate.compaction, true);
  const names = group.config.filter(row => !row.disabled).map(row => row.name);
  assert.deepEqual(names, ['dsh-compaction-weave/engine', 'dsh-compaction-weave/command-compact']);
  assert.deepEqual(resolve(next), next);
  const sibling = { ...preset, id: 'demo-alt' };
  assert.equal(resolve(sibling), sibling);
  assert.equal(resolve(preset, { name: 'other' }), preset);
  assert.equal(resolve(preset, { name, disabled: true }), preset);
  for (const row of [
    { name: 'other/compaction' }, { name: 'dsh-compaction-weave/engine' },
    { name: '@deepseek-ai/dsh-command-compact' }, { name: 'cordis:group', id: 'compaction', disabled: true },
    { name: 'cordis:group', config: [{ name: 'third-party/compaction' }] },
  ]) {
    const custom = { ...preset, plugins: [row] };
    assert.equal(resolve(custom), custom);
  }
  const root = { plugins: [{ name, config: { id: 'demo', plugins: [] } }, { name, config: sibling }] };
  const result = resolve(root, { name: 'root' });
  assert.equal(result.plugins[0].config.plugins.length, 1);
  assert.equal(result.plugins[1].config, sibling);
  const conflict = { ...preset, plugins: [{ name: 'billion-context' }] };
  assert.equal(resolve(conflict), conflict);
  assert.equal(resolve(preset), preset);
}
await save([]);
assert.equal(boot()(preset), preset);
console.log(JSON.stringify([{ name: 'opt-in isolated preset fallback and restart', pass: true }]));
