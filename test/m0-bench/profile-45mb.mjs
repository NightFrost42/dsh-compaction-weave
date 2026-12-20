// Offline status polling profile. Use the in-process RPC and disposable session, never a live model.
// Run with node test/m0-bench/profile-45mb.mjs outside the fast suite.
// Equal fixed windows separate loading costs from the card's chained timers. Only metrics leave scratch.
import assert from 'node:assert/strict';
import { mkdtempDisposable, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { freezeContinuation } from '../../lib/continuation-pending.js';
import { buildMessage, createHarness, createSession } from './session.mjs';
import { createStatusReader } from './pending.mjs';

const windows = [
  { name: 'active', interval: 500, duration: 5500 },
  { name: 'idle', interval: 3000, duration: 10500 },
];
const round = value => Math.round(value * 100) / 100;

// Nearest-rank percentiles keep the small idle sample count visible.
function computeLatency(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = p => round(sorted[Math.ceil(sorted.length * p) - 1]);
  return { count: values.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

// Arm the delay monitor before synchronous work and allow its final sample to fire.
async function runMeasuredStage(name, run) {
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  await delay(12);
  const cpu = process.cpuUsage();
  const start = performance.now();
  const value = await run();
  const wallMs = round(performance.now() - start);
  const used = process.cpuUsage(cpu);
  await delay(12);
  loop.disable();
  const loopMs = { p50: round(loop.percentile(50) / 1e6), p95: round(loop.percentile(95) / 1e6), max: round(loop.max / 1e6) };
  return { value, stage: { name, wallMs, cpuMs: round((used.user + used.system) / 1000), loopMs } };
}

// Like the client, schedule the next poll only after the previous response has settled.
async function runPollWindow(readStatus, { interval, duration }) {
  const times = [];
  const until = performance.now() + duration;
  while (readStatus && performance.now() + interval < until) {
    await delay(interval);
    const start = performance.now();
    const status = await readStatus();
    times.push(performance.now() - start);
    assert.equal(status?.verificationState, 'verified_valid');
  }
  await delay(Math.max(0, until - performance.now()));
  return computeLatency(times);
}

async function runScenario(root, file, open) {
  const stages = [];
  const runStage = async (name, fn) => {
    const { value, stage } = await runMeasuredStage(name, fn);
    stages.push(stage);
    return value;
  };
  const events = await runStage('load-jsonl', async () => (await readFile(file, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line)));
  const session = await runStage('surface', () => createSession(events));
  const harness = createHarness(root, session);
  const { engine } = harness;
  try {
    const measurement = await runStage('measure', () => engine._measure(session));
    assert.ok(measurement.totalTokens > 0);
    const seqs = session.surface.nodes.slice(1, -1);
    await runStage('freeze', () => freezeContinuation(engine.sessionState, session, seqs, 4096));
    const readStatus = createStatusReader(root, harness);
    await runStage('state-read', () => engine.sessionState.read(session.id));
    for (const window of windows) {
      const rpcMs = await runStage(window.name, () => runPollWindow(open ? readStatus : null, window));
      stages.at(-1).rpcMs = rpcMs;
    }
    // Outside the timing windows, prove that verification really examines the frozen message bodies.
    session.eventAt(1).data.content[0].text += '!';
    assert.equal((await readStatus()).verificationState, 'source_changed');
    assert.equal(harness.calls.length, 0);
    return { card: open ? 'open' : 'closed', nodes: session.surface.nodes.length, pending: seqs.length,
      stages, cpuOrder: stages.toSorted((a, b) => b.cpuMs - a.cpuMs).map(stage => stage.name) };
  } finally {
    engine.dispose();
  }
}

function buildMarkdown(report) {
  const format = stats => stats ? [stats.p50, stats.p95, stats.max].join(' / ') : '—';
  const rows = report.scenarios.flatMap(group => group.stages.map(stage => [
    group.card, stage.name, stage.wallMs, stage.cpuMs, format(stage.loopMs), stage.rpcMs?.count ?? 0, format(stage.rpcMs),
  ].join(' | ')));
  return [
    '# M1 合成会话剖析', '',
    report.node + ' · ' + report.bytes + ' B · ' + report.scenarios[0].nodes + ' 节点，冻结 ' + report.scenarios[0].pending + ' 节点。',
    '离线临时 JSONL。关闭与打开分别重载。活动窗口 5.5 s，闲置窗口 10.5 s。打开时按 500 / 3000 ms 串行定时。两组均在计时后验证原地改文。',
    '耗时单位为 ms。循环延迟按 5 ms 分辨率采样，RPC 为进程内 status 往返。短阶段和低频 RPC 样本少，P95 可能等于最大值。', '',
    '| 卡片 | 阶段 | 墙钟 | CPU | 循环 P50 / P95 / max | RPC 次数 | RPC P50 / P95 / max |',
    '|---|---|---:|---:|---:|---:|---:|',
    ...rows.map(row => '| ' + row + ' |'), '',
    ...report.scenarios.map(group => group.card + ' 组 CPU 降序为 ' + group.cpuOrder.join(' > ') + '。'), '',
    report.conclusion, '', '复跑命令为 `node test/m0-bench/profile-45mb.mjs`。', '',
  ].join('\n');
}

// Keep the comparison observational. A long RPC alone does not prove a blocked event loop.
function buildConclusion([closed, open]) {
  const peak = group => Math.max(...group.stages.slice(-2).map(stage => stage.loopMs.max));
  const delta = round(peak(open) - peak(closed));
  const blocking = delta > 50 && open.stages.slice(-2).some(stage => stage.rpcMs?.max > 50);
  return '轮询窗口中，打开卡片的循环最大延迟相对关闭组变化 ' + delta + ' ms。' +
    (blocking ? '本次观察到主线程长停顿。' : '本次未观察到超过 50 ms 的额外长停顿。') +
    '状态路径包含同步 assertPendingSource 序列化与哈希。数据覆盖整个 RPC，未单独计量哈希，也不代表真实宿主或 UI 帧率。';
}

await using scratch = await mkdtempDisposable(join(tmpdir(), 'weave-profile-'));
process.env.DSH_HOME = join(scratch.path, 'dsh');
const file = join(scratch.path, 'session.jsonl');
const lines = Array.from({ length: 450 }, (_, index) =>
  JSON.stringify(buildMessage(index === 0 ? 'system' : index % 2 ? 'user' : 'assistant', index + ' ' + 'context '.repeat(12480))));
const jsonl = lines.join('\n') + '\n';
await writeFile(file, jsonl);
const scenarios = [];
for (const open of [false, true]) {
  const root = join(scratch.path, open ? 'open' : 'closed');
  await mkdir(root);
  scenarios.push(await runScenario(root, file, open));
}
const report = { node: process.version, bytes: Buffer.byteLength(jsonl), windows, scenarios, conclusion: buildConclusion(scenarios) };
const output = new URL('../../.local/m1-profile/', import.meta.url);
await mkdir(output, { recursive: true });
await writeFile(new URL('profile-45mb-m1.json', output), JSON.stringify(report, null, 2) + '\n');
await writeFile(new URL('profile-45mb-m1.md', output), buildMarkdown(report));
console.log(buildMarkdown(report));
