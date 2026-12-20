// S6 通过引擎解析真实路由，再把同一计价表交给前后台选区。
// #75 按完整请求 token 校验边界，不改生产阈值。
// 不调度预热，不运行跨会话额度实验。
import assert from 'node:assert/strict';
import { JIT_HIGH_WATER_RATIO } from '../../lib/session-memory.js';
import { selectCompactableRange } from '../../lib/region.js';
import { measureSummaryRange, planSummaryRange } from '../../lib/summary-budget.js';
import { buildMessage, buildToolBatch, createSession, createHarness, resolveBudget } from './session.mjs';
import { readPrivateExports } from './private-exports.mjs';

const { resolveRetainTokens } = await readPrivateExports('session-memory.js', ['resolveRetainTokens']);
const header = { type: 'session/header', data: { id: 'route' } };

function buildRoute(window, maxTokens, count) {
  const events = Array.from({ length: count }, (_, i) => buildMessage(i % 2 ? 'assistant' : 'user', 'item ' + i));
  return { id: 'S6.route.' + [window, maxTokens, count].join('.'), events: [header, ...events],
    window, maxTokens, unitCost: 3000, config: count === 2 ? {} : { windowProviderMap: { 'p/m': 200000 } } };
}

export const routeCases = [
  buildRoute(1000000, 128000, 38), buildRoute(1000000, 128000, 40), buildRoute(1000000, 8192, 38),
  ...[255999, 256000, 256001, 511999, 512000, 512001].map(window => buildRoute(window, 8192, 2)),
  ...[8192, 64000, 128000].map(reserve => buildRoute(1000000, reserve, 2)),
];

// 使用临时引擎解析预算，返回同一输入的前后台范围，不启动预热。
export async function runRoute(input, root) {
  const session = createSession(input.events, input);
  const harness = createHarness(root, session, input);
  try {
    const { spec, measurement, budget } = await resolveBudget(harness);
    const background = resolveRetainTokens(harness.engine, session, harness.agent, measurement, spec.policy);
    const selectRange = retain => selectCompactableRange(session, measurement, retain);
    const evidence = { budget, rawReserve: spec.rawReservedCompletionTokens, source: spec.windowSource,
      totalTokens: measurement.totalTokens, background, foregroundRange: selectRange(spec.retainTokens),
      highWaterRatio: JIT_HIGH_WATER_RATIO, triggerReached: measurement.totalTokens >= budget.T,
      backgroundRange: selectRange(background), scheduled: false };
    return { evidence, expected: { retain: budget.retainTokens, range: evidence.foregroundRange },
      actual: { retain: background, range: evidence.backgroundRange } };
  } finally {
    harness.engine.dispose();
  }
}

const payload = 'evidence '.repeat(1500);
// 该输入的完整请求另有 795 token 固定开销。执行时以生产测量复核，漂移直接报错。
const tokenEvents = [buildMessage('assistant', payload), buildMessage('assistant', payload)];
export const waveCases = [
  ...[159999, 160000, 160001].map(tokens => ({
    id: 'S6.75.tokens' + tokens, events: tokenEvents, tokens, price: tokens - 795,
  })),
  ...[47, 48, 49].map(count => ({
    id: 'S6.75.messages' + count, events: Array.from({ length: count }, (_, i) =>
      [buildMessage('user', 'task ' + i), buildMessage('assistant', 'abc '.repeat(120))]).flat(), count,
  })),
  { id: 'S6.75.balanced', events: buildToolBatch([payload]), price: 360000 },
];

// 按冻结计价计算分波结果，边界计量漂移直接报错。
export function runWave(input) {
  const session = createSession(input.events);
  const range = { start: 0, end: session.surface.nodes.at(-1) };
  const options = { boundedWave: true, language: 'en',
    pricedInput: seqs => Math.floor((input.price ?? 0) * seqs.length / session.surface.nodes.length) };
  const { inputTokens } = measureSummaryRange(session, range, options);
  if (input.tokens) assert.equal(inputTokens, input.tokens);
  if (!input.tokens && !input.count) assert.ok(inputTokens > 160000);
  const plan = planSummaryRange(session, range, null, options);
  const selectedUsers = session.surface.nodes.filter(seq => seq <= plan.end && session.eventAt(seq).type === 'user/message');
  return { expected: { split: input.count > 48 || input.tokens > 160000 },
    actual: { split: plan.end !== range.end }, evidence: { inputTokens, range, end: plan.end, selectedUsers: selectedUsers.length } };
}
