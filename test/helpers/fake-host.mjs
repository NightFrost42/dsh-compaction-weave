// In-memory host for rewrite and instruction-only contracts.
// A revision owns its visible rows and history. Failed writes never publish a draft.
// History readers retain the revision they were created for.

import { createHostCapabilities, createUniversalMessage, createUniversalSnapshot } from '../../lib/core/types.js';
import { readWorkspaceInvocations } from '../../lib/core/disk-liveness.js';
import { assertPlanMatchesSnapshot } from '../../lib/core/plan.js';

// A locator looks for call blocks, never the referenced output. A call-only
// read must also distinguish declarations from a standalone invocation.
function projectCall(message, purpose) {
  const meta = message.rawMeta ?? {};
  if (purpose === 'tool-call' && !meta.isToolCall) return null;
  const { seq, role, kind, turn } = message;
  const fields = {};
  for (const key of ['isToolCall', 'callId', 'toolName', 'toolArguments', 'sourceEventSeqs']) {
    if (Object.hasOwn(meta, key)) fields[key] = meta[key];
  }
  const result = message.blocks.find(block => block.type === 'tool-result');
  if (result) {
    fields.callId ??= result.callId ?? result.id;
    fields.toolName ??= result.toolName ?? result.name;
    fields.toolArguments ??= result.args ?? result.arguments ?? result.input;
  }
  const calls = blocks => blocks?.filter(block => block.type === 'tool-call') ?? [];
  const blocks = calls(message.blocks);
  if (meta.isToolCall && !blocks.length) {
    blocks.push({ type: 'tool-call', callId: meta.callId, name: meta.toolName, args: meta.toolArguments });
  }
  return structuredClone({ seq, role, kind, turn, source: { actor: message.source.actor }, rawMeta: fields,
    blocks, rawBlocks: calls(message.rawBlocks) });
}

export class FakeHost {
  #visible;
  #history;
  #turnState;
  #directoryChanges;
  #workspaceRoots;
  #workspaceChanges;
  #invocations;
  #pendingBatch;
  #tailBoundary;
  archivedReads = 0;
  #liveHistory;
  #version = crypto.randomUUID();

  constructor({ tier = 1, visible = [], archived = [], directoryChanges = [], liveHistory = false,
    workspaceRoots, workspaceChanges = [], toolInvocations = [], pendingBatch, tailBoundary,
    turnState = {}, historicalLog = tier === 1 } = {}) {
    if (tier !== 1 && tier !== 3) throw new RangeError('FakeHost supports Tier 1 and Tier 3');
    this.capabilities = createHostCapabilities({ tier, historicalLog });
    this.#turnState = structuredClone(turnState);
    this.#directoryChanges = [...directoryChanges, ...workspaceChanges.map(change => change.seq)];
    this.#workspaceRoots = structuredClone(workspaceRoots);
    this.#workspaceChanges = structuredClone(workspaceChanges);
    this.#invocations = structuredClone(toolInvocations);
    this.#pendingBatch = structuredClone(pendingBatch);
    this.#tailBoundary = tailBoundary;
    this.#liveHistory = liveHistory;
    this.#visible = visible.map(message => createUniversalMessage(structuredClone(message)));
    this.#history = new Map(this.#visible.map(message => [message.seq, message]));
    if (this.#history.size !== this.#visible.length) throw new TypeError('Duplicate visible sequence');
    for (const item of archived) {
      const message = createUniversalMessage(structuredClone(item));
      if (this.#history.has(message.seq)) throw new TypeError('Duplicate archived sequence');
      this.#history.set(message.seq, message);
    }
  }

  snapshot() {
    const log = this.#history;
    const version = this.#version;
    const visible = new Set(this.#visible.map(row => row.seq));
    const lookup = seq => {
      if (!visible.has(seq)) this.archivedReads++;
      return log.get(seq);
    };
    const checkVersion = () => {
      if (this.#liveHistory && version !== this.#version) {
        throw Object.assign(new Error('History revision changed'), { code: 'SNAPSHOT_VERSION_MISMATCH' });
      }
    };
    return createUniversalSnapshot({
      visible: structuredClone(this.#visible),
      snapshotVersion: this.#version,
      turnState: structuredClone(this.#turnState),
      ...(this.#workspaceRoots && { workspaceRoots: structuredClone(this.#workspaceRoots) }),
      history: {
        getWorkspaceChanges: () => {
          checkVersion();
          return structuredClone(this.#workspaceChanges);
        },
        getToolInvocations: (seqs, purpose) => {
          checkVersion();
          const rows = seqs.map(lookup).filter(Boolean);
          const direct = readWorkspaceInvocations({ visible: rows }, seqs, purpose);
          const selected = new Set(seqs);
          const extra = this.#invocations.filter(call => selected.has(call.ownerSeq ?? call.eventSeq));
          return structuredClone([...direct, ...extra]);
        },
        getSpanEndTime: seqs => {
          checkVersion();
          let latest = null;
          for (const seq of seqs) {
            const time = lookup(seq)?.time;
            if (time > (latest ?? 0)) latest = time;
          }
          return latest;
        },
        getTailBoundary: () => {
          checkVersion();
          if (this.#turnState.openTurn == null) return null;
          return this.#tailBoundary ?? this.#turnState.tailBoundarySeq ?? null;
        },
        getPendingBatch: () => {
          checkVersion();
          return structuredClone(this.#pendingBatch ?? this.#turnState.pendingBatch ?? { resultSeqs: [] });
        },
        getBySeq(seq, options) {
          checkVersion();
          const message = lookup(seq);
          if (!message) return null;
          if (options?.purpose === 'locator' || options?.purpose === 'tool-call') return projectCall(message, options.purpose);
          if (options?.purpose === 'provenance') {
            const { seq, role, kind, rawMeta, turn, source } = message;
            return structuredClone({ seq, role, kind, rawMeta, turn, source, blocks: [] });
          }
          return structuredClone(message);
        },
        hasDirectoryChange: (after, before) => {
          checkVersion();
          return this.#directoryChanges.some(seq => after < seq && seq < before);
        },
      },
    }, this.capabilities);
  }

  mutateVisible(fn) {
    const draft = structuredClone(this.#visible);
    const result = fn(draft);
    const visible = (Array.isArray(result) ? result : draft).map(message => createUniversalMessage(structuredClone(message)));
    const log = new Map(this.#history);
    const seen = new Set();
    for (const message of visible) {
      if (seen.has(message.seq)) throw new TypeError('Duplicate visible sequence');
      seen.add(message.seq);
      log.set(message.seq, message);
    }
    this.#visible = visible;
    this.#history = log;
    this.#version = crypto.randomUUID();
    return this.snapshot();
  }

  #nextSeq() {
    let next = 0;
    for (const seq of this.#history.keys()) next = Math.max(next, seq + 1);
    return next;
  }

  appendMessage(message) {
    const seq = message.seq ?? this.#nextSeq();
    if (this.#history.has(seq)) throw new TypeError('Duplicate sequence');
    return this.mutateVisible(draft => { draft.push({ ...message, seq }); });
  }

  applyPlan(plan) {
    const current = this.snapshot();
    assertPlanMatchesSnapshot(plan, current, this.capabilities);
    // Prompt-only operations do not change the conversation revision.
    if (!plan.operations.includes('replace-range')) return current;
    if (!plan.selectedRange) throw new TypeError('Replacement requires a selected range');
    const { start, end } = plan.selectedRange;
    const replacement = plan.rawMeta?.replacement ?? {
      role: 'system', kind: 'checkpoint', source: { actor: 'system' }, blocks: [],
    };
    return this.mutateVisible(draft => {
      const first = draft.findIndex(message => message.seq === start);
      const last = draft.findIndex(message => message.seq === end);
      draft.splice(first, last - first + 1, { ...replacement, seq: this.#nextSeq() });
    });
  }
}
