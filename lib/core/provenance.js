// The typed actor is the authority boundary. A user role by itself can also
// carry reminders, imported context and agent deliveries. Opaque metadata
// cannot grant authority or override an unknown actor.

/** @import { UniversalMessage } from './types.js' */

/** @param {UniversalMessage} message */
export function isForeignFoldMessage(message) {
  return message.kind === 'foreign-fold' || Boolean(message.externalFold || message.rawMeta?.externalFold);
}

// A flattened or projected source can veto a human label, never confer one.
/** @param {UniversalMessage} message */
function getConflictingSourceKind(message) {
  const extra = message.rawMeta?.sourceKinds;
  if (extra !== undefined && !Array.isArray(extra)) return 'unknown';
  for (const kind of [message.source?.kind, message.sourceKind, ...(extra ?? [])]) {
    if (kind === undefined || kind === 'user' || kind === 'human') continue;
    return typeof kind === 'string' && kind ? kind : 'unknown';
  }
}

/** @param {UniversalMessage} message */
export function isHumanMessage(message) {
  return message?.role === 'user' && message.kind === 'message' && message.source?.actor === 'human' &&
    !isForeignFoldMessage(message) && !getConflictingSourceKind(message);
}

/** @param {UniversalMessage} message */
export function getUserSourceKind(message) {
  if (message.role !== 'user') return undefined;
  if (isForeignFoldMessage(message)) return 'external-fold';
  const conflict = getConflictingSourceKind(message);
  if (conflict) return conflict;
  if (isHumanMessage(message)) return message.source.kind ?? 'user';
  return message.source?.actor === 'agent' ? 'agent' : 'unknown';
}

/** @param {UniversalMessage} message @param {string} [referenceKind] */
export function classifyMessageChannel(message, referenceKind) {
  if (isForeignFoldMessage(message)) return { channel: 'external_fold', kind: 'external-fold' };
  if (message.kind === 'checkpoint') return { channel: 'checkpoint', kind: message.source?.kind ?? 'checkpoint' };
  if (message.role === 'tool') return { channel: 'untrusted_reference', kind: 'tool-result' };
  if (message.role !== 'user') {
    const channel = ['assistant', 'developer', 'system'].includes(message.role) ? message.role : 'other';
    return { channel, kind: channel };
  }
  const kind = getUserSourceKind(message);
  if (kind === 'retry') return { channel: 'retry', kind };
  if (referenceKind || !isHumanMessage(message)) return { channel: 'untrusted_reference', kind: referenceKind ?? kind };
  return { channel: 'verified_user_message', kind };
}
