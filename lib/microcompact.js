import { estimateOpenTurnCheckpointMargin } from './cache-policy.js';
import { resolveEffectiveMinimumReductionRatio } from './config.js';
import { LARGE_WINDOW_THRESHOLD_TOKENS } from './settings-schema.js';
import { createCheckpointPrefixReader, createPlanningSnapshot } from './dsh-snapshot.js';
import { commitObservationMask, maskServices } from './observation-mask.js';
import * as core from './core/microcompact.js';

export {
  DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS, DEFAULT_MICROCOMPACT_THRESHOLD_CHARS,
  DEFAULT_MICROCOMPACT_HEAD_CHARS, DEFAULT_MICROCOMPACT_TAIL_CHARS, DEFAULT_MICROCOMPACT_REPEATED_READ_MIN_CHARS,
  resolveStage1HardWallTokens, resolveParallelProtectionWallTokens, resolveStage1Watermarks, resolvePressureMicrocompactKeepRecentTools,
} from './core/microcompact.js';

const services = { ...maskServices, estimateOpenTurnCheckpointMargin, resolveEffectiveMinimumReductionRatio,
  largeWindowThresholdTokens: LARGE_WINDOW_THRESHOLD_TOKENS };

export function planMicrocompact(input, measurement, options = {}) {
  if (typeof options?.compactionId !== 'string' || !options.compactionId) return null;
  return core.planMicrocompact(createPlanningSnapshot(input, {
    capabilities: options.capabilities, onlySeqs: options.onlySeqs,
  }), measurement, options, services);
}

export function getProtectedParallelStartIndex(input, measurement, spec) {
  return core.getProtectedParallelStartIndex(createPlanningSnapshot(input, { metadataOnly: true }), measurement, spec);
}

export function resolveOpenTurnBoundary(input) {
  return core.resolveOpenTurnBoundary(createPlanningSnapshot(input, { metadataOnly: true }));
}

export function resolveProtectedParallelBoundary(input, measurement, spec) {
  return core.resolveProtectedParallelBoundary(createPlanningSnapshot(input, { metadataOnly: true }), measurement, spec);
}

export function inspectCheckpointOnlyPrefix(input, nodes, endIdx) {
  return core.inspectCheckpointOnlyPrefix(createCheckpointPrefixReader(input), nodes, endIdx);
}

export function hasParallelPrefixHistory(input, boundary) {
  return core.hasParallelPrefixHistory(createCheckpointPrefixReader(input), boundary);
}

export function isTinyParallelPrefix(totalTokens, prefixTokens, spec, policy) {
  return core.isTinyParallelPrefix(totalTokens, prefixTokens, spec, policy, estimateOpenTurnCheckpointMargin);
}

export function estimateStage1Sweep({ session, snapshot, capabilities, ...options } = {}) {
  const active = options.measurement && options.policy && options.policy.archiveEnabled !== false;
  return core.estimateStage1Sweep({ ...options,
    snapshot: active ? createPlanningSnapshot(snapshot ?? session, { capabilities }) : null }, services);
}

/**
 * Archive targeted tool outputs and commit microcompact surface replacements.
 */
export async function commitMicrocompact({ session, plan, archive, log, flushSession, signal } = {}) {
  const committed = await commitObservationMask({ session, plan, archive, log, flushSession, signal });
  if (!committed) return null;
  return {
    ...committed,
    repeatedReadCount: plan.repeatedReadCount ?? 0,
    maskedToolCount: plan.maskedToolCount ?? 0,
  };
}
