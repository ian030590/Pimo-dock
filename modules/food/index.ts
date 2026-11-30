import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../src/core/errors.ts';
import type { Context, ModuleAction } from '../../src/core/modules.ts';

import { dailyAverage, DEFAULT_KCAL, scoreMeal } from './score.ts';
import { barcode, foodGrant, cachedProduct, pendingPhoto, recognize } from './services.ts';

type Db = Context['db'];
type Table = 'foods' | 'meals' | 'templates' | 'settings';
type Row = Record<string, string | number | null>;
const name = z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u);
const grams = z.int().min(1).max(100000);
const amount = z.int().min(0).max(1000000);
const nutrition = z.strictObject({ kcal10: amount, proteinMg: amount, fatMg: amount, carbsMg: amount });
const basis = nutrition.extend({ name, servingGrams: grams.default(100), estimated: z.boolean().default(false) });
const target = z.strictObject({ id: z.uuid(), updated: z.int().optional() });
const item = z.union([
  z.strictObject({ foodId: z.uuid(), grams }),
  basis.extend({ grams })
]);
const meal = z.strictObject({ date: z.iso.date(), slot: z.enum(['早餐','午餐','晚餐','點心']),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().default(null), note: z.string().trim().max(4000).default('') });
const day = z.strictObject({ date: z.iso.date() });
const empty = z.strictObject({}).nullish();
const search = z.strictObject({ q: z.string().trim().max(160).default('') }).nullish();
const keys = ['kcal10','proteinMg','fatMg','carbsMg'] as const;
type Nutrients = z.infer<typeof nutrition>;
type Basis = z.infer<typeof basis> & { source: string };
type Item = Nutrients & { id: string; foodId: string | null; basis: Basis; grams: number };
type Target = z.infer<typeof target>;
function conflict(): never { throw new AppError('action_conflict'); }
function get(db: Db, table: Table, id: string): Row {
  const row = db.prepare('SELECT * FROM m_food_' + table + ' WHERE id=?').get(id);
  if (!row) throw new AppError('not_found');
  return row as Row;
}
function items(row: Row): Item[] { return JSON.parse(String(row.items)); }
function foodBasis(row: Row): Basis {
  return { name: String(row.name), servingGrams: Number(row.servingGrams), estimated: !!row.estimated,
    source: String(row.source), kcal10: Number(row.kcal10), proteinMg: Number(row.proteinMg),
    fatMg: Number(row.fatMg), carbsMg: Number(row.carbsMg) };
}
function portion(basis: Basis, grams: number, foodId: string | null, id: string): Item {
  const totals = { kcal10: 0, proteinMg: 0, fatMg: 0, carbsMg: 0 };
  for (const key of keys) totals[key] = Math.round(basis[key] * grams / basis.servingGrams);
  return { id, foodId, basis, grams, ...totals };
}
function snapshot(db: Db, input: z.infer<typeof item>, id: string = randomUUID()): Item {
  if ('foodId' in input) return portion(foodBasis(get(db,'foods',input.foodId)), input.grams, input.foodId, id);
  const { grams, ...values } = input;
  return portion({ ...values, source: 'manual' }, grams, null, id);
}
function total(rows: Nutrients[]) {
  const sums = { kcal10: 0, proteinMg: 0, fatMg: 0, carbsMg: 0 };
  for (const row of rows) for (const key of keys) sums[key] += row[key];
  return sums;
}
function insert(db: Db, table: Table, row: Row) {
  const columns = Object.keys(row);
  db.prepare('INSERT INTO m_food_' + table + ' (' + columns.join(',') + ') VALUES (' + columns.map(() => '?').join(',') + ')').run(...Object.values(row));
}
function update(db: Db, table: Table, id: string, version: number, fields: Row) {
  const assignments = Object.keys(fields).map(key => key + '=?').join(',');
  if (!db.prepare('UPDATE m_food_' + table + ' SET ' + assignments + ' WHERE id=? AND updated=?')
    .run(...Object.values(fields),id,version).changes) conflict();
}
function remove(db: Db, table: Table, id: string, version: number) {
  if (!db.prepare('DELETE FROM m_food_' + table + ' WHERE id=? AND updated=?').run(id,version).changes) conflict();
}
function create(db: Db, table: Table, fields: Row) {
  const id = randomUUID(), updated = Date.now();
  insert(db,table,{ ...fields,id,updated });
  return { result: { id }, undo: { id,updated,before:null } };
}
function change(db: Db, table: Table, target: { id: string; updated?: number }, fields: Row | null) {
  const before = get(db,table,target.id);
  const version = target.updated ?? Number(before.updated);
  const updated = Math.max(version + 1,Date.now());
  if (fields && table === 'meals' && before.assessment) {
    const assessment = JSON.parse(String(before.assessment));
    const next = {...before,...fields};
    assessment.score = scoreMeal(assessment.groups,total(items(next)).kcal10/10,next.slot as Parameters<typeof scoreMeal>[2],
      String(next.time ?? assessment.time),assessment.target);
    fields = {...fields,assessment:JSON.stringify(assessment)};
  }
  if (fields) update(db,table,target.id,version,{ ...fields,updated });
  else remove(db,table,target.id,version);
  return { result: { id:target.id }, undo: { id:target.id,updated: fields ? updated : null,before } };
}
const columns = {
  foods: ['id','updated','name','servingGrams','source','estimated',...keys],
  meals: ['id','updated','date','slot','time','note','items','assessment'],
  templates: ['id','updated','name','items'], settings: ['id','updated','kcal10']
};
function write<T>(table: Table, label: string, schema: z.ZodType<T>, run: (input: T, db: Db) => ReturnType<ModuleAction<T>['run']>) {
  return { schema, risk: 'reversible', describe: () => label, run: (input, { db }) => run(input,db),
    undo(value, { db }) {
      const { id,updated,before } = z.strictObject({ id:z.string(), updated:z.int().nullable(),
        before:z.record(z.string(),z.union([z.string(),z.number(),z.null()])).nullable() }).parse(value);
      if (before && table === 'meals' && !('assessment' in before)) before.assessment = null;
      if (before && (before.id !== id || Object.keys(before).length !== columns[table].length ||
        Object.keys(before).some(k => !columns[table].includes(k)))) conflict();
      if (!before && updated !== null) remove(db,table,id,updated);
      else if (before && updated !== null) update(db,table,id,updated,before);
      else if (before) insert(db,table,before);
      else conflict();
    }
  } satisfies ModuleAction<T>;
}
function read<T>(label: string, schema: z.ZodType<T>, run: (input: T, db: Db) => unknown) {
  return { schema,risk:'read',describe:() => label,run:(input,{ db }) => ({ result:run(input,db) }) } satisfies ModuleAction<T>;
}
function foodFields(input: z.infer<typeof basis>) {
  return { ...input, source:'manual', estimated:Number(input.estimated) };
}
function modifyItems(db: Db, target: Target, fn: (list: Item[]) => Item[]) {
  const before = get(db,'meals',target.id);
  const list = fn(items(before));
  if (list.length > 100) throw new AppError('invalid_input');
  return change(db,'meals',{ ...target,updated:target.updated ?? Number(before.updated) },{ items:JSON.stringify(list) });
}
function templateItems(db: Db, id: string) {
  return items(get(db,'templates',id)).map(i => ({ ...i,id:randomUUID() }));
}
function position(list: Item[], id: string) {
  const index = list.findIndex(i => i.id === id);
  if (index < 0) throw new AppError('not_found');
  return index;
}
function summary(db: Db, date: string) {
  const meals = db.prepare(`SELECT * FROM m_food_meals WHERE date=? ORDER BY CASE slot WHEN '早餐' THEN 1 WHEN '午餐' THEN 2 WHEN '晚餐' THEN 3 ELSE 4 END,time,rowid`).all(date).map(row => {
    const list = items(row as Row);
    return { ...row, items:list, assessment:row.assessment ? JSON.parse(String(row.assessment)) : null, totals:total(list) };
  });
  return { date, meals, average:dailyAverage(meals.flatMap(m=>m.assessment?[m.assessment.score.total]:[])), defaultKcal:DEFAULT_KCAL, totals:total(meals.map(m => m.totals)), target:get(db,'settings','daily') };
}
const itemTarget = target.extend({ itemId:z.uuid() });
export const actions = {
  'food.recognize':{
    schema:meal.extend({id:z.uuid(),digest:z.hash('sha256'),time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)}),risk:'high',
    automationScope:()=>foodGrant.destination,describe:()=>foodGrant.purpose,
    async run(input:{id:string,digest:string,date:string,slot:Parameters<typeof scoreMeal>[2],time:string,note:string},{db}:Context) {
      const {id,digest,...meta}=input, job=pendingPhoto(digest);
      const {groups,dishes}=await recognize(job.jpeg,job.key,job.model,job.send);
      const list=dishes.map(d=>portion({name:d.name,servingGrams:d.grams,estimated:true,source:'gemma',
        kcal10:Math.round(d.kcal*10),proteinMg:Math.round(d.proteinG*1000),fatMg:Math.round(d.fatG*1000),carbsMg:Math.round(d.carbsG*1000)},d.grams,null,randomUUID()));
      const target=Number(get(db,'settings','daily').kcal10 ?? DEFAULT_KCAL*10)/10;
      const score=scoreMeal(groups,total(list).kcal10/10,meta.slot,meta.time,target);
      db.exec('BEGIN IMMEDIATE');
      try {
        insert(db,'meals',{...meta,id,updated:Date.now(),items:JSON.stringify(list),assessment:JSON.stringify({groups,target,time:meta.time,score})});
        db.prepare('INSERT INTO m_food_photos VALUES (?,?)').run(id,job.jpeg);
        db.exec('COMMIT');
      } catch(error) {db.exec('ROLLBACK');throw error;}
      return {result:{id,score}};
    }
  },
  'food.barcode':write('foods','查詢條碼並儲存食物',z.strictObject({barcode}), async (input,db)=>{
      const {portionGrams,...values}=await cachedProduct(db,input.barcode);
      const receipt=create(db,'foods',{...values,source:'openfoodfacts',estimated:0});
      return {...receipt,result:{...receipt.result,portionGrams,name:values.name}};
  }),
  'food.trend':read('查詢飲食分數',day.extend({days:z.coerce.number().pipe(z.union([z.literal(7),z.literal(30)]))}),({date,days},db)=>{
    const start=new Date(date+'T00:00:00Z');start.setUTCDate(start.getUTCDate()-days+1);
    return db.prepare("SELECT date,round(avg(json_extract(assessment,'$.score.total'))) AS average FROM m_food_meals WHERE date BETWEEN ? AND ? AND assessment IS NOT NULL GROUP BY date ORDER BY date").all(start.toISOString().slice(0,10),date);
  }),
  'food.create':write('foods','新增食物',basis,(input,db) => create(db,'foods',foodFields(input))),
  'food.edit':write('foods','編輯食物',basis.extend(target.shape),({ id,updated,...input },db) => change(db,'foods',{ id,updated },foodFields(input))),
  'food.delete':write('foods','刪除食物',target,(input,db) => change(db,'foods',input,null)),
  'food.meal.create':write('meals','記錄飲食',meal.extend({ items:z.array(item).max(100).default([]), templateId:z.uuid().optional() })
    .refine(v => !v.templateId || !v.items.length),({ items:input,templateId,...fields },db) => {
      const list = templateId ? templateItems(db,templateId) : input.map(i => snapshot(db,i));
      return create(db,'meals',{ ...fields,items:JSON.stringify(list) });
    }),
  'food.meal.edit':write('meals','編輯餐次',meal.extend(target.shape),({ id,updated,...fields },db) => change(db,'meals',{ id,updated },fields)),
  'food.meal.delete':write('meals','刪除餐次',target,(input,db) => change(db,'meals',input,null)),
  'food.item.add':write('meals','加入食材',target.extend({ item }), (input,db) => modifyItems(db,input,list => [...list,snapshot(db,input.item)])),
  'food.item.edit':write('meals','編輯食材',itemTarget.extend({ item:z.union([item,z.strictObject({ grams })]) }), (input,db) => modifyItems(db,input,list => {
    const index = position(list,input.itemId), old = list[index];
    list[index] = 'name' in input.item || 'foodId' in input.item ? snapshot(db,input.item,old.id) : portion(old.basis,input.item.grams,old.foodId,old.id);
    return list;
  })),
  'food.item.delete':write('meals','刪除食材',itemTarget,(input,db) => modifyItems(db,input,list => { list.splice(position(list,input.itemId),1); return list; })),
  'food.template.save':write('templates','儲存常吃餐點',target.extend({ name }), (input,db) => {
    const row = get(db,'meals',input.id);
    if (input.updated !== undefined && input.updated !== row.updated) conflict();
    if (!items(row).length) throw new AppError('invalid_input');
    return create(db,'templates',{ name:input.name,items:row.items! });
  }),
  'food.template.delete':write('templates','刪除常吃餐點',target,(input,db) => change(db,'templates',input,null)),
  'food.template.add':write('meals','加入常吃餐點',target.extend({ templateId:z.uuid() }), (input,db) =>
    modifyItems(db,input,list => [...list,...templateItems(db,input.templateId)])),
  'food.target':write('settings','設定每日目標',z.strictObject({ kcal10:amount.positive().nullable(), updated:z.int().optional() }),
    ({ kcal10,updated },db) => change(db,'settings',{ id:'daily',updated },{ kcal10 })),
  'food.day':read('查詢當日飲食',day,({ date },db) => summary(db,date)),
  'food.week':read('查詢七日飲食',day,({ date },db) => Array.from({ length:7 },(_,i) => {
    const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 6 + i);
    const { date:day,totals } = summary(db,d.toISOString().slice(0,10)); return { date:day,totals };
  })),
  'food.search':read('搜尋食物',search,(input,db) => db.prepare('SELECT * FROM m_food_foods WHERE instr(lower(name),lower(?)) ORDER BY name,id')
    .all(input?.q ?? '').map(row => ({ ...row,estimated:!!row.estimated }))),
  'food.templates':read('查詢常吃餐點',empty,(_,db) => db.prepare('SELECT * FROM m_food_templates ORDER BY name,id').all().map(row => ({ ...row,items:items(row as Row) }))),
  'food.export':read('匯出飲食',empty,(_,db) => {
    const lines = [['類別','識別碼','日期','餐次','時間','備註','名稱','克數','熱量(kcal×10)','蛋白質(mg)','脂肪(mg)','碳水(mg)','來源','估算','食物識別碼','營養基準(g)','基準熱量(kcal×10)','基準蛋白質(mg)','基準脂肪(mg)','基準碳水(mg)','均衡分數','份量分數','時間分數','餐點分數']];
    for (const table of ['meals','templates','foods','settings'] as const) {
      for (const row of db.prepare('SELECT * FROM m_food_' + table + ' ORDER BY rowid').all() as Row[]) {
        const prefix = [{ meals:'餐次',templates:'常吃餐點',foods:'食物',settings:'每日目標' }[table],row.id,row.date,row.slot,row.time,row.note,row.name];
        if(row.assessment) {
          const {balance,portion,timing,total}=JSON.parse(String(row.assessment)).score;
          prefix.length=20;prefix.push(balance,portion,timing,total);
        }
        const rows = [prefix];
        if (table === 'meals' || table === 'templates') {
          for (const i of items(row)) rows.push(['食材',row.id,row.date,row.slot,row.time,row.note,i.basis.name,i.grams,...keys.map(k => i[k]),i.basis.source,Number(i.basis.estimated),i.foodId,i.basis.servingGrams,...keys.map(k => i.basis[k])]);
        } else prefix.push(row.servingGrams,...keys.map(k => row[k]),row.source,row.estimated);
        for (const cells of rows) lines.push(cells.map(v => String(v ?? '')));
      }
    }
    return { csv:lines.map(row => Array.from({length:lines[0]!.length},(_,i) => {
      const cell = row[i] ?? '';
      return '"' + (/^[\s]*[=+@-]/.test(cell) ? "'" : '') + cell.replaceAll('"','""') + '"';
    }).join(',')).join('\r\n') };
  })
};
