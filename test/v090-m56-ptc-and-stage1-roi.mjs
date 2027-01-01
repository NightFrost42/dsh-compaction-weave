// PTC schema and dispatch regressions plus pressure admission and JIT reuse.
// The offline harness runs the production planner, archive, and checkpoint commit.
// DSH_TEST_NODE_MODULES additionally exercises the host registry and native log.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtempDisposable, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readAttachmentPage } from '../lib/attachments.js';
import { estimateOpenTurnCheckpointMargin } from '../lib/cache-policy.js';
import { collectActiveWorkspaceFiles } from '../lib/file-reinject.js';
import { CompactionArchive, HISTORY_TOOLS } from '../lib/history.js';
import { estimateStage1Sweep, inspectCheckpointOnlyPrefix, isTinyParallelPrefix, resolveProtectedParallelBoundary } from '../lib/microcompact.js';
import { commitObservationMask, planObservationMask } from '../lib/observation-mask.js';
import { withStageTraceContext } from '../lib/stage-trace.js';
import { __test as history, registerHistoryTools } from '../lib/tools.js';
import { loadDshSessionCompat } from './helpers/dsh-session-compat.mjs';
import { readPrivateExports } from './m0-bench/private-exports.mjs';
import {
  applyEvents, buildDraft, buildMessage, buildToolBatch, computeMeasurement, createHarness, createSession, resolveBudget,
} from './m0-bench/session.mjs';

const results = [];
async function test(name, verify) {
  try {
    await using scratch = await mkdtempDisposable(join(tmpdir(), 'm56-'));
    await verify(scratch.path);
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack });
    process.exitCode = 1;
  }
}

const supportedKeywords = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
]);

function assertPtcSchema(schema) {
  for (const key of Object.keys(schema)) assert.ok(supportedKeywords.has(key), key);
  for (const property of Object.values(schema.properties ?? {})) assertPtcSchema(property);
  for (const branch of schema.oneOf ?? []) assertPtcSchema(branch);
  if (schema.items) assertPtcSchema(schema.items);
}

await test('history schemas use only PTC keywords, including array items', () => {
  assert.deepEqual(HISTORY_TOOLS.map(t => t.name), ['history_list', 'history_read', 'history_search']);
  for (const { parameters } of HISTORY_TOOLS) {
    assertPtcSchema(parameters);
    assert.equal(parameters.type, 'object');
    assert.equal(parameters.additionalProperties, false);
  }
  const [, read, search] = HISTORY_TOOLS.map(t => t.parameters.properties);
  assert.deepEqual(read.seqs.items, { type: 'integer' });
  assert.deepEqual(search.queries.items, { type: 'string' });
  assert.deepEqual(search.order.enum, ['relevance', 'chronological']);
});

await test('history runtime keeps sequence, line, pattern, byte and character limits', async root => {
  const entry = { seq: 0, type: 'user/message', text: 'x'.repeat(30000) };
  const store = { readSpan: () => ({ ok: true, entries: [entry] }) };
  const read = args => history.runTool('history_read', store, { compactionId: 'span', ...args }, { session: { id: 's' } });
  for (const seq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.match(await read({ seq }), /non-negative safe integer/);
    assert.match(await read({ seqs: [seq] }), /non-negative safe integers/);
  }
  assert.match(await read({ seqs: Array.from({ length: 9 }, (_, i) => i) }), /at most 8/);
  for (const key of ['lineStart', 'lineEnd']) {
    assert.match(await read({ seq: 0, [key]: -1 }), /positive safe integer/);
    assert.match(await read({ seq: 0, [key]: 0.5 }), /positive safe integer/);
  }
  assert.match(await read({ seq: 0, lineStart: 0, lineEnd: 0 }), /# span seq 0 \(1 of 1 entries/);
  assert.match(await read({ seq: 0, pattern: 'x'.repeat(201) }), /200 characters/);
  assert.match(await read({ seq: 0, pattern: 'x'.repeat(200) }), /hits=1/);
  for (const [charLimit, expected] of [[0, 1], [24001, 24000]]) {
    const page = JSON.parse(await read({ seq: 0, raw: true, charOffset: -1, charLimit }));
    assert.equal(page.charOffset, 0);
    assert.equal(page.jsonChunk.length, expected);
  }
  const ref = { attachmentId: 'sha256:' + '0'.repeat(64), bytes: 40000 };
  for (const [offset, limit] of [[-1, 1], [0, 0], [0, 32769]]) {
    await assert.rejects(readAttachmentPage(root, ref, offset, limit), /invalid attachment byte page/);
  }
});

await test('history query counts and numeric bounds remain enforced', async () => {
  const exec = { session: { id: 's' } };
  for (const n of [0, 1, 6, 7]) {
    const queries = Array.from({ length: n }, (_, i) => String(i));
    assert.equal(history.normalizeSearchQueryArgs({ queries }).ok, n === 1 || n === 6);
  }
  const spans = Array.from({ length: 105 }, (_, i) => ({ compactionId: 's' + i }));
  for (const [limit, count, contextChars] of [[1, 1, 120], [1201, 100, 1200]]) {
    const list = await history.runTool('history_list', { listSpans: () => spans }, { limit }, exec);
    assert.equal(list.split('\n').length, count);
    let options;
    const store = { searchBatch(_id, _queries, opts) { options = opts; return []; } };
    await history.runTool('history_search', store, { query: 'x', limit, contextChars: limit }, exec);
    assert.equal(options.limit, count);
    assert.equal(options.contextChars, contextChars);
  }
  const listDefault = await history.runTool('history_list', { listSpans: () => spans }, { limit: 0 }, exec);
  assert.equal(listDefault.split('\n').length, 20);
  let zeroOpts;
  await history.runTool(
    'history_search',
    { searchBatch(_id, _queries, opts) { zeroOpts = opts; return []; } },
    { query: 'x', limit: 0, contextChars: 0 },
    exec,
  );
  assert.equal(zeroOpts.limit, 20);
  assert.equal(zeroOpts.contextChars, undefined);
  assert.match(
    await history.runTool('history_list', { listSpans: () => spans }, { limit: -1 }, exec),
    /positive safe integer.*Example: history_list\(/,
  );
  assert.match(
    await history.runTool('history_search', { searchBatch: () => [] }, { query: 'x', contextChars: -1 }, exec),
    /positive safe integer.*Example: history_search\(/,
  );
});

const modules = process.env.DSH_TEST_NODE_MODULES;
const host = modules ? await loadDshSessionCompat(modules) : null;
const hostPackage = name => join(modules, '@deepseek-ai', name);
const loadHost = name => import(pathToFileURL(join(hostPackage(name), 'lib/index.js')));
const hostVersion = host ? JSON.parse(await readFile(join(hostPackage('dsh-tools'), 'package.json'))).version : null;

function isAtLeast030Rc4(version) {
  if (typeof version !== 'string') return false;
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?/.exec(version.trim());
  if (!m) return false;
  const [, majS, minS, patS, preTag, preNumS] = m;
  const maj = Number(majS);
  const min = Number(minS);
  const pat = Number(patS);
  if (maj !== 0) return maj > 0;
  if (min !== 3) return min > 3;
  if (pat !== 0) return pat > 0;
  if (!preTag) return true;
  if (preTag !== 'rc') return false;
  return Number(preNumS) >= 4;
}

if (host) await test('DSH ' + hostVersion + ' ToolsService registration and assertObjectJsonSchema x3', async () => {
  const { Context } = await loadHost('cordis');
  const { SessionProjectionRegistry } = await loadHost('dsh-session-projection');
  const { SystemPrompt } = await loadHost('dsh-system-prompt');
  const { ToolsService, assertObjectJsonSchema } = await loadHost('dsh-tools');
  const nativeRegistryPath = join(hostPackage('dsh-tool-registry-native'), 'lib/index.js');
  const ctx = new Context();
  try {
    await host.mountSessionServices(ctx);
    for (const plugin of [SessionProjectionRegistry, SystemPrompt, ToolsService]) await ctx.plugin(plugin).await();
    if (existsSync(nativeRegistryPath)) {
      const nativeRegistry = await import(pathToFileURL(nativeRegistryPath));
      await ctx.plugin(nativeRegistry, {}).await();
    }
    assert.equal(registerHistoryTools(ctx, { archiveEnabled: true }, {}), true);
    for (const spec of HISTORY_TOOLS) {
      const registered = ctx.tools.registered ? ctx.tools.registered(spec.name) : ctx.tools.get(spec.name);
      assert.deepEqual(registered.parameters, spec.parameters);
      assertObjectJsonSchema(spec.parameters);
    }
  } finally {
    await ctx.fiber.dispose();
  }
});

const rootCallId = 'call-ptc';
const step = { turn: 1, step: 1 };
const runCode = { callId: rootCallId, name: 'run_code', arguments: JSON.stringify({ code: 'await work()' }) };
const dispatch = (name, args, fields) => ({
  type: 'tool/ptc-dispatch',
  data: { ...step, rootCallId, parentCallId: rootCallId, name, arguments: args, isError: false, ...fields },
});
const readFileEvent = (file_path, fields) => dispatch('read', { file_path }, fields);
const collect = (root, session, shadowedSeqs, options) =>
  collectActiveWorkspaceFiles({ session, shadowedSeqs, workspaceRoots: [root], ...options });
const paths = result => result.files.map(file => file.path);

function appendPtcStep(session, dispatches) {
  const assistant = session.append('assistant/message', { ...step, stream: [], message: {
    id: 'a', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' },
    content: [{ type: 'tool-call', ...runCode }],
  } }, { surfaceOp: 'append' });
  const call = session.append('tool/call', { ...step, ...runCode });
  applyEvents(session, dispatches);
  const result = session.append('tool/result', { ...step, message: {
    id: 'r', role: 'tool', toolCallId: rootCallId, source: { kind: 'tool', callId: rootCallId }, isError: false,
    content: [{ type: 'text', text: 'x'.repeat(210000) }],
  } }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] });
  return { assistant, call, result };
}

async function verifyDispatchLog(root, session) {
  const files = ['edit.md', 'write.md', 'shell.md', '读取.md'];
  for (const path of files) await writeFile(join(root, path), 'live ' + path);
  session.append('turn/start', { turn: 1 });
  session.append('step/start', step);
  const { assistant, call, result } = appendPtcStep(session, [
    dispatch('write', { file_path: 'write.md' }, { subCallId: 'write' }),
    dispatch('edit', { file_path: 'edit.md' }, { subCallId: 'edit' }),
    readFileEvent('读取.md'),
    dispatch('bash', { command: 'cat shell.md' }, { subCallId: 'shell' }),
  ]);
  session.append('step/end', step);
  const dispatchSeq = call.seq + 3;
  assert.ok(!session.surface.nodes.includes(dispatchSeq));
  for (const seq of [assistant.seq, call.seq, result.seq]) {
    assert.deepEqual(paths(collect(root, session, [seq])), files);
  }
  assert.deepEqual(paths(collect(root, session, [dispatchSeq])), ['读取.md']);
  // Repeated discovery must not promote the older read above the equally scored shell access.
  assert.deepEqual(paths(collect(root, session, [result.seq, dispatchSeq, assistant.seq, call.seq])), files);

  const plan = planObservationMask(session, computeMeasurement(session), 0, {
    compactionId: 'm56-mask', onlySeqs: new Set([result.seq]),
  });
  const archive = new CompactionArchive({ root: join(root, 'archive') });
  const masked = await commitObservationMask({ session, plan, archive });
  assert.deepEqual(masked.maskedSeqs, [result.seq]);
  assert.ok(session.surface.nodes.at(-1) > result.seq);
  assert.ok(!session.surface.nodes.includes(result.seq));
  await writeFile(join(root, 'edit.md'), 'updated after mask');
  const active = collect(root, session, session.surface.nodes);
  assert.deepEqual(paths(active), files);
  assert.equal(active.files[0].content, 'updated after mask');
}

await test('PTC discovery, write/edit ranking, deduplication and Stage 1 replacement', root =>
  verifyDispatchLog(root, createSession()));
if (isAtLeast030Rc4(hostVersion)) await test('native >=0.3.0-rc.4 non-surface dispatches survive a Stage 1 commit', root =>
  verifyDispatchLog(root, host.createDetachedSession({ id: 'm56-native' })));

await test('tool_use, first root position, unrelated results, matching result and step boundaries', async root => {
  await writeFile(join(root, 'live.md'), 'ok');
  await writeFile(join(root, 'late.md'), 'late');
  const assistant = { type: 'assistant/message', data: { message: {
    content: [{ type: 'tool_use', id: rootCallId, name: 'run_code', input: {} }],
  } } };
  const call = { type: 'tool/call', data: runCode };
  const result = id => ({ type: 'tool/result', data: { message: { toolCallId: id } } });
  for (const boundary of [result(rootCallId), { type: 'step/end' }]) {
    const session = createSession([assistant, result('other'), readFileEvent('live.md'), call, boundary, readFileEvent('late.md')]);
    assert.deepEqual(paths(collect(root, session, [3, 0])), ['live.md']);
  }
  const log = [call, undefined, readFileEvent('late.md')];
  assert.deepEqual(paths(collect(root, { eventAt: seq => log[seq] }, [0])), []);
});

await test('PTC uses workspace, symlink, error, binary, exclusion, redaction and byte guards', async root => {
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(join(root, 'outside.md'), 'outside');
  const probes = ['../outside.md', '.env', 'binary.md', 'ignored.md', 'safe.md'];
  try {
    await symlink(root, join(workspace, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    probes.push('escape/outside.md');
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
  }
  for (const file of ['.env', 'ignored.md', 'error.md', 'other.md']) await writeFile(join(workspace, file), 'blocked');
  await writeFile(join(workspace, 'binary.md'), 'a\0b');
  const secret = 'sk-' + 'a'.repeat(32);
  await writeFile(join(workspace, 'safe.md'), 'visible ' + secret);
  const session = createSession([
    { type: 'tool/call', data: runCode },
    readFileEvent('error.md', { isError: true }), readFileEvent('other.md', { rootCallId: 'other' }),
    ...probes.map(path => readFileEvent(path)),
  ]);
  const active = collect(workspace, session, [0, 1], { excludeGlobs: ['ignored.md'] });
  assert.deepEqual(paths(active), ['safe.md']);
  assert.match(active.text, /visible .*redacted/);
  assert.ok(!active.text.includes(secret));
  assert.ok(collect(workspace, session, [0], { maxBytes: 8 }).totalBytes <= 8);
});

await test('forward scans stop at 2048 events per call and 16384 total, ordinary calls add no reads', async root => {
  await writeFile(join(root, 'last.md'), 'included');
  await writeFile(join(root, 'past.md'), 'excluded');
  const starts = Array.from({ length: 9 }, (_, i) => i * 3000);
  const reads = new Map();
  const session = { eventAt(seq) {
    const start = seq - seq % 3000;
    const callId = 'root-' + start;
    if (seq === start) return { type: 'tool/call', data: { ...runCode, callId } };
    reads.set(start, (reads.get(start) ?? 0) + 1);
    if (seq - start === 2048) return readFileEvent('last.md', { rootCallId: callId });
    if (seq - start > 2048) return readFileEvent('past.md', { rootCallId: callId });
    return { type: 'tool/ptc-dispatch-start' };
  } };
  assert.deepEqual(paths(collect(root, session, starts)), ['last.md']);
  assert.deepEqual(starts.map(seq => reads.get(seq) ?? 0), [...Array(8).fill(2048), 0]);
  let calls = 0;
  const ordinary = { eventAt() { calls++; return { type: 'tool/call', data: { name: 'read', args: { path: 'last.md' } } }; } };
  assert.deepEqual(paths(collect(root, ordinary, [0])), ['last.md']);
  assert.equal(calls, 1);
});

// Cap the old result by its actual node price. Its rendered stub is smaller
// than the excess, keeping equality cases independent of compaction ID length.
function estimatePressure({
  total = 405000, saved = 50000, suffix = 353000, thresholdTokens = 400000, messageBudgetTokens = 500000,
  contextWindow, workingWindow,
  policy = {}, mode = 'pressure', hasStage2Candidates = true, parallel = false,
} = {}) {
  const session = createSession([buildMessage('user', 'Inspect.')]);
  const { result } = appendPtcStep(session, []);
  applyEvents(session, [buildMessage('assistant', 'Done.')]);
  session.append('turn/start', { turn: 2 });
  if (parallel) applyEvents(session, buildToolBatch(['a', 'b'], 2));
  const nodes = session.surface.nodes;
  const pricedBySeq = new Map(nodes.map(seq => [seq, 0]));
  pricedBySeq.set(nodes[0], total - saved - suffix);
  pricedBySeq.set(result.seq, saved);
  pricedBySeq.set(nodes[3], suffix);
  return estimateStage1Sweep({
    session, measurement: { nodes, pricedBySeq, totalTokens: total }, retainTokens: 0,
    spec: {
      thresholdTokens, messageBudgetTokens,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(workingWindow !== undefined ? { workingWindow } : {}),
    },
    policy, mode, hasStage2Candidates,
  });
}

await test('pressure skips a sufficient low-return sweep even with unserved parallel results', () => {
  for (const parallel of [false, true]) {
    const sweep = estimatePressure({ parallel });
    assert.equal(sweep.estimatedTotalSaved, 50000);
    assert.equal(sweep.invalidatedSuffixTokens, 353000);
    assert.equal(sweep.skippedForLowCacheRoi, true);
    assert.equal(sweep.shouldEnter, false);
    assert.equal(sweep.sufficient, false);
    assert.equal(sweep.deferForParallel, false);
  }
});

for (const [reason, options] of [
  ['at the low watermark', { thresholdTokens: 522059 }],
  ['recent tool, suffix below 2x', { suffix: 90000 }],
  ['exactly 2x', { suffix: 100000 }],
  ['prefix preservation disabled', { policy: { cachePreservePrefix: false } }],
  ['hard wall', { messageBudgetTokens: 435000 }],
  ['no Stage 2 candidates', { hasStage2Candidates: false }],
  ['idle', { mode: 'idle' }],
  ['manual', { mode: 'manual' }],
]) {
  await test('Stage 1 remains eligible (' + reason + ')', () => {
    const sweep = estimatePressure(options);
    assert.equal(sweep.skippedForLowCacheRoi, false);
    assert.equal(sweep.sufficient, true);
    assert.equal(sweep.shouldEnter, true);
  });
}

await test('inclusive 32768 suffix cap, 200K scaled floor, strict 2x ratio and insufficient sweep', () => {
  const largeThreshold = { total: 386000, thresholdTokens: 400000, saved: 10000 };
  assert.equal(estimatePressure({ ...largeThreshold, suffix: 32767 }).skippedForLowCacheRoi, false);
  assert.equal(estimatePressure({ ...largeThreshold, suffix: 32768 }).skippedForLowCacheRoi, true);
  const mediumThreshold = { total: 159000, thresholdTokens: 160000, messageBudgetTokens: 192000, saved: 7500 };
  assert.equal(estimatePressure({ ...mediumThreshold, suffix: 15999 }).skippedForLowCacheRoi, false);
  assert.equal(estimatePressure({ ...mediumThreshold, suffix: 16000 }).skippedForLowCacheRoi, true);
  assert.equal(estimatePressure({ suffix: 100001 }).skippedForLowCacheRoi, true);
  const insufficient = estimatePressure({ saved: 10000, parallel: true });
  assert.equal(insufficient.skippedForLowCacheRoi, false);
  assert.equal(insufficient.sufficient, false);
  assert.equal(insufficient.deferForParallel, true);
});

await test('Stage 1 >= 20% saving still above low watermark is blocked when suffix rewrite exceeds 2x', () => {
  const blocked = estimatePressure({
    total: 105000, saved: 25000, suffix: 75000, thresholdTokens: 100000, messageBudgetTokens: 120000,
  });
  assert.equal(blocked.estimatedTotalSaved, 25000);
  assert.equal(blocked.skippedForLowCacheRoi, true);
  assert.equal(blocked.sufficient, false);
  assert.equal(blocked.shouldEnter, false);
  const atLow = estimatePressure({
    total: 101000, saved: 33000, suffix: 68000, thresholdTokens: 100000, messageBudgetTokens: 120000,
  });
  assert.equal(atLow.estimatedTotalSaved, 33000);
  assert.equal(atLow.skippedForLowCacheRoi, false);
  assert.equal(atLow.sufficient, true);
});

await test('Change A extends Stage 1 cache-ROI skip to 100K (80K threshold) while exempting tiny <=40K windows', () => {
  // True tiny <=40K threshold windows stay exempt from Stage 1 cache-ROI skipping.
  for (const [thresholdTokens, total, suffix, budget] of [
    [32000, 36000, 22000, 40000],
    [40000, 45000, 30000, 50000],
  ]) {
    const tiny = estimatePressure({
      total, saved: 10000, suffix, thresholdTokens, messageBudgetTokens: budget,
      contextWindow: budget, workingWindow: budget,
    });
    assert.deepEqual([tiny.sufficient, tiny.skippedForLowCacheRoi], [true, false]);
  }

  // 100K window (80K threshold): blocks inverted rewrites, including >=20% saving still above lowWatermark (54400).
  const sweep100k = estimatePressure({
    total: 85000, saved: 10000, suffix: 70000, thresholdTokens: 80000, messageBudgetTokens: 96000,
    contextWindow: 100000, workingWindow: 100000,
  });
  assert.deepEqual([sweep100k.sufficient, sweep100k.skippedForLowCacheRoi], [false, true]);
  const sweep100kOver20 = estimatePressure({
    total: 85000, saved: 20000, suffix: 45000, thresholdTokens: 80000, messageBudgetTokens: 96000,
    contextWindow: 100000, workingWindow: 100000,
  });
  assert.deepEqual([sweep100kOver20.sufficient, sweep100kOver20.skippedForLowCacheRoi], [false, true]);
  const sweep100kProfitable = estimatePressure({
    total: 85000, saved: 10000, suffix: 15000, thresholdTokens: 80000, messageBudgetTokens: 96000,
    contextWindow: 100000, workingWindow: 100000,
  });
  assert.deepEqual([sweep100kProfitable.sufficient, sweep100kProfitable.skippedForLowCacheRoi], [true, false]);

  // 128K, 200K, and 1M with 200K soft cap protect against >2x inverted rewrites.
  const sweep128k = estimatePressure({
    total: 105000, saved: 10000, suffix: 90000, thresholdTokens: 102400, messageBudgetTokens: 120000,
    contextWindow: 128000, workingWindow: 128000,
  });
  assert.equal(sweep128k.skippedForLowCacheRoi, true);

  const sweep200k = estimatePressure({
    total: 165000, saved: 15000, suffix: 145000, thresholdTokens: 160000, messageBudgetTokens: 192000,
    contextWindow: 200000, workingWindow: 200000,
  });
  assert.equal(sweep200k.skippedForLowCacheRoi, true);
  assert.equal(estimatePressure({
    total: 165000, saved: 15000, suffix: 29000, thresholdTokens: 160000, messageBudgetTokens: 192000,
    contextWindow: 200000, workingWindow: 200000,
  }).skippedForLowCacheRoi, false);

  const sweep1mSmallSoft = estimatePressure({
    total: 165000, saved: 15000, suffix: 145000, thresholdTokens: 160000, messageBudgetTokens: 192000,
    contextWindow: 1000000, workingWindow: 200000,
  });
  assert.equal(sweep1mSmallSoft.skippedForLowCacheRoi, true);

  // 512K physical window and 1M (600K soft cap) large window retain low-ROI protection with real candidates.
  const sweep512k = estimatePressure({
    total: 415000, saved: 30000, suffix: 383000, thresholdTokens: 409600, messageBudgetTokens: 503808,
    contextWindow: 512000, workingWindow: 512000,
  });
  assert.equal(sweep512k.skippedForLowCacheRoi, true);
  assert.equal(estimatePressure({
    total: 485000, saved: 50000, suffix: 433000, thresholdTokens: 480000, messageBudgetTokens: 991808,
    contextWindow: 1000000, workingWindow: 600000,
  }).skippedForLowCacheRoi, true);
});

await test('object node fallback counts in surface order, including replacements and overlapping plans', () => {
  const session = createSession([buildMessage('user', 'Review.')]);
  const { result } = appendPtcStep(session, []);
  applyEvents(session, [buildMessage('assistant', 'Reviewed.')]);
  session.append('turn/start', { turn: 2 });
  session.append('tool/result', result.data, {
    surfaceOp: { op: 'replace', startSeq: result.seq, endSeq: result.seq }, sourceEventSeqs: [result.seq],
  });
  const nodes = session.surface.nodes.map((seq, i) => ({ seq, tokens: [1000, 1000, 50000, 353000][i] }));
  const options = {
    session, measurement: { nodes, totalTokens: 405000 }, retainTokens: 0,
    policy: { microcompactKeepRecentTools: 0 }, spec: { thresholdTokens: 400000, messageBudgetTokens: 500000 },
  };
  const sweep = estimateStage1Sweep(options);
  assert.ok(sweep.maskPlan && sweep.microPlan);
  assert.equal(sweep.candidateSeqCount, 1);
  assert.equal(sweep.invalidatedSuffixTokens, 403000 - sweep.estimatedTotalSaved);
  assert.equal(sweep.skippedForLowCacheRoi, true);
  nodes[3] = { seq: nodes[3].seq, heuristicTokens: nodes[3].tokens };
  assert.equal(estimateStage1Sweep(options).invalidatedSuffixTokens, sweep.invalidatedSuffixTokens);
});

function createPressureHarness(root) {
  const session = createSession([buildMessage('user', 'Check files.')], { header: { cwd: root } });
  appendPtcStep(session, [readFileEvent('active.md', { subCallId: 'read' })]);
  applyEvents(session, [
    buildMessage('assistant', 'Verified. '.repeat(4000)),
    buildMessage('user', 'Read more.'),
    buildMessage('assistant', 'Tail. '.repeat(2000)),
  ]);
  session.append('turn/start', { turn: 2 });
  const fixture = createHarness(root, session, {
    window: 1000000, config: { language: 'en', sessionMemoryMode: 'jit', postCompactReinjectEnabled: true },
    respond: () => buildDraft(['Check files.', 'Verified.', 'Read more.']),
  });
  // Fixed host prices keep the old completed turn inside a single summary wave (<160K).
  const prices = [1000, 1000, 50000, 102000, 1000, 330000];
  const bySeq = new Map(session.surface.nodes.map((seq, i) => [seq, prices[i]]));
  fixture.engine.ctx.tokenMeter.measure = target => {
    const { nodes } = computeMeasurement(target);
    for (const node of nodes) node.tokens = bySeq.get(node.seq) ?? node.tokens;
    return { nodes, totalTokens: nodes.reduce((sum, node) => sum + node.tokens, 0) };
  };
  return fixture;
}

await test('empty Stage 2 range keeps both the JIT skip and foreground Stage 1 commit', async root => {
  const { runAutoStage1Masking } = await readPrivateExports('engine/auto-pressure.js', ['runAutoStage1Masking']);
  const fixture = createPressureHarness(root);
  const { engine, session, agent } = fixture;
  const trace = [];
  try {
    const { spec, measurement } = await resolveBudget(fixture);
    const outcome = await withStageTraceContext({ enabled: true, onEvent: event => trace.push(event) },
      () => runAutoStage1Masking(engine, {
        agent, session, spec, trigger: 'pressure', currentMeasurement: measurement,
        initialTargetSeqs: [], runSignal: new AbortController().signal,
      }));
    assert.ok(trace.some(e => e.stage === 'sessionMemorySkip' && e.reason === 'stage1-sufficient'));
    assert.equal(outcome.earlyReturn?.stagePath, 's1-mask');
    assert.equal(fixture.calls.length, 0);
  } finally {
    engine.dispose();
  }
});

// Keep the real JIT refresh in flight until pressure decides whether to cancel it.
async function schedulePendingRefresh(fixture, measurement, policy, release) {
  const { engine, session, agent } = fixture;
  const manager = engine.sessionMemory;
  const runRefresh = manager.runRefresh.bind(manager);
  manager.runRefresh = plan => release.promise.then(() => runRefresh(plan));
  const waitForWithin = manager.waitForWithin.bind(manager);
  manager.waitForWithin = (...args) => {
    const pending = waitForWithin(...args);
    release.resolve();
    return pending;
  };
  const ticket = await manager.maybeSchedule({ agent, measurement, policy, triggerSource: 'turn-end' });
  assert.equal(ticket.scheduled, true, ticket.reason);
  return { ticket, signal: manager.inFlight.get(session.id).controller.signal };
}

async function runPressureCompaction(root, preheat) {
  await writeFile(join(root, 'active.md'), 'fresh disk content');
  const fixture = createPressureHarness(root);
  const { engine, agent, session, calls } = fixture;
  const trace = [];
  const release = Promise.withResolvers();
  let pending;
  try {
    const { measurement, spec } = await resolveBudget(fixture);
    assert.deepEqual([spec.workingWindow, spec.thresholdTokens, measurement.totalTokens], [600000, 480000, 485000]);
    if (preheat) pending = await schedulePendingRefresh(fixture, measurement, spec.policy, release);
    const result = await withStageTraceContext({ enabled: true, onEvent: event => trace.push(event) },
      () => engine.compactIfNeeded(agent, 'pressure', new AbortController().signal));
    assert.equal(result?.stagePath, preheat ? 's2-session-memory-reuse' : 's2-llm');
    assert.equal(calls.length, 1);
    const events = session.snapshotEvents();
    assert.equal(events.filter(e => e.type === 'compaction/start').length, 1);
    assert.ok(!events.some(e => e.type === 'compaction/prune'));
    assert.match(JSON.stringify(session.eventAt(result.replacementSeq).data.content), /fresh disk content/);
    assert.ok(!trace.some(e => e.stage === 'sessionMemorySkip'));
    const skips = trace.filter(e => e.stage === 'stage1SkipLowCacheRoi');
    // An exact JIT hit bypasses the foreground loop entirely.
    assert.equal(skips.length, preheat ? 0 : 1);
    if (preheat) {
      assert.equal(pending.signal.aborted, false);
      assert.ok((await pending.ticket.promise).ok);
      return;
    }
    const { ts, sessionHash, stage, phase, ...metrics } = skips[0];
    assert.equal(phase, 'point');
    assert.deepEqual(metrics, {
      totalTokens: 485000, estimatedTotalSaved: 50000, invalidatedSuffixTokens: 433000, lowWatermark: 326400,
    });
  } finally {
    release.resolve();
    await pending?.ticket.promise;
    engine.dispose();
  }
}

await test('compactIfNeeded commits one Stage 2 checkpoint with PTC files and numeric skip trace', root =>
  runPressureCompaction(root, false));
await test('JIT schedules and reuses the same prefix without a second request', root =>
  runPressureCompaction(root, true));

function createParallelStepSession(closedPrefix, analysisCount = 10) {
  const turn = closedPrefix ? 2 : 1;
  const position = { turn, step: 2 };
  // Each result fits below the spill threshold. The last batch crosses pressure.
  const pending = buildToolBatch(Array(4).fill('p'.repeat(30000)), 2);
  for (const event of pending) Object.assign(event.data, position);
  return createSession([
    { type: 'turn/start', data: { turn: 1 } },
    buildMessage('user', 'Review files.'),
    ...buildToolBatch(Array(4).fill('x'.repeat(20000))),
    ...Array.from({ length: analysisCount }, () => buildMessage('assistant', 'analysis. '.repeat(4600))),
    ...(closedPrefix ? [
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'turn/start', data: { turn } },
      buildMessage('user', 'Check the results.'),
    ] : []),
    { type: 'step/start', data: position },
    ...pending,
    { type: 'step/end', data: position },
  ]);
}

async function runConsecutiveStepHooks({ engine, agent, session }) {
  const hooks = new Map();
  const ctx = { on: (name, fn) => hooks.set(name, fn) };
  engine._registerSessionLifecycleHooks(ctx);
  engine._registerPreStepHook(ctx);
  engine._agentBySession.set(session, agent);
  agent.status = 'running';
  const schedule = engine._scheduleSessionMemory.bind(engine);
  let pending;
  engine._scheduleSessionMemory = (...args) => (pending = schedule(...args));
  const trace = [];
  await withStageTraceContext({ enabled: true, onEvent: e => trace.push(e) }, async () => {
    // The host enters the next pre-step without waiting for the scheduler.
    hooks.get('session/event')(session, session.eventAt(session.seq - 1));
    await hooks.get('agent/pre-step')({
      agent, messages: [], signal: new AbortController().signal, modelSelection: agent.options,
    }, async () => ({ kind: 'enter' }));
  });
  const ticket = await pending;
  const refresh = await ticket.promise;
  const stages = trace.filter(e => e.stage === 'compactionTelemetry').map(e => e.stagePath);
  return { ticket, refresh, stages, trace };
}

function assertStage1PreservedJit(manager, session, spec, ticket) {
  assert.equal(ticket.scheduled, false);
  assert.equal(ticket.reason, 'stage1-sufficient');
  const status = manager.status(session.id, spec.policy);
  assert.equal(status.callsUsed, 0);
  assert.equal(status.totalCallsUsed, 0);
  assert.deepEqual(manager._globalCalls, []);
  const budget = manager.readRefreshBudget({ sessionId: session.id, effectivePolicy: spec.policy, mode: 'jit' });
  assert.equal(budget.maxCalls, 1);
}

async function verifyParallelStepBudget(root, closedPrefix) {
  // Use a >=256K threshold window (320K) so Stage-1 cache-ROI applies under W1-3.
  const session = createParallelStepSession(closedPrefix, 18);
  const fixture = createHarness(root, session, {
    window: 320000, config: { language: 'en' },
    respond: () => buildDraft(['Review files.', 'Reviewed.', 'Check the results.']),
  });
  const { engine, calls } = fixture;
  const manager = engine.sessionMemory;
  try {
    const { spec, measurement } = await resolveBudget(fixture);
    const options = { session, measurement, policy: spec.policy, spec, retainTokens: spec.retainTokens, previewOnly: true };
    const preview = estimateStage1Sweep(options);
    const explicit = estimateStage1Sweep({ ...options, hasStage2Candidates: !closedPrefix });
    const tail = session.surface.nodes.slice(-5);
    const { ticket, refresh, stages } = await runConsecutiveStepHooks(fixture);
    assert.deepEqual(session.surface.nodes.slice(-5), tail);
    assert.deepEqual(stages, [closedPrefix ? 's2-session-memory-reuse' : 's1-mask']);
    assert.equal(calls.length, closedPrefix ? 1 : 0);
    assert.equal(ticket.scheduled, closedPrefix);
    assert.equal(preview.skippedForLowCacheRoi, closedPrefix);
    assert.equal(preview.sufficient, !closedPrefix);
    assert.equal(explicit.skippedForLowCacheRoi, !closedPrefix);
    if (closedPrefix) {
      assert.ok(refresh.ok);
      assert.equal(manager._globalCalls.length, 1);
      return;
    }
    assertStage1PreservedJit(manager, session, spec, ticket);
  } finally {
    engine.dispose();
  }
}

await test('A2-01 step/end then pre-step preserves the JIT budget for a single open turn', root =>
  verifyParallelStepBudget(root, false));
await test('A2-01 the same parallel tail allows JIT reuse of a closed prefix', root =>
  verifyParallelStepBudget(root, true));
await test('Change A tiny <=40K window runs free Stage 1 while 100K and 200K inverted sweeps skip for cache ROI', async root => {
  const tinyRoot = join(root, 'tiny');
  const root100k = join(root, '100k');
  const root200k = join(root, '200k');
  await mkdir(tinyRoot, { recursive: true });
  await mkdir(root100k, { recursive: true });
  await mkdir(root200k, { recursive: true });
  const tinySession = createParallelStepSession(true, 10);
  tinySession.id = 'change-a-tiny-40k';
  const tinyFixture = createHarness(tinyRoot, tinySession, {
    window: 40000, config: { language: 'en', headroomTokens: 0, thresholdRatio: 0.70 },
    respond: () => buildDraft(['Review files.', 'Reviewed.', 'Check the results.']),
  });
  try {
    const tinyNodes = [...tinySession.surface.nodes];
    const tinyPrices = new Map(tinyNodes.map((seq) => [seq, 100]));
    const batch1Results = tinyNodes.filter((seq) => tinySession.eventAt(seq)?.type === 'tool/result').slice(0, 4);
    for (const seq of batch1Results) tinyPrices.set(seq, 1750);
    tinyPrices.set(tinyNodes.at(-1), 21000);
    tinyFixture.engine.ctx.tokenMeter.measure = (target) => {
      const nodes = target.surface.nodes.map((seq) => ({ seq, tokens: tinyPrices.get(seq) ?? 100 }));
      return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
    };
    const { spec, measurement } = await resolveBudget(tinyFixture);
    const preview = estimateStage1Sweep({
      session: tinySession, measurement, policy: spec.policy, spec, retainTokens: spec.retainTokens, previewOnly: true,
    });
    assert.equal(preview.skippedForLowCacheRoi, false);
    assert.equal(preview.sufficient, true);
    const { stages } = await runConsecutiveStepHooks(tinyFixture);
    assert.deepEqual(stages, ['s1-mask']);
    assert.equal(tinyFixture.calls.length, 0);
  } finally {
    tinyFixture.engine.dispose();
  }

  const session100k = createParallelStepSession(true, 10);
  session100k.id = 'change-a-100k';
  const fixture100k = createHarness(root100k, session100k, {
    window: 100000, config: { language: 'en', headroomTokens: 0 },
    respond: () => buildDraft(['Review files.', 'Reviewed.', 'Check the results.']),
  });
  try {
    const nodes100k = [...session100k.surface.nodes];
    const prices100k = new Map(nodes100k.map((seq) => [seq, 400]));
    const batch1Results = nodes100k.filter((seq) => session100k.eventAt(seq)?.type === 'tool/result').slice(0, 4);
    for (const seq of batch1Results) prices100k.set(seq, 6000);
    prices100k.set(nodes100k.at(-1), 51000);
    fixture100k.engine.ctx.tokenMeter.measure = (target) => {
      const nodes = target.surface.nodes.map((seq) => ({ seq, tokens: prices100k.get(seq) ?? 400 }));
      return { nodes, totalTokens: nodes.reduce((sum, n) => sum + n.tokens, 0) };
    };
    const { spec, measurement } = await resolveBudget(fixture100k);
    const preview = estimateStage1Sweep({
      session: session100k, measurement, policy: spec.policy, spec, retainTokens: spec.retainTokens, previewOnly: true,
    });
    assert.equal(preview.skippedForLowCacheRoi, true);
    assert.equal(preview.sufficient, false);
  } finally {
    fixture100k.engine.dispose();
  }

  const session200k = createParallelStepSession(true, 10);
  session200k.id = 'wave7-200k';
  const fixture200k = createHarness(root200k, session200k, {
    window: 200000, config: { language: 'en' },
    respond: () => buildDraft(['Review files.', 'Reviewed.', 'Check the results.']),
  });
  try {
    const { spec, measurement } = await resolveBudget(fixture200k);
    const preview = estimateStage1Sweep({
      session: session200k, measurement, policy: spec.policy, spec, retainTokens: spec.retainTokens, previewOnly: true,
    });
    assert.equal(preview.skippedForLowCacheRoi, true);
    assert.equal(preview.sufficient, false);
  } finally {
    fixture200k.engine.dispose();
  }
});

await test('A2-02 preview and pass zero agree at the 2x boundary without cancelling JIT', async root => {
  const { runAutoStage1Masking } = await readPrivateExports('engine/auto-pressure.js', ['runAutoStage1Masking']);
  const session = createSession([
    buildMessage('user', 'Review files.'), ...buildToolBatch(['x'.repeat(160000)]),
    buildMessage('assistant', 'Done.'), { type: 'turn/start', data: { turn: 2 } },
  ]);
  const { engine, agent } = createHarness(root, session);
  try {
    // The old preview ID saves a few extra tokens, enough to reverse the decision here.
    const nodes = session.surface.nodes;
    const prices = [113900, 1000, 50000, 100100];
    const pricedBySeq = new Map(nodes.map((seq, i) => [seq, prices[i]]));
    const trace = [];
    await withStageTraceContext({ enabled: true, onEvent: e => trace.push(e.stage) },
      () => runAutoStage1Masking(engine, {
        agent, session, trigger: 'pressure', initialTargetSeqs: nodes.slice(0, 3),
        spec: { policy: engine.config, thresholdTokens: 260000, messageBudgetTokens: 320000, retainTokens: 0 },
        currentMeasurement: { nodes, pricedBySeq, totalTokens: 265000 }, runSignal: new AbortController().signal,
      }));
    assert.deepEqual(trace.filter(stage => stage === 'sessionMemorySkip' || stage === 'stage1SkipLowCacheRoi'),
      ['stage1SkipLowCacheRoi']);
  } finally {
    engine.dispose();
  }
});

// Size the analysis between two batches with the harness meter. The final
// four results cross pressure and must remain available to the next step.
function appendParallelPressureTurn(session, targetTokens) {
  const position = { turn: 2, step: 2 };
  const pending = buildToolBatch(Array(4).fill('p'.repeat(30000)), 3);
  for (const event of pending) Object.assign(event.data, position);
  applyEvents(session, [
    { type: 'turn/start', data: { turn: 2 } },
    buildMessage('user', 'Check the results.'),
    ...buildToolBatch(Array(8).fill('x'.repeat(26000)), 2),
  ]);
  const padding = targetTokens - computeMeasurement(session).totalTokens - computeMeasurement(createSession(pending)).totalTokens;
  applyEvents(session, [
    ...Array.from({ length: Math.floor(padding / 10000) }, () => buildMessage('assistant', 'analysis. '.repeat(4000))),
    buildMessage('assistant', 'x'.repeat((padding % 10000) * 4)),
    { type: 'step/start', data: position },
    ...pending,
    { type: 'step/end', data: position },
  ]);
}

async function verifyProtectedPrefix(root, { checkpoint, tailOverThreshold }) {
  const session = createSession([
    { type: 'turn/start', data: { turn: 1 } },
    buildMessage('user', 'Review files.'),
    buildMessage('assistant', checkpoint ? 'Reviewed. '.repeat(4000) : 'Reviewed.'),
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ], { id: 'parallel-wide' });
  const fixture = createHarness(root, session, {
    window: 1000000, config: { language: 'en' },
    respond: () => buildDraft(['Review files.', 'Reviewed.', 'Check the results.']),
  });
  const { engine, agent, calls } = fixture;
  try {
    if (checkpoint) {
      const result = await engine.compactNow(agent, new AbortController().signal, '', false, { fullFold: true });
      assert.deepEqual(session.surface.nodes, [result.replacementSeq]);
      assert.equal(session.eventAt(result.replacementSeq).data.source.kind, 'compact-checkpoint');
    }
    const callsBeforePressure = calls.length;
    const prefix = session.surface.nodes.slice();
    const prefixTokens = computeMeasurement(session).totalTokens;
    const { spec } = await resolveBudget(fixture);
    assert.equal(spec.thresholdTokens, 480000);
    const excess = tailOverThreshold ? 5000 : Math.floor(prefixTokens / 2);
    appendParallelPressureTurn(session, spec.thresholdTokens + excess);
    const { measurement } = await resolveBudget(fixture);
    const boundary = resolveProtectedParallelBoundary(session, measurement, spec);
    assert.equal(boundary.boundaryIdx, prefix.length);
    assert.ok(measurement.totalTokens >= spec.thresholdTokens);
    assert.equal(measurement.totalTokens - prefixTokens >= spec.thresholdTokens, tailOverThreshold);
    assert.ok(prefixTokens <= estimateOpenTurnCheckpointMargin(spec.policy, spec));
    const options = { session, measurement, spec, policy: spec.policy, retainTokens: spec.retainTokens, previewOnly: true };
    const forced = estimateStage1Sweep({ ...options, hasStage2Candidates: true });
    assert.equal(forced.skippedForLowCacheRoi, true);
    const tail = session.surface.nodes.slice(-5);
    const { ticket, stages, trace } = await runConsecutiveStepHooks(fixture);
    assert.deepEqual(stages, ['s1-mask']);
    assertStage1PreservedJit(engine.sessionMemory, session, spec, ticket);
    assert.equal(calls.length, callsBeforePressure);
    assert.deepEqual(session.surface.nodes.slice(0, prefix.length), prefix);
    assert.deepEqual(session.surface.nodes.slice(-5), tail);
    assert.ok(!trace.some(e => e.stage === 'stage1SkipLowCacheRoi'));
    const after = computeMeasurement(session).totalTokens;
    assert.ok(after <= forced.watermarks.exitCeiling);
    assert.ok(measurement.totalTokens - after >= 50000);
  } finally {
    engine.dispose();
  }
}

await test('P2-1 A single checkpoint stays intact when the protected tail alone fits', root =>
  verifyProtectedPrefix(root, { checkpoint: true, tailOverThreshold: false }));
await test('P2-1 B1 single checkpoint does not defer masking of an over-threshold turn', root =>
  verifyProtectedPrefix(root, { checkpoint: true, tailOverThreshold: true }));
await test('P2-1 B2 tiny closed turn without a cached summary preserves the JIT budget', root =>
  verifyProtectedPrefix(root, { checkpoint: false, tailOverThreshold: true }));

await test('P2-1 two checkpoints can fold and a matching summary lifts tiny-prefix deferral', async () => {
  const checkpoint = buildMessage('user', 'Earlier work.', { kind: 'compact-checkpoint' });
  const session = createSession([checkpoint, checkpoint]);
  const seqs = session.surface.nodes;
  assert.deepEqual(inspectCheckpointOnlyPrefix(session, seqs, 1), { checkpointCount: 1 });
  assert.equal(inspectCheckpointOnlyPrefix(session, seqs), null);
  const { shouldDeferParallelPrefix } = await readPrivateExports('engine/auto-pressure.js', ['shouldDeferParallelPrefix']);
  const spec = { thresholdTokens: 400000, policy: {} };
  const margin = estimateOpenTurnCheckpointMargin(spec.policy, spec);
  const totalTokens = spec.thresholdTokens + margin;
  assert.equal(isTinyParallelPrefix(totalTokens, margin, spec, spec.policy), true);
  assert.equal(isTinyParallelPrefix(totalTokens - 1, margin, spec, spec.policy), false);
  assert.equal(isTinyParallelPrefix(totalTokens + 1, margin + 1, spec, spec.policy), false);
  const fresh = { totalTokens, pricedBySeq: new Map([[seqs[0], 1], [seqs[1], margin - 1]]) };
  assert.equal(shouldDeferParallelPrefix({}, session, spec, fresh, seqs), true);
  const engine = { sessionMemory: { matchForSpan: () => ({ coveredSeqs: seqs }) } };
  assert.equal(shouldDeferParallelPrefix(engine, session, spec, fresh, seqs), false);
});

console.log(JSON.stringify(results, null, 2));
