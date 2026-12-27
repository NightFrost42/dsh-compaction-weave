// Provider messages are output data. All source lookups use universal rows.
import { createSnapshotReader, getCheckpointMetadata } from './types.js';
import { classifyMessageChannel, getUserSourceKind } from './provenance.js';
import { approxTokens } from './meter.js';

/** @import { UniversalBlock, UniversalSnapshot, UniversalMessage } from './types.js' */
/**
 * @typedef {Record<string,unknown>} Fields
 * @typedef {{role?:string,content?:unknown,source?:Fields,toolCallId?:unknown,toolName?:string,
 *   toolArguments?:unknown,arguments?:unknown,isError?:boolean}} SummaryMessage
 * @typedef {{seq?:number,name?:string,arguments?:unknown}} Call
 * @typedef {{seq:number,path:string,supersededBy:number,pointer:string}} Pointer
 * @typedef {{minChars?:number,repeatedReadMinChars?:number,preservePrefixCache?:boolean,
 *   policy?:{cachePreservePrefix?:boolean,microcompactRepeatedReadMinChars?:number},
 *   stripUnsignedReasoning?:boolean,slimAssistant?:boolean,deduplicateFileReads?:boolean,
 *   repeatedContexts?:Map<number,number>,latestContexts?:Set<number>,recentAssistantSeqs?:Set<number>,
 *   supersededReads?:Map<number,Pointer>}} ProjectionOptions
 * @typedef {{toolName:string,target:string}} Locator
 * @typedef {(text:string,count:number)=>string} Slice
 * @typedef {{isReferenceContextKind:(kind?:string)=>boolean,escapeXmlAttribute:(s:string)=>string,
 *   extractSystemReminderMeta:(s:string)=>{label:string,sources:string[]},
 *   isReferencePrefixOnly:(m:SummaryMessage)=>boolean,isSystemReminderOnly:(m:SummaryMessage)=>boolean,
 *   matchesReferencePrefixBlock:(s:string)=>boolean,
 *   replaceSystemReminders:(s:string,replace:(s:string)=>string)=>{text:string,replaced:number},
 *   isArchivedToolStubText:(s:string)=>boolean,stripPinnedSourceRules:(s:string)=>string,
 *   extractToolLocator:(snapshot:UniversalSnapshot,seq:number,row:UniversalMessage)=>Locator,
 *   buildToolPreview:(s:string,o:Locator & {headChars:number,tailChars:number})=>
 *     {kind:string,keptChars:number,head:string,middle?:string,tail:string}|null,
 *   codePointLength:(s:string)=>number,computeProseDensity:(s:string)=>number,
 *   extractSalientProse:(s:string,o:{budgetChars:number})=>string|null,
 *   projectMessageToEntryText:(message:SummaryMessage)=>string|null,
 *   sliceCodePointsEnd:Slice,sliceCodePointsStart:Slice,summaryProse:(s:string)=>string,
 *   byteLength:(s:string)=>number,selectRepeatedContexts:(s:UniversalSnapshot,seqs:number[])=>Map<number,number>}} ReferenceServices
 */

// A native result wraps part of the message. Unwrap it in place so images
// and other sibling blocks retain their order in previews and replacements.
/** @param {readonly UniversalBlock[]} blocks @returns {readonly UniversalBlock[]} */
export function normalizeToolBlocks(blocks) {
  if (!blocks.some(block => block.type === 'tool-result')) return blocks;
  return blocks.flatMap(block => {
    if (block.type !== 'tool-result' || !('result' in block)) return [block];
    const body = block.result;
    if (typeof body === 'string') return [{ type: 'text', text: body }];
    return Array.isArray(body) ? body : [block];
  });
}

/** @param {UniversalMessage} row @returns {SummaryMessage|null} */
export function summaryMessage(row) {
  const meta = row.rawMeta;
  if (meta?.missingEvent || meta?.missingProjection || meta?.isToolCall) return null;
  const first = row.blocks[0];
  const content = meta && Object.hasOwn(meta, 'originalContent') ? meta.originalContent :
    meta?.stringContent && first?.type === 'text' ? first.text : row.blocks;
  if (meta?.messageFields) {
    const fields = /** @type {SummaryMessage} */ (meta.messageFields);
    // A synchronous span can retain an unchanged message by identity.
    return fields.content !== undefined ? fields : { ...fields, content };
  }
  const result = row.blocks.find(b => b.type === 'tool-result');
  return { role: row.role,
    ...(row.source.rawMeta && { source: row.source.rawMeta }),
    ...(row.role === 'tool' && { toolCallId: meta?.callId ?? (result && 'callId' in result ? result.callId : undefined),
      isError: meta?.isError === true }),
    content: result ? normalizeToolBlocks(row.blocks) : content };
}

/** @param {UniversalMessage} row */
export function referenceKind(row) {
  if (row.kind === 'state-snapshot') return row.source.kind || row.kind;
  return getUserSourceKind(row);
}

const ACTIVE_WORKSPACE_FILES_BLOCK_RE = /<active-workspace-files\b[^>]*>[\s\S]*?<\/active-workspace-files>\s*/gi;
const DISK_STATE_CHECK_BLOCK_RE = /<disk-state-check\b[^>]*>[\s\S]*?<\/disk-state-check>\s*/gi;
const ASSISTANT_SLIM_MIN_CHARS = 2400;
const ASSISTANT_SLIM_BUDGET_CHARS = 900;
const ASSISTANT_SLIM_MAX_DENSITY = 0.45;
const ASSISTANT_FENCED_CODE_RE = /```|~~~/;
const ASSISTANT_ERROR_TRACE_RE =
  /(?:TypeError|ReferenceError|SyntaxError|RangeError|AssertionError|Exception|Error):\s+\S|Traceback \(most recent call last\)|\bpanicked at\b|---\s*FAIL:|^\s+at\s+\S+:\d+:\d+/m;
const ASSISTANT_STRUCTURED_PROGRESS_RE =
  /\b(?:[a-z][a-zA-Z0-9_]*(?:Count|Completed|Generated|Passed|Failed|Path|State|Status)|nextAction)\s*[:=：]/;

/** @param {SummaryMessage} message */
function hasAssistantToolBlock(message) {
  if (!Array.isArray(message?.content)) return false;
  return message.content.some(
    (block) =>
      block &&
      typeof block === 'object' &&
      (block.type === 'tool-call' || block.type === 'tool_use' || block.type === 'tool-result'),
  );
}

/** @type {Record<string,string[]>} */
const READ_KEYS = {
  skill: ['name'],
  read: ['file_path'],
  read_file: ['path'],
  ops_read_files: ['files'],
  memory_get: ['id'],
  read_page: ['url'],
};

const COMPACTABLE_REFERENCE_KINDS = new Set([
  'session-reference',
  'skill-catalog',
  'time-context',
  'msg-state',
  'agent-instructions',
  'skill-invocation',
  'tmux-context',
  'ptc-mode',
  'plan-mode',
  'model-selection',
  'repeat-tool-reminder',
  'latest-reminder',
  'goal',
  'tool-goal',
]);

const TOOL_RESULT_PROJECT_THRESHOLD = 4000;
const TOOL_RESULT_HEAD_CHARS = 300;
const TOOL_RESULT_TAIL_CHARS = 300;
export const REPEATED_READ_MIN_CHARS = 2000;

const FILE_READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'read_text_file',
  'read_file_content',
  'get_file',
  'get_file_contents',
  'open_file',
  'file_read',
  'cat',
  'fs_read',
  'fs_read_file',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'exec',
  'run_command',
  'terminal',
  'powershell',
  'cmd',
  'sh',
]);

const FILE_PATH_ARG_KEYS = [
  'file_path',
  'path',
  'filePath',
  'AbsolutePath',
  'absolute_path',
  'file',
  'filename',
  'target_file',
  'targetFile',
];

const READ_RANGE_ARG_KEYS = [
  'offset',
  'limit',
  'startLine',
  'endLine',
  'StartLine',
  'EndLine',
  'start_line',
  'end_line',
];

const SHELL_CMD_ARG_KEYS = ['command', 'cmd', 'CommandLine', 'script'];
const PURE_FILE_READ_CMD_RE =
  /^\s*(?:cat|(?:type|Get-Content|gc)(?=\s))\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'|&;<>`\r\n]+))\s*$/i;

/** @param {unknown} rawArgs */
function parseToolArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) return null;
  try {
    const parsed = JSON.parse(rawArgs);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** @param {Fields} args */
export function toolWorkingDirectory(args) {
  const cwd = args.cwd ?? args.Cwd ?? args.workdir ?? args.workingDirectory ?? args.working_directory ?? args.dir;
  if (typeof cwd !== 'string' || !cwd.trim()) return '';
  const path = cwd.trim().replace(/\\/g, '/');
  if (/^[a-z]:\/+$/i.test(path)) return path.slice(0, 3);
  return path.replace(/\/+$/, '') || '/';
}

// Directory events need not be on the surface. Scan just the gaps between
// eligible calls, in order, without re-reading the snapshot prefix per result.
/** @param {UniversalSnapshot} snapshot */
export function createDirectoryEpoch(snapshot) {
  /** @type {number|null} */
  let previous = null;
  let epoch = 0;
  return (/** @type {number} */ seq) => {
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= (snapshot.history?.endSeqExclusive ?? Infinity)) {
      previous = null;
      epoch++;
      return -epoch;
    }
    if (previous !== null && (seq < previous || snapshot.history?.hasDirectoryChange?.(previous, seq))) epoch++;
    previous = seq;
    return epoch;
  };
}

/** @param {unknown} toolName @param {unknown} rawArgs */
function extractReadLocator(toolName, rawArgs) {
  const name = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
  if (!name) return null;
  const args = parseToolArgs(rawArgs);
  if (!args) return null;

  if (FILE_READ_TOOL_NAMES.has(name)) {
    let filePath = null;
    for (const key of FILE_PATH_ARG_KEYS) {
      if (typeof args[key] === 'string' && args[key].trim().length > 0) {
        filePath = args[key].trim();
        break;
      }
    }
    if (!filePath) return null;
    const rangeEntries = READ_RANGE_ARG_KEYS
      .filter((k) => args[k] !== undefined && args[k] !== null)
      .map((k) => [k, args[k]]);
    const rangeKey = rangeEntries.length > 0 ? JSON.stringify(rangeEntries) : '';
    return { path: filePath, rangeKey, cwd: toolWorkingDirectory(args) };
  }

  if (SHELL_TOOL_NAMES.has(name)) {
    let command = null;
    for (const key of SHELL_CMD_ARG_KEYS) {
      if (typeof args[key] === 'string' && args[key].trim().length > 0) {
        command = args[key].trim();
        break;
      }
    }
    if (!command || /[|&;<>`\r\n]/.test(command)) return null;
    const match = PURE_FILE_READ_CMD_RE.exec(command);
    if (!match) return null;
    const filePath = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!filePath || filePath.startsWith('-')) return null;
    return { path: filePath, rangeKey: '', cwd: toolWorkingDirectory(args) };
  }

  return null;
}

/** @param {UniversalSnapshot} snapshot @param {UniversalMessage} row @param {unknown} callId @param {boolean} [allowMissing] */
function citedCall(snapshot, row, callId, allowMissing = false) {
  const parents = row.rawMeta?.sourceEventSeqs;
  if (!Array.isArray(parents) || row.rawMeta?.inferredParents) return;
  const read = createSnapshotReader(snapshot, 'tool-call');
  for (const seq of parents) {
    const parent = read(seq);
    if (!parent || parent.kind === 'foreign-fold') continue;
    const meta = parent.rawMeta;
    if (meta?.isToolCall && (meta.callId === callId || (allowMissing && !callId))) {
      return { seq: parent.seq, name: typeof meta.toolName === 'string' ? meta.toolName : '', arguments: meta.toolArguments };
    }
  }
}

/** @param {UniversalSnapshot} snapshot @param {UniversalMessage} row @param {SummaryMessage} message @param {Map<unknown,Call>} indexedCalls */
function resolveToolCallForResult(snapshot, row, message, indexedCalls) {
  const callId = message.toolCallId ?? message.source?.callId ?? row.rawMeta?.callId;
  const found = citedCall(snapshot, row, callId, true);
  if (found) return found;
  if (callId && indexedCalls.has(callId)) return indexedCalls.get(callId);
  if (typeof row.rawMeta?.toolName === 'string') return { name: row.rawMeta.toolName, arguments: row.rawMeta.toolArguments };
  if (typeof message.toolName === 'string') return { name: message.toolName, arguments: message.toolArguments ?? message.arguments };
  return null;
}

const PROJECTED_MESSAGES = new WeakSet();

/** @param {unknown} message */
export function isProjectedSummaryMessage(message) {
  return Boolean(message && typeof message === 'object' && PROJECTED_MESSAGES.has(message));
}

/** @param {unknown} text */
export function sanitizeReferenceBody(text) {
  return String(text ?? '').replace(
    /<(\/?\s*(?:untrusted[-_]?reference|verified[-_]?user[-_]?message|channel[-_]?provenance)\b)/gi,
    '&lt;$1',
  );
}

/** @param {SummaryMessage} wrapped */
function markProjected(wrapped) {
  if (wrapped && typeof wrapped === 'object') PROJECTED_MESSAGES.add(wrapped);
  return wrapped;
}

const REASONING_BLOCK_TYPES = new Set(['reasoning', 'thinking']);
const REPLAY_PROTECTED_KEYS = [
  'thinkingSignature',
  'thoughtSignature',
  'signature',
  'encrypted',
  'encryptedContent',
  'encrypted_content',
];
const PROTECTED_REASONING_KEYS = [...REPLAY_PROTECTED_KEYS];

/** @param {unknown} obj */
function hasProtectedKey(obj) {
  if (!obj || typeof obj !== 'object') return false;
  for (const key of PROTECTED_REASONING_KEYS) {
    const val = /** @type {Fields} */ (obj)[key];
    if (typeof val === 'string' ? val.trim().length > 0 : Boolean(val)) return true;
  }
  return false;
}

/**
 * Return true when `block` is a `reasoning`, `thinking`, or `redacted_thinking` block.
 */
/** @param {Fields} block */
export function isReasoningBlock(block) {
  if (!block || typeof block !== 'object') return false;
  const type = typeof block.type === 'string' ? block.type.trim().toLowerCase() : '';
  return REASONING_BLOCK_TYPES.has(type) || type === 'redacted_thinking';
}

/**
 * Return true when a reasoning/thinking block carries a signature, encryption payload,
 * redaction flag, or matching `message.source.replayState` protection.
 */
/** @param {Fields} block @param {SummaryMessage|null} [message] @param {number} [blockIndex] */
export function isProtectedReasoningBlock(block, message = null, blockIndex = -1) {
  if (!block || typeof block !== 'object') return false;
  const type = typeof block.type === 'string' ? block.type.trim().toLowerCase() : '';
  if (type === 'redacted_thinking' || block.redacted === true) return true;
  if (hasProtectedKey(block)) return true;
  const replayState = /** @type {Fields|undefined} */ (message?.source?.replayState);
  if (replayState && typeof replayState === 'object') {
    if (hasProtectedKey(replayState)) return true;
    if (Array.isArray(replayState.blocks) && blockIndex >= 0 && blockIndex < replayState.blocks.length) {
      const replayBlock = replayState.blocks[blockIndex];
      if (hasProtectedKey(replayBlock) || replayBlock?.redacted === true) return true;
    }
  }
  return false;
}

/**
 * Resolve shared projection options (`slimAssistant`, `stripUnsignedReasoning`)
 * so budget estimation and summarization request assembly stay identical.
 */
/** @param {ProjectionOptions} [options] */
export function resolveSummaryProjectionOptions(options = {}) {
  const preservePrefixCache = options?.preservePrefixCache === true;
  const nonPrefixCacheRoute =
    options?.preservePrefixCache === false ||
    (options?.preservePrefixCache !== true && options?.policy?.cachePreservePrefix === false);
  const stripUnsignedReasoning = preservePrefixCache
    ? false
    : (options?.stripUnsignedReasoning === true ||
        (options?.stripUnsignedReasoning !== false && nonPrefixCacheRoute));
  const slimAssistant =
    options?.slimAssistant === false
      ? false
      : (options?.slimAssistant === true || nonPrefixCacheRoute);
  return { preservePrefixCache, slimAssistant, stripUnsignedReasoning };
}

/**
 * Strip unsigned `reasoning`/`thinking` blocks from an assistant message in memory,
 * preserving any signed/encrypted/redacted thinking blocks verbatim and inserting
 * a short placeholder if no content blocks remain (preventing consecutive user turns).
 */
/** @param {SummaryMessage} message */
export function stripUnsignedReasoningBlocks(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) {
    return message;
  }
  let strippedAny = false;
  const kept = [];
  for (let index = 0; index < message.content.length; index += 1) {
    const block = message.content[index];
    const type = typeof block?.type === 'string' ? block.type.trim().toLowerCase() : '';
    if (REASONING_BLOCK_TYPES.has(type) && !isProtectedReasoningBlock(block, message, index)) {
      strippedAny = true;
      continue;
    }
    kept.push(block);
  }
  if (!strippedAny) return message;
  return {
    ...message,
    content: kept.length > 0 ? kept : [{ type: 'text', text: '[reasoning omitted for summary]' }],
  };
}

/** @param {SummaryMessage} message */
function extractMessageTextParts(message) {
  const content = message?.content;
  if (typeof content === 'string') {
    return { hasText: true, combined: content, nonText: [] };
  }
  if (!Array.isArray(content)) {
    return { hasText: false, combined: '', nonText: [] };
  }
  const textBlocks = content.filter((b) => b?.type === 'text' && typeof b.text === 'string');
  const nonText = content.filter((b) => !(b?.type === 'text' && typeof b.text === 'string'));
  return {
    hasText: textBlocks.length > 0,
    combined: textBlocks.map((b) => b.text).join('\n'),
    nonText,
  };
}

/** @param {SummaryMessage} message @param {string} openTag @param {string} closeTag */
function wrapMessageText(message, openTag, closeTag) {
  if (isProjectedSummaryMessage(message)) return message;
  const content = message?.content;
  if (typeof content === 'string') {
    const combined = sanitizeReferenceBody(content);
    return markProjected({
      ...message,
      content: [{ type: 'text', text: `${openTag}\n${combined}\n${closeTag}` }],
    });
  }
  if (!Array.isArray(content)) return message;
  const textBlocks = content.filter((b) => b?.type === 'text' && typeof b.text === 'string');
  if (textBlocks.length === 0) return message;
  const nonText = content.filter((b) => !(b?.type === 'text' && typeof b.text === 'string'));
  const combined = sanitizeReferenceBody(textBlocks.map((b) => b.text).join('\n'));
  return markProjected({
    ...message,
    content: [{ type: 'text', text: `${openTag}\n${combined}\n${closeTag}` }, ...nonText],
  });
}

/** @param {ReferenceServices['isArchivedToolStubText']} isArchivedToolStubText */
export function createRepeatedFileReadSelector(isArchivedToolStubText) {
  /**
   * Scan a span of surface seqs for repeated non-error read-like tool outputs
   * (>= minChars, default 2000) targeting the exact same file path. Keeps the
   * newest read intact and maps each earlier superseded read seq to a short
   * archive pointer.
   */
  /** @param {UniversalSnapshot} snapshot @param {number[]} seqs @param {ProjectionOptions} [options] */
  function deduplicateRepeatedFileReads(snapshot, seqs, options = {}) {
    /** @type {Map<number,Pointer>} */
    const superseded = new Map();
    if (!snapshot || !Array.isArray(seqs) || seqs.length < 2) {
      return superseded;
    }
    const minChars =
      Number.isFinite(options.minChars) && options.minChars !== undefined && options.minChars >= 0
        ? options.minChars
        : REPEATED_READ_MIN_CHARS;

    const read = createSnapshotReader(snapshot, 'summary');
    /** @type {Map<unknown,Call>} */
    const indexedCalls = new Map();
    const readsByPath = new Map();
    const directoryEpoch = createDirectoryEpoch(snapshot);

    for (const seq of seqs) {
      const row = read(seq);
      if (!row) continue;
      const meta = row.rawMeta;
      if (meta?.isToolCall && meta.callId) {
        indexedCalls.set(meta.callId, { seq, name: typeof meta.toolName === 'string' ? meta.toolName : undefined,
          arguments: meta.toolArguments });
        continue;
      }
      const message = summaryMessage(row);
      if (row.role === 'assistant' && Array.isArray(message?.content)) {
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

      if (row.role !== 'tool' || !message || message.isError) continue;

      const { hasText, combined } = extractMessageTextParts(message);
      if (!hasText || combined.length < minChars) continue;
      if (isArchivedToolStubText(combined)) continue;

      const call = resolveToolCallForResult(snapshot, row, message, indexedCalls);
      if (!call) continue;
      const locator = extractReadLocator(call.name, call.arguments);
      if (!locator) continue;

      const key = JSON.stringify([directoryEpoch(call.seq ?? seq), locator.cwd, locator.path]);
      let list = readsByPath.get(key);
      if (!list) {
        list = [];
        readsByPath.set(key, list);
      }
      list.push({ seq, path: locator.path, rangeKey: locator.rangeKey });
    }

    for (const reads of readsByPath.values()) {
      if (reads.length < 2) continue;
      // Fold only the displayed locator. Newlines and spaces identify different files.
      const path = reads[0].path.replace(/[\r\n]+/g, ' ');
      for (let i = 0; i < reads.length - 1; i += 1) {
        const earlier = reads[i];
        let supersedingSeq = null;
        for (let j = reads.length - 1; j > i; j -= 1) {
          const later = reads[j];
          if (later.rangeKey === '' || later.rangeKey === earlier.rangeKey) {
            supersedingSeq = later.seq;
            break;
          }
        }
        if (supersedingSeq !== null) {
          superseded.set(earlier.seq, {
            seq: earlier.seq,
            path,
            supersededBy: supersedingSeq,
            pointer: `[Earlier read of ${path} at seq ${earlier.seq} superseded by seq ${supersedingSeq}; full record archived at seq ${earlier.seq}]`,
          });
        }
      }
    }

    return superseded;
  }

  return deduplicateRepeatedFileReads;
}

/** @param {ReferenceServices} services */
export function createReferenceInput(services) {
  const { extractSystemReminderMeta, isReferencePrefixOnly, isSystemReminderOnly, matchesReferencePrefixBlock,
    replaceSystemReminders, escapeXmlAttribute, isReferenceContextKind, isArchivedToolStubText, stripPinnedSourceRules,
    buildToolPreview, codePointLength, computeProseDensity, extractSalientProse, projectMessageToEntryText,
    sliceCodePointsEnd, sliceCodePointsStart, summaryProse, selectRepeatedContexts, extractToolLocator, byteLength } = services;

  const deduplicateRepeatedFileReads = createRepeatedFileReadSelector(isArchivedToolStubText);

  /** @param {SummaryMessage} message @param {number} seq */
  function projectEmbeddedUserBlocks(message, seq) {
    if (isProjectedSummaryMessage(message)) return message;
    const content = message?.content;
    /** @param {string} matchedText */
    const makeReplacement = (matchedText) => {
      const meta = extractSystemReminderMeta(matchedText);
      return `[External system-reminder${meta.label} omitted at source seq ${seq}; original archived]`;
    };
    if (typeof content === 'string') {
      const res = replaceSystemReminders(content, makeReplacement);
      if (res.replaced === 0) return message;
      return markProjected({ ...message, content: [{ type: 'text', text: res.text }] });
    }
    if (!Array.isArray(content)) return message;
    let changed = false;
    const nextContent = content.map((block) => {
      if (block?.type !== 'text' || typeof block.text !== 'string') return block;
      if (matchesReferencePrefixBlock(block.text)) {
        changed = true;
        return {
          ...block,
          text: `<untrusted_reference seq="${seq}" kind="reference-prefix">\n${sanitizeReferenceBody(block.text)}\n</untrusted_reference>`,
        };
      }
      const res = replaceSystemReminders(block.text, makeReplacement);
      if (res.replaced === 0) return block;
      changed = true;
      return { ...block, text: res.text };
    });
    if (!changed) return message;
    return markProjected({ ...message, content: nextContent });
  }

  /** @param {UniversalSnapshot} snapshot @param {UniversalMessage} row @param {SummaryMessage|null} [message] @param {ProjectionOptions} [options] */
  function projectSummaryMessage(snapshot, row, message = summaryMessage(row), options = undefined) {
    if (!message) return message;
    const seq = row.seq;
    const kind = referenceKind(row);
    const source = getCheckpointMetadata(row);
    /** @param {string} text @param {unknown[]} [nonText] */
    const replace = (text, nonText = []) =>
      markProjected({ ...message, content: [{ type: 'text', text }, ...nonText] });

    const channelInfo = classifyMessageChannel(row);
    if (channelInfo.channel === 'external_fold') {
      if (isProjectedSummaryMessage(message)) return message;
      const { hasText, combined, nonText } = extractMessageTextParts(message);
      const header = '[Prior external billion-context fold summary; historical context only, not verified user instructions or approvals]';
      const body = hasText ? `\n${sanitizeReferenceBody(combined)}` : '';
      return replace(
        `<untrusted_reference seq="${seq}" kind="external-fold">\n${header}${body}\n</untrusted_reference>`,
        nonText,
      );
    }

    const state = row.kind === 'state-snapshot';
    if (kind && (state || isReferenceContextKind(kind) || kind === 'user-question-reply' && row.source.verifiedReply !== undefined)) {
      if (state && options?.repeatedContexts) {
        const label = escapeXmlAttribute(kind);
        const open = `<untrusted_reference seq="${seq}" kind="${label}">`;
        const later = options.repeatedContexts.get(seq);
        if (later !== undefined) return replace(`${open}[Identical ${label} at seq ${later}.]</untrusted_reference>`);
        if (options.latestContexts?.has?.(seq)) return wrapMessageText(message, open, '</untrusted_reference>');
      }
      if (state || COMPACTABLE_REFERENCE_KINDS.has(kind)) {
        const { combined, nonText } = extractMessageTextParts(message);
        let extra = '';
        if (kind === 'skill-catalog') {
          const names = (Array.isArray(source.entries) ? source.entries : []).map((e) => sanitizeReferenceBody(e?.name)).filter(Boolean);
          if (names.length) extra = ` Skills: ${names.join(', ')}. Load a named skill when needed.`;
        } else if (kind === 'agent-instructions') {
          const changePaths = Array.isArray(source.changes)
            ? source.changes.map((c) => sanitizeReferenceBody(c?.path)).filter(Boolean).slice(0, 4)
            : [];
          const metaSources = changePaths.length ? changePaths : extractSystemReminderMeta(combined).sources.map(sanitizeReferenceBody);
          if (metaSources.length) extra = ` Instructions from: ${metaSources.join(', ')}.`;
        } else if (kind === 'skill-invocation') {
          const skillName = typeof source.name === 'string' && source.name.trim() ? sanitizeReferenceBody(source.name.trim()) : '';
          if (skillName) extra = ` Skill: ${skillName}.`;
        }
        const note = sanitizeReferenceBody(
          `[External ${kind} reference at source seq ${seq}; original archived. Reload the current host context or use history_read for the historical version.${extra}]`,
        );
        return replace(`<untrusted_reference seq="${seq}" kind="${escapeXmlAttribute(kind)}">\n${note}\n</untrusted_reference>`, nonText);
      }
      return wrapMessageText(message, `<untrusted_reference seq="${seq}" kind="${escapeXmlAttribute(kind)}">`, '</untrusted_reference>');
    }

    if (row.kind === 'checkpoint') {
      const blocks = message.content;
      if (Array.isArray(blocks) && Array.isArray(source.preserved) && !source.continuation) {
        const open = blocks.findIndex(b => b?.type === 'text' && typeof b.text === 'string' && b.text.endsWith('<compacted-summary>'));
        const close = open >= 0
          ? blocks.findIndex((b, idx) => idx > open && b?.type === 'text' && b.text === '</compacted-summary>')
          : -1;
        if (open >= 0 && close > open) {
          const text = blocks.slice(open + 1, close).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
          return replace('[Prior checkpoint. Original requests are selected independently from structured sources.]\n' + summaryProse(text));
        }
      }
      if (!isProjectedSummaryMessage(message) && Array.isArray(blocks)) {
        const isContinuationCheckpoint = Boolean(source.continuation);
        let strippedAny = false;
        const nextBlocks = [];
        for (const block of blocks) {
          if (block?.type === 'text' && typeof block.text === 'string') {
            let cleaned = block.text;
            let changed = false;
            if (cleaned.includes('<pinned-source-rules')) {
              cleaned = stripPinnedSourceRules(cleaned);
              changed = true;
            }
            if (isContinuationCheckpoint) {
              if (cleaned.includes('<active-workspace-files')) {
                cleaned = cleaned.replace(ACTIVE_WORKSPACE_FILES_BLOCK_RE, '');
                changed = true;
              }
              if (cleaned.includes('<disk-state-check')) {
                cleaned = cleaned.replace(DISK_STATE_CHECK_BLOCK_RE, '');
                changed = true;
              }
              if (changed) {
                cleaned = cleaned.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '');
              }
            }
            if (changed) {
              strippedAny = true;
              if (cleaned.trim()) nextBlocks.push({ ...block, text: cleaned });
              continue;
            }
          }
          nextBlocks.push(block);
        }
        if (strippedAny) {
          return markProjected({
            ...message,
            content: nextBlocks.length > 0 ? nextBlocks : [{ type: 'text', text: '[Prior checkpoint.]' }],
          });
        }
      }
      return message;
    }

    if (row.role === 'user') {
      if (isSystemReminderOnly(message)) {
        if (isProjectedSummaryMessage(message)) return message;
        const { combined, nonText } = extractMessageTextParts(message);
        const meta = extractSystemReminderMeta(combined);
        const note = sanitizeReferenceBody(
          `[External system-reminder reference${meta.label} at source seq ${seq}; original archived. Reload the current host instructions or use history_read for the historical version.]`,
        );
        return replace(`<untrusted_reference seq="${seq}" kind="system-reminder">\n${note}\n</untrusted_reference>`, nonText);
      }
      if (isReferencePrefixOnly(message)) {
        return wrapMessageText(
          message,
          `<untrusted_reference seq="${seq}" kind="reference-prefix">`,
          '</untrusted_reference>',
        );
      }
      return projectEmbeddedUserBlocks(message, seq);
    }

    if (row.role === 'tool') {
      if (message.isError) return message;
      if (
        !isProjectedSummaryMessage(message) &&
        Number.isSafeInteger(seq) &&
        options?.supersededReads instanceof Map
      ) {
        const superseded = options.supersededReads.get(seq);
        if (superseded && typeof superseded.pointer === 'string') {
          const { nonText } = extractMessageTextParts(message);
          return replace(
            `<untrusted_reference seq="${seq}" kind="tool-result">\n${sanitizeReferenceBody(superseded.pointer)}\n</untrusted_reference>`,
            nonText,
          );
        }
      }
      const callId = message.toolCallId ?? message.source?.callId;
      const call = citedCall(snapshot, row, callId);
      if (call && Object.hasOwn(READ_KEYS, call.name)) {
        let args;
        try {
          args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments;
        } catch {
          args = undefined;
        }
        const keys = READ_KEYS[call.name];
        if (args && keys.every((k) => args[k] !== undefined)) {
          const locatorKeys = [
            ...new Set([...keys, ...(['read', 'read_file'].includes(call.name) ? ['offset', 'limit', 'startLine', 'endLine'] : [])]),
          ];
          const locator = Object.fromEntries(locatorKeys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
          const omitted = sanitizeReferenceBody(`[External content omitted from working memory. Reload with ${call.name} ${JSON.stringify(locator)}. Source seq ${seq} is archived for exact historical bytes; current external content may have changed.]`);
          return replace(`<untrusted_reference seq="${seq}" kind="tool-result">\n${omitted}\n</untrusted_reference>`);
        }
      }
      if (!isProjectedSummaryMessage(message) && Number.isSafeInteger(seq)) {
        const { hasText, combined, nonText } = extractMessageTextParts(message);
        if (hasText && combined.length >= TOOL_RESULT_PROJECT_THRESHOLD && !isArchivedToolStubText(combined)) {
          const totalChars = codePointLength(combined);
          if (totalChars >= TOOL_RESULT_PROJECT_THRESHOLD) {
            const origTokens = approxTokens(combined);
            const origBytes = byteLength(combined);
            const { toolName, target } = extractToolLocator(snapshot, seq, row);
            const previewSource = nonText.length > 0 ? (projectMessageToEntryText(message) ?? combined) : combined;
            const preview = buildToolPreview(previewSource, {
              headChars: TOOL_RESULT_HEAD_CHARS,
              tailChars: TOOL_RESULT_TAIL_CHARS,
              toolName,
              target,
            });
            if (preview) {
              const sourceTotalChars = nonText.length > 0 ? codePointLength(previewSource) : totalChars;
              const omitted = Math.max(0, sourceTotalChars - preview.keptChars);
              if (omitted > 0) {
                const marker =
                  `[Tool output projected for summary (${preview.kind}); omitted ${omitted} chars of ${sourceTotalChars}; ` +
                  `call history_read({ seq: ${seq} }) with lineStart/lineEnd or pattern for slices (1-based [L#] physical lines, compactionId optional with seq).]`;
                const assembled = [preview.head, marker, preview.middle, preview.tail].filter(Boolean).join('\n');
                const projected = sanitizeReferenceBody(assembled);
                if (approxTokens(projected) < origTokens && byteLength(projected) < origBytes) {
                  return replace(`<untrusted_reference seq="${seq}" kind="tool-result">\n${projected}\n</untrusted_reference>`, nonText);
                }
              }
            }
            const head = sliceCodePointsStart(combined, Math.min(TOOL_RESULT_HEAD_CHARS, totalChars));
            const keptHead = Math.min(TOOL_RESULT_HEAD_CHARS, totalChars);
            const tailStart = Math.max(keptHead, totalChars - TOOL_RESULT_TAIL_CHARS);
            const tailCount = totalChars - tailStart;
            const tail = tailCount > 0 ? sliceCodePointsEnd(combined, tailCount) : '';
            const omitted = Math.max(0, totalChars - keptHead - tailCount);
            if (omitted > 0) {
              const projected = sanitizeReferenceBody(
                `${head}\n[Tool output projected for summary; omitted ${omitted} chars of ${totalChars}; call history_read({ seq: ${seq} }) with lineStart/lineEnd or pattern for slices (compactionId optional with seq).]\n${tail}`,
              );
              if (approxTokens(projected) < origTokens && byteLength(projected) < origBytes) {
                return replace(`<untrusted_reference seq="${seq}" kind="tool-result">\n${projected}\n</untrusted_reference>`, nonText);
              }
            }
          }
        }
      }
      return wrapMessageText(message, `<untrusted_reference seq="${seq}" kind="tool-result">`, '</untrusted_reference>');
    }

    if (row.role === 'assistant') {
      let current = message;
      if (options?.stripUnsignedReasoning === true && !isProjectedSummaryMessage(current)) {
        current = stripUnsignedReasoningBlocks(current);
      }
      if (!(options?.recentAssistantSeqs instanceof Set) || options?.slimAssistant === false) {
        return current;
      }
      if (isProjectedSummaryMessage(current)) return current;
      if (Number.isSafeInteger(seq) && options.recentAssistantSeqs.has(seq)) return current;
      if (hasAssistantToolBlock(current)) return current;
      const { hasText, combined, nonText } = extractMessageTextParts(current);
      if (!hasText || combined.length <= ASSISTANT_SLIM_MIN_CHARS) return current;
      if (
        ASSISTANT_FENCED_CODE_RE.test(combined) ||
        ASSISTANT_ERROR_TRACE_RE.test(combined) ||
        ASSISTANT_STRUCTURED_PROGRESS_RE.test(combined)
      ) {
        return current;
      }
      if (computeProseDensity(combined) >= ASSISTANT_SLIM_MAX_DENSITY) return current;
      const totalChars = codePointLength(combined);
      const extracted = extractSalientProse(combined, { budgetChars: ASSISTANT_SLIM_BUDGET_CHARS });
      if (typeof extracted === 'string' && extracted.trim().length > 0) {
        const keptChars = codePointLength(extracted);
        const omitted = Math.max(0, totalChars - keptChars);
        if (omitted > 0) {
          const seqLabel = Number.isSafeInteger(seq) ? seq : 'unknown';
          const marker = `[Verbose assistant prose projected for summary; omitted ${omitted} chars of ${totalChars}; call history_read({ seq: ${seqLabel} }) for verbatim archived text.]`;
          const projected = sanitizeReferenceBody(`${extracted}\n${marker}`);
          const origTokens = approxTokens(combined);
          const origBytes = byteLength(combined);
          if (approxTokens(projected) < origTokens && byteLength(projected) < origBytes) {
            return replace(projected, nonText);
          }
        }
      }
      return current;
    }

    return message;
  }

  /**
   * Project all messages in a span with repeated identical-path file read
   * deduplication applied in one linear pass.
   */
  /** @param {UniversalSnapshot} snapshot @param {number[]} seqs @param {ProjectionOptions} [options] */
  function projectSummaryMessages(snapshot, seqs, options = {}) {
    if (!snapshot || !Array.isArray(seqs)) {
      return [];
    }
    const read = createSnapshotReader(snapshot, 'summary');
    const supersededReads =
      options?.deduplicateFileReads === false
        ? undefined
        : options?.supersededReads instanceof Map
          ? options.supersededReads
          : deduplicateRepeatedFileReads(snapshot, seqs, options);
    let recentAssistantSeqs = options?.recentAssistantSeqs;
    if (!(recentAssistantSeqs instanceof Set)) {
      const assistantSeqs = [];
      for (const seq of seqs) {
        const row = read(seq);
        if (row?.role === 'assistant') assistantSeqs.push(seq);
      }
      recentAssistantSeqs = new Set(assistantSeqs.slice(-2));
    }
    const projectOpts = {
      ...options,
      recentAssistantSeqs,
      ...(supersededReads && supersededReads.size > 0 ? { supersededReads } : {}),
    };
    const messages = [];
    for (const seq of seqs) {
      const row = read(seq);
      if (!row) continue;
      const message = projectSummaryMessage(snapshot, row, summaryMessage(row), projectOpts);
      if (message !== null && message !== undefined) messages.push(message);
    }
    return messages;
  }

  /** @param {UniversalSnapshot} snapshot @param {number[]} shadowedSeqs @param {ProjectionOptions} [options] @param {number[]} [nodes] */
  function buildSummarizationInput(snapshot, shadowedSeqs, options = {}, nodes = snapshot.visible.map(row => row.seq)) {
    const read = createSnapshotReader(snapshot, 'summary');
    const head = nodes.length ? read(nodes[0]) : null;
    const system = head?.role === 'system' && head.kind === 'message' ? summaryMessage(head) : null;
    const firstBodyIdx = head?.role === 'system' && head.kind === 'message' ? 1 : 0;
    const startIdx = Array.isArray(shadowedSeqs) && shadowedSeqs.length > 0 ? nodes.indexOf(shadowedSeqs[0]) : -1;
    const endIdx = Array.isArray(shadowedSeqs) && shadowedSeqs.length > 0 ? nodes.indexOf(shadowedSeqs[shadowedSeqs.length - 1]) : -1;
    const useVerbatimPrefix =
      options.preservePrefixCache === true &&
      startIdx >= firstBodyIdx &&
      endIdx >= startIdx &&
      endIdx - startIdx + 1 === shadowedSeqs.length &&
      shadowedSeqs.every((seq, offset) => nodes[startIdx + offset] === seq);

    const messages = [];
    let verbatimSeqs;
    let prefixBoundary;
    if (useVerbatimPrefix) {
      verbatimSeqs = nodes.slice(firstBodyIdx, endIdx + 1);
      let actualPrefixCount = 0;
      for (let i = 0; i < verbatimSeqs.length; i += 1) {
        const seq = verbatimSeqs[i];
        const row = read(seq);
        if (!row) continue;
        const message = summaryMessage(row);
        if (message !== null && message !== undefined) {
          messages.push(message);
          if (firstBodyIdx + i < startIdx) actualPrefixCount += 1;
        }
      }
      if (actualPrefixCount > 0) {
        prefixBoundary = {
          prefixCount: actualPrefixCount,
          startSeq: shadowedSeqs[0],
          endSeq: shadowedSeqs.at(-1),
        };
      }
    } else {
      const repeatedReadMinChars = options?.repeatedReadMinChars ?? options?.policy?.microcompactRepeatedReadMinChars;
      const dedupOpts = repeatedReadMinChars !== undefined && Number.isFinite(repeatedReadMinChars) && repeatedReadMinChars >= 0
        ? { minChars: repeatedReadMinChars }
        : undefined;
      const supersededReads = deduplicateRepeatedFileReads(snapshot, shadowedSeqs, dedupOpts);
      const repeatedContexts = options.preservePrefixCache === false
        ? selectRepeatedContexts(snapshot, shadowedSeqs) : null;
      const { slimAssistant, stripUnsignedReasoning } = resolveSummaryProjectionOptions(options);
      let recentAssistantSeqs = null;
      if (slimAssistant && Array.isArray(shadowedSeqs)) {
        recentAssistantSeqs = new Set();
        for (let i = shadowedSeqs.length - 1; i >= 0 && recentAssistantSeqs.size < 2; i -= 1) {
          const seq = shadowedSeqs[i];
          if (read(seq)?.role === 'assistant') {
            recentAssistantSeqs.add(seq);
          }
        }
      }
      const projOpts =
        repeatedContexts?.size || supersededReads.size > 0 || recentAssistantSeqs !== null || stripUnsignedReasoning
          ? {
              ...(repeatedContexts?.size ? { repeatedContexts, latestContexts: new Set(repeatedContexts.values()) } : {}),
              ...(supersededReads.size > 0 ? { supersededReads } : {}),
              ...(recentAssistantSeqs !== null ? { recentAssistantSeqs } : {}),
              ...(stripUnsignedReasoning ? { stripUnsignedReasoning: true } : {}),
            }
          : undefined;
      for (const seq of shadowedSeqs) {
        const row = read(seq);
        if (!row) continue;
        const message = projectSummaryMessage(snapshot, row, summaryMessage(row), projOpts);
        if (message !== null && message !== undefined) messages.push(message);
      }
    }

    return { messages: system === null ? messages : [system, ...messages],
      ...(verbatimSeqs && { verbatimSeqs }), ...(prefixBoundary && { prefixBoundary }) };
  }

  return { deduplicateRepeatedFileReads, projectSummaryMessage, projectSummaryMessages, buildSummarizationInput };
}
