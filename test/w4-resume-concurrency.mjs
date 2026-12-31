import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { WeaveCompactionEngine } from '../lib/engine.js';
import { diagnosticFor, failureExplanation } from '../lib/failure-diagnostics.js';
import { resolveConfig } from '../lib/config.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { EN_V2_SECTION_TITLES } from '../lib/validate.js';
import {
  readResumableCompaction,
  writeResumableCompaction,
  publicResumableSummary,
} from '../lib/state.js';
import { bindContinuationProgress, clearPendingContinuation, freezeContinuation, readPendingContinuation } from '../lib/continuation-pending.js';
import { ContinuationProgressStore } from '../lib/continuation-progress.js';
import { hasContinuation } from '../lib/continuation.js';
import { createSessionBackup, summarizeBackups } from '../lib/session-backup.js';
import { apply as applyRootPlugin, SUMMARY_RPC_PATH } from '../lib/index.js';
import { apply as applyCompactCommand, decorateCompactCommand } from '../lib/command-compact.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

const HEADINGS = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function makeValidSummary(note = 'Preserve strict integer cents.') {
  const placeholderIdx = HEADINGS.length === 4 ? 3 : 5;
  return HEADINGS.map((h, i) => `${h}\n${i === placeholderIdx ? '[filled by engine]' : note}`).join('\n\n');
}

function makeValidContinuation(note = 'Preserve strict integer cents.') {
  return [
    `## Goal\n${note}`,
    '## State\nEarlier turns archived cleanly.',
    '## Next\nContinue remaining implementation.',
    '## Uncertain\nNo unresolved conflicts.',
  ].join('\n\n');
}

function makeFakeSession(id, initialEvents = []) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };

  function applySurface(ev, surfaceOp) {
    if (!surfaceOp) return;
    if (surfaceOp === 'append' || surfaceOp.op === 'append') {
      surface.nodes.push(ev.seq);
    } else if (surfaceOp.op === 'replace') {
      const sIdx = surface.nodes.indexOf(surfaceOp.startSeq);
      const eIdx = surface.nodes.indexOf(surfaceOp.endSeq);
      if (sIdx < 0 || eIdx < sIdx) {
        throw new Error(`not found in surface: ${surfaceOp.startSeq}-${surfaceOp.endSeq}`);
      }
      surface.nodes.splice(sIdx, eIdx - sIdx + 1, ev.seq);
      surface.replaceGeneration += 1;
    }
  }

  const session = {
    id,
    surface,
    get seq() {
      return events.length;
    },
    eventAt(seq) {
      return events[seq];
    },
    snapshotEvents() {
      return [...events];
    },
    deriveEventMessage(ev) {
      if (!ev) return undefined;
      if (ev.type === 'user/message') return ev.data;
      if (ev.type === 'system/message' || ev.type === 'assistant/message' || ev.type === 'tool/result') {
        return ev.data?.message;
      }
      return undefined;
    },
    toolHistory() {
      return [];
    },
    requestHeader() {
      return this._header;
    },
    _header: {
      config: { provider: 'p', model: 'm', maxTokens: 4096, reasoningEffort: 'high' },
      tools: [],
    },
    append(type, data, opts = {}) {
      const ev = { seq: events.length, time: Date.now(), type, data, ...opts };
      events.push(ev);
      applySurface(ev, opts.surfaceOp);
      return ev;
    },
  };
  for (const item of initialEvents) {
    session.append(item.type, item.data, item.opts);
  }
  return session;
}

function addSystem(session, text = 'System prompt.') {
  return session.append(
    'system/message',
    { message: { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text }] } },
    { surfaceOp: 'append' },
  );
}

function addUser(session, text) {
  return session.append(
    'user/message',
    { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
    { surfaceOp: 'append' },
  );
}

function addAssistant(session, text, { provider = 'p', model = 'm' } = {}) {
  return session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: { id: randomUUID(), role: 'assistant', source: { kind: 'model', provider, model }, content: [{ type: 'text', text }] },
    },
    { surfaceOp: 'append' },
  );
}

function addToolPair(session, name, outputText) {
  const callId = `call-${randomUUID().slice(0, 8)}`;
  const asst = session.append(
    'assistant/message',
    {
      turn: 1,
      step: 1,
      message: {
        id: randomUUID(),
        role: 'assistant',
        source: { kind: 'model', provider: 'p', model: 'm' },
        content: [{ type: 'tool-call', callId, toolName: name, args: {} }],
      },
    },
    { surfaceOp: 'append' },
  );
  const tc = session.append('tool/call', { turn: 1, step: 1, callId, name, arguments: '{}' });
  const tr = session.append(
    'tool/result',
    {
      turn: 1,
      step: 1,
      message: {
        id: randomUUID(),
        role: 'tool',
        toolCallId: callId,
        source: { kind: 'tool', callId },
        content: [{ type: 'text', text: outputText }],
      },
    },
    { surfaceOp: 'append', sourceEventSeqs: [tc.seq] },
  );
  return { asst, tc, tr };
}

async function createFixture({
  config = {},
  windowTokens = 200000,
  streamHandler = null,
  headerConfig = null,
  groups = 6,
  groupSize = 55000,
  openTurn = false,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'weave-w4-'));
  const sessionId = `w4-${randomUUID().slice(0, 8)}`;
  const session = makeFakeSession(sessionId);
  if (headerConfig) {
    session._header = { config: { provider: 'p', model: 'm', maxTokens: 4096, ...headerConfig }, tools: [] };
  }

  addSystem(session, 'Stable system context.');
  if (openTurn) session.append('turn/start', { turn: 1 });
  for (let i = 0; i < groups; i += 1) {
    addUser(session, `Task step ${i}: Preserve strict integer cents.`);
    addAssistant(session, `Chunk ${i} payload: ` + 'x'.repeat(groupSize));
  }
  addUser(session, 'Continue working on the final tail.');

  const listeners = new Map();
  const calls = [];
  const flushes = [];
  const cancelRecords = [];
  const inboxQueue = [];

  const ctx = {
    provide() {},
    get() {
      return undefined;
    },
    on(eventName, fn) {
      if (!listeners.has(eventName)) listeners.set(eventName, []);
      listeners.get(eventName).push(fn);
    },
    logger: { info() {}, warn() {}, error() {} },
    sessions: {
      get: (id) => (id === session.id ? session : undefined),
      async flush(s) {
        flushes.push(s.id);
        return true;
      },
    },
    tokenMeter: {
      estimateMessage: (m) => approxTokens(blocksToText(m?.content)),
      measure(s) {
        const nodes = s.surface.nodes.map((seq) => {
          const msg = s.deriveEventMessage(s.eventAt(seq));
          return { seq, tokens: approxTokens(blocksToText(msg?.content)) };
        });
        return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
      },
    },
    llm: {
      async resolveModelInfo() {
        return { contextWindow: windowTokens, defaultMaxTokens: 8192 };
      },
      async *stream(opts) {
        const idx = calls.length;
        calls.push({
          idx,
          provider: opts.provider,
          model: opts.model,
          reasoningEffort: opts.reasoningEffort,
          messages: opts.messages,
          signal: opts.signal,
        });
        if (streamHandler) {
          yield* streamHandler(opts, idx, calls);
          return;
        }
        yield { type: 'text-delta', text: makeValidSummary() };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };

  const resolved = resolveConfig({
    archiveDir: join(root, 'archive'),
    language: 'en',
    summaryInputMaxBytes: 120000,
    summaryRetryCount: 0,
    summaryRetryDelayMs: 10,
    ...config,
  }).config;

  const engine = new WeaveCompactionEngine(ctx, resolved);
  engine.historyToolsAvailable = true;
  engine.log = () => {};

  const agent = {
    session,
    options: { provider: 'p', model: 'm' },
    inbox: {
      nextStep: inboxQueue,
      nextTurn: [],
      prepend(_slot, msg) {
        inboxQueue.unshift(msg);
      },
    },
    cancel(reason, opts) {
      cancelRecords.push({ reason, opts });
    },
    async runMaintenance(fn) {
      return fn(new AbortController().signal);
    },
  };

  return {
    root,
    session,
    engine,
    ctx,
    agent,
    calls,
    flushes,
    listeners,
    cancelRecords,
    inboxQueue,
    async dispose() {
      engine.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function createRpcHarness(root, engine, session) {
  const registeredRoutes = [];
  const providedServices = new Map();
  const rootListeners = new Map();
  const sessionLogPath = join(root, 'host-sessions', `${session.id}.v4.jsonl`);

  const rootCtx = {
    logger: { info() {}, warn() {}, error() {} },
    on(name, fn) {
      if (!rootListeners.has(name)) rootListeners.set(name, []);
      rootListeners.get(name).push(fn);
    },
    provide(name, svc) {
      providedServices.set(name, svc);
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === session.id ? session : undefined), flush: async () => true };
      if (name === 'sessionPersistence') {
        return {
          locate: () => ({ kind: 'jsonl', path: sessionLogPath }),
          findLog: async () => ({ currentPath: sessionLogPath }),
          tracker: { writers: new Map() },
        };
      }
      if (name === 'connection') return { admit: () => ({ peer: { principal: { kind: 'owner' } } }) };
      return providedServices.get(name);
    },
    inject(deps, cb) {
      if (deps.includes('webServer')) {
        cb({
          effect: (fn) => fn(),
          webServer: {
            register(route) {
              registeredRoutes.push(route);
            },
          },
        });
      }
    },
  };

  applyRootPlugin(rootCtx, {
    summaryConfigPath: join(root, 'summary-config.json'),
    engine: { archiveDir: join(root, 'archive') },
    logPath: join(root, 'gate.jsonl'),
  });

  const runtime = providedServices.get('compactionWeaveRuntime');
  assert.ok(runtime, 'compactionWeaveRuntime must be provided');
  engine.progressTracker = runtime.progressTracker;
  engine.backupStore = runtime.backupStore;
  runtime.registerEngine(engine);

  const route = registeredRoutes.find((r) => r.path === SUMMARY_RPC_PATH);
  assert.ok(route, 'single RPC route must be registered');

  async function rpc(method, params = {}) {
    const body = Buffer.from(JSON.stringify({ method, params }), 'utf8');
    const req = new EventEmitter();
    req.method = 'POST';
    req.socket = { remoteAddress: '127.0.0.1' };
    req.headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', 'content-type': 'application/json' };
    let statusCode = 200;
    let payload = '';
    const headers = new Map();
    const res = {
      get statusCode() {
        return statusCode;
      },
      set statusCode(code) {
        statusCode = code;
      },
      setHeader(k, v) {
        headers.set(String(k).toLowerCase(), v);
      },
      writeHead(code) {
        statusCode = code;
      },
      end(chunk) {
        if (chunk) payload += String(chunk);
      },
    };
    const done = route.handler(req, res);
    req.emit('data', body);
    req.emit('end');
    await done;
    const parsed = JSON.parse(payload);
    return { statusCode, ok: parsed.ok, body: parsed.value, error: parsed.error };
  }

  return { rpc, runtime, sessionLogPath };
}

await test('full-fold-reports-resume-instead-of-claiming-new-tail-was-folded', async () => {
  const f = await createFixture({
    config: { summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 5, groupSize: 55000,
    streamHandler: async function* (_opts, idx) {
      if (idx === 1) throw Object.assign(new Error('interrupted'), { code: 'SUMMARY_TIMEOUT' });
      yield { type: 'text-delta', text: makeValidSummary() };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  try {
    await assert.rejects(() => f.engine.compactNow(f.agent, new AbortController().signal));
    assert.ok(readResumableCompaction(f.engine.sessionState, f.session.id));
    addUser(f.session, 'Keep this new message outside the saved range.');
    const tail = f.session.surface.nodes.at(-1);
    const cmd = decorateCompactCommand({ name: 'compact', handler() {} }, f.engine);
    const result = await cmd.handler({ rawInput: '/compact --all', agent: f.agent, signal: new AbortController().signal });
    assert.equal(result.kind, 'success', result.text);
    assert.ok(f.session.surface.nodes.includes(tail));
    assert.match(result.text, /Resumed saved range|断点/);
    assert.doesNotMatch(result.text, /已折叠尾部保留区/);
  } finally {
    await f.dispose();
  }
});

// ── 1. Interrupted manual /compact -> auto-resumes in agent/pre-step (even with auto: false)
await test('w4-01-interrupted-manual-auto-resumes-in-pre-step-with-auto-false', async () => {
  let failOnce = true;
  const f = await createFixture({
    config: { auto: false, summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 5,
    groupSize: 55000,
    streamHandler: async function* (_opts, idx) {
      if (idx === 1 && failOnce) {
        failOnce = false;
        throw Object.assign(new Error('transient upstream drop'), { code: 'SUMMARY_TIMEOUT' });
      }
      yield { type: 'text-delta', text: makeValidSummary() };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  try {
    await assert.rejects(() => f.engine.compactNow(f.agent, new AbortController().signal));
    assert.equal(f.session.surface.replaceGeneration, 1, 'chunk 0 must remain committed');

    const saved = readResumableCompaction(f.engine.sessionState, f.session.id);
    assert.ok(saved, 'resumableCompaction must be persisted after mid-batch failure');
    assert.equal(saved.status, 'interrupted');
    assert.equal(saved.interruptReason, 'timeout');
    assert.equal(saved.completedChunks, 1);
    assert.equal(publicResumableSummary(saved).canAutoResume, true);

    // Spy on proactive.consume and _compactBeforeResume to verify both are skipped on auto-resume step
    let proactiveCalled = false;
    let idleCalled = false;
    f.engine.proactive.consume = async () => {
      proactiveCalled = true;
      return null;
    };
    f.engine._compactBeforeResume = async () => {
      idleCalled = true;
      return null;
    };

    // Simulate next user turn starting: turn/start is open, new message is in pre-step payload
    f.session.append('turn/start', { turn: 2 });
    const newUserMsg = { id: 'new-msg-1', role: 'user', content: [{ type: 'text', text: 'Next user turn question' }] };
    const preStep = f.listeners.get('agent/pre-step')[0];
    let nextCalled = false;
    await preStep({ agent: f.agent, signal: new AbortController().signal, messages: [newUserMsg] }, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, 'pre-step must proceed to model request after auto-resuming');
    assert.equal(proactiveCalled, false, 'proactive must be skipped on resumable step');
    assert.equal(idleCalled, false, 'idle resume must be skipped on resumable step');
    assert.equal(readResumableCompaction(f.engine.sessionState, f.session.id), null, 'resumable job must clear on completion');
    assert.ok(f.session.surface.replaceGeneration >= 2, 'remaining chunks must commit during pre-step auto-resume');
    assert.equal(f.inboxQueue.length, 0, 'claimed input must not be requeued on success');
  } finally {
    await f.dispose();
  }
});

// ── 2. Interrupted pressure -> UI resume-compaction RPC (openTurn === null, NO disk observation mask)
await test('w4-02-interrupted-pressure-resumes-via-ui-rpc-idle-no-disk-mask', async () => {
  let failChunk1 = true;
  const f = await createFixture({
    openTurn: true,
    // Keep post-chunk-0 live tokens (~59K) above thresholdTokens (44K) so this test
    // exercises above-threshold pressure interruption (v0.9.1 defers below-threshold round-2 failures).
    windowTokens: 88000,
    config: { auto: true, thresholdRatio: 0.5, headroomTokens: 4000, summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 5,
    groupSize: 55000,
    streamHandler: async function* (opts, idx) {
      if (idx === 1 && failChunk1) {
        failChunk1 = false;
        throw Object.assign(new Error('simulated mid-pressure timeout'), { code: 'SUMMARY_TIMEOUT' });
      }
      const sysText = JSON.stringify(opts.messages?.[0] ?? '');
      const text = sysText.includes('## Goal') ? makeValidContinuation() : makeValidSummary();
      yield { type: 'text-delta', text };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  try {
    // Also append a large tool pair so Stage 1 masking WOULD trigger if not guarded on idle/resume
    addToolPair(f.session, 'read_file', 'LARGE_TOOL_OUTPUT '.repeat(800));

    await assert.rejects(() => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal));
    assert.ok(f.session.surface.replaceGeneration >= 1);

    // Close the turn so session is now idle (openTurn === null)
    f.session.append('turn/end', { turn: 1 });
    const saved = readResumableCompaction(f.engine.sessionState, f.session.id);
    assert.ok(saved, 'pressure interruption must persist resumableCompaction');
    assert.equal(saved.status, 'interrupted');

    const harness = createRpcHarness(f.root, f.engine, f.session);
    const st1 = await harness.rpc('status', { sessionId: f.session.id });
    assert.equal(st1.statusCode, 200);
    assert.equal(st1.body.resumable?.status, 'interrupted');
    assert.equal(st1.body.resumable?.canAutoResume, true);

    const eventsBeforeResume = f.session.snapshotEvents().length;
    const resumed = await harness.rpc('resume-compaction', { sessionId: f.session.id });
    assert.equal(resumed.statusCode, 200);
    assert.equal(resumed.body.accepted, true);
    assert.equal(resumed.body.alreadyRunning, false);

    // Wait until background asyncRollingWave finishes
    for (let i = 0; i < 400 && (harness.runtime.progressTracker.hasActiveRun(f.session.id) || f.engine._busy.has(f.session)); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const st2 = await harness.rpc('status', { sessionId: f.session.id });
    assert.equal(st2.body.active, false);
    assert.equal(st2.body.resumable, null, 'resumable must be null after RPC resume completes');

    const newEvents = f.session.snapshotEvents().slice(eventsBeforeResume);
    assert.equal(
      newEvents.some((ev) => ev.type === 'tool/result' || ev.type === 'compaction/prune'),
      false,
      'idle RPC resume with openTurn === null must NEVER write observation mask or tool/result events',
    );
  } finally {
    await f.dispose();
  }
});

// ── 3. Active cancel-compaction RPC stops in-flight compaction without rolling back committed chunk
await test('w4-03-active-cancel-compaction-rpc-pauses-without-rollback', async () => {
  let resolveChunk1Started;
  const chunk1Started = new Promise((r) => {
    resolveChunk1Started = r;
  });

  const f = await createFixture({
    config: { summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 5,
    groupSize: 55000,
    streamHandler: async function* (opts, idx) {
      if (idx === 1) {
        resolveChunk1Started();
        await new Promise((resolve, reject) => {
          if (opts.signal?.aborted) {
            reject(opts.signal.reason ?? Object.assign(new Error('aborted'), { code: 'ABORTED' }));
            return;
          }
          opts.signal?.addEventListener(
            'abort',
            () => reject(opts.signal.reason ?? Object.assign(new Error('aborted'), { code: 'ABORTED' })),
            { once: true },
          );
        });
      }
      yield { type: 'text-delta', text: makeValidSummary() };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  try {
    const harness = createRpcHarness(f.root, f.engine, f.session);
    const outerAbort = new AbortController();
    const compactPromise = f.engine.compactNow(f.agent, outerAbort.signal);
    compactPromise.catch(() => {});
    try {
      await chunk1Started;

      // Duplicate resume while running must return alreadyRunning: true
      const dup = await harness.rpc('resume-compaction', { sessionId: f.session.id });
      assert.equal(dup.ok, true);
      assert.equal(dup.body.accepted, true);
      assert.equal(dup.body.alreadyRunning, true);

      const cancelRes = await harness.rpc('cancel-compaction', { sessionId: f.session.id });
      assert.equal(cancelRes.ok, true);
      assert.equal(cancelRes.body.cancelled, true);
      assert.ok(cancelRes.body.runId);

      await assert.rejects(() => compactPromise);
    } finally {
      outerAbort.abort();
    }
    assert.equal(f.session.surface.replaceGeneration, 1, 'already-committed chunk 0 must NOT be rolled back');

    const saved = readResumableCompaction(f.engine.sessionState, f.session.id);
    assert.ok(saved, 'cancelled run must persist resumableCompaction');
    assert.equal(saved.status, 'interrupted');
    assert.equal(saved.interruptReason, 'cancelled');
    assert.equal(saved.completedChunks, 1);

    // Resume completes remaining chunks cleanly
    const finished = await f.engine.resumeCompactionFor(f.session, { agent: f.agent, manualRetry: true });
    assert.ok(finished);
    assert.equal(readResumableCompaction(f.engine.sessionState, f.session.id), null);
    assert.ok(f.session.surface.replaceGeneration >= 2);
  } finally {
    await f.dispose();
  }
});

// ── 4. discard-resume clears BOTH resumableCompaction & continuationPending while keeping originalBackupId intact
await test('w4-04-discard-resume-clears-both-and-preserves-original-backup', async () => {
  const f = await createFixture({ groups: 3, groupSize: 10000 });
  try {
    const harness = createRpcHarness(f.root, f.engine, f.session);
    await mkdir(join(f.root, 'host-sessions'), { recursive: true });
    await writeFile(harness.sessionLogPath, '{"header":true}\n', 'utf8');

    const backup = await createSessionBackup(harness.runtime.backupStore, {
      session: f.session,
      logPath: harness.sessionLogPath,
      reason: 'bili-migration',
    });
    assert.equal(backup.ok, true);
    const originalBackupId = summarizeBackups(harness.runtime.backupStore, f.session.id).originalBackupId;
    assert.equal(originalBackupId, backup.backupId);

    const targetSeqs = f.session.surface.nodes.slice(1, -1);
    freezeContinuation(f.engine.sessionState, f.session, targetSeqs, 10000);
    writeResumableCompaction(f.engine.sessionState, f.session.id, {
      jobId: 'job-discard-1',
      trigger: 'migration',
      status: 'interrupted',
      interruptReason: 'cancelled',
      remainingSeqs: targetSeqs,
      remainingSourceSha256: f.engine._sourceHashForSeqs(f.session, targetSeqs),
      initialTotalNodes: targetSeqs.length,
      completedNodes: 0,
      initialTotalTokens: 5000,
      completedTokens: 0,
      completedChunks: 0,
      waveCount: 0,
      batchCheckpointSeqs: [],
      originalBackupId,
      consecutiveFailures: 0,
    });
    assert.ok(readPendingContinuation(f.engine.sessionState, f.session));
    assert.ok(readResumableCompaction(f.engine.sessionState, f.session.id));

    // Missing confirmDiscard must be rejected
    const denied = await harness.rpc('discard-resume', { sessionId: f.session.id });
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, 'CONFIRMATION_REQUIRED');

    // Confirmed discard clears BOTH while preserving original backup on disk
    const cleared = await harness.rpc('discard-resume', { sessionId: f.session.id, confirmDiscard: true });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.body.discarded, true);
    assert.equal(cleared.body.clearedContinuation, true);
    assert.equal(readResumableCompaction(f.engine.sessionState, f.session.id), null);
    assert.equal(readPendingContinuation(f.engine.sessionState, f.session), null);
    assert.equal(summarizeBackups(harness.runtime.backupStore, f.session.id).originalBackupId, originalBackupId);
    assert.equal(existsSync(backup.backupPath), true, 'original backup file must remain untouched on disk');
  } finally {
    await f.dispose();
  }
});

// ── 5. paused_budget does NOT auto-resume on agent/pre-step; resumes only on explicit /compact or RPC
await test('w4-05-paused-budget-skips-pre-step-auto-resume-and-resumes-on-explicit-manual', async () => {
  const f = await createFixture({ config: { auto: false, summaryConcurrency: 1 }, groups: 3, groupSize: 20000 });
  try {
    const seqs = f.session.surface.nodes.slice(1, -1);
    writeResumableCompaction(f.engine.sessionState, f.session.id, {
      jobId: 'job-budget-1',
      trigger: 'manual',
      status: 'paused_budget',
      interruptReason: 'budget_exhausted',
      remainingSeqs: seqs,
      remainingSourceSha256: f.engine._sourceHashForSeqs(f.session, seqs),
      initialTotalNodes: seqs.length + 2,
      completedNodes: 2,
      initialTotalTokens: 20000,
      completedTokens: 8000,
      completedChunks: 1,
      waveCount: 0,
      batchCheckpointSeqs: [],
      consecutiveFailures: 0,
    });
    assert.equal(publicResumableSummary(readResumableCompaction(f.engine.sessionState, f.session.id)).canAutoResume, false);

    // Pre-step must NOT auto-resume paused_budget and must NOT charge any LLM calls
    f.session.append('turn/start', { turn: 2 });
    let nextCalled = false;
    await f.listeners.get('agent/pre-step')[0](
      { agent: f.agent, signal: new AbortController().signal, messages: [] },
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, true);
    assert.equal(f.calls.length, 0, 'paused_budget must never trigger hidden LLM calls on pre-step');
    assert.equal(readResumableCompaction(f.engine.sessionState, f.session.id)?.status, 'paused_budget');

    // Close turn and invoke explicit manual /compact -> resumes & completes
    f.session.append('turn/end', { turn: 2 });
    const res = await f.engine.compactNow(f.agent, new AbortController().signal);
    assert.ok(res);
    assert.ok(f.calls.length >= 1);
    assert.equal(readResumableCompaction(f.engine.sessionState, f.session.id), null);
  } finally {
    await f.dispose();
  }
});

// ── 6. paused_failure stops blocking chat after failureThreshold; recovers cleanly on manual retry
await test('w4-06-paused-failure-stops-blocking-chat-and-recovers-on-manual-resume', async () => {
  let broken = true;
  const f = await createFixture({
    config: { auto: false, failureThreshold: 2, summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 4,
    groupSize: 55000,
    streamHandler: async function* (_opts, idx) {
      if (broken && idx >= 1) {
        throw new Error('simulated model outage');
      }
      yield { type: 'text-delta', text: makeValidSummary() };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  try {
    // 1st run: chunk 0 commits, chunk 1 fails -> consecutiveFailures = 1, status = 'interrupted'
    await assert.rejects(() => f.engine.compactNow(f.agent, new AbortController().signal));
    const after1 = readResumableCompaction(f.engine.sessionState, f.session.id);
    assert.equal(after1?.status, 'interrupted');
    assert.equal(after1?.consecutiveFailures, 1);

    // 2nd run (auto-resume attempt via pre-step): fails again -> reaches failureThreshold=2 -> paused_failure!
    f.session.append('turn/start', { turn: 2 });
    await assert.rejects(() =>
      f.listeners.get('agent/pre-step')[0](
        { agent: f.agent, signal: new AbortController().signal, messages: [] },
        () => {},
      ),
    );
    const after2 = readResumableCompaction(f.engine.sessionState, f.session.id);
    assert.equal(after2?.status, 'paused_failure');
    assert.equal(after2?.consecutiveFailures, 2);
    assert.equal(publicResumableSummary(after2).canAutoResume, false);

    // 3rd turn: pre-step must NOT block chat or send LLM calls while paused_failure!
    const callsBefore3 = f.calls.length;
    let nextCalled = false;
    await f.listeners.get('agent/pre-step')[0](
      { agent: f.agent, signal: new AbortController().signal, messages: [] },
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, true, 'paused_failure must allow normal chat to proceed unblocked');
    assert.equal(f.calls.length, callsBefore3, 'paused_failure must not issue automatic retries');

    // User fixes model -> explicit manual resume resets consecutiveFailures & breaker and succeeds
    f.session.append('turn/end', { turn: 2 });
    broken = false;
    const resumed = await f.engine.resumeCompactionFor(f.session, { agent: f.agent, manualRetry: true });
    assert.ok(resumed);
    assert.equal(readResumableCompaction(f.engine.sessionState, f.session.id), null);
    assert.equal(f.engine.sessionState.read(f.session.id).stopped, false);
  } finally {
    await f.dispose();
  }
});

// ── 7. Idempotent committed-prefix advancement (crash between chunk commit & state update) + drift safety
await test('w4-07-idempotent-committed-prefix-advancement-and-drift-invalidation', async () => {
  const f = await createFixture({ config: { summaryConcurrency: 1 }, groups: 4, groupSize: 20000 });
  try {
    const allRange = f.session.surface.nodes.slice(1, -1);
    const chunk0End = allRange[3]; // first 2 user/assistant pairs
    const preCommitSeqs = [...allRange];

    // Commit chunk 0 directly (places a native weave- compact-checkpoint before chunk 1 seqs)
    const c0 = await f.engine._compactRegionCore(preCommitSeqs[0], chunk0End, f.agent, new AbortController().signal, {
      manual: true,
      policy: f.engine.config,
    });
    assert.ok(c0?.compactionId?.startsWith('weave-'));
    const callsAfterChunk0 = f.calls.length;

    // Simulate crash between chunk 0 commit and resumableCompaction state update:
    // remainingSeqs STILL contains chunk 0's already-replaced seqs followed by chunk 1's live seqs.
    writeResumableCompaction(f.engine.sessionState, f.session.id, {
      jobId: 'job-idempotent-prefix',
      trigger: 'manual',
      status: 'interrupted',
      interruptReason: 'crash',
      remainingSeqs: preCommitSeqs,
      remainingSourceSha256: '0'.repeat(64), // stale pre-commit hash for full span
      initialTotalNodes: preCommitSeqs.length,
      completedNodes: 0,
      initialTotalTokens: 30000,
      completedTokens: 0,
      completedChunks: 0,
      waveCount: 0,
      batchCheckpointSeqs: [],
      consecutiveFailures: 0,
    });

    const resumed = await f.engine.resumeCompactionFor(f.session, { agent: f.agent, manualRetry: true });
    assert.ok(resumed, 'must advance past Weave-committed prefix and resume remaining tail');
    assert.equal(f.calls.length, callsAfterChunk0 + 1, 'must only summarize remaining tail, never re-summarize chunk 0');
    assert.equal(readResumableCompaction(f.engine.sessionState, f.session.id), null);

    // Negative drift check: a non-Weave or non-contiguous history change must invalidate & clear stale resumable job
    const drifted = writeResumableCompaction(f.engine.sessionState, f.session.id, {
      jobId: 'job-drifted',
      trigger: 'manual',
      status: 'interrupted',
      interruptReason: 'crash',
      remainingSeqs: [999, f.session.surface.nodes.at(-1)],
      remainingSourceSha256: 'f'.repeat(64),
      initialTotalNodes: 2,
      completedNodes: 0,
      initialTotalTokens: 1000,
      completedTokens: 0,
      completedChunks: 0,
      waveCount: 0,
      batchCheckpointSeqs: [],
      consecutiveFailures: 0,
    });
    assert.ok(drifted);
    const driftRes = await f.engine.resumeCompactionFor(f.session, { agent: f.agent, manualRetry: true });
    assert.equal(driftRes, null, 'drifted resumable job must be invalidated rather than corrupting history');
    assert.equal(readResumableCompaction(f.engine.sessionState, f.session.id), null);
  } finally {
    await f.dispose();
  }
});

// ── 8. Multi-chunk concurrent execution: overlap, strictly ordered commits, 429 AIMD, 401 abort, effort='low'
await test('w4-08-concurrent-overlap-ordered-commit-429-aimd-401-abort-and-effort-low', async () => {
  // (a) Overlap + strictly ordered commits + reasoningEffort downgrade ('high' -> 'low')
  let inFlight = 0;
  let maxInFlight = 0;
  const delays = [5, 70, 35, 10, 10, 10]; // chunk 3 finishes fastest, chunk 1 slowest
  const fxA = await createFixture({
    config: { summaryConcurrency: 3, summaryReasoningEffort: 'low', cacheMaxCheckpoints: 10 },
    headerConfig: { reasoningEffort: 'high' },
    groups: 8,
    groupSize: 55000,
    streamHandler: async function* (_opts, idx) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, delays[idx] ?? 10));
        yield { type: 'text-delta', text: makeValidSummary() };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } finally {
        inFlight -= 1;
      }
    },
  });
  try {
    const chunkUpdates = [];
    const tokenUpdates = [];
    const origUpdateA = fxA.engine.progressTracker.update.bind(fxA.engine.progressTracker);
    fxA.engine.progressTracker.update = (sid, patch, opts) => {
      if (Number.isInteger(patch?.chunkIndex)) {
        chunkUpdates.push({ index: patch.chunkIndex, total: patch.chunkTotal ?? null, phase: patch.phase ?? null });
      }
      if (Number.isFinite(patch?.currentTokens)) {
        tokenUpdates.push(patch.currentTokens);
      }
      return origUpdateA(sid, patch, opts);
    };
    const res = await fxA.engine.compactNow(fxA.agent, new AbortController().signal);
    assert.ok(res);
    assert.ok(fxA.calls.length >= 4, `expected >= 4 chunks, got ${fxA.calls.length}`);
    assert.ok(maxInFlight >= 2, `expected parallel worker overlap (maxInFlight >= 2), got ${maxInFlight}`);
    assert.ok(
      fxA.calls.every((c) => c.reasoningEffort === 'low'),
      `all same-route summary calls must downgrade reasoningEffort high->low, got ${fxA.calls.map((c) => c.reasoningEffort)}`,
    );

    // Verify chunkIndex/chunkTotal and currentTokens advance monotonically as concurrent chunks commit
    const concurrentIndices = chunkUpdates.filter((u) => u.total !== null && u.total >= 4);
    const distinctIndices = [...new Set(concurrentIndices.map((u) => u.index))];
    assert.ok(
      distinctIndices.length >= 3 && distinctIndices.includes(2) && distinctIndices.includes(3) && distinctIndices.includes(4),
      `chunkIndex must advance monotonically (2 -> 3 -> 4...), got ${JSON.stringify(concurrentIndices)}`,
    );
    for (let i = 1; i < concurrentIndices.length; i += 1) {
      assert.ok(
        concurrentIndices[i].index >= concurrentIndices[i - 1].index,
        `chunkIndex must never regress during concurrent commits: ${JSON.stringify(concurrentIndices)}`,
      );
      assert.equal(concurrentIndices[i].total, concurrentIndices[0].total, 'chunkTotal must stay stable across concurrent wave');
    }
    assert.ok(
      tokenUpdates.length >= 2 && tokenUpdates.at(-1) < tokenUpdates[0],
      `currentTokens must refresh downward across commits, got ${JSON.stringify(tokenUpdates)}`,
    );

    // Verify strictly ascending shadowedRange commit order in session event log
    const summaryEvents = fxA.session.snapshotEvents().filter((e) => e.type === 'compaction/summary');
    assert.ok(summaryEvents.length >= 4);
    for (let i = 1; i < summaryEvents.length; i += 1) {
      assert.ok(
        summaryEvents[i].data.shadowedRange.start > summaryEvents[i - 1].data.shadowedRange.end,
        `commits must be strictly ascending: prev=${JSON.stringify(summaryEvents[i - 1].data.shadowedRange)} cur=${JSON.stringify(summaryEvents[i].data.shadowedRange)}`,
      );
    }
  } finally {
    await fxA.dispose();
  }

  // (b) HTTP 429 AIMD drop to concurrency 1 + recovery
  let threw429 = false;
  let observedRateLimited = false;
  let observedDropToOne = false;
  const fx429 = await createFixture({
    config: { summaryConcurrency: 3, summaryRetryCount: 1, summaryRetryDelayMs: 25, cacheMaxCheckpoints: 10 },
    groups: 8,
    groupSize: 55000,
    streamHandler: async function* (_opts, idx) {
      if (idx === 1 && !threw429) {
        threw429 = true;
        throw Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429, code: 'RATE_LIMIT' });
      }
      await new Promise((r) => setTimeout(r, 15));
      yield { type: 'text-delta', text: makeValidSummary() };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  try {
    const origUpdate = fx429.engine.progressTracker.update.bind(fx429.engine.progressTracker);
    fx429.engine.progressTracker.update = (sid, patch, opts) => {
      if (patch?.rateLimited === true) observedRateLimited = true;
      if (observedRateLimited && patch?.concurrency === 1) observedDropToOne = true;
      return origUpdate(sid, patch, opts);
    };
    const res = await fx429.engine.compactNow(fx429.agent, new AbortController().signal);
    assert.ok(res);
    assert.equal(threw429, true);
    assert.equal(observedRateLimited, true, '429 must mark progress tracker rateLimited=true');
    assert.equal(observedDropToOne, true, '429 AIMD must drop concurrency to 1');
  } finally {
    await fx429.dispose();
  }

  // (c) Fatal 401 auth error aborts sibling workers immediately and pauses with paused_failure
  const siblingAborted = [];
  const fx401 = await createFixture({
    config: { summaryConcurrency: 3, summaryRetryCount: 0, cacheMaxCheckpoints: 10 },
    groups: 8,
    groupSize: 55000,
    streamHandler: async function* (opts, idx) {
      if (idx === 0) {
        yield { type: 'text-delta', text: makeValidSummary() };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (idx === 1) {
        await new Promise((r) => setTimeout(r, 15));
        throw Object.assign(new Error('HTTP 401 Unauthorized: Invalid API key'), { status: 401, code: 'UNAUTHORIZED' });
      }
      // Sibling workers (idx >= 2): wait to observe immediate abort from pool
      await new Promise((resolve, reject) => {
        const onAbort = () => {
          siblingAborted.push(idx);
          reject(opts.signal.reason ?? Object.assign(new Error('aborted'), { code: 'ABORTED' }));
        };
        if (opts.signal?.aborted) onAbort();
        else opts.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  try {
    await assert.rejects(() => fx401.engine.compactNow(fx401.agent, new AbortController().signal));
    assert.equal(fx401.session.surface.replaceGeneration, 1, 'chunk 0 stays committed; sibling chunks must not commit');
    assert.ok(siblingAborted.length >= 1, 'in-flight sibling workers must be aborted immediately on 401');
    const saved = readResumableCompaction(fx401.engine.sessionState, fx401.session.id);
    assert.equal(saved?.status, 'paused_failure', 'fatal 401 auth error must persist paused_failure');
  } finally {
    await fx401.dispose();
  }
});

// ── 9. P0 guards (concurrent turn cancel, post-end-seed orphan lock) + _tryHierarchicalFold resilience + CLI subcommands
await test('w4-09-p0-guards-hierarchical-fold-resilience-and-cli-subcommands', async () => {
  // (a) Cold-session bili-migrate concurrent turn guard (agent/status cancels racing turn with keepInbox: true)
  const f = await createFixture({ groups: 2, groupSize: 10000 });
  try {
    const statusHook = f.listeners.get('agent/status')[0];
    f.engine._busy.add(f.session);
    statusHook({ status: 'running', agent: f.agent });
    f.engine._busy.delete(f.session);
    assert.equal(f.cancelRecords.length, 1, 'running turn during active _busy compaction/migration must be cancelled');
    assert.equal(f.cancelRecords[0].opts?.keepInbox, true, 'must preserve inbox (keepInbox: true)');

    // (b) agent/status post-end-seed orphan lock non-deadlock:
    // Unmatched weave- compaction/start BEFORE session/end-seed must NOT deadlock turns
    f.cancelRecords.length = 0;
    f.session.append('compaction/start', { compactionId: 'weave-historic-orphan', turn: null });
    f.session.append('session/end-seed', {});
    statusHook({ status: 'running', agent: f.agent });
    assert.equal(f.cancelRecords.length, 0, 'pre-end-seed orphan compaction/start must NOT deadlock new turns');

    // Unmatched weave- compaction/start AFTER session/end-seed MUST still block new turns
    f.session.append('compaction/start', { compactionId: 'weave-live-orphan', turn: null });
    statusHook({ status: 'running', agent: f.agent });
    assert.equal(f.cancelRecords.length, 1, 'post-end-seed unmatched weave compaction/start must block new turns');
    assert.equal(f.cancelRecords[0].opts?.keepInbox, true);
  } finally {
    await f.dispose();
  }

  // (c) _tryHierarchicalFold skips wrapped SUMMARY_ALL_FAILED without aborting compaction or tripping breaker
  let foldFailuresTriggered = 0;
  const richSummary = makeValidSummary(
    'Preserve strict integer cents. ' + 'Detailed architectural checkpoint notes covering verified module boundaries. '.repeat(25),
  );
  const fxFold = await createFixture({
    config: { summaryConcurrency: 1, cacheMaxCheckpoints: 2, summaryRetryCount: 0 },
    groups: 8,
    groupSize: 55000,
    streamHandler: async function* (opts) {
      // Detect folding call: folds >= 2 prior checkpoints without an Incremental span prefix note
      const serialized = JSON.stringify(opts.messages);
      const isFoldCall =
        (serialized.split('This is an automatically generated checkpoint condensing an earlier span').length - 1) >= 2 &&
        !serialized.includes('Incremental span:');
      if (isFoldCall) {
        foldFailuresTriggered += 1;
        throw new Error('simulated fold provider failure');
      }
      yield { type: 'text-delta', text: richSummary };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  try {
    const res = await fxFold.engine.compactNow(fxFold.agent, new AbortController().signal);
    assert.ok(res, 'compaction must still succeed when optional hierarchical fold fails');
    assert.ok(foldFailuresTriggered >= 1, 'must have actually entered _tryHierarchicalFold and hit failure');
    assert.equal(
      fxFold.engine.sessionState.read(fxFold.session.id).failures,
      0,
      'skipped optional fold failure must NOT increment failure breaker count',
    );
  } finally {
    await fxFold.dispose();
  }

  // (d) /compact resume | cancel | discard CLI subcommands in lib/command-compact.js
  const fxCli = await createFixture({ groups: 2, groupSize: 10000 });
  try {
    let wrappedHandler = null;
    const cmdCtx = {
      commands: {
        register(def) {
          wrappedHandler = def.handler;
          return () => {};
        },
      },
      compaction: fxCli.engine,
      effect(fn) {
        return fn();
      },
      loader: {
        async import() {
          return {
            apply(hostCtx) {
              hostCtx.commands.register({
                name: 'compact',
                handler: async () => ({ kind: 'success', text: 'host' }),
              });
            },
          };
        },
      },
    };
    await applyCompactCommand(cmdCtx);
    assert.ok(wrappedHandler, 'command-compact must wrap /compact handler');

    // /compact cancel when idle
    const cancelIdle = await wrappedHandler({ rawArgs: 'cancel', agent: fxCli.agent, signal: new AbortController().signal });
    assert.equal(cancelIdle.kind, 'success');

    // /compact resume when nothing pending
    const resumeNone = await wrappedHandler({ rawArgs: 'resume', agent: fxCli.agent, signal: new AbortController().signal });
    assert.equal(resumeNone.kind, 'success');

    // /compact discard clears saved resumable job
    const targetSeqs = fxCli.session.surface.nodes.slice(1, -1);
    writeResumableCompaction(fxCli.engine.sessionState, fxCli.session.id, {
      jobId: 'job-cli-1',
      trigger: 'manual',
      status: 'interrupted',
      interruptReason: 'cancelled',
      remainingSeqs: targetSeqs,
      remainingSourceSha256: fxCli.engine._sourceHashForSeqs(fxCli.session, targetSeqs),
      initialTotalNodes: targetSeqs.length,
      completedNodes: 0,
      initialTotalTokens: 3000,
      completedTokens: 0,
      completedChunks: 0,
      waveCount: 0,
      batchCheckpointSeqs: [],
      consecutiveFailures: 0,
    });
    const discardRes = await wrappedHandler({ rawArgs: 'discard', agent: fxCli.agent, signal: new AbortController().signal });
    assert.equal(discardRes.kind, 'success');
    assert.equal(readResumableCompaction(fxCli.engine.sessionState, fxCli.session.id), null);
  } finally {
    await fxCli.dispose();
  }
});

// ── 10. Issue #54: resumeCompactionFor sync & asyncRollingWave failures emit single redacted diagnostic + structured warn log
await test('w4-10-resume-sync-and-async-failures-emit-single-diagnostic-and-redacted-warn', async () => {
  const synthSk = 'sk-' + 'resumeSecretKey1234567890abcdef';
  const synthBearer = 'Bearer ' + 'resumeBearerSecret987654321';
  const synthCookie = 'Cookie: auth_sid=resumeCookieSecret111; theme=dark';
  const rawProse = 'Assistant response: confidential merger roadmap';

  const seedInterruptedJob = (f) => {
    const seqs = f.session.surface.nodes.slice(1, -1);
    writeResumableCompaction(f.engine.sessionState, f.session.id, {
      jobId: `job-${randomUUID().slice(0, 8)}`,
      trigger: 'manual',
      status: 'interrupted',
      interruptReason: 'timeout',
      remainingSeqs: seqs,
      remainingSourceSha256: f.engine._sourceHashForSeqs(f.session, seqs),
      initialTotalNodes: seqs.length,
      completedNodes: 0,
      initialTotalTokens: 40000,
      completedTokens: 0,
      completedChunks: 0,
      waveCount: 0,
      batchCheckpointSeqs: [],
      consecutiveFailures: 0,
    });
  };

  // (a) Synchronous resume failure with raw prose + credentials in error
  const fSync = await createFixture({
    windowTokens: 120000,
    config: { auto: false, summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 4,
    groupSize: 55000,
    streamHandler: async function* () {
      throw Object.assign(
        new Error(`${rawProse}; Authorization: ${synthBearer}; ${synthCookie}; api_key=${synthSk}`),
        { status: 503 },
      );
    },
  });
  try {
    const warnings = [];
    fSync.engine.log = (level, msg) => {
      if (level === 'warn') warnings.push(String(msg));
    };
    seedInterruptedJob(fSync);

    let caught = null;
    try {
      await fSync.engine.resumeCompactionFor(fSync.session, { agent: fSync.agent, asyncRollingWave: false });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'sync resume failure must reject');
    const receipt = diagnosticFor(caught);
    assert.ok(receipt && receipt.status === 'saved', 'sync resume failure must save diagnostic file');
    const files = (await readdir(fSync.engine.diagnostics.root)).filter((fn) => fn.endsWith('.json'));
    assert.equal(files.length, 1, 'sync resume failure must write exactly 1 diagnostic JSON file');
    const diagText = await readFile(join(fSync.engine.diagnostics.root, files[0]), 'utf8');
    for (const leaked of [synthSk, 'resumeBearerSecret987654321', 'resumeCookieSecret111']) {
      assert.equal(diagText.includes(leaked), false, `diagnostic JSON must not leak ${leaked}`);
    }
    assert.equal(fSync.engine.sessionState.read(fSync.session.id)?.lastDiagnosticId, receipt.id);

    const resumeWarns = warnings.filter((w) => w.startsWith('resume failed ['));
    assert.equal(resumeWarns.length, 1, 'handleResumeFailure must emit 1 structured warn log');
    assert.match(resumeWarns[0], /code=(?:SUMMARY_ALL_FAILED|ERROR|UNKNOWN)/);
    assert.match(resumeWarns[0], /status=503/);
    assert.match(resumeWarns[0], /provider=p/);
    assert.match(resumeWarns[0], /model=m/);
    assert.match(resumeWarns[0], /phase=/);
    assert.ok(resumeWarns[0].includes(`diagnosticId=${receipt.id}`));
    for (const leaked of [synthSk, 'resumeBearerSecret987654321', 'resumeCookieSecret111', rawProse]) {
      assert.equal(resumeWarns[0].includes(leaked), false, `resume warn log must not leak ${leaked}`);
    }
  } finally {
    await fSync.dispose();
  }

  // (b) Background asyncRollingWave: true resume failure
  const fAsync = await createFixture({
    windowTokens: 120000,
    config: { auto: false, summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 4,
    groupSize: 55000,
    streamHandler: async function* () {
      throw Object.assign(new Error('upstream 500 failure'), { code: 'SERVER', status: 500 });
    },
  });
  try {
    const warnings = [];
    fAsync.engine.log = (level, msg) => {
      if (level === 'warn') warnings.push(String(msg));
    };
    seedInterruptedJob(fAsync);

    const accepted = await fAsync.engine.resumeCompactionFor(fAsync.session, {
      agent: fAsync.agent,
      asyncRollingWave: true,
    });
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.completed, false);

    for (let i = 0; i < 400 && (fAsync.engine._busy.has(fAsync.session) || fAsync.engine.progressTracker.hasActiveRun(fAsync.session.id)); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const files = (await readdir(fAsync.engine.diagnostics.root)).filter((fn) => fn.endsWith('.json'));
    assert.equal(files.length, 1, 'asyncRollingWave resume failure must write exactly 1 diagnostic JSON file');
    const parsedDiag = JSON.parse(await readFile(join(fAsync.engine.diagnostics.root, files[0]), 'utf8'));
    assert.equal(fAsync.engine.sessionState.read(fAsync.session.id)?.lastDiagnosticId, parsedDiag.id);

    const resumeWarns = warnings.filter((w) => w.startsWith('resume failed ['));
    assert.equal(resumeWarns.length, 1, 'asyncRollingWave resume failure must emit 1 structured warn log');
    assert.match(resumeWarns[0], /status=500/);
    assert.match(resumeWarns[0], /provider=p/);
    assert.match(resumeWarns[0], /model=m/);
    assert.ok(resumeWarns[0].includes(`diagnosticId=${parsedDiag.id}`));
  } finally {
    await fAsync.dispose();
  }
});

// ── 11. Issue #54: nested resume paths (compactNow -> resume, retry -> resume) emit at most 1 diagnostic file
await test('w4-11-nested-resume-paths-never-duplicate-diagnostics', async () => {
  const seedJob = (f) => {
    const seqs = f.session.surface.nodes.slice(1, -1);
    writeResumableCompaction(f.engine.sessionState, f.session.id, {
      jobId: `job-${randomUUID().slice(0, 8)}`,
      trigger: 'manual',
      status: 'interrupted',
      interruptReason: 'timeout',
      remainingSeqs: seqs,
      remainingSourceSha256: f.engine._sourceHashForSeqs(f.session, seqs),
      initialTotalNodes: seqs.length,
      completedNodes: 0,
      initialTotalTokens: 40000,
      completedTokens: 0,
      completedChunks: 0,
      waveCount: 0,
      batchCheckpointSeqs: [],
      consecutiveFailures: 0,
    });
  };

  // (a) compactNow -> resumeCompactionFor
  const fCompact = await createFixture({
    windowTokens: 120000,
    config: { auto: false, summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 4,
    groupSize: 55000,
    streamHandler: async function* () {
      throw Object.assign(new Error('nested compactNow resume error'), { code: 'SUMMARY_TIMEOUT', timeoutMs: 5000 });
    },
  });
  try {
    const warnings = [];
    fCompact.engine.log = (level, msg) => {
      if (level === 'warn') warnings.push(String(msg));
    };
    seedJob(fCompact);
    let caught = null;
    try {
      await fCompact.engine.compactNow(fCompact.agent, new AbortController().signal);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'compactNow -> resume must reject');
    const files = (await readdir(fCompact.engine.diagnostics.root)).filter((fn) => fn.endsWith('.json'));
    assert.equal(files.length, 1, 'compactNow -> resume must emit exactly 1 diagnostic file');
    const diag = diagnosticFor(caught);
    assert.ok(diag && diag.id === JSON.parse(await readFile(join(fCompact.engine.diagnostics.root, files[0]), 'utf8')).id);
    assert.equal(warnings.filter((w) => w.startsWith('resume failed [')).length, 1);
  } finally {
    await fCompact.dispose();
  }

  // (b) retryCompactionFor -> resumeCompactionFor (asyncRollingWave: true)
  const fRetry = await createFixture({
    windowTokens: 120000,
    config: { auto: false, summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 4,
    groupSize: 55000,
    streamHandler: async function* () {
      throw Object.assign(new Error('nested retry resume error'), { code: 'ECONNRESET' });
    },
  });
  try {
    const warnings = [];
    fRetry.engine.log = (level, msg) => {
      if (level === 'warn') warnings.push(String(msg));
    };
    seedJob(fRetry);
    const accepted = await fRetry.engine.retryCompactionFor(fRetry.session, {
      agent: fRetry.agent,
      asyncRollingWave: true,
    });
    assert.equal(accepted.accepted, true);
    for (let i = 0; i < 400 && (fRetry.engine._busy.has(fRetry.session) || fRetry.engine.progressTracker.hasActiveRun(fRetry.session.id)); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const files = (await readdir(fRetry.engine.diagnostics.root)).filter((fn) => fn.endsWith('.json'));
    assert.equal(files.length, 1, 'retryCompactionFor -> resumeCompactionFor must emit exactly 1 diagnostic file');
    assert.equal(warnings.filter((w) => w.startsWith('resume failed [')).length, 1);
  } finally {
    await fRetry.dispose();
  }
});

// ── 12. Issue #54: resume cancel / AbortSignal (including mid-chunk partial commit cancel) emits zero diagnostics/warns
await test('w4-12-resume-cancel-and-abort-emit-zero-diagnostics-and-zero-failure-warns', async () => {
  const seedJob = (f) => {
    const seqs = f.session.surface.nodes.slice(1, -1);
    writeResumableCompaction(f.engine.sessionState, f.session.id, {
      jobId: `job-${randomUUID().slice(0, 8)}`,
      trigger: 'manual',
      status: 'interrupted',
      interruptReason: 'timeout',
      remainingSeqs: seqs,
      remainingSourceSha256: f.engine._sourceHashForSeqs(f.session, seqs),
      initialTotalNodes: seqs.length,
      completedNodes: 0,
      initialTotalTokens: 40000,
      completedTokens: 0,
      completedChunks: 0,
      waveCount: 0,
      batchCheckpointSeqs: [],
      consecutiveFailures: 0,
    });
  };

  // (a) Sync resume aborted via caller AbortSignal
  let markStreamStarted;
  const streamStarted = new Promise((r) => { markStreamStarted = r; });
  const fAbort = await createFixture({
    windowTokens: 120000,
    config: { auto: false, summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 4,
    groupSize: 55000,
    streamHandler: async function* (opts) {
      markStreamStarted?.();
      await new Promise((_, reject) => {
        const onAbort = () => reject(opts.signal.reason ?? Object.assign(new Error('aborted'), { code: 'ABORTED' }));
        if (opts.signal?.aborted) onAbort();
        else opts.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  try {
    const warnings = [];
    fAbort.engine.log = (level, msg) => {
      if (level === 'warn') warnings.push(String(msg));
    };
    seedJob(fAbort);
    const ac = new AbortController();
    const resumePromise = fAbort.engine.resumeCompactionFor(fAbort.session, {
      agent: fAbort.agent,
      signal: ac.signal,
      asyncRollingWave: false,
    });
    await streamStarted;
    ac.abort(Object.assign(new Error('user aborted'), { code: 'ABORTED' }));
    await assert.rejects(() => resumePromise);
    const files = existsSync(fAbort.engine.diagnostics.root)
      ? (await readdir(fAbort.engine.diagnostics.root)).filter((fn) => fn.endsWith('.json'))
      : [];
    assert.equal(files.length, 0, 'aborting sync resume must produce 0 diagnostic files');
    assert.equal(warnings.filter((w) => w.startsWith('resume failed [')).length, 0, 'aborting sync resume must produce 0 failure warns');
    assert.equal(readResumableCompaction(fAbort.engine.sessionState, fAbort.session.id)?.interruptReason, 'cancelled');
  } finally {
    await fAbort.dispose();
  }

  // (b) Background asyncRollingWave resume cancelled AFTER chunk 1 commits (partialCommit wrapping ABORTED)
  let markChunk2Started;
  const chunk2Started = new Promise((r) => { markChunk2Started = r; });
  const fCancel = await createFixture({
    windowTokens: 120000,
    config: { auto: false, summaryConcurrency: 1, summaryRetryCount: 0 },
    groups: 6,
    groupSize: 55000,
    streamHandler: async function* (opts, idx) {
      if (idx === 0) {
        yield { type: 'text-delta', text: makeValidSummary() };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      markChunk2Started();
      await new Promise((_, reject) => {
        const onAbort = () => reject(opts.signal.reason ?? Object.assign(new Error('cancelled'), { code: 'ABORTED', userCancelled: true }));
        if (opts.signal?.aborted) onAbort();
        else opts.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  try {
    const warnings = [];
    fCancel.engine.log = (level, msg) => {
      if (level === 'warn') warnings.push(String(msg));
    };
    seedJob(fCancel);
    const accepted = await fCancel.engine.resumeCompactionFor(fCancel.session, {
      agent: fCancel.agent,
      asyncRollingWave: true,
    });
    assert.equal(accepted.accepted, true);
    await chunk2Started;
    const cancelRes = fCancel.engine.cancelActiveCompactionFor(fCancel.session.id, 'user cancelled resume');
    assert.equal(cancelRes.cancelled, true);

    for (let i = 0; i < 400 && (fCancel.engine._busy.has(fCancel.session) || fCancel.engine.progressTracker.hasActiveRun(fCancel.session.id)); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const files = existsSync(fCancel.engine.diagnostics.root)
      ? (await readdir(fCancel.engine.diagnostics.root)).filter((fn) => fn.endsWith('.json'))
      : [];
    assert.equal(files.length, 0, 'cancelling background resume mid-chunk must produce 0 diagnostic files');
    assert.equal(warnings.filter((w) => w.startsWith('resume failed [')).length, 0, 'cancelling background resume must produce 0 failure warns');
    assert.equal(readResumableCompaction(fCancel.engine.sessionState, fCancel.session.id)?.interruptReason, 'cancelled');
  } finally {
    await fCancel.dispose();
  }
});

function seedOrphan(f, pages = 0) {
  const { engine, session } = f;
  engine._agentBySession.set(session, f.agent);
  const receipt = freezeContinuation(engine.sessionState, session, session.surface.nodes.slice(1, -1), 8000);
  if (!pages) return receipt;
  const key = 'a'.repeat(64);
  bindContinuationProgress(engine.sessionState, session, receipt.id, key);
  new ContinuationProgressStore(join(f.root, 'continuation-progress'), session.id, key).write({ next: pages }, 0);
  const pending = readPendingContinuation(engine.sessionState, session);
  assert.equal(engine._readPendingContinuationAcceptedPages(session, pending), pages);
  return pending;
}

for (const phase of ['source stat', 'manual preparation', 'continuation planning']) {
  await test('confirmed orphan rejects a changed receipt during ' + phase, async () => {
    const f = await createFixture({ groups: 4, groupSize: 12000 });
    try {
      const { engine, session, calls } = f;
      const { rpc } = createRpcHarness(f.root, engine, session);
      const sessionId = session.id;
      let discard, replacement = null, owned = false;
      // A durable writer can invalidate a receipt even when this process holds the session.
      const invalidate = async () => {
        owned = engine._busy.has(session);
        discard = await rpc('discard-resume', { sessionId, confirmDiscard: true });
        clearPendingContinuation(engine.sessionState, sessionId);
        if (phase !== 'source stat') replacement = freezeContinuation(engine.sessionState, session, [3, 4, 5, 6], 8000);
      };
      if (phase === 'source stat') {
        session.header = { id: sessionId, cwd: f.root };
        const original = addUser(session, '');
        const checkpoint = addUser(session, 'Earlier checkpoint');
        checkpoint.data.source = { kind: 'compact-checkpoint', memorySources: [
          { seq: original.seq, layout: { version: 2, originSha256: 'b'.repeat(64) } },
        ] };
        engine.checkpointSourcePersistence = { stat: invalidate };
      } else if (phase === 'manual preparation') {
        const resolveSpec = engine._resolveSpec.bind(engine);
        engine._resolveSpec = async (...args) => {
          await invalidate();
          return resolveSpec(...args);
        };
      } else {
        const compactRegion = engine._compactRegionCore.bind(engine);
        engine._compactRegionCore = async (...args) => {
          await invalidate();
          return compactRegion(...args);
        };
      }
      const pending = seedOrphan(f);
      const surface = structuredClone(session.surface);
      const result = await rpc('resume-compaction', { sessionId, pendingId: pending.id, confirmResume: true });
      assert.equal(owned, true);
      assert.equal(discard.error?.code, 'busy');
      assert.equal(result.error?.code, 'CONTINUATION_PENDING_CHANGED');
      assert.equal(calls.length, 0);
      assert.deepEqual(session.surface, surface);
      assert.equal(engine._busy.has(session), false);
      assert.equal(readResumableCompaction(engine.sessionState, sessionId), null);
      assert.deepEqual(readPendingContinuation(engine.sessionState, session), replacement);
      assert.throws(() => freezeContinuation(engine.sessionState, session, replacement?.seqs ?? pending.seqs, 8000, pending.id),
        { code: 'CONTINUATION_PENDING_CHANGED' });
      assert.deepEqual(readPendingContinuation(engine.sessionState, session), replacement);
    } finally {
      await f.dispose();
    }
  });
}

for (const [label, pages, recovery] of [['healthy', 0, false], ['recovery required', 1, true], ['partially completed', 1, false]]) {
  await test('ordinary chat preserves ' + label + ' orphan without automatic summary calls', async () => {
    const f = await createFixture({ groups: 3, groupSize: 12000, openTurn: true, config: { auto: true } });
    try {
      const { engine, session, agent, calls, listeners } = f;
      const pending = seedOrphan(f, pages);
      const surface = structuredClone(session.surface);
      if (recovery) engine.sessionState.update(session.id, s => ({ ...s, lastFailureCode: 'RECOVERY_REQUIRED' }));
      let sends = 0;
      const send = () => listeners.get('agent/pre-step')[0](
        { agent, signal: new AbortController().signal, messages: [] }, () => { sends++; });
      const signal = new AbortController().signal;
      const measurement = await engine._measure(session);
      const spec = await engine._resolveSpec(agent, measurement, signal);
      assert.ok(measurement.totalTokens < spec.thresholdTokens);
      if (recovery) {
        await assert.rejects(send(), { code: 'RECOVERY_REQUIRED' });
        await assert.rejects(engine.compactIfNeeded(agent, 'pressure', signal), { code: 'RECOVERY_REQUIRED' });
        assert.equal(sends, 0);
      } else {
        await send();
        for (const trigger of ['pressure', 'context-overflow']) {
          assert.equal(await engine.compactIfNeeded(agent, trigger, signal), null);
        }
        engine._measure = async () => ({ ...measurement, totalTokens: spec.thresholdTokens + 1 });
        await send();
        engine._measure = async () => ({ ...measurement, totalTokens: spec.messageBudgetTokens });
        await assert.rejects(send(), { failureCode: 'COMPACTION_REQUEST_BUDGET_EXCEEDED' });
        assert.equal(sends, 2);
      }
      assert.equal(calls.length, 0);
      assert.deepEqual(session.surface, surface);
      assert.deepEqual(readPendingContinuation(engine.sessionState, session), pending);
      assert.equal(engine._readPendingContinuationAcceptedPages(session, pending), pages);
      assert.equal(readResumableCompaction(engine.sessionState, session.id), null);
    } finally {
      await f.dispose();
    }
  });
}

for (const [label, pages, failure] of [
  ['healthy', 1, null], ['recovery required', 1, 'RECOVERY_REQUIRED'], ['source changed', 0, 'CONTINUATION_PENDING_SOURCE_CHANGED'],
]) {
  await test('stopped breaker retry preserves ' + label + ' orphan and breaker state', async () => {
    const f = await createFixture({ groups: 3, groupSize: 12000 });
    try {
      const { engine, session, calls, agent } = f;
      const { rpc } = createRpcHarness(f.root, engine, session);
      const sessionId = session.id;
      const pending = seedOrphan(f, pages);
      if (failure === 'CONTINUATION_PENDING_SOURCE_CHANGED') session.eventAt(pending.seqs[0]).data.content[0].text += ' changed';
      engine.sessionState.update(sessionId, s => ({ ...s, stopped: true, failures: 4, lastFailureCode: failure ?? 'HTTP_503' }));
      engine._restoreState(session);
      const surface = structuredClone(session.surface);
      const readState = () => engine.sessionState.read(sessionId, { bypassCache: true });
      const before = readState();
      const status = (await rpc('status', { sessionId })).body;
      assert.equal(status.resumable.discardOnly, Boolean(failure));
      assert.equal(status.resumable.orphanedPending, true);
      const code = 'ORPHAN_PENDING_CONFIRMATION_REQUIRED';
      assert.equal((await rpc('retry-compaction', { sessionId })).error.code, code);
      assert.equal((await rpc('retry-compaction', { sessionId, confirmResume: true, pendingId: pending.id })).error.code, code);
      await assert.rejects(engine.retryCompactionFor(session, { agent }), { code });
      assert.equal(engine._stopped.get(engine._keyOf(session)), true);
      assert.equal(engine._failures.get(engine._keyOf(session)), 4);
      assert.deepEqual(readState(), before);
      assert.equal(engine._readPendingContinuationAcceptedPages(session, pending), pages);
      assert.deepEqual(session.surface, surface);
      assert.equal(calls.length, 0);
    } finally {
      await f.dispose();
    }
  });
}

await test('orphan resume checks the current receipt, writer and journal before any model call', async () => {
  const f = await createFixture({
    groups: 3, groupSize: 12000,
    streamHandler: async function* () {
      yield { type: 'text-delta', text: makeValidContinuation() };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  });
  try {
    const { engine, session, agent, calls } = f;
    const { rpc } = createRpcHarness(f.root, engine, session);
    const sessionId = session.id;
    const tail = session.surface.nodes.at(-1);
    const pending = freezeContinuation(engine.sessionState, session, session.surface.nodes.slice(1, -1), 8000);
    const params = { sessionId, confirmResume: true, pendingId: pending.id };
    const status = async () => (await rpc('status', { sessionId })).body.resumable;
    const assertBlocked = async code => {
      assert.equal((await status()).discardOnly, true);
      assert.equal((await rpc('resume-compaction', params)).error.code, code);
      assert.equal(calls.length, 0);
    };
    await assertBlocked('ENGINE_UNAVAILABLE');
    engine._agentBySession.set(session, agent);
    const healthy = await status();
    assert.equal(healthy.orphanedPending, true);
    assert.equal(healthy.discardOnly, false);
    assert.equal(healthy.canAutoResume, false);
    assert.equal(healthy.verificationState, 'verified_valid');
    assert.equal((await rpc('resume-compaction', { sessionId })).error.code, 'CONFIRMATION_REQUIRED');
    assert.equal((await rpc('resume-compaction', { ...params, pendingId: 'stale' })).error.code, 'CONTINUATION_PENDING_CHANGED');

    const update = changes => engine.sessionState.update(sessionId, state => ({ ...state, ...changes }));
    update({ continuationPending: { ...pending, seqs: [1, 1] } });
    await assertBlocked('CONTINUATION_PENDING_INVALID');
    const progressKey = 'a'.repeat(64);
    const ledger = new ContinuationProgressStore(join(f.root, 'continuation-progress'), sessionId, progressKey);
    ledger.write({ next: 1 }, 0);
    await writeFile(ledger.file, '{broken');
    update({ continuationPending: { ...pending, progressKey } });
    await assertBlocked('CONTINUATION_PROGRESS_INVALID');
    update({ continuationPending: pending, lastFailureCode: 'RECOVERY_REQUIRED' });
    await assertBlocked('RECOVERY_REQUIRED');
    update({ lastFailureCode: null });
    const adapter = engine.transactionAdapter;
    engine.transactionAdapter = { blocked: new Set([sessionId]) };
    await assertBlocked('RECOVERY_REQUIRED');
    engine.transactionAdapter = adapter;
    const readJournal = engine.journal.pending;
    engine.journal.pending = async () => [{ corrupt: true }];
    await assertBlocked('RECOVERY_REQUIRED');
    engine.journal.pending = async () => { throw new Error('I/O'); };
    await assertBlocked('RECOVERY_REQUIRED');
    engine.journal.pending = async () => {
      engine._recoveryBlocked.add(sessionId);
      return [];
    };
    await assertBlocked('RECOVERY_REQUIRED');
    engine._recoveryBlocked.delete(sessionId);
    engine.journal.pending = readJournal;
    assert.equal(calls.length, 0);
    assert.deepEqual(readPendingContinuation(engine.sessionState, session), pending);
    const runMaintenance = agent.runMaintenance;
    agent.runMaintenance = fn => {
      update({ continuationPending: { ...pending, id: 'replacement' } });
      return runMaintenance(fn);
    };
    assert.equal((await rpc('resume-compaction', params)).error.code, 'CONTINUATION_PENDING_CHANGED');
    assert.equal(calls.length, 0);
    agent.runMaintenance = runMaintenance;
    update({ continuationPending: pending });
    const resumed = await rpc('resume-compaction', params);
    assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
    assert.equal(resumed.body.continuedPending, true);
    assert.equal(resumed.body.completed, true);
    assert.ok(calls.length > 0);
    assert.ok(hasContinuation(session));
    assert.equal(session.surface.nodes.at(-1), tail);
    assert.equal(readPendingContinuation(engine.sessionState, session), null);
  } finally {
    await f.dispose();
  }
});

// ── CONTINUATION_PENDING_SOURCE_CHANGED explanation & orphaned pending status/discard RPC ──
await test('continuation-pending-source-changed-explanation-and-orphaned-pending-status-discard', async () => {
  for (const code of [
    'CONTINUATION_PENDING_SOURCE_CHANGED',
    'CONTINUATION_PENDING_RANGE',
    'CONTINUATION_PENDING_INVALID',
  ]) {
    const msg = failureExplanation({ code });
    assert.match(msg, /原对话历史完整保留未被破坏/);
    assert.match(msg, /\/compact discard/);
    assert.doesNotMatch(msg, /\/compact reset/);
    assert.match(msg, /清理旧断点|放弃/);
  }

  const f = await createFixture({ groups: 3, groupSize: 10000 });
  try {
    const harness = createRpcHarness(f.root, f.engine, f.session);
    const targetSeqs = f.session.surface.nodes.slice(1, -1);
    freezeContinuation(f.engine.sessionState, f.session, targetSeqs, 8000);
    assert.ok(readPendingContinuation(f.engine.sessionState, f.session));
    assert.equal(readResumableCompaction(f.engine.sessionState, f.session.id), null);

    // Mutate source message so assertPendingSource fails live in status RPC
    f.session.eventAt(targetSeqs[0]).data.content[0].text += ' (mutated)';

    const st1 = await harness.rpc('status', { sessionId: f.session.id });
    assert.equal(st1.ok, true);
    const res1 = st1.body?.resumable;
    assert.ok(res1, 'status must expose orphaned continuationPending summary');
    assert.equal(res1.orphanedPending, true);
    assert.equal(res1.discardOnly, true);
    assert.equal(res1.sourceChanged, true);
    assert.equal(res1.canAutoResume, false);
    assert.equal(res1.remainingNodes, targetSeqs.length);
    assert.deepEqual(res1.seqRange, [targetSeqs[0], targetSeqs[targetSeqs.length - 1]]);
    assert.equal(res1.lastErrorCode, 'CONTINUATION_PENDING_SOURCE_CHANGED');

    const cleared = await harness.rpc('discard-resume', { sessionId: f.session.id, confirmDiscard: true });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.body.clearedContinuation, true);
    assert.equal(readPendingContinuation(f.engine.sessionState, f.session), null);

    const st2 = await harness.rpc('status', { sessionId: f.session.id });
    assert.equal(st2.ok, true);
    assert.equal(st2.body?.resumable, null);
  } finally {
    await f.dispose();
  }
});

await test('issue72-auto-continuation-budget-pause-exposes-resume-and-reuses-accepted-pages-e2e', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-w4-i72-'));
  const session = makeFakeSession(`w4-i72-${randomUUID().slice(0, 8)}`);
  addSystem(session, 'Keep port=8443 active.');
  addUser(session, 'Keep port=8443 active.\n' + 'init '.repeat(25_000));
  addAssistant(session, 'seed '.repeat(25_000));

  const calls = [];
  let failOnNextAuto = false;
  let failStartCall = 0;
  const ctx = {
    on() {},
    provide() {},
    logger: { info() {}, warn() {}, error() {} },
    sessions: { get: (id) => (id === session.id ? session : undefined), async flush() {} },
    tokenMeter: {
      measure() {
        const nodes = session.surface.nodes.map((seq) => ({
          seq,
          tokens: approxTokens(blocksToText(session.deriveEventMessage(session.eventAt(seq))?.content)),
        }));
        return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
      },
    },
    llm: {
      async resolveModelInfo() {
        return { contextWindow: 400_000, defaultMaxTokens: 4096 };
      },
      async *stream(options) {
        calls.push(options);
        if (failOnNextAuto && calls.length >= failStartCall + 2) {
          throw Object.assign(new Error('transient upstream failure on page 1'), { code: 'ECONNRESET' });
        }
        yield { type: 'text-delta', text: makeValidContinuation('Keep port=8443 active.') };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  const config = resolveConfig({
    storageDir: root,
    archiveDir: join(root, 'archive'),
    windowFallback: 400_000,
    thresholdRatio: 0.4,
    retainRatio: 0.05,
    preserveRecentMessages: 1,
    summaryInputMaxBytes: 80_000,
    maxSummaryChunks: 16,
    summaryConcurrency: 1,
    summaryRetryCount: 1,
    summaryRetryDelayMs: 0,
    continuationMaxExtraCalls: 0,
    failureThreshold: 3,
    sessionMemoryMode: 'off',
  }).config;
  const engine = new WeaveCompactionEngine(ctx, config);
  engine.historyToolsAvailable = true;
  engine.log = () => {};
  const agent = {
    session,
    options: { provider: 'p', model: 'm' },
    async runMaintenance(fn) {
      return fn(new AbortController().signal);
    },
  };

  try {
    // Establish a real prior continuation checkpoint so compactIfNeeded('pressure') enters tryAutoContinuationRegion.
    await engine._compactNowInner(agent, new AbortController().signal, undefined, true);
    assert.equal(hasContinuation(session), true, 'initial compaction must establish a continuation checkpoint');

    for (let i = 0; i < 8; i += 1) {
      if (i % 2 === 0) addUser(session, 'Keep port=8443 active.\n' + `blk${i} `.repeat(20_000));
      else addAssistant(session, `blk${i} `.repeat(20_000));
    }
    const liveTail = addUser(session, 'Keep port=8443 active for final check.');
    failStartCall = calls.length;
    failOnNextAuto = true;

    const runAutoPressure = async (turn) => {
      session.append('turn/start', { turn });
      try {
        return await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
      } finally {
        session.append('turn/end', { turn, reason: { kind: 'completed' } });
      }
    };

    await assert.rejects(runAutoPressure(10), (err) => err?.code === 'CONTINUATION_CALL_BUDGET');

    const pendingAfterPause = readPendingContinuation(engine.sessionState, session);
    assert.ok(pendingAfterPause && pendingAfterPause.seqs.length > 0, 'continuationPending must remain saved');
    const resumable = readResumableCompaction(engine.sessionState, session.id);
    assert.ok(resumable, 'resumableCompaction must be materialized instead of leaving orphanedPending');
    assert.equal(resumable.status, 'paused_budget');
    assert.equal(resumable.interruptReason, 'budget_exhausted');
    assert.equal(resumable.lastErrorCode, 'CONTINUATION_CALL_BUDGET');
    assert.equal(resumable.completedChunks, 0);
    assert.deepEqual(resumable.remainingSeqs, pendingAfterPause.seqs);
    const expectedShadowed = engine._shadowedTokens(session, pendingAfterPause.seqs);
    assert.equal(resumable.initialTotalTokens, expectedShadowed, 'initialTotalTokens must reflect real shadowed source tokens');

    const summary = publicResumableSummary(resumable, {
      stopped: engine.sessionState.read(session.id).stopped === true,
      failureThreshold: config.failureThreshold,
    });
    assert.equal(summary.canAutoResume, false);
    assert.equal(summary.status, 'paused_budget');

    const harness = createRpcHarness(root, engine, session);
    const stPaused = await harness.rpc('status', { sessionId: session.id });
    assert.equal(stPaused.ok, true);
    assert.equal(stPaused.body.resumable.status, 'paused_budget');
    assert.equal(stPaused.body.resumable.canAutoResume, false);
    assert.equal(Boolean(stPaused.body.resumable.orphanedPending), false);
    assert.equal(Boolean(stPaused.body.resumable.sourceChanged), false);
    assert.equal(stPaused.body.resumable.remainingTokens, expectedShadowed, 'status.resumable.remainingTokens must match shadowed source tokens');

    // Normal message turn must NOT auto-resume paused_budget or spend LLM calls.
    const callsBeforeChat = calls.length;
    addUser(session, 'Normal follow-up message while paused.');
    await assert.rejects(
      runAutoPressure(11),
      (err) => err?.code === 'CONTINUATION_CALL_BUDGET' || err?.code === 'COMPACTION_STOPPED',
    );
    assert.equal(calls.length, callsBeforeChat);

    // Mutate check: verify a fresh mutation inside pending.seqs triggers sourceChanged: true, then restore before resuming.
    const checkTargetEv = session.eventAt(pendingAfterPause.seqs.find((s) => session.eventAt(s)?.type === 'user/message') ?? pendingAfterPause.seqs[0]);
    const origText = checkTargetEv.data.content[0].text;
    checkTargetEv.data.content[0].text = origText + ' (mutated)';
    const stDrifted = await harness.rpc('status', { sessionId: session.id });
    assert.equal(stDrifted.body.resumable.status, 'paused_budget');
    assert.equal(stDrifted.body.resumable.sourceChanged, true);
    assert.equal(stDrifted.body.resumable.canAutoResume, false);
    checkTargetEv.data.content[0].text = origText;

    // Clicking Resume (manualRetry: true) grants fresh call budget, reuses accepted page 0, commits & cleans up.
    failOnNextAuto = false;
    const callsBeforeResume = calls.length;
    const resumed = await engine.resumeCompactionFor(session, { manualRetry: true, agent });
    assert.ok(resumed && resumed.completed !== false, 'manual resume must complete compaction');
    assert.ok(resumed.continuation.resumedPages >= 1);
    assert.equal(calls.length - callsBeforeResume, resumed.continuation.pages.length - resumed.continuation.resumedPages);
    assert.equal(readResumableCompaction(engine.sessionState, session.id), null);
    assert.equal(readPendingContinuation(engine.sessionState, session), null);
    const finalState = engine.sessionState.read(session.id);
    assert.equal(finalState.failures, 0);
    assert.equal(finalState.stopped, false);
    assert.equal(finalState.lastFailureCode, null);
    assert.ok(session.surface.nodes.includes(liveTail.seq));
  } finally {
    engine.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

await test('issue72-existing-resumable-preserved-and-precompact-hook-focus-reuses-progress-key', async () => {
  // Part A: pre-existing larger resumableCompaction on disk must NOT be clobbered by auto CONTINUATION_CALL_BUDGET
  {
    const root = await mkdtemp(join(tmpdir(), 'weave-w4-i72-keep-'));
    const session = makeFakeSession(`w4-i72-keep-${randomUUID().slice(0, 8)}`);
    addSystem(session, 'Keep port=8443 active.');
    addUser(session, 'Keep port=8443 active.\n' + 'init '.repeat(25_000));
    addAssistant(session, 'seed '.repeat(25_000));

    const calls = [];
    let failOnNextAuto = false;
    let failStartCall = 0;
    const ctx = {
      on() {},
      provide() {},
      logger: { info() {}, warn() {}, error() {} },
      sessions: { get: (id) => (id === session.id ? session : undefined), async flush() {} },
      tokenMeter: {
        measure() {
          const nodes = session.surface.nodes.map((seq) => ({
            seq,
            tokens: approxTokens(blocksToText(session.deriveEventMessage(session.eventAt(seq))?.content)),
          }));
          return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
        },
      },
      llm: {
        async resolveModelInfo() {
          return { contextWindow: 400_000, defaultMaxTokens: 4096 };
        },
        async *stream(options) {
          calls.push(options);
          if (failOnNextAuto && calls.length >= failStartCall + 2) {
            throw Object.assign(new Error('transient upstream failure'), { code: 'ECONNRESET' });
          }
          yield { type: 'text-delta', text: makeValidContinuation('Keep port=8443 active.') };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      },
    };
    const engine = new WeaveCompactionEngine(
      ctx,
      resolveConfig({
        storageDir: root,
        archiveDir: join(root, 'archive'),
        windowFallback: 400_000,
        thresholdRatio: 0.4,
        retainRatio: 0.05,
        preserveRecentMessages: 1,
        summaryInputMaxBytes: 80_000,
        maxSummaryChunks: 16,
        summaryConcurrency: 1,
        summaryRetryCount: 1,
        summaryRetryDelayMs: 0,
        continuationMaxExtraCalls: 0,
        sessionMemoryMode: 'off',
      }).config,
    );
    engine.historyToolsAvailable = true;
    engine.log = () => {};
    const agent = {
      session,
      options: { provider: 'p', model: 'm' },
      async runMaintenance(fn) {
        return fn(new AbortController().signal);
      },
    };

    try {
      await engine._compactNowInner(agent, new AbortController().signal, undefined, true);
      for (let i = 0; i < 8; i += 1) {
        if (i % 2 === 0) addUser(session, 'Keep port=8443 active.\n' + `blk${i} `.repeat(20_000));
        else addAssistant(session, `blk${i} `.repeat(20_000));
      }
      addUser(session, 'Final tail check.');

      const largerSeqs = session.surface.nodes.slice(1);
      const existingSaved = writeResumableCompaction(engine.sessionState, session.id, {
        jobId: 'existing-bigger-job',
        trigger: 'manual',
        status: 'interrupted',
        interruptReason: 'cancelled',
        remainingSeqs: largerSeqs,
        remainingSourceSha256: engine._sourceHashForSeqs(session, largerSeqs),
        initialTotalNodes: largerSeqs.length + 2,
        completedNodes: 2,
        initialTotalTokens: 300_000,
        completedTokens: 50_000,
        completedChunks: 2,
        waveCount: 1,
        batchCheckpointSeqs: [],
        allowForeignFallback: false,
        checkpointMeta: null,
        originalBackupId: null,
        consecutiveFailures: 0,
      });

      failStartCall = calls.length;
      failOnNextAuto = true;
      session.append('turn/start', { turn: 20 });
      try {
        await assert.rejects(
          engine.compactIfNeeded(agent, 'pressure', new AbortController().signal),
          (err) => err?.code === 'CONTINUATION_CALL_BUDGET',
        );
      } finally {
        session.append('turn/end', { turn: 20, reason: { kind: 'completed' } });
      }

      const preserved = readResumableCompaction(engine.sessionState, session.id);
      assert.ok(preserved);
      assert.equal(preserved.jobId, existingSaved.jobId);
      assert.equal(preserved.trigger, 'manual');
      assert.deepEqual(preserved.remainingSeqs, largerSeqs);
      assert.equal(preserved.completedChunks, 2);
    } finally {
      engine.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }

  // Part B: fixed weave/pre-compact hook focusInstruction must NOT duplicate or drift progressKey on resume
  {
    const root = await mkdtemp(join(tmpdir(), 'weave-w4-i72-hook-'));
    const session = makeFakeSession(`w4-i72-hook-${randomUUID().slice(0, 8)}`);
    addSystem(session, 'Keep port=8443 active.');
    addUser(session, 'Keep port=8443 active.\n' + 'init '.repeat(25_000));
    addAssistant(session, 'seed '.repeat(25_000));

    const calls = [];
    let failOnNextAuto = false;
    let failStartCall = 0;
    const hookFocus = 'Always keep database port=8443 pinned.';
    const ctx = {
      on() {},
      provide() {},
      logger: { info() {}, warn() {}, error() {} },
      serial: async (eventName) => (eventName === 'weave/pre-compact' ? { focusInstruction: hookFocus } : undefined),
      sessions: { get: (id) => (id === session.id ? session : undefined), async flush() {} },
      tokenMeter: {
        measure() {
          const nodes = session.surface.nodes.map((seq) => ({
            seq,
            tokens: approxTokens(blocksToText(session.deriveEventMessage(session.eventAt(seq))?.content)),
          }));
          return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
        },
      },
      llm: {
        async resolveModelInfo() {
          return { contextWindow: 400_000, defaultMaxTokens: 4096 };
        },
        async *stream(options) {
          calls.push(options);
          if (failOnNextAuto && calls.length >= failStartCall + 2) {
            throw Object.assign(new Error('transient upstream failure'), { code: 'ECONNRESET' });
          }
          yield { type: 'text-delta', text: makeValidContinuation('Keep port=8443 active.') };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      },
    };
    const engine = new WeaveCompactionEngine(
      ctx,
      resolveConfig({
        storageDir: root,
        archiveDir: join(root, 'archive'),
        windowFallback: 400_000,
        thresholdRatio: 0.4,
        retainRatio: 0.05,
        preserveRecentMessages: 1,
        summaryInputMaxBytes: 80_000,
        maxSummaryChunks: 16,
        summaryConcurrency: 1,
        summaryRetryCount: 1,
        summaryRetryDelayMs: 0,
        continuationMaxExtraCalls: 0,
        sessionMemoryMode: 'off',
      }).config,
    );
    engine.historyToolsAvailable = true;
    engine.log = () => {};
    const agent = {
      session,
      options: { provider: 'p', model: 'm' },
      async runMaintenance(fn) {
        return fn(new AbortController().signal);
      },
    };

    try {
      await engine._compactNowInner(agent, new AbortController().signal, undefined, true);
      for (let i = 0; i < 8; i += 1) {
        if (i % 2 === 0) addUser(session, 'Keep port=8443 active.\n' + `blk${i} `.repeat(20_000));
        else addAssistant(session, `blk${i} `.repeat(20_000));
      }
      addUser(session, 'Final tail check.');

      failStartCall = calls.length;
      failOnNextAuto = true;
      session.append('turn/start', { turn: 21 });
      try {
        await assert.rejects(
          engine.compactIfNeeded(agent, 'pressure', new AbortController().signal),
          (err) => err?.code === 'CONTINUATION_CALL_BUDGET',
        );
      } finally {
        session.append('turn/end', { turn: 21, reason: { kind: 'completed' } });
      }

      const pendingPaused = readPendingContinuation(engine.sessionState, session);
      const resumable = readResumableCompaction(engine.sessionState, session.id);
      assert.ok(pendingPaused?.progressKey);
      assert.ok(resumable);
      assert.equal(resumable.focusInstruction, null, 'auto hook focus must not be persisted onto resumableJob');

      failOnNextAuto = false;
      const callsBeforeResume = calls.length;
      const resumed = await engine.resumeCompactionFor(session, { manualRetry: true, agent });
      assert.ok(resumed && resumed.completed !== false);
      assert.equal(resumed.continuation.progressKey, pendingPaused.progressKey, 'progressKey must stay identical across hook focus resume');
      assert.ok(resumed.continuation.resumedPages >= 1, 'accepted pages must be reused');
      assert.equal(calls.length - callsBeforeResume, resumed.continuation.pages.length - resumed.continuation.resumedPages);
    } finally {
      engine.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }
});

await test('v092-fix1-auto-continuation-transient-failure-persists-interrupted-and-auto-resumes-cleanly', async () => {
  async function createAutoContHarness(mode, { failureThreshold = 3 } = {}) {
    const root = await mkdtemp(join(tmpdir(), 'weave-w4-fix1-'));
    const session = makeFakeSession(`w4-fix1-${randomUUID().slice(0, 8)}`);
    addSystem(session, 'Keep port=8443 active.');
    addUser(session, 'Keep port=8443 active.\n' + 'init '.repeat(25_000));
    addAssistant(session, 'seed '.repeat(25_000));
    const listeners = new Map();
    const calls = [];
    let failMode = null;
    let activeAbort = null;
    const ctx = {
      on(name, fn) {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      provide() {},
      logger: { info() {}, warn() {}, error() {} },
      sessions: { get: (id) => (id === session.id ? session : undefined), async flush() {} },
      tokenMeter: {
        measure() {
          const nodes = session.surface.nodes.map((seq) => ({
            seq,
            tokens: approxTokens(blocksToText(session.deriveEventMessage(session.eventAt(seq))?.content)),
          }));
          return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
        },
      },
      llm: {
        async resolveModelInfo() {
          return { contextWindow: 400_000, defaultMaxTokens: 4096 };
        },
        async *stream(options) {
          calls.push(options);
          if (failMode === 'econnreset') {
            throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
          }
          if (failMode === 'timeout') {
            throw Object.assign(new Error('request timed out'), { code: 'SUMMARY_TIMEOUT' });
          }
          if (failMode === 'abort') {
            activeAbort?.abort();
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          }
          yield { type: 'text-delta', text: makeValidContinuation('Keep port=8443 active.') };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      },
    };
    const config = resolveConfig({
      storageDir: root,
      archiveDir: join(root, 'archive'),
      windowFallback: 400_000,
      thresholdRatio: 0.4,
      retainRatio: 0.05,
      preserveRecentMessages: 1,
      summaryInputMaxBytes: 80_000,
      maxSummaryChunks: 16,
      summaryConcurrency: 1,
      summaryRetryCount: 0,
      summaryRetryDelayMs: 0,
      continuationMaxExtraCalls: 4,
      failureThreshold,
      sessionMemoryMode: 'off',
    }).config;
    const engine = new WeaveCompactionEngine(ctx, config);
    engine.historyToolsAvailable = true;
    engine.log = () => {};
    const agent = {
      session,
      options: { provider: 'p', model: 'm' },
      async runMaintenance(fn) { return fn(new AbortController().signal); },
    };
    engine._agentBySession.set(session, agent);

    await engine._compactNowInner(agent, new AbortController().signal, undefined, true);
    assert.equal(hasContinuation(session), true, `${mode}: initial compaction must create continuation checkpoint`);
    for (let i = 0; i < 8; i += 1) {
      if (i % 2 === 0) addUser(session, 'Keep port=8443 active.\n' + `blk${i} `.repeat(20_000));
      else addAssistant(session, `blk${i} `.repeat(20_000));
    }
    addUser(session, 'Keep port=8443 active for final check.');
    return {
      root, session, listeners, calls, engine, agent,
      setFailMode: (next) => { failMode = next; },
      setActiveAbort: (ctrl) => { activeAbort = ctrl; },
      dispose: async () => { engine.dispose(); await rm(root, { recursive: true, force: true }); },
    };
  }

  // (a) Single transient ECONNRESET -> interrupted resumableCompaction (NOT orphan) -> pre-step auto-resumes & clears.
  {
    const h = await createAutoContHarness('econnreset');
    try {
      h.setFailMode('econnreset');
      h.session.append('turn/start', { turn: 10 });
      await assert.rejects(
        h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal),
        (err) => err?.code === 'ECONNRESET' || err?.code === 'SUMMARY_ALL_FAILED',
      );
      const pending = readPendingContinuation(h.engine.sessionState, h.session);
      assert.ok(pending?.seqs?.length > 0, 'continuationPending must remain saved');
      const resumable = readResumableCompaction(h.engine.sessionState, h.session.id);
      assert.ok(resumable, 'transient failure must materialize resumableCompaction instead of orphan');
      assert.equal(resumable.status, 'interrupted');
      assert.equal(resumable.interruptReason, 'error');
      assert.equal(resumable.consecutiveFailures, 1);
      assert.equal(publicResumableSummary(resumable, { failureThreshold: 3 }).canAutoResume, true);
      const harness = createRpcHarness(h.root, h.engine, h.session);
      const st = await harness.rpc('status', { sessionId: h.session.id });
      assert.equal(Boolean(st.body.resumable.orphanedPending), false);
      assert.equal(st.body.resumable.status, 'interrupted');

      h.setFailMode(null);
      let nextCalled = false;
      await h.listeners.get('agent/pre-step')[0](
        { agent: h.agent, signal: new AbortController().signal, messages: [] },
        () => { nextCalled = true; },
      );
      assert.equal(nextCalled, true);
      assert.equal(readResumableCompaction(h.engine.sessionState, h.session.id), null, 'auto-resume must clear resumableCompaction');
      assert.equal(readPendingContinuation(h.engine.sessionState, h.session), null, 'auto-resume must clear continuationPending');
      h.session.append('turn/end', { turn: 10, reason: { kind: 'completed' } });
    } finally {
      await h.dispose();
    }
  }

  // (b) Repeated SUMMARY_TIMEOUT preserves jobId, increments consecutiveFailures, and trips paused_failure.
  {
    const h = await createAutoContHarness('timeout', { failureThreshold: 2 });
    try {
      h.setFailMode('timeout');
      h.session.append('turn/start', { turn: 10 });
      await assert.rejects(h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal));
      const first = readResumableCompaction(h.engine.sessionState, h.session.id);
      assert.ok(first);
      assert.equal(first.status, 'interrupted');
      assert.equal(first.interruptReason, 'timeout');
      assert.equal(first.consecutiveFailures, 1);

      await assert.rejects(h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal));
      const second = readResumableCompaction(h.engine.sessionState, h.session.id);
      assert.ok(second);
      assert.equal(second.jobId, first.jobId, 'repeated failures must preserve original jobId');
      assert.equal(second.consecutiveFailures, 2);
      assert.equal(second.status, 'paused_failure');
      assert.equal(publicResumableSummary(second, { failureThreshold: 2 }).canAutoResume, false);
      h.session.append('turn/end', { turn: 10, reason: { kind: 'completed' } });
    } finally {
      await h.dispose();
    }
  }

  // (c) Mid-continuation user cancellation persists interrupted/cancelled with 0 consecutiveFailures.
  {
    const h = await createAutoContHarness('abort');
    try {
      const ctrl = new AbortController();
      h.setActiveAbort(ctrl);
      h.setFailMode('abort');
      h.session.append('turn/start', { turn: 10 });
      await assert.rejects(h.engine.compactIfNeeded(h.agent, 'pressure', ctrl.signal));
      const resumable = readResumableCompaction(h.engine.sessionState, h.session.id);
      assert.ok(resumable);
      assert.equal(resumable.status, 'interrupted');
      assert.equal(resumable.interruptReason, 'cancelled');
      assert.equal(resumable.consecutiveFailures, 0);
      h.session.append('turn/end', { turn: 10, reason: { kind: 'completed' } });
    } finally {
      await h.dispose();
    }
  }

  // (d) Direct compactIfNeeded completion clears persisted resumableCompaction even when state.resumableJob is null.
  {
    const h = await createAutoContHarness('direct-clear');
    try {
      h.setFailMode('econnreset');
      h.session.append('turn/start', { turn: 10 });
      await assert.rejects(h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal));
      assert.equal(readResumableCompaction(h.engine.sessionState, h.session.id)?.status, 'interrupted');

      h.setFailMode(null);
      const done = await h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal);
      assert.ok(done?.compactionId);
      assert.equal(readResumableCompaction(h.engine.sessionState, h.session.id), null);
      h.session.append('turn/end', { turn: 10, reason: { kind: 'completed' } });
    } finally {
      await h.dispose();
    }
  }

  // (e) Source-drifted continuationPending stays on orphanedPending path without forging a resumableCompaction.
  {
    const h = await createAutoContHarness('drifted');
    try {
      const targetSeqs = h.session.surface.nodes.slice(1, -1);
      const frozen = freezeContinuation(h.engine.sessionState, h.session, targetSeqs, 12_000);
      const driftedEv = h.session.eventAt(frozen.seqs[0]);
      driftedEv.data.content[0].text += ' (drifted)';
      h.session.append('turn/start', { turn: 10 });
      const callsBefore = h.calls.length;
      const outcome = await h.engine.compactIfNeeded(h.agent, 'pressure', new AbortController().signal);
      assert.equal(outcome, null, 'source-drifted orphan pending must bail out before automatic compaction');
      assert.equal(h.calls.length, callsBefore, 'source-drifted orphan pending must not invoke the model');
      assert.equal(readResumableCompaction(h.engine.sessionState, h.session.id), null);
      const harness = createRpcHarness(h.root, h.engine, h.session);
      const st = await harness.rpc('status', { sessionId: h.session.id });
      assert.equal(st.body.resumable.orphanedPending, true);
      assert.equal(st.body.resumable.sourceChanged, true);
      h.session.append('turn/end', { turn: 10, reason: { kind: 'completed' } });
    } finally {
      await h.dispose();
    }
  }
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
