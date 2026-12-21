// Audit source constraints and validate fallback or cached candidates before commit.
// Heuristic fallback policy lives in ../audit-fallback.js. Hard conflicts still block reuse.
// This module neither calls the model nor commits a checkpoint. Use the supplied engine
// for checkpoint construction and diagnostics. Never import ../engine.js.

import {
  DEFAULT_CONFIG,
  resolveEffectivePreserveUserTokens,
  resolveMaxSingleQuoteTokens,
  resolvePreserveQuoteByteLimits,
} from '../config.js';
import { redactCredentials, safeErrorText } from '../redact.js';
import {
  buildSummarizationInput,
  collectArchivedFiles,
  collectChildArchiveIds,
  preservedForSource,
  selectSessionMemory,
  validateSurfaceRegion,
} from '../region.js';
import { spanEntries } from '../history.js';
import { progressSourceRefs, validateProgressFacts } from '../progress-facts.js';
import { collectWorkReport, workReportRef } from '../work-report.js';
import {
  deduplicateNotes,
  memoryDecisionsForSource,
  memoryRequirements,
  memorySourceRefs,
  retiredMemoryPresent,
} from '../memory-policy.js';
import { withReferencePolicy } from '../source-provenance.js';
import { traceStagePoint } from '../stage-trace.js';
import {
  buildValidatedReuseKey,
  checkCheckpointSizeReduction,
  computeSourceIdentityHash,
  evaluateCheckpointAuditGate,
  splitAuditFindings,
} from '../checkpoint-compile.js';
import { approxTokens } from '../meter.js';
import {
  detectCheckpointFormat,
  materializeUserMessageSection,
  validateCheckpointCoverage,
  validateSummaryStructure,
  validateUserMessageSection,
} from '../validate.js';
import { auditInstructionProvenance, summarizeProvenanceFailures } from '../audit.js';
import { auditMemorySelection, collectReferenceMessages } from '../constraint-scope.js';
import {
  MAX_AUDIT_FALLBACK_CONFLICTS,
  buildAuditFallbackPayloadDetailed,
  classifyBlockingAuditLost,
  diagnoseHeuristicFallbackVerdict,
} from '../audit-fallback.js';
import {
  canonicalMessageBytes,
  collectInheritedMissingFileAttachments,
  fitCheckpointWithMissingFiles,
  nextCompactionId,
} from './shared.js';

/** Classify lost findings under the supplied policy without logging or changing the session. */
export function splitAuditLost(_engine, lost, policy) {
  return splitAuditFindings(lost, policy);
}

/** Format a provenance verdict and base message as CONSTRAINT_LOST metadata without throwing. */
export function buildProvenanceError(_engine, provenanceSummary, baseMessage) {
  const message =
    `${baseMessage} (reason=provenance, kind=${provenanceSummary.provenanceKind}, ` +
    `line="${provenanceSummary.provenanceLine}")`;
  return {
    message,
    meta: {
      code: 'CONSTRAINT_LOST',
      constraintReason: 'provenance',
      provenanceLine: provenanceSummary.provenanceLine,
      provenanceKind: provenanceSummary.provenanceKind,
    },
  };
}

/**
 * Audit a candidate summary/checkpoint against source user constraints.
 * @param {object} engine
 * @param {object} session
 * @param {number[]} shadowedSeqs
 * @param {string} summaryTextValue
 * @param {string} compactionId
 * @param {Array} checkpointBlocks
 * @param {object} [policy]
 * @param {object} [options]
 * @returns {object} Constraint report. Logs findings without committing or requesting a summary.
 * @throws AUDIT_UNAVAILABLE when the source selection cannot be read.
 */
export function audit(engine, session, shadowedSeqs, summaryTextValue, compactionId, checkpointBlocks, policy = engine.config, options = {}) {
  return withReferencePolicy(policy ?? engine.config, () => {
    let selection;
    try {
      const effectiveBudgetSpec = engine._getBudgetSpec(session);
      const effectivePreserveTokens = resolveEffectivePreserveUserTokens({ policy, spec: effectiveBudgetSpec });
      const maxSingleQuoteTokens = resolveMaxSingleQuoteTokens({ policy, effectivePreserveTokens });
      selection = selectSessionMemory(session, shadowedSeqs, {
        approxTokens,
        maxMessages: policy?.preserveRecentMessages,
        maxTokens: effectivePreserveTokens,
        ...(Number.isFinite(maxSingleQuoteTokens) ? { maxSingleQuoteTokens } : {}),
        coverageMaxMessages: policy?.preserveRecentMessages,
        coverageMaxTokens: effectivePreserveTokens,
        ...(Number.isFinite(maxSingleQuoteTokens) ? { coverageMaxSingleQuoteTokens: maxSingleQuoteTokens } : {}),
        includeRecentDirectSpan: true,
      });
    } catch (error) {
      const failure = new Error(redactCredentials(`compaction: constraint audit could not read source messages: ${safeErrorText(error)}`));
      failure.code = 'AUDIT_UNAVAILABLE';
      failure.cause = error;
      throw failure;
    }

    const report = auditMemorySelection({
      selection,
      summaryText: summaryTextValue,
      checkpointText: Array.isArray(checkpointBlocks)
        ? checkpointBlocks.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
        : undefined,
      threshold: policy.auditCoverageThreshold,
      coverageScope: policy?.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope,
      includeAllConflicts: true,
      referenceMessages: options?.referenceMessages ?? (() => collectReferenceMessages(session, shadowedSeqs)),
    });

    const flips = report.lost.filter((item) => item.reason === 'polarity');
    if (report.lost.length > 0) {
      engine.log(
        'warn',
        `constraint audit ${compactionId}: ${report.lost.length}/${report.checked} source sentence(s) failed audit ` +
          `(${flips.length} polarity reversal(s), worst coverage ${report.worstCoverage}); ` +
          `seq=${report.lost[0].seq}, reason=${report.lost[0].reason}; source: ${JSON.stringify(redactCredentials(report.lost[0].line).slice(0, 120))}; ` +
          `candidate: ${JSON.stringify(redactCredentials(report.lost[0].candidate)?.slice(0, 120) ?? null)}`,
      );
    } else if (report.softCoverageCount > 0) {
      engine.log(
        'warn',
        `constraint audit ${compactionId}: ${report.softCoverageCount} out-of-window (${report.coverageScope}) ordinary coverage gap(s) allowed without blocking`,
      );
    } else if (report.checked > 0 && engine.config.debug) {
      engine.log('info', `constraint audit ${compactionId}: all ${report.checked} source sentence(s) preserved`);
    }
    return report;
  });
}

/**
 * Build the controlled heuristic-audit exhaustion fallback callback for a span.
 * @param {object} engine
 * @param {object} params
 * @returns {Function|null} Null under the block policy. The callback returns a validated candidate
 * or null on rejection. It may retain the original model output on the result, update progress
 * and log findings. Checkpoint construction and audit errors propagate to the caller.
 */
export function makeAuditExhaustionFallback(
  engine,
  {
    session, policy, compactionId, shadowedSeqs, shadowedTokenCount, shadowedCanonicalBytes,
    preserved, expectedUserMessages, memorySelection, progressSelection, referenceMessages,
    softenCoverageForFocus = false, auditSelection = null, preSummarySurfaceNodes = null,
    preSummaryReplaceGen = null, buildSpanCheckpoint, localCheckpointBudgetTokens = null,
  },
) {
  if ((policy?.auditExhaustionPolicy ?? DEFAULT_CONFIG.auditExhaustionPolicy) === 'block') return null;
  const eligibilityOpts = {
    auditBlockOnLoss: policy?.auditBlockOnLoss !== false,
    auditProvenanceBlock: policy?.auditProvenanceBlock !== false,
    softenCoverageForFocus,
  };
  const fallbackFn = ({ result, verdict, recordSkip } = {}) => {
    const skip = (skippedReason, blockingCount = 0) => {
      try { recordSkip?.({ skippedReason, blockingCount, maxConflicts: MAX_AUDIT_FALLBACK_CONFLICTS }); } catch {}
      return null;
    };
    const verdictDiag = diagnoseHeuristicFallbackVerdict(verdict, eligibilityOpts);
    if (!verdictDiag.eligible) return skip(verdictDiag.skippedReason, verdictDiag.blockingCount);

    const language = result?.language ?? (policy?.language === 'zh' ? 'zh' : 'en');
    if (!validateSummaryStructure(result?.rawText ?? '', { language, format: 'v2' }).ok) return skip('structure_invalid', verdictDiag.blockingCount);
    if (retiredMemoryPresent(result.rawText, memorySelection)) return skip('retired_memory', verdictDiag.blockingCount);

    result.modelRawOutput ??= result.summary;
    const rawText = materializeUserMessageSection(deduplicateNotes(result.rawText, preserved), preserved, language, { format: 'v2' });
    const summary = [{ type: 'text', text: rawText }];
    const compiled = validateSummaryStructure(rawText, { language, format: 'v2' });
    if (!compiled.ok || !validateUserMessageSection(compiled.userSectionBody, preserved, { userSectionNumber: compiled.userSectionNumber }).ok) {
      return skip('structure_invalid', verdictDiag.blockingCount);
    }

    const baseBlocks = buildSpanCheckpoint(summary, rawText, '', { suppressTelemetry: true });
    const provenance = auditInstructionProvenance({
      userMessages: memorySelection?.provenanceUserMessages ?? expectedUserMessages,
      retiredDecisions: memorySelection?.provenanceRetiredDecisions ?? memorySelection?.decisions,
      summaryText: rawText,
      referenceMessages,
    });
    if (provenance.length > 0 && summarizeProvenanceFailures(provenance).hardProvenance.length > 0) {
      return skip('hard_provenance', verdictDiag.blockingCount);
    }

    const baseAudit = auditSelection
      ? auditMemorySelection({
          selection: auditSelection, summaryText: rawText,
          checkpointText: baseBlocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n'),
          threshold: policy.auditCoverageThreshold,
          coverageScope: policy?.auditCoverageScope ?? DEFAULT_CONFIG.auditCoverageScope,
          includeAllConflicts: true, referenceMessages,
        })
      : engine._audit(session, shadowedSeqs, rawText, compactionId, baseBlocks, policy);
    const combinedLost = [...(baseAudit?.lost ?? [])];
    const seen = new Set(combinedLost.map((i) => `${i?.reason ?? ''}\0${i?.seq ?? ''}\0${i?.line ?? ''}`));
    for (const p of provenance) {
      const k = `${p?.reason ?? ''}\0${p?.seq ?? ''}\0${p?.line ?? ''}`;
      if (!seen.has(k)) { seen.add(k); combinedLost.push(p); }
    }

    const combinedSplit = splitAuditFindings(combinedLost, policy);
    if (combinedSplit.hardConflicts.length > 0) return skip('hard_conflict', combinedSplit.hardConflicts.length);
    const { polarity, hardProvenance, blockingLost } = classifyBlockingAuditLost(combinedLost, eligibilityOpts);
    if (hardProvenance.length > 0) return skip('hard_provenance', blockingLost.length);
    if (polarity.length > 0) return skip('hard_polarity', blockingLost.length);
    if (blockingLost.length === 0) return skip('ineligible_verdict', 0);
    if (blockingLost.length > MAX_AUDIT_FALLBACK_CONFLICTS) return skip('exceeds_max_conflicts', blockingLost.length);

    const built = buildAuditFallbackPayloadDetailed({ blockingLost, session, userMessages: expectedUserMessages, language });
    if (!built.ok) return skip(built.skippedReason, built.blockingCount);
    const payload = built.payload;

    let reinjectInfo = null;
    const blocks = buildSpanCheckpoint(summary, rawText, payload.pinnedRulesBlock, {
      suppressTelemetry: true,
      onReinjectMeasured: (info) => { reinjectInfo = info; },
    });
    if (!validateCheckpointCoverage(blocks, preserved, { expected: preserved }).ok) return skip('structure_invalid', blockingLost.length);
    const checkpointTokens = engine._estimateCheckpointTokens(blocks);
    const checkpointBytes = canonicalMessageBytes([{ role: 'user', content: blocks }]);
    const localBudget = Number.isFinite(localCheckpointBudgetTokens) && localCheckpointBudgetTokens > 0 ? Math.floor(localCheckpointBudgetTokens) : null;
    if (checkpointTokens >= shadowedTokenCount || checkpointBytes >= shadowedCanonicalBytes || (localBudget !== null && checkpointTokens > localBudget)) {
      return skip('not_smaller', blockingLost.length);
    }
    if (!validateProgressFacts(rawText, progressSelection).ok) return skip('progress_conflict', blockingLost.length);

    const curCount = engine.progressTracker?.snapshot?.(session?.id)?.auditFallbackCount ?? 0;
    engine._trackUpdate(session, { auditFallbackCount: curCount + (payload.auditFallback.pinnedCount || payload.auditFallback.count || 1) });
    engine.log('warn', `audit exhaustion fallback activated for ${compactionId} (codes=${payload.auditFallback.codes.join(',')}, seqs=${payload.auditFallback.seqs.join(',')}, pinned=${payload.auditFallback.pinnedCount}, bytes=${payload.auditFallback.bytes})`);

    return {
      ...result, rawText, summary, pinnedRulesBlock: payload.pinnedRulesBlock, pinnedRules: payload.pinnedRules, auditFallback: payload.auditFallback,
      _validated: {
        ...buildValidatedReuseKey({
          rawText,
          surfaceNodes: Array.isArray(preSummarySurfaceNodes) ? preSummarySurfaceNodes : null,
          replaceGeneration: preSummaryReplaceGen ?? 0,
          pinnedRulesBlock: payload.pinnedRulesBlock,
          format: detectCheckpointFormat(rawText) === 'v2' ? 'v2' : 'v1',
          sourceIdentityHash: computeSourceIdentityHash({ shadowedSeqs, preserved, memorySelection }),
          localCheckpointBudgetTokens: localBudget,
        }),
        blocks, reinjectInfo,
      },
    };
  };
  fallbackFn.eligibilityOpts = eligibilityOpts;
  fallbackFn.onSkipped = (m) => engine.log('warn', `audit exhaustion fallback skipped for ${compactionId} (reason=${m.skippedReason}, blocking=${m.blockingCount}, max=${m.maxConflicts})`);
  return fallbackFn;
}

function verifySessionMemoryReuseGates(
  engine,
  {
    session, coveredSeqs, rawText, preserved, expectedUserMessages, provenanceUserMessages,
    provenanceRetiredDecisions, referenceMessages, progressSelection, policy, compactionId,
    checkpointBlocks, shadowedTokenCount, shadowedCanonicalBytes, localCheckpointBudgetTokens = null,
  },
) {
  const reject = (traceData, logMsg) => {
    traceStagePoint('sessionMemoryReuse', traceData);
    engine.log('warn', `session memory reuse rejected (${logMsg}); falling back to live LLM summary`);
    return null;
  };
  const coverage = validateCheckpointCoverage(checkpointBlocks, preserved, { expected: preserved });
  if (!coverage.ok) return reject({ reason: 'coverage-invalid', code: coverage.code }, coverage.code);
  const checkpointTokens = engine._estimateCheckpointTokens(checkpointBlocks);
  const checkpointBytes = canonicalMessageBytes([{ role: 'user', content: checkpointBlocks }]);
  if (checkpointTokens >= shadowedTokenCount || checkpointBytes >= shadowedCanonicalBytes) {
    return reject({ reason: 'not-smaller', tokens: checkpointTokens, limit: shadowedTokenCount }, 'SUMMARY_NOT_SMALLER');
  }
  if (Number.isFinite(localCheckpointBudgetTokens) && localCheckpointBudgetTokens > 0 && checkpointTokens > Math.floor(localCheckpointBudgetTokens)) {
    return reject({ reason: 'exceeds-local-budget', checkpointTokens, localCheckpointBudgetTokens: Math.floor(localCheckpointBudgetTokens) }, `checkpoint ${checkpointTokens} > local target budget ${Math.floor(localCheckpointBudgetTokens)}`);
  }
  const progressVerdict = validateProgressFacts(rawText, progressSelection);
  if (!progressVerdict.ok) return reject({ reason: 'progress-conflict', code: progressVerdict.code }, progressVerdict.code);

  const provenance = auditInstructionProvenance({
    userMessages: provenanceUserMessages ?? expectedUserMessages,
    retiredDecisions: provenanceRetiredDecisions,
    summaryText: rawText,
    referenceMessages,
  });
  if (provenance.length > 0) {
    const p = summarizeProvenanceFailures(provenance);
    if (p.hardProvenance.length > 0 || policy.auditProvenanceBlock !== false) {
      return reject({ reason: 'provenance-rejected', kind: p.provenanceKind }, `provenance kind=${p.provenanceKind}`);
    }
    engine.log('warn', `session memory reuse soft provenance warning allowed by auditProvenanceBlock: false (kind=${p.provenanceKind})`);
  }
  let report;
  try { report = engine._audit(session, coveredSeqs, rawText, compactionId, checkpointBlocks, policy, { referenceMessages }); }
  catch (err) { return reject({ reason: 'audit-rejected', code: err?.code ?? 'AUDIT_ERROR' }, `audit error: ${err?.message ?? err}`); }

  const gate = evaluateCheckpointAuditGate({ auditReport: report, policy, session, softenCoverageForFocus: false, compactionId, log: (l, m) => engine.log(l, m) });
  if (!gate.ok) {
    if (gate.constraintReason === 'provenance') return reject({ reason: 'provenance-rejected', kind: gate.provenanceKind }, `audit provenance kind=${gate.provenanceKind}`);
    return reject({ reason: 'audit-rejected', code: gate.code }, gate.code === 'CONSTRAINT_POLARITY_LOST' ? 'CONSTRAINT_POLARITY_LOST' : `CONSTRAINT_LOST seq=${gate.constraintSeq}`);
  }
  let archiveEntries = [];
  if (policy.archiveEnabled) {
    try { archiveEntries = spanEntries(session, coveredSeqs); }
    catch (err) { return reject({ reason: 'archive-rejected' }, `archive entries error: ${err?.message ?? err}`); }
    const selected = archiveEntries.filter((e) => e?.snapshot?.scope === 'selected');
    if (selected.length !== coveredSeqs.length || selected.some((e, i) => e.seq !== coveredSeqs[i])) {
      return reject({ reason: 'archive-rejected' }, 'archive span mismatch');
    }
  }
  return { archiveEntries };
}

/**
 * Validate a cached session-memory entry against foreground gates before zero-LLM commit.
 * @param {object} engine
 * @param {object} session
 * @param {object} match
 * @param {object} policy
 * @param {object} [options={}]
 * @returns {object|null} An uncommitted checkpoint with archive entries, or null on a gate failure
 * such as SUMMARY_NOT_SMALLER or CONSTRAINT_LOST. Allocates a compaction ID and records diagnostics.
 * The caller owns any live model retry, archive write and surface replacement.
 */
export function validateSessionMemoryReuse(engine, session, match, policy, options = {}) {
  if (!session || !match || !Array.isArray(match.coveredSeqs) || match.coveredSeqs.length === 0) {
    return null;
  }
  const coveredSeqs = [...match.coveredSeqs];
  try {
    validateSurfaceRegion(session, coveredSeqs[0], coveredSeqs.at(-1));
  } catch (err) {
    traceStagePoint('sessionMemoryReuse', { reason: 'invalid-region' });
    engine.log(
      'warn',
      `session memory reuse skipped (invalid surface region: ${err?.message ?? err}); falling back to live LLM summary`,
    );
    return null;
  }

  const compactionId = nextCompactionId();
  const shadowedTokenCount = engine._shadowedTokens(session, coveredSeqs);
  const shadowedCanonicalBytes = canonicalMessageBytes(
    coveredSeqs.map((seq) => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean),
  );
  const shadowedTokenPrecision = engine._lastPrecision?.get(session) ?? 'unknown';
  const input = buildSummarizationInput(session, coveredSeqs, { preservePrefixCache: false, policy });
  const progressSelection = input.progress;
  const resolvedBudgetSpec = engine._getBudgetSpec(session, options.budgetSpec);
  const effectivePreserveTokens = resolveEffectivePreserveUserTokens({ policy, spec: resolvedBudgetSpec });
  const maxSingleQuoteTokens = resolveMaxSingleQuoteTokens({ policy, effectivePreserveTokens });
  const { maxBytes: preserveMaxBytes, maxSingleQuoteBytes } = resolvePreserveQuoteByteLimits({ policy, effectivePreserveTokens });
  const memorySelection = selectSessionMemory(session, coveredSeqs, {
    maxMessages: policy.preserveRecentMessages, maxTokens: effectivePreserveTokens, approxTokens,
    ...(Number.isFinite(preserveMaxBytes) ? { maxBytes: preserveMaxBytes } : {}),
    ...(Number.isFinite(maxSingleQuoteTokens) ? { maxSingleQuoteTokens } : {}),
    ...(Number.isFinite(maxSingleQuoteBytes) ? { maxSingleQuoteBytes } : {}),
  });
  if (memorySelection.decisions.some((d) => d.reason === 'oldest-quote-evicted') && !policy.archiveEnabled) {
    traceStagePoint('sessionMemoryReuse', { reason: 'archive-required' });
    engine.log(
      'warn',
      'session memory reuse skipped (archive required for evicted quotes); falling back to live LLM summary',
    );
    return null;
  }

  const expectedUserMessages = [...memorySelection.active, ...memorySelection.retained];
  let cachedReuseReferences;
  const referenceMessages = () => (cachedReuseReferences ??= collectReferenceMessages(session, coveredSeqs));
  const preserved = memorySelection.preserved;
  const archivedFiles = collectArchivedFiles(session, coveredSeqs);
  const historyToolsOk = engine.historyToolsAvailableFor?.(session) ?? Boolean(engine.historyToolsAvailable);
  const childArchiveIds = policy.archiveEnabled && historyToolsOk
    ? collectChildArchiveIds(session, coveredSeqs)
    : [];

  const language = match.memory.language ?? (policy.language === 'zh' ? 'zh' : 'en');
  const originalRawText = match.memory.rawText;
  const structure = validateSummaryStructure(originalRawText, { language });
  if (!structure.ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'structure-invalid', code: structure.code });
    engine.log('warn', `session memory reuse rejected (${structure.code}); falling back to live LLM summary`);
    return null;
  }
  const retired = retiredMemoryPresent(originalRawText, memorySelection);
  if (retired) {
    traceStagePoint('sessionMemoryReuse', { reason: 'retired-memory', seq: retired.seq });
    engine.log(
      'warn',
      `session memory reuse rejected (RETIRED_MEMORY_REINTRODUCED seq=${retired.seq}); falling back to live LLM summary`,
    );
    return null;
  }
  const rawText = materializeUserMessageSection(deduplicateNotes(originalRawText, preserved), preserved, language, { format: structure.format });
  const summaryBlocks = [{ type: 'text', text: rawText }];
  const compiled = validateSummaryStructure(rawText, { language, format: structure.format });
  if (!compiled.ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'structure-invalid', code: compiled.code });
    engine.log('warn', `session memory reuse rejected (${compiled.code}); falling back to live LLM summary`);
    return null;
  }
  const listed = validateUserMessageSection(compiled.userSectionBody, preserved, { userSectionNumber: compiled.userSectionNumber });
  if (!listed.ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'user-section-invalid', code: listed.code });
    engine.log('warn', `session memory reuse rejected (${listed.code}); falling back to live LLM summary`);
    return null;
  }

  const inheritedMissingFiles = collectInheritedMissingFileAttachments(session, coveredSeqs);
  let lastReinjectMeasured = null;
  let checkpointBlocks = engine._buildSpanCheckpointWithMetadata({
    session,
    shadowedSeqs: coveredSeqs,
    policy,
    compactionId,
    summaryBlocks,
    summaryText: rawText,
    preserved,
    workReport: input.workReport,
    progress: progressSelection,
    shadowedTokenCount,
    shadowedCanonicalBytes,
    archivedFiles,
    childArchiveIds,
    budgetSpec: engine._getBudgetSpec(session, options.budgetSpec),
    suppressTelemetry: true,
    onReinjectMeasured: (info) => { lastReinjectMeasured = info; },
    ...(inheritedMissingFiles.length > 0 ? { missingFileAttachments: inheritedMissingFiles } : {}),
    ...(Number.isFinite(options?.localCheckpointBudgetTokens) && options.localCheckpointBudgetTokens > 0
      ? { localCheckpointBudgetTokens: options.localCheckpointBudgetTokens }
      : {}),
  });
  if (inheritedMissingFiles.length > 0) {
    const fitRes = fitCheckpointWithMissingFiles({
      blocks: checkpointBlocks,
      missingFiles: inheritedMissingFiles,
      isFit: (candidateBlocks) =>
        checkCheckpointSizeReduction({
          blocks: candidateBlocks,
          rawText,
          shadowedTokenCount,
          shadowedCanonicalBytes,
          estimateTokens: (b) => engine._estimateCheckpointTokens(b),
          localCheckpointBudgetTokens: options?.localCheckpointBudgetTokens ?? null,
        }),
      rebuildTrimmed: ({ compact }) =>
        engine._buildSpanCheckpointWithMetadata({
          session,
          shadowedSeqs: coveredSeqs,
          policy,
          compactionId,
          summaryBlocks,
          summaryText: rawText,
          preserved,
          workReport: input.workReport,
          progress: progressSelection,
          shadowedTokenCount,
          shadowedCanonicalBytes,
          archivedFiles,
          childArchiveIds,
          budgetSpec: engine._getBudgetSpec(session, options.budgetSpec),
          suppressTelemetry: true,
          skipReinject: true,
          skipDiskLiveness: true,
          missingFileAttachments: inheritedMissingFiles,
          missingNoticeCompact: compact,
          ...(Number.isFinite(options?.localCheckpointBudgetTokens) && options.localCheckpointBudgetTokens > 0
            ? { localCheckpointBudgetTokens: options.localCheckpointBudgetTokens }
            : {}),
        }),
    });
    if (!fitRes.ok) {
      traceStagePoint('sessionMemoryReuse', { reason: 'missing-file-notice-not-smaller' });
      return null;
    }
    checkpointBlocks = fitRes.blocks;
  }

  const verified = verifySessionMemoryReuseGates(engine, {
    session,
    coveredSeqs,
    rawText,
    preserved,
    expectedUserMessages,
    provenanceUserMessages: memorySelection?.provenanceUserMessages ?? expectedUserMessages,
    provenanceRetiredDecisions: memorySelection?.provenanceRetiredDecisions ?? memorySelection?.decisions,
    referenceMessages,
    progressSelection,
    policy,
    compactionId,
    checkpointBlocks,
    shadowedTokenCount,
    shadowedCanonicalBytes,
    localCheckpointBudgetTokens: options?.localCheckpointBudgetTokens ?? null,
  });
  if (!verified) return null;

  const workReport = collectWorkReport(session, coveredSeqs);
  const sourceMemory = {
    progressFacts: progressSourceRefs(progressSelection),
    summaryScope: progressSelection?.scope,
    workReport: workReportRef(workReport),
    memoryRequirements: preservedForSource(memoryRequirements(memorySelection.active)) ?? [],
    memorySources: memorySourceRefs(memorySelection.active, session, memorySelection.delegatedTask),
    memoryDecisions: memoryDecisionsForSource(memorySelection.decisions, session),
  };

  const summarized = {
    summary: summaryBlocks,
    rawText,
    modelRawOutput: [{ type: 'text', text: originalRawText }],
    provider: match.memory.provider ?? 'session-memory',
    model: match.memory.model ?? 'cached',
    maxTokens: options.maxTokens ?? policy.maxTokens ?? DEFAULT_CONFIG.maxTokens,
    language,
    usage: match.memory.usage ?? null,
    fromSessionMemory: true,
    sessionMemoryMode: match.mode,
  };

  return {
    compactionId,
    shadowedSeqs: coveredSeqs,
    shadowedTokenCount,
    shadowedTokenPrecision,
    summarized,
    preserved,
    checkpointBlocks,
    memorySelection,
    progressSelection,
    sourceMemory,
    archiveEntries: verified.archiveEntries,
    archivePath: null,
    archivePending: true,
    fromSessionMemory: true,
    sessionMemoryMode: match.mode,
    reinjectMeasurement: lastReinjectMeasured,
    ...(inheritedMissingFiles.length > 0 ? { missingFileAttachments: inheritedMissingFiles } : {}),
  };
}
