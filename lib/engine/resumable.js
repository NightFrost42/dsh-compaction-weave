// Resumable compaction checkpoints, progress scope tracking, resumeCompactionFor, and retryCompactionFor.
// All functions accept `engine` as 1st parameter and NEVER import `../engine.js`.

import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { combineSignals } from '../abort.js';
import { isBiliProxyResidualError } from '../bili-conflict.js';
import { isFatalAuthError } from '../concurrency.js';
import { continuationBudgetInfo } from '../continuation-budget.js';
import { clearPendingContinuation, readPendingContinuation } from '../continuation-pending.js';
import { ContinuationProgressStore } from '../continuation-progress.js';
import { failureExplanation, isSafeDiagnosticCode } from '../failure-diagnostics.js';
import { detectBiliSession } from '../foreign-fold.js';
import { redactErrorText } from '../redact.js';
import {
  inspectCompactionEntryState,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '../region.js';
import {
  assertRetryAllowed,
  clearBreakerState,
  clearResumableCompaction,
  readResumableCompaction,
  writeResumableCompaction,
} from '../state.js';
import {
  activeTransactions,
  captureFailureDiagnostic,
  isBudgetExhaustedError,
  isCompactCheckpointSource,
  isHostMaintenanceBusyError,
  isTimeoutFailureError,
  isUserCancelledError,
  logStructuredFailureWarn,
  shouldLogFailureWarning,
} from './shared.js';
import { hardBudgetTokens, resolveEffectiveCapacityMeasurement } from './routing-budget.js';

const persistedResumableErrors = new WeakSet();

export function discardResumableFor(engine, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) {
    throw Object.assign(new Error('sessionId is required'), { code: 'INVALID_SESSION_ID' });
  }
  const discarded = clearResumableCompaction(engine.sessionState, sessionId);
  const clearedContinuation = clearPendingContinuation(engine.sessionState, sessionId);
  return { discarded, clearedContinuation };
}

export function readPendingContinuationAcceptedPages(engine, session, pendingContinuation) {
  if (!pendingContinuation) return null;
  if (!pendingContinuation.progressKey) return 0;
  const progressRoot = join(dirname(engine.archive.root), 'continuation-progress');
  const acceptedPages = (key) => {
    const record = new ContinuationProgressStore(progressRoot, session?.id, key).read();
    if (!record) return 0;
    const { next, completedMapPages } = record.data;
    if (!Number.isSafeInteger(next) || next < 0) return null;
    if (completedMapPages === undefined) return next;
    if (!completedMapPages || typeof completedMapPages !== 'object' || Array.isArray(completedMapPages)) return null;
    // The contiguous prefix ends before next. Later paid pages wait for this gap to close.
    const buffered = Object.keys(completedMapPages);
    for (const page of buffered) {
      const index = Number(page);
      if (!Number.isSafeInteger(index) || String(index) !== page || index <= next) return null;
    }
    return next + buffered.length;
  };
  try {
    const current = acceptedPages(pendingContinuation.progressKey);
    if (current !== 0) return current;
    const history = pendingContinuation.progressHistory ?? [];
    if (!Array.isArray(history)) return null;
    for (const priorKey of history) {
      const prior = acceptedPages(priorKey);
      if (prior !== 0) return prior;
    }
    return 0;
  } catch {
    return null;
  }
}

export async function allowPausedBelowThreshold(engine, agent, error, signal) {
  if (signal?.aborted || isUserCancelledError(error, signal)) return false;
  const code = error?.failureCode ?? error?.code ?? error?.cause?.code;
  if (code === 'RECOVERY_REQUIRED' || code === 'COMPACTION_REQUEST_BUDGET_EXCEEDED') return false;
  const bi = continuationBudgetInfo(error);
  const isSpentBudgetZeroNew = Boolean(bi && !(bi.requestsThisAttempt > 0));
  const isStoppedPaused =
    error?.code === 'COMPACTION_AUTOMATIC_BLOCKED' && error?.failureCode === 'COMPACTION_STOPPED';
  const pendingResumable = readResumableCompaction(engine.sessionState, agent?.session?.id);
  const isDeferredBelowTrigger = Boolean(
    pendingResumable?.pauseAutoResume === true &&
      (isBudgetExhaustedError(error) || readPendingContinuation(engine.sessionState, agent?.session)),
  );
  if (!isSpentBudgetZeroNew && !isStoppedPaused && !isDeferredBelowTrigger) return false;
  const rawMeasure = await engine._measure(agent.session).catch(() => null);
  const curMeasure = rawMeasure
    ? (resolveEffectiveCapacityMeasurement(engine, agent.session, rawMeasure, agent).effectiveMeasurement ?? rawMeasure)
    : null;
  // Full _resolveSpec (not budgetOnly: true) is required to obtain thresholdTokens.
  const curSpec = curMeasure ? await engine._resolveSpec(agent, curMeasure, signal).catch(() => null) : null;
  if (curMeasure && curSpec && Number.isFinite(curSpec.thresholdTokens) &&
      curMeasure.totalTokens < curSpec.thresholdTokens &&
      (!Number.isFinite(curSpec.messageBudgetTokens) || hardBudgetTokens(curMeasure) < curSpec.messageBudgetTokens)) {
    engine.log(
      'warn',
      `paused/exhausted compaction non-blocking below threshold (${curMeasure.totalTokens} < ${curSpec.thresholdTokens}): ${error?.message ?? error}`,
    );
    return true;
  }
  return false;
}

export function sourceHashForSeqs(_engine, session, seqs) {
  if (!session || !Array.isArray(seqs) || seqs.length === 0) return null;
  const payload = seqs.map((seq) => {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    const msg = event && typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : null;
    return [seq, msg ?? null];
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function advanceWeaveCheckpointPrefix(engine, session, rawJob, nodes, liveSet, seqs, firstLiveIdx, surfaceStartIdx) {
  const liveTail = seqs.slice(firstLiveIdx);
  // Idempotent prefix advancement: allow a missing leading prefix ONLY when a Weave
  // compact-checkpoint sits immediately before `liveTail[0]` on the live surface AND
  // every missing prefix seq was actually shadowed by a Weave compaction in this session
  // (proving a crash happened between chunk commit and state update, not external drift).
  const prevSeq = surfaceStartIdx > 0 ? nodes[surfaceStartIdx - 1] : null;
  const prevEvent = prevSeq !== null ? session.eventAt?.(prevSeq) : null;
  const prevSource = prevEvent?.type === 'user/message' ? prevEvent.data?.source : null;
  const isPrecededByWeaveCp =
    isCompactCheckpointSource(prevSource) &&
    typeof prevSource?.compactionId === 'string' &&
    prevSource.compactionId.startsWith('weave-');
  if (!isPrecededByWeaveCp) {
    clearResumableCompaction(engine.sessionState, session.id);
    return { valid: false, reason: 'drifted' };
  }
  const missingPrefix = seqs.slice(0, firstLiveIdx);
  const weaveShadowed = new Set();
  if (Array.isArray(prevEvent?.sourceEventSeqs)) {
    for (const s of prevEvent.sourceEventSeqs) weaveShadowed.add(s);
  }
  if (missingPrefix.some((s) => !weaveShadowed.has(s))) {
    const totalSeq = Number.isSafeInteger(session.seq) ? session.seq : 0;
    for (let s = 0; s < totalSeq; s += 1) {
      const ev = session.eventAt?.(s);
      if (
        ev?.type === 'compaction/summary' &&
        typeof ev.data?.compactionId === 'string' &&
        ev.data.compactionId.startsWith('weave-') &&
        Array.isArray(ev.data.shadowedSeqs)
      ) {
        for (const shadowed of ev.data.shadowedSeqs) weaveShadowed.add(shadowed);
      }
    }
  }
  if (missingPrefix.some((s) => !weaveShadowed.has(s))) {
    clearResumableCompaction(engine.sessionState, session.id);
    return { valid: false, reason: 'drifted' };
  }
  const balanced = toolPairingBalancedBefore(session, liveTail[0]) && toolPairingBalancedAfter(session, liveTail.at(-1));
  if (!balanced && rawJob.allowForeignFallback !== true) {
    clearResumableCompaction(engine.sessionState, session.id);
    return { valid: false, reason: 'drifted' };
  }
  const advancedTokens = Math.min(
    Math.max(0, rawJob.initialTotalTokens - rawJob.completedTokens),
    engine._shadowedTokens(session, seqs.slice(0, firstLiveIdx)),
  );
  const nextBatchCps = [...(rawJob.batchCheckpointSeqs ?? []).filter((s) => liveSet.has(s))];
  if (typeof prevSeq === 'number' && !nextBatchCps.includes(prevSeq)) nextBatchCps.push(prevSeq);
  const advancedJob = {
    ...rawJob,
    remainingSeqs: liveTail,
    remainingSourceSha256: engine._sourceHashForSeqs(session, liveTail),
    completedNodes: Math.min(rawJob.initialTotalNodes, (rawJob.completedNodes ?? 0) + firstLiveIdx),
    completedTokens: Math.min(rawJob.initialTotalTokens, (rawJob.completedTokens ?? 0) + advancedTokens),
    completedChunks: (rawJob.completedChunks ?? 0) + 1,
    batchCheckpointSeqs: nextBatchCps,
    updatedAt: new Date().toISOString(),
  };
  try {
    writeResumableCompaction(engine.sessionState, session.id, advancedJob);
  } catch {
    /* best-effort persistence before resuming */
  }
  return { valid: true, advanced: true, job: advancedJob };
}

export function validateAndAdvanceResumable(engine, session, rawJob) {
  if (!session?.id || !rawJob || rawJob.status === 'running') {
    return { valid: false, reason: 'none' };
  }
  const nodes = session.surface?.nodes ?? [];
  const liveSet = new Set(nodes);
  const seqs = Array.isArray(rawJob.remainingSeqs) ? rawJob.remainingSeqs : [];
  if (seqs.length === 0) {
    clearResumableCompaction(engine.sessionState, session.id);
    return { valid: false, reason: 'already_completed' };
  }

  const firstLiveIdx = seqs.findIndex((seq) => liveSet.has(seq));
  if (firstLiveIdx < 0) {
    // Every remaining seq is already off the live surface — finished or externally replaced.
    clearResumableCompaction(engine.sessionState, session.id);
    return { valid: false, reason: 'already_completed' };
  }

  const liveTail = seqs.slice(firstLiveIdx);
  const surfaceStartIdx = nodes.indexOf(liveTail[0]);
  const isContiguous =
    surfaceStartIdx >= 0 && liveTail.every((seq, offset) => nodes[surfaceStartIdx + offset] === seq);
  if (!isContiguous) {
    clearResumableCompaction(engine.sessionState, session.id);
    return { valid: false, reason: 'drifted' };
  }

  if (firstLiveIdx > 0) {
    return advanceWeaveCheckpointPrefix(engine, session, rawJob, nodes, liveSet, seqs, firstLiveIdx, surfaceStartIdx);
  }

  // No prefix advancement: verify exact source hash when recorded.
  if (rawJob.remainingSourceSha256) {
    const actualHash = engine._sourceHashForSeqs(session, liveTail);
    if (actualHash !== rawJob.remainingSourceSha256) {
      clearResumableCompaction(engine.sessionState, session.id);
      return { valid: false, reason: 'drifted' };
    }
  }
  return { valid: true, advanced: false, job: rawJob };
}

export function persistResumableRunning(engine, session, job) {
  if (!session?.id || !job || !Array.isArray(job.remainingSeqs) || job.remainingSeqs.length === 0) return job;
  const next = {
    ...job,
    status: 'running',
    interruptReason: null,
    remainingSourceSha256: engine._sourceHashForSeqs(session, job.remainingSeqs),
    updatedAt: new Date().toISOString(),
  };
  try {
    return writeResumableCompaction(engine.sessionState, session.id, next);
  } catch {
    return next;
  }
}

export function persistResumableInterrupted(
  engine,
  session,
  job,
  error,
  signal,
  {
    userCancelled = false,
    wasResumed = false,
    pauseAutoResume = false,
    skipFailureSync = false,
    expectedPendingId = undefined,
    expectedPendingSourceSha256 = undefined,
  } = {},
) {
  if (!session?.id || !job) return null;
  const liveSet = new Set(session.surface?.nodes ?? []);
  const remainingSeqs = (job.remainingSeqs ?? []).filter((seq) => liveSet.has(seq));
  if (remainingSeqs.length === 0) {
    try {
      clearResumableCompaction(engine.sessionState, session.id);
    } catch {}
    return null;
  }
  const budgetExhausted = isBudgetExhaustedError(error);
  const cancelled = userCancelled || isUserCancelledError(error, signal);
  const timedOut = !cancelled && !budgetExhausted && isTimeoutFailureError(error);
  const pending = readPendingContinuation(engine.sessionState, session);
  const committed = (job.completedChunks ?? 0) > 0;
  // A retry of the same empty wave would block each subsequent pre-step. An
  // unreadable receipt is not proof of zero work, so keep it for recovery.
  const emptyManualWave = job.trigger === 'manual' && !committed &&
    error?.code === 'CONTINUATION_NOT_SMALLER' && error.surfaceMutated !== true &&
    (!pending || readPendingContinuationAcceptedPages(engine, session, pending) === 0);
  const shouldKeep = committed || pending || cancelled || budgetExhausted || wasResumed || pauseAutoResume || job.trigger === 'migration';
  if (emptyManualWave && pending) clearPendingContinuation(engine.sessionState, session.id);
  if (emptyManualWave || !shouldKeep) {
    try {
      clearResumableCompaction(engine.sessionState, session.id);
    } catch {}
    return null;
  }

  let status;
  let interruptReason;
  let consecutiveFailures = job.consecutiveFailures ?? 0;
  if (budgetExhausted) {
    status = 'paused_budget';
    interruptReason = 'budget_exhausted';
  } else if (cancelled) {
    status = 'interrupted';
    interruptReason = 'cancelled';
  } else if (skipFailureSync && pauseAutoResume) {
    status = 'interrupted';
    interruptReason = 'deferred_below_threshold';
  } else if (timedOut) {
    consecutiveFailures += 1;
    status = consecutiveFailures >= engine.config.failureThreshold ? 'paused_failure' : 'interrupted';
    interruptReason = 'timeout';
  } else {
    consecutiveFailures += 1;
    const fatal = isFatalAuthError(error) || consecutiveFailures >= engine.config.failureThreshold;
    status = fatal ? 'paused_failure' : 'interrupted';
    interruptReason = 'error';
  }

  const rawCode = error?.failureCode ?? error?.code ?? error?.cause?.code ?? null;
  const lastErrorCode = isSafeDiagnosticCode(rawCode) ? rawCode : null;
  let lastErrorMessage = null;
  try {
    lastErrorMessage = error ? failureExplanation(error) : null;
  } catch {
    lastErrorMessage = typeof error?.message === 'string' ? redactErrorText(error.message, 240) : null;
  }

  const batchCheckpointSeqs = (job.batchCheckpointSeqs ?? []).filter((seq) => liveSet.has(seq));
  const record = {
    ...job,
    status,
    interruptReason,
    remainingSeqs,
    remainingSourceSha256: engine._sourceHashForSeqs(session, remainingSeqs),
    batchCheckpointSeqs,
    consecutiveFailures,
    lastErrorCode,
    lastErrorMessage,
    pauseAutoResume: Boolean(pauseAutoResume),
    updatedAt: new Date().toISOString(),
  };
  try {
    const persisted = writeResumableCompaction(engine.sessionState, session.id, record, {
      ...(expectedPendingId !== undefined ? { expectedPendingId } : {}),
      ...(expectedPendingSourceSha256 ? { expectedPendingSourceSha256 } : {}),
      preserveBudgetPause: !budgetExhausted,
    });
    if (!persisted) return null;
    if (error && typeof error === 'object') persistedResumableErrors.add(error);
    if (!skipFailureSync && (interruptReason === 'error' || interruptReason === 'timeout')) {
      if (isBiliProxyResidualError(error)) engine._noteBiliRuntimeSignal(session, error);
      const key = engine._keyOf(session);
      try {
        let failuresBeforeSync = 0;
        const synced = engine.sessionState.update(session.id, (current) => {
          failuresBeforeSync = current.failures ?? 0;
          const failures = Math.max(failuresBeforeSync, consecutiveFailures);
          const stopped = Boolean(current.stopped || status === 'paused_failure' || failures >= engine.config.failureThreshold);
          const preserveRoot =
            current.stopped === true && Boolean(current.lastFailureCode) && lastErrorCode === 'COMPACTION_STOPPED';
          return {
            ...current,
            failures,
            stopped,
            ...(preserveRoot || !lastErrorCode ? {} : { lastFailureCode: lastErrorCode }),
          };
        });
        if (synced.failures > failuresBeforeSync && error && typeof error === 'object') {
          error._failureRecorded = true;
        }
        engine._setBounded(engine._failures, key, synced.failures);
        if (synced.stopped) engine._setBounded(engine._stopped, key, true);
      } catch {
        /* best-effort top-level state sync */
      }
    }
    return persisted;
  } catch {
    return record;
  }
}

export function buildProgressScope(
  engine,
  session,
  targetSeqs,
  {
    beforeTokens = 0,
    isFoldAdopt = false,
    priorCompletedNodes = 0,
    priorCompletedTokens = 0,
    initialTotalNodes = 0,
    initialTotalTokens = 0,
  } = {},
) {
  const uniqueSeqs = [];
  const seqTokens = new Map();
  const seen = new Set();
  for (const seq of Array.isArray(targetSeqs) ? targetSeqs : []) {
    if (typeof seq !== 'number' || seen.has(seq)) continue;
    seen.add(seq);
    uniqueSeqs.push(seq);
    seqTokens.set(seq, engine._shadowedTokens(session, [seq]));
  }
  const sumTokens = [...seqTokens.values()].reduce((acc, n) => acc + n, 0);
  const priorNodes = Number.isFinite(priorCompletedNodes) && priorCompletedNodes > 0 ? Math.floor(priorCompletedNodes) : 0;
  const priorTokens =
    Number.isFinite(priorCompletedTokens) && priorCompletedTokens > 0 ? Math.floor(priorCompletedTokens) : 0;
  const totalNodes = Math.max(
    uniqueSeqs.length + priorNodes,
    Number.isFinite(initialTotalNodes) && initialTotalNodes > 0 ? Math.floor(initialTotalNodes) : 0,
  );
  const totalTokens = Math.max(
    sumTokens + priorTokens,
    Number.isFinite(beforeTokens) && beforeTokens > 0 ? Math.floor(beforeTokens) + priorTokens : 0,
    Number.isFinite(initialTotalTokens) && initialTotalTokens > 0 ? Math.floor(initialTotalTokens) : 0,
  );
  return {
    session,
    isFoldAdopt: Boolean(isFoldAdopt),
    compressionTargetSeqSet: new Set(uniqueSeqs),
    compressionSeqTokens: new Map(seqTokens),
    priorNodes,
    priorTokens,
    totalNodes,
    totalTokens,
    doneNodes: priorNodes,
    doneTokens: priorTokens,
    maskedTokensSaved: 0,
  };
}

export function withProgressScope(engine, session, targetSeqs, opts, fn) {
  const existing = engine._progressScope.getStore();
  if (existing && existing.session === session) {
    return fn(existing);
  }
  const scope = engine._buildProgressScope(session, targetSeqs, opts);
  return engine._progressScope.run(scope, () => fn(scope));
}

export function syncProgressScopeAfterMask(engine, scope, session, nextTargetSeqs, maskedTokensSaved = 0) {
  if (!scope || scope.session !== session || scope.isFoldAdopt) return;
  const uniqueSeqs = [];
  const seqTokens = new Map();
  const seen = new Set();
  for (const seq of Array.isArray(nextTargetSeqs) ? nextTargetSeqs : []) {
    if (typeof seq !== 'number' || seen.has(seq)) continue;
    seen.add(seq);
    uniqueSeqs.push(seq);
    seqTokens.set(seq, engine._shadowedTokens(session, [seq]));
  }
  scope.compressionTargetSeqSet = new Set(uniqueSeqs);
  scope.compressionSeqTokens = seqTokens;
  scope.maskedTokensSaved = Math.max(scope.maskedTokensSaved, Math.floor(maskedTokensSaved || 0));
  scope.totalNodes = Math.max(scope.totalNodes, uniqueSeqs.length + (scope.priorNodes ?? 0));
}

export function computeCompressionProgress(engine, session, shadowedSeqs = [], activeSubFraction = 0, { committing = false } = {}) {
  const scope = engine._progressScope.getStore();
  if (scope && scope.session === session && scope.isFoldAdopt) return {};
  if (!scope || scope.session !== session) {
    if (!committing && !shadowedSeqs?.length) return {};
    const clampedSub = Math.max(0, Math.min(1, Number.isFinite(activeSubFraction) ? activeSubFraction : 0));
    const rawPercent = committing ? 97 : Math.min(96, Math.max(12, Math.round(12 + 84 * clampedSub)));
    const activePercent = engine.progressTracker?.snapshot?.(session?.id)?.overallPercent;
    const prevPercent = typeof activePercent === 'number' && Number.isFinite(activePercent) ? activePercent : 0;
    return {
      overallPercent: Math.max(prevPercent, rawPercent),
    };
  }
  const surfaceNodes = session?.surface?.nodes;
  const nodesLen = Array.isArray(surfaceNodes) ? surfaceNodes.length : 0;
  const firstSeq = nodesLen > 0 ? surfaceNodes[0] : undefined;
  const lastSeq = nodesLen > 0 ? surfaceNodes[nodesLen - 1] : undefined;
  const replaceGen = session?.surface?.replaceGeneration ?? 0;
  let surfaceCache = scope._progressCache;
  if (
    !surfaceCache ||
    surfaceCache.nodesRef !== surfaceNodes ||
    surfaceCache.nodesLen !== nodesLen ||
    surfaceCache.firstSeq !== firstSeq ||
    surfaceCache.lastSeq !== lastSeq ||
    surfaceCache.replaceGen !== replaceGen ||
    surfaceCache.targetSetRef !== scope.compressionTargetSeqSet
  ) {
    const liveSet = new Set(Array.isArray(surfaceNodes) ? surfaceNodes : []);
    let compDoneNodes = 0;
    let compDoneTokens = 0;
    let compTotalTokens = 0;
    for (const seq of scope.compressionTargetSeqSet) {
      const tok = scope.compressionSeqTokens.get(seq) ?? 0;
      compTotalTokens += tok;
      if (!liveSet.has(seq)) {
        compDoneNodes += 1;
        compDoneTokens += tok;
      }
    }
    surfaceCache = {
      nodesRef: surfaceNodes,
      nodesLen,
      firstSeq,
      lastSeq,
      replaceGen,
      targetSetRef: scope.compressionTargetSeqSet,
      liveSet,
      compDoneNodes,
      compDoneTokens,
      compTotalTokens,
      spanByRef: new WeakMap(),
    };
    scope._progressCache = surfaceCache;
  }
  const { liveSet, compDoneNodes, compDoneTokens, compTotalTokens } = surfaceCache;
  const priorNodes = scope.priorNodes ?? 0;
  const priorTokens = scope.priorTokens ?? 0;
  const compTotalNodes = Math.max(1, scope.compressionTargetSeqSet.size + priorNodes);
  let activeSpanNodes = 0;
  let activeSpanTokens = 0;
  if (Array.isArray(shadowedSeqs) && shadowedSeqs.length > 0) {
    const spanLen = shadowedSeqs.length;
    const spanFirst = shadowedSeqs[0];
    const spanLast = shadowedSeqs[spanLen - 1];
    let spanEntry = surfaceCache.spanByRef.get(shadowedSeqs);
    if (
      !spanEntry ||
      spanEntry.spanLen !== spanLen ||
      spanEntry.spanFirst !== spanFirst ||
      spanEntry.spanLast !== spanLast
    ) {
      for (const seq of shadowedSeqs) {
        if (scope.compressionTargetSeqSet.has(seq) && liveSet.has(seq)) {
          activeSpanNodes += 1;
          activeSpanTokens += scope.compressionSeqTokens.get(seq) ?? 0;
        }
      }
      spanEntry = { spanLen, spanFirst, spanLast, activeSpanNodes, activeSpanTokens };
      surfaceCache.spanByRef.set(shadowedSeqs, spanEntry);
    } else {
      activeSpanNodes = spanEntry.activeSpanNodes;
      activeSpanTokens = spanEntry.activeSpanTokens;
    }
  }
  const clampedSub = Math.max(0, Math.min(1, Number.isFinite(activeSubFraction) ? activeSubFraction : 0));
  const effectiveDoneNodes = Math.min(compTotalNodes, priorNodes + compDoneNodes + clampedSub * activeSpanNodes);
  const fraction = Math.max(0, Math.min(1, effectiveDoneNodes / compTotalNodes));
  const isFinalSpan = priorNodes + compDoneNodes + activeSpanNodes >= compTotalNodes;
  const overallPercent =
    committing && isFinalSpan ? 97 : Math.min(96, Math.max(12, Math.round(12 + 84 * fraction)));
  const overallTotalNodes = Math.max(scope.totalNodes, compTotalNodes);
  const overallProcessedNodes = Math.min(overallTotalNodes, Math.floor(fraction * overallTotalNodes));
  const overallTotalTokens = Math.max(scope.totalTokens, priorTokens + compTotalTokens + scope.maskedTokensSaved);
  const tokenDone = priorTokens + scope.maskedTokensSaved + compDoneTokens + clampedSub * activeSpanTokens;
  const overallProcessedTokens = Math.min(
    overallTotalTokens,
    Math.floor(Math.max(tokenDone, fraction * overallTotalTokens)),
  );
  scope.doneNodes = Math.max(scope.doneNodes, overallProcessedNodes);
  scope.doneTokens = Math.max(scope.doneTokens, overallProcessedTokens);
  return {
    overallPercent,
    overallProcessedNodes: scope.doneNodes,
    overallTotalNodes,
    overallProcessedTokens: scope.doneTokens,
    overallTotalTokens,
  };
}

function handleResumeFailure(engine, session, effectiveAgent, job, error, runSignal, meta = {}) {
  const cancelled = isUserCancelledError(error, runSignal);
  if (
    !runSignal?.aborted &&
    !cancelled &&
    error?.code !== 'busy' &&
    error?.code !== 'RECOVERY_REQUIRED' &&
    error?.code !== 'STATE_UNAVAILABLE' &&
    error?.code !== 'commit' &&
    error?.hookCancelled !== true
  ) {
    const alreadyPersisted = Boolean(error && typeof error === 'object' && persistedResumableErrors.has(error));
    if (!alreadyPersisted) {
      try {
        engine._recordFailure(effectiveAgent, session, error);
      } catch {
        /* best-effort failure accounting */
      }
    }
    try {
      const lingering = readResumableCompaction(engine.sessionState, session.id);
      const targetJob = lingering ?? job;
      if (
        !alreadyPersisted &&
        targetJob &&
        // Only a *persisted* pause already protects this job. The inner batch
        // may have cleared it before the final migration check rejected a tail.
        (!lingering || (lingering.status !== 'paused_budget' && lingering.status !== 'paused_failure'))
      ) {
        engine._persistResumableInterrupted(session, targetJob, error, runSignal, {
          userCancelled: false,
          wasResumed: Boolean(job ?? false),
        });
      }
    } catch {
      /* best-effort resumable persistence */
    }
  }
  if (shouldLogFailureWarning(error, runSignal)) {
    logStructuredFailureWarn(engine, {
      operation: 'resume',
      session,
      agent: effectiveAgent,
      error,
      phase: meta.phase ?? null,
      diagnosticId: meta.diagnosticId ?? null,
    });
  }
}

// The resume RPC runs detached after an explicit click. Legacy callers also
// resume interrupted migrations synchronously without resetting the breaker.
// Neither path grants an automatic pre-step a fresh call budget.
function canManuallyResume(job, options) {
  if (options.insidePreStep) return false;
  if (options.manualRetry === true) return true;
  if (options.asyncRollingWave || options.manualRetry === false) return false;
  if (options.insideMaintenance) return options.allowPolicyRestart === true;
  return job.status === 'interrupted' && job.trigger === 'migration' && Boolean(options.agent);
}

/**
 * Resume an interrupted, budget-paused, or failure-paused compaction/migration job
 * from its durable `resumableCompaction` checkpoint.
 *
 * Dynamically inspects `inspectCompactionEntryState(session).openTurn`:
 * - `openTurn === null` -> runs in manual mode (with `runMaintenance` when attached & not already inside maintenance)
 * - `openTurn !== null` -> runs in turn-enclosed automatic mode (e.g. from `agent/pre-step`)
 */
export async function resumeCompactionFor(engine, session, options = {}) {
  const busyAlreadyHeld = options._busyAlreadyHeld === true;
  return engine._runWithActiveSignal(options.signal, (activeSignal, retainUntil) =>
    engine._withConfig(async () => {
      if (!session || typeof session !== 'object' || typeof session.id !== 'string' || !session.id) {
        throw Object.assign(new Error('Resume requires a valid loaded session.'), { code: 'INVALID_SESSION_ID' });
      }
      const transactionKey = `${engine.sessionState.root}:${JSON.stringify(session.id)}`;
      if (
        (!busyAlreadyHeld && engine._busy.has(session)) ||
        activeTransactions.has(transactionKey) ||
        engine.progressTracker?.hasActiveRun?.(session.id)
      ) {
        if (options.idempotent === true) {
          return {
            accepted: true,
            alreadyRunning: true,
            completed: false,
            runId: engine.progressTracker?.snapshot?.(session.id)?.runId ?? null,
          };
        }
        throw Object.assign(new Error('Compaction or migration is already in progress for this session.'), {
          code: 'busy',
        });
      }

      if (!busyAlreadyHeld) engine._busy.add(session);
      let waveOwnsLock = false;
      let innerCancelled = false;
      let handledByRun = false;
      const preAgent = engine._resolveLiveAgent(session, options.agent) ?? { session, options: {} };
      const outerDiagContext = {
        trigger: 'resume',
        commandId: options.sourceCommandId,
        signal: activeSignal,
        reportContext: engine._diagnosticContext(preAgent),
        isCancelled: () => Boolean(activeSignal?.aborted || innerCancelled),
      };
      try {
        return await engine.diagnostics.run(session, outerDiagContext, async () => {
          try {
            await engine.recoverPending(session, false, 'interrupted', {
              allowStaleResumableReconcile: true,
            });
            engine.sessionMemory?.cancel?.(session.id);
            const rawJob = readResumableCompaction(engine.sessionState, session.id);
            if (!rawJob) return null;
            if ((rawJob.trigger === 'migration' || rawJob.status === 'paused_budget') &&
                !canManuallyResume(rawJob, options)) return null;

            const validated = engine._validateAndAdvanceResumable(session, rawJob);
            if (!validated.valid) return null;
            let job = validated.job;
            engine._assertNoActiveBiliConflict(session, job?.trigger ?? 'resume');

            if (options.manualRetry === true) {
              const key = engine._keyOf(session);
              engine._failures.delete(key);
              engine._stopped.delete(key);
              engine._recoveryBlocked.delete(key);
              job = { ...job, consecutiveFailures: 0, updatedAt: new Date().toISOString() };
              try {
                engine.sessionState.update(session.id, (current) => ({
                  ...clearBreakerState(current),
                  resumableCompaction: job,
                }));
              } catch {
                /* continue with in-memory breaker reset */
              }
            }

            const entryState = inspectCompactionEntryState(session);
            const effectiveManual = entryState.openTurn === null;
            const attachedAgent = engine._resolveLiveAgent(session, options.agent);
            const effectiveAgent = attachedAgent ?? { session, options: {} };
            const useMaintenance = Boolean(
              effectiveManual &&
                attachedAgent &&
                typeof attachedAgent.runMaintenance === 'function' &&
                options.insideMaintenance !== true &&
                options.insidePreStep !== true,
            );
            const isAsyncRolling = options.asyncRollingWave === true;

            const explicitRange = {
              start: job.remainingSeqs[0],
              end: job.remainingSeqs.at(-1),
            };
            const initialMeasurement = await engine._measure(session);
            const beforeTokens = initialMeasurement?.totalTokens ?? 0;
            const progressScope = engine._buildProgressScope(session, job.remainingSeqs, {
              beforeTokens,
              priorCompletedNodes: job.completedNodes ?? 0,
              priorCompletedTokens: job.completedTokens ?? 0,
              initialTotalNodes: job.initialTotalNodes ?? 0,
              initialTotalTokens: job.initialTotalTokens ?? 0,
            });

            // A pre-compact hook can skip this attempt. Let the tracker clear its
            // run without publishing 100%, while preserving the public null result.
            const skippedResume = { deferred: true };
            const executeResume = async (runSignal) => {
              // A previously frozen continuation takes precedence over explicitRange
              // and can cover an earlier, disjoint prefix of this session.
              const pendingStart = readPendingContinuation(engine.sessionState, session)?.seqs[0];
              const hadPendingStart = pendingStart !== undefined && session.surface.nodes.includes(pendingStart);
              const result = await engine._compactManual(
                effectiveAgent,
                runSignal,
                options.sourceCommandId,
                false,
                !effectiveManual,
                {
                  explicitRange,
                  allowForeignFallback: job.allowForeignFallback === true,
                  checkpointMeta: job.checkpointMeta ?? null,
                  triggerOverride: job.trigger,
                  manualOverride: effectiveManual,
                  resumableJob: job,
                  allowPolicyRestart:
                    options.allowPolicyRestart === true ||
                    (options.allowPolicyRestart !== false && (options.manualRetry === true || effectiveManual)),
                  manualRetry: options.manualRetry === true || effectiveManual,
                  originalBackupId: job.originalBackupId ?? null,
                  ...(options.hooksHandled === true ? { hooksHandled: true } : {}),
                  ...(options.insidePreStep === true ? { hookManual: false } : {}),
                  ...(job.focusInstruction ? { focusInstruction: job.focusInstruction } : {}),
                  ...(job.softenCoverageForFocus === true ? { softenCoverageForFocus: true } : {}),
                },
              );
              if (result !== null) {
                // A bound continuation can commit only a prefix of this job;
                // intentionally retained unshrinkable tail seqs must not re-seed resume loops.
                const live = new Set(session.surface.nodes);
                const retained = new Set(Array.isArray(result?.retainedOriginalSeqs) ? result.retainedOriginalSeqs : []);
                const remainingSeqs = job.remainingSeqs.filter((seq) => live.has(seq) && !retained.has(seq));
                if (remainingSeqs.length) {
                  const advancedPending = hadPendingStart && !live.has(pendingStart);
                  if (remainingSeqs.length === job.remainingSeqs.length && !advancedPending) {
                    // A claimed success without progress must count toward the
                    // usual breaker, not silently auto-retry on every user turn.
                    runSignal?.throwIfAborted?.();
                    throw Object.assign(new Error('Resume did not advance the saved or frozen range.'), {
                      code: job.trigger === 'migration' ? 'BILI_MIGRATION_FAILED' : 'RESUME_NO_PROGRESS',
                    });
                  }
                  const persisted = readResumableCompaction(engine.sessionState, session.id);
                  const progress = persisted?.jobId === job.jobId ? persisted : job;
                  writeResumableCompaction(engine.sessionState, session.id, {
                    ...progress, status: 'interrupted', remainingSeqs,
                    pauseAutoResume: false,
                    remainingSourceSha256: engine._sourceHashForSeqs(session, remainingSeqs),
                    completedNodes: Math.max(progress.completedNodes ?? 0, (job.completedNodes ?? 0) + job.remainingSeqs.length - remainingSeqs.length),
                    completedChunks: Math.max(progress.completedChunks ?? 0, (job.completedChunks ?? 0) + (result.compactionIds?.length ?? (result.compactionId ? 1 : 0))),
                  });
                  return { ...result, completed: false, remainingSeqsCount: remainingSeqs.length };
                }
                // As in the initial migration, only an ordinary tail may remain.
                if (job.trigger === 'migration' && detectBiliSession(session).detected) {
                  throw Object.assign(new Error('Resumed migration did not clear the foreign session format.'), {
                    code: 'BILI_MIGRATION_FAILED',
                  });
                }
                clearResumableCompaction(engine.sessionState, session.id);
                engine.clearSkipCompactionOnce?.(session);
                if (job.trigger === 'migration') {
                  const key = engine._keyOf(session);
                  engine._failures.delete(key);
                  engine._stopped.delete(key);
                  try {
                    engine.sessionState.update(session.id, (current) => clearBreakerState(current));
                  } catch {}
                  engine._trackUpdate(session, { messageKey: 'biliConvertResumedDone' });
                }
              }
              return result ?? skippedResume;
            };

            let resolveStarted;
            const startedPromise = new Promise((resolve) => {
              resolveStarted = resolve;
            });
            const runPromise = engine._trackRun(
              session,
              {
                trigger: job.trigger ?? 'manual',
                phase: job.trigger === 'migration' ? 'migrating' : 'planning',
                beforeTokens,
                currentTokens: beforeTokens,
                overallPercent: Math.max(
                  12,
                  Math.min(95, Math.round(12 + 84 * (progressScope.doneNodes / Math.max(1, progressScope.totalNodes)))),
                ),
                overallProcessedNodes: progressScope.doneNodes,
                overallTotalNodes: progressScope.totalNodes,
                overallProcessedTokens: progressScope.doneTokens,
                overallTotalTokens: progressScope.totalTokens,
              },
              (runId) => {
                resolveStarted(runId);
                return engine._progressScope.run(progressScope, () =>
                  engine._runWithCancel(session, runId, activeSignal, async (runSignal) => {
                    engine._agentBySession.set(session, effectiveAgent);
                    const innerDiagContext = {
                      trigger: job.trigger === 'migration' ? 'migration-resume' : 'resume',
                      commandId: options.sourceCommandId,
                      signal: runSignal,
                      reportContext: engine._diagnosticContext(effectiveAgent),
                      detached: isAsyncRolling,
                    };
                    return await engine.diagnostics.run(session, innerDiagContext, async () => {
                      try {
                        if (useMaintenance) {
                          try {
                            return await attachedAgent.runMaintenance(async (agentSignal) => {
                              const merged = combineSignals([agentSignal, runSignal]);
                              try {
                                return await executeResume(merged.signal);
                              } finally {
                                merged.dispose();
                              }
                            });
                          } catch (maintErr) {
                            if (isHostMaintenanceBusyError(maintErr) && maintErr && typeof maintErr === 'object') {
                              maintErr.code = 'busy';
                            }
                            throw maintErr;
                          }
                        }
                        return await executeResume(runSignal);
                      } catch (error) {
                        handledByRun = true;
                        if (error?.code === 'RECOVERY_REQUIRED') engine.clearSkipCompactionOnce?.(session);
                        if (isUserCancelledError(error, runSignal)) {
                          innerCancelled = true;
                        }
                        const phaseSnapshot =
                          engine.progressTracker?.snapshot?.(session?.id)?.phase ??
                          (job.trigger === 'migration' ? 'migrating' : 'planning');
                        const receipt = await captureFailureDiagnostic(
                          engine,
                          session,
                          error,
                          innerDiagContext,
                          runSignal,
                        );
                        handleResumeFailure(engine, session, effectiveAgent, job, error, runSignal, {
                          diagnosticId: receipt?.id ?? null,
                          phase: phaseSnapshot,
                        });
                        throw error;
                      }
                    });
                  }),
                );
              },
            );

            waveOwnsLock = true;
            options._onLockTransferred?.(runPromise);
            void runPromise.finally(() => engine._busy.delete(session)).catch(() => {});
            if (options.asyncRollingWave === true) {
              retainUntil(runPromise);
              runPromise.catch(() => {});
              const runId = await startedPromise;
              return {
                accepted: true,
                alreadyRunning: false,
                completed: false,
                runId: runId ?? null,
              };
            }

            const outcome = await runPromise;
            return outcome === skippedResume ? null : outcome;
          } catch (error) {
            if (error?.code === 'RECOVERY_REQUIRED') engine.clearSkipCompactionOnce?.(session);
            if (!handledByRun && shouldLogFailureWarning(error, activeSignal)) {
              const receipt = await captureFailureDiagnostic(engine, session, error, outerDiagContext, activeSignal);
              logStructuredFailureWarn(engine, {
                operation: 'resume',
                session,
                agent: preAgent,
                error,
                phase: 'preflight',
                diagnosticId: receipt?.id ?? null,
              });
            }
            throw error;
          }
        });
      } finally {
        if (!waveOwnsLock && !busyAlreadyHeld) engine._busy.delete(session);
      }
    }),
  );
}

export async function retryCompactionFor(engine, session, options = {}) {
  return engine._runWithActiveSignal(options.signal, (activeSignal, retainUntil) =>
    engine._withConfig(async () => {
      if (!session || typeof session !== 'object' || typeof session.id !== 'string' || !session.id) {
        throw Object.assign(new Error('Retry requires a valid loaded session.'), { code: 'INVALID_SESSION_ID' });
      }
      const transactionKey = `${engine.sessionState.root}:${JSON.stringify(session.id)}`;
      if (engine._busy.has(session) || activeTransactions.has(transactionKey) || engine.progressTracker?.hasActiveRun?.(session.id)) {
        if (options.idempotent === true) {
          return {
            accepted: true,
            alreadyRunning: true,
            completed: false,
            runId: engine.progressTracker?.snapshot?.(session.id)?.runId ?? null,
          };
        }
        throw Object.assign(new Error('Compaction or migration is already in progress for this session.'), {
          code: 'busy',
        });
      }

      // Reject a control action before diagnostics can overwrite the breaker's original cause.
      assertRetryAllowed(engine.sessionState.read(session.id, { bypassCache: true }));
      engine._busy.add(session);
      let lockTransferred = false;
      const preRetryAgent = engine._resolveLiveAgent(session, options.agent) ?? { session, options: {} };
      try {
        return await engine.diagnostics.run(
          session,
          {
            trigger: 'retry',
            commandId: options.sourceCommandId,
            signal: activeSignal,
            reportContext: engine._diagnosticContext(preRetryAgent),
          },
          async () => {
            engine._assertNoActiveBiliConflict(session, 'retry');
            const key = engine._keyOf(session);
            try {
              const recovery = await engine.recoverPending(session, false, 'interrupted', {
                allowStaleResumableReconcile: true,
              });
              if (recovery?.busy) {
                throw Object.assign(new Error('Compaction recovery is already in progress for this session.'), { code: 'busy' });
              }
              if ((await engine.journal.pending(session.id)).length > 0) {
                throw new Error('Unrecovered compaction journal entries remain; retry requires completed recovery.');
              }
            } catch (cause) {
              if (cause?.code === 'busy') throw cause;
              engine._addBounded(engine._recoveryBlocked, key);
              if (cause?.code === 'RECOVERY_REQUIRED') throw cause;
              throw Object.assign(new Error('Compaction recovery must finish before retrying; original journal retained.'), {
                code: 'RECOVERY_REQUIRED', cause,
              });
            }
            // Recovery can leave a bare continuation even when a job existed on entry.
            assertRetryAllowed(engine.sessionState.read(session.id, { bypassCache: true }));
            engine.sessionMemory?.cancel?.(session.id);
            engine._failures.delete(key);
            engine._stopped.delete(key);
            engine._recoveryBlocked.delete(key);
            try {
              engine.sessionState.update(session.id, (current) => clearBreakerState(current));
            } catch {
              /* continue with in-memory breaker reset */
            }

            const existingResumable = readResumableCompaction(engine.sessionState, session.id);
            if (existingResumable && existingResumable.status !== 'running') {
              const resumed = await engine.resumeCompactionFor(session, {
                ...options,
                signal: activeSignal,
                manualRetry: true,
                _busyAlreadyHeld: true,
                _onLockTransferred: (promise) => {
                  lockTransferred = true;
                  if (promise) retainUntil(promise);
                },
              });
              if (resumed || lockTransferred) return resumed;
            }

            const attachedAgent = engine._resolveLiveAgent(session, options.agent);
            const effectiveAgent = attachedAgent ?? { session, options: {} };
            const executeRetry = async (runSignal) => {
              if (typeof effectiveAgent.runMaintenance === 'function' && options.insideMaintenance !== true) {
                return await engine.diagnostics.run(
                  session,
                  {
                    trigger: 'manual',
                    commandId: options.sourceCommandId,
                    signal: runSignal,
                    reportContext: engine._diagnosticContext(effectiveAgent),
                    detached: options.asyncRollingWave === true,
                  },
                  () =>
                    engine.compactNow(effectiveAgent, runSignal, options.sourceCommandId, false, {
                      busyAlreadyHeld: true,
                    }),
                );
              }
              return await engine.diagnostics.run(
                session,
                {
                  trigger: 'manual',
                  commandId: options.sourceCommandId,
                  signal: runSignal,
                  reportContext: engine._diagnosticContext(effectiveAgent),
                  detached: options.asyncRollingWave === true,
                },
                () =>
                  engine._compactManual(effectiveAgent, runSignal, options.sourceCommandId, false, false, {
                    manualRetry: true,
                    busyAlreadyHeld: true,
                  }),
              );
            };

            let resolveStarted;
            const startedPromise = new Promise((resolve) => {
              resolveStarted = resolve;
            });
            const runPromise = engine._trackRun(
              session,
              { trigger: 'manual', phase: 'planning' },
              (runId) => {
                resolveStarted(runId);
                return engine._runWithCancel(session, runId, activeSignal, executeRetry);
              },
            );

            lockTransferred = true;
            void runPromise.finally(() => engine._busy.delete(session)).catch(() => {});
            if (options.asyncRollingWave === true) {
              retainUntil(runPromise);
              runPromise.catch(() => {});
              const runId = await startedPromise;
              return {
                accepted: true,
                alreadyRunning: false,
                completed: false,
                runId: runId ?? null,
              };
            }

            const result = await runPromise;
            return {
              accepted: true,
              alreadyRunning: false,
              completed: true,
              runId: engine.progressTracker?.snapshot?.(session.id)?.runId ?? null,
              result,
            };
          },
        );
      } finally {
        if (!lockTransferred) engine._busy.delete(session);
      }
    }),
  );
}
