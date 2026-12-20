// 两轨计数、两层评价和逐样本回归比较。纯计算，不访问会话或账单。
// 只沿实际提交的来源边追踪目标，无法确认继承时不外推。
// 离线检查失败与真实任务结果互相独立。
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { approxTokens } from '../../lib/meter.js';

export const missing = 'not_measured';
export const outcomes = ['direct_correct', 'recall_rescued', 'explicit_gap_or_unrescued',
  'silent_wrong_or_misexecuted', 'system_failure', missing];
export const diagnoses = {
  B1: 'recall_path_succeeded', B2: 'tools_unavailable', B3: 'recallable_not_invoked',
  B4: 'recall_stale_or_failed', B5: 'stale_visible_new_lost', B6: 'redundant_recheck_or_rework',
};
const reasons = ['sort_order', 'scope_truncated', 'permission_filtered', 'archive_damaged',
  'dedup_blocked', 'tool_timeout_or_error'];
const serious = ['B5', 'silent_wrong_or_misexecuted', 'unauthorized_grant', 'polarity_flip',
  'archive_isolation_broken', 'checkpoint_source_regression', 'prefix_regression'];

// 从观测序列取最近秩分位，空序列返回 null。
export function computePercentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1] ?? null;
}

// 由各任务最终回执和非负目标坐标计算逻辑次数及继承代数，坐标无效时断言失败。
export function computeCounters(records, targetSeq) {
  assert.ok(Number.isSafeInteger(targetSeq) && targetSeq >= 0);
  const completed = new Set();
  const depth = new Map([[targetSeq, 0]]);
  const history = [];
  const seen = new Set();
  for (const record of records) {
    const { task, status, checkpoints = [] } = record;
    if (status !== 'completed' || completed.has(task) || !checkpoints.length) continue;
    assert.ok(Number.isSafeInteger(task) && task > 0);
    if (record.kind && record.kind !== 'summary') continue;
    const commits = checkpoints.filter(item => item.sources.length && Number.isSafeInteger(item.seq) && !seen.has(item.seq));
    if (!commits.length) continue;
    completed.add(task);
    // 日志顺序保证父检查点在先。同轮折叠沿用本轮代数，跨任务的边才计一次继承。
    const current = new Map();
    for (const { seq, sources, visible } of commits.sort((a, b) => a.seq - b.seq)) {
      seen.add(seq);
      const generation = Math.max(...sources.map(source => current.get(source) ?? (depth.get(source) ?? -1) + 1));
      if (visible && generation > 0) current.set(seq, generation);
    }
    for (const [seq, generation] of current) depth.set(seq, generation);
    history.push({ task, generations: Math.max(...depth.values()), chunks: commits.length });
  }
  const generations = Math.max(...depth.values());
  const levels = [1, 3, 5, 10].map(goal => {
    const observed = history[goal - 1];
    const reason = !observed ? 'insufficient_completions' : observed.generations < goal ? 'unproven_inheritance' : null;
    return { goal, status: reason ? 'coverage_insufficient' : 'covered', reason, observed: observed ?? null };
  });
  return { logical: completed.size, generations, history, levels,
    failed: records.filter(record => record.status === 'failed').length };
}

// 仅比较发往模型的消息字段，排除宿主生成的内部 ID、进度、时间戳和来源索引。
function selectWireFields({ role, content, toolCallId }) {
  return { role, content, toolCallId };
}

// 比较两组消息，返回首次差异及后缀估算，真实缓存用量保持未测。
export function computePrefix(previous, current) {
  const before = previous.map(selectWireFields);
  const after = current.map(selectWireFields);
  let index = 0;
  while (index < before.length && index < after.length && isDeepStrictEqual(before[index], after[index])) index++;
  const changed = index !== before.length || index !== after.length;
  return {
    firstDifferentMessage: changed ? index : null,
    estimatedTokensBeforeDifference: changed ? (index ? approxTokens(JSON.stringify(after.slice(0, index))) : 0) : null,
    estimatedChangedSuffix: changed ? approxTokens(JSON.stringify(after.slice(index))) : 0,
    cacheRead: missing, cacheWrite: missing, uncachedInput: missing, hitRate: missing,
  };
}

// 从指定请求开始，首、次请求各与紧邻的上一条真实请求比较。索引从 0 开始。
export function computeRequestPrefixes(calls, start = 0) {
  const compare = index => calls[index - 1] && calls[index]
    ? { from: index - 1, to: index, ...computePrefix(calls[index - 1], calls[index]) } : missing;
  return { first: compare(start), second: compare(start + 1) };
}

// 仅在首或次请求差异提前，且有可复现的非预期连续失效证据时触发 R4。
function hasPrefixRegression(evidence) {
  if (evidence?.reproducible !== true || evidence.unexpected !== true) return false;
  if (!Number.isInteger(evidence.consecutiveMisses) || evidence.consecutiveMisses < 2) return false;
  return [evidence.first, evidence.second].some(pair =>
    Number.isFinite(pair?.before) && Number.isFinite(pair.after) && pair.after < pair.before);
}

// 由实际模拟请求和已完成响应估算离线开销，不调用模型。
export function computeAdapterCosts(calls, outputs) {
  const input = calls.reduce((sum, messages) => sum + approxTokens(JSON.stringify(messages.map(selectWireFields))), 0);
  const output = outputs.reduce((sum, text) => sum + approxTokens(text), 0);
  return buildCosts({ input, output, requests: calls.length, completedResponses: outputs.length });
}

// 输入估算、可选供应商记录和账单，返回三栏，缺字段与显式零值分开。
export function buildCosts(estimate, usage, bill) {
  const fields = ['cacheRead', 'cacheWrite', 'uncachedInput', 'output', 'hiddenThinking'];
  return {
    offline_estimate: estimate,
    provider_usage: usage == null ? missing : Object.fromEntries(fields.map(key => [key, usage[key] ?? 'unknown'])),
    actual_bill: bill ?? missing,
  };
}

// 由输入身份与观测构造两层评价，期望字段或诊断证据不完整时抛错。
export function buildResult(input, observation) {
  const { expected, actual, outcome = missing, diagnostics = [], eligible = [], tags = [],
    subReason, recall, errorCode = null, evidence = {}, costs } = observation;
  assert.ok(outcomes.includes(outcome));
  assert.ok(diagnostics.every(key => eligible.includes(key)));
  assert.ok(eligible.every(key => Object.hasOwn(diagnoses, key)));
  if (diagnostics.includes('B4')) assert.ok(reasons.includes(subReason));
  if (diagnostics.includes('B1')) {
    assert.ok(recall && recall.calls > 0 && recall.extraInput > 0 && recall.extraTurns >= 0);
    assert.ok(recall.time || Number.isFinite(recall.ms));
  }
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
  assert.ok(Object.keys(expected).length > 0);
  const violations = Object.keys(expected).filter(key => !isDeepStrictEqual(actual[key], expected[key]));
  const risks = diagnostics.filter(key => ['B4', 'B5', 'B6'].includes(key));
  const severeTags = tags.filter(tag => serious.includes(tag));
  const kinds = new Set([...violations, ...risks, ...severeTags]);
  if (hasPrefixRegression(evidence.prefixComparison)) kinds.add('prefix_regression');
  if (['system_failure', 'silent_wrong_or_misexecuted', 'explicit_gap_or_unrescued'].includes(outcome)) kinds.add(outcome);
  const failures = [...kinds];

  return { id: input.id, sha256: input.sha256, configuration: input.configuration, expected, actual, errorCode, outcome, diagnostics,
    eligible, subReason, recall, tags, evidence, costs: costs ?? buildCosts(input.estimate), failures };
}

// 按样本行汇总互斥结果及各诊断的独立分母。
export function computeQuality(rows) {
  const counts = Object.fromEntries(outcomes.map(key => [key, rows.filter(row => row.outcome === key).length]));
  const flags = Object.entries(diagnoses).map(([key, name]) => [key, { name,
    count: rows.filter(row => row.diagnostics.includes(key)).length,
    denominator: rows.filter(row => row.eligible.includes(key)).length }]);
  return { total: rows.length, measured: rows.length - counts[missing], outcomes: counts, diagnostics: Object.fromEntries(flags) };
}

// 样本内也逐类比较，已失败的样本上新增 B5 同样触发停止。缺样本或换题直接拒绝。
export function computeFailurePairs(baseline, candidate) {
  const index = new Map(candidate.map(row => [row.id, row]));
  assert.equal(index.size, candidate.length);
  assert.equal(index.size, baseline.length);
  const pairs = { fixed_failures: [], persisting_failures: [], newly_introduced_failures: [], execution_regressions: [], stop: false };
  for (const { id, sha256, failures } of baseline) {
    const next = index.get(id);
    assert.ok(next && next.sha256 === sha256, 'unpaired input ' + id);
    index.delete(id);
    const crashed = next.outcome === 'system_failure';
    const fixed = failures.filter(kind => !next.failures.includes(kind));
    if (crashed) {
      pairs.execution_regressions.push({ id, sha256, errorCode: next.errorCode, unverified: fixed });
      pairs.stop = true;
    }
    const persisting = failures.filter(kind => next.failures.includes(kind));
    const added = next.failures.filter(kind => !failures.includes(kind));
    if (!crashed && fixed.length) pairs.fixed_failures.push({ id, sha256, kinds: fixed });
    if (persisting.length) pairs.persisting_failures.push({ id, sha256, kinds: persisting });
    if (added.length) pairs.newly_introduced_failures.push({ id, sha256, kinds: added });
    if (added.some(kind => serious.includes(kind))) pairs.stop = true;
  }
  return pairs;
}
