import { z } from 'zod';

export const kind = z.enum(['notes','gaps','statistics','methods','ask']);
export const engine = z.enum(['claude','codex']);
export const paper = z.strictObject({key:z.string().regex(/^[A-Z0-9]{8}$/), title:z.string().max(4000),
  creators:z.array(z.string().max(500)).max(512), year:z.string().max(20), DOI:z.string().max(512)});
export const citation = paper.omit({DOI:true}).extend({page:z.int().positive().nullable(),quote:z.string().max(2000),verified:z.boolean()});
const item = z.strictObject({text:z.string().trim().min(1).max(8000),basis:z.enum(['literature','inference']),
  citations:z.array(z.strictObject({passage:z.int().positive(),quote:z.string().max(2000)})).max(40)});
const section = z.strictObject({heading:z.string().trim().min(1).max(200),items:z.array(item).min(1).max(80)});
export const answer = z.strictObject({title:z.string().trim().min(1).max(160),sections:z.array(section).min(1).max(40)});
export const note = answer.extend({kind:z.enum([...kind.options,'manual']),engine:engine.nullable(),
  sections:z.array(section.extend({items:z.array(item.extend({citations:z.array(citation).max(40)})).min(1).max(80)})).min(1).max(40)});
export const expansion = z.strictObject({terms:z.array(z.string().trim().min(1).max(160)).min(1).max(24)});
export const jobInput = z.strictObject({topic:z.uuid(),kind,engine,scope:z.enum(['topic','library']),prompt:z.string().trim().max(4000).default('')})
  .refine(v=>v.kind!=='ask'||!!v.prompt);
export const resultInput = z.strictObject({lease:z.uuid(),ok:z.boolean(),output:z.unknown().optional(),error:z.string().max(300).optional()});
