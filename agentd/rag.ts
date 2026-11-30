import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

type Job={id:string,lease:string,engine:'claude'|'codex',system:string,prompt:string,schema:object};
type Request=(path:string,body?:unknown)=>Promise<any>;
class RagError extends Error {}
const limit=2*1024*1024;
const disabled='shell_tool unified_exec apps plugins multi_agent multi_agent_v2 hooks image_generation view_image browser_use browser_use_external computer_use in_app_browser goals tool_call_mcp_elicitation'.split(' ');

export async function runRag(job:Job,timeout=600000,signal?:AbortSignal) {
  const dir=await mkdtemp(join(tmpdir(),'pimo-rag-'));
  let pid:number|undefined;
  function killGroup() {
    if(pid) try {process.kill(-pid,'SIGKILL');} catch {}
  }
  try {
    const schema=JSON.stringify(job.schema),claude=job.engine==='claude';
    if(!claude && job.engine!=='codex') throw new RagError('分析引擎無效。');
    const file=join(dir,'output.json'),schemaFile=join(dir,'schema.json');
    if(!claude) await writeFile(schemaFile,schema,{mode:0o600});
    const args=claude?['-p','--tools','','--strict-mcp-config','--safe-mode','--setting-sources','','--disable-slash-commands',
      '--no-session-persistence','--output-format','json','--system-prompt',job.system,'--json-schema',schema]:
      ['exec','-','--ignore-user-config','--ignore-rules','--ephemeral','--skip-git-repo-check','-s','read-only',
        ...disabled.flatMap(key=>['--disable',key]),'-c','web_search="disabled"','--output-schema',schemaFile,'-o',file];
    const env=Object.fromEntries(['HOME','PATH','USER','TMPDIR','LANG'].flatMap(k=>process.env[k]===undefined?[]:[[k,process.env[k]]]));
    const stdout=await new Promise<Buffer>((resolve,reject)=>{
      const proc=spawn(job.engine,args,{cwd:dir,env,detached:true,stdio:'pipe'});
      pid=proc.pid;
      let size=0,failure='';const chunks:Buffer[]=[];
      const kill=(reason:string)=>{failure=reason;killGroup();};
      const timer=setTimeout(()=>kill('分析引擎執行逾時。'),timeout);
      const monitor=claude?undefined:setInterval(()=>{void stat(file).then(s=>{if(s.size>limit) kill('分析結果過大。');},()=>{});},100);
      signal?.addEventListener('abort',killGroup,{once:true});
      if(signal?.aborted) killGroup();
      function clean(){clearTimeout(timer);clearInterval(monitor);signal?.removeEventListener('abort',killGroup);}
      proc.once('error',()=>{clean();reject(new RagError('無法啟動分析引擎。'));});
      proc.once('close',code=>{clean();if(code!==0||failure) reject(new RagError(failure || '分析引擎執行失敗。'));else resolve(Buffer.concat(chunks));});
      proc.stdout.on('data',(b:Buffer)=>{size+=b.length;if(size>limit) kill('分析結果過大。');else if(claude) chunks.push(b);});
      proc.stderr.on('data',(b:Buffer)=>{size+=b.length;if(size>limit) kill('分析結果過大。');});
      proc.stdin.on('error',()=>{});proc.stdin.end(claude?job.prompt:job.system+'\n\n'+job.prompt);
    });
    let output;
    if(claude) output=JSON.parse(stdout.toString()).structured_output;
    else {
      const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try {
        const info=await handle.stat();
        if(!info.isFile() || info.size>limit) throw new RagError('分析結果過大。');
        const buffer=Buffer.alloc(info.size+1);
        let size=0;
        while(size<buffer.length) {
          const {bytesRead}=await handle.read(buffer,size,buffer.length-size,size);
          if(!bytesRead) break;
          size+=bytesRead;
        }
        if(size!==info.size) throw new RagError('分析結果大小有誤。');
        output=JSON.parse(buffer.toString('utf8',0,size));
      } finally {await handle.close();}
    }
    if(!output || typeof output!=='object') throw new RagError('分析結果格式錯誤。');
    return output;
  } catch(error) {killGroup();throw error;} finally {await rm(dir,{recursive:true,force:true});}
}

export async function pollRag(request:Request,checkInterval=10000) {
  const job:Job|null=await request('rag?wait=25');
  const started=Date.now();
  if(!job) return;
  const path='rag/'+encodeURIComponent(job.id),controller=new AbortController();
  let checking:Promise<void>|undefined;
  const timer=setInterval(()=>{
    checking??=request(path+'?lease='+encodeURIComponent(job.lease)).then(state=>{
      if(state?.active===false) controller.abort();
    }).catch(()=>{}).finally(()=>{checking=undefined;});
  },checkInterval);
  let body;
  try {body={lease:job.lease,ok:true,output:await runRag(job,600000,controller.signal)};}
  catch(e) {body={lease:job.lease,ok:false,error:e instanceof RagError?e.message:'分析結果格式錯誤。'};}
  finally {clearInterval(timer);await checking;}
  if(controller.signal.aborted) return;
  for(let delay=1000;Date.now()<started+720000;delay=Math.min(30000,delay*2)) {
    try {await request(path,body);return;}
    catch(e) {
      const status=(e as {status?:number}).status;
      if(status && status>=400 && status<500 && status!==429) {
        if(![401,403,404].includes(status)) await request(path,{lease:job.lease,ok:false,error:'分析結果無法送出。'}).catch(()=>{});
        return;
      }
      await sleep(Math.min(delay,Math.max(0,started+720000-Date.now())));
    }
  }
}
