import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {isNonSnippableCompactionError} from '../lib/bili-conflict.js';
import {runConcurrentPool} from '../lib/concurrency.js';
import {failureExplanation} from '../lib/failure-diagnostics.js';
import {getReasoningRouteHint,isOutputTokenTruncationError,isUnavailableIndependentTarget,summarizeWithChain} from '../lib/summary.js';
import {resolveSummaryCapacity} from '../lib/summary-budget.js';
import {SummaryAssembler} from '../lib/meter.js';
import {
  isExplicitHttp4xxError,
  isSafetyOrInvalidPromptError,
  isSafetyRetrySuppressedError,
  isZeroOutputOpaquePiAiError,
  isZeroOutputOpaqueVerbatimError,
  retryableSummaryError,
  waitForSummaryRetry,
} from '../lib/summary-retry.js';
import {WeaveCompactionEngine} from '../lib/engine.js';
import {buildPrecomputedSliceSpec,generateValidatedPrecomputedSpan} from '../lib/engine/parallel-fold.js';
import {memoryPolicyInstruction} from '../lib/memory-policy.js';
import {buildDraft,buildMessage,createHarness,createSession,resolveBudget} from './m0-bench/session.mjs';
const results=[];async function test(name,fn){try{await fn();results.push({name,pass:true});}catch(error){results.push({name,pass:false,error:error.message,stack:error.stack});}}
const err=(code,extras={})=>Object.assign(new Error(code),{code,...extras});
const timeout=()=>err('SUMMARY_TIMEOUT',{timeoutMs:5000});
for (const [code, message] of [
  ['STREAM_CLOSED', 'DeepSeek Messages stream ended before message_stop'],
  ['EMPTY_RESPONSE', 'DeepSeek Messages returned no content'],
]) await test(code+'-respects-retry-budget-and-keeps-prefix', async () => {
  for (const retryCount of [0, 1]) {
    const f = fixture(() => '', { retryCount, singleTarget: true });
    f.args.ctx.llm.stream = async function* (opts) {
      f.calls.push(opts);
      if (f.calls.length === 1) {
        if (code === 'STREAM_CLOSED') yield { type: 'text-delta', text: 'discard partial' };
        yield { type: 'finish', reason: { kind: 'error', failure: { code, message } } };
        return;
      }
      yield { type: 'text-delta', text: 'accepted' };
      yield { type: 'finish', kind: 'stop' };
    };
    if (retryCount === 0) {
      await assert.rejects(summarizeWithChain(f.args));
    } else {
      assert.equal((await summarizeWithChain(f.args)).rawText, 'accepted');
      assert.deepEqual(f.calls[0].messages, f.calls[1].messages);
    }
    assert.equal(f.calls.length, retryCount + 1);
  }
  assert.equal(retryableSummaryError(err(code, { httpStatus: 402 })), false);
});
function fixture(respond,options={}){
 const calls=[];const args={ctx:{llm:{async *stream(o){calls.push(o);const r=respond(calls.length,o);if(r instanceof Error)throw r;if(r==='partial-reset'){yield {type:'text-delta',text:'REJECTED_PARTIAL'};throw err('ECONNRESET');}yield {type:'text-delta',text:r};yield {type:'usage',usage:{inputTokens:12,outputTokens:3}};yield {type:'finish',kind:'stop'};}}},agent:{session:{id:'retry-fixture'}},input:{messages:[{role:'user',content:[{type:'text',text:'Stable source. Never change production data.'}]}]},chain:{targets:[{provider:'fixture',model:'test'}]},options:{maxTokens:1024,timeoutMs:5000,language:'en',retryDelayMs:0,...options},signal:new AbortController().signal};return {args,calls};
}
const opaqueMessage = 'The request could not be processed. Please check the request parameters.';
const opaqueError = (fields = {}) => err('PI_AI_ERROR', { message: opaqueMessage, ...fields });
const zeroOutput = { textChars: 0, reasoningChars: 0 };
const autoEffort = {
  summaryReasoningEffort: 'auto',
  primary: { provider: 'fixture', model: 'test', reasoningEffort: 'high' },
  retryCount: 2,
};
const sentEfforts = (calls) => calls.map((opts) => 'reasoningEffort' in opts ? opts.reasoningEffort : 'omitted');

function opaqueStreamFixture(failureCount, options = {}, partial = undefined) {
  const steps = [], delays = [], times = [];
  const f = fixture(() => 'accepted', {
    ...autoEffort,
    afterRequest: (meta) => steps.push(meta),
    beforeRetryDelay: ({ attempt }) => delays.push(attempt),
    ...options,
  });
  f.args.ctx.llm.stream = async function* (opts) {
    f.calls.push(opts);
    times.push(performance.now());
    if (f.calls.length <= failureCount) {
      if (partial) yield partial;
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'PI_AI_ERROR', message: opaqueMessage } } };
      return;
    }
    yield { type: 'text-delta', text: 'accepted' };
    yield { type: 'finish', kind: 'stop' };
  };
  return { ...f, steps, delays, times };
}

await test('opaque-rescue-bypasses-higher-default-once-without-caching', async () => {
  const f = opaqueStreamFixture(1, { retryCount: 0 });
  f.args.ctx.llm.resolveModelInfo = async () => ({
    reasoning: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  });
  const result = await summarizeWithChain(f.args);
  assert.equal(result.rawText, 'accepted');
  assert.equal(result.streamDispatches, 2);
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted']);
  assert.deepEqual(f.delays, []);
  assert.deepEqual(f.steps.map((s) => [s.streamStep, s.appliedEffort, s.effortReason, s.errorCode]), [
    [1, 'low', 'policy', 'PI_AI_ERROR'],
    [2, 'omitted', 'opaque-error-omit-rescue', null],
  ]);
  assert.deepEqual(f.calls[0].messages, f.calls[1].messages);
  await summarizeWithChain(f.args);
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted', 'low']);
  assert.equal(f.steps[2].effortReason, 'policy');
});

await test('opaque-rescue-skips-minimal-and-none', async () => {
  const f = opaqueStreamFixture(1);
  f.args.ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: ['low', 'minimal', 'none'] } });
  assert.equal((await summarizeWithChain(f.args)).rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted']);
  assert.deepEqual(f.delays, []);
});

for (const failures of [2, 3]) await test('opaque-omit-carries-across-' + (failures - 1) + '-backoffs-only', async () => {
  const f = opaqueStreamFixture(failures, { retryDelayMs: 40 });
  const result = await summarizeWithChain(f.args);
  assert.equal(result.rawText, 'accepted');
  assert.equal(result.retryDiagnostics.transportRetries, failures - 1);
  const expected = ['low', ...Array(failures).fill('omitted')];
  assert.deepEqual(sentEfforts(f.calls), expected);
  assert.deepEqual(f.delays, failures === 2 ? [2] : [2, 3]);
  assert.ok(f.times[2] - f.times[1] >= 30);
  assert.deepEqual(f.steps.slice(1).map((s) => s.effortReason), Array(failures).fill('opaque-error-omit-rescue'));
  await summarizeWithChain(f.args);
  assert.deepEqual(sentEfforts(f.calls), [...expected, 'low']);
});

await test('opaque-initial-omission-retries-only-with-backoff', async () => {
  const f = opaqueStreamFixture(1, { primary: undefined, retryDelayMs: 40 });
  assert.equal((await summarizeWithChain(f.args)).rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls), ['omitted', 'omitted']);
  assert.deepEqual(f.delays, [2]);
  assert.ok(f.times[1] - f.times[0] >= 30);
  assert.deepEqual(f.steps.map((s) => s.streamStep), [1, 1]);
});

await test('opaque-persistent-failure-allows-only-one-extra-dispatch', async () => {
  const f = opaqueStreamFixture(Infinity);
  await assert.rejects(summarizeWithChain(f.args), {
    summaryAttempts: 3, summaryAttemptLimit: 3, summaryRetryExhausted: true, recoverable: false,
  });
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted', 'omitted', 'omitted']);
  assert.deepEqual(f.steps.map((s) => s.streamStep), [1, 2, 1, 1]);
  assert.deepEqual(f.delays, [2, 3]);
});

for (const retryCount of [0, 2]) await test('opaque-initial-omission-exhausts-budget-' + retryCount, async () => {
  const f = opaqueStreamFixture(Infinity, { primary: undefined, retryCount });
  await assert.rejects(summarizeWithChain(f.args), {
    summaryAttempts: retryCount + 1, summaryAttemptLimit: retryCount + 1,
    summaryRetryExhausted: true, recoverable: false,
  });
  assert.deepEqual(sentEfforts(f.calls), Array(retryCount + 1).fill('omitted'));
  assert.equal(f.delays.length, retryCount);
});

await test('opaque-frozen-synchronous-stream-error-is-cloned-for-rescue', async () => {
  const f = fixture(() => 'accepted', autoEffort);
  const stream = f.args.ctx.llm.stream;
  let frozen;
  f.args.ctx.llm.stream = (opts) => {
    if (f.calls.length) return stream(opts);
    f.calls.push(opts);
    frozen = Object.freeze(opaqueError());
    throw frozen;
  };
  assert.equal((await summarizeWithChain(f.args)).rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted']);
  assert.equal('textChars' in frozen, false);
});

await test('explicit-unsupported-effort-still-uses-and-caches-the-ladder-before-opaque-rescue', async () => {
  const steps = [];
  const f = fixture((n) => {
    if (n === 1) return opaqueError({ message: 'Unsupported reasoning effort' });
    if (n === 2) return opaqueError();
    return 'accepted';
  }, { ...autoEffort, afterRequest: (meta) => steps.push(meta.effortReason) });
  await summarizeWithChain(f.args);
  assert.deepEqual(sentEfforts(f.calls), ['low', 'minimal', 'omitted']);
  assert.deepEqual(steps, ['policy', 'unsupported-fallback', 'opaque-error-omit-rescue']);
  await summarizeWithChain(f.args);
  assert.equal(f.calls[3].reasoningEffort, 'minimal');
});

await test('opaque-predicate-requires-exact-code-and-numeric-zero-telemetry', () => {
  for (const error of [
    opaqueError({ ...zeroOutput, message: 'req-400-abc', status: 200 }),
    opaqueError({ diagnostics: { ...zeroOutput, reasoningTokens: 0 } }),
    opaqueError({ textChars: 0, diagnostics: { reasoningChars: 0 } }),
    { ...zeroOutput, failure: { code: 'PI_AI_ERROR' }, reasoningTokens: 0 },
    { ...zeroOutput, code: '', cause: { cause: opaqueError() }, status: '', httpStatus: null },
  ]) {
    assert.equal(isZeroOutputOpaquePiAiError(error), true);
    assert.equal(retryableSummaryError(error), true);
  }
  for (const error of [
    null, 'PI_AI_ERROR', opaqueError(), opaqueError({ textChars: 0 }), opaqueError({ reasoningChars: 0 }),
    opaqueError({ textChars: '0', reasoningChars: 0 }), opaqueError({ textChars: 0, reasoningChars: null }),
    opaqueError({ diagnostics: zeroOutput, reasoningTokens: 1 }),
    opaqueError({ diagnostics: { ...zeroOutput, reasoningTokens: null } }),
    opaqueError({ diagnostics: { ...zeroOutput, reasoningTokens: NaN } }),
    { ...zeroOutput, failureCode: 'PI_AI_ERROR' }, { ...zeroOutput, cause: { failure: opaqueError() } },
    { ...zeroOutput, failures: [opaqueError()] }, { ...zeroOutput, failure: { cause: opaqueError() } },
    err('INVALID_REQUEST', { ...zeroOutput, cause: opaqueError(), failure: opaqueError() }),
    ...['0', -1, 1, NaN].map((reasoningTokens) => opaqueError({ ...zeroOutput, reasoningTokens })),
    ...['observedReasoning', 'zeroTextReasoning', 'sawToolCall'].map((key) => opaqueError({ ...zeroOutput, [key]: true })),
  ]) {
    assert.equal(isZeroOutputOpaquePiAiError(error), false);
    assert.equal(retryableSummaryError(error), false);
  }
});

await test('opaque-predicate-bounds-cycles-and-inspects-shared-failure-and-cause', () => {
  const wrapper = { ...zeroOutput };
  let node = wrapper;
  for (let depth = 1; depth <= 6; depth++) {
    node.cause = {};
    node.failure = node.cause;
    node = node.cause;
  }
  node.cause = opaqueError();
  assert.equal(isZeroOutputOpaquePiAiError(wrapper), true);
  node.cause.failureCode = 'QUOTA';
  assert.equal(isZeroOutputOpaquePiAiError(wrapper), false);
  node.code = 'PI_AI_ERROR';
  node.cause = wrapper;
  node.failure = node;
  assert.equal(isZeroOutputOpaquePiAiError(wrapper), true);
  node.failure = { failureCodes: ['ACCOUNT_QUOTA'] };
  assert.equal(isZeroOutputOpaquePiAiError(wrapper), false);
  node.failure = { httpStatus: '503' };
  assert.equal(isZeroOutputOpaquePiAiError(wrapper), false);
  const bounded = opaqueError({ ...zeroOutput, failures: Array.from({ length: 31 }, () => ({})) });
  bounded.failures[0].cause = bounded;
  assert.equal(isZeroOutputOpaquePiAiError(bounded), true);
  bounded.failures[0].failure = {};
  assert.equal(isZeroOutputOpaquePiAiError(bounded), false);
});

await test('opaque-contradictory-diagnostics-and-frozen-output-block-rescue', async () => {
  for (const key of ['textChars', 'reasoningChars', 'reasoningTokens']) {
    for (const value of [35, '0', NaN, null, undefined]) {
      const error = opaqueError({ ...zeroOutput, reasoningTokens: 0, diagnostics: { [key]: value } });
      assert.equal(isZeroOutputOpaquePiAiError(error), false);
      assert.equal(retryableSummaryError(error), false);
    }
  }
  for (const fields of [
    { textChars: 1 }, { reasoningChars: 1 }, { reasoningTokens: 35 },
    { observedReasoning: true }, { zeroTextReasoning: true }, { sawToolCall: true },
    { ...zeroOutput, diagnostics: { reasoningTokens: 35 } },
  ]) {
    const f = fixture(() => Object.freeze(opaqueError(fields)), autoEffort);
    await assert.rejects(summarizeWithChain(f.args), (error) => {
      for (const [key, value] of Object.entries(fields)) assert.deepEqual(error.cause[key], value);
      assert.equal(isZeroOutputOpaquePiAiError(error.cause), false);
      return true;
    });
    assert.deepEqual(sentEfforts(f.calls), ['low']);
  }
});

await test('opaque-predicate-excludes-aborts-and-timeouts-without-changing-transport-rules', () => {
  for (const name of ['AbortError', 'TimeoutError', 'APIConnectionTimeoutError']) {
    assert.equal(isZeroOutputOpaquePiAiError(opaqueError({ ...zeroOutput, cause: { name } })), false);
  }
  for (const code of ['ABORTED', 'CANCELLED', 'CANCELED', 'SUMMARY_TIMEOUT', 'TIMEOUT', 'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UNSUPPORTED_REASONING_EFFORT']) {
    assert.equal(isZeroOutputOpaquePiAiError(opaqueError({ ...zeroOutput, failure: { code } })), false);
  }
  for (const message of ['aborted', 'cancelled', 'canceled', 'timed out', 'timeout']) {
    assert.equal(isZeroOutputOpaquePiAiError(opaqueError({ ...zeroOutput, cause: { failure: { message } } })), false);
  }
  assert.equal(retryableSummaryError(opaqueError({ ...zeroOutput, cause: err('ETIMEDOUT') })), true);
});

async function assertFastFailure(makeError) {
  const error = Object.assign(makeError(), zeroOutput);
  assert.equal(isZeroOutputOpaquePiAiError(error), false);
  assert.equal(retryableSummaryError(error), false);
  const f = fixture(() => makeError(), autoEffort);
  await assert.rejects(summarizeWithChain(f.args));
  assert.deepEqual(sentEfforts(f.calls), ['low']);
}

for (const status of [400, 401, 402, 403, 404, 405, 413, 422]) await test('opaque-http-fast-fail-' + status, async () => {
  for (const makeFields of [
    () => ({ status }), () => ({ httpStatus: status }), () => ({ statusCode: String(status) }),
    () => ({ response: { status } }), () => ({ failure: { status } }), () => ({ cause: { status } }),
    () => ({ status: 200, failure: { statusCode: String(status) } }),
    () => ({ cause: { status: '', failure: { httpStatus: status } } }),
    () => ({ message: 'HTTP ' + status }), () => ({ failure: { message: 'status_code=' + status } }),
  ]) await assertFastFailure(() => opaqueError(makeFields()));
});

for (const code of [
  'invalid_api_key', 'AUTHENTICATION', 'PERMISSION_DENIED', 'FORBIDDEN', 'CREDENTIALS',
  'QUOTA', 'INSUFFICIENT_QUOTA', 'PAYMENT_REQUIRED', 'model_not_found', 'CONTENT_POLICY', 'SAFETY',
  'context_length_exceeded', 'UNSUPPORTED_CONTENT', 'IMAGE_OFFLOAD_REQUIRED', 'BILI_COEXISTENCE_CONFLICT',
  'INVALID_REQUEST', 'INVALID_REQUEST_ERROR',
]) await test('opaque-excluded-code-' + code, async () => {
  await assertFastFailure(() => opaqueError({ cause: { code } }));
  await assertFastFailure(() => opaqueError({ failure: { code } }));
  await assertFastFailure(() => opaqueError({ failureCode: code }));
  await assertFastFailure(() => opaqueError({ cause: { failure: { code } } }));
  await assertFastFailure(() => opaqueError({ cause: { failureCodes: ['OTHER', code] } }));
});

for (const message of [
  'invalid_api_key', 'authentication', 'unauthorized', 'permission_denied', 'forbidden',
  'insufficient_quota', 'billing', 'payment required', 'model_not_found', 'model does not exist',
  'content_policy', 'safety', 'context_length_exceeded', 'context window exceeded', 'does not support image', '400 Bad Request',
  'HTTP 400: image exceeds maximum width of 2000 pixels', 'preflight_compress_failed',
  'deferred response for this model is not supported',
  '400 {"error":{"type":"invalid_request_error","message":"Unsupported parameter"}}',
  '401 Incorrect API key provided', '403 Access not configured', 'HTTP 409 Conflict', 'HTTP 415 Unsupported Media Type',
  'HTTP/1.1 401 Invalid credentials', 'Error code: 400 - {"error":{"type":"invalid_request_error"}}',
  ' 401 Incorrect API key provided',
  'status code: 451', 'upstream: 409: Conflict', 'upstream\n415 ["unsupported"]', '501 Not Implemented',
  'content_policy_violation', 'blocked_content_policy_error', 'blocked_policy_violation_error',
  'blocked_content_filter_error', 'blocked_safety_error', 'blocked_moderation_error',
]) await test('opaque-excluded-message-' + message, async () => {
  await assertFastFailure(() => opaqueError({ message }));
  await assertFastFailure(() => opaqueError({ cause: { failure: { message } } }));
});

await test('opaque-hyphenated-request-id-is-not-an-http-status', async () => {
  const message = 'The request could not be processed (req-400-abc).';
  assert.equal(isZeroOutputOpaquePiAiError(opaqueError({ ...zeroOutput, message })), true);
  const f = fixture((n) => n === 1 ? opaqueError({ message }) : 'accepted', { ...autoEffort, retryCount: 0 });
  assert.equal((await summarizeWithChain(f.args)).rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted']);
});

await test('opaque-inspects-deep-causes-and-failure-branches', async () => {
  for (const code of ['AUTH', 'QUOTA', 'ABORTED']) {
    await assertFastFailure(() => opaqueError({ failures: [{ code }] }));
    await assertFastFailure(() => opaqueError({ failure: { cause: { code } } }));
  }
  await assertFastFailure(() => opaqueError({ cause: { failures: [{ failure: { cause: { status: 401 } } }] } }));
  await assertFastFailure(() => {
    let cause = { code: 'INVALID_REQUEST' };
    for (let i = 0; i < 6; i++) cause = { cause };
    return opaqueError({ cause });
  });
});

for (const code of ['MAX_TOKENS', 'INCOMPLETE']) await test('opaque-wrapped-truncation-escalation-' + code, async () => {
  const wrapped = () => opaqueError({ cause: code === 'MAX_TOKENS' ? err(code) : err(code, { message: 'max_output_tokens' }) });
  const error = Object.assign(wrapped(), zeroOutput);
  if (code === 'MAX_TOKENS') {
    assert.equal(isZeroOutputOpaquePiAiError(error), false);
    assert.equal(retryableSummaryError(error), false);
  }
  assert.equal(isOutputTokenTruncationError(error), true);
  const f = fixture((n) => n === 1 ? wrapped() : 'accepted', { ...autoEffort, maxTokens: 8192 });
  const result = await summarizeWithChain(f.args);
  assert.equal(result.rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls), ['low', 'none']);
  assert.deepEqual(f.calls.map((o) => o.maxTokens), [8192, 16384]);
  assert.equal(result.retryDiagnostics.transportRetries, 0);
});

await test('invalid-request-never-gains-opaque-retries', async () => {
  for (const status of [undefined, 400]) {
    await assertFastFailure(() => err('INVALID_REQUEST', { message: opaqueMessage, status, cause: opaqueError() }));
  }
});

for (const [field, partial] of [
  ['textChars', { type: 'text-delta', text: 'x' }],
  ['reasoningChars', { type: 'reasoning-delta', text: 'x' }],
  ['reasoningTokens', { type: 'usage', usage: { reasoningTokens: 1 } }],
  ['sawToolCall', { type: 'tool-call', name: 'example' }],
]) await test('opaque-partial-output-fast-fail-' + field, async () => {
  const f = opaqueStreamFixture(Infinity, {}, partial);
  await assert.rejects(summarizeWithChain(f.args), (error) => {
    assert.equal(error.cause.code, 'PI_AI_ERROR');
    assert.equal(error.cause[field], field === 'sawToolCall' ? true : 1);
    assert.equal(isZeroOutputOpaquePiAiError(error.cause), false);
    assert.equal(retryableSummaryError(error.cause), false);
    return true;
  });
  assert.deepEqual(sentEfforts(f.calls), ['low']);
  assert.deepEqual(f.delays, []);
});

await test('opaque-finish-failure-telemetry-blocks-rescue', async () => {
  for (const fields of [
    { textChars: 5 }, { reasoningChars: 5 }, { reasoningTokens: 5 },
    { observedReasoning: true }, { zeroTextReasoning: true }, { sawToolCall: true },
  ]) {
    const failure = { code: 'PI_AI_ERROR', message: opaqueMessage, ...fields };
    assert.equal(isZeroOutputOpaquePiAiError(opaqueError({ ...zeroOutput, failure })), false);
    const f = fixture(() => 'accepted', autoEffort);
    f.args.ctx.llm.stream = async function* (opts) {
      f.calls.push(opts);
      yield { type: 'finish', reason: { kind: 'error', failure: { ...failure } } };
    };
    await assert.rejects(summarizeWithChain(f.args), { summaryAttempts: 1 });
    assert.deepEqual(sentEfforts(f.calls), ['low']);
  }
});

await test('opaque-reused-zero-output-error-after-live-partial-stops-once', async () => {
  const shared = opaqueError();
  const f = fixture((n) => n === 1 ? shared : 'accepted', autoEffort);
  assert.equal((await summarizeWithChain(f.args)).rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted']);
  assert.equal(shared.textChars, 0);
  f.args.ctx.llm.stream = async function* (opts) {
    f.calls.push(opts);
    yield { type: 'text-delta', text: 'partial' };
    throw shared;
  };
  await assert.rejects(summarizeWithChain(f.args), { summaryAttempts: 1, textChars: 7 });
  assert.deepEqual(sentEfforts(f.calls.slice(2)), ['low']);
});

for (const [label, makeFields] of [
  ...['Rate limit exceeded. Please try again later.', 'Too Many Requests', 'Exceeded RPM quota for model', 'TPM limit hit']
    .map((message) => [message, () => ({ message })]),
  ['cause-message', () => ({ cause: { message: 'provider rate limit reached' } })],
  ['cause-code', () => ({ cause: { code: 'rate_limit_exceeded' } })],
  ['type', () => ({ type: 'rate_limit_error' })],
  ['failureCode', () => ({ failureCode: 'too_many_requests' })],
  ['failureCodes', () => ({ failureCodes: ['OTHER', 'rate-limit-exceeded'] })],
]) await test('opaque-statusless-rate-limit-' + label, async () => {
  const error = opaqueError({ ...zeroOutput, ...makeFields() });
  assert.equal(isZeroOutputOpaquePiAiError(error), false);
  assert.equal(retryableSummaryError(error), false);
  for (const retryCount of [0, 2]) {
    const failures = [];
    const f = fixture(() => opaqueError(makeFields()), {
      ...autoEffort, retryCount,
      onAttemptError: (e, { attempt }) => failures.push([attempt, e.code]),
    });
    await assert.rejects(summarizeWithChain(f.args), { summaryAttempts: 1, summaryRetryExhausted: false });
    assert.deepEqual(sentEfforts(f.calls), ['low']);
    assert.deepEqual(failures, [[1, 'PI_AI_ERROR']]);
  }
});

for (const [label, makeFields] of [
  [429, () => ({ status: 429 })], [503, () => ({ status: 503 })],
  ...['RATE_LIMIT', 'SERVER', 'ECONNRESET'].map((code) => [code, () => ({ cause: err(code) })]),
  ...['HTTP 429', 'HTTP 503', '429 Too Many Requests', '503 Service Unavailable', 'fetch failed']
    .map((message) => [message, () => ({ message })]),
]) await test('opaque-transport-keeps-effort-' + label, async () => {
  const error = opaqueError({ ...zeroOutput, ...makeFields() });
  assert.equal(isZeroOutputOpaquePiAiError(error), false);
  assert.equal(retryableSummaryError(error), true);
  for (const retryCount of [0, 1]) {
    const times = [], failures = [], delays = [];
    const f = fixture((n) => {
      times.push(performance.now());
      return n === 1 ? opaqueError(makeFields()) : 'accepted';
    }, {
      ...autoEffort, retryCount, retryDelayMs: 50,
      onAttemptError: (e, { attempt }) => failures.push([attempt, e.code]),
      beforeRetryDelay: ({ attempt }) => delays.push(attempt),
    });
    if (retryCount === 0) {
      await assert.rejects(summarizeWithChain(f.args), (e) =>
        e.summaryAttempts === 1 && e.summaryRetryExhausted && e.retryDiagnostics.transportRetries === 0);
      assert.deepEqual(sentEfforts(f.calls), ['low']);
      assert.deepEqual(delays, []);
    } else {
      const result = await summarizeWithChain(f.args);
      assert.equal(result.rawText, 'accepted');
      assert.equal(result.retryDiagnostics.transportRetries, 1);
      assert.deepEqual(sentEfforts(f.calls), ['low', 'low']);
      assert.deepEqual(delays, [2]);
      assert.ok(times[1] - times[0] >= 40);
    }
    assert.deepEqual(failures, [[1, 'PI_AI_ERROR']]);
  }
});

await test('opaque-failure-only-server-does-not-add-a-transport-retry', async () => {
  await assertFastFailure(() => opaqueError({ failure: { code: 'SERVER' } }));
});

await test('opaque-omit-preference-never-leaks-through-a-shared-provider-error', async () => {
  const shared = err('RATE_LIMIT');
  const f = fixture((n) => {
    if (n === 1) return opaqueError();
    if (n === 2 || n === 4) return shared;
    return 'accepted';
  }, autoEffort);
  assert.equal((await summarizeWithChain(f.args)).rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted', 'omitted']);
  assert.equal('preferOmitReasoningEffortOnRetry' in shared, false);
  assert.equal((await summarizeWithChain(f.args)).rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls.slice(3)), ['low', 'low']);
});

await test('opaque-omission-after-reasoning-rescue-does-not-cache-none', async () => {
  const f = fixture((n) => {
    if (n === 1) return opaqueError({ textChars: 0, reasoningChars: 4000 });
    if (n === 2) return opaqueError();
    return 'accepted';
  }, autoEffort);
  assert.equal((await summarizeWithChain(f.args)).rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls), ['low', 'none', 'omitted']);
  const hint = getReasoningRouteHint(f.args.ctx.llm, 'fixture/test');
  assert.equal(hint?.preferEffortNone, undefined);
  assert.equal(hint?.minMaxTokens, 24576);
  await summarizeWithChain(f.args);
  assert.equal(f.calls[3].reasoningEffort, 'low');
});

await test('opaque-omission-survives-same-target-validation-repair', async () => {
  let validations = 0;
  const f = opaqueStreamFixture(1, {
    validate: () => ++validations === 1 ? { ok: false, code: 'SUMMARY_STRUCTURE_INVALID' } : { ok: true },
  });
  const result = await summarizeWithChain(f.args);
  assert.equal(result.rawText, 'accepted');
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted', 'omitted']);
  assert.deepEqual(f.delays, [2]);
  assert.equal(f.steps[2].effortReason, 'opaque-error-omit-rescue');
  assert.equal(result.retryDiagnostics.transportRetries, 0);
  assert.equal(getReasoningRouteHint(f.args.ctx.llm, 'fixture/test'), null);
  await summarizeWithChain(f.args);
  assert.equal(f.calls[3].reasoningEffort, 'low');
});

await test('opaque-caller-abort-prevents-omit-and-backoff', async () => {
  const controller = new AbortController();
  const f = fixture(() => {
    controller.abort(err('ABORTED'));
    return opaqueError({ ...zeroOutput });
  }, autoEffort);
  f.args.signal = controller.signal;
  await assert.rejects(summarizeWithChain(f.args));
  assert.deepEqual(sentEfforts(f.calls), ['low']);
});

await test('opaque-composed-guard-defers-to-upstream-and-offload-classifiers', async () => {
  for (const [fields, opaque] of [
    [{ message: 'single edge of image exceeds 2000 px' }, true],
    [{ failures: [{ code: 'IMAGE_OFFLOAD_REQUIRED' }] }, false],
  ]) {
    assert.equal(isZeroOutputOpaquePiAiError(opaqueError({ ...zeroOutput, ...fields })), opaque);
    const f = fixture(() => opaqueError(fields), autoEffort);
    await assert.rejects(summarizeWithChain(f.args), { recoverable: true });
    assert.deepEqual(sentEfforts(f.calls), ['low']);
  }
});

await test('opaque-composed-guard-preserves-image-stripping-when-input-has-images', async () => {
  const f = fixture((n) => n === 1 ? opaqueError({ failures: [{ code: 'UNSUPPORTED_CONTENT' }] }) : 'accepted', autoEffort);
  f.args.input.messages[0].content.push({ type: 'image', data: 'AQID', mimeType: 'image/png' });
  const result = await summarizeWithChain(f.args);
  assert.equal(result.rawText, 'accepted');
  assert.equal(result.retryDiagnostics.transportRetries, 0);
  assert.deepEqual(sentEfforts(f.calls), ['low', 'low']);
  assert.deepEqual(f.calls.map((call) => call.messages.some((m) =>
    Array.isArray(m.content) && m.content.some((b) => b.type === 'image'))), [true, false]);
});

for(const code of ['SUMMARY_TIMEOUT','TIMEOUT','TRANSPORT','UND_ERR_BODY_TIMEOUT','ECONNRESET','EAI_AGAIN','EMPTY_SUMMARY'])await test(code+'-two-failures-then-success',async()=>{
 const f=fixture(n=>n<3?err(code,{timeoutMs:5000}):'accepted');const r=await summarizeWithChain(f.args);assert.equal(r.rawText,'accepted');assert.equal(f.calls.length,3);assert.equal(f.calls[0].maxTokens,1024);
});
for(const retryCount of [0,1,2,4])await test('configured-retry-count-'+retryCount,async()=>{
 const f=fixture(()=>timeout(),{retryCount});await assert.rejects(summarizeWithChain(f.args),e=>e.code==='SUMMARY_TIMEOUT'&&e.summaryAttempts===retryCount+1&&e.summaryAttemptLimit===retryCount+1&&e.summaryRetryExhausted);assert.equal(f.calls.length,retryCount+1);
});
await test('default-is-three-total-attempts',async()=>{const f=fixture(()=>err('ECONNRESET'));await assert.rejects(summarizeWithChain(f.args),e=>e.summaryAttempts===3);assert.equal(f.calls.length,3);});
await test('partial-response-not-merged-into-next-attempt',async()=>{const f=fixture(n=>n===1?'partial-reset':'accepted');const r=await summarizeWithChain(f.args);assert.equal(r.rawText,'accepted');assert.equal(f.calls.length,2);assert.deepEqual(f.calls[0].messages,f.calls[1].messages);});
await test('content-retry-keeps-source-prefix-and-supplies-repair-feedback',async()=>{
 const f=fixture(n=>n<3?'invalid':'accepted',{validate:r=>({ok:r.rawText==='accepted',code:'SUMMARY_STRUCTURE_INVALID',message:'Missing heading'})});
 const r=await summarizeWithChain(f.args);assert.equal(r.rawText,'accepted');assert.equal(f.calls.length,3);assert.deepEqual(f.calls[0].messages[0],f.calls[2].messages[0]);assert.match(JSON.stringify(f.calls[1].messages.at(-1)),/SUMMARY_STRUCTURE_INVALID|Retain production constraint/);
});
await test('fallback-and-repair-share-one-attempt-limit',async()=>{const f=fixture(()=> 'invalid',{validate:()=>({ok:false,code:'SUMMARY_STRUCTURE_INVALID',message:'opposite meaning'})});f.args.chain.targets.push({provider:'fallback',model:'test'});await assert.rejects(summarizeWithChain(f.args),e=>e.summaryAttempts===3);assert.deepEqual(f.calls.map(x=>x.provider),['fixture','fallback','fixture']);});
await test('zero-retries-disables-correction-too',async()=>{const f=fixture(()=> 'invalid',{retryCount:0,validate:()=>({ok:false,code:'SUMMARY_STRUCTURE_INVALID'})});await assert.rejects(summarizeWithChain(f.args));assert.equal(f.calls.length,1);});
for(const status of [401,403,400,404,422])await test('http-'+status+'-does-not-retry',async()=>{const f=fixture(()=>err('HTTP_ERROR',{status}));await assert.rejects(summarizeWithChain(f.args));assert.equal(f.calls.length,1);});
for(const status of [408,429,502,503])await test('http-'+status+'-retries',async()=>{const f=fixture(n=>n===1?err('HTTP_ERROR',{status}):'accepted');assert.equal((await summarizeWithChain(f.args)).rawText,'accepted');assert.equal(f.calls.length,2);});
for(const callback of ['beforeRequest','afterRequest'])await test(callback+'-storage-error-never-retried',async()=>{const disk=err('ENOSPC');const f=fixture(()=> 'accepted',{[callback]:()=>{throw disk;}});await assert.rejects(summarizeWithChain(f.args),e=>e===disk);assert.equal(f.calls.length,callback==='beforeRequest'?0:1);});
await test('exhausted-persistent-budget-stops-before-a-new-provider-call',async()=>{const budget=err('CONTINUATION_CALL_BUDGET');const f=fixture(()=>timeout(),{beforeRequest:()=>{if(f.calls.length)throw budget;}});await assert.rejects(summarizeWithChain(f.args),e=>e===budget);assert.equal(f.calls.length,1);});
await test('cancellation-during-backoff-is-prompt-and-keeps-reason',async()=>{const controller=new AbortController(),cancel=err('ABORTED');const f=fixture(()=>err('ECONNRESET'),{retryDelayMs:30000});f.args.signal=controller.signal;const pending=summarizeWithChain(f.args);setTimeout(()=>controller.abort(cancel),15);const start=performance.now();await assert.rejects(pending,e=>e===cancel);assert.ok(performance.now()-start<1500);assert.equal(f.calls.length,1);});
await test('configured-delay-actually-separates-requests',async()=>{const times=[];const f=fixture(n=>{times.push(performance.now());return n===1?err('ECONNRESET'):'accepted';},{retryDelayMs:40});await summarizeWithChain(f.args);assert.ok(times[1]-times[0]>=30);});
await test('source-audit-unavailable-does-not-retry',async()=>{const f=fixture(()=> 'accepted',{validate:()=>{throw err('AUDIT_UNAVAILABLE');}});await assert.rejects(summarizeWithChain(f.args));assert.equal(f.calls.length,1);});
await test('exhausted-content-loop-cannot-start-an-outer-loop',async()=>{const f=fixture(()=>err('SUMMARY_STRUCTURE_INVALID'));let e;try{await summarizeWithChain(f.args);}catch(error){e=error;}assert.equal(f.calls.length,3);assert.equal(WeaveCompactionEngine.prototype._isRecoverable.call({},e),false);});
await test('max-tokens-exits-without-same-param-retry-and-stays-l6-recoverable',async()=>{const f=fixture(()=>err('MAX_TOKENS'));let e;try{await summarizeWithChain(f.args);}catch(error){e=error;}assert.equal(f.calls.length,1);assert.equal(e?.recoverable,true);assert.equal(e?.summaryRetryExhausted,false);assert.equal(WeaveCompactionEngine.prototype._isRecoverable.call({},e),true);});
await test('wrapped-network-error-classified',()=>assert.equal(retryableSummaryError(new Error('opaque',{cause:err('ECONNRESET')})),true));
await test('already-cancelled-delay-does-not-wait',async()=>{const reason=err('ABORTED');await assert.rejects(waitForSummaryRetry(30000,1,AbortSignal.abort(reason)),e=>e===reason);});
await test('wrapped-authentication-error-is-not-treated-as-network-retry',()=>assert.equal(retryableSummaryError(err('NETWORK_ERROR',{cause:err('HTTP_ERROR',{status:401})})),false));
await test('provider-aborted-stream-retries-without-caller-cancellation',async()=>{const f=fixture(n=>n===1?err('ABORTED'):'accepted');assert.equal((await summarizeWithChain(f.args)).rawText,'accepted');assert.equal(f.calls.length,2);});
for(const providerCode of ['TIMEOUT','TRANSPORT'])await test('actual-provider-'+providerCode+'-finish-retries-and-keeps-original-source',async()=>{const f=fixture(()=> 'accepted');let calls=0;f.args.ctx.llm.stream=async function*(o){f.calls.push(o);calls++;if(calls<3){yield {type:'finish',reason:{kind:'error',failure:{code:providerCode,message:providerCode==='TIMEOUT'?'Request timed out.':'Connection error.'}}};return;}yield {type:'text-delta',text:'accepted'};yield {type:'finish',reason:{kind:'stop'}};};assert.equal((await summarizeWithChain(f.args)).rawText,'accepted');assert.equal(calls,3);assert.deepEqual(f.calls[0].messages,f.calls[2].messages);});
await test('provider-timeout-exhaustion-is-bounded-and-visible',async()=>{const f=fixture(()=>err('TIMEOUT'));await assert.rejects(summarizeWithChain(f.args),e=>e.summaryAttempts===3&&e.summaryRetryExhausted&&e.cause?.code==='TIMEOUT');assert.equal(f.calls.length,3);});
await test('sdk-request-timeout-class-and-message-are-retryable',()=>{assert.equal(retryableSummaryError(Object.assign(new Error('Connection error'),{name:'APIConnectionTimeoutError'})),true);assert.equal(retryableSummaryError(new Error('Request timed out.')),true);assert.equal(retryableSummaryError(err('TIMEOUT',{status:401})),false);});
await test('b05-incomplete-max-tokens-thinking-starvation-mutates-effort-and-maxTokens-and-recovers',async()=>{
 const f=fixture(()=>'accepted',{maxTokens:8192,summaryReasoningEffort:'auto',primary:{provider:'fixture',model:'test',reasoningEffort:'low'}});
 f.args.ctx.llm.stream=async function*(o){
  f.calls.push(o);
  if(f.calls.length===1){
   yield {type:'reasoning-delta',text:'thinking'};
   yield {type:'finish',reason:{kind:'error',failure:{code:'INCOMPLETE',message:'max-tokens'}}};
   return;
  }
  yield {type:'text-delta',text:'accepted'};
  yield {type:'finish',reason:{kind:'stop'}};
 };
 const res=await summarizeWithChain(f.args);
 assert.equal(res.rawText,'accepted');
 assert.equal(res.maxTokens,16384);
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[0].reasoningEffort,'low');
 assert.equal(f.calls[0].maxTokens,8192);
 assert.equal(f.calls[1].reasoningEffort,'none');
 assert.equal(f.calls[1].maxTokens,16384);
 assert.equal(f.args.options.maxTokens,8192);
});
await test('b05-persistent-incomplete-max-tokens-exhausts-mutation-and-stays-l6-recoverable',async()=>{
 const f=fixture(()=>'accepted',{maxTokens:8192,summaryReasoningEffort:'auto',primary:{provider:'fixture',model:'test',reasoningEffort:'low'}});
 f.args.ctx.llm.stream=async function*(o){
  f.calls.push(o);
  yield {type:'finish',reason:{kind:'error',failure:{code:'INCOMPLETE',message:'max-tokens'}}};
 };
 let e;try{await summarizeWithChain(f.args);}catch(error){e=error;}
 assert.equal(f.calls.length,3);
 assert.equal(f.calls[0].reasoningEffort,'low');
 assert.equal(f.calls[0].maxTokens,8192);
 assert.equal(f.calls[1].reasoningEffort,'none');
 assert.equal(f.calls[1].maxTokens,16384);
 assert.equal('reasoningEffort' in f.calls[2],false);
 assert.equal(f.calls[2].maxTokens,32768);
 assert.equal(e?.recoverable,true);
 assert.equal(e?.summaryRetryExhausted,false);
 assert.equal(WeaveCompactionEngine.prototype._isRecoverable.call({},e),true);
});
await test('b05-truncation-escalation-respects-model-maxOutputTokens-cap',async()=>{
 const f=fixture(()=>'accepted',{maxTokens:8192,summaryReasoningEffort:'auto',primary:{provider:'fixture',model:'test',reasoningEffort:'low'}});
 f.args.ctx.llm.resolveModelInfo=async()=>({id:'test',provider:'fixture',maxOutputTokens:12288,reasoning:{efforts:['low','none']}});
 f.args.ctx.llm.stream=async function*(o){
  f.calls.push(o);
  if(f.calls.length===1){
   yield {type:'finish',reason:{kind:'incomplete',failure:{code:'INCOMPLETE',message:'max-tokens'}}};
   return;
  }
  yield {type:'text-delta',text:'accepted'};
  yield {type:'finish',reason:{kind:'stop'}};
 };
 const res=await summarizeWithChain(f.args);
 assert.equal(res.rawText,'accepted');
 assert.equal(f.calls.length,2);
 assert.equal(f.calls[1].reasoningEffort,'none');
 assert.equal(f.calls[1].maxTokens,12288);
});
await test('non-truncation-incomplete-reasons-excluded-and-fail-without-retry',async()=>{
 assert.equal(isOutputTokenTruncationError(err('MAX_TOKENS')),true);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('max-tokens'),{code:'INCOMPLETE'})),true);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('max_output_tokens reached'),{code:'INCOMPLETE'})),true);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('length'),{code:'INCOMPLETE'})),true);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('content_filter'),{code:'INCOMPLETE'})),false);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('safety'),{code:'INCOMPLETE'})),false);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('refusal'),{code:'INCOMPLETE'})),false);
 assert.equal(isOutputTokenTruncationError(Object.assign(new Error('max-tokens'),{code:'INCOMPLETE',status:400})),false);
 const f=fixture(()=>'accepted',{maxTokens:8192,summaryReasoningEffort:'auto',primary:{provider:'fixture',model:'test',reasoningEffort:'low'}});
 f.args.ctx.llm.stream=async function*(o){
  f.calls.push(o);
  yield {type:'finish',reason:{kind:'error',failure:{code:'INCOMPLETE',message:'content_filter'}}};
 };
 let e;try{await summarizeWithChain(f.args);}catch(error){e=error;}
 assert.equal(f.calls.length,1);
 assert.equal(e?.recoverable,false);
 assert.equal(WeaveCompactionEngine.prototype._isRecoverable.call({},e),false);
});
await test('http-402-and-quota-failover-non-snippable-and-429-retry-preserved',async()=>{
 assert.equal(isUnavailableIndependentTarget({status:402}),true);
 assert.equal(isUnavailableIndependentTarget({code:'QUOTA'}),true);
 assert.equal(isUnavailableIndependentTarget({failureCode:'ACCOUNT_QUOTA'}),true);
 assert.equal(isUnavailableIndependentTarget({failure:{code:'INSUFFICIENT_QUOTA'}}),true);
 assert.equal(isUnavailableIndependentTarget({code:'PAYMENT_REQUIRED'}),true);
 assert.equal(isUnavailableIndependentTarget({status:429}),false);
 assert.equal(isUnavailableIndependentTarget({code:'RATE_LIMIT'}),false);
 assert.equal(isUnavailableIndependentTarget({status:429,code:'RATE_LIMIT'}),false);

 assert.equal(isExplicitHttp4xxError({status:402}),true);
 assert.equal(retryableSummaryError({status:402}),false);
 assert.equal(retryableSummaryError({code:'QUOTA'}),false);
 assert.equal(retryableSummaryError({status:429}),true);
 assert.equal(retryableSummaryError({code:'RATE_LIMIT'}),true);

 assert.equal(isNonSnippableCompactionError({status:402}),true);
 assert.equal(isNonSnippableCompactionError({code:'QUOTA'}),true);
 assert.equal(isNonSnippableCompactionError({failureCode:'ACCOUNT_QUOTA'}),true);
 assert.equal(isNonSnippableCompactionError({failure:{code:'INSUFFICIENT_QUOTA'}}),true);
 assert.equal(isNonSnippableCompactionError({code:'PAYMENT_REQUIRED'}),true);
 assert.equal(isNonSnippableCompactionError({status:429}),false);
 assert.equal(isNonSnippableCompactionError({code:'RATE_LIMIT'}),false);

 assert.equal(
  failureExplanation(Object.assign(new Error('billing'),{status:402}), null, null, { locale: 'zh' }),
  '摘要服务额度或余额不足（402/QUOTA），请检查计费额度或更换摘要模型。',
 );
 assert.equal(
  failureExplanation(Object.assign(new Error('quota'),{code:'ACCOUNT_QUOTA'}), null, null, { locale: 'zh' }),
  '摘要服务额度或余额不足（402/QUOTA），请检查计费额度或更换摘要模型。',
 );

 for(const primaryErr of [
  Object.assign(new Error('Payment Required'),{status:402}),
  Object.assign(new Error('Insufficient quota'),{code:'QUOTA'}),
  Object.assign(new Error('Account quota exceeded'),{failure:{code:'ACCOUNT_QUOTA'}}),
 ]){
  const calls=[];
  const res=await summarizeWithChain({
   ctx:{llm:{async *stream(o){calls.push(o.provider);if(o.provider==='aux-quota')throw primaryErr;yield {type:'text-delta',text:'fallback summary ok'};yield {type:'finish',kind:'stop'};}}},
   agent:{session:{id:'sess-402'}},
   input:{messages:[{role:'user',content:[{type:'text',text:'Keep rule X.'}]}]},
   chain:{targets:[{provider:'aux-quota',model:'m1'},{provider:'conv-main',model:'m2'}]},
   options:{maxTokens:512,timeoutMs:5000,retryCount:2,retryDelayMs:0,language:'zh'},
   signal:new AbortController().signal,
  });
  assert.equal(res.rawText,'fallback summary ok');
  assert.deepEqual(calls,['aux-quota','conv-main']);
 }

 for(const singleErr of [
  Object.assign(new Error('Payment Required'),{status:402}),
  Object.assign(new Error('Quota exhausted'),{code:'QUOTA'}),
 ]){
  const calls=[];let caught=null;
  try{
   await summarizeWithChain({
    ctx:{llm:{async *stream(o){calls.push(o.provider);throw singleErr;}}},
    agent:{session:{id:'sess-402-single'}},
    input:{messages:[{role:'user',content:[{type:'text',text:'Keep rule X.'}]}]},
    chain:{targets:[{provider:'only-target',model:'m1'}]},
    options:{maxTokens:512,timeoutMs:5000,retryCount:2,retryDelayMs:0,singleTarget:true},
    signal:new AbortController().signal,
   });
  }catch(error){caught=error;}
  assert.ok(caught);
  assert.equal(calls.length,1);
  assert.equal(isNonSnippableCompactionError(caught),true);
 }

 for(const rateErr of [
  Object.assign(new Error('Too Many Requests'),{status:429}),
  Object.assign(new Error('Rate limit'),{code:'RATE_LIMIT'}),
 ]){
  let calls=0;
  const res=await summarizeWithChain({
   ctx:{llm:{async *stream(){calls++;if(calls===1)throw rateErr;yield {type:'text-delta',text:'retried ok'};yield {type:'finish',kind:'stop'};}}},
   agent:{session:{id:'sess-429'}},
   input:{messages:[{role:'user',content:[{type:'text',text:'Keep rule X.'}]}]},
   chain:{targets:[{provider:'p1',model:'m1'}]},
   options:{maxTokens:512,timeoutMs:5000,retryCount:2,retryDelayMs:0},
   signal:new AbortController().signal,
  });
  assert.equal(res.rawText,'retried ok');
  assert.equal(calls,2);
 }
});

await test('bug07-finish-length-non-empty-and-structure-invalid-truncation-escalates-maxTokens', async () => {
  // (a) SummaryAssembler converts finish=length to MAX_TOKENS with truncation diagnostics
  const asm = new SummaryAssembler();
  asm.push({ type: 'text-delta', text: '## 1. Goal\nPartial output' });
  asm.push({ type: 'finish', kind: 'length' });
  assert.throws(
    () => asm.throwIfFailed(),
    (err) => err?.code === 'MAX_TOKENS' && err?.truncationFinishKind === 'length' && err?.textChars > 0,
  );

  // (b) finish=length with non-empty text escalates maxTokensOverride (8192 -> 16384) without changing default 8192
  const fLength = fixture(() => 'accepted', { maxTokens: 8192, retryCount: 2 });
  fLength.args.ctx.llm.stream = async function* (opts) {
    fLength.calls.push(opts);
    if (fLength.calls.length === 1) {
      yield { type: 'text-delta', text: '## 1. Goal\nTruncated at 8192' };
      yield { type: 'finish', kind: 'length', usage: { outputTokens: 8192 } };
      return;
    }
    yield { type: 'text-delta', text: 'accepted' };
    yield { type: 'finish', kind: 'stop' };
  };
  const resLen = await summarizeWithChain(fLength.args);
  assert.equal(resLen.rawText, 'accepted');
  assert.equal(fLength.calls.length, 2);
  assert.equal(fLength.calls[0].maxTokens, 8192);
  assert.equal(fLength.calls[1].maxTokens, 16384);
  assert.equal(fLength.args.options.maxTokens, 8192);

  // (c) Thinking model non-empty partial draft truncated at max-tokens escalates maxTokens & lowers reasoningEffort
  const fThinkPartial = fixture(() => 'accepted', {
    maxTokens: 8192,
    summaryReasoningEffort: 'auto',
    primary: { provider: 'fixture', model: 'test', reasoningEffort: 'high' },
  });
  fThinkPartial.args.ctx.llm.stream = async function* (opts) {
    fThinkPartial.calls.push(opts);
    if (fThinkPartial.calls.length === 1) {
      yield { type: 'reasoning-delta', text: 'thinking'.repeat(100) };
      yield { type: 'text-delta', text: 'partial text' };
      yield { type: 'finish', kind: 'max-tokens', usage: { outputTokens: 8192, reasoningTokens: 7800 } };
      return;
    }
    yield { type: 'text-delta', text: 'accepted' };
    yield { type: 'finish', kind: 'stop' };
  };
  const resThink = await summarizeWithChain(fThinkPartial.args);
  assert.equal(resThink.rawText, 'accepted');
  assert.equal(fThinkPartial.calls.length, 2);
  assert.ok(fThinkPartial.calls[1].maxTokens >= 16384, `expected escalated maxTokens >= 16384, got ${fThinkPartial.calls[1].maxTokens}`);
  assert.equal(fThinkPartial.calls[1].reasoningEffort, 'none');

  // (d) SUMMARY_STRUCTURE_INVALID when non-empty draft hit >=95% of maxTokens escalates maxTokensOverride on retry
  const fStruct = fixture(() => 'accepted', {
    maxTokens: 8192,
    retryCount: 2,
    validate: (res) =>
      res.rawText.includes('truncated_draft')
        ? { ok: false, code: 'SUMMARY_STRUCTURE_INVALID', message: 'missing sections' }
        : { ok: true },
  });
  fStruct.args.ctx.llm.stream = async function* (opts) {
    fStruct.calls.push(opts);
    if (fStruct.calls.length === 1) {
      yield { type: 'text-delta', text: 'truncated_draft' };
      yield { type: 'finish', kind: 'stop', usage: { outputTokens: 8190 } };
      return;
    }
    yield { type: 'text-delta', text: 'accepted' };
    yield { type: 'finish', kind: 'stop', usage: { outputTokens: 200 } };
  };
  const resStruct = await summarizeWithChain(fStruct.args);
  assert.equal(resStruct.rawText, 'accepted');
  assert.equal(fStruct.calls.length, 2);
  assert.equal(fStruct.calls[0].maxTokens, 8192);
  assert.equal(fStruct.calls[1].maxTokens, 16384);
});

await test('bug07-small-16k-window-bounds-truncation-escalation-and-handles-max-output-tokens-variants', async () => {
  for (const finishKind of ['max_tokens', 'max-tokens', 'max_output_tokens', 'length']) {
    const calls = [];
    const capacity = {
      targets: [{ provider: 'fixture', model: 'small-16k', key: JSON.stringify(['fixture', 'small-16k']), window: 16384, output: 4096, margin: 1024, inputRatio: 0.85, maxInputBytes: 65536, scale: 1 }],
      shrinkLimit: Infinity,
      shrinkTokenLimit: Infinity,
    };
    const res = await summarizeWithChain({
      ctx: {
        llm: {
          async *stream(opts) {
            calls.push(opts);
            if (calls.length === 1) {
              yield { type: 'text-delta', text: 'partial summary draft' };
              yield { type: 'finish', kind: finishKind, usage: { outputTokens: opts.maxTokens } };
              return;
            }
            yield { type: 'text-delta', text: 'accepted-small-window' };
            yield { type: 'finish', kind: 'stop', usage: { outputTokens: 512 } };
          },
        },
      },
      agent: { session: { id: `sess-16k-${finishKind}` } },
      input: {
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Keep rule 16K. '.repeat(350) }] },
        ],
        tools: [],
      },
      chain: { targets: [{ provider: 'fixture', model: 'small-16k' }] },
      options: { maxTokens: 4096, timeoutMs: 5000, retryCount: 2, retryDelayMs: 0, capacity, language: 'en' },
      signal: new AbortController().signal,
    });
    assert.equal(res.rawText, 'accepted-small-window');
    assert.equal(calls.length, 2, `finish=${finishKind} must retry cleanly within 16K window`);
    assert.equal(calls[0].maxTokens, 4096);
    assert.ok(calls[1].maxTokens > 4096 && calls[1].maxTokens < 16384, `expected bounded escalation inside 16K, got ${calls[1].maxTokens}`);
  }
});

await test('p2-non-thinking-model-clamps-truncation-escalation-to-declared-maxOutputTokens', async () => {
  // 1) With capacity built from resolveSummaryCapacity: 64K window, maxOutputTokens=8192, non-thinking model
  for (const mode of ['length', 'max-tokens', 'structure-invalid']) {
    const calls = [];
    const llm = {
      async resolveModelInfo() {
        return { id: 'fast-nonthink', provider: 'fixture', contextWindow: 65536, maxOutputTokens: 8192, reasoning: false };
      },
      async *stream(opts) {
        calls.push(opts);
        if (calls.length === 1) {
          yield { type: 'text-delta', text: 'partial draft at 4096' };
          if (mode === 'structure-invalid') {
            yield { type: 'finish', kind: 'stop', usage: { outputTokens: 4096 } };
          } else {
            yield { type: 'finish', kind: mode, usage: { outputTokens: 4096 } };
          }
          return;
        }
        yield { type: 'text-delta', text: 'accepted-8192' };
        yield { type: 'finish', kind: 'stop', usage: { outputTokens: 600 } };
      },
    };
    const capacity = await resolveSummaryCapacity(
      { llm },
      { targets: [{ provider: 'fixture', model: 'fast-nonthink' }] },
      { maxTokens: 4096, headroomTokens: 4096, summaryInputRatio: 0.85, summaryInputMaxBytes: 262144 },
    );
    const res = await summarizeWithChain({
      ctx: { llm },
      agent: { session: { id: `sess-nonthink-${mode}` } },
      input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep constraint X.' }] }], tools: [] },
      chain: { targets: [{ provider: 'fixture', model: 'fast-nonthink' }] },
      options: {
        maxTokens: 4096,
        timeoutMs: 5000,
        retryCount: 2,
        retryDelayMs: 0,
        capacity,
        language: 'en',
        ...(mode === 'structure-invalid'
          ? { validate: (r) => (r.rawText.includes('partial draft') ? { ok: false, code: 'SUMMARY_STRUCTURE_INVALID', message: 'missing sections' } : { ok: true }) }
          : {}),
      },
      signal: new AbortController().signal,
    });
    assert.equal(res.rawText, 'accepted-8192');
    assert.equal(calls.length, 2, `mode=${mode} must retry cleanly`);
    assert.equal(calls[0].maxTokens, 4096);
    assert.equal(calls[1].maxTokens, 8192, `mode=${mode} must clamp non-thinking escalation to maxOutputTokens=8192 (never 16384)`);
  }

  // 2) Without capacity object: resolveModelInfo lookup in retry attempt clamps maxTokensOverride to 8192
  const noCapCalls = [];
  const resNoCap = await summarizeWithChain({
    ctx: {
      llm: {
        async resolveModelInfo() {
          return { id: 'fast-nonthink', provider: 'fixture', contextWindow: 65536, maxOutputTokens: 8192, reasoning: false };
        },
        async *stream(opts) {
          noCapCalls.push(opts);
          if (noCapCalls.length === 1) {
            yield { type: 'text-delta', text: 'partial draft' };
            yield { type: 'finish', kind: 'length', usage: { outputTokens: 4096 } };
            return;
          }
          yield { type: 'text-delta', text: 'accepted-nocap-8192' };
          yield { type: 'finish', kind: 'stop', usage: { outputTokens: 500 } };
        },
      },
    },
    agent: { session: { id: 'sess-nonthink-nocap' } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep constraint Y.' }] }], tools: [] },
    chain: { targets: [{ provider: 'fixture', model: 'fast-nonthink' }] },
    options: { maxTokens: 4096, timeoutMs: 5000, retryCount: 2, retryDelayMs: 0, language: 'en' },
    signal: new AbortController().signal,
  });
  assert.equal(resNoCap.rawText, 'accepted-nocap-8192');
  assert.equal(noCapCalls.length, 2);
  assert.equal(noCapCalls[0].maxTokens, 4096);
  assert.equal(noCapCalls[1].maxTokens, 8192, 'retry without capacity must still clamp to resolveModelInfo.maxOutputTokens=8192');
});

await test('validation-queued-abort-preserves-baseline-microtask-timing', async () => {
  const controller = new AbortController();
  const abortReason = Object.assign(new Error('cancelled-during-reconstruct'), { code: 'ABORTED' });
  const extraGenerationBudget = { used: 0, max: 2 };
  const attemptErrors = [];
  let calls = 0;
  const res = await summarizeWithChain({
    ctx: {
      llm: {
        async *stream() {
          calls++;
          yield { type: 'text-delta', text: 'draft-invalid' };
          yield { type: 'finish', kind: 'stop', usage: { outputTokens: 12 } };
        },
      },
    },
    agent: { session: { id: 'sess-abort-reconstruct' } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep rule Z.' }] }], tools: [] },
    chain: { targets: [{ provider: 'fixture', model: 'm1' }] },
    options: {
      maxTokens: 2048,
      timeoutMs: 5000,
      retryCount: 2,
      retryDelayMs: 0,
      language: 'en',
      extraGenerationBudget,
      validate: () => ({ ok: false, code: 'SUMMARY_STRUCTURE_INVALID' }),
      onAttemptError: (error) => {
        attemptErrors.push(error.code);
        if (!controller.signal.aborted) queueMicrotask(() => controller.abort(abortReason));
      },
    },
    signal: controller.signal,
  }).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, abortReason, 'queued abort must propagate signal.reason verbatim');
  assert.equal(res.error?.code, 'ABORTED');
  assert.equal(calls, 1, 'must not dispatch a second LLM attempt after queued abort');
  assert.equal(extraGenerationBudget.used, 1, 'matches a9c1bee microtask order where catch runs before queued abort');
  assert.deepEqual(attemptErrors, ['SUMMARY_STRUCTURE_INVALID', 'ABORTED']);
});

await test('async-validate-rejection-abort-preserves-signal-reason-and-budget', async () => {
  const controller = new AbortController();
  const abortReason = Object.assign(new Error('cancelled-during-async-validate'), { code: 'ABORTED' });
  const extraGenerationBudget = { used: 0, max: 2 };
  let calls = 0;
  const res = await summarizeWithChain({
    ctx: {
      llm: {
        async *stream() {
          calls++;
          yield { type: 'text-delta', text: 'draft-async-reject' };
          yield { type: 'finish', kind: 'stop', usage: { outputTokens: 10 } };
        },
      },
    },
    agent: { session: { id: 'sess-abort-async-validate' } },
    input: { messages: [{ role: 'user', content: [{ type: 'text', text: 'Keep rule W.' }] }], tools: [] },
    chain: { targets: [{ provider: 'fixture', model: 'm1' }] },
    options: {
      maxTokens: 2048,
      timeoutMs: 5000,
      retryCount: 2,
      retryDelayMs: 0,
      language: 'en',
      extraGenerationBudget,
      validate: async () => {
        controller.abort(abortReason);
        throw abortReason;
      },
    },
    signal: controller.signal,
  }).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.error, abortReason, 'async validate abort must rethrow signal.reason verbatim');
  assert.equal(res.error?.code, 'ABORTED');
  assert.equal(calls, 1, 'must not retry after async validate abort');
  assert.equal(extraGenerationBudget.used, 0, 'abort during async validate must not consume extraGenerationBudget');
});

await test('verbatim-opaque-predicate-scopes-invalid-request-and-excludes-structured-param', () => {
  for (const error of [
    opaqueError({ ...zeroOutput }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput }),
    err('INVALID_REQUEST_ERROR', { message: opaqueMessage, ...zeroOutput }),
    { ...zeroOutput, failure: { code: 'INVALID_REQUEST', message: opaqueMessage } },
    err('PI_AI_ERROR', { message: opaqueMessage, ...zeroOutput, cause: { code: 'INVALID_REQUEST' } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, type: 'invalid_request_error' }),
  ]) {
    assert.equal(isZeroOutputOpaqueVerbatimError(error), true);
  }
  for (const code of ['INVALID_REQUEST', 'INVALID_REQUEST_ERROR']) {
    const inv = err(code, { message: opaqueMessage, ...zeroOutput });
    assert.equal(isZeroOutputOpaquePiAiError(inv), false, `${code} must stay excluded from global PI_AI predicate`);
    assert.equal(retryableSummaryError(inv), false, `${code} must stay fail-fast globally`);
  }
  for (const bad of [
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, param: 'input' }),
    err('PI_AI_ERROR', { message: opaqueMessage, ...zeroOutput, parameter: 'reasoning' }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, error: { param: 'messages[0]' } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, details: { parameter: 'max_tokens' } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, body: { param: 'temperature' } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, body: { error: { param: 'input' } } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, details: { errors: [{ parameter: 'reasoning' }] } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, errors: [{ param: 'tools' }] }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, response: { body: { error: { param: 'model' } } } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, response: { body: { error: { code: 'content_policy_violation', message: 'rejected' } } } }),
    opaqueError({ ...zeroOutput, failures: ['HTTP 403 Forbidden'] }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, details: { errors: ['content policy violation'] } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, type: 'authentication_error' }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, error: { type: 'content_policy_violation' } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, error: { type: 'insufficient_quota' } }),
    err('INVALID_REQUEST', { message: opaqueMessage, textChars: 3, reasoningChars: 0 }),
    err('INVALID_REQUEST', { message: opaqueMessage, textChars: 0, reasoningChars: 5 }),
    err('INVALID_REQUEST', { message: opaqueMessage, textChars: 0, reasoningChars: 0, reasoningTokens: 2 }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, sawToolCall: true }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, status: 400 }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, status: 401 }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, status: 403 }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, message: 'unauthorized api key' }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, message: 'insufficient_quota' }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, message: 'context length exceeded' }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, message: 'image input not supported' }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, message: 'content_policy violation' }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, code: 'ABORTED' }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, code: 'TIMEOUT' }),
  ]) {
    assert.equal(isZeroOutputOpaqueVerbatimError(bad), false);
    assert.equal(isZeroOutputOpaquePiAiError(bad), false);
  }
  // Global PI_AI predicate must also reject nested body.error.code = INVALID_REQUEST.
  assert.equal(
    isZeroOutputOpaquePiAiError(err('PI_AI_ERROR', { message: opaqueMessage, ...zeroOutput, body: { error: { code: 'INVALID_REQUEST' } } })),
    false,
  );
  assert.equal(
    isZeroOutputOpaquePiAiError(err('PI_AI_ERROR', { message: opaqueMessage, ...zeroOutput, response: { body: { error: { code: 'content_policy_violation' } } } })),
    false,
  );
});

function verbatimChainFixture(streamFailures, options = {}) {
  const calls = [];
  const modes = [];
  const rebuildCalls = [];
  const verbatimMsg = { role: 'user', content: [{ type: 'text', text: 'VERBATIM_SOURCE_MESSAGE' }] };
  const compactMsg = { role: 'user', content: [{ type: 'text', text: 'COMPACT_REBUILT_MESSAGE' }] };
  const llm = {
    async resolveModelInfo() {
      return { reasoning: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' } };
    },
    async *stream(opts) {
      calls.push(structuredClone(opts));
      const text = opts.messages.map((m) => m.content?.[0]?.text ?? '').join('\n');
      modes.push(text.includes('COMPACT_REBUILT_MESSAGE') ? 'compact' : 'verbatim');
      const failure = streamFailures[calls.length - 1];
      if (failure instanceof Error) throw failure;
      if (failure && typeof failure === 'object') {
        yield { type: 'finish', reason: { kind: 'error', failure } };
        return;
      }
      yield { type: 'text-delta', text: 'accepted-summary' };
      yield { type: 'finish', kind: 'stop' };
    },
  };
  const makeArgs = () => ({
    ctx: { llm },
    agent: { session: { id: 'verbatim-downgrade-fixture' } },
    input: { messages: [verbatimMsg], tools: [] },
    chain: { targets: [{ provider: 'fixture', model: 'verbatim-model' }] },
    options: {
      maxTokens: 1024,
      timeoutMs: 5000,
      language: 'en',
      retryCount: 0,
      retryDelayMs: 0,
      preservePrefixCache: true,
      summaryReasoningEffort: 'auto',
      primary: { provider: 'fixture', model: 'verbatim-model', reasoningEffort: 'high' },
      rebuildIsolatedInput: () => {
        rebuildCalls.push(calls.length);
        return { messages: [compactMsg], tools: [] };
      },
      ...options,
    },
    signal: new AbortController().signal,
  });
  return { calls, modes, rebuildCalls, llm, makeArgs };
}

await test('verbatim-pi-ai-error-skips-verbatim-omit-keeps-effort-on-compact-then-omits', async () => {
  const f = verbatimChainFixture([
    { code: 'PI_AI_ERROR', message: opaqueMessage },
    { code: 'PI_AI_ERROR', message: opaqueMessage },
  ]);
  const res = await summarizeWithChain(f.makeArgs());
  assert.equal(res.rawText, 'accepted-summary');
  assert.equal(res.isolatedTranscript, true);
  assert.deepEqual(f.modes, ['verbatim', 'compact', 'compact']);
  assert.deepEqual(sentEfforts(f.calls), ['low', 'low', 'omitted']);
  assert.equal(f.rebuildCalls.length, 1);

  // Next compaction on the same session/route must still start in verbatim mode.
  const next = await summarizeWithChain(f.makeArgs());
  assert.equal(next.rawText, 'accepted-summary');
  assert.equal(next.isolatedTranscript, false);
  assert.equal(f.modes[3], 'verbatim');
  assert.equal(sentEfforts(f.calls)[3], 'low');
});

await test('verbatim-invalid-request-downgrades-once-keeps-effort-and-second-fails-fast', async () => {
  const ok = verbatimChainFixture([{ code: 'INVALID_REQUEST', message: opaqueMessage }]);
  const res = await summarizeWithChain(ok.makeArgs());
  assert.equal(res.rawText, 'accepted-summary');
  assert.deepEqual(ok.modes, ['verbatim', 'compact']);
  assert.deepEqual(sentEfforts(ok.calls), ['low', 'low']);

  const failTwice = verbatimChainFixture([
    { code: 'INVALID_REQUEST', message: opaqueMessage },
    { code: 'INVALID_REQUEST', message: opaqueMessage },
  ], { retryCount: 2 });
  await assert.rejects(summarizeWithChain(failTwice.makeArgs()));
  assert.deepEqual(failTwice.modes, ['verbatim', 'compact']);
  assert.deepEqual(sentEfforts(failTwice.calls), ['low', 'low']);

  const failMixedTransport = verbatimChainFixture([
    { code: 'INVALID_REQUEST', message: opaqueMessage },
    err('INVALID_REQUEST', { message: opaqueMessage, cause: err('ETIMEDOUT') }),
  ], { retryCount: 2 });
  await assert.rejects(summarizeWithChain(failMixedTransport.makeArgs()));
  assert.deepEqual(failMixedTransport.modes, ['verbatim', 'compact'], 'downgraded INVALID_REQUEST with ETIMEDOUT cause must fail fast');

  const failWrappedMixedTransport = verbatimChainFixture([
    { code: 'INVALID_REQUEST', message: opaqueMessage },
    err('PI_AI_ERROR', { message: opaqueMessage, cause: err('INVALID_REQUEST', { message: opaqueMessage, cause: err('ETIMEDOUT') }) }),
  ], { retryCount: 2 });
  await assert.rejects(summarizeWithChain(failWrappedMixedTransport.makeArgs()));
  assert.deepEqual(failWrappedMixedTransport.modes, ['verbatim', 'compact'], 'wrapped PI_AI_ERROR -> INVALID_REQUEST -> ETIMEDOUT must fail fast');

  // Shared downgrade state prevents a second downgrade across image-strip retries.
  const sharedState = { used: false };
  const f1 = verbatimChainFixture([{ code: 'INVALID_REQUEST', message: opaqueMessage }], { verbatimCompactDowngradeState: sharedState });
  const r1 = await summarizeWithChain(f1.makeArgs());
  assert.equal(r1.rawText, 'accepted-summary');
  assert.equal(sharedState.used, true);
  const f2 = verbatimChainFixture([{ code: 'INVALID_REQUEST', message: opaqueMessage }], { verbatimCompactDowngradeState: sharedState });
  await assert.rejects(summarizeWithChain(f2.makeArgs()));
  assert.deepEqual(f2.modes, ['verbatim']);

  // Single downgrade cap even when a second target is present in the chain.
  const multi = verbatimChainFixture([
    { code: 'INVALID_REQUEST', message: opaqueMessage },
    { code: 'INVALID_REQUEST', message: opaqueMessage },
  ], { retryCount: 0 });
  const multiArgs = multi.makeArgs();
  multiArgs.chain.targets.push({ provider: 'fixture', model: 'second-model' });
  await assert.rejects(summarizeWithChain(multiArgs));
  assert.deepEqual(multi.modes, ['verbatim', 'compact']);
});

await test('verbatim-explicit-4xx-auth-quota-overflow-image-policy-and-frozen-param-fail-fast', async () => {
  for (const failure of [
    err('INVALID_REQUEST', { message: opaqueMessage, status: 400 }),
    err('INVALID_REQUEST', { message: opaqueMessage, status: 401 }),
    err('INVALID_REQUEST', { message: opaqueMessage, status: 403 }),
    err('INVALID_REQUEST', { message: 'invalid_api_key' }),
    err('INVALID_REQUEST', { message: 'insufficient_quota' }),
    err('INVALID_REQUEST', { message: 'context length exceeded' }),
    err('INVALID_REQUEST', { message: 'does not support image input' }),
    err('INVALID_REQUEST', { message: 'content_policy violation' }),
    Object.freeze(err('INVALID_REQUEST', { message: opaqueMessage, param: 'input' })),
    Object.freeze(err('INVALID_REQUEST', { message: opaqueMessage, cause: new Error('upstream'), param: 'input' })),
    Object.freeze(err('PI_AI_ERROR', { message: opaqueMessage, cause: new Error('upstream'), error: Object.freeze({ param: 'reasoning.effort' }) })),
    Object.freeze(err('INVALID_REQUEST', { message: opaqueMessage, cause: new Error('upstream'), response: Object.freeze({ body: Object.freeze({ error: Object.freeze({ code: 'content_policy_violation' }) }) }) })),
  ]) {
    const f = verbatimChainFixture([failure], { retryCount: 2 });
    await assert.rejects(summarizeWithChain(f.makeArgs()));
    assert.equal(f.calls.length, 1, `expected strict 0-retry for ${failure.message} param=${failure.param ?? failure.error?.param ?? ''}`);
    assert.deepEqual(f.modes, ['verbatim']);
  }
});

await test('verbatim-downgrade-skipped-during-background-warmup', async () => {
  const f = verbatimChainFixture([{ code: 'PI_AI_ERROR', message: opaqueMessage }], { retryCount: 0 });
  const warmupArgs = { ...f.makeArgs(), warmup: true };
  const res = await summarizeWithChain(warmupArgs);
  assert.equal(res.rawText, 'accepted-summary');
  assert.deepEqual(f.modes, ['verbatim', 'verbatim']);
  assert.deepEqual(sentEfforts(f.calls), ['low', 'omitted']);
});

function createPureChatEngineFixture(root) {
  const turns = [
    buildMessage('user', 'PREFIX_CONTEXT_USER: Keep baseline architecture stable. ' + 'Prefix '.repeat(40)),
    buildMessage('assistant', 'PREFIX_CONTEXT_ASSISTANT: Baseline recorded. ' + 'Prefix '.repeat(40)),
  ];
  for (let i = 1; i <= 4; i++) {
    turns.push(buildMessage('user', `PURE_CHAT_USER_TURN_${i}: Keep port ${8000 + i} and retry budget ${i}. ` + 'Detail '.repeat(90)));
    turns.push(i === 1
      ? {
          type: 'assistant/message',
          surfaceOp: 'append',
          data: {
            message: {
              role: 'assistant',
              source: { kind: 'assistant' },
              content: [
                { type: 'reasoning', text: 'UNSIGNED_PURE_CHAT_REASONING_TO_STRIP' },
                { type: 'text', text: `PURE_CHAT_ASSISTANT_TURN_${i}: Recorded port ${8000 + i}. ` + 'Analysis '.repeat(90) },
              ],
            },
          },
        }
      : buildMessage('assistant', `PURE_CHAT_ASSISTANT_TURN_${i}: Recorded port ${8000 + i}. ` + 'Analysis '.repeat(90)));
  }
  const session = createSession([buildMessage('system', 'System prompt.'), ...turns], { id: 'pure-chat-verbatim' });
  const harness = createHarness(root, session, {
    window: 200000,
    config: { summaryReasoningEffort: 'auto', summaryRetryCount: 0, summaryRetryDelayMs: 0, language: 'en' },
    respond: () => buildDraft(['Pure chat summary.']),
  });
  const seen = [];
  const validSummary = buildDraft([
    'Port 8001, 8002, 8003, 8004 with retry budgets 1, 2, 3, 4.',
    'All four pure-chat turns recorded cleanly.',
    'None.',
    'Continue implementation.',
  ]);
  let failNext = true;
  harness.engine.ctx.llm.resolveModelInfo = async () => ({
    contextWindow: 200000,
    defaultMaxTokens: 8192,
    reasoning: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  });
  harness.engine.ctx.llm.stream = async function* (opts) {
    seen.push({
      effort: 'reasoningEffort' in opts ? opts.reasoningEffort : 'omitted',
      messages: structuredClone(opts.messages),
    });
    if (failNext) {
      failNext = false;
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: opaqueMessage } } };
      return;
    }
    yield { type: 'text-delta', text: validSummary };
    yield { type: 'finish', kind: 'stop' };
  };
  const armNextFailure = (v) => { failNext = v; };
  harness.agent.options.reasoningEffort = 'high';
  harness.session.requestHeader = () => ({ config: { provider: 'p', model: 'm', maxTokens: 8192, reasoningEffort: 'high' }, tools: [] });
  return { ...harness, session, seen, armNextFailure };
}

function summarizeMessageShape(messages) {
  const joined = messages.map((m) => (m.content ?? []).map((b) => b.text ?? '').join('\n')).join('\n');
  return { count: messages.length, roles: messages.map((m) => m.role), joined };
}

await test('engine-span-commit-pure-chat-downgrades-verbatim-to-compact-and-restores-verbatim', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'weave-verbatim-span-'));
  const f = createPureChatEngineFixture(scratch.path);
  try {
    const seqs = f.session.surface.nodes.slice(3, 9);
    const first = await f.engine._compactSpan(seqs[0], seqs.at(-1), f.agent, new AbortController().signal, {
      preservePrefixCache: true,
    }, 0);
    assert.ok(first?.compactionId);
    assert.equal(f.seen.length, 2);
    assert.deepEqual(f.seen.map((s) => s.effort), ['low', 'low']);
    const shape1 = summarizeMessageShape(f.seen[0].messages);
    const shape2 = summarizeMessageShape(f.seen[1].messages);
    assert.notDeepEqual(f.seen[1].messages, f.seen[0].messages, 'compact downgrade must rewrite messages on pure-chat input');
    assert.ok(shape1.joined.includes('PREFIX_CONTEXT_USER'), 'verbatim must include retained prefix context');
    assert.ok(shape1.joined.includes('UNSIGNED_PURE_CHAT_REASONING_TO_STRIP'), 'verbatim must preserve unsigned reasoning');
    assert.ok(!shape2.joined.includes('PREFIX_CONTEXT_USER'), 'compact rebuild must drop verbatim prefix context');
    assert.ok(!shape2.joined.includes('UNSIGNED_PURE_CHAT_REASONING_TO_STRIP'), 'compact rebuild must strip unsigned reasoning');
    assert.ok(!shape2.joined.includes('Incremental span:'), 'compact rebuild must drop verbatim prefixBoundary note');
    assert.ok(shape2.count < shape1.count, `expected compact message count (${shape2.count}) < verbatim (${shape1.count})`);
    assert.ok(shape2.joined.includes('Memory') || shape2.joined.includes('requirement') || shape2.joined.includes('preserve') || shape2.joined.includes('PRESERVE'), 'compact input must keep memoryPolicyInstruction');

    // Subsequent compaction on the same session starts in verbatim mode again.
    f.armNextFailure(false);
    f.session.append('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Next turn ' + 'x'.repeat(300) }] }, { surfaceOp: 'append' });
    f.session.append('assistant/message', { message: { role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text: 'Next reply ' + 'y'.repeat(300) }] } }, { surfaceOp: 'append' });
    const nextSeqs = f.session.surface.nodes.slice(3);
    await f.engine._compactSpan(nextSeqs[0], nextSeqs.at(-1), f.agent, new AbortController().signal, {
      preservePrefixCache: true,
    }, 0);
    assert.equal(f.seen.length, 3);
    const shape3 = summarizeMessageShape(f.seen[2].messages);
    assert.ok(shape3.joined.includes('PREFIX_CONTEXT_USER'), 'subsequent compaction must still start in verbatim mode');
    assert.ok(shape3.joined.includes('Incremental span:'), 'subsequent compaction must include verbatim prefixBoundary note');
  } finally {
    f.engine.dispose();
  }
});

await test('engine-parallel-fold-pure-chat-downgrades-verbatim-to-compact-with-memory-instruction', async () => {
  await using scratch = await mkdtempDisposable(join(tmpdir(), 'weave-verbatim-fold-'));
  const f = createPureChatEngineFixture(scratch.path);
  try {
    const seqs = f.session.surface.nodes.slice(3, 9);
    const { spec: budgetSpec } = await resolveBudget(f);
    const policy = f.engine.config;
    const precomputed = buildPrecomputedSliceSpec(f.engine, f.session, seqs, policy, {
      preservePrefixCache: true,
      budgetSpec,
    });
    const expectedInstruction = memoryPolicyInstruction(precomputed.memorySelection, { includeRetained: policy?.cachePreservePrefix !== false });
    const targets = f.engine._resolveSummaryTargets(policy, f.agent);
    const capacity = await resolveSummaryCapacity(f.engine.ctx, targets, { ...policy, maxTokens: 4096 });
    const res = await generateValidatedPrecomputedSpan(f.engine, {
      session: f.session,
      agent: f.agent,
      policy,
      budgetSpec,
      targets,
      capacity,
      maxTokens: 4096,
      signal: new AbortController().signal,
      spec: precomputed,
    });
    assert.ok(res?.compactionId);
    assert.equal(f.seen.length, 2);
    assert.deepEqual(f.seen.map((s) => s.effort), ['low', 'low']);
    const shape1 = summarizeMessageShape(f.seen[0].messages);
    const shape2 = summarizeMessageShape(f.seen[1].messages);
    assert.notDeepEqual(f.seen[1].messages, f.seen[0].messages, 'parallel-fold downgrade must rewrite pure-chat messages to compact');
    assert.ok(shape1.joined.includes('PREFIX_CONTEXT_USER'), 'parallel-fold verbatim must include retained prefix context');
    assert.ok(shape1.joined.includes('UNSIGNED_PURE_CHAT_REASONING_TO_STRIP'), 'parallel-fold verbatim must preserve unsigned reasoning');
    assert.ok(!shape2.joined.includes('PREFIX_CONTEXT_USER'), 'parallel-fold compact rebuild must drop verbatim prefix context');
    assert.ok(!shape2.joined.includes('UNSIGNED_PURE_CHAT_REASONING_TO_STRIP'), 'parallel-fold compact rebuild must strip unsigned reasoning');
    assert.ok(!shape2.joined.includes('Incremental span:'), 'parallel-fold compact rebuild must drop verbatim prefixBoundary note');
    assert.ok(shape2.count < shape1.count, `expected compact message count (${shape2.count}) < verbatim (${shape1.count})`);
    assert.ok(shape2.joined.includes(expectedInstruction), 'parallel-fold compact rebuild must append memoryPolicyInstruction');
  } finally {
    f.engine.dispose();
  }
});

await test('invalid-prompt-and-safety-errors-never-retry-downgrade-or-failover', async () => {
  const cases = [
    ['code-invalid-prompt', () => Object.assign(new Error('rejected'), { code: 'invalid_prompt', ...zeroOutput })],
    ['type-invalid-request-code-invalid-prompt', () => Object.assign(new Error('rejected'), { code: 'invalid_prompt', type: 'invalid_request_error', ...zeroOutput })],
    ['openai-safety-invalid-prompt', () => Object.assign(new Error('blocked'), { code: 'openai_safety:invalid_prompt', ...zeroOutput })],
    ['safety-check-failed', () => Object.assign(new Error('blocked'), { code: 'safety_check_failed', ...zeroOutput })],
    ['content-policy-violation', () => Object.assign(new Error('blocked'), { code: 'content_policy_violation', ...zeroOutput })],
    ['zh-safety-check-rejected', () => opaqueError({ message: '上游安全检查拒绝了本次提示', ...zeroOutput })],
    ['zh-safety-short', () => Object.assign(new Error('安全检查拒绝'), { code: 'INVALID_REQUEST_ERROR', ...zeroOutput })],
    ['zh-safety-policy', () => Object.assign(new Error('安全策略拒绝该请求'), { code: 'STREAM_ERROR', ...zeroOutput })],
    ['en-usage-policy', () => opaqueError({ message: 'This request violates our usage policy.', ...zeroOutput })],
    ['nested-cause-invalid-prompt', () => err('PI_AI_ERROR', { message: opaqueMessage, ...zeroOutput, cause: { code: 'invalid_prompt' } })],
    ['nested-body-error-safety', () => err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, body: { error: { code: 'openai_safety:invalid_prompt' } } })],
    ['nested-response-body-error', () => err('STREAM_ERROR', { message: 'stream closed', ...zeroOutput, response: { body: { error: { type: 'invalid_request_error', code: 'invalid_prompt' } } } })],
    ['nested-details-errors-string', () => err('SUMMARY_TIMEOUT', { timeoutMs: 5000, details: { errors: ['上游安全检查拒绝了本次提示'] } })],
    ['unsupported-effort-masked-by-safety', () => Object.assign(new Error('reasoning_effort is not supported: invalid_prompt'), { code: 'invalid_prompt', ...zeroOutput })],
    ['large-failures-array-with-safety-cause', () => err('PI_AI_ERROR', { message: opaqueMessage, ...zeroOutput, failures: Array.from({ length: 40 }, (_, i) => `unrelated-${i}`), cause: { code: 'invalid_prompt' } })],
  ];

  for (const [label, makeError] of cases) {
    const sample = makeError();
    assert.equal(isSafetyOrInvalidPromptError(sample), true, `${label}: must classify as safety/invalid_prompt`);
    assert.equal(retryableSummaryError(sample), false, `${label}: retryableSummaryError must be false`);
    assert.equal(isZeroOutputOpaquePiAiError(sample), false, `${label}: isZeroOutputOpaquePiAiError must be false`);
    assert.equal(isZeroOutputOpaqueVerbatimError(sample), false, `${label}: isZeroOutputOpaqueVerbatimError must be false`);

    let rebuildCalls = 0;
    const f = fixture(() => { throw makeError(); }, {
      ...autoEffort,
      preservePrefixCache: true,
      retryCount: 2,
      rebuildIsolatedInput: () => {
        rebuildCalls += 1;
        return { messages: [{ role: 'user', content: [{ type: 'text', text: 'compact fallback' }] }] };
      },
    });
    f.args.chain = {
      targets: [
        { provider: 'fixture', model: 'test' },
        { provider: 'backup', model: 'fallback', routeSource: 'config-fallback' },
      ],
    };
    await assert.rejects(() => summarizeWithChain(f.args));
    assert.equal(f.calls.length, 1, `${label}: must dispatch strictly once (no retry, no omit-effort, no downgrade, no failover)`);
    assert.equal(rebuildCalls, 0, `${label}: must never rebuild isolated compact input`);
  }
});

await test('safety-refusal-finish-states-response-data-and-parallel-pool-fail-closed', async () => {
  // 1) finish.reason.message = 'invalid_prompt' (without failure) -> 1 dispatch and rejects
  for (const finishChunk of [
    { type: 'finish', kind: 'error', reason: { message: 'invalid_prompt' } },
    { type: 'finish', reason: { kind: 'error', message: 'invalid_prompt' } },
  ]) {
    let rebuildCalls = 0;
    const f = fixture(() => '', {
      ...autoEffort,
      preservePrefixCache: true,
      retryCount: 2,
      rebuildIsolatedInput: () => {
        rebuildCalls += 1;
        return { messages: [{ role: 'user', content: [{ type: 'text', text: 'compact fallback' }] }] };
      },
    });
    f.args.chain = {
      targets: [
        { provider: 'fixture', model: 'test' },
        { provider: 'backup', model: 'fallback', routeSource: 'config-fallback' },
      ],
    };
    f.args.ctx.llm.stream = async function* (opts) {
      f.calls.push(opts);
      yield finishChunk;
    };
    const caught = await summarizeWithChain(f.args).then(() => null, (e) => e);
    assert.ok(caught, 'finish.reason.message=invalid_prompt must reject');
    assert.equal(isSafetyOrInvalidPromptError(caught), true);
    assert.equal(f.calls.length, 1, 'must dispatch strictly once');
    assert.equal(rebuildCalls, 0, 'must never rebuild isolated compact input');
  }

  // 2) Safety finish kinds with zero text -> 1 dispatch and rejects with CONTENT_FILTER (not EMPTY_SUMMARY retry)
  for (const kind of ['content_filter', 'content-filter', 'safety', 'refusal', 'moderation']) {
    const f = fixture(() => '', { ...autoEffort, preservePrefixCache: true, retryCount: 2 });
    f.args.ctx.llm.stream = async function* (opts) {
      f.calls.push(opts);
      yield { type: 'finish', kind };
    };
    const caught = await summarizeWithChain(f.args).then(() => null, (e) => e);
    assert.ok(caught, `finish.kind=${kind} must reject`);
    assert.equal(caught.code === 'CONTENT_FILTER' || caught.cause?.code === 'CONTENT_FILTER', true, `expected CONTENT_FILTER for ${kind}, got ${caught.code}`);
    assert.equal(isSafetyOrInvalidPromptError(caught), true);
    assert.equal(f.calls.length, 1, `finish.kind=${kind} must dispatch strictly once`);
  }

  // 3) response.data.error.code = 'invalid_prompt' and data.error.code = 'invalid_prompt' -> 1 dispatch & predicates false
  for (const sample of [
    err('PI_AI_ERROR', { message: opaqueMessage, ...zeroOutput, response: { data: { error: { code: 'invalid_prompt' } } } }),
    err('INVALID_REQUEST', { message: opaqueMessage, ...zeroOutput, data: { error: { code: 'invalid_prompt' } } }),
  ]) {
    assert.equal(isSafetyOrInvalidPromptError(sample), true);
    assert.equal(retryableSummaryError(sample), false);
    assert.equal(isZeroOutputOpaquePiAiError(sample), false);
    assert.equal(isZeroOutputOpaqueVerbatimError(sample), false);
    const f = fixture(() => { throw sample; }, { ...autoEffort, preservePrefixCache: true, retryCount: 2 });
    await assert.rejects(() => summarizeWithChain(f.args));
    assert.equal(f.calls.length, 1);
  }

  // 4) Outer HTTP 429 + inner invalid_prompt through runConcurrentPool -> 1 call, aborts without requeue/noteRateLimit
  let poolUpstreamCalls = 0;
  let noteRateLimitCalled = false;
  const poolErr = await runConcurrentPool([0, 1], {
    concurrency: 1,
    maxRateLimitRetries: 3,
    worker: async (_item, _idx, _sig, poolControl) => {
      const f = fixture(() => {
        poolUpstreamCalls += 1;
        throw err('RATE_LIMIT', {
          status: 429,
          message: 'HTTP 429 Too Many Requests',
          cause: { code: 'invalid_prompt', message: 'invalid_prompt' },
        });
      }, {
        retryCount: 2,
        onAttemptError: (attemptErr) => {
          if (!isSafetyOrInvalidPromptError(attemptErr) && (attemptErr?.status === 429)) {
            noteRateLimitCalled = true;
            poolControl.noteRateLimit();
          }
        },
      });
      await summarizeWithChain(f.args);
    },
  }).then(() => null, (e) => e);
  assert.ok(poolErr, 'pool must reject on 429 wrapping invalid_prompt');
  assert.equal(isSafetyOrInvalidPromptError(poolErr), true);
  assert.equal(poolUpstreamCalls, 1, 'must abort after 1 call without requeueing');
  assert.equal(noteRateLimitCalled, false, 'must not trigger noteRateLimit');

  // 5) Valid 3-section Markdown followed by finish.kind='content_filter' -> 1 dispatch and rejects (never succeeds!)
  const fPartial = fixture(() => '', { ...autoEffort, preservePrefixCache: true, retryCount: 2 });
  fPartial.args.ctx.llm.stream = async function* (opts) {
    fPartial.calls.push(opts);
    yield {
      type: 'text-delta',
      text: [
        '## 1. Active Constraints and Parameters',
        '- Keep port=8443.',
        '## 2. Verified State and Artifacts',
        '- Checked ok.',
        '## 3. Decisions, Open Issues and Next',
        '- Ship release.',
      ].join('\n'),
    };
    yield { type: 'finish', kind: 'content_filter' };
  };
  const partialCaught = await summarizeWithChain(fPartial.args).then(() => null, (e) => e);
  assert.ok(partialCaught, '3-section Markdown ending in content_filter must reject');
  assert.equal(partialCaught.code === 'CONTENT_FILTER' || partialCaught.cause?.code === 'CONTENT_FILTER', true);
  assert.equal(fPartial.calls.length, 1, 'must not retry after content_filter');

  // 6) Codex Round 1 rework regressions:
  // 6a) Top-level finish code, structured detail object, and reason='invalid_prompt'
  for (const finishChunk of [
    { type: 'finish', kind: 'error', code: 'invalid_prompt' },
    { type: 'finish', kind: 'error', detail: { code: 'invalid_prompt' } },
    { type: 'finish', kind: 'error', reason: { message: 'request rejected' }, detail: 'invalid_prompt' },
    { type: 'finish', reason: 'invalid_prompt' },
  ]) {
    const f = fixture(() => '', { ...autoEffort, preservePrefixCache: true, retryCount: 2 });
    f.args.ctx.llm.stream = async function* (opts) {
      f.calls.push(opts);
      yield { type: 'text-delta', text: '## 1. Rules\nA\n## 2. State\nB\n## 3. Next\nC' };
      yield finishChunk;
    };
    const caught = await summarizeWithChain(f.args).then(() => null, (e) => e);
    assert.ok(caught, `finish chunk ${JSON.stringify(finishChunk)} must reject`);
    assert.equal(f.calls.length, 1, `finish chunk ${JSON.stringify(finishChunk)} must dispatch once`);
  }

  // 6b) Sticky safety finish beats subsequent ECONNRESET or second finish.kind='stop'
  for (const followUp of ['throw', 'stop']) {
    const f = fixture(() => '', { ...autoEffort, preservePrefixCache: true, retryCount: 2 });
    f.args.ctx.llm.stream = async function* (opts) {
      f.calls.push(opts);
      yield { type: 'text-delta', text: '## 1. Rules\nA\n## 2. State\nB\n## 3. Next\nC' };
      yield { type: 'finish', kind: 'content_filter' };
      if (followUp === 'throw') throw err('ECONNRESET');
      yield { type: 'finish', kind: 'stop' };
    };
    const caught = await summarizeWithChain(f.args).then(() => null, (e) => e);
    assert.ok(caught, `sticky content_filter + ${followUp} must reject`);
    assert.equal(caught.code === 'CONTENT_FILTER' || caught.cause?.code === 'CONTENT_FILTER', true);
    assert.equal(f.calls.length, 1, `sticky content_filter + ${followUp} must dispatch once`);
  }

  // 6c) Frozen STREAM_ERROR with kind='refusal' and existing ordinary cause, plus SUMMARY_TIMEOUT carrying safety failure
  const frozenRefusal = Object.freeze(Object.assign(new Error('refused'), {
    code: 'STREAM_ERROR',
    kind: 'refusal',
    cause: new Error('ordinary transport'),
  }));
  const fFrozen = fixture(() => { throw frozenRefusal; }, { ...autoEffort, retryCount: 2 });
  await assert.rejects(() => summarizeWithChain(fFrozen.args));
  assert.equal(fFrozen.calls.length, 1, 'frozen kind=refusal must dispatch once');

  let timeoutPoolCalls = 0;
  const timeoutSafetyErr = await runConcurrentPool([0, 1], {
    concurrency: 1,
    maxRateLimitRetries: 2,
    worker: async () => {
      const f = fixture(() => {
        timeoutPoolCalls += 1;
        throw err('SUMMARY_TIMEOUT', {
          status: 429,
          timeoutMs: 5000,
          failures: [{ code: 'invalid_prompt' }],
        });
      }, { retryCount: 2 });
      await summarizeWithChain(f.args);
    },
  }).then(() => null, (e) => e);
  assert.ok(timeoutSafetyErr);
  assert.equal(timeoutPoolCalls, 1, 'SUMMARY_TIMEOUT wrapping invalid_prompt must abort pool after 1 dispatch');

  // 6d) String-only 'refusal' errors
  for (const makeErr of [
    () => err('PI_AI_ERROR', { message: 'refusal', ...zeroOutput }),
    () => ({ kind: 'error', error: 'refusal' }),
  ]) {
    const f = fixture(() => '', { ...autoEffort, retryCount: 2 });
    f.args.ctx.llm.stream = async function* (opts) {
      f.calls.push(opts);
      const item = makeErr();
      if (item instanceof Error) throw item;
      yield { type: 'finish', ...item };
    };
    await assert.rejects(() => summarizeWithChain(f.args));
    assert.equal(f.calls.length, 1, 'string-only refusal must dispatch once');
  }

  // 6e) Traversal bound: 32 distinct errors[] (invalid_prompt last) and cause.error.code='invalid_prompt' with 40 failures
  const bigErrors = err('RATE_LIMIT', {
    status: 429,
    message: 'HTTP 429',
    errors: Array.from({ length: 32 }, (_, i) => (i === 31 ? { code: 'invalid_prompt' } : { message: `e-${i}` })),
  });
  const nestedCauseWithFailures = err('RATE_LIMIT', {
    status: 429,
    message: 'HTTP 429',
    failures: Array.from({ length: 40 }, (_, i) => ({ message: `f-${i}` })),
    cause: { error: { code: 'invalid_prompt' } },
  });
  assert.equal(isSafetyOrInvalidPromptError(nestedCauseWithFailures), true);
  for (const sample of [bigErrors, nestedCauseWithFailures]) {
    assert.equal(retryableSummaryError(sample), false);
    const f = fixture(() => { throw sample; }, { ...autoEffort, retryCount: 2 });
    await assert.rejects(() => summarizeWithChain(f.args));
    assert.equal(f.calls.length, 1, 'bounded safety scan must fail closed after 1 dispatch');
  }

  // 6f) Non-safety "safety" prose must NOT suppress legitimate retries
  for (const sample of [
    err('ECONNRESET', { message: 'connect ECONNRESET safety.example.com:443' }),
    err('RATE_LIMIT', { status: 429, message: 'HTTP 429 limit reached including safety margin' }),
  ]) {
    assert.equal(isSafetyOrInvalidPromptError(sample), false);
    assert.equal(retryableSummaryError(sample), true);
    const f = fixture(() => { throw sample; }, { ...autoEffort, retryCount: 2 });
    await assert.rejects(() => summarizeWithChain(f.args));
    assert.equal(f.calls.length, 3, 'ordinary transport/429 containing safety hostname/margin must retry 3 times');
  }
  const fHeading = fixture(() => '', { ...autoEffort, retryCount: 2 });
  fHeading.args.ctx.llm.stream = async function* (opts) {
    fHeading.calls.push(opts);
    yield { type: 'text-delta', text: '## 1. Safety Checks\nA\n## 2. State\nB' };
    yield { type: 'finish', kind: 'stop' };
  };
  fHeading.args.options.validate = () => ({ ok: false, code: 'SUMMARY_STRUCTURE_INVALID', message: 'missing section 3; detected headings: 1. Safety Checks | 2. State' });
  await assert.rejects(() => summarizeWithChain(fHeading.args));
  assert.equal(fHeading.calls.length, 3, 'malformed heading "## 1. Safety Checks" must still retry');

  // 7) Codex Round 2 residual regressions:
  // 7a) Sticky metadata-based safety finishes beat subsequent ECONNRESET or second finish.kind='stop'
  for (const finishChunk of [
    { type: 'finish', kind: 'error', code: 'invalid_prompt' },
    { type: 'finish', kind: 'error', detail: { code: 'invalid_prompt' } },
    { type: 'finish', kind: 'stop', detail: { code: 'invalid_prompt' } },
  ]) {
    for (const followUp of ['throw', 'stop']) {
      const f = fixture(() => '', { ...autoEffort, preservePrefixCache: true, retryCount: 2 });
      f.args.ctx.llm.stream = async function* (opts) {
        f.calls.push(opts);
        yield { type: 'text-delta', text: '## 1. Rules\nA\n## 2. State\nB\n## 3. Next\nC' };
        yield finishChunk;
        if (followUp === 'throw') throw err('ECONNRESET');
        yield { type: 'finish', kind: 'stop' };
      };
      const caught = await summarizeWithChain(f.args).then(() => null, (e) => e);
      assert.ok(caught, `sticky metadata ${JSON.stringify(finishChunk)} + ${followUp} must reject`);
      assert.equal(f.calls.length, 1, `sticky metadata ${JSON.stringify(finishChunk)} + ${followUp} must dispatch once`);
    }
  }

  // 7b) Truncated 32-entry safety inspection stays suppressed across timeout aggregation, pool, and recoverable flag
  let truncTimeoutCalls = 0;
  const truncTimeoutErr = await runConcurrentPool([0, 1], {
    concurrency: 1,
    maxRateLimitRetries: 2,
    worker: async () => {
      const f = fixture(() => {
        truncTimeoutCalls += 1;
        throw err('SUMMARY_TIMEOUT', {
          status: 429,
          timeoutMs: 5000,
          failures: Array.from({ length: 32 }, (_, i) => (i === 31 ? { code: 'invalid_prompt' } : { message: `f-${i}` })),
        });
      }, { retryCount: 2 });
      await summarizeWithChain(f.args);
    },
  }).then(() => null, (e) => e);
  assert.ok(truncTimeoutErr);
  assert.equal(truncTimeoutErr.safetyBlocked, true, 'truncated timeout must preserve safetyBlocked=true');
  assert.equal(isSafetyRetrySuppressedError(truncTimeoutErr), true);
  assert.equal(truncTimeoutCalls, 1, 'truncated 32-failure timeout must dispatch strictly once in pool');

  const truncImageErr = err('UNSUPPORTED_CONTENT', {
    status: 400,
    errors: Array.from({ length: 32 }, (_, i) => (i === 31 ? { code: 'invalid_prompt' } : { message: `e-${i}` })),
  });
  assert.equal(isSafetyRetrySuppressedError(truncImageErr), true);
  const fTruncImg = fixture(() => { throw truncImageErr; }, { ...autoEffort, retryCount: 2 });
  const truncImgCaught = await summarizeWithChain(fTruncImg.args).then(() => null, (e) => e);
  assert.ok(truncImgCaught);
  assert.equal(truncImgCaught.recoverable, false, 'truncated safety UNSUPPORTED_CONTENT must not be recoverable');
  assert.equal(fTruncImg.calls.length, 1);

  // 7c) Nested safety code under CONTENT_RETRY_CODES (EMPTY_SUMMARY) still blocks retries
  const fNestedEmpty = fixture(() => '', { ...autoEffort, retryCount: 2 });
  fNestedEmpty.args.ctx.llm.stream = async function* (opts) {
    fNestedEmpty.calls.push(opts);
    yield { type: 'finish', kind: 'error', code: 'EMPTY_SUMMARY', error: { code: 'invalid_prompt' } };
  };
  const nestedEmptyCaught = await summarizeWithChain(fNestedEmpty.args).then(() => null, (e) => e);
  assert.ok(nestedEmptyCaught, 'EMPTY_SUMMARY wrapping invalid_prompt must reject');
  assert.equal(isSafetyRetrySuppressedError(nestedEmptyCaught), true);
  assert.equal(fNestedEmpty.calls.length, 1, 'EMPTY_SUMMARY wrapping invalid_prompt must dispatch strictly once');
});

console.log(JSON.stringify({passed:results.filter(x=>x.pass).length,failed:results.filter(x=>!x.pass).length,results},null,2));if(results.some(x=>!x.pass))process.exitCode=1;
