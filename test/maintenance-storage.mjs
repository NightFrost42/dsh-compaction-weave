import assert from 'node:assert/strict';
import { __test as recall } from '../lib/tools.js';
import { CompactionArchive } from '../lib/history.js';
import { deduplicateRepeatedFileReads, projectSummaryMessages } from '../lib/reference-input.js';
import { planMicrocompact } from '../lib/microcompact.js';
import { formatMaskedToolText } from '../lib/observation-mask.js';
import { buildToolPreview } from '../lib/tool-preview.js';

const results = [];
async function test(name, run) {
  try {
    await run();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

for (const partial of [false, true]) {
  await test('unreadable search can retry in the same turn, partial=' + partial, async () => {
    const tracker = recall.createTurnRecallTracker();
    const exec = { session: { id: 'retry', surface: { replaceGeneration: 1 }, events: [{ seq: 1, type: 'user/message' }] } };
    let reads = 0;
    const store = {
      async searchBatch(_id, queries) {
        const first = ++reads === 1;
        return queries.map(query => ({
          query,
          result: {
            hits: first && !partial ? [] : [{ compactionId: 'c', seq: first ? 1 : 5, excerpt: first ? 'port 8123' : 'port 8128' }],
            unreadable: first ? [{ compactionId: 'd', reason: 'unreadable' }] : [],
          },
        }));
      },
    };
    const args = partial ? { queries: ['port', 'endpoint'] } : { query: 'port' };
    const search = () => recall.runTool('history_search', store, args, exec, tracker);
    const first = await search();
    assert.match(first, /unreadable/);
    if (partial) assert.match(first, /8123/);
    assert.match(await search(), /8128/);
    assert.match(await search(), /Already retrieved/);
    assert.equal(reads, 2);
  });
}

await test('raw streaming search retains plural, inflected and joined hyphen tokens', async () => {
  const queries = ['policy', 'directory', 'ratelimit', 'retry', 'backuppolicy', 'absent'];
  const search = async budget => {
    const archive = new CompactionArchive({ maxSearchCacheSessionBytes: budget });
    archive.dirFor = () => '.';
    archive._listSpansForSearch = async () => [{ compactionId: 'large' }, { compactionId: 'old' }];
    let reads = 0;
    archive.readSpan = async (_id, id) => {
      reads++;
      const entry = id === 'large'
        ? { seq: 2, role: 'tool', text: 'x'.repeat(10000) }
        : { seq: 1, role: 'user', text: 'Retried policies, directories, rate-limit and backup-policies.' };
      return { ok: true, entries: [entry], rawLines: [JSON.stringify(entry)] };
    };
    const outcomes = await archive.searchBatch('s', queries);
    assert.equal(reads, 2);
    return outcomes.map(o => o.result.hits.map(h => h.seq));
  };
  const expected = [[1], [1], [1], [1], [1], []];
  assert.deepEqual(await search(1024 * 1024), expected);
  assert.deepEqual(await search(4096), expected);
});

function readSession(name, args, change = null) {
  const events = [];
  const nodes = [];
  for (const [i, data] of args.entries()) {
    if (i && change) events.push({ seq: events.length, type: change, data: { cwd: '/b' } });
    const seq = events.length;
    const callId = 'c' + i;
    events.push({ seq, type: 'tool/call', data: { callId, name, arguments: JSON.stringify(data) } });
    const message = { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: ('read-' + i + ' ').repeat(330) }] };
    events.push({ seq: seq + 1, type: 'tool/result', sourceEventSeqs: [seq], data: { message } });
    nodes.push(seq + 1);
  }
  return {
    header: { cwd: '/a' }, surface: { nodes }, seq: events.length,
    eventAt: i => events[i], deriveEventMessage: e => e.data?.message,
  };
}

function planned(session) {
  return planMicrocompact(session, {}, {
    compactionId: 'cc', thresholdChars: 32768, keepRecentTools: 1, previewOnly: true,
  })?.targets.map(t => t.seq) ?? [];
}

for (const [name, read] of [['bash', { command: 'cat README.md' }], ['read_file', { path: 'README.md' }]]) {
  await test(name + ' repeated reads only supersede matching working directories', () => {
    const session = readSession(name, [{ ...read, cwd: '/a' }, { ...read, cwd: '/b' }, { ...read, cwd: '/a' }]);
    const nodes = session.surface.nodes;
    assert.deepEqual([...deduplicateRepeatedFileReads(session, nodes).keys()], [1]);
    const projected = projectSummaryMessages(session, nodes);
    assert.match(projected[0].content[0].text, /superseded by seq 5/);
    assert.doesNotMatch(projected[1].content[0].text, /superseded/);
    assert.match(projected[1].content[0].text, name === 'read_file' ? /Source seq 3 is archived/ : /read-1/);
    assert.deepEqual(planned(session), [1]);
    assert.deepEqual(planned(readSession(name, [{ ...read, workdir: '/a' }, { ...read, workdir: '/b' }])), []);
  });
}

for (const command of ['cat README.md', 'git status']) {
  await test(command + ' respects working directory changes outside the surface', () => {
    for (const change of ['working-directory/change', 'workspace-root/change']) {
      const session = readSession('bash', [{ command }, { command }], change);
      assert.deepEqual(planned(session), []);
      assert.equal(deduplicateRepeatedFileReads(session, session.surface.nodes).size, 0);
    }
    assert.deepEqual(planned(readSession('bash', [{ command }, { command }])), [1]);
  });
}

await test('JSON outlines keep exact numeric literals, including identifiers in arrays', () => {
  const id = '1234567890123456789';
  const decimal = '0.12345678901234567891';
  for (const text of [
    '{"id":' + id + ',"prices":[' + decimal + '],"count":12}',
    '[' + id + ',0,' + decimal + ']',
  ]) {
    const preview = buildToolPreview(text, { headChars: 200, tailChars: 200 });
    assert.equal(preview?.kind, 'json-outline');
    assert.ok(preview.middle.includes(id), preview.middle);
    assert.ok(preview.middle.includes(decimal), preview.middle);
    assert.ok(!preview.middle.includes('1234567890123456800'));
    assert.ok(preview.keptChars <= 400);
  }
  const output = '{"id":' + id + ',"padding":"' + 'x'.repeat(5500) + '"}';
  const masked = formatMaskedToolText(output, { compactionId: 'cc', seq: 1, headChars: 200, tailChars: 200 });
  assert.ok(masked.includes('preview=json-outline') && masked.includes(id));
  const session = readSession('bash', [{ command: 'inspect' }]);
  const block = session.eventAt(1).data.message.content[0];
  block.text = output;
  const projected = projectSummaryMessages(session, [1])[0].content[0].text;
  assert.ok(projected.includes('json-outline') && projected.includes(id));
  assert.equal(block.text, output);
});

console.log(JSON.stringify({ results }));
if (results.some(r => !r.pass)) process.exitCode = 1;
