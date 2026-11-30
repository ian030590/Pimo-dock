import { z } from 'zod';
import { runConnector } from '../../src/connectors/runner.ts';
import type { RequestSpec } from '../../src/connectors/network.ts';
import type { Gateway } from '../../src/core/gateway.ts';
import type { Vault } from '../../src/core/vault.ts';
import { owner } from '../../src/core/agents.ts';
import { AppError, errorCode, logFailure, type ErrorCode } from '../../src/core/errors.ts';
import { key, type library } from './index.ts';
import { extractFile } from './zip.ts';

const zotero=z.strictObject({userId:z.string().regex(/^\d{1,12}$/), apiKey:z.string().regex(/^[A-Za-z0-9]{24}$/)});
const webdav=z.strictObject({url:z.string().refine(value=>{
  try {
    const url=new URL(value);
    return /^https:\/\/(?:e?webdav\.pcloud\.com)(?:\/|$)/i.test(value) && ['webdav.pcloud.com','ewebdav.pcloud.com'].includes(url.hostname)
      && !/[?#\\\s]/.test(value) && !decodeURIComponent(value).split('/').includes('..') && !/%(?:2f|5c|25)/i.test(value);
  } catch {return false;}
}),username:z.string().min(1).max(254).regex(/^[^\p{Cc}]+$/u),password:z.string().min(1).max(512)});
export const connection=z.strictObject({zotero:zotero.nullable().optional(),webdav:webdav.nullable().optional()});
const text=z.string().default('');
const replySchema=z.object({status:z.int(),version:z.int().nonnegative().nullable(),wait:z.int().nonnegative(),data:z.unknown()});
const remote=z.object({key,version:z.int().nonnegative(),data:z.object({
  itemType:z.string(),title:text,date:text,publicationTitle:text,DOI:text,url:text,abstractNote:text,dateModified:text,
  parentItem:text,linkMode:text,contentType:text,filename:text,collections:z.array(key).default([]),
  creators:z.array(z.object({name:text,firstName:text,lastName:text})).default([]), tags:z.array(z.object({tag:z.string()})).default([])
})});
function parseRemote<T>(schema:z.ZodType<T>,value:unknown) {
  const result=schema.safeParse(value);
  if(!result.success) throw new AppError('invalid_response');
  return result.data;
}
export function literatureClient(gateway:Gateway,vault:Vault,enabled:()=>boolean,now=Date.now) {
  const transport={send:(spec:RequestSpec)=>runConnector(spec)};
  const status=()=>({zotero:!!vault.get('literature-zotero'),webdav:!!vault.get('literature-webdav'),enabled:enabled(),auto:{checked,error,paused}});
  function credential<T>(id:string,schema:z.ZodType<T>) {
    if(!enabled()) throw new AppError('action_disabled');
    const value=vault.get('literature-'+id);
    if(!value) throw new AppError('auth_expired');
    return schema.parse(JSON.parse(value));
  }
  let generation=0, stopped=false, paused=false, failures=0, waitUntil=0, next=0, attempted=-Infinity;
  let waitUser:string|undefined;
  let checked:number|null=null, error:ErrorCode|null=null;
  let seen:{revision:string;userId:string;baseVersion:number;version:number}|undefined;
  let active:Promise<unknown>|undefined;
  const pending=new Set<Promise<unknown>>();
  async function run(auto:boolean,attempt:number) {
    const auth=credential('zotero',zotero);
    function guard() {
      if(stopped || generation!==attempt) throw new AppError('action_conflict');
      if(!enabled()) throw new AppError('action_disabled');
    }
    const meta=await gateway.read('literature.meta');
    const reset=meta?.user_id!==auth.userId;
    const baseVersion=reset ? 0 : Number(meta.library_version);
    const conditional=seen && seen.revision===meta?.revision && seen.userId===auth.userId && seen.baseVersion===baseVersion ? seen.version : baseVersion;
    const mismatch=Symbol();
    async function fetchLibrary() {
      let version:number|undefined;
      async function fetchResource(path:string,first=false) {
        guard();
        const conditionalGet=first && !reset;
        const reply=parseRemote(replySchema,
          await transport.send({url:'https://api.zotero.org/users/'+auth.userId+'/'+path,method:'GET',hosts:['api.zotero.org'],zotero:true,
            headers:{'Zotero-API-Key':auth.apiKey,'Zotero-API-Version':'3',...(conditionalGet?{'If-Modified-Since-Version':String(conditional)}:{})},errors:{}}));
        guard();
        waitUser=auth.userId;
        waitUntil=Math.max(waitUntil,now()+reply.wait*1000);
        const {status}=reply;
        if(status!==200 && !(status===304 && conditionalGet)) throw new AppError(status===401?'auth_expired':status===403?'permission_missing':
          status===429?'rate_limited':status>=500 && status<600?'network':'invalid_response');
        if(status===304 && reply.version===null) reply.version=conditional;
        if(reply.version===null) throw new AppError('invalid_response');
        if(version!==undefined && version!==reply.version) throw mismatch;
        if(reply.version<baseVersion || (status===304 && reply.version!==conditional)) throw new AppError('invalid_response');
        version=reply.version;
        return reply;
      }
      async function pages<T extends {key:string;version:number}>(resource:string,schema:z.ZodType<T>) {
        const rows:T[]=[], keys=new Set<string>();
        for(let start=0;;start+=100) {
          const response=await fetchResource(resource+'?format=json&limit=100&start='+start+(reset?'':'&since='+baseVersion),resource==='collections' && !start);
          if(response.status===304) return null;
          const page=parseRemote(z.array(schema).max(100),response.data);
          for(const row of page) {
            if(keys.has(row.key) || row.version>response.version!) throw new AppError('invalid_response');
            keys.add(row.key); rows.push(row);
          }
          if(page.length<100) return rows;
        }
      }
      const collections=await pages('collections',z.object({key,version:z.int().nonnegative(),data:z.object({name:z.string()})}));
      const rows=collections && await pages('items',remote);
      const removed=reset || !collections ? {items:[],collections:[]} : parseRemote(z.object({items:z.array(key),collections:z.array(key)}),(await fetchResource('deleted?since='+baseVersion)).data);
      return {collections:(collections??[]).map(({key,version,data})=>({key,version,name:data.name})),rows:rows??[],removed,version:version!,unchanged:!collections};
    }
    const snapshot=await fetchLibrary().catch(e=>{
      if(e!==mismatch) throw e;
      return fetchLibrary().catch(e=>{throw e===mismatch?new AppError('action_conflict'):e;});
    });
    const {rows,removed,version}=snapshot;
    const deletedItems=new Set(removed.items), deletedCollections=new Set(removed.collections);
    const collections=snapshot.collections.filter(c=>!deletedCollections.has(c.key));
    const supported=rows.filter(({key,data})=>{
      if(!['annotation','note'].includes(data.itemType)) return !deletedItems.has(key);
      if(!reset) deletedItems.add(key);
      return false;
    });
    const items=supported.map(({key,version,data})=>({
      ...data,key,version,year:data.date.match(/(?<!\d)\d{4}(?!\d)/)?.[0] ?? '',creators:data.creators.map(c=>c.name||[c.firstName,c.lastName].filter(Boolean).join(' ')),
      tags:data.tags.map(t=>t.tag)
    }));
    const deletions={items:[...deletedItems],collections:[...deletedCollections]};
    let noop=snapshot.unchanged;
    if(auto && !noop && !reset && !items.length && !collections.length) {
      noop=!(deletedItems.size || deletedCollections.size) || !await gateway.read('literature.hasdeleted',deletions);
    }
    guard();
    const current=credential('zotero',zotero);
    if(current.apiKey!==auth.apiKey || current.userId!==auth.userId || (await gateway.read('literature.meta'))?.revision!==meta?.revision) throw new AppError('action_conflict');
    guard();
    if(noop) {
      const info=await gateway.read('literature.collections');
      guard();
      seen={revision:meta.revision,userId:auth.userId,baseVersion,version};
      return {items:info.count,attachments:info.attachments,collections:info.collections.length,changed:0,deleted:0,synced:info.synced};
    }
    seen=undefined;
    const receipt=await gateway.submit(owner,'literature.apply',{userId:auth.userId,baseVersion,version,reset,auto,
      collections,items,deletedItems:deletions.items,deletedCollections:deletions.collections,synced:now()} satisfies z.infer<typeof library>);
    if(receipt.state!=='succeeded') throw new AppError('action_conflict');
    return receipt.result;
  }
  function failed(e:unknown) {
    error=errorCode(e);
    if(error==='internal') logFailure('literature_sync_failed',crypto.randomUUID());
    if(error==='auth_expired' || error==='permission_missing') paused=true;
    next=now()+Math.min(30*60_000,60_000*2**failures++*(1+Math.random()/5));
  }
  function start(auto:boolean) {
    if(stopped) return Promise.reject(new AppError('action_disabled'));
    if(active) return active;
    attempted=now();
    const attempt=generation;
    const job=run(auto,attempt).then(result=>{
      if(attempt===generation && !stopped) {
        checked=now(); next=checked+30*60_000; failures=0; error=null; paused=false;
      }
      return result;
    }).catch(e=>{
      if(attempt===generation && !stopped && errorCode(e)!=='action_disabled') failed(e);
      throw e;
    }).finally(()=>{pending.delete(job); if(active===job) active=undefined;});
    pending.add(job); active=job;
    return job;
  }
  function check(page=false) {
    const time=now();
    if(stopped || paused || active || time<waitUntil || (!page || error) && time<next) return;
    if(page && time-attempted<=5*60_000) return;
    try {
      if(enabled() && vault.get('literature-zotero')) void start(true).catch(()=>{});
    } catch(e) { failed(e); }
  }
  return {transport,status,check,sync:()=>start(false),stop(){stopped=true;return Promise.allSettled(pending);},configure(input:z.infer<typeof connection>) {
    const changes=connection.parse(input);
    for(const [id,value] of Object.entries(changes)) {
      if(value===null) vault.delete('literature-'+id);
      else if(value) vault.set('literature-'+id,JSON.stringify(value));
    }
    if(changes.zotero!==undefined) {
      if(changes.zotero?.userId!==waitUser) waitUntil=0;
      generation++; active=undefined; seen=undefined; attempted=-Infinity;
      next=failures=0; checked=null; error=null; paused=false;
    }
    return status();
  },async file(id:string) {
    if(!key.safeParse(id).success) throw new AppError('invalid_input');
    const {item}=await gateway.read('literature.detail',{key:id});
    if(item.itemType!=='attachment') throw new AppError('not_found');
    const auth=credential('webdav',webdav);
    const url=new URL(auth.url.replace(/\/+$/,'')+'/zotero/'+id+'.zip');
    const bytes=await transport.send({url:url.href,hosts:[url.hostname],method:'GET',binary:'download',errors:{404:'not_found'},
      headers:{authorization:'Basic '+Buffer.from(auth.username+':'+auth.password).toString('base64')}});
    if(typeof bytes!=='string') throw new AppError('invalid_response');
    return {...extractFile(Buffer.from(bytes,'base64'),item.filename),type:/^[\w.+-]+\/[\w.+-]+$/.test(item.contentType)?item.contentType:'application/octet-stream'};
  }};
}
