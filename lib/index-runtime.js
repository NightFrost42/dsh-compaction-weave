// Own one mount's engine registry, preset ownership, recovery roots and liveness.
// Expose only the bridge to isolated engines. Routing fallbacks never prove a binding.
// Does not install listeners or perform recovery. Disposal empties all registries.

import { dirname, join } from 'node:path';
import { defaultArchiveRoot } from './history.js';
import { CompactionJournal } from './journal.js';
import { SessionStateStore } from './state.js';
import { SessionBackupStore, invalidateBackupSummaryCache } from './session-backup.js';
import { resolveConfig, resolveTargetPolicy } from './config.js';
import { readSummaryConfig, resolveSummarySettings } from './summary-config.js';
import { safeGetService } from './engine/shared.js';
import { buildWindowBudgetStatus } from './failure-diagnostics.js';
import { safePluginVersion } from './version.js';
import { childRowsOf, hasNonOfficialCompactionEngine, hasReplaceableEngine } from './index-config-patch.js';
import { detectBiliCoexistence, findEnabledBiliPluginRows, sanitizeBiliConflict } from './bili-conflict.js';
import { addBoundedSet, setBoundedMap } from './collections.js';
import { safeSessionRequestHeader } from './meter.js';

function isSamePreset(a, b) {
  return Boolean(a && b && (a === b || a === `preset-${b}` || `preset-${a}` === b));
}

const resolveEnginePreset = engine => {
  const tryRead = fn => { try { return fn(); } catch { return undefined; } };
  const context = tryRead(() => engine?.ctx);
  const presetService = tryRead(() => context?.get?.('agentPreset'));
  const registry = tryRead(() => context?.get?.('agentPresets'));
  const candidates = [
    () => presetService,
    () => presetService?.id,
    () => presetService?.getCurrent?.(),
    () => registry?.composedPreset?.(context),
    () => engine?.presetId,
    () => engine?.agentPreset,
    () => engine?.config?.agentPreset,
    () => context?.presetName,
    () => context?.agentPreset,
    () => context?.config?.agentPreset,
    () => context?.scope?.config?.agentPreset,
    () => context?.scope?.parent?.config?.id,
    () => context?.scope?.parent?.config?.agentPreset,
    () => context?.scope?.parent?.parent?.config?.id,
  ];
  for (const candidate of candidates) {
    const value = tryRead(candidate);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  // DSH preset revision scopes own the engine before any Agent binds.
  // Cordis exposes fiber ancestry; registry revisions retain that same identity.
  const generations = tryRead(() => registry?.generations);
  if (generations instanceof Map) {
    const ancestors = new Set();
    let fiber = tryRead(() => context?.fiber);
    while (fiber && !ancestors.has(fiber) && ancestors.size < 64) {
      ancestors.add(fiber);
      fiber = tryRead(() => fiber.parent?.fiber);
    }
    for (const generation of generations.values()) {
      const mount = tryRead(() => generation?.mount);
      if (!ancestors.has(tryRead(() => mount?.fiber))) continue;
      const id = tryRead(() => mount?.presetId);
      if (typeof id === 'string' && id.trim()) return id.trim();
    }
  }
  return null;
};

// Cordis can throw for uninjected properties. Pass bound capabilities across
// isolates without exposing the host context or proxy to an engine.
function tryReadProperty(target, key) {
  try { return target?.[key]; } catch { return undefined; }
}

function selectMethods(target, names) {
  const selected = {};
  for (const name of names) {
    const method = tryReadProperty(target, name);
    if (typeof method === 'function') selected[name] = method.bind(target);
  }
  return selected;
}

function createSafeHookBus(hostCtx) {
  if (!hostCtx || typeof hostCtx !== 'object') return null;
  const bus = selectMethods(hostCtx, ['serial', 'parallel', 'listeners', 'emit']);
  const events = selectMethods(tryReadProperty(hostCtx, 'events'), ['dispatch']);
  if (events.dispatch) bus.events = events;
  if (!Object.keys(bus).length) return null;
  const logger = selectMethods(tryReadProperty(hostCtx, 'logger'), ['warn', 'info', 'error', 'debug']);
  if (Object.keys(logger).length) bus.logger = logger;
  return Object.freeze(bus);
}

function readSessionBudget(service, session) {
  const route = safeSessionRequestHeader(session)?.config;
  const spec = service._lastSpec?.get(session);
  const cfg = service.config ?? {};
  const routeMatchesSpec =
    (!route?.provider || route.provider === spec?.provider) &&
    (!route?.model || route.model === spec?.model);
  const targetProvider = route?.provider ?? (routeMatchesSpec ? spec?.provider : undefined);
  const targetModel = route?.model ?? (routeMatchesSpec ? spec?.model : undefined);
  const policy = (routeMatchesSpec && spec?.policy)
    ? spec.policy
    : resolveTargetPolicy(cfg, targetProvider, targetModel);
  const summaryProvider = policy.summarizationProvider || null;
  const summaryModel = policy.summarizationModel || null;
  const fallbacksCount = Array.isArray(policy.summarizationFallbacks) ? policy.summarizationFallbacks.length : 0;
  const state = session?.id ? (() => { try { return service.sessionState?.read?.(session.id); } catch { return null; } })() : null;
  const skipOnceArmed = Boolean(typeof service.isSkipCompactionOnceArmed === 'function' && service.isSkipCompactionOnceArmed(session));
  const extra = {
    thresholdRatio: typeof policy.thresholdRatio === 'number' ? policy.thresholdRatio : null,
    summaryRoute: summaryProvider && summaryModel ? `${summaryProvider}/${summaryModel}` : 'session',
    summarizationFallbacksCount: fallbacksCount,
    skipOnceArmed,
    stopped: Boolean(state?.stopped || service._stopped?.has?.(session?.id)),
    failures: Number.isSafeInteger(state?.failures) ? state.failures : 0,
    hasResumable: Boolean(state?.resumableCompaction && state.resumableCompaction.status !== 'running'),
    hasPendingContinuation: Boolean(state?.continuationPending),
  };
  if (!routeMatchesSpec) return extra;
  return {
    ...extra,
    ...buildWindowBudgetStatus(spec),
    windowSource: spec?.windowSource ?? state?.window?.source ?? null,
    workingWindow: spec?.workingWindow ?? spec?.lockedWindow ?? spec?.contextWindow ?? state?.window?.safetyWindow ?? null,
    thresholdTokens: spec?.thresholdTokens ?? null,
  };
}

function createPresetRegistry() {
  const presetOwnedEngines = new Set();
  const deletePresetOwnedEngine = (presetId) => {
    const presetKey = typeof presetId === 'string' ? presetId.trim() : '';
    if (!presetKey) return;
    for (const existing of Array.from(presetOwnedEngines)) {
      if (isSamePreset(existing, presetKey)) presetOwnedEngines.delete(existing);
    }
  };

  const recordPresetEngineOwnership = (presetId, rows) => {
    const presetKey = typeof presetId === 'string' ? presetId.trim() : '';
    if (!presetKey) return;
    if (
      !hasReplaceableEngine(rows) &&
      findEnabledBiliPluginRows(rows) === 0 &&
      hasNonOfficialCompactionEngine(rows)
    ) {
      addBoundedSet(presetOwnedEngines, presetKey, 256);
      return;
    }
    deletePresetOwnedEngine(presetKey);
  };

  function applyNestedPresetOwnership(rows, seen = new Set()) {
    let hasPreset = false;
    for (const row of rows) {
      if (!row || typeof row !== 'object' || seen.has(row)) continue;
      seen.add(row);
      const child = childRowsOf(row);
      if (row.name === '@deepseek-ai/dsh-agent-preset') {
        hasPreset = true;
        const id = [row.config?.id, row.config?.agentPreset, row.id].find(v => typeof v === 'string' && v.trim());
        if (row.disabled === true || row.enabled === false) {
          deletePresetOwnedEngine(id);
          continue;
        }
        if (child) recordPresetEngineOwnership(id, child.rows);
      }
      if (child && applyNestedPresetOwnership(child.rows, seen)) hasPreset = true;
    }
    return hasPreset;
  }

  function applyPresetOwnership(rows, entryName, listener, raw, resolved) {
    if (applyNestedPresetOwnership(rows) || entryName !== '@deepseek-ai/dsh-agent-preset') return;
    const presetKey = [
      resolved?.id,
      resolved?.agentPreset,
      resolved?.config?.id,
      raw?.id,
      raw?.agentPreset,
      raw?.config?.id,
      listener?.entry?.options?.id,
      listener?.entry?.id,
      listener?.scope?.config?.agentPreset,
      listener?.scope?.config?.id,
    ].find((v) => typeof v === 'string' && v.trim());
    if (presetKey) recordPresetEngineOwnership(presetKey, rows);
  }
  return { presetOwnedEngines, applyPresetOwnership };
}

/** Bind host lookups and stores to a private registry. Invalid recovery configs throw before registration. */
export function createWeaveRuntime(ctx, { progressTracker, backupStore, getSessions, getLlm, services, summaryConfigPath }) {
  let disposed = false;
  const { presetOwnedEngines, applyPresetOwnership } = createPresetRegistry();
  const liveEngines = new Set();
  let enabledBiliRows = 0;
  const biliRuntimeSignals = new Map();
  const activeCompactions = new Map();
  const recoveryConfigs = new Map();
  // Keep inherited rows tied to the lifetime of their bounded adapter specs.
  const recoveryRows = new WeakMap();
  function readRecoverySettings() {
    try {
      return readSummaryConfig(summaryConfigPath, { strict: true, logger: ctx.logger });
    } catch {
      return null;
    }
  }

  function applyRecoverySettings(spec, saved) {
    const { raw, inheritedThreshold } = recoveryRows.get(spec);
    spec[2] = inheritedThreshold;
    if (saved) {
      try {
        spec[2] = resolveSummarySettings(raw, saved, { file: summaryConfigPath, logger: ctx.logger }).config.failureThreshold;
      } catch {
        // A saved policy incompatible with this row must not block crash recovery.
      }
    }
    services.stockAdapter?.register(...spec);
  }

  const registerRecoveryConfig = raw => {
    if (disposed) return;
    const config = resolveConfig(raw).config;
    const archiveRoot = config.archiveDir ?? defaultArchiveRoot();
    const journal = CompactionJournal.alongside(archiveRoot);
    const stateStore = new SessionStateStore(join(dirname(journal.root), 'state'));
    const store = SessionBackupStore.alongside(archiveRoot);
    const spec = [journal, stateStore, config.failureThreshold, store];
    recoveryRows.set(spec, { raw: { ...raw }, inheritedThreshold: config.failureThreshold });
    setBoundedMap(recoveryConfigs, journal.root, spec, 64);
    applyRecoverySettings(spec, readRecoverySettings());
  };

  function applyConfigOwnership(rows, entryName, listener, raw, resolved) {
    if (disposed) return;
    const biliCount = findEnabledBiliPluginRows(rows);
    if (biliCount > 0) {
      enabledBiliRows = Math.max(enabledBiliRows, biliCount);
      ctx.logger?.warn?.(
        `[compaction-weave] detected ${biliCount} enabled billion-context plugin row(s) in config; disable/uninstall billion-context and restart DSH to avoid compaction and proxy conflicts`,
      );
    }
    applyPresetOwnership(rows, entryName, listener, raw, resolved);
  }

  const resolveSessionPreset = (session) => {
    if (!session) return { projectedPreset: null, preset: null };
    let projectedPreset = null;
    try {
      const registry = safeGetService(ctx, 'agentPresets');
      const raw = typeof registry?.presetForSession === 'function' ? registry.presetForSession(session) : null;
      if (typeof raw === 'string' && raw.trim()) projectedPreset = raw.trim();
    } catch {
      // Ignore unavailable or throwing preset projection and fall back to session metadata.
    }
    const headerPreset =
      typeof session?.header?.agentPreset === 'string' && session.header.agentPreset.trim()
        ? session.header.agentPreset.trim()
        : null;
    const sessionPreset =
      typeof session?.agentPreset === 'string' && session.agentPreset.trim()
        ? session.agentPreset.trim()
        : null;
    return {
      projectedPreset,
      preset: projectedPreset ?? headerPreset ?? sessionPreset,
    };
  };

  const recordBiliSignal = (sessionId, entry) => {
    if (disposed || !entry || typeof entry !== 'object') return;
    if (entry.kind !== 'foreign_bili_format' && entry.kind !== 'bili_proxy_preflight') return;
    const at = typeof entry.at === 'string' && entry.at ? entry.at : new Date().toISOString();
    const code = typeof entry.code === 'string' && entry.code ? entry.code : null;
    const item = { kind: entry.kind, code, at };
    const appendForKey = key => {
      const list = biliRuntimeSignals.get(key) ?? [];
      biliRuntimeSignals.set(key, [...list.slice(-5), item]);
    };
    if (typeof sessionId === 'string' && sessionId.trim()) {
      appendForKey(sessionId.trim());
    }
    appendForKey('__global__');
    if (biliRuntimeSignals.size > 64) {
      for (const key of biliRuntimeSignals.keys()) {
        if (key !== '__global__' && key !== sessionId) {
          biliRuntimeSignals.delete(key);
          break;
        }
      }
    }
  };

  const computeBiliConflict = (sessionId = '') => {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    const runtimeSignals = [
      ...(sid ? (biliRuntimeSignals.get(sid) ?? []) : []),
      ...(biliRuntimeSignals.get('__global__') ?? []),
    ];
    return sanitizeBiliConflict(
      detectBiliCoexistence({
        ctx,
        enabledConfigRows: enabledBiliRows,
        runtimeSignals,
        llmService: getLlm(),
      }),
    );
  };

  const getDefaultEngine = () => liveEngines.values().next().value ?? null;
  function getEngineForSession(session) {
    if (!session) return getDefaultEngine();
    const { projectedPreset, preset } = resolveSessionPreset(session);
    for (const engine of liveEngines) {
      const hasSession = engine._agentBySession?.has(session) || engine._busy?.has(session) ||
        engine._lastPriced?.has(session) || engine._lastSpec?.has(session);
      if (!hasSession) continue;
      const bound = projectedPreset && resolveEnginePreset(engine);
      if (!bound || isSamePreset(bound, projectedPreset)) return engine;
    }
    if (!preset) return getDefaultEngine();
    let hasPresetBoundEngine = false;
    for (const engine of liveEngines) {
      const bound = resolveEnginePreset(engine);
      if (bound !== null) hasPresetBoundEngine = true;
      if (isSamePreset(bound, preset)) return engine;
    }
    return hasPresetBoundEngine || projectedPreset !== null ? null : getDefaultEngine();
  }

  function resolveEngineActivity(session, engine, biliConflict) {
    const { preset } = resolveSessionPreset(session);
    const engineActive = Boolean(engine ?? (preset ? null : getDefaultEngine()));
    const isOwned = !engineActive && preset && !biliConflict?.detected &&
      [...presetOwnedEngines].some(owned => isSamePreset(owned, preset));
    return { engineActive, engineInactiveReason: engineActive ? null : isOwned ? 'preset-owns-engine' : 'not-mounted' };
  }

  const runtime = {
    progressTracker,
    backupStore,
    hookBus: createSafeHookBus(ctx),
    reportBiliConflict: recordBiliSignal,
    getBiliConflict: computeBiliConflict,
    getDefaultEngine,
    getEngineForSession,
    registerEngine(engine) {
      if (!disposed && engine) liveEngines.add(engine);
    },
    unregisterEngine(engine) {
      liveEngines.delete(engine);
    },
    // Do not use getEngineForSession here. Its default/preset fallbacks are
    // useful for routing but cannot prove which service owns a running agent.
    inspectSession(id, invokingAgent, invokingEngine) {
      const unknown = reason => ({
        scope: 'session', binding: 'unknown', reason, engineVersion: null, auto: null,
      });
      try {
        const session = getSessions()?.get?.(id);
        if (!session || session.id !== id) return unknown('session-unavailable');
        const agent = safeGetService(ctx, 'agents')?.get?.(id);
        if (!agent || agent.session !== session || (invokingAgent && agent !== invokingAgent)) {
          return unknown('agent-unavailable');
        }
        const service = safeGetService(ctx, 'agentPresets')?.serviceFor?.(agent, 'compaction');
        if (!service || !liveEngines.has(service) || (invokingEngine && invokingEngine !== service)) {
          return unknown('binding-unverified');
        }
        if (service._serviceProvided !== true || service._disposed || service.ctx?.get?.('compaction') !== service) {
          return unknown('engine-inactive');
        }
        return {
          scope: 'session', binding: 'weave', reason: null,
          engineVersion: safePluginVersion(service.pluginVersion),
          auto: typeof service.config?.auto === 'boolean' ? service.config.auto : null,
          ...readSessionBudget(service, session),
        };
      } catch {
        return unknown('binding-unverified');
      }
    },
    refreshAllConfigs() {
      for (const engine of liveEngines) {
        try {
          engine.refreshLiveConfig?.();
        } catch {
          // Keep mount alive if a settings file is invalid; strict check runs at operation boundary.
        }
      }
      if (recoveryConfigs.size) {
        const saved = readRecoverySettings();
        for (const spec of recoveryConfigs.values()) applyRecoverySettings(spec, saved);
      }
    },
  };

  function applySessionEvent(session, event) {
    if (disposed) return;
    const type = event?.type;
    if (!session?.id) return;
    if (type === 'compaction/end') {
      activeCompactions.delete(session.id);
      return;
    }
    if (progressTracker.hasActiveRun(session.id)) return;
    if (type === 'compaction/start') {
      const activity = { startedAt: Date.now(), turn: event.data?.turn ?? null };
      setBoundedMap(activeCompactions, session.id, activity, 128);
    }
  }

  function disposeSession(payload) {
    const rawId =
      typeof payload === 'string'
        ? payload
        : (payload?.sessionId ?? payload?.session?.id ?? payload?.id ?? null);
    const sid = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null;
    if (!sid) return;
    activeCompactions.delete(sid);
    biliRuntimeSignals.delete(sid);
    if (!progressTracker.hasActiveRun(sid)) progressTracker.clear(sid);
    invalidateBackupSummaryCache(backupStore, sid);
  }

  function dispose() {
    disposed = true;
    enabledBiliRows = 0;
    liveEngines.clear();
    presetOwnedEngines.clear();
    activeCompactions.clear();
    biliRuntimeSignals.clear();
    recoveryConfigs.clear();
  }

  return {
    runtime, liveEngines, presetOwnedEngines, activeCompactions, biliRuntimeSignals, recoveryConfigs,
    registerRecoveryConfig, resolveEngineActivity, applyConfigOwnership, applySessionEvent, disposeSession, dispose,
  };
}
