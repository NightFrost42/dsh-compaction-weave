import * as core from './core/history-source.js';
import { createDshReadSnapshot, projectDshProvenance } from './dsh-snapshot.js';

export const { MAX_TOOL_SOURCE_EVENTS, MAX_TOOL_SOURCE_DEPTH } = core;

export function toolResultMessage(event) {
  if (event?.type === 'tool/result') return event.data?.message;
  return event?.kind ? core.toolResultMessage(event) : undefined;
}

export function resolveToolReplacementSource(event, getAt) {
  if (!event || !getAt) return null;
  if (event.kind) return core.resolveToolReplacementSource(event, getAt);
  let original;
  const match = core.resolveToolReplacementSource(projectDshProvenance(event), seq => {
    original = getAt(seq);
    return projectDshProvenance(original);
  });
  return match ? original : null;
}

export function createToolSourceBudgetTracker(session, options = {}) {
  return core.createToolSourceBudgetTracker(createDshReadSnapshot(session), options);
}

export function inspectToolSourceBudget(session, seqs, options = {}) {
  return core.inspectToolSourceBudget(createDshReadSnapshot(session), seqs, options);
}

export function historySourceSeqs(session, seqs, options = {}) {
  return core.historySourceSeqs(createDshReadSnapshot(session), seqs, options);
}
