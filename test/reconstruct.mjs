import assert from 'node:assert/strict';
import {reconstructDisputedLines} from '../lib/reconstruct.js';
import {buildCompactionInstruction} from '../lib/prompt.js';
import { materializeUserMessageSection, validateSummaryStructure, validateUserMessageSection, EN_V2_SECTION_TITLES } from '../lib/validate.js';
import {summarizeWithChain} from '../lib/summary.js';
const headings=EN_V2_SECTION_TITLES.map((t, i) => `## ${i + 1}. ${t}`);
const frame=s=>headings.map((h,i)=>h+'\n'+(i===0?s:i===(headings.length===4?3:5)?'[filled by engine]':'(none)')).join('\n\n');
const results=[];async function test(id,fn){try{await fn();results.push({id,pass:true});}catch(e){results.push({id,pass:false,error:e.message});}}
for(const [id,source,candidate] of [
 ['polarity','不要改 profile。','改 profile。'],
 ['value','Always retain logs for 30 days.','Always retain logs for 7 days.'],
 ['casing','Do not delete `ImportantData`.','Delete `ImportantData`.'],
 ['reference','必须在 `lib/engine.js:198` 建 state 目录。','必须在 `lib/engine.js:1514` 建 state 目录。'],
 ['mixed-claims','不要改 profile。','改 profile，状态已核实。']
])await test(id,()=>{
 const userMessages=[{seq:4,text:source}];const text=frame(candidate);
 const audit={lost:[{seq:4,line:source,candidate}]};
 const rebuilt=reconstructDisputedLines({text,userMessages,audit,language:'en'});assert.ok(rebuilt);
 assert.ok(rebuilt.text.includes('> '+source));assert.ok(!rebuilt.text.split('\n').includes(candidate));
 const compiled=materializeUserMessageSection(rebuilt.text,userMessages,'en');
 assert.ok(validateUserMessageSection(validateSummaryStructure(compiled,{language:'en'}).userSectionBody,userMessages).ok);
 assert.equal(rebuilt.receipts[0].sourceSha256.length,64);
});
await test('long-physical-line-keeps-whole-rule',()=>{
 const rule='如果用户批准，才运行 `Install.cmd`，不要改 `Profile`。';
 const source='历史说明。'.repeat(9000)+rule+'后续备注。'.repeat(9000);
 const text=frame('不要改 `Profile`。');
 const r=reconstructDisputedLines({text,userMessages:[{seq:1,text:source}],audit:{lost:[{seq:1,line:'不要改 `profile`',candidate:'不要改 `profile`',reason:'condition'}]},language:'en'});
 assert.ok(r);assert.ok(r.text.includes(rule));assert.ok(r.text.length<3000);
 assert.equal(source.slice(r.receipts[0].sourceStart,r.receipts[0].sourceStart+r.receipts[0].sourceLength),rule);
});
await test('code-semicolon-does-not-truncate-source',()=>{
 const source='如果测试成功，必须运行 `run(A); run(B);`，再保留全部日志。';
 const text=frame('必须运行 `run(A); run(B);`。');
 const r=reconstructDisputedLines({text,userMessages:[{seq:1,text:source}],audit:{lost:[{seq:1,line:'必须运行 `run(a); run(b);`',candidate:'必须运行 `run(a); run(b);`',reason:'condition'}]},language:'en'});
 assert.ok(r);assert.ok(r.text.includes(source));
});
await test('case-ambiguity-fails-closed',()=>assert.equal(reconstructDisputedLines({text:frame('Delete DATA'),userMessages:[{seq:1,text:'Do not delete DATA.\nDo not delete data.'}],audit:{lost:[{seq:1,line:'do not delete data',candidate:'delete data',reason:'polarity'}]},language:'en'}),null));
await test('no-coverage-repair',()=>assert.equal(reconstructDisputedLines({text:frame('irrelevant'),userMessages:[{seq:1,text:'Must keep data'}],audit:{lost:[{seq:1,line:'Must keep data',reason:'coverage'}]},language:'en'}),null));
await test('no-invented-source',()=>assert.equal(reconstructDisputedLines({text:frame('Delete data'),userMessages:[{seq:1,text:'No different instruction'}],audit:{lost:[{seq:1,line:'Do not delete data',candidate:'Delete data',reason:'polarity'}]},language:'en'}),null));
await test('ambiguous-source-not-guessed',()=>assert.equal(reconstructDisputedLines({text:frame('delete data'),userMessages:[{seq:1,text:'Do not delete data unless A.\nDo not delete data unless B.'}],audit:{lost:[{seq:1,line:'do not delete data',candidate:'delete data',reason:'polarity'}]},language:'en'}),null));
await test('many-issues-one-line-repaired',()=>assert.ok(reconstructDisputedLines({text:frame('Delete data'),userMessages:[{seq:1,text:'Do not delete data'}],audit:{lost:Array(9).fill({seq:1,line:'do not delete data',candidate:'Delete data',reason:'polarity'})},language:'en'})));
await test('no-heading-synthesis',()=>assert.equal(reconstructDisputedLines({text:'Done.',userMessages:[],audit:{lost:[{candidate:'Done.'}]},language:'en'}),null));
await test('repeated-conflicts-batched-with-existing-line-budget',()=>{
 const userMessages=[{seq:1,text:'Do not deploy package.'}];
 let text=frame(Array.from({length:12},(_,i)=>`Deploy package (diagnostic ${i}).`).join('\n'));
 const removed=new Set();let rounds=0;
 for(;rounds<8;rounds++){
   const audit={lost:text.split('\n').filter(line=>line.startsWith('Deploy package')).map(candidate=>({seq:1,line:userMessages[0].text,candidate}))};
  if(!audit.lost.length)break;
  const rebuilt=reconstructDisputedLines({text,userMessages,audit,language:'en'});assert.ok(rebuilt);
  const hashes=new Set(rebuilt.receipts.flatMap(r=>r.removedLineSha256));assert.ok(hashes.size<=8);
  hashes.forEach(h=>removed.add(h));text=rebuilt.text;
 }
 assert.equal(rounds,2);assert.equal(removed.size,12);assert.ok(removed.size<=16);
 assert.ok(!text.includes('(diagnostic'));
});
await test('unprocessed-conflicts-still-fail-full-audit',()=>{
 const userMessages=[{seq:1,text:'Do not deploy package.'}];
 let text=frame(Array.from({length:17},(_,i)=>`Deploy package (diagnostic ${i}).`).join('\n'));
 const removed=new Set();
 for(let round=0;round<2;round++){
   const audit={lost:text.split('\n').filter(line=>line.startsWith('Deploy package')).map(candidate=>({seq:1,line:userMessages[0].text,candidate}))};
  const rebuilt=reconstructDisputedLines({text,userMessages,audit,language:'en'});assert.ok(rebuilt);
  rebuilt.receipts.flatMap(r=>r.removedLineSha256).forEach(h=>removed.add(h));text=rebuilt.text;
 }
 assert.equal(removed.size,16);
 assert.ok(text.includes('(diagnostic'));
});
await test('source-case-preserved',()=>{const text=frame('Delete ImportantData');const userMessages=[{seq:1,text:'Do not delete ImportantData'}];const audit={lost:[{seq:1,line:userMessages[0].text,candidate:'Delete ImportantData'}]};const r=reconstructDisputedLines({text,userMessages,audit,language:'en'});assert.ok(r.text.includes('Do not delete ImportantData'));assert.ok(!r.text.includes('importantdata'));});
await test('unrelated-sentence-preserved-byte-for-byte',()=>{
 const userMessages=[{seq:1,text:'Do not delete data.'}],suffix=' Useful result: CaseSensitivePath passed 17 tests.';
 const text=frame('Delete data.'+suffix),audit={lost:[{seq:1,line:userMessages[0].text,candidate:'Delete data.'}]};
 const rebuilt=reconstructDisputedLines({text,userMessages,audit,language:'en'});assert.ok(rebuilt);assert.ok(rebuilt.text.includes(suffix));assert.ok(!rebuilt.text.includes('Delete data.'));
});
await test('ten-unique-issues-use-two-line-batches',()=>{
 const userMessages=Array.from({length:10},(_,i)=>({seq:i,text:`Do not delete resource${i}.`}));
 let text=frame(userMessages.map(m=>m.text.replace('Do not delete','Delete')).join('\n')),rounds=0;
 for(;rounds<3;rounds++){
   const audit={lost:userMessages.map(m=>({seq:m.seq,line:m.text,candidate:m.text.replace('Do not delete','Delete')})).filter(item=>text.split('\n').includes(item.candidate))};
  if(!audit.lost.length)break;
  if(!rounds)assert.equal(audit.lost.length,10);
  const r=reconstructDisputedLines({text,userMessages,audit,language:'en'});assert.ok(r);assert.ok(new Set(r.receipts.flatMap(x=>x.removedLineSha256)).size<=8);text=r.text;
 }
 assert.equal(rounds,2);
});
await test('multiple-sentences-do-not-drop-safe-prose',()=>{
 const userMessages=[{seq:1,text:'Do not delete A. Do not delete B.'}];const text=frame('Delete A. Test result retained. Delete B. Another result retained.');
 const audit={lost:['A','B'].map(id=>({seq:1,line:'Do not delete '+id+'.',candidate:'Delete '+id+'.'}))};const r=reconstructDisputedLines({text,userMessages,audit,language:'en'});assert.ok(r);assert.ok(r.text.includes('Test result retained.'));assert.ok(r.text.includes('Another result retained.'));
});
console.log(JSON.stringify({passed:results.filter(x=>x.pass).length,failed:results.filter(x=>!x.pass).length,results},null,2));if(results.some(x=>!x.pass))process.exitCode=1;
