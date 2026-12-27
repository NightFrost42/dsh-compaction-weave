// In-memory host for rewrite and instruction-only contracts.
// A revision owns its visible rows and history. Failed writes never publish a draft.
// History readers retain the revision they were created for.

import { createHostCapabilities, createUniversalMessage, createUniversalSnapshot } from '../../lib/core/types.js';
import { assertPlanMatchesSnapshot } from '../../lib/core/plan.js';

export class FakeHost {
  #visible;
  #history;
  #turnState;
  #directoryChanges;
  #liveHistory;
  #version = crypto.randomUUID();

  constructor({ tier = 1, visible = [], archived = [], directoryChanges = [], liveHistory = false,
    turnState = {}, historicalLog = tier === 1 } = {}) {
    if (tier !== 1 && tier !== 3) throw new RangeError('FakeHost supports Tier 1 and Tier 3');
    this.capabilities = createHostCapabilities({ tier, historicalLog });
    this.#turnState = structuredClone(turnState);
    this.#directoryChanges = [...directoryChanges];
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
    const checkVersion = () => {
      if (this.#liveHistory && version !== this.#version) {
        throw Object.assign(new Error('History revision changed'), { code: 'SNAPSHOT_VERSION_MISMATCH' });
      }
    };
    return createUniversalSnapshot({
      visible: structuredClone(this.#visible),
      snapshotVersion: this.#version,
      turnState: structuredClone(this.#turnState),
      history: {
        getBySeq(seq, options) {
          checkVersion();
          const message = log.get(seq);
          if (!message) return null;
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
