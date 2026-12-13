import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';import {tmpdir} from 'node:os';import {join} from 'node:path';import {SessionStateStore} from '../lib/state.js';import {CompactionJournal} from '../lib/journal.js';import {CompactionArchive} from '../lib/history.js';import assert from 'node:assert/strict';import {atomicReplace,atomicReplaceSync,DEFAULT_ASYNC_DELAYS,DEFAULT_SYNC_DELAYS,MAX_SYNC_TOTAL_WAIT_MS} from '../lib/atomic-replace.js';
const rows=[];async function test(name,fn){try{await fn();rows.push({name,pass:true});}catch(e){rows.push({name,pass:false,error:e.message});}}
for(const asyncMode of [false,true])for(const code of ['EPERM','EACCES','EBUSY'])await test((asyncMode?'async':'sync')+'-retries-'+code+'-without-deleting-target',async()=>{
 let calls=0;const waits=[],error=Object.assign(new Error(code),{code}),options={platform:'win32',jitterRatio:0,wait:n=>waits.push(n),replace:(from,to)=>{assert.equal(from,'staged');assert.equal(to,'live');if(++calls<3)throw error;return 'renamed';}};
 const r=await (asyncMode?atomicReplace:atomicReplaceSync)('staged','live',options);assert.equal(r,'renamed');assert.equal(calls,3);assert.deepEqual(waits,[10,20]);
});
for(const code of ['ENOSPC','ENOENT','EIO','EEXIST','STATE_LOCKED'])await test('real-error-'+code+'-not-retried',()=>{
 let calls=0;const error=Object.assign(new Error(code),{code});assert.throws(()=>atomicReplaceSync('a','b',{platform:'win32',jitterRatio:0,replace:()=>{calls++;throw error;},wait:()=>assert.fail()}),e=>e===error);assert.equal(calls,1);
});
await test('persistent-permission-error-is-bounded-and-preserves-original-error',async()=>{
 const error=Object.assign(new Error('permanent'),{code:'EPERM'}),waits=[];let calls=0;await assert.rejects(atomicReplace('a','b',{platform:'win32',jitterRatio:0,storageTarget:'state/test-session.json',replace:async()=>{calls++;throw error;},wait:n=>waits.push(n)}),e=>e===error);assert.equal(calls,10);assert.equal(waits.reduce((a,b)=>a+b),2530);assert.equal(error.storageTarget,'state/test-session.json');
});
await test('sync-backoff-capped-and-relative-storageTarget-sanitized',()=>{
 const errorSync=Object.assign(new Error('busy'),{code:'EBUSY'}),waits=[];let calls=0;assert.throws(()=>atomicReplaceSync('a','b',{platform:'win32',jitterRatio:0.5,random:()=>1,storageTarget:'C:\\Users\\alice\\state\\bad.json',replace:()=>{calls++;throw errorSync;},wait:n=>waits.push(n)}),e=>e===errorSync);assert.equal(calls,DEFAULT_SYNC_DELAYS.length+1);const totalWait=waits.reduce((a,b)=>a+b,0);assert.ok(totalWait>=1200&&totalWait<=MAX_SYNC_TOTAL_WAIT_MS,`sync wait must fall within [1200, ${MAX_SYNC_TOTAL_WAIT_MS}]ms, got ${totalWait}`);assert.equal(errorSync.storageTarget,undefined);
});
await test('non-windows-permission-error-is-not-masked',()=>{
 const error=Object.assign(new Error('denied'),{code:'EACCES'});assert.throws(()=>atomicReplaceSync('a','b',{platform:'linux',replace:()=>{throw error;},wait:()=>assert.fail()}),e=>e===error);
});
await test('real-state-sharing-error-obeys-platform-policy-and-preserves-data',()=>{
 const store=new SessionStateStore(fs.mkdtempSync(join(tmpdir(),'weave-atomic-')));store.update('a',s=>({...s,marker:'before'}));const before=fs.readFileSync(store.file('a'));
 const rename=fs.renameSync,error=Object.assign(new Error('sharing violation'),{code:'EPERM'});let blocked=0;fs.renameSync=(from,to)=>{if(to===store.file('a')&&blocked++<2)throw error;return rename(from,to);};syncBuiltinESMExports();
 try{
  // Windows retries temporary sharing violations; other platforms preserve and surface permission errors.
  if(process.platform==='win32'){store.update('a',s=>({...s,marker:'after'}));assert.equal(store.read('a').marker,'after');assert.equal(blocked,3);}
  else{assert.throws(()=>store.update('a',s=>({...s,marker:'after'})),e=>e===error);assert.deepEqual(fs.readFileSync(store.file('a')),before);assert.equal(blocked,1);}
  assert.ok(!fs.existsSync(store.file('a')+'.lock'));
 }finally{fs.renameSync=rename;syncBuiltinESMExports();}
});
await test('real-state-permanent-failure-keeps-prior-record-and-releases-own-lock',()=>{
 const store=new SessionStateStore(fs.mkdtempSync(join(tmpdir(),'weave-atomic-')));store.update('a',s=>({...s,marker:'before'}));const before=fs.readFileSync(store.file('a'));
 const rename=fs.renameSync;fs.renameSync=(from,to)=>{if(to===store.file('a'))throw Object.assign(new Error('full disk'),{code:'ENOSPC'});return rename(from,to);};syncBuiltinESMExports();
 try{assert.throws(()=>store.update('a',s=>({...s,marker:'after'})),e=>e.code==='ENOSPC');assert.deepEqual(fs.readFileSync(store.file('a')),before);assert.ok(!fs.existsSync(store.file('a')+'.lock'));}finally{fs.renameSync=rename;syncBuiltinESMExports();}
});
await test('bug03-async-backoff-sum-and-async-journal-archive-writes', async () => {
 assert.equal(DEFAULT_ASYNC_DELAYS.reduce((a, b) => a + b, 0), 2530);
 const syncSum = DEFAULT_SYNC_DELAYS.reduce((a, b) => a + b, 0);
 assert.ok(syncSum >= 1200 && syncSum <= MAX_SYNC_TOTAL_WAIT_MS, `sync delay sum ${syncSum} out of bounds`);
 // Simulated 800ms Windows Defender/indexer EPERM transient lock survives sync atomicReplaceSync without overwrite
 const syncWaits = [];
 let syncElapsed = 0;
 let syncAttempts = 0;
 const syncResult = atomicReplaceSync('staged', 'live', {
  platform: 'win32',
  jitterRatio: 0,
  wait: (ms) => { syncWaits.push(ms); syncElapsed += ms; },
  replace: () => {
   syncAttempts += 1;
   if (syncElapsed < 800) throw Object.assign(new Error('defender lock'), { code: 'EPERM' });
   return 'ok-after-800ms';
  },
 });
 assert.equal(syncResult, 'ok-after-800ms');
 assert.ok(syncElapsed >= 800 && syncElapsed <= MAX_SYNC_TOTAL_WAIT_MS);
 assert.ok(syncAttempts >= 7);

 const root = fs.mkdtempSync(join(tmpdir(), 'weave-bug03-'));
 try {
  const journal = new CompactionJournal({ root: join(root, 'journal') });
  const jFile = await journal.record({ sessionId: 's-b03', compactionId: 'c-b03', phase: 'started' });
  assert.equal(fs.existsSync(jFile), true);
  const jSyncFile = journal.recordSync({ sessionId: 's-b03', compactionId: 'c-b03-sync', phase: 'committed' });
  assert.equal(fs.existsSync(jSyncFile), true);
  const archive = new CompactionArchive({ root: join(root, 'archive') });
  const aFile = await archive.writeSpan({ sessionId: 's-b03', compactionId: 'c-b03', entries: [{ seq: 1, type: 'user/message', role: 'user', text: 'hello' }] });
  assert.equal(typeof aFile === 'string' && fs.existsSync(aFile), true);
 } finally {
  fs.rmSync(root, { recursive: true, force: true });
 }
});
console.log(JSON.stringify({passed:rows.filter(x=>x.pass).length,failed:rows.filter(x=>!x.pass).length,results:rows},null,2));if(rows.some(x=>!x.pass))process.exitCode=1;
