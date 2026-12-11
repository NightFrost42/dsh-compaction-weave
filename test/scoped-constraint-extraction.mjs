import assert from 'node:assert/strict';
import { auditCompaction, extractConstraintLines, sourceConstraintEvidence } from '../lib/audit.js';
import { hasExplicitShortProhibitionFlip } from '../lib/audit/polarity.js';
import { memoryPolicyInstruction, memoryRequirements } from '../lib/memory-policy.js';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}:`, err?.stack ?? err);
  }
}

const MULTI_SECTION_PROMPT = [
  '这是手机端 App 的界面改动，分三件，前两件直接做，第三件只出方案等拍板。',
  '',
  '【一、远控面板「手机」态信息量（直接改）】',
  '要求：对齐「电脑」那一侧的信息密度，取不到的就不要硬凑假数据。',
  '',
  '【二、全局分段控制器激活态去边线（直接改）】',
  '要求全局向远控面板这套对齐——激活的按钮一律不要边线。',
  '',
  '【三、分段控制器动效优化（只出方案，不实施，等用户拍板）】',
  '研究切换与按下的细节交互动效怎么优化，给出 2-3 个可选方向。不要动代码，不要提交。',
  '',
  '【边界】',
  '- 前两件可以改，但不要顺手扩大范围去改别的观感；改完把改了哪些文件、逐帧复核结论说清楚。',
  '- 第三件严格只出方案，不许先动手。',
  '- 视觉判断要有截图或逐帧依据，不要靠猜。',
].join('\n');

test('section-scoped prohibition retains parent bracket heading in memoryRequirements', () => {
  const reqs = memoryRequirements([{ seq: 10, text: MULTI_SECTION_PROMPT }]);
  assert.equal(reqs.length, 1);
  const lines = reqs[0].text.split('\n');
  const codeBan = lines.find((l) => l.includes('不要动代码，不要提交'));
  assert.ok(codeBan, 'code ban line should be extracted');
  assert.match(
    codeBan,
    /^\[三、分段控制器动效优化（只出方案，不实施，等用户拍板）\]\s+不要动代码，不要提交。$/,
    'section-scoped prohibition must carry its parent section heading',
  );
  // Ensure no naked unscoped "不要动代码，不要提交。" exists
  assert.equal(lines.includes('不要动代码，不要提交。'), false);
});

test('global boundary heading resets section scope and keeps semicolon balancing clause', () => {
  const reqs = memoryRequirements([{ seq: 10, text: MULTI_SECTION_PROMPT }]);
  const lines = reqs[0].text.split('\n');
  const balance = lines.find((l) => l.includes('前两件可以改'));
  assert.ok(balance, 'semicolon balancing boundary clause must not be dropped from memoryRequirements');
  assert.equal(balance.startsWith('['), false, 'global 【边界】 heading must reset section scope');
  const visual = lines.find((l) => l.includes('视觉判断要有截图'));
  assert.ok(visual);
  assert.equal(visual.startsWith('['), false, 'items under 【边界】 remain global');
});

test('extractConstraintLines is idempotent on already-prefixed scoped lines', () => {
  const first = sourceConstraintEvidence(MULTI_SECTION_PROMPT, { includeSectionScope: true, allowSemicolon: true });
  const second = sourceConstraintEvidence(first.join('\n'), { includeSectionScope: true, allowSemicolon: true });
  assert.deepEqual(second, first);
});

test('markdown and bold section headings attach scope for English prompts', () => {
  const mdPrompt = [
    '### 1. API Fix (implement)',
    'Update the endpoint handler.',
    '',
    '### 2. Migration Plan (design only)',
    'Draft a migration RFC. Do not modify production code.',
    '',
    '## Global Constraints',
    'Never expose API keys.',
  ].join('\n');
  const reqs = memoryRequirements([{ seq: 1, text: mdPrompt }]);
  assert.equal(reqs.length, 1);
  const lines = reqs[0].text.split('\n');
  assert.ok(lines.some((l) => l === '[2. Migration Plan (design only)] Do not modify production code.'));
  assert.ok(lines.some((l) => l === 'Never expose API keys.'));
});

test('memoryPolicyInstruction includes anti-escalation guidance for [section] scopes', () => {
  const policy = memoryPolicyInstruction({
    active: [{ seq: 10, text: MULTI_SECTION_PROMPT }],
    retained: [],
    governing: [],
    decisions: [],
  });
  assert.match(policy, /\[section\]/);
  assert.match(policy, /never escalate a section-scoped prohibition/i);
});

test('auditCompaction allows accurate summary authorizing other sections while keeping section 3 prohibition', () => {
  const summary = [
    '## 1. 活跃约束与参数',
    '- 一、二两件可以直接改代码（手机态信息密度对齐电脑态，全局分段控制器激活项去边线，不扩大范围）。',
    '- 三、分段控制器动效优化只出方案，不要动代码，不要提交，不许先动手。',
    '- 视觉判断要有截图或逐帧依据，不要靠猜。',
  ].join('\n');
  const report = auditCompaction({
    userMessages: [{ seq: 10, text: MULTI_SECTION_PROMPT }],
    summaryText: summary,
    checkpointText: summary,
  });
  const polarityIssues = report.lost.filter((item) => item.reason === 'polarity');
  assert.deepEqual(polarityIssues, [], `expected 0 polarity flips, got ${JSON.stringify(polarityIssues)}`);
});

test('auditCompaction still catches genuine polarity flip on the scoped section itself', () => {
  const scopedPrompt = [
    '【一、接口修复（直接改）】',
    '可以修改接口配置。',
    '',
    '【二、动效方案（只出方案，不实施）】',
    '不要修改路由配置。',
  ].join('\n');
  const goodSummary = [
    '## 1. 活跃约束与参数',
    '- 一、接口修复可以直接修改接口配置。',
    '- 二、动效方案不要修改路由配置。',
  ].join('\n');
  const goodReport = auditCompaction({
    userMessages: [{ seq: 10, text: scopedPrompt }],
    summaryText: goodSummary,
    checkpointText: goodSummary,
  });
  assert.deepEqual(goodReport.lost.filter((item) => item.reason === 'polarity'), []);

  const badSummary = [
    '## 1. 活跃约束与参数',
    '- 一、接口修复可以直接修改接口配置。',
    '- 二、动效方案可以直接修改路由配置。',
  ].join('\n');
  const badReport = auditCompaction({
    userMessages: [{ seq: 10, text: scopedPrompt }],
    summaryText: badSummary,
    checkpointText: badSummary,
  });
  const polarityIssues = badReport.lost.filter((item) => item.reason === 'polarity');
  assert.ok(polarityIssues.length > 0, 'flipping the scoped section itself must still be caught');
});

test('auditCompaction still catches unscoped global prohibition flips strictly', () => {
  const report = auditCompaction({
    userMessages: [{ seq: 1, text: '不要修改密码。' }],
    summaryText: '## 1. 约束\n允许修改密码。',
    checkpointText: '## 1. 约束\n允许修改密码。',
  });
  assert.ok(report.lost.some((item) => item.reason === 'polarity'));
});

test('auditCompaction respects carried inline [section] prefix from prior memoryRequirements', () => {
  const carried = '[三、分段控制器动效优化（只出方案，不实施）] 不要修改代码。';
  const goodSummary = '## 1. 约束\n前两件可以直接修改代码；三、分段控制器动效优化不要修改代码。';
  const report = auditCompaction({
    userMessages: [{ seq: 10, text: carried }],
    summaryText: goodSummary,
    checkpointText: goodSummary,
  });
  const polarityIssues = report.lost.filter((item) => item.reason === 'polarity');
  assert.deepEqual(polarityIssues, []);
});

test('extractConstraintLines and sourceConstraintEvidence keep [section] scope opt-in by default', () => {
  const prompt = [
    '## 一、背景',
    '先阅读配置。',
    '',
    '## 三、分段控制器动效优化（只出方案，不实施）',
    '不要修改代码。',
  ].join('\n');

  const defaultLines = extractConstraintLines(prompt);
  assert.ok(defaultLines.some((line) => line.includes('不要修改代码')));
  assert.ok(defaultLines.every((line) => !line.startsWith('[')));

  const defaultEvidence = sourceConstraintEvidence(prompt);
  assert.ok(defaultEvidence.some((line) => line.includes('不要修改代码')));
  assert.ok(defaultEvidence.every((line) => !line.startsWith('[')));

  const scopedEvidence = sourceConstraintEvidence(prompt, { includeSectionScope: true });
  assert.ok(scopedEvidence.some((line) => line.startsWith('[三、分段控制器动效优化') && line.includes('不要修改代码')));

  const reqs = memoryRequirements([{ seq: 1, text: prompt }]);
  assert.equal(reqs.length, 1);
  assert.ok(reqs[0].text.includes('[三、分段控制器动效优化') && reqs[0].text.includes('不要修改代码'));
});

test('summaryPreservesProhibition requires section token overlap when sectionTokens is non-empty', () => {
  const opts = { section: '三、分段控制器动效优化（只出方案，不实施）' };

  // Unscoped or wrong-section negation must NOT count as preserving the section-3 prohibition,
  // so an affirmative flip elsewhere is still flagged.
  assert.ok(
    hasExplicitShortProhibitionFlip(
      '不要修改支付配置。',
      '不要修改支付配置。\n第一部分允许修改支付配置。',
      false,
      opts,
    ),
    'unscoped negation must not suppress flip detection under section scope',
  );
  assert.ok(
    hasExplicitShortProhibitionFlip(
      '不要修改支付配置。',
      '日志模块不要修改支付配置。\n第一部分允许修改支付配置。',
      false,
      opts,
    ),
    'wrong-section negation must not suppress flip detection under section scope',
  );

  // Correctly scoped preservation suppresses an unrelated section affirmative clause
  assert.equal(
    hasExplicitShortProhibitionFlip(
      '不要修改支付配置。',
      '三、分段控制器动效优化不要修改支付配置。\n第一部分允许修改支付配置。',
      false,
      opts,
    ),
    null,
  );
});

test('auditCompaction catches global escalation polarity flip even when section prohibition is also mentioned', () => {
  const userPrompt = [
    '## 一、登录改造',
    '可以直接修改支付配置。',
    '',
    '## 三、分段控制器动效优化（只出方案，不实施）',
    '不要修改支付配置。',
  ].join('\n');

  const flippedSummary = [
    '## 1. 约束与方案',
    '三、分段控制器动效优化不要修改支付配置。',
    '经讨论全局允许修改支付配置。',
  ].join('\n');

  const report = auditCompaction({
    userMessages: [{ seq: 1, text: userPrompt }],
    summaryText: flippedSummary,
    checkpointText: flippedSummary,
  });
  const polarityIssues = report.lost.filter((item) => item.reason === 'polarity');
  assert.ok(polarityIssues.length > 0, 'expected global escalation flip to be flagged as polarity issue');
});

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
