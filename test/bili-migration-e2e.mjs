import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  apply as mountGate, SUMMARY_RPC_PATH, renameOfficialRows, injectBesideOfficial,
  countEngineRows, hasReplaceableEngine, hasNonOfficialCompactionEngine,
} from '../lib/index.js';
import { findEnabledBiliPluginRows } from '../lib/bili-conflict.js';
import { apply as mountEngine } from '../lib/engine-entry.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { decorateCompactCommand } from '../lib/command-compact.js';
import { diagnosticFor } from '../lib/failure-diagnostics.js';
import { resolveConfig, resolveTargetPolicy } from '../lib/config.js';
import { handleSummaryConfigRpc, readSummaryConfig } from '../lib/summary-config.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import { detectBiliSession } from '../lib/foreign-fold.js';
import { OBSERVATION_MASK_MARKER } from '../lib/observation-mask.js';
import { StockTransactionAdapter } from '../lib/transaction.js';
import { SessionBackupStore, applyPendingRestoreBeforeOpen, createSessionBackup } from '../lib/session-backup.js';
import { readPendingContinuation } from '../lib/continuation-pending.js';
import { ContinuationProgressStore } from '../lib/continuation-progress.js';
import { canonicalMessageBytes } from '../lib/summary-budget.js';

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({ name, pass: false, ms: Date.now() - started, error: error.message, stack: error.stack });
  }
}

const EN_HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeStructuredSummary(bodyNote = 'Archived progress; continuing task.') {
  return EN_HEADINGS.map((h, idx) =>
    `${h}\n${idx === 3 ? '[filled by engine]' : idx === 2 ? bodyNote : 'Evidence archived; continuing task.'}`,
  ).join('\n\n');
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeSessionFixture({
  id = `sess-${randomUUID()}`,
  sessionDir,
  rawFilename = 'session.v4.jsonl.zstd',
  initialRawBytes,
} = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const logPath = sessionDir ? join(sessionDir, rawFilename) : null;
  if (sessionDir && logPath) {
    mkdirSync(sessionDir, { recursive: true });
    // Simulated Zstandard frame magic + payload bytes so backup/restore verifies raw-byte fidelity.
    const bytes = initialRawBytes ?? Buffer.concat([
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
      Buffer.from(`{"version":4,"id":"${id}"}\n`, 'utf8'),
    ]);
    writeFileSync(logPath, bytes);
  }
  const syncRawLog = () => {
    if (!logPath) return;
    const prefix = rawFilename.endsWith('.zstd') ? Buffer.from([0x28, 0xb5, 0x2f, 0xfd]) : Buffer.alloc(0);
    const payload = Buffer.from(
      JSON.stringify({ version: 4, id, events: events.length, replaceGeneration: surface.replaceGeneration }) + '\n',
      'utf8',
    );
    writeFileSync(logPath, Buffer.concat([prefix, payload]));
  };

  const session = {
    id,
    header: { version: 4, id, createdAt: Date.now() },
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message') return event.data?.message ?? event.data;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'tool/result') {
        const msg = event.data?.message ?? event.data;
        if (!msg) return undefined;
        return {
          role: 'tool',
          toolCallId: msg.toolCallId ?? msg.source?.callId,
          content: msg.content,
          ...(msg.isError ? { isError: true } : {}),
        };
      }
      return undefined;
    },
    append(type, data, options = {}) {
      const event = {
        seq: events.length,
        time: Date.now(),
        type,
        data,
        ...(Array.isArray(options.sourceEventSeqs) ? { sourceEventSeqs: [...options.sourceEventSeqs] } : {}),
      };
      events.push(event);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const a = surface.nodes.indexOf(op.startSeq);
        const b = surface.nodes.indexOf(op.endSeq);
        assert.ok(a >= 0 && b >= a, `invalid surface replace ${op.startSeq}..${op.endSeq}`);
        surface.nodes.splice(a, b - a + 1, event.seq);
        surface.replaceGeneration += 1;
      } else if (op === 'append') {
        surface.nodes.push(event.seq);
      }
      return event;
    },
  };

  const addSystem = (text) =>
    session.append(
      'system/message',
      { message: { id: randomUUID(), role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt' } } },
      { surfaceOp: 'append' },
    );

  const addUser = (text, source = { kind: 'user' }, extraBlocks = []) =>
    session.append(
      'user/message',
      { id: randomUUID(), role: 'user', content: [{ type: 'text', text }, ...extraBlocks], source },
      { surfaceOp: 'append' },
    );

  const addAssistant = (text, toolCalls = []) =>
    session.append(
      'assistant/message',
      {
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: [
            ...(text ? [{ type: 'text', text }] : []),
            ...toolCalls,
          ],
          source: { kind: 'model', provider: 'p', model: 'm' },
        },
      },
      { surfaceOp: 'append' },
    );

  const addToolPair = (toolName, args, outputText, { callId = `call-${randomUUID()}`, isError = false, extraBlocks = [] } = {}) => {
    const callEvent = session.append('tool/call', { callId, name: toolName, arguments: JSON.stringify(args) });
    const assistantEvent = addAssistant('', [{ type: 'tool-call', id: callId, callId, name: toolName, toolName, arguments: args, args }]);
    const resultEvent = session.append(
      'tool/result',
      {
        message: {
          id: randomUUID(),
          role: 'tool',
          toolCallId: callId,
          content: [{ type: 'text', text: outputText }, ...extraBlocks],
          source: { kind: 'tool-result', callId },
          ...(isError ? { isError: true } : {}),
        },
      },
      { surfaceOp: 'append', sourceEventSeqs: [callEvent.seq] },
    );
    return { callEvent, assistantEvent, resultEvent, callId };
  };

  return { session, events, surface, logPath, syncRawLog, addSystem, addUser, addAssistant, addToolPair };
}

function makeFullHostFixture({
  home,
  windowTokens = 200000,
  extraEngineConfig = {},
  streamHandler,
} = {}) {
  const sessionsMap = new Map();
  const writersMap = new Map();
  const logPathsById = new Map();
  const eventListeners = new Map();
  const services = new Map();
  const pendingInjects = [];
  let registeredRoute = null;
  const warnings = [];
  const calls = [];

  const registerSession = (fixtureObj) => {
    sessionsMap.set(fixtureObj.session.id, fixtureObj.session);
    if (fixtureObj.logPath) logPathsById.set(fixtureObj.session.id, fixtureObj.logPath);
  };

  const backend = {
    tracker: {
      writers: writersMap,
      claims: new Set(),
      claimWrite(id) {
        if (this.claims.has(id)) throw new Error('already claimed');
        this.claims.add(id);
      },
      releaseClaim(id) {
        this.claims.delete(id);
      },
    },
    coldLogMemo: new Map(),
    locate(header) {
      const p = logPathsById.get(header?.id);
      return p ? { kind: 'jsonl', path: p } : null;
    },
    async findLog(id) {
      const p = logPathsById.get(id);
      return p && existsSync(p) ? { sourcePath: p, currentPath: p } : null;
    },
    async stat(id) {
      const p = logPathsById.get(id);
      return p ? { location: { kind: 'jsonl', path: p } } : null;
    },
    async acquireLease() {
      return { async release() {} };
    },
  };

  const sessions = {
    get: (id) => sessionsMap.get(id),
    async flush(session) {
      const logPath = logPathsById.get(session?.id);
      if (logPath && session) {
        const prefix = logPath.endsWith('.zstd') ? Buffer.from([0x28, 0xb5, 0x2f, 0xfd]) : Buffer.alloc(0);
        const body = Buffer.from(
          JSON.stringify({ version: 4, id: session.id, seq: session.seq, nodes: session.surface?.nodes ?? [] }) + '\n',
          'utf8',
        );
        writeFileSync(logPath, Buffer.concat([prefix, body]));
      }
      return true;
    },
  };

  const llm = {
    listProviders: () => [{ id: 'p', name: 'Provider P' }],
    listModels: async () => [{ id: 'm', name: 'Model M' }],
    async resolveModelInfo() {
      return { contextWindow: windowTokens, defaultMaxTokens: 8192 };
    },
    async *stream(opts) {
      calls.push(opts);
      if (typeof streamHandler === 'function') {
        yield* streamHandler(opts, calls.length);
        return;
      }
      const text = makeStructuredSummary();
      const mid = Math.floor(text.length / 2);
      yield { type: 'text-delta', text: text.slice(0, mid) };
      yield { type: 'text-delta', text: text.slice(mid) };
      yield { type: 'finish', kind: 'stop' };
    },
  };

  const tokenMeter = {
    estimateMessage: (msg) => approxTokens(blocksToText(msg?.content)),
    measure: (session) => {
      const nodes = (session.surface?.nodes ?? []).map((seq) => {
        const msg = session.deriveEventMessage(session.eventAt(seq));
        return { seq, tokens: approxTokens(blocksToText(msg?.content)) };
      });
      return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
    },
  };

  const webServer = {
    register(route) {
      registeredRoute = route;
      return () => {
        if (registeredRoute === route) registeredRoute = null;
      };
    },
  };

  services.set('sessions', sessions);
  services.set('sessionPersistence', backend);
  services.set('llm', llm);
  services.set('tokenMeter', tokenMeter);
  services.set('webServer', webServer);
  services.set('connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) });

  const tryDeliverInjects = () => {
    for (let i = pendingInjects.length - 1; i >= 0; i -= 1) {
      const item = pendingInjects[i];
      if (item.deps.every((d) => services.has(d))) {
        pendingInjects.splice(i, 1);
        const subCtx = makeCtx(item.deps);
        item.fn(subCtx);
      }
    }
  };

  const makeCtx = (allowed = null) => ({
    logger: {
      info() {},
      warn(msg) {
        warnings.push(String(msg));
      },
    },
    effect(cb) {
      const d = cb();
      return typeof d === 'function' ? d : () => {};
    },
    on(name, fn) {
      const list = eventListeners.get(name) ?? [];
      list.push(fn);
      eventListeners.set(name, list);
      return () => {};
    },
    provide(name, value) {
      services.set(name, value);
      tryDeliverInjects();
    },
    get(name) {
      return services.get(name);
    },
    inject(deps, fn) {
      if (deps.every((d) => services.has(d))) {
        return fn(makeCtx(deps));
      }
      pendingInjects.push({ deps, fn });
      return () => {};
    },
    get sessions() {
      return services.get('sessions');
    },
    get sessionPersistence() {
      return services.get('sessionPersistence');
    },
    get llm() {
      return services.get('llm');
    },
    get tokenMeter() {
      return services.get('tokenMeter');
    },
    get webServer() {
      return services.get('webServer');
    },
    get compactionWeaveRuntime() {
      return services.get('compactionWeaveRuntime');
    },
    get compactionWeaveTransactions() {
      return services.get('compactionWeaveTransactions');
    },
    _allowed: allowed,
  });

  const priorHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const archiveDir = join(home, 'storages', 'dsh-compaction-weave', 'sessions');
  const rootCtx = makeCtx();
  const disposeGate = mountGate(rootCtx, {
    engine: { archiveDir, ...extraEngineConfig },
    receiptPath: join(home, 'storages', 'dsh-compaction-weave', 'gate-receipts.jsonl'),
  });
  const engineCtx = makeCtx();
  const disposeEngine = mountEngine(engineCtx, {
    archiveDir,
    language: 'en',
    ...extraEngineConfig,
  });
  const engine = services.get('compaction');
  engine.historyToolsAvailable = true;

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      if (!registeredRoute) {
        reject(new Error('RPC route not registered'));
        return;
      }
      const req = new EventEmitter();
      req.method = 'POST';
      req.socket = { remoteAddress: '127.0.0.1' };
      req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' };
      req.destroy = () => {};
      const res = {
        statusCode: 0,
        setHeader() {},
        end(text) {
          resolve({ status: this.statusCode, body: JSON.parse(text) });
        },
      };
      const done = registeredRoute.handler(req, res);
      req.emit('data', Buffer.from(JSON.stringify(params === undefined ? { method } : { method, params })));
      req.emit('end');
      Promise.resolve(done).catch(reject);
    });

  const cleanup = () => {
    disposeEngine?.();
    disposeGate?.();
    if (priorHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = priorHome;
  };

  return {
    rootCtx,
    engine,
    sessions,
    sessionsMap,
    writersMap,
    backend,
    calls,
    warnings,
    eventListeners,
    registerSession,
    rpc,
    getRoute: () => registeredRoute,
    cleanup,
  };
}

// 1. status RPC live telemetry + strict bili.detected === false on ordinary sessions + hot-apply auditBlockOnLoss
await test('rpc-status-live-telemetry-ordinary-session-and-hot-apply-auditBlockOnLoss', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-e2e-status-'));
  let releaseStream;
  const streamReady = new Promise((resolve) => {
    releaseStream = resolve;
  });
  let streamStartedResolve;
  const streamStarted = new Promise((resolve) => {
    streamStartedResolve = resolve;
  });

  const host = makeFullHostFixture({
    home,
    extraEngineConfig: { summaryRetryCount: 0, manualRetainTokens: 0 },
    streamHandler: async function* () {
      const summary = makeStructuredSummary('Keep integer cents.');
      yield { type: 'text-delta', text: summary.slice(0, 80) };
      streamStartedResolve();
      await streamReady;
      yield { type: 'text-delta', text: summary.slice(80) };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  try {
    assert.equal(host.getRoute()?.path, SUMMARY_RPC_PATH);

    // Ordinary session mentioning billion-context & <bili-snapshot> in plain user/assistant prose
    const s = makeSessionFixture({ sessionDir: join(home, 'sessions', 'ordinary') });
    s.addSystem('System prompt.');
    s.addUser('We discussed billion-context and <bili-snapshot v1 /> and acp_status in docs. Keep integer cents.');
    s.addAssistant('Sure, I will note that billion-context uses acp_status. ' + 'Detail line. '.repeat(400));
    s.addUser('Next step please.');
    host.registerSession(s);

    const idleStatus = await host.rpc('status', { sessionId: s.session.id });
    assert.equal(idleStatus.status, 200);
    assert.equal(idleStatus.body.ok, true);
    assert.equal(idleStatus.body.value.active, false);
    assert.equal(idleStatus.body.value.phase, 'idle');
    assert.equal(idleStatus.body.value.bili.detected, false, 'prose mentioning billion-context must NEVER set bili.detected=true');
    assert.equal(idleStatus.body.value.bili.canConvert, false);
    assert.equal(idleStatus.body.value.backup.count, 0);

    // Hot-apply auditBlockOnLoss via Settings RPC set -> takes effect immediately on live engine
    assert.equal(host.engine.config.auditBlockOnLoss, true);
    const setFalse = await host.rpc('set', { provider: '', model: '', auditBlockOnLoss: false });
    assert.equal(setFalse.body.ok, true);
    assert.equal(setFalse.body.value.config.auditBlockOnLoss, false);
    assert.equal(host.engine.config.auditBlockOnLoss, false);
    const setTrue = await host.rpc('set', { provider: '', model: '', auditBlockOnLoss: true });
    assert.equal(setTrue.body.ok, true);
    assert.equal(host.engine.config.auditBlockOnLoss, true);

    // Trigger manual compaction and verify live telemetry mid-stream
    const agent = {
      session: s.session,
      options: { provider: 'p', model: 'm' },
      runMaintenance: (fn) => fn(new AbortController().signal),
    };
    const compactPromise = host.engine.compactNow(agent, new AbortController().signal);
    await streamStarted;

    const liveStatus = await host.rpc('status', { sessionId: s.session.id });
    assert.equal(liveStatus.body.ok, true);
    assert.equal(liveStatus.body.value.active, true);
    assert.equal(liveStatus.body.value.phase, 'summarizing');
    assert.ok(typeof liveStatus.body.value.runId === 'string' && liveStatus.body.value.runId.length > 0);
    assert.equal(liveStatus.body.value.summaryModel, 'p/m');
    assert.ok(liveStatus.body.value.beforeTokens > 0);
    assert.ok(liveStatus.body.value.stream.textChars >= 80);
    assert.equal(liveStatus.body.value.bili.detected, false);
    // Zero raw draft text leaked in status payload
    assert.ok(!JSON.stringify(liveStatus.body.value).includes('Keep integer cents'));

    releaseStream();
    await compactPromise;

    const doneStatus = await host.rpc('status', { sessionId: s.session.id });
    assert.equal(doneStatus.body.ok, true);
    assert.equal(doneStatus.body.value.active, false);
    assert.equal(doneStatus.body.value.phase, 'done');
    assert.equal(doneStatus.body.value.overallPercent, 100);
    assert.ok(doneStatus.body.value.overallTotalNodes > 0);
    assert.equal(doneStatus.body.value.overallProcessedNodes, doneStatus.body.value.overallTotalNodes);
    assert.equal(doneStatus.body.value.runId, liveStatus.body.value.runId);
    assert.ok(doneStatus.body.value.currentTokens < doneStatus.body.value.beforeTokens);
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 2. ranxianglei-authored-checkpoint (<bili-snapshot v1 ... /> in content[1]) -> backup -> migrate -> history_read -> detected=false
await test('e2e-ranxianglei-authored-checkpoint-backup-migrate-and-recall', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-e2e-authored-'));
  const sessionDir = join(home, 'sessions', 'authored');
  const host = makeFullHostFixture({ home });
  try {
    const s = makeSessionFixture({ sessionDir, rawFilename: 'session.v4.jsonl.zstd' });
    s.addSystem('System.');
    // Historical shadowed original events in durable log (not on live surface)
    const oldUser = s.session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: 'Original pre-fold detail: secret-ticket-7741.' }],
      source: { kind: 'user' },
    });
    const oldAsst = s.session.append('assistant/message', {
      message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: 'Handled secret-ticket-7741.' }] },
    });
    // Foreign bili authored checkpoint with <bili-snapshot v1 ... /> in content[1]!
    const foldEv = s.session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [
          { type: 'text', text: '[Compressed conversation section]\nWorked on ticket 7741.' },
          { type: 'text', text: '<bili-snapshot v1 blocks="1" tokens="42000" />' },
        ],
        source: { kind: 'compact-checkpoint', compactionId: 'bili-authored-1' },
      },
      { surfaceOp: 'append' },
    );
    // Verified post-fold user message that MUST survive migration
    const postFoldUser = s.addUser('Post-fold verified requirement: keep audit logs enabled.');
    s.addAssistant('Acknowledged.');
    host.registerSession(s);
    await host.sessions.flush(s.session);
    const originalRawBytes = readFileSync(s.logPath);
    const originalSha = sha256(originalRawBytes);

    // Inspect confirms detected=true
    const inspect = await host.rpc('bili-inspect', { sessionId: s.session.id });
    assert.equal(inspect.body.ok, true);
    assert.equal(inspect.body.value.bili.detected, true);
    assert.equal(inspect.body.value.bili.variant, 'ranxianglei-authored-checkpoint');
    assert.equal(inspect.body.value.bili.foldBlockCount, 1);

    // Missing confirmation MUST reject with zero mutation
    const nodesBefore = [...s.surface.nodes];
    const unconfirmed = await host.rpc('bili-migrate', { sessionId: s.session.id, confirmIrreversible: false });
    assert.equal(unconfirmed.body.ok, false);
    assert.equal(unconfirmed.body.error.code, 'CONFIRMATION_REQUIRED');
    assert.deepEqual(s.surface.nodes, nodesBefore);

    // Failed backup MUST abort with ZERO mutation!
    const origFindLog = host.backend.findLog;
    const origLocate = host.backend.locate;
    const origStat = host.backend.stat;
    host.backend.locate = () => null;
    host.backend.findLog = async () => null;
    host.backend.stat = async () => null;
    const failedBackup = await host.rpc('bili-migrate', { sessionId: s.session.id, confirmIrreversible: true });
    assert.equal(failedBackup.body.ok, false);
    assert.equal(failedBackup.body.error.code, 'BILI_BACKUP_FAILED');
    assert.deepEqual(s.surface.nodes, nodesBefore, 'failed backup must leave surface 100% untouched');
    host.backend.locate = origLocate;
    host.backend.findLog = origFindLog;
    host.backend.stat = origStat;

    // Now run confirmed migration
    const migrated = await host.rpc('bili-migrate', { sessionId: s.session.id, confirmIrreversible: true });
    assert.equal(migrated.body.ok, true);
    assert.equal(migrated.body.value.accepted, true);
    assert.equal(migrated.body.value.completed, true);
    assert.ok(migrated.body.value.backupId.startsWith('bkp-'));
    assert.ok(migrated.body.value.backupPath.endsWith('session.v4.jsonl.zstd'));
    assert.equal(sha256(readFileSync(migrated.body.value.backupPath)), originalSha, 'backup bytes must match original .v4.jsonl.zstd SHA-256');
    assert.equal(host.calls.length, 0, 'fold-adopt must use 0 LLM calls');

    // ZERO foreign files written inside DSH's session dir!
    assert.deepEqual(readdirSync(sessionDir), ['session.v4.jsonl.zstd']);

    // Native Weave checkpoint on surface with migratedFrom='billion-context'
    const cpSeq = s.surface.nodes.find((seq) => s.session.eventAt(seq)?.data?.source?.kind === 'compact-checkpoint');
    assert.ok(typeof cpSeq === 'number');
    const cpSource = s.session.eventAt(cpSeq).data.source;
    assert.ok(cpSource.compactionId.startsWith('weave-migrate-'));
    assert.equal(cpSource.migratedFrom, 'billion-context');
    assert.equal(cpSource.migrationVariant, 'ranxianglei-authored-checkpoint');
    assert.equal(cpSource.migrationBackupId, migrated.body.value.backupId);
    assert.equal(cpSource.externalSummaryUnverified, true);
    // DSH V4 compaction/summary validator only allows llmStreamCall === true or omitted (never false)
    const summaryEv = s.events.find(
      (e) => e.type === 'compaction/summary' && e.data?.compactionId === cpSource.compactionId,
    );
    assert.ok(summaryEv, 'fold-adopt must emit compaction/summary');
    assert.equal(summaryEv.data.llmStreamCall, undefined);
    assert.equal('llmStreamCall' in summaryEv.data, false);
    // Post-fold verified user message still preserved on surface tail (outside replaced span)
    assert.ok(s.surface.nodes.includes(postFoldUser.seq));

    // Archive recalls BOTH foreign fold AND shadowed durable originals
    const span = await host.engine.archive.readSpan(s.session.id, cpSource.compactionId);
    assert.equal(span.ok, true);
    const archivedSeqs = new Set(span.entries.map((e) => e.seq));
    assert.ok(archivedSeqs.has(foldEv.seq));
    assert.ok(archivedSeqs.has(oldUser.seq));
    assert.ok(archivedSeqs.has(oldAsst.seq));
    assert.ok(span.entries.some((e) => e.text.includes('secret-ticket-7741')));

    // Detection immediately flips to false
    const postStatus = await host.rpc('status', { sessionId: s.session.id });
    assert.equal(postStatus.body.ok, true);
    assert.equal(postStatus.body.value.bili.detected, false);
    assert.equal(postStatus.body.value.backup.count, 1);
    assert.equal(postStatus.body.value.backup.originalBackupId, migrated.body.value.backupId);
    assert.equal(postStatus.body.value.backup.latestBackupId, migrated.body.value.backupId);
    assert.equal(postStatus.body.value.backup.items.length, 1);
    assert.equal(postStatus.body.value.backup.items[0].isBaseline, true);
    assert.equal(postStatus.body.value.overallPercent, 100);
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 3. billion-context-dsh ([Model-written summary ...], plugin:billion-context-dsh, broken tool pairing, stale foreign lock, foreign non-sha256 image)
await test('e2e-billion-context-dsh-heals-broken-pairing-closes-stale-lock-and-resets-breaker', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-e2e-dsh-'));
  const sessionDir = join(home, 'sessions', 'bili-dsh');
  const host = makeFullHostFixture({ home });
  try {
    const s = makeSessionFixture({ sessionDir, rawFilename: 'session.v4.jsonl.zstd' });
    s.addSystem('System.');
    // Stale foreign compaction/start lock
    s.session.append('compaction/start', { compactionId: 'bili-stale-lock-1', turn: null });
    // V3->V4 migrated plugin:acp/block log-only event
    s.session.append('plugin:acp/block', { blockId: 'b1' });
    // Tyan66666/billion-context-dsh summary with foreign non-sha256 image placeholder
    s.session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [
          {
            type: 'text',
            text: '[Model-written summary — not user words; re-verify any obligations before relying on them]\nMust keep 999 legacy foreign rules that must never trigger CONSTRAINT_LOST.',
          },
          { type: 'image', attachment: { attachmentId: 'foreign-placeholder-img', bytes: 123 } },
        ],
        source: { kind: 'plugin:billion-context-dsh' },
      },
      { surfaceOp: 'append' },
    );
    // Orphan tool/result breaking surface tool pairing (no matching tool-call!)
    s.session.append(
      'tool/result',
      {
        message: {
          id: randomUUID(),
          role: 'tool',
          toolCallId: 'orphan-bili-call',
          content: [{ type: 'text', text: '[acp-stored #m001] orphan result' }],
          source: { kind: 'tool-result', callId: 'orphan-bili-call' },
        },
      },
      { surfaceOp: 'append' },
    );
    // Clean balanced user/assistant tail after broken prefix
    const cleanUser = s.addUser('Keep production database read-only.');
    s.addAssistant('Understood, read-only enforced.');
    await host.sessions.flush(s.session);
    host.registerSession(s);

    // Trip the Weave circuit breaker beforehand to verify migration resets it
    for (let i = 0; i < 3; i += 1) {
      host.engine._recordFailure({ session: s.session }, s.session, new Error('prior failure'));
    }
    assert.equal(host.engine.sessionState.read(s.session.id).stopped, true);

    const det = detectBiliSession(s.session);
    assert.equal(det.detected, true);
    assert.equal(det.hasBrokenToolPairing, true);

    const res = await host.rpc('bili-migrate', { sessionId: s.session.id, confirmIrreversible: true });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.value.completed, true);

    // Stale lock was closed cleanly
    const staleCloser = s.events.find(
      (e) => e.type === 'compaction/end' && e.data?.compactionId === 'bili-stale-lock-1',
    );
    assert.ok(staleCloser, 'stale non-weave compaction/start must be closed');

    // Broken tool pairing is healed and bili.detected flipped to false
    const detAfter = detectBiliSession(s.session);
    assert.equal(detAfter.detected, false);
    assert.equal(detAfter.hasBrokenToolPairing, false);
    assert.ok(s.surface.nodes.includes(cleanUser.seq));

    // Archive is readable despite foreign non-sha256 image placeholder (allowForeignFallback)
    const span = await host.engine.archive.readSpan(s.session.id, res.body.value.compactionIds[0]);
    assert.equal(span.ok, true);
    const dshSummaryEv = s.events.find(
      (e) => e.type === 'compaction/summary' && e.data?.compactionId === res.body.value.compactionIds[0],
    );
    assert.ok(dshSummaryEv);
    assert.equal(dshSummaryEv.data.llmStreamCall, undefined);
    assert.equal('llmStreamCall' in dshSummaryEv.data, false);

    // Tripped breaker reset on success
    assert.equal(host.engine.sessionState.read(s.session.id).stopped, false);
    assert.equal(host.engine.sessionState.read(s.session.id).failures, 0);
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 4. ranxianglei-proxy-raw (oversized raw log + acp_* tools) -> pre-masking + rolling-wave hierarchical fold
await test('e2e-ranxianglei-proxy-raw-premask-and-rolling-wave-fold', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-e2e-raw-'));
  const sessionDir = join(home, 'sessions', 'proxy-raw');
  const observedPhases = new Set();
  const host = makeFullHostFixture({
    home,
    windowTokens: 120000,
    extraEngineConfig: {
      summaryInputMaxBytes: 36000,
      cacheMaxCheckpoints: 2,
      observationMaskThresholdChars: 2000,
      summaryRetryCount: 0,
    },
    streamHandler: async function* () {
      // Observe live phase from progress tracker during LLM streaming
      const sid = [...host.sessionsMap.keys()][0];
      const snap = host.engine.progressTracker.snapshot(sid);
      if (snap?.phase) observedPhases.add(snap.phase);
      const summary = makeStructuredSummary('Preserve strict API schema.');
      yield { type: 'text-delta', text: summary };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  try {
    const s = makeSessionFixture({ sessionDir, rawFilename: 'session.v4.jsonl.zstd' });
    s.addSystem('System.');
    s.addUser('Preserve strict API schema.');
    // Oversized tool output + bili unique tools (`acp_status` and `acp_read_original_image`)
    s.addToolPair('acp_status', {}, '[ACP] acp_status result: active=true\n' + 'status-log '.repeat(600));
    s.addToolPair('acp_read_original_image', { ref: 'm001' }, '[bili] 原图已读取\n' + 'img-meta '.repeat(600));
    for (let i = 0; i < 6; i += 1) {
      s.addUser(`Turn ${i}: continue processing batch ${i}.`);
      s.addAssistant(`Processed batch ${i}: ` + 'analysis-detail '.repeat(1200));
    }
    await host.sessions.flush(s.session);
    host.registerSession(s);

    const detBefore = detectBiliSession(s.session);
    assert.equal(detBefore.detected, true);
    assert.equal(detBefore.variant, 'ranxianglei-proxy-raw');
    assert.ok(detBefore.biliToolCount >= 2);

    const migrated = await host.engine.migrateBiliSession(s.session, {
      sessions: host.sessions,
      backend: host.backend,
      sessionPersistence: host.backend,
      asyncRollingWave: false,
    });
    assert.equal(migrated.accepted, true);
    assert.equal(migrated.completed, true);
    assert.ok(migrated.backupId.startsWith('bkp-'));
    assert.ok(migrated.compactionIds.length >= 2);
    assert.ok(migrated.afterTokens < migrated.beforeTokens);

    // Idle migration (openTurn === null) must NEVER append tool/result or compaction/prune
    // outside an open turn (DSH V4 payload validator rejects tool/result outside a turn).
    assert.equal(
      s.events.some((e) => e.type === 'compaction/prune'),
      false,
      'idle proxy-raw migration must not emit disk compaction/prune or tool/result rewrites outside an open turn',
    );
    assert.equal(
      s.events.some((e) => e.type === 'tool/result' && blocksToText(e.data?.message?.content).includes(OBSERVATION_MASK_MARKER)),
      false,
      'idle proxy-raw migration must rely on in-request tool projection instead of outside-turn tool/result writes',
    );

    // Rolling-wave hierarchical fold ran (`phase: 'folding'` observed!)
    assert.ok(observedPhases.has('summarizing'), 'expected summarizing phase');
    assert.ok(observedPhases.has('folding'), 'expected hierarchical folding phase');

    // Migrated checkpoint stamped with migratedFrom='billion-context' & migrationBackupId
    const migratedCp = s.surface.nodes
      .map((seq) => s.session.eventAt(seq))
      .find((e) => e?.data?.source?.migratedFrom === 'billion-context');
    assert.ok(migratedCp, 'expected native Weave checkpoint with migratedFrom=billion-context');
    assert.equal(migratedCp.data.source.migrationBackupId, migrated.backupId);

    // Detection flips to false
    assert.equal(detectBiliSession(s.session).detected, false);

    // Also verify async rolling-wave kick-off via RPC returns immediately after verified backup
    const sAsync = makeSessionFixture({ sessionDir: join(home, 'sessions', 'proxy-raw-async'), rawFilename: 'session.v4.jsonl.zstd' });
    sAsync.addSystem('System.');
    sAsync.addUser('Keep async raw rule.');
    sAsync.addToolPair('acp_status', {}, '[ACP] acp_status result: ok\n' + 'raw-log '.repeat(600));
    sAsync.addAssistant('Analysis complete. ' + 'detail '.repeat(1200));
    host.registerSession(sAsync);
    await host.sessions.flush(sAsync.session);
    const asyncStart = await host.rpc('bili-migrate', { sessionId: sAsync.session.id, confirmIrreversible: true });
    assert.equal(asyncStart.body.ok, true);
    assert.equal(asyncStart.body.value.accepted, true);
    assert.equal(asyncStart.body.value.completed, false, 'RPC rolling-wave should return immediately after verified backup');
    assert.ok(asyncStart.body.value.backupId.startsWith('bkp-'));
    // Wait for background rolling-wave run to reach done
    for (let i = 0; i < 60; i += 1) {
      const st = await host.rpc('status', { sessionId: sAsync.session.id });
      if (!st.body.value.active && st.body.value.phase === 'done') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const asyncDone = await host.rpc('status', { sessionId: sAsync.session.id });
    assert.equal(asyncDone.body.value.active, false);
    assert.equal(asyncDone.body.value.phase, 'done');
    assert.equal(asyncDone.body.value.bili.detected, false);
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 5. Backup restore E2E: Path A (cold restore) AND Path B (live armed pending-restore -> recoverBeforeOpen)
await test('e2e-backup-restore-path-a-cold-and-path-b-live-armed-recoverBeforeOpen', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-e2e-restore-'));
  const sessionDir = join(home, 'sessions', 'restore-case');
  const host = makeFullHostFixture({ home });
  try {
    const s = makeSessionFixture({ sessionDir, rawFilename: 'session.v4.jsonl.zstd' });
    s.addSystem('System.');
    s.session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [
          { type: 'text', text: '[Compressed conversation section]\nBefore migration.' },
          { type: 'text', text: '<bili-snapshot v1 blocks="1" />' },
        ],
        source: { kind: 'compact-checkpoint', compactionId: 'bili-1' },
      },
      { surfaceOp: 'append' },
    );
    host.registerSession(s);
    await host.sessions.flush(s.session);
    // Record distinctive pre-migration weave-state and capture exact pre-migration .v4.jsonl.zstd bytes
    host.engine.sessionState.update(s.session.id, (st) => ({ ...st, failures: 2, stopped: false }));
    const preMigrationRaw = readFileSync(s.logPath);
    const preMigrationSha = sha256(preMigrationRaw);

    const mig = await host.rpc('bili-migrate', { sessionId: s.session.id, confirmIrreversible: true });
    assert.equal(mig.body.ok, true);
    const backupId = mig.body.value.backupId;
    const postMigrationSha = sha256(readFileSync(s.logPath));
    assert.notEqual(postMigrationSha, preMigrationSha, 'migration must advance session log on disk');
    assert.equal(host.engine.sessionState.read(s.session.id).failures, 0);

    // Seed stale journal & continuation-progress files to verify restore cleans them
    await host.engine.journal.record({ sessionId: s.session.id, compactionId: 'stale-j', phase: 'started' });
    const contDir = join(home, 'storages', 'dsh-compaction-weave', 'continuation-progress', sha256(s.session.id));
    mkdirSync(contDir, { recursive: true });
    writeFileSync(join(contDir, 'stale.json'), '{"stale":true}');

    // --- Path B: Live session restore arms pending-restore.json + quarantines live writer ---
    let quarantined = false;
    const fakeWriter = {
      persistContiguous: async () => {},
    };
    host.writersMap.set(s.session.id, fakeWriter);
    const fakeStockAdapter = {
      blocked: new Set(),
      quarantine(id, handle) {
        quarantined = true;
        this.blocked.add(id);
        handle.persistContiguous = async () => {
          throw new Error('quarantined');
        };
      },
    };
    host.engine.transactionAdapter = fakeStockAdapter;

    // Without confirmRestore: true must fail
    const badRestore = await host.rpc('backup-restore', { sessionId: s.session.id, backupId, confirmRestore: false });
    assert.equal(badRestore.body.ok, false);
    assert.equal(badRestore.body.error.code, 'CONFIRMATION_REQUIRED');

    const armedRes = await host.engine.restoreSessionBackupFor(s.session.id, {
      backupId,
      sessions: host.sessions,
      backend: host.backend,
      sessionPersistence: host.backend,
      stockAdapter: fakeStockAdapter,
    });
    assert.equal(armedRes.status, 'armed');
    assert.equal(armedRes.requiresReopen, true);
    assert.equal(quarantined, true);
    assert.equal(fakeStockAdapter.blocked.has(s.session.id), true);

    // Status RPC reflects pendingRestore banner
    const armedStatus = await host.rpc('status', { sessionId: s.session.id });
    assert.equal(armedStatus.body.ok, true);
    assert.equal(armedStatus.body.value.backup.pendingRestore?.backupId, backupId);

    // Simulate closing the live session and reopening -> applyPendingRestoreBeforeOpen runs cleanly!
    host.sessionsMap.delete(s.session.id);
    host.writersMap.delete(s.session.id);
    const applied = await applyPendingRestoreBeforeOpen(host.engine.backupStore, s.session.id, {
      backend: host.backend,
      sessions: host.sessions,
      stateStore: host.engine.sessionState,
      journal: host.engine.journal,
    });
    assert.equal(applied.status, 'restored');
    assert.equal(sha256(readFileSync(s.logPath)), preMigrationSha, 'Path B reopen must restore exact .v4.jsonl.zstd bytes');
    assert.equal(host.engine.sessionState.read(s.session.id).failures, 0, 'restore resets breaker failures to 0');
    assert.equal(host.engine.sessionState.read(s.session.id).stopped, false);
    assert.equal(host.engine.sessionState.read(s.session.id).breakerBypassed, false);
    assert.deepEqual(await host.engine.journal.pending(s.session.id), [], 'stale journal cleared');
    assert.deepEqual(readdirSync(contDir), [], 'stale continuation-progress cleared');
    assert.equal(host.engine.backupStore.readPendingRestore(s.session.id), null);
    assert.deepEqual(readdirSync(sessionDir), ['session.v4.jsonl.zstd'], 'ZERO foreign files in DSH session dir');

    // --- Path A: Cold/offline restore restores immediately ---
    writeFileSync(s.logPath, Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('mutated-after-close\n')]));
    assert.notEqual(sha256(readFileSync(s.logPath)), preMigrationSha);

    const coldRes = await host.rpc('backup-restore', { sessionId: s.session.id, backupId, confirmRestore: true });
    assert.equal(coldRes.body.ok, true);
    assert.equal(coldRes.body.value.status, 'restored');
    assert.equal(coldRes.body.value.requiresReopen, false);
    assert.equal(sha256(readFileSync(s.logPath)), preMigrationSha, 'Path A cold restore must restore byte-for-byte');
    assert.deepEqual(readdirSync(sessionDir), ['session.v4.jsonl.zstd'], 'ZERO foreign files in DSH session dir after cold restore');
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 6. /compact migrate, /compact backups, /compact restore subcommands + preserving default /compact
await test('e2e-slash-compact-migrate-backups-restore-and-preserve-default', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-e2e-cmd-'));
  const sessionDir = join(home, 'sessions', 'cmd-session');
  const host = makeFullHostFixture({ home });
  try {
    const s = makeSessionFixture({ sessionDir, rawFilename: 'session.v4.jsonl.zstd' });
    s.addSystem('System.');
    s.session.append(
      'user/message',
      {
        id: randomUUID(),
        role: 'user',
        content: [
          { type: 'text', text: '[Compressed conversation section]\nLegacy fold.' },
          { type: 'text', text: '<bili-snapshot v1 blocks="1" />' },
        ],
        source: { kind: 'compact-checkpoint', compactionId: 'bili-cmd-1' },
      },
      { surfaceOp: 'append' },
    );
    await host.sessions.flush(s.session);
    host.registerSession(s);

    let defaultDelegated = 0;
    const baseResult = { kind: 'success', text: 'host-default-compact' };
    const decorated = decorateCompactCommand(
      {
        name: 'compact',
        async handler() {
          defaultDelegated += 1;
          return baseResult;
        },
      },
      host.engine,
    );
    const agent = { session: s.session, options: { provider: 'p', model: 'm' } };

    // Ordinary /compact still delegates untouched to host command; /compact <focus> routes to Weave compactNow!
    assert.equal(await decorated.handler({ rawInput: '/compact', agent, signal: new AbortController().signal }), baseResult);
    assert.equal(defaultDelegated, 1);
    const focusCalls = [];
    const origCompactNow = host.engine.compactNow.bind(host.engine);
    host.engine.compactNow = async (targetAgent, sig, cmdId, cont, opts) => {
      focusCalls.push({ targetAgent, cmdId, cont, opts });
      return { compactionId: 'weave-focus-e2e-1', chunks: 1, shadowedTokenCount: 120, shadowedSeqs: [1] };
    };
    try {
      const focusOut = await decorated.handler({
        rawInput: '/compact keep API schema',
        agent,
        signal: new AbortController().signal,
        commandId: 'cmd-focus-e2e',
      });
      assert.equal(focusOut.kind, 'success');
      assert.match(focusOut.text, /keep API schema/);
      assert.equal(focusCalls.length, 1);
      assert.equal(focusCalls[0].cont, false);
      assert.equal(focusCalls[0].cmdId, 'cmd-focus-e2e');
      assert.deepEqual(focusCalls[0].opts, { focusInstruction: 'keep API schema' });
      assert.equal(defaultDelegated, 1);
    } finally {
      host.engine.compactNow = origCompactNow;
    }

    // /compact migrate
    const migOut = await decorated.handler({ rawInput: '/compact migrate', agent, signal: new AbortController().signal });
    assert.equal(migOut.kind, 'success');
    assert.match(migOut.text, /Converted billion-context → Weave|已完成 billion-context → Weave 兼容转换/);
    assert.match(migOut.text, /bkp-/);
    assert.equal(detectBiliSession(s.session).detected, false);

    // /compact backups
    const listOut = await decorated.handler({ rawInput: '/compact backups', agent, signal: new AbortController().signal });
    assert.equal(listOut.kind, 'success');
    assert.match(listOut.text, /1 Weave backup\(s\)|共有 1 份/);
    assert.match(listOut.text, /bkp-/);

    // /compact restore on live session without transactionAdapter rejects with BACKUP_RESTORE_UNAVAILABLE
    const unavailableOut = await decorated.handler({ rawInput: '/compact restore', agent, signal: new AbortController().signal });
    assert.equal(unavailableOut.kind, 'error');
    assert.match(unavailableOut.text, /BACKUP_RESTORE_UNAVAILABLE|离线还原/);

    // /compact restore with transactionAdapter attached arms cleanly + requiresReopen guidance
    host.engine.transactionAdapter = {
      blocked: new Set(),
      quarantine(id, handle) {
        this.blocked.add(id);
        if (handle) handle.persistContiguous = async () => { throw new Error('quarantined'); };
      },
    };
    const restoreOut = await decorated.handler({ rawInput: '/compact restore', agent, signal: new AbortController().signal });
    assert.equal(restoreOut.kind, 'success');
    assert.match(restoreOut.text, /Backup restore armed|备份还原已就绪/);
    assert.equal(defaultDelegated, 1);
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 7. Issue #2 E2E through full WeaveCompactionEngine: 300-rule AGENTS.md repeated 9x + real user constraint under auditBlockOnLoss=true
await test('e2e-issue2-300-rule-agents-md-repeated-9x-passes-audit-and-enforces-real-constraint', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-e2e-issue2-'));
  let responseText = makeStructuredSummary('必须保留审计日志。不要修改生产库。listenPort: 9443。');
  const host = makeFullHostFixture({
    home,
    extraEngineConfig: {
      auditEnabled: true,
      auditBlockOnLoss: true,
      auditExhaustionPolicy: 'block',
      preserveRecentMessages: 1,
      summaryRetryCount: 0,
      manualRetainTokens: 0,
    },
    streamHandler: async function* () {
      yield { type: 'text-delta', text: responseText };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  try {
    const rules = Array.from({ length: 300 }, (_, i) =>
      i % 2 === 0
        ? `${i + 1}. Must never skip check #${i + 1}; keep maxTimeout=${10 + (i % 50)}s.`
        : `${i + 1}. 必须遵守仓库规范第 ${i + 1} 条，不要推送未验证分支。`,
    );
    const hugeAgentsReminder = [
      '<system-reminder>',
      'Instructions from: ~/.dsh/AGENTS.md',
      'Contains literal XML tags <reference>doc</reference> and <blockquote>example:',
      ...rules,
      '</system-reminder>',
    ].join('\n');

    const s = makeSessionFixture({ sessionDir: join(home, 'sessions', 'issue2') });
    s.addSystem('System.');
    // Mixed user message (evicted from Section 6 by preserveRecentMessages=1 so summary MUST retain its constraints!)
    s.addUser(`${hugeAgentsReminder}\n必须保留审计日志。不要修改生产库。listenPort: 9443。`);
    for (let i = 0; i < 8; i += 1) {
      s.addUser(
        hugeAgentsReminder,
        i % 2 === 0 ? { kind: 'agent-instructions', changes: [{ path: '~/.dsh/AGENTS.md' }] } : { kind: 'user' },
      );
      s.addAssistant(`Completed step ${i}. ` + 'Work log line. '.repeat(200));
    }
    // Second real user message inside the span so msg #1 is evicted from Section 6 verbatim quotes
    s.addUser('Continue verifying the deployment.');
    s.addAssistant('Verification underway. ' + 'Check log. '.repeat(120));
    s.addUser('Final tail message.');
    host.registerSession(s);

    const agent = {
      session: s.session,
      options: { provider: 'p', model: 'm' },
      runMaintenance: (fn) => fn(new AbortController().signal),
    };

    // 7a. Omitting real user constraints warns and attaches neutral chronological source quotes without blocking (#309/#311)
    responseText = makeStructuredSummary('No specific constraints mentioned.');
    const omittedResult = await host.engine.compactNow(agent, new AbortController().signal);
    assert.ok(omittedResult?.compactionId);
    const omittedCpEvent = s.surface.nodes.map((seq) => s.session.eventAt(seq)).find((e) => e?.data?.source?.kind === 'compact-checkpoint');
    assert.ok(omittedCpEvent);
    const omittedCpText = blocksToText(omittedCpEvent.data.content);
    assert.match(omittedCpText, /<pinned-source-rules order="chronological">/);
    assert.doesNotMatch(omittedCpText, /priority="verbatim-user-override"/);
    assert.match(omittedCpText, /earlier statements may have been updated|前面的内容可能已被后来的话|re-confirm|二次确认/i);
    assert.ok(omittedCpText.includes('必须保留审计日志'));
    assert.ok(omittedCpText.includes('listenPort: 9443'));
    assert.doesNotMatch(omittedCpText, /Must never skip check #|必须遵守仓库规范第/, '300-rule AGENTS.md reminder must not leak into checkpoint');

    // 7b. Summary preserving ONLY the real user constraints (and ignoring all 300 AGENTS.md rules x9) succeeds cleanly
    const sClean = makeSessionFixture({ sessionDir: join(home, 'sessions', 'issue2-clean') });
    sClean.addSystem('System.');
    sClean.addUser(`${hugeAgentsReminder}\n必须保留审计日志。不要修改生产库。listenPort: 9443。`);
    for (let i = 0; i < 8; i += 1) {
      sClean.addUser(
        hugeAgentsReminder,
        i % 2 === 0 ? { kind: 'agent-instructions', changes: [{ path: '~/.dsh/AGENTS.md' }] } : { kind: 'user' },
      );
      sClean.addAssistant(`Completed step ${i}. ` + 'Work log line. '.repeat(200));
    }
    sClean.addUser('Continue verifying the deployment.');
    sClean.addAssistant('Verification underway. ' + 'Check log. '.repeat(120));
    sClean.addUser('Final tail message.');
    host.registerSession(sClean);
    responseText = makeStructuredSummary('必须保留审计日志。不要修改生产库。listenPort: 9443。');
    const okResult = await host.engine.compactNow(
      { session: sClean.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) },
      new AbortController().signal,
    );
    assert.ok(okResult?.compactionId);
    const cpEvent = sClean.surface.nodes.map((seq) => sClean.session.eventAt(seq)).find((e) => e?.data?.source?.kind === 'compact-checkpoint');
    assert.ok(cpEvent);
    const cpText = blocksToText(cpEvent.data.content);
    assert.ok(cpText.includes('必须保留审计日志'));
    assert.ok(cpText.includes('listenPort: 9443'));
    assert.match(hugeAgentsReminder, /Must never skip check #249/);
    assert.doesNotMatch(cpText, /Must never skip check #|必须遵守仓库规范第/, '300-rule AGENTS.md reminder must not leak into checkpoint');
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 8. Workstream A config hygiene: renameOfficialRows strips stale disabled:true and logs warnings on disabled:true & auto:false
await test('e2e-workstream-a-renameOfficialRows-strips-stale-disabled-and-warns-auto-false', () => {
  const tree = [
    {
      id: 'preset-standard',
      name: '@deepseek-ai/dsh-agent-preset',
      config: {
        id: 'standard',
        plugins: [
          {
            id: 'compaction',
            name: 'cordis:group',
            group: true,
            config: [
              {
                id: 'compaction-basic',
                name: '@deepseek-ai/dsh-compaction-basic',
                disabled: true,
                config: { auto: false, retainRatio: 0.2 },
              },
            ],
          },
        ],
      },
    },
  ];

  const rewritten = renameOfficialRows(tree, { thresholdRatio: 0.8 });
  assert.ok(rewritten);
  assert.equal(rewritten.rewritten, 1);
  assert.equal(rewritten.strippedDisabled, 1);
  assert.equal(rewritten.inheritedAutoFalse, 1);
  const engineRow = rewritten.plugins[0].config.plugins[0].config[0];
  assert.equal(engineRow.name, 'dsh-compaction-weave/engine');
  assert.equal(engineRow.disabled, undefined, 'stale disabled: true must be stripped');
  assert.equal(engineRow.config.auto, false, 'inherited auto: false stays explicit');

  // Verify live gate hook logs actionable warnings for BOTH stale disabled:true and inherited auto:false
  const hooks = new Map();
  const warnings = [];
  const dispose = mountGate(
    {
      on: (name, fn) => hooks.set(name, fn),
      provide() {},
      logger: { info() {}, warn: (msg) => warnings.push(String(msg)) },
    },
    { engine: {}, receiptPath: join(tmpdir(), `weave-receipt-${randomUUID()}.jsonl`) },
  );
  try {
    const out = hooks.get('internal/config')({}, () => ({ plugins: tree }));
    const row = out.plugins[0].config.plugins[0].config[0];
    assert.equal(row.disabled, undefined);
    assert.ok(warnings.some((w) => w.includes('disabled: true')), 'expected warning about stripped disabled: true');
    assert.ok(warnings.some((w) => w.includes('auto: false')), 'expected warning about inherited auto: false');
  } finally {
    dispose?.();
  }
});

// 9. Workstream B: deferCapacityFailureRecord prevents double-counting breaker failures & partial-commit preserved on continuation failure
await test('e2e-workstream-b-no-double-breaker-count-and-partial-commit-preservation', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-e2e-wb-'));
  const notes = '## Goal\nContinue work.\n## State\nArchived.\n## Next\nFinish step.\n## Uncertain\nNone.';
  const host = makeFullHostFixture({
    home,
    windowTokens: 120000,
    extraEngineConfig: {
      summaryInputMaxBytes: 42000,
      summaryRetryCount: 0,
      failureThreshold: 2,
      maxSummaryChunks: 16,
      continuationEnabled: true,
      manualRetainTokens: 0,
    },
    streamHandler: async function* (opts) {
      const sysText = blocksToText(opts.messages?.[0]?.content);
      if (sysText.includes('## Goal, ## State, ## Next, ## Uncertain')) {
        yield { type: 'text-delta', text: notes };
      } else {
        yield { type: 'text-delta', text: makeStructuredSummary() };
      }
      yield { type: 'finish', kind: 'stop' };
    },
  });
  try {
    // 9a. Single huge user-only message fails planSummaryRange -> falls back to continuation -> succeeds with 0 failures!
    const s1 = makeSessionFixture({ sessionDir: join(home, 'sessions', 'wb-1') });
    s1.addSystem('System.');
    s1.addUser('Keep audit trail.\n' + 'raw-context-blob '.repeat(2600));
    s1.addUser('Tail.');
    host.registerSession(s1);
    const a1 = { session: s1.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) };
    const r1 = await host.engine.compactNow(a1, new AbortController().signal);
    assert.ok(r1.continuation);
    assert.equal(host.engine.sessionState.read(s1.session.id).failures, 0, 'continuation fallback success must leave 0 failures');

    // 9b. When continuation ALSO fails, failure count MUST increment by 1 (NEVER 2 in a single turn!)
    const s2 = makeSessionFixture({ sessionDir: join(home, 'sessions', 'wb-2') });
    s2.addSystem('System.');
    s2.addUser('Keep audit trail.\n' + 'raw-context-blob '.repeat(2600));
    s2.addUser('Tail.');
    host.registerSession(s2);
    const badEngine = new WeaveCompactionEngine(
      {
        on() {},
        provide() {},
        logger: { info() {}, warn() {} },
        sessions: host.sessions,
        tokenMeter: {
          estimateMessage: (m) => approxTokens(blocksToText(m?.content)),
          measure: (sess) => {
            const nodes = sess.surface.nodes.map((seq) => ({ seq, tokens: approxTokens(blocksToText(sess.deriveEventMessage(sess.eventAt(seq))?.content)) }));
            return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
          },
        },
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 120000 }),
          async *stream() {
            throw Object.assign(new Error('provider outage'), { code: 'PROVIDER_ERROR' });
          },
        },
      },
      resolveConfig({
        archiveDir: join(home, 'bad-archive'),
        summaryInputMaxBytes: 42000,
        summaryRetryCount: 0,
        failureThreshold: 2,
        continuationEnabled: true,
        manualRetainTokens: 0,
      }).config,
    );
    badEngine.historyToolsAvailable = true;
    const a2 = { session: s2.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) };
    await assert.rejects(() => badEngine.compactNow(a2, new AbortController().signal));
    assert.equal(badEngine.sessionState.read(s2.session.id).failures, 1, 'must NOT double-count 2 failures in one turn');
    assert.equal(badEngine.sessionState.read(s2.session.id).stopped, false, 'single failure must not trip failureThreshold=2');

    // 9c. Partial-commit metadata preserved when chunk 1 commits and chunk 2 -> continuation fails!
    const s3 = makeSessionFixture({ sessionDir: join(home, 'sessions', 'wb-3') });
    s3.addSystem('System.');
    s3.addUser('Chunk 1 prompt.');
    s3.addAssistant('Chunk 1 long answer. ' + 'detail '.repeat(3000));
    s3.addUser('Chunk 2 huge unshrinkable user block: ' + 'huge '.repeat(5000));
    s3.addUser('Tail.');
    host.registerSession(s3);
    let llmCall = 0;
    const partialEngine = new WeaveCompactionEngine(
      {
        on() {},
        provide() {},
        logger: { info() {}, warn() {} },
        sessions: host.sessions,
        tokenMeter: {
          estimateMessage: (m) => approxTokens(blocksToText(m?.content)),
          measure: (sess) => {
            const nodes = sess.surface.nodes.map((seq) => ({ seq, tokens: approxTokens(blocksToText(sess.deriveEventMessage(sess.eventAt(seq))?.content)) }));
            return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
          },
        },
        llm: {
          resolveModelInfo: async () => ({ contextWindow: 120000 }),
          async *stream() {
            llmCall += 1;
            if (llmCall === 1) {
              yield { type: 'text-delta', text: makeStructuredSummary() };
              yield { type: 'finish', kind: 'stop' };
              return;
            }
            throw Object.assign(new Error('continuation llm failed'), { code: 'PROVIDER_ERROR' });
          },
        },
      },
      resolveConfig({
        archiveDir: join(home, 'partial-archive'),
        summaryInputMaxBytes: 36000,
        summaryRetryCount: 0,
        continuationEnabled: true,
        manualRetainTokens: 0,
      }).config,
    );
    partialEngine.historyToolsAvailable = true;
    const a3 = { session: s3.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) };
    let caught = null;
    try {
      await partialEngine.compactNow(a3, new AbortController().signal);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'expected partial-commit error');
    assert.match(caught.message, /1 summary chunk\(s\) committed/);
    const preservedIds = caught.compactionIds ?? caught.cause?.compactionIds;
    assert.equal(preservedIds?.length, 1, 'committed chunk compactionId must be preserved on continuation error');
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 10. Multi-wave continuation loops cleanly across waves until oversized proxy-raw bili session has bili.detected === false
await test('e2e-multi-wave-continuation-drains-oversized-bili-session', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-e2e-multiwave-'));
  const sessionDir = join(home, 'sessions', 'multiwave');
  const wavesObserved = new Set();
  const continuationNotes = [
    '## Goal\nPreserve strict API schema while draining all oversized billion-context waves.',
    '## State\nMulti-wave continuation archived historical tool outputs.',
    '## Next\nContinue task cleanly after full migration.',
    '## Uncertain\nRe-verify archived details via history_read as needed.',
  ].join('\n\n');

  const host = makeFullHostFixture({
    home,
    windowTokens: 120000,
    extraEngineConfig: {
      summaryInputMaxBytes: 36000,
      maxSummaryChunks: 2,
      summaryRetryCount: 0,
      continuationEnabled: true,
    },
    streamHandler: async function* () {
      const sid = [...host.sessionsMap.keys()][0];
      const snap = host.engine.progressTracker.snapshot(sid);
      if (snap?.waveIndex) wavesObserved.add(snap.waveIndex);
      yield { type: 'text-delta', text: continuationNotes };
      yield { type: 'finish', kind: 'stop' };
    },
  });
  try {
    const s = makeSessionFixture({ sessionDir, rawFilename: 'session.v4.jsonl.zstd' });
    // Large requestHeader().tools (>36 KB) forces planSummaryRange -> SUMMARY_GROUP_TOO_LARGE -> continuation waves,
    // mirroring real DSH profiles with 160+ registered MCP/plugin tools on a 200k-window model.
    const bigTools = Array.from({ length: 40 }, (_, i) => ({
      name: `tool_${i}`,
      description: 'D'.repeat(1100),
      parameters: { type: 'object', properties: {} },
    }));
    s.session.requestHeader = () => ({ config: { provider: 'p', model: 'm' }, tools: bigTools });
    s.addSystem('System.');
    s.addUser('Preserve strict API schema.');
    for (let i = 0; i < 6; i += 1) {
      s.addToolPair('acp_status', { step: i }, `[ACP] wave batch ${i}\n` + 'log-entry '.repeat(450));
      s.addAssistant(`Batch ${i} output: ` + 'analysis-record '.repeat(600));
    }
    s.addToolPair('acp_read_original_image', { ref: 'm999' }, '[bili] final tool output\n' + 'tail-data '.repeat(350));
    s.addAssistant('Final assistant summary: ' + 'closing-detail '.repeat(400));
    await host.sessions.flush(s.session);
    host.registerSession(s);

    const detBefore = detectBiliSession(s.session);
    assert.equal(detBefore.detected, true);
    assert.equal(detBefore.variant, 'ranxianglei-proxy-raw');
    assert.ok(detBefore.biliToolCount >= 7);

    const migrated = await host.engine.migrateBiliSession(s.session, {
      sessions: host.sessions,
      backend: host.backend,
      sessionPersistence: host.backend,
      asyncRollingWave: false,
    });
    assert.equal(migrated.accepted, true);
    assert.equal(migrated.completed, true);
    assert.ok(migrated.compactionIds.length >= 2, `expected multi-wave continuation (>=2 waves), got ${migrated.compactionIds.length}`);
    assert.ok(wavesObserved.has(1) && wavesObserved.has(2), `expected waveIndex 1 and 2, observed ${[...wavesObserved]}`);
    assert.equal(detectBiliSession(s.session).detected, false, 'multi-wave continuation must clear all bili tools');
    assert.equal(s.events.some((e) => e.type === 'compaction/prune'), false, 'idle multi-wave must not emit outside-turn compaction/prune');
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 11. Migration sync & asyncRollingWave failures write single redacted diagnostic + structured warn log
await test('e2e-migration-sync-and-async-failures-write-single-redacted-diagnostic-and-warn-log', async () => {
  const synthSk = 'sk-' + 'migrSyncSecret1234567890abcdef';
  const synthBearer = 'Bearer ' + 'migrBearerToken9876543210';
  const synthCookie = 'Cookie: session_id=migrCookieSecret999; csrf=migrCsrf888';
  const rawProse = 'User prompt: confidential quarterly revenue numbers';

  const waitBackgroundIdle = async (host, session) => {
    for (let i = 0; i < 400 && (host.engine._busy.has(session) || host.engine.progressTracker.hasActiveRun(session.id)); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(host.engine._busy.has(session), false, 'background migration lock must release');
  };

  // (a) Synchronous failure (asyncRollingWave: false)
  const homeSync = await mkdtemp(join(tmpdir(), 'weave-e2e-migr-diag-sync-'));
  const hostSync = makeFullHostFixture({
    home: homeSync,
    windowTokens: 120000,
    extraEngineConfig: { summaryRetryCount: 0, summaryInputMaxBytes: 120000 },
    streamHandler: async function* () {
      throw Object.assign(
        new Error(`${rawProse}; Authorization: ${synthBearer}; ${synthCookie}; key=${synthSk}`),
        { status: 502 },
      );
    },
  });
  try {
    const s = makeSessionFixture({ sessionDir: join(homeSync, 'sessions', 'sync'), rawFilename: 'session.v4.jsonl.zstd' });
    s.addSystem('System.');
    s.addUser('Preserve strict budget invariants.');
    s.addToolPair('acp_status', { step: 1 }, '[ACP] status payload\n' + 'entry '.repeat(200));
    s.addAssistant('Assistant turn output.');
    await hostSync.sessions.flush(s.session);
    hostSync.registerSession(s);

    let caught = null;
    try {
      await hostSync.engine.migrateBiliSession(s.session, {
        sessions: hostSync.sessions,
        backend: hostSync.backend,
        sessionPersistence: hostSync.backend,
        asyncRollingWave: false,
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'sync migration failure must reject');
    const receipt = diagnosticFor(caught);
    assert.ok(receipt && receipt.status === 'saved', 'sync migration failure must save diagnostic receipt');
    const files = readdirSync(hostSync.engine.diagnostics.root).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1, 'must write exactly 1 diagnostic JSON file');
    const diagText = readFileSync(join(hostSync.engine.diagnostics.root, files[0]), 'utf8');
    for (const leaked of [synthSk, 'migrBearerToken9876543210', 'migrCookieSecret999', 'migrCsrf888']) {
      assert.equal(diagText.includes(leaked), false, `diagnostic JSON must not leak ${leaked}`);
    }
    const state = hostSync.engine.sessionState.read(s.session.id);
    assert.equal(state?.lastDiagnosticId, receipt.id);

    const migWarns = hostSync.warnings.filter((w) => w.includes('migration failed ['));
    assert.equal(migWarns.length, 1, 'must emit 1 structured migration warn log');
    assert.match(migWarns[0], /code=(?:SUMMARY_ALL_FAILED|ERROR|UNKNOWN)/);
    assert.match(migWarns[0], /status=502/);
    assert.match(migWarns[0], /provider=p/);
    assert.match(migWarns[0], /model=m/);
    assert.match(migWarns[0], /phase=/);
    assert.ok(migWarns[0].includes(`diagnosticId=${receipt.id}`));
    for (const leaked of [synthSk, 'migrBearerToken9876543210', 'migrCookieSecret999', 'migrCsrf888', rawProse]) {
      assert.equal(migWarns[0].includes(leaked), false, `migration warn log must not leak ${leaked}`);
    }
  } finally {
    hostSync.cleanup();
    await rm(homeSync, { recursive: true, force: true });
  }

  // (b) Background asyncRollingWave: true failure after backupReady resolves
  const homeAsync = await mkdtemp(join(tmpdir(), 'weave-e2e-migr-diag-async-'));
  const hostAsync = makeFullHostFixture({
    home: homeAsync,
    windowTokens: 120000,
    extraEngineConfig: { summaryRetryCount: 0, summaryInputMaxBytes: 120000 },
    streamHandler: async function* () {
      throw Object.assign(new Error('upstream rate limit hit'), { code: 'RATE_LIMIT', status: 429 });
    },
  });
  try {
    const s = makeSessionFixture({ sessionDir: join(homeAsync, 'sessions', 'async'), rawFilename: 'session.v4.jsonl.zstd' });
    s.addSystem('System.');
    s.addUser('Preserve strict budget invariants.');
    s.addToolPair('acp_status', { step: 1 }, '[ACP] async rolling payload\n' + 'entry '.repeat(200));
    s.addAssistant('Assistant turn output.');
    await hostAsync.sessions.flush(s.session);
    hostAsync.registerSession(s);

    const accepted = await hostAsync.engine.migrateBiliSession(s.session, {
      sessions: hostAsync.sessions,
      backend: hostAsync.backend,
      sessionPersistence: hostAsync.backend,
      asyncRollingWave: true,
    });
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.completed, false);
    await waitBackgroundIdle(hostAsync, s.session);

    const files = readdirSync(hostAsync.engine.diagnostics.root).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1, 'asyncRollingWave migration failure must write exactly 1 diagnostic JSON file');
    const parsedDiag = JSON.parse(readFileSync(join(hostAsync.engine.diagnostics.root, files[0]), 'utf8'));
    const state = hostAsync.engine.sessionState.read(s.session.id);
    assert.equal(state?.lastDiagnosticId, parsedDiag.id);

    const migWarns = hostAsync.warnings.filter((w) => w.includes('migration failed ['));
    assert.equal(migWarns.length, 1, 'asyncRollingWave failure must emit 1 structured migration warn log');
    assert.match(migWarns[0], /status=429/);
    assert.match(migWarns[0], /provider=p/);
    assert.match(migWarns[0], /model=m/);
    assert.ok(migWarns[0].includes(`diagnosticId=${parsedDiag.id}`));
  } finally {
    hostAsync.cleanup();
    await rm(homeAsync, { recursive: true, force: true });
  }
});

// 12. Migration cancel / AbortSignal (sync & asyncRollingWave) emit zero diagnostics and zero failure warns
await test('e2e-migration-cancel-and-abort-emit-zero-diagnostics-and-zero-failure-warns', async () => {
  // (a) Caller AbortSignal during sync migration
  const homeAbort = await mkdtemp(join(tmpdir(), 'weave-e2e-migr-abort-'));
  const hostAbort = makeFullHostFixture({
    home: homeAbort,
    windowTokens: 120000,
    extraEngineConfig: { summaryRetryCount: 0, summaryInputMaxBytes: 120000 },
    streamHandler: async function* (opts) {
      await new Promise((_, reject) => {
        const onAbort = () => reject(opts.signal.reason ?? Object.assign(new Error('aborted'), { code: 'ABORTED' }));
        if (opts.signal?.aborted) onAbort();
        else opts.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  try {
    const s = makeSessionFixture({ sessionDir: join(homeAbort, 'sessions', 'abort'), rawFilename: 'session.v4.jsonl.zstd' });
    s.addSystem('System.');
    s.addUser('Preserve strict invariants.');
    s.addToolPair('acp_status', { step: 1 }, '[ACP] payload\n' + 'entry '.repeat(200));
    s.addAssistant('Tail.');
    await hostAbort.sessions.flush(s.session);
    hostAbort.registerSession(s);

    const ac = new AbortController();
    setTimeout(() => ac.abort(Object.assign(new Error('user aborted'), { code: 'ABORTED' })), 40);
    await assert.rejects(() =>
      hostAbort.engine.migrateBiliSession(s.session, {
        sessions: hostAbort.sessions,
        backend: hostAbort.backend,
        sessionPersistence: hostAbort.backend,
        asyncRollingWave: false,
        signal: ac.signal,
      }),
    );
    const files = existsSync(hostAbort.engine.diagnostics.root)
      ? readdirSync(hostAbort.engine.diagnostics.root).filter((f) => f.endsWith('.json'))
      : [];
    assert.equal(files.length, 0, 'aborting sync migration must produce 0 diagnostic files');
    assert.equal(
      hostAbort.warnings.some((w) => w.includes('migration failed [') || w.includes('billion-context migration failed')),
      false,
      'aborting sync migration must produce 0 failure warn logs',
    );
  } finally {
    hostAbort.cleanup();
    await rm(homeAbort, { recursive: true, force: true });
  }

  // (b) UI cancelActiveCompactionFor during background asyncRollingWave migration
  const homeCancel = await mkdtemp(join(tmpdir(), 'weave-e2e-migr-cancel-'));
  let markStarted;
  const started = new Promise((r) => { markStarted = r; });
  const hostCancel = makeFullHostFixture({
    home: homeCancel,
    windowTokens: 120000,
    extraEngineConfig: { summaryRetryCount: 0, summaryInputMaxBytes: 120000 },
    streamHandler: async function* (opts) {
      markStarted();
      await new Promise((_, reject) => {
        const onAbort = () => reject(opts.signal.reason ?? Object.assign(new Error('cancelled'), { code: 'ABORTED', userCancelled: true }));
        if (opts.signal?.aborted) onAbort();
        else opts.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  try {
    const s = makeSessionFixture({ sessionDir: join(homeCancel, 'sessions', 'cancel'), rawFilename: 'session.v4.jsonl.zstd' });
    s.addSystem('System.');
    s.addUser('Preserve strict invariants.');
    s.addToolPair('acp_status', { step: 1 }, '[ACP] payload\n' + 'entry '.repeat(200));
    s.addAssistant('Tail.');
    await hostCancel.sessions.flush(s.session);
    hostCancel.registerSession(s);

    const accepted = await hostCancel.engine.migrateBiliSession(s.session, {
      sessions: hostCancel.sessions,
      backend: hostCancel.backend,
      sessionPersistence: hostCancel.backend,
      asyncRollingWave: true,
    });
    assert.equal(accepted.accepted, true);
    await started;
    const cancelRes = hostCancel.engine.cancelActiveCompactionFor(s.session.id, 'user cancelled migration');
    assert.equal(cancelRes.cancelled, true);

    for (let i = 0; i < 400 && (hostCancel.engine._busy.has(s.session) || hostCancel.engine.progressTracker.hasActiveRun(s.session.id)); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const files = existsSync(hostCancel.engine.diagnostics.root)
      ? readdirSync(hostCancel.engine.diagnostics.root).filter((f) => f.endsWith('.json'))
      : [];
    assert.equal(files.length, 0, 'cancelling background migration must produce 0 diagnostic files');
    assert.equal(
      hostCancel.warnings.some((w) => w.includes('migration failed [') || w.includes('billion-context migration failed')),
      false,
      'cancelling background migration must produce 0 failure warn logs',
    );
  } finally {
    hostCancel.cleanup();
    await rm(homeCancel, { recursive: true, force: true });
  }
});

await test('disabled-containers-do-not-rewrite-live-commands-or-trigger-bili', () => {
  const command = { name: '@deepseek-ai/dsh-command-compact' };
  const engine = { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', disabled: true };
  const children = [engine, { name: 'billion-context' }];
  for (const flag of [{ disabled: true }, { enabled: false }]) {
    for (const container of [
      { name: 'cordis:group', group: true, config: children, ...flag },
      { name: '@deepseek-ai/dsh-agent-preset', config: { plugins: children }, ...flag },
    ]) {
      const tree = [command, container];
      assert.equal(findEnabledBiliPluginRows(tree), 0);
      assert.equal(hasReplaceableEngine(tree), false);
      assert.equal(countEngineRows(tree), 0);
      for (const rewrite of [renameOfficialRows, injectBesideOfficial]) {
        assert.equal(rewrite(tree, {}), null);
        const active = rewrite([...tree, engine], {});
        assert.equal(active.plugins[0].name, 'dsh-compaction-weave/command-compact');
        assert.equal(active.plugins[1], container);
        assert.equal(active.rewritten, 1);
      }
    }
  }
  assert.equal(findEnabledBiliPluginRows([{ name: 'cordis:group', config: children }]), 1);
});

await test('official-compaction-pruner-does-not-claim-a-custom-engine', () => {
  for (const name of ['@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-tool-result-pruner']) {
    const row = { name: 'cordis:group', id: 'compaction', config: [{ name }] };
    assert.equal(hasNonOfficialCompactionEngine([row]), false);
    row.config.push({ name: 'third-party-engine' });
    assert.equal(hasNonOfficialCompactionEngine([row]), true);
  }
});

await test('inherited-policy-rpc-only-discloses-safe-explicit-base-settings', async () => {
  const home = await mkdtemp(join(tmpdir(), 'weave-policy-rpc-'));
  const config = { auditBlockOnLoss: false, summaryRetryCount: 0, summaryConcurrency: 1 };
  const host = makeFullHostFixture({ home, windowTokens: 200000,
    extraEngineConfig: { ...config, sessionMemoryEnabled: false, archiveDir: join(home, 'private') } });
  try {
    for (const response of [await host.rpc('get'), await host.rpc('set', { summaryConcurrency: 3 })]) {
      assert.deepEqual(response.body.value.inheritedPolicyConfig,
        { ...config, cachePreservePrefix: true, sessionMemoryMode: 'off' });
    }
  } finally {
    host.cleanup();
    await rm(home, { recursive: true, force: true });
  }
});

// 13. Issue #38c: inheritedPolicyConfig in RPC + single live engine hot-toggle of cachePreservePrefix without restart
await test('e2e-issue38c-cachePreservePrefix-rpc-inheritance-and-live-hot-toggle', async () => {
  // (a) Gate RPC exposes inheritedPolicyConfig.cachePreservePrefix from cordis.patch.yml without baking it into summary-config.json
  const homeRpc = await mkdtemp(join(tmpdir(), 'weave-e2e-38c-rpc-'));
  const hostRpc = makeFullHostFixture({
    home: homeRpc,
    windowTokens: 200000,
    extraEngineConfig: { cachePreservePrefix: false },
  });
  try {
    const getRes = await hostRpc.rpc('get');
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.ok, true);
    assert.equal(getRes.body.value.config, null);
    assert.deepEqual(getRes.body.value.inheritedPolicyConfig, { cachePreservePrefix: false });

    const setOtherRes = await hostRpc.rpc('set', { provider: 'p', model: 'm' });
    assert.equal(setOtherRes.status, 200);
    assert.deepEqual(setOtherRes.body.value.inheritedPolicyConfig, { cachePreservePrefix: false });
    assert.equal(
      readSummaryConfig(join(homeRpc, 'storages', 'dsh-compaction-weave', 'summary-config.json'))?.cachePreservePrefix,
      undefined,
    );
  } finally {
    hostRpc.cleanup();
    await rm(homeRpc, { recursive: true, force: true });
  }

  // (b) Live mounted engine hot-toggles cachePreservePrefix true -> false -> true/clear without reconstructing engine
  const homeLive = await mkdtemp(join(tmpdir(), 'weave-e2e-38c-live-'));
  const priorHome = process.env.DSH_HOME;
  process.env.DSH_HOME = homeLive;
  const services = new Map();
  const s = makeSessionFixture({ sessionDir: join(homeLive, 'sessions', 'live38c'), rawFilename: 'session.v4.jsonl' });
  const archiveDir = join(homeLive, 'storages', 'dsh-compaction-weave', 'sessions');
  const settingsFile = join(homeLive, 'storages', 'dsh-compaction-weave', 'summary-config.json');
  const ctx = {
    logger: { info() {}, warn() {} },
    on() { return () => {}; },
    effect(fn) { return fn() ?? (() => {}); },
    provide(name, svc) { services.set(name, svc); },
    get(name) { return services.get(name); },
    inject() { return () => {}; },
    sessions: { get: (id) => (id === s.id ? s.session : undefined), async flush() { return true; } },
    tokenMeter: {
      estimateMessage: (m) => approxTokens(blocksToText(m?.content)),
      measure(sess) {
        const nodes = sess.surface.nodes.map((seq) => {
          const msg = sess.deriveEventMessage(sess.eventAt(seq));
          return { seq, tokens: approxTokens(blocksToText(msg?.content)) };
        });
        return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
      },
    },
    llm: {
      async resolveModelInfo() { return { contextWindow: 200000, defaultMaxTokens: 8192 }; },
      async *stream() {
        const text = makeStructuredSummary('Preserve strict cache invariance.');
        yield { type: 'text-delta', text };
        yield { type: 'finish', kind: 'stop' };
      },
    },
  };
  const disposeEngine = mountEngine(ctx, {
    archiveDir,
    language: 'en',
    cachePreservePrefix: true,
    manualRetainTokens: 800,
    summaryRetryCount: 0,
    auditEnabled: false,
  });
  try {
    const engine = services.get('compaction');
    engine.historyToolsAvailable = true;
    const agent = {
      session: s.session,
      options: { provider: 'p', model: 'm' },
      async runMaintenance(fn) { return fn(new AbortController().signal); },
    };

    s.addSystem('System.');
    s.addUser('Preserve strict cache invariance.');
    s.addAssistant('First big turn A: ' + 'alpha '.repeat(1800));
    s.addUser('First follow-up B.');
    s.addAssistant('First big turn B: ' + 'alpha '.repeat(1800));
    const tail1U = s.addUser('Keep first tail user. ' + 'tail1 '.repeat(140));
    const tail1A = s.addAssistant('Keep first tail assistant. ' + 'tail1a '.repeat(140));

    // Wave 1 (cachePreservePrefix=true): folds turn 1 into checkpoint cp1 while retaining tail1
    const r1 = await engine.compactNow(agent, new AbortController().signal);
    assert.ok(r1?.compactionId, 'first compact must commit checkpoint cp1');
    const cp1Seq = s.surface.nodes.find((seq) => s.session.eventAt(seq)?.data?.source?.compactionId === r1.compactionId);
    assert.ok(Number.isSafeInteger(cp1Seq), 'cp1 must sit on live surface');
    assert.equal(s.surface.nodes.includes(tail1U.seq), true);

    // Append more turns + tail2, then hot-toggle cachePreservePrefix: false on the SAME engine instance
    s.addUser('Second big turn A.');
    s.addAssistant('Second response A: ' + 'beta '.repeat(1800));
    s.addUser('Second big turn B.');
    s.addAssistant('Second response B: ' + 'beta '.repeat(1800));
    const tail2U = s.addUser('Keep second tail user. ' + 'tail2 '.repeat(140));
    const tail2A = s.addAssistant('Keep second tail assistant. ' + 'tail2a '.repeat(140));

    await handleSummaryConfigRpc({ method: 'set', params: { cachePreservePrefix: false } }, settingsFile);
    assert.equal(engine._withConfig(() => engine.config.cachePreservePrefix), false);
    assert.equal(resolveTargetPolicy(engine._withConfig(() => engine.config), 'p', 'm').cachePreservePrefix, false);

    // Wave 2 (hot-switched cachePreservePrefix=false): folds PAST cp1 while preserving tail2
    const r2 = await engine.compactNow(agent, new AbortController().signal);
    assert.ok(r2?.compactionId, 'second compact must commit checkpoint cp2');
    const cp2Seq = s.surface.nodes.find((seq) => s.session.eventAt(seq)?.data?.source?.compactionId === r2.compactionId);
    assert.ok(Number.isSafeInteger(cp2Seq), 'cp2 must sit on live surface');
    assert.equal(s.surface.nodes.includes(cp1Seq), false, 'cachePreservePrefix=false must allow re-folding across old cp1');
    assert.equal(s.surface.nodes.includes(tail2U.seq), true, 'manualRetain tail2U must stay protected');
    assert.equal(s.surface.nodes.includes(tail2A.seq), true, 'manualRetain tail2A must stay protected');

    // Append more turns + tail3 (> baseCheckpoint + cacheMinSavingsTokens), then hot-clear cachePreservePrefix back to inherited true
    s.addUser('Third big turn A.');
    s.addAssistant('Third response A: ' + 'gamma '.repeat(9000));
    s.addUser('Third big turn B.');
    s.addAssistant('Third response B: ' + 'gamma '.repeat(9000));
    const tail3U = s.addUser('Keep third tail user. ' + 'tail3 '.repeat(140));
    const tail3A = s.addAssistant('Keep third tail assistant. ' + 'tail3a '.repeat(140));

    await handleSummaryConfigRpc({ method: 'set', params: { clear: ['cachePreservePrefix'] } }, settingsFile);
    assert.equal(engine._withConfig(() => engine.config.cachePreservePrefix), true);

    // Wave 3 (hot-restored cachePreservePrefix=true): must preserve cp2 as prefix cache floor!
    const r3 = await engine.compactNow(agent, new AbortController().signal);
    assert.ok(r3?.compactionId, 'third compact must commit checkpoint cp3');
    const cp3Seq = s.surface.nodes.find((seq) => s.session.eventAt(seq)?.data?.source?.compactionId === r3.compactionId);
    assert.ok(Number.isSafeInteger(cp3Seq) && cp3Seq !== cp2Seq, 'cp3 must commit after cp2');
    assert.equal(s.surface.nodes.includes(cp2Seq), true, 'restored cachePreservePrefix=true must protect cp2 on surface');
    assert.equal(s.surface.nodes.includes(tail3U.seq), true);
    assert.equal(s.surface.nodes.includes(tail3A.seq), true);
  } finally {
    disposeEngine?.();
    if (priorHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = priorHome;
    await rm(homeLive, { recursive: true, force: true });
  }
});

// 8. Issue #63: ordinary paired/attributed tools quoting ACP/bili markers do NOT trigger false positives,
// while true orphan bili results, unique tools, corroborated generic tools, snapshots, and acp/block still detect.
await test('detectBiliSession-ignores-known-non-bili-tools-quoting-acp-markers-and-preserves-true-bili', () => {
  // A. Ordinary paired tools (`read`, `read_file`, `bash`, `grep`) and standalone tool/call + source.toolName
  const ordinary = makeSessionFixture({ id: 'sess-ordinary-acp-text' });
  ordinary.addSystem('System.');
  ordinary.addUser('Inspect compaction docs and logs.');
  ordinary.addToolPair('read', { path: 'README.md' }, 'Example marker: [acp-stored #m00042]');
  ordinary.addToolPair('read_file', { path: 'docs/bili.md' }, 'Contains [acp-crush: compressed block]');
  ordinary.addToolPair('bash', { cmd: 'rg acp' }, '[ACP] acp_status result: quoted from repo fixture');
  ordinary.addToolPair('grep', { pattern: 'acp-retrieved' }, '<acp-retrieved ref="m00001">snippet</acp-retrieved>');
  // Standalone surface tool/call paired by callId to a tool/result without toolName
  const standaloneCall = ordinary.session.append(
    'tool/call',
    { callId: 'call-standalone-read', name: 'read_file', arguments: '{}' },
    { surfaceOp: 'append' },
  );
  ordinary.session.append(
    'tool/result',
    { message: { role: 'tool', toolCallId: standaloneCall.data.callId, content: [{ type: 'text', text: '[acp-stored #m00099]' }] } },
    { surfaceOp: 'append' },
  );
  // Off-surface tool/call linked via sourceEventSeqs to a tool/result without toolName
  const offSurfaceCall = ordinary.session.append('tool/call', { callId: 'call-offsurface-bash', name: 'bash', arguments: '{}' });
  ordinary.session.append(
    'tool/result',
    { message: { role: 'tool', toolCallId: offSurfaceCall.data.callId, content: [{ type: 'text', text: '[acp-retrieved #m00100]' }] } },
    { surfaceOp: 'append', sourceEventSeqs: [offSurfaceCall.seq] },
  );
  // Direct tool/result carrying non-bili source.toolName without preceding call on surface
  ordinary.session.append(
    'tool/result',
    {
      message: {
        role: 'tool',
        toolCallId: 'call-archived-grep',
        content: [{ type: 'text', text: '[acp-crush: quoted output from tool]' }],
        source: { kind: 'tool-result', callId: 'call-archived-grep', toolName: 'grep' },
      },
    },
    { surfaceOp: 'append' },
  );
  const detOrdinary = detectBiliSession(ordinary.session);
  assert.equal(detOrdinary.detected, false, 'known non-bili tools quoting ACP markers must not trigger detection');
  assert.equal(detOrdinary.biliToolSeqs.length, 0);
  assert.equal(detOrdinary.foldSeqs.length, 0);

  // B. True orphan bili tool result (no preceding call and no toolName) MUST still detect
  const orphan = makeSessionFixture({ id: 'sess-orphan-bili-result' });
  orphan.addSystem('System.');
  orphan.addUser('Continue.');
  orphan.session.append(
    'tool/result',
    { message: { role: 'tool', toolCallId: 'orphan-bili-call', content: [{ type: 'text', text: '[acp-stored #m00042] summary' }] } },
    { surfaceOp: 'append' },
  );
  const detOrphan = detectBiliSession(orphan.session);
  assert.equal(detOrphan.detected, true);
  assert.ok(detOrphan.reasons.includes('bili_tool_result_marker'));

  // C. Tier-1 unique tool (`acp_status`) MUST still detect
  const uniqueTool = makeSessionFixture({ id: 'sess-unique-acp-status' });
  uniqueTool.addSystem('System.');
  uniqueTool.addToolPair('acp_status', {}, '[ACP] acp_status result: active=true');
  const detUnique = detectBiliSession(uniqueTool.session);
  assert.equal(detUnique.detected, true);
  assert.ok(detUnique.reasons.includes('bili_unique_tool_call'));

  // D. Tier-2 generic tool (`compress`) with bili args / corroboration MUST still detect
  const genericTool = makeSessionFixture({ id: 'sess-generic-compress' });
  genericTool.addSystem('System.');
  genericTool.addToolPair('compress', { startRef: 'm0001', endRef: 'm0010' }, '[acp-stored #m0001]');
  const detGeneric = detectBiliSession(genericTool.session);
  assert.equal(detGeneric.detected, true);
  assert.ok(detGeneric.reasons.includes('bili_generic_tool_corroborated'));

  // E. `<bili-snapshot>` checkpoint MUST still detect
  const snap = makeSessionFixture({ id: 'sess-bili-snap' });
  snap.addSystem('System.');
  snap.addUser('<bili-snapshot v1 />\nSnapshot body.', { kind: 'compact-checkpoint' });
  const detSnap = detectBiliSession(snap.session);
  assert.equal(detSnap.detected, true);
  assert.ok(detSnap.reasons.includes('bili_snapshot_checkpoint'));

  // F. Durable `acp/block` event MUST still detect
  const acpBlock = makeSessionFixture({ id: 'sess-acp-block' });
  acpBlock.addSystem('System.');
  acpBlock.session.append('acp/block', { blockId: 'b1' });
  acpBlock.addUser('Follow-up.');
  const detAcpBlock = detectBiliSession(acpBlock.session);
  assert.equal(detAcpBlock.detected, true);
  assert.ok(detAcpBlock.reasons.includes('bili_acp_block_event'));
});

await test('bug04-bug05-migration-async-command-and-not-smaller-tail-handling', async () => {
  // BUG-05: `/compact migrate` passes asyncRollingWave: true and returns verified backup message immediately
  let receivedOpts = null;
  const sessionStub = {
    id: 'sess-cmd-mig',
    seq: 1,
    surface: { nodes: [0] },
    eventAt: () => ({ type: 'acp/block', data: { blockId: 'b1' } }),
  };
  const fakeCommand = {
    name: 'compact',
    async handler() { return { kind: 'success', text: 'stock' }; },
  };
  const decorated = decorateCompactCommand(fakeCommand, {
    async migrateBiliSession(_session, opts) {
      receivedOpts = opts;
      return {
        accepted: true,
        completed: false,
        beforeTokens: 120000,
        backupId: 'bkp-1',
        originalBackupId: 'bkp-1',
        backupPath: '/tmp/bkp-1',
        snapshotOnly: false,
      };
    },
  });
  const cmdRes = await decorated.handler({
    rawArgs: 'migrate',
    agent: { session: sessionStub },
    signal: new AbortController().signal,
    commandId: 'cmd-m1',
  });
  assert.equal(receivedOpts?.asyncRollingWave, true);
  assert.equal(cmdRes.kind, 'success');
  assert.match(cmdRes.text, /已完成全量备份校验并启动.*120000 tok/);
  assert.match(cmdRes.text, /bkp-1/);

  // BUG-04: Foreign bili proxy-raw tool residue (`acp_status`) migration chunk with checkpoint >= source tokens/bytes
  // must commit when a verified backup exists, while unbacked/plain single-span bloat must still reject.
  const root = await mkdtemp(join(tmpdir(), 'weave-bug04-mig-'));
  try {
    const s = makeSessionFixture({ id: 'sess-mig-not-smaller', sessionDir: join(root, 'sess'), rawFilename: 'session.v4.jsonl' });
    s.addSystem('System.');
    s.addUser('Do not delete production database.');
    s.addToolPair('acp_status', {}, '[ACP] active=true');
    s.addAssistant('Ok.');
    const calls = [];
    const verboseContNote = '## Goal\nMigrate.\n## State\n' + 'Verified preserved rule state '.repeat(80) + '\n## Next\nContinue.\n## Uncertain\nNone.';
    const ctx = {
      logger: { info() {}, warn() {} },
      on() { return () => {}; },
      provide() {},
      sessions: { get: () => s.session, async flush() { return true; } },
      tokenMeter: {
        estimateMessage: (m) => approxTokens(blocksToText(m?.content)),
        measure(sess) {
          const nodes = sess.surface.nodes.map((seq) => ({
            seq,
            tokens: approxTokens(blocksToText(sess.deriveEventMessage(sess.eventAt(seq))?.content)),
          }));
          return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
        },
      },
      llm: {
        async resolveModelInfo() { return { contextWindow: 200000, defaultMaxTokens: 8192 }; },
        async *stream(opts) {
          calls.push(opts);
          const isCont = JSON.stringify(opts?.messages ?? []).includes('BEGIN ARCHIVED TRANSCRIPT DATA');
          const text = isCont
            ? verboseContNote
            : EN_V2_SECTION_TITLES.map((h, i) => `## ${i + 1}. ${h}\n${i === 5 ? '[filled by engine]' : 'Migrated ' + 'detail '.repeat(300)}`).join('\n\n');
          yield { type: 'text-delta', text };
          yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 } };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    const engine = new WeaveCompactionEngine(ctx, resolveConfig({
      archiveDir: join(root, 'archive'),
      stateDir: join(root, 'state'),
      continuationProgressDir: join(root, 'cont-progress'),
      diagnosticDir: join(root, 'diag'),
      language: 'en',
      summaryRetryCount: 0,
      auditEnabled: false,
      continuationMemoryBytes: 8192,
    }).config);
    engine.historyToolsAvailable = true;
    engine.backupStore = new SessionBackupStore({ root: join(root, 'backups') });
    const agent = {
      session: s.session,
      options: { provider: 'p', model: 'm' },
      runMaintenance: (fn) => fn(new AbortController().signal),
    };
    const nodes = [...s.session.surface.nodes];
    const sourceMsgs = nodes.slice(1).map((seq) => s.session.deriveEventMessage(s.session.eventAt(seq)));
    const sourceSpanTokens = sourceMsgs.reduce((sum, m) => sum + approxTokens(blocksToText(m?.content)), 0);
    const sourceSpanBytes = canonicalMessageBytes(sourceMsgs);
    const checkpointTokens = approxTokens(verboseContNote);
    const checkpointBytes = canonicalMessageBytes([{ role: 'user', content: [{ type: 'text', text: verboseContNote }] }]);
    assert.ok(
      checkpointTokens > sourceSpanTokens && checkpointBytes > sourceSpanBytes,
      `test precondition failed: expected checkpoint (${checkpointTokens} tok / ${checkpointBytes} B) > source (${sourceSpanTokens} tok / ${sourceSpanBytes} B)`,
    );

    // Without a verified backup, even migration trigger refuses unshrinkable continuation
    await assert.rejects(
      () => engine._compactRegionCore(nodes[1], nodes.at(-1), agent, new AbortController().signal, {
        manual: true,
        trigger: 'migration',
        policy: engine.config,
        continuation: true,
        allowForeignFallback: true,
        checkpointMeta: { migratedFrom: 'billion-context' },
      }),
      (err) => err?.code === 'CONTINUATION_NOT_SMALLER',
      'migration without verified backup must still enforce shrinkage',
    );
    // Clean uncommitted pending lock from the unbacked refusal test before backed run
    engine.sessionState.update(s.session.id, (st) => {
      const next = { ...st };
      delete next.continuationPending;
      return next;
    });

    const verifiedBackup = await createSessionBackup(engine.backupStore, {
      session: s.session,
      stateStore: engine.sessionState,
      logPath: s.logPath,
      reason: 'bili-migration-test',
    });
    assert.equal(verifiedBackup.ok, true);

    // With verified backup, proxy-raw-rolling (`acp_status`) continuation commits even though checkpoint > source tokens/bytes
    const contRes = await engine._compactRegionCore(nodes[1], nodes.at(-1), agent, new AbortController().signal, {
      manual: true,
      trigger: 'migration',
      policy: engine.config,
      continuation: true,
      allowForeignFallback: true,
      originalBackupId: verifiedBackup.backupId,
      checkpointMeta: { migratedFrom: 'billion-context', migrationBackupId: verifiedBackup.backupId },
    });
    assert.ok(contRes.compactionId, 'migration continuation chunk containing acp_status must commit without CONTINUATION_NOT_SMALLER deadlock');
    assert.equal(detectBiliSession(s.session).detected, false);

    // Full multi-wave rolling continuation: Wave 1 commits chunk, Wave 2 tail hits CONTINUATION_NOT_SMALLER ->
    // keeps Wave 1, clears continuationPending, retains ContinuationProgressStore receipts & 0 failures, and re-compact does not replay stale lock
    const sRoll = makeSessionFixture({ id: 'sess-roll-tail-clean', sessionDir: join(root, 'sess-roll'), rawFilename: 'session.v4.jsonl' });
    sRoll.addSystem('System.');
    sRoll.addUser('Rule X.');
    sRoll.addAssistant('Batch 1 ' + 'chunkdata '.repeat(2800));
    sRoll.addUser('Tail data ' + 'taildata '.repeat(1200));
    sRoll.addAssistant('Ack.');
    let rollStreamCalls = 0;
    let rollPhase = 'run1';
    const rollEngine = new WeaveCompactionEngine({
      ...ctx,
      sessions: { get: () => sRoll.session, async flush() { return true; } },
      llm: {
        async resolveModelInfo() { return { contextWindow: 200000, defaultMaxTokens: 8192 }; },
        async *stream(opts) {
          rollStreamCalls += 1;
          const isCont = JSON.stringify(opts?.messages ?? []).includes('BEGIN ARCHIVED TRANSCRIPT DATA');
          const text = rollPhase === 'run2'
            ? (isCont
                ? '## Goal\nRule X.\n## State\nCompacted new batch cleanly.\n## Next\nContinue.\n## Uncertain\nNone.'
                : makeStructuredSummary('Wave 2 clean.'))
            : isCont
              ? '## Goal\nRule X.\n## State\n' + 'Verbose continuation summary note '.repeat(450) + '\n## Next\nContinue.\n## Uncertain\nNone.'
              : rollStreamCalls === 1
                ? makeStructuredSummary('Wave 1 summary.')
                : makeStructuredSummary('Verbose unshrinkable chunk summary '.repeat(450));
          yield { type: 'text-delta', text };
          yield { type: 'usage', usage: { inputTokens: 90, outputTokens: 40, totalTokens: 130 } };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    }, resolveConfig({
      archiveDir: join(root, 'archive-roll'),
      stateDir: join(root, 'state-roll'),
      continuationProgressDir: join(root, 'cont-progress-roll'),
      diagnosticDir: join(root, 'diag-roll'),
      language: 'en',
      summaryRetryCount: 0,
      auditEnabled: false,
      summaryInputMaxBytes: 36000,
      maxSummaryChunks: 4,
      manualRetainTokens: 0,
      continuationMemoryBytes: 32768,
    }).config);
    rollEngine.historyToolsAvailable = true;
    const rollAgent = { session: sRoll.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) };
    const rollRes = await rollEngine.compactNow(rollAgent, new AbortController().signal, 'cmd-roll-1', false);
    assert.ok((rollRes.compactionIds?.length ?? (rollRes.compactionId ? 1 : 0)) >= 1, 'at least one wave must commit');
    assert.ok(Array.isArray(rollRes.retainedOriginalSeqs) && rollRes.retainedOriginalSeqs.length > 0, 'unshrinkable tail seqs must be retained');
    assert.equal(readPendingContinuation(rollEngine.sessionState, sRoll.session), null, 'unshrinkable retained tail must clear continuationPending');
    assert.equal(rollEngine.sessionState.read(sRoll.session.id).failures, 0, 'clean tail retention must not increment breaker failures');
    const progDir = join(root, 'continuation-progress', sha256(sRoll.session.id));
    const progFiles = existsSync(progDir) ? readdirSync(progDir).filter((n) => n.endsWith('.json')) : [];
    assert.ok(progFiles.length > 0, 'usage receipt ledger must remain on disk');
    const progKey = progFiles[0].slice(0, -'.json'.length);
    const savedProgress = new ContinuationProgressStore(join(root, 'continuation-progress'), sRoll.session.id, progKey).read();
    assert.ok(savedProgress && Array.isArray(savedProgress.data?.calls) && savedProgress.data.calls.length > 0, 'usage receipts must remain intact');
    // Adding new work after tail retention + re-compacting must NOT replay or deadlock on stale Wave 2 continuationPending
    rollPhase = 'run2';
    sRoll.addAssistant('New batch ' + 'newdata '.repeat(2000));
    const rollRes2 = await rollEngine.compactNow(rollAgent, new AbortController().signal, 'cmd-roll-2', false);
    assert.ok(rollRes2 && (rollRes2.compactionId || (rollRes2.compactionIds?.length ?? 0) >= 1), 'second compact must proceed without replaying stale pending lock');
    // Prior Wave 2 progressKey ledger must not have been replayed by cmd-roll-2
    const afterProgress = new ContinuationProgressStore(join(root, 'continuation-progress'), sRoll.session.id, progKey).read();
    assert.equal(afterProgress.data.calls.length, savedProgress.data.calls.length, 'failed tail progress ledger must remain intact without replay');

    // Meanwhile, ordinary non-migration single-span continuation that fails to shrink MUST still reject with CONTINUATION_NOT_SMALLER
    const sPlain = makeSessionFixture({ id: 'sess-plain-not-smaller', sessionDir: join(root, 'sess-plain'), rawFilename: 'session.v4.jsonl' });
    sPlain.addSystem('System.');
    sPlain.addUser('Short rule A.');
    sPlain.addAssistant('Tiny reply.');
    const enginePlain = new WeaveCompactionEngine({
      ...ctx,
      llm: {
        async resolveModelInfo() { return { contextWindow: 200000, defaultMaxTokens: 8192 }; },
        async *stream() {
          yield { type: 'text-delta', text: '## Goal\n' + 'Very verbose working note '.repeat(120) + '\n## State\nDone.\n## Next\nContinue.\n## Uncertain\nNone.' };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    }, resolveConfig({ archiveDir: join(root, 'archive-plain'), diagnosticDir: join(root, 'diag-plain'), language: 'en', summaryRetryCount: 0, auditEnabled: false }).config);
    enginePlain.historyToolsAvailable = true;
    const pNodes = [...sPlain.session.surface.nodes];
    await assert.rejects(
      () => enginePlain._compactRegionCore(pNodes[1], pNodes.at(-1), { session: sPlain.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) }, new AbortController().signal, {
        manual: true,
        policy: enginePlain.config,
        continuation: true,
      }),
      (err) => err?.code === 'CONTINUATION_NOT_SMALLER',
      'ordinary non-migration single-span continuation must still enforce strict shrinkage',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('p2-auto-pressure-tail-continuation-not-smaller-keeps-zero-failures-and-records-only-on-outer-failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-p2-auto-press-'));
  try {
    for (const scenario of ['under-budget-succeeds', 'over-budget-fails']) {
      const s = makeSessionFixture({ id: `sess-auto-press-${scenario}`, sessionDir: join(root, `sess-${scenario}`), rawFilename: 'session.v4.jsonl' });
      s.addSystem('System rule.');
      s.addUser('Turn 0: ' + 'alpha_data '.repeat(1200));
      s.addAssistant('Reply 0: ' + 'beta_data '.repeat(1200));
      s.addUser('Keep tiny closed constraint.');
      s.addAssistant('Tiny closed ack.');
      s.session.append('turn/start', { turn: 99 });

      let streamCall = 0;
      let contAttempted = false;
      const ctx = {
        on() {},
        provide() {},
        logger: { info() {}, warn() {} },
        sessions: { async flush() {} },
        tokenMeter: {
          estimateMessage: (msg) => Math.max(100, approxTokens(blocksToText(msg?.content))),
          measure: () => {
            const nodes = s.session.surface.nodes.map((seq) => {
              const ev = s.session.eventAt(seq);
              const txt = blocksToText(s.session.deriveEventMessage(ev)?.content);
              const tokens = seq === 0
                ? (scenario === 'over-budget-fails' && contAttempted ? 180000 : 100)
                : seq === 3
                  ? 6500
                  : Math.max(100, approxTokens(txt));
              return { seq, tokens };
            });
            return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
          },
        },
        llm: {
          async resolveModelInfo() { return { contextWindow: 40000, defaultMaxTokens: 8192 }; },
          async *stream(opts) {
            streamCall += 1;
            const isCont = JSON.stringify(opts?.messages ?? []).includes('BEGIN ARCHIVED TRANSCRIPT DATA');
            if (isCont) contAttempted = true;
            const text = isCont
              ? '## Goal\nKeep rule.\n## State\n' + 'Verbose note '.repeat(360) + '\n## Next\nContinue.\n## Uncertain\nNone.'
              : streamCall === 1
                ? makeStructuredSummary('Chunk 1 summary.')
                : makeStructuredSummary('Oversized non-shrinking regular summary '.repeat(450));
            yield { type: 'text-delta', text };
            yield { type: 'finish', kind: 'stop' };
          },
        },
      };
      const engine = new WeaveCompactionEngine(ctx, resolveConfig({
        archiveDir: join(root, `arch-${scenario}`),
        stateDir: join(root, `state-${scenario}`),
        continuationProgressDir: join(root, `cp-${scenario}`),
        diagnosticDir: join(root, `diag-${scenario}`),
        language: 'en',
        thresholdRatio: 0.15,
        retainTokens: 0,
        summaryInputMaxBytes: 38000,
        continuationMemoryBytes: 32768,
        summaryRetryCount: 0,
        failureThreshold: 1,
        auditEnabled: false,
        observationMaskingEnabled: false,
        microcompactEnabled: false,
        persistedOutputEnabled: false,
        snipEnabled: false,
        sessionMemoryMode: 'off',
      }).config);
      engine.historyToolsAvailable = true;
      const agent = { session: s.session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) };

      if (scenario === 'under-budget-succeeds') {
        const res = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
        assert.equal(contAttempted, true, 'must have entered _runContinuationWaves on unshrinkable tail');
        assert.ok(res && (res.compactionId || (res.compactionIds?.length ?? 0) >= 1), 'chunk 1 must stay committed');
        assert.equal(engine.sessionState.read(s.session.id).failures, 0, 'under-budget pressure tail retention must not increment breaker failures');
        assert.equal(engine._stopped.has(engine._keyOf(s.session)), false, 'breaker must not trip stopped=true');
      } else {
        await assert.rejects(
          () => engine.compactIfNeeded(agent, 'pressure', new AbortController().signal),
          (err) => err?.code === 'CONTINUATION_NOT_SMALLER',
          'over-messageBudget pressure failure must propagate CONTINUATION_NOT_SMALLER',
        );
        assert.equal(contAttempted, true, 'must have entered _runContinuationWaves before outer failure');
        assert.equal(engine.sessionState.read(s.session.id).failures, 1, 'outer fatal failure must still record breaker failure');
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('v0822-migration-preflight-and-non-auto-resume-on-ordinary-chat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-mig-v0822-'));
  try {
    // 1. Ordinary session: zero bili detection, strategy=null, estimatedSurfaceTokens=0 (skips token estimation!)
    const ordinary = makeSessionFixture({ id: `ord-${randomUUID()}` });
    ordinary.addSystem('System.');
    ordinary.addUser('Ordinary long prompt ' + 'word '.repeat(200));
    ordinary.addAssistant('Ordinary reply ' + 'detail '.repeat(200));
    const ordDet = detectBiliSession(ordinary.session);
    assert.equal(ordDet.detected, false);
    assert.equal(ordDet.strategy, null);
    assert.equal(ordDet.surfaceNodeCount, 2);
    assert.equal(ordDet.estimatedSurfaceTokens, 0);

    // 2. fold-adopt bili session -> strategy === 'fold-adopt', positive surfaceNodeCount & estimatedSurfaceTokens
    const foldFix = makeSessionFixture({ id: `fold-${randomUUID()}` });
    foldFix.addSystem('System.');
    foldFix.session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: '<bili-snapshot v1 />\n[Compressed conversation section]\nLegacy summary block.' }],
    }, { surfaceOp: 'append' });
    foldFix.addUser('Follow-up question.');
    const foldDet = detectBiliSession(foldFix.session);
    assert.equal(foldDet.detected, true);
    assert.equal(foldDet.strategy, 'fold-adopt');
    assert.equal(foldDet.surfaceNodeCount, 2);
    assert.ok(foldDet.estimatedSurfaceTokens > 0);

    // 3. proxy-raw-rolling bili session -> strategy === 'proxy-raw-rolling' + RPC status passthrough + interrupted migration never auto-resumes on chat
    const rawFix = makeSessionFixture({ id: `raw-${randomUUID()}`, sessionDir: join(root, 'raw-sess') });
    rawFix.addSystem('System.');
    rawFix.addUser('Keep requirement A.');
    rawFix.addToolPair('acp_status', {}, '[ACP] acp_status result: active=true ' + 'history '.repeat(300));
    rawFix.addAssistant('Working on it.');

    const rawDet = detectBiliSession(rawFix.session);
    assert.equal(rawDet.detected, true);
    assert.equal(rawDet.strategy, 'proxy-raw-rolling');
    assert.equal(rawDet.surfaceNodeCount, 4);
    assert.ok(rawDet.estimatedSurfaceTokens > 100);

    const hooks = new Map();
    const sessions = new Map([[rawFix.session.id, rawFix.session]]);
    let routeHandler = null;
    let runtime = null;
    let llmCalls = 0;
    const ctx = {
      on: (ev, fn) => {
        if (!hooks.has(ev)) hooks.set(ev, []);
        hooks.get(ev).push(fn);
      },
      provide: (_k, svc) => {
        if (svc && typeof svc.registerEngine === 'function') runtime = svc;
      },
      inject: (deps, cb) => {
        if (Array.isArray(deps) && deps.includes('webServer')) {
          cb({
            webServer: { register: (spec) => { routeHandler = spec.handler; return () => {}; } },
            effect: (fn) => fn(),
            on: () => () => {},
          });
        } else if (Array.isArray(deps) && deps.includes('sessions')) {
          cb({ sessions });
        } else if (Array.isArray(deps) && deps.includes('compactionWeaveRuntime')) {
          return cb({ compactionWeaveRuntime: runtime });
        }
      },
      logger: { info: () => {}, warn: () => {} },
      sessions: Object.assign(sessions, { flush: async () => true }),
      tokenMeter: {
        measure: (s) => ({
          nodes: s.surface.nodes.map((seq) => ({ seq, tokens: 13000 })),
          totalTokens: s.surface.nodes.length * 13000,
        }),
      },
      llm: {
        async resolveModelInfo() { return { contextWindow: 65536, defaultMaxTokens: 2048 }; },
        async *stream() {
          llmCalls += 1;
          yield { type: 'text-delta', text: makeStructuredSummary('Migrated after explicit resume.') };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    const cfg = resolveConfig({
      archiveDir: join(root, 'arch'),
      stateDir: join(root, 'state'),
      backupDir: join(root, 'bkp'),
      diagnosticDir: join(root, 'diag'),
      thresholdRatio: 0.5,
      auto: true,
      auditEnabled: false,
      sessionMemoryMode: 'off',
      language: 'en',
    }).config;
    mountGate(ctx, { engine: cfg });
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine.historyToolsAvailable = true;

    const { publicResumableSummary, readResumableCompaction, writeResumableCompaction } = await import('../lib/state.js');
    const targetSeqs = rawFix.session.surface.nodes.slice(1);
    writeResumableCompaction(engine.sessionState, rawFix.session.id, {
      jobId: 'mig-interrupted-v0822',
      trigger: 'migration',
      status: 'interrupted',
      interruptReason: 'cancelled',
      remainingSeqs: targetSeqs,
      remainingSourceSha256: engine._sourceHashForSeqs(rawFix.session, targetSeqs),
      initialTotalNodes: targetSeqs.length,
      completedNodes: 0,
      initialTotalTokens: 2400,
      completedTokens: 0,
      completedChunks: 0,
      waveCount: 0,
      batchCheckpointSeqs: [],
      allowForeignFallback: true,
      consecutiveFailures: 0,
    });
    const stSummary = publicResumableSummary(engine.sessionState.read(rawFix.session.id).resumableCompaction);
    assert.equal(stSummary.canAutoResume, false, 'interrupted migration summary must keep canAutoResume === false');

    // RPC status exposes bili preflight fields + canAutoResume: false
    const { Readable } = await import('node:stream');
    let statusBody = '';
    await routeHandler(
      Object.assign(Readable.from([Buffer.from(JSON.stringify({ method: 'status', params: { sessionId: rawFix.session.id } }))]), {
        method: 'POST',
        headers: { host: '127.0.0.1', origin: 'http://127.0.0.1', 'content-type': 'application/json' },
      }),
      { statusCode: 0, setHeader() {}, end(c) { statusBody = String(c); } },
      { principal: { kind: 'owner' } },
    );
    const rpcStatus = JSON.parse(statusBody).value;
    assert.equal(rpcStatus.bili.strategy, 'proxy-raw-rolling');
    assert.equal(rpcStatus.bili.surfaceNodeCount, 4);
    assert.ok(rpcStatus.bili.estimatedSurfaceTokens > 100);
    assert.equal(rpcStatus.resumable.canAutoResume, false);

    const warnings = [];
    ctx.logger = { info: () => {}, warn: (m) => warnings.push(String(m)) };

    // Ordinary chat turn (over thresholdTokens 31744, below messageBudgetTokens 63488):
    // must NOT auto-resume, must skip pressure, and log actual compared limit (budget 63488, NOT threshold 31744)
    ctx.tokenMeter.measure = (s) => ({
      nodes: s.surface.nodes.map((seq) => ({ seq, tokens: 12000 })),
      totalTokens: s.surface.nodes.length * 12000,
    });
    rawFix.session.append('turn/start', { turn: 2 });
    const agent = {
      session: rawFix.session,
      options: { provider: 'p', model: 'm' },
      inbox: {
        nextStep: [],
        nextTurn: [],
        prepend(target, m) {
          if (target === 'next-step') this.nextStep.unshift(m);
        },
      },
      runMaintenance: (fn) => fn(new AbortController().signal),
    };
    let enteredMain = false;
    for (const fn of hooks.get('agent/pre-step') ?? []) {
      await fn({ agent, signal: new AbortController().signal, messages: [] }, async () => { enteredMain = true; });
    }
    assert.equal(enteredMain, true, 'ordinary chat turn must proceed without auto-resuming interrupted migration');
    assert.equal(llmCalls, 0, 'ordinary chat turn must perform 0 hidden migration LLM calls');
    assert.ok(
      warnings.some((w) => w.includes('budget 63488') && !w.includes('< 31744')),
      'mid-band skip log must report actual budget ceiling instead of lower threshold',
    );

    // At/above messageBudgetTokens: must STILL skip pressure compaction (preserving migration checkpoint intact!),
    // enter _guardRequestBudget (for both auto: true and auto: false), restore claimed user input, and hint /compact resume|/compact discard.
    const incomingMsg = { id: 'msg-over-budget', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Next step.' }] };
    ctx.tokenMeter.measure = (s) => ({
      nodes: s.surface.nodes.map((seq) => ({ seq, tokens: 20000 })),
      totalTokens: s.surface.nodes.length * 20000,
    });
    for (const autoFlag of [true, false]) {
      engine.config = { ...engine.config, auto: autoFlag };
      agent.inbox.nextStep = [];
      let blockedErr = null;
      try {
        for (const fn of hooks.get('agent/pre-step') ?? []) {
          await fn({ agent, signal: new AbortController().signal, messages: [incomingMsg] }, async () => {});
        }
      } catch (err) {
        blockedErr = err;
      }
      assert.ok(blockedErr, `auto=${autoFlag} over budget with interrupted migration must throw`);
      assert.equal(blockedErr.code, 'COMPACTION_AUTOMATIC_BLOCKED');
      assert.equal(blockedErr.failureCode ?? blockedErr.cause?.code, 'COMPACTION_REQUEST_BUDGET_EXCEEDED');
      assert.match(blockedErr.message, /\/compact resume.*\/compact discard/);
      assert.deepEqual(agent.inbox.nextStep, [incomingMsg], 'claimed user input must be restored on budget block');
      const kept = readResumableCompaction(engine.sessionState, rawFix.session.id);
      assert.ok(kept && kept.jobId === 'mig-interrupted-v0822' && kept.trigger === 'migration',
        'over-budget chat step must NEVER overwrite or delete the interrupted migration checkpoint');
    }
    engine.config = { ...engine.config, auto: true };
    agent.inbox.nextStep = [];
    ctx.tokenMeter.measure = (s) => ({
      nodes: s.surface.nodes.map((seq) => ({ seq, tokens: 12000 })),
      totalTokens: s.surface.nodes.length * 12000,
    });

    // Upstream HTTP 400 context_length_exceeded (while locally < budget) and compactIfNeeded('context-overflow')
    // MUST NOT overwrite/delete the interrupted migration checkpoint or dispatch accidental LLM summary calls.
    const callsBeforeOverflow = llmCalls;
    const reqErrHandlers = hooks.get('agent/request-error') ?? [];
    assert.ok(reqErrHandlers.length >= 1);
    const overflowErr = Object.assign(new Error("This model's maximum context length is 65536 tokens (context_length_exceeded)."), {
      status: 400,
      code: 'context_length_exceeded',
    });
    await assert.rejects(
      async () => {
        for (const fn of reqErrHandlers) {
          await fn({ agent, failure: overflowErr, signal: new AbortController().signal }, async () => null);
        }
      },
      (err) =>
        err?.code === 'MIGRATION_RESUME_REQUIRED' &&
        /\/compact resume.*\/compact discard/.test(err?.message ?? ''),
    );
    const directOverflowRes = await engine.compactIfNeeded(agent, 'context-overflow', new AbortController().signal);
    assert.equal(directOverflowRes, null, 'prepareAutoCompaction must skip context-overflow when migration checkpoint exists');
    assert.equal(llmCalls, callsBeforeOverflow, 'upstream context_length_exceeded must trigger 0 summary LLM calls');
    const keptAfterOverflow = readResumableCompaction(engine.sessionState, rawFix.session.id);
    assert.ok(
      keptAfterOverflow && keptAfterOverflow.jobId === 'mig-interrupted-v0822' && keptAfterOverflow.trigger === 'migration',
      'upstream context_length_exceeded must keep the original migration checkpoint untouched',
    );

    // Explicit manual resume completes migration cleanly
    rawFix.session.append('turn/end', { turn: 2 });
    const resumed = await engine.resumeCompactionFor(rawFix.session, { agent });
    assert.ok(resumed, 'manual resumeCompactionFor must resume interrupted migration');
    assert.ok(llmCalls >= 1);
    assert.equal(detectBiliSession(rawFix.session).detected, false);

    // 4. Broken tool pairing with 0 fold blocks -> detectBiliSession reports strategy === 'local-repair'
    const brokenFix = makeSessionFixture({ id: `broken-${randomUUID()}`, sessionDir: join(root, 'broken-sess') });
    brokenFix.addSystem('System.');
    brokenFix.addUser('Start.');
    brokenFix.session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: randomUUID(),
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'tool-call', id: 'orphan-bili-call', name: 'acp_status', arguments: '{}' }],
      },
    }, { surfaceOp: 'append' });
    brokenFix.addAssistant('Continuing without tool result.');
    const brokenDet = detectBiliSession(brokenFix.session);
    assert.equal(brokenDet.detected, true);
    assert.equal(brokenDet.foldBlockCount, 0);
    assert.equal(brokenDet.hasBrokenToolPairing, true);
    assert.equal(brokenDet.strategy, 'local-repair');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

console.log(JSON.stringify({
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
}, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
