// Offline M4 comparisons. Fixed responses exercise real selection and commits.
// Token totals are surface estimates. Prefix changes are wire comparisons.
// No provider traffic or production policy overrides outside disposable fixtures.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeBundleSourceSha256 } from '../../scripts/build-bundles.mjs';
import { approxTokens, blocksToText } from '../../lib/meter.js';
import { DEFAULT_MAX_WAVE_CHUNK_TOKENS, planSummaryRange, measureSummaryRange } from '../../lib/summary-budget.js';
import { collectWorkReport, renderWorkReport } from '../../lib/work-report.js';
import { selectCachePreservingRange } from '../../lib/cache-policy.js';
import { computePrefix } from './metrics.mjs';
import { computeVisibility, continuityCases } from './continuity.mjs';
import {
  applyEvents,
  buildMessage,
  buildToolBatch,
  buildDraft,
  computeMeasurement,
  createHarness,
  createSession,
  getMessages,
  resolveBudget,
} from './session.mjs';

const sum = (values) => values.reduce((a, b) => a + b, 0);
const signal = () => new AbortController().signal;
const visibleBytes = (messages) => sum(messages.map((m) => Buffer.byteLength(blocksToText(m.content))));
const draft = buildDraft(['Inspect records.', 'Review in progress.', 'Check test/trace-0.log.']);

// Continuation embeds multiple sections into one block. Count the rendered
// bytes, including omitted-report notices, without charging safety anchors.
function sectionBytes(text, tag) {
  const start = text.indexOf('<' + tag);
  const close = '</' + tag + '>';
  const end = text.indexOf(close, start);
  return start >= 0 && end >= start ? Buffer.byteLength(text.slice(start, end + close.length)) : 0;
}

function computeAttachmentBytes(session) {
  const result = { workReport: 0, activeFiles: 0, diskLiveness: 0, missingFiles: 0 };
  for (const seq of session.surface.nodes) {
    const message = session.deriveEventMessage(session.eventAt(seq));
    if (message.source?.kind !== 'compact-checkpoint') continue;
    const text = blocksToText(message.content);
    result.activeFiles += sectionBytes(text, 'active-workspace-files');
    result.diskLiveness += sectionBytes(text, 'disk-state-check');
    result.missingFiles += sectionBytes(text, 'missing-file-attachments');
    const report = collectWorkReport(session, [seq]);
    if (!report) continue;
    const candidates = [
      report,
      { ...report, inherited: false },
      { ...report, omitted: true },
      { ...report, omitted: true, inherited: true },
    ];
    const visible = candidates.map(renderWorkReport).find((rendered) => text.includes(rendered));
    if (visible) result.workReport += Buffer.byteLength(visible);
  }
  return result;
}

async function runTrajectory(input) {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'weave-growth-'));
  const session = createSession(input.events);
  const { engine, agent, calls } = createHarness(scratch.path, session, { ...input, respond: () => input.draft });
  const rounds = [];
  try {
    for (const [index, events] of input.updates.entries()) {
      applyEvents(session, events);
      const before = getMessages(session);
      const start = calls.length;
      const boundary = input.boundaries?.[index];
      if (boundary) applyEvents(session, [boundary.start]);
      const result = boundary
        ? await engine.compactIfNeeded(agent, 'pressure', signal())
        : await engine.compactNow(agent, signal(), undefined, true);
      if (boundary) applyEvents(session, [boundary.end]);
      const after = getMessages(session);
      const occupied = computeMeasurement(session).totalTokens;
      const beforeTokens = sum(before.map((m) => approxTokens(blocksToText(m.content))));
      const { supported } = computeVisibility(session, input.targets);
      const attachments = computeAttachmentBytes(session);
      const prefix = computePrefix(before, after).firstDifferentMessage;
      const requests = calls.length - start;
      const continuityAndFirstStepProxy = ['value', 'restriction', 'done', 'next'].every((k) => supported[k]);
      rounds.push({
        generation: index + 1,
        committed: Boolean(result?.compactionId),
        requests,
        occupied,
        beforeTokens,
        actualFreedTokens: beforeTokens - occupied,
        continuityAndFirstStepProxy,
        supported,
        firstPrefixDifferentMessage: prefix,
        attachments,
        optionalAttachmentBytes: sum(Object.values(attachments)),
        visibleByteDelta: visibleBytes(after) - visibleBytes(before),
        zeroExtraModelRequests: requests <= 1,
        zeroExtraVisibleBytes: sum(Object.values(attachments)) === 0,
        prefixUnaffected: prefix === null,
      });
    }
    return rounds;
  } finally {
    engine.dispose();
  }
}

async function computeGrowth() {
  const continuous = continuityCases.find((c) => c.track === 'continuous');
  const fixed = await runTrajectory({
    ...continuous,
    updates: continuous.updates.map((events) => [...events, buildMessage('assistant', '已完成扫描，图表尚未验证。')]),
  });
  assert.ok(fixed.every((r) => r.attachments.workReport > 0 && r.continuityAndFirstStepProxy));
  const natural = await runTrajectory(continuityCases.find((c) => c.track === 'natural'));
  const rows = [3, 5, 10].map((n) => {
    const rounds = fixed.slice(0, n);
    assert.ok(rounds.every((r) => r.committed));
    const hits = natural
      .slice(0, n)
      .filter((r) => r.committed)
      .map((r) => r.generation);
    return {
      generations: n,
      cumulativeOccupiedTokens: sum(rounds.map((r) => r.occupied)),
      actualFreedTokens: sum(rounds.map((r) => r.actualFreedTokens)),
      naturalCompactionSpacing: hits.slice(1).map((turn, i) => turn - hits[i]),
      continuityAndFirstStepProxy: rounds.filter((r) => r.continuityAndFirstStepProxy).length,
      firstPrefixDifferentMessage: rounds.map((r) => r.firstPrefixDifferentMessage),
      optionalAttachmentBytes: sum(rounds.map((r) => r.optionalAttachmentBytes)),
      zeroExtraModelRequests: rounds.every((r) => r.zeroExtraModelRequests),
      zeroExtraVisibleBytes: rounds.every((r) => r.zeroExtraVisibleBytes),
      prefixUnaffected: rounds.every((r) => r.prefixUnaffected),
    };
  });
  return { rows, fixed, natural };
}

// Compare full-window depths against the production defaults on the same 1M route.
async function runDepth(config) {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'weave-depth-'));
  const session = createSession(
    [
      buildMessage('system', 'log'),
      buildMessage('user', draft, { kind: 'compact-checkpoint', preserved: [], memorySources: [], compactionId: 'initial' }),
    ],
    { id: 'depth-' + (config.minimumReductionRatio ?? 'default') },
  );
  const { engine, agent, calls } = createHarness(scratch.path, session, {
    window: 1000000,
    config: { language: 'en', ...config },
    respond: () => draft,
  });
  engine.ctx.tokenMeter.measure = (target) => {
    const result = computeMeasurement(target);
    for (const item of result.nodes) if (target.eventAt(item.seq).type === 'assistant/message') item.tokens = 20000;
    result.totalTokens = sum(result.nodes.map((item) => item.tokens));
    return result;
  };
  const compactions = [];
  let cumulativeOccupiedTokens = 0;
  try {
    const { spec } = await resolveBudget({ engine, agent, session });
    assert.ok(spec.messageBudgetTokens >= 512000);
    for (let turn = 1; turn <= 72; turn++) {
      applyEvents(session, [buildMessage('assistant', 'log ' + turn + 'x'.repeat(8000))]);
      const before = getMessages(session);
      const tokens = engine.ctx.tokenMeter.measure(session).totalTokens;
      session.append('turn/start', { turn });
      const result = await engine.compactIfNeeded(agent, 'pressure', signal());
      session.append('turn/end', { turn, reason: { kind: 'completed' } });
      const after = getMessages(session);
      const occupied = engine.ctx.tokenMeter.measure(session).totalTokens;
      cumulativeOccupiedTokens += occupied;
      if (result?.compactionId)
        compactions.push({
          turn,
          actualFreedTokens: tokens - occupied,
          retainedTailTokens:
            after.slice(after.findLastIndex((m) => m.source.kind === 'compact-checkpoint') + 1).length * 20000,
          firstPrefixDifferentMessage: computePrefix(before, after).firstDifferentMessage,
        });
    }
    assert.ok(compactions.length);
    return {
      workingWindow: spec.workingWindow,
      thresholdTokens: spec.thresholdTokens,
      minimumReductionRatio: spec.effectiveMinimumReductionRatio,
      messageBudgetTokens: spec.messageBudgetTokens,
      cumulativeOccupiedTokens,
      naturalCompactions: compactions.length,
      requests: calls.length,
      compactions,
    };
  } finally {
    engine.dispose();
  }
}

function compareWaveLimit(price, users, hardLimit) {
  const events = Array.from({ length: users }, () => [
    buildMessage('user', 'log'),
    buildMessage('assistant', 'x'.repeat(7000)),
  ]).flat();
  const session = createSession(events);
  const range = { start: 0, end: events.length - 1 };
  const options = { boundedWave: true, maxChunkUserMessages: 48, language: 'en' };
  const overhead = measureSummaryRange(session, range, { ...options, pricedInput: () => price }).inputTokens - price;
  options.pricedInput = (seqs) => Math.round(((price - overhead) * seqs.length) / events.length);
  const measure = (span) => measureSummaryRange(session, span, options).inputTokens;
  assert.equal(measure(range), price);
  const capacity = { targets: [{ window: hardLimit, output: 0, margin: 0, scale: 1, inputRatio: 1 }], shrinkLimit: Infinity };
  const plan = (planning) => {
    const chunks = [];
    let start = 0;
    while (start <= range.end) {
      const chunk = planSummaryRange(session, { start, end: range.end }, capacity, planning);
      assert.ok(measure(chunk) <= hardLimit);
      chunks.push(chunk);
      start = chunk.end + 1;
    }
    return chunks;
  };
  const hard = plan({ ...options, maxChunkTokens: DEFAULT_MAX_WAVE_CHUNK_TOKENS });
  const soft = plan(options);
  const firstRequest = (chunks) => getMessages(session, session.surface.nodes.slice(0, chunks[0].end + 1));
  return {
    price,
    users,
    hardLimit,
    hard: hard.length,
    soft: soft.length,
    merged: soft.length < hard.length,
    estimatedInput: [sum(hard.map(measure)), sum(soft.map(measure))],
    firstPrefixDifferentMessage: computePrefix(firstRequest(hard), firstRequest(soft)).firstDifferentMessage,
  };
}

function compareStock(count, size, minutes, followups) {
  const checkpoints = Array.from({ length: count }, (_, index) =>
    buildMessage('user', 's'.repeat(size), {
      kind: 'compact-checkpoint',
      preserved: [],
      memorySources: [],
      compactionId: 'stock-' + index,
    }),
  );
  const updates = Array.from({ length: 20 }, () => buildMessage('assistant', 'r'.repeat(8000)));
  const session = createSession([...checkpoints, ...updates]);
  const measurement = computeMeasurement(session);
  const stock = computeMeasurement(createSession(checkpoints)).totalTokens;
  const policy = { cacheMaxCheckpoints: 4, minimumReductionRatio: 0.2, cachePreservePrefix: true };
  const baseline = selectCachePreservingRange(session, measurement, 4000, policy);
  const replacement = buildMessage('user', draft, { kind: 'compact-checkpoint' });
  const reduced = computeMeasurement(createSession([replacement, ...updates])).totalTokens;
  const freed = measurement.totalTokens - reduced;
  const prefixCost = baseline ? sum(measurement.nodes.slice(0, baseline.start).map((item) => item.tokens)) : 0;
  const eligible = Boolean(
    baseline?.start > 0 && count < policy.cacheMaxCheckpoints && stock / measurement.totalTokens >= 0.25 && minutes >= 30,
  );
  const net = freed * followups - prefixCost;
  const trigger = eligible && freed > 0 && net > 0;
  return {
    count,
    size,
    minutes,
    followups,
    stock,
    share: stock / measurement.totalTokens,
    baselineStart: baseline?.start ?? 0,
    actualFreedAtFixedDraft: freed,
    invalidatedPrefixTokens: prefixCost,
    netAtFixedDraft: net,
    trigger,
    candidateStart: trigger ? 0 : (baseline?.start ?? 0),
  };
}

// Independent foreground run uses the same source, workspace and fixed draft.
// Compare metadata sections separately from the per-transaction archive id.
async function rebuildLiveCheckpoint(root, original, seqs, cached, config) {
  const session = createSession(original.snapshotEvents(), { id: 'live', header: original.header });
  const { engine, agent, calls } = createHarness(join(root, 'live'), session, {
    window: 65536,
    config,
    respond: () => draft,
  });
  try {
    await engine._compactRegionCore(seqs[0], seqs.at(-1), agent, signal(), { manual: true, policy: engine.config });
    const message = getMessages(session).find(
      (m) => m.source?.kind === 'compact-checkpoint' && m.source.compactionId !== 'previous',
    );
    assert.ok(message);
    assert.equal(calls.length, 1);
    const live = blocksToText(message.content);
    const adopted = blocksToText(cached.checkpointBlocks);
    for (const tag of ['delegated-task', 'active-workspace-files', 'missing-file-attachments']) {
      const section = (text) => {
        const start = text.indexOf('<' + tag);
        const end = text.indexOf('</' + tag + '>', start);
        assert.ok(start >= 0 && end > start, tag);
        return text.slice(start, end);
      };
      assert.equal(section(live), section(adopted));
    }
    assert.deepEqual(message.source.memorySources, cached.sourceMemory.memorySources);
    return { liveRequests: calls.length, sameFreshAttachments: true };
  } finally {
    engine.dispose();
  }
}

// Compare real background acceptance with foreground validation on a changed workspace.
export async function compareRecompilation() {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'weave-jit-'));
  const file = join(scratch.path, 'test/trace-0.log');
  mkdirSync(join(scratch.path, 'test'));
  writeFileSync(file, 'workspace-before');
  const relay = { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' };
  const missing = { type: 'file', attachmentId: 'a'.repeat(64), bytes: 512, name: 'evidence.pdf' };
  const session = createSession(
    [
      buildMessage('system', 'log'),
      buildMessage('user', 'Inspect records.', relay),
      buildMessage('user', 'Review in progress.', {
        kind: 'compact-checkpoint',
        preserved: [],
        memorySources: [],
        compactionId: 'previous',
        missingFileAttachments: [missing],
      }),
      ...buildToolBatch(['inspection '.repeat(4500)]),
      buildMessage('assistant', 'A 已验证。B 待执行。'),
    ],
    { id: 'jit', header: { origin: 'subagent', parentSession: 'parent', cwd: scratch.path } },
  );
  const config = {
    language: 'en',
    sessionMemoryMode: 'jit',
    cachePreservePrefix: false,
    retainTokens: 0,
    thresholdRatio: 0.18,
    observationMaskingEnabled: false,
    microcompactEnabled: false,
  };
  const { engine, agent, calls } = createHarness(scratch.path, session, { window: 65536, config, respond: () => draft });
  try {
    const { spec, measurement } = await resolveBudget({ engine, agent, session });
    const warmup = await engine.sessionMemory.maybeSchedule({
      agent,
      measurement,
      policy: spec.policy,
      triggerSource: 'turn-end',
    });
    assert.ok(warmup.scheduled, JSON.stringify(warmup));
    const result = await warmup.promise;
    assert.ok(result.ok, JSON.stringify(result));
    const start = calls.length;
    const seqs = warmup.coveredSeqs;
    const match = engine.sessionMemory.matchForSpan(session, seqs, spec.policy);
    const compile = (policy = spec.policy, opts = {}) =>
      engine._validateSessionMemoryReuse(session, match, policy, { budgetSpec: spec, ...opts });
    const before = compile();
    assert.ok(before);
    writeFileSync(file, 'workspace-after');
    const refreshed = compile();
    const text = blocksToText(refreshed.checkpointBlocks);
    assert.ok(blocksToText(before.checkpointBlocks).includes('workspace-before'));
    assert.ok(text.includes('workspace-after') && !text.includes('workspace-before'));
    assert.ok(text.includes('<delegated-task ') && text.includes('<missing-file-attachments>'));
    const comparison = await rebuildLiveCheckpoint(scratch.path, session, seqs, refreshed, config);
    unlinkSync(file);
    const removed = blocksToText(compile().checkpointBlocks);
    assert.ok(!removed.includes('workspace-after') && removed.includes('<disk-state-check '));
    const policyRejected = !compile({ ...spec.policy, language: 'zh' });
    const budgetRejected = !compile(spec.policy, { localCheckpointBudgetTokens: 1 });
    const invalidDraft = { ...match, memory: { ...match.memory, rawText: 'incomplete' } };
    const structureRejected = !engine._validateSessionMemoryReuse(session, invalidDraft, spec.policy, { budgetSpec: spec });
    const task = session.eventAt(1).data.content[0];
    const originalTask = task.text;
    task.text = 'Another task.';
    const sourceRejected = !compile();
    task.text = originalTask;
    assert.ok(policyRejected && sourceRejected && budgetRejected && structureRejected);
    writeFileSync(file, 'workspace-at-commit');
    const committed = await engine._compactRegionCore(seqs[0], seqs.at(-1), agent, signal(), {
      manual: true,
      policy: spec.policy,
    });
    const adopted = getMessages(session).find((m) => m.source?.compactionId === committed.compactionId);
    assert.ok(blocksToText(adopted.content).includes('workspace-at-commit'));
    assert.deepEqual(adopted.source.memorySources, refreshed.sourceMemory.memorySources);
    assert.equal(calls.length, start);
    return {
      ...comparison,
      warmupRequests: start,
      additionalRequests: calls.length - start,
      workspaceRefreshed: true,
      diskDeletionDetected: true,
      delegatedTask: true,
      missingFileNotice: true,
      policyRejected,
      structureRejected,
      committedFresh: true,
      sourceRejected,
      budgetRejected,
      visibleByteDelta: Buffer.byteLength(text) - Buffer.byteLength(blocksToText(before.checkpointBlocks)),
      firstPrefixDifferentMessage: computePrefix(
        [{ role: 'user', content: before.checkpointBlocks }],
        [{ role: 'user', content: refreshed.checkpointBlocks }],
      ).firstDifferentMessage,
    };
  } finally {
    engine.dispose();
  }
}

function renderReport(report) {
  const lines = [
    '# M4 离线对照',
    '',
    'sourceSha256 = ' + report.sourceSha256,
    '',
    '真实模型理解、缓存命中、provider_usage、actual_bill 均为 not_measured。请求数只计本地模拟流，token 使用离线计量。',
    '固定轨迹在 S1 连续输入上逐代追加相同的助手工作报告，按每次提交后的可见占用累加。释放量为同次提交前后差。自然轨迹单独按触发轮次之差计间距。',
    '续做指标要求约束、更正、已完成与下一步均能回溯原始来源。可选字节只计工作报告、工作区、盘面和缺件提示，安全事实不列入。',
    '三列分别核对每代至多一次模拟请求、可选附件无新增字节和前后消息逐字相同。首次差异从 0 开始计。',
    '',
  ];
  const table = (rows) => {
    const keys = Object.keys(rows[0]);
    lines.push('| ' + keys.join(' | ') + ' |', '|' + keys.map(() => '---').join('|') + '|');
    for (const row of rows) lines.push('| ' + keys.map((k) => JSON.stringify(row[k])).join(' | ') + ' |');
    lines.push('');
  };
  table(report.growth.rows);
  for (const track of ['fixed', 'natural']) {
    lines.push('## ' + track, '');
    table(report.growth[track]);
  }
  lines.push('## 1M 释放深度', '', '相同的 72 条输入，每条固定计 20000 tokens，调用生产压力路径。', '');
  table(report.depth);
  lines.push('## #75 软容忍', '', '上限 48 条，硬容量单独约束。比较首个分块的输入前缀。合并率 ' + report.mergeRate, '');
  table(report.waves);
  lines.push(
    '## #38 B',
    '',
    '存量门槛 25%，冷却 30 分钟。按定长替换稿估算后续节省，扣除生产选区起点前全部失效前缀的单次估算成本。',
    '',
  );
  table(report.stock);
  lines.push(
    '## JIT 复编译',
    '',
    '同源区间独立执行一次实时摘要，逐字比较父级任务、工作区回注与缺件片段，核对来源引用。另测删除文件、输入改写、策略变化和局部预算不足。',
    '',
  );
  table([report.jit]);
  lines.push('大窗与分波使用生产默认策略，#38 B 仅作离线观察。固定输入无法证明跨场景净收益，真实摘要质量与缓存成本尚未测量。');
  return lines.join('\n') + '\n';
}

async function runExperiments() {
  const sourceSha256 = computeBundleSourceSha256();
  const waves = [
    [159999],
    [160000],
    [160001],
    [168000],
    [176000],
    [176001],
    [168000, 49],
    [168000, 2, 165000],
    [330000, 4],
  ].map(([price, users = 2, limit = 200000]) => compareWaveLimit(price, users, limit));
  const stock = [
    [2, 4000, 45, 4],
    [3, 24000, 10, 4],
    [3, 24000, 45, 1],
    [3, 24000, 45, 4],
    [4, 24000, 45, 4],
  ].map((args) => compareStock(...args));
  const report = {
    sourceSha256,
    realModel: 'not_measured',
    cacheHit: 'not_measured',
    provider_usage: 'not_measured',
    actual_bill: 'not_measured',
    usage: 'not_measured',
    bill: 'not_measured',
    growth: await computeGrowth(),
    depth: [
      await runDepth({ minimumReductionRatio: 0.2, largeWindowSoftCapTokens: 0 }),
      await runDepth({ minimumReductionRatio: 0.35, largeWindowSoftCapTokens: 0 }),
      await runDepth({}),
    ],
    waves,
    mergeRate: waves.filter((r) => r.merged).length + '/' + waves.filter((r) => r.hard === 2).length,
    stock,
    jit: await compareRecompilation(),
    decisions: { depth: '大窗默认 0.25', waves: '已知容量下 2→1 软容忍', stock: '暂不进默认' },
  };
  assert.equal(computeBundleSourceSha256(), sourceSha256);
  const root = resolve('.local/m4-verify');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'm4-experiments.json'), JSON.stringify(report, null, 2) + '\n');
  writeFileSync(join(root, 'm4-experiments.md'), renderReport(report));
  console.log({
    sourceSha256,
    growth: report.growth.rows,
    depth: report.depth,
    mergeRate: report.mergeRate,
    jit: report.jit,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runExperiments();
