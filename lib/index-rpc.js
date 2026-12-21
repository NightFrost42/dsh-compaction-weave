// Dispatch authorized Settings and session operations. HTTP admission lives elsewhere.
// Use one raw route snapshot for both guards before any file write or engine refresh.
// Recovery and compaction must share the engine's transaction registry.

import { clearResumableCompaction, publicBreakerSummary } from './state.js';
import { clearPendingContinuation } from './continuation-pending.js';
import { evaluateWindowBudgetGuard, forgetLockedWindow } from './window.js';
import { resolveConfig } from './config.js';
import { restoreSessionBackup, summarizeBackups } from './session-backup.js';
import { detectBiliSession } from './foreign-fold.js';
import { handleSummaryConfigRpc, mergeSummaryConfig, readSummaryConfig } from './summary-config.js';
import { activeTransactions, isGlobalSessionBusy } from './engine/shared.js';
import { PLUGIN_VERSION, readInstalledVersion, safePluginVersion } from './version.js';

function createRpcError(code, message) {
  return Object.assign(new Error(message), { code });
}

function resolveSessionId(params) {
  const id = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
  if (!id) throw createRpcError('INVALID_SESSION_ID', 'sessionId is required');
  return id;
}

function assertWindowBudget({ publicStatus, rawLockedEntry }, previous, next) {
  const project = config => evaluateWindowBudgetGuard({
    provider: publicStatus.provider,
    model: publicStatus.model,
    liveAdapterWindow: publicStatus.liveAdapterWindow,
    rawReserved: publicStatus.reservedCompletionTokens,
    effectiveFallback: config.windowFallback,
    clampMin: config.windowClampMin,
    effectiveMap: config.windowProviderMap,
    lockedEntry: rawLockedEntry,
  });
  const beforeGuard = previous ? project(previous) : null;
  const afterGuard = project(next);
  if (!afterGuard || afterGuard.effectiveBudget > 0) return;
  const fallbackChanged = afterGuard.targetKind === 'fallback' && previous?.windowFallback !== next.windowFallback;
  const routeChanged = ['matchedKey', 'matchedValue', 'window', 'effectiveReserved', 'effectiveBudget']
    .some(key => beforeGuard?.[key] !== afterGuard[key]);
  if (!fallbackChanged && !routeChanged) return;
  throw createRpcError(
    'INVALID_WINDOW_MESSAGE_BUDGET',
    `未保存。窗口（${afterGuard.window} tok）扣除当前路由预留输出（${afterGuard.effectiveReserved} tok）后可用消息预算为 ${afterGuard.effectiveBudget} <= 0；请调大窗口、为该模型配置 windowProviderMap 或降低主回答 maxTokens。 / Not saved. Effective message budget is ${afterGuard.effectiveBudget} <= 0 (window ${afterGuard.window} tok minus reserved output ${afterGuard.effectiveReserved} tok); raise the window, map this model in windowProviderMap, or lower maxTokens.`,
  );
}

function createSettingsHandler({ registry, engineConfig, summaryConfigPath, getLlm }, inspector) {
  const { runtime, liveEngines } = registry;

  function buildSettingsView(result, sessionId) {
    return {
      ...result,
      windowStatus: inspector.collectWindowStatus(sessionId),
      inheritedWindowConfig: inspector.publicInheritedWindowConfig(),
      inheritedPolicyConfig: inspector.publicInheritedPolicyConfig(),
      runtimeDetails: inspector.readRuntimeDetails(),
    };
  }

  async function handleSummaryConfigGetRpc(payload, sessionId) {
    const result = await handleSummaryConfigRpc(payload, summaryConfigPath);
    const biliConflict = runtime.getBiliConflict();
    let archiveStorage = null;
    try {
      archiveStorage = await inspector.collectArchiveStorageSummary(runtime.getDefaultEngine());
    } catch {
      archiveStorage = null;
    }
    // Settings loads are infrequent. Never stat the package on progress
    // polls or compaction steps. Old engine instances may lack a version.
    const installedVersion = await readInstalledVersion();
    const versions = new Set();
    let unknownEngineCount = 0;
    for (const engine of liveEngines) {
      let version;
      try { version = safePluginVersion(engine.pluginVersion); } catch {}
      if (version) versions.add(version);
      else unknownEngineCount++;
    }
    return {
      ...buildSettingsView(result, sessionId),
      engineActive: Boolean(runtime.getDefaultEngine()),
      runtimeInfo: {
        scope: 'host', pluginVersion: PLUGIN_VERSION, installedVersion,
        engineCount: liveEngines.size, engineVersions: [...versions].sort(), unknownEngineCount,
      },
      ...(biliConflict ? { biliConflict } : {}),
      ...(archiveStorage ? { archiveStorage } : {}),
    };
  }

  async function handleSummaryConfigUpdateRpc(payload, params, sessionId) {
    const cleared = new Set(Array.isArray(params.clear) ? params.clear : []);
    const shouldValidateWindow = payload.method === 'clear' ||
      ['windowFallback', 'windowProviderMap'].some(key => Object.hasOwn(params, key) || cleared.has(key));
    let previous = null;
    if (shouldValidateWindow) {
      try {
        previous = resolveConfig(mergeSummaryConfig(engineConfig, readSummaryConfig(summaryConfigPath))).config;
      } catch {
        // A corrupt override must remain repairable.
      }
    }
    const result = await handleSummaryConfigRpc(payload, summaryConfigPath, getLlm(), saved => {
      let mergedResolved;
      try {
        mergedResolved = resolveConfig(mergeSummaryConfig(engineConfig, saved)).config;
        for (const engine of liveEngines) engine.validateSettings?.(saved);
      } catch {
        throw createRpcError('INCOMPATIBLE_ENGINE_SETTINGS',
          '未保存。设置与引擎或模型策略冲突，请检查触发线与保留比例。 / Not saved. Check engine and model rules, including the trigger and retention ratios.');
      }
      if (shouldValidateWindow) assertWindowBudget(inspector.inspectWindowStatus(sessionId), previous, mergedResolved);
    });
    inspector.invalidateArchiveStats();
    runtime.refreshAllConfigs();
    return buildSettingsView(result, sessionId);
  }

  return (payload, params) => {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    if (payload?.method === 'get') return handleSummaryConfigGetRpc(payload, sessionId);
    if (payload?.method === 'set' || payload?.method === 'clear') {
      return handleSummaryConfigUpdateRpc(payload, params, sessionId);
    }
    return handleSummaryConfigRpc(payload, summaryConfigPath, getLlm());
  };
}

async function resetStoredBreaker(sessionId, { services, defaultStateStore, defaultJournalStore }, action) {
  if (services.stockAdapter?.blocked?.has?.(sessionId)) {
    throw createRpcError(
      'RECOVERY_REQUIRED',
      'Session writer is quarantined; restart DSH to restore the verified transaction backup before resetting.',
    );
  }
  const pending = await defaultJournalStore.pending(sessionId);
  if (Array.isArray(pending) && pending.length > 0) {
    throw createRpcError(
      'RECOVERY_REQUIRED',
      'Pending compaction recovery journal exists for this session; recover or restart DSH before resetting.',
    );
  }
  const res = defaultStateStore.resetBreaker(sessionId, { rebuildOnInvalid: true });
  if (res.windowCleared || res.rebuilt) {
    forgetLockedWindow(sessionId);
  }
  return {
    ok: true,
    sessionId,
    reset: res.reset === true,
    rebuilt: res.rebuilt === true,
    windowCleared: Boolean(res.windowCleared || res.rebuilt),
    previousFailures: res.previousFailures ?? null,
    wasStopped: res.wasStopped ?? null,
    ...publicBreakerSummary(res.state, action),
  };
}

/**
 * Return an async dispatcher over mount stores and projections. Reject with coded errors
 * (busy, CONFIRMATION_REQUIRED, INVALID_WINDOW_MESSAGE_BUDGET) before unsafe changes.
 * Confirmed controls may write stores, restore sessions or start model-backed work.
 */
export function createRuntimeRpcHandler(mount, inspector) {
  const { registry, services, getSessions, getPersistence, progressTracker, backupStore,
    defaultStateStore, defaultArchiveStore } = mount;
  const { runtime, activeCompactions, liveEngines, recoveryConfigs } = registry;
  const { publicBiliInfo, invalidateBiliDetection, effectivePressureBreakerAction } = inspector;
  const handleSettings = createSettingsHandler(mount, inspector);

  function resolveSessionTarget(sessionId) {
    const sessions = getSessions();
    const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : null;
    const engine = runtime.getEngineForSession(session);
    return { session, engine, sessions };
  }

  function isSessionBusy(sessionId, engine, session) {
    return progressTracker.hasActiveRun(sessionId) || isGlobalSessionBusy(sessionId) ||
      Boolean(session && engine?._busy?.has(session));
  }

  async function handleBiliRpc(method, params) {
    const sessionId = resolveSessionId(params);
    if (method === 'bili-inspect') {
      const { session, engine } = resolveSessionTarget(sessionId);
      const activeBackupStore = engine?.backupStore ?? backupStore;
      const bili = publicBiliInfo(session);
      const backups = activeBackupStore.list(sessionId);
      const busy = isSessionBusy(sessionId, engine, session) || activeCompactions.has(sessionId);
      return { bili, backups, busy, hasOpenTurn: bili.hasOpenTurn };
    }
    if (params.confirmIrreversible !== true) {
      throw createRpcError(
        'CONFIRMATION_REQUIRED',
        'Irreversible conversion requires confirmIrreversible: true.',
      );
    }
    const { sessions, session, engine } = resolveSessionTarget(sessionId);
    if (!session) {
      throw createRpcError('SESSION_NOT_FOUND', `Session "${sessionId}" is not loaded.`);
    }
    if (!engine || typeof engine.migrateBiliSession !== 'function') {
      throw createRpcError('ENGINE_UNAVAILABLE', 'Weave compaction engine is not ready for this session.');
    }
    if (isSessionBusy(sessionId, engine, session)) {
      throw createRpcError('busy', 'Compaction or migration is already in progress for this session.');
    }
    const det = detectBiliSession(session);
    if (!det.detected) {
      throw createRpcError('NOT_BILI_SESSION', 'No unmigrated billion-context format detected in this session.');
    }
    if (det.hasOpenTurn) {
      throw createRpcError('busy', 'Cannot convert while a turn is open; wait until the session is idle.');
    }
    const persistence = getPersistence();
    const result = await engine.migrateBiliSession(session, {
      asyncRollingWave: true,
      sessions,
      backend: persistence,
      sessionPersistence: persistence,
    });
    invalidateBiliDetection(session);
    return result;
  }

  async function handleBackupRpc(method, params) {
    const sessionId = resolveSessionId(params);
    if (method === 'backup-list') {
      const { engine } = resolveSessionTarget(sessionId);
      const activeBackupStore = engine?.backupStore ?? backupStore;
      const summary = summarizeBackups(activeBackupStore, sessionId);
      return {
        backups: activeBackupStore.list(sessionId),
        pendingRestore: activeBackupStore.readPendingRestore(sessionId),
        originalBackupId: summary.originalBackupId,
        latestBackupId: summary.latestBackupId,
        items: summary.items,
      };
    }
    if (params.confirmRestore !== true) {
      throw createRpcError('CONFIRMATION_REQUIRED', 'Backup restore requires confirmRestore: true.');
    }
    const backupId = typeof params.backupId === 'string' && params.backupId.trim() ? params.backupId.trim() : undefined;
    const { engine, session, sessions } = resolveSessionTarget(sessionId);
    const { stockAdapter } = services;
    const defaultSpec = [...recoveryConfigs.values()][0];
    const stateStore = engine?.sessionState ?? defaultSpec?.[1] ?? null;
    const transactionKey = stateStore ? `${stateStore.root}:${JSON.stringify(sessionId)}` : `restore:${JSON.stringify(sessionId)}`;
    const isBusy =
      activeTransactions.has(transactionKey) ||
      isSessionBusy(sessionId, engine, session) ||
      Boolean(engine?._busy && [...engine._busy].some((s) => s?.id === sessionId));
    if (isBusy) {
      throw createRpcError('busy', 'Cannot restore while compaction, migration, or another restore is active on this session.');
    }
    const persistence = getPersistence();
    let res;
    if (engine && typeof engine.restoreSessionBackupFor === 'function') {
      res = await engine.restoreSessionBackupFor(sessionId, {
        backupId,
        sessions,
        backend: persistence,
        sessionPersistence: persistence,
        stockAdapter,
      });
    } else {
      activeTransactions.add(transactionKey);
      try {
        res = await progressTracker.withRun(
          sessionId,
          { trigger: 'restore', phase: 'restoring', overallPercent: 20 },
          () =>
            restoreSessionBackup(backupStore, {
              sessionId,
              backupId,
              sessions,
              backend: persistence,
              sessionPersistence: persistence,
              stockAdapter,
              stateStore: defaultSpec?.[1],
              journal: defaultSpec?.[0],
            }),
        );
      } finally {
        activeTransactions.delete(transactionKey);
      }
    }
    if (session) invalidateBiliDetection(session);
    return {
      status: res.status,
      requiresReopen: res.requiresReopen === true,
      backupId: res.backupId,
      backupPath: res.backupPath,
      targetPath: res.targetPath,
    };
  }

  async function handleCompactionControlRpc(method, params) {
    const sessionId = resolveSessionId(params);
    if (method === 'discard-resume' && params.confirmDiscard !== true) {
      throw createRpcError('CONFIRMATION_REQUIRED', 'Discarding resumable progress requires confirmDiscard: true.');
    }
    const { engine, session, sessions } = resolveSessionTarget(sessionId);
    if (method === 'cancel-compaction') {
      const res = typeof engine?.cancelActiveCompactionFor === 'function'
        ? engine.cancelActiveCompactionFor(sessionId)
        : progressTracker.cancelRun(sessionId);
      return {
        cancelled: res?.cancelled === true,
        runId: res?.runId ?? null,
      };
    }
    if (method === 'discard-resume') {
      if (isSessionBusy(sessionId, engine, session)) {
        throw createRpcError('busy', 'Compaction is currently active; pause it before discarding saved progress.');
      }
      if (engine && typeof engine.discardResumableFor === 'function') {
        return engine.discardResumableFor(sessionId);
      }
      const activeStateStore = engine?.sessionState ?? defaultStateStore;
      return {
        discarded: clearResumableCompaction(activeStateStore, sessionId),
        clearedContinuation: clearPendingContinuation(activeStateStore, sessionId),
      };
    }
    if (isSessionBusy(sessionId, engine, session)) {
      return {
        accepted: true,
        alreadyRunning: true,
        completed: false,
        runId: progressTracker.snapshot(sessionId)?.runId ?? null,
      };
    }
    if (!session) {
      throw createRpcError('SESSION_NOT_FOUND', `Session "${sessionId}" is not loaded.`);
    }
    const resume = method === 'resume-compaction';
    const action = resume ? 'resumeCompactionFor' : 'retryCompactionFor';
    if (typeof engine?.[action] !== 'function') {
      throw createRpcError('ENGINE_UNAVAILABLE', 'Weave compaction engine is not ready for this session.');
    }
    const persistence = getPersistence();
    const res = await engine[action](session, {
      ...(resume ? { manualRetry: true } : {}),
      asyncRollingWave: true,
      idempotent: true,
      sessions,
      backend: persistence,
      sessionPersistence: persistence,
    });
    if (resume && !res) {
      throw createRpcError('NO_RESUMABLE_COMPACTION', 'No resumable compaction job exists for this session.');
    }
    invalidateBiliDetection(session);
    return {
      accepted: true,
      alreadyRunning: res?.alreadyRunning === true,
      completed: res?.completed === true,
      runId: res?.runId ?? null,
    };
  }

  async function handleBreakerRpc(method, params) {
    const sessionId = resolveSessionId(params);
    if (method === 'bypass-breaker') {
      const bypass = params.bypass !== false;
      if (bypass === true && params.confirmBypass !== true) {
        throw createRpcError('CONFIRMATION_REQUIRED', 'Bypassing the circuit breaker requires confirmBypass: true.');
      }
      const { engine } = resolveSessionTarget(sessionId);
      const action = effectivePressureBreakerAction(engine);
      if (bypass === true && action === 'block') {
        throw createRpcError(
          'BREAKER_BLOCK_POLICY',
          'pressureBreakerAction is set to block; bypassing the circuit breaker is disabled.',
        );
      }
      let summary;
      if (engine && typeof engine.setBreakerBypassFor === 'function') {
        summary = engine.setBreakerBypassFor(sessionId, bypass);
      } else {
        const activeStateStore = engine?.sessionState ?? defaultStateStore;
        const nextState = activeStateStore.update(sessionId, current => ({
          ...current,
          breakerBypassed: current.stopped ? Boolean(bypass) : false,
        }));
        summary = publicBreakerSummary(nextState, action);
      }
      return { ok: true, sessionId, ...summary };
    }
    const { engine, session } = resolveSessionTarget(sessionId);
    if (isSessionBusy(sessionId, engine, session)) {
      throw createRpcError(
        'busy',
        'Compaction or migration is currently active for this session; pause or wait for it to finish before resetting.',
      );
    }
    let result;
    if (engine && typeof engine.resetBreakerFor === 'function') {
      result = await engine.resetBreakerFor(session ?? sessionId);
    } else {
      result = await resetStoredBreaker(sessionId, mount, effectivePressureBreakerAction(engine));
    }
    for (const liveEngine of liveEngines) {
      liveEngine._clearInMemoryBreaker?.(sessionId, session);
    }
    return result;
  }

  async function handleArchiveRpc(method, params) {
    const engine = runtime.getDefaultEngine();
    const archive = engine?.archive ?? defaultArchiveStore;
    let result;
    if (method === 'archive-compress-legacy') result = await archive.compressLegacySpans();
    if (method === 'archive-cleanup-orphans') {
      if (params.confirmDelete !== true) {
        throw createRpcError('CONFIRMATION_REQUIRED', 'Orphan archive cleanup requires confirmDelete: true.');
      }
      result = await archive.cleanupOrphanArchives({ confirmDelete: true, ...inspector.buildArchiveOptions(engine) });
    }
    const storage = await inspector.collectArchiveStorageSummary(engine, { force: true });
    return { ...result, storage };
  }

  return async function handleRuntimeRpc(payload) {
    const method = typeof payload?.method === 'string' ? payload.method : '';
    const params = payload?.params && typeof payload.params === 'object' ? payload.params : {};
    switch (method) {
      case 'status': return inspector.compactionStatus(params.sessionId);
      case 'self-check': return runtime.inspectSession(resolveSessionId(params));
      case 'bili-inspect':
      case 'bili-migrate': return handleBiliRpc(method, params);
      case 'backup-list':
      case 'backup-restore': return handleBackupRpc(method, params);
      case 'cancel-compaction':
      case 'resume-compaction':
      case 'discard-resume':
      case 'retry-compaction': return handleCompactionControlRpc(method, params);
      case 'bypass-breaker':
      case 'reset-breaker': return handleBreakerRpc(method, params);
      case 'archive-stats':
      case 'archive-compress-legacy':
      case 'archive-cleanup-orphans': return handleArchiveRpc(method, params);
      default: return handleSettings(payload, params);
    }
  };
}
