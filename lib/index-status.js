// Read session, storage and route snapshots without writing, dispatching or changing sessions.
// Only local projection caches are refreshed. Never serialize a raw route lock.
// Runtime mutations and Settings validation belong to their respective handlers.

import { publicBreakerSummary, publicOrphanedPendingSummary, resolvePendingStatusState, publicResumableSummary } from './state.js';
import { assertPendingSource, assertPendingStructure } from './continuation-pending.js';
import { isUntrustedWindowRecord, projectLockedWindow, resolveEffectiveCompactSpec, resolveLockedRouteWindow } from './window.js';
import { DEFAULT_CONFIG, isValidProviderMapKey, resolveTargetPolicy } from './config.js';
import { isSqlitePersistence, summarizeBackups } from './session-backup.js';
import { measureArchiveUsage } from './history.js';
import { detectBiliSession } from './foreign-fold.js';
import { readSummaryConfig, resolveSummarySettings } from './summary-config.js';
import { buildWindowBudgetStatus, failureExplanation } from './failure-diagnostics.js';
import { resolveUiLocale } from './locale.js';
import { safeSessionRequestHeader } from './meter.js';
import { inspectMountedEngines } from './runtime-report.js';

/** Project a resumable job from the same state read. Source errors become public status codes. */
export function buildPendingStatus(session, state, resumable, { locale } = {}) {
  const pending = state?.continuationPending;
  if (pending === undefined) return resumable;
  let errorCode = null;
  if (session) {
    try {
      assertPendingStructure(pending);
      assertPendingSource(session, pending);
    } catch (error) {
      errorCode = error?.code ?? 'CONTINUATION_PENDING_SOURCE_CHANGED';
    }
  }
  const status = resolvePendingStatusState({ loaded: Boolean(session), errorCode });
  status.lastErrorMessage = status.lastErrorCode
    ? failureExplanation({ code: status.lastErrorCode }, null, null, { locale: resolveUiLocale({ locale }) })
    : null;
  if (!resumable) return publicOrphanedPendingSummary(state, status);
  // A successful source check cannot resolve a policy change or a focus conflict.
  const keepJobError = !errorCode && resumable.lastErrorCode &&
    !['CONTINUATION_PENDING_RANGE', 'CONTINUATION_PENDING_SOURCE_CHANGED', 'CONTINUATION_PENDING_INVALID'].includes(resumable.lastErrorCode);
  return {
    ...resumable,
    ...status,
    ...(keepJobError ? { lastErrorCode: resumable.lastErrorCode, lastErrorMessage: resumable.lastErrorMessage } : {}),
    canAutoResume: resumable.canAutoResume && !status.sourceChanged && Boolean(session),
  };
}

const sanitizeProviderMapView = raw => {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidProviderMapKey(k) || k.length > 160) continue;
    if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 1) {
      out[k] = v;
    }
  }
  return out;
};

const safeWindowIdent = value => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 160 ? trimmed : null;
};

const resolveWindowSize = value =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;

function buildPublicLock(lockedEntry) {
  if (!lockedEntry) return null;
  const mappedWindow = resolveWindowSize(lockedEntry.mappedWindow);
  const adapterCeiling = resolveWindowSize(lockedEntry.adapterCeiling);
  return {
    window: resolveWindowSize(lockedEntry.window),
    safetyWindow: resolveWindowSize(lockedEntry.safetyWindow),
    source: typeof lockedEntry.source === 'string' ? lockedEntry.source : null,
    trusted: typeof lockedEntry.trusted === 'boolean' ? lockedEntry.trusted : null,
    ...(mappedWindow !== null ? { mappedWindow } : {}),
    ...(lockedEntry.wildcardMapped === true ? { wildcardMapped: true } : {}),
    ...(adapterCeiling !== null ? { adapterCeiling } : {}),
  };
}

function resolveReservedTokens(header, spec) {
  for (const value of [header?.maxTokens, spec?.rawReservedCompletionTokens]) {
    if (Number.isFinite(value) && value >= 0) return Math.round(value);
  }
  if (Number.isFinite(spec?.contextWindow) && Number.isFinite(spec.messageBudgetTokens) &&
      spec.contextWindow >= spec.messageBudgetTokens) return Math.round(spec.contextWindow - spec.messageBudgetTokens);
  return null;
}

function resolveWindowRoute({ session, failure, spec, stored }) {
  const header = safeSessionRequestHeader(session)?.config;
  const resolveIdent = key => safeWindowIdent(header?.[key]) ?? safeWindowIdent(failure?.[key]) ??
    safeWindowIdent(spec?.[key]) ?? safeWindowIdent(stored?.[key]);
  const provider = resolveIdent('provider');
  const model = resolveIdent('model');
  const matches = entry => entry && (!provider || provider === safeWindowIdent(entry.provider)) &&
    (!model || model === safeWindowIdent(entry.model));
  return {
    provider, model, header,
    activeSpec: matches(spec) ? spec : null,
    activeFailure: matches(failure) ? failure : null,
    rawLockedEntry: stored ? resolveLockedRouteWindow(stored, provider ?? undefined, model ?? undefined) : null,
  };
}

// A hot save leaves the in-flight spec intact. Reuse its route observations, but
// project the next lock and policy locally without resolving metadata or persisting a lock.
function resolveCurrentWindowBudget(route, config, adapterWindow, rawReserved) {
  const { provider, model, activeSpec, rawLockedEntry } = route;
  const safetyWindow = resolveWindowSize(activeSpec?.safetyWindow ?? activeSpec?.contextWindow);
  if (!safetyWindow || rawReserved === null) return buildWindowBudgetStatus(activeSpec);
  const { entry, matched } = projectLockedWindow({
    previous: rawLockedEntry ?? {
      provider, model, safetyWindow, window: activeSpec.lockedWindow ?? safetyWindow, source: activeSpec.windowSource,
    },
    provider, model, adapterWindow, providerMap: config.windowProviderMap,
    fallback: config.windowFallback, clampMin: config.windowClampMin,
    allowWindowMapAboveAdapter: config.allowWindowMapAboveAdapter === true,
  });
  const policy = resolveTargetPolicy(config, provider, model);
  try {
    const spec = resolveEffectiveCompactSpec({
      policy, safetyWindow: entry.safetyWindow, adapterWindow, rawReserved, matchedMap: matched, windowSource: entry.source,
    });
    return { safetyWindow: entry.safetyWindow, ...buildWindowBudgetStatus({ ...spec, policy }) };
  } catch (error) {
    // Invalid budgets must remain repairable in Settings without advertising stale numbers.
    if (error.code === 'COMPACTION_INVALID_BUDGET' || error.code === 'COMPACTION_RETAIN_EXCEEDS_THRESHOLD') return {};
    throw error;
  }
}

function buildWindowStatus(route, windowClampMin, effectiveWindowFallback, effectiveCfg) {
  const { provider, model, header, activeSpec, activeFailure, rawLockedEntry: lockedEntry } = route;
  const source =
    typeof lockedEntry?.source === 'string' && ['locked', 'config', 'adapter', 'fallback'].includes(lockedEntry.source)
      ? lockedEntry.source
      : (activeFailure?.usedFallback ? 'fallback' : activeSpec ? (activeSpec.windowSource ?? 'adapter') : null);
  const rawWindow = lockedEntry?.window ?? activeSpec?.lockedWindow ?? activeSpec?.contextWindow ?? null;
  const rawSafety = lockedEntry?.safetyWindow ?? activeSpec?.safetyWindow ?? activeSpec?.contextWindow ?? null;
  // Live adapterWindow comes ONLY from the active matching route spec and NEVER when that route currently has a lookup failure.
  const liveAdapterWindow = activeFailure
    ? null
    : (resolveWindowSize(activeSpec?.adapterWindow) ??
      (activeSpec?.windowSource === 'adapter' ? resolveWindowSize(activeSpec?.lockedWindow) : null));
  const reservedCompletionTokens = resolveReservedTokens(header, activeSpec);
  // Decide before redacting the route and projecting a missing trust flag to null.
  const trusted = lockedEntry
    ? !isUntrustedWindowRecord(lockedEntry, effectiveWindowFallback, Boolean(provider && model))
    : Boolean(source === 'locked' || source === 'config' || source === 'adapter');
  const lookupFailure = activeFailure
    ? {
        reason: typeof activeFailure.reason === 'string' ? activeFailure.reason : 'missing-window',
        usedFallback: activeFailure.usedFallback === true,
        provider: safeWindowIdent(activeFailure.provider),
        model: safeWindowIdent(activeFailure.model),
      }
    : null;

  return {
    source,
    window: resolveWindowSize(rawWindow),
    safetyWindow: resolveWindowSize(rawSafety),
    ...resolveCurrentWindowBudget(route, effectiveCfg, liveAdapterWindow, reservedCompletionTokens),
    adapterWindow: liveAdapterWindow,
    liveAdapterWindow,
    lockedEntry: buildPublicLock(lockedEntry),
    reservedCompletionTokens,
    trusted,
    provider,
    model,
    windowClampMin,
    effectiveWindowFallback,
    clamped: Boolean(source === 'fallback' && effectiveWindowFallback < windowClampMin),
    lookupFailure,
  };
}

function readSessionState(store, id) {
  if (typeof id !== 'string' || !id) return null;
  try { return store.read(id); } catch { return null; }
}

const publicSessionMemoryInfo = (engine, sessionId) => {
  if (!engine || typeof engine.sessionMemoryStatusFor !== 'function') return null;
  try {
    const raw = engine.sessionMemoryStatusFor(sessionId);
    if (!raw || typeof raw !== 'object') return null;
    const mode = raw.mode === 'jit' || raw.mode === 'continuous' || raw.mode === 'off'
      ? raw.mode
      : (raw.enabled === true ? 'continuous' : 'off');
    return {
      mode,
      enabled: mode !== 'off',
      ready: raw.ready === true,
      updating: raw.updating === true,
      coveredNodes: Number.isSafeInteger(raw.coveredNodes) && raw.coveredNodes >= 0 ? raw.coveredNodes : 0,
      coveredThroughSeq: Number.isSafeInteger(raw.coveredThroughSeq) && raw.coveredThroughSeq >= 0 ? raw.coveredThroughSeq : null,
      updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.length <= 64 ? raw.updatedAt : null,
      callsUsed: Number.isSafeInteger(raw.callsUsed) && raw.callsUsed >= 0 ? raw.callsUsed : 0,
      totalCallsUsed: Number.isSafeInteger(raw.totalCallsUsed) && raw.totalCallsUsed >= 0
        ? raw.totalCallsUsed
        : (Number.isSafeInteger(raw.callsUsed) && raw.callsUsed >= 0 ? raw.callsUsed : 0),
      maxCalls: Number.isSafeInteger(raw.maxCalls) && raw.maxCalls >= 0 ? raw.maxCalls : 0,
    };
  } catch {
    return null;
  }
};

function buildSlowCompactionNudge(snapshot, sessionMemory, summaryConfigPath) {
  let nudgeDismissed = false;
  try {
    nudgeDismissed = readSummaryConfig(summaryConfigPath)?.slowCompactionNudgeDismissed === true;
  } catch {
    nudgeDismissed = false;
  }
  const syncNudgeEligibleTrigger = ['pressure', 'manual', 'context-overflow', 'proactive', 'idle'].includes(snapshot.trigger);
  return !snapshot.active &&
    snapshot.phase === 'done' &&
    syncNudgeEligibleTrigger &&
    snapshot.reusedSessionMemory !== true &&
    typeof snapshot.elapsedMs === 'number' &&
    snapshot.elapsedMs > 12000 &&
    (sessionMemory?.mode ?? 'off') === 'off' &&
    !nudgeDismissed
      ? {
          elapsedMs: snapshot.elapsedMs,
          elapsedSec:
            snapshot.elapsedMs >= 13000
              ? String(Math.round(snapshot.elapsedMs / 1000))
              : (snapshot.elapsedMs / 1000).toFixed(1),
        }
      : null;
}

function createBiliInspector() {
  const biliDetectCache = new WeakMap();
  const readBiliDetection = session => {
    if (!session || typeof session.eventAt !== 'function') return null;
    const seq = typeof session.seq === 'number' ? session.seq : 0;
    const replaceGeneration = session.surface?.replaceGeneration ?? 0;
    const cached = biliDetectCache.get(session);
    if (cached && cached.seq === seq && cached.replaceGeneration === replaceGeneration) {
      return cached.result;
    }
    const result = detectBiliSession(session);
    biliDetectCache.set(session, { seq, replaceGeneration, result });
    return result;
  };

  const publicBiliInfo = session => {
    const detection = readBiliDetection(session) ?? {};
    return {
      detected: detection.detected === true,
      variant: detection.variant ?? null,
      strategy: detection.detected === true ? (detection.strategy ?? null) : null,
      surfaceNodeCount: Number.isSafeInteger(detection.surfaceNodeCount) && detection.surfaceNodeCount >= 0 ? detection.surfaceNodeCount : 0,
      estimatedSurfaceTokens:
        typeof detection.estimatedSurfaceTokens === 'number' && Number.isFinite(detection.estimatedSurfaceTokens)
          ? Math.max(0, Math.round(detection.estimatedSurfaceTokens))
          : 0,
      foldBlockCount: detection.foldBlockCount ?? 0,
      biliToolCount: detection.biliToolCount ?? 0,
      hasBrokenToolPairing: detection.hasBrokenToolPairing === true,
      canConvert: detection.canConvert === true,
      needsBackup: detection.needsBackup === true,
      hasOpenTurn: detection.hasOpenTurn === true,
      reasons: Array.isArray(detection.reasons) ? [...detection.reasons] : [],
    };
  };

  return { publicBiliInfo, invalidateBiliDetection: session => biliDetectCache.delete(session) };
}

// Local archive mutations invalidate the usage snapshot immediately. This
// fallback also picks up external changes and writes from older engines.
const ARCHIVE_USAGE_TTL_MS = 5 * 60_000;

/** Create read-only projections over mounted stores. Storage I/O errors propagate to the RPC caller. */
export function createStatusInspector({
  registry, getSessions, getPersistence, getSessionQuery, engineConfig, resolvedStartup, summaryConfigPath,
  defaultArchiveStore, backupStore, defaultStateStore, defaultJournalStore, progressTracker,
}) {
  const { runtime, liveEngines, activeCompactions, resolveEngineActivity } = registry;
  const { publicBiliInfo, invalidateBiliDetection } = createBiliInspector();
  let fullStats = null;
  const usageByRoot = new Map();

  function readEffectiveConfig() {
    try {
      return resolveSummarySettings(engineConfig, readSummaryConfig(summaryConfigPath), { file: summaryConfigPath }).config;
    } catch {
      return resolvedStartup.config;
    }
  }

  const effectivePressureBreakerAction = engine => typeof engine?.config?.pressureBreakerAction === 'string'
    ? engine.config.pressureBreakerAction : readEffectiveConfig().pressureBreakerAction;
  const effectiveArchiveWarnBytes = engine =>
    Number.isInteger(engine?.config?.archiveWarnBytes) && engine.config.archiveWarnBytes >= 0
      ? engine.config.archiveWarnBytes : readEffectiveConfig().archiveWarnBytes;

  const publicInheritedWindowConfig = () => {
    const windowProviderMap = sanitizeProviderMapView(engineConfig.windowProviderMap);
    const explicitWindowFallback =
      typeof engineConfig.windowFallback === 'number' &&
      Number.isFinite(engineConfig.windowFallback) &&
      Number.isInteger(engineConfig.windowFallback) &&
      engineConfig.windowFallback >= 1024
        ? engineConfig.windowFallback
        : null;
    return {
      windowProviderMap,
      windowFallback: explicitWindowFallback,
      defaultWindowFallback: DEFAULT_CONFIG.windowFallback,
      windowClampMin: resolvedStartup.config.windowClampMin,
    };
  };

  const readRuntimeDetails = () => {
    // Mirror the strict operation-boundary reader. The editable form uses a
    // tolerant reader so users can repair settings rejected by the engine.
    let saved;
    try {
      saved = readSummaryConfig(summaryConfigPath, { strict: true }) ?? {};
      resolveSummarySettings(engineConfig, saved, { file: summaryConfigPath });
    } catch { saved = null; }
    return inspectMountedEngines(liveEngines, saved);
  };

  const publicInheritedPolicyConfig = () => {
    // Only expose normalized, non-sensitive defaults. Never project the whole engine config.
    const base = resolvedStartup.config;
    const view = { cachePreservePrefix: base.cachePreservePrefix };
    if (engineConfig.sessionMemoryMode !== undefined || engineConfig.sessionMemoryEnabled !== undefined) {
      view.sessionMemoryMode = base.sessionMemoryMode;
    }
    for (const key of [
      'thresholdRatio', 'minimumReductionRatio', 'summaryReasoningEffort', 'summaryCjkTokensPerChar',
      'largeWindowSoftCapTokens', 'idleNonHumanWakeupEnabled',
      'maxVisibleImages', 'maxVisibleAttachmentBytes', 'archiveWarnBytes',
      'summaryConcurrency', 'summaryRetryCount', 'summaryRetryDelayMs', 'summaryTimeoutMs',
      'auditBlockOnLoss', 'sessionMemoryMaxCallsPerSession', 'idleCompactionMinutes',
      'observationMaskingEnabled', 'persistedOutputEnabled', 'microcompactEnabled', 'contextCollapseEnabled', 'snipEnabled',
      'auditCoverageScope', 'auditExhaustionPolicy', 'pressureBreakerAction', 'postCompactReinjectEnabled',
      'allowWindowMapAboveAdapter',
    ]) {
      if (engineConfig[key] !== undefined) view[key] = base[key];
    }
    if (Array.isArray(engineConfig.modelPolicies) && engineConfig.modelPolicies.length > 0) {
      view.modelPolicies = base.modelPolicies.map(p => ({ ...p }));
    }
    return view;
  };

  function selectWindowSessions(reqId) {
    const sessions = getSessions();
    const candidates = [];
    const seenSessionIds = new Set();
    const pushSession = sess => {
      if (!sess || typeof sess !== 'object') return;
      const sid = typeof sess.id === 'string' ? sess.id : '';
      if (sid && seenSessionIds.has(sid)) return;
      if (sid) seenSessionIds.add(sid);
      candidates.push(sess);
    };

    if (reqId && typeof sessions?.get === 'function') {
      pushSession(sessions.get(reqId));
      return candidates;
    }
    if (typeof sessions?.values === 'function') {
      for (const sess of sessions.values()) {
        pushSession(sess);
        if (candidates.length >= 64) break;
      }
    } else if (typeof sessions?.list === 'function') {
      const listed = sessions.list();
      if (Array.isArray(listed)) listed.slice(0, 64).forEach(pushSession);
    }
    if (typeof sessions?.get === 'function') {
      for (const id of activeArchiveSessionIds()) {
        pushSession(sessions.get(id));
        if (candidates.length >= 64) break;
      }
    }
    return candidates;
  }

  function readWindowSnapshot(reqId, defaultEngine) {
    let snapshot = {};
    for (const session of selectWindowSessions(reqId)) {
      const engine = runtime.getEngineForSession(session) ?? defaultEngine;
      const failure = engine?._lastWindowLookupFailure?.get?.(session);
      const spec = engine?._lastSpec?.get?.(session);
      const stored = readSessionState(engine?.sessionState ?? defaultStateStore, session.id)?.window;
      if (!snapshot.session || failure || spec || stored) snapshot = { session, engine, failure, spec, stored };
      if (failure) break;
    }
    if (!snapshot.stored && reqId) {
      snapshot.stored = readSessionState(defaultEngine?.sessionState ?? defaultStateStore, reqId)?.window;
    }
    return snapshot;
  }

  function inspectWindowStatus(requestedSessionId = '') {
    const defaultEngine = runtime.getDefaultEngine();
    const reqId = typeof requestedSessionId === 'string' ? requestedSessionId.trim() : '';
    const snapshot = readWindowSnapshot(reqId, defaultEngine);
    const effectiveCfg = snapshot.engine?.config ?? defaultEngine?.config ?? readEffectiveConfig();
    const windowClampMin =
      Number.isInteger(effectiveCfg?.windowClampMin) && effectiveCfg.windowClampMin >= 1024
        ? effectiveCfg.windowClampMin
        : resolvedStartup.config.windowClampMin;
    const effectiveWindowFallback =
      Number.isInteger(effectiveCfg?.windowFallback) && effectiveCfg.windowFallback >= 1024
        ? effectiveCfg.windowFallback
        : DEFAULT_CONFIG.windowFallback;
    const route = resolveWindowRoute(snapshot);
    return {
      activeEngine: snapshot.engine ?? defaultEngine,
      publicStatus: buildWindowStatus(route, windowClampMin, effectiveWindowFallback, effectiveCfg),
      rawLockedEntry: route.rawLockedEntry,
    };
  }

  // Keep raw records out of the public RPC envelope, including the legacy absent trust bit.
  const collectWindowStatus = requestedSessionId => inspectWindowStatus(requestedSessionId).publicStatus;

  function activeArchiveSessionIds() {
    const ids = new Set(activeCompactions.keys());
    for (const engine of liveEngines) {
      for (const session of engine?._busy ?? []) {
        if (typeof session?.id === 'string' && session.id) ids.add(session.id);
      }
    }
    return ids;
  }

  function buildArchiveOptions(engine) {
    const persistence = getPersistence();
    const sessionQuery = typeof getSessionQuery === 'function' ? getSessionQuery() : null;
    return {
      backupRoot: (engine?.backupStore ?? backupStore)?.root ?? null,
      stateRoot: (engine?.sessionState ?? defaultStateStore)?.root ?? null,
      journal: engine?.journal ?? defaultJournalStore,
      sessions: getSessions(), backend: persistence, sessionPersistence: persistence,
      ...(sessionQuery ? { sessionQuery } : {}),
      activeSessionIds: activeArchiveSessionIds(),
    };
  }

  // Different presets can mount separate archive instances over the same root.
  function storageRevision(archive) {
    if (!archive) return 0;
    let revision = archive._storageRevision ?? 0;
    for (const { archive: other } of liveEngines) {
      if (other !== archive && other?.root === archive.root) revision += other._storageRevision ?? 0;
    }
    return revision;
  }

  function cacheUsage(root, entry) {
    usageByRoot.set(root, entry);
    if (usageByRoot.size > liveEngines.size + 1) {
      const mounted = new Set([root, defaultArchiveStore?.root]);
      for (const engine of liveEngines) mounted.add(engine.archive?.root);
      for (const key of usageByRoot.keys()) if (!mounted.has(key)) usageByRoot.delete(key);
    }
  }

  function archiveUsage(archive) {
    const root = archive?.root;
    if (!root) return null;
    const cached = usageByRoot.get(root);
    if (fullStats?.pending && fullStats.archive?.root === root) return cached?.value ?? null;
    const now = Date.now();
    if (cached && (cached.pending || now < cached.retryAt)) return cached.value;
    const revision = storageRevision(archive);
    if (cached?.revision === revision && now < cached.expiresAt) return cached.value;

    // A full audit replaces this entry, so an older background read cannot
    // overwrite it. Keep the last good warning on transient filesystem errors.
    const entry = { value: cached?.value ?? null, revision, pending: true };
    cacheUsage(root, entry);
    void measureArchiveUsage(root).then(value => {
      entry.pending = false;
      if (storageRevision(archive) !== revision) return;
      entry.value = value;
      entry.expiresAt = Date.now() + ARCHIVE_USAGE_TTL_MS;
    }).catch(() => {
      entry.pending = false;
      entry.retryAt = Date.now() + 15_000;
    });
    return entry.value;
  }

  const collectArchiveStorageSummary = async (engine = null, { force = false } = {}) => {
    const targetEngine = engine ?? runtime.getDefaultEngine();
    const targetArchive = targetEngine?.archive ?? defaultArchiveStore;
    const revision = storageRevision(targetArchive);
    if (!force && fullStats?.archive === targetArchive && fullStats.revision === revision) {
      if (fullStats.pending) return fullStats.pending;
      if (Date.now() < fullStats.expiresAt) {
        const warnBytes = effectiveArchiveWarnBytes(targetEngine);
        const summary = fullStats.value;
        return { ...summary, warnBytes, warnExceeded: warnBytes > 0 && summary.totalBytes >= warnBytes };
      }
    }
    const entry = { archive: targetArchive, revision };
    fullStats = entry;
    entry.pending = (async () => {
      const raw = await targetArchive.getStorageStats(buildArchiveOptions(targetEngine));
      const latestWarnBytes = effectiveArchiveWarnBytes(targetEngine);
      const summary = {
        totalBytes: raw.totalBytes,
        backupBytes: raw.backupBytes,
        sessionCount: raw.sessionCount,
        spanCount: raw.spanCount,
        legacyPlainSpanCount: raw.legacyPlainSpanCount,
        legacyPlainSpanBytes: raw.legacyPlainSpanBytes,
        orphanProbeAvailable: raw.orphanProbeAvailable,
        orphanSessionCount: raw.orphanSessionCount,
        orphanBytes: raw.orphanBytes,
        ambiguousSessionCount: raw.ambiguousSessionCount,
        warnBytes: latestWarnBytes,
        warnExceeded: latestWarnBytes > 0 && raw.totalBytes >= latestWarnBytes,
      };
      if (entry === fullStats && storageRevision(targetArchive) === revision) {
        entry.value = summary;
        entry.expiresAt = Date.now() + 5000;
        if (targetArchive.root) {
          cacheUsage(targetArchive.root, { value: summary, revision, expiresAt: Date.now() + ARCHIVE_USAGE_TTL_MS });
        }
      }
      return summary;
    })();
    try {
      return await entry.pending;
    } finally {
      entry.pending = null;
    }
  };

  const compactionStatus = (sessionId, { locale } = {}) => {
    const id = typeof sessionId === 'string' ? sessionId : '';
    const effectiveLocale = resolveUiLocale({ locale, language: engineConfig?.language });
    const sessions = getSessions();
    const session = id && typeof sessions?.get === 'function' ? sessions.get(id) : null;
    const engine = runtime.getEngineForSession(session);
    const activeBackupStore = engine?.backupStore ?? backupStore;
    const activeStateStore = engine?.sessionState ?? defaultStateStore;
    const bili = publicBiliInfo(session);
    const savedBackup = summarizeBackups(activeBackupStore, id);
    const backup = session && savedBackup && isSqlitePersistence(getPersistence())
      ? { ...savedBackup, restoreUnsupported: true }
      : savedBackup;
    const sessionMemory = publicSessionMemoryInfo(engine, id);
    let resumable = null;
    let sessionState = readSessionState(activeStateStore, id);
    if (id) {
      // Match pre-step's durable and in-memory breaker checks. Project the job
      // from this same read so a concurrent commit cannot mix generations.
      if (engine?._stopped?.get?.(id)) sessionState = { ...sessionState, stopped: true };
      try {
        resumable = publicResumableSummary(sessionState?.resumableCompaction, {
          stopped: sessionState?.stopped === true,
          failureThreshold: engine?.config?.failureThreshold,
        });
      } catch {
        resumable = null;
      }
      resumable = buildPendingStatus(session, sessionState, resumable, { locale: effectiveLocale });
    }
    const biliConflict = runtime.getBiliConflict(id);
    const breakerAction = effectivePressureBreakerAction(engine);
    const breaker = publicBreakerSummary(sessionState, breakerAction);
    const liveWarnBytes = effectiveArchiveWarnBytes(engine);
    const usage = liveWarnBytes > 0
      ? archiveUsage((engine ?? runtime.getDefaultEngine())?.archive ?? defaultArchiveStore)
      : null;
    const archiveWarning =
      usage && usage.totalBytes >= liveWarnBytes
        ? {
            totalBytes: usage.totalBytes,
            warnBytes: liveWarnBytes,
            legacyPlainSpanCount: usage.legacyPlainSpanCount ?? 0,
          }
        : null;
    const snapshot = progressTracker.snapshot(id, { bili, backup, resumable, breaker, biliConflict, archiveWarning });
    const rawErrorMeta = snapshot?.error && typeof progressTracker.errorMetaFor === 'function'
      ? progressTracker.errorMetaFor(id)
      : null;
    if (effectiveLocale === 'en' && snapshot?.error) {
      const synthErr = rawErrorMeta ?? { code: snapshot.error.code };
      const localizedErrMsg = failureExplanation(synthErr, null, null, { locale: effectiveLocale });
      if (localizedErrMsg) {
        snapshot.error = { ...snapshot.error, message: localizedErrMsg };
        if (snapshot.messageKey === 'phase_error') snapshot.message = localizedErrMsg;
      }
    }
    const { engineActive, engineInactiveReason } = resolveEngineActivity(session, engine, biliConflict);
    const slowCompactionNudge = buildSlowCompactionNudge(snapshot, sessionMemory, summaryConfigPath);
    const lastSpec = session ? engine?._lastSpec?.get?.(session) : null;
    const lastTotal = session ? engine?._lastTotal?.get?.(session) : null;
    const measuredTokens =
      typeof lastTotal === 'number' && Number.isFinite(lastTotal)
        ? lastTotal
        : (typeof snapshot.currentTokens === 'number' && Number.isFinite(snapshot.currentTokens)
            ? snapshot.currentTokens
            : (typeof snapshot.beforeTokens === 'number' && Number.isFinite(snapshot.beforeTokens) ? snapshot.beforeTokens : null));
    const messageBudgetTokens =
      typeof lastSpec?.messageBudgetTokens === 'number' && Number.isFinite(lastSpec.messageBudgetTokens)
        ? lastSpec.messageBudgetTokens
        : null;
    const recoveryPending = Boolean(
      (id && engine?._recoveryBlocked?.has?.(id)) ||
      (session && engine?._recoveryBlocked?.has?.(engine._keyOf?.(session) ?? session)) ||
      sessionState?.lastFailureCode === 'RECOVERY_REQUIRED' ||
      snapshot.error?.code === 'RECOVERY_REQUIRED',
    );
    if (recoveryPending && snapshot.resumable?.orphanedPending && !snapshot.resumable.lastErrorCode) {
      snapshot.resumable.lastErrorCode = 'RECOVERY_REQUIRED';
      snapshot.resumable.lastErrorMessage = failureExplanation({ code: 'RECOVERY_REQUIRED' }, null, null, { locale: effectiveLocale });
    }
    const skipOnceArmed = Boolean(engine?.isSkipCompactionOnceArmed?.(session ?? id));
    const hasPressureFailure =
      (Number.isSafeInteger(sessionState?.failures) && sessionState.failures > 0) ||
      snapshot.phase === 'error' ||
      sessionState?.stopped === true;
    const canSkipOnce = Boolean(
      !snapshot.active &&
      !skipOnceArmed &&
      hasPressureFailure &&
      !recoveryPending &&
      !sessionState?.continuationPending &&
      !(sessionState?.stopped === true && breakerAction === 'block') &&
      measuredTokens !== null &&
      messageBudgetTokens !== null &&
      measuredTokens < messageBudgetTokens,
    );
    const canResetWindow = Boolean(sessionState?.window);
    const extraFields = {
      engineActive,
      engineInactiveReason,
      slowCompactionNudge,
      canSkipOnce,
      skipOnceArmed,
      canResetWindow,
    };
    const withSessionMemory = sessionMemory
      ? { ...snapshot, sessionMemory, ...extraFields }
      : { ...snapshot, ...extraFields };
    if (!snapshot.active && snapshot.phase === 'idle') {
      const legacy = activeCompactions.get(id);
      if (legacy) {
        return {
          ...withSessionMemory,
          active: true,
          phase: 'summarizing',
          startedAt: legacy.startedAt,
          elapsedMs: Math.max(0, Date.now() - legacy.startedAt),
          turn: legacy.turn,
        };
      }
    }
    return withSessionMemory;
  };

  return {
    inspectWindowStatus, collectWindowStatus, compactionStatus, publicBiliInfo, invalidateBiliDetection,
    publicInheritedWindowConfig, publicInheritedPolicyConfig, readRuntimeDetails, effectivePressureBreakerAction,
    buildArchiveOptions, collectArchiveStorageSummary,
    invalidateArchiveStats() {
      fullStats = null;
      usageByRoot.clear();
    },
  };
}
