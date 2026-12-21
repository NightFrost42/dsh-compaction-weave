// Replay the per-manager rolling quota with synthetic times and token counts.
// No adapters, network or production configuration changes. Only report files are written.
// R103 keeps calculated volume separate from provider measurements and billing.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { computeBundleSourceSha256, projectRoot } from '../../scripts/build-bundles.mjs';
import {
  SessionMemoryManager, DEFAULT_GLOBAL_BG_BUDGET_WINDOW_MS as hour,
  DEFAULT_GLOBAL_BG_MAX_INPUT_TOKENS_PER_WINDOW as limit,
  DEFAULT_GLOBAL_BG_MAX_CALLS_PER_WINDOW as callLimit,
} from '../../lib/session-memory.js';
import { DEFAULT_CONFIG, resolveEffectiveMinimumReductionRatio } from '../../lib/config.js';
import { resolveEffectiveCompactSpec } from '../../lib/window.js';

const directory = join(projectRoot, '.local', 'm5-verify');
const minute = 60000;
const candidates = [
  { name: '① 折叠预占', mode: 'fold' },
  { name: '② 完整输入', mode: 'full' },
  ...[0.10, 0.15, 0.25].map(weight => ({ name: '③ ' + weight.toFixed(2) + '×', mode: 'weighted', weight })),
];

function buildWorkload(name, window, fullRequestInputTokens, cacheReadTokens, unlocked = false) {
  const policy = unlocked ? { ...DEFAULT_CONFIG, largeWindowSoftCapTokens: 0 } : DEFAULT_CONFIG;
  const spec = resolveEffectiveCompactSpec({
    policy, safetyWindow: window, adapterWindow: window, rawReserved: 8192, windowSource: 'adapter',
  });
  return {
    name, window, workingWindow: spec.workingWindow, thresholdTokens: spec.thresholdTokens,
    minimumReductionRatio: resolveEffectiveMinimumReductionRatio(policy, spec),
    largeWindowSoftCapTokens: policy.largeWindowSoftCapTokens,
    preservePrefixCache: cacheReadTokens > 0,
    shadowedTokenCount: fullRequestInputTokens - cacheReadTokens, fullRequestInputTokens, cacheReadTokens,
  };
}

const soft = buildWorkload('1M 默认', 1000000, 340000, 220000);
const heavy = buildWorkload('1M 解锁', 1000000, 520000, 400000, true);
const separate = buildWorkload('独立摘要', 1000000, 120000, 0);
const small = buildWorkload('200K 常规', 200000, 100000, 40000);
assert.deepEqual([hour, limit, soft.workingWindow, soft.thresholdTokens, soft.minimumReductionRatio],
  [3600000, 1500000, 500000, 400000, 0.35]);
assert.equal(heavy.workingWindow, 1000000);

function computeCharges(candidate, work) {
  const { shadowedTokenCount, fullRequestInputTokens, cacheReadTokens } = work;
  const settled = candidate.mode === 'weighted'
    ? Math.round(fullRequestInputTokens - cacheReadTokens + candidate.weight * cacheReadTokens)
    : fullRequestInputTokens;
  return { reserved: candidate.mode === 'fold' ? shadowedTokenCount : settled, settled };
}

function tryReserve(manager, now, charges) {
  try {
    return manager._reserveGlobalBudget(now, charges.reserved);
  } catch (error) {
    if (error.code !== 'SESSION_MEMORY_GLOBAL_BUDGET') throw error;
    return null;
  }
}

function readRemaining(manager, now) {
  return limit - manager._checkGlobalBudget(now).usedTokens;
}

// Competing sessions can both reserve before either receives usage.
function runHour(candidate, mixed, primary) {
  const manager = new SessionMemoryManager({});
  const schedule = mixed ? [primary, small] : [primary];
  const events = [];
  let firstRejected = null;
  let afterTwo;
  for (let step = 0; step < 60; step++) {
    const now = step * minute;
    const batch = mixed && step < 2 ? [primary] : schedule;
    const pending = [];
    for (const work of batch) {
      const charges = computeCharges(candidate, work);
      const entry = tryReserve(manager, now, charges);
      const attempt = events.length + 1;
      if (entry) pending.push({ entry, charges });
      else firstRejected ??= attempt;
      events.push({ attempt, minute: step, request: work.name, ...charges, admitted: Boolean(entry) });
    }
    for (const { entry, charges } of pending) {
      manager._reconcileGlobalBudget(entry, { inputTokens: charges.settled });
    }
    if (step === 1) afterTwo = readRemaining(manager, now);
    if (!pending.length) break;
  }
  const accepted = events.filter(event => event.admitted);
  const beforeExpiry = readRemaining(manager, hour - 1);
  const atExpiry = readRemaining(manager, hour);
  assert.equal(atExpiry - beforeExpiry, accepted[0].settled);
  const remainingAfterAllExpire = readRemaining(manager, hour + events.at(-1).minute * minute);
  assert.equal(remainingAfterAllExpire, limit);
  assert.ok(firstRejected && accepted.length <= callLimit);
  return {
    scenario: mixed ? '双会话' : primary.name, candidate: candidate.name,
    firstRejected, allowedPerHour: accepted.length, afterTwo, beforeExpiry, atExpiry,
    releasedAt60Min: atExpiry - beforeExpiry, remainingAfterAllExpire,
    smallAccepted: accepted.filter(event => event.request === small.name).length,
    smallFitsAfterTwo: mixed ? afterTwo >= computeCharges(candidate, small).reserved : null,
    fullInputTokens: accepted.reduce((sum, event) => sum + (event.request === small.name ? small : primary).fullRequestInputTokens, 0),
    events,
  };
}

const rows = [soft, heavy, null, separate].flatMap(work =>
  candidates.map(candidate => runHour(candidate, work === null, work ?? heavy)));
const mixed = rows.find(row => row.scenario === '双会话' && row.candidate === candidates[0].name);
assert.equal(mixed.afterTwo, 460000);
assert.ok(mixed.smallFitsAfterTwo && mixed.smallAccepted >= 1);
const recommendation = '建议 v0.9.0 维持现行默认。折叠预占允许临界请求进入，对账后可能超额。完整输入预占可限制本组峰值，但会提前拒绝大请求。缓存折价缺少实际命中和账单证据，暂不纳入生产。';
const report = {
  sourceSha256: computeBundleSourceSha256(),
  offline_estimate: { limit, callLimit, hour, workloads: [soft, heavy, small, separate], candidates, rows },
  provider_usage: 'not_measured', actual_bill: 'not_measured', recommendation,
};

function buildReport() {
  return [
    '# M5 全局预热额度离线对照', '', 'sourceSha256 = ' + report.sourceSha256, '',
    '| offline_estimate | provider_usage | actual_bill |', '|---|---|---|',
    '| 下表全部为合成请求与模拟对账 | not_measured | not_measured |', '',
    '每个工况和候选独立创建 SessionMemoryManager。滚动 60 分钟上限 1,500,000 tokens、24 次。仅测实例级准入，不模拟单会话冷却、每轮次数限制或真实模型。',
    '1M 默认工作窗 500K、触发 400K、释放比例 0.35。解锁设 largeWindowSoftCapTokens = 0。两者保留前缀，折叠 120K，完整输入与模拟缓存读分别为 340K / 220K、520K / 400K。独立摘要不保前缀，输入 120K。',
    '候选①按折叠量预占，再用模拟 inputTokens 对账。②统一按完整输入。③按未缓存量加缓存读乘假设权重统一计量。所有缓存读和权重均为离线假设。',
    '每分钟每会话一次，整批拒绝即停止。双会话前两分钟各发一次解锁请求，之后每分钟先重后轻同时预占，再一起对账。200K 会话假设输入 100K，其中缓存读 40K。首次拒绝按跨会话总序号记录。同批重请求拒绝后，小请求仍可通过。',
    '余额单位为候选口径的 token，负值代表对账超出额度。60 分钟处只释放第 0 分钟记录，最后一条到期后余额均恢复到 1,500,000。', '',
    '| 工况 | 候选 | 首拒序号 | 准入次数/h | 小会话准入 | 两次后余额 | 到期前余额 | 60 分钟释放 | 释放后余额 | 完整输入量 |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...rows.map(row => '| ' + [row.scenario, row.candidate, row.firstRejected, row.allowedPerHour,
      row.smallFitsAfterTwo === null ? '—' : row.smallAccepted, row.afterTwo, row.beforeExpiry,
      row.releasedAt60Min, row.atExpiry, row.fullInputTokens].join(' | ') + ' |'),
    '', recommendation, '',
  ].join('\n');
}

await mkdir(directory, { recursive: true });
const file = join(directory, 'm5-preheat-quota');
await writeFile(file + '.json', JSON.stringify(report, null, 2) + '\n');
await writeFile(file + '.md', buildReport());
console.log(buildReport());

