import assert from 'node:assert/strict';import {mkdtemp} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {WeaveCompactionEngine} from '../lib/engine.js';import {resolveConfig} from '../lib/config.js';import {writeResumableCompaction} from '../lib/state.js';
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

function attachCompactableSurface(f) {
  const events = [
    { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'System.' }] } } },
    { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'First question.' }] } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'First answer.' }] } } },
    { seq: 3, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Follow-up.' }] } },
  ];
  f.agent.session.surface = { nodes: [0, 1, 2, 3], replaceGeneration: 0 };
  f.agent.session.eventAt = (seq) => events[seq];
  f.agent.session.deriveEventMessage = (ev) => (ev?.type === 'user/message' ? ev.data : ev?.data?.message);
  f.engine._measure = async () => ({
    totalTokens: 1200,
    nodes: [
      { seq: 0, tokens: 100 },
      { seq: 1, tokens: 400 },
      { seq: 2, tokens: 400 },
      { seq: 3, tokens: 300 },
    ],
  });
}

await test('request-finish-max-tokens-lowered-cap-defers-to-beforeResend-and-shares-retry-budget', async () => {
  const f = await fixture();
  attachCompactableSurface(f);
  const calls = [];
  f.engine.compactIfNeeded = async (agent, trigger, signal) => {
    assert.equal(agent, f.agent);
    assert.equal(signal, f.signal.signal);
    calls.push(trigger);
    f.agent.session.surface.replaceGeneration += 1;
    return { chunks: 1 };
  };
  const action = await f.finish({ kind: 'max-tokens', maxTokens: 1024 });
  assert.equal(action?.kind, 'retry');
  assert.equal(typeof action.beforeResend, 'function');
  assert.deepEqual(calls, [], 'compaction must not run before beforeResend()');
  await action.beforeResend();
  assert.deepEqual(calls, ['context-overflow']);
  assert.equal(f.next, 0);
  // Shared retry limit (default maxOverflowRetries=1) blocks a second overflow or max-tokens retry
  assert.deepEqual(await f.finish({ kind: 'error', failure: overflowFailure }), undefined);
  assert.equal(f.next, 1);
  assert.equal(calls.length, 1);
});

await test('request-finish-max-tokens-without-numeric-cap-passes-through', async () => {
  const f = await fixture();
  attachCompactableSurface(f);
  let calls = 0;
  f.engine.compactIfNeeded = async () => { calls++; return {}; };
  for (const reason of [
    { kind: 'max-tokens' },
    { kind: 'max-tokens', maxTokens: undefined },
    { kind: 'max-tokens', maxTokens: Number.NaN },
    { kind: 'max-tokens', maxTokens: Number.POSITIVE_INFINITY },
    { kind: 'max-tokens', maxTokens: '1024' },
  ]) {
    assert.equal(await f.finish(reason), undefined);
  }
  assert.equal(f.next, 5);
  assert.equal(calls, 0);
});

await test('request-finish-max-tokens-gates-auto-abort-uncompactable-bili-migration-and-null-payload', async () => {
  // auto: false
  const fOff = await fixture(false);
  attachCompactableSurface(fOff);
  assert.equal(await fOff.finish({ kind: 'max-tokens', maxTokens: 512 }), undefined);
  assert.equal(fOff.next, 1);

  // aborted signal
  const fAbort = await fixture();
  attachCompactableSurface(fAbort);
  fAbort.signal.abort();
  assert.equal(await fAbort.finish({ kind: 'max-tokens', maxTokens: 512 }), undefined);
  assert.equal(fAbort.next, 1);

  // uncompactable surface (empty / single system node)
  const fUncomp = await fixture();
  fUncomp.agent.session.surface = { nodes: [0], replaceGeneration: 0 };
  fUncomp.agent.session.eventAt = () => ({ seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'Sys.' }] } } });
  fUncomp.engine._measure = async () => ({ totalTokens: 100, nodes: [{ seq: 0, tokens: 100 }] });
  assert.equal(await fUncomp.finish({ kind: 'max-tokens', maxTokens: 512 }), undefined);
  assert.equal(fUncomp.next, 1);

  // active biliConflict passes through without throwing
  const fBili = await fixture();
  attachCompactableSurface(fBili);
  fBili.engine._getBiliConflict = () => ({ detected: true, activePlugin: true, signals: ['active'] });
  assert.equal(await fBili.finish({ kind: 'max-tokens', maxTokens: 512 }), undefined);
  assert.equal(fBili.next, 1);

  // paused_budget and migration pending job pass through without throwing
  for (const job of [
    { jobId: 'j1', trigger: 'pressure', status: 'paused_budget', remainingSeqs: [1, 2] },
    { jobId: 'j2', trigger: 'migration', status: 'interrupted', remainingSeqs: [1, 2] },
  ]) {
    const fMig = await fixture();
    attachCompactableSurface(fMig);
    writeResumableCompaction(fMig.engine.sessionState, fMig.agent.session.id, job);
    assert.equal(await fMig.finish({ kind: 'max-tokens', maxTokens: 512 }), undefined);
    assert.equal(fMig.next, 1);
  }

  // null/undefined payload passes through safely
  const hooks = new Map();
  const rawEngine = new WeaveCompactionEngine(
    { provide() {}, on: (n, fn) => hooks.set(n, fn) },
    resolveConfig({ auto: true, archiveDir: join(await mkdtemp(join(tmpdir(), 'weave-auto-null-')), 'history') }).config,
  );
  rawEngine.log = () => {};
  let nullNext = 0;
  await hooks.get('agent/request-finish')(null, async () => { nullNext++; return 'pass'; });
  await hooks.get('agent/request-finish')(undefined, async () => { nullNext++; return 'pass'; });
  assert.equal(nullNext, 2);
});

await test('request-finish-max-tokens-beforeResend-rethrows-recovery-required-and-warns-on-ordinary-error', async () => {
  // RECOVERY_REQUIRED must rethrow visible failure
  const fRec = await fixture();
  attachCompactableSurface(fRec);
  fRec.engine.compactIfNeeded = async () => {
    throw Object.assign(new Error('broken atomic journal'), { code: 'RECOVERY_REQUIRED' });
  };
  const actRec = await fRec.finish({ kind: 'max-tokens', maxTokens: 512 });
  assert.equal(actRec?.kind, 'retry');
  await assert.rejects(() => actRec.beforeResend(), (err) => err?.code === 'RECOVERY_REQUIRED');

  // Ordinary non-fatal compaction error warns and does not throw
  const fWarn = await fixture();
  attachCompactableSurface(fWarn);
  const warns = [];
  fWarn.engine.log = (level, msg) => { if (level === 'warn') warns.push(msg); };
  fWarn.engine._emergencySnip = async () => null;
  fWarn.engine.compactIfNeeded = async () => {
    throw Object.assign(new Error('summary provider timeout'), { code: 'SUMMARY_TIMEOUT' });
  };
  const actWarn = await fWarn.finish({ kind: 'max-tokens', maxTokens: 512 });
  assert.equal(actWarn?.kind, 'retry');
  await actWarn.beforeResend();
  assert.ok(warns.some((m) => m.includes('max-tokens context-overflow compaction failed')));

  // No-progress null result falls back to emergency snip
  const fSnip = await fixture();
  attachCompactableSurface(fSnip);
  let snipped = 0;
  fSnip.engine.compactIfNeeded = async () => null;
  fSnip.engine._emergencySnip = async () => {
    snipped += 1;
    fSnip.agent.session.surface.replaceGeneration += 1;
    return { snipped: true };
  };
  const actSnip = await fSnip.finish({ kind: 'max-tokens', maxTokens: 512 });
  assert.equal(actSnip?.kind, 'retry');
  await actSnip.beforeResend();
  assert.equal(snipped, 1);
});

console.log(JSON.stringify({passed:rows.filter(x=>x.pass).length,failed:rows.filter(x=>!x.pass).length,results:rows},null,2));if(rows.some(x=>!x.pass))process.exitCode=1;
