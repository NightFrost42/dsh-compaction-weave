// Plan and generate concurrent chunks, schedule continuation waves and fold checkpoints.
// Only the first slice may reuse the prefix cache. Completed slices commit in source order.
// Manual orchestration stays in manual-compact.js. Never import it or ../engine.js here.

import { noteDiagnosticAuditFallback } from '../failure-diagnostics.js';
import { dirname } from 'node:path';
import { resolvePreserveRecentQuota } from '../config.js';
import {
  clearUncommittedTailPendingContinuation,
  readPendingContinuation,
} from '../continuation-pending.js';
import {
  DEFAULT_CONTINUATION_WAVE_TOOL_SOURCE_REFS,
  continuationEligible,
  selectContinuationRange,
  selectContinuationWave,
} from '../continuation.js';
import {
  inspectMessagesImages,
  isImageOffloadRequiredError,
  isUnsupportedImageInputError,
  isUpstreamMultimodal400Error,
} from '../image-budget.js';
import { isBiliProxyPreflightError } from '../bili-conflict.js';
import { withReferencePolicy } from '../source-provenance.js';
import { isRateLimitError, runConcurrentPool } from '../concurrency.js';
import { combineSignals } from '../abort.js';
import { dumpAuditRejection } from '../audit-reject.js';
import { reconstructDisputedLines } from '../reconstruct.js';
import { collectReferenceMessages } from '../constraint-scope.js';
import { normalizeRetryReasonCode } from '../progress-tracker.js';
import { compileAndValidateCheckpoint, checkCheckpointSizeReduction } from '../checkpoint-compile.js';
import { approxTokens, blocksToText, safeSessionRequestHeader } from '../meter.js';
import { INTERMEDIATE_SUMMARY_TARGET_CHARS, SUMMARY_TARGET_CHARS } from '../prompt.js';
import {
  memoryDecisionsForSource,
  memoryPolicyInstruction,
  memoryRequirements,
  memorySourceRefs,
} from '../memory-policy.js';
import { createProgressSelector, progressSourceRefs } from '../progress-facts.js';
import { deduplicateRepeatedFileReads } from '../reference-input.js';
import { collectWorkReport, workReportRef } from '../work-report.js';
import {
  DEFAULT_MAX_CHUNK_TOOL_SOURCE_REFS,
  fitsCapacity,
  measureSummaryRange,
  planSummaryRange,
  resolveSummaryCapacity,
  resolveWaveMaxChunkUserMessages,
} from '../summary-budget.js';
import { isOutputTokenTruncationError, latestDurableTarget, summarizeWithChain } from '../summary.js';
import { traceStagePoint } from '../stage-trace.js';
import { isLargeTransportSpan, isTransportOrStreamFailure, measureEffectiveRangeTokens } from './routing-budget.js';
import { buildCacheHealthRouteKey, resolveCompactionPlanDecision } from '../cache-health.js';
import { spanEntries } from '../history.js';
import {
  assertCompactionInactive,
  buildSummarizationInput,
  collectArchivedFiles,
  collectChildArchiveIds,
  createSessionMemorySelector,
  inspectCompactionEntryState,
  preservedForSource,
  selectSessionMemory,
  systemHead,
  toolPairingBalancedAfter,
  validateSurfaceRegion,
} from '../region.js';
import {
  attachArchiveWriteFailure,
  canDeferBelowThresholdRound2Failure,
  canonicalMessageBytes,
  cleanupUncommittedArchive,
  collectInheritedMissingFileAttachments,
  fitCheckpointWithMissingFiles,
  hasNonDeferrableAutoError,
  isAbortError,
  isContinuationSelectionBlocked,
  mergeMissingFileAttachments,
  nextCompactionId,
  resolveBulkFoldThreshold,
  resolveParallelContinuation,
} from './shared.js';

/**
 * Snapshot read-only inputs and metadata for a span before off-session generation.
 * @param {object} engine
 * @param {object} session
 * @param {number[]} seqs
 * @param {object} policy
 * @param {object} [opts]
 */
export function buildPrecomputedSliceSpec(
  engine,
  session,
  seqs,
  policy,
  {
    allowForeignFallback = false,
    snapshotPrecision = null,
    preservePrefixCache = false,
    stripUnsignedReasoning = undefined,
    budgetSpec = null,
    selectMemory = null,
    selectProgress = null,
  } = {},
) {
  const shadowedSeqs = [...seqs];
  const shadowedTokenCount = engine._shadowedTokens(session, shadowedSeqs);
  const shadowedCanonicalBytes = canonicalMessageBytes(
    shadowedSeqs.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean),
  );
  const effectiveStrip =
    stripUnsignedReasoning !== undefined ? Boolean(stripUnsignedReasoning) : !Boolean(preservePrefixCache);
  const input = buildSummarizationInput(session, shadowedSeqs, {
    preservePrefixCache: Boolean(preservePrefixCache),
    stripUnsignedReasoning: preservePrefixCache ? false : effectiveStrip,
    policy,
    ...(selectProgress ? { selectProgress } : {}),
  });
  const previousSummary = shadowedSeqs.some(
    (seq) => session.deriveEventMessage(session.eventAt(seq))?.source?.kind === 'compact-checkpoint',
  )
    ? 'inline checkpoint'
    : null;
  const quota = resolvePreserveRecentQuota({
    policy,
    spec: engine._getBudgetSpec(session, budgetSpec),
    spanTokens: shadowedTokenCount,
  });
  const selectMem = selectMemory ?? ((s, opts) => selectSessionMemory(session, s, opts));
  const memorySelection = selectMem(shadowedSeqs, {
    maxMessages: quota.maxMessages,
    maxTokens: quota.maxTokens,
    archiveEnabled: policy.archiveEnabled,
    ...(Number.isFinite(quota.maxBytes) ? { maxBytes: quota.maxBytes } : {}),
    ...(Number.isFinite(quota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: quota.maxSingleQuoteTokens } : {}),
    ...(Number.isFinite(quota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: quota.maxSingleQuoteBytes } : {}),
    approxTokens,
  });
  const archivedFiles = collectArchivedFiles(session, shadowedSeqs);
  const historyToolsOk = engine.historyToolsAvailableFor?.(session) ?? Boolean(engine.historyToolsAvailable);
  const childArchiveIds = policy.archiveEnabled && historyToolsOk
    ? collectChildArchiveIds(session, shadowedSeqs)
    : [];
  const archiveEntries = policy.archiveEnabled
    ? spanEntries(session, shadowedSeqs, allowForeignFallback ? { allowForeignFallback: true } : undefined)
    : [];
  const workReport = collectWorkReport(session, shadowedSeqs);
  const progressSelection = input.progress;
  const sourceMemory = {
    progressFacts: progressSourceRefs(progressSelection),
    summaryScope: progressSelection?.scope,
    workReport: workReportRef(workReport),
    memoryRequirements: preservedForSource(memoryRequirements(memorySelection.active)) ?? [],
    memorySources: memorySourceRefs(memorySelection.active, session, memorySelection.delegatedTask),
    memoryDecisions: memoryDecisionsForSource(memorySelection.decisions, session),
  };
  const auditSelection = selectMem(shadowedSeqs, {
    approxTokens,
    maxMessages: quota.maxMessages,
    maxTokens: quota.maxTokens,
    ...(Number.isFinite(quota.maxBytes) ? { maxBytes: quota.maxBytes } : {}),
    ...(Number.isFinite(quota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: quota.maxSingleQuoteTokens } : {}),
    ...(Number.isFinite(quota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: quota.maxSingleQuoteBytes } : {}),
    coverageMaxMessages: quota.maxMessages,
    coverageMaxTokens: quota.maxTokens,
    ...(Number.isFinite(quota.maxSingleQuoteTokens) ? { coverageMaxSingleQuoteTokens: quota.maxSingleQuoteTokens } : {}),
    includeRecentDirectSpan: true,
  });
  return {
    start: shadowedSeqs[0],
    end: shadowedSeqs.at(-1),
    seqs: shadowedSeqs,
    shadowedSeqs,
    shadowedTokenCount,
    shadowedCanonicalBytes,
    shadowedTokenPrecision: snapshotPrecision ?? engine._lastPrecision?.get(session) ?? 'unknown',
    preservePrefixCache: Boolean(preservePrefixCache),
    input,
    previousSummary,
    memorySelection,
    archivedFiles,
    childArchiveIds,
    archiveEntries,
    progressSelection,
    sourceMemory,
    auditSelection,
  };
}

function createPrecomputedSpanValidator(
  engine,
  {
    session,
    policy,
    compactionId,
    spec,
    preserved,
    expectedUserMessages,
    referenceMessages,
    memorySelection,
    progressSelection,
    progressPhase,
    softenCoverageForFocus,
    buildSpanCheckpoint,
  },
) {
  const { shadowedSeqs, shadowedTokenCount, shadowedCanonicalBytes } = spec;
  return (result) => {
    if (progressPhase === 'folding') {
      engine._trackUpdate(session, {
        phase: 'auditing',
        ...engine._computeCompressionProgress(session, shadowedSeqs, 0.90),
      });
    }
    result.modelRawOutput ??= result.summary;
    const language = result?.language ?? (policy.language === 'zh' ? 'zh' : 'en');
    const outcome = compileAndValidateCheckpoint({
      rawText: result?.rawText ?? '',
      language,
      format: 'v2',
      session,
      shadowedSeqs,
      preserved,
      expectedUserMessages,
      referenceMessages,
      memorySelection,
      progressSelection,
      policy,
      compactionId,
      buildBlocks: (summary, compiledRawText, pinnedRulesBlock, cbOpts) =>
        buildSpanCheckpoint(summary, compiledRawText, pinnedRulesBlock, cbOpts),
      estimateTokens: (blocks) => engine._estimateCheckpointTokens(blocks),
      shadowedTokenCount,
      shadowedCanonicalBytes,
      pinnedRulesBlock: result?.pinnedRulesBlock ?? '',
      surfaceNodes: session.surface?.nodes ?? [],
      replaceGeneration: session.surface?.replaceGeneration ?? 0,
      softenCoverageForFocus,
      auditSelection: spec.auditSelection,
      splitLost: (lost, pol) => engine._splitAuditLost(lost, pol),
      log: (lvl, msg) => engine.log(lvl, msg),
    });
    if (outcome.rawText !== undefined) result.rawText = outcome.rawText;
    if (outcome.summary !== undefined) result.summary = outcome.summary;
    if (!outcome.ok) {
      if (outcome.pendingValidated) {
        result._pendingValidated = outcome.pendingValidated;
      }
      return outcome;
    }
    if (outcome.pinnedRulesBlock) result.pinnedRulesBlock = outcome.pinnedRulesBlock;
    if (outcome.auditFallback) result.auditFallback = outcome.auditFallback;
    result._validated = outcome.validated;
    delete result._pendingValidated;
    const onAcceptedFallback = () => {
      if (outcome.auditFallback) {
        try { noteDiagnosticAuditFallback(outcome.auditFallback); } catch {}
        const curCount = engine.progressTracker?.snapshot?.(session?.id)?.auditFallbackCount ?? 0;
        engine._trackUpdate(session, { auditFallbackCount: curCount + (outcome.auditFallback.pinnedCount || outcome.auditFallback.count || 1) });
      }
      if (Array.isArray(outcome.semanticWarnings) && outcome.semanticWarnings.length > 0) {
        const firstWarn = outcome.semanticWarnings[0];
        void dumpAuditRejection({
          storageRoot: dirname(engine.archive.root),
          sessionId: session?.id,
          compactionId,
          trigger: spec?.trigger ?? 'parallel-fold',
          target: `${result?.provider ?? '?'}/${result?.model ?? '?'}`,
          code: firstWarn.code,
          message: firstWarn.message,
          attempt: 'advisory',
          modelRawText: blocksToText(result.modelRawOutput ?? result.summary ?? []),
          auditedText: result.rawText,
          report: outcome.audit ?? { lost: outcome.auditAdvisoryLost ?? [] },
          userMessages: expectedUserMessages,
          checkpointBlocks: outcome.blocks,
          coverageThreshold: policy.auditCoverageThreshold,
          softCoverageCount: outcome.audit?.softCoverageCount ?? 0,
          auditFallbackSkippedReason: outcome.auditFallbackSkippedReason ?? null,
        }).catch(() => {});
      }
    };
    if (policy?.auditEnabled !== false && Array.isArray(outcome.tier2Warnings) && outcome.tier2Warnings.length > 0) {
      const firstTier2 = outcome.tier2Warnings[0];
      return {
        ok: false,
        tier2Retry: true,
        code: firstTier2.code,
        message: firstTier2.message,
        audit: outcome.audit ?? { lost: outcome.auditAdvisoryLost ?? [] },
        fallbackResult: { ...result },
        onAcceptedFallback,
      };
    }
    onAcceptedFallback();
    return outcome.listed;
  };
}

async function archiveVerifiedPrecomputedSpan(
  engine,
  { session, compactionId, spec, memorySelection, policy, allowForeignFallback, signal },
) {
  if (!policy.archiveEnabled) return null;
  signal?.throwIfAborted?.();
  const parentSession = session?.header?.parentSession ?? session?.header?.parentSessionId ?? session?.parentSession ?? session?.parentSessionId ?? null;
  const archivePath = await engine.archive.writeSpan({
    sessionId: session.id,
    compactionId,
    entries: spec.archiveEntries,
    signal,
    ...(allowForeignFallback ? { allowForeignFallback: true } : {}),
    ...(typeof parentSession === 'string' && parentSession.trim() ? { parentSession: parentSession.trim() } : {}),
  });
  if (!archivePath) {
    const error = attachArchiveWriteFailure(
      engine,
      session.id,
      compactionId,
      new Error('compaction: archiving the shadowed span failed; refusing to replace it on the surface'),
    );
    error.code = 'ARCHIVE_FAILED';
    throw error;
  }
  try {
    signal?.throwIfAborted?.();
    if (memorySelection.decisions.length > 0) {
      signal?.throwIfAborted?.();
      const verified = await engine.archive.readSpan(session.id, compactionId);
      if (!verified.ok || verified.entries.length !== spec.archiveEntries.length || verified.entries.some((entry, i) => entry.seq !== spec.archiveEntries[i].seq)) {
        throw Object.assign(new Error('Source archive verification failed; original context retained.'), { code: 'CONTINUATION_ARCHIVE_INVALID' });
      }
    }
    return archivePath;
  } catch (err) {
    await cleanupUncommittedArchive(engine, session, compactionId);
    throw err;
  }
}

async function runPrecomputedSummarizeChain(
  engine,
  {
    session,
    agent,
    policy,
    targets,
    capacity,
    maxTokens,
    signal,
    spec,
    workerInput,
    compactionId,
    preserved,
    expectedUserMessages,
    targetChars,
    focusInstruction,
    additionalContext,
    trigger,
    onAttemptError,
    onProgress,
    onExhaustionFallback,
    softenCoverageForFocus = false,
    validate,
    buildSpanCheckpoint,
  },
) {
  let dispatches = 0;
  const extraGenerationBudget = { used: 0, max: 1 };
  const auditFallbackEligibility = {
    auditBlockOnLoss: policy.auditBlockOnLoss,
    auditProvenanceBlock: policy.auditProvenanceBlock,
    softenCoverageForFocus,
  };
  const runChunkSummarize = (stripImagesForSummary) =>
    summarizeWithChain({
      ctx: engine.ctx,
      summaryActivity: engine.summaryActivity,
      agent,
      input: workerInput,
      chain: targets,
      options: {
        maxTokens: maxTokens ?? policy.maxTokens,
        singleTarget: true,
        ...(stripImagesForSummary ? { stripImagesForSummary: true } : {}),
        timeoutMs: policy.summaryTimeoutMs,
        retryCount: policy.summaryRetryCount,
        retryDelayMs: policy.summaryRetryDelayMs,
        language: policy.language,
        previousSummary: spec.previousSummary,
        capacity,
        preservePrefixCache: Boolean(spec?.preservePrefixCache),
        reasoningEffortPolicy: policy.summaryReasoningEffort,
        ...(targetChars !== undefined ? { targetChars } : {}),
        ...(focusInstruction ? { focusInstruction } : {}),
        ...(additionalContext ? { additionalContext } : {}),
        userMessages: preserved,
        onUsageObserved: ({ routeKey, target, inputTokens, usage, isolatedTranscript, preservePrefixCache: attemptVerbatim }) => {
          if (isolatedTranscript === true) return;
          const obsRouteKey = buildCacheHealthRouteKey(target, safeSessionRequestHeader(session)?.config) || routeKey;
          const obs = engine.cacheHealth?.recordObservation(obsRouteKey, {
            inputTokens,
            usage,
            preservePrefixCache: attemptVerbatim !== undefined ? attemptVerbatim === true : Boolean(spec?.preservePrefixCache),
          });
          if (obs) {
            traceStagePoint('cacheHealthObservation', {
              ...(obs.missKind ? { missKind: obs.missKind } : {}),
              cacheHealthReason: obs.ignoredReason ?? (obs.adapted ? 'degraded' : 'healthy'),
              ...(Number.isFinite(obs.comparableInputTokens) ? { summaryInputTokens: obs.comparableInputTokens } : {}),
            });
          }
        },
        afterRequest: (meta) => {
          if (meta?.requestStarted === true) dispatches += 1;
        },
        onAttemptError: (attemptErr, meta) => {
          if (typeof onAttemptError === 'function') onAttemptError(attemptErr, meta);
          const retryReasonCode = normalizeRetryReasonCode(attemptErr);
          if (retryReasonCode) {
            engine._trackUpdate(session, {
              retryReasonCode,
              ...(retryReasonCode === 'RATE_LIMITED' ? { rateLimited: true } : {}),
            });
          }
        },
        ...(typeof onProgress === 'function' ? { onProgress } : {}),
        reconstruct: ({ result, verdict, modelRawText }) => {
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
          return { ...result, rawText: rebuilt.text, summary: [{ type: 'text', text: rebuilt.text }], reconstruction: receipts };
        },
        onRejected: ({ result, verdict, modelRawText, attempt, attemptFallbackSkippedReason }) => dumpAuditRejection({
          storageRoot: dirname(engine.archive.root),
          sessionId: session?.id,
          compactionId,
          trigger,
          target: `${result?.provider ?? '?'}/${result?.model ?? '?'}`,
          code: verdict.code,
          message: verdict.message,
          attempt,
          modelRawText,
          auditedText: result.rawText,
          report: verdict.audit,
          userMessages: expectedUserMessages,
          checkpointBlocks: verdict.audit ? buildSpanCheckpoint(result.summary, result.rawText, '', { suppressTelemetry: true }) : undefined,
          coverageThreshold: policy.auditCoverageThreshold,
          softCoverageCount: verdict?.audit?.softCoverageCount ?? 0,
          auditFallbackSkippedReason: result?.auditFallback?.skippedReason ?? null,
          attemptFallbackSkippedReason: attemptFallbackSkippedReason ?? result?.auditFallback?.attemptSkippedReason ?? null,
        }),
        ...(onExhaustionFallback ? { onExhaustionFallback, instantPinOnFirstReject: policy.auditExhaustionPolicy !== 'block' } : {}),
        extraGenerationBudget,
        auditFallbackEligibility,
        validate,
      },
      signal: signal ?? new AbortController().signal,
    });

  const workerHasImages = inspectMessagesImages(workerInput?.messages).imageCount > 0;
  let res;
  let ok = false;
  try {
    try {
      res = await runChunkSummarize(false);
    } catch (summaryErr) {
      if (
        !signal?.aborted &&
        !isAbortError(summaryErr, signal) &&
        !isBiliProxyPreflightError(summaryErr) &&
        (isImageOffloadRequiredError(summaryErr) ||
          isUpstreamMultimodal400Error(summaryErr) ||
          (workerHasImages && isUnsupportedImageInputError(summaryErr, { inputHasUnstrippedImages: true })))
      ) {
        res = await runChunkSummarize(true);
      } else {
        throw summaryErr;
      }
    }
    ok = true;
  } finally {
    const finalDispatches = Number.isSafeInteger(dispatches) && dispatches > 0
      ? dispatches
      : (Number.isSafeInteger(res?.streamDispatches) ? res.streamDispatches : 0);
    traceStagePoint('parallelFoldDispatch', {
      mode: trigger ?? 'chunk',
      dispatches: finalDispatches,
      count: spec.shadowedSeqs?.length ?? 0,
      ok,
    });
  }
  const finalDispatches = Number.isSafeInteger(dispatches) && dispatches > 0
    ? dispatches
    : (Number.isSafeInteger(res?.streamDispatches) ? res.streamDispatches : 0);
  return res && typeof res === 'object' ? { ...res, dispatches: finalDispatches } : res;
}

/**
 * Generate, validate, audit, and archive a span off-session before touching compaction locks.
 * @param {object} engine
 * @param {object} opts
 */
export async function generateValidatedPrecomputedSpan(
  engine,
  {
    session,
    agent,
    policy,
    budgetSpec = null,
    targets,
    capacity,
    maxTokens,
    signal,
    spec,
    referenceMessages,
    allowForeignFallback = false,
    progressPhase = 'summarizing',
    targetChars = SUMMARY_TARGET_CHARS,
    focusInstruction = '',
    additionalContext = '',
    softenCoverageForFocus = false,
    trigger = null,
    onAttemptError = null,
    onProgress = null,
  },
) {
  signal?.throwIfAborted?.();
  const compactionId = nextCompactionId();
  const {
    shadowedSeqs,
    shadowedTokenCount,
    shadowedCanonicalBytes,
    memorySelection,
    progressSelection,
    archivedFiles,
    childArchiveIds,
  } = spec;
  const preserved = memorySelection.preserved;
  const expectedUserMessages = [...memorySelection.active, ...memorySelection.retained];
  if (memorySelection.decisions.some((d) => d.reason === 'oldest-quote-evicted') && !policy.archiveEnabled) {
    throw Object.assign(new Error('Memory selection requires a verified source archive.'), { code: 'MEMORY_ARCHIVE_REQUIRED' });
  }

  const workerInput = {
    ...spec.input,
    messages: [
      ...spec.input.messages,
      { role: 'user', content: [{ type: 'text', text: memoryPolicyInstruction(memorySelection) }] },
    ],
  };

  const resolvedBudgetSpec = engine._getBudgetSpec(session, budgetSpec);
  const spanIoCache = { livenessBySummary: new Map(), reinjectByLimits: new Map() };
  let lastReinjectMeasured = null;
  const buildSpanCheckpoint = (summaryBlocks, summaryText = '', pinnedRules = '', checkpointOpts = undefined) =>
    engine._buildSpanCheckpointWithMetadata({
      session,
      shadowedSeqs,
      policy,
      compactionId,
      summaryBlocks,
      summaryText,
      pinnedRules,
      preserved,
      workReport: spec.input.workReport,
      progress: progressSelection,
      shadowedTokenCount,
      shadowedCanonicalBytes,
      archivedFiles,
      childArchiveIds,
      budgetSpec: resolvedBudgetSpec,
      spanIoCache,
      suppressTelemetry: checkpointOpts?.suppressTelemetry === true,
      skipDiskLiveness: checkpointOpts?.skipDiskLiveness === true,
      skipReinject: checkpointOpts?.skipReinject === true,
      onReinjectMeasured: checkpointOpts?.onReinjectMeasured
        ?? (checkpointOpts?.suppressTelemetry === true ? null : (info) => { lastReinjectMeasured = info; }),
    });

  const onExhaustionFallback = engine._makeAuditExhaustionFallback({
    session,
    policy,
    compactionId,
    shadowedSeqs,
    shadowedTokenCount,
    shadowedCanonicalBytes,
    preserved,
    expectedUserMessages,
    memorySelection,
    progressSelection,
    referenceMessages,
    softenCoverageForFocus,
    auditSelection: spec.auditSelection,
    buildSpanCheckpoint,
  });

  const validate = createPrecomputedSpanValidator(engine, {
    session,
    policy,
    compactionId,
    spec,
    preserved,
    expectedUserMessages,
    referenceMessages,
    memorySelection,
    progressSelection,
    progressPhase,
    softenCoverageForFocus,
    buildSpanCheckpoint,
  });

  const summarized = await runPrecomputedSummarizeChain(engine, {
    session,
    agent,
    policy,
    targets,
    capacity,
    maxTokens,
    signal,
    spec,
    workerInput,
    compactionId,
    preserved,
    expectedUserMessages,
    targetChars,
    focusInstruction,
    additionalContext,
    trigger,
    onAttemptError,
    onProgress,
    onExhaustionFallback,
    softenCoverageForFocus,
    validate,
    buildSpanCheckpoint,
  });

  const archivePath = await archiveVerifiedPrecomputedSpan(engine, {
    session,
    compactionId,
    spec,
    memorySelection,
    policy,
    allowForeignFallback,
    signal,
  });
  const inheritedMissingFiles = collectInheritedMissingFileAttachments(session, shadowedSeqs);
  const archiveMissingFiles = policy.archiveEnabled && archivePath
    ? (engine.archive.consumeLastWriteMissingFiles?.(session.id, compactionId) ?? [])
    : [];
  const missingFileAttachments = mergeMissingFileAttachments(inheritedMissingFiles, archiveMissingFiles);
  let checkpointBlocks =
    summarized?._validated?.blocks ?? buildSpanCheckpoint(
      summarized.summary,
      summarized.rawText,
      summarized?.pinnedRulesBlock ?? '',
      { suppressTelemetry: true, onReinjectMeasured: (info) => { lastReinjectMeasured = info; } },
    );
  if (missingFileAttachments.length > 0) {
    const localBudgetTokens = null;
    const fitRes = fitCheckpointWithMissingFiles({
      blocks: checkpointBlocks,
      missingFiles: missingFileAttachments,
      isFit: (candidateBlocks) => {
        const verdict = checkCheckpointSizeReduction({
          blocks: candidateBlocks,
          rawText: summarized.rawText,
          shadowedTokenCount,
          shadowedCanonicalBytes,
          estimateTokens: (b) => engine._estimateCheckpointTokens(b),
          localCheckpointBudgetTokens: localBudgetTokens,
        });
        return verdict.ok
          ? verdict
          : {
              ...verdict,
              error: Object.assign(new Error(verdict.message), {
                code: verdict.code,
                ...(verdict.localTargetExceeded ? { localTargetExceeded: true } : {}),
              }),
            };
      },
      rebuildTrimmed: () =>
        buildSpanCheckpoint(
          summarized.summary,
          summarized.rawText,
          summarized?.pinnedRulesBlock ?? '',
          { suppressTelemetry: true, skipReinject: true, skipDiskLiveness: true },
        ),
    });
    if (!fitRes.ok) {
      if (archivePath) {
        await cleanupUncommittedArchive(engine, session, compactionId);
      }
      throw fitRes.verdict?.error ?? Object.assign(new Error('Complete checkpoint exceeds source span after missing-file notice.'), {
        code: 'SUMMARY_NOT_SMALLER',
      });
    }
    checkpointBlocks = fitRes.blocks;
    lastReinjectMeasured = {
      ...(lastReinjectMeasured ?? {}),
      ...(fitRes.trimmed ? { reinjectFiles: 0, reinjectBytes: 0 } : {}),
      checkpointTokens: engine._estimateCheckpointTokens(checkpointBlocks),
    };
  }
  const reinjectMeasurement = missingFileAttachments.length > 0
    ? lastReinjectMeasured
    : (summarized?._validated?.reinjectInfo ?? lastReinjectMeasured);

  return {
    compactionId,
    shadowedSeqs,
    shadowedTokenCount,
    shadowedTokenPrecision: spec.shadowedTokenPrecision,
    summarized,
    preserved,
    checkpointBlocks,
    memorySelection,
    progressSelection,
    sourceMemory: spec.sourceMemory,
    archivePath,
    reinjectMeasurement,
    ...(missingFileAttachments.length > 0 ? { missingFileAttachments } : {}),
  };
}

const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));

async function planConcurrentChunkSlices(engine, { session, agent, signal, remaining, policy, budgetSpec = null, maxTokens, capacityContext, maxSlices, results, baseCompletedChunks, allowForeignFallback, focusInstruction, additionalContext }) {
  const effectiveBudgetSpec = engine._getBudgetSpec?.(session, budgetSpec) ?? budgetSpec;
  const targets = engine._resolveSummaryTargets(policy, agent);
  const capacity = capacityContext?.current ?? await resolveSummaryCapacity(
    engine.ctx,
    targets,
    { ...policy, maxTokens: maxTokens ?? policy.maxTokens },
    signal,
    { singleTarget: true },
  );
  if (capacityContext) capacityContext.current = capacity;

  const nodes = session.surface?.nodes ?? [];
  const balancedIndices = [];
  for (let i = 0; i < nodes.length; i += 1) {
    if (toolPairingBalancedAfter(session, nodes[i])) balancedIndices.push(i);
  }
  const sharedSelectMemory = createSessionMemorySelector(session, nodes);
  const sharedSelectProgress = createProgressSelector(session);
  const sharedSpanSupersededReads = deduplicateRepeatedFileReads(session, remaining);

  const planning = {
    policy,
    budgetSpec: effectiveBudgetSpec,
    language: policy.language,
    historyToolsAvailable: Boolean(engine.historyToolsAvailableFor?.(agent ?? session) ?? engine.historyToolsAvailable),
    pricedInput: (seqs) => engine._shadowedTokens(session, seqs),
    singleTarget: true,
    boundedWave: true,
    maxToolSourceRefs: DEFAULT_MAX_CHUNK_TOOL_SOURCE_REFS,
    maxChunkUserMessages: resolveWaveMaxChunkUserMessages(effectiveBudgetSpec),
    selectMemory: sharedSelectMemory,
    selectProgress: sharedSelectProgress,
    spanSupersededReads: sharedSpanSupersededReads,
    balancedNodesRef: nodes,
    balancedIndices,
    ...(allowForeignFallback === true ? { allowForeignFallback: true } : {}),
    ...(focusInstruction ? { focusInstruction } : {}),
    ...(additionalContext ? { additionalContext } : {}),
  };

  const slices = [];
  let cursor = [...remaining];
  const sliceLimit = Math.max(0, Math.min(maxSlices, engine.config.maxSummaryChunks));
  while (cursor.length > 0 && slices.length < sliceLimit) {
    if (slices.length > 0) {
      await yieldEventLoop();
      signal?.throwIfAborted?.();
    }
    let planned;
    try {
      planned = planSummaryRange(session, { start: cursor[0], end: cursor.at(-1) }, capacity, planning);
    } catch {
      break;
    }
    if ((slices.length >= 1 || results.length > 0 || baseCompletedChunks > 0) && !planned.limited) {
      const tailMeasure = measureSummaryRange(session, { start: planned.start, end: planned.end }, planning);
      if (tailMeasure.minimumCheckpointBytes >= tailMeasure.sourceBytes) break;
    }
    const sIdx = cursor.indexOf(planned.start);
    const eIdx = cursor.indexOf(planned.end);
    if (sIdx !== 0 || eIdx < 0) break;
    slices.push({ start: planned.start, end: planned.end, seqs: cursor.slice(0, eIdx + 1) });
    cursor = cursor.slice(eIdx + 1);
    if (!planned.limited) break;
  }
  return { targets, capacity, slices, planning };
}

export async function handleConcurrentSliceReady(
  engine,
  {
    prepared,
    spec,
    commitSignal,
    session,
    agent,
    manual,
    trigger,
    maxTokens,
    policy,
    budgetSpec,
    capacityContext,
    deferCapacityFailureRecord,
    deferBelowThresholdFailureRecord,
    allowForeignFallback,
    checkpointMeta,
    sourceCommandId,
    results,
    foldResults,
    sliceSpecsLength,
    chunkBase,
    totalChunks,
    primaryModelLabel,
    stopBelowTokens,
    earlyStopController,
    effectiveFoldThreshold,
    maxWaves,
    focusInstruction,
    additionalContext,
    softenCoverageForFocus,
    onAfterCommit,
    state,
  },
) {
  commitSignal?.throwIfAborted?.();
  let commitResult;
  state.commitStarted = true;
  try {
    commitResult = await engine._compactRegionCore(spec.start, spec.end, agent, commitSignal, {
      manual,
      trigger: trigger ?? (manual ? 'manual' : 'auto'),
      maxTokens,
      policy,
      budgetSpec: engine._getBudgetSpec(session, budgetSpec),
      capacityContext,
      skipPlan: true,
      precomputed: prepared,
      deferCapacityFailureRecord,
      deferBelowThresholdFailureRecord: Boolean(deferBelowThresholdFailureRecord),
      ...(allowForeignFallback ? { allowForeignFallback: true } : {}),
      ...(checkpointMeta ? { checkpointMeta } : {}),
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
    });
  } catch (commitError) {
    if (commitError && typeof commitError === 'object') commitError._fromOrderedCommit = true;
    throw commitError;
  }
  if (!commitResult) return;
  state.committedCount += 1;
  results.push(commitResult);
  if (typeof commitResult.replacementSeq === 'number') {
    state.currentBatchCps.push(commitResult.replacementSeq);
  }
  const liveAfter = new Set(session.surface.nodes);
  state.remaining = state.remaining.filter((seq) => liveAfter.has(seq));
  if (commitSignal?.aborted) return;
  onAfterCommit?.({ pending: state.remaining, waveCount: state.currentWaveCount, batchCheckpointSeqs: state.currentBatchCps });

  const nextRemainingSlices = Math.max(0, sliceSpecsLength - state.committedCount);
  const measuredAfter = await engine._measure(session);
  if (commitSignal?.aborted) return;
  if (measuredAfter) engine._lastTotal.set(session, measuredAfter.totalTokens);
  engine._trackUpdate(session, {
    phase: nextRemainingSlices > 0 ? 'summarizing' : 'committing',
    summaryModel: primaryModelLabel,
    chunkIndex: Math.min(totalChunks, chunkBase + results.length + (nextRemainingSlices > 0 ? 1 : 0)),
    chunkTotal: totalChunks,
    retryReasonCode: null,
    ...(measuredAfter ? { currentTokens: measuredAfter.totalTokens } : {}),
    stream: null,
    ...engine._computeCompressionProgress(session, [], 0, { committing: nextRemainingSlices === 0 }),
  });

  const stopIfBelowTarget = (measurement) => {
    if (stopBelowTokens === null || !measurement || !(measurement.totalTokens < stopBelowTokens)) return false;
    state.stoppedEarly = true;
    earlyStopController.abort(new Error('STOP_BELOW_TOKENS'));
    return true;
  };
  if (stopIfBelowTarget(measuredAfter)) return;

  if (state.currentBatchCps.length >= effectiveFoldThreshold && state.remaining.length > 0 && state.currentWaveCount < maxWaves) {
    commitSignal?.throwIfAborted?.();
    state.currentWaveCount += 1;
    const folded = await engine._tryHierarchicalFold({
      session,
      agent,
      signal: commitSignal,
      batchCheckpointSeqs: state.currentBatchCps,
      policy,
      budgetSpec: engine._getBudgetSpec(session, budgetSpec),
      manual,
      maxTokens,
      capacityContext,
      sourceCommandId,
      waveIndex: state.currentWaveCount,
      allowForeignFallback,
      checkpointMeta,
      focusInstruction,
      additionalContext,
      softenCoverageForFocus,
    });
    let afterFoldMeasure = null;
    if (folded) {
      foldResults.push(folded);
      state.currentBatchCps = typeof folded.replacementSeq === 'number' ? [folded.replacementSeq] : [];
      if (commitSignal?.aborted) return;
      onAfterCommit?.({ pending: state.remaining, waveCount: state.currentWaveCount, batchCheckpointSeqs: state.currentBatchCps });
      afterFoldMeasure = await engine._measure(session);
      if (commitSignal?.aborted) return;
      if (afterFoldMeasure) engine._lastTotal.set(session, afterFoldMeasure.totalTokens);
      if (stopIfBelowTarget(afterFoldMeasure)) return;
    } else {
      if (commitSignal?.aborted) return;
      state.currentBatchCps = [];
    }
    if (nextRemainingSlices > 0) {
      engine._trackUpdate(session, {
        phase: 'summarizing',
        summaryModel: primaryModelLabel,
        chunkIndex: Math.min(totalChunks, chunkBase + results.length + 1),
        chunkTotal: totalChunks,
        retryReasonCode: null,
        ...(afterFoldMeasure ? { currentTokens: afterFoldMeasure.totalTokens } : {}),
        stream: null,
        ...engine._computeCompressionProgress(session, [], 0),
      });
    }
  }
}

function runConcurrentChunkPool(
  engine,
  {
    sliceSpecs,
    requestedConcurrency,
    poolSignals,
    rateLimitCooldownMs,
    session,
    agent,
    policy,
    budgetSpec,
    targets,
    capacity,
    maxTokens,
    referenceMessages,
    allowForeignFallback,
    trigger,
    manual,
    chunkTargetChars,
    focusInstruction,
    additionalContext,
    softenCoverageForFocus,
    currentChunkIndex,
    totalChunks,
    maxRetryAttempts,
    signal,
    capacityContext,
    deferCapacityFailureRecord,
    deferBelowThresholdFailureRecord,
    checkpointMeta,
    sourceCommandId,
    results,
    foldResults,
    chunkBase,
    primaryModelLabel,
    stopBelowTokens,
    earlyStopController,
    effectiveFoldThreshold,
    maxWaves,
    onAfterCommit,
    state,
  },
) {
  return runConcurrentPool(sliceSpecs, {
    onDiscard: prepared => prepared?.compactionId
      ? cleanupUncommittedArchive(engine, session, prepared.compactionId) : undefined,
    concurrency: requestedConcurrency,
    signal: poolSignals.signal,
    rateLimitCooldownMs,
    maxRateLimitRetries: policy.summaryRetryCount === 0 ? 1 : 0,
    onStateChange: (st) => {
      engine._trackUpdate(session, {
        concurrency: st.effectiveConcurrency,
        activeWorkers: st.activeWorkers,
        rateLimited: st.rateLimited,
      });
    },
    worker: async (spec, _idx, workerSignal, poolControl) => {
      let prepared;
      try {
        prepared = await engine._generateValidatedPrecomputedSpan({
          session,
          agent,
          policy,
          budgetSpec: engine._getBudgetSpec(session, budgetSpec),
          targets,
          capacity,
          maxTokens,
          signal: workerSignal,
          spec,
          referenceMessages: spec?.referenceMessages ?? referenceMessages,
          allowForeignFallback,
          progressPhase: 'summarizing',
          trigger: trigger ?? (manual ? 'manual' : 'auto'),
          targetChars: chunkTargetChars,
          focusInstruction,
          additionalContext,
          softenCoverageForFocus,
          onAttemptError: (attemptErr) => {
            if (isRateLimitError(attemptErr)) poolControl.noteRateLimit();
          },
          onProgress: (telemetry) => {
            if (workerSignal.aborted) return;
            const subFraction = Math.min(
              0.85,
              0.05 + 0.80 * Math.min(1, ((telemetry.textChars ?? 0) + (telemetry.reasoningChars ?? 0) * 0.25) / 3000),
            );
            engine._trackUpdate(session, {
              phase: 'summarizing',
              ...(telemetry.model ? { summaryModel: telemetry.model } : {}),
              attempt: telemetry.attempt,
              maxAttempts: telemetry.maxAttempts ?? maxRetryAttempts,
              chunkIndex: currentChunkIndex(),
              chunkTotal: totalChunks,
              concurrency: poolControl.effectiveConcurrency,
              activeWorkers: poolControl.activeWorkers,
              rateLimited: poolControl.rateLimited,
              ...engine._computeCompressionProgress(session, spec.shadowedSeqs, subFraction),
            });
            engine._trackStream(session, {
              chunks: telemetry.chunks,
              textChars: telemetry.textChars,
              reasoningChars: telemetry.reasoningChars,
              firstChunkMs: telemetry.firstChunkMs,
              idleMs: telemetry.idleMs,
            });
          },
        });
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          isLargeTransportSpan(spec.shadowedCanonicalBytes, spec.shadowedTokenCount) &&
          isTransportOrStreamFailure(err)
        ) {
          err._largeTransportSliceFailure = true;
        }
        throw err;
      }
      if (Number.isSafeInteger(prepared?.summarized?.dispatches)) {
        state.totalDispatches += prepared.summarized.dispatches;
      }
      if (prepared?.archivePath && prepared?.compactionId) {
        if (workerSignal.aborted) {
          await cleanupUncommittedArchive(engine, session, prepared.compactionId);
          workerSignal.throwIfAborted();
        }
        state.preparedArchiveIds?.add(prepared.compactionId);
      }
      return prepared;
    },
    onItemReadyInOrder: async (prepared, spec, _idx, poolControl) =>
      handleConcurrentSliceReady(engine, {
        prepared,
        spec,
        commitSignal: poolControl?.signal ?? signal,
        session,
        agent,
        manual,
        trigger,
        maxTokens,
        policy,
        budgetSpec,
        capacityContext,
        deferCapacityFailureRecord,
        deferBelowThresholdFailureRecord,
        allowForeignFallback,
        checkpointMeta,
        sourceCommandId,
        results,
        foldResults,
        sliceSpecsLength: sliceSpecs.length,
        chunkBase,
        totalChunks,
        primaryModelLabel,
        stopBelowTokens,
        earlyStopController,
        effectiveFoldThreshold,
        maxWaves,
        focusInstruction,
        additionalContext,
        softenCoverageForFocus,
        onAfterCommit,
        state,
      }),
  });
}

/**
 * Generate summaries and archives for disjoint contiguous chunks concurrently,
 * committing strictly in ascending order via `_compactRegionCore`.
 * @param {object} engine
 * @param {object} opts
 */
export async function compactChunksConcurrent(
  engine,
  {
    session,
    agent,
    signal,
    pending,
    policy,
    budgetSpec = null,
    manual,
    maxTokens,
    capacityContext,
    maxSlices,
    baseCompletedChunks = 0,
    results,
    foldResults,
    batchCheckpointSeqs,
    waveCount,
    maxWaves,
    foldThreshold,
    stopBelowTokens = null,
    allowForeignFallback = false,
    checkpointMeta = null,
    sourceCommandId = undefined,
    trigger = null,
    focusInstruction = '',
    additionalContext = '',
    softenCoverageForFocus = false,
    deferCapacityFailureRecord = false,
    deferBelowThresholdFailureRecord = false,
    onAfterCommit = null,
  },
) {
  return withReferencePolicy(policy ?? engine.config, async () => {
    const requestedConcurrency = Number.isInteger(policy.summaryConcurrency)
      ? Math.max(1, Math.min(6, policy.summaryConcurrency))
      : 1;
    const state = {
      currentBatchCps: Array.isArray(batchCheckpointSeqs) ? batchCheckpointSeqs : [],
      currentWaveCount: waveCount ?? 0,
      remaining: [],
      stoppedEarly: false,
      committedCount: 0,
      commitStarted: false,
      preparedArchiveIds: new Set(),
      totalDispatches: 0,
    };
    if (requestedConcurrency <= 1 || !Array.isArray(pending) || pending.length < 2 || maxSlices < 2) {
      return { used: false, pending, waveCount: state.currentWaveCount, batchCheckpointSeqs: state.currentBatchCps, committedCount: 0 };
    }

    const liveNodes = session.surface?.nodes ?? [];
    const liveSet = new Set(liveNodes);
    state.remaining = pending.filter((seq) => liveSet.has(seq));
    if (state.remaining.length < 2) {
      return { used: false, pending: state.remaining, waveCount: state.currentWaveCount, batchCheckpointSeqs: state.currentBatchCps, committedCount: 0 };
    }

    const { targets, capacity, slices, planning } = await planConcurrentChunkSlices(engine, {
      session,
      agent,
      signal,
      remaining: state.remaining,
      policy,
      budgetSpec,
      maxTokens,
      capacityContext,
      maxSlices,
      results,
      baseCompletedChunks,
      allowForeignFallback,
      focusInstruction,
      additionalContext,
    });
    if (slices.length < 2) {
      return { used: false, pending: state.remaining, waveCount: state.currentWaveCount, batchCheckpointSeqs: state.currentBatchCps, committedCount: 0 };
    }

    const snapshotPrecision = engine._lastPrecision?.get(session) ?? 'unknown';
    const primaryTarget = targets?.targets?.[0];
    const durable = latestDurableTarget(agent);
    const firstSliceSeqs = slices[0]?.seqs ?? [];
    const firstSliceDecision = resolveCompactionPlanDecision({
      session,
      seqs: firstSliceSeqs,
      policy,
      targets,
      durable,
      cacheHealth: engine.cacheHealth,
      verbatimFits: () =>
        fitsCapacity(
          measureSummaryRange(session, slices[0], { ...planning, preservePrefixCache: true }),
          capacity,
          { singleTarget: true },
        ),
    });
    traceStagePoint('compactionPlanDecision', {
      workloadProfile: firstSliceDecision.workloadProfile,
      summaryInputMode: firstSliceDecision.summaryInputMode,
      cacheHealthReason: firstSliceDecision.cacheHealthReason,
      verbatim: firstSliceDecision.preservePrefixCache,
      ...(firstSliceDecision.earliestMutatedSeq !== null ? { earliestMutatedSeq: firstSliceDecision.earliestMutatedSeq } : {}),
      preservedPrefixTokens: firstSliceDecision.preservedPrefixTokens,
    });
    const { preservePrefixCache } = firstSliceDecision;
    const sliceSpecs = [];
    for (let sliceIdx = 0; sliceIdx < slices.length; sliceIdx += 1) {
      if (sliceIdx > 0) {
        await yieldEventLoop();
        signal?.throwIfAborted?.();
      }
      const slice = slices[sliceIdx];
      const spec = engine._buildPrecomputedSliceSpec(session, slice.seqs, policy, {
        allowForeignFallback,
        snapshotPrecision,
        preservePrefixCache: sliceIdx === 0 && preservePrefixCache,
        stripUnsignedReasoning: sliceIdx === 0 ? firstSliceDecision.stripUnsignedReasoning : true,
        selectMemory: planning.selectMemory,
        selectProgress: planning.selectProgress,
      });
      let cachedSliceRefs;
      const refCandidateSeqs =
        Array.isArray(spec.input?.verbatimSeqs) && spec.input.verbatimSeqs.length > 0
          ? spec.input.verbatimSeqs
          : spec.shadowedSeqs;
      spec.referenceMessages = () => (cachedSliceRefs ??= collectReferenceMessages(session, refCandidateSeqs));
      sliceSpecs.push(spec);
    }
    const referenceMessages = null;

    const primaryModelLabel = primaryTarget?.provider && primaryTarget?.model
      ? `${primaryTarget.provider}/${primaryTarget.model}`
      : null;
    const maxRetryAttempts = (Number.isSafeInteger(policy.summaryRetryCount) && policy.summaryRetryCount >= 0 ? policy.summaryRetryCount : 0) + 1;
    const rateLimitCooldownMs = Math.min(5000, Math.max(0, Number.isFinite(policy.summaryRetryDelayMs) ? policy.summaryRetryDelayMs : 1500));

    const earlyStopController = new AbortController();
    const poolSignals = combineSignals([signal, earlyStopController.signal]);
    const chunkBase = Number.isSafeInteger(baseCompletedChunks) && baseCompletedChunks > 0 ? baseCompletedChunks : 0;
    const totalChunks = chunkBase + results.length + sliceSpecs.length;
    const currentChunkIndex = () => Math.min(totalChunks, chunkBase + results.length + 1);
    const effectiveFoldThreshold = Math.max(foldThreshold, resolveBulkFoldThreshold(policy, totalChunks));
    const chunkTargetChars = totalChunks >= 4 ? INTERMEDIATE_SUMMARY_TARGET_CHARS : SUMMARY_TARGET_CHARS;

    engine._trackUpdate(session, {
      phase: 'summarizing',
      summaryModel: primaryModelLabel,
      chunkIndex: currentChunkIndex(),
      chunkTotal: totalChunks,
      retryReasonCode: null,
      concurrency: requestedConcurrency,
      activeWorkers: 0,
      rateLimited: false,
      ...engine._computeCompressionProgress(session, [], 0),
    });

    const resultsBeforePool = results.length;
    try {
      await runConcurrentChunkPool(engine, {
        sliceSpecs,
        requestedConcurrency,
        poolSignals,
        rateLimitCooldownMs,
        session,
        agent,
        policy,
        budgetSpec,
        targets,
        capacity,
        maxTokens,
        referenceMessages,
        allowForeignFallback,
        trigger,
        manual,
        chunkTargetChars,
        focusInstruction,
        additionalContext,
        softenCoverageForFocus,
        currentChunkIndex,
        totalChunks,
        maxRetryAttempts,
        signal,
        capacityContext,
        deferCapacityFailureRecord,
        deferBelowThresholdFailureRecord,
        checkpointMeta,
        sourceCommandId,
        results,
        foldResults,
        chunkBase,
        primaryModelLabel,
        stopBelowTokens,
        earlyStopController,
        effectiveFoldThreshold,
        maxWaves,
        onAfterCommit,
        state,
      });
    } catch (poolError) {
      if (state.stoppedEarly && !signal?.aborted) {
        return { used: true, pending: state.remaining, waveCount: state.currentWaveCount, batchCheckpointSeqs: state.currentBatchCps, committedCount: state.committedCount };
      }
      const isCapacityFailure = (error, depth = 0) => {
        if (!error || depth >= 8) return false;
        if (error.code === 'CONTEXT_WINDOW_EXCEEDED' || error.code === 'MAX_TOKENS' || isOutputTokenTruncationError(error)) return true;
        return error.code === 'SUMMARY_ALL_FAILED' && Array.isArray(error.failures) && error.failures.length > 0 &&
          error.failures.every((failure) => isCapacityFailure(failure, depth + 1));
      };
      const isLargeTransportFallback = Boolean(poolError?._largeTransportSliceFailure);
      if (
        !poolError?._fromOrderedCommit && !signal?.aborted && !isAbortError(poolError, signal) &&
        ((!state.commitStarted && results.length === resultsBeforePool && isCapacityFailure(poolError)) ||
          isLargeTransportFallback)
      ) {
        // The pool has drained without committing the failing slice. Let the caller
        // use serial span shrinking with the shared capacity observations from this wave.
        engine._trackUpdate(session, { concurrency: 1, activeWorkers: 0, rateLimited: false });
        return { used: false, pending: state.remaining, waveCount: state.currentWaveCount, batchCheckpointSeqs: state.currentBatchCps, committedCount: state.committedCount };
      }
      if (!poolError?._fromOrderedCommit && !isAbortError(poolError, signal)) {
        if (
          (deferCapacityFailureRecord && continuationEligible(poolError)) ||
          (deferBelowThresholdFailureRecord && canDeferBelowThresholdRound2Failure(poolError, signal))
        ) {
          if (poolError && typeof poolError === 'object') poolError._deferredFailureRecord = true;
        } else {
          engine._recordFailure(agent, session, poolError);
        }
      }
      if (state.committedCount > 0) {
        try {
          onAfterCommit?.({
            pending: state.remaining,
            waveCount: state.currentWaveCount,
            batchCheckpointSeqs: state.currentBatchCps,
          });
        } catch {}
      }
      throw poolError;
    } finally {
      poolSignals.dispose();
      engine._trackUpdate(session, { activeWorkers: 0 });
      traceStagePoint('compactChunksConcurrent', {
        dispatches: state.totalDispatches,
        chunks: sliceSpecs.length,
        count: state.committedCount,
      });
      if (state.preparedArchiveIds.size > 0) {
        await Promise.all(
          Array.from(state.preparedArchiveIds, (cid) => cleanupUncommittedArchive(engine, session, cid)),
        );
      }
    }

    return { used: true, pending: state.remaining, waveCount: state.currentWaveCount, batchCheckpointSeqs: state.currentBatchCps, committedCount: state.committedCount };
  });
}

/**
 * Execute sequential bounded continuation waves until threshold or non-shrinkable boundary.
 * @param {object} engine
 * @param {object} opts
 */
export async function runContinuationWaves(
  engine,
  {
    session,
    agent,
    policy,
    maxTokens,
    signal,
    capacityContext,
    manual,
    sourceCommandId,
    idle = false,
    allowForeignFallback = false,
    checkpointMeta = null,
    allowPolicyRestart = false,
    manualRetry = false,
    maxWaves = 12,
    stopBelowTokens = null,
    continuationBudgetFor = null,
    recordSelectionFailure = false,
    collector = null,
    focusInstruction = '',
    additionalContext = '',
    softenCoverageForFocus = false,
    trigger = null,
    endSeq = null,
    originalSeqs = null,
    onWaveCommitted = null,
    suppressNotSmallerFailureRecord = false,
    deferWidenableSizeFailureRecord = false,
    deferBelowThresholdFailureRecord = false,
  },
) {
  const waveResults = Array.isArray(collector) ? collector : [];
  let entered = false;
  let lastReplacementSeq = null;
  let prevRangeKey = null;
  const parallelContinuation = resolveParallelContinuation(policy);
  const hasBoundedEndSeq = Number.isSafeInteger(endSeq);

  // A capacity or provenance rejection cannot be repaired by widening the wave.
  function throwIfSelectionBlocked(error) {
    if (isAbortError(error, signal)) throw error;
    if (!isContinuationSelectionBlocked(error, signal)) return;
    if (recordSelectionFailure) engine._recordFailure(agent, session, error);
    if (entered) error._enteredContinuation = true;
    throw error;
  }

  // Replacements have newer sequence numbers than the untouched suffix.
  const initial = session.surface?.nodes ?? [];
  const first = initial.length && systemHead(session, initial[0]) ? 1 : 0;
  const endExclusive = hasBoundedEndSeq ? initial.indexOf(endSeq) + 1 : initial.length;
  const requestedOriginalSeqs = originalSeqs?.length ? [...originalSeqs] : initial.slice(first, endExclusive);
  const buildRetainedOriginals = () => {
    if (waveResults.length === 0 || !Array.isArray(requestedOriginalSeqs) || requestedOriginalSeqs.length === 0) {
      return null;
    }
    const liveAtEnd = new Set(session.surface?.nodes ?? []);
    const retained = requestedOriginalSeqs.filter((seq) => liveAtEnd.has(seq));
    return retained.length > 0 ? retained : null;
  };

  for (let waveIndex = 1; waveIndex <= maxWaves; waveIndex += 1) {
    signal?.throwIfAborted?.();
    if (hasBoundedEndSeq && !(session.surface?.nodes ?? []).includes(endSeq)) {
      break;
    }
    const rawFresh = await engine._measure(session);
    let wave = null;
    try {
      wave = await engine._selectContinuationWaveForSession(
        session,
        agent,
        policy,
        maxTokens,
        signal,
        capacityContext,
        {
          allowForeignFallback,
          focusInstruction,
          additionalContext,
          ...(hasBoundedEndSeq ? { endSeq } : {}),
        },
      );
    } catch (waveErr) {
      throwIfSelectionBlocked(waveErr);
      wave = selectContinuationRange(session, hasBoundedEndSeq ? { endSeq } : undefined);
    }
    if (!wave) break;
    if (waveResults.length > 0) {
      if (Array.isArray(wave.seqs) && wave.seqs.length <= 1) break;
      if (lastReplacementSeq !== null && wave.start === lastReplacementSeq && wave.end === lastReplacementSeq) break;
      const rangeKey = `${wave.start}:${wave.end}`;
      if (rangeKey === prevRangeKey) break;
      prevRangeKey = rangeKey;
    } else {
      prevRangeKey = `${wave.start}:${wave.end}`;
    }
    if (idle && !engine._idleContinuationCanShrink(session, wave, policy)) {
      const retainedAtIdleSkip = buildRetainedOriginals();
      return {
        entered,
        results: waveResults,
        idleSkipped: true,
        ...(retainedAtIdleSkip ? { retainedOriginalSeqs: retainedAtIdleSkip } : {}),
      };
    }

    let fullRange = null;
    if (typeof continuationBudgetFor === 'function') {
      try {
        fullRange = selectContinuationRange(session, hasBoundedEndSeq ? { endSeq } : undefined);
      } catch (rangeErr) {
        throwIfSelectionBlocked(rangeErr);
        throw rangeErr;
      }
    }
    const isPartialWave = wave.limited === true || (Boolean(fullRange) && wave.end !== fullRange.end);

    entered = true;
    engine._trackUpdate(session, {
      phase: 'continuing',
      waveIndex,
      waveTotal: null,
      pageIndex: null,
      pageTotal: wave.pages ?? null,
      retryReasonCode: null,
      ...engine._computeCompressionProgress(session, wave.seqs ?? [], 0),
    });

    let continuationBudgetTokens;
    if (typeof continuationBudgetFor === 'function') {
      if (isPartialWave && fullRange) {
        const fullAvailable = await continuationBudgetFor(fullRange);
        const { tokens: waveTokens } = measureEffectiveRangeTokens(engine, session, rawFresh, agent, wave);
        continuationBudgetTokens = Math.min(fullAvailable, Math.max(1, waveTokens));
      } else {
        continuationBudgetTokens = await continuationBudgetFor(wave);
      }
    }
    let contResult;
    try {
      contResult = await engine._compactRegionCore(wave.start, wave.end, agent, signal, {
        manual,
        trigger: trigger ?? (idle ? 'idle' : manual ? 'manual' : 'auto'),
        ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
        policy,
        continuation: true,
        ...(continuationBudgetTokens === undefined ? {} : { continuationBudgetTokens }),
        capacityContext,
        waveIndex,
        parallelContinuation,
        allowPolicyRestart,
        manualRetry: manualRetry || manual,
        suppressNotSmallerFailureRecord: Boolean(suppressNotSmallerFailureRecord || waveResults.length > 0),
        deferWidenableSizeFailureRecord: deferWidenableSizeFailureRecord && hasBoundedEndSeq && waveResults.length === 0,
        deferBelowThresholdFailureRecord: Boolean(deferBelowThresholdFailureRecord),
        ...(focusInstruction ? { focusInstruction } : {}),
        ...(additionalContext ? { additionalContext } : {}),
        ...(softenCoverageForFocus ? { softenCoverageForFocus: true } : {}),
        ...(allowForeignFallback ? { allowForeignFallback: true } : {}),
        ...(checkpointMeta ? { checkpointMeta } : {}),
      });
    } catch (contErr) {
      if (contErr?.code === 'CONTINUATION_NOT_SMALLER' && waveResults.length > 0 && !hasNonDeferrableAutoError(contErr, signal)) {
        engine.log('info', `continuation wave ${waveIndex} did not shrink further; keeping ${waveResults.length} committed wave(s)`);
        try { clearUncommittedTailPendingContinuation(engine.sessionState, session, wave?.seqs); } catch {}
        break;
      }
      if (contErr && typeof contErr === 'object') contErr._enteredContinuation = true;
      throw contErr;
    }

    waveResults.push(contResult);
    if (typeof contResult?.replacementSeq === 'number') {
      lastReplacementSeq = contResult.replacementSeq;
    }
    onWaveCommitted?.(contResult);
    const afterWave = await engine._measure(session);
    if (afterWave) {
      engine._lastTotal.set(session, afterWave.totalTokens);
      engine._trackUpdate(session, {
        currentTokens: afterWave.totalTokens,
        stream: null,
        retryReasonCode: null,
        ...engine._computeCompressionProgress(session, [], 0),
      });
      if (stopBelowTokens !== null && afterWave.totalTokens < stopBelowTokens) {
        break;
      }
    } else {
      engine._trackUpdate(session, { stream: null, retryReasonCode: null });
    }
    if (wave.limited !== true) break;
    await new Promise((resolve) => setImmediate(resolve));
  }

  const finalRetainedOriginals = buildRetainedOriginals();
  return {
    entered,
    results: waveResults,
    idleSkipped: false,
    ...(finalRetainedOriginals ? { retainedOriginalSeqs: finalRetainedOriginals } : {}),
  };
}

/**
 * Select the next bounded continuation wave using target capacity.
 * @param {object} engine
 * @param {object} session
 * @param {object} agent
 * @param {object} policy
 * @param {number|undefined} maxTokens
 * @param {AbortSignal|undefined} signal
 * @param {object} capacityContext
 * @param {object} [opts]
 */
export async function selectContinuationWaveForSession(
  engine,
  session,
  agent,
  policy,
  maxTokens,
  signal,
  capacityContext,
  { allowForeignFallback = false, focusInstruction = '', additionalContext = '', endSeq = null } = {},
) {
  const targets = engine._resolveSummaryTargets(policy, agent);
  const capacity = capacityContext?.current ?? await resolveSummaryCapacity(
    engine.ctx,
    targets,
    { ...policy, maxTokens: maxTokens ?? policy.maxTokens },
    signal,
    { singleTarget: true },
  ).catch(() => undefined);
  if (capacityContext && capacity) capacityContext.current = capacity;
  return selectContinuationWave(session, {
    policy,
    budgetSpec: engine._getBudgetSpec(session),
    capacity,
    maxPages: policy.maxSummaryChunks,
    maxToolSourceRefs: DEFAULT_CONTINUATION_WAVE_TOOL_SOURCE_REFS,
    allowForeignFallback,
    ...(focusInstruction ? { focusInstruction } : {}),
    ...(additionalContext ? { additionalContext } : {}),
    ...(Number.isSafeInteger(endSeq) ? { endSeq } : {}),
  });
}

async function prepareHierarchicalFoldSpec(
  engine,
  { session, agent, signal, batchCheckpointSeqs, policy, budgetSpec = null, maxTokens, capacityContext, allowForeignFallback, focusInstruction, additionalContext },
) {
  const liveNodes = session.surface?.nodes ?? [];
  if (batchCheckpointSeqs.length < 2) return null;
  const firstIdx = liveNodes.indexOf(batchCheckpointSeqs[0]);
  const lastIdx = liveNodes.indexOf(batchCheckpointSeqs.at(-1));
  if (firstIdx < 0 || lastIdx <= firstIdx) return null;
  const slice = liveNodes.slice(firstIdx, lastIdx + 1);
  if (slice.length !== batchCheckpointSeqs.length || slice.some((seq, i) => seq !== batchCheckpointSeqs[i])) {
    return null;
  }

  const targets = engine._resolveSummaryTargets(policy, agent);
  if (!Array.isArray(targets?.targets) || targets.targets.length === 0) return null;
  const effectiveBudgetSpec = engine._getBudgetSpec(session, budgetSpec);
  const planning = {
    policy,
    ...(effectiveBudgetSpec ? { budgetSpec: effectiveBudgetSpec } : {}),
    language: policy.language,
    historyToolsAvailable: Boolean(engine.historyToolsAvailableFor?.(agent ?? session) ?? engine.historyToolsAvailable),
    pricedInput: (seqs) => engine._shadowedTokens(session, seqs),
    singleTarget: true,
    boundedWave: true,
    maxToolSourceRefs: DEFAULT_MAX_CHUNK_TOOL_SOURCE_REFS,
    ...(allowForeignFallback === true ? { allowForeignFallback: true } : {}),
    ...(focusInstruction ? { focusInstruction } : {}),
    ...(additionalContext ? { additionalContext } : {}),
  };

  let capacity;
  let foldSeqs;
  try {
    capacity = capacityContext?.current ?? await resolveSummaryCapacity(
      engine.ctx,
      targets,
      { ...policy, maxTokens: maxTokens ?? policy.maxTokens },
      signal,
      { singleTarget: true },
    );
    if (capacityContext && capacity) capacityContext.current = capacity;
    const planned = planSummaryRange(session, { start: slice[0], end: slice.at(-1) }, capacity, planning);
    if (!planned || planned.start === planned.end) return null;
    const pStartIdx = liveNodes.indexOf(planned.start);
    const pEndIdx = liveNodes.indexOf(planned.end);
    if (pStartIdx < 0 || pEndIdx <= pStartIdx) return null;
    foldSeqs = liveNodes.slice(pStartIdx, pEndIdx + 1);
    if (foldSeqs.length < 2) return null;
    const foldMeasure =
      typeof planned.sourceBytes === 'number' && typeof planned.minimumCheckpointBytes === 'number'
        ? planned
        : measureSummaryRange(session, { start: foldSeqs[0], end: foldSeqs.at(-1) }, planning);
    if (!(foldMeasure.sourceBytes > foldMeasure.minimumCheckpointBytes)) {
      engine.log('info', `rolling-wave fold skipped (${foldSeqs.length} checkpoints did not shrink further); continuing remaining chunks`);
      return null;
    }
  } catch (planError) {
    if (isAbortError(planError, signal)) throw planError;
    engine.log('info', `rolling-wave fold skipped (${planError?.code ?? 'error'}: ${planError?.message ?? planError}); continuing remaining chunks`);
    return null;
  }

  const durable = latestDurableTarget(agent);
  const foldDecision = resolveCompactionPlanDecision({
    session,
    seqs: foldSeqs,
    policy,
    targets,
    durable,
    cacheHealth: engine.cacheHealth,
    verbatimFits: () => {
      const verbatim = measureSummaryRange(
        session,
        { start: foldSeqs[0], end: foldSeqs.at(-1) },
        { ...planning, preservePrefixCache: true },
      );
      return fitsCapacity(verbatim, capacity, { singleTarget: true });
    },
  });
  traceStagePoint('compactionPlanDecision', {
    workloadProfile: foldDecision.workloadProfile,
    summaryInputMode: foldDecision.summaryInputMode,
    cacheHealthReason: foldDecision.cacheHealthReason,
    verbatim: foldDecision.preservePrefixCache,
    ...(foldDecision.earliestMutatedSeq !== null ? { earliestMutatedSeq: foldDecision.earliestMutatedSeq } : {}),
    preservedPrefixTokens: foldDecision.preservedPrefixTokens,
  });

  const foldSpec = engine._buildPrecomputedSliceSpec(session, foldSeqs, policy, {
    ...(effectiveBudgetSpec ? { budgetSpec: effectiveBudgetSpec } : {}),
    allowForeignFallback,
    preservePrefixCache: foldDecision.preservePrefixCache,
    stripUnsignedReasoning: foldDecision.stripUnsignedReasoning,
  });
  if (!policy.archiveEnabled && foldSpec.memorySelection.decisions.some((d) => d.reason === 'oldest-quote-evicted')) {
    engine.log('info', 'rolling-wave fold skipped (archive disabled while oldest quote would be evicted); continuing remaining chunks');
    return null;
  }
  let cachedFoldRefs;
  const foldRefSeqs =
    Array.isArray(foldSpec.input?.verbatimSeqs) && foldSpec.input.verbatimSeqs.length > 0
      ? foldSpec.input.verbatimSeqs
      : foldSeqs;
  return {
    targets,
    capacity,
    foldSeqs,
    foldSpec,
    referenceMessages: () => (cachedFoldRefs ??= collectReferenceMessages(session, foldRefSeqs)),
  };
}

/**
 * Attempt an optional rolling-wave hierarchical fold over consecutive checkpoint seqs.
 * @param {object} engine
 * @param {object} opts
 */
export async function tryHierarchicalFold(
  engine,
  {
    session,
    agent,
    signal,
    batchCheckpointSeqs,
    policy,
    budgetSpec = null,
    manual,
    maxTokens,
    capacityContext,
    sourceCommandId,
    waveIndex,
    allowForeignFallback = false,
    checkpointMeta = null,
    focusInstruction = '',
    additionalContext = '',
    softenCoverageForFocus = false,
    trigger = 'fold',
  },
) {
  if (batchCheckpointSeqs.length < 2) return null;
  try {
    signal?.throwIfAborted?.();
    const liveNodes = session.surface?.nodes ?? [];
    const firstIdx = liveNodes.indexOf(batchCheckpointSeqs[0]);
    const lastIdx = liveNodes.indexOf(batchCheckpointSeqs.at(-1));
    if (firstIdx < 0 || lastIdx <= firstIdx) return null;
    const slice = liveNodes.slice(firstIdx, lastIdx + 1);
    validateSurfaceRegion(session, slice[0], slice.at(-1));
    const entryState = inspectCompactionEntryState(session);
    assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, 'folding');
    if ((manual && entryState.openTurn !== null) || (!manual && entryState.openTurn === null)) return null;
    if (readPendingContinuation(engine.sessionState, session)) return null;
  } catch (preError) {
    if (isAbortError(preError, signal)) throw preError;
    engine.log('warn', `rolling-wave fold pre-check skipped (${preError?.code ?? 'error'}: ${preError?.message ?? preError}); continuing remaining chunks`);
    return null;
  }

  const resolvedBudgetSpec = engine._getBudgetSpec(session, budgetSpec);
  const preparedPlan = await prepareHierarchicalFoldSpec(engine, {
    session,
    agent,
    signal,
    batchCheckpointSeqs,
    policy,
    budgetSpec: resolvedBudgetSpec,
    maxTokens,
    capacityContext,
    allowForeignFallback,
    focusInstruction,
    additionalContext,
  });
  if (!preparedPlan) return null;

  const { targets, capacity, foldSeqs, foldSpec, referenceMessages } = preparedPlan;
  const primaryTarget = targets?.targets?.[0];
  const primaryModelLabel = primaryTarget?.provider && primaryTarget?.model ? `${primaryTarget.provider}/${primaryTarget.model}` : null;
  const maxRetryAttempts = (Number.isSafeInteger(policy.summaryRetryCount) && policy.summaryRetryCount >= 0 ? policy.summaryRetryCount : 0) + 1;

  engine._trackUpdate(session, {
    phase: 'folding',
    waveIndex,
    waveTotal: null,
    chunkIndex: null,
    chunkTotal: null,
    summaryModel: primaryModelLabel,
    attempt: 1,
    maxAttempts: maxRetryAttempts,
    retryReasonCode: null,
    stream: { chunks: 0, textChars: 0, reasoningChars: 0, firstChunkMs: null, idleMs: 0 },
    ...engine._computeCompressionProgress(session, foldSeqs, 0.05),
  });

  try {
    const precomputed = await engine._generateValidatedPrecomputedSpan({
      session,
      agent,
      policy,
      budgetSpec: resolvedBudgetSpec,
      targets,
      capacity,
      maxTokens,
      signal,
      spec: foldSpec,
      referenceMessages,
      allowForeignFallback,
      progressPhase: 'folding',
      trigger,
      targetChars: SUMMARY_TARGET_CHARS,
      focusInstruction,
      additionalContext,
      softenCoverageForFocus,
      onProgress: (telemetry) => {
        const subFraction = Math.min(
          0.85,
          0.05 + 0.80 * Math.min(1, ((telemetry.textChars ?? 0) + (telemetry.reasoningChars ?? 0) * 0.25) / 3000),
        );
        engine._trackUpdate(session, {
          phase: 'folding',
          waveIndex,
          waveTotal: null,
          chunkIndex: null,
          chunkTotal: null,
          ...(telemetry.model ? { summaryModel: telemetry.model } : {}),
          attempt: telemetry.attempt,
          maxAttempts: telemetry.maxAttempts ?? maxRetryAttempts,
          ...engine._computeCompressionProgress(session, foldSeqs, subFraction),
        });
        engine._trackStream(session, {
          chunks: telemetry.chunks,
          textChars: telemetry.textChars,
          reasoningChars: telemetry.reasoningChars,
          firstChunkMs: telemetry.firstChunkMs,
          idleMs: telemetry.idleMs,
        });
      },
    });
    traceStagePoint('hierarchicalFold', {
      dispatches: Number.isSafeInteger(precomputed?.summarized?.dispatches) ? precomputed.summarized.dispatches : 0,
      count: foldSeqs.length,
    });
    return await engine._compactRegionCore(foldSeqs[0], foldSeqs.at(-1), agent, signal, {
      manual,
      maxTokens,
      policy,
      budgetSpec: resolvedBudgetSpec,
      capacityContext,
      skipPlan: true,
      precomputed,
      progressPhase: 'folding',
      trigger,
      skipUnshrinkable: true,
      suppressFailureRecord: true,
      ...(allowForeignFallback ? { allowForeignFallback: true } : {}),
      ...(checkpointMeta ? { checkpointMeta } : {}),
      ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
    });
  } catch (error) {
    if (
      !isAbortError(error, signal) &&
      !['RECOVERY_REQUIRED', 'commit', 'STATE_UNAVAILABLE', 'STATE_LOCKED'].includes(error?.code)
    ) {
      engine.log('warn', `rolling-wave fold skipped (${error?.code ?? 'error'}: ${error?.message ?? error}); continuing remaining chunks`);
      return null;
    }
    throw error;
  }
}
