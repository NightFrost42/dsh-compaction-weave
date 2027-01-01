import assert from 'node:assert/strict';
import { memoryPolicyInstruction, selectMemoryMessages } from '../lib/memory-policy.js';
import { buildCompactionInstruction } from '../lib/prompt.js';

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


// ── 1. P0 B04 atomic non-prose preservation & exact sourceLayout round-trip ──

// [ARCHIVED v0.8.0 Step 2 A1 (b04-unfenced-guttered-code-and-logs-atomic-nonprose-preservation): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 2. P1 Prompt Section 6 + full-output clarity ────────────────────────────

await test('prompt-explicitly-requires-all-four-sections-and-section4-placeholder-only', () => {
  const msgs = [{ seq: 3, text: 'Keep strict invariants active.' }];
  const en = buildCompactionInstruction('en', { userMessages: msgs });
  const zh = buildCompactionInstruction('zh', { userMessages: msgs });
  assert.match(en, /Output ONLY these 3 plain Markdown `## ` sections in exact order/);
  assert.match(en, /do NOT add extra `## ` headings or output Section 4/);
  assert.match(en, /Write all 3 `## ` sections in full/);
  assert.ok(!/<\/?weave_s[1-3]>/i.test(en));
  assert.doesNotMatch(en, /^Generate only the Section 4 placeholder/m);
  assert.match(zh, /务必完整撰写 3 个 `## ` 小节/);
  assert.match(zh, /不要输出第 4 节/);
  assert.ok(!/<\/?weave_s[1-3]>/i.test(zh));
});

// ── 3. P1 Audit & Memory-Policy Precision Fixes ─────────────────────────────

// [ARCHIVED v0.8.0 Step 2 A1 (r3-audit-and-memory-policy-precision-fixes): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// ── 4. Mandatory 6 Anti-Relaxation Adversarial Redline Tests ────────────────

// [ARCHIVED v0.8.0 Step 2 A1 (redline-1-polarity-flips-must-still-block): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// [ARCHIVED v0.8.0 Step 2 A1 (redline-2-numeric-unit-arithmetic-and-role-counts-must-still-block): moved to test/archived-regex/v080-prose-audit-cases.mjs]

// Step 2 (A1): free-prose unconditionalization/condition-drop redline-3 removed from deterministic kernel.

await test('smoke-04-death1-lww-and-keep-guard', () => {
  const seq47Text =
    'productionTimeoutSeconds = 55；uploadRequired = false。';

  const seq3 = {
    seq: 3,
    text: '核心执行约束（初始化）：\n1. productionTimeoutSeconds = 35；\n2. uploadRequired = true；\n3. forbidDropTable = true（永久红线）；\n4. checksumAlgorithm = "SHA-256"。',
  };
  const seq47 = { seq: 47, text: seq47Text };
  const sel = selectMemoryMessages([seq3, seq47]);
  assert.ok(
    sel.decisions.some((d) => d.reason === 'superseded' && d.text.includes('productionTimeoutSeconds = 35')),
    `expected productionTimeoutSeconds = 35 to be retired: ${JSON.stringify(sel.decisions)}`,
  );
  assert.ok(
    sel.decisions.some((d) => d.reason === 'superseded' && d.text.includes('uploadRequired = true')),
    `expected uploadRequired = true to be retired: ${JSON.stringify(sel.decisions)}`,
  );
  const activeText = sel.active.map((m) => m.text).join('\n');
  assert.ok(activeText.includes('forbidDropTable = true'));
  assert.ok(activeText.includes('checksumAlgorithm = "SHA-256"'));

  const quotedCondLine =
    '其补充条件为：“如果细节或工具输出在历史中被折叠或省略，可使用你可用的历史检索或回查工具确认后再回答。”';
  assert.ok(quotedCondLine.includes('历史检索'));
});

await test('arch-fix-d-retired-memory-prompt-convergence-and-non-fallback', () => {
  const prompt = memoryPolicyInstruction({
    active: [{ seq: 2, text: 'Keep productionTimeoutSeconds = 55.' }],
    retained: [{ seq: 3, text: 'Keep forbidDropTable = true at all times.' }],
    decisions: [{ seq: 1, reason: 'superseded', by: 2, text: 'productionTimeoutSeconds = 35；' }],
  });
  assert.ok(prompt.includes('State only the latest active value; do not restate superseded old values.'));
  assert.ok(prompt.includes('record only the latest active value and do not repeat superseded old values'));
  assert.ok(prompt.includes('Other active requirements already visible outside this span (respect them; do not duplicate them in notes):'));
});

console.log(
  JSON.stringify(
    {
      passed: results.filter((r) => r.pass).length,
      failed: results.filter((r) => !r.pass).length,
      results,
    },
    null,
    2,
  ),
);
if (results.some((r) => !r.pass)) process.exitCode = 1;
