// Resume requires an adapter-confirmed first step and the original arrival of
// every eligible delivery. Queue time after arrival never extends the idle gap.
// Eligibility for an agent wakeup confers no human permissions.

import { isForeignFoldMessage, isHumanMessage } from './provenance.js';

/** @import { UniversalMessage, UniversalSnapshot } from './types.js' */
/**
 * @typedef {UniversalMessage & {arrivedAt?:number}} IncomingMessage
 * @typedef {{idleNonHumanWakeupEnabled?:boolean}} IdleOptions
 */

/** @param {unknown} value @returns {value is number} */
export function isValidIdleTime(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// A legacy input may lack an authenticated actor. Its idle attribution is
// useful for preserving recent turns but never grants instruction authority.
/** @param {UniversalMessage} message */
export function isIdleUserInput(message) {
  return message.role === 'user' && message.kind === 'message' &&
    (message.rawMeta?.idleUserInput ?? isHumanMessage(message)) === true;
}

/** @param {IncomingMessage} message */
function canWakeAsAgent(message) {
  if (message?.kind !== 'message' || message.role !== 'user' || message.source?.actor !== 'agent') return false;
  const { kind, rawMeta } = message.source;
  if (kind && kind !== 'agent-message') return false;
  const source = message.rawMeta?.source;
  if (isForeignFoldMessage(message) || rawMeta?.outcome === 'canceled' || message.rawMeta?.outcome === 'canceled' ||
      (source && typeof source === 'object' && 'outcome' in source && source.outcome === 'canceled')) return false;
  return message.blocks.some(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim());
}

/** @param {number} lastActivitySeq @param {number} lastActivityAt @param {number} arrivedAt
 * @param {number} minutes @param {boolean} enabled @param {boolean} nonHuman */
export function computeIdleInterval(lastActivitySeq, lastActivityAt, arrivedAt, minutes, enabled, nonHuman) {
  const elapsedMs = arrivedAt - lastActivityAt;
  if (elapsedMs <= minutes * 60_000) return null;
  return { lastActivitySeq, lastActivityAt, arrivedAt, elapsedMs,
    ...(enabled && { trigger: nonHuman ? 'non-human-wakeup' : 'user' }) };
}

/** Incoming rows represent active deliveries. Use arrivedAt, or time when it is the arrival.
 * @param {UniversalSnapshot} snapshot @param {readonly IncomingMessage[]} incomingMessages
 * @param {number} minutes @param {number} now @param {IdleOptions} [options] */
export function evaluateIdleResumeFromSnapshot(snapshot, incomingMessages, minutes, now, options = {}) {
  const state = snapshot.turnState;
  if (state?.idleEligible !== true || state.compactedAfterLastActivity ||
      !Number.isSafeInteger(minutes) || minutes <= 0 || !isValidIdleTime(now)) return null;
  const { lastActivitySeq, lastActivityMs } = state;
  if (!isValidIdleTime(lastActivitySeq) || !isValidIdleTime(lastActivityMs) || !Array.isArray(incomingMessages)) return null;
  const enabled = options.idleNonHumanWakeupEnabled === true;
  const human = incomingMessages.filter(isHumanMessage);
  const nonHuman = enabled && !human.length;
  const incoming = nonHuman ? incomingMessages.filter(canWakeAsAgent) : human;
  if (!incoming.length) return null;
  let arrivedAt = now;
  for (const message of incoming) {
    const time = message.arrivedAt ?? message.time;
    if (!isValidIdleTime(time) || time > now) return null;
    arrivedAt = Math.min(arrivedAt, time);
  }
  return computeIdleInterval(lastActivitySeq, lastActivityMs, arrivedAt, minutes, enabled, nonHuman);
}
