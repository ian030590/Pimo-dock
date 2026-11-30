import { createHash } from 'node:crypto';
import { z } from 'zod';
import { owner } from '../../src/core/agents.ts';
import { AppError } from '../../src/core/errors.ts';
import type { Gateway } from '../../src/core/gateway.ts';
import type { Vault } from '../../src/core/vault.ts';
import { operationUrl, scrubCredential } from '../../src/connectors/manifest.ts';
import { runConnector } from '../../src/connectors/runner.ts';
import type { RequestSpec } from '../../src/connectors/network.ts';

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const day = z.strictObject({date:z.iso.date()});
const reminder = z.strictObject({reminderEnabled:z.boolean(), reminderTime:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable()});
const item = reminder.extend({exerciseId:key});
const plan = z.object({items:z.array(item.strip())});
const credentialHash = (token:string|undefined) => createHash('sha256').update(token ?? '').digest('hex');
export const workout = z.strictObject({id:key, exerciseId:key, startedAt:z.iso.datetime(), durationSeconds:z.int().nonnegative(), reps:z.int().nonnegative().optional()});
const metadata = workout.extend({digest:z.hash('sha256')});
function hash(data:z.infer<typeof workout>,photo:Buffer) {
  return createHash('sha256').update(JSON.stringify(workout.parse(data))).update(photo).digest('hex');
}
export function exerciseClient(gateway:Gateway, vault:Vault, moduleEnabled:()=>boolean, origin?:string) {
  const base = origin ? new URL(origin) : undefined;
  const available = () => !!base && moduleEnabled();
  const purpose = '上傳運動打卡並分享到群組';
  const grant = base ? {id:'exercise-upload-'+createHash('sha256').update(base.origin).digest('hex').slice(0,16), actor:'module:exercise', actions:['exercise.upload'], destination:base.host, purpose} : null;
  const transport = { send:runConnector };
  const photos = new Map<string,{photo:Buffer,expires:number}>();
  const credential = 'exercise';
  async function call(method:string, path:string, params:Record<string,string> = {}, body?:unknown, media?:Partial<Pick<RequestSpec,'headers'|'jpeg'>>) {
    if (!base || !available()) throw new AppError('action_disabled');
    const token = vault.get(credential);
    if (!token) throw new AppError('auth_expired');
    const result = await transport.send({url:operationUrl(base,path,{pathParams:params}).href,hosts:[base.hostname],method,errors:{'409':'action_conflict'},
      jpeg:media?.jpeg, headers:{authorization:'Bearer '+token, ...(body !== undefined && {'content-type':'application/json'}),...media?.headers},
      body:media?.jpeg === 'upload' ? String(body) : JSON.stringify(body)});
    return media?.jpeg === 'download' ? result : scrubCredential(result, token);
  }
  const getPlan = (date:string) => call('GET','/api/plans/{date}',{date});
  gateway.register('exercise.plan',{schema:day,risk:'read',describe:()=>'讀取運動規劃',run:async ({date})=>({result:await getPlan(date)})},'read',available);
  gateway.register('exercise.library',{schema:z.strictObject({}),risk:'read',describe:()=>'讀取動作庫',run:async()=>({result:await call('GET','/api/exercises')})},'read',available);
  gateway.register('exercise.calendar',{schema:z.strictObject({month:z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)}),risk:'read',describe:()=>'讀取運動月曆',run:async ({month})=>({result:await call('GET','/api/calendar/{month}',{month})})},'read',available);

  const planItem = item.refine(x=>x.reminderEnabled === (x.reminderTime !== null));
  const change = day.extend({before:planItem.nullable(),after:planItem.nullable()}).refine(x=>x.before || x.after);
  async function edit({date,before,after}:z.infer<typeof change>, account:string) {
    const items = plan.parse(await getPlan(date)).items;
    const current = items.find(x=>x.exerciseId === (before ?? after)!.exerciseId);
    if (current?.exerciseId !== before?.exerciseId || current?.reminderEnabled !== before?.reminderEnabled ||
        current?.reminderTime !== before?.reminderTime || (after && after.exerciseId !== before?.exerciseId && items.some(x=>x.exerciseId === after.exerciseId))) throw new AppError('action_conflict');
    if (before && before.exerciseId !== after?.exerciseId) {
      const active = z.array(z.object({id:key})).parse(await call('GET','/api/exercises'));
      if (!active.some(x=>x.id === before.exerciseId)) throw new AppError('action_conflict');
    }
    if (credentialHash(vault.get(credential)) !== account) throw new AppError('action_conflict');
    const params = {date,exerciseId:(before ?? after)!.exerciseId};
    const path = '/api/plans/{date}/{exerciseId}';
    if (!after) await call('DELETE',path,params);
    else {
      const {exerciseId,...settings} = after;
      if (before && before.exerciseId !== exerciseId) await call('PATCH',path,params,{...settings,newExerciseId:exerciseId});
      else await call('PUT',path,params,settings);
    }
  }
  gateway.register('exercise.edit',{schema:change,risk:'reversible',describe:x=>'修改運動規劃 '+x.date,
    run:async x=>{
      const account = credentialHash(vault.get(credential));
      await edit(x,account);
      return {undo:{account,change:{date:x.date,before:x.after,after:x.before}}};
    },
    undo:async x=>{
      const undo = z.object({account:z.hash('sha256'),change}).parse(x);
      await edit(undo.change,undo.account);
    }},'reversible',available);
  gateway.register('exercise.upload',{schema:metadata,risk:'high',automationScope:base?.host,describe:()=>purpose,
    run:async x=>{
      const saved = photos.get(x.digest);
      const {digest,...fields} = x;
      if (!saved || saved.expires < Date.now() || hash(fields,saved.photo) !== digest) throw new AppError('action_conflict');
      const result = await call('POST','/api/workouts/{id}',{id:x.id},saved.photo.toString('base64'),{jpeg:'upload',headers:{
        'content-type':'image/jpeg','x-exercise-id':x.exerciseId,'x-started-at':x.startedAt,'x-duration-seconds':String(x.durationSeconds),
        ...(x.reps !== undefined && {'x-reps':String(x.reps)})}});
      if (z.object({id:key}).parse(result).id !== x.id) throw new AppError('invalid_response');
      photos.delete(x.digest);
      return {result:{uploaded:true,shared:z.object({talkStatus:z.literal('sent')}).safeParse(result).success}};
    }},'high',available,'1');
  function enabled() {
    if (!grant) return false;
    try { gateway.grants.require(grant.actor,'exercise.upload',grant.destination);return true; }
    catch (e) {if (!(e instanceof AppError && e.code === 'grant_missing')) throw e; return false;}
  }
  return {grant,transport,clear:()=>photos.clear(),enabled,configured:()=>!!base && !!vault.get(credential),
    photo:async (id:string)=>Buffer.from(z.string().parse(await call('GET','/api/workouts/{id}/photo',{id:key.parse(id)},undefined,{jpeg:'download'})),'base64'),
    async upload(data:z.infer<typeof workout>,photo:Buffer) {
      if (!available()) throw new AppError('action_disabled');
      if (!vault.get(credential)) throw new AppError('auth_expired');
      if (photo.length < 3 || photo.length > 5*1024*1024 || photo.readUIntBE(0,3)!==0xffd8ff) throw new AppError('invalid_input');
      const digest = hash(data,photo);
      // Keep a bounded approval window in RAM. The browser retains its JPEG for retry.
      if (!photos.has(digest) && photos.size >= 4) photos.delete(photos.keys().next().value!);
      const expires = Date.now()+24*3600_000;
      photos.set(digest,{photo,expires});
      const timer = setTimeout(()=>{if (photos.get(digest)?.expires === expires) photos.delete(digest);},24*3600_000);
      timer.unref();
      const actor = grant && enabled() ? {kind:'module' as const,id:'module:exercise' as const,actions:grant.actions} : owner;
      return gateway.submit(actor,'exercise.upload',{...data,digest});
    }
  };
}
