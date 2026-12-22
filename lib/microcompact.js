// Zero-LLM microcompact planner & committer and shared Stage 1 pressure admission.
// Protects the newest K successful tool outputs in the live surface tail,
// deduplicates older repeated file reads (even when superseded by a read in
// the protected tail), and masks older oversized successful tool results.

import { estimateOpenTurnCheckpointMargin } from './cache-policy.js';
import { resolveEffectiveMinimumReductionRatio } from './config.js';
import { LARGE_WINDOW_THRESHOLD_TOKENS } from './settings-schema.js';
import { isExternalFoldEvent } from './foreign-fold.js';
import { MAX_TOOL_SOURCE_DEPTH, resolveToolReplacementSource } from './history-source.js';
import { approxTokens, blocksToText } from './meter.js';
import { classifyPersistedOutputCategory } from './persisted-output.js';
import { isExternalScriptCheckpoint } from './progress-facts.js';
import {
  findOpenTurnSurfaceStartIndex,
  inspectCompactionEntryState,
  isEventInOpenTurn,
  systemHead,
  selectCompactableRange,
  toolPairingBalancedBefore,
} from './region.js';
import { createDirectoryEpoch, deduplicateRepeatedFileReads, toolWorkingDirectory } from './reference-input.js';
import { computeBlockLineOffsets } from './tool-preview.js';
import {
  MAX_MASK_SOURCE_DEPTH,
  MAX_MASK_STAGE_REFS,
  commitObservationMask,
  addRuntimeDuplicates,
  deriveToolResultMessage,
  extractToolLocator,
  formatMaskedToolText,
  inspectMaskSourceStats,
  isArchivedToolStubText,
  planObservationMask,
  resolveNodeEffectiveScale,
  resolveStage1Watermarks,
} from './observation-mask.js';

export { resolveStage1Watermarks };

const RECALL_TOOL_NAMES = new Set(['history_list', 'history_search', 'history_read']);
const STAGE1_MIN_SUFFIX_REWRITE_TOKENS = 65536;
const STAGE1_MAX_CACHE_REWRITE_RATIO = 4;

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

function canonicalizeJsonValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeJsonValue(item));
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalizeJsonValue(value[k]);
  }
  return out;
}

function parseCallArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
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

function deduplicateReadOnlyCommands(session, nodes, minChars) {
  const superseded = new Map();
  if (!session || typeof session.eventAt !== 'function' || !Array.isArray(nodes) || nodes.length < 2) {
    return superseded;
  }

  const indexedCalls = new Map();
  const bySignature = new Map();
  const directoryEpoch = createDirectoryEpoch(session);

  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (!event || typeof event !== 'object') continue;

    if (event.type === 'tool/call' && event.data?.callId) {
      indexedCalls.set(event.data.callId, {
        seq,
        name: event.data.name ?? event.data.toolName,
        arguments: event.data.arguments ?? event.data.args ?? event.data.input,
      });
      continue;
    }

    const message =
      typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : event.data?.message ?? event.data;

    if (event.type === 'assistant/message' && Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (block?.type === 'tool-call') {
          const cid = block.id ?? block.callId;
          if (cid) {
            indexedCalls.set(cid, {
              seq,
              name: block.name ?? block.toolName,
              arguments: block.arguments ?? block.args ?? block.input,
            });
          }
        }
      }
      continue;
    }

    if (event.type !== 'tool/result' || !message || message.isError === true) continue;
    const text = blocksToText(message.content ?? '');
    if (text.length < minChars) continue;
    if (isArchivedToolStubText(text)) continue;

    const category = classifyPersistedOutputCategory(text, { isError: message.isError === true });
    if (category.hasFailureDiagnostics || (category.nonZeroExitCode !== null && category.nonZeroExitCode !== 0)) {
      continue;
    }

    const callId = message.toolCallId ?? message.source?.callId;
    let call = callId ? indexedCalls.get(callId) : null;
    if (!call && Array.isArray(event.sourceEventSeqs)) {
      for (let i = event.sourceEventSeqs.length - 1; i >= 0; i -= 1) {
        const src = session.eventAt(event.sourceEventSeqs[i]);
        if (src?.type === 'tool/call' && (!callId || src.data?.callId === callId)) {
          call = { seq: src.seq, name: src.data?.name ?? src.data?.toolName, arguments: src.data?.arguments ?? src.data?.args };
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
 * Plan 0-LLM expired-TTL microcompaction across live surface `tool/result` nodes.
 * Protects the newest `keepRecentTools` successful tool outputs and never touches
 * active user input, assistant, system, or error tool messages. Exact passive
 * snapshots can only follow a selected rewrite outside the protected tail.
 */
export function planMicrocompact(session, measurement, options = {}) {
  if (!session || typeof session.eventAt !== 'function') return null;

  const compactionId = options?.compactionId;
  if (typeof compactionId !== 'string' || compactionId.length === 0) return null;
  if (options?.previewOnly !== true && inspectCompactionEntryState(session).openTurn === null) return null;

  const nodes = session.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return null;

  const onlySeqs = options.onlySeqs instanceof Set && options.onlySeqs.size > 0 ? options.onlySeqs : null;
  const skipSeqs = options.skipSeqs instanceof Set && options.skipSeqs.size > 0 ? options.skipSeqs : null;
  const keepRecentTools =
    onlySeqs
      ? 0
      : Number.isFinite(options.keepRecentTools) && options.keepRecentTools >= 0
        ? Math.floor(options.keepRecentTools)
        : DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS;
  const thresholdChars =
    Number.isFinite(options.thresholdChars) && options.thresholdChars > 0
      ? options.thresholdChars
      : DEFAULT_MICROCOMPACT_THRESHOLD_CHARS;
  const headChars =
    Number.isFinite(options.headChars) && options.headChars >= 0
      ? options.headChars
      : DEFAULT_MICROCOMPACT_HEAD_CHARS;
  const tailChars =
    Number.isFinite(options.tailChars) && options.tailChars >= 0
      ? options.tailChars
      : DEFAULT_MICROCOMPACT_TAIL_CHARS;
  const repeatedReadMinChars =
    Number.isFinite(options.repeatedReadMinChars) && options.repeatedReadMinChars >= 0
      ? options.repeatedReadMinChars
      : DEFAULT_MICROCOMPACT_REPEATED_READ_MIN_CHARS;
  const maxBatchRefs =
    Number.isSafeInteger(options.maxBatchRefs) && options.maxBatchRefs > 0
      ? Math.min(options.maxBatchRefs, MAX_MASK_STAGE_REFS)
      : MAX_MASK_STAGE_REFS;

  // Protect the newest K successful tool/result outputs on the live surface.
  const hotToolSeqs = new Set();
  if (keepRecentTools > 0) {
    for (let i = nodes.length - 1; i >= 0 && hotToolSeqs.size < keepRecentTools; i -= 1) {
      const seq = nodes[i];
      const event = session.eventAt(seq);
      if (!event || event.type !== 'tool/result') continue;
      const message = deriveToolResultMessage(session, event);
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
  const supersededReads = onlySeqs ? new Map() : deduplicateRepeatedFileReads(session, nodes, { minChars: repeatedReadMinChars });
  for (const [seq, info] of supersededReads) {
    if (hotToolSeqs.has(seq) || !liveSet.has(seq) || (skipSeqs && skipSeqs.has(seq))) continue;
    const event = session.eventAt(seq);
    if (!event || event.type !== 'tool/result') continue;
    const message = deriveToolResultMessage(session, event);
    if (!message) continue;

    const textBlocks = message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string');
    if (textBlocks.length === 0) continue;
    if (textBlocks.some((b) => isArchivedToolStubText(b.text)) || isArchivedToolStubText(blocksToText(message.content))) {
      continue;
    }

    const stats = inspectMaskSourceStats(session, seq, maxBatchRefs);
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
  const supersededCommands = onlySeqs ? new Map() : deduplicateReadOnlyCommands(session, nodes, repeatedReadMinChars);
  for (const [seq, info] of supersededCommands) {
    if (passASeqs.has(seq) || hotToolSeqs.has(seq) || !liveSet.has(seq) || (skipSeqs && skipSeqs.has(seq))) continue;
    const event = session.eventAt(seq);
    if (!event || event.type !== 'tool/result') continue;
    const message = deriveToolResultMessage(session, event);
    if (!message) continue;

    const textBlocks = message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string');
    if (textBlocks.length === 0) continue;
    if (textBlocks.some((b) => isArchivedToolStubText(b.text)) || isArchivedToolStubText(blocksToText(message.content))) {
      continue;
    }

    const stats = inspectMaskSourceStats(session, seq, maxBatchRefs);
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
    const event = session.eventAt(seq);
    if (!event || event.type !== 'tool/result') continue;
    const message = deriveToolResultMessage(session, event);
    if (!message) continue;

    const stats = inspectMaskSourceStats(session, seq, maxBatchRefs);
    if (!Number.isFinite(stats.refs) || !Number.isFinite(stats.depth) || stats.depth >= MAX_MASK_SOURCE_DEPTH) {
      continue;
    }
    const targetRefs = stats.refs + 1;
    if (targetRefs > maxBatchRefs) continue;

    const { toolName, target } = extractToolLocator(session, seq, event);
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
      });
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
  if (options.onlySeqs != null || !measurement?.nodes || !nodes.some(seq =>
    session.eventAt(seq)?.data?.source?.kind === 'runtime-context')) return plan;
  let range;
  try {
    range = selectCompactableRange(session, measurement, options.retainTokens ?? 0, { protectOpenTurn: true });
  } catch {
    // A tool-only plan can survive a stale price table. Snapshot boundaries cannot.
    return plan;
  }
  const hotStart = hotToolSeqs.size ? surfaceIndexBySeq.get([...hotToolSeqs].at(-1)) : nodes.length;
  const end = range ? Math.min(surfaceIndexBySeq.get(range.end), hotStart - 1) : -1;
  return addRuntimeDuplicates(session, measurement, plan, options, end);
}

/**
 * Resolve hot-tail protection size for Stage-1 pressure microcompaction
 * (smoothly shrinks to at most the newest 2 successful tool outputs).
 */
export function resolvePressureMicrocompactKeepRecentTools(policy) {
  const configured =
    Number.isFinite(policy?.microcompactKeepRecentTools) && policy.microcompactKeepRecentTools >= 0
      ? Math.floor(policy.microcompactKeepRecentTools)
      : DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOLS;
  return Math.min(configured, 2);
}

function isPendingTurnContext(event) {
  if (event.type !== 'user/message') return false;
  const message = event.data?.message ?? event.data;
  return message?.source?.kind === 'runtime-context' ||
    (message?.source?.kind === 'retry' && !message.content?.length);
}

const INTERRUPTED_TURN_END_KINDS = new Set(['interrupted', 'error', 'aborted']);

function isTurnProgressEvent(event, allowContext = true) {
  if (!event || event.type === 'turn/end') return true;
  if (event.surfaceOp?.op === 'replace') return false;
  if (event.type === 'user/message') return !allowContext || !isPendingTurnContext(event);
  return event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'tool/result';
}

// Maintenance and request metadata do not prove the model saw a result.
// Only an empty retry can inherit work from the immediately preceding turn.
function resolvePendingBatchTail(session, { openTurnSeq, openTurn }) {
  const current = { turn: openTurn, end: session.seq };
  if (openTurnSeq <= 0) return current;
  for (let seq = session.seq - 1; seq > openTurnSeq; seq--) {
    if (isTurnProgressEvent(session.eventAt(seq))) return current;
  }
  for (let seq = openTurnSeq - 1; seq >= 0; seq--) {
    const event = session.eventAt(seq);
    if (event?.type === 'turn/end' && INTERRUPTED_TURN_END_KINDS.has(event.data?.reason?.kind)) {
      return { turn: event.data.turn, end: seq };
    }
    if (event?.type === 'turn/start' || isTurnProgressEvent(event, false)) break;
  }
  return current;
}

function isPendingToolResult(session, seq, pending) {
  if (pending.has(seq)) return true;
  let event = session.eventAt(seq);
  if (event?.type !== 'tool/result' || event.seq !== seq) return false;
  for (let depth = 0; depth < MAX_TOOL_SOURCE_DEPTH && event?.surfaceOp?.op === 'replace'; depth++) {
    event = resolveToolReplacementSource(event, index => session.eventAt(index));
  }
  return pending.has(event?.seq);
}

// A call batch belongs to the last model dispatch. Read the log because DSH
// does not put tool/call on the surface, and replacements can have newer seqs
// than the assistant that already consumed their originals.
function collectUnservedParallelToolSeqs(session, entryState, { recallSeqs, batchTail } = {}) {
  if (entryState.openTurn === null) return [];
  const results = new Map();
  let calls = new Set();
  let step;
  let reachedPreviousBatch = false;
  const { turn, end } = batchTail ?? resolvePendingBatchTail(session, entryState);
  for (let seq = end - 1; seq >= 0; seq--) {
    const event = session.eventAt(seq);
    if (!event || event.type === 'turn/start' || event.type === 'turn/end') break;
    if (!isTurnProgressEvent(event)) continue;
    const { type, data } = event;
    if (type === 'assistant/message') {
      const blocks = data?.message?.content ?? data?.content;
      if (!Array.isArray(blocks)) break;
      const declared = blocks.filter(block => block?.type === 'tool-call').map(block => block.id ?? block.callId);
      if (declared.length) calls = new Set(declared.filter(Boolean));
      break;
    }
    if (type === 'user/message') break;
    if (type !== 'tool/call' && type !== 'tool/result') continue;
    if (data?.turn != null && data.turn !== turn) break;
    if (step != null && data?.step != null && step !== data.step) break;
    step ??= data?.step;
    if (type === 'tool/call') {
      if (!reachedPreviousBatch && data?.callId) calls.add(data.callId);
      continue;
    }
    // Without a declaring message, never combine successive serial batches.
    if (calls.size) reachedPreviousBatch = true;
    const message = deriveToolResultMessage(session, event);
    const id = message?.toolCallId ?? message?.source?.callId;
    if (id && !results.has(id)) results.set(id, seq);
  }
  if (calls.size < 2) return [];
  const pending = new Set([...calls].map(id => results.get(id)).filter(Number.isSafeInteger));
  // Recall bursts retain their own oldest-first rescue policy in both stages.
  const recall = recallSeqs ?? new Set(collectOpenTurnRecallSeqs(session, entryState));
  return (session.surface?.nodes ?? []).filter(seq => !recall.has(seq) && isPendingToolResult(session, seq, pending));
}

function collectOpenTurnRecallSeqs(session, entryState) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0 || typeof session?.eventAt !== 'function') return [];
  if (entryState.openTurn === null) return [];
  const out = [];
  for (const seq of nodes) {
    if (!isEventInOpenTurn(session, seq, entryState)) continue;
    const event = session.eventAt(seq);
    if (!event || event.type !== 'tool/result') continue;
    const message = deriveToolResultMessage(session, event);
    if (!message) continue;
    const { toolName } = extractToolLocator(session, seq, event);
    if (RECALL_TOOL_NAMES.has(String(toolName ?? '').trim())) {
      out.push(seq);
    }
  }
  return out;
}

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

function computeStage1PrefixTokens(session, measurement, nodes, firstIdx, endIdx) {
  const tokensBySeq = buildStage1TokenMap(measurement);
  let priorTokens = 0;
  for (let i = firstIdx; i < endIdx; i += 1) {
    const seq = nodes[i];
    const measured = tokensBySeq.get(seq);
    if (measured !== undefined) {
      priorTokens += measured;
    } else if (typeof session?.eventAt === 'function' && typeof session?.deriveEventMessage === 'function') {
      const msg = session.deriveEventMessage(session.eventAt(seq));
      priorTokens += approxTokens(blocksToText(msg?.content));
    }
  }
  return priorTokens;
}

function hasSubstantialPriorHistory(session, measurement, thresholdTokens) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return false;
  const firstIdx = systemHead(session, nodes[0]) ? 1 : 0;
  const openTurnIdx = findOpenTurnSurfaceStartIndex(session, nodes, firstIdx);
  if (openTurnIdx === null || openTurnIdx - firstIdx < 2) return false;
  const priorTokens = computeStage1PrefixTokens(session, measurement, nodes, firstIdx, openTurnIdx);
  const minPriorTokens =
    Number.isFinite(thresholdTokens) && thresholdTokens > 0
      ? Math.max(500, Math.floor(thresholdTokens * 0.2))
      : 500;
  return priorTokens >= minPriorTokens;
}

function resolveStage1HardWallTokens({ messageBudgetTokens, thresholdTokens }) {
  const wall = Math.floor(messageBudgetTokens * 0.92);
  if (thresholdTokens <= 0 || wall > thresholdTokens) return wall;
  return Math.min(messageBudgetTokens, thresholdTokens + Math.ceil((messageBudgetTokens - thresholdTokens) * 0.5));
}

// An interrupted batch can precede the restored turn's first visible node.
export function getProtectedParallelStartIndex(session, measurement, spec) {
  if (!(measurement?.totalTokens < resolveStage1HardWallTokens(resolveStage1Watermarks(spec)))) return null;
  const entryState = inspectCompactionEntryState(session);
  const tail = resolvePendingBatchTail(session, entryState);
  const [first] = collectUnservedParallelToolSeqs(session, entryState, { batchTail: tail });
  if (first === undefined) return null;
  const nodes = session.surface.nodes;
  const firstIdx = systemHead(session, nodes[0]) ? 1 : 0;
  let idx = nodes.indexOf(first);
  if (tail.turn !== entryState.openTurn) {
    for (let seq = tail.end - 1; seq >= 0; seq--) {
      const event = session.eventAt(seq);
      if (!event || event.type === 'turn/end') break;
      if (event.type !== 'turn/start') continue;
      if (event.data?.turn === tail.turn) {
        const turn = { openTurn: tail.turn, openTurnSeq: seq };
        idx = Math.min(idx, findOpenTurnSurfaceStartIndex(session, nodes, firstIdx, turn) ?? idx);
      }
      break;
    }
  }
  // Truncated logs may lack turn/start. Never separate results from the declaring assistant.
  while (idx > firstIdx && !toolPairingBalancedBefore(session, nodes[idx])) idx--;
  return idx;
}

/** Read the first non-system node and open-turn start without changing the surface. */
export function resolveOpenTurnBoundary(session) {
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  const firstIdx = nodes.length && systemHead(session, nodes[0]) ? 1 : 0;
  return { nodes, firstIdx, openTurnIdx: findOpenTurnSurfaceStartIndex(session, nodes, firstIdx) };
}

/** Return the exclusive Stage 2 boundary for pending parallel results, or null if unprotected. */
export function resolveProtectedParallelBoundary(session, measurement, spec) {
  const parallelStart = getProtectedParallelStartIndex(session, measurement, spec);
  if (parallelStart === null) return null;
  const { nodes, firstIdx, openTurnIdx } = resolveOpenTurnBoundary(session);
  // After an interrupted turn, the pending results may precede the new turn.
  return { nodes, firstIdx, parallelStart, openTurnIdx, boundaryIdx: Math.min(openTurnIdx ?? Infinity, parallelStart) };
}

/** Inspect a surface prefix without mutating it. Two checkpoints can be folded together. */
export function inspectCheckpointOnlyPrefix(session, nodes, endIdx = nodes.length) {
  let checkpointCount = 0;
  for (let i = 0; i < endIdx; i += 1) {
    if (i === 0 && systemHead(session, nodes[i])) continue;
    const ev = session.eventAt(nodes[i]);
    if (isExternalFoldEvent(ev, session) || isExternalScriptCheckpoint(ev)) continue;
    if (ev?.type !== 'user/message' || ev.data?.source?.kind !== 'compact-checkpoint') return null;
    if (++checkpointCount > 1) return null;
  }
  return { checkpointCount };
}

/** A protected tail leaves no work for Stage 2 if only the last checkpoint precedes it. */
export function hasParallelPrefixHistory(session, { nodes, firstIdx, boundaryIdx }) {
  return boundaryIdx > firstIdx && !inspectCheckpointOnlyPrefix(session, nodes, boundaryIdx);
}

/** Even removing this prefix entirely would leave pressure and may cost more than it saves. */
export function isTinyParallelPrefix(totalTokens, prefixTokens, spec, policy) {
  if (!Number.isFinite(spec?.thresholdTokens)) return false;
  return totalTokens - prefixTokens >= spec.thresholdTokens &&
    prefixTokens <= estimateOpenTurnCheckpointMargin(policy, spec);
}

function inferStage2CandidateAvailability(session, measurement, spec, policy) {
  const boundary = resolveProtectedParallelBoundary(session, measurement, spec);
  if (!boundary) return true;
  if (!hasParallelPrefixHistory(session, boundary)) return false;
  const { nodes, firstIdx, boundaryIdx } = boundary;
  const prefixTokens = computeStage1PrefixTokens(session, measurement, nodes, firstIdx, boundaryIdx);
  return !isTinyParallelPrefix(measurement.totalTokens, prefixTokens, spec, policy);
}

// Both planners can select the same output. Count it once, including candidates
// beyond the first commit's reference budget.
function computeStage1Savings(plans) {
  const savedBySeq = new Map();
  for (const plan of plans) {
    if (!plan) continue;
    const candidates = plan.candidateSavedBySeq instanceof Map
      ? plan.candidateSavedBySeq
      : (plan.targets ?? []).map(target => [target.seq, target.savedTokens]);
    for (const [seq, saved] of candidates) {
      if (saved > (savedBySeq.get(seq) ?? 0)) savedBySeq.set(seq, saved);
    }
  }
  let estimatedTotalSaved = 0;
  for (const saved of savedBySeq.values()) estimatedTotalSaved += saved;
  return { savedBySeq, estimatedTotalSaved };
}

function isLargeWindowCacheRoiScope(spec) {
  const effectiveWindow = spec?.workingWindow ?? spec?.contextWindow ?? 0;
  return effectiveWindow >= LARGE_WINDOW_THRESHOLD_TOKENS || (spec?.thresholdTokens ?? 0) >= 256000;
}

// A replacement seq can be newer than its neighbours. Only surface order
// determines which prefix survives and which remaining tokens must be repriced.
function evaluateStage1CacheRoi({
  nodes, measurement, savedBySeq, estimatedTotalSaved, rawSufficient,
  mode, policy, spec, atWall, hasStage2Candidates, watermarks,
}) {
  let invalidatedSuffixTokens = 0;
  const earliestCandidateIdx = savedBySeq.size ? nodes.findIndex(seq => savedBySeq.has(seq)) : -1;
  if (earliestCandidateIdx >= 0) {
    const tokensBySeq = buildStage1TokenMap(measurement);
    let suffixTokens = 0;
    for (let i = earliestCandidateIdx; i < nodes.length; i++) suffixTokens += tokensBySeq.get(nodes[i]) ?? 0;
    invalidatedSuffixTokens = Math.max(0, suffixTokens - estimatedTotalSaved);
  }
  const { totalTokens } = measurement;
  const skippedForLowCacheRoi =
    rawSufficient &&
    isLargeWindowCacheRoiScope(spec) &&
    mode === 'pressure' &&
    policy.cachePreservePrefix !== false &&
    !atWall &&
    hasStage2Candidates !== false &&
    totalTokens - estimatedTotalSaved > watermarks.lowWatermark &&
    estimatedTotalSaved < Math.round(totalTokens * resolveEffectiveMinimumReductionRatio(policy, spec)) &&
    invalidatedSuffixTokens >= STAGE1_MIN_SUFFIX_REWRITE_TOKENS &&
    invalidatedSuffixTokens > estimatedTotalSaved * STAGE1_MAX_CACHE_REWRITE_RATIO;
  return { skippedForLowCacheRoi, invalidatedSuffixTokens };
}

/**
 * Shared Stage-1 preview & planning helper consumed identically by foreground pressure
 * sweep, manual pre-masking, and background session-memory skip gating.
 * Returns plans and cache estimates without writing to the session or archive.
 */
export function estimateStage1Sweep({
  session,
  measurement,
  retainTokens,
  policy,
  spec = null,
  mode = 'pressure',
  hasStage2Candidates,
  protectUnservedParallel = mode === 'pressure',
  compactionId = 'preview-stage1-check',
  previewOnly = false,
  maxBatchRefs,
} = {}) {
  const watermarks = spec ? resolveStage1Watermarks(spec) : null;
  if (!session || !measurement || !policy || policy.archiveEnabled === false) {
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

  const refOpt = Number.isSafeInteger(maxBatchRefs) && maxBatchRefs > 0 ? { maxBatchRefs } : {};

  const totalTokens = measurement?.totalTokens ?? 0;
  const limits = watermarks ?? resolveStage1Watermarks(spec);
  const { messageBudgetTokens, thresholdTokens } = limits;
  const hardWallTokens = resolveStage1HardWallTokens(limits);

  const entryState = inspectCompactionEntryState(session);
  const openTurnRecallSeqs = collectOpenTurnRecallSeqs(session, entryState);
  // Release ordinary results at the wall even when there are older candidates.
  // Recall outputs still follow their independent last-resort policy below.
  const skipSeqs = new Set(openTurnRecallSeqs);
  const parallel = protectUnservedParallel ? collectUnservedParallelToolSeqs(session, entryState, { recallSeqs: skipSeqs }) : [];
  const atWall = totalTokens >= hardWallTokens;
  if (!atWall) for (const seq of parallel) skipSeqs.add(seq);
  const runSweep = (filterOpt) => {
    const mPlan =
      mode === 'pressure' && policy.microcompactEnabled !== false
        ? planMicrocompact(session, measurement, {
            compactionId,
            retainTokens,
            keepRecentTools: atWall && parallel.length ? 0 : resolvePressureMicrocompactKeepRecentTools(policy),
            thresholdChars: policy.microcompactThresholdChars,
            headChars: policy.microcompactHeadChars,
            tailChars: policy.microcompactTailChars,
            repeatedReadMinChars: policy.microcompactRepeatedReadMinChars,
            previewOnly,
            ...refOpt,
            ...filterOpt,
          })
        : null;
    const oPlan =
      policy.observationMaskingEnabled !== false
        ? planObservationMask(session, measurement, retainTokens, {
            compactionId,
            thresholdChars: policy.observationMaskThresholdChars,
            headChars: policy.observationMaskHeadChars,
            tailChars: policy.observationMaskTailChars,
            ...refOpt,
            ...filterOpt,
          })
        : null;
    return { microPlan: mPlan, maskPlan: oPlan };
  };

  let { microPlan, maskPlan } = runSweep({ skipSeqs });
  let usedPass2OpenTurnRecall = false;
  const priorHistoryAvailable =
    openTurnRecallSeqs.length > 0 && hasSubstantialPriorHistory(session, measurement, thresholdTokens);

  if (!microPlan && !maskPlan && openTurnRecallSeqs.length > 0 && atWall) {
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
      totalTokens - estimatedTotalSaved < watermarks.messageBudgetTokens,
  );
  // Background JIT previews run before foreground admission has selected a span.
  if (hasStage2Candidates === undefined && rawSufficient && mode === 'pressure' && !atWall) {
    hasStage2Candidates = inferStage2CandidateAvailability(session, measurement, spec, policy);
  }
  const { skippedForLowCacheRoi, invalidatedSuffixTokens } = evaluateStage1CacheRoi({
    nodes: session.surface?.nodes, measurement, savedBySeq, estimatedTotalSaved, rawSufficient,
    mode, policy, spec, atWall, hasStage2Candidates, watermarks,
  });
  const sufficient = rawSufficient && !skippedForLowCacheRoi;
  const shouldEnter = Boolean(
    watermarks &&
      estimatedTotalSaved > 0 &&
      (sufficient ||
        (atWall &&
          !(usedPass2OpenTurnRecall && priorHistoryAvailable && totalTokens < messageBudgetTokens))),
  );

  const deferForParallel = !atWall && parallel.length > 0 && !shouldEnter && !skippedForLowCacheRoi;
  return {
    microPlan: deferForParallel ? null : microPlan,
    maskPlan: deferForParallel ? null : maskPlan,
    estimatedTotalSaved,
    candidateSeqCount: savedBySeq.size,
    watermarks,
    hardWallTokens,
    skippedForLowCacheRoi,
    invalidatedSuffixTokens,
    sufficient,
    shouldEnter,
    deferForParallel,
    hasCandidates: !deferForParallel && Boolean(microPlan || maskPlan),
  };
}

/**
 * Archive targeted tool outputs and commit microcompact surface replacements.
 */
export async function commitMicrocompact({ session, plan, archive, log, flushSession, signal } = {}) {
  const committed = await commitObservationMask({ session, plan, archive, log, flushSession, signal });
  if (!committed) return null;
  return {
    ...committed,
    repeatedReadCount: plan.repeatedReadCount ?? 0,
    maskedToolCount: plan.maskedToolCount ?? 0,
  };
}
