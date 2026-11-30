import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { foodGrant, models, withPhoto } from '../../modules/food/services.ts';
import { runConnector } from '../connectors/runner.ts';
import type { Gateway } from './gateway.ts';
import type { Store } from './store.ts';
import { AppError } from './errors.ts';

export const photoMeta=z.strictObject({date:z.iso.date(),slot:z.enum(['早餐','午餐','晚餐','點心']),time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)});
export function foodPhotos(store:Store,gateway:Gateway,available:()=>boolean) {
  const transport={send:runConnector};
  const requireGrant=()=>gateway.grants.require(foodGrant.actor,'food.recognize',foodGrant.destination);
  const model=()=>models.parse(store.vault.get('food-model') ?? models.options[0]);
  return {transport,status(){
    let enabled=true;
    try {requireGrant();} catch(e){if(!(e instanceof AppError && e.code==='grant_missing'))throw e;enabled=false;}
    return {enabled,grant:foodGrant,model:model(),connected:!!store.vault.get('food-gemma')};
  },async upload(meta:z.infer<typeof photoMeta>,jpeg:Buffer,id:string=randomUUID()){
    if(!available())throw new AppError('action_disabled');
    requireGrant();
    if(jpeg.length<3 || jpeg.length>5242880 || jpeg.readUIntBE(0,3)!==0xffd8ff)throw new AppError('invalid_input');
    const key=store.vault.get('food-gemma');
    if(!key)throw new AppError('auth_expired');
    const digest=createHash('sha256').update(id).update(jpeg).digest('hex');
    const receipt=await withPhoto(digest,{jpeg,key,model:model(),send:transport.send},()=>gateway.submit(
      {kind:'module',id:'module:food',actions:foodGrant.actions},'food.recognize',{...photoMeta.parse(meta),id,digest},id));
    if(receipt.state!=='succeeded')throw new AppError(receipt.error ?? 'action_conflict');
    return receipt;
  },photo(id:string){
    if(!available())throw new AppError('action_disabled');
    const row=store.db.prepare('SELECT jpeg FROM m_food_photos JOIN m_food_meals USING(id) WHERE id=?').get(id);
    if(!row)throw new AppError('not_found');
    return row.jpeg as Uint8Array<ArrayBuffer>;
  }};
}
