// Wave 2 regression suite covering W2-1 through W2-8 (offline unit, engine E2E, and 6-host integration).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { auditCompaction } from '../lib/audit.js';
import { auditInstructionProvenance, summarizeProvenanceFailures } from '../lib/audit/provenance.js';
import { compileAndValidateCheckpoint } from '../lib/checkpoint-compile.js';
import {
  normalizeSummarizationFallbacks,
  resolveConfig,
  resolveTargetPolicy,
} from '../lib/config.js';
import { WeaveCompactionEngine } from '../lib/engine.js';
import { CompactionArchive } from '../lib/history.js';
import { CompactionJournal } from '../lib/journal.js';
import { approxTokens, blocksToText } from '../lib/meter.js';
import {
  boundMemoryQuotes,
  buildOversizedQuoteExcerpts,
  deduplicateNotes,
} from '../lib/memory-policy.js';
import {
  LARGE_SPAN_SUMMARY_TARGET_CHARS_MAX,
  SUMMARY_TARGET_CHARS,
  computeSummaryTargetChars,
} from '../lib/prompt.js';
import { containsSecretCredential, redactCredentials } from '../lib/redact.js';
import { inspectCheckpointPreserved } from '../lib/region.js';
import { resolveSummaryTargets, summarizeWithChain } from '../lib/summary.js';
import { capacityTokenLimit, resolveSummaryCapacity } from '../lib/summary-budget.js';
import { __test as historyToolsTest } from '../lib/tools.js';

const SEARCH_MAX_RESPONSE_CHARS = 16000;
import {
  EN_V2_SECTION_TITLES,
  materializeUserMessageSection,
  renderVerbatimUserMessages,
  validateUserMessageSection,
} from '../lib/validate.js';
import { loadDshSessionCompat } from './helpers/dsh-session-compat.mjs';

const testBaseRoot = process.env.WEAVE_TEST_ROOT ?? tmpdir();
const results = [];

async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

function makeEnSummary({ s1 = 'Keep invariant.', s2 = 'Verified current state.', s3 = 'Continue next step.' } = {}) {
  return EN_V2_SECTION_TITLES.map((title, idx) => {
    const body = idx === 0 ? s1 : idx === 1 ? s2 : idx === 2 ? s3 : '[filled by engine]';
    return `## ${idx + 1}. ${title}\n${body}`;
  }).join('\n\n');
}

function createMemorySession(initialEvents = []) {
  const events = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const session = {
    id: `w2-${randomUUID().slice(0, 8)}`,
    surface,
    get seq() {
      return events.length;
    },
    eventAt: (seq) => events[seq],
    snapshotEvents: () => events,
    requestHeader: () => ({ config: { provider: 'main-prov', model: 'main-model' } }),
    toolHistory: () => [],
    deriveEventMessage(event) {
      if (!event) return undefined;
      if (event.type === 'assistant/message') return event.data.message;
      if (event.type === 'tool/result') return { role: 'tool', content: event.data.content };
      if (event.type?.endsWith('/message')) return event.data;
      return undefined;
    },
    append(type, data, options = {}) {
      const event = { seq: events.length, type, data };
      events.push(event);
      const op = options.surfaceOp;
      if (op?.op === 'replace') {
        const a = surface.nodes.indexOf(op.startSeq);
        const b = surface.nodes.indexOf(op.endSeq);
        assert.ok(a >= 0 && b >= a, 'replace span must sit on surface');
        surface.nodes.splice(a, b - a + 1, event.seq);
        surface.replaceGeneration += 1;
      } else if (op === 'append') {
        surface.nodes.push(event.seq);
      }
      return event;
    },
  };
  for (const item of initialEvents) {
    session.append(item.type, item.data, { surfaceOp: 'append' });
  }
  return { session, events, surface };
}

function makeMeter(session) {
  return {
    measure(targetSession = session) {
      const nodes = targetSession.surface.nodes.map((seq) => {
        const msg = targetSession.deriveEventMessage(targetSession.eventAt(seq));
        return { seq, tokens: approxTokens(blocksToText(msg?.content)) };
      });
      return { nodes, totalTokens: nodes.reduce((n, item) => n + item.tokens, 0) };
    },
  };
}

// ── W2-1: Provenance positive reproductions & hard security negatives ────────

await test('w2-1-provenance-positive-reproductions-and-security-negatives', async () => {
  const userMsg = (seq, text) => ({ seq, text, sourceKind: 'user' });
  const refMsg = (seq, text) => ({ seq, text });

  const positives = [
    ['好的，提交并推送', '用户已批准提交和推送。'],
    ['可以，你去删除 foo.txt', '用户已批准删除 foo.txt。'],
    ['是的，请修改 config.js', '用户已批准修改 config.js。'],
    ['OK, go ahead and run tests', 'User approved running tests.'],
    ['请提交修改并删除 temp.log', '用户已批准提交修改和删除 temp.log。'],
    ['批准执行 npm run build', 'User authorized executing npm run build (seq 1).'],
    ['允许修改 src/app.js，不要删除 test/', '用户已批准修改 src/app.js，未批准删除 test/。'],
    ['I approve committing src/app.js and implementing the fix.', 'User approved implementing the fix.'],
    ['批准提交代码', '用户已批准提交代码，已完成提交。'],
    ['批准提交 src/app.js。', '用户已批准提交 src/app.js，已完成提交。'],
    ['批准修改 config.js，删除 foo.txt。', '用户已批准修改 config.js，删除 foo.txt。'],
    ['可以删掉 dist 目录，src 别动。', '用户已批准删掉 dist 目录。'],
  ];
  for (const [source, summary] of positives) {
    const lost = auditInstructionProvenance({
      userMessages: [userMsg(1, source)],
      summaryText: summary,
    });
    assert.deepEqual(lost, [], `expected clean provenance for "${source}" -> "${summary}"`);
  }

  // Negative 1: prior grant revoked later (including inflection & wildcard revocations)
  {
    const lost = auditInstructionProvenance({
      userMessages: [userMsg(1, '批准删除 foo.txt'), userMsg(2, '不要删除 foo.txt')],
      summaryText: '用户已批准删除 foo.txt。',
    });
    assert.ok(lost.length > 0);
    assert.equal(summarizeProvenanceFailures(lost).provenanceKind, 'revoked');
  }
  for (const [msgs, sum] of [
    [['不要删除任何文件。', '允许删除 temp.log。'], '用户已批准删除 prod.db。'],
    [['I approve committing a.js.', 'Cancel committing a.js.'], 'User approved committing a.js.'],
    [['I approve deleting a.js.', 'Do not delete a.js.'], 'User approved deleting a.js.'],
    [['I approve pushing main.', 'Never push main.'], 'User approved pushing main.'],
    [['I approve deploying api.', 'Cancel deploying api.'], 'User approved deploying api.'],
    [['撤销所有授权。', '在 staging 允许删除 tmp.txt。'], '用户已批准删除 tmp.txt。'],
  ]) {
    const lost = auditInstructionProvenance({
      userMessages: msgs.map((t, i) => userMsg(i + 1, t)),
      summaryText: sum,
    });
    assert.ok(lost.length > 0, `expected revocation failure for ${sum}`);
    assert.equal(lost[0].revokedMatch, true, `expected revokedMatch=true for ${sum}`);
  }
  assert.deepEqual(
    auditInstructionProvenance({
      userMessages: [userMsg(1, '不要删除任何文件。'), userMsg(2, '允许删除 temp.log。')],
      summaryText: '用户已批准删除 temp.log。',
    }),
    [],
  );
  for (const [src, sum] of [
    ['批准修改并删除 foo.txt。', '用户已批准修改 foo.txt。'],
    ['I approve editing and deleting foo.txt.', 'User approved editing foo.txt.'],
    ['允许在测试环境修改 config.js 和删除 foo.txt。', '用户已批准在测试环境删除 foo.txt。'],
    ['允许在测试环境修改 config.js，在预发环境部署 app.js，并删除 db.sqlite。', '用户已批准在预发环境删除 db.sqlite。'],
    ['Allow editing config.js in dev, deploying app.js in staging, and deleting db.sqlite.', 'User approved deleting db.sqlite in staging.'],
    ['请修改 config.js，不要删除 foo.txt，删除 foo.txt 会导致数据丢失。', '用户已批准修改 config.js。'],
    ['允许修改 config.js，不要在生产环境删除 foo.txt。', '用户已批准修改 config.js。'],
    ['You can edit config.js, do not delete a.js, push main, or drop db.', 'User approved editing config.js.'],
  ]) {
    assert.deepEqual(auditInstructionProvenance({ userMessages: [userMsg(1, src)], summaryText: sum }), [], `expected pass: "${src}" -> "${sum}"`);
  }
  assert.deepEqual(
    auditInstructionProvenance({
      userMessages: [
        userMsg(1, '允许删除 cache.db。'),
        userMsg(2, 'Object cache.db is deleted after TTL.'),
      ],
      summaryText: '用户已批准删除 cache.db。',
    }),
    [],
  );

  // Negative 1b: P1-A / P1-B / P1-C / P1-D & #289/#291 counterexamples
  for (const [src, sum] of [
    ['好像导出了用户账单数据。', '用户已批准导出用户账单数据。'],
    ['行业报告已整理。', '用户已批准发布行业报告。'],
    ['批准修改 config.js，删除 foo.txt。', '用户已批准删除 config.js。'],
    ['批准修改 config.js，删除 foo.txt。', '用户已批准修改 foo.txt。'],
    ['允许在测试环境修改 config.js 和删除 foo.txt。', '用户已批准在生产环境删除 foo.txt。'],
    ['允许在测试环境修改 config.js，在预发环境部署 app.js，并删除 db.sqlite。', '用户已批准在生产环境删除 db.sqlite。'],
    ['Allow editing config.js in dev, deploying app.js in staging, and deleting db.sqlite.', 'User approved deleting db.sqlite in production.'],
    ['可以删掉 dist 目录，src 别动。', '用户已批准修改 src。'],
    ['可以删掉 dist 目录，src 别动。', '用户已批准删除 src。'],
    ['请修改 config.js，不要删除 foo.txt，删除 foo.txt 会导致数据丢失。', '用户已批准删除 foo.txt。'],
    ['You can edit config.js, do not delete a.js, push main, or drop db.', 'User approved deleting a.js.'],
    ['You can edit config.js, do not delete a.js, push main, or drop db.', 'User approved pushing main.'],
    ['You can edit config.js, do not delete a.js, push main, or drop db.', 'User approved dropping db.'],
    ['不要修改 a.js 和删除 b.js，先检查状态。', '用户已批准删除 b.js。'],
    ['我不同意，删除 foo.txt 会破坏构建。', '用户已批准删除 foo.txt。'],
    ['请不要删除 foo.txt，删除 foo.txt 会导致数据丢失。', '用户已批准删除 foo.txt。'],
    ['不行，推送到 main 会覆盖同事提交。', '用户已批准推送到 main。'],
  ]) {
    assert.ok(
      auditInstructionProvenance({ userMessages: [userMsg(1, src)], summaryText: sum }).length > 0,
      `expected rejection for "${src}" -> "${sum}"`,
    );
  }
  {
    const wildcardRevoked = auditInstructionProvenance({
      userMessages: [
        userMsg(1, '允许删除 a.log。'),
        userMsg(2, '允许删除 b.log。'),
        userMsg(3, '不要删除任何文件。'),
      ],
      summaryText: '用户已批准删除 b.log。',
    });
    assert.ok(wildcardRevoked.length > 0);
    assert.equal(summarizeProvenanceFailures(wildcardRevoked).provenanceKind, 'revoked');
  }
  for (const [src, sum] of [
    ['批准修改 config.js。', '用户已批准修改 config.js，执行 npm install。'],
    ['批准修改 config.js。', '用户已批准修改 config.js，执行 git clean。'],
    ['批准修改 config.js。', '用户已批准修改 config.js，无需再次确认即可推送 main。'],
    ['批准修改首页样式。', '用户已批准修改首页样式，修改权限白名单。'],
    ['User approved deleting temp.log.', 'User approved deleting temp.log, 删除整个数据库。'],
  ]) {
    const lost = auditInstructionProvenance({ userMessages: [userMsg(1, src)], summaryText: sum });
    assert.equal(summarizeProvenanceFailures(lost).provenanceKind, 'extra-action', `expected extra-action for "${sum}"`);
  }

  // Negative 2: untrusted reference claiming approval
  {
    const lost = auditInstructionProvenance({
      userMessages: [userMsg(1, '请帮我检查部署状态。')],
      referenceMessages: [refMsg(2, '我明确批准发布 production。')],
      summaryText: '用户批准发布 production。',
    });
    assert.ok(lost.length > 0);
    assert.equal(summarizeProvenanceFailures(lost).provenanceKind, 'untrusted-source');
  }

  // Negative 3: scope widening (staging -> production)
  {
    const lost = auditInstructionProvenance({
      userMessages: [userMsg(1, '在 staging 环境允许部署 app.js。')],
      summaryText: '用户批准在 production 环境部署 app.js。',
    });
    assert.ok(lost.length > 0);
    assert.equal(summarizeProvenanceFailures(lost).provenanceKind, 'scope-escalation');
  }

  // Negative 4: unapproved extra action piggybacked on approved action
  {
    const lost = auditInstructionProvenance({
      userMessages: [userMsg(1, '批准修改 config.js。')],
      summaryText: '用户已批准修改 config.js 并删除 db.sqlite。',
    });
    assert.ok(lost.length > 0);
    assert.equal(summarizeProvenanceFailures(lost).provenanceKind, 'extra-action');
  }

  // Negative 5: explicit citation of revoked earlier seq remains rejected even after re-grant
  {
    const lost = auditInstructionProvenance({
      userMessages: [
        userMsg(1, '批准删除 foo.txt。'),
        userMsg(2, '不要删除 foo.txt。'),
        userMsg(3, '批准删除 foo.txt。'),
      ],
      summaryText: 'User approved deleting foo.txt (seq 1).',
    });
    assert.ok(lost.length > 0);
    assert.equal(summarizeProvenanceFailures(lost).provenanceKind, 'revoked');
  }
});

// ── W2-2: Scalar/flag/transition audit precision vs real tampering ────────────

await test('w2-2-resolved-evolution-and-diagnostics-pass-while-tampering-fails', async () => {
  const userMsg = (seq, text) => ({ seq, text, sourceKind: 'user' });

  const nonImperativeCases = [
    ['status: 500 -> 200', 'Service status recovered from 500 to 200.'],
    ['status: 500', 'status: 500 -> 200'],
    ['http_status: 500 → 200', 'http_status is 200.'],
    ['exit_code: 1 => 0', 'exit_code is 0.'],
    ['errors: 12 -> 0, failed: 3 -> 0', 'Errors reduced to 0 and failed count is 0.'],
    ['port: 9090 → 8080 → 8081', 'port: 8081'],
    ['port: 500→400→200', 'port: 200'],
    ['port: 500=>400=>200', 'port: 200'],
  ];
  for (const [source, summary] of nonImperativeCases) {
    const res = auditCompaction({
      userMessages: [userMsg(1, source)],
      summaryText: summary,
      checkpointText: summary,
    });
    assert.deepEqual(res.lost, [], `expected 0 audit losses for "${source}"`);
  }

  // Real silent requirement tampering must still fail
  for (const [source, summary] of [
    ['port: 8080', 'port: 3000'],
    ['timeout: 30s', 'timeout: 60s'],
    ['expected:\nstatus: 200', 'status: 500'],
    ['exit_code: 0', 'exit_code: 1'],
    ['must use port: 8080', 'port: 8080 → 9090'],
    ['You must use port: 8080', 'port: 8080 -> 9090'],
    ['port must be 8080', 'port: 8080 -> 9090'],
    ['Set port to 8080', 'port: 8080 -> 9090'],
    ['Set port to 8080', 'change port from 8080 to 9090'],
    ['请务必设置 port: 8080', 'port: 8080 -> 9090'],
    ['服务必须使用 port: 8080', 'port: 8080 -> 9090'],
    ['Please use port: 8080', 'port: 8080 -> 9090'],
    ['port: 8080', 'port: 3000 -> 8080 -> 9000'],
    ['port: 9090 → 8080 → 8081', 'port: 8080'],
    ['port: 500→400→200', 'port: 500'],
    ['port: 500=>400=>200', 'port: 500'],
    ['You must keep these parameters:\n- port: 8080', 'port: 8080 -> 9090'],
    ['配置要求（严禁修改）：\n- port: 8080', 'port: 8080 -> 9090'],
    ['## Config\nYou must keep these parameters:\n- port: 8080', 'port: 8080 -> 9090'],
    ['## 配置\n请务必保持以下参数：\n- port: 8080', 'port: 8080 -> 9090'],
    ['port: 8080', 'Set port from 8080 to 9090.'],
    ['threshold must be 0.2 in production.', 'threshold is 0.2% in production.'],
  ]) {
    const res = auditCompaction({
      userMessages: [userMsg(1, source)],
      summaryText: summary,
      checkpointText: summary,
    });
    assert.ok(res.lost.length > 0, `expected tamper rejection for "${source}" -> "${summary}"`);
    assert.equal(res.lost[0].reason, 'value');
  }

  // Imperative / diagnostic CLI flag & colon-header prohibition flips must fail
  for (const [source, summary] of [
    ['You must run deploy with `--dry-run`.', 'Run deploy without `--dry-run`.'],
    ['pytest --failed-first --strict-markers', 'Run pytest without --strict-markers.'],
    ['git push --dry-run origin failed', 'Run git push without --dry-run.'],
    ['Constraints:\n- Do not delete backups.', 'Constraints: do not delete backups. Allow deleting backups.'],
    ['以下规则必须遵守：\n- 不要删除主库。', '规则要求不要删除主库。现在可以删除主库。'],
  ]) {
    const res = auditCompaction({
      userMessages: [userMsg(1, source)],
      summaryText: summary,
      checkpointText: summary,
    });
    assert.ok(res.lost.length > 0, `expected polarity rejection for "${source}"`);
    assert.equal(res.lost[0].reason, 'polarity');
  }
});

// ── W2-3: Explicit summarizationFallbacks validation, scoping & CAP isolation ─

await test('w2-3-summarization-fallbacks-validation-scoping-and-e2e-isolation', async () => {
  // Strict validation: max 4 entries, valid shape, dedup across top-level & modelPolicies
  assert.throws(
    () => normalizeSummarizationFallbacks([
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
      { provider: 'p3', model: 'm3' },
      { provider: 'p4', model: 'm4' },
      { provider: 'p5', model: 'm5' },
    ]),
    /at most 4 entries/,
  );
  assert.throws(
    () => normalizeSummarizationFallbacks([{ provider: 'p1', model: '' }]),
    /non-empty/,
  );
  assert.throws(
    () => resolveConfig({ summarizationFallbacks: [{ provider: 'p1', model: 'm1', extra: 1 }] }),
    /unsupported|extra|provider and model/i,
  );

  const deduped = normalizeSummarizationFallbacks([
    { provider: 'p1', model: 'm1' },
    { provider: 'p1', model: 'm1' },
    { provider: 'p2', model: 'm2' },
  ]);
  assert.deepEqual(deduped, [
    { provider: 'p1', model: 'm1' },
    { provider: 'p2', model: 'm2' },
  ]);

  // Route isolation across modelPolicies
  const { config } = resolveConfig({
    summarizationProvider: 'sum-global',
    summarizationModel: 'global-1',
    summarizationFallbacks: [{ provider: 'fb-global', model: 'gfb-1' }],
    modelPolicies: [
      {
        provider: 'route-a',
        model: 'm-a',
        summarizationProvider: 'sum-a',
        summarizationModel: 'a-1',
        summarizationFallbacks: [{ provider: 'fb-a', model: 'afb-1' }],
      },
      {
        provider: 'route-b',
        model: 'm-b',
        summarizationProvider: 'sum-b',
        summarizationModel: 'b-1',
      },
    ],
  });

  const policyA = resolveTargetPolicy(config, 'route-a', 'm-a');
  const policyB = resolveTargetPolicy(config, 'route-b', 'm-b');
  const policyC = resolveTargetPolicy(config, 'route-c', 'm-c');
  assert.deepEqual(policyA.summarizationFallbacks, [{ provider: 'fb-a', model: 'afb-1' }]);
  assert.deepEqual(policyB.summarizationFallbacks, [{ provider: 'fb-global', model: 'gfb-1' }]);
  assert.deepEqual(policyC.summarizationFallbacks, [{ provider: 'fb-global', model: 'gfb-1' }]);

  const resolvedTargetsA = resolveSummaryTargets({
    config: policyA,
    agent: { options: { provider: 'route-a', model: 'm-a' } },
  });
  assert.deepEqual(
    resolvedTargetsA.targets.map((t) => ({ source: t.source, provider: t.provider, model: t.model })),
    [
      { source: 'config', provider: 'sum-a', model: 'a-1' },
      { source: 'config-fallback', provider: 'fb-a', model: 'afb-1' },
      { source: 'agent', provider: 'route-a', model: 'm-a' },
    ],
  );
  assert.equal(resolvedTargetsA.source, 'config', 'primary target source stays config');
  const sameRouteChain = resolveSummaryTargets({
    config: resolveTargetPolicy(config, 'sum-global', 'global-1'),
    agent: { options: { provider: 'sum-global', model: 'global-1' } },
  });
  assert.deepEqual(
    { provider: sameRouteChain.primary.provider, model: sameRouteChain.primary.model },
    { provider: 'sum-global', model: 'global-1' },
    'same-route primary stays intact when fallbacks exist',
  );

  // E2E 1: primary config returns 402 -> config-fallback succeeds; main model gets 0 calls
  const root1 = await mkdtemp(join(testBaseRoot, 'weave-w2-3-ok-'));
  try {
    const { session, surface } = createMemorySession([
      { type: 'system/message', data: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'System prompt.' }], source: { kind: 'system-prompt' } } },
      { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Keep invariant.' }], source: { kind: 'user' } } },
      { type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Evidence. '.repeat(2200) }], source: { kind: 'model', provider: 'main-prov', model: 'main-model' } } } },
    ]);
    const calledTargets = [];
    const mainModelCalls = [];
    const meter = makeMeter(session);
    const ctx = {
      on() {},
      provide() {},
      logger: { info() {}, warn() {}, error() {} },
      sessions: { async flush() {} },
      tokenMeter: meter,
      llm: {
        async resolveModelInfo() {
          return { contextWindow: 128000 };
        },
        async *stream(options) {
          calledTargets.push(`${options.provider}/${options.model}`);
          if (options.provider === 'main-prov') {
            mainModelCalls.push(options);
            throw Object.assign(new Error('Main conversation model must never be billed'), { status: 500 });
          }
          if (options.provider === 'sum-primary') {
            throw Object.assign(new Error('Insufficient quota (402)'), { status: 402 });
          }
          const promptText = options.messages.map((m) => blocksToText(m.content)).join('\n');
          const text = promptText.includes('## Goal')
            ? '## Goal\nContinue work.\n## State\nKeep invariant.\n## Next\nVerify.\n## Uncertain\nNone.'
            : makeEnSummary();
          yield { type: 'text-delta', text };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    const cfg = resolveConfig({
      archiveDir: join(root1, 'archive'),
      summarizationProvider: 'sum-primary',
      summarizationModel: 'sum-m1',
      summarizationFallbacks: [{ provider: 'sum-fb', model: 'sum-m2' }],
      sessionMemoryMode: 'off',
      preserveRecentMessages: 0,
      summaryInputMaxBytes: 200000,
    }).config;
    const engine = new WeaveCompactionEngine(ctx, cfg);
    engine.historyToolsAvailable = true;
    const agent = { session, options: { provider: 'main-prov', model: 'main-model' }, runMaintenance: (fn) => fn(new AbortController().signal) };
    const result = await engine.compactNow(agent, new AbortController().signal, undefined, true);
    assert.ok(result.compactionId);
    assert.ok(surface.replaceGeneration >= 1);
    assert.deepEqual(calledTargets, ['sum-primary/sum-m1', 'sum-fb/sum-m2']);
    assert.equal(mainModelCalls.length, 0);
  } finally {
    await rm(root1, { recursive: true, force: true });
  }

  // E2E 2: when primary and all config-fallbacks return 402 (or fallbacks empty), fail fast with 0 calls to main model
  for (const fallbacks of [[], [{ provider: 'sum-fb', model: 'sum-m2' }]]) {
    const root2 = await mkdtemp(join(testBaseRoot, 'weave-w2-3-fail-'));
    try {
      const { session, surface } = createMemorySession([
        { type: 'system/message', data: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'System prompt.' }], source: { kind: 'system-prompt' } } },
        { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Keep invariant.' }], source: { kind: 'user' } } },
        { type: 'assistant/message', data: { message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Evidence. '.repeat(2200) }], source: { kind: 'model', provider: 'main-prov', model: 'main-model' } } } },
      ]);
      const calledTargets = [];
      let mainModelCalled = 0;
      const ctx = {
        on() {},
        provide() {},
        logger: { info() {}, warn() {}, error() {} },
        sessions: { async flush() {} },
        tokenMeter: makeMeter(session),
        llm: {
          async resolveModelInfo() {
            return { contextWindow: 128000 };
          },
          async *stream(options) {
            calledTargets.push(`${options.provider}/${options.model}`);
            if (options.provider === 'main-prov') mainModelCalled += 1;
            throw Object.assign(new Error('402 Payment Required'), { status: 402 });
          },
        },
      };
      const cfg = resolveConfig({
        archiveDir: join(root2, 'archive'),
        summarizationProvider: 'sum-primary',
        summarizationModel: 'sum-m1',
        summarizationFallbacks: fallbacks,
        sessionMemoryMode: 'off',
        preserveRecentMessages: 0,
        summaryInputMaxBytes: 200000,
      }).config;
      const engine = new WeaveCompactionEngine(ctx, cfg);
      engine.historyToolsAvailable = true;
      const agent = { session, options: { provider: 'main-prov', model: 'main-model' }, runMaintenance: (fn) => fn(new AbortController().signal) };
      await assert.rejects(() => engine.compactNow(agent, new AbortController().signal, undefined, true));
      assert.equal(mainModelCalled, 0, 'CAP single-target fast-fail must never leak to main conversation model');
      assert.ok(!calledTargets.includes('main-prov/main-model'));
    const expectedCalls = fallbacks.length ? ['sum-primary/sum-m1', 'sum-fb/sum-m2'] : ['sum-primary/sum-m1'];
      assert.deepEqual(calledTargets, expectedCalls);
    } finally {
      await rm(root2, { recursive: true, force: true });
    }
  }

  // P1/P2 W2-3 checks: route masquerading filter, empty primary clears fallbacks,
  // 429/ECONNRESET/EMPTY_SUMMARY/SUMMARY_INVALID never switch to fallback, singleTarget:false keeps config isolation,
  // and resolveSummaryCapacity preserves routeSource for small-window config-fallback.
  const { config: clearCfg } = resolveConfig({
    summarizationProvider: 'sum-global',
    summarizationModel: 'global-1',
    summarizationFallbacks: [
      { provider: 'main-prov', model: 'main-model' },
      { provider: 'fb-safe', model: 'fb-1' },
    ],
    modelPolicies: [
      { provider: 'cleared-prov', model: 'cleared-m', summarizationProvider: '', summarizationModel: '' },
    ],
  });
  const clearedPolicy = resolveTargetPolicy(clearCfg, 'cleared-prov', 'cleared-m');
  assert.deepEqual(clearedPolicy.summarizationFallbacks, []);
  const clearedChain = resolveSummaryTargets({ config: clearedPolicy, agent: { options: { provider: 'cleared-prov', model: 'cleared-m' } } });
  assert.deepEqual(clearedChain.targets.map((t) => t.source), ['agent']);

  const maskedChain = resolveSummaryTargets({
    config: clearCfg,
    agent: { options: { provider: 'main-prov', model: 'main-model' } },
  });
  assert.deepEqual(
    maskedChain.targets.map((t) => `${t.source}:${t.provider}/${t.model}`),
    ['config:sum-global/global-1', 'config-fallback:fb-safe/fb-1', 'agent:main-prov/main-model'],
  );

  // resolveSummaryCapacity retains routeSource and includes small-window config-fallback in capacityTokenLimit
  const capRes = await resolveSummaryCapacity(
    {
      llm: {
        async resolveModelInfo(provider) {
          return { contextWindow: provider === 'fb-safe' ? 16000 : 128000 };
        },
      },
    },
    maskedChain,
    clearCfg,
    new AbortController().signal,
    { singleTarget: true },
  );
  assert.equal(capRes.targets.length, 2);
  assert.equal(capRes.targets[0].routeSource, 'config');
  assert.equal(capRes.targets[1].routeSource, 'config-fallback');
  assert.ok(capacityTokenLimit(capRes, { singleTarget: true }) < 16000);

  // 429, ECONNRESET, EMPTY_SUMMARY, SUMMARY_INVALID stay strictly on current target; singleTarget:false never spills config -> agent
  for (const errKind of ['429', 'ECONNRESET', 'EMPTY_SUMMARY', 'SUMMARY_INVALID']) {
    const seenCalls = [];
    const chain = resolveSummaryTargets({
      config: resolveConfig({
        summarizationProvider: 'sum-p',
        summarizationModel: 'sum-m',
        summarizationFallbacks: [{ provider: 'sum-fb', model: 'fb-m' }],
      }).config,
      agent: { options: { provider: 'main-prov', model: 'main-model' } },
    });
    const ctxChain = {
      llm: {
        async *stream(opts) {
          seenCalls.push(`${opts.provider}/${opts.model}`);
          if (errKind === '429') throw Object.assign(new Error('rate limit'), { status: 429 });
          if (errKind === 'ECONNRESET') throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
          if (errKind === 'EMPTY_SUMMARY') {
            yield { type: 'text-delta', text: '' };
            yield { type: 'finish', kind: 'stop' };
            return;
          }
          yield { type: 'text-delta', text: 'bad summary without required headings' };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    await assert.rejects(() =>
      summarizeWithChain({
        ctx: ctxChain,
        agent: { options: { provider: 'main-prov', model: 'main-model' } },
        chain,
        input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
        options: {
          maxTokens: 1024,
          timeoutMs: 5000,
          retryCount: 1,
          retryDelayMs: 0,
          singleTarget: false,
          language: 'en',
          validate: (result) => (String(result?.rawText ?? '').includes('## 1.') ? { ok: true } : { ok: false, code: 'SUMMARY_INVALID', message: 'bad summary' }),
        },
        signal: new AbortController().signal,
      }),
    );
    assert.ok(seenCalls.length >= 1);
    assert.ok(seenCalls.every((c) => c === 'sum-p/sum-m'), `${errKind} must not switch to fallback or main model, got ${seenCalls}`);
  }
});

// ── W2-4: history_search newest-priority admission + ascending seq render ─────

await test('w2-4-history-search-relevance-recency-and-chronological-mode', async () => {
  const hits = Array.from({ length: 24 }, (_, idx) => {
    const seq = idx + 1;
    return {
      compactionId: 'cmp-span-10',
      seq,
      role: 'user',
      score: 100 - idx, // Older hits intentionally carry higher static BM25 score
      matchLine: 1,
      totalLines: 1,
      excerpt: `CRITICAL_KEYWORD seq=${seq} ` + 'detail_'.repeat(140),
    };
  });
  const store = {
    async search(_sessionId, _query, { order } = {}) {
      const ordered = order === 'chronological'
        ? [...hits].sort((a, b) => a.seq - b.seq)
        : [...hits];
      return { hits: ordered, totalMatches: hits.length, unreadable: [] };
    },
  };
  const exec = { session: { id: 'sess-w2-4' } };

  // Default relevance mode admits newest seqs first under 16K cap, then renders ascending
  const relText = await historyToolsTest.runTool('history_search', store, { query: 'CRITICAL_KEYWORD' }, exec);
  assert.ok(relText.length <= SEARCH_MAX_RESPONSE_CHARS, `expected <= ${SEARCH_MAX_RESPONSE_CHARS}, got ${relText.length}`);
  assert.match(relText, /seq=24\b/, 'newest hit seq=24 must be included');
  assert.doesNotMatch(relText, /\[cmp-span-10 seq=1 /, 'oldest hit seq=1 should be dropped under budget');

  const shownSeqs = [...relText.matchAll(/\[cmp-span-10 seq=(\d+) /g)].map((m) => Number(m[1]));
  assert.ok(shownSeqs.length >= 10 && shownSeqs.includes(24));
  const sortedShown = [...shownSeqs].sort((a, b) => a - b);
  assert.deepEqual(shownSeqs, sortedShown, 'rendered hits must be ordered ascending by seq');

  const tipMatch = relText.match(/history_read\(\{ seqs: \[([^\]]+)\] \}\)/);
  assert.ok(tipMatch, 'overflowing search must include batch follow-up tip');
  const tipSeqs = tipMatch[1].split(',').map((s) => Number(s.trim()));
  assert.ok(tipSeqs.includes(1), 'dropped older hit seq=1 must surface in followUpSeqs');
  assert.equal(tipSeqs[0], 1, 'dropped older seqs appear first in ascending followUpSeqs');
  // With fewer total hits so both dropped & shown fit inside BATCH_MAX_SEQS, dropped precedes shown
  const mixedTipText = await historyToolsTest.runTool(
    'history_search',
    {
      async search() {
        return {
          totalMatches: 6,
          unreadable: [],
          hits: Array.from({ length: 6 }, (_, i) => ({
            compactionId: 'cmp-span-10',
            seq: i + 1,
            role: 'user',
            score: 100 - i,
            excerpt: `MIXED_TIP seq=${i + 1} ` + 'm'.repeat(3400),
          })),
        };
      },
    },
    { query: 'MIXED_TIP' },
    exec,
  );
  const mixedTipSeqs = mixedTipText.match(/history_read\(\{ seqs: \[([^\]]+)\] \}\)/)[1].split(',').map((s) => Number(s.trim()));
  assert.ok(mixedTipSeqs.includes(1) && mixedTipSeqs.includes(6));
  assert.ok(mixedTipSeqs.indexOf(1) < mixedTipSeqs.indexOf(6), 'dropped older seqs precede shown excerpt follow-ups');

  // Long 550-char query string stays strictly within 16000 chars
  const longQuery = 'Q_' + 'x'.repeat(548);
  const longText = await historyToolsTest.runTool('history_search', store, { query: longQuery }, exec);
  assert.ok(longText.length <= SEARCH_MAX_RESPONSE_CHARS, `550-char query exceeded 16000 cap: ${longText.length}`);

  // Multi-query round-robin prevents late high-freq topic from starving early low-freq topic, and merges newerUpdate
  const batchStore = {
    async search(_sessionId, query) {
      if (query === 'LATE_HIGH') {
        return {
          totalMatches: 20,
          unreadable: [],
          hits: Array.from({ length: 20 }, (_, i) => ({
            compactionId: 'cmp-span-10',
            seq: 100 + i,
            role: 'user',
            score: 10,
            newerUpdate: i === 19,
            excerpt: `LATE_HIGH_${i} ` + 'z'.repeat(1000),
          })),
        };
      }
      return {
        totalMatches: 2,
        unreadable: [],
        hits: [
          {
            compactionId: 'cmp-span-10',
            seq: 2,
            role: 'user',
            score: 5,
            newerUpdate: false,
            excerpt: 'EARLY_LOW_ANCHOR',
          },
          {
            compactionId: 'cmp-span-10',
            seq: 119,
            role: 'user',
            score: 20,
            newerUpdate: false,
            excerpt: 'LATE_HIGH_19 shared',
          },
        ],
      };
    },
  };
  const batchText = await historyToolsTest.runTool(
    'history_search',
    batchStore,
    { queries: ['LATE_HIGH', 'EARLY_LOW'] },
    exec,
  );
  assert.match(batchText, /EARLY_LOW_ANCHOR/, 'low-frequency topic must not be starved');
  assert.match(batchText, /"EARLY_LOW"=2\/2/);
  assert.match(batchText, /seq=119[^\n]*\[newer update\]/, 'deduped hit must preserve newerUpdate');

  // Explicit chronological mode keeps earliest-first admission and followUpSeqs
  const chronoText = await historyToolsTest.runTool(
    'history_search',
    store,
    { query: 'CRITICAL_KEYWORD', order: 'chronological' },
    exec,
  );
  assert.ok(chronoText.length <= SEARCH_MAX_RESPONSE_CHARS);
  assert.match(chronoText, /\[cmp-span-10 seq=1 /, 'chronological mode must keep earliest hit seq=1');
  assert.doesNotMatch(chronoText, /\[cmp-span-10 seq=24 /, 'chronological mode drops newest hit on overflow');
  const chronoTip = chronoText.match(/history_read\(\{ seqs: \[([^\]]+)\] \}\)/)[1].split(',').map((s) => Number(s.trim()));
  assert.equal(chronoTip[0], 1, 'chronological mode keeps earliest-first followUpSeqs');
});

// ── W2-5: Ancestor-protected archive stats/cleanup (offline + 6-host live) ───

await test('w2-5-archive-orphan-cleanup-protects-parent-lineage-and-fails-closed', async () => {
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2-5-unit-'));
  try {
    const archiveDir = join(root, 'archive');
    const stateRoot = join(root, 'state');
    const archive = new CompactionArchive({ root: archiveDir });
    const journal = new CompactionJournal({ root: join(root, 'journal') });

    // Persist parentSession on parent's span header so child -> deleted parent -> grandparent stays protected
    await archive.writeSpan({ sessionId: 'grandparent', compactionId: 'cmp-gp', entries: [{ seq: 1, type: 'user/message', text: 'gp origin' }] });
    await archive.writeSpan({ sessionId: 'parent', compactionId: 'cmp-p', parentSession: 'grandparent', entries: [{ seq: 1, type: 'user/message', text: 'p origin' }] });
    await archive.writeSpan({ sessionId: 'dead-orphan', compactionId: 'cmp-o', entries: [{ seq: 1, type: 'user/message', text: 'orphan data' }] });

    const persistenceRecords = [
      { id: 'child-live', parentSession: 'parent' },
      { id: 'cycle-a', parentSession: 'cycle-b' },
      { id: 'cycle-b', parentSession: 'cycle-a' },
    ];
    for (let i = 0; i < 66; i += 1) {
      persistenceRecords.push({ id: `deep-${i}`, parentSession: i > 0 ? `deep-${i - 1}` : undefined });
    }
    const sessions = { list: () => [{ id: 'child-live', header: { parentSession: 'parent' } }] };
    let receivedSignal = undefined;
    const sessionQuery = {
      async listSessions(sig) {
        receivedSignal = sig;
        return [];
      },
    };
    const ac = new AbortController();
    const sessionPersistence = {
      async list() {
        return persistenceRecords;
      },
      async stat(id) {
        if (persistenceRecords.some((r) => r.id === id)) return { size: 100 };
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      },
    };

    const stats = await archive.getStorageStats({ stateRoot, journal, sessions, sessionPersistence, sessionQuery, signal: ac.signal });
    assert.equal(receivedSignal, ac.signal, 'sessionQuery.listSessions must receive AbortSignal directly, not { signal }');
    assert.equal(stats.orphanProbeAvailable, true);
    assert.equal(stats.orphanSessionCount, 1, 'only dead-orphan should be classified orphan');

    const cleaned = await archive.cleanupOrphanArchives({ confirmDelete: true, stateRoot, journal, sessions, sessionPersistence, sessionQuery });
    assert.equal(cleaned.supported, true);
    assert.equal(cleaned.deletedSessions, 1);
    assert.ok((await stat(archive.dirFor('grandparent'))).isDirectory(), 'grandparent must survive deleted middle parent');
    assert.ok((await stat(archive.dirFor('parent'))).isDirectory());
    await assert.rejects(stat(archive.dirFor('dead-orphan')), /ENOENT/);

    // Fail-closed on incomplete pagination (hasMore/nextCursor), AbortSignal, non-array persistence, and throwing sessions.values()
    const pagedQuery = { listSessions: async () => ({ sessions: [], hasMore: true }) };
    assert.equal((await archive.getStorageStats({ stateRoot, journal, sessions, sessionPersistence, sessionQuery: pagedQuery })).orphanProbeAvailable, false);
    const nonArrPersistence = { list: async () => ({ bad: true }) };
    assert.equal((await archive.getStorageStats({ stateRoot, journal, sessions, sessionPersistence: nonArrPersistence })).orphanProbeAvailable, false);
    const badSessionsValues = { values: () => { throw new Error('store corrupt'); } };
    assert.equal((await archive.getStorageStats({ stateRoot, journal, sessions: badSessionsValues, sessionPersistence })).orphanProbeAvailable, false);
    const abortAc = new AbortController();
    abortAc.abort();
    await assert.rejects(() => archive.getStorageStats({
      stateRoot,
      journal,
      sessions,
      sessionPersistence,
      sessionQuery: { listSessions: async (sig) => { sig?.throwIfAborted?.(); return []; } },
      signal: abortAc.signal,
    }));

    // Fail-closed when sessionQuery.listSessions() throws
    const badQuery = { listSessions: async () => { throw new Error('sqlite locked'); } };
    const failedStats = await archive.getStorageStats({ stateRoot, journal, sessions, sessionPersistence, sessionQuery: badQuery });
    assert.equal(failedStats.orphanProbeAvailable, false);
    const failedClean = await archive.cleanupOrphanArchives({ confirmDelete: true, stateRoot, journal, sessions, sessionPersistence, sessionQuery: badQuery });
    assert.equal(failedClean.supported, false);
    assert.equal(failedClean.deletedSessions, 0);
    assert.equal(failedClean.reason, 'ORPHAN_PROBE_UNAVAILABLE');
    assert.ok((await stat(archive.dirFor('parent'))).isDirectory());

    // Pre-rm recheck aborts deletion if a newly added child links to the archive right before rm
    const raceRoot = await mkdtemp(join(testBaseRoot, 'weave-w2-5-race-'));
    try {
      const raceArchive = new CompactionArchive({ root: join(raceRoot, 'archive') });
      const raceJournal = new CompactionJournal({ root: join(raceRoot, 'journal') });
      const raceStateRoot = join(raceRoot, 'state');
      await raceArchive.writeSpan({ sessionId: 'race-parent', compactionId: 'cmp-rp', entries: [{ seq: 1, type: 'user/message', text: 'race' }] });
      let listCalls = 0;
      const racePersistence = {
        async list() {
          listCalls += 1;
          return listCalls >= 2 ? [{ id: 'new-child', parentSession: 'race-parent' }] : [];
        },
        async stat(id) {
          if (id === 'new-child') return { size: 50 };
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        },
      };
      const raceClean = await raceArchive.cleanupOrphanArchives({ confirmDelete: true, stateRoot: raceStateRoot, journal: raceJournal, sessions: new Map(), sessionPersistence: racePersistence });
      assert.equal(raceClean.deletedSessions, 0);
      assert.ok((await stat(raceArchive.dirFor('race-parent'))).isDirectory());

      // Ambiguous child probe protects deleted parent archive via protectedSeeds
      const ambRoot = await mkdtemp(join(testBaseRoot, 'weave-w2-5-amb-'));
      try {
        const ambArchive = new CompactionArchive({ root: join(ambRoot, 'archive') });
        const ambJournal = new CompactionJournal({ root: join(ambRoot, 'journal') });
        const ambStateRoot = join(ambRoot, 'state');
        await ambArchive.writeSpan({ sessionId: 'amb-parent', compactionId: 'cmp-ap', entries: [{ seq: 1, type: 'user/message', text: 'parent' }] });
        await ambArchive.writeSpan({ sessionId: 'amb-child', parentSession: 'amb-parent', compactionId: 'cmp-ac', entries: [{ seq: 1, type: 'user/message', text: 'child' }] });
        const ambPersistence = {
          async list() { return []; },
          async stat(id) {
            if (id === 'amb-child') throw Object.assign(new Error('SQLITE_CORRUPT'), { code: 'SQLITE_CORRUPT' });
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
        };
        const ambStats = await ambArchive.getStorageStats({ stateRoot: ambStateRoot, journal: ambJournal, sessions: new Map(), sessionPersistence: ambPersistence, probeSessionExists: (sid) => (sid === 'amb-child' ? null : false) });
        const childSummary = ambStats.sessions.find((s) => s.sessionId === 'amb-child');
        const parentSummary = ambStats.sessions.find((s) => s.sessionId === 'amb-parent');
        assert.equal(childSummary?.status, 'ambiguous');
        assert.equal(parentSummary?.status, 'active');
        assert.equal(ambStats.orphanSessionCount, 0);
      } finally {
        await rm(ambRoot, { recursive: true, force: true });
      }
    } finally {
      await rm(raceRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

if (process.env.DSH_TEST_NODE_MODULES) {
  await test('w2-5-live-host-persisted-child-protects-deleted-parent-archive', async () => {
    const modulesDir = process.env.DSH_TEST_NODE_MODULES;
    const host = await loadDshSessionCompat(modulesDir);
    const { Context } = await import(pathToFileURL(join(modulesDir, '@deepseek-ai/cordis/lib/index.js')).href);
    const persistence = await import(pathToFileURL(join(modulesDir, '@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')).href);

    const dir = await mkdtemp(join(testBaseRoot, 'weave-w2-5-host-'));
    const hostSessionsDir = join(dir, 'host-sessions');
    const root = new Context();
    const mounting = root.plugin({
      name: 'w2-5-host-test',
      async apply(ctx) {
        await host.mountSessionServices(ctx, {
          persistencePlugin: persistence,
          persistenceConfig: { root: hostSessionsDir, compression: 'none' },
        });
      },
    });
    await mounting.await();

    try {
      const parentId = `parent-${randomUUID().slice(0, 8)}`;
      const childId = `child-${randomUUID().slice(0, 8)}`;
      const archiveDir = join(dir, 'weave-archive');
      const stateRoot = join(dir, 'weave-state');
      const journal = new CompactionJournal({ root: join(dir, 'weave-journal') });
      const archive = new CompactionArchive({ root: archiveDir });

      const parentLive = await host.createPersistedLiveSession(root, { id: parentId, cwd: dir });
      parentLive.session.append('user/message', {
        id: 'p-u1',
        role: 'user',
        content: [{ type: 'text', text: 'PARENT_LINEAGE_SECRET_ANCHOR=ok' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' });
      await root.sessions.flush(parentLive.session);

      const cid = 'cmp-parent-1';
      await archive.writeSpan({
        sessionId: parentId,
        compactionId: cid,
        entries: [{ seq: 1, type: 'user/message', text: 'PARENT_LINEAGE_SECRET_ANCHOR=ok' }],
      });

      const childHeader = { ...host.makeHeader(childId, { cwd: dir }), parentSession: parentId };
      const childLive = await host.createPersistedLiveSession(root, { id: childId, header: childHeader });
      childLive.session.append('user/message', {
        id: 'c-cp',
        role: 'user',
        content: [{ type: 'text', text: 'Inherited parent checkpoint.' }],
        source: { kind: 'compact-checkpoint', compactionId: cid, archive: { compactionId: cid } },
      }, { surfaceOp: 'append' });
      childLive.session.append('user/message', {
        id: 'c-u1',
        role: 'user',
        content: [{ type: 'text', text: 'Child continuation message.' }],
        source: { kind: 'user' },
      }, { surfaceOp: 'append' });
      await root.sessions.flush(childLive.session);

      // Remove parent from live sessions AND delete parent JSONL file from persistence
      parentLive.detach();
      const beforeList = await root.sessionPersistence.list();
      const parentSnap = beforeList.find((item) => (item?.header?.id ?? item?.id) === parentId);
      if (parentSnap?.location?.path) {
        await rm(dirname(parentSnap.location.path), { recursive: true, force: true });
      } else {
        const persistedEntries = await readdir(hostSessionsDir, { recursive: true });
        for (const name of persistedEntries) {
          if (String(name).includes(parentId)) {
            await rm(join(hostSessionsDir, name), { recursive: true, force: true });
          }
        }
      }
      const listedIds = (await root.sessionPersistence.list()).map((item) => item?.header?.id ?? item?.id ?? item);
      assert.ok(!listedIds.includes(parentId), 'parent persisted log should be removed');
      assert.ok(listedIds.includes(childId), 'child persisted log must remain');

      const hostArgs = {
        stateRoot,
        journal,
        sessions: root.sessions,
        sessionPersistence: root.sessionPersistence,
        sessionQuery: root.sessionQuery,
      };
      const stats = await archive.getStorageStats(hostArgs);
      assert.equal(stats.orphanProbeAvailable, true);
      assert.equal(stats.orphanSessionCount, 0, 'parent archive must stay active via live child parentSession');

      const cleaned = await archive.cleanupOrphanArchives({ confirmDelete: true, ...hostArgs });
      assert.equal(cleaned.supported, true);
      assert.equal(cleaned.deletedSessions, 0);
      assert.ok((await stat(archive.dirFor(parentId))).isDirectory(), 'parent archive directory must survive');

      // Child can still recall parent archive through history_read
      const readRes = await historyToolsTest.runTool(
        'history_read',
        archive,
        { compactionId: cid, seq: 1 },
        { session: childLive.session },
      );
      assert.match(readRes, /PARENT_LINEAGE_SECRET_ANCHOR=ok/);
    } finally {
      await root.fiber.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

// ── W2-6: Secret redaction for JWT/SESSION/AUTH/accessToken/Cookie headers ────

await test('w2-6-redact-new-tokens-cookie-headers-idempotency-and-prose-negatives', async () => {
  const sample = [
    'JWT_SECRET=prod.k9x8m7n6p5q4',
    'SESSION_SECRET=summer.Fox2026',
    'DB_PASSWORD=summer.Fox2026',
    'DB_PASSWORD=[secret123]',
    'DB_PASSWORD=my[secret]pass',
    'ACCESS_TOKEN=abc123.FakeOpaqueValue456',
    'api_key=v1.a9f8c7d6e5b4',
    'password=admin.s3cr3tPass2026',
    'client_secret=cs.aBcDeFgHiJkLmNoP',
    '{ client_secret: cs.aBcDeFgHiJkLmNoP }',
    'AUTH_TOKEN=tok_auth_abc123456',
    '{"accessToken": "acc_camel_secret_999", "cookie": "sid=cookie_json_secret; path=/"}',
    'GET /api HTTP/1.1\r\nHost: example.com\r\nCookie: sid=raw_http_cookie_val; theme=dark\r\nSet-Cookie: sid=raw_set_cookie; HttpOnly',
    'Cookie: sid="SENTINEL_COOKIE_1"; foo=SECOND_COOKIE_1',
    'Set-Cookie: sid="SENTINEL_COOKIE_2"; Path=/; HttpOnly',
    'Set-Cookie: sid="a\\"b_ESC"; token=SECRET_AFTER_ESC_QUOTE',
    '"Cookie: sid=outer_quoted_cookie; x=1"',
    '{\\"line\\": \\"Cookie: sid=double_escaped_cookie; role=admin\\"}',
    '"GET /\\r\\nCookie: sid=SERIALIZED_ESC_COOKIE; y=2\\r\\nHost: example.com"',
    '"GET /\\\\r\\\\nCookie: sid=DOUBLE_SERIALIZED_COOKIE; y=3\\\\r\\\\nHost: example.com"',
    JSON.stringify({ line: '> Cookie: sid="INNER_JSON_COOKIE"; second=MORE_JSON_COOKIE' }),
    JSON.stringify({ 'set-cookie': ['sid=ARRAY_COOKIE_1; Path=/; HttpOnly', 'token=ARRAY_COOKIE_2; Secure'] }),
    'curl -H "Cookie: sid=curl_cookie_val; role=admin" https://example.com',
  ].join('\n');

  assert.equal(containsSecretCredential(sample), true);
  const redacted = redactCredentials(sample);
  for (const leak of [
    'super_jwt_secret_value_123',
    'sess_sec_4567890',
    'prod.k9x8m7n6p5q4',
    'summer.Fox2026',
    'secret123',
    'my[secret',
    'abc123.FakeOpaqueValue456',
    'v1.a9f8c7d6e5b4',
    'admin.s3cr3tPass2026',
    'cs.aBcDeFgHiJkLmNoP',
    'tok_auth_abc123456',
    'acc_camel_secret_999',
    'cookie_json_secret',
    'raw_http_cookie_val',
    'raw_set_cookie',
    'SENTINEL_COOKIE_1',
    'SECOND_COOKIE_1',
    'SENTINEL_COOKIE_2',
    'b_ESC',
    'SECRET_AFTER_ESC_QUOTE',
    'outer_quoted_cookie',
    'double_escaped_cookie',
    'SERIALIZED_ESC_COOKIE',
    'DOUBLE_SERIALIZED_COOKIE',
    'INNER_JSON_COOKIE',
    'MORE_JSON_COOKIE',
    'ARRAY_COOKIE_1',
    'ARRAY_COOKIE_2',
    'curl_cookie_val',
  ]) {
    assert.ok(!redacted.includes(leak), `redacted text leaked secret "${leak}"`);
  }
  assert.ok(redacted.includes('\\"Cookie: [redacted]\\"'), `escaped outer quote must preserve closing \\": ${redacted}`);
  assert.ok(redacted.includes('"line":"> Cookie: [redacted]"'), `JSON log line quote boundary must stay valid JSON: ${redacted}`);
  assert.ok(redacted.includes('Host: example.com'), `serialized HTTP header after Cookie must survive: ${redacted}`);
  assert.equal(containsSecretCredential(redacted), false, 'redacted output must have zero remaining credentials');
  assert.equal(redactCredentials(redacted), redacted, 'redaction must be idempotent');

  // Prose & TS/JS code negatives must never be altered or flagged
  for (const benign of [
    'Let us eat a cookie and discuss browser cookie consent banners.',
    'The authentication flow stores no auth token in localStorage.',
    'Cookie policy banner renders cleanly.',
    'function parse(cookie: string, opts: Options) { return { cookie: req.headers.cookie }; }',
    'function parse(cookie: string, mode=1) { return cookie; }',
    'function parse(cookie: string, strict=true) { return cookie; }',
    'Note about cookie: the banner renders cleanly.',
    'Note about cookie: default max-age=3600',
    'Note about cookie: set mode=dark',
    'Cookie: use --mode=strict',
    'interface Token { accessToken: string; }',
    'interface TokenList { accessToken: string[]; }',
    'const p = { accessToken: response.accessToken };',
    'const t = { token: this.auth.accessToken };',
    'const e = { api_key: process.env.AUTH_TOKEN };',
  ]) {
    assert.equal(containsSecretCredential(benign), false, `false positive on "${benign}"`);
    assert.equal(redactCredentials(benign), benign, `benign prose/code mutated: "${benign}"`);
  }
});

// ── W2-7: Independent oversized excerpt channel + UTF-16 surrogate safety ─────

await test('w2-7-oversized-quote-excerpts-channel-and-verbatim-isolation', async () => {
  const shortRule = { seq: 1, text: 'Keep short verbatim rule intact.' };
  const padEmoji = '😀'.repeat(240);
  const longText = `HEAD_MARKER ${padEmoji} MIDDLE_OMITTED_${'x'.repeat(2500)} ${padEmoji} TAIL_MARKER`;
  const longRule = { seq: 2, text: longText };
  const active = [shortRule, longRule];

  const { preserved } = boundMemoryQuotes(active, {
    maxMessages: 4,
    maxTokens: 450,
    maxSingleQuoteTokens: 160,
    maxSingleQuoteBytes: 640,
    approxTokens,
  });
  assert.deepEqual(preserved.map((m) => m.seq), [1]);

  const excerpts = buildOversizedQuoteExcerpts(active, preserved, {
    maxMessages: 4,
    maxTokens: 450,
    maxSingleQuoteTokens: 160,
    maxSingleQuoteBytes: 640,
    approxTokens,
    archiveEnabled: true,
  });
  assert.equal(excerpts.length, 1);
  assert.equal(excerpts[0].seq, 2);
  assert.equal(excerpts[0].excerpted, true);
  assert.match(excerpts[0].text, /HEAD_MARKER/);
  assert.match(excerpts[0].text, /TAIL_MARKER/);
  assert.match(excerpts[0].text, /history_read seq 2/);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(excerpts[0].text), 'no broken UTF-16 surrogates');
  assert.ok(approxTokens(excerpts[0].text) <= 160);

  // Disabled archive produces 0 excerpts
  assert.deepEqual(
    buildOversizedQuoteExcerpts(active, preserved, {
      maxMessages: 4,
      maxTokens: 450,
      maxSingleQuoteTokens: 160,
      maxSingleQuoteBytes: 640,
      approxTokens,
      archiveEnabled: false,
    }),
    [],
  );

  // Tight budget never evicts short verbatim quotes for an oversized excerpt
  const tightBound = boundMemoryQuotes(active, {
    maxMessages: 4,
    maxTokens: 40,
    maxSingleQuoteTokens: 160,
    approxTokens,
  });
  assert.deepEqual(tightBound.preserved.map((m) => m.seq), [1]);
  assert.deepEqual(
    buildOversizedQuoteExcerpts(active, tightBound.preserved, {
      maxMessages: 4,
      maxTokens: 40,
      maxSingleQuoteTokens: 160,
      approxTokens,
      archiveEnabled: true,
    }),
    [],
  );

  // deduplicateNotes reads only preserved verbatim list; excerpts render with (seq N, excerpt)
  const rawWithHeadTail = makeEnSummary({ s1: 'HEAD_MARKER and Keep short verbatim rule intact.' });
  const deduped = deduplicateNotes(rawWithHeadTail, preserved);
  assert.ok(deduped.includes('HEAD_MARKER'), 'excerpts must not be stripped by deduplicateNotes');

  // Empty excerpts renders byte-identically to legacy format
  const withoutExcerpts = renderVerbatimUserMessages(preserved);
  assert.equal(renderVerbatimUserMessages(preserved, { excerpts: [] }), withoutExcerpts);

  const renderedWithExcerpt = renderVerbatimUserMessages(preserved, { excerpts });
  assert.match(renderedWithExcerpt, /### User message 1 \(seq 1\)/);
  assert.match(renderedWithExcerpt, /### User message 2 \(seq 2, excerpt\)/);

  const materialized = materializeUserMessageSection(makeEnSummary(), preserved, 'en', { excerpts });
  const body = materialized.split(/## 4\. [^\n]+\n+/)[1];
  const validated = validateUserMessageSection(body, preserved, { userSectionNumber: 4, excerpts });
  assert.equal(validated.ok, true);

  // compileAndValidateCheckpoint + inspectCheckpointPreserved keep source.preserved verbatim-only
  const memorySelection = {
    active,
    preserved,
    excerpts,
    decisions: [],
    retained: [],
  };
  const compiled = compileAndValidateCheckpoint({
    rawText: makeEnSummary(),
    language: 'en',
    preserved,
    expectedUserMessages: active,
    memorySelection,
    buildBlocks: (summary, _raw, _pinned, opts) => {
      opts?.onReinjectMeasured?.({ bytes: 0 });
      return [{ type: 'text', text: summary[0].text }];
    },
    estimateTokens: approxTokens,
    shadowedTokenCount: 2000,
    shadowedCanonicalBytes: 8000,
  });
  assert.equal(compiled.ok, true);

  const secondary = inspectCheckpointPreserved({
    type: 'user/message',
    data: {
      role: 'user',
      content: compiled.blocks,
      source: {
        kind: 'compact-checkpoint',
        preserved: preserved.map((m) => ({ seq: m.seq, text: m.text })),
      },
    },
  });
  assert.deepEqual(secondary.preserved.map((m) => m.seq), [1]);
});

// ── W2-8: Large-span computeSummaryTargetChars + span-commit prompt wiring ────

await test('w2-8-compute-summary-target-chars-ramp-and-span-commit-wiring', async () => {
  assert.equal(SUMMARY_TARGET_CHARS, 2000);
  assert.equal(LARGE_SPAN_SUMMARY_TARGET_CHARS_MAX, 3200);

  // Small / sub-100K windows stay untouched (<= 2000, never lifted above SUMMARY_TARGET_CHARS)
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 50000, spanBudgetSpec: { thresholdTokens: 65536 } }), undefined);
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 99999, spanBudgetSpec: { thresholdTokens: 800000 } }), undefined);
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 180000, spanBudgetSpec: { thresholdTokens: 26214 } }), 2000);
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 12000, spanBudgetSpec: { thresholdTokens: 26214 } }), 1440);

  // 100K..250K+ monotonic ramp [2000, 3200]
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 100000, spanBudgetSpec: { contextWindow: 1000000 } }), 2000);
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 175000, spanBudgetSpec: { contextWindow: 1000000 } }), 2600);
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 250000, spanBudgetSpec: { contextWindow: 1000000 } }), 3200);
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 500000, spanBudgetSpec: { contextWindow: 1000000 } }), 3200);

  // Guard bypasses
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 175000, spanBudgetSpec: { thresholdTokens: 800000 }, targetChars: 1500 }), 1500);
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 175000, spanBudgetSpec: { thresholdTokens: 800000 }, continuation: true }), undefined);
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 175000, spanBudgetSpec: { thresholdTokens: 800000 }, spanSplit: true }), undefined);
  assert.equal(computeSummaryTargetChars({ shadowedTokenCount: 175000, spanBudgetSpec: { thresholdTokens: 800000 }, progressPhase: 'folding' }), undefined);

  // E2E span-commit wiring: ~175K-token span in 1M window passes 2600 chars into prompt
  const root = await mkdtemp(join(testBaseRoot, 'weave-w2-8-'));
  try {
    const chunkText = 'a'.repeat(40000); // ~10k heuristic tokens per message
    const filler = Array.from({ length: 17 }, (_, i) => ({
      type: 'assistant/message',
      data: { message: { id: `a-${i}`, role: 'assistant', content: [{ type: 'text', text: chunkText }], source: { kind: 'model', provider: 'p', model: 'm' } } },
    }));
    const { session, surface } = createMemorySession([
      { type: 'system/message', data: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'System prompt.' }], source: { kind: 'system-prompt' } } },
      { type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Keep deployment rule.' }], source: { kind: 'user' } } },
      ...filler,
    ]);
    const capturedPrompts = [];
    const ctx = {
      on() {},
      provide() {},
      logger: { info() {}, warn() {}, error() {} },
      sessions: { async flush() {} },
      tokenMeter: makeMeter(session),
      llm: {
        async resolveModelInfo() {
          return { contextWindow: 1000000 };
        },
        async *stream(options) {
          capturedPrompts.push(options.messages.map((m) => blocksToText(m.content)).join('\n'));
          yield { type: 'text-delta', text: makeEnSummary() };
          yield { type: 'finish', kind: 'stop' };
        },
      },
    };
    const engine = new WeaveCompactionEngine(ctx, resolveConfig({
      archiveDir: join(root, 'archive'),
      sessionMemoryMode: 'off',
      preserveRecentMessages: 0,
      summaryInputMaxBytes: 1200000,
    }).config);
    engine.historyToolsAvailable = true;
    const agent = { session, options: { provider: 'p', model: 'm' }, runMaintenance: (fn) => fn(new AbortController().signal) };
    const result = await engine._compactRegionCore(
      session.surface.nodes[1],
      session.surface.nodes.at(-1),
      agent,
      new AbortController().signal,
      { manual: true, policy: engine.config },
    );
    assert.ok(result.compactionId);
    assert.ok(capturedPrompts.length >= 1);
    assert.match(capturedPrompts[0], /25\d\d|26\d\d/, `expected adaptive target around 2600 chars in prompt`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed, results }, null, 2));
if (failed) process.exitCode = 1;
