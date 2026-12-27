// A spill only covers new results beyond the most recent model or turn boundary.
import { approxTokens } from './meter.js';
import { summaryMessage } from './reference-input.js';
import { inspectToolSourceBudget, toolResultMessage } from './history-source.js';
import { createSnapshotReader, indexVisibleMessages } from './types.js';

/** @import { UniversalSnapshot, UniversalMessage, UniversalBlock } from './types.js' */
/** @import { ReferenceServices } from './reference-input.js' */
/**
 * @typedef {Pick<ReferenceServices,'byteLength'|'codePointLength'|'sliceCodePointsStart'|'sliceCodePointsEnd'> &
 *   {computeBlockLineOffsets:(blocks:readonly UniversalBlock[])=>number[],
 *    buildToolPreview:(text:string,options:{toolName:string,target:string,lineOffset:number,headChars:number,tailChars:number})=>
 *      {kind:string,keptChars:number,head:string,middle?:string,tail:string}|null}} OutputServices
 * @typedef {{thresholdChars?:number,headChars?:number,tailChars?:number,maxBatchRefs?:number,compactionId:string}} MaskOptions
 * @typedef {MaskOptions & {toolName?:string,target?:string,seq:number,lineOffset?:number,markerPrefix?:string}} PreviewOptions
 * @typedef {MaskOptions & {explicitThreshold?:boolean,categoryThresholds?:Record<string,number>}} SpillOptions
 * @typedef {{name?:unknown,toolName?:unknown,args?:unknown,arguments?:unknown,input?:unknown}} Call
 */

export const OBSERVATION_MASK_MARKER = '[Output masked; archived at ';
export const PERSISTED_OUTPUT_MARKER = '[Large tool output persisted; archived at ';
export const MICROCOMPACT_SUPERSEDED_MARKER = '[Earlier read of ';
export const MICROCOMPACT_COMMAND_SUPERSEDED_MARKER = '[Earlier read-only command ';

/** Check whether `text` already contains an archive-backed masked/persisted/superseded stub. */
export function isArchivedToolStubText(/** @type {unknown} */ text) {
  if (typeof text !== 'string') return false;
  return (
    text.includes(OBSERVATION_MASK_MARKER) ||
    text.includes(PERSISTED_OUTPUT_MARKER) ||
    (text.includes(MICROCOMPACT_SUPERSEDED_MARKER) && text.includes('history_read(')) ||
    (text.includes(MICROCOMPACT_COMMAND_SUPERSEDED_MARKER) && text.includes('history_read('))
  );
}

export const LOCATOR_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target_file',
  'targetFile',
  'TargetFile',
  'AbsolutePath',
  'absolute_path',
  'file',
  'filename',
  'DirectoryPath',
  'directory',
  'pattern',
  'Pattern',
  'query',
  'command',
  'CommandLine',
  'url',
];

/** @param {readonly UniversalBlock[]|undefined} blocks @param {unknown} callId @returns {Call|undefined} */
function getCallBlock(blocks, callId) {
  if (!Array.isArray(blocks)) return;
  return blocks.find(block => block?.type === 'tool-call' &&
    (!callId || block.callId === callId || block.id === callId));
}

/** @param {UniversalMessage|null|undefined} message @param {unknown} callId */
function findMessageCall(message, callId) {
  if (!message || message.kind === 'foreign-fold') return;
  return getCallBlock(message.blocks, callId) ?? getCallBlock(message.rawBlocks, callId);
}

/** @param {UniversalSnapshot} snapshot @param {number} seq @param {UniversalMessage} [result] @returns {Call|undefined} */
export function findSnapshotCall(snapshot, seq, result) {
  const read = createSnapshotReader(snapshot, 'locator');
  const row = result ?? read(seq);
  const block = /** @type {Record<string,unknown>|undefined} */ (row?.blocks?.find(item => item.type === 'tool-result'));
  const meta = row?.rawMeta ?? row?.source?.rawMeta;
  const callId = block?.callId ?? block?.id ?? meta?.callId ?? meta?.toolCallId ??
    /** @type {{callId?:unknown}|undefined} */ (meta?.source)?.callId ?? row?.source?.rawMeta?.callId;
  const parents = meta?.sourceEventSeqs;
  if (Array.isArray(parents)) {
    for (let index = parents.length - 1; index >= 0; index--) {
      const call = findMessageCall(read(parents[index]), callId);
      if (call) return call;
    }
  }
  if (callId && Number.isSafeInteger(seq)) {
    const end = snapshot.visible.findIndex(message => message.seq === seq);
    for (let index = (end < 0 ? snapshot.visible.length : end) - 1; index >= 0; index--) {
      const call = findMessageCall(snapshot.visible[index], callId);
      if (call) return call;
    }
    if (snapshot.history) {
      for (let previous = seq - 1; previous >= Math.max(0, seq - 32); previous--) {
        const call = findMessageCall(read(previous), callId);
        if (call) return call;
      }
    }
  }
  const fallback = /** @type {Record<string,unknown>|undefined} */ (meta?.toolCall ?? meta);
  return {
    name: block?.name ?? block?.toolName ?? fallback?.toolName ?? fallback?.name,
    args: block?.args ?? block?.arguments ?? block?.input ?? fallback?.toolArguments ??
      fallback?.args ?? fallback?.arguments ?? fallback?.input,
  };
}

/** @param {UniversalSnapshot} snapshot @param {number} seq @param {UniversalMessage} row */
export function extractToolLocator(snapshot, seq, row) {
  return snapshot.history?.getToolLocator?.(seq) ?? formatToolLocator(findSnapshotCall(snapshot, seq, row));
}

/** @param {Call|undefined} call */
export function formatToolLocator(call) {
  const name = call?.toolName ?? call?.name;
  const toolName = typeof name === 'string' ? name : '';
  let args = call?.args ?? call?.arguments ?? call?.input;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = undefined;
    }
  }
  let target = '';
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    for (const key of LOCATOR_KEYS) {
      const value = /** @type {Record<string,unknown>} */ (args)[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        target = value.trim().slice(0, 120);
        break;
      }
    }
  }
  return { toolName, target };
}

export const MAX_MASK_SOURCE_DEPTH = 63;
export const MAX_MASK_STAGE_REFS = 3840;

/** @param {unknown} blocks */
export function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
}

/** @param {UniversalMessage|null|undefined} row */
export function successfulToolResult(row) {
  if (!row || !toolResultMessage(row) || row.rawMeta?.isError || row.rawMeta?.invalidResultContent) return null;
  const message = summaryMessage(row.rawMeta?.missingProjection && row.rawMeta.messageFields
    ? { ...row, rawMeta: { ...row.rawMeta, missingProjection: false } } : row);
  if (!message || message.isError === true || !Array.isArray(message.content)) return null;
  return { ...message, content: /** @type {UniversalBlock[]} */ (message.content) };
}

/** A replacement adds one more edge. Invalid ancestry only excludes that candidate.
 * @param {UniversalSnapshot} snapshot @param {number} seq @param {number} [refLimit] */
export function inspectMaskSourceStats(snapshot, seq, refLimit = MAX_MASK_STAGE_REFS) {
  const root = createSnapshotReader(snapshot, 'provenance')(seq);
  if (!root || (!toolResultMessage(root) && !root.rawMeta?.isToolCall)) return { depth: Infinity, refs: Infinity };
  const state = inspectToolSourceBudget(snapshot, [seq], { maxRefs: refLimit, maxDepth: MAX_MASK_SOURCE_DEPTH });
  if (state.error && typeof state.error === 'object' && 'code' in state.error &&
      state.error.code === 'SNAPSHOT_VERSION_MISMATCH') throw state.error;
  if (!state.ok && state.reason !== 'depth') return { depth: Infinity, refs: Infinity };
  return { depth: state.ok && state.maxDepth < MAX_MASK_SOURCE_DEPTH ? state.maxDepth : Infinity, refs: state.refs };
}

/** @param {string} text @param {PreviewOptions} options @param {OutputServices} services */
export function formatMaskedToolText(text, options, services) {
  const { codePointLength, buildToolPreview, sliceCodePointsStart, sliceCodePointsEnd, byteLength } = services;
  const {
    compactionId,
    seq,
    toolName = '',
    target = '',
    thresholdChars = 4000,
    headChars = 300,
    tailChars = 300,
    lineOffset = 0,
    markerPrefix = OBSERVATION_MASK_MARKER,
  } = options;
  const minChars = Number.isFinite(thresholdChars) ? thresholdChars : 0;
  if (typeof text !== 'string' || text.length < minChars) return null;
  if (isArchivedToolStubText(text)) return null;
  const totalChars = codePointLength(text);
  if (totalChars < minChars) return null;

  const safeHead = Number.isFinite(headChars) && headChars > 0 ? Math.floor(headChars) : 0;
  const safeTail = Number.isFinite(tailChars) && tailChars > 0 ? Math.floor(tailChars) : 0;
  const prefix = typeof markerPrefix === 'string' && markerPrefix.length > 0 ? markerPrefix : OBSERVATION_MASK_MARKER;
  const locator = typeof target === 'string' ? target.replace(/[\r\n]+/g, ' ') : target;
  const meta = [toolName, locator ? JSON.stringify(locator) : ''].filter(Boolean).join(' ').replace(/[\r\n]+/g, ' ');
  const origTokens = approxTokens(text);
  const origBytes = byteLength(text);

  const preview = buildToolPreview(text, {
    headChars: safeHead,
    tailChars: safeTail,
    toolName,
    target,
    lineOffset,
  });
  if (preview) {
    const omitted = Math.max(0, totalChars - preview.keptChars);
    if (omitted > 0) {
      const marker =
        `${prefix}${compactionId} seq=${seq}` +
        `${meta ? ` (${meta})` : ''}; preview=${preview.kind}; omitted ${omitted} chars of ${totalChars}. ` +
        `Call history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq} }) with lineStart/lineEnd or pattern for slices (1-based [L#] physical lines), or batch seqs via history_read({ seqs: [...] }).]`;
      const masked = [preview.head, marker, preview.middle, preview.tail].filter(Boolean).join('\n');
      if (approxTokens(masked) < origTokens && byteLength(masked) < origBytes) {
        return masked;
      }
    }
  }

  const head = safeHead > 0 ? sliceCodePointsStart(text, Math.min(safeHead, totalChars)) : '';
  const keptHead = Math.min(safeHead, totalChars);
  const tailStart = Math.max(keptHead, totalChars - safeTail);
  const tailCount = totalChars - tailStart;
  const tail = safeTail > 0 && tailCount > 0 ? sliceCodePointsEnd(text, tailCount) : '';
  const omitted = Math.max(0, totalChars - keptHead - tailCount);
  if (omitted <= 0) return null;

  const marker =
    `${prefix}${compactionId} seq=${seq}` +
    `${meta ? ` (${meta})` : ''}; omitted ${omitted} chars of ${totalChars}. ` +
    `Call history_read({ compactionId: ${JSON.stringify(compactionId)}, seq: ${seq} }) with lineStart/lineEnd or pattern for slices, or batch seqs via history_read({ seqs: [...] }).]`;
  const masked = `${head ? `${head}\n` : ''}${marker}${tail ? `\n${tail}` : ''}`;
  if (approxTokens(masked) >= origTokens || byteLength(masked) >= origBytes) return null;
  return masked;
}

export const DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS = 32768;
export const PERSISTED_OUTPUT_CATEGORY_CANDIDATE_CHARS = 24576;
export const DEFAULT_PERSISTED_OUTPUT_HEAD_CHARS = 1200;
export const DEFAULT_PERSISTED_OUTPUT_TAIL_CHARS = 1200;

export const DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS = Object.freeze({
  'error-or-failure': DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  code: DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  unknown: DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  'test-pass-flood': DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  'build-log': DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
  'search-list': DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS,
});

const READ_CODE_TOOL_NAMES = new Set(['read_file', 'read', 'view_file', 'view', 'open_file', 'cat']);
const CODE_TARGET_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.mts', '.cts', '.jsx', '.ts', '.tsx',
  '.py', '.pyi', '.go', '.rs', '.java', '.kt', '.kts', '.scala',
  '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx',
  '.cs', '.rb', '.php', '.swift', '.sql', '.yaml', '.yml', '.json', '.toml',
  '.css', '.scss', '.html', '.xml',
]);
const TRAILING_EXIT_CODE_RE = /(?:^|\s)(?:\[exit\s+code:\s*(-?\d+)\]|exited\s+with\s+(?:code|status)\s+(-?\d+))/i;
const BENIGN_ZERO_COUNT_RE = /(?:\b0+\s+(?:failed|errors?|failures?|warnings?)\b|\b(?:failed|errors?|failures?|warnings?)\s*[:=]\s*0+\b)/gi;
const FAILURE_DIAGNOSTIC_RE =
  /(?:\b(?:AssertionError|Traceback \(most recent call last\)|UnhandledPromiseRejection|Command failed|Segmentation fault|ENOENT|EACCES|ECONNREFUSED|panicked at|FATAL|ERRORS!)\b|\b[A-Za-z_][A-Za-z0-9_]{0,48}(?:Error|Exception):\s+\S|\berror\s+TS\d+:|\berror\[[A-Z]\d+\]:|\bnpm\s+ERR!|\bpanic:\s*\S|^\s*(?:FAIL|FAILED)\b|^---\s*FAIL:|^FAIL\t|\bnot ok\s+\d+|^\s*[✕×]\s+|\b[1-9]\d*\s+failed\b|\bfailed\s*[:=]\s*[1-9]\d*|\bFAILED\s*\()/;
const CODE_SYNTAX_LINE_RE =
  /^\s*(?:export\s+(?:async\s+)?(?:function|const|class|default|interface|type)\b|import\s+.*from\s+['"]|(?:async\s+)?function\s+\w+|class\s+\w+|const\s+\w+\s*=|let\s+\w+\s*=|def\s+\w+\s*\(|fn\s+\w+\s*\(|struct\s+\w+|interface\s+\w+)/;
const NUMBERED_CODE_LINE_RE = /^\s*\d{1,6}\s*(?::|\||→)\s+\S/;
const TEST_PASS_LINE_RE =
  /^\s*(?:PASS\b|ok\s+\d+\b|[✓✔]\s+\S|---\s*PASS:|.*\.\.\.\s*ok\s*$|.*\bPASSED\b|TAP version \d+)/;
const BUILD_LOG_LINE_RE =
  /^\s*(?:Compiling|Building|Bundling|Transforming|Rendering|Linking|Downloading|Installing|Copying|Creating|Cleaning|Generating|Added\s+\d+\s+packages|added\s+\d+\s+packages|\[\d+\/\d+\]|[✓✔]\s+built\s+in|\b(?:webpack|vite|esbuild|tsc|rollup)\b)/i;
const GREP_HIT_LINE_RE = /^([^\s:][^:\r\n]{1,220}\.[a-z0-9]{1,8}):\d+(?::\d+)?:/i;
const PATH_LIST_LINE_RE = /^(?:\.{0,2}[/\\])?[\w./\\-]+\.[a-z0-9]{1,8}$/i;

/**
 * Conservatively classify a non-archived tail tool output by content (never blindly by tool name
 * and never trusting literal `[exit code: 0]` text as proof of success).
 *
 * @param {string} text
 * @param {{ toolName?: string, target?: string, isError?: boolean }} [meta]
 * @returns {{ category: 'error-or-failure' | 'code' | 'test-pass-flood' | 'build-log' | 'search-list' | 'unknown', hasFailureDiagnostics: boolean, nonZeroExitCode: number | null, reason: string }}
 */
export function classifyPersistedOutputCategory(text, { toolName = '', target = '', isError = false } = {}) {
  if (isError === true) {
    return {
      category: 'error-or-failure',
      hasFailureDiagnostics: true,
      nonZeroExitCode: null,
      reason: 'is-error-flag',
    };
  }
  const raw = typeof text === 'string' ? text : '';
  const lines = raw.split(/\r?\n/);

  // Check trailing non-empty lines for shell `[exit code: N]` marker.
  // A non-zero exit code forces conservative 32768 even when isError is false.
  // A literal `[exit code: 0]` is NEVER treated as trusted proof of success.
  let checkedTail = 0;
  for (let i = lines.length - 1; i >= 0 && checkedTail < 5; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    checkedTail += 1;
    const match = TRAILING_EXIT_CODE_RE.exec(line);
    if (match) {
      const code = Number(match[1] ?? match[2]);
      if (Number.isInteger(code) && code !== 0) {
        return {
          category: 'error-or-failure',
          hasFailureDiagnostics: true,
          nonZeroExitCode: code,
          reason: 'nonzero-exit-code',
        };
      }
    }
  }

  let codeSyntaxLines = 0;
  let numberedCodeLines = 0;
  let testPassLines = 0;
  let buildLogLines = 0;
  let grepHitLines = 0;
  let pathListLines = 0;
  const distinctGrepFiles = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const scrubbed = line.replace(BENIGN_ZERO_COUNT_RE, ' ');
    if (FAILURE_DIAGNOSTIC_RE.test(scrubbed)) {
      return {
        category: 'error-or-failure',
        hasFailureDiagnostics: true,
        nonZeroExitCode: null,
        reason: 'failure-diagnostics',
      };
    }
    if (CODE_SYNTAX_LINE_RE.test(line)) codeSyntaxLines += 1;
    if (NUMBERED_CODE_LINE_RE.test(line)) numberedCodeLines += 1;
    if (TEST_PASS_LINE_RE.test(line)) testPassLines += 1;
    if (BUILD_LOG_LINE_RE.test(line)) buildLogLines += 1;
    const grepMatch = GREP_HIT_LINE_RE.exec(line.trim());
    if (grepMatch) {
      grepHitLines += 1;
      if (distinctGrepFiles.size < 8) distinctGrepFiles.add(grepMatch[1]);
    } else if (PATH_LIST_LINE_RE.test(line.trim())) {
      pathListLines += 1;
    }
  }

  const normalizedTool = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  const file = typeof target === 'string' ? target.trim().split(/[\\/]/).filter(Boolean).at(-1) ?? '' : '';
  const targetExt = file.lastIndexOf('.') > 0 ? file.slice(file.lastIndexOf('.')).toLowerCase() : '';
  if (
    READ_CODE_TOOL_NAMES.has(normalizedTool) ||
    CODE_TARGET_EXTS.has(targetExt) ||
    codeSyntaxLines >= 8 ||
    (numberedCodeLines >= 10 && distinctGrepFiles.size <= 1)
  ) {
    return {
      category: 'code',
      hasFailureDiagnostics: false,
      nonZeroExitCode: null,
      reason: 'source-code',
    };
  }

  if (testPassLines >= 8) {
    return {
      category: 'test-pass-flood',
      hasFailureDiagnostics: false,
      nonZeroExitCode: null,
      reason: 'test-pass-signature',
    };
  }
  if (buildLogLines >= 8) {
    return {
      category: 'build-log',
      hasFailureDiagnostics: false,
      nonZeroExitCode: null,
      reason: 'build-log-signature',
    };
  }
  if ((grepHitLines >= 15 && distinctGrepFiles.size >= 2) || pathListLines >= 15) {
    return {
      category: 'search-list',
      hasFailureDiagnostics: false,
      nonZeroExitCode: null,
      reason: 'search-list-signature',
    };
  }

  return {
    category: 'unknown',
    hasFailureDiagnostics: false,
    nonZeroExitCode: null,
    reason: 'unknown-format',
  };
}

/** @param {UniversalSnapshot|null} snapshot */
export function findNewTailToolResultSeqs(snapshot) {
  if (!snapshot) return [];
  const { turnState, history, visible } = snapshot;
  const boundary = history?.getTailBoundary ? history.getTailBoundary() :
    turnState.openTurn == null ? null : turnState.tailBoundarySeq;
  if (boundary == null) return [];
  return visible.filter(row => Number.isSafeInteger(row.seq) && row.seq > boundary && toolResultMessage(row))
    .map(row => row.seq).sort((a, b) => a - b);
}

export { findNewTailToolResultSeqs as findTailToolResultSeqs };

/** @param {UniversalSnapshot|null} snapshot @param {SpillOptions} options @param {OutputServices} services */
export function planPersistedOutput(snapshot, options, services) {
  if (!snapshot) return null;
  const { computeBlockLineOffsets, byteLength } = services;
  const visible = indexVisibleMessages(snapshot.visible);
  const compactionId = options?.compactionId;
  if (typeof compactionId !== 'string' || compactionId.length === 0) return null;

  const tailSeqs = findNewTailToolResultSeqs(snapshot);
  if (tailSeqs.length === 0) return null;

  const thresholdChars =
    options.thresholdChars !== undefined && Number.isFinite(options.thresholdChars) && options.thresholdChars > 0
      ? options.thresholdChars
      : DEFAULT_PERSISTED_OUTPUT_THRESHOLD_CHARS;
  const explicitThreshold = options?.explicitThreshold === true;
  /** @type {Record<string,number>} */
  const categoryThresholds =
    options?.categoryThresholds && typeof options.categoryThresholds === 'object'
      ? options.categoryThresholds
      : DEFAULT_PERSISTED_OUTPUT_CATEGORY_THRESHOLDS;
  const headChars =
    options.headChars !== undefined && Number.isFinite(options.headChars) && options.headChars >= 0
      ? options.headChars
      : DEFAULT_PERSISTED_OUTPUT_HEAD_CHARS;
  const tailChars =
    options.tailChars !== undefined && Number.isFinite(options.tailChars) && options.tailChars >= 0
      ? options.tailChars
      : DEFAULT_PERSISTED_OUTPUT_TAIL_CHARS;
  const maxBatchRefs =
    options.maxBatchRefs !== undefined && Number.isSafeInteger(options.maxBatchRefs) && options.maxBatchRefs > 0
      ? Math.min(options.maxBatchRefs, MAX_MASK_STAGE_REFS)
      : MAX_MASK_STAGE_REFS;

  const targets = [];
  const entriesTelemetry = [];
  let batchRefs = 0;
  let hasMore = false;
  let totalTokensSaved = 0;

  for (const seq of tailSeqs) {
    const row = visible.get(seq);
    if (!row) continue;
    const message = successfulToolResult(row);
    if (!message) continue;

    const stats = inspectMaskSourceStats(snapshot, seq, maxBatchRefs);
    if (!Number.isFinite(stats.refs) || !Number.isFinite(stats.depth) || stats.depth >= MAX_MASK_SOURCE_DEPTH) {
      continue;
    }
    const targetRefs = stats.refs + 1;
    if (targetRefs > maxBatchRefs) continue;

    const { toolName, target } = extractToolLocator(snapshot, seq, row);
    const blockOffsets = computeBlockLineOffsets(message.content);
    let changed = false;
    /** @type {{classification?:ReturnType<typeof classifyPersistedOutputCategory>}} */
    const entry = {};
    let entryAppliedThreshold = thresholdChars;
    let entryOriginalChars = 0;
    let entryOriginalBytes = 0;
    let entryPreviewChars = 0;
    let entryPreviewBytes = 0;

    const nextContent = message.content.map((block, idx) => {
      if (!block || block.type !== 'text' || typeof block.text !== 'string') return block;
      if (isArchivedToolStubText(block.text)) return block;
      const classification = classifyPersistedOutputCategory(block.text, {
        toolName,
        target,
        isError: message.isError === true,
      });
      const categoryCap =
        !explicitThreshold &&
        !classification.hasFailureDiagnostics &&
        classification.category !== 'code' &&
        classification.category !== 'unknown' &&
        Number.isFinite(categoryThresholds?.[classification.category]) &&
        categoryThresholds[classification.category] > 0
          ? Math.min(thresholdChars, categoryThresholds[classification.category])
          : thresholdChars;
      const masked = formatMaskedToolText(block.text, {
        compactionId,
        seq,
        toolName,
        target,
        thresholdChars: categoryCap,
        headChars,
        tailChars,
        lineOffset: blockOffsets[idx] ?? 0,
        markerPrefix: PERSISTED_OUTPUT_MARKER,
      }, services);
      if (masked === null) return block;
      changed = true;
      entry.classification = classification;
      entryAppliedThreshold = categoryCap;
      entryOriginalChars += block.text.length;
      entryOriginalBytes += byteLength(block.text);
      entryPreviewChars += masked.length;
      entryPreviewBytes += byteLength(masked);
      return { ...block, text: masked };
    });
    if (!changed) continue;

    const originalEstimatedTokens = approxTokens(blocksToText(message.content));
    const previewEstimatedTokens = approxTokens(blocksToText(nextContent));
    const deltaTokens = Math.max(0, originalEstimatedTokens - previewEstimatedTokens);
    if (deltaTokens <= 0) continue;

    if (batchRefs + targetRefs > maxBatchRefs) {
      hasMore = true;
      if (batchRefs >= maxBatchRefs) break;
      continue;
    }

    targets.push({ seq, nextContent, savedTokens: deltaTokens });
    const entryClassification = entry.classification;
    entriesTelemetry.push({
      seq,
      category: entryClassification?.category ?? 'unknown',
      classificationReason: entryClassification?.reason ?? 'unknown',
      hasFailureDiagnostics: Boolean(entryClassification?.hasFailureDiagnostics),
      appliedThresholdChars: entryAppliedThreshold,
      originalChars: entryOriginalChars,
      originalBytes: entryOriginalBytes,
      originalEstimatedTokens,
      previewChars: entryPreviewChars,
      previewBytes: entryPreviewBytes,
      previewEstimatedTokens,
      savedTokens: deltaTokens,
    });
    batchRefs += targetRefs;
    totalTokensSaved += deltaTokens;
  }

  if (targets.length === 0 || totalTokensSaved <= 0) return null;
  return {
    compactionId,
    targets,
    totalTokensSaved,
    batchRefs,
    hasMore,
    entriesTelemetry,
  };
}
