// 构造固定事件并模拟 DSH 追加、替换与重开，供真实 Weave 引擎消费。
// 不注册宿主服务或联网，归档和状态仅写调用方的临时目录。
// 冻结输入不随表面修改，seq 永远按完整日志分配。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { WeaveCompactionEngine } from '../../lib/engine.js';
import { resolveConfig } from '../../lib/config.js';
import { approxTokens, blocksToText } from '../../lib/meter.js';
import { EN_V2_SECTION_TITLES } from '../../lib/validate.js';

export const epoch = Date.parse('2026-12-19T16:30:00Z');

// 由角色、正文与来源构造追加事件，null 对应空内容。
export function buildMessage(role, text, source = { kind: role }, time = epoch) {
  const content = text === null ? [] : [{ type: 'text', text }];
  const message = { role, source, content };
  const data = role === 'assistant' ? { message } : message;
  return { type: role + '/message', data, time, surfaceOp: 'append' };
}

// 按输出顺序构造互相配平的调用与结果事件，不执行工具。
export function buildToolBatch(outputs, batch = 1) {
  const calls = outputs.map((text, index) => ({
    type: 'tool-call', toolName: 'read', callId: 'read-' + batch + '-' + index,
    args: { path: 'test/trace-' + index + '.log' },
  }));
  const assistant = buildMessage('assistant', null);
  assistant.data.message.content = calls;
  const requests = calls.map(({ callId, args }) => ({
    type: 'tool/call', data: { turn: batch, step: 1, callId, name: 'read', arguments: JSON.stringify(args) },
  }));
  const results = calls.map(({ callId }, index) => ({
    type: 'tool/result', surfaceOp: 'append',
    data: { turn: batch, step: 1, callId, name: 'read', message: {
      role: 'tool', toolCallId: callId, source: { kind: 'tool', callId },
      content: [{ type: 'text', text: outputs[index] }],
    } },
  }));
  return [assistant, ...requests, ...results];
}

function applySurface(nodes, seq, op) {
  if (op === 'append' || op?.op === 'append') nodes.push(seq);
  if (op?.op !== 'replace') return;
  const first = nodes.indexOf(op.startSeq);
  const last = nodes.indexOf(op.endSeq);
  assert.ok(first >= 0 && last >= first, 'replacement must be on the current surface');
  nodes.splice(first, last - first + 1, seq);
}

// 从输入副本重放内存会话，替换坐标无效时抛错。
export function createSession(events = [], options = {}) {
  const log = [];
  const surface = { nodes: [], replaceGeneration: 0 };
  const session = {
    id: options.id ?? 'm0', surface,
    header: { ...options.meta, ...options.header }, inheritedEventCount: options.inheritedEventCount ?? 0,
    meta: options.meta ?? {},
    get seq() { return log.length; },
    eventAt: seq => log[seq],
    snapshotEvents: () => [...log],
    deriveEventMessage: event => event?.data?.message ?? (event?.type.endsWith('/message') ? event.data : undefined),
    requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: options.maxTokens ?? 8192 }, tools: [] }),
    toolHistory: () => [],
    append(type, data, opts = {}) {
      const seq = log.length;
      const event = { time: epoch, ...opts, seq, type, data };
      log.push(event);
      applySurface(surface.nodes, seq, opts.surfaceOp);
      if (opts.surfaceOp?.op === 'replace') surface.replaceGeneration++;
      return event;
    },
  };
  applyEvents(session, events);
  return session;
}

// 逐条追加事件副本，同时更新会话表面。
export function applyEvents(session, events) {
  for (const { type, data, ...opts } of structuredClone(events)) session.append(type, data, opts);
}

// 序列化全部事件，重建时不复用旧对象或表面索引。
export function persistAndRestoreSession(root, session) {
  const path = join(root, 'events.jsonl');
  writeFileSync(path, session.snapshotEvents().map(event => JSON.stringify(event)).join('\n'));
  const events = readFileSync(path, 'utf8').split('\n').map(line => JSON.parse(line));
  const reopened = createSession(events, { id: session.id, header: session.header, inheritedEventCount: session.inheritedEventCount, meta: structuredClone(session.meta) });
  assert.deepEqual(reopened.surface, session.surface);
  return reopened;
}

// 按表面或指定坐标取消息，忽略非消息事件。
export function getMessages(session, seqs = session.surface.nodes) {
  return seqs.map(seq => session.deriveEventMessage(session.eventAt(seq))).filter(Boolean);
}

// 返回当前表面各节点与总 token 估算，允许固定单价。
export function computeMeasurement(session, unitCost) {
  const nodes = session.surface.nodes.map(seq => ({
    seq, tokens: unitCost ?? approxTokens(blocksToText(session.deriveEventMessage(session.eventAt(seq))?.content)),
  }));
  return { nodes, totalTokens: nodes.reduce((sum, node) => sum + node.tokens, 0) };
}

// 将冻结正文填入英文分节模板，返回模拟响应文本。
export function buildDraft(lines) {
  return EN_V2_SECTION_TITLES.map((title, i) =>
    '## ' + (i + 1) + '. ' + title + '\n' + (lines[i] ?? '[filled by engine]')).join('\n\n');
}

// 调用端负责 dispose。只模拟模型输出，选区、审计、落盘、续传都由生产引擎执行。
export function createHarness(root, session, options = {}) {
  const calls = [];
  const outputs = [];
  const ctx = {
    provide() {}, on() {}, logger: { info() {}, warn() {}, error() {} },
    sessions: { get: id => id === session.id ? session : undefined, async flush() {} },
    tokenMeter: {
      estimateMessage: message => approxTokens(blocksToText(message.content)),
      measure: target => computeMeasurement(target, options.unitCost),
    },
    llm: {
      async resolveModelInfo() { return { contextWindow: options.window ?? 200000, defaultMaxTokens: 8192 }; },
      async *stream(request) {
        calls.push(structuredClone(request.messages));
        const text = options.respond(request, calls.length);
        request.signal?.throwIfAborted();
        outputs.push(text);
        yield { type: 'text-delta', text };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  const config = resolveConfig({ ...options.config, archiveDir: join(root, 'archive') }).config;
  const engine = new WeaveCompactionEngine(ctx, config);
  engine.historyToolsAvailable = true;
  const agent = {
    session, options: { provider: 'p', model: 'm' }, inbox: { nextStep: [], nextTurn: [] },
    runMaintenance: fn => fn(new AbortController().signal),
  };
  return { engine, agent, session, calls, outputs };
}

// 调用引擎计量与路由，返回当前会话的有效预算及原始规格。
export async function resolveBudget({ engine, agent, session }) {
  const measurement = await engine._measure(session);
  const spec = await engine._resolveSpec(agent, measurement, new AbortController().signal);
  const { contextWindow: W, messageBudgetTokens: M, thresholdTokens: T, retainTokens } = spec;
  return { spec, measurement, budget: { W, R: W - M, M, T, retainTokens } };
}
