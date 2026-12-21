// Identify exact runtime snapshots in surface order. Only passive plain-text
// snapshots can be represented by a pointer. Host baselines and deltas retain
// their own semantics. This module never mutates surface or archive state.
import { isDeepStrictEqual } from 'node:util';

function isPlainSnapshot(message) {
  const source = message?.source;
  return (
    message?.role === 'user' &&
    source?.kind === 'runtime-context' &&
    !Object.hasOwn(source, 'baseline') &&
    !Object.hasOwn(source, 'changes') &&
    !source.archivedDuplicate &&
    Array.isArray(message.content) &&
    message.content.every((block) => block?.type === 'text' && typeof block.text === 'string')
  );
}

export function isSameRuntimeSnapshot(earlier, later) {
  return (
    isPlainSnapshot(earlier) &&
    isPlainSnapshot(later) &&
    isDeepStrictEqual(earlier.content, later.content) &&
    isDeepStrictEqual(earlier.source, later.source)
  );
}

// The text key only narrows candidates. Metadata equality is mandatory.
export function selectRepeatedRuntimeContexts(session, seqs) {
  const latest = new Map();
  const duplicates = new Map();
  if (typeof session?.eventAt !== 'function' || typeof session.deriveEventMessage !== 'function') return duplicates;
  for (let i = seqs.length - 1; i >= 0; i--) {
    const seq = seqs[i];
    const event = session.eventAt(seq);
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'runtime-context') continue;
    const message = session.deriveEventMessage(event);
    if (!isPlainSnapshot(message)) continue;
    const key = message.content.map((block) => block.text).join('\n');
    const matches = latest.get(key) ?? [];
    const found = matches.find((item) => isSameRuntimeSnapshot(message, item.message));
    if (found) duplicates.set(seq, found.seq);
    else {
      matches.push({ seq, message });
      latest.set(key, matches);
    }
  }
  return duplicates;
}

export function buildRuntimeStub(original, seq, supersededBySeq, compactionId) {
  return {
    ...original,
    source: { kind: 'runtime-context', archivedDuplicate: true, supersededBySeq, compactionId },
    content: [
      {
        type: 'text',
        text: '[Repeated runtime-context at seq ' + supersededBySeq + '. Archived at ' + compactionId + ' seq=' + seq + '.]',
      },
    ],
  };
}
