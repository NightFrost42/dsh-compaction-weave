import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';

const project=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args=process.argv.slice(2);
let host=false,hostModules=process.env.DSH_TEST_NODE_MODULES,hostVersion=null;
while(args.length) {
  const flag=args.shift();
  if(flag==='--host')host=true;
  else if(flag==='--host-modules'&&args.length){host=true;hostModules=path.resolve(args.shift());}
  else throw new Error('Unknown test option: '+flag);
}
if(host&&!hostModules)throw new Error('Set DSH_TEST_NODE_MODULES to the DSH runtime node_modules directory.');
if(host) {
  const info=JSON.parse(fs.readFileSync(path.join(hostModules,'@deepseek-ai/dsh-session/package.json'),'utf8'));
  const pkg=JSON.parse(fs.readFileSync(path.join(project,'package.json'),'utf8'));
  const {evaluatePluginCompatibility}=await import(pathToFileURL(path.join(hostModules,'@deepseek-ai/dsh-app-boot/lib/index.js')));
  if(evaluatePluginCompatibility(pkg,{},info.version))throw new Error(`Expected DSH ${pkg.engines.dsh}; found ${info.version}.`);
  hostVersion=info.version;
}
const reportDir=path.join(project,'.local','test-results',new Date().toISOString().replace(/[:.]/g,'-'));
fs.mkdirSync(reportDir,{recursive:true});
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'weave-tests-'));
const preload=path.join(project,'test/helpers/isolate.mjs');
const jobs=fs.readdirSync(path.join(project,'test')).filter(n=>n.endsWith('.mjs')).sort().map(n=>['unit/'+n,path.join(project,'test',n)]);
if(host)for(const n of fs.readdirSync(path.join(project,'test/integration')).filter(n=>n.endsWith('.mjs')).sort())jobs.push(['host/'+n,path.join(project,'test/integration',n)]);
function counts(text) {
  try {
    const value=JSON.parse(text),rows=Array.isArray(value)?value:value.results;
    if(Array.isArray(rows))return {passed:rows.filter(x=>x.pass===true).length,failed:rows.filter(x=>x.pass===false).length};
    return {passed:value.passed??value.pass??0,failed:value.failed??value.fail??0};
  }catch{
    return {passed:Number(/(\d+)\s+passed/.exec(text)?.[1]??0),failed:Number(/(\d+)\s+failed/.exec(text)?.[1]??0)};
  }
}
const results=[];let index=0;
async function worker() {
  while(index<jobs.length) {
    const [name,file]=jobs[index++],started=Date.now();
    // A long Windows temp root plus a descriptive suite name can exhaust the
    // 220-character path guard before the workspace fixture even starts.
    const temp=path.join(scratch,scratch.length>100 ? 'suite-'+index : name.replaceAll('/','-'));
    fs.mkdirSync(temp,{recursive:true});
    let failureDetail='';
    const result=await new Promise(resolve=>{
      let stdout='',stderr='',timedOut=false;
      const child=spawn(process.execPath,['--import',pathToFileURL(preload).href,file],{
        cwd:temp,windowsHide:true,
        env:{...process.env,TEMP:temp,TMP:temp,TMPDIR:temp,DSH_HOME:path.join(temp,'dsh'),WEAVE_TEST_ROOT:temp,PLUGIN_UNDER_TEST:project,...(host?{DSH_TEST_NODE_MODULES:hostModules}:{})},
      });
      child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
      child.on('error',e=>stderr+=e.message);
      const timer=setTimeout(()=>{timedOut=true;child.kill();},180000);
      child.on('close',code=>{
        clearTimeout(timer);
        const log=name.replaceAll('/','-')+'.log';
        const combined=stdout+stderr;
        fs.writeFileSync(path.join(reportDir,log),combined);
        const parsed=counts(stdout);
        if(code!==0||parsed.failed>0||parsed.passed===0){
          try{
            const data=JSON.parse(stdout),rows=Array.isArray(data)?data:data.results;
            const bad=Array.isArray(rows)?rows.filter(x=>x.pass===false):[];
            if(bad.length)failureDetail=bad.map(x=>`  - ${x.name??x.id??'(unnamed)'}: ${x.error??x.stack??'failed'}`).join('\n');
          }catch{}
          if(!failureDetail){
            const tail=combined.trim().split(/\r?\n/).slice(-25).join('\n');
            if(tail)failureDetail=tail.split('\n').map(l=>'  '+l).join('\n');
          }
        }
        resolve({name,exit:code,timedOut,...parsed,milliseconds:Date.now()-started,log});
      });
    });
    results.push(result);
    const passedSuite=result.exit===0&&!result.failed&&result.passed;
    console.log(`${passedSuite?'PASS':'FAIL'} ${name} (${result.passed} cases)`);
    if(!passedSuite&&failureDetail)console.error(`  [${name}] failure details:\n${failureDetail}`);
  }
}
await Promise.all([worker(),worker(),worker()]);
results.sort((a,b)=>a.name.localeCompare(b.name));
const failedSuites=results.filter(r=>r.exit!==0||r.failed>0||r.passed===0).length;
const report={version:JSON.parse(fs.readFileSync(path.join(project,'package.json'))).version,date:new Date().toISOString(),node:process.version,platform:process.platform,hostIntegration:host,hostVersion,suites:results.length,passed:results.reduce((n,r)=>n+r.passed,0),failedSuites,results};
fs.writeFileSync(path.join(reportDir,'summary.json'),JSON.stringify(report,null,2)+'\n');
fs.writeFileSync(path.join(project,'.local','latest-tests.json'),JSON.stringify(report,null,2)+'\n');
// Only remove the scratch directory that this invocation created.
if(!failedSuites)fs.rmSync(scratch,{recursive:true,force:true});
console.log(JSON.stringify({passed:report.passed,failedSuites,report:path.join(reportDir,'summary.json'),...(failedSuites?{scratch}:{})},null,2));
if(failedSuites)process.exitCode=1;
