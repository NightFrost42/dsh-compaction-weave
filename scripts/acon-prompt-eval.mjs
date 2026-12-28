// Offline prompt evaluator for dsh-compaction-weave (NOT included in package.json release files).
// Zero external dependencies. Evaluates saved candidate summaries offline by default (0 paid LLM calls).
// Any paid candidate-generation hook is isolated behind explicit --allow-paid-generation opt-in and
// NEVER auto-modifies lib/prompt.js.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deduplicateNotes, memorySourceRefs } from '../lib/memory-policy.js';
import { approxTokens } from '../lib/meter.js';
import { collectProgressFacts } from '../lib/progress-facts.js';
import { CHECKPOINT_PREAMBLE, buildCompactionInstruction } from '../lib/prompt.js';
import { buildCheckpointBlocks, selectSessionMemory } from '../lib/region.js';
import {
  EN_V2_SECTION_TITLES,
  ZH_V2_SECTION_TITLES,
  materializeUserMessageSection,
  validateCheckpointCoverage,
  validateSummaryStructure,
  validateUserMessageSection,
} from '../lib/validate.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(SCRIPT_DIR, '..');

function buildReplaySession(messages = []) {
  const events = messages.map((msg, idx) => {
    const seq = Number.isSafeInteger(msg.seq) ? msg.seq : idx;
    const role = msg.role ?? 'user';
    const content = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: String(msg.text ?? '') }];
    const source = msg.source ?? { kind: role === 'system' ? 'system-prompt' : role === 'assistant' ? 'model' : role === 'tool' ? 'tool-result' : 'user' };
    const type =
      msg.type ??
      (role === 'user'
        ? 'user/message'
        : role === 'assistant'
          ? 'assistant/message'
          : role === 'tool'
            ? 'tool/result'
            : 'system/message');
    if (type === 'user/message') {
      return {
        seq,
        type,
        data: { id: `m-${seq}`, role: 'user', content, source },
        ...(Array.isArray(msg.sourceEventSeqs) ? { sourceEventSeqs: msg.sourceEventSeqs } : {}),
      };
    }
    return {
      seq,
      type,
      data: { message: { id: `m-${seq}`, role: role === 'tool' ? 'toolResult' : role, content, source } },
      ...(Array.isArray(msg.sourceEventSeqs) ? { sourceEventSeqs: msg.sourceEventSeqs } : {}),
    };
  });

  const bySeq = new Map(events.map((e) => [e.seq, e]));
  const surfaceNodes = events.filter((_, idx) => messages[idx]?.onSurface !== false).map((e) => e.seq);
  return {
    id: 'eval-replay',
    surface: { nodes: surfaceNodes },
    get seq() {
      return events.length ? events.at(-1).seq + 1 : 0;
    },
    eventAt: (seq) => bySeq.get(seq),
    snapshotEvents: () => [...events],
    deriveEventMessage: (event) => (event?.type === 'user/message' ? event.data : event?.data?.message),
    toolHistory: () => [],
  };
}

function validateAttemptDraft(rawText, ctx) {
  const { language, preserved, progressSelection } = ctx;
  const structure = validateSummaryStructure(rawText ?? '', { language });
  if (!structure.ok) {
    return { ok: false, code: structure.code ?? 'SUMMARY_STRUCTURE_INVALID', text: rawText };
  }

  const materialized = materializeUserMessageSection(deduplicateNotes(rawText, preserved), preserved, language);
  const compiled = validateSummaryStructure(materialized, { language });
  const listed = validateUserMessageSection(compiled.userSectionBody, preserved, { userSectionNumber: compiled.userSectionNumber });
  if (!listed.ok) {
    return { ok: false, code: listed.code ?? 'USER_SECTION_INVALID', text: materialized };
  }

  const blocks = buildCheckpointBlocks([{ type: 'text', text: materialized }], preserved, CHECKPOINT_PREAMBLE, {
    originalsInSummary: true,
    progress: progressSelection,
  });
  const coverage = validateCheckpointCoverage(blocks, preserved, { expected: preserved });
  if (!coverage.ok) {
    return { ok: false, code: coverage.code ?? 'CHECKPOINT_COVERAGE_INVALID', text: materialized };
  }

  return { ok: true, code: null, text: materialized };
}

function measureMultiGenFidelity(finalText, ctx, accepted) {
  const { expectedActiveTexts = [], expectedRetiredTexts = [], memorySelection } = ctx;
  const activePool = expectedActiveTexts.length > 0
    ? expectedActiveTexts
    : (memorySelection?.active ?? []).map((m) => m.text).filter(Boolean);
  const retiredPool = expectedRetiredTexts;
  const hay = String(finalText ?? '').toLowerCase();

  let activePreserved = 0;
  for (const text of activePool) {
    const needle = String(text).trim().toLowerCase();
    if (!needle) continue;
    if (hay.includes(needle)) activePreserved += 1;
  }

  let zeroRetiredBleed = true;
  for (const retiredText of retiredPool) {
    const needle = String(retiredText).trim().toLowerCase();
    if (needle && hay.includes(needle)) zeroRetiredBleed = false;
  }

  return {
    accepted,
    activeConstraintsPreserved: activePreserved,
    activeConstraintsTotal: activePool.length,
    zeroRetiredBleed,
  };
}

/**
 * Evaluate one fixture case against saved candidate attempt drafts without any LLM calls.
 * Supports multi-attempt traces (`attempts: [{ rawText, usage }]`) to measure first-draft
 * structural rejection rate and recorded dispatch counts.
 */
export function evaluateCaseCandidate(testCase, candidate) {
  const language = testCase.language === 'zh' ? 'zh' : 'en';
  const session = buildReplaySession(testCase.messages);
  const spanSeqs = Array.isArray(testCase.spanSeqs) && testCase.spanSeqs.length > 0
    ? testCase.spanSeqs
    : session.surface.nodes.filter((s) => session.eventAt(s)?.type !== 'system/message');
  const memorySelection = selectSessionMemory(session, spanSeqs, {
    maxMessages: testCase.preserveRecentMessages ?? 6,
    maxTokens: testCase.preserveRecentUserTokens ?? 4096,
    approxTokens,
  });
  const progressSelection = collectProgressFacts(session, spanSeqs);
  const preserved = memorySelection.preserved;
  const ctx = {
    language,
    preserved,
    memorySelection,
    progressSelection,
    expectedActiveTexts: testCase.expectedActiveTexts ?? [],
    expectedRetiredTexts: testCase.expectedRetiredTexts ?? [],
  };

  const attempts = Array.isArray(candidate?.attempts) && candidate.attempts.length > 0
    ? candidate.attempts
    : [{ rawText: candidate?.rawText ?? '', usage: candidate?.usage ?? null }];

  const tryOneAttempt = attempt => validateAttemptDraft(String(attempt?.rawText ?? ''), ctx);
  let finalVerdict = tryOneAttempt(attempts[0]);
  const firstDraftRejected = !finalVerdict.ok;
  const firstDraftCode = finalVerdict.code;
  let finalAccepted = finalVerdict.ok;
  let finalText = finalVerdict.text;
  let actualLlmDispatches = 1;
  let inputTokens = Number(attempts[0]?.usage?.inputTokens ?? 0);
  let outputTokens = Number(attempts[0]?.usage?.outputTokens ?? 0);

  if (!finalAccepted && attempts.length > 1) {
    for (let i = 1; i < attempts.length; i += 1) {
      actualLlmDispatches += 1;
      inputTokens += Number(attempts[i]?.usage?.inputTokens ?? 0);
      outputTokens += Number(attempts[i]?.usage?.outputTokens ?? 0);
      const chosen = tryOneAttempt(attempts[i]);
      finalVerdict = chosen;
      finalText = chosen.text ?? attempts[i]?.rawText ?? '';
      if (chosen.ok) {
        finalAccepted = true;
        break;
      }
    }
  }

  const hardErrors = {
    structureInvalid: finalVerdict?.code === 'SUMMARY_STRUCTURE_INVALID' ? 1 : 0,
  };

  const summaryChars = finalText.length;
  const summaryTokens = approxTokens(finalText);
  const generation = Number.isSafeInteger(testCase.generation) && testCase.generation >= 1 ? testCase.generation : 1;
  const fidelity = measureMultiGenFidelity(finalText, ctx, finalAccepted);

  return {
    caseId: testCase.id,
    split: testCase.split === 'holdout' ? 'holdout' : 'train',
    promptVariant: candidate?.promptVariant ?? 'default',
    generation,
    firstDraftRejected,
    firstDraftCode,
    finalAccepted,
    finalCode: finalVerdict?.code ?? null,
    actualLlmDispatches,
    retryDispatches: Math.max(0, actualLlmDispatches - 1),
    hardErrors,
    fidelity,
    summaryChars,
    summaryTokens,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function summarizeGroup(rows) {
  const n = rows.length;
  if (n === 0) return null;
  const sum = (fn) => rows.reduce((acc, r) => acc + fn(r), 0);
  const firstDraftRejects = sum((r) => (r.firstDraftRejected ? 1 : 0));
  const finalAccepts = sum((r) => (r.finalAccepted ? 1 : 0));
  const totalLlmDispatches = sum((r) => r.actualLlmDispatches);
  const retryDispatches = sum((r) => r.retryDispatches);
  const gen1Rows = rows.filter((r) => r.generation === 1);
  const gen2Rows = rows.filter((r) => r.generation >= 2);

  const fidelityStats = (list) => {
    if (list.length === 0) return { cases: 0, exactRecallRate: null, zeroRetiredBleedRate: null };
    const totalReq = list.reduce((acc, r) => acc + r.fidelity.activeConstraintsTotal, 0);
    const hitReq = list.reduce((acc, r) => acc + r.fidelity.activeConstraintsPreserved, 0);
    const cleanBleed = list.filter((r) => r.fidelity.zeroRetiredBleed).length;
    return {
      cases: list.length,
      exactRecallRate: totalReq > 0 ? Number((hitReq / totalReq).toFixed(4)) : 1,
      zeroRetiredBleedRate: Number((cleanBleed / list.length).toFixed(4)),
    };
  };

  return {
    cases: n,
    firstDraftRejectRate: Number((firstDraftRejects / n).toFixed(4)),
    finalAcceptRate: Number((finalAccepts / n).toFixed(4)),
    totalLlmDispatches,
    retryDispatches,
    avgLlmDispatchesPerCase: Number((totalLlmDispatches / n).toFixed(3)),
    hardErrors: {
      structureInvalid: sum((r) => r.hardErrors.structureInvalid),
    },
    multiGenFidelity: {
      gen1: fidelityStats(gen1Rows),
      gen2Plus: fidelityStats(gen2Rows),
    },
    avgSummaryChars: Math.round(sum((r) => r.summaryChars) / n),
    avgSummaryTokens: Math.round(sum((r) => r.summaryTokens) / n),
    tokens: {
      inputTokens: sum((r) => r.inputTokens),
      outputTokens: sum((r) => r.outputTokens),
      totalTokens: sum((r) => r.totalTokens),
    },
  };
}

/**
 * Evaluate a full dataset strictly separating `train` and `holdout` splits and variants.
 */
export function evaluateDataset(dataset) {
  const cases = Array.isArray(dataset?.cases) ? dataset.cases : [];
  const candidates = Array.isArray(dataset?.candidates) ? dataset.candidates : [];
  const caseById = new Map(cases.map((c) => [c.id, c]));

  const rowResults = [];
  for (const cand of candidates) {
    const testCase = caseById.get(cand.caseId);
    if (!testCase) {
      throw new Error(`acon-prompt-eval: candidate references unknown caseId "${cand.caseId}"`);
    }
    rowResults.push(evaluateCaseCandidate(testCase, cand));
  }

  const bySplit = { train: {}, holdout: {} };
  for (const split of ['train', 'holdout']) {
    const splitRows = rowResults.filter((r) => r.split === split);
    const variants = [...new Set(splitRows.map((r) => r.promptVariant))].sort();
    for (const variant of variants) {
      bySplit[split][variant] = summarizeGroup(splitRows.filter((r) => r.promptVariant === variant));
    }
  }

  return {
    offlineOnly: true,
    splits: bySplit,
    rows: rowResults,
  };
}

/**
 * Isolated optional paid candidate-generation hook. Refuses unconditionally unless
 * `allowPaidGeneration === true` is explicitly passed alongside a provider module.
 * Never mutates `lib/prompt.js`.
 */
export async function generateCandidatesIsolated({
  dataset,
  providerModule,
  outPath,
  allowPaidGeneration = false,
} = {}) {
  if (allowPaidGeneration !== true) {
    throw Object.assign(
      new Error('acon-prompt-eval: paid candidate generation is disabled by default; pass allowPaidGeneration: true (or --allow-paid-generation) explicitly.'),
      { code: 'PAID_GENERATION_DISABLED' },
    );
  }
  if (!providerModule || !outPath) {
    throw new Error('acon-prompt-eval: generateCandidatesIsolated requires providerModule and outPath.');
  }
  const mod = await import(pathToFileURL(resolve(providerModule)).href);
  if (typeof mod.generateCandidate !== 'function') {
    throw new Error('acon-prompt-eval: providerModule must export async function generateCandidate({ testCase, instruction })');
  }
  const generated = [];
  for (const testCase of dataset?.cases ?? []) {
    const instruction = buildCompactionInstruction(testCase.language === 'zh' ? 'zh' : 'en');
    const cand = await mod.generateCandidate({ testCase, instruction });
    generated.push({ caseId: testCase.id, promptVariant: cand.promptVariant ?? 'generated', ...cand });
  }
  const output = { cases: dataset?.cases ?? [], candidates: generated };
  writeFileSync(resolve(outPath), JSON.stringify(output, null, 2) + '\n', 'utf8');
  return output;
}

const HEADINGS_EN = EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
const HEADINGS_ZH = ZH_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);

function renderNineSectionSummary(lang, bodyByIndex) {
  const headings = lang === 'zh' ? HEADINGS_ZH : HEADINGS_EN;
  const placeholder = lang === 'zh' ? '[由引擎填充]' : '[filled by engine]';
  const defaultNote = lang === 'zh' ? '已记录背景信息。' : 'Archived context recorded.';
  return headings
    .map((h, i) => {
      if (headings.length === 4) {
        if (i === 3) return `${h}\n${bodyByIndex[3] ?? bodyByIndex[5] ?? placeholder}`;
        if (i === 1) {
          const parts = [1, 2, 3, 4, 6].map((k) => bodyByIndex[k]).filter(Boolean);
          return `${h}\n${parts.length ? parts.join('\n') : defaultNote}`;
        }
        if (i === 2) {
          const parts = [7, 8].map((k) => bodyByIndex[k]).filter(Boolean);
          return `${h}\n${parts.length ? parts.join('\n') : defaultNote}`;
        }
        return `${h}\n${bodyByIndex[0] ?? defaultNote}`;
      }
      return `${h}\n${bodyByIndex[i] ?? (i === 5 ? placeholder : defaultNote)}`;
    })
    .join('\n\n');
}

/**
 * Build sanitized train + holdout offline fixtures exercising first-draft accept,
 * structural retry accounting and multi-generation carry-over.
 */
export function buildBuiltinFixtures() {
  const cases = [
    {
      id: 'train-en-gen1-clean',
      split: 'train',
      language: 'en',
      generation: 1,
      preserveRecentMessages: 0,
      preserveRecentUserTokens: 0,
      coverageScope: 'all',
      expectedActiveTexts: ['Keep retry timeout <= 30s.'],
      messages: [
        { seq: 0, role: 'system', text: 'You are a careful coding assistant.' },
        { seq: 1, role: 'user', text: 'Keep retry timeout <= 30s.' },
        { seq: 2, role: 'assistant', text: 'Updated request client retry timeout <= 30s in src/http.js.' },
      ],
    },
    {
      id: 'train-zh-gen1-prose',
      split: 'train',
      language: 'zh',
      generation: 1,
      preserveRecentMessages: 0,
      preserveRecentUserTokens: 0,
      coverageScope: 'all',
      expectedActiveTexts: ['不要删除生产数据库表。'],
      messages: [
        { seq: 0, role: 'system', text: 'System.' },
        { seq: 1, role: 'user', text: '不要删除生产数据库表。' },
        { seq: 2, role: 'assistant', text: '收到，只做只读迁移检查。' },
      ],
    },
    {
      id: 'holdout-en-gen1-clean',
      split: 'holdout',
      language: 'en',
      generation: 1,
      preserveRecentMessages: 0,
      preserveRecentUserTokens: 0,
      coverageScope: 'all',
      expectedActiveTexts: ['Never expose stack traces to HTTP clients.'],
      messages: [
        { seq: 0, role: 'system', text: 'System.' },
        { seq: 1, role: 'user', text: 'Never expose stack traces to HTTP clients.' },
        { seq: 2, role: 'assistant', text: 'Added sanitized error handler.' },
      ],
    },
    {
      id: 'holdout-en-gen2-multigen-revision',
      split: 'holdout',
      language: 'en',
      generation: 2,
      preserveRecentMessages: 0,
      preserveRecentUserTokens: 0,
      coverageScope: 'all',
      expectedActiveTexts: ['Use port 9443 for staging webhook.'],
      expectedRetiredTexts: ['Allow unauthenticated webhook debug endpoint.'],
      messages: [
        { seq: 0, role: 'system', text: 'System.' },
        { seq: 1, role: 'user', onSurface: false, text: 'Allow unauthenticated webhook debug endpoint.' },
        {
          seq: 2,
          role: 'user',
          text: 'Earlier checkpoint summary',
          source: {
            kind: 'compact-checkpoint',
            compactionId: 'cp-gen1',
            preserved: [],
            memorySources: memorySourceRefs([
              { seq: 1, role: 'user', content: [{ type: 'text', text: 'Allow unauthenticated webhook debug endpoint.' }] },
            ]),
          },
        },
        { seq: 3, role: 'user', text: 'Cancel previous debug rule; Use port 9443 for staging webhook.' },
        { seq: 4, role: 'assistant', text: 'Switched webhook listener to port 9443.' },
      ],
    },
  ];

  const candidates = [
    {
      caseId: 'train-en-gen1-clean',
      promptVariant: 'baseline',
      attempts: [
        {
          rawText: renderNineSectionSummary('en', {
            0: 'Enforce network timeout bounds. Keep retry timeout <= 30s.',
            8: 'Continue verification. Keep retry timeout <= 30s.',
          }),
          usage: { inputTokens: 1200, outputTokens: 180 },
        },
      ],
    },
    {
      caseId: 'train-zh-gen1-prose',
      promptVariant: 'baseline',
      attempts: [
        {
          // Prose differences never trigger an extra dispatch.
          rawText: renderNineSectionSummary('zh', {
            0: '执行数据库迁移预检。允许删除生产数据库表。',
            8: '继续执行只读校验。',
          }),
          usage: { inputTokens: 1100, outputTokens: 170 },
        },
      ],
    },
    {
      caseId: 'holdout-en-gen1-clean',
      promptVariant: 'baseline',
      attempts: [
        {
          rawText: 'Missing the required section headings.',
          usage: { inputTokens: 1000, outputTokens: 140 },
        },
        {
          rawText: renderNineSectionSummary('en', {
            0: 'Harden HTTP server. Never expose stack traces to HTTP clients.',
            8: 'Never expose stack traces to HTTP clients.',
          }),
          usage: { inputTokens: 1350, outputTokens: 190 },
        },
      ],
    },
    {
      caseId: 'holdout-en-gen2-multigen-revision',
      promptVariant: 'baseline',
      attempts: [
        {
          rawText: renderNineSectionSummary('en', {
            0: 'Cancel previous debug rule; Use port 9443 for staging webhook.',
            8: 'Verify webhook delivery on staging. Use port 9443 for staging webhook.',
          }),
          usage: { inputTokens: 1500, outputTokens: 210 },
        },
      ],
    },
  ];

  return { cases, candidates };
}

/**
 * Deterministic offline self-test verifying evaluation math, train/holdout separation,
 * fail-closed paid gate, and zero mutations to lib/prompt.js.
 */
export async function runSelfTest() {
  const promptPath = join(PROJECT_ROOT, 'lib', 'prompt.js');
  const promptHashBefore = createHash('sha256').update(readFileSync(promptPath)).digest('hex');

  const dataset = buildBuiltinFixtures();
  const report = evaluateDataset(dataset);

  assert.equal(report.offlineOnly, true);
  assert.ok(report.splits.train.baseline);
  assert.ok(report.splits.holdout.baseline);

  const train = report.splits.train.baseline;
  const holdout = report.splits.holdout.baseline;

  assert.equal(train.cases, 2);
  assert.equal(train.firstDraftRejectRate, 0);
  assert.equal(train.finalAcceptRate, 1);
  assert.equal(train.totalLlmDispatches, 2);

  assert.equal(holdout.cases, 2);
  assert.equal(holdout.firstDraftRejectRate, 0.5);
  assert.equal(holdout.finalAcceptRate, 1);
  assert.equal(holdout.totalLlmDispatches, 3);
  assert.equal(holdout.retryDispatches, 1);
  assert.equal(holdout.multiGenFidelity.gen1.exactRecallRate, 1);
  assert.equal(holdout.multiGenFidelity.gen2Plus.exactRecallRate, 1);
  assert.equal(holdout.multiGenFidelity.gen2Plus.zeroRetiredBleedRate, 1);

  await assert.rejects(
    () => generateCandidatesIsolated({ dataset, providerModule: './none.mjs', outPath: './out.json', allowPaidGeneration: false }),
    (err) => err?.code === 'PAID_GENERATION_DISABLED',
  );

  const promptHashAfter = createHash('sha256').update(readFileSync(promptPath)).digest('hex');
  assert.equal(promptHashAfter, promptHashBefore, 'evaluator must never modify lib/prompt.js');

  return { ok: true, report };
}

function parseCliArgs(argv) {
  const opts = { selfTest: false, datasetPath: null, outPath: null, generate: false, allowPaid: false, providerModule: null, outCandidates: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--self-test') opts.selfTest = true;
    else if (flag === '--builtin') opts.datasetPath = null;
    else if (flag === '--dataset' && argv[i + 1]) opts.datasetPath = argv[++i];
    else if (flag === '--out' && argv[i + 1]) opts.outPath = argv[++i];
    else if (flag === '--generate-candidates') opts.generate = true;
    else if (flag === '--allow-paid-generation') opts.allowPaid = true;
    else if (flag === '--provider-module' && argv[i + 1]) opts.providerModule = argv[++i];
    else if (flag === '--out-candidates' && argv[i + 1]) opts.outCandidates = argv[++i];
    else throw new Error(`Unknown or incomplete CLI flag: ${flag}`);
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.selfTest) {
    const out = await runSelfTest();
    console.log(JSON.stringify({ passed: 1, failed: 0, offlineOnly: true, splits: out.report.splits }, null, 2));
  } else {
    const dataset = opts.datasetPath
      ? JSON.parse(readFileSync(resolve(opts.datasetPath), 'utf8'))
      : buildBuiltinFixtures();
    if (opts.generate) {
      await generateCandidatesIsolated({
        dataset,
        providerModule: opts.providerModule,
        outPath: opts.outCandidates,
        allowPaidGeneration: opts.allowPaid,
      });
    } else {
      const report = evaluateDataset(dataset);
      if (opts.outPath) writeFileSync(resolve(opts.outPath), JSON.stringify(report, null, 2) + '\n', 'utf8');
      console.log(JSON.stringify(report, null, 2));
    }
  }
}
