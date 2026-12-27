// Expired-TTL progressive Context Collapse span selector and idle summary skip
// predicate. Runs strictly on uncollapsed raw prefixes (never collapsing leading
// system prompts or checkpoints), preserves balanced tool-call pairs and the
// strictest recent working tail, and keeps zero circular imports with engine.js.

import { indexVisibleMessages, extractMessageText } from './types.js';
import { normalizeToolBlocks } from './reference-input.js';
import { isIdleUserInput } from './idle.js';
import { approxTokens } from './meter.js';
import { buildToolPairingPrefix } from './selection.js';

/** @import { UniversalSnapshot, UniversalMessage } from './types.js' */
/**
 * @typedef {number|{seq:number,tokens?:number,heuristicTokens?:number}} NodePrice
 * @typedef {Map<number,number>|Record<string,number>} Prices
 * @typedef {{nodes?:NodePrice[],pricedBySeq?:Prices,totalTokens?:number}} Measurement
 * @typedef {NodePrice[]|Measurement|null|undefined} SurfaceInput
 * @typedef {{minTokens?:number,keepRecentTokens?:number,keepRecentTurns?:number,minSpanNodes?:number,
 *   minSpanTokens?:number,maxSpanTokens?:number,totalTokens?:number,measurement?:Measurement,
 *   pricedBySeq?:Prices,tokensBySeq?:Prices,nodeTokens?:Prices}} Options
 * @typedef {{contextCollapseEnabled?:boolean,contextCollapseMinTokens?:number,contextCollapseKeepRecentTokens?:number,
 *   contextCollapseKeepRecentTurns?:number,contextCollapseMinSpanNodes?:number,contextCollapseMinSpanTokens?:number,
 *   contextCollapseMaxSpanTokens?:number,idleFullSummaryEnabled?:boolean,idleCompactionMinTokens?:number,
 *   idleCompactionThresholdTokens?:number,thresholdTokens?:number,minimumReductionRatio?:number}} Policy
 * @typedef {{computeProseDensity:(text:string)=>number,isReference?:(message:UniversalMessage)=>boolean,
 *   readVisible?:(row:UniversalMessage)=>UniversalMessage}} CollapseServices
 * @typedef {{beforeTokens?:number,afterTokens?:number,beforeMicroTokens?:number,policy?:Policy,
 *   microResult?:{maskedCount?:number,shadowedTokenCount?:number}|null,
 *   collapseResult?:{status?:string,skipped?:boolean,afterTokens?:number,beforeTokens?:number}|false|null,
 *   thresholdTokens?:number}} IdleResults
 */

export const DEFAULT_CONTEXT_COLLAPSE_ENABLED = false;
export const DEFAULT_CONTEXT_COLLAPSE_MIN_TOKENS = 49152;
export const DEFAULT_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS = 32768;
export const DEFAULT_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS = 8192;
export const DEFAULT_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS = 2;
export const DEFAULT_CONTEXT_COLLAPSE_MIN_SPAN_NODES = 4;
export const DEFAULT_CONTEXT_COLLAPSE_MIN_SPAN_TOKENS = 4096;

/** @param {...unknown} values */
function pickNonNegativeFinite(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return null;
}

/** @param {...unknown} values */
function pickPositiveFinite(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return null;
}

/** @param {unknown} overrideVal @param {unknown} policyVal @param {number} fallback */
function resolveNonNegativeInt(overrideVal, policyVal, fallback) {
  for (const candidate of [overrideVal, policyVal]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
      return Math.floor(candidate);
    }
  }
  return fallback;
}

/** @param {Map<number,number>} target @param {Prices|undefined} source */
function ingestPriceMap(target, source) {
  if (!source) return;
  if (source instanceof Map) {
    for (const [seq, tokens] of source) {
      if (typeof seq === 'number' && typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) {
        target.set(seq, tokens);
      }
    }
    return;
  }
  if (typeof source === 'object' && !Array.isArray(source)) {
    for (const [rawSeq, tokens] of Object.entries(source)) {
      const seq = Number(rawSeq);
      if (Number.isInteger(seq) && typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) {
        target.set(seq, tokens);
      }
    }
  }
}

/** @param {Map<number,number>} target @param {NodePrice[]|undefined} nodes */
function ingestMeasuredNodes(target, nodes) {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || typeof node.seq !== 'number') continue;
    const cost =
      typeof node.tokens === 'number' && Number.isFinite(node.tokens) && node.tokens >= 0
        ? node.tokens
        : typeof node.heuristicTokens === 'number' && Number.isFinite(node.heuristicTokens) && node.heuristicTokens >= 0
          ? node.heuristicTokens
          : null;
    if (cost !== null) target.set(node.seq, cost);
  }
}

/** @param {UniversalMessage} row */
function messageTextForTokens(row) {
  if (row.rawMeta?.missingProjection) return '';
  return extractMessageText(row.role === 'tool' ? { ...row, blocks: normalizeToolBlocks(row.blocks) } : row);
}

/** @param {UniversalMessage} row */
function isCollapsed(row) {
  return row.kind === 'checkpoint' || row.kind === 'foreign-fold' || row.rawMeta?.checkpoint === true;
}

/** @param {UniversalSnapshot} snapshot @param {SurfaceInput} surfaceNodes @param {Options} options */
function normalizeSurfaceInput(snapshot, surfaceNodes, options) {
  const measurementArg =
    surfaceNodes && !Array.isArray(surfaceNodes) && typeof surfaceNodes === 'object' && Array.isArray(surfaceNodes.nodes)
      ? surfaceNodes
      : null;
  const rawNodes = Array.isArray(surfaceNodes)
    ? surfaceNodes
    : measurementArg
      ? measurementArg.nodes ?? []
      : surfaceNodes == null
        ? snapshot.visible.map(row => row.seq)
        : [];

  const pricedBySeq = new Map();
  ingestMeasuredNodes(pricedBySeq, rawNodes);
  if (measurementArg) {
    ingestPriceMap(pricedBySeq, measurementArg.pricedBySeq);
  }
  if (options?.measurement) {
    ingestPriceMap(pricedBySeq, options.measurement.pricedBySeq);
    ingestMeasuredNodes(pricedBySeq, options.measurement.nodes);
  }
  ingestPriceMap(pricedBySeq, options?.pricedBySeq);
  ingestPriceMap(pricedBySeq, options?.tokensBySeq);
  ingestPriceMap(pricedBySeq, options?.nodeTokens);

  const nodes = [];
  for (const item of rawNodes) {
    if (typeof item === 'number' && Number.isInteger(item)) {
      nodes.push(item);
    } else if (item && typeof item === 'object' && typeof item.seq === 'number' && Number.isInteger(item.seq)) {
      nodes.push(item.seq);
    }
  }

  return { nodes, pricedBySeq, measurementArg };
}

/**
 * Inspect an uncollapsed prefix in visible order. A caller may price a subset,
 * but an absent row must never be fetched from an archive to fill a gap.
 * @param {UniversalSnapshot|null} snapshot @param {SurfaceInput} surfaceNodes
 * @param {Policy} policy @param {Options} options @param {CollapseServices} services
 */
export function inspectContextCollapseSpan(snapshot, surfaceNodes, policy, options = {}, services) {
  if (policy?.contextCollapseEnabled !== true) {
    return { ok: false, reason: 'disabled', plan: null };
  }
  if (!snapshot || !Array.isArray(snapshot.visible)) {
    return { ok: false, reason: 'invalid-session', plan: null };
  }

  const { nodes, pricedBySeq, measurementArg } = normalizeSurfaceInput(snapshot, surfaceNodes, options);
  if (nodes.length === 0) {
    return { ok: false, reason: 'empty-surface', plan: null, totalTokens: 0 };
  }

  const minTokens = resolveNonNegativeInt(
    options?.minTokens,
    policy?.contextCollapseMinTokens,
    DEFAULT_CONTEXT_COLLAPSE_MIN_TOKENS,
  );
  const keepRecentTokens = resolveNonNegativeInt(
    options?.keepRecentTokens,
    policy?.contextCollapseKeepRecentTokens,
    DEFAULT_CONTEXT_COLLAPSE_KEEP_RECENT_TOKENS,
  );
  const keepRecentTurns = resolveNonNegativeInt(
    options?.keepRecentTurns,
    policy?.contextCollapseKeepRecentTurns,
    DEFAULT_CONTEXT_COLLAPSE_KEEP_RECENT_TURNS,
  );
  const minSpanNodes = resolveNonNegativeInt(
    options?.minSpanNodes,
    policy?.contextCollapseMinSpanNodes,
    DEFAULT_CONTEXT_COLLAPSE_MIN_SPAN_NODES,
  );
  const minSpanTokens = resolveNonNegativeInt(
    options?.minSpanTokens,
    policy?.contextCollapseMinSpanTokens,
    DEFAULT_CONTEXT_COLLAPSE_MIN_SPAN_TOKENS,
  );
  const maxSpanTokens = resolveNonNegativeInt(
    options?.maxSpanTokens,
    policy?.contextCollapseMaxSpanTokens,
    DEFAULT_CONTEXT_COLLAPSE_MAX_SPAN_TOKENS,
  );

  const index = indexVisibleMessages(snapshot.visible);
  /** @type {UniversalMessage[]} */
  const visible = [];
  for (const seq of nodes) {
    const row = index.get(seq);
    if (!row) return { ok: false, reason: 'invalid-session', plan: null };
    visible.push(row);
  }
  /** @type {Map<number,number>} */
  const tokenCache = new Map();
  const materialize = (/** @type {UniversalMessage} */ row) => services.readVisible?.(row) ?? row;
  const tokensOf = (/** @type {number} */ seq) => {
    const cached = tokenCache.get(seq);
    if (cached !== undefined) return cached;
    const priced = pricedBySeq.get(seq);
    let tokens;
    if (typeof priced === 'number' && Number.isFinite(priced) && priced >= 0) {
      tokens = priced;
    } else {
      const row = index.get(seq);
      tokens = row ? approxTokens(messageTextForTokens(materialize(row))) : 0;
    }
    tokenCache.set(seq, tokens);
    return tokens;
  };

  const measurementSource = options?.measurement ?? measurementArg;
  const measurementMatchesNodes =
    measurementSource &&
    typeof measurementSource.totalTokens === 'number' &&
    Number.isFinite(measurementSource.totalTokens) &&
    measurementSource.totalTokens >= 0 &&
    (!Array.isArray(measurementSource.nodes) ||
      (measurementSource.nodes.length === nodes.length &&
        measurementSource.nodes.every((node, idx) => {
          const seq = typeof node === 'number' ? node : node?.seq;
          return seq === nodes[idx];
        })));

  const totalTokens = pickNonNegativeFinite(
    options?.totalTokens,
    measurementMatchesNodes ? measurementSource.totalTokens : null,
  ) ?? nodes.reduce((sum, seq) => sum + tokensOf(seq), 0);

  if (totalTokens < minTokens) {
    return {
      ok: false,
      reason: 'below-min-tokens',
      plan: null,
      totalTokens,
      minTokens,
    };
  }

  let eligibleStartIdx = visible[0].role === 'system' ? 1 : 0;
  while (eligibleStartIdx < nodes.length) {
    if (!isCollapsed(visible[eligibleStartIdx])) break;
    eligibleStartIdx += 1;
  }
  if (eligibleStartIdx >= nodes.length) {
    return {
      ok: false,
      reason: 'no-uncollapsed-nodes',
      plan: null,
      totalTokens,
      protectedTailSeqs: [],
    };
  }

  let tokenCutoffIdx = nodes.length;
  if (keepRecentTokens > 0) {
    let keptTokens = 0;
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      keptTokens += tokensOf(nodes[i]);
      tokenCutoffIdx = i;
      if (keptTokens >= keepRecentTokens) break;
    }
  }

  let turnCutoffIdx = nodes.length;
  if (keepRecentTurns > 0) {
    let turnsSeen = 0;
    let matched = false;
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const row = visible[i];
      if (row.role !== 'user' || isCollapsed(row)) continue;
      const message = materialize(row);
      if (!isIdleUserInput(message) || services.isReference?.(message)) continue;
      turnsSeen += 1;
      if (turnsSeen >= keepRecentTurns) {
        turnCutoffIdx = i;
        matched = true;
        break;
      }
    }
    if (!matched) {
      turnCutoffIdx = 0;
    }
  }

  const protectedStartIdx = Math.min(tokenCutoffIdx, turnCutoffIdx);
  const protectedTailSeqs = nodes.slice(protectedStartIdx);
  if (protectedStartIdx <= eligibleStartIdx) {
    return {
      ok: false,
      reason: 'protected-tail',
      plan: null,
      totalTokens,
      protectedTailSeqs,
    };
  }

  let balance;
  try {
    balance = buildToolPairingPrefix(visible);
  } catch {
    return { ok: false, reason: 'unbalanced-tool-pairing', plan: null, totalTokens, protectedTailSeqs };
  }
  if (balance[eligibleStartIdx] !== 0) {
    return {
      ok: false,
      reason: 'unbalanced-tool-pairing',
      plan: null,
      totalTokens,
      protectedTailSeqs,
    };
  }

  const eligibleEndLimit = protectedStartIdx - 1;
  let greedyEndIdx = eligibleStartIdx - 1;
  let accumulatedTokens = 0;
  for (let i = eligibleStartIdx; i <= eligibleEndLimit; i += 1) {
    if (isCollapsed(visible[i])) break;
    const nodeTokens = tokensOf(nodes[i]);
    if (accumulatedTokens + nodeTokens > maxSpanTokens) break;
    accumulatedTokens += nodeTokens;
    greedyEndIdx = i;
  }

  if (greedyEndIdx < eligibleStartIdx) {
    return {
      ok: false,
      reason: 'exceeds-max-span-tokens',
      plan: null,
      totalTokens,
      protectedTailSeqs,
    };
  }

  let finalEndIdx = greedyEndIdx;
  while (finalEndIdx >= eligibleStartIdx && balance[finalEndIdx + 1] !== 0) finalEndIdx--;

  if (finalEndIdx < eligibleStartIdx) {
    return {
      ok: false,
      reason: 'unbalanced-tool-pairing',
      plan: null,
      totalTokens,
      protectedTailSeqs,
    };
  }

  let seqs = nodes.slice(eligibleStartIdx, finalEndIdx + 1);
  if (seqs.length < minSpanNodes) {
    return {
      ok: false,
      reason: 'below-min-span-nodes',
      plan: null,
      totalTokens,
      protectedTailSeqs,
      candidateNodes: seqs.length,
      minSpanNodes,
    };
  }

  let spanTokens = 0;
  for (const seq of seqs) {
    spanTokens += tokensOf(seq);
  }
  if (spanTokens < minSpanTokens) {
    return {
      ok: false,
      reason: 'below-min-span-tokens',
      plan: null,
      totalTokens,
      protectedTailSeqs,
      candidateTokens: spanTokens,
      minSpanTokens,
    };
  }

  const totalLen = seqs.length;
  const prefTokens = new Float64Array(totalLen + 1);
  const prefWeight = new Float64Array(totalLen + 1);
  const prefWeightedDensity = new Float64Array(totalLen + 1);
  for (let k = 0; k < totalLen; k += 1) {
    const seq = nodes[eligibleStartIdx + k];
    const t = tokensOf(seq);
    const w = Math.max(1, t);
    const d = services.computeProseDensity(messageTextForTokens(materialize(visible[eligibleStartIdx + k])));
    prefTokens[k + 1] = prefTokens[k] + t;
    prefWeight[k + 1] = prefWeight[k] + w;
    prefWeightedDensity[k + 1] = prefWeightedDensity[k] + d * w;
  }

  let bestCutLen = totalLen;
  if (finalEndIdx > eligibleStartIdx) {
    for (let cutIdx = eligibleStartIdx; cutIdx < finalEndIdx; cutIdx += 1) {
      const cutLen = cutIdx - eligibleStartIdx + 1;
      if (cutLen < minSpanNodes) continue;
      const cutTokens = prefTokens[cutLen];
      if (cutTokens < minSpanTokens) continue;
      if (balance[cutIdx + 1] !== 0) continue;
      const prefixDensity = prefWeightedDensity[cutLen] / prefWeight[cutLen];
      const suffixWeight = prefWeight[totalLen] - prefWeight[cutLen];
      if (suffixWeight <= 0) continue;
      const suffixDensity = (prefWeightedDensity[totalLen] - prefWeightedDensity[cutLen]) / suffixWeight;
      if (prefixDensity <= 0.38 && suffixDensity >= 0.62 && suffixDensity - prefixDensity >= 0.25) {
        bestCutLen = cutLen;
      }
    }
  }

  if (bestCutLen < totalLen) {
    finalEndIdx = eligibleStartIdx + bestCutLen - 1;
    seqs = nodes.slice(eligibleStartIdx, finalEndIdx + 1);
    spanTokens = prefTokens[bestCutLen];
  }
  const avgDensity = prefWeight[bestCutLen] > 0
    ? Math.round((prefWeightedDensity[bestCutLen] / prefWeight[bestCutLen]) * 1000) / 1000
    : 0;

  const plan = {
    startSeq: seqs[0],
    endSeq: seqs.at(-1),
    seqs,
    tokens: spanTokens,
    protectedTailSeqs,
    minSpanTokens,
    maxSpanTokens,
    totalTokens,
  };
  Object.defineProperty(plan, 'avgDensity', { value: avgDensity, enumerable: false, configurable: true });

  const response = {
    ok: true,
    plan,
    ...plan,
  };
  Object.defineProperty(response, 'avgDensity', { value: avgDensity, enumerable: false, configurable: true });
  return response;
}

/** @param {UniversalSnapshot|null} snapshot @param {SurfaceInput} surfaceNodes
 * @param {Policy} policy @param {Options} options @param {CollapseServices} services */
export function selectContextCollapseSpan(snapshot, surfaceNodes, policy, options = {}, services) {
  return inspectContextCollapseSpan(snapshot, surfaceNodes, policy, options, services).plan;
}

/**
 * Determine whether Tier 3 full idle LLM summary should be skipped after Tier 1
 * microcompact and/or Tier 2 Context Collapse, matching `_compactBeforeResume`
 * semantics against original pre-idle total tokens.
 * @param {IdleResults} [results] @param {Policy} [defaults]
 */
export function shouldSkipFullIdleSummaryAfterCollapse({
  beforeTokens,
  afterTokens,
  beforeMicroTokens,
  policy,
  microResult,
  collapseResult,
  thresholdTokens,
} = {}, defaults = {}) {
  if ((policy?.idleFullSummaryEnabled ?? defaults.idleFullSummaryEnabled) === false) {
    return true;
  }

  const microApplied = Boolean(
    microResult &&
      ((typeof microResult.maskedCount === 'number' && microResult.maskedCount > 0) ||
        (typeof microResult.shadowedTokenCount === 'number' && microResult.shadowedTokenCount > 0)),
  );
  const collapseApplied = Boolean(
    collapseResult &&
      collapseResult?.status !== 'skipped' &&
      collapseResult?.skipped !== true,
  );
  const hasExplicitResults = microResult !== undefined || collapseResult !== undefined;
  if (hasExplicitResults && !microApplied && !collapseApplied) {
    return false;
  }

  const finalAfterTokens = pickNonNegativeFinite(afterTokens, collapseResult && collapseResult.afterTokens);
  const idleMinTokens = pickNonNegativeFinite(policy?.idleCompactionMinTokens) ?? 0;
  if (idleMinTokens > 0 && finalAfterTokens !== null && finalAfterTokens < idleMinTokens) {
    return true;
  }

  const originalBeforeTokens = pickPositiveFinite(beforeMicroTokens, beforeTokens, collapseResult && collapseResult.beforeTokens);
  if (originalBeforeTokens === null || finalAfterTokens === null) {
    return false;
  }

  const effectiveThreshold = pickPositiveFinite(
    thresholdTokens,
    policy?.idleCompactionThresholdTokens,
    policy?.thresholdTokens,
  );
  const netDelta = Math.max(0, originalBeforeTokens - finalAfterTokens);
  const savedTokens = collapseApplied
    ? netDelta
    : Math.max(netDelta, pickNonNegativeFinite(microResult?.shadowedTokenCount) ?? 0);
  const reducedRatio = savedTokens / originalBeforeTokens;
  const minRatio =
    typeof policy?.minimumReductionRatio === 'number' && Number.isFinite(policy.minimumReductionRatio)
      ? policy.minimumReductionRatio
      : defaults.minimumReductionRatio ?? 0.2;

  return reducedRatio >= minRatio && (effectiveThreshold === null || finalAfterTokens < effectiveThreshold);
}
