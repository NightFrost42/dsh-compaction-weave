import assert from 'node:assert/strict';

import { archiveEntriesBytes, archiveEntryBytes, archivePlanningOptions, assertArchiveEntriesFit, spanEntries, ARCHIVE_PLANNING_BYTES, MAX_SPAN_UNCOMPRESSED_BYTES } from '../lib/history.js';
import { planSummaryRange } from '../lib/summary-budget.js';
import { failureExplanation } from '../lib/failure-diagnostics.js';

// The archive keeps full originals while the summary request sees projected
// text. Chunk planning must keep every archive span writable.

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({ name, pass: false, ms: Date.now() - started, error: error?.message ?? String(error), stack: error?.stack });
  }
}

function fixture() {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  let eventAtCalls = 0;
  const session = {
    id: 'archive-chunking',
    surface,
    get seq() { return events.length; },
    eventAt: (seq) => { eventAtCalls += 1; return events[seq]; },
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'system/message' || event.type === 'assistant/message') return event.data?.message;
      if (event.type === 'user/message') return event.data;
      if (event.type === 'tool/result') {
        const msg = event.data?.message ?? event.data;
        return { role: 'tool', toolCallId: msg.toolCallId, content: msg.content };
      }
      return undefined;
    },
    append(type, data, options = {}) {
      const event = { seq: events.length, type, data, ...(Array.isArray(options.sourceEventSeqs) ? { sourceEventSeqs: options.sourceEventSeqs } : {}) };
      events.push(event);
      if (options.surfaceOp === 'append') surface.nodes.push(event.seq);
      return event;
    },
  };
  const addUser = (text) => session.append('user/message', { id: `u-${events.length}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }, { surfaceOp: 'append' });
  const addToolPair = (callId, body) => {
    const callEv = session.append('tool/call', { callId, name: 'read_file', arguments: JSON.stringify({ path: `f-${callId}.js` }) });
    session.append('assistant/message', { message: { id: `a-${events.length}`, role: 'assistant', content: [{ type: 'tool-call', id: callId, callId, toolName: 'read_file', args: { path: `f-${callId}.js` } }], source: { kind: 'model', provider: 'p', model: 'm' } } }, { surfaceOp: 'append' });
    return session.append('tool/result', { message: { id: `t-${events.length}`, role: 'tool', toolCallId: callId, content: [{ type: 'text', text: body }], source: { kind: 'tool-result', callId } } }, { surfaceOp: 'append', sourceEventSeqs: [callEv.seq] });
  };
  session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'System.' }], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' });
  return { session, events, addUser, addToolPair, calls: () => eventAtCalls };
}

const bigCapacity = { targets: [{ provider: 'p', model: 'm', window: 4_000_000, output: 2048, margin: 4096, inputRatio: 1, maxInputBytes: 16_000_000, scale: 1 }], shrinkLimit: Infinity };
const planningBase = { language: 'en', policy: { preserveRecentMessages: 4, preserveRecentUserTokens: 2000 } };
const rangeBytes = (session, start, end) => {
  const nodes = session.surface.nodes;
  return archiveEntriesBytes(spanEntries(session, nodes.slice(nodes.indexOf(start), nodes.indexOf(end) + 1)));
};

await test('archive-budget-splits-tool-heavy-range-into-writable-chunks', () => {
  const f = fixture();
  for (let i = 0; i < 12; i += 1) {
    f.addUser(`Step ${i}: read the next file and keep its findings.`);
    f.addToolPair(`c${i}`, `line ${i} `.repeat(40_000));
  }
  const nodes = f.session.surface.nodes;
  const first = nodes[1], last = nodes.at(-1);
  const total = rangeBytes(f.session, first, last);
  const limit = Math.floor(total / 3);
  const unbounded = planSummaryRange(f.session, { start: first, end: last }, bigCapacity, planningBase);
  assert.ok(rangeBytes(f.session, unbounded.start, unbounded.end) > limit, 'without the budget the chunk exceeds it');
  const options = { ...planningBase, archiveByteLimit: limit, archiveEntryBytes: (seq) => archiveEntryBytes(f.session, seq) };
  const covered = [];
  let cursor = nodes.slice(1);
  let chunks = 0;
  while (cursor.length > 0) {
    const planned = planSummaryRange(f.session, { start: cursor[0], end: cursor.at(-1) }, bigCapacity, options);
    assert.equal(planned.start, cursor[0]);
    assert.ok(rangeBytes(f.session, planned.start, planned.end) <= limit, 'every planned chunk fits the archive budget');
    const endIdx = cursor.indexOf(planned.end);
    covered.push(...cursor.slice(0, endIdx + 1));
    cursor = cursor.slice(endIdx + 1);
    chunks += 1;
    assert.ok(chunks < 50, 'planning terminates');
  }
  assert.ok(chunks >= 3, `expected at least 3 chunks, got ${chunks}`);
  assert.deepEqual(covered, nodes.slice(1), 'chunks cover the range in order without gaps');
});

await test('single-group-over-archive-budget-fails-before-any-request', () => {
  const f = fixture();
  f.addUser('Read the huge log.');
  f.addToolPair('huge', 'x'.repeat(300_000));
  const nodes = f.session.surface.nodes;
  let error;
  try {
    planSummaryRange(f.session, { start: nodes[1], end: nodes.at(-1) }, bigCapacity, { ...planningBase, archiveByteLimit: 100_000, archiveEntryBytes: (seq) => archiveEntryBytes(f.session, seq) });
  } catch (e) { error = e; }
  assert.equal(error?.code, 'ARCHIVE_FAILED');
  assert.equal(error.archiveFailure.stage, 'size');
  assert.equal(error.archiveFailure.limit, 100_000);
  assert.ok(error.archiveFailure.bytes > 100_000);
  assert.equal(error.localCapacityRejection, true);
  assert.match(failureExplanation(error), /归档段超过大小上限/);
});

await test('first-group-may-use-hard-cap-later-groups-stop-at-budget', () => {
  const f = fixture();
  f.addToolPair('big', 'y'.repeat(150_000));
  f.addUser('Then summarize.');
  f.addToolPair('next', 'z'.repeat(40_000));
  const nodes = f.session.surface.nodes;
  const firstGroup = nodes.slice(1, 3).reduce((n, seq) => n + archiveEntryBytes(f.session, seq), 0);
  const soft = firstGroup - 10_000, hard = firstGroup + 10_000;
  const options = { ...planningBase, archiveByteLimit: soft, archiveHardLimit: hard, archiveEntryBytes: (seq) => archiveEntryBytes(f.session, seq) };
  const planned = planSummaryRange(f.session, { start: nodes[1], end: nodes.at(-1) }, bigCapacity, options);
  const bytes = rangeBytes(f.session, planned.start, planned.end);
  assert.ok(bytes > soft && bytes <= hard, `first group kept whole within the hard cap: ${bytes} (soft ${soft}, hard ${hard})`);
  assert.equal(planned.limited, true, 'later groups are left for the next chunk');
  assert.equal(planned.end, nodes[2], 'chunk ends right after the oversized first group');
});

await test('entry-bytes-match-written-body-and-bound-the-range', () => {
  const f = fixture();
  f.addUser('Hello archive.');
  const result = f.addToolPair('c1', 'payload '.repeat(500));
  const nodes = f.session.surface.nodes;
  for (const seq of nodes) {
    assert.equal(archiveEntryBytes(f.session, seq), archiveEntriesBytes(spanEntries(f.session, [seq])));
  }
  const sum = nodes.reduce((n, seq) => n + archiveEntryBytes(f.session, seq), 0);
  assert.ok(sum >= archiveEntriesBytes(spanEntries(f.session, nodes)), 'per-event sum is an upper bound');
  assert.ok(result.seq > 0);
});

await test('estimate-skips-redaction-and-stays-within-margin', () => {
  const f = fixture();
  f.addUser('Token for the bot: ghp_' + 'a'.repeat(36) + ' and OPENAI key sk-' + 'b'.repeat(48));
  const seq = f.session.surface.nodes.at(-1);
  const estimate = archiveEntryBytes(f.session, seq);
  const exact = archiveEntriesBytes(spanEntries(f.session, [seq]));
  assert.ok(Math.abs(exact - estimate) < 1024, `estimate ${estimate} vs exact ${exact}`);
});

await test('pre-request-check-uses-exact-size-near-the-limit', () => {
  const f = fixture();
  f.addToolPair('c1', 'payload '.repeat(5000));
  const entries = spanEntries(f.session, f.session.surface.nodes);
  const exact = archiveEntriesBytes(entries);
  // A too-small estimate cannot pass when it is within the margin of the limit.
  let error;
  try { assertArchiveEntriesFit(entries, exact + 64 * 1024 - 1, { upperBound: 1 }); } catch (e) { error = e; }
  assert.equal(error?.code, 'ARCHIVE_FAILED', 'exact size decides near the limit');
  assert.equal(assertArchiveEntriesFit(entries, 64 * 1048576, { upperBound: exact }), exact, 'far below the limit the estimate is enough');
});

await test('entry-bytes-are-cached-per-event', () => {
  const f = fixture();
  f.addToolPair('c1', 'payload '.repeat(500));
  const seq = f.session.surface.nodes.at(-1);
  archiveEntryBytes(f.session, seq);
  const before = f.calls();
  archiveEntryBytes(f.session, seq);
  assert.equal(f.calls() - before, 1, 'a cached size reads only the event key');
});

await test('pre-request-check-refuses-oversized-spans', () => {
  const f = fixture();
  f.addToolPair('c1', 'payload '.repeat(5000));
  const entries = spanEntries(f.session, f.session.surface.nodes);
  const bytes = archiveEntriesBytes(entries);
  assert.equal(assertArchiveEntriesFit(entries), bytes);
  let error;
  try { assertArchiveEntriesFit(entries, bytes); } catch (e) { error = e; }
  assert.equal(error?.code, 'ARCHIVE_FAILED');
  assert.equal(error.archiveFailure.stage, 'size');
});

await test('planning-options-follow-archive-setting', () => {
  const f = fixture();
  assert.deepEqual(archivePlanningOptions(f.session, { archiveEnabled: false }), {});
  const options = archivePlanningOptions(f.session, { archiveEnabled: true });
  assert.equal(options.archiveByteLimit, ARCHIVE_PLANNING_BYTES);
  assert.ok(ARCHIVE_PLANNING_BYTES < MAX_SPAN_UNCOMPRESSED_BYTES);
  assert.equal(typeof options.archiveEntryBytes, 'function');
});

console.log(JSON.stringify({
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
}, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
