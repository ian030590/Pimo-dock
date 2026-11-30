import { z } from 'zod';

export const DEFAULT_KCAL = 2000;
const servings = z.number().min(0).max(40);
export const facts = z.strictObject({
  vegetables:servings, fruit:servings, wholeGrains:servings, protein:servings, dairy:servings,
  refinedGrains:servings, addedSugar:z.boolean(), saltyProcessed:z.boolean(), friedOrHighSatFat:z.boolean()
});
const dish = z.strictObject({name:z.string().trim().min(1).max(160), grams:z.int().min(1).max(5000),
  kcal:z.number().min(0).max(10000), proteinG:z.number().min(0).max(1000),
  fatG:z.number().min(0).max(1000), carbsG:z.number().min(0).max(1000)});
export const extraction = z.strictObject({groups:facts,dishes:z.array(dish).min(1).max(50)});

// Each adequacy group earns up to 8 points, proportional to servings.
const ADEQUACY = {vegetables:1,fruit:0.5,wholeGrains:1,protein:1,dairy:0.5} as const;
const GROUP_POINTS = 8, MODERATION_POINTS = 5, REFINED_LIMIT = 2;
const SLOTS = {早餐:[0.25,5,11],午餐:[0.35,11,15],晚餐:[0.30,17,21],點心:[0.10,7,21]} as const;
const FULL_PORTION_DEVIATION = 0.25, ZERO_PORTION_DEVIATION = 0.75;
const LATE = 21, VERY_LATE = 23, EARLY = 5, OFF_WINDOW_COST = 5;
export function scoreMeal(g:z.infer<typeof facts>, kcal:number, slot:keyof typeof SLOTS, time:string, target?:number|null) {
  const [share,start,end] = SLOTS[slot];
  let adequacy = 0;
  for (const key of Object.keys(ADEQUACY) as (keyof typeof ADEQUACY)[])
    adequacy += GROUP_POINTS * Math.min(1,g[key]/ADEQUACY[key]);
  const moderation = 1-Math.min(1,g.refinedGrains/REFINED_LIMIT) + Number(!g.addedSugar) + Number(!g.saltyProcessed) + Number(!g.friedOrHighSatFat);
  const balance = Math.round(adequacy + MODERATION_POINTS * moderation);
  const deviation = Math.abs(kcal / ((target ?? DEFAULT_KCAL)*share)-1);
  const portion = Math.round(25*Math.min(1,Math.max(0,(ZERO_PORTION_DEVIATION-deviation)/(ZERO_PORTION_DEVIATION-FULL_PORTION_DEVIATION))));
  const hour = Number(time.slice(0,2));
  const lateCost = hour >= VERY_LATE || hour < EARLY ? 10 : hour >= LATE ? 5 : 0;
  const timing = 15-lateCost-(hour < start || hour >= end ? OFF_WINDOW_COST : 0);
  return {balance,portion,timing,total:balance+portion+timing};
}
export function dailyAverage(scores:number[]) {
  return scores.length ? Math.round(scores.reduce((sum,n)=>sum+n,0)/scores.length) : null;
}
