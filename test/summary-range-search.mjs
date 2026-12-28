import assert from 'node:assert/strict';
import {measureSummaryRange,planSummaryRange} from '../lib/summary-budget.js';
import {toolPairingBalancedAfter,createSessionMemorySelector} from '../lib/region.js';
const results=[];async function test(name,fn){try{await fn();results.push({name,pass:true});}catch(e){results.push({name,pass:false,error:e.stack});}}
function fixture(){const events=[],surface={nodes:[],replaceGeneration:0};const session={surface,eventAt:seq=>events[seq],deriveEventMessage:e=>e?.data?.message??e?.data,requestHeader:()=>({}),get seq(){return events.length},snapshotEvents:()=>events};const add=(role,text,source={kind:role==='user'?'user':'model'})=>{const seq=events.length,message={role,content:[{type:'text',text}],source};events.push({seq,type:role+'/message',data:role==='assistant'||role==='system'?{message}:message});surface.nodes.push(seq);return seq;};add('system','Stable system.');return {events,surface,session,add};}
const capacity=limit=>({targets:[{window:limit,output:0,margin:0,inputRatio:1,maxInputBytes:limit,scale:1}],shrinkLimit:Infinity});
const options={language:'en',repairFeedbackHeadroomBytes:0};
const measure=(f,end,extra=options)=>measureSummaryRange(f.session,{start:1,end},extra);
await test('short-current-status-can-make-a-longer-span-fit',()=>{const f=fixture();f.add('assistant','已完成检查。'+'x'.repeat(2900));const end=f.add('assistant','已完成全部检查，尚未部署。');const first=measure(f,1),both=measure(f,end);assert.ok(first.inputUnits>both.inputUnits+1000);assert.ok(both.sourceBytes>both.minimumCheckpointBytes);const before=JSON.stringify(f.events);const plan=planSummaryRange(f.session,{start:1,end},capacity(both.inputUnits),options);assert.equal(plan.end,end);assert.equal(plan.inputUnits,both.inputUnits);assert.equal(JSON.stringify(f.events),before);});
await test('nonmonotone-feasible-middle-survives-an-oversized-tail',()=>{const f=fixture();f.add('assistant','已完成检查。'+'x'.repeat(2900));f.add('assistant','Diagnostic details.');const fit=f.add('assistant','已完成全部检查，尚未部署。');const end=f.add('assistant','raw evidence '.repeat(3000));const limit=measure(f,fit).inputUnits;assert.ok(measure(f,1).inputUnits>limit);assert.ok(measure(f,2).inputUnits>limit);assert.ok(measure(f,end).inputUnits>limit);assert.equal(planSummaryRange(f.session,{start:1,end},capacity(limit),options).end,fit);});
await test('planner-matches-exhaustive-capacity-and-benefit-oracle',()=>{
 for(let trial=0;trial<160;trial++){
  const f=fixture(),opts={language:['en','zh','auto'][trial%3],repairFeedbackHeadroomBytes:0,...(trial%7===0?{instruction:'Keep the current goal, requirements and latest status.'}:{}),policy:{preserveRecentMessages:1+trial%3,preserveRecentUserTokens:4096}};
  for(let i=0;i<2+trial%8;i++){
   const kind=(trial*7+i*3)%6;
   f.add(kind===2||kind===3?'user':'assistant',kind===0?'已完成检查。'+'x'.repeat(2800):kind===1?'已完成检查，尚未部署。':kind===2?'Background note: '+String.fromCharCode(65+i).repeat(2200):kind===3?'External reference '.repeat(500):kind===4?'diagnostic '.repeat(100+i*5):'Recent observations.',kind===3?{kind:'runtime-context'}:undefined);
  }
  const endpoints=f.surface.nodes.slice(1).filter(seq=>toolPairingBalancedAfter(f.session,seq));const measured=endpoints.map(end=>({end,...measure(f,end,opts)}));
  const limit=Math.floor(measured[(trial*13)%measured.length].inputUnits*(trial%3===0?.99:1));const expected=measured.findLast(m=>m.inputUnits<=limit&&m.minimumCheckpointBytes<m.sourceBytes);let actual,error;
  try{actual=planSummaryRange(f.session,{start:1,end:endpoints.at(-1)},capacity(limit),opts)}catch(e){error=e;}
  if(expected){assert.equal(error,undefined,'trial '+trial+' '+error?.message);assert.equal(actual.end,expected.end,'trial '+trial);assert.ok(actual.inputUnits<=limit);}
  else assert.ok(['SUMMARY_GROUP_TOO_LARGE','SUMMARY_NOT_SMALLER'].includes(error?.code),'trial '+trial+' must reject without a useful fitting span');
 }
});
await test('prepared-selection-retains-later-revisions-and-rejects-stale-surface',()=>{const f=fixture();const old=f.add('user','test.timeout=55s。');f.add('assistant','evidence '.repeat(1000));const revised=f.add('user','test.timeout=75s。');const select=createSessionMemorySelector(f.session),local=select([old],{maxMessages:Infinity,maxTokens:Infinity});assert.deepEqual(local.active,[]);assert.ok(local.governing.some(m=>m.seq===revised));assert.ok(local.decisions.some(d=>d.reason==='superseded'&&d.seq===old));assert.equal(select([revised]).active[0].text,'test.timeout=75s。');f.add('user','继续');assert.throws(()=>select([old]),e=>e.code==='MEMORY_SELECTION_STALE');});
await test('prepared-selection-rejects-same-length-node-replacement',()=>{const f=fixture();f.add('user','Do not delete records.');const seq=f.add('user','Current task.');const select=createSessionMemorySelector(f.session);f.surface.nodes[1]=seq;assert.throws(()=>select([seq]),e=>e.code==='MEMORY_SELECTION_STALE');});
await test('capacity-search-keeps-tool-groups-intact',()=>{const f=fixture();f.add('assistant','已完成检查。'+'x'.repeat(2900));const call=f.add('assistant','已完成全部检查。');f.events[call].data.message.content.push({type:'tool-call',id:'call1',name:'read',arguments:{}});const result=f.events.length;f.events.push({seq:result,type:'tool/result',data:{role:'tool',toolCallId:'call1',content:[{type:'text',text:'evidence '.repeat(1000)}]}});f.surface.nodes.push(result);const limit=measure(f,call).inputUnits;assert.throws(()=>planSummaryRange(f.session,{start:1,end:result},capacity(limit),options),e=>e.code==='SUMMARY_GROUP_TOO_LARGE');const full=measure(f,result);assert.equal(planSummaryRange(f.session,{start:1,end:result},capacity(full.inputUnits),options).end,result);});
await test('many-source-events-are-pruned-without-repeated-full-history-scans',()=>{const f=fixture();for(let i=0;i<4000;i++)f.add('assistant','Diagnostic evidence. '.repeat(5));const original=f.session.eventAt;let reads=0;f.session.eventAt=seq=>{reads++;return original(seq)};const plan=planSummaryRange(f.session,{start:1,end:4000},capacity(45000),options);assert.ok(plan.end>200&&plan.end<300);assert.ok(reads<40000,'event reads '+reads);assert.ok(plan.inputUnits<=45000);});
await test('issue86-non-tool-result-provenance-ignored-in-archive-budget', () => {
  const f = fixture();
  f.add('assistant', '已完成检查。' + 'x'.repeat(6000));
  const hiddenHugeSeq = f.events.length;
  f.events.push({
    seq: hiddenHugeSeq,
    type: 'tool/result',
    data: { role: 'tool', toolCallId: 'hidden-call', content: [{ type: 'text', text: 'H'.repeat(70000) }] },
  });
  const cpSeq = f.events.length;
  f.events.push({
    seq: cpSeq,
    type: 'compact-checkpoint',
    sourceEventSeqs: [hiddenHugeSeq],
    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Checkpoint summary.' }] } },
  });
  f.surface.nodes.push(cpSeq);
  const tailSeq = f.add('assistant', 'Recent observation after checkpoint.');

  const plan = planSummaryRange(
    f.session,
    { start: 1, end: tailSeq },
    capacity(500000),
    { ...options, maxArchiveBytes: 60000 },
  );
  assert.equal(plan.end, tailSeq);
  assert.equal(plan.limited, false);
});
await test('issue86-tool-result-provenance-with-matching-callid-respects-archive-budget-and-ignores-bad-refs', () => {
  const buildWithToolResult = ({ sourceEventSeqs, targetCallId = 'c1', tailText = 'Final step.' }) => {
    const f = fixture();
    f.add('assistant', '已完成检查。' + 'x'.repeat(6000));
    const hiddenSeq = f.events.length;
    f.events.push({
      seq: hiddenSeq,
      type: 'tool/result',
      data: { message: { role: 'tool', toolCallId: targetCallId, content: [{ type: 'text', text: 'R'.repeat(70000) }] } },
    });
    const callSeq = f.add('assistant', 'Calling tool.');
    f.events[callSeq].data.message.content.push({ type: 'tool-call', id: 'c1', name: 'bash', arguments: {} });
    const resultSeq = f.events.length;
    f.events.push({
      seq: resultSeq,
      type: 'tool/result',
      sourceEventSeqs: sourceEventSeqs(hiddenSeq),
      data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'Masked small preview.' }] } },
    });
    f.surface.nodes.push(resultSeq);
    const tailSeq = f.add('assistant', tailText);
    return { f, hiddenSeq, callSeq, resultSeq, tailSeq };
  };

  // Matching callId + earlier seq expands into archive estimate -> splits before resultSeq.
  const matched = buildWithToolResult({ sourceEventSeqs: (h) => [h], targetCallId: 'c1' });
  const splitPlan = planSummaryRange(
    matched.f.session,
    { start: 1, end: matched.tailSeq },
    capacity(500000),
    { ...options, maxArchiveBytes: 60000 },
  );
  assert.equal(splitPlan.end, 1);
  assert.equal(splitPlan.limited, true);

  // Mismatched callId or non-earlier seq must NOT expand or cause premature split.
  const mismatched = buildWithToolResult({ sourceEventSeqs: (h) => [h], targetCallId: 'wrong-call' });
  const mismatchPlan = planSummaryRange(
    mismatched.f.session,
    { start: 1, end: mismatched.tailSeq },
    capacity(500000),
    { ...options, maxArchiveBytes: 60000 },
  );
  assert.equal(mismatchPlan.end, mismatched.tailSeq);
  assert.equal(mismatchPlan.limited, false);

  const nonEarlier = buildWithToolResult({
    sourceEventSeqs: () => [99],
    tailText: 'T'.repeat(70000),
  });
  nonEarlier.f.events[nonEarlier.resultSeq].sourceEventSeqs = [nonEarlier.tailSeq];
  const nonEarlierPlan = planSummaryRange(
    nonEarlier.f.session,
    { start: 1, end: nonEarlier.resultSeq },
    capacity(500000),
    { ...options, maxArchiveBytes: 60000 },
  );
  assert.equal(nonEarlierPlan.end, nonEarlier.resultSeq);
  assert.equal(nonEarlierPlan.limited, false);
});
console.log(JSON.stringify({passed:results.filter(r=>r.pass).length,failed:results.filter(r=>!r.pass).length,results},null,2));if(results.some(r=>!r.pass))process.exitCode=1;
