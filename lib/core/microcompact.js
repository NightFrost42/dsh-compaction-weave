// Plan Stage 1 on ordered visible rows. Only the adapter interprets durable
// dispatches or writes replacements. The sweep shares selection and pricing.
import { createSnapshotReader, indexVisibleMessages } from './types.js';
import { MAX_TOOL_SOURCE_DEPTH, resolveToolReplacementSource, toolResultMessage } from './history-source.js';
import { approxTokens, estimateMessageContentTokens } from './meter.js';
import { createDirectoryEpoch, createRepeatedFileReadSelector, summaryMessage, toolWorkingDirectory } from './reference-input.js';
import { buildToolPairingPrefix, selectCompactableRangeFromSnapshot } from './selection.js';
import {
  MAX_MASK_SOURCE_DEPTH, MAX_MASK_STAGE_REFS, blocksToText, classifyPersistedOutputCategory,
  extractToolLocator, formatMaskedToolText, inspectMaskSourceStats, isArchivedToolStubText, successfulToolResult,
} from './persisted-output.js';

/** @import { UniversalSnapshot, UniversalBlock, UniversalMessage, TextBlock, PendingBatch } from './types.js' */
/** @import { SummaryMessage, Call, ReferenceServices } from './reference-input.js' */
/** @import { Measurement as SelectionMeasurement } from './selection.js' */
/** @import { MaskOptions, OutputServices } from './persisted-output.js' */
/**
 * @typedef {SelectionMeasurement & {precision?:string,hardBudgetTotalTokens?:number,bpeDriftFactor?:number,
 *   bpeDriftScaledSeqs?:ReadonlySet<number>}} Measurement
 * @typedef {{thresholdTokens:number,messageBudgetTokens?:number,contextWindow?:number,workingWindow?:number}} Spec
 * @typedef {{microcompactKeepRecentTools?:number,microcompactEnabled?:boolean,archiveEnabled?:boolean,
 *   stage1MaxCacheRewriteRatio?:number,stage1MinSuffixRewriteTokens?:number|null,stage1MinReductionRatio?:number|null,
 *   cachePreservePrefix?:boolean,observationMaskingEnabled?:boolean,observationMaskThresholdChars?:number,
 *   observationMaskHeadChars?:number,observationMaskTailChars?:number,microcompactThresholdChars?:number,
 *   microcompactHeadChars?:number,microcompactTailChars?:number,microcompactRepeatedReadMinChars?:number}} Policy
 * @typedef {{skipSeqs?:Set<number>,onlySeqs?:Set<number>}} Filters
 * @typedef {MaskOptions & Filters & {keepRecentTools?:number,repeatedReadMinChars?:number,previewOnly?:boolean,
 *   retainTokens?:number}} Options
 * @typedef {OutputServices & {selectRepeatedContexts:ReferenceServices['selectRepeatedContexts'],
 *   buildStateStub:(original:SummaryMessage,seq:number,later:number,id:string)=>SummaryMessage}} MaskServices
 * @typedef {(policy:Policy,spec:Spec)=>number} Margin
 * @typedef {MaskServices & {estimateOpenTurnCheckpointMargin:Margin,largeWindowThresholdTokens:number,
 *   resolveEffectiveMinimumReductionRatio:Margin}} SweepServices
 * @typedef {{seq:number,nextContent?:UniversalBlock[],supersededBySeq?:number,savedTokens:number}} Target
 * @typedef {{compactionId:string,targets:Target[],totalTokensSaved:number,totalCandidateTokensSaved:number,
 *   candidateSavedBySeq:Map<number,number>,batchRefs:number,hasMore:boolean,precision:string}} MaskPlan
 * @typedef {{snapshot?:UniversalSnapshot|null,measurement?:Measurement,policy?:Policy,spec?:Spec|null,mode?:string,
 *   protectUnservedParallel?:boolean,compactionId?:string,previewOnly?:boolean,maxBatchRefs?:number,
 *   hasStage2Candidates?:boolean,retainTokens?:number}} SweepInput
 * @typedef {{nodes:number[],firstIdx:number,boundaryIdx:number}} Boundary
 * @typedef {UniversalSnapshot | {get:(seq:number)=>UniversalMessage|undefined}} PrefixSource
 */

const deduplicateRepeatedFileReads = createRepeatedFileReadSelector(isArchivedToolStubText);

const RECALL_TOOL_NAMES = new Set(['history_list', 'history_search', 'history_read']);
const STAGE1_CACHE_ROI_MIN_THRESHOLD_TOKENS = 96000;
const STAGE1_MAX_SUFFIX_REWRITE_FLOOR_TOKENS = 32768;
const STAGE1_SUFFIX_REWRITE_THRESHOLD_RATIO = 0.10;
const STAGE1_MAX_CACHE_REWRITE_RATIO = 2;

export const DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS = 4;
export const DEFAULT_MICROCOMPACT_THRESHOLD_CHARS = 2000;
export const DEFAULT_MICROCOMPACT_HEAD_CHARS = 200;
export const DEFAULT_MICROCOMPACT_TAIL_CHARS = 200;
export const DEFAULT_MICROCOMPACT_REPEATED_READ_MIN_CHARS = 2000;

const READ_ONLY_QUERY_TOOL_NAMES = new Set([
  'grep',
  'rg',
  'find',
  'glob',
  'ls',
  'list_dir',
  'find_by_name',
  'grep_search',
  'search_files',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'run_command',
  'exec',
  'terminal',
  'powershell',
  'cmd',
  'sh',
]);

const READ_ONLY_SHELL_CMD_RE =
  /^(?:git\s+(?:status|diff|log|branch|show)(?:\s|$)|(?:ls|dir|pwd|rg|grep|wc|tree|cat|head|tail|find)(?:\s|$))/i;
const SHELL_UNSAFE_META_RE = /&&|\|\||[;|><`\r\n]|\$\(/;
const FIND_MUTATING_FLAG_RE = /\s-(?:exec|execdir|ok|okdir|delete)\b/i;

/** @param {unknown} value @returns {unknown} */
function canonicalizeJsonValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeJsonValue(item));
  /** @type {Record<string,unknown>} */
  const out = {};
  for (const k of Object.keys(value).sort()) {
    const field = /** @type {Record<string,unknown>} */ (value)[k];
    if (field !== undefined) out[k] = canonicalizeJsonValue(field);
  }
  return out;
}

/** @param {unknown} rawArgs @returns {Record<string,unknown>|null} */
function parseCallArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return /** @type {Record<string,unknown>} */ (rawArgs);
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

/** @param {unknown} toolName @param {unknown} rawArgs */
function readOnlyCommandSignature(toolName, rawArgs) {
  const normTool = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (!normTool) return null;
  const parsedArgs = parseCallArguments(rawArgs);
  if (!parsedArgs) return null;

  if (READ_ONLY_QUERY_TOOL_NAMES.has(normTool)) {
    return {
      key: `tool:${normTool}:${JSON.stringify(canonicalizeJsonValue(parsedArgs))}`,
      label: normTool,
    };
  }

  if (SHELL_TOOL_NAMES.has(normTool)) {
    const rawCmd =
      parsedArgs.command ?? parsedArgs.CommandLine ?? parsedArgs.cmd ?? parsedArgs.script;
    if (typeof rawCmd !== 'string') return null;
    const trimmed = rawCmd.trim();
    if (!trimmed || SHELL_UNSAFE_META_RE.test(trimmed)) return null;
    const collapsed = trimmed.replace(/\s+/g, ' ');
    if (!READ_ONLY_SHELL_CMD_RE.test(collapsed)) return null;
    if (/^find(?:\s|$)/i.test(collapsed) && FIND_MUTATING_FLAG_RE.test(collapsed)) return null;
    const normCwd = toolWorkingDirectory(parsedArgs);
    const rawShell = parsedArgs.shell ?? parsedArgs.Shell;
    const normShell = typeof rawShell === 'string' ? rawShell.trim().toLowerCase() : '';
    const shellScope = normShell ? `${normShell}@${normCwd}` : normCwd;
    const SHELL_IGNORED_META_KEYS = new Set([
      'command',
      'CommandLine',
      'cmd',
      'script',
      'cwd',
      'Cwd',
      'workdir',
      'workingDirectory',
      'working_directory',
      'dir',
      'shell',
      'Shell',
      'timeout',
      'timeoutMs',
      'WaitMsBeforeAsync',
      'toolSummary',
      'description',
    ]);
    /** @type {Record<string,unknown>} */
    const extraShellArgs = {};
    let hasExtraShellArgs = false;
    for (const k of Object.keys(parsedArgs)) {
      if (!SHELL_IGNORED_META_KEYS.has(k) && parsedArgs[k] !== undefined) {
        extraShellArgs[k] = parsedArgs[k];
        hasExtraShellArgs = true;
      }
    }
    const extraSuffix = hasExtraShellArgs ? `\0${JSON.stringify(canonicalizeJsonValue(extraShellArgs))}` : '';
    const label = collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed;
    return {
      key: `shell:${shellScope}\0${trimmed}${extraSuffix}`,
      label,
    };
  }

  return null;
}

/** @param {UniversalSnapshot} snapshot @param {number[]} nodes @param {number} minChars */
function deduplicateReadOnlyCommands(snapshot, nodes, minChars) {
  /** @type {Map<number,{seq:number,label:string,supersededBy:number}>} */
  const superseded = new Map();
  if (nodes.length < 2) return superseded;
  /** @type {Map<unknown,Call>} */
  const indexedCalls = new Map();
  /** @type {Map<string,{seq:number,label:string}[]>} */
  const bySignature = new Map();
  const directoryEpoch = createDirectoryEpoch(snapshot);
  const readCall = createSnapshotReader(snapshot, 'tool-call');
  for (const row of snapshot.visible) {
    const { seq, rawMeta: meta } = row;
    if (meta?.isToolCall && meta.callId) {
      indexedCalls.set(meta.callId, { seq, name: typeof meta.toolName === 'string' ? meta.toolName : undefined,
        arguments: meta.toolArguments });
      continue;
    }
    const message = summaryMessage(row);
    if (row.role === 'assistant' && Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (block?.type !== 'tool-call') continue;
        const id = block.id ?? block.callId;
        if (id) indexedCalls.set(id, { seq, name: block.name ?? block.toolName,
          arguments: block.arguments ?? block.args ?? block.input });
      }
      continue;
    }
    if (!toolResultMessage(row) || !message || message.isError === true) continue;
    const text = blocksToText(message.content ?? '');
    if (text.length < minChars) continue;
    if (isArchivedToolStubText(text)) continue;

    const category = classifyPersistedOutputCategory(text);
    if (category.hasFailureDiagnostics || (category.nonZeroExitCode !== null && category.nonZeroExitCode !== 0)) {
      continue;
    }

    const callId = message.toolCallId ?? message.source?.callId;
    let call = callId ? indexedCalls.get(callId) : null;
    const parents = meta?.sourceEventSeqs;
    if (!call && !meta?.inferredParents && Array.isArray(parents)) {
      for (let i = parents.length - 1; i >= 0; i--) {
        const parent = readCall(parents[i]);
        const fields = parent?.rawMeta;
        if (parent && fields?.isToolCall && (!callId || fields.callId === callId)) {
          call = { seq: parent.seq, name: typeof fields.toolName === 'string' ? fields.toolName : undefined,
            arguments: fields.toolArguments };
          break;
        }
      }
    }
    if (!call && typeof message.toolName === 'string') {
      call = { name: message.toolName, arguments: message.toolArguments ?? message.arguments };
    }
    if (!call) continue;

    const sig = readOnlyCommandSignature(call.name, call.arguments);
    if (!sig) continue;

    const key = directoryEpoch(call.seq ?? seq) + '\0' + sig.key;
    let list = bySignature.get(key);
    if (!list) {
      list = [];
      bySignature.set(key, list);
    }
    list.push({ seq, label: sig.label });
  }

  for (const list of bySignature.values()) {
    if (list.length < 2) continue;
    const latest = list[list.length - 1];
    for (let i = 0; i < list.length - 1; i += 1) {
      superseded.set(list[i].seq, {
        seq: list[i].seq,
        label: list[i].label,
        supersededBy: latest.seq,
      });
    }
  }
  return superseded;
}

/** @param {Measurement} measurement @param {number} seq @param {unknown} prevContent @param {unknown} nextContent */
function computeSavedTokens(measurement, seq, prevContent, nextContent) {
  const deltaTokens = Math.max(
    0,
    approxTokens(blocksToText(prevContent)) - approxTokens(blocksToText(nextContent)),
  );
  const scaledDelta = Math.round(deltaTokens * resolveNodeEffectiveScale(measurement, seq));
  const pricedNodeTokens = measurement?.pricedBySeq?.get?.(seq);
  return typeof pricedNodeTokens === 'number' && Number.isFinite(pricedNodeTokens)
    ? Math.min(pricedNodeTokens, scaledDelta)
    : scaledDelta;
}

/**
 * Plan 0-LLM expired-TTL microcompaction across live surface `tool` nodes.
 * Protects the newest `keepRecentTools` successful tool outputs and never touches
 * active user input, assistant, system, or error tool messages. Exact passive
 * snapshots can only follow a selected rewrite outside the protected tail.
 * @param {UniversalSnapshot|null} snapshot @param {Measurement} measurement @param {Options} options @param {MaskServices} services
 */
export function planMicrocompact(snapshot, measurement, options, services) {
  if (!snapshot) return null;
  const { computeBlockLineOffsets } = services;
  const visible = indexVisibleMessages(snapshot.visible);

  const compactionId = options?.compactionId;
  if (typeof compactionId !== 'string' || compactionId.length === 0) return null;
  if (options?.previewOnly !== true && snapshot.turnState.openTurn == null) return null;

  const nodes = snapshot.visible.map(row => row.seq);
  if (!Array.isArray(nodes) || nodes.length === 0) return null;

  const onlySeqs = options.onlySeqs instanceof Set && options.onlySeqs.size > 0 ? options.onlySeqs : null;
  const skipSeqs = options.skipSeqs instanceof Set && options.skipSeqs.size > 0 ? options.skipSeqs : null;
  const keepRecentTools =
    onlySeqs
      ? 0
      : options.keepRecentTools !== undefined && Number.isFinite(options.keepRecentTools) && options.keepRecentTools >= 0
        ? Math.floor(options.keepRecentTools)
        : DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS;
  const thresholdChars =
    options.thresholdChars !== undefined && Number.isFinite(options.thresholdChars) && options.thresholdChars > 0
      ? options.thresholdChars
      : DEFAULT_MICROCOMPACT_THRESHOLD_CHARS;
  const headChars =
    options.headChars !== undefined && Number.isFinite(options.headChars) && options.headChars >= 0
      ? options.headChars
      : DEFAULT_MICROCOMPACT_HEAD_CHARS;
  const tailChars =
    options.tailChars !== undefined && Number.isFinite(options.tailChars) && options.tailChars >= 0
      ? options.tailChars
      : DEFAULT_MICROCOMPACT_TAIL_CHARS;
  const repeatedReadMinChars =
    options.repeatedReadMinChars !== undefined && Number.isFinite(options.repeatedReadMinChars) && options.repeatedReadMinChars >= 0
      ? options.repeatedReadMinChars
      : DEFAULT_MICROCOMPACT_REPEATED_READ_MIN_CHARS;
  const maxBatchRefs =
    options.maxBatchRefs !== undefined && Number.isSafeInteger(options.maxBatchRefs) && options.maxBatchRefs > 0
      ? Math.min(options.maxBatchRefs, MAX_MASK_STAGE_REFS)
      : MAX_MASK_STAGE_REFS;

  // Protect the newest K successful tool outputs on the live surface.
  /** @type {Set<number>} */
  const hotToolSeqs = new Set();
  if (keepRecentTools > 0) {
    for (let i = nodes.length - 1; i >= 0 && hotToolSeqs.size < keepRecentTools; i -= 1) {
      const seq = nodes[i];
      const message = successfulToolResult(visible.get(seq));
      if (!message) continue;
      hotToolSeqs.add(seq);
    }
  }

  const liveSet = new Set(nodes);
  const surfaceIndexBySeq = new Map(nodes.map((seq, idx) => [seq, idx]));
  const candidates = [];
  const passASeqs = new Set();

  // Pass A: Deduplicate older same-path file reads across all nodes (so a read in
  // the protected hot tail can supersede an older duplicate read).
  const supersededReads = onlySeqs ? [] : deduplicateRepeatedFileReads(snapshot, nodes, { minChars: repeatedReadMinChars });
  for (const [seq, info] of supersededReads) {
    if (hotToolSeqs.has(seq) || !liveSet.has(seq) || (skipSeqs && skipSeqs.has(seq))) continue;
    const message = successfulToolResult(visible.get(seq));
    if (!message) continue;

    const textBlocks = message.content.filter(/** @returns {b is TextBlock} */ b => b && b.type === 'text' && typeof b.text === 'string');
    if (textBlocks.length === 0) continue;
    if (textBlocks.some((b) => isArchivedToolStubText(b.text)) || isArchivedToolStubText(blocksToText(message.content))) {
      continue;
    }

    const stats = inspectMaskSourceStats(snapshot, seq, maxBatchRefs);
    if (!Number.isFinite(stats.refs) || !Number.isFinite(stats.depth) || stats.depth >= MAX_MASK_SOURCE_DEPTH) {
      continue;
    }
    const targetRefs = stats.refs + 1;
    if (targetRefs > maxBatchRefs) continue;

    const nonText = message.content.filter((b) => !(b && b.type === 'text' && typeof b.text === 'string'));
    const stubText =
      `[Earlier read of ${info.path} at seq ${seq} superseded by seq ${info.supersededBy}; ` +
      `archived at ${compactionId} seq=${seq}. Call history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq} }) if exact output is needed.]`;
    const nextContent = [{ type: 'text', text: stubText }, ...nonText];

    const savedTokens = computeSavedTokens(measurement, seq, message.content, nextContent);
    if (savedTokens <= 0) continue;

    passASeqs.add(seq);
    candidates.push({ seq, nextContent, savedTokens, targetRefs, kind: 'repeated-read' });
  }

  // Pass A.2: Deduplicate identical successful idempotent read-only query commands
  // (e.g., identical git status/diff, ls, rg, grep outside the hot tail).
  const supersededCommands = onlySeqs ? [] : deduplicateReadOnlyCommands(snapshot, nodes, repeatedReadMinChars);
  for (const [seq, info] of supersededCommands) {
    if (passASeqs.has(seq) || hotToolSeqs.has(seq) || !liveSet.has(seq) || (skipSeqs && skipSeqs.has(seq))) continue;
    const message = successfulToolResult(visible.get(seq));
    if (!message) continue;

    const textBlocks = message.content.filter(/** @returns {b is TextBlock} */ b => b && b.type === 'text' && typeof b.text === 'string');
    if (textBlocks.length === 0) continue;
    if (textBlocks.some((b) => isArchivedToolStubText(b.text)) || isArchivedToolStubText(blocksToText(message.content))) {
      continue;
    }

    const stats = inspectMaskSourceStats(snapshot, seq, maxBatchRefs);
    if (!Number.isFinite(stats.refs) || !Number.isFinite(stats.depth) || stats.depth >= MAX_MASK_SOURCE_DEPTH) {
      continue;
    }
    const targetRefs = stats.refs + 1;
    if (targetRefs > maxBatchRefs) continue;

    const nonText = message.content.filter((b) => !(b && b.type === 'text' && typeof b.text === 'string'));
    const stubText =
      `[Earlier read-only command (${info.label}) at seq ${seq} superseded by seq ${info.supersededBy}; ` +
      `archived at ${compactionId} seq=${seq}. Call history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq} }) if exact output is needed.]`;
    const nextContent = [{ type: 'text', text: stubText }, ...nonText];

    const savedTokens = computeSavedTokens(measurement, seq, message.content, nextContent);
    if (savedTokens <= 0) continue;

    passASeqs.add(seq);
    candidates.push({ seq, nextContent, savedTokens, targetRefs, kind: 'repeated-read' });
  }

  // Pass B: Mask remaining older oversized successful tool outputs outside hotToolSeqs.
  for (const seq of nodes) {
    if (onlySeqs && !onlySeqs.has(seq)) continue;
    if (skipSeqs && skipSeqs.has(seq)) continue;
    if (hotToolSeqs.has(seq) || passASeqs.has(seq)) continue;
    const message = successfulToolResult(visible.get(seq));
    if (!message) continue;

    const stats = inspectMaskSourceStats(snapshot, seq, maxBatchRefs);
    if (!Number.isFinite(stats.refs) || !Number.isFinite(stats.depth) || stats.depth >= MAX_MASK_SOURCE_DEPTH) {
      continue;
    }
    const targetRefs = stats.refs + 1;
    if (targetRefs > maxBatchRefs) continue;

    const row = visible.get(seq);
    if (!row) continue;
    const { toolName, target } = extractToolLocator(snapshot, seq, row);
    const blockOffsets = computeBlockLineOffsets(message.content);
    let changed = false;
    const nextContent = message.content.map((block, idx) => {
      if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
      if (isArchivedToolStubText(block.text)) return block;
      const masked = formatMaskedToolText(block.text, {
        compactionId,
        seq,
        toolName,
        target,
        thresholdChars,
        headChars,
        tailChars,
        lineOffset: blockOffsets[idx] ?? 0,
      }, services);
      if (masked === null) return block;
      changed = true;
      return { ...block, text: masked };
    });
    if (!changed) continue;

    const savedTokens = computeSavedTokens(measurement, seq, message.content, nextContent);
    if (savedTokens <= 0) continue;

    candidates.push({ seq, nextContent, savedTokens, targetRefs, kind: 'masked-tool' });
  }

  candidates.sort((a, b) => (surfaceIndexBySeq.get(a.seq) ?? a.seq) - (surfaceIndexBySeq.get(b.seq) ?? b.seq));

  /** @type {Target[]} */
  const targets = [];
  const candidateSavedBySeq = new Map();
  let batchRefs = 0;
  let hasMore = false;
  let totalTokensSaved = 0;
  let totalCandidateTokensSaved = 0;
  let repeatedReadCount = 0;
  let maskedToolCount = 0;

  for (const candidate of candidates) {
    totalCandidateTokensSaved += candidate.savedTokens;
    candidateSavedBySeq.set(candidate.seq, candidate.savedTokens);
    if (batchRefs + candidate.targetRefs > maxBatchRefs) {
      hasMore = true;
      continue;
    }
    targets.push({
      seq: candidate.seq,
      nextContent: candidate.nextContent,
      savedTokens: candidate.savedTokens,
    });
    batchRefs += candidate.targetRefs;
    totalTokensSaved += candidate.savedTokens;
    if (candidate.kind === 'repeated-read') repeatedReadCount += 1;
    else maskedToolCount += 1;
  }

  if (targets.length === 0 || totalTokensSaved <= 0) return null;
  const plan = {
    compactionId,
    targets,
    totalTokensSaved,
    totalCandidateTokensSaved,
    candidateSavedBySeq,
    batchRefs,
    hasMore,
    repeatedReadCount,
    maskedToolCount,
    precision: measurement?.precision ?? 'heuristic',
  };
  if (options.onlySeqs != null || !measurement?.nodes || !snapshot.visible.some(row => row.kind === 'state-snapshot')) return plan;
  let range;
  try {
    range = selectCompactableRangeFromSnapshot(snapshot, measurement, options.retainTokens ?? 0, { protectOpenTurn: true });
  } catch {
    // A tool-only plan can survive a stale price table. Snapshot boundaries cannot.
    return plan;
  }
  const hotStart = hotToolSeqs.size ? nodes.findIndex(seq => hotToolSeqs.has(seq)) : nodes.length;
  const end = range ? Math.min(nodes.indexOf(range.end), hotStart - 1) : -1;
  return addRuntimeDuplicates(snapshot, measurement, plan, options, end, services);
}

/**
 * Resolve hot-tail protection size for Stage-1 pressure microcompaction
 * (smoothly shrinks to at most the newest 2 successful tool outputs).
 * @param {Policy} policy
 */
export function resolvePressureMicrocompactKeepRecentTools(policy) {
  const count = policy?.microcompactKeepRecentTools;
  const configured =
    count !== undefined && Number.isFinite(count) && count >= 0
      ? Math.floor(count)
      : DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS;
  return Math.min(configured, 2);
}

/**
 * Resolve Stage-1 hysteresis sweep watermarks from the snapshot compact spec:
 * - `lowWatermark`: ~68% of `thresholdTokens` so one sweep opens cache runway.
 * - `exitCeiling`: < 95% of `thresholdTokens` and strictly below `thresholdTokens`.
 * @param {Spec|null} spec
 */
export function resolveStage1Watermarks(spec) {
  const thresholdTokens =
    spec?.thresholdTokens !== undefined && Number.isFinite(spec.thresholdTokens) && spec.thresholdTokens > 0 ? spec.thresholdTokens : 0;
  const messageBudgetTokens =
    spec?.messageBudgetTokens !== undefined && Number.isFinite(spec.messageBudgetTokens) && spec.messageBudgetTokens > 0
      ? spec.messageBudgetTokens
      : Infinity;
  const lowWatermark = Math.floor(thresholdTokens * 0.68);
  const exitCeiling = Math.min(Math.max(0, thresholdTokens - 1), Math.floor(thresholdTokens * 0.95));
  return { lowWatermark, exitCeiling, thresholdTokens, messageBudgetTokens };
}

/** Return the effective BPE scale factor applied to node `seq` (defaults to 1).
 * @param {Measurement} measurement @param {number} seq */
export function resolveNodeEffectiveScale(measurement, seq) {
  const factor = measurement?.bpeDriftFactor;
  if (typeof factor === 'number' && Number.isFinite(factor) && factor > 0 && factor !== 1) {
    if (!measurement.bpeDriftScaledSeqs || measurement.bpeDriftScaledSeqs.has(seq)) {
      return factor;
    }
  }
  return 1;
}

// A snapshot may piggyback on a real tool rewrite, never shorten a cached
// prefix on its own. Both planners share these bounds and saving estimates.
/** @template {MaskPlan} Plan @param {UniversalSnapshot} snapshot @param {Measurement} measurement
 * @param {Plan} plan @param {Options} options @param {number} endIdx @param {MaskServices} services */
export function addRuntimeDuplicates(snapshot, measurement, plan, options, endIdx, services) {
  if (options.onlySeqs != null || !plan.targets.length) return plan;
  const nodes = snapshot.visible.map(row => row.seq);
  const selected = new Set(plan.targets.map(item => item.seq));
  const first = nodes.findIndex(seq => selected.has(seq));
  if (first < 0 || endIdx <= first) return plan;
  const duplicates = services.selectRepeatedContexts(snapshot, nodes.slice(first + 1));
  for (let index = first + 1; index <= endIdx; index++) {
    const seq = nodes[index];
    const supersededBySeq = duplicates.get(seq);
    if (supersededBySeq === undefined || options.skipSeqs?.has(seq)) continue;
    const original = summaryMessage(snapshot.visible[index]);
    if (!original) continue;
    const stub = services.buildStateStub(original, seq, supersededBySeq, plan.compactionId);
    if (services.byteLength(JSON.stringify(stub)) >= services.byteLength(JSON.stringify(original))) continue;
    const delta = estimateMessageContentTokens(original.role ?? 'user', original.content) -
      estimateMessageContentTokens(stub.role ?? 'user', stub.content);
    const savedTokens = Math.min(measurement.pricedBySeq?.get(seq) ?? Infinity,
      Math.round(delta * resolveNodeEffectiveScale(measurement, seq)));
    if (!(savedTokens > 0)) continue;
    plan.targets.push({ seq, supersededBySeq, savedTokens });
    plan.totalTokensSaved += savedTokens;
    plan.totalCandidateTokensSaved += savedTokens;
    plan.candidateSavedBySeq.set(seq, savedTokens);
  }
  if (duplicates.size) {
    const index = new Map(nodes.map((seq, i) => [seq, i]));
    plan.targets.sort((a, b) => (index.get(a.seq) ?? 0) - (index.get(b.seq) ?? 0));
  }
  return plan;
}

/**
 * Plan deterministic Stage-1 observation masking outside the retain tail.
 * Never writes to the snapshot or archive.
 */
/** @param {UniversalSnapshot|null} snapshot @param {Measurement} measurement @param {number} retainTokens
 * @param {Options} options @param {MaskServices} services */
export function planObservationMask(snapshot, measurement, retainTokens, options, services) {
  if (!snapshot || !measurement) return null;
  const { computeBlockLineOffsets } = services;
  const nodes = snapshot.visible.map(row => row.seq);
  if (!Array.isArray(nodes) || nodes.length === 0) return null;

  const compactionId = options.compactionId;
  if (typeof compactionId !== 'string' || compactionId.length === 0) return null;

  const onlySeqs = options.onlySeqs instanceof Set && options.onlySeqs.size > 0 ? options.onlySeqs : null;
  const skipSeqs = options.skipSeqs instanceof Set && options.skipSeqs.size > 0 ? options.skipSeqs : null;
  let range = null;
  let startIdx = 0;
  let endIdx = nodes.length - 1;
  if (!onlySeqs) {
    range = selectCompactableRangeFromSnapshot(snapshot, measurement, retainTokens ?? 0);
    if (!range) return null;
    startIdx = nodes.indexOf(range.start);
    endIdx = nodes.indexOf(range.end);
    if (startIdx < 0 || endIdx < startIdx) return null;
  }

  const thresholdChars = options.thresholdChars !== undefined && Number.isFinite(options.thresholdChars) ? options.thresholdChars : 4000;
  const headChars = options.headChars !== undefined && Number.isFinite(options.headChars) ? options.headChars : 300;
  const tailChars = options.tailChars !== undefined && Number.isFinite(options.tailChars) ? options.tailChars : 300;
  const maxBatchRefs =
    options.maxBatchRefs !== undefined && Number.isSafeInteger(options.maxBatchRefs) && options.maxBatchRefs > 0
      ? Math.min(options.maxBatchRefs, MAX_MASK_STAGE_REFS)
      : MAX_MASK_STAGE_REFS;

  /** @type {Target[]} */
  const targets = [];
  const candidateSavedBySeq = new Map();
  let batchRefs = 0;
  let hasMore = false;
  let totalTokensSaved = 0;
  let totalCandidateTokensSaved = 0;

  for (let i = startIdx; i <= endIdx; i += 1) {
    const seq = nodes[i];
    if (onlySeqs && !onlySeqs.has(seq)) continue;
    if (skipSeqs && skipSeqs.has(seq)) continue;
    const row = snapshot.visible[i];
    const message = successfulToolResult(row);
    if (!message) continue;

    // Skip individually invalid, unmappable, or over-depth tool results
    // rather than aborting observation masking for the entire span.
    const stats = inspectMaskSourceStats(snapshot, seq, maxBatchRefs);
    if (!Number.isFinite(stats.refs) || !Number.isFinite(stats.depth) || stats.depth >= MAX_MASK_SOURCE_DEPTH) {
      continue;
    }
    const targetRefs = stats.refs + 1;
    if (targetRefs > maxBatchRefs) continue;

    const { toolName, target } = extractToolLocator(snapshot, seq, row);
    const blockOffsets = computeBlockLineOffsets(message.content);
    let changed = false;
    const nextContent = message.content.map((block, idx) => {
      if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
      const masked = formatMaskedToolText(block.text, {
        compactionId,
        seq,
        toolName,
        target,
        thresholdChars,
        headChars,
        tailChars,
        lineOffset: blockOffsets[idx] ?? 0,
      }, services);
      if (masked === null) return block;
      changed = true;
      return { ...block, text: masked };
    });
    if (!changed) continue;

    const origTokens = estimateMessageContentTokens(message.role ?? 'tool', message.content);
    const nextTokens = estimateMessageContentTokens(message.role ?? 'tool', nextContent);
    const deltaTokens = Math.max(0, origTokens - nextTokens);
    const scaledDelta = Math.round(deltaTokens * resolveNodeEffectiveScale(measurement, seq));
    const pricedNodeTokens = measurement.pricedBySeq?.get(seq);
    const savedTokens =
      typeof pricedNodeTokens === 'number' && Number.isFinite(pricedNodeTokens)
        ? Math.min(pricedNodeTokens, scaledDelta)
        : scaledDelta;
    if (savedTokens <= 0) continue;

    totalCandidateTokensSaved += savedTokens;
    candidateSavedBySeq.set(seq, savedTokens);

    // Bound provenance ref count across SELECTED targets only so sessions with
    // >3,840 tool results can be masked cleanly across multiple passes, while
    // continuing to accumulate full-pool `totalCandidateTokensSaved`.
    if (batchRefs + targetRefs > maxBatchRefs) {
      hasMore = true;
      continue;
    }

    targets.push({ seq, nextContent, savedTokens });
    batchRefs += targetRefs;
    totalTokensSaved += savedTokens;
  }

  if (targets.length === 0 || totalTokensSaved <= 0) return null;
  const effectiveRange = range ?? { start: targets[0].seq, end: targets[targets.length - 1].seq };
  return addRuntimeDuplicates(snapshot, measurement, {
    compactionId,
    range: effectiveRange,
    targets,
    totalTokensSaved,
    totalCandidateTokensSaved,
    candidateSavedBySeq,
    batchRefs,
    hasMore,
    precision: measurement.precision ?? 'heuristic',
  }, options, endIdx, services);
}

/** @param {UniversalSnapshot} snapshot */
function pendingBatch(snapshot) {
  if (snapshot.history?.getPendingBatch) return snapshot.history.getPendingBatch();
  return snapshot.turnState.openTurn != null && snapshot.turnState.pendingBatch
    ? snapshot.turnState.pendingBatch : { resultSeqs: [] };
}

/** @param {UniversalSnapshot} snapshot @param {Set<number>} recall @param {PendingBatch} batch */
function collectUnservedParallelToolSeqs(snapshot, recall, batch) {
  if (!batch.resultSeqs.length) return [];
  const pending = new Set(batch.resultSeqs);
  const read = createSnapshotReader(snapshot, 'provenance');
  const results = [];
  for (const row of snapshot.visible) {
    if (recall.has(row.seq)) continue;
    if (pending.has(row.seq)) {
      results.push(row.seq);
      continue;
    }
    if (!toolResultMessage(row) || row.rawMeta?.sequenceMismatch) continue;
    /** @type {UniversalMessage|null} */
    let original = row;
    for (let depth = 0; depth < MAX_TOOL_SOURCE_DEPTH && original &&
        (original.rawMeta?.isReplacement || original.rawMeta?.replacementTargetSeq !== undefined); depth++) {
      original = resolveToolReplacementSource(original, read);
    }
    if (original && pending.has(original.seq)) results.push(row.seq);
  }
  return results;
}

/** @param {UniversalSnapshot} snapshot @param {UniversalMessage} row */
function inOpenTurn(snapshot, row) {
  const { openTurn, openTurnStartSeq } = snapshot.turnState;
  if (openTurn == null) return false;
  if (typeof row.rawMeta?.inOpenTurn === 'boolean') return row.rawMeta.inOpenTurn;
  return row.kind === 'message' && row.role !== 'system' &&
    (row.turn !== undefined ? row.turn === openTurn : row.seq === openTurnStartSeq);
}

/** @param {UniversalSnapshot} snapshot */
function collectOpenTurnRecallSeqs(snapshot) {
  const out = [];
  for (const row of snapshot.visible) {
    if (!inOpenTurn(snapshot, row) || !successfulToolResult(row)) continue;
    const { toolName } = extractToolLocator(snapshot, row.seq, row);
    if (RECALL_TOOL_NAMES.has(toolName.trim())) out.push(row.seq);
  }
  return out;
}

/** @param {Measurement} measurement */
function buildStage1TokenMap(measurement) {
  const tokensBySeq = new Map();
  if (measurement.pricedBySeq instanceof Map) {
    for (const [seq, tokens] of measurement.pricedBySeq) {
      if (Number.isFinite(seq) && Number.isFinite(tokens) && tokens >= 0) tokensBySeq.set(seq, tokens);
    }
  }
  for (const list of [measurement.nodes, measurement.pricedNodes]) {
    if (!Array.isArray(list)) continue;
    for (const node of list) {
      const tokens = Number.isFinite(node?.tokens) ? node.tokens : node?.heuristicTokens;
      if (Number.isFinite(node?.seq) && Number.isFinite(tokens) && tokens >= 0) {
        tokensBySeq.set(node.seq, tokens);
      }
    }
  }
  return tokensBySeq;
}

/** @param {UniversalSnapshot} snapshot @param {Measurement} measurement @param {number[]} nodes
 * @param {number} firstIdx @param {number} endIdx */
function computeStage1PrefixTokens(snapshot, measurement, nodes, firstIdx, endIdx) {
  const tokensBySeq = buildStage1TokenMap(measurement);
  let priorTokens = 0;
  for (let i = firstIdx; i < endIdx; i += 1) {
    const seq = nodes[i];
    const measured = tokensBySeq.get(seq);
    if (measured !== undefined) {
      priorTokens += measured;
    } else {
      const msg = summaryMessage(snapshot.visible[i]);
      priorTokens += approxTokens(blocksToText(msg?.content));
    }
  }
  return priorTokens;
}

/** @param {UniversalSnapshot} snapshot @param {Measurement} measurement @param {number} thresholdTokens */
function hasSubstantialPriorHistory(snapshot, measurement, thresholdTokens) {
  const { nodes, firstIdx, openTurnIdx } = resolveOpenTurnBoundary(snapshot);
  if (openTurnIdx === null || openTurnIdx - firstIdx < 2) return false;
  const priorTokens = computeStage1PrefixTokens(snapshot, measurement, nodes, firstIdx, openTurnIdx);
  const minPriorTokens =
    Number.isFinite(thresholdTokens) && thresholdTokens > 0
      ? Math.max(500, Math.floor(thresholdTokens * 0.2))
      : 500;
  return priorTokens >= minPriorTokens;
}

/** @param {{ messageBudgetTokens: number, thresholdTokens: number }} limits */
export function resolveStage1HardWallTokens({ messageBudgetTokens, thresholdTokens }) {
  const wall = Math.floor(messageBudgetTokens * 0.92);
  if (!(Number.isFinite(thresholdTokens) && thresholdTokens > 0) || wall > thresholdTokens) return wall;
  return Math.min(messageBudgetTokens, thresholdTokens + Math.ceil((messageBudgetTokens - thresholdTokens) * 0.5));
}

/** @param {{ messageBudgetTokens: number, thresholdTokens: number }} limits */
export function resolveParallelProtectionWallTokens({ messageBudgetTokens, thresholdTokens }) {
  const budgetWall = resolveStage1HardWallTokens({ messageBudgetTokens, thresholdTokens });
  if (!(Number.isFinite(thresholdTokens) && thresholdTokens > 0)) return budgetWall;
  return Math.min(budgetWall, Math.ceil(thresholdTokens * 1.22));
}

// An interrupted batch can precede the restored turn's first visible node.
/** @param {UniversalSnapshot} snapshot @param {Measurement} measurement @param {Spec} spec */
export function getProtectedParallelStartIndex(snapshot, measurement, spec) {
  const wall = resolveParallelProtectionWallTokens(resolveStage1Watermarks(spec));
  const hardTotal = measurement?.hardBudgetTotalTokens ?? measurement?.totalTokens;
  if (hardTotal === undefined || !(hardTotal < wall)) return null;
  const batch = pendingBatch(snapshot);
  if (!batch.resultSeqs.length) return null;
  const recall = new Set(collectOpenTurnRecallSeqs(snapshot));
  const [first] = collectUnservedParallelToolSeqs(snapshot, recall, batch);
  if (first === undefined) return null;
  const { nodes, firstIdx } = resolveOpenTurnBoundary(snapshot);
  let idx = nodes.indexOf(first);
  if (batch.inheritedStartSeq !== undefined) {
    const inherited = nodes.indexOf(batch.inheritedStartSeq);
    if (inherited >= firstIdx) idx = Math.min(idx, inherited);
  }
  // Truncated logs may lack a turn anchor. Preserve the declaring assistant.
  if (idx > firstIdx) {
    const balance = buildToolPairingPrefix(snapshot.visible);
    while (idx > firstIdx && balance[idx] !== 0) idx--;
  }
  return idx;
}

/** Read the first non-system node and open-turn start without changing the surface.
 * @param {UniversalSnapshot} snapshot */
export function resolveOpenTurnBoundary(snapshot) {
  const nodes = snapshot.visible.map(row => row.seq);
  const firstIdx = snapshot.visible[0]?.role === 'system' ? 1 : 0;
  const anchor = snapshot.turnState.openTurnStartSeq;
  const index = anchor == null ? snapshot.visible.findIndex(row => inOpenTurn(snapshot, row)) : nodes.indexOf(anchor);
  return { nodes, firstIdx, openTurnIdx: index >= firstIdx ? index : null };
}

/** Return the exclusive Stage 2 boundary for pending parallel results, or null if unprotected.
 * @param {UniversalSnapshot} snapshot @param {Measurement} measurement @param {Spec} spec */
export function resolveProtectedParallelBoundary(snapshot, measurement, spec) {
  const parallelStart = getProtectedParallelStartIndex(snapshot, measurement, spec);
  if (parallelStart === null) return null;
  const { nodes, firstIdx, openTurnIdx } = resolveOpenTurnBoundary(snapshot);
  // After an interrupted turn, the pending results may precede the new turn.
  return { nodes, firstIdx, parallelStart, openTurnIdx, boundaryIdx: Math.min(openTurnIdx ?? Infinity, parallelStart) };
}

/** Inspect a surface prefix without mutating it. Two checkpoints can be folded together.
 * @param {PrefixSource} source @param {number[]} nodes @param {number} [endIdx] */
export function inspectCheckpointOnlyPrefix(source, nodes, endIdx = nodes.length) {
  const visible = 'visible' in source ? indexVisibleMessages(source.visible) : source;
  let checkpointCount = 0;
  for (let i = 0; i < endIdx; i += 1) {
    const row = visible.get(nodes[i]);
    if (i === 0 && row?.role === 'system') continue;
    if (row?.kind === 'foreign-fold' || row?.rawMeta?.scriptCheckpoint) continue;
    if (row?.kind !== 'checkpoint') return null;
    if (++checkpointCount > 1) return null;
  }
  return { checkpointCount };
}

/** A protected tail leaves no work for Stage 2 if only the last checkpoint precedes it.
 * @param {PrefixSource} source @param {Boundary} boundary */
export function hasParallelPrefixHistory(source, { nodes, firstIdx, boundaryIdx }) {
  return boundaryIdx > firstIdx && !inspectCheckpointOnlyPrefix(source, nodes, boundaryIdx);
}

/** Even removing this prefix entirely would leave pressure and may cost more than it saves.
 * @param {number} totalTokens @param {number} prefixTokens @param {Spec} spec @param {Policy} policy @param {Margin} estimateOpenTurnCheckpointMargin */
export function isTinyParallelPrefix(totalTokens, prefixTokens, spec, policy, estimateOpenTurnCheckpointMargin) {
  if (!spec || !Number.isFinite(spec.thresholdTokens)) return false;
  return totalTokens - prefixTokens >= spec.thresholdTokens &&
    prefixTokens <= estimateOpenTurnCheckpointMargin(policy, spec);
}

/** @param {UniversalSnapshot} snapshot @param {Measurement} measurement @param {Spec} spec @param {Policy} policy @param {SweepServices} services */
function inferStage2CandidateAvailability(snapshot, measurement, spec, policy, services) {
  const boundary = resolveProtectedParallelBoundary(snapshot, measurement, spec);
  if (!boundary) return true;
  if (!hasParallelPrefixHistory(snapshot, boundary)) return false;
  const { nodes, firstIdx, boundaryIdx } = boundary;
  const prefixTokens = computeStage1PrefixTokens(snapshot, measurement, nodes, firstIdx, boundaryIdx);
  return !isTinyParallelPrefix(measurement.totalTokens ?? 0, prefixTokens, spec, policy, services.estimateOpenTurnCheckpointMargin);
}

// Both planners can select the same output. Count it once, including candidates
// beyond the first commit's reference budget.
/** @param {(MaskPlan|null)[]} plans */
function computeStage1Savings(plans) {
  const savedBySeq = new Map();
  for (const plan of plans) {
    if (!plan) continue;
    const candidates = plan.candidateSavedBySeq;
    for (const [seq, saved] of candidates) {
      if (saved > (savedBySeq.get(seq) ?? 0)) savedBySeq.set(seq, saved);
    }
  }
  let estimatedTotalSaved = 0;
  for (const saved of savedBySeq.values()) estimatedTotalSaved += saved;
  return { savedBySeq, estimatedTotalSaved };
}

/** @param {Spec} spec @param {number} largeWindowThresholdTokens */
function isStage1CacheRoiEligibleWindow(spec, largeWindowThresholdTokens) {
  const effectiveWindow = spec?.workingWindow ?? spec?.contextWindow ?? 0;
  const thresholdTokens = spec?.thresholdTokens ?? 0;
  return effectiveWindow >= largeWindowThresholdTokens || thresholdTokens >= STAGE1_CACHE_ROI_MIN_THRESHOLD_TOKENS;
}

/** @param {Spec|null} spec @param {Policy} policy */
function resolveStage1MinSuffixRewriteTokens(spec, policy) {
  const floor = policy?.stage1MinSuffixRewriteTokens;
  if (typeof floor === 'number' && Number.isInteger(floor) && floor >= 0) return floor;
  const thresholdTokens = spec?.thresholdTokens ?? 0;
  if (!(Number.isFinite(thresholdTokens) && thresholdTokens > 0)) {
    return STAGE1_MAX_SUFFIX_REWRITE_FLOOR_TOKENS;
  }
  return Math.min(
    STAGE1_MAX_SUFFIX_REWRITE_FLOOR_TOKENS,
    Math.floor(thresholdTokens * STAGE1_SUFFIX_REWRITE_THRESHOLD_RATIO),
  );
}

/** @param {Policy} policy */
function resolveStage1MaxCacheRewriteRatio(policy) {
  const ratio = policy?.stage1MaxCacheRewriteRatio;
  return typeof ratio === 'number' && Number.isFinite(ratio) && ratio >= 0.25 && ratio <= 20
    ? ratio : STAGE1_MAX_CACHE_REWRITE_RATIO;
}

// A replacement seq can be newer than its neighbours. Only surface order
// determines which prefix survives and which remaining tokens must be repriced.
/** @param {{nodes:number[],measurement:Measurement,savedBySeq:Map<number,number>,estimatedTotalSaved:number,
 * rawSufficient:boolean,mode:string,policy:Policy,spec:Spec|null,atWall:boolean,hasStage2Candidates?:boolean,
 * watermarks:ReturnType<typeof resolveStage1Watermarks>|null}} inputs @param {SweepServices} services */
function evaluateStage1CacheRoi({
  nodes, measurement, savedBySeq, estimatedTotalSaved, rawSufficient,
  mode, policy, spec, atWall, hasStage2Candidates, watermarks,
}, { largeWindowThresholdTokens, resolveEffectiveMinimumReductionRatio }) {
  let invalidatedSuffixTokens = 0;
  const earliestCandidateIdx = savedBySeq.size ? nodes.findIndex(seq => savedBySeq.has(seq)) : -1;
  if (earliestCandidateIdx >= 0) {
    const tokensBySeq = buildStage1TokenMap(measurement);
    let suffixTokens = 0;
    for (let i = earliestCandidateIdx; i < nodes.length; i++) suffixTokens += tokensBySeq.get(nodes[i]) ?? 0;
    invalidatedSuffixTokens = Math.max(0, suffixTokens - estimatedTotalSaved);
  }
  const { totalTokens = 0 } = measurement;
  if (!rawSufficient || !spec || !watermarks || mode !== 'pressure' || atWall || hasStage2Candidates === false) {
    return { skippedForLowCacheRoi: false, invalidatedSuffixTokens };
  }
  // An explicit saving target applies even to a cheap rewrite. Both gates
  // yield to rescue when the hard wall is near or no deeper span exists.
  const minimum = policy.stage1MinReductionRatio;
  const belowMinimum = typeof minimum === 'number' && Number.isFinite(minimum) &&
    minimum >= 0.05 && minimum <= 0.8 && estimatedTotalSaved < Math.round(totalTokens * minimum);
  const expensiveRewrite =
    isStage1CacheRoiEligibleWindow(spec, largeWindowThresholdTokens) &&
    policy.cachePreservePrefix !== false &&
    totalTokens - estimatedTotalSaved > watermarks.lowWatermark &&
    estimatedTotalSaved < Math.round(totalTokens * resolveEffectiveMinimumReductionRatio(policy, spec)) &&
    invalidatedSuffixTokens >= resolveStage1MinSuffixRewriteTokens(spec, policy) &&
    invalidatedSuffixTokens > estimatedTotalSaved * resolveStage1MaxCacheRewriteRatio(policy);
  return { skippedForLowCacheRoi: belowMinimum || expensiveRewrite, invalidatedSuffixTokens };
}

/**
 * Shared Stage-1 preview & planning helper consumed identically by foreground pressure
 * sweep, manual pre-masking, and background session-memory skip gating.
 * Returns plans and cache estimates without writing to the snapshot or archive.
 * @param {SweepInput} inputs @param {SweepServices} services
 */
export function estimateStage1Sweep({
  snapshot,
  measurement,
  retainTokens = 0,
  policy,
  spec = null,
  mode = 'pressure',
  hasStage2Candidates,
  protectUnservedParallel = mode === 'pressure',
  compactionId = 'preview-stage1-check',
  previewOnly = false,
  maxBatchRefs,
} = {}, services) {
  const watermarks = spec ? resolveStage1Watermarks(spec) : null;
  if (!snapshot || !measurement || !policy || policy.archiveEnabled === false) {
    return {
      microPlan: null,
      maskPlan: null,
      estimatedTotalSaved: 0,
      candidateSeqCount: 0,
      watermarks,
      hardWallTokens: Infinity,
      skippedForLowCacheRoi: false,
      invalidatedSuffixTokens: 0,
      deferForParallel: false,
      sufficient: false,
      shouldEnter: false,
      hasCandidates: false,
    };
  }

  const refOpt = maxBatchRefs !== undefined && Number.isSafeInteger(maxBatchRefs) && maxBatchRefs > 0 ? { maxBatchRefs } : {};

  const totalTokens = measurement?.totalTokens ?? 0;
  const hardTotal = measurement?.hardBudgetTotalTokens ?? totalTokens;
  const limits = watermarks ?? resolveStage1Watermarks(spec);
  const { messageBudgetTokens, thresholdTokens } = limits;
  const hardWallTokens = resolveStage1HardWallTokens(limits);
  const parallelWallTokens = resolveParallelProtectionWallTokens(limits);

  const openTurnRecallSeqs = collectOpenTurnRecallSeqs(snapshot);
  // Release ordinary results at the wall even when there are older candidates.
  // Recall outputs still follow their independent last-resort policy below.
  const skipSeqs = new Set(openTurnRecallSeqs);
  const parallel = protectUnservedParallel ? collectUnservedParallelToolSeqs(snapshot, skipSeqs, pendingBatch(snapshot)) : [];
  const atBudgetWall = hardTotal >= hardWallTokens;
  const atParallelWall = hardTotal >= parallelWallTokens;
  const atParallelRescueWall = atParallelWall && parallel.length > 0;
  if (!atParallelWall) for (const seq of parallel) skipSeqs.add(seq);
  const runSweep = (/** @type {Filters} */ filterOpt) => {
    const mPlan =
      mode === 'pressure' && policy.microcompactEnabled !== false
        ? planMicrocompact(snapshot, measurement, {
            compactionId,
            retainTokens,
            keepRecentTools: atParallelRescueWall ? 0 : resolvePressureMicrocompactKeepRecentTools(policy),
            thresholdChars: policy.microcompactThresholdChars,
            headChars: policy.microcompactHeadChars,
            tailChars: policy.microcompactTailChars,
            repeatedReadMinChars: policy.microcompactRepeatedReadMinChars,
            previewOnly,
            ...refOpt,
            ...filterOpt,
          }, services)
        : null;
    const oPlan =
      policy.observationMaskingEnabled !== false
        ? planObservationMask(snapshot, measurement, retainTokens, {
            compactionId,
            thresholdChars: policy.observationMaskThresholdChars,
            headChars: policy.observationMaskHeadChars,
            tailChars: policy.observationMaskTailChars,
            ...refOpt,
            ...filterOpt,
          }, services)
        : null;
    return { microPlan: mPlan, maskPlan: oPlan };
  };

  let { microPlan, maskPlan } = runSweep({ skipSeqs });
  let usedPass2OpenTurnRecall = false;
  const priorHistoryAvailable =
    openTurnRecallSeqs.length > 0 && hasSubstantialPriorHistory(snapshot, measurement, thresholdTokens);

  if (!microPlan && !maskPlan && openTurnRecallSeqs.length > 0 && atBudgetWall) {
    const pass2Sets = [];
    if (openTurnRecallSeqs.length > 1) {
      pass2Sets.push(new Set(openTurnRecallSeqs.slice(0, -1)));
      if (!priorHistoryAvailable) {
        pass2Sets.push(new Set(openTurnRecallSeqs));
      }
    } else if (!priorHistoryAvailable) {
      pass2Sets.push(new Set(openTurnRecallSeqs));
    }
    for (const candidateSet of pass2Sets) {
      const next = runSweep({ onlySeqs: candidateSet });
      if (next.microPlan || next.maskPlan) {
        microPlan = next.microPlan;
        maskPlan = next.maskPlan;
        usedPass2OpenTurnRecall = true;
        break;
      }
    }
  }

  const { savedBySeq, estimatedTotalSaved } = computeStage1Savings([microPlan, maskPlan]);
  const rawSufficient = Boolean(
    watermarks &&
      estimatedTotalSaved > 0 &&
      totalTokens - estimatedTotalSaved <= watermarks.exitCeiling &&
      hardTotal - estimatedTotalSaved < watermarks.messageBudgetTokens,
  );
  // Background JIT previews run before foreground admission has selected a span.
  if (spec && hasStage2Candidates === undefined && rawSufficient && mode === 'pressure' && !atBudgetWall && !atParallelRescueWall) {
    hasStage2Candidates = inferStage2CandidateAvailability(snapshot, measurement, spec, policy, services);
  }
  const { skippedForLowCacheRoi, invalidatedSuffixTokens } = evaluateStage1CacheRoi({
    nodes: snapshot.visible.map(row => row.seq), measurement, savedBySeq, estimatedTotalSaved, rawSufficient,
    mode, policy, spec, atWall: atBudgetWall || atParallelRescueWall, hasStage2Candidates, watermarks,
  }, services);
  const sufficient = rawSufficient && !skippedForLowCacheRoi;
  const shouldEnter = Boolean(
    watermarks &&
      estimatedTotalSaved > 0 &&
      (sufficient ||
        (atBudgetWall &&
          !(usedPass2OpenTurnRecall && priorHistoryAvailable && hardTotal < messageBudgetTokens)) ||
        (atParallelRescueWall && !usedPass2OpenTurnRecall)),
  );

  const deferForParallel = !atParallelWall && parallel.length > 0 && !shouldEnter && !skippedForLowCacheRoi;
  return {
    microPlan: deferForParallel ? null : microPlan,
    maskPlan: deferForParallel ? null : maskPlan,
    estimatedTotalSaved,
    candidateSeqCount: savedBySeq.size,
    watermarks,
    hardWallTokens,
    parallelWallTokens,
    skippedForLowCacheRoi,
    invalidatedSuffixTokens,
    sufficient,
    shouldEnter,
    deferForParallel,
    hasCandidates: !deferForParallel && Boolean(microPlan || maskPlan),
  };
}
