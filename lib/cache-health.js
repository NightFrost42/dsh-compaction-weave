// Bounded, zero-dependency, in-memory route KV cache-read health observer
// and unified compaction planning decision resolver.
// Tracks large verbatim-prefix summary requests per extended route identity
// and temporarily adapts back to compact summarization input when an endpoint
// explicitly reports consecutive cache misses (excluding cold cache writes).
// Never mutates persisted configuration and expires automatically via TTL.

import { createHash } from 'node:crypto';
import { createSnapshotReader } from './core/types.js';
import { isProtectedReasoningBlock, isReasoningBlock } from './core/reference-input.js';
import { safeSessionRequestHeader } from './meter.js';

export const MIN_CACHE_PROBE_INPUT_TOKENS = 8192;
export const MIN_CACHE_HIT_RATIO = 0.05;
export const CONSECUTIVE_MISS_THRESHOLD = 2;
export const DEFAULT_DEGRADE_TTL_MS = 30 * 60 * 1000;

function firstNonNegativeNumber(candidates) {
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val;
    }
  }
  return null;
}

function cleanString(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function stripAuthorityUserinfo(raw, prefix = '') {
  const withoutFragmentOrQuery = raw.replace(/[?#].*$/, '');
  const slashIdx = withoutFragmentOrQuery.indexOf('/');
  const authority = slashIdx >= 0 ? withoutFragmentOrQuery.slice(0, slashIdx) : withoutFragmentOrQuery;
  const pathPart = slashIdx >= 0 ? withoutFragmentOrQuery.slice(slashIdx) : '';
  const atIdx = authority.lastIndexOf('@');
  const host = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  return `${prefix}${host}${pathPart}`;
}

function sanitizeRouteUrl(value) {
  const trimmed = cleanString(value);
  if (!trimmed) return '';
  let sanitized = trimmed;
  const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/)(.*)$/i.exec(trimmed);
  if (schemeMatch) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      sanitized = parsed.toString();
    } catch {
      sanitized = stripAuthorityUserinfo(schemeMatch[2], schemeMatch[1]);
    }
  } else if (trimmed.startsWith('//')) {
    sanitized = stripAuthorityUserinfo(trimmed.slice(2), '//');
  } else {
    // WHATWG URL parses `user:pass@host` as a scheme `user:`, so strip authority userinfo directly.
    sanitized = stripAuthorityUserinfo(trimmed);
  }
  const stripped = sanitized.replace(/\/+$/, '');
  return stripped || sanitized;
}

/**
 * Extract an explicit numeric cache-read token count from provider usage metadata.
 * Returns `null` when the field is absent/undefined so relays omitting usage
 * breakdown are never misclassified as `cR=0` cache misses.
 *
 * @param {any} usage
 * @returns {number|null}
 */
export function extractCacheReadTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return firstNonNegativeNumber([
    usage.cacheReadTokens,
    usage.cachedInputTokens,
    usage.cache_read_input_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    usage.input_tokens_details?.cached_tokens,
  ]);
}

/**
 * Extract an explicit numeric cache-write / cache-creation token count from usage.
 *
 * @param {any} usage
 * @returns {number|null}
 */
export function extractCacheWriteTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return firstNonNegativeNumber([
    usage.cacheWriteTokens,
    usage.cacheCreationInputTokens,
    usage.cache_creation_input_tokens,
    usage.prompt_tokens_details?.cache_creation_tokens,
    usage.input_tokens_details?.cache_creation_tokens,
  ]);
}

/**
 * Normalize total prompt/input tokens into a cache-ratio-comparable denominator.
 * Supports Anthropic-style usage (where `input_tokens` excludes `cache_read` and
 * `cache_creation`) as well as OpenAI/DeepSeek-style usage (where `prompt_tokens`
 * already includes cached tokens), falling back to `fallbackInputTokens` only
 * when usage omits positive input counts.
 *
 * @param {any} usage
 * @param {number|null|undefined} fallbackInputTokens
 * @returns {number|null}
 */
export function extractComparableInputTokens(usage, fallbackInputTokens) {
  const usageInput =
    usage && typeof usage === 'object'
      ? firstNonNegativeNumber([
          usage.inputTokens,
          usage.promptTokens,
          usage.input_tokens,
          usage.prompt_tokens,
        ])
      : null;
  const cacheRead = extractCacheReadTokens(usage) ?? 0;
  const cacheWrite = extractCacheWriteTokens(usage) ?? 0;
  if (usageInput !== null) {
    if (cacheRead + cacheWrite > usageInput) {
      return usageInput + cacheRead + cacheWrite;
    }
    if (usageInput > 0) {
      return usageInput;
    }
  }
  if (typeof fallbackInputTokens === 'number' && Number.isFinite(fallbackInputTokens) && fallbackInputTokens > 0) {
    return fallbackInputTokens;
  }
  return null;
}

// The adapter retains just these scalar discriminators. Never spread header
// configuration into a snapshot as it can also contain provider credentials.
export function resolveCacheRouteConfig(target, headerConfig = null) {
  return {
    baseURL: sanitizeRouteUrl(
      target?.baseURL ?? target?.baseUrl ?? target?.endpoint ??
      headerConfig?.baseURL ?? headerConfig?.baseUrl ?? headerConfig?.endpoint,
    ),
    apiFormat: cleanString(
      target?.apiFormat ?? target?.protocol ?? headerConfig?.apiFormat ?? headerConfig?.protocol,
    ),
    adapter: cleanString(target?.adapter ?? headerConfig?.adapter),
    proxyTarget: sanitizeRouteUrl(target?.proxyTarget ?? headerConfig?.proxyTarget),
  };
}

/** Fingerprint route overrides without including their values in the key. */
export function buildCacheHealthRouteKey(target, headerConfig = null) {
  const provider = cleanString(target?.provider);
  const model = cleanString(target?.model);
  if (!provider || !model) return '';
  const baseKey = `${provider}/${model}`;
  const discriminators = resolveCacheRouteConfig(target, headerConfig);
  if (!Object.values(discriminators).some(Boolean)) return baseKey;
  const fp = createHash('sha256').update(JSON.stringify(discriminators)).digest('hex').slice(0, 8);
  return `${baseKey}#${fp}`;
}

export class RouteCacheHealthTracker {
  /**
   * @param {{ ttlMs?: number, minInputTokens?: number, minHitRatio?: number, consecutiveMissThreshold?: number, maxRoutes?: number }} [options]
   */
  constructor(options = {}) {
    this.ttlMs =
      Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? options.ttlMs
        : DEFAULT_DEGRADE_TTL_MS;
    this.minInputTokens =
      Number.isFinite(options.minInputTokens) && options.minInputTokens > 0
        ? options.minInputTokens
        : MIN_CACHE_PROBE_INPUT_TOKENS;
    this.minHitRatio =
      Number.isFinite(options.minHitRatio) && options.minHitRatio >= 0
        ? options.minHitRatio
        : MIN_CACHE_HIT_RATIO;
    this.consecutiveMissThreshold =
      Number.isInteger(options.consecutiveMissThreshold) && options.consecutiveMissThreshold >= 1
        ? options.consecutiveMissThreshold
        : CONSECUTIVE_MISS_THRESHOLD;
    this.maxRoutes =
      Number.isInteger(options.maxRoutes) && options.maxRoutes >= 1
        ? options.maxRoutes
        : 64;
    this._routes = new Map();
  }

  /**
   * Whether `routeKey` is currently in its bounded adaptive-compact window.
   * Expired entries are automatically cleared so the route can naturally re-probe.
   *
   * @param {string|null|undefined} routeKey
   * @param {number} [now]
   * @returns {boolean}
   */
  shouldAdaptCompact(routeKey, now = Date.now()) {
    if (typeof routeKey !== 'string' || routeKey.length === 0) return false;
    const entry = this._routes.get(routeKey);
    if (!entry || entry.degradedUntilMs <= 0) return false;
    if (now >= entry.degradedUntilMs) {
      this._routes.delete(routeKey);
      return false;
    }
    return true;
  }

  /**
   * Record one completed summary request observation under M3 safety guards.
   *
   * @param {string|null|undefined} routeKey
   * @param {{ inputTokens?: number, usage?: any, preservePrefixCache?: boolean, now?: number }} [obs]
   * @returns {{ adapted: boolean, consecutiveMisses: number, ignoredReason: string|null, missKind: 'zero-hit'|'low-hit'|null, comparableInputTokens: number|null }}
   */
  recordObservation(routeKey, { inputTokens, usage, preservePrefixCache = false, now = Date.now() } = {}) {
    if (typeof routeKey !== 'string' || routeKey.length === 0) {
      return { adapted: false, consecutiveMisses: 0, ignoredReason: 'missing-route', missKind: null, comparableInputTokens: null };
    }
    const existingMisses = this._routes.get(routeKey)?.consecutiveMisses ?? 0;
    if (preservePrefixCache !== true) {
      return {
        adapted: this.shouldAdaptCompact(routeKey, now),
        consecutiveMisses: existingMisses,
        ignoredReason: 'not-verbatim',
        missKind: null,
        comparableInputTokens: null,
      };
    }
    const comparableInputTokens = extractComparableInputTokens(usage, inputTokens);
    if (comparableInputTokens === null || comparableInputTokens < this.minInputTokens) {
      return {
        adapted: this.shouldAdaptCompact(routeKey, now),
        consecutiveMisses: existingMisses,
        ignoredReason: 'below-min-input-tokens',
        missKind: null,
        comparableInputTokens,
      };
    }
    const cacheRead = extractCacheReadTokens(usage);
    if (cacheRead === null) {
      return {
        adapted: this.shouldAdaptCompact(routeKey, now),
        consecutiveMisses: existingMisses,
        ignoredReason: 'missing-cache-read-field',
        missKind: null,
        comparableInputTokens,
      };
    }
    const cacheWrite = extractCacheWriteTokens(usage);
    if (cacheRead === 0 && typeof cacheWrite === 'number' && cacheWrite > 0) {
      return {
        adapted: this.shouldAdaptCompact(routeKey, now),
        consecutiveMisses: existingMisses,
        ignoredReason: 'cold-cache-write',
        missKind: null,
        comparableInputTokens,
      };
    }

    let entry = this._routes.get(routeKey);
    if (!entry) {
      if (this._routes.size >= this.maxRoutes) {
        const oldestKey = this._routes.keys().next().value;
        if (oldestKey !== undefined) this._routes.delete(oldestKey);
      }
      entry = { consecutiveMisses: 0, degradedUntilMs: 0 };
    } else {
      // Touch LRU order
      this._routes.delete(routeKey);
    }

    const ratio = cacheRead / comparableInputTokens;
    if (cacheRead > 0 && ratio >= this.minHitRatio) {
      entry.consecutiveMisses = 0;
      entry.degradedUntilMs = 0;
      this._routes.set(routeKey, entry);
      return {
        adapted: false,
        consecutiveMisses: 0,
        ignoredReason: null,
        missKind: null,
        comparableInputTokens,
      };
    }

    const missKind = cacheRead === 0 ? 'zero-hit' : 'low-hit';
    entry.consecutiveMisses += 1;
    if (entry.consecutiveMisses >= this.consecutiveMissThreshold) {
      entry.degradedUntilMs = now + this.ttlMs;
    }
    this._routes.set(routeKey, entry);
    return {
      adapted: entry.degradedUntilMs > now,
      consecutiveMisses: entry.consecutiveMisses,
      ignoredReason: null,
      missKind,
      comparableInputTokens,
    };
  }
}

function computeToolBlockChars(block) {
  return typeof block.text === 'string' ? block.text.length : JSON.stringify(block).length;
}

/** Archived tool rows can contribute their entire projected weight without copying any blocks. */
export function computeToolContentChars(blocks) {
  let chars = 0;
  if (!Array.isArray(blocks)) return chars;
  for (const block of blocks) {
    if (block && typeof block === 'object') chars += computeToolBlockChars(block);
  }
  return chars;
}

// Live projections may replace the durable content. Borrow only the requested
// rows, never copy a tool result just to measure its length.
function createWorkloadReader(session) {
  if (!Array.isArray(session.visible)) return seq => {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : null;
    const message = event && typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : null;
    return { blocks: message?.content, tool: event?.type === 'tool/result' || message?.role === 'tool', message };
  };
  const read = createSnapshotReader(session, 'workload');
  return seq => {
    const row = read(seq);
    const meta = row?.rawMeta;
    const source = meta && Object.hasOwn(meta, 'projectedSource') ? meta.projectedSource :
      meta?.source ?? row?.source?.rawMeta ?? (meta?.replayState ? meta : row?.source);
    return { blocks: meta?.nonArrayContent ? null : row?.blocks, toolChars: meta?.toolChars,
      tool: row?.role === 'tool' || meta?.projectedRole === 'tool', message: { source } };
  };
}

function classifyWorkloadProfile(session, seqs) {
  if (!session || !Array.isArray(seqs) || seqs.length === 0) return 'prose';
  const read = createWorkloadReader(session);
  let totalChars = 0;
  let toolChars = 0;
  let unsignedReasoningChars = 0;
  for (const seq of seqs) {
    const { blocks: content, tool, toolChars: measured, message: msg } = read(seq);
    if (tool) {
      const chars = Number.isSafeInteger(measured) && measured >= 0 && !content?.length
        ? measured : computeToolContentChars(content);
      totalChars += chars;
      toolChars += chars;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (let i = 0; i < content.length; i += 1) {
      const block = content[i];
      if (!block || typeof block !== 'object') continue;
      const type = typeof block.type === 'string' ? block.type.trim().toLowerCase() : '';
      if (type === 'tool-call' || type === 'tool_use' || type === 'tool-result') {
        const chars = computeToolBlockChars(block);
        totalChars += chars;
        toolChars += chars;
        continue;
      }
      if (isReasoningBlock(block)) {
        const chars =
          typeof block.text === 'string'
            ? block.text.length
            : (typeof block.reasoning === 'string' ? block.reasoning.length : 0);
        totalChars += chars;
        if (!isProtectedReasoningBlock(block, msg, i)) {
          unsignedReasoningChars += chars;
        }
        continue;
      }
      if (typeof block.text === 'string') {
        totalChars += block.text.length;
      }
    }
  }
  if (totalChars <= 0) return 'prose';
  if (toolChars / totalChars >= 0.45) return 'tool_heavy';
  if (unsignedReasoningChars / totalChars >= 0.30) return 'reasoning_heavy';
  return 'prose';
}

function computePreservedPrefixTokens(session, measurement, earliestMutatedSeq) {
  if (earliestMutatedSeq === null || !Array.isArray(measurement?.nodes)) return 0;
  const surfaceNodes = Array.isArray(session?.visible) ? session.visible.map(row => row.seq) : session?.surface?.nodes;
  if (Array.isArray(surfaceNodes) && surfaceNodes.length > 0) {
    const cutIdx = surfaceNodes.indexOf(earliestMutatedSeq);
    if (cutIdx <= 0) return 0;
    const prefixSet = new Set(surfaceNodes.slice(0, cutIdx));
    let sum = 0;
    for (const node of measurement.nodes) {
      if (node && typeof node === 'object' && prefixSet.has(node.seq) && Number.isFinite(node.tokens)) {
        sum += node.tokens;
      }
    }
    return sum;
  }
  let sum = 0;
  for (const node of measurement.nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.seq === earliestMutatedSeq) break;
    if (Number.isFinite(node.tokens)) sum += node.tokens;
  }
  return sum;
}

/**
 * Pure deterministic planning-time decision resolver locking workload profile,
 * summary input projection mode, prefix cache reuse, unsigned reasoning
 * stripping, and prefix boundary metrics in one pass.
 */
export function resolveCompactionPlanDecision({
  snapshot,
  session = snapshot,
  seqs = Array.isArray(session?.visible) ? session.visible.map(row => row.seq) : [],
  policy = {},
  targets = null,
  durable = null,
  cacheHealth = null,
  verbatimFits = false,
  measurement = null,
  headerConfig = undefined,
  continuation = false,
  idle = false,
  precomputed = false,
} = {}) {
  const workloadProfile = classifyWorkloadProfile(session, seqs);
  const resolvedHeader = headerConfig !== undefined ? headerConfig : Array.isArray(session?.visible)
    ? session.rawMeta?.headerConfig ?? session.rawMeta?.requestHeader?.config ?? session.history?.getHeaderRouteConfig?.()
    : safeSessionRequestHeader(session)?.config;
  const primary = Array.isArray(targets?.targets) ? targets.targets[0] : (targets ?? null);
  const routeKey = buildCacheHealthRouteKey(primary, resolvedHeader);
  const sameRoute = Boolean(
    durable &&
    primary &&
    primary.provider === durable.provider &&
    primary.model === durable.model,
  );

  let summaryInputMode = 'compact';
  let preservePrefixCache = false;
  let cacheHealthReason = 'verbatim-over-capacity';

  if (precomputed) {
    cacheHealthReason = 'precomputed';
  } else if (continuation) {
    cacheHealthReason = 'continuation';
  } else if (idle) {
    cacheHealthReason = 'idle';
  } else if (policy?.cachePreservePrefix === false) {
    cacheHealthReason = 'prefix-preserve-disabled';
  } else if (!sameRoute) {
    cacheHealthReason = 'heterogeneous-route';
  } else if (cacheHealth?.shouldAdaptCompact?.(routeKey)) {
    summaryInputMode = 'compact-adaptive-cr0';
    cacheHealthReason = 'cache-health-degraded';
  } else if (typeof verbatimFits === 'function' ? Boolean(verbatimFits()) : Boolean(verbatimFits)) {
    summaryInputMode = 'verbatim';
    preservePrefixCache = true;
    cacheHealthReason = 'verbatim-prefix-reuse';
  }

  const stripUnsignedReasoning = !preservePrefixCache;
  const earliestMutatedSeq = Array.isArray(seqs) && seqs.length > 0 ? seqs[0] : null;
  const preservedPrefixTokens = computePreservedPrefixTokens(session, measurement, earliestMutatedSeq);

  return {
    workloadProfile,
    summaryInputMode,
    preservePrefixCache,
    stripUnsignedReasoning,
    earliestMutatedSeq,
    preservedPrefixTokens,
    routeKey,
    cacheHealthReason,
  };
}

