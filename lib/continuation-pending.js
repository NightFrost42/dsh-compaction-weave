// One frozen continuation range per logical session. Appended tail messages do
// not change the identity or reset paid-page receipts and retry-call budgets.
import {createHash,randomUUID} from 'node:crypto';
const fail=(code,message)=>Object.assign(new Error(message),{code});
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function readPendingContinuation(store, session, readOpts) {
  const expected = readOpts?.expectedPendingId;
  const pending = store.read(session.id, expected === undefined ? readOpts : { bypassCache: true }).continuationPending;
  if (expected !== undefined && pending?.id !== expected) {
    throw fail('CONTINUATION_PENDING_CHANGED', 'Checkpoint changed. Refresh status before resuming.');
  }
  if(pending===undefined)return null;
  assertPendingStructure(pending);
  return pending;
}

// RegExp.test would otherwise accept single-element arrays via string coercion.
function isPendingDigest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

// Status and paid resumption must reject exactly the same malformed receipts.
export function assertPendingStructure(pending) {
  const { progressHistory = [], policyRestarts = [] } = pending ?? {};
  if (pending?.version !== 1 || typeof pending.id !== 'string' || !pending.id.trim() ||
      !Array.isArray(pending.seqs) || !pending.seqs.length ||
      pending.seqs.some(seq => !Number.isSafeInteger(seq) || seq < 0) ||
      new Set(pending.seqs).size !== pending.seqs.length ||
      !isPendingDigest(pending.sourceSha256) ||
      (pending.budgetTokens !== undefined && (!Number.isFinite(pending.budgetTokens) || pending.budgetTokens <= 0)) ||
      (pending.progressKey !== undefined && !isPendingDigest(pending.progressKey)) ||
      !Array.isArray(progressHistory) || !progressHistory.every(isPendingDigest) ||
      !Array.isArray(policyRestarts) || policyRestarts.some(id => typeof id !== 'string')) {
    throw fail('CONTINUATION_PENDING_INVALID', 'Saved continuation range is invalid; original context and progress retained.');
  }
}
function sourceHash(session,seqs){return hash(seqs.map(seq=>[seq,session.deriveEventMessage(session.eventAt(seq))]));}
export function assertPendingSource(session,pending) {
  const nodes=session.surface.nodes,start=nodes.indexOf(pending.seqs[0]);
  if(start<0||pending.seqs.some((seq,i)=>nodes[start+i]!==seq)||sourceHash(session,pending.seqs)!==pending.sourceSha256)throw fail('CONTINUATION_PENDING_SOURCE_CHANGED','Saved continuation source changed; refusing to restart paid pages or overwrite another range. Original history and receipts retained.');
}
export function freezeContinuation(store,session,seqs,budgetTokens,expectedPendingId) {
  // A confirmed resume may only reuse its durable receipt, never create another one.
  let pending=readPendingContinuation(store,session,{expectedPendingId});
  if(pending){assertPendingSource(session,pending);if(JSON.stringify(pending.seqs)!==JSON.stringify(seqs))throw fail('CONTINUATION_PENDING_RANGE','Finish the saved continuation range before compacting another range.');return pending;}
  pending={version:1,id:randomUUID(),seqs:[...seqs],sourceSha256:sourceHash(session,seqs),...(budgetTokens?{budgetTokens}:{})};
  store.update(session.id,state=>{if(state.continuationPending)throw fail('CONTINUATION_PENDING_CHANGED','Another continuation was started; retry without overwriting its progress.');return {...state,continuationPending:pending};});
  return pending;
}
export function clearPendingContinuation(store, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId : sessionId?.id;
  if (!store || typeof store.read !== 'function' || typeof store.update !== 'function' || typeof id !== 'string' || !id) {
    return false;
  }
  const current = store.read(id);
  if (!Object.hasOwn(current, 'continuationPending') || current.continuationPending === undefined) {
    return false;
  }
  let removed = false;
  store.update(id, (state) => {
    if (!Object.hasOwn(state, 'continuationPending') || state.continuationPending === undefined) {
      return state;
    }
    removed = true;
    const next = { ...state };
    delete next.continuationPending;
    return next;
  });
  return removed;
}
export function clearUncommittedTailPendingContinuation(store, session, tailSeqs = null, options = {}) {
  const id = session?.id;
  if (!store || typeof store.update !== 'function' || typeof id !== 'string' || !id) {
    return false;
  }
  const {
    expectedPendingId = null,
    expectedSourceSha256 = null,
    exactSeqs = false,
    requireExpectedIdentity = false,
    throwOnMismatch = false,
    canDeletePending = null,
    clearResumable = false,
  } = options ?? {};
  const nodes = Array.isArray(session?.surface?.nodes) ? session.surface.nodes : [];
  const tailSet = Array.isArray(tailSeqs) && tailSeqs.length > 0 ? new Set(tailSeqs) : null;
  let removed = false;
  store.update(id, (state) => {
    if (!Object.hasOwn(state, 'continuationPending') || state.continuationPending === undefined) {
      return state;
    }
    const pending = state.continuationPending;
    assertPendingStructure(pending);
    if (requireExpectedIdentity && !expectedPendingId) {
      if (throwOnMismatch) {
        throw fail('CONTINUATION_PENDING_CHANGED', 'Saved continuation identity could not be verified before cleanup; refusing to delete concurrent receipt.');
      }
      return state;
    }
    if (expectedPendingId && pending.id !== expectedPendingId) {
      if (throwOnMismatch) {
        throw fail('CONTINUATION_PENDING_CHANGED', 'Saved continuation identity changed before cleanup; refusing to delete concurrent receipt.');
      }
      return state;
    }
    if (expectedSourceSha256 && pending.sourceSha256 !== expectedSourceSha256) {
      if (throwOnMismatch) {
        throw fail('CONTINUATION_PENDING_SOURCE_CHANGED', 'Saved continuation source hash changed before cleanup; refusing to delete concurrent receipt.');
      }
      return state;
    }
    const committed = nodes.some((seq) => {
      const source = session.deriveEventMessage?.(session.eventAt?.(seq))?.source;
      return source?.kind === 'compact-checkpoint' && source.continuation?.pendingId === pending.id;
    });
    if (committed) {
      if (throwOnMismatch) {
        throw fail('CONTINUATION_PENDING_CHANGED', 'Saved continuation was already committed before cleanup; refusing to delete receipt.');
      }
      return state;
    }
    const startIdx = nodes.indexOf(pending.seqs[0]);
    const contiguousLive =
      startIdx >= 0 &&
      pending.seqs.every((seq, idx) => nodes[startIdx + idx] === seq);
    if (!contiguousLive) {
      if (throwOnMismatch) {
        throw fail('CONTINUATION_PENDING_SOURCE_CHANGED', 'Saved continuation source is no longer a contiguous live range; refusing to delete receipt.');
      }
      return state;
    }
    if (tailSet) {
      if (exactSeqs) {
        const matchesRange =
          pending.seqs.length === tailSeqs.length &&
          pending.seqs.every((seq, idx) => seq === tailSeqs[idx]);
        if (!matchesRange) {
          if (throwOnMismatch) {
            throw fail('CONTINUATION_PENDING_CHANGED', 'Saved continuation range changed before cleanup; refusing to delete concurrent receipt.');
          }
          return state;
        }
      } else if (!pending.seqs.every((seq) => tailSet.has(seq))) {
        return state;
      }
    }
    if (
      (exactSeqs || expectedSourceSha256 || requireExpectedIdentity) &&
      sourceHash(session, pending.seqs) !== pending.sourceSha256
    ) {
      if (throwOnMismatch) {
        throw fail('CONTINUATION_PENDING_SOURCE_CHANGED', 'Saved continuation source changed before cleanup; refusing to delete receipt.');
      }
      return state;
    }
    if (typeof canDeletePending === 'function' && !canDeletePending(pending)) {
      return state;
    }
    removed = true;
    const next = { ...state };
    delete next.continuationPending;
    if (clearResumable) delete next.resumableCompaction;
    return next;
  });
  return removed;
}
export function bindContinuationProgress(store,session,id,progressKey,{manualRetry=false,requestId,allowPolicyRestart=false}={}) {
  const updated=store.update(session.id,state=>{
    const pending=state.continuationPending;
    if(pending?.id!==id)throw fail('CONTINUATION_PENDING_CHANGED','Continuation identity changed; no provider request sent.');
    // A poll can predate an intervening write. Validate the receipt inside this transaction.
    assertPendingStructure(pending);
    const { progressHistory: history = [], policyRestarts: restarts = [] } = pending;
    if(pending.progressKey&&pending.progressKey!==progressKey){
      const canRestart=allowPolicyRestart
        ? (!requestId||!restarts.includes(requestId))
        : (manualRetry&&Boolean(requestId)&&!restarts.includes(requestId));
      if(!canRestart)throw fail('CONTINUATION_PENDING_POLICY_CHANGED','Memory rules, newer instructions or summary settings changed. Old accepted pages cannot be used under this policy. They and their usage remain saved. Use a new manual /compact to regenerate under the current policy with a bounded budget; this may incur new summary fees.');
      return {...state,continuationPending:{...pending,progressKey,progressHistory:[...new Set([...history,pending.progressKey])],policyRestarts:requestId?[...restarts,requestId]:restarts}};
    }
    return {...state,continuationPending:{...pending,progressKey}};
  });
  return {priorProgressKeys:(updated.continuationPending.progressHistory??[]).filter(key=>key!==progressKey)};
}
// Called only after transaction recovery/commit establishes durable success.
export function settleContinuation(store,session) {
  const pending=readPendingContinuation(store,session);if(!pending)return false;
  const committed=session.surface.nodes.some(seq=>{
    const source=session.deriveEventMessage(session.eventAt(seq))?.source;
    return source?.kind==='compact-checkpoint'&&source.continuation?.pendingId===pending.id&&source.continuation?.pendingSourceSha256===pending.sourceSha256;
  });
  if(!committed)return false;
  store.update(session.id,state=>{if(state.continuationPending?.id!==pending.id)throw fail('CONTINUATION_PENDING_CHANGED','Continuation identity changed during commit cleanup.');const next={...state};delete next.continuationPending;return next;});
  return true;
}

export function releaseUnstartedContinuation(store,session,id) {
  const pending=readPendingContinuation(store,session);
  if(pending?.id!==id||pending.progressKey)return;
  store.update(session.id,state=>{
    if(state.continuationPending?.id!==id||state.continuationPending.progressKey)return state;
    const next={...state};delete next.continuationPending;return next;
  });
}
