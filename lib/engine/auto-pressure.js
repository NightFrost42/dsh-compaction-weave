// Admit and run pressure or overflow compaction, including estimation and deferrals.
// Recheck the shared lock after async preparation. Admission holds _busy through planning
// and execution until compactIfNeededInner releases it, even on failure.
// Idle rescue and audit gates live elsewhere. Never import ../engine.js.

import { randomUUID } from 'node:crypto';
import { isFatalAuthError } from '../concurrency.js';
import {
  computeAutomaticTargetTokens,
  resolveEffectiveMinimumReductionRatio,
  resolvePreserveRecentQuota,
} from '../config.js';
import { resolveScaledReservedCompletionTokens } from '../window.js';
import { safeErrorText } from '../redact.js';
import { clearResumableCompaction, readResumableCompaction, validateResumableCompaction } from '../state.js';
import { renderDelegatedTask, inspectCompactionEntryState, selectCompactableRange, selectSessionMemory, systemHead } from '../region.js';
import { commitObservationMask, planObservationMask } from '../observation-mask.js';
import {
  commitMicrocompact,
  estimateStage1Sweep,
  getProtectedParallelStartIndex,
  hasParallelPrefixHistory,
  inspectCheckpointOnlyPrefix,
  isTinyParallelPrefix,
  resolveOpenTurnBoundary,
  resolveProtectedParallelBoundary,
  resolveStage1Watermarks,
} from '../microcompact.js';
import {
  estimateDynamicCheckpointComponents,
  estimateOpenTurnCheckpointMargin,
  planPrefixOrDeepClearRange,
  resolveFirstAttemptDynamicEstimate,
  selectCachePreservingRange,
} from '../cache-policy.js';
import {
  continuationEligible,
  shouldStayInContinuationMode,
  selectBoundedContinuationRequirements,
  selectContinuationRange,
} from '../continuation.js';
import {
  assertPendingSource,
  clearUncommittedTailPendingContinuation,
  readPendingContinuation,
} from '../continuation-pending.js';
import { collectProgressFacts } from '../progress-facts.js';
import { collectWorkReport, scopeWorkReport } from '../work-report.js';
import { noteDiagnosticMeasurement } from '../failure-diagnostics.js';
import { traceStagePoint } from '../stage-trace.js';
import {
  AUDIT_KERNEL_VERSION,
  LIFECYCLE_RULES_VERSION,
  computeDeferralIdentity,
  computeSourceIdentityHash,
  precheckRequiredCheckpointFloor,
  estimateRequiredCheckpointFloor,
} from '../checkpoint-compile.js';
import { approxTokens } from '../meter.js';
import {
  canDeferBelowThresholdRound2Failure,
  canWidenContinuationFailure,
  captureSessionSurfaceSnapshot,
  combineBatchResults,
  createEffectiveView,
  estimateBulkChunkCount,
  hasNonDeferrableAutoError,
  hasRecoveryRequiredError,
  isBudgetExhaustedError,
  isContinuationSelectionBlocked,
  isContinuationSizeError,
  isSessionLockBusy,
  isUserCancelledError,
  nextCompactionId,
  resolveBulkFoldThreshold,
  resolveParallelContinuation,
  sameSessionSurfaceSnapshot,
} from './shared.js';
import {
  computeContinuationRetention,
  computeTopRetainedContributor,
  hardBudgetTokens,
  isOfficialDeepSeekPriorReasoningStrippedRoute,
  measureEffectiveRangeTokens,
  measureSeqsTokens,
  resolveEffectiveCapacityMeasurement,
} from './routing-budget.js';

export { DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE } from '../cache-policy.js';

const effectiveView = createEffectiveView(resolveEffectiveCapacityMeasurement);

function attachAutoPartialCommitFields(err, { session, state, fallbackCauseCode = null, retryableOverride = null }) {
  if (!err || typeof err !== 'object' || !Array.isArray(state?.chunkResults) || state.chunkResults.length === 0) {
    return err;
  }
  const liveNodes = new Set(session?.surface?.nodes ?? []);
  const remainingSeqsCount = Array.isArray(state.pendingOriginals)
    ? state.pendingOriginals.filter((seq) => liveNodes.has(seq)).length
    : 0;
  const causeCode =
    typeof fallbackCauseCode === 'string' && fallbackCauseCode
      ? fallbackCauseCode
      : (typeof err.causeCode === 'string' && err.causeCode ? err.causeCode : (typeof err.code === 'string' && err.code ? err.code : null));
  err.partialCommit = true;
  err.committedChunks = state.chunkResults.length;
  err.remainingSeqsCount = remainingSeqsCount;
  err.causeCode = causeCode;
  err.retryable = retryableOverride !== null ? retryableOverride : causeCode !== 'RECOVERY_REQUIRED';
  if (!Array.isArray(err.compactionIds) || err.compactionIds.length === 0) {
    err.compactionIds = [...state.chunkResults, ...state.foldResults].flatMap((r) => r.compactionIds ?? [r.compactionId]);
  }
  return err;
}

function buildCacheSelectionMeta(selectionMode, cacheOutcome) {
  if (!selectionMode && !cacheOutcome) return null;
  const meta = {};
  if (typeof selectionMode === 'string' && selectionMode) meta.mode = selectionMode;
  if (cacheOutcome?.outcome === 'miss' && typeof cacheOutcome.reason === 'string' && cacheOutcome.reason) {
    meta.missReason = cacheOutcome.reason;
  }
  if (Number.isFinite(cacheOutcome?.preservedPrefixTokens) && cacheOutcome.preservedPrefixTokens >= 0) {
    meta.preservedPrefixTokens = Math.round(cacheOutcome.preservedPrefixTokens);
  }
  if (Number.isSafeInteger(cacheOutcome?.reasoningBreakSeq) && cacheOutcome.reasoningBreakSeq >= 0) {
    meta.reasoningBreakSeq = cacheOutcome.reasoningBreakSeq;
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

function canDeferSoftDeepClearFailure(state, trigger, error, runSignal, cancelController) {
  return Boolean(
    state?.deepClearActive &&
      trigger === 'pressure' &&
      Array.isArray(state?.chunkResults) &&
      state.chunkResults.length > 0 &&
      !cancelController?.signal?.aborted &&
      canDeferBelowThresholdRound2Failure(error, runSignal),
  );
}

function isSingleCheckpointSpan(session, seqs) {
  return (
    Array.isArray(seqs) &&
    seqs.length === 1 &&
    session.deriveEventMessage(session.eventAt(seqs[0]))?.source?.kind === 'compact-checkpoint'
  );
}

function applyPlannedDeepClearState(state, planned, protectedBoundary) {
  state.lastCacheOutcome = planned.cacheOutcome;
  state.selectionMode = planned.mode;
  const active = Boolean(planned.deepClearActive && !protectedBoundary);
  state.deepClearActive = active;
  state.deepClearTargetTokens = active ? planned.deepClearTargetTokens : null;
}

function selectAutoBatchCandidateRange(engine, {
  session, fresh, retainTokens, spec, state, useDynamicEstimate,
  protectedBoundary, openTurnIdx, currentSurfaceNodes, canRelaxOpenTurn, priorReasoningStripped,
}) {
  let range = null;
  let cacheRangeSelected = false;
  if (!state.openTurnProtectionRelaxed) {
    const planned = planPrefixOrDeepClearRange({
      session,
      measurement: fresh,
      retainTokens,
      policy: spec.policy,
      spec,
      targetTokens: state.reductionTarget,
      dynamicEstimate: useDynamicEstimate,
      protectOpenTurn: true,
      alignToCompletedAssistantBoundary: true,
      maxEndExclusiveIdx: protectedBoundary?.boundaryIdx,
      allowOpenTurnDeepClear: !protectedBoundary,
      priorReasoningStripped,
    });
    cacheRangeSelected = planned.cacheRangeSelected;
    range = planned.range;
    applyPlannedDeepClearState(state, planned, protectedBoundary);
    if (
      planned.cacheOutcome?.outcome === 'miss' &&
      planned.cacheOutcome.reason &&
      planned.cacheOutcome.reason !== 'no-checkpoint'
    ) {
      engine.log('info', `prefix cache skipped (${planned.cacheOutcome.reason}); selection mode=${planned.mode}`);
    }
    if (planned.openTurnRelaxedForDeepClear) {
      state.openTurnProtectionRelaxed = true;
      state.selectedWithOpenTurnProtection = false;
      if (range) {
        traceStagePoint('openTurnProtectionRelaxed', {
          reason: 'broken-head-deep-clear',
          thresholdTokens: spec.thresholdTokens,
          deepClearTargetTokens: planned.deepClearTargetTokens,
          startSeq: range.start,
          endSeq: range.end,
        });
      }
    } else if (range && openTurnIdx !== null && currentSurfaceNodes.indexOf(range.end) < openTurnIdx) {
      state.selectedWithOpenTurnProtection = true;
    }
  }
  if (!range && canRelaxOpenTurn) {
    const relaxedPlanned = planPrefixOrDeepClearRange({
      session,
      measurement: fresh,
      retainTokens,
      policy: spec.policy,
      spec,
      targetTokens: state.reductionTarget,
      dynamicEstimate: useDynamicEstimate,
      protectOpenTurn: false,
      alignToCompletedAssistantBoundary: true,
      allowOpenTurnDeepClear: false,
      priorReasoningStripped,
    });
    state.openTurnProtectionRelaxed = true;
    state.selectedWithOpenTurnProtection = false;
    if (relaxedPlanned.range && currentSurfaceNodes.indexOf(relaxedPlanned.range.end) >= openTurnIdx) {
      cacheRangeSelected = relaxedPlanned.cacheRangeSelected;
      range = relaxedPlanned.range;
      applyPlannedDeepClearState(state, relaxedPlanned, null);
      traceStagePoint('openTurnProtectionRelaxed', {
        reason: 'over-threshold-no-prefix-range',
        thresholdTokens: spec.thresholdTokens,
        startSeq: range.start,
        endSeq: range.end,
      });
    }
  }
  return { range, cacheRangeSelected };
}

function recordTerminalContinuationFailure(engine, agent, session, error, signal) {
  if (error?._failureRecorded || error?.cause?._failureRecorded || signal?.aborted ||
      isUserCancelledError(error, signal)) return;
  engine._recordFailure(agent, session, error);
}

function canDiscardOwnedPendingOnError(engine, session, pending, error) {
  const accepted = engine._readPendingContinuationAcceptedPages(session, pending);
  return accepted === 0 || (error?.continuationCompleted === true && accepted !== null);
}

function clearOwnedUncommittedPending(
  engine,
  session,
  error,
  fallbackSeqs = null,
  { throwOnMismatch = false, canDeletePending = null, clearResumable = false } = {},
) {
  const expectedPendingId = typeof error?._continuationPendingId === 'string' ? error._continuationPendingId : null;
  const expectedSourceSha256 =
    typeof error?._continuationPendingSourceSha256 === 'string' ? error._continuationPendingSourceSha256 : null;
  const cleanupSeqs = Array.isArray(error?._continuationPendingSeqs) && error._continuationPendingSeqs.length > 0
    ? error._continuationPendingSeqs
    : (Array.isArray(fallbackSeqs) && fallbackSeqs.length > 0 ? fallbackSeqs : null);
  return clearUncommittedTailPendingContinuation(engine.sessionState, session, cleanupSeqs, {
    expectedPendingId,
    expectedSourceSha256,
    exactSeqs: Boolean(cleanupSeqs),
    requireExpectedIdentity: true,
    throwOnMismatch,
    canDeletePending,
    clearResumable,
  });
}

async function runAutoContinuationFallbackWaves(engine, {
  error, agent, session, spec, trigger, runSignal, contMeasure, measureAfterError,
  runWaves, syncAutoResumable, state,
}) {
  const canTryTailBounded =
    trigger === 'pressure' &&
    Number.isFinite(spec?.retainTokens) &&
    spec.retainTokens > 0 &&
    contMeasure &&
    hardBudgetTokens(contMeasure) < spec.messageBudgetTokens;
  let boundedOriginalSeqs = [];
  let tailEndSeq = null;
  if (canTryTailBounded) {
    let tailBound = null;
    try {
      tailBound = selectCompactableRange(session, contMeasure, spec.retainTokens, {
        alignToCompletedAssistantBoundary: false,
        protectOpenTurn: false,
      });
    } catch (selectionError) {
      if (hasNonDeferrableAutoError(selectionError, runSignal)) throw selectionError;
    }
    if (tailBound) {
      const nodesNow = session.surface?.nodes ?? [];
      const firstIdx = nodesNow.length && systemHead(session, nodesNow[0]) ? 1 : 0;
      const endIdx = nodesNow.indexOf(tailBound.end);
      const seqs = endIdx >= firstIdx ? nodesNow.slice(firstIdx, endIdx + 1) : [];
      if (seqs.length > 0 && !isSingleCheckpointSpan(session, seqs)) {
        boundedOriginalSeqs = seqs;
        tailEndSeq = tailBound.end;
      }
    }
  }
  const runFullWaves = () => runWaves({
    onWaveCommitted: () => {
      if (!state.resumableJob) return;
      const liveNow = session.surface?.nodes ?? [];
      const rem = liveNow.filter((seq, idx) => !(idx === 0 && systemHead(session, seq)));
      syncAutoResumable(rem, (state.resumableJob.completedChunks ?? 0) + 1, (state.resumableJob.waveCount ?? 0) + 1, []);
    },
  });
  if (tailEndSeq !== null) {
    const boundedResults = [];
    try {
      const contRun = await runWaves({
        endSeq: tailEndSeq,
        originalSeqs: boundedOriginalSeqs,
        collector: boundedResults,
        recordSelectionFailure: false,
        suppressNotSmallerFailureRecord: true,
        deferWidenableSizeFailureRecord: true,
        onWaveCommitted: () => {
          if (!state.resumableJob) return;
          const liveNow = new Set(session.surface?.nodes ?? []);
          const rem = boundedOriginalSeqs.filter((seq) => liveNow.has(seq));
          syncAutoResumable(rem, (state.resumableJob.completedChunks ?? 0) + 1, (state.resumableJob.waveCount ?? 0) + 1, []);
        },
      });
      if (contRun.results.length > 0) return contRun;
    } catch (boundedErr) {
      if (boundedResults.length || !canWidenContinuationFailure(boundedErr, runSignal)) {
        if (isContinuationSelectionBlocked(boundedErr, runSignal)) {
          recordTerminalContinuationFailure(engine, agent, session, boundedErr, runSignal);
        }
        throw boundedErr;
      }

      // An uncommitted size rejection belongs to the terminal attempt only.
      // Never widen on a stale price or let a failed cleanup start a new range.
      try {
        const fresh = await measureAfterError();
        if (!fresh || runSignal?.aborted) throw boundedErr;
        const stillPressured = fresh.totalTokens >= spec.thresholdTokens || hardBudgetTokens(fresh) >= spec.messageBudgetTokens;
        if (!stillPressured && error?.softCapacityTarget !== true && !state.chunkResults.length) throw boundedErr;
        clearOwnedUncommittedPending(engine, session, boundedErr, boundedOriginalSeqs, { throwOnMismatch: true });
        if (!stillPressured) return { entered: true, results: [], softTailDeferred: true };
        engine.log('warn', `tail-bounded continuation wave failed (${boundedErr.code}); widening to full continuation`);
        return await runFullWaves();
      } catch (terminalError) {
        recordTerminalContinuationFailure(engine, agent, session, terminalError, runSignal);
        throw terminalError;
      }
    }
  }
  return runFullWaves();
}

function openTurnRangeOptions(measurement, spec, targetTokens) {
  return {
    protectOpenTurn: true,
    currentTotalTokens: measurement?.totalTokens,
    targetTokens,
    minimumReductionRatio: resolveEffectiveMinimumReductionRatio(spec?.policy, spec),
    estimatedCheckpointMargin: estimateOpenTurnCheckpointMargin(spec?.policy, spec),
  };
}

function computeCriticalWatermark({ thresholdTokens, messageBudgetTokens }) {
  return Math.min(messageBudgetTokens, Math.max(thresholdTokens, Math.ceil(thresholdTokens * 1.15)));
}

function shouldDeferPressure(engine, session, spec, total) {
  const prior = engine._softHysteresisFloor?.get(session);
  if (!prior) return false;
  const allowance = Math.max(4096, Math.floor(spec.thresholdTokens * 0.05));
  return prior.thresholdTokens === spec.thresholdTokens && prior.messageBudgetTokens === spec.messageBudgetTokens &&
    prior.replaceGeneration === (session.surface?.replaceGeneration ?? 0) &&
    total < computeCriticalWatermark(spec) && total - prior.floorTokens <= allowance;
}

function canRetainShrunkBatch(spec, state, measured) {
  if (state.trigger !== 'pressure' || !state.chunkResults.length || !measured) return false;
  const minimum = Math.max(1, Math.floor(state.initialTotalTokens * resolveEffectiveMinimumReductionRatio(spec.policy, spec)));
  return hardBudgetTokens(measured) < spec.messageBudgetTokens &&
    measured.totalTokens < computeCriticalWatermark(spec) &&
    state.initialTotalTokens - measured.totalTokens >= minimum &&
    (measured.totalTokens >= spec.thresholdTokens || measured.totalTokens > state.reductionTarget);
}

async function prepareAutoCompaction(engine, agent, session, trigger, signal) {
  if (engine._isOrphanAwaitingConfirmation(session)) return null;
  engine._restoreState(session);
  const stopped = engine._stopped.has(engine._keyOf(session));
  if (signal?.aborted || isSessionLockBusy(engine, session).busy) return null;
  const pendingResumable = readResumableCompaction(engine.sessionState, session.id);
  if (pendingResumable?.status === 'paused_budget') {
    throw Object.assign(new Error('Continuation budget paused. Use /compact resume or /compact discard.'), {
      code: 'CONTINUATION_CALL_BUDGET', continuationProgress: { requestsThisAttempt: 0, acceptedPagesThisAttempt: 0 },
    });
  }
  if (pendingResumable?.trigger === 'migration') {
    engine.log(
      'warn',
      `skipping automatic ${trigger} compaction while saved checkpoint (${pendingResumable.jobId}) waits for /compact resume or /compact discard`,
    );
    return null;
  }
  let pendingContinuation = readPendingContinuation(engine.sessionState, session);
  if (pendingContinuation) {
    await engine.recoverPending(session);
    pendingContinuation = readPendingContinuation(engine.sessionState, session);
  }

  const grossMeasurement = await engine._measure(session);
  if (!grossMeasurement) return null;

  let spec;
  try {
    spec = await engine._resolveSpec(agent, grossMeasurement, signal);
  } catch (error) {
    if (!stopped && !isUserCancelledError(error, signal)) engine._recordFailure(agent, session, error);
    throw error;
  }
  if (!spec) return null;

  const { effectiveMeasurement: initialMeasurement } = resolveEffectiveCapacityMeasurement(
    engine,
    session,
    grossMeasurement,
    agent,
  );
  let measurement = initialMeasurement;
  const hardTotal = hardBudgetTokens(measurement);
  const atBudget = hardTotal >= spec.messageBudgetTokens;
  const thresholdWall =
    Number.isFinite(spec.thresholdTokens) && spec.thresholdTokens > 0
      ? Math.min(spec.messageBudgetTokens, Math.ceil(spec.thresholdTokens * 1.15))
      : spec.messageBudgetTokens;
  const atThresholdWall = hardTotal >= thresholdWall;
  let disableDownwardBpeDrift = false;
  if (atThresholdWall && (measurement.bpeDriftReducedTokens ?? 0) > 0) {
    measurement = resolveEffectiveCapacityMeasurement(
      engine,
      session,
      grossMeasurement,
      agent,
      { allowDownwardBpeDrift: false },
    ).effectiveMeasurement;
    disableDownwardBpeDrift = true;
  }
  const total = measurement.totalTokens;
  if (
    trigger === 'pressure' &&
    pendingResumable?.pauseAutoResume === true &&
    !atBudget &&
    !atThresholdWall &&
    Number.isFinite(spec.thresholdTokens) &&
    total < spec.thresholdTokens
  ) {
    engine.log(
      'warn',
      `skipping automatic continuation/pressure while deferred checkpoint (${pendingResumable.jobId}) waits above trigger or manual resume (${total} < ${spec.thresholdTokens})`,
    );
    return null;
  }
  if (!atBudget && !atThresholdWall && !stopped && trigger === 'pressure' && !pendingContinuation && shouldDeferPressure(engine, session, spec, total)) return null;
  engine._softHysteresisFloor?.delete(session);
  noteDiagnosticMeasurement(grossMeasurement, { spec });
  if (stopped) {
    const state = engine._restoreState(session);
    if (pendingContinuation || (trigger === 'pressure' && (atBudget || total >= spec.thresholdTokens))) {
      const action = engine.config.pressureBreakerAction ?? 'confirm';
      const bypassed = state?.breakerBypassed === true;
      const canBypass =
        !pendingContinuation &&
        trigger === 'pressure' &&
        hardTotal < spec.messageBudgetTokens &&
        (action === 'degrade' || (action === 'confirm' && bypassed));
      if (canBypass) {
        engine.log(
          'warn',
          `pressure compaction skipped under active circuit breaker (action=${action}, bypassed=${bypassed}, total=${hardTotal} < budget=${spec.messageBudgetTokens})`,
        );
        return null;
      }
      throw engine._automaticFailure(session, { code: 'COMPACTION_STOPPED' });
    }
    return null;
  }
  if (trigger === 'pressure' && !pendingContinuation) {
    if (!atBudget && !atThresholdWall && total < spec.thresholdTokens) return null;
    if (measurement.precision !== 'priced' && engine.config.debug) {
      engine.log('info', `token measurement is ${measurement.precision} (not exact); total ${total} vs threshold ${spec.thresholdTokens}`);
    }
    if (engine.config.debug) {
      const working = spec.largeWindowSoftCapApplied ? spec.workingWindow : spec.contextWindow;
      const reserved = spec.largeWindowSoftCapApplied ? resolveScaledReservedCompletionTokens({
        safetyWindow: working, adapterWindow: spec.contextWindow, rawReserved: spec.rawReservedCompletionTokens ?? (spec.contextWindow - spec.messageBudgetTokens),
        matchedMap: { value: working },
      }) : spec.contextWindow - spec.messageBudgetTokens;
      const cap = spec.largeWindowSoftCapApplied ? `working window ${working} (soft cap), ` : '';
      engine.log(
        'info',
        `capacity: window ${spec.contextWindow}, ${cap}reserved output ${reserved}, ` +
          `message budget ${working - reserved}, headroom ${working - reserved - spec.pressureBudgetTokens}, ` +
          `trigger at ${spec.thresholdTokens}, current input ${total}`,
      );
    }
    if (engine.config.minGrowthTokens > 0) {
      const last = engine._lastTotal.get(session);
      const prevThreshold = engine._lastThreshold?.get(session);
      const windowShrank = typeof prevThreshold === 'number' && spec.thresholdTokens < prevThreshold;
      if (
        !windowShrank &&
        !atThresholdWall &&
        typeof last === 'number' &&
        last < spec.thresholdTokens &&
        hardTotal < spec.messageBudgetTokens &&
        total - last < engine.config.minGrowthTokens
      ) {
        return null;
      }
    }
    engine._lastThreshold?.set(session, spec.thresholdTokens);
  }

  engine._assertNoActiveBiliConflict(session, trigger);

  const initialReductionTarget = computeAutomaticTargetTokens(measurement.totalTokens, spec);
  noteDiagnosticMeasurement(measurement, { thresholdTokens: spec.thresholdTokens, targetTokens: initialReductionTarget });
  const entryTurn = inspectCompactionEntryState(session).openTurn;
  const initialSurfaceNodes = session.surface?.nodes ?? [];
  if (!pendingContinuation && trigger === 'pressure' && hardTotal < spec.messageBudgetTokens && !spec.policy.continuationEnabled) {
    const prefix = inspectCheckpointOnlyPrefix(session, initialSurfaceNodes);
    if (prefix) {
      traceStagePoint('secondaryPrecheck', { precheck: true, reason: 'checkpoint-only', ...prefix });
      engine.log('info', 'pressure compaction skipped: surface has only the latest checkpoint with no new shrinkable history');
      return null;
    }
  }

  if (engine._disposed || signal?.aborted || isSessionLockBusy(engine, session).busy) return null;
  if (engine._isOrphanAwaitingConfirmation(session, engine.sessionState.read(session.id, { bypassCache: true }))) return null;

  engine._busy.add(session);
  return {
    measurement,
    spec,
    pendingContinuation,
    initialReductionTarget,
    entryTurn,
    initialSurfaceNodes,
    disableDownwardBpeDrift,
  };
}

async function planAdmittedAutoCompaction(engine, agent, session, trigger, signal, admission) {
  const { measurement, spec, pendingContinuation, initialReductionTarget, initialSurfaceNodes } = admission;
  engine._agentBySession.set(session, agent);
  if (trigger === 'context-overflow' || pendingContinuation || spec.policy?.sessionMemoryEnabled !== true) {
    engine.sessionMemory?.cancel?.(session.id);
  }
  const protectedBoundary = trigger === 'pressure' && !pendingContinuation
    ? resolveProtectedParallelBoundary(session, measurement, spec) : null;
  let initialTargetRange = pendingContinuation
    ? { start: pendingContinuation.seqs[0], end: pendingContinuation.seqs.at(-1) }
    : null;
  if (!pendingContinuation && (!protectedBoundary || hasParallelPrefixHistory(session, protectedBoundary))) {
    const maxEndExclusiveIdx = protectedBoundary?.boundaryIdx;
    const priorReasoningStripped = isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent, spec.policy);
    initialTargetRange = planPrefixOrDeepClearRange({
      session,
      measurement,
      retainTokens: spec.retainTokens,
      policy: spec.policy,
      spec,
      targetTokens: initialReductionTarget,
      dynamicEstimate: resolveFirstAttemptDynamicEstimate(spec.policy, engine._dynamicCheckpointEstimateOverride),
      protectOpenTurn: true,
      alignToCompletedAssistantBoundary: true,
      maxEndExclusiveIdx,
      allowOpenTurnDeepClear: !protectedBoundary,
      priorReasoningStripped,
    }).range;
    if (!initialTargetRange) {
      const endSeq = protectedBoundary ? initialSurfaceNodes[maxEndExclusiveIdx - 1] : undefined;
      try { initialTargetRange = selectContinuationRange(session, { endSeq }); } catch { initialTargetRange = null; }
    }
  }
  const preHookResult = await engine._runPreCompactHook({
    session,
    trigger,
    manual: false,
    focusInstruction: '',
    totalTokens: measurement.totalTokens,
    range: initialTargetRange,
    continuation: Boolean(pendingContinuation),
    signal,
  });
  if (preHookResult.cancelled) return null;
  const initialTargetSeqs = initialTargetRange
    ? initialSurfaceNodes.slice(initialSurfaceNodes.indexOf(initialTargetRange.start), initialSurfaceNodes.indexOf(initialTargetRange.end) + 1)
    : protectedBoundary ? [] : initialSurfaceNodes.filter((seq, idx) => !(idx === 0 && systemHead(session, seq)));
  return { ...admission, preHookResult, initialTargetRange, initialTargetSeqs };
}

function finishStage1EarlyReturn(lastMasked, maskedIds, totalSaved, startTokens, afterTokens) {
  const beforeTokens = startTokens > 0 ? startTokens : afterTokens + totalSaved;
  const telemetry = {
    stagePath: 's1-mask',
    summaryInputMode: 'none',
    beforeTokens,
    afterTokens,
    compressionRatio: afterTokens > 0 && beforeTokens > 0 ? Number((beforeTokens / afterTokens).toFixed(2)) : 1,
    auditRejectCount: 0,
    auditFallbackUsed: false,
  };
  const checkpointBreakdownBytes = { proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 };
  const earlyReturn = {
    ...lastMasked,
    ...(maskedIds.length > 1 && { compactionIds: maskedIds, shadowedTokenCount: totalSaved }),
    ...telemetry,
    checkpointBreakdownBytes,
  };
  traceStagePoint('compactionTelemetry', { ...telemetry, ...checkpointBreakdownBytes });
  noteDiagnosticMeasurement(earlyReturn, { stage: 'telemetry' });
  return { hasEarlyReturn: true, earlyReturn };
}

async function runAutoStage1Masking(
  engine,
  {
    agent,
    session,
    spec,
    trigger,
    pendingContinuation,
    currentMeasurement,
    initialReductionTarget,
    initialTargetRange,
    initialTargetSeqs,
    effectiveFocus,
    additionalContext,
    progressScope,
    runSignal,
    disableDownwardBpeDrift = false,
  },
) {
  let measurement = currentMeasurement;
  let reductionTarget = initialReductionTarget;
  const unmasked = { hasEarlyReturn: false, currentMeasurement, reductionTarget };
  if (pendingContinuation) return unmasked;
  const stage1ToggleEnabled =
    spec.policy.observationMaskingEnabled !== false || spec.policy.microcompactEnabled !== false;
  const stage1Capable = Boolean(
    stage1ToggleEnabled &&
      spec.policy.archiveEnabled &&
      (engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable)),
  );
  const protectedBoundary = trigger === 'pressure' ? resolveProtectedParallelBoundary(session, measurement, spec) : null;
  const hasStage2Candidates = initialTargetSeqs.length > 0 && (
    !protectedBoundary || (hasParallelPrefixHistory(session, protectedBoundary) &&
      !shouldDeferParallelPrefix(engine, session, spec, measurement, initialTargetSeqs))
  );
  const sweepOptions = {
    session,
    retainTokens: spec.retainTokens,
    policy: spec.policy,
    spec,
    mode: 'pressure',
    hasStage2Candidates,
  };
  // The ID appears in priced stubs, so preview and commit must use the same one.
  const firstPassCompactionId = nextCompactionId();
  if (trigger === 'pressure' && spec.policy?.sessionMemoryEnabled === true && !effectiveFocus) {
    const preview = stage1Capable
      ? estimateStage1Sweep({
          ...sweepOptions,
          measurement,
          compactionId: firstPassCompactionId,
          previewOnly: true,
        })
      : null;
    if (preview?.deferForParallel && initialTargetSeqs.length === 0) return { hasEarlyReturn: true, earlyReturn: null };
    if (preview?.sufficient) {
      traceStagePoint('sessionMemorySkip', {
        reason: 'stage1-sufficient',
        tokens: measurement.totalTokens,
        saved: preview.estimatedTotalSaved,
        target: preview.watermarks.exitCeiling,
      });
      engine.sessionMemory?.cancel?.(session.id);
    } else {
      if (engine.sessionMemory?.inFlight?.has?.(session.id)) {
        await engine._awaitOrCancelSessionMemory(session, spec.policy, runSignal, {
          trigger,
          continuation: false,
          focusInstruction: effectiveFocus,
          additionalContext,
          expectedStartSeq: initialTargetRange?.start,
          expectedEndSeq: initialTargetRange?.end,
          candidateSeqs: initialTargetSeqs,
        });
      }
      if (
        initialTargetSeqs.length > 0 &&
        engine.sessionMemory?.matchForSpan?.(session, initialTargetSeqs, spec.policy, { allowPrefixSplit: true, spec })
      ) {
        return unmasked;
      }
    }
  }
  if (!stage1Capable) return unmasked;

  const stage1StartTokens = measurement?.totalTokens ?? 0;
  const { lowWatermark, exitCeiling } = resolveStage1Watermarks(spec);
  const flushSession = typeof engine.ctx.sessions?.flush === 'function' ? (targetSession) => engine._flushSession(targetSession) : null;
  let totalMaskedCount = 0;
  let totalMaskedSaved = 0;
  let lastMasked = null;
  const maskedIds = [];
  for (let maskPass = 0; maskPass < 6; maskPass += 1) {
    runSignal?.throwIfAborted?.();
    const sweep = estimateStage1Sweep({
      ...sweepOptions,
      measurement,
      protectUnservedParallel: trigger === 'pressure',
      compactionId: maskPass === 0 ? firstPassCompactionId : nextCompactionId(),
    });
    if (maskPass === 0 && trigger === 'pressure' && sweep.skippedForLowCacheRoi) {
      traceStagePoint('stage1SkipLowCacheRoi', {
        totalTokens: measurement.totalTokens,
        estimatedTotalSaved: sweep.estimatedTotalSaved,
        invalidatedSuffixTokens: sweep.invalidatedSuffixTokens,
        lowWatermark,
      });
      break;
    }
    // A deferred first pass still leaves closed history eligible for summary.
    if (sweep.deferForParallel && hardBudgetTokens(measurement) < spec.messageBudgetTokens) {
      if (totalMaskedCount > 0 && lastMasked) {
        return finishStage1EarlyReturn(lastMasked, maskedIds, totalMaskedSaved, stage1StartTokens, measurement.totalTokens);
      }
      if (!initialTargetSeqs.length) return { hasEarlyReturn: true, earlyReturn: null };
      break;
    }
    if (!sweep.hasCandidates) break;
    if (maskPass === 0 && trigger === 'pressure') {
      if (!sweep.shouldEnter) break;
    } else if (maskPass > 0 && measurement.totalTokens <= lowWatermark) {
      break;
    }
    const activePlan = sweep.microPlan ?? sweep.maskPlan;
    const commitStage1 = sweep.microPlan ? commitMicrocompact : commitObservationMask;
    engine._trackUpdate(session, {
      phase: 'masking',
      overallPercent: Math.min(11, 6 + maskPass),
      maskedCount: totalMaskedCount,
      maskedTokensSaved: totalMaskedSaved,
      overallProcessedTokens: totalMaskedSaved,
      currentTokens: measurement.totalTokens,
      targetTokens: lowWatermark,
    });
    let masked;
    try {
      masked = await commitStage1({
        session,
        plan: activePlan,
        archive: engine.archive,
        log: (level, msg) => engine.log(level, msg),
        flushSession,
        signal: runSignal,
      });
    } catch (error) {
      if (!isUserCancelledError(error, runSignal)) engine._recordFailure(agent, session, error);
      throw error;
    }
    if (!masked) break;
    engine._invalidateSessionMemory(
      session.id,
      Array.isArray(masked.maskedSeqs) && masked.maskedSeqs.length > 0
        ? { session, affectedSeqs: masked.maskedSeqs, reason: 'stage1-mask' }
        : { force: true, reason: 'stage1-mask' },
    );
    lastMasked = masked;
    maskedIds.push(masked.compactionId);
    totalMaskedCount += activePlan.targets.length;
    totalMaskedSaved += masked.shadowedTokenCount ?? activePlan.totalTokensSaved;
    const prevTokens = measurement.totalTokens;
    const rawAfterMask = await engine._measure(session);
    const afterMask = disableDownwardBpeDrift
      ? (rawAfterMask ? resolveEffectiveCapacityMeasurement(engine, session, rawAfterMask, agent, { allowDownwardBpeDrift: false }).effectiveMeasurement ?? rawAfterMask : rawAfterMask)
      : effectiveView(engine, session, rawAfterMask, agent);
    if (!afterMask) break;
    measurement = afterMask;
    engine._lastTotal.set(session, afterMask.totalTokens);
    reductionTarget = computeAutomaticTargetTokens(measurement.totalTokens, spec);
    noteDiagnosticMeasurement(measurement, { thresholdTokens: spec.thresholdTokens, targetTokens: reductionTarget });
    engine._trackUpdate(session, {
      phase: 'masking',
      overallPercent: Math.min(12, 7 + maskPass),
      maskedCount: totalMaskedCount,
      maskedTokensSaved: totalMaskedSaved,
      overallProcessedTokens: totalMaskedSaved,
      currentTokens: afterMask.totalTokens,
      targetTokens: lowWatermark,
    });
    if (afterMask.totalTokens >= prevTokens) break;
    if (measurement.totalTokens <= lowWatermark) break;
  }
  if (
    totalMaskedCount > 0 &&
    lastMasked &&
    measurement.totalTokens <= exitCeiling &&
    hardBudgetTokens(measurement) < spec.messageBudgetTokens
  ) {
    return finishStage1EarlyReturn(lastMasked, maskedIds, totalMaskedSaved, stage1StartTokens, measurement.totalTokens);
  }
  if (totalMaskedCount > 0) {
    const postMaskNodes = session.surface?.nodes ?? [];
    const postMaskBoundary = trigger === 'pressure' ? resolveProtectedParallelBoundary(session, measurement, spec) : null;
    const priorReasoningStripped = isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent, spec.policy);
    const postMaskRange = planPrefixOrDeepClearRange({
      session,
      measurement,
      retainTokens: spec.retainTokens,
      policy: spec.policy,
      spec,
      targetTokens: reductionTarget,
      dynamicEstimate: resolveFirstAttemptDynamicEstimate(spec.policy, engine._dynamicCheckpointEstimateOverride),
      protectOpenTurn: true,
      alignToCompletedAssistantBoundary: true,
      maxEndExclusiveIdx: postMaskBoundary?.boundaryIdx,
      allowOpenTurnDeepClear: !postMaskBoundary,
      priorReasoningStripped,
    }).range;
    const postMaskSeqs = postMaskRange
      ? postMaskNodes.slice(postMaskNodes.indexOf(postMaskRange.start), postMaskNodes.indexOf(postMaskRange.end) + 1)
      : postMaskNodes.filter((seq, idx) => !(idx === 0 && systemHead(session, seq)));
    engine._syncProgressScopeAfterMask(progressScope, session, postMaskSeqs, totalMaskedSaved);
  }
  return { hasEarlyReturn: false, currentMeasurement: measurement, reductionTarget };
}

function estimateRetainedTailTokens(session, measured) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || !measured || typeof measured !== 'object') return null;
  const tokensBySeq = new Map();
  if (measured.pricedBySeq instanceof Map) {
    for (const [seq, tokens] of measured.pricedBySeq) {
      if (typeof seq === 'number' && Number.isFinite(tokens) && tokens >= 0) tokensBySeq.set(seq, tokens);
    }
  }
  if (Array.isArray(measured.nodes)) {
    for (const node of measured.nodes) {
      if (node && typeof node === 'object' && typeof node.seq === 'number' && typeof node.tokens === 'number' && Number.isFinite(node.tokens) && node.tokens >= 0) {
        tokensBySeq.set(node.seq, node.tokens);
      }
    }
  }
  if (Array.isArray(measured.pricedNodes)) {
    for (const node of measured.pricedNodes) {
      if (node && typeof node === 'object' && typeof node.seq === 'number' && typeof node.tokens === 'number' && Number.isFinite(node.tokens) && node.tokens >= 0) {
        tokensBySeq.set(node.seq, node.tokens);
      }
    }
  }
  const firstIdx = nodes.length > 0 && systemHead(session, nodes[0]) !== undefined ? 1 : 0;
  let tailStartIdx = firstIdx;
  for (let i = nodes.length - 1; i >= firstIdx; i -= 1) {
    const event = typeof session?.eventAt === 'function' ? session.eventAt(nodes[i]) : undefined;
    if (
      event?.type === 'compact/checkpoint' ||
      event?.data?.source?.kind === 'compact-checkpoint' ||
      event?.data?.message?.source?.kind === 'compact-checkpoint'
    ) {
      tailStartIdx = i + 1;
      break;
    }
  }
  if (tailStartIdx >= nodes.length) return tailStartIdx > firstIdx ? 0 : null;
  let sum = 0;
  let counted = 0;
  for (let i = tailStartIdx; i < nodes.length; i += 1) {
    const t = tokensBySeq.get(nodes[i]);
    if (typeof t === 'number' && Number.isFinite(t) && t >= 0) {
      sum += t;
      counted += 1;
    }
  }
  return counted > 0 ? Math.max(0, Math.round(sum)) : null;
}

function buildCapacityBlockedMeta(session, spec, state, measured, capacityReason) {
  const nonNegInt = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  const measuredTokens = nonNegInt(capacityReason === 'over-message-budget' ? hardBudgetTokens(measured) : measured?.totalTokens);
  const targetTokens = nonNegInt(state?.reductionTarget);
  const messageBudgetTokens = nonNegInt(spec?.messageBudgetTokens);
  const thresholdTokens = nonNegInt(spec?.thresholdTokens);
  const retainTokens = nonNegInt(spec?.retainTokens);
  const retainedTailTokens = estimateRetainedTailTokens(session, measured);
  const minRed = resolveEffectiveMinimumReductionRatio(spec?.policy, spec);
  return {
    capacityReason,
    ...(measuredTokens !== null ? { measuredTokens } : {}),
    ...(targetTokens !== null ? { targetTokens } : {}),
    ...(messageBudgetTokens !== null ? { messageBudgetTokens } : {}),
    ...(thresholdTokens !== null ? { thresholdTokens } : {}),
    ...(retainTokens !== null ? { retainTokens } : {}),
    ...(retainedTailTokens !== null ? { retainedTailTokens } : {}),
    ...(typeof minRed === 'number' && Number.isFinite(minRed) && minRed >= 0 && minRed <= 1
      ? { minimumReductionRatio: minRed }
      : {}),
    committedChunks: Array.isArray(state?.chunkResults) ? state.chunkResults.length : 0,
  };
}

async function measureAutoBatch(engine, session, agent, state = null) {
  const snapshot = captureSessionSurfaceSnapshot(session);
  const raw = await engine._measure(session);
  if (!sameSessionSurfaceSnapshot(snapshot, session)) return null;
  const measured = state?.disableDownwardBpeDrift
    ? (raw ? resolveEffectiveCapacityMeasurement(engine, session, raw, agent, { allowDownwardBpeDrift: false }).effectiveMeasurement ?? raw : raw)
    : effectiveView(engine, session, raw, agent);
  if (!Number.isFinite(measured?.totalTokens) || !Number.isFinite(hardBudgetTokens(measured))) return null;
  if (state) {
    state.lastMeasurement = measured;
    state.lastMeasurementSurface = snapshot;
  }
  return measured;
}

function clearAutoResumable(engine, session, state) {
  clearResumableCompaction(engine.sessionState, session.id);
  state.resumableJob = null;
}

function finishRetainedBatch(engine, session, state) {
  if (state.resumableJob) clearAutoResumable(engine, session, state);
  if (!state.lastResult && session?.id) engine.progressTracker?.clear?.(session.id);
  return state.lastResult;
}

function finishAutoBatch(engine, session, spec, state, measured, batchCause = null) {
  const hardTotal = hardBudgetTokens(measured);
  if (state.trigger === 'pressure' && hardTotal < spec.messageBudgetTokens &&
      resolveProtectedParallelBoundary(session, measured, spec) !== null) {
    return batchCause === null ? finishRetainedBatch(engine, session, state) : state.lastResult;
  }
  const canSwitchToContinuation = Boolean(
    spec.policy.continuationEnabled &&
      spec.policy.archiveEnabled &&
      (engine.historyToolsAvailableFor?.(session) ?? Boolean(engine.historyToolsAvailable)),
  );
  if (batchCause === null && canRetainShrunkBatch(spec, state, measured)) {
    const floor = { floorTokens: measured.totalTokens, thresholdTokens: spec.thresholdTokens,
      messageBudgetTokens: spec.messageBudgetTokens, replaceGeneration: session.surface?.replaceGeneration ?? 0 };
    engine._softHysteresisFloor?.set(session, floor);
    traceStagePoint('autoBatchSoftTargetDeferred', {
      reason: 'shrunk-within-soft-hysteresis', ...floor, initialTotalTokens: state.initialTotalTokens,
    });
    return finishRetainedBatch(engine, session, state);
  }
  if (state.lastResult && measured && hardTotal < spec.messageBudgetTokens && measured.totalTokens > state.reductionTarget) {
    if (state.deepClearActive && state.trigger === 'pressure' && measured.totalTokens < spec.thresholdTokens) {
      if (batchCause === null) {
        traceStagePoint('autoBatchSoftTargetDeferred', {
          reason: 'deep-clear-soft-target-below-threshold',
          measuredTokens: measured.totalTokens,
          targetTokens: resolveAutoStopTargetTokens(state),
          thresholdTokens: spec.thresholdTokens,
          messageBudgetTokens: spec.messageBudgetTokens,
        });
        return finishRetainedBatch(engine, session, state);
      }
      return state.lastResult;
    }
    if (
      batchCause === null &&
      state.trigger === 'pressure' &&
      measured.totalTokens < spec.thresholdTokens &&
      resolveOpenTurnBoundary(session).openTurnIdx !== null
    ) {
      traceStagePoint('autoBatchSoftTargetDeferred', {
        reason: 'open-turn-below-threshold',
        measuredTokens: measured.totalTokens,
        targetTokens: state.reductionTarget,
        thresholdTokens: spec.thresholdTokens,
        messageBudgetTokens: spec.messageBudgetTokens,
      });
      engine.log(
        'warn',
        `compaction soft reduction target unmet with open turn (${measured.totalTokens} > ${state.reductionTarget}, below threshold ${spec.thresholdTokens}); keeping committed prefix without continuation`,
      );
      return finishRetainedBatch(engine, session, state);
    }
    if (canSwitchToContinuation) {
      throw Object.assign(new Error('Compaction leaves too little headroom for stable prefix reuse; switching to bounded continuation.'), {
        code: 'COMPACTION_CAPACITY_BLOCKED',
        softCapacityTarget: batchCause === null,
        softFallbackResult: state.lastResult,
        ...buildCapacityBlockedMeta(session, spec, state, measured, 'reduction-target-not-met'),
        ...(batchCause ? { cause: batchCause } : {}),
      });
    }
    traceStagePoint('autoBatchSoftTargetDeferred', {
      reason: 'reduction-target-not-met',
      measuredTokens: measured.totalTokens,
      targetTokens: state.reductionTarget,
      messageBudgetTokens: spec.messageBudgetTokens,
    });
    engine.log(
      'warn',
      `compaction soft reduction target unmet (${measured.totalTokens} > ${state.reductionTarget}, within message budget ${spec.messageBudgetTokens}); continuing non-fatally`,
    );
    return batchCause !== null ? state.lastResult : finishRetainedBatch(engine, session, state);
  }
  if (
    batchCause === null &&
    state.deepClearActive &&
    state.trigger === 'pressure' &&
    state.lastResult &&
    measured &&
    hardTotal < spec.messageBudgetTokens &&
    measured.totalTokens < spec.thresholdTokens &&
    Number.isFinite(state.deepClearTargetTokens) &&
    measured.totalTokens > state.deepClearTargetTokens
  ) {
    traceStagePoint('autoBatchSoftTargetDeferred', {
      reason: 'deep-clear-soft-target-below-threshold',
      measuredTokens: measured.totalTokens,
      targetTokens: state.deepClearTargetTokens,
      thresholdTokens: spec.thresholdTokens,
      messageBudgetTokens: spec.messageBudgetTokens,
    });
    return finishRetainedBatch(engine, session, state);
  }
  const overMessageBudget = hardTotal >= spec.messageBudgetTokens;
  if (measured && (overMessageBudget || (canSwitchToContinuation && measured.totalTokens >= spec.thresholdTokens))) {
    const limitDesc = overMessageBudget
      ? `${spec.messageBudgetTokens} message budget`
      : `${spec.thresholdTokens} compaction threshold (message budget ${spec.messageBudgetTokens})`;
    const suffix = batchCause?.message ? ` (cause: ${batchCause.message})` : '';
    const error = new Error(
      `compaction cannot fit the next main request: ${overMessageBudget ? hardTotal : measured.totalTokens} estimated input tokens >= ${limitDesc}; ${state.chunkResults.length} chunks committed, remaining history retained; use /compact or a larger-capacity target${suffix}`,
    );
    error.code = 'COMPACTION_CAPACITY_BLOCKED';
    error.compactionIds = [...state.chunkResults, ...state.foldResults].flatMap((r) => r.compactionIds ?? [r.compactionId]);
    Object.assign(
      error,
      buildCapacityBlockedMeta(session, spec, state, measured, overMessageBudget ? 'over-message-budget' : 'over-threshold'),
    );
    if (!overMessageBudget && batchCause === null) {
      error.softCapacityTarget = true;
      error.softFallbackResult = state.lastResult ?? null;
    }
    if (batchCause) error.cause = batchCause;
    throw error;
  }
  if (measured && hardTotal < spec.messageBudgetTokens && measured.totalTokens >= spec.thresholdTokens && !canSwitchToContinuation) {
    traceStagePoint('autoBatchSoftTargetDeferred', {
      reason: 'over-threshold',
      measuredTokens: measured.totalTokens,
      thresholdTokens: spec.thresholdTokens,
      messageBudgetTokens: spec.messageBudgetTokens,
    });
    engine.log(
      'warn',
      `compaction still above soft threshold (${measured.totalTokens} >= ${spec.thresholdTokens}, within message budget ${spec.messageBudgetTokens}) without continuation; continuing non-fatally`,
    );
  }
  return batchCause !== null ? state.lastResult : finishRetainedBatch(engine, session, state);
}

function resolveAutoStopTargetTokens(state) {
  return state.deepClearActive && Number.isFinite(state.deepClearTargetTokens)
    ? state.deepClearTargetTokens
    : state.reductionTarget;
}

function resolveFeasibleLocalBudget({
  session,
  spanSeqs,
  spanTokens,
  freshTotalTokens,
  reductionTarget,
  policy,
  spec,
  precomputedSelection = null,
}) {
  if (!Number.isFinite(reductionTarget) || !Number.isFinite(spanTokens) || spanTokens <= 0) return null;
  const unreplacedTokens = Math.max(0, freshTotalTokens - spanTokens);
  const localBudget = Math.max(0, Math.floor(reductionTarget - unreplacedTokens));
  if (!(localBudget > 0 && localBudget < spanTokens)) return null;
  const { deterministicRequiredTokens } = estimateDynamicCheckpointComponents(
    session,
    spanSeqs,
    policy,
    0,
    precomputedSelection,
    spec,
  );
  const rawMinFeasible = Math.max(1200, deterministicRequiredTokens + 450);
  const minFeasibleLocalBudget =
    spanTokens < 2400
      ? Math.min(rawMinFeasible, Math.floor(spanTokens * 0.75))
      : rawMinFeasible;
  return localBudget >= minFeasibleLocalBudget ? localBudget : null;
}

const DYNAMIC_FALLBACK_BLOCKING_FAILURE_CODES = new Set([
  'CONSTRAINT_LOST',
  'CONSTRAINT_POLARITY_LOST',
  'PROVENANCE_VIOLATION',
  'PROGRESS_FACT_CONFLICT',
  'ABORTED',
]);

/**
 * Inspect a direct SUMMARY_NOT_SMALLER or a SUMMARY_ALL_FAILED aggregate without retrying.
 * Return the match and local-target flags. Blocking failures in the aggregate veto fallback.
 */
export function matchDynamicNotSmallerError(error) {
  if (error?.code === 'SUMMARY_NOT_SMALLER') {
    return { matched: true, localTargetExceeded: Boolean(error?.localTargetExceeded) };
  }
  if (
    error?.code === 'SUMMARY_ALL_FAILED' &&
    Array.isArray(error.failures) &&
    error.failures.some((f) => f?.code === 'SUMMARY_NOT_SMALLER') &&
    !error.failures.some((f) => DYNAMIC_FALLBACK_BLOCKING_FAILURE_CODES.has(f?.code))
  ) {
    const localTargetExceeded = Boolean(
      (error.cause?.code === 'SUMMARY_NOT_SMALLER' && error.cause?.localTargetExceeded) ||
        error.failures.some(
          (f) =>
            f?.code === 'SUMMARY_NOT_SMALLER' &&
            (f?.localTargetExceeded || /exceeds local target budget/i.test(String(f?.message ?? ''))),
        ),
    );
    return { matched: true, localTargetExceeded };
  }
  return { matched: false, localTargetExceeded: false };
}

async function runAutoSingleChunkAndFold(
  engine,
  {
    agent,
    session,
    spec,
    trigger,
    runSignal,
    cancelController,
    fresh,
    range,
    pendingBefore,
    capacityContext,
    maxAttempts,
    maxWaves,
    foldThreshold,
    canFallbackContinuation,
    effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
    syncAutoResumable,
    singleSpanAutoBudget = null,
    dynamicEstimateUsed = false,
    cacheRangeSelected = false,
    retainTokens = spec.retainTokens,
    state,
  },
) {
  let chunkResult;
  let madeProgress = false;
  try {
    const cacheSelectionMeta = buildCacheSelectionMeta(state.selectionMode, state.lastCacheOutcome);
    chunkResult = await engine._compactRegionCore(range.start, range.end, agent, runSignal, {
      manual: false,
      trigger,
      maxTokens: spec.maxTokens,
      policy: spec.policy,
      budgetSpec: spec,
      capacityContext,
      ...(singleSpanAutoBudget ? { singleSpanAutoBudget } : {}),
      ...(effectiveFocus ? { focusInstruction: effectiveFocus } : {}),
      ...(additionalContext ? { additionalContext } : {}),
      ...(cacheSelectionMeta ? { checkpointMeta: { cacheSelection: cacheSelectionMeta } } : {}),
      softenCoverageForFocus,
      deferCapacityFailureRecord: canFallbackContinuation,
      deferBelowThresholdFailureRecord: trigger === 'pressure' && state.chunkResults.length > 0,
    });
    if (chunkResult) {
      state.chunkResults.push(chunkResult);
      if (typeof chunkResult.replacementSeq === 'number') {
        state.batchCheckpointSeqs.push(chunkResult.replacementSeq);
      }
      state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
      const liveNow = new Set(session.surface.nodes);
      state.pendingOriginals = state.pendingOriginals.filter((seq) => liveNow.has(seq));
      madeProgress = state.pendingOriginals.length < pendingBefore;
      syncAutoResumable(state.pendingOriginals, state.chunkResults.length, state.waveCount, state.batchCheckpointSeqs);
    }
  } catch (error) {
    const dynamicNotSmaller = matchDynamicNotSmallerError(error);
    if (
      dynamicEstimateUsed &&
      cacheRangeSelected &&
      !error?.surfaceMutated &&
      dynamicNotSmaller.matched &&
      !runSignal?.aborted &&
      !isUserCancelledError(error, runSignal) &&
      !state.disableDynamicEstimate
    ) {
      const fullRange = selectCompactableRange(
        session,
        fresh,
        retainTokens,
        state.openTurnProtectionRelaxed
          ? { alignToCompletedAssistantBoundary: true }
          : { alignToCompletedAssistantBoundary: true, ...openTurnRangeOptions(fresh, spec, state.reductionTarget) },
      );
      if (fullRange && (fullRange.start !== range.start || fullRange.end !== range.end)) {
        traceStagePoint('cacheDynamicFallback', {
          reason: dynamicNotSmaller.localTargetExceeded ? 'local-budget-exceeded' : 'not-smaller',
          localCheckpointBudgetTokens: singleSpanAutoBudget?.localCheckpointBudgetTokens ?? null,
        });
        engine.log(
          'warn',
          `dynamic checkpoint estimate range ${range.start}-${range.end} did not shrink enough (${error.message}); falling back to full range`,
        );
        state.disableDynamicEstimate = true;
        state.pendingOriginals = undefined;
        return { done: false };
      }
    }

    if (runSignal?.aborted) {
      if (state.resumableJob) {
        engine._persistResumableInterrupted(session, state.resumableJob, error, runSignal, {
          userCancelled: cancelController.signal.aborted,
        });
      }
      if (cancelController.signal.aborted) {
        attachAutoPartialCommitFields(error, { session, state, fallbackCauseCode: error?.code ?? 'cancelled', retryableOverride: true });
        throw error;
      }
      return { done: true, result: state.lastResult };
    }
    const message = safeErrorText(error);
    if (/not a balanced boundary|not found in surface/.test(message)) {
      engine.log('warn', `range rejected by the surface (${message}); keeping remaining history`);
      return { done: true, result: finishAutoBatch(engine, session, spec, state, await engine._measure(session)) };
    }
    if (error?.code === 'RECOVERY_REQUIRED') {
      attachAutoPartialCommitFields(error, { session, state, fallbackCauseCode: 'RECOVERY_REQUIRED', retryableOverride: false });
      throw error;
    }
    try {
      finishAutoBatch(engine, session, spec, state, await measureAutoBatch(engine, session, agent, state), error);
    } catch (blocked) {
      blocked.cause = error;
      if (error?._deferredFailureRecord) blocked._deferredFailureRecord = true;
      attachAutoPartialCommitFields(blocked, {
        session,
        state,
        fallbackCauseCode: error?.code ?? blocked?.code ?? null,
        retryableOverride: blocked?.code !== 'RECOVERY_REQUIRED' && error?.code !== 'RECOVERY_REQUIRED',
      });
      throw blocked;
    }
    if (state.chunkResults.length) {
      const rawCauseCode = typeof error?.code === 'string' && error.code ? error.code : null;
      error.message = `${state.chunkResults.length} summary chunk(s) committed; remaining history retained: ${error.message}`;
      error.compactionIds = [...state.chunkResults, ...state.foldResults].flatMap((r) => r.compactionIds ?? [r.compactionId]);
      attachAutoPartialCommitFields(error, { session, state, fallbackCauseCode: rawCauseCode });
    }
    throw error;
  }

  const after = await measureAutoBatch(engine, session, agent, state);
  if (!after) return { done: true, result: state.lastResult };
  engine._lastTotal.set(session, after.totalTokens);
  engine._trackUpdate(session, { currentTokens: after.totalTokens, stream: null, retryReasonCode: null });
  const stopTargetTokens = resolveAutoStopTargetTokens(state);
  if (
    after.totalTokens <= stopTargetTokens ||
    (after.totalTokens < spec.thresholdTokens && (!state.pendingOriginals.length || !madeProgress))
  ) {
    return { done: true, result: finishAutoBatch(engine, session, spec, state, after) };
  }

  const liveSet = new Set(session.surface.nodes);
  const rawRemaining = Array.isArray(state.pendingOriginals) && state.pendingOriginals.some((seq) => liveSet.has(seq));
  const serialFoldThreshold = Math.max(
    foldThreshold,
    resolveBulkFoldThreshold(
      spec.policy,
      state.chunkResults.length + estimateBulkChunkCount(session, state.pendingOriginals, spec.policy, capacityContext.current),
    ),
  );
  if (state.batchCheckpointSeqs.length >= serialFoldThreshold && rawRemaining && state.waveCount < maxWaves && state.attempts < maxAttempts) {
    state.waveCount += 1;
    const folded = await engine._tryHierarchicalFold({
      session,
      agent,
      signal: runSignal,
      batchCheckpointSeqs: state.batchCheckpointSeqs,
      policy: spec.policy,
      budgetSpec: spec,
      manual: false,
      maxTokens: spec.maxTokens,
      capacityContext,
      waveIndex: state.waveCount,
      focusInstruction: effectiveFocus,
      additionalContext,
      softenCoverageForFocus,
    });
    if (folded) {
      state.foldResults.push(folded);
      state.batchCheckpointSeqs = typeof folded.replacementSeq === 'number' ? [folded.replacementSeq] : [];
      state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
      syncAutoResumable(state.pendingOriginals, state.chunkResults.length, state.waveCount, state.batchCheckpointSeqs);
      const afterFold = await measureAutoBatch(engine, session, agent, state);
      if (afterFold) {
        engine._lastTotal.set(session, afterFold.totalTokens);
        engine._trackUpdate(session, { currentTokens: afterFold.totalTokens, stream: null, retryReasonCode: null });
        if (
          afterFold.totalTokens <= stopTargetTokens ||
          (afterFold.totalTokens < spec.thresholdTokens && !state.pendingOriginals.length)
        ) {
          return { done: true, result: finishAutoBatch(engine, session, spec, state, afterFold) };
        }
      }
    } else {
      state.batchCheckpointSeqs = [];
    }
  }
  return { done: false };
}

/**
 * Last-resort oldest-first Stage-1 observation mask rescue for an indivisible
 * over-threshold open-turn tool burst before escalating to zero-tail continuation.
 */
async function tryOpenTurnToolRescue(
  engine,
  { agent, session, spec, fresh, currentSurfaceNodes, openTurnIdx, runSignal, state },
) {
  runSignal?.throwIfAborted?.();
  if (!engine.archive || getProtectedParallelStartIndex(session, fresh, spec) !== null) return { handled: false };
  state.openTurnToolRescueAttempted = true;
  const openToolSeqs = [];
  for (let i = openTurnIdx; i < currentSurfaceNodes.length; i += 1) {
    const seq = currentSurfaceNodes[i];
    const ev = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (
      ev?.type === 'tool/result' &&
      ev.data?.message?.isError !== true &&
      ev.data?.isError !== true
    ) {
      openToolSeqs.push(seq);
    }
  }
  if (openToolSeqs.length === 0) return { handled: false };

  const fullPlan = planObservationMask(session, fresh, 0, {
    compactionId: nextCompactionId(),
    onlySeqs: new Set(openToolSeqs),
    thresholdChars: spec.policy.observationMaskThresholdChars,
    headChars: spec.policy.observationMaskHeadChars,
    tailChars: spec.policy.observationMaskTailChars,
  });
  if (!fullPlan || !Array.isArray(fullPlan.targets) || fullPlan.targets.length === 0) {
    return { handled: false };
  }

  const selectedTargets = [];
  let accSaved = 0;
  for (const target of fullPlan.targets) {
    selectedTargets.push(target);
    accSaved += target.savedTokens;
    if (fresh.totalTokens - accSaved < spec.thresholdTokens) break;
  }
  const rescuePlan = {
    ...fullPlan,
    targets: selectedTargets,
    totalTokensSaved: accSaved,
    range: { start: selectedTargets[0].seq, end: selectedTargets.at(-1).seq },
  };

  const flushSession =
    typeof engine.ctx.sessions?.flush === 'function'
      ? (targetSession) => engine._flushSession(targetSession)
      : null;
  let masked = null;
  try {
    masked = await commitObservationMask({
      session,
      plan: rescuePlan,
      archive: engine.archive,
      log: (level, msg) => engine.log(level, msg),
      flushSession,
      signal: runSignal,
    });
  } catch (error) {
    if (!isUserCancelledError(error, runSignal)) engine._recordFailure(agent, session, error);
    throw error;
  }
  if (!masked) return { handled: false };

  engine._invalidateSessionMemory(
    session.id,
    Array.isArray(masked.maskedSeqs) && masked.maskedSeqs.length > 0
      ? { session, affectedSeqs: masked.maskedSeqs, reason: 'stage1-mask' }
      : { force: true, reason: 'stage1-mask' },
  );
  const afterRescue = await measureAutoBatch(engine, session, agent, state);
  const afterTokens =
    afterRescue?.totalTokens ??
    Math.max(0, fresh.totalTokens - (masked.shadowedTokenCount ?? accSaved));
  if (afterRescue) {
    engine._lastTotal.set(session, afterRescue.totalTokens);
    engine._trackUpdate(session, { currentTokens: afterRescue.totalTokens, stream: null, retryReasonCode: null });
  }
  traceStagePoint('openTurnToolRescueCommitted', {
    count: masked.maskedSeqs.length,
    beforeTokens: fresh.totalTokens,
    afterTokens,
    thresholdTokens: spec.thresholdTokens,
  });

  const rescueResult = {
    ...masked,
    beforeTokens: fresh.totalTokens,
    afterTokens,
    compressionRatio:
      afterTokens > 0 && fresh.totalTokens > 0
        ? Number((fresh.totalTokens / afterTokens).toFixed(2))
        : 1,
    checkpointBreakdownBytes: { proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 },
    stagePath: 's1-mask',
    summaryInputMode: 'none',
    auditRejectCount: 0,
    auditFallbackUsed: false,
  };
  state.chunkResults.push(rescueResult);
  state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
  if (afterRescue && hardBudgetTokens(afterRescue) < spec.messageBudgetTokens && afterRescue.totalTokens < spec.thresholdTokens) {
    if (state.resumableJob) clearAutoResumable(engine, session, state);
    return { handled: true, result: state.lastResult };
  }
  return { handled: true, result: finishAutoBatch(engine, session, spec, state, afterRescue ?? fresh) };
}

function shouldDeferParallelPrefix(engine, session, spec, fresh, seqs) {
  // Reusing a matching summary does not require another model call.
  const tokens = measureSeqsTokens(engine, session, fresh, seqs);
  if (!isTinyParallelPrefix(fresh.totalTokens, tokens, spec, spec.policy)) return false;
  return !engine.sessionMemory?.matchForSpan?.(session, seqs, spec.policy, { allowPrefixSplit: true, spec });
}

// A drained pool may return a partially committed prefix for serial completion.
// In that case the caller must use the remaining live range and the updated attempt count.
async function tryRunConcurrentAutoChunks(engine, context, { maxAttempts, maxWaves, foldThreshold, canFallbackContinuation }) {
  const { session, agent, runSignal, spec, state, trigger, capacityContext, effectiveFocus,
    additionalContext, softenCoverageForFocus, syncAutoResumable } = context;
  const remainingSlots = maxAttempts - state.attempts + 1;
  const pendingBefore = state.pendingOriginals.length;
  if (!state.chunkResults.length || !Number.isInteger(spec.policy.summaryConcurrency) ||
      spec.policy.summaryConcurrency < 2 || pendingBefore < 2 || remainingSlots < 2) return null;

  const stopTargetTokens = resolveAutoStopTargetTokens(state);
  const bulkFoldThreshold = Math.max(
    foldThreshold,
    resolveBulkFoldThreshold(
      spec.policy,
      state.chunkResults.length + estimateBulkChunkCount(session, state.pendingOriginals, spec.policy, capacityContext.current),
    ),
  );
  const outcome = await engine._compactChunksConcurrent({
    session,
    agent,
    signal: runSignal,
    pending: state.pendingOriginals,
    policy: spec.policy,
    budgetSpec: spec,
    manual: false,
    trigger,
    maxTokens: spec.maxTokens,
    capacityContext,
    maxSlices: remainingSlots,
    results: state.chunkResults,
    foldResults: state.foldResults,
    batchCheckpointSeqs: state.batchCheckpointSeqs,
    waveCount: state.waveCount,
    maxWaves,
    foldThreshold: bulkFoldThreshold,
    stopBelowTokens: stopTargetTokens + 1,
    focusInstruction: effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
    deferCapacityFailureRecord: canFallbackContinuation,
    deferBelowThresholdFailureRecord: trigger === 'pressure',
    onAfterCommit: ({ pending: nextPending, waveCount: nextWave, batchCheckpointSeqs: nextCps }) => {
      state.pendingOriginals = nextPending;
      state.waveCount = nextWave;
      state.batchCheckpointSeqs = nextCps;
      state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
      syncAutoResumable(state.pendingOriginals, state.chunkResults.length, state.waveCount, state.batchCheckpointSeqs);
    },
  });
  if (!outcome.used && !outcome.committedCount) return null;

  const madeProgress = outcome.pending.length < pendingBefore;
  state.pendingOriginals = outcome.pending;
  state.waveCount = outcome.waveCount;
  state.batchCheckpointSeqs = outcome.batchCheckpointSeqs;
  state.attempts += outcome.used ? Math.max(0, outcome.committedCount - 1) : outcome.committedCount;
  state.lastResult = combineBatchResults(state.chunkResults, state.foldResults);
  if (!outcome.used && state.pendingOriginals.length) return null;
  const after = await measureAutoBatch(engine, session, agent, state);
  if (outcome.used && after) {
    engine._lastTotal.set(session, after.totalTokens);
    engine._trackUpdate(session, { currentTokens: after.totalTokens, stream: null });
  }
  const reachedTarget = after && (after.totalTokens <= stopTargetTokens ||
    (after.totalTokens < spec.thresholdTokens && (!state.pendingOriginals.length || !madeProgress)));
  if (!outcome.used || reachedTarget) {
    return { done: true, result: finishAutoBatch(engine, session, spec, state, after) };
  }
  return { done: false };
}

async function runAutoSummaryBatchLoop(engine, context) {
  const {
    agent,
    session,
    spec,
    trigger,
    currentMeasurement,
    progressScope,
    runSignal,
    cancelController,
    capacityContext,
    effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
    syncAutoResumable,
    state,
  } = context;
  const retainTokens = spec.retainTokens;
  const maxAttempts = engine.config.maxSummaryChunks;
  const maxWaves = 8;
  const foldThreshold = Math.max(2, spec.policy.cacheMaxCheckpoints ?? 4);
  const canFallbackContinuation = Boolean(
    spec.policy.continuationEnabled &&
      spec.policy.archiveEnabled &&
      (engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable)),
  );

  while (state.attempts < maxAttempts) {
    state.attempts += 1;
    if (runSignal?.aborted) {
      if (state.resumableJob) {
        engine._persistResumableInterrupted(session, state.resumableJob, runSignal.reason, runSignal, {
          userCancelled: cancelController.signal.aborted,
        });
      }
      if (cancelController.signal.aborted) throw runSignal.reason ?? Object.assign(new Error('compaction cancelled by user'), { code: 'ABORTED', userCancelled: true });
      return state.lastResult;
    }

    const fresh = state.attempts === 1
      ? currentMeasurement
      : await measureAutoBatch(engine, session, agent, state);
    if (!fresh) return state.lastResult;
    if (fresh.totalTokens <= resolveAutoStopTargetTokens(state) && state.lastResult !== null) {
      return finishAutoBatch(engine, session, spec, state, fresh);
    }

    const useDynamicEstimate =
      !state.disableDynamicEstimate &&
      state.chunkResults.length === 0 &&
      !state.hadPendingContinuationAtEntry &&
      resolveFirstAttemptDynamicEstimate(spec.policy, engine._dynamicCheckpointEstimateOverride);

    let range;
    let cacheRangeSelected = false;
    const protectedBoundary = trigger === 'pressure' ? resolveProtectedParallelBoundary(session, fresh, spec) : null;
    const { nodes: currentSurfaceNodes, openTurnIdx } = protectedBoundary ?? resolveOpenTurnBoundary(session);
    const stillOverThreshold =
      fresh.totalTokens >= spec.thresholdTokens ||
      (Number.isFinite(spec?.messageBudgetTokens) && hardBudgetTokens(fresh) >= spec.messageBudgetTokens);
    const canRelaxOpenTurn = stillOverThreshold && openTurnIdx !== null && !protectedBoundary;
    if (Array.isArray(state.pendingOriginals)) {
      const live = new Set(currentSurfaceNodes);
      state.pendingOriginals = state.pendingOriginals.filter((seq) => live.has(seq));
      if (state.pendingOriginals.length) {
        range = { start: state.pendingOriginals[0], end: state.pendingOriginals.at(-1) };
      } else if (canRelaxOpenTurn && state.selectedWithOpenTurnProtection && !state.openTurnProtectionRelaxed) {
        state.pendingOriginals = undefined;
        state.openTurnProtectionRelaxed = true;
        state.selectedWithOpenTurnProtection = false;
      }
    }
    const priorReasoningStripped = isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent, spec.policy);
    if (!state.pendingOriginals) {
      const picked = selectAutoBatchCandidateRange(engine, {
        session, fresh, retainTokens, spec, state, useDynamicEstimate,
        protectedBoundary, openTurnIdx, currentSurfaceNodes, canRelaxOpenTurn, priorReasoningStripped,
      });
      range = picked.range;
      cacheRangeSelected = picked.cacheRangeSelected;
    }
    // Recheck after every batch: only a checkpoint may remain before the protected tail.
    if (protectedBoundary && (!hasParallelPrefixHistory(session, protectedBoundary) ||
        (range && currentSurfaceNodes.indexOf(range.end) >= protectedBoundary.boundaryIdx))) {
      return finishRetainedBatch(engine, session, state);
    }
    if (range && !state.pendingOriginals?.length) {
      const currentNodes = session.surface.nodes;
      state.pendingOriginals = currentNodes.slice(currentNodes.indexOf(range.start), currentNodes.indexOf(range.end) + 1);
    }
    if (!range) {
      if (
        canRelaxOpenTurn &&
        !state.openTurnToolRescueAttempted &&
        spec.policy.archiveEnabled !== false &&
        spec.policy.observationMaskingEnabled !== false &&
        (engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable))
      ) {
        const rescue = await tryOpenTurnToolRescue(engine, {
          agent,
          session,
          spec,
          fresh,
          currentSurfaceNodes,
          openTurnIdx,
          runSignal,
          state,
        });
        if (rescue.handled) return rescue.result;
      }
      return finishAutoBatch(engine, session, spec, state, fresh);
    }

    if (Number.isFinite(spec?.messageBudgetTokens) && hardBudgetTokens(fresh) >= spec.messageBudgetTokens) {
      engine._deferredCompactions?.delete?.(session.id);
    } else if (trigger === 'pressure' && state.chunkResults.length === 0 && Array.isArray(state.pendingOriginals) && state.pendingOriginals.length > 0) {
      if (protectedBoundary && shouldDeferParallelPrefix(engine, session, spec, fresh, state.pendingOriginals)) {
        return finishRetainedBatch(engine, session, state);
      }
      const ctx = buildDeferralContextForSeqs(engine, agent, session, spec, state.pendingOriginals);
      state.lastDeferralContext = ctx;
      const reused = tryReuseDeferralCooldown(engine, session, spec, state, ctx, fresh.totalTokens);
      if (reused) return reused;
      if (!canFallbackContinuation) {
        const spanTokensPre = measureSeqsTokens(engine, session, fresh, ctx.shadowedSeqs);
        const feasiblePreLocalBudget = resolveFeasibleLocalBudget({
          session,
          spanSeqs: ctx.shadowedSeqs,
          spanTokens: spanTokensPre,
          freshTotalTokens: fresh.totalTokens,
          reductionTarget: state.reductionTarget,
          policy: spec.policy,
          spec,
          precomputedSelection: ctx.preMemory,
        });
        const floorCheck = precheckRequiredCheckpointFloor({
          shadowedTokens: spanTokensPre,
          requiredFloorTokens: estimateRequiredCheckpointFloor(ctx.preMemory.preserved),
          targetBudgetTokens: feasiblePreLocalBudget,
          messageBudgetTokens: spec.messageBudgetTokens,
        });
        if (!floorCheck.feasible) {
          return recordDeferralEntry(engine, session, spec, state, ctx, floorCheck.reason, fresh.totalTokens, {
            requiredFloorTokens: floorCheck.requiredFloorTokens,
            shadowedTokens: spanTokensPre,
          });
        }
      }
    }

    let singleSpanAutoBudget = null;
    if (
      state.chunkResults.length === 0 &&
      !state.hadPendingContinuationAtEntry &&
      Array.isArray(state.pendingOriginals) &&
      state.pendingOriginals.length > 0 &&
      Number.isFinite(state.reductionTarget)
    ) {
      const spanTokens = measureSeqsTokens(engine, session, fresh, state.pendingOriginals);
      const cachedPreMemory =
        state.lastDeferralContext?.shadowedSeqs?.length === state.pendingOriginals.length &&
        state.lastDeferralContext.shadowedSeqs.every((s, i) => s === state.pendingOriginals[i])
          ? state.lastDeferralContext.preMemory
          : null;
      const feasibleLocalBudget = resolveFeasibleLocalBudget({
        session,
        spanSeqs: state.pendingOriginals,
        spanTokens,
        freshTotalTokens: fresh.totalTokens,
        reductionTarget: state.reductionTarget,
        policy: spec.policy,
        spec,
        precomputedSelection: cachedPreMemory,
      });
      if (feasibleLocalBudget !== null) {
        singleSpanAutoBudget = {
          expectedStart: range.start,
          expectedEnd: range.end,
          localCheckpointBudgetTokens: feasibleLocalBudget,
        };
      }
    }

    if (!state.resumableJob && Array.isArray(state.pendingOriginals) && state.pendingOriginals.length > 0) {
      state.resumableJob = engine._persistResumableRunning(session, {
        jobId: `job-${randomUUID().slice(0, 12)}`,
        trigger,
        status: 'running',
        remainingSeqs: [...state.pendingOriginals],
        initialTotalNodes: progressScope.totalNodes || state.pendingOriginals.length,
        completedNodes: 0,
        initialTotalTokens: progressScope.totalTokens || fresh.totalTokens,
        completedTokens: 0,
        completedChunks: 0,
        waveCount: 0,
        batchCheckpointSeqs: [],
        allowForeignFallback: false,
        checkpointMeta: null,
        originalBackupId: null,
        consecutiveFailures: 0,
      });
    }

    const concurrent = await tryRunConcurrentAutoChunks(engine, context, {
      maxAttempts, maxWaves, foldThreshold, canFallbackContinuation,
    });
    if (concurrent?.done) return concurrent.result;
    if (concurrent) continue;

    engine._trackUpdate(session, {
      phase: 'planning',
      chunkIndex: state.attempts,
      chunkTotal: null,
      waveIndex: state.waveCount > 0 ? state.waveCount + 1 : null,
      retryReasonCode: null,
      currentTokens: fresh.totalTokens,
      targetTokens: state.reductionTarget,
      ...engine._computeCompressionProgress(session, [], 0),
    });

    const step = await runAutoSingleChunkAndFold(engine, {
      agent,
      session,
      spec,
      trigger,
      runSignal,
      cancelController,
      fresh,
      range: { start: state.pendingOriginals[0], end: state.pendingOriginals.at(-1) },
      pendingBefore: state.pendingOriginals.length,
      capacityContext,
      maxAttempts,
      maxWaves,
      foldThreshold,
      canFallbackContinuation,
      effectiveFocus,
      additionalContext,
      softenCoverageForFocus,
      syncAutoResumable,
      singleSpanAutoBudget,
      dynamicEstimateUsed: useDynamicEstimate && cacheRangeSelected,
      cacheRangeSelected,
      retainTokens,
      state,
    });
    if (step.done) return step.result;
  }

  const after = await measureAutoBatch(engine, session, agent, state);
  if (after && after.totalTokens >= spec.thresholdTokens) {
    engine.log(
      'warn',
      `compaction still above threshold after ${state.attempts} attempt(s) (${after.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
    );
  }
  return finishAutoBatch(engine, session, spec, state, after);
}

function buildDeferralContextForSeqs(engine, agent, session, spec, seqs) {
  const list = Array.isArray(seqs) ? [...seqs] : [];
  if (list.length === 0) return null;
  const spanTokens = typeof engine._shadowedTokens === 'function' ? engine._shadowedTokens(session, list) : undefined;
  const quota = resolvePreserveRecentQuota({ policy: spec.policy, spec, spanTokens });
  const preMemory = selectSessionMemory(session, list, {
    maxMessages: quota.maxMessages,
    maxTokens: quota.maxTokens,
    approxTokens,
    ...(Number.isFinite(quota.maxBytes) ? { maxBytes: quota.maxBytes } : {}),
    ...(Number.isFinite(quota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: quota.maxSingleQuoteTokens } : {}),
    ...(Number.isFinite(quota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: quota.maxSingleQuoteBytes } : {}),
  });
  const sourceHash = computeSourceIdentityHash({ shadowedSeqs: list, preserved: preMemory.preserved, memorySelection: preMemory });
  const targets = engine._resolveSummaryTargets(spec.policy, agent).targets;
  const policyFingerprint = JSON.stringify([AUDIT_KERNEL_VERSION, LIFECYCLE_RULES_VERSION,
    quota.maxMessages, quota.maxTokens, Number.isFinite(quota.maxSingleQuoteTokens) ? quota.maxSingleQuoteTokens : null,
    targets.map(({ provider, model }) => [provider, model]), spec.messageBudgetTokens,
    session.surface.replaceGeneration, spec.policy.failureThreshold]);
  return { shadowedSeqs: list, sourceHash, policyFingerprint, preMemory };
}

function tryReuseDeferralCooldown(engine, session, spec, state, ctx, measuredTokens) {
  const existing = engine._deferredCompactions?.get?.(session.id);
  if (!existing || existing.policyFingerprint !== ctx.policyFingerprint) return null;
  const unchangedRange = existing.sourceHash === ctx.sourceHash &&
    existing.shadowedSeqs?.length === ctx.shadowedSeqs.length &&
    existing.shadowedSeqs.every((s, i) => s === ctx.shadowedSeqs[i]);
  // A growing tail can move the cut every round. Bound retries until the generation or route changes.
  const exhausted = existing.softAttempts >= spec.policy.failureThreshold;
  if (!unchangedRange && !exhausted) return null;
  traceStagePoint('autoCompactionDeferred', { reason: existing.reasonCode, reusedCooldown: true, measuredTokens, messageBudgetTokens: spec.messageBudgetTokens });
  if (state.resumableJob && (state.resumableJob.completedChunks ?? 0) === 0) {
    clearAutoResumable(engine, session, state);
  }
  return { deferred: true, reasonCode: existing.reasonCode, identity: existing.identity, reusedCooldown: true };
}

function recordDeferralEntry(engine, session, spec, state, ctx, reasonCode, liveTokens, extra = {}) {
  if (state.resumableJob && (state.resumableJob.completedChunks ?? 0) === 0) {
    clearAutoResumable(engine, session, state);
  }
  const identity = computeDeferralIdentity({
    shadowedSeqs: ctx.shadowedSeqs,
    sourceHash: ctx.sourceHash,
    reasonCode,
    policyFingerprint: ctx.policyFingerprint,
  });
  const previous = engine._deferredCompactions?.get?.(session.id);
  const previousAttempts = previous?.policyFingerprint === ctx.policyFingerprint
    ? previous.softAttempts ?? 0 : 0;
  engine._deferredCompactions?.set?.(session.id, {
    softAttempts: previousAttempts + (state.heldPressureFailure ? 1 : 0),
    identity,
    reasonCode,
    shadowedSeqs: ctx.shadowedSeqs,
    sourceHash: ctx.sourceHash,
    policyFingerprint: ctx.policyFingerprint,
    atMs: Date.now(),
  });
  traceStagePoint('autoCompactionDeferred', {
    reason: reasonCode,
    reusedCooldown: false,
    measuredTokens: liveTokens,
    messageBudgetTokens: spec.messageBudgetTokens,
    ...extra,
  });
  return { deferred: true, reasonCode, identity, ...extra };
}

const WRAPPER_ERROR_CODES = new Set(['COMPACTION_CAPACITY_BLOCKED', 'SUMMARIZATION_FAILED']);
const DEFERRABLE_AUTO_ERROR_CODES = new Set([
  'SUMMARY_NOT_SMALLER',
  'EMPTY_SUMMARY',
  'SUMMARY_STRUCTURE_INVALID',
  'CONTINUATION_TOO_LARGE',
  'CONSTRAINT_LOST',
  'CONSTRAINT_POLARITY_LOST',
  'PROGRESS_FACT_CONFLICT',
  'RETIRED_MEMORY_REINTRODUCED',
  'CONTINUATION_NOT_SMALLER',
]);

/**
 * Return a deferrable code from the cause chain or null without recording a deferral.
 * SUMMARY_ALL_FAILED qualifies only when every reported failure can be deferred.
 */
export function resolveDeferralReasonCode(error) {
  const seen = new Set();
  let cur = error;
  for (let depth = 0; depth < 6 && cur && typeof cur === 'object' && !seen.has(cur); depth += 1) {
    seen.add(cur);
    if (cur.code === 'SUMMARY_ALL_FAILED' && Array.isArray(cur.failures) && cur.failures.length > 0) {
      // An earlier empty response must not mask a provider or billing failure.
      return cur.failures.every(f => DEFERRABLE_AUTO_ERROR_CODES.has(f?.code))
        ? cur.failures.at(-1).code : null;
    }
    if (typeof cur.code === 'string' && cur.code && !WRAPPER_ERROR_CODES.has(cur.code)) {
      if (DEFERRABLE_AUTO_ERROR_CODES.has(cur.code)) return cur.code;
      return null;
    }
    cur = cur.cause;
  }
  return typeof error?.code === 'string' && DEFERRABLE_AUTO_ERROR_CODES.has(error.code) ? error.code : null;
}

async function measureAfterAutoFailure(engine, session, agent, signal, state = null) {
  try {
    return await measureAutoBatch(engine, session, agent, state);
  } catch (error) {
    if (hasNonDeferrableAutoError(error, signal)) throw error;
    return null;
  }
}

function resolveOwnedPendingIdentity(finalErr, entryPending) {
  const expectedPendingId =
    typeof finalErr?._continuationPendingId === 'string'
      ? finalErr._continuationPendingId
      : (typeof entryPending?.id === 'string' ? entryPending.id : null);
  const expectedPendingSourceSha256 =
    typeof finalErr?._continuationPendingSourceSha256 === 'string'
      ? finalErr._continuationPendingSourceSha256
      : (typeof entryPending?.sourceSha256 === 'string' ? entryPending.sourceSha256 : null);
  return { expectedPendingId, expectedPendingSourceSha256 };
}

function resolvePendingResumableJob(engine, session, trigger, state, finalErr, entryPending) {
  const { expectedPendingId, expectedPendingSourceSha256 } = resolveOwnedPendingIdentity(finalErr, entryPending);
  if (!expectedPendingId) return null;
  const rawState = engine.sessionState.read(session.id, { bypassCache: true });
  if (
    rawState?.continuationPending?.id !== expectedPendingId ||
    (expectedPendingSourceSha256 && rawState?.continuationPending?.sourceSha256 !== expectedPendingSourceSha256)
  ) {
    return null;
  }
  const pending = readPendingContinuation(engine.sessionState, session, { expectedPendingId });
  assertPendingSource(session, pending);
  const existing = validateResumableCompaction(rawState?.resumableCompaction);
  if (existing) {
    if (existing.trigger === 'migration') return null;
    if (existing.status === 'paused_budget' && !isBudgetExhaustedError(finalErr)) return null;
    return {
      job: existing.remainingSeqs?.length ? existing : { ...existing, remainingSeqs: [...pending.seqs] },
      expectedPendingId,
      expectedPendingSourceSha256,
    };
  }
  // Auto continuation before runAutoSummaryBatchLoop can freeze a valid continuationPending
  // without initializing state.resumableJob; materialize it with real source tokens so
  // persistResumableInterrupted tracks retries, cancellations, and budget pauses uniformly.
  const shadowedTokens = engine._shadowedTokens(session, pending.seqs);
  return {
    job: {
      jobId: `job-${randomUUID().slice(0, 12)}`,
      trigger,
      status: 'interrupted',
      remainingSeqs: [...pending.seqs],
      initialTotalNodes: pending.seqs.length,
      completedNodes: 0,
      initialTotalTokens: Number.isFinite(shadowedTokens) && shadowedTokens >= 0 ? shadowedTokens : 0,
      completedTokens: 0,
      completedChunks: state.chunkResults.length,
      waveCount: state.waveCount ?? 0,
      batchCheckpointSeqs: [...(state.batchCheckpointSeqs ?? [])],
      allowForeignFallback: false,
      checkpointMeta: null,
      originalBackupId: null,
      consecutiveFailures: 0,
    },
    expectedPendingId,
    expectedPendingSourceSha256,
  };
}

async function handleAutoBatchFailure(
  engine,
  {
    error, agent, session, spec, trigger, runSignal, cancelController, capacityContext,
    continuationBudget, effectiveFocus, additionalContext, softenCoverageForFocus,
    syncAutoResumable, hadPendingContinuationAtEntry, entryPending = null, state,
  },
) {
  let enteredContinuation = false;
  let finalErr = error;
  const measureAfterError = () => measureAfterAutoFailure(engine, session, agent, runSignal, state);
  const canDeferOrRetry = () => !cancelController.signal.aborted && !hasNonDeferrableAutoError(finalErr, runSignal);
  const checkBoundary = trigger === 'pressure' && !hadPendingContinuationAtEntry && canDeferOrRetry();
  let afterErrorMeasurement = checkBoundary ? await measureAfterError() : undefined;
  // A transient meter outage must not turn an optional below-threshold chunk into a continuation.
  // Only the exact surface priced by the failed batch may reuse its last measurement.
  if (afterErrorMeasurement === null && sameSessionSurfaceSnapshot(state.lastMeasurementSurface, session)) {
    afterErrorMeasurement = state.lastMeasurement;
  }
  if (canDeferSoftDeepClearFailure(state, trigger, error, runSignal, cancelController)) {
    const deepAfter = afterErrorMeasurement;
    const deepHard = hardBudgetTokens(deepAfter);
    if (
      deepAfter &&
      Number.isFinite(deepHard) &&
      Number.isFinite(spec?.messageBudgetTokens) &&
      deepHard < spec.messageBudgetTokens &&
      deepAfter.totalTokens < spec.thresholdTokens
    ) {
      clearAutoResumable(engine, session, state);
      traceStagePoint('autoBatchSoftTargetDeferred', {
        reason: 'deep-clear-soft-target-below-threshold',
        measuredTokens: deepAfter.totalTokens,
        targetTokens: resolveAutoStopTargetTokens(state),
        thresholdTokens: spec.thresholdTokens,
        messageBudgetTokens: spec.messageBudgetTokens,
      });
      engine.log(
        'warn',
        `optional deep-clear chunk failed below threshold (${deepAfter.totalTokens} < ${spec.thresholdTokens}); keeping committed checkpoint without continuation: ${error?.code ?? 'error'}`,
      );
      return state.lastResult ?? combineBatchResults(state.chunkResults, state.foldResults);
    }
  }
  const eligible = canDeferOrRetry() && continuationEligible(error);
  const protectedParallelAfterFailure = checkBoundary && afterErrorMeasurement &&
    resolveProtectedParallelBoundary(session, afterErrorMeasurement, spec);
  if (
    eligible &&
    !protectedParallelAfterFailure &&
    (!checkBoundary || afterErrorMeasurement) &&
    spec.policy.continuationEnabled &&
    spec.policy.archiveEnabled &&
    (engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable))
  ) {
    const contMeasure = checkBoundary ? afterErrorMeasurement : state.lastMeasurement;
    afterErrorMeasurement = undefined; // Waves can change the surface before failing.
    state.enteringContinuation = true;
    const runWaves = (extraOpts = {}) => engine._runContinuationWaves({
      session, agent, policy: spec.policy, maxTokens: spec.maxTokens, signal: runSignal,
      capacityContext, manual: false, trigger, stopBelowTokens: spec.thresholdTokens,
      continuationBudgetFor: continuationBudget, recordSelectionFailure: true,
      suppressNotSmallerFailureRecord: state.chunkResults.length > 0,
      deferBelowThresholdFailureRecord: trigger === 'pressure' && state.chunkResults.length > 0,
      focusInstruction: effectiveFocus, additionalContext, softenCoverageForFocus,
      allowDownwardBpeDrift: !state.disableDownwardBpeDrift,
      ...extraOpts,
    });
    let contRun;
    try {
      contRun = await runAutoContinuationFallbackWaves(engine, {
        error, agent, session, spec, trigger, runSignal, contMeasure, measureAfterError,
        runWaves, syncAutoResumable, state,
      });
    } catch (contErr) {
      enteredContinuation = true;
      finalErr = contErr;
      if (!hadPendingContinuationAtEntry && state.chunkResults.length > 0 &&
          (isFatalAuthError(contErr) || contErr?.code === 'CONTINUATION_NOT_SMALLER')) {
        afterErrorMeasurement = await measureAfterError();
        if (afterErrorMeasurement && hardBudgetTokens(afterErrorMeasurement) < spec.messageBudgetTokens &&
            afterErrorMeasurement.totalTokens < spec.thresholdTokens) {
          // Retain accepted pages and transient checkpoints for resume.
          clearOwnedUncommittedPending(engine, session, contErr, null, {
            throwOnMismatch: false,
            canDeletePending: (pending) => engine._readPendingContinuationAcceptedPages(session, pending) === 0,
          });
        }
      }
    } finally {
      state.enteringContinuation = false;
    }
    if (contRun) {
      enteredContinuation = contRun.entered;
      if (contRun.softTailDeferred && canDeferOrRetry()) {
        clearAutoResumable(engine, session, state);
        return error?.softFallbackResult ?? (state.chunkResults.length > 0 ? combineBatchResults(state.chunkResults, state.foldResults) : null);
      }
      if (contRun.results.length > 0) {
        clearAutoResumable(engine, session, state);
        const combined =
          state.chunkResults.length === 0 && state.foldResults.length === 0 && contRun.results.length === 1
            ? contRun.results[0]
            : combineBatchResults([...state.chunkResults, ...contRun.results], state.foldResults);
        return contRun.retainedOriginalSeqs
          ? { ...combined, retainedOriginalSeqs: contRun.retainedOriginalSeqs }
          : combined;
      }
    }
  }

  // Never fall back to a softer summary cause after a fatal continuation failure.
  if (trigger === 'pressure' && canDeferOrRetry()) {
    const afterFail = afterErrorMeasurement === undefined ? await measureAfterError() : afterErrorMeasurement;
    const liveTokens = afterFail?.totalTokens;
    const hardTotal = hardBudgetTokens(afterFail);
    const withinBudget = canDeferOrRetry() && Number.isFinite(hardTotal) && Number.isFinite(spec.messageBudgetTokens) &&
      hardTotal < spec.messageBudgetTokens;
    // Only materialize a pause for an eligible second round with a verified live price.
    if (
      state.chunkResults.length > 0 &&
      canDeferBelowThresholdRound2Failure(finalErr, runSignal) &&
      Number.isFinite(liveTokens) &&
      Number.isFinite(spec?.thresholdTokens) &&
      withinBudget &&
      liveTokens < spec.thresholdTokens
    ) {
      const pendingAfterFail = readPendingContinuation(engine.sessionState, session);
      let pauseJob = state.resumableJob;
      if (!pauseJob) {
        const existingResumable = readResumableCompaction(engine.sessionState, session.id);
        if (existingResumable) {
          pauseJob = existingResumable;
        } else if (pendingAfterFail && Array.isArray(pendingAfterFail.seqs) && pendingAfterFail.seqs.length > 0) {
          assertPendingSource(session, pendingAfterFail);
          const shadowedTokens = engine._shadowedTokens(session, pendingAfterFail.seqs);
          pauseJob = {
            jobId: `job-${randomUUID().slice(0, 12)}`,
            trigger,
            status: isBudgetExhaustedError(finalErr) ? 'paused_budget' : 'interrupted',
            remainingSeqs: [...pendingAfterFail.seqs],
            initialTotalNodes: pendingAfterFail.seqs.length,
            completedNodes: 0,
            initialTotalTokens: Number.isFinite(shadowedTokens) && shadowedTokens >= 0 ? shadowedTokens : 0,
            completedTokens: 0,
            completedChunks: state.chunkResults.length,
            waveCount: state.waveCount ?? 0,
            batchCheckpointSeqs: [...(state.batchCheckpointSeqs ?? [])],
            allowForeignFallback: false,
            checkpointMeta: null,
            originalBackupId: null,
            consecutiveFailures: 0,
          };
        }
      }
      if (pauseJob) {
        engine._persistResumableInterrupted(session, pauseJob, finalErr, runSignal, {
          userCancelled: false,
          pauseAutoResume: true,
          skipFailureSync: true,
        });
      }
      engine.log(
        'warn',
        `second-round compaction failed below threshold (${liveTokens} < ${spec.thresholdTokens}); keeping checkpoint/accepted pages without tripping breaker: ${finalErr?.code ?? 'error'}`,
      );
      return state.lastResult ?? combineBatchResults(state.chunkResults, state.foldResults);
    }
    if (withinBudget) {
      // Only a continuation capacity limit can inherit an earlier summary reason.
      // Eligible size rejections already carry their own deferral code.
      const capacityLimited = enteredContinuation &&
        (finalErr?.code === 'CONTINUATION_CAPACITY' || finalErr?.code === 'CONTINUATION_BATCH_LIMIT');
      const reasonCode = resolveDeferralReasonCode(finalErr) ?? (capacityLimited ? resolveDeferralReasonCode(error) : null);
      // A failed closed prefix cannot justify consuming the pending tool batch.
      if (protectedParallelAfterFailure && (eligible || reasonCode) && (state.chunkResults.length > 0 || !reasonCode)) {
        return finishRetainedBatch(engine, session, state);
      }
      if (
        (error?.softCapacityTarget === true &&
          (finalErr === error ||
            finalErr?.code === 'CONTINUATION_NOT_SMALLER' ||
            (finalErr?.code === 'CONTINUATION_TOO_LARGE' && error?.capacityReason === 'over-threshold'))) ||
        (state.chunkResults.length > 0 && finalErr?.code === 'CONTINUATION_NOT_SMALLER')
      ) {
        if (state.chunkResults.length > 0 && finalErr?.code === 'CONTINUATION_NOT_SMALLER') {
          clearOwnedUncommittedPending(engine, session, finalErr, null, { throwOnMismatch: false });
        }
        if (!state.lastResult) {
          traceStagePoint('autoBatchSoftTargetDeferred', { reason: 'over-threshold', measuredTokens: liveTokens, thresholdTokens: spec.thresholdTokens, messageBudgetTokens: spec.messageBudgetTokens });
          engine.log('warn', `compaction still above soft threshold (${liveTokens} >= ${spec.thresholdTokens}, within message budget ${spec.messageBudgetTokens}) with 0 chunks; continuing non-fatally`);
          if (session?.id) engine.progressTracker?.clear?.(session.id);
        }
        clearAutoResumable(engine, session, state);
        return error?.softFallbackResult ?? (state.chunkResults.length > 0 ? combineBatchResults(state.chunkResults, state.foldResults) : null);
      }
      if (state.chunkResults.length === 0 && reasonCode) {
        const { expectedPendingId } = resolveOwnedPendingIdentity(finalErr, entryPending);
        if (!hadPendingContinuationAtEntry) {
          clearOwnedUncommittedPending(engine, session, finalErr, null, {
            throwOnMismatch: false,
            canDeletePending: (pending) => canDiscardOwnedPendingOnError(engine, session, pending, finalErr),
          });
        }
        const currentState = engine.sessionState.read(session.id, { bypassCache: true });
        const remainingPending = currentState?.continuationPending ?? null;
        const persistedResumable = validateResumableCompaction(currentState?.resumableCompaction);
        const ownedPending = !remainingPending || (Boolean(expectedPendingId) && remainingPending.id === expectedPendingId);
        const willClearResumableOnDefer = Boolean(state.resumableJob && (state.resumableJob.completedChunks ?? 0) === 0);
        const hasDurableResumable = Boolean(persistedResumable && persistedResumable.status !== 'running');
        if (!remainingPending || (ownedPending && hasDurableResumable && !willClearResumableOnDefer)) {
          const fallbackSeqs =
            state.lastDeferralContext?.shadowedSeqs ??
            (Array.isArray(state.pendingOriginals) && state.pendingOriginals.length > 0
              ? state.pendingOriginals
              : (session.surface?.nodes ?? []).filter((seq, idx) => !(idx === 0 && systemHead(session, seq))));
          const ctx = state.lastDeferralContext ?? buildDeferralContextForSeqs(engine, agent, session, spec, fallbackSeqs);
          if (ctx) {
            engine.log('warn', `auto compaction deferred (${reasonCode}; ${hardTotal} < ${spec.messageBudgetTokens} message budget)`);
            return recordDeferralEntry(engine, session, spec, state, ctx, reasonCode, liveTokens);
          }
        }
      }
    }
    engine._deferredCompactions?.delete?.(session.id);
  }

  let resumableJob = state.resumableJob;
  let pendingOwnership = null;
  const ownedIdentity = resolveOwnedPendingIdentity(finalErr, entryPending);
  if (!resumableJob && !hasRecoveryRequiredError(finalErr)) {
    try {
      const resolved = resolvePendingResumableJob(engine, session, trigger, state, finalErr, entryPending);
      if (resolved) {
        resumableJob = resolved.job;
        pendingOwnership = resolved;
      }
    } catch (pendingError) {
      if (pendingError?.code === 'STATE_UNAVAILABLE') throw pendingError;
      /* Leave invalid or source-drifted continuationPending on the orphanedPending path. */
    }
  } else if (resumableJob && ownedIdentity.expectedPendingId) {
    pendingOwnership = ownedIdentity;
  }
  if (resumableJob) {
    engine._persistResumableInterrupted(session, resumableJob, finalErr, runSignal, {
      userCancelled: cancelController.signal.aborted,
      ...(pendingOwnership
        ? {
            expectedPendingId: pendingOwnership.expectedPendingId,
            expectedPendingSourceSha256: pendingOwnership.expectedPendingSourceSha256,
          }
        : {}),
    });
  }
  if (!enteredContinuation && (error?._deferredFailureRecord || error?.cause?._deferredFailureRecord) && !isUserCancelledError(error, runSignal)) {
    engine._recordFailure(agent, session, error?.cause?._deferredFailureRecord ? error.cause : error);
  } else if (
    enteredContinuation &&
    (finalErr?._deferredFailureRecord || finalErr?.cause?._deferredFailureRecord) &&
    !isUserCancelledError(finalErr, runSignal)
  ) {
    recordTerminalContinuationFailure(engine, agent, session, finalErr?.cause?._deferredFailureRecord ? finalErr.cause : finalErr, runSignal);
  }
  throw finalErr;
}

function isUnshrinkableBoundedContinuation(state, error) {
  return Boolean(state.boundedParallelContinuation) && !error?.surfaceMutated &&
    (error?.code === 'CONTINUATION_NOT_SMALLER' || error?.code === 'CONTINUATION_TOO_LARGE');
}

async function planAutoContinuationRegion(engine, context, boundary) {
  const { agent, session, spec, pendingContinuation, currentMeasurement, continuationBudget, state } = context;
  if (pendingContinuation) {
    assertPendingSource(session, pendingContinuation);
    const { seqs } = pendingContinuation;
    const range = { start: seqs[0], end: seqs.at(-1), seqs };
    return {
      range,
      rangeSeqs: seqs,
      budget: pendingContinuation.budgetTokens ?? await continuationBudget(range),
      selectionTier: 'continuation-pending',
      cacheOutcome: null,
    };
  }

  let endSeq;
  if (boundary) {
    if (!hasParallelPrefixHistory(session, boundary)) return null;
    endSeq = boundary.nodes[boundary.boundaryIdx - 1];
    if (!Number.isSafeInteger(endSeq)) return null;
  }
  const priorReasoningStripped = isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent, spec.policy);
  let cacheOutcome = null;
  const cached = selectCachePreservingRange(
    session,
    currentMeasurement,
    spec.retainTokens,
    spec.policy,
    state.reductionTarget,
    {
      spec,
      continuation: true,
      maxEndExclusiveIdx: boundary?.boundaryIdx,
      priorReasoningStripped,
      onOutcome: (outcome) => {
        cacheOutcome = outcome;
      },
    },
  );
  const cachedEnd = boundary && cached ? boundary.nodes.indexOf(cached.end) : -1;
  const useCache = cached && (!boundary || (cachedEnd >= boundary.firstIdx && cachedEnd < boundary.boundaryIdx));

  // Tiered fallback (#99):
  // 1) cached (preserve prefix + retainTokens tail)
  // 2) tail-bounded full prefix (merge old checkpoints, still protect retainTokens tail)
  // 3) unbounded full prefix (only when Tier 2 cannot fit or on overflow/hard budget/parallel boundary)
  const candidates = [];
  const seenKeys = new Set();
  const pushCandidate = (candidate, selectionTier) => {
    if (!candidate) return;
    const key = `${candidate.start}:${candidate.end}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    candidates.push({ candidate, selectionTier });
  };
  if (useCache) pushCandidate(cached, 'continuation-cached');
  if (Number.isFinite(spec?.retainTokens) && spec.retainTokens > 0) {
    try {
      const tailBound = selectCompactableRange(session, currentMeasurement, spec.retainTokens, {
        alignToCompletedAssistantBoundary: false,
        protectOpenTurn: false,
        maxEndExclusiveIdx: boundary?.boundaryIdx,
      });
      if (tailBound) {
        const boundedRange = selectContinuationRange(session, { endSeq: tailBound.end });
        const boundedEnd = boundary && boundedRange ? boundary.nodes.indexOf(boundedRange.end) : -1;
        const boundedNodes = session.surface.nodes;
        const boundedStartIdx = boundedRange ? boundedNodes.indexOf(boundedRange.start) : -1;
        const boundedEndIdx = boundedRange ? boundedNodes.indexOf(boundedRange.end) : -1;
        const boundedSeqs = boundedStartIdx >= 0 && boundedEndIdx >= boundedStartIdx
          ? boundedNodes.slice(boundedStartIdx, boundedEndIdx + 1)
          : [];
        if (
          !isSingleCheckpointSpan(session, boundedSeqs) &&
          boundedRange &&
          (!boundary || (boundedEnd >= boundary.firstIdx && boundedEnd < boundary.boundaryIdx))
        ) {
          pushCandidate(boundedRange, 'continuation-tail-bounded');
        }
      }
    } catch (error) {
      if (error?.code !== 'CONTINUATION_TOOL_GROUP_OPEN') throw error;
    }
  }
  // Reserve Tier 3 as the final fallback when Tier 1 & Tier 2 cannot fit or on overflow/hard budget/parallel boundary.
  try {
    const fullPrefix = selectContinuationRange(session, { endSeq });
    pushCandidate(fullPrefix, 'continuation-full');
  } catch (error) {
    if (candidates.length === 0) throw error;
  }
  if (candidates.length === 0) return null;

  const preflight = async (candidate, selectionTier) => {
    const budget = await continuationBudget(candidate);
    const nodes = session.surface.nodes;
    const seqs = nodes.slice(nodes.indexOf(candidate.start), nodes.indexOf(candidate.end) + 1);
    const selected = selectSessionMemory(session, seqs, { approxTokens });
    const progress = collectProgressFacts(session, seqs);
    const workReport = scopeWorkReport(collectWorkReport(session, seqs), progress);
    selectBoundedContinuationRequirements({
      session,
      seqs,
      policy: spec.policy,
      budgetSpec: spec,
      checkpointBudgetTokens: budget,
      estimateCheckpointTokens: (blocks) => engine._estimateCheckpointTokens(blocks),
      workReport,
      progress,
      delegatedTask: renderDelegatedTask(selected.delegatedTask),
      selection: selected,
    });
    const fullFallbackEntry =
      selectionTier === 'continuation-tail-bounded'
        ? candidates.find((entry) => entry.selectionTier === 'continuation-full')
        : null;
    return {
      range: candidate,
      rangeSeqs: seqs,
      budget,
      selectionTier,
      cacheOutcome,
      preflightFullFallback: fullFallbackEntry
        ? () => preflight(fullFallbackEntry.candidate, 'continuation-full')
        : null,
    };
  };
  let lastSizeErr = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const { candidate, selectionTier } = candidates[i];
    try {
      return await preflight(candidate, selectionTier);
    } catch (error) {
      if (!isContinuationSizeError(error)) throw error;
      lastSizeErr = error;
    }
  }
  throw lastSizeErr;
}

async function tryAutoContinuationRegion(engine, context) {
  const { agent, session, spec, trigger, pendingContinuation, currentMeasurement, capacityContext, effectiveFocus,
    additionalContext, softenCoverageForFocus, runSignal, state } = context;
  const protectedBoundary = trigger === 'pressure' ? resolveProtectedParallelBoundary(session, currentMeasurement, spec) : null;
  // Resume the exact frozen range before deciding whether it qualifies for prefix-only deferral.
  const planBoundary = pendingContinuation ? null : protectedBoundary;
  let plan;
  try {
    plan = await planAutoContinuationRegion(engine, context, planBoundary);
  } catch (error) {
    if (!planBoundary || (!isContinuationSizeError(error) && error?.code !== 'CONTINUATION_TOOL_GROUP_OPEN')) throw error;
  }
  if (!plan) return planBoundary
    ? { handled: true, result: finishRetainedBatch(engine, session, state) }
    : { handled: false };
  const { range, rangeSeqs, budget, selectionTier, cacheOutcome } = plan;
  if (cacheOutcome?.outcome === 'miss' && cacheOutcome.reason && cacheOutcome.reason !== 'no-checkpoint') {
    engine.log('info', `continuation prefix cache skipped (${cacheOutcome.reason}); tier=${selectionTier}`);
  }
  const cacheSelectionMeta = buildCacheSelectionMeta(selectionTier, cacheOutcome);
  const isProtectedPrefixPlan = Boolean(protectedBoundary && Array.isArray(rangeSeqs) && rangeSeqs.length > 0 &&
    rangeSeqs.every(seq => {
      const idx = protectedBoundary.nodes.indexOf(seq);
      return idx >= protectedBoundary.firstIdx && idx < protectedBoundary.boundaryIdx;
    }));
  if (isProtectedPrefixPlan) {
    const ctx = buildDeferralContextForSeqs(engine, agent, session, spec, rangeSeqs);
    state.lastDeferralContext = ctx;
    if (!pendingContinuation) {
      const reused = tryReuseDeferralCooldown(engine, session, spec, state, ctx, currentMeasurement.totalTokens);
      if (reused) return { handled: true, result: reused };
    }
  }
  let contDone;
  state.boundedParallelContinuation = isProtectedPrefixPlan;
  const canWidenTier2 =
    selectionTier === 'continuation-tail-bounded' &&
    !pendingContinuation &&
    !planBoundary &&
    typeof plan.preflightFullFallback === 'function';
  const runContinuationCore = (targetPlan, meta, extraOpts = {}) =>
    engine._compactRegionCore(targetPlan.range.start, targetPlan.range.end, agent, runSignal, {
      manual: false,
      trigger,
      policy: spec.policy,
      budgetSpec: spec,
      continuation: true,
      parallelContinuation: resolveParallelContinuation(spec.policy),
      continuationBudgetTokens: targetPlan.budget,
      capacityContext,
      ...(effectiveFocus ? { focusInstruction: effectiveFocus } : {}),
      ...(additionalContext ? { additionalContext } : {}),
      ...(meta ? { checkpointMeta: { cacheSelection: meta } } : {}),
      softenCoverageForFocus,
      ...extraOpts,
    });
  try {
    contDone = await runContinuationCore(
      plan,
      cacheSelectionMeta,
      canWidenTier2 ? { suppressNotSmallerFailureRecord: true, deferWidenableSizeFailureRecord: true } : undefined,
    );
  } catch (error) {
    if (isUnshrinkableBoundedContinuation(state, error)) {
      const removed = clearOwnedUncommittedPending(engine, session, error, rangeSeqs, {
        throwOnMismatch: false,
        canDeletePending: (pending) => canDiscardOwnedPendingOnError(engine, session, pending, error),
        clearResumable: true,
      });
      if (removed) state.resumableJob = null;
    }
    const canWidenNow = canWidenTier2 && canWidenContinuationFailure(error, runSignal);
    if (!canWidenNow) {
      if (canWidenTier2 && error?._deferredFailureRecord) {
        recordTerminalContinuationFailure(engine, agent, session, error, runSignal);
      }
      throw error;
    }
    engine.log('warn', 'tail-bounded continuation did not shrink or fit; widening to full continuation');
    try {
      clearOwnedUncommittedPending(engine, session, error, rangeSeqs, { throwOnMismatch: true });
      const fullPlan = await plan.preflightFullFallback();
      const fullMeta = buildCacheSelectionMeta('continuation-full', fullPlan.cacheOutcome ?? cacheOutcome);
      contDone = await runContinuationCore(fullPlan, fullMeta);
    } catch (terminalError) {
      recordTerminalContinuationFailure(engine, agent, session, terminalError, runSignal);
      throw terminalError;
    }
  } finally {
    state.boundedParallelContinuation = false;
  }
  clearAutoResumable(engine, session, state);
  return { handled: true, result: contDone };
}

/**
 * Core automatic pressure / context-overflow compaction implementation.
 * @param {object} engine
 * @param {object} agent
 * @param {'pressure'|'context-overflow'} trigger
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<object|null>} The batch result, a deferral record, or null for skipped work.
 * May call the model, replace session content and persist archives and resumable state.
 * @throws COMPACTION_STOPPED or COMPACTION_CAPACITY_BLOCKED when policy prevents progress.
 */
export async function compactIfNeededInner(engine, agent, trigger, signal) {
  const session = agent?.session;
  if (!session) return null;
  const admission = await prepareAutoCompaction(engine, agent, session, trigger, signal);
  if (!admission) return null;

  let autoResult;
  try {
    autoResult = await engine._withVerifiedCheckpointSources(session, signal, () =>
      runAdmittedAutoCompaction(engine, agent, session, trigger, signal, admission));
  } finally {
    engine._busy.delete(session);
  }
  if (autoResult != null && autoResult?.deferred !== true) {
    engine.clearSkipCompactionOnce?.(session);
    engine._deferredCompactions?.delete?.(session.id);
    await engine._runPostCompactHook({ session, trigger, manual: false, focusInstruction: '', result: autoResult, signal });
  }
  return autoResult;
}

async function runAdmittedAutoCompaction(engine, agent, session, trigger, signal, admission) {
    const prep = await planAdmittedAutoCompaction(engine, agent, session, trigger, signal, admission);
    if (!prep) return null;
    const {
      measurement: currentMeasurementStart,
      spec,
      pendingContinuation,
      initialReductionTarget,
      entryTurn,
      preHookResult,
      initialTargetRange,
      initialTargetSeqs,
      disableDownwardBpeDrift = false,
    } = prep;
    const { effectiveFocus, additionalContext } = preHookResult;
    const softenCoverageForFocus = false;
    const progressScope = engine._buildProgressScope(session, initialTargetSeqs, {
      beforeTokens: currentMeasurementStart.totalTokens,
    });

    let heldFailure;
    const execute = () => engine._trackRun(
    session,
    {
      trigger,
      phase: 'detecting',
      turn: entryTurn,
      beforeTokens: currentMeasurementStart.totalTokens,
      currentTokens: currentMeasurementStart.totalTokens,
      targetTokens: initialReductionTarget,
      overallPercent: 2,
      overallProcessedNodes: 0,
      overallTotalNodes: progressScope.totalNodes,
      overallProcessedTokens: 0,
      overallTotalTokens: progressScope.totalTokens,
    },
    (runId) => engine._progressScope.run(progressScope, () => engine._runWithCancel(session, runId, signal, async (runSignal, cancelController) => {
      const capacityContext = {};
      const hadPendingContinuationAtEntry = Boolean(pendingContinuation);
      const state = {
        trigger,
        attempts: 0,
        lastMeasurement: currentMeasurementStart,
        initialTotalTokens: currentMeasurementStart.totalTokens,
        lastResult: null,
        pendingOriginals: undefined,
        batchCheckpointSeqs: [],
        waveCount: 0,
        resumableJob: null,
        chunkResults: [],
        foldResults: [],
        reductionTarget: initialReductionTarget,
        hadPendingContinuationAtEntry,
        disableDynamicEstimate: false,
        selectedWithOpenTurnProtection: false,
        openTurnProtectionRelaxed: false,
        openTurnToolRescueAttempted: false,
        deepClearActive: false,
        deepClearTargetTokens: null,
        lastCacheOutcome: null,
        selectionMode: null,
        disableDownwardBpeDrift,
      };
      const useContinuation = measurement => pendingContinuation || (spec.policy.continuationEnabled &&
        shouldStayInContinuationMode(session, { spec, measurement, pendingContinuation }));
      // Individual spans report errors before the pressure loop knows if it can
      // safely defer. Do not persist a breaker trip until that outcome is known.
      if (trigger === 'pressure' && hardBudgetTokens(currentMeasurementStart) < spec.messageBudgetTokens &&
          (!useContinuation(currentMeasurementStart) ||
            resolveProtectedParallelBoundary(session, currentMeasurementStart, spec))) {
        progressScope.holdPressureFailure = error => {
          if (hasNonDeferrableAutoError(error, runSignal)) {
            heldFailure = null;
            return false;
          }
          if (state.chunkResults.length > 0) {
            if (canDeferBelowThresholdRound2Failure(error, runSignal)) {
              state.heldPressureFailure = true;
              heldFailure = error;
              return true;
            }
          }
          if (state.chunkResults.length ||
              !resolveDeferralReasonCode(error) ||
              (!isUnshrinkableBoundedContinuation(state, error) &&
                (hadPendingContinuationAtEntry || readPendingContinuation(engine.sessionState, session)))) {
            heldFailure = null;
            return false;
          }
          state.heldPressureFailure = true;
          heldFailure = error;
          return true;
        };
      }
      const continuationBudget = async (range) => {
        const rawFresh = await engine._measure(session);
        const { fresh, rangeSeqs, tokens: archivedTokens } = measureEffectiveRangeTokens(
          engine,
          session,
          rawFresh,
          agent,
          range,
          { allowDownwardBpeDrift: !state.disableDownwardBpeDrift },
        );
        const retention = computeContinuationRetention(
          engine,
          session,
          rawFresh,
          fresh,
          rangeSeqs,
          archivedTokens,
          currentMeasurementStart.totalTokens,
        );
        const { retainedTokens } = retention;
        const available = Math.min(Math.floor(spec.thresholdTokens / 2), state.reductionTarget - retainedTokens);
        if (available <= 0) {
          throw Object.assign(new Error('Protected system context leaves insufficient room for the requested minimum reduction.'), {
            code: 'CONTINUATION_TOO_LARGE',
            throwSite: 'budget-arith-exhausted',
            topRetainedContributor: computeTopRetainedContributor(session, fresh ?? rawFresh, rangeSeqs, retention),
            retainedTokens,
            reductionTarget: state.reductionTarget,
            available,
            thresholdTokens: spec.thresholdTokens,
            archivedTokens,
          });
        }
        return available;
      };
      const syncAutoResumable = (remaining, chunksCount, wavesCount, batchCps) => {
        if (!state.resumableJob) return;
        const liveSet = new Set(session.surface?.nodes ?? []);
        const liveRem = (remaining ?? []).filter((seq) => liveSet.has(seq));
        state.resumableJob.remainingSeqs = liveRem;
        state.resumableJob.completedNodes = Math.max(state.resumableJob.completedNodes, Math.max(0, state.resumableJob.initialTotalNodes - liveRem.length));
        state.resumableJob.completedTokens = Math.max(state.resumableJob.completedTokens, progressScope.doneTokens);
        state.resumableJob.completedChunks = chunksCount;
        state.resumableJob.waveCount = wavesCount;
        state.resumableJob.batchCheckpointSeqs = (batchCps ?? []).filter((seq) => liveSet.has(seq));
        if (liveRem.length > 0) {
          state.resumableJob = engine._persistResumableRunning(session, state.resumableJob);
        } else {
          clearAutoResumable(engine, session, state);
        }
      };
      try {
        const stage1 = await runAutoStage1Masking(engine, {
          agent,
          session,
          spec,
          trigger,
          pendingContinuation,
          currentMeasurement: currentMeasurementStart,
          initialReductionTarget,
          initialTargetRange,
          initialTargetSeqs,
          effectiveFocus,
          additionalContext,
          progressScope,
          runSignal,
          disableDownwardBpeDrift,
        });
        if (stage1.hasEarlyReturn) return stage1.earlyReturn;
        let currentMeasurement = stage1.currentMeasurement;
        state.lastMeasurement = currentMeasurement;
        state.reductionTarget = stage1.reductionTarget;

        if (trigger === 'context-overflow' && !pendingContinuation) {
          await engine._pruneToolResults(session);
          const afterPrune = await measureAutoBatch(engine, session, agent, state);
          if (afterPrune) {
            currentMeasurement = afterPrune;
            state.reductionTarget = computeAutomaticTargetTokens(currentMeasurement.totalTokens, spec);
            noteDiagnosticMeasurement(currentMeasurement, { thresholdTokens: spec.thresholdTokens, targetTokens: state.reductionTarget });
            engine._trackUpdate(session, { currentTokens: afterPrune.totalTokens, targetTokens: state.reductionTarget });
          }
        }
        if (useContinuation(currentMeasurement)) {
          const contOutcome = await tryAutoContinuationRegion(engine, {
            agent,
            session,
            spec,
            trigger,
            pendingContinuation,
            currentMeasurement,
            continuationBudget,
            capacityContext,
            effectiveFocus,
            additionalContext,
            softenCoverageForFocus,
            runSignal,
            state,
          });
          if (contOutcome.handled) return contOutcome.result;
        }
        return await runAutoSummaryBatchLoop(engine, {
          agent,
          session,
          spec,
          trigger,
          currentMeasurement,
          progressScope,
          runSignal,
          cancelController,
          capacityContext,
          effectiveFocus,
          additionalContext,
          softenCoverageForFocus,
          syncAutoResumable,
          state,
        });
      } catch (error) {
        return await handleAutoBatchFailure(engine, {
          error,
          agent,
          session,
          spec,
          trigger,
          runSignal,
          cancelController,
          capacityContext,
          continuationBudget,
          effectiveFocus,
          additionalContext,
          softenCoverageForFocus,
          syncAutoResumable,
          hadPendingContinuationAtEntry,
          entryPending: pendingContinuation,
          state,
        });
      }
    })),
    );
    try {
      return await execute();
    } catch (error) {
      if (heldFailure && !error?._failureRecorded && !error?.cause?._failureRecorded &&
          !isUserCancelledError(error, signal)) {
        engine._recordFailure(agent, session, heldFailure);
      }
      throw error;
    }
}
