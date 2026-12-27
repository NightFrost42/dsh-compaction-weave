// Select a contiguous prefix by visible position. Sequence numbers are opaque keys.
// A normal cut must balance its prefix. Recovery may instead require a valid tail.
// Turn membership and token measurements come from the caller, never a live log.

import { extractMessageText } from './types.js';

/** @import { UniversalMessage, UniversalSnapshot, CoreServices } from './types.js' */
/**
 * @typedef {readonly UniversalMessage[]} Visible
 * @typedef {{seq:number, tokens?:number}} Price
 * @typedef {{nodes:readonly (number|Price)[], pricedBySeq?:ReadonlyMap<number,number>,
 *   pricedNodes?:readonly Price[], totalTokens?:number}} Measurement
 * @typedef {{allowUnbalancedPrefix?:boolean, maxEndExclusiveIdx?:number, minStartIdx?:number,
 *   protectOpenTurn?:boolean, currentTotalTokens?:number, targetTokens?:number,
 *   estimatedCheckpointMargin?:number, minimumReductionRatio?:number,
 *   alignToCompletedAssistantBoundary?:boolean, estimateTokens?:CoreServices['estimateTokens'],
 *   resolveBalancePrefix?:()=>readonly number[],
 *   onBoundaryAlign?:(info:{boundaryAligned:true, startSeq:number, endSeq:number})=>void}} SelectionOptions
 * @typedef {(index:number)=>number} TokenCost
 */

/** @param {UniversalMessage} message */
export function computeToolPairingDelta(message) {
  if (message.pairingDelta !== undefined) return message.pairingDelta;
  let delta = 0;
  for (const block of message.blocks) {
    if (block.type === 'tool-call') delta++;
    if (block.type === 'tool-result') delta--;
  }
  return message.role === 'tool' && delta === 0 ? -1 : delta;
}

/** @param {Visible} visible */
export function buildToolPairingPrefix(visible) {
  const prefix = [0];
  for (const message of visible) {
    const balance = prefix[prefix.length - 1] + computeToolPairingDelta(message);
    if (balance < 0) {
      throw new Error(`tool-pairing balance: tool/result at surface seq ${message.seq} has no matching tool-call (corrupt surface)`);
    }
    prefix.push(balance);
  }
  return prefix;
}

/** @param {Visible} visible @param {number} idx @param {readonly number[]} [balancePrefix] */
export function isToolPairingBalancedBefore(visible, idx, balancePrefix) {
  return (balancePrefix ?? buildToolPairingPrefix(visible))[idx] === 0;
}

// A non-result boundary ends a run of results. The preceding calls must account
// for that entire run even if the net balance of a longer suffix would be zero.
/** @param {Visible} visible */
export function buildBalancedTailFlags(visible) {
  const flags = new Uint8Array(visible.length + 1);
  flags[visible.length] = 1;
  let needed = 0, valid = true;
  for (let i = visible.length - 1; i >= 0; i--) {
    const delta = computeToolPairingDelta(visible[i]);
    if (delta >= 0 && !visible[i].rawMeta?.missingEvent && needed !== delta) valid = false;
    needed -= delta;
    flags[i] = valid && needed === 0 ? 1 : 0;
  }
  return flags;
}

/** @param {string} text */
function estimateLocalTokens(text) {
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) ||
        (code >= 0xf900 && code <= 0xfaff)) cjk++;
  }
  return cjk + Math.ceil((text.length - cjk) / 4);
}

// Validate before asking an adapter for projected text. A stale meter must
// fail even if a missing or malformed row cannot be projected.
/** @param {Visible | readonly number[]} surface @param {Measurement} measurement */
export function assertMeasurementSurface(surface, measurement) {
  const measured = measurement?.nodes;
  if (!Array.isArray(measured) || measured.length !== surface.length ||
      surface.some((row, i) => (typeof measured[i] === 'number' ? measured[i] : measured[i]?.seq) !==
        (typeof row === 'number' ? row : row.seq))) {
    throw new Error('compaction: token-meter surface does not match the current session surface');
  }
}

/** @param {Visible} visible @param {Measurement} measurement @param {CoreServices['estimateTokens']} estimate */
function createTokenCost(visible, measurement, estimate = estimateLocalTokens) {
  assertMeasurementSurface(visible, measurement);
  /** @type {Map<number,number>} */
  const prices = new Map();
  if (measurement.pricedBySeq instanceof Map) {
    for (const [seq, tokens] of measurement.pricedBySeq) {
      if (typeof seq === 'number' && typeof tokens === 'number') prices.set(seq, tokens);
    }
  }
  for (const node of measurement.nodes) {
    if (typeof node === 'object' && typeof node.tokens === 'number' && Number.isFinite(node.tokens)) prices.set(node.seq, node.tokens);
  }
  if (Array.isArray(measurement.pricedNodes)) {
    for (const node of measurement.pricedNodes) {
      if (typeof node?.seq === 'number' && typeof node.tokens === 'number') prices.set(node.seq, node.tokens);
    }
  }
  /** @param {number} index */
  return function tokensAt(index) {
    const message = visible[index];
    const cost = prices.get(message.seq);
    if (cost !== undefined && Number.isFinite(cost) && cost >= 0) return cost;
    if (message.rawMeta?.unpricedTextUnavailable) return 0;
    const text = extractMessageText(message);
    return text ? estimate(text) : 0;
  };
}

/** @param {TokenCost} tokensAt @param {number} start @param {number} end */
function computeSpanTokens(tokensAt, start, end) {
  let total = 0;
  for (let i = start; i < end; i++) total += tokensAt(i);
  return total;
}

/**
 * @param {UniversalSnapshot} snapshot @param {Measurement} measurement @param {SelectionOptions} options
 * @param {number} first @param {number} cut @param {TokenCost} tokensAt @param {readonly number[]} prefix
 */
function selectOpenTurnCut(snapshot, measurement, options, first, cut, tokensAt, prefix) {
  const { visible, turnState } = snapshot;
  const { openTurnStartSeq, openTurn } = turnState;
  if (openTurnStartSeq == null) return null;
  const { minStartIdx = 0, minimumReductionRatio = 0.2, estimatedCheckpointMargin = 0 } = options;
  const start = Number.isInteger(minStartIdx) ? Math.max(first, minStartIdx) : first;
  const anchor = visible.findIndex(message => message.seq === openTurnStartSeq);
  // A later minimum may cross both the anchor and a replacement from an older turn.
  const index = anchor >= start ? anchor : visible.findIndex((message, i) => i >= start &&
    (message.rawMeta?.inOpenTurn ?? (openTurn != null && message.turn === openTurn && message.kind === 'message')));
  if (index <= start || index >= cut || !isToolPairingBalancedBefore(visible, index, prefix)) return null;
  const { currentTotalTokens, targetTokens } = options;
  let total = Number.isFinite(currentTotalTokens) ? Number(currentTotalTokens) :
    Number.isFinite(measurement.totalTokens) ? Number(measurement.totalTokens) : 0;
  if (!(total > 0)) total += computeSpanTokens(tokensAt, 0, visible.length);
  const margin = Number.isFinite(estimatedCheckpointMargin) && estimatedCheckpointMargin >= 0 ? estimatedCheckpointMargin : 0;
  const ratio = minimumReductionRatio > 0 && minimumReductionRatio < 1 && Number.isFinite(minimumReductionRatio)
    ? minimumReductionRatio : 0.2;
  const required = Math.max(1, Math.ceil(total * ratio), Number.isFinite(targetTokens) ? total - Number(targetTokens) : 0);
  return computeSpanTokens(tokensAt, start, index) - margin >= required ? index : null;
}

// An adapter may preserve an original speaker boundary on a synthetic row.
// A native checkpoint or state snapshot has no such boundary by default.
/** @param {UniversalMessage} message */
function getBoundaryRole(message) {
  return message.kind === 'message' ? message.role : message.rawMeta?.boundaryRole;
}

/**
 * @param {Visible} visible @param {number} first @param {number} cut
 * @param {TokenCost} tokensAt @param {readonly number[]} prefix
 */
function selectAssistantCut(visible, first, cut, tokensAt, prefix) {
  if (getBoundaryRole(visible[cut - 1]) !== 'user') return cut;
  const original = computeSpanTokens(tokensAt, first, cut);
  let steps = 0;
  for (let i = cut - 1; i > first && steps < 2; i--) {
    if (!isToolPairingBalancedBefore(visible, i, prefix)) continue;
    steps++;
    const candidate = visible[i - 1];
    if (getBoundaryRole(candidate) !== 'assistant' ||
        candidate.blocks.some(block => block.type === 'tool-call')) continue;
    return original <= 0 || computeSpanTokens(tokensAt, first, i) >= original * 0.7 ? i : cut;
  }
  return cut;
}

/**
 * Returns inclusive endpoints or null. Rejects stale measurements and corrupt tool prefixes.
 * @param {UniversalSnapshot} snapshot @param {Measurement} measurement @param {number} retainTokens
 * @param {SelectionOptions} [options]
 */
export function selectCompactableRangeFromSnapshot(snapshot, measurement, retainTokens, options = {}) {
  const { visible } = snapshot;
  const tokensAt = createTokenCost(visible, measurement, options.estimateTokens);
  const first = visible[0]?.role === 'system' ? 1 : 0;
  let cut = visible.length, kept = 0;
  // A manual zero budget still retains the final visible message.
  while (cut > first) {
    kept += tokensAt(--cut);
    if (kept >= retainTokens) break;
  }
  const { maxEndExclusiveIdx = cut } = options;
  if (Number.isInteger(maxEndExclusiveIdx)) cut = Math.max(first, Math.min(cut, maxEndExclusiveIdx));
  if (cut <= first) return null;

  if (options.allowUnbalancedPrefix === true) {
    const flags = buildBalancedTailFlags(visible);
    while (cut > first && !flags[cut]) cut--;
  } else {
    const prefix = options.resolveBalancePrefix?.() ?? buildToolPairingPrefix(visible);
    while (cut > first && !isToolPairingBalancedBefore(visible, cut, prefix)) cut--;
    if (cut <= first) return null;
    const anchored = options.protectOpenTurn === true
      ? selectOpenTurnCut(snapshot, measurement, options, first, cut, tokensAt, prefix) : null;
    if (anchored !== null) cut = anchored;
    else if (options.alignToCompletedAssistantBoundary === true) {
      const aligned = selectAssistantCut(visible, first, cut, tokensAt, prefix);
      if (aligned !== cut) options.onBoundaryAlign?.({
        boundaryAligned: true, startSeq: visible[first].seq, endSeq: visible[aligned - 1].seq,
      });
      cut = aligned;
    }
  }
  return cut > first ? { start: visible[first].seq, end: visible[cut - 1].seq } : null;
}
