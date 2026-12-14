import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleSummaryConfigRpc, readSummaryConfig } from '../lib/summary-config.js';

const results = [];
async function test(name, fn) {
  const cleanup = [];
  try {
    await fn({ after: cb => cleanup.push(cb) });
    results.push({ name, pass: true });
  } finally { for (const cb of cleanup) cb(); }
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'weave-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'summary-config.json');
  const rpc = (method, params) => handleSummaryConfigRpc({ method, params }, file);
  return { file, rpc };
}

await test('fallback selection survives partial saves and model clears without changing legacy config', async t => {
  const { file, rpc } = fixture(t);
  assert.equal((await rpc('get')).config, null);
  const legacy = (await rpc('set', { provider: 'p', model: 'm', summaryConcurrency: 2 })).config;
  assert.ok(!Object.hasOwn(legacy, 'fallbackPresetIds'));
  const ids = ['dev-2', 'alpha'];
  const saved = await rpc('set', { fallbackPresetIds: [...ids, 'dev-2'] });
  assert.deepEqual(saved.config, { ...legacy, fallbackPresetIds: ids });
  const read = readSummaryConfig(file, { strict: true });
  read.fallbackPresetIds.push('other');
  assert.deepEqual(readSummaryConfig(file, { strict: true }), saved.config);
  await rpc('set', { maxTokens: 1024 });
  assert.deepEqual((await rpc('get')).config, { ...saved.config, maxTokens: 1024 });
  const cleared = await rpc('clear');
  assert.deepEqual(cleared.config.fallbackPresetIds, ids);
  await rpc('set', { fallbackPresetIds: [] });
  assert.deepEqual((await rpc('get')).config, { ...cleared.config, fallbackPresetIds: [] });
  await rpc('set', { clear: ['fallbackPresetIds'] });
  const reset = (await rpc('get')).config;
  assert.equal(reset.summaryConcurrency, 2);
  assert.ok(!Object.hasOwn(reset, 'fallbackPresetIds'));
});

await test('fallback alone can be saved and reset', async t => {
  const { rpc } = fixture(t);
  await rpc('set', { fallbackPresetIds: ['work'] });
  assert.deepEqual((await rpc('get')).config.fallbackPresetIds, ['work']);
  assert.equal((await rpc('set', { clear: ['fallbackPresetIds'] })).cleared, true);
  assert.equal((await rpc('get')).config, null);
});

await test('invalid selections are rejected atomically; damaged settings never enable fallback', async t => {
  const { file, rpc } = fixture(t);
  await rpc('set', { fallbackPresetIds: ['work'] });
  const before = readFileSync(file, 'utf8');
  for (const fallbackPresetIds of [null, 'work', {}, [1], [null], [''], ['*'], ['dev-*'], ['A'], [' a'], ['a_b'], ['a/b'], ['ok', '?']]) {
    await assert.rejects(rpc('set', { fallbackPresetIds }), { code: 'INVALID_FALLBACK_PRESET_IDS' });
  }
  assert.equal(readFileSync(file, 'utf8'), before);
  writeFileSync(file, JSON.stringify({ summaryConcurrency: 2, fallbackPresetIds: ['work', '*'] }));
  assert.throws(() => readSummaryConfig(file, { strict: true }), { code: 'INVALID_SAVED_SETTINGS' });
  const recovered = (await rpc('get')).config;
  assert.equal(recovered.summaryConcurrency, 2);
  assert.ok(!Object.hasOwn(recovered, 'fallbackPresetIds'));
});
console.log(JSON.stringify(results));
