import { createTailSnapshot } from './dsh-snapshot.js';
import { traceStagePoint } from './stage-trace.js';
import { commitObservationMask, outputServices } from './observation-mask.js';
import * as core from './core/persisted-output.js';

export {
  DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS, PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS,
  DEFAULT_PERSISTED_OUTPUT_HEAD_CHARS, DEFAULT_PERSISTED_OUTPUT_TAIL_CHARS,
  DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS, classifyPersistedOutputCategory,
} from './core/persisted-output.js';

export function findTailToolResultSeqs(input) {
  return core.findNewTailToolResultSeqs(createTailSnapshot(input, { metadataOnly: true }));
}

export { findTailToolResultSeqs as findNewTailToolResultSeqs };

export function planPersistedOutput(input, options = {}) {
  if (typeof options?.compactionId !== 'string' || !options.compactionId) return null;
  return core.planPersistedOutput(createTailSnapshot(input, { capabilities: options.capabilities }), options, outputServices);
}

function isAbortLike(error, signal) {
  return Boolean(
    signal?.aborted ||
      error?.code === 'ABORTED' ||
      error?.name === 'AbortError',
  );
}

/**
 * Commit a persisted-output spill plan with fail-open pre-mutation semantics:
 * pre-mutation archive errors log a warning and return `null`, whereas aborts
 * and post-mutation failures are rethrown.
 */
export async function commitPersistedOutput({ session, plan, archive, log, flushSession, signal } = {}) {
  try {
    const committed = await commitObservationMask({ session, plan, archive, log, flushSession, signal });
    if (committed && Array.isArray(plan?.entriesTelemetry) && plan.entriesTelemetry.length > 0) {
      const categories = {};
      let totalOriginalChars = 0;
      let totalOriginalBytes = 0;
      let totalOriginalTokens = 0;
      for (const entry of plan.entriesTelemetry) {
        categories[entry.category] = (categories[entry.category] ?? 0) + 1;
        totalOriginalChars += entry.originalChars;
        totalOriginalBytes += entry.originalBytes;
        totalOriginalTokens += entry.originalEstimatedTokens;
      }
      traceStagePoint('persistedOutputSpill', {
        count: plan.entriesTelemetry.length,
        totalOriginalChars,
        totalOriginalBytes,
        totalOriginalTokens,
        totalSavedTokens: plan.totalTokensSaved ?? 0,
        categories: Object.entries(categories).map(([k, v]) => `${k}:${v}`).join(','),
      });
    }
    return committed;
  } catch (error) {
    if (error?.surfaceMutated === true || isAbortLike(error, signal)) {
      throw error;
    }
    try {
      const detail = error instanceof Error ? error.message : String(error);
      log?.('warn', `persisted-output archive failed before surface mutation; keeping original output: ${detail}`);
    } catch {
      /* ignore logging failures on fail-open pre-mutation path */
    }
    return null;
  }
}
