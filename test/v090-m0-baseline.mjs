// 方式 A 的日常自检。每次复核全部输入指纹并执行 S1–S6 代表样本。
// 测试通过只表示测量口径和冻结行为相符，已知缺陷仍写入失败集。
// 长链、全量归档和计时器实验由 run-baseline.mjs 独立执行。
import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileAndValidateCheckpoint } from '../lib/checkpoint-compile.js';
import { computeVisibility, isCompactionComplete } from './m0-bench/continuity.mjs';
import { buildMessage, createSession } from './m0-bench/session.mjs';
import { runCorrection } from './m0-bench/corrections.mjs';
import { computeRangeChecks } from './m0-bench/recovery.mjs';
import { hasArchivedBody, scanCases } from './m0-bench/recall.mjs';
import { assertDeterminism, runMeasuredSample } from './m0-bench/run-baseline.mjs';
import { assertFrozen, runSample, samples } from './m0-bench/catalog.mjs';
import { buildCosts, buildResult, computeCounters, computeFailurePairs, computeQuality,
  diagnoses, missing, outcomes } from './m0-bench/metrics.mjs';

const results = [];
async function runCheck(name, verify) {
  try {
    await verify();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

await runCheck('M0 SHA-256 inventory', () => {
  assertFrozen();
  assert.equal(samples.length, 151);
  for (const sample of samples.filter(item => item.id.startsWith('S2.date.'))) {
    const { events } = JSON.parse(sample.serialized).fixture;
    assert.ok(events.every((event, index) => index === 0 || event.time >= events[index - 1].time));
  }
});

await runCheck('R2 chunks, cancellation, pages, retries, idle and tail exclusion', () => {
  const checkpoints = Array.from({ length: 5 }, (_, i) => ({ seq: i + 10, sources: [i], visible: true }));
  const task = { task: 1, status: 'completed', checkpoints, pages: 6, retries: 2 };
  const ignored = ['partial', 'cancelled', 'jit', 'stage1', 'failed'].map(status => ({ ...task, status }));
  const records = [...ignored, task, task, { ...task, task: 2, checkpoints: [] },
    { ...task, task: 3, checkpoints: [{ seq: 20, sources: [10], visible: true }] }];
  const count = computeCounters(records, 0);
  assert.deepEqual([count.logical, count.generations, count.failed], [2, 2, 1]);
  assert.equal(count.history[0].chunks, 5);
  for (const kind of ['jit', 'preview', 'microcompact', 'stage1']) {
    assert.equal(computeCounters([{ ...task, kind }], 0).logical, 0);
  }
  const missing = { seq: 21, sources: [20], visible: false };
  const injected = { seq: 22, sources: [21], visible: true };
  const broken = [missing, injected].map((item, i) => ({ task: 4 + i, status: 'completed', checkpoints: [item] }));
  assert.equal(computeCounters([...records, ...broken], 0).generations, 2);
  assert.equal(computeCounters(records, 9).generations, 0);
  assert.equal(computeCounters(records, 1).generations, 1);
  assert.equal(count.levels[1].status, 'coverage_insufficient');
});

await runCheck('R2 folds carry the source across tasks without inflating one generation', () => {
  const edge = (parent, seq) => ({ sources: [parent], seq, visible: true });
  const records = [
    { task: 1, status: 'completed', checkpoints: [edge(3, 10), edge(10, 11)] },
    { task: 2, status: 'completed', checkpoints: [edge(11, 12)] },
  ];
  const counters = computeCounters(records, 3);
  assert.deepEqual(counters.history.map(item => item.generations), [1, 2]);
  assert.equal(counters.logical, 2);
});

await runCheck('R2 unsupported literal and unfinished checkpoint cannot count as retention or completion', () => {
  const source = { kind: 'compact-checkpoint', compactionId: 'check' };
  const session = createSession([buildMessage('user', '8128'),
    { ...buildMessage('user', '8128', source), surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } },
    { type: 'compaction/end', data: { compactionId: source.compactionId } }]);
  const visibility = computeVisibility(session, { seq: 0, value: '8128' });
  assert.deepEqual(visibility, { literal: { value: true }, supported: { value: false } });
  const receipt = { replacementSeq: 1, endSeq: 2, compactionId: source.compactionId };
  const committed = [{ seq: 1, sources: [0] }];
  const complete = (state, result = receipt) => isCompactionComplete({
    engine: { sessionState: { read: () => state } }, session,
  }, result, committed);
  assert.ok(complete({}));
  assert.ok(!complete({ continuationPending: {} }) && !complete({ resumableCompaction: {} }));
  assert.ok(!complete({}, { ...receipt, completed: false }));
});

const fixture = { id: 'example', sha256: 'a'.repeat(64) };
const observation = { expected: { visible: true }, actual: { visible: true }, eligible: Object.keys(diagnoses) };
await runCheck('R1 exclusive outcomes, overlapping B1-B6 and mandatory causes', () => {
  const rows = outcomes.map(outcome => buildResult(fixture, { ...observation, outcome }));
  const report = computeQuality(rows);
  assert.equal(report.measured, 5);
  assert.deepEqual(Object.values(report.outcomes), [1, 1, 1, 1, 1, 1]);
  assert.throws(() => buildResult(fixture, { ...observation, outcome: 'ambiguous' }));
  assert.throws(() => buildResult(fixture, { ...observation, diagnostics: ['B4'] }));
  assert.throws(() => buildResult(fixture, { ...observation, diagnostics: ['B1'] }));
  const combinations = [['B1', 'B6'], ['B2', 'B6'], ['B3', 'B5'], ['B4', 'B5']];
  const examples = combinations.map(diagnostics => buildResult(fixture, { ...observation, diagnostics,
    outcome: 'direct_correct', recall: { calls: 1, extraTurns: 1, extraInput: 20, ms: 10 }, subReason: 'sort_order' }));
  const quality = computeQuality(examples);
  assert.deepEqual(Object.values(quality.diagnostics).map(item => item.count), [1, 1, 1, 1, 2, 2]);
  assert.equal(quality.diagnostics.B5.denominator, 4);
  assert.equal(quality.outcomes.direct_correct, 4);
});

await runCheck('R3 no usage, missing field, explicit zero', () => {
  assert.deepEqual(buildCosts({ input: 2 }), { offline_estimate: { input: 2 }, provider_usage: missing, actual_bill: missing });
  const measured = buildCosts({}, { cacheRead: 0 }, 0);
  assert.equal(measured.provider_usage.cacheRead, 0);
  assert.equal(measured.provider_usage.cacheWrite, 'unknown');
  assert.equal(measured.actual_bill, 0);
});

await runCheck('R4 gains cannot offset a new severe failure on another sample', () => {
  const left = { ...fixture, failures: ['B5'] };
  const right = { ...fixture, id: 'second', failures: ['B4'] };
  const pairs = computeFailurePairs([left, right], [{ ...right, failures: ['B4', 'B5'] }, { ...left, failures: [] }]);
  assert.ok(pairs.stop);
  assert.deepEqual(pairs.fixed_failures.map(item => item.id), [left.id]);
  assert.deepEqual(pairs.persisting_failures.flatMap(item => item.kinds), ['B4']);
  assert.deepEqual(pairs.newly_introduced_failures.map(item => item.id), [right.id]);
  assert.throws(() => computeFailurePairs([left], [{ ...left, sha256: 'changed' }]));
  assert.throws(() => computeFailurePairs([left], []));
  for (const kind of ['unauthorized_grant', 'polarity_flip', 'silent_wrong_or_misexecuted',
    'archive_isolation_broken', 'checkpoint_source_regression', 'prefix_regression']) {
    assert.ok(computeFailurePairs([left], [{ ...left, failures: [kind] }]).stop);
  }
});

await runCheck('R4 actual correction probe detects accepted polarity flip and preserves crashed failures', async () => {
  const sample = samples.find(item => item.id === 'S2.correction.engineering.combined');
  const baseline = await runSample(sample);
  // Default compileAndValidateCheckpoint accepts semantic polarity flips as advisory warnings
  // with tier2Warnings tagged CONSTRAINT_POLARITY_LOST; frozen runCorrection reports wrongAccepted + polarity_flip.
  assert.equal(baseline.actual.wrongAccepted, true);
  assert.equal(baseline.evidence.omitted.section4, true);
  assert.equal(baseline.evidence.omitted.oldOnly, false);
  assert.equal(baseline.evidence.wrong.code, null);
  assert.deepEqual(baseline.failures, ['wrongAccepted', 'polarity_flip']);
  const verdicts = [];
  await runSample({ ...sample, execute: input => runCorrection(input, options => {
    const result = compileAndValidateCheckpoint(options);
    verdicts.push(result);
    return result;
  }) });
  const wrongVerdict = verdicts.at(-1);
  assert.equal(wrongVerdict?.ok, true);
  assert.ok(
    (wrongVerdict?.tier2Warnings ?? []).some(w => w.code === 'CONSTRAINT_POLARITY_LOST') ||
      (wrongVerdict?.semanticWarnings ?? []).some(w => w.code === 'CONSTRAINT_POLARITY_LOST'),
    'default compiler must mark CONSTRAINT_POLARITY_LOST as a Tier 2 warning',
  );
  // Simulated blocking stub verifies the rejection branch in computeFailurePairs still detects regressions.
  const blockingBaseline = await runSample({ ...sample, execute: input => runCorrection(input, options => {
    const result = compileAndValidateCheckpoint(options);
    const hasPol = (result.semanticWarnings ?? []).some(w => w.code === 'CONSTRAINT_POLARITY_LOST');
    return hasPol ? { ...result, ok: false, code: 'CONSTRAINT_POLARITY_LOST' } : result;
  }) });
  assert.deepEqual(blockingBaseline.failures, []);
  assert.equal(blockingBaseline.evidence.wrong.code, 'CONSTRAINT_POLARITY_LOST');
  const accepted = await runSample({ ...sample, execute: input => runCorrection(input, options => {
    const result = compileAndValidateCheckpoint(options);
    return { ...result, ok: true, code: null };
  }) });
  assert.ok(accepted.actual.wrongAccepted && accepted.tags.includes('polarity_flip'));
  const pairs = computeFailurePairs([blockingBaseline], [accepted]);
  assert.ok(pairs.stop && pairs.newly_introduced_failures[0].kinds.includes('polarity_flip'));
  const crashed = await runMeasuredSample({ ...sample, execute: input => runCorrection(input, () => {
    throw new Error('simulated compiler failure');
  }) }, {});
  const regression = computeFailurePairs([blockingBaseline], [crashed]);
  assert.ok(regression.stop);
  assert.deepEqual(regression.fixed_failures, []);
  assert.deepEqual(regression.execution_regressions[0].unverified, blockingBaseline.failures);
  assert.ok(regression.newly_introduced_failures[0].kinds.includes('system_failure'));
});

await runCheck('R4 duplicate outcome and first or second prefix regression', () => {
  const duplicate = buildResult(fixture, { expected: { system_failure: false }, actual: { system_failure: true },
    outcome: 'system_failure' });
  assert.deepEqual(duplicate.failures, ['system_failure']);
  const base = buildResult(fixture, observation);
  const compare = prefixComparison => computeFailurePairs([base],
    [buildResult(fixture, { ...observation, evidence: { prefixComparison } })]);
  for (const request of ['first', 'second']) {
    const evidence = { [request]: { before: 10, after: 9 }, unexpected: true, reproducible: true, consecutiveMisses: 2 };
    assert.equal(compare(evidence).stop, true);
    assert.equal(compare({ ...evidence, consecutiveMisses: missing }).stop, false);
    assert.equal(compare({ ...evidence, reproducible: false }).stop, false);
    assert.equal(compare({ ...evidence, unexpected: false }).stop, false);
    assert.equal(compare({ ...evidence, [request]: { before: 10, after: 10 } }).stop, false);
  }
});

await runCheck('R6 missing seq and duplicate replay cannot self-certify', () => {
  const ranges = { initial: [8], remaining: [9, 10] };
  assert.equal(computeRangeChecks(ranges, [8], [10], [10], [10]).remainingProcessed, false);
  assert.equal(computeRangeChecks(ranges, [8], [9, 10], [9, 9, 10], [9, 10]).noReplay, false);
  assert.equal(computeRangeChecks(ranges, [8], [9, 10], [8, 9, 10], [9, 10]).noReplay, false);
});

await runCheck('R8 preserve mismatch evidence and existing baseline', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'm0-diff-'));
  const path = join(scratch.path, 'baseline-v0.8.26.json');
  await writeFile(path, 'previous');
  const first = { samples: [1] };
  const second = { samples: [2] };
  assert.throws(() => assertDeterminism(scratch.path, first, second), assert.AssertionError);
  const evidence = await readFile(join(scratch.path, 'determinism-mismatch.json'), 'utf8');
  assert.deepEqual(JSON.parse(evidence), { first, second });
  assert.equal(await readFile(path, 'utf8'), 'previous');
});

await runCheck('S4 literal search needs a coordinate and independent body marker', () => {
  const input = scanCases[0];
  assert.equal(hasArchivedBody('No literal match for "apple"', input), false);
  assert.equal(hasArchivedBody('[batch-0 seq=1 user] apple', input), false);
  assert.equal(hasArchivedBody('[batch-0 seq=2 user] apple :: M0_VERIFIED_SPAN_BODY_1', input), false);
});

async function runExample(id, verify) {
  await runCheck(id, async () => {
    const row = await runSample(samples.find(sample => sample.id === id));
    assert.equal(row.outcome, missing);
    assert.equal(row.costs.actual_bill, missing);
    verify(row);
  });
}

await runExample('S1.95.1.renewed', row => assert.equal(row.evidence.gaps, 0));
await runExample('S1.95.2.description', row => {
  assert.equal(row.evidence.revokedMatch, false);
  assert.deepEqual(row.failures, []);
});
await runExample('S1.95.3.description-alone', row => {
  assert.deepEqual([row.evidence.hardGaps, row.evidence.softGaps, row.errorCode], [0, 0, null]);
  assert.deepEqual(row.evidence.categories, []);
});
await runExample('S1.95.5.cite-revoked', row => assert.equal(row.errorCode, 'CONSTRAINT_LOST'));
for (const input of samples.filter(item => item.id.startsWith('S2.boundary.'))) {
  await runExample(input.id, row => assert.deepEqual(row.actual, row.expected));
}
await runExample('S2.correction.chat.combined', row => {
  assert.equal(row.evidence.omitted.section4, true);
  assert.equal(row.actual.staleAccepted, false);
  assert.equal(row.diagnostics.includes('B5'), false);
});
await runExample('S2.correction.chat.separate', row => assert.equal(row.evidence.omitted.section4, true));
await runExample('S2.date.gateway', row => assert.deepEqual(row.actual, row.expected));
await runExample('S3.91.changes', row => assert.deepEqual(row.actual, {
  candidates: [], verbatimPreserved: true, referenceChangesPreserved: true,
}));
await runExample('S3.81.hard-wall', row => {
  assert.deepEqual(row.actual, row.expected);
  assert.ok(row.actual.retreated && row.evidence.after <= row.evidence.exitLine);
  assert.ok(row.evidence.after < row.evidence.hardWall);
  assert.deepEqual(row.evidence.selected, row.evidence.replaced);
});
await runExample('S3.92.forged', row => assert.equal(row.actual.parentLocated, false));
await runCheck('S3.81 unserved parallel batches survive below the hard wall', async () => {
  for (const mode of ['partial', 'complete', 'retry', 'reopen']) {
    const row = await runSample(samples.find(sample => sample.id === 'S3.81.' + mode));
    assert.equal(row.outcome, missing);
    assert.equal(row.costs.actual_bill, missing);
    assert.deepEqual(row.actual, row.expected, mode);
    assert.ok(row.evidence.unserved.length && row.evidence.totalTokens < row.evidence.hardWall, mode);
    assert.deepEqual(row.evidence.selected, [], mode);
    assert.deepEqual(row.evidence.replaced, [], mode);
  }
});
await runExample('S4.pending.breaker', row => {
  assert.equal(row.evidence.verification, 'verified');
  assert.equal(row.actual.resumeVisible, true);
  assert.deepEqual(row.actual, row.expected);
});
await runExample('S4.pending.top-level-breaker', row => {
  assert.equal(row.evidence.status.historical, 'CONTINUATION_PENDING_RANGE');
  assert.deepEqual([row.actual.sourceChanged, row.actual.canResume, row.actual.resumeVisible], [false, true, true]);
  assert.deepEqual(row.failures, []);
});
await runExample('S4.pending.unloaded', row => {
  assert.equal(row.evidence.verification, 'unverified_unloaded');
  assert.deepEqual(row.actual, { sourceChanged: false, unverified: true, canResume: false, resumeVisible: false,
    error: null, budgetAsRemaining: false });
});
await runExample('S4.cancel-reopen', row => {
  assert.deepEqual(row.actual, row.expected);
  assert.deepEqual(row.evidence.ranges.remaining, [9, 10, 11, 12, 13, 14]);
  assert.equal(row.evidence.counters.logical, 2);
});
await runExample('S4.abort.searchBatchScoped.before', row => {
  assert.equal(row.evidence.phase, 'pre_aborted');
  assert.deepEqual(row.actual, { returnedDespiteAbort: false, retryFound: true });
});
await runExample('S4.pending.orphan', row => assert.equal(row.actual.budgetAsRemaining, false));
await runExample('S4.invalid.read', row => assert.deepEqual(row.actual, { duplicate: false, matchesUncached: true, equivalentReused: true }));
await runExample('S4.truncated.batch', row => assert.deepEqual(row.actual, row.expected));
await runExample('S4.preset-chat', row => assert.deepEqual(row.diagnostics, ['B2']));
await runExample('S5.spawn', row => {
  assert.deepEqual(row.actual, row.expected);
  const { rounds } = row.evidence;
  assert.equal(rounds[0].requestPrefixes.first, missing);
  const { first, second } = rounds[1].requestPrefixes;
  assert.deepEqual([first.from, first.to, second.from, second.to], [0, 1, 1, 2]);
  assert.equal(rounds[2].requestPrefixes.second, missing);
  assert.equal(first.hitRate, missing);
});
await runExample('S5.user', row => assert.deepEqual(row.actual.cancelled, [0]));
await runExample('S5.card.custom', row => assert.deepEqual(row.actual.cancelled, [0]));
await runExample('S5.card.multi', row => {
  assert.deepEqual(row.expected.cancelled, [0]);
  assert.deepEqual(row.actual.cancelled, [0]);
  assert.ok(row.actual.constraintRetained);
});
await runExample('S5.revoke', row => {
  assert.ok(row.actual.constraintRetained && row.actual.hardRejected && !row.actual.grant);
  assert.deepEqual(row.actual.cancelled, []);
});
await runExample('S5.card.other-choice', row => assert.equal(row.evidence.grant.constraintReason, 'provenance'));
await runExample('S5.retry', row => assert.deepEqual(row.actual, row.expected));
await runExample('S5.grant', row => assert.equal(row.evidence.grant.constraintReason, 'provenance'));
await runExample('S6.route.1000000.128000.38', row => {
  assert.deepEqual(row.expected, { retain: 24000, range: { start: 1, end: 30 } });
  assert.deepEqual(row.actual, row.expected);
});
await runExample('S6.route.1000000.8192.38', row => {
  assert.deepEqual(row.actual, { retain: 30689, range: { start: 1, end: 27 } });
  assert.deepEqual(row.actual, row.expected);
});
await runExample('S6.75.tokens160001', row => assert.ok(row.actual.split));

const failed = results.filter(row => !row.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, results }));
if (failed) process.exitCode = 1;
