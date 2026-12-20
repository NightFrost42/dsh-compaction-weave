// R6 在第二块发送时取消，销毁旧引擎后从磁盘重建，完成并再次压缩。
// 检查真实提交来源、服务端状态与恢复入口，不执行任何工具。
// 恢复与中断共用一个逻辑任务，未提交范围不得提前消失。
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { readResumableCompaction, publicResumableSummary } from '../../lib/state.js';
import { createStatusReader } from './pending.mjs';
import { buildMessage, buildDraft, buildToolBatch, createHarness, createSession, applyEvents, persistAndRestoreSession } from './session.mjs';
import { selectCheckpoints, computeVisibility, isCompactionComplete } from './continuity.mjs';
import { computeCounters, computeAdapterCosts } from './metrics.mjs';

const correction = '端口改为 8128。禁止修改生产配置。';
const targets = { seq: 5, sourceSeqs: { done: 1 }, done: 'A 已验证', value: '8128' };
const evidence = 'x'.repeat(55000);

const chunks = Array.from({ length: 5 }, (_, i) =>
  [buildMessage('user', '阶段 ' + i), buildMessage('assistant', '记录 ' + i + evidence)]).flat();

export const recoveryCases = [{
  id: 'S4.cancel-reopen', interruptRequest: 2, committedEnd: 8, compactEnd: 14,
  events: [buildMessage('system', 'context'), buildMessage('user', 'A 已验证，原端口 8123。'),
    ...buildToolBatch(['已验证。']), buildMessage('user', correction), ...chunks, buildMessage('user', '继续。')],
  config: { language: 'en', summaryInputMaxBytes: 120000, summaryConcurrency: 1, summaryRetryCount: 0 },
  draft: buildDraft([correction, 'A 已验证。', 'B 待执行。']), targets,
  updates: [buildMessage('assistant', evidence), buildMessage('user', '继续检查。'), buildMessage('assistant', evidence)],
}];

function computeExpectedRanges({ events, committedEnd, compactEnd }) {
  const seqs = events.flatMap((event, seq) =>
    event.surfaceOp === 'append' && event.type !== 'system/message' && seq <= compactEnd ? [seq] : []);
  return { initial: seqs.filter(seq => seq <= committedEnd), remaining: seqs.filter(seq => seq > committedEnd) };
}

function readProgress({ engine, session }) {
  const saved = readResumableCompaction(engine.sessionState, session.id);
  assert.equal(saved?.interruptReason, 'cancelled');
  const { completedChunks, remainingNodes, remainingTokens, canAutoResume } = publicResumableSummary(saved);
  return { remaining: saved.remainingSeqs, completedChunks, remainingNodes, remainingTokens, canAutoResume };
}

function isProgressConsistent(status, progress) {
  return status?.discardOnly === false && status.completedChunks === progress.completedChunks &&
    status.remainingNodes === progress.remainingNodes && status.remainingTokens === progress.remainingTokens &&
    status.canAutoResume === progress.canAutoResume;
}

async function runInterrupted(input, root, timing) {
  const session = createSession(input.events);
  const controller = new AbortController();
  let cancelledAt;
  const harness = createHarness(root, session, { ...input, respond(request, count) {
    if (count === input.interruptRequest) {
      cancelledAt = performance.now();
      controller.abort();
    }
    return input.draft;
  } });
  const readStatus = createStatusReader(root, harness);
  try {
    const start = performance.now();
    await assert.rejects(harness.engine.compactNow(harness.agent, controller.signal));
    timing.compactionMs.push(performance.now() - start);
    timing.cancelMs = performance.now() - cancelledAt;
    const progress = readProgress(harness);
    const committed = selectCheckpoints(session, input.events.length, input.targets);
    const status = await readStatus();
    const toolCalls = input.events.filter(event => event.type === 'tool/call');
    return { session, committed, toolCalls, calls: harness.calls, outputs: harness.outputs, progress, status };
  } finally {
    harness.engine.dispose();
  }
}

// 用冻结日志推导的范围核对提交，重复与缺失均返回失败，不能由持久化余量自证。
export function computeRangeChecks(ranges, initial, remaining, processed, surface) {
  const matches = (seqs, expected) => isDeepStrictEqual([...seqs].sort((a, b) => a - b), expected);
  return {
    noReplay: initial.every(seq => !processed.includes(seq)) && new Set(processed).size === processed.length,
    remainingProcessed: matches(initial, ranges.initial) && matches(remaining, ranges.remaining) &&
      matches(processed, ranges.remaining) && ranges.remaining.every(seq => surface.includes(seq)),
  };
}

function computeRecoveryChecks(paused, session, ranges, recovery, nextCommitted) {
  const { resumed, reopened, progress, completed, cleared, visibility } = recovery;
  const initial = paused.committed.flatMap(item => item.sources);
  const processed = resumed.flatMap(item => item.sources);
  const toolCalls = session.snapshotEvents().filter(event => event.type === 'tool/call');
  return {
    ...computeRangeChecks(ranges, initial, paused.progress.remaining, processed, paused.session.surface.nodes),
    toolsUnchanged: toolCalls.length === 1 && toolCalls[0].data.callId === paused.toolCalls[0].data.callId,
    preserved: visibility.supported.done && visibility.supported.value,
    consistent: isDeepStrictEqual(paused.progress, progress) && progress.completedChunks === paused.committed.length &&
      isProgressConsistent(paused.status, paused.progress) && isProgressConsistent(reopened, progress) && cleared === null,
    completed, nextCommitted,
  };
}

async function runResume(harness, input, root, timing) {
  const { session, engine, agent } = harness;
  const readStatus = createStatusReader(root, harness);
  const progress = readProgress(harness);
  const status = await readStatus();
  const start = session.seq;
  const resumeStart = performance.now();
  const result = await engine.resumeCompactionFor(session, { agent, manualRetry: true });
  timing.compactionMs.push(performance.now() - resumeStart);
  const resumed = selectCheckpoints(session, start, input.targets);
  return { reopened: status, progress, resumed, completed: isCompactionComplete(harness, result, resumed),
    receipt: { completed: result?.completed ?? null, replacementSeq: result?.replacementSeq, endSeq: result?.endSeq },
    cleared: await readStatus(), visibility: computeVisibility(session, input.targets) };
}

// 根据冻结日志触发取消、重开及再压缩。落盘限于临时根，未发生预期取消时抛错。
export async function runRecovery(input, root, timing) {
  const ranges = computeExpectedRanges(input);
  const paused = await runInterrupted(input, root, timing);
  const session = persistAndRestoreSession(root, paused.session);
  const harness = createHarness(root, session, { ...input, respond: () => input.draft });
  try {
    const recovery = await runResume(harness, input, root, timing);
    applyEvents(session, input.updates);
    const from = session.seq;
    const nextStart = performance.now();
    const result = await harness.engine.compactNow(harness.agent, new AbortController().signal);
    timing.compactionMs.push(performance.now() - nextStart);
    const next = selectCheckpoints(session, from, input.targets);
    const nextCommitted = isCompactionComplete(harness, result, next);
    const actual = computeRecoveryChecks(paused, session, ranges, recovery, nextCommitted);
    const complete = recovery.completed && actual.remainingProcessed && actual.noReplay;
    const counters = computeCounters([
      { task: 1, status: complete ? 'completed' : 'partial', checkpoints: [...paused.committed, ...recovery.resumed] },
      { task: 2, status: nextCommitted ? 'completed' : 'partial', checkpoints: next },
    ], input.targets.seq);
    const costs = computeAdapterCosts([...paused.calls, ...harness.calls], [...paused.outputs, ...harness.outputs]);
    return { expected: Object.fromEntries(Object.keys(actual).map(key => [key, true])), actual, costs,
      evidence: { ranges, paused: paused.status, persisted: paused.progress, committed: paused.committed,
        ...recovery, next, counters } };
  } finally {
    harness.engine.dispose();
  }
}
