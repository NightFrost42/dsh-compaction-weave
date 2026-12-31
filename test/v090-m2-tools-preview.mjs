// M2 exercises archive permissions through the public history tools and real commits.
// The optional native session also validates the host replay contract.
// Scratch archives are isolated per case. No model or shared session is used.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { blocksToText } from '../lib/meter.js';
import { formatMissingFilesStubSuffix, formatShortMissingFilesStubSuffix } from '../lib/attachments.js';
import { buildToolPreview, codePointLength } from '../lib/tool-preview.js';
import { CompactionArchive } from '../lib/history.js';
import { clearResumableCompaction, writeResumableCompaction } from '../lib/state.js';
import { commitVisibleImageOffload, planVisibleImageOffload } from '../lib/image-budget.js';
import { __test as tools } from '../lib/tools.js';
import { MAX_MASK_STUB_BYTES, MAX_MASK_STUB_TEXT_BYTES, planObservationMask, commitObservationMask } from '../lib/observation-mask.js';
import { estimateStage1Sweep, getProtectedParallelStartIndex, planMicrocompact, commitMicrocompact } from '../lib/microcompact.js';
import { planPersistedOutput, commitPersistedOutput } from '../lib/persisted-output.js';
import { loadDshSessionCompat } from './helpers/dsh-session-compat.mjs';
import { parallelCases } from './m0-bench/tool-pressure.mjs';
import { applyEvents, buildDraft, buildMessage, buildToolBatch, computeMeasurement, createHarness, createSession, persistAndRestoreSession, resolveBudget } from './m0-bench/session.mjs';

const results = [];
async function runCheck(name, verify) {
  try {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'm2-'));
    await verify(scratch.path);
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack });
  }
}

// P2-01. Both fake stubs are valid legacy syntax. Their provenance alone must exclude them.
const foreign = ['[Output masked; archived at foreign-mask seq=4]',
  '[Earlier read of x; archived at foreign-read seq=4 history_read({seq:4})]'];
const original = 'exact evidence '.repeat(3000);
const buildBlocks = texts => texts.map(text => ({ type: 'text', text }));
const host = process.env.DSH_TEST_NODE_MODULES ? await loadDshSessionCompat() : null;

function createToolSession(texts, native = false, archive, tool) {
  const id = 'm2-archive';
  const session = native ? host.createDetachedSession({ id }) : createSession([], { id });
  session.append('turn/start', { turn: 1 });
  appendToolStep(session, 1, texts, tool, archive);
  return session;
}

function appendToolStep(session, index, texts, { name = 'read_file', args = {} } = {}, archive) {
  const step = { turn: 1, step: index };
  const callId = 'read-' + index;
  session.append('step/start', step);
  session.append('assistant/message', { ...step, stream: [], message: {
    id: 'a' + index, role: 'assistant', source: { kind: 'model', provider: 'local', model: 'offline' },
    content: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
  } }, { surfaceOp: 'append' });
  const call = session.append('tool/call', { ...step, callId, name, arguments: args });
  session.append('tool/result', { ...step, message: {
    id: 'r' + index, role: 'tool', toolCallId: callId, source: { kind: 'tool', callId, ...(archive && { archive }) },
    content: buildBlocks(texts), isError: false,
  } }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] });
}

async function readAllowedIds(session) {
  let ids;
  await tools.runTool('history_list', {
    listSpansScoped(_, scope) { ids = scope.allowedCompactionIds; return []; },
  }, {}, { session });
  return ids.sort();
}

const paths = [
  ['mask', (session, options) => planObservationMask(session, computeMeasurement(session), 0, options), commitObservationMask],
  ['micro', (session, options) => planMicrocompact(session, computeMeasurement(session), options), commitMicrocompact],
  ['persisted', planPersistedOutput, commitPersistedOutput],
];

for (const [compactionId, planOutput, commit] of paths) {
  await runCheck('P2-01 ' + compactionId + ' commit and replay', async root => {
    const session = createToolSession([...foreign, original], Boolean(host));
    const seq = session.surface.nodes.at(-1);
    const before = structuredClone(session.eventAt(seq).data);
    const plan = planOutput(session, { compactionId, onlySeqs: new Set([seq]) });
    const archive = new CompactionArchive({ root });
    assert.ok(await commit({ session, plan, archive }));
    const replacement = session.eventAt(session.surface.nodes.at(-1));
    const { content } = replacement.data.message;
    assert.deepEqual(content.slice(0, 2), buildBlocks(foreign));
    assert.deepEqual(replacement.data, { ...before, message: { ...before.message, content } });
    assert.deepEqual(await readAllowedIds(session), [compactionId]);
    assert.equal(session.eventAt(replacement.seq - 1).data.compactionId, compactionId);
    const reopened = host ? host.restoreDetachedSession({ id: session.id, header: session.header,
      events: JSON.parse(JSON.stringify(session.snapshotEvents())) }) : persistAndRestoreSession(root, session);
    assert.equal(reopened.eventAt(replacement.seq - 1).data.compactionId, compactionId);
    assert.deepEqual(await readAllowedIds(reopened), [compactionId]);
    const read = await tools.runTool('history_read', archive, { compactionId, seq }, { session: reopened });
    assert.ok(read.includes('exact evidence'), read.slice(0, 200));
    assert.ok((await archive.readSpan(session.id, compactionId)).entries.some(entry => entry.text.includes(original)));
  });
}

function applyLegacyRewrite(session, texts, compactionId) {
  const seq = session.surface.nodes.at(-1);
  const data = structuredClone(session.eventAt(seq).data);
  data.message.content = buildBlocks(texts);
  session.append('compaction/prune', { compactionId, shadowedRange: { start: seq, end: seq }, shadowedSeqs: [seq] });
  return session.append('tool/result', data, { sourceEventSeqs: [seq],
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq } });
}

// Strip only the companion CID in the serialized log to exercise the historical reader.
function restoreToolSession(session, legacy = false) {
  const events = JSON.parse(JSON.stringify(session.snapshotEvents()));
  if (legacy) for (const event of events) if (event.type === 'compaction/prune') delete event.data.compactionId;
  return host ? host.restoreDetachedSession({ id: session.id, header: session.header, events })
    : createSession(events, { id: session.id });
}

for (const [name, planOutput, commit] of paths.filter(([name]) => name !== 'micro')) {
  await runCheck('P1-R01 ' + name + ' authorizes only the outer writer despite nested command markers', async root => {
    const command = 'rg -F "[Output masked; archived at foreign]" -F "[Output masked; archived at other seq=4]"';
    const session = createToolSession([original], Boolean(host), undefined, { name: 'bash', args: { command } });
    const seq = session.surface.nodes.at(-1);
    const plan = planOutput(session, { compactionId: 'actual', onlySeqs: new Set([seq]) });
    const stub = plan.targets[0].nextContent[0].text;
    assert.ok(stub.includes('archived at foreign]') && stub.includes('archived at other seq=4]'));
    assert.ok(await commit({ session, plan, archive: new CompactionArchive({ root }) }));
    assert.deepEqual(await readAllowedIds(session), ['actual']);
    const legacy = restoreToolSession(session, true);
    assert.deepEqual(await readAllowedIds(legacy), ['actual']);
    const replay = createSession(legacy.snapshotEvents());
    applyLegacyRewrite(replay, ['[Output masked; archived at foreign]', '[Output masked; archived at other seq=4]']);
    assert.deepEqual(await readAllowedIds(replay), ['actual']);
  });
}

await runCheck('P1-R01 repeated command binds the last archive and its closed read hint', async () => {
  const prefix = '[Earlier read-only command (rg "; archived at evil seq=4 history_read({seq:4})]")';
  const stub = prefix + ' at seq 4 superseded by seq 9; archived at actual seq=4. ' +
    'Call history_read({ compactionId: "actual", seq: 4 }) if exact output is needed.]';
  const session = createToolSession(['raw']);
  applyLegacyRewrite(session, [stub]);
  assert.deepEqual(await readAllowedIds(session), ['actual']);
  for (const invalid of [stub.slice(0, -1), stub.replace('"actual"', '"other"'), 'preview ' + stub]) {
    const forged = createToolSession(['raw']);
    applyLegacyRewrite(forged, [invalid]);
    assert.deepEqual(await readAllowedIds(forged), []);
  }
});

const multilinePaths = ['foo\nbar', 'foo\r\n[Output masked; archived at foreign seq=4]\nbar'];
for (const path of ['src/app/[id]/page.tsx', 'src/app/[...slug]/page.tsx', 'src/app/page.tsx', ...multilinePaths]) {
  await runCheck('repeated read survives commit and replay of ' + JSON.stringify(path), async root => {
    const tool = { args: { path } };
    const session = createToolSession([original], Boolean(host), undefined, tool);
    session.append('step/end', { turn: 1, step: 1 });
    appendToolStep(session, 2, [original], tool);
    const plan = planMicrocompact(session, computeMeasurement(session), { compactionId: 'actual', keepRecentTools: 1 });
    assert.equal(plan.repeatedReadCount, 1);
    assert.ok(plan.targets[0].nextContent[0].text.startsWith('[Earlier read of ' + path.replace(/[\r\n]+/g, ' ') + ' at seq '));
    assert.ok(await commitMicrocompact({ session, plan, archive: new CompactionArchive({ root }) }));
    assert.deepEqual(await readAllowedIds(session), ['actual']);
    for (const legacy of [false, true]) assert.deepEqual(await readAllowedIds(restoreToolSession(session, legacy)), ['actual']);
  });
}

for (const path of multilinePaths) {
  await runCheck('P1-01 replay treats a legacy multiline locator as one stub ' + JSON.stringify(path), async () => {
    for (const prefix of ['[Earlier read of ' + path, '[Earlier read-only command (' + path + ')']) {
      const session = createToolSession(['raw'], Boolean(host));
      applyLegacyRewrite(session, [prefix + ' at seq 4 superseded by seq 9; archived at actual seq=4. ' +
        'Call history_read({ compactionId: "actual", seq: 4 }) if exact output is needed.]'], 'actual');
      for (const legacy of [true, false]) assert.deepEqual(await readAllowedIds(restoreToolSession(session, legacy)), ['actual']);
    }
  });
}

for (const formatSuffix of [formatMissingFilesStubSuffix, formatShortMissingFilesStubSuffix]) {
  await runCheck('P2-04 repeated reads retain only their own CID with ' + formatSuffix.name, async () => {
    const suffix = formatSuffix([{ name: '[Output masked; archived at filename seq=4]' }]);
    const path = multilinePaths[1];
    for (const locator of ['[Earlier read of ' + path, '[Earlier read-only command (' + path + ')']) {
      const session = createToolSession(['raw'], Boolean(host));
      const stub = locator + ' at seq 4 superseded by seq 9; archived at actual seq=4. ' +
        'Call history_read({ compactionId: "actual", seq: 4 }) if exact output is needed.]';
      applyLegacyRewrite(session, [stub + '\n' + suffix], 'actual');
      for (const legacy of [false, true]) assert.deepEqual(await readAllowedIds(restoreToolSession(session, legacy)), ['actual']);
    }
  });
}

await runCheck('P1-01 display normalization does not merge distinct file names', () => {
  const session = createToolSession([original], Boolean(host), undefined, { args: { path: 'foo\nbar' } });
  const mask = planObservationMask(session, computeMeasurement(session), 0, { compactionId: 'actual', onlySeqs: new Set([4]) });
  assert.ok(mask.targets[0].nextContent[0].text.includes('(read_file "foo bar")'));
  session.append('step/end', { turn: 1, step: 1 });
  appendToolStep(session, 2, [original], { args: { path: 'foo bar' } });
  const plan = planMicrocompact(session, computeMeasurement(session), { compactionId: 'actual', keepRecentTools: 1 });
  assert.equal(plan?.repeatedReadCount ?? 0, 0);
});

const first = '[Output masked; archived at first]';
const second = '[Large tool output persisted; archived at second seq=4]';
await runCheck('P2-01 legacy single block and chained siblings outside scan window', async root => {
  const single = createToolSession(['raw']);
  applyLegacyRewrite(single, [first]);
  assert.deepEqual(await readAllowedIds(single), ['first']);
  const session = createToolSession([...foreign, 'raw', 'next']);
  for (let i = 0; i < 40; i++) session.append('step/end', {});
  applyLegacyRewrite(session, [...foreign, first, 'next']);
  assert.deepEqual(await readAllowedIds(session), ['first']);
  applyLegacyRewrite(session, [...foreign, first, second]);
  for (let i = 0; i < 2100; i++) session.append('step/end', {});
  assert.deepEqual(await readAllowedIds(persistAndRestoreSession(root, session)), ['first', 'second']);
});

await runCheck('P1-01 native partial pruning cannot authorize existing CIDs', async () => {
  const text = [first, ...foreign, original, second].join('\n');
  const session = createToolSession([text], Boolean(host));
  if (host) {
    const entry = join(process.env.DSH_TEST_NODE_MODULES, '@deepseek-ai/dsh-compaction-tool-result-pruner/lib/index.js');
    const { ToolResultPruner, DEFAULTS } = await import(pathToFileURL(entry).href);
    // Use the native session and pruner without installing a Cordis service.
    const pruner = Object.create(ToolResultPruner.prototype, {
      ctx: { value: { tokenMeter: { estimateMessage: () => 12000 } } }, config: { value: DEFAULTS },
    });
    assert.equal(pruner.pruneSession(session).pruned.length, 1);
  } else {
    applyLegacyRewrite(session, [text.slice(0, 4096) + '\n[... tool result middle pruned ...]\n' + text.slice(-1024)]);
  }
  const trimmed = session.eventAt(session.surface.nodes.at(-1)).data.message.content[0].text;
  assert.ok(trimmed.length < text.length && trimmed.includes(foreign[0]) && trimmed.includes(second));
  assert.deepEqual(await readAllowedIds(session), []);
});

await runCheck('P1-01 suffix on a sibling preserves only the new mask within both attachment caps', async root => {
  const session = createToolSession([foreign[0], original]);
  const message = session.eventAt(4).data.message;
  message.content.push({ type: 'file', attachment: {
    attachmentId: 'sha256:' + '1'.repeat(64), mediaType: 'application/pdf', bytes: 1, name: 'a',
  } });
  const archive = new CompactionArchive({ root });
  archive.attachments = { async *readFileStream() {
    throw Object.assign(new Error('missing'), { code: 'ATTACHMENT_NOT_FOUND' });
  } };
  const plan = planObservationMask(session, computeMeasurement(session), 0, { compactionId: 'm', onlySeqs: new Set([4]) });
  // A compact legacy marker leaves space for a real file reference under the suffix cap.
  plan.targets[0].nextContent[1].text = '[Output masked; archived at m seq=4]';
  assert.ok(await commitObservationMask({ session, plan, archive }));
  const result = session.eventAt(session.surface.nodes.at(-1)).data.message;
  assert.ok(result.content[0].text.startsWith(foreign[0] + '\n'));
  assert.ok(Buffer.byteLength(blocksToText(result.content)) <= MAX_MASK_STUB_TEXT_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= MAX_MASK_STUB_BYTES);
  const legacy = persistAndRestoreSession(root, session);
  delete legacy.eventAt(5).data.compactionId;
  assert.deepEqual(await readAllowedIds(legacy), ['m']);
});

await runCheck('P2-01 structured owner binds only its own fresh stub', async () => {
  for (const source of ['message', 'prune']) {
    const session = createToolSession(['raw', ...foreign]);
    const event = applyLegacyRewrite(session, [first, second, ...foreign], source === 'prune' ? 'first' : undefined);
    if (source === 'message') event.data.message.source.archive = { compactionId: 'first', childIds: ['child'] };
    assert.deepEqual(await readAllowedIds(session), source === 'prune' ? ['first'] : ['child', 'first']);
  }
  for (const text of [first, 'trimmed', foreign[0] + ' suffix']) {
    const session = createToolSession(['raw', ...foreign]);
    applyLegacyRewrite(session, [text], 'unrelated');
    assert.deepEqual(await readAllowedIds(session), []);
  }
  const session = createToolSession(['raw']);
  applyLegacyRewrite(session, [second.replace('seq=4', 'seq=42')]);
  applyLegacyRewrite(session, [second, first, foreign[1].replace('seq=4', 'seq=6')]);
  assert.deepEqual(await readAllowedIds(session), ['first', 'foreign-read']);
  const existing = createToolSession([[first, ...foreign, second].join(' ')]);
  applyLegacyRewrite(existing, [second, ...foreign, first]);
  assert.deepEqual(await readAllowedIds(existing), []);
});

await runCheck('P2-01 inherited archive survives a content-only mask, conflicting edits do not', async root => {
  const inherited = { compactionId: 'old', childIds: ['child'] };
  const session = createToolSession([original], Boolean(host), inherited);
  const plan = planObservationMask(session, computeMeasurement(session), 0, { compactionId: 'new', onlySeqs: new Set(session.surface.nodes) });
  assert.ok(await commitObservationMask({ session, plan, archive: new CompactionArchive({ root }) }));
  const live = session.eventAt(session.surface.nodes.at(-1));
  assert.deepEqual(live.data.message.source.archive, inherited);
  assert.deepEqual(await readAllowedIds(session), ['child', 'new', 'old']);
  const forged = createToolSession(['raw'], false, inherited);
  applyLegacyRewrite(forged, [first], 'first').data.message.source.archive = { compactionId: 'foreign' };
  assert.deepEqual(await readAllowedIds(forged), ['child', 'old']);
});

function disableImageProjection(session) {
  const append = session.append;
  session.append = (type, ...args) => {
    if (type === 'image/offload') throw new Error('imageOffloadProjection unavailable');
    return append(type, ...args);
  };
}

for (const [caption, fullName] of [[true], [false], [false, 'a(1).c'], [false, 'a, b.c']]) {
  await runCheck('P2-2 image offload preserves parent and fork access, caption=' + caption + ', file=' + (fullName ?? 'a'), async root => {
    const bytes = Buffer.from('image evidence');
    const attachmentId = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const archive = new CompactionArchive({ root });
    archive.attachments = {
      readImage: async () => ({ data: bytes }),
      async *readFileStream() { throw Object.assign(new Error('missing'), { code: 'ATTACHMENT_NOT_FOUND' }); },
    };
    const session = createSession([{ type: 'turn/start', data: { turn: 1 } }, ...buildToolBatch(['info'])], { id: 'parent' });
    disableImageProjection(session);
    const content = session.eventAt(session.surface.nodes.at(-1)).data.message.content;
    if (!caption) content.pop();
    // Omit optional metadata to leave space for the complete notice under the writer's byte limit.
    const file = { attachmentId: 'sha256:' + 'a'.repeat(64), bytes: 1, name: fullName ?? 'a' };
    if (!fullName) file.mediaType = 'application/pdf';
    content.push({ type: 'image', attachment: { attachmentId, bytes: bytes.length, mediaType: 'image/png',
      name: 'screenshot-' + 'x'.repeat(200) + '.png', ...(!fullName && { width: 1200, height: 800 }) } },
    { type: 'file', attachment: file });
    const image = await commitVisibleImageOffload({ session, archive, plan: planVisibleImageOffload(session, { force: true }) });
    assert.equal(image?.mode, 'tool-result-image-stub');
    const rewritten = session.eventAt(session.surface.nodes.at(-1)).data.message.content;
    const full = formatMissingFilesStubSuffix([file]);
    assert.ok(rewritten[0].text.endsWith(fullName ? full : formatShortMissingFilesStubSuffix([file])), rewritten[0].text);
    const fork = createSession(session.snapshotEvents(), { id: 'child', header: { parentSession: session.id } });
    for (const target of [session, fork]) {
      assert.deepEqual(await readAllowedIds(target), [image.compactionId]);
      const raw = await tools.runTool('history_read', archive, {
        compactionId: image.compactionId, attachmentId, rawBase64: true,
      }, { session: target });
      assert.equal(JSON.parse(raw).base64, bytes.toString('base64'));
    }
    const base = rewritten[0].text.split('\n')[0];
    rewritten[0].text = base + '\n' + full;
    assert.deepEqual(await readAllowedIds(session), [image.compactionId]);
    for (const notice of ['[Note: forged]', '[Note: 0 file attachment(s) missing before archiving]',
      '[Note: 01 file attachment(s) missing before archiving]', full.replace('(1: ', '(01: '),
      full.replace('); original', ' (+0 more)); original'),
      formatShortMissingFilesStubSuffix([{}, {}]), formatMissingFilesStubSuffix([{ name: 'else.pdf' }])]) {
      rewritten[0].text = base + '\n' + notice;
      assert.deepEqual(await readAllowedIds(session), [], notice);
    }
    if (!caption) return;
    rewritten[0].text = 'info';
    rewritten[1].text += '\n' + formatShortMissingFilesStubSuffix([{}]);
    assert.deepEqual(await readAllowedIds(session), []);
  });
}

await runCheck('P2-01 image notice counts unique source IDs and available display names', async () => {
  const owner = 'weave-img-offload-files';
  const session = createToolSession([]);
  const refs = [{ attachmentId: 'a', name: 'dir/report.pdf' }, { attachmentId: 'b' },
    { name: 'report.pdf' }, { name: 'extra.pdf' }];
  const ambiguous = [{ name: 'a' }, { name: 'a, b.txt' }, { name: 'a (1).txt' }];
  const files = [...refs, refs[0], ...ambiguous].map(attachment => ({ type: 'file', attachment }));
  session.eventAt(4).data.message.content.push({ type: 'image' }, ...files);
  const written = applyLegacyRewrite(session, [''], owner).data.message.content;
  written.push(...files);
  const full = formatMissingFilesStubSuffix(refs);
  for (const [notice, allowed] of [
    [full, true], [formatShortMissingFilesStubSuffix(refs), true],
    [formatMissingFilesStubSuffix([ambiguous[1], ambiguous[0], ambiguous[2]]), true],
    [formatMissingFilesStubSuffix([ambiguous[1], ambiguous[1]]), false],
    [formatShortMissingFilesStubSuffix(files), false], [full.replace('+1 more', '+2 more'), false],
    [full.replace('b, ', ''), false], [full.replace('b, ', 'report.pdf, '), false],
  ]) {
    written[0].text = '[Image omitted for summary (seq=4)]\n' + notice;
    assert.deepEqual(await readAllowedIds(session), allowed ? [owner] : [], notice);
  }
});

for (const imageFirst of [true, false]) {
  await runCheck('P1-2 fork reads both archives beyond the scan windows, image first=' + imageFirst, async root => {
    const bytes = Buffer.from('m2-image-evidence');
    const attachmentId = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
    const archive = new CompactionArchive({ root });
    archive.attachments = { readImage: async () => ({ data: bytes }) };
    const session = createSession([], { id: 'parent' });
    disableImageProjection(session);
    for (let i = 0; i < 40; i++) session.append('request/context', {});
    session.append('turn/start', { turn: 1 });
    appendToolStep(session, 1, [original]);
    const seq = session.surface.nodes.at(-1);
    session.eventAt(seq).data.message.content.push({ type: 'image', attachment: {
      attachmentId, bytes: bytes.length, mediaType: 'image/png', width: 1200, height: 800,
    } });
    const offload = () => commitVisibleImageOffload({ session, archive, plan: planVisibleImageOffload(session, { force: true }) });
    const before = imageFirst ? await offload() : null;
    const maskSeq = session.surface.nodes.at(-1);
    const plan = planObservationMask(session, computeMeasurement(session), 0, { compactionId: 'text', onlySeqs: new Set([maskSeq]) });
    assert.ok(await commitObservationMask({ session, archive, plan }));
    const image = imageFirst ? before : await offload();
    assert.equal(image.mode, 'tool-result-image-stub');
    for (let i = 0; i < 2050; i++) session.append('request/context', {});
    const fork = createSession(session.snapshotEvents(), { id: 'child', header: { parentSession: session.id } });
    assert.deepEqual(await readAllowedIds(fork), ['text', image.compactionId]);
    const read = args => tools.runTool('history_read', archive, args, { session: fork });
    assert.match(await read({ compactionId: 'text', seq: maskSeq }), /exact evidence/);
    const raw = await read({ compactionId: image.compactionId, attachmentId, rawBase64: true });
    assert.equal(JSON.parse(raw).base64, bytes.toString('base64'));
  });
}

await runCheck('P1-2 placeholder requires a live source image, matching seq and a companion image claim', async () => {
  const marker = '[Image omitted for summary (seq=4)]';
  const owner = 'weave-img-offload-test';
  for (const [block, text, cid] of [
    [{ type: 'image' }, 'trimmed', owner],
    [{ type: 'image' }, marker + '\n' + formatShortMissingFilesStubSuffix([{}]), owner],
    [{ type: 'image' }, marker, 'unrelated'],
    [{ type: 'image' }, marker.replace('4', '42'), owner],
    [{ type: 'image', offloaded: true }, marker, owner],
    [{ type: 'text', text: 'raw' }, marker, owner],
    [{ type: 'image' }, marker, undefined],
  ]) {
    const session = createToolSession(['raw']);
    session.eventAt(4).data.message.content[0] = block;
    const replacement = applyLegacyRewrite(session, [text], cid);
    if (!cid) replacement.data.message.source.archive = { compactionId: owner };
    assert.deepEqual(await readAllowedIds(session), []);
  }
});

await runCheck('P2-01 missing, shifted, conflicting and non-tool provenance', async () => {
  const shifted = createToolSession(foreign);
  applyLegacyRewrite(shifted, [first, ...foreign]);
  assert.deepEqual(await readAllowedIds(shifted), ['first']);
  applyLegacyRewrite(shifted, [first]);
  applyLegacyRewrite(shifted, [second, ...foreign]);
  assert.deepEqual(await readAllowedIds(shifted), ['first', 'second']);
  for (const damage of [
    event => { delete event.sourceEventSeqs; },
    event => { event.sourceEventSeqs = [4, 3]; },
    event => { event.sourceEventSeqs = [3]; event.surfaceOp.startSeq = event.surfaceOp.endSeq = 3; },
    event => { event.surfaceOp.endSeq++; },
    event => { event.data.message.toolCallId = 'other'; },
    event => { event.data.message.id = 'other'; },
    event => { event.data.turn++; },
    event => {
      event.data.message.source.archive = { compactionId: 'one' };
      event.data.source = { archive: { compactionId: 'two' } };
    },
    (_, session) => { session.eventAt(5).data.shadowedSeqs = [3]; },
    (_, session) => { delete session.eventAt(4).data.message.content; },
  ]) {
    const session = createToolSession(['raw']);
    const event = applyLegacyRewrite(session, [first]);
    damage(event, session);
    applyLegacyRewrite(session, [second]);
    assert.deepEqual(await readAllowedIds(session), [], String(damage));
  }
});

await runCheck('ordinary search previews use the character budget and shrink the source without the attachment cap', () => {
  const text = Array.from({ length: 160 }, (_, i) => 'src/components/example.ts:' + i + ':matching record').join('\n');
  const options = { headChars: 350, tailChars: 350, toolName: 'rg' };
  const preview = buildToolPreview(text, options);
  assert.ok(preview.keptChars <= options.headChars + options.tailChars);
  assert.ok(Buffer.byteLength(preview.middle) > MAX_MASK_STUB_TEXT_BYTES);
  const session = createToolSession([text]);
  const plan = planObservationMask(session, computeMeasurement(session), 0, { ...options, onlySeqs: new Set([4]), compactionId: 'search' });
  const stub = plan.targets[0].nextContent[0].text;
  assert.ok(stub.includes(preview.middle));
  assert.ok(Buffer.byteLength(stub) < Buffer.byteLength(text));
});

// M2-B. A synthetic clock measures the cooperative cutoff independently of CPU load.
await runCheck('preview work shares one 40 ms deadline', () => {
  const inputs = ['\x1b[32mprogress\rOK\x1b[0m\n'.repeat(3000), 'heartbeat\n'.repeat(2500),
    'src/project/file.ts:18:result\n'.repeat(2100), JSON.stringify(Array(2000).fill({ id: 3 }))];
  const options = { headChars: 180, tailChars: 180 };
  for (const text of inputs) {
    const preview = buildToolPreview(text, options);
    assert.ok(preview && preview.keptChars <= 360);
    assert.equal(codePointLength(preview.head + preview.middle + preview.tail), preview.keptChars);
    const clock = globalThis.performance;
    let now = -10;
    try {
      globalThis.performance = { now() { now += 10; return now; } };
      assert.equal(buildToolPreview(text, options), null);
      assert.ok(now <= 70, 'stop after the first expired extraction');
    } finally {
      globalThis.performance = clock;
    }
  }
});

await runCheck('persisted output normalizes only the fresh tail and keeps the physical archive', async root => {
  const text = '\x1b[36m0%\rready\x1b[0m\n'.repeat(2400);
  const session = createToolSession([text]);
  const prefix = [...session.surface.nodes];
  session.append('assistant/message', { message: { role: 'assistant', content: [] } }, { surfaceOp: 'append' });
  assert.equal(planPersistedOutput(session, { compactionId: 'past' }), null);
  const tail = session.append('tool/result', structuredClone(session.eventAt(prefix.at(-1)).data), { surfaceOp: 'append' });
  const compactionId = 'tail';
  const plan = planPersistedOutput(session, { compactionId });
  assert.deepEqual(plan.targets.map(item => item.seq), [tail.seq]);
  const stub = plan.targets[0].nextContent[0].text;
  assert.match(stub, /ready \(×2400\)/);
  const archive = new CompactionArchive({ root });
  assert.ok(await commitPersistedOutput({ session, plan, archive }));
  assert.deepEqual(session.surface.nodes.slice(0, prefix.length), prefix);
  assert.equal((await archive.readSpan(session.id, compactionId)).entries[0].text, text);
});

// M2-C. Set the ordinary hot tail to zero so it cannot hide a missed batch boundary.
function computeSweep(session, totalTokens) {
  return estimateStage1Sweep({ session, measurement: { ...computeMeasurement(session), totalTokens },
    // A calls-only log has no assistant surface pair for the range planner.
    policy: { microcompactKeepRecentTools: 0, observationMaskingEnabled: false },
    spec: { thresholdTokens: 80000, messageBudgetTokens: 100000 } });
}

await runCheck('#81 standalone calls, consumed batches and equality at the hard wall', () => {
  const start = { type: 'turn/start', data: { turn: 1 } };
  const batch = buildToolBatch([original, original, original]);
  for (const events of [batch, batch.slice(1), [batch[0], ...batch.slice(-3)]]) {
    const session = createSession([start, ...events]);
    assert.equal(computeSweep(session, 91999).hasCandidates, false);
    assert.equal(computeSweep(session, 92000).microPlan.targets.length, 3);
    session.append('assistant/message', buildMessage('assistant', 'Read all three.').data, { surfaceOp: 'append' });
    assert.equal(computeSweep(session, 91999).microPlan.targets.length, 3);
  }
  const serial = createSession([start, ...buildToolBatch([original])]);
  assert.equal(computeSweep(serial, 91999).microPlan.targets.length, 1);
});

await runCheck('#81 old results remain available while the next parallel batch is protected', () => {
  const start = { type: 'turn/start', data: { turn: 1 } };
  const prior = buildToolBatch([original, original]);
  const current = buildToolBatch([original, original]);
  const session = createSession([start, ...prior, ...current]);
  assert.deepEqual(computeSweep(session, 91999).microPlan.targets.map(t => t.seq), [4, 5]);
});

function restoreInterruptedBatch(retry, { prior, outputs = [original, original] } = {}) {
  const id = 'm2-recovery';
  const source = host ? host.createDetachedSession({ id }) : createSession([], { id });
  const step = { turn: 1, step: prior ? 2 : 1 };
  source.append('turn/start', { turn: 1 });
  if (prior) {
    source.append('user/message', { id: 'request', role: 'user', source: { kind: 'user', rpcId: 'request' },
      content: buildBlocks(['inspect results']) }, { surfaceOp: 'append' });
    appendToolStep(source, 1, [prior]);
    source.append('step/end', { turn: 1, step: 1 });
  }
  source.append('step/start', step);
  const calls = outputs.map((_, i) => ({ type: 'tool-call', id: 'pending-' + i, name: 'read_file', arguments: '{}' }));
  source.append('assistant/message', { ...step, stream: [], message: {
    role: 'assistant', id: 'ask', source: { kind: 'model', provider: 'local', model: 'offline' }, content: calls,
  } }, { surfaceOp: 'append' });
  const requests = calls.map(({ id, name }) => source.append('tool/call', { ...step, name, callId: id, arguments: {} }));
  for (const [i, { seq, data: { callId } }] of requests.entries()) {
    source.append('tool/result', { ...step, message: { id: 'result-' + callId, role: 'tool', toolCallId: callId,
      source: { kind: 'tool', callId }, content: buildBlocks([outputs[i]]), isError: false,
    } }, { surfaceOp: 'append', sourceEventSeqs: [seq] });
  }
  const events = source.snapshotEvents();
  const closers = host ? host.dshSession.interruptedTurnClosers(events) : [
    { type: 'step/end', data: step }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
  ];
  assert.equal(closers.at(-1).data.reason.kind, 'interrupted');
  const log = JSON.parse(JSON.stringify([...events, ...closers]));
  const restored = host ? host.restoreDetachedSession({ id, events: log, header: source.header }) : createSession(log);
  restored.append('turn/start', { turn: 2 });
  if (retry) restored.append('user/message', { id: 'retry', role: 'user', source: { kind: 'retry', rpcId: 'retry' },
    content: [] }, { surfaceOp: 'append' });
  restored.append('step/start', { turn: 2, step: 1 });
  return restored;
}

for (const retry of [false, true]) {
  await runCheck('#81 interruptedTurnClosers and restoreDetachedSession retry=' + retry, () => {
    const session = restoreInterruptedBatch(retry);
    assert.equal(computeSweep(session, 91999).deferForParallel, true);
    assert.equal(computeSweep(session, 92000).microPlan.targets.length, 2);
  });
}

const turnStart = { type: 'turn/start', data: { turn: 1 } };
const runtime = size => buildMessage('user', 'x'.repeat(size), { kind: 'runtime-context' });
await runCheck('#81 recovery crosses only one interrupted boundary and stops at new work', () => {
  const closed = { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } };
  const resumed = { type: 'turn/start', data: { turn: 2 } };
  const batch = [turnStart, ...buildToolBatch([original, original])];
  const reopened = [...batch, closed, resumed, runtime(30)];
  assert.equal(computeSweep(createSession(reopened), 91999).deferForParallel, true);
  // Even when the start of the interrupted turn is missing, keep the declaring assistant.
  const truncated = createSession([buildMessage('user', 'closed'), ...reopened.slice(1)]);
  assert.equal(getProtectedParallelStartIndex(truncated, { totalTokens: 91999 },
    { thresholdTokens: 80000, messageBudgetTokens: 100000 }), 1);
  for (const events of [
    [...batch, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }, resumed],
    [...batch, buildMessage('assistant', 'consumed'), closed, resumed],
    [...reopened, buildMessage('user', 'new work')],
    [...reopened, buildMessage('assistant', 'consumed')],
    [...reopened, ...buildToolBatch(['small'], 2)],
    [...reopened, { type: 'turn/end', data: { turn: 2, reason: { kind: 'interrupted' } } },
      { type: 'turn/start', data: { turn: 3 } }],
  ]) assert.equal(computeSweep(createSession(events), 91999).deferForParallel, false);
});

async function runPressureCheck(root, session) {
  const harness = createHarness(root, session, { window: 64000, config: { microcompactKeepRecentTools: 0 } });
  try {
    const { spec, measurement } = await resolveBudget(harness);
    const sweep = estimateStage1Sweep({ session, measurement, spec, policy: spec.policy, retainTokens: spec.retainTokens });
    assert.ok(measurement.totalTokens >= spec.thresholdTokens, String(measurement.totalTokens));
    const live = [...session.surface.nodes];
    const result = await harness.engine.compactIfNeeded(harness.agent, 'pressure', new AbortController().signal);
    const replaced = live.filter(seq => !session.surface.nodes.includes(seq));
    const selected = new Set([sweep.microPlan, sweep.maskPlan].flatMap(plan => plan?.targets.map(t => t.seq) ?? []));
    assert.deepEqual(new Set(replaced), selected);
    assert.equal(harness.calls.length, 0);
    return { result, sweep, replaced, before: measurement.totalTokens, after: computeMeasurement(session).totalTokens };
  } finally {
    harness.engine.dispose();
  }
}

function createParallelTailSession(mode) {
  const historyChars = mode === 'partial' ? 3250 : mode === 'runtime-context' ? 12000 : 18058;
  const history = Array.from({ length: 10 }, (_, i) => [
    { type: 'turn/start', data: { turn: i + 1 } }, buildMessage('user', 'Inspect logs ' + i),
    buildMessage('assistant', 'x'.repeat(historyChars)),
    { type: 'turn/end', data: { turn: i + 1, reason: { kind: 'completed' } } },
  ]).flat();
  if (mode === 'context-overflow') history.splice(2, 0, ...buildToolBatch(['a'.repeat(12000)], 1));
  history.push({ type: 'turn/start', data: { turn: 11 } });
  if (mode === 'partial') history.push(runtime(168000));
  return createSession([...history, ...buildToolBatch(['hello', 'world'], 11)]);
}

const continuationNotes = '## Goal\nInspect logs.\n## State\nEarlier evidence archived.\n## Next\nContinue review.\n## Uncertain\nPending verification.';

for (const kind of ['interrupted', 'error', 'aborted']) {
  await runCheck('#81 resume skips maintenance across ' + kind + ' until genuine conversation progress', () => {
    const initial = [turnStart, ...buildToolBatch([original, original])];
    const closer = { type: 'turn/end', data: { turn: 1, reason: { kind } } };
    const resumed = { type: 'turn/start', data: { turn: 2 } };
    const meta = types => types.map(type => ({ type, data: {} }));
    const between = meta(['session/end-seed', 'model/selection', 'approval/policy', 'permission/preset', 'working-directory/change']);
    const maintenance = meta(['compaction/start', 'compaction/summary', 'compaction/end', 'image/offload',
      'request/header', 'request/context', 'assistant/attempt', 'llm/retry']);
    const retry = buildMessage('user', null, { kind: 'retry' });
    const protectedBatch = events => computeSweep(createSession(events), 91999).deferForParallel;
    assert.equal(protectedBatch([...initial, closer, resumed, retry]), true);
    assert.equal(protectedBatch([...initial, closer, ...between, resumed, retry]), true);
    assert.equal(protectedBatch([...initial, closer, resumed, retry, ...maintenance]), true);
    assert.equal(protectedBatch([...initial, buildMessage('assistant', 'consumed'), closer, ...between, resumed]), false);
    for (const event of [buildMessage('user', 'new request'), buildMessage('assistant', 'consumed'), turnStart]) {
      assert.equal(protectedBatch([...initial, closer, ...between, event, resumed, retry]), false);
    }
  });
}

for (const mode of ['second-pass', 'continuation', 'runtime-context']) {
  await runCheck('#81 reopened parallel turn preserves its full surface during ' + mode, async root => {
    const continuation = mode === 'continuation';
    const session = createSession(continuation ? [buildMessage('user', 'Inspect logs.'),
      buildMessage('assistant', 'evidence '.repeat(1800))] : []);
    const harness = createHarness(root, session, {
      window: 64000, config: { language: 'en', cachePreservePrefix: false, microcompactKeepRecentTools: 0 },
      respond: () => continuation ? continuationNotes : buildDraft(['Inspect the logs.', 'Results archived.', 'Review remaining items.']),
    });
    const { engine, agent, calls } = harness;
    const signal = new AbortController().signal;
    let waves = 0;
    const runWaves = engine._runContinuationWaves.bind(engine);
    engine._runContinuationWaves = args => { waves++; return runWaves(args); };
    try {
      if (continuation) await engine.compactNow(agent, signal, undefined, true);
      calls.length = 0;
      const history = createParallelTailSession(mode === 'second-pass' ? 'partial' : mode).snapshotEvents();
      const resumedAt = history.findLastIndex(event => event.type === 'turn/start');
      applyEvents(session, history.slice(0, resumedAt));
      const prefix = [...session.surface.nodes];
      applyEvents(session, [history[resumedAt], buildMessage('user', 'Read both files.'), ...history.slice(resumedAt + 1),
        { type: 'turn/end', data: { turn: 11, reason: { kind: 'interrupted' } } },
        { type: 'turn/start', data: { turn: 12 } }, buildMessage('user', null, { kind: 'retry' }),
        { type: 'step/start', data: { turn: 12, step: 1 } }]);
      if (mode === 'runtime-context') applyEvents(session, [runtime(60000)]);
      const pending = session.surface.nodes.slice(prefix.length);
      const { spec, measurement } = await resolveBudget(harness);
      const sweep = estimateStage1Sweep({ session, measurement, spec, policy: spec.policy, retainTokens: spec.retainTokens });
      assert.ok(measurement.totalTokens >= spec.thresholdTokens && measurement.totalTokens < sweep.hardWallTokens);
      const result = await engine.compactIfNeeded(agent, 'pressure', signal);
      assert.equal(waves, 0);
      assert.ok(result?.afterTokens < measurement.totalTokens && calls.length > 0);
      assert.deepEqual(session.surface.nodes.slice(-pending.length), pending);
      assert.equal(getProtectedParallelStartIndex(session, computeMeasurement(session), spec), session.surface.nodes.length - pending.length);
      if (mode === 'second-pass') assert.ok(result.afterTokens >= spec.thresholdTokens);
      if (mode === 'runtime-context') assert.ok(prefix.every(seq => !session.surface.nodes.includes(seq)));
      if (continuation) assert.equal(session.eventAt(result.replacementSeq).data.source.continuation.version, 1);
    } finally {
      engine.dispose();
    }
  });
}

for (const mode of ['summary', 'session-memory', 'partial', 'context-overflow']) {
  await runCheck('#81 closed history remains eligible for ' + mode + ' with a tiny pending batch', async root => {
    const overflow = mode === 'context-overflow';
    const session = createParallelTailSession(mode);
    const pending = session.surface.nodes.slice(-3);
    const harness = createHarness(root, session, {
      window: 64000, config: { language: 'en', microcompactKeepRecentTools: 0, sessionMemoryEnabled: true },
      respond: () => buildDraft(['Inspect the logs.', 'Results archived.', 'Review remaining items.']),
    });
    const { engine, agent, calls } = harness;
    try {
      const { spec, measurement } = await resolveBudget(harness);
      const sweep = estimateStage1Sweep({ session, measurement, spec, policy: spec.policy, retainTokens: spec.retainTokens });
      assert.ok(measurement.totalTokens > spec.thresholdTokens && measurement.totalTokens < sweep.hardWallTokens);
      assert.equal(sweep.deferForParallel, true);
      if (mode === 'session-memory') {
        const job = await engine.sessionMemory.maybeSchedule({ session, agent, measurement, policy: spec.policy, triggerSource: 'idle' });
        assert.ok(job.scheduled && (await job.promise).ok);
        assert.equal(calls.length, 1);
      }
      const result = await engine.compactIfNeeded(agent, overflow ? mode : 'pressure', new AbortController().signal);
      assert.ok(result?.afterTokens < measurement.totalTokens);
      assert.equal(result.afterTokens >= spec.thresholdTokens, mode === 'partial');
      assert.equal(result.stagePath, mode === 'session-memory' ? 's2-session-memory-reuse' : 's2-llm');
      assert.deepEqual(session.surface.nodes.slice(-3), pending);
      assert.equal(calls.length, 1);
      if (overflow) {
        const prune = session.snapshotEvents().find(event => event.type === 'compaction/prune');
        assert.deepEqual(prune?.data.shadowedSeqs, [4]);
      }
    } finally {
      engine.dispose();
    }
  });
}

await runCheck('#81 cached continuation keeps its checkpoint when pending results exceed the retained tail', async root => {
  const session = createSession([buildMessage('user', 'Inspect logs.'), buildMessage('assistant', 'evidence '.repeat(1800))]);
  const harness = createHarness(root, session, {
    window: 64000, config: { language: 'en', cachePreservePrefix: true, microcompactKeepRecentTools: 0 },
    respond: () => continuationNotes,
  });
  const { engine, agent } = harness;
  const signal = new AbortController().signal;
  try {
    const { replacementSeq: ckptSeq } = await engine.compactNow(agent, signal, undefined, true);
    assert.equal(session.eventAt(ckptSeq).data.source.continuation.version, 1);
    for (let turn = 1; turn <= 6; turn++) {
      applyEvents(session, [{ type: 'turn/start', data: { turn } }, buildMessage('user', 'Inspect logs ' + turn),
        buildMessage('assistant', 'x'.repeat(18000)), { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } }]);
    }
    const closed = session.surface.nodes.slice(1);
    applyEvents(session, [{ type: 'turn/start', data: { turn: 7 } }, buildMessage('user', 'Read both files.'),
      ...buildToolBatch(['a'.repeat(33600), 'b'.repeat(33600)], 7)]);
    const open = session.surface.nodes.slice(1 + closed.length);
    const { spec, measurement } = await resolveBudget(harness);
    const sweep = estimateStage1Sweep({ session, measurement, spec, policy: spec.policy, retainTokens: spec.retainTokens });
    assert.ok(measurement.totalTokens >= spec.thresholdTokens && measurement.totalTokens < sweep.hardWallTokens);
    assert.ok(open.slice(-2).reduce((sum, seq) => sum + measurement.pricedBySeq.get(seq), 0) > spec.retainTokens);
    const result = await engine.compactIfNeeded(agent, 'pressure', signal);
    assert.equal(session.surface.nodes[0], ckptSeq);
    assert.deepEqual(session.surface.nodes.slice(-open.length), open);
    assert.ok(result.afterTokens < measurement.totalTokens);
    assert.ok(result.shadowedSeqs.length > 0);
    assert.deepEqual(result.shadowedSeqs, closed.filter(seq => !session.surface.nodes.includes(seq)));
  } finally {
    engine.dispose();
  }
});

for (const mode of ['complete', 'retry', 'partial', 'short', 'large', 'retry-prefix', 'exhausted', 'not-smaller']) {
  await runCheck('#81 existing continuation respects the parallel boundary: ' + mode, async root => {
    const session = createSession([buildMessage('user', 'Inspect logs.'), buildMessage('assistant', 'evidence '.repeat(1800))]);
    const harness = createHarness(root, session, {
      window: 64000, config: { language: 'en', microcompactKeepRecentTools: 0 }, respond: () => continuationNotes,
    });
    const { engine, agent, calls } = harness;
    try {
      const checkpoint = await engine.compactNow(agent, new AbortController().signal, undefined, true);
      assert.equal(session.eventAt(checkpoint.replacementSeq).data.source.continuation.version, 1);
      assert.ok(!engine.sessionState.read(session.id).continuationPending);
      calls.length = 0;
      const batch = parallelCases.find(input => input.mode === mode);
      applyEvents(session, batch?.events ?? createParallelTailSession(mode === 'short' ? 'partial' : 'summary').snapshotEvents());
      const before = [...session.surface.nodes];
      const turn = session.snapshotEvents().findLast(event => event.type === 'turn/start');
      const open = before.filter(seq => seq > turn.seq);
      const { spec, measurement } = await resolveBudget(harness);
      const sweep = estimateStage1Sweep({ session, measurement, spec, policy: spec.policy, retainTokens: spec.retainTokens });
      assert.ok(measurement.totalTokens >= spec.thresholdTokens && measurement.totalTokens < sweep.hardWallTokens);

      // Force the cached range to fail preflight so the second selection must also respect the boundary.
      let estimates = 0;
      if (mode === 'retry-prefix' || mode === 'exhausted') {
        const estimate = engine._estimateCheckpointTokens.bind(engine);
        engine._estimateCheckpointTokens = blocks =>
          ++estimates === 1 || mode === 'exhausted' ? Number.MAX_SAFE_INTEGER : estimate(blocks);
      }
      if (mode === 'not-smaller') {
        engine._compactRegionCore = async () => {
          const error = Object.assign(new Error('checkpoint overhead'), { code: 'CONTINUATION_NOT_SMALLER' });
          engine._recordFailure(agent, session, error);
          throw error;
        };
      }
      const result = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
      assert.deepEqual(session.surface.nodes.slice(-open.length), open);
      assert.equal(engine.sessionState.read(session.id).failures, 0);
      if (mode === 'large' || mode === 'retry-prefix') {
        assert.ok(calls.length > 0 && result.afterTokens < measurement.totalTokens);
        const replaced = session.eventAt(result.replacementSeq).sourceEventSeqs;
        assert.ok(replaced.every(seq => !open.includes(seq)));
        if (mode === 'retry-prefix') assert.ok(estimates >= 2 && replaced.includes(checkpoint.replacementSeq));
      } else {
        assert.deepEqual(session.surface.nodes, before);
        assert.equal(calls.length, 0);
        if (mode === 'exhausted') assert.ok(estimates >= 2);
        if (mode === 'not-smaller') assert.equal(result?.reasonCode, 'CONTINUATION_NOT_SMALLER');
        else assert.equal(result, null);
        assert.ok(!engine.sessionState.read(session.id).continuationPending);
      }
    } finally {
      engine.dispose();
    }
  });
}

for (const [providerError, reasonCode] of [
  [false, 'CONTINUATION_NOT_SMALLER'], [true, null],
  [true, 'CONTINUATION_NOT_SMALLER'], [true, 'CONTINUATION_TOO_LARGE'],
]) {
  await runCheck('#81 frozen prefix, initial auth failure=' + providerError + ', outcome=' + reasonCode, async root => {
    const tooLarge = reasonCode === 'CONTINUATION_TOO_LARGE';
    const session = createSession([buildMessage('user', 'Inspect logs.'), buildMessage('assistant', 'evidence '.repeat(1800))]);
    let frozen;
    const { engine, agent, calls } = createHarness(root, session, {
      window: 64000, config: { language: 'en' },
      respond(request, attempt) {
        if (seeding) return continuationNotes;
        frozen = engine.sessionState.read(session.id).continuationPending;
        if (providerError && attempt === 1) throw Object.assign(new Error('Provider authentication refused'), { code: 'PROVIDER_AUTH' });
        return continuationNotes + 'x'.repeat(1200);
      },
    });
    let seeding = true;
    try {
      await engine.compactNow(agent, new AbortController().signal, undefined, true);
      calls.length = 0;
      seeding = false;
      applyEvents(session, [turnStart, buildMessage('user', 'Continue.'), buildMessage('assistant', tooLarge ? 'x'.repeat(16000) : 'Done.'),
        { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]);
      const prefix = [...session.surface.nodes];
      applyEvents(session, [{ type: 'turn/start', data: { turn: 2 } }, ...buildToolBatch(['hello', 'world'], 2)]);
      const before = [...session.surface.nodes];
      const meter = engine.ctx.tokenMeter;
      meter.measure = s => {
        const { nodes } = computeMeasurement(s);
        if (tooLarge) nodes.find(node => node.seq === prefix.at(-1)).tokens = 43000;
        return { nodes, totalTokens: 45000, baseline: { kind: 'usage', coveredThroughSeq: prefix.at(-1) } };
      };
      if (tooLarge) {
        // Price the final archive metadata at the frozen limit, after the working notes have passed validation.
        const span = '(seq ' + prefix[0] + '-' + prefix.at(-1) + ')';
        const estimate = meter.estimateMessage;
        meter.estimateMessage = message => blocksToText(message.content).includes(span) ? frozen.budgetTokens : estimate(message);
      }
      const run = () => engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
      if (providerError) {
        await assert.rejects(run(), error => error.cause?.code === 'PROVIDER_AUTH');
        const state = engine.sessionState.read(session.id);
        assert.equal(state.failures, 1);
        assert.ok(frozen?.progressKey);
        assert.equal(state.continuationPending?.progressKey, frozen.progressKey);
        assert.equal(state.resumableCompaction?.status, 'paused_failure');
        assert.equal(state.stopped, true);
        assert.deepEqual(frozen.seqs, prefix);
        assert.deepEqual(session.surface.nodes, before);
        assert.equal(calls.length, 1);
        await assert.rejects(
          run(),
          error => error?.code === 'COMPACTION_AUTOMATIC_BLOCKED' && error?.failureCode === 'COMPACTION_STOPPED',
        );
        assert.equal(calls.length, 1);
        assert.deepEqual(engine.sessionState.read(session.id).continuationPending, frozen);
        // Simulate a true crash orphan (no resumableCompaction, breaker reset with failure count retained).
        clearResumableCompaction(engine.sessionState, session.id);
        engine.sessionState.update(session.id, current => ({ ...current, stopped: false }));
        engine._stopped.delete(engine._keyOf(session));
        engine._stopped.delete(session.id);
        assert.equal(await run(), null, 'a bare frozen prefix requires confirmation');
        assert.equal(calls.length, 1);
        assert.deepEqual(engine.sessionState.read(session.id).continuationPending, frozen);
        if (!reasonCode) return;
        writeResumableCompaction(engine.sessionState, session.id, {
          jobId: 'prefix-retry', trigger: 'pressure', status: 'interrupted', remainingSeqs: frozen.seqs,
        });
      }
      const pending = frozen;
      const failedCalls = Number(providerError);
      for (let pass = failedCalls; pass < 4; pass++) {
        const result = await run();
        assert.ok(frozen?.progressKey);
        assert.deepEqual(frozen.seqs, prefix);
        assert.equal(result?.deferred, true);
        if (pending) assert.equal(frozen.id, pending.id);
        assert.equal(result.reasonCode, reasonCode);
        assert.equal(Boolean(result.reusedCooldown), pass > failedCalls);
        assert.deepEqual(engine._deferredCompactions.get(session.id).shadowedSeqs, prefix);
        assert.equal(calls.length, failedCalls + 1);
        assert.deepEqual(session.surface.nodes, before);
        const state = engine.sessionState.read(session.id);
        assert.ok(!state.continuationPending);
        assert.equal(state.failures, failedCalls);
        assert.equal(state.stopped, false);
      }
    } finally {
      engine.dispose();
    }
  });
}

for (const [mode, fault] of [['first'], ['committed'], ['too-large'], ['provider'],
  ['first', 'throw'], ['first', 'null'], ['committed', 'throw'], ['committed', 'null']]) {
  await runCheck('#81 closed prefix failure keeps the open batch: ' + mode + ' / ' + (fault ?? 'priced'), async root => {
    const session = createParallelTailSession('partial');
    const before = [...session.surface.nodes];
    const { engine, agent } = createHarness(root, session, {
      window: 64000, config: { language: 'en', summaryConcurrency: 1 },
      respond() {
        if (mode === 'provider') throw Object.assign(new Error('Provider authentication refused'), { code: 'PROVIDER_AUTH' });
        return buildDraft(['Inspect the logs.', 'Results archived.', 'Review remaining items.']);
      },
    });
    let waves = 0;
    let attempts = 0;
    let rechecks = 0;
    engine._runContinuationWaves = async () => { waves++; return { entered: false, results: [] }; };
    const compact = engine._compactRegionCore.bind(engine);
    engine._compactRegionCore = async (start, end, ...args) => {
      attempts++;
      if (mode === 'provider') return compact(start, end, ...args);
      // Commit three closed turns through the real writer and leave more than one chunk's worth of work.
      if (mode === 'committed' && attempts === 1) return compact(start, before[5], ...args);
      if (fault) {
        // The span first checks its own exit condition. Fail only the subsequent escalation check.
        const meter = engine.ctx.tokenMeter;
        const measure = meter.measure;
        meter.measure = s => {
          if (++rechecks === 1) return measure(s);
          meter.measure = measure;
          if (fault === 'throw') throw new Error('meter unavailable');
          return null;
        };
      }
      const code = mode === 'too-large' ? 'SUMMARY_GROUP_TOO_LARGE' : 'SUMMARY_NOT_SMALLER';
      throw Object.assign(new Error(code), { code, _deferredFailureRecord: true });
    };
    const run = () => engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
    try {
      if (mode === 'provider') await assert.rejects(run(), error => error.cause?.code === 'PROVIDER_AUTH');
      else {
        const result = await run();
        if (mode === 'first') {
          assert.equal(result?.reasonCode, 'SUMMARY_NOT_SMALLER');
          assert.equal((await run())?.identity, result.identity);
        }
        if (mode === 'committed') assert.deepEqual(session.surface.nodes, [result.replacementSeq, ...before.slice(6)]);
        if (mode === 'too-large') assert.equal(result, null);
      }
      if (fault) assert.equal(rechecks, 2);
      assert.equal(waves, 0);
      assert.equal(attempts, mode === 'committed' ? 2 : 1);
      if (mode !== 'committed') assert.deepEqual(session.surface.nodes, before);
      const state = engine.sessionState.read(session.id);
      assert.equal(state.failures, mode === 'provider' ? 1 : 0);
      assert.ok(!state.resumableCompaction && !state.continuationPending);
    } finally {
      engine.dispose();
    }
  });
}

await runCheck('#81 interrupted batch stays protected across pressure maintenance passes', async root => {
  const session = restoreInterruptedBatch(true, { prior: 'a'.repeat(48000), outputs: Array(4).fill('b'.repeat(33000)) });
  const { before, after, sweep, replaced, result } = await runPressureCheck(root, session);
  assert.ok(before < sweep.hardWallTokens && after > sweep.watermarks.lowWatermark);
  assert.deepEqual(replaced, [5]);
  assert.deepEqual(result.maskedSeqs, [5]);
  assert.ok([13, 14, 15, 16].every(seq => session.surface.nodes.includes(seq)));
});

await runCheck('#81 partial persisted output keeps the live siblings until consumption', async root => {
  const batch = buildToolBatch([original, original]);
  for (const event of batch.slice(-2)) event.data.message.content.push(...buildBlocks(['y'.repeat(8000)]));
  const session = createSession([turnStart, runtime(164000), ...batch]);
  const plan = planPersistedOutput(session, { compactionId: 'partial', thresholdChars: 20000, explicitThreshold: true });
  assert.equal(plan.targets.length, 2);
  assert.ok(await commitPersistedOutput({ session, plan, archive: new CompactionArchive({ root }) }));
  const live = session.surface.nodes.slice(-2);
  assert.ok(live.every(seq => session.eventAt(seq).data.message.content[1].text.length === 8000));
  const { result, sweep, replaced } = await runPressureCheck(root, session);
  assert.equal(sweep.deferForParallel, true);
  assert.deepEqual(replaced, []);
  assert.equal(result, null);
  session.append('assistant/message', buildMessage('assistant', 'consumed').data, { surfaceOp: 'append' });
  assert.deepEqual(computeSweep(session, 91999).microPlan.targets.map(t => t.seq), live);
});

await runCheck('#81 hard wall returns the committed mask above exit and below wall', async root => {
  const session = createSession([turnStart, runtime(168000), ...buildToolBatch(['a'.repeat(26000), 'b'.repeat(26000)])]);
  const { result, before, after, sweep, replaced } = await runPressureCheck(root, session);
  assert.ok(before >= sweep.hardWallTokens && after < sweep.hardWallTokens && after > sweep.watermarks.exitCeiling);
  assert.equal(result?.stagePath, 's1-mask');
  assert.deepEqual(result.maskedSeqs, replaced);
  assert.equal(result.beforeTokens, before);
  assert.equal(result.afterTokens, after);
  assert.equal(result.summaryInputMode, 'none');
});

await runCheck('#81 insufficient history plus pending tools exposes no deferred targets', async root => {
  const session = createSession([...buildToolBatch(['old'.repeat(2000)], 0), buildMessage('assistant', 'consumed'),
    turnStart, runtime(164000), ...buildToolBatch(['a'.repeat(9000), 'b'.repeat(9000)])]);
  const { sweep, result, replaced } = await runPressureCheck(root, session);
  assert.equal(sweep.deferForParallel, true);
  assert.equal(sweep.hasCandidates, false);
  assert.equal(sweep.microPlan, null);
  assert.equal(sweep.maskPlan, null);
  assert.deepEqual(replaced, []);
  assert.equal(result, null);
});

console.log(JSON.stringify({ results }, null, 2));
if (results.some(result => !result.pass)) process.exitCode = 1;
