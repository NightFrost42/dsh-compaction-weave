// Assemble checkpoint candidates for live spans, parallel generation and session memory reuse.
// Optional metadata competes for space under both token and byte limits. The caller must
// validate the final candidate before committing, including the bare fallback.
// Use the supplied engine for measurement and telemetry. Never import ../engine.js.

import { Buffer } from 'node:buffer';
import { checkCheckpointSizeReduction } from '../checkpoint-compile.js';
import { DEFAULT_CONFIG } from '../config.js';
import { probeDiskLiveness, renderDiskLivenessNotice } from '../disk-liveness.js';
import {
  collectActiveWorkspaceFiles,
  isExplicitReinjectMaxBytes,
  resolveAdaptiveReinjectLimits,
  resolveWorkspaceReinjectEnabled,
  selectActiveWorkspaceFiles,
} from '../file-reinject.js';
import { blocksToText } from '../meter.js';
import { CHECKPOINT_PREAMBLE } from '../prompt.js';
import { buildCheckpointBlocks, collectDelegatedTask, collectArchivedFiles, collectChildArchiveIds } from '../region.js';
import { traceStagePoint } from '../stage-trace.js';
import { renderWorkReport } from '../work-report.js';
import { appendMissingFileNoticeToCheckpointBlocks, canonicalMessageBytes, collectInheritedMissingFileAttachments, fitCheckpointWithMissingFiles } from './shared.js';

/**
 * Fit archive references, file notices and workspace excerpts around a span summary.
 * May read workspace files and populate the caller's spanIoCache. suppressTelemetry
 * disables engine events but still allows the onReinjectMeasured callback.
 * No model call, session rewrite or archive write occurs here.
 * @param {object} engine Supplies the effective budget and checkpoint token estimator.
 * @param {object} opts Source span, summary blocks, policy, size limits and optional metadata.
 * @returns {Array} Candidate blocks. A minimal archive or bare fallback can exceed the local target.
 * @throws Propagates errors from dependencies and callbacks without assigning a new error code.
 */
export function buildSpanCheckpointWithMetadata(
  engine,
  {
    session,
    shadowedSeqs,
    policy,
    compactionId,
    summaryBlocks,
    summaryText = '',
    pinnedRules = '',
    preserved,
    workReport,
    progress,
    shadowedTokenCount,
    shadowedCanonicalBytes,
    archivedFiles = [],
    childArchiveIds = [],
    budgetSpec = null,
    spanIoCache = null,
    onReinjectMeasured = null,
    suppressTelemetry = false,
    localCheckpointBudgetTokens = null,
    skipDiskLiveness = false,
    skipReinject = false,
    missingFileAttachments = null,
    missingNoticeCompact = false,
  },
) {
  const targetTokenCeiling =
    Number.isFinite(localCheckpointBudgetTokens) && localCheckpointBudgetTokens > 0
      ? Math.min(shadowedTokenCount - 1, Math.floor(localCheckpointBudgetTokens))
      : null;
  const cleanPinnedRules = typeof pinnedRules === 'string' && pinnedRules.trim().length > 0 ? pinnedRules.trim() : '';
  const safeFiles = Array.isArray(archivedFiles) ? archivedFiles : [];
  const safeChildIds = Array.isArray(childArchiveIds) ? childArchiveIds : [];
  const historyToolsOk = engine.historyToolsAvailableFor?.(session) ?? Boolean(engine.historyToolsAvailable);
  const archiveBase = policy?.archiveEnabled && historyToolsOk
    ? {
        compactionId,
        startSeq: shadowedSeqs[0],
        endSeq: shadowedSeqs.at(-1),
        files: safeFiles,
        ...(safeChildIds.length > 0 ? { childIds: safeChildIds } : {}),
      }
    : null;

  let fullNotice = '';
  let missingOnlyNotice = '';
  if (!skipDiskLiveness && (policy?.diskLivenessCheck ?? DEFAULT_CONFIG.diskLivenessCheck) !== false) {
    const resolvedSummaryText = summaryText || blocksToText(summaryBlocks);
    let cachedLiveness = spanIoCache?.livenessBySummary?.get(resolvedSummaryText);
    if (!cachedLiveness) {
      const probe = probeDiskLiveness({
        session,
        shadowedSeqs,
        archivedFiles: safeFiles,
        summaryText: resolvedSummaryText,
      });
      cachedLiveness = {
        fullNotice: renderDiskLivenessNotice(probe),
        missingOnlyNotice: renderDiskLivenessNotice(probe, { includeModified: false }),
      };
      if (spanIoCache?.livenessBySummary) {
        if (spanIoCache.livenessBySummary.size >= 16) spanIoCache.livenessBySummary.clear();
        spanIoCache.livenessBySummary.set(resolvedSummaryText, cachedLiveness);
      }
    }
    fullNotice = cachedLiveness.fullNotice;
    missingOnlyNotice = cachedLiveness.missingOnlyNotice;
  }

  const resolvedSpec = engine._getBudgetSpec(session, budgetSpec);
  const isSmallWindowSpec = Boolean(
    resolvedSpec &&
    Number.isFinite(resolvedSpec.thresholdTokens) &&
    resolvedSpec.thresholdTokens > 0 &&
    resolvedSpec.thresholdTokens < 65536
  );
  const workspaceOverrides =
    policy?.postCompactReinjectWorkspaceOverrides &&
    typeof policy.postCompactReinjectWorkspaceOverrides === 'object' &&
    !Array.isArray(policy.postCompactReinjectWorkspaceOverrides)
      ? policy.postCompactReinjectWorkspaceOverrides
      : null;
  const reinjectEnabled =
    !skipReinject &&
    resolveWorkspaceReinjectEnabled({
      session,
      enabled: (policy?.postCompactReinjectEnabled ?? DEFAULT_CONFIG.postCompactReinjectEnabled) !== false,
      workspaceOverrides,
    });
  const delegatedTask = collectDelegatedTask(session, shadowedSeqs);
  let effectiveWorkReport = workReport;
  let remainingReinjectTailCap;
  if (isSmallWindowSpec && !isExplicitReinjectMaxBytes(policy) && Number.isFinite(shadowedCanonicalBytes) && shadowedCanonicalBytes > 0) {
    const coreCheckpointBlocks = buildCheckpointBlocks(summaryBlocks, preserved, CHECKPOINT_PREAMBLE, {
      originalsInSummary: true,
      delegatedTask,
      progress,
      ...(cleanPinnedRules ? { pinnedRules: cleanPinnedRules } : {}),
      ...(archiveBase ? { archive: archiveBase } : {}),
      ...(fullNotice ? { diskLiveness: fullNotice } : {}),
    });
    const coreCheckpointBytes = canonicalMessageBytes([{ role: 'user', content: coreCheckpointBlocks }]);
    const netFreedBytes = Math.max(0, shadowedCanonicalBytes - coreCheckpointBytes);
    const optionalTailByteCap = Math.floor(netFreedBytes * 0.25);
    if (workReport && workReport.omitted !== true && typeof workReport.text === 'string') {
      const workReportFullBytes = Buffer.byteLength(renderWorkReport(workReport), 'utf8');
      if (workReportFullBytes > optionalTailByteCap) {
        effectiveWorkReport = { seq: workReport.seq, sha256: workReport.sha256, inherited: workReport.inherited, omitted: true };
        const omittedBytes = Buffer.byteLength(renderWorkReport(effectiveWorkReport), 'utf8');
        remainingReinjectTailCap = Math.max(0, optionalTailByteCap - omittedBytes);
      } else {
        remainingReinjectTailCap = Math.max(0, optionalTailByteCap - workReportFullBytes);
      }
    } else {
      remainingReinjectTailCap = optionalTailByteCap;
    }
  }
  const adaptive = reinjectEnabled
    ? resolveAdaptiveReinjectLimits({
        policy,
        spec: resolvedSpec,
        ...(remainingReinjectTailCap !== undefined ? { optionalTailByteCap: remainingReinjectTailCap } : {}),
      })
    : { maxFiles: 0, maxBytes: 0, maxFileBytes: 0, adaptiveApplied: false };
  const effectiveReinjectMaxBytes = adaptive.maxBytes;

  let fullActiveFiles = '';
  let fullReinjectFiles = 0;
  let fullReinjectBytes = 0;
  let shrunkActiveFiles = '';
  let shrunkReinjectFiles = 0;
  let shrunkReinjectBytes = 0;
  let rawReinjectFiles = [];
  if (reinjectEnabled && adaptive.maxBytes > 0) {
    const excludeGlobs = Array.isArray(policy.postCompactReinjectExcludeGlobs) ? policy.postCompactReinjectExcludeGlobs : [];
    const overrideKey = workspaceOverrides ? JSON.stringify(workspaceOverrides) : '';
    const reinjectKey = `${adaptive.maxFiles}:${adaptive.maxBytes}:${adaptive.maxFileBytes}:${excludeGlobs.join('\0')}:${overrideKey}`;
    let cachedReinject = spanIoCache?.reinjectByLimits?.get(reinjectKey);
    if (!cachedReinject) {
      const reinject = collectActiveWorkspaceFiles({
        session,
        shadowedSeqs,
        archivedFiles: safeFiles,
        maxFiles: adaptive.maxFiles,
        maxBytes: adaptive.maxBytes,
        maxFileBytes: adaptive.maxFileBytes,
        excludeGlobs,
        workspaceOverrides,
      });
      let shrunkText = '';
      let shrunkFiles = 0;
      let shrunkBytes = 0;
      if (reinject.files.length > 0) {
        const shrunk = selectActiveWorkspaceFiles(reinject, {
          maxFiles: Math.min(2, reinject.files.length),
          maxBytes: Math.min(8192, Math.floor(adaptive.maxBytes / 3)),
        });
        shrunkText = shrunk.text;
        shrunkFiles = shrunk.files.length;
        shrunkBytes = shrunk.totalBytes;
      }
      cachedReinject = {
        fullActiveFiles: reinject.text,
        fullReinjectFiles: reinject.files.length,
        fullReinjectBytes: reinject.totalBytes,
        shrunkActiveFiles: shrunkText,
        shrunkReinjectFiles: shrunkFiles,
        shrunkReinjectBytes: shrunkBytes,
        rawReinjectFiles: reinject.files,
      };
      if (spanIoCache?.reinjectByLimits) {
        if (spanIoCache.reinjectByLimits.size >= 8) spanIoCache.reinjectByLimits.clear();
        spanIoCache.reinjectByLimits.set(reinjectKey, cachedReinject);
      }
    }
    fullActiveFiles = cachedReinject.fullActiveFiles;
    fullReinjectFiles = cachedReinject.fullReinjectFiles;
    fullReinjectBytes = cachedReinject.fullReinjectBytes;
    shrunkActiveFiles = cachedReinject.shrunkActiveFiles;
    shrunkReinjectFiles = cachedReinject.shrunkReinjectFiles;
    shrunkReinjectBytes = cachedReinject.shrunkReinjectBytes;
    rawReinjectFiles = Array.isArray(cachedReinject.rawReinjectFiles) ? cachedReinject.rawReinjectFiles : [];
  }

  const build = (archive, diskLiveness, activeFiles = '') => {
    const blocks = buildCheckpointBlocks(summaryBlocks, preserved, CHECKPOINT_PREAMBLE, {
      originalsInSummary: true,
      delegatedTask,
      workReport: effectiveWorkReport,
      progress,
      ...(cleanPinnedRules ? { pinnedRules: cleanPinnedRules } : {}),
      ...(archive ? { archive } : {}),
      ...(diskLiveness ? { diskLiveness } : {}),
      ...(activeFiles ? { activeFiles } : {}),
    });
    return Array.isArray(missingFileAttachments) && missingFileAttachments.length > 0
      ? appendMissingFileNoticeToCheckpointBlocks(blocks, missingFileAttachments, { compact: missingNoticeCompact })
      : blocks;
  };

  const fits = (blocks) => {
    const tokens = engine._estimateCheckpointTokens(blocks);
    return (
      tokens < shadowedTokenCount &&
      canonicalMessageBytes([{ role: 'user', content: blocks }]) < shadowedCanonicalBytes &&
      (targetTokenCeiling === null || tokens <= targetTokenCeiling)
    );
  };

  const emitAndReturn = (blocks, reinjectFiles = 0, reinjectBytes = 0, tier = 'no-active', mode = 'default') => {
    const checkpointTokens = engine._estimateCheckpointTokens(blocks);
    const fitsTargetBudget = targetTokenCeiling === null || checkpointTokens <= targetTokenCeiling;
    const info = {
      reinjectFiles,
      reinjectBytes,
      effectiveReinjectMaxBytes,
      tier,
      checkpointTokens,
      ...(targetTokenCeiling !== null ? { targetTokenCeiling, fitsTargetBudget } : {}),
    };
    if (typeof onReinjectMeasured === 'function') {
      onReinjectMeasured(info);
    }
    if (!suppressTelemetry) {
      engine._emitReinjectMeasured(session, info);
      traceStagePoint('checkpointOptionalTail', {
        tier,
        mode,
        reinjectFiles,
        reinjectBytes,
        limit: effectiveReinjectMaxBytes,
        checkpointTokens,
        ...(targetTokenCeiling !== null ? { targetTokenCeiling, fitsTargetBudget } : {}),
      });
    }
    return blocks;
  };

  const tryWithActiveFiles = (archive, diskLiveness) => {
    const archiveMode = archive ? 'archive-full' : 'no-archive';
    if (fullActiveFiles) {
      const withFullActive = build(archive, diskLiveness, fullActiveFiles);
      if (fits(withFullActive)) {
        return { blocks: withFullActive, reinjectFiles: fullReinjectFiles, reinjectBytes: fullReinjectBytes, tier: 'full-active', mode: archiveMode };
      }
    }
    if (shrunkActiveFiles && shrunkActiveFiles !== fullActiveFiles) {
      let boundedShrunkText = shrunkActiveFiles;
      let boundedShrunkFiles = shrunkReinjectFiles;
      let boundedShrunkBytes = shrunkReinjectBytes;
      if (targetTokenCeiling !== null && rawReinjectFiles.length > 0) {
        const bareTokens = engine._estimateCheckpointTokens(build(archive, diskLiveness, ''));
        const remainingTokens = Math.max(0, targetTokenCeiling - bareTokens);
        const budgetBytes = Math.min(8192, Math.floor(adaptive.maxBytes / 3), Math.max(0, Math.floor(remainingTokens * 2.5)));
        if (budgetBytes >= 512) {
          const tight = selectActiveWorkspaceFiles({ files: rawReinjectFiles }, {
            maxFiles: Math.min(2, rawReinjectFiles.length),
            maxBytes: budgetBytes,
          });
          boundedShrunkText = tight.text;
          boundedShrunkFiles = tight.files.length;
          boundedShrunkBytes = tight.totalBytes;
        } else {
          boundedShrunkText = '';
          boundedShrunkFiles = 0;
          boundedShrunkBytes = 0;
        }
      }
      if (boundedShrunkText) {
        const withShrunkActive = build(archive, diskLiveness, boundedShrunkText);
        if (fits(withShrunkActive)) {
          return { blocks: withShrunkActive, reinjectFiles: boundedShrunkFiles, reinjectBytes: boundedShrunkBytes, tier: 'shrunk-active', mode: archiveMode };
        }
      }
    }
    const withoutActive = build(archive, diskLiveness, '');
    if (fits(withoutActive)) return { blocks: withoutActive, reinjectFiles: 0, reinjectBytes: 0, tier: 'no-active', mode: archiveMode };
    return null;
  };

  if (archiveBase) {
    const withFull = tryWithActiveFiles(archiveBase, fullNotice);
    if (withFull) return emitAndReturn(withFull.blocks, withFull.reinjectFiles, withFull.reinjectBytes, withFull.tier, withFull.mode);
    if (missingOnlyNotice && missingOnlyNotice !== fullNotice) {
      const withMissingOnly = build(archiveBase, missingOnlyNotice, '');
      if (fits(withMissingOnly)) return emitAndReturn(withMissingOnly, 0, 0, 'no-active', 'liveness-missing-only');
    }
    if (fullNotice || missingOnlyNotice) {
      const withoutLiveness = build(archiveBase, '', '');
      if (fits(withoutLiveness)) return emitAndReturn(withoutLiveness, 0, 0, 'no-active', 'archive-no-liveness');
    }
    if (archiveBase.files.length > 0) {
      const withoutFiles = build({ ...archiveBase, files: [] }, '', '');
      if (fits(withoutFiles)) return emitAndReturn(withoutFiles, 0, 0, 'no-active', 'archive-no-files');
    }
    if (Array.isArray(archiveBase.childIds) && archiveBase.childIds.length > 0) {
      const bareArchive = build({ compactionId, startSeq: shadowedSeqs[0], endSeq: shadowedSeqs.at(-1), files: [] }, '', '');
      if (fits(bareArchive)) return emitAndReturn(bareArchive, 0, 0, 'no-active', 'archive-bare');
    }
    const minimalArchive = build({ compactionId, startSeq: shadowedSeqs[0], endSeq: shadowedSeqs.at(-1), minimal: true }, '', '');
    const minTokens = engine._estimateCheckpointTokens(minimalArchive);
    if (
      fits(minimalArchive) ||
      (minTokens < shadowedTokenCount && canonicalMessageBytes([{ role: 'user', content: minimalArchive }]) < shadowedCanonicalBytes)
    ) {
      return emitAndReturn(minimalArchive, 0, 0, 'no-active', 'archive-minimal');
    }
    return emitAndReturn(build(null, '', ''), 0, 0, 'bare', 'bare-fallback');
  }

  const withoutArchive = tryWithActiveFiles(null, fullNotice);
  if (withoutArchive) {
    return emitAndReturn(withoutArchive.blocks, withoutArchive.reinjectFiles, withoutArchive.reinjectBytes, withoutArchive.tier, withoutArchive.mode);
  }
  if (missingOnlyNotice && missingOnlyNotice !== fullNotice) {
    const withMissingOnly = build(null, missingOnlyNotice, '');
    if (fits(withMissingOnly)) return emitAndReturn(withMissingOnly, 0, 0, 'no-active', 'liveness-missing-only');
  }
  return emitAndReturn(build(null, '', ''), 0, 0, 'bare', 'bare-fallback');
}

// Only model prose is reusable. Re-read the span, archive links and workspace for
// each candidate. A required missing-file notice outranks optional reinjection.
export function buildSessionMemoryCheckpoint(engine, options) {
  const { session, shadowedSeqs, policy, summaryText, shadowedTokenCount,
    shadowedCanonicalBytes, localCheckpointBudgetTokens } = options;
  const historyAvailable = engine.historyToolsAvailableFor?.(session) ?? Boolean(engine.historyToolsAvailable);
  const missingFiles = collectInheritedMissingFileAttachments(session, shadowedSeqs);
  const metadata = {
    ...options,
    archivedFiles: collectArchivedFiles(session, shadowedSeqs),
    childArchiveIds: policy.archiveEnabled && historyAvailable ? collectChildArchiveIds(session, shadowedSeqs) : [],
    missingFileAttachments: missingFiles,
    suppressTelemetry: true,
  };
  const build = extras => engine._buildSpanCheckpointWithMetadata({ ...metadata, ...extras });
  const blocks = build();
  const fit = fitCheckpointWithMissingFiles({
    blocks, missingFiles,
    isFit: candidate => checkCheckpointSizeReduction({
      blocks: candidate, rawText: summaryText, shadowedTokenCount, shadowedCanonicalBytes,
      estimateTokens: content => engine._estimateCheckpointTokens(content), localCheckpointBudgetTokens,
    }),
    rebuildTrimmed: ({ compact }) => build({
      skipReinject: true, skipDiskLiveness: true, missingNoticeCompact: compact, onReinjectMeasured: null,
    }),
  });
  return { ...fit, missingFiles, blocks: fit.blocks ?? blocks };
}
