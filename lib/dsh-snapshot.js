// Translate durable events and projected messages into one read-only surface.
// Only this adapter understands event origins, open turns and generation counters.
// No compaction policy or session writes belong here.

import { createHash } from 'node:crypto';
import { createHostCapabilities, assertHostCapabilities, createSnapshotReader } from './core/types.js';
import { isValidIdleTime } from './core/idle.js';
import { computeToolContentChars, resolveCacheRouteConfig } from './cache-health.js';
import { safeSessionRequestHeader } from './meter.js';
import { canGrantHumanAuthorization, canTriggerIdleCompaction, isExternalFoldEvent,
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
  if (source?.kind === 'agent-message') return 'agent';
  if (source?.kind !== 'user' || sourceKinds.length) return 'unknown';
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

function buildProjectionMetadata(event, raw, derived, row) {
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
  return { rawMeta, source: {
    actor: resolveActor(event, message, role, kind, sourceKinds),
    ...(typeof sourceKind === 'string' && { kind: sourceKind }),
    ...(typeof clientTimeZone === 'string' && { clientTimeZone }),
  } };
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
  const { selectionOnly = false, entryState, spanRead = false } = options;
  const kind = resolveMessageKind(session, event);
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
  const originSeq = hasOrigins && (!selectionOnly || entryState?.openTurn != null)
    ? resolveEventOriginSeq(session, seq) : seq;
  if (entryState?.openTurn != null) {
    rawMeta.inOpenTurn = isEventInOpenTurn(session, seq, entryState, event, originSeq);
  }
  if (selectionOnly) return { ...row, source: { actor: 'unknown' } };

  if (derived == null && typeof session?.deriveEventMessage === 'function') rawMeta.missingProjection = true;
  if (typeof message?.content === 'string') rawMeta.stringContent = true;
  const parents = event?.sourceEventSeqs ?? event?.data?.sourceEventSeqs;
  if (Array.isArray(parents)) rawMeta.sourceEventSeqs = parents;
  if (role === 'user' || role === 'tool') rawMeta.eventType = event.type;
  if (role === 'tool') {
    rawMeta.callId = raw?.toolCallId ?? raw?.source?.callId ?? event.data?.callId;
    rawMeta.toolName = event.data?.name ?? raw?.toolName;
    rawMeta.toolArguments = event.data?.arguments ?? raw?.toolArguments ?? raw?.arguments;
  }
  if (event?.type === 'tool/call') {
    const { callId, name, arguments: args } = event.data ?? {};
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
  return structuredClone(result);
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

function createDshHistory(session, snapshotVersion) {
  const limit = session.seq;
  function assertCurrentVersion() {
    if (computeDshSnapshotVersion(session) !== snapshotVersion) {
      throw Object.assign(new Error('Compaction snapshot has changed'), { code: 'SNAPSHOT_VERSION_MISMATCH' });
    }
  }
  return {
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
      if (!event) return null;
      if (event.type === 'tool/result' && options?.purpose) {
        return projectArchivedTool(session, event, seq, options.purpose);
      }
      return translateDshEventToUniversalMessage(session, event, seq);
    },
  };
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
  const entryState = options.includeTurnState === false ? null : inspectCompactionEntryState(session, turnState);
  const projection = { entryState, selectionOnly: options.selectionOnly };
  const visible = seqs.map(seq => translateDshEventToUniversalMessage(session, session?.eventAt?.(seq), seq, projection));
  if (entryState?.openTurn != null) {
    const start = Number.isInteger(options.minStartIdx) ? options.minStartIdx : 0;
    const index = findOpenTurnSurfaceStartIndex(session, seqs, start, entryState, visible);
    turnState.openTurn = entryState.openTurn;
    turnState.openTurnStartSeq = index === null ? null : seqs[index];
  }
  const snapshot = { visible, snapshotVersion, turnState };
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
    return translateDshEventToUniversalMessage(sessionOrSnapshot, event, seq, { spanRead: Boolean(purpose) });
  };
}
