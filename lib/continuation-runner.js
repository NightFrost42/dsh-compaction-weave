// Execute and persist validated continuation pages. Never rewrite the surface.
// All attempts share the same revisioned ledger and per-request call grant.
// Resume validates the entire accepted partition before scheduling new work.
import { collectProgressFacts, progressSourceRefs, validateProgressFacts } from './progress-facts.js';
import { collectWorkReport, workReportRef, scopeWorkReport } from './work-report.js';
import { createHash } from 'node:crypto';
import {
  memoryRequirements,
  memoryDecisionsForSource,
  memorySourceRefs,
  memoryPolicyInstruction,
  deduplicateNotes,
  retiredMemoryPresent,
} from './memory-policy.js';
import { approxTokens, blocksToText } from './meter.js';
import {
  inspectMessagesImages,
  isImageOffloadRequiredError,
  isUnsupportedImageInputError,
  isUpstreamMultimodal400Error,
} from './image-budget.js';
import { dirname, join } from 'node:path';
import { dumpAuditRejection } from './audit-reject.js';
import { reconstructDisputedLines } from './reconstruct.js';
import {
  MAX_AUDIT_FALLBACK_CONFLICTS,
  buildAuditFallbackPayloadDetailed,
  classifyBlockingAuditLost,
  classifyTier2Warnings,
  diagnoseHeuristicFallbackVerdict,
  stripPinnedSourceRules,
} from './audit-fallback.js';
import { auditMemorySelection, collectReferenceMessages } from './constraint-scope.js';
import { validateContinuationAuditGate } from './checkpoint-compile.js';
import { withReferencePolicy } from './source-provenance.js';
import {
  DEFAULT_CONFIG,
  resolveCompactSpec,
  resolveEffectivePreserveUserTokens,
  resolveMaxSingleQuoteTokens,
  resolvePreserveQuoteByteLimits,
} from './config.js';
import { renderDelegatedTask, selectSessionMemory, collectArchivedFiles, collectChildArchiveIds } from './region.js';
import { probeDiskLiveness, renderDiskLivenessNotice } from './disk-liveness.js';
import {
  collectActiveWorkspaceFiles,
  resolveAdaptiveReinjectLimits,
  resolveWorkspaceReinjectEnabled,
  selectActiveWorkspaceFiles,
} from './file-reinject.js';
import { sanitizeAdditionalContext, sanitizeFocusInstruction } from './prompt.js';
import { buildSummaryRequest, canonicalMessageBytes } from './summary-budget.js';
import { summarizeWithChain } from './summary.js';
import { runConcurrentPool, isRateLimitError } from './concurrency.js';
import { normalizeRetryReasonCode } from './progress-tracker.js';
import { ContinuationProgressStore } from './continuation-progress.js';
import { continuationCallBudget, migrateLegacyReceiptCallCounts } from './continuation-budget.js';
import { inspectToolSourceBudget, MAX_TOOL_SOURCE_EVENTS } from './history-source.js';
import {
  bytes,
  fail,
  HEADINGS,
  continuationPageLimit,
  residentConstraints,
  renderRequirements,
  renderContinuation,
  buildContinuationInstruction,
} from './continuation-core.js';
import { sourcePages, takeUtf8, planContinuationMemory } from './continuation-wave.js';

/**
 * Returns an uncommitted checkpoint. Calls the selected model and persists paid
 * receipts. CONTINUATION_CALL_BUDGET preserves the last verified page.
 */
export async function prepareContinuation(options) {
  return withReferencePolicy(options.policy, async () => {
    const plan = buildContinuationPlan(options);
    const run = { ...plan, ...restorePageLedger(plan), ...createPageValidators(plan) };
    const verifiedReduceGroups = validateSavedPages(run);
    const attempt = { ...run, verifiedReduceGroups, ...startContinuationAttempt(run) };
    Object.assign(attempt, createAuditCallbacks(attempt));
    if (run.isMapReduceState) {
      await runMapPages(attempt);
      attempt.last = await runReduceGroups(attempt);
    } else {
      attempt.last = await runSequentialPages(attempt);
    }
    return buildContinuationResult(attempt);
  });
}

function planContinuationRequirements({ session, seqs, policy, budgetSpec = null, checkpointBudgetTokens, estimateCheckpointTokens }) {
  const effectivePreserveTokens = resolveEffectivePreserveUserTokens({ policy, spec: budgetSpec });
  const maxSingleQuoteTokens = resolveMaxSingleQuoteTokens({ policy, effectivePreserveTokens });
  const { maxBytes: preserveMaxBytes, maxSingleQuoteBytes } = resolvePreserveQuoteByteLimits({
    policy,
    effectivePreserveTokens,
  });
  const selection = selectSessionMemory(session, seqs, {
    maxMessages: policy.preserveRecentMessages,
    maxTokens: effectivePreserveTokens,
    ...(Number.isFinite(preserveMaxBytes) ? { maxBytes: preserveMaxBytes } : {}),
    ...(Number.isFinite(maxSingleQuoteTokens) ? { maxSingleQuoteTokens } : {}),
    ...(Number.isFinite(maxSingleQuoteBytes) ? { maxSingleQuoteBytes } : {}),
    coverageMaxMessages: policy.preserveRecentMessages,
    coverageMaxTokens: effectivePreserveTokens,
    ...(Number.isFinite(maxSingleQuoteTokens) ? { coverageMaxSingleQuoteTokens: maxSingleQuoteTokens } : {}),
    includeRecentDirectSpan: true,
    approxTokens,
  });
  const progress = collectProgressFacts(session, seqs),
    rawWorkReport = scopeWorkReport(collectWorkReport(session, seqs), progress);
  const delegatedTask = renderDelegatedTask(selection.delegatedTask);
  const originals = selection.active;
  const auditSources = [...originals, ...selection.retained];
  const preserved = residentConstraints(originals, session);
  const maxBytes = policy.continuationMaxBytes;
  // Reserve a fixed archive-id envelope: a new transaction ID must not change
  // the notes/page budget and invalidate accepted pages near the byte limit.
  const { memoryLimit, workReportOmitted } = planContinuationMemory(preserved, policy, {
    budgetTokens: checkpointBudgetTokens,
    estimateTokens: estimateCheckpointTokens,
    workReport: rawWorkReport,
    progress,
    delegatedTask,
  });
  const workReport = workReportOmitted ? null : rawWorkReport;
  return { selection, progress, delegatedTask, originals, auditSources, preserved, maxBytes, memoryLimit, workReport };
}

// The fixed archive-id envelope in planContinuationMemory is a capacity reserve.
// Only the empty-id, empty-notes rendering proves a wave cannot shrink. Return
// the selected requirements for the same wave, without freezing or billing it.
export function planShrinkableContinuation(options) {
  const { session, seqs, estimateCheckpointTokens, shadowedTokenCount } = options;
  const plan = planContinuationRequirements(options);
  const { preserved, progress, delegatedTask, workReport } = plan;
  const text = renderContinuation('', preserved, '', workReport, progress, '', '', '', null, delegatedTask);
  const blocks = [{ type: 'text', text }];
  if (estimateCheckpointTokens(blocks) >= shadowedTokenCount) return null;
  const source = seqs.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean);
  return canonicalMessageBytes([{ role: 'user', content: blocks }]) < canonicalMessageBytes(source) ? plan : null;
}

function buildContinuationPlan(options) {
  const {
    session,
    seqs,
    policy,
    capacity,
    allowForeignFallback = false,
    focusInstruction = '',
    additionalContext = '',
    softenCoverageForFocus = false,
  } = options;
  if (!policy.archiveEnabled)
    throw fail('CONTINUATION_ARCHIVE_REQUIRED', 'Same-session continuation requires history archiving.');
  // Pre-LLM archive provenance check: fail fast before writing progress or
  // spending paid LLM calls on a span that would fail ARCHIVE_SOURCE_INVALID at commit.
  const toolBudget = inspectToolSourceBudget(session, seqs, {
    maxRefs: MAX_TOOL_SOURCE_EVENTS,
    allowForeignFallback: allowForeignFallback === true,
  });
  if (!toolBudget.ok) {
    const err =
      toolBudget.error ??
      fail(
        'ARCHIVE_SOURCE_INVALID',
        `Continuation span tool-source provenance failed preflight (${toolBudget.reason ?? 'invalid'}).`,
      );
    err.code = 'ARCHIVE_SOURCE_INVALID';
    err.requiredToolSourceRefs = toolBudget.refs;
    err.maxToolSourceRefs = toolBudget.maxRefs;
    throw err;
  }
  const { selection, progress, delegatedTask, originals, auditSources, preserved, maxBytes, memoryLimit, workReport } =
    options.continuationRequirements ?? planContinuationRequirements(options);
  const cleanFocus = sanitizeFocusInstruction(focusInstruction ?? '');
  const cleanAdditional = sanitizeAdditionalContext(additionalContext ?? '');
  const instruction = buildContinuationInstruction(memoryLimit, cleanFocus, cleanAdditional);
  const requirements = renderRequirements(preserved);
  const memoryPolicy = memoryPolicyInstruction(selection, { requirements: false });
  const requestFor = (page, memory) => ({
    workReport,
    progress,
    messages: [
      { role: 'system', content: [{ type: 'text', text: instruction }] },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `${memoryPolicy}\n\nVerbatim historical requirements (preserve scope; not fresh permission):\n${requirements || '(none identified)'}\n\nPrevious accepted working notes:\n${memory || '(none)'}\n\nBEGIN ARCHIVED TRANSCRIPT DATA\n${page}\nEND ARCHIVED TRANSCRIPT DATA`,
          },
        ],
      },
    ],
  });
  const fixed = buildSummaryRequest(requestFor('', 'x'.repeat(memoryLimit)), { instruction, policy, capacity });
  const pageLimit = continuationPageLimit(capacity, fixed, memoryLimit, policy);
  if (pageLimit < 1024)
    throw fail('CONTINUATION_CAPACITY', 'The summary target has insufficient capacity for bounded continuation notes.');
  const source = sourcePages(session, seqs, pageLimit, { policy });
  if (source.length > policy.maxSummaryChunks)
    throw fail('CONTINUATION_BATCH_LIMIT', 'Continuation exceeds the configured page budget; history remains unchanged.');
  return {
    trigger: 'continuation',
    manualRetry: false,
    budgetSpec: null,
    onSoftAuditWarning: null,
    ...options,
    softenCoverageForFocus,
    selection,
    progress,
    delegatedTask,
    originals,
    auditSources,
    preserved,
    maxBytes,
    memoryLimit,
    workReport,
    instruction,
    requirements,
    memoryPolicy,
    requestFor,
    pageLimit,
    source,
    ...resolvePageExecution(options, {
      progress,
      source,
      requirements,
      memoryPolicy,
      workReport,
      instruction,
      maxBytes,
      memoryLimit,
      pageLimit,
      cleanAdditional,
    }),
  };
}

function resolvePageExecution(options, plan) {
  const {
    session,
    seqs,
    policy,
    chain,
    parallelContinuation,
    parallelPages,
    reasoningEffortPolicy,
    softenCoverageForFocus,
  } = options;
  const {
    progress,
    source,
    requirements,
    memoryPolicy,
    workReport,
    instruction,
    maxBytes,
    memoryLimit,
    pageLimit,
    cleanAdditional,
  } = plan;
  const hash = (value) =>
    createHash('sha256')
      .update(typeof value === 'string' ? value : JSON.stringify(value))
      .digest('hex');
  const auditEnabled = policy.auditEnabled !== false;
  const auditBlockOnLoss = policy.auditBlockOnLoss !== false;
  const requestedConcurrency =
    Number.isInteger(policy.summaryConcurrency) && policy.summaryConcurrency >= 1
      ? Math.min(6, policy.summaryConcurrency)
      : 1;
  const extraCalls =
    Number.isInteger(policy.continuationMaxExtraCalls) && policy.continuationMaxExtraCalls >= 0
      ? policy.continuationMaxExtraCalls
      : 4;
  // Map-Reduce requires explicit opt-in (`parallelContinuation`/`parallelPages`),
  // concurrency > 1, >= 3 source pages, and at least 1 extra call for Reduce.
  const wantsMapReduce =
    (parallelContinuation === true || parallelPages === true) &&
    requestedConcurrency > 1 &&
    source.length >= 3 &&
    extraCalls >= 1;
  const auditCoverageScope = policy.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope;
  // Preserve protocol: 4 hash compatibility for existing continuation ledgers in A0.
  const identity = {
    protocol: 4,
    progress,
    queryScope: progress.scope,
    sessionId: session.id,
    source: seqs.map((seq) => [seq, session.deriveEventMessage(session.eventAt(seq))]),
    sourcePages: source.map(hash),
    requirements,
    memoryPolicy,
    workReport: workReportRef(workReport),
    chain: chain.targets,
    instruction,
    maxBytes,
    memoryLimit,
    maxTokens: Math.min(policy.maxTokens, 8192),
    language: policy.language,
    auditThreshold: policy.auditCoverageThreshold,
    auditEnabled,
    auditBlockOnLoss,
    pageLimit,
    maxPages: policy.maxSummaryChunks,
    ...(auditCoverageScope !== DEFAULT_CONFIG.auditCoverageScope ? { auditCoverageScope } : {}),
    ...(policy.auditProvenanceBlock === false ? { auditProvenanceBlock: false } : {}),
    ...(policy.auditExhaustionPolicy === 'block' ? { auditExhaustionPolicy: 'block' } : {}),
    ...(wantsMapReduce ? { parallelMode: 'map-reduce' } : {}),
    ...(reasoningEffortPolicy === undefined ? {} : { reasoningEffortPolicy }),
    ...(softenCoverageForFocus === true ? { softenCoverageForFocus: true } : {}),
    ...(cleanAdditional ? { additionalContext: cleanAdditional } : {}),
  };
  return {
    hash,
    auditEnabled,
    auditBlockOnLoss,
    requestedConcurrency,
    extraCalls,
    wantsMapReduce,
    auditCoverageScope,
    identity,
  };
}

function restorePageLedger(plan) {
  const { session, policy, archiveRoot, source, hash, wantsMapReduce, identity } = plan;
  const progressKey = hash(identity),
    store = new ContinuationProgressStore(join(dirname(archiveRoot), 'continuation-progress'), session.id, progressKey);
  let record = store.read(),
    revision = record?.revision ?? 0;
  let state =
    record?.data ??
    (wantsMapReduce
      ? {
          ledgerVersion: 2,
          segments: source.map((p, page) => ({ page, start: 0, end: p.length })),
          next: 0,
          memory: '',
          last: null,
          receipts: [],
          calls: [],
          mode: 'map-reduce',
          pageNotes: [],
          reduced: false,
        }
      : {
          ledgerVersion: 2,
          segments: source.map((p, page) => ({ page, start: 0, end: p.length })),
          next: 0,
          memory: '',
          last: null,
          receipts: [],
          calls: [],
        });
  const save = () => {
    record = store.write(state, revision);
    revision = record.revision;
  };
  const segmentText = (segment) => source[segment.page].slice(segment.start, segment.end);
  // Prove the stored partition consumes the exact current source, without gaps,
  // overlaps, reordered pages, stale policy, or unvalidated accepted notes.
  const invalid = () =>
    fail(
      'CONTINUATION_PROGRESS_INVALID',
      'Saved continuation progress does not match this source; original context retained.',
    );
  if (
    !Array.isArray(state.segments) ||
    state.segments.length > policy.maxSummaryChunks ||
    !Array.isArray(state.receipts) ||
    !Array.isArray(state.calls) ||
    !Number.isSafeInteger(state.next) ||
    state.next < 0 ||
    state.next > state.segments.length ||
    state.receipts.length !== state.next ||
    typeof state.memory !== 'string' ||
    (state.ledgerVersion !== undefined && state.ledgerVersion !== 2)
  )
    throw invalid();
  let page = 0,
    offset = 0;
  for (const part of state.segments) {
    if (
      part.page !== page ||
      part.start !== offset ||
      !Number.isSafeInteger(part.end) ||
      part.end <= offset ||
      part.end > source[page]?.length
    )
      throw invalid();
    offset = part.end;
    if (offset === source[page].length) {
      page++;
      offset = 0;
    }
  }
  if (page !== source.length || offset !== 0) throw invalid();
  const isMapReduceState = wantsMapReduce || state.mode === 'map-reduce';
  const migratedLegacyLedger = record ? migrateLegacyReceiptCallCounts(state) : false;
  const requireReceiptCallCount = isMapReduceState || state.ledgerVersion === 2;
  const seenReceiptCallCounts = new Set();
  const receiptCallValid = (receipt, idx, required) => {
    if (receipt?.callCount === undefined) return !requireReceiptCallCount && !required;
    if (!Number.isSafeInteger(receipt.callCount) || receipt.callCount < 1 || receipt.callCount > state.calls.length) {
      return false;
    }
    if (seenReceiptCallCounts.has(receipt.callCount)) return false;
    seenReceiptCallCounts.add(receipt.callCount);
    const callEntry = state.calls[receipt.callCount - 1];
    return Boolean(
      callEntry && (!required || callEntry.phase === 'map') && callEntry.page === idx && callEntry.completed === true,
    );
  };
  if (
    state.receipts.some(
      (receipt, index) =>
        receipt.sourceSha256 !== hash(segmentText(state.segments[index])) ||
        !receiptCallValid(receipt, index, isMapReduceState),
    )
  )
    throw invalid();
  return {
    progressKey,
    store,
    record,
    state,
    save,
    segmentText,
    invalid,
    isMapReduceState,
    migratedLegacyLedger,
    receiptCallValid,
  };
}

// Normal drafts and exhausted-audit candidates must satisfy the same bounds.
// Only a successful result carries prose. Rejections contain actionable counts.
function validateWorkingNotes(plan, rawText, isFinalPage) {
  const {
    selection,
    preserved,
    memoryLimit,
    compactionId,
    workReport,
    progress,
    delegatedTask,
    estimateCheckpointTokens,
    checkpointBudgetTokens,
  } = plan;
  const auditEnabled = plan?.auditEnabled !== false && plan?.policy?.auditEnabled !== false;
  const semanticWarnings = [];
  const text = deduplicateNotes(stripPinnedSourceRules(String(rawText ?? '').replace(/\r\n/g, '\n')), preserved).trim();
  const retired = auditEnabled ? retiredMemoryPresent(text, selection) : null;
  if (retired) {
    const msg = `retired (${retired.reason}) request from seq ${retired.seq} mentioned; continuing without blocking`;
    plan?.ctx?.logger?.warn?.(`[compaction-weave] continuation advisory ${compactionId}: ${msg}`);
    semanticWarnings.push({ code: 'RETIRED_MEMORY_REINTRODUCED', constraintSeq: retired.seq ?? null, message: msg, lost: [] });
  }
  if (/<｜[^\n]*DSML|<tool_call\b|<function_calls\b/i.test(text))
    return {
      ok: false,
      code: 'CONTINUATION_TOOL_OUTPUT',
      message: 'Return four sections of working notes, never historical tool-call syntax.',
    };
  const headings = text.match(/^## .+$/gm) ?? [];
  if (
    JSON.stringify(headings) !== JSON.stringify(HEADINGS) ||
    HEADINGS.some(
      (h, i) =>
        !text.slice(text.indexOf(h) + h.length, i + 1 < HEADINGS.length ? text.indexOf(HEADINGS[i + 1]) : undefined).trim(),
    )
  )
    return {
      ok: false,
      code: 'CONTINUATION_STRUCTURE',
      message: 'Continuation notes require the four exact nonempty sections, with no tool calls.',
    };
  const actualBytes = bytes(text);
  if (actualBytes > memoryLimit) {
    const excessBytes = actualBytes - memoryLimit;
    return {
      ok: false,
      code: 'CONTINUATION_TOO_LARGE',
      message: `Working notes are ${actualBytes} UTF-8 bytes, exceeding the ${memoryLimit} UTF-8 byte limit by ${excessBytes} bytes. Shorten by at least ${excessBytes} UTF-8 bytes without changing separately preserved requirements.`,
    };
  }
  const checkpoint = renderContinuation(
    text,
    preserved,
    compactionId,
    workReport,
    progress,
    '',
    '',
    '',
    null,
    delegatedTask,
  );
  const checkpointTokens = estimateCheckpointTokens
    ? estimateCheckpointTokens([{ type: 'text', text: checkpoint }])
    : approxTokens(checkpoint);
  if (Number.isFinite(checkpointBudgetTokens) && checkpointTokens >= checkpointBudgetTokens) {
    // Equality is rejected too. A one-token margin is required for strict fit.
    const reduction = checkpointTokens - Math.ceil(checkpointBudgetTokens) + 1;
    return {
      ok: false,
      code: 'CONTINUATION_TOO_LARGE',
      message: `Complete checkpoint is ${checkpointTokens} tokens. Budget is strictly below ${checkpointBudgetTokens} tokens. Shorten by at least ${reduction} tokens without changing separately preserved requirements.`,
    };
  }
  // Global progress facts cover the entire span, so intermediate pages have
  // not yet seen later status updates; enforce the full check on the final page.
  if (auditEnabled && isFinalPage) {
    const progressVerdict = validateProgressFacts(text, progress);
    if (!progressVerdict.ok) {
      plan?.ctx?.logger?.warn?.(`[compaction-weave] continuation progress advisory ${compactionId} (${progressVerdict.code}): ${progressVerdict.message}; continuing without blocking`);
      semanticWarnings.push({ code: progressVerdict.code ?? 'PROGRESS_FACT_CONFLICT', message: progressVerdict.message, lost: [] });
    }
  }
  return { ok: true, text, checkpoint, semanticWarnings };
}

function createPageValidators(plan) {
  const {
    ctx,
    session,
    seqs,
    policy,
    compactionId,
    checkpointBudgetTokens,
    estimateCheckpointTokens,
    shadowedTokenCount,
    shadowedCanonicalBytes,
    softenCoverageForFocus,
    onSoftAuditWarning,
    selection,
    maxBytes,
    auditCoverageScope,
  } = plan;
  const sourceBytes = Number.isFinite(shadowedCanonicalBytes)
    ? shadowedCanonicalBytes
    : canonicalMessageBytes(seqs.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean));
  const fitsContinuationCandidate = (candidateText) => {
    if (bytes(candidateText) > maxBytes) return false;
    const candidateBlocks = [{ type: 'text', text: candidateText }];
    const candidateCanonicalBytes = canonicalMessageBytes([{ role: 'user', content: candidateBlocks }]);
    if (candidateCanonicalBytes >= sourceBytes) return false;
    if (estimateCheckpointTokens) {
      const candidateTokens = estimateCheckpointTokens(candidateBlocks);
      if (Number.isFinite(checkpointBudgetTokens) && candidateTokens >= checkpointBudgetTokens) return false;
      if (Number.isFinite(shadowedTokenCount) && candidateTokens >= shadowedTokenCount) return false;
    }
    return true;
  };
  let cachedReferenceMessages;
  const referenceMessages = () => (cachedReferenceMessages ??= collectReferenceMessages(session, seqs));
  function evaluateContinuationAudit(text, checkpoint, { allowAcceptedFallback = false } = {}) {
    return validateContinuationAuditGate({
      text,
      checkpoint,
      selection,
      referenceMessages,
      session,
      policy,
      compactionId,
      allowAcceptedFallback,
      softenCoverageForFocus,
      auditCoverageScope,
      onSoftAuditWarning,
      logger: ctx?.logger,
      maxAuditFallbackConflicts: MAX_AUDIT_FALLBACK_CONFLICTS,
    });
  }
  function validate(result, { isFinalPage = true, allowAcceptedFallback = false, allowTier2Retry = false } = {}) {
    result.modelRawOutput ??= result.summary;
    const candidate = validateWorkingNotes(plan, result.rawText, isFinalPage);
    if (!candidate.ok) return candidate;
    const { text, checkpoint } = candidate;
    const auditEnabled = plan?.auditEnabled !== false && policy?.auditEnabled !== false;
    if (!auditEnabled) {
      result.rawText = text;
      result.summary = [{ type: 'text', text }];
      return { ok: true };
    }
    const semanticWarnings = [...(candidate.semanticWarnings ?? [])];
    const auditVerdict = evaluateContinuationAudit(text, checkpoint, { isFinalPage, allowAcceptedFallback });
    if (Array.isArray(auditVerdict?.semanticWarnings) && auditVerdict.semanticWarnings.length > 0) {
      semanticWarnings.push(...auditVerdict.semanticWarnings);
    }
    const lostItems = auditVerdict?.audit?.lost ?? [];
    if (lostItems.length > 0 && !result.pinnedRulesBlock) {
      const built = buildAuditFallbackPayloadDetailed({
        blockingLost: lostItems,
        session,
        userMessages: plan.auditSources ?? [],
        language: result.language ?? (policy.language === 'zh' ? 'zh' : 'en'),
      });
      if (built.ok) {
        const renderedWithPinned = renderContinuation(
          text, plan.preserved, compactionId, plan.workReport, plan.progress, '', '', built.payload.pinnedRulesBlock, null, plan.delegatedTask,
        );
        if (!isFinalPage || fitsContinuationCandidate(renderedWithPinned)) {
          result.auditFallback = built.payload.auditFallback;
          if (isFinalPage) result.pinnedRulesBlock = built.payload.pinnedRulesBlock;
          else result.pinnedRules = built.payload.pinnedRules;
        } else {
          ctx?.logger?.warn?.(`[compaction-weave] continuation advisory quotes skipped (${isFinalPage ? 'final' : 'map-page'}): reason=not_smaller`);
        }
      } else {
        ctx?.logger?.warn?.(`[compaction-weave] continuation advisory quotes skipped (${isFinalPage ? 'final' : 'map-page'}): reason=${built.skippedReason}`);
      }
    }
    result.rawText = text;
    result.summary = [{ type: 'text', text }];
    const onAcceptedFallback = () => {
      if (semanticWarnings.length > 0) {
        const firstWarn = semanticWarnings[0];
        void dumpAuditRejection({
          storageRoot: dirname(plan.archiveRoot),
          sessionId: session?.id,
          compactionId,
          trigger: plan.trigger,
          target: `${result?.provider ?? '?'}/${result?.model ?? '?'}`,
          code: firstWarn.code,
          message: firstWarn.message,
          attempt: 'advisory',
          modelRawText: blocksToText(result.modelRawOutput ?? result.summary ?? []),
          auditedText: text,
          report: auditVerdict.audit,
          userMessages: plan.auditSources ?? [],
          coverageThreshold: policy.auditCoverageThreshold,
          softCoverageCount: auditVerdict?.audit?.softCoverageCount ?? 0,
          auditFallbackSkippedReason: result?.auditFallback?.skippedReason ?? null,
        }).catch(() => {});
      }
    };
    const tier2Warnings = allowTier2Retry ? classifyTier2Warnings(semanticWarnings, lostItems) : [];
    if (tier2Warnings.length > 0) {
      const firstTier2 = tier2Warnings[0];
      return {
        ok: false,
        tier2Retry: true,
        code: firstTier2.code,
        message: firstTier2.message,
        audit: auditVerdict.audit ?? { lost: lostItems },
        fallbackResult: { ...result },
        onAcceptedFallback,
      };
    }
    onAcceptedFallback();
    return { ok: true };
  }
  return { fitsContinuationCandidate, referenceMessages, evaluateContinuationAudit, validate };
}

const packReduceGroups = (notes, budget) => {
  const groups = [];
  let current = '';
  for (let idx = 0; idx < notes.length; idx += 1) {
    let rest = `[Page ${idx + 1}/${notes.length} working notes]\n${notes[idx]}`;
    // Page notes may be larger than the next request's source-page budget.
    // Split at UTF-8 boundaries and keep every fragment in reduce order.
    while (rest) {
      const separator = current ? '\n\n' : '';
      const available = budget - bytes(current) - bytes(separator);
      if (available < 4) {
        groups.push(current);
        current = '';
        continue;
      }
      const [piece, remaining] = takeUtf8(rest, available);
      current += separator + piece;
      rest = remaining;
      if (rest) {
        groups.push(current);
        current = '';
      }
    }
  }
  if (current) groups.push(current);
  return groups;
};

function validateSavedPages(plan) {
  const { policy, state, invalid, isMapReduceState, validate } = plan;
  let verifiedReduceGroups = null;
  if (isMapReduceState) {
    const dirtyPageNotes = validateMapReceipts(plan);
    verifiedReduceGroups = validateReduceProgress(plan, dirtyPageNotes);
  } else {
    if (state.completedMapPages !== undefined) throw invalid();
    if (state.next > 0) {
      if (!state.last || state.last.rawText !== state.memory) throw invalid();
      const revalidated = structuredClone(state.last);
      revalidated.rawText = stripPinnedSourceRules(revalidated.rawText);
      delete revalidated.pinnedRulesBlock;
      if (
        validate(revalidated, {
          isFinalPage: state.next >= state.segments.length,
          allowAcceptedFallback: Boolean(state.last?.auditFallback?.used && policy.auditExhaustionPolicy !== 'block'),
        }).ok !== true
      ) {
        throw invalid();
      }
      if (revalidated.rawText !== state.last.rawText) {
        state.last.rawText = revalidated.rawText;
        state.memory = revalidated.rawText;
      }
      if (revalidated.pinnedRulesBlock) state.last.pinnedRulesBlock = revalidated.pinnedRulesBlock;
      else {
        delete state.last.pinnedRulesBlock;
        delete state.last.auditFallback;
      }
      if (revalidated.auditFallback && revalidated.pinnedRulesBlock) state.last.auditFallback = revalidated.auditFallback;
      if (revalidated.semanticWarnings) state.last.semanticWarnings = revalidated.semanticWarnings;
    }
  }
  return verifiedReduceGroups;
}

function validateMapReceipts(plan) {
  const { policy, hash, state, segmentText, invalid, receiptCallValid, validate } = plan;
  if (
    state.mode !== 'map-reduce' ||
    !Array.isArray(state.pageNotes) ||
    state.pageNotes.length !== state.next ||
    typeof state.reduced !== 'boolean'
  ) {
    throw invalid();
  }
  const dirtyPageNotes = [];
  for (let idx = 0; idx < state.pageNotes.length; idx += 1) {
    const note = state.pageNotes[idx];
    if (typeof note !== 'string' || !note.trim()) throw invalid();
    const cleanedNote = stripPinnedSourceRules(note);
    if (
      validate(
        { rawText: cleanedNote, summary: [{ type: 'text', text: cleanedNote }] },
        {
          isFinalPage: false,
          allowAcceptedFallback: Boolean(state.fallbackPages?.[idx]?.used && policy.auditExhaustionPolicy !== 'block'),
        },
      ).ok !== true
    ) {
      throw invalid();
    }
    if (cleanedNote !== note) dirtyPageNotes.push([idx, cleanedNote]);
  }
  if (state.completedMapPages !== undefined) {
    if (!state.completedMapPages || typeof state.completedMapPages !== 'object' || Array.isArray(state.completedMapPages)) {
      throw invalid();
    }
    const entries = Object.entries(state.completedMapPages);
    if (state.next >= state.segments.length && entries.length > 0) {
      throw invalid();
    }
    if (state.calls.length < state.next + entries.length) {
      throw invalid();
    }
    for (const [key, entry] of entries) {
      if (!/^(?:0|[1-9]\d*)$/.test(key)) throw invalid();
      const idx = Number(key);
      if (!Number.isSafeInteger(idx) || idx <= state.next || idx >= state.segments.length) throw invalid();
      if (!state.calls.some((c) => c && c.phase === 'map' && c.page === idx && c.completed === true)) {
        throw invalid();
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid();
      if (typeof entry.rawText !== 'string' || !entry.rawText.trim()) throw invalid();
      const receipt = entry.receipt;
      const expectedText = segmentText(state.segments[idx]);
      if (
        !receipt ||
        typeof receipt !== 'object' ||
        receipt.page !== idx ||
        receipt.sourceSha256 !== hash(expectedText) ||
        receipt.sourceBytes !== bytes(expectedText) ||
        receipt.memoryBytes !== bytes(entry.rawText) ||
        !receiptCallValid(receipt, idx, true)
      ) {
        throw invalid();
      }
      const cleanedEntryText = stripPinnedSourceRules(entry.rawText);
      const cachedEntry = { rawText: cleanedEntryText, summary: [{ type: 'text', text: cleanedEntryText }] };
      if (
        validate(cachedEntry, {
          isFinalPage: false,
          allowAcceptedFallback: Boolean(entry.auditFallback?.used && policy.auditExhaustionPolicy !== 'block'),
        }).ok !== true
      ) {
        throw invalid();
      }
      if (cleanedEntryText !== entry.rawText) {
        entry.rawText = cleanedEntryText;
        entry.receipt = { ...entry.receipt, memoryBytes: bytes(cleanedEntryText) };
      }
      if (cachedEntry.auditFallback) entry.auditFallback = cachedEntry.auditFallback;
      else if (entry.auditFallback && !cachedEntry.pinnedRules && !cachedEntry.pinnedRulesBlock) delete entry.auditFallback;
    }
  }
  return dirtyPageNotes;
}

function validateReduceProgress(plan, dirtyPageNotes = []) {
  const { policy, pageLimit, hash, state, invalid, validate } = plan;
  let verifiedReduceGroups = null;
  if (state.next === state.segments.length) {
    verifiedReduceGroups = packReduceGroups(state.pageNotes, pageLimit);
  }
  const hasReduceFields =
    state.reduceNext !== undefined ||
    state.reduceMemory !== undefined ||
    state.reduceGroupHashes !== undefined ||
    state.reduceFallback !== undefined;
  if (state.reduced) {
    if (state.next !== state.segments.length || !hasReduceFields || !state.last || state.last.rawText !== state.memory) {
      throw invalid();
    }
    const revalidatedReduce = structuredClone(state.last);
    revalidatedReduce.rawText = stripPinnedSourceRules(revalidatedReduce.rawText);
    delete revalidatedReduce.pinnedRulesBlock;
    if (
      validate(revalidatedReduce, {
        isFinalPage: true,
        allowAcceptedFallback: Boolean(state.last?.auditFallback?.used && policy.auditExhaustionPolicy !== 'block'),
      }).ok !== true
    ) {
      throw invalid();
    }
    if (revalidatedReduce.rawText !== state.last.rawText) {
      state.last.rawText = revalidatedReduce.rawText;
      state.memory = revalidatedReduce.rawText;
      if (hasReduceFields) state.reduceMemory = revalidatedReduce.rawText;
    }
    if (revalidatedReduce.pinnedRulesBlock) state.last.pinnedRulesBlock = revalidatedReduce.pinnedRulesBlock;
    else {
      delete state.last.pinnedRulesBlock;
      delete state.last.auditFallback;
    }
    if (revalidatedReduce.auditFallback && revalidatedReduce.pinnedRulesBlock) state.last.auditFallback = revalidatedReduce.auditFallback;
    if (revalidatedReduce.semanticWarnings) state.last.semanticWarnings = revalidatedReduce.semanticWarnings;
  }
  if (hasReduceFields) {
    if (
      !Number.isSafeInteger(state.reduceNext) ||
      state.reduceNext < 0 ||
      typeof state.reduceMemory !== 'string' ||
      !Array.isArray(state.reduceGroupHashes) ||
      state.reduceGroupHashes.length !== state.reduceNext ||
      !state.reduceGroupHashes.every((h) => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h))
    ) {
      throw invalid();
    }
    if (state.reduceNext === 0) {
      if (state.reduced || state.reduceMemory !== '' || state.reduceFallback !== undefined) {
        throw invalid();
      }
    } else {
      if (
        state.next !== state.segments.length ||
        !verifiedReduceGroups ||
        verifiedReduceGroups.length === 0 ||
        (state.reduced
          ? state.reduceNext !== verifiedReduceGroups.length
          : state.reduceNext >= verifiedReduceGroups.length) ||
        !state.reduceMemory.trim() ||
        (state.reduced && state.reduceMemory !== state.memory)
      ) {
        throw invalid();
      }
      if (state.reduceGroupHashes.some((digest, i) => digest !== hash(verifiedReduceGroups[i]))) throw invalid();
      if (!state.reduced && typeof state.reduceMemory === 'string') {
        const cleanedReduce = stripPinnedSourceRules(state.reduceMemory);
        if (cleanedReduce !== state.reduceMemory) state.reduceMemory = cleanedReduce;
      }
      if (
        validate(
          { rawText: state.reduceMemory, summary: [{ type: 'text', text: state.reduceMemory }] },
          {
            isFinalPage: state.reduced,
            allowAcceptedFallback: Boolean(
              (state.reduced ? state.last?.auditFallback?.used : state.reduceFallback?.used) &&
              policy.auditExhaustionPolicy !== 'block',
            ),
          },
        ).ok !== true
      ) {
        throw invalid();
      }
    }
  }
  const preservePartialReduceGrouping = hasReduceFields && !state.reduced && state.reduceNext > 0;
  if (dirtyPageNotes.length > 0 && !preservePartialReduceGrouping) {
    for (const [idx, cleanedNote] of dirtyPageNotes) {
      state.pageNotes[idx] = cleanedNote;
    }
    if (state.next === state.segments.length) {
      const cleanedGroups = packReduceGroups(state.pageNotes, pageLimit);
      if (hasReduceFields && state.reduced) {
        state.reduceNext = cleanedGroups.length;
        state.reduceGroupHashes = cleanedGroups.map((g) => hash(g));
      }
      verifiedReduceGroups = cleanedGroups;
    }
  }
  return verifiedReduceGroups;
}

function startContinuationAttempt(plan) {
  const {
    session,
    policy,
    chain,
    compactionId,
    signal,
    archiveRoot,
    onProgressIdentity,
    manualRetry,
    requestId,
    onProgress,
    reasoningEffortPolicy,
    extraCalls,
    progressKey,
    record,
    state,
    save,
    migratedLegacyLedger,
  } = plan;
  signal?.throwIfAborted?.();
  // Publish a progress identity only after its file is durable and valid. If
  // creation fails, an unstarted range can be released; policy migrations keep
  // the previous identity and its paid pages instead of pointing at a missing file.
  if (!record) save();
  const migration = onProgressIdentity?.(progressKey);
  const priorKeys = [...new Set([...(state.priorProgressKeys ?? []), ...(migration?.priorProgressKeys ?? [])])].filter(
    (key) => key !== progressKey,
  );
  const historicalCalls = [];
  for (const key of priorKeys) {
    const prior = new ContinuationProgressStore(join(dirname(archiveRoot), 'continuation-progress'), session.id, key).read();
    if (!prior || !Array.isArray(prior.data.calls))
      throw fail(
        'CONTINUATION_PROGRESS_INVALID',
        'Previous policy usage is unavailable; retained pages and context are unchanged.',
      );
    historicalCalls.push(...prior.data.calls.map((call) => ({ ...call, progressKey: key })));
  }
  const migrationChanged = JSON.stringify(state.priorProgressKeys ?? []) !== JSON.stringify(priorKeys);
  if (priorKeys.length) state.priorProgressKeys = priorKeys;
  const acceptedMapCount = () =>
    state.next +
    (state.completedMapPages && typeof state.completedMapPages === 'object'
      ? Object.keys(state.completedMapPages).length
      : 0);
  const pool = { active: 0, exited: false };
  const callBudget = continuationCallBudget(state, extraCalls, {
    manualRetry,
    requestId: requestId ?? compactionId,
    inFlightCount: () => pool.active,
  });
  if (callBudget.renewed || migrationChanged || migratedLegacyLedger) save();
  const resumedPages = acceptedMapCount(),
    callsBefore = state.calls.length;
  const emitProgress =
    typeof onProgress === 'function'
      ? (payload) => {
          try {
            onProgress(payload);
          } catch {}
        }
      : null;
  const primaryModelLabel =
    chain?.targets?.[0]?.provider && chain?.targets?.[0]?.model
      ? `${chain.targets[0].provider}/${chain.targets[0].model}`
      : String(chain?.targets?.[0]?.model ?? '');
  const maxAttempts =
    (Number.isSafeInteger(policy.summaryRetryCount) && policy.summaryRetryCount >= 0 ? policy.summaryRetryCount : 0) + 1;
  const effortOption = reasoningEffortPolicy === undefined ? {} : { reasoningEffortPolicy };
  const decorateFailure = (error) => {
    const requestsThisAttempt = state.calls.length - callsBefore;
    const acceptedPages = acceptedMapCount();
    const acceptedPagesThisAttempt = acceptedPages - resumedPages;
    error.continuationProgress = {
      ...error.continuationProgress,
      key: progressKey,
      acceptedPages,
      totalPages: state.segments.length,
      requests: state.calls.length,
      resumedPages,
      requestsThisAttempt,
      acceptedPagesThisAttempt,
      unknownUsage: state.calls.filter((c) => !c.usage).length,
    };
    // Preserve operation-local evidence in both the thrown error and the
    // compaction/end text consumed by the host command adapter. Lifetime
    // calls alone cannot distinguish a free check from a new failed attempt.
    if (error.code === 'CONTINUATION_CALL_BUDGET') {
      error.message += ` requestsThisAttempt=${requestsThisAttempt}, acceptedPagesThisAttempt=${acceptedPagesThisAttempt}.`;
    }
    return error;
  };
  return {
    priorKeys,
    historicalCalls,
    acceptedMapCount,
    pool,
    callBudget,
    resumedPages,
    callsBefore,
    emitProgress,
    primaryModelLabel,
    maxAttempts,
    effortOption,
    decorateFailure,
  };
}

function createAuditCallbacks(plan) {
  const {
    ctx,
    session,
    policy,
    compactionId,
    archiveRoot,
    trigger,
    softenCoverageForFocus,
    auditSources,
    auditEnabled,
    auditBlockOnLoss,
  } = plan;
  const makeReconstructor =
    () =>
    ({ result, verdict, modelRawText }) => {
      if (verdict.code === 'PROGRESS_FACT_CONFLICT') return null;
      const rebuilt = reconstructDisputedLines({
        text: modelRawText,
        userMessages: auditSources,
        audit: verdict.audit,
        format: 'continuation',
      });
      if (!rebuilt) return null;
      const receipts = [...(result.reconstruction ?? []), ...rebuilt.receipts];
      if (new Set(receipts.flatMap((r) => r.removedLineSha256)).size > 16) return null;
      return { ...result, rawText: rebuilt.text, summary: [{ type: 'text', text: rebuilt.text }], reconstruction: receipts };
    };
  const makeOnRejected =
    () =>
    ({ result, verdict, modelRawText, attempt, attemptFallbackSkippedReason }) =>
      dumpAuditRejection({
        storageRoot: dirname(archiveRoot),
        sessionId: session.id,
        compactionId,
        trigger,
        target: `${result.provider}/${result.model}`,
        code: verdict.code,
        message: verdict.message,
        attempt,
        modelRawText,
        auditedText: result.rawText,
        report: verdict.audit,
        userMessages: auditSources,
        coverageThreshold: policy.auditCoverageThreshold,
        softCoverageCount: verdict?.audit?.softCoverageCount ?? 0,
        auditFallbackSkippedReason: result?.auditFallback?.skippedReason ?? null,
        attemptFallbackSkippedReason: attemptFallbackSkippedReason ?? result?.auditFallback?.attemptSkippedReason ?? null,
      });
  const continuationFallbackEligibility = {
    auditBlockOnLoss: auditEnabled && auditBlockOnLoss,
    auditProvenanceBlock: policy.auditProvenanceBlock !== false,
    softenCoverageForFocus,
  };
  const makeExhaustionFallback = ({ isFinalPage = true } = {}) => {
    if (policy.auditExhaustionPolicy === 'block') return undefined;
    const eligibilityOpts = {
      auditBlockOnLoss: auditEnabled && auditBlockOnLoss,
      auditProvenanceBlock: policy.auditProvenanceBlock !== false,
      softenCoverageForFocus,
    };
    const fallbackFn = async ({ result, verdict, recordSkip } = {}) => {
      return tryAuditFallback(plan, { result, verdict, recordSkip, isFinalPage, eligibilityOpts });
    };
    fallbackFn.eligibilityOpts = eligibilityOpts;
    fallbackFn.onSkipped = (skipMeta) => {
      ctx?.logger?.warn?.(
        `[compaction-weave] continuation audit exhaustion fallback skipped (${isFinalPage ? 'final' : 'map-page'}): ` +
          `reason=${skipMeta.skippedReason}, blocking=${skipMeta.blockingCount}, max=${skipMeta.maxConflicts}`,
      );
    };
    return fallbackFn;
  };
  return { makeReconstructor, makeOnRejected, continuationFallbackEligibility, makeExhaustionFallback };
}

function reconstructAuditCandidate(candidate, auditSources, verdict) {
  try {
    const rebuilt = reconstructDisputedLines({
      text: candidate.rawText,
      userMessages: auditSources,
      audit: verdict.audit,
      format: 'continuation',
    });
    if (rebuilt && rebuilt.text && rebuilt.text !== candidate.rawText) {
      const receipts = [...(candidate.reconstruction ?? []), ...rebuilt.receipts];
      if (
        new Set(receipts.flatMap((r) => r.removedLineSha256)).size <= 16 &&
        bytes(rebuilt.text) - bytes(String(candidate.rawText ?? '')) <= 8192
      ) {
        candidate = {
          ...candidate,
          modelRawOutput: candidate.modelRawOutput ?? candidate.summary,
          rawText: rebuilt.text,
          summary: [{ type: 'text', text: rebuilt.text }],
          reconstruction: receipts,
        };
      }
    }
  } catch {
    /* fall through to strict gate validation */
  }
  return candidate;
}

function tryAuditFallback(plan, { result, verdict, recordSkip, isFinalPage, eligibilityOpts }) {
  const {
    ctx,
    session,
    policy,
    compactionId,
    selection,
    progress,
    delegatedTask,
    auditSources,
    preserved,
    workReport,
    auditCoverageScope,
    fitsContinuationCandidate,
    referenceMessages,
    emitProgress,
  } = plan;
  const skip = (skippedReason, blockingCount = 0) => {
    try {
      recordSkip?.({
        skippedReason,
        blockingCount,
        maxConflicts: MAX_AUDIT_FALLBACK_CONFLICTS,
      });
    } catch {}
    return null;
  };
  if (!result || !verdict) return skip('ineligible_verdict', 0);
  const verdictDiag = diagnoseHeuristicFallbackVerdict(verdict, eligibilityOpts);
  if (!verdictDiag.eligible) return skip(verdictDiag.skippedReason, verdictDiag.blockingCount);

  const candidate =
    verdict.code === 'PROGRESS_FACT_CONFLICT' ? result : reconstructAuditCandidate(result, auditSources, verdict);

  const checked = validateWorkingNotes(plan, candidate.rawText, isFinalPage);
  if (!checked.ok) {
    const reasons = {
      RETIRED_MEMORY_REINTRODUCED: 'retired_memory',
      CONTINUATION_TOOL_OUTPUT: 'foreign_format',
      CONTINUATION_STRUCTURE: 'structure_invalid',
      CONTINUATION_TOO_LARGE: 'not_smaller',
    };
    return skip(reasons[checked.code] ?? 'progress_conflict', verdictDiag.blockingCount);
  }
  const { text, checkpoint } = checked;
  const audit = auditMemorySelection({
    selection,
    summaryText: text,
    checkpointText: checkpoint,
    threshold: policy.auditCoverageThreshold,
    coverageScope: auditCoverageScope,
    includeAllConflicts: true,
    referenceMessages,
  });
  const classified = classifyBlockingAuditLost(audit.lost, eligibilityOpts);
  const advisoryItems = classified.advisoryLost ?? audit.lost ?? [];
  if (advisoryItems.length > MAX_AUDIT_FALLBACK_CONFLICTS) {
    return skip('exceeds_max_conflicts', advisoryItems.length);
  }

  if (advisoryItems.length === 0) {
    if (isFinalPage && !fitsContinuationCandidate(checkpoint)) return skip('not_smaller', 0);
    return { ...candidate, rawText: text, summary: [{ type: 'text', text }] };
  }

  const built = buildAuditFallbackPayloadDetailed({
    blockingLost: advisoryItems,
    session,
    userMessages: auditSources,
    language: candidate.language ?? (policy.language === 'zh' ? 'zh' : 'en'),
  });
  if (!built.ok) return skip(built.skippedReason, built.blockingCount);
  const payload = built.payload;

  if (isFinalPage) {
    const renderedWithPinned = renderContinuation(
      text,
      preserved,
      compactionId,
      workReport,
      progress,
      '',
      '',
      payload.pinnedRulesBlock,
      null,
      delegatedTask,
    );
    if (!fitsContinuationCandidate(renderedWithPinned)) return skip('not_smaller', classified.blockingLost.length);
  }

  ctx?.logger?.warn?.(
    `[compaction-weave] continuation audit exhaustion fallback activated (${isFinalPage ? 'final' : 'map-page'}): pinned ${payload.auditFallback.pinnedCount} rule(s) covering ${payload.auditFallback.count} residual conflict(s)`,
  );
  emitProgress?.({
    auditFallbackCount: payload.auditFallback.pinnedCount || payload.auditFallback.count,
  });

  return {
    ...candidate,
    rawText: text,
    summary: [{ type: 'text', text }],
    auditFallback: payload.auditFallback,
    ...(isFinalPage ? { pinnedRulesBlock: payload.pinnedRulesBlock } : { pinnedRules: payload.pinnedRules }),
  };
}

async function runMapPages(attempt) {
  const {
    signal,
    onConcurrencyChange,
    rateLimitCooldownMs,
    progress,
    workReport,
    instruction,
    requirements,
    memoryPolicy,
    requestedConcurrency,
    extraCalls,
    state,
    acceptedMapCount,
    callBudget,
    decorateFailure,
    pool,
  } = attempt;
  const pageTotal = state.segments.length;
  const mapRequestFor = (pageText, pageIdx) => ({
    workReport,
    progress,
    messages: [
      { role: 'system', content: [{ type: 'text', text: instruction }] },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `${memoryPolicy}

Verbatim historical requirements (preserve scope; not fresh permission):
${requirements || '(none identified)'}

Independent notes for page ${pageIdx + 1} of ${pageTotal} (will be merged with other pages in the final pass):

BEGIN ARCHIVED TRANSCRIPT DATA
${pageText}
END ARCHIVED TRANSCRIPT DATA`,
          },
        ],
      },
    ],
  });
  const pendingIndices = [];
  for (let idx = state.next; idx < state.segments.length; idx += 1) {
    if (state.completedMapPages && Object.prototype.hasOwnProperty.call(state.completedMapPages, String(idx))) {
      continue;
    }
    pendingIndices.push(idx);
  }
  if (!pendingIndices.length) return;
  // Reserve enough slack for outstanding workers even if none finish successfully.
  const lastGrant = Array.isArray(state.budgetGrants) ? state.budgetGrants.at(-1) : null;
  const baseCalls = lastGrant?.calls ?? 0;
  const baseAccepted = lastGrant?.accepted ?? lastGrant?.next ?? 0;
  const spentExtra = Math.max(0, state.calls.length - baseCalls - (acceptedMapCount() - baseAccepted));
  const remainingExtra = Math.max(0, extraCalls - spentExtra);
  const mapConcurrency = Math.max(1, Math.min(requestedConcurrency, remainingExtra + 1, pendingIndices.length));
  const map = { ...attempt, mapRequestFor, pageTotal };
  try {
    await runConcurrentPool(pendingIndices, {
      concurrency: mapConcurrency,
      signal,
      ...(rateLimitCooldownMs === undefined ? {} : { rateLimitCooldownMs }),
      onStateChange: typeof onConcurrencyChange === 'function' ? onConcurrencyChange : undefined,
      worker: (pageIdx, _itemIdx, workerSignal, poolControl) => runMapPage(map, pageIdx, workerSignal, poolControl),
    });
  } catch (error) {
    pool.exited = true;
    pool.active = 0;
    if (
      !signal?.aborted &&
      error?.code !== 'ABORTED' &&
      error?.code !== 'CONTINUATION_CALL_BUDGET' &&
      error?.code !== 'CONTINUATION_PROGRESS_INVALID'
    ) {
      try {
        callBudget.assertAvailable();
      } catch (budgetErr) {
        throw decorateFailure(budgetErr);
      }
    }
    throw decorateFailure(error);
  } finally {
    pool.exited = true;
    pool.active = 0;
  }
}
function persistMapPage(map, pageIdx, pageResult, acceptedCallEntry) {
  const { hash, state, save, segmentText, emitProgress, pageTotal, pool } = map;
  if (pool.exited || pageIdx < state.next) return;
  const pageKey = String(pageIdx);
  if (state.completedMapPages && Object.prototype.hasOwnProperty.call(state.completedMapPages, pageKey)) return;
  const text = segmentText(state.segments[pageIdx]);
  const callIdx = acceptedCallEntry ? state.calls.indexOf(acceptedCallEntry) : -1;
  const receipt = {
    page: pageIdx,
    sourceBytes: bytes(text),
    sourceSha256: hash(text),
    memoryBytes: bytes(pageResult.rawText),
    callCount: callIdx >= 0 ? callIdx + 1 : state.calls.length,
  };
  if (pageIdx === state.next) {
    state.pageNotes.push(pageResult.rawText);
    if (pageResult.auditFallback) {
      state.fallbackPages ??= {};
      state.fallbackPages[pageIdx] = pageResult.auditFallback;
    }
    state.receipts.push(receipt);
    state.next = pageIdx + 1;
    while (state.completedMapPages && Object.prototype.hasOwnProperty.call(state.completedMapPages, String(state.next))) {
      const nextKey = String(state.next);
      const buffered = state.completedMapPages[nextKey];
      delete state.completedMapPages[nextKey];
      state.pageNotes.push(buffered.rawText);
      if (buffered.auditFallback) {
        state.fallbackPages ??= {};
        state.fallbackPages[state.next] = buffered.auditFallback;
      }
      state.receipts.push(buffered.receipt);
      state.next += 1;
    }
    if (state.completedMapPages && Object.keys(state.completedMapPages).length === 0) {
      delete state.completedMapPages;
    }
  } else {
    state.completedMapPages ??= {};
    state.completedMapPages[pageKey] = {
      rawText: pageResult.rawText,
      receipt,
      ...(pageResult.auditFallback ? { auditFallback: pageResult.auditFallback } : {}),
    };
  }
  save();
  emitProgress?.({
    phase: 'continuing',
    pageIndex: pageIdx + 1,
    pageTotal,
    retryReasonCode: null,
    ...(pageResult.auditFallback ? { auditFallbackCount: pageResult.auditFallback.pinnedCount || pageResult.auditFallback.count || 1 } : {}),
  });
}

// One reservation belongs to one worker. Failed persistence before dispatch
// never spends a call, and only provably unsent reservations can be rolled back.
function reservePageCall(attempt, page, { target, maxTokens, requestBytes }) {
  const { state, save, callBudget } = attempt;
  callBudget.assertAvailable();
  const entry = {
    page: page.index,
    ...(page.phase ? { phase: page.phase } : {}),
    target: target.provider + '/' + target.model,
    startedAt: new Date().toISOString(),
    maxTokens,
    requestBytes,
    usage: null,
  };
  state.calls.push(entry);
  try {
    save();
  } catch (error) {
    state.calls.pop();
    throw error;
  }
  return entry;
}

function releaseUnsentCall({ state, save }, entry) {
  const index = state.calls.indexOf(entry);
  if (!entry.phase && (index < 0 || index !== state.calls.length - 1)) {
    throw fail('CONTINUATION_PROGRESS_CHANGED', 'Unsent request reservation changed; retain usage and stop.');
  }
  if (index < 0) return;
  state.calls.splice(index, 1);
  try {
    save();
  } catch (error) {
    state.calls.splice(index, 0, entry);
    throw error;
  }
}

function createPageAccounting(attempt, page) {
  const pool = page.phase === 'map' ? attempt.pool : null;
  let inFlight = false;
  let reservation = null;
  let completedCall = null;
  function release() {
    if (!inFlight) return;
    pool.active = Math.max(0, pool.active - 1);
    inFlight = false;
  }
  function beforeRequest(request) {
    release();
    if (pool?.exited) throw fail('ABORTED', 'continuation pool exited');
    reservation = null;
    reservation = reservePageCall(attempt, page, request);
    if (pool) {
      pool.active++;
      inFlight = true;
    }
  }
  function afterRequest({ usage, completed, errorCode, requestStarted }) {
    const entry = reservation;
    reservation = null;
    if (!entry || pool?.exited) return release();
    if (requestStarted === false) {
      release();
      return releaseUnsentCall(attempt, entry);
    }
    Object.assign(entry, { endedAt: new Date().toISOString(), usage, completed, errorCode });
    if (completed) completedCall = entry;
    else release();
    attempt.save();
  }
  return { beforeRequest, afterRequest, release, getCompletedCall: () => completedCall };
}

function createPageProgress(attempt, page, accounting) {
  const { emitProgress, maxAttempts, primaryModelLabel } = attempt;
  const { pageIndex, pageTotal, poolControl } = page;
  const report = (info, limited = false) =>
    emitProgress?.({
      phase: 'continuing',
      pageIndex,
      pageTotal,
      ...info,
      ...(poolControl
        ? {
            concurrency: poolControl.effectiveConcurrency,
            activeWorkers: poolControl.activeWorkers,
            rateLimited: poolControl.rateLimited || limited,
          }
        : limited
          ? { rateLimited: true }
          : {}),
    });
  report({
    attempt: 1,
    maxAttempts,
    retryReasonCode: null,
    chunks: 0,
    textChars: 0,
    reasoningChars: 0,
    firstChunkMs: null,
    idleMs: 0,
    model: primaryModelLabel,
  });
  function onAttemptError(error) {
    accounting.release();
    const retryReasonCode = normalizeRetryReasonCode(error);
    const limited = retryReasonCode === 'RATE_LIMITED' || (poolControl && isRateLimitError(error));
    if (limited) poolControl?.noteRateLimit();
    if (retryReasonCode) report({ retryReasonCode }, limited);
  }
  function onProgress({ attempt, maxAttempts, chunks, textChars, reasoningChars, firstChunkMs, idleMs, model }) {
    report({ attempt, maxAttempts, chunks, textChars, reasoningChars, firstChunkMs, idleMs, model });
  }
  return { onAttemptError, onProgress: emitProgress ? onProgress : undefined };
}

function estimateReduceReserve(attempt, page) {
  const { state, pageLimit, policy, memoryLimit } = attempt;
  if (state.mode !== 'map-reduce' || state.reduced === true) return 0;
  if (page.phase === 'reduce' || state.next >= state.segments.length) {
    const totalGroups = packReduceGroups(state.pageNotes, pageLimit).length;
    return Math.max(0, totalGroups - (state.reduceNext ?? 0) - 1);
  }
  const existing = [...(Array.isArray(state.pageNotes) ? state.pageNotes : [])];
  if (state.completedMapPages && typeof state.completedMapPages === 'object') {
    for (const entry of Object.values(state.completedMapPages)) {
      if (typeof entry?.rawText === 'string' && entry.rawText.trim()) existing.push(entry.rawText);
    }
  }
  let maxNoteBytes = Math.max(256, policy?.continuationMemoryBytes ?? 0, memoryLimit ?? 0);
  for (const n of existing) {
    const b = bytes(n);
    if (b > maxNoteBytes) maxNoteBytes = b;
  }
  const remainingCount = Math.max(0, state.segments.length - existing.length);
  const placeholder = remainingCount > 0 ? 'x'.repeat(maxNoteBytes) : '';
  const allNotes = [...existing, ...Array.from({ length: remainingCount }, () => placeholder)];
  return packReduceGroups(allNotes, pageLimit).length;
}

async function summarizePage(attempt, page) {
  const {
    ctx,
    summaryActivity,
    agent,
    policy,
    capacity,
    chain,
    instruction,
    effortOption,
    progressThrottleMs,
    callBudget,
    makeOnRejected,
    makeReconstructor,
    continuationFallbackEligibility,
    makeExhaustionFallback,
    validate,
  } = attempt;
  const { signal, input, isFinalPage, poolControl } = page;
  const accounting = createPageAccounting(attempt, page);
  const progress = createPageProgress(attempt, page, accounting);
  let optionalRetryReserved = false;
  const releaseOptionalRetry = () => {
    if (!optionalRetryReserved) return;
    optionalRetryReserved = false;
    callBudget.releaseOptionalRetry?.();
  };
  const summarize = (stripImagesForSummary) =>
    summarizeWithChain({
      ctx,
      summaryActivity,
      agent,
      chain,
      input,
      signal,
      options: {
        instruction,
        outputFormat: 'continuation',
        preservePrefixCache: false,
        isolatedTranscript: true,
        singleTarget: true,
        extraGenerationBudget: { used: 0, max: 1 },
        ...(stripImagesForSummary ? { stripImagesForSummary: true } : {}),
        maxTokens: Math.min(policy.maxTokens, 8192),
        timeoutMs: policy.summaryTimeoutMs,
        retryCount: policy.summaryRetryCount,
        retryDelayMs: policy.summaryRetryDelayMs,
        language: policy.language,
        capacity,
        ...effortOption,
        ...(progressThrottleMs === undefined ? {} : { progressThrottleMs }),
        beforeRetryDelay: (meta) => {
          if (meta?.optionalSemanticRetry === true) {
            const reduceReserve = estimateReduceReserve(attempt, page);
            if (!callBudget.tryReserveOptionalRetry({ phase: page.phase, reduceReserve })) {
              throw Object.assign(fail('CONTINUATION_CALL_BUDGET', 'Optional semantic retry declined to preserve remaining continuation page budget.'), {
                optionalRetryDeclined: true,
              });
            }
            optionalRetryReserved = true;
            return;
          }
          if (!poolControl || (attempt.pool.active === 0 && poolControl.activeWorkers <= 1)) callBudget.assertAvailable();
        },
        ...progress,
        beforeRequest: (request) => {
          releaseOptionalRetry();
          return accounting.beforeRequest(request);
        },
        afterRequest: accounting.afterRequest,
        onRejected: makeOnRejected(),
        reconstruct: makeReconstructor(),
        auditFallbackEligibility: continuationFallbackEligibility,
        onExhaustionFallback: makeExhaustionFallback({ isFinalPage }),
        validate: (result) => validate(result, { isFinalPage, allowTier2Retry: true }),
      },
    });
  try {
    const result = await summarizeWithImageRetry(summarize, inspectMessagesImages(input?.messages).imageCount > 0);
    if (poolControl) {
      attempt.signal?.throwIfAborted();
      persistMapPage(attempt, page.index, result, accounting.getCompletedCall());
    }
    return result;
  } catch (error) {
    if (poolControl && isRateLimitError(error)) poolControl.noteRateLimit();
    throw error;
  } finally {
    releaseOptionalRetry();
    accounting.release();
  }
}

async function runMapPage(map, index, signal, poolControl) {
  signal.throwIfAborted();
  map.callBudget.assertAvailable();
  const input = map.mapRequestFor(map.segmentText(map.state.segments[index]), index);
  return summarizePage(map, {
    phase: 'map',
    index,
    signal,
    input,
    poolControl,
    isFinalPage: false,
    pageIndex: index + 1,
    pageTotal: map.pageTotal,
  });
}

function updateReduceFallback(state, last) {
  if (last.auditFallback) state.reduceFallback = last.auditFallback;
  else delete state.reduceFallback;
}

async function runReduceGroups(attempt) {
  const { signal, pageLimit, hash, state, save, invalid, verifiedReduceGroups, emitProgress, decorateFailure } = attempt;
  if (state.reduced) return state.last;
  const pageTotal = state.segments.length;
  let last = state.last;
  // Pack per-page notes into bounded reduce groups (1 single Reduce call in the normal case).
  const reduceGroups = verifiedReduceGroups ?? packReduceGroups(state.pageNotes, pageLimit);

  const reduceStart = state.reduceNext ?? 0;
  if (reduceStart > 0 && (reduceGroups.length === 0 || reduceStart >= reduceGroups.length)) {
    throw invalid();
  }
  for (let i = 0; i < reduceStart; i += 1) {
    if (state.reduceGroupHashes?.[i] !== hash(reduceGroups[i])) {
      throw invalid();
    }
  }
  const reduceHashes = Array.isArray(state.reduceGroupHashes) ? [...state.reduceGroupHashes] : [];
  let mergedMemory = reduceStart > 0 ? state.reduceMemory : '';
  for (let gIdx = reduceStart; gIdx < reduceGroups.length; gIdx += 1) {
    signal?.throwIfAborted?.();
    const isFinalReduce = gIdx === reduceGroups.length - 1;
    try {
      last = await summarizeReduceGroup(attempt, { reduceGroups, gIdx, mergedMemory, pageTotal });
      mergedMemory = last.rawText;
      reduceHashes.push(hash(reduceGroups[gIdx]));
      state.reduceNext = gIdx + 1;
      state.reduceMemory = mergedMemory;
      state.reduceGroupHashes = reduceHashes;
      if (!isFinalReduce) {
        updateReduceFallback(state, last);
        save();
      }
    } catch (error) {
      throw decorateFailure(error);
    }
  }
  state.memory = last.rawText;
  state.last = {
    rawText: last.rawText,
    summary: last.summary,
    provider: last.provider,
    model: last.model,
    maxTokens: last.maxTokens,
    language: last.language,
    usage: last.usage,
    reconstruction: last.reconstruction,
    ...(last.auditFallback ? { auditFallback: last.auditFallback } : {}),
    ...(last.pinnedRulesBlock ? { pinnedRulesBlock: last.pinnedRulesBlock } : {}),
  };
  state.reduced = true;
  delete state.reduceFallback;
  save();
  emitProgress?.({
    phase: 'continuing',
    pageIndex: pageTotal,
    pageTotal,
    retryReasonCode: null,
  });
  return last;
}

function summarizeReduceGroup(attempt, { reduceGroups, gIdx, mergedMemory, pageTotal }) {
  attempt.callBudget.assertAvailable();
  return summarizePage(attempt, {
    phase: 'reduce',
    index: pageTotal,
    signal: attempt.signal,
    pageIndex: pageTotal,
    pageTotal,
    input: attempt.requestFor(stripPinnedSourceRules(reduceGroups[gIdx]), mergedMemory),
    isFinalPage: gIdx === reduceGroups.length - 1,
  });
}

async function summarizeWithImageRetry(summarizePage, hasImages) {
  try {
    return await summarizePage(false);
  } catch (error) {
    if (
      !isImageOffloadRequiredError(error) &&
      !isUpstreamMultimodal400Error(error) &&
      !(hasImages && isUnsupportedImageInputError(error, { inputHasUnstrippedImages: true }))
    )
      throw error;
    return summarizePage(true);
  }
}

async function runSequentialPages(attempt) {
  const { signal, policy, requestFor, hash, state, save, segmentText, callBudget, emitProgress, decorateFailure } = attempt;
  let last = state.last;
  for (let index = state.next; index < state.segments.length; index++) {
    signal?.throwIfAborted?.();
    const pageIndex = index + 1;
    const pageTotal = state.segments.length;
    try {
      callBudget.assertAvailable();
      last = await summarizePage(attempt, {
        index,
        pageIndex,
        pageTotal,
        signal,
        isFinalPage: pageIndex === pageTotal,
        input: requestFor(segmentText(state.segments[index]), state.memory),
      });
    } catch (error) {
      const overflow = error.failures?.length && error.failures.every((x) => x.code === 'CONTEXT_WINDOW_EXCEEDED');
      const text = segmentText(state.segments[index]);
      if (overflow && bytes(text) > 2048 && state.segments.length < policy.maxSummaryChunks) {
        const [first] = takeUtf8(text, Math.floor(bytes(text) / 2));
        const old = state.segments[index],
          middle = old.start + first.length;
        state.segments.splice(index, 1, { ...old, end: middle }, { ...old, start: middle });
        save();
        index--;
        continue;
      }
      throw decorateFailure(error);
    }
    state.memory = last.rawText;
    state.last = {
      rawText: last.rawText,
      summary: last.summary,
      provider: last.provider,
      model: last.model,
      maxTokens: last.maxTokens,
      language: last.language,
      usage: last.usage,
      reconstruction: last.reconstruction,
      ...(last.auditFallback ? { auditFallback: last.auditFallback } : {}),
      ...(last.pinnedRulesBlock ? { pinnedRulesBlock: last.pinnedRulesBlock } : {}),
    };
    state.next = index + 1;
    const seqCallIdx = state.calls.findLastIndex((c) => c && c.page === index && c.completed === true);
    const text = segmentText(state.segments[index]);
    state.receipts.push({
      page: index,
      sourceBytes: bytes(text),
      sourceSha256: hash(text),
      memoryBytes: bytes(state.memory),
      callCount: seqCallIdx >= 0 ? seqCallIdx + 1 : state.calls.length,
    });
    save();
    emitProgress?.({
      phase: 'continuing',
      pageIndex,
      pageTotal,
      retryReasonCode: null,
      ...(last.auditFallback ? { auditFallbackCount: last.auditFallback.pinnedCount || last.auditFallback.count || 1 } : {}),
    });
  }
  return last;
}

function selectReinjectionCandidates(reinject, maxReinjectBytes) {
  if (!reinject.files.length) return [];
  const fullActiveFiles = reinject.text;
  const shrunkReinject = selectActiveWorkspaceFiles(reinject, {
    maxFiles: Math.min(2, reinject.files.length),
    maxBytes: Math.min(8192, Math.floor(maxReinjectBytes / 3)),
  });
  const shrunkActiveFiles = shrunkReinject.text;
  const activeCandidates = [{ text: fullActiveFiles, files: reinject.files.length, bytes: reinject.totalBytes }];
  if (shrunkActiveFiles && shrunkActiveFiles !== fullActiveFiles) {
    activeCandidates.push({
      text: shrunkActiveFiles,
      files: shrunkReinject.files.length,
      bytes: shrunkReinject.totalBytes,
    });
  }
  return activeCandidates;
}

function collectContinuationParents(session, seqs, compactionId) {
  const bareCid = (raw) =>
    typeof raw === 'string'
      ? raw
          .trim()
          .replace(/\s+\(seq\s+\d+-\d+\)$/, '')
          .trim()
      : '';
  const parentsSet = new Set();
  const pushParent = (raw) => {
    const clean = bareCid(raw);
    if (clean && clean !== compactionId) parentsSet.add(clean);
  };
  for (const seq of seqs) {
    const src = session.deriveEventMessage(session.eventAt(seq))?.source;
    if (!src || typeof src !== 'object' || src.kind !== 'compact-checkpoint') continue;
    pushParent(src.compactionId);
    pushParent(src.archive?.compactionId);
    for (const list of [src.continuation?.parents, src.archive?.childIds, src.childIds, src.childArchiveIds]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) pushParent(item);
    }
  }
  return [...parentsSet];
}

function selectContinuationArchive(attempt, archivedFiles, pinnedRulesBlock) {
  const {
    session,
    seqs,
    policy,
    compactionId,
    progress,
    delegatedTask,
    preserved,
    workReport,
    state,
    fitsContinuationCandidate,
  } = attempt;
  const childIds = collectChildArchiveIds(session, seqs);
  const baseArchiveMeta = {
    ...(Array.isArray(seqs) && seqs.length > 0 && Number.isInteger(seqs[0]) && Number.isInteger(seqs.at(-1))
      ? { startSeq: seqs[0], endSeq: seqs.at(-1) }
      : {}),
  };
  const archiveCandidates = [
    {
      ...baseArchiveMeta,
      ...(archivedFiles.length > 0 ? { files: archivedFiles } : {}),
      ...(childIds.length > 0 ? { childIds } : {}),
    },
    ...(archivedFiles.length > 0 && childIds.length > 0 ? [{ ...baseArchiveMeta, childIds }] : []),
    ...(archivedFiles.length > 0 ? [{ ...baseArchiveMeta, files: archivedFiles }] : []),
    baseArchiveMeta,
  ];
  let archiveMeta = archiveCandidates[0];
  let diskLiveness = '';
  if (policy.diskLivenessCheck !== false) {
    const diskProbe = probeDiskLiveness({
      session,
      shadowedSeqs: seqs,
      archivedFiles,
      summaryText: state.memory,
    });
    const candidates = [
      renderDiskLivenessNotice(diskProbe),
      renderDiskLivenessNotice(diskProbe, { includeModified: false }),
    ].filter(Boolean);
    for (const candidateNotice of candidates) {
      const candidateText = renderContinuation(
        state.memory,
        preserved,
        compactionId,
        workReport,
        progress,
        candidateNotice,
        '',
        pinnedRulesBlock,
        archiveMeta,
        delegatedTask,
      );
      if (!fitsContinuationCandidate(candidateText)) continue;
      diskLiveness = candidateNotice;
      break;
    }
  }
  let text = renderContinuation(
    state.memory,
    preserved,
    compactionId,
    workReport,
    progress,
    diskLiveness,
    '',
    pinnedRulesBlock,
    archiveMeta,
    delegatedTask,
  );
  if (!fitsContinuationCandidate(text)) {
    for (let i = 1; i < archiveCandidates.length; i += 1) {
      const candidateMeta = archiveCandidates[i];
      const candidateText = renderContinuation(
        state.memory,
        preserved,
        compactionId,
        workReport,
        progress,
        diskLiveness,
        '',
        pinnedRulesBlock,
        candidateMeta,
        delegatedTask,
      );
      archiveMeta = candidateMeta;
      text = candidateText;
      if (fitsContinuationCandidate(candidateText)) break;
    }
  }
  return { archiveMeta, diskLiveness, text };
}

function selectContinuationWorkspace(attempt, archivedFiles, pinnedRulesBlock, archive) {
  const {
    session,
    seqs,
    policy,
    capacity,
    budgetSpec,
    compactionId,
    progress,
    delegatedTask,
    preserved,
    workReport,
    state,
    fitsContinuationCandidate,
  } = attempt;
  const { archiveMeta, diskLiveness } = archive;
  let text = archive.text;
  let reinjectFiles = 0;
  let reinjectBytes = 0;
  let effectiveReinjectMaxBytes = 0;
  const workspaceOverrides =
    policy?.postCompactReinjectWorkspaceOverrides &&
    typeof policy.postCompactReinjectWorkspaceOverrides === 'object' &&
    !Array.isArray(policy.postCompactReinjectWorkspaceOverrides)
      ? policy.postCompactReinjectWorkspaceOverrides
      : null;
  if (
    resolveWorkspaceReinjectEnabled({
      session,
      enabled: (policy?.postCompactReinjectEnabled ?? DEFAULT_CONFIG.postCompactReinjectEnabled) !== false,
      workspaceOverrides,
    })
  ) {
    // Prefer the receiving session's resolved budget, which can differ from
    // the summarizer's context window. Direct callers use resolved capacity.
    const targetCapacity = capacity?.targets?.[0];
    const reinjectSpec =
      budgetSpec ??
      (Number.isFinite(targetCapacity?.window)
        ? resolveCompactSpec(policy, targetCapacity.window, targetCapacity.output ?? policy.maxTokens)
        : null);
    const {
      maxFiles: maxReinjectFiles,
      maxBytes: maxReinjectBytes,
      maxFileBytes: maxReinjectFileBytes,
    } = resolveAdaptiveReinjectLimits({ policy, spec: reinjectSpec });
    effectiveReinjectMaxBytes = maxReinjectBytes;
    const reinject = collectActiveWorkspaceFiles({
      session,
      shadowedSeqs: seqs,
      archivedFiles,
      maxFiles: maxReinjectFiles,
      maxBytes: maxReinjectBytes,
      maxFileBytes: maxReinjectFileBytes,
      excludeGlobs: policy.postCompactReinjectExcludeGlobs ?? [],
      workspaceOverrides,
    });
    const activeCandidates = selectReinjectionCandidates(reinject, maxReinjectBytes);
    for (const candidateActive of activeCandidates) {
      if (!candidateActive.text) continue;
      const candidateText = renderContinuation(
        state.memory,
        preserved,
        compactionId,
        workReport,
        progress,
        diskLiveness,
        candidateActive.text,
        pinnedRulesBlock,
        archiveMeta,
        delegatedTask,
      );
      if (fitsContinuationCandidate(candidateText)) {
        text = candidateText;
        reinjectFiles = candidateActive.files;
        reinjectBytes = candidateActive.bytes;
        break;
      }
    }
  }
  return { text, reinjectFiles, reinjectBytes, effectiveReinjectMaxBytes };
}

function buildContinuationResult(attempt) {
  const {
    session,
    seqs,
    compactionId,
    selection,
    progress,
    delegatedTask,
    originals,
    preserved,
    maxBytes,
    workReport,
    progressKey,
    state,
    priorKeys,
    historicalCalls,
    resumedPages,
    callsBefore,
    last,
  } = attempt;
  if (!last) throw fail('CONTINUATION_EMPTY', 'No source messages available for continuation.');
  if (attempt?.auditEnabled !== false && attempt?.policy?.auditEnabled !== false) {
    const finalProgress = validateProgressFacts(state.memory, collectProgressFacts(session, seqs));
    if (!finalProgress.ok) {
      attempt?.ctx?.logger?.warn?.(`[compaction-weave] continuation final progress advisory ${compactionId} (${finalProgress.code}): ${finalProgress.message}; continuing without blocking`);
    }
  }
  const archivedFiles = collectArchivedFiles(session, seqs);
  const rawPinned = typeof last.pinnedRulesBlock === 'string' ? last.pinnedRulesBlock.trim() : '';
  const pinnedRulesBlock = /priority\s*=\s*["']verbatim-user-override["']/i.test(rawPinned) ? '' : rawPinned;
  if (pinnedRulesBlock && resumedPages > 0) {
    attempt.emitProgress?.({
      phase: 'continuing',
      pageIndex: state.segments.length,
      pageTotal: state.segments.length,
      auditFallbackCount: last.auditFallback?.pinnedCount || last.auditFallback?.count || 1,
    });
  }
  const archive = selectContinuationArchive(attempt, archivedFiles, pinnedRulesBlock);
  const { archiveMeta } = archive;
  const { text, reinjectFiles, reinjectBytes, effectiveReinjectMaxBytes } = selectContinuationWorkspace(
    attempt,
    archivedFiles,
    pinnedRulesBlock,
    archive,
  );
  if (bytes(text) > maxBytes) throw fail('CONTINUATION_TOO_LARGE', 'Complete continuation exceeds its byte budget.');
  const lifetimeCalls = [...historicalCalls, ...state.calls];
  const parents = collectContinuationParents(session, seqs, compactionId);
  return {
    summarized: {
      ...last,
      ...(last.auditFallback ? { auditFallback: last.auditFallback } : {}),
      sourceMemory: {
        progressFacts: progressSourceRefs(progress),
        summaryScope: progress.scope,
        workReport: workReportRef(workReport),
        memorySources: memorySourceRefs(selection.active, session, selection.delegatedTask),
        memoryRequirements: memoryRequirements(originals),
        memoryDecisions: memoryDecisionsForSource(selection.decisions, session),
      },
      summary: [{ type: 'text', text: state.memory }],
      continuation: {
        version: 1,
        pages: state.receipts,
        parents,
        originalUserMessages: originals.length,
        residentRequirementMessages: preserved.length,
        checkpointBytes: bytes(text),
        progressKey,
        resumedPages,
        requestsThisAttempt: state.calls.length - callsBefore,
        totalRequests: lifetimeCalls.length,
        priorProgressKeys: priorKeys,
        unknownUsage: lifetimeCalls.filter((c) => !c.usage).length,
        requestUsage: lifetimeCalls,
      },
    },
    preserved,
    checkpointBlocks: [{ type: 'text', text }],
    reinject: { reinjectFiles, reinjectBytes, effectiveReinjectMaxBytes },
    rebuildWithoutOptionalTails: () => [
      {
        type: 'text',
        text: renderContinuation(
          state.memory,
          preserved,
          compactionId,
          workReport,
          progress,
          '',
          '',
          pinnedRulesBlock,
          archiveMeta,
          delegatedTask,
        ),
      },
    ],
  };
}
