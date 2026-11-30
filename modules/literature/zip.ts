import { crc32, inflateRawSync } from 'node:zlib';
import { AppError } from '../../src/core/errors.ts';

const limit = 100 * 1024 * 1024;
function invalid():never { throw new AppError('invalid_response'); }
function extras(data:Buffer) {
  for(let p=0;p<data.length;) {
    if(data.readUInt16LE(p)===1) invalid(); // ZIP64
    p+=4+data.readUInt16LE(p+2);
    if(p>data.length) invalid();
  }
}
export function extractFile(zip:Buffer, filename:string) {
  try {
    let end=zip.length-22;
    while(end>=Math.max(0,zip.length-65557) && !(zip.readUInt32LE(end)===0x06054b50 && end+22+zip.readUInt16LE(end+20)===zip.length)) end--;
    if(end<Math.max(0,zip.length-65557) || zip.readUInt32LE(end)!==0x06054b50 || zip.readUInt32LE(end+4)!==0) invalid();
    const count=zip.readUInt16LE(end+10), central=zip.readUInt32LE(end+16);
    if(count===65535 || count!==zip.readUInt16LE(end+8) || central+zip.readUInt32LE(end+12)!==end) invalid();
    let p=central, total=0;
    let chosen:{name:string; method:number; bytes:Buffer; size:number; crc:number}|undefined;
    for(let n=0;n<count;n++) {
      if(zip.readUInt32LE(p)!==0x02014b50) invalid();
      const flags=zip.readUInt16LE(p+8),method=zip.readUInt16LE(p+10),crc=zip.readUInt32LE(p+16);
      const packed=zip.readUInt32LE(p+20),size=zip.readUInt32LE(p+24),local=zip.readUInt32LE(p+42);
      const nameEnd=p+46+zip.readUInt16LE(p+28),extraEnd=nameEnd+zip.readUInt16LE(p+30);
      const name=zip.toString('utf8',p+46,nameEnd);
      total+=size;
      if(total>limit || flags & ~0x80e || ![0,8].includes(method) || zip.readUInt16LE(p+34)!==0 ||
        !name || /[\\:\x00-\x1f]/.test(name) || name.startsWith('/') || name.split('/').includes('..')) invalid();
      extras(zip.subarray(nameEnd,extraEnd));
      p=extraEnd+zip.readUInt16LE(p+32);
      if(p>end || zip.readUInt32LE(local)!==0x04034b50 || zip.readUInt16LE(local+6)!==flags || zip.readUInt16LE(local+8)!==method) invalid();
      const localNameEnd=local+30+zip.readUInt16LE(local+26),start=localNameEnd+zip.readUInt16LE(local+28);
      if(start+packed>central || zip.toString('utf8',local+30,localNameEnd)!==name || (method===0 && packed!==size)) invalid();
      if(!(flags&8) && (zip.readUInt32LE(local+14)!==crc || zip.readUInt32LE(local+18)!==packed || zip.readUInt32LE(local+22)!==size)) invalid();
      extras(zip.subarray(localNameEnd,start));
      if(!name.endsWith('/') && (!chosen || name===filename || name.split('/').at(-1)===filename)) {
        chosen={name,method,bytes:zip.subarray(start,start+packed),size,crc};
      }
    }
    if(p!==end || !chosen) invalid();
    const data=chosen.method===0 ? chosen.bytes : inflateRawSync(chosen.bytes,{maxOutputLength:Math.max(1,chosen.size)});
    if(data.length!==chosen.size || crc32(data)!==chosen.crc) invalid();
    return {data,name:chosen.name.split('/').at(-1)!};
  } catch { return invalid(); }
}
