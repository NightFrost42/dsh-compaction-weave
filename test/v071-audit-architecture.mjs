import assert from 'node:assert/strict';
import { selectMemoryMessages } from '../lib/memory-policy.js';
const results = [];
async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Date.now() - started });
  } catch (error) {
    results.push({
      name,
      pass: false,
      ms: Date.now() - started,
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

await test('fix1-lww-red-team-guardrails-block-local-conditional-and-past-overrides', () => {
  const selOk = selectMemoryMessages(
    [
      { seq: 3, role: 'user', text: 'uploadRequired=true' },
      { seq: 45, role: 'user', text: 'uploadRequired=false.' },
    ],
    {},
  );
  assert.ok(selOk.decisions.some((d) => d.reason === 'superseded' && d.seq === 3 && d.by === 45));

  for (const blockedText of [
    'In staging, set uploadRequired=false.',
    'Previously uploadRequired=false caused a bug.',
  ]) {
    const selBlocked = selectMemoryMessages(
      [
        { seq: 3, role: 'user', text: 'uploadRequired=true' },
        { seq: 45, role: 'user', text: blockedText },
      ],
      {},
    );
    assert.equal(
      selBlocked.decisions.some((d) => d.reason === 'superseded' && d.seq === 3),
      false,
      `memory-policy must NOT retire seq=3 for: ${blockedText}`,
    );
  }
});


// [ARCHIVED v0.8.0 Step 2 A1 (mixed-polarity compound & lexical-without prose heuristics): moved to test/archived-regex/v080-prose-audit-cases.mjs]

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
