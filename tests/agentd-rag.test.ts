import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename,join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pollRag,runRag } from '../agentd/rag.ts';

test('isolated CLI argv, stdin, output limits, timeout, group cleanup and delivery retry',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'rag-fake-')),log=join(dir,'calls');
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const prior=process.env.PATH;t.after(()=>{process.env.PATH=prior;delete process.env.RAG_TEST_SECRET;});
  process.env.PATH=dir+':'+prior;process.env.RAG_TEST_SECRET='must not inherit';
  const program='#!'+process.execPath+'\n'+`
const fs=require('node:fs'),{spawn}=require('node:child_process');
const stdin=fs.readFileSync(0,'utf8'),args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({cwd:process.cwd(),mode:fs.statSync('.').mode&511,args,stdin,env:Object.keys(process.env)})+'\\n');
if(stdin.endsWith('hang')||stdin.endsWith('large')){
  spawn(process.execPath,['-e',"setTimeout(()=>require('fs').writeFileSync("+JSON.stringify(${JSON.stringify(join(dir,'survived'))})+",'x'),1000)"],{stdio:'ignore'});
  if(stdin.endsWith('large')) process.stdout.write(Buffer.alloc(2100000));
  setInterval(()=>{},10000);
}else if(args.includes('-o')){
  const schema=JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema')+1]));
  fs.writeFileSync(args[args.indexOf('-o')+1],JSON.stringify({type:schema.type}));
}else console.log(JSON.stringify({structured_output:{type:'object'}}));
`;
  for(const engine of ['claude','codex']) await writeFile(join(dir,engine),program,{mode:0o700});
  const job={id:'job',lease:'lease',schema:{type:'object'},engine:'claude' as const,system:'規則',prompt:'資料'};
  for(const engine of ['claude','codex'] as const) assert.deepEqual(await runRag({...job,engine}),{type:'object'});
  const calls=async()=> (await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const [claude,codex]=await calls();
  assert.deepEqual(claude.args,['-p','--tools','','--strict-mcp-config','--safe-mode','--setting-sources','','--disable-slash-commands',
    '--no-session-persistence','--output-format','json','--system-prompt','規則','--json-schema','{"type":"object"}']);
  assert.deepEqual(codex.args,['exec','-','--ignore-user-config','--ignore-rules','--ephemeral','--skip-git-repo-check','-s','read-only',
    ...'shell_tool unified_exec apps plugins multi_agent multi_agent_v2 hooks image_generation view_image browser_use browser_use_external computer_use in_app_browser goals tool_call_mcp_elicitation'.split(' ').flatMap(f=>['--disable',f]),
    '-c','web_search="disabled"','--output-schema',join(tmpdir(),basename(codex.cwd),'schema.json'),'-o',join(tmpdir(),basename(codex.cwd),'output.json')]);
  assert.equal(claude.stdin,'資料');assert.equal(codex.stdin,'規則\n\n資料');
  for(const call of [claude,codex]) {
    assert.equal(call.mode,0o700);assert.ok(call.env.every((k:string)=>(['HOME','PATH','USER','TMPDIR','LANG'].includes(k) || process.platform==='darwin' && k==='__CF_USER_TEXT_ENCODING')),JSON.stringify(call.env));
    await assert.rejects(access(call.cwd));
  }
  await assert.rejects(runRag({...job,prompt:'hang'},400));
  await assert.rejects(runRag({...job,prompt:'large'},5000));
  const bodies:unknown[]=[];
  await pollRag(async(path,body)=>{
    if(path==='rag?wait=25') return job;
    assert.equal(path,'rag/job');bodies.push(body);if(bodies.length===1) throw Error('network');
  });
  assert.deepEqual(bodies,[{lease:'lease',ok:true,output:{type:'object'}},{lease:'lease',ok:true,output:{type:'object'}}]);
  assert.equal((await calls()).length,5);
  await sleep(100);await assert.rejects(access(join(dir,'survived')));
  for(const status of [400,413]) {
    const posted:unknown[]=[];
    await pollRag(async(path,body)=>{
      if(path==='rag?wait=25') return job;
      posted.push(body);throw Object.assign(Error(),{status});
    });
    assert.deepEqual(posted,[bodies[0],{lease:'lease',ok:false,error:'分析結果無法送出。'}]);
  }
  let checks=0;
  const posts:unknown[]=[];
  await pollRag(async(path,body)=>{
    if(path==='rag?wait=25') return {...job,prompt:'hang'};
    if(path==='rag/job?lease=lease') {
      if(++checks===1) throw Error('network');
      return {active:false};
    }
    posts.push(body);
  },150);
  assert.equal(checks,2);assert.deepEqual(posts,[]);
  await sleep(1100);await assert.rejects(access(join(dir,'survived')));
  assert.equal((await calls()).length,8);
  for(const call of await calls()) await assert.rejects(access(call.cwd));
});
