// Preserve frozen input identities for the retired prose cases.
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
