import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../lib/config.js';
import { planContinuationMemory } from '../lib/continuation.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { computeContinuationRetainedTokens, guardRequestBudget } from '../lib/engine/routing-budget.js';
import { attachArchiveWriteFailure } from '../lib/engine/shared.js';
import {
  beginDiagnosticAttempt,
  FailureDiagnostics,
  failureExplanation,
  finishDiagnosticAttempt,
} from '../lib/failure-diagnostics.js';
import { CompactionArchive } from '../lib/history.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import { safeErrorText } from '../lib/redact.js';
import { asManualError } from '../lib/manual-error.js';
import { summarizeWithChain } from '../lib/summary.js';
import { compileAndValidateCheckpoint } from '../lib/checkpoint-compile.js';
import { buildCompactionInstruction, renderRepairFeedback } from '../lib/prompt.js';
import {
  analyzeCheckpointSlots,
  compileCheckpointDraft,
  compileCheckpointSlots,
  compileMarkdownSections,
  EN_V2_SECTION_TITLES,
  unwrapJsonSectionMap,
  validateSummaryStructure,
  ZH_V2_SECTION_TITLES,
} from '../lib/validate.js';

const rows = [];
async function test(name, fn) {
  try {
    await fn();
    rows.push({ name, pass: true });
  } catch (e) {
    rows.push({ name, pass: false, error: e.stack || e.message });
  }
}

await test('v082-slots-standard-zh-en-and-auto-compile', () => {
  const enCompiled = compileCheckpointSlots(
    [
      '<weave_s1>',
      '- Keep listenPort: 9443.',
      '</weave_s1>',
      '<weave_s2>',
      '- Checked lib/prompt.js.',
      '</weave_s2>',
      '<weave_s3>',
      '- Run unit tests.',
      '</weave_s3>',
    ].join('\n'),
    { language: 'en' },
  );
  const enStruct = validateSummaryStructure(enCompiled, { language: 'en', format: 'v2' });
  assert.equal(enStruct.ok, true, enStruct.message);
  assert.ok(enCompiled.includes(`## 1. ${EN_V2_SECTION_TITLES[0]}`));
  assert.ok(enCompiled.includes(`## 4. ${EN_V2_SECTION_TITLES[3]}\n[filled by engine]`));

  const zhCompiled = compileCheckpointSlots(
    [
      '<weave_s1>',
      '- 必须保留端口 9443。',
      '</weave_s1>',
      '<weave_s2>',
      '',
      '</weave_s2>',
      '<weave_s3>',
      '- 下一步全量回归。',
      '</weave_s3>',
    ].join('\n'),
    { language: 'auto' },
  );
  const zhStruct = validateSummaryStructure(zhCompiled, { language: 'zh', format: 'v2' });
  assert.equal(zhStruct.ok, true, zhStruct.message);
  assert.ok(zhCompiled.includes(`## 1. ${ZH_V2_SECTION_TITLES[0]}`));
  assert.ok(zhCompiled.includes(`## 2. ${ZH_V2_SECTION_TITLES[1]}\n（无）`));
  assert.ok(zhCompiled.includes(`## 4. ${ZH_V2_SECTION_TITLES[3]}\n[由引擎填充]`));
});

await test('v082-slots-tolerate-missing-closes-and-dedup-redundant-headings', () => {
  const weakModel = [
    'Preamble ignored cleanly',
    '  <WEAVE_S1>',
    '## 1. Active Constraints and Red Lines',
    '',
    '- Never drop prod DB.',
    '<weave_s2>',
    '## 2. Verified State and Artifacts',
    '- Ran checks inside ```sh fence:',
    '```markdown',
    '<weave_s1>inside code fence must NOT split</weave_s1>',
    '<weave_s99>also ignored</weave_s99>',
    '```',
    '<weave_s3>',
    '- Ship release',
  ].join('\n');

  const compiled = compileCheckpointSlots(weakModel, { language: 'en' });
  const struct = validateSummaryStructure(compiled, { language: 'en', format: 'v2' });
  assert.equal(struct.ok, true, struct.message);
  assert.equal(compiled.includes('## 1. Active Constraints and Red Lines'), false);
  assert.equal(compiled.split('## 2. Verified State and Artifacts').length, 2, 'redundant section 2 heading inside slot must be stripped once');
  assert.ok(compiled.includes(`## 2. ${EN_V2_SECTION_TITLES[1]}\n- Ran checks`));
  assert.ok(compiled.includes('<weave_s1>inside code fence must NOT split</weave_s1>'));
  assert.ok(compiled.includes('- Never drop prod DB.'));
  assert.ok(compiled.includes('- Ship release'));
});

await test('v082-slots-adjacent-literal-close-substantive-heading-and-fail-closed-malformed', async () => {
  // P1 #3: adjacent closed blocks and chained unclosed blocks on one line must preserve full section 2 body.
  const adjacentClosed = '<weave_s1>Rule</weave_s1><weave_s2>Verified artifact</weave_s2>\n<weave_s3>Next</weave_s3>';
  const adjCompiled = compileCheckpointSlots(adjacentClosed, { language: 'en' });
  assert.equal(validateSummaryStructure(adjCompiled, { language: 'en', format: 'v2' }).ok, true);
  assert.ok(adjCompiled.includes('## 2. Verified State and Artifacts\nVerified artifact'));
  assert.equal(adjCompiled.includes('## 2. Verified State and Artifacts\n(none)'), false);

  const chainedUnclosed = '<weave_s1>Rule<weave_s2>Verified artifact 2<weave_s3>Next 3';
  const chainCompiled = compileCheckpointSlots(chainedUnclosed, { language: 'en' });
  assert.equal(validateSummaryStructure(chainCompiled, { language: 'en', format: 'v2' }).ok, true);
  assert.ok(chainCompiled.includes('## 2. Verified State and Artifacts\nVerified artifact 2'));

  // P2 #4: inline backticked / quoted closing tags mid-line must NOT truncate slot body.
  const literalMention = [
    '<weave_s1>',
    'Do not emit `</weave_s1>` in output.',
    'Do not emit "</weave_s1>" in output.',
    'Must keep listenPort=9443.',
    '</weave_s1>',
    '<weave_s2>Verified</weave_s2>',
    '<weave_s3>Next</weave_s3>',
  ].join('\n');
  const litCompiled = compileCheckpointSlots(literalMention, { language: 'en' });
  assert.equal(validateSummaryStructure(litCompiled, { language: 'en', format: 'v2' }).ok, true);
  assert.ok(litCompiled.includes('Do not emit `</weave_s1>` in output.'));
  assert.ok(litCompiled.includes('Do not emit "</weave_s1>" in output.'));
  assert.ok(litCompiled.includes('Must keep listenPort=9443.'));

  // P2 #5: substantive headings & non-matching numbered headings inside a slot MUST NOT be deleted.
  const substantiveHeading = [
    '<weave_s1>',
    '## 1. Never delete production backups',
    '</weave_s1>',
    '<weave_s2>',
    '## 2. Custom non-canonical title',
    '- Checked artifact.',
    '</weave_s2>',
    '<weave_s3>- Next</weave_s3>',
  ].join('\n');
  const subCompiled = compileCheckpointSlots(substantiveHeading, { language: 'en' });
  assert.equal(validateSummaryStructure(subCompiled, { language: 'en', format: 'v2' }).ok, true);
  assert.ok(subCompiled.includes('## 1. Never delete production backups'));
  assert.ok(subCompiled.includes('## 2. Custom non-canonical title'));

  const wrongSlotCanonical = compileCheckpointSlots(
    '<weave_s1>- Rule</weave_s1>\n<weave_s2>\n## 1. Active Constraints and Parameters\n- Artifact.\n</weave_s2>\n<weave_s3>- Next</weave_s3>',
    { language: 'en' },
  );
  assert.ok(wrongSlotCanonical.includes('## 1. Active Constraints and Parameters\n- Artifact.'));

  // P2 #7: malformed slots followed by valid legacy ## 1..4 Markdown MUST fail closed.
  const validLegacyTail = [
    `## 1. ${EN_V2_SECTION_TITLES[0]}`,
    '- Keep rule.',
    `## 2. ${EN_V2_SECTION_TITLES[1]}`,
    '- Ok.',
    `## 3. ${EN_V2_SECTION_TITLES[2]}`,
    '- Next.',
    `## 4. ${EN_V2_SECTION_TITLES[3]}`,
    '[filled by engine]',
  ].join('\n');
  for (const malformedMixed of [
    `<weave_s1>Partial</weave_s1>\n${validLegacyTail}`,
    `<weave_s1>Dup 1</weave_s1>\n<weave_s1>Dup 2</weave_s1>\n<weave_s2>B</weave_s2>\n<weave_s3>C</weave_s3>\n${validLegacyTail}`,
    `<weave_s2>Out</weave_s2>\n<weave_s1>In</weave_s1>\n<weave_s3>C</weave_s3>\n${validLegacyTail}`,
    `<weave_s1>   </weave_s1>\n<weave_s2></weave_s2>\n<weave_s3>\n</weave_s3>\n${validLegacyTail}`,
    `<weave_s1>Rule<weave_s1>Dup</weave_s1><weave_s2>State</weave_s2><weave_s3>Next</weave_s3>`,
    `<weave_s1>Rule<weave_s1>Dup</weave_s1><weave_s2>State</weave_s2><weave_s3>Next</weave_s3>\n${validLegacyTail}`,
  ]) {
    const check = validateSummaryStructure(malformedMixed, { language: 'en', format: 'v2' });
    assert.equal(check.ok, false, 'malformed slots + legacy markdown must fail closed');
    assert.equal(check.code, 'SUMMARY_STRUCTURE_INVALID');
  }
  const nestedJson = JSON.stringify({
    summary: '<weave_s1>Rule<weave_s1>Dup</weave_s1><weave_s2>State</weave_s2><weave_s3>Next</weave_s3>',
  });
  assert.equal(unwrapJsonSectionMap(nestedJson, { language: 'en', format: 'v2' }), nestedJson);

  // Multiline inline backtick literal inside slot 1 must NOT truncate at `</weave_s1>` on its own line.
  const multilineBacktick = [
    '<weave_s1>',
    'Do not emit `',
    '</weave_s1>',
    '` in output.',
    'Never deploy production.',
    '<weave_s2>State</weave_s2>',
    '<weave_s3>Next</weave_s3>',
  ].join('\n');
  const mlCompiled = compileCheckpointSlots(multilineBacktick, { language: 'en' });
  assert.equal(validateSummaryStructure(mlCompiled, { language: 'en', format: 'v2' }).ok, true);
  assert.ok(mlCompiled.includes('Never deploy production.'));
  assert.ok(mlCompiled.includes('## 2. Verified State and Artifacts\nState'));

  // Mixed-delimiter multiline backtick span must match exact delimiter length (not prefix of ```),
  // and escaped/unmatched stray backticks must NEVER suppress subsequent structural slot tags.
  const mixedBacktickRuns = [
    '<weave_s1>',
    'Example ``text ``` code `',
    '</weave_s1>',
    '`` done.',
    '',
    'Never deploy production.',
    '<weave_s2>State</weave_s2>',
    '<weave_s3>Next</weave_s3>',
  ].join('\n');
  const mixedCompiled = compileCheckpointSlots(mixedBacktickRuns, { language: 'en' });
  assert.equal(validateSummaryStructure(mixedCompiled, { language: 'en', format: 'v2' }).ok, true);
  assert.ok(mixedCompiled.includes('Never deploy production.'));
  const mixedJson = unwrapJsonSectionMap(JSON.stringify({ summary: mixedBacktickRuns }), { language: 'en', format: 'v2' });
  assert.equal(validateSummaryStructure(mixedJson, { language: 'en', format: 'v2' }).ok, true);
  assert.ok(mixedJson.includes('Never deploy production.'));

  for (const strayBacktickBody of ['Keep the \\` marker.', 'Keep the ` marker.']) {
    const rawStray = [
      '<weave_s1>',
      strayBacktickBody,
      '</weave_s1>',
      '<weave_s2>State ok</weave_s2>',
      '<weave_s3>Next ok</weave_s3>',
    ].join('\n');
    const strayCompiled = compileCheckpointSlots(rawStray, { language: 'en' });
    assert.equal(validateSummaryStructure(strayCompiled, { language: 'en', format: 'v2' }).ok, true, strayBacktickBody);
    assert.ok(strayCompiled.includes(strayBacktickBody));
    assert.ok(strayCompiled.includes('## 2. Verified State and Artifacts\nState ok'));
  }

  // P2 #6: continuation output containing unfenced slot examples MUST NOT be rewritten into v2 Markdown,
  // even if the instruction/focus itself mentions `<weave_s1>` and omits explicit `outputFormat`.
  const contText = [
    '## Goal',
    'Continue task.',
    '## State',
    '<weave_s1>example</weave_s1>',
    '<weave_s2>state example</weave_s2>',
    '<weave_s3>next example</weave_s3>',
    '## Next',
    'Keep remaining notes.',
    '## Uncertain',
    'None.',
  ].join('\n');
  for (const extraOpts of [
    {
      instruction: 'Continue using ## Goal, ## State, ## Next, and ## Uncertain headings.',
      outputFormat: 'continuation',
    },
    {
      instruction: 'Continue using ## Goal, ## State, ## Next, and ## Uncertain headings.\nFocus: Preserve the <weave_s1> parsing examples.',
    },
  ]) {
    const contRes = await summarizeWithChain({
      ctx: {
        llm: {
          async *stream() {
            yield { type: 'text-delta', text: contText };
            yield { type: 'finish', kind: 'stop', usage: { inputTokens: 80, outputTokens: 40 } };
          },
        },
      },
      agent: { session: { id: 'sess-cont-isolation' } },
      input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Continue.' }] }] },
      chain: { targets: [{ provider: 'local', model: 'fixture' }] },
      options: {
        ...extraOpts,
        maxTokens: 1024,
        timeoutMs: 5000,
        language: 'en',
        retryCount: 0,
        retryDelayMs: 0,
      },
    });
    assert.equal(contRes.rawText, contText);
    assert.ok(contRes.rawText.includes('## Goal'));
    assert.ok(contRes.rawText.includes('Keep remaining notes.'));
  }
});

await test('v082-slots-reject-partial-duplicate-reordered-empty-and-preserve-bili', () => {
  const partial = '<weave_s1>\n- Rule A\n</weave_s1>\n<weave_s3>\n- Next C\n</weave_s3>';
  assert.equal(compileCheckpointSlots(partial, { language: 'en' }), partial);
  const partialCheck = validateSummaryStructure(partial, { language: 'en', format: 'v2' });
  assert.equal(partialCheck.ok, false);
  assert.equal(partialCheck.code, 'SUMMARY_STRUCTURE_INVALID');
  assert.deepEqual(partialCheck.detectedHeadings, ['slot <weave_s1>', 'slot <weave_s3>']);

  const duplicate = '<weave_s1>A</weave_s1>\n<weave_s1>A2</weave_s1>\n<weave_s2>B</weave_s2>\n<weave_s3>C</weave_s3>';
  assert.equal(compileCheckpointSlots(duplicate, { language: 'en' }), duplicate);
  assert.equal(validateSummaryStructure(duplicate, { language: 'en', format: 'v2' }).ok, false);

  const reordered = '<weave_s2>B</weave_s2>\n<weave_s1>A</weave_s1>\n<weave_s3>C</weave_s3>';
  assert.equal(compileCheckpointSlots(reordered, { language: 'en' }), reordered);
  assert.equal(validateSummaryStructure(reordered, { language: 'en', format: 'v2' }).ok, false);

  const allEmpty = '<weave_s1>\n  \n</weave_s1>\n<weave_s2></weave_s2>\n<weave_s3>\n</weave_s3>';
  assert.equal(compileCheckpointSlots(allEmpty, { language: 'en' }), allEmpty);
  assert.equal(validateSummaryStructure(allEmpty, { language: 'en', format: 'v2' }).ok, false);

  const biliPayload = '<bili-snapshot>\n<weave_s1>hi</weave_s1>\n<weave_s2>b</weave_s2>\n<weave_s3>c</weave_s3>';
  assert.equal(compileCheckpointSlots(biliPayload, { language: 'en' }), biliPayload);
  const biliCheck = validateSummaryStructure(biliPayload, { language: 'en', format: 'v2' });
  assert.equal(biliCheck.ok, false);
  assert.equal(biliCheck.code, 'SUMMARY_FOREIGN_BILI_FORMAT');
});

await test('v082-slots-json-unwrap-end-to-end-chain-and-issue48-markdown-fallback', async () => {
  const jsonWrappedSlots = JSON.stringify({
    summary: '<weave_s1>- Keep WAL enabled</weave_s1>\n<weave_s2>- Verified</weave_s2>\n<weave_s3>- Next</weave_s3>',
  });
  const unwrapped = unwrapJsonSectionMap(jsonWrappedSlots, { language: 'en', format: 'v2' });
  assert.equal(validateSummaryStructure(unwrapped, { language: 'en', format: 'v2' }).ok, true);

  const chainResult = await summarizeWithChain({
    ctx: {
      llm: {
        async *stream() {
          yield {
            type: 'text-delta',
            text: '<weave_s1>\n- Preserve port 9443\n</weave_s1>\n<weave_s2>\n- Checked ok\n</weave_s2>\n<weave_s3>\n- Proceed\n</weave_s3>',
          };
          yield { type: 'finish', kind: 'stop', usage: { inputTokens: 100, outputTokens: 50 } };
        },
      },
    },
    agent: { session: { id: 'sess-slot-e2e' } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep port 9443.' }] }] },
    chain: { targets: [{ provider: 'local', model: 'fixture' }] },
    options: { maxTokens: 1024, timeoutMs: 5000, language: 'en', retryCount: 0, retryDelayMs: 0 },
  });
  assert.equal(validateSummaryStructure(chainResult.rawText, { language: 'en', format: 'v2' }).ok, true);
  assert.ok(chainResult.rawText.includes('## 4. Verbatim User Anchors\n[filled by engine]'));

  // Legacy Markdown compatibility including #48 4 observed variants, while still rejecting free-form ## 1. 总结.
  for (const [sec1, sec3, sec4, lang] of [
    ['Active Constraints and Red Lines', 'Decisions, Open Issues and Next', 'Verbatim User Anchors', 'en'],
    ['Active Constraints and Hard Rules', 'Decisions, Open Issues and Next', 'Verbatim User Anchors', 'en'],
    ['活跃约束与参数', '决策、遗留问题与下一步', '逐字用户锚点', 'zh'],
    ['活跃约束与参数', '关键决策、遗留问题与下一步', '逐字用户锚点', 'zh'],
  ]) {
    const md = `## 1. ${sec1}\n- ok\n## 2. ${lang === 'zh' ? '已核实状态与产物' : 'Verified State and Artifacts'}\n- ok\n## 3. ${sec3}\n- ok\n## 4. ${sec4}\n${lang === 'zh' ? '[由引擎填充]' : '[filled by engine]'}`;
    assert.equal(validateSummaryStructure(md, { language: lang, format: 'v2' }).ok, true, md);
  }
  const badMd = '## 1. 总结\n- x\n## 2. 状态\n- y\n## 3. 下一步\n- z\n## 4. 原话\n[由引擎填充]';
  assert.equal(validateSummaryStructure(badMd, { language: 'zh', format: 'v2' }).ok, false);
});


await test('issue46-continuation-too-large-budget-arith-and-preflight-diagnostics', async () => {
  const arithErr = Object.assign(new Error('Protected system context leaves insufficient room for the requested minimum reduction.'), {
    code: 'CONTINUATION_TOO_LARGE',
    throwSite: 'budget-arith-exhausted',
    retainedTokens: 281667,
    reductionTarget: 160000,
    available: -121667,
    thresholdTokens: 800000,
    archivedTokens: 45000,
    committedChunks: 2,
    partialCommit: true,
  });

  const diagRoot = fs.mkdtempSync(join(tmpdir(), 'weave-issue46-'));
  const diagnostics = new FailureDiagnostics(diagRoot);
  const session = { id: 'sess-issue46' };
  await assert.rejects(
    diagnostics.run(session, { trigger: 'auto', commandId: 'cmd-46' }, async () => {
      const attempt = beginDiagnosticAttempt({ provider: 'openai', model: 'gpt-test' }, {
        maxTokens: 4096,
        timeoutMs: 1000,
        retryCount: 0,
      });
      finishDiagnosticAttempt(attempt, { outcome: 'failed', error: arithErr, requestStarted: false });
      throw arithErr;
    }),
    (e) => e === arithErr,
  );

  const receipt = diagnostics.forCommand(session, 'cmd-46');
  assert.equal(receipt.status, 'saved');
  const saved = JSON.parse(fs.readFileSync(receipt.path, 'utf8'));
  assert.equal(saved.attempts[0].failureKind, 'local-storage-or-budget');
  assert.equal(saved.errors[0].throwSite, 'budget-arith-exhausted');
  assert.equal(saved.errors[0].available, -121667);
  assert.equal(saved.errors[0].retainedTokens, 281667);
  assert.equal(saved.errors[0].reductionTarget, 160000);
  assert.equal(saved.errors[0].thresholdTokens, 800000);
  assert.equal(saved.errors[0].archivedTokens, 45000);

  const explainArith = failureExplanation(arithErr);
  assert.doesNotMatch(explainArith, /摘要格式、长度或压缩效果未通过检查/);
  assert.match(explainArith, /retainedTokens=281667/);
  assert.match(explainArith, /reductionTarget=160000/);
  assert.match(explainArith, /available=-121667/);
  assert.match(explainArith, /前 2 块已提交，无需更换摘要模型/);
  assert.match(explainArith, /minimumReductionRatio/);
  assert.match(explainArith, /retainRatio/);

  const preflightErr = Object.assign(new Error('preflight budget exceeded'), {
    code: 'CONTINUATION_TOO_LARGE',
    throwSite: 'continuation-preflight-budget',
  });
  await assert.rejects(
    diagnostics.run(session, { trigger: 'auto', commandId: 'cmd-46-pre' }, async () => {
      const attempt = beginDiagnosticAttempt({ provider: 'openai', model: 'gpt-test' }, {
        maxTokens: 4096,
        timeoutMs: 1000,
        retryCount: 0,
      });
      finishDiagnosticAttempt(attempt, { outcome: 'failed', error: preflightErr, requestStarted: false });
      throw preflightErr;
    }),
    (e) => e === preflightErr,
  );
  const preSaved = JSON.parse(fs.readFileSync(diagnostics.forCommand(session, 'cmd-46-pre').path, 'utf8'));
  assert.equal(preSaved.attempts[0].failureKind, 'local-storage-or-budget');
  assert.equal(preSaved.errors[0].throwSite, 'continuation-preflight-budget');
  const explainPre = failureExplanation(preflightErr);
  assert.doesNotMatch(explainPre, /摘要格式、长度或压缩效果未通过检查/);
  assert.match(explainPre, /throwSite=continuation-preflight-budget/);
  assert.match(explainPre, /未发起摘要请求/);

  // P2 #8: Real zero-LLM-attempt throw paths (budget-arith-exhausted & real planContinuationMemory) MUST set top-level failureKind without attempts.
  const freshArithErr = Object.assign(new Error('Protected system context leaves insufficient room for the requested minimum reduction.'), {
    code: 'CONTINUATION_TOO_LARGE',
    throwSite: 'budget-arith-exhausted',
    retainedTokens: 281667,
    reductionTarget: 160000,
    available: -121667,
    thresholdTokens: 800000,
    archivedTokens: 45000,
    committedChunks: 2,
    partialCommit: true,
  });
  await assert.rejects(
    diagnostics.run(session, { trigger: 'auto', commandId: 'cmd-46-zero-attempt-arith' }, async () => {
      throw freshArithErr;
    }),
    (e) => e === freshArithErr,
  );
  const zeroReceiptArith = diagnostics.forCommand(session, 'cmd-46-zero-attempt-arith');
  assert.equal(zeroReceiptArith.failureKind, 'local-storage-or-budget');
  const zeroSavedArith = JSON.parse(fs.readFileSync(zeroReceiptArith.path, 'utf8'));
  assert.equal(zeroSavedArith.totalAttempts, 0);
  assert.deepEqual(zeroSavedArith.attempts, []);
  assert.equal(zeroSavedArith.failureKind, 'local-storage-or-budget');

  const preflightCfg = resolveConfig({ continuationMaxBytes: 65536, continuationMemoryBytes: 12288 }).config;
  await assert.rejects(
    diagnostics.run(session, { trigger: 'auto', commandId: 'cmd-46-real-preflight' }, async () => {
      planContinuationMemory([], preflightCfg, { budgetTokens: 200 });
    }),
    (e) => e?.code === 'CONTINUATION_TOO_LARGE' && e?.throwSite === 'continuation-preflight-budget',
  );
  const realPreReceipt = diagnostics.forCommand(session, 'cmd-46-real-preflight');
  assert.equal(realPreReceipt.failureKind, 'local-storage-or-budget');
  const realPreSaved = JSON.parse(fs.readFileSync(realPreReceipt.path, 'utf8'));
  assert.equal(realPreSaved.totalAttempts, 0);
  assert.deepEqual(realPreSaved.attempts, []);
  assert.equal(realPreSaved.failureKind, 'local-storage-or-budget');
  assert.equal(realPreSaved.errors[0].throwSite, 'continuation-preflight-budget');

  // Hostile prose in non-allowlisted fields/strings MUST NOT leak into saved diagnostic JSON.
  const hostileErr = Object.assign(new Error('SECRET_USER_PROSE_MUST_NOT_LEAK'), {
    code: 'CONTINUATION_TOO_LARGE',
    throwSite: 'evil-throw-site-prose',
    available: 'evil-string-available',
    retainedTokens: -50,
  });
  await assert.rejects(
    diagnostics.run(session, { trigger: 'auto', commandId: 'cmd-46-hostile' }, async () => {
      throw hostileErr;
    }),
    (e) => e === hostileErr,
  );
  const hostileRaw = fs.readFileSync(diagnostics.forCommand(session, 'cmd-46-hostile').path, 'utf8');
  assert.equal(hostileRaw.includes('SECRET_USER_PROSE_MUST_NOT_LEAK'), false);
  assert.equal(hostileRaw.includes('evil-throw-site-prose'), false);
  assert.equal(hostileRaw.includes('evil-string-available'), false);
});

async function makeContinuationWaveFixture({ systemText, bodyTurnTexts, thresholdTokens = 100000, messageBudgetTokens = 105000 }) {
  const root = fs.mkdtempSync(join(tmpdir(), 'weave-w008-'));
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const session = {
    id: randomUUID(),
    surface,
    get seq() { return events.length; },
    eventAt: (i) => events[i],
    snapshotEvents: () => [...events],
    requestHeader: () => ({ config: { provider: 'p', model: 'm' } }),
    toolHistory: () => [],
    deriveEventMessage(e) {
      if (!e) return undefined;
      if (e.type === 'assistant/message') return e.data.message;
      if (e.type === 'tool/result') return { role: 'tool', content: e.data.content };
      if (e.type.endsWith('/message')) return e.data;
      return undefined;
    },
    append(type, data, options = {}) {
      const e = { seq: events.length, type, data };
      events.push(e);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const a = surface.nodes.indexOf(op.startSeq);
        const b = surface.nodes.indexOf(op.endSeq);
        assert.ok(a >= 0 && b >= a);
        surface.nodes.splice(a, b - a + 1, e.seq);
        surface.replaceGeneration += 1;
      } else if (options.surfaceOp === 'append') {
        surface.nodes.push(e.seq);
      }
      return e;
    },
  };
  const addMsg = (role, text) => session.append(
    `${role}/message`,
    role === 'assistant'
      ? { message: { id: randomUUID(), role, content: [{ type: 'text', text }], source: { kind: 'fixture' } } }
      : { id: randomUUID(), role, content: [{ type: 'text', text }], source: { kind: role } },
    { surfaceOp: 'append' },
  );
  addMsg('system', systemText);
  for (const text of bodyTurnTexts) {
    addMsg('user', text);
    addMsg('assistant', text);
  }
  session.append('turn/start', { turn: 1 });

  const calls = [];
  const contCalls = [];
  const measure = () => {
    const nodes = surface.nodes.map((seq) => ({
      seq,
      tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
    }));
    return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
  };
  const contReply = '## Goal\nContinue work.\n## State\nArchived earlier turns.\n## Next\nProceed.\n## Uncertain\nNone.';
  const oversizedV2Reply = [
    `## 1. ${EN_V2_SECTION_TITLES[0]}\nKeep rules.`,
    `## 2. ${EN_V2_SECTION_TITLES[1]}\n${'oversized_state_blob '.repeat(8000)}`,
    `## 3. ${EN_V2_SECTION_TITLES[2]}\nContinue.`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}\n[filled by engine]`,
  ].join('\n\n');
  const ctx = {
    on() {},
    provide() {},
    logger: { info() {}, warn() {} },
    sessions: { async flush() {} },
    tokenMeter: { measure },
    llm: {
      async resolveModelInfo() { return { contextWindow: 40000 }; },
      async *stream(options) {
        calls.push(options);
        const isCont = JSON.stringify(options?.messages ?? []).includes('BEGIN ARCHIVED TRANSCRIPT DATA');
        if (isCont) contCalls.push(options);
        yield { type: 'text-delta', text: isCont ? contReply : oversizedV2Reply };
        yield { type: 'finish', kind: 'stop' };
      },
    },
  };
  const engine = new WeaveCompactionEngine(ctx, resolveConfig({
    summaryConcurrency: 1,
    summaryRetryCount: 0,
    archiveDir: join(root, 'archive'),
    diagnosticDir: join(root, 'diagnostics'),
    summaryInputMaxBytes: 32000,
    continuationMemoryBytes: 4096,
    maxSummaryChunks: 1,
    minimumReductionRatio: 0.20,
    retainRatio: 0.10,
    observationMaskingEnabled: false,
    microcompactEnabled: false,
    persistedOutputEnabled: false,
    snipEnabled: false,
    sessionMemoryMode: 'off',
    windowFallback: 120000,
  }).config);
  engine.historyToolsAvailable = true;
  engine._resolveSpec = async () => ({
    thresholdTokens,
    messageBudgetTokens,
    retainTokens: Math.floor(thresholdTokens * 0.10),
    maxTokens: 4096,
    policy: engine.config,
  });
  const agent = {
    session,
    options: { provider: 'p', model: 'm' },
    runMaintenance: (fn) => fn(new AbortController().signal),
  };
  return {
    root,
    engine,
    session,
    agent,
    calls,
    contCalls,
    measure,
    cleanup: async () => rm(root, { recursive: true, force: true }),
  };
}

await test('w008-partial-continuation-wave-checks-fullrange-feasibility-and-succeeds', async () => {
  // Reproduces @鹏鹏娃-: total > 105k >= thresholdTokens=100k (>= messageBudgetTokens=105k so no deferral),
  // minimumReductionRatio=0.20 => reductionTarget = floor(total * 0.80) (needs > 21k reduction).
  // Regular batch fails with SUMMARY_NOT_SMALLER, entering _runContinuationWaves;
  // with maxSummaryChunks=1 & contextWindow=40k, Wave 1 is capped well below 21k delta,
  // yet fullRange is feasible (~10 tokens system head).
  const chunkText = 'history_token '.repeat(550);
  const f = await makeContinuationWaveFixture({
    systemText: 'Stable system instructions.',
    bodyTurnTexts: Array.from({ length: 28 }, () => chunkText),
  });
  try {
    const before = f.measure();
    assert.ok(before.totalTokens > 105000, `expected total > 105k, got ${before.totalTokens}`);

    const waveRecords = [];
    const origCompactRegionCore = f.engine._compactRegionCore.bind(f.engine);
    f.engine._compactRegionCore = async (start, end, agent, signal, opts) => {
      if (opts?.continuation) {
        const nodes = f.session.surface.nodes;
        const waveSeqs = nodes.slice(nodes.indexOf(start), nodes.indexOf(end) + 1);
        waveRecords.push({
          waveIndex: opts.waveIndex,
          continuationBudgetTokens: opts.continuationBudgetTokens,
          waveTokens: f.engine._shadowedTokens(f.session, waveSeqs),
        });
      }
      return origCompactRegionCore(start, end, agent, signal, opts);
    };

    const result = await f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal);
    assert.ok(result?.continuation, 'partial-wave continuation fallback must succeed');
    assert.ok(f.contCalls.length >= 2, `expected multi-wave continuation summary calls, got ${f.contCalls.length}`);
    assert.ok(waveRecords.length >= 2, `expected >= 2 continuation wave records, got ${waveRecords.length}`);
    assert.ok(
      waveRecords[0].waveTokens < before.totalTokens - Math.floor(before.totalTokens * 0.80),
      `wave 1 (${waveRecords[0].waveTokens}) must be smaller than full reduction delta so old code would fail`,
    );
    assert.ok(
      waveRecords[0].continuationBudgetTokens <= waveRecords[0].waveTokens,
      'partial wave continuationBudgetTokens must be bounded by waveTokens',
    );
    const after = f.measure();
    assert.ok(after.totalTokens < 100000, `expected final tokens < 100k, got ${after.totalTokens}`);
  } finally {
    await f.cleanup();
  }
});

await test('w008-partial-wave-still-rejects-when-protected-system-exceeds-reduction-target', async () => {
  // Protected system message alone (~101k) exceeds reductionTarget (~98k) -> fullRange check MUST fail
  // before making any continuation LLM call, even when Wave 1 is partial (wave.limited === true).
  const hugeSystem = 'protected_system_rule '.repeat(18500);
  const chunkText = 'body_payload_token '.repeat(550);
  const f = await makeContinuationWaveFixture({
    systemText: hugeSystem,
    bodyTurnTexts: Array.from({ length: 4 }, () => chunkText),
  });
  try {
    const before = f.measure();
    assert.ok(before.nodes[0].tokens > Math.floor(before.totalTokens * 0.80), 'system head must exceed reductionTarget');
    assert.ok(before.totalTokens > 105000, `expected total > 105k, got ${before.totalTokens}`);

    let sawPartialWave = false;
    const origSelectWave = f.engine._selectContinuationWaveForSession.bind(f.engine);
    f.engine._selectContinuationWaveForSession = async (...args) => {
      const wave = await origSelectWave(...args);
      if (wave?.limited === true) sawPartialWave = true;
      return wave;
    };

    let err = null;
    await assert.rejects(
      () => f.engine.compactIfNeeded(f.agent, 'pressure', new AbortController().signal),
      (e) => {
        err = e;
        return e?.code === 'CONTINUATION_TOO_LARGE' && e?.throwSite === 'budget-arith-exhausted';
      },
    );
    // The aggregate system head must never acquire a message coordinate in a saved diagnostic.
    assert.deepEqual(err.topRetainedContributor, { category: 'system-head', tokens: before.nodes[0].tokens });
    assert.equal(sawPartialWave, true, 'expected selectContinuationWave to return a partial wave (wave.limited === true)');
    assert.equal(f.contCalls.length, 0, 'infeasible fullRange must abort before any continuation LLM summary call');
    const diagFiles = fs.readdirSync(f.engine.diagnostics.root).filter((fn) => fn.endsWith('.json'));
    assert.equal(diagFiles.length, 1, 'expected 1 diagnostic file');
    const saved = JSON.parse(fs.readFileSync(join(f.engine.diagnostics.root, diagFiles[0]), 'utf8'));
    assert.equal(saved.errors[0].throwSite, 'budget-arith-exhausted');
    assert.deepEqual(saved.errors[0].topRetainedContributor, err.topRetainedContributor);
  } finally {
    await f.cleanup();
  }
});

async function makeLargeTransportFixture({
  bodyTurnCount = 24,
  bodyRepeat = 1400,
  useEscapedPayload = false,
  cachePreservePrefix = true,
  summaryInputMaxBytes = 2097152,
  summaryConcurrency = 2,
  summaryRetryCount = 2,
  reactiveStep = 1,
  failAtOrAboveBytes = 380000,
  failCode = 'TRANSPORT',
  failMessage = null,
  failMode = 'throw',
} = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), 'weave-w009-'));
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const session = {
    id: randomUUID(),
    surface,
    get seq() { return events.length; },
    eventAt: (i) => events[i],
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash' } }),
    toolHistory: () => [],
    deriveEventMessage(e) {
      if (!e) return undefined;
      if (e.type === 'assistant/message') return e.data.message;
      if (e.type === 'tool/result') return { role: 'tool', content: e.data.content };
      if (e.type.endsWith('/message')) return e.data;
      return undefined;
    },
    append(type, data, options = {}) {
      const e = { seq: events.length, type, data };
      events.push(e);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const a = surface.nodes.indexOf(op.startSeq);
        const b = surface.nodes.indexOf(op.endSeq);
        assert.ok(a >= 0 && b >= a);
        surface.nodes.splice(a, b - a + 1, e.seq);
        surface.replaceGeneration += 1;
      } else if (options.surfaceOp === 'append') {
        surface.nodes.push(e.seq);
      }
      return e;
    },
  };
  const addMsg = (role, text) => session.append(
    `${role}/message`,
    role === 'assistant'
      ? { message: { id: randomUUID(), role, content: [{ type: 'text', text }], source: { kind: 'fixture' } } }
      : { id: randomUUID(), role, content: [{ type: 'text', text }], source: { kind: role } },
    { surfaceOp: 'append' },
  );
  addMsg('system', 'Stable system instructions.');
  const userUnit = useEscapedPayload ? '\u001b' : 'alpha_payload_segment ';
  const assistantUnit = useEscapedPayload ? 'ok' : 'omega_response_segment ';
  const assistantRepeat = useEscapedPayload ? 10 : bodyRepeat;
  for (let i = 0; i < bodyTurnCount; i += 1) {
    const tag = `turn_${i}_`;
    addMsg('user', `${tag}${userUnit.repeat(bodyRepeat)}`);
    addMsg('assistant', `${tag}${assistantUnit.repeat(assistantRepeat)}`);
  }

  const measure = () => {
    const nodes = surface.nodes.map((seq) => ({
      seq,
      tokens: approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content)),
    }));
    return { nodes, totalTokens: nodes.reduce((n, x) => n + x.tokens, 0) };
  };

  const calls = [];
  const summaryReply = [
    `## 1. ${EN_V2_SECTION_TITLES[0]}\nKeep current architecture and constraints.`,
    `## 2. ${EN_V2_SECTION_TITLES[1]}\nCompleted batch state check across turns.`,
    `## 3. ${EN_V2_SECTION_TITLES[2]}\nProceed with remaining verification.`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}\n[filled by engine]`,
  ].join('\n\n');

  const ctx = {
    on() {},
    provide() {},
    logger: { info() {}, warn() {} },
    sessions: { async flush() {} },
    tokenMeter: { measure },
    llm: {
      async resolveModelInfo() { return { contextWindow: 1048576 }; },
      async *stream(options) {
        const bytes = Buffer.byteLength(JSON.stringify(options?.messages ?? []), 'utf8');
        const willFail = bytes >= failAtOrAboveBytes;
        calls.push({ bytes, willFail });
        if (willFail) {
          const message = failMessage ?? `DeepSeek Messages transport failed: ECONNRESET (${bytes} bytes)`;
          if (failMode === 'finish-error') {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: failCode,
                  message,
                },
              },
            };
            return;
          }
          throw Object.assign(new Error(message), {
            code: failCode,
          });
        }
        yield { type: 'text-delta', text: summaryReply };
        yield { type: 'finish', kind: 'stop' };
      },
    },
  };

  const engine = new WeaveCompactionEngine(ctx, resolveConfig({
    summaryConcurrency,
    summaryRetryCount,
    summaryRetryDelayMs: 0,
    reactiveStep,
    archiveDir: join(root, 'archive'),
    diagnosticDir: join(root, 'diagnostics'),
    summaryInputRatio: 0.85,
    summaryInputMaxBytes,
    cachePreservePrefix,
    maxSummaryChunks: 32,
    observationMaskingEnabled: false,
    microcompactEnabled: false,
    persistedOutputEnabled: false,
    snipEnabled: false,
    sessionMemoryMode: 'off',
    continuationEnabled: false,
    windowFallback: 1048576,
  }).config);

  const agent = {
    session,
    options: { provider: 'deepseek-account', model: 'deepseek-flash' },
    runMaintenance: (fn) => fn(new AbortController().signal),
  };
  return {
    root,
    engine,
    session,
    agent,
    calls,
    measure,
    cleanup: async () => rm(root, { recursive: true, force: true }),
  };
}

await test('w009-large-transport-manual-split-halves-and-converges-batch', async () => {
  const f = await makeLargeTransportFixture({
    bodyTurnCount: 12,
    bodyRepeat: 1200,
    summaryConcurrency: 2,
    summaryRetryCount: 2,
    reactiveStep: 1,
    failAtOrAboveBytes: 380000,
    failCode: 'TRANSPORT',
  });
  try {
    const lastReply = f.session.surface.nodes.at(-1);
    const result = await f.engine.compactNow(f.agent, new AbortController().signal, undefined, false, { fullFold: true });
    assert.ok(result, 'manual compaction must recover via transport split');
    assert.ok(!f.session.surface.nodes.includes(lastReply), 'full fold includes the final completed reply');
    const firstSuccessIdx = f.calls.findIndex((c) => !c.willFail);
    assert.ok(firstSuccessIdx >= 3, `expected initial >=512KiB attempt to fail 3 TRANSPORT retries before split, got idx=${firstSuccessIdx}`);
    assert.equal(f.calls[0].willFail, true);
    assert.ok(f.calls[0].bytes >= 524288, `initial request bytes must be >= 512 KiB, got ${f.calls[0].bytes}`);
    const afterSuccess = f.calls.slice(firstSuccessIdx);
    assert.ok(afterSuccess.length >= 2, 'remaining span must finish in subsequent converged batch chunks');
    assert.equal(
      afterSuccess.some((c) => c.willFail),
      false,
      'converged capacityContext must prevent subsequent batch chunks from re-inflating into >=380KB transport failures',
    );
  } finally {
    await f.cleanup();
  }
});

await test('w009-large-transport-allows-up-to-3-splits-despite-reactiveStep-1-and-stops-after-cap', async () => {
  const fOk = await makeLargeTransportFixture({
    bodyTurnCount: 44,
    bodyRepeat: 14500,
    useEscapedPayload: true,
    cachePreservePrefix: false,
    summaryInputMaxBytes: 4194304,
    summaryConcurrency: 1,
    summaryRetryCount: 0,
    reactiveStep: 1,
    failAtOrAboveBytes: 530000,
    failCode: 'STREAM_ERROR',
  });
  try {
    const res = await fOk.engine.compactNow(fOk.agent, new AbortController().signal, undefined, false, { fullFold: true });
    assert.ok(res, 'should recover after 3 halvings even when reactiveStep=1');
    const firstSuccessIdx = fOk.calls.findIndex((c) => !c.willFail);
    assert.equal(firstSuccessIdx, 3, `expected 3 split failures (>=530KB) before success, got ${firstSuccessIdx}`);
    assert.equal(
      fOk.calls.slice(firstSuccessIdx).some((c) => c.willFail),
      false,
      'remaining chunks must stay below converged limit without failing again',
    );
  } finally {
    await fOk.cleanup();
  }

  const fExhausted = await makeLargeTransportFixture({
    bodyTurnCount: 44,
    bodyRepeat: 14500,
    useEscapedPayload: true,
    cachePreservePrefix: false,
    summaryInputMaxBytes: 4194304,
    summaryConcurrency: 1,
    summaryRetryCount: 0,
    reactiveStep: 1,
    failAtOrAboveBytes: 1000,
    failCode: 'TRANSPORT',
  });
  try {
    let spanAttempts = 0;
    const origCompactSpan = fExhausted.engine._compactSpan.bind(fExhausted.engine);
    fExhausted.engine._compactSpan = (...args) => {
      spanAttempts += 1;
      return origCompactSpan(...args);
    };
    await assert.rejects(
      () => fExhausted.engine.compactNow(fExhausted.agent, new AbortController().signal, undefined, false, { fullFold: true }),
      (err) => err?.cause?.code === 'SUMMARY_ALL_FAILED' && err?.cause?.summaryRetryExhausted === true,
    );
    assert.equal(spanAttempts, 4, 'must allow initial attempt + at most 3 transport splits (4 total span attempts)');
  } finally {
    await fExhausted.cleanup();
  }
});

await test('w009-small-payload-transport-never-splits', async () => {
  const f = await makeLargeTransportFixture({
    bodyTurnCount: 4,
    bodyRepeat: 40,
    summaryConcurrency: 1,
    summaryRetryCount: 1,
    reactiveStep: 3,
    failAtOrAboveBytes: 100,
    failCode: 'TRANSPORT',
  });
  try {
    const before = f.measure();
    assert.ok(before.totalTokens < 150000, 'small fixture must stay below 150K tokens');
    await assert.rejects(
      () => f.engine.compactNow(f.agent, new AbortController().signal, undefined, false, { fullFold: true }),
      (err) => err?.cause?.code === 'SUMMARY_ALL_FAILED' && err?.cause?.summaryRetryExhausted === true,
    );
    assert.equal(f.calls.length, 2, 'small payload TRANSPORT must NOT split via reselect (1 initial + 1 retry only)');
  } finally {
    await f.cleanup();
  }
});

await test('serial-large-transport-safety-rejection-never-splits-or-retries', async () => {
  const cases = [
    {
      label: 'zh-safety-retry-0',
      summaryRetryCount: 0,
      failMessage: 'Upstream SSE stream failed: 上游安全检查拒绝了本次提示',
    },
    {
      label: 'invalid-prompt-retry-2',
      summaryRetryCount: 2,
      failMessage: 'Upstream SSE stream failed: invalid_prompt',
    },
  ];
  for (const spec of cases) {
    const f = await makeLargeTransportFixture({
      bodyTurnCount: 12,
      bodyRepeat: 1200,
      summaryConcurrency: 1,
      summaryRetryCount: spec.summaryRetryCount,
      reactiveStep: 1,
      failAtOrAboveBytes: 1000,
      failCode: 'TRANSPORT',
      failMessage: spec.failMessage,
      failMode: 'finish-error',
    });
    try {
      const nodesBefore = [...f.session.surface.nodes];
      const replaceGenBefore = f.session.surface.replaceGeneration;
      await assert.rejects(
        () => f.engine.compactNow(f.agent, new AbortController().signal, undefined, false, { fullFold: true }),
        (err) => err?.cause?.code === 'SUMMARY_ALL_FAILED',
        `${spec.label}: compactNow must fail on safety rejection`,
      );
      assert.equal(f.calls.length, 1, `${spec.label}: llm.stream must be called strictly once`);
      assert.ok(f.calls[0].bytes >= 512 * 1024, `${spec.label}: first request must hit large-transport threshold (${f.calls[0].bytes} bytes)`);
      assert.deepEqual(f.session.surface.nodes, nodesBefore, `${spec.label}: original surface nodes must stay unchanged`);
      assert.equal(f.session.surface.replaceGeneration, replaceGenBefore, `${spec.label}: replaceGeneration must stay unchanged`);
      const events = f.session.snapshotEvents();
      assert.equal(events.filter((e) => e.type === 'compaction/summary').length, 0, `${spec.label}: must not emit compaction/summary`);
      const ends = events.filter((e) => e.type === 'compaction/end');
      assert.equal(ends.length, 1, `${spec.label}: must close compaction lifecycle once`);
      assert.ok(ends[0].data?.error, `${spec.label}: compaction/end must record failure error`);
      assert.deepEqual(await f.engine.journal.pending(f.session.id), [], `${spec.label}: journal must be cleared`);
      const archiveRoot = join(f.root, 'archive');
      const archiveFiles = fs.existsSync(archiveRoot) ? fs.readdirSync(archiveRoot, { recursive: true }).filter((p) => !fs.statSync(join(archiveRoot, p)).isDirectory()) : [];
      assert.equal(archiveFiles.length, 0, `${spec.label}: uncommitted archive must be cleaned up`);
      assert.equal(f.engine.sessionState.read(f.session.id).failures, 1, `${spec.label}: failure must be recorded once`);
      assert.equal(f.engine._busy.size, 0, `${spec.label}: engine must not stay busy`);
    } finally {
      await f.cleanup();
    }
  }
});

await test('w009-diagnostics-retains-redacted-safeDetail-and-failure-status', async () => {
  const diagRoot = fs.mkdtempSync(join(tmpdir(), 'weave-w009-diag-'));
  try {
    const diagnostics = new FailureDiagnostics(diagRoot);
    const session = { id: 'sess-w009-diag' };
    const winSecretPath = ['C:', 'Users', 'alice_secret', 'workspace', 'key.json'].join('\\');
    const secretSk = 'sk-' + 'TransportSecret9876543210';
    const rawTransportMsg = `DeepSeek Messages transport failed: ECONNRESET https://user:secretpass@private.gateway.example/v1/chat token=${secretSk} at ${winSecretPath}`;
    const transportErr = Object.assign(new Error(rawTransportMsg), { code: 'TRANSPORT' });
    const aggErr = Object.assign(new Error('all summarization targets failed'), {
      code: 'SUMMARY_ALL_FAILED',
      cause: transportErr,
      failures: [{ target: 'deepseek-account/deepseek-flash', code: 'TRANSPORT', message: rawTransportMsg }],
      failureCodes: ['TRANSPORT'],
    });

    await assert.rejects(
      diagnostics.run(session, { trigger: 'manual', commandId: 'cmd-w009-transport' }, async () => {
        const attempt = beginDiagnosticAttempt({ provider: 'deepseek-account', model: 'deepseek-flash' }, {
          maxTokens: 8192,
          timeoutMs: 120000,
          retryCount: 2,
          retryDelayMs: 1500,
        });
        finishDiagnosticAttempt(attempt, { outcome: 'failed', error: transportErr, requestStarted: true });
        throw aggErr;
      }),
      (e) => e === aggErr,
    );

    const receipt = diagnostics.forCommand(session, 'cmd-w009-transport');
    assert.equal(receipt.status, 'saved');
    const rawJson = fs.readFileSync(receipt.path, 'utf8');
    const parsed = JSON.parse(rawJson);
    assert.equal(parsed.errors[0].code, 'SUMMARY_ALL_FAILED');
    assert.equal(parsed.errors[0].safeDetail, undefined);
    assert.equal(parsed.errors[1].code, 'TRANSPORT');
    assert.ok(typeof parsed.errors[1].safeDetail === 'string' && parsed.errors[1].safeDetail.includes('ECONNRESET'));
    assert.ok(typeof parsed.attempts[0].errors[0].safeDetail === 'string' && parsed.attempts[0].errors[0].safeDetail.includes('ECONNRESET'));
    for (const forbidden of ['alice_secret', secretSk, 'secretpass', 'private.gateway.example', 'key.json']) {
      assert.equal(rawJson.includes(forbidden), false, `diagnostic JSON must not leak ${forbidden}`);
    }

    const nestedFailureErr = Object.assign(new Error(''), {
      failure: {
        code: 'RATE_LIMIT',
        status: 429,
        message: `Rate limit exceeded with ${secretSk} on https://api.internal.example/v1`,
      },
    });
    const receipt2 = await diagnostics.capture(session, nestedFailureErr, { trigger: 'manual', commandId: 'cmd-w009-failure' });
    const rawJson2 = fs.readFileSync(receipt2.path, 'utf8');
    const parsed2 = JSON.parse(rawJson2);
    assert.equal(parsed2.errors[0].code, 'RATE_LIMIT');
    assert.equal(parsed2.errors[0].httpStatus, 429);
    assert.ok(typeof parsed2.errors[0].safeDetail === 'string' && parsed2.errors[0].safeDetail.includes('Rate limit exceeded'));
    assert.equal(rawJson2.includes(secretSk), false);
    assert.equal(rawJson2.includes('api.internal.example'), false);
  } finally {
    fs.rmSync(diagRoot, { recursive: true, force: true });
  }
});

await test('w010-partial-commit-explanation-is-neutral-and-preserves-strict-failures', () => {
  const transportCause = Object.assign(new Error('DeepSeek Messages transport failed'), { code: 'TRANSPORT' });
  const aggCause = Object.assign(new Error('all summarization targets failed'), {
    code: 'SUMMARY_ALL_FAILED',
    cause: transportCause,
    failures: [{ target: 'deepseek-account/deepseek-flash', code: 'TRANSPORT', message: 'DeepSeek Messages transport failed' }],
    failureCodes: ['TRANSPORT'],
  });
  const partialCommitErr = Object.assign(
    new Error('2 summary chunk(s) committed; remaining history retained: all summarization targets failed'),
    {
      code: 'commit',
      compactionStage: 'commit',
      partialCommit: true,
      committedChunks: 2,
      remainingSeqsCount: 128,
      retryable: true,
      causeCode: 'SUMMARY_ALL_FAILED',
      cause: aggCause,
    },
  );
  const partialText = failureExplanation(partialCommitErr);
  assert.match(partialText, /已安全提交 2 段压缩检查点/);
  assert.match(partialText, /剩余 128 条待继续/);
  assert.match(partialText, /TRANSPORT/);
  assert.match(partialText, /继续压缩/);
  assert.match(partialText, /\/compact resume/);
  assert.doesNotMatch(partialText, /未能正常提交或保存/);

  const recoveryRequiredErr = Object.assign(new Error('recovery required'), {
    code: 'commit',
    compactionStage: 'commit',
    partialCommit: true,
    committedChunks: 2,
    remainingSeqsCount: 5,
    retryable: false,
    cause: Object.assign(new Error('RECOVERY_REQUIRED'), { code: 'RECOVERY_REQUIRED' }),
  });
  const recoveryText = failureExplanation(recoveryRequiredErr);
  assert.match(recoveryText, /压缩未能正常提交或保存（RECOVERY_REQUIRED）/);

  const zeroCommitErr = Object.assign(new Error('commit failed before chunk 1'), {
    code: 'commit',
    compactionStage: 'commit',
    partialCommit: false,
    committedChunks: 0,
  });
  const zeroText = failureExplanation(zeroCommitErr);
  assert.match(zeroText, /压缩未能正常提交或保存（commit）/);
});

await test('w010-archive-failed-attachments-retains-redacted-safeDetail-and-stage', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'weave-w010-att-'));
  try {
    const diagRoot = join(root, 'diag');
    const archiveRoot = join(root, 'archive');
    const diagnostics = new FailureDiagnostics(diagRoot);
    const archive = new CompactionArchive({ root: archiveRoot });

    // 1. Missing attachments service on image entry -> archiveFailureStage: 'attachments' + safeDetail
    const nullResult = await archive.writeSpan({
      sessionId: 'sess-att-missing',
      compactionId: 'cmp-att-1',
      entries: [
        {
          seq: 1,
          type: 'user/message',
          role: 'user',
          blocks: [{ type: 'image', attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, bytes: 128 } }],
        },
      ],
    });
    assert.equal(nullResult, null, 'writeSpan must still return null on non-abort failure');
    const attachedErr = attachArchiveWriteFailure(
      { archive },
      'sess-att-missing',
      'cmp-att-1',
      Object.assign(new Error('compaction: archiving the shadowed span failed; refusing to replace it on the surface'), {
        code: 'ARCHIVE_FAILED',
      }),
    );
    assert.equal(attachedErr.archiveFailureStage, 'attachments');
    const receipt1 = await diagnostics.capture({ id: 'sess-att-missing' }, attachedErr, {
      trigger: 'manual',
      commandId: 'cmd-att-1',
    });
    const json1 = JSON.parse(fs.readFileSync(receipt1.path, 'utf8'));
    assert.equal(json1.errors[0].code, 'ARCHIVE_FAILED');
    assert.equal(json1.errors[0].archiveFailureStage, 'attachments');
    assert.ok(typeof json1.errors[1].safeDetail === 'string' && json1.errors[1].safeDetail.includes('attachments service is unavailable'));
    assert.match(failureExplanation(attachedErr), /归档媒体或附件保存\/校验失败/);

    // 2. ENOENT with Windows & POSIX local user paths -> redacted to [redacted-path], zero path/filename leaks
    const winPath = ['C:', 'Users', 'alice_private', 'AppData', 'dsh', 'attachments', 'secret_file.blob'].join('\\');
    const posixPath = ['', 'home', 'bob_private', 'workspace', 'private_img.png'].join('/');
    const enoentErr = Object.assign(
      new Error(`ENOENT: no such file or directory, open '${winPath}' and ${posixPath}`),
      { code: 'ENOENT', syscall: 'open' },
    );
    archive._recordWriteFailure(
      'sess-att-enoent',
      'cmp-att-2',
      Object.assign(new Error(enoentErr.message), {
        code: enoentErr.code,
        syscall: enoentErr.syscall,
        archiveFailureStage: 'attachments',
      }),
    );
    const wrappedEnoent = attachArchiveWriteFailure(
      { archive },
      'sess-att-enoent',
      'cmp-att-2',
      Object.assign(new Error('compaction: archiving the shadowed span failed; refusing to replace it on the surface'), {
        code: 'ARCHIVE_FAILED',
      }),
    );
    const receipt2 = await diagnostics.capture({ id: 'sess-att-enoent' }, wrappedEnoent, {
      trigger: 'manual',
      commandId: 'cmd-att-2',
    });
    const raw2 = fs.readFileSync(receipt2.path, 'utf8');
    const json2 = JSON.parse(raw2);
    assert.equal(json2.errors[0].archiveFailureStage, 'attachments');
    assert.equal(json2.errors[1].code, 'ENOENT');
    assert.equal(json2.errors[1].syscall, 'open');
    assert.ok(typeof json2.errors[1].safeDetail === 'string' && json2.errors[1].safeDetail.includes('[redacted-path]'));
    for (const forbidden of ['alice_private', 'bob_private', 'secret_file.blob', 'private_img.png']) {
      assert.equal(raw2.includes(forbidden), false, `diagnostic JSON must not leak ${forbidden}`);
    }
    const explain2 = failureExplanation(wrappedEnoent);
    assert.match(explain2, /归档媒体或附件保存\/校验失败/);
    assert.match(explain2, /\[redacted-path\]/);
    for (const forbidden of ['alice_private', 'bob_private', 'secret_file.blob', 'private_img.png']) {
      assert.equal(explain2.includes(forbidden), false, `failureExplanation must not leak ${forbidden}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('w010-archive-failed-oversize-retains-safeDetail-and-oversize-explanation', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'weave-w010-over-'));
  try {
    const diagRoot = join(root, 'diag');
    const archiveRoot = join(root, 'archive');
    const diagnostics = new FailureDiagnostics(diagRoot);
    const archive = new CompactionArchive({ root: archiveRoot, maxDecompressedBytes: 512 });

    const written = await archive.writeSpan({
      sessionId: 'sess-oversize',
      compactionId: 'cmp-over-1',
      entries: [{ seq: 1, type: 'user/message', role: 'user', text: 'oversize_payload '.repeat(120) }],
    });
    assert.equal(written, null);
    const err = attachArchiveWriteFailure(
      { archive },
      'sess-oversize',
      'cmp-over-1',
      Object.assign(new Error('compaction: archiving the shadowed span failed; refusing to replace it on the surface'), {
        code: 'ARCHIVE_FAILED',
      }),
    );
    assert.equal(err.archiveOversize, true);
    assert.equal(err.archiveFailureStage, 'oversize');

    const receipt = await diagnostics.capture({ id: 'sess-oversize' }, err, {
      trigger: 'manual',
      commandId: 'cmd-over-1',
    });
    const json = JSON.parse(fs.readFileSync(receipt.path, 'utf8'));
    assert.equal(json.errors[0].code, 'ARCHIVE_FAILED');
    assert.equal(json.errors[0].archiveOversize, true);
    assert.equal(json.errors[0].archiveFailureStage, 'oversize');
    assert.equal(json.errors[1].code, 'ARCHIVE_OVERSIZE');
    assert.ok(typeof json.errors[1].safeDetail === 'string' && json.errors[1].safeDetail.includes('exceeds maxDecompressedBytes'));
    assert.ok(Number.isSafeInteger(json.errors[0].estimatedBytes) && json.errors[0].estimatedBytes > 512);
    assert.equal(json.errors[0].maxBytes, 512);

    const explain = failureExplanation(err);
    assert.match(explain, /单跨度序列化体积超出本地归档上限/);
    assert.match(explain, /ARCHIVE_FAILED/);
    assert.match(explain, /512/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

await test('issue65-end-seed-recovery-and-plain-object-error-formatting', async () => {
  const { CompactionJournal } = await import('../lib/journal.js');
  // (a) Non-replacement uncommitted journal closed before session/end-seed must clear journal without appending compaction/end
  for (const withReplacement of [false, true]) {
    const root = fs.mkdtempSync(join(tmpdir(), 'weave-i65-'));
    try {
      const events = [];
      const surface = { nodes: [], replaceGeneration: 0 };
      const session = {
        id: `sess-i65-${withReplacement ? 'rep' : 'clean'}`,
        surface,
        get seq() { return events.length; },
        eventAt: (i) => events[i],
        snapshotEvents: () => events,
        deriveEventMessage: (e) => e?.data?.message ?? e?.data,
        append(type, data, opts = {}) {
          const ev = { seq: events.length, type, data };
          events.push(ev);
          if (opts.surfaceOp === 'append') surface.nodes.push(ev.seq);
          else if (opts.surfaceOp?.op === 'replace') {
            ev.surfaceOp = 'replace';
            surface.nodes.splice(0, 1, ev.seq);
            surface.replaceGeneration += 1;
          }
          return ev;
        },
      };
      session.append('system/message', { role: 'system', content: [{ type: 'text', text: 'Sys' }] }, { surfaceOp: 'append' });
      session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'Hello' }] }, { surfaceOp: 'append' });
      const cid = 'weave-i65-cmp';
      session.append('compaction/start', { compactionId: cid, turn: 1 });
      if (withReplacement) {
        session.append(
          'user/message',
          { role: 'user', source: { kind: 'compact-checkpoint', compactionId: cid }, content: [{ type: 'text', text: 'CP' }] },
          { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 } },
        );
      }
      session.append('session/end-seed', { reason: 'seed-reset' });

      const archiveDir = join(root, 'archive');
      const journalDir = join(root, 'journal');
      const ctx = {
        on() {},
        provide() {},
        logger: { info() {}, warn() {} },
        sessions: { async flush() {} },
        tokenMeter: { measure: () => ({ nodes: [], totalTokens: 0 }) },
        llm: {},
      };
      const engine = new WeaveCompactionEngine(ctx, resolveConfig({ archiveDir, diagnosticDir: join(root, 'diag') }).config);
      engine.journal = new CompactionJournal({ root: journalDir });
      await engine.journal.record({ sessionId: session.id, compactionId: cid, phase: withReplacement ? 'committing' : 'started', startEventSeq: 2 });
      await engine.archive.writeSpan({ sessionId: session.id, compactionId: cid, entries: [{ seq: 1, type: 'user/message', role: 'user', text: 'Hello' }] });

      const preCount = events.length;
      if (withReplacement) {
        await assert.rejects(
          () => engine.recoverPending(session),
          (err) => err?.code === 'RECOVERY_REQUIRED',
        );
        assert.equal(engine._recoveryBlocked.has(engine._keyOf(session)), true);
      } else {
        await engine.recoverPending(session);
        assert.equal((await engine.journal.pending(session.id)).length, 0);
        const spanAfter = await engine.archive.readSpan(session.id, cid);
        assert.equal(spanAfter.reason, 'missing', 'uncommitted archive must be cleaned up');
      }
      const appendedEnd = events.slice(preCount).filter((e) => e.type === 'compaction/end');
      assert.equal(appendedEnd.length, 0, 'must NEVER append compaction/end after session/end-seed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // (b) Plain object error formatting must never emit [object Object] and must redact credentials
  const plainDetail = safeErrorText({ code: 'EIO', detail: 'disk read failed Bearer tok_secret1234567890' });
  assert.equal(plainDetail.includes('[object Object]'), false);
  assert.equal(plainDetail.includes('tok_secret1234567890'), false);
  assert.match(plainDetail, /EIO: disk read failed/);

  const nestedGateway = safeErrorText({ status: 502, error: { code: 'BAD_GW', message: 'upstream unavailable' } });
  assert.equal(nestedGateway.includes('[object Object]'), false);
  assert.match(nestedGateway, /BAD_GW: upstream unavailable/);

  const manualErr = asManualError({ code: 'ERR_PIPE', status: 503 });
  assert.equal(manualErr.message.includes('[object Object]'), false);
  assert.match(manualErr.message, /ERR_PIPE/);

  const rootDiag = fs.mkdtempSync(join(tmpdir(), 'weave-i65-diag-'));
  try {
    const diag = new FailureDiagnostics(rootDiag);
    const rec = await diag.capture({ id: 'sess-plain-obj' }, { code: 'STREAM_ERROR', detail: 'socket closed Bearer secret_token_xyz123' }, { trigger: 'manual' });
    const saved = JSON.parse(fs.readFileSync(rec.path, 'utf8'));
    assert.equal(JSON.stringify(saved).includes('[object Object]'), false);
    assert.equal(JSON.stringify(saved).includes('secret_token_xyz123'), false);
  } finally {
    fs.rmSync(rootDiag, { recursive: true, force: true });
  }
});

await test('issue68-continuation-budget-excludes-conversation-usage-delta-and-preserves-giant-system-rejection', async () => {
  const { selectContinuationRange } = await import('../lib/continuation.js');
  // Case 1: Reproduce #68 (baseline.kind='usage', totalTokens=934579 vs sumAllNodes=72679, thresholdTokens=750000)
  // Run REAL _compactRegionCore + commit + post-commit guardRequestBudget (no _compactRegionCore / _resolveSpec mocks).
  for (const scenario of ['delta-eliminated', 'giant-system-rejected']) {
    const root = fs.mkdtempSync(join(tmpdir(), `weave-i68-${scenario}-`));
    try {
      const events = [];
      const surface = { nodes: [], replaceGeneration: 0, contentGeneration: 0 };
      const session = {
        id: `sess-i68-${scenario}`,
        surface,
        get seq() { return events.length; },
        eventAt: (i) => events[i],
        snapshotEvents: () => events,
        requestHeader: () => ({}),
        deriveEventMessage: (e) => e?.data?.message ?? e?.data,
        append(type, data, opts = {}) {
          const ev = { seq: events.length, type, data };
          events.push(ev);
          const op = opts.surfaceOp;
          if (op?.op === 'replace') {
            const a = surface.nodes.indexOf(op.startSeq);
            const b = surface.nodes.indexOf(op.endSeq);
            assert.ok(a >= 0 && b >= a, `invalid replace range ${op.startSeq}..${op.endSeq}`);
            surface.nodes.splice(a, b - a + 1, ev.seq);
            surface.replaceGeneration += 1;
          } else if (op === 'append') {
            surface.nodes.push(ev.seq);
          }
          return ev;
        },
      };
      const sysTokens = scenario === 'delta-eliminated' ? 3000 : 960000;
      const turnTokens = 450; // 153 conv turns: 152 * 450 + 1279 = 69679; + 3000 sys = 72679
      session.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'System rule.' }] } }, { surfaceOp: 'append' });
      for (let i = 0; i < 153; i += 1) {
        const isAssistant = i === 152;
        session.append(
          isAssistant ? 'assistant/message' : 'user/message',
          isAssistant
            ? { message: { role: 'assistant', content: [{ type: 'text', text: 'Assistant turn.' }] }, usage: { totalTokens: 934579 } }
            : { role: 'user', content: [{ type: 'text', text: `User turn ${i}.` }], source: { kind: 'user' } },
          { surfaceOp: 'append' },
        );
      }
      session.append('turn/start', { turn: 1 });

      let postCommitDeltaTokens = 0;
      const measure = () => {
        const hasAnchoredTurn = surface.nodes.includes(153);
        const nodes = surface.nodes.map((seq) => ({
          seq,
          tokens: seq === 0
            ? sysTokens
            : seq === 153
              ? 1279
              : seq > 153
                ? approxTokens(blocksToText(session.deriveEventMessage(events[seq])?.content))
                : turnTokens,
        }));
        const sumNodes = nodes.reduce((n, x) => n + x.tokens, 0);
        const totalTokens = hasAnchoredTurn
          ? (scenario === 'delta-eliminated' ? 934579 : 1030000)
          : Math.max(0, sumNodes + postCommitDeltaTokens);
        return {
          nodes,
          totalTokens,
          baseline: { kind: 'usage', coveredThroughSeq: 153 },
          raw: {
            baseline: { kind: 'usage', coveredThroughSeq: 153 },
            surfaceDeltaTokens: hasAnchoredTurn ? 0 : postCommitDeltaTokens,
          },
        };
      };

      let regularCalls = 0;
      let contCalls = 0;
      const oversizedV2Reply = [
        `## 1. ${EN_V2_SECTION_TITLES[0]}\nKeep rules.`,
        `## 2. ${EN_V2_SECTION_TITLES[1]}\n${'oversized_state_blob '.repeat(8000)}`,
        `## 3. ${EN_V2_SECTION_TITLES[2]}\nContinue.`,
        `## 4. ${EN_V2_SECTION_TITLES[3]}\n[filled by engine]`,
      ].join('\n\n');
      const contReply = '## Goal\nContinue work.\n## State\nArchived earlier turns.\n## Next\nProceed.\n## Uncertain\nNone.';
      const ctx = {
        on() {},
        provide() {},
        logger: { info() {}, warn() {} },
        sessions: { async flush() {} },
        tokenMeter: {
          estimateMessage: (msg) => {
            const txt = blocksToText(msg?.content);
            return txt.includes('oversized_state_blob') ? 80000 : approxTokens(txt) || turnTokens;
          },
          measure,
        },
        llm: {
          async resolveModelInfo() { return { contextWindow: 1000000, maxTokens: 8192 }; },
          async *stream(options) {
            const isCont = JSON.stringify(options?.messages ?? []).includes('BEGIN ARCHIVED TRANSCRIPT DATA');
            if (isCont) {
              contCalls += 1;
              yield { type: 'text-delta', text: contReply };
            } else {
              regularCalls += 1;
              yield { type: 'text-delta', text: oversizedV2Reply };
            }
            yield { type: 'finish', kind: 'stop' };
          },
        },
      };
      const engine = new WeaveCompactionEngine(ctx, resolveConfig({
        archiveDir: join(root, 'archive'),
        diagnosticDir: join(root, 'diag'),
        thresholdRatio: 0.75,
        summaryRetryCount: 0,
        maxSummaryChunks: 1,
        minimumReductionRatio: 0.20,
        retainRatio: 0.10,
        observationMaskingEnabled: false,
        microcompactEnabled: false,
        persistedOutputEnabled: false,
        snipEnabled: false,
        sessionMemoryMode: 'off',
        auditEnabled: false,
      }).config);
      engine.historyToolsAvailable = true;
      const agent = {
        session,
        options: { provider: 'p', model: 'm' },
        runMaintenance: (fn) => fn(new AbortController().signal),
      };
      const fullRange = selectContinuationRange(session);
      assert.ok(fullRange && fullRange.start === 1 && fullRange.end === 153);

      if (scenario === 'delta-eliminated') {
        const res = await engine.compactIfNeeded(agent, 'pressure', new AbortController().signal);
        assert.ok(Boolean(res?.continuation), 'expected real continuation result object');
        assert.equal(contCalls, 1, 'real continuation commit must execute once');
        assert.equal(surface.nodes.includes(153), false, 'usage anchor seq 153 must be archived off surface');
        assert.ok(surface.replaceGeneration >= 1, 'real surface replace must commit');

        // Post-commit guardRequestBudget with orphaned usage anchor (153 missing from surface):
        // must rebase cleanly under BOTH negative and positive (+191) surfaceDeltaTokens!
        for (const delta of [-800000, 191]) {
          postCommitDeltaTokens = delta;
          const guard = await guardRequestBudget(engine, agent, new AbortController().signal, true);
          assert.equal(guard?.blocked ?? false, false, `post-commit guard must not block for delta=${delta}`);
        }
      } else {
        await assert.rejects(
          () => engine.compactIfNeeded(agent, 'pressure', new AbortController().signal),
          (e) => e?.code === 'CONTINUATION_TOO_LARGE' && e?.throwSite === 'budget-arith-exhausted',
        );
        assert.equal(contCalls, 0);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // Case 2: computeContinuationRetainedTokens fallback when anchoredWeightTotal === 0 uses count ratio (not 0)
  const zwRoot = fs.mkdtempSync(join(tmpdir(), 'weave-i68-zw-'));
  try {
    const zeroWeightSession = {
      id: 'sess-i68-zw',
      surface: { nodes: [0, 1, 2, 3] },
      eventAt: (seq) => (seq === 0
        ? { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } }
        : { seq, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '' }] } }),
      requestHeader: () => ({}),
    };
    const zeroWeightEngine = new WeaveCompactionEngine(
      {
        on() {},
        provide() {},
        logger: { info() {}, warn() {} },
        tokenMeter: { estimateMessage: () => 0 },
      },
      resolveConfig({ archiveDir: join(zwRoot, 'archive'), diagnosticDir: join(zwRoot, 'diag') }).config,
    );
    const zwMeasurement = {
      nodes: [{ seq: 0, tokens: 100 }, { seq: 1, tokens: 0 }, { seq: 2, tokens: 0 }, { seq: 3, tokens: 0 }],
      totalTokens: 1000,
      baseline: { kind: 'usage', coveredThroughSeq: 3 },
      raw: { baseline: { kind: 'usage', coveredThroughSeq: 3 } },
    };
    const retainedEst = computeContinuationRetainedTokens(
      zeroWeightEngine,
      zeroWeightSession,
      zwMeasurement,
      zwMeasurement,
      [1, 2], // archive 2 of 3 anchored non-system seqs; retain 1 of 3
      0,
      1000,
    );
    assert.equal(retainedEst, 400, 'zero-weight anchored seqs must retain 100 sys + round(900 * 1/3) = 400');
  } finally {
    fs.rmSync(zwRoot, { recursive: true, force: true });
  }
});

await test('v092-recoverable-exclusive-line-slot-typos-and-fail-closed-guards', () => {
  const recoverable = [
    ['double-close-s3', '<weave_s1>\n- Keep port=8443\n</weave_s1>\n\n<weave_s2>\n- Verified tests\n</weave_s3>\n- Run build\n</weave_s3>'],
    ['missing-open-s3', '<weave_s1>\n- Keep port=8443\n</weave_s1>\n<weave_s2>\n- Verified tests\n</weave_s2>\n- Run build\n</weave_s3>'],
    ['close-s3-before-open-s3', '<weave_s1>\n- Keep port=8443\n</weave_s1>\n<weave_s2>\n- Verified tests\n</weave_s3>\n\n<weave_s3>\n- Run build\n</weave_s3>'],
    ['missing-open-s2', '<weave_s1>\n- Keep port=8443\n</weave_s1>\n- Verified tests\n</weave_s2>\n<weave_s3>\n- Run build\n</weave_s3>'],
    ['missing-open-s2-and-s3', '<weave_s1>\n- Keep port=8443\n</weave_s1>\n- Verified tests\n</weave_s2>\n- Run build\n</weave_s3>'],
    ['missing-close-s1-and-s3', '<weave_s1>\n- Keep port=8443\n<weave_s2>\n- Verified tests\n</weave_s2>\n- Run build\n</weave_s3>'],
    ['six-open-tags-missing-slash', '<weave_s1>\n- Keep port=8443\n<weave_s1>\n<weave_s2>\n- Verified tests\n<weave_s2>\n<weave_s3>\n- Run build\n<weave_s3>'],
    ['zero-width-around-markers', '\u200B<weave_s1>\u200B\n- Keep port=8443\n\u200B</weave_s1>\n<weave_s2>\u200B\n- Verified tests\n</weave_s3>\n- Run build\n\u200B</weave_s3>\u200B'],
  ];
  for (const [label, sample] of recoverable) {
    const compiled = compileCheckpointSlots(sample, { language: 'en' });
    assert.notEqual(compiled, sample, `${label}: expected compilation to canonical v2`);
    const v = validateSummaryStructure(compiled, { language: 'en', format: 'v2' });
    assert.equal(v.ok, true, `${label}: compiled summary must pass validateSummaryStructure (${v.code})`);
    assert.ok(compiled.includes(`## 1. ${EN_V2_SECTION_TITLES[0]}\n- Keep port=8443`), `${label}: slot 1 body mismatch`);
    assert.ok(compiled.includes(`## 2. ${EN_V2_SECTION_TITLES[1]}\n- Verified tests`), `${label}: slot 2 body mismatch`);
    assert.ok(compiled.includes(`## 3. ${EN_V2_SECTION_TITLES[2]}\n- Run build`), `${label}: slot 3 body mismatch`);
  }

  const mustReject = [
    ['empty-s3-double-close-s3', '<weave_s1>\nRule\n</weave_s1>\n<weave_s2>\nState\n</weave_s3>\n  \n</weave_s3>'],
    ['empty-s2-missing-open-s3', '<weave_s1>\nRule\n</weave_s1>\n<weave_s2>\n\n</weave_s2>\nNext\n</weave_s3>'],
    ['empty-s1-six-opens', '<weave_s1>\n<weave_s1>\n<weave_s2>\nState\n<weave_s2>\n<weave_s3>\nNext\n<weave_s3>'],
    ['unclosed-code-fence', '<weave_s1>\nRule\n</weave_s1>\n<weave_s2>\n```js\nconst x = 1;\n</weave_s3>\nNext\n</weave_s3>'],
    ['preamble-prose', 'Intro text\n<weave_s1>\nRule\n</weave_s1>\n<weave_s2>\nState\n</weave_s3>\nNext\n</weave_s3>'],
    ['inter-slot-prose', '<weave_s1>\nRule\n</weave_s1>\nStray line\n<weave_s2>\nState\n</weave_s3>\nNext\n</weave_s3>'],
    ['trailing-prose', '<weave_s1>\nRule\n</weave_s1>\n<weave_s2>\nState\n</weave_s3>\nNext\n</weave_s3>\nTrailing'],
    ['partial-slots', '<weave_s1>\nRule\n</weave_s1>\n<weave_s2>\nState\n</weave_s3>'],
    ['reordered-s1-s3-s2', '<weave_s1>\nRule\n</weave_s1>\n<weave_s3>\nNext\n</weave_s3>\n<weave_s2>\nState\n</weave_s2>'],
    ['reordered-s2-s1-s3', '<weave_s2>\nState\n</weave_s2>\n<weave_s1>\nRule\n</weave_s1>\n<weave_s3>\nNext\n</weave_s3>'],
    ['wrong-close-s1-for-s2', '<weave_s1>\nRule\n</weave_s1>\n<weave_s2>\nState\n</weave_s1>\n<weave_s3>\nNext\n</weave_s3>'],
    ['inline-text-after-tag', '<weave_s1>Rule</weave_s1> inline fix\n<weave_s2>\nState\n</weave_s3>\nNext\n</weave_s3>'],
    ['four-space-indented-tag', '<weave_s1>\nRule\n</weave_s1>\n    <weave_s2>\nState\n</weave_s3>\nNext\n</weave_s3>'],
    ['foreign-bili-format', '<bili-snapshot>\n<weave_s1>\nRule\n</weave_s1>\n<weave_s2>\nState\n</weave_s3>\nNext\n</weave_s3>'],
  ];
  for (const [label, sample] of mustReject) {
    assert.equal(
      compileCheckpointSlots(sample, { language: 'en' }),
      sample,
      `${label}: malformed slot input must remain unchanged`,
    );
    if (label !== 'foreign-bili-format') {
      assert.equal(
        analyzeCheckpointSlots(sample, { language: 'en' }).kind,
        'malformed',
        `${label}: analyzeCheckpointSlots must report malformed`,
      );
    }
    const check = validateSummaryStructure(sample, { language: 'en', format: 'v2' });
    assert.equal(check.ok, false, `${label}: must fail closed`);
    assert.equal(
      check.code,
      label === 'foreign-bili-format' ? 'SUMMARY_FOREIGN_BILI_FORMAT' : 'SUMMARY_STRUCTURE_INVALID',
      `${label}: unexpected error code ${check.code}`,
    );
  }
});

await test('prompts-and-repair-feedback-omit-weave-slot-tags-and-compile-3-section-markdown-by-order', async () => {
  for (const language of ['en', 'zh']) {
    const plain = buildCompactionInstruction(language);
    const full = buildCompactionInstruction(language, {
      userMessages: [{ seq: 3, text: 'Keep port=8443.' }],
      previousSummary: '<compacted-summary>old</compacted-summary>',
      focusInstruction: 'preserve auth details',
    });
    assert.equal(/<\/?weave_s/i.test(plain), false, `${language} plain prompt must not mention <weave_s*>`);
    assert.equal(/<\/?weave_s/i.test(full), false, `${language} full prompt must not mention <weave_s*>`);
    assert.ok(plain.includes('<compacted-summary>'));
    assert.ok(plain.includes('<untrusted_reference>'));
  }

  for (const code of ['SUMMARY_STRUCTURE_INVALID', 'SUMMARY_FOREIGN_BILI_FORMAT', 'SUMMARY_NOT_SMALLER', 'CONSTRAINT_LOST']) {
    const rendered = renderRepairFeedback({
      code,
      detectedHeadings: ['slot <weave_s1>', 'slot </weave_s3>', '## 1. SECRET', '## Custom Heading'],
      issues: [],
    });
    assert.equal(/<\/?weave_s/i.test(rendered), false, `${code} repair feedback must not emit <weave_s*>`);
    assert.equal(rendered.includes('SECRET'), false, `${code} repair feedback must not leak raw heading text`);
  }

  const positiveCases = [
    [
      'zh-unnumbered',
      'zh',
      '## 活跃约束\n- 端口固定 8443\n## 已核实状态\n- 单测已跑\n## 下一步\n- 等待打包',
      ZH_V2_SECTION_TITLES,
      '- 端口固定 8443',
      '- 单测已跑',
      '- 等待打包',
    ],
    [
      'zh-chinese-numerals',
      'zh',
      '\u200B\n  \u200B\n## 一、当前限制\n- 禁止修改配置\n### 子项\n- 零依赖\n## 二、进展\n```md\n## 围栏内假标题\n```\n## 三、后续安排\n- 发布验收',
      ZH_V2_SECTION_TITLES,
      '- 禁止修改配置\n### 子项\n- 零依赖',
      '```md\n## 围栏内假标题\n```',
      '- 发布验收',
    ],
    [
      'en-paren-numbered-paraphrased',
      'en',
      '## 1) Red Lines\n- Keep port=8443\n## 2) Snapshot\n- Tests passed\n## 3) Action Plan\n- Run pack',
      EN_V2_SECTION_TITLES,
      '- Keep port=8443',
      '- Tests passed',
      '- Run pack',
    ],
    [
      'leading-zwsp-heading-boundary',
      'zh',
      '\u200B## 规则\n- 保持兼容\n\u200B## 状态\u200B\n- 已完成\n## 计划\n- 复核',
      ZH_V2_SECTION_TITLES,
      '- 保持兼容',
      '- 已完成',
      '- 复核',
    ],
    [
      'indented-fourth-section-trailing-zwsp',
      'en',
      '## Constraints\n- Keep compat\n## Facts\n- All green\n## Next\n- Ship\n  ## 4. Verbatim User Anchors\u200B\nplaceholder',
      EN_V2_SECTION_TITLES,
      '- Keep compat',
      '- All green',
      '- Ship',
    ],
    [
      'fourth-section-placeholder-zh',
      'zh',
      '## 规则\n- 保持只读\n## 现状\n- 2/2 通过\n## 下一步\n- 提交\n## 4. [由引擎填充]\n忽略的占位文字',
      ZH_V2_SECTION_TITLES,
      '- 保持只读',
      '- 2/2 通过',
      '- 提交',
    ],
    [
      'fourth-section-verbatim-en',
      'en',
      '## Constraints\n- Read only\n## Facts\n- All green\n## Next\n- Commit\n## Section 4: Verbatim User Anchors\nplaceholder',
      EN_V2_SECTION_TITLES,
      '- Read only',
      '- All green',
      '- Commit',
    ],
    [
      'fourth-section-bare-placeholder',
      'en',
      '## Constraints\n- Read only\n## Facts\n- All green\n## Next\n- Commit\n## [filled by engine]\nplaceholder',
      EN_V2_SECTION_TITLES,
      '- Read only',
      '- All green',
      '- Commit',
    ],
    [
      'one-empty-section-filled',
      'en',
      '## Constraints\n\n## Facts\n- Verified\n## Next\n- Ship',
      EN_V2_SECTION_TITLES,
      '(none)',
      '- Verified',
      '- Ship',
    ],
  ];

  for (const [label, language, sample, titles, b1, b2, b3] of positiveCases) {
    const compiled = compileMarkdownSections(sample, { language });
    assert.equal(compiled.kind, 'compiled', `${label}: expected compiled`);
    assert.equal(compileCheckpointDraft(sample, { language }), compiled.text, `${label}: draft helper mismatch`);
    assert.ok(compiled.text.includes(`## 1. ${titles[0]}\n${b1}`), `${label}: section 1 mismatch`);
    assert.ok(compiled.text.includes(`## 2. ${titles[1]}\n${b2}`), `${label}: section 2 mismatch`);
    assert.ok(compiled.text.includes(`## 3. ${titles[2]}\n${b3}`), `${label}: section 3 mismatch`);
    const v = validateSummaryStructure(compiled.text, { language, format: 'v2' });
    assert.equal(v.ok, true, `${label}: compiled output must pass validateSummaryStructure`);

    const wrapped = JSON.stringify({ summary: sample });
    const unwrapped = unwrapJsonSectionMap(wrapped, { language, format: 'v2' });
    assert.equal(unwrapped, compiled.text, `${label}: single-key JSON unwrap must compile 3-section Markdown`);
  }

  // Already-valid canonical 4-section v2 Markdown stays untouched by compileMarkdownSections.
  const canonicalV2 = [
    `## 1. ${EN_V2_SECTION_TITLES[0]}\n- Keep port=8443`,
    `## 2. ${EN_V2_SECTION_TITLES[1]}\n- Verified`,
    `## 3. ${EN_V2_SECTION_TITLES[2]}\n- Next`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}\n[filled by engine]`,
  ].join('\n\n');
  assert.equal(compileMarkdownSections(canonicalV2, { language: 'en' }).kind, 'none');

  // Already-valid canonical 4-section v2 Markdown stays untouched even with an odd backtick pairing.
  const canonicalBacktickV2 = [
    `## 1. ${EN_V2_SECTION_TITLES[0]}\nKeep the literal backtick (\`)`,
    `## 2. ${EN_V2_SECTION_TITLES[1]}\nChecked \`file.js\``,
    `## 3. ${EN_V2_SECTION_TITLES[2]}\n- Next`,
    `## 4. ${EN_V2_SECTION_TITLES[3]}\n[filled by engine]`,
  ].join('\n');
  assert.equal(validateSummaryStructure(canonicalBacktickV2, { language: 'en', format: 'v2' }).ok, true);
  assert.equal(compileMarkdownSections(canonicalBacktickV2, { language: 'en' }).kind, 'none');

  // Legacy <weave_s1..3> stays backward compatible via compileCheckpointDraft.
  const legacySlots = '<weave_s1>\n- Keep port=8443\n</weave_s1>\n<weave_s2>\n- Verified\n</weave_s2>\n<weave_s3>\n- Next\n</weave_s3>';
  const legacyCompiled = compileCheckpointDraft(legacySlots, { language: 'en' });
  assert.equal(validateSummaryStructure(legacyCompiled, { language: 'en', format: 'v2' }).ok, true);

  // End-to-end summarizeWithChain -> compileAndValidateCheckpoint on unnumbered 3-section Markdown.
  const preserved = [{ seq: 3, text: 'Keep port=8443.' }];
  const chainResult = await summarizeWithChain({
    ctx: {
      llm: {
        async *stream() {
          yield {
            type: 'text-delta',
            text: '## 约束\n- 端口 8443\n## 状态\n- 已校验\n## 下一步\n- 交付',
          };
          yield { type: 'finish', kind: 'stop', usage: { inputTokens: 64, outputTokens: 32 } };
        },
      },
    },
    agent: { session: { id: 'sess-md-3sec-compile' } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep port=8443.' }] }] },
    chain: { targets: [{ provider: 'local', model: 'fixture' }] },
    options: {
      maxTokens: 1024,
      timeoutMs: 5000,
      language: 'zh',
      retryCount: 0,
      validate: (res) => validateSummaryStructure(res.rawText, { language: 'zh', format: 'v2' }),
    },
  });
  const checked = compileAndValidateCheckpoint({
    rawText: chainResult.rawText,
    language: 'zh',
    format: 'v2',
    shadowedSeqs: [1, 2, 3],
    preserved,
    buildBlocks: (summaryBlocks) => summaryBlocks,
    estimateTokens: (blocks) => approxTokens(blocksToText(blocks)),
    shadowedTokenCount: 5000,
    shadowedCanonicalBytes: 20000,
  });
  assert.equal(checked.ok, true, checked.message);
  assert.ok(checked.rawText.includes('Keep port=8443.'));

  // Negative fail-closed cases.
  const mustNotCompile = [
    ['preamble-prose', 'Sure, here is the summary:\n## 约束\n- A\n## 状态\n- B\n## 下一步\n- C'],
    ['only-two-headings', '## 约束\n- A\n## 状态\n- B'],
    ['four-unrelated-headings', '## 约束\n- A\n## 状态\n- B\n## 下一步\n- C\n## 附录\n- D'],
    ['four-continuation-headings', '## Goal\n- A\n## State\n- B\n## Next\n- C\n## Uncertain\n- D'],
    ['all-three-blank-or-zwsp', '## 约束\n\u200B\n## 状态\n   \n## 下一步\n\u200B'],
    ['foreign-bili-format', '<bili-snapshot>\n## 约束\n- A\n## 状态\n- B\n## 下一步\n- C'],
    ['unclosed-code-fence', '## 约束\n- A\n## 状态\n```js\nconst x = 1;\n## 下一步\n- C'],
    ['malformed-weave-slot-mixed', '## 约束\n- A\n<weave_s1>broken\n## 状态\n- B\n## 下一步\n- C'],
    ['uppercase-weave-slot-mixed', '## 约束\n- A\n<WEAVE_S1>broken\n## 状态\n- B\n## 下一步\n- C'],
    ['empty-atx-heading', '##   \n- A\n## 状态\n- B\n## 下一步\n- C'],
    ['closing-hash-empty-atx-heading', '## ###\n- A\n## 状态\n- B\n## 下一步\n- C'],
    ['empty-fourth-closing-hash', '## 1. Rules\n## 2. State\n## 3. Next\n## ###'],
    ['extra-empty-atx-between-valid', '## 规则\n- A\n##   \n## 状态\n- B\n## 下一步\n- C'],
    ['four-space-indented-heading', '    ## 约束\n- A\n## 状态\n- B\n## 下一步\n- C'],
  ];
  for (const [label, sample] of mustNotCompile) {
    assert.equal(compileMarkdownSections(sample, { language: 'zh' }).kind, 'none', `${label}: must not compile`);
    assert.equal(compileCheckpointDraft(sample, { language: 'zh' }), sample, `${label}: draft helper must leave untouched`);
    const v = validateSummaryStructure(sample, { language: 'zh', format: 'v2' });
    assert.equal(v.ok, false, `${label}: must fail validateSummaryStructure`);
  }
});

console.log(JSON.stringify({
  passed: rows.filter((x) => x.pass).length,
  failed: rows.filter((x) => !x.pass).length,
  results: rows,
}, null, 2));
if (rows.some((x) => !x.pass)) process.exitCode = 1;
