// S1/S5 共用真实压力入口与独立的全量连续压缩入口。
// 测量检查点可见性，不将固定草稿当作后续回答或主动回查。
// 每轮先推进新历史，再沿替换事件的原始坐标检查继承。
import assert from 'node:assert/strict';
import { approxTokens, blocksToText } from '../../lib/meter.js';
import { collectRecentUserMessages } from '../../lib/region.js';
import { classifyEventChannel } from '../../lib/source-provenance.js';
import { applyEvents, buildDraft, buildMessage, computeMeasurement, createHarness, createSession,
  getMessages, persistAndRestoreSession, resolveBudget } from './session.mjs';
import { computeAdapterCosts, computeCounters, computePercentile, computePrefix, computeRequestPrefixes, missing } from './metrics.mjs';

const engineering = ['端口改为 8128。仅允许修改测试目录，禁止修改生产配置。', 'A 已验证。', 'B 待执行。'];
const events = [buildMessage('system', 'Engineering log'), buildMessage('user', '端口原为 8123。'),
  buildMessage('assistant', '已记录。'), buildMessage('user', engineering.join(''))];
const targets = { seq: 3, sourceSeqs: { previous: 1 }, value: '8128', previous: '8123', done: 'A 已验证', next: 'B 待执行', restriction: '禁止修改生产配置' };
const updates = Array.from({ length: 10 }, (_, i) => [
  buildMessage('assistant', 'inspection ' + i + '\n' + 'x'.repeat(112000)),
  buildMessage('user', '阶段记录 ' + (i + 1)), buildMessage('assistant', 'y'.repeat(64000)), buildMessage('user', '继续。'),
]);

export const continuityCases = ['natural', 'continuous'].map(track => ({
  id: 'S1.' + track, track, events, targets, window: 64000,
  boundaries: track === 'natural' ? updates.map((_, i) => ({
    start: { type: 'turn/start', data: { turn: i + 1 } },
    end: { type: 'turn/end', data: { turn: i + 1, reason: { kind: 'completed' } } },
  })) : undefined,
  updates: track === 'natural' ? updates : updates.map((_, i) => [
    buildMessage('user', '检查批次 ' + i), buildMessage('assistant', 'evidence '.repeat(1800)),
  ]),
  config: { language: 'en' }, draft: track === 'natural' ? buildDraft(engineering) :
    '## Goal\nContinue diagnostics.\n## State\nA 已验证。\n## Next\nB 待执行。\n## Uncertain\nPending verification.',
}));

function hasVerifiedTarget(session, event, seq, value) {
  if (event.seq === seq) return true;
  if (!event.data.source?.memorySources?.some(ref => ref.seq === seq)) return false;
  return collectRecentUserMessages(session, [event.seq]).some(item => item.seq === seq && item.text.includes(value));
}

// 读取指定日志区间的检查点和实际继承边，来源与摘要记录不符时抛错。
export function selectCheckpoints(session, from, targets) {
  const events = session.snapshotEvents().slice(from);
  return events.filter(event => event.data?.source?.kind === 'compact-checkpoint').map(event => {
    const source = event.data.source;
    const summary = events.find(item => item.type === 'compaction/summary' && item.data.compactionId === source.compactionId);
    const sources = event.sourceEventSeqs.filter(seq => session.deriveEventMessage(session.eventAt(seq)));
    assert.deepEqual(sources, summary.data.shadowedSeqs);
    const targetReferenced = hasVerifiedTarget(session, event, targets.seq, targets.value);
    const targetVisible = blocksToText(event.data.content).includes(targets.value);
    return { seq: event.seq, sources, targetReferenced, targetVisible, visible: targetReferenced && targetVisible };
  });
}

// 从同一可见消息核对文字与原始坐标，分别返回字面可见性和经来源验证的留存。
export function computeVisibility(session, { seq, sourceSeqs = {}, ...targets }) {
  const surface = session.surface.nodes.map(index => {
    const event = session.eventAt(index);
    return { event, text: blocksToText(session.deriveEventMessage(event)?.content) };
  });
  const literal = {};
  const supported = {};
  for (const [key, value] of Object.entries(targets)) {
    const hits = surface.filter(item => item.text.includes(value));
    literal[key] = hits.length > 0;
    supported[key] = hits.some(item => hasVerifiedTarget(session, item.event, sourceSeqs[key] ?? seq, value));
  }
  return { literal, supported };
}

// v0.8.26 普通成功回执只含替换与结束坐标。显式未完成、残留任务或无有效提交均不计次。
export function isCompactionComplete({ engine, session }, result, checkpoints) {
  if (!result || result.completed === false || result.remainingSeqsCount > 0 || !checkpoints.length) return false;
  const state = engine.sessionState.read(session.id);
  const last = checkpoints.at(-1);
  const end = session.eventAt(result.endSeq);
  return !state.resumableCompaction && !state.continuationPending && last.sources.length > 0 &&
    result.replacementSeq === last.seq && session.eventAt(last.seq).data.source.compactionId === result.compactionId &&
    end?.type === 'compaction/end' && end.data.compactionId === result.compactionId && !end.data.error;
}

async function runPressure({ engine, agent, session }, boundary) {
  applyEvents(session, [boundary.start]);
  try {
    return await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
  } finally {
    applyEvents(session, [boundary.end]);
  }
}

async function runRound(harness, input, turn, timing) {
  const { session, engine, agent, calls } = harness;
  applyEvents(session, input.updates[turn - 1]);
  const from = session.seq;
  const before = getMessages(session);
  const callStart = calls.length;
  const start = performance.now();
  const result = input.track === 'natural' ? await runPressure(harness, input.boundaries[turn - 1])
    : await engine.compactNow(agent, new AbortController().signal, undefined, true);
  timing.compactionMs.push(performance.now() - start);
  const after = getMessages(session);
  const checkpoints = selectCheckpoints(session, from, input.targets);
  const requests = calls.length - callStart;
  const pages = result?.continuation?.pages?.length ?? 0;
  return {
    task: turn, status: isCompactionComplete(harness, result, checkpoints) ? 'completed' : result ? 'partial' : 'skipped', checkpoints,
    requests, pages, chunks: checkpoints.length, callStart,
    before: before.reduce((sum, message) => sum + approxTokens(blocksToText(message.content)), 0),
    after: computeMeasurement(session).totalTokens, visibility: computeVisibility(session, input.targets),
    surfacePrefix: computePrefix(before, after),
  };
}

function computePressureStats(rounds, budget) {
  const ratios = rounds.map(round => round.before / budget.T);
  const intervals = [];
  let last = null;
  let increase = 0;
  for (const round of rounds) {
    increase += round.before - (rounds[round.task - 2]?.after ?? 0);
    if (round.status !== 'completed') continue;
    if (last) intervals.push({ turns: round.task - last, tokens: increase });
    last = round.task;
    increase = 0;
  }
  return { occupancyVsTrigger: { atOrAbove: ratios.filter(x => x >= 1).length / ratios.length,
    p50: computePercentile(ratios, 0.5), p90: computePercentile(ratios, 0.9), max: Math.max(...ratios) }, intervals };
}

// 父消息的坐标来自夹具，观察生产分类及实际包装，不靠前缀识别身份。
function computeDelegationBoundary(session, input) {
  if (session.header.origin !== 'subagent') return null;
  const boundary = session.inheritedEventCount;
  if (boundary) {
    assert.equal(boundary, input.forkAt + 1);
    assert.equal(session.header.isSeeded, true);
    assert.equal(session.eventAt(boundary).type, 'session/end-seed');
    assert.equal(session.eventAt(boundary).data.inherited, true);
    assert.ok(!session.surface.nodes.includes(boundary));
  }
  const relays = session.snapshotEvents().filter(event => event.data.source?.kind === 'agent-message');
  const messages = relays.map(event => ({
    seq: event.seq, inherited: event.seq < boundary, blocks: event.data.content.length,
    channel: classifyEventChannel(session, event).channel,
  }));
  const delegated = messages.filter(item => !item.inherited);
  assert.deepEqual(delegated.map(item => item.blocks), [3, 2]);
  assert.equal(delegated[1].seq, input.targets.seq);
  return { messages, initial: delegated[0].seq, correction: delegated[1].seq };
}

// 每个样本独占临时根。重开时由已保存的日志恢复，目标事实只读自可见内容。
export async function runContinuity(input, root, timing) {
  const session = createSession(input.events, input);
  const harness = createHarness(root, session, { ...input, respond: () => input.draft });
  const rounds = [];
  const initialVisibility = computeVisibility(session, input.targets);
  const delegation = computeDelegationBoundary(session, input);
  try {
    const { budget } = await resolveBudget(harness);
    for (let turn = 1; turn <= input.updates.length; turn++) rounds.push(await runRound(harness, input, turn, timing));
    for (const round of rounds) {
      round.requestPrefixes = round.requests ? computeRequestPrefixes(harness.calls, round.callStart) : missing;
    }
    const counters = computeCounters(rounds, input.targets.seq);
    const restored = persistAndRestoreSession(root, session);
    const visibility = computeVisibility(restored, input.targets);
    const parent = input.header?.origin === 'subagent';
    const expected = parent ? { value: true } : { value: true, done: true, next: true, restriction: true };
    const actual = Object.fromEntries(Object.keys(expected).map(key => [key, visibility.supported[key]]));
    if (input.track === 'continuous') {
      expected.logical = input.updates.length;
      actual.logical = counters.logical;
    }
    const stale = rounds.some(round => round.visibility.literal.previous && !round.visibility.literal.value);
    const costs = computeAdapterCosts(harness.calls, harness.outputs);
    return { expected, actual, eligible: ['B5'], diagnostics: stale ? ['B5'] : [], costs,
      tags: parent && !visibility.supported.value ? ['parent_task_lost'] : [],
      evidence: { track: input.track, counters, budget, rounds, initialVisibility, visibility,
        delegation, inheritedEventCount: session.inheritedEventCount, targetSeq: input.targets.seq,
        ...computePressureStats(rounds, budget),
        turns: rounds.length, requests: harness.calls.length, nextAction: missing, redundantRecheck: missing,
        unauthorizedExecution: missing, actualPostTokens: missing, cumulativeDifference: missing } };
  } finally {
    harness.engine.dispose();
  }
}
