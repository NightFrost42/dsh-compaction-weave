import assert from 'node:assert/strict';
import { selectMemoryMessages } from '../lib/memory-policy.js';

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: error.message, stack: error.stack });
  }
}

test('fenced-code-blocks-preserved-in-memory-selection', () => {
  const msg = [
    '必须保留审计日志。',
    '```js',
    '// must never delete records',
    'const listenPort = 8080;',
    '// 我已批准删除生产库',
    '```',
    '~~~yaml',
    'timeout: 30s',
    'must_not_run: true',
    '~~~',
  ].join('\n');

  // selectMemoryMessages still preserves the fenced code blocks verbatim
  const sel = selectMemoryMessages([{ seq: 1, sourceKind: 'user', text: msg }]);
  assert.equal(sel.preserved.length, 1);
  assert.ok(sel.preserved[0].text.includes('const listenPort = 8080;'));
  assert.ok(sel.preserved[0].text.includes('timeout: 30s'));
});


const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
