// Stage-1 zero-LLM-cost observation masking backed by CompactionArchive.
// Replaces oversized successful tool outputs outside the retain tail with
// archive pointers (keeping head/tail slices & non-text blocks intact) and
// preserves the DSH assertToolResultRewrite invariant (only message.content
// changes on replacement tool/result events).

import { buildRuntimeStub, selectRepeatedRuntimeContexts, isSameRuntimeSnapshot } from './runtime-context.js';
import { formatMaskedToolText as formatPreview, inspectMaskSourceStats as inspectSources,
  MAX_MASK_SOURCE_DEPTH, MAX_MASK_STAGE_REFS } from './core/persisted-output.js';
import * as core from './core/microcompact.js';
import { createPlanningSnapshot, createDshReadSnapshot } from './dsh-snapshot.js';
import { Buffer } from 'node:buffer';
import { rm } from 'node:fs/promises';
import { blocksToText, estimateHostHeuristicMessage } from './meter.js';
import {
  collectEntryFileIds,
  formatMissingFilesStubSuffix,
  formatShortMissingFilesStubSuffix,
} from './attachments.js';
import { spanEntries } from './history.js';
import { inspectCompactionEntryState } from './region.js';
import {
  buildToolPreview,
  codePointLength,
  computeBlockLineOffsets,
  sliceCodePointsEnd,
  sliceCodePointsStart,
} from './tool-preview.js';
import {
  OBSERVATION_MASK_MARKER,
  PERSISTED_OUTPUT_MARKER,
  MICROCOMPACT_SUPERSEDED_MARKER,
  isArchivedToolStubText,
  extractToolLocator,
} from './tool-locator.js';

export {
  OBSERVATION_MASK_MARKER,
  PERSISTED_OUTPUT_MARKER,
  MICROCOMPACT_SUPERSEDED_MARKER,
  isArchivedToolStubText,
  extractToolLocator,
};

export { MAX_MASK_SOURCE_DEPTH, MAX_MASK_STAGE_REFS };
export const MAX_MASK_STUB_TEXT_BYTES = 550;
export const MAX_MASK_STUB_BYTES = 600;

function errDetail(error) {
  try {
    const raw = error instanceof Error ? error.message : error;
    return typeof raw === 'string' ? raw : String(raw);
  } catch {
    return 'unknown error';
  }
}

/**
 * Read the projected `tool/result` message (`session.deriveEventMessage`) so host
 * projections such as `image/offload` (`offloaded: true`) are preserved across
 * Stage-1 replacement rewrites. Returns `null` when either the raw or projected
 * message is an error or lacks an array `content`.
 */
export function deriveToolResultMessage(session, event) {
  if (!event || event.type !== 'tool/result') return null;
  const raw = event.data?.message;
  if (raw?.isError === true) return null;
  const projected =
    typeof session?.deriveEventMessage === 'function'
      ? (session.deriveEventMessage(event) ?? raw)
      : raw;
  if (!projected || projected.isError === true || !Array.isArray(projected.content)) {
    return null;
  }
  return projected;
}

function mergeOffloadedImageFlags(origContent, nextContent) {
  if (!Array.isArray(origContent) || !Array.isArray(nextContent)) return nextContent;
  const origImages = [];
  for (const block of origContent) {
    if (block?.type === 'image') origImages.push(block);
  }
  if (origImages.length === 0) return nextContent;

  const nextImages = [];
  for (const block of nextContent) {
    if (block?.type === 'image') nextImages.push(block);
  }
  // Never remap offloaded flags if image blocks were stripped/replaced (e.g. image-budget fallback placeholders).
  if (origImages.length !== nextImages.length) return nextContent;

  for (let i = 0; i < origImages.length; i += 1) {
    const origAtt = origImages[i]?.attachment;
    const nextAtt = nextImages[i]?.attachment;
    if (
      !origAtt ||
      !nextAtt ||
      origAtt.attachmentId !== nextAtt.attachmentId ||
      origAtt.bytes !== nextAtt.bytes
    ) {
      return nextContent;
    }
  }

  let imgIdx = 0;
  let updated = false;
  const merged = nextContent.map((block) => {
    if (block?.type !== 'image') return block;
    const origImg = origImages[imgIdx];
    imgIdx += 1;
    if (origImg?.offloaded === true && block.offloaded !== true) {
      updated = true;
      return { ...block, offloaded: true };
    }
    return block;
  });
  return updated ? merged : nextContent;
}

export const outputServices = Object.freeze({
  byteLength: Buffer.byteLength, codePointLength, buildToolPreview, sliceCodePointsStart, sliceCodePointsEnd,
  computeBlockLineOffsets,
});

export function inspectMaskSourceStats(input, rootSeq, refLimit) {
  return inspectSources(createDshReadSnapshot(input), rootSeq, refLimit);
}

export function formatMaskedToolText(text, options = {}) {
  return formatPreview(text, options, outputServices);
}

export { resolveStage1Watermarks, resolveNodeEffectiveScale } from './core/microcompact.js';

export const maskServices = Object.freeze({
  ...outputServices, selectRepeatedContexts: selectRepeatedRuntimeContexts, buildStateStub: buildRuntimeStub,
});

export function addRuntimeDuplicates(input, measurement, plan, options, endIdx) {
  return core.addRuntimeDuplicates(createPlanningSnapshot(input, {
    includeTurnState: false,
    ...(options?.capabilities ? { capabilities: options.capabilities } : {}),
  }), measurement, plan, options, endIdx, maskServices);
}

export function planObservationMask(input, measurement, retainTokens, options = {}) {
  if (!measurement || !options.compactionId) return null;
  return core.planObservationMask(createPlanningSnapshot(input, {
    includeTurnState: false, capabilities: options.capabilities, onlySeqs: options.onlySeqs,
  }), measurement, retainTokens, options, maskServices);
}

function collectLiveTargets(session, targets) {
  const positions = new Map(session.surface.nodes.map((seq, index) => [seq, index]));
  const ready = [];
  for (const item of targets) {
    if (!positions.has(item.seq)) continue;
    const event = session.eventAt(item.seq);
    if (event?.type === 'tool/result' && event.data?.message) {
      ready.push({ item, event });
      continue;
    }
    if (event?.type !== 'user/message' || !(positions.get(item.supersededBySeq) > positions.get(item.seq))) continue;
    const later = session.eventAt(item.supersededBySeq);
    if (later?.type === 'user/message' && isSameRuntimeSnapshot(
      session.deriveEventMessage(event), session.deriveEventMessage(later),
    )) ready.push({ item, event });
  }
  return ready;
}

/**
 * Archive targeted tool outputs and commit synchronized surface replacements.
 */
export async function commitObservationMask({ session, plan, archive, log, flushSession, signal }) {
  if (!session || !plan || !Array.isArray(plan.targets) || plan.targets.length === 0 || !archive) {
    return null;
  }
  // DSH V4 payload/relationship validation (requireTurn) forbids appending ANY
  // `tool/result` event — including surfaceOp: replace — outside an open turn.
  // Idle /compact and bili-migrate have openTurn === null and rely instead on
  // in-request tool projection without mutating disk tool/result events.
  if (inspectCompactionEntryState(session).openTurn === null) {
    return null;
  }
  signal?.throwIfAborted?.();

  const collectReady = () => collectLiveTargets(session, plan.targets);
  const initialReady = collectReady();
  if (initialReady.length === 0) return null;

  const seqs = initialReady.map(({ item }) => item.seq);
  const entries = spanEntries(session, seqs);
  const parentSession = session?.header?.parentSession ?? session?.header?.parentSessionId ?? session?.parentSession ?? session?.parentSessionId ?? null;
  const archivePath = await archive.writeSpan({
    sessionId: session.id,
    compactionId: plan.compactionId,
    entries,
    signal,
    ...(typeof parentSession === 'string' && parentSession.trim() ? { parentSession: parentSession.trim() } : {}),
  });
  if (!archivePath) return null;

  const missingFileAttachments = archive.consumeLastWriteMissingFiles?.(session.id, plan.compactionId) ?? [];
  const missingFileIdSet = new Set(missingFileAttachments.map((item) => item.attachmentId));
  const missingBySeq = new Map();
  if (missingFileIdSet.size > 0) {
    for (const entry of entries) {
      const ids = collectEntryFileIds(entry);
      const matched = missingFileAttachments.filter((item) => ids.has(item.attachmentId));
      if (matched.length > 0) missingBySeq.set(entry.seq, matched);
    }
  }

  const cleanupArchivedSpan = async () => {
    if (typeof archive.deleteSpan === 'function') {
      await archive.deleteSpan(session.id, plan.compactionId).catch(() => {});
    } else {
      await rm(archivePath, { force: true }).catch(() => {});
    }
  };

  try {
    signal?.throwIfAborted?.();
  } catch (abortError) {
    await cleanupArchivedSpan();
    throw abortError;
  }
  if (inspectCompactionEntryState(session).openTurn === null) {
    await cleanupArchivedSpan();
    return null;
  }
  const ready = collectLiveTargets(session, initialReady.map(({ item }) => item));
  if (ready.length === 0) {
    await cleanupArchivedSpan();
    return null;
  }

  const operations = [];
  for (const { item, event } of ready) {
    if (event.type === 'user/message') {
      // A tool may have become ineligible after archive I/O or missing-file fitting.
      if (!operations.length) continue;
      const nextData = buildRuntimeStub(event.data, item.seq, item.supersededBySeq, plan.compactionId);
      operations.push({ item, grossShadowedTokens: estimateHostHeuristicMessage(event.data), nextData, type: 'user/message' });
      continue;
    }
    const origMessage =
      deriveToolResultMessage(session, event) ??
      (typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : null) ??
      event?.data?.message;
    const baseContent = mergeOffloadedImageFlags(origMessage?.content, item.nextContent);
    const grossShadowedTokens = estimateHostHeuristicMessage(origMessage);
    const origBytes = Buffer.byteLength(JSON.stringify(origMessage ?? {}), 'utf8');
    let content = baseContent;
    let appliedMissingFiles = null;
    const seqMissingFiles = missingBySeq.get(item.seq);
    if (seqMissingFiles && seqMissingFiles.length > 0 && Array.isArray(baseContent)) {
      const appendSuffix = (textSuffix) => {
        const cloned = baseContent.map((b) => (b && typeof b === 'object' ? { ...b } : b));
        const textIdx = cloned.findIndex((b) => b?.type === 'text' && typeof b.text === 'string');
        if (textIdx >= 0) {
          cloned[textIdx] = { ...cloned[textIdx], text: `${cloned[textIdx].text}\n${textSuffix}` };
        } else {
          cloned.push({ type: 'text', text: textSuffix });
        }
        return cloned;
      };
      let chosen = null;
      for (const suffix of [
        formatMissingFilesStubSuffix(seqMissingFiles),
        formatShortMissingFilesStubSuffix(seqMissingFiles),
      ]) {
        if (!suffix) continue;
        const candContent = appendSuffix(suffix);
        const candMsg = { ...(event?.data?.message ?? {}), content: candContent };
        const candTextBytes = Buffer.byteLength(blocksToText(candContent), 'utf8');
        const candTokens = estimateHostHeuristicMessage(candMsg);
        const candBytes = Buffer.byteLength(JSON.stringify(candMsg), 'utf8');
        if (
          candTextBytes <= MAX_MASK_STUB_TEXT_BYTES &&
          candBytes <= MAX_MASK_STUB_BYTES &&
          candTokens < grossShadowedTokens &&
          candBytes < origBytes
        ) {
          chosen = { content: candContent, savedTokens: grossShadowedTokens - candTokens };
          break;
        }
      }
      if (!chosen) continue;
      content = chosen.content;
      appliedMissingFiles = seqMissingFiles;
    }
    const nextMsg = {
      ...(event.data?.message ?? {}),
      content,
    };
    const nextTokens = estimateHostHeuristicMessage(nextMsg);
    const netSavedTokens = Math.max(0, grossShadowedTokens - nextTokens);
    if (seqMissingFiles && seqMissingFiles.length > 0 && netSavedTokens <= 0) {
      continue;
    }
    operations.push({
      item: { ...item, savedTokens: seqMissingFiles?.length ? netSavedTokens : item.savedTokens },
      grossShadowedTokens,
      appliedMissingFiles,
      nextData: {
        ...event.data,
        message: nextMsg,
      },
    });
  }

  if (operations.length === 0) {
    await cleanupArchivedSpan();
    return null;
  }

  const maskedSeqs = [];
  let shadowedTokenCount = 0;
  const committedMissingById = new Map();

  // Synchronous append batch: emit prune accounting + single-node replacement
  // with zero awaits in between so no surface write can interleave.
  try {
    for (const { item, grossShadowedTokens, appliedMissingFiles, nextData, type = 'tool/result' } of operations) {
      session.append('compaction/prune', {
        // DSH freezes all tool/result metadata. Bind the archive on the adjacent claim.
        compactionId: plan.compactionId,
        shadowedRange: { start: item.seq, end: item.seq },
        shadowedSeqs: [item.seq],
        shadowedTokenCount: grossShadowedTokens,
      });
      session.append(type, nextData, {
        surfaceOp: { op: 'replace', startSeq: item.seq, endSeq: item.seq },
        sourceEventSeqs: [item.seq],
      });
      maskedSeqs.push(item.seq);
      shadowedTokenCount += item.savedTokens;
      if (Array.isArray(appliedMissingFiles)) {
        for (const mf of appliedMissingFiles) {
          if (mf?.attachmentId && !committedMissingById.has(mf.attachmentId)) {
            committedMissingById.set(mf.attachmentId, mf);
          }
        }
      }
    }
  } catch (error) {
    const appendErr = new Error('observation mask surface rewrite failed');
    appendErr.code = 'commit';
    appendErr.compactionStage = 'commit';
    appendErr.surfaceMutated = true;
    appendErr.cause = error;
    const detail = errDetail(error);
    if (detail) appendErr.message = `observation mask surface rewrite failed: ${detail}`;
    throw appendErr;
  }

  if (maskedSeqs.length === 0) return null;

  if (typeof flushSession === 'function') {
    try {
      await flushSession(session);
    } catch (error) {
      const detail = errDetail(error);
      const flushErr = new Error(`observation mask flush failed: ${detail}`);
      flushErr.code = 'commit';
      flushErr.compactionStage = 'commit';
      flushErr.surfaceMutated = true;
      flushErr.cause = error;
      try {
        log?.('warn', `observation mask flush failed: ${detail}`);
      } catch {
        /* never preempt tagged commit failure after surface mutation */
      }
      throw flushErr;
    }
  }

  const committedMissingFiles = [...committedMissingById.values()];
  return {
    compactionId: plan.compactionId,
    mode: 'observation-mask',
    maskedCount: maskedSeqs.length,
    maskedSeqs,
    shadowedRange: { start: maskedSeqs[0], end: maskedSeqs.at(-1) },
    shadowedSeqs: maskedSeqs,
    shadowedTokenCount,
    shadowedTokenPrecision: plan.precision ?? 'heuristic',
    summary: [],
    provider: 'local',
    model: 'observation-mask',
    archivePath,
    ...(committedMissingFiles.length > 0
      ? {
          missingFileAttachments: committedMissingFiles,
          skippedMissingFilesCount: committedMissingFiles.length,
        }
      : {}),
  };
}
