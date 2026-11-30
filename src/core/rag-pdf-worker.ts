import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

process.once('message',async bytes=>{
  try {
    if(!(bytes instanceof Uint8Array)) throw Error();
    const root=dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
    const options={data:Uint8Array.from(bytes),isEvalSupported:false,useSystemFonts:false,cMapUrl:join(root,'cmaps')+sep,
      cMapPacked:true,standardFontDataUrl:join(root,'standard_fonts')+sep,verbosity:0};
    const task=getDocument(options);
    const pages:string[]=[];
    try {
      const doc=await task.promise;
      let left=8_000_000;
      for(let i=1;i<=Math.min(doc.numPages,1500) && left>0;i++) {
        const page=await doc.getPage(i);
        let text='';
        const reader=page.streamTextContent().getReader();
        try {
          while(text.length<left) {
            const {done,value}=await reader.read();
            if(done) break;
            for(const item of value.items) if('str' in item) {
              text+=(item.str+(item.hasEOL?'\n':'')).slice(0,left-text.length);
            }
          }
        } finally { await reader.cancel(); page.cleanup(); }
        pages.push(text); left-=text.length;
      }
    } finally { await task.destroy(); }
    process.send!(pages,()=>process.disconnect!());
  } catch { process.exitCode=1; process.disconnect!(); }
});
