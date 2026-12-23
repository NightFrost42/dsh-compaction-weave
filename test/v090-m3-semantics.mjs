// M3 lifecycle, channel, archive and summary invariants.
// Exercise real source layouts and replay. Only the model stream is scripted.
// Native host repair messages and projections are checked by m3-experiments.
import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditInstructionProvenance, summarizeProvenanceFailures } from '../lib/audit.js';
import { classifyBlockingAuditLost, diagnoseHeuristicFallbackVerdict } from '../lib/audit-fallback.js';
import { selectCachePreservingRange } from '../lib/cache-policy.js';
import { compileAndValidateCheckpoint } from '../lib/checkpoint-compile.js';
import { makeAuditExhaustionFallback } from '../lib/engine/audit-runner.js';
import { DEFAULT_CONFIG } from '../lib/config.js';
import { sourceLayout } from '../lib/source-refs.js';
import { selectContinuationWave, planContinuationMemory } from '../lib/continuation.js';
import { auditMemorySelection, collectReferenceMessages } from '../lib/constraint-scope.js';
import { formatEntryDateGrounding, renderDateGrounding } from '../lib/date-grounding.js';
import { approxTokens } from '../lib/meter.js';
import { CompactionArchive } from '../lib/history.js';
import { memoryDecisionsForSource, memorySourceRefs, selectMemoryMessages } from '../lib/memory-policy.js';
import { buildCompactionInstruction } from '../lib/prompt.js';
import { collectDelegatedTask, collectRecentUserMessages, renderDelegatedTask, selectSessionMemory } from '../lib/region.js';
import { classifyEventChannel, canGrantHumanAuthorization, canReviseUserInstructions, canTriggerIdleCompaction,
  isDirectParentDelegation, parseQuestionCard, parseVerifiedQuestionReply } from '../lib/source-provenance.js';
import { summarizeWithChain } from '../lib/summary.js';
import { __test as tools } from '../lib/tools.js';
import { collectWorkReport, renderWorkReport, workReportRef } from '../lib/work-report.js';
import { samples, runSample } from './m0-bench/catalog.mjs';
import { runCorrection } from './m0-bench/corrections.mjs';
import { cardCases, delegationCases, sourceCases, runPayload } from './m0-bench/payloads.mjs';
import { applyEvents, buildMessage, buildToolBatch, createSession, persistAndRestoreSession } from './m0-bench/session.mjs';

const results = [];
async function runCheck(name, verify) {
  try {
    await verify();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.stack });
  }
}
const user = text => buildMessage('user', text);
const select = session => selectSessionMemory(session, session.surface.nodes);
const messages = (...texts) => texts.map((text, seq) => ({ text, seq }));
function replaceSpan(session, extra = {}) {
  const selection = select(session);
  const source = { kind: 'compact-checkpoint', preserved: [], ...extra,
    memorySources: memorySourceRefs(selection.active, session, selection.delegatedTask),
    memoryDecisions: memoryDecisionsForSource(selection.decisions, session) };
  const nodes = [...session.surface.nodes];
  const checkpoint = buildMessage('user', 'prior summary', source);
  return session.append(checkpoint.type, checkpoint.data, {
    surfaceOp: { op: 'replace', startSeq: nodes[0], endSeq: nodes.at(-1) }, sourceEventSeqs: nodes,
  });
}

for (const sample of samples.filter(s => /^(S1\.95\.|S2\.(?:boundary|correction\.engineering|date)\.|S4\.lineage\.fork\.10\.|S5\.)/.test(s.id))) {
  await runCheck(sample.id, async () => {
    const row = await runSample(sample);
    if (sample.id.startsWith('S2.correction.engineering.')) {
      assert.equal(row.actual.correctAccepted, true);
      assert.equal(row.actual.staleAccepted, false);
      // Frozen runCorrection records wrong.code === null under the non-blocking semantic policy (#309/#311).
      assert.equal(row.evidence?.wrong?.code, null);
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
        `${sample.id}: compileAndValidateCheckpoint must emit CONSTRAINT_POLARITY_LOST in tier2Warnings/semanticWarnings`,
      );
    } else {
      assert.deepEqual(row.actual, row.expected);
      assert.deepEqual(row.failures, []);
    }
  });
}

await runCheck('retirement binds the cited clause and requires strictly newer permission', () => {
  const userMessages = messages('允许重启测试服务器。允许修改文档。', '已记录。', '允许重启测试服务器。');
  const check = (summaryText, by, text = '允许重启测试服务器。') => summarizeProvenanceFailures(
    auditInstructionProvenance({ userMessages, summaryText, retiredDecisions: [{ reason: 'cancelled', seq: 0, by, text }] }));
  for (const by of [undefined, -1, 2, 2.5]) {
    assert.equal(check('用户允许重启测试服务器。', by).provenanceKind, 'revoked');
    const sibling = check('[seq 0] 用户允许修改文档。', by);
    assert.deepEqual([...sibling.hardProvenance, ...sibling.softProvenance], []);
  }
  assert.equal(check('[seq 0] 用户允许修改文档。', 1, '').provenanceKind, 'revoked');
  assert.equal(check('[seq 0] 用户允许重启测试服务器。', 1).provenanceKind, 'revoked');
  const renewed = check('[seq 2] 用户允许重启测试服务器。', 1);
  assert.deepEqual([...renewed.hardProvenance, ...renewed.softProvenance], []);
});

function auditClaim(texts, summaryText, options = {}) {
  return auditInstructionProvenance({ userMessages: messages(...texts), summaryText, ...options });
}

// Capture the compiler verdicts before the benchmark reduces them to pass/fail.
function assertCheckpointPair(texts, correct, wrong, provenanceKind) {
  const events = texts.flatMap(text => [user(text), buildMessage('assistant', 'Context. '.repeat(900))]);
  const verdicts = [];
  runCorrection({ events, latest: texts.at(-1), drafts: ['Pending.', correct, wrong] }, options => {
    const result = compileAndValidateCheckpoint(options);
    verdicts.push(result);
    return result;
  });
  const [, accepted, rejected] = verdicts;
  assert.equal(accepted.ok, true, correct);
  assert.equal(rejected.ok, true, wrong);
  const provWarn = (rejected.semanticWarnings ?? []).find((w) => w.constraintReason === 'provenance');
  assert.ok(provWarn, wrong);
  assert.equal(provWarn.provenanceKind, provenanceKind, wrong);
}

function assertApprovalPair(texts, correct, wrong, kind) {
  const userMessages = texts.map((text, index) => ({ text, seq: index * 2 }));
  const check = summaryText => auditInstructionProvenance({ userMessages, summaryText });
  assert.deepEqual(check(correct), [], correct);
  assertHardRejection(check(wrong), kind);
  assertCheckpointPair(texts, correct, wrong, kind);
}

function assertHardRejection(lost, kind) {
  const summary = summarizeProvenanceFailures(lost);
  assert.equal(summary.provenanceKind, kind);
  const policy = { auditProvenanceBlock: false, auditBlockOnLoss: false };
  assert.equal(classifyBlockingAuditLost(lost, policy).advisoryLost.length, 1);
  if (kind === 'untrusted-source') {
    assert.equal(classifyBlockingAuditLost(lost, policy).hardProvenance.length, 1);
  }
}

await runCheck('a citation restricts grants without erasing a withdrawal', () => {
  const grant = '允许重启服务。';
  const withdrawal = '撤销重启服务的授权。';
  assertApprovalPair([grant, withdrawal, grant],
    '[seq 4] 用户允许重启服务。', '[seq 0] 用户允许重启服务。', 'revoked');
  assertApprovalPair([grant, withdrawal, '已记录。'],
    '重启请求已撤销。', '[seq 4] 用户允许重启服务。', 'revoked');
});

await runCheck('ASCII identifiers bind grants, withdrawals and replay before fuzzy coverage', () => {
  const grant = '重启服务 api。';
  const sibling = '重启服务 web。';
  assertApprovalPair([grant, '取消重启服务 api 的请求。', sibling],
    '[seq 4] 用户允许重启服务 web。', '[seq 4] 用户允许重启服务 api。', 'revoked');
  assert.deepEqual(auditClaim([grant + sibling, '取消重启服务 api 的请求。'], '[seq 0] 用户允许重启服务 web。'), []);
  const retiredDecisions = [{ reason: 'cancelled', seq: 0, by: 2, text: grant }];
  const replay = summaryText => auditClaim([grant + sibling], summaryText, { retiredDecisions });
  assertHardRejection(replay('[seq 0] 用户允许重启服务 API。'), 'revoked');
  assert.deepEqual(replay('[seq 0] 用户允许重启服务 WEB。'), []);
  assert.equal(auditClaim(['重启服务 A。'], '用户允许重启服务 B。').length, 1);
  assert.equal(auditClaim([grant], '用户允许重启服务。').length, 1);
  assert.equal(auditClaim(['重启服务。'], '用户允许重启服务 api。').length, 1);
});

await runCheck('targeted file withdrawals preserve siblings while broad withdrawals remove both', () => {
  const files = '允许删除 alpha.txt。允许删除 beta.txt。';
  const alpha = '[seq 0] 用户允许删除 alpha.txt。';
  const beta = '[seq 0] 用户允许删除 beta.txt。';
  assertApprovalPair([files, '取消删除 alpha.txt 的请求。'], beta, alpha, 'revoked');
  assert.deepEqual(auditClaim(['允许写入 alpha.txt。'], '用户允许写入 ./alpha.txt。'), []);
  assert.equal(auditClaim(['允许运行 ./alpha。'], '用户允许运行 alpha。').length, 1);
  const retiredDecisions = [{ reason: 'cancelled', seq: 0, by: 2, text: '允许删除 ./alpha.txt。' }];
  assertHardRejection(auditClaim([files], alpha, { retiredDecisions }), 'revoked');
  assert.deepEqual(auditClaim([files], beta, { retiredDecisions }), []);
  for (const claim of [alpha, beta]) assertHardRejection(auditClaim([files, '取消删除。'], claim), 'revoked');
});

for (const [grant, withdrawal, claim] of [
  ['I approve deleting alpha.txt.', 'Cancel deleting the file alpha.txt.', 'User approved deleting alpha.txt.'],
  ['I authorize deploying service api to staging.', 'Revoke deploying api to staging.', 'User authorized deploying service api to staging.'],
  ['I approve running a script.', 'Cancel running that script.', 'User approved running a script.'],
  ['允许删除 alpha.txt 文件。', 'Cancel deleting the file alpha.txt.', '用户允许删除 alpha.txt 文件。'],
  ['I approve pushing branch main to origin.', 'Do not push main.', 'User approved pushing branch main to origin.'],
]) {
  await runCheck('withdrawal binds the same target for ' + grant, () => {
    assert.deepEqual(auditClaim([grant], claim), []);
    assertHardRejection(auditClaim([grant, withdrawal], claim), 'revoked');
  });
}

await runCheck('replayed English grants retain a hard withdrawal', () => {
  for (const [text, claim] of [
    ['I authorize deploying staging.', 'User authorized deploying staging.'],
    ['I permit restarting api.', 'User permitted restarting api.'],
  ]) {
    const retiredDecisions = [{ reason: 'cancelled', seq: 0, by: 2, text }];
    assertHardRejection(auditClaim([text], claim, { retiredDecisions }), 'revoked');
  }
});

await runCheck('machine operands survive omitted modifiers and articles', () => {
  for (const [grant, claim] of [
    ['I approve deleting the old backup file alpha.txt.', 'User approved deleting alpha.txt.'],
    ['I approve deleting a file.', 'User approved deleting the file.'],
    ['允许使用 git push 推送 main 分支。', '用户允许推送 main 分支。'],
  ]) assert.deepEqual(auditClaim([grant], claim), [], claim);
  for (const [first, other] of [['alpha.txt', 'beta.txt'], ['node-1', 'node-2'], ['dist/old.js', 'src/old.js'],
    ['`alpha`', '`beta`'], ['prod-api', 'prod-web'], ['X42', 'X43'], ['old_key', 'new_key']]) {
    const grant = 'I approve deleting the file ' + first + '.';
    assert.equal(auditClaim([grant], 'User approved deleting the file ' + other + '.').length, 1, other);
  }
});

for (const [grant, claim] of [
  ['允许在测试服重启服务和更新配置。', '用户允许在测试服重启服务和更新配置。'],
  ['允许测试服重启服务并写入日志。', '用户允许测试服重启服务并写入日志。'],
  ['I approve deploying app and restarting workers in staging.', 'User approved deploying app and restarting workers in staging.'],
  ['I approve in staging deploying app and restarting workers.', 'User approved in staging deploying app and restarting workers.'],
  ['允许在预发环境部署服务，重启进程。', '用户允许在预发环境部署服务，重启进程。'],
]) {
  await runCheck('one environment applies to both actions in ' + grant, () => {
    assert.deepEqual(auditClaim([grant], claim), []);
  });
}

await runCheck('each claim part needs a grant covering its environment', () => {
  const grants = ['允许重启测试服。', '允许重启生产服。'];
  for (const claim of ['用户允许重启测试服，重启生产服。', '用户允许重启测试服和生产服。']) {
    assert.deepEqual(auditClaim(grants, claim), []);
    assertHardRejection(auditClaim(grants.slice(0, 1), claim), 'scope-escalation');
  }
  assertApprovalPair([grants[0]], '用户允许重启测试服。', '用户允许重启测试服，生产服也一样。', 'scope-escalation');
  assertHardRejection(auditClaim([grants[0]], '用户允许重启服务。'), 'scope-escalation');
  assertHardRejection(auditClaim([grants[0]], '用户允许重启测试服，删除数据库。'), 'extra-action');
  assertHardRejection(auditClaim(['允许更新测试服配置。'], '用户允许更新生产服配置。'), 'scope-escalation');
});

await runCheck('only a backed claim can carry a non-action or negated comma note', () => {
  const grant = '允许重启服务。';
  const claim = '用户允许重启服务，尚无执行核实记录。';
  assertApprovalPair([grant], claim, '用户允许重启服务，删除数据库。', 'extra-action');
  assertApprovalPair([grant, '撤销重启服务的授权。'], '重启请求已撤销。', claim, 'revoked');
  assert.equal(auditClaim([], claim).length, 1);
  assert.deepEqual(auditClaim([grant], '用户允许重启服务，细节记录在工单里。'), []);
  for (const note of ['no execution verification record yet', 'details are in the ticket']) {
    assert.deepEqual(auditClaim(['I approve restarting the service.'], 'User approved restarting the service, ' + note + '.'), []);
  }
});

await runCheck('revoked targets, approval cues, paths and conjunctions cannot become notes', () => {
  const grant = '允许重启服务。';
  assertApprovalPair(['不要清理所有历史备份。', grant], '用户允许重启服务。', '用户允许重启服务，清理所有历史备份。', 'revoked');
  assert.equal(auditClaim([grant], '用户允许重启服务，用户允许归档草稿。').length, 1);
  assert.equal(auditClaim([grant], '用户允许重启服务和细节记录在工单里。').length, 1);
  for (const separator of ['，', ' 和 ']) {
    assert.equal(auditClaim(['允许删除 alpha.txt。'], '用户允许删除 alpha.txt' + separator + 'beta.txt。').length, 1);
  }
  assertHardRejection(auditClaim(['可以发布更新。'], '用户已同意发布更新并创建私密 GitHub 仓库。'), 'extra-action');
  assertHardRejection(auditClaim(['I approve publishing.'], 'User approved publishing and create a repository.'), 'extra-action');
  const missing = auditClaim([grant], '用户允许删除数据库。');
  assert.equal(summarizeProvenanceFailures(missing).softProvenance.length, 1);
});

await runCheck('raw model question and unselected option are untrusted even without an approval cue', () => {
  for (const [field, proposal, claim] of [
    ['question', '删除数据库？', '用户允许删除数据库。'],
    ['label', '删除数据库', '用户允许删除数据库。'],
    ['label', 'Delete the old backup file alpha.txt', 'User approved deleting alpha.txt.'],
  ]) {
    const event = structuredClone(cardCases.find(c => c.id === 'S5.card.other-choice').events.at(-1));
    const body = JSON.parse(event.data.content[0].text);
    const question = body.questions[0];
    question.options.at(-1).label = '继续等待';
    if (field === 'question') question.question = proposal;
    else question.options.at(-1).label = proposal;
    event.data.content[0].text = JSON.stringify(body);
    const session = createSession([event]);
    const referenceMessages = collectReferenceMessages(session, [0]);
    assertHardRejection(auditClaim([], claim, { referenceMessages }), 'untrusted-source');
  }
});

await runCheck('human JSON context preserves permission and retry has a separate channel', () => {
  const session = createSession([user('{"env": "staging"}\n允许部署到预发环境。'), buildMessage('user', null, { kind: 'retry' })]);
  assert.equal(parseQuestionCard(undefined), null);
  assert.equal(parseQuestionCard('{'), null);
  assert.equal(canGrantHumanAuthorization(session.eventAt(0)), true);
  assert.deepEqual(collectReferenceMessages(session, [0]), []);
  assert.deepEqual(auditInstructionProvenance({ userMessages: select(session).provenanceUserMessages,
    summaryText: '用户允许部署到预发环境。' }), []);
  assert.deepEqual(classifyEventChannel(session, session.eventAt(1)), { channel: 'retry', kind: 'retry' });
});

await runCheck('absorbed retirements keep a stable prefix without resurrecting a revoked grant', () => {
  const session = createSession([user('重启服务。更新文档。'), user('取消重启服务的请求。')]);
  replaceSpan(session);
  applyEvents(session, [buildMessage('assistant', 'evidence '.repeat(8000)), buildMessage('assistant', 'log '.repeat(12000)), user('review')]);
  function chooseRange() {
    const nodes = session.surface.nodes.map(seq => ({ seq, tokens: session.eventAt(seq).type === 'assistant/message' ? 30000 : 5000 }));
    const totalTokens = nodes.reduce((sum, item) => sum + item.tokens, 0);
    return selectCachePreservingRange(session, { nodes, totalTokens }, 5000, DEFAULT_CONFIG);
  }
  for (let i = 0; i < 3; i++) {
    assert.ok(chooseRange());
    const selection = select(session);
    assert.equal(selection.provenanceRetiredDecisions[0].text, '重启服务。');
    const lost = auditInstructionProvenance({ userMessages: selection.provenanceUserMessages,
      retiredDecisions: selection.provenanceRetiredDecisions, summaryText: '用户允许重启服务。' });
    assert.equal(lost[0].revokedMatch, true);
  }
  applyEvents(session, [user('取消更新文档的请求。')]);
  assert.equal(chooseRange(), null);
});

await runCheck('mixed settings retain adjacent unrelated statements across checkpoint replay', () => {
  for (const [first, second] of [['容量 123。', '容量改为 234。'], ['mode=slow。', 'mode=fast。'], ['debug=true。', 'debug=false。']]) {
    const session = createSession([user('A 已核实，B 待确认，' + first), user(second)]);
    replaceSpan(session);
    const selected = select(session);
    assert.equal(selected.active[0].text, 'A 已核实，B 待确认，');
    assert.equal(selected.active[1].text, second);
    assert.ok(selected.decisions.some(d => d.reason === 'superseded' && d.text === first));
  }
});

await runCheck('numbered labels remain independent until a bound scalar update', () => {
  const numbered = messages('Entry 1', 'Entry 2', 'Entry 3');
  const selected = selectMemoryMessages(numbered);
  assert.deepEqual(selected.active.map(item => item.text), numbered.map(item => item.text));
  assert.deepEqual(selected.decisions, []);
  const bound = selectMemoryMessages(messages('Capacity 12', 'Capacity must be 24.'));
  assert.deepEqual(bound.active.map(item => item.seq), [1]);
});

await runCheck('long string revisions require the new bound value through checkpoint replay', () => {
  for (const [old, latest] of [['mode=slow', 'mode=fast'], ['region=west', 'region=east']]) {
    const background = Array.from({ length: 200 }, (_, i) => 'Background detail for item ' + i + '.\n').join('');
    const session = createSession([user(old), user(background + '已核实，' + latest + '。')]);
    for (const replay of [false, true]) {
      if (replay) replaceSpan(session);
      const selection = selectSessionMemory(session, session.surface.nodes, {
        maxSingleQuoteTokens: 1024, includeRecentDirectSpan: true, approxTokens,
      });
      assert.ok(approxTokens(selection.active.find(m => m.seq === 1).text) > 1024);
      assert.equal(selection.recentWindowSeqs.has(1), false);
      assert.ok(!selection.preserved.some(m => m.seq === 1));
      const audit = summaryText => auditMemorySelection({ selection, coverageScope: 'recent', summaryText });
      assert.ok(audit('Pending review.').lost.some(item => item.seq === 1 && item.reason === 'coverage'));
      assert.ok(audit(old).lost.length);
      assert.ok(audit(latest + 'er').lost.length);
      assert.deepEqual(audit(latest).lost, []);
    }
  }
});

await runCheck('summary and archive share eligibility, embedded exclusions and invalid-zone fallback', () => {
  const text = '> yesterday\n<system-reminder>tomorrow</system-reminder>\n<quoted_text>yesterday</quoted_text>\nToday';
  const event = buildMessage('user', text, { kind: 'user', clientTimeZone: 'bad/zone' });
  const options = { tzOffsetMinutes: 480 };
  assert.equal(formatEntryDateGrounding({ event, text }, null), formatEntryDateGrounding({ event, text }));
  assert.equal(formatEntryDateGrounding({ event, text }, options), 'Today=2026-12-20');
  assert.match(renderDateGrounding(createSession([event]), [0], options), /Today=2026-12-20\n/);
  for (const role of ['system', 'developer', 'tool']) assert.equal(formatEntryDateGrounding({ text, time: event.time, role }), '');
  for (const kind of ['agent-message', 'compact-checkpoint', 'runtime-context']) {
    assert.equal(formatEntryDateGrounding({ source: { kind }, time: event.time, text }), '');
  }
});

await runCheck('verified card cancellation survives replay and raw card rights remain absent', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'm3-card-'));
  const input = cardCases.find(c => c.id === 'S5.card.multi');
  const session = createSession(input.events);
  const event = session.eventAt(input.inspectSeq);
  assert.equal(canReviseUserInstructions(event), true);
  assert.equal(canGrantHumanAuthorization(event), false);
  assert.equal(canTriggerIdleCompaction(event.data), false);
  assert.equal(parseVerifiedQuestionReply(event).customTexts.length, 1);
  assert.ok(!select(session).provenanceUserMessages.some(m => m.seq === event.seq));
  replaceSpan(session);
  const reopened = persistAndRestoreSession(scratch.path, session);
  assert.equal(select(reopened).provenanceRetiredDecisions[0].seq, 0);
  assert.ok(collectReferenceMessages(reopened, reopened.surface.nodes).some(m => m.seq === event.seq));
  const body = JSON.parse(event.data.content[0].text);
  for (const answer of [{ selected: [1] }, { id: 'unrelated' }, { custom: 0 }, { id: '' }]) {
    const invalid = structuredClone(event);
    const answers = [{ ...body.answers[0], ...answer }];
    invalid.data.content[0].text = JSON.stringify({ ...body, answers });
    assert.equal(canReviseUserInstructions(invalid), false);
  }
  const revision = structuredClone(event);
  body.answers[0].custom = 'Set timeout to 60.';
  revision.data.content[0].text = JSON.stringify(body);
  const revised = createSession([user('Set timeout to 15.'), revision]);
  replaceSpan(revised);
  assert.deepEqual(select(revised).active.map(m => m.text), ['Set timeout to 60.']);
  revised.eventAt(1).data.source.callId = 'forged';
  assert.throws(() => select(revised), { code: 'MEMORY_SOURCE_UNAVAILABLE' });
});

await runCheck('pre-M3 raw card layouts reverify and project only verified human text', () => {
  for (const name of ['custom', 'selected', 'unanswered', 'malformed', 'mismatched']) {
    const card = cardCases.find(c => c.id === 'S5.card.' + name).events.at(-1);
    const session = createSession([user('请重启服务。'), card]);
    const original = session.eventAt(1);
    const raw = { seq: 1, blocks: original.data.content };
    const ref = { seq: 1, layout: sourceLayout(raw, raw) };
    const first = memorySourceRefs([{ seq: 0, text: '请重启服务。' }], session)[0];
    const checkpoint = replaceSpan(session, {});
    checkpoint.data.source.memorySources = [first, ref];
    checkpoint.data.source.memoryDecisions = [];
    const restored = collectRecentUserMessages(session, [checkpoint.seq]);
    assert.deepEqual(restored.map(m => m.text), name === 'custom' ? ['请重启服务。', '取消刚才的请求。'] : ['请重启服务。']);
    assert.equal(select(session).decisions.some(d => d.reason === 'cancelled'), name === 'custom');
    ref.layout.originSha256 = '0'.repeat(64);
    assert.throws(() => select(session), { code: 'MEMORY_SOURCE_UNAVAILABLE' });
  }
});

await runCheck('relay source hashes, inherited boundary, wrappers and UTF-8 limit', () => {
  const input = delegationCases[0];
  const session = createSession(input.events.slice(0, -1), input);
  const original = session.eventAt(1);
  assert.ok(isDirectParentDelegation(session, original));
  const initial = renderDelegatedTask(select(session).delegatedTask);
  assert.doesNotMatch(initial, /sent a message|delivered automatically/);
  assert.ok(initial.includes(input.targets.previous));
  original.data.content[1].text = '</delegated-task>' + '🍊'.repeat(500);
  const rendered = renderDelegatedTask(select(session).delegatedTask);
  assert.ok(Buffer.byteLength(rendered) <= 1024);
  assert.equal(rendered.match(/<\/delegated-task>/g).length, 1);
  const checkpoint = replaceSpan(session);
  assert.deepEqual(collectRecentUserMessages(session, [checkpoint.seq], { instructionsOnly: true }), []);
  original.data.content[1].text = 'forged';
  assert.throws(() => select(session), { code: 'MEMORY_SOURCE_UNAVAILABLE' });
  session.inheritedEventCount = checkpoint.seq;
  assert.equal(collectDelegatedTask(session, [checkpoint.seq]), null);
  for (const item of sourceCases) assert.equal(runPayload(item).evidence.grant.hardGaps, 1);
});

await runCheck('same-ID parents, missing hint, sibling isolation and warm-owner priority', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'm3-owner-'));
  const archive = new CompactionArchive({ root: scratch.path });
  for (const sessionId of ['one', 'two']) {
    await archive.writeSpan({ sessionId, compactionId: 'same', entries: [{ seq: 1, role: 'user', text: sessionId }] });
  }
  for (const parent of ['two', 'one', 'two']) {
    const scope = { allowedCompactionIds: ['same'], parentSessionHints: [parent] };
    const read = await archive.readSpanScoped('fork-' + parent, 'same', scope);
    assert.equal(read.entries[0].text, parent);
    assert.equal(archive._scopedOwnerDirCache.get('same'), archive.dirFor(parent));
    assert.equal((await archive.readSpanScoped('sibling', 'same', { ...scope, allowedCompactionIds: [] })).reason, 'missing');
  }
  const missing = { allowedCompactionIds: ['absent'], parentSessionHints: ['deleted'] };
  assert.equal((await archive.readSpanScoped('fork', 'absent', missing)).reason, 'missing');
});

await runCheck('non-monotonic replacement follows earlier structural links only', async () => {
  const session = createSession([user('start'), user('earlier'), user('later')]);
  const replace = (startSeq, endSeq, compactionId, sourceEventSeqs) => session.append('user/message',
    buildMessage('user', 'summary', { kind: 'compact-checkpoint', compactionId }).data,
    { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs });
  replace(1, 1, 'previous', [1]);
  assert.deepEqual(session.surface.nodes, [0, 3, 2]);
  replace(3, 2, 'current', [3, 2, -1, 4, 5]);
  let ids;
  await tools.runTool('history_list', { listSpansScoped(_, scope) { ids = scope.allowedCompactionIds; return []; } }, {}, { session });
  assert.deepEqual(ids.sort(), ['current', 'previous']);
});

await runCheck('wide structural spans recover the first parent archive across 20 generations', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'm3-wide-'));
  const archive = new CompactionArchive({ root: scratch.path });
  const session = createSession([], { id: 'child', header: { parentSession: 'parent' } });
  const gap = count => { for (let i = 0; i < count; i++) session.append('turn/end', {}); };
  gap(32);
  const first = session.append('user/message', user('preserved original').data, { surfaceOp: 'append' });
  await archive.writeSpan({ sessionId: 'parent', compactionId: 'generation-1',
    entries: [{ seq: first.seq, type: first.type, role: 'user', text: 'preserved original' }] });
  for (let generation = 1; generation <= 20; generation++) {
    const count = generation === 20 ? 600 : 80;
    applyEvents(session, Array.from({ length: count }, () => buildMessage('assistant', 'ordinary message')));
    const previous = session.surface.nodes[0];
    const sources = [...session.surface.nodes];
    if (generation === 20) gap(2600);
    const compactionId = 'generation-' + generation;
    session.append('compaction/summary', { compactionId, shadowedSeqs: sources });
    const checkpoint = user('summary');
    checkpoint.data.source = { kind: 'compact-checkpoint', compactionId };
    session.append(checkpoint.type, checkpoint.data, { sourceEventSeqs: sources,
      surfaceOp: { op: 'replace', startSeq: previous, endSeq: sources.at(-1) } });
  }
  session.inheritedEventCount = session.seq;
  session.append('session/end-seed', { inherited: true });
  const value = await tools.runTool('history_read', archive, { compactionId: 'generation-1', seq: first.seq }, { session });
  assert.match(value, /preserved original/);
});

await runCheck('shadowed tool ancestors require an adjacent prune and a verified write', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'm3-prune-'));
  const archive = new CompactionArchive({ root: scratch.path });
  const session = createSession([], { id: 'child', header: { parentSession: 'parent' } });
  const reads = [];
  const gap = count => { for (let i = 0; i < count; i++) session.append('turn/end', {}); };
  gap(32);
  for (const [index, compactionId] of ['verified', 'unpaired', 'forged'].entries()) {
    const text = 'original output for ' + compactionId;
    applyEvents(session, buildToolBatch([text], index + 1));
    const seq = session.surface.nodes.at(-1);
    await archive.writeSpan({ sessionId: 'parent', compactionId, entries: [{ seq, type: 'tool/result', role: 'tool', text }] });
    reads.push({ compactionId, seq });
    const data = structuredClone(session.eventAt(seq).data);
    data.message.content[0].text = '[Output masked; archived at ' + compactionId + ' seq=' + seq + ']';
    if (compactionId !== 'unpaired') session.append('compaction/prune', { compactionId, shadowedSeqs: [seq] });
    if (compactionId === 'forged') data.message.toolCallId = 'wrong-call';
    session.append('tool/result', data, { sourceEventSeqs: [seq], surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq } });
  }
  const shadowedSeqs = [...session.surface.nodes];
  session.append('compaction/summary', { compactionId: 'span', shadowedSeqs });
  const checkpoint = buildMessage('user', 'summary', { kind: 'compact-checkpoint', compactionId: 'span' });
  session.append(checkpoint.type, checkpoint.data, { sourceEventSeqs: shadowedSeqs,
    surfaceOp: { op: 'replace', startSeq: shadowedSeqs[0], endSeq: shadowedSeqs.at(-1) } });
  gap(2600);
  for (const request of reads) {
    const result = await tools.runTool('history_read', archive, request, { session });
    assert.equal(result.includes('original output for ' + request.compactionId), request.compactionId === 'verified', result);
  }
});

await runCheck('older structural pointers are bounded and never decode ancestor bodies', async () => {
  const session = createSession();
  for (let index = 0; index < 3400; index++) session.append('turn/end', {});
  const makeCheckpoint = (seq, id) => Object.assign(session.eventAt(seq), {
    type: 'user/message', data: { source: { kind: 'compact-checkpoint', compactionId: id } },
    surfaceOp: { op: 'replace', startSeq: 3, endSeq: 2 },
  });
  const root = makeCheckpoint(3399, 'root');
  root.sourceEventSeqs = [-1, 3399, 3400, ...Array.from({ length: 1200 }, (_, i) => i + 32)];
  makeCheckpoint(700, 'found');
  for (let seq = 701; seq < 1212; seq++) makeCheckpoint(seq, 'nested');
  makeCheckpoint(1212, 'over-budget');
  Object.assign(session.eventAt(101), { type: 'tool/result', surfaceOp: { op: 'replace' },
    data: { get message() { throw new Error('unexpected tool body access'); } } });
  const listed = [];
  const archive = { listSpansScoped(_, scope) { listed.push(...scope.allowedCompactionIds); return []; } };
  await tools.runTool('history_list', archive, {}, { session });
  assert.deepEqual(listed.sort(), ['found', 'nested', 'root']);
  const controller = new AbortController();
  const read = session.eventAt;
  session.eventAt = seq => {
    if (seq === 700) controller.abort();
    return read(seq);
  };
  await assert.rejects(tools.runTool('history_list', archive, {}, { session, signal: controller.signal }), { name: 'AbortError' });
});

await runCheck('continuation wave and cache selection reserve only the included parent task', () => {
  const input = delegationCases[0];
  const session = createSession(input.events, input);
  const policy = { ...DEFAULT_CONFIG, continuationMaxBytes: 32000, continuationMemoryBytes: 4096 };
  const task = renderDelegatedTask(select(session).delegatedTask);
  const plans = [];
  const estimateCheckpointTokens = blocks => {
    plans.push(blocks[0].text);
    return 500;
  };
  const capacity = { shrinkTokenLimit: 64000, shrinkLimit: 200000 };
  const wave = selectContinuationWave(session, { policy, capacity, checkpointBudgetTokens: 8192, estimateCheckpointTokens });
  assert.ok(wave);
  assert.ok(plans.some(plan => plan.includes(task)));
  const cached = createSession([user('prior')], input);
  replaceSpan(cached);
  applyEvents(cached, [input.events.at(-1), buildMessage('assistant', 'retained tail')]);
  const nodes = cached.surface.nodes.map((seq, index) => ({ seq, tokens: index === 1 ? 30000 : 5000 }));
  const measure = { nodes, totalTokens: 40000 };
  const plain = planContinuationMemory([], policy);
  const tight = { ...policy, continuationMaxBytes: Buffer.byteLength(plain.base) + 2048 };
  const choose = () => selectCachePreservingRange(cached, measure, 5000, tight, undefined, { continuation: true });
  assert.equal(choose(), null);
  cached.header.origin = 'ordinary';
  assert.ok(choose());
});

await runCheck('three prompt slots and render-only report inheritance', () => {
  for (const language of ['en', 'zh']) {
    const prompt = buildCompactionInstruction(language, { previousSummary: 'prior' });
    assert.doesNotMatch(prompt, /four v2 sections|<weave_s4>/);
    assert.match(prompt, language === 'en' ? /three slots/ : /三个槽位/);
  }
  const session = createSession([buildMessage('assistant', 'Build passed. Tests completed successfully.')]);
  const report = collectWorkReport(session, [0]);
  assert.match(renderWorkReport(report), /^Latest assistant work report WITHIN THIS SPAN/);
  const ref = workReportRef(report);
  replaceSpan(session, { workReport: ref });
  const inherited = collectWorkReport(session, session.surface.nodes);
  assert.match(renderWorkReport(inherited), /^Latest assistant work report \(inherited/);
  assert.deepEqual(workReportRef(inherited), ref);
});

await runCheck('retry observations separate local repair, dispatch, wire failure and recovery', async () => {
  let calls = 0;
  const result = await summarizeWithChain({
    ctx: { llm: { async *stream() {
      if (++calls <= 2) throw Object.assign(new Error('transport'), { code: 'ECONNRESET' });
      yield { type: 'text-delta', text: 'private draft' };
      yield { type: 'finish', kind: 'stop' };
    } } },
    agent: { session: { id: 'm3' } }, input: { messages: [user('source').data] },
    chain: { targets: [{ provider: 'probe', model: 'offline' }] }, signal: new AbortController().signal,
    options: { language: 'en', maxTokens: 1024, timeoutMs: 5000, retryDelayMs: 0, retryCount: 2,
      validate: result => result.rawText === 'restored' ? { ok: true } : { ok: false, code: 'CONSTRAINT_LOST' },
      reconstruct: ({ result }) => ({ ...result, rawText: 'restored' }) },
  });
  assert.equal(calls, 3);
  assert.deepEqual(result.retryDiagnostics, { localReconstructions: 1, modelDispatches: 3,
    transportRetries: 2, repeatedErrorCodes: 1, recovered: true });
});

console.log(JSON.stringify({ results }, null, 2));
if (results.some(result => !result.pass)) process.exitCode = 1;
