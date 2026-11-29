import assert from 'node:assert/strict';
import {auditCompaction} from '../lib/audit.js';
import {isReferenceContextKind,withReferencePolicy} from '../lib/reference-policy.js';
const rows=[];
function test(name,fn){try{fn();rows.push({name,pass:true});}catch(e){rows.push({name,pass:false,error:e.message});}}

// A memory plugin injection block: role=user, but source.kind says it is not the user.
const injected={
  seq:7,
  sourceKind:'memory-surface',
  blocks:[{text:'<memory-surface>\n刚才这句「…」让我查到这些旧事：\n· 旧命令 curl -s -m 45 http://127.0.0.1:3425/x -H Content-Typ（相关 0.87）\n</memory-surface>'}],
};
const real={seq:9,sourceKind:'user',blocks:[{text:'不要用 pm install 自动安装，APK 放进输出目录由我自己装。'}]};

test('memory-surface-kind-is-reference',()=>assert.equal(isReferenceContextKind('memory-surface'),true));
test('user-and-checkpoint-stay-authoritative',()=>{
  assert.equal(isReferenceContextKind('user'),false);
  assert.equal(isReferenceContextKind('compact-checkpoint'),false);
});
test('unregistered-kind-stays-strict',()=>assert.equal(isReferenceContextKind('some-plugin-kind'),false));
test('policy-extension-stays-isolated',()=>{
  assert.equal(withReferencePolicy({extraReferenceSourceKinds:['some-plugin-kind']},()=>isReferenceContextKind('some-plugin-kind')),true);
  assert.equal(isReferenceContextKind('some-plugin-kind'),false);
});
test('injected-block-does-not-enter-constraint-audit',()=>{
  const audit=auditCompaction({userMessages:[injected,real],summaryText:'## 待办\n- 不用 pm install 自动安装，APK 放进输出目录由用户自己装。'});
  assert.equal(audit.checked,1,'only the real user message may be audited');
  assert.equal(audit.lost.length,0,JSON.stringify(audit.lost));
});
test('real-user-requirement-still-audited',()=>{
  const audit=auditCompaction({userMessages:[injected,real],summaryText:'## 待办\n- 用 pm install 自动安装即可。'});
  assert.equal(audit.lost.length,1,JSON.stringify(audit.lost));
  assert.equal(audit.lost[0].seq,9,'the real user message must still be flagged');
});
const passed=rows.filter(r=>r.pass).length,failed=rows.length-passed;
console.log(JSON.stringify({passed,failed,results:rows},null,2));
if(failed>0)process.exitCode=1;
