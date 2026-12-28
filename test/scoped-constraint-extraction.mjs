import { sourceEvidenceSentencesWithSections } from '../lib/core/text-structure.js';
import assert from 'node:assert/strict';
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
  const codeBan = sourceEvidenceSentencesWithSections(reqs[0].text).find(item => item.text.includes('不要动代码，不要提交'));
  assert.equal(codeBan.section, '三、分段控制器动效优化（只出方案，不实施，等用户拍板）');
  assert.equal(lines.includes('不要动代码，不要提交。'), false);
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
  const items = sourceEvidenceSentencesWithSections(reqs[0].text);
  assert.equal(items.find(item => item.text.includes('Do not modify')).section, '2. Migration Plan (design only)');
  assert.equal(items.find(item => item.text.includes('Never expose')).section, 'Global Constraints');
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

console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
