import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { decorateCompactCommand, parseCompactSubcommand } from '../lib/command-compact.js';
import { resolveConfig } from '../lib/config.js';
import { isFatalAuthError } from '../lib/concurrency.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { freezeContinuation, readPendingContinuation } from '../lib/continuation-pending.js';
import { ContinuationProgressStore } from '../lib/continuation-progress.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { publicResumableSummary, readResumableCompaction, writeResumableCompaction } from '../lib/state.js';
import { containsSecretCredential, redactCredentials } from '../lib/redact.js';
import { getSourceLayout, restoreSourceLayout, sourceLayout } from '../lib/source-refs.js';
import { instructionRanges } from '../lib/instruction-source.js';
import { restoreMemorySource } from '../lib/memory-policy.js';
import { projectLockedWindow, resetWindowCache, lockWindow } from '../lib/window.js';
import { dictionaries } from '../lib/client/locales.js';
import { filesUnder, sourceEntries } from '../scripts/files.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error?.message ?? String(error), stack: error?.stack });
  }
}

function makeSession(entries, id = 'v091-sess', { openTurn = false } = {}) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const session = {
    id,
    surface,
    get seq() { return events.length; },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 2048 } }),
    toolHistory: () => [],
    deriveEventMessage(ev) {
      if (!ev) return undefined;
      if (ev.type === 'user/message') return ev.data;
      if (ev.type === 'system/message' || ev.type === 'assistant/message' || ev.type === 'tool/result') {
        return ev.data?.message;
      }
      return undefined;
    },
    append(type, data, opts) {
      const ev = { seq: events.length, time: Date.now(), type, data, ...(opts?.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}) };
      events.push(ev);
      const surfaceOp = opts?.surfaceOp;
      if (surfaceOp === 'append') {
        surface.nodes.push(ev.seq);
      } else if (surfaceOp && typeof surfaceOp === 'object' && surfaceOp.op === 'replace') {
        const sIdx = surface.nodes.indexOf(surfaceOp.startSeq);
        const eIdx = surface.nodes.indexOf(surfaceOp.endSeq);
        if (sIdx < 0 || eIdx < sIdx) {
          throw new Error(`not found in surface: ${surfaceOp.startSeq}-${surfaceOp.endSeq}`);
        }
        surface.nodes.splice(sIdx, eIdx - sIdx + 1, ev.seq);
        surface.replaceGeneration += 1;
      } else if (!surfaceOp && (type === 'system/message' || type === 'user/message' || type === 'assistant/message' || type === 'tool/result')) {
        surface.nodes.push(ev.seq);
      }
      return ev;
    },
  };
  let lastUserIdx = -1;
  if (openTurn) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i].role === 'user') { lastUserIdx = i; break; }
    }
  }
  let turn1Opened = false;
  let turn2Opened = false;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (openTurn && !turn1Opened && e.role !== 'system') {
      session.append('turn/start', { turn: 1 });
      turn1Opened = true;
    }
    if (openTurn && turn1Opened && !turn2Opened && i === lastUserIdx && i > 1) {
      session.append('turn/end', { turn: 1 });
      session.append('turn/start', { turn: 2 });
      turn2Opened = true;
    }
    const content = Array.isArray(e.content) ? e.content : [{ type: 'text', text: e.text }];
    if (e.role === 'user') {
      session.append('user/message', { role: 'user', source: { kind: 'user' }, content }, { surfaceOp: 'append' });
    } else if (e.role === 'system') {
      session.append('system/message', { message: { role: 'system', source: { kind: 'system-prompt' }, content } }, { surfaceOp: 'append' });
    } else {
      session.append(`${e.role}/message`, { message: { role: e.role, source: { kind: 'model', provider: 'p', model: 'm' }, content } }, { surfaceOp: 'append' });
    }
  }
  return session;
}

// ── Fix 1: Second-round below-threshold non-blocking & pauseAutoResume ────────
await test('fix1-pauseAutoResume-and-skip-once-on-ordinary-pending', async () => {
  const root = await mkdtemp(join(tmpdir(), 'weave-v091-f1-'));
  try {
    let preStepHandler = null;
    let totalTokens = 5000;
    const session = makeSession([
      { role: 'system', text: 'Sys.' },
      { role: 'user', text: 'Task.' },
      { role: 'assistant', text: 'Work.' },
      { role: 'user', text: 'Next.' },
    ], 'sess-f1');
    const ctx = {
      on(ev, fn) { if (ev === 'agent/pre-step') preStepHandler = fn; },
      provide() {}, logger: { info() {}, warn() {} }, sessions: { async flush() {} },
      tokenMeter: { measure: () => ({ nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 1250 })), totalTokens }) },
      llm: { async resolveModelInfo() { return { contextWindow: 12000, maxTokens: 2048 }; } },
    };
    const cfg = resolveConfig({ archiveDir: join(root, 'arc'), auto: true, thresholdRatio: 0.7, headroomTokens: 1000, retainTokens: 500 }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine._resolveSpec = async () => ({
      messageBudgetTokens: 10000, thresholdTokens: 7000, contextWindow: 12000, retainTokens: 500, policy: cfg,
    });
    engine._measure = async () => ({ nodes: session.surface.nodes.map((seq) => ({ seq, tokens: 1250 })), totalTokens });

    // (a) pauseAutoResume disables canAutoResume and prevents automatic re-trigger below threshold
    const job = writeResumableCompaction(engine.sessionState, session.id, {
      jobId: 'job-f1',
      trigger: 'pressure',
      status: 'interrupted',
      interruptReason: 'deferred_below_threshold',
      remainingSeqs: [1, 2],
      initialTotalNodes: 2,
      completedNodes: 0,
      initialTotalTokens: 2500,
      completedTokens: 0,
      completedChunks: 1,
      waveCount: 1,
      batchCheckpointSeqs: [],
      allowForeignFallback: false,
      checkpointMeta: null,
      originalBackupId: null,
      consecutiveFailures: 0,
      pauseAutoResume: true,
    });
    assert.equal(job.pauseAutoResume, true);
    assert.equal(publicResumableSummary(job, { stopped: false, failureThreshold: 3 }).canAutoResume, false);
    assert.equal(readResumableCompaction(engine.sessionState, session.id).pauseAutoResume, true);

    freezeContinuation(engine.sessionState, session, [1, 2], 4096);
    let compactCalls = 0;
    engine.compactIfNeeded = async () => { compactCalls += 1; return null; };
    let nextRan = false;
    await preStepHandler({ agent: { session, options: { provider: 'p', model: 'm' } }, turn: 1, step: 0, signal: new AbortController().signal }, async () => { nextRan = true; });
    assert.equal(nextRan, true);
    assert.equal(compactCalls, 0, 'below-threshold pauseAutoResume checkpoint must not auto-resume or trigger pressure compaction');

    // (b) skip-once allows ordinary continuationPending while still blocking RECOVERY_REQUIRED & hard budget
    await engine.armSkipCompactionOnce(session);
    assert.equal(engine.isSkipCompactionOnceArmed(session), true);
    engine.clearSkipCompactionOnce(session);
    assert.ok(readPendingContinuation(engine.sessionState, session));

    engine._recoveryBlocked.add(session.id);
    await assert.rejects(() => engine.armSkipCompactionOnce(session), { code: 'RECOVERY_REQUIRED' });
    engine._recoveryBlocked.delete(session.id);

    totalTokens = 10500;
    await assert.rejects(
      () => engine.armSkipCompactionOnce(session),
      { code: 'COMPACTION_REQUEST_BUDGET_EXCEEDED' },
    );

    engine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('fix1-real-round2-failure-chain-threshold1-0page-and-accepted-page-and-reentry', async () => {
  const makeSummaryText = (label = 'chunk') => [
    '## 1. Active Constraints and Parameters', '- Keep rule alpha.', '- Keep rule beta.',
    '## 2. Verified State and Artifacts', `Done ${label}.`,
    '## 3. Decisions, Open Issues and Next', 'Continue remaining history.',
    '## 4. Verbatim User Anchors', '- Keep rule alpha.',
  ].join('\n\n');
  const makeContNote = (page) => [
    '## Goal', 'Keep rule alpha and beta.',
    '## State', `Page ${page} summarized cleanly.`,
    '## Next', 'Continue remaining pages.',
    '## Uncertain', 'None.',
  ].join('\n');

  const measureReal = (session) => {
    const nodes = session.surface.nodes.map((seq) => {
      const msg = session.deriveEventMessage(session.eventAt(seq));
      return { seq, tokens: approxTokens(blocksToText(msg?.content)) };
    });
    return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
  };

  for (const mode of ['ordinary-chunk2-timeout', 'continuation-0-page-timeout', 'continuation-1-page-timeout', 'hard-auth-401-blocks']) {
    const root = await mkdtemp(join(tmpdir(), `weave-v091-real-${mode}-`));
    try {
      let preStepHandler = null;
      let llmCalls = 0;
      let contCalls = 0;
      let timeoutCount = 0;
      let failRound2 = true;
      const isContMode = mode.startsWith('continuation-');
      // Keep thresholdTokens < 64000 (MIN_THRESHOLD_FOR_WEAK_PREFIX_GATE) so this
      // fixture exercises the non-deep-clear round-2 pauseAutoResume path.
      const entries = isContMode
        ? [
            { role: 'system', text: 'Sys.' },
            { role: 'user', text: 'Keep rule alpha.' },
            // Chunk 1 (~60 KB <= 100 KB -> ~15000 tok): commits cleanly in round 1
            { role: 'assistant', text: 'Chunk0_body '.repeat(5000) },
            { role: 'user', text: 'Keep rule beta.' },
            // Oversize single message (~180 KB > 100 KB -> ~45000 tok): triggers real SUMMARY_GROUP_TOO_LARGE -> continuation (>=2 pages)
            { role: 'assistant', text: 'Oversize_cont_body '.repeat(9500) },
            // Tail >= retainTokens (5000 tok) so Oversize stays inside the compactable prefix
            { role: 'user', text: 'Tail context '.repeat(1700) },
          ]
        : [
            { role: 'system', text: 'Sys.' },
            { role: 'user', text: 'Keep rule alpha.' },
            // Chunk 1 (~66 KB <= 100 KB -> ~16500 tok): commits cleanly in round 1, dropping total from ~68K -> ~51.5K (< 60K, > 37.3K)
            { role: 'assistant', text: 'Chunk0_body '.repeat(5500) },
            { role: 'user', text: 'Keep rule beta.' },
            // Chunk 2 (~78 KB <= 100 KB -> ~19500 tok): ordinary round-2 chunk
            { role: 'assistant', text: 'Chunk1_body '.repeat(6500) },
            { role: 'user', text: 'Keep rule gamma.' },
            // Chunk 3 (~78 KB -> ~19500 tok) + tail (~12350 tok)
            { role: 'assistant', text: 'Chunk2_body '.repeat(6500) },
            { role: 'user', text: 'Tail context '.repeat(3800) },
          ];
      const session = makeSession(entries, `sess-real-${mode}`, { openTurn: true });
      const initialMeasured = measureReal(session).totalTokens;
      assert.ok(initialMeasured > 60000 && initialMeasured < 85000, `${mode}: initial tokens (${initialMeasured}) must be in (60000, 85000)`);

      const ctx = {
        on(ev, fn) { if (ev === 'agent/pre-step') preStepHandler = fn; },
        provide() {},
        logger: { info() {}, warn() {} },
        sessions: { get: (id) => (id === session.id ? session : undefined), async flush() { return true; } },
        tools: { register() {}, getAll: () => [{ name: 'history_list' }, { name: 'history_search' }, { name: 'history_read' }] },
        tokenMeter: {
          estimateMessage: (m) => approxTokens(blocksToText(m?.content)),
          measure: () => measureReal(session),
        },
        llm: {
          async resolveModelInfo() { return { contextWindow: 100000, maxTokens: 4096 }; },
          async *stream(req) {
            llmCalls += 1;
            const isCont = JSON.stringify(req.messages?.[0] ?? '').includes('## Goal');
            if (isCont) contCalls += 1;
            if (failRound2) {
              if (mode === 'ordinary-chunk2-timeout' && !isCont && llmCalls === 2) {
                timeoutCount += 1;
                throw Object.assign(new Error('ordinary chunk 2 timeout'), { code: 'SUMMARY_TIMEOUT' });
              }
              if (mode === 'hard-auth-401-blocks' && !isCont && llmCalls === 2) {
                throw Object.assign(new Error('invalid api key'), { status: 401, code: 'UNAUTHORIZED' });
              }
              if (mode === 'continuation-0-page-timeout' && isCont && contCalls === 1) {
                timeoutCount += 1;
                throw Object.assign(new Error('timeout on continuation page 0'), { code: 'SUMMARY_TIMEOUT' });
              }
              if (mode === 'continuation-1-page-timeout' && isCont && contCalls === 2) {
                timeoutCount += 1;
                throw Object.assign(new Error('timeout on continuation page 1'), { code: 'SUMMARY_TIMEOUT' });
              }
            }
            if (isCont) {
              yield { type: 'text-delta', text: makeContNote(contCalls) };
              yield { type: 'finish', reason: { kind: 'stop' } };
              return;
            }
            yield { type: 'text-delta', text: makeSummaryText(`call-${llmCalls}`) };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        },
      };
      const cfg = resolveConfig({
        archiveDir: join(root, 'arc'),
        archiveEnabled: true,
        auto: true,
        continuationEnabled: true,
        failureThreshold: 1,
        summaryRetryCount: 0,
        summaryConcurrency: 1,
        summaryInputMaxBytes: 100000,
        continuationMemoryBytes: 4096,
        thresholdRatio: 0.7,
        headroomTokens: 10000,
        retainTokens: 5000,
        minimumReductionRatio: 0.45,
      }).config;
      const engine = new WeaveCompactionEngine(ctx, cfg);
      engine.historyToolsAvailable = true;
      engine._resolveSpec = async () => ({
        messageBudgetTokens: 85000, thresholdTokens: 60000, contextWindow: 100000, retainTokens: 5000, policy: cfg, maxTokens: 4096,
      });

      const agent = { session, options: { provider: 'p', model: 'm' } };

      if (mode === 'hard-auth-401-blocks') {
        await assert.rejects(
          () => engine.compactIfNeeded(agent, 'pressure', new AbortController().signal),
          (err) => isFatalAuthError(err),
          'hard 401 auth failure in round 2 must still reject even below threshold',
        );
        assert.equal(llmCalls, 2, '401 control: must execute real chunk 1 + failing chunk 2');
        assert.equal(session.surface.replaceGeneration, 1, '401 control: chunk 1 must have committed to surface');
        const st401 = engine.sessionState.read(session.id);
        assert.equal(st401.failures, 1, '401 control: must record failure');
        assert.equal(st401.stopped, true, '401 control: must trip breaker at failureThreshold=1');
        engine.dispose();
        continue;
      }

      const res = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
      assert.ok(res, `${mode}: round-2 failure below threshold must return round-1 committed result`);
      assert.equal(session.surface.replaceGeneration, 1, `${mode}: round 1 must perform real surface replacement`);
      assert.equal(timeoutCount, 1, `${mode}: must hit real SUMMARY_TIMEOUT exactly once`);
      const afterRound1Tokens = measureReal(session).totalTokens;
      assert.ok(afterRound1Tokens < 60000, `${mode}: live tokens after round 1 (${afterRound1Tokens}) must be below threshold (60000)`);
      if (mode === 'ordinary-chunk2-timeout') {
        assert.equal(llmCalls, 2, `${mode}: must run real chunk 1 + timed-out chunk 2`);
        assert.equal(contCalls, 0, `${mode}: ordinary chunk-2 timeout must not enter continuation`);
      } else if (mode === 'continuation-0-page-timeout') {
        assert.ok(llmCalls >= 2 && contCalls === 1, `${mode}: must run chunk 1 + cont page 0 (llmCalls=${llmCalls}, contCalls=${contCalls})`);
        const pending0 = readPendingContinuation(engine.sessionState, session);
        assert.ok(pending0, `${mode}: continuationPending must be preserved`);
        assert.equal(engine._readPendingContinuationAcceptedPages(session, pending0), 0, `${mode}: accepted pages must be 0`);
      } else if (mode === 'continuation-1-page-timeout') {
        assert.ok(llmCalls >= 3 && contCalls === 2, `${mode}: must run chunk 1 + cont page 0 + timed-out page 1 (llmCalls=${llmCalls}, contCalls=${contCalls})`);
        const pending1 = readPendingContinuation(engine.sessionState, session);
        assert.ok(pending1, `${mode}: continuationPending must be preserved`);
        assert.equal(engine._readPendingContinuationAcceptedPages(session, pending1), 1, `${mode}: accepted pages must be 1`);
      }

      const stAfter = engine.sessionState.read(session.id);
      assert.equal(stAfter.failures ?? 0, 0, `${mode}: must not record failure into breaker state (got ${stAfter.failures})`);
      assert.equal(Boolean(stAfter.stopped), false, `${mode}: must not trip stopped breaker`);
      assert.equal(engine._stopped.has(engine._keyOf(session)), false, `${mode}: in-memory breaker must stay open`);
      const savedJob = readResumableCompaction(engine.sessionState, session.id);
      assert.ok(savedJob, `${mode}: must persist resumable job with pauseAutoResume`);
      assert.equal(savedJob.pauseAutoResume, true, `${mode}: saved job must set pauseAutoResume=true`);
      assert.equal(savedJob.status, 'interrupted', `${mode}: saved job status must stay interrupted`);

      // Next turn still below threshold (< 60000) -> passes with 0 extra LLM calls
      const callsBeforeBelow = llmCalls;
      let nextRan = false;
      await preStepHandler({ agent, turn: 2, step: 0, signal: new AbortController().signal }, async () => { nextRan = true; });
      assert.equal(nextRan, true, `${mode}: below-threshold turn must proceed`);
      assert.equal(llmCalls, callsBeforeBelow, `${mode}: below-threshold turn must not re-call LLM`);
      if (mode === 'continuation-1-page-timeout') {
        const stillPending = readPendingContinuation(engine.sessionState, session);
        assert.equal(engine._readPendingContinuationAcceptedPages(session, stillPending), 1, `${mode}: accepted page must remain intact across below-threshold turn`);
      }

      // Crossing threshold again (>= 60000) with timeout resolved must genuinely recover and succeed
      failRound2 = false;
      const growNeeded = Math.max(0, 62500 - measureReal(session).totalTokens);
      if (growNeeded > 0) {
        session.append(
          'user/message',
          { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Grow '.repeat(Math.ceil(growNeeded)) }] },
          { surfaceOp: 'append' },
        );
      }
      const turn3Before = measureReal(session).totalTokens;
      assert.ok(turn3Before >= 60000 && turn3Before < 85000, `${mode}: turn 3 tokens (${turn3Before}) must cross threshold [60000, 85000)`);
      const callsBeforeTurn3 = llmCalls;
      const contBeforeTurn3 = contCalls;
      let turn3NextRan = false;
      await preStepHandler({ agent, turn: 3, step: 0, signal: new AbortController().signal }, async () => { turn3NextRan = true; });
      assert.equal(turn3NextRan, true, `${mode}: crossing threshold must truly recover and invoke next()`);
      assert.ok(llmCalls > callsBeforeTurn3, `${mode}: crossing threshold must perform real recovery LLM call(s)`);
      assert.ok(session.surface.replaceGeneration >= 2, `${mode}: recovery must commit new checkpoint to surface (gen=${session.surface.replaceGeneration})`);
      assert.equal(readResumableCompaction(engine.sessionState, session.id), null, `${mode}: resumable checkpoint must clear after full recovery`);
      assert.equal(readPendingContinuation(engine.sessionState, session), null, `${mode}: continuationPending must clear after full recovery`);
      if (mode === 'continuation-1-page-timeout') {
        assert.ok(contCalls > contBeforeTurn3, `${mode}: continuation resume must complete remaining pages`);
      }
      engine.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

// ── Fix 2: /compact typo (edit distance 1) & extra args copyable hint ─────────
await test('fix2-compact-subcommand-typos-and-extra-args-hint', async () => {
  const typos = [
    ['reusme', 'resume'],
    ['resum', 'resume'],
    ['statu', 'status'],
    ['resotre', 'restore'],
    ['bakcups', 'backups'],
    ['migrat', 'migrate'],
    ['discrad', 'discard'],
    ['hlp', 'help'],
    ['rest', 'reset'],
    ['skiponce', 'skip-once'],
    ['cancl', 'cancel'],
  ];
  for (const [typed, expected] of typos) {
    const parsed = parseCompactSubcommand(typed);
    assert.deepEqual(parsed, { kind: 'subcommand-typo', typed, suggestion: expected, rawArgs: typed });
    const dec = decorateCompactCommand(
      { name: 'compact', handler: async () => ({ kind: 'success', text: 'base' }) },
      { config: { language: 'zh' } },
    );
    const out = await dec.handler({ rawArgs: typed, locale: 'zh', agent: { session: { id: 's1' } } });
    assert.equal(out.kind, 'error');
    assert.ok(out.text.includes(`/compact ${expected}`), `expected suggestion /compact ${expected} in: ${out.text}`);
    assert.ok(out.text.includes(`/compact -- ${typed}`), `expected copyable /compact -- ${typed} in: ${out.text}`);
  }
  for (const [raw, sub] of [['resume now', 'resume'], ['status extra', 'status'], ['restore a b', 'restore'], ['skip-once please', 'skip-once']]) {
    const parsed = parseCompactSubcommand(raw);
    assert.deepEqual(parsed, { kind: 'usage-error', subcommand: sub, rawArgs: raw });
    const dec = decorateCompactCommand(
      { name: 'compact', handler: async () => ({ kind: 'success', text: 'base' }) },
      { config: { language: 'en' } },
    );
    const out = await dec.handler({ rawArgs: raw, locale: 'en', agent: { session: { id: 's1' } } });
    assert.equal(out.kind, 'error');
    assert.ok(out.text.includes(`/compact -- ${raw}`), `expected copyable /compact -- ${raw} in: ${out.text}`);
  }
  // Normal focus compaction without -- stays intact; -- escapes typos/subcommands
  assert.deepEqual(parseCompactSubcommand('preserve API schema'), { kind: 'focus', focusInstruction: 'preserve API schema' });
  assert.deepEqual(parseCompactSubcommand('memory leak focus'), { kind: 'focus', focusInstruction: 'memory leak focus' });
  assert.deepEqual(parseCompactSubcommand('-- reusme'), { kind: 'focus', focusInstruction: 'reusme' });
  assert.deepEqual(parseCompactSubcommand('-- reset details'), { kind: 'focus', focusInstruction: 'reset details' });
});

// ── Fix 3: TOKEN=/APP_SECRET=/GITHUB_TOKEN= + 5 registered redact boundaries ──
await test('fix3-redact-new-keys-and-five-registered-boundaries', async () => {
  const mustRedact = [
    ['TOKEN=abc123secret', 'abc123secret'],
    ['APP_SECRET=appSecret99', 'appSecret99'],
    ['GITHUB_TOKEN=customTokenValue', 'customTokenValue'],
    ['password: sample.test.passphrase', 'sample.test.passphrase'],
    ['Cookie: theme=; sid=abc123', 'abc123'],
    ['DB_PASSWORD=my[secret]pass', 'my[secret]pass'],
    ['DB_PASSWORD=my[secretpass', 'my[secretpass'],
    ['DB_PASSWORD=[secretpass', '[secretpass'],
    ['APP_SECRET=abc[123', 'abc[123'],
    ['DB_PASSWORD=[redacted][secret', '[secret'],
    ['[password=foo]', 'foo'],
    ['const token = "demoSecret42";', 'demoSecret42'],
    ["users' password: mySecretValue", 'mySecretValue'],
    ['spring.datasource.password=mysecret', 'mysecret'],
    ['spring.datasource.password=local-test-123', 'local-test-123'],
    ['db.password=abc[123', 'abc[123'],
  ];
  for (const [sample, secret] of mustRedact) {
    assert.equal(containsSecretCredential(sample), true, `containsSecretCredential must detect: ${sample}`);
    const once = redactCredentials(sample);
    assert.equal(once.includes(secret), false, `must redact ${secret}: ${sample} -> ${once}`);
    assert.equal(once.includes(']pass'), false, `must not leave ]pass artifact: ${sample} -> ${once}`);
    assert.equal(once.includes('[secretpass'), false, `must not leave [secretpass artifact: ${sample} -> ${once}`);
    assert.equal(once.includes('[123'), false, `must not leave [123 artifact: ${sample} -> ${once}`);
    assert.equal(redactCredentials(once), once, `must be idempotent: ${once}`);
    const serialized = JSON.stringify({ text: sample });
    const redactedJson = redactCredentials(serialized);
    assert.equal(redactedJson.includes(secret), false, `JSON serialized must redact ${secret}: ${sample} -> ${redactedJson}`);
  }
  const mustKeep = [
    'accessToken: AUTH.ACCESS_TOKEN',
    'accessToken: AUTH.ACCESS_TOKEN,',
    'const accessToken = AUTH.ACCESS_TOKEN;',
    'const token = otherToken;',
    'let token = otherToken',
    'token = getToken()',
    '"text":"token = getToken()"',
    '"text":"const token = otherToken"',
    'if (token === otherToken) {}',
    'if (token !== otherToken) {}',
    'const fn = token => token.id;',
    'const token = loadToken();',
    'max_tokens: 4096',
    'token: 1024',
  ];
  for (const line of mustKeep) {
    assert.equal(redactCredentials(line), line, `must keep verbatim: ${line}`);
    assert.equal(containsSecretCredential(line), false, `must not flag: ${line}`);
  }
});

// ── Fix 4: Deleting provider/* wildcard unlocks stale locked window ───────────
await test('fix4-delete-wildcard-windowMap-unlocks-stale-window', async () => {
  resetWindowCache();
  // Case A: wildcard (128000) with NO live adapter -> deleted -> relaxes to fallback (200000)
  const step1 = projectLockedWindow({
    previous: null, provider: 'p', model: 'm', adapterWindow: undefined,
    providerMap: { 'p/*': 128000 }, fallback: 200000, clampMin: 65536,
  });
  assert.equal(step1.entry.safetyWindow, 128000);
  assert.equal(step1.entry.wildcardMapped, true);
  const step2 = projectLockedWindow({
    previous: step1.entry, provider: 'p', model: 'm', adapterWindow: undefined,
    providerMap: {}, fallback: 200000, clampMin: 65536,
  });
  assert.equal(step2.entry.safetyWindow, 200000);
  assert.equal(step2.entry.wildcardMapped, undefined);

  // Case B: wildcard (128000) WITH larger live adapter (256000) -> deleted -> unlocks to 256000
  const b1 = projectLockedWindow({
    previous: null, provider: 'p', model: 'm2', adapterWindow: 256000,
    providerMap: { 'p/*': 128000 }, fallback: 200000, clampMin: 65536,
  });
  assert.equal(b1.entry.safetyWindow, 128000);
  assert.equal(b1.entry.wildcardMapped, true);
  const b2 = projectLockedWindow({
    previous: b1.entry, provider: 'p', model: 'm2', adapterWindow: 256000,
    providerMap: {}, fallback: 200000, clampMin: 65536,
  });
  assert.equal(b2.entry.window, 256000);
  assert.equal(b2.entry.safetyWindow, 256000);
  assert.equal(b2.entry.source, 'adapter');
  assert.equal(b2.entry.wildcardMapped, undefined);

  // Case C: lockWindow round-trip with wildcard larger than adapter (500000 vs 128000) -> deleted -> 128000
  const s = { id: 'sess-w4-unlock' };
  const c1 = lockWindow({ session: s, provider: 'p', model: 'm3', adapterWindow: undefined, providerMap: { 'p/*': 500000 }, fallback: 200000, clampMin: 65536 });
  assert.equal(c1.window, 500000);
  const c2 = lockWindow({ session: s, persisted: c1, provider: 'p', model: 'm3', adapterWindow: 128000, providerMap: {}, fallback: 200000, clampMin: 65536 });
  assert.equal(c2.window, 128000);
  assert.equal(c2.safetyWindow, 128000);
  resetWindowCache();
});

// ── Fix 5: Lightweight tip trade-off copy & release.yml changelog extraction ──
await test('fix5-lightweight-tip-copy-and-release-changelog-extractor', async () => {
  const zhTip = dictionaries.zh.lightweightSummaryModelTip ?? '';
  const enTip = dictionaries.en.lightweightSummaryModelTip ?? '';
  assert.match(zhTip, /质量|细节保留/);
  assert.match(enTip, /quality|detail retention/i);
  const docsZh = readFileSync(join(REPO_ROOT, 'docs/configuration.md'), 'utf8');
  const docsEn = readFileSync(join(REPO_ROOT, 'docs/en/configuration.md'), 'utf8');
  assert.match(docsZh, /质量与细节保留/);
  assert.match(docsEn, /quality and detail retention/i);
  assert.match(docsEn, /recommended for direct high-cache-hit routes/i);
  const yml = readFileSync(join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8');
  assert.ok(yml.includes('CHANGELOG.md'));
  assert.ok(yml.includes('--notes-file'));
  assert.ok(yml.includes('--generate-notes'));
  assert.ok(yml.includes('[ \\\\t]+-[ \\\\t]+[^\\\\r\\\\n]*'), 'heading regex must not swallow next-line list item on dateless heading');
  // Verify dateless heading extraction preserves first bullet line
  const datelessRe = /^## \[0\.9\.1\](?:[ \t]+-[ \t]+[^\r\n]*)?$/m;
  const sampleChangelog = '## [0.9.1]\n- first item\n- second item\n\n## [0.9.0] - 2026-12-23\n- old';
  const dm = datelessRe.exec(sampleChangelog);
  assert.ok(dm);
  const dRest = sampleChangelog.slice(dm.index + dm[0].length);
  const dNext = /^## \[/m.exec(dRest);
  assert.equal((dNext ? dRest.slice(0, dNext.index) : dRest).trim(), '- first item\n- second item');
  // Verify exact heading regex extracts a real section from CHANGELOG.md
  const changelog = readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const headingMatch = /^## \[(\d+\.\d+\.\d+)\](?:\s+-\s+.*)?$/m.exec(changelog);
  assert.ok(headingMatch, 'expected at least one version heading in CHANGELOG.md');
  const escaped = headingMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const secMatch = new RegExp(`^## \\[${escaped}\\](?:\\s+-\\s+.*)?$`, 'm').exec(changelog);
  assert.ok(secMatch);
  const rest = changelog.slice(secMatch.index + secMatch[0].length);
  const next = /^## \[/m.exec(rest);
  const body = (next ? rest.slice(0, next.index) : rest).trim();
  assert.ok(body.length > 0);
});

// ── Fix 7 (Issue #98): Bounded unique-match layout re-anchoring ───────────────
await test('fix7-issue98-bounded-unique-reanchor-and-fail-closed-guards', async () => {
  const mkBlocks = (...texts) => ({ seq: 1, blocks: texts.map((text) => ({ type: 'text', text })), text: texts.join('\n') });
  const original = mkBlocks('First rule: keep backups.', 'Second rule: run checks.');
  const layout = sourceLayout(original, original);
  assert.equal('originBlockCount' in layout, false, 'v2 serialized layout shape must stay frozen for M0 compatibility');

  // Placeholder inserted BEFORE block 0 (arbitrary non-Chinese text, zero prefix hardcoding)
  const withPrefix = mkBlocks('[Notice: missing attachment placeholder]', 'First rule: keep backups.', 'Second rule: run checks.');
  const restoredPrefix = restoreMemorySource(withPrefix, { layout });
  assert.equal(restoredPrefix.text, original.text);
  assert.equal(restoredPrefix.text.includes('placeholder'), false);
  const remappedPrefix = getSourceLayout(restoredPrefix);
  assert.equal(remappedPrefix.blocks[0].parts[0].block, 1);
  assert.equal(remappedPrefix.blocks[1].parts[0].block, 2);
  // Next-generation sourceLayout uses updated coordinates cleanly
  assert.deepEqual(sourceLayout(restoredPrefix, withPrefix), remappedPrefix);
  assert.equal(instructionRanges(restoredPrefix).length, 2);

  // Placeholder inserted BETWEEN blocks
  const withMiddle = mkBlocks('First rule: keep backups.', '[Attachment evicted]', 'Second rule: run checks.');
  const restoredMiddle = restoreMemorySource(withMiddle, { layout });
  assert.equal(restoredMiddle.text, original.text);
  assert.equal(getSourceLayout(restoredMiddle).blocks[1].parts[0].block, 2);

  // Unshifted tail append cannot be distinguished from unreferenced-block tamper in frozen v2 layout -> fail closed
  const withTail = mkBlocks('First rule: keep backups.', 'Second rule: run checks.', '[Trailing notice]');
  assert.throws(() => restoreSourceLayout(withTail, layout), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');

  // Single-byte tamper in referenced block MUST fail closed
  const tampered = mkBlocks('[Notice]', 'First rule: keep backupX.', 'Second rule: run checks.');
  assert.throws(() => restoreSourceLayout(tampered, layout), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');

  // Equal block count tamper on unreferenced block MUST fail closed
  const singleRefOrig = mkBlocks('Keep backups.', 'Unreferenced note.');
  const singleRefLay = sourceLayout(mkBlocks('Keep backups.'), singleRefOrig);
  const equalTamper = mkBlocks('Keep backups.', 'Unreferenced notX.');
  assert.throws(() => restoreSourceLayout(equalTamper, singleRefLay), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');

  // Ambiguous duplicate matching blocks (>1 solutions) MUST fail closed
  const dupOrig = mkBlocks('Same text.');
  const dupLay = sourceLayout(dupOrig, dupOrig);
  const dupShifted = mkBlocks('[Notice]', 'Same text.', 'Same text.');
  assert.throws(() => restoreSourceLayout(dupShifted, dupLay), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');

  // Excess extra blocks (>32) MUST fail closed
  const tooMany = mkBlocks(...Array.from({ length: 35 }, (_, i) => `[Extra ${i}]`), 'First rule: keep backups.', 'Second rule: run checks.');
  assert.throws(() => restoreSourceLayout(tooMany, layout), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');

  // P3-01 / P3-03: [A]->[X,AB], [A,B]->[X,A,C], [A]->[A,A], and bad originSha256 MUST fail closed
  const singleOrig = mkBlocks('Alpha.');
  const singleLay = sourceLayout(singleOrig, singleOrig);
  assert.throws(() => restoreSourceLayout(mkBlocks('[X]', 'Alpha.EXTENDED'), singleLay), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');
  assert.throws(() => restoreSourceLayout(mkBlocks('Alpha.', 'Alpha.'), singleLay), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');
  assert.throws(() => restoreSourceLayout(mkBlocks('[X]', 'First rule: keep backups.', 'TAMPERED'), layout), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');
  assert.throws(() => restoreSourceLayout(withPrefix, { ...layout, originSha256: 'not-a-hash' }), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');
  assert.throws(() => restoreSourceLayout(withPrefix, { ...layout, originSha256: undefined }), (err) => err?.code === 'MEMORY_SOURCE_UNAVAILABLE' && err?.memorySourceReason === 'sha_mismatch');
});

// ── Item 7: Core candidate allowlist & source tarball completeness ────────────
await test('item7-core-candidates-allowlist-and-source-entries-valid', async () => {
  const allow = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts/core-candidates.json'), 'utf8'));
  assert.equal(allow.version, 1);
  assert.equal(allow.modules.length, 55);
  for (const excluded of ['lib/engine-entry.js', 'lib/engine/idle-resume.js', 'lib/summary.js', 'lib/transaction-host.js']) {
    assert.equal(allow.modules.includes(excluded), false, `host-coupled module must not be in allowlist: ${excluded}`);
  }
  assert.equal(new Set(allow.modules).size, allow.modules.length);
  const sorted = [...allow.modules].sort();
  assert.deepEqual(allow.modules, sorted);
  assert.ok(sourceEntries.includes('scripts/core-candidates.json'), 'source tarball entries must include scripts/core-candidates.json');
  assert.ok(filesUnder(REPO_ROOT, sourceEntries).includes('scripts/core-candidates.json'));
});

console.log(JSON.stringify({ passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, results }, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
