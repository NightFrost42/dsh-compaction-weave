// Compose the DSH mount, optional services and configuration barrier.
// Presets load concurrently. Advertise the gate only after internal/config is live.
// Route admission, session state and Settings mutations belong to the injected modules.

import { dirname, join } from 'node:path';
import { installStockTransactionAdapter } from './transaction.js';
import { CompactionArchive, defaultArchiveRoot } from './history.js';
import { CompactionJournal } from './journal.js';
import { SessionStateStore } from './state.js';
import { collectClampedConfigWarnings, resolveConfig } from './config.js';
import { SessionBackupStore, isSqlitePersistence } from './session-backup.js';
import { isExternalFoldEvent } from './foreign-fold.js';
import { safeGetService } from './engine/shared.js';
import { defaultSummaryConfigPath, readSummaryConfig } from './summary-config.js';
import { installCommandHeartbeat } from './command-heartbeat.js';
import { CompactionProgressTracker } from './progress-tracker.js';
import { setExternalFoldClassifier } from './source-provenance.js';
import {
  collectEngineConfigs, countEngineRows, injectBesideOfficial, pluginRowsOf,
  readEntryName, renameOfficialRows, withPluginRows,
} from './index-config-patch.js';
import {
  defaultReceiptPath, getProcessRpcToken, resolveSummaryRpcAuthPolicy, serveSummaryConfigRpc, writeReceipt,
} from './index-http-rpc.js';
import { createWeaveRuntime } from './index-runtime.js';
import { createStatusInspector } from './index-status.js';
import { createRuntimeRpcHandler } from './index-rpc.js';

export { mergeSummaryConfig } from './summary-config.js';
export {
  countEngineRows, hasNonOfficialCompactionEngine, hasReplaceableEngine, injectBesideOfficial,
  readEntryName, renameOfficialRows,
} from './index-config-patch.js';

// Wire external-fold classifier at module load so provenance/region/memory modules
// classify foreign billion-context checkpoints without circular imports.
setExternalFoldClassifier(isExternalFoldEvent);

export const name = 'compaction-weave';

/** Settings page RPC; the path follows the `/plugins/<name>/` convention. */
export const SUMMARY_RPC_PATH = '/plugins/dsh-compaction-weave/rpc';

export const inject = [];

function provideService(ctx, key, value) {
  try {
    if (typeof ctx.provide === 'function') ctx.provide(key, value);
    else ctx.reflect?.provide?.(key, value);
  } catch (error) {
    const warning = key === 'compactionWeaveGate' ? '; load order is not guaranteed' : '';
    ctx.logger?.warn?.(`[compaction-weave] could not expose ${key}: ${error?.message ?? error}${warning}`);
  }
}

function createConfigListener(ctx, registry, state, { engineConfig, mode, logPath }) {
  return function onInternalConfig(raw, next) {
    const resolved = next();
    const rows = pluginRowsOf(resolved);
    if (rows === null) return resolved;
    const entryName = readEntryName(this, raw, resolved);
    registry.applyConfigOwnership(rows, entryName, this, raw, resolved);
    const matched = countEngineRows(rows);
    if (matched === 0) return resolved;

    const rewritten =
      mode === 'disable-and-inject'
        ? injectBesideOfficial(rows, engineConfig)
        : renameOfficialRows(rows, engineConfig);

    if (rewritten === null) return resolved;
    for (const config of collectEngineConfigs(rewritten.plugins)) registry.registerRecoveryConfig(config);

    state.rewrites += 1;
    ctx.logger?.info?.(
      `[compaction-weave] engine installed in ${entryName} (mode=${mode}, ${matched} official row(s) rewritten)`,
    );
    if (rewritten.strippedDisabled > 0) {
      ctx.logger?.warn?.(
        `[compaction-weave] stripped stale disabled: true on ${rewritten.strippedDisabled} replaced compaction row(s) (may be left over from billion-context or another plugin that modifies compaction-basic) so Weave can mount cleanly`,
      );
    }
    if (rewritten.inheritedAutoFalse > 0) {
      ctx.logger?.warn?.(
        `[compaction-weave] detected inherited auto: false on ${rewritten.inheritedAutoFalse} replaced compaction row(s) (may be left over from billion-context or another plugin that modifies compaction-basic); automatic pressure compaction stays disabled unless auto: false is removed or engine.auto: true is configured`,
      );
    }
    // 落一份回执，仅保留计数摘要，绝不写入 sibling 插件配置正文。
    void writeReceipt(logPath, {
      at: new Date().toISOString(),
      entry: entryName,
      mode,
      matched,
      rewritten: {
        rewritten: rewritten.rewritten ?? 0,
        strippedDisabled: rewritten.strippedDisabled ?? 0,
        inheritedAutoFalse: rewritten.inheritedAutoFalse ?? 0,
      },
    }).catch(() => {});

    return withPluginRows(resolved, rewritten.plugins);
  };
}

function installRecovery(host, { services, registry, backupStore }) {
  const { sessions, sessionPersistence } = host;
  services.sessions = sessions;
  services.persistence = sessionPersistence;
  let adapter;
  if (isSqlitePersistence(sessionPersistence)) {
    host.logger?.info?.(
      '[compaction-weave] stock JSONL transaction adapter skipped on SQLite persistence; using native session commit',
    );
  } else {
    try {
      adapter = installStockTransactionAdapter(sessionPersistence, sessions, host.logger);
      for (const spec of registry.recoveryConfigs.values()) adapter.register(...spec);
      adapter.registerBackupStore(backupStore);
      host.provide('compactionWeaveTransactions', adapter);
      services.stockAdapter = adapter;
    } catch (error) {
      host.logger?.warn?.(`[compaction-weave] stock transaction support unavailable: ${error.message}`);
    }
  }
  return () => {
    if (services.sessions === sessions) services.sessions = null;
    if (services.persistence === sessionPersistence) services.persistence = null;
    if (services.stockAdapter === adapter) services.stockAdapter = undefined;
    adapter?.dispose();
  };
}

function injectBootToken(host, rpcToken, logger) {
  try {
    return host.on?.('webserver/index-inject', (table, peer) => {
      if (peer !== undefined && peer?.principal?.kind !== 'owner') return;
      if (Array.isArray(table) && !table.some(row => row?.kind === 'global' && row?.name === '__WEAVE_RPC_TOKEN__')) {
        table.push({ kind: 'global', name: '__WEAVE_RPC_TOKEN__', value: rpcToken });
      }
    });
  } catch (error) {
    logger?.warn?.(`[compaction-weave] webserver/index-inject unavailable: ${error?.message ?? error}`);
  }
}

function installSettingsRoute(host, ctx, services, dispatch, cleanups) {
  let removeToken, removeRoute;
  const dispose = () => {
    if (!cleanups.delete(dispose)) return;
    try {
      if (typeof removeRoute === 'function') removeRoute();
    } finally {
      if (typeof removeToken === 'function') removeToken();
    }
  };
  cleanups.add(dispose);
  try {
    const rpcToken = getProcessRpcToken();
    removeToken = injectBootToken(host, rpcToken, ctx.logger);
    const getConnection = () => services.authConnection ?? services.connection ??
      safeGetService(host, 'connection') ?? safeGetService(ctx, 'connection');
    return host.effect(() => {
      if (!cleanups.has(dispose)) return;
      removeRoute = host.webServer.register({
        kind: 'exact', path: SUMMARY_RPC_PATH,
        auth: request => resolveSummaryRpcAuthPolicy(request, rpcToken),
        handler: (request, response, peer) => serveSummaryConfigRpc(request, response, dispatch, {
          getConnection, webServer: host.webServer, rpcToken, hostPeer: peer,
        }),
      });
      return dispose;
    }, 'compaction-weave: summary settings route');
  } catch (error) {
    dispose();
    ctx.logger?.warn?.(`[compaction-weave] summary settings route unavailable: ${error?.message ?? error}`);
  }
}

function bindService(services, key, value) {
  services[key] = value;
  return () => {
    if (services[key] === value) services[key] = null;
  };
}

/**
 * Mount the gate on a Cordis context and inherited config. Invalid config throws.
 * Installs session listeners, recovery and HTTP handlers. Returns a disposer.
 * Only successful rewrites schedule receipt writes. Startup makes no model calls.
 */
export function apply(ctx, rawConfig = {}) {
  const mode = rawConfig?.mode === 'disable-and-inject' ? 'disable-and-inject' : 'replace';
  const summaryConfigPath = defaultSummaryConfigPath();
  const savedSummary = readSummaryConfig(summaryConfigPath);
  // Keep only the inherited row here. Each engine reads the latest settings
  // itself; baking overrides into this row would make cleared values stick.
  const engineConfig = { ...(rawConfig?.engine ?? {}) };
  if (savedSummary?.provider && savedSummary?.model) {
    ctx.logger?.info?.(
      `[compaction-weave] summary model from settings: ${savedSummary.provider}/${savedSummary.model}` +
        (savedSummary.maxTokens === null ? '' : ` (maxTokens=${savedSummary.maxTokens})`),
    );
  }
  const logPath = rawConfig?.receiptPath ?? defaultReceiptPath();
  const state = { rewrites: 0 };
  const progressTracker = new CompactionProgressTracker();
  const resolvedStartup = resolveConfig(engineConfig);
  for (const warnItem of collectClampedConfigWarnings(engineConfig, resolvedStartup.config)) {
    ctx.logger?.warn?.(
      `[compaction-weave] clamped config ${warnItem.key}=${warnItem.requested} to ${warnItem.applied} (valid range: ${warnItem.min}..${warnItem.max})`,
    );
  }
  const defaultArchive = resolvedStartup.config.archiveDir ?? defaultArchiveRoot();
  const defaultArchiveStore = new CompactionArchive({
    root: defaultArchive,
    maxSearchCacheSessionBytes: resolvedStartup.config.maxSearchCacheSessionBytes,
  });
  const defaultJournalStore = CompactionJournal.alongside(defaultArchive);
  const backupStore = SessionBackupStore.alongside(defaultArchive);
  const defaultStateStore = new SessionStateStore(join(dirname(defaultJournalStore.root), 'state'));

  const services = {};
  const mount = {
    engineConfig, resolvedStartup, summaryConfigPath, progressTracker, services,
    defaultArchiveStore, defaultJournalStore, backupStore, defaultStateStore,
    getLlm: () => services.llm ?? safeGetService(ctx, 'llm'),
    getSessions: () => services.sessions ?? services.sessionList ?? safeGetService(ctx, 'sessions'),
    getPersistence: () => services.persistence ?? services.stockAdapter?.backend ?? safeGetService(ctx, 'sessionPersistence'),
    getSessionQuery: () => services.sessionQuery ?? safeGetService(ctx, 'sessionQuery'),
  };
  const registry = createWeaveRuntime(ctx, mount);
  mount.registry = registry;
  registry.registerRecoveryConfig(engineConfig);
  const inspector = createStatusInspector(mount);
  const dispatch = createRuntimeRpcHandler(mount, inspector);
  const cleanups = new Set();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const remove of cleanups) {
      if (typeof remove !== 'function') continue;
      try { remove(); } catch (error) { ctx.logger?.warn?.(`[compaction-weave] cleanup failed: ${error.message}`); }
    }
    cleanups.clear();
    registry.dispose();
  };
  // Cordis can construct apply with new, so returning the disposer alone misses fiber teardown.
  ctx.effect?.(() => dispose);
  const injectWhileMounted = (keys, install) => ctx.inject?.(keys, host => {
    if (!disposed) return install(host);
  });

  cleanups.add(installCommandHeartbeat(ctx));
  injectWhileMounted(['llm'], host => bindService(services, 'llm', host.llm));
  injectWhileMounted(['connection'], host => bindService(services, 'connection', host.connection));
  // Newer Cordis proxies require admission to run with authentication injected.
  injectWhileMounted(['connection', 'connection.authentication'], host => bindService(services, 'authConnection', host.connection));
  // Register before the host decodes a failed compaction tail on resume.
  injectWhileMounted(['sessionPersistence', 'sessions'], host => installRecovery(host, mount));
  injectWhileMounted(['sessions'], host => bindService(services, 'sessionList', host.sessions));
  injectWhileMounted(['sessionQuery'], host => bindService(services, 'sessionQuery', host.sessionQuery));
  injectWhileMounted(['webServer'], host => installSettingsRoute(host, ctx, services, dispatch, cleanups));

  provideService(ctx, 'compactionWeaveRuntime', registry.runtime);
  if (typeof ctx.on !== 'function') {
    ctx.logger?.warn?.('[compaction-weave] ctx.on is unavailable; the engine will not be installed');
    return dispose;
  }
  cleanups.add(ctx.on('session/event', registry.applySessionEvent, { global: true }));
  cleanups.add(ctx.on('session/disposed', registry.disposeSession, { global: true }));
  const onConfig = createConfigListener(ctx, registry, state, { engineConfig, mode, logPath });
  cleanups.add(ctx.on('internal/config', onConfig, { global: true }));
  ctx.logger?.info?.(`[compaction-weave] gate ready (mode=${mode})`);
  provideService(ctx, 'compactionWeaveGate', Object.freeze({
    owner: 'dsh-compaction-weave', ready: true, rewrites: () => state.rewrites,
  }));
  return dispose;
}

export default { name, inject, apply };
