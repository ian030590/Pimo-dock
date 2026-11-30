import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import { canon } from './canon.ts';

const chapterSchema = z.object({
  book:z.string(), chapter:z.int(), name:z.string().min(1), short:z.string().min(1),
  verses:z.array(z.tuple([z.int(),z.string().trim().min(1)])).min(1)
});

export function loadReading(dir: string) {
  const { books } = JSON.parse(readFileSync(join(dir,'index.json'),'utf8'));
  if (books.length !== canon.length) throw new Error('書卷數量不符。');
  const chapters = canon.flatMap((entry,index) => {
    const [book,count] = entry.split(':');
    const info = books[index];
    if (info.book !== book || info.chapters !== Number(count)) throw new Error('書卷索引不符。');
    const rows = chapterSchema.array().length(Number(count)).parse(JSON.parse(gunzipSync(readFileSync(join(dir,book+'.json.gz'))).toString()));
    if (rows.some((c,i) => c.book !== book || c.chapter !== i+1 || c.name !== info.name ||
      c.verses.some(([n],j) => n !== j+1))) throw new Error('經文章節不完整。');
    return rows;
  });
  if (chapters.reduce((total,c)=>total+c.verses.length,0) !== 31103) throw new Error('經文節數不符。');
  const byChapter = new Map(chapters.map(c => [c.book+':'+c.chapter,c]));
  function daily(day:number) {
    return chapters.slice(Math.ceil(1189*(day-1)/365),Math.ceil(1189*day/365));
  }
  return {
    chapters:daily, bookChapter:(book:string,chapter:number)=>byChapter.get(book+':'+chapter),
    passage(day:number) {
      const refs = daily(day).map(({book,name,chapter})=>({book,name,chapter}));
      const first=refs[0], last=refs[refs.length-1];
      return {refs,label:first.name+' '+first.chapter+'–'+(first.book===last.book?'':last.name+' ')+last.chapter};
    }
  };
}
