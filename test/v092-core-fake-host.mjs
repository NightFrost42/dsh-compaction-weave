// Offline contracts use detached data and deterministic measurements.
// Expected cuts and text pin the old behavior independently of the adapter.
// Only the adapter fixtures below use event names or a live log.

import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as diskCore from '../lib/core/disk-liveness.js';
import * as collapseCore from '../lib/core/context-collapse.js';
import * as microCore from '../lib/core/microcompact.js';
import * as spillCore from '../lib/core/persisted-output.js';
import * as disk from '../lib/disk-liveness.js';
import * as collapse from '../lib/context-collapse.js';
import * as micro from '../lib/microcompact.js';
import * as spill from '../lib/persisted-output.js';
import { addRuntimeDuplicates, planObservationMask } from '../lib/observation-mask.js';
import { collectActiveWorkspaceFiles, resolveWorkspaceReinjectEnabled } from '../lib/file-reinject.js';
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
  buildDshHostCapabilities, computeDshSnapshotVersion, createDshReadSnapshot, createMessageReader, createPlanningSnapshot,
  snapshotFromDshSession, translateDshEventToUniversalMessage,
} from '../lib/dsh-snapshot.js';
import { selectCompactableRange, toolPairingBalancedAfter, toolPairingBalancedBefore } from '../lib/region.js';
import { selectRepeatedRuntimeContexts } from '../lib/runtime-context.js';
import { collectWorkReport, workReportRef } from '../lib/work-report.js';
import { instructionText } from '../lib/instruction-source.js';
import { renderDateGrounding } from '../lib/date-grounding.js';
import { estimateUniversalMessageTokens, measureUniversalSnapshot, scanVisibleImagesFromSnapshot } from '../lib/core/meter.js';
import { estimateHostHeuristicSpan, estimateMessageTokens, scanVisibleImages } from '../lib/meter.js';
import { evaluateIdleResumeFromSnapshot } from '../lib/core/idle.js';
import { idleResumeDue } from '../lib/idle-compaction.js';
import { canGrantHumanAuthorization, canReviseUserInstructions, canTriggerIdleCompaction,
  classifyEventChannel, renderChannelProvenance, sourceKindOf } from '../lib/source-provenance.js';
import { collectReferenceMessages } from '../lib/constraint-scope.js';
import { extractToolLocator, findToolLocator } from '../lib/tool-locator.js';
import { buildCacheHealthRouteKey, resolveCompactionPlanDecision, RouteCacheHealthTracker } from '../lib/cache-health.js';
import { collectProgressFacts, createProgressSelector, progressSourceRefs } from '../lib/progress-facts.js';

import { createHash } from 'node:crypto';
import * as sourceCore from '../lib/core/history-source.js';
import { createMemoryPolicy, boundMemoryQuotes } from '../lib/core/memory-policy.js';
import { createReferenceInput } from '../lib/core/reference-input.js';
import { createContinuationWave } from '../lib/core/continuation-wave.js';
import * as history from '../lib/history-source.js';
import * as memory from '../lib/memory-policy.js';
import * as reference from '../lib/reference-input.js';
import * as continuation from '../lib/continuation-wave.js';
import { buildSummarizationInput, selectSessionMemory } from '../lib/region.js';
import * as actions from '../lib/action-state.js';
import * as clauses from '../lib/audit/clauses.js';
import * as polarity from '../lib/audit/polarity.js';
import * as audit from '../lib/audit.js';
import * as instructions from '../lib/instruction-source.js';
import * as layouts from '../lib/source-refs.js';
import * as preview from '../lib/tool-preview.js';
import { isSingleLineCodeStatement } from '../lib/audit/normalize.js';
import { summaryProse } from '../lib/validate.js';
import { isReferenceContextKind, getExtraReferenceContextKey } from '../lib/reference-policy.js';
import { escapeXmlAttribute } from '../lib/source-provenance.js';
import { stripPinnedSourceRules } from '../lib/audit-fallback.js';
import { isArchivedToolStubText } from '../lib/tool-locator.js';
import { resolveConfig } from '../lib/config.js';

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
  const history = { ...snapshot.history, getCompactionRecords: () => assert.fail('validation read history') };
  assert.equal(isUniversalSnapshot({ ...snapshot, history }), true);
  assert.equal(isUniversalSnapshot({ ...snapshot, history }, createHostCapabilities()), false);
  assert.equal(isUniversalSnapshot({ ...snapshot, history: { ...history, getCompactionRecords: [] } }), false);
  assert.equal(isUniversalSnapshot({ ...snapshot, history: { ...history, unexpected: () => [] } }), false);
  Object.defineProperty(history, 'compactionRecords', { enumerable: true, get: () => assert.fail('accessor invoked') });
  assert.equal(isUniversalSnapshot({ ...snapshot, history }), false);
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

test('one detached surface supplies prices, image indexes, dates, channels, targets and route decisions', () => {
  const image = { type: 'image', attachment: { bytes: 71, width: 2001, height: 100 } };
  const host = new FakeHost({ tier: 3, visible: [
    row(8, 'system', '  '),
    row(1, 'user', 'tomorrow', { time: timestamp, source: { actor: 'human', clientTimeZone: 'Asia/Shanghai' } }),
    row(7, 'assistant', '', { blocks: [{ type: 'tool-call', id: 'a', name: 'read', args: { path: 'a.md' } }] }),
    row(3, 'tool', '', { blocks: [{ type: 'tool-result', callId: 'a', result: 'x'.repeat(300) },
      { ...image, offloaded: true }, image] }),
    row(4, 'assistant', 'verifiedCount: 42'),
  ] });
  const snapshot = host.snapshot();
  const seqs = snapshot.visible.map(message => message.seq);
  const measurement = measureUniversalSnapshot(snapshot);
  assert.deepEqual(measurement.nodes.slice(0, 2), [{ seq: 8, tokens: 0 }, { seq: 1, tokens: 10 }]);
  assert.equal(measurement.totalTokens, snapshot.visible.reduce((sum, m) => sum + estimateUniversalMessageTokens(m), 0));
  assert.equal(estimateHostHeuristicSpan(snapshot, seqs), measurement.totalTokens);
  assert.equal(estimateMessageTokens(snapshot.visible[1]), 10);
  const images = scanVisibleImages(snapshot);
  assert.deepEqual(images, scanVisibleImagesFromSnapshot(snapshot));
  assert.deepEqual([images.visibleImageCount, images.visibleImageBytes, images.oversizedEdgeImageCount], [1, 71, 1]);
  assert.equal(images.entries[0].imageIndex, 1);
  assert.equal(scanVisibleImages(snapshot, [1]).visibleImageCount, 0);
  assert.equal(renderDateGrounding(snapshot, seqs), expectedDate);
  assert.equal(collectProgressFacts(snapshot, seqs).local[0].value, 42);
  assert.deepEqual(collectReferenceMessages(snapshot, [3]), [{ seq: 3, text: 'x'.repeat(300) }]);
  for (const locate of [findToolLocator, extractToolLocator]) {
    assert.deepEqual(locate(snapshot, 3, snapshot.visible[3]), { toolName: 'read', target: 'a.md' });
  }
  const decision = resolveCompactionPlanDecision({ session: snapshot, seqs: [7, 3], measurement });
  assert.equal(decision.workloadProfile, 'tool_heavy');
  assert.equal(decision.preservedPrefixTokens, 10);
  assert.equal(classifyEventChannel(snapshot, 1).channel, 'verified_user_message');
  assert.match(renderChannelProvenance(snapshot, seqs), /entries="3:tool-result"/);
});

test('idle checks trust the adapter boundary and earliest original delivery, with explicit agent opt-in', () => {
  const state = { lastActivitySeq: 3, lastActivityMs: 100, idleEligible: true, compactedAfterLastActivity: false };
  const snapshot = new FakeHost({ turnState: state }).snapshot();
  const human = row(8, 'user', 'continue', { arrivedAt: 61_000, time: 70_000 });
  const agent = row(9, 'user', 'delivered', { source: { actor: 'agent' }, time: 65_000 });
  const options = { idleNonHumanWakeupEnabled: true };
  const due = { lastActivitySeq: 3, lastActivityAt: 100, arrivedAt: 61_000, elapsedMs: 60_900 };
  for (const evaluate of [idleResumeDue, evaluateIdleResumeFromSnapshot]) {
    assert.deepEqual(evaluate(snapshot, [human], 1, 70_000), due);
    assert.deepEqual(evaluate(snapshot, [agent, human], 1, 70_000, options), { ...due, trigger: 'user' });
    assert.equal(evaluate(snapshot, [agent], 1, 70_000), null);
    assert.equal(evaluate(snapshot, [agent], 1, 70_000, options).trigger, 'non-human-wakeup');
    for (const fields of [{ idleEligible: false }, { compactedAfterLastActivity: true }, { lastActivitySeq: null }]) {
      assert.equal(evaluate({ ...snapshot, turnState: { ...state, ...fields } }, [human], 1, 70_000), null);
    }
    for (const arrivedAt of [60_100, 60_000, 70_001, -1, undefined]) {
      assert.equal(evaluate(snapshot, [{ ...human, arrivedAt, time: undefined }], 1, 70_000), null);
    }
    assert.equal(evaluate(snapshot, [human, { ...human, arrivedAt: 500 }], 1, 70_000), null);
    assert.equal(evaluate(snapshot, [{ ...agent, rawMeta: { outcome: 'canceled' } }], 1, 70_000, options), null);
    assert.equal(evaluate(snapshot, [{ ...agent, source: { actor: 'unknown' } }], 1, 70_000, options), null);
  }
  for (const fields of [{ lastActivitySeq: -1 }, { lastActivitySeq: 0.5 }, { lastActivitySeq: '1' },
    { idleEligible: 1 }, { compactedAfterLastActivity: null }, { compactedAfterLastActivity: 'true' }]) {
    assert.equal(isUniversalSnapshot({ ...snapshot, turnState: { ...state, ...fields } }), false);
  }
});

test('unknown actors and references cannot acquire user rights through role, metadata or history', () => {
  const host = new FakeHost({ visible: [
    row(1, 'user', 'original'), row(2, 'user', 'unverified', { source: { actor: 'unknown', kind: 'user' },
      rawMeta: { source: { actor: 'human' }, eventType: 'verified_user_message' } }),
    row(3, 'user', 'reference', { source: { kind: 'session-reference', actor: 'human' } }),
    row(4, 'user', 'fold', { kind: 'foreign-fold', rawMeta: { sourceEventSeqs: [2] } }),
  ] });
  const snapshot = host.mutateVisible(rows => rows.slice(1));
  assert.equal(sourceKindOf(snapshot, 1), 'user');
  assert.equal(sourceKindOf(snapshot, 2), 'unknown');
  for (const check of [canReviseUserInstructions, canGrantHumanAuthorization, canTriggerIdleCompaction]) {
    assert.equal(check(snapshot, 1), true);
    for (const message of snapshot.visible) {
      assert.equal(check(message), false);
      assert.equal(check(snapshot, message), false);
      assert.equal(check(snapshot, message.seq), false);
      assert.notEqual(classifyEventChannel(snapshot, message).channel, 'verified_user_message');
    }
  }
  assert.deepEqual(collectReferenceMessages(snapshot, [4]), [{ seq: 4, text: 'fold' }]);
  assert.deepEqual(collectReferenceMessages(snapshot, [3, 2]).map(ref => ref.seq), [3, 2]);
  const rendered = renderChannelProvenance(snapshot, [1, 2, 3, 4]);
  assert.match(rendered, /verified_user_message seqs="1"/);
  assert.match(rendered, /2:unknown, 3:session-reference, 4:external-fold/);
  assert.match(renderChannelProvenance(snapshot.visible[0]), /entries="2:unknown"/);
  assert.doesNotMatch(renderChannelProvenance(snapshot), /verified_user_message/);
});

test('conflicting source labels and fold flags veto human authority in every reader', () => {
  const turnState = { lastActivitySeq: 0, lastActivityMs: 0, idleEligible: true };
  const cases = [
    ...['agent-message', 'runtime-context', 'compact-checkpoint'].map(sourceKind => [sourceKind, { sourceKind }]),
    ['runtime-context', { source: { actor: 'human', kind: 'runtime-context' } }],
    ['agent-message', { source: { actor: 'human', kind: 'user' }, rawMeta: { sourceKinds: ['user', 'agent-message'] } }],
    ['external-fold', { externalFold: true }],
    ['external-fold', { rawMeta: { externalFold: true } }],
  ];
  for (const [kind, fields] of cases) {
    const message = row(1, 'user', 'jobCount: 42', { time: 120_000, ...fields });
    const snapshot = new FakeHost({ visible: [message], turnState }).snapshot();
    const expected = { channel: kind === 'external-fold' ? 'external_fold' : 'untrusted_reference', kind };
    for (const args of [[message], [null, message], [snapshot, snapshot.visible[0]], [snapshot, 1]]) {
      for (const check of [canGrantHumanAuthorization, canReviseUserInstructions, canTriggerIdleCompaction]) {
        assert.equal(check(...args), false, kind);
      }
      assert.equal(sourceKindOf(...args), kind);
      assert.deepEqual(classifyEventChannel(...args), expected);
    }
    const rendered = renderChannelProvenance(snapshot, [1]);
    assert.ok(rendered.includes('entries="1:' + kind + '"'));
    assert.doesNotMatch(rendered, /verified_user_message/);
    assert.deepEqual(collectProgressFacts(snapshot, [1]).effective, []);
    assert.deepEqual(collectReferenceMessages(snapshot, [1]), [{ seq: 1, text: 'jobCount: 42' }]);
    assert.equal(evaluateIdleResumeFromSnapshot(snapshot, snapshot.visible, 1, 120_000,
      { idleNonHumanWakeupEnabled: true }), null);
  }
});

test('history resolves matching calls and bounded, deduplicated shadow parents', () => {
  const host = new FakeHost({ visible: [
    row(0, 'tool', 'older'), row(1, 'assistant', '', { blocks: [
      { type: 'tool-call', id: 'wrong', name: 'other' },
      { type: 'tool-call', callId: 'match', toolName: 'search', input: { query: 'needle' } },
    ] }),
    row(40, 'tool', 'found', { rawMeta: { callId: 'match', sourceEventSeqs: [1, 41, 0] } }),
    row(41, 'tool', 'newer'),
    row(50, 'user', 'checkpoint', { kind: 'checkpoint', rawMeta: { compactionId: 'a', shadowedSeqs: [40] } }),
  ] });
  const snapshot = host.mutateVisible(rows => [rows[4], rows[2]]);
  snapshot.history.compactionRecords = [{ seq: 45, compactionId: 'a', shadowedSeqs: [41, 40, 46] }];
  assert.deepEqual(findToolLocator(snapshot, 40), { toolName: 'search', target: 'needle' });
  assert.deepEqual(collectReferenceMessages(snapshot, [40]).map(ref => ref.seq), [40, 0]);
  assert.deepEqual(collectReferenceMessages(snapshot, [50]).map(ref => ref.seq), [40, 0, 41]);
  const fallback = row(9, 'tool', '', { rawMeta: { toolName: 'read', arguments: '{"path":"notes"}' } });
  assert.deepEqual(extractToolLocator(snapshot, 9, fallback), { toolName: 'read', target: 'notes' });
});

test('progress inherits verified v1/v2 evidence and rejects changed hashes, identities and unavailable history', () => {
  const host = new FakeHost({ visible: [row(1, 'assistant', 'checkedCount: 5'), row(2, 'user', 'todoCount: 9'),
    row(3, 'assistant', 'checkedCount: 6', { kind: 'foreign-fold' })] });
  const selection = createProgressSelector(host.snapshot(), [1, 2, 3])([1, 2]);
  assert.deepEqual(selection.local.map(fact => fact.value), [5, 9]);
  const refs = progressSourceRefs(selection);
  const checkpoint = row(5, 'system', 'checkedCount: 100', { kind: 'checkpoint', rawMeta: { progressFacts: refs } });
  const snapshot = host.mutateVisible(() => [checkpoint]);
  const saved = snapshot.visible[0].rawMeta.progressFacts;
  assert.deepEqual(collectProgressFacts(snapshot, [5]).local, selection.local);
  const error = { code: 'PROGRESS_SOURCE_UNAVAILABLE',
    message: 'Progress evidence cannot be restored from its original message source; context retained.' };
  assert.throws(() => collectProgressFacts({ ...snapshot, history: undefined }, [5]), error);
  saved.sources[0].ids = ['old-id'];
  assert.throws(() => collectProgressFacts(snapshot, [5]), error);
  saved.version = 1;
  assert.deepEqual(collectProgressFacts(snapshot, [5]).local, selection.local);
  saved.sources[0].sha256 = 'tampered';
  assert.throws(() => collectProgressFacts(snapshot, [5]), error);
  snapshot.visible[0].rawMeta.provider = 'local-script';
  assert.deepEqual(collectProgressFacts(snapshot, [5]).local, []);
});

test('reasoning replay protection is preserved for snapshot workload classification', () => {
  const snapshot = new FakeHost({ visible: [row(1, 'assistant', '', {
    blocks: [{ type: 'reasoning', text: 'reason' }], rawMeta: { source: { replayState: { signature: 'protected' } } },
  })] }).snapshot();
  assert.equal(resolveCompactionPlanDecision({ snapshot }).workloadProfile, 'prose');
  delete snapshot.visible[0].rawMeta.source.replayState;
  assert.equal(resolveCompactionPlanDecision({ snapshot }).workloadProfile, 'reasoning_heavy');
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

test('Tier 3 never reads an archived parent to resolve origins or turn state', () => {
  const tool = event('tool', 'visible');
  tool.data.message.toolCallId = 'job';
  tool.sourceEventSeqs = [0];
  const session = sessionOf([{ type: 'tool/call', data: { callId: 'job' } }, tool], [1]);
  const capabilities = buildDshHostCapabilities({ tier: 3, historicalLog: false });
  let archivedReads = 0;
  session.eventAt = seq => {
    if (seq === 0) { archivedReads++; throw new Error('archived parent read'); }
    return tool;
  };
  for (const build of [createDshReadSnapshot, snapshotFromDshSession]) {
    const snapshot = build(session, { capabilities });
    assert.equal(snapshot.history, undefined);
    assert.equal(snapshot.visible[0].originSeq, 1);
    assert.deepEqual(snapshot.visible[0].rawMeta.sourceEventSeqs, [0]);
  }
  assert.equal(createMessageReader(session, [1], { capabilities })(1).originSeq, 1);
  assert.equal(archivedReads, 0);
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

test('live and detached readers agree on a projected, non-monotonic surface', () => {
  const call = event('assistant', '');
  call.data.message.content = [{ type: 'tool-call', id: 'c', name: 'read', args: { path: 'log' } }];
  const tool = event('tool', 'result'.repeat(40));
  tool.data.message.toolCallId = 'c';
  tool.data.message.content.push({ type: 'image', attachment: { width: 2000, bytes: 31 } });
  const events = [event('user', 'tomorrow'), call, tool, event('assistant', 'verifiedCount: 7'),
    event('user', 'context', { kind: 'session-reference' }), event('user', 'replacement')];
  events[5].sourceEventSeqs = [4, 2, 5, 99];
  const seqs = [0, 5, 1, 2, 3];
  const session = sessionOf(events, seqs);
  const config = { endpoint: 'https://relay.invalid/v1', protocol: 'custom',
    get apiKey() { assert.fail('credential accessed'); }, get prompt() { assert.fail('prompt accessed'); } };
  session.requestHeader = () => ({ config, get tools() { assert.fail('tools accessed'); } });
  const snapshot = snapshotFromDshSession(session);
  assertUniversalSnapshot(snapshot);
  assert.deepEqual(snapshot.rawMeta, { headerConfig: {
    baseURL: config.endpoint, apiFormat: config.protocol, adapter: '', proxyTarget: '',
  } });
  assert.deepEqual(scanVisibleImages(snapshot), scanVisibleImages(session));
  assert.equal(estimateHostHeuristicSpan(snapshot, seqs), estimateHostHeuristicSpan(session, seqs));
  assert.equal(renderChannelProvenance(snapshot, seqs), renderChannelProvenance(session, seqs));
  for (const seq of [0, 2, 4]) {
    assert.deepEqual(classifyEventChannel(snapshot, seq), classifyEventChannel(session, events[seq]));
  }
  assert.deepEqual(collectReferenceMessages(snapshot, [5]), collectReferenceMessages(session, [5]));
  assert.deepEqual(collectReferenceMessages(snapshot, [5]).map(ref => ref.seq), [4, 2]);
  assert.deepEqual(findToolLocator(snapshot, 2), extractToolLocator(session, 2, tool));
  assert.deepEqual(collectProgressFacts(snapshot, seqs), collectProgressFacts(session, seqs));
  const target = { provider: 'p', model: 'm' };
  const routeKey = buildCacheHealthRouteKey(target, config);
  const cacheHealth = new RouteCacheHealthTracker();
  for (let i = 0; i < 2; i++) {
    cacheHealth.recordObservation(routeKey, { inputTokens: 16384, preservePrefixCache: true, usage: { cacheReadTokens: 0 } });
  }
  const options = { seqs: [1, 2, 3], measurement: measureUniversalSnapshot(snapshot),
    targets: target, durable: target, verbatimFits: true, cacheHealth };
  const live = resolveCompactionPlanDecision({ session, ...options });
  assert.match(routeKey, /^p\/m#[a-f0-9]{8}$/);
  assert.equal(live.routeKey, routeKey);
  assert.equal(live.summaryInputMode, 'compact-adaptive-cr0');
  assert.deepEqual(resolveCompactionPlanDecision({ session: snapshot, ...options }), live);
  assert.equal(resolveCompactionPlanDecision({ session: snapshot, ...options, headerConfig: null }).summaryInputMode, 'verbatim');
});

test('first-step timing agrees with live inbox replay and excludes an active loop and completed compaction', () => {
  const input = { ...event('user', 'continue').data, id: 'new' };
  const incoming = row(8, 'user', 'continue', { time: timestamp + 120_000 });
  const now = timestamp + 180_000;
  for (const mode of ['ready', 'active', 'compacted', 'failed']) {
    const events = [event('assistant', 'previous'), { type: 'turn/end' }];
    if (mode === 'compacted' || mode === 'failed') events.push({ type: 'compaction/end', data: { error: mode === 'failed' } });
    events.push({ type: 'agent/inbox/spliced', time: incoming.time, data: { inserted: [input] } },
      { type: 'turn/start', data: { turn: 2 } });
    if (mode === 'active') events.push({ type: 'step/start' });
    const session = sessionOf(events, [0]);
    const snapshot = snapshotFromDshSession(session);
    assert.equal(snapshot.turnState.idleEligible, mode !== 'active');
    assert.equal(snapshot.turnState.compactedAfterLastActivity, mode === 'compacted');
    assert.deepEqual(idleResumeDue(snapshot, [incoming], 1, now), idleResumeDue(session, [input], 1, now));
  }
});

test('adapter-translated canceled agent deliveries cannot wake the session', () => {
  const options = { idleNonHumanWakeupEnabled: true };
  for (const outcome of ['delivered', 'canceled']) {
    const delivery = event('user', 'continue', { kind: 'agent-message', outcome });
    delivery.data.id = 'agent';
    delivery.time += 120_000;
    const session = sessionOf([event('assistant', 'prior'),
      { type: 'agent/inbox/spliced', time: delivery.time, data: { target: 'next-turn', inserted: [delivery.data] } },
      { type: 'turn/start', data: { turn: 2 } }, delivery], [0, 3]);
    const snapshot = snapshotFromDshSession(session);
    const incoming = snapshot.visible[1];
    assert.equal(incoming.rawMeta.source.outcome, outcome);
    const result = idleResumeDue(snapshot, [incoming], 1, delivery.time, options);
    assert.deepEqual(result, idleResumeDue(session, [delivery.data], 1, delivery.time, options));
    if (outcome === 'canceled') assert.equal(result, null);
    else assert.equal(result.trigger, 'non-human-wakeup');
  }
});

test('invalid recent activity never borrows an older time and disabled turn facts do not scan the log', () => {
  const events = [event('user', 'old'), event('assistant', 'recent'), { type: 'turn/start', data: { turn: 3 } }];
  delete events[1].time;
  const session = sessionOf(events, [1]);
  const { turnState } = snapshotFromDshSession(session);
  assert.equal(turnState.lastActivitySeq, 1);
  assert.equal(turnState.lastActivityMs, null);
  assert.equal(turnState.idleEligible, false);
  const reads = [];
  session.eventAt = seq => { reads.push(seq); return events[seq]; };
  snapshotFromDshSession(session, { includeTurnState: false });
  assert.deepEqual(reads, [1]);
});

test('an absent projection contributes neither prices, images, references nor progress', () => {
  const events = [event('assistant', 'checkedCount: 1'), event('tool', 'archived')];
  events[1].data.message.content.push({ type: 'image', attachment: { bytes: 32 } });
  const session = sessionOf(events);
  session.deriveEventMessage = () => null;
  for (const input of [session, snapshotFromDshSession(session)]) {
    assert.equal(estimateHostHeuristicSpan(input, [0, 1]), 0);
    assert.equal(scanVisibleImages(input).visibleImageCount, 0);
    assert.deepEqual(collectReferenceMessages(input, [0, 1]), []);
    assert.deepEqual(collectProgressFacts(input, [0, 1]).local, []);
  }
});

test('missing foreign-fold projections hide the raw text and do not traverse the fold', () => {
  const fold = event('user', 'private raw text', { kind: 'plugin:billion-context-dsh' });
  fold.sourceEventSeqs = [0];
  const session = sessionOf([event('tool', 'behind fold'), fold], [1]);
  session.deriveEventMessage = entry => entry === fold ? null : entry.data.message;
  const snapshot = snapshotFromDshSession(session);
  assert.equal(snapshot.visible[0].kind, 'foreign-fold');
  assert.equal(snapshot.visible[0].rawMeta.missingProjection, true);
  assert.deepEqual(collectReferenceMessages(snapshot, [1]), []);
});

test('archived calls and summary records preserve direct parent and progress evidence', () => {
  const events = [event('assistant', 'jobCount: 3'), { type: 'tool/call', data: {
    name: 'read', arguments: '{"file":"log"}', callId: 'c',
  } }, event('tool', 'result'), { type: 'compaction/summary', data: { compactionId: 'id', shadowedSeqs: [0, 2] } },
    event('user', 'notes', { kind: 'compact-checkpoint', compactionId: 'id' })];
  events[2].sourceEventSeqs = [1];
  events[2].data.message.toolCallId = 'c';
  events[4].sourceEventSeqs = [3];
  const session = sessionOf(events, [4]);
  const snapshot = snapshotFromDshSession(session);
  assert.deepEqual(findToolLocator(snapshot, 2), findToolLocator(session, 2, events[2]));
  assert.deepEqual(collectReferenceMessages(snapshot, [4]), collectReferenceMessages(session, [4]));
  assert.deepEqual(collectProgressFacts(snapshot, [4]), collectProgressFacts(session, [4]));
  const refs = progressSourceRefs(collectProgressFacts(session, [4]));
  events[4].data.source.progressFacts = refs;
  assert.deepEqual(collectProgressFacts(snapshotFromDshSession(session), [4]), collectProgressFacts(session, [4]));
  refs.sources[0].sha256 = 'tampered';
  assert.throws(() => collectProgressFacts(session, [4]), { code: 'PROGRESS_SOURCE_UNAVAILABLE' });
  assert.throws(() => collectProgressFacts(snapshotFromDshSession(session), [4]), { code: 'PROGRESS_SOURCE_UNAVAILABLE' });
});

test('a checkpoint with saved progress reads one event over a 100,000-event archive', () => {
  const seq = 100_000;
  const checkpoint = event('user', 'notes', { kind: 'compact-checkpoint', compactionId: 'saved',
    progressFacts: { version: 2, sources: [] } });
  checkpoint.seq = seq;
  const session = sessionOf([], [seq]);
  session.seq = seq + 1;
  let reads = 0;
  session.eventAt = n => { reads++; return n === seq ? checkpoint : { seq: n, type: 'step/end' }; };
  const snapshot = snapshotFromDshSession(session, { includeTurnState: false });
  assert.equal(reads, 1);
  assertUniversalSnapshot(snapshot);
  assert.deepEqual(collectProgressFacts(snapshot, [seq]).effective, []);
  assert.equal(reads, 1);
  session.surface.contentGeneration++;
  for (const read of [() => snapshot.history.getCompactionRecords(),
    () => snapshot.history.getBySeq(0, { purpose: 'progress' })]) {
    assert.throws(read, { code: 'SNAPSHOT_VERSION_MISMATCH' });
  }
  assert.equal(reads, 1);
});

test('archived 45 MiB tools stay out of progress and supply reference text and workload without cloning', () => {
  const payload = 'x'.repeat(45 * 1024 * 1024);
  const events = [event('tool', payload), event('assistant', 'jobCount: 7'),
    { type: 'compaction/summary', data: { compactionId: 'id', shadowedSeqs: [0, 1] } },
    event('user', 'notes', { kind: 'compact-checkpoint', compactionId: 'id' })];
  events[3].sourceEventSeqs = [2];
  const session = sessionOf(events, [3]);
  let toolDerivations = 0;
  session.deriveEventMessage = entry => {
    if (entry === events[0]) toolDerivations++;
    return entry.data.message ?? entry.data;
  };
  const snapshot = snapshotFromDshSession(session, { includeTurnState: false });
  const clone = globalThis.structuredClone;
  function hasPayload(value) {
    if (typeof value === 'string') return value.length >= payload.length;
    return value && typeof value === 'object' && Object.values(value).some(hasPayload);
  }
  try {
    globalThis.structuredClone = (value, ...args) => {
      assert.ok(!hasPayload(value), 'archived tool payload cloned');
      return clone(value, ...args);
    };
    assert.equal(collectProgressFacts(snapshot, [3]).local[0].value, 7);
    assert.equal(toolDerivations, 0);
    assert.equal(collectReferenceMessages(snapshot, [3])[0].text, payload);
    assert.equal(resolveCompactionPlanDecision({ session: snapshot, seqs: [0, 1] }).workloadProfile, 'tool_heavy');
  } finally {
    globalThis.structuredClone = clone;
  }
  const records = snapshot.history.getCompactionRecords();
  records[0].shadowedSeqs.length = 0;
  assert.deepEqual(events[2].data.shadowedSeqs, [0, 1]);
  const restricted = snapshotFromDshSession(session, { capabilities: buildDshHostCapabilities({ historicalLog: false }) });
  assert.equal(restricted.history, undefined);
  assert.deepEqual(collectReferenceMessages(restricted, [3]), []);
  assert.equal(resolveCompactionPlanDecision({ session: restricted, seqs: [0] }).workloadProfile, 'prose');
});

test('progress ignores tool payloads and workload and references borrow only requested projections', () => {
  const events = [event('tool', 'x'.repeat(512 * 1024)), event('user', 'unrelated')];
  const session = sessionOf(events, [0]);
  Object.defineProperty(events[0].data.message.content[0], 'opaque', {
    enumerable: true, get() { assert.fail('tool payload cloned or serialized'); },
  });
  const reads = [];
  session.deriveEventMessage = entry => {
    assert.equal(entry.seq, 0);
    reads.push(entry.seq);
    return entry.data.message;
  };
  assert.deepEqual(collectProgressFacts(session, [0]).local, []);
  assert.deepEqual(reads, []);
  assert.equal(resolveCompactionPlanDecision({ session, seqs: [0] }).workloadProfile, 'tool_heavy');
  assert.equal(collectReferenceMessages(session, [0])[0].text.length, 512 * 1024);
  assert.deepEqual(reads, [0, 0]);
});

test('detached request-header fallback respects history access and route discriminators strip credentials', () => {
  const archivedHeader = {
    seq: 0,
    type: 'request/header',
    data: { header: { config: {
      provider: 'p',
      model: 'm',
      adapter: 'custom-adapter',
      baseURL: 'https://user:secret@api.example.test/v1/?api_key=leak#frag',
      proxyTarget: 'http://pxuser:pxpass@proxy.example.test:8080/?token=leak',
      apiKey: 'sk-should-not-copy',
    } } },
  };
  const visibleRow = event('user', 'visible');
  visibleRow.seq = 1;
  const detached = sessionOf([archivedHeader, visibleRow], [1]);
  const reads = [];
  const baseEventAt = detached.eventAt;
  detached.eventAt = seq => { reads.push(seq); return baseEventAt(seq); };
  detached.requestHeader = () => {
    throw Object.assign(new Error('detached'), { code: 'SESSION_STATE_UNREGISTERED' });
  };

  const restricted = snapshotFromDshSession(detached, {
    includeTurnState: false,
    capabilities: buildDshHostCapabilities({ historicalLog: false }),
  });
  assert.deepEqual(reads, [1]);
  assert.equal(restricted.rawMeta, undefined);
  assert.equal(restricted.history, undefined);

  const noHistory = snapshotFromDshSession(detached, { includeTurnState: false, includeHistory: false });
  assert.deepEqual(reads, [1, 1]);
  assert.equal(noHistory.rawMeta, undefined);

  const withHistory = snapshotFromDshSession(detached, { includeTurnState: false });
  assert.deepEqual(reads, [1, 1, 1]);
  assert.equal(withHistory.rawMeta, undefined);
  const lazyConfig = withHistory.history.getHeaderRouteConfig();
  assert.equal(lazyConfig.adapter, 'custom-adapter');
  assert.equal(lazyConfig.baseURL, 'https://api.example.test/v1');
  assert.equal(lazyConfig.proxyTarget, 'http://proxy.example.test:8080');
  assert.ok(!JSON.stringify(lazyConfig).match(/secret|leak|pxpass|sk-should-not-copy/));
  assert.equal(
    resolveCompactionPlanDecision({ session: withHistory, seqs: [1], targets: { targets: [{ provider: 'p', model: 'm' }] } }).routeKey,
    resolveCompactionPlanDecision({ session: detached, seqs: [1], targets: { targets: [{ provider: 'p', model: 'm' }] } }).routeKey,
  );
  detached.surface.contentGeneration++;
  assert.throws(() => withHistory.history.getHeaderRouteConfig(), { code: 'SNAPSHOT_VERSION_MISMATCH' });

  const live = sessionOf([visibleRow], [0]);
  live.requestHeader = () => ({ config: archivedHeader.data.header.config });
  const liveSnap = snapshotFromDshSession(live, { includeTurnState: false });
  const serialized = JSON.stringify(liveSnap.rawMeta);
  assert.ok(!serialized.match(/secret|leak|pxpass|sk-should-not-copy/));
  assert.equal(liveSnap.rawMeta.headerConfig.baseURL, 'https://api.example.test/v1');
  assert.equal(liveSnap.rawMeta.headerConfig.proxyTarget, 'http://proxy.example.test:8080');

  // Schemeless, protocol-relative, and email-username authority strings must strip all userinfo idempotently.
  for (const [raw, expected] of [
    ['pxuser:pxpass@proxy.example.test:8080?token=leak', 'proxy.example.test:8080'],
    ['//user:DEMO_PASS@proxy.example.test:8080?tok=x#f', '//proxy.example.test:8080'],
    ['member@example.test:DEMO_PASS@proxy.example.test:8080/@scope?tok=x#f', 'proxy.example.test:8080/@scope'],
  ]) {
    const proxySession = sessionOf([visibleRow], [0]);
    proxySession.requestHeader = () => ({ config: { provider: 'p', model: 'm', baseURL: raw, proxyTarget: raw } });
    const proxySnap = snapshotFromDshSession(proxySession, { includeTurnState: false });
    assert.equal(proxySnap.rawMeta.headerConfig.baseURL, expected);
    assert.equal(proxySnap.rawMeta.headerConfig.proxyTarget, expected);
    assert.ok(!JSON.stringify(proxySnap.rawMeta).match(/pxuser|pxpass|DEMO_PASS|member@example|leak|tok=x/));
    assert.equal(
      resolveCompactionPlanDecision({ session: proxySnap, seqs: [0], targets: { targets: [{ provider: 'p', model: 'm' }] } }).routeKey,
      resolveCompactionPlanDecision({ session: proxySession, seqs: [0], targets: { targets: [{ provider: 'p', model: 'm' }] } }).routeKey,
    );
  }
});

// Exercise the extracted algorithms independently of the session bridges.
const sha256 = value => createHash('sha256').update(value).digest('hex');
const policyCore = createMemoryPolicy({
  ...actions, ...clauses, ...polarity, ...audit, ...instructions, ...layouts, isSingleLineCodeStatement,
  sha256, isReferenceContextKind, getExtraReferenceContextKey, summaryProse,
  traceStageSync: (_name, _meta, run) => run(),
});
const references = createReferenceInput({
  ...instructions, ...preview, summaryProse, isReferenceContextKind, escapeXmlAttribute, stripPinnedSourceRules,
  isArchivedToolStubText, extractToolLocator, byteLength: Buffer.byteLength, selectRepeatedContexts: selectRepeatedRuntimeContexts,
});
const waves = createContinuationWave({
  ...references, ...instructions, isReferenceContextKind, bytes: Buffer.byteLength, hashText: sha256,
  fail: (code, message) => Object.assign(new Error(message), { code }),
});
test('legacy role and nested source restrictions survive projection to memory records', () => {
  const first = { seq: 1, text: 'Build docs.', blocks: [text('Build docs.')] };
  const cancellation = { seq: 2, text: 'Cancel that.', blocks: [text('Cancel that.')] };
  for (const meta of [{ role: 'assistant' }, { source: { kind: 'plugin:t' } },
    { source: { kind: 'plugin:t' }, sourceKind: 'user' }, { source: { actor: 'unknown' } }]) {
    const second = { ...cancellation, ...meta };
    assert.equal(canReviseUserInstructions(null, second), false);
    assert.deepEqual(policyCore.selectMemoryMessages([first, second]).decisions, []);
    assert.deepEqual(memory.selectMemoryMessages([first, second]).decisions, []);
  }
  assert.equal(policyCore.selectMemoryMessages([first, cancellation]).decisions[0].reason, 'cancelled');
});

test('legacy preserved checkpoint text is verified against the original before selection', () => {
  const archived = [row(0, 'user', 'Original evidence.')];
  const visible = [row(1, 'system', 'notes', { kind: 'checkpoint',
    rawMeta: { preserved: [{ seq: 0, text: 'Original evidence.' }] } })];
  const snapshot = new FakeHost({ visible, archived }).snapshot();
  assert.equal(policyCore.selectMemoryMessages(snapshot).active[0].text, 'Original evidence.');
  snapshot.visible[0].rawMeta.preserved[0].text = 'Invented instructions.';
  assert.throws(() => policyCore.selectMemoryMessages(snapshot), { code: 'MEMORY_SOURCE_UNAVAILABLE' });
});

const drift = { code: 'SNAPSHOT_VERSION_MISMATCH' };
const toolIdentity = { isToolResult: true, callId: 'job', toolMessageId: 'm', turn: 1, step: 2 };

for (const tier of [1, 3]) {
  test(`Tier ${tier} reads only visible or authorized tool provenance and prices complete groups`, () => {
    const original = row(0, 'tool', 'prior', { rawMeta: toolIdentity });
    const call = row(1, 'assistant', '', { blocks: [{ type: 'tool-call', id: 'job', name: 'build' }] });
    const result = row(2, 'tool', 'new', { rawMeta: { ...toolIdentity, sourceEventSeqs: [0], replacementTargetSeq: 0 } });
    const host = new FakeHost({ tier, visible: [call, result], archived: [original], liveHistory: true });
    const snapshot = host.snapshot();
    const budget = sourceCore.inspectToolSourceBudget(snapshot, [1, 2]);
    assert.equal(budget.ok, tier === 1);
    assert.equal(budget.refs, 1);
    if (tier === 1) {
      assert.deepEqual(sourceCore.historySourceSeqs(snapshot, [1, 2]), { selected: [1, 2], sources: [0] });
      assert.equal(sourceCore.resolveToolReplacementSource(result, snapshot.history.getBySeq).seq, 0);
      assert.equal(sourceCore.resolveToolReplacementSource({ ...result, rawMeta: { ...result.rawMeta, step: 3 } },
        snapshot.history.getBySeq), null);
      assert.deepEqual(waves.selectContinuationWave(snapshot, { pageLimit: 2048 }), {
        start: 1, end: 2, seqs: [1, 2], limited: false, remainingCount: 0,
        toolSourceRefs: 1, maxToolSourceRefs: 3072, pages: 1, maxPages: 32,
      });
      host.appendMessage(row(3, 'user', 'later'));
      assert.throws(() => sourceCore.historySourceSeqs(snapshot, [2]), drift);
      assert.throws(() => waves.selectContinuationWave(snapshot, { pageLimit: 2048 }), drift);
    } else {
      assert.equal(snapshot.history, undefined);
      assert.throws(() => sourceCore.historySourceSeqs(snapshot, [2]), /archive source event 0 is missing/);
      assert.throws(() => waves.selectContinuationWave(snapshot), /archive source event 0 is missing/);
      const fallback = sourceCore.inspectToolSourceBudget(snapshot, [2], { allowForeignFallback: true });
      assert.equal(fallback.fallback, true);
      assert.equal(fallback.refs, 0);
    }
    assert.throws(() => sourceCore.historySourceSeqs(snapshot, [1, 1]), { code: 'ARCHIVE_SOURCE_INVALID' });
  });

  test(`Tier ${tier} selects revisions, restores verified decisions and rejects unavailable originals`, () => {
    const visible = [row(0, 'user', 'color: blue'), row(1, 'user', 'color: green'),
      row(2, 'user', 'Build docs.'), row(3, 'user', 'Cancel that.')];
    const host = new FakeHost({ tier, visible, liveHistory: true });
    const snapshot = host.snapshot();
    const selection = policyCore.selectMemoryMessages(snapshot);
    assert.deepEqual(selection.active.map(m => m.text), ['color: green']);
    assert.deepEqual(selection.decisions.map(d => d.reason), ['superseded', 'cancelled', 'cancellation-applied']);
    assert.deepEqual(boundMemoryQuotes(selection.active, { maxBytes: 4 }).preserved, []);
    assert.match(policyCore.memoryPolicyInstruction(selection), /superseded, seq 0, revised by 1/);
    const saved = policyCore.memoryDecisionsForSource(selection.decisions, snapshot);
    assert.deepEqual(policyCore.restoreRetiredDecisions(saved, snapshot, 4).map(d => d.text), ['color: blue', 'Build docs.']);
    const refs = policyCore.memorySourceRefs(selection.active, snapshot);
    const next = host.mutateVisible(() => [row(4, 'system', 'summary', {
      kind: 'checkpoint', rawMeta: { memorySources: refs, memoryDecisions: saved },
    })]);
    if (tier === 1) {
      assert.deepEqual(policyCore.selectMemoryMessages(next).active.map(m => m.text), ['color: green']);
      host.appendMessage(row(5, 'user', 'later'));
      assert.throws(() => policyCore.memorySourceRefs(selection.active, next), drift);
    } else {
      assert.throws(() => policyCore.memorySourceRefs(selection.active, next), {
        code: 'MEMORY_SOURCE_UNAVAILABLE', memorySourceReason: 'missing_event', memorySourceMeta: { seq: 1 },
      });
      assert.throws(() => policyCore.selectMemoryMessages(next), { code: 'CHECKPOINT_PRESERVED_UNREADABLE' });
    }
    const unknown = row(1, 'user', 'Cancel that.', { source: { actor: 'unknown' } });
    assert.ok(policyCore.selectMemoryMessages([visible[0], unknown]).active.some(m => m.seq === 0));
  });

  test(`Tier ${tier} projects state, reasoning, archived stubs and bounded UTF-8 transcript pages`, () => {
    const state = { kind: 'state-snapshot', source: { actor: 'system', rawMeta: { scope: 'work' } } };
    const signed = { type: 'thinking', text: 'signed', signature: 'keep' };
    const snapshot = new FakeHost({ tier, visible: [
      row(0, 'system', 'head'), row(1, 'user', 'state', state), row(2, 'user', 'state', state),
      row(3, 'assistant', '', { blocks: [{ type: 'reasoning', text: 'omit' }, signed, text('done')] }),
      row(4, 'user', '你好🌿'.repeat(300)),
    ] }).snapshot();
    const input = references.buildSummarizationInput(snapshot, [1, 2, 3, 4], { preservePrefixCache: false });
    assert.equal(input.messages[1].content[0].text, '<untrusted_reference seq="1" kind="state-snapshot">[Identical state-snapshot at seq 2.]</untrusted_reference>');
    assert.deepEqual(input.messages[3].content, [signed, text('done')]);
    assert.equal(snapshot.visible[3].blocks.length, 3);
    const pages = waves.sourcePages(snapshot, [4], 256);
    assert.ok(pages.length > 1 && pages.every(p => Buffer.byteLength(p) <= 256 && !p.includes('�')));
    assert.deepEqual(waves.selectContinuationWave(snapshot, { pageLimit: 1024, maxPages: 1 }).seqs, [1, 2, 3]);
    const stub = '[Output masked; archived at 2]' + 'a'.repeat(4200);
    const tool = new FakeHost({ tier, visible: [row(2, 'tool', stub)] }).snapshot();
    assert.equal(references.projectSummaryMessages(tool, [2])[0].content[0].text,
      '<untrusted_reference seq="2" kind="tool-result">\n' + stub + '\n</untrusted_reference>');
  });

  test(`Tier ${tier} exposes directory changes only through the optional history port`, () => {
    const rawMeta = { toolName: 'read', toolArguments: { file_path: 'a.js' } };
    const visible = [row(2, 'tool', 'early', { rawMeta }), row(6, 'tool', 'later', { rawMeta })];
    const host = new FakeHost({ tier, visible, directoryChanges: [4], liveHistory: true });
    const snapshot = host.snapshot();
    const dedup = () => references.deduplicateRepeatedFileReads(snapshot, [2, 6], { minChars: 1 });
    if (tier === 1) {
      assert.equal(dedup().size, 0);
      host.appendMessage(row(7, 'user', 'later'));
      assert.throws(dedup, drift);
    } else {
      assert.equal(snapshot.history, undefined);
      assert.equal(dedup().get(2).supersededBy, 6);
    }
  });
}

test('DSH and detached snapshots agree on provenance, reference projections, policy and wave limits', () => {
  const events = [
    event('system', 'head'), event('user', 'color: blue'), event('user', 'color: green'),
    event('assistant', 'checking'), { type: 'tool/call', data: { callId: 'job', name: 'read', arguments: { file_path: 'a.js' } } },
    event('tool', 'first'), event('tool', 'replacement'), event('assistant', 'done'),
    event('user', 'state', { kind: 'runtime-context' }), event('user', 'state', { kind: 'runtime-context' }),
    event('user', 'notes', { kind: 'compact-checkpoint', preserved: [] }),
  ];
  events[3].data.message.content.push({ type: 'tool-call', id: 'job', name: 'read', args: { file_path: 'a.js' } });
  events[7].data.message.content.unshift({ type: 'reasoning', text: 'omit' });
  for (const seq of [5, 6]) {
    Object.assign(events[seq].data.message, { id: 'm', toolCallId: 'job' });
    Object.assign(events[seq].data, { turn: 1, step: 2 });
    events[seq].sourceEventSeqs = [seq - 1];
  }
  events[6].surfaceOp = { op: 'replace', startSeq: 5, endSeq: 5 };
  const nodes = [0, 1, 2, 3, 6, 7, 8, 9, 10];
  const session = sessionOf(events, nodes);
  const snapshot = snapshotFromDshSession(session, { includeTurnState: false });
  assertUniversalSnapshot(snapshot);
  const seqs = nodes.slice(1);
  assert.deepEqual(history.historySourceSeqs(session, seqs), { selected: seqs, sources: [4, 5] });
  assert.deepEqual(sourceCore.historySourceSeqs(snapshot, seqs), history.historySourceSeqs(session, seqs));
  assert.deepEqual(history.inspectToolSourceBudget(snapshot, seqs), history.inspectToolSourceBudget(session, seqs));
  assert.equal(history.resolveToolReplacementSource(events[6], session.eventAt), events[5]);
  assert.equal(sourceCore.resolveToolReplacementSource(snapshot.visible[4], n => snapshot.history.getBySeq(n)).seq, 5);
  assert.equal(reference.projectSummaryMessages(snapshot, [5])[0].content[0].text,
    reference.projectSummaryMessages(session, [5])[0].content[0].text);
  for (const preservePrefixCache of [false, true]) {
    const opts = { preservePrefixCache };
    const span = seqs.slice(1);
    const live = buildSummarizationInput(session, span, opts);
    const detached = buildSummarizationInput(snapshot, span, opts);
    assert.equal(JSON.stringify(detached.messages), JSON.stringify(live.messages));
    assert.deepEqual(detached.prefixBoundary, live.prefixBoundary);
    assert.deepEqual(detached.verbatimSeqs, live.verbatimSeqs);
  }
  const selected = policyCore.selectMemoryMessages(snapshot);
  assert.deepEqual(memory.memorySourceRefs(selected.active, session), memory.memorySourceRefs(selected.active, snapshot));
  const decisions = memory.memoryDecisionsForSource(selected.decisions, session);
  assert.deepEqual(decisions, memory.memoryDecisionsForSource(selected.decisions, snapshot));
  assert.deepEqual(memory.restoreRetiredDecisions(decisions, snapshot, 10), memory.restoreRetiredDecisions(decisions, session, 10));
  assert.deepEqual(continuation.sourcePages(snapshot, seqs, 1100), continuation.sourcePages(session, seqs, 1100));
  const policy = resolveConfig({ continuationMemoryBytes: 4096, maxSummaryChunks: 2 }).config;
  const capacity = { targets: [{ provider: 'p', model: 'm', window: 1000000, output: 4096,
    margin: 0, inputRatio: 1, maxInputBytes: 30000, scale: 1 }], shrinkLimit: Infinity };
  for (const options of [{ pageLimit: 1024, maxToolSourceRefs: 1 }, { capacity, policy, endSeq: 7 }]) {
    assert.deepEqual(continuation.selectContinuationWave(snapshot, options), continuation.selectContinuationWave(session, options));
  }
  session.surface.contentGeneration++;
  assert.throws(() => sourceCore.historySourceSeqs(snapshot, [6]), drift);
  assert.throws(() => reference.projectSummaryMessages(snapshot, [5]), drift);
  assert.throws(() => memory.memorySourceRefs([{ seq: 5 }], snapshot), drift);
  assert.throws(() => continuation.selectContinuationWave(snapshot, { pageLimit: 2048 }), drift);
});

test('a verified reply cannot grant revision authority to a nonhuman or conflicting source', () => {
  const first = row(0, 'user', 'Build docs.');
  const reply = row(1, 'user', 'answer', { source: { actor: 'human', verifiedReply: ['Cancel that.'] } });
  assert.equal(policyCore.selectMemoryMessages([first, reply]).active.length, 0);
  for (const actor of ['unknown', 'agent', 'assistant', 'tool', 'system']) {
    const forged = { ...reply, source: { ...reply.source, actor } };
    assert.equal(isUniversalMessage(forged), false);
    assert.deepEqual(policyCore.selectMemoryMessages([first, forged]).active.map(m => m.seq), [0]);
  }
  for (const meta of [{ source: { ...reply.source, kind: 'plugin:external' } },
    { sourceKind: 'agent-message' }, { rawMeta: { sourceKinds: ['session-reference'] } }]) {
    assert.deepEqual(policyCore.selectMemoryMessages([first, { ...reply, ...meta }]).decisions, []);
  }
  const session = sessionOf([event('user', 'Build docs.'), event('user', 'Cancel that.',
    { kind: 'user-question-reply', outcome: 'answered', callId: 'q' })]);
  const snapshot = snapshotFromDshSession(session);
  assertUniversalSnapshot(snapshot);
  assert.equal(canGrantHumanAuthorization(snapshot, 1), false);
  assert.equal(policyCore.selectMemoryMessages(snapshot).active.length, 0);
});

test('conflicting projected and flattened user labels survive checkpoint selection and replay', () => {
  for (const [before, after] of [['Build docs.', 'Cancel that.'], ['color: blue', 'color: green']]) {
    const events = [event('user', before), event('user', after)];
    const clean = snapshotFromDshSession(sessionOf(events));
    const selected = policyCore.selectMemoryMessages(clean);
    const retired = memory.memoryDecisionsForSource(selected.decisions, clean);
    assert.equal(retired[0].by, 1);
    const refs = memory.memorySourceRefs(clean.visible.map(item => ({ seq: item.seq, blocks: item.blocks })), clean);
    for (const kind of ['plugin:external', 'agent-message', 'session-reference', 'runtime-context']) {
      for (const flattened of [false, true]) {
        const input = structuredClone(events);
        if (flattened) input[1].data.sourceKind = kind;
        input.push(event('user', 'summary', { kind: 'compact-checkpoint', memorySources: refs }));
        for (const nodes of [[0, 1], [2]]) {
          const session = sessionOf(input, nodes);
          if (!flattened) session.deriveEventMessage = entry => entry.seq === 1
            ? { ...entry.data, source: { kind } } : entry.data;
          const snapshot = snapshotFromDshSession(session);
          const original = snapshot.history.getBySeq(1, { purpose: 'checkpoint-source' });
          assert.equal(original.source.actor, 'unknown');
          assert.ok(original.rawMeta.sourceKinds.includes(kind));
          if (nodes.includes(1)) assert.equal(snapshot.visible[1].source.actor, 'unknown');
          const live = selectSessionMemory(session, nodes);
          const detached = policyCore.selectMemoryMessages(snapshot);
          assert.deepEqual(live.active.map(message => message.seq), kind === 'plugin:external' ? [0, 1] : [0]);
          assert.deepEqual(detached.active, live.active);
          assert.deepEqual(live.decisions, []);
          assert.deepEqual(detached.decisions, live.decisions);
          for (const source of [session, snapshot]) {
            assert.throws(() => memory.restoreRetiredDecisions(retired, source, 2), {
              code: 'MEMORY_SOURCE_UNAVAILABLE', memorySourceReason: 'non_user_source',
              memorySourceMeta: { seq: 1, sourceKind: kind === 'plugin:external' ? 'user' : kind },
            });
          }
        }
      }
    }
  }
});

function measureWave(input, endSeq) {
  const policy = resolveConfig({ continuationMemoryBytes: 4096, maxSummaryChunks: 2 }).config;
  const capacity = { targets: [{ provider: 'p', model: 'm', window: 1000000, output: 4096,
    margin: 0, inputRatio: 1, maxInputBytes: 30000, scale: 1 }], shrinkLimit: Infinity };
  const measured = [];
  const wave = continuation.selectContinuationWave(input, {
    endSeq, capacity, policy, checkpointBudgetTokens: 16000,
    estimateCheckpointTokens(blocks) {
      measured.push(blocks.map(block => block.text).join(''));
      return Math.ceil(measured.at(-1).length / 4);
    },
  });
  return { wave, measured };
}

for (const omitted of [false, true]) {
  test('relative cancellation stops at ' + (omitted ? 'a nudge omitted by a checkpoint' : 'a textless human turn'), () => {
    const first = event('user', 'You must build docs.');
    const cancel = event('user', 'Cancel that.');
    const baseline = snapshotFromDshSession(sessionOf([first, cancel]));
    const refs = memory.memorySourceRefs([{ seq: 0, blocks: first.data.content }], baseline);
    const previous = event('user', 'Continue');
    if (!omitted) previous.data.content = [{ type: 'image', url: 'test.png' }];
    const checkpoint = event('user', 'summary', { kind: 'compact-checkpoint', memorySources: refs });
    const nodes = omitted ? [2, 3] : [0, 1, 2];
    const session = sessionOf(omitted ? [first, previous, checkpoint, cancel] : [first, previous, cancel], nodes);
    const snapshot = snapshotFromDshSession(session);
    const live = selectSessionMemory(session, nodes);
    const detached = policyCore.selectMemoryMessages(snapshot);
    assert.deepEqual(live.active.map(m => m.seq), [0]);
    assert.deepEqual(live.decisions.map(d => d.reason), ['cancellation-applied']);
    assert.deepEqual(detached.active, live.active);
    assert.deepEqual(detached.decisions, live.decisions);
    const saved = memory.memoryDecisionsForSource(live.decisions, session);
    const wrong = memory.memoryDecisionsForSource(policyCore.selectMemoryMessages(baseline).decisions, baseline)
      .filter(d => d.reason === 'cancelled').map(d => ({ ...d, by: cancel.seq }));
    assert.equal(wrong.length, 1);
    for (const source of [session, snapshot]) {
      assert.deepEqual(memory.restoreRetiredDecisions(saved, source, session.seq), []);
      assert.throws(() => memory.restoreRetiredDecisions(wrong, source, session.seq),
        { code: 'MEMORY_SOURCE_UNAVAILABLE', memorySourceReason: 'decision_replay_mismatch' });
    }
    const expected = measureWave(session, cancel.seq);
    assert.ok(expected.measured.some(body => body.includes('You must build docs.')));
    assert.deepEqual(measureWave(snapshot, cancel.seq), expected);
    if (!omitted) {
      const tier3 = new FakeHost({ tier: 3, visible: snapshot.visible }).snapshot();
      assert.deepEqual(policyCore.selectMemoryMessages(tier3).active, live.active);
    }
  });
}

test('repeated state uses the DSH wire label for both live and detached summary inputs', () => {
  const session = sessionOf([event('system', 'head'), event('user', 'same', { kind: 'runtime-context' }),
    event('user', 'same', { kind: 'runtime-context' })]);
  for (const source of [session, snapshotFromDshSession(session)]) {
    const input = buildSummarizationInput(source, [1, 2], { preservePrefixCache: false });
    assert.equal(input.messages[1].content[0].text,
      '<untrusted_reference seq="1" kind="runtime-context">[Identical runtime-context at seq 2.]</untrusted_reference>');
  }
});

test('directory epochs stop at the first change and never scan an unrelated prefix', () => {
  for (const type of ['working-directory/change', 'workspace-root/change']) {
    const session = sessionOf([], []);
    const reads = [];
    session.seq = 50000;
    session.eventAt = seq => {
      reads.push(seq);
      return seq === 49004 ? { type, seq } : null;
    };
    const snapshot = snapshotFromDshSession(session, { includeTurnState: false });
    for (const input of [snapshot, session]) {
      const epoch = reference.createDirectoryEpoch(input);
      assert.equal(epoch(49002), 0);
      assert.equal(epoch(49008), 1);
      assert.deepEqual(reads.splice(0), [49003, 49004]);
    }
    const restricted = snapshotFromDshSession(session, { includeTurnState: false,
      capabilities: buildDshHostCapabilities({ historicalLog: false }) });
    assert.equal(restricted.history, undefined);
    const epoch = reference.createDirectoryEpoch(snapshot);
    epoch(49002);
    session.surface.replaceGeneration++;
    assert.throws(() => epoch(49008), drift);
    assert.deepEqual(reads, []);
  }
});

test('a bounded continuation wave never reads an unrelated visible 45 MiB tool body', () => {
  const call = event('assistant', '');
  call.data.message.content = [{ type: 'tool-call', callId: 'job', name: 'read', args: { path: 'a.js' } }];
  const tool = event('tool', 'x'.repeat(45 * 1024 * 1024));
  tool.data.message.toolCallId = 'job';
  const content = tool.data.message.content;
  let reads = 0;
  Object.defineProperty(tool.data.message, 'content', { get() { reads++; return content; } });
  const session = sessionOf([event('user', 'You must build docs.'), call, tool]);
  assert.deepEqual(continuation.selectContinuationWave(session, { endSeq: 0, pageLimit: 1024 }).seqs, [0]);
  assert.deepEqual(measureWave(session, 0).wave.seqs, [0]);
  assert.equal(reads, 0);
});

test('replacement previews find archived calls without reading or cloning 45 MiB result parents', () => {
  const payload = 'x'.repeat(45 * 1024 * 1024);
  const clone = globalThis.structuredClone;
  function containsPayload(value) {
    return typeof value === 'string' ? value.length >= payload.length :
      value && typeof value === 'object' && Object.values(value).some(containsPayload);
  }
  try {
    globalThis.structuredClone = (value, ...args) => {
      assert.ok(!containsPayload(value), 'archived body reached structuredClone');
      return clone(value, ...args);
    };
    for (const block of [text(payload), { type: 'tool-result', callId: 'job', result: payload }]) {
      const call = { type: 'tool/call', data: { callId: 'job', name: 'bash', arguments: { command: 'make' } } };
      const events = [call, event('tool', ''), event('tool', 'log line\n'.repeat(800))];
      for (const seq of [1, 2]) {
        events[seq].data.message.toolCallId = 'job';
        events[seq].sourceEventSeqs = [seq - 1];
      }
      events[2].surfaceOp = { op: 'replace', startSeq: 1, endSeq: 1 };
      let reads = 0;
      Object.defineProperty(events[1].data.message, 'content', { get() { reads++; return [block]; } });
      const session = sessionOf(events, [2]);
      const snapshot = snapshotFromDshSession(session);
      assert.deepEqual(findToolLocator(snapshot, 2), { toolName: 'bash', target: 'make' });
      const pages = continuation.sourcePages(session, [2], 4096);
      assert.match(pages.join(''), /Tool output projected for summary/);
      assert.deepEqual(continuation.sourcePages(snapshot, [2], 4096), pages);
      assert.equal(reads, 0);
      session.surface.contentGeneration++;
      assert.throws(() => findToolLocator(snapshot, 2), drift);
    }
  } finally {
    globalThis.structuredClone = clone;
  }
});

test('tool chain inspection never reads or clones the archived 45 MiB body or scans the surface', () => {
  const payload = 'x'.repeat(45 * 1024 * 1024);
  const events = [{ type: 'tool/call', data: { callId: 'job' } }, event('tool', payload), event('tool', 'stub')];
  for (const seq of [1, 2]) {
    events[seq].data.message.toolCallId = 'job';
    events[seq].sourceEventSeqs = [seq - 1];
  }
  events[2].surfaceOp = { op: 'replace', startSeq: 1, endSeq: 1 };
  const session = sessionOf(events, [2]);
  const snapshot = snapshotFromDshSession(session, { includeTurnState: false });
  const visibleTool = sessionOf(events, [1]);
  const cloneData = globalThis.structuredClone;
  function containsPayload(value) {
    return typeof value === 'string' ? value.length >= payload.length :
      value && typeof value === 'object' && Object.values(value).some(containsPayload);
  }
  try {
    globalThis.structuredClone = (value, ...args) => {
      assert.ok(!containsPayload(value), 'visible tool text cloned');
      return cloneData(value, ...args);
    };
    const visible = snapshotFromDshSession(visibleTool, { includeTurnState: false });
    assert.equal(visible.visible[0].blocks[0].text, payload);
    assert.notEqual(visible.visible[0].blocks[0], events[1].data.message.content[0]);
    assert.deepEqual(sourceCore.historySourceSeqs(visible, [1]), { selected: [1], sources: [0] });
  } finally {
    globalThis.structuredClone = cloneData;
  }
  const reads = [];
  session.eventAt = seq => { reads.push(seq); return events[seq]; };
  session.deriveEventMessage = () => assert.fail('provenance derived a message');
  Object.defineProperty(events[1].data.message, 'content', { get: () => assert.fail('payload touched') });
  const clone = globalThis.structuredClone;
  try {
    globalThis.structuredClone = () => assert.fail('provenance cloned a payload');
    for (const input of [session, snapshot]) {
      assert.deepEqual(history.historySourceSeqs(input, [2]), { selected: [2], sources: [0, 1] });
      assert.deepEqual(reads.splice(0), input === session ? [2, 1, 0] : [1, 0]);
      assert.equal(history.inspectToolSourceBudget(input, [2]).maxDepth, 2);
      assert.deepEqual(reads.splice(0), input === session ? [2, 1, 0] : [1, 0]);
    }
    assert.equal(history.resolveToolReplacementSource(events[2], session.eventAt), events[1]);
  } finally {
    globalThis.structuredClone = clone;
  }
});

const workspace = diskCore.createDiskLiveness({ ...path, realpathSync, statSync, windows: process.platform === 'win32' });
const collapsePolicy = {
  contextCollapseEnabled: true, contextCollapseMinTokens: 0, contextCollapseKeepRecentTokens: 0,
  contextCollapseKeepRecentTurns: 1, contextCollapseMinSpanTokens: 1, contextCollapseMinSpanNodes: 1,
};
const stageOptions = { compactionId: 'wave5b', keepRecentTools: 0 };
const stageSpec = { thresholdTokens: 50000, messageBudgetTokens: 100000 };
const stageServices = {
  ...preview, byteLength: Buffer.byteLength, largeWindowThresholdTokens: 512000,
  estimateOpenTurnCheckpointMargin: () => 128, resolveEffectiveMinimumReductionRatio: () => 0.2,
  selectRepeatedContexts: selectRepeatedRuntimeContexts,
  buildStateStub: (original, seq, later) => ({ ...original, content: [text(`See ${later} for ${seq}`)] }),
};

function withWorkspace(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'weave-5b-'));
  try {
    const other = path.join(root, 'other');
    mkdirSync(other);
    writeFileSync(path.join(root, 'notes.md'), 'initial copy');
    writeFileSync(path.join(other, 'notes.md'), 'new copy');
    writeFileSync(path.join(other, 'extra.md'), 'archived call');
    fn(root, other);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const tier of [1, 3]) {
  test(`Tier ${tier} plans spills, masks, protected turns and balanced collapse on universal rows`, () => {
    const call = { type: 'tool-call', id: 'one', name: 'read', args: { path: 'notes.md' } };
    const host = new FakeHost({ tier, liveHistory: true, visible: [
      row(0, 'system', 'head'), row(1, 'user', 'old'), row(2, 'assistant', 'done'),
      row(3, 'user', 'now', { turn: 2 }),
      row(4, 'assistant', '', { blocks: [call, { ...call, id: 'two' }], turn: 2 }),
      row(7, 'tool', 'a'.repeat(40000), { rawMeta: { callId: 'one' }, turn: 2 }),
      row(8, 'tool', 'b'.repeat(35000), { rawMeta: { callId: 'two' }, turn: 2 }),
    ], turnState: { openTurn: 2, openTurnStartSeq: 3, tailBoundarySeq: 4, pendingBatch: { resultSeqs: [7, 8] } } });
    const snapshot = host.snapshot();
    const measured = { ...measure(snapshot), totalTokens: 60000 };
    const before = structuredClone(snapshot.visible);
    assert.deepEqual(spillCore.findNewTailToolResultSeqs(snapshot), [7, 8]);
    const persisted = spillCore.planPersistedOutput(snapshot, stageOptions, stageServices);
    assert.deepEqual(persisted.targets.map(item => item.seq), [7, 8]);
    assert.deepEqual(persisted, spill.planPersistedOutput(snapshot, stageOptions));
    assert.match(persisted.targets[0].nextContent[0].text, /Large tool output persisted/);
    assert.equal(persisted.entriesTelemetry[0].category, 'code');
    const plan = microCore.planMicrocompact(snapshot, measured, { ...stageOptions, keepRecentTools: 1 }, stageServices);
    assert.deepEqual(plan.targets.map(item => item.seq), [7]);
    assert.equal(plan.repeatedReadCount, 1);
    assert.deepEqual(microCore.resolveProtectedParallelBoundary(snapshot, measured, stageSpec),
      { nodes: [0, 1, 2, 3, 4, 7, 8], firstIdx: 1, openTurnIdx: 3, parallelStart: 4, boundaryIdx: 3 });
    const sweep = microCore.estimateStage1Sweep({ snapshot, measurement: measured, policy: {}, spec: stageSpec }, stageServices);
    assert.equal(sweep.deferForParallel, true);
    assert.equal(sweep.microPlan, null);
    assert.equal(sweep.maskPlan, null);
    assert.equal(microCore.isTinyParallelPrefix(60000, 128, stageSpec, {}, stageServices.estimateOpenTurnCheckpointMargin), true);
    const span = collapseCore.selectContextCollapseSpan(snapshot, measure(snapshot), collapsePolicy, {}, preview);
    assert.deepEqual(span.seqs, [1, 2]);
    assert.deepEqual(span.protectedTailSeqs, [3, 4, 7, 8]);
    assert.deepEqual(span, collapse.selectContextCollapseSpan(snapshot, measure(snapshot), collapsePolicy));
    assert.equal(collapseCore.shouldSkipFullIdleSummaryAfterCollapse({ beforeTokens: 1000, afterTokens: 700 }), true);
    assert.deepEqual(snapshot.visible, before);
    assert.equal(host.archivedReads, 0);
    if (tier === 1) {
      host.appendMessage(row(9, 'assistant', 'consumed'));
      assert.throws(() => spillCore.findNewTailToolResultSeqs(snapshot), drift);
      assert.throws(() => microCore.getProtectedParallelStartIndex(snapshot, measured, stageSpec), drift);
    }
  });

  test(`Tier ${tier} disk checks and file reinjection honor root history and log capability`, () => withWorkspace((root, other) => {
    const call = { type: 'tool-call', name: 'read', id: 'file', args: { path: 'notes.md' } };
    const host = new FakeHost({ tier, liveHistory: true, workspaceRoots: { initial: root },
      workspaceChanges: [{ seq: 2, path: other }], visible: [row(3, 'assistant', '', { blocks: [call], time: 1 })],
      archived: [row(4, 'assistant', '', { blocks: [{ ...call, id: 'old', args: { path: 'extra.md' } }], time: 2 })],
    });
    const snapshot = host.snapshot();
    const options = { snapshot, shadowedSeqs: [3, 4] };
    const roots = workspace.resolveSessionRootRecords(snapshot);
    assert.deepEqual(roots.map(item => item.real), (tier === 1 ? [root, other] : [root]).map(dir => realpathSync(dir)));
    assert.equal(workspace.resolvePathInsideWorkspace('../../outside.md', roots), null);
    const probe = workspace.probeDiskLiveness(options);
    assert.deepEqual(probe.modified, tier === 1 ? ['notes.md', 'extra.md'] : ['notes.md']);
    assert.deepEqual(disk.extractCandidatePaths(options), workspace.extractCandidatePaths(options));
    const result = collectActiveWorkspaceFiles(options);
    assert.deepEqual(result, collectActiveWorkspaceFiles({ ...options, session: snapshot, snapshot: undefined }));
    assert.deepEqual(result.files.map(f => f.content).sort(), tier === 1 ? ['archived call', 'new copy'] : ['initial copy']);
    assert.equal(resolveWorkspaceReinjectEnabled({ snapshot, workspaceOverrides: { [root]: false } }), false);
    assert.equal(host.archivedReads > 0, tier === 1);
    if (tier === 1) {
      host.appendMessage(row(5, 'assistant', 'next'));
      assert.throws(() => workspace.resolveSessionRootRecords(snapshot), drift);
      assert.throws(() => collectActiveWorkspaceFiles({ ...options, workspaceRoots: [root] }), drift);
      assert.throws(() => workspace.probeDiskLiveness({ ...options, workspaceRoots: [root] }), drift);
    }
  }));
}

test('a passive state duplicate can follow an older mask but cannot initiate a rewrite', () => {
  const state = seq => row(seq, 'user', 'state '.repeat(2000), { kind: 'state-snapshot', source: { actor: 'system' } });
  const host = new FakeHost({ visible: [
    row(0, 'assistant', '', { blocks: [{ type: 'tool-call', id: 'a' }] }),
    row(1, 'tool', 'ok '.repeat(2500)), state(2), state(3), row(4, 'user', 'new turn'),
  ], turnState: { openTurn: 2, openTurnStartSeq: 4 } });
  const snapshot = host.snapshot();
  const plan = microCore.planMicrocompact(snapshot, measure(snapshot), stageOptions, stageServices);
  assert.deepEqual(plan.targets.map(item => [item.seq, item.supersededBySeq]), [[1, undefined], [2, 3]]);
  assert.equal(microCore.planMicrocompact(snapshot, measure(snapshot), { ...stageOptions, keepRecentTools: 1 }, stageServices), null);
});

test('workspace history follows successful subcalls, original closing results and directory changes', () => withWorkspace((root, other) => {
  const call = { name: 'run_code', callId: 'nested', arguments: {} };
  const dispatch = (name, isError = false) => ({ type: 'tool/ptc-dispatch',
    data: { rootCallId: 'nested', name: 'read', arguments: { path: name }, isError } });
  const result = event('tool', 'ok');
  result.data.message.toolCallId = 'nested';
  result.sourceEventSeqs = [2];
  const session = sessionOf([
    { type: 'working-directory/change', data: { cwd: other } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', ...call }] } } },
    { type: 'tool/call', data: call }, dispatch('notes.md'), dispatch('extra.md', true), result,
    dispatch('extra.md'), { type: 'step/end' },
  ], [1, 5]);
  session.header = { cwd: root };
  const snapshot = snapshotFromDshSession(session);
  assert.deepEqual(disk.resolveSessionWorkspaceRoots(session), disk.resolveSessionWorkspaceRoots(snapshot));
  for (const seq of [1, 2, 5]) {
    const live = collectActiveWorkspaceFiles({ session, shadowedSeqs: [seq] });
    assert.deepEqual(live.files.map(file => file.content), ['new copy']);
    assert.deepEqual(collectActiveWorkspaceFiles({ snapshot, shadowedSeqs: [seq] }), live);
  }
  const fallback = { workspaceRoot: 'remote/workspace', header: { cwd: 'remote/cwd' } };
  for (const input of [fallback, snapshotFromDshSession(fallback)]) {
    assert.equal(resolveWorkspaceReinjectEnabled({ session: input, workspaceOverrides: { 'remote/cwd': false } }), false);
  }
  session.surface.contentGeneration++;
  for (const read of [() => snapshot.history.getWorkspaceChanges(), () => snapshot.history.getToolInvocations([1]),
    () => snapshot.history.getSpanEndTime([1]), () => collectActiveWorkspaceFiles({ snapshot, shadowedSeqs: [1] })]) {
    assert.throws(read, drift);
  }
}));

test('a live pending parallel batch tracks original identities across a replacement and protects the declaring turn', () => {
  const call = callId => ({ type: 'tool/call', data: { turn: 2, step: 1, callId, name: 'build' } });
  const result = (callId, parent) => {
    const entry = event('tool', callId.repeat(40000));
    Object.assign(entry.data, { turn: 2, step: 1 });
    Object.assign(entry.data.message, { id: callId, toolCallId: callId });
    entry.sourceEventSeqs = [parent];
    return entry;
  };
  const replacement = result('a', 7);
  replacement.surfaceOp = { op: 'replace', startSeq: 7, endSeq: 7 };
  const session = sessionOf([
    event('system', 'head'), event('user', 'prior'), { type: 'turn/start', data: { turn: 2 } },
    event('user', 'active'), { type: 'assistant/message', data: { message: { role: 'assistant',
      content: ['a', 'b'].map(id => ({ type: 'tool-call', id, name: 'build' })) } } },
    call('a'), call('b'), result('a', 5), result('b', 6), { type: 'step/end' }, replacement,
  ], [0, 1, 3, 4, 10, 8]);
  const snapshot = snapshotFromDshSession(session);
  const measurement = { ...measure(snapshot), totalTokens: 60000 };
  const options = { measurement, policy: {}, spec: stageSpec };
  for (const input of [session, snapshot]) {
    assert.deepEqual(spill.findTailToolResultSeqs(input), [8, 10]);
    assert.equal(spill.planPersistedOutput(input, stageOptions).batchRefs, 5);
    assert.deepEqual(micro.resolveProtectedParallelBoundary(input, measurement, stageSpec),
      { nodes: [0, 1, 3, 4, 10, 8], firstIdx: 1, parallelStart: 3, openTurnIdx: 2, boundaryIdx: 2 });
    assert.equal(micro.estimateStage1Sweep({ ...options, session: input }).deferForParallel, true);
  }
  assert.deepEqual(spill.planPersistedOutput(snapshot, stageOptions), spill.planPersistedOutput(session, stageOptions));
  assert.deepEqual(micro.planMicrocompact(snapshot, measurement, stageOptions),
    micro.planMicrocompact(session, measurement, stageOptions));
  assert.deepEqual(micro.estimateStage1Sweep({ ...options, snapshot }), micro.estimateStage1Sweep({ ...options, session }));
  const policy = { ...collapsePolicy, contextCollapseKeepRecentTurns: 0, contextCollapseMaxSpanTokens: 40 };
  const span = collapse.inspectContextCollapseSpan(snapshot, measure(snapshot), policy);
  assert.deepEqual(span.plan.seqs, [1, 3]);
  assert.deepEqual(span, collapse.inspectContextCollapseSpan(session, measure(snapshot), policy));
  session.surface.replaceGeneration++;
  for (const read of [() => spill.planPersistedOutput(snapshot, stageOptions),
    () => micro.planMicrocompact(snapshot, measurement, stageOptions),
    () => micro.resolveProtectedParallelBoundary(snapshot, measurement, stageSpec),
    () => snapshot.history.getToolLocator(8)]) assert.throws(read, drift);
});

test('disabled history never resolves archived calls, paths, times, model boundaries or origins', () => withWorkspace(root => {
  const tool = event('tool', 'x'.repeat(40000));
  tool.sourceEventSeqs = [1];
  tool.data.message.toolCallId = 'job';
  const session = sessionOf([{ type: 'turn/start', data: { turn: 1 } }, { type: 'tool/call',
    data: { name: 'read', callId: 'job', arguments: { path: 'notes.md' } } }, tool], [2]);
  session.header = { cwd: root };
  const full = snapshotFromDshSession(session);
  session.eventAt = seq => { assert.equal(seq, 2, 'archived lookup'); return tool; };
  const capabilities = buildDshHostCapabilities({ historicalLog: false });
  const snapshot = snapshotFromDshSession(session, { capabilities });
  assert.equal(snapshot.history, undefined);
  for (const input of [session, full, snapshot]) {
    const options = { session: input, capabilities, shadowedSeqs: [1, 2] };
    assert.deepEqual(collectActiveWorkspaceFiles(options).files, []);
    assert.deepEqual(disk.probeDiskLiveness(options).existing, []);
    assert.equal(spill.planPersistedOutput(input, { ...stageOptions, capabilities }), null);
    assert.equal(micro.planMicrocompact(input, measure(snapshot), { ...stageOptions, capabilities, previewOnly: true }), null);
  }
  for (const input of [session, snapshot]) {
    assert.equal(collapse.inspectContextCollapseSpan(input, [1, 2], collapsePolicy, { capabilities }).reason, 'invalid-session');
  }
}));

test('locator, standalone call and workspace metadata reads do not clone 45 MiB archived outputs', () => {
  const payload = 'x'.repeat(45 * 1024 * 1024);
  const archived = row(0, 'tool', payload, { time: timestamp, rawMeta: { callId: 'job' } });
  const host = new FakeHost({ archived: [archived, row(1, 'unknown', '', {
    rawMeta: { isToolCall: true, callId: 'job', toolName: 'read', toolArguments: { path: 'notes.md' } },
  })] });
  const snapshot = host.snapshot();
  const session = sessionOf([event('tool', payload), { type: 'tool/call', data: { callId: 'job', name: 'read',
    arguments: { path: 'notes.md' } } }], []);
  const adapter = snapshotFromDshSession(session, { includeTurnState: false });
  session.deriveEventMessage = () => assert.fail('unrelated tool output derived');
  const clone = globalThis.structuredClone;
  const hasBody = value => typeof value === 'string' ? value.length >= payload.length :
    value && typeof value === 'object' && Object.values(value).some(hasBody);
  try {
    globalThis.structuredClone = (value, ...args) => {
      assert.ok(!hasBody(value), 'archived payload cloned');
      return clone(value, ...args);
    };
    for (const { history } of [snapshot, adapter]) {
      assert.deepEqual(history.getBySeq(0, { purpose: 'locator' }).blocks, []);
      assert.equal(history.getBySeq(0, { purpose: 'tool-call' }), null);
      assert.equal(history.getBySeq(1, { purpose: 'tool-call' }).rawMeta.toolName, 'read');
      assert.equal(history.getToolInvocations([0, 1])[0].rawArgs.path, 'notes.md');
      assert.equal(history.getSpanEndTime([0]), timestamp);
    }
  } finally {
    globalThis.structuredClone = clone;
  }
});

test('tail discovery skips cold bodies and stale reads fail even when the revision changes during a scan', () => {
  const events = [{ type: 'turn/start', data: { turn: 1 } }, event('tool', 'old'),
    { type: 'assistant/attempt' }, event('tool', 'x'.repeat(40000))];
  const session = sessionOf(events, [1, 3]);
  const derived = [];
  session.deriveEventMessage = entry => {
    derived.push(entry.seq);
    return entry.data.message;
  };
  assert.deepEqual(spill.findNewTailToolResultSeqs(session), [3]);
  assert.deepEqual(derived, []);
  assert.equal(spill.planPersistedOutput(session, stageOptions).targets[0].seq, 3);
  assert.deepEqual(derived, [3]);
  for (const read of [port => port.getTailBoundary(), port => port.getPendingBatch(),
    port => port.getWorkspaceChanges(), port => port.getToolInvocations([1]),
    port => port.getSpanEndTime([1]), port => port.getToolLocator(3)]) {
    const port = createDshReadSnapshot(session).history;
    session.eventAt = seq => {
      session.surface.contentGeneration++;
      return events[seq];
    };
    assert.throws(() => read(port), drift);
  }
});

test('live and detached microcompact piggyback the same passive duplicate and preserve error results', () => {
  const state = () => event('user', 'state '.repeat(2000), { kind: 'runtime-context', version: 1 });
  const error = event('tool', 'failure '.repeat(1000));
  error.data.message.isError = true;
  const call = { type: 'assistant/message', data: { message: { role: 'assistant',
    content: [{ type: 'tool-call', id: 'old' }, { type: 'tool-call', id: 'failed' }] } } };
  const session = sessionOf([call, event('tool', 'x'.repeat(10000)), error, state(), state(),
    { type: 'turn/start', data: { turn: 3 } }, event('user', 'continue')], [0, 1, 2, 3, 4, 6]);
  const snapshot = snapshotFromDshSession(session);
  const plan = micro.planMicrocompact(session, measure(snapshot), stageOptions);
  assert.deepEqual(plan.targets.map(item => [item.seq, item.supersededBySeq]), [[1, undefined], [3, 4]]);
  assert.deepEqual(micro.planMicrocompact(snapshot, measure(snapshot), stageOptions), plan);
});

for (const tier of [1, 3]) {
  test(`Tier ${tier} preserves sibling images and prices native tool result strings and arrays like plain text`, () => {
    const output = 'x'.repeat(37500);
    const image = { type: 'image', url: 'asset:chart' };
    const wrapped = result => ({ type: 'tool-result', callId: 'job', result });
    let baseline;
    for (const block of [text(output), wrapped(output), wrapped([text(output)])]) {
      const host = new FakeHost({ tier, visible: [
        row(0, 'assistant', '', { blocks: [{ type: 'tool-call', id: 'job', name: 'build' }] }),
        row(1, 'tool', '', { blocks: [block, image], rawMeta: { callId: 'job' } }),
        row(2, 'user', 'x'),
      ], turnState: { openTurn: 1, openTurnStartSeq: 0, tailBoundarySeq: 0 } });
      const snapshot = host.snapshot();
      const measurement = measure(snapshot);
      const options = { ...stageOptions, onlySeqs: new Set([1]) };
      const plans = [
        spill.planPersistedOutput(snapshot, stageOptions),
        micro.planMicrocompact(snapshot, measurement, options),
        planObservationMask(snapshot, measurement, 0, options),
      ];
      const span = collapse.inspectContextCollapseSpan(snapshot, undefined, collapsePolicy);
      assert.equal(span.totalTokens, 9376);
      assert.deepEqual(span.plan.seqs, [0, 1]);
      for (const plan of plans) {
        assert.deepEqual(plan.targets.map(target => target.seq), [1]);
        const { nextContent } = plan.targets[0];
        assert.deepEqual(nextContent.map(item => item.type), ['text', 'image']);
        assert.deepEqual(nextContent[1], image);
        assert.ok(nextContent[0].text.length < output.length);
      }
      baseline ??= { plans, span };
      assert.deepEqual({ plans, span }, baseline);
      assert.deepEqual(snapshot.visible[1].blocks, [block, image]);
      assert.equal(host.archivedReads, 0);
    }
  });
}

test('hot planning queries skip unrelated visible 45 MiB results and derive only requested targets', () => {
  const events = Array.from({ length: 1000 }, () => event('assistant', 'old'));
  events[0].data.message.content = [{ type: 'tool-call', id: 'cold' }];
  events[1] = event('tool', '');
  const payload = 'x'.repeat(45 * 1024 * 1024);
  let accesses = 0;
  const cold = { type: 'tool-result', callId: 'cold', get result() { accesses++; return payload; } };
  events[1].data.message.content = [cold];
  const call = event('assistant', '');
  call.data.message.content = ['a', 'b'].map(id => ({ type: 'tool-call', id, name: 'build' }));
  const result = id => {
    const entry = event('tool', id.repeat(40000));
    Object.assign(entry.data, { turn: 2, step: 1 });
    entry.data.message.toolCallId = id;
    return entry;
  };
  events.push({ type: 'turn/start', data: { turn: 2 } }, event('user', 'active'), call, result('a'), result('b'));
  const nodes = events.map((_, seq) => seq).filter(seq => seq !== 1000);
  const session = sessionOf(events, nodes);
  const measurement = { nodes: nodes.map(seq => ({ seq, tokens: 10 })), totalTokens: 10040 };
  const options = { ...stageOptions, onlySeqs: new Set([1003]) };
  const derived = [];
  const derive = session.deriveEventMessage;
  session.deriveEventMessage = entry => {
    derived.push(entry.seq);
    return derive(entry);
  };
  const clone = globalThis.structuredClone;
  let clones = 0;
  try {
    globalThis.structuredClone = value => {
      clones++;
      assert.notEqual(value, cold, 'cloned the cold payload');
      return clone(value);
    };
    assert.equal(micro.resolveOpenTurnBoundary(session).openTurnIdx, 1000);
    assert.equal(micro.resolveProtectedParallelBoundary(session, measurement, stageSpec).parallelStart, 1001);
    const read = session.eventAt;
    const prefixReads = [];
    session.eventAt = seq => { prefixReads.push(seq); return read(seq); };
    assert.equal(micro.inspectCheckpointOnlyPrefix(session, nodes), null);
    assert.deepEqual(prefixReads, [0]);
    session.eventAt = read;
    const policy = { ...collapsePolicy, contextCollapseMinTokens: 20000 };
    for (const prices of [measurement, { nodes, totalTokens: 10040 }, { nodes: measurement.nodes }]) {
      assert.equal(collapse.inspectContextCollapseSpan(session, prices, policy).reason, 'below-min-tokens');
    }
    assert.equal(derived.length, 0);
    assert.equal(clones, 0);
    for (const plan of [() => planObservationMask(session, measurement, 0, options),
      () => micro.planMicrocompact(session, measurement, options)]) {
      assert.deepEqual(plan().targets.map(target => target.seq), [1003]);
      assert.deepEqual(derived.splice(0), [1003]);
    }
    assert.equal(accesses, 0);
    assert.equal(clones, 0);
    // Even a selected provider block must not travel through the clone codec.
    events[1003].data.message.content.push({ type: 'tool-result', callId: 'a', result: payload });
    session.surface.contentGeneration++;
    assert.ok(planObservationMask(session, measurement, 0, options));
    assert.ok(micro.planMicrocompact(session, measurement, options));
    assert.ok(spill.planPersistedOutput(session, stageOptions));
    assert.equal(clones, 0);
    assert.equal(accesses, 0);
  } finally {
    globalThis.structuredClone = clone;
  }
});

test('lazy planning rejects revision changes before and during visible reads without archive access', () => {
  const capabilities = buildDshHostCapabilities({ historicalLog: false });
  const events = [event('user', 'archived'), event('user', 'visible')];
  const session = sessionOf(events, [1]);
  session.eventAt = seq => {
    assert.equal(seq, 1);
    return events[seq];
  };
  const snapshot = createPlanningSnapshot(session, { capabilities });
  session.surface.contentGeneration++;
  assert.throws(() => snapshot.visible, drift);
  session.deriveEventMessage = entry => {
    session.surface.contentGeneration++;
    return entry.data;
  };
  assert.throws(() => collapse.inspectContextCollapseSpan(session, [1], collapsePolicy, { capabilities }), drift);
  assert.throws(() => planObservationMask(session, { nodes: [1] }, 0, {
    ...stageOptions, capabilities, onlySeqs: new Set([1]),
  }), drift);
});

test('standalone runtime duplicate selection respects disabled history even with archived origins', () => {
  const state = () => event('user', 'state '.repeat(2000), { kind: 'runtime-context', version: 1 });
  const events = [event('tool', 'hidden'), event('tool', 'visible'), state(), state()];
  events[1].sourceEventSeqs = [0];
  const nodes = [1, 2, 3];
  const session = sessionOf(events, nodes);
  session.eventAt = seq => {
    assert.ok(nodes.includes(seq), `archived read at ${seq}`);
    return events[seq];
  };
  const capabilities = buildDshHostCapabilities({ historicalLog: false });
  const plan = { compactionId: 'runtime', targets: [{ seq: 1 }], candidateSavedBySeq: new Map(),
    totalTokensSaved: 0, totalCandidateTokensSaved: 0 };
  addRuntimeDuplicates(session, { nodes }, plan, { capabilities }, 2);
  assert.deepEqual(plan.targets.map(item => [item.seq, item.supersededBySeq]), [[1, undefined], [2, 3]]);
});

test('source distribution includes the type check while runtime packaging remains unchanged', () => {
  const read = path => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
  const pkg = read('package.json');
  const { modules } = read('scripts/core-candidates.json');
  assert.equal(modules.length, 62);
  for (const name of ['disk-liveness', 'context-collapse', 'microcompact', 'persisted-output',
    'types', 'plan', 'selection', 'idle', 'meter', 'provenance', 'continuation-wave', 'memory-policy', 'reference-input', 'history-source']) {
    assert.ok(modules.includes('lib/core/' + name + '.js'));
  }
  for (const name of ['hooks', 'state', 'session-memory-store', 'file-reinject']) assert.ok(modules.includes('lib/' + name + '.js'));
  for (const name of ['dsh-snapshot', 'version', 'summary-config', 'microcompact', 'persisted-output', 'observation-mask']) {
    assert.ok(!modules.includes('lib/' + name + '.js'));
  }
  assert.ok(sourceEntries.includes('tsconfig.core.json'));
  assert.ok(!pkg.files.includes('tsconfig.core.json'));
  assert.equal(pkg.dependencies, undefined);
});

console.log(JSON.stringify({ results }, null, 2));
