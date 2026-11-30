import { node } from './problem.js';
import { taipeiDay } from './audit.js';

const today = () => taipeiDay.format(new Date());
const shift = (day,n) => new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const weekday = day => new Date(day+'T00:00:00Z').getUTCDay();
const sunday = day => shift(day,-weekday(day));
const editable = day => day >= today() && day <= shift(sunday(today()),13);
const weekdays = [...'日一二三四五六'];
const fmt = seconds => [Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':');
const item = ({exerciseId,reminderEnabled,reminderTime})=>({exerciseId,reminderEnabled,reminderTime});
function button(label,fn) {
  const b=node('button',label,'button'); b.type='button'; b.onclick=fn; return b;
}
function svg(tag,attrs) {
  const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [key,value] of Object.entries(attrs))el.setAttribute(key,String(value));
  return el;
}
function icon(path) {
  const el=svg('svg',{class:'icon',viewBox:'0 0 24 24','aria-hidden':true});
  el.append(svg('path',{d:path}));return el;
}
function iconButton(label,path,click) {
  const el=button('',click);
  el.classList.add('ex-icon');el.setAttribute('aria-label',label);el.append(icon(path));
  return el;
}
const prev='m15 5-7 7 7 7',next='m9 5 7 7-7 7';
export function calendarCells(month) {
  const first=month+'-01';
  const start=sunday(first);
  return Array.from({length:42},(_,i)=>shift(start,i));
}
function stamp(percent,large=false) {
  const ratio=Math.min(100,Math.max(0,percent))/100;
  const el=svg('svg',{viewBox:'0 0 100 100',class:'ex-stamp'+(large?' large':'')+(ratio===1?' full':''),'aria-hidden':true});
  const radius=42;
  for(const r of [46,radius])el.append(svg('circle',{cx:50,cy:50,r,fill:'none',stroke:'currentColor','stroke-width':3,opacity:ratio===1?1:0.55}));
  const ink={class:'ex-ink',fill:'currentColor'};
  if(ratio===1)el.append(svg('circle',{...ink,cx:50,cy:50,r:radius}));
  else if(ratio>0){
    // The horizontal chord and lower arc form the ink itself at either display size.
    const offset=radius*(1-2*ratio), y=50+offset;
    const halfWidth=Math.sqrt(radius*radius-offset*offset);
    el.append(svg('path',{...ink,d:`M ${50+halfWidth} ${y} A ${radius} ${radius} 0 ${ratio>0.5?1:0} 1 ${50-halfWidth} ${y} Z`}));
  }
  if(large){
    const label=svg('text',{'text-anchor':'middle'});
    for(const [word,y] of [['運動',46],['好寶寶',68]]){
      const line=svg('tspan',{x:50,y});
      line.textContent=word;label.append(line);
    }
    el.append(label);
  }
  return el;
}
function link(label,url) {const a=node('a',label,'button'); a.href=url; return a;}
function labeled(label,input) {const l=node('label',label); l.append(input); return l;}
function tutorial(value) {
  try {
    const u=new URL(value);
    if (u.protocol!=='https:' || u.username || u.password || u.port) return;
    const id=u.hostname==='youtu.be' ? u.pathname.slice(1) :
      ['youtube.com','www.youtube.com','m.youtube.com'].includes(u.hostname) ?
        (u.pathname==='/watch' ? u.searchParams.get('v') : u.pathname.match(/^\/shorts\/([\w-]{11})$/)?.[1]) : null;
    if (id && /^[\w-]{11}$/.test(id)) return 'https://www.youtube.com/watch?v='+id;
  } catch {}
}
export async function readTodayPlan(api) {
  return api('/api/read/exercise.plan?'+new URLSearchParams({date:today()}));
}
export function setup({$,api,action,command,undoAction,workoutFinished}) {
  const work=$('exercise-work'), state=$('exercise-state'), sheet=$('exercise-sheet'), fields=$('exercise-fields');
  const readEC=(name,query={})=>api('/api/read/exercise.'+name+'?'+new URLSearchParams(query));
  let library=[], session, stream, timer, snapshotTimer, generation=0, facing='user', sound;
  let month=today().slice(0,7), selectedDate=today(), planningDate, lastEdit;
  function modal(title,...children) {
    $('exercise-footer').hidden=true;
    sheet.classList.toggle('ex-planning',['每週規劃','修改動作','新增動作','套用到其他天','複製本週到下週'].includes(title));
    $('exercise-heading').textContent=title; fields.replaceChildren(...children);
    sheet.querySelector('.problem').hidden=true;
    if (!sheet.open) sheet.showModal();
  }
  $('exercise-new').onclick=()=>planning(today());
  $('exercise-close').onclick=()=>sheet.close();
  function stopCamera() {
    if(session?.live!=null){session.elapsed+=performance.now()-session.live;session.live=null;}
    generation++;
    clearInterval(timer); clearTimeout(snapshotTimer);
    stream?.getTracks().forEach(t=>t.stop()); stream=null;
  }
  function leave() {stopCamera(); if (!session?.photo || session.success) session=null;}
  window.addEventListener('hashchange',()=>{if (location.hash!=='#exercise') leave();});
  window.addEventListener('pagehide',leave);
  document.addEventListener('visibilitychange',()=>{if(document.hidden){stopCamera();}else if(session && !session.ended && location.hash==='#exercise')camera();});
  async function read() {
    if (session) return {working:true};
    try {
      if (!(await api('/api/exercise/connection')).connected) return {disconnected:true};
      const [list,plan,calendar]=await Promise.all([readEC('library'),readTodayPlan(api),readEC('calendar',{month})]);
      return {list,plan,calendar};
    } catch {return {failed:true};}
  }
  async function refresh() {render(await read());}
  function render(data) {
    if (!data){stopCamera();session=null;}
    if (session && data?.working) {if (!work.querySelector('.ex-workout')) workoutScreen();return;}
    if (session || sheet.open || (data?.calendar && data.calendar.month!==month)) return;
    $('exercise-new').hidden=!data?.list;
    work.replaceChildren();
    state.textContent=!data?'運動模組已停用。':data.disconnected?'連接運動紀錄服務後，即可查看今天的動作。':data.failed?'無法讀取運動紀錄服務。':'';
    if (!data) return;
    if (data.disconnected) {work.append(link('前往設定','#connections'));return;}
    if (data.failed) {work.append(button('重試',refresh));return;}
    if (session || !data.list) return;
    library=data.list;
    const extras=library.filter(x=>!data.plan.items.some(p=>p.exerciseId===x.id));
    const extraButton=button('新增臨時運動',()=>{
      const choices=extras.map(x=>button(x.name,()=>{sheet.close();start(x);}));
      modal('新增臨時運動',...(choices.length?choices:[node('p','目前沒有其他可選動作。')]));
    });
    extraButton.classList.add('ex-text');
    const catalog=button('動作庫',()=>{
      const rows=library.map(x=>{
        const row=node('section');
        row.append(node('h3',x.name),node('p',x.description));
        const url=tutorial(x.youtubeUrl);
        if(url)row.append(link('YouTube 教學',url));
        return row;
      });
      modal('動作庫',...rows);
    });
    catalog.classList.add('ex-library');catalog.append(icon(next));
    const heading=node('header',undefined,'month-bar');
    const move=n=>{const d=new Date(month+'-01T00:00:00Z');d.setUTCMonth(d.getUTCMonth()+n);selectedDate=d.toISOString().slice(0,10);month=selectedDate.slice(0,7);refresh();};
    const jump=button('今天',()=>{selectedDate=today();month=selectedDate.slice(0,7);refresh();});
    jump.classList.add('month-today');
    heading.append(node('h2',month.replace('-',' 年 ')+' 月'),jump,iconButton('上個月',prev,()=>move(-1)),iconButton('下個月',next,()=>move(1)));

    const grid=node('div',undefined,'ex-calendar month-grid');
    weekdays.forEach(w=>grid.append(node('span',w)));
    const records=new Map(data.calendar.days.map(day=>[day.date,day]));
    for(const date of calendarCells(month)){
      const outside=date.slice(0,7)!==month;
      const day=records.get(date) ?? {date,completed:0,planned:0,percentage:0,planItems:[],workouts:[]};
      const b=button('',()=>{
        selectedDate=date;
        if(outside){month=date.slice(0,7);refresh();return;}
        grid.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed','false');
        b.setAttribute('aria-pressed','true');
        detail(day,date===today()?data.plan.items:null);
      });
      b.append(node('span',String(Number(date.slice(-2))),'month-number'));
      b.classList.toggle('month-outside',outside);
      b.setAttribute('aria-pressed',String(date===selectedDate));
      b.setAttribute('aria-label',outside ? date : date+'，完成 '+day.completed+' / '+day.planned);
      if(date===today())b.setAttribute('aria-current','date');
      if(day.planned>0)b.append(node('span',day.completed+'/'+day.planned,'month-chip'));
      grid.append(b);
    }
    work.append(heading,grid,extraButton,catalog);
  }
  function startPlan(row){
    start(library.find(x=>x.id===row.exerciseId) ?? {id:row.exerciseId,name:row.exerciseName});
  }
  function detail(day,todayItems){
    const first=todayItems?.find(row=>!row.completed);
    const rows=(todayItems ?? day.planItems).map(row=>{
      const completed=row.completed ?? day.workouts.some(x=>x.exerciseId===row.exerciseId);
      const line=node('div',undefined,'ex-row'), summary=node('div'), meta=node('div',undefined,'ex-meta');
      meta.append(node('span',row.reminderEnabled && row.reminderTime?row.reminderTime+' 提醒':'不提醒'),
        node('span',completed?'✓ 已完成':'待完成'));
      summary.append(node('strong',row.exerciseName ?? library.find(x=>x.id===row.exerciseId)?.name ?? row.exerciseId),meta);
      line.append(summary);
      if(todayItems){
        const begin=button(completed?'再做一次':'開始',()=>{sheet.close();startPlan(row);});
        if(row===first)begin.classList.add('primary');
        line.append(begin);
      }
      return line;
    });
    for(const log of day.workouts){const row=node('div',log.exerciseName+' · '+fmt(log.durationSeconds)); const img=node('img');img.alt=log.exerciseName+'打卡照片';img.width=96;img.loading='lazy';img.src='/api/exercise/photo/'+encodeURIComponent(log.id);row.append(img);rows.push(row);}
    if(!rows.length)rows.push(node('p','這天沒有規劃或打卡。'));
    if(editable(day.date))rows.push(button('規劃這天',()=>planning(day.date)));
    const summary=node('div',undefined,'ex-day-summary');
    summary.append(stamp(day.percentage ?? 0,true));
    summary.append(node('strong','完成 '+day.completed+'/'+day.planned));const food=node('section');
    modal(day.date,summary,...rows,food);
    api('/api/read/food.day?date='+day.date).then(day=>{
      food.append(node('h3','飲食 · '+(day.average===null?'尚無評分':day.average+' 分')));
      for(const meal of day.meals)food.append(node('p',[meal.slot,meal.time,meal.items.map(i=>i.basis.name).join('、'),meal.assessment && meal.assessment.score.total+' 分'].filter(Boolean).join(' · ')));
      if(!day.meals.length)food.append(node('p','這天沒有餐點。'));
    }).catch(error=>{if(!['action_disabled','not_found'].includes(error.code))food.textContent='無法讀取這天的飲食紀錄，請重新開啟日期。';});
  }
  async function planning(date){
    planningDate=date;
    modal('每週規劃',node('p','正在讀取規劃…'));
    try{
      const start=sunday(date), end=shift(sunday(today()),7);
      const dates=weekdays.map((_,i)=>shift(start,i));
      const week=await Promise.all(dates.map(date=>readEC('plan',{date})));
      if(planningDate!==date || !sheet.open)return;
      const plan=week[weekday(date)],days=node('div',undefined,'ex-week');
      const nav=node('header',undefined,'ex-period');
      const previous=iconButton('上週',prev,()=>planning(today())),following=iconButton('下週',next,()=>planning(shift(date,7)));
      previous.disabled=start!==end;following.disabled=start===end;
      nav.append(node('h3',start.slice(5)+' 至 '+dates[6].slice(5)),previous,following);
      for(const [i,d] of dates.entries()){
        const b=button('',()=>planning(d));
        b.append(node('span',weekdays[i]),node('strong',String(Number(d.slice(-2)))),node('small',week[i].items.length+' 項'));
        b.setAttribute('aria-pressed',String(d===date));b.classList.toggle('past',d<today());days.append(b);
      }
      const rows=[nav,days,node('h3',date)];
      for(const p of plan.items){
        const card=node('section',undefined,'ex-plan-card'), toolbar=node('div',undefined,'ex-tools');
        card.append(node('strong',p.exerciseName),node('span',p.reminderTime ?? '不提醒','ex-tag'));
        if(editable(date)){
          toolbar.append(button('編輯提醒',()=>editor(date,p,plan)));
          if(library.some(x=>x.id===p.exerciseId))toolbar.append(button('套用到其他天',()=>editor(date,p,plan,true)),button('移除',()=>change(date,item(p),null)));
          card.append(toolbar);
        }
        rows.push(card);
      }
      if(!plan.items.length)rows.push(node('p','這天沒有安排運動'));
      if(editable(date)){const add=button('新增動作',()=>editor(date,null,plan));add.classList.add('ex-add');rows.push(add);}
      if(lastEdit)rows.push(button('復原上次修改',()=>command(async()=>{
        await undoAction(lastEdit);lastEdit=null;await planning(date);
      })));
      modal('每週規劃',...rows);
      const footer=$('exercise-footer');footer.replaceChildren(button('複製本週到下週',copyWeek));footer.hidden=false;
    }catch{if(planningDate!==date || !sheet.open)return;modal('每週規劃',node('p','無法讀取規劃。'),button('重試',()=>planning(date)));}
  }
  async function save(date,before,after){
    const receipt=await action('exercise.edit',{date,before,after});
    lastEdit=receipt.id;
  }
  function change(date,before,after){command(async()=>{await save(date,before,after);await planning(date);});}
  function editor(date,old,plan,copy=false){
    const select=node('select');
    for(const x of library.filter(x=>x.id===old?.exerciseId || !plan.items.some(p=>p.exerciseId===x.id)))select.add(new Option(x.name,x.id));
    if(old && !library.some(x=>x.id===old.exerciseId)){
      select.replaceChildren(new Option(old.exerciseName+'（已停用）',old.exerciseId));select.disabled=true;
    }
    if(old)select.value=old.exerciseId;
    if(copy)select.disabled=true;
    const time=node('input');time.type='time';time.required=true;time.value=old?.reminderTime ?? plan.lastReminderTime ?? '19:00';
    const off=node('input');off.type='checkbox';off.checked=old ? !old.reminderEnabled : true;
    off.onchange=()=>{time.disabled=off.checked;};off.onchange();
    const targets=[];
    const group=node('fieldset');group.append(node('legend','套用日期'));
    for(let d=today();editable(d);d=shift(d,1)){const box=node('input');box.type='checkbox';box.value=d;box.checked=!copy && d===date;box.disabled=copy ? d===date : !!old;targets.push(box);group.append(labeled(d.slice(5),box));}
    const submit=button('儲存',()=>command(async()=>{
      if(!targets.some(t=>t.checked)){targets[0].setCustomValidity('請至少選擇一天。');targets[0].reportValidity();targets[0].setCustomValidity('');return;}
      const after={exerciseId:select.value,reminderEnabled:!off.checked,reminderTime:off.checked?null:time.value};
      if(!off.checked&&!time.reportValidity())return;
      for(const t of targets.filter(t=>t.checked)){await save(t.value,old && !copy?item(old):null,after);t.checked=false;t.disabled=true;}
      await planning(date);
    }));
    submit.disabled=!select.options.length;
    modal(copy?'套用到其他天':old?'修改動作':'新增動作',labeled('動作',select),labeled('不提醒',off),labeled('提醒時間',time),group,submit);
  }
  function copyWeek(){command(async()=>{
    const start=sunday(today()),changes=[];
    for(let i=0;i<7;i++){
      const date=shift(start,i+7), [source,target]=await Promise.all([readEC('plan',{date:shift(start,i)}),readEC('plan',{date})]);
      for(const p of source.items){
        const old=target.items.find(x=>x.exerciseId===p.exerciseId);
        if(!old&&!library.some(x=>x.id===p.exerciseId))continue;
        const check=node('input');check.type='checkbox';check.checked=!old;
        changes.push({date,before:old?item(old):null,after:item(p),check,label:labeled(date.slice(5)+' '+p.exerciseName+(old?'（取代下週提醒）':''),check)});
      }
    }
    modal('複製本週到下週',...changes.map(c=>c.label),button('套用',()=>command(async()=>{
      for(const c of changes.filter(c=>c.check.checked)){await save(c.date,c.before,c.after);c.check.checked=false;c.check.disabled=true;}
      await planning(shift(start,7));
    })));
  });}
  function start(exercise){
    session={exercise,id:crypto.randomUUID(),elapsed:0};
    try{sound??=new AudioContext();sound.resume().catch(()=>{});}catch{}
    workoutScreen();camera();
  }
  function workoutScreen(){
    const s=session;if(!s)return;
    work.replaceChildren();state.textContent='';
    const panel=node('div',undefined,'ex-workout');
    const back=button(s.success?'返回運動':'放棄並返回',()=>{
      if(s.busy || (!s.success && (s.startedAt || s.photo) && !confirm('放棄本次運動並返回？')))return;
      stopCamera();session=null;refresh();
    });
    back.classList.add('ex-text');back.prepend(icon(prev));
    panel.append(back,node('h2',s.exercise.name));
    if(s.success){
      panel.classList.add('ex-success');
      panel.append(s.preview,node('strong',fmt(s.duration)),node('p',s.message));
      work.append(panel);return;
    }
    const frame=node('div',undefined,'ex-frame'),video=node('video');
    video.muted=true;video.playsInline=true;video.autoplay=true;
    const clock=node('output',fmt(s.duration ?? Math.floor(s.elapsed/1000)));
    const message=node('p',s.message ?? '請將手機架好，確保全身入鏡','ex-guide');message.setAttribute('role','status');
    frame.append(s.ended && s.preview ? s.preview : video,message);
    if(!s.ended)frame.append(iconButton('切換鏡頭','M3 7h4l2-3h6l2 3h4v13H3z M8 13a4 4 0 0 1 7-2l1 1m0-3v3h-3m3 3a4 4 0 0 1-7 1',()=>{facing=facing==='user'?'environment':'user';camera();}));
    panel.append(frame,clock);
    s.video=video;s.clock=clock;s.messageNode=message;
    const retry=button('啟用鏡頭',camera);retry.hidden=true;s.cameraRetry=retry;panel.append(retry);
    if(s.exercise.trackReps){const reps=node('input');reps.type='number';reps.min='0';reps.step='1';reps.value=s.reps ?? '';reps.disabled=!!s.ended;reps.oninput=()=>{s.reps=reps.value;};panel.append(labeled('次數（選填）',reps));}
    const finishButton=button(s.ended?'重試':'結束運動',finish);finishButton.classList.add('primary','ex-finish');finishButton.disabled=!!s.busy;
    if(s.pending)panel.append(link('前往待核可','#approvals'));
    panel.append(finishButton);work.append(panel);
  }
  async function camera(){
    const s=session;if(!s||s.ended||document.hidden)return;
    stopCamera();s.cameraRetry.hidden=true;const serial=generation;
    try{
      const media=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:facing}}});
      if(serial!==generation || session!==s){media.getTracks().forEach(t=>t.stop());return;}
      s.video.addEventListener('playing',()=>{
        if(serial!==generation)return;
        s.startedAt??=new Date().toISOString();
        s.live=performance.now();
        s.messageNode.textContent='請將手機架好，確保全身入鏡';
        timer=setInterval(()=>{s.clock.textContent=fmt(Math.floor((s.elapsed+performance.now()-s.live)/1000));},250);
        if(!s.photo)snapshotTimer=setTimeout(async()=>{
          try{if(!document.hidden&&stream)await capture(s);}catch{/* Retry on finish when a video frame is available. */}
        },3000+Math.random()*27000);
      },{once:true});
      stream=media;s.video.srcObject=media;await s.video.play();
    }catch{if(serial===generation){stopCamera();s.cameraRetry.hidden=false;s.messageNode.textContent='無法啟用鏡頭。請在瀏覽器允許相機後，再按啟用鏡頭。';}}
  }
  function capture(s){
    if(s.photo)return Promise.resolve(s.photo);
    if(s.capturing)return s.capturing;
    if(!s.video.videoWidth || !stream || document.hidden)throw Error();
    const canvas=node('canvas'),scale=Math.min(1,1280/s.video.videoWidth);
    canvas.width=s.video.videoWidth*scale;canvas.height=s.video.videoHeight*scale;
    canvas.setAttribute('aria-label','本次打卡照片');s.preview=canvas;
    canvas.getContext('2d').drawImage(s.video,0,0,canvas.width,canvas.height);
    if(!matchMedia('(prefers-reduced-motion: reduce)').matches)s.video.animate([{filter:'brightness(0) invert(1)'},{filter:'none'}],120);
    if(sound?.state==='running'){const tone=sound.createOscillator(),gain=sound.createGain();tone.connect(gain).connect(sound.destination);gain.gain.setValueAtTime(.045,sound.currentTime);gain.gain.exponentialRampToValueAtTime(.001,sound.currentTime+.06);tone.start();tone.stop(sound.currentTime+.07);}
    s.capturing=new Promise((resolve,reject)=>canvas.toBlob(blob=>blob && blob.size<=5242880?resolve(s.photo=blob):reject(Error()),'image/jpeg',.82)).finally(()=>{s.capturing=null;});
    return s.capturing;
  }
  async function finish(){
    const s=session;if(!s||s.busy)return;s.busy=true;
    try{
      if(s.reps && (!Number.isSafeInteger(Number(s.reps))||Number(s.reps)<0)){s.messageNode.textContent='次數請輸入非負整數。';return;}
      if(!s.startedAt){s.messageNode.textContent='請先啟用鏡頭。';return;}
      if(!s.ended){await capture(s);stopCamera();s.duration=Math.floor(s.elapsed/1000);s.ended=true;}
      s.message='正在上傳…';workoutScreen();
      let receipt=s.pending && await api('/api/actions/'+s.pending);
      if(!receipt || !['pending','scheduled','executing','succeeded'].includes(receipt.state)){
        s.pending=null;
        const params=new URLSearchParams({id:s.id,exerciseId:s.exercise.id,startedAt:s.startedAt,durationSeconds:s.duration,...(s.reps && {reps:s.reps})});
        const reply=await fetch('/api/exercise/upload?'+params,{method:'POST',headers:{'content-type':'image/jpeg'},body:s.photo});
        if(!reply.ok)throw Error();receipt=await reply.json();
      }
      if(receipt.state==='succeeded' && receipt.result?.uploaded){s.success=true;workoutFinished();s.message=receipt.result.shared?'已上傳並分享到群組':'已上傳，等待分享到群組';return;}
      if(['pending','scheduled','executing'].includes(receipt.state)){s.pending=receipt.id;s.message='等待核可。照片已保留，核可後請按重試。';}
      else throw Error();
    }catch{s.message='打卡尚未完成。請確認相機與連線後重試。';}
    finally{s.busy=false;if(session===s && s.ended)workoutScreen();else if(session===s && s.message)s.messageNode.textContent=s.message;}
  }
  return {read,render,startPlan,reset(){stopCamera();session=null;work.replaceChildren();if(sheet.open)sheet.close();}};
}
