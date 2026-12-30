// Bind host snapshots, source layouts and hashes to the core memory selector.
// Replay caches identify an unchanged prefix. They never replace live reads.
// Revision authority comes from projected source boundaries.

import { createHash } from 'node:crypto';
import { deriveCheckpointSourceMessage } from './checkpoint-source.js';
import { copyInstructionBoundaries, instructionRanges, instructionText, isReferencePrefixOnly, isSystemReminderOnly, projectInstructionBoundaries } from './instruction-source.js';
import { isReferenceContextKind, getExtraReferenceContextKey } from './reference-policy.js';
import { getSourceLayout, projectSourceLayout, restoreSourceLayout, sourceLayout, sourcePartCoordinates } from './source-refs.js';
import { canGrantHumanAuthorization } from './source-provenance.js';
import { traceStageSync } from './stage-trace.js';

import { createDshReadSnapshot, computeDshSnapshotVersion, projectDshRevisionSource } from './dsh-snapshot.js';
import { createMemoryPolicy, selectRevisionSource as selectSource } from './core/memory-policy.js';

export { SHORT_QUOTE_MAX_TOKENS, SHORT_QUOTE_MAX_BYTES, boundMemoryQuotes,
  boundContinuationRequirements, buildOversizedQuoteExcerpts, deduplicateNotes, capPolicyLines } from './core/memory-policy.js';

const policy = createMemoryPolicy({
  canGrantHumanAuthorization: message => canGrantHumanAuthorization(null, message),
  sha256: text => createHash('sha256').update(text).digest('hex'),
  copyInstructionBoundaries, instructionRanges, instructionText, isReferencePrefixOnly, isSystemReminderOnly, projectInstructionBoundaries,
  isReferenceContextKind, getExtraReferenceContextKey,
  getSourceLayout, projectSourceLayout, restoreSourceLayout, sourceLayout, sourcePartCoordinates,
  traceStageSync,
});
export const { restoreMemorySource, removeConsumedCancellations,
  selectMemoryMessages, memoryRequirements, memoryPolicyInstruction } = policy;

const snapshots = new WeakMap();
// An append changes the read version without changing the replayed prefix.
// Retain only the cache identity. Every read still uses the current snapshot.
const replayRevisions = new WeakMap();

function replayRevision(input) {
  if (!input || Array.isArray(input.visible) || !Number.isFinite(input.seq)) return;
  const prior = replayRevisions.get(input);
  const generation = input.surface?.replaceGeneration ?? 0;
  const revision = prior && prior.generation === generation && prior.length <= input.seq ? prior : { generation };
  revision.length = input.seq;
  replayRevisions.set(input, revision);
  return revision;
}

function memorySnapshot(input) {
  if (!input || Array.isArray(input.visible)) return input;
  const cached = snapshots.get(input);
  if (cached && cached.snapshotVersion === computeDshSnapshotVersion(input)) return cached;
  const snapshot = createDshReadSnapshot(input, { readSource: deriveCheckpointSourceMessage });
  if (Number.isFinite(input.seq)) snapshots.set(input, snapshot);
  return snapshot;
}

export function selectRevisionSource(event, message, projected = event?.data) {
  const row = event?.type ? projectDshRevisionSource(null, event, projected) : event;
  return selectSource(row, message);
}

export function memorySourceRefs(messages, session, delegatedTask = null) {
  return policy.memorySourceRefs(messages, memorySnapshot(session), delegatedTask);
}

export function memoryDecisionsForSource(decisions, session) {
  return policy.memoryDecisionsForSource(decisions, memorySnapshot(session));
}

export function restoreRetiredDecisionsBatch(checkpointEntries, session) {
  return policy.restoreRetiredDecisionsBatch(checkpointEntries, memorySnapshot(session), replayRevision(session));
}

export function restoreRetiredDecisions(decisions, session, checkpointSeq) {
  return restoreRetiredDecisionsBatch([{ checkpointSeq, decisions }], session);
}
