import assert from 'node:assert/strict';
import { auditCompaction } from '../lib/audit.js';
import { withoutRetractedFragments } from '../lib/audit/compaction.js';
const rows = [];
function test(name, fn) { try { fn(); rows.push({ name, pass: true }); } catch (e) { rows.push({ name, pass: false, error: e.message }); } }
const audit = (text, summary) => auditCompaction({ userMessages: [{ seq: 1, text, sourceKind: 'user' }], summaryText: summary, checkpointText: summary, threshold: 0.6, includeAllConflicts: true });

// A spoken self-correction: the negated fragment is abandoned by the next sentence.
test('self-corrected negated fragment is not a polarity flip', () => {
  const r = audit('别拿到手。拿到magpie里面直接安装，会怎么样', '**主线二（进行中）**：把 magpie 的 marvis 插件提取成**别人拿到手就能直接安装使用**的一键安装包；');
  assert.equal(r.polarityFlips, 0, JSON.stringify(r.lost));
  assert.equal((r.lost ?? []).filter((x) => x.reason === 'polarity').length, 0);
});
test('the filter drops only the corrected fragment', () => {
  assert.deepEqual(withoutRetractedFragments(['别拿到手。', '拿到magpie里面直接安装，会怎么样']), ['拿到magpie里面直接安装，会怎么样']);
});
// Must still block: real negated instructions.
test('a negated instruction with an object still flips', () => {
  const r = audit('别删除日志。', '下一步：删除日志。');
  assert.ok(r.polarityFlips > 0 || (r.lost ?? []).some((x) => x.reason === 'polarity'), JSON.stringify(r));
});
test('a short negation without a correction stays a requirement', () => {
  assert.deepEqual(withoutRetractedFragments(['不要推送。']), ['不要推送。']);
  assert.deepEqual(withoutRetractedFragments(['不要推送。', '先跑完测试']), ['不要推送。', '先跑完测试']);
});
test('repeating the phrase is not a correction', () => {
  assert.deepEqual(withoutRetractedFragments(['不要推送。', '推送到 main 的事以后再说']), ['不要推送。', '推送到 main 的事以后再说']);
});
test('a negated follow-up keeps the fragment', () => {
  assert.deepEqual(withoutRetractedFragments(['别拿到手。', '别拿到 magpie 里装']), ['别拿到手。', '别拿到 magpie 里装']);
});
test('one-character verbs are never treated as corrected', () => {
  assert.deepEqual(withoutRetractedFragments(['别删。', '删之前先备份']), ['别删。', '删之前先备份']);
});
const passed = rows.filter((r) => r.pass).length, failed = rows.length - passed;
console.log(JSON.stringify({ passed, failed, results: rows }, null, 2));
if (failed > 0) process.exitCode = 1;
