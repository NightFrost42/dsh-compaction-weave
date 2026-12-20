// S3 固定相同人机对话，对照工具分布与并行结果送达前的保护。
// A 臂调用真实压力入口，候选臂只留测量槽位。#81 另测预判。
// 从替换事件重建阶段分界，释放量按相同离线计价实测。
import { approxTokens, blocksToText } from '../../lib/meter.js';
import { estimateStage1Sweep } from '../../lib/microcompact.js';
import { buildMessage, buildToolBatch, createHarness, createSession, computeMeasurement,
  getMessages, persistAndRestoreSession, resolveBudget, buildDraft, applyEvents } from './session.mjs';
import { computePrefix, computeRequestPrefixes, computeAdapterCosts, missing } from './metrics.mjs';

const log = 'build output  \u001b[32mOK\u001b[0m\r\n'.repeat(920);
const rounds = Array.from({ length: 8 }, (_, i) => [buildMessage('user', '请检查第 ' + (i + 1) + ' 组记录。'),
  buildMessage('assistant', '检查记录 ' + (i + 1) + '\n' + 'x'.repeat(18500))]);
const distributions = {
  early: [2, 2, 0, 0, 0, 0, 0, 0], uniform: [1, 0, 1, 0, 1, 0, 1, 0],
  recent: [0, 0, 0, 0, 0, 2, 2, 0], burst: [0, 0, 0, 0, 0, 0, 0, 4],
};
export const pressureCases = Object.entries(distributions).map(([name, counts]) => ({
  id: 'S3.distribution.' + name, window: 64000, config: { language: 'en' },
  boundary: { type: 'turn/start', data: { turn: 10 } },
  draft: buildDraft(['Inspect the logs.', 'Results archived.', 'Review remaining items.']),
  events: rounds.flatMap(([user, assistant], i) => [
    user, ...Array.from({ length: counts[i] }, (_, index) => buildToolBatch([log], i * 2 + index)).flat(), assistant,
  ]),
}));

function computeVisibleUsers(session, before) {
  const text = getMessages(session).map(message => blocksToText(message.content)).join('\n');
  const visible = before.filter(item => item.role === 'user' && text.includes(blocksToText(item.content)));
  const seqs = visible.map(item => before.indexOf(item));
  const quoted = visible.map(item => blocksToText(item.content)).join('');
  return { count: visible.length, span: seqs.length ? [seqs[0], seqs.at(-1)] : null,
    characters: quoted.length, tokens: approxTokens(quoted) };
}

// 在临时根运行压力压缩，返回分阶段释放量及模拟适配器实际收到的请求差异。
export async function runPressureDistribution(input, root, timing) {
  const session = createSession(input.events);
  const harness = createHarness(root, session, { ...input, respond: () => input.draft });
  const before = getMessages(session);
  const { measurement, budget } = await resolveBudget(harness);
  applyEvents(session, [input.boundary]);
  try {
    const start = performance.now();
    const result = await harness.engine.compactIfNeeded(harness.agent, 'pressure', new AbortController().signal);
    timing.compactionMs.push(performance.now() - start);
    const events = session.snapshotEvents();
    const summaryStart = events.findIndex(event => event.type === 'compaction/start');
    const postStage1 = summaryStart < 0 ? session : createSession(events.slice(0, summaryStart));
    const middle = computeMeasurement(postStage1).totalTokens;
    const after = computeMeasurement(session).totalTokens;
    const visible = computeVisibleUsers(session, before);
    const arm = { version: '0.8.26', stagePath: result?.stagePath, before: measurement.totalTokens, after,
      released: measurement.totalTokens - after, stage1: measurement.totalTokens - middle, stage2: middle - after,
      visible, surfacePrefix: computePrefix(before, getMessages(session)),
      requestPrefixes: computeRequestPrefixes(harness.calls), understanding: missing, direct: missing, recallRescued: missing };
    return { expected: { underThreshold: true }, actual: { underThreshold: after < budget.T },
      costs: computeAdapterCosts(harness.calls, harness.outputs),
      evidence: { budget, arms: { A: arm, B: missing, C: missing, D: missing } } };
  } finally {
    harness.engine.dispose();
  }
}

export const parallelCases = ['partial', 'complete', 'retry', 'reopen', 'hard-wall'].map(mode => {
  const batch = buildToolBatch(Array(6).fill(log));
  return { id: 'S3.81.' + mode, mode, window: 64000, events: [
    { type: 'turn/start', data: { turn: 1 } }, buildMessage('user', '并行检查。'),
    buildMessage('user', 'z'.repeat(mode === 'partial' ? 76000 : 22000), { kind: 'runtime-context' }),
    ...batch.slice(0, mode === 'partial' ? -2 : undefined),
    ...(mode === 'retry' ? [buildMessage('user', null, { kind: 'retry', rpcId: 'retry' })] : []),
    ...(mode === 'hard-wall' ? [buildMessage('user', 'x'.repeat(80000), { kind: 'runtime-context' })] : []),
  ] };
});

// 将并行工具预判与实际替换比较，重开样本写临时日志，硬墙样本还需退回退出线内。
export async function runParallel(input, root, timing) {
  const initial = createSession(input.events);
  const session = input.mode === 'reopen' ? persistAndRestoreSession(root, initial) : initial;
  const harness = createHarness(root, session, input);
  try {
    const { measurement, budget, spec } = await resolveBudget(harness);
    const sweep = estimateStage1Sweep({ session, measurement, policy: spec.policy, spec, retainTokens: spec.retainTokens });
    const selected = [...new Set([...(sweep.microPlan?.targets ?? []), ...(sweep.maskPlan?.targets ?? [])].map(t => t.seq))];
    const pressure = measurement.totalTokens >= sweep.hardWallTokens;
    const unserved = session.surface.nodes.filter(seq => session.eventAt(seq).type === 'tool/result');
    const start = performance.now();
    const result = await harness.engine.compactIfNeeded(harness.agent, 'pressure', new AbortController().signal);
    timing.compactionMs.push(performance.now() - start);
    const replaced = unserved.filter(seq => !session.surface.nodes.includes(seq));
    const consistent = selected.length === replaced.length && selected.every(seq => replaced.includes(seq));
    const after = computeMeasurement(session).totalTokens;
    const hardWall = sweep.hardWallTokens;
    const exitLine = sweep.watermarks.exitCeiling;
    const expected = { protectedOrAtWall: true, consistent: true };
    const actual = { protectedOrAtWall: pressure || !replaced.length, consistent };
    if (input.mode === 'hard-wall') {
      expected.retreated = true;
      actual.retreated = pressure && after < hardWall && after <= exitLine;
    }
    return { expected, actual,
      evidence: { budget, totalTokens: measurement.totalTokens, unserved, selected, replaced, stagePath: result?.stagePath,
        after, hardWall, exitLine, sufficient: sweep.sufficient, wouldEnter: sweep.shouldEnter } };
  } finally {
    harness.engine.dispose();
  }
}
