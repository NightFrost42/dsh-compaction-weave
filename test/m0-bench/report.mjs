// 按冻结样本聚合两层结果、计量范围和失败明细，渲染审计摘要。
// 基线只与自身配对，不推断候选收益。反事实排障与正式成绩隔离。
// 纯构造，计时、诊断消息和临时路径不得混入确定性比较。
import { computeQuality, computeFailurePairs, missing } from './metrics.mjs';

export const baseline = {
  version: '0.8.26', commit: 'e606cf34c54213a0c7a067cebd809bc671419ea8',
  hosts: ['0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.4'],
  mode: 'offline_deterministic_adapter', discovery: 'A', manifest: 'test/m0-bench/sha256.json',
  digest: 'SHA-256 UTF-8 JSON.stringify({fixture,configuration})',
};

const deferred = {
  parentDelegation: 'M3', questionAndRetry: 'M3', entryClosure: 'M5',
  prewarm: {
    status: 'deferred', scope: 'SessionMemoryManager instance, rolling 1h across sessions', limit: 1500000,
    candidates: ['fold reservation / actual input settlement', 'full input reservation and settlement',
      'equivalent uncached input reservation and settlement, 0.15 weight is illustrative only'],
  },
};

function buildScenario(rows, scenario) {
  const group = rows.filter(row => row.id.startsWith(scenario + '.'));
  const failures = group.filter(row => row.failures.length).length;
  return { scenario, samples: group.length, failures, quality: computeQuality(group) };
}

const stopScope = 'comparison.stop=false 仅覆盖自动样本配对，不含工程契约与人工治理项。';
const prefixScope = 'surfacePrefix 比较会话表面。requestPrefixes 按适配器请求序号与紧邻的前一请求比较，缺少实测对照时标记 not_measured。';

// 汇总样本为确定性报告，配对缺失或指纹改变时抛错，不落盘。
export function buildReport(rows) {
  const failures = rows.filter(row => row.failures.length).map(row => ({
    id: row.id, sha256: row.sha256, expected: row.expected, actual: row.actual,
    failures: row.failures, diagnostics: row.diagnostics, outcome: row.outcome, tags: row.tags,
    errorCode: row.errorCode, subReason: row.subReason, context: 'samples/' + row.id + '/evidence',
  }));
  const scenarios = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'].map(id => buildScenario(rows, id));
  return {
    baseline, scenarios, quality: computeQuality(rows), samples: rows, failures,
    comparison: { reference: 'self', scope: stopScope, ...computeFailurePairs(rows, rows) },
    costScope: {
      prefixScope,
      offline_estimate: 'Weave approxTokens, UTF-8 bytes. Per-fixture size is distinct from request volume.',
      provider_usage: missing, actual_bill: missing, chargedFailures: missing, chargedRetries: missing,
      unusedPrewarm: missing, postCompactionRecall: missing, cacheHitRate: missing,
      followup: { cumulativeDifferenceByTurn: { 3: null, 5: null, 10: null, 20: null, endpoint: null },
        breakEvenTurn: null, reversed: null, status: missing },
    },
    modelOnly: { answerAccuracy: missing, voluntaryRecall: missing, attentionDecay: missing,
      firstStep: missing, redundantWork: missing, necessaryDiskChecks: missing },
    toolArms: { A: 'v0.8.26', B: 'A + tool-preview', C: 'B + older tools first', D: 'B + recent human soft target' },
    deferred, diagnostic_only: [],
  };
}

function buildCounterLines(rows) {
  return rows.filter(row => row.evidence.counters).map(({ id, evidence }) => {
    const { logical, generations, levels } = evidence.counters;
    const status = levels.map(level => level.status).join(' | ');
    return '| ' + [id, logical, generations, status].join(' | ') + ' |';
  });
}

// 主报告和各轮性能数据转为 Markdown 文本，由调用方负责写入。
export function buildMarkdown(report) {
  const { deterministic: data, runs, verification } = report;
  const { scenarios, samples, failures, quality } = data;
  const summary = scenarios.map(group => '| ' + [group.scenario, group.samples, group.failures].join(' | ') + ' |');
  const diagnosticLines = Object.entries(quality.diagnostics).map(([key, value]) =>
    '| ' + [key, value.name, value.count, value.denominator].join(' | ') + ' |');
  const times = runs.map((run, i) => '| ' + [i + 1, run.wallMs.toFixed(1), run.cpuMs.toFixed(1),
    run.compactionMs.toFixed(1), run.loopP95Ms.toFixed(2), run.loopMaxMs.toFixed(2)].join(' | ') + ' |');
  const failed = failures.map(row => '| ' + [row.id, row.failures.join(', '), row.errorCode ?? '—',
    row.subReason ?? row.tags.join(', ')].join(' | ') + ' |');
  return [
    '# Weave v0.8.26 离线冻结基线', '', baseline.commit, '',
    '方式 A。运行 node test/m0-bench/run-baseline.mjs --verify-determinism。逐字段比较结果为 ' + verification.status + '。',
    '共 ' + samples.length + ' 个样本，' + failures.length + ' 个有偏差或 B4/B5/B6 标记。基线与自身配对，未评估候选。',
    stopScope, prefixScope,
    '固定草稿只测检查点风险。真实任务 not_measured 共 ' + quality.outcomes.not_measured +
      ' 项，有效分母 ' + quality.measured + '。实盘用量、账单、主动回查、后续执行和大窗注意力均为 not_measured。', '',
    '| 场景 | 样本 | 偏差或风险 |', '|---|---:|---:|', ...summary, '',
    '## 逻辑压缩与目标事实继承', '',
    '| 样本 | 逻辑次数 | 继承代数 | 1 | 3 | 5 | 10 |', '|---|---:|---:|---|---|---|---|', ...buildCounterLines(samples), '',
    '目标事实按来源和可见正文追踪。档位须在对应次序同时达到目标代数。自然轨保留原始触发结果。', '',
    '| 标记 | 诊断 | 数量 | 适用样本 |', '|---|---|---:|---:|', ...diagnosticLines, '',
    '## 非确定性测量', '',
    '| 轮次 | 墙钟 ms | CPU ms | 压缩等待 ms | 循环 P95 ms | 循环最大 ms |', '|---|---:|---:|---:|---:|---:|', ...times, '',
    '各样本的取消、回查与压缩耗时见 JSON 的 runs。完整坐标、预算、输入哈希和三栏计费见 deterministic.samples。',
    '工具 B/C/D 只登记候选。全局预热额度的三种计量定义延期。SQLite 仅测能力接口与恢复限制。', '',
    '## 保留的失败样本', '',
    '| ID | 偏差与诊断 | 错误码 | 细因 |', '|---|---|---|---|', ...failed, '',
  ].join('\n');
}
