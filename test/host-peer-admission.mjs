import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply as mountGate } from '../lib/index.js';

// The settings RPC route must accept the Peer the WebServer passes after
// admitting a request, without a second admission through `connection`.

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
const JSON_HEADERS = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' };

/** Mount the plugin with separate `connection` views per inject list. */
async function mount({ connectionOnly = null, connectionWithAuth = null } = {}) {
  let registered = null;
  const warnings = [];
  const root = await mkdtemp(join(TEST_BASE, 'weave-host-peer-'));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  const dispose = mountGate(
    {
      on() {},
      provide() {},
      logger: { info() {}, warn: (msg) => warnings.push(String(msg)), error() {} },
      get() { return null; },
      inject(deps, cb) {
        if (!Array.isArray(deps)) return () => {};
        if (deps.length === 1 && deps[0] === 'connection') {
          return connectionOnly ? cb({ connection: connectionOnly }) : () => {};
        }
        if (deps.length === 2 && deps.includes('connection') && deps.includes('connection.authentication')) {
          return connectionWithAuth ? cb({ connection: connectionWithAuth }) : () => {};
        }
        if (deps.includes('webServer')) {
          return cb({
            on() { return () => {}; },
            effect: (fn) => fn(),
            webServer: { host: '127.0.0.1', register(route) { registered = route; return () => {}; } },
          });
        }
        return () => {};
      },
    },
    {},
  );
  assert.ok(registered && typeof registered.handler === 'function', 'settings RPC route registered');
  const send = (peer, headers = JSON_HEADERS, body = '{"method":"get"}') =>
    new Promise((resolveRes) => {
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        socket: { remoteAddress: '127.0.0.1' },
        headers,
        destroy() {},
      });
      const out = { statusCode: 200 };
      const res = {
        set statusCode(c) { out.statusCode = c; },
        get statusCode() { return out.statusCode; },
        setHeader() {},
        end(chunk = '') { resolveRes({ status: out.statusCode, json: JSON.parse(String(chunk)) }); },
      };
      const p = peer === undefined ? registered.handler(req, res) : registered.handler(req, res, peer);
      req.emit('data', Buffer.from(body));
      req.emit('end');
      Promise.resolve(p).catch(() => {});
    });
  const cleanup = async () => {
    try { if (typeof dispose === 'function') await dispose(); } catch {}
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return { send, warnings, cleanup };
}

function throwingConnection(counter) {
  return {
    admit() {
      counter.calls++;
      throw new Error('cannot get property "connection.authentication" without inject');
    },
  };
}

await test('host-owner-peer-is-accepted-without-second-admission', async () => {
  const counter = { calls: 0 };
  const gate = await mount({ connectionOnly: throwingConnection(counter) });
  try {
    const res = await gate.send({ id: 'p-owner', principal: { kind: 'owner' } });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.equal(counter.calls, 0, 'admit() must not run when the host already passed a Peer');
  } finally { await gate.cleanup(); }
});

await test('host-non-owner-peer-is-refused', async () => {
  const counter = { calls: 0 };
  const gate = await mount({ connectionOnly: throwingConnection(counter) });
  try {
    for (const peer of [{ principal: { kind: 'share-viewer' } }, { principal: {} }, {}]) {
      const res = await gate.send(peer);
      assert.equal(res.status, 403, JSON.stringify(peer));
      assert.equal(res.json.error?.message, 'owner role required');
    }
    assert.equal(counter.calls, 0);
  } finally { await gate.cleanup(); }
});

await test('host-owner-peer-still-enforces-cross-site-and-content-type', async () => {
  const gate = await mount({});
  try {
    const owner = { principal: { kind: 'owner' } };
    const crossSite = await gate.send(owner, { ...JSON_HEADERS, 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSite.status, 403);
    const wrongType = await gate.send(owner, { ...JSON_HEADERS, 'content-type': 'text/plain' });
    assert.equal(wrongType.status, 415);
  } finally { await gate.cleanup(); }
});

await test('legacy-host-without-peer-logs-admission-exception', async () => {
  const counter = { calls: 0 };
  const gate = await mount({ connectionOnly: throwingConnection(counter) });
  try {
    const res = await gate.send(undefined);
    assert.equal(res.status, 403);
    assert.equal(res.json.error?.message, 'host connection admission failed');
    assert.equal(counter.calls, 1);
    assert.equal(gate.warnings.length, 1, 'admission exception must be logged');
    assert.match(gate.warnings[0], /without inject/);
  } finally { await gate.cleanup(); }
});

await test('legacy-host-prefers-connection-view-with-authentication', async () => {
  const brokenCounter = { calls: 0 };
  const goodCounter = { calls: 0 };
  const good = { admit() { goodCounter.calls++; return { peer: { principal: { kind: 'owner' } } }; } };
  const gate = await mount({ connectionOnly: throwingConnection(brokenCounter), connectionWithAuth: good });
  try {
    const res = await gate.send(undefined);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(goodCounter.calls, 1);
    assert.equal(brokenCounter.calls, 0);
  } finally { await gate.cleanup(); }
});

await test('non-object-third-argument-falls-back-to-connection', async () => {
  const goodCounter = { calls: 0 };
  const good = { admit() { goodCounter.calls++; return { peer: { principal: { kind: 'owner' } } }; } };
  const gate = await mount({ connectionOnly: good });
  try {
    const res = await gate.send(() => {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(goodCounter.calls, 1);
  } finally { await gate.cleanup(); }
});

console.log(JSON.stringify({
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
}, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
