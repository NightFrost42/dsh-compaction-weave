// Shared transaction locks, error predicates, snapshots and IDs for engine operations.
// All engine instances and bundles use the same activeTransactions registry.
// Keep this a leaf within the engine. Never import sibling modules or ../engine.js.

import { DEFAULT_CONFIG } from '../config.js';
import { isFatalAuthError } from '../concurrency.js';
import {
  formatCompactMissingFileAttachmentsNotice,
  formatMissingFileAttachmentsNotice,
  sanitizeMissingFileAttachments,
} from '../attachments.js';
import { diagnosticFor, formatFailureWarnLog } from '../failure-diagnostics.js';
import { canonicalMessageBytes, capacityLimit, combineCompactionResults } from '../summary-budget.js';
import { summaryTimeoutInfo } from '../summary-timeout.js';

const SHARED_STATE_KEY = Symbol.for('dsh-compaction-weave.sharedState.v1');
const existingSharedState = globalThis[SHARED_STATE_KEY];
const sharedState =
  existingSharedState &&
  typeof existingSharedState === 'object' &&
  existingSharedState.activeTransactions instanceof Set &&
  existingSharedState.globalBusySessionCounts instanceof Map
    ? existingSharedState
    : (globalThis[SHARED_STATE_KEY] = {
        activeTransactions: new Set(),
        globalBusySessionCounts: new Map(),
      });

export const activeTransactions = sharedState.activeTransactions;
export const CONTEXT_WINDOW_EXCEEDED_CODE = 'CONTEXT_WINDOW_EXCEEDED';
export const COMPACT_CHECKPOINT_KIND = 'compact-checkpoint';

const globalBusySessionCounts = sharedState.globalBusySessionCounts;

/**
 * Read the transaction key and busy flag for this engine and session without acquiring a lock.
 * The snapshot expires across awaits. Recheck it before claiming the session.
 */
export function isSessionLockBusy(engine, session) {
  const transactionKey = `${engine.sessionState.root}:${JSON.stringify(session.id)}`;
  return {
    transactionKey,
    busy: Boolean(
      engine._busy.has(session) ||
        activeTransactions.has(transactionKey) ||
        engine.progressTracker?.hasActiveRun?.(session.id),
    ),
  };
}

export function markGlobalSessionBusy(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  globalBusySessionCounts.set(sessionId, (globalBusySessionCounts.get(sessionId) ?? 0) + 1);
}

export function unmarkGlobalSessionBusy(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return;
  const prev = globalBusySessionCounts.get(sessionId) ?? 0;
  if (prev <= 1) globalBusySessionCounts.delete(sessionId);
  else globalBusySessionCounts.set(sessionId, prev - 1);
}

export function isGlobalSessionBusy(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 && (globalBusySessionCounts.get(sessionId) ?? 0) > 0;
}

/**
 * Per-engine session busy Set synchronized with module-level `globalBusySessionCounts`
 * so concurrent `WeaveCompactionEngine` instances share live session-ID busy state cleanly.
 */
export class GlobalBackedBusySet extends Set {
  add(session) {
    if (!session || super.has(session)) return this;
    super.add(session);
    markGlobalSessionBusy(session?.id);
    return this;
  }

  delete(session) {
    if (!super.has(session)) return false;
    super.delete(session);
    unmarkGlobalSessionBusy(session?.id);
    return true;
  }

  has(session) {
    if (super.has(session)) return true;
    return isGlobalSessionBusy(session?.id);
  }

  clear() {
    for (const session of [...super.values()]) {
      unmarkGlobalSessionBusy(session?.id);
    }
    super.clear();
  }
}

/**
 * Bind the capacity resolver here to keep routing-budget.js downstream of this module.
 * The returned view passes missing measurements through and lets the resolver update
 * route drift state for live measurements. Resolver errors propagate unchanged.
 */
export function createEffectiveView(resolveEffectiveCapacityMeasurement) {
  return function effectiveView(engine, session, raw, agent = null) {
    if (!raw) return raw;
    return resolveEffectiveCapacityMeasurement(engine, session, raw, agent).effectiveMeasurement ?? raw;
  };
}

export function isHostMaintenanceBusyError(error) {
  if (!error) return false;
  if (error.code === 'busy' || error.code === 'MAINTENANCE_BUSY') return true;
  const msg = String(error.message ?? error ?? '');
  return /maintenance.*(?:already|in progress|busy|active)|already running maintenance/i.test(msg);
}

/**
 * Check whether an error represents cancellation/abort rather than a model/storage failure.
 */
export function isAbortError(error, signal) {
  if (!error) return false;
  if (error.code === 'ABORTED' || error.name === 'AbortError') return true;
  if (signal?.aborted === true && (error === signal.reason || error?.cause === signal.reason)) return true;
  return false;
}

// Aggregate failures can share causes or point back to their parent.
function* failureNodes(error) {
  const seen = new Set();
  const stack = [error];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || seen.has(cur)) continue;
    seen.add(cur);
    yield cur;
    if (cur.cause) stack.push(cur.cause);
    if (Array.isArray(cur.failures)) {
      for (const failure of cur.failures) stack.push(failure);
    }
  }
}

function isCancellationNode(error, signal) {
  return isAbortError(error, signal) || error.failureCode === 'ABORTED' ||
    error.userCancelled === true || error.code === 'cancelled';
}

export function isUserCancelledError(error, signal) {
  // Retry history can include earlier aborts. Only the terminal cause determines cancellation.
  const seen = new Set();
  let cur = error;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (isCancellationNode(cur, signal)) return true;
    if (cur.cause != null) cur = cur.cause;
    else if (Array.isArray(cur.failures)) cur = cur.failures.findLast(failure => failure != null);
    else break;
  }
  return false;
}

const FATAL_AUTO_ERROR_CODES = new Set([
  'ARCHIVE_FAILED',
  'ARCHIVE_SOURCE_INVALID',
  'ARCHIVE_UNAVAILABLE',
  'MEMORY_ARCHIVE_REQUIRED',
  'CONTINUATION_ARCHIVE_REQUIRED',
  'CONTINUATION_ARCHIVE_INVALID',
  'RECOVERY_REQUIRED',
  'SUMMARY_INVALID',
  'COMPACTION_REQUEST_BUDGET_EXCEEDED',
  'COMPACTION_STOPPED',
  'STATE_UNAVAILABLE',
  'STATE_INVALID',
  'STATE_LOCKED',
  // Lock acquisition and archive writes may surface native errors directly.
  'ENOSPC', 'EBUSY', 'EACCES', 'EPERM', 'EROFS', 'EIO', 'EDQUOT',
  'CONTINUATION_CALL_BUDGET',
  'CONTINUATION_PENDING_CHANGED',
  'CONTINUATION_PENDING_INVALID',
  'CONTINUATION_PENDING_POLICY_CHANGED',
  'CONTINUATION_PENDING_SOURCE_CHANGED',
  'CONTINUATION_PENDING_SOURCE_MUTATED',
  'CONTINUATION_PENDING_RANGE',
  'CONTINUATION_PENDING_RANGE_MISMATCH',
]);

/**
 * Inspect the whole failure graph before using a softer cause or widening the range.
 * A bounded tail can still be retried on size or arithmetic limits, whereas an
 * ordinary second-round pause must exclude both non-shrinkage and arithmetic exhaustion.
 */
export function hasRecoveryRequiredError(error) {
  for (const cur of failureNodes(error)) {
    if (cur.code === 'RECOVERY_REQUIRED' || cur.failureCode === 'RECOVERY_REQUIRED') return true;
  }
  return false;
}

export function hasNonDeferrableAutoError(error, signal, { belowThresholdRound2 = false } = {}) {
  if (signal?.aborted) return true;
  for (const cur of failureNodes(error)) {
    if (isCancellationNode(cur, signal) || cur.surfaceMutated || isFatalAuthError(cur)) return true;
    if (FATAL_AUTO_ERROR_CODES.has(cur.code) || FATAL_AUTO_ERROR_CODES.has(cur.failureCode)) return true;
    if (belowThresholdRound2 && (cur.throwSite === 'budget-arith-exhausted' ||
        cur.code === 'CONTINUATION_NOT_SMALLER' || cur.failureCode === 'CONTINUATION_NOT_SMALLER')) return true;
  }
  return false;
}

export function canDeferBelowThresholdRound2Failure(error, signal) {
  return Boolean(error) && !hasNonDeferrableAutoError(error, signal, { belowThresholdRound2: true });
}

export function isContinuationSizeError(error) {
  return error?.code === 'CONTINUATION_TOO_LARGE' || error?.code === 'CONTINUATION_REQUIREMENTS_TOO_LARGE';
}

/** Selection and the bounded caller share responsibility for recording these errors. */
export function isContinuationSelectionBlocked(error, signal) {
  return hasNonDeferrableAutoError(error, signal) || isContinuationSizeError(error) ||
    error?.code === 'CONTINUATION_BATCH_LIMIT' || error?.code === 'CONTINUATION_TOOL_GROUP_OPEN' ||
    error?.code === 'CONTINUATION_CAPACITY';
}

/** The span and its caller must agree on which failures can await a wider attempt. */
export function canWidenContinuationFailure(error, signal) {
  return (isContinuationSizeError(error) || error?.code === 'CONTINUATION_NOT_SMALLER') &&
    !hasNonDeferrableAutoError(error, signal);
}

/**
 * Equivalent pure implementation of host `compactCheckpointSource`, attaching
 * optional structured `preserved` user messages for multi-generation fidelity.
 */
export function compactCheckpointSource(compactionId, sourceCommandId, preserved) {
  const source = { kind: COMPACT_CHECKPOINT_KIND, compactionId };
  if (sourceCommandId !== undefined) source.sourceCommandId = sourceCommandId;
  if (Array.isArray(preserved) && preserved.length > 0) source.preserved = preserved;
  return Object.freeze(source);
}

export function isCompactCheckpointSource(source) {
  return Boolean(source) && source.kind === COMPACT_CHECKPOINT_KIND;
}

let compactionCounter = 0;

export function nextCompactionId() {
  compactionCounter += 1;
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `weave-${stamp}-${rand}-${compactionCounter}`;
}

export function nextMigrationCompactionId() {
  compactionCounter += 1;
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `weave-migrate-${stamp}-${rand}-${compactionCounter}`;
}

export function safeGetService(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

export function isUnshrinkableTailError(error) {
  const seen = new Set();
  for (let cur = error, depth = 0; cur && depth < 5 && !seen.has(cur); cur = cur.cause, depth += 1) {
    seen.add(cur);
    if (cur.code === 'SUMMARY_NOT_SMALLER' || cur.code === 'CONTINUATION_NOT_SMALLER') {
      return true;
    }
    if (
      cur.code === 'SUMMARY_ALL_FAILED' &&
      Array.isArray(cur.failures) &&
      cur.failures.length > 0 &&
      cur.failures.every((f) => f?.code === 'SUMMARY_NOT_SMALLER' || f?.code === 'CONTINUATION_NOT_SMALLER')
    ) {
      return true;
    }
  }
  return false;
}

export function isBudgetExhaustedError(error) {
  const seen = new Set();
  for (let cur = error, depth = 0; cur && depth < 6 && !seen.has(cur); cur = cur.cause, depth += 1) {
    seen.add(cur);
    if (cur.code === 'CONTINUATION_CALL_BUDGET' || cur.failureCode === 'CONTINUATION_CALL_BUDGET') {
      return true;
    }
  }
  return false;
}

export function isTimeoutFailureError(error) {
  if (summaryTimeoutInfo(error)) return true;
  const seen = new Set();
  for (let cur = error, depth = 0; cur && depth < 6 && !seen.has(cur); cur = cur.cause, depth += 1) {
    seen.add(cur);
    if (cur.code === 'SUMMARY_TIMEOUT' || cur.failureCode === 'SUMMARY_TIMEOUT') return true;
    if (Array.isArray(cur.failures) && cur.failures.length > 0 && cur.failures.every((f) => f?.code === 'SUMMARY_TIMEOUT')) {
      return true;
    }
  }
  return false;
}

export function mergeMissingFileAttachments(...lists) {
  return sanitizeMissingFileAttachments(...lists);
}

/** Collect sanitized missing-file records already carried on folded checkpoint events in `seqs`. */
export function collectInheritedMissingFileAttachments(session, seqs) {
  if (!session || typeof session.eventAt !== 'function' || !Array.isArray(seqs)) return [];
  const lists = [];
  for (const seq of seqs) {
    const ev = session.eventAt(seq);
    const list = ev?.type === 'user/message' ? ev.data?.source?.missingFileAttachments : null;
    if (Array.isArray(list) && list.length > 0) lists.push(list);
  }
  return mergeMissingFileAttachments(...lists);
}

function isStandaloneMissingFileNoticeBlock(block) {
  if (!block || typeof block.text !== 'string') return false;
  const trimmed = block.text.trim();
  return trimmed.startsWith('<missing-file-attachments>') && trimmed.endsWith('</missing-file-attachments>');
}

export function appendMissingFileNoticeToCheckpointBlocks(blocks, missingFiles, { compact = false } = {}) {
  if (!Array.isArray(missingFiles) || missingFiles.length === 0) return blocks;
  const noticeText = compact
    ? formatCompactMissingFileAttachmentsNotice(missingFiles)
    : formatMissingFileAttachmentsNotice(missingFiles);
  if (!noticeText) return blocks;
  const base = Array.isArray(blocks)
    ? blocks
        .filter((b) => !isStandaloneMissingFileNoticeBlock(b))
        .map((b) => (b && typeof b === 'object' ? { ...b } : b))
    : [];
  base.push({ type: 'text', text: noticeText });
  return base;
}

/** Fit missing-file notice blocks into caller size/token budget by degrading notice or shedding optional tails. */
export function fitCheckpointWithMissingFiles({
  blocks,
  missingFiles,
  isFit,
  rebuildTrimmed = null,
}) {
  if (!Array.isArray(missingFiles) || missingFiles.length === 0) {
    return { ok: true, blocks, compact: false, trimmed: false };
  }
  const candidates = [
    {
      blocks: appendMissingFileNoticeToCheckpointBlocks(blocks, missingFiles, { compact: false }),
      compact: false,
      trimmed: false,
    },
    {
      blocks: appendMissingFileNoticeToCheckpointBlocks(blocks, missingFiles, { compact: true }),
      compact: true,
      trimmed: false,
    },
  ];
  if (typeof rebuildTrimmed === 'function') {
    for (const compact of [false, true]) {
      const rebuilt = rebuildTrimmed({ compact, missingFiles });
      if (Array.isArray(rebuilt)) {
        candidates.push({
          blocks: appendMissingFileNoticeToCheckpointBlocks(rebuilt, missingFiles, { compact }),
          compact,
          trimmed: true,
        });
      }
    }
  }
  let lastFailure = null;
  for (const candidate of candidates) {
    const verdict = isFit(candidate.blocks);
    if (verdict?.ok) {
      return {
        ok: true,
        blocks: candidate.blocks,
        compact: candidate.compact,
        trimmed: candidate.trimmed === true,
        verdict,
      };
    }
    lastFailure = verdict;
  }
  return { ok: false, verdict: lastFailure };
}

export function combineBatchResults(rawResults, foldResults = []) {
  const combined = combineCompactionResults(rawResults);
  if (!combined) return combineCompactionResults(foldResults);
  if (!foldResults.length) return combined;
  const allResults = [...rawResults, ...foldResults];
  const foldedSeqs = new Set(
    foldResults.flatMap((f) => (Array.isArray(f?.shadowedSeqs) ? f.shadowedSeqs : [])),
  );
  const survivingResults = [
    ...rawResults.filter((r) => !Number.isSafeInteger(r?.replacementSeq) || !foldedSeqs.has(r.replacementSeq)),
    ...foldResults,
  ];
  const mergedMissingFiles = mergeMissingFileAttachments(...survivingResults.map((r) => r?.missingFileAttachments));
  const allIds = allResults.flatMap((r) => r.compactionIds ?? [r.compactionId]);
  const out = {
    ...combined,
    compactionId: foldResults.at(-1)?.compactionId ?? combined.compactionId,
    compactionIds: allIds,
    foldedWaves: foldResults.length,
  };
  if (mergedMissingFiles.length > 0) {
    out.missingFileAttachments = mergedMissingFiles;
    out.skippedMissingFilesCount = mergedMissingFiles.length;
  } else {
    delete out.missingFileAttachments;
    delete out.skippedMissingFilesCount;
  }
  return out;
}

export function resolveBulkFoldThreshold(policy, totalPlannedChunks) {
  const configured = policy?.cacheMaxCheckpoints ?? DEFAULT_CONFIG.cacheMaxCheckpoints;
  const base = Math.max(2, configured);
  if (configured === DEFAULT_CONFIG.cacheMaxCheckpoints && Number.isFinite(totalPlannedChunks) && totalPlannedChunks >= 8) {
    return 6;
  }
  return base;
}

export function estimateBulkChunkCount(session, seqs, _policy, capacity) {
  if (!session || !Array.isArray(seqs) || seqs.length === 0) return 0;
  const limit = capacity ? capacityLimit(capacity, { singleTarget: true }) : null;
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  let totalBytes = 0;
  for (const seq of seqs) {
    const event = session.eventAt?.(seq);
    const message = event ? session.deriveEventMessage?.(event) : undefined;
    if (!message) continue;
    totalBytes += canonicalMessageBytes([message]);
  }
  if (totalBytes <= 0) return 0;
  return Math.ceil(totalBytes / Math.max(1, limit));
}

let messageCounter = 0;

/**
 * Generate a non-empty message id compatible with DSH `user/message` schema.
 */
export function newMessageId() {
  messageCounter += 1;
  const globalCrypto = globalThis.crypto;
  if (globalCrypto && typeof globalCrypto.randomUUID === 'function') {
    return globalCrypto.randomUUID();
  }
  const stamp = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `msg-${stamp}-${rand}-${messageCounter}`;
}

export function sameNodeList(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function captureSessionSurfaceSnapshot(session) {
  const nodes = Array.isArray(session?.surface?.nodes) ? [...session.surface.nodes] : null;
  return {
    id: session?.id ?? null,
    seq: Number.isSafeInteger(session?.seq) ? session.seq : null,
    replaceGeneration: session?.surface?.replaceGeneration ?? 0,
    contentGeneration: session?.surface?.contentGeneration ?? 0,
    nodes,
  };
}

export function sameSessionSurfaceSnapshot(snap, session) {
  if (!snap || !session) return false;
  if ((session.id ?? null) !== snap.id) return false;
  if ((Number.isSafeInteger(session.seq) ? session.seq : null) !== snap.seq) return false;
  if ((session.surface?.replaceGeneration ?? 0) !== snap.replaceGeneration) return false;
  if ((session.surface?.contentGeneration ?? 0) !== snap.contentGeneration) return false;
  const curNodes = session.surface?.nodes;
  if (snap.nodes === null) return !Array.isArray(curNodes);
  return sameNodeList(snap.nodes, curNodes);
}

export { canonicalMessageBytes };

export function resolveParallelContinuation(policy) {
  return (
    (Number.isInteger(policy?.summaryConcurrency) ? policy.summaryConcurrency : 1) > 1 &&
    (Number.isInteger(policy?.continuationMaxExtraCalls) ? policy.continuationMaxExtraCalls : 4) >= 1
  );
}

export function findAgentForSession(engine, session) {
  return engine._agentBySession?.get(session);
}

export function describeResult(result) {
  const count = Array.isArray(result?.shadowedSeqs) ? result.shadowedSeqs.length : 0;
  return `${result?.compactionId ?? '?'} (${count} seq(s), ${result?.provider ?? '?'}/${result?.model ?? '?'})`;
}

/**
 * Best-effort cleanup for an archive span written during a compaction attempt that
 * never committed a `compaction/summary` or `compact-checkpoint` event to the log.
 */
export async function cleanupUncommittedArchive(engine, session, compactionId) {
  if (!session?.id || !compactionId || typeof engine?.archive?.deleteSpan !== 'function') return false;
  if (engine?.transactionAdapter?.blocked?.has?.(session.id)) return false;
  const sessionKey = typeof engine?._keyOf === 'function' ? engine._keyOf(session) : session.id;
  if (engine?._recoveryBlocked?.has?.(sessionKey)) return false;

  const totalSeq = Number.isSafeInteger(session.seq) ? session.seq : 0;
  for (let i = totalSeq - 1; i >= 0; i -= 1) {
    const ev = session.eventAt?.(i);
    if (!ev) continue;
    if (ev.type === 'compaction/summary' && ev.data?.compactionId === compactionId) return false;
    if (
      ev.type === 'user/message' &&
      ev.data?.source?.kind === COMPACT_CHECKPOINT_KIND &&
      ev.data?.source?.compactionId === compactionId
    ) {
      return false;
    }
  }
  if (typeof engine?.journal?.pending === 'function') {
    let pending;
    try {
      pending = await engine.journal.pending(session.id);
    } catch {
      return false;
    }
    if (Array.isArray(pending)) {
      if (pending.some((r) => r?.corrupt === true)) return false;
      const rec = pending.find((r) => r?.compactionId === compactionId);
      if (rec) {
        const confirmedRestored = rec.phase !== 'committed' && rec.atomic?.restored === true;
        if (!confirmedRestored) return false;
      }
    }
  }
  try {
    return await engine.archive.deleteSpan(session.id, compactionId);
  } catch {
    return false;
  }
}

export function shouldLogFailureWarning(error, signal) {
  if (!error) return false;
  if (signal?.aborted) return false;
  if (isUserCancelledError(error, signal)) return false;
  if (error?.code === 'busy' || error?.code === 'NOT_BILI_SESSION' || error?.hookCancelled === true) {
    return false;
  }
  return true;
}

export async function captureFailureDiagnostic(engine, session, error, diagContext, signal) {
  if (isUserCancelledError(error, signal) || error?.code === 'busy' || error?.code === 'NOT_BILI_SESSION') {
    return null;
  }
  if (!engine?.diagnostics || typeof engine.diagnostics.capture !== 'function') {
    return diagnosticFor(error);
  }
  try {
    return await engine.diagnostics.capture(session, error, diagContext);
  } catch {
    return diagnosticFor(error);
  }
}

export function logStructuredFailureWarn(
  engine,
  { operation, session, agent = null, error, phase = null, diagnosticId = null },
) {
  if (typeof engine?.log !== 'function') return;
  let reportContext = null;
  try {
    reportContext = typeof engine._diagnosticContext === 'function' ? engine._diagnosticContext(agent) : null;
  } catch {
    reportContext = null;
  }
  const resolvedPhase = phase ?? engine.progressTracker?.snapshot?.(session?.id)?.phase ?? null;
  engine.log(
    'warn',
    formatFailureWarnLog({
      operation,
      session,
      error,
      reportContext,
      phase: resolvedPhase,
      diagnosticId: diagnosticId ?? diagnosticFor(error)?.id ?? null,
    }),
  );
}

/**
 * Attach the latest non-abort archive write failure (if recorded on CompactionArchive)
 * onto an ARCHIVE_FAILED Error without altering CompactionArchive.writeSpan's null contract.
 * @param {object} engine
 * @param {string} sessionId
 * @param {string} compactionId
 * @param {Error} error
 * @returns {Error}
 */
export function attachArchiveWriteFailure(engine, sessionId, compactionId, error) {
  const lastFailure = engine?.archive?.consumeLastWriteFailure?.(sessionId, compactionId) ?? null;
  if (!lastFailure || !error || typeof error !== 'object') return error;
  error.cause = lastFailure;
  if (typeof lastFailure.archiveFailureStage === 'string') {
    error.archiveFailureStage = lastFailure.archiveFailureStage;
  }
  if (lastFailure.archiveOversize === true) {
    error.archiveOversize = true;
    if (Number.isSafeInteger(lastFailure.estimatedBytes)) error.estimatedBytes = lastFailure.estimatedBytes;
    if (Number.isSafeInteger(lastFailure.maxBytes)) error.maxBytes = lastFailure.maxBytes;
  }
  return error;
}
