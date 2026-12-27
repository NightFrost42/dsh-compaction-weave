// Normalize RPC snapshots and derive progress, telemetry and safe reports.
// This layer does not poll, render or mutate the host response.
// Only explicitly allowed fields may reach shareable diagnostics.

import { PRESSURE_BREAKER_ACTIONS, SESSION_MEMORY_MODES, AUDIT_COVERAGE_SCOPES, SUMMARY_REASONING_EFFORTS } from '../settings-schema.js';
import { formatTemplate, formatLocalShortTime, formatTokens, formatBytes, formatStreamMs } from './rpc.js';

export function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function nonNegativeInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function nullableNonNegativeInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export function clampPercent(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, Math.round(n)));
}

const SAFE_RETRY_CODE_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const RETRY_SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b|-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}/i;
const RETRY_SECRET_PREFIX_RE = /(?:^|[_.-])(?:sk-|gh[pousr]_|(?:AKIA|ASIA)[0-9A-Z]{4,})|-{5}BEGIN [A-Z0-9 _]*PRIVATE[_ ]KEY(?:-{5})?/i;
const GENERIC_RETRY_CODES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
  'ERROR',
  'UNKNOWN',
]);

function normalizeRetryReasonCode(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    !SAFE_RETRY_CODE_RE.test(trimmed) ||
    RETRY_SECRET_RE.test(trimmed) ||
    RETRY_SECRET_PREFIX_RE.test(trimmed) ||
    GENERIC_RETRY_CODES.has(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export const EMPTY_STATUS = Object.freeze({
  active: false,
  runId: null,
  seq: 0,
  sessionId: '',
  trigger: null,
  phase: 'idle',
  turn: null,
  startedAt: null,
  updatedAt: null,
  finishedAt: null,
  elapsedMs: 0,
  overallPercent: null,
  overallProcessedTokens: null,
  overallTotalTokens: null,
  overallProcessedNodes: null,
  overallTotalNodes: null,
  waveIndex: null,
  waveTotal: null,
  chunkIndex: null,
  chunkTotal: null,
  pageIndex: null,
  pageTotal: null,
  attempt: null,
  maxAttempts: null,
  retryReasonCode: null,
  auditFallbackCount: null,
  beforeTokens: null,
  currentTokens: null,
  targetTokens: null,
  maskedCount: 0,
  maskedTokensSaved: 0,
  auxInputTokens: null,
  auxReasoningTokens: null,
  auxCacheReadTokens: null,
  auxCacheWriteTokens: null,
  reinjectBytes: null,
  reinjectFiles: null,
  effectiveReinjectMaxBytes: null,
  summaryModel: null,
  cancellable: false,
  concurrency: null,
  activeWorkers: null,
  rateLimited: false,
  stream: null,
  messageKey: null,
  messageParams: null,
  message: null,
  error: null,
  bili: null,
  biliConflict: null,
  archiveWarning: null,
  backup: null,
  resumable: null,
  sessionMemory: null,
  slowCompactionNudge: null,
  breaker: null,
  stopped: false,
  breakerBypassed: false,
  pressureBreakerAction: 'confirm',
  lastFailureCode: null,
  lastDiagnosticId: null,
  lastDiagnosticPath: null,
  pluginVersion: null,
  engineActive: true,
  engineInactiveReason: null,
  canSkipOnce: false,
  skipOnceArmed: false,
  canResetWindow: false,
});

function normalizeError(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') return raw ? { code: null, message: raw } : null;
  if (typeof raw === 'object') {
    const message = typeof raw.message === 'string' ? raw.message : '';
    const code = typeof raw.code === 'string' && raw.code ? raw.code : null;
    if (!message && !code) return null;
    return { code, message: message || code };
  }
  return null;
}

function normalizeBili(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    detected: raw.detected === true,
    variant: typeof raw.variant === 'string' && raw.variant ? raw.variant : null,
    strategy:
      raw.strategy === 'fold-adopt' || raw.strategy === 'proxy-raw-rolling' || raw.strategy === 'local-repair'
        ? raw.strategy
        : null,
    surfaceNodeCount: nonNegativeInt(raw.surfaceNodeCount),
    estimatedSurfaceTokens: nonNegativeInt(raw.estimatedSurfaceTokens),
    foldBlockCount: nonNegativeInt(raw.foldBlockCount),
    biliToolCount: nonNegativeInt(raw.biliToolCount),
    hasBrokenToolPairing: raw.hasBrokenToolPairing === true,
    canConvert: raw.canConvert !== false,
    needsBackup: raw.needsBackup !== false,
    hasOpenTurn: raw.hasOpenTurn === true,
    reasons: Array.isArray(raw.reasons) ? raw.reasons.filter(r => typeof r === 'string') : [],
  };
}

export function normalizeBiliConflict(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.detected !== true) return null;
  const activePlugin = raw.activePlugin === true || raw.kind === 'active_plugin' || raw.kind === 'both';
  const proxyResidue = raw.proxyResidue === true || raw.kind === 'proxy_residue' || raw.kind === 'both';
  const kind = activePlugin && proxyResidue
    ? 'both'
    : activePlugin
      ? 'active_plugin'
      : proxyResidue
        ? 'proxy_residue'
        : (['active_plugin', 'proxy_residue', 'both'].includes(raw.kind) ? raw.kind : null);
  if (!kind) return null;
  const signals = Array.isArray(raw.signals)
    ? [...new Set(raw.signals.filter(s => typeof s === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(s)))].slice(0, 12)
    : [];
  return {
    detected: true,
    kind,
    activePlugin,
    proxyResidue,
    signals,
    restartRecommended: raw.restartRecommended !== false,
    lastSignalAt: typeof raw.lastSignalAt === 'string' && raw.lastSignalAt ? raw.lastSignalAt : null,
    lastSignalCode: typeof raw.lastSignalCode === 'string' && raw.lastSignalCode ? raw.lastSignalCode : null,
  };
}

function biliConflictChanged(a, b) {
  if (a === b) return false;
  if (!a || !b) return true;
  return (
    a.detected !== b.detected ||
    a.kind !== b.kind ||
    a.activePlugin !== b.activePlugin ||
    a.proxyResidue !== b.proxyResidue ||
    a.lastSignalAt !== b.lastSignalAt ||
    a.lastSignalCode !== b.lastSignalCode ||
    (Array.isArray(a.signals) ? a.signals.join(',') : '') !== (Array.isArray(b.signals) ? b.signals.join(',') : '')
  );
}

function normalizeArchiveWarning(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.warnExceeded !== true) return null;
  const totalBytes = nullableNonNegativeInt(raw.totalBytes);
  const warnBytes = nullableNonNegativeInt(raw.warnBytes);
  if (totalBytes === null || warnBytes === null || warnBytes <= 0 || totalBytes < warnBytes) return null;
  return {
    warnExceeded: true,
    totalBytes,
    warnBytes,
    legacyPlainSpanCount: nonNegativeInt(raw.legacyPlainSpanCount),
  };
}

function archiveWarningChanged(a, b) {
  if (a === b) return false;
  if (!a || !b) return true;
  return (
    a.warnExceeded !== b.warnExceeded ||
    a.totalBytes !== b.totalBytes ||
    a.warnBytes !== b.warnBytes ||
    a.legacyPlainSpanCount !== b.legacyPlainSpanCount
  );
}

export function normalizeArchiveStorage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const warnBytes = nullableNonNegativeInt(raw.warnBytes) ?? (512 * 1024 * 1024);
  const totalBytes = nonNegativeInt(raw.totalBytes);
  return {
    totalBytes,
    backupBytes: nonNegativeInt(raw.backupBytes),
    sessionCount: nonNegativeInt(raw.sessionCount),
    spanCount: nonNegativeInt(raw.spanCount),
    legacyPlainSpanCount: nonNegativeInt(raw.legacyPlainSpanCount),
    legacyPlainSpanBytes: nonNegativeInt(raw.legacyPlainSpanBytes),
    orphanProbeAvailable: raw.orphanProbeAvailable === true,
    orphanSessionCount: nonNegativeInt(raw.orphanSessionCount),
    orphanBytes: nonNegativeInt(raw.orphanBytes),
    ambiguousSessionCount: nonNegativeInt(raw.ambiguousSessionCount),
    warnBytes,
    warnExceeded: raw.warnExceeded === true || (warnBytes > 0 && totalBytes >= warnBytes),
  };
}

function normalizeBackupItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const backupId = typeof raw.backupId === 'string' && raw.backupId ? raw.backupId : null;
  if (!backupId) return null;
  return {
    backupId,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : null,
    bytes: nullableNonNegativeInt(raw.bytes),
    eventCount: nullableNonNegativeInt(raw.eventCount),
    surfaceNodeCount: nullableNonNegativeInt(raw.surfaceNodeCount),
    reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : null,
    isBaseline: raw.isBaseline === true,
    snapshotOnly: raw.snapshotOnly === true,
    backupPath: typeof raw.backupPath === 'string' && raw.backupPath ? raw.backupPath : null,
  };
}

function normalizeBackup(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pending = raw.pendingRestore && typeof raw.pendingRestore === 'object'
    ? {
        backupId: typeof raw.pendingRestore.backupId === 'string' ? raw.pendingRestore.backupId : '',
        backupPath: typeof raw.pendingRestore.backupPath === 'string' ? raw.pendingRestore.backupPath : null,
        targetPath: typeof raw.pendingRestore.targetPath === 'string' ? raw.pendingRestore.targetPath : null,
      }
    : null;
  const items = Array.isArray(raw.items)
    ? raw.items.map(normalizeBackupItem).filter(Boolean)
    : [];
  return {
    count: nonNegativeInt(raw.count),
    restoreUnsupported: raw.restoreUnsupported === true,
    originalBackupId: typeof raw.originalBackupId === 'string' && raw.originalBackupId ? raw.originalBackupId : null,
    latestBackupId: typeof raw.latestBackupId === 'string' && raw.latestBackupId ? raw.latestBackupId : null,
    backupPath: typeof raw.backupPath === 'string' && raw.backupPath ? raw.backupPath : null,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : null,
    pendingRestore: pending && pending.backupId ? pending : null,
    items,
  };
}

function normalizeStream(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    chunks: nonNegativeInt(raw.chunks),
    textChars: nonNegativeInt(raw.textChars),
    reasoningChars: nonNegativeInt(raw.reasoningChars),
    firstChunkMs: raw.firstChunkMs === null || raw.firstChunkMs === undefined ? null : nonNegativeInt(raw.firstChunkMs),
    idleMs: raw.idleMs === null || raw.idleMs === undefined ? null : nonNegativeInt(raw.idleMs),
  };
}

function normalizeResumable(raw, stopped) {
  if (!raw || typeof raw !== 'object') return null;
  const jobId = typeof raw.jobId === 'string' && raw.jobId ? raw.jobId : null;
  if (!jobId) return null;
  const status = typeof raw.status === 'string' && raw.status ? raw.status : null;
  if (status === 'running') return null;
  return {
    jobId,
    trigger: typeof raw.trigger === 'string' && raw.trigger ? raw.trigger : null,
    status,
    interruptReason: typeof raw.interruptReason === 'string' && raw.interruptReason ? raw.interruptReason : null,
    overallPercent: clampPercent(raw.overallPercent),
    completedChunks: nonNegativeInt(raw.completedChunks),
    remainingNodes: nonNegativeInt(raw.remainingNodes),
    remainingTokens: nullableNonNegativeInt(raw.remainingTokens),
    initialTotalTokens: nullableNonNegativeInt(raw.initialTotalTokens),
    completedTokens: nullableNonNegativeInt(raw.completedTokens),
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
      ? raw.updatedAt
      : (typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null),
    canAutoResume: !stopped && raw.canAutoResume === true,
    lastErrorCode: typeof raw.lastErrorCode === 'string' && raw.lastErrorCode ? raw.lastErrorCode : null,
    lastErrorMessage: typeof raw.lastErrorMessage === 'string' && raw.lastErrorMessage ? raw.lastErrorMessage : null,
    verificationState: raw.verificationState ?? null,
    sourceChanged: raw.sourceChanged === true,
    orphanedPending: raw.orphanedPending === true,
    discardOnly: raw.orphanedPending === true && raw.discardOnly !== false,
    seqRange:
      Array.isArray(raw.seqRange) &&
      raw.seqRange.length === 2 &&
      Number.isSafeInteger(raw.seqRange[0]) &&
      Number.isSafeInteger(raw.seqRange[1])
        ? [raw.seqRange[0], raw.seqRange[1]]
        : null,
  };
}

function normalizeBreaker(raw, root) {
  const hasObject = raw && typeof raw === 'object';
  const src = hasObject ? raw : root;
  const stopped = Boolean(hasObject ? src.stopped === true : root?.stopped === true);
  const failures = hasObject ? nonNegativeInt(src.failures) : nonNegativeInt(root?.failures);
  const breakerBypassed = Boolean(
    hasObject ? (src.breakerBypassed === true || root?.breakerBypassed === true) : root?.breakerBypassed === true,
  );
  const actionRaw = hasObject && PRESSURE_BREAKER_ACTIONS.includes(src.pressureBreakerAction)
    ? src.pressureBreakerAction
    : PRESSURE_BREAKER_ACTIONS.includes(root?.pressureBreakerAction)
      ? root.pressureBreakerAction
      : 'confirm';
  const lastFailureCode =
    typeof (hasObject ? src.lastFailureCode : undefined) === 'string' && src.lastFailureCode
      ? src.lastFailureCode
      : typeof root?.lastFailureCode === 'string' && root.lastFailureCode
        ? root.lastFailureCode
        : null;
  const lastDiagnosticId =
    typeof (hasObject ? src.lastDiagnosticId : undefined) === 'string' && src.lastDiagnosticId
      ? src.lastDiagnosticId
      : typeof root?.lastDiagnosticId === 'string' && root.lastDiagnosticId
        ? root.lastDiagnosticId
        : null;
  const lastDiagnosticPath =
    typeof (hasObject ? src.lastDiagnosticPath : undefined) === 'string' && src.lastDiagnosticPath
      ? src.lastDiagnosticPath
      : typeof root?.lastDiagnosticPath === 'string' && root.lastDiagnosticPath
        ? root.lastDiagnosticPath
        : null;
  const breaker = hasObject
    ? {
        stopped,
        failures,
        breakerBypassed,
        pressureBreakerAction: actionRaw,
        lastFailureCode,
        lastDiagnosticId,
        lastDiagnosticPath,
      }
    : null;
  return {
    breaker,
    stopped,
    breakerBypassed,
    pressureBreakerAction: actionRaw,
    lastFailureCode,
    lastDiagnosticId,
    lastDiagnosticPath,
  };
}

function normalizeSessionMemory(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = SESSION_MEMORY_MODES.includes(raw.mode)
    ? raw.mode
    : (raw.enabled === true ? 'continuous' : 'off');
  return {
    mode,
    enabled: mode !== 'off',
    ready: raw.ready === true,
    updating: raw.updating === true,
    coveredNodes: nonNegativeInt(raw.coveredNodes),
    coveredThroughSeq: nullableNonNegativeInt(raw.coveredThroughSeq),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null,
    callsUsed: nonNegativeInt(raw.callsUsed),
    totalCallsUsed: nonNegativeInt(raw.totalCallsUsed ?? raw.callsUsed),
    maxCalls: nonNegativeInt(raw.maxCalls),
  };
}

function normalizeSlowCompactionNudge(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const elapsedMs = nonNegativeInt(raw.elapsedMs);
  if (elapsedMs <= 12000) return null;
  const elapsedSec =
    typeof raw.elapsedSec === 'string' && raw.elapsedSec
      ? raw.elapsedSec
      : (elapsedMs >= 13000 ? String(Math.round(elapsedMs / 1000)) : (elapsedMs / 1000).toFixed(1));
  return { elapsedMs, elapsedSec };
}

export function normalizeStatus(value) {
  if (!value || typeof value !== 'object') return EMPTY_STATUS;
  const active = value.active === true;
  const rawPhase = typeof value.phase === 'string' && value.phase ? value.phase : (active ? 'summarizing' : 'idle');
  const br = normalizeBreaker(value.breaker, value);
  return {
    active,
    runId: typeof value.runId === 'string' && value.runId ? value.runId : null,
    seq: nonNegativeInt(value.seq),
    sessionId: typeof value.sessionId === 'string' ? value.sessionId : '',
    trigger: typeof value.trigger === 'string' && value.trigger ? value.trigger : null,
    phase: rawPhase,
    turn: value.turn === null || value.turn === undefined ? null : Number(value.turn),
    startedAt: typeof value.startedAt === 'number' && Number.isFinite(value.startedAt) ? value.startedAt : null,
    updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : null,
    finishedAt: typeof value.finishedAt === 'number' && Number.isFinite(value.finishedAt) ? value.finishedAt : null,
    elapsedMs: nonNegativeInt(value.elapsedMs),
    overallPercent: clampPercent(value.overallPercent),
    overallProcessedTokens: nullableNonNegativeInt(value.overallProcessedTokens),
    overallTotalTokens: nullableNonNegativeInt(value.overallTotalTokens),
    overallProcessedNodes: nullableNonNegativeInt(value.overallProcessedNodes),
    overallTotalNodes: nullableNonNegativeInt(value.overallTotalNodes),
    waveIndex: positiveInt(value.waveIndex),
    waveTotal: positiveInt(value.waveTotal),
    chunkIndex: positiveInt(value.chunkIndex),
    chunkTotal: positiveInt(value.chunkTotal),
    pageIndex: positiveInt(value.pageIndex),
    pageTotal: positiveInt(value.pageTotal),
    attempt: positiveInt(value.attempt),
    maxAttempts: positiveInt(value.maxAttempts),
    retryReasonCode: normalizeRetryReasonCode(value.retryReasonCode),
    auditFallbackCount: positiveInt(value.auditFallbackCount),
    beforeTokens: positiveInt(value.beforeTokens),
    currentTokens: positiveInt(value.currentTokens),
    targetTokens: positiveInt(value.targetTokens),
    maskedCount: nonNegativeInt(value.maskedCount),
    maskedTokensSaved: nonNegativeInt(value.maskedTokensSaved),
    auxInputTokens: nullableNonNegativeInt(value.auxInputTokens),
    auxReasoningTokens: nullableNonNegativeInt(value.auxReasoningTokens),
    auxCacheReadTokens: nullableNonNegativeInt(value.auxCacheReadTokens),
    auxCacheWriteTokens: nullableNonNegativeInt(value.auxCacheWriteTokens),
    reinjectBytes: nullableNonNegativeInt(value.reinjectBytes),
    reinjectFiles: nullableNonNegativeInt(value.reinjectFiles),
    effectiveReinjectMaxBytes: nullableNonNegativeInt(value.effectiveReinjectMaxBytes),
    summaryModel: typeof value.summaryModel === 'string' && value.summaryModel ? value.summaryModel : null,
    cancellable: Boolean(value.cancellable),
    concurrency: positiveInt(value.concurrency),
    activeWorkers: nullableNonNegativeInt(value.activeWorkers),
    rateLimited: Boolean(value.rateLimited),
    stream: normalizeStream(value.stream),
    messageKey: typeof value.messageKey === 'string' && value.messageKey ? value.messageKey : null,
    messageParams: value.messageParams && typeof value.messageParams === 'object' ? value.messageParams : null,
    message: typeof value.message === 'string' && value.message ? value.message : null,
    error: normalizeError(value.error),
    bili: normalizeBili(value.bili),
    biliConflict: normalizeBiliConflict(value.biliConflict),
    archiveWarning: normalizeArchiveWarning(value.archiveWarning),
    backup: normalizeBackup(value.backup),
    resumable: normalizeResumable(value.resumable, br.stopped),
    sessionMemory: normalizeSessionMemory(value.sessionMemory),
    slowCompactionNudge: normalizeSlowCompactionNudge(value.slowCompactionNudge),
    breaker: br.breaker,
    stopped: br.stopped,
    breakerBypassed: br.breakerBypassed,
    pressureBreakerAction: br.pressureBreakerAction,
    lastFailureCode: br.lastFailureCode,
    lastDiagnosticId: br.lastDiagnosticId,
    lastDiagnosticPath: br.lastDiagnosticPath,
    pluginVersion: typeof value.pluginVersion === 'string' && value.pluginVersion ? value.pluginVersion : null,
    engineActive: value.engineActive === false ? false : true,
    engineInactiveReason:
      typeof value.engineInactiveReason === 'string' && value.engineInactiveReason
        ? value.engineInactiveReason
        : null,
    canSkipOnce: value.canSkipOnce === true,
    skipOnceArmed: value.skipOnceArmed === true,
    canResetWindow: value.canResetWindow === true,
  };
}

function sessionMemoryChanged(a, b) {
  if (a === b) return false;
  if (!a || !b) return true;
  return (
    a.mode !== b.mode ||
    a.enabled !== b.enabled ||
    a.ready !== b.ready ||
    a.updating !== b.updating ||
    a.coveredNodes !== b.coveredNodes ||
    a.coveredThroughSeq !== b.coveredThroughSeq ||
    a.updatedAt !== b.updatedAt ||
    a.callsUsed !== b.callsUsed ||
    a.totalCallsUsed !== b.totalCallsUsed ||
    a.maxCalls !== b.maxCalls
  );
}

function slowNudgeChanged(a, b) {
  if (a === b) return false;
  if (!a || !b) return true;
  return a.elapsedMs !== b.elapsedMs || a.elapsedSec !== b.elapsedSec;
}

function resumableChanged(a, b) {
  if (a === b) return false;
  if (!a || !b) return true;
  return (
    a.jobId !== b.jobId ||
    a.trigger !== b.trigger ||
    a.status !== b.status ||
    a.interruptReason !== b.interruptReason ||
    a.overallPercent !== b.overallPercent ||
    a.completedChunks !== b.completedChunks ||
    a.remainingNodes !== b.remainingNodes ||
    a.remainingTokens !== b.remainingTokens ||
    a.initialTotalTokens !== b.initialTotalTokens ||
    a.completedTokens !== b.completedTokens ||
    a.updatedAt !== b.updatedAt ||
    a.canAutoResume !== b.canAutoResume ||
    a.lastErrorCode !== b.lastErrorCode ||
    a.lastErrorMessage !== b.lastErrorMessage ||
    a.verificationState !== b.verificationState ||
    a.sourceChanged !== b.sourceChanged ||
    a.orphanedPending !== b.orphanedPending ||
    a.discardOnly !== b.discardOnly ||
    (a.seqRange?.[0] ?? null) !== (b.seqRange?.[0] ?? null) ||
    (a.seqRange?.[1] ?? null) !== (b.seqRange?.[1] ?? null)
  );
}

function backupItemsChanged(aItems, bItems) {
  const listA = Array.isArray(aItems) ? aItems : [];
  const listB = Array.isArray(bItems) ? bItems : [];
  if (listA.length !== listB.length) return true;
  for (let i = 0; i < listA.length; i += 1) {
    const x = listA[i];
    const y = listB[i];
    if (
      x.backupId !== y.backupId ||
      x.isBaseline !== y.isBaseline ||
      x.snapshotOnly !== y.snapshotOnly ||
      x.surfaceNodeCount !== y.surfaceNodeCount ||
      x.eventCount !== y.eventCount ||
      x.backupPath !== y.backupPath ||
      x.createdAt !== y.createdAt
    ) {
      return true;
    }
  }
  return false;
}

function messageParamsChanged(a, b) {
  if (a === b) return false;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return true;
  for (const k of aKeys) {
    if (!Object.hasOwn(b, k) || a[k] !== b[k]) return true;
  }
  return false;
}

export function statusChanged(a, b) {
  if (
    a.active !== b.active ||
    a.phase !== b.phase ||
    a.runId !== b.runId ||
    a.seq !== b.seq ||
    a.trigger !== b.trigger ||
    a.engineActive !== b.engineActive ||
    a.engineInactiveReason !== b.engineInactiveReason
  ) return true;
  if (a.active && Math.floor(a.elapsedMs / 500) !== Math.floor(b.elapsedMs / 500)) return true;
  if (
    a.overallPercent !== b.overallPercent ||
    a.overallProcessedTokens !== b.overallProcessedTokens ||
    a.overallTotalTokens !== b.overallTotalTokens ||
    a.overallProcessedNodes !== b.overallProcessedNodes ||
    a.overallTotalNodes !== b.overallTotalNodes ||
    a.waveIndex !== b.waveIndex || a.waveTotal !== b.waveTotal ||
    a.chunkIndex !== b.chunkIndex || a.chunkTotal !== b.chunkTotal ||
    a.pageIndex !== b.pageIndex || a.pageTotal !== b.pageTotal ||
    a.attempt !== b.attempt || a.maxAttempts !== b.maxAttempts ||
    a.retryReasonCode !== b.retryReasonCode ||
    a.auditFallbackCount !== b.auditFallbackCount ||
    a.beforeTokens !== b.beforeTokens || a.currentTokens !== b.currentTokens || a.targetTokens !== b.targetTokens ||
    a.maskedCount !== b.maskedCount || a.maskedTokensSaved !== b.maskedTokensSaved ||
    a.auxInputTokens !== b.auxInputTokens || a.auxReasoningTokens !== b.auxReasoningTokens ||
    a.auxCacheReadTokens !== b.auxCacheReadTokens || a.auxCacheWriteTokens !== b.auxCacheWriteTokens ||
    a.reinjectBytes !== b.reinjectBytes || a.reinjectFiles !== b.reinjectFiles ||
    a.effectiveReinjectMaxBytes !== b.effectiveReinjectMaxBytes ||
    a.summaryModel !== b.summaryModel ||
    a.messageKey !== b.messageKey ||
    messageParamsChanged(a.messageParams, b.messageParams) ||
    a.message !== b.message ||
    a.cancellable !== b.cancellable ||
    a.concurrency !== b.concurrency ||
    a.activeWorkers !== b.activeWorkers ||
    a.rateLimited !== b.rateLimited ||
    a.finishedAt !== b.finishedAt
  ) return true;
  if ((a.stream?.chunks ?? -1) !== (b.stream?.chunks ?? -1) ||
      (a.stream?.textChars ?? -1) !== (b.stream?.textChars ?? -1) ||
      (a.stream?.reasoningChars ?? -1) !== (b.stream?.reasoningChars ?? -1) ||
      (a.stream?.firstChunkMs ?? -1) !== (b.stream?.firstChunkMs ?? -1) ||
      (a.stream?.idleMs ?? -1) !== (b.stream?.idleMs ?? -1)) return true;
  if ((a.error?.code ?? null) !== (b.error?.code ?? null) || (a.error?.message ?? null) !== (b.error?.message ?? null)) return true;
  if (resumableChanged(a.resumable, b.resumable)) return true;
  if (sessionMemoryChanged(a.sessionMemory, b.sessionMemory)) return true;
  if (slowNudgeChanged(a.slowCompactionNudge, b.slowCompactionNudge)) return true;
  if (biliConflictChanged(a.biliConflict, b.biliConflict)) return true;
  if (archiveWarningChanged(a.archiveWarning, b.archiveWarning)) return true;
  if (
    (a.bili?.detected ?? false) !== (b.bili?.detected ?? false) ||
    (a.bili?.variant ?? null) !== (b.bili?.variant ?? null) ||
    (a.bili?.strategy ?? null) !== (b.bili?.strategy ?? null) ||
    (a.bili?.surfaceNodeCount ?? 0) !== (b.bili?.surfaceNodeCount ?? 0) ||
    (a.bili?.estimatedSurfaceTokens ?? 0) !== (b.bili?.estimatedSurfaceTokens ?? 0) ||
    (a.bili?.foldBlockCount ?? 0) !== (b.bili?.foldBlockCount ?? 0) ||
    (a.bili?.biliToolCount ?? 0) !== (b.bili?.biliToolCount ?? 0) ||
    (a.bili?.hasBrokenToolPairing ?? false) !== (b.bili?.hasBrokenToolPairing ?? false) ||
    (a.bili?.canConvert ?? true) !== (b.bili?.canConvert ?? true) ||
    (a.bili?.hasOpenTurn ?? false) !== (b.bili?.hasOpenTurn ?? false)
  ) return true;
  if (
    (a.backup?.count ?? 0) !== (b.backup?.count ?? 0) ||
    a.backup?.restoreUnsupported !== b.backup?.restoreUnsupported ||
    (a.backup?.originalBackupId ?? null) !== (b.backup?.originalBackupId ?? null) ||
    (a.backup?.latestBackupId ?? null) !== (b.backup?.latestBackupId ?? null) ||
    (a.backup?.backupPath ?? null) !== (b.backup?.backupPath ?? null) ||
    (a.backup?.pendingRestore?.backupId ?? null) !== (b.backup?.pendingRestore?.backupId ?? null) ||
    backupItemsChanged(a.backup?.items, b.backup?.items)
  ) return true;
  if (
    a.stopped !== b.stopped ||
    a.breakerBypassed !== b.breakerBypassed ||
    a.pressureBreakerAction !== b.pressureBreakerAction ||
    a.lastFailureCode !== b.lastFailureCode ||
    a.lastDiagnosticId !== b.lastDiagnosticId ||
    a.lastDiagnosticPath !== b.lastDiagnosticPath ||
    a.pluginVersion !== b.pluginVersion ||
    a.engineActive !== b.engineActive ||
    a.canSkipOnce !== b.canSkipOnce ||
    a.skipOnceArmed !== b.skipOnceArmed ||
    a.canResetWindow !== b.canResetWindow ||
    (a.breaker?.failures ?? 0) !== (b.breaker?.failures ?? 0)
  ) return true;
  return false;
}

function computeProgressPercent(status) {
  if (status.phase === 'done') return 100;
  if (typeof status.overallPercent === 'number' && Number.isFinite(status.overallPercent)) {
    return Math.min(100, Math.max(0, Math.round(status.overallPercent)));
  }
  if (status.pageTotal && status.pageIndex) {
    return Math.min(98, Math.max(4, Math.round(((status.pageIndex - 0.5) / status.pageTotal) * 100)));
  }
  if (status.chunkTotal && status.chunkIndex) {
    return Math.min(98, Math.max(4, Math.round(((status.chunkIndex - 0.5) / status.chunkTotal) * 100)));
  }
  if (status.waveTotal && status.waveIndex) {
    return Math.min(98, Math.max(4, Math.round(((status.waveIndex - 0.5) / status.waveTotal) * 100)));
  }
  return null;
}

export function phaseLabelFor(tr, phase) {
  const key = `phase_${phase}`;
  const translated = tr(key);
  if (translated && translated !== key) return translated;
  return tr('compressing');
}

function variantLabelFor(tr, variant) {
  if (variant === 'ranxianglei-authored-checkpoint') return tr('biliVariantAuthored');
  if (variant === 'ranxianglei-proxy-raw') return tr('biliVariantRaw');
  if (variant === 'billion-context-dsh') return tr('biliVariantDsh');
  if (variant === 'mixed') return tr('biliVariantMixed');
  return variant || '';
}

export function formatBackupOptionLabel(tr, item, originalBackupId) {
  const isOriginal = item.isBaseline === true || (Boolean(originalBackupId) && item.backupId === originalBackupId);
  const parts = [isOriginal ? tr('backupOriginalLabel') : tr('backupSnapshotLabel')];
  const count = item.surfaceNodeCount !== null && item.surfaceNodeCount > 0
    ? item.surfaceNodeCount
    : (item.eventCount !== null && item.eventCount > 0 ? item.eventCount : null);
  if (count !== null) {
    parts.push(formatTemplate(tr('backupNodeCount'), { count }));
  }
  const localTime = formatLocalShortTime(item.createdAt);
  if (localTime) {
    parts.push(localTime);
  } else {
    parts.push(item.backupId.slice(-8));
  }
  return parts.join(' · ');
}

const RETRY_REASON_KEYS = Object.freeze({
  CONSTRAINT_LOST: 'retryReason_CONSTRAINT_LOST',
  CONSTRAINT_POLARITY_LOST: 'retryReason_CONSTRAINT_POLARITY_LOST',
  SUMMARY_NOT_SMALLER: 'retryReason_SUMMARY_NOT_SMALLER',
  SUMMARY_STRUCTURE_INVALID: 'retryReason_SUMMARY_STRUCTURE_INVALID',
  CONTINUATION_STRUCTURE: 'retryReason_CONTINUATION_STRUCTURE',
  PROGRESS_FACT_CONFLICT: 'retryReason_PROGRESS_FACT_CONFLICT',
  RETIRED_MEMORY_REINTRODUCED: 'retryReason_RETIRED_MEMORY_REINTRODUCED',
  EMPTY_SUMMARY: 'retryReason_EMPTY_SUMMARY',
  MAX_TOKENS: 'retryReason_MAX_TOKENS',
  SUMMARY_TIMEOUT: 'retryReason_SUMMARY_TIMEOUT',
  RATE_LIMITED: 'retryReason_RATE_LIMITED',
  CONTEXT_WINDOW_EXCEEDED: 'retryReason_CONTEXT_WINDOW_EXCEEDED',
  SUMMARY_FOREIGN_BILI_FORMAT: 'retryReason_SUMMARY_FOREIGN_BILI_FORMAT',
  BILI_PROXY_CONFLICT: 'retryReason_BILI_PROXY_CONFLICT',
  BILI_COEXISTENCE_CONFLICT: 'retryReason_BILI_COEXISTENCE_CONFLICT',
});

export function biliConflictTitleKey(kind) {
  if (kind === 'both') return 'biliConflictTitleBoth';
  if (kind === 'proxy_residue') return 'biliConflictTitleProxy';
  return 'biliConflictTitleActive';
}

function retryReasonLabelFor(tr, code) {
  if (!code) return null;
  const key = Object.prototype.hasOwnProperty.call(RETRY_REASON_KEYS, code)
    ? RETRY_REASON_KEYS[code]
    : null;
  if (key) return tr(key);
  return formatTemplate(tr('retryReasonGeneric'), { code });
}

function buildAuxAndReinjectTelemetry(tr, status) {
  const items = [];
  const totalAuxIn =
    (status.auxInputTokens ?? 0) +
    (status.auxCacheReadTokens ?? 0) +
    (status.auxCacheWriteTokens ?? 0);
  if (status.auxCacheReadTokens > 0 && totalAuxIn > 0) {
    const pct = clampPercent((status.auxCacheReadTokens / totalAuxIn) * 100);
    items.push(formatTemplate(tr('auxCacheHit'), { pct }));
  }
  if (status.auxReasoningTokens > 0) {
    items.push(formatTemplate(tr('auxReasoning'), { tokens: formatTokens(status.auxReasoningTokens) }));
  }
  if (status.reinjectBytes > 0) {
    items.push(formatTemplate(tr('reinjectedFiles'), {
      files: status.reinjectFiles ?? 0,
      bytes: formatBytes(status.reinjectBytes),
    }));
  }
  return items;
}

export function buildSettledTelemetryItems(tr, status) {
  const items = [];
  if (status.auditFallbackCount && status.auditFallbackCount > 0) {
    items.push(formatTemplate(tr('auditFallbackNotice'), { count: status.auditFallbackCount }));
  }
  if (status.maskedCount > 0) {
    items.push(
      status.maskedTokensSaved > 0
        ? formatTemplate(tr('maskedSaved'), { count: status.maskedCount, saved: formatTokens(status.maskedTokensSaved) })
        : formatTemplate(tr('maskedCount'), { count: status.maskedCount }),
    );
  }
  items.push(...buildAuxAndReinjectTelemetry(tr, status));
  return items;
}

export function buildTelemetryItems(tr, status) {
  const items = [];
  if (status.overallTotalTokens && status.overallTotalTokens > 0) {
    items.push(formatTemplate(tr('overallTokensProgress'), {
      processed: formatTokens(status.overallProcessedTokens ?? 0),
      total: formatTokens(status.overallTotalTokens),
    }));
  } else if (status.overallTotalNodes && status.overallTotalNodes > 0) {
    items.push(formatTemplate(tr('overallNodesProgress'), {
      processed: status.overallProcessedNodes ?? 0,
      total: status.overallTotalNodes,
    }));
  }
  if (status.waveIndex) {
    items.push(
      status.waveTotal
        ? formatTemplate(tr('waveTotalProgress'), { index: status.waveIndex, total: status.waveTotal })
        : formatTemplate(tr('waveProgress'), { index: status.waveIndex }),
    );
  }
  if (status.chunkIndex) {
    items.push(
      status.chunkTotal
        ? formatTemplate(tr('chunkTotalProgress'), { index: status.chunkIndex, total: status.chunkTotal })
        : formatTemplate(tr('chunkProgress'), { index: status.chunkIndex }),
    );
  }
  if (status.pageIndex) {
    items.push(
      status.pageTotal
        ? formatTemplate(tr('pageTotalProgress'), { index: status.pageIndex, total: status.pageTotal })
        : formatTemplate(tr('pageProgress'), { index: status.pageIndex }),
    );
  }
  if (status.attempt && (status.attempt > 1 || (status.maxAttempts && status.maxAttempts > 1))) {
    items.push(formatTemplate(tr('attemptProgress'), {
      attempt: status.attempt,
      max: status.maxAttempts ?? status.attempt,
    }));
  }
  if (status.retryReasonCode) {
    const reasonLabel = retryReasonLabelFor(tr, status.retryReasonCode);
    if (reasonLabel) items.push(reasonLabel);
  }
  if (status.auditFallbackCount && status.auditFallbackCount > 0) {
    items.push(formatTemplate(tr('auditFallbackNotice'), { count: status.auditFallbackCount }));
  }
  if (status.beforeTokens) {
    const before = formatTokens(status.beforeTokens);
    const current = status.currentTokens ? formatTokens(status.currentTokens) : '';
    let tok = current && status.currentTokens !== status.beforeTokens
      ? formatTemplate(tr('tokenDelta'), { before, current })
      : formatTemplate(tr('tokenSingle'), { before });
    if (status.targetTokens) {
      tok += ` / ${formatTemplate(tr('tokenTarget'), { target: formatTokens(status.targetTokens) })}`;
    }
    items.push(tok);
  }
  if (status.maskedCount > 0) {
    items.push(
      status.maskedTokensSaved > 0
        ? formatTemplate(tr('maskedSaved'), { count: status.maskedCount, saved: formatTokens(status.maskedTokensSaved) })
        : formatTemplate(tr('maskedCount'), { count: status.maskedCount }),
    );
  }
  items.push(...buildAuxAndReinjectTelemetry(tr, status));
  if (status.stream) {
    const chars = status.stream.textChars + status.stream.reasoningChars;
    if (chars > 0) {
      items.push(formatTemplate(tr('streamReceiving'), { chars }));
    } else if (status.stream.chunks > 0) {
      items.push(formatTemplate(tr('streamChunks'), { chunks: status.stream.chunks }));
    } else {
      items.push(tr('streamWaiting'));
    }
    if (status.stream.firstChunkMs !== null && status.stream.firstChunkMs > 0) {
      items.push(formatTemplate(tr('streamFirstChunk'), { ms: formatStreamMs(status.stream.firstChunkMs) }));
    }
    if (status.stream.idleMs !== null && status.stream.idleMs >= 3000) {
      items.push(formatTemplate(tr('streamIdle'), { ms: formatStreamMs(status.stream.idleMs) }));
    }
  }
  return items;
}

export function buildBiliSummary(tr, bili) {
  const parts = [];
  const variant = variantLabelFor(tr, bili.variant);
  if (variant) parts.push(variant);
  if (bili.foldBlockCount > 0) parts.push(formatTemplate(tr('biliFoldBlocks'), { count: bili.foldBlockCount }));
  if (bili.biliToolCount > 0) parts.push(formatTemplate(tr('biliToolCalls'), { count: bili.biliToolCount }));
  if (bili.hasBrokenToolPairing) parts.push(tr('biliBrokenPairing'));
  return parts.join(' · ');
}

function formatBiliApproxTokens(tokens) {
  const n = Math.max(0, Math.round(Number(tokens) || 0));
  if (n >= 1000) return `${Math.max(1, Math.round(n / 1000))}k tok`;
  return `${n} tok`;
}

export function buildBiliPreflightSummary(tr, bili) {
  if (!bili || !bili.strategy) return '';
  const parts = [];
  if (bili.strategy === 'fold-adopt') {
    parts.push(tr('biliPreflightFoldAdopt'));
  } else if (bili.strategy === 'local-repair') {
    parts.push(tr('biliPreflightLocalRepair'));
  } else if (bili.strategy === 'proxy-raw-rolling') {
    parts.push(formatTemplate(tr('biliPreflightRolling'), {
      nodes: bili.surfaceNodeCount ?? 0,
      tokens: formatBiliApproxTokens(bili.estimatedSurfaceTokens ?? 0),
    }));
  }
  if ((bili.surfaceNodeCount ?? 0) >= 1000 || (bili.estimatedSurfaceTokens ?? 0) >= 100000) {
    parts.push(tr('biliPreflightLargeSession'));
  }
  return parts.join(' · ');
}

function resolveBackupView({
  status, isActive, showServerTerminal, showBiliRow, showResumeRow,
  migrationReceipt, restoreResult, selectedBackupId, dismissedBackupKey,
}) {
  const { backup, resumable } = status;
  const pendingRestore = backup?.pendingRestore
    ?? (restoreResult?.requiresReopen ? restoreResult : null);
  const showRestoredBanner = !pendingRestore && restoreResult !== null && restoreResult.status === 'restored';

  const backupItems = Array.isArray(backup?.items) ? backup.items : [];
  const serverDefaultBackupId = backup?.originalBackupId ?? backup?.latestBackupId ?? null;
  const defaultBackupId = serverDefaultBackupId ?? migrationReceipt?.backupId ?? null;
  // Dismissing also drops the local receipt. Keep the same key while the server backup set is unchanged.
  const backupReceiptKey = defaultBackupId
    ? `${backup?.count ?? 1}:${backup?.originalBackupId ?? ''}:${backup?.latestBackupId ?? ''}:${serverDefaultBackupId ? '' : defaultBackupId}`
    : '';
  const backupNotDismissed = backupReceiptKey !== '' && dismissedBackupKey !== backupReceiptKey;
  const hasBackupContext = Boolean(
    defaultBackupId &&
    backupNotDismissed &&
    (
      migrationReceipt?.backupId ||
      (status.trigger === 'migration' && (isActive || showServerTerminal)) ||
      ((showBiliRow || (showResumeRow && resumable?.trigger === 'migration')) && serverDefaultBackupId) ||
      backupItems.length > 1
    ),
  );
  const validSelectedBackup =
    selectedBackupId &&
    (
      backupItems.some(item => item.backupId === selectedBackupId) ||
      selectedBackupId === backup?.originalBackupId ||
      selectedBackupId === backup?.latestBackupId ||
      selectedBackupId === migrationReceipt?.backupId
    )
      ? selectedBackupId
      : null;
  const effectiveBackupId = hasBackupContext ? (validSelectedBackup ?? defaultBackupId) : null;
  const selectedBackupItem = effectiveBackupId
    ? backupItems.find(item => item.backupId === effectiveBackupId) ?? null
    : null;
  const effectiveBackupPath =
    selectedBackupItem?.backupPath
    ?? (effectiveBackupId && (effectiveBackupId === backup?.originalBackupId || effectiveBackupId === backup?.latestBackupId) ? backup?.backupPath : null)
    ?? (effectiveBackupId && effectiveBackupId === migrationReceipt?.backupId ? migrationReceipt?.backupPath : null)
    ?? backup?.backupPath
    ?? migrationReceipt?.backupPath
    ?? null;
  const showBackupRow = Boolean(pendingRestore || showRestoredBanner || effectiveBackupId);
  return {
    pendingRestore, showRestoredBanner, backupItems, backupReceiptKey,
    effectiveBackupId, effectiveBackupPath, showBackupRow,
  };
}

function resolveProgressPhase(status, actionBusy) {
  if (status.active) return status.phase;
  if (actionBusy === 'migrating') return 'backing_up';
  if (actionBusy === 'restoring') return 'restoring';
  if (actionBusy === 'resuming') return status.resumable?.trigger === 'migration' ? 'migrating' : 'continuing';
  return status.phase;
}

function resolveProgressAttribute(view) {
  if (view.isActive) return view.activePhase;
  if (view.showBreakerRow) return view.isBypassedActive ? 'breaker-bypassed' : 'breaker-blocked';
  if (view.showResumeRow) return 'resumable';
  if (view.showBiliRow) return 'bili-detected';
  if (view.showBiliConflict) return 'bili-conflict';
  if (view.showArchiveWarning) return 'archive-warning';
  if (view.hasSettledTelemetry && !view.terminalKey) return 'telemetry';
  return view.activePhase;
}

/** Derive visible rows without changing the normalized session snapshot. */
export function deriveProgressCardView({
  status,
  actionBusy,
  actionError,
  dismissedKey,
  dismissedBackupKey,
  biliCompatDismissed = false,
  biliModalDismissedKey,
  archiveWarnDismissedKey,
  slowNudgeDismissed,
  migrationReceipt,
  restoreResult,
  selectedBackupId,
}) {
  const bili = status.bili;
  const backup = status.backup;
  const resumable = status.resumable;
  const isActive =
    status.active === true ||
    (actionBusy !== null && actionBusy !== 'discarding' && actionBusy !== 'bypassing' && actionBusy !== 'enabling-jit' && actionBusy !== 'skipping-once');
  const pressureBreakerAction = status.pressureBreakerAction || 'confirm';
  const isBypassedActive =
    pressureBreakerAction === 'degrade' ||
    (pressureBreakerAction === 'confirm' && status.breakerBypassed === true);
  const showBreakerRow = !isActive && status.stopped === true;
  const showResumeRow = !isActive && resumable !== null;
  // STRICT visibility gate: bili conversion UI renders ONLY when detected === true,
  // is not dismissed for this session, and is suppressed when a resumable migration checkpoint is already shown.
  const showBiliRow =
    bili?.detected === true &&
    !biliCompatDismissed &&
    !(showResumeRow && resumable?.trigger === 'migration');

  const terminalKey = !isActive && (status.phase === 'done' || status.phase === 'error')
    ? `${status.runId ?? ''}:${status.phase}:${status.finishedAt ?? status.seq}`
    : '';
  // Restore has its own armed/restored receipt. A saved migration still
  // needs work even if an older server reported the skipped run as done.
  const hideDone = status.phase === 'done' && (
    status.trigger === 'restore' ||
    (status.trigger === 'migration' && (resumable?.trigger === 'migration' || bili?.detected === true))
  );
  const showServerTerminal = terminalKey !== '' && dismissedKey !== terminalKey && !hideDone;
  const showTerminalRow = showServerTerminal || actionError !== null;
  const showEngineInactiveRow =
    status.engineActive === false && status.engineInactiveReason !== 'preset-owns-engine';
  const hasSettledTelemetry = Boolean(
    !isActive &&
    (!terminalKey || showServerTerminal) &&
    (
      (status.auxCacheReadTokens ?? 0) > 0 ||
      (status.auxReasoningTokens ?? 0) > 0 ||
      (status.reinjectBytes ?? 0) > 0 ||
      (status.maskedCount ?? 0) > 0 ||
      (status.auditFallbackCount ?? 0) > 0
    ),
  );

  const biliConflict = status.biliConflict;
  const showBiliConflict = biliConflict?.detected === true;
  const biliConflictKey = showBiliConflict
    ? `${biliConflict.kind}:${Array.isArray(biliConflict.signals) ? biliConflict.signals.join(',') : ''}:${biliConflict.lastSignalAt ?? ''}`
    : '';
  const showBiliConflictModal = showBiliConflict && biliModalDismissedKey !== biliConflictKey;

  const archiveWarning = status.archiveWarning;
  const archiveWarnKey = archiveWarning
    ? `${archiveWarning.totalBytes}:${archiveWarning.warnBytes}:${archiveWarning.legacyPlainSpanCount}`
    : '';
  const showArchiveWarning = Boolean(archiveWarning && archiveWarnDismissedKey !== archiveWarnKey);

  const sessionMemory = status.sessionMemory;
  const showSessionMemoryRow = Boolean(
    sessionMemory?.enabled &&
    (sessionMemory.updating || sessionMemory.ready || (sessionMemory.callsUsed ?? 0) > 0),
  );
  const slowNudge = status.slowCompactionNudge;
  const showSlowNudgeRow = Boolean(slowNudge && !slowNudgeDismissed && (sessionMemory?.mode ?? 'off') === 'off');

  const view = {
    bili,
    backup,
    resumable,
    isActive,
    pressureBreakerAction,
    isBypassedActive,
    showBreakerRow,
    showResumeRow,
    showBiliRow,
    terminalKey,
    showServerTerminal,
    showTerminalRow,
    showEngineInactiveRow,
    ...resolveBackupView({
      status, isActive, showServerTerminal, showBiliRow, showResumeRow,
      migrationReceipt, restoreResult, selectedBackupId, dismissedBackupKey,
    }),
    hasSettledTelemetry,
    biliConflict,
    showBiliConflict,
    biliConflictKey,
    showBiliConflictModal,
    archiveWarning,
    archiveWarnKey,
    showArchiveWarning,
    showSessionMemoryRow,
    sessionMemory,
    slowNudge,
    showSlowNudgeRow,
    activePhase: resolveProgressPhase(status, actionBusy),
    progressPercent: status.active ? computeProgressPercent(status) : null,
    indeterminateStep: Math.floor((status.elapsedMs || 0) / 500) % 4,
  };
  return { ...view, progressAttr: resolveProgressAttribute(view) };
}

// Only copy this small, validated host summary. The full settings response
// can contain provider names, model routes, paths and session information.
export function normalizeRuntimeInfo(raw) {
  if (raw?.scope !== 'host' || !Number.isSafeInteger(raw.engineCount) || raw.engineCount < 0 ||
      !Number.isSafeInteger(raw.unknownEngineCount) || raw.unknownEngineCount < 0 ||
      raw.unknownEngineCount > raw.engineCount || !Array.isArray(raw.engineVersions)) return null;
  const version = value => typeof value === 'string' && value.length <= 64 &&
    /^\d+\.\d+\.\d+(?:-[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/.test(value) ? value : null;
  const versions = raw.engineVersions.map(version);
  if (versions.length > raw.engineCount || versions.includes(null)) return null;
  return {
    scope: 'host', pluginVersion: version(raw.pluginVersion), installedVersion: version(raw.installedVersion),
    engineCount: raw.engineCount, engineVersions: versions, unknownEngineCount: raw.unknownEngineCount,
  };
}

// Build both the visible summary and the shareable report from a closed schema.
// Never spread an RPC response into clipboard data.
export const runtimeFields = [
  ['summaryRoute', 'runtimeRoute', ['configured', 'session']],
  ['auto', 'runtimeAuto', 'boolean'], ['thresholdRatio', 'trigger', 'percent'],
  ['minimumReductionRatio', 'minimumReduction', 'percent'], ['maxTokens', 'maxTokens'],
  ['summaryConcurrency', 'summaryConcurrency'], ['summaryRetryCount', 'retryCount'],
  ['summaryTimeoutMs', 'summaryTimeout', 'seconds'], ['idleCompactionMinutes', 'runtimeIdle'],
  ['sessionMemoryMode', 'sessionMemoryMode', SESSION_MEMORY_MODES],
  ['sessionMemoryMaxCallsPerSession', 'sessionMemoryMaxCalls'],
  ['cachePreservePrefix', 'cachePreservePrefix', 'boolean'],
  ['auditCoverageScope', 'auditCoverageScope', AUDIT_COVERAGE_SCOPES],
  ['pressureBreakerAction', 'pressureBreakerAction', PRESSURE_BREAKER_ACTIONS],
  ['largeWindowSoftCapTokens', 'softCapLabel'],
  ['windowFallback', 'runtimeWindow'], ['summaryReasoningEffort', 'summaryReasoningEffort', SUMMARY_REASONING_EFFORTS],
];

export function shareableSessionReport(status) {
  const job = status.resumable;
  const knownCodes = [
    'SUMMARY_TIMEOUT', 'SUMMARY_EMPTY', 'SUMMARY_ALL_FAILED', 'SUMMARY_TRUNCATED',
    'SUMMARY_STRUCTURE_INVALID', 'QUOTA', 'ACCOUNT_QUOTA', 'INSUFFICIENT_QUOTA',
    'PAYMENT_REQUIRED', 'RATE_LIMIT', 'RATE_LIMITED', 'RATE_LIMIT_EXCEEDED',
    'TOO_MANY_REQUESTS', 'ABORTED', 'RECOVERY_REQUIRED', 'COMPACTION_STOPPED', 'RESUME_NO_PROGRESS',
    'CONSTRAINT_LOST', 'CONSTRAINT_POLARITY_LOST', 'INVALID_SAVED_SETTINGS',
    'BILI_MIGRATION_FAILED', 'CONTINUATION_CALL_BUDGET', 'CONTINUATION_TOO_LARGE',
    'CONTINUATION_NOT_SMALLER', 'COMPACTION_INVALID_BUDGET', 'COMPACTION_RETAIN_EXCEEDS_THRESHOLD',
    'ECONNRESET', 'ENOSPC', 'EIO', 'ETIMEDOUT',
  ];
  // Error strings, arbitrary codes, timestamps, diagnostic IDs and paths
  // belong only in the user's local troubleshooting view.
  return {
    scope: 'session',
    pluginVersion: releaseNumber(status.pluginVersion),
    stopped: status.stopped === true,
    lastFailureCode: knownCodes.includes(status.lastFailureCode) ? status.lastFailureCode : null,
    currentErrorCode: knownCodes.includes(status.error?.code) ? status.error.code : null,
    rateLimited: status.rateLimited === true,
    resume: job ? {
      migration: job.trigger === 'migration', completedChunks: job.completedChunks,
      remainingNodes: job.remainingNodes, canAutoResume: job.canAutoResume,
      sourceChanged: job.sourceChanged, orphanedPending: job.orphanedPending,
    } : null,
    warmup: status.sessionMemory ? {
      mode: status.sessionMemory.mode, ready: status.sessionMemory.ready,
      callsUsed: status.sessionMemory.callsUsed, totalCallsUsed: status.sessionMemory.totalCallsUsed,
    } : null,
  };
}

// Exclude free-form prerelease labels from public diagnostic exports.
export function releaseNumber(version) {
  if (typeof version !== 'string' || version.length > 64) return null;
  const parts = version.split('-', 1)[0].split('.');
  return parts.length === 3 && parts.every(p => p && String(Number(p)) === p && Number.isSafeInteger(Number(p)))
    ? parts.join('.') : null;
}

export function normalizeRuntimeDetails(raw) {
  if (!['ready', 'invalid', 'unknown'].includes(raw?.state)) return null;
  const settings = {};
  if (raw.state === 'ready') {
    for (const [key, , type] of runtimeFields) {
      const row = raw.settings?.[key];
      if (row?.source === 'mixed') {
        settings[key] = { source: 'mixed', value: null };
        continue;
      }
      if (!['default', 'engine', 'settings'].includes(row?.source)) continue;
      const value = row.value;
      if (Array.isArray(type) ? !type.includes(value) :
          type === 'boolean' ? typeof value !== 'boolean' : !Number.isFinite(value) || value < 0) continue;
      settings[key] = { source: row.source, value };
    }
  }
  const measured = Number.isSafeInteger(raw.measured) && raw.measured > 0 ? raw.measured : 0;
  const activity = {};
  for (const key of ['requests', 'warmups', 'incomplete', 'missingUsage', 'reused',
    'readReports', 'readTokens', 'writeReports', 'writeTokens']) {
    const n = raw.activity?.[key];
    if (!Number.isSafeInteger(n) || n < 0) return { state: raw.state, settings, measured: 0, activity: null };
    activity[key] = n;
  }
  return { state: raw.state, settings, measured, activity: measured ? activity : null };
}
