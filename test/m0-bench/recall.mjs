// S4 同轮复用、损坏后重读和取消传播。真实工具处理器驱动临时归档。
// 只在存储边界注入损坏、旧索引和中止，记录调用数与重查结果。
// 计时器响应单独计时，不将中止后读到正文算作通过。
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { __test as tools } from '../../lib/tools.js';
import { CompactionArchive } from '../../lib/history.js';
import { prepareSpanForSearch } from '../../lib/history-search.js';
import { DEFAULT_CONFIG } from '../../lib/config.js';
import { buildMessage, createSession } from './session.mjs';
import { readPrivateExports } from './private-exports.mjs';

const { estimatePreparedSpanBytes } = await readPrivateExports('history.js', ['estimatePreparedSpanBytes']);
const compactionId = 'fruit';
const entries = [{ seq: 1, type: 'user/message', role: 'user', text: 'apple\nverified' }];
const single = { compactionId, seq: 1 };
const batch = { compactionId, seqs: [1] };
export const validationCases = [
  { id: 'S4.invalid.search', tool: 'history_search', entries, first: { queries: ['apple'] },
    retry: { query: 'banana', queries: ['apple'] } },
  { id: 'S4.invalid.read', tool: 'history_read', entries, first: batch, retry: { ...batch, seqs: [1, -1] },
    equivalent: { ...batch, seqs: [1, 1] } },
  ...Object.entries({ single, raw: { ...single, raw: true }, lines: { ...single, lineStart: 1, lineEnd: 1 },
    page: { compactionId, offset: 0, limit: 1 }, batch }).map(([name, first]) => ({
    id: 'S4.truncated.' + name, entries, tool: 'history_read', first, retry: first, damaged: true,
  })),
];

// 在临时归档执行同轮重查与冷读对照，返回复用和损坏证据，保留 truncated。
export async function runValidation(input, root) {
  const archive = new CompactionArchive({ root });
  const session = createSession();
  await archive.writeSpan({ sessionId: session.id, compactionId, entries: input.entries });
  const tracker = tools.createTurnRecallTracker();
  const execute = args => tools.runTool(input.tool, archive, args, { session, turn: 1 }, tracker);
  let reads = 0;
  const read = archive.readSpan.bind(archive);
  archive.readSpan = async (...args) => {
    reads++;
    const result = await read(...args);
    return input.damaged && reads === 1 ? { ...result, ok: false, reason: 'truncated' } : result;
  };
  const first = await execute(input.first);
  const second = await execute(input.retry);
  const readsBeforeControl = reads;
  const cold = await tools.runTool(input.tool, archive, input.retry, { session });
  const duplicate = second.includes('Already retrieved');
  const expected = { duplicate: false, matchesUncached: true };
  const actual = { duplicate, matchesUncached: cold === second };
  if (input.equivalent) {
    expected.equivalentReused = true;
    actual.equivalentReused = (await execute(input.equivalent)).includes('Already retrieved');
  }
  if (input.damaged) {
    expected.warning = true;
    actual.warning = first.includes('INCOMPLETE');
    expected.verifiedRetry = true;
    actual.verifiedRetry = readsBeforeControl > 1 && second.includes('apple') && !second.includes('truncated');
  }
  const blocked = input.damaged && !actual.verifiedRetry;
  return { expected, actual, evidence: { reads: readsBeforeControl, uncached: cold.slice(0, 220), first: first.slice(0, 400), second: second.slice(0, 220) },
    diagnostics: blocked ? ['B4'] : [], eligible: input.damaged ? ['B4'] : [],
    subReason: blocked ? 'dedup_blocked' : undefined, errorCode: input.damaged ? 'truncated' : null };
}

const marker = 'M0_VERIFIED_SPAN_BODY';
const budget = DEFAULT_CONFIG.maxSearchCacheSessionBytes;
function buildScanCases() {
  const paths = ['searchBatchScoped', 'searchBatch', 'search'];
  const scans = paths.flatMap(path => ['before', 'first', 'hot', 'timer'].map(mode => ({ path, mode })));
  scans.push({ path: paths[0], mode: 'parent' }, { path: paths[0], mode: 'below' }, { path: paths[0], mode: 'above' });
  scans.push({ path: 'read', mode: 'indexed' }, { path: 'read', mode: 'legacy' });
  return scans.map(({ path, mode }) => {
    const size = mode === 'above' ? 540000 : mode === 'below' ? 510000 : 64;
    const spans = Array.from({ length: 8 }, (_, i) => ({ compactionId: 'batch-' + i, entries: [
      { ...entries[0], seq: i + 1, text: 'apple :: ' + marker + '_' + (i + 1) + ' ' + '.'.repeat(size) },
    ] }));
    const events = mode === 'parent' ? spans.map(span =>
      buildMessage('user', 'summary', { kind: 'compact-checkpoint', compactionId: span.compactionId })) : [];
    return { id: 'S4.abort.' + path + '.' + mode, path, mode, spans, events, budget,
      args: path === 'read' ? { seqs: [1, 3, 5, 7] } : { queries: ['apple'] } };
  });
}
export const scanCases = buildScanCases();

function applyScanProbe(archive, input, controller) {
  const stats = { reads: 0, enumerations: 0, readsAfterAbort: 0 };
  const enumerate = input.path === 'read' ? 'listSpans' : '_listSpansForSearch';
  const list = archive[enumerate].bind(archive);
  archive[enumerate] = async (id, options) => {
    stats.enumerations++;
    const spans = await list(id, options);
    return input.mode === 'legacy' ? spans.map(({ startSeq, endSeq, ...span }) => span) : spans;
  };
  const method = input.mode === 'parent' ? '_locateAndReadExternalScopedSpan' : 'readSpan';
  const read = archive[method].bind(archive);
  archive[method] = async (...args) => {
    if (controller.signal.aborted) stats.readsAfterAbort++;
    stats.reads++;
    if (input.mode === 'timer') await delay(2);
    if (stats.reads === 1 && !['before', 'hot', 'timer'].includes(input.mode)) controller.abort();
    return read(...args);
  };
  return stats;
}

function selectSearchPort(archive, path) {
  // 仅裁剪工具可见接口，保留实例内部 search → searchBatch 调用。
  if (path === 'search' || path === 'searchBatch') return { [path]: archive[path].bind(archive) };
  return archive;
}

// 搜索提示可能回显查询词。只有同一条真实坐标下的独立正文标记才是命中。
export function hasArchivedBody(output, input) {
  return input.spans.some(({ compactionId, entries }) => {
    const { seq } = entries[0];
    const header = input.path === 'read' ? '[compactionId=' + compactionId + ' |' : '[' + compactionId + ' seq=' + seq + ' ';
    const offset = output.indexOf(header);
    if (offset < 0) return false;
    const hit = output.slice(offset).split('\n\n', 1)[0];
    return hit.includes(marker + '_' + seq) && (input.path !== 'read' || hit.includes('--- seq ' + seq + ' ['));
  });
}

async function runCancelledScan(archive, input, execute, timing) {
  const controller = new AbortController();
  const stats = applyScanProbe(archive, input, controller);
  let abortedAt;
  controller.signal.addEventListener('abort', () => { abortedAt = performance.now(); });
  const timer = input.mode === 'timer' ? delay(0).then(() => controller.abort()) : null;
  if (['hot', 'before'].includes(input.mode)) controller.abort();
  const preAborted = controller.signal.aborted;
  // A normal result (even a false miss) cannot substitute for host cancellation.
  let cancelled = false;
  try {
    await execute(controller.signal);
  } catch (error) {
    assert.equal(error, controller.signal.reason);
    cancelled = true;
  }
  const ended = performance.now();
  const inTime = controller.signal.aborted;
  await timer;
  assert.ok(controller.signal.aborted);
  Object.assign(timing, stats, { cancelMs: inTime ? ended - abortedAt : null });
  const phase = preAborted ? 'pre_aborted' : inTime ? 'aborted_in_flight' : 'timer_after_completion';
  return { phase, returnedDespiteAbort: inTime ? !cancelled || stats.readsAfterAbort !== 0 : 'coverage_insufficient' };
}

// 用临时归档执行中止与立即重查，返回命中证据。读段数、枚举数和耗时只写入 timing。
export async function runScan(input, root, timing) {
  const archive = new CompactionArchive({ root, maxSearchCacheSessionBytes: input.budget });
  const session = createSession(input.events, { header: { parentSession: 'parent' } });
  const sessionId = input.mode === 'parent' ? 'parent' : session.id;
  for (const span of input.spans) await archive.writeSpan({ ...span, sessionId });
  const preparedBytes = input.spans.reduce((sum, span) => sum + estimatePreparedSpanBytes(prepareSpanForSearch(span)), 0);
  if (input.mode === 'below') assert.ok(preparedBytes < input.budget);
  if (input.mode === 'above') assert.ok(preparedBytes > input.budget);
  const tool = input.path === 'read' ? 'history_read' : 'history_search';
  const store = selectSearchPort(archive, input.path);
  const execute = signal => tools.runTool(tool, store, input.args, { session, signal });
  if (input.mode === 'hot') await execute();
  const { phase, returnedDespiteAbort } = await runCancelledScan(archive, input, execute, timing);
  const retry = await execute(new AbortController().signal);
  return { expected: { returnedDespiteAbort: false, retryFound: true },
    actual: { returnedDespiteAbort, retryFound: hasArchivedBody(retry, input) },
    evidence: { phase, preparedBytes, budget: input.budget } };
}
