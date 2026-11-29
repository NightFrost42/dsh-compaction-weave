import assert from 'node:assert/strict';

import { MAINTENANCE_NOT_ADMITTED, runAdmittedMaintenance } from '../lib/engine/maintenance.js';
import { resumeCompactionFor } from '../lib/engine/resumable.js';
import { failureExplanation } from '../lib/failure-diagnostics.js';

const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({ name, pass: false, ms: Date.now() - started, error: error?.message ?? String(error), stack: error?.stack });
  }
}

// Mirrors the host agent: maintenance is refused synchronously unless idle.
function fakeAgent(phase = 'idle') {
  return {
    phase,
    runMaintenance(job) {
      if (this.phase !== 'idle') throw new Error(`agent "a1" already has active work`);
      this.phase = 'maintenance';
      return (async () => {
        try { return await job(new AbortController().signal); } finally { this.phase = 'idle'; }
      })();
    },
  };
}

await test('refused-maintenance-becomes-busy-and-never-runs-the-job', async () => {
  let ran = false;
  let error;
  try {
    await runAdmittedMaintenance(fakeAgent('running'), async () => { ran = true; }, 'resume');
  } catch (e) { error = e; }
  assert.equal(ran, false);
  assert.equal(error?.code, 'busy');
  assert.equal(error.reason, MAINTENANCE_NOT_ADMITTED);
  assert.match(error.cause.message, /already has active work/);
  assert.match(failureExplanation(error), /本次没有启动，已有进度保持不变/);
  assert.doesNotMatch(failureExplanation(error), /UNKNOWN/);
});

await test('errors-raised-inside-the-job-pass-through-unchanged', async () => {
  const inner = Object.assign(new Error('archive span too large'), { code: 'ARCHIVE_FAILED' });
  let error;
  try {
    await runAdmittedMaintenance(fakeAgent(), async () => { throw inner; }, 'resume');
  } catch (e) { error = e; }
  assert.equal(error, inner);
});

await test('admitted-job-returns-its-result', async () => {
  assert.equal(await runAdmittedMaintenance(fakeAgent(), async () => 42), 42);
});

function fakeEngine({ busyElsewhere }) {
  let recovered = false;
  return {
    engine: {
      _busy: new Set(),
      _runtime: { isSessionBusyElsewhere: () => busyElsewhere },
      sessionState: { root: 'state-root' },
      progressTracker: { hasActiveRun: () => false, snapshot: () => ({ runId: 'run-other' }) },
      _runWithActiveSignal: (signal, fn) => fn(signal, () => {}),
      _withConfig: (fn) => fn(),
      recoverPending: async () => { recovered = true; },
    },
    recovered: () => recovered,
  };
}

await test('resume-refuses-when-another-engine-holds-the-session', async () => {
  const session = { id: 'sess-x', surface: { nodes: [] } };
  const f = fakeEngine({ busyElsewhere: true });
  await assert.rejects(resumeCompactionFor(f.engine, session, {}), (e) => e?.code === 'busy');
  const idem = await resumeCompactionFor(f.engine, session, { idempotent: true });
  assert.equal(idem.alreadyRunning, true);
  assert.equal(f.recovered(), false, 'no recovery or state work starts');
  assert.equal(f.engine._busy.size, 0, 'the lock is not taken');
});

await test('resume-proceeds-when-no-other-engine-holds-the-session', async () => {
  const session = { id: 'sess-y', surface: { nodes: [] } };
  const f = fakeEngine({ busyElsewhere: false });
  // Past the busy gate it reads the saved job; reading fails on the fake store.
  await resumeCompactionFor(f.engine, session, {}).catch(() => {});
  assert.equal(f.recovered(), true, 'the busy gate let it through');
  assert.equal(f.engine._busy.size, 0, 'the lock is released afterwards');
});

console.log(JSON.stringify({
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
}, null, 2));
if (results.some((r) => !r.pass)) process.exitCode = 1;
