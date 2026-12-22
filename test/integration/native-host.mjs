import fs from 'node:fs';import path from 'node:path';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {fileURLToPath,pathToFileURL} from 'node:url';
import {WeaveCompactionEngine} from '../../lib/engine.js';import {resolveConfig} from '../../lib/config.js';import {approxTokens,blocksToText} from '../../lib/meter.js';
import { loadDshSessionCompat } from '../helpers/dsh-session-compat.mjs';
import { apply as mountCommands } from '../../lib/command-compact.js';
const root=process.env.WEAVE_TEST_ROOT;
const { createDetachedSession } = await loadDshSessionCompat();
const report=[];
const session=createDetachedSession({ id: 'session-'+randomUUID() });
const add=(role,text,kind='user')=>{const message={id:randomUUID(),role,content:[{type:'text',text}],source:role==='user'?{kind}:role==='system'?{kind:'system-prompt'}:{kind:'model',provider:'p',model:'m'}};return session.append(role+'/message',role==='user'?message:{message,...(role==='assistant'?{turn:0,step:0,stream:[],usage:{inputTokens:0,outputTokens:0}}:{})},{surfaceOp:'append'});};
add('system','Stable system prefix.');add('user','Timeout must be 35 seconds.');add('user','Timeout must be 55 seconds.');add('user','Reference document '.repeat(2000),'runtime-context');add('assistant','Verified work '.repeat(2000));
const summary=['Active Constraints and Parameters','Verified State and Artifacts','Decisions, Open Issues and Next','Verbatim User Anchors'].map((h,i)=>`## ${i+1}. ${h}\n${i===0?'Repair compaction.':i===3?'[filled by engine]':'(none)'}`).join('\n\n');
let calls=0;const ctx={on(){},provide(){},logger:{info(){},warn(){}},sessions:{async flush(){}},tokenMeter:{measure(){const nodes=session.surface.nodes.map(seq=>({seq,tokens:approxTokens(blocksToText(session.deriveEventMessage(session.eventAt(seq))?.content))}));return {nodes,totalTokens:nodes.reduce((n,x)=>n+x.tokens,0)};}},llm:{async resolveModelInfo(){return {contextWindow:1000000};},async *stream(){calls++;yield {type:'text-delta',text:summary};yield {type:'finish',kind:'stop'};}}};
const engine=new WeaveCompactionEngine(ctx,resolveConfig({archiveDir:path.join(root,'test-tmp','native-'+Date.now(),'archive'),language:'en'}).config);engine.historyToolsAvailable=true;
const agent={session,options:{provider:'p',model:'m'},runMaintenance:fn=>fn(new AbortController().signal)};
const source=[...session.surface.nodes].slice(1);
try {
 const r=await engine._compactRegionCore(source[0],source.at(-1),agent,new AbortController().signal,{manual:true,policy:engine.config});
 assert.deepEqual(r.shadowedSeqs,source);assert.equal(session.surface.nodes.length,2);
 const checkpoint=session.deriveEventMessage(session.eventAt(session.surface.nodes.at(-1)));
 assert.ok(!JSON.stringify(checkpoint.content).includes('35 seconds'));assert.ok(JSON.stringify(checkpoint.content).includes('55 seconds'));
 const archived=await engine.archive.readSpan(session.id,r.compactionId);assert.ok(archived.ok);assert.deepEqual(archived.entries.map(e=>e.seq),source);
 const clone=createDetachedSession({ id: session.id, seed: session.snapshotEvents(), header: session.header });
 assert.deepEqual(clone.surface.nodes,session.surface.nodes);
 report.push({name:'native-Session-commit-archive-and-replay',pass:true,calls,checkpointBytes:Buffer.byteLength(JSON.stringify(checkpoint.content)),sourceEvents:source.length});
}catch(e){report.push({name:'native-Session-commit-archive-and-replay',pass:false,error:e.message,code:e.code,stack:e.stack});process.exitCode=1;}
// Minimal CI installs can omit the command packages. Only count the test
// when both the native command runtime and compact adapter are installed.
const hostModule = name => path.join(process.env.DSH_TEST_NODE_MODULES, '@deepseek-ai', name, 'lib/index.js');
const loadHost = name => import(pathToFileURL(hostModule(name)));
if (['dsh-commands', 'dsh-command-compact'].every(name => fs.existsSync(hostModule(name)))) {
  const name = 'native-command-runtime-status-and-disposal';
  try {
    const { Context } = await loadHost('cordis');
    const { CommandRuntime } = await loadHost('dsh-commands');
    const { default: gate } = await import('../../lib/bundle-index.mjs');
    const { default: enginePlugin } = await import('../../lib/bundle-engine.mjs');
    const ctx = new Context();
    const mounts = [];
    async function mount(plugin, config) {
      const fiber = ctx.plugin(plugin, config);
      mounts.push(fiber);
      await fiber.await();
    }
    try {
      await mount(CommandRuntime);
      const events = [];
      const target = { id: randomUUID(), append(type, data) { events.push({ type, data }); } };
      const agent = { ctx, session: target };
      const agents = new Map([[target.id, agent]]);
      // Use the real Cordis services and command lifecycle with an in-memory
      // session and registry projection. No preset is installed on disk.
      await mount({ name: 'weave-check-services', apply(host) {
        host.provide('agents', agents);
        host.provide('sessions', new Map([[target.id, target]]));
        host.provide('agentPresets', { serviceFor(a, key) { assert.equal(a, agent); return ctx.get(key); } });
        host.provide('llm', {});
        host.provide('tokenMeter', {});
      } });
      await mount(gate);
      await mount(enginePlugin, { auto: false });
      await mount({ name: 'weave-check-adapter', inject: ['commands', 'compaction'], async apply(host) {
        await mountCommands({ commands:host.commands, compaction:host.compaction, effect:host.effect.bind(host),
          loader: { import: () => loadHost('dsh-command-compact') } });
      } });
      assert.deepEqual(ctx.commands.list(agent).map(cmd => cmd.name).sort(), ['compact', 'weave-status']);
      const run = async line => (await ctx.commands.execute(agent, line, [], new AbortController().signal)).result;
      assert.match((await run('/weave-status')).text, /auto=false/);
      assert.equal((await run('/weave-status other-session')).kind, 'error');
      agents.clear();
      assert.match((await run('/weave-status')).text, /尚未确认|unknown/i);
      assert.deepEqual(events.map(e => e.type), Array(3).fill(['command/run', 'command/done']).flat());
      assert(!JSON.stringify(events).includes(target.id));
      assert(!JSON.stringify(events).includes('other-session'));
      await mounts.pop().dispose();
      assert.equal(ctx.commands.list(agent).length, 0);
    } finally {
      for (const fiber of mounts.reverse()) await fiber.dispose();
    }
    report.push({ name, pass:true });
  } catch (error) {
    report.push({ name, pass:false, error:error.message, stack:error.stack });
    process.exitCode=1;
  }
}
fs.writeFileSync(path.join(root,'validation','native-host.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
