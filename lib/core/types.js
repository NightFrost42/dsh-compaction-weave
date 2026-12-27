// A visible message carries only data. Missing provenance never grants authority.
// History is an optional read port, distinct from the immutable visible sequence.
// Only the adapter interprets the version or determines turn membership.

export const UNIVERSAL_ACTORS = Object.freeze(/** @type {const} */ (['human', 'assistant', 'tool', 'system', 'agent', 'unknown']));
export const UNIVERSAL_MESSAGE_KINDS = Object.freeze(/** @type {const} */ (['message', 'checkpoint', 'state-snapshot', 'foreign-fold']));
export const HOST_TIERS = Object.freeze(/** @type {const} */ ([1, 2, 3]));
const ROLES = /** @type {const} */ (['user', 'assistant', 'system', 'developer', 'tool', 'unknown']);

/**
 * @typedef {typeof UNIVERSAL_ACTORS[number]} UniversalActor
 * @typedef {typeof UNIVERSAL_MESSAGE_KINDS[number]} UniversalMessageKind
 * @typedef {{type:'text', text:string}} TextBlock
 * @typedef {TextBlock | {type:'tool-call', id?:string, name?:string, args?:unknown} |
 *   {type:'tool-result', callId?:string, result?:unknown} | {type:'image', url?:string} |
 *   {type:string, [key:string]:unknown}} UniversalBlock
 * @typedef {{actor:UniversalActor, kind?:string, clientTimeZone?:string, verifiedReply?:readonly string[], rawMeta?:Record<string,unknown>}} UniversalSource
 * @typedef {{seq:number, role:typeof ROLES[number], kind:UniversalMessageKind,
 *   blocks:readonly UniversalBlock[], rawBlocks?:readonly UniversalBlock[], source:UniversalSource,
 *   time?:number, originSeq?:number, turn?:number, pairingDelta?:number, sourceKind?:string, externalFold?:boolean,
 *   rawMeta?:Record<string,unknown>}} UniversalMessage
 * @typedef {{initial?:string, fallback?:string}} WorkspaceRoots
 * @typedef {{seq:number, path:string|null}} WorkspaceChange
 * @typedef {{eventSeq:number,toolCallSeq?:number,callId?:unknown,toolName?:unknown,rawArgs?:unknown}} ToolInvocation
 * @typedef {{resultSeqs:readonly number[], inheritedStartSeq?:number}} PendingBatch
 * @typedef {{tailBoundarySeq?:number,pendingBatch?:PendingBatch,openTurn?:number|null, openTurnStartSeq?:number|null,
 *   lastActivityMs?:number|null, lastUserTurnMs?:number|null, lastActivitySeq?:number|null,
 *   compactedAfterLastActivity?:boolean, idleEligible?:boolean}} TurnState
 * @typedef {'progress'|'reference'|'workload'|'provenance'|'checkpoint-source'|'summary'|'tool-call'|'locator'} HistoryReadPurpose
 * @typedef {{getBySeq:(seq:number, options?:{purpose:HistoryReadPurpose})=>UniversalMessage|null|undefined,
 *   hasDirectoryChange?:(after:number,before:number)=>boolean, endSeqExclusive?:number,
 *   getWorkspaceChanges?:()=>readonly WorkspaceChange[],
 *   getToolInvocations?:(seqs:readonly number[],purpose?:'paths'|'reinject')=>readonly ToolInvocation[],
 *   getSpanEndTime?:(seqs:readonly number[])=>number|null,
 *   getToolLocator?:(seq:number)=>{toolName:string,target:string},
 *   getTailBoundary?:()=>number|null, getPendingBatch?:()=>PendingBatch,
 *   getCompactionRecords?:()=>readonly Record<string,unknown>[],
 *   getHeaderRouteConfig?:()=>Record<string,unknown>|null,
 *   compactionRecords?:readonly Record<string,unknown>[]}} UniversalHistory
 * @typedef {{visible:readonly UniversalMessage[], snapshotVersion:string, turnState:TurnState,
 *   workspaceRoots?:WorkspaceRoots, history?:UniversalHistory, sessionId?:string, rawMeta?:Record<string,unknown>}} UniversalSnapshot
 * @typedef {{tier:typeof HOST_TIERS[number], registerTools:boolean, registerCommands:boolean,
 *   backgroundLlm:boolean, ui:boolean, historicalLog:boolean}} HostCapabilities
 * @typedef {'archive'|'replace-range'|'attach-quotes'|'keep'} CompactionOperation
 * @typedef {{snapshotVersion:string, tier:HostCapabilities['tier'], operations:readonly CompactionOperation[],
 *   selectedRange?:{start:number,end:number}|null, rawMeta?:Record<string,unknown>}} CompactionPlan
 * @typedef {{llm?:(messages:readonly UniversalMessage[], signal?:AbortSignal)=>Promise<string>,
 *   estimateTokens?:(text:string)=>number, signal?:AbortSignal,
 *   storage?:{read:(key:string)=>Promise<string|null>, write:(key:string,value:string)=>Promise<void>},
 *   logger?:(level:'debug'|'info'|'warn'|'error', message:string)=>void}} CoreServices
 */

/** @param {unknown} value @returns {value is Record<string,unknown>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is UniversalActor} */
export function isUniversalActor(value) {
  return UNIVERSAL_ACTORS.some(actor => actor === value);
}

/** @param {unknown} value @returns {value is UniversalMessageKind} */
export function isUniversalMessageKind(value) {
  return UNIVERSAL_MESSAGE_KINDS.some(kind => kind === value);
}

/** @param {unknown} value @returns {value is HostCapabilities} */
export function isHostCapabilities(value) {
  return isRecord(value) && HOST_TIERS.some(tier => tier === value.tier) &&
    ['registerTools', 'registerCommands', 'backgroundLlm', 'ui', 'historicalLog']
      .every(key => typeof value[key] === 'boolean');
}

/** @param {unknown} value @returns {asserts value is HostCapabilities} */
export function assertHostCapabilities(value) {
  if (!isHostCapabilities(value)) throw new TypeError('Invalid host capabilities');
}

/** @param {Partial<HostCapabilities>} [input] @returns {HostCapabilities} */
export function createHostCapabilities(input = {}) {
  const capabilities = { tier: 3, registerTools: false, registerCommands: false,
    backgroundLlm: false, ui: false, historicalLog: false, ...input };
  assertHostCapabilities(capabilities);
  return Object.freeze(capabilities);
}

// A hook inside a block or opaque metadata would bypass a top-level field filter.
/** @param {unknown} value @param {Set<object>} [path] @returns {boolean} */
function isData(value, path = new Set()) {
  if (value === null || typeof value !== 'object') return typeof value !== 'function' && typeof value !== 'symbol';
  const proto = Object.getPrototypeOf(value);
  if (path.has(value) || (proto !== null && proto !== Object.prototype && proto !== Array.prototype)) return false;
  path.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field || !('value' in field) || !isData(field.value, path)) return false;
  }
  path.delete(value);
  return true;
}

/** @param {unknown} blocks */
function isBlockList(blocks) {
  return Array.isArray(blocks) && blocks.every(block => isRecord(block) && typeof block.type === 'string' &&
    (block.type !== 'text' || typeof block.text === 'string'));
}

/** @param {unknown} value @returns {value is UniversalMessage} */
export function isUniversalMessage(value) {
  if (!isRecord(value) || !isData(value) || !Number.isSafeInteger(value.seq)) return false;
  const source = value.source;
  return ROLES.some(role => role === value.role) && isUniversalMessageKind(value.kind) &&
    isBlockList(value.blocks) && (value.rawBlocks === undefined || isBlockList(value.rawBlocks)) &&
    isRecord(source) && isUniversalActor(source.actor) &&
    (value.sourceKind === undefined || typeof value.sourceKind === 'string') &&
    (value.externalFold === undefined || typeof value.externalFold === 'boolean') &&
    (source.kind === undefined || typeof source.kind === 'string') &&
    (source.verifiedReply === undefined || (Array.isArray(source.verifiedReply) &&
      (!source.verifiedReply.length || (source.actor === 'human' && value.role === 'user' && value.kind === 'message')) &&
      source.verifiedReply.every(text => typeof text === 'string'))) &&
    (source.clientTimeZone === undefined || typeof source.clientTimeZone === 'string') &&
    (source.rawMeta === undefined || isRecord(source.rawMeta)) &&
    (value.rawMeta === undefined || isRecord(value.rawMeta)) &&
    ['time', 'turn', 'originSeq'].every(key => value[key] === undefined || Number.isFinite(value[key])) &&
    (value.pairingDelta === undefined || Number.isSafeInteger(value.pairingDelta));
}

/**
 * @param {Pick<UniversalMessage,'seq'|'role'|'blocks'> & Partial<Omit<UniversalMessage,'source'>> &
 *   {source?:Omit<UniversalSource,'actor'> & {actor?:unknown}}} input
 * @returns {UniversalMessage}
 */
export function createUniversalMessage(input) {
  const actor = input.source?.actor;
  const message = { kind: 'message', ...input,
    source: { ...input.source, actor: isUniversalActor(actor) ? actor : 'unknown' } };
  if (!isUniversalMessage(message)) throw new TypeError('Invalid universal message');
  return message;
}

/** @param {unknown} value @param {HostCapabilities} [capabilities] @returns {value is UniversalSnapshot} */
export function isUniversalSnapshot(value, capabilities) {
  if (!isRecord(value) || typeof value.snapshotVersion !== 'string' || !value.snapshotVersion.trim()) return false;
  const { visible, history, turnState, ...metadata } = value;
  if (!Array.isArray(visible) || !visible.every(isUniversalMessage) || !isRecord(turnState)) return false;
  if (new Set(visible.map(message => message.seq)).size !== visible.length) return false;
  if (!isData(metadata) || !isData(turnState) || (value.sessionId !== undefined && typeof value.sessionId !== 'string') ||
      (value.rawMeta !== undefined && !isRecord(value.rawMeta))) return false;
  if (!['openTurn', 'openTurnStartSeq', 'lastActivityMs', 'lastUserTurnMs']
    .every(key => turnState[key] == null || Number.isFinite(turnState[key]))) return false;
  const roots = value.workspaceRoots;
  if (roots !== undefined && (!isRecord(roots) ||
      [roots.initial, roots.fallback].some(path => path !== undefined && typeof path !== 'string'))) return false;
  const batch = turnState.pendingBatch;
  if (batch !== undefined && (!isRecord(batch) || !Array.isArray(batch.resultSeqs) ||
      !batch.resultSeqs.every(Number.isSafeInteger) ||
      (batch.inheritedStartSeq !== undefined && !Number.isSafeInteger(batch.inheritedStartSeq)))) return false;
  if (turnState.tailBoundarySeq !== undefined && !Number.isSafeInteger(turnState.tailBoundarySeq)) return false;
  const activitySeq = turnState.lastActivitySeq;
  if (activitySeq != null && (typeof activitySeq !== 'number' || !Number.isSafeInteger(activitySeq) || activitySeq < 0)) return false;
  if (!['compactedAfterLastActivity', 'idleEligible']
    .every(key => turnState[key] === undefined || typeof turnState[key] === 'boolean')) return false;
  if (history === undefined) return true;
  if ((capabilities && capabilities.historicalLog !== true) || !isRecord(history)) return false;
  // Validation must not invoke a lazy history lookup through an accessor.
  if (Reflect.ownKeys(history).some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(history, key) ?? {}, 'value'))) return false;
  const { getBySeq, getCompactionRecords, getHeaderRouteConfig, hasDirectoryChange, endSeqExclusive,
    getWorkspaceChanges, getToolInvocations, getSpanEndTime, getToolLocator, getTailBoundary, getPendingBatch, ...records } = history;
  return typeof getBySeq === 'function' &&
    [getWorkspaceChanges, getToolInvocations, getSpanEndTime, getToolLocator, getTailBoundary, getPendingBatch]
      .every(port => port === undefined || typeof port === 'function') &&
    (getCompactionRecords === undefined || typeof getCompactionRecords === 'function') &&
    (getHeaderRouteConfig === undefined || typeof getHeaderRouteConfig === 'function') &&
    (hasDirectoryChange === undefined || typeof hasDirectoryChange === 'function') &&
    (endSeqExclusive === undefined || (typeof endSeqExclusive === 'number' && Number.isSafeInteger(endSeqExclusive) && endSeqExclusive >= 0)) &&
    isData(records) && (records.compactionRecords === undefined ||
    (Array.isArray(records.compactionRecords) && records.compactionRecords.every(isRecord)));
}

/** @param {unknown} value @param {HostCapabilities} [capabilities] @returns {asserts value is UniversalSnapshot} */
export function assertUniversalSnapshot(value, capabilities) {
  if (!isUniversalSnapshot(value, capabilities)) throw new TypeError('Invalid universal snapshot');
}

/** @param {UniversalSnapshot} input @param {HostCapabilities} [capabilities] @returns {UniversalSnapshot} */
export function createUniversalSnapshot(input, capabilities) {
  const { history, ...snapshot } = input;
  const result = capabilities?.historicalLog === true && history ? { ...snapshot, history } : snapshot;
  assertUniversalSnapshot(result, capabilities);
  const { visible, turnState, snapshotVersion, sessionId, rawMeta, workspaceRoots } = snapshot;
  indexVisibleMessages(visible);
  return { visible, turnState, snapshotVersion, ...(sessionId !== undefined && { sessionId }),
    ...(workspaceRoots && { workspaceRoots }), ...(rawMeta && { rawMeta }), ...('history' in result && { history }) };
}

/** @param {UniversalMessage} message @returns {TextBlock[]} */
export function getMessageTextBlocks(message) {
  return message.blocks.filter(/** @returns {block is TextBlock} */ block =>
    block.type === 'text' && typeof block.text === 'string');
}

/** @param {UniversalMessage} message */
export function extractMessageText(message) {
  return getMessageTextBlocks(message).map(block => block.text).join('\n');
}

// Build once when publishing an immutable surface. Span and provenance queries
// can then look up a single row without iterating the rest of the conversation.
/** @type {WeakMap<readonly UniversalMessage[], Map<number,UniversalMessage>>} */
const visibleIndexes = new WeakMap();

/** @param {readonly UniversalMessage[]} rows */
export function indexVisibleMessages(rows) {
  let index = visibleIndexes.get(rows);
  if (!index) {
    index = new Map(rows.map(message => [message.seq, message]));
    visibleIndexes.set(rows, index);
  }
  return index;
}

/** Prefer the detached projection. A history port cannot substitute a different original.
 * @param {UniversalSnapshot} snapshot @param {HistoryReadPurpose} [purpose]
 */
export function createSnapshotReader(snapshot, purpose) {
  const visible = indexVisibleMessages(snapshot.visible);
  const options = purpose ? { purpose } : undefined;
  return (/** @type {number} */ seq) => {
    const message = visible.get(seq) ?? snapshot.history?.getBySeq(seq, options);
    return message?.seq === seq ? message : null;
  };
}

/** @param {UniversalSnapshot} snapshot */
export function readCompactionRecords(snapshot) {
  return snapshot.history?.compactionRecords ?? snapshot.history?.getCompactionRecords?.() ?? [];
}

/** Adapters can keep original checkpoint fields together or expose neutral fields directly.
 * @param {UniversalMessage} message @returns {Record<string,unknown>}
 */
export function getCheckpointMetadata(message) {
  const meta = message.rawMeta;
  return { ...message.source?.rawMeta, ...(isRecord(meta?.source) && meta.source), ...meta };
}
