import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as weave from '../../lib/index.js';

// Mount the plugin in the host's real Cordis with the real Connection plugin.
// Cordis resolves `this.authentication` inside HostConnectionService.admit()
// as `connection.authentication` through the caller's context, so the RPC
// route must not call admit() through a view lacking that inject.

const nm = process.env.DSH_TEST_NODE_MODULES;
const load = (rel) => import(pathToFileURL(path.join(nm, rel)).href);
const { Context, Service } = await load('@deepseek-ai/cordis/lib/index.js');
const connection = await load('@deepseek-ai/dsh-client-connection/lib/index.js');

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, pass: true, ms: Date.now() - started, ...(detail ?? {}) });
  } catch (error) {
    results.push({ name, pass: false, ms: Date.now() - started, error: error?.message ?? String(error), stack: error?.stack });
  }
}

class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer');
    this.host = '127.0.0.1';
    this.protocol = 'http:';
    this.routes = new Map();
  }
  register(route) {
    this.routes.set(route.path, route);
    return () => this.routes.delete(route.path);
  }
}

const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 5)); };
const root = new Context();
let web = null;
root.plugin({ name: 'fake-webserver', apply(ctx) { web = new FakeWebServer(ctx); } });
root.plugin({ name: connection.name, inject: connection.inject, apply: (ctx) => connection.apply(ctx, undefined) });
root.plugin({
  name: 'test-authentication',
  inject: ['connection.authentication'],
  apply(ctx) {
    const peer = new connection.Peer(ctx, { principal: { kind: 'owner' } });
    ctx['connection.authentication'].register({
      authenticate: (req) => (req.headers?.['x-test-auth'] === 'owner' ? peer : undefined),
    });
  },
});
await settle();
root.plugin({ name: weave.name, inject: weave.inject, apply: (ctx) => weave.apply(ctx, {}) });
await settle();

const route = () => web?.routes.get(weave.SUMMARY_RPC_PATH);
const send = (headers, peer) =>
  new Promise((resolveRes, rejectRes) => {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: weave.SUMMARY_RPC_PATH,
      socket: { remoteAddress: '127.0.0.1', destroyed: false },
      headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json', ...headers },
      destroy() {},
    });
    const out = { statusCode: 200 };
    const res = {
      set statusCode(c) { out.statusCode = c; },
      get statusCode() { return out.statusCode; },
      setHeader() {},
      end(chunk = '') { resolveRes({ status: out.statusCode, json: JSON.parse(String(chunk)) }); },
    };
    Promise.resolve(route().handler(req, res, peer)).catch(rejectRes);
    req.emit('data', Buffer.from('{"method":"get"}'));
    req.emit('end');
  });

await test('real-host-route-registered', async () => {
  assert.ok(route(), 'settings RPC route registered on the WebServer');
});

await test('real-host-connection-only-view-admit-throws', async () => {
  // Records the host behaviour behind the fix; not a plugin assertion.
  let thrown = null;
  root.plugin({
    name: 'probe-connection-only',
    inject: ['connection'],
    apply(ctx) {
      try { ctx.connection.admit({ headers: { host: '127.0.0.1' } }); } catch (error) { thrown = error.message.split('\n')[0]; }
    },
  });
  await settle();
  return { connectionOnlyAdmitError: thrown };
});

await test('real-host-owner-peer-accepted', async () => {
  const res = await send({}, { principal: { kind: 'owner' } });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ok, true);
});

await test('real-host-legacy-admit-through-authentication-view', async () => {
  const res = await send({ 'x-test-auth': 'owner' }, undefined);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.ok, true);
});

await test('real-host-legacy-admit-unauthenticated-needs-token', async () => {
  const res = await send({}, undefined);
  assert.equal(res.status, 401, JSON.stringify(res.json));
});

try { await root.registry?.delete?.(weave.apply); } catch {}
console.log(JSON.stringify({
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
}, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
process.exit();
