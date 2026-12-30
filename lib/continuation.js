// Public continuation API and routing predicates. Surface order defines a span.
// The planner owns paging and the runner owns durable progress and model calls.
// Neither imports this facade, so the ESM graph remains acyclic.
import { traceStagePoint } from './stage-trace.js';
import { estimateHostHeuristicMessage } from './meter.js';
import { selectCompactableRange, systemHead, toolPairingBalancedAfter } from './region.js';
import { fail } from './continuation-core.js';

export const isContinuation = (message) => message?.source?.continuation?.version === 1;
export const hasContinuation = (session) =>
  session.surface.nodes.some((seq) => isContinuation(session.deriveEventMessage(session.eventAt(seq))));
export function selectContinuationRange(session, options = {}) {
  const nodes = session.surface.nodes;
  const first = nodes.length && systemHead(session, nodes[0]) ? 1 : 0;
  if (first >= nodes.length) return null;
  let last = nodes.length - 1;
  if (Number.isSafeInteger(options?.endSeq)) {
    const idx = nodes.indexOf(options.endSeq);
    if (idx < first) return null;
    last = idx;
  }
  if (!toolPairingBalancedAfter(session, nodes[last]))
    throw fail('CONTINUATION_TOOL_GROUP_OPEN', 'An unfinished tool group cannot be separated by continuation.');
  return { start: nodes[first], end: nodes[last] };
}
export function continuationEligible(error) {
  const allowed = new Set([
    'SUMMARY_NOT_SMALLER',
    'SUMMARY_GROUP_TOO_LARGE',
    'SUMMARY_BATCH_LIMIT',
    'COMPACTION_CAPACITY_BLOCKED',
  ]);
  if (error?.code === 'COMPACTION_CAPACITY_BLOCKED' && error.cause) return continuationEligible(error.cause);
  if (allowed.has(error?.code)) return true;
  return (
    error?.code === 'SUMMARY_ALL_FAILED' &&
    error.failures?.length > 0 &&
    error.failures.every((item) => allowed.has(item.code))
  );
}
export { residentConstraints, renderRequirements, renderContinuation } from './continuation-core.js';
export {
  DEFAULT_CONTINUATION_WAVE_TOOL_SOURCE_REFS,
  sourcePages,
  selectContinuationWave,
  planContinuationMemory,
  planBoundedContinuationMemory,
  resolveAdaptiveContinuationMinMemoryBytes,
} from './continuation-wave.js';
export { prepareContinuation, selectBoundedContinuationRequirements } from './continuation-runner.js';

// True keeps the current mode. Missing prices, malformed windows and an empty
// or unbalanced prefix cannot justify exiting to a paid conventional summary.
// This decision records a trace only. It never commits or renews a grant.
export function shouldStayInContinuationMode(
  session,
  { spec, measurement, pendingContinuation, explicitContinuation } = {},
) {
  if (pendingContinuation || explicitContinuation) return true;
  const nodes = session.surface.nodes;
  const latest = nodes.findLast((seq) => isContinuation(session.deriveEventMessage(session.eventAt(seq))));
  if (latest === undefined) return false;
  if (!(
    Number.isFinite(spec?.messageBudgetTokens) &&
    Number.isFinite(spec.thresholdTokens) &&
    spec.retainTokens > 0 &&
    spec.thresholdTokens > spec.retainTokens &&
    (measurement?.hardBudgetTotalTokens ?? measurement?.totalTokens) < spec.messageBudgetTokens
  ))
    return true;
  const message = session.deriveEventMessage(session.eventAt(latest));
  const recordedBudget = message.source.continuation.messageBudgetTokens;
  if (recordedBudget != null) {
    if (
      !Number.isFinite(recordedBudget) ||
      recordedBudget <= 0 ||
      spec.messageBudgetTokens < Math.ceil(recordedBudget * 1.5)
    )
      return true;
  } else {
    const cost =
      measurement.pricedBySeq?.get?.(latest) ??
      measurement.nodes?.find((node) => node.seq === latest)?.tokens ??
      estimateHostHeuristicMessage(message);
    if (spec.messageBudgetTokens < 120000 || !(cost < Math.floor(spec.thresholdTokens * 0.25))) return true;
  }
  try {
    const range = selectCompactableRange(session, measurement, spec.retainTokens, {
      alignToCompletedAssistantBoundary: true,
      protectOpenTurn: true,
    });
    if (!range) return true;
    const span = nodes.slice(nodes.indexOf(range.start), nodes.indexOf(range.end) + 1);
    if (!span.some((seq) => session.deriveEventMessage(session.eventAt(seq))?.source?.kind !== 'compact-checkpoint'))
      return true;
  } catch {
    return true;
  }
  traceStagePoint('continuationModeExited', {
    recordedBudget,
    currentBudget: spec.messageBudgetTokens,
    retainTokens: spec.retainTokens,
  });
  return false;
}
