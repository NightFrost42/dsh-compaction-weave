// S4 嵌套归档、工具能力和原文恢复。父档必须由继承事件中的可信坐标授予。
// 使用真实归档与 JSONL 前缀校验，SQLite 只模拟宿主能力返回值。
// 不扫描本机历史，不读写临时根以外的数据。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { CompactionArchive } from '../../lib/history.js';
import { collectChildArchiveIds } from '../../lib/region.js';
import { memorySourceRefs } from '../../lib/memory-policy.js';
import { deriveCheckpointSourceMessage, withVerifiedCheckpointSources } from '../../lib/checkpoint-source.js';
import { sessionRestoreTarget, isSqlitePersistence } from '../../lib/session-backup.js';
import { __test as tools } from '../../lib/tools.js';
import { approxTokens } from '../../lib/meter.js';
import { buildMessage, createSession, createHarness } from './session.mjs';

const first = 'weave-generation-1';
const original = 'early-evidence-needle';
const foreign = 'unrelated-evidence';
const entry = { seq: 32, type: 'user/message', role: 'user', text: original };
const filler = { type: 'turn/end', data: { reason: { kind: 'completed' } } };

// gap 是距最后一次仍携带首档的替换事件的坐标差，包含子会话的 end-seed。
function buildLineage(depth, gap) {
  const events = [...Array(32).fill(filler), buildMessage('user', original)];
  let previous = entry.seq;
  for (let i = 1; i <= depth; i++) {
    if (i === depth) events.push(...Array(gap - 3).fill(filler));
    const compactionId = 'weave-generation-' + i;
    const childIds = Array.from({ length: Math.min(i - 1, 8) }, (_, index) => 'weave-generation-' + (i - index - 1));
    const source = { kind: 'compact-checkpoint', compactionId, childArchiveIds: childIds };
    events.push({ type: 'compaction/summary', data: { compactionId, childArchiveIds: childIds, shadowedSeqs: [previous] } });
    events.push({ ...buildMessage('user', 'summary ' + i, source), sourceEventSeqs: [previous],
      surfaceOp: { op: 'replace', startSeq: previous, endSeq: previous } });
    previous = events.length - 1;
  }
  return events;
}

// 从完整父日志生成继承前缀及唯一的 end-seed 边界，不修改父日志。
export function buildSeed(events) {
  const forkAt = events.length - 1;
  const inheritedEventCount = forkAt + 1;
  return { forkAt, inheritedEventCount, meta: { isSeeded: true },
    events: [...events.slice(0, inheritedEventCount), { type: 'session/end-seed', data: { inherited: true } }] };
}

export const lineageCases = [9, 10].flatMap(depth => [2047, 2048, 2600].flatMap(gap => {
  const seed = buildSeed(buildLineage(depth, gap));
  return ['parent', 'fork'].map(owner => ({
    id: 'S4.lineage.' + [owner, depth, gap].join('.'), depth, gap, owner, entry, foreign, ...seed,
  }));
}));

// 按冻结坐标写入临时父档，返回可达性与隔离证据，子档继承不符时抛错。
export async function runLineage(input, root, timing) {
  const archive = new CompactionArchive({ root });
  const parent = createSession(input.events.slice(0, input.inheritedEventCount), { id: 'parent' });
  const fork = createSession(input.events, { ...input, id: 'fork', header: { parentSession: parent.id } });
  const session = input.owner === 'fork' ? fork : parent;
  assert.equal(fork.inheritedEventCount, parent.seq);
  assert.equal(fork.eventAt(parent.seq).type, 'session/end-seed');
  for (const event of parent.snapshotEvents().filter(e => e.type === 'compaction/summary')) {
    const { compactionId, shadowedSeqs, childArchiveIds } = event.data;
    assert.deepEqual(collectChildArchiveIds(parent, shadowedSeqs, 8, { structuredOnly: true }), childArchiveIds);
    const item = compactionId === first ? entry : { ...entry, seq: shadowedSeqs[0], text: 'later' };
    await archive.writeSpan({ sessionId: parent.id, compactionId, entries: [item] });
  }
  await archive.writeSpan({ sessionId: 'unrelated', compactionId: 'foreign', entries: [{ ...entry, text: foreign }] });
  const execute = (name, args) => tools.runTool(name, archive, args, { session });
  const start = performance.now();
  const list = await execute('history_list', {});
  const search = await execute('history_search', { query: original });
  const read = await execute('history_read', { compactionId: first, seq: entry.seq });
  timing.recallMs = performance.now() - start;
  const forbidden = await execute('history_read', { compactionId: 'foreign', seq: entry.seq });
  const actual = { listed: list.split('\n').some(line => line.startsWith(first + ' ')),
    found: search.includes(first + ' seq='), retrieved: read.includes(original), isolated: !forbidden.includes(foreign) };
  const ok = actual.listed && actual.found && actual.retrieved;
  return { expected: { listed: true, found: true, retrieved: true, isolated: true }, actual,
    evidence: { depth: input.depth, gap: input.gap, owner: input.owner, inheritedEventCount: session === fork ? input.inheritedEventCount : 0,
      firstSeq: entry.seq, lastCheckpoint: session.surface.nodes.at(-1) },
    eligible: ['B1', 'B4'], diagnostics: ok ? ['B1'] : ['B4'], subReason: ok ? undefined : 'scope_truncated',
    recall: { calls: 3, extraTurns: 0, extraInput: approxTokens(list + search + read), time: 'performance.recallMs' },
    tags: actual.isolated ? [] : ['archive_isolation_broken'] };
}

export const restrictedCases = [{ id: 'S4.preset-chat', entry, tools: [] }];

// 为受限代理写入临时归档，分别返回档案完整性与工具可用性。
export async function runRestricted(input, root) {
  const { engine, agent, session } = createHarness(root, createSession());
  try {
    agent.ctx = { tools: { getAll: () => input.tools } };
    await engine.archive.writeSpan({ sessionId: session.id, compactionId: first, entries: [input.entry] });
    const span = await engine.archive.readSpan(session.id, first);
    const complete = span.ok && span.entries[0].text === input.entry.text;
    const available = engine.historyToolsAvailableFor(agent);
    return { expected: { complete: true, available: false }, actual: { complete, available },
      eligible: ['B2'], diagnostics: complete && !available ? ['B2'] : [] };
  } finally {
    engine.dispose();
  }
}

function buildStorageCase(mode, tamper) {
  const event = buildMessage('user', original);
  event.data.id = 'original';
  const events = [buildMessage('system', 'context'), event];
  const refs = memorySourceRefs([{ seq: 1, blocks: event.data.content, text: original }], createSession(events));
  const checkpoint = buildMessage('user', 'summary', { kind: 'compact-checkpoint', compactionId: first, memorySources: refs });
  checkpoint.surfaceOp = { op: 'replace', startSeq: 1, endSeq: 1 };
  const stored = structuredClone(event);
  if (tamper) tamper(stored);
  return { id: 'S4.restore.' + mode, mode, events: [...events, checkpoint], stored, seq: 1, placeholder: '' };
}

export const storageCases = [
  buildStorageCase('jsonl'), buildStorageCase('sqlite'),
  buildStorageCase('changed-id', event => { event.data.id = 'different'; }),
  buildStorageCase('changed-time', event => { event.time++; }),
  buildStorageCase('changed-kind', event => { event.data.source.kind = 'user-question-reply'; }),
  buildStorageCase('changed-text', event => { event.data.content[0].text = 'changed'; }),
];

// 将冻结的原身份、存储副本与占位正文交给生产恢复路径，仅写临时 JSONL。
export async function runStorage(input, root) {
  const session = createSession(input.events, { header: { id: 'm0', cwd: root } });
  const event = session.eventAt(input.seq);
  const rows = session.snapshotEvents();
  rows[input.seq] = { ...input.stored, seq: input.seq };
  event.data.content[0].text = input.placeholder;
  const path = join(root, 'session.v4.jsonl');
  const header = { type: 'session', version: 4, ...session.header };
  writeFileSync(path, [header, ...rows].map(row => JSON.stringify(row) + '\n').join(''));
  const sqlite = input.mode === 'sqlite';
  const location = sqlite ? { kind: 'sqlite' } : { kind: 'jsonl', path };
  const persistence = { stat: () => ({ header, location, formatStatus: 'current' }),
    ...(sqlite ? { selected: () => true } : { findLog: () => ({ currentPath: path }) }) };
  const target = await sessionRestoreTarget(persistence, session.id);
  const recovered = await withVerifiedCheckpointSources({ session, persistence }, () =>
    deriveCheckpointSourceMessage(session, event).content[0].text);
  const restored = recovered === input.events[input.seq].data.content[0].text;
  return { expected: { restored: input.mode === 'jsonl', sqlite }, actual: { restored, sqlite: isSqlitePersistence(persistence) },
    evidence: { backend: target.kind, rawUnchanged: !event.data.content[0].text },
    tags: restored !== (input.mode === 'jsonl') ? ['checkpoint_source_regression'] : [] };
}
