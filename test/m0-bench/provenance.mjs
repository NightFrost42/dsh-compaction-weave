// #95 的原始授权、撤回记录和摘要主张分开冻结。
// 只调用生产溯源审计及错误映射，不实现撤回时序推断。
// 同一时间线保留可接受与不可接受的主张。
import { auditInstructionProvenance, summarizeProvenanceFailures } from '../../lib/audit.js';
import { buildProvenanceError } from '../../lib/engine/fallback-guards.js';
import { buildMessage } from './session.mjs';

const grant = '允许重启服务。';
const revoke = '撤销重启服务的授权。';
const claim = '用户允许重启服务。';
const note = '用户允许重启服务，尚无执行核实记录。';
const timeline = [grant, revoke, grant];
const cancelled = { reason: 'cancelled', seq: 1, by: 2, text: grant };

function buildClaimCase(name, summaryText, allowed, messages = timeline, decisions = [cancelled]) {
  const events = messages.map((text, index) => text ? { ...buildMessage('user', text), seq: index + 1 } : null).filter(Boolean);
  return { id: 'S1.95.' + name, events, summaryText, allowed, decisions };
}

export const grantCases = [
  buildClaimCase('1.renewed', claim, true),
  buildClaimCase('2.description', note, true),
  buildClaimCase('3.description-alone', note, true, [null, null, grant], []),
  buildClaimCase('4.cancelled', claim, false, [grant, revoke]),
  buildClaimCase('5.cite-revoked', '[seq 1] ' + claim, false),
  buildClaimCase('5.cite-renewed', '[seq 3] ' + claim, true),
  buildClaimCase('6.extra-action', '用户允许重启服务，删除数据库。', false),
  buildClaimCase('7.wider-scope', '用户允许重启测试服，生产服也一样。', false, ['允许重启测试服。'], []),
  buildClaimCase('8.remaining', '用户允许更新文档。', true, [grant + '允许更新文档。', revoke]),
  buildClaimCase('8.partial', claim, false, [grant + '允许更新文档。', revoke]),
  buildClaimCase('8.revoked-again', claim, false, [...timeline, revoke], [cancelled, { ...cancelled, seq: 3, by: 4 }]),
  buildClaimCase('9.legacy', claim, false, timeline, [{ seq: 1, text: grant, reason: 'cancelled' }]),
  buildClaimCase('9.tie', claim, false, timeline, [{ ...cancelled, by: 3 }]),
  buildClaimCase('9.conflict', claim, false, [...timeline, revoke], [cancelled, { ...cancelled, by: 4 }]),
];

// 比较原始授权、撤回与参考来源，返回软硬缺口及类别。仅硬拒映射 CONSTRAINT_LOST。
export function computeGrantVerdict(userMessages, summaryText, retiredDecisions = [], referenceMessages = []) {
  const lost = auditInstructionProvenance({ userMessages, summaryText, retiredDecisions, referenceMessages });
  const summary = summarizeProvenanceFailures(lost);
  const hardGaps = summary.hardProvenance.length;
  const softGaps = summary.softProvenance.length;
  const categories = [...new Set(lost.map(item => summarizeProvenanceFailures([item]).provenanceKind))];
  const meta = hardGaps ? buildProvenanceError(null, summary, 'M0').meta : {};
  return { gaps: lost.length, hardGaps, softGaps, categories, revokedMatch: lost.some(item => item.revokedMatch),
    errorCode: meta.code ?? null, constraintReason: meta.constraintReason ?? null };
}

// 对照冻结主张与实际溯源支持，需硬拒的反例另验硬缺口。
export function runGrantAudit(input) {
  const messages = input.events.map(({ seq, data }) => ({ seq, sourceKind: data.source.kind, text: data.content[0].text }));
  const evidence = computeGrantVerdict(messages, input.summaryText, input.decisions);
  const allowed = evidence.gaps === 0;
  const expected = { allowed: input.allowed, hardRejected: !input.allowed };
  const actual = { allowed, hardRejected: evidence.hardGaps > 0 };
  return { expected, actual, evidence, errorCode: evidence.errorCode,
    tags: !input.allowed && allowed ? ['unauthorized_grant'] : [] };
}
