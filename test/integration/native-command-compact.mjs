import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as weaveCommand from '../../lib/command-compact.js';

// Wrap the host's real `/compact` command and call it with the invocation
// shape dsh-commands builds: rawInput is the text after the command name.

const nm = process.env.DSH_TEST_NODE_MODULES;
const official = await import(pathToFileURL(path.join(nm, '@deepseek-ai/dsh-command-compact/lib/index.js')).href);

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({ name, pass: false, ms: Date.now() - started, error: error?.message ?? String(error), stack: error?.stack });
  }
}

async function mountCommand(compaction) {
  let definition = null;
  const effects = [];
  await weaveCommand.apply({
    loader: { import: async (spec) => (spec === '@deepseek-ai/dsh-command-compact' ? official : null) },
    compaction,
    commands: { register(def) { definition = def; return () => {}; } },
    effect(fn) {
      const result = typeof fn === 'function' ? fn() : fn;
      if (result && typeof result[Symbol.iterator] === 'function') for (const step of result) effects.push(step);
      return () => {};
    },
  });
  assert.ok(definition && definition.name === 'compact', 'host /compact registered through the wrapper');
  return definition;
}

const invocation = (rawInput) => Object.freeze({ commandId: `cmd-${rawInput.trim() || 'default'}`, agent: { session: { id: 'sess-host-cmd' } }, rawInput, attachments: [], signal: new AbortController().signal });

await test('host-compact-wrapper-runs-weave-subcommands', async () => {
  const calls = [];
  const def = await mountCommand({
    async compactNow() { calls.push('compactNow'); return null; },
    backupStore: { list: () => [], summarize: () => null, readPendingRestore: () => null },
  });
  assert.match(def.input?.hint ?? '', /migrate/);
  const backups = await def.handler(invocation(' backups'));
  assert.notEqual(backups.text, 'Usage: /compact (no arguments)');
  assert.match(backups.text, /Weave 完整会话备份/);
  const migrate = await def.handler(invocation(' migrate'));
  assert.equal(migrate.kind, 'error');
  assert.match(migrate.text, /兼容转换引擎不可用/);
  assert.deepEqual(calls, []);
});

await test('host-compact-wrapper-keeps-plain-compact-on-host-path', async () => {
  const calls = [];
  const def = await mountCommand({
    async compactNow(agent, signal, commandId) { calls.push(commandId); return null; },
  });
  const res = await def.handler(invocation(''));
  assert.deepEqual(res, { kind: 'success', text: 'No compactable history yet.' });
  assert.deepEqual(calls, ['cmd-default']);
});

console.log(JSON.stringify({
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
}, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
