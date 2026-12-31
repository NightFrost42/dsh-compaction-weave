import {collectWorkReport, renderWorkReport} from './work-report.js';
// Keep committed working notes byte-for-byte and compact only subsequent old
// work, provided it can free enough space. Real capacity and revised requirements
// always take priority over cache reuse. No provider cache hit is assumed here.
import {collectDelegatedTask,renderDelegatedTask,selectCompactableRange,toolPairingBalancedBefore,selectSessionMemory,systemHead} from './region.js';
import { resolveEffectiveCacheMaxCheckpoints, resolveEffectiveMinimumReductionRatio, resolvePreserveRecentQuota } from './config.js';
import { estimateHostHeuristicMessage, approxTokens, safeSessionRequestHeader } from './meter.js';
import { isProtectedReasoningBlock, isReasoningBlock } from './core/reference-input.js';
import {planContinuationMemory,residentConstraints} from './continuation.js';
import { collectProgressFacts, renderProgressFacts } from './progress-facts.js';
import { renderVerbatimUserMessages } from './validate.js';
import { CHECKPOINT_PREAMBLE, SUMMARY_TARGET_CHARS, detectLanguage } from './prompt.js';
import {traceStageSync} from './stage-trace.js';

// A checkpoint may carry a sibling clause from an already retired source.
// Every carrier must postdate the retirement before we can reuse the prefix.
function resolvePrefixLimit(session, prefix, firstIndex, selection) {
  const carriers = new Map();
  for (const [position, seq] of prefix.entries()) {
    const sources = selection.instructionSeqsByNode.get(seq);
    if (!sources) continue;
    const checkpoint = session.eventAt(seq)?.data?.source?.kind === 'compact-checkpoint';
    for (const source of sources) {
      if (!carriers.has(source)) carriers.set(source, []);
      carriers.get(source).push({ position, checkpoint, seq });
    }
  }
  let limit = Infinity;
  for (const decision of selection.decisions) {
    if (decision.reason !== 'cancelled' && decision.reason !== 'superseded') continue;
    for (const carrier of carriers.get(decision.seq) ?? []) {
      if (carrier.checkpoint && !selection.liveRetiredSeqs.has(decision.seq) &&
          Number.isSafeInteger(decision.by) && decision.by < carrier.seq) continue;
      if (carrier.position < firstIndex) return null;
      limit = Math.min(limit, carrier.position);
    }
  }
  return limit;
}

function estimateSummaryProseTokens(session, spanSeqs, policy) {
  const cap = Number.isFinite(policy?.maxTokens) && policy.maxTokens > 0 ? policy.maxTokens : 8192;
  let lang = policy?.language === 'zh' || policy?.language === 'en' ? policy.language : 'auto';
  if (lang === 'auto') {
    let sample = '';
    const step = Math.max(1, Math.floor(spanSeqs.length / 6));
    for (let i = 0; i < spanSeqs.length && sample.length < 1200; i += step) {
      const msg = session.deriveEventMessage?.(session.eventAt?.(spanSeqs[i]));
      const text = Array.isArray(msg?.content)
        ? msg.content.filter((b) => b?.type === 'text').map((b) => b.text).join(' ')
        : (typeof msg?.content === 'string' ? msg.content : '');
      if (text) sample += text.slice(0, 300);
    }
    lang = detectLanguage(sample);
  }
  if (lang === 'zh') {
    const cjkWeight =
      typeof policy?.summaryCjkTokensPerChar === 'number' && Number.isFinite(policy.summaryCjkTokensPerChar)
        ? policy.summaryCjkTokensPerChar
        : 0.75;
    return Math.min(cap, Math.max(1000, Math.ceil(SUMMARY_TARGET_CHARS * cjkWeight)));
  }
  return Math.min(cap, Math.max(750, Math.ceil((SUMMARY_TARGET_CHARS / 3.2) * 1.25)));
}

export function estimateDynamicCheckpointComponents(session, spanSeqs, policy, reportTokens, precomputedSelection = null, spec = null) {
  const cap = Number.isFinite(policy?.maxTokens) && policy.maxTokens > 0 ? policy.maxTokens : 8192;
  const estimatedProseTokens = Math.min(cap, estimateSummaryProseTokens(session, spanSeqs, policy) + 400);
  const preambleTokens = approxTokens(CHECKPOINT_PREAMBLE) + 120;
  const preserveQuota = resolvePreserveRecentQuota({ policy, spec });
  const {
    maxMessages: preserveMaxMessages,
    maxTokens: effectivePreserveTokens,
    maxSingleQuoteTokens,
    maxBytes: preserveMaxBytes,
    maxSingleQuoteBytes,
  } = preserveQuota;
  let preservedTokens = 0;
  let memSel = precomputedSelection;
  if (!memSel) {
    try {
      memSel = selectSessionMemory(session, spanSeqs, {
        maxMessages: preserveMaxMessages,
        maxTokens: effectivePreserveTokens,
        ...(policy?.archiveEnabled !== undefined ? { archiveEnabled: policy.archiveEnabled } : {}),
        ...(Number.isFinite(preserveMaxBytes) ? { maxBytes: preserveMaxBytes } : {}),
        ...(Number.isFinite(maxSingleQuoteTokens) ? { maxSingleQuoteTokens } : {}),
        ...(Number.isFinite(maxSingleQuoteBytes) ? { maxSingleQuoteBytes } : {}),
        approxTokens,
      });
    } catch {
      preservedTokens = effectivePreserveTokens;
    }
  }
  // The materialized section includes sequence labels, per-block fences and
  // separators. A fixed surcharge per quote misprices both short and multi-block spans.
  if (memSel?.preserved?.length || memSel?.excerpts?.length) preservedTokens = approxTokens(renderVerbatimUserMessages(memSel.preserved ?? [], { excerpts: memSel.excerpts }));
  let progressTokens = 0;
  try {
    const progressFacts = collectProgressFacts(session, spanSeqs);
    const progressText = progressFacts?.facts?.length ? renderProgressFacts(progressFacts) : '';
    progressTokens = progressText ? approxTokens(progressText) : 0;
  } catch {
    progressTokens = 120;
  }
  const deterministicRequiredTokens = preambleTokens + preservedTokens + progressTokens + (reportTokens || 0);
  // Optional tails (up to 24KiB file reinjection / disk-liveness notices) can be shed locally
  // against localCheckpointBudgetTokens, so mandatory floor stays deterministic-only.
  const optionalTailFloorTokens = 0;
  const expectedCheckpoint = estimatedProseTokens + deterministicRequiredTokens + optionalTailFloorTokens;
  return {
    expectedCheckpoint,
    estimatedProseTokens,
    deterministicRequiredTokens,
    optionalTailFloorTokens,
  };
}

export function estimateOpenTurnCheckpointMargin(policy, spec = null) {
  const cap = Number.isFinite(policy?.maxTokens) && policy.maxTokens > 0 ? policy.maxTokens : 8192;
  const effectivePreserve = resolvePreserveRecentQuota({ policy, spec }).maxTokens;
  const threshold = Number.isFinite(spec?.thresholdTokens) && spec.thresholdTokens > 0 ? spec.thresholdTokens : 24000;
  const proseEst = Math.min(cap, Math.max(1000, Math.min(2800, Math.floor(threshold * 0.12))));
  const preambleEst = approxTokens(CHECKPOINT_PREAMBLE) + 120;
  return proseEst + preambleEst + effectivePreserve;
}

export function listSurfaceCheckpointIndices(session) {
  const nodes = session?.surface?.nodes ?? [];
  const checkpoints = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const seq = nodes[index];
    if (session.eventAt?.(seq)?.data?.source?.kind === 'compact-checkpoint') {
      checkpoints.push({ seq, index });
    }
  }
  return checkpoints;
}

export function countSurfaceCheckpoints(session) {
  return listSurfaceCheckpointIndices(session).length;
}

const MIN_THRESHOLD_FOR_WEAK_PREFIX_GATE = 64_000;
const MIN_PRESERVABLE_PREFIX_FLOOR_TOKENS = 32_768;
const MIN_PRESERVABLE_PREFIX_RATIO = 0.25;
export const OFFICIAL_DEEPSEEK_PROVIDERS = new Set([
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

/**
 * Determine whether provider metadata unambiguously identifies an official
 * DeepSeek endpoint that strips prior-turn reasoning on wire replay.
 */
export function isOfficialDeepSeekProviderMetadata(providerRaw, headerProviderRaw, metaObjects = []) {
  const normProvider = typeof providerRaw === 'string' ? providerRaw.trim().toLowerCase() : '';
  if (!normProvider || !OFFICIAL_DEEPSEEK_PROVIDERS.has(normProvider)) return false;
  if (typeof headerProviderRaw === 'string' && headerProviderRaw.trim()) {
    if (!OFFICIAL_DEEPSEEK_PROVIDERS.has(headerProviderRaw.trim().toLowerCase())) return false;
  }
  for (const obj of metaObjects) {
    if (!obj || typeof obj !== 'object') continue;
    if (obj.requiresThinkingAsText === true || obj.requiresReasoningContentOnAssistantMessages === true) {
      return false;
    }
    if (
      (typeof obj.proxyTarget === 'string' && obj.proxyTarget.trim().length > 0) ||
      (typeof obj.via === 'string' && obj.via.trim().length > 0)
    ) {
      return false;
    }
    const urlCheck = isOfficialDeepSeekHostname(obj.baseURL ?? obj.baseUrl ?? obj.endpoint ?? obj.url);
    if (urlCheck === false) return false;
    const adapterHint = [obj.type, obj.adapter, obj.protocol].filter((v) => typeof v === 'string').join(' ');
    if (adapterHint && THIRD_PARTY_ADAPTER_HINTS_RE.test(adapterHint) && urlCheck !== true) {
      return false;
    }
  }
  return true;
}

/** Only an explicit route policy can override the conservative metadata check. */
export function resolveRouteStripsPriorTurnReasoning(policy, providerRaw, headerProviderRaw, metaObjects) {
  return typeof policy?.stripsPriorTurnReasoning === 'boolean'
    ? policy.stripsPriorTurnReasoning
    : isOfficialDeepSeekProviderMetadata(providerRaw, headerProviderRaw, metaObjects);
}

function resolvePriorReasoningStripped(session, spec, policy) {
  const headerCfg = safeSessionRequestHeader(session)?.config;
  const providerRaw =
    spec?.provider ??
    (typeof headerCfg?.provider === 'string' ? headerCfg.provider : undefined);
  return resolveRouteStripsPriorTurnReasoning(spec?.policy ?? policy, providerRaw, headerCfg?.provider, [
    headerCfg,
    headerCfg?.compat,
    headerCfg?.config,
  ]);
}

function hasUnsignedReasoningContent(message, event) {
  if (!message && !event) return false;
  if (message?.role !== 'assistant') return false;
  if (Array.isArray(message?.content)) {
    for (let i = 0; i < message.content.length; i += 1) {
      const block = message.content[i];
      if (isReasoningBlock(block) && !isProtectedReasoningBlock(block, message, i)) {
        return true;
      }
    }
  }
  const rc =
    (typeof message?.reasoningContent === 'string' && message.reasoningContent.length > 0 && message.reasoningContent) ||
    (typeof event?.data?.reasoningContent === 'string' && event.data.reasoningContent.length > 0 && event.data.reasoningContent) ||
    (typeof event?.data?.message?.reasoningContent === 'string' && event.data.message.reasoningContent.length > 0 && event.data.message.reasoningContent);
  return Boolean(rc) && !isProtectedReasoningBlock({ type: 'reasoning', reasoning: rc }, message, -1);
}

function resolvePreservedHeaderTokens(session, nodes, measurement) {
  // A usage delta can also include tools and calibration drift. Only count priced system content.
  const tokens = (measurement?.raw?.breakdown ?? measurement?.breakdown)?.systemTokens;
  if (!Number.isFinite(tokens) || tokens <= 0 || nodes.some(seq => systemHead(session, seq))) return 0;
  const system = safeSessionRequestHeader(session)?.system;
  return (typeof system === 'string' || Array.isArray(system)) && system.length > 0 ? tokens : 0;
}

/**
 * Compute how many prefix tokens will actually stay KV-cacheable when a new
 * `role: 'user'` checkpoint is inserted at `candidateIndex`. On routes that
 * strip prior reasoning, advancing wire `lastUserIdx` past an assistant message with
 * unsigned reasoning strips its `reasoning_content` and breaks the prefix there.
 */
export function computeEffectivePreservedPrefix(session, nodes, candidateIndex, tokensFn, priorReasoningStripped = false, measurement = null) {
  let effectivePrefixEnd = Math.max(0, Math.min(candidateIndex, nodes.length));
  let reasoningBreakSeq = null;
  if (priorReasoningStripped && effectivePrefixEnd > 0) {
    let prevLastUserIdx = -1;
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      const ev = session.eventAt?.(nodes[i]);
      const msg = ev ? session.deriveEventMessage?.(ev) : undefined;
      if (msg?.role === 'user') {
        prevLastUserIdx = i;
        break;
      }
    }
    if (effectivePrefixEnd > prevLastUserIdx) {
      for (let k = prevLastUserIdx + 1; k < effectivePrefixEnd; k += 1) {
        const ev = session.eventAt?.(nodes[k]);
        const msg = ev ? session.deriveEventMessage?.(ev) : undefined;
        if (hasUnsignedReasoningContent(msg, ev)) {
          effectivePrefixEnd = k;
          reasoningBreakSeq = nodes[k];
          break;
        }
      }
    }
  }
  let effectivePrefixTokens = resolvePreservedHeaderTokens(session, nodes, measurement);
  for (let i = 0; i < effectivePrefixEnd; i += 1) {
    effectivePrefixTokens += tokensFn(nodes[i]);
  }
  return { effectivePrefixTokens, effectivePrefixEnd, reasoningBreakSeq };
}

function buildMeasurementTokenFn(session, measurement) {
  const cost = new Map(measurement?.pricedBySeq ?? []);
  for (const item of measurement?.nodes ?? []) {
    if (typeof item === 'object' && Number.isFinite(item.tokens ?? item.heuristicTokens)) {
      cost.set(item.seq, item.tokens ?? item.heuristicTokens);
    }
  }
  return (seq) => cost.get(seq) ?? estimateHostHeuristicMessage(session.deriveEventMessage(session.eventAt(seq)));
}

function resolveMinPreservablePrefixTokens(totalTokens, spec, policy) {
  const floor = policy?.cacheMinPreservedPrefixTokens;
  if (Number.isInteger(floor) && floor >= 0) return floor;
  if (!spec || !Number.isFinite(spec.thresholdTokens) || spec.thresholdTokens < MIN_THRESHOLD_FOR_WEAK_PREFIX_GATE) {
    return 0;
  }
  const scaledFloor = Math.min(
    MIN_PRESERVABLE_PREFIX_FLOOR_TOKENS,
    Math.floor(spec.thresholdTokens * MIN_PRESERVABLE_PREFIX_RATIO),
  );
  return Math.max(scaledFloor, Math.floor(Math.max(0, totalTokens) * MIN_PRESERVABLE_PREFIX_RATIO));
}

export function selectCachePreservingRange(session, measurement, retainTokens, policy, targetTokens, {continuation=false, dynamicEstimate=false, spec=null, protectOpenTurn=true, maxEndExclusiveIdx, priorReasoningStripped, minPreservablePrefixTokens, onOutcome} = {}) {
  if(policy.cachePreservePrefix===false)return null;
  const nodes=session.surface?.nodes??[];
  const traceOutcome = {
    estimateMode: dynamicEstimate === true ? 'dynamic' : 'fixed',
  };
  let finalOutcome = null;
  const result = traceStageSync(
    'selectCachePreservingRange',
    { surfaceLen: nodes.length, continuation: Boolean(continuation), estimateMode: traceOutcome.estimateMode },
    () => {
      const maxCheckpoints = resolveEffectiveCacheMaxCheckpoints(policy, spec);
      const checkpoints = listSurfaceCheckpointIndices(session);
      if(!checkpoints.length){
        traceOutcome.reason = 'no-checkpoint';
        traceOutcome.checkpoints = 0;
        return null;
      }
      if(checkpoints.length>=maxCheckpoints){
        traceOutcome.reason = 'checkpoint-cap';
        traceOutcome.checkpoints = checkpoints.length;
        traceOutcome.limit = maxCheckpoints;
        return null;
      }
      const firstIndex=checkpoints.at(-1).index+1;
      const minimumReductionRatio = resolveEffectiveMinimumReductionRatio(policy, spec);
      const base=selectCompactableRange(session,measurement,retainTokens,{
        protectOpenTurn: protectOpenTurn === true && !continuation,
        minStartIdx: firstIndex,
        maxEndExclusiveIdx,
        currentTotalTokens: measurement?.totalTokens,
        targetTokens,
        minimumReductionRatio,
        estimatedCheckpointMargin: estimateOpenTurnCheckpointMargin(policy, spec),
      });
      if(!base){
        traceOutcome.reason = 'no-base-range';
        traceOutcome.checkpoints = checkpoints.length;
        return null;
      }
      const endIndex=nodes.indexOf(base.end);
      if(firstIndex>endIndex){
        traceOutcome.reason = 'no-post-checkpoint-span';
        return null;
      }
      const tokens = buildMeasurementTokenFn(session, measurement);
      const stripPriorReasoning =
        typeof priorReasoningStripped === 'boolean'
          ? priorReasoningStripped
          : resolvePriorReasoningStripped(session, spec, policy);
      const effectiveMinPrefix =
        Number.isFinite(minPreservablePrefixTokens) && minPreservablePrefixTokens >= 0
          ? minPreservablePrefixTokens
          : resolveMinPreservablePrefixTokens(measurement?.totalTokens ?? 0, spec, policy);
      const span = nodes.slice(firstIndex, endIndex + 1);
      const latestReport = collectWorkReport(session, span);
      const task = continuation ? collectDelegatedTask(session, span) : null;
      const taskIndex = task ? nodes.indexOf(task.seq, firstIndex) : -1;
      const delegatedTask = renderDelegatedTask(task);
      // This interval follows the LAST checkpoint, so any report is a direct
      // assistant event. It costs nothing when it remains in the untouched prefix.
      const reportIndex=latestReport?nodes.indexOf(latestReport.seq,firstIndex):-1;
      const reportTokens=latestReport?approxTokens(renderWorkReport(latestReport)):0;
      const useDynamic = dynamicEstimate === true && !continuation;
      const effectivePreserveTokens = resolvePreserveRecentQuota({ policy, spec }).maxTokens;
      const baseCheckpoint=(policy.maxTokens??8192)+effectivePreserveTokens;
      const dynamicCap = Number.isFinite(policy?.maxTokens) && policy.maxTokens > 0 ? policy.maxTokens : 8192;
      const minDynamicFloor = useDynamic ? Math.min(dynamicCap, estimateSummaryProseTokens(session, nodes.slice(firstIndex, endIndex + 1), policy) + 400) + approxTokens(CHECKPOINT_PREAMBLE) + 120 : baseCheckpoint;
      const savingNeeded = Math.max(policy.cacheMinSavingsTokens ?? 4096, Number.isFinite(targetTokens)
        ? measurement.totalTokens - targetTokens
        : measurement.totalTokens * minimumReductionRatio);
      if(!toolPairingBalancedBefore(session,nodes[firstIndex])){
        let postCheckpointAvailable = 0;
        for(let i=firstIndex;i<=endIndex;i++) postCheckpointAvailable += tokens(nodes[i]);
        const expected = useDynamic
          ? estimateDynamicCheckpointComponents(session, nodes.slice(firstIndex, endIndex + 1), policy, latestReport ? reportTokens : 0, null, spec).expectedCheckpoint
          : baseCheckpoint + (latestReport ? reportTokens : 0);
        traceOutcome.reason = 'unbalanced';
        traceOutcome.candidateTokens = Math.round(postCheckpointAvailable);
        traceOutcome.expectedCheckpointTokens = Math.round(expected);
        traceOutcome.savingNeededTokens = Math.round(savingNeeded);
        return null;
      }
      let selection;
      const globalSelection=()=>selection??=(selectSessionMemory(session,nodes,{maxMessages:Infinity,maxTokens:Infinity}));
      const requirements=continuation?new Map(residentConstraints(globalSelection().active,session).map(m=>[m.seq,m])):null;
      const included=[];
      let available=0,footprint=null,footprintDirty=true,latestAllowed=endIndex,conflictsChecked=false;
      let lastExpectedCheckpoint = useDynamic ? minDynamicFloor : baseCheckpoint;
      let lastDynamicMeta = null;
      let sawUnbalancedWithEnoughSaving = false;
      let sawInsufficientSaving = false;
      let sawRetiredTightened = false;
      for(let index=endIndex;index>=firstIndex;index--){
        available+=tokens(nodes[index]);
        if(requirements?.has(nodes[index])){included.push(requirements.get(nodes[index]));footprintDirty=true;}
        if (index === reportIndex || index === taskIndex) footprintDirty = true;
        const report=index<=reportIndex?latestReport:null;
        const currentReportTokens = report ? reportTokens : 0;
        let expectedCheckpoint= (useDynamic ? minDynamicFloor : baseCheckpoint) + currentReportTokens;
        if(index>latestAllowed){
          sawRetiredTightened = true;
          lastExpectedCheckpoint = expectedCheckpoint;
          continue;
        }
        if(available-expectedCheckpoint<savingNeeded){
          sawInsufficientSaving = true;
          lastExpectedCheckpoint = expectedCheckpoint;
          continue;
        }
        if(!toolPairingBalancedBefore(session,nodes[index])){
          sawUnbalancedWithEnoughSaving = true;
          lastExpectedCheckpoint = expectedCheckpoint;
          continue;
        }
        if(useDynamic){
          const dyn = estimateDynamicCheckpointComponents(session, nodes.slice(index, endIndex + 1), policy, currentReportTokens, null, spec);
          expectedCheckpoint = dyn.expectedCheckpoint;
          lastDynamicMeta = dyn;
          lastExpectedCheckpoint = expectedCheckpoint;
          if(available-expectedCheckpoint<savingNeeded){
            sawInsufficientSaving = true;
            continue;
          }
        } else {
          lastExpectedCheckpoint = expectedCheckpoint;
        }
        if(continuation){
          try{
            if (footprintDirty) {
              footprint = planContinuationMemory([...included].reverse(), policy, {
                workReport: report, delegatedTask: index <= taskIndex ? delegatedTask : '',
              });
              footprintDirty = false;
            }
            expectedCheckpoint=Math.max(expectedCheckpoint,footprint.reservedTokens);
            lastExpectedCheckpoint = expectedCheckpoint;
          }catch(error){
            // Earlier starts only add active source requirements (and possibly the
            // latest report), so an already oversized envelope cannot shrink again.
            if(error.code==='CONTINUATION_REQUIREMENTS_TOO_LARGE'){
              traceOutcome.reason = 'continuation-envelope';
              traceOutcome.candidateTokens = Math.round(available);
              traceOutcome.expectedCheckpointTokens = Math.round(expectedCheckpoint);
              traceOutcome.savingNeededTokens = Math.round(savingNeeded);
              return null;
            }
            throw error;
          }
          if(available-expectedCheckpoint<savingNeeded){
            sawInsufficientSaving = true;
            continue;
          }
        }
        if(!conflictsChecked){
          const limit = resolvePrefixLimit(session, nodes.slice(0, index), firstIndex, globalSelection());
          if (limit === null) {
            traceOutcome.reason = 'retired-prefix';
            traceOutcome.candidateTokens = Math.round(available);
            traceOutcome.expectedCheckpointTokens = Math.round(expectedCheckpoint);
            traceOutcome.savingNeededTokens = Math.round(savingNeeded);
            return null;
          }
          latestAllowed = Math.min(latestAllowed, limit);
          conflictsChecked=true;
          // A revision within new work only needs to include its old source; the
          // stable checkpoint can stay. Shrinking the prefix adds no new conflict.
          if(index>latestAllowed){
            sawRetiredTightened = true;
            continue;
          }
        }
        const prefixInfo = computeEffectivePreservedPrefix(session, nodes, index, tokens, stripPriorReasoning, measurement);
        traceOutcome.preservedPrefixTokens = Math.round(prefixInfo.effectivePrefixTokens);
        if (prefixInfo.reasoningBreakSeq !== null) {
          traceOutcome.reasoningBreakSeq = prefixInfo.reasoningBreakSeq;
        }
        if (effectiveMinPrefix > 0 && prefixInfo.effectivePrefixTokens < effectiveMinPrefix) {
          traceOutcome.reason = 'weak-prefix';
          traceOutcome.minPreservablePrefixTokens = Math.round(effectiveMinPrefix);
          traceOutcome.candidateTokens = Math.round(available);
          traceOutcome.expectedCheckpointTokens = Math.round(expectedCheckpoint);
          traceOutcome.savingNeededTokens = Math.round(savingNeeded);
          return null;
        }
        traceOutcome.outcome = 'selected';
        traceOutcome.candidateTokens = Math.round(available);
        traceOutcome.expectedCheckpointTokens = Math.round(expectedCheckpoint);
        traceOutcome.savingNeededTokens = Math.round(savingNeeded);
        if (lastDynamicMeta) {
          traceOutcome.estimatedProseTokens = lastDynamicMeta.estimatedProseTokens;
          traceOutcome.deterministicRequiredTokens = lastDynamicMeta.deterministicRequiredTokens;
          traceOutcome.optionalTailFloorTokens = lastDynamicMeta.optionalTailFloorTokens;
        }
        return {start:nodes[index],end:base.end};
      }
      if (useDynamic && !lastDynamicMeta) {
        const dyn = estimateDynamicCheckpointComponents(session, nodes.slice(firstIndex, endIndex + 1), policy, latestReport ? reportTokens : 0, null, spec);
        lastExpectedCheckpoint = dyn.expectedCheckpoint;
        lastDynamicMeta = dyn;
      }
      traceOutcome.reason = sawUnbalancedWithEnoughSaving
        ? 'unbalanced'
        : (sawRetiredTightened && !sawInsufficientSaving ? 'retired-prefix' : 'insufficient-saving');
      traceOutcome.candidateTokens = Math.round(available);
      traceOutcome.expectedCheckpointTokens = Math.round(lastExpectedCheckpoint);
      traceOutcome.savingNeededTokens = Math.round(savingNeeded);
      if (lastDynamicMeta) {
        traceOutcome.estimatedProseTokens = lastDynamicMeta.estimatedProseTokens;
        traceOutcome.deterministicRequiredTokens = lastDynamicMeta.deterministicRequiredTokens;
        traceOutcome.optionalTailFloorTokens = lastDynamicMeta.optionalTailFloorTokens;
      }
      return null;
    },
    (r) => {
      finalOutcome = { outcome: r ? 'selected' : 'miss', ...traceOutcome, ...(r ? { startSeq: r.start, endSeq: r.end } : {}) };
      return { ok: Boolean(r), ...traceOutcome, ...(r ? { startSeq: r.start, endSeq: r.end } : {}) };
    },
  );
  if (typeof onOutcome === 'function') {
    const fallbackOutcome = finalOutcome ?? { outcome: result ? 'selected' : 'miss', ...traceOutcome, ...(result ? { startSeq: result.start, endSeq: result.end } : {}) };
    try { onOutcome({ ...fallbackOutcome }); } catch { /* observer must never interrupt selection */ }
  }
  return result;
}

/**
 * Soft post-compaction target when the prefix cache is already being reset.
 * Aims back toward `retainTokens` + one checkpoint margin + buffer instead of
 * halting at the shallow `0.75x` threshold line with a bloated tail.
 */
export function computeBrokenHeadDeepClearTarget(session, measurement, retainTokens, policy, spec, targetTokens) {
  if (
    !spec ||
    !Number.isFinite(spec.thresholdTokens) ||
    spec.thresholdTokens < MIN_THRESHOLD_FOR_WEAK_PREFIX_GATE ||
    !Number.isFinite(retainTokens) ||
    retainTokens < 0 ||
    retainTokens >= spec.thresholdTokens
  ) {
    return null;
  }
  const nodes = session?.surface?.nodes ?? [];
  const tokens = buildMeasurementTokenFn(session, measurement);
  let surfaceSum = 0;
  let systemNodeTokens = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const cost = tokens(nodes[i]);
    surfaceSum += cost;
    if (i === 0 && systemHead(session, nodes[0])) systemNodeTokens = cost;
  }
  const totalTokens =
    Number.isFinite(measurement?.totalTokens) && measurement.totalTokens > 0
      ? measurement.totalTokens
      : surfaceSum;
  const fixedHeadTokens = systemNodeTokens + Math.max(0, totalTokens - surfaceSum);
  const checkpointMargin = estimateOpenTurnCheckpointMargin(policy, spec);
  const deepBuffer = Math.max(8192, Math.floor(retainTokens * 0.25));
  const shallowCap = Number.isFinite(targetTokens) ? targetTokens : spec.thresholdTokens - 1;
  return Math.min(shallowCap, Math.round(fixedHeadTokens + retainTokens + checkpointMargin + deepBuffer));
}

export const DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE = true;

/** Plan the first summary consistently. A failed dynamic attempt retries with a fixed estimate. */
export function resolveFirstAttemptDynamicEstimate(policy, override) {
  if (typeof override === 'boolean') return override;
  return typeof policy?._dynamicCheckpointEstimate === 'boolean'
    ? policy._dynamicCheckpointEstimate
    : DEFAULT_DYNAMIC_CHECKPOINT_ESTIMATE;
}

/**
 * Co-sourced selector shared by foreground auto-pressure and background JIT:
 * preserves strong prefixes when profitable, and otherwise plans a broken-head
 * deep clear down to `retainTokens` + checkpoint margin (relaxing `openTurn`
 * protection only when head is already broken and no parallel boundary applies).
 */
export function planPrefixOrDeepClearRange({
  session,
  measurement,
  retainTokens,
  policy,
  spec = null,
  targetTokens,
  dynamicEstimate = false,
  protectOpenTurn = true,
  alignToCompletedAssistantBoundary = true,
  maxEndExclusiveIdx,
  allowOpenTurnDeepClear = true,
  priorReasoningStripped,
} = {}) {
  let cacheOutcome = null;
  const cacheRange = selectCachePreservingRange(session, measurement, retainTokens, policy, targetTokens, {
    dynamicEstimate,
    spec,
    protectOpenTurn,
    maxEndExclusiveIdx,
    priorReasoningStripped,
    onOutcome: (outcome) => {
      cacheOutcome = outcome;
    },
  });
  if (cacheRange) {
    return {
      range: cacheRange,
      mode: 'cache-preserve',
      cacheRangeSelected: true,
      deepClearActive: false,
      deepClearTargetTokens: null,
      openTurnRelaxedForDeepClear: false,
      cacheOutcome,
    };
  }
  const deepClearTargetTokens = computeBrokenHeadDeepClearTarget(session, measurement, retainTokens, policy, spec, targetTokens);
  const deepClearActive =
    Number.isFinite(deepClearTargetTokens) &&
    (!Number.isFinite(targetTokens) || deepClearTargetTokens < targetTokens);
  const openProtectedRange = selectCompactableRange(session, measurement, retainTokens, {
    alignToCompletedAssistantBoundary,
    maxEndExclusiveIdx,
    ...(protectOpenTurn
      ? {
          protectOpenTurn: true,
          currentTotalTokens: measurement?.totalTokens,
          targetTokens,
          minimumReductionRatio: resolveEffectiveMinimumReductionRatio(policy, spec),
          estimatedCheckpointMargin: estimateOpenTurnCheckpointMargin(policy, spec),
        }
      : {}),
  });
  let range = openProtectedRange;
  let openTurnRelaxedForDeepClear = false;
  if (allowOpenTurnDeepClear && deepClearActive && protectOpenTurn && maxEndExclusiveIdx === undefined) {
    const unprotectedRange = selectCompactableRange(session, measurement, retainTokens, {
      alignToCompletedAssistantBoundary,
    });
    const nodes = session?.surface?.nodes ?? [];
    const extendsPastProtected =
      Boolean(unprotectedRange) &&
      (!openProtectedRange || nodes.indexOf(unprotectedRange.end) > nodes.indexOf(openProtectedRange.end));
    if (extendsPastProtected) {
      let protectedSpanTokens = 0;
      if (openProtectedRange) {
        const tokens = buildMeasurementTokenFn(session, measurement);
        const startIdx = nodes.indexOf(openProtectedRange.start);
        const endIdx = nodes.indexOf(openProtectedRange.end);
        for (let i = startIdx; startIdx >= 0 && i <= endIdx; i += 1) {
          protectedSpanTokens += tokens(nodes[i]);
        }
      }
      const estimatedAfterProtected =
        (measurement?.totalTokens ?? 0) - protectedSpanTokens + estimateOpenTurnCheckpointMargin(policy, spec);
      if (estimatedAfterProtected > deepClearTargetTokens) {
        range = unprotectedRange;
        openTurnRelaxedForDeepClear = true;
      }
    }
  }
  return {
    range,
    mode: deepClearActive ? 'broken-head-deep-clear' : 'full-prefix',
    cacheRangeSelected: false,
    deepClearActive,
    deepClearTargetTokens: deepClearActive ? deepClearTargetTokens : null,
    openTurnRelaxedForDeepClear,
    cacheOutcome,
  };
}
