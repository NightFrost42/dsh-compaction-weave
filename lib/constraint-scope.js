// Collect untrusted evidence for a selected span and its earlier originals.
// Traverse in source order, even when visible replacements reorder sequence keys.
// A foreign fold is a reference boundary and never contributes trusted parents.

import { isForeignFoldMessage } from './core/provenance.js';
import { createSnapshotReader, getCheckpointMetadata, readCompactionRecords } from './core/types.js';
import { isExternalFoldEvent, isReferenceContextKind, canGrantHumanAuthorization, getReferenceText } from './source-provenance.js';
import { blocksToText } from './meter.js';

function readLiveReference(session, seq) {
  const event = session.eventAt(seq);
  if (!event) return null;
  const fold = isExternalFoldEvent(event, session);
  const user = event.type === 'user/message';
  const kind = user ? event.data?.source?.kind : undefined;
  const known = event.type === 'tool/result' || fold || isReferenceContextKind(kind);
  let text;
  if (known || (user && kind !== 'compact-checkpoint')) {
    const message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data;
    if (known || !canGrantHumanAuthorization(event, message ?? event.data)) {
      text = typeof message?.content === 'string' ? message.content : blocksToText(message?.content);
    }
  }
  const shadowed = event.type === 'compaction/summary' ? event.data?.shadowedSeqs : null;
  return { text, parents: fold ? [] : [...(event.sourceEventSeqs ?? []), ...(shadowed ?? [])] };
}

function createReferenceReader(session) {
  if (!Array.isArray(session.visible)) return seq => readLiveReference(session, seq);
  const read = createSnapshotReader(session, 'reference');
  const bySeq = new Map(session.history?.compactionRecords?.map(record => [record.seq, record]));
  let byId;
  return seq => {
    const message = read(seq);
    if (message && isForeignFoldMessage(message)) {
      return { text: message.rawMeta?.missingProjection ? '' : getReferenceText(message), parents: [] };
    }
    const checkpoint = message?.kind === 'checkpoint';
    const meta = checkpoint ? getCheckpointMetadata(message) : message?.rawMeta;
    let record = bySeq.get(seq);
    if (!record && checkpoint && meta.compactionId != null) {
      byId ??= new Map(readCompactionRecords(session).map(item => [item.compactionId, item]));
      record = byId.get(meta.compactionId);
    }
    const reference = message && !checkpoint && (message.role === 'tool' || isReferenceContextKind(message.source?.kind) ||
      (message.role === 'user' && !canGrantHumanAuthorization(message)));
    const parents = Array.isArray(meta?.sourceEventSeqs) ? [...meta.sourceEventSeqs] : [];
    if (Array.isArray(meta?.shadowedSeqs)) {
      for (const parent of meta.shadowedSeqs) parents.push(parent);
    }
    const boundary = record?.seq ?? seq;
    if (Array.isArray(record?.shadowedSeqs) && Number.isSafeInteger(boundary) && boundary <= seq) {
      for (const parent of record.shadowedSeqs) if (parent < boundary) parents.push(parent);
    }
    return { text: reference && !meta?.missingProjection ? getReferenceText(message) : '', parents };
  };
}

export function collectReferenceMessages(session, seqs) {
  const read = createReferenceReader(session);
  const seen = new Set();
  const references = [];
  const pending = [...seqs].reverse();
  while (pending.length) {
    const seq = pending.pop();
    if (!Number.isSafeInteger(seq) || seen.has(seq)) continue;
    seen.add(seq);
    const row = read(seq);
    if (!row) continue;
    if (row.text) references.push({ seq, text: row.text });
    for (let i = row.parents.length - 1; i >= 0; i--) {
      const parent = row.parents[i];
      if (Number.isSafeInteger(parent) && parent < seq) pending.push(parent);
    }
  }
  return references;
}
