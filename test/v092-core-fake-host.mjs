// Offline contracts use detached data and deterministic measurements.
// Expected cuts and text pin the old behavior independently of the adapter.
// Only the adapter fixtures below use event names or a live log.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sourceEntries } from '../scripts/files.mjs';
import {
  assertHostCapabilities, assertUniversalSnapshot, createHostCapabilities, createUniversalMessage,
  createUniversalSnapshot, extractMessageText, isUniversalMessage, isUniversalSnapshot,
} from '../lib/core/types.js';
import {
  assertPlanMatchesSnapshot, buildArchiveOperation, buildAttachQuotesOperation, buildCompactionPlan, buildKeepOperation,
  buildReplaceRangeOperation, validateCompactionPlan,
} from '../lib/core/plan.js';
import { computeToolPairingDelta, selectCompactableRangeFromSnapshot } from '../lib/core/selection.js';
import { FakeHost } from './helpers/fake-host.mjs';
import {
  buildDshHostCapabilities, computeDshSnapshotVersion, createMessageReader, snapshotFromDshSession,
  translateDshEventToUniversalMessage,
} from '../lib/dsh-snapshot.js';
import { selectCompactableRange, toolPairingBalancedAfter, toolPairingBalancedBefore } from '../lib/region.js';
import { selectRepeatedRuntimeContexts } from '../lib/runtime-context.js';
import { collectWorkReport, workReportRef } from '../lib/work-report.js';
import { instructionText } from '../lib/instruction-source.js';
import { renderDateGrounding } from '../lib/date-grounding.js';

const results = [];
function test(name, verify) {
  try {
    verify();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack });
    process.exitCode = 1;
  }
}

const text = value => ({ type: 'text', text: value });
const row = (seq, role, value, extra = {}) => createUniversalMessage({
  seq, role, blocks: [text(value)], source: { actor: role === 'user' ? 'human' : role }, ...extra,
});
const measure = snapshot => ({ nodes: snapshot.visible.map(({ seq }) => ({ seq, tokens: 10 })) });
const promptOps = [buildArchiveOperation(), buildAttachQuotesOperation(), buildKeepOperation()];
const rewrite = buildReplaceRangeOperation();
const timestamp = Date.parse('2026-12-19T16:30:00Z');
const expectedDate = '<date-grounding>\nseq 1 (2026-12-20): tomorrow=2026-12-21\n</date-grounding>';
const unsupported = { code: 'CAPABILITY_NOT_SUPPORTED' };
const unavailable = { code: 'WORK_REPORT_SOURCE_UNAVAILABLE' };

function createFixture(tier) {
  return new FakeHost({ tier, visible: [
    row(0, 'system', 'head'), row(1, 'user', 'request'), row(2, 'assistant', 'Completed'),
    row(3, 'user', 'tail'),
  ] });
}

test('Tier 1 reads, measures, selects, rewrites and retains original history', () => {
  const host = createFixture(1);
  const before = host.snapshot();
  assertUniversalSnapshot(before, host.capabilities);
  const selectedRange = selectCompactableRangeFromSnapshot(before, measure(before), 0);
  assert.deepEqual(selectedRange, { start: 1, end: 2 });
  const replacement = row(8, 'user', 'notes', { kind: 'checkpoint', source: { actor: 'system' } });
  const plan = buildCompactionPlan({ tier: 1, snapshotVersion: before.snapshotVersion,
    operations: [...promptOps, rewrite], selectedRange, rawMeta: { replacement } }, host.capabilities);
  const after = host.applyPlan(plan);
  assert.notEqual(after.snapshotVersion, before.snapshotVersion);
  assert.deepEqual(after.visible.map(extractMessageText), ['head', 'notes', 'tail']);
  assert.deepEqual(after.history.getBySeq(2), before.visible[2]);
  assert.equal(before.history.getBySeq(after.visible[1].seq), null);
  assert.equal(before.visible.length, 4);
});

test('Tier 3 permits prompt operations without rewriting or exposing the log', () => {
  const host = createFixture(3);
  const snapshot = host.snapshot();
  const selectedRange = selectCompactableRangeFromSnapshot(snapshot, measure(snapshot), 10);
  assert.deepEqual(selectedRange, { start: 1, end: 2 });
  assert.ok(!('history' in snapshot));
  const plan = buildCompactionPlan({ tier: 3, snapshotVersion: snapshot.snapshotVersion, selectedRange, operations: promptOps });
  assert.deepEqual(host.applyPlan(plan), snapshot);
  assert.throws(() => host.applyPlan({ ...plan, operations: [rewrite] }), unsupported);
  assert.throws(() => host.applyPlan({ ...plan, tier: 1 }), unsupported);
  assert.deepEqual(host.snapshot(), snapshot);
});

test('Tier 2 requires both summary scope and explicit host permission', () => {
  const capabilities = createHostCapabilities({ tier: 2 });
  const plan = { tier: 2, snapshotVersion: 'revision', operations: [rewrite] };
  assert.throws(() => validateCompactionPlan(plan, capabilities), unsupported);
  const scoped = { ...plan, rawMeta: { replacementScope: 'summary' } };
  assert.throws(() => validateCompactionPlan(scoped, capabilities), unsupported);
  const allowed = { ...capabilities, allowSummaryReplacement: true };
  assert.throws(() => validateCompactionPlan(plan, allowed), unsupported);
  assert.equal(validateCompactionPlan(scoped, allowed), true);
  assert.equal(validateCompactionPlan({ ...plan, operations: promptOps }, capabilities), true);
});

test('a stale write and an invalid draft leave the visible revision intact', () => {
  const host = createFixture(1);
  const plan = buildCompactionPlan({ tier: 1, operations: [rewrite], selectedRange: { start: 1, end: 2 },
    snapshotVersion: host.snapshot().snapshotVersion });
  const newer = host.appendMessage(row(4, 'assistant', 'later'));
  assert.throws(() => host.applyPlan(plan), { code: 'SNAPSHOT_VERSION_MISMATCH' });
  assert.throws(() => host.mutateVisible(rows => { rows[0].seq = 1; }), /Duplicate/);
  assert.throws(() => host.applyPlan({ ...plan, snapshotVersion: newer.snapshotVersion,
    selectedRange: { start: 3, end: 1 } }), RangeError);
  assert.equal(host.snapshot().snapshotVersion, newer.snapshotVersion);
  assert.deepEqual(host.snapshot().visible, newer.visible);
});

test('invalid provenance cannot escalate, even on user messages', () => {
  for (const actor of [undefined, 'User', 'admin', null, 0]) {
    const message = row(1, 'user', 'unknown', { source: { actor } });
    assert.equal(message.source.actor, 'unknown');
    assert.equal(isUniversalMessage(message), true);
  }
  assert.equal(createUniversalMessage({ seq: 0, role: 'user', blocks: [] }).source.actor, 'unknown');
  assert.throws(() => assertHostCapabilities({ tier: 1 }), TypeError);
  assert.throws(() => createHostCapabilities({ tier: 4 }), TypeError);
});

test('data guards reject direct and nested callbacks and gate the only read port', () => {
  const message = row(1, 'assistant', 'text');
  const deriveEventMessage = () => message;
  assert.throws(() => createUniversalMessage({ ...message, deriveEventMessage }), TypeError);
  assert.equal(isUniversalMessage({ ...message, rawMeta: { nested: [deriveEventMessage] } }), false);
  assert.equal(isUniversalMessage({ ...message, blocks: [{ type: 'image', deriveEventMessage }] }), false);
  const snapshot = { snapshotVersion: 'r', visible: [message], turnState: {}, history: { getBySeq: deriveEventMessage } };
  assert.ok(!('history' in createUniversalSnapshot(snapshot)));
  assert.ok(!('history' in createUniversalSnapshot(snapshot, createHostCapabilities())));
  assert.ok(createUniversalSnapshot(snapshot, createHostCapabilities({ historicalLog: true })).history);
  assert.equal(isUniversalSnapshot({ ...snapshot, snapshotVersion: ' ' }), false);
  assert.equal(isUniversalSnapshot({ ...snapshot, deriveEventMessage }), false);
  assert.equal(isUniversalSnapshot({ ...snapshot, visible: [message, message] }), false);
  const opaque = createUniversalSnapshot({ ...snapshot, replaceGeneration: 2, contentGeneration: 4 });
  assert.ok(!('replaceGeneration' in opaque) && !('contentGeneration' in opaque));
});

test('native blocks pair multiple calls and preserve a complete tool batch', () => {
  const snapshot = new FakeHost({ visible: [
    row(1, 'user', 'request'), row(2, 'assistant', '', { blocks: [{ type: 'tool-call' }, { type: 'tool-call' }] }),
    row(3, 'tool', '', { blocks: [{ type: 'tool-result' }] }), row(4, 'tool', 'output'),
  ] }).snapshot();
  assert.deepEqual(snapshot.visible.map(computeToolPairingDelta), [0, 2, -1, -1]);
  assert.deepEqual(selectCompactableRangeFromSnapshot(snapshot, measure(snapshot), 0), { start: 1, end: 1 });
});

test('all span readers accept a host-free snapshot without history', () => {
  const state = { kind: 'state-snapshot', source: { actor: 'system', rawMeta: { scope: 'local' } } };
  const host = new FakeHost({ tier: 3, visible: [
    row(0, 'system', 'same', state), row(1, 'user', 'tomorrow', { time: timestamp,
      source: { actor: 'human', clientTimeZone: 'Asia/Shanghai' } }),
    row(2, 'system', 'same', state), row(3, 'assistant', 'Completed checks.'),
  ] });
  const snapshot = host.snapshot();
  const seqs = [0, 1, 2, 3];
  assert.deepEqual(selectRepeatedRuntimeContexts(snapshot, seqs), new Map([[0, 2]]));
  assert.equal(collectWorkReport(snapshot, seqs).text, 'Completed checks.');
  assert.equal(renderDateGrounding(snapshot, seqs), expectedDate);
});

function event(role, value, source = { kind: role }) {
  const message = { role, source, content: [text(value)] };
  return {
    time: timestamp, type: role === 'tool' ? 'tool/result' : role + '/message',
    data: role === 'user' ? message : { message },
  };
}

function sessionOf(events, nodes = events.map((_, seq) => seq)) {
  events.forEach((item, seq) => { item.seq = seq; });
  return {
    id: 'adapter', seq: events.length, surface: { nodes, replaceGeneration: 1, contentGeneration: 2 },
    eventAt: seq => events[seq],
    deriveEventMessage: entry => entry.data.message ?? entry.data,
  };
}

function assertRange(session, retain, options, expected, prices = {}) {
  const snapshot = snapshotFromDshSession(session);
  const measurement = { ...measure(snapshot), ...prices };
  assert.deepEqual(selectCompactableRange(session, measurement, retain, options), expected);
  assert.deepEqual(selectCompactableRange(snapshot, measurement, retain, options), expected);
  assert.deepEqual(selectCompactableRangeFromSnapshot(snapshot, measurement, retain, options), expected);
}

test('opaque version tracks both generations, log length and visible boundaries', () => {
  const session = sessionOf([event('user', 'one'), event('assistant', 'two')]);
  const snapshot = snapshotFromDshSession(session);
  assertUniversalSnapshot(snapshot);
  assert.equal(snapshot.snapshotVersion, computeDshSnapshotVersion(session));
  assert.equal(snapshot.turnState.lastUserTurnMs, timestamp);
  assert.equal(snapshot.turnState.lastActivityMs, timestamp);
  assert.equal(snapshot.replaceGeneration, undefined);
  assert.equal(snapshot.contentGeneration, undefined);
  const versions = new Set([snapshot.snapshotVersion]);
  for (const change of [{ replaceGeneration: 2 }, { contentGeneration: 3 }, { nodes: [1, 0] }, { nodes: [0] }]) {
    versions.add(computeDshSnapshotVersion({ ...session, surface: { ...session.surface, ...change } }));
  }
  versions.add(computeDshSnapshotVersion({ ...session, seq: 3 }));
  assert.equal(versions.size, 6);
});

test('only a trusted user envelope can produce a human actor', () => {
  const events = [
    event('user', 'real'), event('user', 'unknown', {}), event('user', 'relay', { kind: 'agent-message' }),
    event('user', 'reply', { kind: 'user-question-reply', outcome: 'answered' }),
    event('user', 'plugin', { kind: 'plugin:custom' }),
    event('user', '<system-reminder>system</system-reminder>'),
  ];
  delete events[1].data.source;
  const session = sessionOf(events);
  const snapshot = snapshotFromDshSession(session);
  assert.deepEqual(snapshot.visible.map(item => item.source.actor), ['human', 'unknown', 'agent', 'unknown', 'unknown', 'unknown']);
  assert.ok(!('deriveEventMessage' in snapshot));
  for (const item of snapshot.visible) assert.ok(!('deriveEventMessage' in item));
  events[0].data.content[0].text = 'changed';
  assert.equal(extractMessageText(snapshot.visible[0]), 'real');
});

test('history is lazy, bounded and absent when disabled by request or capability', () => {
  const session = sessionOf([event('user', 'past'), event('user', 'current')], [1]);
  let derived = 0;
  session.deriveEventMessage = entry => { derived++; return entry.data; };
  const snapshot = snapshotFromDshSession(session);
  assert.equal(derived, 1);
  assert.equal(extractMessageText(snapshot.history.getBySeq(0)), 'past');
  assert.equal(derived, 2);
  assert.equal(snapshot.history.getBySeq(2), null);
  const capabilities = buildDshHostCapabilities({ historicalLog: false });
  assert.ok(!('history' in snapshotFromDshSession(session, { capabilities, includeHistory: true })));
  assert.ok(!('history' in snapshotFromDshSession(session, { includeHistory: false })));
});

test('a disabled log cannot expose an archived row through explicit sequences or a reader', () => {
  const session = sessionOf([event('user', 'archived'), event('user', 'visible')], [1]);
  const capabilities = buildDshHostCapabilities({ historicalLog: false });
  const reads = [];
  const original = session.eventAt;
  session.eventAt = seq => { reads.push(seq); return original(seq); };
  assert.throws(() => snapshotFromDshSession(session, { capabilities, seqs: [0, 1] }), unsupported);
  assert.throws(() => createMessageReader(session, [0], { capabilities }), unsupported);
  const read = createMessageReader(session, [1], { capabilities });
  assert.throws(() => read(0), unsupported);
  assert.deepEqual(reads, []);
  const snapshot = snapshotFromDshSession(session, { capabilities, seqs: [1] });
  assert.deepEqual(snapshot.visible.map(message => message.seq), [1]);
  assert.ok(!('history' in snapshot));
  const full = snapshotFromDshSession(session);
  assert.throws(() => createMessageReader(full, [1], { capabilities })(0), unsupported);
  assert.equal(extractMessageText(createMessageReader(session, [0])(0)), 'archived');
});

test('a retained restricted live reader refreshes surface permissions after replacement', () => {
  const events = [event('user', 'head'), event('user', 'archived'), event('user', 'tail'), event('user', 'checkpoint')];
  const session = sessionOf(events, [0, 1, 2]);
  const capabilities = buildDshHostCapabilities({ tier: 3, historicalLog: false });
  const readFromTail = createMessageReader(session, [2], { capabilities, purpose: 'dates' });
  const readFromMiddle = createMessageReader(session, [1], { capabilities, purpose: 'dates' });
  assert.equal(extractMessageText(readFromTail(1)), 'archived');
  assert.equal(extractMessageText(readFromMiddle(1)), 'archived');

  const detached = snapshotFromDshSession(session, { capabilities });
  const readDetached = createMessageReader(detached, [2], { capabilities, purpose: 'dates' });

  const reads = [];
  const originalEventAt = session.eventAt;
  session.eventAt = seq => { reads.push(seq); return originalEventAt(seq); };

  // Simulate surface replacement shadowing seq 1 -> [0, 3, 2].
  session.surface.nodes = [0, 3, 2];
  session.surface.replaceGeneration++;
  assert.throws(() => readFromTail(1), unsupported);
  assert.throws(() => readFromMiddle(1), unsupported);
  assert.deepEqual(reads, []);
  assert.equal(extractMessageText(readFromTail(3)), 'checkpoint');
  // Detached snapshot keeps its fixed membership even after the live session replaced seq 1.
  assert.equal(extractMessageText(readDetached(1)), 'archived');
  assert.throws(() => readDetached(3), unsupported);
});

test('only the complete ordered surface can supply endpoints to a plan', () => {
  const nodes = [0, 4, 2, 3];
  const session = sessionOf(Array.from({ length: 5 }, (_, i) => event('user', String(i))), nodes);
  for (const seqs of [[0, 2, 3], [0, 2, 4, 3], [0, 1, 2, 3], [0, 2, 2, 3], []]) {
    assert.throws(() => snapshotFromDshSession(session, { seqs }), RangeError);
  }
  const snapshot = snapshotFromDshSession(session, { seqs: [...nodes] });
  assert.deepEqual(snapshot.visible.map(message => message.seq), nodes);
  const plan = { tier: 1, snapshotVersion: snapshot.snapshotVersion, operations: [rewrite] };
  assert.doesNotThrow(() => assertPlanMatchesSnapshot({ ...plan, selectedRange: { start: 4, end: 2 } }, snapshot));
  assert.throws(() => assertPlanMatchesSnapshot({ ...plan, selectedRange: { start: 2, end: 4 } }, snapshot), RangeError);
  const read = createMessageReader(session, [0, 2, 3]);
  assert.deepEqual([0, 2, 3].map(seq => read(seq).seq), [0, 2, 3]);
});

test('historical image reads reject a newer projection even with identical surface sequences', () => {
  const events = [event('user', 'image')];
  events[0].data.content = [{ type: 'image', url: 'old' }];
  const session = sessionOf(events);
  const snapshot = snapshotFromDshSession(session);
  assert.equal(snapshot.history.getBySeq(0).blocks[0].url, 'old');
  events[0].data.content = [text('offloaded')];
  session.surface.contentGeneration++;
  assert.throws(() => snapshot.history.getBySeq(0), { code: 'SNAPSHOT_VERSION_MISMATCH' });
  assert.equal(snapshot.visible[0].blocks[0].url, 'old');
  assert.equal(extractMessageText(snapshotFromDshSession(session).history.getBySeq(0)), 'offloaded');
});

test('conflicting flattened, durable or projected reference kinds stay outside human prose', () => {
  for (const kind of ['agent-message', 'session-reference', 'runtime-context']) {
    for (const location of ['flattened', 'nested', 'projected', 'projected-flat']) {
      const input = event('user', 'tomorrow');
      const session = sessionOf([input]);
      if (location === 'flattened') input.data.sourceKind = kind;
      if (location === 'nested') {
        input.data.message = { ...input.data, source: { kind } };
        session.deriveEventMessage = () => input.data;
      }
      if (location === 'projected') session.deriveEventMessage = () => ({ ...input.data, source: { kind } });
      if (location === 'projected-flat') session.deriveEventMessage = () => ({ ...input.data, sourceKind: kind });
      const snapshot = snapshotFromDshSession(session);
      const message = snapshot.visible[0];
      assert.equal(message.source.actor, 'unknown', location);
      assert.equal(message.rawMeta.source.kind, 'user');
      assert.equal(message.source.kind, kind);
      assert.equal(instructionText(message), '');
      assert.equal(renderDateGrounding(session, [0]), '');
      assert.equal(renderDateGrounding(snapshot, [0]), '');
    }
  }
});

test('native state snapshots compare typed provenance as well as raw metadata', () => {
  const source = { actor: 'system', kind: 'environment', clientTimeZone: 'UTC', rawMeta: { id: 1 } };
  const variants = [{}, { clientTimeZone: 'Asia/Shanghai' }, { actor: 'agent' },
    { kind: 'settings' }, { rawMeta: { id: 2 } }, {}, { rawMeta: { changes: [] } }, { rawMeta: { changes: [] } }];
  const visible = variants.map((fields, seq) => row(seq, 'system', 'same', {
    kind: 'state-snapshot', source: { ...source, ...fields },
  }));
  const snapshot = new FakeHost({ tier: 3, visible }).snapshot();
  assert.deepEqual(selectRepeatedRuntimeContexts(snapshot, visible.map(message => message.seq)), new Map([[0, 5]]));
});

test('span readers ignore tool payloads before derivation, copying or origin lookup', () => {
  const tool = event('tool', 'unused');
  Object.defineProperty(tool.data, 'message', {
    enumerable: true, get() { assert.fail('tool payload accessed'); },
  });
  tool.sourceEventSeqs = [99];
  const session = sessionOf([tool]);
  session.eventAt = seq => { assert.equal(seq, 0); return tool; };
  session.deriveEventMessage = () => assert.fail('tool result derived');
  assert.deepEqual(selectRepeatedRuntimeContexts(session, [0]), new Map());
  assert.equal(collectWorkReport(session, [0]), null);
  assert.equal(renderDateGrounding(session, [0]), '');
});

test('legacy span projection is lazy and filters inputs before deriving each requested role', () => {
  const events = [
    event('user', 'tomorrow'), event('assistant', 'Completed checks.'),
    event('user', 'same', { kind: 'runtime-context' }), event('user', 'same', { kind: 'runtime-context' }),
    event('system', 'hidden'), event('developer', 'hidden'), event('user', 'notes', { kind: 'compact-checkpoint' }),
    event('user', 'foreign', { kind: 'plugin:billion-context-dsh' }),
  ];
  const session = sessionOf(events);
  events[1].sourceEventSeqs = [100];
  const reads = [], derived = [];
  session.eventAt = seq => { reads.push(seq); return events[seq]; };
  session.deriveEventMessage = item => { derived.push(item.seq); return item.data.message ?? item.data; };
  const seqs = session.surface.nodes;
  const read = createMessageReader(session, seqs, { shouldIncludeEvent: item => item.seq === 1 });
  assert.deepEqual(reads, []);
  assert.equal(read(0), null);
  assert.deepEqual(derived, []);
  assert.deepEqual(selectRepeatedRuntimeContexts(session, seqs), new Map([[2, 3]]));
  assert.deepEqual(derived.splice(0), [3, 2]);
  assert.equal(collectWorkReport(session, seqs).text, 'Completed checks.');
  assert.deepEqual(derived.splice(0), [1]);
  assert.match(renderDateGrounding(session, seqs), /tomorrow=/);
  assert.deepEqual(derived, [0, 1]);
  assert.ok(!reads.includes(100));
});

test('native visible reads return the original row without invoking host filters or history', () => {
  const snapshot = createFixture(1).snapshot();
  const read = createMessageReader(snapshot, [1], {
    shouldIncludeEvent: () => assert.fail('native row entered a host predicate'),
  });
  assert.equal(read(1), snapshot.visible[1]);
});

test('normal, zero-retain, clamped and fully retained cuts preserve the system head', () => {
  const session = sessionOf([event('system', 'head'), event('user', 'a'), event('assistant', 'b'),
    event('user', 'c'), event('assistant', 'd')]);
  assertRange(session, 20, {}, { start: 1, end: 2 });
  assertRange(session, 0, {}, { start: 1, end: 3 });
  assertRange(session, 0, { maxEndExclusiveIdx: 2 }, { start: 1, end: 1 });
  assertRange(session, 0, { maxEndExclusiveIdx: -1 }, null);
  assertRange(session, 99, {}, null);
});

test('meter price precedence, numeric sequences and the original character estimator', () => {
  const session = sessionOf([event('user', 'a'), event('user', 'b'), event('user', 'c'), event('assistant', '你abcde')]);
  const pricedBySeq = new Map([[3, 90]]);
  assertRange(session, 15, {}, { start: 0, end: 1 }, { pricedBySeq });
  assertRange(session, 15, {}, { start: 0, end: 2 }, { pricedBySeq, pricedNodes: [{ seq: 3, tokens: 15 }] });
  const nodes = [0, 1, 2, 3];
  assertRange(session, 15, {}, { start: 0, end: 2 }, { nodes, pricedBySeq });
  assertRange(session, 4, {}, { start: 0, end: 1 }, { nodes });
  assertRange(session, 4, { estimateTokens: value => value.length }, { start: 0, end: 2 }, { nodes });
});

test('wrong measurement length and order fail with the exact meter error', () => {
  const session = sessionOf([event('user', 'a'), event('assistant', 'b')]);
  for (const input of [session, snapshotFromDshSession(session)]) {
    for (const nodes of [[0], [1, 0], [0, { seq: 7 }]]) {
      assert.throws(() => selectCompactableRange(input, { nodes }, 0), {
        message: 'compaction: token-meter surface does not match the current session surface',
      });
    }
  }
});

test('migration tolerates an orphan prefix only with a balanced suffix', () => {
  const session = sessionOf([event('tool', 'orphan'), event('user', 'first'), event('assistant', 'tail')]);
  for (const input of [session, snapshotFromDshSession(session)]) {
    assert.throws(() => selectCompactableRange(input, { nodes: [0, 1, 2] }, 0), /tool-pairing balance/);
  }
  assertRange(session, 20, { allowUnbalancedPrefix: true }, { start: 0, end: 0 });
  session.eventAt(2).data.message.content = [{ type: 'tool-call' }];
  assertRange(session, 0, { allowUnbalancedPrefix: true }, null);
});

test('durable tool pairing survives a projected message with hidden calls', () => {
  const call = event('assistant', 'call');
  call.data.message.content = [{ type: 'tool-call' }, { type: 'tool-call' }];
  const session = sessionOf([event('user', 'request'), call, event('tool', 'a'), event('tool', 'b')]);
  session.deriveEventMessage = entry => entry === call ? { role: 'assistant', content: [text('projection')] } :
    entry.data.message ?? entry.data;
  const message = translateDshEventToUniversalMessage(session, call, 1);
  assert.equal(message.pairingDelta, 2);
  assert.equal(message.rawBlocks.length, 2);
  assert.equal(extractMessageText(message), 'projection');
  assertRange(session, 0, {}, { start: 0, end: 0 });
  assert.equal(toolPairingBalancedAfter(session, 1), false);
  assert.equal(toolPairingBalancedBefore(session, 3), false);
  assert.equal(toolPairingBalancedAfter(session, 3), true);
});

test('open turn follows surface order, original attribution and a later minimum start', () => {
  const events = [
    event('system', 'head'), event('user', 'old'), event('assistant', 'completed'),
    { type: 'turn/start', data: { turn: 7 } }, event('user', 'current'),
    event('assistant', 'second current'), event('user', 'last'), event('assistant', 'old replacement'),
    event('assistant', 'current replacement'), event('assistant', 'different turn'),
  ];
  events[7].sourceEventSeqs = [2];
  events[8].sourceEventSeqs = [4];
  events[9].data.turn = 6;
  const session = sessionOf(events, [0, 1, 2, 8, 7, 9, 5, 6]);
  const snapshot = snapshotFromDshSession(session);
  assert.equal(snapshot.turnState.openTurnStartSeq, 8);
  assert.equal(snapshot.visible[4].originSeq, 2);
  assert.equal(snapshotFromDshSession(session, { minStartIdx: 4 }).turnState.openTurnStartSeq, 5);
  assertRange(session, 0, { protectOpenTurn: true }, { start: 1, end: 2 });
  assertRange(session, 0, { protectOpenTurn: true, minStartIdx: 4 }, { start: 1, end: 9 });
  assertRange(session, 0, { protectOpenTurn: true, minStartIdx: 6 }, { start: 1, end: 5 });
  assertRange(session, 0, { protectOpenTurn: true, estimatedCheckpointMargin: 5 }, { start: 1, end: 5 });
  assertRange(session, 0, { protectOpenTurn: true, targetTokens: 50 }, { start: 1, end: 5 });
});

test('assistant alignment emits the selected endpoints only above the saving floor', () => {
  const session = sessionOf([event('user', 'first'), event('assistant', 'complete'),
    event('user', 'next'), event('assistant', 'tail')]);
  const aligned = [];
  const options = { alignToCompletedAssistantBoundary: true, onBoundaryAlign: info => aligned.push(info) };
  assertRange(session, 0, options, { start: 0, end: 2 });
  assert.equal(aligned.length, 0);
  assertRange(session, 0, options, { start: 0, end: 1 }, { pricedNodes: [{ seq: 0, tokens: 40 }] });
  assert.deepEqual(aligned, Array(3).fill({ boundaryAligned: true, startSeq: 0, endSeq: 1 }));
});

test('only an original speaker boundary lets a synthetic row trigger alignment', () => {
  for (const kind of ['runtime-context', 'compact-checkpoint']) {
    const session = sessionOf([event('user', 'first'), event('assistant', 'complete'),
      event('user', 'context', { kind }), event('assistant', 'tail')]);
    const options = { alignToCompletedAssistantBoundary: true };
    const prices = { pricedNodes: [{ seq: 0, tokens: 40 }] };
    assertRange(session, 0, options, { start: 0, end: 1 }, prices);
    const snapshot = snapshotFromDshSession(session);
    delete snapshot.visible[2].rawMeta.boundaryRole;
    assert.deepEqual(selectCompactableRangeFromSnapshot(snapshot, { ...measure(snapshot), ...prices }, 0, options),
      { start: 0, end: 2 });
  }
});

test('large repeated selections reuse a revision and re-read after projection changes', () => {
  const size = 10000;
  const session = sessionOf(Array.from({ length: size }, () => event('assistant', 'text')));
  let reads = 0;
  const read = session.eventAt;
  session.eventAt = seq => { reads++; return read(seq); };
  const meter = { nodes: session.surface.nodes };
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(selectCompactableRange(session, meter, 2), { start: 0, end: size - 3 });
  }
  assert.equal(reads, size);
  read(size - 1).data.message.content = [text('longer message')];
  session.surface.contentGeneration++;
  assert.deepEqual(selectCompactableRange(session, meter, 2), { start: 0, end: size - 2 });
  assert.equal(reads, size * 2);
});

test('foreign folds preserve opaque data, never become a dated user source', () => {
  const source = { kind: 'plugin:billion-context-dsh', opaque: { id: 3 } };
  const session = sessionOf([event('user', 'tomorrow', source), event('user', 'tail')]);
  const snapshot = snapshotFromDshSession(session);
  assert.equal(snapshot.visible[0].kind, 'foreign-fold');
  assert.deepEqual(snapshot.visible[0].rawMeta.source, source);
  assert.equal(snapshot.visible[0].source.actor, 'unknown');
  assertRange(session, 0, {}, { start: 0, end: 0 });
  for (const input of [session, snapshot]) assert.equal(renderDateGrounding(input, [0]), '');
});

test('runtime duplicates require identical metadata and exclude baselines, changes and stubs', () => {
  const variants = [{}, { baseline: undefined }, { changes: [] }, { archivedDuplicate: true }, { scope: 'other' }, {}];
  const session = sessionOf(variants.map(meta => event('user', 'same', { kind: 'runtime-context', ...meta })));
  const snapshot = snapshotFromDshSession(session);
  assert.equal(snapshot.visible[0].kind, 'state-snapshot');
  assert.equal(snapshot.visible[0].source.actor, 'system');
  assert.ok(Object.hasOwn(snapshot.visible[1].rawMeta.source, 'baseline'));
  for (const input of [session, snapshot]) {
    assert.deepEqual(selectRepeatedRuntimeContexts(input, session.surface.nodes), new Map([[0, 5]]));
    assert.deepEqual(selectRepeatedRuntimeContexts(input, [5, 0]), new Map([[5, 0]]));
  }
});

test('checkpoint reports verify original hashes, inheritance and oversized references', () => {
  for (const extra of ['', '字'.repeat(1100)]) {
    const session = sessionOf([event('assistant', 'Completed checks.' + extra),
      event('user', 'checkpoint', { kind: 'compact-checkpoint' })], [1]);
    const report = collectWorkReport(session, [0]);
    assert.equal(report.omitted, extra ? true : undefined);
    assert.equal(report.text, extra ? undefined : 'Completed checks.');
    const ref = workReportRef(report);
    session.eventAt(1).data.source.workReport = ref;
    const snapshot = snapshotFromDshSession(session);
    assert.deepEqual(snapshot.visible[0].rawMeta.workReport, ref);
    for (const input of [session, snapshot]) {
      const inherited = collectWorkReport(input, [1]);
      assert.deepEqual(inherited, report);
      assert.equal(inherited.inherited, true);
      assert.ok(!Object.keys(inherited).includes('inherited'));
    }
    assert.throws(() => collectWorkReport(snapshotFromDshSession(session, { includeHistory: false }), [1]), unavailable);
    ref.sha256 = 'modified';
    for (const input of [session, snapshotFromDshSession(session)]) assert.throws(() => collectWorkReport(input, [1]), unavailable);
  }
});

test('date text is byte-identical after zone, reference and header filtering', () => {
  const conflict = 'Date: 2024-01-01\ntomorrow';
  const events = [
    event('system', 'tomorrow'), event('user', 'tomorrow', { kind: 'user', clientTimeZone: 'Asia/Shanghai' }),
    event('developer', 'tomorrow'), event('tool', 'tomorrow'),
    event('user', 'tomorrow', { kind: 'user-question-reply' }),
    event('user', 'tomorrow', { kind: 'session-reference' }),
    event('user', 'tomorrow', { kind: 'runtime-context' }),
    event('user', 'tomorrow', { kind: 'compact-checkpoint' }),
    event('user', '<system-reminder>tomorrow</system-reminder>'),
    event('user', '=== Memory Context ===\ntomorrow'),
    event('user', conflict), event('assistant', 'tomorrow'),
  ];
  const session = sessionOf(events);
  for (const input of [session, snapshotFromDshSession(session)]) {
    assert.equal(renderDateGrounding(input, session.surface.nodes, { tzOffsetMinutes: 0 }), expectedDate);
  }
  events[1].data.content = [text(conflict)];
  for (const input of [session, snapshotFromDshSession(session)]) {
    assert.equal(renderDateGrounding(input, session.surface.nodes), '');
  }
});

test('source distribution includes the type check while runtime packaging remains unchanged', () => {
  const read = path => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
  const pkg = read('package.json');
  const { modules } = read('scripts/core-candidates.json');
  for (const name of ['types', 'plan', 'selection']) assert.ok(modules.includes('lib/core/' + name + '.js'));
  assert.ok(!modules.includes('lib/dsh-snapshot.js'));
  assert.ok(sourceEntries.includes('tsconfig.core.json'));
  assert.ok(!pkg.files.includes('tsconfig.core.json'));
  assert.equal(pkg.dependencies, undefined);
});

console.log(JSON.stringify({ results }, null, 2));
