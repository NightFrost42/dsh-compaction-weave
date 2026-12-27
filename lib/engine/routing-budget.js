// Token measurement, target/policy routing, spec resolution, and budget/overflow guards.
// All functions accept `engine` as 1st parameter and NEVER import `../engine.js`.

import { addBoundedSet } from '../collections.js';
import {
  isBiliProxyPreflightError,
  isNonSnippableCompactionError,
  isWindowOverflowError,
} from '../bili-conflict.js';
import { DEFAULT_CONFIG, EXPLICIT_CONFIG_KEYS, resolveEffectiveMinimumReductionRatio, resolveTargetPolicy } from '../config.js';
import { noteDiagnosticWindowLookupFailure, sanitizeWindowLookupFailure } from '../failure-diagnostics.js';
import {
  commitVisibleImageOffload,
  isImageOffloadRequiredError,
  isUpstreamMultimodal400Error,
  planVisibleImageOffload,
} from '../image-budget.js';
import {
  estimateContentTokens,
  estimateHostHeuristicMessage,
  estimateMessageTokens,
  safeSessionRequestHeader,
} from '../meter.js';
import { commitPersistedOutput, planPersistedOutput } from '../persisted-output.js';
import { isProtectedReasoningBlock, isReasoningBlock } from '../reference-input.js';
import { inspectCompactionEntryState, selectCompactableRange } from '../region.js';
import { traceStageAsync, traceStagePoint } from '../stage-trace.js';
import {
  isOutputTokenTruncationError,
  latestDurableTarget,
  liveModelSelectionTarget,
  resolveSummaryTargets,
} from '../summary.js';
import {
  contextWindowOf, defaultMaxTokensOf, lockWindow, lookupProviderWindow,
  resolveEffectiveCompactSpec, resolveScaledReservedCompletionTokens,
} from '../window.js';
import {
  captureSessionSurfaceSnapshot,
  isAbortError,
  nextCompactionId,
  sameSessionSurfaceSnapshot,
} from './shared.js';

export async function measure(engine, session) {
  const store = engine._preStepCache?.getStore();
  if (store && session && typeof session === 'object') {
    const entry = store.measures.get(session);
    if (
      entry &&
      entry.meter === engine.ctx.tokenMeter &&
      entry.measureFn === engine.ctx.tokenMeter?.measure &&
      sameSessionSurfaceSnapshot(entry.snap, session)
    ) {
      return entry.result;
    }
  }
  const snapBefore =
    store && session && typeof session === 'object' ? captureSessionSurfaceSnapshot(session) : null;
  const result = await traceStageAsync(
    'measure',
    { surfaceLen: session?.surface?.nodes?.length ?? 0 },
    () => engine._measureInner(session),
    (res) => {
      if (!res) return { ok: false };
      const breakdown = inspectSurfaceReasoningBreakdown(session, res.nodes, res);
      return {
        nodes: res.nodes?.length ?? 0,
        total: res.totalTokens,
        meterTokens: breakdown.meterTokens,
        baselineTokens: breakdown.baselineTokens,
        baselineKind: breakdown.baselineKind,
        priorTurnReasoningTokens: breakdown.priorTurnUnsignedReasoningTokens,
        currentTurnReasoningTokens: breakdown.currentTurnUnsignedReasoningTokens,
        signedReasoningTokens: breakdown.signedReasoningTokens,
      };
    },
  );
  if (
    result !== null &&
    store &&
    snapBefore &&
    session &&
    typeof session === 'object' &&
    sameSessionSurfaceSnapshot(snapBefore, session)
  ) {
    store.measures.set(session, {
      meter: engine.ctx.tokenMeter,
      measureFn: engine.ctx.tokenMeter?.measure,
      snap: snapBefore,
      result,
    });
  }
  return result;
}

export async function measureInner(engine, session) {
  const meter = engine.ctx.tokenMeter;
  if (!meter || typeof meter.measure !== 'function') return null;
  try {
    const measurement = await meter.measure(session);
    if (!measurement || typeof measurement !== 'object') return null;

    const rawNodes = Array.isArray(measurement.nodes) ? measurement.nodes : [];
    const nodes = [];
    const priced = new Map();
    for (const node of rawNodes) {
      if (typeof node === 'number') {
        nodes.push(node);
        continue;
      }
      if (!node || typeof node !== 'object' || typeof node.seq !== 'number') continue;
      nodes.push(node.seq);
      const cost =
        typeof node.tokens === 'number' && Number.isFinite(node.tokens) ? node.tokens : node.heuristicTokens;
      if (typeof cost === 'number' && Number.isFinite(cost)) priced.set(node.seq, cost);
    }
    if (nodes.length === 0 && Array.isArray(session.surface?.nodes)) {
      nodes.push(...session.surface.nodes);
    }

    const totalTokens =
      typeof measurement.totalTokens === 'number'
        ? measurement.totalTokens
        : typeof measurement.total === 'number'
          ? measurement.total
          : 0;

    let pricedCount = 0;
    let heuristicCount = 0;
    for (const node of rawNodes) {
      if (!node || typeof node !== 'object') continue;
      const heuristic = node.heuristicTokens;
      const tokens = node.tokens;
      const hasTokens = typeof tokens === 'number' && Number.isFinite(tokens);
      const hasHeuristic = typeof heuristic === 'number' && Number.isFinite(heuristic);
      if (!hasTokens && !hasHeuristic) continue;
      if (!hasTokens) {
        heuristicCount += 1;
        continue;
      }
      if (!hasHeuristic || tokens !== heuristic) pricedCount += 1;
      else heuristicCount += 1;
    }
    const baselineKind = measurement.baseline?.kind;
    const precision =
      pricedCount === 0 && heuristicCount === 0
        ? baselineKind === 'usage'
          ? 'priced'
          : 'unknown'
        : heuristicCount === 0
          ? 'priced'
          : pricedCount === 0
            ? baselineKind === 'usage'
              ? 'mixed'
              : 'heuristic'
            : 'mixed';

    engine._lastPriced = engine._lastPriced ?? new WeakMap();
    engine._lastPriced.set(session, priced);
    engine._lastPrecision = engine._lastPrecision ?? new WeakMap();
    engine._lastPrecision.set(session, precision);
    return { nodes, pricedBySeq: priced, totalTokens, precision, raw: measurement };
  } catch (error) {
    engine.log('warn', `token measurement failed: ${error?.message ?? error}`);
    return null;
  }
}

export function shadowedTokens(engine, session, shadowedSeqs) {
  const priced = engine._lastPriced?.get(session);
  let total = 0;
  for (const seq of shadowedSeqs) {
    const cost = priced?.get(seq);
    if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) {
      total += cost;
      continue;
    }
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined;
    const message =
      typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : undefined;
    if (cost === 0 && (!message || estimateHostHeuristicMessage(message) === 0)) {
      continue;
    }
    const meter = engine.ctx?.tokenMeter;
    if (message && meter && typeof meter.estimateMessage === 'function') {
      try {
        const est = meter.estimateMessage(message);
        if (typeof est === 'number' && Number.isFinite(est) && est >= 0) {
          total += est;
          continue;
        }
      } catch {
        /* fall back to host heuristic */
      }
    }
    total += estimateHostHeuristicMessage(message);
  }
  return total;
}

const OFFICIAL_DEEPSEEK_PROVIDERS = new Set([
  'deepseek',
  'deepseek-official',
  'deepseek-api',
  'deepseek-account',
]);
const THIRD_PARTY_ADAPTER_HINTS_RE = /(?:openai[-_]?compat|vllm|ollama|openrouter|lmstudio|local)/i;

function isOfficialDeepSeekHostname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return hostname === 'api.deepseek.com' || hostname.endsWith('.deepseek.com');
}

function collectProviderMetadataObjects(engine, session, agent, provider) {
  const objs = [];
  const pushWithNested = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    objs.push(obj);
    if (obj.compat && typeof obj.compat === 'object') objs.push(obj.compat);
    if (obj.config && typeof obj.config === 'object') objs.push(obj.config);
  };
  const headerCfg = safeSessionRequestHeader(session)?.config;
  pushWithNested(headerCfg);
  pushWithNested(agent?.options);
  const llm = engine?.ctx?.llm;
  if (llm && typeof llm.listProviders === 'function') {
    try {
      const list = llm.listProviders();
      if (Array.isArray(list)) {
        const normProv = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
        for (const entry of list) {
          if (!entry || typeof entry !== 'object') continue;
          const entryId = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
          const entryProv = typeof entry.provider === 'string' ? entry.provider.trim().toLowerCase() : '';
          if (normProv && (entryId === normProv || entryProv === normProv)) {
            pushWithNested(entry);
          }
        }
      }
    } catch {
      /* ignore provider enumeration failure */
    }
  }
  return objs;
}

function isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent) {
  const resolved = typeof engine?._resolveTargetRoute === 'function' ? engine._resolveTargetRoute(agent) : null;
  const headerCfg = safeSessionRequestHeader(session)?.config;
  const providerRaw =
    resolved?.provider ??
    (typeof headerCfg?.provider === 'string' ? headerCfg.provider : undefined) ??
    (typeof agent?.options?.provider === 'string' ? agent.options.provider : undefined);
  const normProvider = typeof providerRaw === 'string' ? providerRaw.trim().toLowerCase() : '';
  if (!normProvider || !OFFICIAL_DEEPSEEK_PROVIDERS.has(normProvider)) return false;

  if (typeof headerCfg?.provider === 'string' && headerCfg.provider.trim()) {
    const normHeaderProvider = headerCfg.provider.trim().toLowerCase();
    if (!OFFICIAL_DEEPSEEK_PROVIDERS.has(normHeaderProvider)) return false;
  }

  const metaObjects = collectProviderMetadataObjects(engine, session, agent, normProvider);
  for (const obj of metaObjects) {
    if (obj.requiresThinkingAsText === true || obj.requiresReasoningContentOnAssistantMessages === true) {
      return false;
    }
    if (
      (typeof obj.proxyTarget === 'string' && obj.proxyTarget.trim().length > 0) ||
      (typeof obj.via === 'string' && obj.via.trim().length > 0)
    ) {
      return false;
    }
    const rawUrl = obj.baseURL ?? obj.baseUrl ?? obj.endpoint ?? obj.url;
    const urlCheck = isOfficialDeepSeekHostname(rawUrl);
    if (urlCheck === false) return false;
    const adapterHint = [obj.type, obj.adapter, obj.protocol].filter((v) => typeof v === 'string').join(' ');
    if (adapterHint && THIRD_PARTY_ADAPTER_HINTS_RE.test(adapterHint) && urlCheck !== true) {
      return false;
    }
  }
  return true;
}

/**
 * Estimate a single reasoning/thinking content block using the caller's tokenMeter when present,
 * falling back to host heuristic minus per-message envelope overhead.
 */
function estimateReasoningBlockTokens(block, tokenMeter = null) {
  if (typeof tokenMeter?.estimateMessage === 'function') {
    try {
      const withBlock = tokenMeter.estimateMessage({ role: 'assistant', content: [block] });
      if (typeof withBlock === 'number' && Number.isFinite(withBlock) && withBlock > 0) {
        let overhead = 0;
        try {
          const emptyVal = tokenMeter.estimateMessage({ role: 'assistant', content: [] });
          if (typeof emptyVal === 'number' && Number.isFinite(emptyVal) && emptyVal >= 0 && emptyVal <= withBlock) {
            overhead = emptyVal;
          }
        } catch {
          overhead = 0;
        }
        return Math.max(0, Math.round(withBlock - overhead));
      }
    } catch {
      // Fall through to host heuristic below.
    }
  }
  return Math.max(0, estimateHostHeuristicMessage({ role: 'assistant', content: [block] }) - 4);
}

/**
 * Pure read-only scan separating visible `assistant/message` reasoning/thinking tokens
 * into prior-turn unsigned, current-turn unsigned, and signed/encrypted/redacted buckets,
 * alongside raw meter baseline telemetry.
 */
export function inspectSurfaceReasoningBreakdown(session, nodes = undefined, measurement = null, tokenMeter = null) {
  const rawNodes = Array.isArray(nodes)
    ? nodes
    : Array.isArray(session?.surface?.nodes)
      ? session.surface.nodes
      : [];
  const surfaceNodes = rawNodes
    .map((item) => (typeof item === 'number' ? item : item?.seq))
    .filter((seq) => Number.isSafeInteger(seq) && seq >= 0);

  let lastRealUserIdx = -1;
  let lastRealUserSeq = null;
  for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
    const seq = surfaceNodes[i];
    const event = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (
      event?.type === 'user/message' &&
      event?.data?.source?.kind !== 'compact-checkpoint' &&
      event?.data?.message?.source?.kind !== 'compact-checkpoint'
    ) {
      lastRealUserIdx = i;
      lastRealUserSeq = seq;
      break;
    }
  }

  let priorTurnUnsignedReasoningTokens = 0;
  let currentTurnUnsignedReasoningTokens = 0;
  let signedReasoningTokens = 0;
  const priorUnsignedBySeq = new Map();
  const heurFullBySeq = new Map();

  for (let idx = 0; idx < surfaceNodes.length; idx += 1) {
    const seq = surfaceNodes[idx];
    const event = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (!event) continue;
    const message =
      typeof session?.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event?.data?.message ?? event?.data);
    if (!message || (event?.type !== 'assistant/message' && message.role !== 'assistant')) continue;
    if (!Array.isArray(message.content) || message.content.length === 0) continue;

    let priorSeqDeduct = 0;
    for (let blockIdx = 0; blockIdx < message.content.length; blockIdx += 1) {
      const block = message.content[blockIdx];
      if (!isReasoningBlock(block)) continue;
      const blockTokens = estimateReasoningBlockTokens(block, tokenMeter);
      if (isProtectedReasoningBlock(block, message, blockIdx)) {
        signedReasoningTokens += blockTokens;
      } else if (lastRealUserIdx >= 0 && idx < lastRealUserIdx) {
        priorTurnUnsignedReasoningTokens += blockTokens;
        priorSeqDeduct += blockTokens;
      } else {
        currentTurnUnsignedReasoningTokens += blockTokens;
      }
    }
    if (priorSeqDeduct > 0) {
      priorUnsignedBySeq.set(seq, priorSeqDeduct);
      heurFullBySeq.set(
        seq,
        tokenMeter ? estimateMessageTokens(message, tokenMeter) : estimateHostHeuristicMessage(message),
      );
    }
  }

  const rawBaseline = measurement?.raw?.baseline ?? measurement?.baseline;
  const meterTokens =
    typeof measurement?.totalTokens === 'number' && Number.isFinite(measurement.totalTokens)
      ? measurement.totalTokens
      : 0;
  const baselineKind =
    typeof rawBaseline?.kind === 'string' && rawBaseline.kind.trim().length > 0
      ? rawBaseline.kind.trim()
      : 'none';
  const baselineTokens =
    typeof rawBaseline?.tokens === 'number' && Number.isFinite(rawBaseline.tokens)
      ? rawBaseline.tokens
      : 0;
  const usage = rawBaseline?.usage;
  const wireInputTokens = canonicalWireInputTokens(
    usage,
    baselineKind === 'usage' && baselineTokens > 0 ? baselineTokens : null,
  );

  return {
    lastRealUserIdx,
    lastRealUserSeq,
    priorTurnUnsignedReasoningTokens,
    currentTurnUnsignedReasoningTokens,
    signedReasoningTokens,
    priorUnsignedBySeq,
    heurFullBySeq,
    meterTokens,
    baselineKind,
    baselineTokens,
    wireInputTokens,
  };
}

function resolveUsageBaselineCoveredThroughSeq(session, rawBaseline, surfaceNodes) {
  if (rawBaseline?.kind !== 'usage') return -1;
  if (Number.isSafeInteger(rawBaseline.coveredThroughSeq)) return rawBaseline.coveredThroughSeq;
  if (Number.isSafeInteger(rawBaseline.lastSeq)) return rawBaseline.lastSeq;
  if (Number.isSafeInteger(rawBaseline.anchorSeq)) return rawBaseline.anchorSeq;
  if (typeof session?.eventAt === 'function') {
    const maxSeq =
      typeof session.seq === 'number' && Number.isSafeInteger(session.seq) && session.seq > 0
        ? session.seq - 1
        : Array.isArray(surfaceNodes) && surfaceNodes.length > 0
          ? Math.max(...surfaceNodes)
          : -1;
    for (let seq = maxSeq; seq >= 0; seq -= 1) {
      const ev = session.eventAt(seq);
      if (ev?.type === 'assistant/message' && ev?.data?.usage !== undefined && ev.data.usage !== null) {
        return seq;
      }
    }
  }
  return Infinity;
}

const BPE_DRIFT_DEADZONE = 1.12;
const BPE_DRIFT_MAX_FACTOR = 1.65;
const BPE_DRIFT_DOWN_DEADZONE = 0.88;
const BPE_DRIFT_MIN_FACTOR = 0.65;
const BPE_DRIFT_DOWN_MIN_STREAK = 2;
const BPE_DRIFT_MIN_LOCAL_TOKENS = 12_000;
const BPE_DRIFT_SMALL_WINDOW_FLOOR_TOKENS = 4_000;
const BPE_DRIFT_THRESHOLD_RATIO = 0.35;

function ensureBpeDriftMap(engine) {
  if (!engine || typeof engine !== 'object') return null;
  if (!(engine._bpeDriftState instanceof WeakMap)) {
    engine._bpeDriftState = new WeakMap();
  }
  return engine._bpeDriftState;
}

function resolveBpeRouteKey(engine, session, agent = null, event = null) {
  const src = event?.data?.message?.source;
  let provider = typeof src?.provider === 'string' ? src.provider.trim() : '';
  let model = typeof src?.model === 'string' ? src.model.trim() : '';
  if (!provider || !model) {
    const resolved = typeof engine?._resolveTargetRoute === 'function' ? engine._resolveTargetRoute(agent) : null;
    if (!provider && typeof resolved?.provider === 'string') provider = resolved.provider.trim();
    if (!model && typeof resolved?.model === 'string') model = resolved.model.trim();
  }
  if (!provider || !model) {
    const hCfg = safeSessionRequestHeader(session)?.config;
    if (!provider && typeof hCfg?.provider === 'string') provider = hCfg.provider.trim();
    if (!model && typeof hCfg?.model === 'string') model = hCfg.model.trim();
  }
  if (!provider || !model) {
    if (!provider && typeof agent?.options?.provider === 'string') provider = agent.options.provider.trim();
    if (!model && typeof agent?.options?.model === 'string') model = agent.options.model.trim();
  }
  if (!provider && !model) return '';
  return `${provider.toLowerCase()}/${model.toLowerCase()}`;
}

function canonicalWireInputTokens(usage, hintPromptTokens = null) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.inputTokens;
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) {
    return null;
  }
  const cacheRead =
    typeof usage.cacheReadTokens === 'number' && Number.isFinite(usage.cacheReadTokens) && usage.cacheReadTokens > 0
      ? usage.cacheReadTokens
      : 0;
  const cacheWrite =
    typeof usage.cacheWriteTokens === 'number' && Number.isFinite(usage.cacheWriteTokens) && usage.cacheWriteTokens > 0
      ? usage.cacheWriteTokens
      : 0;
  const cacheTotal = cacheRead + cacheWrite;
  const disjointSum = input + cacheTotal;

  const total = usage.totalTokens;
  const output = usage.outputTokens;
  if (
    typeof total === 'number' &&
    Number.isFinite(total) &&
    total >= 0 &&
    typeof output === 'number' &&
    Number.isFinite(output) &&
    output >= 0
  ) {
    const promptFromTotal = total - output;
    if (promptFromTotal > 0) {
      return Math.abs(promptFromTotal - disjointSum) < Math.abs(promptFromTotal - input)
        ? disjointSum
        : input;
    }
  }

  if (cacheTotal === 0) return input;
  if (cacheTotal > input) return disjointSum;
  if (typeof hintPromptTokens === 'number' && Number.isFinite(hintPromptTokens) && hintPromptTokens > 0) {
    return Math.abs(hintPromptTokens - disjointSum) < Math.abs(hintPromptTokens - input)
      ? disjointSum
      : input;
  }
  return null;
}

function estimateHeaderSystemTokens(engine, session) {
  const headerSys = safeSessionRequestHeader(session)?.system;
  const tokenMeter = engine?.ctx?.tokenMeter ?? null;
  if (typeof headerSys === 'string' && headerSys.length > 0) {
    return estimateMessageTokens(
      {
        role: 'system',
        content: [{ type: 'text', text: headerSys }],
      },
      tokenMeter,
    );
  }
  if (Array.isArray(headerSys) && headerSys.length > 0) {
    return estimateMessageTokens({ role: 'system', content: headerSys }, tokenMeter);
  }
  return 0;
}

function estimateToolDefinitionsTokens(engine, session) {
  const tools = safeSessionRequestHeader(session)?.tools;
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  return estimateMessageTokens(
    {
      role: 'system',
      content: [{ type: 'text', text: JSON.stringify(tools) }],
    },
    engine?.ctx?.tokenMeter ?? null,
  );
}

function computeLocalPriorComparableTokens(engine, session, assistantSeq, agent, routeKey) {
  const tokenMeter = engine?.ctx?.tokenMeter ?? null;
  const rawNodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const priorSeqs = rawNodes.filter((s) => Number.isSafeInteger(s) && s >= 0 && s < assistantSeq);
  let localBodyTokens = 0;
  let visibleReplyFloor = 0;
  let hasSystemMessage = false;
  for (const seq of priorSeqs) {
    const ev = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
    if (!ev) continue;
    if (ev.type === 'system/message') hasSystemMessage = true;
    const msg =
      typeof session?.deriveEventMessage === 'function'
        ? session.deriveEventMessage(ev)
        : (ev.data?.message ?? ev.data);
    if (!msg || typeof msg !== 'object') continue;
    const localCost = estimateMessageTokens(msg, tokenMeter);
    localBodyTokens += localCost;
    // A prompt smaller than even one intact, same-route text reply can reflect
    // partial usage. Exclude reasoning and cap the check at our lowest local price.
    if (ev.type === 'assistant/message' && ev.surfaceOp === 'append' &&
        msg.source?.provider && msg.source?.model && Array.isArray(msg.content) &&
        msg.content.length && msg.content.every(block => block?.type === 'text') &&
        resolveBpeRouteKey(engine, session, agent, ev) === routeKey) {
      const usage = ev.data?.usage ?? msg.usage;
      const reasoning = usage?.reasoningTokens ?? 0;
      if (Number.isFinite(usage?.outputTokens) && Number.isFinite(reasoning) && reasoning >= 0) {
        const textTokens = Math.min(usage.outputTokens - reasoning, Math.floor(localCost * BPE_DRIFT_MIN_FACTOR));
        visibleReplyFloor = Math.max(visibleReplyFloor, textTokens);
      }
    }
  }
  if (!hasSystemMessage) {
    localBodyTokens += estimateHeaderSystemTokens(engine, session);
  }
  if (priorSeqs.length > 0 && isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent)) {
    const priorBreakdown = inspectSurfaceReasoningBreakdown(session, priorSeqs, null, tokenMeter);
    localBodyTokens = Math.max(0, localBodyTokens - priorBreakdown.priorTurnUnsignedReasoningTokens);
  }
  const toolDefTokens = estimateToolDefinitionsTokens(engine, session);
  return {
    localBodyTokens,
    visibleReplyFloor,
    toolDefTokens,
    localComparable: localBodyTokens + toolDefTokens,
  };
}

function getOrSyncBpeDriftState(engine, session, routeKey) {
  const map = ensureBpeDriftMap(engine);
  if (!map || !session || typeof session !== 'object') return null;
  let state = map.get(session);
  if (state && state.routeKey && routeKey && state.routeKey !== routeKey) {
    state = {
      routeKey,
      factor: 1.0,
      samples: 0,
      lowRatioStreak: 0,
      lastAssistantSeq: Number.isSafeInteger(state.lastAssistantSeq) ? state.lastAssistantSeq : -1,
    };
    map.set(session, state);
    return state;
  }
  if (!state) {
    state = { routeKey, factor: 1.0, samples: 0, lowRatioStreak: 0, lastAssistantSeq: -1 };
    map.set(session, state);
  } else if (!state.routeKey && routeKey) {
    state.routeKey = routeKey;
  }
  return state;
}

export function resetBpeDriftState(engine, session, { floorToCurrentSeq = false } = {}) {
  if (!session || typeof session !== 'object') return false;
  const map = ensureBpeDriftMap(engine);
  if (!map) return false;
  if (floorToCurrentSeq) {
    const prev = map.get(session);
    const prevSeq = Number.isSafeInteger(prev?.lastAssistantSeq) ? prev.lastAssistantSeq : -1;
    const sessionFloor = Number.isSafeInteger(session.seq) && session.seq > 0 ? session.seq - 1 : -1;
    map.set(session, {
      routeKey: '',
      factor: 1.0,
      samples: 0,
      lowRatioStreak: 0,
      lastAssistantSeq: Math.max(prevSeq, sessionFloor),
    });
    return true;
  }
  return map.delete(session);
}

export function decayBpeDriftOnStage2Commit(engine, session) {
  if (!session || typeof session !== 'object') return 1.0;
  const state = engine?._bpeDriftState?.get?.(session);
  if (!state) return 1.0;
  if (state.factor < 1.0) {
    // A replaced usage anchor leaves the new checkpoint priced by heuristics.
    state.factor = Math.min(1.0, Math.max(BPE_DRIFT_MIN_FACTOR, 1 - (1 - state.factor) * 0.8));
    state.lowRatioStreak = Math.min(state.lowRatioStreak ?? 0, 1);
  } else if (state.factor > 1.0) {
    state.factor = Math.max(1.0, Math.min(BPE_DRIFT_MAX_FACTOR, 1 + (state.factor - 1) * 0.5));
  }
  return state.factor;
}

export function recordBpeDriftFromAssistantEvent(engine, session, event, agent = null) {
  if (!session || typeof session !== 'object' || !event || event.type !== 'assistant/message') return null;
  if (!Number.isSafeInteger(event.seq) || event.seq < 0) return null;
  const usage = event.data?.usage ?? event.data?.message?.usage;
  const wireInputTokens = canonicalWireInputTokens(usage);
  if (wireInputTokens === null || wireInputTokens <= 0) return null;

  const routeKey = resolveBpeRouteKey(engine, session, agent, event);
  const state = getOrSyncBpeDriftState(engine, session, routeKey);
  if (!state) return null;
  if (event.seq <= state.lastAssistantSeq) return state;

  const { localBodyTokens, localComparable, visibleReplyFloor } = computeLocalPriorComparableTokens(
    engine,
    session,
    event.seq,
    agent,
    routeKey,
  );
  const thresholdTokens =
    engine?._lastThreshold?.get?.(session) ?? engine?._lastSpec?.get?.(session)?.thresholdTokens ?? 0;
  const hasThreshold = Number.isFinite(thresholdTokens) && thresholdTokens > 0;
  const minLocal = hasThreshold
    ? Math.max(
        BPE_DRIFT_SMALL_WINDOW_FLOOR_TOKENS,
        Math.floor(thresholdTokens * BPE_DRIFT_THRESHOLD_RATIO),
      )
    : BPE_DRIFT_MIN_LOCAL_TOKENS;
  state.lastAssistantSeq = event.seq;
  if (localComparable <= 0) return state;
  // Even a small prompt can invalidate a discount. Only learn from larger samples.
  if (wireInputTokens > localComparable) {
    state.lowRatioStreak = 0;
    state.factor = Math.max(1.0, state.factor);
  }
  if (localBodyTokens < minLocal) return state;

  const rawRatio = wireInputTokens / localComparable;
  if (rawRatio < BPE_DRIFT_DOWN_DEADZONE) {
    if (wireInputTokens < visibleReplyFloor) {
      state.lowRatioStreak = 0;
      return state;
    }
    state.lowRatioStreak = (state.lowRatioStreak ?? 0) + 1;
    if (state.lowRatioStreak >= BPE_DRIFT_DOWN_MIN_STREAK) {
      const downTarget = Math.max(BPE_DRIFT_MIN_FACTOR, 1 - (1 - rawRatio) * 0.85);
      state.factor = Math.max(BPE_DRIFT_MIN_FACTOR, Math.min(1.0, Math.min(state.factor, 1.0) * 0.75 + downTarget * 0.25));
      state.samples += 1;
    }
    return state;
  }

  if (rawRatio <= 1.0) {
    state.lowRatioStreak = 0;
    if (state.factor < 1.0) state.factor = Math.min(1.0, state.factor * 0.75 + 0.25);
    return state;
  }
  if (rawRatio <= BPE_DRIFT_DEADZONE) return state;

  const target = Math.min(BPE_DRIFT_MAX_FACTOR, 1 + (rawRatio - 1) * 0.9);
  state.factor = Math.max(1.0, Math.min(BPE_DRIFT_MAX_FACTOR, state.factor * 0.6 + target * 0.4));
  state.samples += 1;
  return state;
}

function maybeSupplementBpeDriftOnMeasure(engine, session, agent = null) {
  if (!session || typeof session !== 'object' || typeof session.eventAt !== 'function') return;
  const seqTotal = Number.isSafeInteger(session.seq) ? session.seq : 0;
  if (seqTotal <= 0) return;
  const routeKey = resolveBpeRouteKey(engine, session, agent, null);
  const existing = getOrSyncBpeDriftState(engine, session, routeKey);
  if (!existing) return;

  for (let seq = seqTotal - 1; seq >= 0; seq -= 1) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    if (ev.surfaceOp && ev.surfaceOp !== 'append') return;
    if (ev.type === 'assistant/message') {
      const usage = ev.data?.usage ?? ev.data?.message?.usage;
      if (canonicalWireInputTokens(usage) !== null) {
        const evRouteKey = resolveBpeRouteKey(engine, session, agent, ev);
        if (routeKey && evRouteKey && evRouteKey !== routeKey) return;
        if (seq > existing.lastAssistantSeq) {
          recordBpeDriftFromAssistantEvent(engine, session, ev, agent);
        }
        return;
      }
    }
  }
}

/**
 * Dual-view metering helper: preserves `measurement` as the authoritative gross ledger
 * and scales uncalibrated nodes for soft pressure. Hard request limits retain
 * upward corrections and exclude all downward BPE adjustments.
 */
export function resolveEffectiveCapacityMeasurement(engine, session, measurement, agent = null, { allowDownwardBpeDrift = true } = {}) {
  if (!measurement || typeof measurement !== 'object') {
    return {
      measurement,
      effectiveMeasurement: measurement,
      breakdown: null,
      staleAnchorRebasedTokens: 0,
      deductedReasoningTokens: 0,
      bpeDriftFactor: 1.0,
      bpeDriftAddedTokens: 0,
      bpeDriftReducedTokens: 0,
      hardBudgetTotalTokens: 0,
      effectiveCapacityMode: 'gross',
      grossTotalTokens: 0,
      effectiveTotalTokens: 0,
    };
  }
  const grossTotalTokens =
    typeof measurement.totalTokens === 'number' && Number.isFinite(measurement.totalTokens)
      ? measurement.totalTokens
      : 0;
  maybeSupplementBpeDriftOnMeasure(engine, session, agent);
  const routeKey = resolveBpeRouteKey(engine, session, agent, null);
  const driftState = getOrSyncBpeDriftState(engine, session, routeKey);
  const bpeDriftFactor = Number.isFinite(driftState?.factor)
    ? Math.max(allowDownwardBpeDrift ? BPE_DRIFT_MIN_FACTOR : 1.0, Math.min(BPE_DRIFT_MAX_FACTOR, driftState.factor))
    : 1.0;

  const breakdown = inspectSurfaceReasoningBreakdown(session, measurement.nodes, measurement);
  const rawBaseline = measurement.raw?.baseline ?? measurement.baseline;

  let usageAnchorShadowed = false;
  let staleAnchorRebasedTokens = 0;
  let deductedReasoningTokens = 0;
  let bpeDriftAddedTokens = 0;
  let bpeDriftReducedTokens = 0;
  let effectiveCapacityMode = 'gross';

  const rawSurfaceNodes = Array.isArray(measurement.nodes)
    ? measurement.nodes
    : Array.isArray(session?.surface?.nodes)
      ? session.surface.nodes
      : [];
  const surfaceNodes = rawSurfaceNodes
    .map((item) => (typeof item === 'number' ? item : item?.seq))
    .filter((seq) => Number.isSafeInteger(seq) && seq >= 0);

  const eligibleRoute =
    breakdown.priorTurnUnsignedReasoningTokens > 0 &&
    isOfficialDeepSeekPriorReasoningStrippedRoute(engine, session, agent);
  const usageAnchorSeq =
    breakdown.baselineKind === 'usage'
      ? resolveUsageBaselineCoveredThroughSeq(session, rawBaseline, surfaceNodes)
      : -1;

  // Detect orphaned host usage anchor: @deepseek-ai/dsh-token-meter only refreshes its
  // usage anchor on new assistant/message events and never invalidates it when a
  // surfaceOp:replace (compaction/full-fold) shadows that assistant/message. When the
  // shadowed turn carried a large provider-vs-heuristic gap (e.g. high-res screenshots),
  // meter.totalTokens retains that phantom delta until another turn succeeds — even when
  // the new checkpoint surface is slightly larger than the old anchor surface (e.g. +191
  // tokens) — which deadlocks guardRequestBudget / continuationBudget. Rebase from the
  // live surface + tools estimate whenever the anchor seq itself is absent from surfaceNodes.
  if (
    breakdown.baselineKind === 'usage' &&
    Number.isSafeInteger(usageAnchorSeq) &&
    usageAnchorSeq >= 0
  ) {
    const surfaceSet = new Set(surfaceNodes);
    if (!surfaceSet.has(usageAnchorSeq)) {
      usageAnchorShadowed = true;
      const rawSurfaceTokensVal = measurement.raw?.surfaceTokens ?? measurement.surfaceTokens;
      let liveSurfaceTokens = null;
      let hasSystemMessage = false;
      if (typeof session?.eventAt === 'function') {
        for (const seq of surfaceNodes) {
          if (session.eventAt(seq)?.type === 'system/message') {
            hasSystemMessage = true;
            break;
          }
        }
      }
      if (
        typeof rawSurfaceTokensVal === 'number' &&
        Number.isFinite(rawSurfaceTokensVal) &&
        rawSurfaceTokensVal >= 0
      ) {
        liveSurfaceTokens = rawSurfaceTokensVal;
      } else {
        let sum = 0;
        for (const seq of surfaceNodes) {
          const pricedCost = measurement.pricedBySeq?.get?.(seq);
          if (typeof pricedCost === 'number' && Number.isFinite(pricedCost) && pricedCost >= 0) {
            sum += pricedCost;
            continue;
          }
          const ev = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
          const msg =
            typeof session?.deriveEventMessage === 'function'
              ? session.deriveEventMessage(ev)
              : (ev?.data?.message ?? ev?.data);
          sum += msg ? estimateHostHeuristicMessage(msg) : 0;
        }
        liveSurfaceTokens = sum;
      }
      const headerSysTokens = hasSystemMessage ? 0 : estimateHeaderSystemTokens(engine, session);
      const toolsTokens = estimateToolDefinitionsTokens(engine, session);
      const rebasedBaseTotal = Math.max(0, Math.round(liveSurfaceTokens + headerSysTokens + toolsTokens));
      if (rebasedBaseTotal < grossTotalTokens) {
        staleAnchorRebasedTokens = grossTotalTokens - rebasedBaseTotal;
      }
    }
  }

  const effectiveBaselineKind = usageAnchorShadowed ? 'estimated' : breakdown.baselineKind;
  const coveredThroughSeq = effectiveBaselineKind === 'usage' ? usageAnchorSeq : -1;
  const bpeDriftScaledSeqs = bpeDriftFactor !== 1.0 ? new Set() : null;

  const effectivePricedBySeq =
    staleAnchorRebasedTokens > 0 || eligibleRoute || bpeDriftScaledSeqs
      ? new Map(measurement.pricedBySeq instanceof Map ? measurement.pricedBySeq : [])
      : null;
  if (effectivePricedBySeq) {
    for (const list of [measurement.nodes, measurement.pricedNodes]) {
      if (!Array.isArray(list)) continue;
      for (const node of list) {
        if (node && typeof node === 'object' && typeof node.seq === 'number' && !effectivePricedBySeq.has(node.seq)) {
          const cost =
            typeof node.tokens === 'number' && Number.isFinite(node.tokens)
              ? node.tokens
              : node.heuristicTokens;
          if (typeof cost === 'number' && Number.isFinite(cost)) {
            effectivePricedBySeq.set(node.seq, cost);
          }
        }
      }
    }
  }

  if (eligibleRoute && effectivePricedBySeq) {
    for (const [seq, rawDeduct] of breakdown.priorUnsignedBySeq.entries()) {
      if (effectiveBaselineKind === 'usage' && seq <= coveredThroughSeq) continue;
      if (rawDeduct <= 0) continue;
      const grossCost = effectivePricedBySeq.get(seq);
      let actualDeduct = rawDeduct;
      if (typeof grossCost === 'number' && Number.isFinite(grossCost) && grossCost >= 0) {
        const heurFull = breakdown.heurFullBySeq.get(seq) ?? 0;
        if (heurFull > 0 && grossCost !== heurFull) {
          actualDeduct = Math.min(grossCost, Math.floor((rawDeduct / heurFull) * grossCost));
        } else {
          actualDeduct = Math.min(grossCost, rawDeduct);
        }
        effectivePricedBySeq.set(seq, Math.max(0, grossCost - actualDeduct));
      }
      deductedReasoningTokens += actualDeduct;
    }
    const maxDeductible = Math.max(0, grossTotalTokens - staleAnchorRebasedTokens);
    deductedReasoningTokens = Math.min(deductedReasoningTokens, maxDeductible);
  }

  const discountingUsageTail = bpeDriftFactor < 1.0 && effectiveBaselineKind === 'usage';
  let uncalibratedPostAnchorTokens = 0;
  if (effectivePricedBySeq && bpeDriftScaledSeqs) {
    for (const seq of surfaceNodes) {
      if (effectiveBaselineKind === 'usage' && seq <= coveredThroughSeq) continue;
      let baseNodeCost = effectivePricedBySeq.get(seq);
      if (typeof baseNodeCost !== 'number' || !Number.isFinite(baseNodeCost) || baseNodeCost < 0) {
        const ev = typeof session?.eventAt === 'function' ? session.eventAt(seq) : undefined;
        const msg =
          typeof session?.deriveEventMessage === 'function'
            ? session.deriveEventMessage(ev)
            : (ev?.data?.message ?? ev?.data);
        baseNodeCost = msg ? estimateHostHeuristicMessage(msg) : 0;
      }
      if (baseNodeCost <= 0) continue;
      if (discountingUsageTail) uncalibratedPostAnchorTokens += baseNodeCost;
      const scaledCost = Math.round(baseNodeCost * bpeDriftFactor);
      const delta = scaledCost - baseNodeCost;
      if (bpeDriftFactor < 1 ? delta < 0 : delta > 0) {
        effectivePricedBySeq.set(seq, scaledCost);
        if (delta > 0) bpeDriftAddedTokens += delta;
        else bpeDriftReducedTokens -= delta;
        bpeDriftScaledSeqs.add(seq);
      }
    }
  }

  const baseTotal = Math.max(0, grossTotalTokens - staleAnchorRebasedTokens);
  const hardBudgetTotalTokens = Math.max(0, baseTotal - deductedReasoningTokens + bpeDriftAddedTokens);
  // The meter already includes removals since the usage anchor. Preserve only
  // its surviving contribution, including any costs outside the priced nodes.
  const usageFloor = discountingUsageTail
    ? Math.max(0, hardBudgetTotalTokens - uncalibratedPostAnchorTokens)
    : 0;
  const effectiveTotalTokens = Math.min(hardBudgetTotalTokens, Math.max(usageFloor, hardBudgetTotalTokens - bpeDriftReducedTokens));
  const driftApplied = bpeDriftAddedTokens > 0 || bpeDriftReducedTokens > 0;
  const effectiveMeasurement = {
    ...measurement,
    totalTokens: effectiveTotalTokens,
    effectiveBaselineKind,
    hardBudgetTotalTokens,
    bpeDriftReducedTokens,
  };
  if ((staleAnchorRebasedTokens > 0 || deductedReasoningTokens > 0 || driftApplied) && effectivePricedBySeq) {
    if (staleAnchorRebasedTokens > 0) {
      const suffixes = [];
      if (deductedReasoningTokens > 0) suffixes.push('prior-turn-deducted');
      if (driftApplied) suffixes.push('bpe-drift');
      effectiveCapacityMode =
        suffixes.length > 0
          ? `stale-usage-anchor-rebased-${suffixes.join('-')}`
          : 'stale-usage-anchor-rebased';
    } else {
      effectiveCapacityMode =
        deductedReasoningTokens > 0 && driftApplied
          ? 'deepseek-prior-turn-deducted-bpe-drift'
          : driftApplied
            ? 'bpe-drift-calibrated'
            : 'deepseek-prior-turn-deducted';
    }
    const syncNodeList = (list) =>
      Array.isArray(list)
        ? list.map((node) => {
            if (!node || typeof node !== 'object' || typeof node.seq !== 'number') return node;
            const adjusted = effectivePricedBySeq.get(node.seq);
            return typeof adjusted === 'number' && adjusted !== node.tokens
              ? { ...node, tokens: adjusted }
              : node;
          })
        : list;
    const adjustedNodes = syncNodeList(measurement.nodes);
    const adjustedPricedNodes = syncNodeList(measurement.pricedNodes);
    Object.assign(effectiveMeasurement, {
      nodes: adjustedNodes,
      ...(Array.isArray(measurement.pricedNodes) ? { pricedNodes: adjustedPricedNodes } : {}),
      pricedBySeq: effectivePricedBySeq,
      grossTotalTokens,
      grossPricedBySeq: measurement.pricedBySeq,
      staleAnchorRebasedTokens,
      deductedReasoningTokens,
      bpeDriftFactor,
      bpeDriftAddedTokens,
      ...(bpeDriftScaledSeqs ? { bpeDriftScaledSeqs } : {}),
      effectiveCapacityMode,
    });
  }

  traceStagePoint('effectiveCapacity', {
    meterTokens: breakdown.meterTokens,
    baselineTokens: breakdown.baselineTokens,
    baselineKind: breakdown.baselineKind,
    priorTurnReasoningTokens: breakdown.priorTurnUnsignedReasoningTokens,
    currentTurnReasoningTokens: breakdown.currentTurnUnsignedReasoningTokens,
    signedReasoningTokens: breakdown.signedReasoningTokens,
    effectiveTotalTokens,
    staleAnchorRebasedTokens,
    deductedReasoningTokens,
    bpeDriftFactor: Number(bpeDriftFactor.toFixed(4)),
    bpeDriftAddedTokens,
    bpeDriftReducedTokens,
    effectiveCapacityMode,
  });

  return {
    measurement,
    effectiveMeasurement,
    breakdown,
    staleAnchorRebasedTokens,
    deductedReasoningTokens,
    bpeDriftFactor,
    bpeDriftAddedTokens,
    bpeDriftReducedTokens,
    hardBudgetTotalTokens,
    effectiveCapacityMode,
    grossTotalTokens,
    effectiveTotalTokens,
  };
}

// Raw meter readings and older host adapters only carry totalTokens.
export function hardBudgetTokens(measurement) {
  return measurement?.hardBudgetTotalTokens ?? measurement?.totalTokens;
}

export function activeModelSelection(engine, agent) {
  const store = engine?._stepModelSelection?.getStore();
  if (!store?.selection) return undefined;
  if (store.agent && agent && store.agent === agent) return store.selection;
  if (store.session && agent?.session && store.session === agent.session) return store.selection;
  return undefined;
}

export function resolveSummaryTargetsForEngine(engine, policy, agent) {
  return resolveSummaryTargets({
    config: policy,
    agent,
    modelSelection: engine._activeModelSelection(agent),
  });
}

export function resolveTargetRoute(engine, agent, { preferRequestHeader = false } = {}) {
  if (preferRequestHeader) {
    const headerTarget = latestDurableTarget(agent);
    if (headerTarget) return { provider: headerTarget.provider, model: headerTarget.model };
  }
  const selected = liveModelSelectionTarget(agent, engine._activeModelSelection(agent));
  if (selected) {
    return { provider: selected.provider, model: selected.model };
  }
  const durable = latestDurableTarget(agent);
  if (durable) {
    return { provider: durable.provider, model: durable.model };
  }
  const liveProvider = typeof agent?.options?.provider === 'string' ? agent.options.provider.trim() : '';
  const liveModel = typeof agent?.options?.model === 'string' ? agent.options.model.trim() : '';
  return {
    provider: liveProvider || undefined,
    model: liveModel || undefined,
  };
}

export function resolvePolicy(engine, agent) {
  const { provider, model } = engine._resolveTargetRoute(agent);
  return resolveTargetPolicy(engine.config, provider, model);
}

/** Resolve and lock the route. Budget-only checks bypass retention and never replace a cached full spec. */
export async function resolveSpec(engine, agent, measurement, signal, { budgetOnly = false, preferRequestHeader = false } = {}) {
  const session = agent?.session;
  const preferHeaderFlag = Boolean(preferRequestHeader);
  const { provider, model } = engine._resolveTargetRoute(agent, { preferRequestHeader: preferHeaderFlag });
  const header = safeSessionRequestHeader(session);
  const headerMax = header?.config?.maxTokens;
  const headerProvider = typeof header?.config?.provider === 'string' ? header.config.provider : '';
  const headerModel = typeof header?.config?.model === 'string' ? header.config.model : '';
  const store = engine._preStepCache?.getStore();
  const isCurrentSpecEntry = entry => Boolean(
    entry &&
    entry.llm === engine.ctx.llm &&
    entry.resolveInfoFn === engine.ctx.llm?.resolveModelInfo &&
    entry.config === engine.config &&
    entry.preferRequestHeader === preferHeaderFlag &&
    entry.provider === (provider ?? '') &&
    entry.model === (model ?? '') &&
    entry.headerProvider === headerProvider &&
    entry.headerModel === headerModel &&
    entry.headerMax === headerMax &&
    sameSessionSurfaceSnapshot(entry.snap, session)
  );
  const cached = store && session && typeof session === 'object' ? store.specs.get(session) : null;
  if (isCurrentSpecEntry(cached)) {
    signal?.throwIfAborted?.();
    const spec = budgetOnly ? cached.budgetSpec : cached.fullSpec;
    if (spec) {
      if (!budgetOnly) {
        engine._lastSpec ??= new WeakMap();
        engine._lastSpec.set(session, cached.fullSpec);
      }
      engine._lastWindowLookupFailure ??= new WeakMap();
      if (spec.windowLookupFailure) {
        engine._lastWindowLookupFailure.set(session, spec.windowLookupFailure);
        noteDiagnosticWindowLookupFailure(spec.windowLookupFailure);
      } else {
        engine._lastWindowLookupFailure.delete(session);
      }
      return spec;
    }
  }
  const snapBefore =
    store && session && typeof session === 'object' ? captureSessionSurfaceSnapshot(session) : null;

  let adapterInfo;
  let rawWindowLookupFailure = null;
  if (provider && model) {
    if (typeof engine.ctx.llm?.resolveModelInfo !== 'function') {
      rawWindowLookupFailure = {
        reason: 'missing-resolver',
        provider,
        model,
        fallbackWindow: engine.config?.windowFallback,
        source: 'session-window',
      };
    } else {
      const resolveTimeoutMs = Math.max(
        100,
        Math.min(
          Number.isFinite(engine.config?.summaryTimeoutMs) ? engine.config.summaryTimeoutMs : 15000,
          15000,
        ),
      );
      const localController = new AbortController();
      const onParentAbort = () => localController.abort(signal?.reason);
      if (signal?.aborted) {
        localController.abort(signal.reason);
      } else if (typeof signal?.addEventListener === 'function') {
        signal.addEventListener('abort', onParentAbort, { once: true });
      }
      let timer = null;
      let onLocalAbort = null;
      const raceAbort = new Promise((_, reject) => {
        if (localController.signal.aborted) {
          reject(localController.signal.reason ?? Object.assign(new Error('resolveModelInfo aborted'), { code: 'ABORTED' }));
          return;
        }
        onLocalAbort = () =>
          reject(localController.signal.reason ?? Object.assign(new Error('resolveModelInfo aborted'), { code: 'ABORTED' }));
        localController.signal.addEventListener('abort', onLocalAbort, { once: true });
        timer = setTimeout(() => {
          localController.abort(Object.assign(new Error('resolveModelInfo timed out'), { code: 'RESOLVE_MODEL_INFO_TIMEOUT', name: 'TimeoutError' }));
        }, resolveTimeoutMs);
      });
      raceAbort.catch(() => {});
      try {
        adapterInfo = await Promise.race([
          Promise.resolve(engine.ctx.llm.resolveModelInfo(provider, model, localController.signal)),
          raceAbort,
        ]);
      } catch (error) {
        adapterInfo = undefined;
        if (!signal?.aborted) {
          rawWindowLookupFailure = {
            reason: 'lookup-error',
            error,
            provider,
            model,
            fallbackWindow: engine.config?.windowFallback,
            source: 'session-window',
          };
        }
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (onLocalAbort !== null) localController.signal.removeEventListener('abort', onLocalAbort);
        if (typeof signal?.removeEventListener === 'function') signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  signal?.throwIfAborted?.();
  const adapterWindow = contextWindowOf(adapterInfo);
  const matchedMap = lookupProviderWindow(engine.config?.windowProviderMap, provider, model);
  let locked;
  try {
    const lockPersistedWindow = (persisted) => lockWindow({
      session,
      persisted,
      provider,
      model,
      adapterWindow,
      providerMap: engine.config.windowProviderMap,
      fallback: engine.config.windowFallback,
      clampMin: engine.config.windowClampMin,
      allowWindowMapAboveAdapter: engine.config.allowWindowMapAboveAdapter === true,
    });
    let cached;
    try {
      cached = engine.sessionState.read(session.id);
      locked = lockPersistedWindow(cached?.window);
    } catch {
      // Preserve the locked update/error path when the optimistic read fails.
      cached = undefined;
      locked = undefined;
    }
    if (!cached?.window || JSON.stringify(cached.window) !== JSON.stringify(locked)) {
      engine.sessionState.update(session.id, (state) => {
        // Reconcile another writer's update while holding the durable state lock.
        if (!locked || JSON.stringify(state.window) !== JSON.stringify(cached?.window)) {
          locked = lockPersistedWindow(state.window);
        }
        return { ...state, window: locked };
      });
    }
  } catch (cause) {
    const error = new Error(`durable compaction policy is unavailable: ${cause.message}`);
    error.code = 'STATE_UNAVAILABLE';
    error.cause = cause;
    throw error;
  }
  const effectiveRawWindowLookupFailure =
    rawWindowLookupFailure ??
    (provider && model && adapterWindow === undefined && locked?.source === 'fallback'
      ? {
          reason: 'missing-window',
          provider,
          model,
          fallbackWindow: engine.config?.windowFallback,
          source: 'session-window',
        }
      : null);
  const windowLookupFailure = effectiveRawWindowLookupFailure
    ? sanitizeWindowLookupFailure({
        ...effectiveRawWindowLookupFailure,
        usedFallback: locked?.source === 'fallback',
      })
    : null;
  if (session && typeof session === 'object') {
    engine._lastWindowLookupFailure = engine._lastWindowLookupFailure ?? new WeakMap();
    if (windowLookupFailure) {
      engine._lastWindowLookupFailure.set(session, windowLookupFailure);
    } else {
      engine._lastWindowLookupFailure.delete(session);
    }
    if (adapterWindow === undefined && engine._lastSpec?.has?.(session)) {
      // Invalidate any stale live adapterWindow before downstream budget checks can throw,
      // while preserving persisted lockedEntry.adapterCeiling in durable sessionState.
      const prevSpec = engine._lastSpec.get(session);
      if (prevSpec && prevSpec.provider === provider && prevSpec.model === model) {
        engine._lastSpec.set(session, {
          ...prevSpec,
          adapterWindow: null,
          ...(prevSpec.windowSource === 'adapter' ? { windowSource: locked.source } : {}),
          ...(windowLookupFailure ? { windowLookupFailure } : {}),
        });
      } else {
        engine._lastSpec.delete(session);
      }
    }
  }
  if (windowLookupFailure) {
    noteDiagnosticWindowLookupFailure(windowLookupFailure);
  }
  traceStagePoint('resolveWindow', {
    windowSource: locked.source,
    ...(windowLookupFailure?.reason ? { windowLookupReason: windowLookupFailure.reason } : {}),
    ...(matchedMap?.matchKind ? { windowMatchKind: matchedMap.matchKind } : {}),
    ...(locked.source === 'fallback' ? { fallbackWindow: locked.window } : {}),
  });
  if (locked?.source === 'fallback' && typeof session?.id === 'string' && session.id.length > 0) {
    engine._loggedFallbackWindowRoutes = engine._loggedFallbackWindowRoutes ?? new Set();
    const fallbackRouteKey = `${session.id}\0${provider ?? '?'}/${model ?? '?'}`;
    if (!engine._loggedFallbackWindowRoutes.has(fallbackRouteKey)) {
      addBoundedSet(engine._loggedFallbackWindowRoutes, fallbackRouteKey, 256);
      engine.log(
        'warn',
        `context window unavailable for ${provider ?? '?'}/${model ?? '?'}; using fallbackWindow=${locked.window} (configure cordis.patch.yml windowProviderMap["provider/model"] / ["provider/*"] or windowFallback to override)`,
      );
    }
  }
  const rawReserved = engine._reservedCompletionTokens(agent, defaultMaxTokensOf(adapterInfo), provider, model);
  const effective = resolveTargetPolicy(engine.config, provider, model);
  const routeBudget = { safetyWindow: locked.safetyWindow, adapterWindow, rawReserved, matchedMap };
  // A budget-only request checks hard capacity even when retention is invalid.
  const compactSpec = budgetOnly ? null : resolveEffectiveCompactSpec({
    ...routeBudget, policy: effective, windowSource: locked.source,
  });
  const messageBudgetTokens = compactSpec?.messageBudgetTokens ??
    (locked.safetyWindow - resolveScaledReservedCompletionTokens(routeBudget));
  const reserved = locked.safetyWindow - messageBudgetTokens;
  if (reserved !== rawReserved) {
    const logged = engine._loggedMappedReserveRoutes ??= new Set();
    const key = JSON.stringify([session.id, provider, model]);
    if (!logged.has(key)) {
      addBoundedSet(logged, key, 256);
      engine.log('info', `windowProviderMap cap=${locked.safetyWindow} for ${provider}/${model} (adapterWindow=${adapterWindow}) scaled compaction reservedCompletionTokens from ${rawReserved} to ${reserved}`);
    }
  }
  if (messageBudgetTokens <= 0) {
    throw Object.assign(new Error('No message budget remains after reserving completion tokens.'), {
      code: 'COMPACTION_REQUEST_BUDGET_EXCEEDED',
    });
  }
  const budgetSpec = {
    messageBudgetTokens,
    policy: effective,
    ...(windowLookupFailure ? { windowLookupFailure } : {}),
  };
  const fullSpec = budgetOnly ? null : {
    ...budgetSpec,
    ...compactSpec,
    effectiveMinimumReductionRatio: resolveEffectiveMinimumReductionRatio(effective, compactSpec),
    windowSource: locked.source,
    lockedWindow: locked.window,
    safetyWindow: locked.safetyWindow,
    adapterWindow: typeof adapterWindow === 'number' && Number.isFinite(adapterWindow) && adapterWindow > 0
      ? Math.round(adapterWindow)
      : null,
    rawReservedCompletionTokens: Number.isFinite(rawReserved) && rawReserved >= 0
      ? Math.round(rawReserved)
      : null,
    provider,
    model,
  };
  if (store && snapBefore && session && typeof session === 'object' && sameSessionSurfaceSnapshot(snapBefore, session)) {
    // Another resolver may have populated the full spec while model metadata was in flight.
    const previous = store.specs.get(session);
    store.specs.set(session, {
      llm: engine.ctx.llm,
      resolveInfoFn: engine.ctx.llm?.resolveModelInfo,
      config: engine.config,
      preferRequestHeader: preferHeaderFlag,
      provider: provider ?? '',
      model: model ?? '',
      headerProvider,
      headerModel,
      headerMax,
      snap: snapBefore,
      budgetSpec,
      fullSpec: fullSpec ?? (isCurrentSpecEntry(previous) ? previous.fullSpec : null),
    });
  }
  if (fullSpec && session && typeof session === 'object') {
    engine._lastSpec = engine._lastSpec ?? new WeakMap();
    engine._lastSpec.set(session, fullSpec);
  }
  return fullSpec ?? budgetSpec;
}

/**
 * Resolve reserved completion tokens for `agent` without crashing when called directly
 * on `WeaveCompactionEngine.prototype` (where `engine` lacks instance fields).
 */
export function reservedCompletionTokens(
  engine,
  agent,
  defaultMaxTokens,
  targetProvider = undefined,
  targetModel = undefined,
) {
  const header = safeSessionRequestHeader(agent?.session);
  const hCfg = header?.config;
  const headerMax = hCfg?.maxTokens;
  let resolvedProvider = typeof targetProvider === 'string' && targetProvider.trim() ? targetProvider.trim() : '';
  let resolvedModel = typeof targetModel === 'string' && targetModel.trim() ? targetModel.trim() : '';
  if ((!resolvedProvider || !resolvedModel) && agent) {
    const selected = liveModelSelectionTarget(
      agent,
      typeof engine?._activeModelSelection === 'function' ? engine._activeModelSelection(agent) : undefined,
    );
    if (selected) {
      resolvedProvider = selected.provider;
      resolvedModel = selected.model;
    } else {
      const liveProvider = typeof agent?.options?.provider === 'string' ? agent.options.provider.trim() : '';
      const liveModel = typeof agent?.options?.model === 'string' ? agent.options.model.trim() : '';
      if (liveProvider && liveModel) {
        resolvedProvider = liveProvider;
        resolvedModel = liveModel;
      }
    }
  }
  const hProvider = typeof hCfg?.provider === 'string' ? hCfg.provider.trim() : '';
  const hModel = typeof hCfg?.model === 'string' ? hCfg.model.trim() : '';
  const routeMismatch =
    Boolean(resolvedProvider && resolvedModel) &&
    ((Boolean(hProvider) && hProvider !== resolvedProvider) || (Boolean(hModel) && hModel !== resolvedModel));
  const candidate = (routeMismatch ? undefined : headerMax) ?? defaultMaxTokens ?? 0;
  if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) return candidate;
  return 0;
}

export function estimateCheckpointTokens(engine, blocks) {
  return estimateContentTokens(blocks, 'user', engine?.ctx?.tokenMeter);
}

export const LARGE_TRANSPORT_SPLIT_MIN_BYTES = 524288;
export const LARGE_TRANSPORT_SPLIT_MIN_TOKENS = 150000;
export const MAX_TRANSPORT_SPLIT_ATTEMPTS = 3;

const TRANSPORT_SPLIT_ERROR_CODES = new Set(['TRANSPORT', 'STREAM_ERROR']);

/**
 * True when an error is a transport/stream failure or SUMMARY_ALL_FAILED
 * whose recorded failures are all transport/stream failures (even when
 * summaryRetryExhausted is true).
 * @param {any} error
 * @param {number} [depth=0]
 * @returns {boolean}
 */
export function isTransportOrStreamFailure(error, depth = 0) {
  if (!error || typeof error !== 'object' || depth >= 8) return false;
  if (isBiliProxyPreflightError(error) || isNonSnippableCompactionError(error)) return false;
  if (TRANSPORT_SPLIT_ERROR_CODES.has(error.code)) return true;
  if (error.code === 'SUMMARY_ALL_FAILED' && Array.isArray(error.failures) && error.failures.length > 0) {
    return error.failures.every((failure) => isTransportOrStreamFailure(failure, depth + 1));
  }
  return false;
}

/**
 * True only for oversized spans where transport failure should halve and retry
 * rather than failing fast on small-payload network outages.
 * @param {number} shadowedCanonicalBytes
 * @param {number} shadowedTokenCount
 * @returns {boolean}
 */
export function isLargeTransportSpan(shadowedCanonicalBytes, shadowedTokenCount) {
  return (
    (Number.isFinite(shadowedCanonicalBytes) && shadowedCanonicalBytes >= LARGE_TRANSPORT_SPLIT_MIN_BYTES) ||
    (Number.isFinite(shadowedTokenCount) && shadowedTokenCount >= LARGE_TRANSPORT_SPLIT_MIN_TOKENS)
  );
}

export function isRecoverable(_engine, error) {
  if (isBiliProxyPreflightError(error) || isNonSnippableCompactionError(error)) return false;
  if (isImageOffloadRequiredError(error) || isUpstreamMultimodal400Error(error)) return true;
  const code = error?.code;
  if (error?.summaryRetryExhausted) return false;
  if (code === 'SUMMARY_ALL_FAILED') return error?.recoverable === true;
  if (code === 'SUMMARY_TIMEOUT' || code === 'NO_SUMMARY_TARGET') return false;
  if (code === 'SUMMARY_NOT_SMALLER') return false;
  if (code === 'ABORTED') return false;
  if (code === 'MAX_TOKENS' || code === 'UNSUPPORTED_CONTENT' || code === 'IMAGE_OFFLOAD_REQUIRED') return true;
  if (isOutputTokenTruncationError(error)) return true;
  if (isWindowOverflowError(error)) return true;
  return false;
}

export async function dispatchSummaryError(engine, session, sourceEventSeqs, error, signal) {
  if (typeof engine.ctx?.waterfall !== 'function') return false;
  try {
    const accepted = engine.ctx.waterfall(
      'compaction/summary-error',
      { session, sourceEventSeqs, error, ...(signal === undefined ? {} : { signal }) },
      () => false,
    );
    return typeof accepted?.then === 'function' ? await accepted : accepted;
  } catch {
    return false;
  }
}

export async function guardRequestBudget(engine, agent, signal, pressure = true) {
  const rawMeasurement = await engine._measure(agent.session);
  if (!rawMeasurement || signal?.aborted) return;
  const spec = await engine._resolveSpec(agent, rawMeasurement, signal, { budgetOnly: !pressure });
  let cap = resolveEffectiveCapacityMeasurement(engine, agent.session, rawMeasurement, agent);
  if (spec && cap.hardBudgetTotalTokens >= spec.messageBudgetTokens) {
    const snipped = await engine._emergencySnip(agent, spec, signal, 'budget-wall');
    if (snipped) {
      const afterSnip = await engine._measure(agent.session);
      if (afterSnip) cap = resolveEffectiveCapacityMeasurement(engine, agent.session, afterSnip, agent);
    }
    if (cap.hardBudgetTotalTokens >= spec.messageBudgetTokens) {
      throw engine._automaticFailure(agent.session, {
        code: 'COMPACTION_REQUEST_BUDGET_EXCEEDED',
        ...(spec.windowLookupFailure ? { windowLookupFailure: spec.windowLookupFailure } : {}),
      });
    }
  }
}

export async function guardVisibleImageBudget(engine, agent, signal, options = {}) {
  if (engine._disposed) return null;
  const session = agent?.session;
  if (!session || (engine._busy.has(session) && !options.allowWhileBusy) || signal?.aborted) {
    return null;
  }
  const policy = engine._resolvePolicy(agent);
  const plan = planVisibleImageOffload(session, {
    maxVisibleAttachmentBytes: policy.maxVisibleAttachmentBytes,
    maxVisibleImages: policy.maxVisibleImages,
    ...(options.keepHotImages === undefined ? {} : { keepHotImages: options.keepHotImages }),
    force: options.force === true,
  });
  if (!plan) return null;

  const flushSession =
    typeof engine.ctx.sessions?.flush === 'function' ? (targetSession) => engine._flushSession(targetSession) : null;
  const committed = await commitVisibleImageOffload({
    session,
    plan,
    archive: engine.archive,
    policy,
    log: (lvl, msg) => engine.log(lvl, msg),
    flushSession,
    signal,
  });
  if (!committed) return null;

  engine._invalidateSessionMemory(
    session.id,
    Array.isArray(committed.targets) && committed.targets.length > 0
      ? {
          session,
          affectedSeqs: committed.targets.map((t) => t?.seq).filter((s) => Number.isSafeInteger(s) && s >= 0),
          reason: 'image-offload',
        }
      : { force: true, reason: 'image-offload' },
  );
  engine._lastTotal.delete(session);
  engine.log(
    'info',
    `visible-image budget (${committed.mode}, reason=${committed.reason}): offloaded ${committed.offloadCount} image(s), kept ${committed.remainingCount} hot`,
  );
  return committed;
}

export async function spillTailToolOutputs(engine, agent, signal) {
  if (engine._disposed) return null;
  const session = agent?.session;
  if (!session || engine._busy.has(session) || signal?.aborted) return null;
  const policy = engine._resolvePolicy(agent);
  if (
    (policy.persistedOutputEnabled ?? DEFAULT_CONFIG.persistedOutputEnabled) === false ||
    !policy.archiveEnabled ||
    !(engine.historyToolsAvailableFor?.(agent ?? session) ?? Boolean(engine.historyToolsAvailable)) ||
    inspectCompactionEntryState(session).openTurn === null
  ) {
    return null;
  }
  const plan = planPersistedOutput(session, {
    compactionId: nextCompactionId(),
    thresholdChars: policy.persistedOutputThresholdChars,
    explicitThreshold: Boolean(policy?.[EXPLICIT_CONFIG_KEYS]?.has('persistedOutputThresholdChars')),
    ...(engine._experimentPersistedCategoryThresholds
      ? { categoryThresholds: engine._experimentPersistedCategoryThresholds }
      : {}),
    headChars: policy.persistedOutputHeadChars,
    tailChars: policy.persistedOutputTailChars,
  });
  if (!plan) return null;
  const flushSession =
    typeof engine.ctx.sessions?.flush === 'function' ? (targetSession) => engine._flushSession(targetSession) : null;
  const committed = await commitPersistedOutput({
    session,
    plan,
    archive: engine.archive,
    log: (lvl, msg) => engine.log(lvl, msg),
    flushSession,
    signal,
  });
  if (!committed) return null;
  engine._invalidateSessionMemory(
    session.id,
    Array.isArray(committed.maskedSeqs) && committed.maskedSeqs.length > 0
      ? { session, affectedSeqs: committed.maskedSeqs, reason: 'tail-spill' }
      : { force: true, reason: 'tail-spill' },
  );
  engine.log(
    'info',
    `persisted-output spilled ${committed.maskedSeqs.length} tail tool result(s), saved ~${committed.shadowedTokenCount} tok`,
  );
  return committed;
}

export async function pruneToolResults(engine, session) {
  try {
    const pruner = typeof engine.ctx.get === 'function' ? engine.ctx.get('toolResultPruner') : undefined;
    if (pruner && typeof pruner.pruneSession === 'function') {
      await pruner.pruneSession(session);
    }
  } catch (error) {
    engine.log('warn', `tool-result pruning failed: ${error?.message ?? error}`);
  }
}

export async function reactiveRetry(engine, agent, signal) {
  const session = agent?.session;
  if (!session) return false;
  engine._restoreState(session);
  if (engine._stopped.has(engine._keyOf(session))) return false;
  if (engine._busy.has(session)) return false;
  const nodes = session.surface?.nodes ?? [];
  if (nodes.length < 3) return false;

  const measurement = await engine._measure(session);
  if (!measurement) return false;

  let spec;
  try {
    spec = await engine._resolveSpec(agent, measurement, signal);
  } catch (error) {
    if (!isAbortError(error, signal)) engine._recordFailure(agent, session, error);
    throw error;
  }
  if (!spec) return false;

  let previousEndIdx = -1;
  for (let extra = 1; extra <= engine.config.reactiveStep; extra += 1) {
    if (signal?.aborted) return false;
    engine._restoreState(session);
    if (engine._stopped.has(engine._keyOf(session))) return false;
    let retain = spec.retainTokens + extra * Math.max(1024, Math.floor(spec.retainTokens * 0.25));
    let range = null;
    for (let step = 0; step < 64; step += 1) {
      const remeasured = step === 0 ? measurement : await engine._measure(session);
      if (!remeasured) return false;
      const candidate = selectCompactableRange(session, remeasured, retain);
      if (!candidate) break;
      const endIdx = nodes.indexOf(candidate.end);
      if (previousEndIdx < 0 || (endIdx >= 0 && endIdx < previousEndIdx)) {
        range = candidate;
        break;
      }
      retain = Math.ceil(retain * 1.5) + 1024;
    }
    if (!range) {
      engine.log('warn', 'reactive recovery found no strictly smaller span; giving up instead of repeating the same request');
      return false;
    }
    try {
      const compacted = await engine.compactRegion(range.start, range.end, agent, signal);
      if (!compacted) {
        engine.log('info', `reactive compaction skipped with retainTokens=${retain}`);
        return false;
      }
      engine.log('info', `reactive compaction succeeded with retainTokens=${retain}`);
      return true;
    } catch (error) {
      if (signal?.aborted) return false;
      const endIdx = nodes.indexOf(range.end);
      if (endIdx >= 0) previousEndIdx = endIdx;
      engine.log('warn', `reactive attempt ${extra} failed: ${error?.message ?? error}`);
    }
  }
  return false;
}

export function restoreClaimedInput(_engine, agent, messages) {
  if (!Array.isArray(messages) || !messages.length) return;
  if (typeof agent.inbox?.prepend !== 'function') {
    throw new Error('Compaction stopped; host inbox cannot restore claimed input.');
  }
  for (const message of [...messages].reverse()) {
    if ([...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some((m) => m.id === message.id)) continue;
    agent.inbox.prepend('next-step', message);
  }
}

// Share the meter’s precedence rules with diagnostics without repricing message text.
function buildMeasuredPrices(measured) {
  const bySeq = new Map();
  if (measured?.pricedBySeq instanceof Map) {
    for (const [seq, tok] of measured.pricedBySeq) {
      if (typeof seq === 'number' && Number.isFinite(tok) && tok >= 0) bySeq.set(seq, tok);
    }
  }
  for (const list of [measured?.nodes, measured?.pricedNodes]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item === 'object' && typeof item.seq === 'number') {
        const tok = item.tokens ?? item.heuristicTokens;
        if (typeof tok === 'number' && Number.isFinite(tok) && tok >= 0) bySeq.set(item.seq, tok);
      }
    }
  }
  return bySeq;
}

export function measureSeqsTokens(engine, session, measured, seqs) {
  const bySeq = buildMeasuredPrices(measured);
  let sum = 0;
  for (const seq of seqs) {
    const tok = bySeq.get(seq);
    sum += typeof tok === 'number' ? tok : engine._shadowedTokens(session, [seq]);
  }
  return Math.max(0, Math.round(sum));
}

export function measureEffectiveRangeTokens(engine, session, rawFresh, agent, range) {
  const fresh = rawFresh
    ? (resolveEffectiveCapacityMeasurement(engine, session, rawFresh, agent).effectiveMeasurement ?? rawFresh)
    : rawFresh;
  const nodes = session.surface?.nodes ?? [];
  let rangeSeqs;
  if (Array.isArray(range?.seqs) && range.seqs.length > 0) {
    rangeSeqs = range.seqs;
  } else {
    const startIdx = nodes.indexOf(range?.start);
    const endIdx = nodes.indexOf(range?.end);
    rangeSeqs = startIdx >= 0 && endIdx >= startIdx ? nodes.slice(startIdx, endIdx + 1) : [];
  }
  const tokens = fresh && fresh.pricedBySeq !== rawFresh.pricedBySeq
    ? measureSeqsTokens(engine, session, fresh, rangeSeqs)
    : engine._shadowedTokens(session, rangeSeqs);
  return { fresh, rangeSeqs, tokens };
}

/**
 * Compute unarchived retained tokens for continuation budget checks.
 * When DSH's meter runs in `baseline.kind === 'usage'` with a large unattributed
 * `usage - anchorSurfaceTokens` delta (e.g., high-res media / multi-turn cache gap),
 * naive subtraction (`fresh.totalTokens - archivedTokens`) falsely blames the entire
 * conversation delta onto the kept system prompt. Instead, attribute the positive delta
 * proportionally across unarchived non-system anchored nodes so archiving all
 * conversation turns clears conversation delta cleanly while genuinely giant system
 * prompts still fail strictly at `budget-arith-exhausted`.
 */
export function computeContinuationRetainedTokens(...args) {
  return computeContinuationRetention(...args).retainedTokens;
}

function resolveComponentTokens(measured, estimate) {
  return Number.isFinite(measured) && measured >= 0 ? measured : (estimate ?? 0);
}

// Keep the already-priced header components with the scalar budget for failure attribution.
export function computeContinuationRetention(
  engine,
  session,
  rawFresh,
  fresh,
  rangeSeqs,
  archivedTokens,
  fallbackTotalTokens,
) {
  const effective = fresh ?? rawFresh;
  const effectiveTotal = effective?.totalTokens ?? fallbackTotalTokens ?? 0;
  const rawBaseline = effective?.raw?.baseline ?? effective?.baseline ?? rawFresh?.raw?.baseline ?? rawFresh?.baseline;
  const baselineKind = effective?.effectiveBaselineKind ?? rawBaseline?.kind;
  const rawSurfaceNodes = Array.isArray(effective?.nodes)
    ? effective.nodes
    : Array.isArray(session?.surface?.nodes)
      ? session.surface.nodes
      : [];
  const surfaceNodes = rawSurfaceNodes
    .map((item) => (typeof item === 'number' ? item : item?.seq))
    .filter((seq) => Number.isSafeInteger(seq) && seq >= 0);
  // DSH measurements can omit the breakdown even when the request header dominates.
  const hasSystemMessage =
    typeof session?.eventAt === 'function' &&
    surfaceNodes.some((seq) => session.eventAt(seq)?.type === 'system/message');
  // Only a live usage anchor distributes a delta. Fixed request costs must survive archiving that anchor.
  const anchored = baselineKind === 'usage' && !(effective?.staleAnchorRebasedTokens > 0) && surfaceNodes.length > 0;
  const breakdown = anchored
    ? effective?.raw?.breakdown ?? effective?.breakdown ?? rawFresh?.raw?.breakdown ?? rawFresh?.breakdown
    : null;
  const headerSysTokens = hasSystemMessage ? 0 : resolveComponentTokens(breakdown?.systemTokens, estimateHeaderSystemTokens(engine, session));
  const toolsTokens = resolveComponentTokens(breakdown?.toolsTokens, estimateToolDefinitionsTokens(engine, session));
  if (!anchored) {
    return { retainedTokens: Math.max(0, effectiveTotal - archivedTokens), headerSysTokens, toolsTokens };
  }

  const archivedSet = new Set(Array.isArray(rangeSeqs) ? rangeSeqs : []);
  const retainedSeqs = surfaceNodes.filter((seq) => !archivedSet.has(seq));
  const totalNodeTokens = measureSeqsTokens(engine, session, effective, surfaceNodes);
  const retainedNodeTokens = measureSeqsTokens(engine, session, effective, retainedSeqs);
  const sumAllNodes = totalNodeTokens + headerSysTokens + toolsTokens;
  const baseRetained = retainedNodeTokens + headerSysTokens + toolsTokens;
  if (effectiveTotal <= sumAllNodes) {
    return { retainedTokens: Math.max(0, Math.round(effectiveTotal - archivedTokens)), headerSysTokens, toolsTokens };
  }

  const delta = effectiveTotal - sumAllNodes;
  const usageAnchorSeq = resolveUsageBaselineCoveredThroughSeq(session, rawBaseline, surfaceNodes);
  const isNonSystemSeq = (seq) => (typeof session?.eventAt === 'function' ? session.eventAt(seq)?.type !== 'system/message' : true);

  let anchoredConvSeqs;
  if (Number.isSafeInteger(usageAnchorSeq) && usageAnchorSeq >= 0) {
    const surfaceSet = new Set(surfaceNodes);
    anchoredConvSeqs = surfaceSet.has(usageAnchorSeq)
      ? surfaceNodes.filter((seq) => seq <= usageAnchorSeq && isNonSystemSeq(seq))
      : [];
  } else {
    anchoredConvSeqs = surfaceNodes.filter(isNonSystemSeq);
  }

  const anchoredWeightTotal = anchoredConvSeqs.length > 0 ? measureSeqsTokens(engine, session, effective, anchoredConvSeqs) : 0;
  const retainedAnchoredSeqs = anchoredConvSeqs.filter((seq) => !archivedSet.has(seq));
  const retainedAnchoredWeight = retainedAnchoredSeqs.length > 0 ? measureSeqsTokens(engine, session, effective, retainedAnchoredSeqs) : 0;
  let deltaShare = 0;
  if (retainedAnchoredSeqs.length > 0 && anchoredConvSeqs.length > 0) {
    if (anchoredWeightTotal > 0 && retainedAnchoredWeight > 0) {
      deltaShare = Math.round(delta * (retainedAnchoredWeight / anchoredWeightTotal));
    } else {
      deltaShare = Math.round(delta * (retainedAnchoredSeqs.length / anchoredConvSeqs.length));
    }
  }
  return { retainedTokens: Math.max(0, Math.round(baseRetained + deltaShare)), headerSysTokens, toolsTokens };
}

// Only classify the winning node. Arguments, paths and text never become diagnostic fields.
function resolveRetainedCategory(event) {
  const message = event?.data?.message ?? event?.data;
  if (message?.source?.kind === 'compact-checkpoint') return 'checkpoint';
  if (event?.type === 'tool/result' || message?.role === 'tool') return 'tool-result';
  if (event?.type === 'user/message' || message?.role === 'user') return 'user-message';
  if (event?.type === 'assistant/message' || message?.role === 'assistant') {
    const hasCall = Array.isArray(message?.content) && message.content.some(block => block?.type === 'tool-call');
    return hasCall ? 'assistant-tool-call' : 'assistant-message';
  }
  return 'surface-node';
}

// Estimate from this attempt's prices only. Never attribute an unpriced residual to a message.
export function computeTopRetainedContributor(session, fresh, rangeSeqs, retention) {
  const prices = buildMeasuredPrices(fresh);
  const archived = new Set(rangeSeqs);
  const breakdown = fresh?.raw?.breakdown ?? fresh?.breakdown;
  const tools = resolveComponentTokens(breakdown?.toolsTokens, retention.toolsTokens);
  let system = 0;
  let attributed = 0;
  let largest = 0;
  let winner;
  for (const node of fresh?.nodes ?? session?.surface?.nodes ?? []) {
    const seq = typeof node === 'number' ? node : node?.seq;
    const tokens = prices.get(seq);
    if (!Number.isSafeInteger(seq) || seq < 0 || archived.has(seq) || !tokens) continue;
    const event = session?.eventAt?.(seq);
    if (event?.type === 'system/message') {
      system += tokens;
      continue;
    }
    attributed += tokens;
    if (tokens > largest) {
      largest = tokens;
      winner = { seq, event };
    }
  }
  if (!system) system = resolveComponentTokens(breakdown?.systemTokens, retention.headerSysTokens);
  // Independently priced components can exceed a usage anchor. Only the retained total is reliable then.
  if (retention.retainedTokens > 0 && attributed + tools + system > retention.retainedTokens) {
    return { category: 'unattributed-overhead', tokens: Math.round(retention.retainedTokens) };
  }
  const residual = Math.max(0, retention.retainedTokens - attributed - tools - system);
  const max = Math.max(system, tools, residual, largest);
  if (!(max > 0)) return null;
  const tokens = Math.round(max);
  if (max === system) return { category: 'system-head', tokens };
  if (max === tools) return { category: 'tool-definitions', tokens };
  if (max === residual) return { category: 'unattributed-overhead', tokens };
  return { category: resolveRetainedCategory(winner.event), seq: winner.seq, tokens };
}
