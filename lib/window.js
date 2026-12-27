// L1：窗口确定性。
//
// 这是 bili 最严重的问题之一：同一会话中途，`deepseek-flash` 的窗口被判成
// 917504 / 868928 / 1000000 / 750000 四个值来回跳，一次会话里跳了 353 次。
// 窗口一变，阈值就变，压缩决策随之失效。
//
// window 是会话首次解析的固定答案；safetyWindow 是独立的保守预算，后续只收紧。
// 引擎在 SessionStateStore 的写锁内解析并持久化，跨对象/进程保持首次答案。
// 配置映射优先决定 window；适配器较小的容量始终限制 safetyWindow。
// windowClampMin 仅作用于 fallback，不抬高适配器明示的小窗口。
import { resolveCompactSpec } from './config.js';
import { DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS, LARGE_WINDOW_THRESHOLD_TOKENS } from './settings-schema.js';

let cache = new WeakMap();
const persistent = new Map(); // bounded process cache; not the durable source of truth

const MAX_ROUTE_RECORDS = 32;

/** 供测试与"会话被彻底删除"时清场。 */
export function forgetLockedWindow(sessionId, provider, model) {
  if (typeof sessionId !== 'string') return;
  const stable = JSON.stringify([sessionId]);
  const hasRoute =
    typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0;
  if (!hasRoute) {
    persistent.delete(stable);
    return;
  }
  const existing = persistent.get(stable);
  if (!existing || typeof existing !== 'object') return;
  const rk = keyOf(provider, model);
  if (existing.byRoute && typeof existing.byRoute === 'object' && Object.hasOwn(existing.byRoute, rk)) {
    const nextByRoute = { ...existing.byRoute };
    delete nextByRoute[rk];
    const remainingKeys = Object.keys(nextByRoute);
    if (remainingKeys.length === 0 && existing.provider === provider && existing.model === model) {
      persistent.delete(stable);
      return;
    }
    if (existing.provider === provider && existing.model === model && remainingKeys.length > 0) {
      const nextPrimary = nextByRoute[remainingKeys[remainingKeys.length - 1]];
      persistent.set(stable, { ...nextPrimary, byRoute: nextByRoute });
      return;
    }
    persistent.set(stable, { ...existing, byRoute: nextByRoute });
    return;
  }
  if (existing.provider === provider && existing.model === model) {
    persistent.delete(stable);
  }
}

/** 供测试用：清掉所有按逻辑标识保存的锁定值。 */
export function resetWindowCache() {
  persistent.clear();
  cache = new WeakMap();
}

function keyOf(provider, model) {
  return `${provider ?? '?'}/${model ?? '?'}`;
}

function isPositiveFiniteWindow(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Resolve configured context window override for `(provider, model)` with separated parameters
 * so providers/models containing `/` cannot be mis-split. Priority: exact `provider/model` > `provider/*`.
 *
 * @param {Record<string, number>|null|undefined} providerMap
 * @param {string|undefined} provider
 * @param {string|undefined} model
 * @returns {{ value: number, matchKind: 'exact'|'provider-wildcard' }|null}
 */
export function lookupProviderWindow(providerMap, provider, model) {
  if (!providerMap || typeof providerMap !== 'object' || Array.isArray(providerMap)) return null;
  const p = typeof provider === 'string' && provider.length > 0 && provider === provider.trim() && !provider.includes('*')
    ? provider
    : '';
  if (!p) return null;
  const m = typeof model === 'string' && model.length > 0 && model === model.trim() && !model.includes('*')
    ? model
    : '';
  if (m) {
    const exactKey = `${p}/${m}`;
    if (Object.hasOwn(providerMap, exactKey) && isPositiveFiniteWindow(providerMap[exactKey])) {
      return { value: providerMap[exactKey], matchKind: 'exact' };
    }
  }
  const wildcardKey = `${p}/*`;
  if (Object.hasOwn(providerMap, wildcardKey) && isPositiveFiniteWindow(providerMap[wildcardKey])) {
    return { value: providerMap[wildcardKey], matchKind: 'provider-wildcard' };
  }
  return null;
}

/**
 * Pure side-effect-free projection matching `lockWindow` precedence and monotonic lock rules.
 */
export function projectLockedWindow({
  previous = null,
  provider = undefined,
  model = undefined,
  adapterWindow = undefined,
  providerMap = null,
  fallback = 200000,
  clampMin = 65536,
  allowWindowMapAboveAdapter = false,
} = {}) {
  const hasRoute =
    typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0;
  const matched = lookupProviderWindow(providerMap, provider, model);
  const exactMapped = matched?.matchKind === 'exact' ? matched.value : undefined;
  const wildcardMapped = matched?.matchKind === 'provider-wildcard' ? matched.value : undefined;
  const overrideAboveAdapter = allowWindowMapAboveAdapter === true && exactMapped !== undefined;
  const validAdapter = isPositiveFiniteWindow(adapterWindow) ? Math.round(adapterWindow) : undefined;
  const source = exactMapped !== undefined
    ? 'config'
    : validAdapter !== undefined
      ? 'adapter'
      : wildcardMapped !== undefined
        ? 'config'
        : 'fallback';
  const currentIsTrusted = source === 'config' || source === 'adapter';
  const fallbackFloor = Math.max(fallback, clampMin);
  const candidate = exactMapped ?? validAdapter ?? wildcardMapped ?? fallbackFloor;
  if (!isPositiveFiniteWindow(candidate)) throw new Error('invalid context window');

  const prevCeiling = isPositiveFiniteWindow(previous?.adapterCeiling)
    ? Math.round(previous.adapterCeiling)
    : (previous?.source === 'adapter' && isPositiveFiniteWindow(previous.window) ? Math.round(previous.window) : undefined);
  const nextAdapterCeiling =
    validAdapter !== undefined && prevCeiling !== undefined
      ? Math.min(validAdapter, prevCeiling)
      : (validAdapter ?? prevCeiling);
  const safetyValues = [matched?.value, validAdapter, nextAdapterCeiling].filter(isPositiveFiniteWindow);
  const safetyCandidate = overrideAboveAdapter
    ? exactMapped
    : (safetyValues.length > 0 ? Math.min(...safetyValues) : fallbackFloor);

  let nextEntry;
  const routeFields = hasRoute
    ? { provider, model }
    : (previous?.provider && previous?.model ? { provider: previous.provider, model: previous.model } : {});
  // A retained key above the physical ceiling no longer controls the safety budget.
  const exactMappedField = exactMapped === safetyCandidate ? { mappedWindow: exactMapped } : {};
  const wildcardField = exactMapped === undefined && wildcardMapped !== undefined
    ? { wildcardMapped: true }
    : {};
  const overrideField = overrideAboveAdapter ? { overrideAboveAdapter: true } : {};
  const ceilingField = nextAdapterCeiling !== undefined ? { adapterCeiling: nextAdapterCeiling } : {};
  if (!previous) {
    nextEntry = {
      window: candidate,
      firstResolved: candidate,
      safetyWindow: safetyCandidate,
      source,
      trusted: currentIsTrusted,
      ...(hasRoute ? { provider, model } : {}),
      ...exactMappedField,
      ...wildcardField,
      ...overrideField,
      ...ceilingField,
    };
  } else if (isUntrustedWindowRecord(previous, fallbackFloor, hasRoute)) {
    if (currentIsTrusted) {
      nextEntry = {
        window: candidate,
        firstResolved: candidate,
        safetyWindow: safetyCandidate,
        source,
        trusted: true,
        ...(hasRoute ? { provider, model } : {}),
        ...exactMappedField,
        ...wildcardField,
        ...overrideField,
        ...ceilingField,
      };
    } else {
      const cappedSafety = nextAdapterCeiling !== undefined
        ? Math.min(previous.safetyWindow, nextAdapterCeiling)
        : previous.safetyWindow;
      const cappedWindow = nextAdapterCeiling !== undefined
        ? Math.min(previous.window, nextAdapterCeiling)
        : previous.window;
      nextEntry = {
        window: cappedWindow,
        firstResolved: previous.firstResolved,
        safetyWindow: cappedSafety,
        source: 'fallback',
        trusted: false,
        ...(hasRoute ? { provider, model } : {}),
        ...ceilingField,
      };
    }
  } else if (!currentIsTrusted) {
    if (previous.wildcardMapped === true && wildcardMapped === undefined && exactMapped === undefined) {
      // A removed provider/* wildcard with no live adapter relaxes instead of pinning the deleted wildcard,
      // while still respecting any previously observed adapterCeiling.
      const relaxedWindow = nextAdapterCeiling !== undefined
        ? Math.min(fallbackFloor, nextAdapterCeiling)
        : fallbackFloor;
      nextEntry = {
        window: relaxedWindow,
        firstResolved: relaxedWindow,
        safetyWindow: relaxedWindow,
        source: 'fallback',
        trusted: false,
        ...routeFields,
        ...ceilingField,
      };
    } else if (previous.overrideAboveAdapter === true && !overrideAboveAdapter) {
      // Turning off allowWindowMapAboveAdapter or removing the exact map immediately revokes the
      // elevated safetyWindow even when live adapter metadata is unavailable.
      const clamped = nextAdapterCeiling !== undefined ? nextAdapterCeiling : fallbackFloor;
      nextEntry = {
        window: clamped,
        firstResolved: clamped,
        safetyWindow: clamped,
        source: nextAdapterCeiling !== undefined ? 'locked' : 'fallback',
        trusted: nextAdapterCeiling !== undefined,
        ...routeFields,
        ...ceilingField,
      };
    } else {
      nextEntry = {
        window: previous.window,
        firstResolved: previous.firstResolved,
        safetyWindow: previous.safetyWindow,
        source: previous.source === 'config' && previous.mappedWindow == null ? 'config' : 'locked',
        trusted: true,
        ...routeFields,
        ...(previous.mappedWindow != null ? { mappedWindow: previous.mappedWindow } : {}),
        ...(previous.wildcardMapped === true ? { wildcardMapped: true } : {}),
        ...(previous.overrideAboveAdapter === true ? { overrideAboveAdapter: true } : {}),
        ...ceilingField,
      };
    }
  } else {
    const hasLegacyCeilingRisk =
      previous.mappedWindow == null &&
      previous.adapterCeiling == null &&
      isPositiveFiniteWindow(previous.safetyWindow) &&
      isPositiveFiniteWindow(previous.window) &&
      previous.safetyWindow < previous.window &&
      validAdapter === undefined;
    const overrideChanged = Boolean(previous.overrideAboveAdapter) !== overrideAboveAdapter;
    const wildcardRemoved =
      previous.wildcardMapped === true && wildcardMapped === undefined && exactMapped === undefined;
    const exactMapChanged =
      !hasLegacyCeilingRisk &&
      (overrideChanged ||
        (exactMapped !== undefined && (previous.wildcardMapped || previous.mappedWindow !== exactMappedField.mappedWindow)) ||
        (exactMapped === undefined && (previous.mappedWindow != null || previous.source === 'config')));
    if (wildcardRemoved) {
      nextEntry = {
        window: candidate,
        firstResolved: candidate,
        safetyWindow: safetyCandidate,
        source,
        trusted: currentIsTrusted,
        ...routeFields,
        ...exactMappedField,
        ...overrideField,
        ...ceilingField,
      };
    } else if (exactMapChanged) {
      const nextWindow = overrideAboveAdapter
        ? exactMapped
        : (previous.overrideAboveAdapter === true ? safetyCandidate : Math.max(previous.window, safetyCandidate));
      nextEntry = {
        window: nextWindow,
        firstResolved: nextWindow,
        safetyWindow: safetyCandidate,
        source: 'locked',
        trusted: true,
        ...routeFields,
        ...exactMappedField,
        ...wildcardField,
        ...overrideField,
        ...ceilingField,
      };
    } else {
      nextEntry = {
        window: previous.window,
        firstResolved: previous.firstResolved,
        safetyWindow: Math.min(previous.safetyWindow, safetyCandidate),
        source: 'locked',
        trusted: true,
        ...routeFields,
        ...(hasLegacyCeilingRisk ? {} : exactMappedField),
        ...wildcardField,
        ...overrideField,
        ...ceilingField,
      };
    }
  }
  return { entry: nextEntry, matched, fallbackFloor };
}

// A mapped cap may also appear as an adapter or reopened lock. Only shrink
// the compaction reserve when the real adapter can accommodate the raw request.
export function resolveScaledReservedCompletionTokens({ safetyWindow, adapterWindow, rawReserved, matchedMap }) {
  if (matchedMap?.value !== safetyWindow || !Number.isFinite(safetyWindow) || safetyWindow <= 0 || !Number.isFinite(adapterWindow) ||
      adapterWindow <= safetyWindow || adapterWindow <= rawReserved || !Number.isFinite(rawReserved) || rawReserved <= 0) {
    return rawReserved;
  }
  // Dividing first can round an exact token boundary down by one.
  let scaled;
  if (Number.isSafeInteger(rawReserved) && Number.isSafeInteger(safetyWindow) && Number.isSafeInteger(adapterWindow)) {
    const product = rawReserved * safetyWindow;
    scaled = Number.isSafeInteger(product)
      ? Math.floor(product / adapterWindow)
      : Number(BigInt(rawReserved) * BigInt(safetyWindow) / BigInt(adapterWindow));
  } else {
    scaled = Math.floor((rawReserved / adapterWindow) * safetyWindow);
  }
  return Math.min(rawReserved, Math.max(0, scaled), Math.max(0, safetyWindow - 1));
}

/**
 * Project a resolved route without changing the lock. Only pressure and retention
 * use the soft cap. Invalid hard budgets and hard retention conflicts still throw.
 */
export function resolveEffectiveCompactSpec({ policy, safetyWindow, adapterWindow, rawReserved, matchedMap, windowSource }) {
  const hardReserved = resolveScaledReservedCompletionTokens({ safetyWindow, adapterWindow, rawReserved, matchedMap });
  const hardSpec = {
    ...resolveCompactSpec(policy, safetyWindow, hardReserved),
    workingWindow: safetyWindow,
    largeWindowSoftCapApplied: false,
  };
  const workingWindow = policy.largeWindowSoftCapTokens ?? DEFAULT_LARGE_WINDOW_SOFT_CAP_TOKENS;
  if (windowSource === 'config' || matchedMap || !Number.isInteger(workingWindow) || workingWindow <= 0 ||
      safetyWindow < LARGE_WINDOW_THRESHOLD_TOKENS || safetyWindow <= workingWindow) return hardSpec;

  const workingReserved = resolveScaledReservedCompletionTokens({
    safetyWindow: workingWindow, adapterWindow: safetyWindow, rawReserved,
    matchedMap: { value: workingWindow, matchKind: 'soft-cap' },
  });
  try {
    const softSpec = resolveCompactSpec(policy, workingWindow, workingReserved);
    if (softSpec.thresholdTokens >= hardSpec.thresholdTokens) return hardSpec;
    return {
      ...hardSpec,
      pressureBudgetTokens: softSpec.pressureBudgetTokens,
      thresholdTokens: softSpec.thresholdTokens,
      retainTokens: softSpec.retainTokens,
      workingWindow,
      largeWindowSoftCapApplied: true,
    };
  } catch (error) {
    if (error.code === 'COMPACTION_RETAIN_EXCEEDS_THRESHOLD') return hardSpec;
    throw error;
  }
}

/**
 * Project the effective runtime `safetyWindow` and reserve-scaling behavior using
 * `projectLockedWindow` and `routing-budget.js` reserve scaling so Settings/RPC
 * predictions stay 100% identical to the next runtime `resolveSpec`.
 */
export function evaluateWindowBudgetGuard({
  provider = null,
  model = null,
  liveAdapterWindow = null,
  adapterWindow = null,
  rawReserved = null,
  effectiveFallback = null,
  clampMin = 65536,
  effectiveMap = null,
  lockedEntry = null,
  allowWindowMapAboveAdapter = false,
} = {}) {
  if (typeof rawReserved !== 'number' || !Number.isFinite(rawReserved) || rawReserved < 0) {
    return null;
  }
  const validAdapter = isPositiveFiniteWindow(liveAdapterWindow)
    ? Math.round(liveAdapterWindow)
    : (isPositiveFiniteWindow(adapterWindow) ? Math.round(adapterWindow) : undefined);
  const safeClampMin = isPositiveFiniteWindow(clampMin) ? Math.round(clampMin) : 65536;
  const fallbackNum = isPositiveFiniteWindow(effectiveFallback) ? Math.round(effectiveFallback) : 200000;
  const previous = lockedEntry && typeof lockedEntry === 'object' ? lockedEntry : null;
  const { entry, matched, fallbackFloor } = projectLockedWindow({
    previous,
    provider: provider ?? undefined,
    model: model ?? undefined,
    adapterWindow: validAdapter,
    providerMap: effectiveMap,
    fallback: fallbackNum,
    clampMin: safeClampMin,
    allowWindowMapAboveAdapter: allowWindowMapAboveAdapter === true,
  });
  const windowUsed = isPositiveFiniteWindow(entry?.safetyWindow) ? Math.round(entry.safetyWindow) : null;
  if (!isPositiveFiniteWindow(windowUsed)) {
    return null;
  }

  const matchedKey = matched
    ? (matched.matchKind === 'exact' ? `${provider}/${model}` : `${provider}/*`)
    : null;
  const effectiveReserved = resolveScaledReservedCompletionTokens({
    safetyWindow: windowUsed, adapterWindow: validAdapter, rawReserved, matchedMap: matched,
  });
  const scaled = effectiveReserved !== rawReserved;
  const targetKind = matched ? 'map' : (validAdapter !== undefined ? 'adapter' : 'fallback');
  return {
    targetKind,
    matchedKey,
    matchedValue: matched ? matched.value : null,
    window: windowUsed,
    fallbackFloor,
    fallbackBudget: fallbackFloor - rawReserved,
    rawReserved,
    effectiveReserved,
    scaled,
    effectiveBudget: windowUsed - effectiveReserved,
  };
}

/**
 * 从适配器声明里取窗口。`resolveModelInfo` 的返回结构在不同版本里
 * 可能是 `info.context.contextWindow` 或 `info.contextWindow`，两种都认。
 * @param {unknown} info
 * @returns {number|undefined}
 */
export function contextWindowOf(info) {
  if (!info || typeof info !== 'object') return undefined;
  const candidates = [
    info.context?.contextWindow,
    info.contextWindow,
    info.context?.window,
    info.window,
    info.model?.contextWindow,
  ];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

/**
 * 从适配器声明里取默认输出上限。
 * @param {unknown} info
 * @returns {number|undefined}
 */
export function defaultMaxTokensOf(info) {
  if (!info || typeof info !== 'object') return undefined;
  const candidates = [
    info.defaultMaxTokens,
    info.context?.defaultMaxTokens,
    info.model?.defaultMaxTokens,
    info.maxTokens,
  ];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

function validateWindowRecord(rec) {
  if (
    !rec ||
    typeof rec !== 'object' ||
    !Number.isFinite(rec.window) ||
    !Number.isFinite(rec.safetyWindow) ||
    !(rec.window > 0) ||
    !(rec.safetyWindow > 0) ||
    rec.safetyWindow > rec.window ||
    rec.firstResolved !== rec.window
  ) {
    throw new Error('invalid durable context window');
  }
}

export function isPollutedWindowRecord(rec) {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.source === 'fallback' || rec.trusted === false) return true;
  return (
    rec.provider === undefined &&
    rec.model === undefined &&
    rec.byRoute === undefined &&
    rec.trusted === undefined &&
    rec.safetyWindow === 200000 &&
    (rec.source === 'fallback' || rec.source === 'locked')
  );
}

export function isUntrustedWindowRecord(rec, fallbackFloor, hasRoute) {
  if (!rec || typeof rec !== 'object') return false;
  if (rec.source === 'fallback' || rec.trusted === false) return true;
  return Boolean(
    hasRoute &&
      rec.provider === undefined &&
      rec.model === undefined &&
      rec.byRoute === undefined &&
      rec.trusted === undefined &&
      (rec.safetyWindow === fallbackFloor || rec.safetyWindow === 200000) &&
      (rec.source === 'fallback' || rec.source === 'locked'),
  );
}

function extractRouteRecord(stored, provider, model) {
  if (!stored || typeof stored !== 'object') return undefined;
  const hasRoute =
    typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0;
  if (!hasRoute) return stored;
  const rk = keyOf(provider, model);
  if (stored.byRoute && typeof stored.byRoute === 'object') {
    if (Object.hasOwn(stored.byRoute, rk)) return stored.byRoute[rk];
    if (typeof stored.provider === 'string' && stored.provider.length > 0 && typeof stored.model === 'string' && stored.model.length > 0) {
      return stored.provider === provider && stored.model === model ? stored : undefined;
    }
    return stored.provider === undefined && stored.model === undefined ? stored : undefined;
  }
  if (typeof stored.provider === 'string' && stored.provider.length > 0 && typeof stored.model === 'string' && stored.model.length > 0) {
    return stored.provider === provider && stored.model === model ? stored : undefined;
  }
  return stored;
}

export function resolveLockedRouteWindow(stored, provider, model) {
  const entry = extractRouteRecord(stored, provider, model);
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.safetyWindow === 'number' && Number.isFinite(entry.safetyWindow) && entry.safetyWindow > 0) {
    return entry;
  }
  return null;
}

/**
 * 解析并锁定一个会话（及对应模型路由）的上下文窗口。
 *
 * @param {object} args
 * @param {object} args.session            会话对象（用作 WeakMap 键）
 * @param {string|undefined} args.provider
 * @param {string|undefined} args.model
 * @param {number|undefined} args.adapterWindow   适配器声明的窗口
 * @param {Readonly<Record<string, number>>} args.providerMap  配置里的显式映射
 * @param {number} args.fallback
 * @param {number} args.clampMin
 * @returns {{ window: number, safetyWindow: number, source: 'config'|'adapter'|'fallback'|'locked', firstResolved: number, trusted?: boolean, provider?: string, model?: string, byRoute?: Record<string, any> }}
 */
export function lockWindow(args) {
  const { session, provider, model, adapterWindow, providerMap, fallback, clampMin, allowWindowMapAboveAdapter = false } = args;
  if (!session || typeof session !== 'object') throw new Error('window locking requires a session');
  const stable = typeof session.id === 'string' ? JSON.stringify([session.id]) : undefined;
  const cached = stable ? persistent.get(stable) : cache.get(session)?.locked;
  const stored = args.persisted ?? cached;
  const previous = extractRouteRecord(stored, provider, model);

  const hasRoute =
    typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0;
  const routeKey = hasRoute ? keyOf(provider, model) : null;
  if (stored) validateWindowRecord(stored);
  if (previous && previous !== stored) validateWindowRecord(previous);

  const { entry: nextEntry } = projectLockedWindow({
    previous,
    provider,
    model,
    adapterWindow,
    providerMap,
    fallback,
    clampMin,
    allowWindowMapAboveAdapter: allowWindowMapAboveAdapter === true,
  });

  const nextByRoute = {};
  if (stored?.byRoute && typeof stored.byRoute === 'object') {
    for (const [k, v] of Object.entries(stored.byRoute)) {
      if (v && typeof v === 'object') nextByRoute[k] = { ...v };
    }
  }
  if (
    stored &&
    typeof stored.provider === 'string' &&
    stored.provider.length > 0 &&
    typeof stored.model === 'string' &&
    stored.model.length > 0
  ) {
    const storedRk = keyOf(stored.provider, stored.model);
    if (!Object.hasOwn(nextByRoute, storedRk)) {
      const { byRoute: _nested, ...storedFlat } = stored;
      nextByRoute[storedRk] = storedFlat;
    }
  }
  if (routeKey) {
    if (Object.hasOwn(nextByRoute, routeKey)) delete nextByRoute[routeKey];
    nextByRoute[routeKey] = { ...nextEntry };
    const routeKeys = Object.keys(nextByRoute);
    while (routeKeys.length > MAX_ROUTE_RECORDS) {
      const oldest = routeKeys.shift();
      delete nextByRoute[oldest];
    }
  }

  const record = {
    ...nextEntry,
    ...(Object.keys(nextByRoute).length > 0 ? { byRoute: nextByRoute } : {}),
  };
  cache.set(session, { locked: record });
  if (stable) { persistent.set(stable, record); if (persistent.size > 1024) persistent.delete(persistent.keys().next().value); }
  return { ...record };
}

/**
 * 读取一个会话已经锁定的窗口，不触发解析。
 * @param {object} session
 * @param {string|undefined} provider
 * @param {string|undefined} model
 */
export function peekLockedWindow(session, provider, model) {
  const stored = typeof session?.id === 'string' ? persistent.get(JSON.stringify([session.id])) : cache.get(session)?.locked;
  return extractRouteRecord(stored, provider, model)?.window;
}
