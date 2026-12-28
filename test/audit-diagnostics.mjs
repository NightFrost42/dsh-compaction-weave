import assert from 'node:assert/strict';import {mkdtemp,readFile,readdir,writeFile,mkdir,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';
const root=await mkdtemp(join(tmpdir(),'weave-diagnostics-'));const base=resolve(process.env.PLUGIN_UNDER_TEST??fileURLToPath(new URL('..',import.meta.url)));const {dumpAuditRejection}=await import(pathToFileURL(join(base,'lib/audit-reject.js')));const results=[];async function test(id,fn){try{await fn();results.push({id,pass:true});}catch(e){results.push({id,pass:false,error:e.message});}}
const args={storageRoot:root,sessionId:'session-a',compactionId:'compact-a',target:'synthetic/model',code:'SUMMARY_STRUCTURE_INVALID',modelRawText:'Raw summary',auditedText:'Audited summary',checkpointBlocks:[{type:'text',text:'Checkpoint'}],userMessages:[{seq:1,text:'Must A=30'}]};
try{
 await test('diagnostic-shape-and-all-fields',async()=>{const p=await dumpAuditRejection(args),d=JSON.parse(await readFile(p,'utf8'));assert.equal(d.modelRawText,args.modelRawText);assert.deepEqual(d.userMessages,args.userMessages);assert.ok(!('audit' in d));assert.equal(d.reject.code,'SUMMARY_STRUCTURE_INVALID');assert.equal(d.checkpointBlocks[0].text,'Checkpoint');});
 await test('redaction-in-prose-and-items',async()=>{const key='sk-'+'a'.repeat(24);const d=JSON.parse(await readFile(await dumpAuditRejection({...args,modelRawText:key,auditedText:'Bearer '+'b'.repeat(32),userMessages:[{seq:1,text:key}]}),'utf8'));assert.ok(!JSON.stringify(d).includes(key));assert.ok(d.auditedText.includes('[redacted-token]'));});
 await test('same-time-and-compaction-do-not-overwrite',async()=>{const paths=await Promise.all(Array.from({length:10},()=>dumpAuditRejection(args)));assert.equal(new Set(paths).size,10);for(const p of paths)assert.ok(JSON.parse(await readFile(p,'utf8')));});
 await test('file-count-bounded',async()=>{for(let i=0;i<42;i++)await dumpAuditRejection({...args,compactionId:'prune-'+i});assert.equal((await readdir(join(root,'audit-reject'))).filter(x=>x.endsWith('.json')).length,40);});
 await test('failed-write-does-not-throw',async()=>{const p=join(root,'not-a-directory');await writeFile(p,'x');assert.equal(await dumpAuditRejection({...args,storageRoot:p}),null);});
 await test('missing-identity-does-not-write',async()=>{assert.equal(await dumpAuditRejection({...args,sessionId:''}),null);});
 await test('identifier-sanitization-stays-in-diagnostics',async()=>{const p=await dumpAuditRejection({...args,sessionId:'../../escape',compactionId:'../../escape'});assert.equal(resolve(p).startsWith(resolve(root,'audit-reject')+(process.platform==='win32'?'\\':'/')),true);});
 await test('input-report-not-mutated',async()=>{const before=JSON.stringify(args);await dumpAuditRejection(args);assert.equal(JSON.stringify(args),before);});
 await test('untruncated-summaryChars-and-redacted-payload',async()=>{
  const huge='x'.repeat(320*1024);
  const metaArgs={
    ...args,
    compactionId:'compact-huge',
    modelRawText:'Raw '+huge,
    auditedText:'Audited '+huge,
  };
  const before=JSON.stringify(metaArgs);
  const p=await dumpAuditRejection(metaArgs);
  assert.equal(JSON.stringify(metaArgs),before);
  const d=JSON.parse(await readFile(p,'utf8'));
  assert.equal(d.summaryChars,metaArgs.auditedText.length);
  assert.ok(d.auditedText.length<metaArgs.auditedText.length,'large auditedText should truncate on disk while keeping full summaryChars');
  const rawOnly=JSON.parse(await readFile(await dumpAuditRejection({...args,compactionId:'raw-only',auditedText:null,modelRawText:'abcde'}),'utf8'));
  assert.equal(rawOnly.summaryChars,5);
 });
}finally{await rm(root,{recursive:true,force:true});}
const report={passed:results.filter(x=>x.pass).length,failed:results.filter(x=>!x.pass).length,results};console.log(JSON.stringify(report,null,2));if(report.failed)process.exitCode=1;
