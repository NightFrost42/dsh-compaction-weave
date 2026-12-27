// Wave 3 regression suite covering W3-1 through W3-6 (locale, skip-once, window lock,
// unified resume, diagnostics/receipts/weave-status, and settings modelPolicies/heuristic).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveUiLocale } from '../lib/locale.js';
import { diagnosticText, failureExplanation } from '../lib/failure-diagnostics.js';
import { decorateCompactCommand, parseCompactSubcommand } from '../lib/command-compact.js';
import { dictionaries } from '../lib/client/locales.js';
import { resolveConfig } from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { projectLockedWindow, resetWindowCache } from '../lib/window.js';
import { resolveSummaryCapacity } from '../lib/summary-budget.js';
import { handleSummaryConfigRpc, mergeSummaryConfig, readSummaryConfig } from '../lib/summary-config.js';
import { createStatusInspector } from '../lib/index-status.js';
import { createRuntimeRpcHandler } from '../lib/index-rpc.js';
import { createWeaveRuntime } from '../lib/index-runtime.js';
import { decodeServerSubset, resolveReductionPercent, validateSettingsForm, buildSettingsRpcParams } from '../lib/client/settings-state.js';
import { parseAndValidateModelPolicyRows, decodeModelPoliciesRows, renderModelPoliciesEditor } from '../lib/client/model-policies-editor.js';
import { automaticFailure, visibleFailure } from '../lib/engine/recovery.js';
import { readDismissedArchiveWarnKey, writeDismissedArchiveWarnKey } from '../lib/client/rpc.js';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { SessionStateStore } from '../lib/state.js';
import { SessionBackupStore } from '../lib/session-backup.js';
import { CompactionProgressTracker } from '../lib/progress-tracker.js';
import { CompactionArchive } from '../lib/history.js';
import { CompactionJournal } from '../lib/journal.js';
import { freezeContinuation } from '../lib/continuation-pending.js';

const TEST_ROOT = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

function makeMemorySession(id = `w3-${randomUUID().slice(0, 8)}`) {
  const events = [
    { seq: 0, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
    { seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] } } },
  ];
  return {
    id,
    surface: { nodes: [0, 1], replaceGeneration: 0 },
    get seq() { return events.length; },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'acme', model: 'm1', maxTokens: 4096 } }),
    deriveEventMessage: (e) => (e?.type === 'assistant/message' ? e.data.message : e?.data),
    append(type, data) {
      const ev = { seq: events.length, type, data };
      events.push(ev);
      this.surface.nodes.push(ev.seq);
      return ev;
    },
  };
}

function makeEngine(root, extraConfig = {}) {
  const hooks = new Map();
  const cfg = resolveConfig({ archiveDir: join(root, 'archive'), ...extraConfig }).config;
  const ctx = {
    provide() {},
    on: (k, fn) => hooks.set(k, fn),
    sessions: new Map(),
    llm: { resolveModelInfo: async () => ({ contextWindow: 128000 }) },
  };
  const engine = new WeaveCompactionEngine(ctx, cfg);
  engine.log = () => {};
  engine.recoverPending = async () => ({ recovered: 0 });
  return { engine, hooks, ctx, cfg };
}

// ── W3-1: Bilingual locale resolution & pure zh/en outputs ──────────────────
await test('W3-1: resolveUiLocale precedence and pure zh/en diagnostics', () => {
  assert.equal(resolveUiLocale({ locale: 'en-US', language: 'zh', hostLocale: 'zh-CN' }), 'en');
  assert.equal(resolveUiLocale({ language: 'en', hostLocale: 'zh-CN' }), 'en');
  assert.equal(resolveUiLocale({ language: 'auto', hostLocale: 'en-GB' }), 'en');
  assert.equal(resolveUiLocale({ language: 'auto', hostLocale: 'zh-Hans' }), 'zh');
  assert.equal(resolveUiLocale({}), 'zh');

  const zhRec = failureExplanation({ code: 'RECOVERY_REQUIRED' }, null, null, { locale: 'zh' });
  const enRec = failureExplanation({ code: 'RECOVERY_REQUIRED' }, null, null, { locale: 'en' });
  assert.equal(zhRec.includes(' / '), false);
  assert.equal(enRec.includes(' / '), false);
  assert.match(zhRec, /RECOVERY_REQUIRED/);
  assert.match(enRec, /Recovery required/i);

  const zhCancel = failureExplanation({ code: 'ABORTED', userCancelled: true }, null, null, { locale: 'zh' });
  const enCancel = failureExplanation({ code: 'ABORTED', userCancelled: true }, null, null, { locale: 'en' });
  assert.equal(zhCancel.includes(' / '), false);
  assert.equal(enCancel.includes(' / '), false);

  const diagEn = diagnosticText({ id: 'd-1', status: 'saved', path: '/tmp/d.json', attempts: 2, auditWriteFailures: 0, code: 'X', stage: 'summary' }, { locale: 'en' });
  assert.match(diagEn, /Diagnostic ID: d-1/);
  assert.equal(/[\u4e00-\u9fff]/.test(diagEn), false);

  // Locales renamed summary model labels; removed audit controls stay absent from dictionaries
  assert.equal('auditBlockOnLoss' in dictionaries.zh, false);
  assert.equal('auditExhaustionPolicy' in dictionaries.zh, false);
  assert.equal('auditBlockOnLoss' in dictionaries.en, false);
  assert.equal('auditExhaustionPolicy' in dictionaries.en, false);
  assert.equal(dictionaries.zh.provider, '摘要模型供应商');
  assert.equal(dictionaries.zh.model, '摘要模型');
  assert.equal(dictionaries.en.provider, 'Summary Model Provider');
  assert.equal(dictionaries.en.model, 'Summary Model');
});

// ── W3-2: Soft-pressure one-shot skip (engine + command + safety guards) ────
await test('W3-2: skip-once consumes once, skips soft pressure, refuses RECOVERY_REQUIRED & hard overflow', async () => {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-w3-skip-'));
  try {
    const { engine, hooks } = makeEngine(root);
    const session = makeMemorySession();
    const agent = { session, inbox: { nextStep: [], nextTurn: [], prepend(t, m) { this.nextStep.unshift(m); } } };
    let nextCalls = 0;
    let compactCalls = 0;
    engine._measure = async () => ({ totalTokens: 750 });
    engine._resolveSpec = async () => ({ thresholdTokens: 700, messageBudgetTokens: 800 });
    engine.compactIfNeeded = async () => { compactCalls++; throw Object.assign(new Error('soft fail'), { code: 'SUMMARY_TIMEOUT' }); };

    const preStep = () => hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal, messages: [] }, async () => { nextCalls++; return 'ok'; });

    // Without skip-once, auto pressure still blocks (automatic-block invariant preserved).
    await assert.rejects(preStep());
    assert.equal(nextCalls, 0);
    assert.equal(compactCalls, 1);

    // Arm one-shot skip -> next send passes through once and clears the flag.
    await engine.armSkipCompactionOnce(session);
    assert.equal(engine.isSkipCompactionOnceArmed(session), true);
    let spillCalls = 0;
    let imgGuardCalls = 0;
    engine._spillTailToolOutputs = async () => { spillCalls++; };
    engine._guardVisibleImageBudget = async () => { imgGuardCalls++; };
    await preStep();
    assert.equal(nextCalls, 1);
    assert.equal(compactCalls, 1);
    assert.equal(spillCalls, 1, 'skip-once must not bypass _spillTailToolOutputs');
    assert.equal(imgGuardCalls, 1, 'skip-once must not bypass _guardVisibleImageBudget');
    assert.equal(engine.isSkipCompactionOnceArmed(session), false);

    // Subsequent send blocks again (strictly one-shot).
    await assert.rejects(preStep());
    assert.equal(nextCalls, 1);
    assert.equal(compactCalls, 2);

    // Hard budget overflow (>= messageBudgetTokens) is refused immediately at arm time (live measure).
    engine._measure = async () => ({ totalTokens: 800 });
    await assert.rejects(() => engine.armSkipCompactionOnce(session), { code: 'COMPACTION_REQUEST_BUDGET_EXCEEDED' });
    assert.equal(engine.isSkipCompactionOnceArmed(session), false);
    assert.equal(nextCalls, 1);

    // Restore soft-pressure tokens for remaining guards.
    engine._measure = async () => ({ totalTokens: 750 });

    // RECOVERY_REQUIRED is refused immediately by armSkipCompactionOnce.
    engine._recoveryBlocked.add(session.id);
    await assert.rejects(() => engine.armSkipCompactionOnce(session), { code: 'RECOVERY_REQUIRED' });
    engine._recoveryBlocked.delete(session.id);

    // Pending journal entry is refused immediately by armSkipCompactionOnce.
    const prevJournalPending = engine.journal?.pending;
    if (engine.journal) engine.journal.pending = async () => [{ compactionId: 'pending-1' }];
    await assert.rejects(() => engine.armSkipCompactionOnce(session), { code: 'RECOVERY_REQUIRED' });
    if (engine.journal) engine.journal.pending = prevJournalPending;

    // Ordinary continuationPending no longer blocks armSkipCompactionOnce below hard budget (v0.9.1 Wave 1).
    freezeContinuation(engine.sessionState, session, [0, 1], 4096);
    await engine.armSkipCompactionOnce(session);
    assert.equal(engine.isSkipCompactionOnceArmed(session), true);
    engine.clearSkipCompactionOnce(session);
    engine.sessionState.update(session.id, (s) => { const n = { ...s }; delete n.continuationPending; return n; });

    // Concurrent twin pre-step calls cannot share a single skip token.
    await engine.armSkipCompactionOnce(session);
    let releaseMeasure;
    const gate = new Promise((r) => { releaseMeasure = r; });
    engine._measure = async () => { await gate; return { totalTokens: 750 }; };
    const p1 = preStep();
    const p2 = preStep();
    releaseMeasure();
    const settled = await Promise.allSettled([p1, p2]);
    assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
    assert.equal(settled.filter((s) => s.status === 'rejected').length, 1);
    engine._measure = async () => ({ totalTokens: 750 });

    // cancelActiveCompactionFor clears armed flag.
    await engine.armSkipCompactionOnce(session);
    engine.cancelActiveCompactionFor(session.id);
    assert.equal(engine.isSkipCompactionOnceArmed(session), false);

    // /compact skip-once subcommand returns localized confirmation.
    const cmd = decorateCompactCommand({ name: 'compact', handler: async () => ({ kind: 'success', text: 'base' }) }, engine);
    const res = await cmd.handler({ agent, rawArgs: 'skip-once', commandId: 'c1', signal: new AbortController().signal });
    assert.equal(res.kind, 'success');
    assert.match(res.text, /已挂起单次跳过/);
    assert.equal(engine.isSkipCompactionOnceArmed(session), true);

    // P1-2: pressureBreakerAction='block' + stopped=true refuses arm, command, RPC, and pre-step consumption.
    const prevAction = engine.config.pressureBreakerAction;
    engine.config = { ...engine.config, pressureBreakerAction: 'block' };
    engine.sessionState.update(session.id, (s) => ({ ...s, stopped: true, failures: 4 }));
    engine._stopped.set(session.id, true);
    await assert.rejects(() => engine.armSkipCompactionOnce(session), { code: 'BREAKER_BLOCK_POLICY' });
    const cmdBlocked = await cmd.handler({ agent, rawArgs: 'skip-once', commandId: 'c2', locale: 'en', signal: new AbortController().signal });
    assert.equal(cmdBlocked.kind, 'error');
    assert.match(cmdBlocked.text, /BREAKER_BLOCK_POLICY/);
    // The original lease predates the breaker. The public rejection must retain the policy code.
    assert.equal(engine.isSkipCompactionOnceArmed(session), true);
    await assert.rejects(preStep(), { code: 'BREAKER_BLOCK_POLICY' });
    assert.equal(engine.isSkipCompactionOnceArmed(session), false);
    assert.equal(nextCalls, 2);
    engine.config = { ...engine.config, pressureBreakerAction: prevAction };
    engine._stopped.delete(session.id);
    engine.sessionState.update(session.id, (s) => ({ ...s, stopped: false, failures: 0 }));

    engine.dispose();
    assert.equal(engine.isSkipCompactionOnceArmed(session), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── W3-3: Wildcard removal relaxation, clearSessionWindowLock, allowWindowMapAboveAdapter ──
await test('W3-3: window lock re-probe, wildcard removal, and exact-only allowWindowMapAboveAdapter', async () => {
  resetWindowCache();
  // Wildcard removal relaxes when adapterWindow is absent (only for new wildcardMapped entries).
  const firstWild = projectLockedWindow({
    previous: null, provider: 'acme', model: 'w1', adapterWindow: undefined,
    providerMap: { 'acme/*': 128000 }, fallback: 200000, clampMin: 65536,
  }).entry;
  assert.equal(firstWild.wildcardMapped, true);
  assert.equal(firstWild.safetyWindow, 128000);
  const afterRemove = projectLockedWindow({
    previous: firstWild, provider: 'acme', model: 'w1', adapterWindow: undefined,
    providerMap: {}, fallback: 200000, clampMin: 65536,
  }).entry;
  assert.equal(afterRemove.source, 'fallback');
  assert.equal(afterRemove.safetyWindow, 200000);

  // P1-1: 128K adapterCeiling must survive wildcard removal & subsequent fallback passes,
  // and disabling allowWindowMapAboveAdapter / removing exact map must immediately revoke 512K -> 128K.
  const wildWithCeiling = {
    window: 512000,
    firstResolved: 512000,
    safetyWindow: 128000,
    source: 'config',
    trusted: true,
    provider: 'acme',
    model: 'wc1',
    wildcardMapped: true,
    adapterCeiling: 128000,
  };
  const removedWildNoMeta = projectLockedWindow({
    previous: wildWithCeiling, provider: 'acme', model: 'wc1', adapterWindow: undefined,
    providerMap: {}, fallback: 200000, clampMin: 65536,
  }).entry;
  assert.equal(removedWildNoMeta.safetyWindow, 128000);
  assert.equal(removedWildNoMeta.adapterCeiling, 128000);
  const secondNoMeta = projectLockedWindow({
    previous: removedWildNoMeta, provider: 'acme', model: 'wc1', adapterWindow: undefined,
    providerMap: {}, fallback: 200000, clampMin: 65536,
  }).entry;
  assert.equal(secondNoMeta.adapterCeiling, 128000);
  assert.equal(secondNoMeta.safetyWindow, 128000);
  const restoredWildNoMeta = projectLockedWindow({
    previous: secondNoMeta, provider: 'acme', model: 'wc1', adapterWindow: undefined,
    providerMap: { 'acme/*': 512000 }, fallback: 200000, clampMin: 65536,
  }).entry;
  assert.equal(restoredWildNoMeta.safetyWindow, 128000);

  // Default allowWindowMapAboveAdapter=false caps exact map by adapterWindow.
  const capped = projectLockedWindow({
    previous: null, provider: 'acme', model: 'm1', adapterWindow: 128000,
    providerMap: { 'acme/m1': 512000 }, fallback: 200000, clampMin: 65536,
    allowWindowMapAboveAdapter: false,
  }).entry;
  assert.equal(capped.safetyWindow, 128000);
  assert.equal(capped.mappedWindow, undefined);

  // allowWindowMapAboveAdapter=true raises ONLY exact keys, NEVER wildcards.
  const exactRaised = projectLockedWindow({
    previous: capped, provider: 'acme', model: 'm1', adapterWindow: 128000,
    providerMap: { 'acme/m1': 512000 }, fallback: 200000, clampMin: 65536,
    allowWindowMapAboveAdapter: true,
  }).entry;
  assert.equal(exactRaised.safetyWindow, 512000);
  assert.equal(exactRaised.adapterCeiling, 128000);
  assert.equal(exactRaised.mappedWindow, 512000);
  assert.equal(exactRaised.overrideAboveAdapter, true);

  for (const adapterWindow of [128000, undefined, 1000000]) {
    const route = { provider: 'acme', model: 'm1', adapterWindow, allowWindowMapAboveAdapter: false };
    const providerMap = { 'acme/m1': 512000 };
    const revoked = projectLockedWindow({ ...route, previous: exactRaised, providerMap }).entry;
    assert.equal(revoked.window, 128000);
    assert.equal(revoked.safetyWindow, 128000);
    assert.equal(Object.hasOwn(revoked, 'mappedWindow'), false);
    assert.equal(Object.hasOwn(revoked, 'overrideAboveAdapter'), false);
    assert.deepEqual(projectLockedWindow({ ...route, previous: revoked, providerMap }).entry, revoked);
    for (const cap of [96000, 128000]) {
      const active = projectLockedWindow({ ...route, previous: revoked, providerMap: { 'acme/m1': cap } }).entry;
      assert.equal(active.mappedWindow, cap);
      assert.equal(active.safetyWindow, cap);
      assert.equal(active.overrideAboveAdapter, undefined);
    }
  }

  // P1-1: revoking exact map and allowWindowMapAboveAdapter with NO live adapter immediately drops 512K -> 128K.
  const revokedNoMeta = projectLockedWindow({
    previous: exactRaised, provider: 'acme', model: 'm1', adapterWindow: undefined,
    providerMap: {}, fallback: 200000, clampMin: 65536,
    allowWindowMapAboveAdapter: false,
  }).entry;
  assert.equal(revokedNoMeta.overrideAboveAdapter, undefined);
  assert.equal(revokedNoMeta.mappedWindow, undefined);
  assert.equal(revokedNoMeta.safetyWindow, 128000);
  assert.equal(revokedNoMeta.window, 128000);
  assert.equal(revokedNoMeta.adapterCeiling, 128000);

  const wildStillCapped = projectLockedWindow({
    previous: null, provider: 'acme', model: 'm2', adapterWindow: 128000,
    providerMap: { 'acme/*': 512000 }, fallback: 200000, clampMin: 65536,
    allowWindowMapAboveAdapter: true,
  }).entry;
  assert.equal(wildStillCapped.safetyWindow, 128000);

  // resolveSummaryCapacity honors exact-only allowWindowMapAboveAdapter.
  const capDefault = await resolveSummaryCapacity(
    { llm: { resolveModelInfo: async () => ({ contextWindow: 128000 }) } },
    { targets: [{ provider: 'acme', model: 'm1' }] },
    resolveConfig({ windowProviderMap: { 'acme/m1': 512000 } }).config,
  );
  assert.equal(capDefault.targets[0].window, 128000);
  const capRaised = await resolveSummaryCapacity(
    { llm: { resolveModelInfo: async () => ({ contextWindow: 128000 }) } },
    { targets: [{ provider: 'acme', model: 'm1' }] },
    resolveConfig({ windowProviderMap: { 'acme/m1': 512000 }, allowWindowMapAboveAdapter: true }).config,
  );
  assert.equal(capRaised.targets[0].window, 512000);

  // clearSessionWindowLock removes only window field and preserves checkpoints/breaker.
  const root = await mkdtemp(join(TEST_ROOT, 'weave-w3-win-'));
  try {
    const { engine } = makeEngine(root);
    const session = makeMemorySession('win-reset-1');
    engine.sessionState.update(session.id, s => ({ ...s, failures: 2, window: exactRaised }));
    const cleared = engine.clearSessionWindowLock(session);
    assert.equal(cleared.cleared, true);
    const afterState = engine.sessionState.read(session.id);
    assert.equal(afterState.window, undefined);
    assert.equal(afterState.failures, 2);
    engine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── W3-4: Unified /compact resume & RPC resume-compaction for continuationPending ──
await test('W3-4: /compact resume & RPC resume-compaction auto-continue valid continuationPending and reject sourceChanged', async () => {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-w3-res-'));
  try {
    const { engine, ctx } = makeEngine(root);
    const session = makeMemorySession('res-cont-1');
    const agent = { session, runMaintenance: fn => fn(new AbortController().signal) };
    ctx.sessions.set(session.id, session);
    engine._agentBySession.set(session, agent);
    const pending = freezeContinuation(engine.sessionState, session, [0, 1], 4096);
    engine.resumeCompactionFor = async () => null;
    let compactNowCalls = 0;
    engine.compactNow = async () => { compactNowCalls++; return { compactionId: 'c-cont-1' }; };

    const cmd = decorateCompactCommand({ name: 'compact', handler: async () => ({ kind: 'success', text: 'base' }) }, engine);
    const okRes = await cmd.handler({ agent, rawArgs: 'resume', commandId: 'r1', signal: new AbortController().signal });
    assert.equal(okRes.kind, 'success');
    assert.equal(compactNowCalls, 1);

    // Mutated source -> rejects instead of calling compactNow.
    const badPending = { ...pending, sourceSha256: 'deadbeef'.repeat(8) };
    engine.sessionState.update(session.id, s => ({ ...s, continuationPending: badPending }));
    const errRes = await cmd.handler({ agent, rawArgs: 'resume', commandId: 'r2', signal: new AbortController().signal });
    assert.equal(errRes.kind, 'error');
    assert.equal(compactNowCalls, 1);

    // RPC resume-compaction follows same path.
    const stateStore = engine.sessionState;
    const backupStore = new SessionBackupStore(join(root, 'backups'));
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const journal = new CompactionJournal(join(root, 'journal'));
    const progressTracker = new CompactionProgressTracker();
    const resolved = resolveConfig({ archiveDir: join(root, 'archive') });
    const registry = {
      runtime: {
        getDefaultEngine: () => engine,
        getEngineForSession: () => engine,
        getBiliConflict: () => null,
        inspectSession: () => ({ binding: 'unknown' }),
        refreshAllConfigs() {},
      },
      liveEngines: new Set([engine]),
      activeCompactions: new Map(),
      recoveryConfigs: new Map(),
      resolveEngineActivity: () => ({ engineActive: true, engineInactiveReason: null }),
    };
    const mount = {
      registry,
      services: { stockAdapter: null },
      getSessions: () => ctx.sessions,
      getPersistence: () => null,
      getSessionQuery: () => null,
      engineConfig: {},
      resolvedStartup: resolved,
      summaryConfigPath: join(root, 'summary-config.json'),
      defaultArchiveStore: archive,
      backupStore,
      defaultStateStore: stateStore,
      defaultJournalStore: journal,
      progressTracker,
      getLlm: () => null,
    };
    const inspector = createStatusInspector(mount);
    const rpc = createRuntimeRpcHandler(mount, inspector);
    const params = { sessionId: session.id, confirmResume: true, pendingId: pending.id };
    await assert.rejects(rpc({ method: 'resume-compaction', params }), { code: 'CONTINUATION_PENDING_SOURCE_CHANGED' });
    engine.sessionState.update(session.id, s => ({ ...s, continuationPending: pending }));
    await assert.rejects(rpc({ method: 'resume-compaction', params: { sessionId: session.id } }), { code: 'CONFIRMATION_REQUIRED' });
    assert.equal(compactNowCalls, 1);
    const rpcOk = await rpc({ method: 'resume-compaction', params });
    assert.equal(rpcOk.continuedPending, true);
    assert.equal(compactNowCalls, 2);

    engine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test('backup I/O failures leave status unknown, including after successful discard', async () => {
  const fail = () => { throw new Error('private storage path'); };
  for (const readPendingRestore of [fail, async () => fail()]) {
    const cmd = decorateCompactCommand({ name: 'compact', handler: async () => {} }, {
      backupStore: { list: () => [], readPendingRestore },
    });
    const result = await cmd.handler({ agent: { session: { id: 'io' } }, rawArgs: 'backups' });
    assert.equal(result.kind, 'error');
    assert.match(result.text, /无法确认备份状态.*Unable to confirm backup status/);
    assert.doesNotMatch(result.text, /暂无|no full|private storage path/i);
  }
  for (const storage of [{ listSessionBackupsFor: fail }, { backupStore: { list: async () => fail() } }]) {
    const cmd = decorateCompactCommand({ name: 'compact', handler: async () => {} }, {
      ...storage, discardResumableFor: () => ({ discarded: true }),
    });
    for (const rawArgs of ['backups', 'discard']) {
      const result = await cmd.handler({ agent: { session: { id: 'io' } }, rawArgs });
      assert.equal(result.kind, rawArgs === 'backups' ? 'error' : 'success');
      assert.match(result.text, /无法确认备份状态/);
      assert.match(result.text, /Unable to confirm backup status/);
      assert.doesNotMatch(result.text, /暂无|no full|private storage path/i);
    }
  }
});

// ── W3-5: Diagnostics ≤200 lead, 503/breaker text, help/status/discard/restore/weave-status, persisted archive dismissal ──
await test('W3-5: subcommands, error copy, discard backup check, and persisted archive warning dismissal', async () => {
  assert.deepEqual(parseCompactSubcommand('help'), { kind: 'help' });
  assert.deepEqual(parseCompactSubcommand('?'), { kind: 'help' });
  assert.deepEqual(parseCompactSubcommand('-h'), { kind: 'help' });
  assert.deepEqual(parseCompactSubcommand('--help'), { kind: 'help' });
  assert.deepEqual(parseCompactSubcommand('status'), { kind: 'status' });
  assert.deepEqual(parseCompactSubcommand('skip-once'), { kind: 'skip-once' });
  assert.deepEqual(parseCompactSubcommand('reset-window'), { kind: 'reset-window' });
  // Preserved focus parses
  assert.deepEqual(parseCompactSubcommand('memory'), { kind: 'focus', focusInstruction: 'memory' });
  assert.deepEqual(parseCompactSubcommand('resume details'), { kind: 'usage-error', subcommand: 'resume', rawArgs: 'resume details' });
  assert.deepEqual(parseCompactSubcommand('-- help'), { kind: 'focus', focusInstruction: 'help' });
  assert.deepEqual(parseCompactSubcommand('weave-status'), { kind: 'focus', focusInstruction: 'weave-status' });

  const s503 = failureExplanation({ code: 'SERVER', httpStatus: 503 }, null, null, { locale: 'zh' });
  assert.match(s503, /503/);
  const s503En = failureExplanation({ code: 'SERVER', httpStatus: 503 }, null, null, { locale: 'en' });
  assert.match(s503En, /503/);
  const sRate = failureExplanation({ code: 'RATE_LIMITED' }, null, null, { locale: 'en' });
  assert.match(sRate, /429\/RATE_LIMITED/);
  const sNet = failureExplanation({ code: 'NETWORK' }, null, null, { locale: 'zh' });
  assert.match(sNet, /网络异常/);
  const sEffort = failureExplanation({ code: 'UNSUPPORTED_REASONING_EFFORT' }, null, null, { locale: 'zh' });
  assert.match(sEffort, /摘要执行与保留保护/);
  assert.equal(sEffort.includes('设置 → 摘要模型 → 摘要推理强度'), false);
  assert.ok(sEffort.length <= 200);

  // /compact discard must not claim backups remain when backup list is empty
  const fakeCompaction = {
    config: { language: 'zh' },
    discardResumableFor: () => ({ discarded: true, clearedContinuation: false }),
    listSessionBackupsFor: () => [],
  };
  const decorated = decorateCompactCommand({ name: 'compact', handler: async () => ({ kind: 'success', text: 'x' }) }, fakeCompaction);
  const discNone = await decorated.handler({ agent: { session: { id: 's-empty' } }, rawArgs: 'discard', commandId: 'd1', signal: new AbortController().signal });
  assert.match(discNone.text, /暂无已保存的完整会话备份/);
  assert.equal(discNone.text.includes('仍完整保留'), false);

  // /compact help zero-cost
  const helpRes = await decorated.handler({ agent: { session: { id: 's-empty' } }, rawArgs: 'help', commandId: 'h1', signal: new AbortController().signal });
  assert.equal(helpRes.kind, 'success');
  assert.match(helpRes.text, /skip-once/);
  assert.match(helpRes.text, /reset-window/);

  // P2-2: English failureExplanation branches & pure-English checks
  assert.equal(failureExplanation({ code: 'SERVER' }, null, null, { locale: 'en' }).includes('SERVER/SERVER'), false);
  for (const err of [
    { code: 'COMPACTION_STOPPED' },
    { code: 'BREAKER_BLOCK_POLICY' },
    { code: 'COMPACTION_REQUEST_BUDGET_EXCEEDED' },
    { code: 'SUMMARY_TIMEOUT', message: 'SUMMARY_TIMEOUT: timeoutMs=10000' },
    { code: 'CONTINUATION_PENDING_SOURCE_CHANGED' },
    { code: 'CONTINUATION_PENDING_INVALID' },
    { code: 'CONTINUATION_REQUIREMENTS_TOO_LARGE' },
    { code: 'SERVER', status: 503 },
    { code: 'SERVER' },
  ]) {
    const en = failureExplanation(err, null, null, { locale: 'en' });
    assert.equal(/[\u4e00-\u9fff]/.test(en), false, `Expected pure English for ${err.code}, got: ${en}`);
  }
  const contReqZh = failureExplanation({ code: 'CONTINUATION_REQUIREMENTS_TOO_LARGE' }, null, null, { locale: 'zh' });
  assert.equal(contReqZh.includes('modelPolicies'), false);

  // P2-2: English command outputs contain zero CJK characters
  const enCompaction = {
    config: { language: 'en' },
    compactNow: async () => ({ chunks: 1, shadowedTokenCount: 1000, checkpointTokens: 200, shadowedSeqs: [0, 1], provider: 'p', model: 'm' }),
    resumeCompactionFor: async () => null,
    discardResumableFor: () => ({ discarded: true, clearedContinuation: false }),
    listSessionBackupsFor: () => [],
    resetBreakerFor: async () => ({ reset: true, previousFailures: 2, wasStopped: true }),
  };
  const enCmd = decorateCompactCommand({ name: 'compact', handler: async () => ({ kind: 'success', text: 'ok' }) }, enCompaction);
  for (const rawArgs of ['-- keep API', '--all', 'resume', 'backups', 'discard', 'reset']) {
    const out = await enCmd.handler({ agent: { session: { id: 's-en' } }, rawArgs, locale: 'en', commandId: `en-${rawArgs}`, signal: new AbortController().signal });
    assert.equal(/[\u4e00-\u9fff]/.test(out.text), false, `Expected pure English for /compact ${rawArgs}, got: ${out.text}`);
  }

  // Persisted archive warning dismissal
  const memStore = new Map();
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => memStore.get(k) ?? null,
    setItem: (k, v) => memStore.set(k, String(v)),
  };
  try {
    writeDismissedArchiveWarnKey('1000:500:2');
    assert.equal(readDismissedArchiveWarnKey(), '1000:500:2');
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

// ── W3-6: Hot-saved modelPolicies editor & large-window heuristic fix ───────
await test('W3-6: modelPolicies hot-save roundtrip and safetyWindow heuristic fix', async () => {
  // Heuristic fix: 200k window with effectiveMinimumReductionRatio=0.25 must NOT falsely report 25% large-window auto default.
  const pct200k = resolveReductionPercent(
    { minimumReductionRatio: null },
    null,
    { window: 200000, safetyWindow: 200000, effectiveMinimumReductionRatio: 0.25, largeWindowSoftCapApplied: false },
  );
  assert.equal(pct200k, 20);
  const pct1m = resolveReductionPercent(
    { minimumReductionRatio: null },
    null,
    { window: 1000000, safetyWindow: 1000000, effectiveMinimumReductionRatio: 0.25, largeWindowSoftCapApplied: true },
  );
  assert.equal(pct1m, 25);

  // Editor parser validates mutual exclusion & pair rules via lib/config.js.
  assert.deepEqual(parseAndValidateModelPolicyRows([], k => k), { ok: true, value: [] });
  assert.equal(parseAndValidateModelPolicyRows([{ provider: '', model: '' }], k => k).ok, false);
  const goodRows = decodeModelPoliciesRows([{ provider: 'acme', model: 'm1', thresholdRatio: 0.72, retainRatio: 0.15 }]);
  const okParsed = parseAndValidateModelPolicyRows(goodRows, (k) => k);
  assert.equal(okParsed.ok, true);
  assert.equal(okParsed.value[0].thresholdRatio, 0.72);
  const badMutex = parseAndValidateModelPolicyRows(
    [{ provider: 'acme', model: 'm1', retainRatio: '0.1', retainTokens: '1000', thresholdRatio: '', headroomTokens: '', summarizationProvider: '', summarizationModel: '' }],
    (k) => k,
  );
  assert.equal(badMutex.ok, false);

  // P1-3: Hidden canonical fields & explicit empty summary pair roundtrip + decodeServerSubset leaves touched=false.
  const richPolicy = {
    provider: 'acme',
    model: 'm1',
    thresholdRatio: 0.72,
    retainRatio: 0.15,
    maxTokens: 4096,
    largeWindowSoftCapTokens: 0,
    minimumReductionRatio: 0.32,
    summaryReasoningEffort: 'low',
    summarizationProvider: '',
    summarizationModel: '',
  };
  const richDecoded = decodeModelPoliciesRows([richPolicy]);
  richDecoded[0].thresholdRatio = '0.65';
  const richParsed = parseAndValidateModelPolicyRows(richDecoded, (k) => k);
  assert.equal(richParsed.ok, true);
  assert.equal(richParsed.value[0].thresholdRatio, 0.65);
  assert.equal(richParsed.value[0].maxTokens, 4096);
  assert.equal(richParsed.value[0].largeWindowSoftCapTokens, 0);
  assert.equal(richParsed.value[0].minimumReductionRatio, 0.32);
  assert.equal(richParsed.value[0].summaryReasoningEffort, 'low');
  assert.equal(richParsed.value[0].summarizationProvider, '');
  assert.equal(richParsed.value[0].summarizationModel, '');

  const subset = decodeServerSubset({ modelPolicies: [richPolicy] }, null);
  assert.equal(subset.touched.modelPoliciesRows, false);
  const unrelatedParams = buildSettingsRpcParams(
    { ...subset.values, provider: '', model: '', maxTokens: '', thresholdRatio: 80, loadedThresholdRatio: null, minimumReductionRatio: null, loadedMinimumReductionRatio: null },
    subset.touched,
    false,
  );
  assert.equal(Object.hasOwn(unrelatedParams, 'modelPolicies'), false);

  // summary-config.json hot-save preserves YAML inheritance when untouched.
  const root = await mkdtemp(join(TEST_ROOT, 'weave-w3-cfg-'));
  try {
    const file = join(root, 'summary-config.json');
    const yaml = { modelPolicies: [{ provider: 'yaml-p', model: 'yaml-m', thresholdRatio: 0.7 }] };
    await handleSummaryConfigRpc({ method: 'set', params: { thresholdRatio: 0.82 } }, file);
    const mergedUntouched = mergeSummaryConfig(yaml, readSummaryConfig(file));
    assert.equal(mergedUntouched.modelPolicies[0].provider, 'yaml-p');
    await handleSummaryConfigRpc({ method: 'set', params: { modelPolicies: okParsed.value } }, file);
    const mergedOverride = mergeSummaryConfig(yaml, readSummaryConfig(file));
    assert.equal(mergedOverride.modelPolicies[0].provider, 'acme');
    await handleSummaryConfigRpc({ method: 'set', params: { clear: ['modelPolicies'] } }, file);
    const mergedCleared = mergeSummaryConfig(yaml, readSummaryConfig(file));
    assert.equal(mergedCleared.modelPolicies[0].provider, 'yaml-p');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ── P2-1/P2-2/P2-3: Status projection, RPC block mode, /weave-status modelPolicies, progress-card notice clear ──
await test('P2-1/P2-2/P2-3: localized status errors, canSkipOnce guards, RPC block, /weave-status modelPolicies, and client notice clear', async () => {
  const root = await mkdtemp(join(TEST_ROOT, 'weave-w3-p2-'));
  try {
    const { engine, ctx } = makeEngine(root, {
      thresholdRatio: 0.8,
      summarizationProvider: 'global',
      summarizationModel: 's1',
      modelPolicies: [
        {
          provider: 'acme',
          model: 'm1',
          thresholdRatio: 0.62,
          summarizationProvider: 'local',
          summarizationModel: 's2',
          summarizationFallbacks: [{ provider: 'fb', model: 'm-fb' }],
        },
      ],
    });
    const session = makeMemorySession('p2-sess-1');
    const agent = { session };
    ctx.sessions.set(session.id, session);
    engine._agentBySession.set(session, agent);

    const progressTracker = new CompactionProgressTracker();
    const backupStore = new SessionBackupStore(join(root, 'backups'));
    const archive = new CompactionArchive({ root: join(root, 'archive') });
    const journal = new CompactionJournal(join(root, 'journal'));
    const resolved = resolveConfig({ archiveDir: join(root, 'archive') });

    // P2-2.3: index-status projects English 503/SERVER error message from structured errorMeta.
    await progressTracker.withRun(session.id, { trigger: 'pressure', phase: 'summarizing' }, async () => {
      throw Object.assign(new Error('503'), { code: 'SERVER', status: 503 });
    }).catch(() => {});
    const registry = {
      runtime: {
        getDefaultEngine: () => engine,
        getEngineForSession: () => engine,
        getBiliConflict: () => null,
        inspectSession: () => ({ binding: 'weave', engineVersion: '0.8.26', auto: true }),
        refreshAllConfigs() {},
      },
      liveEngines: new Set([engine]),
      activeCompactions: new Map(),
      recoveryConfigs: new Map(),
      resolveEngineActivity: () => ({ engineActive: true, engineInactiveReason: null }),
    };
    const mount = {
      registry,
      services: { stockAdapter: null },
      getSessions: () => ctx.sessions,
      getPersistence: () => null,
      getSessionQuery: () => null,
      engineConfig: { language: 'en' },
      resolvedStartup: resolved,
      summaryConfigPath: join(root, 'summary-config.json'),
      defaultArchiveStore: archive,
      backupStore,
      defaultStateStore: engine.sessionState,
      defaultJournalStore: journal,
      progressTracker,
      getLlm: () => null,
    };
    const inspector = createStatusInspector(mount);
    const rpc = createRuntimeRpcHandler(mount, inspector);
    const enStatus = inspector.compactionStatus(session.id, { locale: 'en' });
    assert.match(enStatus.error.message, /503\/SERVER/);
    assert.equal(/[\u4e00-\u9fff]/.test(enStatus.error.message), false);

    // P2-1 & P1-2: canSkipOnce=false under block mode or continuationPending, RPC skip-once rejects block mode.
    engine._lastSpec.set(session, { thresholdTokens: 124000, messageBudgetTokens: 180000, windowSource: 'adapter', workingWindow: 200000, contextWindow: 200000, lockedWindow: 200000 });
    engine._lastTotal.set(session, 130000);
    engine.sessionState.update(session.id, (s) => ({ ...s, failures: 4, stopped: true }));
    engine._stopped.set(session.id, true);
    engine.config = { ...engine.config, pressureBreakerAction: 'block' };
    assert.equal(inspector.compactionStatus(session.id, { locale: 'en' }).canSkipOnce, false);
    await assert.rejects(rpc({ method: 'skip-once', params: { sessionId: session.id, locale: 'en' } }), { code: 'BREAKER_BLOCK_POLICY' });
    engine.config = { ...engine.config, pressureBreakerAction: 'confirm' };
    engine.sessionState.update(session.id, (s) => ({ ...s, stopped: false, failures: 1 }));
    engine._stopped.delete(session.id);
    assert.equal(inspector.compactionStatus(session.id, { locale: 'en' }).canSkipOnce, true);
    freezeContinuation(engine.sessionState, session, [0, 1], 4096);
    assert.equal(inspector.compactionStatus(session.id, { locale: 'en' }).canSkipOnce, false);
    engine.sessionState.update(session.id, (s) => { const n = { ...s }; delete n.continuationPending; return n; });

    // P2-3: /weave-status reads matched modelPolicies (0.62 + local/s2 + 1 fallback), not global (0.8 + global/s1).
    engine._serviceProvided = true;
    const hostCtx = {
      get: (name) => {
        if (name === 'agents') return { get: (id) => (id === session.id ? agent : null) };
        if (name === 'agentPresets') return { serviceFor: () => engine };
        if (name === 'compaction') return engine;
        return undefined;
      },
    };
    engine.ctx = { ...engine.ctx, get: hostCtx.get };
    const weaveRuntime = createWeaveRuntime(hostCtx, { progressTracker, backupStore, getSessions: () => ctx.sessions, getLlm: () => null, services: {} });
    weaveRuntime.liveEngines.add(engine);
    const runtimeReport = weaveRuntime.runtime.inspectSession(session.id, agent, engine);
    assert.equal(runtimeReport.binding, 'weave');
    assert.equal(runtimeReport.thresholdRatio, 0.62);
    assert.equal(runtimeReport.summaryRoute, 'local/s2');
    assert.equal(runtimeReport.summarizationFallbacksCount, 1);

    // P2-1.5: rebuilt lib/client.js clears skipOnceNotice when authoritative status returns skipOnceArmed=false.
    const clientSource = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
    let mod;
    let dicts;
    let cardComp;
    const states = [];
    const effects = [];
    let sIdx = 0;
    let eIdx = 0;
    let polledArmed = false;
    const timers = new Map();
    let tid = 1;
    const React = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c != null && c !== false && c !== true) }),
      useState: (init) => {
        const i = sIdx++;
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
        return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; }];
      },
      useEffect: (fn, deps) => {
        const i = eIdx++;
        const prev = effects[i];
        const changed = !prev || !deps || prev.deps.length !== deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
        if (changed) {
          prev?.cleanup?.();
          const cleanup = fn();
          effects[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        }
      },
    };
    const renderCard = () => {
      sIdx = 0; eIdx = 0;
      return cardComp({ sessionId: session.id });
    };
    const textOf = (node) => (typeof node === 'string' || typeof node === 'number' ? String(node) : (node?.children ?? []).map(textOf).join(' '));
    const findAction = (node, act) => {
      if (!node || typeof node !== 'object') return null;
      if (node.props?.['data-action'] === act) return node;
      for (const ch of node.children ?? []) { const m = findAction(ch, act); if (m) return m; }
      return null;
    };
    vm.runInNewContext(clientSource, {
      window: {
        React,
        __ModuleLoader__: {
          load: (declaration) => {
            mod = declaration.factory((name) => {
              assert.equal(name, 'react');
              return React;
            });
          },
        },
      },
      globalThis: { React },
      document: { visibilityState: 'visible', hidden: false, addEventListener() {}, removeEventListener() {} },
      console: { warn() {}, error() {} },
      AbortController,
      setTimeout: (fn) => { const id = tid++; timers.set(id, fn); return id; },
      clearTimeout: (id) => timers.delete(id),
      fetch: async (_url, opts) => {
        const p = JSON.parse(opts.body);
        if (p.method === 'skip-once') return { status: 200, text: async () => JSON.stringify({ ok: true, value: { ok: true, armed: true } }) };
        return {
          status: 200,
          text: async () => JSON.stringify({
            ok: true,
            value: { active: false, phase: 'error', error: { code: 'SUMMARY_TIMEOUT', message: 'timeout' }, canSkipOnce: !polledArmed, skipOnceArmed: polledArmed, bili: { detected: false } },
          }),
        };
      },
    });
    mod.apply({
      effect: (fn) => fn(),
      locale: { register: (_ns, v) => { dicts = v; return () => {}; }, bind: () => (k) => dicts.en[k] ?? k },
      slots: { inject: (_n, cb) => cb(), register: (desc, comp) => { if (desc.name === 'conversation.input.dock') cardComp = comp; return () => {}; } },
    });
    let tree = renderCard();
    await new Promise((r) => setImmediate(r));
    polledArmed = false;
    tree = renderCard();
    const skipBtn = findAction(tree, 'skip-once');
    assert.ok(skipBtn, 'Expected skip-once button in error banner');
    skipBtn.props.onClick();
    await new Promise((r) => setImmediate(r));
    tree = renderCard();
    assert.match(textOf(tree), /One-shot skip armed/i);
    // Flush the post-action authoritative poll returning skipOnceArmed=false -> notice clears.
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    tree = renderCard();
    assert.equal(/One-shot skip armed/i.test(textOf(tree)), false);

    engine.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

  // #300: All 6 remaining English error probes + skip-once pending refusal + recovery.js locale behavior.
  await test('#300: remaining English error probes, skip-once pending refusal, recovery locale, and saved modelPolicies override UI', async () => {
  const wlfFallback = { reason: 'missing-window', provider: 'acme', model: 'm1', fallbackWindow: 200000, usedFallback: true };
  for (const err of [
    { code: 'COMPACTION_REQUEST_BUDGET_EXCEEDED', windowLookupFailure: wlfFallback },
    {
      code: 'COMPACTION_CAPACITY_BLOCKED',
      measuredTokens: 150000,
      targetTokens: 120000,
      retainedTailTokens: 40000,
      retainTokens: 20000,
      committedChunks: 2,
      capacityReason: 'reduction-target-not-met',
      minimumReductionRatio: 0.25,
      windowLookupFailure: wlfFallback,
    },
    Object.assign(new Error('open turn active'), { code: 'busy' }),
    Object.assign(new Error('session compaction lock held'), { code: 'busy' }),
    Object.assign(new Error('already in progress'), { code: 'busy' }),
    Object.assign(new Error('busy now'), { code: 'busy' }),
    { code: 'RESUMABLE_COMPACTION_PENDING' },
    { code: 'CONTINUATION_PENDING_FOCUS_CONFLICT' },
    Object.assign(new Error('503'), { pluginFrame: 'lib/foo.js:12', safeDetail: '503' }),
  ]) {
    const enMsg = failureExplanation(err, null, null, { locale: 'en' });
    assert.equal(/[\u4e00-\u9fff]/.test(enMsg), false, `Expected pure English for ${err.code ?? err.message}, got: ${enMsg}`);
  }

  // /compact skip-once refusal with pending continuation returns skip-once wording (not focus wording).
  const skipPendingCmd = decorateCompactCommand(
    { name: 'compact', handler: async () => ({ kind: 'success', text: 'ok' }) },
    {
      config: { language: 'zh' },
      armSkipCompactionOnce: async () => { throw Object.assign(new Error('pending'), { code: 'RESUMABLE_COMPACTION_PENDING' }); },
    },
  );
  const skipRefuseZh = await skipPendingCmd.handler({ agent: { session: { id: 's-sp' } }, rawArgs: 'skip-once', locale: 'zh', commandId: 'sp1', signal: new AbortController().signal });
  assert.equal(skipRefuseZh.kind, 'error');
  assert.match(skipRefuseZh.text, /挂起单次跳过/);
  assert.equal(skipRefuseZh.text.includes('聚焦'), false);
  const skipRefuseEn = await skipPendingCmd.handler({ agent: { session: { id: 's-sp' } }, rawArgs: 'skip-once', locale: 'en', commandId: 'sp2', signal: new AbortController().signal });
  assert.equal(skipRefuseEn.kind, 'error');
  assert.match(skipRefuseEn.text, /one-shot skip/i);
  assert.equal(/[\u4e00-\u9fff]/.test(skipRefuseEn.text), false);

  // recovery.js visibleFailure / automaticFailure follow engine.config.language ('en' -> English, 'auto'/'zh' -> Chinese default).
  const fakeEnEngine = { config: { language: 'en' }, _keyOf: () => 'k', _stopped: new Map([['k', true]]) };
  const fakeAutoEngine = { config: { language: 'auto' }, _keyOf: () => 'k', _stopped: new Map() };
  const fakeZhEngine = { config: { language: 'zh' }, _keyOf: () => 'k', _stopped: new Map() };
  const visEn = visibleFailure(fakeEnEngine, { code: 'COMPACTION_STOPPED' });
  assert.equal(/[\u4e00-\u9fff]/.test(visEn.message), false);
  const autoEn = automaticFailure(fakeEnEngine, { id: 's' }, { code: 'SERVER', status: 503 });
  assert.equal(/[\u4e00-\u9fff]/.test(autoEn.message), false);
  assert.match(autoEn.message, /Automatic compaction failed/);
  assert.match(autoEn.message, /breaker tripped/i);
  assert.match(automaticFailure(fakeAutoEngine, { id: 's' }, { code: 'SERVER', status: 503 }).message, /自动压缩未能完成/);
  assert.match(automaticFailure(fakeZhEngine, { id: 's' }, { code: 'SERVER', status: 503 }).message, /自动压缩未能完成/);

  // #300: Saved modelPolicies override flag (including explicit []) vs untouched form state + restore button visibility.
  const makeH = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c != null && c !== false && c !== true) });
  const textTree = (n) => (typeof n === 'string' || typeof n === 'number' ? String(n) : (n?.children ?? []).map(textTree).join(' '));
  const findBtn = (n, id) => {
    if (!n || typeof n !== 'object') return null;
    if (n.props?.id === id) return n;
    for (const c of n.children ?? []) { const m = findBtn(c, id); if (m) return m; }
    return null;
  };
  const enT = (k) => dictionaries.en[k] ?? k;
  const twoPolicies = [
    { provider: 'acme', model: 'm1', thresholdRatio: 0.7 },
    { provider: 'acme', model: 'm2', thresholdRatio: 0.75 },
  ];
  const savedTwo = decodeServerSubset({ modelPolicies: twoPolicies }, { modelPolicies: [{ provider: 'yaml', model: 'y1', thresholdRatio: 0.8 }] });
  assert.equal(savedTwo.touched.modelPoliciesRows, false);
  assert.equal(savedTwo.hasSavedModelPoliciesOverride, true);
  const treeTwo = renderModelPoliciesEditor({
    h: makeH, t: enT, rows: savedTwo.values.modelPoliciesRows, inheritedCount: 1,
    touched: savedTwo.touched.modelPoliciesRows, isOverride: savedTwo.hasSavedModelPoliciesOverride,
    disabled: false, onChangeRows() {}, onResetInherited() {},
  });
  assert.match(textTree(treeTwo), /Settings override/);
  assert.ok(findBtn(treeTwo, 'weave-model-policies-reset'));

  const savedEmpty = decodeServerSubset({ modelPolicies: [] }, { modelPolicies: [{ provider: 'yaml', model: 'y1', thresholdRatio: 0.8 }] });
  assert.equal(savedEmpty.touched.modelPoliciesRows, false);
  assert.equal(savedEmpty.hasSavedModelPoliciesOverride, true);
  const treeEmpty = renderModelPoliciesEditor({
    h: makeH, t: enT, rows: savedEmpty.values.modelPoliciesRows, inheritedCount: 1,
    touched: savedEmpty.touched.modelPoliciesRows, isOverride: savedEmpty.hasSavedModelPoliciesOverride,
    disabled: false, onChangeRows() {}, onResetInherited() {},
  });
  assert.match(textTree(treeEmpty), /Settings override/);
  assert.ok(findBtn(treeEmpty, 'weave-model-policies-reset'));

  const inheritedOnly = decodeServerSubset({}, { modelPolicies: [{ provider: 'yaml', model: 'y1', thresholdRatio: 0.8 }] });
  assert.equal(inheritedOnly.touched.modelPoliciesRows, false);
  assert.equal(inheritedOnly.hasSavedModelPoliciesOverride, false);
  const treeInherited = renderModelPoliciesEditor({
    h: makeH, t: enT, rows: inheritedOnly.values.modelPoliciesRows, inheritedCount: 1,
    touched: inheritedOnly.touched.modelPoliciesRows, isOverride: inheritedOnly.hasSavedModelPoliciesOverride,
    disabled: false, onChangeRows() {}, onResetInherited() {},
  });
  assert.match(textTree(treeInherited), /Inherited YAML/);
  assert.equal(findBtn(treeInherited, 'weave-model-policies-reset'), null);

  // Ordinary save of another field preserves override flag without sending modelPolicies.
  const otherSaveParams = buildSettingsRpcParams(
    { ...savedTwo.values, provider: '', model: '', maxTokens: '', thresholdRatio: 82, loadedThresholdRatio: null, minimumReductionRatio: null, loadedMinimumReductionRatio: null },
    savedTwo.touched,
    false,
  );
  assert.equal(Object.hasOwn(otherSaveParams, 'modelPolicies'), false);

  // End-to-end Settings UI via rebuilt lib/client.js: [m1, m2] -> ordinary save -> [] -> reset clears back to YAML inherited.
  const clientSrc = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  let settingsMod;
  let settingsDicts;
  let settingsComp;
  const sStates = [];
  const sEffects = [];
  let ssIdx = 0;
  let seIdx = 0;
  let serverCfg = { modelPolicies: twoPolicies, thresholdRatio: 0.8 };
  const inheritedPol = { modelPolicies: [{ provider: 'yaml', model: 'y1', thresholdRatio: 0.8 }] };
  const rpcCalls = [];
  const sReact = {
    createElement: makeH,
    useState: (init) => {
      const i = ssIdx++;
      if (!(i in sStates)) sStates[i] = typeof init === 'function' ? init() : init;
      return [sStates[i], (v) => { sStates[i] = typeof v === 'function' ? v(sStates[i]) : v; }];
    },
    useEffect: (fn, deps) => {
      const i = seIdx++;
      const prev = sEffects[i];
      const changed = !prev || !deps || prev.deps.length !== deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = fn();
        sEffects[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
      }
    },
  };
  vm.runInNewContext(clientSrc, {
    window: {
      React: sReact,
      __ModuleLoader__: { load: (decl) => { settingsMod = decl.factory(() => sReact); } },
    },
    globalThis: { React: sReact },
    document: { visibilityState: 'visible', hidden: false, addEventListener() {}, removeEventListener() {} },
    console: { warn() {}, error() {} },
    AbortController,
    setTimeout: () => 1,
    clearTimeout: () => {},
    fetch: async (_url, opts) => {
      const p = JSON.parse(opts.body);
      rpcCalls.push(p);
      if (p.method === 'catalog') return { status: 200, text: async () => JSON.stringify({ ok: true, value: { providers: [] } }) };
      if (p.method === 'set') {
        if (Array.isArray(p.params?.clear) && p.params.clear.includes('modelPolicies')) {
          const next = { ...serverCfg };
          delete next.modelPolicies;
          serverCfg = next;
        } else if (Array.isArray(p.params?.modelPolicies)) {
          serverCfg = { ...serverCfg, modelPolicies: p.params.modelPolicies };
        }
        return { status: 200, text: async () => JSON.stringify({ ok: true, value: { config: serverCfg, inheritedPolicyConfig: inheritedPol } }) };
      }
      return { status: 200, text: async () => JSON.stringify({ ok: true, value: { config: serverCfg, inheritedPolicyConfig: inheritedPol, engineActive: true, presets: [] } }) };
    },
  });
  settingsMod.apply({
    effect: (fn) => fn(),
    locale: { register: (_ns, v) => { settingsDicts = v; return () => {}; }, bind: () => (k) => settingsDicts.en[k] ?? k },
    slots: { inject: (_n, cb) => cb(), register: (desc, comp) => { if (desc.name === 'settings.section') settingsComp = comp; return () => {}; } },
  });
  const renderSettings = () => { ssIdx = 0; seIdx = 0; return settingsComp({}); };
  const flush = async () => { for (let k = 0; k < 4; k += 1) await new Promise((r) => setImmediate(r)); };
  renderSettings();
  await flush();
  let sTree = renderSettings();
  assert.match(textTree(sTree), /Settings override/);
  assert.ok(findBtn(sTree, 'weave-model-policies-reset'));
  // Click Restore YAML inheritance -> sends clear: ['modelPolicies'] -> switches back to Inherited from YAML and hides button.
  findBtn(sTree, 'weave-model-policies-reset').props.onClick();
  await flush();
  sTree = renderSettings();
  const clearCall = rpcCalls.find((c) => c.method === 'set' && Array.isArray(c.params?.clear) && c.params.clear.includes('modelPolicies'));
  assert.ok(clearCall);
  assert.match(textTree(sTree), /Inherited YAML/);
  assert.equal(findBtn(sTree, 'weave-model-policies-reset'), null);
  });

  console.log(JSON.stringify({ passed: results.filter((r) => r.pass).length, failed: results.filter((r) => !r.pass).length, results }, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
