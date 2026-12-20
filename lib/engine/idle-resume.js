// Emergency pruning and idle-resume compaction can replace the live session surface.
// Recheck session locks after measurement or hooks before claiming work. Only shared.js
// owns activeTransactions. Automatic pressure admission belongs to auto-pressure.js.
// Use the supplied engine for commit and summary operations. Never import ../engine.js.

import { DEFAULT_CONFIG } from '../config.js';
import { safeErrorText } from '../redact.js';
import { readResumableCompaction } from '../state.js';
import { inspectCompactionEntryState, selectSessionMemory } from '../region.js';
import { commitMicrocompact, planMicrocompact } from '../microcompact.js';
import { commitSnip, planSnip } from '../snip.js';
import { selectContextCollapseSpan, shouldSkipFullIdleSummaryAfterCollapse } from '../context-collapse.js';
import { idleResumeDue } from '../idle-compaction.js';
import { planContinuationMemory, residentConstraints } from '../continuation.js';
import { readPendingContinuation } from '../continuation-pending.js';
import { collectProgressFacts } from '../progress-facts.js';
import { collectWorkReport, scopeWorkReport } from '../work-report.js';
import { noteDiagnosticMeasurement } from '../failure-diagnostics.js';
import { withReferencePolicy } from '../source-provenance.js';
import { traceStagePoint } from '../stage-trace.js';
import { approxTokens } from '../meter.js';
import {
  activeTransactions,
  canonicalMessageBytes,
  createEffectiveView,
  isAbortError,
  isSessionLockBusy,
  isUserCancelledError,
  nextCompactionId,
} from './shared.js';
import { resolveEffectiveCapacityMeasurement } from './routing-budget.js';

const effectiveView = createEffectiveView(resolveEffectiveCapacityMeasurement);

/**
 * Last-resort zero-LLM emergency Snip rescue invoked ONLY at the hard budget
 * wall, pressure-wall failure (>= 95% budget), or context-overflow (413).
 * @param {object} engine
 * @param {object} agent
 * @param {object} spec
 * @param {AbortSignal|undefined} signal
 * @param {string} [reason='budget-wall']
 * @returns {Promise<object|null>} Committed spans after archiving and rewriting the surface, or null if skipped.
 * @throws Cancellation and post-mutation errors (code "commit") propagate, including flush failures.
 */
export async function emergencySnip(engine, agent, spec, signal, reason = 'budget-wall') {
  if (engine._disposed) return null;
  const session = agent?.session;
  if (!session || signal?.aborted || isSessionLockBusy(engine, session).busy) return null;
  const policy = spec?.policy ?? engine._resolvePolicy(agent);
  if (
    (policy.snipEnabled ?? DEFAULT_CONFIG.snipEnabled) === false ||
    !policy.archiveEnabled ||
    !(engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable))
  ) {
    return null;
  }
  if (engine._recoveryBlocked.has(engine._keyOf(session))) return null;
  const entryState = inspectCompactionEntryState(session);
  if (entryState.openTurn === null) return null;
  if (
    entryState.unmatchedCompactionStart !== null &&
    (entryState.latestEndSeedSeq === null || entryState.unmatchedCompactionStart > entryState.latestEndSeedSeq)
  ) {
    return null;
  }
  if (readPendingContinuation(engine.sessionState, session)) return null;
  if (readResumableCompaction(engine.sessionState, session.id)?.trigger === 'migration') return null;

  const snipSig = `${entryState.openTurn}:${session.surface?.replaceGeneration ?? 0}:${session.surface?.nodes?.length ?? 0}`;
  if (engine._snipAttemptedAt.get(session) === snipSig) return null;
  engine._snipAttemptedAt.set(session, snipSig);

  const rawMeasurement = await engine._measure(session);
  const lockAfterMeasure = isSessionLockBusy(engine, session);
  if (!rawMeasurement || engine._disposed || signal?.aborted || lockAfterMeasure.busy) {
    if (lockAfterMeasure.busy && engine._snipAttemptedAt.get(session) === snipSig) {
      engine._snipAttemptedAt.delete(session);
    }
    return null;
  }
  const measurement = effectiveView(engine, session, rawMeasurement, agent);
  if (!spec || !Number.isFinite(spec.messageBudgetTokens) || spec.messageBudgetTokens <= 1) return null;

  const budgetTarget = Math.max(1, spec.messageBudgetTokens);
  let targetTokens = budgetTarget;
  if (measurement.totalTokens < budgetTarget) {
    if (reason === 'pressure-wall') {
      targetTokens = Math.min(
        budgetTarget,
        Number.isFinite(spec.thresholdTokens) && spec.thresholdTokens > 0
          ? Math.min(spec.thresholdTokens, Math.max(1, measurement.totalTokens - 1))
          : Math.max(1, Math.floor(measurement.totalTokens * 0.8)),
      );
    } else if (reason === 'context-overflow') {
      targetTokens = Math.min(budgetTarget, Math.max(1, Math.floor(measurement.totalTokens * 0.8)));
    }
  }

  const plan = withReferencePolicy(policy, () =>
    planSnip(session, measurement, {
      targetTokens,
      keepRecentTurns: policy.snipKeepRecentTurns,
      keepRecentTokens: policy.snipKeepRecentTokens,
      minSavingsTokens: policy.snipMinSavingsTokens,
      maxSpansPerRescue: policy.snipMaxSpansPerRescue,
      allowAdaptiveMaxSpans: true,
      compactionIdPrefix: 'weave-snip',
    }),
  );
  if (!plan || !Array.isArray(plan.spans) || plan.spans.length === 0) return null;

  const projected = Number.isFinite(plan.projectedRemainingTokens)
    ? plan.projectedRemainingTokens
    : Math.max(0, measurement.totalTokens - (plan.totalTokensSaved ?? 0));
  if (measurement.totalTokens >= spec.messageBudgetTokens) {
    if (projected >= spec.messageBudgetTokens) {
      engine.log(
        'warn',
        `emergency snip (${reason}) aborted before write: planned pruning (${plan.totalTokensSaved ?? 0} tok) leaves ${projected} tok >= budget ${spec.messageBudgetTokens}`,
      );
      return null;
    }
  } else if (!((plan.totalTokensSaved ?? 0) > 0 && projected < measurement.totalTokens && projected < spec.messageBudgetTokens)) {
    engine.log(
      'warn',
      `emergency snip (${reason}) aborted before write: insufficient projected savings (${measurement.totalTokens} -> ${projected} tok)`,
    );
    return null;
  }

  const flushSession = typeof engine.ctx.sessions?.flush === 'function'
    ? (targetSession) => engine._flushSession(targetSession)
    : null;

  const lock = isSessionLockBusy(engine, session);
  if (engine._disposed || signal?.aborted || lock.busy) {
    if (engine._snipAttemptedAt.get(session) === snipSig) engine._snipAttemptedAt.delete(session);
    return null;
  }

  engine.sessionMemory?.cancel?.(session.id);
  engine._busy.add(session);
  activeTransactions.add(lock.transactionKey);
  let committed = null;
  try {
    committed = await commitSnip({
      session,
      plan,
      archive: engine.archive,
      log: (lvl, msg) => engine.log(lvl, msg),
      flushSession,
      signal,
    });
  } catch (error) {
    if (isAbortError(error, signal) || error?.surfaceMutated) throw error;
    engine.log('warn', `emergency snip (${reason}) aborted before surface mutation: ${safeErrorText(error)}`);
    return null;
  } finally {
    activeTransactions.delete(lock.transactionKey);
    engine._busy.delete(session);
  }
  if (!committed) return null;

  engine._invalidateSessionMemory(session.id);
  traceStagePoint('emergencySnip', {
    count: committed.shadowedSeqs.length,
    total: committed.shadowedTokenCount,
    reason,
  });
  engine.log(
    'warn',
    `emergency snip (${reason}) pruned ${committed.snippedSpans.length} span(s) ` +
      `(${committed.shadowedSeqs.length} node(s), ~${committed.shadowedTokenCount} tok) with 0 LLM calls; archives preserved`,
  );
  return committed;
}

/**
 * Run Tier-2 idle expired-TTL context collapse without warming prefix cache or failing on unshrinkable spans.
 * @param {object} engine
 * @param {object} agent
 * @param {object} plan
 * @param {object} policy
 * @param {AbortSignal|undefined} signal
 * @param {number|null} [beforeTokens=null]
 * @returns {Promise<object|null>} A committed collapse or null, including local SUMMARY_NOT_SMALLER rejections.
 * May invoke the summary model and persist a surface replacement. Cancellation and other errors propagate.
 */
export async function runContextCollapse(engine, agent, plan, policy, signal, beforeTokens = null) {
  const session = agent?.session;
  if (!session || !plan || !Array.isArray(plan.seqs) || plan.seqs.length === 0) return null;
  if (isSessionLockBusy(engine, session).busy) return null;
  signal?.throwIfAborted?.();
  const collapsePolicy = { ...policy, cachePreservePrefix: false };
  const preHook = await engine._runPreCompactHook({
    session,
    trigger: 'idle',
    manual: false,
    focusInstruction: '',
    totalTokens: beforeTokens,
    range: { start: plan.startSeq, end: plan.endSeq },
    continuation: false,
    signal,
  });
  if (preHook.cancelled) return null;
  if (engine._disposed || signal?.aborted || isSessionLockBusy(engine, session).busy) return null;
  const effectiveFocus = preHook.effectiveFocus;
  const additionalContext = preHook.additionalContext;
  const prevLastTotal = engine._lastTotal.get(session);
  engine._busy.add(session);
  engine._agentBySession.set(session, agent);
  let collapseResult = null;
  try {
    collapseResult = await engine._withProgressScope(
      session,
      plan.seqs,
      { beforeTokens: beforeTokens ?? plan.totalTokens ?? 0 },
      (progressScope) =>
        engine._trackRun(
          session,
          {
            trigger: 'idle',
            phase: 'planning',
            beforeTokens: beforeTokens ?? plan.totalTokens ?? null,
            currentTokens: beforeTokens ?? plan.totalTokens ?? null,
            overallPercent: 10,
            overallProcessedNodes: 0,
            overallTotalNodes: progressScope.totalNodes,
            overallProcessedTokens: 0,
            overallTotalTokens: progressScope.totalTokens,
          },
          (runId) =>
            engine._runWithCancel(session, runId, signal, async (runSignal) => {
              try {
                return await engine._compactRegionCore(plan.startSeq, plan.endSeq, agent, runSignal, {
                  manual: false,
                  policy: collapsePolicy,
                  maxTokens: collapsePolicy.maxTokens,
                  idle: true,
                  trigger: 'idle',
                  skipUnshrinkable: true,
                  checkpointMeta: { contextCollapse: true },
                  ...(effectiveFocus ? { focusInstruction: effectiveFocus } : {}),
                  ...(additionalContext ? { additionalContext } : {}),
                  softenCoverageForFocus: false,
                });
              } catch (err) {
                if (err?.code === 'SUMMARY_NOT_SMALLER' && err?.localCapacityRejection) {
                  engine.log('info', 'idle context collapse span is not locally shrinkable; skipping Tier 2 collapse');
                  if (session?.id) engine.progressTracker?.clear?.(session.id);
                  return null;
                }
                throw err;
              }
            }),
        ),
    );
  } finally {
    engine._busy.delete(session);
  }
  if (collapseResult != null) {
    if ((policy.idleFullSummaryEnabled ?? DEFAULT_CONFIG.idleFullSummaryEnabled) === false) {
      const afterCollapse = await engine._measure(session).catch(() => null);
      const spec = afterCollapse ? await engine._resolveSpec(agent, afterCollapse, signal).catch(() => null) : null;
      if (afterCollapse && spec && afterCollapse.totalTokens >= spec.thresholdTokens) {
        if (prevLastTotal === undefined) engine._lastTotal.delete(session);
        else engine._lastTotal.set(session, prevLastTotal);
      }
    }
    await engine._runPostCompactHook({
      session,
      trigger: 'idle',
      manual: false,
      focusInstruction: '',
      result: collapseResult,
      signal,
    });
  }
  return collapseResult;
}

async function runIdleMicrocompactPasses(engine, agent, session, policy, interval, signal) {
  if (
    !session ||
    engine._busy.has(session) ||
    engine.progressTracker?.hasActiveRun?.(session.id) ||
    (policy.microcompactEnabled ?? DEFAULT_CONFIG.microcompactEnabled) === false ||
    !policy.archiveEnabled ||
    !(engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable)) ||
    inspectCompactionEntryState(session).openTurn === null
  ) {
    return { beforeMeasure: null, afterMicro: null, microResult: null };
  }
  const transactionKey = `${engine.sessionState.root}:${JSON.stringify(session.id)}`;
  if (activeTransactions.has(transactionKey)) {
    return { beforeMeasure: null, afterMicro: null, microResult: null };
  }
  engine._busy.add(session);
  activeTransactions.add(transactionKey);
  try {
    const beforeMeasure = await engine._measure(session);
    const flushSession = typeof engine.ctx.sessions?.flush === 'function'
      ? (targetSession) => engine._flushSession(targetSession)
      : null;
    const microIds = [];
    let totalMaskedCount = 0;
    let totalRepeatedReads = 0;
    let totalMaskedTools = 0;
    let totalMicroSaved = 0;
    for (let pass = 0; pass < 4; pass += 1) {
      signal?.throwIfAborted?.();
      const passMeasure = pass === 0 ? beforeMeasure : await engine._measure(session);
      const microPlan = planMicrocompact(session, passMeasure, {
        compactionId: nextCompactionId(),
        keepRecentTools: policy.microcompactKeepRecentTools,
        thresholdChars: policy.microcompactThresholdChars,
        headChars: policy.microcompactHeadChars,
        tailChars: policy.microcompactTailChars,
        repeatedReadMinChars: policy.microcompactRepeatedReadMinChars,
      });
      if (!microPlan) break;
      let committed;
      try {
        committed = await commitMicrocompact({
          session,
          plan: microPlan,
          archive: engine.archive,
          log: (lvl, msg) => engine.log(lvl, msg),
          flushSession,
          signal,
        });
      } catch (microError) {
        if (!isAbortError(microError, signal)) engine._recordFailure(agent, session, microError);
        throw microError;
      }
      if (!committed) break;
      microIds.push(committed.compactionId);
      totalMaskedCount += microPlan.targets.length;
      totalRepeatedReads += committed.repeatedReadCount ?? microPlan.repeatedReadCount ?? 0;
      totalMaskedTools += committed.maskedToolCount ?? microPlan.maskedToolCount ?? 0;
      totalMicroSaved += committed.shadowedTokenCount ?? microPlan.totalTokensSaved ?? 0;
      if (!microPlan.hasMore) break;
    }
    if (microIds.length === 0) {
      return { beforeMeasure, afterMicro: null, microResult: null };
    }
    engine._invalidateSessionMemory(session.id);
    const microResult = {
      compactionId: microIds[0],
      compactionIds: microIds,
      maskedCount: totalMaskedCount,
      repeatedReadCount: totalRepeatedReads,
      maskedToolCount: totalMaskedTools,
      shadowedTokenCount: totalMicroSaved,
    };
    const afterMicro = await engine._measure(session);
    const s1Before = beforeMeasure?.totalTokens ?? 0;
    const s1After = afterMicro?.totalTokens ?? Math.max(0, s1Before - totalMicroSaved);
    const s1Ratio = s1After > 0 && s1Before > 0 ? Number((s1Before / s1After).toFixed(2)) : 1;
    const s1Breakdown = Object.freeze({ proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 });
    Object.assign(microResult, {
      beforeTokens: s1Before,
      afterTokens: s1After,
      compressionRatio: s1Ratio,
      checkpointBreakdownBytes: s1Breakdown,
      stagePath: 's1-microcompact',
      summaryInputMode: 'none',
      auditRejectCount: 0,
      auditFallbackUsed: false,
    });
    engine.log(
      'info',
      `idle microcompact after ${Math.floor(interval.elapsedMs / 60000)} minute(s): ` +
        `folded ${totalMaskedCount} tool output(s) (${totalRepeatedReads} repeated read(s), ${totalMaskedTools} oversized), ` +
        `saved ~${totalMicroSaved} tok (0 LLM calls)`,
    );
    return { beforeMeasure, afterMicro, microResult };
  } finally {
    activeTransactions.delete(transactionKey);
    engine._busy.delete(session);
  }
}

const IDLE_NON_BYPASSABLE_ERROR_CODES = new Set([
  'RECOVERY_REQUIRED',
  'STATE_UNAVAILABLE',
  'ARCHIVE_FAILED',
  'ARCHIVE_UNAVAILABLE',
  'MEMORY_ARCHIVE_REQUIRED',
  'CONTINUATION_ARCHIVE_INVALID',
  'PERSISTENCE_FAILED',
  'persistence',
  'commit',
  'RESUMABLE_COMPACTION_INVALID',
  'COMPACTION_INVALID_BUDGET',
  'COMPACTION_RETAIN_EXCEEDS_THRESHOLD',
  'COMPACTION_REQUEST_BUDGET_EXCEEDED',
  'COMPACTION_CAPACITY_BLOCKED',
  'COMPACTION_STOPPED',
  'CONTINUATION_CALL_BUDGET',
]);

function hasNonBypassableIdleCause(error, seen = new Set(), depth = 0) {
  if (!error || typeof error !== 'object' || depth > 8 || seen.has(error)) return false;
  seen.add(error);
  if (error.partialCommit === true || error.compactionStage === 'commit' || error.surfaceMutated === true) {
    return true;
  }
  for (const code of [error.code, error.failureCode, error.causeCode]) {
    if (typeof code === 'string' && IDLE_NON_BYPASSABLE_ERROR_CODES.has(code)) return true;
  }
  if (Array.isArray(error.failureCodes)) {
    for (const code of error.failureCodes) {
      if (typeof code === 'string' && IDLE_NON_BYPASSABLE_ERROR_CODES.has(code)) return true;
    }
  }
  if (Array.isArray(error.failures)) {
    for (const item of error.failures) {
      if (hasNonBypassableIdleCause(item, seen, depth + 1)) return true;
    }
  }
  if (error.cause && hasNonBypassableIdleCause(error.cause, seen, depth + 1)) return true;
  return false;
}

function isNonBypassableIdleError(engine, session, error, signal) {
  if (signal?.aborted || isAbortError(error, signal) || isUserCancelledError(error, signal)) return true;
  if (session && engine?._recoveryBlocked?.has?.(engine._keyOf(session))) return true;
  return hasNonBypassableIdleCause(error);
}

/**
 * Use the incoming messages to decide whether an idle session needs compaction.
 * Earlier tiers can archive and replace content before a full model summary is needed.
 * @param {object} engine
 * @param {object} agent
 * @param {AbortSignal|undefined} extSignal
 * @param {Array} messages
 * @returns {Promise<object|null>} Idle status and any committed results, or null when ineligible.
 * @throws Cancellation, RECOVERY_REQUIRED and errors after a partial commit bypass the low-watermark fallback.
 */
export async function compactBeforeResume(engine, agent, extSignal, messages) {
  return engine._runWithActiveSignal(extSignal, async (signal) => {
    const interval = idleResumeDue(agent.session, messages, engine.config.idleCompactionMinutes);
    if (!interval) return null;
    signal?.throwIfAborted?.();
    engine._restoreState(agent.session);
    if (engine._stopped.has(engine._keyOf(agent.session))) {
      engine.log('warn', 'idle compaction skipped because circuit breaker is active for this session');
      return null;
    }

    const policy = engine._resolvePolicy(agent);
    const session = agent.session;
    engine.sessionMemory?.cancel?.(session.id);

    let { beforeMeasure, afterMicro, microResult } = await runIdleMicrocompactPasses(
      engine,
      agent,
      session,
      policy,
      interval,
      signal,
    );

    if (microResult && microResult.maskedCount > 0) {
      const microSpec = afterMicro ? await engine._resolveSpec(agent, afterMicro, signal).catch(() => null) : null;
      if (
        shouldSkipFullIdleSummaryAfterCollapse({
          beforeTokens: beforeMeasure?.totalTokens,
          beforeMicroTokens: beforeMeasure?.totalTokens,
          afterTokens: afterMicro?.totalTokens,
          policy: { ...policy, idleFullSummaryEnabled: true },
          microResult,
          collapseResult: null,
          thresholdTokens: microSpec?.thresholdTokens,
        })
      ) {
        engine.log('info', 'idle microcompact reduced context cleanly; skipping full idle summary');
        const microTel = {
          stagePath: 's1-microcompact',
          summaryInputMode: 'none',
          beforeTokens: microResult.beforeTokens ?? 0,
          afterTokens: microResult.afterTokens ?? 0,
          compressionRatio: microResult.compressionRatio ?? 1,
          proseBytes: 0,
          verbatimUserBytes: 0,
          reinjectBytes: 0,
          metadataBytes: 0,
          auditRejectCount: 0,
          auditFallbackUsed: false,
        };
        traceStagePoint('compactionTelemetry', microTel);
        noteDiagnosticMeasurement(
          {
            ...microTel,
            checkpointBreakdownBytes: { proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 },
          },
          { stage: 'telemetry' },
        );
        return { status: 'microcompacted', result: microResult };
      }
    }

    let collapseResult = null;
    let afterCollapse = afterMicro ?? beforeMeasure;
    if (policy.contextCollapseEnabled === true) {
      signal?.throwIfAborted?.();
      if (!beforeMeasure) {
        beforeMeasure = await engine._measure(session);
        afterCollapse = beforeMeasure;
      }
      const preCollapseMeasure = afterMicro ?? beforeMeasure;
      const beforeCollapseTokens = preCollapseMeasure?.totalTokens ?? null;
      const collapsePlan = selectContextCollapseSpan(
        session,
        session.surface?.nodes ?? [],
        policy,
        preCollapseMeasure ? { measurement: preCollapseMeasure } : undefined,
      );
      if (collapsePlan && collapsePlan.seqs.length > 0) {
        const collapsed = await engine.diagnostics.run(
          session,
          { trigger: 'idle', signal, reportContext: engine._diagnosticContext(agent) },
          () => engine._runContextCollapse(agent, collapsePlan, policy, signal, beforeCollapseTokens),
        );
        signal?.throwIfAborted?.();
        if (collapsed) {
          collapseResult = collapsed;
          afterCollapse = await engine._measure(session);
          engine.log(
            'info',
            `idle context collapse after ${Math.floor(interval.elapsedMs / 60000)} minute(s): ` +
              `collapsed ${collapsePlan.seqs.length} node(s) (${collapsePlan.startSeq}..${collapsePlan.endSeq}), ` +
              `protected ${collapsePlan.protectedTailSeqs.length} tail node(s)`,
          );
        }
      }
    }

    if ((policy.idleFullSummaryEnabled ?? DEFAULT_CONFIG.idleFullSummaryEnabled) === false) {
      if (collapseResult) return { status: 'collapsed', result: collapseResult, ...(microResult ? { microResult } : {}) };
      return microResult ? { status: 'microcompacted', result: microResult } : { status: 'skipped', result: null };
    }
    if (microResult || collapseResult) {
      const postTier2Measure = afterCollapse ?? (await engine._measure(session));
      const spec = postTier2Measure ? await engine._resolveSpec(agent, postTier2Measure, signal).catch(() => null) : null;
      const skipTier3 = shouldSkipFullIdleSummaryAfterCollapse({
        beforeTokens: (afterMicro ?? beforeMeasure)?.totalTokens ?? beforeMeasure?.totalTokens,
        beforeMicroTokens: beforeMeasure?.totalTokens,
        afterTokens: postTier2Measure?.totalTokens,
        policy,
        microResult,
        collapseResult,
        thresholdTokens: spec?.thresholdTokens,
      });
      if (skipTier3) {
        if (collapseResult) {
          engine.log('info', 'idle context collapse reduced context cleanly; skipping full idle summary');
          return { status: 'collapsed', result: collapseResult, ...(microResult ? { microResult } : {}) };
        }
        engine.log('info', 'idle microcompact reduced context cleanly; skipping full idle summary');
        const microTel = {
          stagePath: 's1-microcompact',
          summaryInputMode: 'none',
          beforeTokens: microResult.beforeTokens ?? 0,
          afterTokens: microResult.afterTokens ?? 0,
          compressionRatio: microResult.compressionRatio ?? 1,
          proseBytes: 0,
          verbatimUserBytes: 0,
          reinjectBytes: 0,
          metadataBytes: 0,
          auditRejectCount: 0,
          auditFallbackUsed: false,
        };
        traceStagePoint('compactionTelemetry', microTel);
        noteDiagnosticMeasurement(
          {
            ...microTel,
            checkpointBreakdownBytes: { proseBytes: 0, verbatimUserBytes: 0, reinjectBytes: 0, metadataBytes: 0 },
          },
          { stage: 'telemetry' },
        );
        return { status: 'microcompacted', result: microResult };
      }
    }

    let result = null;
    try {
      result = await engine.diagnostics.run(
        session,
        { trigger: 'idle', signal, reportContext: engine._diagnosticContext(agent) },
        () => engine._compactManual(agent, signal, undefined, false, true, { idle: true }),
      );
    } catch (idleError) {
      if (isNonBypassableIdleError(engine, session, idleError, signal)) {
        throw idleError;
      }
      // Conservative low-watermark pass-through: if full idle summarization fails while context
      // sits strictly below both threshold and half of messageBudgetTokens, allow normal chat
      // through after diagnostic capture so _guardRequestBudget still enforces hard limits.
      const baseMeasure = afterCollapse ?? (await engine._measure(session).catch(() => null));
      const currentMeasure = baseMeasure ? engine._effectiveMeasurement(session, baseMeasure, agent) : null;
      const currentSpec = currentMeasure
        ? await engine._resolveSpec(agent, currentMeasure, signal).catch(() => null)
        : null;
      if (signal?.aborted) throw idleError;
      const totalTokens = currentMeasure?.totalTokens;
      const thresholdTokens = currentSpec?.thresholdTokens;
      const budgetTokens = currentSpec?.messageBudgetTokens;
      const hasFinitePositiveWatermark =
        typeof totalTokens === 'number' &&
        Number.isFinite(totalTokens) &&
        totalTokens > 0 &&
        typeof thresholdTokens === 'number' &&
        Number.isFinite(thresholdTokens) &&
        thresholdTokens > 0 &&
        typeof budgetTokens === 'number' &&
        Number.isFinite(budgetTokens) &&
        budgetTokens > 0;
      if (
        !hasFinitePositiveWatermark ||
        totalTokens >= thresholdTokens ||
        totalTokens >= Math.floor(budgetTokens * 0.5)
      ) {
        throw idleError;
      }
      const errCode = typeof idleError?.code === 'string' && idleError.code ? idleError.code : 'ERROR';
      engine.log(
        'warn',
        `idle full summary failed at low watermark (${totalTokens} < threshold ${thresholdTokens}, ` +
          `< 50% of budget ${budgetTokens}); skipping idle summary (${errCode}) to allow chat step`,
      );
      return {
        status: collapseResult ? 'collapsed' : (microResult ? 'microcompacted' : 'skipped_low_watermark'),
        result: collapseResult ?? microResult ?? null,
        skippedError: { code: errCode },
        ...(collapseResult ? { collapseResult } : {}),
        ...(microResult ? { microResult } : {}),
      };
    }
    signal?.throwIfAborted?.();
    engine.log('info', `idle resume after ${Math.floor(interval.elapsedMs / 60000)} minute(s): ${result ? 'compaction committed' : 'no shrinkable history'}`);
    if (!result && collapseResult) {
      return { status: 'collapsed', result: collapseResult, ...(microResult ? { microResult } : {}) };
    }
    if (!result && microResult) {
      return { status: 'microcompacted', result: microResult };
    }
    return {
      status: result ? 'compacted' : 'skipped',
      result,
      ...(collapseResult ? { collapseResult } : {}),
      ...(microResult ? { microResult } : {}),
    };
  });
}

/**
 * Check whether an idle continuation checkpoint can shrink the selected span.
 * @param {object} engine
 * @param {object} session
 * @param {{start:number,end:number}} range
 * @param {object} policy
 * @returns {boolean} Whether both bytes and tokens shrink, without a model call or commit.
 * CONTINUATION_REQUIREMENTS_TOO_LARGE yields false. Other planning errors propagate.
 */
export function idleContinuationCanShrink(engine, session, range, policy) {
  const nodes = session.surface.nodes;
  const seqs = nodes.slice(nodes.indexOf(range.start), nodes.indexOf(range.end) + 1);
  const selection = selectSessionMemory(session, seqs, {
    maxMessages: policy.preserveRecentMessages,
    maxTokens: policy.preserveRecentUserTokens,
    approxTokens,
  });
  const progress = collectProgressFacts(session, seqs);
  const workReport = scopeWorkReport(collectWorkReport(session, seqs), progress);
  const preserved = residentConstraints(selection.active, session);
  let base;
  try {
    ({ base } = planContinuationMemory(preserved, policy, { workReport, progress }));
  } catch (error) {
    if (error.code === 'CONTINUATION_REQUIREMENTS_TOO_LARGE') return false;
    throw error;
  }
  const blocks = [{ type: 'text', text: base }];
  const source = seqs.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean);
  return (
    canonicalMessageBytes([{ role: 'user', content: blocks }]) < canonicalMessageBytes(source) &&
    engine._estimateCheckpointTokens(blocks) < engine._shadowedTokens(session, seqs)
  );
}
