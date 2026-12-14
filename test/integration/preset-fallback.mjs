import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { defaultSummaryConfigPath, handleSummaryConfigRpc } from '../../lib/summary-config.js';

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'weave-preset-'));
const load = name => import(pathToFileURL(join(process.env.DSH_TEST_NODE_MODULES, '@deepseek-ai', name, 'lib/index.js')));
const { Context } = await load('cordis');
const { default: AgentPreset } = await load('dsh-agent-preset');
const { default: gate } = await import('../../lib/bundle-index.mjs');
await handleSummaryConfigRpc({ method: 'set', params: { fallbackPresetIds: ['demo'] } }, defaultSummaryConfigPath());
const ctx = new Context();
const fibers = [], definitions = [];
async function mount(plugin, config) {
  const fiber = ctx.plugin(plugin, config);
  fibers.push(fiber);
  await fiber.await();
}
try {
  // Real Cordis and AgentPreset; simulate loader metadata and capture registry submissions.
  await mount({ name: 'fallback-fixture', apply(host) {
    host.provide('agentPresets', { register(config) { definitions.push(config); return () => {}; } });
  } });
  await mount(gate, {});
  ctx.on('internal/plugin', fiber => {
    fiber.entry = { options: { name: '@deepseek-ai/dsh-agent-preset' } };
  }, { global: true });
  await mount(AgentPreset, { id: 'demo', name: 'Demo', plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona' }] });
  assert.equal(definitions[0].plugins[1]?.config[0].name, 'dsh-compaction-weave/engine');
  console.log(JSON.stringify([{ name: 'native AgentPreset registers the isolated fallback', pass: true }]));
} finally {
  for (const fiber of fibers.reverse()) await fiber.dispose();
}
