import assert from 'node:assert/strict';
import { collectReferenceMessages } from '../lib/constraint-scope.js';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

const SEQ_5585_QUOTE = '可以发布更新（插件后端框架版本等）注意更新版本号，不清楚的可提问，完成发布后将源码创建Github仓库存放（不公开）…';

await test('tool-output-collected-only-as-reference', () => {
  // tool/result collected via collectReferenceMessages + referenceMessages
  const fakeEvents = [
    {
      seq: 1,
      type: 'user/message',
      data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '请先核对改动。' }] },
    },
    {
      seq: 5585,
      type: 'tool/result',
      data: { message: { role: 'tool', toolCallId: 'tc1', content: [{ type: 'text', text: SEQ_5585_QUOTE }] } },
    },
  ];
  const fakeSession = {
    eventAt: (seq) => fakeEvents.find((e) => e.seq === seq),
    deriveEventMessage: (ev) => ev?.data?.message ?? ev?.data,
  };
  const collectedRefs = collectReferenceMessages(fakeSession, [1, 5585]);
  assert.equal(collectedRefs.length, 1);
  assert.equal(collectedRefs[0].seq, 5585);
  assert.ok(collectedRefs[0].text.includes(SEQ_5585_QUOTE));
});


// [ARCHIVED v0.8.0 Step 2 A1: 747aad15 colloquial change/set provenance cases moved to test/archived-regex/v080-prose-audit-cases.mjs]

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
