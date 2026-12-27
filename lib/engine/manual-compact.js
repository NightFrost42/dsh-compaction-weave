// Coordinate manual, proactive, idle and migration requests, including resumed jobs.
// Invoke chunk, continuation and fold operations through the supplied engine so callers
// can replace them independently. Never import ../engine.js or release a caller-owned lock.
// Span commits and checkpoint assembly remain outside this module.

import { randomUUID } from 'node:crypto';
import { EXPLICIT_CONFIG_KEYS, resolveManualRetainTokens } from '../config.js';
import { clearResumableCompaction, writeResumableCompaction } from '../state.js';
import {
  clearPendingContinuation,
  clearUncommittedTailPendingContinuation,
  readPendingContinuation,
} from '../continuation-pending.js';
import { continuationEligible, hasContinuation, selectContinuationRange, shouldStayInContinuationMode } from '../continuation.js';
import { selectCachePreservingRange } from '../cache-policy.js';
import { detectBiliSession } from '../foreign-fold.js';
import { noteDiagnosticMeasurement } from '../failure-diagnostics.js';
import { sanitizeFocusInstruction } from '../prompt.js';
import { fitsCapacity, measureSummaryRange, resolveSummaryCapacity } from '../summary-budget.js';
import { traceStagePoint } from '../stage-trace.js';
import { commitObservationMask } from '../observation-mask.js';
import { estimateStage1Sweep } from '../microcompact.js';
import {
  inspectCompactionEntryState,
  selectCompactableRange,
  systemHead,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '../region.js';
import {
  combineBatchResults,
  estimateBulkChunkCount,
  isAbortError,
  isUnshrinkableTailError,
  isUserCancelledError,
  mergeMissingFileAttachments,
  nextCompactionId,
  resolveBulkFoldThreshold,
  resolveParallelContinuation,
} from './shared.js';

function computeProactiveIncrementalRange(session, measurement, policy, explicitRange) {
  const nodes = session?.surface?.nodes ?? [];
  const checkpoints = nodes
    .map((seq, index) => ({ seq, index, event: session.eventAt?.(seq) }))
    .filter((entry) => entry.event?.data?.source?.kind === 'compact-checkpoint');
  const hasCheckpoint = checkpoints.length > 0;
  const cacheRetain = policy.retainTokens ?? Math.max(4096, Math.floor(measurement.totalTokens * policy.retainRatio));

  const validateBoundary = (candidate, minIndex) => {
    if (!candidate || typeof candidate !== 'object') return false;
    const sIdx = nodes.indexOf(candidate.start);
    const eIdx = nodes.indexOf(candidate.end);
    if (sIdx < 0 || eIdx < sIdx || sIdx < minIndex) return false;
    if (sIdx > 0 && !toolPairingBalancedBefore(session, nodes[sIdx])) return false;
    if (eIdx < nodes.length - 1 && !toolPairingBalancedBefore(session, nodes[eIdx + 1])) return false;
    return true;
  };

  if (hasCheckpoint) {
    if (policy.cachePreservePrefix === false) {
      traceStagePoint('proactiveIncrementalRange', { reason: 'cache-preserve-disabled', hasCheckpoint: true });
      return { range: null, skipReason: 'cache-preserve-disabled', cacheRetain };
    }
    const cacheRange = selectCachePreservingRange(session, measurement, cacheRetain, policy, undefined, { continuation: false });
    if (!cacheRange) {
      traceStagePoint('proactiveIncrementalRange', { reason: 'no-cache-preserving-range', hasCheckpoint: true });
      return { range: null, skipReason: 'no-cache-preserving-range', cacheRetain };
    }
    if (explicitRange) {
      const lastCpIdx = checkpoints.at(-1).index;
      const cStartIdx = nodes.indexOf(cacheRange.start);
      const cEndIdx = nodes.indexOf(cacheRange.end);
      const sIdx = nodes.indexOf(explicitRange.start);
      const eIdx = nodes.indexOf(explicitRange.end);
      const valid =
        validateBoundary(explicitRange, lastCpIdx + 1) &&
        cStartIdx >= 0 &&
        cEndIdx >= cStartIdx &&
        sIdx >= cStartIdx &&
        eIdx <= cEndIdx;
      if (!valid) {
        traceStagePoint('proactiveIncrementalRange', { reason: 'explicit-range-invalid', hasCheckpoint: true });
        return { range: null, skipReason: 'explicit-range-invalid', cacheRetain };
      }
      return { range: explicitRange, skipReason: null, cacheRetain };
    }
    return { range: cacheRange, skipReason: null, cacheRetain };
  }

  if (explicitRange) {
    if (!validateBoundary(explicitRange, 0)) {
      traceStagePoint('proactiveIncrementalRange', { reason: 'explicit-range-invalid', hasCheckpoint: false });
      return { range: null, skipReason: 'explicit-range-invalid', cacheRetain };
    }
    return { range: explicitRange, skipReason: null, cacheRetain };
  }

  const initialRange = selectCompactableRange(session, measurement, cacheRetain);
  if (!initialRange) {
    traceStagePoint('proactiveIncrementalRange', { reason: 'no-incremental-range', hasCheckpoint: false });
    return { range: null, skipReason: 'no-incremental-range', cacheRetain };
  }
  return { range: initialRange, skipReason: null, cacheRetain };
}

function canFoldFullSurface(session) {
  const last = session.surface.nodes.at(-1);
  // Preserve unanswered user input and tool results waiting for a reply.
  return last !== undefined && session.eventAt(last)?.type === 'assistant/message' && toolPairingBalancedAfter(session, last);
}

async function prepareManualCompactionSetup(
  engine,
  { session, agent, signal, manual, hookManual = manual, idle, proactive, strictIncremental = false, continuation, expectedPendingId, hookTrigger, explicitRange, allowPolicyRestart, resumableJob, userFocus, hooksHandled, softenCoverageForFocus: softenCoverageOverride, allowForeignFallback = false, fullFold = false },
) {
  if (expectedPendingId === undefined) await engine.recoverPending(session);
  else readPendingContinuation(engine.sessionState, session, { expectedPendingId });
  const measurement = await engine._measure(session);
  if (!measurement && (allowForeignFallback || resumableJob)) {
    signal?.throwIfAborted?.();
    throw Object.assign(new Error('Cannot measure the session for migration or resume.'), {
      code: hookTrigger === 'migration' ? 'BILI_MIGRATION_FAILED' : 'TOKEN_METER_UNAVAILABLE',
      causeCode: 'TOKEN_METER_UNAVAILABLE',
    });
  }
  if (!measurement) return null;
  noteDiagnosticMeasurement(measurement);
  const resolvedPolicy = engine._resolvePolicy(agent);
  let policy = resolvedPolicy;
  if (idle) {
    policy = { ...resolvedPolicy, cachePreservePrefix: false };
    if (resolvedPolicy?.[EXPLICIT_CONFIG_KEYS]) {
      Object.defineProperty(policy, EXPLICIT_CONFIG_KEYS, { value: resolvedPolicy[EXPLICIT_CONFIG_KEYS] });
    }
  }
  const budgetSpec = await engine._resolveSpec(agent, measurement, signal).catch((err) => {
    if (isAbortError(err, signal)) throw err;
    return null;
  });
  let pendingContinuation = expectedPendingId === undefined
    ? readPendingContinuation(engine.sessionState, session)
    : await engine._assertOrphanResumeReady(session, expectedPendingId);
  const incrementalOnly = Boolean(strictIncremental);
  if (
    pendingContinuation &&
    manual &&
    !continuation &&
    !idle &&
    !proactive &&
    !incrementalOnly &&
    (!explicitRange || (resumableJob && resumableJob.trigger !== 'migration')) &&
    !hasContinuation(session)
  ) {
    const acceptedPages = engine._readPendingContinuationAcceptedPages(session, pendingContinuation);
    if (acceptedPages === 0) {
      clearPendingContinuation(engine.sessionState, session.id);
      engine.log('info', 'Cleared 0-accepted-page continuationPending lock for normal /compact; disk continuation-progress ledger retained.');
      pendingContinuation = null;
    }
  }
  if (idle && !pendingContinuation && (policy.idleCompactionMinTokens ?? 0) > 0 && measurement.totalTokens < policy.idleCompactionMinTokens) {
    return null;
  }
  const isPlainManual = Boolean(
    manual &&
      !idle &&
      !proactive &&
      !incrementalOnly &&
      !continuation &&
      !explicitRange &&
      !resumableJob &&
      !allowForeignFallback,
  );
  let rollover = false;
  let cacheRetain = policy.retainTokens ?? Math.max(4096, Math.floor(measurement.totalTokens * policy.retainRatio));
  let baseRetain = idle ? (policy.idleRetainTokens ?? 0) : 0;
  let range = null;
  if (incrementalOnly) {
    if (pendingContinuation) {
      traceStagePoint('proactiveIncrementalRange', { reason: 'pending-continuation' });
      return {
        skipResult: {
          status: 'skipped',
          skipReason: 'pending-continuation',
          reason: 'A continuation rollover is already pending; complete or discard it instead of running proactive incremental compaction.',
        },
      };
    }
    const inc = computeProactiveIncrementalRange(session, measurement, policy, explicitRange);
    cacheRetain = inc.cacheRetain;
    if (!inc.range) {
      const reason =
        inc.skipReason === 'cache-preserve-disabled'
          ? 'Prefix cache preservation is disabled for this route; skipping proactive incremental compaction.'
          : inc.skipReason === 'explicit-range-invalid'
            ? 'The selected incremental span is no longer valid or balanced on the live surface; skipping without touching earlier checkpoints.'
            : 'No legal cache-preserving incremental span is available without rewriting earlier checkpoints.';
      return { skipResult: { status: 'skipped', skipReason: inc.skipReason ?? 'no-incremental-range', reason } };
    }
    range = inc.range;
  } else {
    const preservePlainManualTail = Boolean(isPlainManual && !fullFold);
    rollover = Boolean(
      pendingContinuation ||
        continuation ||
        (!explicitRange && !preservePlainManualTail && policy.continuationEnabled &&
          shouldStayInContinuationMode(session, { spec: budgetSpec, measurement, pendingContinuation, explicitContinuation: continuation })),
    );
    if (isPlainManual && !pendingContinuation && !rollover) {
      const manualRetain = resolveManualRetainTokens({
        policy,
        budgetSpec,
        currentTokens: measurement.totalTokens,
        fullFold: Boolean(fullFold),
      });
      cacheRetain = manualRetain;
      baseRetain = manualRetain;
    }
    // Zero tail retention still protects the last turn in the ordinary range selector.
    // Explicit --all includes that turn when its tool group is complete.
    const foldAll = isPlainManual && fullFold && !pendingContinuation && canFoldFullSurface(session);
    // An existing continuation changes how we summarize, not which unanswered
    // messages or open tool groups a new /compact --all may fold.
    const useFullRange = foldAll || (rollover && !isPlainManual);
    const cacheRange = pendingContinuation || explicitRange || foldAll
      ? null
      : selectCachePreservingRange(session, measurement, cacheRetain, policy, undefined, { continuation: !!rollover });
    range = pendingContinuation
      ? { start: pendingContinuation.seqs[0], end: pendingContinuation.seqs.at(-1) }
      : (explicitRange ?? (cacheRange ?? (useFullRange ? selectContinuationRange(session) : selectCompactableRange(session, measurement, baseRetain))));
  }
  if (!range) {
    if (isPlainManual && !pendingContinuation && !rollover) {
      throw Object.assign(
        new Error(
          'Current visible history fits within the configured manual tail retention budget; nothing to compact (use /compact --all to fold everything).',
        ),
        {
          code: 'NOTHING_TO_COMPACT',
          beforeTokens: measurement.totalTokens,
          retainTokens: baseRetain,
          reason: 'tail-retained',
        },
      );
    }
    return null;
  }
  let idleContinuationTarget = null;
  if (idle && !pendingContinuation) {
    const size = measureSummaryRange(session, range, { policy, budgetSpec, language: policy.language });
    if (rollover || size.minimumCheckpointBytes >= size.sourceBytes) {
      if (
        !policy.continuationEnabled ||
        !policy.archiveEnabled ||
        !(engine.historyToolsAvailableFor?.(session) ?? Boolean(engine.historyToolsAvailable))
      ) {
        return null;
      }
      const next = rollover ? range : selectContinuationRange(session);
      if (!next || !engine._idleContinuationCanShrink(session, next, policy)) return null;
      idleContinuationTarget = next;
    }
  }
  let effectiveFocus = userFocus;
  let additionalContext = '';
  let softenCoverageForFocus = Boolean((manual && userFocus.length > 0) || softenCoverageOverride === true);
  if (!hooksHandled) {
    const preHook = await engine._runPreCompactHook({
      session,
      trigger: hookTrigger,
      manual: Boolean(hookManual),
      focusInstruction: userFocus,
      totalTokens: measurement.totalTokens,
      range: idleContinuationTarget ?? range,
      continuation: Boolean(idleContinuationTarget || rollover),
      signal,
    });
    if (preHook.cancelled) {
      return incrementalOnly
        ? { skipResult: { status: 'skipped', skipReason: 'pre-hook-cancelled', reason: preHook.reason || 'Skipped by pre-compact hook.' } }
        : null;
    }
    effectiveFocus = preHook.effectiveFocus;
    additionalContext = preHook.additionalContext;
    softenCoverageForFocus = preHook.softenCoverageForFocus || softenCoverageOverride === true;
  }
  return {
    measurement,
    policy,
    budgetSpec,
    rollover,
    isPlainManual,
    fullFold: Boolean(fullFold),
    cacheRetain,
    baseRetain,
    range,
    idleContinuationTarget,
    effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
  };
}

async function runManualStage1PreMasking(
  engine,
  {
    session,
    agent,
    policy,
    budgetSpec = null,
    isPlainManual = false,
    fullFold = false,
    triggerName,
    idle,
    proactive,
    strictIncremental = false,
    continuation = false,
    rollover,
    resumableJob,
    allowForeignFallback,
    effectiveFocus,
    additionalContext,
    initialManualSeqs,
    measurement: initMeasurement,
    range: initRange,
    explicitRange,
    cacheRetain,
    baseRetain,
    capacityContext,
    progressScope,
    runSignal,
  },
) {
  let measurement = initMeasurement;
  let range = initRange;
  let skipManualMaskForSessionMemory = false;
  if (
    !idle &&
    !rollover &&
    !allowForeignFallback &&
    !resumableJob &&
    !effectiveFocus &&
    !additionalContext &&
    policy?.sessionMemoryEnabled === true
  ) {
    await engine._awaitOrCancelSessionMemory(session, policy, runSignal, {
      trigger: triggerName,
      continuation: false,
      focusInstruction: effectiveFocus,
      additionalContext,
      allowForeignFallback,
      expectedStartSeq: range?.start,
      expectedEndSeq: range?.end,
      candidateSeqs: initialManualSeqs,
    });
    if (
      initialManualSeqs.length > 0 &&
      engine.sessionMemory?.matchForSpan?.(session, initialManualSeqs, policy, {
        allowPrefixSplit: true,
        spec: engine._getBudgetSpec(session),
      })
    ) {
      skipManualMaskForSessionMemory = true;
    }
  } else {
    engine.sessionMemory?.cancel?.(session.id);
  }
  if (
    !skipManualMaskForSessionMemory &&
    !idle &&
    !proactive &&
    !strictIncremental &&
    !resumableJob &&
    policy.observationMaskingEnabled !== false &&
    policy.archiveEnabled &&
    (engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable)) &&
    inspectCompactionEntryState(session).openTurn !== null
  ) {
    const flushSession = typeof engine.ctx.sessions?.flush === 'function' ? (targetSession) => engine._flushSession(targetSession) : null;
    let totalMaskedCount = 0;
    let totalMaskedSaved = 0;
    let currentBaseRetain = baseRetain;
    for (let maskPass = 0; maskPass < 6; maskPass += 1) {
      runSignal?.throwIfAborted?.();
      const sweep = estimateStage1Sweep({
        session,
        measurement,
        retainTokens: currentBaseRetain,
        policy,
        mode: 'manual',
        compactionId: nextCompactionId(),
      });
      const maskPlan = sweep.maskPlan;
      if (!maskPlan) break;
      let shouldPreMask = measurement.totalTokens >= 65536 && sweep.estimatedTotalSaved >= 4096;
      if (!shouldPreMask && maskPass === 0) {
        try {
          const targets = engine._resolveSummaryTargets(policy, agent);
          if (targets.targets.length > 0) {
            const cap = capacityContext.current ?? await resolveSummaryCapacity(
              engine.ctx,
              targets,
              { ...policy, maxTokens: policy.maxTokens },
              runSignal,
              { singleTarget: true },
            );
            capacityContext.current = cap;
            const rangeMeasure = measureSummaryRange(session, range, {
              policy,
              budgetSpec: engine._getBudgetSpec(session, budgetSpec),
              language: policy.language,
            });
            if (!fitsCapacity(rangeMeasure, cap, { singleTarget: true })) shouldPreMask = true;
          }
        } catch {}
      }
      if (!shouldPreMask) break;
      engine._trackUpdate(session, {
        phase: 'masking',
        overallPercent: Math.min(11, 6 + maskPass * 2),
        maskedCount: totalMaskedCount,
        maskedTokensSaved: totalMaskedSaved,
        overallProcessedTokens: totalMaskedSaved,
        currentTokens: measurement.totalTokens,
      });
      const masked = await commitObservationMask({
        session,
        plan: maskPlan,
        archive: engine.archive,
        log: (level, msg) => engine.log(level, msg),
        flushSession,
        signal: runSignal,
      });
      if (!masked) break;
      engine._invalidateSessionMemory(
        session.id,
        Array.isArray(masked.maskedSeqs) && masked.maskedSeqs.length > 0
          ? { session, affectedSeqs: masked.maskedSeqs, reason: 'stage1-mask' }
          : { force: true, reason: 'stage1-mask' },
      );
      totalMaskedCount += maskPlan.targets.length;
      totalMaskedSaved += masked.shadowedTokenCount ?? maskPlan.totalTokensSaved;
      const prevTokens = measurement.totalTokens;
      const afterMask = await engine._measure(session);
      if (!afterMask) break;
      measurement = afterMask;
      engine._lastTotal.set(session, afterMask.totalTokens);
      noteDiagnosticMeasurement(measurement);
      engine._trackUpdate(session, {
        phase: 'masking',
        overallPercent: Math.min(12, 8 + maskPass * 2),
        maskedCount: totalMaskedCount,
        maskedTokensSaved: totalMaskedSaved,
        overallProcessedTokens: totalMaskedSaved,
        currentTokens: afterMask.totalTokens,
      });
      if (afterMask.totalTokens >= prevTokens) break;
      const makeManualMaskEarlyReturn = (maskedObj) => {
        const mBefore = initMeasurement?.totalTokens ?? 0;
        const mAfter = afterMask?.totalTokens ?? Math.max(0, mBefore - totalMaskedSaved);
        const mRatio = mAfter > 0 && mBefore > 0 ? Number((mBefore / mAfter).toFixed(2)) : 1;
        const mBreakdown = { proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 };
        traceStagePoint('compactionTelemetry', {
          stagePath: 's1-mask',
          summaryInputMode: 'none',
          beforeTokens: mBefore,
          afterTokens: mAfter,
          compressionRatio: mRatio,
          ...mBreakdown,
          auditRejectCount: 0,
          auditFallbackUsed: false,
        });
        const earlyMasked = {
          ...maskedObj,
          shadowedTokenCount: totalMaskedSaved,
          beforeTokens: mBefore,
          afterTokens: mAfter,
          compressionRatio: mRatio,
          checkpointBreakdownBytes: mBreakdown,
          stagePath: 's1-mask',
          summaryInputMode: 'none',
          auditRejectCount: 0,
          auditFallbackUsed: false,
        };
        noteDiagnosticMeasurement(earlyMasked, { stage: 'telemetry' });
        return earlyMasked;
      };
      if (!explicitRange) {
        const nextRetain =
          isPlainManual && !rollover
            ? resolveManualRetainTokens({
                policy,
                budgetSpec,
                currentTokens: measurement.totalTokens,
                fullFold: Boolean(fullFold),
              })
            : null;
        const nextCacheRetain = nextRetain !== null ? nextRetain : cacheRetain;
        const nextBaseRetain = nextRetain !== null ? nextRetain : baseRetain;
        currentBaseRetain = nextBaseRetain;
        range = isPlainManual && fullFold && canFoldFullSurface(session)
          ? selectContinuationRange(session)
          : selectCachePreservingRange(session, measurement, nextCacheRetain, policy, undefined, { continuation: false })
            ?? selectCompactableRange(session, measurement, nextBaseRetain);
        if (!range) return { hasEarlyReturn: true, earlyReturn: makeManualMaskEarlyReturn(masked), measurement, range };
      } else {
        const liveNodes = session.surface?.nodes ?? [];
        const firstIdx = liveNodes.length > 0 && systemHead(session, liveNodes[0]) ? 1 : 0;
        if (firstIdx >= liveNodes.length) return { hasEarlyReturn: true, earlyReturn: makeManualMaskEarlyReturn(masked), measurement, range };
        const safeRange = selectCompactableRange(session, measurement, 0);
        const nextStart = liveNodes.includes(range.start) ? range.start : (safeRange?.start ?? liveNodes[firstIdx]);
        const nextEnd = liveNodes.includes(range.end) ? range.end : (safeRange?.end ?? liveNodes.at(-1));
        const nextStartIdx = liveNodes.indexOf(nextStart);
        const nextEndIdx = liveNodes.indexOf(nextEnd);
        if (nextStartIdx < 0 || nextEndIdx < nextStartIdx) {
          if (!safeRange) return { hasEarlyReturn: true, earlyReturn: makeManualMaskEarlyReturn(masked), measurement, range };
          range = safeRange;
        } else {
          range = { start: nextStart, end: nextEnd };
        }
      }
      if (!maskPlan.hasMore) break;
    }
    if (totalMaskedCount > 0 && range) {
      const postMaskNodes = session.surface?.nodes ?? [];
      const postMaskSeqs = postMaskNodes.slice(postMaskNodes.indexOf(range.start), postMaskNodes.indexOf(range.end) + 1);
      engine._syncProgressScopeAfterMask(progressScope, session, postMaskSeqs, totalMaskedSaved);
    }
  }
  return { hasEarlyReturn: false, measurement, range };
}

async function runManualSummaryBatchLoop(
  engine,
  {
    session,
    agent,
    policy,
    budgetSpec,
    manual,
    triggerName,
    idle,
    strictIncremental = false,
    baseCompletedChunks,
    allowForeignFallback,
    checkpointMeta,
    sourceCommandId,
    effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
    capacityContext,
    runSignal,
    initOrSyncJob,
    clearActiveJob,
    state,
  },
) {
  const maxWaves = 8;
  const foldThreshold = Math.max(2, policy.cacheMaxCheckpoints ?? 4);
  const canFallbackContinuation = !strictIncremental && Boolean(
    policy.continuationEnabled &&
      policy.archiveEnabled &&
      (engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable)),
  );
  const requestedConcurrency = Number.isInteger(policy.summaryConcurrency)
    ? Math.max(1, Math.min(6, policy.summaryConcurrency))
    : 1;

  for (let chunk = 0; chunk < engine.config.maxSummaryChunks; chunk++) {
    runSignal?.throwIfAborted?.();
    const live = new Set(session.surface.nodes);
    state.pending = state.pending.filter((seq) => live.has(seq));
    if (!state.pending.length) {
      clearActiveJob();
      return combineBatchResults(state.results, state.foldResults);
    }
    if (state.results.length || baseCompletedChunks > 0) {
      const remainder = measureSummaryRange(
        session,
        { start: state.pending[0], end: state.pending.at(-1) },
        { policy, budgetSpec: engine._getBudgetSpec(session, budgetSpec), language: policy.language },
      );
      if (remainder.minimumCheckpointBytes >= remainder.sourceBytes) {
        engine.log('info', 'Remaining messages cannot shrink with the selected memory; keeping them on the surface.');
        clearActiveJob();
        return { ...combineBatchResults(state.results, state.foldResults), retainedOriginalSeqs: state.pending };
      }
    }

    const remainingSlots = Math.max(0, engine.config.maxSummaryChunks - chunk);
    if (
      requestedConcurrency > 1 &&
      (state.results.length >= 1 || baseCompletedChunks > 0) &&
      state.pending.length >= 2 &&
      remainingSlots >= 2
    ) {
      const bulkFoldThreshold = Math.max(
        foldThreshold,
        resolveBulkFoldThreshold(
          policy,
          baseCompletedChunks + state.results.length + estimateBulkChunkCount(session, state.pending, policy, capacityContext.current),
        ),
      );
      const concurrentOutcome = await engine._compactChunksConcurrent({
        session,
        agent,
        signal: runSignal,
        pending: state.pending,
        policy,
        budgetSpec,
        manual,
        trigger: triggerName,
        maxTokens: policy.maxTokens,
        capacityContext,
        maxSlices: remainingSlots,
        baseCompletedChunks,
        results: state.results,
        foldResults: state.foldResults,
        batchCheckpointSeqs: state.batchCheckpointSeqs,
        waveCount: state.waveCount,
        maxWaves,
        foldThreshold: bulkFoldThreshold,
        allowForeignFallback,
        checkpointMeta,
        sourceCommandId,
        focusInstruction: effectiveFocus,
        additionalContext,
        softenCoverageForFocus,
        deferCapacityFailureRecord: canFallbackContinuation,
        onAfterCommit: ({ pending: nextPending, waveCount: nextWave, batchCheckpointSeqs: nextCps }) => {
          state.pending = nextPending;
          state.waveCount = nextWave;
          state.batchCheckpointSeqs = nextCps;
          initOrSyncJob(state.pending, baseCompletedChunks + state.results.length, state.waveCount, state.batchCheckpointSeqs);
        },
      });
      if (concurrentOutcome.used) {
        state.pending = concurrentOutcome.pending;
        state.waveCount = concurrentOutcome.waveCount;
        state.batchCheckpointSeqs = concurrentOutcome.batchCheckpointSeqs;
        chunk += Math.max(0, concurrentOutcome.committedCount - 1);
        continue;
      }
      if (concurrentOutcome.committedCount > 0) {
        state.pending = concurrentOutcome.pending;
        state.waveCount = concurrentOutcome.waveCount;
        state.batchCheckpointSeqs = concurrentOutcome.batchCheckpointSeqs;
        chunk += concurrentOutcome.committedCount;
        if (!state.pending.length) {
          clearActiveJob();
          return combineBatchResults(state.results, state.foldResults);
        }
      }
    }

    engine._trackUpdate(session, {
      phase: 'planning',
      chunkIndex: baseCompletedChunks + state.results.length + 1,
      chunkTotal: null,
      waveIndex: state.waveCount > 0 ? state.waveCount + 1 : null,
      retryReasonCode: null,
      ...engine._computeCompressionProgress(session, [], 0),
    });
    const result = await engine._compactRegionCore(state.pending[0], state.pending.at(-1), agent, runSignal, {
      manual,
      trigger: triggerName,
      maxTokens: policy.maxTokens,
      policy,
      budgetSpec,
      capacityContext,
      skipUnshrinkable: idle,
      idle: Boolean(idle),
      deferCapacityFailureRecord: canFallbackContinuation,
      ...(effectiveFocus ? { focusInstruction: effectiveFocus } : {}),
      ...(additionalContext ? { additionalContext } : {}),
      softenCoverageForFocus,
      ...(allowForeignFallback ? { allowForeignFallback: true } : {}),
      ...(checkpointMeta ? { checkpointMeta } : {}),
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
    });
    if (!result) {
      clearActiveJob();
      const liveEmpty = new Set(session.surface?.nodes ?? []);
      const remEmpty = state.pending.filter((seq) => liveEmpty.has(seq));
      return {
        ...combineBatchResults(state.results, state.foldResults),
        ...(remEmpty.length > 0 ? { retainedOriginalSeqs: remEmpty } : {}),
      };
    }
    state.results.push(result);
    if (typeof result.replacementSeq === 'number') state.batchCheckpointSeqs.push(result.replacementSeq);
    const liveAfter = new Set(session.surface.nodes);
    state.pending = state.pending.filter((seq) => liveAfter.has(seq));
    engine._trackUpdate(session, { retryReasonCode: null, ...engine._computeCompressionProgress(session, [], 0) });
    initOrSyncJob(state.pending, baseCompletedChunks + state.results.length, state.waveCount, state.batchCheckpointSeqs);
    const serialFoldThreshold = Math.max(
      foldThreshold,
      resolveBulkFoldThreshold(
        policy,
        baseCompletedChunks + state.results.length + estimateBulkChunkCount(session, state.pending, policy, capacityContext.current),
      ),
    );
    if (state.batchCheckpointSeqs.length >= serialFoldThreshold && state.pending.length > 0 && state.waveCount < maxWaves && chunk + 1 < engine.config.maxSummaryChunks) {
      state.waveCount += 1;
      const folded = await engine._tryHierarchicalFold({
        session,
        agent,
        signal: runSignal,
        batchCheckpointSeqs: state.batchCheckpointSeqs,
        policy,
        budgetSpec,
        manual,
        maxTokens: policy.maxTokens,
        capacityContext,
        sourceCommandId,
        waveIndex: state.waveCount,
        allowForeignFallback,
        checkpointMeta,
        focusInstruction: effectiveFocus,
        additionalContext,
        softenCoverageForFocus,
      });
      if (folded) {
        state.foldResults.push(folded);
        state.batchCheckpointSeqs = typeof folded.replacementSeq === 'number' ? [folded.replacementSeq] : [];
        initOrSyncJob(state.pending, baseCompletedChunks + state.results.length, state.waveCount, state.batchCheckpointSeqs);
      } else {
        state.batchCheckpointSeqs = [];
      }
    }
    if (state.pending.length > 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  if (state.pending.some((seq) => session.surface.nodes.includes(seq))) {
    throw Object.assign(new Error(`manual compaction reached maxSummaryChunks=${engine.config.maxSummaryChunks}; completed chunks remain committed`), {
      code: 'SUMMARY_BATCH_LIMIT',
    });
  }
  clearActiveJob();
  return combineBatchResults(state.results, state.foldResults);
}

async function handleManualBatchError(
  engine,
  {
    error,
    session,
    agent,
    policy,
    manual,
    idle,
    strictIncremental = false,
    hasBoundedTail = false,
    triggerOverride,
    hookTrigger,
    sourceCommandId,
    resumableJob,
    baseCompletedChunks,
    allowForeignFallback,
    checkpointMeta,
    allowPolicyRestart,
    manualRetry,
    effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
    capacityContext,
    runSignal,
    cancelController,
    initOrSyncJob,
    clearActiveJob,
    state,
  },
) {
  const liveAtError = new Set(session.surface?.nodes ?? []);
  state.pending = state.pending.filter((seq) => liveAtError.has(seq));
  if (
    triggerOverride === 'migration' &&
    (state.results.length + baseCompletedChunks) > 0 &&
    isUnshrinkableTailError(error) &&
    !detectBiliSession(session).detected
  ) {
    engine.log('info', 'Migration cleared all billion-context nodes; retaining unshrinkable non-bili tail on surface.');
    clearActiveJob();
    return { ...combineBatchResults(state.results, state.foldResults), retainedOriginalSeqs: state.pending };
  }
  let finalError = error;
  const contResults = [];
  const boundedEndSeq = hasBoundedTail
    ? (state.pending.length > 0 ? state.pending.at(-1) : null)
    : undefined;
  if (
    !strictIncremental &&
    policy.continuationEnabled &&
    policy.archiveEnabled &&
    (engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable)) &&
    continuationEligible(error) &&
    !runSignal?.aborted &&
    (!hasBoundedTail || Number.isSafeInteger(boundedEndSeq))
  ) {
    try {
      const contRun = await engine._runContinuationWaves({
        session,
        agent,
        policy,
        maxTokens: policy.maxTokens,
        signal: runSignal,
        capacityContext,
        manual,
        trigger: hookTrigger,
        sourceCommandId,
        idle: Boolean(idle),
        allowForeignFallback,
        checkpointMeta,
        allowPolicyRestart,
        manualRetry: manualRetry || manual,
        maxWaves: 12,
        collector: contResults,
        suppressNotSmallerFailureRecord: (state.results.length + baseCompletedChunks) > 0,
        focusInstruction: effectiveFocus,
        additionalContext,
        softenCoverageForFocus,
        originalSeqs: state.pending,
        ...(Number.isSafeInteger(boundedEndSeq) ? { endSeq: boundedEndSeq } : {}),
        onWaveCommitted: () => {
          const liveNow = new Set(session.surface.nodes);
          state.pending = state.pending.filter((seq) => liveNow.has(seq));
          initOrSyncJob(state.pending, baseCompletedChunks + state.results.length + contResults.length, state.waveCount + contResults.length, []);
        },
      });
      if (contRun.idleSkipped) {
        clearActiveJob();
        const liveIdle = new Set(session.surface?.nodes ?? []);
        const remIdle = state.pending.filter((seq) => liveIdle.has(seq));
        return {
          ...combineBatchResults([...state.results, ...contResults], state.foldResults),
          ...(remIdle.length > 0 ? { retainedOriginalSeqs: remIdle } : {}),
        };
      }
      if (contResults.length > 0) {
        clearActiveJob();
        const combined =
          state.results.length === 0 && state.foldResults.length === 0 && contResults.length === 1
            ? contResults[0]
            : combineBatchResults([...state.results, ...contResults], state.foldResults);
        return contRun.retainedOriginalSeqs
          ? { ...combined, retainedOriginalSeqs: contRun.retainedOriginalSeqs }
          : combined;
      }
    } catch (contError) {
      finalError = contError;
    }
  }
  if (
    triggerOverride === 'migration' &&
    (state.results.length + contResults.length + baseCompletedChunks) > 0 &&
    isUnshrinkableTailError(finalError) &&
    !detectBiliSession(session).detected
  ) {
    engine.log('info', 'Migration cleared all billion-context nodes; retaining unshrinkable non-bili tail on surface.');
    clearActiveJob();
    try { clearUncommittedTailPendingContinuation(engine.sessionState, session); } catch {}
    const liveMig = new Set(session.surface?.nodes ?? []);
    const remMig = state.pending.filter((seq) => liveMig.has(seq));
    return {
      ...combineBatchResults([...state.results, ...contResults], state.foldResults),
      ...(remMig.length > 0 ? { retainedOriginalSeqs: remMig } : {}),
    };
  }
  if (
    (state.results.length + contResults.length + baseCompletedChunks) > 0 &&
    finalError?.code === 'CONTINUATION_NOT_SMALLER' &&
    !detectBiliSession(session).detected
  ) {
    engine.log('info', 'Rolling continuation reached unshrinkable tail after committed chunks; keeping committed progress and retaining tail on surface.');
    clearActiveJob();
    try { clearUncommittedTailPendingContinuation(engine.sessionState, session); } catch {}
    const liveRoll = new Set(session.surface?.nodes ?? []);
    const remRoll = state.pending.filter((seq) => liveRoll.has(seq));
    return {
      ...combineBatchResults([...state.results, ...contResults], state.foldResults),
      ...(remRoll.length > 0 ? { retainedOriginalSeqs: remRoll } : {}),
    };
  }
  if (idle && finalError.code === 'SUMMARY_NOT_SMALLER' && finalError.localCapacityRejection) {
    clearActiveJob();
    return combineBatchResults([...state.results, ...contResults], state.foldResults);
  }
  if (
    !runSignal?.aborted &&
    !isAbortError(finalError, runSignal) &&
    !cancelController.signal.aborted &&
    finalError?.code !== 'cancelled' &&
    finalError?.code !== 'RECOVERY_REQUIRED' &&
    finalError?.code !== 'STATE_UNAVAILABLE' &&
    finalError?.code !== 'commit' &&
    !(finalError?.code === 'CONTINUATION_NOT_SMALLER' && finalError.localCapacityRejection) &&
    finalError?.hookCancelled !== true
  ) {
    try { engine._recordFailure(agent, session, finalError); } catch {}
  }
  if (state.activeJob) {
    const liveFail = new Set(session.surface.nodes);
    state.pending = state.pending.filter((seq) => liveFail.has(seq));
    state.activeJob = {
      ...state.activeJob,
      remainingSeqs: state.pending,
      batchCheckpointSeqs: state.batchCheckpointSeqs.filter((s) => liveFail.has(s)),
    };
    engine._persistResumableInterrupted(session, state.activeJob, finalError, runSignal, {
      userCancelled: cancelController.signal.aborted,
      wasResumed: Boolean(resumableJob),
    });
  }
  const committedAll = [...state.results, ...contResults];
  if (committedAll.length) {
    const allIds = [...committedAll, ...state.foldResults].flatMap((r) => r.compactionIds ?? [r.compactionId]);
    const liveNodes = new Set(session.surface.nodes);
    const remainingSeqsCount = Array.isArray(state.pending)
      ? state.pending.filter((seq) => liveNodes.has(seq)).length
      : 0;
    const causeCode = typeof finalError?.code === 'string' && finalError.code ? finalError.code : null;
    const partial = new Error(`${committedAll.length} summary chunk(s) committed; remaining history retained: ${finalError.message}`, {
      cause: finalError,
    });
    partial.code = 'commit';
    partial.compactionStage = 'commit';
    partial.compactionIds = allIds;
    partial.shadowedSeqs = committedAll.flatMap((r) => (Array.isArray(r.shadowedSeqs) ? r.shadowedSeqs : []));
    partial.partialCommit = true;
    partial.committedChunks = committedAll.length;
    partial.remainingSeqsCount = remainingSeqsCount;
    partial.retryable = causeCode !== 'RECOVERY_REQUIRED';
    partial.causeCode = causeCode;
    const foldedSeqs = new Set(
      state.foldResults.flatMap((f) => (Array.isArray(f?.shadowedSeqs) ? f.shadowedSeqs : [])),
    );
    const survivingResults = [
      ...committedAll.filter((r) => !Number.isSafeInteger(r?.replacementSeq) || !foldedSeqs.has(r.replacementSeq)),
      ...state.foldResults,
    ];
    const mergedMissing = mergeMissingFileAttachments(...survivingResults.map((r) => r?.missingFileAttachments));
    if (mergedMissing.length > 0) {
      partial.missingFileAttachments = mergedMissing;
      partial.skippedMissingFilesCount = mergedMissing.length;
    }
    if (runSignal?.aborted || cancelController.signal.aborted || isUserCancelledError(finalError, runSignal)) {
      partial.userCancelled = true;
    }
    throw partial;
  }
  throw finalError;
}

function createManualJobTracker(
  engine,
  session,
  {
    shouldTrackResumable,
    triggerName,
    progressScope,
    initMeasurement,
    resumableJob,
    originalBackupId,
    allowForeignFallback,
    checkpointMeta,
    effectiveFocus = '',
    softenCoverageForFocus = false,
    state,
  },
) {
  const initOrSyncJob = (seqs, completedChunksCount, nextWaveCount, batchCps) => {
    if (!shouldTrackResumable) return;
    if (!Array.isArray(seqs) || seqs.length === 0) {
      if (state.activeJob) {
        try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
        state.activeJob = null;
      }
      return;
    }
    if (!state.activeJob) {
      state.activeJob = engine._persistResumableRunning(session, resumableJob
        ? {
            ...resumableJob,
            status: 'running',
            interruptReason: null,
            remainingSeqs: [...seqs],
            completedChunks: completedChunksCount,
            waveCount: nextWaveCount,
            batchCheckpointSeqs: [...batchCps],
            ...(resumableJob.focusInstruction || effectiveFocus
              ? { focusInstruction: resumableJob.focusInstruction ?? effectiveFocus }
              : {}),
            ...(resumableJob.softenCoverageForFocus || softenCoverageForFocus
              ? { softenCoverageForFocus: Boolean(resumableJob.softenCoverageForFocus || softenCoverageForFocus) }
              : {}),
            ...(originalBackupId && !resumableJob.originalBackupId ? { originalBackupId } : {}),
          }
        : {
            jobId: `job-${randomUUID().slice(0, 12)}`,
            trigger: triggerName,
            status: 'running',
            remainingSeqs: [...seqs],
            initialTotalNodes: progressScope.totalNodes || seqs.length,
            completedNodes: progressScope.doneNodes ?? 0,
            initialTotalTokens: progressScope.totalTokens || initMeasurement.totalTokens,
            completedTokens: progressScope.doneTokens ?? 0,
            completedChunks: completedChunksCount,
            waveCount: nextWaveCount,
            batchCheckpointSeqs: [...batchCps],
            allowForeignFallback: allowForeignFallback === true,
            checkpointMeta: checkpointMeta && typeof checkpointMeta === 'object' ? { ...checkpointMeta } : null,
            originalBackupId: originalBackupId ?? checkpointMeta?.migrationBackupId ?? null,
            focusInstruction: effectiveFocus || null,
            softenCoverageForFocus: Boolean(softenCoverageForFocus),
            consecutiveFailures: 0,
          });
      return;
    }
    const doneNodes = Math.max(
      state.activeJob.completedNodes ?? 0,
      Math.min(state.activeJob.initialTotalNodes, state.activeJob.initialTotalNodes - seqs.length),
    );
    const doneTokens = Math.max(
      state.activeJob.completedTokens ?? 0,
      Math.min(state.activeJob.initialTotalTokens, progressScope.doneTokens ?? 0),
    );
    state.activeJob = engine._persistResumableRunning(session, {
      ...state.activeJob,
      remainingSeqs: [...seqs],
      completedNodes: doneNodes,
      completedTokens: doneTokens,
      completedChunks: completedChunksCount,
      waveCount: nextWaveCount,
      batchCheckpointSeqs: [...batchCps],
    });
  };
  const clearActiveJob = () => {
    if (state.activeJob || resumableJob) {
      try { clearResumableCompaction(engine.sessionState, session.id); } catch {}
      state.activeJob = null;
    }
  };
  return { initOrSyncJob, clearActiveJob };
}

async function executeManualRolloverFlow(
  engine,
  {
    session,
    agent,
    initRange,
    expectedPendingId,
    initialManualSeqs,
    baseCompletedChunks,
    resumableJob,
    manual,
    hookTrigger,
    sourceCommandId,
    policy,
    budgetSpec,
    idle,
    capacityContext,
    manualRetry,
    allowPolicyRestart,
    effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
    allowForeignFallback,
    checkpointMeta,
    runSignal,
    cancelController,
    initOrSyncJob,
    clearActiveJob,
    state,
  },
) {
  // The pre-compact hook may have replaced the receipt after range selection.
  if (expectedPendingId !== undefined) readPendingContinuation(engine.sessionState, session, { expectedPendingId });
  if (initialManualSeqs.length > 0) {
    initOrSyncJob(resumableJob?.remainingSeqs ?? initialManualSeqs, baseCompletedChunks, resumableJob?.waveCount ?? 0, resumableJob?.batchCheckpointSeqs ?? []);
  }
  try {
    const rolloverResult = await engine._compactRegionCore(initRange.start, initRange.end, agent, runSignal, {
      manual,
      trigger: hookTrigger,
      sourceCommandId,
      policy,
      budgetSpec,
      continuation: true,
      expectedPendingId,
      parallelContinuation: resolveParallelContinuation(policy),
      idle: Boolean(idle),
      capacityContext,
      manualRetry: manualRetry || manual,
      allowPolicyRestart,
      ...(effectiveFocus ? { focusInstruction: effectiveFocus } : {}),
      ...(additionalContext ? { additionalContext } : {}),
      softenCoverageForFocus,
      ...(allowForeignFallback ? { allowForeignFallback: true } : {}),
      ...(checkpointMeta ? { checkpointMeta } : {}),
    });
    const live = new Set(session.surface.nodes);
    const remaining = (resumableJob?.remainingSeqs ?? initialManualSeqs).filter(seq => live.has(seq));
    if (remaining.length) {
      initOrSyncJob(remaining, baseCompletedChunks + 1, (resumableJob?.waveCount ?? 0) + 1, []);
      state.activeJob = writeResumableCompaction(engine.sessionState, session.id, { ...state.activeJob, status: 'interrupted' });
    } else {
      clearActiveJob();
    }
    return rolloverResult;
  } catch (rolloverError) {
    if (expectedPendingId !== undefined && rolloverError?.code === 'CONTINUATION_PENDING_CHANGED') {
      if (state.activeJob && state.activeJob.jobId === engine.sessionState.read(session.id, { bypassCache: true }).resumableCompaction?.jobId) {
        clearActiveJob();
      }
      throw rolloverError;
    }
    if (state.activeJob) {
      engine._persistResumableInterrupted(session, state.activeJob, rolloverError, runSignal, {
        userCancelled: cancelController.signal.aborted,
        wasResumed: Boolean(resumableJob),
      });
    }
    throw rolloverError;
  }
}

async function runManualTrackedFlow(
  engine,
  {
    session,
    agent,
    signal,
    manual,
    idle,
    proactive,
    strictIncremental = false,
    continuation = false,
    expectedPendingId,
    rollover,
    isPlainManual = false,
    fullFold = false,
    measurement: initMeasurement,
    policy,
    budgetSpec,
    cacheRetain,
    baseRetain,
    range: initRange,
    explicitRange,
    sourceCommandId,
    triggerOverride,
    hookTrigger,
    resumableJob,
    allowForeignFallback,
    allowPolicyRestart,
    manualRetry,
    checkpointMeta,
    originalBackupId,
    effectiveFocus,
    additionalContext,
    softenCoverageForFocus,
  },
) {
  const triggerName = triggerOverride ?? (idle ? 'idle' : proactive ? 'proactive' : 'manual');
  const initialManualNodes = session.surface?.nodes ?? [];
  const initialManualSeqs = initialManualNodes.slice(
    initialManualNodes.indexOf(initRange.start),
    initialManualNodes.indexOf(initRange.end) + 1,
  );
  const scopeOpts = {
    beforeTokens: initMeasurement.totalTokens,
    ...(resumableJob
      ? {
          priorCompletedNodes: resumableJob.completedNodes ?? 0,
          priorCompletedTokens: resumableJob.completedTokens ?? 0,
          initialTotalNodes: resumableJob.initialTotalNodes ?? 0,
          initialTotalTokens: resumableJob.initialTotalTokens ?? 0,
        }
      : {}),
  };
  return engine._withProgressScope(session, initialManualSeqs, scopeOpts, (progressScope) =>
    engine._trackRun(
      session,
      {
        trigger: triggerName,
        phase: triggerOverride === 'migration' ? 'migrating' : 'detecting',
        beforeTokens: initMeasurement.totalTokens,
        currentTokens: initMeasurement.totalTokens,
        overallPercent: resumableJob
          ? Math.max(12, Math.min(95, Math.round(12 + 84 * (progressScope.doneNodes / Math.max(1, progressScope.totalNodes)))))
          : (triggerOverride === 'migration' ? 12 : 2),
        overallProcessedNodes: progressScope.doneNodes,
        overallTotalNodes: progressScope.totalNodes,
        overallProcessedTokens: progressScope.doneTokens,
        overallTotalTokens: progressScope.totalTokens,
      },
      (runId) => engine._runWithCancel(session, runId, signal, async (runSignal, cancelController) => {
        const capacityContext = {};
        const shouldTrackResumable = Boolean(resumableJob) || (!idle && !proactive);
        const baseCompletedChunks = resumableJob?.completedChunks ?? 0;
        const state = {
          activeJob: null,
          pending: [],
          results: [],
          foldResults: [],
          batchCheckpointSeqs: [],
          waveCount: 0,
        };
        const { initOrSyncJob, clearActiveJob } = createManualJobTracker(engine, session, {
          shouldTrackResumable,
          triggerName,
          progressScope,
          initMeasurement,
          resumableJob,
          originalBackupId,
          allowForeignFallback,
          checkpointMeta,
          effectiveFocus,
          softenCoverageForFocus,
          state,
        });

        const throwIfNothingToCompact = (currentMeasurement, targetRange) => {
          if (
            !manual ||
            idle ||
            proactive ||
            strictIncremental ||
            continuation ||
            allowForeignFallback ||
            resumableJob ||
            explicitRange ||
            effectiveFocus ||
            additionalContext ||
            readPendingContinuation(engine.sessionState, session)
          ) {
            return;
          }
          const thresholdTokens = budgetSpec?.thresholdTokens;
          if (Number.isFinite(thresholdTokens) && (currentMeasurement?.totalTokens ?? 0) >= thresholdTokens) {
            return;
          }
          const rangeSize = measureSummaryRange(session, targetRange, {
            policy,
            budgetSpec: engine._getBudgetSpec(session, budgetSpec),
            language: policy.language,
          });
          if (rangeSize.minimumCheckpointBytes < rangeSize.sourceBytes) return;
          if (
            rollover &&
            policy.continuationEnabled &&
            policy.archiveEnabled &&
            (engine.historyToolsAvailableFor?.(session) ?? Boolean(engine.historyToolsAvailable)) &&
            engine._idleContinuationCanShrink(session, targetRange, policy)
          ) {
            return;
          }
          throw Object.assign(
            new Error('Current visible history is already minimal relative to preserved requirements; nothing to compact.'),
            {
              code: 'NOTHING_TO_COMPACT',
              beforeTokens: currentMeasurement?.totalTokens ?? 0,
              sourceBytes: rangeSize.sourceBytes,
              minimumCheckpointBytes: rangeSize.minimumCheckpointBytes,
            },
          );
        };

        if (rollover) {
          throwIfNothingToCompact(initMeasurement, initRange);
          return await executeManualRolloverFlow(engine, {
            session,
            agent,
            initRange,
            expectedPendingId,
            initialManualSeqs,
            baseCompletedChunks,
            resumableJob,
            manual,
            hookTrigger,
            sourceCommandId,
            policy,
            budgetSpec,
            idle,
            capacityContext,
            manualRetry,
            allowPolicyRestart,
            effectiveFocus,
            additionalContext,
            softenCoverageForFocus,
            allowForeignFallback,
            checkpointMeta,
            runSignal,
            cancelController,
            initOrSyncJob,
            clearActiveJob,
            state,
          });
        }

        const stage1 = await runManualStage1PreMasking(engine, {
          session,
          agent,
          policy,
          budgetSpec,
          isPlainManual,
          fullFold,
          triggerName,
          idle,
          proactive,
          strictIncremental: Boolean(strictIncremental),
          rollover,
          resumableJob,
          allowForeignFallback,
          effectiveFocus,
          additionalContext,
          initialManualSeqs,
          measurement: initMeasurement,
          range: initRange,
          explicitRange,
          cacheRetain,
          baseRetain,
          capacityContext,
          progressScope,
          runSignal,
        });
        if (stage1.hasEarlyReturn) return stage1.earlyReturn;

        const range = stage1.range;
        throwIfNothingToCompact(stage1.measurement, range);
        const originalNodes = session.surface.nodes;
        state.pending = originalNodes.slice(originalNodes.indexOf(range.start), originalNodes.indexOf(range.end) + 1);
        // Even --all has a boundary when the last message is still awaiting a reply.
        const hasBoundedTail = Boolean(explicitRange) || isPlainManual || baseRetain > 0;
        const initialLiveSet = new Set(originalNodes);
        state.batchCheckpointSeqs = Array.isArray(resumableJob?.batchCheckpointSeqs)
          ? resumableJob.batchCheckpointSeqs.filter((seq) => initialLiveSet.has(seq))
          : [];
        state.waveCount = Number.isInteger(resumableJob?.waveCount) && resumableJob.waveCount >= 0
          ? resumableJob.waveCount
          : 0;
        initOrSyncJob(state.pending, baseCompletedChunks, state.waveCount, state.batchCheckpointSeqs);
        try {
          return await runManualSummaryBatchLoop(engine, {
            session,
            agent,
            policy,
            budgetSpec,
            manual,
            triggerName,
            idle,
            strictIncremental: Boolean(strictIncremental),
            baseCompletedChunks,
            allowForeignFallback,
            checkpointMeta,
            sourceCommandId,
            effectiveFocus,
            additionalContext,
            softenCoverageForFocus,
            capacityContext,
            runSignal,
            initOrSyncJob,
            clearActiveJob,
            state,
          });
        } catch (error) {
          return await handleManualBatchError(engine, {
            error,
            session,
            agent,
            policy,
            manual,
            idle,
            strictIncremental: Boolean(strictIncremental),
            hasBoundedTail,
            triggerOverride,
            hookTrigger,
            sourceCommandId,
            resumableJob,
            baseCompletedChunks,
            allowForeignFallback,
            checkpointMeta,
            allowPolicyRestart,
            manualRetry,
            effectiveFocus,
            additionalContext,
            softenCoverageForFocus,
            capacityContext,
            runSignal,
            cancelController,
            initOrSyncJob,
            clearActiveJob,
            state,
          });
        }
      }),
    ),
  );
}

/**
 * Core manual, proactive, idle-full, or migration compaction pipeline.
 * @param {object} engine
 * @param {object} agent
 * @param {AbortSignal|undefined} signal
 * @param {string|undefined} sourceCommandId
 * @param {boolean} [continuation=false]
 * @param {boolean} [proactive=false]
 * @param {object} [opts] Range, trigger, resume state, hook settings and lock ownership.
 * @returns {Promise<object|null>} A compaction result, an incremental skip record or null.
 * May call the summary model, replace session content and persist archives and resume state.
 * @throws A competing run can raise "busy". An empty manual range can raise NOTHING_TO_COMPACT.
 * A failed batch with committed chunks reports "commit" with partialCommit and the original cause.
 */
export async function compactManualInner(
  engine,
  agent,
  signal,
  sourceCommandId,
  continuation = false,
  proactive = false,
  {
    idle = false,
    explicitRange = null,
    allowForeignFallback = false,
    checkpointMeta = null,
    triggerOverride = null,
    manualOverride = null,
    strictIncremental = false,
    resumableJob = null,
    allowPolicyRestart = false,
    manualRetry = false,
    originalBackupId = resumableJob?.originalBackupId ?? null,
    focusInstruction = '',
    hooksHandled = false,
    hookManual = null,
    softenCoverageForFocus = undefined,
    busyAlreadyHeld = false,
    expectedPendingId,
    fullFold = false,
  } = {},
) {
  const manual = manualOverride !== null ? Boolean(manualOverride) : !proactive;
  const effectiveHookManual = hookManual !== null ? Boolean(hookManual) : manual;
  const session = agent?.session;
  if (!session) return null;
  const ownedBusy = !engine._busy.has(session);
  if (!ownedBusy && !triggerOverride && !busyAlreadyHeld) {
    throw Object.assign(new Error('manual compaction: compaction already in progress'), { code: 'busy' });
  }

  const hookTrigger = triggerOverride ?? (idle ? 'idle' : proactive ? 'proactive' : continuation ? 'manual-continuation' : 'manual');
  engine._assertNoActiveBiliConflict(session, hookTrigger);
  const userFocus = sanitizeFocusInstruction(focusInstruction ?? '');
  let manualResult = null;
  if (ownedBusy) engine._busy.add(session);
  engine._agentBySession.set(session, agent);
  if (idle || continuation || userFocus.length > 0 || allowForeignFallback) {
    engine.sessionMemory?.cancel?.(session.id);
  }
  try {
    const setup = await prepareManualCompactionSetup(engine, {
      session,
      agent,
      signal,
      manual,
      hookManual: effectiveHookManual,
      idle,
      proactive,
      strictIncremental: Boolean(strictIncremental),
      continuation,
      expectedPendingId,
      hookTrigger,
      explicitRange,
      allowPolicyRestart,
      resumableJob,
      userFocus,
      hooksHandled,
      softenCoverageForFocus,
      allowForeignFallback: Boolean(allowForeignFallback),
      fullFold: Boolean(fullFold),
    });
    if (!setup) return null;
    if (setup.skipResult) return setup.skipResult;

    if (setup.idleContinuationTarget) {
      const next = setup.idleContinuationTarget;
      const idleNodes = session.surface?.nodes ?? [];
      const idleTargetSeqs = idleNodes.slice(idleNodes.indexOf(next.start), idleNodes.indexOf(next.end) + 1);
      manualResult = await engine._withProgressScope(session, idleTargetSeqs, { beforeTokens: setup.measurement.totalTokens }, (idleScope) =>
        engine._trackRun(
          session,
          {
            trigger: 'idle',
            phase: 'continuing',
            beforeTokens: setup.measurement.totalTokens,
            currentTokens: setup.measurement.totalTokens,
            overallPercent: 12,
            overallProcessedNodes: 0,
            overallTotalNodes: idleScope.totalNodes,
            overallProcessedTokens: 0,
            overallTotalTokens: idleScope.totalTokens,
          },
          (runId) =>
            engine._runWithCancel(session, runId, signal, (runSignal) =>
              engine._compactRegionCore(next.start, next.end, agent, runSignal, {
                manual,
                trigger: hookTrigger,
                sourceCommandId,
                policy: setup.policy,
                budgetSpec: setup.budgetSpec,
                continuation: true,
                parallelContinuation: resolveParallelContinuation(setup.policy),
                idle: Boolean(idle),
                manualRetry: manualRetry || manual,
                allowPolicyRestart,
                ...(setup.effectiveFocus ? { focusInstruction: setup.effectiveFocus } : {}),
                ...(setup.additionalContext ? { additionalContext: setup.additionalContext } : {}),
                softenCoverageForFocus: setup.softenCoverageForFocus,
              }),
            ),
        ),
      );
    } else {
      manualResult = await runManualTrackedFlow(engine, {
        session,
        agent,
        signal,
        manual,
        idle,
        proactive,
        strictIncremental: Boolean(strictIncremental),
        continuation: Boolean(continuation),
        expectedPendingId,
        rollover: setup.rollover,
        isPlainManual: setup.isPlainManual,
        fullFold: setup.fullFold,
        measurement: setup.measurement,
        policy: setup.policy,
        budgetSpec: setup.budgetSpec,
        cacheRetain: setup.cacheRetain,
        baseRetain: setup.baseRetain,
        range: setup.range,
        explicitRange,
        sourceCommandId,
        triggerOverride,
        hookTrigger,
        resumableJob,
        allowForeignFallback,
        allowPolicyRestart,
        manualRetry,
        checkpointMeta,
        originalBackupId,
        effectiveFocus: setup.effectiveFocus,
        additionalContext: setup.additionalContext,
        softenCoverageForFocus: setup.softenCoverageForFocus,
      });
    }
  } finally {
    if (ownedBusy) engine._busy.delete(session);
  }
  if (!hooksHandled && manualResult != null) {
    await engine._runPostCompactHook({
      session,
      trigger: hookTrigger,
      manual: effectiveHookManual,
      focusInstruction: userFocus,
      result: manualResult,
      signal,
    });
  }
  return manualResult;
}
