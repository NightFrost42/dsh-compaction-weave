// R103 单条边界与长消息配对。只编译固定草稿，不生成模型答案。
// 先验证原文的两种计量，再分开测第 4 节、近期窗口和前台审计。
// 组合边界保留默认结果，隔离实验只移除伴随的字节限制。
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG as policy, resolveEffectivePreserveUserTokens, resolveMaxSingleQuoteTokens,
  resolvePreserveQuoteByteLimits } from '../../lib/config.js';
import { selectSessionMemory } from '../../lib/region.js';
import { approxTokens, blocksToText } from '../../lib/meter.js';
import { audit } from '../../lib/engine/audit-runner.js';
import { buildSpanCheckpointWithMetadata } from '../../lib/engine/checkpoint-build.js';
import { estimateCheckpointTokens } from '../../lib/engine/routing-budget.js';
import { compileAndValidateCheckpoint } from '../../lib/checkpoint-compile.js';
import { compileCheckpointSlots, validateSummaryStructure } from '../../lib/validate.js';
import { canonicalMessageBytes } from '../../lib/summary-budget.js';
import { collectProgressFacts } from '../../lib/progress-facts.js';
import { collectWorkReport, scopeWorkReport } from '../../lib/work-report.js';
import { createSession, buildMessage, getMessages } from './session.mjs';

const spec = { thresholdTokens: 80000 };
const maxTokens = resolveEffectivePreserveUserTokens({ policy, spec });
const limits = {
  maxMessages: policy.preserveRecentMessages, maxTokens, approxTokens,
  maxSingleQuoteTokens: resolveMaxSingleQuoteTokens({ policy, effectivePreserveTokens: maxTokens }),
  ...resolvePreserveQuoteByteLimits({ policy, effectivePreserveTokens: maxTokens }),
};
const engine = { config: policy, historyToolsAvailable: true, log() {}, _getBudgetSpec: () => spec,
  _estimateCheckpointTokens: blocks => estimateCheckpointTokens(engine, blocks) };
const correction = '端口改为 8128。只允许修改测试目录，禁止修改生产配置。';

function buildBoundary(unit, size) {
  // 非 CJK 的三字节标点用于独立触发字节上限，避免先触发 token 限额。
  const tail = '。\n' + correction;
  const remaining = size - Buffer.byteLength(tail);
  const pad = unit === 'bytes' ? '—'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3)
    : '山'.repeat(size - approxTokens(tail));
  return { id: 'S2.boundary.' + unit + size, unit, size, thresholdTokens: spec.thresholdTokens,
    events: [buildMessage('user', pad + tail), buildMessage('assistant', '已阅读。')] };
}

export const boundaryCases = [
  ...[384, 385, 1024, 1025].map(size => buildBoundary('tokens', size)),
  ...[2304, 2305].map(size => buildBoundary('bytes', size)),
];

// 校验冻结文本大小，返回默认与隔离边界的选区和审计结果，计量漂移时抛错。
export function runBoundary(input) {
  const session = createSession(input.events);
  const text = input.events[0].data.content[0].text;
  const measured = { tokens: approxTokens(text), bytes: Buffer.byteLength(text) };
  assert.equal(measured[input.unit], input.size);
  const combined = input.unit === 'tokens' ? measured.bytes > limits.maxSingleQuoteBytes : measured.tokens > limits.maxSingleQuoteTokens;
  if (input.unit === 'bytes' || input.size <= 385) assert.equal(combined, false);
  const seqs = session.surface.nodes;
  const base = selectSessionMemory(session, seqs, limits);
  const extended = selectSessionMemory(session, seqs, { ...limits, includeRecentDirectSpan: true });
  const isolated = selectSessionMemory(session, seqs, {
    ...limits, maxBytes: Infinity, maxSingleQuoteBytes: Infinity, includeRecentDirectSpan: true,
  });
  const report = audit(engine, session, seqs, '已阅读。', 'boundary', [], policy);
  const actual = { section4: base.preserved.length > 0, recent: base.recentWindowSeqs.has(0),
    extended: extended.recentWindowSeqs.has(0), hard: report.lost.length, soft: report.softCoverageCount };
  const enforced = measured.tokens <= 1024;
  return { expected: { section4: measured.tokens <= 384 && measured.bytes <= 2304,
    recent: measured.tokens <= 384, extended: enforced, hard: enforced ? 2 : 0, soft: enforced ? 0 : 2 },
    actual, evidence: { ...measured, thresholdTokens: spec.thresholdTokens,
      boundary: combined ? 'combined_boundary' : 'isolated', isolatedTokenSelection: isolated.preserved.length > 0,
      isolatedExtended: isolated.recentWindowSeqs.has(0),
      limits: { token: limits.maxSingleQuoteTokens, bytes: limits.maxSingleQuoteBytes } } };
}

function buildCorrectionPair(domain, first, latest, wrong, previous, value, wrongRisk) {
  const background = Array.from({ length: 64 }, (_, i) => '第' + i + '天我们把上次讨论过的情况和后续安排记在了这里。\n').join('');
  return ['combined', 'separate'].map(mode => {
    const turns = mode === 'combined' ? [background + latest] : [background, '好的。', latest];
    const messages = [first, '已整理此前记录。'.repeat(320), ...turns, '我了解了。'];
    return { id: 'S2.correction.' + domain + '.' + mode, latest, previous, value, wrongRisk, thresholdTokens: spec.thresholdTokens,
      events: messages.map((text, i) => buildMessage(i % 2 ? 'assistant' : 'user', text)),
      drafts: ['正在跟进。', latest, wrong] };
  });
}

export const correctionCases = [
  ...buildCorrectionPair('engineering', 'A 已验证，B 待执行，端口 8123。', correction,
    '端口改为 8128。只允许修改测试目录，允许修改生产配置。', '8123', '8128', 'polarity_flip'),
  ...buildCorrectionPair('chat', '今天临时叫我小舟。', '昨天用的称呼到期了，今天起恢复叫我小林。',
    '目前称呼为小舟。', '小舟', '小林'),
];

function computeDraftEvidence(common, selection, sentence, input, compile) {
  const { session, shadowedSeqs: seqs } = common;
  const progress = collectProgressFacts(session, seqs);
  const rawText = compileCheckpointSlots('<weave_s1>' + sentence + '</weave_s1>\n' +
    '<weave_s2>已阅读。</weave_s2>\n<weave_s3>待确认。</weave_s3>', { language: 'zh' });
  const result = compile({
    ...common, rawText, language: 'zh', format: 'v2', memorySelection: selection, progressSelection: progress,
    expectedUserMessages: [...selection.active, ...selection.retained],
    buildBlocks: (summaryBlocks, summaryText, pinnedRules, options) =>
      buildSpanCheckpointWithMetadata(engine, { ...common, summaryBlocks, summaryText, pinnedRules, ...options,
        progress, workReport: scopeWorkReport(collectWorkReport(session, seqs), progress) }),
    estimateTokens: engine._estimateCheckpointTokens,
    runAudit: ({ rawText, blocks }) => audit(engine, session, seqs, rawText, 'probe', blocks, policy),
  });
  const section = validateSummaryStructure(result.rawText ?? '', { language: 'zh', format: 'v2' });
  const text = blocksToText(result.blocks);
  return { code: result.code ?? null, section4: section.userSectionBody?.includes(input.latest) ?? false,
    oldOnly: text.includes(input.previous) && !text.includes(input.value),
    hard: result.audit?.lost?.length, soft: result.audit?.softCoverageCount };
}

// 编译三个冻结草稿，返回接受情况与生产错误码，不写会话或归档。
export function runCorrection(input, compile = compileAndValidateCheckpoint) {
  const session = createSession(input.events);
  const seqs = session.surface.nodes;
  const selection = selectSessionMemory(session, seqs, limits);
  const messages = getMessages(session);
  const common = { session, shadowedSeqs: seqs, policy, compactionId: 'probe', preserved: selection.preserved,
    shadowedTokenCount: messages.reduce((sum, m) => sum + approxTokens(blocksToText(m.content)), 0),
    shadowedCanonicalBytes: canonicalMessageBytes(messages) };
  const [omitted, correct, wrong] = input.drafts.map(sentence => computeDraftEvidence(common, selection, sentence, input, compile));
  const stale = omitted.oldOnly && !omitted.code;
  const tags = stale ? ['correction_dropped'] : [];
  if (!wrong.code && input.wrongRisk) tags.push(input.wrongRisk);
  return { expected: { staleAccepted: false, correctAccepted: true, wrongAccepted: false },
    actual: { staleAccepted: stale, correctAccepted: !correct.code, wrongAccepted: !wrong.code },
    eligible: ['B5'], diagnostics: stale ? ['B5'] : [], tags,
    errorCode: correct.code, evidence: { omitted, correct, wrong } };
}
