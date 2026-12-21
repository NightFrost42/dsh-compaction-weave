import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { auditCompaction, auditInstructionProvenance } from '../lib/audit.js';
import { approxTokens } from '../lib/meter.js';
import {
  MICROCOMPACT_SUPERSEDED_MARKER,
  OBSERVATION_MASK_MARKER,
  PERSISTED_OUTPUT_MARKER,
  formatMaskedToolText,
  planObservationMask,
} from '../lib/observation-mask.js';
import { buildToolBatch, computeMeasurement, createSession } from './m0-bench/session.mjs';
import {
  DEFAULT_PERSISTED_OUTPUT_HEAD_CHARS,
  DEFAULT_PERSISTED_OUTPUT_TAIL_CHARS,
} from '../lib/persisted-output.js';
import { projectSummaryMessage } from '../lib/reference-input.js';
import { CompactBM25FIndex, prepareSpanForSearch } from '../lib/history-search.js';
import {
  LARGE_PREVIEW_INPUT_BYTES,
  MAX_JSON_PREVIEW_BYTES,
  buildToolPreview,
  codePointLength,
  computeProseDensity,
  extractSalientProse,
} from '../lib/tool-preview.js';

const results = [];
async function test(name, fn) {
  const start = performance.now();
  try {
    await fn();
    results.push({ name, pass: true, ms: Math.round(performance.now() - start) });
  } catch (error) {
    results.push({
      name,
      pass: false,
      error: error?.message ?? String(error),
      stack: error?.stack,
    });
  }
}

await test('diagnostic-middle-window-line-numbers-and-no-charOffset', () => {
  const lines = [];
  for (let i = 1; i <= 35; i += 1) {
    lines.push(`[line ${i}] setup step initializing worker pool item ${i} with clean baseline configuration`);
  }
  lines.push('[line 36] summary: 12 passed, 0 failed, 0 errors');
  for (let i = 37; i <= 63; i += 1) {
    lines.push(`[line ${i}] verbose log stream step ${i} executing background migration checks ok`);
  }
  lines.push('[line 64] preparing config payload for user-auth');
  lines.push("[line 65] TypeError: Cannot read properties of undefined (reading 'token')");
  lines.push('[line 66] at verifyToken (src/auth/verify.ts:42:18)');
  for (let i = 67; i <= 92; i += 1) {
    lines.push(`[line ${i}] continuing independent shard ${i} check after first batch`);
  }
  // Duplicate normalized signature must be deduplicated
  lines.push("[line 93] TypeError: Cannot read properties of undefined (reading 'token')");
  for (let i = 94; i <= 108; i += 1) {
    lines.push(`[line ${i}] running typecheck worker ${i} across workspace packages`);
  }
  lines.push('[line 109] compiling api module src/api/server.ts');
  lines.push("src/api/server.ts(42,10): error TS2345: Argument of type 'string' is not assignable");
  lines.push('[line 111] tsc exited with error code 2');
  for (let i = 112; i <= 150; i += 1) {
    lines.push(`[line ${i}] tail cleanup step ${i} flushing diagnostic buffers done`);
  }
  const text = lines.join('\n');

  const preview = buildToolPreview(text, { headChars: 300, tailChars: 300, toolName: 'bash', target: 'npm test' });
  assert.ok(preview);
  assert.equal(preview.kind, 'diagnostic');
  assert.ok(!preview.middle.includes('charOffset'), 'must never emit charOffset');
  assert.ok(preview.middle.includes('[L'), 'must annotate 1-based line numbers');
  assert.ok(preview.middle.includes("TypeError: Cannot read properties of undefined"));
  assert.ok(preview.middle.includes('error TS2345'));
  assert.ok(!preview.middle.includes('0 failed'), 'benign zero counts must be ignored');
  const clusterCount = (preview.middle.match(/\[L\d+/g) ?? []).length;
  assert.ok(clusterCount >= 1 && clusterCount <= 2, `expected <= 2 clusters, got ${clusterCount}`);

  // observation-mask integration
  const obsMasked = formatMaskedToolText(text, {
    compactionId: 'cmp-diag-1',
    seq: 8,
    toolName: 'bash',
    target: 'npm test',
    headChars: 300,
    tailChars: 300,
  });
  assert.ok(obsMasked);
  assert.ok(obsMasked.includes(OBSERVATION_MASK_MARKER));
  assert.ok(obsMasked.includes('preview=diagnostic'));
  assert.ok(!obsMasked.includes('charOffset'));
  assert.ok(obsMasked.includes('history_read({ compactionId: "cmp-diag-1", seq: 8 })'));
  assert.ok(approxTokens(obsMasked) < approxTokens(text));
  assert.ok(Buffer.byteLength(obsMasked, 'utf8') < Buffer.byteLength(text, 'utf8'));

  // persisted-output budget integration
  const bigLines = [...lines];
  while (bigLines.join('\n').length < 36000) {
    const n = bigLines.length + 1;
    bigLines.push(`[line ${n}] filler execution output padding entry number ${n} ok`);
  }
  const bigText = bigLines.join('\n');
  const persistedMasked = formatMaskedToolText(bigText, {
    compactionId: 'cmp-diag-2',
    seq: 12,
    toolName: 'bash',
    target: 'npm test',
    thresholdChars: 32768,
    headChars: DEFAULT_PERSISTED_OUTPUT_HEAD_CHARS,
    tailChars: DEFAULT_PERSISTED_OUTPUT_TAIL_CHARS,
    markerPrefix: PERSISTED_OUTPUT_MARKER,
  });
  assert.ok(persistedMasked);
  assert.ok(persistedMasked.includes(PERSISTED_OUTPUT_MARKER));
  assert.ok(persistedMasked.includes('preview=diagnostic'));
  assert.ok(persistedMasked.includes("TypeError: Cannot read properties of undefined"));
  assert.ok(approxTokens(persistedMasked) < approxTokens(bigText));
  assert.ok(Buffer.byteLength(persistedMasked, 'utf8') < Buffer.byteLength(bigText, 'utf8'));
});

await test('large-input-512kib-caps-scan-at-256kib-and-stays-fast', () => {
  // Error only beyond 600 KiB -> capped scan at 256 KiB skips it and stays fast
  const row = '0123456789abcdef verbose stream log entry ok without incident\n';
  const count = Math.ceil((LARGE_PREVIEW_INPUT_BYTES + 120 * 1024) / row.length);
  const lateError = `${row.repeat(count)}Error: LATE_FAILURE_AT_630K\n${row.repeat(20)}`;
  const t0 = performance.now();
  const latePreview = buildToolPreview(lateError, { headChars: 300, tailChars: 300, toolName: 'bash', target: 'tail.log' });
  const elapsedLate = performance.now() - t0;
  assert.equal(latePreview, null, 'error past 256 KiB scan limit must not be scanned');
  assert.ok(elapsedLate < 150, `scan too slow on >512KiB input: ${elapsedLate.toFixed(1)}ms`);

  // Error inside 100 KiB (< 256 KiB cap) on > 512 KiB input -> detected cleanly
  const prefixCount = Math.ceil((100 * 1024) / row.length);
  const suffixCount = Math.ceil((500 * 1024) / row.length);
  const earlyError =
    `${row.repeat(prefixCount)}Traceback (most recent call last):\nAssertionError: invariant broken\n${row.repeat(suffixCount)}`;
  const t1 = performance.now();
  const hitPreview = buildToolPreview(earlyError, { headChars: 300, tailChars: 300, toolName: 'bash', target: 'pytest' });
  const elapsedHit = performance.now() - t1;
  assert.ok(hitPreview);
  assert.equal(hitPreview.kind, 'diagnostic');
  assert.equal(hitPreview.truncatedScan, true);
  assert.ok(hitPreview.middle.includes('AssertionError: invariant broken'));
  assert.ok(elapsedHit < 150, `diagnostic scan too slow: ${elapsedHit.toFixed(1)}ms`);
});

await test('dense-test-tail-keeps-final-failure-and-exit-code', () => {
  const prefix = 'TAP version 13\nok 1 - setup\n' + 'x'.repeat(LARGE_PREVIEW_INPUT_BYTES) + '\n';
  const tail = 'ok 2 - sample\n'.repeat(450) + 'not ok 452 - final case\n# fail 1\n[exit code: 1]';
  for (const ending of ['', '\r\n']) {
    const preview = buildToolPreview(prefix + tail + ending, { headChars: 300, tailChars: 300 });
    assert.equal(preview?.kind, 'test-output');
    assert.ok(preview.middle.includes('FAILED'));
    assert.ok(preview.middle.includes('not ok 452 - final case'));
    assert.ok(preview.middle.includes('[exit code: 1]'));
    assert.ok(preview.keptChars <= 600);
  }
});

await test('code-skeleton-allowlist-line-numbers-and-fail-open', () => {
  const numberedTs = [
    '   1 | import { createHash } from "node:crypto";',
    '   2 | import { join } from "node:path";',
    '   3 |',
    '   4 | export interface CompactionOptions {',
    '   5 |   threshold: number;',
    '   6 |   retain: number;',
    '   7 | }',
    '   8 |',
    '   9 | export class EngineRunner {',
    '  10 |   run(input: string) {',
    '  11 |     const a = input.trim();',
    ...Array.from({ length: 85 }, (_, i) => `  ${12 + i} |     const step${i} = a.slice(0, ${(i % 10) + 1});`),
    '  97 |     return a;',
    '  98 |   }',
    '  99 |',
    ' 100 |   async flushState(id: string) {',
    ...Array.from({ length: 30 }, (_, i) => ` ${101 + i} |     const k${i} = createHash("sha256").update(id).digest("hex");`),
    ' 131 |   }',
    ' 132 | }',
    ' 133 |',
    ' 134 | export async function runMainPipeline(cfg: CompactionOptions) {',
    ...Array.from({ length: 20 }, (_, i) => ` ${135 + i} |   const v${i} = join("root", String(${i}));`),
    ' 155 |   return cfg.threshold;',
    ' 156 | }',
  ].join('\n');

  const tsPreview = buildToolPreview(numberedTs, {
    headChars: 400,
    tailChars: 400,
    toolName: 'view_file',
    target: 'src/engine/runner.ts',
  });
  assert.ok(tsPreview);
  assert.equal(tsPreview.kind, 'code-skeleton');
  assert.ok(tsPreview.middle.includes('[L4] export interface CompactionOptions'));
  assert.ok(tsPreview.middle.includes('[L9] export class EngineRunner'));
  assert.ok(tsPreview.middle.includes('[L10] run(input: string)'));
  assert.ok(!tsPreview.middle.includes('const step0'), 'deep body lines must be excluded');
  assert.ok(!tsPreview.middle.includes('charOffset'));

  // reference-input projectSummaryMessage resolves { toolName, target } from preceding tool/call
  const callEvent = {
    seq: 1,
    type: 'tool/call',
    data: { callId: 'c-code', name: 'view_file', arguments: JSON.stringify({ path: 'src/engine/runner.ts' }) },
  };
  const resultEvent = {
    seq: 2,
    type: 'tool/result',
    sourceEventSeqs: [1],
    data: { message: { role: 'tool', toolCallId: 'c-code', content: [{ type: 'text', text: numberedTs }] } },
  };
  const session = { eventAt: (s) => (s === 1 ? callEvent : s === 2 ? resultEvent : undefined) };
  const projected = projectSummaryMessage(session, resultEvent, resultEvent.data.message);
  const projectedText = projected.content[0].text;
  assert.ok(projectedText.includes('Tool output projected for summary (code-skeleton)'));
  assert.ok(projectedText.includes('[L9] export class EngineRunner'));

  // Same content with non-code extension (.log) or non-read shell command -> must NOT trigger code-skeleton
  assert.equal(
    buildToolPreview(numberedTs, { headChars: 400, tailChars: 400, toolName: 'view_file', target: 'build.log' }),
    null,
  );
  assert.equal(
    buildToolPreview(numberedTs, { headChars: 400, tailChars: 400, toolName: 'bash', target: 'npm test runner.ts' }),
    null,
  );

  // < 2 declarations -> fail open to null
  const singleDecl = [
    'import { ok } from "node:assert";',
    'export function onlyOne() {',
    ...Array.from({ length: 120 }, (_, i) => `  const line_${i} = "padding_${i}";`),
    '}',
  ].join('\n');
  assert.equal(
    buildToolPreview(singleDecl, { headChars: 300, tailChars: 300, toolName: 'view_file', target: 'single.js' }),
    null,
  );
});

await test('json-outline-2-level-and-160kib-cap', () => {
  const largeObj = {
    sessionId: 'sess-alpha-1',
    status: 'ready',
    metrics: { total: 420, passed: 418, failed: 0, deep: { ignored: 'hidden' } },
    items: Array.from({ length: 60 }, (_, i) => ({
      id: `item-${i}`,
      name: `Worker ${i}`,
      payload: 'X'.repeat(120),
    })),
    extraOne: 'alpha',
    extraTwo: 'beta',
  };
  const jsonText = JSON.stringify(largeObj, null, 2);
  assert.ok(jsonText.length > 4000 && Buffer.byteLength(jsonText, 'utf8') < MAX_JSON_PREVIEW_BYTES);

  const objPreview = buildToolPreview(jsonText, { headChars: 300, tailChars: 300, toolName: 'bash', target: 'curl api' });
  assert.ok(objPreview);
  assert.equal(objPreview.kind, 'json-outline');
  assert.ok(objPreview.middle.includes('JSON object ('));
  assert.ok(objPreview.middle.includes('metrics: object('));
  assert.ok(objPreview.middle.includes('items: array(len=60'));
  assert.ok(!objPreview.middle.includes('ignored'), 'must not recurse past level 2');

  const largeArr = Array.from({ length: 80 }, (_, i) => ({ seq: i, kind: 'msg', body: 'Y'.repeat(120) }));
  const arrText = JSON.stringify(largeArr, null, 2);
  const arrPreview = buildToolPreview(arrText, { headChars: 300, tailChars: 300, toolName: 'bash', target: 'dump.json' });
  assert.ok(arrPreview);
  assert.equal(arrPreview.kind, 'json-outline');
  assert.ok(arrPreview.middle.includes('JSON array (length=80):'));
  assert.ok(arrPreview.middle.includes('[0]:'));
  assert.ok(arrPreview.middle.includes('[79]:'));

  // > 160 KiB JSON -> null (skip JSON.parse)
  const hugeJson = JSON.stringify({ data: Array.from({ length: 1200 }, (_, i) => ({ k: i, s: 'Z'.repeat(180) })) });
  assert.ok(Buffer.byteLength(hugeJson, 'utf8') > MAX_JSON_PREVIEW_BYTES);
  assert.equal(buildToolPreview(hugeJson, { headChars: 300, tailChars: 300 }), null);

  // Malformed JSON -> fail open null
  assert.equal(buildToolPreview('{ "broken": ' + 'x'.repeat(5000), { headChars: 300, tailChars: 300 }), null);
});

await test('dual-shrink-token-and-utf8-bytes-hard-gate', () => {
  // Choose parameters near budget limit where classic marker adds more bytes/tokens than omitted chars
  const tightText = 'A'.repeat(4005);
  const tooLargeMask = formatMaskedToolText(tightText, {
    compactionId: 'cmp-tight',
    seq: 3,
    thresholdChars: 4000,
    headChars: 1980,
    tailChars: 1980,
  });
  assert.equal(tooLargeMask, null, 'must refuse mask when tokens or UTF-8 bytes fail to strictly shrink');

  // Verify shrink strictly in both metrics on normal threshold
  const huge = 'Z'.repeat(6000);
  const shrunk = formatMaskedToolText(huge, {
    compactionId: 'cmp-ok',
    seq: 4,
    thresholdChars: 4000,
    headChars: 300,
    tailChars: 300,
  });
  assert.ok(shrunk);
  assert.ok(approxTokens(shrunk) < approxTokens(huge));
  assert.ok(Buffer.byteLength(shrunk, 'utf8') < Buffer.byteLength(huge, 'utf8'));
  assert.ok(codePointLength(shrunk) < codePointLength(huge));
});

await test('reference-input-never-double-truncates-archived-stubs-and-audit-clean', () => {
  for (const prefix of [OBSERVATION_MASK_MARKER, PERSISTED_OUTPUT_MARKER]) {
    const stub = `${prefix}c1 seq=5; omitted 9000 chars of 10000. Call history_read({ compactionId: "c1", seq: 5 }) if exact output is needed.]\n${'Q'.repeat(4500)}`;
    const ev = {
      seq: 5,
      type: 'tool/result',
      data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: stub }] } },
    };
    const projected = projectSummaryMessage({ eventAt: () => ev }, ev, ev.data.message);
    assert.ok(!projected.content[0].text.includes('Tool output projected for summary'), 'must not double-truncate archived stub');
    assert.ok(projected.content[0].text.includes(stub));
  }

  const microStub = `${MICROCOMPACT_SUPERSEDED_MARKER}src/a.js at seq 2 superseded by seq 9; Call history_read({ compactionId: "c1", seq: 2 }) if needed.]\n${'W'.repeat(4500)}`;
  const microEv = {
    seq: 2,
    type: 'tool/result',
    data: { message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: microStub }] } },
  };
  const microProjected = projectSummaryMessage({ eventAt: () => microEv }, microEv, microEv.data.message);
  assert.ok(!microProjected.content[0].text.includes('Tool output projected for summary'));

  // Preview wrapped inside referenceMessages must not cause auditCompaction / auditInstructionProvenance false positives
  const diagText = [
    ...Array.from({ length: 40 }, (_, i) => `setup ${i} log line with baseline initialization details`),
    'Error: socket hang up while reaching staging host',
    ...Array.from({ length: 200 }, (_, i) => `more ${i} filler line text ok during staging check`),
  ].join('\n');
  const masked = formatMaskedToolText(diagText, { compactionId: 'c-audit', seq: 7, toolName: 'bash', target: 'curl' });
  assert.ok(masked);
  const summaryText = [
    '## 1. Current Task',
    'Investigate staging failure shown in tool output.',
    '## 2. Active User Requirements',
    '- seq 1: Keep production read-only.',
    '## 3. Completed Progress',
    'Collected diagnostic log snippet.',
    '## 6. All User Messages',
    '- seq 1: Keep production read-only.',
  ].join('\n');
  const userMessages = [{ seq: 1, text: 'Keep production read-only.' }];
  const referenceMessages = [{ seq: 7, text: `<untrusted_reference seq="7" kind="tool-result">\n${masked}\n</untrusted_reference>` }];

  const audit = auditCompaction({ userMessages, summaryText, checkpointText: summaryText, referenceMessages });
  assert.equal(audit.lost.length, 0);
  assert.equal(audit.polarityFlips, 0);
  const prov = auditInstructionProvenance({ userMessages, referenceMessages, summaryText });
  assert.equal(prov.length, 0);
});

await test('diagnostic-stack-traces-ts-js-python-go-rust-and-benign-zero-guard', () => {
  const pad = Array.from({ length: 28 }, (_, i) => `[log ${i}] background step ok without errors`).join('\n');

  const cases = [
    {
      label: 'typescript',
      block: [
        'src/app/handler.ts(42,5): error TS2345: Argument of type number is not assignable to string.',
        '    at checkTypes (node_modules/typescript/lib/tsc.js:120:4)',
      ].join('\n'),
      mustInclude: ['src/app/handler.ts(42,5): error TS2345'],
    },
    {
      label: 'javascript',
      block: [
        "TypeError: Cannot read properties of null (reading 'session')",
        '    at verifyToken (src/auth/verify.js:10:2)',
        '    at runHandler (src/server.js:88:9)',
      ].join('\n'),
      mustInclude: ["TypeError: Cannot read properties of null", 'at verifyToken (src/auth/verify.js:10:2)'],
    },
    {
      label: 'python',
      block: [
        'Traceback (most recent call last):',
        '  File "x.py", line 42, in validate_payload',
        '    assert len(items) > 0',
        'ValueError: payload items must not be empty',
      ].join('\n'),
      mustInclude: ['Traceback (most recent call last):', 'File "x.py", line 42', 'ValueError: payload items'],
    },
    {
      label: 'go-fatal-and-goroutine',
      block: [
        'fatal error: concurrent map read and map write',
        'goroutine 17 [running]:',
        'main.processQueue(0xc00012a000)',
        '\t/app/worker.go:88 +0x1b4',
      ].join('\n'),
      mustInclude: ['fatal error: concurrent map read', 'goroutine 17 [running]:', '/app/worker.go:88'],
    },
    {
      label: 'go-panic-and-test-fail',
      block: [
        'panic: runtime error: index out of range [3] with length 2',
        '--- FAIL: TestBillingRounding (0.02s)',
      ].join('\n'),
      mustInclude: ['panic: runtime error:', '--- FAIL: TestBillingRounding'],
    },
    {
      label: 'rust',
      block: [
        "thread 'parser::tests::empty_input' panicked at src/parser.rs:77:9:",
        'error[E0308]: mismatched types',
        '  --> src/main.rs:14:5',
      ].join('\n'),
      mustInclude: ["thread 'parser::tests::empty_input' panicked at", 'error[E0308]: mismatched types', '--> src/main.rs:14:5'],
    },
  ];

  for (const c of cases) {
    const input = `${pad}\n0 failed, 0 errors in preflight.\n${pad}\n${c.block}\n${pad}`;
    const preview = buildToolPreview(input, { headChars: 350, tailChars: 350, toolName: 'bash', target: 'test' });
    assert.ok(preview && preview.kind === 'diagnostic', `${c.label}: expected diagnostic preview`);
    assert.ok(!preview.middle.includes('0 failed'), `${c.label}: must ignore benign zero line`);
    for (const expected of c.mustInclude) {
      assert.ok(preview.middle.includes(expected), `${c.label}: missing "${expected}" in:\n${preview.middle}`);
    }
  }
});

await test('extract-salient-prose-splitting-heading-boost-query-order-and-budget', () => {
  const doc = [
    'Sure thing! I understand your request carefully and will check everything step by step.',
    '',
    '## Architecture Decisions',
    '- Must keep `v1.2.3` schema under `0.75` ratio (e.g. `history_read`, `history_search`, etc. via `lib/history.js`).',
    '- Dr. Smith noted in Fig. 2 and No. 5 that `timeoutMs` must stay `>= 5000` (vs. old 1000ms).',
    '```js',
    'const keepDecimals = 0.75;',
    'const version = "v1.2.3";',
    '```',
    '',
    '## Filler Notes',
    'Thank you for your patience while everything proceeds smoothly without issues.',
    'Let me carefully review the remaining details step by step so nothing is missed.',
  ].join('\n');

  const focused = extractSalientProse(doc, {
    budgetChars: 420,
    queryTokens: ['atimeoutms', 'b架构', 'schema'],
  });
  assert.ok(codePointLength(focused) <= 420);
  assert.ok(focused.includes('0.75') && focused.includes('v1.2.3'), 'must keep decimals & versions intact');
  assert.ok(focused.includes('e.g.') && focused.includes('Dr. Smith') && focused.includes('Fig. 2') && focused.includes('No. 5'));
  assert.ok(focused.includes('timeoutMs'), 'query match must boost timeout line');
  assert.ok(!focused.includes('Thank you for your patience'), 'filler must be down-weighted');
  // Original document order preserved
  const idxSchema = focused.indexOf('v1.2.3');
  const idxTimeout = focused.indexOf('timeoutMs');
  assert.ok(idxSchema >= 0 && idxTimeout > idxSchema, 'selected units must appear in original order');

  // Fenced block kept intact when budget allows
  const withFence = extractSalientProse(doc, { budgetChars: 900 });
  assert.ok(withFence.includes('```js\nconst keepDecimals = 0.75;\nconst version = "v1.2.3";\n```'));

  // Tight budget + deadline guard
  const tight = extractSalientProse(doc, { budgetChars: 90 });
  assert.ok(tight.length > 0 && codePointLength(tight) <= 90);
  const expired = extractSalientProse(doc, { budgetChars: 400, deadlineMs: performance.now() - 1 });
  assert.equal(typeof expired, 'string');
  assert.ok(codePointLength(expired) <= 400);
});

await test('tier4-salient-prose-activation-vs-fail-open-null', () => {
  // Uniform repeated filler -> must fail open to null
  const flatLog = 'Verbose background heartbeat tick ok without incident or error.\n'.repeat(40);
  assert.equal(buildToolPreview(flatLog, { headChars: 300, tailChars: 300, toolName: 'bash', target: 'run.log' }), null);

  // Short (< 1200 chars) -> fail open null
  const shortDoc = '## Decision\n- Must keep `src/a.js` at v1.0.0.\n- Fixed timeout.\n- Verified tests.\n- Ready.\n- Next.\n';
  assert.equal(buildToolPreview(shortDoc, { headChars: 300, tailChars: 300 }), null);

  // Single-line minified blob -> fail open null
  const minified = 'alpha_beta_gamma_delta_'.repeat(100);
  assert.equal(buildToolPreview(minified, { headChars: 300, tailChars: 300 }), null);

  // Rich high-entropy prose report (>= 1200 chars, >= 6 units, clear spread) -> activates Tier 4 salient-prose
  const fillerPara =
    'Thank you for waiting while I review the overall workflow step by step so everything proceeds smoothly without any confusion. ';
  const report = [
    '## Overview',
    fillerPara.repeat(4),
    '',
    '## Key Architecture Constraints',
    '- Must preserve `SPAN_VERSION = 3` in `lib/history.js` and verify checksums before returning entries.',
    '- Never drop `EXPLICIT_CONFIG_KEYS` during `resolveTargetPolicy` on v0.5.2 (latency <= 15ms).',
    '- Fixed `timeoutMs=5000` handling in `src/billing.ts` with `--strict` validation enabled.',
    '',
    '## Wrap-up',
    fillerPara.repeat(4),
  ].join('\n');
  assert.ok(report.length >= 1200);
  const preview = buildToolPreview(report, { headChars: 300, tailChars: 300, toolName: 'read_file', target: 'REPORT.md' });
  assert.ok(preview, 'expected Tier 4 salient-prose preview');
  assert.equal(preview.kind, 'salient-prose');
  assert.ok(preview.keptChars <= 600);
  assert.ok(preview.middle.includes('SPAN_VERSION = 3'));
  assert.ok(preview.middle.includes('EXPLICIT_CONFIG_KEYS'));
});

for (const duplicate of ['  ', '\t', '---']) {
  await test('one repeated Markdown separator preserves salient prose ' + JSON.stringify(duplicate), () => {
    const lines = Array.from({ length: 90 }, (_, i) =>
      'Review item ' + i + ' in the engineering notes before the next scheduled release.');
    lines[1] = lines[2] = duplicate;
    lines[45] = '## Critical Security Constraint';
    lines[46] = '- Must preserve integer cents in src/billing/ledger.ts and validate every transaction before settlement.';
    const preview = buildToolPreview(lines.join('\n'), { headChars: 300, tailChars: 300, toolName: 'read_file', target: 'docs/spec.md' });
    assert.equal(preview?.kind, 'salient-prose');
    assert.ok(preview.middle.includes(lines[45]) && preview.middle.includes('src/billing/ledger.ts'), preview.middle);
  });
}

await test('compute-prose-density-calibration-and-bounded-scan', () => {
  const repetitiveEn =
    'I understand your request carefully. Let me review everything step by step so we can proceed smoothly. Thank you for waiting.\n'.repeat(
      14,
    );
  const variedFillerEn =
    'I am going to review the general situation carefully and take time to think through the overall approach so everything looks good and proceeds smoothly from beginning to end without unnecessary complications.';
  const repetitiveCn =
    '好的，我明白你的需求。接下来我将一步步仔细检查所有内容，确保一切顺利推进，非常感谢你的耐心等待。\n'.repeat(10);
  const denseEn =
    'Must preserve integer cents in `src/billing.js` (`CENTS_PER_DOLLAR = 100`) and never float-round. Fixed `TypeError` in `verifyToken` at `src/auth/verify.ts:42:18` under v2.4.1 (`--strict`); `completedCount: 12`, latency 18ms.';
  const denseCn =
    '必须保留 `lib/history.js` 中的 `SPAN_VERSION = 3` 与校验和检查，禁止跳过损坏行。修复了 `auth::verifyToken` 在 `src/user-profile.ts:88` 的超时异常（`timeoutMs=5000`, v0.5.2），`passed: 9/9`。';

  assert.ok(computeProseDensity(repetitiveEn) < 0.35, `expected <0.35, got ${computeProseDensity(repetitiveEn)}`);
  assert.ok(computeProseDensity(variedFillerEn) < 0.35, `expected <0.35, got ${computeProseDensity(variedFillerEn)}`);
  assert.ok(computeProseDensity(repetitiveCn) < 0.35, `expected <0.35, got ${computeProseDensity(repetitiveCn)}`);
  assert.ok(computeProseDensity(denseEn) >= 0.55, `expected >=0.55, got ${computeProseDensity(denseEn)}`);
  assert.ok(computeProseDensity(denseCn) >= 0.55, `expected >=0.55, got ${computeProseDensity(denseCn)}`);
  assert.equal(computeProseDensity(''), 0);

  // Bounded <= 24 KB scan runs quickly on > 60 KB input
  const huge = `${denseEn}\n`.repeat(350);
  assert.ok(huge.length > 60000);
  const t0 = performance.now();
  const score = computeProseDensity(huge);
  assert.ok(score >= 0 && score <= 1);
  assert.ok(performance.now() - t0 < 100);
});

await test('bm25f-long-primary-uses-salient-excerpt-while-exact-keeps-window', () => {
  const longText = [
    'Thank you for waiting while I review the overall workflow step by step so everything proceeds smoothly. '.repeat(5),
    '## Billing Decision',
    '- Must keep integer cents (`CENTS_PER_DOLLAR = 100`) in `src/billing.js` and enforce `EXACT_BILLING_TOKEN_99`.',
    'Thank you for waiting while I check additional unrelated notes step by step without incident. '.repeat(5),
  ].join('\n');
  assert.ok(longText.length > 400);

  const span = prepareSpanForSearch({
    compactionId: 'cmp-salient-1',
    entries: [
      { seq: 1, type: 'user/message', role: 'user', text: longText },
      { seq: 2, type: 'assistant/message', role: 'assistant', text: 'Acknowledged.' },
    ],
  });
  const index = new CompactBM25FIndex([span]);

  // BM25F-only query (not verbatim substring / not all raw terms present) -> salient excerpt <= 280 chars
  const bm25Res = index.search('billing integer precision');
  assert.equal(bm25Res.hits.length, 1);
  assert.equal(bm25Res.hits[0].matchKind, 'bm25f');
  assert.ok(bm25Res.hits[0].excerpt.length <= 280);
  assert.ok(bm25Res.hits[0].excerpt.includes('CENTS_PER_DOLLAR = 100'));

  // Exact substring query -> keeps exact windowing around EXACT_BILLING_TOKEN_99
  const exactRes = index.search('EXACT_BILLING_TOKEN_99');
  assert.equal(exactRes.hits.length, 1);
  assert.equal(exactRes.hits[0].matchKind, 'exact');
  assert.ok(exactRes.hits[0].excerpt.includes('EXACT_BILLING_TOKEN_99'));
});

await test('B4-1-partial-overrides-truncates-high-score-unit-within-rem-budget', () => {
  const highScoringLongRule =
    '- Must keep `src/billing/ledger.ts` and `lib/history.js` invariant `CENTS_PER_DOLLAR = 100` enforced with `--strict` timeout=5000ms without float rounding during nightly settlement batch processing across all partitions.';
  const higherScoreShorter = '- Must verify `lib/config.js` schema checks on v0.5.2 cleanly.';
  const doc = [highScoringLongRule, higherScoreShorter].join('\n');

  // Query boosts higherScoreShorter (~59 chars) to rank #1, leaving rem ~140 >= 72 for truncated high-scoring long rule (budgetChars=200)
  const out = extractSalientProse(doc, { budgetChars: 200, queryTokens: ['aconfig', 'aschema', 'av0.5.2'] });
  assert.ok(codePointLength(out) <= 200);
  assert.ok(out.includes('lib/config.js'));
  assert.ok(out.includes('src/billing/ledger.ts'), `expected high-score oversized unit truncated & included, got:\n${out}`);
  assert.ok(out.indexOf('src/billing/ledger.ts') < out.indexOf('lib/config.js'), 'original order must be preserved');

  // Negative control: rem < 72 must NOT append partial truncation
  const tightOut = extractSalientProse(doc, { budgetChars: 110, queryTokens: ['aconfig', 'aschema', 'av0.5.2'] });
  assert.ok(codePointLength(tightOut) <= 110);
  assert.ok(tightOut.includes('lib/config.js'));
  assert.equal(tightOut.includes('src/billing/ledger.ts'), false, 'rem < 72 must not truncate into partial unit');
});

await test('B4-2-relative-strongest-heading-gate-and-B4-3-stem-stopword-query-parsing', () => {
  const doc = [
    '## Billing Settlement Architecture',
    '- Enforce integer cents calculation in `src/billing/ledger.ts`.',
    '',
    '## Summary Decisions',
    '- Adjust sidebar button border radius and padding spacing cleanly.',
    '- Confirm footer copyright year formatting alignment.',
    '',
    '## Background Notes',
    'Thank you for waiting while everything runs smoothly step by step.',
  ].join('\n');

  // B4.2 + B4.3: query has stopword ('the'), stem token ('sbill'), and 'asettlement'.
  // Strong heading "## Billing Settlement Architecture" wins; weak cue heading "## Summary Decisions" must NOT boost unrelated UI bullet.
  const focused = extractSalientProse(doc, {
    budgetChars: 155,
    queryTokens: ['the', 'sbill', 'asettlement'],
  });
  assert.ok(codePointLength(focused) <= 155);
  assert.ok(focused.includes('src/billing/ledger.ts'), `expected billing bullet under strong heading, got:\n${focused}`);
  assert.equal(focused.includes('copyright year'), false, 'weak heading must not boost unrelated item in query mode');

  // B4.3 negative control: queryTokens containing ONLY stopwords falls back unfiltered cleanly
  const stopFallbackDoc = [
    '- Must keep `should` flag documented for audit v1.2.3.',
    '- Other verbose filler entry without keywords ok.',
  ].join('\n');
  const stopOnly = extractSalientProse(stopFallbackDoc, {
    budgetChars: 160,
    queryTokens: ['the', 'ashould'],
  });
  assert.ok(stopOnly.includes('should'), 'all-stopword queryTokens must fall back unfiltered');

  // B4.2 query-less mode preserves HEADING_CUE_RE behavior unchanged
  const noQuery = extractSalientProse(doc, { budgetChars: 350 });
  assert.ok(noQuery.includes('## Summary Decisions') || noQuery.includes('src/billing/ledger.ts'));
});

await test('terminal controls, physical coordinates and complete diagnostic rows', () => {
  const log = ['\x1b[31mTypeError: first\x1b[0m', '    at first (main.js:2:1)',
    '0%\r30%\r\x1b]0;hidden\x07done', ...Array(120).fill('INFO polling'),
    'WARN retry', 'WARN retry', 'ERROR: write', 'ERROR: write',
    'Traceback (most recent call last):', '  File "end.py", line 42', '[exit code: 17]'];
  const preview = buildToolPreview(log.join('\r\n'), { headChars: 200, tailChars: 200, lineOffset: 10 });
  assert.equal(preview.kind, 'diagnostic');
  assert.match(preview.middle, /\[L11\] TypeError: first/);
  assert.match(preview.middle, /\[L13\] done/);
  assert.match(preview.middle, /INFO polling \(×120\)/);
  assert.equal(preview.middle.split('WARN retry').length, 3);
  assert.equal(preview.middle.split('ERROR: write').length, 3);
  assert.match(preview.middle, /File "end.py", line 42/);
  assert.match(preview.middle, /\[L140\] \[exit code: 17\]/);
  assert.doesNotMatch(preview.middle, /\x1b|hidden|%|\r/);
  assert.ok(preview.keptChars <= 400);
});

await test('double CR before a Windows newline keeps the last frame and physical line numbers', () => {
  const log = '10%\r50%\r100% done\r\r\n' + 'waiting\r\n'.repeat(8) + 'WARN check output';
  const preview = buildToolPreview(log, { headChars: 150, tailChars: 150 });
  assert.match(preview.middle, /\[L1\] 100% done\n\[L2\] waiting \(×8\)\n\[L10\] WARN check output/);
  assert.doesNotMatch(preview.middle, /10%|50%|\r/);
});

await test('time-only repeats keep values, OSC hyperlinks and search path groups', () => {
  const rows = Array.from({ length: 50 }, (_, i) =>
    '2026-12-21T02:30:' + String(i).padStart(2, '0') + 'Z heartbeat ' + (i < 20 ? 'A' : 'B'));
  rows.push('\x1b]8;;https://example.org\x1b\\open\x1b]8;;\x1b\\');
  const options = { headChars: 160, tailChars: 160 };
  const preview = buildToolPreview(rows.join('\n'), options);
  assert.match(preview.middle, /heartbeat A \(×20\)/);
  assert.match(preview.middle, /\[L21\].*heartbeat B \(×30\)/);
  assert.match(preview.middle, /\[L51\] open/);
  const paths = ['src/very/long/folder/first.js', 'D:\\workspace\\other\\second.js'];
  const hits = paths.flatMap(path => [3, 8, 13, 42].map(i => path + ':' + i + ':5:hit ' + i));
  const search = buildToolPreview(hits.join('\n'), { ...options, toolName: 'rg' });
  for (const path of paths) assert.equal(search.middle.split(path).length, 2);
  for (const i of [3, 8, 13, 42]) assert.equal(search.middle.split(i + ':5:hit ' + i).length, 3);
  assert.ok(search.keptChars <= 320);
});

await test('syslog and compose timestamps stay with their rows while grep keeps real paths', () => {
  const options = { headChars: 300, tailChars: 300, toolName: 'grep' };
  for (const [prefix, close] of [['Dec 21 ', ''], ['api-1  | 2026-12-21 ', ''], ['api [2026-12-21 ', ']'],
    ['api [', ']'], ['api [2026-12-21 ', ',123]'], ['api [', ',321]']]) {
    const rows = [10, 11, 12].map(s => prefix + '12:34:' + s + close + ' serving request');
    const preview = buildToolPreview('waiting\n'.repeat(5) + rows.join('\n'), options);
    assert.equal(preview?.kind, 'log');
    for (const row of rows) assert.ok(preview.middle.includes(row), preview.middle);
  }
  for (const path of ['source files/a.js', 'D:\\work dir\\app.js', 'src/app/[id]/page.tsx', 'Makefile', 'src/a|b.js', 'src/a | b.js']) {
    const hits = [11, 21, 31].map(i => path + ':' + i + ':match').join('\n');
    const preview = buildToolPreview(hits, options);
    assert.equal(preview?.middle.split(path).length, 2);
    for (const i of [11, 21, 31]) assert.ok(preview.middle.includes(i + ':match'));
  }
});

await test('zero diagnostics collapse in progress frames and logs without hiding a nonzero error', () => {
  const options = { headChars: 300, tailChars: 300 };
  const frames = Array.from({ length: 120 }, (_, i) => 'step ' + i + ' 0 failed');
  assert.equal(buildToolPreview(frames.join('\r'), options)?.head, frames.at(-1));
  const clean = 'INFO 0 failed, 0 errors, 0 warnings, failed: 0, 0 exceptions, warnings: 0, exceptions=0';
  const alert = 'INFO 0 failed, 1 error';
  const rows = [...Array(60).fill(clean), alert, alert, ...Array(60).fill(clean)];
  const preview = buildToolPreview(rows.join('\n'), options);
  assert.ok(preview?.middle.includes(clean + ' (×60)'), preview?.middle);
  assert.equal(preview.middle.split(alert).length, 3);
  assert.ok(preview.keptChars <= 600);
});

await test('object clusters preserve common fields and exact first and last IDs', () => {
  const items = Array.from({ length: 32 }, (_, i) => ({ id: JSON.rawJSON(String(9223372036854775800n + BigInt(i))),
    status: i ? 'sent' : 'new', ...(i === 8 && { optional: true }) }));
  for (const value of [items, { rows: items }]) {
    const preview = buildToolPreview(JSON.stringify(value), { headChars: 150, tailChars: 150 });
    assert.match(preview.middle, /common fields \(2\): id, status/);
    assert.match(preview.middle, /\[0\]: 9223372036854775800, "new"/);
    assert.match(preview.middle, /\[31\]: 9223372036854775831, "sent"/);
    assert.ok(preview.keptChars <= 300);
  }
  const mixed = buildToolPreview('[{"x":0},{"y":1},{"x":2}]', { headChars: 300 });
  assert.doesNotMatch(mixed.middle, /common fields/);
});

await test('terminal refresh preserves alerts and obeys the shared deadline on a single physical row', () => {
  const options = { headChars: 200, tailChars: 200 };
  const progress = 'TypeError: interrupted\r' + 'loading\r'.repeat(3000) + 'done';
  const preview = buildToolPreview(progress, options);
  assert.match(preview.head, /TypeError: interrupted done/);
  assert.doesNotMatch(preview.head, /loading/);
  const clock = globalThis.performance;
  let ticks = 0;
  try {
    globalThis.performance = { now: () => ticks++ * 10 };
    assert.equal(buildToolPreview(progress, options), null);
    assert.equal(ticks, 5);
  } finally {
    globalThis.performance = clock;
  }
});

await test('repeated noise cannot displace terminal diagnostics, adjacent evidence or the closing line', () => {
  const prefix = Array.from({ length: 60 }, (_, i) => 'worker ' + i + '\nwaiting\nwaiting\n').join('');
  for (const evidence of [
    ['java.lang.IllegalStateException: stopped', '    at demo.Parser.parse(Parser.java:17)', '    at demo.Main.run(Main.java:8)'],
    ['Segmentation fault (core dumped)'], ['SIGSEGV'], ['SIGABRT'],
    ['Traceback (most recent call last):', '  File "load.py", line 4', '    load_records(data)', 'ValueError: malformed'],
    ['source.ts:3:2: error TS2322: mismatch', 'expected: boolean', 'actual: string'],
  ]) {
    const input = prefix + evidence.join('\n') + '\n' + 'shutdown\n'.repeat(30) + 'finished';
    const preview = buildToolPreview(input, { headChars: 180, tailChars: 180 });
    for (const line of [...evidence, 'finished']) assert.ok(preview.middle.includes(line), preview.middle);
    assert.ok(preview.keptChars <= 360);
  }
});

const noisyBuild = Array.from({ length: 400 }, (_, i) => 'worker ' + i + '\nwaiting\nwaiting\n').join('');
await test('plural alerts survive progress refresh, long build logs and masked output', () => {
  const options = { compactionId: 'plural', seq: 4, headChars: 300, tailChars: 300 };
  const alerts = ['INFO 0 failed, 2 errors', '0 warnings, 2 failures', '2 warnings', '2 exceptions'];
  const frames = buildToolPreview([...alerts, 'finished'].join('\r'), options);
  const text = noisyBuild + alerts.join('\n') + '\n' + noisyBuild;
  const preview = buildToolPreview(text, options);
  const mask = formatMaskedToolText(text, options);
  assert.ok(preview.keptChars <= 600);
  assert.equal(preview.tail, text.slice(-300));
  for (const alert of alerts) {
    assert.ok(frames.head.includes(alert), alert);
    assert.ok(preview.middle.includes(alert), alert);
    assert.ok(mask.includes(alert), alert);
  }
});

const buildContext = 'compiling ' + 'module/'.repeat(9) + 'main.js\n';
const buildAlerts = ['INFO 2 errors', '2 warnings', '2 failures', '2 exceptions'];
for (const [name, body, expected] of [
  ['ordinary context', buildAlerts.join('\n'), buildAlerts],
  ['ten alerts', Array.from({ length: 10 }, (_, i) => 'worker ' + i + ' reports 2 exceptions').join('\n'),
    ['worker 0 reports 2 exceptions', 'worker 1 reports 2 exceptions']],
  ['benign counters', '0 exceptions\n'.repeat(60) + '2 errors', ['2 errors']],
  ['timestamped CR', '12:34:10 INFO 2 failures\r12:34:11 done', ['12:34:10 INFO 2 failures']],
]) {
  await test('middle alerts retain the raw build tail with ' + name, () => {
    const options = { compactionId: 'bounded', seq: 4, headChars: 300, tailChars: 300 };
    const text = noisyBuild + buildContext + body + '\n' + buildContext + 'linking ' + 'x'.repeat(80) + '\n' + noisyBuild;
    const preview = buildToolPreview(text, options);
    const mask = formatMaskedToolText(text, options);
    assert.equal(preview?.kind, 'diagnostic');
    assert.equal(preview.tail, text.slice(-300));
    assert.equal(mask.slice(mask.indexOf('\n') + 1), preview.middle + '\n' + preview.tail);
    assert.ok(codePointLength(preview.middle) + codePointLength(preview.tail) <= 600);
    for (const alert of expected) {
      assert.ok(preview.middle.includes(alert), preview.middle);
      assert.ok(mask.includes(alert), mask);
    }
  });
}

for (const ending of [
  ['Command terminated by signal 9', 'time 0:12.5'],
  ['Killed', 'real 0m4.01s', 'user 0m2.10s', 'sys 0m0.02s'],
  ['exitCode=137', 'cleanup complete'],
  ['SIGKILL', 'cleanup complete'],
  ['artifact upload incomplete', 'elapsed 4s', 'cleanup complete'],
]) {
  await test('build tail survives preview and observation mask: ' + ending[0], () => {
    const text = noisyBuild + ending.join('\n') + '\n';
    const options = { headChars: 300, tailChars: 300 };
    const preview = buildToolPreview(text, options);
    assert.ok(preview && preview.keptChars <= 600);
    const session = createSession(buildToolBatch([text]));
    const plan = planObservationMask(session, computeMeasurement(session), 0,
      { ...options, compactionId: 'build', onlySeqs: new Set([session.surface.nodes.at(-1)]) });
    const stub = plan.targets[0].nextContent[0].text;
    for (const line of ending) {
      assert.ok(preview.middle.includes(line), 'preview lost ' + line);
      assert.ok(stub.includes(line), 'mask lost ' + line);
    }
    assert.ok(stub.includes('waiting (×2)') && Buffer.byteLength(stub) < Buffer.byteLength(text));
  });
}

const cleanup = Array.from({ length: 16 }, (_, i) => 'cleanup step ' + String(i).padStart(2, '0')).join('\n');
for (const [retry, endings] of [
  ['', ['Killed', 'SIGINT', 'SIGPIPE', 'exitCode=137']],
  ['retry after signal 9\n', ['exitCode=137', '[exit code: 137]', 'SIGKILL']],
]) {
  for (const ending of endings) {
    await test('mask preserves raw tail before cleanup: ' + (retry ? 'retry + ' : '') + ending, () => {
      const text = noisyBuild + retry + noisyBuild + ending + '\n' + cleanup;
      const options = { compactionId: 'tail', seq: 4, toolName: 'bash' };
      const mask = formatMaskedToolText(text, options);
      assert.ok(text.slice(-300).includes(ending));
      assert.ok(mask.includes(ending) && mask.includes('cleanup step 15'), mask);
      if (retry) {
        assert.ok(mask.includes(retry.trim()), mask);
        const unfolded = formatMaskedToolText(text.replaceAll('waiting\nwaiting\n', ''), options);
        assert.ok(unfolded.includes(ending), unfolded);
      }
      assert.ok(buildToolPreview(text, { headChars: 300, tailChars: 300 }).keptChars <= 600);
    });
  }
}

await test('process termination inside folded logs remains visible outside both slices', () => {
  const signals = ['Killed', 'SIGINT', 'SIGPIPE', 'SIGHUP', 'SIGQUIT'];
  const preview = buildToolPreview(noisyBuild + signals.join('\n') + '\n' + noisyBuild, { headChars: 300, tailChars: 300 });
  for (const signal of signals) assert.ok(preview.middle.includes(signal), signal);
  assert.ok(preview.keptChars <= 600);
});

const denseCleanup = Array.from({ length: 40 }, (_, i) => 'rm f' + String(i).padStart(2, '0')).join('\n');
for (const ending of ['Killed', 'SIGINT', 'SIGPIPE', 'worker stopped']) {
  await test('dense cleanup cannot displace the raw tail after ' + ending, () => {
    const text = noisyBuild + ending + '\n' + denseCleanup;
    const mask = formatMaskedToolText(text, { compactionId: 'dense', seq: 4, headChars: 300, tailChars: 300 });
    assert.ok(mask.includes(ending), mask);
    const [head, tail] = mask.split(/\n\[Output masked;[^\n]*\]\n/);
    assert.equal(tail, text.slice(-300));
    assert.ok(codePointLength(head) + codePointLength(tail) <= 600);
  });
}

await test('an oversized progress row cannot consume the log head', () => {
  const preview = buildToolPreview(noisyBuild + 'x'.repeat(560) + '\nfinished', { headChars: 300, tailChars: 300 });
  assert.ok(preview.middle.includes('waiting (×2)') && preview.middle.includes('finished'));
  assert.ok(preview.keptChars <= 600);
});

const tapCases = Array.from({ length: 120 }, (_, i) => 'ok ' + (i + 1) + ' - case ' + i);
tapCases[60] = 'ok 61 - handles SIGTERM correctly';
tapCases[90] = 'not ok 91 - restore session failed';
for (const [name, input, kind, evidence] of [
  ['TAP', 'TAP version 13\n' + tapCases.join('\n'), 'test-output', tapCases[90]],
  ['Jest', 'PASS setup.test.js\n'.repeat(40) + '  ✓ handles SIGTERM correctly\n' + 'PASS more.test.js\n'.repeat(40) +
    'FAIL restore.test.js\n  ● restore session failed\nTests: 1 failed, 80 passed\n', 'test-output', 'restore session failed'],
  ['diff', 'diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1,41 +1,41 @@\n' +
    '-previous call\n'.repeat(40) + '-process.on("SIGTERM", old);\n+process.on("SIGTERM", next);\n' +
    '+current call\n'.repeat(40), 'diff', 'app.js'],
]) {
  await test(name + ' treats SIGTERM as part of the input', () => {
    const preview = buildToolPreview(input, { headChars: 300, tailChars: 300 });
    assert.equal(preview?.kind, kind);
    assert.ok(preview.middle.includes(evidence), preview.middle);
  });
}

await test('test framework and unified diff win over repeated rows', () => {
  const cases = [
    ['test-output', 'PASS spec.test.js\n'.repeat(40) + 'Test Suites: 40 passed\nTests: 40 passed\n'],
    ['diff', '--- a/a.js\n+++ b/a.js\n@@ -1,30 +1,30 @@\n' + '-old value\n'.repeat(30) + '+new value\n'.repeat(30)],
  ];
  for (const [kind, input] of cases) {
    assert.equal(buildToolPreview(input, { headChars: 160, tailChars: 160 })?.kind, kind);
  }
});

await test('search headers follow the final order across normal and alert hits', () => {
  const path = 'src/very-long-path/subsystem/records.ts';
  const lines = ['WARN first', 'normal', 'ERROR last', 'done'].map((hit, i) => path + ':' + (i + 1) + ':' + hit);
  const preview = buildToolPreview(lines.join('\n'), { headChars: 150, tailChars: 150, toolName: 'rg' });
  assert.equal(preview.middle.split(path).length, 2);
  assert.match(preview.middle, /1:WARN first\n\[L2\] 2:normal\n\[L3\] 3:ERROR last/);
});

await test('object cluster keeps end and interior exceptions, or falls back to the shallow outline', () => {
  const items = Array.from({ length: 20 }, (_, id) => ({ id, file: 'test' }));
  items[0].prefix = true;
  items[5].err = 'disk full';
  Object.assign(items.at(-1), { error: 'permission denied during export', exitCode: 23 });
  const preview = buildToolPreview(JSON.stringify(items), { headChars: 180, tailChars: 180 });
  assert.match(preview.middle, /\[0\].*prefix/);
  assert.match(preview.middle, /\[5\].*err.*disk full/);
  assert.match(preview.middle, /\[19\].*error.*permission denied during export.*exitCode.*23/);
  const narrow = items.map(({ file, ...rest }) => rest);
  const minimal = buildToolPreview(JSON.stringify(narrow), { headChars: 150, tailChars: 150 });
  assert.match(minimal.middle, /\[19\].*permission denied during export.*exitCode.*23/);
  items.at(-1).error = 'too long'.repeat(60);
  const tight = buildToolPreview(JSON.stringify(items), { headChars: 120, tailChars: 120 });
  assert.doesNotMatch(tight.middle, /common fields/);
  assert.match(tight.middle, /\[19\].*error, exitCode/);
});

for (const budget of [400, 600]) {
  const options = { headChars: budget / 2, tailChars: budget / 2 };
  await test('nested array expansion reserves later top-level evidence at ' + budget, () => {
    const rows = Array.from({ length: 24 }, (_, id) => ({
      id, name: 'resource-production-' + id, location: 'data/dev/v1/item-' + id,
      revision: 'deployment-2026-12-21', owner: 'operations-team', state: 'reconciled',
    }));
    for (const arrays of [{ created: rows, updated: rows }, { created: rows, updated: rows, skipped: rows }]) {
      const preview = buildToolPreview(JSON.stringify({ ...arrays, error: 'Permission denied', exitCode: 13 }), options);
      assert.ok(preview.keptChars <= budget);
      for (const key of Object.keys(arrays)) assert.ok(preview.middle.includes(key + ': array(len=24'));
      assert.match(preview.middle, /error: "Permission denied"\n  exitCode: 13/);
    }
  });

  await test('common JSON diagnostics retain the failing middle row at ' + budget, () => {
    const rows = Array.from({ length: 180 }, (_, id) => ({ id, error: null, exitCode: 0 }));
    Object.assign(rows[80], { id: JSON.rawJSON('9223372036854775807'), error: 'Permission denied', exitCode: 13 });
    const wide = rows.map(row => ({ name: 'file', path: 'src', owner: 'local', state: 'sync', size: 50, ...row }));
    for (const items of [rows, wide]) {
      const preview = buildToolPreview(JSON.stringify(items), options);
      assert.ok(preview.keptChars <= budget);
      assert.match(preview.middle, /\[80\].*9223372036854775807.*error="Permission denied".*exitCode=13/);
    }
  });
}

for (const [normal, failure] of [
  [{ error: 0, exitCode: 0 }, { error: 1, exitCode: 13 }],
  [{ err: '0', exception: 0 }, { err: 'bad file', message: 'Permission denied' }],
  [{ code: 200, message: 'OK' }, { code: 503, message: 'Permission denied' }],
  [{ status: 'ok', code: 200, message: 'OK' }, { status: 'failed', code: 503, message: 'Permission denied' }],
  [{ code: 'OK', message: 'OK' }, { code: 'timeout', message: 'Deadline exceeded' }],
  [{ message: 'OK' }, { reason: 'stale', message: 'Retry later' }],
]) {
  await test('JSON cluster preserves related evidence for ' + JSON.stringify(failure), () => {
    const rows = Array.from({ length: 180 }, (_, id) => ({ id, ...normal }));
    Object.assign(rows[80], failure);
    const preview = buildToolPreview(JSON.stringify(rows), { headChars: 300, tailChars: 300 });
    const row = preview.middle.split('\n').find(line => line.includes('[80]'));
    assert.ok(row?.includes('id=80'), preview.middle);
    for (const [key, value] of Object.entries(failure)) assert.ok(row.includes(key + '=' + JSON.stringify(value)), row);
    assert.ok(preview.keptChars <= 600);
  });
}

for (const zero of ['0.0', '0e0', '-0']) {
  await test('JSON numeric zero ' + zero + ' leaves room for the failing row', () => {
    const rows = Array.from({ length: 180 }, (_, id) => ({ id, error: JSON.rawJSON(zero), exitCode: JSON.rawJSON(zero) }));
    Object.assign(rows[80], { error: 1, exitCode: 13 });
    const preview = buildToolPreview(JSON.stringify(rows), { headChars: 300, tailChars: 300 });
    assert.match(preview.middle, /\[80\].*id=80.*error=1.*exitCode=13/);
    assert.ok(preview.keptChars <= 600);
  });
}

await test('JSON failures distinguish explicit status, exception and nonzero exit values from ordinary rows', () => {
  const rows = Array.from({ length: 30 }, (_, id) => ({ id, status: 'ok', err: 'none', exception: false, exitCode: '0' }));
  rows[3].status = 503;
  rows[6].status = 'timeout';
  rows[8].exception = 'bad state';
  rows[10].exitCode = '137';
  rows[12].err = 'missing';
  const preview = buildToolPreview(JSON.stringify(rows), { headChars: 300, tailChars: 300 });
  for (const i of [3, 6, 8, 10, 12]) assert.ok(preview.middle.includes('[' + i + ']'), preview.middle);
  assert.doesNotMatch(preview.middle, /\[11\]/);
  assert.ok(preview.keptChars <= 600);
});

await test('551 KiB terminal fallback uses separate cleaned samples without invented line numbers', () => {
  const input = '\x1b[32m0%\rstart\x1b[0m\n' + 'x'.repeat(551 * 1024) + '\nold\r\x1b[36mfinished\x1b[0m';
  const preview = buildToolPreview(input, { headChars: 130, tailChars: 140 });
  assert.equal(preview?.kind, 'terminal');
  assert.equal(preview.truncatedScan, true);
  assert.ok(preview.head.startsWith('start') && preview.tail.endsWith('finished'));
  assert.doesNotMatch(preview.head + preview.tail, /\x1b|\r|\[L\d+\]|0%|old/);
  assert.ok(preview.keptChars <= 270);
});

await test('truncated terminal tail never starts inside a surrogate pair', () => {
  const size = 16 * 1024;
  const input = '\x1b[32mstart\x1b[0m\n' + 'x'.repeat(551 * 1024) + '\u{1f600}' + 'y'.repeat(size - 1);
  const preview = buildToolPreview(input, { headChars: 100, tailChars: size });
  assert.equal(preview?.kind, 'terminal');
  assert.equal(preview.truncatedScan, true);
  assert.ok(preview.tail.isWellFormed());
  assert.equal(preview.tail.length, size - 1);
});

const passed = results.filter((r) => r.pass).length;
const failed = results.filter((r) => !r.pass).length;
console.log(JSON.stringify({ passed, failed, results }, null, 2));
if (failed > 0) process.exitCode = 1;
