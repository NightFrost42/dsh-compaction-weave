import {summaryRetryPolicy,retryableSummaryError as baseRetryableSummaryError,isExplicitHttp4xxError,waitForSummaryRetry,CONTENT_RETRY_CODES as BASE_CONTENT_RETRY_CODES} from './summary-retry.js';
import { safeErrorText } from './redact.js';
import { safeSessionRequestHeader, safeSessionToolHistory } from './meter.js';
import { isBiliProxyPreflightError, isWindowOverflowError } from './bili-conflict.js';
import {
  inspectMessagesImages,
  isImageOffloadRequiredError,
  isUnsupportedImageInputError,
  isUpstreamMultimodal400Error,
} from './image-budget.js';
const CONTENT_RETRY_CODES=new Set([...BASE_CONTENT_RETRY_CODES,'SUMMARY_FOREIGN_BILI_FORMAT']);
const GENERATION_RETRY_CODES=new Set([
  ...CONTENT_RETRY_CODES,
  'SUMMARY_NOT_SMALLER',
  'SUMMARY_STRUCTURE_INVALID',
  'SUMMARY_INVALID',
  'CONSTRAINT_LOST',
  'CONSTRAINT_POLARITY_LOST',
  'PROGRESS_FACT_CONFLICT',
  'RETIRED_MEMORY_REINTRODUCED',
  'AUDIT_UNAVAILABLE',
]);
const retryableSummaryError=error=>!isBiliProxyPreflightError(error)&&(error?.code==='SUMMARY_FOREIGN_BILI_FORMAT'||baseRetryableSummaryError(error));
const QUOTA_FAILOVER_CODES = new Set([
  'QUOTA',
  'ACCOUNT_QUOTA',
  'INSUFFICIENT_QUOTA',
  'PAYMENT_REQUIRED',
]);
const UNAVAILABLE_TARGET_STATUSES = new Set([401, 402, 403, 404]);

export function isUnavailableIndependentTarget(error) {
  const seen = new Set();
  for (let e = error; e && seen.size < 5 && !seen.has(e); e = e.cause) {
    seen.add(e);
    if (e.name === 'AbortError' || e.code === 'ABORTED' || e.code === 'cancelled') return false;
    const status = Number(e.status ?? e.statusCode ?? e.httpStatus ?? e.response?.status ?? e.failure?.status);
    if (status === 429) return false;
    const rawCodes = [
      e.code,
      e.failureCode,
      e.failure?.code,
      ...(Array.isArray(e.failureCodes) ? e.failureCodes : []),
    ];
    if (rawCodes.some((c) => typeof c === 'string' && /^RATE_LIMIT(?:ED|_EXCEEDED)?$/i.test(c.trim()))) {
      return false;
    }
    if (UNAVAILABLE_TARGET_STATUSES.has(status)) return true;
    if (rawCodes.some((c) => typeof c === 'string' && QUOTA_FAILOVER_CODES.has(c.trim().toUpperCase()))) {
      return true;
    }
  }
  return false;
}
import {beginDiagnosticAttempt,finishDiagnosticAttempt,noteDiagnosticAuditFallback,trackAuditDiagnostic} from './failure-diagnostics.js';
import { diagnoseHeuristicFallbackVerdict, MAX_AUDIT_FALLBACK_CONFLICTS } from './audit-fallback.js';
import { combineSignals } from './abort.js';
import {
  buildFittedSummaryRequest,
  assertSummaryCapacity,
  deriveRequestCapacityForMaxTokens,
  detectSummaryInputLanguage,
  modelMaxOutputTokensOf,
  observeSummaryOverflow,
  resolveSummaryModelInfo,
  sanitizeJsonValueForWire,
  selectScopedSummaryTargets,
  targetSummaryTokenLimit,
  targetSupportsImageInput,
} from './summary-budget.js';
import { REASONING_EFFORT_LADDER } from './config.js';
import { traceStagePoint } from './stage-trace.js';
// L3 + L4: Summarization dispatch.
//
// 默认单目标执行：未显式配置 summarizationProvider/Model 时跟随主对话路由，
// 仅当用户显式配置 summarizationFallbacks（最多 4 项）且当前目标不可用时才按顺序顺延；
// 每次尝试独立超时并按类别记录失败原因，便于排查。
// 摘要指令作为最后一条 user 消息追加，保留前面的对话前缀以便复用 provider 缓存。

import { SummaryAssembler, summaryText } from './meter.js';
import { SummaryProgress } from './summary-progress.js';
import { flattenToolInputForIsolation } from './region.js';
import { compileCheckpointSlots, unwrapJsonSectionMap } from './validate.js';

export { REASONING_EFFORT_LADDER };

const COMPACTION_PURPOSE = 'compaction';
const DEFAULT_PROGRESS_THROTTLE_MS = 500;

/**
 * 从会话的持久路由里拿 provider/model，用于「摘要跟着主对话走」。
 * @param {object} agent
 */
export function latestDurableTarget(agent) {
  const header = safeSessionRequestHeader(agent?.session);
  const config = header?.config;
  if (config && typeof config === 'object') {
    const provider = typeof config.provider === 'string' ? config.provider : undefined;
    const model = typeof config.model === 'string' ? config.model : undefined;
    if (provider && model) {
      return {
        provider,
        model,
        reasoningEffort: config.reasoningEffort,
        temperature: config.temperature,
        stop: config.stop,
      };
    }
  }
  return undefined;
}

/**
 * agent 自己声明的目标。
 * @param {object} agent
 */
export function agentTarget(agent) {
  const options = agent?.options;
  if (!options || typeof options !== 'object') return undefined;
  const provider = typeof options.provider === 'string' ? options.provider : undefined;
  const model = typeof options.model === 'string' ? options.model : undefined;
  if (!provider || !model) return undefined;
  return { provider, model, reasoningEffort: options.reasoningEffort, temperature: options.temperature, stop: options.stop };
}

/**
 * Read the agent's live selected model (`modelSelection` from `agent/pre-step` or
 * `agent.model.current()` per DSH `0.2.2-rc.1`).
 * @param {object} agent
 * @param {object} [modelSelection]
 */
export function liveModelSelectionTarget(agent, modelSelection = undefined) {
  const pick = (raw) => {
    if (!raw || typeof raw !== 'object') return undefined;
    const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
    const model = typeof raw.model === 'string' ? raw.model.trim() : '';
    if (!provider || !model) return undefined;
    const effort =
      typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
        ? raw.reasoningEffort.trim()
        : undefined;
    return {
      provider,
      model,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    };
  };
  const fromStep = pick(modelSelection);
  if (fromStep) return fromStep;
  try {
    const current = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined;
    return pick(current);
  } catch {
    return undefined;
  }
}

/**
 * 组装按优先级排的摘要目标链。
 *
 * @param {object} args
 * @param {{summarizationProvider: string|null, summarizationModel: string|null}} args.config
 * @param {object} args.agent
 * @param {object} [args.modelSelection]
 * @returns {{targets: {provider:string, model:string, reasoningEffort?:any, temperature?:any, stop?:any}[], source: string, primary?: object}}
 */
export function resolveSummaryTargets({ config, agent, modelSelection = undefined }) {
  const targets = [];
  const seen = new Set();
  const selected = liveModelSelectionTarget(agent, modelSelection);
  const durable = latestDurableTarget(agent);
  const declared = agentTarget(agent);
  const mainRouteKeys = new Set(
    [selected, durable, declared]
      .filter((t) => t?.provider && t?.model)
      .map((t) => `${t.provider}/${t.model}`),
  );
  let primary;
  const push = (target, source) => {
    if (!target) return false;
    if (source !== 'config' && source !== 'config-fallback') primary ??= target;
    const key = `${target.provider}/${target.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    targets.push({ ...target, source });
    return true;
  };
  const pushConfiguredTarget = (rawTarget, source) => {
    push(
      {
        ...rawTarget,
        ...reusableControls(rawTarget, declared),
        ...reusableControls(rawTarget, durable),
        ...reusableControls(rawTarget, selected),
      },
      source,
    );
  };

  if (config.summarizationProvider && config.summarizationModel) {
    // The configured route has priority, but must retain the active controls
    // when it names that exact route. Deduplication must not erase MAX.
    pushConfiguredTarget({ provider: config.summarizationProvider, model: config.summarizationModel }, 'config');
    if (Array.isArray(config.summarizationFallbacks)) {
      for (const fb of config.summarizationFallbacks) {
        if (fb?.provider && fb?.model && !mainRouteKeys.has(`${fb.provider}/${fb.model}`)) {
          pushConfiguredTarget({ provider: fb.provider, model: fb.model }, 'config-fallback');
        }
      }
    }
  }
  // DSH 0.2.2-rc.1 route priority: live model selection (`modelSelection` /
  // `agent.model.current()`) -> durable session `requestHeader()` -> initial `agent.options`.
  if (selected) {
    const targetWithControls = {
      ...selected,
      ...reusableControls(selected, durable),
      ...reusableControls(selected, selected),
    };
    if (selected.reasoningEffort === undefined) delete targetWithControls.reasoningEffort;
    push(targetWithControls, 'model');
  }
  push(durable, 'session');
  push(declared ? { ...declared, ...reusableControls(declared, durable) } : undefined, 'agent');

  const chain = { targets, source: targets[0]?.source ?? 'none' };
  // A configured target can shadow the live route, leaving an older route
  // first among non-config targets. Keep the live controls out of serialized chains.
  if (chain.source === 'config' && targets.length > 1 &&
      primary?.provider === targets[0].provider && primary.model === targets[0].model) {
    Object.defineProperty(chain, 'primary', { value: primary });
  }
  return chain;
}

const DISABLED_REASONING_EFFORTS = Object.freeze(['none', 'off', 'disabled']);
const DISABLED_REASONING_EFFORT_SET = new Set(DISABLED_REASONING_EFFORTS);
const LOW_OR_LOWER_EFFORTS = new Set(['low', 'minimal', ...DISABLED_REASONING_EFFORTS]);
const DIRECT_REASONING_EFFORTS = new Set(['low', 'minimal', 'medium', 'high', 'xhigh', 'max']);
const EFFORT_RANK = new Map([
  ['max', 0],
  ['xhigh', 1],
  ['high', 2],
  ['medium', 3],
  ['low', 4],
  ['minimal', 5],
  ['none', 6],
  ['off', 6],
  ['disabled', 6],
]);
const LOWEST_FIRST_EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function normalizeEffortKey(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function buildSupportedEffortsIndex(rawEfforts) {
  if (!Array.isArray(rawEfforts)) {
    return { supportedEfforts: undefined, canonicalByLower: null };
  }
  const supportedEfforts = [];
  const canonicalByLower = new Map();
  for (const entry of rawEfforts) {
    const rawId =
      typeof entry === 'string'
        ? entry.trim()
        : typeof entry?.id === 'string'
          ? entry.id.trim()
          : '';
    if (!rawId) continue;
    const lower = rawId.toLowerCase();
    if (!canonicalByLower.has(lower)) {
      canonicalByLower.set(lower, rawId);
      supportedEfforts.push(lower);
    }
  }
  return { supportedEfforts, canonicalByLower };
}

function parseModelReasoningCapability(info) {
  if (!info || typeof info !== 'object') {
    return {
      explicitlyLacksReasoning: false,
      supportedEfforts: undefined,
      canonicalByLower: null,
      defaultEffort: undefined,
    };
  }
  const explicitlyLacksReasoning =
    (Object.hasOwn(info, 'reasoning') && (info.reasoning == null || info.reasoning === false)) ||
    (typeof info.id === 'string' &&
      info.id.length > 0 &&
      typeof info.provider === 'string' &&
      info.provider.length > 0 &&
      info.reasoning === undefined);
  if (explicitlyLacksReasoning) {
    return {
      explicitlyLacksReasoning: true,
      supportedEfforts: undefined,
      canonicalByLower: null,
      defaultEffort: undefined,
    };
  }
  const { supportedEfforts, canonicalByLower } = buildSupportedEffortsIndex(info?.reasoning?.efforts);
  const rawDefault = normalizeEffortKey(info?.reasoning?.defaultEffort);
  return {
    explicitlyLacksReasoning: false,
    supportedEfforts,
    canonicalByLower,
    defaultEffort: rawDefault || undefined,
  };
}

function canonicalizeEffort(lower, canonicalByLower) {
  return canonicalByLower?.get(lower) ?? lower;
}

function wouldOmitEscalateEffort(floorEffort, defaultEffort) {
  const def = normalizeEffortKey(defaultEffort);
  if (!def || DISABLED_REASONING_EFFORT_SET.has(def)) return false;
  const defRank = EFFORT_RANK.get(def);
  const floor = normalizeEffortKey(floorEffort);
  if (!floor || DISABLED_REASONING_EFFORT_SET.has(floor)) {
    return defRank === undefined || defRank < 6;
  }
  const floorRank = EFFORT_RANK.get(floor);
  return defRank !== undefined && floorRank !== undefined && defRank < floorRank;
}

function pickLowestSupportedEffort({
  supportedEfforts,
  rejectedEfforts = null,
  canonicalByLower = null,
  strictlyLowerThanEffort = undefined,
  atOrLowerThanEffort = undefined,
}) {
  if (!Array.isArray(supportedEfforts)) return undefined;
  const allowed = new Set(supportedEfforts.map((e) => normalizeEffortKey(e)).filter(Boolean));
  const strictNorm = normalizeEffortKey(strictlyLowerThanEffort);
  const strictRank = strictNorm ? EFFORT_RANK.get(strictNorm) : undefined;
  const maxNorm = normalizeEffortKey(atOrLowerThanEffort);
  const maxRank = maxNorm ? EFFORT_RANK.get(maxNorm) : undefined;
  for (const candidate of LOWEST_FIRST_EFFORTS) {
    if (!allowed.has(candidate) || rejectedEfforts?.has(candidate)) continue;
    const candRank = EFFORT_RANK.get(candidate);
    if (strictRank !== undefined && (candRank === undefined || candRank <= strictRank)) continue;
    if (maxRank !== undefined && (candRank === undefined || candRank < maxRank)) continue;
    return canonicalizeEffort(candidate, canonicalByLower);
  }
  return undefined;
}

function resolveDisabledReasoningEffort({
  supportedEfforts,
  rejectedEfforts = null,
  canonicalByLower = null,
  defaultEffort = undefined,
  explicitlyLacksReasoning = false,
  allowDefaultDisabledProbe = false,
} = {}) {
  if (explicitlyLacksReasoning) {
    return { effort: undefined, reason: 'no-reasoning-capability' };
  }
  if (Array.isArray(supportedEfforts)) {
    const allowed = new Set(supportedEfforts.map((e) => normalizeEffortKey(e)).filter(Boolean));
    for (const d of DISABLED_REASONING_EFFORTS) {
      if (allowed.has(d) && !rejectedEfforts?.has(d)) {
        return { effort: canonicalizeEffort(d, canonicalByLower), reason: 'disable-mapped' };
      }
    }
    if (wouldOmitEscalateEffort('none', defaultEffort)) {
      const lowest = pickLowestSupportedEffort({
        supportedEfforts,
        rejectedEfforts,
        canonicalByLower,
        strictlyLowerThanEffort: defaultEffort,
      });
      if (lowest !== undefined) {
        return { effort: lowest, reason: 'disable-mapped' };
      }
      // Allow falling back to defaultEffort itself only when the model declares NO effort strictly below defaultEffort.
      const anyLowerDeclared = pickLowestSupportedEffort({
        supportedEfforts,
        rejectedEfforts: null,
        canonicalByLower,
        strictlyLowerThanEffort: defaultEffort,
      });
      if (anyLowerDeclared === undefined) {
        const atDefault = pickLowestSupportedEffort({
          supportedEfforts,
          rejectedEfforts,
          canonicalByLower,
          atOrLowerThanEffort: defaultEffort,
        });
        if (atDefault !== undefined) {
          return { effort: atDefault, reason: 'disable-mapped' };
        }
      }
    }
    return { effort: undefined, reason: 'policy' };
  }
  if (allowDefaultDisabledProbe && !rejectedEfforts?.has('none')) {
    return { effort: 'none', reason: 'route-hint' };
  }
  if (wouldOmitEscalateEffort('none', defaultEffort) && !rejectedEfforts?.has('none')) {
    return { effort: 'none', reason: 'disable-mapped' };
  }
  return { effort: undefined, reason: 'policy' };
}

function resolveDowngradedReasoningEffort({
  currentEffort,
  supportedEfforts,
  rejectedEfforts = null,
  canonicalByLower = null,
  defaultEffort = undefined,
  explicitlyLacksReasoning = false,
  triedDisabled = false,
  allowDefaultDisabledProbe = true,
  rescueReason = 'downgraded',
} = {}) {
  if (explicitlyLacksReasoning) {
    return { effort: undefined, reason: 'no-reasoning-capability', changed: Boolean(normalizeEffortKey(currentEffort)) };
  }
  const curNorm = normalizeEffortKey(currentEffort);
  const curRank = curNorm ? EFFORT_RANK.get(curNorm) : undefined;
  const alreadyAtDisabled = Boolean(triedDisabled || DISABLED_REASONING_EFFORT_SET.has(curNorm));

  if (Array.isArray(supportedEfforts)) {
    const { supportedEfforts: normList, canonicalByLower: localMap } = buildSupportedEffortsIndex(supportedEfforts);
    const canonMap = canonicalByLower ?? localMap;
    const allowed = new Set(normList);

    if (!alreadyAtDisabled) {
      for (const d of DISABLED_REASONING_EFFORTS) {
        if (allowed.has(d) && !rejectedEfforts?.has(d)) {
          const mapped = canonicalizeEffort(d, canonMap);
          return { effort: mapped, reason: rescueReason, changed: curNorm !== d };
        }
      }
    }

    const defNorm = normalizeEffortKey(defaultEffort);
    const hasHigherDefault = wouldOmitEscalateEffort(curNorm || 'none', defNorm);
    const isHighTier = curRank !== undefined && curRank <= 3;

    // Pick lowest legal tier strictly below currentEffort when defaultEffort would escalate or current is mid/high-tier.
    if ((hasHigherDefault || isHighTier || !curNorm) && !(alreadyAtDisabled && !hasHigherDefault)) {
      const lower = pickLowestSupportedEffort({
        supportedEfforts: normList,
        rejectedEfforts,
        canonicalByLower: canonMap,
        strictlyLowerThanEffort: curNorm || undefined,
      });
      if (lower !== undefined) {
        const lowerNorm = normalizeEffortKey(lower);
        const lowerRank = EFFORT_RANK.get(lowerNorm);
        const defRank = defNorm ? EFFORT_RANK.get(defNorm) : undefined;
        if (
          defRank === undefined ||
          lowerRank === undefined ||
          lowerRank > defRank ||
          (curRank !== undefined && lowerRank >= defRank)
        ) {
          return { effort: lower, reason: rescueReason, changed: curNorm !== lowerNorm };
        }
      }
    }

    // Never omit when omission falls back to a higher defaultEffort; hold current legal floor instead.
    if (curNorm && allowed.has(curNorm) && !rejectedEfforts?.has(curNorm) && hasHigherDefault) {
      return {
        effort: canonicalizeEffort(curNorm, canonMap),
        reason: 'kept-floor-avoid-default-escalation',
        changed: false,
      };
    }
    return { effort: undefined, reason: rescueReason, changed: Boolean(curNorm) };
  }

  if (!alreadyAtDisabled && allowDefaultDisabledProbe && !rejectedEfforts?.has('none')) {
    return { effort: 'none', reason: rescueReason, changed: curNorm !== 'none' };
  }
  if (curNorm && !rejectedEfforts?.has(curNorm) && wouldOmitEscalateEffort(curNorm, defaultEffort)) {
    return { effort: curNorm, reason: 'kept-floor-avoid-default-escalation', changed: false };
  }
  return { effort: undefined, reason: rescueReason, changed: Boolean(curNorm) };
}
const UNSUPPORTED_REASONING_EFFORT_RE =
  /UNSUPPORTED_REASONING_EFFORT|does not support reasoning effort|unsupported[_ -]?reasoning[_ -]?effort|invalid[_ -]?reasoning[_ -]?effort/i;
const OUTPUT_TOKEN_TRUNCATION_TEXT_RE = /max[-_ ]?(?:output[-_ ]?)?tokens?|\blength\b|output.*limit|token.*cap/i;
const NON_TRUNCATION_INCOMPLETE_RE = /\b(?:content[-_ ]?filter|safety|refusal|policy|moderation|recitation|blocked|prohibited|guardrail)\b/i;
const EXPLICIT_HTTP_4XX_RE =
  /\bhttp[ /:]*4\d\d\b|\b4(?:00|01|03|04|05|13|22)\s+(?:bad request|unauthorized|forbidden|not found|unprocessable)/i;

/**
 * Detect whether an error (or its cause/failure chain) represents an output token
 * cap truncation (`MAX_TOKENS`, or `INCOMPLETE` whose detail explicitly points to
 * max tokens / length / output token cap rather than safety/content-filter/4xx).
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isOutputTokenTruncationError(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return false;
  const seen = new Set();
  const queue = [error];
  const textParts = [];
  let hasMaxTokensCode = false;
  let hasIncompleteCode = false;

  const pushText = (v) => {
    if (typeof v === 'string' && v.trim()) textParts.push(v);
  };

  while (queue.length > 0 && seen.size < 8) {
    const node = queue.shift();
    if (!node) continue;
    if (typeof node === 'string') {
      pushText(node);
      continue;
    }
    if ((typeof node !== 'object' && typeof node !== 'function') || seen.has(node)) continue;
    seen.add(node);

    const status = Number(node.status ?? node.statusCode ?? node.response?.status ?? node.failure?.status);
    if (Number.isFinite(status) && status >= 400 && status < 500) return false;

    const code = typeof node.code === 'string' ? node.code.trim().toUpperCase() : '';
    if (code === 'MAX_TOKENS') hasMaxTokensCode = true;
    if (code === 'INCOMPLETE') hasIncompleteCode = true;
    if (code && NON_TRUNCATION_INCOMPLETE_RE.test(code)) return false;

    pushText(node.message);
    pushText(node.reason);
    pushText(node.reason?.reason);
    pushText(node.reason?.kind);
    pushText(node.reason?.message);
    pushText(node.finishReason);
    pushText(node.incompleteReason);
    pushText(node.incomplete_details?.reason);
    pushText(node.detail);

    if (node.cause !== undefined) queue.push(node.cause);
    if (node.failure !== undefined) queue.push(node.failure);
  }

  for (const part of textParts) {
    if (NON_TRUNCATION_INCOMPLETE_RE.test(part)) return false;
    if (EXPLICIT_HTTP_4XX_RE.test(part)) return false;
  }

  if (hasMaxTokensCode) return true;
  if (hasIncompleteCode) {
    return textParts.some((part) => OUTPUT_TOKEN_TRUNCATION_TEXT_RE.test(part));
  }
  return false;
}

function minPositiveCap(...values) {
  let best = null;
  for (const value of values) {
    if (Number.isInteger(value) && value > 0) {
      best = best === null ? value : Math.min(best, value);
    }
  }
  return best;
}

const OUTPUT_TRUNCATION_FINISH_KINDS = new Set(['length', 'max-tokens', 'max_tokens', 'max_output_tokens']);

function resolveTargetCapacitySpec(capacity, target) {
  if (!capacity || !Array.isArray(capacity.targets) || !target) return null;
  const targetKey = JSON.stringify([target.provider, target.model]);
  return (
    capacity.targets.find((item) => item === target) ??
    capacity.targets.find(
      (item) => (item.key ?? JSON.stringify([item.provider, item.model])) === targetKey,
    ) ??
    null
  );
}

function selectBoundedEscalatedMaxTokens({
  desiredMaxTokens,
  baseMaxTokens,
  modelCap,
  capacity,
  target,
  input,
  requestOptions,
  attemptedInputTokens,
}) {
  const spec = resolveTargetCapacitySpec(capacity, target);
  const effectiveModelCap = minPositiveCap(modelCap, modelMaxOutputTokensOf(spec));
  let upper = effectiveModelCap !== null ? Math.min(desiredMaxTokens, effectiveModelCap) : desiredMaxTokens;
  if (spec && Number.isFinite(spec.window) && spec.window > 0) {
    const headroom = Number.isFinite(spec.margin) && spec.margin >= 0 ? spec.margin : 0;
    const usedInput = Number.isFinite(attemptedInputTokens) && attemptedInputTokens > 0 ? attemptedInputTokens : 0;
    const windowHeadroomCap = Math.max(baseMaxTokens, Math.floor(spec.window - usedInput - headroom));
    upper = Math.min(upper, windowHeadroomCap);
  }
  if (upper <= baseMaxTokens) return baseMaxTokens;
  if (!capacity || !target || !input) return upper;

  const fitsCap = (candidateCap) => {
    const derivedCap = deriveRequestCapacityForMaxTokens(capacity, target, candidateCap);
    const candidateRequest = buildFittedSummaryRequest(input, requestOptions, derivedCap, target);
    const inputTokens = Number.isFinite(candidateRequest.inputTokens) ? candidateRequest.inputTokens : 0;
    if (spec && Number.isFinite(spec.window) && spec.window > 0) {
      const headroom = Number.isFinite(spec.margin) && spec.margin >= 0 ? spec.margin : 0;
      if (candidateCap > Math.floor(spec.window - inputTokens - headroom)) return false;
    }
    try {
      assertSummaryCapacity(candidateRequest, derivedCap, target);
      return true;
    } catch (capErr) {
      if (capErr?.localCapacityRejection) return false;
      throw capErr;
    }
  };

  if (fitsCap(upper)) return upper;
  for (const milestone of [16384, 12288, 8192]) {
    if (milestone > baseMaxTokens && milestone < upper && fitsCap(milestone)) {
      return milestone;
    }
  }
  let lo = baseMaxTokens + 1;
  let hi = Math.min(8191, upper - 1);
  let best = baseMaxTokens;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fitsCap(mid)) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function computeTruncationRetryMutation(error, attemptState, fallbackMaxTokens, limitContext = null) {
  if (!isOutputTokenTruncationError(error) && error?.outputTokenTruncation !== true) return null;
  const prevEffortRaw =
    typeof error?.effectiveReasoningEffort === 'string' ? error.effectiveReasoningEffort.trim().toLowerCase() : '';
  const thinkingStarved = prevEffortRaw.length > 0 || error?.observedReasoning === true;
  const finishKind = typeof error?.truncationFinishKind === 'string' ? error.truncationFinishKind.trim().toLowerCase() : '';
  const hasPartialText = Number.isFinite(error?.textChars) && error.textChars > 0;
  const canEscalateNonThinking =
    finishKind === 'length' ||
    (OUTPUT_TRUNCATION_FINISH_KINDS.has(finishKind) && hasPartialText) ||
    error?.code === 'SUMMARY_STRUCTURE_INVALID';
  if (!thinkingStarved && !canEscalateNonThinking) return null;

  const baseMaxTokens =
    Number.isInteger(error?.attemptedMaxTokens) && error.attemptedMaxTokens > 0
      ? error.attemptedMaxTokens
      : Number.isInteger(attemptState?.maxTokensOverride) && attemptState.maxTokensOverride > 0
        ? attemptState.maxTokensOverride
        : Number.isInteger(fallbackMaxTokens) && fallbackMaxTokens > 0
          ? fallbackMaxTokens
          : 8192;

  const spec = resolveTargetCapacitySpec(limitContext?.capacity, limitContext?.target);
  const modelCap = minPositiveCap(
    error?.modelMaxOutputTokens,
    attemptState?.modelMaxOutputTokens,
    modelMaxOutputTokensOf(spec),
  );

  const supported = Array.isArray(error?.supportedEfforts)
    ? error.supportedEfforts
    : Array.isArray(attemptState?.supportedEfforts)
      ? attemptState.supportedEfforts
      : null;
  const defaultEffort = normalizeEffortKey(error?.defaultReasoningEffort ?? attemptState?.defaultReasoningEffort) || undefined;
  const rejectedEfforts = limitContext?.rejectedEfforts ?? null;

  const rawEscalated = Math.min(32768, Math.max(baseMaxTokens * 2, 16384));
  const nextMaxTokens = selectBoundedEscalatedMaxTokens({
    desiredMaxTokens: rawEscalated,
    baseMaxTokens,
    modelCap,
    capacity: limitContext?.capacity,
    target: limitContext?.target,
    input: limitContext?.input,
    requestOptions: limitContext?.requestOptions,
    attemptedInputTokens: error?.attemptedInputTokens,
  });

  let nextEffort = attemptState?.hasReasoningEffortOverride ? attemptState.reasoningEffortOverride : undefined;
  let nextTriedExplicitNone = attemptState?.triedExplicitNone === true;
  let nextEffortReason = attemptState?.effortReason;
  let effortChanged = false;
  if (thinkingStarved) {
    const alreadyTriedNone =
      attemptState?.triedExplicitNone === true || DISABLED_REASONING_EFFORT_SET.has(prevEffortRaw);
    const downgraded = resolveDowngradedReasoningEffort({
      currentEffort: prevEffortRaw || undefined,
      supportedEfforts: supported,
      rejectedEfforts,
      defaultEffort,
      triedDisabled: alreadyTriedNone,
      allowDefaultDisabledProbe: true,
      rescueReason: 'truncation-rescue',
    });
    nextEffort = downgraded.effort;
    nextEffortReason = downgraded.reason;
    effortChanged = downgraded.changed;
    nextTriedExplicitNone =
      alreadyTriedNone || DISABLED_REASONING_EFFORT_SET.has(normalizeEffortKey(nextEffort));
  }

  if (!effortChanged && nextMaxTokens <= baseMaxTokens) {
    return null;
  }

  return {
    nextEffort,
    nextMaxTokens,
    nextTriedExplicitNone,
    effortReason: nextEffortReason,
    defaultReasoningEffort: defaultEffort,
    hasReasoningEffortOverride: thinkingStarved || attemptState?.hasReasoningEffortOverride === true,
    modelMaxOutputTokens: modelCap,
    supportedEfforts: supported,
  };
}

const rejectedEffortByLlmWeak = new WeakMap();
const rejectedEffortByLlmMap = new Map();
const MAX_CACHED_EFFORT_ROUTES = 128;
const REASONING_RESCUE_CACHE_TTL_MS = 60 * 60 * 1000;
const TOOL_ISOLATION_CACHE_TTL_MS = 30 * 60 * 1000;
const reasoningRouteHintWeak = new WeakMap();
const reasoningRouteHintMap = new Map();
const toolIsolationRouteWeak = new WeakMap();
const toolIsolationRouteMap = new Map();

function boundedLlmRouteMap(weakStore, mapStore, llm) {
  const isObj = llm !== null && (typeof llm === 'object' || typeof llm === 'function');
  const store = isObj ? weakStore : mapStore;
  if (!isObj && !store.has(llm) && store.size >= MAX_CACHED_EFFORT_ROUTES) {
    store.delete(store.keys().next().value);
  }
  let routes = store.get(llm);
  if (!routes) {
    routes = new Map();
    store.set(llm, routes);
  }
  return routes;
}

function rejectedEffortRoutesFor(llm) {
  return boundedLlmRouteMap(rejectedEffortByLlmWeak, rejectedEffortByLlmMap, llm);
}

export function getReasoningRouteHint(llm, routeKey, now = Date.now()) {
  if (!llm || !routeKey) return null;
  const routes = boundedLlmRouteMap(reasoningRouteHintWeak, reasoningRouteHintMap, llm);
  const entry = routes.get(routeKey);
  if (!entry) return null;
  if (now - entry.updatedAt > REASONING_RESCUE_CACHE_TTL_MS) {
    routes.delete(routeKey);
    return null;
  }
  routes.delete(routeKey);
  routes.set(routeKey, entry);
  return entry;
}

export function rememberReasoningRouteHint(llm, routeKey, patch = {}, now = Date.now()) {
  if (!llm || !routeKey || !patch || typeof patch !== 'object') return;
  const routes = boundedLlmRouteMap(reasoningRouteHintWeak, reasoningRouteHintMap, llm);
  const prev = getReasoningRouteHint(llm, routeKey, now) ?? {};
  const next = {
    ...(prev.preferEffortNone || patch.preferEffortNone ? { preferEffortNone: true } : {}),
    ...(Number.isInteger(patch.minMaxTokens) && patch.minMaxTokens > 0
      ? { minMaxTokens: Math.max(prev.minMaxTokens ?? 0, patch.minMaxTokens) }
      : Number.isInteger(prev.minMaxTokens) && prev.minMaxTokens > 0
        ? { minMaxTokens: prev.minMaxTokens }
        : {}),
    updatedAt: now,
  };
  if (!next.preferEffortNone && !next.minMaxTokens) return;
  if (!routes.has(routeKey) && routes.size >= MAX_CACHED_EFFORT_ROUTES) {
    routes.delete(routes.keys().next().value);
  } else {
    routes.delete(routeKey);
  }
  routes.set(routeKey, next);
}

export function hasToolIsolationRoute(llm, routeKey, now = Date.now()) {
  if (!llm || !routeKey) return false;
  const routes = boundedLlmRouteMap(toolIsolationRouteWeak, toolIsolationRouteMap, llm);
  const entry = routes.get(routeKey);
  if (!entry) return false;
  if (now - entry.at > TOOL_ISOLATION_CACHE_TTL_MS) {
    routes.delete(routeKey);
    return false;
  }
  routes.delete(routeKey);
  routes.set(routeKey, entry);
  return true;
}

export function rememberToolIsolationRoute(llm, routeKey, now = Date.now()) {
  if (!llm || !routeKey) return;
  const routes = boundedLlmRouteMap(toolIsolationRouteWeak, toolIsolationRouteMap, llm);
  if (!routes.has(routeKey) && routes.size >= MAX_CACHED_EFFORT_ROUTES) {
    routes.delete(routes.keys().next().value);
  } else {
    routes.delete(routeKey);
  }
  routes.set(routeKey, { at: now });
}

export function isReasoningExhaustedError(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return false;
  if (isExplicitHttp4xxError(error)) return false;
  const seen = new Set();
  for (let node = error, depth = 0; node && depth <= 6 && !seen.has(node); node = node.cause, depth += 1) {
    if (typeof node !== 'object' && typeof node !== 'function') break;
    seen.add(node);
    const code = typeof node.code === 'string' ? node.code.trim().toUpperCase() : '';
    if (code === 'ABORTED' || code === 'CANCELLED' || code === 'SUMMARY_TOOL_CALL') return false;
    if (node.reasoningExhausted === true) return true;
    const textChars = Number.isFinite(node.textChars) ? node.textChars : null;
    const rChars = Number.isFinite(node.reasoningChars) ? node.reasoningChars : 0;
    const rTokens = Number.isFinite(node.reasoningTokens) ? node.reasoningTokens : 0;
    if (textChars === 0 && (rChars >= 4000 || rTokens >= 1024)) return true;
  }
  return false;
}

function getRejectedEfforts(llm, routeKey) {
  if (!llm || !routeKey) return null;
  return rejectedEffortRoutesFor(llm).get(routeKey) ?? null;
}

function rememberRejectedEffort(llm, routeKey, effort) {
  if (!llm || !routeKey || typeof effort !== 'string') return;
  const normalized = effort.trim().toLowerCase();
  if (!normalized) return;
  const routes = rejectedEffortRoutesFor(llm);
  let set = routes.get(routeKey);
  if (!set) {
    if (routes.size >= MAX_CACHED_EFFORT_ROUTES) {
      routes.delete(routes.keys().next().value);
    }
    set = new Set();
    routes.set(routeKey, set);
  } else {
    routes.delete(routeKey);
    routes.set(routeKey, set);
  }
  set.add(normalized);
}

/**
 * Detect whether an error (or anything in its `.cause` chain, depth <= 6)
 * signals that the provider/model rejected the requested `reasoningEffort`.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isUnsupportedReasoningEffortError(error) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; current && depth <= 6 && !seen.has(current); depth += 1) {
    if (typeof current === 'object' || typeof current === 'function') {
      seen.add(current);
      if (current.code === 'UNSUPPORTED_REASONING_EFFORT') return true;
      if (typeof current.message === 'string' && UNSUPPORTED_REASONING_EFFORT_RE.test(current.message)) {
        return true;
      }
      current = current.cause;
    } else if (typeof current === 'string') {
      return UNSUPPORTED_REASONING_EFFORT_RE.test(current);
    } else {
      break;
    }
  }
  return false;
}

/**
 * Build the strict downward `reasoningEffort` fallback sequence after `requestedEffort`.
 * Ends with `undefined` (omit the parameter) unless `supportedEfforts` and
 * `defaultEffort` indicate that omitting would escalate above the active/lowest tier.
 *
 * @param {unknown} requestedEffort
 * @param {{ supportedEfforts?: readonly unknown[], defaultEffort?: unknown }} [options]
 * @returns {(string|undefined)[]}
 */
export function buildReasoningEffortFallbackChain(requestedEffort, { supportedEfforts, defaultEffort } = {}) {
  const hasSupported = Array.isArray(supportedEfforts);
  const normalized = normalizeEffortKey(requestedEffort);
  const defNorm = normalizeEffortKey(defaultEffort);
  const omitEscalates = hasSupported && wouldOmitEscalateEffort(normalized || 'none', defNorm);

  let rawChain;
  if (normalized) {
    if (DISABLED_REASONING_EFFORT_SET.has(normalized)) {
      rawChain = hasSupported
        ? [...DISABLED_REASONING_EFFORTS.filter((d) => d !== normalized), undefined]
        : [undefined];
    } else {
      const idx = REASONING_EFFORT_LADDER.indexOf(normalized);
      const baseChain = idx >= 0 ? REASONING_EFFORT_LADDER.slice(idx + 1) : ['low', 'minimal', 'none'];
      rawChain = hasSupported
        ? [...baseChain, 'off', 'disabled', undefined]
        : [...baseChain, undefined];
    }
  } else {
    rawChain = [undefined];
  }

  if (hasSupported) {
    if (supportedEfforts.length === 0) return [undefined];
    const { supportedEfforts: normSupported, canonicalByLower } = buildSupportedEffortsIndex(supportedEfforts);
    const allowed = new Set(normSupported);
    if (allowed.size === 0) return [undefined];
    const filtered = [];
    const seen = new Set();
    for (const candidate of rawChain) {
      if (candidate === undefined) continue;
      if (allowed.has(candidate) && !seen.has(candidate)) {
        seen.add(candidate);
        filtered.push(canonicalizeEffort(candidate, canonicalByLower));
      }
    }
    if (DISABLED_REASONING_EFFORT_SET.has(normalized) && omitEscalates) {
      const lowest = pickLowestSupportedEffort({
        supportedEfforts: normSupported,
        canonicalByLower,
        strictlyLowerThanEffort: defNorm,
      });
      if (lowest !== undefined && !seen.has(normalizeEffortKey(lowest))) {
        filtered.push(lowest);
      }
    } else if (
      normalized &&
      !DISABLED_REASONING_EFFORT_SET.has(normalized) &&
      omitEscalates &&
      !filtered.some((e) => DISABLED_REASONING_EFFORT_SET.has(normalizeEffortKey(e)))
    ) {
      // Ensure non-disabled low fallback stops before escalating back to a higher default.
      if (filtered.length > 0) return filtered;
    }
    if (!omitEscalates) {
      filtered.push(undefined);
    }
    return filtered;
  }

  return rawChain;
}

/**
 * Compute the next lower `reasoningEffort` after `EMPTY_SUMMARY` exhaustion on thinking models.
 */
export function applyEmptySummaryEffortDowngrade(
  currentEffort,
  downgrades,
  { supportedEfforts, rejectedEfforts = null, canonicalByLower = null, defaultEffort } = {},
) {
  const count = Number.isInteger(downgrades) && downgrades > 0 ? downgrades : 0;
  if (count === 0) return currentEffort;

  const hasSupported = Array.isArray(supportedEfforts);
  const indexed = hasSupported ? buildSupportedEffortsIndex(supportedEfforts) : null;
  const allowed = indexed ? new Set(indexed.supportedEfforts) : null;
  const canonMap = canonicalByLower ?? indexed?.canonicalByLower ?? null;
  const defNorm = normalizeEffortKey(defaultEffort);

  if (typeof currentEffort !== 'string' || !currentEffort.trim()) {
    const resolved = resolveDisabledReasoningEffort({
      supportedEfforts: indexed?.supportedEfforts,
      rejectedEfforts,
      canonicalByLower: canonMap,
      defaultEffort: defNorm || undefined,
      allowDefaultDisabledProbe: false,
    });
    return resolved.effort;
  }

  const normalized = normalizeEffortKey(currentEffort);
  let steps;
  if (normalized === 'low') {
    steps = ['minimal', ...DISABLED_REASONING_EFFORTS];
  } else if (normalized === 'minimal') {
    steps = [...DISABLED_REASONING_EFFORTS];
  } else if (DISABLED_REASONING_EFFORT_SET.has(normalized)) {
    steps = [];
  } else {
    // High-tier efforts (max/xhigh/high/medium) jump straight to 'low' so one retry is not wasted mid-tier.
    steps = ['low', 'minimal', ...DISABLED_REASONING_EFFORTS];
  }

  if (allowed) {
    const filtered = steps
      .filter((step) => allowed.has(step) && !rejectedEfforts?.has(step))
      .map((step) => canonicalizeEffort(step, canonMap));
    const floor = filtered.length > 0 ? filtered[filtered.length - 1] : currentEffort;
    if (wouldOmitEscalateEffort(floor, defNorm)) {
      if (filtered.length === 0) {
        return allowed.has(normalized) && !rejectedEfforts?.has(normalized)
          ? canonicalizeEffort(normalized, canonMap)
          : currentEffort;
      }
      return filtered[Math.min(count - 1, filtered.length - 1)];
    }
    filtered.push(undefined);
    return filtered[Math.min(count - 1, filtered.length - 1)];
  }

  const legacySteps =
    normalized === 'low'
      ? ['minimal', 'none']
      : normalized === 'minimal'
        ? ['none']
        : DISABLED_REASONING_EFFORT_SET.has(normalized)
          ? []
          : ['low', 'minimal', 'none'];
  const filteredLegacy = legacySteps.filter((s) => !rejectedEfforts?.has(s));
  if (wouldOmitEscalateEffort(filteredLegacy[filteredLegacy.length - 1] ?? normalized, defNorm)) {
    return filteredLegacy.length > 0 ? filteredLegacy[Math.min(count - 1, filteredLegacy.length - 1)] : currentEffort;
  }
  filteredLegacy.push(undefined);
  return filteredLegacy[Math.min(count - 1, filteredLegacy.length - 1)];
}

/**
 * Return `true` when `target` routes to an Anthropic / Claude endpoint whose prompt
 * cache is keyed on `reasoningEffort` (so changing effort busts same-route cache).
 *
 * @param {unknown} target
 * @returns {boolean}
 */
export function isAnthropicReasoningRoute(target) {
  if (!target || typeof target !== 'object') return false;
  const provider = typeof target.provider === 'string' ? target.provider.trim().toLowerCase() : '';
  const model = typeof target.model === 'string' ? target.model.trim().toLowerCase() : '';
  return (
    /(?:^|[^a-z])anthropic(?:$|[^a-z])|claude/.test(provider) ||
    /(?:^|[^a-z])claude(?:$|[^a-z])|anthropic/.test(model)
  );
}

/**
 * Resolve the effective `reasoningEffort` for a same-route summary request.
 * Default `'auto'` inherits effort on same-route Anthropic/Claude routes (preserving
 * effort-keyed prompt caches), caps higher efforts to `'low'` on other routes, and
 * never turns reasoning ON when the main session has reasoning OFF (`undefined`/`null`).
 *
 * @param {unknown} effort
 * @param {'auto'|'low'|'none'|'inherit'|'minimal'|'medium'|'high'|'xhigh'|'max'} [policy='auto']
 * @param {{ provider?: string, model?: string }} [target]
 */
export function resolveReasoningEffort(effort, policy = 'auto', target = undefined) {
  if (policy === 'none') return undefined;
  if (policy === 'inherit') return effort === null ? undefined : effort;
  if (policy === 'auto') {
    if (effort === undefined || effort === null) return undefined;
    if (isAnthropicReasoningRoute(target)) return effort;
    if (typeof effort === 'string' && LOW_OR_LOWER_EFFORTS.has(effort.trim().toLowerCase())) {
      return effort;
    }
    return 'low';
  }
  if (policy === 'low') {
    if (typeof effort === 'string' && LOW_OR_LOWER_EFFORTS.has(effort.trim().toLowerCase())) {
      return effort;
    }
    return 'low';
  }
  if (DIRECT_REASONING_EFFORTS.has(policy)) return policy;
  if (effort === undefined || effort === null) return undefined;
  if (typeof effort === 'string' && LOW_OR_LOWER_EFFORTS.has(effort.trim().toLowerCase())) {
    return effort;
  }
  return 'low';
}

/**
 * 只在同一个 provider/model 上复用采样参数——跨路由复用会话 reasoningEffort 会把
 * 一个不支持的档位塞给另一个模型，直接 400；直接指定的档位（如 `'low'`/`'medium'`）
 * 或主会话启用思考时的 `'auto'`（收敛为 `'low'`）会跨路由下发，若目标模型不支持则由
 * `summarizeWithTarget` 自动降级并按路由缓存。
 */
function reusableControls(target, primary, reasoningEffortPolicy) {
  const sameRoute = Boolean(primary && target.provider === primary.provider && target.model === primary.model);
  if (!sameRoute) {
    const pEff = normalizeEffortKey(primary?.reasoningEffort);
    if (reasoningEffortPolicy === 'auto') {
      if (!pEff || DISABLED_REASONING_EFFORT_SET.has(pEff)) return {};
      return {
        reasoningEffort: LOW_OR_LOWER_EFFORTS.has(pEff) ? primary.reasoningEffort : 'low',
      };
    }
    if (reasoningEffortPolicy === 'low' && DISABLED_REASONING_EFFORT_SET.has(pEff)) {
      return {};
    }
    return DIRECT_REASONING_EFFORTS.has(reasoningEffortPolicy)
      ? { reasoningEffort: reasoningEffortPolicy }
      : {};
  }
  const out = {};
  if (reasoningEffortPolicy === undefined) {
    if (primary.reasoningEffort !== undefined) out.reasoningEffort = primary.reasoningEffort;
  } else {
    const effort = resolveReasoningEffort(primary.reasoningEffort, reasoningEffortPolicy, target);
    if (effort !== undefined) out.reasoningEffort = effort;
  }
  if (primary.temperature !== undefined) out.temperature = primary.temperature;
  if (primary.stop !== undefined) out.stop = primary.stop;
  return out;
}

/**
 * 调一次摘要。
 *
 * @param {object} args
 * @param {object} args.ctx
 * @param {object} args.agent
 * @param {{messages: readonly any[], tools?: readonly any[]}} args.input
 * @param {{provider:string, model:string}} args.target
 * @param {{maxTokens:number, timeoutMs:number, language:'auto'|'zh'|'en', previousSummary?:string|null, primary?:any}} args.options
 * @param {AbortSignal} args.signal
 * @returns {Promise<{summary: readonly any[], rawText: string, provider: string, model: string, maxTokens: number, language: 'zh'|'en', usage: any}>}
 */
export async function summarizeWithTarget(args) {
  const { ctx, agent, input, target, options, signal } = args;
  const routeKey = target?.provider && target?.model ? `${target.provider}/${target.model}` : null;
  const routeReasoningHint = getReasoningRouteHint(ctx?.llm, routeKey);

  let effectiveMaxTokens =
    Number.isInteger(options?.maxTokensOverride) && options.maxTokensOverride > 0
      ? options.maxTokensOverride
      : options.maxTokens;
  if (
    !Number.isInteger(options?.maxTokensOverride) &&
    Number.isInteger(routeReasoningHint?.minMaxTokens) &&
    routeReasoningHint.minMaxTokens > effectiveMaxTokens
  ) {
    const preCap =
      Number.isInteger(options?.modelMaxOutputTokens) && options.modelMaxOutputTokens > 0
        ? Math.min(32768, options.modelMaxOutputTokens)
        : 32768;
    effectiveMaxTokens = Math.max(effectiveMaxTokens, Math.min(preCap, routeReasoningHint.minMaxTokens));
  }

  let effectiveCapacity = deriveRequestCapacityForMaxTokens(options.capacity, target, effectiveMaxTokens);
  let request = buildFittedSummaryRequest(input, options, effectiveCapacity, target);
  if (
    !Number.isInteger(options?.maxTokensOverride) &&
    effectiveMaxTokens > options.maxTokens &&
    Number.isFinite(request.inputTokens) &&
    request.inputTokens > targetSummaryTokenLimit(effectiveCapacity, target)
  ) {
    effectiveMaxTokens = options.maxTokens;
    effectiveCapacity = options.capacity;
    request = buildFittedSummaryRequest(input, options, effectiveCapacity, target);
  }
  assertSummaryCapacity(request, effectiveCapacity, target);
  let cachedModelInfo;
  let hasCachedModelInfo = false;
  if (
    request.imageCount > 0 &&
    !request.imagesStripped &&
    targetSupportsImageInput(effectiveCapacity, target) === null &&
    typeof ctx?.llm?.resolveModelInfo === 'function'
  ) {
    try {
      const infoTimeoutMs = Math.min(Math.max(5000, options.timeoutMs ?? 10000), 10000);
      cachedModelInfo = await resolveSummaryModelInfo(ctx, target, signal, infoTimeoutMs);
      hasCachedModelInfo = true;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    const supportsImage = Array.isArray(cachedModelInfo?.inputModalities)
      ? cachedModelInfo.inputModalities.includes('image')
      : Array.isArray(cachedModelInfo?.input)
        ? cachedModelInfo.input.includes('image')
        : null;
    if (supportsImage === false) {
      request = buildFittedSummaryRequest(
        input,
        { ...options, stripImagesForSummary: true },
        effectiveCapacity,
        target,
      );
      assertSummaryCapacity(request, effectiveCapacity, target);
    }
  }
  options?.onRequestBuilt?.({
    imageCount: request.imageCount,
    imagesStripped: request.imagesStripped,
  });
  const { messages, language } = request;

  const hasReasoningEffortOverride = options?.hasReasoningEffortOverride === true;
  const reasoningEffortPolicy = options?.reasoningEffortPolicy ?? options?.summaryReasoningEffort;
  const rawToolHistory = !options.isolatedTranscript ? safeSessionToolHistory(agent?.session) : undefined;
  const toolHistory = rawToolHistory !== undefined ? sanitizeJsonValueForWire(rawToolHistory) : undefined;
  const sanitizedTools = !options.isolatedTranscript && Array.isArray(request.tools) && request.tools.length > 0
    ? request.tools
    : undefined;
  const llmOptions = {
    provider: target.provider,
    model: target.model,
    messages,
    maxTokens: effectiveMaxTokens,
    purpose: COMPACTION_PURPOSE,
    ...(typeof agent?.session?.id === 'string' ? { sessionId: agent.session.id } : {}),
    ...reusableControls(target, options.primary, reasoningEffortPolicy),
    ...(toolHistory !== undefined ? { toolHistory } : {}),
    ...(sanitizedTools !== undefined ? { tools: [...sanitizedTools] } : {}),
  };
  if (hasReasoningEffortOverride) {
    if (options.reasoningEffortOverride === undefined) delete llmOptions.reasoningEffort;
    else llmOptions.reasoningEffort = options.reasoningEffortOverride;
  }

  const emptySummaryDowngrades =
    Number.isInteger(options?.emptySummaryDowngrades) && options.emptySummaryDowngrades > 0
      ? options.emptySummaryDowngrades
      : 0;
  const emptySummaryLastEffort =
    typeof options?.emptySummaryLastEffort === 'string' && options.emptySummaryLastEffort.trim()
      ? options.emptySummaryLastEffort.trim()
      : undefined;

  let resolvedModelMaxOutputTokens =
    minPositiveCap(
      options?.modelMaxOutputTokens,
      modelMaxOutputTokensOf(resolveTargetCapacitySpec(options?.capacity, target)),
      modelMaxOutputTokensOf(cachedModelInfo),
    ) ?? undefined;
  const cachedCap = hasCachedModelInfo ? parseModelReasoningCapability(cachedModelInfo) : null;
  const initialSupported = Array.isArray(options?.supportedEfforts)
    ? buildSupportedEffortsIndex(options.supportedEfforts)
    : null;
  let resolvedSupportedEfforts = initialSupported?.supportedEfforts ?? cachedCap?.supportedEfforts;
  let resolvedCanonicalByLower = initialSupported?.canonicalByLower ?? cachedCap?.canonicalByLower ?? null;
  let resolvedDefaultEffort =
    normalizeEffortKey(options?.defaultReasoningEffort ?? options?.defaultEffort) ||
    cachedCap?.defaultEffort ||
    undefined;
  let resolvedEffortReason =
    typeof options?.effortReason === 'string' && options.effortReason.trim()
      ? options.effortReason.trim()
      : 'policy';
  const primaryEffortLower = normalizeEffortKey(options?.primary?.reasoningEffort);
  const wantsExplicitDisable =
    !hasReasoningEffortOverride &&
    (reasoningEffortPolicy === 'none' ||
      ((reasoningEffortPolicy === 'auto' || reasoningEffortPolicy === 'low') &&
        DISABLED_REASONING_EFFORT_SET.has(primaryEffortLower)));

  const resolveCandidateEfforts = async (abortSignal, racePromise) => {
    let supportedEfforts = resolvedSupportedEfforts;
    let canonicalByLower = resolvedCanonicalByLower;
    let defaultEffort = resolvedDefaultEffort;
    let explicitlyLacksReasoning = cachedCap?.explicitlyLacksReasoning === true;
    if (
      (llmOptions.reasoningEffort !== undefined ||
        wantsExplicitDisable ||
        emptySummaryDowngrades > 0 ||
        routeReasoningHint?.preferEffortNone ||
        (resolvedModelMaxOutputTokens === undefined && Number.isInteger(options?.maxTokensOverride))) &&
      (hasCachedModelInfo || typeof ctx?.llm?.resolveModelInfo === 'function')
    ) {
      abortSignal?.throwIfAborted?.();
      let info = hasCachedModelInfo ? cachedModelInfo : undefined;
      if (!hasCachedModelInfo) {
        try {
          info = await Promise.race([
            Promise.resolve(ctx.llm.resolveModelInfo(target.provider, target.model, abortSignal)),
            racePromise,
          ]);
        } catch (error) {
          if (error?.code === 'SUMMARY_TIMEOUT' || abortSignal?.aborted || signal?.aborted) {
            throw error;
          }
        }
      }
      abortSignal?.throwIfAborted?.();
      if (info && typeof info === 'object') {
        resolvedModelMaxOutputTokens = modelMaxOutputTokensOf(info) ?? resolvedModelMaxOutputTokens;
        if (
          resolvedModelMaxOutputTokens &&
          effectiveMaxTokens > resolvedModelMaxOutputTokens &&
          (Number.isInteger(options?.maxTokensOverride) || routeReasoningHint?.minMaxTokens)
        ) {
          effectiveMaxTokens = Math.max(options.maxTokens ?? 0, Math.min(effectiveMaxTokens, resolvedModelMaxOutputTokens));
          llmOptions.maxTokens = effectiveMaxTokens;
        }
        const cap = parseModelReasoningCapability(info);
        explicitlyLacksReasoning = cap.explicitlyLacksReasoning;
        if (cap.defaultEffort !== undefined) {
          defaultEffort = cap.defaultEffort;
          resolvedDefaultEffort = cap.defaultEffort;
        }
        if (explicitlyLacksReasoning) {
          delete llmOptions.reasoningEffort;
          resolvedEffortReason = 'no-reasoning-capability';
        } else if (Array.isArray(cap.supportedEfforts)) {
          supportedEfforts = cap.supportedEfforts;
          canonicalByLower = cap.canonicalByLower;
          resolvedSupportedEfforts = supportedEfforts;
          resolvedCanonicalByLower = canonicalByLower;
        }
      }
    }

    // Phase 1: deterministically pick target effort & chain purely from model capability (ignoring rejectedEfforts).
    if (
      !explicitlyLacksReasoning &&
      wantsExplicitDisable &&
      (Array.isArray(supportedEfforts) || defaultEffort !== undefined || llmOptions.reasoningEffort === undefined)
    ) {
      const disabledRes = resolveDisabledReasoningEffort({
        supportedEfforts,
        rejectedEfforts: null,
        canonicalByLower,
        defaultEffort,
        explicitlyLacksReasoning,
        allowDefaultDisabledProbe: false,
      });
      if (disabledRes.effort !== undefined) {
        llmOptions.reasoningEffort = disabledRes.effort;
        resolvedEffortReason = disabledRes.reason;
      } else {
        delete llmOptions.reasoningEffort;
        if (disabledRes.reason) resolvedEffortReason = disabledRes.reason;
      }
    } else if (!explicitlyLacksReasoning && llmOptions.reasoningEffort !== undefined && Array.isArray(supportedEfforts)) {
      const normalizedCurrent = normalizeEffortKey(llmOptions.reasoningEffort);
      if (normalizedCurrent && supportedEfforts.includes(normalizedCurrent)) {
        llmOptions.reasoningEffort = canonicalizeEffort(normalizedCurrent, canonicalByLower);
      } else if (DISABLED_REASONING_EFFORT_SET.has(normalizedCurrent)) {
        const disabledRes = resolveDisabledReasoningEffort({
          supportedEfforts,
          rejectedEfforts: null,
          canonicalByLower,
          defaultEffort,
          explicitlyLacksReasoning,
          allowDefaultDisabledProbe: false,
        });
        if (disabledRes.effort !== undefined) {
          llmOptions.reasoningEffort = disabledRes.effort;
          resolvedEffortReason = disabledRes.reason;
        } else {
          delete llmOptions.reasoningEffort;
        }
      } else {
        let next = buildReasoningEffortFallbackChain(llmOptions.reasoningEffort, {
          supportedEfforts,
          defaultEffort,
        })[0];
        if (next === undefined && wouldOmitEscalateEffort(llmOptions.reasoningEffort, defaultEffort)) {
          next =
            pickLowestSupportedEffort({
              supportedEfforts,
              rejectedEfforts: null,
              canonicalByLower,
              strictlyLowerThanEffort: defaultEffort,
            }) ??
            pickLowestSupportedEffort({
              supportedEfforts,
              rejectedEfforts: null,
              canonicalByLower,
              atOrLowerThanEffort: defaultEffort,
            });
        }
        if (next === undefined) {
          delete llmOptions.reasoningEffort;
        } else {
          llmOptions.reasoningEffort = canonicalizeEffort(normalizeEffortKey(next), canonicalByLower);
          resolvedEffortReason = 'unsupported-fallback';
        }
      }
    }

    if (!hasReasoningEffortOverride && routeReasoningHint?.preferEffortNone && emptySummaryDowngrades === 0 && !explicitlyLacksReasoning) {
      const hintRes = resolveDisabledReasoningEffort({
        supportedEfforts,
        rejectedEfforts: null,
        canonicalByLower,
        defaultEffort,
        explicitlyLacksReasoning,
        allowDefaultDisabledProbe: true,
      });
      if (hintRes.effort !== undefined) llmOptions.reasoningEffort = hintRes.effort;
      else delete llmOptions.reasoningEffort;
      resolvedEffortReason = 'route-hint';
    }

    if (!hasReasoningEffortOverride && emptySummaryDowngrades > 0 && !explicitlyLacksReasoning) {
      const emptyRejected = getRejectedEfforts(ctx?.llm, routeKey);
      const baseEffort = emptySummaryLastEffort ?? llmOptions.reasoningEffort;
      const stepCount = emptySummaryLastEffort !== undefined ? 1 : emptySummaryDowngrades;
      const downgraded = applyEmptySummaryEffortDowngrade(baseEffort, stepCount, {
        ...(supportedEfforts ? { supportedEfforts } : {}),
        rejectedEfforts: emptyRejected,
        canonicalByLower,
        defaultEffort,
      });
      if (downgraded === undefined) delete llmOptions.reasoningEffort;
      else {
        llmOptions.reasoningEffort = downgraded;
        resolvedEffortReason = 'downgraded';
      }
    }

    if (llmOptions.reasoningEffort === undefined) {
      return [undefined];
    }
    // Phase 2: filter declared candidates against rejectedEfforts and enforce anti-escalation guard.
    const rejectedEfforts = getRejectedEfforts(ctx?.llm, routeKey);
    const initial = llmOptions.reasoningEffort;
    const rawCandidates = [
      initial,
      ...buildReasoningEffortFallbackChain(
        initial,
        supportedEfforts ? { supportedEfforts, defaultEffort } : undefined,
      ),
    ];
    const deduped = [];
    const seen = new Set();
    for (const candidate of rawCandidates) {
      if (candidate === undefined) continue;
      const normalized = normalizeEffortKey(candidate);
      if (rejectedEfforts && rejectedEfforts.has(normalized)) continue;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        deduped.push(canonicalizeEffort(normalized, canonicalByLower));
      }
    }
    const allowOmitFallback = !wouldOmitEscalateEffort(initial, defaultEffort);
    if (deduped.length === 0 && !allowOmitFallback) {
      throw Object.assign(
        new Error(`All non-escalating reasoningEffort candidates rejected for ${target.provider}/${target.model}`),
        { code: 'UNSUPPORTED_REASONING_EFFORT' },
      );
    }
    if (deduped.length === 0 || normalizeEffortKey(deduped[0]) !== normalizeEffortKey(initial)) {
      resolvedEffortReason = 'unsupported-fallback';
    }
    if (allowOmitFallback) {
      deduped.push(undefined);
    }
    return deduped;
  };

  const timeoutMs = Math.max(5000, options.timeoutMs);
  const stallTimeoutMs =
    Number.isFinite(options?.stallTimeoutMs) && options.stallTimeoutMs > 0
      ? Math.max(100, Math.floor(options.stallTimeoutMs))
      : null;
  let assembler = new SummaryAssembler();
  let progress = new SummaryProgress();
  let currentStepEffort = llmOptions.reasoningEffort;
  const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null;
  const progressThrottleMs =
    Number.isFinite(options?.progressThrottleMs) && options.progressThrottleMs >= 0
      ? Math.min(options.progressThrottleMs, DEFAULT_PROGRESS_THROTTLE_MS)
      : DEFAULT_PROGRESS_THROTTLE_MS;
  const modelLabel = target?.provider && target?.model ? `${target.provider}/${target.model}` : String(target?.model ?? '');
  const attemptNumber = Number.isSafeInteger(options?.attempt) && options.attempt > 0 ? options.attempt : 1;
  const maxAttemptsNumber =
    Number.isSafeInteger(options?.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : attemptNumber;
  let lastProgressEmitMs = -Infinity;
  let emittedFirstChunk = false;
  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const snap = progress.snapshot();
    const isFirstChunk = !emittedFirstChunk && snap.firstChunkMs !== null;
    if (!force && !isFirstChunk && snap.elapsedMs - lastProgressEmitMs < progressThrottleMs) return;
    if (snap.firstChunkMs !== null) emittedFirstChunk = true;
    lastProgressEmitMs = snap.elapsedMs;
    try {
      // Strictly metadata only — never expose draft/reasoning/prompt text.
      onProgress({
        chunks: assembler.chunkCount,
        textChars: assembler.text.length,
        reasoningChars: assembler.reasoningChars,
        firstChunkMs: snap.firstChunkMs,
        idleMs: snap.idleMs,
        model: modelLabel,
        attempt: attemptNumber,
        maxAttempts: maxAttemptsNumber,
      });
    } catch {
      /* best-effort telemetry must never interrupt summarization */
    }
  };
  const streamDiagnostics = () => ({
    ...progress.snapshot(),
    chunks: assembler.chunkCount,
    textChars: assembler.text.trim().length === 0 ? 0 : assembler.text.length,
    reasoningChars: assembler.reasoningChars,
    ...(typeof assembler.usage?.reasoningTokens === 'number' ? { reasoningTokens: assembler.usage.reasoningTokens } : {}),
    ...(Number.isInteger(effectiveMaxTokens) ? { attemptedMaxTokens: effectiveMaxTokens } : {}),
  });
  const attachStreamTelemetry = (error, effortUsed = currentStepEffort) => {
    if (signal?.aborted || error?.code === 'ABORTED' || error?.code === 'cancelled' || isExplicitHttp4xxError(error)) {
      return error;
    }
    let targetErr = error;
    if (!targetErr || typeof targetErr !== 'object' || !Object.isExtensible(targetErr)) {
      const clone = new Error(typeof error?.message === 'string' ? error.message : String(error ?? 'summarization error'));
      if (error && typeof error === 'object') {
        if (error.code !== undefined) clone.code = error.code;
        if (error.failure !== undefined) clone.failure = error.failure;
        clone.cause = error.cause ?? error;
      } else {
        clone.code = 'ERROR';
      }
      targetErr = clone;
    }
    const textLen = assembler.text.trim().length === 0 ? 0 : assembler.text.length;
    const rChars = assembler.reasoningChars;
    const rTokens =
      typeof assembler.usage?.reasoningTokens === 'number' && Number.isFinite(assembler.usage.reasoningTokens)
        ? assembler.usage.reasoningTokens
        : 0;
    const zeroTextReasoning = textLen === 0 && (rChars > 0 || rTokens > 0);
    const observedReasoning = rChars > 0 || rTokens > 0;
    const reasoningExhausted =
      targetErr.code !== 'SUMMARY_TOOL_CALL' && textLen === 0 && (rChars >= 4000 || rTokens >= 1024);
    if (targetErr.textChars === undefined) targetErr.textChars = textLen;
    if (targetErr.reasoningChars === undefined) targetErr.reasoningChars = rChars;
    if (targetErr.reasoningTokens === undefined) targetErr.reasoningTokens = rTokens;
    if (targetErr.attemptedMaxTokens === undefined && Number.isInteger(effectiveMaxTokens)) {
      targetErr.attemptedMaxTokens = effectiveMaxTokens;
    }
    if (targetErr.attemptedInputTokens === undefined && Number.isFinite(request.inputTokens)) {
      targetErr.attemptedInputTokens = request.inputTokens;
    }
    if (!('effectiveReasoningEffort' in targetErr)) {
      targetErr.effectiveReasoningEffort = effortUsed ?? null;
    }
    if (targetErr.zeroTextReasoning === undefined) targetErr.zeroTextReasoning = zeroTextReasoning;
    if (targetErr.observedReasoning === undefined) targetErr.observedReasoning = observedReasoning;
    if (targetErr.reasoningExhausted === undefined) targetErr.reasoningExhausted = reasoningExhausted;
    if (resolvedModelMaxOutputTokens !== undefined && targetErr.modelMaxOutputTokens === undefined) {
      targetErr.modelMaxOutputTokens = resolvedModelMaxOutputTokens;
    }
    if (resolvedSupportedEfforts !== undefined && targetErr.supportedEfforts === undefined) {
      targetErr.supportedEfforts = resolvedSupportedEfforts.map((e) => canonicalizeEffort(e, resolvedCanonicalByLower));
    }
    if (resolvedDefaultEffort !== undefined && targetErr.defaultReasoningEffort === undefined) {
      targetErr.defaultReasoningEffort = resolvedDefaultEffort;
    }
    return targetErr;
  };
  const timeoutError = (cause, reasonKind = 'deadline') => {
    const diagnostics = streamDiagnostics();
    const fields = Object.entries(diagnostics).map(([key,value])=>`${key}=${value === null ? 'none' : value}`).join(', ');
    const prefix = reasonKind === 'stall'
      ? `summarization stalled with no progress for ${stallTimeoutMs}ms`
      : `summarization timed out after ${timeoutMs}ms`;
    const err = Object.assign(new Error(
      `${prefix} (${fields})`,
      cause === undefined ? undefined : {cause},
    ), {code:'SUMMARY_TIMEOUT',timeoutMs,target:`${target.provider}/${target.model}`,diagnostics});
    return attachStreamTelemetry(err);
  };
  // One deadline owns both the plugin's rejection and adapter cancellation.
  // Two independent timers can otherwise reject before the stream signal aborts.
  const deadlineStartMs = performance.now();
  const timeoutController = new AbortController();
  const timeoutSignal = timeoutController.signal;
  const combinedSignals = combineSignals([signal, timeoutSignal]);
  const combined = combinedSignals.signal;
  llmOptions.signal = combined;
  const checkDeadline = () => {
    // Synchronous persistence/adapter work and hot microtasks can defer the
    // timer. Check the same monotonic deadline before dispatch or another read,
    // not only after a response arrives. Caller cancellation keeps its reason.
    if (performance.now() - deadlineStartMs >= timeoutMs && !signal?.aborted && !timeoutSignal.aborted) {
      timeoutController.abort(timeoutError());
    }
    combined?.throwIfAborted?.();
  };

  // ⚠️ 传 `signal` 只是**请求**适配器自己停下来，不是保证。
  // 适配器完全可以忽略这个字段、照旧把流吐完（第三方/自建后端都可能），
  // 于是 `for await` 会在超时之后继续等，最终拿到一个迟到几秒的结果并当成成功。
  // 这里必须自己在插件层建硬截止：
  //
  // - `abortPromise` 在超时/调用方取消时立刻 reject，把 await 抢回来；
  // - 流结束后再确认一次"这还算不算数"，迟到的结果一律拒收；
  // - 抢回来之后把迭代器 `return()` 掉，别把底层请求留在后台。
  let timer;
  let onAbort;
  const abortPromise = new Promise((_, reject) => {
    const fire = (reason) => reject(reason);
    timer = setTimeout(() => {
      timeoutController.abort(timeoutError());
    }, timeoutMs);
    // ⚠️ 这个 promise 的拒绝必须**从创建那一刻起就有人接住**。
    // 它只在 `Promise.race` 里被 await；如果初始化阶段就抛错（`ctx.llm.stream`
    // 同步 throw、或者 `[Symbol.asyncIterator]()` 抛），race 根本没跑起来，
    // 计时器到点后这个拒绝就成了 unhandledRejection —— 一次已经被 catch 住的
    // 摘要失败，仍会在几秒后把进程带走。挂一个空的 catch 只是"标记已处理"，
    // 真正的判定仍由上面的 race 负责。
    // ⚠️ 不要 `unref()`。这是个**必须按时触发**的截止计时器：unref 之后
    // 事件循环里没有别的活儿时 Node 会直接退出，留下的表现是
    // "unsettled top-level await" —— 超时根本没发生，硬截止就成了摆设。
    if (combined?.aborted) {
      fire(combined.reason ?? Object.assign(new Error('summarization aborted'), { code: 'ABORTED' }));
    } else if (typeof combined?.addEventListener === 'function') {
      onAbort = () => fire(combined.reason ?? Object.assign(new Error('summarization aborted'), { code: 'ABORTED' }));
      combined.addEventListener('abort', onAbort, { once: true });
    }
  });

  // ⚠️ 上面刚建的 abortPromise 在这里立刻标记为"已处理"。
  // 它在 `Promise.race` 里被 await 时自然有人接；但下面流初始化可能同步抛错，
  // 一旦抛出，race 就没有机会消费这个拒绝，计时器到点后它变成 unhandledRejection。
  // 这条 `catch` 只是把 promise 标记为已处理 —— 判定结果仍然由 race 决定。
  abortPromise.catch(() => {});

  // ⚠️ 流与迭代器的初始化必须放进 try 里。宿主 `llm.stream` 走 waterfall，
  // 中间的监听器允许同步 throw；`[Symbol.asyncIterator]()` 也可能抛。
  // 放在 try 外面时，这两处一抛就直接跳过下面的 finally，计时器与 abort 监听器
  // 都不会被清理，几秒后那次超时以未处理拒绝的形式炸出来。
  let completed = false;
  let streamDispatches = 0;
  let anyAfterRequestCalled = false;
  let outerError = null;
  let stallTimer = null;
  const clearStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  const armStallTimer = () => {
    if (stallTimeoutMs === null || timeoutSignal.aborted || signal?.aborted) return;
    clearStallTimer();
    stallTimer = setTimeout(() => {
      if (!timeoutSignal.aborted && !signal?.aborted) {
        timeoutController.abort(timeoutError(undefined, 'stall'));
      }
    }, stallTimeoutMs);
  };
  try {
    const candidateEfforts = await resolveCandidateEfforts(combined, abortPromise);
    for (let stepIdx = 0; stepIdx < candidateEfforts.length; stepIdx += 1) {
      const effort = candidateEfforts[stepIdx];
      currentStepEffort = effort;
      const stepOptions = { ...llmOptions };
      if (effort === undefined) delete stepOptions.reasoningEffort;
      else stepOptions.reasoningEffort = effort;

      assembler = new SummaryAssembler();
      progress = new SummaryProgress();
      lastProgressEmitMs = -Infinity;
      emittedFirstChunk = false;
      completed = false;

      let stepRequestStarted = false;
      let stepStreamFailure = undefined;
      let downgradeContinue = false;
      let iterator;
      let streamDone = false;
      try {
        traceStagePoint('beforeRequest', {
          bytes: request.inputUnits,
          attempt: options.attempt ?? 1,
          step: stepIdx + 1,
          ...(Number.isInteger(effectiveMaxTokens) ? { limit: effectiveMaxTokens } : {}),
        });
        if (typeof options.beforeRequest === 'function') {
          checkDeadline();
          const beforeRequestPromise = Promise.resolve().then(() =>
            options.beforeRequest({
              target,
              maxTokens: effectiveMaxTokens,
              requestBytes: request.inputUnits,
              effort,
              streamStep: stepIdx + 1,
            }),
          );
          beforeRequestPromise.catch(() => {});
          await Promise.race([beforeRequestPromise, abortPromise]);
        }
        emitProgress(true);
        checkDeadline();
        // Invocation can dispatch immediately or throw after dispatch. From this
        // point on, missing usage is unknown, never proof that nothing was sent.
        stepRequestStarted = true;
        streamDispatches += 1;
        armStallTimer();
        iterator = ctx.llm.stream(stepOptions)[Symbol.asyncIterator]();
        for (;;) {
          checkDeadline();
          const step = await Promise.race([iterator.next(), abortPromise]);
          checkDeadline();
          if (step.done) {
            streamDone = true;
            break;
          }
          const change = assembler.push(step.value);
          progress.observe(change);
          if (change?.textChanged || change?.reasoningChanged) {
            armStallTimer();
          }
          emitProgress(false);
        }
        clearStallTimer();
        // 迟到结果拒收：走到这里说明流跑完了，但可能是在超时之后才跑完的。
        if (timeoutSignal.aborted && !signal?.aborted) {
          throw timeoutError();
        }
        if (signal?.aborted) {
          throw Object.assign(new Error('summarization was cancelled'), { code: 'ABORTED', cause: signal.reason });
        }
        assembler.throwIfFailed();
        completed = true;
        emitProgress(true);
      } catch (error) {
        clearStallTimer();
        stepStreamFailure = error;
        if (!streamDone && iterator && typeof iterator.return === 'function') {
          // 抢回控制权之后主动收尾：不 await（底层可能永远不结束），只求把
          // 取消信号传下去，别让请求挂在后台继续烧额度。
          try {
            Promise.resolve(iterator.return()).catch(() => {});
          } catch {
            /* 迭代器已经死了 */
          }
        }
        const unsupportedEffortHit =
          isUnsupportedReasoningEffortError(error) &&
          effort !== undefined &&
          !signal?.aborted &&
          !timeoutSignal.aborted;
        if (unsupportedEffortHit) {
          rememberRejectedEffort(ctx?.llm, routeKey, effort);
        }
        if (unsupportedEffortHit && stepIdx + 1 < candidateEfforts.length) {
          downgradeContinue = true;
        } else {
          stepStreamFailure = attachStreamTelemetry(stepStreamFailure, effort);
          if (
            isOutputTokenTruncationError(stepStreamFailure) &&
            !signal?.aborted &&
            !timeoutSignal.aborted
          ) {
            stepStreamFailure.outputTokenTruncation = true;
            stepStreamFailure.emptyOutputTruncation = assembler.text.trim().length === 0;
            stepStreamFailure.truncationFinishKind ??= assembler.finish?.kind ?? null;
          }
        }
      } finally {
        clearStallTimer();
        const failedFinish = ['error', 'aborted', 'incomplete'].includes(assembler.finish?.kind);
        // Adapters can synthesize zero usage for a terminal service error. That
        // cannot establish zero spend after dispatch; preserve positive reported
        // usage, but account an all-zero failed attempt as unknown.
        const unknownFailureUsage =
          (stepStreamFailure || failedFinish) &&
          assembler.usage &&
          Object.values(assembler.usage).every((value) => value === 0);
        anyAfterRequestCalled = true;
        const stepTextLen = assembler.text.trim().length === 0 ? 0 : assembler.text.length;
        const stepZeroTextReasoning =
          stepTextLen === 0 && (assembler.reasoningChars > 0 || (assembler.usage?.reasoningTokens ?? 0) > 0);
        const stepEffortReason = stepIdx > 0 ? 'unsupported-fallback' : resolvedEffortReason;
        await options.afterRequest?.({
          target,
          usage: unknownFailureUsage ? null : (assembler.usage ?? null),
          inputTokens: request.inputTokens,
          completed,
          requestStarted: stepRequestStarted,
          effort,
          effortPolicy: reasoningEffortPolicy,
          appliedEffort: effort === undefined ? 'omitted' : effort,
          effortReason: stepEffortReason,
          zeroTextReasoning: stepZeroTextReasoning,
          streamStep: stepIdx + 1,
          diagnostics: streamDiagnostics(),
          errorCode: timeoutSignal.aborted
            ? 'SUMMARY_TIMEOUT'
            : (stepStreamFailure?.code ??
              assembler.finish?.failure?.code ??
              (stepStreamFailure || failedFinish ? 'ERROR' : null)),
        });
      }
      if (downgradeContinue) continue;
      if (stepStreamFailure !== undefined) throw stepStreamFailure;
      break;
    }
  } catch (error) {
    outerError = error;
    if (error?.code === 'SUMMARY_TIMEOUT' || (timeoutSignal.aborted && !signal?.aborted)) {
      throw error?.code === 'SUMMARY_TIMEOUT' ? attachStreamTelemetry(error) : timeoutError(error);
    }
    throw error;
  } finally {
    clearStallTimer();
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) combined?.removeEventListener?.('abort', onAbort);
    combinedSignals.dispose();
    if (!anyAfterRequestCalled) {
      await options.afterRequest?.({
        target,
        usage: null,
        completed: false,
        requestStarted: false,
        diagnostics: streamDiagnostics(),
        errorCode: timeoutSignal.aborted
          ? 'SUMMARY_TIMEOUT'
          : (outerError?.code ?? (outerError ? 'ERROR' : null)),
      });
    }
  }

  const isContinuationFormat =
    options?.outputFormat === 'continuation' ||
    (options?.outputFormat !== 'v2' && typeof options?.instruction === 'string');
  const unwrappedText = unwrapJsonSectionMap(assembler.text, {
    language,
    format: isContinuationFormat ? 'continuation' : 'auto',
  });
  const rawText = isContinuationFormat
    ? unwrappedText
    : compileCheckpointSlots(unwrappedText, { language });
  let summary;
  try {
    summary = rawText !== assembler.text ? [{ type: 'text', text: rawText }] : summaryText(assembler.blocks());
  } catch (error) {
    const withTelemetry = attachStreamTelemetry(error);
    if (withTelemetry?.code === 'EMPTY_SUMMARY' && withTelemetry && typeof withTelemetry === 'object') {
      withTelemetry.outputTokens = assembler.usage?.outputTokens ?? 0;
    }
    throw withTelemetry;
  }
  return {
    summary,
    rawText,
    provider: target.provider,
    model: target.model,
    maxTokens: effectiveMaxTokens,
    finishKind: assembler?.finish?.kind ?? null,
    // 把实际选中的语言带出去：调用方要按同一套小节标题做提交前校验，
    // 自己再猜一遍（或按配置里的 `auto` 猜）会校验错模板。
    language,
    inputTokens: request.inputTokens,
    ...(resolvedModelMaxOutputTokens !== undefined ? { modelMaxOutputTokens: resolvedModelMaxOutputTokens } : {}),
    usage: assembler.usage,
    sawToolCall: assembler.sawToolCall === true,
    streamDispatches,
    diagnostics: streamDiagnostics(),
  };
}

/** One cumulative snapshot per attempt. Only actual dispatches after transport
 * failures count as retries. Validation and its thrown error describe one
 * rejection, even if several local drafts were checked along the way. */
function createRetryDiagnostics() {
  const counts = { localReconstructions: 0, modelDispatches: 0, transportRetries: 0, repeatedErrorCodes: 0 };
  const codes = new Set();
  let row;
  let transportPending = false;
  let rejected = false;
  let hadFailure = false;
  const snapshot = () => ({ ...counts, recovered: false });
  function observeRejection(code) {
    hadFailure = true;
    rejected = true;
    if (!code) return;
    if (codes.has(code)) counts.repeatedErrorCodes++;
    codes.add(code);
  }
  return {
    snapshot,
    observeRejection,
    beginAttempt(record) {
      row = record;
      rejected = false;
    },
    observeDispatch() {
      counts.modelDispatches++;
      if (transportPending) counts.transportRetries++;
      transportPending = false;
    },
    observeReconstruction() {
      counts.localReconstructions++;
    },
    observeFailure(error) {
      if (!rejected) observeRejection(error?.code);
      transportPending = !CONTENT_RETRY_CODES.has(error?.code) && retryableSummaryError(error);
      if (row) row.retryDiagnostics = snapshot();
    },
    accept() {
      const retryDiagnostics = { ...counts, recovered: hadFailure };
      if (row) row.retryDiagnostics = retryDiagnostics;
      return { retryDiagnostics, streamDispatches: counts.modelDispatches };
    },
  };
}

function buildIsolatedOptionPatch(useIsolated, lockedIsolationLanguage) {
  if (!useIsolated) return {};
  return {
    isolatedTranscript: true,
    preservePrefixCache: false,
    summaryInputMode: 'compact',
    ...(lockedIsolationLanguage ? { language: lockedIsolationLanguage } : {}),
  };
}

function buildAttemptRequestOptions(baseOptions, {
  primary,
  nextFeedback,
  attemptStripImages,
  useIsolated,
  lockedIsolationLanguage,
  extra = {},
}) {
  return {
    ...baseOptions,
    primary,
    repairFeedback: nextFeedback,
    ...(attemptStripImages ? { stripImagesForSummary: true } : {}),
    ...buildIsolatedOptionPatch(useIsolated, lockedIsolationLanguage),
    ...extra,
  };
}

function buildTruncationContext({
  args,
  primary,
  target,
  attemptInput,
  targetRouteKey,
  nextFeedback,
  attemptStripImages,
  useIsolated,
  lockedIsolationLanguage,
}) {
  return {
    capacity: args.options?.capacity,
    target,
    input: attemptInput,
    rejectedEfforts: getRejectedEfforts(args.ctx?.llm, targetRouteKey),
    requestOptions: buildAttemptRequestOptions(args.options, {
      primary,
      nextFeedback,
      attemptStripImages,
      useIsolated,
      lockedIsolationLanguage,
    }),
  };
}

function buildCarryRescueState(attemptState) {
  const hasCarry =
    attemptState.reasoningRescueApplied === true ||
    attemptState.hasReasoningEffortOverride === true ||
    (Number.isInteger(attemptState.maxTokensOverride) && attemptState.maxTokensOverride > 0);
  if (!hasCarry) return {};
  return {
    ...(attemptState.reasoningRescueApplied ? { reasoningRescueApplied: true } : {}),
    ...(attemptState.hasReasoningEffortOverride
      ? {
          hasReasoningEffortOverride: true,
          reasoningEffortOverride: attemptState.reasoningEffortOverride,
          triedExplicitNone: attemptState.triedExplicitNone,
        }
      : {}),
    ...(Number.isInteger(attemptState.maxTokensOverride) && attemptState.maxTokensOverride > 0
      ? { maxTokensOverride: attemptState.maxTokensOverride }
      : {}),
    ...(attemptState.timeoutMsOverride !== undefined ? { timeoutMsOverride: attemptState.timeoutMsOverride } : {}),
    ...(attemptState.stallTimeoutMs !== undefined ? { stallTimeoutMs: attemptState.stallTimeoutMs } : {}),
    ...(attemptState.reasoningBrakeHint ? { reasoningBrakeHint: true } : {}),
    ...(attemptState.modelMaxOutputTokens !== undefined ? { modelMaxOutputTokens: attemptState.modelMaxOutputTokens } : {}),
    ...(Array.isArray(attemptState.supportedEfforts) ? { supportedEfforts: attemptState.supportedEfforts } : {}),
    ...(attemptState.defaultReasoningEffort !== undefined ? { defaultReasoningEffort: attemptState.defaultReasoningEffort } : {}),
    ...(attemptState.effortReason !== undefined ? { effortReason: attemptState.effortReason } : {}),
  };
}

function buildValidationFailureError(verdict, result, modelRawText, attemptMaxTokens, attemptModelCap, attemptSupportedEfforts) {
  const invalid = new Error(verdict.message ?? 'the summary did not pass content validation');
  invalid.code = verdict.code ?? 'SUMMARY_INVALID';
  for (const field of [
    'constraintSeq',
    'constraintSourceKind',
    'constraintSourceKinds',
    'constraintReason',
    'provenanceLine',
    'provenanceKind',
  ]) {
    if (verdict[field] !== undefined) invalid[field] = verdict[field];
  }
  if (Array.isArray(verdict.detectedHeadings)) invalid.detectedHeadings = verdict.detectedHeadings;
  const finishKind = typeof result.finishKind === 'string' ? result.finishKind.trim().toLowerCase() : '';
  const usedOutputTokens = result.usage?.outputTokens ?? 0;
  const usedMaxTokens = Number.isInteger(result.maxTokens) && result.maxTokens > 0 ? result.maxTokens : attemptMaxTokens;
  const isTruncated =
    verdict.code === 'SUMMARY_STRUCTURE_INVALID' &&
    (OUTPUT_TRUNCATION_FINISH_KINDS.has(finishKind) ||
      (Number.isFinite(usedMaxTokens) && usedMaxTokens > 0 && usedOutputTokens >= Math.floor(usedMaxTokens * 0.95)));
  if (!isTruncated) return invalid;
  invalid.outputTokenTruncation = true;
  invalid.attemptedMaxTokens = usedMaxTokens;
  if (Number.isFinite(result.inputTokens)) invalid.attemptedInputTokens = result.inputTokens;
  invalid.truncationFinishKind = finishKind || 'length';
  invalid.textChars = modelRawText.length;
  invalid.reasoningChars = result.diagnostics?.reasoningChars ?? 0;
  if (Number.isFinite(result.usage?.reasoningTokens)) invalid.reasoningTokens = result.usage.reasoningTokens;
  if (result.diagnostics?.reasoningChars > 0 || (result.usage?.reasoningTokens ?? 0) > 0) {
    invalid.observedReasoning = true;
  }
  if (typeof result.effectiveReasoningEffort === 'string') {
    invalid.effectiveReasoningEffort = result.effectiveReasoningEffort;
  }
  invalid.modelMaxOutputTokens = minPositiveCap(attemptModelCap, result.modelMaxOutputTokens) ?? undefined;
  invalid.supportedEfforts = attemptSupportedEfforts;
  return invalid;
}

function rejectionSignature(verdict) {
  const lostSeqs = verdict?.audit?.lost?.length ? verdict.audit.lost.map((i) => i?.seq) : [verdict?.constraintSeq];
  return `${verdict?.code ?? ''}:${[...new Set(lostSeqs.filter(Number.isSafeInteger))].sort((a, b) => a - b).join(',')}`;
}

function classifyFallbackCandidate({
  args,
  index,
  finalRejectedResult,
  finalRejectedVerdict,
  modelRawText,
  sawForeignBili,
  fallbackEligibilityOpts,
  fallbackCandidates,
  fallbackRejectedCandidates,
}) {
  if (typeof args.options?.onExhaustionFallback !== 'function' || !finalRejectedVerdict) return null;
  const diag = diagnoseHeuristicFallbackVerdict(finalRejectedVerdict, fallbackEligibilityOpts);
  if (sawForeignBili || !diag.eligible) {
    fallbackRejectedCandidates.push({
      skippedReason: sawForeignBili ? 'foreign_format' : diag.skippedReason,
      blockingCount: diag.blockingCount,
      maxConflicts: diag.maxConflicts,
      attemptIndex: index,
    });
    return null;
  }
  const candidate = {
    result: finalRejectedResult,
    verdict: finalRejectedVerdict,
    modelRawText,
    blockingCount: diag.blockingCount,
    totalLost: diag.totalLost,
    attemptIndex: index,
  };
  if (args.options?.instantPinOnFirstReject === true && !args.signal?.aborted) {
    return candidate;
  }
  fallbackCandidates.push(candidate);
  return null;
}

function buildReasoningRescueAttempt({
  args,
  attemptState,
  target,
  targetRouteKey,
  attemptInput,
  primary,
  nextFeedback,
  emptySummaryDowngrades,
  attemptMaxTokens,
  attemptTimeoutMs,
  attemptModelCap,
  attemptSupportedEfforts,
  attemptDefaultEffort,
  attemptStripImages,
  useIsolated,
  lockedIsolationLanguage,
  error,
}) {
  const baseMaxTokens = Number.isInteger(error?.attemptedMaxTokens) && error.attemptedMaxTokens > 0
    ? error.attemptedMaxTokens
    : Number.isInteger(attemptMaxTokens) && attemptMaxTokens > 0
      ? attemptMaxTokens
      : 8192;
  const modelCap = Number.isInteger(error?.modelMaxOutputTokens) && error.modelMaxOutputTokens > 0
    ? error.modelMaxOutputTokens
    : Number.isInteger(attemptModelCap) && attemptModelCap > 0
      ? attemptModelCap
      : null;
  const supported = Array.isArray(error?.supportedEfforts)
    ? error.supportedEfforts
    : Array.isArray(attemptSupportedEfforts)
      ? attemptSupportedEfforts
      : null;
  const defaultEffort = normalizeEffortKey(error?.defaultReasoningEffort ?? attemptDefaultEffort) || undefined;
  const rejected = getRejectedEfforts(args.ctx?.llm, targetRouteKey);
  const curEffort = normalizeEffortKey(error?.effectiveReasoningEffort ?? attemptState?.reasoningEffortOverride);
  const downgraded = resolveDowngradedReasoningEffort({
    currentEffort: curEffort || undefined,
    supportedEfforts: supported,
    rejectedEfforts: rejected,
    defaultEffort,
    triedDisabled: attemptState?.triedExplicitNone === true || DISABLED_REASONING_EFFORT_SET.has(curEffort),
    allowDefaultDisabledProbe: true,
    rescueReason: 'reasoning-rescue',
  });
  const nextEffort = downgraded.effort;
  const routeHint = getReasoningRouteHint(args.ctx?.llm, targetRouteKey);
  const desiredMaxTokens = Math.min(32768, Math.max(baseMaxTokens * 3, 24576, routeHint?.minMaxTokens ?? 0));
  const rescueOptions = buildAttemptRequestOptions(args.options, {
    primary,
    nextFeedback,
    attemptStripImages,
    useIsolated,
    lockedIsolationLanguage,
    extra: { reasoningBrakeHint: true },
  });
  const nextMaxTokens = selectBoundedEscalatedMaxTokens({
    desiredMaxTokens,
    baseMaxTokens,
    modelCap,
    capacity: args.options?.capacity,
    target,
    input: attemptInput,
    requestOptions: rescueOptions,
    attemptedInputTokens: error?.attemptedInputTokens,
  });
  const baseTimeout = Math.max(5000, attemptTimeoutMs ?? 120000);
  const nextTimeoutMs = Math.max(baseTimeout, Math.min(360000, baseTimeout * 2));
  const nextStallTimeoutMs = Number.isFinite(args.options?.reasoningStallTimeoutMs) && args.options.reasoningStallTimeoutMs > 0
    ? args.options.reasoningStallTimeoutMs
    : 60000;
  return {
    ...attemptState,
    target,
    feedback: nextFeedback,
    emptySummaryDowngrades,
    isolatedTranscript: useIsolated,
    reasoningRescueApplied: true,
    hasReasoningEffortOverride: true,
    reasoningEffortOverride: nextEffort,
    triedExplicitNone: attemptState?.triedExplicitNone === true || DISABLED_REASONING_EFFORT_SET.has(normalizeEffortKey(nextEffort)),
    effortReason: downgraded.reason,
    defaultReasoningEffort: defaultEffort,
    maxTokensOverride: nextMaxTokens,
    timeoutMsOverride: nextTimeoutMs,
    stallTimeoutMs: nextStallTimeoutMs,
    reasoningBrakeHint: true,
    modelMaxOutputTokens: modelCap,
    supportedEfforts: supported,
  };
}

function buildRetryableSummaryAttempt({
  args,
  attempts,
  index,
  limit,
  attemptState,
  error,
  nextFeedback,
  emptySummaryDowngrades,
  attemptEmptySummaryLastEffort,
  attemptSupportedEfforts,
  attemptDefaultEffort,
  attemptStripImages,
  useIsolated,
  lockedIsolationLanguage,
  target,
  targetRouteKey,
  attemptInput,
  primary,
}) {
  const nextDowngrades = error?.code === 'EMPTY_SUMMARY' ? emptySummaryDowngrades + 1 : emptySummaryDowngrades;
  const nextEmptySummaryLastEffort =
    error?.code === 'EMPTY_SUMMARY' && typeof error.effectiveReasoningEffort === 'string' && error.effectiveReasoningEffort.trim()
      ? error.effectiveReasoningEffort.trim()
      : attemptEmptySummaryLastEffort;
  const emptyStarved = error?.code === 'EMPTY_SUMMARY' && ((error.outputTokens ?? 0) > 0 || error.observedReasoning === true);
  const carryRescueState = buildCarryRescueState(attemptState);
  if (emptyStarved) {
    const supported = Array.isArray(error?.supportedEfforts)
      ? error.supportedEfforts
      : Array.isArray(attemptSupportedEfforts)
        ? attemptSupportedEfforts
        : null;
    const defaultEffort = normalizeEffortKey(error?.defaultReasoningEffort ?? attemptDefaultEffort) || undefined;
    const curEffort = normalizeEffortKey(error?.effectiveReasoningEffort ?? attempts[index]?.reasoningEffortOverride);
    const downgraded = resolveDowngradedReasoningEffort({
      currentEffort: curEffort || undefined,
      supportedEfforts: supported,
      rejectedEfforts: getRejectedEfforts(args.ctx?.llm, targetRouteKey),
      defaultEffort,
      triedDisabled: attempts[index]?.triedExplicitNone === true || DISABLED_REASONING_EFFORT_SET.has(curEffort),
      allowDefaultDisabledProbe: true,
      rescueReason: 'empty-starved-rescue',
    });
    return {
      ...carryRescueState,
      target,
      feedback: nextFeedback,
      emptySummaryDowngrades: nextDowngrades,
      hasReasoningEffortOverride: true,
      reasoningEffortOverride: downgraded.effort,
      triedExplicitNone: attempts[index]?.triedExplicitNone === true || DISABLED_REASONING_EFFORT_SET.has(normalizeEffortKey(downgraded.effort)),
      effortReason: downgraded.reason,
      defaultReasoningEffort: defaultEffort,
      ...(Array.isArray(supported) ? { supportedEfforts: supported } : {}),
      ...(attemptStripImages ? { stripImagesForSummary: true } : {}),
      ...(useIsolated ? { isolatedTranscript: true } : {}),
    };
  }
  const truncationContext = buildTruncationContext({
    args, primary, target, attemptInput, targetRouteKey, nextFeedback, attemptStripImages, useIsolated, lockedIsolationLanguage,
  });
  const truncationMutation =
    index + 1 < limit && (error?.outputTokenTruncation === true || isOutputTokenTruncationError(error))
      ? computeTruncationRetryMutation(error, attempts[index], args.options?.maxTokens, truncationContext)
      : null;
  return {
    ...carryRescueState,
    target,
    feedback: nextFeedback,
    emptySummaryDowngrades: nextDowngrades,
    ...(nextEmptySummaryLastEffort !== undefined ? { emptySummaryLastEffort: nextEmptySummaryLastEffort } : {}),
    ...(truncationMutation
      ? {
          hasReasoningEffortOverride: truncationMutation.hasReasoningEffortOverride,
          reasoningEffortOverride: truncationMutation.nextEffort,
          maxTokensOverride: truncationMutation.nextMaxTokens,
          triedExplicitNone: truncationMutation.nextTriedExplicitNone,
          effortReason: truncationMutation.effortReason,
          defaultReasoningEffort: truncationMutation.defaultReasoningEffort,
          modelMaxOutputTokens: truncationMutation.modelMaxOutputTokens,
          supportedEfforts: truncationMutation.supportedEfforts,
        }
      : {}),
    ...(attemptStripImages ? { stripImagesForSummary: true } : {}),
    ...(useIsolated ? { isolatedTranscript: true } : {}),
  };
}

function selectSkippedFallbackCandidate(primarySkip, fallbackRejectedCandidates) {
  if (primarySkip) return primarySkip;
  const exceeds = fallbackRejectedCandidates
    .filter((c) => c.skippedReason === 'exceeds_max_conflicts')
    .sort((a, b) => a.blockingCount - b.blockingCount || b.attemptIndex - a.attemptIndex);
  if (exceeds.length > 0) return exceeds[0];
  const hardProv = fallbackRejectedCandidates.filter((c) => c.skippedReason === 'hard_provenance');
  if (hardProv.length > 0) return hardProv.at(-1);
  const hardPol = fallbackRejectedCandidates.filter((c) => c.skippedReason === 'hard_polarity');
  if (hardPol.length > 0) return hardPol.at(-1);
  const hardConflict = fallbackRejectedCandidates.filter((c) => c.skippedReason === 'hard_conflict');
  if (hardConflict.length > 0) return hardConflict.at(-1);
  return fallbackRejectedCandidates.at(-1);
}

async function resolveExhaustionFallback({
  args,
  retry,
  correctiveRetriesRan,
  attemptedTargets,
  targets,
  isConfigRouteChain,
  sawForeignBili,
  fallbackCandidates,
  fallbackRejectedCandidates,
  retries,
}) {
  if (typeof args.options?.onExhaustionFallback !== 'function') {
    return { result: null, skippedReason: null };
  }
  const canRun =
    !args.signal?.aborted &&
    retry.count >= 1 &&
    correctiveRetriesRan >= 1 &&
    (attemptedTargets.size >= targets.length || isConfigRouteChain);
  if (!canRun) {
    const skippedReason = args.signal?.aborted
      ? 'aborted'
      : retry.count < 1
        ? 'retry_disabled'
        : correctiveRetriesRan < 1
          ? 'no_corrective_retry'
          : 'targets_not_exhausted';
    return { result: null, skippedReason };
  }
  let skippedReason = null;
  const emitFallbackSkipped = (meta) => {
    const skipMeta = {
      used: false,
      skippedReason: meta?.skippedReason ?? 'ineligible_verdict',
      blockingCount: Number.isSafeInteger(meta?.blockingCount) && meta.blockingCount >= 0 ? meta.blockingCount : 0,
      maxConflicts: Number.isSafeInteger(meta?.maxConflicts) && meta.maxConflicts > 0 ? meta.maxConflicts : MAX_AUDIT_FALLBACK_CONFLICTS,
    };
    skippedReason = skipMeta.skippedReason;
    try { noteDiagnosticAuditFallback(skipMeta); } catch {}
    try { args.options.onExhaustionFallback.onSkipped?.(skipMeta); } catch {}
  };
  if (sawForeignBili) {
    emitFallbackSkipped({ skippedReason: 'foreign_format', blockingCount: 0, maxConflicts: MAX_AUDIT_FALLBACK_CONFLICTS });
    return { result: null, skippedReason };
  }
  fallbackCandidates.sort(
    (a, b) => a.blockingCount - b.blockingCount || a.totalLost - b.totalLost || b.attemptIndex - a.attemptIndex,
  );
  let primarySkip = null;
  for (const candidate of fallbackCandidates) {
    let candidateSkip = null;
    const fallbackResult = await args.options.onExhaustionFallback({
      ...candidate,
      recordSkip: (info) => {
        if (info && typeof info === 'object') candidateSkip = info;
      },
    });
    if (fallbackResult) {
      try { noteDiagnosticAuditFallback(fallbackResult.auditFallback); } catch {}
      return { result: { ...fallbackResult, ...retries.accept() }, skippedReason: null };
    }
    if (!primarySkip) {
      primarySkip = candidateSkip ?? {
        skippedReason: 'ineligible_verdict',
        blockingCount: candidate.blockingCount,
        maxConflicts: MAX_AUDIT_FALLBACK_CONFLICTS,
      };
    }
  }
  if (primarySkip || fallbackRejectedCandidates.length > 0) {
    emitFallbackSkipped(selectSkippedFallbackCandidate(primarySkip, fallbackRejectedCandidates));
  }
  if (!skippedReason) {
    skippedReason = args.signal?.aborted
      ? 'aborted'
      : retry.count < 1
        ? 'retry_disabled'
        : correctiveRetriesRan < 1
          ? 'no_corrective_retry'
          : 'targets_not_exhausted';
  }
  return { result: null, skippedReason };
}

function buildAggregateSummaryError({ failures, lastError, limit, retries, auditFallbackSkippedReason }) {
  if (lastError?.code === 'SUMMARY_TIMEOUT') {
    lastError.retryDiagnostics = retries.snapshot();
    lastError.failures = failures;
    lastError.failureCodes = failures.map((f) => f.code);
    lastError.recoverable = false;
    lastError.summaryAttempts = failures.length;
    lastError.summaryAttemptLimit = limit;
    lastError.summaryRetryExhausted = true;
    return lastError;
  }
  const onlyStructure = failures.length > 0 && failures.every((f) => STRUCTURE_CODES.has(f.code));
  const detail = failures.map((f) => `${f.target} → ${f.code}: ${f.message}`).join(' | ');
  const error = new Error(
    onlyStructure
      ? `no summarization target produced an acceptable summary: ${detail}`
      : `all summarization targets failed: ${detail}`,
  );
  const contentCodes = new Set(['PROGRESS_FACT_CONFLICT', 'SUMMARY_NOT_SMALLER', 'EMPTY_SUMMARY', 'SUMMARY_TOOL_CALL', 'CONTINUATION_TOO_LARGE', 'CONSTRAINT_LOST', 'CONSTRAINT_POLARITY_LOST', 'AUDIT_UNAVAILABLE', 'SUMMARY_FOREIGN_BILI_FORMAT']);
  const commonCode = failures[0]?.code;
  error.code = commonCode && contentCodes.has(commonCode) && failures.every((f) => f.code === commonCode)
    ? commonCode
    : onlyStructure
      ? 'SUMMARY_STRUCTURE_INVALID'
      : 'SUMMARY_ALL_FAILED';
  error.failures = failures;
  error.cause = lastError;
  for (const field of [
    'constraintSeq', 'constraintSourceKind', 'constraintSourceKinds', 'constraintReason',
    'provenanceLine', 'provenanceKind', 'zeroTextReasoning',
    'textChars', 'reasoningChars', 'reasoningTokens', 'attemptedMaxTokens',
  ]) {
    if (lastError?.[field] !== undefined) error[field] = lastError[field];
  }
  if (lastError?.windowLookupFailure) error.windowLookupFailure = lastError.windowLookupFailure;
  if (Array.isArray(lastError?.detectedHeadings)) error.detectedHeadings = lastError.detectedHeadings;
  if (lastError?.localCapacityRejection === true) error.localCapacityRejection = true;
  if ('effectiveReasoningEffort' in (lastError ?? {})) error.effectiveReasoningEffort = lastError.effectiveReasoningEffort;
  if (lastError?.reasoningExhausted === true) error.reasoningExhausted = true;
  error.retryDiagnostics = retries.snapshot();
  error.summaryAttempts = failures.length;
  error.summaryAttemptLimit = limit;
  if (auditFallbackSkippedReason) error.auditFallbackSkippedReason = auditFallbackSkippedReason;
  const isTruncationFailure = isOutputTokenTruncationError(lastError) || failures.some((f) => isOutputTokenTruncationError(f));
  error.summaryRetryExhausted = !isTruncationFailure && failures.length >= limit && retryableSummaryError(lastError);
  error.recoverable =
    !isBiliProxyPreflightError(lastError) &&
    !error.summaryRetryExhausted &&
    (isTruncationFailure ||
      isImageOffloadRequiredError(lastError) ||
      isUpstreamMultimodal400Error(lastError) ||
      failures.some((f) => f.code === 'MAX_TOKENS' || f.code === 'UNSUPPORTED_CONTENT' || f.code === 'IMAGE_OFFLOAD_REQUIRED' || isWindowError(f)));
  error.failureCodes = failures.map((f) => f.code);
  return error;
}

function flushRejectedAuditDiagnostics(args, rejectedDiagnostics, auditFallbackSkippedReason) {
  for (const info of rejectedDiagnostics) {
    const attemptFallbackSkippedReason = info.attemptFallbackSkippedReason ?? info.result?.auditFallback?.attemptSkippedReason ?? null;
    if (auditFallbackSkippedReason) {
      info.result.auditFallback = {
        ...info.result.auditFallback,
        used: false,
        skippedReason: auditFallbackSkippedReason,
        attemptSkippedReason: attemptFallbackSkippedReason,
      };
    }
    try {
      trackAuditDiagnostic(
        Promise.resolve(
          args.options?.onRejected?.({ ...info, attemptFallbackSkippedReason, auditFallbackSkippedReason }),
        ),
      ).catch(() => {});
    } catch { /* diagnostic failures cannot change the result */ }
  }
}

/**
 * 依次尝试目标链；第一个成功即返回。
 * 全失败时抛一个聚合错误，里面带上每一条的失败原因。
 *
 * @param {object} args
 * @param {object} args.ctx
 * @param {object} args.agent
 * @param {{messages: readonly any[], tools?: readonly any[]}} args.input
 * @param {{targets: readonly any[], source: string}} args.chain
 * @param {{maxTokens:number, timeoutMs:number, language:'auto'|'zh'|'en', previousSummary?:string|null}} args.options
 * @param {AbortSignal} args.signal
 */
export async function summarizeWithChain(args) {
  const { chain } = args;
  if (!Array.isArray(chain.targets) || chain.targets.length === 0) {
    const error = new Error(
      'no provider/model available for summarization: set both summarizationProvider and summarizationModel, ' +
        'route one request on this session, or set both agent provider/model options',
    );
    error.code = 'NO_SUMMARY_TARGET';
    throw error;
  }

  const targets = selectScopedSummaryTargets(chain.targets, args.options?.singleTarget === true);
  const primary =
    args.options?.primary ??
    chain.primary ??
    chain.targets.find((t) => t.source === 'model' || t.source === 'session' || t.source === 'agent') ??
    chain.targets[0];
  const failures = [];
  const retry = summaryRetryPolicy(args.options);
  let limit = retry.count + 1;
  const rebuildIsolatedInputFn =
    args.options?.rebuildIsolatedInput === undefined
      ? () => flattenToolInputForIsolation(args.input)
      : typeof args.options.rebuildIsolatedInput === 'function'
        ? args.options.rebuildIsolatedInput
        : null;
  const isolateByNonPrefixPolicy = args.options?.preservePrefixCache === false && typeof rebuildIsolatedInputFn === 'function';
  const rawLanguagePreference = args.options?.language ?? 'auto';
  const lockedIsolationLanguage =
    rawLanguagePreference === 'auto' && typeof rebuildIsolatedInputFn === 'function'
      ? detectSummaryInputLanguage(Array.isArray(args.input?.messages) ? args.input.messages : [], 'auto')
      : null;
  const firstRouteSource = targets[0]?.routeSource ?? targets[0]?.source;
  const isConfigRouteChain = firstRouteSource === 'config' || firstRouteSource === 'config-fallback';
  let nextTargetIdx = 1;
  const makeAttempt = (target, extra = {}) => ({
    target,
    feedback: null,
    emptySummaryDowngrades: 0,
    stripImagesForSummary: args.options?.stripImagesForSummary === true,
    ...(isolateByNonPrefixPolicy ? { isolatedTranscript: true } : {}),
    ...extra,
  });
  const attempts = isConfigRouteChain ? [makeAttempt(targets[0])] : targets.map((target) => makeAttempt(target));
  const strippedImageRetryTargets = new Set();
  const attemptedTargets = new Set();
  let correctiveRetriesRan = 0;
  const fallbackCandidates = [];
  const fallbackRejectedCandidates = [];
  const fallbackEligibilityOpts =
    args.options?.auditFallbackEligibility ??
    args.options?.onExhaustionFallback?.eligibilityOpts ??
    {};
  const extraGenerationBudget =
    args.options?.extraGenerationBudget &&
    typeof args.options.extraGenerationBudget.used === 'number' &&
    typeof args.options.extraGenerationBudget.max === 'number'
      ? args.options.extraGenerationBudget
      : null;
  const consumeExtraBudget = () => {
    if (!extraGenerationBudget) return true;
    if (extraGenerationBudget.used >= extraGenerationBudget.max) return false;
    extraGenerationBudget.used += 1;
    return true;
  };
  let sawForeignBili = false;
  let lastError;
  let auditFallbackSkippedReason = null;
  const rejectedDiagnostics = [];
  const recordRejected = (info) => {
    const verdict = info.verdict;
    const attemptFallbackSkippedReason = !verdict || verdict.ok !== false
      ? null
      : verdict.code === 'SUMMARY_FOREIGN_BILI_FORMAT'
        ? 'foreign_format'
        : (diagnoseHeuristicFallbackVerdict(verdict, fallbackEligibilityOpts).skippedReason ?? null);
    rejectedDiagnostics.push({
      ...info,
      attemptFallbackSkippedReason,
      result: { ...info.result, auditFallback: { ...info.result?.auditFallback, attemptSkippedReason: attemptFallbackSkippedReason } },
    });
  };
  const retries = createRetryDiagnostics();
  let reasoningRescueUsed = false;
  let toolIsolationRetryUsed = false;
  let tier2RetryUsed = false;
  let bestFallbackDraft = null;
  let bestFallbackIsolated = false;
  let bestFallbackOnAccept = null;
  let cachedIsolatedInput = null;
  const acceptBestFallback = (record, diagnostics, outcome = 'accepted-tier2-fallback') => {
    try { bestFallbackOnAccept?.(); } catch {}
    if (bestFallbackDraft?.auditFallback) {
      try { noteDiagnosticAuditFallback(bestFallbackDraft.auditFallback); } catch {}
    }
    finishDiagnosticAttempt(record, { outcome, diagnostics });
    return { ...bestFallbackDraft, isolatedTranscript: bestFallbackIsolated, ...retries.accept() };
  };
  const resolveIsolatedInput = async () => {
    if (cachedIsolatedInput) return cachedIsolatedInput;
    if (typeof rebuildIsolatedInputFn !== 'function') return null;
    cachedIsolatedInput = await rebuildIsolatedInputFn();
    return cachedIsolatedInput;
  };

  try {
    for (let index = 0; index < attempts.length && index < limit; index++) {
      const attemptState = attempts[index];
      const {
        target, feedback, emptySummaryDowngrades = 0, hasReasoningEffortOverride = false,
        reasoningEffortOverride, maxTokensOverride, timeoutMsOverride, stallTimeoutMs: attemptStallTimeoutMs,
        reasoningBrakeHint = false, reasoningRescueApplied = false, modelMaxOutputTokens: attemptModelCap,
        supportedEfforts: attemptSupportedEfforts, defaultReasoningEffort: attemptDefaultEffort,
        effortReason: attemptEffortReason, emptySummaryLastEffort: attemptEmptySummaryLastEffort,
        stripImagesForSummary: attemptStripImages = false,
      } = attemptState;
      args.signal?.throwIfAborted?.();
      const targetRouteKey = `${target.provider}/${target.model}`;
      attemptedTargets.add(targetRouteKey);
      if (feedback) correctiveRetriesRan += 1;
      if (index > 0 && typeof args.options?.beforeRetryDelay === 'function') {
        try {
          await args.options.beforeRetryDelay({
            target,
            attempt: index + 1,
            maxAttempts: limit,
            lastError,
            optionalSemanticRetry: attemptState.isOptionalSemanticRetry === true,
          });
        } catch (preDelayErr) {
          if (attemptState.isOptionalSemanticRetry === true && bestFallbackDraft && !args.signal?.aborted) {
            try { bestFallbackOnAccept?.(); } catch {}
            if (bestFallbackDraft?.auditFallback) {
              try { noteDiagnosticAuditFallback(bestFallbackDraft.auditFallback); } catch {}
            }
            return { ...bestFallbackDraft, isolatedTranscript: bestFallbackIsolated, ...retries.accept() };
          }
          throw preDelayErr;
        }
      }
      let retryDelayMs = 0;
      if (index > 0) {
        try {
          retryDelayMs = await waitForSummaryRetry(retry.delayMs, index, args.signal);
        } catch (waitErr) {
          if (attemptState.isOptionalSemanticRetry === true && bestFallbackDraft && !args.signal?.aborted) {
            try { bestFallbackOnAccept?.(); } catch {}
            if (bestFallbackDraft?.auditFallback) {
              try { noteDiagnosticAuditFallback(bestFallbackDraft.auditFallback); } catch {}
            }
            return { ...bestFallbackDraft, isolatedTranscript: bestFallbackIsolated, ...retries.accept() };
          }
          throw waitErr;
        }
      }
      let useIsolated = attemptState.isolatedTranscript === true;
      let attemptInput = args.input;
      if ((useIsolated || hasToolIsolationRoute(args.ctx?.llm, targetRouteKey)) && typeof rebuildIsolatedInputFn === 'function') {
        const rebuilt = await resolveIsolatedInput();
        if (rebuilt) {
          useIsolated = true;
          attemptInput = rebuilt;
        }
      }
      const attemptMaxTokens = Number.isInteger(maxTokensOverride) && maxTokensOverride > 0 ? maxTokensOverride : args.options?.maxTokens;
      const attemptTimeoutMs = Number.isFinite(timeoutMsOverride) && timeoutMsOverride > 0 ? timeoutMsOverride : args.options?.timeoutMs;
      const persistAcceptedRouteCache = (acceptedResult) => {
        if (!reasoningRescueApplied) return;
        const baseMax = Number.isInteger(args.options?.maxTokens) && args.options.maxTokens > 0 ? args.options.maxTokens : 8192;
        const usedMax = acceptedResult?.maxTokens ?? attemptMaxTokens;
        rememberReasoningRouteHint(args.ctx?.llm, targetRouteKey, {
          ...(DISABLED_REASONING_EFFORT_SET.has(normalizeEffortKey(reasoningEffortOverride)) ? { preferEffortNone: true } : {}),
          ...(Number.isInteger(usedMax) && usedMax > baseMax ? { minMaxTokens: usedMax } : {}),
        });
      };
      const record = beginDiagnosticAttempt(target, { maxTokens: attemptMaxTokens, timeoutMs: attemptTimeoutMs, retryCount: retry.count, retryDelayMs });
      retries.beginAttempt(record);
      let attemptImageCount = inspectMessagesImages(attemptInput?.messages).imageCount;
      let attemptImagesStripped = attemptStripImages === true;
      let localFailure = false;
      let nextFeedback = feedback;
      let anyStepStarted = false;
      try {
        const targetOptions = buildAttemptRequestOptions(args.options, {
          primary,
          nextFeedback: feedback,
          attemptStripImages,
          useIsolated,
          lockedIsolationLanguage,
          extra: {
            attempt: index + 1,
            maxAttempts: limit,
            onRequestBuilt: (reqMeta) => {
              if (!reqMeta || typeof reqMeta !== 'object') return;
              if (Number.isSafeInteger(reqMeta.imageCount)) attemptImageCount = reqMeta.imageCount;
              if (typeof reqMeta.imagesStripped === 'boolean') attemptImagesStripped = reqMeta.imagesStripped;
            },
            ...(reasoningBrakeHint ? { reasoningBrakeHint: true } : {}),
            ...(attemptTimeoutMs !== undefined ? { timeoutMs: attemptTimeoutMs } : {}),
            ...(Number.isFinite(attemptStallTimeoutMs) && attemptStallTimeoutMs > 0 ? { stallTimeoutMs: attemptStallTimeoutMs } : {}),
            ...(emptySummaryDowngrades > 0 ? { emptySummaryDowngrades } : {}),
            ...(emptySummaryDowngrades > 0 && attemptEmptySummaryLastEffort !== undefined ? { emptySummaryLastEffort: attemptEmptySummaryLastEffort } : {}),
            ...(hasReasoningEffortOverride ? { hasReasoningEffortOverride: true, reasoningEffortOverride } : {}),
            ...(Number.isInteger(maxTokensOverride) && maxTokensOverride > 0 ? { maxTokensOverride } : {}),
            ...(Number.isInteger(attemptModelCap) && attemptModelCap > 0 ? { modelMaxOutputTokens: attemptModelCap } : {}),
            ...(Array.isArray(attemptSupportedEfforts) ? { supportedEfforts: attemptSupportedEfforts } : {}),
            ...(attemptDefaultEffort ? { defaultReasoningEffort: attemptDefaultEffort } : {}),
            ...(attemptEffortReason ? { effortReason: attemptEffortReason } : {}),
            beforeRequest: async (meta) => { try { await args.options?.beforeRequest?.(meta); } catch (error) { localFailure = true; throw error; } },
            afterRequest: async (meta) => {
              if (meta?.requestStarted === true) { anyStepStarted = true; retries.observeDispatch(); }
              try { args.summaryActivity?.settled(meta, args.warmup); } catch {}
              finishDiagnosticAttempt(record, { ...meta, requestStarted: anyStepStarted || meta?.requestStarted });
              if (meta?.completed === true && meta?.usage) {
                try {
                  args.options?.onUsageObserved?.({
                    routeKey: targetRouteKey,
                    target,
                    inputTokens: meta.inputTokens,
                    usage: meta.usage,
                    attempt: index + 1,
                    isolatedTranscript: useIsolated,
                    preservePrefixCache: useIsolated ? false : (args.options?.preservePrefixCache === true),
                    inputMode: useIsolated ? 'isolated' : (args.options?.summaryInputMode ?? (args.options?.preservePrefixCache ? 'verbatim' : 'compact')),
                  });
                } catch {}
              }
              try { await args.options?.afterRequest?.(meta); } catch (error) { localFailure = true; throw error; }
            },
          },
        });
        const result = await summarizeWithTarget({ ctx: args.ctx, agent: args.agent, input: attemptInput, target, signal: args.signal, options: targetOptions });
        const modelRawText = result.rawText;
        const verdict = typeof args.options?.validate === 'function' ? await args.options.validate(result) : null;
        if (verdict && verdict.ok === false) {
          if (verdict.tier2Retry === true && verdict.fallbackResult) {
            if (!bestFallbackDraft) {
              bestFallbackDraft = verdict.fallbackResult;
              bestFallbackIsolated = useIsolated;
              bestFallbackOnAccept = typeof verdict.onAcceptedFallback === 'function' ? verdict.onAcceptedFallback : null;
            }
            recordRejected({ result, verdict, modelRawText, attempt: index + 1 });
            if (!tier2RetryUsed && !args.signal?.aborted && index + 1 < limit && consumeExtraBudget()) {
              tier2RetryUsed = true;
              attempts.splice(index + 1, 0, {
                ...attemptState,
                target,
                isOptionalSemanticRetry: true,
                feedback: { code: verdict.code, message: verdict.message, issues: verdict.audit?.lost ?? [] },
              });
              finishDiagnosticAttempt(record, { outcome: 'tier2-retry', diagnostics: result.diagnostics });
              continue;
            }
            args.signal?.throwIfAborted?.();
            return acceptBestFallback(record, result.diagnostics);
          }
          if (bestFallbackDraft && !args.signal?.aborted) {
            return acceptBestFallback(record, result.diagnostics);
          }
          if (verdict.code === 'SUMMARY_FOREIGN_BILI_FORMAT') sawForeignBili = true;
          retries.observeRejection(verdict.code);
          let finalRejectedResult = result;
          let finalRejectedVerdict = verdict;
          recordRejected({ result, verdict, modelRawText, attempt: index + 1 });
          if (typeof args.options?.reconstruct === 'function') {
            let rejectedResult = result;
            let rejectedVerdict = verdict;
            let rejectedText = modelRawText;
            for (let repair = 0; repair < 8; repair++) {
              const rebuilt = args.options.reconstruct({ result: rejectedResult, verdict: rejectedVerdict, modelRawText: rejectedText });
              if (!rebuilt) break;
              const draft = rebuilt.rawText;
              if (draft === rejectedText || Buffer.byteLength(draft, 'utf8') - Buffer.byteLength(modelRawText, 'utf8') > 8192) break;
              retries.observeReconstruction();
              const rebuiltVerdict = await args.options.validate(rebuilt);
              if (rebuiltVerdict?.ok === true) {
                args.signal?.throwIfAborted?.();
                persistAcceptedRouteCache(rebuilt);
                finishDiagnosticAttempt(record, { outcome: 'accepted-after-reconstruction', diagnostics: result.diagnostics });
                return { ...rebuilt, isolatedTranscript: useIsolated, ...retries.accept() };
              }
              retries.observeRejection(rebuiltVerdict?.code);
              rejectedResult = rebuilt;
              rejectedVerdict = rebuiltVerdict;
              rejectedText = draft;
            }
            finalRejectedResult = rejectedResult;
            finalRejectedVerdict = rejectedVerdict;
            if (rejectedResult !== result && rejectionSignature(rejectedVerdict) !== rejectionSignature(verdict)) {
              recordRejected({ result: rejectedResult, verdict: rejectedVerdict, modelRawText, attempt: 'reconstruction' });
            }
          }
          if (!useIsolated && result.sawToolCall === true) {
            throw Object.assign(new Error(verdict.message ?? 'summary attempt emitted a tool call after partial text'), {
              code: 'SUMMARY_TOOL_CALL', sawToolCall: true, validationCode: verdict.code,
            });
          }
          const instantCandidate = classifyFallbackCandidate({
            args, index, finalRejectedResult, finalRejectedVerdict,
            modelRawText, sawForeignBili, fallbackEligibilityOpts, fallbackCandidates, fallbackRejectedCandidates,
          });
          if (instantCandidate) {
            let instantSkip = null;
            const instantResult = await args.options.onExhaustionFallback({
              ...instantCandidate,
              instantPin: true,
              recordSkip: (info) => {
                if (info && typeof info === 'object') instantSkip = info;
              },
            });
            if (instantResult) {
              try { noteDiagnosticAuditFallback(instantResult.auditFallback); } catch {}
              finishDiagnosticAttempt(record, { outcome: 'accepted-instant-pin', diagnostics: result.diagnostics });
              return { ...instantResult, ...retries.accept() };
            }
            if (instantSkip) fallbackRejectedCandidates.push({ ...instantSkip, attemptIndex: index });
            fallbackCandidates.push(instantCandidate);
          }
          if (CONTENT_RETRY_CODES.has(verdict.code)) {
            nextFeedback = {
              code: verdict.code,
              message: verdict.message,
              issues: verdict.audit?.lost ?? [],
              ...(verdict.foreignBiliFormat ? { foreignBiliFormat: verdict.foreignBiliFormat } : {}),
              ...(Array.isArray(verdict.detectedHeadings) && verdict.detectedHeadings.length > 0
                ? { detectedHeadings: verdict.detectedHeadings }
                : {}),
            };
          }
          throw buildValidationFailureError(verdict, result, modelRawText, attemptMaxTokens, attemptModelCap, attemptSupportedEfforts);
        }
        args.signal?.throwIfAborted?.();
        persistAcceptedRouteCache(result);
        finishDiagnosticAttempt(record, { outcome: 'accepted', diagnostics: result.diagnostics });
        return { ...result, isolatedTranscript: useIsolated, ...retries.accept() };
      } catch (error) {
        if (error?.code === 'SUMMARY_FOREIGN_BILI_FORMAT' || isBiliProxyPreflightError(error)) sawForeignBili = true;
        if (isBiliProxyPreflightError(error) && error && typeof error === 'object' && error.code !== 'BILI_PROXY_CONFLICT') {
          try {
            if (!error.code || error.code === 'CONTEXT_WINDOW_EXCEEDED') error.code = 'BILI_PROXY_CONFLICT';
            error.failureCode = 'BILI_PROXY_CONFLICT';
          } catch { /* frozen */ }
        }
        retries.observeFailure(error);
        finishDiagnosticAttempt(record, { outcome: 'failed', error });
        try { args.options?.onAttemptError?.(error, { target, attempt: index + 1 }); } catch {}
        if (args.signal?.aborted) throw error;
        if (bestFallbackDraft) {
          return acceptBestFallback(record, undefined);
        }
        if (localFailure || error?.code === 'CONTINUATION_CALL_BUDGET') throw error;
        lastError = error;
        if (isBiliProxyPreflightError(error)) {
          if (!error.failures) error.failures = [{ target: targetRouteKey, code: 'BILI_PROXY_CONFLICT', message: safeErrorText(error) }];
          error.failureCodes ??= ['BILI_PROXY_CONFLICT'];
          error.recoverable = false;
          error.code = 'BILI_PROXY_CONFLICT';
          throw error;
        }
        if (error?.code === 'SUMMARY_TIMEOUT') {
          error.timeoutMs ??= attemptTimeoutMs;
          error.target ??= targetRouteKey;
        }
        observeSummaryOverflow(args.options?.capacity, target, error);
        failures.push({ target: targetRouteKey, code: error?.code ?? 'ERROR', message: safeErrorText(error) });
        if (error?.code === 'SUMMARY_TOOL_CALL') {
          rememberToolIsolationRoute(args.ctx?.llm, targetRouteKey);
          if (!useIsolated && !toolIsolationRetryUsed && typeof rebuildIsolatedInputFn === 'function' && index + 1 < limit) {
            if (!consumeExtraBudget()) break;
            toolIsolationRetryUsed = true;
            attempts.push({ ...attemptState, target, feedback: { code: 'SUMMARY_TOOL_CALL', message: error.message, issues: [] }, isolatedTranscript: true });
            continue;
          }
          break;
        }
        if (isReasoningExhaustedError(error)) {
          if (reasoningRescueUsed || index + 1 >= limit || !consumeExtraBudget()) break;
          reasoningRescueUsed = true;
          attempts.push(buildReasoningRescueAttempt({
            args, attemptState, target, targetRouteKey, attemptInput, primary, nextFeedback, emptySummaryDowngrades,
            attemptMaxTokens, attemptTimeoutMs, attemptModelCap, attemptSupportedEfforts, attemptDefaultEffort,
            attemptStripImages, useIsolated, lockedIsolationLanguage, error,
          }));
          continue;
        }
        if (retryableSummaryError(error)) {
          if (!nextFeedback && CONTENT_RETRY_CODES.has(error?.code)) {
            nextFeedback = {
              code: error.code,
              message: error.message,
              issues: [],
              ...(Array.isArray(error?.detectedHeadings) && error.detectedHeadings.length > 0
                ? { detectedHeadings: error.detectedHeadings }
                : {}),
            };
          }
          const isGenerationRetry = GENERATION_RETRY_CODES.has(error?.code) || CONTENT_RETRY_CODES.has(error?.code);
          if (isGenerationRetry && index + 1 < limit && !consumeExtraBudget()) break;
          attempts.push(buildRetryableSummaryAttempt({
            args, attempts, index, limit, attemptState, error, nextFeedback, emptySummaryDowngrades,
            attemptEmptySummaryLastEffort, attemptSupportedEfforts, attemptDefaultEffort, attemptStripImages,
            useIsolated, lockedIsolationLanguage, target, targetRouteKey, attemptInput, primary,
          }));
          continue;
        }
        const truncationContext = buildTruncationContext({
          args, primary, target, attemptInput, targetRouteKey, nextFeedback, attemptStripImages, useIsolated, lockedIsolationLanguage,
        });
        const truncationMutation = index + 1 < limit
          ? computeTruncationRetryMutation(error, attempts[index], args.options?.maxTokens, truncationContext)
          : null;
        const attemptHasUnstrippedImages = attemptImageCount > 0 && !attemptImagesStripped;
        if (truncationMutation) {
          attempts.push({
            target, feedback: nextFeedback, emptySummaryDowngrades,
            hasReasoningEffortOverride: truncationMutation.hasReasoningEffortOverride,
            reasoningEffortOverride: truncationMutation.nextEffort,
            maxTokensOverride: truncationMutation.nextMaxTokens,
            triedExplicitNone: truncationMutation.nextTriedExplicitNone,
            effortReason: truncationMutation.effortReason,
            defaultReasoningEffort: truncationMutation.defaultReasoningEffort,
            modelMaxOutputTokens: truncationMutation.modelMaxOutputTokens,
            supportedEfforts: truncationMutation.supportedEfforts,
            ...(attemptStripImages ? { stripImagesForSummary: true } : {}),
            ...(useIsolated ? { isolatedTranscript: true } : {}),
          });
        } else if (
          attemptHasUnstrippedImages && !attemptStripImages && !strippedImageRetryTargets.has(targetRouteKey) &&
          isUnsupportedImageInputError(error, { inputHasUnstrippedImages: true })
        ) {
          strippedImageRetryTargets.add(targetRouteKey);
          attempts.splice(index + 1, 0, { ...attemptState, target, feedback: nextFeedback, emptySummaryDowngrades, stripImagesForSummary: true, ...(useIsolated ? { isolatedTranscript: true } : {}) });
          limit = Math.max(limit, index + 2);
          continue;
        } else if (isConfigRouteChain) {
          if (!isUnavailableIndependentTarget(error)) break;
          let nextTarget = null;
          while (nextTargetIdx < targets.length) {
            const candidate = targets[nextTargetIdx++];
            if (!candidate || attemptedTargets.has(`${candidate.provider}/${candidate.model}`)) continue;
            nextTarget = candidate;
            break;
          }
          const nextRouteSource = nextTarget?.routeSource ?? nextTarget?.source;
          if (!nextTarget || nextRouteSource !== 'config-fallback') break;
          attempts.push(makeAttempt(nextTarget));
          limit += 1;
        } else if (
          args.options?.singleTarget !== true && targets.length > 1 && isUnavailableIndependentTarget(error) &&
          attempts[index + 1] && !attemptedTargets.has(`${attempts[index + 1].target.provider}/${attempts[index + 1].target.model}`)
        ) {
          limit = Math.max(limit, index + 2);
        } else if (!isWindowError(error) && error?.code !== 'UNSUPPORTED_CONTENT') {
          break;
        }
      }
    }
    const fallbackOutcome = await resolveExhaustionFallback({
      args, retry, correctiveRetriesRan, attemptedTargets, targets, isConfigRouteChain, sawForeignBili,
      fallbackCandidates, fallbackRejectedCandidates, retries,
    });
    if (fallbackOutcome.result) return fallbackOutcome.result;
    auditFallbackSkippedReason = fallbackOutcome.skippedReason;
    throw buildAggregateSummaryError({ failures, lastError, limit, retries, auditFallbackSkippedReason });
  } finally {
    flushRejectedAuditDiagnostics(args, rejectedDiagnostics, auditFallbackSkippedReason);
  }
}

// 内容不合规（不是"请求失败"）。这类失败换一个目标模型值得再试一次：
// 同一条提示词，一个模型只回 `Done.`，另一个可能老老实实写满九节。
const STRUCTURE_CODES = new Set([
  'CONTINUATION_STRUCTURE',
  'CONTINUATION_TOOL_OUTPUT',
  'CONTINUATION_TOO_LARGE',
  'SUMMARY_STRUCTURE_INVALID',
  'SUMMARY_FOREIGN_BILI_FORMAT',
  'CHECKPOINT_COVERAGE_INCOMPLETE',
  'EMPTY_SUMMARY',
  'CONSTRAINT_POLARITY_LOST',
]);

function isWindowError(error) {
  return isWindowOverflowError(error);
}
