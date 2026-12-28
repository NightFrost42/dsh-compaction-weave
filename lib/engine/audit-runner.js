// Validate cached session memory against the live source, surface and policy.
// Rebuild verbatim quotes and verify checkpoint size and archive coverage.
// This module neither calls the model nor commits a checkpoint. Use the supplied engine
// for checkpoint construction and diagnostics. Never import ../engine.js.

import {
  DEFAULT_CONFIG,
  resolvePreserveRecentQuota,
} from '../config.js';
import { stripPinnedSourceRules } from '../core/text-structure.js';
import { buildSessionMemoryCheckpoint } from './checkpoint-build.js';
import { computeSessionMemoryPolicyFingerprint, computeSessionMemorySourceHash, isCoveredSpanIntact } from '../session-memory.js';
import {
  buildSummarizationInput,
  preservedForSource,
  selectSessionMemory,
  validateSurfaceRegion,
} from '../region.js';
import { spanEntries } from '../history.js';
import { progressSourceRefs } from '../progress-facts.js';
import { collectWorkReport, workReportRef } from '../work-report.js';
import {
  deduplicateNotes,
  memoryDecisionsForSource,
  memoryRequirements,
  memorySourceRefs,
} from '../memory-policy.js';
import { traceStagePoint } from '../stage-trace.js';
import { approxTokens } from '../meter.js';
import {
  materializeUserMessageSection,
  validateCheckpointCoverage,
  validateSummaryStructure,
  validateUserMessageSection,
} from '../validate.js';
import {
  canonicalMessageBytes,
  nextCompactionId,
} from './shared.js';

function verifySessionMemoryReuseGates(
  engine,
  {
    session, coveredSeqs, preserved, policy,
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
 * such as SUMMARY_NOT_SMALLER. Allocates a compaction ID and records diagnostics.
 * The caller owns any live model retry, archive write and surface replacement.
 */
export function validateSessionMemoryReuse(engine, session, match, policy, options = {}) {
  if (!session || !match || !Array.isArray(match.coveredSeqs) || match.coveredSeqs.length === 0) {
    return null;
  }
  const coveredSeqs = [...match.coveredSeqs];
  if (!match.memory || typeof match.memory !== 'object') return null;
  // Persisted matches always carry both identities. Direct synchronous callers
  // may supply raw prose only. Bind that input to this validation's live span.
  const rawCandidate = Object.keys(match.memory).every(key => key === 'rawText' || key === 'language');
  const sourceHash = rawCandidate ? computeSessionMemorySourceHash(session, coveredSeqs) : match.memory.sourceHash;
  const resolvedBudgetSpec = engine._getBudgetSpec(session, options.budgetSpec);
  const expectedPolicyFp = computeSessionMemoryPolicyFingerprint(
    policy,
    resolvedBudgetSpec ? { spec: resolvedBudgetSpec } : undefined,
  );
  if ((!rawCandidate && match.memory.policyFingerprint !== expectedPolicyFp) ||
      !isCoveredSpanIntact(session, coveredSeqs, sourceHash)) {
    traceStagePoint('sessionMemoryReuse', { reason: 'scope-invalidated' });
    return null;
  }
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
  const quota = resolvePreserveRecentQuota({
    policy,
    spec: resolvedBudgetSpec,
    spanTokens: shadowedTokenCount,
    checkpointBudgetTokens: options.localCheckpointBudgetTokens,
  });
  const memorySelection = selectSessionMemory(session, coveredSeqs, {
    maxMessages: quota.maxMessages,
    maxTokens: quota.maxTokens,
    approxTokens,
    archiveEnabled: policy.archiveEnabled,
    ...(Number.isFinite(quota.maxBytes) ? { maxBytes: quota.maxBytes } : {}),
    ...(Number.isFinite(quota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: quota.maxSingleQuoteTokens } : {}),
    ...(Number.isFinite(quota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: quota.maxSingleQuoteBytes } : {}),
  });
  if (memorySelection.decisions.some((d) => d.reason === 'oldest-quote-evicted') && !policy.archiveEnabled) {
    traceStagePoint('sessionMemoryReuse', { reason: 'archive-required' });
    engine.log(
      'warn',
      'session memory reuse skipped (archive required for evicted quotes); falling back to live LLM summary',
    );
    return null;
  }

  const preserved = memorySelection.preserved;
  const language = match.memory.language ?? (policy.language === 'zh' ? 'zh' : 'en');
  const originalRawText = stripPinnedSourceRules(match.memory.rawText);
  const structure = validateSummaryStructure(originalRawText, { language });
  if (!structure.ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'structure-invalid', code: structure.code });
    engine.log('warn', `session memory reuse rejected (${structure.code}); falling back to live LLM summary`);
    return null;
  }
  const excerpts = memorySelection?.excerpts ?? [];
  const rawText = materializeUserMessageSection(deduplicateNotes(originalRawText, preserved), preserved, language, { format: structure.format, excerpts });
  const summaryBlocks = [{ type: 'text', text: rawText }];
  const compiled = validateSummaryStructure(rawText, { language, format: structure.format });
  if (!compiled.ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'structure-invalid', code: compiled.code });
    engine.log('warn', `session memory reuse rejected (${compiled.code}); falling back to live LLM summary`);
    return null;
  }
  const listed = validateUserMessageSection(compiled.userSectionBody, preserved, { userSectionNumber: compiled.userSectionNumber, excerpts });
  if (!listed.ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'user-section-invalid', code: listed.code });
    engine.log('warn', `session memory reuse rejected (${listed.code}); falling back to live LLM summary`);
    return null;
  }

  let lastReinjectMeasured = null;
  const { ok, blocks: checkpointBlocks, missingFiles: inheritedMissingFiles } = buildSessionMemoryCheckpoint(engine, {
    session, shadowedSeqs: coveredSeqs, policy, compactionId, summaryBlocks, summaryText: rawText,
    preserved, workReport: input.workReport, progress: progressSelection, shadowedTokenCount,
    shadowedCanonicalBytes, budgetSpec: resolvedBudgetSpec,
    localCheckpointBudgetTokens: options.localCheckpointBudgetTokens,
    onReinjectMeasured: info => { lastReinjectMeasured = info; },
  });
  if (!ok) {
    traceStagePoint('sessionMemoryReuse', { reason: 'missing-file-notice-not-smaller' });
    return null;
  }

  const verified = verifySessionMemoryReuseGates(engine, {
    session,
    coveredSeqs,
    preserved,
    policy,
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
