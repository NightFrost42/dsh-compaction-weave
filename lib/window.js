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
 * Project the effective runtime `safetyWindow` and reserve-scaling behavior using
 * the exact same precedence (`exact > liveAdapterWindow > wildcard > Math.max(fallback, clampMin)`)
 * and monotonic lock rules as `lockWindow` + `routing-budget.js`.
 * Returns `null` when `rawReserved` is unknown so small-model configs without an
 * active session are never blocked by fabricated defaults.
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
} = {}) {
  if (typeof rawReserved !== 'number' || !Number.isFinite(rawReserved) || rawReserved < 0) {
    return null;
  }
  const validAdapter = isPositiveFiniteWindow(liveAdapterWindow)
    ? Math.round(liveAdapterWindow)
    : (isPositiveFiniteWindow(adapterWindow) ? Math.round(adapterWindow) : undefined);
  const matched = lookupProviderWindow(effectiveMap, provider ?? undefined, model ?? undefined);
  const exactMapped = matched?.matchKind === 'exact' ? matched.value : undefined;
  const wildcardMapped = matched?.matchKind === 'provider-wildcard' ? matched.value : undefined;
  const safeClampMin = isPositiveFiniteWindow(clampMin) ? Math.round(clampMin) : 65536;
  const fallbackNum = isPositiveFiniteWindow(effectiveFallback) ? Math.round(effectiveFallback) : null;
  const fallbackFloor = fallbackNum !== null ? Math.max(fallbackNum, safeClampMin) : null;

  if (!matched && validAdapter === undefined && fallbackFloor === null) {
    return null;
  }

  const currentSource = exactMapped !== undefined
    ? 'config'
    : validAdapter !== undefined
      ? 'adapter'
      : wildcardMapped !== undefined
        ? 'config'
        : 'fallback';
  const currentIsTrusted = currentSource === 'config' || currentSource === 'adapter';
  const previous = lockedEntry && typeof lockedEntry === 'object' ? lockedEntry : null;
  const hasRoute =
    typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0;
  const prevCeiling = isPositiveFiniteWindow(previous?.adapterCeiling)
    ? Math.round(previous.adapterCeiling)
    : (previous?.source === 'adapter' && isPositiveFiniteWindow(previous.window) ? Math.round(previous.window) : undefined);
  const nextAdapterCeiling =
    validAdapter !== undefined && prevCeiling !== undefined
      ? Math.min(validAdapter, prevCeiling)
      : (validAdapter ?? prevCeiling);
  const safetyValues = [matched?.value, validAdapter, nextAdapterCeiling].filter(isPositiveFiniteWindow);
  const safetyCandidate = safetyValues.length > 0 ? Math.min(...safetyValues) : fallbackFloor;

  let windowUsed;
  if (!currentIsTrusted) {
    if (
      previous &&
      !isUntrustedWindowRecord(previous, fallbackFloor ?? safeClampMin, hasRoute) &&
      isPositiveFiniteWindow(previous.safetyWindow)
    ) {
      windowUsed = Math.round(previous.safetyWindow);
    } else {
      windowUsed = fallbackFloor;
    }
  } else if (!previous || isUntrustedWindowRecord(previous, fallbackFloor ?? safeClampMin, hasRoute)) {
    windowUsed = safetyCandidate;
  } else {
    const hasLegacyCeilingRisk =
      previous.mappedWindow == null &&
      previous.adapterCeiling == null &&
      isPositiveFiniteWindow(previous.safetyWindow) &&
      isPositiveFiniteWindow(previous.window) &&
      previous.safetyWindow < previous.window &&
      validAdapter === undefined;
    const exactMapChanged =
      !hasLegacyCeilingRisk &&
      ((exactMapped !== undefined && previous.mappedWindow !== exactMapped) ||
        (exactMapped === undefined && (previous.mappedWindow != null || previous.source === 'config')));
    windowUsed = exactMapChanged
      ? safetyCandidate
      : (isPositiveFiniteWindow(previous.safetyWindow) && isPositiveFiniteWindow(safetyCandidate)
          ? Math.min(Math.round(previous.safetyWindow), safetyCandidate)
          : (safetyCandidate ?? Math.round(previous.safetyWindow)));
  }
  if (!isPositiveFiniteWindow(windowUsed)) {
    return null;
  }

  const matchedKey = matched
    ? (matched.matchKind === 'exact' ? `${provider}/${model}` : `${provider}/*`)
    : null;
  // Mirror routing-budget.js:1221 literally: scale compaction reserve ONLY when matched.value === locked.safetyWindow
  // and liveAdapterWindow > locked.safetyWindow && liveAdapterWindow > rawReserved && rawReserved > locked.safetyWindow * 0.5.
  const scaled =
    Boolean(matched) &&
    matched.value === windowUsed &&
    validAdapter !== undefined &&
    validAdapter > windowUsed &&
    validAdapter > rawReserved &&
    rawReserved > windowUsed * 0.5;
  const effectiveReserved = scaled ? Math.min(rawReserved, Math.floor(windowUsed * 0.25)) : rawReserved;
  const targetKind = matched ? 'map' : (validAdapter !== undefined ? 'adapter' : 'fallback');
  return {
    targetKind,
    matchedKey,
    matchedValue: matched ? matched.value : null,
    window: windowUsed,
    fallbackFloor,
    fallbackBudget: fallbackFloor !== null ? fallbackFloor - rawReserved : null,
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

function isUntrustedWindowRecord(rec, fallbackFloor, hasRoute) {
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
  const { session, provider, model, adapterWindow, providerMap, fallback, clampMin } = args;
  if (!session || typeof session !== 'object') throw new Error('window locking requires a session');
  const stable = typeof session.id === 'string' ? JSON.stringify([session.id]) : undefined;
  const cached = stable ? persistent.get(stable) : cache.get(session)?.locked;
  const stored = args.persisted ?? cached;
  const previous = extractRouteRecord(stored, provider, model);

  const hasRoute =
    typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0;
  const routeKey = hasRoute ? keyOf(provider, model) : null;
  const matched = lookupProviderWindow(providerMap, provider, model);
  const exactMapped = matched?.matchKind === 'exact' ? matched.value : undefined;
  const wildcardMapped = matched?.matchKind === 'provider-wildcard' ? matched.value : undefined;
  const validAdapter = isPositiveFiniteWindow(adapterWindow) ? adapterWindow : undefined;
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

  if (stored) validateWindowRecord(stored);
  if (previous && previous !== stored) validateWindowRecord(previous);

  const prevCeiling = isPositiveFiniteWindow(previous?.adapterCeiling)
    ? previous.adapterCeiling
    : (previous?.source === 'adapter' && isPositiveFiniteWindow(previous.window) ? previous.window : undefined);
  const nextAdapterCeiling =
    validAdapter !== undefined && prevCeiling !== undefined
      ? Math.min(validAdapter, prevCeiling)
      : (validAdapter ?? prevCeiling);
  const safetyValues = [matched?.value, validAdapter, nextAdapterCeiling].filter(isPositiveFiniteWindow);
  const safetyCandidate = safetyValues.length > 0 ? Math.min(...safetyValues) : fallbackFloor;

  let nextEntry;
  const routeFields = hasRoute
    ? { provider, model }
    : (previous?.provider && previous?.model ? { provider: previous.provider, model: previous.model } : {});
  const exactMappedField = exactMapped !== undefined ? { mappedWindow: exactMapped } : {};
  const ceilingField = nextAdapterCeiling !== undefined ? { adapterCeiling: nextAdapterCeiling } : {};
  if (!previous) {
    // 1. Fresh lock for this session or newly switched model route.
    nextEntry = {
      window: candidate,
      firstResolved: candidate,
      safetyWindow: safetyCandidate,
      source,
      trusted: currentIsTrusted,
      ...(hasRoute ? { provider, model } : {}),
      ...exactMappedField,
      ...ceilingField,
    };
  } else if (isUntrustedWindowRecord(previous, fallbackFloor, hasRoute)) {
    if (currentIsTrusted) {
      // 2. Replace untrusted fallback / legacy polluted 200k guess with trusted metadata.
      nextEntry = {
        window: candidate,
        firstResolved: candidate,
        safetyWindow: safetyCandidate,
        source,
        trusted: true,
        ...(hasRoute ? { provider, model } : {}),
        ...exactMappedField,
        ...ceilingField,
      };
    } else {
      // 3. Keep fallback status until a trusted source arrives.
      nextEntry = {
        window: previous.window,
        firstResolved: previous.firstResolved,
        safetyWindow: previous.safetyWindow,
        source: 'fallback',
        trusted: false,
        ...(hasRoute ? { provider, model } : {}),
      };
    }
  } else if (!currentIsTrusted) {
    // 4. Never tighten or overwrite a trusted lock using an untrusted fallback guess.
    // Preserve legacy config source without mappedWindow so a transient lookup failure
    // does not block clearing recovery once a trusted adapter arrives.
    nextEntry = {
      window: previous.window,
      firstResolved: previous.firstResolved,
      safetyWindow: previous.safetyWindow,
      source: previous.source === 'config' && previous.mappedWindow === undefined ? 'config' : 'locked',
      trusted: true,
      ...routeFields,
      ...(previous.mappedWindow !== undefined ? { mappedWindow: previous.mappedWindow } : {}),
      ...ceilingField,
    };
  } else {
    // Legacy records without mappedWindow/adapterCeiling and safetyWindow < window may have been
    // tightened by an earlier physical small adapter; refuse to lift when adapter lookup fails.
    const hasLegacyCeilingRisk =
      previous.mappedWindow === undefined &&
      previous.adapterCeiling === undefined &&
      previous.safetyWindow < previous.window &&
      validAdapter === undefined;
    const exactMapChanged =
      !hasLegacyCeilingRisk &&
      ((exactMapped !== undefined && previous.mappedWindow !== exactMapped) ||
        (exactMapped === undefined && (previous.mappedWindow !== undefined || previous.source === 'config')));
    if (exactMapChanged) {
      // 5a. Explicit exact windowProviderMap change (or clearing an active/legacy config mapping)
      // reconverges safetyWindow to the trusted capacity bounded by adapterCeiling.
      const nextWindow = Math.max(previous.window, safetyCandidate);
      nextEntry = {
        window: nextWindow,
        firstResolved: nextWindow,
        safetyWindow: safetyCandidate,
        source: 'locked',
        trusted: true,
        ...routeFields,
        ...exactMappedField,
        ...ceilingField,
      };
    } else {
      // 5b. Same-route trusted update without safe exact map change: keep Q13 monotonic tightening.
      nextEntry = {
        window: previous.window,
        firstResolved: previous.firstResolved,
        safetyWindow: Math.min(previous.safetyWindow, safetyCandidate),
        source: 'locked',
        trusted: true,
        ...routeFields,
        ...(hasLegacyCeilingRisk ? {} : exactMappedField),
        ...ceilingField,
      };
    }
  }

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
