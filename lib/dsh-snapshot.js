// Translate durable events and projected messages into one read-only surface.
// Only this adapter understands event origins, open turns and generation counters.
// No compaction policy or session writes belong here.

import { findToolLocator } from './tool-locator.js';
import { createHash } from 'node:crypto';
import { createHostCapabilities, assertHostCapabilities, createSnapshotReader, indexVisibleMessages } from './core/types.js';
import { isValidIdleTime } from './core/idle.js';
import { computeToolContentChars, resolveCacheRouteConfig } from './cache-health.js';
import { safeSessionRequestHeader } from './meter.js';
import { canGrantHumanAuthorization, canReviseUserInstructions, isQuestionPayload, parseVerifiedQuestionReply, canTriggerIdleCompaction, isExternalFoldEvent,
  isExternalScriptSource, getExternalFoldClassifier, getReferenceText, isReferenceContextKind } from './source-provenance.js';
import { isExternalFoldEvent as classifyForeignFold } from './foreign-fold.js';

const sessionIndexCache = new WeakMap();

export function isExternalScriptSummary(summaryEvent) {
  const data = summaryEvent?.data;
  if (!data || typeof data !== 'object') return false;
  if (isExternalScriptSource(data)) return true;
  if (Array.isArray(data.shadowedSeqs) && data.shadowedSeqs.length > 4096) return true;
  return false;
}

export function getSessionIndex(session) {
  const total = typeof session?.seq === 'number' && Number.isFinite(session.seq) ? session.seq : null;
  if (total === null || total <= 0 || typeof session?.eventAt !== 'function') return null;
  const canWeak = session !== null && (typeof session === 'object' || typeof session === 'function');
  if (canWeak) {
    const cached = sessionIndexCache.get(session);
    if (cached && cached.sessionSeq === total) return cached;
  }
  const checkpointSeqs = [];
  const compactionRecords = [];
  const summaryByCompactionId = new Map();
  const summarySeqByCompactionId = new Map();
  for (let seq = 0; seq < total; seq += 1) {
    const event = session.eventAt(seq);
    if (!event) continue;
    if (event.type === 'user/message' && isCompactCheckpointEvent(event)) {
      checkpointSeqs.push(seq);
    } else if (event.type === 'compaction/summary') {
      const { compactionId, shadowedSeqs, shadowedRange, provider, model } = event.data ?? {};
      compactionRecords.push({ seq: event.seq ?? seq, compactionId, shadowedSeqs, shadowedRange, provider, model });
      if (typeof compactionId === 'string' && compactionId.length > 0 && !summaryByCompactionId.has(compactionId)) {
        summaryByCompactionId.set(compactionId, event);
        summarySeqByCompactionId.set(compactionId, seq);
      }
    }
  }
  const entry = { sessionSeq: total, checkpointSeqs, compactionRecords, summaryByCompactionId, summarySeqByCompactionId };
  if (canWeak) sessionIndexCache.set(session, entry);
  return entry;
}

export function isExternalScriptCheckpoint(session, event) {
  if (!event || event.type !== 'user/message' || !isCompactCheckpointEvent(event)) return false;
  const source = event.data?.source;
  if (isExternalScriptSource(source)) return true;
  if (
    !Array.isArray(source?.memorySources) &&
    !Array.isArray(source?.preserved) &&
    typeof source?.compactionId === 'string' &&
    source.compactionId.length > 0
  ) {
    const idx = getSessionIndex(session);
    const summary = idx?.summaryByCompactionId.get(source.compactionId);
    if (summary && isExternalScriptSummary(summary)) return true;
  }
  return false;
}

/** 事件是不是本插件/官方写下的检查点消息（而不是真正的用户发言）。 */
export function isCompactCheckpointEvent(event) {
  const source = event?.data?.source;
  if (!source || typeof source !== 'object') return false;
  return source.kind === 'compact-checkpoint';
}

export function computeDshPairingDelta(event) {
  if (!event || typeof event !== 'object') return 0;
  if (event.type === 'assistant/message') {
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) return 0;
    let count = 0;
    for (const block of content) {
      if (block && block.type === 'tool-call') count += 1;
    }
    return count;
  }
  if (event.type === 'tool/result') return -1;
  return 0;
}

const workEvents = new Set(['assistant/message', 'tool/call', 'tool/result']);

// Both callers scan backwards. Undefined means keep looking, null means the
// tail already rules out a resume. Inbox replay remains a live-session concern.
export function createIdleActivityReader(session, isFold = isExternalFoldEvent) {
  let resumed = false;
  let compacted = null;
  return (event, seq) => {
    if (event.type === 'compaction/end' && compacted === null) compacted = !event.data?.error;
    if (!resumed) {
      if (event.type === 'turn/start') resumed = true;
      if (event.type === 'step/start' || event.type === 'turn/end' || workEvents.has(event.type)) return null;
      return;
    }
    if (isFold(event, session)) return;
    if (workEvents.has(event.type) || (event.type === 'user/message' && canTriggerIdleCompaction(event.data))) {
      return { seq, time: event.time, compacted: compacted === true };
    }
  };
}

/**
 * 扫描会话尾部，判断当前是否已经有一轮压缩在进行、是否有未闭合的 turn。
 * 官方 `inspectCompactionEntryState` 的等价实现。
 * @param {object} session
 * @param {import('./core/types.js').TurnState} [activity] Optional snapshot timestamps from the same pass.
 */
export function inspectCompactionEntryState(session, activity) {
  const seq = Number.isSafeInteger(session?.seq) ? session.seq : 0;
  let openTurnSeq = null;
  let openTurn = null;
  let unmatchedCompactionStart = null;
  let latestEndSeedSeq = null;
  let readIdle = activity?.idleEligible === false
    ? createIdleActivityReader(session, event => isForeignFold(session, event)) : null;

  for (let cursor = seq - 1; cursor >= 0; cursor -= 1) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(cursor) : undefined;
    if (!event) continue;
    if (activity && activity.lastUserTurnMs === null && Number.isFinite(event.time)) {
      const user = event.type === 'user/message' && canTriggerIdleCompaction(event.data);
      if ((user || workEvents.has(event.type)) && !isForeignFold(session, event)) {
        if (activity.lastActivitySeq == null) activity.lastActivityMs ??= event.time;
        if (activity.lastActivitySeq === null) activity.lastActivitySeq = cursor;
        if (user) activity.lastUserTurnMs = event.time;
      }
    }
    if (readIdle) {
      const prior = readIdle(event, cursor);
      if (prior !== undefined) readIdle = null;
      if (prior) {
        activity.lastActivitySeq = prior.seq;
        activity.lastActivityMs = isValidIdleTime(prior.time) ? prior.time : null;
        activity.idleEligible = activity.lastActivityMs !== null;
        activity.compactedAfterLastActivity = prior.compacted;
      }
    }
    if (latestEndSeedSeq === null && event.type === 'session/end-seed') latestEndSeedSeq = cursor;
    if (unmatchedCompactionStart === null) {
      if (event.type === 'compaction/end') {
        unmatchedCompactionStart = false;
      } else if (event.type === 'compaction/start') {
        unmatchedCompactionStart = cursor;
      }
    }
    if (openTurn === null) {
      if (event.type === 'turn/end') {
        openTurn = false;
      } else if (event.type === 'turn/start') {
        // ⚠️ turn 身份是 `event.data.turn`（一个从 1 递增的小整数），
        // **不是**事件序号。把 cursor 当成 turn 写进 compaction/start 会让
        // 宿主的 turn 归属错位（seq=42 的 turn 可能实际是第 3 轮）。
        openTurnSeq = cursor;
        const raw = event.data?.turn;
        openTurn = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
      }
    }
    if (openTurn !== null && unmatchedCompactionStart !== null && latestEndSeedSeq !== null &&
        activity?.lastUserTurnMs !== null && !readIdle) break;
  }

  return {
    openTurn: openTurn === false ? null : openTurn,
    openTurnSeq,
    unmatchedCompactionStart: unmatchedCompactionStart === false ? null : unmatchedCompactionStart,
    latestEndSeedSeq,
  };
}

const ORIGIN_META_EVENT_TYPES = new Set([
  'compaction/start',
  'compaction/summary',
  'compaction/prune',
  'compaction/end',
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
]);

/**
 * Trace a surface event back to its earliest non-metadata original `seq`
 * via `sourceEventSeqs` so surface replacements remain turn-attributable even
 * when surface `nodes` seq numbers are non-monotonic.
 */
export function resolveEventOriginSeq(session, seq, maxVisits = 64) {
  if (!Number.isSafeInteger(seq) || seq < 0) return seq;
  if (typeof session?.eventAt !== 'function') return seq;
  const visited = new Set();
  const stack = [seq];
  let minLeaf = null;
  while (stack.length > 0 && visited.size < maxVisits) {
    const cur = stack.pop();
    if (!Number.isSafeInteger(cur) || cur < 0 || visited.has(cur)) continue;
    visited.add(cur);
    const ev = session.eventAt(cur);
    if (!ev) {
      if (minLeaf === null || cur < minLeaf) minLeaf = cur;
      continue;
    }
    if (cur !== seq && ORIGIN_META_EVENT_TYPES.has(ev.type)) continue;
    const refs = Array.isArray(ev.sourceEventSeqs)
      ? ev.sourceEventSeqs
      : Array.isArray(ev.data?.sourceEventSeqs)
        ? ev.data.sourceEventSeqs
        : null;
    if (Array.isArray(refs) && refs.length > 0) {
      let pushed = false;
      for (const ref of refs) {
        if (!Number.isSafeInteger(ref) || ref < 0 || visited.has(ref)) continue;
        const refEv = session.eventAt(ref);
        if (refEv && ORIGIN_META_EVENT_TYPES.has(refEv.type)) continue;
        stack.push(ref);
        pushed = true;
      }
      if (pushed) continue;
    }
    if (minLeaf === null || cur < minLeaf) minLeaf = cur;
  }
  return minLeaf !== null ? minLeaf : seq;
}

/**
 * Determine whether surface event `seq` belongs to the active open turn
 * using original turn attribution and provenance (`resolveEventOriginSeq`),
 * never naive `seq > openTurnSeq`.
 */
export function isEventInOpenTurn(session, seq, entryState = inspectCompactionEntryState(session), event, originSeq) {
  if (!entryState || entryState.openTurn === null || !Number.isSafeInteger(entryState.openTurnSeq) || entryState.openTurnSeq < 0) {
    return false;
  }
  const ev = event ?? session?.eventAt?.(seq);
  if (!ev || ev.type === 'system/message') return false;
  if (isCompactCheckpointEvent(ev) || isExternalFoldEvent(ev, session)) {
    return false;
  }
  if (typeof ev.data?.turn === 'number' && Number.isFinite(ev.data.turn) && ev.data.turn !== entryState.openTurn) {
    return false;
  }
  return (originSeq ?? resolveEventOriginSeq(session, seq)) >= entryState.openTurnSeq;
}

/**
 * Find the first surface index >= `firstIdx` belonging to the active open turn.
 */
export function findOpenTurnSurfaceStartIndex(session, nodes, firstIdx = 0, entryState = inspectCompactionEntryState(session), visible) {
  if (!Array.isArray(nodes) || !entryState || entryState.openTurn === null) return null;
  const start = Math.max(0, firstIdx);
  for (let i = start; i < nodes.length; i += 1) {
    if (visible ? visible[i].rawMeta.inOpenTurn : isEventInOpenTurn(session, nodes[i], entryState)) return i;
  }
  return null;
}

const roles = new Map([
  ['user/message', 'user'], ['assistant/message', 'assistant'], ['tool/result', 'tool'],
  ['system/message', 'system'], ['developer/message', 'developer'],
]);

function isForeignFold(session, event) {
  return isExternalFoldEvent(event, session) ||
    (getExternalFoldClassifier() !== classifyForeignFold && Boolean(classifyForeignFold(event)));
}

/** A version binds a plan to one session and one surface revision. */
export function computeDshSnapshotVersion(session) {
  const { replaceGeneration, contentGeneration } = session?.surface ?? {};
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const identity = [session?.id, replaceGeneration, contentGeneration, session?.seq, nodes.length, nodes[0], nodes.at(-1)];
  return createHash('sha256').update(JSON.stringify(identity)).digest('base64url');
}

export function buildDshHostCapabilities(options = {}) {
  return createHostCapabilities({ tier: 1, registerTools: true, registerCommands: true,
    backgroundLlm: true, ui: true, historicalLog: true, ...options });
}

function resolveMessageKind(session, event) {
  if (isForeignFold(session, event)) return 'foreign-fold';
  if (event?.type !== 'user/message') return 'message';
  if (isCompactCheckpointEvent(event)) return 'checkpoint';
  return event.data?.source?.kind === 'runtime-context' ? 'state-snapshot' : 'message';
}

function resolveActor(event, message, role, kind, sourceKinds) {
  if (kind === 'foreign-fold') return 'unknown';
  if (kind !== 'message' || role === 'developer') return 'system';
  if (role !== 'user') return role;
  // A user-shaped envelope alone cannot attest to the identity of its author.
  const source = event.data?.source;
  if (sourceKinds.length) return 'unknown';
  if (source?.kind === 'agent-message') return 'agent';
  if (source?.kind !== 'user') return 'unknown';
  return canGrantHumanAuthorization(event, message) ? 'human' : 'unknown';
}

function getBlocks(content, selectionOnly = false) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  const blocks = [];
  for (const block of content) {
    if (typeof block?.type !== 'string' || (block.type === 'text' && typeof block.text !== 'string')) continue;
    if (!selectionOnly) blocks.push(block);
    else if (block.type === 'text') blocks.push({ type: 'text', text: block.text });
    else if (block.type === 'tool-call') blocks.push({ type: 'tool-call' });
  }
  return blocks;
}

// A provenance read must not derive a message, walk its ancestors or touch
// content. Preserve malformed identity evidence so strict validation can reject it.
export function projectDshProvenance(event, seq = event?.seq) {
  if (!event) return null;
  const role = roles.get(event.type) ?? 'unknown';
  const rawMeta = {};
  if (event.seq !== seq) rawMeta.sequenceMismatch = true;
  if (event.type === 'tool/call') {
    rawMeta.isToolCall = true;
    rawMeta.callId = event.data?.callId;
  } else if (role === 'tool') {
    const { message, callId, turn, step } = event.data ?? {};
    const id = message?.toolCallId;
    const sourceId = message?.source?.callId;
    const ids = [callId, id, sourceId].filter(value => value !== undefined);
    Object.assign(rawMeta, {
      isToolResult: true, callId: id ?? sourceId ?? callId, toolMessageId: message?.id,
      turn, step, sourceEventSeqs: Array.isArray(event.sourceEventSeqs)
        ? event.sourceEventSeqs.slice() : event.sourceEventSeqs,
    });
    if (id === undefined && sourceId === undefined) rawMeta.missingResultCallId = true;
    if (id !== undefined && sourceId !== undefined && id !== sourceId) rawMeta.conflictingCallIds = true;
    if (new Set(ids).size > 1) rawMeta.conflictingIdentity = true;
    const op = event.surfaceOp;
    if (op?.op === 'replace') rawMeta.isReplacement = true;
    if (op?.op === 'replace' && op.startSeq === op.endSeq) rawMeta.replacementTargetSeq = op.startSeq;
  }
  return { seq, role, kind: 'message', source: { actor: role === 'tool' ? 'tool' : 'unknown' }, blocks: [], rawMeta };
}

// Keep provider-specific message fields (including replay signatures) as data.
// Normal content is already represented by blocks and must not be stored twice.
function retainMessageFields(rawMeta, message, blocks) {
  if (!message) return;
  const { content } = message;
  rawMeta.messageFields = { ...message, content: undefined };
  if (typeof content === 'string') rawMeta.stringContent = true;
  else if (!Array.isArray(content) || content.length !== blocks.length) rawMeta.originalContent = content;
}

// Text is immutable. Detach block containers and provider metadata without
// sending potentially enormous tool strings through the structured clone codec.
function detachProjection(row) {
  if (row.role !== 'tool') return structuredClone(row);
  const { blocks, rawBlocks, ...fields } = row;
  const copyBlock = block => {
    if (block.type !== 'text') return structuredClone(block);
    const { text, ...meta } = block;
    return { ...structuredClone(meta), text };
  };
  return { ...structuredClone(fields), blocks: blocks.map(copyBlock),
    ...(rawBlocks && { rawBlocks: rawBlocks.map(copyBlock) }) };
}

// Synchronous span readers borrow immutable strings. Only the detached public
// snapshot below retains cloned provider objects across calls.
export function projectDshSourceMessage(session, event, message, seq = event?.seq, legacyRevision = false) {
  if (!event) return null;
  const row = projectDshProvenance(event, seq);
  const meta = row.rawMeta;
  row.kind = resolveMessageKind(session, event);
  row.blocks = getBlocks(message?.content);
  retainMessageFields(meta, message, row.blocks);
  if (!message) meta.missingProjection = true;
  if (row.role === 'user') {
    Object.assign(row, buildProjectionMetadata(event, event.data?.message ?? event.data, message, row, legacyRevision));
  }
  if (row.role === 'tool' || meta.isToolCall) {
    meta.toolName = event.data?.name ?? message?.toolName;
    meta.toolArguments = event.data?.arguments ?? message?.toolArguments ?? message?.arguments;
  }
  row.pairingDelta = computeDshPairingDelta(event);
  return row;
}

// Legacy live logs can omit the user envelope or the reply call id. Keep that
// compatibility local to revision reads. Conflicting labels always veto it.
export function projectDshRevisionSource(session, event, message, seq = event?.seq) {
  return projectDshSourceMessage(session, event, message, seq, true);
}

function projectCheckpointSource(session, event, seq, readSource) {
  if (event.type !== 'user/message') {
    const row = projectDshProvenance(event, seq);
    const kind = event.data?.source?.kind;
    if (typeof kind === 'string') row.source.kind = kind;
    return row;
  }
  const message = readSource ? readSource(session, event) :
    typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : event.data;
  return readSource ? projectDshRevisionSource(session, event, message, seq)
    : projectDshSourceMessage(session, event, message, seq);
}

function markCheckpointSource(rawMeta, source) {
  if (source?.provider === 'local-script' || source?.model === 'date-fold') rawMeta.scriptCheckpoint = true;
  if (source?.kind === 'compact-checkpoint') rawMeta.checkpoint = true;
}

function buildProjectionMetadata(event, raw, derived, row, legacyRevision = false) {
  const { kind, blocks, role } = row;
  const rawMeta = { ...row.rawMeta };
  const message = derived ?? raw;
  const source = event?.data?.source ?? raw?.source ?? message?.source;
  const clientTimeZone = event?.data?.source?.clientTimeZone ?? raw?.source?.clientTimeZone ??
    event?.source?.clientTimeZone ?? message?.source?.clientTimeZone;
  rawMeta.source = source;
  if (derived?.content == null) rawMeta.unpricedTextUnavailable = true;
  if (kind === 'checkpoint') rawMeta.workReport = source?.workReport;
  if (kind === 'foreign-fold') rawMeta.data = event.data;
  const sourceKinds = [event?.sourceKind, event?.data?.sourceKind, event?.source?.kind,
    raw?.source?.kind, raw?.sourceKind, message?.source?.kind, message?.sourceKind]
    .filter(value => typeof value === 'string' && value !== source?.kind);
  // instructionText reads the typed source. Retain reference status even when
  // the outer producer labels a projected reference as ordinary user input.
  const sourceKind = isReferenceContextKind(source?.kind) ? source.kind :
    sourceKinds.find(isReferenceContextKind) ?? source?.kind;
  if (sourceKinds.length) rawMeta.sourceKinds = sourceKinds;
  if (message?.externalFold) rawMeta.externalFold = true;
  if (message?.source !== source) rawMeta.projectedSource = message?.source;
  if (message?.role !== role) rawMeta.projectedRole = message?.role;
  if (!Array.isArray(derived?.content)) rawMeta.nonArrayContent = true;
  if (Array.isArray(derived?.content) && blocks.length !== derived.content.length) {
    rawMeta.invalidBlocks = true;
    rawMeta.invalidText = derived.content.some(block => block?.type === 'text' && typeof block.text !== 'string');
  }
  const projected = {
    actor: resolveActor(event, message, role, kind, sourceKinds),
    ...(typeof sourceKind === 'string' && { kind: sourceKind }),
    ...(typeof clientTimeZone === 'string' && { clientTimeZone }),
  };
  const consistent = role === 'user' && kind === 'message' && !sourceKinds.length && !rawMeta.externalFold;
  if (role === 'user') {
    const candidate = message ?? event.data;
    rawMeta.idleUserInput = canTriggerIdleCompaction({ ...candidate, role: candidate?.role ?? 'user',
      source: event.data?.source ?? candidate?.source, externalFold: event.data?.externalFold ?? candidate?.externalFold });
    markCheckpointSource(rawMeta, source);
  }
  if (role === 'user' && isQuestionPayload(event)) {
    // The card stays a reference. Only authenticated free text may revise.
    projected.verifiedReply = [];
    if (consistent && (legacyRevision || (typeof source?.callId === 'string' && source.callId.trim()))) {
      const reply = parseVerifiedQuestionReply(event);
      if (reply.valid && reply.customTexts.length) {
        projected.actor = 'human';
        projected.verifiedReply = reply.customTexts;
      }
    }
  } else if (legacyRevision && consistent && sourceKind === undefined && canReviseUserInstructions(event, message)) {
    projected.actor = 'human';
  }
  return { rawMeta, source: projected };
}

// Span consumers only retain text and comparison fields. Runtime equality
// also depends on every producer field, including extra text-block metadata.
function projectSpanMessage(event, raw, derived, row) {
  const { rawMeta, source } = buildProjectionMetadata(event, raw, derived, row);
  const { seq, role, kind, blocks } = row;
  if (kind === 'state-snapshot') return structuredClone({ seq, role, kind, source, blocks, rawMeta });
  const { nonArrayContent, invalidText, externalFold, sourceKinds } = rawMeta;
  const projectedRole = typeof rawMeta.projectedRole === 'string' ? rawMeta.projectedRole : undefined;
  return {
    seq, role, kind, source,
    blocks: blocks.filter(block => block.type === 'text').map(({ text }) => ({ type: 'text', text })),
    ...(Number.isFinite(event.time) && { time: event.time }),
    rawMeta: { nonArrayContent, invalidText, externalFold, projectedRole, sourceKinds },
  };
}

// Price projected text, but count tool calls in the durable event. Selection
// retains no tool payloads, image buffers or private source metadata in its cache.
export function translateDshEventToUniversalMessage(session, event, seq = event?.seq, options = {}) {
  const { selectionOnly = false, entryState, spanRead = false, allowHistory = true } = options;
  const kind = resolveMessageKind(allowHistory ? session : null, event);
  if (spanRead && kind === 'foreign-fold') return null;
  if (spanRead && kind === 'checkpoint') {
    const ref = event.data.source.workReport;
    // Preserve a malformed reference as an invalid one so the report reader fails closed.
    const workReport = ref && { seq: Number.isSafeInteger(ref.seq) ? ref.seq : null,
      sha256: typeof ref.sha256 === 'string' ? ref.sha256 : null };
    return { seq, role: 'user', kind, source: { actor: 'system' }, blocks: [], rawMeta: { workReport } };
  }
  const raw = event?.data?.message ?? event?.data;
  const derived = event && session?.deriveEventMessage?.(event);
  const message = derived ?? raw;
  const role = roles.get(event?.type) ?? 'unknown';
  const blocks = getBlocks(selectionOnly ? derived?.content :
    message?.content ?? message?.blocks ?? message?.text, selectionOnly);
  if (spanRead) return projectSpanMessage(event, raw, derived, { seq, role, kind, blocks });
  const rawMeta = {};
  if (!event) rawMeta.missingEvent = true;
  if (kind !== 'message') rawMeta.boundaryRole = role;
  const row = { seq, role, kind, blocks, pairingDelta: computeDshPairingDelta(event), rawMeta };
  const hasOrigins = event?.sourceEventSeqs?.length || event?.data?.sourceEventSeqs?.length;
  const originSeq = allowHistory && hasOrigins && (!selectionOnly || entryState?.openTurn != null)
    ? resolveEventOriginSeq(session, seq) : seq;
  if (entryState?.openTurn != null) {
    rawMeta.inOpenTurn = isEventInOpenTurn(session, seq, entryState, event, originSeq);
  }
  if (selectionOnly) return { ...row, source: { actor: 'unknown' } };

  if (derived == null && typeof session?.deriveEventMessage === 'function') rawMeta.missingProjection = true;
  retainMessageFields(rawMeta, message, blocks);
  Object.assign(rawMeta, projectDshProvenance(event, seq)?.rawMeta);
  const parents = event?.sourceEventSeqs ?? event?.data?.sourceEventSeqs;
  if (Array.isArray(parents)) {
    rawMeta.sourceEventSeqs = parents;
    if (role === 'tool' && event.sourceEventSeqs === undefined) rawMeta.inferredParents = true;
  }
  if (role === 'user' || role === 'tool') rawMeta.eventType = event.type;
  if (role === 'tool') {
    if (raw?.isError === true || message?.isError === true) rawMeta.isError = true;
    if (!Array.isArray((derived ?? event.data?.message)?.content)) rawMeta.invalidResultContent = true;
    rawMeta.callId = raw?.toolCallId ?? raw?.source?.callId ?? event.data?.callId;
    rawMeta.toolName = event.data?.name ?? raw?.toolName;
    rawMeta.toolArguments = event.data?.arguments ?? raw?.toolArguments ?? raw?.arguments;
  }
  if (event?.type === 'tool/call') {
    const { callId, name, arguments: args } = event.data ?? {};
    rawMeta.toolName = name;
    rawMeta.toolArguments = args;
    blocks.push({ type: 'tool-call', callId, name, args });
  }
  if (event?.type === 'compaction/summary') rawMeta.shadowedSeqs = event.data?.shadowedSeqs;
  const result = {
    ...row, originSeq,
    ...buildProjectionMetadata(event, raw, derived, row),
    ...(Number.isFinite(event?.time) && { time: event.time }),
    ...(Number.isFinite(event?.data?.turn) && { turn: event.data.turn }),
    ...(raw?.content !== message?.content && { rawBlocks: getBlocks(raw?.content) }),
  };
  // Synchronous planners only read the projection. The public snapshot still
  // owns detached blocks and provider metadata across revisions.
  return options.planning ? result : detachProjection(result);
}

function assertHistoryAccess(allowed) {
  if (!allowed) throw Object.assign(new Error('Historical log access is disabled'), { code: 'CAPABILITY_NOT_SUPPORTED' });
}

function assertFullSurface(nodes, requested, capabilities) {
  if (requested === undefined || requested === nodes) return;
  if (Array.isArray(requested) && requested.length === nodes.length &&
      nodes.every((seq, index) => requested[index] === seq)) return;
  if (!capabilities.historicalLog && Array.isArray(requested)) {
    const visible = new Set(nodes);
    assertHistoryAccess(requested.every(seq => visible.has(seq)));
  }
  throw new RangeError('A snapshot requires the complete surface in visible order');
}

// A shadowed tool must remain distinguishable from a missing original. Its
// text is immutable, but the host's block objects must never escape the port.
function projectArchivedTool(session, event, seq, purpose) {
  const rawMeta = {};
  const row = { seq, role: 'tool', kind: 'message', source: { actor: 'tool' }, blocks: [], rawMeta };
  if (purpose === 'progress') return row;
  const message = typeof session.deriveEventMessage === 'function'
    ? session.deriveEventMessage(event) : event.data?.message;
  if (purpose === 'workload') {
    rawMeta.toolChars = computeToolContentChars(message?.content);
    return row;
  }
  const parents = event.sourceEventSeqs ?? event.data?.sourceEventSeqs;
  if (Array.isArray(parents)) rawMeta.sourceEventSeqs = parents.filter(Number.isSafeInteger);
  const text = getReferenceText({ role: 'tool', blocks: getBlocks(message?.content) });
  if (text) row.blocks.push({ type: 'text', text });
  return row;
}

// Locator searches visit unrelated results and replacement parents. Only calls
// can supply a matching block. Never derive or copy the result content here.
function projectLocator(event, seq) {
  const row = projectDshProvenance(event, seq);
  if (row.rawMeta.isToolCall) {
    const { callId, name, arguments: args } = event.data ?? {};
    row.blocks.push({ type: 'tool-call', callId, name, args });
  } else if (row.role === 'assistant') {
    const blocks = event.data?.message?.content;
    if (Array.isArray(blocks)) row.blocks = blocks.filter(block => block?.type === 'tool-call');
  } else if (row.role === 'tool') {
    const message = event.data?.message;
    row.rawMeta.toolName = event.data?.name ?? message?.toolName;
    row.rawMeta.toolArguments = event.data?.arguments ?? message?.toolArguments ?? message?.arguments;
  }
  return row;
}

const MAX_PTC_PER_CALL_SCAN = 2048;
const MAX_PTC_TOTAL_SCAN = 16384;

function inspectPtcDispatch(data, seq, inspectToolInvocation) {
  if (data?.isError === true) return;
  inspectToolInvocation({
    callId: data?.subCallId || `ptc:${data?.rootCallId}:${seq}`,
    toolName: data?.name,
    rawArgs: data?.arguments,
    eventSeq: seq,
    toolCallSeq: seq,
  });
}

function isPtcScanBoundary(event, rootCallId) {
  if (!event || event.type === 'step/end') return true;
  if (event.type !== 'tool/result') return false;
  const message = event.data?.message;
  return (message?.toolCallId ?? message?.source?.callId ?? event.data?.callId) === rootCallId;
}

// Dispatches are log-only. A Stage 1 replacement moves the visible result,
// but the original result still closes the call in the append-only log.
function scanPtcDispatches(session, ptcRoots, inspectToolInvocation) {
  let remaining = MAX_PTC_TOTAL_SCAN;
  for (const [rootCallId, startSeq] of ptcRoots) {
    const limit = Math.min(MAX_PTC_PER_CALL_SCAN, remaining);
    for (let offset = 1; offset <= limit; offset++) {
      const seq = startSeq + offset;
      const event = session.eventAt(seq);
      remaining--;
      if (isPtcScanBoundary(event, rootCallId)) break;
      if (event.type === 'tool/ptc-dispatch' && event.data?.rootCallId === rootCallId) {
        inspectPtcDispatch(event.data, seq, inspectToolInvocation);
      }
    }
    if (!remaining) break;
  }
}

function inspectAssistantCalls(session, event, eventSeq, inspectCall) {
  const message = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(event) : null;
  const content = message?.content ?? event.data?.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type !== 'tool-call' && block?.type !== 'tool_use') continue;
    inspectCall({
      callId: block.callId ?? block.id,
      toolName: block.toolName ?? block.name,
      rawArgs: block.args ?? block.arguments ?? block.input,
      eventSeq,
    });
  }
}

function inspectShadowedInvocations(session, shadowedSeqs, inspectToolInvocation) {
  if (typeof session?.eventAt !== 'function' || !Array.isArray(shadowedSeqs)) return;
  let ptcRoots;
  const inspectCall = (call) => {
    const { toolName, callId, eventSeq } = call;
    if (toolName !== 'run_code') return inspectToolInvocation(call);
    if (typeof callId !== 'string' || !callId) return;
    ptcRoots ??= new Map();
    ptcRoots.set(callId, Math.min(eventSeq, ptcRoots.get(callId) ?? Infinity));
  };
  const inspectToolCall = ({ data, seq }, fallbackSeq) => {
    const eventSeq = Number.isSafeInteger(seq) ? seq : fallbackSeq;
    inspectCall({
      callId: data?.callId ?? data?.id,
      toolName: data?.name ?? data?.toolName,
      rawArgs: data?.arguments ?? data?.args ?? data?.input,
      eventSeq,
      toolCallSeq: eventSeq,
    });
  };

  for (const seq of shadowedSeqs) {
    if (!Number.isSafeInteger(seq)) continue;
    const event = session.eventAt(seq);
    if (!event) continue;
    const eventSeq = Number.isSafeInteger(event.seq) ? event.seq : seq;
    if (event.type === 'tool/call') inspectToolCall(event, seq);
    if (event.type === 'assistant/message') inspectAssistantCalls(session, event, eventSeq, inspectCall);
    if (event.type === 'tool/ptc-dispatch') inspectPtcDispatch(event.data, eventSeq, inspectToolInvocation);

    if (!Array.isArray(event.sourceEventSeqs)) continue;
    for (const sourceSeq of event.sourceEventSeqs) {
      if (!Number.isSafeInteger(sourceSeq)) continue;
      const source = session.eventAt(sourceSeq);
      if (source?.type === 'tool/call') inspectToolCall(source, sourceSeq);
    }
  }
  if (ptcRoots?.size) scanPtcDispatches(session, ptcRoots, inspectToolInvocation);
}

function workspaceRootsOf(session) {
  const initial = session?.header?.cwd;
  const fallback = session?.workspaceRoot;
  return {
    ...(typeof initial === 'string' && { initial }),
    ...(typeof fallback === 'string' && { fallback }),
  };
}

function readWorkspaceChanges(session) {
  const changes = [];
  if (!Number.isSafeInteger(session.seq)) return changes;
  for (let seq = 0; seq < session.seq; seq++) {
    const event = session.eventAt(seq);
    if (event?.type !== 'working-directory/change') continue;
    const data = event.data;
    const path = data?.cwd ?? data?.path ?? data?.directory ?? data?.next ?? data?.to;
    changes.push({ seq: Number.isSafeInteger(event.seq) ? event.seq : seq, path: typeof path === 'string' ? path : null });
  }
  return changes;
}

// Disk probes historically take only direct path arguments. Reinjection also
// follows cited calls and successful subcalls, with bounded dispatch scans.
function readToolInvocations(session, shadowedSeqs, purpose) {
  const calls = [];
  if (purpose !== 'paths') {
    inspectShadowedInvocations(session, shadowedSeqs, call => calls.push(call));
    return calls;
  }
  const collectArgs = (rawArgs, eventSeq) => calls.push({ rawArgs, eventSeq });
  for (const seq of shadowedSeqs) {
    const ev = session.eventAt(seq);
    if (!ev) continue;
    const evSeq = Number.isSafeInteger(ev.seq) ? ev.seq : seq;
    if (ev.type === 'tool/call') {
      collectArgs(ev.data?.arguments ?? ev.data?.args, evSeq);
    } else if (ev.type === 'assistant/message') {
      const msg = typeof session.deriveEventMessage === 'function' ? session.deriveEventMessage(ev) : ev.data?.message;
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const block of content) {
        if (block?.type === 'tool-call') collectArgs(block.arguments ?? block.args, evSeq);
      }
    }
  }
  return calls;
}

const BOUNDARY_EVENT_TYPES = new Set([
  'assistant/message',
  'assistant/attempt',
  'turn/start',
  'turn/end',
  'step/start',
]);

function readTailBoundary(session) {
  if (inspectCompactionEntryState(session).openTurn === null) return null;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    if (BOUNDARY_EVENT_TYPES.has(session.eventAt(seq)?.type)) return seq;
  }
  return -1;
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

// A dispatch may exist only in the durable log. Supply original result
// coordinates; the planner follows replacements and applies recall policy.
function readPendingBatch(session, entryState = inspectCompactionEntryState(session)) {
  if (entryState.openTurn === null) return { resultSeqs: [] };
  const tail = resolvePendingBatchTail(session, entryState);
  const results = new Map();
  let calls = new Set();
  let step;
  let reachedPreviousBatch = false;
  const { turn, end } = tail;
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
    // Batch membership comes from the durable call and result envelopes.
    const message = data?.message;
    if (message?.isError === true || !Array.isArray(message?.content)) continue;
    const id = message?.toolCallId ?? message?.source?.callId;
    if (id && !results.has(id)) results.set(id, seq);
  }
  if (calls.size < 2) return { resultSeqs: [] };
  const resultSeqs = [...calls].map(id => results.get(id)).filter(Number.isSafeInteger);
  if (resultSeqs.length && turn !== entryState.openTurn) {
    for (let seq = end - 1; seq >= 0; seq--) {
      const event = session.eventAt(seq);
      if (!event || event.type === 'turn/end') break;
      if (event.type !== 'turn/start') continue;
      if (event.data?.turn === turn) {
        const nodes = session.surface?.nodes ?? [];
        const start = findOpenTurnSurfaceStartIndex(session, nodes, 0, { openTurn: turn, openTurnSeq: seq });
        if (start !== null) return { resultSeqs, inheritedStartSeq: nodes[start] };
      }
      break;
    }
  }
  return { resultSeqs };
}

function createVersionGuard(session, snapshotVersion) {
  const limit = session.seq;
  // Compare the same scalar fields as the opaque version on the hot path.
  const id = session.id;
  const { replaceGeneration, contentGeneration } = session.surface ?? {};
  const nodes = Array.isArray(session.surface?.nodes) ? session.surface.nodes : [];
  const first = nodes[0], last = nodes.at(-1), count = nodes.length;
  const wasCurrent = computeDshSnapshotVersion(session) === snapshotVersion;
  function assertCurrentVersion() {
    const surface = session.surface;
    const current = surface?.nodes;
    if (!wasCurrent || session.seq !== limit || session.id !== id ||
        surface?.replaceGeneration !== replaceGeneration || surface?.contentGeneration !== contentGeneration ||
        (current?.length ?? 0) !== count || current?.[0] !== first || current?.at(-1) !== last) {
      throw Object.assign(new Error('Compaction snapshot has changed'), { code: 'SNAPSHOT_VERSION_MISMATCH' });
    }
  }
  function checked(read) {
    assertCurrentVersion();
    const result = read();
    assertCurrentVersion();
    return result;
  }
  return { checked, assertCurrentVersion };
}

function createDshHistory(session, snapshotVersion, {
  readSource, spanRead = false, guard = createVersionGuard(session, snapshotVersion), entryState,
} = {}) {
  const limit = session.seq;
  const { checked, assertCurrentVersion } = guard;
  let tailBoundary;
  return {
    getWorkspaceChanges: () => checked(() => readWorkspaceChanges(session)),
    getToolInvocations: (seqs, purpose) => checked(() => structuredClone(readToolInvocations(session, seqs, purpose))),
    getSpanEndTime: seqs => checked(() => {
      let latest = null;
      for (const seq of seqs) {
        const time = session.eventAt(seq)?.time;
        if (Number.isFinite(time) && time > (latest ?? 0)) latest = time;
      }
      return latest;
    }),
    getToolLocator: seq => checked(() => findToolLocator(session, seq, session.eventAt(seq))),
    getTailBoundary: () => checked(() => {
      if (tailBoundary === undefined) tailBoundary = readTailBoundary(session);
      return tailBoundary;
    }),
    getPendingBatch: () => checked(() => readPendingBatch(session, entryState)),
    ...(Number.isSafeInteger(limit) && limit >= 0 && { endSeqExclusive: limit }),
    hasDirectoryChange(after, before) {
      assertCurrentVersion();
      let changed = false;
      const end = Number.isSafeInteger(limit) ? Math.min(limit, before) : before;
      for (let seq = after + 1; seq < end; seq++) {
        const type = session.eventAt(seq)?.type;
        if (type === 'working-directory/change' || type === 'workspace-root/change') {
          changed = true;
          break;
        }
      }
      assertCurrentVersion();
      return changed;
    },
    getCompactionRecords() {
      assertCurrentVersion();
      return structuredClone(getSessionIndex(session)?.compactionRecords ?? []);
    },
    getHeaderRouteConfig() {
      assertCurrentVersion();
      const config = safeSessionRequestHeader(session)?.config;
      return config ? resolveCacheRouteConfig(config) : null;
    },
    getBySeq(seq, options) {
      assertCurrentVersion();
      if (!Number.isSafeInteger(seq) || seq < 0 || seq >= limit) return null;
      const event = session.eventAt(seq);
      if (!event) {
        assertCurrentVersion();
        return null;
      }
      if (options?.purpose === 'locator') {
        const row = projectLocator(event, seq);
        assertCurrentVersion();
        return spanRead ? row : structuredClone(row);
      }
      if (options?.purpose === 'tool-call') {
        assertCurrentVersion();
        if (event.type !== 'tool/call') return null;
        const row = projectDshSourceMessage(session, event, null, seq);
        row.rawMeta.toolName ??= event.data?.toolName;
        row.rawMeta.toolArguments ??= event.data?.args;
        assertCurrentVersion();
        return spanRead ? row : structuredClone(row);
      }
      if (options?.purpose === 'provenance') {
        const row = projectDshProvenance(event, seq);
        assertCurrentVersion();
        return row;
      }
      if (options?.purpose === 'checkpoint-source') {
        const row = projectCheckpointSource(session, event, seq, readSource);
        assertCurrentVersion();
        return spanRead ? row : detachProjection(row);
      }
      if (options?.purpose === 'summary') {
        const message = event.type === 'tool/call' ? null : typeof session.deriveEventMessage === 'function'
          ? session.deriveEventMessage(event) : event.data?.message ?? event.data;
        const row = projectDshSourceMessage(session, event, message, seq);
        if (spanRead && message) row.rawMeta.messageFields = message;
        assertCurrentVersion();
        return spanRead ? row : detachProjection(row);
      }
      if (event.type === 'tool/result' && options?.purpose) {
        return checked(() => projectArchivedTool(session, event, seq, options.purpose));
      }
      return checked(() => translateDshEventToUniversalMessage(session, event, seq));
    },
  };
}

// A span may contain archived originals. Bind reads to one revision without
// materializing unrelated rows, inspecting turns, or walking origin chains.
export function createDshReadSnapshot(input, { readSource, capabilities, includeVisible = false, endSeq } = {}) {
  if (Array.isArray(input?.visible)) {
    if (!capabilities || capabilities.historicalLog) return input;
    const { history, ...visibleOnly } = input;
    return visibleOnly;
  }
  if (capabilities && !capabilities.historicalLog) {
    return snapshotFromDshSession(input, { capabilities, includeTurnState: false });
  }
  const snapshotVersion = computeDshSnapshotVersion(input);
  const nodes = input?.surface?.nodes ?? [];
  const last = includeVisible && Number.isSafeInteger(endSeq) ? nodes.indexOf(endSeq) : nodes.length - 1;
  const visible = includeVisible ? nodes.map((seq, index) => {
    const event = input.eventAt(seq);
    if (!event) return { seq, role: 'unknown', kind: 'message', source: { actor: 'unknown' },
      blocks: [], rawMeta: { missingEvent: true } };
    // Pairing validation still covers the full surface. A bounded wave needs
    // no derived messages or tool bodies from the suffix beyond its endpoint.
    if (index > last) return { ...projectDshProvenance(event, seq), pairingDelta: computeDshPairingDelta(event) };
    return projectDshSourceMessage(input, event, input.deriveEventMessage?.(event), seq);
  }) : [];
  return { visible, turnState: {}, snapshotVersion, workspaceRoots: workspaceRootsOf(input),
    ...(typeof input?.eventAt === 'function' && { history: createDshHistory(input, snapshotVersion, { readSource, spanRead: true }) }) };
}

/** A plan's inclusive endpoints must describe the same rows at selection and application. */
export function snapshotFromDshSession(session, options = {}) {
  const capabilities = options.capabilities ?? buildDshHostCapabilities();
  assertHostCapabilities(capabilities);
  const seqs = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  assertFullSurface(seqs, options.seqs, capabilities);
  const snapshotVersion = computeDshSnapshotVersion(session);
  const turnState = { openTurn: null, openTurnStartSeq: null, lastActivityMs: null, lastUserTurnMs: null };
  if (!options.selectionOnly && options.includeTurnState !== false) {
    Object.assign(turnState, { lastActivitySeq: null, idleEligible: false, compactedAfterLastActivity: false });
  }
  // A reverse turn scan and the origin graph both require the durable log.
  const allowHistory = capabilities.historicalLog;
  const entryState = allowHistory && options.includeTurnState !== false ? inspectCompactionEntryState(session, turnState) : null;
  const projection = { entryState, selectionOnly: options.selectionOnly, allowHistory };
  const visible = seqs.map(seq => translateDshEventToUniversalMessage(session, session?.eventAt?.(seq), seq, projection));
  if (entryState?.openTurn != null) {
    const start = Number.isInteger(options.minStartIdx) ? options.minStartIdx : 0;
    const index = findOpenTurnSurfaceStartIndex(session, seqs, start, entryState, visible);
    turnState.openTurn = entryState.openTurn;
    turnState.openTurnStartSeq = index === null ? null : seqs[index];
  }
  if (!options.selectionOnly) indexVisibleMessages(visible);
  const snapshot = { visible, snapshotVersion, turnState };
  if (!options.selectionOnly) snapshot.workspaceRoots = workspaceRootsOf(session);
  if (typeof session?.id === 'string') snapshot.sessionId = session.id;
  if (!options.selectionOnly) {
    // Never reverse-scan archived request/header events eagerly or when history is disabled.
    const config = safeSessionRequestHeader(session, { allowLogFallback: false })?.config;
    if (config) snapshot.rawMeta = { headerConfig: resolveCacheRouteConfig(config) };
  }
  if (capabilities.historicalLog && options.includeHistory !== false && typeof session?.eventAt === 'function') {
    snapshot.history = createDshHistory(session, snapshotVersion);
  }
  return snapshot;
}

// The live tail probe runs at every step. Do not derive older visible results
// or walk their ancestry. Discovery alone only needs the visible coordinates.
export function createTailSnapshot(input, { capabilities, metadataOnly = false } = {}) {
  if (Array.isArray(input?.visible)) return createDshReadSnapshot(input, { capabilities });
  if (typeof input?.eventAt !== 'function' || (capabilities && !capabilities.historicalLog)) return null;
  const snapshot = createDshReadSnapshot(input, { capabilities });
  const boundary = snapshot.history.getTailBoundary();
  if (boundary === null) return snapshot;
  for (const seq of Array.isArray(input.surface?.nodes) ? input.surface.nodes : []) {
    if (!Number.isSafeInteger(seq) || seq <= boundary) continue;
    const event = input.eventAt(seq);
    if (event?.type !== 'tool/result') continue;
    snapshot.visible.push(metadataOnly ? projectDshProvenance(event, seq)
      : translateDshEventToUniversalMessage(input, event, seq, { allowHistory: false, planning: true }));
  }
  return snapshot;
}

// Boundary queries need coordinates, pairing and durable identity, never the
// projected body. Keep the same origin rules as a detached snapshot.
function planningMetadata(session, event, seq, entryState) {
  const row = projectDshProvenance(event, seq);
  if (!row) return { seq, role: 'unknown', kind: 'message', source: { actor: 'unknown' },
    blocks: [], rawMeta: { missingEvent: true } };
  row.kind = resolveMessageKind(session, event);
  row.pairingDelta = computeDshPairingDelta(event);
  if (row.role === 'user') markCheckpointSource(row.rawMeta, event.data?.source ?? event.data?.message?.source);
  if (entryState?.openTurn != null) {
    const hasOrigins = event.sourceEventSeqs?.length || event.data?.sourceEventSeqs?.length;
    const origin = hasOrigins ? resolveEventOriginSeq(session, seq) : seq;
    row.rawMeta.inOpenTurn = isEventInOpenTurn(session, seq, entryState, event, origin);
    if (row.role === 'tool' && event.data?.message?.isError === true) row.rawMeta.isError = true;
  }
  return row;
}

// Prefix inspection stops at the first ordinary message, often the first row.
export function createCheckpointPrefixReader(input) {
  if (Array.isArray(input?.visible)) return indexVisibleMessages(input.visible);
  const guard = createVersionGuard(input, computeDshSnapshotVersion(input));
  return { get: seq => guard.checked(() => planningMetadata(null, input.eventAt(seq), seq)) };
}

// Only build a surface when a planner requests it. For example, a batch
// probe can reject an idle or serial turn without visiting any visible rows.
export function createPlanningSnapshot(input, { surfaceNodes, capabilities, includeTurnState = true,
  metadataOnly = false, onlySeqs } = {}) {
  if (Array.isArray(input?.visible)) return createDshReadSnapshot(input, { capabilities });
  if (typeof input?.eventAt !== 'function') return null;
  if (capabilities) assertHostCapabilities(capabilities);
  const allowHistory = capabilities?.historicalLog ?? true;
  const snapshotVersion = computeDshSnapshotVersion(input);
  const guard = createVersionGuard(input, snapshotVersion);
  // Explicit spans can include archived coordinates only with log access.
  const subset = allowHistory && Array.isArray(surfaceNodes);
  const nodes = subset ? surfaceNodes.map(node => typeof node === 'number' ? node : node?.seq)
    .filter(Number.isInteger) : input.surface?.nodes ?? [];
  const entryState = allowHistory && !subset && includeTurnState ? inspectCompactionEntryState(input) : undefined;
  const turnState = { openTurn: entryState?.openTurn ?? null, openTurnStartSeq: null };
  const projection = { entryState, allowHistory: allowHistory && !subset, planning: true };
  const selected = onlySeqs instanceof Set && onlySeqs.size > 0 ? onlySeqs : null;
  function project(seq) {
    const event = input.eventAt(seq);
    if (metadataOnly) return planningMetadata(projection.allowHistory ? input : null, event, seq, entryState);
    if (selected && !selected.has(seq) && event) {
      const row = projectDshProvenance(event, seq);
      // Without archive lookups the locator must still see visible declarations.
      if (!allowHistory && row.role === 'assistant') {
        row.blocks = getBlocks(event.data?.message?.content).filter(block => block.type === 'tool-call');
      }
      return row;
    }
    return translateDshEventToUniversalMessage(input, event, seq, projection);
  }
  guard.assertCurrentVersion();
  let visible;
  function surface() {
    if (visible) {
      guard.assertCurrentVersion();
      return visible;
    }
    visible = guard.checked(() => nodes.map(project));
    if (entryState?.openTurn != null) {
      turnState.openTurnStartSeq = visible.find(row => row.rawMeta?.inOpenTurn)?.seq ?? null;
    }
    return visible;
  }
  const snapshot = {
    snapshotVersion,
    get visible() { return surface(); },
    get turnState() {
      if (entryState?.openTurn != null) surface();
      return turnState;
    },
  };
  if (projection.allowHistory) snapshot.history = createDshHistory(input, snapshotVersion, { guard, entryState });
  return snapshot;
}

// Collapse prices and checks pairing on structural rows. Materialize a row
// only for text or user classification, never to resolve an absent coordinate.
export function createCollapseView(input, { surfaceNodes, capabilities } = {}) {
  const snapshot = createPlanningSnapshot(input, { surfaceNodes, capabilities, metadataOnly: true, includeTurnState: false });
  if (!snapshot || Array.isArray(input?.visible)) return { snapshot };
  const guard = createVersionGuard(input, snapshot.snapshotVersion);
  const projected = new Map();
  function readVisible(row) {
    return guard.checked(() => {
      const { seq } = row;
      if (indexVisibleMessages(snapshot.visible).get(seq) !== row) throw new RangeError('Unknown visible row');
      if (!projected.has(seq)) {
        projected.set(seq, translateDshEventToUniversalMessage(input, input.eventAt(seq), seq, {
          allowHistory: false, planning: true,
        }));
      }
      return projected.get(seq);
    });
  }
  return { snapshot, readVisible };
}

const spanFilters = {
  runtime: event => event.type === 'user/message' && event.data?.source?.kind === 'runtime-context',
  report: event => event.type === 'assistant/message' || (event.type === 'user/message' && isCompactCheckpointEvent(event)),
  dates: event => event.type !== 'tool/result' && event.type !== 'system/message' && event.type !== 'developer/message' &&
    !isCompactCheckpointEvent(event) && event.data?.source?.kind !== 'runtime-context',
};

// Span queries can reference archived originals. They never mint a snapshot
// version and must check access again for references outside the initial span.
export function createMessageReader(sessionOrSnapshot, seqs, options = {}) {
  const { capabilities, purpose, shouldIncludeEvent = spanFilters[purpose] } = options;
  const allowHistory = capabilities === undefined || capabilities?.historicalLog === true;
  const snapshot = Array.isArray(sessionOrSnapshot?.visible) ? sessionOrSnapshot : null;
  const readSnapshot = snapshot && createSnapshotReader(snapshot);
  let allowed = null;
  let allowedNodes = null;
  let allowedVersion = null;
  const resolveAllowed = () => {
    if (snapshot) return allowed ??= new Set(snapshot.visible.map(message => message.seq));
    const nodes = Array.isArray(sessionOrSnapshot?.surface?.nodes) ? sessionOrSnapshot.surface.nodes : [];
    const hasGen = Number.isSafeInteger(sessionOrSnapshot?.surface?.replaceGeneration);
    const version = computeDshSnapshotVersion(sessionOrSnapshot);
    if (!allowed || !hasGen || nodes !== allowedNodes || version !== allowedVersion || nodes.length !== allowed.size) {
      allowed = new Set(nodes);
      allowedNodes = nodes;
      allowedVersion = version;
    }
    return allowed;
  };
  if (!allowHistory) assertHistoryAccess(seqs.every(seq => resolveAllowed().has(seq)));
  return seq => {
    if (!allowHistory) assertHistoryAccess(resolveAllowed().has(seq));
    if (readSnapshot) return readSnapshot(seq);
    const event = sessionOrSnapshot?.eventAt?.(seq);
    if (!event || (shouldIncludeEvent && !shouldIncludeEvent(event))) return null;
    return translateDshEventToUniversalMessage(sessionOrSnapshot, event, seq, { spanRead: Boolean(purpose), allowHistory });
  };
}
