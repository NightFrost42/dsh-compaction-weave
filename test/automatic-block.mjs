import assert from 'node:assert/strict';import {mkdtemp} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {WeaveCompactionEngine} from '../lib/engine.js';import {resolveConfig} from '../lib/config.js';
const rows=[];async function test(id,fn){try{await fn();rows.push({id,pass:true});}catch(e){rows.push({id,pass:false,error:e.message});}}
async function fixture(auto=true){
 const hooks=new Map();const engine=new WeaveCompactionEngine({provide(){},on:(n,f)=>hooks.set(n,f)},resolveConfig({auto,archiveDir:join(await mkdtemp(join(tmpdir(),'weave-auto-')),'history')}).config);engine.log=()=>{};engine.recoverPending=async()=>({recovered:0});
 let next=0;const session={id:'fixture',surface:{nodes:[]}},inbox={nextStep:[],nextTurn:[],prepend(target,m){assert.equal(target,'next-step');this.nextStep.unshift(m);}};
 const agent={session,inbox};const signal=new AbortController();engine._measure=async()=>({totalTokens:100});engine._resolveSpec=async()=>({thresholdTokens:700,messageBudgetTokens:800});
 const finish = reason => hooks.get('agent/request-finish')(
   { agent, signal: signal.signal, reason }, async () => { next++; },
 );
 return {engine,agent,signal,finish,overflow:()=>hooks.get('agent/request-error')({agent,signal:signal.signal,failure:{code:'CONTEXT_WINDOW_EXCEEDED'}},async()=>{next++;return {kind:'original-error'};}),get next(){return next;},call:(messages=[])=>hooks.get('agent/pre-step')({agent,signal:signal.signal,messages},async()=>{next++;return {kind:'enter'};})};
}
await test('error-visible-and-request-stopped',async()=>{const f=await fixture();f.engine.compactIfNeeded=async()=>{throw Object.assign(new Error('private transcript marker'),{code:'CONSTRAINT_POLARITY_LOST'});};await assert.rejects(f.call(),e=>e.code==='COMPACTION_AUTOMATIC_BLOCKED'&&e.message.includes('/compact')&&!e.message.includes('private transcript marker'));assert.equal(f.next,0);});
await test('claimed-input-restored-once-in-order',async()=>{const f=await fixture();f.engine.compactIfNeeded=async()=>{throw new Error('bad');};const a={id:'a'},b={id:'b'};await assert.rejects(f.call([a,b]));await assert.rejects(f.call([a,b]));assert.deepEqual(f.agent.inbox.nextStep,[a,b]);assert.equal(f.next,0);});
await test('other-queued-input-retained',async()=>{const f=await fixture();const a={id:'a'},b={id:'b'};f.agent.inbox.nextTurn.push(a);f.engine.compactIfNeeded=async()=>{throw new Error('bad');};await assert.rejects(f.call([a,b]));assert.deepEqual(f.agent.inbox.nextTurn,[a]);assert.deepEqual(f.agent.inbox.nextStep,[b]);});
await test('successful-compaction-can-continue',async()=>{const f=await fixture();f.engine.compactIfNeeded=async()=>({before:1000,after:100});await f.call();assert.equal(f.next,1);});
await test('safe-noop-can-continue',async()=>{const f=await fixture();f.engine.compactIfNeeded=async()=>null;await f.call();assert.equal(f.next,1);});
await test('over-budget-noop-blocked',async()=>{const f=await fixture();f.engine.compactIfNeeded=async()=>null;f.engine._measure=async()=>({totalTokens:801});await assert.rejects(f.call(),/COMPACTION_REQUEST_BUDGET_EXCEEDED/);assert.equal(f.next,0);});
await test('over-budget-after-partial-success-blocked',async()=>{const f=await fixture();f.engine.compactIfNeeded=async()=>({});f.engine._measure=async()=>({totalTokens:800});await assert.rejects(f.call(),/COMPACTION_REQUEST_BUDGET_EXCEEDED/);assert.equal(f.next,0);});
await test('disabled-auto-stays-disabled',async()=>{const f=await fixture(false);f.engine.compactIfNeeded=async()=>assert.fail();f.engine._measure=async()=>assert.fail();await f.call();assert.equal(f.next,1);});
await test('abort-is-not-failure',async()=>{const f=await fixture();const abort=Object.assign(new Error('cancelled'),{code:'ABORTED'});f.engine.compactIfNeeded=async()=>{f.signal.abort(abort);throw abort;};await assert.rejects(f.call(),e=>e===abort);assert.equal(f.engine._failures.size,0);assert.equal(f.next,0);});
await test('recovery-block-still-propagates',async()=>{const f=await fixture();f.engine.recoverPending=async()=>{throw new Error('unresolved');};await assert.rejects(f.call(),e=>e.code==='RECOVERY_REQUIRED');assert.equal(f.next,0);});
await test('capacity-block-still-propagates',async()=>{const f=await fixture();f.engine.compactIfNeeded=async()=>{throw Object.assign(new Error('capacity'),{code:'COMPACTION_CAPACITY_BLOCKED'});};await assert.rejects(f.call(),e=>e.code==='COMPACTION_CAPACITY_BLOCKED');assert.equal(f.next,0);});
await test('stopped-above-threshold-does-not-retry',async()=>{const f=await fixture();f.engine.sessionState.update(f.agent.session.id,x=>({...x,failures:3,stopped:true}));f.engine._measure=async()=>({totalTokens:750});await assert.rejects(f.call(),/COMPACTION_STOPPED/);assert.equal(f.engine.sessionState.read(f.agent.session.id).failures,3);assert.equal(f.next,0);});
await test('stopped-below-threshold-can-continue',async()=>{const f=await fixture();f.engine.sessionState.update(f.agent.session.id,x=>({...x,failures:3,stopped:true}));await f.call();assert.equal(f.next,1);assert.equal(f.engine.sessionState.read(f.agent.session.id).stopped,true);});
await test('stopped-budget-error-does-not-add-failure',async()=>{const f=await fixture();f.engine.sessionState.update(f.agent.session.id,x=>({...x,failures:3,stopped:true}));f.engine._resolveSpec=async()=>{throw new Error('budget');};await assert.rejects(f.call());assert.equal(f.engine.sessionState.read(f.agent.session.id).failures,3);});
await test('automatic-failure-includes-diagnostic-file-and-keeps-private-text-out',async()=>{const f=await fixture();f.engine.compactIfNeeded=async()=>{throw Object.assign(new Error('PRIVATE_SOURCE'),{code:'CONSTRAINT_LOST'});};await assert.rejects(f.call(),e=>e.message.includes('诊断编号：')&&e.message.includes('诊断日志：')&&!e.message.includes('PRIVATE_SOURCE'));});
await test('overflow-recovery-failure-is-visible-instead-of-only-logging',async()=>{const f=await fixture();f.engine.compactIfNeeded=async()=>{throw Object.assign(new Error('PRIVATE_SOURCE'),{code:'CONSTRAINT_LOST'});};await assert.rejects(f.overflow(),e=>e.message.includes('超限后的压缩补救未完成')&&e.message.includes('诊断日志：')&&!e.message.includes('PRIVATE_SOURCE'));assert.equal(f.next,0);});
const overflowFailure = { code: 'CONTEXT_WINDOW_EXCEEDED' };
for (const kind of ['error', 'aborted']) {
  await test(`request-finish-${kind}-shares-legacy-retry-limit`, async () => {
    const f = await fixture();
    const calls = [];
    f.engine.compactIfNeeded = async (agent, trigger) => {
      assert.equal(agent, f.agent);
      calls.push(trigger);
      return {};
    };
    assert.deepEqual(await f.finish({ kind, failure: overflowFailure }), { kind: 'retry' });
    assert.deepEqual(await f.overflow(), { kind: 'original-error' });
    assert.deepEqual(calls, ['context-overflow']);
    assert.equal(f.next, 1);
  });
}
await test('request-finish-skips-success-unrelated-errors-and-cancellation', async () => {
  const f = await fixture();
  let calls = 0;
  f.engine.compactIfNeeded = async () => { calls++; };
  await f.finish({ kind: 'stop', failure: overflowFailure });
  await f.finish({ kind: 'tool-calls' });
  await f.finish({ kind: 'error', failure: { httpStatus: 429 } });
  f.signal.abort();
  await f.finish({ kind: 'aborted', failure: overflowFailure });
  assert.equal(f.next, 4);
  assert.equal(calls, 0);
});
console.log(JSON.stringify({passed:rows.filter(x=>x.pass).length,failed:rows.filter(x=>!x.pass).length,results:rows},null,2));if(rows.some(x=>!x.pass))process.exitCode=1;
