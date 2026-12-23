import assert from 'node:assert/strict';
import {isNonSnippableCompactionError} from '../lib/bili-conflict.js';
import {failureExplanation} from '../lib/failure-diagnostics.js';
import {isOutputTokenTruncationError,isUnavailableIndependentTarget,summarizeWithChain} from '../lib/summary.js';
import {resolveSummaryCapacity} from '../lib/summary-budget.js';
import {SummaryAssembler} from '../lib/meter.js';
import {isExplicitHttp4xxError,retryableSummaryError,waitForSummaryRetry} from '../lib/summary-retry.js';
import {WeaveCompactionEngine} from '../lib/engine.js';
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
for(const code of ['SUMMARY_TIMEOUT','TIMEOUT','TRANSPORT','UND_ERR_BODY_TIMEOUT','ECONNRESET','EAI_AGAIN','EMPTY_SUMMARY'])await test(code+'-two-failures-then-success',async()=>{
 const f=fixture(n=>n<3?err(code,{timeoutMs:5000}):'accepted');const r=await summarizeWithChain(f.args);assert.equal(r.rawText,'accepted');assert.equal(f.calls.length,3);assert.equal(f.calls[0].maxTokens,1024);
});
for(const retryCount of [0,1,2,4])await test('configured-retry-count-'+retryCount,async()=>{
 const f=fixture(()=>timeout(),{retryCount});await assert.rejects(summarizeWithChain(f.args),e=>e.code==='SUMMARY_TIMEOUT'&&e.summaryAttempts===retryCount+1&&e.summaryAttemptLimit===retryCount+1&&e.summaryRetryExhausted);assert.equal(f.calls.length,retryCount+1);
});
await test('default-is-three-total-attempts',async()=>{const f=fixture(()=>err('ECONNRESET'));await assert.rejects(summarizeWithChain(f.args),e=>e.summaryAttempts===3);assert.equal(f.calls.length,3);});
await test('partial-response-not-merged-into-next-attempt',async()=>{const f=fixture(n=>n===1?'partial-reset':'accepted');const r=await summarizeWithChain(f.args);assert.equal(r.rawText,'accepted');assert.equal(f.calls.length,2);assert.deepEqual(f.calls[0].messages,f.calls[1].messages);});
await test('content-retry-keeps-source-prefix-and-supplies-repair-feedback',async()=>{
 const f=fixture(n=>n<3?'invalid':'accepted',{validate:r=>({ok:r.rawText==='accepted',code:'CONSTRAINT_LOST',message:'Retain production constraint',audit:{lost:[{seq:1,line:'Never change production data.',reason:'coverage'}]}})});
 const r=await summarizeWithChain(f.args);assert.equal(r.rawText,'accepted');assert.equal(f.calls.length,3);assert.deepEqual(f.calls[0].messages[0],f.calls[2].messages[0]);assert.match(JSON.stringify(f.calls[1].messages.at(-1)),/CONSTRAINT_LOST|Retain production constraint/);
});
await test('fallback-and-repair-share-one-attempt-limit',async()=>{const f=fixture(()=> 'invalid',{validate:()=>({ok:false,code:'CONSTRAINT_POLARITY_LOST',message:'opposite meaning'})});f.args.chain.targets.push({provider:'fallback',model:'test'});await assert.rejects(summarizeWithChain(f.args),e=>e.summaryAttempts===3);assert.deepEqual(f.calls.map(x=>x.provider),['fixture','fallback','fixture']);});
await test('zero-retries-disables-correction-too',async()=>{const f=fixture(()=> 'invalid',{retryCount:0,validate:()=>({ok:false,code:'CONSTRAINT_LOST'})});await assert.rejects(summarizeWithChain(f.args));assert.equal(f.calls.length,1);});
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

await test('reconstruct-queued-abort-preserves-baseline-microtask-timing', async () => {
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
      validate: () => ({ ok: false, code: 'CONSTRAINT_LOST', message: 'missing rule' }),
      reconstruct: () => {
        queueMicrotask(() => controller.abort(abortReason));
        return null;
      },
      onAttemptError: (error) => attemptErrors.push(error?.code),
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
  assert.deepEqual(attemptErrors, ['CONSTRAINT_LOST', 'ABORTED']);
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

console.log(JSON.stringify({passed:results.filter(x=>x.pass).length,failed:results.filter(x=>!x.pass).length,results},null,2));if(results.some(x=>!x.pass))process.exitCode=1;
