import { createSnapshotReader } from './types.js';

/** @import { UniversalMessage, UniversalSnapshot } from './types.js' */
/**
 * @typedef {{maxRefs?:number,maxDepth?:number,allowForeignFallback?:boolean}} SourceOptions
 * @typedef {{ok:boolean,refs:number,maxRefs:number,sources:number,maxDepth:number,
 *   fallback?:boolean,reason?:string,error?:unknown}} SourceState
 * @typedef {(seq:number)=>UniversalMessage|null|undefined} ReadSource
 */

// Only immutable tool-result provenance is expanded. Checkpoint provenance can
// cover older conversations; following it would silently widen this span.
export const MAX_TOOL_SOURCE_EVENTS = 4096;
export const MAX_TOOL_SOURCE_DEPTH = 64;

/** @param {string} message */
function sourceError(message) {
  return Object.assign(new Error(`archive tool source ${message}`), { code: 'ARCHIVE_SOURCE_INVALID' });
}

/** @param {UniversalMessage|null|undefined} row */
export function toolResultMessage(row) {
  return row?.role === 'tool' && !row.rawMeta?.isToolCall && row.rawMeta?.isToolResult !== false ? row : undefined;
}

/** @param {UniversalMessage} row */
function callIdOf(row) {
  const meta = row.rawMeta;
  if (meta?.isToolCall) return meta.callId;
  if (meta?.conflictingCallIds) throw sourceError(`event ${row.seq} has conflicting call IDs`);
  if (meta?.missingResultCallId) return undefined;
  if (meta?.callId !== undefined) return meta.callId;
  const result = row.blocks.find(block => block.type === 'tool-result');
  return result && 'callId' in result ? result.callId : undefined;
}

/** @param {UniversalMessage} row */
function safeCallIdOf(row) {
  return row.rawMeta?.conflictingCallIds ? undefined : callIdOf(row);
}

/** @param {UniversalMessage} row */
function refsOf(row) {
  return toolResultMessage(row) && !row.rawMeta?.inferredParents ? row.rawMeta?.sourceEventSeqs : undefined;
}

/** @param {UniversalMessage} row */
function isTool(row) {
  return Boolean(toolResultMessage(row) || row.rawMeta?.isToolCall);
}

/** @param {number} seq */
function isValidSeq(seq) {
  return Number.isSafeInteger(seq) && seq >= 0 && !Object.is(seq, -0);
}

/** @param {UniversalMessage} before @param {UniversalMessage} after */
function hasMatchingToolIdentity(before, after) {
  const a = before.rawMeta, b = after.rawMeta;
  return !a?.conflictingIdentity && !b?.conflictingIdentity && !a?.conflictingCallIds && !b?.conflictingCallIds &&
    a?.callId === b?.callId && a?.toolMessageId === b?.toolMessageId &&
    (a?.turn ?? before.turn) === (b?.turn ?? after.turn) && a?.step === b?.step;
}

/** @param {UniversalMessage} row @param {ReadSource} read */
export function resolveToolReplacementSource(row, read) {
  const refs = refsOf(row);
  if (!read || !Array.isArray(refs) || refs.length !== 1) return null;
  const [seq] = refs;
  if (!isValidSeq(seq) || !isValidSeq(row.seq) || seq >= row.seq || row.rawMeta?.replacementTargetSeq !== seq) return null;
  const source = toolResultMessage(read(seq));
  return source && source.seq === seq && !source.rawMeta?.sequenceMismatch && hasMatchingToolIdentity(source, row) ? source : null;
}

/** @param {UniversalSnapshot} snapshot */
function sourceReader(snapshot) {
  const read = createSnapshotReader(snapshot, 'provenance');
  /** @type {Map<number,UniversalMessage>} */
  const cache = new Map();
  /** @param {number} seq */
  function readSafe(seq) {
    const row = cache.get(seq) ?? read(seq);
    if (!row || row.rawMeta?.missingEvent) return null;
    cache.set(seq, row);
    return row.rawMeta?.sequenceMismatch ? null : row;
  }
  /** @param {number} seq */
  function readStrict(seq) {
    const row = readSafe(seq);
    if (row) return row;
    if (cache.has(seq)) throw sourceError(`event ${seq} has a mismatched sequence`);
    throw new Error(`archive source event ${seq} is missing`);
  }
  return { readSafe, readStrict };
}

// Earlier edges give a topological order. Integer radix passes keep large
// overlapping selections linear, including the sorted archive source list.
/** @param {Iterable<number>} values */
function inSequenceOrder(values) {
  let rows = [...values];
  if (rows.length < 64) return rows.sort((a, b) => a - b);
  let out = new Array(rows.length);
  const counts = new Uint32Array(256);
  for (let place = 1; place <= Number.MAX_SAFE_INTEGER; place *= 256) {
    counts.fill(0);
    for (const n of rows) counts[(n / place) & 255]++;
    if (counts[0] === rows.length) continue;
    for (let i = 1; i < 256; i++) counts[i] += counts[i - 1];
    for (let i = rows.length - 1; i >= 0; i--) out[--counts[(rows[i] / place) & 255]] = rows[i];
    [rows, out] = [out, rows];
  }
  return rows;
}

/**
 * Incremental O(nodes + edges) tracker for tool-result provenance ref budgets.
 * Mirrors `historySourceSeqs` validation rules strictly by default, and supports
 * opt-in bounded fallback (`allowForeignFallback: true`) for migration spans.
 */
/** @param {UniversalSnapshot} snapshot @param {SourceOptions} [options] */
export function createToolSourceBudgetTracker(snapshot, options = {}) {
  const maxRefs = options?.maxRefs !== undefined && Number.isSafeInteger(options.maxRefs) && options.maxRefs > 0
    ? options.maxRefs
    : MAX_TOOL_SOURCE_EVENTS;
  const maxDepth = options?.maxDepth !== undefined && Number.isSafeInteger(options.maxDepth) && options.maxDepth > 0
    ? options.maxDepth
    : MAX_TOOL_SOURCE_DEPTH;
  const allowForeignFallback = options?.allowForeignFallback === true;

  const selected = new Set();
  const { readSafe, readStrict } = sourceReader(snapshot);
  const sources = new Set();
  const expanded = new Set();
  const depths = new Map();
  let inspected = 0;
  let observedMaxDepth = 0;
  let fallbackUsed = false;
  /** @type {SourceState|null} */
  let failure = null;

  /** @param {string} reason @param {unknown} error */
  const failState = (reason, error, requiredRefs = inspected) => {
    failure = { ok: false, reason, error, refs: requiredRefs, maxRefs, sources: sources.size, maxDepth: observedMaxDepth };
    return failure;
  };

  const okState = () => ({
    ok: true,
    refs: inspected,
    maxRefs,
    sources: sources.size,
    maxDepth: observedMaxDepth,
    ...(allowForeignFallback ? { fallback: fallbackUsed } : {}),
  });

  /** @param {number} rootSeq @returns {SourceState} */
  const add = (rootSeq) => {
    if (failure) return failure;
    if (!isValidSeq(rootSeq) || selected.has(rootSeq)) {
      return failState('invalid', sourceError('selection must contain unique non-negative safe sequence numbers'));
    }
    let rootEvent;
    try {
      rootEvent = readStrict(rootSeq);
    } catch (error) {
      return failState('invalid', error);
    }
    selected.add(rootSeq);
    sources.delete(rootSeq);

    if (refsOf(rootEvent) === undefined) {
      return okState();
    }

    if (allowForeignFallback) {
      const queue = [{ seq: rootSeq, hop: 0 }];
      for (let head = 0; head < queue.length; head += 1) {
        const { seq, hop } = queue[head];
        const event = readSafe(seq);
        if (!event || refsOf(event) === undefined || expanded.has(seq)) continue;
        if (hop >= maxDepth) {
          fallbackUsed = true;
          continue;
        }
        expanded.add(seq);
        const refs = refsOf(event);
        if (!Array.isArray(refs) || refs.length === 0) {
          fallbackUsed = true;
          continue;
        }
        const id = safeCallIdOf(event);
        if (typeof id !== 'string' || id.length === 0) {
          fallbackUsed = true;
          continue;
        }
        const unique = new Set();
        for (const sourceSeq of refs) {
          if (inspected >= maxRefs) {
            fallbackUsed = true;
            break;
          }
          if (!isValidSeq(sourceSeq) || sourceSeq >= seq || unique.has(sourceSeq)) {
            fallbackUsed = true;
            continue;
          }
          unique.add(sourceSeq);
          const source = readSafe(sourceSeq);
          if (!source) {
            fallbackUsed = true;
            continue;
          }
          const srcId = safeCallIdOf(source);
          if (!isTool(source) || srcId !== id) {
            fallbackUsed = true;
            continue;
          }
          inspected += 1;
          observedMaxDepth = Math.max(observedMaxDepth, hop + 1);
          if (!selected.has(sourceSeq)) sources.add(sourceSeq);
          queue.push({ seq: sourceSeq, hop: hop + 1 });
        }
      }
      return okState();
    }

    const pending = [rootSeq];
    const newlyExpanded = [];
    while (pending.length) {
      const seq = /** @type {number} */ (pending.pop());
      let event;
      try {
        event = readStrict(seq);
      } catch (error) {
        return failState('invalid', error);
      }
      if (refsOf(event) === undefined || expanded.has(seq)) continue;
      expanded.add(seq);
      newlyExpanded.push(seq);
      const refs = refsOf(event);
      if (!Array.isArray(refs) || refs.length === 0) {
        return failState('invalid', sourceError(`event ${seq} has invalid or over-budget sourceEventSeqs`));
      }
      if (refs.length > maxRefs - inspected) {
        return failState('budget', sourceError(`event ${seq} has invalid or over-budget sourceEventSeqs`), inspected + refs.length);
      }
      let id;
      try {
        id = callIdOf(event);
      } catch (error) {
        return failState('invalid', error);
      }
      if (typeof id !== 'string' || id.length === 0) {
        return failState('invalid', sourceError(`event ${seq} has no tool call ID`));
      }
      const unique = new Set();
      for (const sourceSeq of refs) {
        if (!isValidSeq(sourceSeq) || sourceSeq >= seq || unique.has(sourceSeq)) {
          return failState('invalid', sourceError(`event ${seq} must cite unique earlier sequence numbers`));
        }
        unique.add(sourceSeq);
        inspected += 1;
        let source;
        try {
          source = readStrict(sourceSeq);
          if (!isTool(source) || callIdOf(source) !== id) {
            return failState('invalid', sourceError(`event ${seq} cites a different tool call at ${sourceSeq}`));
          }
        } catch (error) {
          return failState('invalid', error);
        }
        if (!selected.has(sourceSeq)) sources.add(sourceSeq);
        pending.push(sourceSeq);
      }
    }

    for (const seq of inSequenceOrder(newlyExpanded)) {
      let depth = 0;
      for (const sourceSeq of /** @type {number[]} */ (refsOf(readStrict(seq)))) {
        depth = Math.max(depth, 1 + (depths.get(sourceSeq) ?? 0));
      }
      if (depth > maxDepth) {
        return failState('depth', sourceError(`chain exceeds ${maxDepth} links`));
      }
      depths.set(seq, depth);
      observedMaxDepth = Math.max(observedMaxDepth, depth);
    }
    return okState();
  };

  return {
    add,
    get ok() { return failure === null; },
    get refs() { return inspected; },
    get sources() { return sources.size; },
    get maxDepth() { return observedMaxDepth; },
    get fallback() { return fallbackUsed; },
    get error() { return failure?.error ?? null; },
    get reason() { return failure?.reason ?? null; },
  };
}

/** Non-throwing pre-LLM inspection of tool-source ref budget and validity. */
/** @param {UniversalSnapshot} snapshot @param {ReadonlyArray<number>} seqs @param {SourceOptions} [options] */
export function inspectToolSourceBudget(snapshot, seqs, options = {}) {
  const tracker = createToolSourceBudgetTracker(snapshot, options);
  /** @type {SourceState} */
  let last = {
    ok: true,
    refs: 0,
    maxRefs: options?.maxRefs !== undefined && Number.isSafeInteger(options.maxRefs) && options.maxRefs > 0 ? options.maxRefs : MAX_TOOL_SOURCE_EVENTS,
    sources: 0,
    maxDepth: 0,
    ...(options?.allowForeignFallback === true ? { fallback: false } : {}),
  };
  for (const seq of seqs ?? []) {
    last = tracker.add(seq);
    if (!last.ok) return last;
  }
  return last;
}

/** Selected seqs remain a prefix; each earlier result/call source is added once. */
/** @param {UniversalSnapshot} snapshot @param {ReadonlyArray<number>} seqs @param {SourceOptions} [options] */
export function historySourceSeqs(snapshot, seqs, options = {}) {
  const allowForeignFallback = options?.allowForeignFallback === true;
  const selected = new Set();
  const { readSafe, readStrict } = sourceReader(snapshot);
  for (const seq of seqs) {
    if (!isValidSeq(seq) || selected.has(seq)) throw sourceError('selection must contain unique non-negative safe sequence numbers');
    selected.add(seq);
    readStrict(seq);
  }
  const sources = new Set();
  const expanded = new Set();
  let inspected = 0;

  if (allowForeignFallback) {
    // Bounded BFS fallback for migrated/foreign tool result chains: preserve the
    // nearest valid provenance links within budget and depth without throwing.
    const queue = [...selected].map(seq => ({ seq, hop: 0 }));
    for (let head = 0; head < queue.length; head += 1) {
      const { seq, hop } = queue[head];
      const event = readSafe(seq);
      if (!event || refsOf(event) === undefined || expanded.has(seq)) continue;
      if (hop >= MAX_TOOL_SOURCE_DEPTH) continue;
      expanded.add(seq);
      const refs = refsOf(event);
      if (!Array.isArray(refs) || refs.length === 0) continue;
      const id = safeCallIdOf(event);
      if (typeof id !== 'string' || id.length === 0) continue;
      const unique = new Set();
      for (const sourceSeq of refs) {
        if (inspected >= MAX_TOOL_SOURCE_EVENTS) break;
        if (!isValidSeq(sourceSeq) || sourceSeq >= seq || unique.has(sourceSeq)) continue;
        unique.add(sourceSeq);
        const source = readSafe(sourceSeq);
        if (!source) continue;
        const srcId = safeCallIdOf(source);
        if (!isTool(source) || srcId !== id) continue;
        inspected += 1;
        if (!selected.has(sourceSeq)) sources.add(sourceSeq);
        queue.push({ seq: sourceSeq, hop: hop + 1 });
      }
    }
    return { selected: [...selected], sources: inSequenceOrder(sources) };
  }

  const pending = [...selected];
  while (pending.length) {
    const seq = /** @type {number} */ (pending.pop());
    const event = readStrict(seq);
    if (refsOf(event) === undefined || expanded.has(seq)) continue;
    expanded.add(seq);
    const refs = refsOf(event);
    if (!Array.isArray(refs) || refs.length === 0 || refs.length > MAX_TOOL_SOURCE_EVENTS - inspected) throw sourceError(`event ${seq} has invalid or over-budget sourceEventSeqs`);
    const id = callIdOf(event);
    if (typeof id !== 'string' || id.length === 0) throw sourceError(`event ${seq} has no tool call ID`);
    const unique = new Set();
    for (const sourceSeq of refs) {
      if (!isValidSeq(sourceSeq) || sourceSeq >= seq || unique.has(sourceSeq)) throw sourceError(`event ${seq} must cite unique earlier sequence numbers`);
      unique.add(sourceSeq);
      inspected += 1;
      const source = readStrict(sourceSeq);
      if (!isTool(source) || callIdOf(source) !== id) throw sourceError(`event ${seq} cites a different tool call at ${sourceSeq}`);
      if (!selected.has(sourceSeq)) sources.add(sourceSeq);
      pending.push(sourceSeq);
    }
  }
  // Strictly earlier references give a topological order. Measure the longest
  // chain after collection so overlapping selected roots cannot bypass depth.
  const depths = new Map();
  for (const seq of inSequenceOrder(expanded)) {
    let depth = 0;
    for (const sourceSeq of /** @type {number[]} */ (refsOf(readStrict(seq)))) depth = Math.max(depth, 1 + (depths.get(sourceSeq) ?? 0));
    if (depth > MAX_TOOL_SOURCE_DEPTH) throw sourceError(`chain exceeds ${MAX_TOOL_SOURCE_DEPTH} links`);
    depths.set(seq, depth);
  }
  return { selected: [...selected], sources: inSequenceOrder(sources) };
}
