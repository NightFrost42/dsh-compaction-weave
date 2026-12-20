// S4 将真实状态服务与客户端的入口判定接到同一份持久化断点。
// 只调用进程内处理器，不打开端口，不执行恢复或放弃动作。
// 服务端、客户端和原始来源校验分别留证，历史错误不可代替当前结论。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { apply, SUMMARY_RPC_PATH } from '../../lib/index.js';
import { writeResumableCompaction } from '../../lib/state.js';
import { assertPendingSource, readPendingContinuation, freezeContinuation } from '../../lib/continuation-pending.js';
import { buildMessage, createHarness, createSession } from './session.mjs';

const client = readFileSync(new URL('../../lib/client.js', import.meta.url), 'utf8');
const start = client.indexOf('const isMigrationResume = resumable.trigger');
const end = client.indexOf('const resumePercent =', start);
assert.ok(start >= 0 && end > start);
const computeEntry = runInNewContext('(resumable) => { ' +
  client.slice(start, end) + 'return { isSourceChanged, discardOnly }; }');

// 在临时根注册进程内状态路由，返回读取服务端和客户端判定的函数，RPC 出错即抛出。
export function createStatusReader(root, { engine, session }, loaded = true) {
  const services = new Map([
    ['sessions', { get: id => loaded && id === session.id ? session : undefined }],
    ['connection', { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }],
  ]);
  const routes = [];
  const ctx = {
    logger: engine.ctx.logger, on() {},
    provide: (name, service) => services.set(name, service),
    get: name => services.get(name),
    inject(deps, callback) {
      if (deps.includes('webServer')) callback({ effect: fn => fn(), webServer: { register: route => routes.push(route) } });
    },
  };
  apply(ctx, { summaryConfigPath: join(root, 'config.json'), engine: { archiveDir: join(root, 'archive') },
    logPath: join(root, 'events.log') });
  const runtime = services.get('compactionWeaveRuntime');
  engine.progressTracker = runtime.progressTracker;
  engine.backupStore = runtime.backupStore;
  runtime.registerEngine(engine);
  const route = routes.find(item => item.path === SUMMARY_RPC_PATH);
  return async function readStatus() {
    const req = Object.assign(new EventEmitter(), { method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1', origin: 'http://127.0.0.1', 'content-type': 'application/json' } });
    let response;
    const done = route.handler(req, { setHeader() {}, writeHead() {}, end(chunk) { response = JSON.parse(chunk); } });
    req.emit('data', Buffer.from(JSON.stringify({ method: 'status', params: { sessionId: session.id } })));
    req.emit('end');
    await done;
    assert.ok(response.ok, response.error?.code);
    const { resumable, lastFailureCode, breaker } = response.value;
    if (!resumable) return null;
    const { sourceChanged, orphanedPending, remainingNodes, remainingTokens, lastErrorCode, canAutoResume, completedChunks } = resumable;
    const historical = breaker?.lastFailureCode ?? lastFailureCode ?? null;
    return { serverStatus: resumable.status, sourceChanged, orphanedPending, remainingNodes, remainingTokens,
      verificationState: resumable.verificationState, initialTotalTokens: resumable.initialTotalTokens,
      unverified: resumable.verificationState === 'unverified_unloaded', lastErrorCode, canAutoResume, completedChunks,
      historical, ...computeEntry(resumable) };
  };
}

const rangeCode = 'CONTINUATION_PENDING_RANGE';
const job = {
  jobId: 'pending', trigger: 'pressure', status: 'interrupted', interruptReason: 'cancelled',
  completedNodes: 0, initialTotalTokens: 20, completedTokens: 0,
  completedChunks: 0, waveCount: 0, batchCheckpointSeqs: [], consecutiveFailures: 0,
};
const variants = {
  orphan: {},
  breaker: { job, history: { breaker: { lastFailureCode: rangeCode } } },
  'top-level-breaker': { job, history: { lastFailureCode: rangeCode } },
  alternate: { alternateSeqs: [1, 2, 3], expectedError: rangeCode },
  mutated: { mutation: { seq: 1, suffix: '改文' } },
  deleted: { deletedSeq: 1 },
  invalid: { invalidSeqs: [1, 1] },
  unloaded: { loaded: false },
};
export const pendingCases = Object.entries(variants).map(([mode, changes]) => ({
  id: 'S4.pending.' + mode, seqs: [1, 2], budgetTokens: 4096, loaded: true, ...changes,
  events: [buildMessage('system', 'context'), buildMessage('user', '检查测试。'),
    buildMessage('assistant', '收到。'), buildMessage('user', '尾部。')],
}));

function applyPendingScenario({ engine, session }, input) {
  const { seqs, budgetTokens, alternateSeqs, mutation, deletedSeq, invalidSeqs } = input;
  const store = engine.sessionState;
  freezeContinuation(store, session, seqs, budgetTokens);
  if (alternateSeqs) assert.throws(() => freezeContinuation(store, session, alternateSeqs), { code: input.expectedError });
  if (mutation) session.eventAt(mutation.seq).data.content[0].text += mutation.suffix;
  if (deletedSeq !== undefined) session.surface.nodes.splice(session.surface.nodes.indexOf(deletedSeq), 1);
  if (invalidSeqs) store.update(session.id, state => ({ ...state,
    continuationPending: { ...state.continuationPending, seqs: invalidSeqs } }));
  if (!input.job) return;
  writeResumableCompaction(store, session.id, { ...input.job, initialTotalNodes: seqs.length,
    remainingSeqs: seqs, remainingSourceSha256: engine._sourceHashForSeqs(session, seqs) });
  store.update(session.id, state => ({ ...state, ...input.history }));
}

function tryVerifySource({ engine, session }, loaded) {
  if (!loaded) return 'unverified_unloaded';
  try {
    const pending = readPendingContinuation(engine.sessionState, session);
    assertPendingSource(session, pending);
    return 'verified';
  } catch (error) {
    return error.code;
  }
}

// 按夹具扰动临时断点，比较独立来源校验、服务端状态和恢复入口，保留生产错误码。
export async function runPending(input, root) {
  const harness = createHarness(root, createSession(input.events));
  try {
    applyPendingScenario(harness, input);
    const verification = tryVerifySource(harness, input.loaded);
    const status = await createStatusReader(root, harness, input.loaded)();
    assert.ok(status);
    const valid = verification === 'verified';
    const changed = input.loaded && !valid;
    const canResume = valid && Boolean(input.job);
    const expected = { error: changed ? verification : null, sourceChanged: changed, unverified: !input.loaded,
      canResume, resumeVisible: canResume, budgetAsRemaining: false };
    const actual = { error: status.lastErrorCode ?? null, sourceChanged: status.sourceChanged,
      unverified: status.unverified, canResume: status.canAutoResume, resumeVisible: !status.discardOnly,
      budgetAsRemaining: status.remainingTokens === input.budgetTokens };
    return { expected, actual, errorCode: actual.error, evidence: { verification, status, budgetTokens: input.budgetTokens },
      tags: valid && status.isSourceChanged ? ['false_pending_invalid'] : [] };
  } finally {
    harness.engine.dispose();
  }
}
