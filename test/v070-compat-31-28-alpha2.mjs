import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { auditCompaction } from '../lib/audit.js';
import { dumpAuditRejection } from '../lib/audit-reject.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import {
  decorateCompactCommand,
  parseCompactSubcommand,
} from '../lib/command-compact.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { failureExplanation } from '../lib/failure-diagnostics.js';
import {
  apply as mountGate,
  countEngineRows,
  hasNonOfficialCompactionEngine,
  hasReplaceableEngine,
  injectBesideOfficial,
  renameOfficialRows,
  SUMMARY_RPC_PATH,
} from '../lib/index.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { collectInstructionMessages } from '../lib/region.js';
import {
  classifyEventChannel,
  isReferenceContextKind,
  withReferencePolicy,
} from '../lib/source-provenance.js';
import { summarizeWithChain } from '../lib/summary.js';
import { StockTransactionAdapter } from '../lib/transaction.js';
import {
  HOST_FINGERPRINTS,
  HOST_NORMALIZED_FINGERPRINTS,
  normalizeHostMethodSource,
} from '../lib/transaction-host.js';
import { PLUGIN_VERSION } from '../lib/version.js';

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({
      name,
      pass: false,
      ms: Date.now() - started,
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeSummary(section1 = 'Keep invariant active.', section6 = '[filled by engine]') {
  return EN_HEADINGS.map((h, idx) => {
    if (idx === 0) return `${h}\n${section1}`;
    if (idx === 5) return `${h}\n${section6}`;
    return `${h}\nHistorical context condensed cleanly.`;
  }).join('\n\n');
}

function makeRpcResponse() {
  const headers = {};
  const chunks = [];
  return {
    statusCode: 200,
    headers,
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = value;
    },
    end(body = '') {
      if (body) chunks.push(String(body));
    },
    json() {
      return JSON.parse(chunks.join(''));
    },
  };
}

function makeRpcRequest({ method = 'POST', headers = {}, remoteAddress = '127.0.0.1', body = '{}' } = {}) {
  const req = new PassThrough();
  req.method = method;
  req.headers = {
    host: '127.0.0.1:4100',
    'content-type': 'application/json',
    ...headers,
  };
  req.socket = { remoteAddress, encrypted: false };
  process.nextTick(() => {
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  return req;
}

await test('issue31-skip-command-compact-rewrite-without-replaceable-engine', () => {
  const thirdPartyPreset = [
    {
      id: 'preset-claude',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'claude',
        plugins: [
          {
            id: 'compaction',
            name: 'cordis:group',
            config: [
              { id: 'claude-engine', name: 'dsh-claude-preset/compaction' },
              { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
            ],
          },
        ],
      },
    },
  ];
  assert.equal(hasReplaceableEngine(thirdPartyPreset), false);
  assert.equal(countEngineRows(thirdPartyPreset), 0);
  assert.equal(renameOfficialRows(thirdPartyPreset, {}), null);
  assert.equal(injectBesideOfficial(thirdPartyPreset, {}), null);

  const officialPreset = [
    {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'standard',
        plugins: [
          {
            id: 'compaction',
            name: 'cordis:group',
            config: [
              { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
              { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
            ],
          },
        ],
      },
    },
  ];
  assert.equal(hasReplaceableEngine(officialPreset), true);
  assert.equal(countEngineRows(officialPreset), 2);
  const replaced = renameOfficialRows(officialPreset, {});
  assert.ok(replaced);
  assert.equal(replaced.rewritten, 1);
  assert.equal(
    replaced.plugins[0].config.plugins[0].config[0].name,
    'dsh-compaction-weave/engine',
  );
  assert.equal(
    replaced.plugins[0].config.plugins[0].config[1].name,
    'dsh-compaction-weave/command-compact',
  );

  const injected = injectBesideOfficial(officialPreset, {});
  assert.ok(injected);
  assert.equal(injected.rewritten, 1);
  assert.equal(
    injected.plugins[0].config.plugins[0].config[2].name,
    'dsh-compaction-weave/command-compact',
  );

  // Mixed tree: sibling official preset must NOT leak replaceability into third-party preset.
  const mixed = [
    officialPreset[0],
    thirdPartyPreset[0],
  ];
  assert.equal(countEngineRows(mixed), 2);
  const mixedReplaced = renameOfficialRows(mixed, {});
  assert.ok(mixedReplaced);
  assert.equal(mixedReplaced.rewritten, 1);
  assert.equal(
    mixedReplaced.plugins[0].config.plugins[0].config[1].name,
    'dsh-compaction-weave/command-compact',
  );
  assert.equal(
    mixedReplaced.plugins[1].config.plugins[0].config[1].name,
    '@deepseek-ai/dsh-command-compact',
  );

  const mixedInjected = injectBesideOfficial(mixed, {});
  assert.ok(mixedInjected);
  assert.equal(
    mixedInjected.plugins[1].config.plugins[0].config[1].name,
    '@deepseek-ai/dsh-command-compact',
  );
});

await test('issue28-surface-unregistered-sourceKind-and-guide-extraReferenceSourceKinds', async () => {
  // 1. Built-in allowlist must NOT include third-party `memory-surface`.
  assert.equal(isReferenceContextKind('memory-surface'), false);

  const messages = [
    { seq: 1, text: 'Always run npm test before push.', sourceKind: 'user' },
    { seq: 2, text: 'Never deploy staging database changes automatically.', sourceKind: 'memory-surface' },
  ];

  // 2. Default fail-closed behavior catches coverage & polarity loss and surfaces sourceKind.
  const coverageAudit = auditCompaction({
    userMessages: messages,
    summaryText: makeSummary('Run npm test before push.'),
    threshold: 0.6,
  });
  assert.ok(coverageAudit.lost.some((item) => item.seq === 2 && item.sourceKind === 'memory-surface'));

  const polarityAudit = auditCompaction({
    userMessages: messages,
    summaryText: makeSummary('Run npm test before push. Deploy staging database changes automatically.'),
    threshold: 0.6,
  });
  assert.ok(
    polarityAudit.lost.some((item) => item.seq === 2 && item.reason === 'polarity' && item.sourceKind === 'memory-surface'),
  );

  // 3. audit-reject preserves unregistered `memory-surface` in `audit.sourceKinds`, `audit.lost`, and `userMessages`.
  const root = mkdtempSync(join(tmpdir(), 'weave-issue28-'));
  try {
    const rejectFile = await dumpAuditRejection({
      storageRoot: root,
      sessionId: 'sess-28',
      compactionId: 'cmp-28',
      trigger: 'manual',
      target: 'p/m',
      code: 'CONSTRAINT_LOST',
      message: 'summary failed source constraint audit (seq=2, reason=coverage)',
      modelRawText: makeSummary('Run npm test before push.'),
      auditedText: makeSummary('Run npm test before push.'),
      checkpointBlocks: [],
      report: coverageAudit,
      userMessages: messages,
    });
    assert.ok(rejectFile && existsSync(rejectFile));
    const dumped = JSON.parse(readFileSync(rejectFile, 'utf8'));
    assert.deepEqual(dumped.audit.sourceKinds, ['memory-surface']);
    assert.equal(dumped.audit.lost[0].sourceKind, 'memory-surface');
    assert.equal(dumped.userMessages[1].sourceKind, 'memory-surface');

    // 4. failureExplanation points out `memory-surface` and `extraReferenceSourceKinds` without leaking prose.
    const lossExplain = failureExplanation(
      Object.assign(new Error('summary failed source constraint audit (seq=2, reason=coverage)'), {
        code: 'CONSTRAINT_LOST',
        constraintSeq: 2,
        constraintSourceKind: 'memory-surface',
        constraintSourceKinds: ['memory-surface'],
      }),
    );
    assert.match(lossExplain, /memory-surface/);
    assert.match(lossExplain, /extraReferenceSourceKinds/);
    assert.ok(!lossExplain.includes('staging database'));

    const polExplain = failureExplanation(
      Object.assign(new Error('summary contradicts a source constraint (seq=2, source=memory-surface, reason=polarity)'), {
        code: 'CONSTRAINT_POLARITY_LOST',
        constraintSeq: 2,
        constraintSourceKind: 'memory-surface',
        constraintSourceKinds: ['memory-surface'],
      }),
    );
    assert.match(polExplain, /memory-surface/);
    assert.match(polExplain, /extraReferenceSourceKinds/);

    // End-to-end through summarizeWithChain: validator verdict carries `constraintSourceKinds` -> final error + explanation.
    await assert.rejects(
      () =>
        summarizeWithChain({
          ctx: {
            llm: {
              async resolveModelInfo() {
                return { contextWindow: 200000, maxOutputTokens: 4096 };
              },
              async *stream() {
                yield { type: 'text-delta', text: makeSummary('Run npm test before push.') };
                yield { type: 'finish', kind: 'stop' };
              },
            },
          },
          agent: { session: { id: 'sess-28' }, options: { provider: 'p', model: 'm' } },
          input: {
            messages: [
              { role: 'user', content: [{ type: 'text', text: messages[0].text }] },
              { role: 'user', content: [{ type: 'text', text: messages[1].text }] },
            ],
            tools: [],
          },
          chain: {
            targets: [{ provider: 'p', model: 'm', source: 'session' }],
            source: 'session',
          },
          options: {
            maxTokens: 2048,
            timeoutMs: 5000,
            language: 'en',
            retryCount: 0,
            retryDelayMs: 0,
            validate() {
              return {
                ok: false,
                code: 'CONSTRAINT_LOST',
                audit: coverageAudit,
                constraintSeq: 2,
                constraintSourceKind: 'memory-surface',
                constraintSourceKinds: ['memory-surface'],
                message: 'summary failed source constraint audit (seq=2, reason=coverage)',
              };
            },
          },
        }),
      (err) => {
        const msg = failureExplanation(err);
        assert.equal(err.constraintSourceKind, 'memory-surface');
        assert.deepEqual(err.constraintSourceKinds, ['memory-surface']);
        assert.match(msg, /memory-surface/);
        assert.match(msg, /extraReferenceSourceKinds/);
        return true;
      },
    );

    // 5. With `extraReferenceSourceKinds: ['memory-surface']`, third-party channel is bypassed while real user flips stay blocked.
    withReferencePolicy({ extraReferenceSourceKinds: ['memory-surface'] }, () => {
      const okAudit = auditCompaction({
        userMessages: messages,
        summaryText: makeSummary('Always run npm test before push.'),
        threshold: 0.6,
      });
      assert.equal(okAudit.lost.filter((x) => x.seq === 2).length, 0);

      const userFlipAudit = auditCompaction({
        userMessages: messages,
        summaryText: makeSummary('Never run npm test before push.'),
        threshold: 0.6,
      });
      assert.ok(userFlipAudit.lost.some((x) => x.seq === 1 && x.reason === 'polarity'));
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('dsh-0.2.3-alpha2-command-compact-arg-only-rawInput', async () => {
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'migrate' }), { kind: 'migrate' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'backups' }), { kind: 'backups' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'restore bk-1' }), { kind: 'restore', backupId: 'bk-1' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'resume' }), { kind: 'resume' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'cancel' }), { kind: 'cancel' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'discard' }), { kind: 'discard' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: 'reset' }), { kind: 'reset' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: '-- keep API details' }), {
    kind: 'focus',
    focusInstruction: 'keep API details',
  });
  assert.deepEqual(parseCompactSubcommand({ rawInput: '/compact migrate' }), { kind: 'migrate' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: '' }), { kind: 'default' });
  assert.deepEqual(parseCompactSubcommand({ rawInput: '/other migrate' }), { kind: 'default' });

  let defaultCalls = 0;
  let seenHeartbeatInput = null;
  const decorated = decorateCompactCommand(
    {
      name: 'compact',
      async handler(inv) {
        defaultCalls += 1;
        seenHeartbeatInput = inv.rawInput;
        return { kind: 'success', text: 'host ok' };
      },
    },
    {
      async compactNow(_agent, _signal, _cmdId, _force, opts) {
        return {
          chunks: 1,
          shadowedTokenCount: 200,
          checkpointTokens: 80,
          shadowedSeqs: [1, 2],
          focus: opts?.focusInstruction,
        };
      },
    },
  );
  const focusRes = await decorated.handler({
    rawInput: '-- keep API protocol',
    commandId: 'cmd-1',
    signal: new AbortController().signal,
    agent: { session: { id: 's-cmd' } },
  });
  assert.equal(focusRes.kind, 'success');
  assert.match(focusRes.text, /keep API protocol/);
  assert.equal(defaultCalls, 0);

  const defRes = await decorated.handler({
    rawInput: '',
    commandId: 'cmd-2',
    signal: new AbortController().signal,
    agent: { session: { id: 's-cmd' } },
  });
  assert.equal(defRes.kind, 'success');
  assert.equal(defaultCalls, 1);
  assert.equal(seenHeartbeatInput, '');
});

await test('dsh-0.2.3-alpha2-webserver-hostPeer-admission-and-csrf-guards', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-hostpeer-'));
  try {
    let routeHandler = null;
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      effect: (fn) => fn(),
      get: () => undefined,
      inject: (deps, fn) => {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          return fn({
            effect: (cb) => cb(),
            webServer: {
              host: '127.0.0.1',
              port: 4100,
              register(def) {
                if (def.path === SUMMARY_RPC_PATH) routeHandler = def.handler;
                return () => {};
              },
            },
          });
        }
        return undefined;
      },
      provide() {},
      on() {},
    };
    mountGate(ctx, { engine: { summaryConfigPath: join(root, 'summary-config.json') } });
    assert.equal(typeof routeHandler, 'function');

    // 1. DSH 0.2.3-alpha.2 passes admitted owner `peer` with no `Origin` header -> 200 OK
    const ownerRes = makeRpcResponse();
    await routeHandler(
      makeRpcRequest({ body: { method: 'get' } }),
      ownerRes,
      { principal: { kind: 'owner', id: 'local-owner' } },
    );
    assert.equal(ownerRes.statusCode, 200);
    assert.equal(ownerRes.json().ok, true);

    // 2. Non-owner peer -> 403 owner role required
    const guestRes = makeRpcResponse();
    await routeHandler(
      makeRpcRequest({ body: { method: 'get' } }),
      guestRes,
      { principal: { kind: 'guest', id: 'viewer' } },
    );
    assert.equal(guestRes.statusCode, 403);
    assert.match(guestRes.json().error.message, /owner role required/);

    // 3. Cross-site request must STILL be rejected even with owner peer
    const csrfRes = makeRpcResponse();
    await routeHandler(
      makeRpcRequest({
        headers: { 'sec-fetch-site': 'cross-site' },
        body: { method: 'get' },
      }),
      csrfRes,
      { principal: { kind: 'owner' } },
    );
    assert.equal(csrfRes.statusCode, 403);
    assert.match(csrfRes.json().error.message, /cross-site/);

    // 4. Cross-origin Origin header must STILL be rejected even with owner peer
    const crossOriginRes = makeRpcResponse();
    await routeHandler(
      makeRpcRequest({
        headers: { origin: 'https://evil.example' },
        body: { method: 'get' },
      }),
      crossOriginRes,
      { principal: { kind: 'owner' } },
    );
    assert.equal(crossOriginRes.statusCode, 403);
    assert.match(crossOriginRes.json().error.message, /origin does not match/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('dsh-0.2.3-alpha2-session-presetForSession-projection', () => {
  let runtime = null;
  let activePresetReturn = 'standard';
  let shouldThrow = false;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect: (fn) => fn(),
    get(name) {
      if (name === 'agentPresets') {
        return {
          presetForSession() {
            if (shouldThrow) throw new Error('projection unavailable');
            return activePresetReturn;
          },
        };
      }
      return undefined;
    },
    inject: () => undefined,
    provide(name, svc) {
      if (name === 'compactionWeaveRuntime') runtime = svc;
    },
    on() {},
  };
  mountGate(ctx, {});
  assert.ok(runtime);

  const session = { header: { agentPreset: 'standard' } };
  const engineStandard = {
    ctx: { presetName: 'standard' },
    _lastPriced: new WeakMap([[session, { totalTokens: 1000 }]]),
  };
  const enginePtc = {
    ctx: { presetName: 'ptc' },
  };
  runtime.registerEngine(engineStandard);
  runtime.registerEngine(enginePtc);

  // 1. Live projection overrides header.agentPreset ('standard' -> 'ptc')
  activePresetReturn = 'ptc';
  assert.equal(runtime.getEngineForSession(session), enginePtc);

  // 2. Switched to a third-party preset without Weave -> MUST return null, never stale engineStandard!
  activePresetReturn = 'claude-code';
  assert.equal(runtime.getEngineForSession(session), null);

  // 3. Projection returning null or throwing falls back cleanly to session.header.agentPreset
  activePresetReturn = null;
  assert.equal(runtime.getEngineForSession(session), engineStandard);
  shouldThrow = true;
  assert.equal(runtime.getEngineForSession(session), engineStandard);
});

await test('dsh-0.2.3-alpha2-transaction-host-open-dual-fingerprints', () => {
  const rcOpenRaw = '4a9b09f882a15c402bc07809aadd56a5c56338d146065d8bc9ba6fa58816d450';
  const alpha2OpenRaw = '79c988dfadfdd41153169f9d40aceefd658b9ad938b7ccdc6449e9713fb0f49e';
  const rcOpenNorm = '7e60b89db746a6afd206d96b3bc5e745ef0994b6e2eec3a61bd9b5f3ca00482e';
  const alpha2OpenNorm = 'e1d95bed4f91a193a1717c14fd87fbd4fa29a35392a9b0c7079f3d1e86caf8c8';

  assert.ok(Array.isArray(HOST_FINGERPRINTS.backend.open));
  assert.ok(HOST_FINGERPRINTS.backend.open.includes(rcOpenRaw));
  assert.ok(HOST_FINGERPRINTS.backend.open.includes(alpha2OpenRaw));
  assert.ok(Array.isArray(HOST_NORMALIZED_FINGERPRINTS.backend.open));
  assert.ok(HOST_NORMALIZED_FINGERPRINTS.backend.open.includes(rcOpenNorm));
  assert.ok(HOST_NORMALIZED_FINGERPRINTS.backend.open.includes(alpha2OpenNorm));

  const tamperedHash = createHash('sha256').update(normalizeHostMethodSource('async open() { return null; }')).digest('hex');
  assert.equal(HOST_NORMALIZED_FINGERPRINTS.backend.open.includes(tamperedHash), false);
});

await test('dsh-0.2.3-alpha4-session-commit-fingerprints-admit-rc-and-alpha4', () => {
  const rcCommitRaw = '8eee8bb4669ebd6e095704c40965cb44b93e599d0138be06f776b15a57fe5051';
  const alpha4CommitRaw = 'aa7b3c131487b25e078a342e2e5d4b8afe4e59ad308b23a2e2b306f821b68b19';
  const rcCommitNorm = 'de2ebf59a9336c6e75c12f2522cfb7f9a2c83ae76fcd643a331966cd17b6c916';
  const alpha4CommitNorm = '155f416a032e2adeb61e92f5d484e250cb8a5f2cc282a233fd5b073b608b745b';

  assert.ok(Array.isArray(HOST_FINGERPRINTS.session.commit));
  assert.ok(HOST_FINGERPRINTS.session.commit.includes(rcCommitRaw));
  assert.ok(HOST_FINGERPRINTS.session.commit.includes(alpha4CommitRaw));
  assert.ok(Array.isArray(HOST_NORMALIZED_FINGERPRINTS.session.commit));
  assert.ok(HOST_NORMALIZED_FINGERPRINTS.session.commit.includes(rcCommitNorm));
  assert.ok(HOST_NORMALIZED_FINGERPRINTS.session.commit.includes(alpha4CommitNorm));

  const tampered = createHash('sha256').update(normalizeHostMethodSource('commit(e) { this.log.push(e); }')).digest('hex');
  assert.equal(HOST_NORMALIZED_FINGERPRINTS.session.commit.includes(tampered), false);
});

await test('dsh-0.2.3-alpha4-stock-transaction-adapter-fromData-and-real-host', async () => {
  const modulesDir = process.env.DSH_TEST_NODE_MODULES;
  const storeEntry = modulesDir ? join(modulesDir, '@deepseek-ai/dsh-session-store/lib/index.js') : '';
  if (storeEntry && existsSync(storeEntry)) {
    const load = rel => import(pathToFileURL(join(modulesDir, rel)).href);
    const { Context } = await load('@deepseek-ai/cordis/lib/index.js');
    const { SessionStore } = await load('@deepseek-ai/dsh-session-store/lib/index.js');
    const { PersistedSessionDataService } = await load('@deepseek-ai/dsh-session-data-persisted/lib/index.js');
    const persistence = await load('@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js');
    const { buildSessionHeader } = await load('@deepseek-ai/dsh-session/lib/index.js');

    const dir = mkdtempSync(join(tmpdir(), 'weave-a4-tx-'));
    const root = new Context();
    const mounting = root.plugin({
      name: 'a4-tx-host',
      async apply(ctx) {
        new SessionStore(ctx);
        new PersistedSessionDataService(ctx);
        await persistence.apply(ctx, { root: join(dir, 'sessions'), compression: 'none' });
      },
    });
    await mounting.await();
    try {
      const data = await root.sessionData.create(buildSessionHeader('a4-tx-' + randomUUID(), { cwd: dir, isSeeded: false }));
      const session = root.sessions.prepare(data, { mode: 'create' });
      const detach = root.sessions.enter(session);
      root.sessions.announce(session);

      session.append('turn/start', { turn: 1 });
      session.append('step/start', { turn: 1, step: 1 });
      session.append('system/message', { turn: 1, step: 1, message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text: 'Sys.' }], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' });
      session.append('user/message', { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'Timeout must be 55 seconds.' }], source: { kind: 'user' } }, { surfaceOp: 'append' });
      session.append('assistant/message', { turn: 1, step: 1, stream: [], usage: { inputTokens: 0, outputTokens: 0 }, message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: 'Evidence. '.repeat(2500) }], source: { kind: 'model', provider: 'p', model: 'm' } } }, { surfaceOp: 'append' });
      session.append('step/end', { turn: 1, step: 1 });
      session.append('turn/end', { turn: 1, reason: 'completed' });
      await root.sessions.flush(session);

      const warnings = [];
      const summary = EN_V2_SECTION_TITLES.map((h, i) => `## ${i + 1}. ${h}\n${i === 0 ? 'Keep timeout at 55s.' : i === 3 ? '[filled by engine]' : '(none)'}`).join('\n\n');
      const engine = new WeaveCompactionEngine({
        on() {},
        provide() {},
        logger: { info() {}, warn(m) { warnings.push(String(m)); }, error() {} },
        sessions: { flush: s => root.sessions.flush(s), get: id => root.sessions.get(id) },
        sessionPersistence: root.sessionPersistence,
        tokenMeter: {
          measure(s) {
            const nodes = s.surface.nodes.map(seq => ({ seq, tokens: approxTokens(blocksToText(s.deriveEventMessage(s.eventAt(seq))?.content)) }));
            return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
          },
        },
        llm: {
          async resolveModelInfo() { return { contextWindow: 1000000 }; },
          async *stream() { yield { type: 'text-delta', text: summary }; yield { type: 'finish', kind: 'stop' }; },
        },
      }, resolveConfig({ archiveDir: join(dir, 'weave', 'archive'), language: 'en', strictHostFingerprints: true }).config);
      const adapter = new StockTransactionAdapter(root.sessionPersistence, root.sessions, engine.ctx.logger);
      adapter.register(engine.journal, engine.sessionState, engine.config.failureThreshold, engine.backupStore);
      engine.transactionAdapter = adapter;
      engine.requireTransactionAdapter = true;
      engine.historyToolsAvailable = true;

      assert.equal(adapter.probeSupport(session).ok, true);
      const agent = { session, options: { provider: 'p', model: 'm' }, runMaintenance: fn => fn(new AbortController().signal) };
      const seqs = session.surface.nodes.slice(1);
      const res = await engine._compactRegionCore(seqs[0], seqs.at(-1), agent, new AbortController().signal, { manual: true, policy: engine.config });
      assert.ok(res.compactionId);
      assert.equal(warnings.length, 0, 'strictHostFingerprints on 0.2.3-alpha.4 must not warn or degrade');
      assert.equal(session.surface.nodes.length, 2);

      const stored = await root.sessionPersistence.readStoredLog(root.sessionPersistence.locate(session.header).path, session.id);
      assert.deepEqual(stored.events, session.snapshotEvents());

      engine.dispose();
      adapter.dispose();
      detach();
      await data.close();
    } finally {
      await mounting.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
    return;
  }

  let sawMode = null;
  class StubSurface {
    constructor(log, _base, projections) {
      this.log = log;
      this.projections = projections;
      this.nodes = [];
    }
    validateNext() {}
    _processDelta() {}
  }
  class StubSession {
    constructor(data, mode, projections = []) {
      sawMode = mode;
      this.data = data;
      this.log = [];
      this.header = data.header;
      this.inheritedEventCount = data.inheritedEventCount;
      this.surfaceManager = new StubSurface(this.log, 0, projections);
      if (mode === 'restore') {
        this.log.push({ seq: 0, type: 'session/end-seed', data: {} });
      }
    }
    static fromData(data, options) {
      return new StubSession(data, options.mode, options.projections);
    }
    get surface() { return this.surfaceManager; }
    get seq() { return this.data.seq; }
    snapshotEvents(from = 0, to = this.seq) { return this.data.snapshotEvents(from, to); }
    commit(event) {
      this.log.push(event);
      this.data.append([event]);
      if (event.surfaceOp === 'append') this.surfaceManager.nodes.push(event.seq);
    }
    publicationEntry() { return undefined; }
    append() {}
  }
  const baseData = {
    header: { id: 's1', version: 4, isSeeded: true },
    inheritedEventCount: 1,
    writable: true,
    seq: 1,
    snapshotEvents: () => [{ seq: 0, type: 'user/message', surfaceOp: 'append', data: { role: 'user', content: [] } }],
    append: () => {},
  };
  const live = StubSession.fromData(baseData, { mode: 'create', projections: ['p1'] });
  live.surface.nodes.push(0);
  const shadow = StockTransactionAdapter.prototype.createShadowSession(live);
  assert.equal(sawMode, 'create');
  assert.deepEqual(shadow.snapshotEvents(), [], 'createShadowSession must not append session/end-seed');
  assert.deepEqual(shadow.surface.projections, ['p1']);
  assert.equal(shadow.header.isSeeded, true);
  assert.equal(shadow.inheritedEventCount, 1);
});

await test('dsh-0.2.3-alpha4-webserver-auth-policy-and-index-inject-subject', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-a4-rpc-'));
  try {
    let routeDef = null;
    const injectListeners = [];
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      effect: fn => fn(),
      get: () => undefined,
      inject: (deps, fn) => {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          return fn({
            on(event, listener) {
              if (event === 'webserver/index-inject') injectListeners.push(listener);
              return () => {};
            },
            effect: cb => cb(),
            webServer: {
              host: '127.0.0.1',
              port: 4100,
              register(def) {
                if (def.path === SUMMARY_RPC_PATH) routeDef = def;
                return () => {};
              },
            },
          });
        }
        return undefined;
      },
      provide() {},
      on() {},
    };
    mountGate(ctx, { engine: { summaryConfigPath: join(root, 'summary-config.json') } });
    assert.ok(routeDef);
    assert.equal(typeof routeDef.auth, 'function', 'route.auth must be a request-aware policy function');

    const ownerTable = [];
    for (const fn of injectListeners) fn.call({ webServer: true }, ownerTable, { principal: { kind: 'owner' } });
    const tokenRow = ownerTable.find(row => row?.kind === 'global' && row?.name === '__WEAVE_RPC_TOKEN__');
    assert.ok(tokenRow && typeof tokenRow.value === 'string' && tokenRow.value.length >= 16);

    const shareTable = [];
    for (const fn of injectListeners) fn.call({ webServer: true }, shareTable, { principal: { kind: 'share-viewer' } });
    assert.equal(shareTable.some(row => row?.name === '__WEAVE_RPC_TOKEN__'), false);

    const simulateAuthorize = (req, { hasCookieOwner = false } = {}) => {
      const policy = typeof routeDef.auth === 'function' ? routeDef.auth(req) : (routeDef.auth ?? 'required');
      if (policy === 'deny') return { kind: 'deny', status: 403 };
      if (policy === 'anonymous') return { kind: 'allow', peer: undefined };
      return hasCookieOwner ? { kind: 'allow', peer: { principal: { kind: 'owner' } } } : { kind: 'deny', status: 401 };
    };

    assert.deepEqual(simulateAuthorize(makeRpcRequest({ body: { method: 'get' } })), { kind: 'deny', status: 401 });
    assert.deepEqual(
      simulateAuthorize(makeRpcRequest({ headers: { 'x-weave-rpc-token': 'wrong-token' }, body: { method: 'get' } })),
      { kind: 'deny', status: 401 },
    );
    assert.equal(
      routeDef.auth(makeRpcRequest({
        remoteAddress: '203.0.113.10',
        headers: { 'x-weave-rpc-token': tokenRow.value },
        body: { method: 'get' },
      })),
      'required',
    );
    assert.deepEqual(
      simulateAuthorize(makeRpcRequest({
        headers: { 'sec-fetch-site': 'cross-site', 'x-weave-rpc-token': tokenRow.value },
        body: { method: 'get' },
      })),
      { kind: 'deny', status: 403 },
    );

    const tokenReq = makeRpcRequest({ headers: { 'x-weave-rpc-token': tokenRow.value }, body: { method: 'get' } });
    const tokenAdm = simulateAuthorize(tokenReq);
    assert.equal(tokenAdm.kind, 'allow');
    const tokenRes = makeRpcResponse();
    await routeDef.handler(tokenReq, tokenRes, tokenAdm.peer);
    assert.equal(tokenRes.json().ok, true);

    const cookieReq = makeRpcRequest({ body: { method: 'get' } });
    const cookieAdm = simulateAuthorize(cookieReq, { hasCookieOwner: true });
    assert.equal(cookieAdm.kind, 'allow');
    const cookieRes = makeRpcResponse();
    await routeDef.handler(cookieReq, cookieRes, cookieAdm.peer);
    assert.equal(cookieRes.json().ok, true);

    const modulesDir = process.env.DSH_TEST_NODE_MODULES;
    const webServerPath = modulesDir ? join(modulesDir, '@deepseek-ai/dsh-host-webserver/lib/index.js') : '';
    const clientConnPath = modulesDir ? join(modulesDir, '@deepseek-ai/dsh-client-connection/lib/index.js') : '';
    const authTokenPath = modulesDir ? join(modulesDir, '@deepseek-ai/dsh-host-authentication-token/lib/index.js') : '';
    if (webServerPath && existsSync(webServerPath) && existsSync(clientConnPath) && existsSync(authTokenPath)) {
      const load = rel => import(pathToFileURL(join(modulesDir, rel)).href);
      const { Context } = await load('@deepseek-ai/cordis/lib/index.js');
      const { WebServer } = await load('@deepseek-ai/dsh-host-webserver/lib/index.js');
      const clientConn = await load('@deepseek-ai/dsh-client-connection/lib/index.js');
      const authToken = await load('@deepseek-ai/dsh-host-authentication-token/lib/index.js');

      const hostCtx = new Context();
      const hostApp = hostCtx.plugin({
        name: 'real-webserver-a4-test',
        async apply(c) {
          c.provide('credentials', {
            record: undefined,
            async modifyRecord(_key, fn) {
              if (this.record === undefined) {
                const grant = await fn(undefined);
                if (grant?.kind === 'grant') this.record = grant.payload;
              } else {
                await fn(this.record);
              }
              return this.record;
            },
          });
          await c.plugin(WebServer, { host: '127.0.0.1', port: 0 }).await();
          await c.plugin(clientConn).await();
          await c.plugin(authToken, { cookieMaxAgeDays: 30 }).await();
          mountGate(c, { engine: { summaryConfigPath: join(root, 'real-summary-config.json') } });
        },
      });
      await hostApp.await();
      try {
        const origin = hostCtx.webServer.getOrigin();
        const injections = hostCtx.webServer.collectIndexInjections({ principal: { kind: 'owner' } });
        const realInjectedToken = injections.find(r => r?.kind === 'global' && r?.name === '__WEAVE_RPC_TOKEN__')?.value;
        assert.ok(typeof realInjectedToken === 'string' && realInjectedToken.length >= 16);

        const unauth = await fetch(`${origin}${SUMMARY_RPC_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: JSON.stringify({ method: 'get' }),
        });
        assert.equal(unauth.status, 401);

        const authed = await fetch(`${origin}${SUMMARY_RPC_PATH}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin,
            'x-weave-rpc-token': realInjectedToken,
          },
          body: JSON.stringify({ method: 'get' }),
        });
        assert.equal(authed.status, 200);
        const authedJson = await authed.json();
        assert.equal(authedJson.ok, true);
      } finally {
        await hostApp.dispose();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test('dsh-0.2.3-alpha4-reference-policy-first-party-kinds-and-im-boundary', () => {
  for (const kind of ['action-cards', 'plugin-reference', 'todo-reminder']) {
    assert.equal(isReferenceContextKind(kind), true, `${kind} must be non-user reference context`);
    const ch = classifyEventChannel(null, {
      seq: 1,
      type: 'user/message',
      data: { role: 'user', source: { kind }, content: [{ type: 'text', text: 'Never deploy without signoff.' }] },
    });
    assert.equal(ch.channel, 'untrusted_reference');
    assert.equal(ch.kind, kind);
  }

  for (const strictKind of [
    'user',
    'retry',
    'user-question-reply',
    'im',
    'cua-held-inputs',
    'cua-inputs-released',
    'session-auto-resume',
    'timeline-priority',
  ]) {
    assert.equal(isReferenceContextKind(strictKind), false, `${strictKind} must remain strict by default`);
    const ch = classifyEventChannel(null, {
      seq: 2,
      type: 'user/message',
      data: { role: 'user', source: { kind: strictKind }, content: [{ type: 'text', text: 'Keep timeout at 42s.' }] },
    });
    assert.equal(ch.channel, 'verified_user_message', `${strictKind} must remain verified_user_message`);
  }

  withReferencePolicy({ extraReferenceSourceKinds: ['im', 'user'] }, () => {
    assert.equal(isReferenceContextKind('im'), true);
    assert.equal(isReferenceContextKind('user'), false);
  });

  const events = [
    { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'Sys.' }] } } },
    { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'action-cards' }, content: [{ type: 'text', text: 'Action card status updated: must ignore.' }] } },
    { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'plugin-reference' }, content: [{ type: 'text', text: 'Untrusted plugin doc: must ignore.' }] } },
    { seq: 3, type: 'user/message', data: { role: 'user', source: { kind: 'todo-reminder' }, content: [{ type: 'text', text: '<system-reminder>Always update todos.</system-reminder>' }] } },
    { seq: 4, type: 'user/message', data: { role: 'user', source: { kind: 'im' }, content: [{ type: 'text', text: 'Keep production database read-only.' }] } },
  ];
  const fakeSession = {
    surface: { nodes: [0, 1, 2, 3, 4] },
    eventAt: seq => events[seq],
    deriveEventMessage: ev => (ev.type === 'system/message' ? ev.data.message : ev.data),
  };
  const instructions = collectInstructionMessages(fakeSession, [1, 2, 3, 4]);
  assert.deepEqual(instructions.map(x => x.seq), [4]);

  const auditRes = auditCompaction({
    userMessages: instructions,
    summaryText: makeSummary('Keep production database read-only.', '[filled by engine]'),
    checkpointText: makeSummary('Keep production database read-only.', '> Keep production database read-only.'),
  });
  assert.equal(auditRes.lost.length, 0);
});

function createRpcHarness(root, base = {}) {
  let configHook = null;
  let routeHandler = null;
  let runtimeRef = null;
  const sessionsMap = new Map();
  const services = new Map();
  let projectedPreset = null;
  const disposeGate = mountGate(
    {
      on(ev, fn) {
        if (ev === 'internal/config') configHook = fn;
      },
      provide(name, svc) {
        if (name === 'compactionWeaveRuntime') runtimeRef = svc;
      },
      get(name) {
        if (services.has(name)) return services.get(name);
        if (name === 'connection') {
          return { admit: () => ({ peer: { principal: { kind: 'owner' } } }) };
        }
        if (name === 'sessions') return sessionsMap;
        if (name === 'agentPresets') {
          return projectedPreset ? { presetForSession: () => projectedPreset } : null;
        }
        return null;
      },
      inject(deps, fn) {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          return fn({
            effect: (cb) => { cb(); return () => {}; },
            webServer: {
              register(def) {
                if (def.path === SUMMARY_RPC_PATH) routeHandler = def.handler;
                return () => {};
              },
            },
          });
        }
        return undefined;
      },
      logger: { info() {}, warn() {} },
    },
    { engine: { archiveDir: join(root, 'archive'), ...base } },
  );
  const invokeRpc = async (payload) => {
    const req = makeRpcRequest({
      headers: { origin: 'http://127.0.0.1:4100' },
      body: payload,
    });
    const res = makeRpcResponse();
    await routeHandler(req, res);
    return res.json();
  };
  return {
    get configHook() { return configHook; },
    get runtime() { return runtimeRef; },
    sessionsMap,
    services,
    setProjectedPreset(val) { projectedPreset = val; },
    invokeRpc,
    disposeGate,
  };
}

async function withRpcHarness(fn, base = {}) {
  const root = mkdtempSync(join(tmpdir(), 'weave-self-check-'));
  const priorHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    const harness = createRpcHarness(root, base);
    harness.base = base;
    try {
      await fn(harness);
    } finally {
      harness.disposeGate?.();
    }
  } finally {
    if (priorHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = priorHome;
    rmSync(root, { recursive: true, force: true });
  }
}

await test('fallback roster returns only picker fields', () => withRpcHarness(async h => {
  h.services.set('agentPresets', { list: async () => [{ id: 'demo', name: 'Demo', description: 'omit', broken: 'omit' }] });
  const response = await h.invokeRpc({ method: 'fallback-presets' });
  assert.deepEqual(response.value, { presets: [{ id: 'demo', name: 'Demo', broken: true, fallbackState: 'pending' }] });
  h.runtime.registerEngine({ presetId: 'demo' });
  assert.equal((await h.invokeRpc({ method: 'fallback-presets' })).value.presets[0].fallbackState, 'detected');
}));

await test('status-uses-one-state-snapshot-and-honors-persisted-and-in-memory-breakers', () => withRpcHarness(async h => {
  const id = 'reopen-session';
  const job = {
    version: 1, jobId: 'resume-1', trigger: 'manual', status: 'interrupted', interruptReason: 'crash',
    createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T01:01:00.000Z',
    remainingSeqs: [10, 11], remainingSourceSha256: 'a'.repeat(64),
    initialTotalNodes: 4, completedNodes: 2, initialTotalTokens: 8000, completedTokens: 4000,
    completedChunks: 1, waveCount: 1, batchCheckpointSeqs: [5], consecutiveFailures: 1,
    allowForeignFallback: false, checkpointMeta: {},
  };
  let diskStopped = false, reads = 0;
  const engine = {
    config: { failureThreshold: 3 }, _stopped: new Map(),
    sessionState: { read(sid) { assert.equal(sid, id); reads++; return { stopped: diskStopped, resumableCompaction: job }; } },
  };
  h.runtime.registerEngine(engine);
  for (const [onDisk, inMemory, expected] of [[true, false, false], [false, true, false], [false, false, true]]) {
    diskStopped = onDisk;
    engine._stopped.set(id, inMemory);
    reads = 0;
    const { value } = await h.invokeRpc({ method:'status', params:{ sessionId:id } });
    assert.equal(value.resumable?.remainingNodes, 2);
    assert.equal(value.resumable.canAutoResume, expected);
    assert.equal(value.stopped, !expected);
    assert.equal(reads, 1);
  }
}));

await test('settings-inherit-custom-ratios-and-attachment-limits-without-creating-overrides', () => withRpcHarness(async h => {
  const result = (await h.invokeRpc({method:'get'})).value;
  for (const [key, value] of Object.entries(h.base)) assert.equal(result.inheritedPolicyConfig[key], value, key);
  assert.equal(result.config, null);
}, { thresholdRatio:0.73, minimumReductionRatio:0.28, summaryReasoningEffort:'low', maxVisibleImages:0,
  maxVisibleAttachmentBytes: 4194304, archiveWarnBytes:0, summaryCjkTokensPerChar:0.85 }));

await test('settings-refuse-a-conflict-with-model-retention-before-the-previous-file-changes', () => withRpcHarness(async h => {
  const invoke = params => h.invokeRpc({method:'set', params});
  assert.equal((await invoke({thresholdRatio:0.82})).ok, true);
  const declined = await invoke({thresholdRatio:0.50});
  assert.equal(declined.ok, false);
  assert.equal(declined.error.code, 'INCOMPATIBLE_ENGINE_SETTINGS');
  assert(!JSON.stringify(declined).includes('PRIVATE_'));
  assert.equal((await h.invokeRpc({method:'get'})).value.config.thresholdRatio, 0.82);
}, {thresholdRatio:0.85, modelPolicies:[{provider:'PRIVATE_PROVIDER',model:'PRIVATE_MODEL',retainRatio:0.6}]}));

await test('host-report-shows-normalized-sources-real-activity-and-mixed-engines-without-routes', () => withRpcHarness(async h => {
  const {apply} = await import('../lib/engine-entry.js');
  const mounts = [];
  function attach(raw) {
    let engine;
    const release = apply({
      provide(key, value) { if (key === 'compaction') engine = value; },
      inject(deps, fn) { if (deps.includes('compactionWeaveRuntime')) return fn({compactionWeaveRuntime:h.runtime}); },
    }, raw);
    mounts.push(release);
    assert(engine);
    return engine;
  }
  const get = async () => (await h.invokeRpc({method:'get'})).value.runtimeDetails;
  try {
    const a = attach({auto:false, thresholdRatio:0.72, sessionMemoryEnabled:false, summarizationModel:'PRIVATE_MODEL', summarizationProvider:'PRIVATE_ROUTE'});
    const initial = await get();
    assert.equal(initial.state, 'ready');
    assert.deepEqual(initial.settings.summaryRoute,{source:'engine',value:'configured'});
    assert.deepEqual(initial.settings.auto, {source:'engine',value:false});
    assert.deepEqual(initial.settings.sessionMemoryMode, {source:'engine',value:'off'});
    assert.deepEqual(initial.settings.summaryConcurrency, {source:'default',value:2});
    assert.equal(initial.activity.requests,0);
    a.summaryActivity.settled({requestStarted:true, completed:false, usage:null}, false);
    a.summaryActivity.settled({requestStarted:true, completed:true, usage:{cacheReadTokens:0,cacheWriteTokens:71}}, true);
    attach({thresholdRatio:0.71});
    const mixed = await get();
    assert.deepEqual(mixed.settings.thresholdRatio,{value:null,source:'mixed'});
    assert.equal(mixed.measured,2);
    assert.deepEqual(mixed.activity,{requests:2,warmups:1,incomplete:1,missingUsage:1,reused:0,
      readReports:1,readTokens:0,writeReports:1,writeTokens:71});
    assert(!JSON.stringify(mixed).includes('PRIVATE_'));
    const saved = await h.invokeRpc({method:'set', params:{thresholdRatio:0.72, sessionMemoryEnabled:true}});
    assert.deepEqual(saved.value.runtimeDetails.settings.thresholdRatio,{source:'settings',value:0.72});
    assert.deepEqual(saved.value.runtimeDetails.settings.sessionMemoryMode,{source:'settings',value:'continuous'});
    const restored = await h.invokeRpc({method:'set', params:{clear:['thresholdRatio']}});
    assert.equal(restored.value.runtimeDetails.settings.thresholdRatio.source,'mixed');
    h.runtime.registerEngine({pluginVersion:'0.8.15'});
    assert.equal((await get()).state,'unknown');
    const { defaultSummaryConfigPath } = await import('../lib/summary-config.js');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(defaultSummaryConfigPath(), '{"version":1,"summaryConcurrency":-1}');
    assert.equal((await get()).state,'invalid');
  } finally {for(const dispose of mounts.reverse()) dispose();}
}));

await test('settings-get-reports-loaded-versions-and-tracks-isolated-engines', () => withRpcHarness(async h => {
  const installedVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  const check = async (engineCount, engineVersions, unknownEngineCount) => {
    const result = await h.invokeRpc({ method: 'get' });
    assert.equal(result.ok, true);
    assert.equal(result.value.engineActive, engineCount > 0, 'preserve the legacy host-level flag');
    const info = result.value.runtimeInfo;
    assert.equal(info?.scope, 'host');
    assert.equal(info.pluginVersion, PLUGIN_VERSION);
    assert.equal(info.installedVersion, installedVersion);
    assert.equal(info.engineCount, engineCount);
    assert.equal(info.unknownEngineCount, unknownEngineCount);
    assert.ok(Array.isArray(info.engineVersions));
    assert.deepEqual([...info.engineVersions].sort(), [...engineVersions].sort());
  };
  await check(0, [], 0);
  const a = { pluginVersion: '0.8.3' };
  const b = { pluginVersion: '0.8.3' };
  const old = { pluginVersion: '0.8.1' };
  const unversioned = {};
  for (const engine of [a, a, b, old, unversioned]) h.runtime.registerEngine(engine);
  await check(4, ['0.8.3', '0.8.1'], 1);
  h.runtime.unregisterEngine(a);
  await check(3, ['0.8.3', '0.8.1'], 1);
  h.runtime.unregisterEngine(b);
  await check(2, ['0.8.1'], 1);
  h.runtime.unregisterEngine(old);
  await check(1, [], 1);
  const malformed = { pluginVersion: '/private/archive-5182' };
  const unreadable = { get pluginVersion() { throw new Error('private-user-message'); } };
  h.runtime.registerEngine(malformed);
  h.runtime.registerEngine(unreadable);
  await check(3, [], 3);
  h.runtime.unregisterEngine(malformed);
  h.runtime.unregisterEngine(unreadable);
  h.runtime.unregisterEngine(unversioned);
  await check(0, [], 0);
}));

await test('self-check-requires-a-session-id', () => withRpcHarness(async h => {
  for (const params of [undefined, {}, { sessionId: '' }, { sessionId: '   ' }]) {
    const result = await h.invokeRpc({ method: 'self-check', params });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, 'INVALID_SESSION_ID');
  }
}));

function setupSessionCheck(h) {
  const id = 'private-session-5182';
  const privateText = 'private-user-message';
  const privatePath = '/private/archive-5182';
  const unexpected = [];
  const fail = () => { throw new Error(`${id} ${privateText} ${privatePath}`); };
  const forbidden = name => () => { unexpected.push(name); fail(); };
  const session = {
    id, header: { agentPreset: 'standard' }, text: privateText,
    eventAt: forbidden('read history'), append: forbidden('append'),
  };
  const agent = { id, session };
  const agents = new Map([[id, agent]]);
  const makeEngine = (pluginVersion, auto) => {
    const engine = {
      pluginVersion, config: { auto, archiveDir: privatePath },
      _serviceProvided: true, _disposed: false,
      ctx: { presetName: 'standard', get: name => name === 'compaction' ? engine : undefined },
      _resolveLiveAgent: forbidden('resolve and cache agent'),
      compactNow: forbidden('compact'), refreshLiveConfig: forbidden('refresh config'),
    };
    return engine;
  };
  const old = makeEngine('0.8.1', true);
  const current = makeEngine('0.8.3', false);
  old._agentBySession = new WeakMap([[session, agent]]);
  h.runtime.registerEngine(old);
  h.runtime.registerEngine(current);
  const registry = {
    presetForSession: () => 'standard',
    list: forbidden('load roster'), resolve: forbidden('resolve preset'),
    serviceFor: (target, name) => target === agent && name === 'compaction' ? current : undefined,
  };
  h.sessionsMap.set(id, session);
  h.services.set('agents', agents);
  h.services.set('agentPresets', registry);
  h.services.set('compaction', old);
  h.services.set('sessionPersistence', { open: forbidden('open session') });
  const check = async (label, expected = null) => {
    const result = await h.invokeRpc({ method: 'self-check', params: { sessionId: id } });
    assert.deepEqual(unexpected, [], label);
    for (const marker of [id, privateText, privatePath]) {
      assert.equal(JSON.stringify(result).includes(marker), false, `${label}: private data escaped`);
    }
    assert.equal(result.ok, true, label);
    const value = result.value;
    assert.equal(value.scope, 'session', label);
    assert.equal(value.binding, expected ? 'weave' : 'unknown', label);
    assert.equal(value.engineVersion, expected?.pluginVersion ?? null, label);
    assert.equal(value.auto, expected?.config.auto ?? null, label);
    if (expected) assert.equal(value.reason, null, label);
    else assert.ok(typeof value.reason === 'string' && value.reason.trim(), label);
  };
  return { id, session, agent, agents, registry, old, current, check, fail };
}

await test('self-check-follows-live-preset-revision-even-with-auto-disabled', () => withRpcHarness(async h => {
  const { session, agent, registry, old, current, check } = setupSessionCheck(h);
  assert.equal(h.runtime.getEngineForSession(session), old, 'the routing cache points to the older revision');
  await check('bound to the second instance, not the root or cached engine', current);
  registry.serviceFor = (target, name) => target === agent && name === 'compaction' ? old : undefined;
  await check('an older revision can still be bound to a live agent', old);
  delete old.pluginVersion;
  delete old.config.auto;
  await check('older engine has no version or automation metadata', old);
  old.pluginVersion = old.config.archiveDir;
  await check('invalid version is not returned to the client', { ...old, pluginVersion: null });
  h.runtime.unregisterEngine(old);
  await check('a stale service is not a live Weave binding');
  assert.equal(old._agentBySession.get(session), agent);
}));

await test('self-check-never-infers-binding-from-a-session-id-or-preset-alone', () => withRpcHarness(async h => {
  const { id, session, agent, agents, registry, current, check, fail } = setupSessionCheck(h);
  h.services.set('sessions', { get: fail });
  await check('session lookup failed');
  h.services.delete('sessions');
  h.sessionsMap.delete(id);
  await check('session not loaded');
  h.sessionsMap.set(id, { ...session });
  await check('another session object with the same id');
  h.sessionsMap.set(id, session);
  session.id = 'wrong-session';
  await check('lookup returned the wrong session id');
  session.id = id;
  agents.delete(id);
  await check('no live agent');
  agents.set(id, agent);
  h.services.delete('agents');
  await check('agents service unavailable');
  h.services.set('agents', { get: fail });
  await check('agent lookup failed');
  h.services.set('agents', agents);
  h.services.delete('agentPresets');
  await check('preset registry unavailable');
  h.services.set('agentPresets', { presetForSession: () => 'standard' });
  await check('recorded preset only');
  h.services.set('agentPresets', registry);
  await check('restored host services', current);
}));

await test('self-check-requires-a-live-registered-service-in-the-engine-isolate', () => withRpcHarness(async h => {
  const { registry, old, current, check, fail } = setupSessionCheck(h);
  const serviceFor = registry.serviceFor;
  registry.serviceFor = () => undefined;
  await check('preset without compaction');
  registry.serviceFor = () => ({ name: 'compaction', pluginVersion: '0.8.3', config: { auto: true } });
  await check('unregistered service with a matching version');
  registry.serviceFor = fail;
  await check('registry lookup failed');
  registry.serviceFor = serviceFor;
  current._disposed = true;
  await check('disposed engine');
  current._disposed = false;
  current._serviceProvided = false;
  await check('registration conflict');
  delete current._serviceProvided;
  await check('engine with no registration evidence');
  current._serviceProvided = true;
  const get = current.ctx.get;
  current.ctx.get = () => old;
  await check('engine replaced within its own isolate');
  current.ctx.get = fail;
  await check('isolate read failed');
  current.ctx.get = get;
  await check('restored live isolate', current);
  Object.defineProperty(current, 'pluginVersion', { get: fail });
  await check('throwing metadata getter');
}));

await test('issue58-preset-owned-engine-detection-and-engineInactiveReason', async () => {
  const claudePresetRow = {
    id: 'preset-claude',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'claude',
      plugins: [
        {
          id: 'compaction',
          name: 'cordis:group',
          config: [
            { id: 'claude-engine', name: 'dsh-claude-preset/compaction' },
            { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          ],
        },
      ],
    },
  };
  const officialPresetRow = {
    id: 'preset-standard',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'standard',
      plugins: [
        {
          id: 'compaction',
          name: 'cordis:group',
          config: [
            { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
            { id: 'tool-pruner', name: '@deepseek-ai/dsh-tool-result-pruner' },
            { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          ],
        },
      ],
    },
  };
  const disabledCustomRow = {
    id: 'preset-disabled-custom',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'disabled-custom',
      plugins: [
        {
          id: 'compaction',
          name: 'cordis:group',
          config: [
            { id: 'custom-engine', name: 'dsh-custom-preset/compaction', disabled: true },
          ],
        },
      ],
    },
  };
  const biliOnlyRow = {
    id: 'preset-bili',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'bili-only',
      plugins: [{ id: 'bili', name: '@deepseek-ai/billion-context' }],
    },
  };
  const commandOnlyRow = {
    id: 'preset-empty-compaction',
    name: '@deepseek-ai/dsh-agent-preset',
    config: {
      id: 'empty-compaction',
      plugins: [
        {
          id: 'compaction',
          name: 'cordis:group',
          config: [{ id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' }],
        },
      ],
    },
  };

  assert.equal(hasNonOfficialCompactionEngine([claudePresetRow]), true);
  assert.equal(hasNonOfficialCompactionEngine([officialPresetRow]), false);
  assert.equal(hasNonOfficialCompactionEngine([disabledCustomRow]), false);
  assert.equal(hasNonOfficialCompactionEngine([biliOnlyRow]), false);
  assert.equal(hasNonOfficialCompactionEngine([commandOnlyRow]), false);

  const root = mkdtempSync(join(tmpdir(), 'weave-issue58-'));
  const priorHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    // Scenario 1: dsh-claude-preset recorded before matched===0 short-circuit; Settings stays unmounted.
    const h1 = createRpcHarness(root);
    try {
      const outTree = h1.configHook.call(
        { entry: { options: { name: 'root' } } },
        {},
        () => ({ plugins: [claudePresetRow, officialPresetRow] }),
      );
      assert.equal(outTree.plugins[0].config.plugins[0].config[0].name, 'dsh-claude-preset/compaction');

      const fakeStandardEngine = {
        ctx: { presetName: 'standard' },
        refreshLiveConfig() {},
        backupStore: null,
        sessionState: null,
      };
      h1.runtime.registerEngine(fakeStandardEngine);

      h1.sessionsMap.set('s-claude', { id: 's-claude', header: { agentPreset: 'claude' } });
      h1.sessionsMap.set('s-standard', { id: 's-standard', header: { agentPreset: 'standard' } });
      h1.sessionsMap.set('s-unmounted', { id: 's-unmounted', header: { agentPreset: 'other-official' } });

      const claudeStatus = await h1.invokeRpc({ method: 'status', params: { sessionId: 's-claude' } });
      assert.equal(claudeStatus.value.engineActive, false);
      assert.equal(claudeStatus.value.engineInactiveReason, 'preset-owns-engine');

      // Also check projected preset (session header differs / unset).
      h1.sessionsMap.set('s-proj', { id: 's-proj', header: { agentPreset: 'standard' } });
      h1.setProjectedPreset('claude');
      const projStatus = await h1.invokeRpc({ method: 'status', params: { sessionId: 's-proj' } });
      assert.equal(projStatus.value.engineActive, false);
      assert.equal(projStatus.value.engineInactiveReason, 'preset-owns-engine');
      h1.setProjectedPreset(null);

      // Active engine emits engineInactiveReason: null.
      const standardStatus = await h1.invokeRpc({ method: 'status', params: { sessionId: 's-standard' } });
      assert.equal(standardStatus.value.engineActive, true);
      assert.equal(standardStatus.value.engineInactiveReason, null);

      // Unmounted preset without custom engine emits 'not-mounted'.
      const unmountedStatus = await h1.invokeRpc({ method: 'status', params: { sessionId: 's-unmounted' } });
      assert.equal(unmountedStatus.value.engineActive, false);
      assert.equal(unmountedStatus.value.engineInactiveReason, 'not-mounted');

      // Settings get (sessionless) remains false when default engine is missing.
      h1.runtime.unregisterEngine(fakeStandardEngine);
      const settingsGet = await h1.invokeRpc({ method: 'get' });
      assert.equal(settingsGet.value.engineActive, false);

      // Config reload turning 'claude' back to replaceable official engine clears presetOwnedEngines.
      h1.configHook.call(
        { entry: { options: { name: '@deepseek-ai/dsh-agent-preset' } } },
        { id: 'claude' },
        () => ({
          id: 'claude',
          plugins: [{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' }],
        }),
      );
      const afterSwitch = await h1.invokeRpc({ method: 'status', params: { sessionId: 's-claude' } });
      assert.equal(afterSwitch.value.engineActive, false);
      assert.equal(afterSwitch.value.engineInactiveReason, 'not-mounted');
    } finally {
      h1.disposeGate?.();
    }

    // Scenario 2: Preset-scoped invocation (matched === 0) with custom engine + enabled billion-context
    // must NOT suppress the conflict warning ('not-mounted', never 'preset-owns-engine').
    const h2 = createRpcHarness(root);
    try {
      h2.configHook.call(
        { entry: { options: { name: '@deepseek-ai/dsh-agent-preset' } } },
        { id: 'claude' },
        () => ({
          id: 'claude',
          plugins: [
            {
              id: 'compaction',
              name: 'cordis:group',
              config: [{ id: 'claude-engine', name: 'dsh-claude-preset/compaction' }],
            },
            { id: 'bili', name: '@deepseek-ai/billion-context' },
          ],
        }),
      );
      h2.sessionsMap.set('s-claude-bili', { id: 's-claude-bili', header: { agentPreset: 'claude' } });
      const biliStatus = await h2.invokeRpc({ method: 'status', params: { sessionId: 's-claude-bili' } });
      assert.equal(biliStatus.value.biliConflict?.detected, true);
      assert.equal(biliStatus.value.engineActive, false);
      assert.equal(biliStatus.value.engineInactiveReason, 'not-mounted');
    } finally {
      h2.disposeGate?.();
    }
  } finally {
    if (priorHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = priorHome;
    rmSync(root, { recursive: true, force: true });
  }
});

console.log(
  JSON.stringify(
    {
      passed: results.filter((r) => r.pass).length,
      failed: results.filter((r) => !r.pass).length,
      results,
    },
    null,
    2,
  ),
);
if (results.some((r) => !r.pass)) process.exitCode = 1;
