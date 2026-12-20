// 独立完整入口，每轮使用新 Node 进程与临时存储，按字段校验确定性部分。
// 不改清单、生产代码或历史跑分。只在 .local/m0-baseline 输出 JSON 与 Markdown。
// 未预期异常保留样本身份和脱敏错误码，退出码非零。
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { assertFrozen, samples, runSample } from './catalog.mjs';
import { buildResult, missing } from './metrics.mjs';
import { baseline, buildReport, buildMarkdown } from './report.mjs';

const project = fileURLToPath(new URL('../../', import.meta.url));
const output = join(project, '.local', 'm0-baseline');
const path = join(output, 'baseline-v' + baseline.version);

function assertProductionSnapshot() {
  const git = (...args) => execFileSync('git', ['-c', 'safe.directory=' + project.replaceAll('\\', '/').replace(/\/$/, ''),
    ...args], { cwd: project, encoding: 'utf8', windowsHide: true });
  git('diff', '--exit-code', '--quiet', baseline.commit, '--', 'lib', 'package.json', 'locale', 'cordis.patch.yml');
  assert.equal(git('rev-parse', 'v0.8.26^{commit}').trim(), baseline.commit);
}

// 执行单个样本并写入时间观测，探针异常转成保留同一指纹的 system_failure。
export async function runMeasuredSample(sample, timing) {
  const started = performance.now();
  try {
    return await runSample(sample, timing);
  } catch (error) {
    const errorCode = error.code ?? error.name;
    return buildResult({ ...sample, estimate: missing }, { expected: { executed: true }, actual: { executed: false },
      outcome: 'system_failure', errorCode });
  } finally {
    timing.wallMs = performance.now() - started;
  }
}

async function runBaseline() {
  assertFrozen();
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  await delay(10);
  const timestamp = new Date().toISOString();
  const start = performance.now();
  const cpu = process.cpuUsage();
  const rows = [];
  const timings = {};
  for (const sample of samples) {
    const timing = { compactionMs: [] };
    const row = await runMeasuredSample(sample, timing);
    if (row.outcome === 'system_failure') console.error(sample.id, row.errorCode);
    rows.push(row);
    timings[sample.id] = timing;
  }
  await delay(10);
  loop.disable();
  const used = process.cpuUsage(cpu);
  return { deterministic: buildReport(rows), performance: {
    timestamp, wallMs: performance.now() - start, cpuMs: (used.user + used.system) / 1000,
    loopP95Ms: loop.percentile(95) / 1e6, loopMaxMs: loop.max / 1e6,
    compactionMs: Object.values(timings).flatMap(item => item.compactionMs).reduce((sum, value) => sum + value, 0), timings,
  } };
}

function executeIsolated() {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
    cwd: project, env: { ...process.env, TZ: 'UTC' }, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  if (child.stderr) process.stderr.write(child.stderr);
  assert.equal(child.status, 0);
  return JSON.parse(child.stdout);
}

// 逐字段比较两轮确定性报告。不一致时先保存两份原始证据，再抛错，保留既有基线。
export function assertDeterminism(directory, first, second) {
  if (isDeepStrictEqual(first, second)) return;
  const path = join(directory, 'determinism-mismatch.json');
  writeFileSync(path, JSON.stringify({ first, second }, null, 2) + '\n');
  assert.fail('M0 deterministic fields differ. See ' + path);
}

function saveBaseline(verify) {
  assertProductionSnapshot();
  const first = executeIsolated();
  const rounds = verify ? [first, executeIsolated()] : [first];
  const digests = rounds.map(run => createHash('sha256').update(JSON.stringify(run.deterministic)).digest('hex'));
  const runs = rounds.map(run => run.performance);
  const { deterministic } = first;
  const verification = { status: verify ? 'identical' : 'not_checked', digests };
  mkdirSync(output, { recursive: true });
  if (verify) assertDeterminism(output, deterministic, rounds[1].deterministic);
  const report = { deterministic, verification, runs };
  writeFileSync(path + '.json', JSON.stringify(report, null, 2) + '\n');
  writeFileSync(path + '.md', buildMarkdown(report));
  console.log(JSON.stringify({ verification, samples: deterministic.samples.length, failures: deterministic.failures.length,
    quality: deterministic.quality, runs: runs.map(({ timings, ...summary }) => summary) }, null, 2));
  if (deterministic.quality.outcomes.system_failure) process.exitCode = 1;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  assert.ok(args.length <= 1 && (!args.length || ['--worker', '--verify-determinism'].includes(args[0])));
  if (args[0] === '--worker') console.log(JSON.stringify(await runBaseline()));
  else saveBaseline(args[0] === '--verify-determinism');
}
