import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply as mountGate } from '../lib/index.js';

// DSH records the creation-time preset in the session header and advances the
// current preset through `agent-preset/selected` events. Engine lookup and the
// settings status must follow the current preset.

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

const TEST_BASE = process.env.WEAVE_TEST_ROOT ?? tmpdir();

async function mount({ agentPresets }) {
  let runtime = null;
  let route = null;
  const sessions = new Map();
  const root = await mkdtemp(join(TEST_BASE, 'weave-preset-'));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  const dispose = mountGate({
    on() {},
    provide(name, svc) { if (name === 'compactionWeaveRuntime') runtime = svc; },
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(id) ?? null };
      if (name === 'agentPresets') return agentPresets ?? null;
      return null;
    },
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.includes('webServer')) {
        return cb({
          on() { return () => {}; },
          effect: (fn) => fn(),
          webServer: { host: '127.0.0.1', register(r) { route = r; return () => {}; } },
        });
      }
      return () => {};
    },
  }, {});
  assert.ok(runtime, 'runtime service provided');
  const engineFor = (preset) => ({ ctx: { presetName: preset }, config: { failureThreshold: 3 }, refreshLiveConfig() {} });
  const status = (sessionId) => new Promise((resolveRes) => {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' },
      destroy() {},
    });
    const res = { statusCode: 200, setHeader() {}, end(c = '') { resolveRes({ status: this.statusCode, json: JSON.parse(String(c)) }); } };
    Promise.resolve(route.handler(req, res, { principal: { kind: 'owner' } })).catch(() => {});
    req.emit('data', Buffer.from(JSON.stringify({ method: 'status', params: { sessionId } })));
    req.emit('end');
  });
  const cleanup = async () => {
    try { if (typeof dispose === 'function') await dispose(); } catch {}
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return { runtime, sessions, engineFor, status, cleanup };
}

const sessionOf = (id, headerPreset) => ({ id, header: { agentPreset: headerPreset }, surface: { nodes: [] }, seq: 0, eventAt: () => null });

await test('switched-session-binds-engine-of-current-preset', async () => {
  const current = new Map([['s-switched', 'custom-ptc']]);
  const gate = await mount({ agentPresets: { presetForSession: (s) => current.get(s.id) ?? null } });
  try {
    const ptc = gate.engineFor('custom-ptc');
    const plain = gate.engineFor('custom');
    gate.runtime.registerEngine(plain);
    gate.runtime.registerEngine(ptc);
    const session = sessionOf('s-switched', 'custom-route');
    gate.sessions.set(session.id, session);
    assert.equal(gate.runtime.getEngineForSession(session), ptc);
    const res = await gate.status(session.id);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.value?.engineActive, true);
    current.set('s-switched', 'custom');
    assert.equal(gate.runtime.getEngineForSession(session), plain);
  } finally { await gate.cleanup(); }
});

await test('current-preset-without-engine-still-reports-inactive', async () => {
  const gate = await mount({ agentPresets: { presetForSession: () => 'other-preset' } });
  try {
    gate.runtime.registerEngine(gate.engineFor('custom'));
    const session = sessionOf('s-other', 'custom');
    gate.sessions.set(session.id, session);
    assert.equal(gate.runtime.getEngineForSession(session), null, 'header must not override the current preset');
    const res = await gate.status(session.id);
    assert.equal(res.json.value?.engineActive, false);
  } finally { await gate.cleanup(); }
});

await test('missing-or-failing-projection-falls-back-to-header', async () => {
  for (const agentPresets of [null, { presetForSession() { throw new Error('projection unavailable'); } }, { presetForSession: () => null }]) {
    const gate = await mount({ agentPresets });
    try {
      const ptc = gate.engineFor('custom-ptc');
      gate.runtime.registerEngine(gate.engineFor('custom'));
      gate.runtime.registerEngine(ptc);
      assert.equal(gate.runtime.getEngineForSession(sessionOf('s-legacy', 'custom-ptc')), ptc);
      assert.equal(gate.runtime.getEngineForSession(sessionOf('s-gone', 'custom-route')), null);
    } finally { await gate.cleanup(); }
  }
});

console.log(JSON.stringify({
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
}, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
