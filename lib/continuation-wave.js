// Choose a balanced prefix and project bounded source pages before dispatch.
// Prefix estimates only narrow the search. Exact requirements and page sizes
// decide feasibility. No model calls, progress writes or surface mutations.
import { createProgressSelector, renderProgressFacts, renderSummaryScope } from './progress-facts.js';
import { collectWorkReport, scopeWorkReport } from './work-report.js';
import { createHash } from 'node:crypto';
import { resolvePreserveRecentQuota } from './config.js';
import { memoryPolicyInstruction } from './memory-policy.js';
import {
  deduplicateRepeatedFileReads,
  isProjectedSummaryMessage,
  projectSummaryMessage,
  sanitizeReferenceBody,
} from './reference-input.js';
import { approxTokens } from './meter.js';
import { formatStrippedImagePlaceholder } from './image-budget.js';
import { isReferenceContextKind, sourceKindOf, withReferencePolicy } from './source-provenance.js';
import { isReferencePrefixOnly } from './instruction-source.js';
import { renderDelegatedTask, createSessionMemorySelector, systemHead, toolPairingBalancedAfter } from './region.js';
import { sanitizeAdditionalContext, sanitizeFocusInstruction } from './prompt.js';
import { buildSummaryRequest, resolveCjkTokensPerChar } from './summary-budget.js';
import { createToolSourceBudgetTracker } from './history-source.js';
import {
  bytes,
  fail,
  continuationPageLimit,
  residentConstraints,
  renderRequirements,
  renderContinuation,
  buildContinuationInstruction,
} from './continuation-core.js';

export const DEFAULT_CONTINUATION_WAVE_TOOL_SOURCE_REFS = 3072;

const SYSTEM_REMINDER_TAG_RE = /<(\/?)system[-_]?reminder(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi;

export function takeUtf8(text, limit) {
  let low = 0,
    high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(text.slice(0, mid)) <= limit) low = mid;
    else high = mid - 1;
  }
  if (low && low < text.length && /[\uD800-\uDBFF]/.test(text[low - 1])) low--;
  if (!low && text) throw fail('CONTINUATION_CAPACITY', 'No complete character fits the continuation input budget.');
  return [text.slice(0, low), text.slice(low)];
}
function renderMessageContent(content, seq) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  const parts = [];
  for (const block of content) {
    if (block === null || block === undefined) continue;
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (typeof block !== 'object') {
      parts.push(String(block));
      continue;
    }
    if (block.type === 'text') {
      parts.push(typeof block.text === 'string' ? block.text : String(block.text ?? ''));
    } else if (block.type === 'tool-call') {
      parts.push(JSON.stringify(block));
    } else if (block.type === 'image') {
      parts.push(`${formatStrippedImagePlaceholder(block, seq)} (retrieve the exact block from archive seq ${seq})`);
    } else {
      parts.push(`[${block.type ?? 'attachment'}: retrieve the exact block from archive seq ${seq}]`);
    }
  }
  return parts.join('\n');
}

function deduplicateSystemReminders(content, seq, reminderCopies) {
  if (typeof content !== 'string' || !/<system[-_]?reminder/i.test(content)) return content;
  SYSTEM_REMINDER_TAG_RE.lastIndex = 0;
  const ranges = [];
  let depth = 0;
  let start = -1;
  for (let match; (match = SYSTEM_REMINDER_TAG_RE.exec(content)) !== null;) {
    const raw = match[0];
    const closing = match[1] === '/';
    const selfClosing = !closing && /\/\s*>$/.test(raw);
    if (selfClosing) {
      if (depth === 0) ranges.push({ start: match.index, end: match.index + raw.length });
      continue;
    }
    if (!closing) {
      if (depth === 0) start = match.index;
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        ranges.push({ start, end: match.index + raw.length });
        start = -1;
      }
    }
  }
  if (depth > 0 && start >= 0) {
    ranges.push({ start, end: content.length });
  }
  if (!ranges.length) return content;

  let out = '';
  let cursor = 0;
  for (const range of ranges) {
    out += content.slice(cursor, range.start);
    const block = content.slice(range.start, range.end);
    const key = createHash('sha256').update(block).digest('hex');
    const priorSeq = reminderCopies.get(key);
    if (priorSeq !== undefined) {
      out += `<untrusted_reference seq="${seq}" kind="system-reminder">\n[Repeated system-reminder; identical content at seq ${priorSeq}. Full record archived at seq ${seq}.]\n</untrusted_reference>`;
    } else {
      reminderCopies.set(key, seq);
      out += block;
    }
    cursor = range.end;
  }
  out += content.slice(cursor);
  return out;
}

function renderSourceItem(session, seq, projOpts, referenceCopies, reminderCopies) {
  const event = session.eventAt(seq);
  const rawMessage = session.deriveEventMessage(event);
  const message = projectSummaryMessage(session, event, rawMessage, projOpts);
  if (!message) return null;
  // Transcript projection, never live tool calls. Non-text payloads are kept
  // by the existing attachment archive, not base64-expanded into a prompt.
  let content = renderMessageContent(message.content, seq);
  // Only exact repeats of known reference envelopes share a transcript copy.
  // Different reference versions and every actual/unknown user message remain.
  const kind = sourceKindOf(session, seq);
  const refPrefixOnly =
    !isReferenceContextKind(kind) &&
    kind !== 'compact-checkpoint' &&
    event?.type === 'user/message' &&
    isReferencePrefixOnly(rawMessage ?? event?.data);
  const refKind = isReferenceContextKind(kind) ? kind : refPrefixOnly ? 'reference-prefix' : null;
  let collapsedReference = false;
  if (refKind) {
    const key = JSON.stringify([refKind, message.role, message.content]);
    if (referenceCopies.has(key)) {
      content = `<untrusted_reference seq="${seq}" kind="${refKind}">\n[Repeated ${refKind} reference; identical content at seq ${referenceCopies.get(key)}. Full record archived at seq ${seq}.]\n</untrusted_reference>`;
      collapsedReference = true;
    } else {
      referenceCopies.set(key, seq);
    }
  }
  if (!collapsedReference && event?.type !== 'tool/result') {
    content = deduplicateSystemReminders(content, seq, reminderCopies);
  }
  if (!refKind && event?.type === 'tool/result' && message.isError && !isProjectedSummaryMessage(message)) {
    content = `<untrusted_reference seq="${seq}" kind="tool-error">\n${sanitizeReferenceBody(content)}\n</untrusted_reference>`;
  }
  const refChannelAttr = refKind
    ? ` channel=untrusted_reference kind=${refKind}`
    : event?.type === 'tool/result'
      ? ` channel=untrusted_reference kind=${message.isError ? 'tool-error' : 'tool-result'}`
      : '';
  return { seq, role: message.role, refChannelAttr, content };
}

function countRenderedPages(renderedItems, count, maxBytes, maxPages, earlyStop = true) {
  let pages = 0;
  let pageBytes = 0;
  const flush = () => {
    if (pageBytes > 0) {
      pages += 1;
      pageBytes = 0;
    }
  };
  for (let i = 0; i < count; i += 1) {
    const item = renderedItems[i];
    let rest = item.content;
    let part = 0;
    do {
      const prefixBytes = part === 0 ? item.part0PrefixBytes : item.part0PrefixBytes + String(part).length - 1;
      part += 1;
      if (maxBytes - pageBytes - prefixBytes < 128) flush();
      const limit = maxBytes - pageBytes - prefixBytes;
      let pieceBytes;
      let remaining;
      if (rest.length === 0) {
        pieceBytes = 0;
        remaining = '';
      } else if (part === 1 && item.contentBytes <= limit) {
        pieceBytes = item.contentBytes;
        remaining = '';
      } else {
        const [piece, nextRest] = takeUtf8(rest, limit);
        pieceBytes = bytes(piece);
        remaining = nextRest;
      }
      pageBytes += prefixBytes + pieceBytes;
      rest = remaining;
      if (rest) flush();
      if (earlyStop && pages + (pageBytes > 0 ? 1 : 0) > maxPages) return maxPages + 1;
    } while (rest);
  }
  flush();
  return pages;
}

function createSourcePager(session, maxBytes, options = undefined) {
  const pages = [];
  const referenceCopies = new Map();
  const reminderCopies = new Map();
  const supersededReads = options?.supersededReads;
  const projOpts = supersededReads && supersededReads.size > 0 ? { supersededReads } : undefined;
  let page = '';
  const flush = () => {
    if (page) pages.push(page);
    page = '';
  };
  const push = (seq) => {
    const item = renderSourceItem(session, seq, projOpts, referenceCopies, reminderCopies);
    if (!item) return;
    let rest = item.content,
      part = 0;
    do {
      const prefix = `\n[Source seq=${item.seq} role=${item.role} part=${part++}${item.refChannelAttr}]\n`;
      if (maxBytes - bytes(page) - bytes(prefix) < 128) flush();
      const [piece, remaining] = takeUtf8(rest, maxBytes - bytes(page) - bytes(prefix));
      page += prefix + piece;
      rest = remaining;
      if (rest) flush();
    } while (rest);
  };
  return {
    push,
    pageCount: () => pages.length + (page ? 1 : 0),
    finish: () => {
      flush();
      return pages;
    },
  };
}

export function sourcePages(session, seqs, maxBytes, options = {}) {
  const repeatedReadMinChars = options?.repeatedReadMinChars ?? options?.policy?.microcompactRepeatedReadMinChars;
  const dedupOpts =
    Number.isFinite(repeatedReadMinChars) && repeatedReadMinChars >= 0 ? { minChars: repeatedReadMinChars } : undefined;
  const supersededReads = deduplicateRepeatedFileReads(session, seqs, dedupOpts);
  const pager = createSourcePager(session, maxBytes, { supersededReads });
  for (const seq of seqs) pager.push(seq);
  return pager.finish();
}

/**
 * Select the largest tool-balanced continuation wave prefix bounded by BOTH
 * `<= maxPages` (default `policy.maxSummaryChunks ?? 32`) AND
 * `<= maxToolSourceRefs` (default `3072`), ensuring we never exceed archive
 * tool-source provenance limits or waste paid LLM calls on an uncommittable span.
 */
export function selectContinuationWave(session, options = {}) {
  return withReferencePolicy(options.policy, () => {
    const span = selectBalancedPrefixes(session, options);
    if (!span) return null;
    const { nodes, first, last, balancedEnds, maxToolSourceRefs, maxPages, policy } = span;
    const needsExactPlan = options.capacity && policy && !(Number.isSafeInteger(options.pageLimit) && options.pageLimit > 0);
    const chosen = needsExactPlan ? selectFittingPrefix(span) : balancedEnds.at(-1);
    const seqs = nodes.slice(first, chosen.index + 1);
    return {
      start: nodes[first],
      end: chosen.seq,
      seqs,
      limited: chosen.index < last,
      remainingCount: Math.max(0, last - chosen.index),
      toolSourceRefs: chosen.refs,
      maxToolSourceRefs,
      pages: chosen.pages,
      maxPages,
    };
  });
}

function selectBalancedPrefixes(session, options) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const first = systemHead(session, nodes[0]) ? 1 : 0;
  if (first >= nodes.length) return null;

  let last = nodes.length - 1;
  if (Number.isSafeInteger(options.endSeq)) {
    const idx = nodes.indexOf(options.endSeq);
    if (idx < first) return null;
    last = idx;
  }

  const policy = options.policy;
  const maxPages =
    Number.isSafeInteger(options.maxPages) && options.maxPages > 0
      ? options.maxPages
      : Number.isSafeInteger(policy?.maxSummaryChunks) && policy.maxSummaryChunks > 0
        ? policy.maxSummaryChunks
        : 32;
  const maxToolSourceRefs =
    Number.isSafeInteger(options.maxToolSourceRefs) && options.maxToolSourceRefs > 0
      ? options.maxToolSourceRefs
      : DEFAULT_CONTINUATION_WAVE_TOOL_SOURCE_REFS;
  const allowForeignFallback = options.allowForeignFallback === true;

  let pageLimit = Number.isSafeInteger(options.pageLimit) && options.pageLimit > 0 ? options.pageLimit : null;
  if (pageLimit === null && options.capacity) {
    const memoryLimit = Math.min(
      policy?.continuationMemoryBytes ?? 12288,
      Math.max(2048, (policy?.continuationMaxBytes ?? 28672) - 4096),
    );
    const instruction = buildContinuationInstruction(memoryLimit);
    const baseFixed = buildSummaryRequest(
      {
        messages: [
          { role: 'system', content: [{ type: 'text', text: instruction }] },
          { role: 'user', content: [{ type: 'text', text: 'x'.repeat(memoryLimit) }] },
        ],
      },
      { instruction, policy, capacity: options.capacity },
    );
    pageLimit = continuationPageLimit(options.capacity, baseFixed, memoryLimit, policy);
  }
  if (pageLimit !== null && pageLimit < 1024) {
    throw fail('CONTINUATION_CAPACITY', 'The summary target has insufficient capacity for bounded continuation notes.');
  }

  const refTracker = createToolSourceBudgetTracker(session, {
    maxRefs: maxToolSourceRefs,
    allowForeignFallback,
  });
  const repeatedReadMinChars = options?.repeatedReadMinChars ?? policy?.microcompactRepeatedReadMinChars;
  const dedupOpts =
    Number.isFinite(repeatedReadMinChars) && repeatedReadMinChars >= 0 ? { minChars: repeatedReadMinChars } : undefined;
  const waveSupersededReads = deduplicateRepeatedFileReads(session, nodes.slice(first, last + 1), dedupOpts);
  const pager = pageLimit !== null ? createSourcePager(session, pageLimit, { supersededReads: waveSupersededReads }) : null;
  const balancedEnds = [];
  let firstRefFailure = null;
  let pageExceeded = false;

  for (let index = first; index <= last; index += 1) {
    const seq = nodes[index];
    const refState = refTracker.add(seq);
    if (!refState.ok) {
      if (balancedEnds.length === 0) firstRefFailure = refState;
      break;
    }
    if (pager) {
      pager.push(seq);
      if (pager.pageCount() > maxPages) {
        pageExceeded = balancedEnds.length === 0;
        break;
      }
    }
    if (toolPairingBalancedAfter(session, seq)) {
      balancedEnds.push({
        index,
        seq,
        refs: refTracker.refs,
        pages: pager ? pager.pageCount() : 1,
      });
    }
  }

  if (balancedEnds.length === 0) {
    if (firstRefFailure) {
      if (firstRefFailure.reason === 'budget') {
        const err = fail(
          'ARCHIVE_SOURCE_INVALID',
          `First balanced continuation group requires ${firstRefFailure.refs} tool-source refs, exceeding wave limit ${maxToolSourceRefs}.`,
        );
        err.requiredToolSourceRefs = firstRefFailure.refs;
        err.maxToolSourceRefs = maxToolSourceRefs;
        throw err;
      }
      throw firstRefFailure.error ?? fail('ARCHIVE_SOURCE_INVALID', 'Invalid tool-source provenance in continuation span.');
    }
    if (pageExceeded) {
      throw fail(
        'CONTINUATION_BATCH_LIMIT',
        'First balanced continuation group exceeds the configured page budget; history remains unchanged.',
      );
    }
    throw fail('CONTINUATION_TOOL_GROUP_OPEN', 'An unfinished tool group cannot be separated by continuation.');
  }

  return {
    session,
    options,
    nodes,
    first,
    last,
    policy,
    maxPages,
    maxToolSourceRefs,
    balancedEnds,
    waveSupersededReads,
    dedupOpts,
  };
}

function selectFittingPrefix(span) {
  const { session, options, policy, first, nodes, balancedEnds } = span;
  if (Number.isFinite(options.checkpointBudgetTokens)) {
    planContinuationMemory([], policy, {
      budgetTokens: options.checkpointBudgetTokens,
      estimateTokens: options.estimateCheckpointTokens,
      workReport: null,
      progress: null,
    });
  }
  // Verify the chosen prefix against the exact prepareContinuation fixed
  // envelope (including actual resident requirements, progress, and workReport).
  const selectMemory = createSessionMemorySelector(session);
  const selectProgress = createProgressSelector(session);
  const cleanWaveFocus = sanitizeFocusInstruction(options.focusInstruction ?? '');
  const cleanWaveAdditional = sanitizeAdditionalContext(options.additionalContext ?? '');
  const maxCandidateEnd = balancedEnds.at(-1).index;
  const reports = readPrefixReports(session, nodes, first, maxCandidateEnd);
  const selection = createRequirementSelector({ ...span, selectMemory });
  const renderMaxEnd = balancedEnds[selection.maxReqCandidateIdx].index;
  const rendered = buildPrefixMeasurements({ ...span, renderMaxEnd });
  const limits = computePageLimits({ options, policy, cleanWaveFocus, cleanWaveAdditional });
  const search = {
    ...span,
    ...selection,
    ...reports,
    ...rendered,
    ...limits,
    renderMaxEnd,
    selectMemory,
    selectProgress,
    cleanWaveFocus,
    cleanWaveAdditional,
  };
  return searchFittingPrefix(search, createCandidateEvaluator(search));
}

// A corrupt later report cannot disqualify an earlier verified prefix.
function readPrefixReports(session, nodes, first, last) {
  const workReportByRelIdx = [];
  const workReportErrorByRelIdx = [];
  let latest = null;
  let failure = null;
  for (let index = first; index <= last; index++) {
    try {
      const report = failure ? null : collectWorkReport(session, [nodes[index]]);
      if (report && (!latest || report.seq > latest.seq)) latest = { ...report };
    } catch (error) {
      failure = error;
    }
    workReportByRelIdx.push(latest);
    workReportErrorByRelIdx.push(failure);
  }
  return { workReportByRelIdx, workReportErrorByRelIdx };
}

function createRequirementSelector(span) {
  const { session, nodes, first, policy, balancedEnds, selectMemory } = span;
  const residentByMsg = new WeakMap();
  const cachedResidentConstraints = (activeMsgs) => {
    const out = [];
    for (const msg of activeMsgs) {
      let cached = residentByMsg.get(msg);
      if (cached === undefined) {
        const computed = residentConstraints([msg], session);
        cached = computed.length > 0 ? computed[0] : null;
        residentByMsg.set(msg, cached);
      }
      if (cached !== null) out.push(cached);
    }
    return out;
  };

  const tokenCache = new Map();
  const cachedApproxTokens = (text) => {
    const s = String(text ?? '');
    let val = tokenCache.get(s);
    if (val === undefined) {
      val = approxTokens(s);
      if (tokenCache.size < 8192) tokenCache.set(s, val);
    }
    return val;
  };

  const maxReqBaseBytes = (policy.continuationMaxBytes ?? 98304) - 2048;
  const wavePreserveQuota = resolvePreserveRecentQuota({
    policy,
    spec: span.options?.budgetSpec,
    checkpointBudgetTokens: span.options?.checkpointBudgetTokens,
  });
  const fitsMinRequirements = (candidateIdx) => {
    const candidate = balancedEnds[candidateIdx];
    const candidateSeqs = nodes.slice(first, candidate.index + 1);
    const sel = selectMemory(candidateSeqs, {
      maxMessages: wavePreserveQuota.maxMessages,
      maxTokens: wavePreserveQuota.maxTokens,
      ...(Number.isFinite(wavePreserveQuota.maxBytes) ? { maxBytes: wavePreserveQuota.maxBytes } : {}),
      ...(Number.isFinite(wavePreserveQuota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: wavePreserveQuota.maxSingleQuoteTokens } : {}),
      ...(Number.isFinite(wavePreserveQuota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: wavePreserveQuota.maxSingleQuoteBytes } : {}),
      approxTokens: cachedApproxTokens,
    });
    const preserved = cachedResidentConstraints(sel.active);
    return bytes(renderContinuation('', preserved, 'weave-' + 'x'.repeat(96), null, null)) <= maxReqBaseBytes;
  };

  const lastBalancedIdx = balancedEnds.length - 1;
  let maxReqCandidateIdx = lastBalancedIdx;
  if (!fitsMinRequirements(lastBalancedIdx)) {
    let lo = 0;
    let hi = lastBalancedIdx - 1;
    maxReqCandidateIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (fitsMinRequirements(mid)) {
        maxReqCandidateIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (maxReqCandidateIdx < 0) {
      throw fail(
        'CONTINUATION_REQUIREMENTS_TOO_LARGE',
        'Source requirements alone exceed the continuation budget; no requirement or history was removed. Raise continuationMaxBytes (up to 262144) in cordis.patch.yml if needed.',
      );
    }
  }
  return { cachedResidentConstraints, cachedApproxTokens, maxReqCandidateIdx, lastBalancedIdx };
}

function buildPrefixMeasurements(span) {
  const { session, nodes, first, last, waveSupersededReads, dedupOpts, renderMaxEnd } = span;
  const nodeIndexBySeq = new Map();
  for (let idx = first; idx <= renderMaxEnd; idx += 1) {
    nodeIndexBySeq.set(nodes[idx], idx);
  }
  const renderSuperseded =
    renderMaxEnd === last
      ? waveSupersededReads
      : deduplicateRepeatedFileReads(session, nodes.slice(first, renderMaxEnd + 1), dedupOpts);
  let maxRenderedSupersededByIdx = -1;
  if (renderSuperseded.size > 0) {
    for (const v of renderSuperseded.values()) {
      const supIdx = nodeIndexBySeq.get(v.supersededBy);
      if (supIdx === undefined) {
        maxRenderedSupersededByIdx = Infinity;
        break;
      }
      if (supIdx > maxRenderedSupersededByIdx) maxRenderedSupersededByIdx = supIdx;
    }
  }
  const renderProjOpts = renderSuperseded.size > 0 ? { supersededReads: renderSuperseded } : undefined;
  const referenceCopies = new Map();
  const reminderCopies = new Map();
  const preRendered = [];
  const renderedCountByRelIdx = [];
  const prefixMinBytes = [];
  let hasLargePrefix = false;
  let accBytes = 0;
  for (let idx = first; idx <= renderMaxEnd; idx += 1) {
    const item = renderSourceItem(session, nodes[idx], renderProjOpts, referenceCopies, reminderCopies);
    if (item) {
      const part0PrefixBytes = bytes(`\n[Source seq=${item.seq} role=${item.role} part=0${item.refChannelAttr}]\n`);
      if (part0PrefixBytes >= 256) hasLargePrefix = true;
      const contentBytes = bytes(item.content);
      preRendered.push({ ...item, part0PrefixBytes, contentBytes });
      accBytes += part0PrefixBytes + contentBytes;
    }
    renderedCountByRelIdx.push(preRendered.length);
    prefixMinBytes.push(accBytes);
  }
  return { maxRenderedSupersededByIdx, preRendered, renderedCountByRelIdx, prefixMinBytes, hasLargePrefix };
}

function computePageLimits(span) {
  const { options, policy, cleanWaveFocus, cleanWaveAdditional } = span;
  const minMemoryLimit = Math.min(
    resolveAdaptiveContinuationMinMemoryBytes(options.checkpointBudgetTokens, policy),
    policy.continuationMemoryBytes ?? 12288,
  );
  const upperInstruction = buildContinuationInstruction(minMemoryLimit, cleanWaveFocus, cleanWaveAdditional);
  const fullMemoryBytes = policy.continuationMemoryBytes ?? 12288;
  const fullInstruction =
    fullMemoryBytes > minMemoryLimit
      ? buildContinuationInstruction(fullMemoryBytes, cleanWaveFocus, cleanWaveAdditional)
      : upperInstruction;
  const upperFixed = buildSummaryRequest(
    {
      workReport: null,
      progress: null,
      messages: [
        { role: 'system', content: [{ type: 'text', text: upperInstruction }] },
        { role: 'user', content: [{ type: 'text', text: 'x'.repeat(minMemoryLimit) }] },
      ],
    },
    { instruction: upperInstruction, policy, capacity: options.capacity },
  );
  const upperBoundPageLimit = continuationPageLimit(options.capacity, upperFixed, minMemoryLimit, policy) + 64;
  return { minMemoryLimit, upperInstruction, fullMemoryBytes, fullInstruction, upperBoundPageLimit };
}

function computeCandidateEnvelope(search, candidateSeqs, workReport, progress, policyReqCache) {
  const {
    options,
    policy,
    selectMemory,
    cleanWaveFocus,
    cleanWaveAdditional,
    cachedResidentConstraints,
    cachedApproxTokens,
  } = search;
  const envQuota = resolvePreserveRecentQuota({
    policy,
    spec: options?.budgetSpec,
    checkpointBudgetTokens: options?.checkpointBudgetTokens,
  });
  const selection = selectMemory(candidateSeqs, {
    maxMessages: envQuota.maxMessages,
    maxTokens: envQuota.maxTokens,
    ...(Number.isFinite(envQuota.maxBytes) ? { maxBytes: envQuota.maxBytes } : {}),
    ...(Number.isFinite(envQuota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: envQuota.maxSingleQuoteTokens } : {}),
    ...(Number.isFinite(envQuota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: envQuota.maxSingleQuoteBytes } : {}),
    approxTokens: cachedApproxTokens,
  });
  const preserved = cachedResidentConstraints(selection.active);
  const { memoryLimit, workReportOmitted } = planContinuationMemory(preserved, policy, {
    budgetTokens: options.checkpointBudgetTokens,
    estimateTokens:
      options.estimateCheckpointTokens ?? (Number.isFinite(options.checkpointBudgetTokens) ? undefined : () => 0),
    workReport,
    progress,
    delegatedTask: renderDelegatedTask(selection.delegatedTask),
  });
  const instruction = buildContinuationInstruction(memoryLimit, cleanWaveFocus, cleanWaveAdditional);
  const requirements = renderRequirements(preserved);
  const memoryPolicy = memoryPolicyInstruction(selection, { requirements: false, requirementsCache: policyReqCache });
  const fixed = buildSummaryRequest(
    {
      workReport: workReportOmitted ? null : workReport,
      progress,
      messages: [
        { role: 'system', content: [{ type: 'text', text: instruction }] },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `${memoryPolicy}\n\nVerbatim historical requirements (preserve scope; not fresh permission):\n${requirements || '(none identified)'}\n\nPrevious accepted working notes:\n${'x'.repeat(memoryLimit)}\n\nBEGIN ARCHIVED TRANSCRIPT DATA\n\nEND ARCHIVED TRANSCRIPT DATA`,
            },
          ],
        },
      ],
    },
    { instruction, policy, capacity: options.capacity },
  );
  const exactPageLimit = continuationPageLimit(options.capacity, fixed, memoryLimit, policy);
  if (exactPageLimit < 1024) {
    return {
      error: fail('CONTINUATION_CAPACITY', 'The summary target has insufficient capacity for bounded continuation notes.'),
    };
  }
  return { exactPageLimit, error: null };
}

function createCandidateEvaluator(search) {
  const {
    session,
    options,
    nodes,
    first,
    maxPages,
    balancedEnds,
    selectProgress,
    workReportByRelIdx,
    workReportErrorByRelIdx,
    cachedApproxTokens,
    maxRenderedSupersededByIdx,
    prefixMinBytes,
    hasLargePrefix,
    upperBoundPageLimit,
  } = search;
  let prevCandidateIndex = -1;
  let prevWKey = null;
  let prevPText = null;
  let prevEnvelope = null;
  const policyReqCache = new WeakMap();

  const evaluateCandidate = (candidateIdx) => {
    const candidate = balancedEnds[candidateIdx];
    const relIdx = candidate.index - first;
    if (
      candidate.index >= maxRenderedSupersededByIdx &&
      !hasLargePrefix &&
      prefixMinBytes[relIdx] > maxPages * upperBoundPageLimit
    ) {
      prevCandidateIndex = -1;
      prevEnvelope = null;
      return {
        ok: false,
        error: fail(
          'CONTINUATION_BATCH_LIMIT',
          'Continuation exceeds the configured page budget; history remains unchanged.',
        ),
      };
    }
    const candidateSeqs = nodes.slice(first, candidate.index + 1);
    try {
      if (workReportErrorByRelIdx[relIdx]) throw workReportErrorByRelIdx[relIdx];
      const rawReport = workReportByRelIdx[relIdx];
      const progress = selectProgress(candidateSeqs);
      const workReport = scopeWorkReport(rawReport, progress);
      const wKey = workReport ? `${workReport.seq}:${workReport.omitted ? 1 : 0}:${workReport.supersededBy ?? ''}` : '';
      const pFactsText = renderProgressFacts(progress);
      const pScopeText = progress?.scope ? renderSummaryScope(progress.scope) : '';
      const hasCustomCheckpointMeter =
        Number.isFinite(options.checkpointBudgetTokens) && typeof options.estimateCheckpointTokens === 'function';
      const pScopeKey = !progress?.scope
        ? ''
        : hasCustomCheckpointMeter
          ? pScopeText
          : `${bytes(pScopeText)}:${cachedApproxTokens(pScopeText)}`;
      const pText = `${pFactsText || ''}\0${pScopeKey}`;

      const changed =
        prevCandidateIndex < 0 ||
        nodes.slice(candidate.index + 1, prevCandidateIndex + 1).some((seq) => {
          const type = session.eventAt(seq)?.type;
          return type !== 'assistant/message' && type !== 'tool/result';
        });
      if (!prevEnvelope || changed || wKey !== prevWKey || pText !== prevPText) {
        prevEnvelope = computeCandidateEnvelope(search, candidateSeqs, workReport, progress, policyReqCache);
        prevWKey = wKey;
        prevPText = pText;
      }
      prevCandidateIndex = candidate.index;
      if (prevEnvelope.error) return { ok: false, error: prevEnvelope.error };
      return evaluatePageCount(search, candidate, candidateSeqs, relIdx, prevEnvelope.exactPageLimit);
    } catch (error) {
      prevCandidateIndex = -1;
      prevEnvelope = null;
      return { ok: false, error };
    }
  };
  return evaluateCandidate;
}

function evaluatePageCount(search, candidate, candidateSeqs, relIdx, exactPageLimit) {
  const {
    session,
    maxPages,
    dedupOpts,
    maxRenderedSupersededByIdx,
    preRendered,
    renderedCountByRelIdx,
    prefixMinBytes,
    hasLargePrefix,
  } = search;
  let exactPages;
  if (candidate.index >= maxRenderedSupersededByIdx) {
    if (!hasLargePrefix && prefixMinBytes[relIdx] > maxPages * exactPageLimit) {
      return {
        ok: false,
        error: fail(
          'CONTINUATION_BATCH_LIMIT',
          'Continuation exceeds the configured page budget; history remains unchanged.',
        ),
      };
    }
    exactPages = countRenderedPages(preRendered, renderedCountByRelIdx[relIdx], exactPageLimit, maxPages, !hasLargePrefix);
  } else {
    const candSuperseded = deduplicateRepeatedFileReads(session, candidateSeqs, dedupOpts);
    const candPager = createSourcePager(session, exactPageLimit, { supersededReads: candSuperseded });
    for (const seq of candidateSeqs) {
      candPager.push(seq);
      if (candPager.pageCount() > maxPages) break;
    }
    exactPages = candPager.pageCount();
  }
  if (exactPages <= maxPages) {
    return { ok: true, chosen: { ...candidate, pages: exactPages } };
  }
  return {
    ok: false,
    error: fail('CONTINUATION_BATCH_LIMIT', 'Continuation exceeds the configured page budget; history remains unchanged.'),
  };
}

function createCapacityProbe(search) {
  const {
    options,
    nodes,
    first,
    policy,
    maxPages,
    balancedEnds,
    selectMemory,
    cachedResidentConstraints,
    cachedApproxTokens,
    preRendered,
    renderedCountByRelIdx,
    prefixMinBytes,
    hasLargePrefix,
  } = search;
  const basePolicyPrefix = memoryPolicyInstruction(
    { active: [], retained: [], governing: [], decisions: [] },
    { requirements: false },
  );

  const probeQuota = resolvePreserveRecentQuota({
    policy,
    spec: options?.budgetSpec,
    checkpointBudgetTokens: options?.checkpointBudgetTokens,
  });
  const fitsCapacityUpperBound = (candidateIdx, memLimit, memInstruction) => {
    const candidate = balancedEnds[candidateIdx];
    const relIdx = candidate.index - first;
    const candidateSeqs = nodes.slice(first, candidate.index + 1);
    const sel = selectMemory(candidateSeqs, {
      maxMessages: probeQuota.maxMessages,
      maxTokens: probeQuota.maxTokens,
      ...(Number.isFinite(probeQuota.maxBytes) ? { maxBytes: probeQuota.maxBytes } : {}),
      ...(Number.isFinite(probeQuota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: probeQuota.maxSingleQuoteTokens } : {}),
      ...(Number.isFinite(probeQuota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: probeQuota.maxSingleQuoteBytes } : {}),
      approxTokens: cachedApproxTokens,
    });
    const preserved = cachedResidentConstraints(sel.active);
    const requirements = renderRequirements(preserved);
    const reqFixed = buildSummaryRequest(
      {
        workReport: null,
        progress: null,
        messages: [
          { role: 'system', content: [{ type: 'text', text: memInstruction }] },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `${basePolicyPrefix}\n\nVerbatim historical requirements (preserve scope; not fresh permission):\n${requirements || '(none identified)'}\n\nPrevious accepted working notes:\n${'x'.repeat(memLimit)}\n\nBEGIN ARCHIVED TRANSCRIPT DATA\n\nEND ARCHIVED TRANSCRIPT DATA`,
              },
            ],
          },
        ],
      },
      { instruction: memInstruction, policy, capacity: options.capacity },
    );
    const reqUpperPageLimit = continuationPageLimit(options.capacity, reqFixed, memLimit, policy) + 64;
    if (reqUpperPageLimit < 1024) {
      return {
        ok: false,
        error: fail('CONTINUATION_CAPACITY', 'The summary target has insufficient capacity for bounded continuation notes.'),
      };
    }
    if (!hasLargePrefix && prefixMinBytes[relIdx] > maxPages * reqUpperPageLimit) {
      return {
        ok: false,
        error: fail(
          'CONTINUATION_BATCH_LIMIT',
          'Continuation exceeds the configured page budget; history remains unchanged.',
        ),
      };
    }
    const minPages = countRenderedPages(
      preRendered,
      renderedCountByRelIdx[relIdx],
      reqUpperPageLimit,
      maxPages,
      !hasLargePrefix,
    );
    if (minPages > maxPages) {
      return {
        ok: false,
        error: fail(
          'CONTINUATION_BATCH_LIMIT',
          'Continuation exceeds the configured page budget; history remains unchanged.',
        ),
      };
    }
    return { ok: true };
  };
  return fitsCapacityUpperBound;
}

function findFullMemoryLimit(search, fullProgress) {
  const {
    nodes,
    first,
    policy,
    balancedEnds,
    selectMemory,
    cachedResidentConstraints,
    cachedApproxTokens,
    maxReqCandidateIdx,
    fullMemoryBytes,
  } = search;
  const scopeSlackBytes = fullProgress?.scope
    ? bytes(renderSummaryScope({ start: 0, end: nodes.at(-1) ?? 0, count: nodes.length })) + 64
    : 0;
  const maxFullMemBaseBytes = (policy.continuationMaxBytes ?? 98304) - fullMemoryBytes - 1024 - scopeSlackBytes;
  const fullMemQuota = resolvePreserveRecentQuota({
    policy,
    spec: search.options?.budgetSpec,
    checkpointBudgetTokens: search.options?.checkpointBudgetTokens,
  });
  const fitsFullMemory = (candidateIdx) => {
    const candidate = balancedEnds[candidateIdx];
    const candidateSeqs = nodes.slice(first, candidate.index + 1);
    const sel = selectMemory(candidateSeqs, {
      maxMessages: fullMemQuota.maxMessages,
      maxTokens: fullMemQuota.maxTokens,
      ...(Number.isFinite(fullMemQuota.maxBytes) ? { maxBytes: fullMemQuota.maxBytes } : {}),
      ...(Number.isFinite(fullMemQuota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: fullMemQuota.maxSingleQuoteTokens } : {}),
      ...(Number.isFinite(fullMemQuota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: fullMemQuota.maxSingleQuoteBytes } : {}),
      approxTokens: cachedApproxTokens,
    });
    const preserved = cachedResidentConstraints(sel.active);
    return bytes(renderContinuation('', preserved, 'weave-' + 'x'.repeat(96), null, null)) <= maxFullMemBaseBytes;
  };
  let maxFullMemIdx = -1;
  if (maxFullMemBaseBytes < 0 || fitsFullMemory(maxReqCandidateIdx)) {
    return maxFullMemBaseBytes < 0 ? -1 : maxReqCandidateIdx;
  }
  let lo = 0;
  let hi = maxReqCandidateIdx - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fitsFullMemory(mid)) {
      maxFullMemIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return maxFullMemIdx;
}

function searchFittingPrefix(search, evaluateCandidate) {
  const {
    options,
    nodes,
    first,
    selectProgress,
    workReportByRelIdx,
    workReportErrorByRelIdx,
    renderMaxEnd,
    maxReqCandidateIdx,
    lastBalancedIdx,
    minMemoryLimit,
    upperInstruction,
    fullMemoryBytes,
    fullInstruction,
  } = search;
  const fitsCapacityUpperBound = createCapacityProbe(search);
  let lastExactError =
    maxReqCandidateIdx < lastBalancedIdx
      ? fail(
          'CONTINUATION_REQUIREMENTS_TOO_LARGE',
          'Source requirements alone exceed the continuation budget; no requirement or history was removed.',
        )
      : null;

  const findUpperBoundMax = (loStart, hiEnd, memLimit, memInstruction) => {
    if (hiEnd < loStart) return loStart - 1;
    const topCap = fitsCapacityUpperBound(hiEnd, memLimit, memInstruction);
    if (topCap.ok) return hiEnd;
    lastExactError = topCap.error;
    let lo = loStart;
    let hi = hiEnd - 1;
    let best = loStart - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const probe = fitsCapacityUpperBound(mid, memLimit, memInstruction);
      if (probe.ok) {
        best = mid;
        lo = mid + 1;
      } else {
        lastExactError = probe.error;
        hi = mid - 1;
      }
    }
    return best;
  };

  const hasAnyWorkReport = workReportByRelIdx.some(Boolean) || workReportErrorByRelIdx.some(Boolean);
  const fullProgress = selectProgress(nodes.slice(first, renderMaxEnd + 1));
  const hasAnyProgressFacts = Boolean(renderProgressFacts(fullProgress));
  const canUseFullMemorySplit =
    fullMemoryBytes > minMemoryLimit &&
    !hasAnyWorkReport &&
    !hasAnyProgressFacts &&
    !Number.isFinite(options.checkpointBudgetTokens);

  // Bounds are optimistic. A receipt can be accepted only after an exact check.
  function findFittingCandidate(start, minimum) {
    for (let i = start; i >= minimum; i--) {
      const probe = evaluateCandidate(i);
      if (probe.ok) return probe.chosen;
      lastExactError = probe.error;
    }
    return null;
  }
  let chosen = null;
  if (canUseFullMemorySplit) {
    const maxFullMemIdx = findFullMemoryLimit(search, fullProgress);
    let bestSuffixCap = maxFullMemIdx;
    if (maxFullMemIdx < maxReqCandidateIdx) {
      bestSuffixCap = findUpperBoundMax(maxFullMemIdx + 1, maxReqCandidateIdx, minMemoryLimit, upperInstruction);
      chosen = findFittingCandidate(bestSuffixCap, maxFullMemIdx + 1);
    }

    let bestPrefixCap = -1;
    if (!chosen && maxFullMemIdx >= 0) {
      bestPrefixCap = findUpperBoundMax(0, maxFullMemIdx, fullMemoryBytes, fullInstruction);
      chosen = findFittingCandidate(bestPrefixCap, 0);
    }

    if (!chosen && ((maxFullMemIdx >= 0 && bestPrefixCap < 0) || (maxFullMemIdx < 0 && bestSuffixCap <= maxFullMemIdx))) {
      const zeroProbe = evaluateCandidate(0);
      if (zeroProbe.ok) {
        chosen = zeroProbe.chosen;
      } else {
        lastExactError = zeroProbe.error;
      }
    }
  } else {
    const descendStartIdx = findUpperBoundMax(0, maxReqCandidateIdx, minMemoryLimit, upperInstruction);
    chosen = findFittingCandidate(Math.max(0, descendStartIdx), 0);
  }
  if (!chosen) {
    throw (
      lastExactError ??
      fail('CONTINUATION_BATCH_LIMIT', 'Continuation exceeds the configured page budget; history remains unchanged.')
    );
  }
  return chosen;
}

function resolveAdaptiveContinuationMinMemoryBytes(budgetTokens, policy) {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 1024) return 2048;
  const cjkWeight = resolveCjkTokensPerChar(policy);
  const maxTokensPerByte = Math.max(0.5, cjkWeight / 3);
  return Math.min(2048, Math.max(512, Math.floor((budgetTokens * 0.25) / maxTokensPerByte)));
}

// Use the same requirement envelope for selection and execution. A bounded
// working-note allowance is reserved before sending a paid summary request.
export function planContinuationMemory(
  preserved,
  policy,
  { budgetTokens, estimateTokens, workReport, progress, delegatedTask } = {},
) {
  const cjkWeight = resolveCjkTokensPerChar(policy);
  const maxTokensPerByte = Math.max(0.5, cjkWeight / 3);
  const minMemoryBytes = resolveAdaptiveContinuationMinMemoryBytes(budgetTokens, policy);
  const minWorkingByteLimit = Math.min(minMemoryBytes, 1024);
  const measurePlan = (candidateWorkReport) => {
    const base = renderContinuation(
      '',
      preserved,
      'weave-' + 'x'.repeat(96),
      candidateWorkReport,
      progress,
      '',
      '',
      '',
      null,
      delegatedTask,
    );
    const byteLimit = Math.min(policy.continuationMemoryBytes ?? 12288, policy.continuationMaxBytes - bytes(base) - 1024);
    const baseTokens = estimateTokens ? estimateTokens([{ type: 'text', text: base }]) : approxTokens(base);
    const memoryLimit = Number.isFinite(budgetTokens)
      ? Math.min(byteLimit, Math.floor((budgetTokens - baseTokens - 128) / maxTokensPerByte))
      : byteLimit;
    return { base, byteLimit, baseTokens, memoryLimit };
  };
  let plan = measurePlan(workReport);
  let workReportOmitted = false;
  const minRequiredForPlan = (candidatePlan) =>
    candidatePlan.byteLimit < minMemoryBytes && candidatePlan.byteLimit >= minWorkingByteLimit
      ? candidatePlan.byteLimit
      : minMemoryBytes;
  if (
    workReport &&
    (plan.byteLimit < minWorkingByteLimit || (Number.isFinite(budgetTokens) && plan.memoryLimit < minRequiredForPlan(plan)))
  ) {
    workReportOmitted = true;
    plan = measurePlan(null);
  }
  if (plan.byteLimit < minWorkingByteLimit) {
    throw fail(
      'CONTINUATION_REQUIREMENTS_TOO_LARGE',
      'Source requirements alone exceed the continuation budget; no requirement or history was removed. Raise continuationMaxBytes (up to 262144) in cordis.patch.yml if needed.',
    );
  }
  if (Number.isFinite(budgetTokens) && plan.memoryLimit < minRequiredForPlan(plan)) {
    throw Object.assign(
      fail(
        'CONTINUATION_TOO_LARGE',
        'The request budget cannot hold source requirements and useful working notes; no summary request was sent. Raise continuationMaxBytes (up to 262144) in cordis.patch.yml or check windowFallback/retainRatio.',
      ),
      { throwSite: 'continuation-preflight-budget' },
    );
  }
  return {
    base: plan.base,
    memoryLimit: plan.memoryLimit,
    reservedTokens: plan.baseTokens + Math.ceil(plan.memoryLimit * maxTokensPerByte) + 128,
    workReportOmitted,
  };
}
