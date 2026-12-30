import { createProgressSelector, renderProgressFacts, renderSummaryScope } from './progress-facts.js';
import { collectWorkReport, scopeWorkReport } from './work-report.js';
import { createHash } from 'node:crypto';
import { resolvePreserveRecentQuota } from './config.js';
import { memoryPolicyInstruction, selectMemoryMessages, boundMemoryQuotes } from './memory-policy.js';
import {
  deduplicateRepeatedFileReads,
  projectSummaryMessage,
} from './reference-input.js';
import { formatStrippedImagePlaceholder } from './image-budget.js';
import { isReferenceContextKind, withReferencePolicy } from './source-provenance.js';
import { isReferencePrefixOnly } from './instruction-source.js';
import { renderDelegatedTask, createSessionMemorySelector } from './region.js';
import { sanitizeAdditionalContext, sanitizeFocusInstruction } from './prompt.js';
import { buildSummaryRequest, resolveCjkTokensPerChar } from './summary-budget.js';
import {
  bytes,
  fail,
  continuationPageLimit,
  residentConstraints,
  renderRequirements,
  renderContinuation,
  buildContinuationInstruction,
} from './continuation-core.js';

import { createDshReadSnapshot } from './dsh-snapshot.js';
import { createContinuationWave } from './core/continuation-wave.js';
export { DEFAULT_CONTINUATION_WAVE_TOOL_SOURCE_REFS } from './core/continuation-wave.js';

// Resolve revisions across the whole snapshot before pricing individual cuts.
// A carried instruction belongs to the checkpoint that made it visible.
function createSnapshotMemorySelector(snapshot) {
  const global = selectMemoryMessages(snapshot, { maxMessages: Infinity, maxTokens: Infinity });
  const visible = new Set(snapshot.visible.map(row => row.seq));
  return (seqs, options) => {
    const local = new Set(seqs.flatMap(seq => global.instructionSeqsByNode.get(seq) ?? [seq]));
    const active = global.active.filter(message => local.has(message.seq));
    const selected = boundMemoryQuotes(active, options);
    const decisions = global.decisions.filter(d => local.has(d.seq) ||
      (d.reason === 'cancelled' || d.reason === 'superseded') && !visible.has(d.seq));
    const governing = new Set(decisions.map(d => d.by).filter(seq => seq !== undefined && !local.has(seq)));
    return { ...selected, decisions: [...decisions, ...selected.decisions],
      retained: global.active.filter(message => !local.has(message.seq)),
      governing: global.active.filter(message => governing.has(message.seq)) };
  };
}

const services = {
  createMemorySelector: createSnapshotMemorySelector,
  bytes, fail, hashText: text => createHash('sha256').update(text).digest('hex'),
  isReferenceContextKind, isReferencePrefixOnly, formatStrippedImagePlaceholder,
  projectSummaryMessage, deduplicateRepeatedFileReads, createProgressSelector,
  collectWorkReport, scopeWorkReport, renderProgressFacts, renderSummaryScope, renderDelegatedTask,
  resolvePreserveRecentQuota, resolveCjkTokensPerChar, sanitizeFocusInstruction, sanitizeAdditionalContext,
  memoryPolicyInstruction, buildSummaryRequest, continuationPageLimit, residentConstraints, renderRequirements,
  buildContinuationInstruction, renderContinuation,
  requirementsError: 'Source requirements alone exceed the continuation budget; no requirement or history was removed. Raise continuationMaxBytes (up to 262144) in cordis.patch.yml if needed.',
  budgetError: 'The request budget cannot hold source requirements and useful working notes; no summary request was sent. Raise continuationMaxBytes (up to 262144) in cordis.patch.yml or check windowFallback/retainRatio.',
};

const wave = createContinuationWave(services);
export const {
  takeUtf8,
  planContinuationMemory,
  planBoundedContinuationMemory,
  resolveAdaptiveContinuationMinMemoryBytes,
} = wave;

export function sourcePages(session, seqs, maxBytes, options = {}) {
  return wave.sourcePages(createDshReadSnapshot(session), seqs, maxBytes, options);
}

export function selectContinuationWave(session, options = {}) {
  return withReferencePolicy(options.policy, () => {
    const snapshot = createDshReadSnapshot(session, { includeVisible: true, endSeq: options.endSeq });
    if (session === snapshot) return wave.selectContinuationWave(snapshot, options);
    const planner = createContinuationWave({
      ...services,
      createMemorySelector: () => createSessionMemorySelector(session),
      createProgressSelector: () => createProgressSelector(session),
      collectWorkReport: (_, seqs) => collectWorkReport(session, seqs),
      residentConstraints: messages => residentConstraints(messages, session),
    });
    return planner.selectContinuationWave(snapshot, options);
  });
}
