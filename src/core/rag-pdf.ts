import { fork } from 'node:child_process';
import { z } from 'zod';

export function extractPdf(bytes:Uint8Array):Promise<string[]> {
  return new Promise((resolve,reject)=>{
    const proc=fork(new URL('./rag-pdf-worker.ts',import.meta.url),[],{env:{},execArgv:['--max-old-space-size=512'],
      serialization:'advanced',stdio:['ignore','ignore','ignore','ipc']});
    const timer=setTimeout(()=>proc.kill('SIGKILL'),120000);
    proc.once('exit',()=>{clearTimeout(timer); reject(Error('無法讀取 PDF。'));});
    proc.once('error',err=>{clearTimeout(timer); reject(err);});
    proc.once('message',message=>{
      const pages=z.array(z.string().max(8_000_000)).max(1500).safeParse(message);
      if(pages.success && pages.data.reduce((sum,s)=>sum+s.length,0)<=8_000_000) resolve(pages.data);
      else reject(Error('無法讀取 PDF。'));
      proc.kill();
    });
    proc.send(Buffer.from(bytes),err=>{if(err) proc.kill();});
  });
}
