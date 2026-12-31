import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {createCommandHeartbeatScope,withCommandHeartbeat,installCommandHeartbeat,COMMAND_HEARTBEAT_MS} from '../lib/command-heartbeat.js';
import {apply as applyCompact, decorateCompactCommand, parseCompactSubcommand} from '../lib/command-compact.js';
const rows=[];
async function test(name,fn){try{await fn();rows.push({name,pass:true});}catch(e){rows.push({name,pass:false,error:e.message,stack:e.stack});}}
function fixture(options={}){
 const response=Object.assign(new EventEmitter(),{pulses:0,headersSent:false,destroyed:false,writableEnded:false,writeProcessing(){this.pulses++;}});
 const scope=createCommandHeartbeatScope({intervalMs:5});
 const controller=new AbortController();
 const invocation={rawInput:'',signal:controller.signal};
 const request={method:'POST',url:'/api/commands/execute',...options};
 return {response,scope,controller,invocation,request,run:fn=>scope.handle(request,response,()=>withCommandHeartbeat(invocation,fn))};
}
await test('production-heartbeat-interval-is-fifteen-seconds',()=>assert.equal(COMMAND_HEARTBEAT_MS,15000));
await test('minimal-non-web-host-does-not-need-lifecycle-hooks',()=>{assert.doesNotThrow(()=>installCommandHeartbeat({on(){throw new Error('unexpected registration');}}));});
await test('no-http-scope-keeps-direct-command-result',async()=>{const r={kind:'success',text:'ok'};assert.equal(await withCommandHeartbeat({rawInput:''},()=>r),r);});
await test('active-command-emits-informational-pulses-only',async()=>{const f=fixture();const r={kind:'success'};assert.equal(await f.run(async()=>{await sleep(22);return r;}),r);assert.ok(f.response.pulses>=2);assert.equal(f.response.headersSent,false);assert.equal(f.response.writableEnded,false);});
await test('completed-command-removes-timer-and-listeners',async()=>{const f=fixture();await f.run(()=>null);const n=f.response.pulses;await sleep(18);assert.equal(f.response.pulses,n);assert.equal(f.response.listenerCount('close'),0);assert.equal(f.response.listenerCount('finish'),0);});
await test('handler-rejection-keeps-original-error-and-cleans-up',async()=>{const f=fixture(),e=new Error('native failure');await assert.rejects(f.run(()=>{throw e;}),x=>x===e);const n=f.response.pulses;await sleep(15);assert.equal(f.response.pulses,n);assert.equal(f.response.listenerCount('close'),0);});
await test('unsupported-writeProcessing-keeps-command-working',async()=>{const f=fixture();delete f.response.writeProcessing;assert.equal(await f.run(()=>17),17);assert.equal(f.response.pulses,0);});
for(const key of ['headersSent','destroyed','writableEnded'])await test(key+'-response-is-not-touched',async()=>{const f=fixture();f.response[key]=true;assert.equal(await f.run(()=>7),7);assert.equal(f.response.pulses,0);});
await test('invalid-command-arguments-do-not-start-heartbeats',async()=>{const f=fixture();f.invocation.rawInput='unexpected';await f.run(()=>undefined);assert.equal(f.response.pulses,0);});
await test('already-aborted-command-is-not-kept-alive',async()=>{const f=fixture();f.controller.abort();await f.run(()=>undefined);assert.equal(f.response.pulses,0);});
await test('caller-abort-stops-heartbeats-with-original-signal',async()=>{const f=fixture();const promise=f.run(async()=>{assert.equal(f.invocation.signal,f.controller.signal);await sleep(100,undefined,{signal:f.invocation.signal});});await sleep(12);f.controller.abort();await assert.rejects(promise,e=>e.name==='AbortError');const n=f.response.pulses;await sleep(15);assert.equal(f.response.pulses,n);});
await test('client-disconnect-stops-heartbeats',async()=>{const f=fixture();await f.run(async()=>{await sleep(10);f.response.destroyed=true;f.response.emit('close');const n=f.response.pulses;await sleep(18);assert.equal(f.response.pulses,n);});});
await test('final-response-stops-heartbeats-before-handler-retires',async()=>{const f=fixture();await f.run(async()=>{f.response.headersSent=true;f.response.emit('finish');const n=f.response.pulses;await sleep(18);assert.equal(f.response.pulses,n);});});
await test('writeProcessing-error-does-not-replace-native-outcome',async()=>{const f=fixture();f.response.writeProcessing=()=>{throw new Error('socket closed');};assert.equal(await f.run(()=>19),19);assert.equal(f.response.listenerCount('close'),0);});
for(const request of [{method:'GET'},{url:'/api/commands/other'},{url:'/other/api/commands/execute'}])await test('unrelated-request-bypasses-scope-'+JSON.stringify(request),async()=>{const f=fixture(request);await f.run(async()=>sleep(12));assert.equal(f.response.pulses,0);});
await test('ordinary-command-on-same-endpoint-has-no-opt-in',async()=>{const f=fixture();await f.scope.handle(f.request,f.response,async()=>sleep(15));assert.equal(f.response.pulses,0);});
await test('concurrent-requests-do-not-share-response-state',async()=>{
  const a=fixture(),b=fixture();
  const bothRunning=Promise.withResolvers(),received=Promise.withResolvers();
  let afterClose;
  const write=b.response.writeProcessing;
  b.response.writeProcessing=function(){
    write.call(this);
    if(afterClose && this.pulses>afterClose.b && this.pulses>afterClose.a) received.resolve();
  };
  const timeout=setTimeout(()=>received.reject(new Error('no independent heartbeat after close')),2000);
  try {
    await Promise.all([
      a.run(async()=>{
        await bothRunning.promise;
        a.response.emit('close');
        afterClose={a:a.response.pulses,b:b.response.pulses};
        await received.promise;
      }),
      b.run(async()=>{bothRunning.resolve();await received.promise;}),
    ]);
    assert.ok(afterClose.a>0 && afterClose.b>0);
    assert.equal(a.response.pulses,afterClose.a);
    assert.ok(b.response.pulses>a.response.pulses);
    assert.ok(b.response.pulses>afterClose.b);
  } finally {clearTimeout(timeout);}
});
await test('scope-disposal-stops-active-and-future-pulses',async()=>{const f=fixture();await f.run(async()=>{await sleep(10);f.scope.dispose();const n=f.response.pulses;await sleep(18);assert.equal(f.response.pulses,n);});const n=f.response.pulses;await f.run(()=>null);assert.equal(f.response.pulses,n);});
await test('native-compact-wrapper-retains-identity-and-outcome',async()=>{const f=fixture();const result={kind:'success',text:'done',sourceEventSeq:9};const definition=decorateCompactCommand({name:'compact',definitionId:'native',handler:async i=>{assert.equal(i,f.invocation);await sleep(15);return result;}});assert.equal(await f.scope.handle(f.request,f.response,()=>definition.handler(f.invocation)),result);assert.ok(f.response.pulses>0);assert.equal(definition.definitionId,'native');});
await test('non-compact-definition-remains-untouched',()=>{const d={name:'other',handler(){}};assert.equal(decorateCompactCommand(d),d);});
function runMaintenanceCommand(rawInput, engine) {
  const command = decorateCompactCommand({ name:'compact', handler() { assert.fail('unexpected host compact'); } }, engine);
  return command.handler({ rawInput, agent:{ session:{ id:'private-session' } }, signal:new AbortController().signal });
}
await test('resume-null-distinguishes-retained-job-pending-pages-and-no-job', async () => {
  let state, attempts = 0;
  const engine = {
    async resumeCompactionFor() { attempts++; return null; },
    sessionState: { read(id) { assert.equal(id, 'private-session'); return state; } },
  };
  for (const [record, expected] of [
    [{ resumableCompaction:{ status:'interrupted', lastErrorMessage:'private-text' } }, /断点.*保留.*\/compact resume/],
    [{ continuationPending:{ id:'private-pages' } }, /CONTINUATION_PENDING_INVALID.*\/compact/],
  ]) {
    state = Object.freeze(record);
    const reply = await runMaintenanceCommand('resume', engine);
    assert.match(reply.text, expected);
    assert.doesNotMatch(reply.text, /没有待继续|已继续并完成|private-/);
  }
  state = {};
  const empty = await runMaintenanceCommand('resume', engine);
  assert.equal(empty.kind, 'success');
  assert.match(empty.text, /没有待继续/);
  assert.equal(attempts, 3, 'checking state must not launch another compaction');
});
await test('cancel-request-does-not-promise-a-resume-job-or-report-active-work-as-idle', async () => {
  let requested = false, active = true;
  const engine = {
    progressTracker: { hasActiveRun: () => active },
    cancelActiveCompactionFor() {
      const cancelled = !requested;
      requested = true;
      return { cancelled };
    },
  };
  const first = await runMaintenanceCommand('cancel', engine);
  assert.match(first.text, /已请求暂停.*断点.*\/compact resume/);
  assert.doesNotMatch(first.text, /下一条消息/);
  const again = await runMaintenanceCommand('cancel', engine);
  assert.match(again.text, /仍在|等待/);
  assert.doesNotMatch(again.text, /没有正在进行/);
  active = false;
  assert.match((await runMaintenanceCommand('cancel', engine)).text, /没有正在进行/);
});
async function commandFixture({ collision = false } = {}) {
  const commands = new Map(), cleanups = [];
  let compactCalls = 0;
  const ctx = {
    effect(fn) { cleanups.push(fn()); },
    commands: { register(def) {
      if (collision && def.name === 'weave-status') throw new Error('duplicate name');
      commands.set(def.name, def);
      return () => commands.delete(def.name);
    } },
    loader: { async import() { return { apply(host) {
      host.commands.register({ name: 'compact', handler() { compactCalls++; } });
    } }; } },
    compaction: { compactNow() { compactCalls++; } },
  };
  await applyCompact(ctx);
  return { commands, engine: ctx.compaction, calls: () => compactCalls, dispose: () => cleanups.forEach(fn => fn?.()) };
}
await test('weave-status-inspects-only-the-invoking-session-and-keeps-focus', async () => {
  const f = await commandFixture();
  const agent = { session: { id: 'private-session' } };
  const cmd = f.commands.get('weave-status');
  assert.ok(cmd);
  assert.equal(cmd.recordInput, false);
  let checks = 0;
  f.engine._runtime = { inspectSession(id, current, engine) {
    checks++;
    assert.equal(id, agent.session.id);
    assert.equal(current, agent);
    assert.equal(engine, f.engine);
    return { scope:'session', binding:'weave', engineVersion:'1.2.3', auto:false, topic:'private text' };
  } };
  const result = await cmd.handler({ agent, rawInput: '' });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /1\.2\.3/);
  assert.match(result.text, /auto=false/);
  assert.doesNotMatch(result.text, /private/);
  assert.equal((await cmd.handler({ agent, rawInput:'another-session' })).kind, 'error');
  assert.equal(checks, 1);
  assert.equal(f.calls(), 0);
  assert.deepEqual(parseCompactSubcommand('status'), { kind:'status' });
  assert.deepEqual(parseCompactSubcommand('weave-status'), { kind:'focus', focusInstruction:'weave-status' });
  f.dispose();
  assert.equal(f.commands.has('weave-status'), false);
});
await test('weave-status-does-not-guess-or-impair-compact-on-registration-conflict', async () => {
  const f = await commandFixture();
  const invocation = { agent: { session:{id:'private-session'} }, rawInput:'' };
  for (const runtime of [undefined, {inspectSession(){throw new Error('private error');}},
    {inspectSession(){return {binding:'unknown', reason:'private-error'};}}]) {
    f.engine._runtime = runtime;
    const result = await f.commands.get('weave-status').handler(invocation);
    assert.match(result.text, /尚未确认|unknown/i);
    assert.doesNotMatch(result.text, /private|auto=true/);
  }
  assert.equal(f.calls(), 0);
  const collision = await commandFixture({collision:true});
  assert.ok(collision.commands.has('compact'));
  assert.equal(collision.commands.has('weave-status'), false);
});
await test('issue-102-heartbeat-uses-symmetric-on-off-and-cleans-up', async () => {
  const scenarios = [
    async (f) => { await f.run(async () => { await sleep(8); return 'ok'; }); },
    async (f) => { await f.run(async () => { f.response.destroyed = true; f.response.emit('close'); await sleep(6); }); },
    async (f) => {
      await assert.rejects(
        f.run(async () => {
          setTimeout(() => f.controller.abort(), 5);
          await sleep(50, undefined, { signal: f.invocation.signal });
        }),
        (err) => err.name === 'AbortError',
      );
    },
  ];
  for (const runScenario of scenarios) {
    const f = fixture();
    let onceCalls = 0;
    const onCounts = { close: 0, finish: 0 };
    const offCounts = { close: 0, finish: 0 };
    const origOn = f.response.on.bind(f.response);
    const origOnce = f.response.once.bind(f.response);
    const origOff = f.response.off.bind(f.response);
    f.response.on = (ev, fn) => { if (ev in onCounts) onCounts[ev] += 1; return origOn(ev, fn); };
    f.response.once = (ev, fn) => { onceCalls += 1; return origOnce(ev, fn); };
    f.response.off = (ev, fn) => { if (ev in offCounts) offCounts[ev] += 1; return origOff(ev, fn); };
    await runScenario(f);
    assert.equal(onceCalls, 0, 'response.once must not be used with response.off');
    assert.deepEqual(onCounts, { close: 1, finish: 1 });
    assert.deepEqual(offCounts, { close: 1, finish: 1 });
    assert.equal(f.response.listenerCount('close'), 0);
    assert.equal(f.response.listenerCount('finish'), 0);
  }
});
console.log(JSON.stringify({passed:rows.filter(r=>r.pass).length,failed:rows.filter(r=>!r.pass).length,results:rows},null,2));
if(rows.some(r=>!r.pass))process.exitCode=1;
