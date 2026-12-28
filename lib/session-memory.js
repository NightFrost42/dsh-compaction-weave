// Admit, plan and execute budgeted session memory refreshes.
// Zero circular dependencies: never imports engine.js, never mutates session
// surface or compaction lifecycle/breaker state.

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { SessionMemoryStore, validateMemoryPayload, SHA256_RE, digest, isPlainObject, makeError } from './session-memory-store.js';
export { SessionMemoryStore, validateMemoryPayload };
import { buildCacheHealthRouteKey } from './cache-health.js';
import { countSurfaceCheckpoints, planPrefixOrDeepClearRange, resolveFirstAttemptDynamicEstimate } from './cache-policy.js';
import {
  AUDIT_KERNEL_VERSION,
  CHECKPOINT_TEMPLATE_VERSION,
  LIFECYCLE_RULES_VERSION,
  compileAndValidateCheckpoint,
  estimateRequiredCheckpointFloor,
  precheckRequiredCheckpointFloor,
} from './checkpoint-compile.js';
import {
  DEFAULT_CONFIG, EXPLICIT_CONFIG_KEYS, computeAutomaticTargetTokens, resolveEffectiveCacheMaxCheckpoints,
  resolvePreserveRecentQuota, resolveSessionMemoryMode,
} from './config.js';
import { collectReferenceMessages } from './constraint-scope.js';
import { isRateLimitError } from './concurrency.js';
import { readPendingContinuation } from './continuation-pending.js';
import {
  isOfficialDeepSeekPriorReasoningStrippedRoute,
  resolveEffectiveCapacityMeasurement,
  reservedCompletionTokens,
} from './engine/routing-budget.js';
import { noteDiagnosticWindowLookupFailure, sanitizeWindowLookupFailure } from './failure-diagnostics.js';
import { isUserInput } from './idle-compaction.js';
import { memoryPolicyInstruction } from './memory-policy.js';
import {
  approxTokens,
  estimateContentTokens,
  estimateHostHeuristicMessage,
  safeSessionRequestHeader,
} from './meter.js';
import { estimateStage1Sweep, getProtectedParallelStartIndex, resolveProtectedParallelBoundary } from './microcompact.js';
import { buildSessionMemoryCheckpoint, buildSpanCheckpointWithMetadata } from './engine/checkpoint-build.js';
import { reconstructDisputedLines } from './reconstruct.js';
import {
  buildSummarizationInput,
  selectCompactableRange,
  selectSessionMemory,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from './region.js';
import { isExternalFoldEvent, withReferencePolicy } from './source-provenance.js';
import { traceStagePoint } from './stage-trace.js';
import { readResumableCompaction } from './state.js';
import {
  DEFAULT_MAX_CHUNK_TOOL_SOURCE_REFS,
  canonicalMessageBytes,
  fitsCapacity,
  measureSummaryRange,
  planSummaryRange,
  resolveSummaryCapacity,
  resolveWaveMaxChunkUserMessages,
} from './summary-budget.js';
import { latestDurableTarget, resolveSummaryTargets, summarizeWithChain } from './summary.js';
import { lookupProviderWindow, projectLockedWindow, resolveEffectiveCompactSpec, resolveLockedRouteWindow } from './window.js';
import { stripMaterializedUserSection } from './validate.js';

export const DEFAULT_SESSION_MEMORY_MIN_TOKENS = 24576;
export const DEFAULT_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS = 16384;
export const DEFAULT_SESSION_MEMORY_UPDATE_INTERVAL_TURNS = 4;
export const DEFAULT_SESSION_MEMORY_COOLDOWN_MS = 60000;
export const DEFAULT_SESSION_MEMORY_MAX_BYTES = 12288;
export const DEFAULT_SESSION_MEMORY_MAX_CALLS_PER_SESSION = 8;

const DEFAULT_BG_MAX_TOKENS = 8192;
const MAX_LAST_RUN_AT_ENTRIES = 512;
export const JIT_HIGH_WATER_RATIO = 0.90;
export const DEFAULT_GLOBAL_BG_MAX_CALLS_PER_WINDOW = 24;
export const DEFAULT_GLOBAL_BG_MAX_INPUT_TOKENS_PER_WINDOW = 1_500_000;
export const DEFAULT_GLOBAL_BG_BUDGET_WINDOW_MS = 60 * 60 * 1000;
export const DEFAULT_SESSION_MEMORY_RATE_LIMIT_COOLDOWN_MS = 120_000;

export function isJitTriggerAllowed(triggerSource) {
  return triggerSource === 'agent-idle' || triggerSource === 'turn-end' || triggerSource === 'step-end';
}

export function hasOtherActiveForegroundSession(activeForegroundSessions, sessionId) {
  if (!activeForegroundSessions || typeof activeForegroundSessions[Symbol.iterator] !== 'function') {
    return false;
  }
  for (const sid of activeForegroundSessions) {
    if (sid !== sessionId) return true;
  }
  return false;
}

export function evaluateSessionMemoryForegroundGate({
  engine,
  session,
  sessionId,
  agent,
  mode,
  triggerSource,
  foregroundAwaitingThis = false,
}) {
  const isBusy = Boolean(engine?._busy?.has?.(session));
  const hasActiveRun = Boolean(engine?.progressTracker?.hasActiveRun?.(sessionId));
  const hasPendingInbox =
    (agent?.inbox?.nextStep?.length ?? 0) > 0 ||
    (agent?.inbox?.nextTurn?.length ?? 0) > 0;
  const hasOtherForegroundSession =
    mode === 'jit' && hasOtherActiveForegroundSession(engine?._activeForegroundSessions, sessionId);
  const allowSelfRunning = mode === 'jit' && triggerSource === 'step-end';
  const selfRunningBlocked = !allowSelfRunning && agent?.status === 'running';
  const foregroundActive =
    !foregroundAwaitingThis &&
    (isBusy || hasActiveRun || hasOtherForegroundSession || selfRunningBlocked);
  return {
    hasPendingInbox,
    hasOtherForegroundSession,
    allowSelfRunning,
    foregroundActive,
  };
}

function mergePolicy(baseConfig, overridePolicy) {
  const merged = { ...DEFAULT_CONFIG };
  if (isPlainObject(baseConfig)) {
    for (const [k, v] of Object.entries(baseConfig)) {
      if (v !== undefined) merged[k] = v;
    }
  }
  if (isPlainObject(overridePolicy)) {
    for (const [k, v] of Object.entries(overridePolicy)) {
      if (v !== undefined) merged[k] = v;
    }
    if (overridePolicy.retainTokens !== undefined && overridePolicy.retainRatio === undefined) {
      merged.retainRatio = DEFAULT_CONFIG.retainRatio;
    } else if (overridePolicy.retainRatio !== undefined && overridePolicy.retainTokens === undefined) {
      merged.retainTokens = null;
    }
  }
  const overrideHasMode = isPlainObject(overridePolicy) && overridePolicy.sessionMemoryMode !== undefined;
  const overrideHasEnabled = isPlainObject(overridePolicy) && overridePolicy.sessionMemoryEnabled !== undefined;
  const modeSource =
    overrideHasMode
      ? { sessionMemoryMode: overridePolicy.sessionMemoryMode }
      : overrideHasEnabled
        ? { sessionMemoryEnabled: overridePolicy.sessionMemoryEnabled }
        : merged;
  const mode = resolveSessionMemoryMode(modeSource);
  merged.sessionMemoryMode = mode;
  merged.sessionMemoryEnabled = mode !== 'off';
  // Object.entries omits the non-enumerable marker for explicit default-valued overrides.
  const explicitKeys = overridePolicy?.[EXPLICIT_CONFIG_KEYS] ?? baseConfig?.[EXPLICIT_CONFIG_KEYS];
  if (explicitKeys) Object.defineProperty(merged, EXPLICIT_CONFIG_KEYS, { value: explicitKeys });
  return merged;
}

function resolveMaxCalls(policy, mode = resolveSessionMemoryMode(policy)) {
  const configured =
    Number.isSafeInteger(policy?.sessionMemoryMaxCallsPerSession) && policy.sessionMemoryMaxCallsPerSession >= 0
      ? policy.sessionMemoryMaxCallsPerSession
      : DEFAULT_SESSION_MEMORY_MAX_CALLS_PER_SESSION;
  return mode === 'jit' ? Math.min(1, configured) : configured;
}

function resolveMaxBytes(policy) {
  return Number.isSafeInteger(policy?.sessionMemoryMaxBytes) && policy.sessionMemoryMaxBytes > 0
    ? policy.sessionMemoryMaxBytes
    : DEFAULT_SESSION_MEMORY_MAX_BYTES;
}

function resolveRetainTokens(engine, session, agent, measurement, policy, resolvedSpec = null) {
  if (typeof policy.retainTokens === 'number' && Number.isFinite(policy.retainTokens) && policy.retainTokens >= 0) {
    return policy.retainTokens;
  }
  const target = agent?.session === session ? agent : { ...agent, session };
  const { provider, model } = engine?._resolveTargetRoute?.(target) ??
    latestDurableTarget(target) ?? target.options ?? {};
  const cached = engine?._lastSpec?.get(session);
  const matchesRoute = spec => spec && spec.provider === provider && spec.model === model;
  const current = [resolvedSpec, cached].find(matchesRoute);
  let previous;
  try {
    previous = resolveLockedRouteWindow(engine?.sessionState?.read?.(session.id)?.window, provider, model);
  } catch { /* A missing lock must not prevent a synchronous projection. */ }
  const adapterWindow = current && Object.hasOwn(current, 'adapterWindow')
    ? current.adapterWindow
    : measurement?.adapterWindow ?? previous?.adapterCeiling;
  const { entry, matched } = projectLockedWindow({
    previous, provider, model, adapterWindow, providerMap: policy.windowProviderMap,
    fallback: policy.windowFallback, clampMin: policy.windowClampMin,
    allowWindowMapAboveAdapter: policy.allowWindowMapAboveAdapter === true,
  });
  const window = entry.safetyWindow;
  const rawReserved = reservedCompletionTokens(engine, target, current?.rawReservedCompletionTokens, provider, model);
  const retentionKeys = ['retainTokens', 'retainRatio', 'thresholdRatio', 'headroomTokens', 'largeWindowSoftCapTokens'];
  for (const spec of [resolvedSpec, cached]) {
    if (!matchesRoute(spec) || spec.safetyWindow !== window || spec.windowSource !== entry.source) continue;
    if (lookupProviderWindow(spec.policy?.windowProviderMap, provider, model)?.value !== matched?.value) continue;
    if (spec.policy && retentionKeys.some(key => spec.policy[key] !== policy[key])) continue;
    if (spec.rawReservedCompletionTokens != null && spec.rawReservedCompletionTokens !== rawReserved) continue;
    if (Number.isFinite(spec.retainTokens) && spec.retainTokens >= 0) return spec.retainTokens;
  }
  try {
    return resolveEffectiveCompactSpec({
      policy, safetyWindow: window, adapterWindow, rawReserved, matchedMap: matched, windowSource: entry.source,
    }).retainTokens;
  } catch {
    return Math.max(0, Math.floor((measurement?.totalTokens ?? 0) * (policy.retainRatio ?? DEFAULT_CONFIG.retainRatio)));
  }
}

/**
 * Compute a deterministic SHA-256 digest over `(seq, event.type, derivedMessage)` for `seqs`.
 * @param {object} session
 * @param {readonly number[]} seqs
 * @returns {string|null}
 */
export function computeSessionMemorySourceHash(session, seqs) {
  if (!session || !Array.isArray(seqs)) return null;
  const payload = seqs.map((seq) => {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    const message =
      event && typeof session.deriveEventMessage === 'function'
        ? (session.deriveEventMessage(event) ?? null)
        : null;
    return [seq, event?.type ?? null, message];
  });
  return digest(JSON.stringify(payload));
}

/**
 * Verify that `coveredSeqs` remain contiguously present in `session.surface.nodes`,
 * preserve tool-call/result pairing boundaries, and still hash identically to
 * `expectedSourceHash` even if unrelated tail nodes changed.
 * @param {object} session
 * @param {readonly number[]} coveredSeqs
 * @param {string} expectedSourceHash
 * @returns {boolean}
 */
export function isCoveredSpanIntact(session, coveredSeqs, expectedSourceHash) {
  if (
    !session ||
    !Array.isArray(coveredSeqs) ||
    coveredSeqs.length === 0 ||
    typeof expectedSourceHash !== 'string' ||
    !SHA256_RE.test(expectedSourceHash)
  ) {
    return false;
  }
  const nodes = session.surface?.nodes ?? [];
  const startIdx = nodes.indexOf(coveredSeqs[0]);
  if (startIdx < 0) return false;
  for (let i = 0; i < coveredSeqs.length; i += 1) {
    if (nodes[startIdx + i] !== coveredSeqs[i]) return false;
  }
  let balanced = false;
  try {
    balanced =
      toolPairingBalancedBefore(session, coveredSeqs[0]) &&
      toolPairingBalancedAfter(session, coveredSeqs.at(-1));
  } catch {
    return false;
  }
  if (!balanced) return false;
  return computeSessionMemorySourceHash(session, coveredSeqs) === expectedSourceHash;
}

/**
 * Compute a deterministic SHA-256 fingerprint over the summary/memory-relevant policy fields.
 * @param {Record<string, unknown>|undefined} policy
 * @returns {string}
 */
export function computeSessionMemoryPolicyFingerprint(policy, versions = undefined) {
  const p = isPlainObject(policy) ? policy : {};
  const extraKinds = Array.isArray(p.extraReferenceSourceKinds)
    ? [...new Set(p.extraReferenceSourceKinds.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].sort()
    : [];
  const extraPrefixes = Array.isArray(p.extraReferencePrefixes)
    ? [...new Set(p.extraReferencePrefixes.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].sort()
    : [];
  const auditCoverageScope = p.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope;
  const preserveQuota = resolvePreserveRecentQuota({ policy: p, spec: versions?.spec });
  const canonical = {
    checkpointTemplateVersion: Number.isInteger(versions?.checkpointTemplateVersion)
      ? versions.checkpointTemplateVersion
      : CHECKPOINT_TEMPLATE_VERSION,
    auditKernelVersion: Number.isInteger(versions?.auditKernelVersion)
      ? versions.auditKernelVersion
      : AUDIT_KERNEL_VERSION,
    lifecycleRulesVersion: Number.isInteger(versions?.lifecycleRulesVersion)
      ? versions.lifecycleRulesVersion
      : LIFECYCLE_RULES_VERSION,
    language: p.language ?? DEFAULT_CONFIG.language,
    ...(typeof p.stripsPriorTurnReasoning === 'boolean' ? { stripsPriorTurnReasoning: p.stripsPriorTurnReasoning } : {}),
    retainRatio: p.retainRatio ?? DEFAULT_CONFIG.retainRatio,
    retainTokens: p.retainTokens ?? DEFAULT_CONFIG.retainTokens,
    preserveRecentMessages: preserveQuota.maxMessages,
    preserveRecentUserTokens: preserveQuota.maxTokens,
    preserveMaxSingleQuoteTokens: Number.isFinite(preserveQuota.maxSingleQuoteTokens) ? preserveQuota.maxSingleQuoteTokens : null,
    preserveMaxBytes: Number.isFinite(preserveQuota.maxBytes) ? preserveQuota.maxBytes : null,
    preserveMaxSingleQuoteBytes: Number.isFinite(preserveQuota.maxSingleQuoteBytes) ? preserveQuota.maxSingleQuoteBytes : null,
    auditEnabled: p.auditEnabled ?? DEFAULT_CONFIG.auditEnabled,
    auditCoverageThreshold: p.auditCoverageThreshold ?? DEFAULT_CONFIG.auditCoverageThreshold,
    auditBlockOnLoss: p.auditBlockOnLoss ?? DEFAULT_CONFIG.auditBlockOnLoss,
    auditProvenanceBlock: p.auditProvenanceBlock ?? DEFAULT_CONFIG.auditProvenanceBlock,
    ...(auditCoverageScope !== DEFAULT_CONFIG.auditCoverageScope ? { auditCoverageScope } : {}),
    archiveEnabled: p.archiveEnabled ?? DEFAULT_CONFIG.archiveEnabled,
    summarizationProvider: p.summarizationProvider ?? DEFAULT_CONFIG.summarizationProvider,
    summarizationModel: p.summarizationModel ?? DEFAULT_CONFIG.summarizationModel,
    ...(Array.isArray(p.summarizationFallbacks) && p.summarizationFallbacks.length > 0
      ? { summarizationFallbacks: p.summarizationFallbacks }
      : {}),
    maxTokens: p.maxTokens ?? DEFAULT_CONFIG.maxTokens,
    extraReferenceSourceKinds: extraKinds,
    extraReferencePrefixes: extraPrefixes,
  };
  return digest(JSON.stringify(canonical));
}

/**
 * Count authentic user conversation turns across `seqs` using `isUserInput`
 * (ignoring assistant/tool/system messages, checkpoints, external folds,
 * system-reminders, bare reference prefixes, built-in bridges like `wechat`/`qq`,
 * and any active `extraReferenceSourceKinds`/`extraReferencePrefixes`).
 *
 * @param {object} session
 * @param {readonly number[]} seqs
 * @param {{ extraReferenceSourceKinds?: readonly string[], extraReferencePrefixes?: readonly string[] }} [options]
 * @returns {number}
 */
export function countConversationTurns(session, seqs, options = undefined) {
  if (!session || typeof session.eventAt !== 'function' || !Array.isArray(seqs) || seqs.length === 0) {
    return 0;
  }
  const run = () => {
    let turns = 0;
    for (const seq of seqs) {
      if (!Number.isSafeInteger(seq) || seq < 0) continue;
      const event = session.eventAt(seq);
      if (!event || event.type !== 'user/message') continue;
      if (isExternalFoldEvent(event, session)) continue;
      const derived =
        typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data;
      const source = event.data?.source ?? derived?.source;
      const message =
        derived && typeof derived === 'object'
          ? (source ? { ...derived, source } : derived)
          : event.data;
      if (isUserInput(message)) {
        turns += 1;
      }
    }
    return turns;
  };
  if (
    options &&
    (options.extraReferenceSourceKinds !== undefined || options.extraReferencePrefixes !== undefined)
  ) {
    return withReferencePolicy(options, run);
  }
  return run();
}

/**
 * Validate whether stored session memory applies to `candidateSeqs` (either an exact match
 * or a contiguous tool-pairing-balanced prefix) under the current `policy`.
 * Returns `null` on missing, mismatched, unbalanced, or corrupt records.
 *
 * @param {SessionMemoryStore} store
 * @param {object} session
 * @param {readonly number[]} candidateSeqs
 * @param {Record<string, unknown>|undefined} policy
 * @returns {null | { kind: 'exact', record: object, memory: object, coveredSeqs: number[], deltaSeqs: number[], coveredThroughSeq: number } | { kind: 'prefix', record: object, memory: object, coveredSeqs: number[], deltaSeqs: number[], coveredThroughSeq: number }}
 */
export function readValidSessionMemory(store, session, candidateSeqs, policy, options = undefined) {
  if (!store || typeof store.read !== 'function' || !session?.id) return null;
  if (!Array.isArray(candidateSeqs) || candidateSeqs.length === 0) return null;

  const verify = () => {
    let record;
    try {
      record = store.read(session.id);
    } catch {
      return null;
    }
    const memory = record?.memory;
    if (!memory || !validateMemoryPayload(memory)) return null;
    if (memory.policyFingerprint !== computeSessionMemoryPolicyFingerprint(policy, options?.spec ? { spec: options.spec } : undefined)) return null;

    const covered = memory.coveredSeqs;
    const coveredThroughSeq = memory.coveredThroughSeq;
    if (!Number.isSafeInteger(coveredThroughSeq) || coveredThroughSeq !== covered.at(-1)) return null;
    if (covered.length > candidateSeqs.length) return null;
    for (let i = 0; i < covered.length; i += 1) {
      if (candidateSeqs[i] !== covered[i]) return null;
    }

    let balanced = false;
    try {
      balanced =
        toolPairingBalancedBefore(session, covered[0]) &&
        toolPairingBalancedAfter(session, coveredThroughSeq);
    } catch {
      return null;
    }
    if (!balanced) return null;

    const actualHash = computeSessionMemorySourceHash(session, covered);
    if (!actualHash || actualHash !== memory.sourceHash) return null;

    if (covered.length === candidateSeqs.length) {
      return {
        kind: 'exact',
        record,
        memory,
        coveredSeqs: [...covered],
        deltaSeqs: [],
        coveredThroughSeq,
      };
    }

    return {
      kind: 'prefix',
      record,
      memory,
      coveredSeqs: [...covered],
      deltaSeqs: candidateSeqs.slice(covered.length),
      coveredThroughSeq,
    };
  };

  if (
    policy &&
    (policy.extraReferenceSourceKinds !== undefined || policy.extraReferencePrefixes !== undefined)
  ) {
    return withReferencePolicy(policy, verify);
  }
  return verify();
}

function hasExplicitWarmupPolicy(policy) {
  const keys = policy?.[EXPLICIT_CONFIG_KEYS];
  if (keys) return keys.has('sessionMemoryMode') || keys.has('sessionMemoryEnabled');
  if (!policy || policy === DEFAULT_CONFIG) return false;
  return policy.sessionMemoryMode !== undefined || policy.sessionMemoryEnabled === true;
}

function rejectSchedule(reason, extra = undefined) {
  traceStagePoint('sessionMemorySchedule', { reason, ...(extra ?? {}) });
  return { scheduled: false, reason };
}

/**
 * Coordinates opt-in background session memory refreshes with strict single-flight,
 * cooldown, turn/token thresholds, payload size bounds, and hard per-session billing caps.
 * Never modifies session surface or compaction breaker state.
 */
export class SessionMemoryManager {
  /**
   * @param {object} engine
   * @param {{ globalMaxCallsPerWindow?: number, globalMaxInputTokensPerWindow?: number, globalBudgetWindowMs?: number, rateLimitCooldownMs?: number }} [options]
   */
  constructor(engine, options = {}) {
    this.engine = engine;
    /** @type {Map<string, { controller: AbortController, promise: Promise<any>, cleared?: boolean }>} */
    this.inFlight = new Map();
    /** @type {Map<string, AbortController>} */
    this._scheduling = new Map();
    /** @type {Map<string, { at: number, reason?: string, tokens?: number }>} */
    this.lastRunAt = new Map();
    /** @type {Map<string, { count: number, lastMaxBytes: number, lastCoveredSeq: number }>} */
    this._oversizedRuns = new Map();
    this._globalCalls = [];
    this._globalMaxCallsPerWindow =
      Number.isSafeInteger(options?.globalMaxCallsPerWindow) && options.globalMaxCallsPerWindow >= 0
        ? options.globalMaxCallsPerWindow
        : DEFAULT_GLOBAL_BG_MAX_CALLS_PER_WINDOW;
    this._globalMaxInputTokensPerWindow =
      Number.isFinite(options?.globalMaxInputTokensPerWindow) && options.globalMaxInputTokensPerWindow >= 0
        ? options.globalMaxInputTokensPerWindow
        : DEFAULT_GLOBAL_BG_MAX_INPUT_TOKENS_PER_WINDOW;
    this._globalBudgetWindowMs =
      Number.isFinite(options?.globalBudgetWindowMs) && options.globalBudgetWindowMs > 0
        ? options.globalBudgetWindowMs
        : DEFAULT_GLOBAL_BG_BUDGET_WINDOW_MS;
    this._rateLimitCooldownMs =
      Number.isFinite(options?.rateLimitCooldownMs) && options.rateLimitCooldownMs >= 0
        ? options.rateLimitCooldownMs
        : DEFAULT_SESSION_MEMORY_RATE_LIMIT_COOLDOWN_MS;
    this._rateLimitUntil = 0;
    this._waitingSessions = new Set();
    this.disposed = false;
  }

  _pruneGlobalBudget(now = Date.now()) {
    const cutoff = now - this._globalBudgetWindowMs;
    if (this._globalCalls.length === 0) return;
    this._globalCalls = this._globalCalls.filter((item) => item.at > cutoff);
  }

  _checkGlobalBudget(now = Date.now(), estimatedInputTokens = 0) {
    this._pruneGlobalBudget(now);
    const usedTokens = this._globalCalls.reduce((sum, item) => sum + item.inputTokens, 0);
    const calls = this._globalCalls.length;
    if (calls >= this._globalMaxCallsPerWindow) {
      return { ok: false, calls, usedTokens };
    }
    if (calls > 0 && usedTokens + Math.max(0, estimatedInputTokens) > this._globalMaxInputTokensPerWindow) {
      return { ok: false, calls, usedTokens };
    }
    return { ok: true, calls, usedTokens };
  }

  _reserveGlobalBudget(now = Date.now(), estimatedInputTokens = 0) {
    const verdict = this._checkGlobalBudget(now, estimatedInputTokens);
    if (!verdict.ok) {
      throw makeError('SESSION_MEMORY_GLOBAL_BUDGET', 'cross-session background session memory budget exhausted', verdict);
    }
    const entry = { at: now, inputTokens: Math.max(0, Math.round(estimatedInputTokens)) };
    this._globalCalls.push(entry);
    return entry;
  }

  _reconcileGlobalBudget(budgetEntry, actualUsage) {
    if (!budgetEntry || !actualUsage || typeof actualUsage !== 'object') return;
    const actualIn = actualUsage.inputTokens ?? actualUsage.promptTokens ?? actualUsage.input_tokens;
    if (typeof actualIn === 'number' && Number.isFinite(actualIn) && actualIn > 0) {
      budgetEntry.inputTokens = Math.round(actualIn);
    }
  }

  _store() {
    const archiveRoot = this.engine?.archive?.root ?? this.engine?.config?.archiveDir;
    let root;
    if (typeof this.engine?.sessionMemoryRoot === 'string' && this.engine.sessionMemoryRoot.trim()) {
      root = this.engine.sessionMemoryRoot;
    } else if (typeof archiveRoot === 'string' && archiveRoot.trim()) {
      root = join(dirname(resolve(archiveRoot)), 'session-memory');
    } else if (typeof this.engine?.sessionState?.root === 'string' && this.engine.sessionState.root.trim()) {
      root = join(dirname(resolve(this.engine.sessionState.root)), 'session-memory');
    } else {
      throw makeError('SESSION_MEMORY_UNAVAILABLE', 'unable to resolve session memory storage root');
    }
    return new SessionMemoryStore(root);
  }

  _log(level, message) {
    try {
      if (typeof this.engine?.log === 'function') {
        this.engine.log(level, message);
      } else {
        this.engine?.ctx?.logger?.[level]?.(`[compaction-weave] ${message}`);
      }
    } catch {}
  }

  _recordLastRunAt(sessionId, timestamp = Date.now(), reason, tokens) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (this.lastRunAt.has(sessionId)) {
      this.lastRunAt.delete(sessionId);
    } else if (this.lastRunAt.size >= MAX_LAST_RUN_AT_ENTRIES) {
      this.lastRunAt.delete(this.lastRunAt.keys().next().value);
    }
    this.lastRunAt.set(sessionId, { at: timestamp, reason, tokens });
  }

  _recordOversizedRun(sessionId, entry) {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (this._oversizedRuns.has(sessionId)) {
      this._oversizedRuns.delete(sessionId);
    } else if (this._oversizedRuns.size >= MAX_LAST_RUN_AT_ENTRIES) {
      this._oversizedRuns.delete(this._oversizedRuns.keys().next().value);
    }
    this._oversizedRuns.set(sessionId, entry);
  }

  _seqTokens(session, measurement, seqs) {
    const costs = new Map();
    if (measurement?.pricedBySeq instanceof Map) {
      for (const [seq, tok] of measurement.pricedBySeq) {
        if (typeof seq === 'number' && Number.isFinite(tok)) costs.set(seq, tok);
      }
    }
    if (Array.isArray(measurement?.nodes)) {
      for (const node of measurement.nodes) {
        if (!node || typeof node !== 'object' || typeof node.seq !== 'number') continue;
        const tok = typeof node.tokens === 'number' && Number.isFinite(node.tokens)
          ? node.tokens
          : node.heuristicTokens;
        if (typeof tok === 'number' && Number.isFinite(tok)) costs.set(node.seq, tok);
      }
    }
    if (Array.isArray(measurement?.pricedNodes)) {
      for (const node of measurement.pricedNodes) {
        if (node && typeof node.seq === 'number' && typeof node.tokens === 'number' && Number.isFinite(node.tokens)) {
          costs.set(node.seq, node.tokens);
        }
      }
    }
    let total = 0;
    for (const seq of seqs) {
      const known = costs.get(seq);
      if (typeof known === 'number' && known > 0) {
        total += known;
        continue;
      }
      const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
      const message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : undefined;
      total += estimateHostHeuristicMessage(message);
    }
    return total;
  }

  _estimateTokens(blocks) {
    if (typeof this.engine?._estimateCheckpointTokens === 'function') {
      try {
        const value = this.engine._estimateCheckpointTokens(blocks);
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
      } catch {}
    }
    return estimateContentTokens(blocks);
  }

  _diagnosticReportContext(agent, windowLookupFailure = null) {
    let base = null;
    if (typeof this.engine?._diagnosticContext === 'function') {
      try {
        base = this.engine._diagnosticContext(agent);
      } catch {}
    }
    const wlf = sanitizeWindowLookupFailure(windowLookupFailure ?? base?.windowLookupFailure);
    if (!wlf) return base ?? {};
    return { ...(base ?? {}), windowLookupFailure: wlf };
  }

  /** @param {Record<string, unknown>|undefined} [policy] */
  isEnabled(policy = undefined) {
    return resolveSessionMemoryMode(mergePolicy(this.engine?.config, policy)) !== 'off';
  }

  /**
   * @param {string} sessionId
   * @param {Record<string, unknown>|undefined} [policy]
   */
  status(sessionId, policy = undefined) {
    const effectivePolicy = mergePolicy(this.engine?.config, policy);
    const mode = resolveSessionMemoryMode(effectivePolicy);
    const enabled = mode !== 'off';
    const maxCalls = resolveMaxCalls(effectivePolicy, mode);
    const updating = typeof sessionId === 'string' && sessionId.length > 0 ? this.inFlight.has(sessionId) : false;
    if (typeof sessionId !== 'string' || !sessionId) {
      return {
        mode,
        enabled,
        ready: false,
        updating: false,
        coveredNodes: 0,
        coveredThroughSeq: null,
        updatedAt: null,
        callsUsed: 0,
        totalCallsUsed: 0,
        maxCalls,
      };
    }
    let record = null;
    try {
      record = this._store().read(sessionId);
    } catch {
      return {
        mode,
        enabled,
        ready: false,
        updating,
        coveredNodes: 0,
        coveredThroughSeq: null,
        updatedAt: null,
        callsUsed: 0,
        totalCallsUsed: 0,
        maxCalls,
      };
    }
    const mem = record?.memory ?? null;
    const callsUsed = record?.callsUsed ?? 0;
    return {
      mode,
      enabled,
      ready: Boolean(mem),
      updating,
      coveredNodes: mem?.coveredSeqs?.length ?? 0,
      coveredThroughSeq: Number.isSafeInteger(mem?.coveredThroughSeq) ? mem.coveredThroughSeq : null,
      updatedAt: mem?.updatedAt ?? null,
      callsUsed,
      totalCallsUsed: record?.totalCallsUsed ?? callsUsed,
      maxCalls,
    };
  }

  /** @param {string} sessionId */
  cancel(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    let cancelled = false;
    const planningController = this._scheduling.get(sessionId);
    if (planningController) {
      planningController.abort(makeError('ABORTED', 'session memory update cancelled'));
      cancelled = true;
    }
    const entry = this.inFlight.get(sessionId);
    if (entry) {
      entry.controller.abort(makeError('ABORTED', 'session memory update cancelled'));
      cancelled = true;
    }
    return cancelled;
  }

  /** @param {string} sessionId */
  async waitFor(sessionId) {
    const entry = typeof sessionId === 'string' && sessionId ? this.inFlight.get(sessionId) : null;
    if (!entry) return null;
    return entry.promise;
  }

  /**
   * Short-timeout wait for an already-in-flight background refresh so foreground compaction
   * can reuse nearly-finished work when compatible, or cancel and fall back cleanly.
   * Returns 0ms immediately when idle/planning (`none`) or incompatible (`incompatible`).
   *
   * @param {string} sessionId
   * @param {{ timeoutMs?: number, signal?: AbortSignal, policy?: Record<string, unknown>, expectedStartSeq?: number, expectedEndSeq?: number, candidateSeqs?: number[] }} [options]
   * @returns {Promise<{ status: 'completed', result: any } | { status: 'timeout' } | { status: 'none' } | { status: 'incompatible', reason: string }>}
   */
  async waitForWithin(sessionId, { timeoutMs = 4000, signal, policy, expectedStartSeq, expectedEndSeq, candidateSeqs, session } = {}) {
    if (typeof sessionId !== 'string' || !sessionId || !this.inFlight.has(sessionId)) {
      return { status: 'none' };
    }
    const entry = this.inFlight.get(sessionId);
    if (!entry || !entry.promise || entry.cleared || entry.controller?.signal?.aborted) {
      return { status: 'none' };
    }
    const liveSession = session ?? entry.session;
    // Surface order survives replacement, numeric sequence ordering does not.
    const nodes = liveSession?.surface?.nodes;
    if (!candidateSeqs?.length && nodes && Number.isSafeInteger(expectedEndSeq)) {
      const start = nodes.indexOf(expectedStartSeq);
      const end = nodes.indexOf(expectedEndSeq);
      if (start >= 0 && end >= start) candidateSeqs = nodes.slice(start, end + 1);
    }
    const covered = entry.coveredSeqs;
    if (candidateSeqs?.length && Array.isArray(covered) &&
        (covered.length > candidateSeqs.length || covered.some((seq, index) => seq !== candidateSeqs[index]))) {
      traceStagePoint('sessionMemoryWait', {
        reason: 'range-mismatch', coveredCount: covered.length, candidateCount: candidateSeqs.length,
      });
      return { status: 'incompatible', reason: 'range-mismatch' };
    }
    if (
      liveSession &&
      ((liveSession.surface?.replaceGeneration ?? 0) !== entry.surfaceGeneration ||
        (liveSession.surface?.contentGeneration ?? 0) !== entry.contentGeneration)
    ) {
      const intact =
        typeof entry.sourceHash === 'string' &&
        isCoveredSpanIntact(liveSession, entry.coveredSeqs, entry.sourceHash);
      if (!intact) {
        traceStagePoint('sessionMemoryWait', {
          reason: 'scope-invalidated',
          coveredCount: Array.isArray(entry.coveredSeqs) ? entry.coveredSeqs.length : 0,
        });
        return { status: 'incompatible', reason: 'surface-generation-mismatch' };
      }
    }
    if (policy !== undefined) {
      const expectedSpec = liveSession ? this.engine?._getBudgetSpec?.(liveSession) : undefined;
      const expectedFp = computeSessionMemoryPolicyFingerprint(
        mergePolicy(this.engine?.config, policy),
        expectedSpec ? { spec: expectedSpec } : undefined,
      );
      if (entry.policyFingerprint && expectedFp !== entry.policyFingerprint) {
        traceStagePoint('sessionMemoryWait', { reason: 'policy-mismatch' });
        return { status: 'incompatible', reason: 'policy-mismatch' };
      }
    }
    if (
      Number.isSafeInteger(expectedStartSeq) &&
      Number.isSafeInteger(entry.startSeq) &&
      entry.startSeq !== expectedStartSeq
    ) {
      traceStagePoint('sessionMemoryWait', { reason: 'start-seq-mismatch' });
      return { status: 'incompatible', reason: 'start-seq-mismatch' };
    }
    if (signal?.aborted) {
      throw signal.reason ?? makeError('ABORTED', 'session memory wait aborted');
    }
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? Math.floor(timeoutMs) : 4000;
    if (waitMs === 0) {
      traceStagePoint('sessionMemoryWait', { reason: 'timeout' });
      return { status: 'timeout' };
    }

    let timer;
    let onAbort;
    this._waitingSessions.add(sessionId);
    try {
      const racers = [
        entry.promise.then((result) => ({ status: 'completed', result })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ status: 'timeout' }), waitMs);
          timer.unref?.();
        }),
      ];
      if (signal && typeof signal.addEventListener === 'function') {
        racers.push(
          new Promise((_resolve, reject) => {
            onAbort = () => reject(signal.reason ?? makeError('ABORTED', 'session memory wait aborted'));
            signal.addEventListener('abort', onAbort, { once: true });
          }),
        );
      }
      return await Promise.race(racers);
    } finally {
      this._waitingSessions.delete(sessionId);
      if (timer !== undefined) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener?.('abort', onAbort);
    }
  }

  dispose() {
    this.disposed = true;
    for (const controller of this._scheduling.values()) {
      try {
        controller.abort(makeError('ABORTED', 'session memory manager disposed'));
      } catch {}
    }
    this._scheduling.clear();
    for (const entry of this.inFlight.values()) {
      try {
        entry.controller.abort(makeError('ABORTED', 'session memory manager disposed'));
      } catch {}
    }
    this.inFlight.clear();
    this._waitingSessions.clear();
    this.lastRunAt.clear();
    this._oversizedRuns.clear();
  }

  /**
   * @param {string} sessionId
   * @param {{ keepBillingCounter?: boolean, resetCycle?: boolean }} [options]
   */
  clear(sessionId, options) {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    const entry = this.inFlight.get(sessionId);
    if (entry) entry.cleared = true;
    this.cancel(sessionId);
    this._scheduling.delete(sessionId);
    this.lastRunAt.delete(sessionId);
    this._oversizedRuns.delete(sessionId);
    // Planning can be cancelled before the first persisted attempt.
    const store = this._store();
    if (options?.resetCycle && !existsSync(store.file(sessionId))) return false;
    return store.clear(sessionId, options);
  }

  /**
   * Scoped invalidation preserving both cached and in-flight session memory when a
   * mutation's `affectedSeqs` are strictly disjoint from `coveredSeqs` and the
   * covered span still hashes cleanly. Never resets `callsUsed`.
   *
   * @param {string} sessionId
   * @param {{ session?: object|null, affectedSeqs?: readonly number[]|null, reason?: string, force?: boolean }} [options]
   */
  invalidateIfAffected(sessionId, { session = null, affectedSeqs = null, reason = 'unknown', force = false } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) {
      return { invalidatedInFlight: false, invalidatedStored: false, preserved: false };
    }
    const validScope =
      !force &&
      Array.isArray(affectedSeqs) &&
      affectedSeqs.length > 0 &&
      affectedSeqs.every((s) => Number.isSafeInteger(s) && s >= 0);

    if (!validScope) {
      const cancelled = this.cancel(sessionId);
      const entry = this.inFlight.get(sessionId);
      if (entry) entry.cleared = true;
      let cleared = false;
      try {
        const store = this._store();
        if (existsSync(store.file(sessionId))) {
          cleared = store.clear(sessionId, { keepBillingCounter: true });
        }
      } catch {}
      this.lastRunAt.delete(sessionId);
      this._oversizedRuns.delete(sessionId);
      if (cancelled || cleared) {
        traceStagePoint('sessionMemoryInvalidate', {
          reason: 'scope-invalidated',
          mode: 'full',
          op: reason,
        });
      }
      return { invalidatedInFlight: cancelled, invalidatedStored: cleared, preserved: false };
    }

    const affectedSet = new Set(affectedSeqs);
    const planningController = this._scheduling.get(sessionId);
    if (planningController) {
      try {
        planningController.abort(makeError('ABORTED', 'session memory update cancelled'));
      } catch {}
    }

    const overlaps = (coveredSeqs, sourceHash) => {
      if (!Array.isArray(coveredSeqs) || coveredSeqs.length === 0) return true;
      if (coveredSeqs.some((seq) => affectedSet.has(seq))) return true;
      if (session && typeof sourceHash === 'string' && !isCoveredSpanIntact(session, coveredSeqs, sourceHash)) {
        return true;
      }
      return false;
    };

    let invalidatedInFlight = false;
    let preserved = false;
    const entry = this.inFlight.get(sessionId);
    if (entry) {
      if (overlaps(entry.coveredSeqs, entry.sourceHash)) {
        entry.cleared = true;
        try {
          entry.controller.abort(makeError('ABORTED', 'session memory update cancelled'));
        } catch {}
        invalidatedInFlight = true;
        traceStagePoint('sessionMemoryInvalidate', {
          reason: 'scope-invalidated',
          mode: 'in-flight',
          op: reason,
          affectedCount: affectedSet.size,
          coveredCount: Array.isArray(entry.coveredSeqs) ? entry.coveredSeqs.length : 0,
        });
      } else {
        preserved = true;
        traceStagePoint('sessionMemoryInvalidate', {
          outcome: 'preserved',
          mode: 'in-flight',
          op: reason,
          affectedCount: affectedSet.size,
          coveredCount: entry.coveredSeqs.length,
        });
      }
    }

    let invalidatedStored = false;
    try {
      const store = this._store();
      if (existsSync(store.file(sessionId))) {
        let record = null;
        let corrupt = false;
        try {
          record = store.read(sessionId);
        } catch {
          corrupt = true;
        }
        if (corrupt) {
          invalidatedStored = store.clear(sessionId, { keepBillingCounter: true });
          traceStagePoint('sessionMemoryInvalidate', {
            reason: 'scope-invalidated',
            mode: 'stored',
            op: reason,
            affectedCount: affectedSet.size,
          });
        } else if (record?.memory && overlaps(record.memory.coveredSeqs, record.memory.sourceHash)) {
          invalidatedStored = store.clear(sessionId, { keepBillingCounter: true });
          traceStagePoint('sessionMemoryInvalidate', {
            reason: 'scope-invalidated',
            mode: 'stored',
            op: reason,
            affectedCount: affectedSet.size,
            coveredCount: record.memory.coveredSeqs.length,
          });
        } else if (record?.memory) {
          preserved = true;
          traceStagePoint('sessionMemoryInvalidate', {
            outcome: 'preserved',
            mode: 'stored',
            op: reason,
            affectedCount: affectedSet.size,
            coveredCount: record.memory.coveredSeqs.length,
          });
        }
      }
    } catch {}

    if (invalidatedInFlight || invalidatedStored) {
      this.lastRunAt.delete(sessionId);
      this._oversizedRuns.delete(sessionId);
    }
    return { invalidatedInFlight, invalidatedStored, preserved };
  }

  /** @param {string} sessionId */
  /** Reset current-cycle `callsUsed` to 0 after a committed compaction checkpoint. */
  resetCycle(sessionId) {
    return this.clear(sessionId, { resetCycle: true });
  }

  /**
   * Look up verified cached session memory for `candidateSeqs` when opt-in is enabled.
   * Re-verifies checksum, sessionId, sourceHash, policyFingerprint, `coveredThroughSeq`,
   * and `toolPairingBalancedAfter`. Degrades corrupt files safely to `null`.
   *
   * @param {object} session
   * @param {readonly number[]} candidateSeqs
   * @param {Record<string, unknown>|undefined} [policy]
   * @param {{ allowPrefixSplit?: boolean }} [options]
   * @returns {null | { mode: 'exact', memory: object, coveredSeqs: number[], tailSeqs: [], coveredThroughSeq: number } | { mode: 'prefix', memory: object, coveredSeqs: number[], tailSeqs: number[], coveredThroughSeq: number }}
   */
  matchForSpan(session, candidateSeqs, policy = undefined, { allowPrefixSplit = false, spec = undefined } = {}) {
    const effectivePolicy = mergePolicy(this.engine?.config, policy);
    if (resolveSessionMemoryMode(effectivePolicy) === 'off') {
      return null;
    }
    if (!session || typeof session.id !== 'string' || !session.id) {
      return null;
    }
    if (!Array.isArray(candidateSeqs) || candidateSeqs.length === 0) {
      return null;
    }

    return withReferencePolicy(effectivePolicy, () => {
      let record;
      try {
        record = this._store().read(session.id);
      } catch {
        traceStagePoint('sessionMemoryReuse', { reason: 'corrupt' });
        return null;
      }

      const memory = record?.memory;
      if (!memory) {
        traceStagePoint('sessionMemoryReuse', { reason: 'missing' });
        return null;
      }
      if (!validateMemoryPayload(memory)) {
        traceStagePoint('sessionMemoryReuse', { reason: 'corrupt' });
        return null;
      }
      const effectiveSpec = spec ?? this.engine?._getBudgetSpec?.(session);
      if (
        memory.policyFingerprint !==
        computeSessionMemoryPolicyFingerprint(effectivePolicy, effectiveSpec ? { spec: effectiveSpec } : undefined)
      ) {
        traceStagePoint('sessionMemoryReuse', { reason: 'policy-mismatch' });
        return null;
      }

      const covered = memory.coveredSeqs;
      const coveredThroughSeq = memory.coveredThroughSeq;
      if (!Number.isSafeInteger(coveredThroughSeq) || coveredThroughSeq !== covered.at(-1)) {
        traceStagePoint('sessionMemoryReuse', { reason: 'corrupt' });
        return null;
      }
      if (memory.range && (memory.range.start !== covered[0] || memory.range.end !== coveredThroughSeq)) {
        traceStagePoint('sessionMemoryReuse', { reason: 'range-mismatch' });
        return null;
      }
      if (covered.length > candidateSeqs.length) {
        traceStagePoint('sessionMemoryReuse', { reason: 'range-mismatch', coveredCount: covered.length, candidateCount: candidateSeqs.length });
        return null;
      }
      for (let i = 0; i < covered.length; i += 1) {
        if (candidateSeqs[i] !== covered[i]) {
          traceStagePoint('sessionMemoryReuse', { reason: 'range-mismatch', coveredCount: covered.length, candidateCount: candidateSeqs.length });
          return null;
        }
      }

      let balanced = false;
      try {
        balanced =
          toolPairingBalancedBefore(session, covered[0]) &&
          toolPairingBalancedAfter(session, coveredThroughSeq);
      } catch {
        traceStagePoint('sessionMemoryReuse', { reason: 'unbalanced', coveredCount: covered.length });
        return null;
      }
      if (!balanced) {
        traceStagePoint('sessionMemoryReuse', { reason: 'unbalanced', coveredCount: covered.length });
        return null;
      }

      const actualHash = computeSessionMemorySourceHash(session, covered);
      if (!actualHash || actualHash !== memory.sourceHash) {
        traceStagePoint('sessionMemoryReuse', { reason: 'hash-mismatch', coveredCount: covered.length });
        return null;
      }

      if (covered.length === candidateSeqs.length) {
        return {
          mode: 'exact',
          memory,
          coveredSeqs: [...covered],
          tailSeqs: [],
          coveredThroughSeq,
        };
      }

      if (allowPrefixSplit !== true) {
        traceStagePoint('sessionMemoryReuse', { reason: 'prefix-split-disabled', coveredCount: covered.length });
        return null;
      }

      return {
        mode: 'prefix',
        memory,
        coveredSeqs: [...covered],
        tailSeqs: candidateSeqs.slice(covered.length),
        coveredThroughSeq,
      };
    });
  }

  /**
   * Schedule an asynchronous background session memory refresh when all opt-in,
   * safety, cooldown, budget, and turn/delta-token guards pass.
   *
   * @param {{ session?: object, agent?: object, measurement?: object, policy?: Record<string, unknown> }} args
   */
  async maybeSchedule({ session, agent, measurement, policy, triggerSource = 'unknown' } = {}) {
    const args = { session, agent, measurement, policy, triggerSource };
    const state = this.engine?.sessionState;
    const run = () => this._maybeSchedule(args);
    return typeof state?.withStepReadCache === 'function' ? state.withStepReadCache(run) : run();
  }

  async _maybeSchedule(args) {
    const admission = this.evaluateScheduleAdmission(args);
    if (admission.scheduled === false) return admission;
    const { sessionId, planningController, effectivePolicy } = admission;
    let cooldownReason;
    try {
      return await withReferencePolicy(effectivePolicy, async () => {
        const plan = await this.planSessionMemoryRefresh(admission);
        if (plan.scheduled === false) {
          if (plan.reason === 'checkpoint-floor-unshrinkable') cooldownReason = plan.reason;
          return plan;
        }
        if (planningController.signal.aborted || this.disposed) return rejectSchedule('aborted');
        return this.executeSessionMemoryRefresh(plan);
      });
    } finally {
      if (this._scheduling.get(sessionId) === planningController) {
        this._scheduling.delete(sessionId);
        // Reset removes this controller. Late completions cannot cool down a new cycle.
        if (planningController.signal.aborted) cooldownReason = 'aborted';
        if (cooldownReason) this._recordLastRunAt(sessionId, Date.now(), cooldownReason, admission.capacityMeasurement?.totalTokens);
      }
    }
  }

  // Claim one planning slot only after all cheap eligibility checks pass.
  evaluateScheduleAdmission({ session, agent, measurement, policy, triggerSource }) {
    const effectivePolicy = mergePolicy(this.engine?.config, policy);
    const mode = resolveSessionMemoryMode(effectivePolicy);
    if (this.disposed || mode === 'off') {
      traceStagePoint('sessionMemorySchedule', { reason: 'disabled' });
      return { scheduled: false, skipped: 'disabled', reason: 'disabled' };
    }
    if (mode === 'jit' && !isJitTriggerAllowed(triggerSource)) {
      return rejectSchedule('jit-trigger-blocked', { triggerSource, mode });
    }
    if (this._rateLimitUntil > Date.now()) {
      return rejectSchedule('rate-limit-cooldown');
    }

    const targetSession = session ?? agent?.session;
    if (!targetSession || typeof targetSession.id !== 'string' || !targetSession.id) {
      return rejectSchedule('invalid-session');
    }
    if (targetSession.header?.origin === 'subagent' &&
        !hasExplicitWarmupPolicy(policy) && !hasExplicitWarmupPolicy(this.engine?.config)) {
      return rejectSchedule('subagent-default-skip');
    }
    const effectiveAgent = agent
      ? (agent.session ? agent : { ...agent, session: targetSession })
      : { session: targetSession };
    const sessionId = targetSession.id;

    const sessionKey =
      typeof this.engine?._keyOf === 'function' ? this.engine._keyOf(targetSession) : sessionId;
    const gate = evaluateSessionMemoryForegroundGate({
      engine: this.engine,
      session: targetSession,
      sessionId,
      agent: effectiveAgent,
      mode,
      triggerSource,
    });
    if (gate.hasPendingInbox) {
      return rejectSchedule('pending-input');
    }
    if (gate.foregroundActive || this.engine?._stopped?.has(sessionKey)) {
      traceStagePoint('sessionMemorySchedule', {
        reason: gate.foregroundActive ? 'foreground-active' : 'stopped',
      });
      return { scheduled: false, reason: 'busy-or-stopped' };
    }
    if (!this._checkGlobalBudget(Date.now()).ok) {
      return rejectSchedule('global-budget-exhausted');
    }

    if (this.engine?.sessionState && typeof this.engine.sessionState.read === 'function') {
      try {
        const persistedState = this.engine.sessionState.read(sessionId);
        if (persistedState?.stopped === true) {
          traceStagePoint('sessionMemorySchedule', { reason: 'stopped' });
          return { scheduled: false, reason: 'busy-or-stopped' };
        }
        if (
          readPendingContinuation(this.engine.sessionState, targetSession) ||
          readResumableCompaction(this.engine.sessionState, sessionId)
        ) {
          return rejectSchedule('pending-compaction');
        }
      } catch {
        return rejectSchedule('pending-compaction');
      }
    }

    if (this.inFlight.has(sessionId) || this._scheduling.has(sessionId)) {
      return rejectSchedule('already-updating');
    }

    const cooldownMs =
      Number.isFinite(effectivePolicy.sessionMemoryCooldownMs) && effectivePolicy.sessionMemoryCooldownMs >= 0
        ? effectivePolicy.sessionMemoryCooldownMs
        : DEFAULT_SESSION_MEMORY_COOLDOWN_MS;
    const lastAt = this.lastRunAt.get(sessionId);
    if (cooldownMs > 0 && lastAt && Date.now() - lastAt.at < cooldownMs) {
      return rejectSchedule('cooldown');
    }

    const planningController = new AbortController();
    this._scheduling.set(sessionId, planningController);
    return { targetSession, effectiveAgent, sessionId, effectivePolicy, mode, measurement, policy, triggerSource, planningController };
  }

  // No quota is reserved here. A single-target JIT span must fit on its own.
  async planSessionMemoryRefresh(admission) {
    const measured = await this.measureRefreshPressure(admission);
    if (measured.scheduled === false) return measured;
    const budget = this.readRefreshBudget(admission);
    if (budget.scheduled === false) return budget;
    const range = this.selectRefreshRange({ ...admission, ...measured });
    if (range.scheduled === false) return range;
    const span = await this.planRefreshSpan({ ...admission, ...measured, ...range });
    if (span.scheduled === false) return span;
    const plan = { ...admission, ...measured, ...budget, ...range, ...span };
    if (!this.shouldRefreshSpan(plan)) return rejectSchedule('up-to-date');
    return this.buildRefreshInput(plan);
  }

  async measureRefreshPressure(plan) {
    const { effectivePolicy, measurement, targetSession, effectiveAgent, planningController, mode } = plan;
    const minTokens =
      Number.isSafeInteger(effectivePolicy.sessionMemoryMinTokens) && effectivePolicy.sessionMemoryMinTokens >= 0
        ? effectivePolicy.sessionMemoryMinTokens
        : DEFAULT_SESSION_MEMORY_MIN_TOKENS;
    let activeMeasurement = measurement;
    if (!activeMeasurement && typeof this.engine?._measure === 'function') {
      activeMeasurement = await this.engine._measure(targetSession);
    }
    if (!activeMeasurement || typeof activeMeasurement.totalTokens !== 'number') {
      if (this.disposed || planningController.signal.aborted) return rejectSchedule('aborted');
      return rejectSchedule('below-min-tokens', { limit: minTokens, tokens: 0 });
    }
    if (!Array.isArray(activeMeasurement.nodes) && Array.isArray(targetSession.surface?.nodes)) {
      activeMeasurement = { ...activeMeasurement, nodes: [...targetSession.surface.nodes] };
    }
    const capacityView = resolveEffectiveCapacityMeasurement(
      this.engine,
      targetSession,
      activeMeasurement,
      effectiveAgent,
    );
    const capacityMeasurement = capacityView?.effectiveMeasurement ?? activeMeasurement;
    plan.capacityMeasurement = capacityMeasurement;
    if (this.disposed || planningController.signal.aborted) return rejectSchedule('aborted');
    let resolvedSpec = null;
    try {
      resolvedSpec = await this.engine?._resolveSpec?.(effectiveAgent, activeMeasurement, planningController.signal);
    } catch { /* Continuous refresh also supports offline route projection. */ }
    if (this.disposed || planningController.signal.aborted) return rejectSchedule('aborted');
    if (mode === 'jit') {
      if (!resolvedSpec || !Number.isFinite(resolvedSpec.thresholdTokens) || resolvedSpec.thresholdTokens <= 0) {
        return rejectSchedule('spec-unavailable');
      }
      const last = this.lastRunAt.get(targetSession.id);
      const stalled = last?.reason && capacityMeasurement.totalTokens <= last.tokens;
      const highWaterTokens = Math.ceil(JIT_HIGH_WATER_RATIO * resolvedSpec.thresholdTokens) +
        (stalled ? Math.min(4096, Math.floor(resolvedSpec.thresholdTokens * 0.03)) : 0);
      if (capacityMeasurement.totalTokens < highWaterTokens) {
        return rejectSchedule('below-high-water', {
          tokens: Math.round(capacityMeasurement.totalTokens),
          highWaterTokens,
          thresholdTokens: resolvedSpec.thresholdTokens,
        });
      }
      if (
        ((effectivePolicy.observationMaskingEnabled ?? DEFAULT_CONFIG.observationMaskingEnabled) !== false ||
          (effectivePolicy.microcompactEnabled ?? DEFAULT_CONFIG.microcompactEnabled) !== false) &&
        effectivePolicy.archiveEnabled !== false &&
        (this.engine?.historyToolsAvailableFor?.(effectiveAgent ?? targetSession) ?? Boolean(this.engine?.historyToolsAvailable))
      ) {
        const stage1Preview = estimateStage1Sweep({
          session: targetSession,
          measurement: capacityMeasurement,
          retainTokens: resolvedSpec.retainTokens,
          policy: effectivePolicy,
          spec: resolvedSpec,
          mode: 'pressure',
          compactionId: 'preview-mask-check',
          previewOnly: true,
        });
        if (stage1Preview.sufficient) {
          return rejectSchedule('stage1-sufficient', {
            tokens: Math.round(capacityMeasurement.totalTokens),
            maskSaved: Math.round(stage1Preview.estimatedTotalSaved),
            exitCeiling: stage1Preview.watermarks.exitCeiling,
          });
        }
      }
    } else if (capacityMeasurement.totalTokens < minTokens) {
      return rejectSchedule('below-min-tokens', { limit: minTokens, tokens: Math.round(capacityMeasurement.totalTokens) });
    }
    return { minTokens, activeMeasurement, capacityMeasurement, resolvedSpec };
  }

  readRefreshBudget({ sessionId, effectivePolicy, mode }) {
    const maxCalls = resolveMaxCalls(effectivePolicy, mode);
    const maxBytes = resolveMaxBytes(effectivePolicy);
    const oversizedRec = this._oversizedRuns.get(sessionId);
    if (oversizedRec && oversizedRec.count >= 2 && maxBytes <= oversizedRec.lastMaxBytes) {
      return rejectSchedule('oversized-backoff');
    }
    let store;
    let existingRecord;
    try {
      store = this._store();
      existingRecord = store.read(sessionId);
    } catch (error) {
      this._log('warn', `session memory store unreadable for ${sessionId}: ${error?.message ?? error}`);
      return rejectSchedule('store-corrupt');
    }
    const callsUsed = existingRecord?.callsUsed ?? 0;
    if (callsUsed >= maxCalls) {
      traceStagePoint('sessionMemorySchedule', { reason: 'budget-exhausted', callsUsed, maxCalls });
      return { scheduled: false, reason: 'max-calls-reached' };
    }
    return { store, maxCalls, maxBytes };
  }

  selectRefreshRange({ targetSession, effectiveAgent, effectivePolicy, capacityMeasurement, mode, minTokens, resolvedSpec }) {
    const retainTokens = resolveRetainTokens(
      this.engine, targetSession, effectiveAgent, capacityMeasurement, effectivePolicy, resolvedSpec,
    );
    const preserveQuota = resolvePreserveRecentQuota({
      policy: effectivePolicy,
      spec: resolvedSpec,
    });
    const effectivePreserveTokens = preserveQuota.maxTokens;
    const maxSingleQuoteTokens = preserveQuota.maxSingleQuoteTokens;

    const bgTargetTokens =
      resolvedSpec && Number.isFinite(resolvedSpec.thresholdTokens) && resolvedSpec.thresholdTokens > 0
        ? computeAutomaticTargetTokens(capacityMeasurement.totalTokens, resolvedSpec, effectivePolicy)
        : undefined;
    let candidateRange = null;
    try {
      const preservePrefix = mode === 'jit' && effectivePolicy?.cachePreservePrefix !== false;
      const maxCheckpoints = resolveEffectiveCacheMaxCheckpoints(effectivePolicy, resolvedSpec);
      const checkpointCount = preservePrefix ? countSurfaceCheckpoints(targetSession) : 0;
      const protectedBoundary =
        mode === 'jit'
          ? resolveProtectedParallelBoundary(targetSession, capacityMeasurement, resolvedSpec)
          : null;
      const priorReasoningStripped = isOfficialDeepSeekPriorReasoningStrippedRoute(
        this.engine,
        targetSession,
        effectiveAgent,
        effectivePolicy,
      );
      const planned = planPrefixOrDeepClearRange({
        session: targetSession,
        measurement: capacityMeasurement,
        retainTokens,
        policy: effectivePolicy,
        spec: resolvedSpec,
        targetTokens: bgTargetTokens,
        dynamicEstimate: mode === 'jit' && resolveFirstAttemptDynamicEstimate(effectivePolicy, this.engine?._dynamicCheckpointEstimateOverride),
        protectOpenTurn: true,
        alignToCompletedAssistantBoundary: mode === 'jit' || effectivePolicy.auto !== false,
        maxEndExclusiveIdx: protectedBoundary?.boundaryIdx,
        allowOpenTurnDeepClear: (mode === 'jit' || effectivePolicy.auto !== false) && !protectedBoundary,
        priorReasoningStripped,
      });
      const mustBreakHead = ['weak-prefix', 'checkpoint-cap', 'retired-prefix'].includes(planned.cacheOutcome?.reason);
      if (!planned.cacheRangeSelected && preservePrefix && checkpointCount > 0 && checkpointCount < maxCheckpoints && !mustBreakHead) {
        return rejectSchedule('prefix-cache-deferred', {
          checkpointCount,
          maxCheckpoints,
          ...(planned.cacheOutcome?.reason ? { cacheMissReason: planned.cacheOutcome.reason } : {}),
        });
      }
      candidateRange = planned.range;
    } catch {
      return rejectSchedule('up-to-date');
    }
    if (!candidateRange) {
      return rejectSchedule('up-to-date');
    }

    const liveNodes = targetSession.surface?.nodes ?? [];
    const rangeStartIdx = liveNodes.indexOf(candidateRange.start);
    const rangeEndIdx = liveNodes.indexOf(candidateRange.end);
    if (rangeStartIdx < 0 || rangeEndIdx < rangeStartIdx) {
      return rejectSchedule('up-to-date');
    }
    const compactableTokens = this._seqTokens(
      targetSession,
      capacityMeasurement,
      liveNodes.slice(rangeStartIdx, rangeEndIdx + 1),
    );
    if (mode !== 'jit' && compactableTokens < minTokens) {
      return rejectSchedule('below-min-tokens', { limit: minTokens, tokens: Math.round(compactableTokens) });
    }
    if (compactableTokens <= 0) {
      return rejectSchedule('up-to-date');
    }
    return { resolvedSpec, effectivePreserveTokens, maxSingleQuoteTokens, liveNodes, candidateRange };
  }

  async planRefreshSpan({ targetSession, effectiveAgent, effectivePolicy, resolvedSpec,
    activeMeasurement, capacityMeasurement, planningController, candidateRange }) {
    const targets = resolveSummaryTargets({ config: effectivePolicy, agent: effectiveAgent });
    if (!Array.isArray(targets?.targets) || targets.targets.length === 0) {
      return rejectSchedule('no-summary-target');
    }

    const bgMaxTokens = Math.min(effectivePolicy.maxTokens ?? DEFAULT_BG_MAX_TOKENS, DEFAULT_BG_MAX_TOKENS);
    const planning = {
      policy: effectivePolicy,
      budgetSpec: resolvedSpec,
      language: effectivePolicy.language,
      historyToolsAvailable: Boolean(
        this.engine?.historyToolsAvailableFor?.(effectiveAgent ?? targetSession) ?? this.engine?.historyToolsAvailable,
      ),
      pricedInput: (seqs) => this._seqTokens(targetSession, activeMeasurement, seqs),
      singleTarget: true,
      boundedWave: true,
      maxToolSourceRefs: DEFAULT_MAX_CHUNK_TOOL_SOURCE_REFS,
      maxChunkUserMessages: resolveWaveMaxChunkUserMessages(resolvedSpec),
    };

    let capacity;
    let planned;
    try {
      capacity = await resolveSummaryCapacity(
        this.engine?.ctx,
        targets,
        { ...effectivePolicy, maxTokens: bgMaxTokens },
        planningController.signal,
        { singleTarget: true },
      );
      if (this.disposed || planningController.signal.aborted) {
        return rejectSchedule('aborted');
      }
      planned = planSummaryRange(targetSession, candidateRange, capacity, planning);
    } catch (error) {
      if (this.disposed || planningController.signal.aborted) {
        return rejectSchedule('aborted');
      }
      const wlf = sanitizeWindowLookupFailure(capacity?.windowLookupFailure ?? error?.windowLookupFailure);
      if (wlf && error && typeof error === 'object' && !error.windowLookupFailure) {
        error.windowLookupFailure = wlf;
      }
      const shouldCapture =
        ['CONTEXT_WINDOW_EXCEEDED', 'SUMMARY_GROUP_TOO_LARGE', 'SUMMARY_CAPACITY_UNKNOWN'].includes(error?.code) ||
        (error?.localCapacityRejection === true && error?.code !== 'SUMMARY_NOT_SMALLER');
      if (shouldCapture && typeof this.engine?.diagnostics?.capture === 'function') {
        try {
          await this.engine.diagnostics.capture(targetSession, error, {
            trigger: 'session-memory',
            detached: true,
            reportContext: this._diagnosticReportContext(effectiveAgent, wlf),
          });
        } catch {}
      }
      // Preserve the historical public skip reason while distinguishing planner failures in traces.
      return rejectSchedule('up-to-date', { reason: 'planning-error' });
    }
    if (!planned) {
      return rejectSchedule('up-to-date');
    }

    const currentNodes = Array.isArray(targetSession.surface?.nodes) ? targetSession.surface.nodes : [];
    const startIdx = currentNodes.indexOf(planned.start);
    const endIdx = currentNodes.indexOf(planned.end);
    if (startIdx < 0 || endIdx < startIdx) {
      return rejectSchedule('up-to-date');
    }
    const candidateSeqs = currentNodes.slice(startIdx, endIdx + 1);
    if (candidateSeqs.length === 0) {
      return rejectSchedule('up-to-date');
    }

    const protectedStart = getProtectedParallelStartIndex(targetSession, capacityMeasurement, resolvedSpec);
    if (protectedStart !== null && endIdx >= protectedStart) return rejectSchedule('pending-parallel-tools');
    const shadowedTokenCount = this._seqTokens(targetSession, activeMeasurement, candidateSeqs);

    const totalTurns = countConversationTurns(targetSession, candidateSeqs);
    return { targets, bgMaxTokens, capacity, planning, planned, liveNodes: currentNodes, candidateSeqs, shadowedTokenCount, totalTurns };
  }

  shouldRefreshSpan({ store, targetSession, candidateSeqs, effectivePolicy, activeMeasurement, resolvedSpec }) {
    const existing = readValidSessionMemory(
      store,
      targetSession,
      candidateSeqs,
      effectivePolicy,
      resolvedSpec ? { spec: resolvedSpec } : undefined,
    );
    if (existing?.kind === 'exact') {
      return false;
    }
    if (existing?.kind === 'prefix') {
      const deltaSeqs = existing.deltaSeqs;
      if (!Array.isArray(deltaSeqs) || deltaSeqs.length === 0) {
        return false;
      }
      const intervalTokens =
        Number.isSafeInteger(effectivePolicy.sessionMemoryUpdateIntervalTokens) &&
        effectivePolicy.sessionMemoryUpdateIntervalTokens >= 0
          ? effectivePolicy.sessionMemoryUpdateIntervalTokens
          : DEFAULT_SESSION_MEMORY_UPDATE_INTERVAL_TOKENS;
      const intervalTurns =
        Number.isSafeInteger(effectivePolicy.sessionMemoryUpdateIntervalTurns) &&
        effectivePolicy.sessionMemoryUpdateIntervalTurns >= 0
          ? effectivePolicy.sessionMemoryUpdateIntervalTurns
          : DEFAULT_SESSION_MEMORY_UPDATE_INTERVAL_TURNS;
      const deltaTokens = this._seqTokens(targetSession, activeMeasurement, deltaSeqs);
      const deltaTurns = countConversationTurns(targetSession, deltaSeqs);
      const tokenThresholdMet = deltaTokens >= intervalTokens;
      const turnThresholdMet = intervalTurns > 0 && deltaTurns >= intervalTurns;
      if (!tokenThresholdMet && !turnThresholdMet) {
        return false;
      }
    }
    return true;
  }

  buildRefreshInput(plan) {
    const { targetSession, effectiveAgent, effectivePolicy, effectivePreserveTokens, maxSingleQuoteTokens,
      targets, planned, planning, capacity, candidateSeqs } = plan;
    let memorySelection;
    let input;
    let referenceMessages;
    let auditSelection;
    let previousSummary;
    let preservePrefixCache = false;
    try {
      const durable = latestDurableTarget(effectiveAgent);
      const primary = targets.targets[0];
      const routeKey = buildCacheHealthRouteKey(primary, safeSessionRequestHeader(targetSession)?.config);
      if (
        effectivePolicy.cachePreservePrefix !== false &&
        durable &&
        primary &&
        primary.provider === durable.provider &&
        primary.model === durable.model &&
        !this.engine?.cacheHealth?.shouldAdaptCompact?.(routeKey)
      ) {
        const verbatim = measureSummaryRange(
          targetSession,
          { start: planned.start, end: planned.end },
          { ...planning, preservePrefixCache: true },
        );
        if (fitsCapacity(verbatim, capacity, { singleTarget: true })) {
          preservePrefixCache = true;
        }
      }
      const spanQuota = resolvePreserveRecentQuota({
        policy: effectivePolicy,
        spec: plan.resolvedSpec,
        spanTokens: plan.shadowedTokenCount,
      });
      memorySelection = selectSessionMemory(targetSession, candidateSeqs, {
        maxMessages: spanQuota.maxMessages,
        maxTokens: spanQuota.maxTokens,
        archiveEnabled: effectivePolicy.archiveEnabled,
        ...(Number.isFinite(spanQuota.maxBytes) ? { maxBytes: spanQuota.maxBytes } : {}),
        ...(Number.isFinite(spanQuota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: spanQuota.maxSingleQuoteTokens } : {}),
        ...(Number.isFinite(spanQuota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: spanQuota.maxSingleQuoteBytes } : {}),
        approxTokens,
      });
      if (
        !effectivePolicy.archiveEnabled &&
        memorySelection.decisions.some((d) => d.reason === 'oldest-quote-evicted')
      ) {
        return rejectSchedule('archive-required');
      }
      if (plan.mode === 'jit') {
        const floor = precheckRequiredCheckpointFloor({
          shadowedTokens: plan.shadowedTokenCount,
          requiredFloorTokens: estimateRequiredCheckpointFloor(memorySelection.preserved),
        });
        if (!floor.feasible) return rejectSchedule('checkpoint-floor-unshrinkable', { floor });
      }
      input = buildSummarizationInput(targetSession, candidateSeqs, {
        preservePrefixCache,
        stripUnsignedReasoning: !preservePrefixCache,
        policy: effectivePolicy,
      });
      input.messages.push({ role: 'user', content: [{ type: 'text', text: memoryPolicyInstruction(memorySelection) }] });
      previousSummary = candidateSeqs.some(
        (seq) => targetSession.deriveEventMessage?.(targetSession.eventAt?.(seq))?.source?.kind === 'compact-checkpoint',
      )
        ? 'inline checkpoint'
        : null;
      let cachedReferenceMessages;
      const refCandidateSeqs =
        Array.isArray(input.verbatimSeqs) && input.verbatimSeqs.length > 0 ? input.verbatimSeqs : candidateSeqs;
      referenceMessages = () => (cachedReferenceMessages ??= collectReferenceMessages(targetSession, refCandidateSeqs));
      auditSelection = selectSessionMemory(targetSession, candidateSeqs, {
        approxTokens,
        maxMessages: spanQuota.maxMessages,
        maxTokens: spanQuota.maxTokens,
        ...(Number.isFinite(spanQuota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: spanQuota.maxSingleQuoteTokens } : {}),
        coverageMaxMessages: spanQuota.maxMessages,
        coverageMaxTokens: spanQuota.maxTokens,
        ...(Number.isFinite(spanQuota.maxSingleQuoteTokens) ? { coverageMaxSingleQuoteTokens: spanQuota.maxSingleQuoteTokens } : {}),
        includeRecentDirectSpan: true,
      });
    } catch {
      return rejectSchedule('up-to-date');
    }

    const sourceHash = computeSessionMemorySourceHash(targetSession, candidateSeqs);
    const policyFingerprint = computeSessionMemoryPolicyFingerprint(
      effectivePolicy,
      plan.resolvedSpec ? { spec: plan.resolvedSpec } : undefined,
    );
    const coveredThroughSeq = candidateSeqs.at(-1);
    const surfaceGeneration = targetSession.surface?.replaceGeneration ?? 0;
    const contentGeneration = targetSession.surface?.contentGeneration ?? 0;
    const expectedUserMessages = [...memorySelection.active, ...memorySelection.retained];
    const preserved = memorySelection.preserved;
    const progressSelection = input.progress;
    return { ...plan, input, referenceMessages, memorySelection, auditSelection, previousSummary, preservePrefixCache,
      sourceHash, policyFingerprint, coveredThroughSeq, surfaceGeneration, contentGeneration,
      expectedUserMessages, preserved, progressSelection };
  }

  // Publish the in-flight prefix before the first asynchronous adapter call.
  executeSessionMemoryRefresh(plan) {
    const { targetSession, sessionId, effectivePolicy, candidateSeqs, coveredThroughSeq, sourceHash,
      policyFingerprint, surfaceGeneration, contentGeneration, capacity, totalTurns } = plan;
    const controller = new AbortController();
    this._recordLastRunAt(sessionId);

    const entry = {
      controller,
      promise: null,
      cleared: false,
      session: targetSession,
      sourceHash,
      policyFingerprint,
      coveredSeqs: [...candidateSeqs],
      startSeq: candidateSeqs[0],
      coveredThroughSeq,
      surfaceGeneration,
      contentGeneration,
    };
    const bgLookupFailure = sanitizeWindowLookupFailure(capacity?.windowLookupFailure);
    const runPromise = Promise.resolve().then(() => withReferencePolicy(effectivePolicy, () =>
      this.runRefresh({ ...plan, entry, controller, bgLookupFailure })));
    entry.promise = runPromise;
    this.inFlight.set(sessionId, entry);
    return {
      scheduled: true,
      range: { start: candidateSeqs[0], end: coveredThroughSeq },
      coveredSeqs: candidateSeqs,
      coveredThroughSeq,
      turns: totalTurns,
      promise: runPromise,
    };
  }

  async runRefresh(plan) {
    const { controller, targetSession, sessionId, effectiveAgent, entry, bgLookupFailure } = plan;
    let outcome;
    try {
      controller.signal.throwIfAborted?.();
      const runSummarize = () => this.summarizeRefresh(plan);
      const summarized =
        typeof this.engine?.diagnostics?.run === 'function'
          ? await this.engine.diagnostics.run(
              targetSession,
              {
                trigger: 'session-memory',
                detached: true,
                signal: controller.signal,
                reportContext: this._diagnosticReportContext(effectiveAgent, bgLookupFailure),
              },
              runSummarize,
            )
          : await runSummarize();

      outcome = this.saveRefresh(plan, summarized);
    } catch (error) {
      const aborted = controller.signal.aborted || error?.code === 'ABORTED' || error?.name === 'AbortError';
      if (!aborted && isRateLimitError(error) && this._rateLimitCooldownMs > 0) {
        this._rateLimitUntil = Math.max(this._rateLimitUntil, Date.now() + this._rateLimitCooldownMs);
        traceStagePoint('sessionMemorySchedule', { reason: 'rate-limit-cooldown' });
      }
      if (!aborted) {
        this._log('warn', `background session memory refresh failed: ${error?.message ?? error}`);
      }
      const errLookup = !aborted
        ? sanitizeWindowLookupFailure(error?.windowLookupFailure ?? bgLookupFailure)
        : null;
      outcome = {
        ok: false,
        reason: aborted ? 'aborted' : (error?.code ?? 'error'),
        error: error?.message ?? String(error),
        ...(errLookup ? { windowLookupFailure: errLookup } : {}),
      };
    } finally {
      if (this.inFlight.get(sessionId) === entry) {
        this.inFlight.delete(sessionId);
      }
      if (!this.disposed && !entry.cleared) {
        this._recordLastRunAt(sessionId, Date.now(), outcome?.reason, plan.capacityMeasurement.totalTokens);
      }
    }
    return outcome;
  }

  async summarizeRefresh(plan) {
    const { effectiveAgent, effectivePolicy, input, targets, bgMaxTokens, previousSummary, capacity,
      preservePrefixCache, preserved, controller, bgLookupFailure } = plan;
    if (bgLookupFailure) noteDiagnosticWindowLookupFailure(bgLookupFailure);
    try {
      return await summarizeWithChain({
        ctx: this.engine?.ctx,
        summaryActivity: this.engine?.summaryActivity,
        warmup: true,
        agent: effectiveAgent,
        input,
        chain: targets,
        options: {
          maxTokens: bgMaxTokens,
          singleTarget: true,
          timeoutMs: effectivePolicy.summaryTimeoutMs ?? DEFAULT_CONFIG.summaryTimeoutMs,
          retryCount: 0,
          retryDelayMs: 0,
          language: effectivePolicy.language ?? DEFAULT_CONFIG.language,
          previousSummary,
          capacity,
          preservePrefixCache: Boolean(preservePrefixCache),
          reasoningEffortPolicy: effectivePolicy.summaryReasoningEffort ?? DEFAULT_CONFIG.summaryReasoningEffort,
          userMessages: preserved,
          beforeRequest: () => this.reserveRefreshCall(plan),
          reconstruct: (draft) => this.tryReconstructRefresh(plan, draft),
          validate: (result) => this.validateRefresh(plan, result),
        },
        signal: controller.signal,
      });
    } catch (summarizeError) {
      if (
        bgLookupFailure &&
        summarizeError &&
        typeof summarizeError === 'object' &&
        !summarizeError.windowLookupFailure
      ) {
        summarizeError.windowLookupFailure = bgLookupFailure;
      }
      throw summarizeError;
    }
  }

  reserveRefreshCall({ controller, targetSession, sessionId, effectiveAgent, policy, triggerSource,
    entry, candidateSeqs, sourceHash, shadowedTokenCount, store, maxCalls }) {
    const estimatedInputTokens = Math.max(0, Math.round(shadowedTokenCount));
    controller.signal.throwIfAborted?.();
    if (this.disposed) throw makeError('ABORTED', 'session memory manager disposed');
    const liveMode = resolveSessionMemoryMode(mergePolicy(this.engine?.config, policy));
    if (liveMode === 'off') {
      throw makeError('ABORTED', 'session memory disabled before stream dispatch');
    }
    const foregroundAwaitingThis =
      this._waitingSessions.has(sessionId) && this.inFlight.get(sessionId) === entry;
    const liveGate = evaluateSessionMemoryForegroundGate({
      engine: this.engine,
      session: targetSession,
      sessionId,
      agent: effectiveAgent,
      mode: liveMode,
      triggerSource,
      foregroundAwaitingThis,
    });
    if (liveGate.hasPendingInbox || liveGate.foregroundActive) {
      traceStagePoint('sessionMemorySchedule', {
        reason: liveGate.hasPendingInbox ? 'pending-input' : 'foreground-active',
      });
      throw makeError('ABORTED', 'foreground or queued input preempted background stream');
    }
    if (this._rateLimitUntil > Date.now()) {
      traceStagePoint('sessionMemorySchedule', { reason: 'rate-limit-cooldown' });
      throw makeError('RATE_LIMITED', 'session memory rate-limit cooldown active');
    }
    if (!isCoveredSpanIntact(targetSession, candidateSeqs, sourceHash)) {
      traceStagePoint('sessionMemoryCommit', {
        reason: 'scope-invalidated',
        coveredCount: candidateSeqs.length,
      });
      throw makeError('ABORTED', 'covered span invalidated before background stream');
    }
    // A global refusal must not burn the session's only JIT attempt.
    const reservation = this._reserveGlobalBudget(Date.now(), estimatedInputTokens);
    try {
      store.recordAttempt(sessionId, { maxCalls });
      entry.reservation = reservation;
    } catch (err) {
      this._globalCalls = this._globalCalls.filter(entry => entry !== reservation);
      if (err?.code === 'SESSION_MEMORY_MAX_CALLS') {
        traceStagePoint('sessionMemorySchedule', {
          reason: 'budget-exhausted',
          callsUsed: err.callsUsed ?? maxCalls,
          maxCalls: err.maxCalls ?? maxCalls,
        });
      }
      throw err;
    }
  }

  tryReconstructRefresh({ expectedUserMessages }, { result, verdict, modelRawText }) {
    if (verdict.code === 'PROGRESS_FACT_CONFLICT') return null;
    const rebuilt = reconstructDisputedLines({
      text: modelRawText,
      userMessages: expectedUserMessages,
      audit: verdict.audit,
      language: result.language,
      format: 'v2',
    });
    if (!rebuilt) return null;
    const receipts = [...(result.reconstruction ?? []), ...rebuilt.receipts];
    if (new Set(receipts.flatMap((r) => r.removedLineSha256)).size > 16) return null;
    return {
      ...result,
      rawText: rebuilt.text,
      summary: [{ type: 'text', text: rebuilt.text }],
      reconstruction: receipts,
    };
  }

  validateRefresh(plan, result) {
    const { effectivePolicy, targetSession, candidateSeqs, preserved, expectedUserMessages, referenceMessages,
      memorySelection, progressSelection, sessionId, input, shadowedTokenCount, liveNodes, surfaceGeneration, auditSelection } = plan;
    const language = result?.language ?? (effectivePolicy.language === 'zh' ? 'zh' : 'en');
    const preDedupRawText = result?.rawText;
    const compactionId = `session-memory:${sessionId}`;
    const shadowedCanonicalBytes = canonicalMessageBytes(
      candidateSeqs.map(seq => targetSession.deriveEventMessage(targetSession.eventAt(seq))).filter(Boolean),
    );
    // Embedders may provide only the meter and storage ports.
    const builder = this.engine._buildSpanCheckpointWithMetadata ? this.engine : {
      _estimateCheckpointTokens: blocks => this._estimateTokens(blocks),
      _getBudgetSpec: () => plan.resolvedSpec,
      _buildSpanCheckpointWithMetadata: opts => buildSpanCheckpointWithMetadata(builder, opts),
    };
    const verdict = compileAndValidateCheckpoint({
      rawText: preDedupRawText ?? '',
      language,
      format: 'v2',
      session: targetSession,
      shadowedSeqs: candidateSeqs,
      preserved,
      expectedUserMessages,
      referenceMessages,
      memorySelection,
      progressSelection,
      policy: effectivePolicy,
      compactionId,
      buildBlocks: (summaryBlocks, summaryText) => buildSessionMemoryCheckpoint(builder, {
        session: targetSession, shadowedSeqs: candidateSeqs, policy: effectivePolicy, compactionId,
        summaryBlocks, summaryText, preserved, workReport: input.workReport, progress: progressSelection,
        shadowedTokenCount, shadowedCanonicalBytes, budgetSpec: plan.resolvedSpec,
      }).blocks,
      estimateTokens: (blocks) => this._estimateTokens(blocks),
      shadowedTokenCount,
      shadowedCanonicalBytes,
      surfaceNodes: liveNodes,
      replaceGeneration: surfaceGeneration,
      auditSelection,
      log: (lvl, msg) => this._log(lvl, msg),
    });
    if (verdict.rawText !== undefined) {
      result._preDedupRawText = preDedupRawText;
      result.rawText = verdict.rawText;
      result.summary = verdict.summary ?? [{ type: 'text', text: verdict.rawText }];
    }
    if (!verdict.ok) {
      if (verdict.code === 'SUMMARY_NOT_SMALLER') {
        return {
          ok: false,
          code: 'SUMMARY_NOT_SMALLER',
          message: 'session memory checkpoint is not smaller than shadowed span',
        };
      }
      return verdict;
    }
    return { ok: true };
  }

  saveRefresh(plan, summarized) {
    const { controller, entry, targetSession, candidateSeqs, sourceHash, policyFingerprint,
      coveredThroughSeq, sessionId, maxBytes, store } = plan;
    controller.signal.throwIfAborted?.();
    if (this.disposed) return { ok: false, reason: 'disposed' };
    this._reconcileGlobalBudget(entry.reservation, summarized?.usage);

    const stillLive = isCoveredSpanIntact(targetSession, candidateSeqs, sourceHash);
    if (!stillLive) {
      traceStagePoint('sessionMemoryCommit', {
        reason: 'scope-invalidated',
        coveredCount: candidateSeqs.length,
      });
      return { ok: false, reason: 'surface-drifted' };
    }

    const compactRawText = stripMaterializedUserSection(
      summarized._preDedupRawText ?? summarized.rawText,
      summarized.language,
    );
    const memoryPayload = {
      sourceHash,
      policyFingerprint,
      coveredSeqs: [...candidateSeqs],
      coveredThroughSeq,
      range: { start: candidateSeqs[0], end: coveredThroughSeq },
      rawText: compactRawText,
      language: summarized.language,
      provider: summarized.provider,
      model: summarized.model,
      usage: summarized.usage ?? null,
      tokens: this._estimateTokens([{ type: 'text', text: compactRawText }]),
      updatedAt: new Date().toISOString(),
    };

    const payloadBytes = Buffer.byteLength(JSON.stringify(memoryPayload), 'utf8');
    if (payloadBytes > maxBytes) {
      const prevOv = this._oversizedRuns.get(sessionId);
      this._recordOversizedRun(sessionId, {
        count: (prevOv?.count ?? 0) + 1,
        lastMaxBytes: maxBytes,
        lastCoveredSeq: coveredThroughSeq,
      });
      this._log(
        'warn',
        `skipping oversized session memory for ${sessionId}: ${payloadBytes} bytes > max ${maxBytes} bytes`,
      );
      return { ok: false, reason: 'oversized', bytes: payloadBytes, maxBytes };
    }

    store.saveMemory(sessionId, memoryPayload, { maxBytes });
    this._oversizedRuns.delete(sessionId);
    return { ok: true, memory: memoryPayload };
  }
}
