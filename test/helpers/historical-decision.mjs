// Build a persisted record from explicit event coordinates. No live selector
// is involved, so these recovery tests remain independent of current policy.
import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const fragmentHash = value => hash(value.normalize('NFC').trim().replace(/\s+/g, ' '));

export function historicalCancellation(session, seq, by, actorFragment) {
  const texts = id => session.eventAt(id).data.content.filter(b => b.type === 'text').map(b => b.text);
  const source = texts(seq), actor = texts(by);
  const byFragmentHash = fragmentHash(actorFragment ?? actor[0]);
  return [{
    seq, by, reason: 'cancelled', fragmentHash: fragmentHash(source[0]),
    sourcePart: { block: 0, start: 0, end: source[0].length }, byFragmentHash,
    sourceSha256: hash(JSON.stringify(source)), bySha256: hash(JSON.stringify(actor)),
  }, { seq: by, reason: 'cancellation-applied', fragmentHash: byFragmentHash }];
}
