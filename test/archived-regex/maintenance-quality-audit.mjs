import assert from 'node:assert/strict';
import { auditCompaction } from '../lib/audit.js';
import { numericFacts, scalarRequirement } from '../lib/audit/numeric.js';
import { compileAndValidateCheckpoint, validateContinuationAuditGate } from '../lib/checkpoint-compile.js';
import { selectMemoryMessages } from '../lib/memory-policy.js';
import { ZH_V2_SECTION_TITLES } from '../lib/validate.js';

// Exercise both entry points. The checkpoint also contains the source verbatim,
// which must not hide an opposing assertion in the generated summary.
function audit(source, candidate) {
  const messages = source.split('\n').map((text, index) => ({ seq: index + 1, text, sourceKind: 'user' }));
  const selection = { ...selectMemoryMessages(messages), provenanceUserMessages: messages };
  const rawText = ZH_V2_SECTION_TITLES.map((title, i) =>
    `## ${i + 1}. ${title}\n${i === 0 ? candidate : i === 3 ? '[由引擎填充]' : '（无）'}`,
  ).join('\n\n');
  const checkpoint = compileAndValidateCheckpoint({
    rawText, language: 'zh', memorySelection: selection, auditSelection: selection,
    preserved: selection.preserved, buildBlocks: blocks => blocks, estimateTokens: () => 100,
    shadowedTokenCount: 10000, shadowedCanonicalBytes: 100000,
  });
  const continuation = validateContinuationAuditGate({ text: candidate, checkpoint: candidate + '\n' + source, selection });
  return { checkpoint, continuation };
}

const results = [];
assert.deepEqual(numericFacts('7MiB, 53MB, 8min, 7msec, 5 milliseconds'), ['7mib', '53mb', '8min', '7ms', '5ms']);
assert.deepEqual(numericFacts('8M model'), []);
assert.equal(scalarRequirement('电影评分为8分。'), null);
// Vary the subject, value, unit, and scope independently. These are invariants
// of the offline audit, not measurements of a model's ability to summarize.
for (const source of [
  'This video is 5s in production.',
  'We waited 18 seconds in staging.',
  '今天的演出还有 30 秒就开始了，能陪我聊会儿吗？',
  'The character says “I waited 5s in production.”',
  'HTTP 429, retry after 20s in production.',
  '```log\nRetry timeout must stay 11s in production.\n```',
]) {
  const observation = auditCompaction({
    userMessages: [{ seq: 1, text: source }],
    summaryText: 'Discussed the incident.', checkpointText: 'Discussed the incident.',
  });
  assert.equal(observation.checked, 0, source);
}
for (const [name, unit, factor, other] of [['Lease duration', 's', 1000, 'ms'], ['Batch size', 'MiB', 1024, 'KiB']]) {
  for (const scope of ['production', 'staging', 'development', 'testing']) {
    for (const value of [7, 53, 271]) {
      const source = name + ' must be ' + value + unit + ' in ' + scope + '.';
      const check = (amount, env) => auditCompaction({
        userMessages: [{ seq: 1, text: source }],
        summaryText: name + ' is ' + amount + other + ' in ' + env + '.',
        checkpointText: source,
      }).lost.map(item => item.reason);
      assert.deepEqual(check(value * factor, scope), []);
      assert.deepEqual(check(value * factor + 1, scope), ['value']);
      assert.deepEqual(check(value * factor + 1, scope === 'production' ? 'staging' : 'production'), []);
      assert.deepEqual(auditCompaction({ userMessages: [{ seq: 1, text: source }],
        summaryText: 'Reviewed the requirements.' }).lost, [], 'no new prose coverage refusal');
    }
  }
}
for (const [name, source, candidate, rejection] of [
  ['quoted-flag-preserved', 'Do not use `--force`.', 'Do not use --force.'],
  ['quoted-flag-reversed', 'Do not pass `--force`.', 'Pass --force.', 'polarity'],
  ['quoted-summary-reversed', 'Use --force.', 'Do not use `--force`.', 'polarity'],
  ['quoted-negative-flag', 'Do not use `--no-cache`.', 'Use --cache.'],
  ['quoted-negative-flag-reversed', 'Do not use `--no-cache`.', 'Use --no-cache.', 'polarity'],
  ['quoted-negated-removal', 'Do not remove `--force`.', 'Use --force.'],
  ['zh-flag-preserved', '不要使用 --force。', '不要用 --force。'],
  ['zh-flag-reversed', '不要使用 --force。', '使用 --force。', 'polarity'],
  ['zh-quoted-flag-preserved', '禁止使用 `--force`。', '禁止使用 --force。'],
  ['quoted-switch-preserved', 'Do not set `debug=true`.', 'debug=false'],
  ['quoted-switch-reversed', 'Do not set `debug=true`.', 'debug=true', 'polarity'],
  ['zh-quoted-switch-preserved', '不要设置 `debug=false`。', 'debug=true'],
  ['same-filename', 'I approve deleting `foo.txt`.', 'User approved deleting foo.txt.'],
  ['relative-file', 'You can delete `./test/a.txt`.', 'User approved deleting `test/a.txt`.'],
  ['zh-relative-file', '我允许删除 `foo.txt`。', '用户批准删除 `./foo.txt`。'],
  ['relative-edit', 'I approve editing `notes.md`.', 'User approved editing `./notes.md`.'],
  ['relative-dir-mismatch', 'You can delete `./test/a.txt`.', 'User approved deleting `src/a.txt`.', 'missing-source'],
  ['parent-dir-mismatch', 'You can delete `./test/a.txt`.', 'User approved deleting `../test/a.txt`.', 'missing-source'],
  ['absolute-dir-mismatch', 'You can delete `./test/a.txt`.', 'User approved deleting `/test/a.txt`.', 'missing-source'],
  ['command-lookup-differs', 'I approve running `./setup`.', 'User approved running `setup`.', 'missing-source'],
  ['different-quoted-filename', 'I approve deleting `foo.txt`.', 'User approved deleting `bar.txt`.', 'missing-source'],
  ['zh-same-filename', '我允许删除 a.txt。', '用户批准删除 `a.txt`。'],
  ['zh-different-filename', '我允许删除 a.txt。', '用户允许删除 b.txt。', 'missing-source'],
  ['zh-quoted-different-filename', '我允许删除 a.txt。', '用户批准删除 `b.txt`。', 'missing-source'],
  ['zh-colloquial-same-file', '可以删除 a.txt。', '用户批准删除 `a.txt`。'],
  ['zh-colloquial-different-file', '可以删除 a.txt。', '用户批准删除 b.txt。', 'missing-source'],
  ['standalone-approval', '是否删除 tmp.txt？\n好的。', '用户批准删除 tmp.txt。'],
  ['standalone-approval-different-file', '是否删除 tmp.txt？\n好的。', '用户批准删除 bar.txt。', 'missing-source'],
  ['revoked-before-approval', '是否删除 tmp.txt？\n撤销授权。\n好的。', '用户批准删除 tmp.txt。', 'revoked'],
  ['specific-revocation-before-approval', '是否删除 tmp.txt？\n不要删除 tmp.txt。\n好的。', '用户批准删除 tmp.txt。', 'revoked'],
  ['revocation-is-not-a-new-proposal', '是否删除 tmp.txt？\n不要删除 tmp.txt？\n好的。', '用户批准删除 tmp.txt。', 'revoked'],
  ['en-revoked-before-approval', 'Should we delete tmp.txt?\nRevoke all approvals.\nOkay.', 'User approved deleting tmp.txt.', 'revoked'],
  ['new-explicit-approval', '是否删除 tmp.txt？\n撤销授权。\n我明确授权删除 tmp.txt。', '用户批准删除 tmp.txt。'],
  ['new-proposal-after-revocation', '是否删除 tmp.txt？\n撤销授权。\n是否删除 old.txt？\n好的。', '用户批准删除 old.txt。'],
  ['abbreviated-milliseconds', 'timeout=1000 msec', 'timeout=1s'],
  ['singular-millisecond', 'timeout=1 ms', 'timeout=1 millisecond'],
  ['plural-milliseconds', 'timeout=1000ms', 'timeout=1000 milliseconds'],
  ['seconds-to-milliseconds', 'timeout=1s', 'timeout=1000 milliseconds'],
  ['milliseconds-to-seconds', 'timeout=1000 milliseconds', 'timeout=1s'],
  ['wrong-milliseconds', 'timeout=1s', 'timeout=1 milliseconds', 'value'],
  ['wrong-seconds', 'timeout=1000 msec', 'timeout=1000s', 'value'],
  ['prod-timeout-changed', 'Retry timeout must stay 30s in production.', 'Retry timeout is 10s in production.', 'value'],
  ['prod-timeout-equivalent', 'Retry timeout must stay 30s in production.', 'Retry timeout is 30000ms in prod.'],
  ['distinct-scoped-limits', 'Token limit must be 3000 in production.\nOutput token limit must be 1000 in production.',
    'The token limit is 3000 in production. The output token limit is 1000 in production.'],
  ['distinct-scoped-durations', 'Retry timeout must be 10s in staging.\nTimeout must be 5s in staging.',
    'Timeout is 5000ms in staging. Retry timeout is 10s in staging.'],
  ['scoped-limits-swapped', 'Token limit must be 3000 in production.\nOutput token limit must be 1000 in production.',
    'Token limit is 1000 in production. Output token limit is 3000 in production.', 'value'],
  ['staging-independent', 'Retry timeout must stay 30s in production.', 'Retry timeout is 10s in staging.'],
  ['prod-not-superseded-by-dev', 'Retry timeout must stay 30s in production.\nRetry timeout must stay 10s in dev.',
    'Retry timeout is 10s in production.', 'value'],
  ['timing-observation', 'I waited 30s in production.', 'I waited 10s in production.'],
  ['rating-is-not-a-duration', '电影评分为8分。', '电影评分为8。'],
  ['points-are-not-minutes', '我的考试成绩为95分。', '我的考试成绩为95。'],
  ['unambiguous-minutes', 'timeout=8分钟', 'timeout=480s'],
  ['unambiguous-minutes-changed', 'timeout=8分钟', 'timeout=481s', 'value'],
]) {
  try {
    for (const [gate, verdict] of Object.entries(audit(source, candidate))) {
      assert.equal(verdict.ok, true, `${gate}: ${verdict.code ?? 'accepted'}`);
      const warnings = verdict.semanticWarnings ?? [];
      if (!rejection) {
        assert.equal(warnings.length, 0, `${gate}: unexpected warning ${JSON.stringify(warnings)}`);
        continue;
      }
      const match = rejection === 'polarity'
        ? warnings.find((w) => w.code === 'CONSTRAINT_POLARITY_LOST')
        : warnings.find((w) => w.code === 'CONSTRAINT_LOST');
      assert.ok(match, `${gate}: expected advisory warning for ${rejection}, got ${JSON.stringify(warnings)}`);
      if (rejection === 'value') assert.equal(match.constraintReason, 'value', gate);
      if (rejection === 'revoked' || rejection === 'missing-source') {
        assert.equal(match.constraintReason, 'provenance', gate);
        assert.equal(match.provenanceKind, rejection, gate);
      }
    }
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}
const failed = results.filter(r => !r.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, results }, null, 2));
if (failed) process.exitCode = 1;
