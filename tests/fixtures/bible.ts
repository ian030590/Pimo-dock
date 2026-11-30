import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { canon } from '../../modules/bible/canon.ts';

export function syntheticBible(dir:string) {
  mkdirSync(dir,{recursive:true});
  let chapterCount = 0;
  const books=canon.map((entry,index)=>{
    const [book,count]=entry.split(':');
    const name=['創世記','出埃及記'][index] ?? book;
    const chapters=Array.from({length:Number(count)},(_,i)=>({book,name,short:name,chapter:i+1,
      verses:Array.from({length:26 + Number(chapterCount++ < 189)},(_,v)=>[v+1,`測試文字 ${book} ${i+1}.${v+1}`])}));
    writeFileSync(join(dir,book+'.json.gz'),gzipSync(JSON.stringify(chapters)));
    return {book,index,name,chapters:chapters.length};
  });
  writeFileSync(join(dir,'index.json'),JSON.stringify({books}));
  return dir;
}
