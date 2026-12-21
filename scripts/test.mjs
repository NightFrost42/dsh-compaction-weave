// Test runner for offline unit suites and isolated DSH host integration suites.
// Supports --host, --host-modules <dir>, --host-only, and --concurrency <n>;
// keeps `npm test` default discovery and deterministic sorted summary output unchanged.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HOST_SUITE_MARKER_RE = /\bDSH_TEST_NODE_MODULES\b|dsh-session-compat/;

// Dispatch known long-running suites first so shorter suites backfill remaining worker slots.
const SLOW_SUITE_PRIORITY = new Map([
  'unit/run.mjs',
  'unit/continuation-resume-engine.mjs',
  'unit/summary-timeout.mjs',
  'unit/v060-hardening-regressions.mjs',
  'unit/summary-progress.mjs',
  'unit/continuation.mjs',
  'unit/w4-resume-concurrency.mjs',
  'unit/v082-slots-and-issues-46-48.mjs',
  'unit/continuation-progress.mjs',
  'host/capacity-regressions.mjs',
  'unit/tools-image-meta.mjs',
  'unit/phase-a-reinject-focus-hooks.mjs',
  'unit/phase2-v070-experiments.mjs',
  'unit/hotfix-v042.mjs',
  'unit/phase-c-engine-e2e.mjs',
  'unit/v060-audit-hardening.mjs',
  'unit/bili-migration-e2e.mjs',
  'unit/memory-engine.mjs',
  'unit/v090-m2-tools-preview.mjs',
  'unit/summary-dispatch-deadline.mjs',
  'host/independent.mjs',
].map((name, rank) => [name, rank]));

function resolveDefaultConcurrency() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.min(8, Math.max(4, cpus - 2));
}

function parsePositiveInt(raw, flagName) {
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) {
    throw new Error(`Invalid ${flagName} value: ${raw}`);
  }
  return Number(raw);
}

function isHostAwareUnitSuite(filePath) {
  try {
    return HOST_SUITE_MARKER_RE.test(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return false;
  }
}

function compareSuiteOrder([nameA], [nameB]) {
  const rankA = SLOW_SUITE_PRIORITY.get(nameA) ?? Infinity;
  const rankB = SLOW_SUITE_PRIORITY.get(nameB) ?? Infinity;
  if (rankA !== rankB) return rankA - rankB;
  return nameA.localeCompare(nameB);
}

const project = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
let host = false;
let hostOnly = false;
let hostModules = process.env.DSH_TEST_NODE_MODULES;
let hostVersion = null;
let concurrency = resolveDefaultConcurrency();

while (args.length) {
  const flag = args.shift();
  if (flag === '--host') {
    host = true;
  } else if (flag === '--host-only') {
    host = true;
    hostOnly = true;
  } else if (flag === '--host-modules' && args.length) {
    host = true;
    hostModules = path.resolve(args.shift());
  } else if (flag === '--concurrency' && args.length) {
    concurrency = parsePositiveInt(args.shift(), '--concurrency');
  } else if (flag.startsWith('--concurrency=')) {
    concurrency = parsePositiveInt(flag.slice('--concurrency='.length), '--concurrency');
  } else {
    throw new Error('Unknown test option: ' + flag);
  }
}

if (host && !hostModules) {
  throw new Error('Set DSH_TEST_NODE_MODULES to the DSH runtime node_modules directory.');
}
if (host) {
  const info = JSON.parse(fs.readFileSync(path.join(hostModules, '@deepseek-ai/dsh-session/package.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'));
  const { evaluatePluginCompatibility } = await import(
    pathToFileURL(path.join(hostModules, '@deepseek-ai/dsh-app-boot/lib/index.js'))
  );
  if (evaluatePluginCompatibility(pkg, {}, info.version)) {
    throw new Error(`Expected DSH ${pkg.engines.dsh}; found ${info.version}.`);
  }
  hostVersion = info.version;
}

const runTag = [
  new Date().toISOString().replace(/[:.]/g, '-'),
  hostVersion ? hostVersion.replace(/[^A-Za-z0-9._-]/g, '_') : null,
  hostOnly ? 'host-only' : null,
  `p${process.pid}`,
].filter(Boolean).join('-');
const reportDir = path.join(project, '.local', 'test-results', runTag);
fs.mkdirSync(reportDir, { recursive: true });
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-tests-'));
const preload = path.join(project, 'test/helpers/isolate.mjs');

const jobs = [];
for (const name of fs.readdirSync(path.join(project, 'test')).filter((n) => n.endsWith('.mjs')).sort()) {
  const file = path.join(project, 'test', name);
  if (hostOnly && !isHostAwareUnitSuite(file)) continue;
  jobs.push(['unit/' + name, file]);
}
if (host) {
  for (const name of fs.readdirSync(path.join(project, 'test/integration')).filter((n) => n.endsWith('.mjs')).sort()) {
    jobs.push(['host/' + name, path.join(project, 'test/integration', name)]);
  }
}
jobs.sort(compareSuiteOrder);

function counts(text) {
  try {
    const value = JSON.parse(text), rows = Array.isArray(value) ? value : value.results;
    if (Array.isArray(rows)) return { passed: rows.filter((x) => x.pass === true).length, failed: rows.filter((x) => x.pass === false).length };
    return { passed: value.passed ?? value.pass ?? 0, failed: value.failed ?? value.fail ?? 0 };
  } catch {
    return { passed: Number(/(\d+)\s+passed/.exec(text)?.[1] ?? 0), failed: Number(/(\d+)\s+failed/.exec(text)?.[1] ?? 0) };
  }
}

const results = [];
let index = 0;
async function worker() {
  while (index < jobs.length) {
    const [name, file] = jobs[index++], started = Date.now();
    // A long Windows temp root plus a descriptive suite name can exhaust the
    // 220-character path guard before the workspace fixture even starts.
    const temp = path.join(scratch, scratch.length > 100 ? 'suite-' + index : name.replaceAll('/', '-'));
    fs.mkdirSync(temp, { recursive: true });
    let failureDetail = '';
    const result = await new Promise((resolve) => {
      let stdout = '', stderr = '', timedOut = false;
      const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, file], {
        cwd: temp,
        windowsHide: true,
        env: {
          ...process.env,
          TEMP: temp,
          TMP: temp,
          TMPDIR: temp,
          DSH_HOME: path.join(temp, 'dsh'),
          WEAVE_TEST_ROOT: temp,
          PLUGIN_UNDER_TEST: project,
          ...(host ? { DSH_TEST_NODE_MODULES: hostModules } : {}),
        },
      });
      child.stdout.on('data', (b) => { stdout += b; });
      child.stderr.on('data', (b) => { stderr += b; });
      child.on('error', (e) => { stderr += e.message; });
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, 180000);
      child.on('close', (code) => {
        clearTimeout(timer);
        const log = name.replaceAll('/', '-') + '.log';
        const combined = stdout + stderr;
        fs.writeFileSync(path.join(reportDir, log), combined);
        const parsed = counts(stdout);
        if (code !== 0 || parsed.failed > 0 || parsed.passed === 0) {
          try {
            const data = JSON.parse(stdout), rows = Array.isArray(data) ? data : data.results;
            const bad = Array.isArray(rows) ? rows.filter((x) => x.pass === false) : [];
            if (bad.length) failureDetail = bad.map((x) => `  - ${x.name ?? x.id ?? '(unnamed)'}: ${x.error ?? x.stack ?? 'failed'}`).join('\n');
          } catch {}
          if (!failureDetail) {
            const tail = combined.trim().split(/\r?\n/).slice(-25).join('\n');
            if (tail) failureDetail = tail.split('\n').map((l) => '  ' + l).join('\n');
          }
        }
        resolve({ name, exit: code, timedOut, ...parsed, milliseconds: Date.now() - started, log });
      });
    });
    results.push(result);
    const passedSuite = result.exit === 0 && !result.failed && result.passed;
    console.log(`${passedSuite ? 'PASS' : 'FAIL'} ${name} (${result.passed} cases)`);
    if (!passedSuite && failureDetail) console.error(`  [${name}] failure details:\n${failureDetail}`);
  }
}

const workerCount = Math.max(1, Math.min(concurrency, jobs.length));
await Promise.all(Array.from({ length: workerCount }, () => worker()));
results.sort((a, b) => a.name.localeCompare(b.name));
const failedSuites = results.filter((r) => r.exit !== 0 || r.failed > 0 || r.passed === 0).length;
const report = {
  version: JSON.parse(fs.readFileSync(path.join(project, 'package.json'))).version,
  date: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  hostIntegration: host,
  hostOnly,
  hostVersion,
  concurrency: workerCount,
  suites: results.length,
  passed: results.reduce((n, r) => n + r.passed, 0),
  failedSuites,
  results,
};
const serialized = JSON.stringify(report, null, 2) + '\n';
fs.writeFileSync(path.join(reportDir, 'summary.json'), serialized);
// Parallel multi-host runs share .local/latest-tests.json; ignore transient Windows replace races.
const tmpLatest = path.join(project, '.local', `latest-tests.${process.pid}.tmp`);
try {
  fs.writeFileSync(tmpLatest, serialized);
  fs.renameSync(tmpLatest, path.join(project, '.local', 'latest-tests.json'));
} catch {
  try { fs.rmSync(tmpLatest, { force: true }); } catch {}
}
// Only remove the scratch directory that this invocation created.
if (!failedSuites) fs.rmSync(scratch, { recursive: true, force: true });
console.log(JSON.stringify({
  suites: report.suites,
  passed: report.passed,
  failedSuites,
  concurrency: workerCount,
  hostOnly,
  report: path.join(reportDir, 'summary.json'),
  ...(failedSuites ? { scratch } : {}),
}, null, 2));
if (failedSuites) process.exitCode = 1;
