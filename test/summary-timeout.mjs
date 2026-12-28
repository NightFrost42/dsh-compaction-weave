import assert from 'node:assert/strict';
import {summarizeWithChain,resolveSummaryTargets} from '../lib/summary.js';
import {summaryTimeoutInfo,summaryTimeoutText,timeoutInfoFromEnd,timeoutForCommand} from '../lib/summary-timeout.js';
import {decorateCompactCommand} from '../lib/command-compact.js';
import {WeaveCompactionEngine} from '../lib/engine.js';
const rows=[];async function test(name,fn){try{await fn();rows.push({name,pass:true});}catch(e){rows.push({name,pass:false,error:e.message,stack:e.stack});}}
const timeout=()=>Object.assign(new Error('summarization timed out after 180000ms'),{code:'SUMMARY_TIMEOUT'});
const input={messages:[{role:'user',content:[{type:'text',text:'Private historical material.'}]}]};
function fixture(handler){const calls=[];const ctx={llm:{stream(options){calls.push(options);return handler(options,calls.length);}}};const args={ctx,agent:{session:{id:'timeout-test'}},input,chain:{targets:[{provider:'shep',model:'deepseek-v4.1-flash',reasoningEffort:'max'},{provider:'other',model:'fallback'}]},options:{retryCount:0,retryDelayMs:0,maxTokens:32768,timeoutMs:180000,language:'en'}};return {calls,args};}
await test('timeout-keeps-specific-code-and-stops-before-another-route',async()=>{const f=fixture(async function*(){throw timeout();});await assert.rejects(summarizeWithChain(f.args),e=>e.code==='SUMMARY_TIMEOUT'&&e.recoverable===false&&e.timeoutMs===180000&&e.target==='shep/deepseek-v4.1-flash');assert.equal(f.calls.length,1);assert.equal(f.calls[0].reasoningEffort,'max');assert.equal(f.calls[0].maxTokens,32768);});
await test('configured-two-attempt-limit-stops-before-queued-correction',async()=>{const f=fixture(async function*(o,n){if(n===2)throw timeout();yield {type:'text-delta',text:'bad'};});f.args.options.retryCount=1;f.args.options.validate=()=>({ok:false,code:'SUMMARY_STRUCTURE_INVALID',message:'needs repair'});await assert.rejects(summarizeWithChain(f.args),e=>e.code==='SUMMARY_TIMEOUT');assert.equal(f.calls.length,2);});
await test('cancellation-remains-cancellation-and-no-fallback',async()=>{const controller=new AbortController();const f=fixture(async function*(){controller.abort(Object.assign(new Error('cancelled'),{code:'ABORTED'}));throw controller.signal.reason;});f.args.signal=controller.signal;await assert.rejects(summarizeWithChain(f.args),e=>e.code==='ABORTED');assert.equal(f.calls.length,1);});
await test('hung-beforeRequest-is-bounded-by-summaryTimeoutMs-without-unhandled-rejection',async()=>{
 const f=fixture(async function*(){yield {type:'text-delta',text:'never reached'};});
 f.args.options.timeoutMs=5000;
 let afterMeta=null;
 let unhandled=null;
 const onUnhandled=(reason)=>{unhandled=reason;};
 process.once('unhandledRejection',onUnhandled);
 try{
  let rejectHung;
  f.args.options.beforeRequest=()=>new Promise((_,reject)=>{rejectHung=reject;});
  f.args.options.afterRequest=(meta)=>{afterMeta=meta;};
  const started=performance.now();
  await assert.rejects(summarizeWithChain(f.args),e=>e.code==='SUMMARY_TIMEOUT'&&e.timeoutMs===5000);
  const elapsed=performance.now()-started;
  assert.ok(elapsed>=4900&&elapsed<12000,`hung beforeRequest should respect summaryTimeoutMs floor, elapsed=${elapsed}ms`);
  assert.equal(f.calls.length,0,'llm.stream must not be invoked after timed-out beforeRequest');
  assert.equal(afterMeta?.requestStarted,false);
  rejectHung?.(new Error('late beforeRequest failure'));
  await new Promise(r=>setTimeout(r,20));
  assert.equal(unhandled,null);
 }finally{
  process.removeListener('unhandledRejection',onUnhandled);
 }
});
await test('caller-abort-cancels-hung-beforeRequest-without-calling-stream',async()=>{
 const f=fixture(async function*(){yield {type:'text-delta',text:'never reached'};});
 const controller=new AbortController();
 f.args.signal=controller.signal;
 f.args.options.timeoutMs=5000;
 f.args.options.beforeRequest=()=>new Promise(()=>{});
 setTimeout(()=>controller.abort(Object.assign(new Error('cancelled during beforeRequest'),{code:'ABORTED'})),25);
 await assert.rejects(summarizeWithChain(f.args),e=>e.code==='ABORTED');
 assert.equal(f.calls.length,0);
});
await test('caller abort cancels an unresponsive image capability probe before dispatch', async () => {
  const f = fixture(async function* () { throw new Error('unexpected stream'); });
  const controller = new AbortController();
  const reason = new Error('cancelled image capability probe');
  let probeSignal;
  f.args.signal = controller.signal;
  f.args.input = { messages: [{ role: 'user', content: [{ type: 'image', attachment: { bytes: 16 } }] }] };
  f.args.ctx.llm.resolveModelInfo = (provider, model, signal) => {
    probeSignal = signal;
    queueMicrotask(() => controller.abort(reason));
    return new Promise(() => {}); // Adapter ignores the signal.
  };
  let timer;
  try {
    const watchdog = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('image probe ignored cancellation')), 1000);
    });
    await assert.rejects(Promise.race([summarizeWithChain(f.args), watchdog]), (error) => error === reason);
    assert.equal(probeSignal.aborted, true);
    assert.equal(f.calls.length, 0);
  } finally {
    clearTimeout(timer);
  }
});
await test('successful-stream-remains-unchanged',async()=>{const f=fixture(async function*(){yield {type:'text-delta',text:'Complete summary.'};yield {type:'finish',kind:'stop'};});const result=await summarizeWithChain(f.args);assert.equal(result.rawText,'Complete summary.');assert.equal(f.calls.length,1);});
await test('actual-hard-deadline-captures-counts-without-text-and-no-fallback',async()=>{let returned=0;const f=fixture(()=>({[Symbol.asyncIterator](){let n=0;return {next(){n++;if(n===1)return Promise.resolve({done:false,value:{type:'reasoning-delta',text:'SECRET_REASONING'}});if(n===2)return Promise.resolve({done:false,value:{type:'text-delta',text:'SECRET_DRAFT'}});return new Promise(()=>{});},return(){returned++;return Promise.resolve({done:true});}};}}));f.args.options.timeoutMs=5000;const started=performance.now();let error;try{await summarizeWithChain(f.args);}catch(e){error=e;}assert.equal(error?.code,'SUMMARY_TIMEOUT');assert.equal(error.timeoutMs,5000);assert.equal(error.diagnostics.chunks,2);assert.ok(error.diagnostics.reasoningChars>0);assert.match(error.message,/textChars=/);assert.doesNotMatch(JSON.stringify(error)+error.message,/SECRET_/);assert.equal(f.calls.length,1);assert.equal(returned,1);assert.ok(f.calls[0].signal.aborted);const elapsed=performance.now()-started;assert.ok(elapsed>=4900&&elapsed<12000,`monotonic deadline elapsed ${elapsed}ms`);});
await test('deduplication-does-not-fabricate-a-backup',()=>{const agent={session:{requestHeader:()=>({config:{provider:'shep',model:'m'}})},options:{provider:'shep',model:'m'}};assert.equal(resolveSummaryTargets({config:{summarizationProvider:'shep',summarizationModel:'m'},agent}).targets.length,1);});
await test('configured Claude route keeps live or durable controls after deduplication', async () => {
  const current = { provider: 'anthropic', model: 'claude', reasoningEffort: 'max' };
  const stale = { provider: 'old', model: 'other', reasoningEffort: 'medium' };
  const config = { summarizationProvider: current.provider, summarizationModel: current.model };
  for (const modelSelection of [current, undefined]) {
    const f = fixture(async function* () {
      yield { type: 'text-delta', text: 'Complete summary.' };
      yield { type: 'finish', kind: 'stop' };
    });
    f.args.agent.options = stale;
    f.args.agent.session.requestHeader = () => ({ config: modelSelection ? stale : current });
    f.args.chain = resolveSummaryTargets({ config, agent: f.args.agent, modelSelection });
    f.args.options.singleTarget = true;
    f.args.options.reasoningEffortPolicy = 'auto';
    assert.equal(f.args.chain.targets.length, 2);
    assert.equal(f.args.chain.source, 'config');
    await summarizeWithChain(f.args);
    assert.equal(f.calls[0].reasoningEffort, 'max');
    f.args.options.primary = { ...current, reasoningEffort: 'high' };
    await summarizeWithChain(f.args);
    assert.equal(f.calls[1].reasoningEffort, 'high');
  }
});
await test('timeout-text-is-specific-and-bounded',()=>{const text=summaryTimeoutText(timeout());assert.match(text,/摘要请求超时（180 秒）/);assert.match(text,/原上下文仍保留/);assert.match(text,/手动/);});
await test('cause-wrapped-timeout-is-recognized',()=>{assert.equal(summaryTimeoutInfo(Object.assign(new Error('capacity'),{code:'COMPACTION_CAPACITY_BLOCKED',cause:timeout()})).timeoutMs,180000);});
await test('legacy-all-timeout-aggregate-is-recognized',()=>{assert.equal(summaryTimeoutInfo({code:'SUMMARY_ALL_FAILED',failures:[timeout()]}).timeoutMs,180000);});
await test('mixed-aggregate-is-not-misreported-as-only-timeout',()=>{assert.equal(summaryTimeoutInfo({code:'SUMMARY_ALL_FAILED',failures:[timeout(),{code:'AUTH'}]}),null);});
await test('cause-cycles-terminate',()=>{const e=new Error('loop');e.cause=e;assert.equal(summaryTimeoutInfo(e),null);});
await test('untrusted-provider-message-is-not-shown',()=>{const e=timeout();e.message+=' SECRET_TRANSCRIPT';assert.doesNotMatch(summaryTimeoutText(e),/SECRET/);assert.equal(summaryTimeoutInfo(new Error('SUMMARY_TIMEOUT: text')),null);});
await test('legacy-persisted-timeout-is-rendered',()=>{const e=timeoutInfoFromEnd('SUMMARY_ALL_FAILED: all summarization targets failed: shep/m → SUMMARY_TIMEOUT: summarization timed out after 180000ms');assert.equal(e.timeoutMs,180000);});
await test('direct-persisted-timeout-is-rendered',()=>{assert.equal(timeoutInfoFromEnd('SUMMARY_TIMEOUT: summarization timed out after 5000ms (chunks=0)').timeoutMs,5000);});
await test('non-timeout-log-is-not-classified',()=>{assert.equal(timeoutInfoFromEnd('SUMMARY_STRUCTURE_INVALID: quoted SUMMARY_TIMEOUT'),null);assert.equal(timeoutInfoFromEnd('SUMMARY_ALL_FAILED: all summarization targets failed: p/m → SUMMARY_TIMEOUT: timed out after 5ms | x/y → AUTH: denied'),null);});
function commandSession(events){return {seq:events.length,eventAt:n=>events[n]};}
const end=(id,error='SUMMARY_TIMEOUT: summarization timed out after 180000ms')=>({type:'compaction/end',data:{sourceCommandId:id,error}});
const start=id=>({type:'command/run',data:{commandId:id}});
const invoke=(session,id='current')=>({agent:{session},commandId:id,signal:new AbortController().signal});
const generic={kind:'error',text:'Compaction could not produce a useful summary.'};
await test('command-error-uses-only-matching-invocation',async()=>{const command=decorateCompactCommand({name:'compact',definitionId:'stock',handler:async()=>generic});const result=await command.handler(invoke(commandSession([start('current'),end('current')])));assert.match(result.text,/摘要请求超时（180 秒）/);assert.equal(command.definitionId,'stock');});
await test('prior-timeout-does-not-contaminate-next-command',async()=>{const command=decorateCompactCommand({name:'compact',handler:async()=>generic});assert.equal(await command.handler(invoke(commandSession([end('old'),start('current')]))),generic);});
await test('latest-nontimeout-end-wins',()=>{assert.equal(timeoutForCommand(commandSession([start('current'),end('current'),end('current','SUMMARY_STRUCTURE_INVALID: no')]),'current'),null);});
await test('success-outcome-is-preserved',async()=>{const result={kind:'success',text:'ok',sourceEventSeq:4};const command=decorateCompactCommand({name:'compact',handler:async()=>result});assert.equal(await command.handler(invoke(commandSession([start('current'),end('current')]))),result);});
await test('cancelled-command-keeps-stock-text',async()=>{const command=decorateCompactCommand({name:'compact',handler:async()=>generic});const i=invoke(commandSession([start('current'),end('current')]));i.signal=AbortSignal.abort();assert.equal(await command.handler(i),generic);});
await test('unknown-command-and-throw-preserve-host-behavior',async()=>{const d={name:'other',handler(){}};assert.equal(decorateCompactCommand(d),d);const error=new Error('native failure');await assert.rejects(decorateCompactCommand({name:'compact',handler:async()=>{throw error;}}).handler(invoke(commandSession([]))),e=>e===error);});
await test('automatic-timeout-has-safe-text-without-provider-cause',()=>{const error=Object.assign(new Error('capacity wrapper'),{code:'COMPACTION_CAPACITY_BLOCKED',cause:timeout()});const fake={_keyOf:()=>1,_stopped:new Map()};const result=WeaveCompactionEngine.prototype._automaticFailure.call(fake,{},error);assert.equal(result.code,'COMPACTION_AUTOMATIC_BLOCKED');assert.match(result.message,/摘要请求超时（180 秒）/);assert.match(result.message,/尚未发送主对话请求/);assert.equal(result.cause,undefined);assert.equal(result.failureCode,'SUMMARY_TIMEOUT');assert.equal(result.timeoutMs,180000);});
await test('automatic-timeout-notice-retains-breaker-warning',()=>{const fake={_keyOf:()=>1,_stopped:new Map([[1,true]])};assert.match(WeaveCompactionEngine.prototype._automaticFailure.call(fake,{},timeout()).message,/熔断/);});
await test('issue89-onProgress-deadline-or-abort-prevents-llm-dispatch-and-rolls-back-reservation', async () => {
  const ownNow = Object.getOwnPropertyDescriptor(performance, 'now');
  let clock = 0;
  Object.defineProperty(performance, 'now', { configurable: true, value: () => clock });
  try {
    for (const boundaryMs of [5000, 5001]) {
      clock = 0;
      const f = fixture(async function* () { yield { type: 'text-delta', text: 'never reached' }; });
      let afterMeta = null;
      f.args.options.timeoutMs = 5000;
      f.args.options.singleTarget = true;
      f.args.options.onProgress = () => { clock = boundaryMs; };
      f.args.options.afterRequest = (meta) => { afterMeta = meta; };
      let err;
      try { await summarizeWithChain(f.args); } catch (e) { err = e; }
      assert.equal(err?.code, 'SUMMARY_TIMEOUT', `boundary=${boundaryMs}ms must fail with SUMMARY_TIMEOUT`);
      assert.equal(f.calls.length, 0, `boundary=${boundaryMs}ms must not invoke ctx.llm.stream`);
      assert.equal(afterMeta?.requestStarted, false, `boundary=${boundaryMs}ms must report requestStarted=false`);
    }

    // onProgress caller abort preserves caller reason and prevents dispatch.
    clock = 0;
    const fAbort = fixture(async function* () { yield { type: 'text-delta', text: 'never reached' }; });
    const controller = new AbortController();
    const reason = Object.assign(new Error('cancelled inside onProgress'), { code: 'ABORTED' });
    let abortMeta = null;
    fAbort.args.signal = controller.signal;
    fAbort.args.options.timeoutMs = 5000;
    fAbort.args.options.singleTarget = true;
    fAbort.args.options.onProgress = () => { controller.abort(reason); };
    fAbort.args.options.afterRequest = (meta) => { abortMeta = meta; };
    await assert.rejects(summarizeWithChain(fAbort.args), (e) => e === reason || e?.cause === reason);
    assert.equal(fAbort.calls.length, 0);
    assert.equal(abortMeta?.requestStarted, false);

    // Negative case: synchronous throw from ctx.llm.stream marks requestStarted=true (no rollback).
    clock = 0;
    let streamCalled = 0;
    let syncThrowMeta = null;
    const fSync = fixture(() => { streamCalled += 1; throw Object.assign(new Error('sync boom'), { code: 'ECONNRESET' }); });
    fSync.args.options.timeoutMs = 5000;
    fSync.args.options.singleTarget = true;
    fSync.args.options.afterRequest = (meta) => { syncThrowMeta = meta; };
    await assert.rejects(
      summarizeWithChain(fSync.args),
      (e) => e?.code === 'ECONNRESET' || (e?.code === 'SUMMARY_ALL_FAILED' && e?.failures?.some((x) => x?.code === 'ECONNRESET')),
    );
    assert.equal(streamCalled, 1);
    assert.equal(syncThrowMeta?.requestStarted, true);
  } finally {
    if (ownNow) Object.defineProperty(performance, 'now', ownNow);
    else delete performance.now;
  }
});
console.log(JSON.stringify({passed:rows.filter(x=>x.pass).length,failed:rows.filter(x=>!x.pass).length,results:rows},null,2));if(rows.some(x=>!x.pass))process.exitCode=1;
