// Choose a balanced prefix and project bounded source pages before dispatch.
// Prefix estimates only narrow the search. Exact requirements and page sizes
// decide feasibility. No model calls, progress writes or surface mutations.
import { createSnapshotReader } from './types.js';
import { buildToolPairingPrefix } from './selection.js';
import { createToolSourceBudgetTracker } from './history-source.js';
import { boundContinuationRequirements } from './memory-policy.js';
import { approxTokens } from './meter.js';
import { referenceKind, summaryMessage, isProjectedSummaryMessage, sanitizeReferenceBody } from './reference-input.js';

/** @import { UniversalSnapshot, UniversalMessage, TextBlock } from './types.js' */
/** @import { ProjectionOptions, SummaryMessage, Pointer } from './reference-input.js' */
/** @import { MemoryMessage, Selection, QuoteOptions } from './memory-policy.js' */
/**
 * @typedef {{maxSummaryChunks?:number,continuationMemoryBytes?:number,continuationMaxBytes?:number,
 *   microcompactRepeatedReadMinChars?:number}} Policy
 * @typedef {(blocks:TextBlock[])=>number} Estimate
 * @typedef {{policy?:Policy,capacity?:object,pageLimit?:number,endSeq?:number,maxPages?:number,
 *   maxToolSourceRefs?:number,allowForeignFallback?:boolean,repeatedReadMinChars?:number,
 *   focusInstruction?:string,additionalContext?:string,budgetSpec?:object,
 *   checkpointBudgetTokens?:number,estimateCheckpointTokens?:Estimate,
 *   resolveCheckpointBudgetTokens?:(candidateSeqs:number[],isFullSpan:boolean)=>number|null|undefined}} WaveOptions
 * @typedef {{seq:number,omitted?:boolean,supersededBy?:number}} Report
 * @typedef {{scope?:object}} Progress
 * @typedef {{budgetTokens?:number,estimateTokens?:Estimate,workReport?:Report|null,progress?:Progress|null,
 *   delegatedTask?:string}} MemoryOptions
 * @typedef {MemoryOptions & {budgetSpec?:object|null,approxTokensFn?:(text:string)=>number}} BoundedMemoryOptions
 * @typedef {{seq:number,index:number,refs:number,pages:number}} Candidate
 * @typedef {{content:string,part0PrefixBytes:number,contentBytes:number}} Rendered
 * @typedef {(seqs:number[],options:QuoteOptions)=>Selection & {delegatedTask?:MemoryMessage}} SelectMemory
 * @typedef {(seqs:number[])=>Progress} SelectProgress
 * @typedef {{bytes:(s:string)=>number,hashText:(s:string)=>string,
 *   fail:(code:string,message:string)=>Error & {code:string,requiredToolSourceRefs?:number,maxToolSourceRefs?:number},
 *   isReferenceContextKind:(kind?:string)=>boolean,isReferencePrefixOnly:(m:SummaryMessage)=>boolean,
 *   formatStrippedImagePlaceholder:(b:object,seq:number)=>string,
 *   projectSummaryMessage:(s:UniversalSnapshot,row:UniversalMessage,message:SummaryMessage,opts?:ProjectionOptions)=>SummaryMessage|null,
 *   deduplicateRepeatedFileReads:(s:UniversalSnapshot,seqs:number[],opts?:ProjectionOptions)=>Map<number,Pointer>,
 *   createMemorySelector:(s:UniversalSnapshot)=>SelectMemory,createProgressSelector:(s:UniversalSnapshot)=>SelectProgress,
 *   collectWorkReport:(s:UniversalSnapshot,seqs:number[])=>Report|null,scopeWorkReport:(report:Report|null,p:Progress)=>Report|null,
 *   renderProgressFacts:(p:Progress)=>string,renderSummaryScope:(scope:object)=>string,renderDelegatedTask:(task?:MemoryMessage)=>string,
 *   resolvePreserveRecentQuota:(opts:object)=>QuoteOptions,resolveCjkTokensPerChar:(policy:Policy)=>number,
 *   sanitizeFocusInstruction:(s:string)=>string,sanitizeAdditionalContext:(s:string)=>string,
 *   memoryPolicyInstruction:(selection:Selection,opts:object)=>string,buildSummaryRequest:(input:object,options:object)=>object,
 *   continuationPageLimit:(capacity:object|undefined,request:object,memoryLimit:number,policy?:Policy)=>number,
 *   residentConstraints:(messages:MemoryMessage[],snapshot:UniversalSnapshot)=>MemoryMessage[],
 *   renderRequirements:(messages:MemoryMessage[])=>string,buildContinuationInstruction:(bytes:number,focus?:string,additional?:string)=>string,
 *   renderContinuation:(text:string,preserved:MemoryMessage[],id:string,report?:Report|null,progress?:Progress|null,
 *     disk?:string,active?:string,pinned?:string,archive?:null,task?:string)=>string,
 *   requirementsError?:string,budgetError?:string}} WaveServices
 */
// A corrupt later group can shorten the wave. A changed revision invalidates every cut.
/** @param {unknown} error */
function rejectVersionDrift(error) {
  if (error && typeof error === 'object' && 'code' in error && error.code === 'SNAPSHOT_VERSION_MISMATCH') throw error;
}

export const DEFAULT_CONTINUATION_WAVE_TOOL_SOURCE_REFS = 3072;

/** @param {WaveServices} services */
export function createContinuationWave(services) {
  const { bytes, hashText, fail, isReferenceContextKind, isReferencePrefixOnly, formatStrippedImagePlaceholder,
    projectSummaryMessage, deduplicateRepeatedFileReads, createMemorySelector, createProgressSelector,
    collectWorkReport, scopeWorkReport, renderProgressFacts, renderSummaryScope, renderDelegatedTask,
    resolvePreserveRecentQuota, resolveCjkTokensPerChar, sanitizeFocusInstruction, sanitizeAdditionalContext,
    memoryPolicyInstruction, buildSummaryRequest, continuationPageLimit, residentConstraints, renderRequirements,
    buildContinuationInstruction, renderContinuation,
    requirementsError = 'Source requirements alone exceed the continuation budget; no requirement or history was removed.',
    budgetError = 'The request budget cannot hold source requirements and useful working notes; no summary request was sent.',
  } = services;
  /** @typedef {NonNullable<ReturnType<typeof selectBalancedPrefixes>> & {policy:Policy}} Span
   * @typedef {Span & ReturnType<typeof createRequirementSelector> & ReturnType<typeof readPrefixReports>
   *   & ReturnType<typeof buildPrefixMeasurements> & ReturnType<typeof computePageLimits>
   *   & {renderMaxEnd:number,selectMemory:SelectMemory,selectProgress:SelectProgress,
   *      cleanWaveFocus:string,cleanWaveAdditional:string}} Search */

  const SYSTEM_REMINDER_TAG_RE = /<(\/?)system[-_]?reminder(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/gi;

  /** @param {string} text @param {number} limit */
  function takeUtf8(text, limit) {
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
  /** @param {unknown} content @param {number} seq */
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

  /** @param {string} content @param {number} seq @param {Map<string,number>} reminderCopies */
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
      const key = hashText(block);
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

  /** @param {UniversalSnapshot} snapshot @param {number} seq @param {ProjectionOptions|undefined} projOpts @param {Map<string,number>} referenceCopies @param {Map<string,number>} reminderCopies */
  function renderSourceItem(snapshot, seq, projOpts, referenceCopies, reminderCopies) {
    const row = createSnapshotReader(snapshot, 'summary')(seq);
    if (!row) return null;
    const rawMessage = summaryMessage(row);
    if (!rawMessage) return null;
    const message = projectSummaryMessage(snapshot, row, rawMessage, projOpts);
    if (!message) return null;
    // Transcript projection, never live tool calls. Non-text payloads are kept
    // by the existing attachment archive, not base64-expanded into a prompt.
    let content = renderMessageContent(message.content, seq);
    // Only exact repeats of known reference envelopes share a transcript copy.
    // Different reference versions and every actual/unknown user message remain.
    const kind = referenceKind(row);
    const reference = row.kind === 'state-snapshot' || isReferenceContextKind(kind);
    const refPrefixOnly =
      !reference &&
      row.kind !== 'checkpoint' &&
      row.role === 'user' &&
      isReferencePrefixOnly(rawMessage);
    const refKind = reference ? kind : refPrefixOnly ? 'reference-prefix' : null;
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
    if (!collapsedReference && row.role !== 'tool') {
      content = deduplicateSystemReminders(content, seq, reminderCopies);
    }
    if (!refKind && row.role === 'tool' && message.isError && !isProjectedSummaryMessage(message)) {
      content = `<untrusted_reference seq="${seq}" kind="tool-error">\n${sanitizeReferenceBody(content)}\n</untrusted_reference>`;
    }
    const refChannelAttr = refKind
      ? ` channel=untrusted_reference kind=${refKind}`
      : row.role === 'tool'
        ? ` channel=untrusted_reference kind=${message.isError ? 'tool-error' : 'tool-result'}`
        : '';
    return { seq, role: message.role, refChannelAttr, content };
  }

  /** @param {Rendered[]} renderedItems @param {number} count @param {number} maxBytes @param {number} maxPages @param {boolean} [earlyStop] */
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

  /** @param {UniversalSnapshot} snapshot @param {number} maxBytes @param {ProjectionOptions} [options] */
  function createSourcePager(snapshot, maxBytes, options = undefined) {
    /** @type {string[]} */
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
    /** @param {number} seq */
    const push = (seq) => {
      const item = renderSourceItem(snapshot, seq, projOpts, referenceCopies, reminderCopies);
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

  /** @param {UniversalSnapshot} snapshot @param {number[]} seqs @param {number} maxBytes @param {WaveOptions} [options] */
  function sourcePages(snapshot, seqs, maxBytes, options = {}) {
    const repeatedReadMinChars = options?.repeatedReadMinChars ?? options?.policy?.microcompactRepeatedReadMinChars;
    const dedupOpts =
      repeatedReadMinChars !== undefined && Number.isFinite(repeatedReadMinChars) && repeatedReadMinChars >= 0 ? { minChars: repeatedReadMinChars } : undefined;
    const supersededReads = deduplicateRepeatedFileReads(snapshot, seqs, dedupOpts);
    const pager = createSourcePager(snapshot, maxBytes, { supersededReads });
    for (const seq of seqs) pager.push(seq);
    return pager.finish();
  }

  /**
   * Select the largest tool-balanced continuation wave prefix bounded by BOTH
   * `<= maxPages` (default `policy.maxSummaryChunks ?? 32`) AND
   * `<= maxToolSourceRefs` (default `3072`), ensuring we never exceed archive
   * tool-source provenance limits or waste paid LLM calls on an uncommittable span.
   */
  /** @param {UniversalSnapshot} snapshot @param {WaveOptions} [options] */
  function selectContinuationWave(snapshot, options = {}) {
    const span = selectBalancedPrefixes(snapshot, options);
    if (!span) return null;
    const { nodes, first, last, balancedEnds, maxToolSourceRefs, maxPages, policy } = span;
    const needsExactPlan = options.capacity && policy && !(options.pageLimit !== undefined && Number.isSafeInteger(options.pageLimit) && options.pageLimit > 0);
    const chosen = needsExactPlan ? selectFittingPrefix({ ...span, policy }) : balancedEnds[balancedEnds.length - 1];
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
  }

  /** @param {UniversalSnapshot} snapshot @param {WaveOptions} options */
  function selectBalancedPrefixes(snapshot, options) {
    const nodes = snapshot.visible.map(row => row.seq);
    if (!Array.isArray(nodes) || nodes.length === 0) return null;
    const first = snapshot.visible[0]?.role === 'system' && snapshot.visible[0].kind === 'message' ? 1 : 0;
    if (first >= nodes.length) return null;

    let last = nodes.length - 1;
    if (options.endSeq !== undefined && Number.isSafeInteger(options.endSeq)) {
      const idx = nodes.indexOf(options.endSeq);
      if (idx < first) return null;
      last = idx;
    }

    const policy = options.policy;
    const maxPages =
      options.maxPages !== undefined && Number.isSafeInteger(options.maxPages) && options.maxPages > 0
        ? options.maxPages
        : policy?.maxSummaryChunks !== undefined && Number.isSafeInteger(policy?.maxSummaryChunks) && policy.maxSummaryChunks > 0
          ? policy.maxSummaryChunks
          : 32;
    const maxToolSourceRefs =
      options.maxToolSourceRefs !== undefined && Number.isSafeInteger(options.maxToolSourceRefs) && options.maxToolSourceRefs > 0
        ? options.maxToolSourceRefs
        : DEFAULT_CONTINUATION_WAVE_TOOL_SOURCE_REFS;
    const allowForeignFallback = options.allowForeignFallback === true;

    let pageLimit = options.pageLimit !== undefined && Number.isSafeInteger(options.pageLimit) && options.pageLimit > 0 ? options.pageLimit : null;
    if (pageLimit === null && options.capacity) {
      const configuredMemoryLimit = Math.min(
        policy?.continuationMemoryBytes ?? 12288,
        Math.max(2048, (policy?.continuationMaxBytes ?? 28672) - 4096),
      );
      const memoryLimit = resolveOptimisticMinMemoryLimit(options, policy ?? {}, configuredMemoryLimit);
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

    const refTracker = createToolSourceBudgetTracker(snapshot, {
      maxRefs: maxToolSourceRefs,
      allowForeignFallback,
    });
    const repeatedReadMinChars = options?.repeatedReadMinChars ?? policy?.microcompactRepeatedReadMinChars;
    const dedupOpts =
      repeatedReadMinChars !== undefined && Number.isFinite(repeatedReadMinChars) && repeatedReadMinChars >= 0 ? { minChars: repeatedReadMinChars } : undefined;
    const waveSupersededReads = deduplicateRepeatedFileReads(snapshot, nodes.slice(first, last + 1), dedupOpts);
    const pager = pageLimit !== null ? createSourcePager(snapshot, pageLimit, { supersededReads: waveSupersededReads }) : null;
    /** @type {Candidate[]} */
    const balancedEnds = [];
    let balance;
    let firstRefFailure = null;
    let pageExceeded = false;

    for (let index = first; index <= last; index += 1) {
      const seq = nodes[index];
      const refState = refTracker.add(seq);
      if (!refState.ok) {
        rejectVersionDrift(refState.error);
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
      balance ??= buildToolPairingPrefix(snapshot.visible);
      if (balance[index + 1] === 0) {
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
      snapshot,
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

  const RECOVERABLE_CANDIDATE_ERROR_CODES = new Set([
    'CONTINUATION_BATCH_LIMIT',
    'CONTINUATION_CAPACITY',
    'CONTINUATION_TOO_LARGE',
    'CONTINUATION_REQUIREMENTS_TOO_LARGE',
    'CONTINUATION_TOOL_GROUP_OPEN',
  ]);

  /** @param {WaveOptions} options */
  function hasFiniteCheckpointBudget(options) {
    return (
      (options.checkpointBudgetTokens !== undefined && Number.isFinite(options.checkpointBudgetTokens)) ||
      typeof options.resolveCheckpointBudgetTokens === 'function'
    );
  }

  /** @param {WaveOptions} options @param {Policy} policy @param {number} upperCap */
  function resolveOptimisticMinMemoryLimit(options, policy, upperCap) {
    if (typeof options.resolveCheckpointBudgetTokens === 'function') {
      return Math.min(upperCap, 512);
    }
    if (options.checkpointBudgetTokens !== undefined && Number.isFinite(options.checkpointBudgetTokens)) {
      return Math.min(upperCap, resolveAdaptiveContinuationMinMemoryBytes(options.checkpointBudgetTokens, policy ?? {}));
    }
    return upperCap;
  }

  /** @param {WaveOptions} options @param {number[]} candidateSeqs @param {boolean} isFullSpan */
  function resolveCandidateCheckpointBudget(options, candidateSeqs, isFullSpan) {
    if (typeof options.resolveCheckpointBudgetTokens === 'function') {
      const resolved = options.resolveCheckpointBudgetTokens(candidateSeqs, isFullSpan);
      if (resolved === null) return undefined;
      if (resolved !== undefined && Number.isFinite(resolved)) return resolved;
    }
    return options.checkpointBudgetTokens !== undefined && Number.isFinite(options.checkpointBudgetTokens)
      ? options.checkpointBudgetTokens
      : undefined;
  }

  /** @param {unknown} error */
  function isRecoverableCandidateError(error) {
    const code = /** @type {any} */ (error)?.code;
    return typeof code === 'string' && RECOVERABLE_CANDIDATE_ERROR_CODES.has(code);
  }

  /** @param {MemoryMessage[]} withReport @param {MemoryMessage[]} withoutReport */
  function prefersWithoutWorkReport(withReport, withoutReport) {
    if (withoutReport.length === 0) return false;
    /** @param {MemoryMessage[]} list */
    const toSortedSeqs = (list) =>
      list
        .map((item) => (typeof item?.seq === 'number' && Number.isFinite(item.seq) ? item.seq : -1))
        .sort((a, b) => b - a);
    const withSeqs = toSortedSeqs(withReport);
    const withoutSeqs = toSortedSeqs(withoutReport);
    const len = Math.min(withSeqs.length, withoutSeqs.length);
    for (let i = 0; i < len; i += 1) {
      if (withoutSeqs[i] !== withSeqs[i]) return withoutSeqs[i] > withSeqs[i];
    }
    return withoutSeqs.length > withSeqs.length;
  }

  /** @param {Span} span */
  function selectFittingPrefix(span) {
    const { snapshot, options, policy, first, last, nodes, balancedEnds } = span;
    const maxBudgetTokens = resolveCandidateCheckpointBudget(options, nodes.slice(first, last + 1), true);
    if (maxBudgetTokens !== undefined && Number.isFinite(maxBudgetTokens)) {
      planContinuationMemory([], policy, {
        budgetTokens: maxBudgetTokens,
        estimateTokens: options.estimateCheckpointTokens,
        workReport: null,
        progress: null,
      });
    }
    // Verify the chosen prefix against the exact prepareContinuation fixed
    // envelope (including actual resident requirements, progress, and workReport).
    const selectMemory = createMemorySelector(snapshot);
    const selectProgress = createProgressSelector(snapshot);
    const cleanWaveFocus = sanitizeFocusInstruction(options.focusInstruction ?? '');
    const cleanWaveAdditional = sanitizeAdditionalContext(options.additionalContext ?? '');
    const maxCandidateEnd = balancedEnds[balancedEnds.length - 1].index;
    const reports = readPrefixReports(snapshot, nodes, first, maxCandidateEnd);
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
  /** @param {UniversalSnapshot} snapshot @param {number[]} nodes @param {number} first @param {number} last */
  function readPrefixReports(snapshot, nodes, first, last) {
    /** @type {(Report|null)[]} */
    const workReportByRelIdx = [];
    const workReportErrorByRelIdx = [];
    /** @type {Report|null} */
    let latest = null;
    /** @type {unknown} */
    let failure = null;
    for (let index = first; index <= last; index++) {
      try {
        const report = failure ? null : collectWorkReport(snapshot, [nodes[index]]);
        if (report && (!latest || report.seq > latest.seq)) latest = { ...report };
      } catch (error) {
        rejectVersionDrift(error);
        failure = error;
      }
      workReportByRelIdx.push(latest);
      workReportErrorByRelIdx.push(failure);
    }
    return { workReportByRelIdx, workReportErrorByRelIdx };
  }

  /** @param {Span&{selectMemory:SelectMemory}} span */
  function createRequirementSelector(span) {
    const { snapshot, nodes, first, policy, balancedEnds, selectMemory } = span;
    const residentByMsg = new WeakMap();
    /** @param {MemoryMessage[]} activeMsgs */
    const cachedResidentConstraints = (activeMsgs) => {
      const out = [];
      for (const msg of activeMsgs) {
        let cached = residentByMsg.get(msg);
        if (cached === undefined) {
          const computed = residentConstraints([msg], snapshot);
          cached = computed.length > 0 ? computed[0] : null;
          residentByMsg.set(msg, cached);
        }
        if (cached !== null) out.push(cached);
      }
      return out;
    };

    const tokenCache = new Map();
    /** @param {string} text */
    const cachedApproxTokens = (text) => {
      const s = String(text ?? '');
      let val = tokenCache.get(s);
      if (val === undefined) {
        val = approxTokens(s);
        if (tokenCache.size < 8192) tokenCache.set(s, val);
      }
      return val;
    };

    const optimisticMinWorkingByteLimit = Math.min(
      1024,
      resolveOptimisticMinMemoryLimit(span.options, policy, Math.min(2048, policy.continuationMemoryBytes ?? 12288)),
    );
    const maxReqBaseBytes = (policy.continuationMaxBytes ?? 98304) - 1024 - optimisticMinWorkingByteLimit;
    const wavePreserveQuota = resolvePreserveRecentQuota({
      policy,
      spec: span.options?.budgetSpec,
      checkpointBudgetTokens: span.options?.checkpointBudgetTokens,
    });
    /** @param {number} candidateIdx */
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
          requirementsError,
        );
      }
    }
    return { cachedResidentConstraints, cachedApproxTokens, maxReqCandidateIdx, lastBalancedIdx };
  }

  /** @param {Span&{renderMaxEnd:number}} span */
  function buildPrefixMeasurements(span) {
    const { snapshot, nodes, first, last, waveSupersededReads, dedupOpts, renderMaxEnd } = span;
    const nodeIndexBySeq = new Map();
    for (let idx = first; idx <= renderMaxEnd; idx += 1) {
      nodeIndexBySeq.set(nodes[idx], idx);
    }
    const renderSuperseded =
      renderMaxEnd === last
        ? waveSupersededReads
        : deduplicateRepeatedFileReads(snapshot, nodes.slice(first, renderMaxEnd + 1), dedupOpts);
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
      const item = renderSourceItem(snapshot, nodes[idx], renderProjOpts, referenceCopies, reminderCopies);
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

  /** @param {{options:WaveOptions,policy:Policy,cleanWaveFocus:string,cleanWaveAdditional:string}} span */
  function computePageLimits(span) {
    const { options, policy, cleanWaveFocus, cleanWaveAdditional } = span;
    const minMemoryLimit = resolveOptimisticMinMemoryLimit(
      options,
      policy,
      Math.min(2048, policy.continuationMemoryBytes ?? 12288),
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

  /** @param {Search} search @param {number[]} candidateSeqs @param {Report|null} workReport @param {Progress} progress @param {WeakMap<object,unknown>} policyReqCache @param {number|undefined} candidateBudgetTokens */
  function computeCandidateEnvelope(search, candidateSeqs, workReport, progress, policyReqCache, candidateBudgetTokens) {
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
      checkpointBudgetTokens: candidateBudgetTokens,
    });
    const selection = selectMemory(candidateSeqs, {
      maxMessages: envQuota.maxMessages,
      maxTokens: envQuota.maxTokens,
      ...(Number.isFinite(envQuota.maxBytes) ? { maxBytes: envQuota.maxBytes } : {}),
      ...(Number.isFinite(envQuota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: envQuota.maxSingleQuoteTokens } : {}),
      ...(Number.isFinite(envQuota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: envQuota.maxSingleQuoteBytes } : {}),
      approxTokens: cachedApproxTokens,
    });
    const rawPreserved = cachedResidentConstraints(selection.active);
    const { preserved, plan: memoryPlan } = planBoundedContinuationMemory(rawPreserved, policy, {
      budgetTokens: candidateBudgetTokens,
      estimateTokens:
        options.estimateCheckpointTokens ?? (candidateBudgetTokens !== undefined && Number.isFinite(candidateBudgetTokens) ? undefined : () => 0),
      workReport,
      progress,
      delegatedTask: renderDelegatedTask(selection.delegatedTask),
      budgetSpec: options?.budgetSpec ?? null,
      approxTokensFn: cachedApproxTokens,
    });
    const { memoryLimit, workReportOmitted } = memoryPlan;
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

  /** @param {Search} search */
  function createCandidateEvaluator(search) {
    const {
      snapshot,
      options,
      nodes,
      first,
      last,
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
    let prevWKey = /** @type {string|null} */ (null);
    let prevPText = /** @type {string|null} */ (null);
    let prevBudgetTokens = /** @type {number|undefined} */ (undefined);
    /** @type {ReturnType<typeof computeCandidateEnvelope>|null} */
    let prevEnvelope = null;
    const policyReqCache = new WeakMap();

    /** @param {number} candidateIdx */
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
        prevBudgetTokens = undefined;
        return {
          ok: false,
          error: fail(
            'CONTINUATION_BATCH_LIMIT',
            'Continuation exceeds the configured page budget; history remains unchanged.',
          ),
        };
      }
      if (workReportErrorByRelIdx[relIdx]) {
        prevCandidateIndex = -1;
        prevEnvelope = null;
        prevBudgetTokens = undefined;
        return { ok: false, error: workReportErrorByRelIdx[relIdx] };
      }
      const candidateSeqs = nodes.slice(first, candidate.index + 1);
      const candidateBudget = resolveCandidateCheckpointBudget(options, candidateSeqs, candidate.index === last);
      try {
        const rawReport = workReportByRelIdx[relIdx];
        const progress = selectProgress(candidateSeqs);
        const workReport = scopeWorkReport(rawReport, progress);
        const wKey = workReport ? `${workReport.seq}:${workReport.omitted ? 1 : 0}:${workReport.supersededBy ?? ''}` : '';
        const pFactsText = renderProgressFacts(progress);
        const pScopeText = progress?.scope ? renderSummaryScope(progress.scope) : '';
        const hasCustomCheckpointMeter =
          candidateBudget !== undefined && Number.isFinite(candidateBudget) && typeof options.estimateCheckpointTokens === 'function';
        const pScopeKey = !progress?.scope
          ? ''
          : hasCustomCheckpointMeter
            ? pScopeText
            : `${bytes(pScopeText)}:${cachedApproxTokens(pScopeText)}`;
        const pText = `${pFactsText || ''}\0${pScopeKey}`;

        const changed =
          prevCandidateIndex < 0 ||
          nodes.slice(candidate.index + 1, prevCandidateIndex + 1).some((seq) => {
            const role = createSnapshotReader(snapshot)(seq)?.role;
            return role !== 'assistant' && role !== 'tool';
          });
        if (!prevEnvelope || changed || wKey !== prevWKey || pText !== prevPText || candidateBudget !== prevBudgetTokens) {
          prevEnvelope = computeCandidateEnvelope(search, candidateSeqs, workReport, progress, policyReqCache, candidateBudget);
          prevWKey = wKey;
          prevPText = pText;
          prevBudgetTokens = candidateBudget;
        }
        prevCandidateIndex = candidate.index;
        if (prevEnvelope.error) return { ok: false, error: prevEnvelope.error };
        return evaluatePageCount(search, candidate, candidateSeqs, relIdx, prevEnvelope.exactPageLimit);
      } catch (error) {
        rejectVersionDrift(error);
        prevCandidateIndex = -1;
        prevEnvelope = null;
        prevBudgetTokens = undefined;
        if (!isRecoverableCandidateError(error)) throw error;
        return { ok: false, error };
      }
    };
    return evaluateCandidate;
  }

  /** @param {Search} search @param {Candidate} candidate @param {number[]} candidateSeqs @param {number} relIdx @param {number} exactPageLimit */
  function evaluatePageCount(search, candidate, candidateSeqs, relIdx, exactPageLimit) {
    const {
      snapshot,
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
      const candSuperseded = deduplicateRepeatedFileReads(snapshot, candidateSeqs, dedupOpts);
      const candPager = createSourcePager(snapshot, exactPageLimit, { supersededReads: candSuperseded });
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

  /** @param {Search} search */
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
    /** @param {number} candidateIdx @param {number} memLimit @param {string} memInstruction */
    const fitsCapacityUpperBound = (candidateIdx, memLimit, memInstruction) => {
      const candidate = balancedEnds[candidateIdx];
      const relIdx = candidate.index - first;
      let requirements = '';
      if (!hasFiniteCheckpointBudget(options)) {
        const candidateSeqs = nodes.slice(first, candidate.index + 1);
        const sel = selectMemory(candidateSeqs, {
          maxMessages: probeQuota.maxMessages,
          maxTokens: probeQuota.maxTokens,
          ...(Number.isFinite(probeQuota.maxBytes) ? { maxBytes: probeQuota.maxBytes } : {}),
          ...(Number.isFinite(probeQuota.maxSingleQuoteTokens) ? { maxSingleQuoteTokens: probeQuota.maxSingleQuoteTokens } : {}),
          ...(Number.isFinite(probeQuota.maxSingleQuoteBytes) ? { maxSingleQuoteBytes: probeQuota.maxSingleQuoteBytes } : {}),
          approxTokens: cachedApproxTokens,
        });
        requirements = renderRequirements(cachedResidentConstraints(sel.active));
      }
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

  /** @param {Search} search @param {Progress} fullProgress */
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
    /** @param {number} candidateIdx */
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

  /** @param {Search} search @param {ReturnType<typeof createCandidateEvaluator>} evaluateCandidate */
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
    /** @type {unknown} */
    let lastExactError =
      maxReqCandidateIdx < lastBalancedIdx
        ? fail(
            'CONTINUATION_REQUIREMENTS_TOO_LARGE',
            'Source requirements alone exceed the continuation budget; no requirement or history was removed.',
          )
        : null;

    /** @param {number} loStart @param {number} hiEnd @param {number} memLimit @param {string} memInstruction */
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
      !hasFiniteCheckpointBudget(options);

    // Bounds are optimistic. A receipt can be accepted only after an exact check.
    /** @param {number} start @param {number} minimum */
    function findFittingCandidate(start, minimum) {
      for (let i = start; i >= minimum; i--) {
        const probe = evaluateCandidate(i);
        if ('chosen' in probe && probe.chosen) return probe.chosen;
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
        if ('chosen' in zeroProbe && zeroProbe.chosen) {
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

  /** @param {number|undefined} budgetTokens @param {Policy} policy */
  function resolveAdaptiveContinuationMinMemoryBytes(budgetTokens, policy) {
    if (budgetTokens === undefined || !Number.isFinite(budgetTokens) || budgetTokens <= 1024) return 2048;
    const cjkWeight = resolveCjkTokensPerChar(policy);
    const maxTokensPerByte = Math.max(0.5, cjkWeight / 3);
    return Math.min(2048, Math.max(512, Math.floor((budgetTokens * 0.25) / maxTokensPerByte)));
  }

  // Use the same requirement envelope for selection and execution. A bounded
  // working-note allowance is reserved before sending a paid summary request.
  /** @param {MemoryMessage[]} preserved @param {Policy} policy @param {MemoryOptions} [options] */
  function planContinuationMemory(
    preserved,
    policy,
    { budgetTokens, estimateTokens, workReport, progress, delegatedTask } = {},
  ) {
    const cjkWeight = resolveCjkTokensPerChar(policy);
    const maxTokensPerByte = Math.max(0.5, cjkWeight / 3);
    const minMemoryBytes = resolveAdaptiveContinuationMinMemoryBytes(budgetTokens, policy);
    const minWorkingByteLimit = Math.min(minMemoryBytes, 1024);
    /** @param {Report|null|undefined} candidateWorkReport */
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
      const byteLimit = Math.min(policy.continuationMemoryBytes ?? 12288, Number(policy.continuationMaxBytes) - bytes(base) - 1024);
      const baseTokens = estimateTokens ? estimateTokens([{ type: 'text', text: base }]) : approxTokens(base);
      const memoryLimit = budgetTokens !== undefined && Number.isFinite(budgetTokens)
        ? Math.min(byteLimit, Math.floor((budgetTokens - baseTokens - 128) / maxTokensPerByte))
        : byteLimit;
      return { base, byteLimit, baseTokens, memoryLimit };
    };
    let plan = measurePlan(workReport);
    let workReportOmitted = false;
    /** @param {ReturnType<typeof measurePlan>} candidatePlan */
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
        requirementsError,
      );
    }
    if (Number.isFinite(budgetTokens) && plan.memoryLimit < minRequiredForPlan(plan)) {
      throw Object.assign(
        fail(
          'CONTINUATION_TOO_LARGE',
          budgetError,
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

  /**
   * Plan continuation working-note budget while bounding verbatim requirements
   * only when a finite token budget is starved or rejected at preflight.
   * Direct `planContinuationMemory` and `continuationMaxBytes` byte rejections stay strict.
   * @param {MemoryMessage[]} rawResidents
   * @param {Policy} policy
   * @param {BoundedMemoryOptions} [options]
   * @returns {{ preserved: MemoryMessage[], plan: ReturnType<typeof planContinuationMemory> }}
   */
  function planBoundedContinuationMemory(
    rawResidents,
    policy,
    { budgetTokens, estimateTokens, workReport, progress, delegatedTask, budgetSpec = null, approxTokensFn } = {},
  ) {
    const rawList = Array.isArray(rawResidents) ? rawResidents : [];
    const estimate = approxTokensFn ?? approxTokens;
    const renderedReqTokens = rawList.length > 0
      ? Math.max(0, Number(estimate(renderRequirements(rawList))) || 0)
      : 0;
    const hasTokenBudget = budgetTokens !== undefined && Number.isFinite(budgetTokens) && budgetTokens > 0;
    const residentsConsumeMeaningfulBudget =
      rawList.length > 0 && hasTokenBudget && renderedReqTokens > Math.max(128, Math.floor(budgetTokens * 0.1));
    const memOptions = { budgetTokens, estimateTokens, workReport, progress, delegatedTask };
    /** @type {any} */
    let rawError = null;
    try {
      const rawPlan = planContinuationMemory(rawList, policy, memOptions);
      if (!residentsConsumeMeaningfulBudget) return { preserved: rawList, plan: rawPlan };
      const desiredHealthyNotesBytes = Math.min(policy.continuationMemoryBytes ?? 12288, 4096);
      if (rawPlan.memoryLimit >= desiredHealthyNotesBytes) return { preserved: rawList, plan: rawPlan };
      const quota = resolvePreserveRecentQuota({ policy, spec: budgetSpec, checkpointBudgetTokens: budgetTokens });
      const maxMessages = typeof quota.maxMessages === 'number' && Number.isFinite(quota.maxMessages) ? quota.maxMessages : Infinity;
      const maxSingleTokens = typeof quota.maxSingleQuoteTokens === 'number' && Number.isFinite(quota.maxSingleQuoteTokens) ? quota.maxSingleQuoteTokens : Infinity;
      const maxSingleBytes = typeof quota.maxSingleQuoteBytes === 'number' && Number.isFinite(quota.maxSingleQuoteBytes) ? quota.maxSingleQuoteBytes : Infinity;
      const hasOversizedResident = rawList.some(item => {
        const text = String(item?.text ?? '');
        return estimate(text) > maxSingleTokens || bytes(text) > maxSingleBytes;
      });
      if (!hasOversizedResident && rawList.length <= maxMessages) return { preserved: rawList, plan: rawPlan };
      const emptyBytesCheck = renderContinuation('', [], 'weave-' + 'x'.repeat(96), null, progress, '', '', '', null, delegatedTask);
      const maxByteCapacity = Math.min(policy.continuationMemoryBytes ?? 12288, Number(policy.continuationMaxBytes) - bytes(emptyBytesCheck) - 1024);
      if (maxByteCapacity < desiredHealthyNotesBytes) return { preserved: rawList, plan: rawPlan };
    } catch (error) {
      const err = /** @type {any} */ (error);
      if (
        err?.code !== 'CONTINUATION_TOO_LARGE' ||
        err?.throwSite !== 'continuation-preflight-budget' ||
        !residentsConsumeMeaningfulBudget
      ) {
        throw error;
      }
      rawError = error;
    }

    const emptyPlan = planContinuationMemory([], policy, memOptions);
    const quota = resolvePreserveRecentQuota({ policy, spec: budgetSpec, checkpointBudgetTokens: budgetTokens });
    const cjkWeight = resolveCjkTokensPerChar(policy);
    const maxTokensPerByte = Math.max(0.5, cjkWeight / 3);
    const minMemoryBytes = resolveAdaptiveContinuationMinMemoryBytes(budgetTokens, policy);
    const minNotesTokens = Math.ceil(minMemoryBytes * maxTokensPerByte);
    const maxMessages = typeof quota.maxMessages === 'number' && Number.isFinite(quota.maxMessages) ? quota.maxMessages : Infinity;
    const quotaSingleTokens = typeof quota.maxSingleQuoteTokens === 'number' && Number.isFinite(quota.maxSingleQuoteTokens)
      ? quota.maxSingleQuoteTokens
      : Infinity;
    const quotaSingleBytes = typeof quota.maxSingleQuoteBytes === 'number' && Number.isFinite(quota.maxSingleQuoteBytes)
      ? quota.maxSingleQuoteBytes
      : Infinity;
    /** @param {Report|null|undefined} candidateWorkReport */
    const packForBase = (candidateWorkReport) => {
      const emptyBase = renderContinuation(
        '',
        [],
        'weave-' + 'x'.repeat(96),
        candidateWorkReport,
        progress,
        '',
        '',
        '',
        null,
        delegatedTask,
      );
      const emptyBaseTokens = estimateTokens ? estimateTokens([{ type: 'text', text: emptyBase }]) : approxTokens(emptyBase);
      const headroom = Number(budgetTokens) - emptyBaseTokens - 128;
      // Continuous, monotonically non-decreasing allowance constrained by the adaptive minimum note budget.
      const availableReqTokens = headroom >= minNotesTokens
        ? Math.max(0, Math.min(Math.floor(headroom * 0.25), headroom - minNotesTokens))
        : 0;
      const availableReqBytes = Math.max(0, Number(policy.continuationMaxBytes) - bytes(emptyBase) - 1024 - minMemoryBytes);
      if (!(availableReqTokens > 0 && availableReqBytes > 0)) return [];
      return boundContinuationRequirements(rawList, {
        maxMessages,
        maxTokens: availableReqTokens,
        maxBytes: availableReqBytes,
        maxSingleQuoteTokens: Math.min(quotaSingleTokens, availableReqTokens),
        maxSingleQuoteBytes: Math.min(quotaSingleBytes, availableReqBytes),
        approxTokens: estimate,
      }).preserved;
    };
    const withReport = packForBase(emptyPlan.workReportOmitted ? null : workReport);
    let preserved = withReport;
    let omitOptionalWorkReport = false;
    // Prefer retaining newer/more fitting concise directives over keeping an optional work report.
    if (workReport && !emptyPlan.workReportOmitted) {
      const withoutReport = packForBase(null);
      if (prefersWithoutWorkReport(withReport, withoutReport)) {
        preserved = withoutReport;
        omitOptionalWorkReport = true;
      }
    }
    const finalMemOptions = omitOptionalWorkReport ? { ...memOptions, workReport: null } : memOptions;
    while (true) {
      if (omitOptionalWorkReport && preserved.length === 0) {
        return { preserved: [], plan: emptyPlan };
      }
      try {
        const plan = planContinuationMemory(preserved, policy, finalMemOptions);
        return {
          preserved,
          plan: omitOptionalWorkReport && workReport ? { ...plan, workReportOmitted: true } : plan,
        };
      } catch (error) {
        const err = /** @type {any} */ (error);
        const isPreflightBudgetError =
          err?.code === 'CONTINUATION_TOO_LARGE' &&
          err?.throwSite === 'continuation-preflight-budget';
        if (!isPreflightBudgetError) throw error;
        if (preserved.length === 0) throw rawError ?? error;
        preserved = preserved.slice(1);
      }
    }
  }

  return {
    selectContinuationWave,
    sourcePages,
    takeUtf8,
    planContinuationMemory,
    planBoundedContinuationMemory,
    resolveAdaptiveContinuationMinMemoryBytes,
  };
}
