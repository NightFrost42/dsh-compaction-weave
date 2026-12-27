// In-memory host for rewrite and instruction-only contracts.
// A revision owns its visible rows and history. Failed writes never publish a draft.
// History readers retain the revision they were created for.

import { createHostCapabilities, createUniversalMessage, createUniversalSnapshot } from '../../lib/core/types.js';
import { assertPlanMatchesSnapshot } from '../../lib/core/plan.js';

export class FakeHost {
  #visible;
  #history;
  #turnState;
  #version = crypto.randomUUID();

  constructor({ tier = 1, visible = [], turnState = {}, historicalLog = tier === 1 } = {}) {
    if (tier !== 1 && tier !== 3) throw new RangeError('FakeHost supports Tier 1 and Tier 3');
    this.capabilities = createHostCapabilities({ tier, historicalLog });
    this.#turnState = structuredClone(turnState);
    this.#visible = visible.map(message => createUniversalMessage(structuredClone(message)));
    this.#history = new Map(this.#visible.map(message => [message.seq, message]));
    if (this.#history.size !== this.#visible.length) throw new TypeError('Duplicate visible sequence');
  }

  snapshot() {
    const log = this.#history;
    return createUniversalSnapshot({
      visible: structuredClone(this.#visible),
      snapshotVersion: this.#version,
      turnState: structuredClone(this.#turnState),
      history: { getBySeq: seq => structuredClone(log.get(seq) ?? null) },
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
