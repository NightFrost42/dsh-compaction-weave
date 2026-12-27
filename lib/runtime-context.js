// Identify exact runtime snapshots in surface order. Only passive plain-text
// snapshots can be represented by a pointer. Host baselines and deltas retain
// their own semantics. This module never mutates surface or archive state.
import { isDeepStrictEqual } from 'node:util';
import { createMessageReader } from './dsh-snapshot.js';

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

// The existing comparator expects the original producer metadata, including
// the presence (even with an undefined value) of baseline and changes.
function getRuntimeSnapshot(row) {
  if (row?.kind !== 'state-snapshot' || row.rawMeta?.nonArrayContent || row.rawMeta?.invalidBlocks) return null;
  const meta = row.rawMeta;
  // The comparator reserves kind for the runtime envelope. Keep the entire
  // native source alongside its baseline and delta flags for exact equality.
  const original = meta?.source ?? { ...row.source.rawMeta, universalSource: row.source };
  const projected = meta && Object.hasOwn(meta, 'projectedSource');
  const role = meta && Object.hasOwn(meta, 'projectedRole') ? meta.projectedRole : 'user';
  const source = projected ? meta.projectedSource : { ...original, kind: 'runtime-context' };
  return { role, content: row.blocks, source };
}

// The text key only narrows candidates. Metadata equality is mandatory.
export function selectRepeatedRuntimeContexts(sessionOrSnapshot, seqs) {
  const latest = new Map();
  const duplicates = new Map();
  const readMessage = createMessageReader(sessionOrSnapshot, seqs, { purpose: 'runtime' });
  for (let i = seqs.length - 1; i >= 0; i--) {
    const seq = seqs[i];
    const message = getRuntimeSnapshot(readMessage(seq));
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
