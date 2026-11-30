import {node} from './problem.js';

export async function mealJpeg(file) {
  const image=await createImageBitmap(file);
  try {
    const scale=Math.min(1,1024/Math.max(image.width,image.height)), canvas=node('canvas');
    canvas.width=Math.max(1,Math.round(image.width*scale));
    canvas.height=Math.max(1,Math.round(image.height*scale));
    canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
    const jpeg=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.85));
    if(!jpeg || jpeg.size>5242880)throw Error();
    return jpeg;
  } finally {image.close();}
}
let loading;
function loadReader() {
  if(!loading) loading=new Promise((resolve,reject)=>{
    const script=node('script');
    script.src='/vendor/zxing-library-0.21.3/index.min.js';
    script.onload=()=>resolve(window.ZXing);
    script.onerror=()=>{loading=null;script.remove();reject(Error());};
    document.head.append(script);
  });
  return loading;
}
export function scanner(video,onCode,onError) {
  let stopped=false,stream,reader,timer;
  function stop(){
    stopped=true;clearTimeout(timer);reader?.reset();
    stream?.getTracks().forEach(track=>track.stop());video.srcObject=null;video.hidden=true;
  }
  async function start(){
    let detector;
    if(window.BarcodeDetector) {
      try {detector=new BarcodeDetector();} catch { /* Use the local decoder. */ }
    }
    if(!detector)reader=new (await loadReader()).BrowserMultiFormatReader();
    if(stopped)return;
    stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});
    if(stopped){stop();return;}
    video.hidden=false;
    const found=code=>{if(!stopped && /^(?:\d{8}|\d{12,14})$/.test(code)){stop();onCode(code);}};
    if(reader){
      await reader.decodeFromStream(stream,video,(result)=>{if(result)found(result.getText());});
      return;
    }
    video.srcObject=stream;await video.play();
    async function detect(){
      if(stopped)return;
      try {for(const result of await detector.detect(video))found(result.rawValue);}
      catch {if(!stopped){stop();onError();}}
      if(!stopped)timer=setTimeout(detect,180);
    }
    await detect();
  }
  start().catch(()=>{if(!stopped){stop();onError();}});
  return stop;
}
