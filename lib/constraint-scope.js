import { collectRevisions } from './memory-policy.js';
import { auditCompaction } from './audit.js';
import { isExternalFoldEvent, isReferenceContextKind, sourceKindOf, canGrantHumanAuthorization } from './source-provenance.js';
import { isReferencePrefixOnly, isSystemReminderOnly } from './instruction-source.js';
import { blocksToText } from './meter.js';

export function collectReferenceMessages(session, seqs) {
  const seen = new Set();
  const references = [];
  const pending = [...seqs].reverse();
  while (pending.length) {
    const seq = pending.pop();
    if (!Number.isSafeInteger(seq) || seen.has(seq)) continue;
    seen.add(seq);
    const event = session.eventAt(seq);
    if (!event) continue;
    const externalFold = isExternalFoldEvent(event, session);
    const kind = sourceKindOf(session, seq);
    const knownRef = event.type === 'tool/result' || externalFold || isReferenceContextKind(kind);
    let message;
    let untrustedUser = false;
    if (!knownRef && event.type === 'user/message' && kind !== 'compact-checkpoint') {
      message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data;
      untrustedUser = !canGrantHumanAuthorization(event, message ?? event.data);
    }
    if (knownRef || untrustedUser) {
      message ??= typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data;
      const text = typeof message?.content === 'string' ? message.content : blocksToText(message?.content);
      if (text) references.push({ seq, text });
    }
    if (externalFold) continue;
    const parents = [...(event.sourceEventSeqs ?? []), ...(event.type === 'compaction/summary' ? (event.data?.shadowedSeqs ?? []) : [])];
    for (let i = parents.length - 1; i >= 0; i -= 1) {
      if (Number.isSafeInteger(parents[i]) && parents[i] < seq) pending.push(parents[i]);
    }
  }
  return references;
}

export function auditMemorySelection({ selection, coverageScope = 'all', ...options }) {
  const isIgnored = (m) => Boolean(m?.externalFold) || isSystemReminderOnly(m) || isReferencePrefixOnly(m);
  const active = (selection.active ?? []).filter((m) => !isIgnored(m));
  const retained = (selection.retained ?? []).filter((m) => !isIgnored(m));
  const excluded = [...(selection.active ?? []), ...(selection.retained ?? [])].filter(isIgnored);
  const local = new Set(active.map((m) => m.seq));
  const userMessages = [...active, ...retained].sort((a, b) => a.seq - b.seq);
  const excludedRefs = excluded.map((m) => ({ seq: m.seq, text: m.text ?? '' })).filter((i) => i.text);
  const rawOptionRefs = options.referenceMessages;
  const referenceMessages =
    typeof rawOptionRefs === 'function'
      ? () => {
          const base = rawOptionRefs();
          if (!Array.isArray(base) || base.length === 0) return excludedRefs;
          return excludedRefs.length > 0 ? [...base, ...excludedRefs] : base;
        }
      : [
          ...(rawOptionRefs ?? []),
          ...excludedRefs,
        ];
  const provenanceUserMessages = Array.isArray(selection?.provenanceUserMessages) ? selection.provenanceUserMessages : undefined;
  const { revisions, revisedFields } = collectRevisions(userMessages, selection.decisions);
  const report = auditCompaction({
    ...options,
    userMessages,
    revisedFields,
    provenanceUserMessages,
    referenceMessages,
    retiredDecisions: selection.provenanceRetiredDecisions ?? selection.decisions ?? [],
  });
  const normalizedScope = coverageScope === 'recent' || coverageScope === 'span-new' || coverageScope === 'all' ? coverageScope : 'all';
  const enforcedSeqs =
    normalizedScope === 'recent'
      ? (selection.recentWindowSeqs instanceof Set ? selection.recentWindowSeqs : local)
      : normalizedScope === 'span-new'
        ? (selection.directSpanSeqs instanceof Set ? selection.directSpanSeqs : local)
        : local;
  const lost = [];
  const softCoverageLost = [];
  for (const item of report.lost) {
    if (item.reason !== 'coverage') { lost.push(item); continue; }
    if (!local.has(item.seq)) continue;
    if (enforcedSeqs.has(item.seq) || revisions.has(item.seq)) lost.push(item);
    else softCoverageLost.push(item);
  }
  return { ...report, lost, softCoverageLost, softCoverageCount: softCoverageLost.length, coverageScope: normalizedScope };
}
