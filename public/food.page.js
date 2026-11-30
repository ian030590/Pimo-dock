import {mealJpeg,scanner} from './food-camera.page.js';
import { node } from './problem.js';
import { taipeiDay } from './audit.js';

const nutrients = [['kcal10','熱量（kcal）',10],['proteinMg','蛋白質（g）',1000],['fatMg','脂肪（g）',1000],['carbsMg','碳水化合物（g）',1000]];
const target = row => ({ id:row.id,updated:row.updated });
const macros = row => '蛋白質 ' + row.proteinMg/1000 + ' g · 脂肪 ' + row.fatMg/1000 + ' g · 碳水 ' + row.carbsMg/1000 + ' g';
const energy = row => row.kcal10/10 + ' kcal';

export function setup({ $, api, command, action, undoAction }) {
  const el = key => $('food-' + key);
  const dialog = el('sheet'), form = el('form'), fields = el('fields'), date = el('date');
  date.value = taipeiDay.format(new Date());
  let data, selected, baseline, submit, undoId;
  let days=7, stopScan;
  const submitButton=form.querySelector('button.primary');
  const slotNames=['早餐','午餐','晚餐','點心'];
  const clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  dialog.addEventListener('close',()=>{stopScan?.();stopScan=null;});
  const choices = new Map();
  const button = (label,click) => {
    const b = node('button',label,'button');
    b.type = 'button';
    b.onclick = click;
    return b;
  };
  function feedback(text,id) {
    undoId = id;
    el('feedback').hidden = false;
    el('feedback').firstElementChild.textContent = text;
    el('undo').hidden = !id;
    if (id) el('undo').focus();
  }
  function save(name,input) {
    command(async () => {
      form.inert = true;
      try {
        const receipt = await action('food.' + name,input);
        if (name.startsWith('meal.') && input.date) { selected = receipt.result.id; date.value = input.date; }
        if (dialog.open) dialog.close();
        feedback(name.endsWith('delete') ? '已刪除。' : '已儲存。',receipt.id);
      } finally { form.inert = false; }
    });
  }
  function field(label,key,type,value,props = {}) {
    const control = node(type === 'select' || type === 'textarea' ? type : 'input');
    if (control.tagName === 'INPUT') control.type = type;
    if (type === 'select') for (const [v,text] of props.options) control.add(new Option(text,v));
    const { options,...attrs } = props;
    Object.assign(control,{ name:key,value:value ?? '',...attrs });
    const wrapper = node('label',label);
    wrapper.append(control);
    fields.append(wrapper);
    return control;
  }
  const fingerprint = () => JSON.stringify([...new FormData(form)]);
  function sheet(title,build) {
    fields.oninput=null;
    submitButton.textContent="儲存";
    submitButton.hidden=false;
    fields.replaceChildren();
    dialog.querySelector('.problem').hidden = true;
    el('heading').textContent = title;
    submit = build();
    baseline = fingerprint();
    dialog.showModal();
    fields.querySelector('input,select')?.focus();
  }
  function discard() { if (baseline === fingerprint() || confirm('放棄目前編輯的內容？')) dialog.close(); }
  el('cancel').onclick = discard;
  dialog.oncancel = e => { e.preventDefault(); discard(); };
  form.onsubmit = e => { e.preventDefault(); submit(); };
  function basisFields(values,estimated) {
    const serving = field('營養標示每份克數','serving','number',values?.servingGrams ?? 100,{ required:true,min:1,max:100000 });
    const controls = nutrients.map(([key,label,scale]) => field(label,key,'number',values ? values[key]/scale : '',{
      required:true,min:0,max:1000000/scale,step:1/scale }));
    const guess = field('估算','estimated','checkbox','1',{ checked:values?.estimated ?? estimated });
    return { controls:[serving,...controls,guess], values:() => ({
      servingGrams:Number(serving.value),estimated:guess.checked,
      ...Object.fromEntries(nutrients.map(([key,,scale],i) => [key,Math.round(Number(controls[i].value)*scale)]))
    }) };
  }
  function foodEditor(food) {
    sheet(food ? '編輯食物' : '新增食物',() => {
      const name = field('食物名稱','name','text',food?.name,{ required:true,maxLength:160 });
      const basis = basisFields(food,false);
      return () => save(food ? 'edit' : 'create',{ ...(food && target(food)),name:name.value,...basis.values() });
    });
  }
  function itemFields(old) {
    // Keep the recorded basis when editing the portion of a historical item.
    const initial = old?.basis.name ?? '';
    const name = field('食物名稱','foodName','text',initial,{ required:true,maxLength:200 });
    name.setAttribute('list','food-options');
    const grams = field('食用克數','grams','number',old?.grams ?? 100,{ required:true,min:1,max:100000 });
    const basis = basisFields(old?.basis,true);
    const fromLibrary = () => choices.get(name.value);
    function mode() {
      const hide = old && name.value === initial ? !!old.foodId : !!fromLibrary();
      for (const control of basis.controls) control.disabled = control.parentElement.hidden = hide;
    }
    name.oninput = mode;
    mode();
    return () => {
      const weight = { grams:Number(grams.value) };
      if (old && name.value === initial) return old.foodId ? weight : { name:initial,...weight,...basis.values() };
      const food = fromLibrary();
      return food ? { foodId:food.id,...weight } : { name:name.value,...weight,...basis.values() };
    };
  }
  function mealEditor(m) {
    sheet(m ? '編輯餐次' : '記錄飲食',() => {
      const day = field('日期','date','date',m?.date ?? date.value,{ required:true });
      const slots = ['早餐','午餐','晚餐','點心'];
      const slot = field('餐次','slot','select',m?.slot ?? slots[0],{ options:slots.map(v => [v,v]) });
      const time = field('時間（選填）','time','time',m?.time);
      const note = field('備註（選填）','note','textarea',m?.note,{ maxLength:4000 });
      let template, item;
      if (!m) {
        if (data.templates.length) template = field('餐點來源','template','select','',{ options:[
          ['','自行輸入'],...data.templates.map(t => [t.id,t.name])
        ] });
        const first = fields.children.length;
        item = itemFields();
        if (template) {
          const ingredients = node('fieldset');
          ingredients.append(node('legend','食材'),...[...fields.children].slice(first));
          fields.append(ingredients);
          template.onchange = () => { ingredients.hidden = ingredients.disabled = !!template.value; };
        }
      }
      return () => save(m ? 'meal.edit' : 'meal.create',{ ...(m ? target(m) : template?.value ? { templateId:template.value } : { items:[item()] }),
        date:day.value,slot:slot.value,time:time.value || null,note:note.value });
    });
  }
  function itemEditor(m,old) {
    sheet(old ? '編輯食材' : '加入食材',() => {
      const item = itemFields(old);
      return () => save(old ? 'item.edit' : 'item.add',{ ...target(m),...(old && { itemId:old.id }),item:item() });
    });
  }
  function templateEditor(m,add) {
    sheet(add ? '加入常吃餐點' : '存為常吃餐點',() => {
      const control = add ? field('常吃餐點','template','select',data.templates[0].id,{ options:data.templates.map(t => [t.id,t.name]) }) :
        field('餐點名稱','name','text','',{ required:true,maxLength:160 });
      return () => save(add ? 'template.add' : 'template.save',{ ...target(m),[add ? 'templateId' : 'name']:control.value });
    });
  }
  function meals() {
    const m = data.day.meals.find(m => m.id === selected) ?? data.day.meals[0];
    selected = m?.id;
    const list = el('meals'), detail = el('detail');
    list.replaceChildren(...data.day.meals.map(row => {
      const b = button([row.slot,row.time,row.assessment ? row.assessment.score.total+' 分' : '尚無評分'].filter(Boolean).join(' · '),() => {
        selected = row.id; meals(); list.querySelector('[aria-pressed="true"]').focus();
      });
      b.setAttribute('aria-pressed',String(row.id === selected));
      if(row.assessment){
        const img=node('img');img.src='/api/food/photo/'+row.id;img.alt='';img.width=64;img.height=64;img.loading='lazy';b.prepend(img);
        if(row.id===selected){
          const {balance,portion,timing}=row.assessment.score;
          b.append(node('small','均衡 '+balance+'/60 · 份量 '+portion+'/25 · 時間 '+timing+'/15'));
        }
      }
      return b;
    }));
    detail.replaceChildren();
    detail.closest('details').hidden = !m;
    if (!m) { list.textContent = '當日尚無飲食紀錄。'; return; }
    detail.append(node('h2',m.slot + '明細'),node('p',macros(m.totals)));
    if (m.note) detail.append(node('p',m.note));
    for (const i of m.items) {
      const line = node('article');
      line.append(node('strong',i.basis.name + (i.basis.estimated ? '（估算）' : '')),node('p',i.grams + ' g · ' + energy(i)),
        button('編輯食材',() => itemEditor(m,i)), button('刪除食材',() => save('item.delete',{ ...target(m),itemId:i.id })));
      detail.append(line);
    }
    detail.append(button('加入食材',() => itemEditor(m)),button('編輯餐次',() => mealEditor(m)),button('刪除餐次',() => save('meal.delete',target(m))));
    if (m.items.length) detail.append(button('存為常吃餐點',() => templateEditor(m,false)));
    if (data.templates.length) detail.append(button('加入常吃餐點',() => templateEditor(m,true)));
  }
  function library() {
    const rows = data.foods.filter(f => f.name.toLowerCase().includes(el('search').value.trim().toLowerCase()));
    el('library').replaceChildren(...rows.map(f => {
      const row = node('div');
      row.append(node('p',f.name + (f.source==='openfoodfacts'?' · Open Food Facts':'') + (f.estimated ? '（估算）' : '') + ' · ' + energy(f) + '／' + f.servingGrams + ' g'),
        button('編輯食物',() => foodEditor(f)),button('刪除食物',() => save('delete',target(f))));
      return row;
    }));
    if (!rows.length) el('library').textContent = data.foods.length ? '找不到符合的食物。' : '食物庫尚無資料。';
  }
  el('search').oninput = library;
  el('new').onclick=()=>sheet('餐點照片',()=>{
    if(!data.connection.connected){
      const link=node('a','設定辨識金鑰','button');
      link.href='#connections';link.onclick=()=>dialog.close();fields.append(link);submitButton.hidden=true;
      return ()=>{};
    }
    if(!data.connection.enabled){
      submitButton.textContent='申請照片辨識授權';
      return ()=>command(async()=>{
        await api('/api/actions',{name:'system.grant.enable',input:data.connection.grant});
        dialog.close();location.hash='#approvals';
      });
    }
    let requestId=crypto.randomUUID();
    fields.oninput=()=>{requestId=crypto.randomUUID();};
    submitButton.textContent='辨識';
    const photo=field('餐點照片','photo','file','',{accept:'image/*',required:true});
    photo.setAttribute('capture','environment');
    const day=field('日期','date','date',date.value,{required:true});
    const time=field('用餐時間','time','time',clock.format(new Date()),{required:true});
    const hour=Number(time.value.slice(0,2));
    const slot=field('餐次','slot','select',hour<11?'早餐':hour<15?'午餐':hour<17 || hour>=21?'點心':'晚餐',{options:slotNames.map(s=>[s,s])});
    return ()=>command(async()=>{
      form.inert=true;submitButton.textContent='辨識中…';
      try {
        let jpeg;
        try { jpeg=await mealJpeg(photo.files[0]); }
        catch {throw {what:'無法讀取餐點照片。',impact:'照片尚未送出。',fix:'請重新拍攝或選取 JPEG 照片。'};}
        const params=new URLSearchParams({date:day.value,slot:slot.value,time:time.value});
        const receipt=await api(new Request('/api/food/recognize?'+params,{method:'POST',headers:{'content-type':'image/jpeg','idempotency-key':requestId},body:jpeg}));
        selected=receipt.result.id;date.value=day.value;dialog.close();feedback('已記錄餐點。');
      } catch(error){if(error.httpStatus)requestId=crypto.randomUUID();throw error;}
      finally {form.inert=false;submitButton.textContent='辨識';}
    });
  });
  function barcodeSheet(){
    sheet('商品條碼',()=>{
      submitButton.textContent='查詢';
      const code=field('條碼號碼','barcode','text','',{inputMode:'numeric',pattern:'[0-9]{8}|[0-9]{12,14}',required:true});
      const video=node('video');video.muted=true;video.playsInline=true;video.hidden=true;
      const status=node('p');status.setAttribute('role','status');
      fields.append(button('使用相機掃描',()=>{
        stopScan?.();status.textContent='正在掃描…';
        stopScan=scanner(video,value=>{code.value=value;status.textContent='已讀取條碼。';code.focus();},
          ()=>{status.textContent='相機無法掃描，請輸入包裝上的條碼號碼。';code.focus();});
      }),video,status);
      return ()=>command(async()=>{
        stopScan?.();
        const receipt=await action('food.barcode',{barcode:code.value});
        feedback('已儲存商品。',receipt.id);dialog.close();
        sheet(receipt.result.name,()=>{
          const portion=field(receipt.result.portionGrams?'食用克數（一份 '+receipt.result.portionGrams+' g）':'食用克數','grams','number',receipt.result.portionGrams ?? 100,{min:1,max:100000,required:true});
          const dest=field('加入餐次','meal','select',selected ?? '',{options:[...data.day.meals.map(m=>[m.id,[m.slot,m.time].filter(Boolean).join(' ')]),...slotNames.map(s=>[s,'新增'+s])]});
          if(!dest.value)dest.selectedIndex=0;
          return ()=>{
            const item={foodId:receipt.result.id,grams:Number(portion.value)}, m=data.day.meals.find(m=>m.id===dest.value);
            if(m)save('item.add',{...target(m),item});
            else save('meal.create',{date:date.value,slot:dest.value,time:clock.format(new Date()),items:[item]});
          };
        });
      });
    });
  }
  el('barcode').onclick=barcodeSheet;
  el('manual').onclick=()=>mealEditor();
  for(const [key,count] of [['seven',7],['month',30]])el(key).onclick=()=>command(async()=>{days=count;});
  function trend(rows){
    const box=el('chart'), svg=box.querySelector('svg'), empty=box.querySelector('p');
    svg.replaceChildren();svg.toggleAttribute('hidden',!rows.length);empty.hidden=!!rows.length;
    for(const [key,count] of [['seven',7],['month',30]])el(key).setAttribute('aria-pressed',String(days===count));
    if(!rows.length){empty.textContent='這段期間尚無評分。';return;}
    const svgTag=name=>document.createElementNS(svg.namespaceURI,name);
    function label(x,y,text,anchor='start'){
      const mark=svgTag('text');mark.setAttribute('x',x);mark.setAttribute('y',y);mark.setAttribute('text-anchor',anchor);mark.textContent=text;svg.append(mark);
    }
    label(0,11,'100');label(0,80,'0');
    label(26,98,new Date(Date.parse(data.day.date)-(days-1)*86400000).toISOString().slice(5,10));
    label(316,98,data.day.date.slice(5),'end');
    svg.setAttribute('aria-label',rows.map(r=>r.date+' '+r.average+' 分').join('，'));
    const points=rows.map(r=>[26+288*(1-(Date.parse(data.day.date)-Date.parse(r.date))/86400000/(days-1)),80-72*r.average/100]);
    const line=svgTag('polyline');line.setAttribute('points',points.map(p=>p.join(',')).join(' '));svg.append(line);
    for(const [x,y] of points){const dot=svgTag('circle');dot.setAttribute('cx',x);dot.setAttribute('cy',y);dot.setAttribute('r',3);svg.append(dot);}

  }
  el('create').onclick = () => foodEditor();
  el('target').onclick = () => sheet('每日熱量目標',() => {
    const { kcal10,updated } = data.day.target;
    const goal = field('每日熱量（kcal）','target','number',kcal10 == null ? data.day.defaultKcal : kcal10/10,{ min:0.1,max:100000,step:0.1 });
    return () => save('target',{ updated,kcal10:goal.value ? Math.round(Number(goal.value)*10) : null });
  });
  date.onchange = () => { if (date.validity.valid) command(async () => {}); };
  el('undo').onclick = () => command(async () => { await undoAction(undoId); feedback('已復原。'); el('new').focus(); });
  el('export').onclick = () => command(async () => {
    const { csv } = await api('/api/read/food.export');
    const link = node('a');
    link.href = URL.createObjectURL(new Blob(['\uFEFF',csv],{ type:'text/csv;charset=utf-8' }));
    link.download = '飲食.csv'; link.click();
    setTimeout(() => URL.revokeObjectURL(link.href),1000);
  });
  return {
    async read() {
      const query = '?date=' + (date.value || taipeiDay.format(new Date()));
      const [day,week,foods,templates,connection] = await Promise.all([...['day'+query,'trend'+query+'&days='+days,'search','templates'].map(s => api('/api/read/food.' + s)),api('/api/food/connection')]);
      return { day,week,days,foods,templates,connection };
    },
    render(next) {
      el('new').disabled=!next;
      el('state').hidden = !!next;
      el('work').hidden = !next;
      if (!next) {
        el('state').textContent = '飲食模組已停用。';
        if (dialog.open) dialog.close();
        data = null; return;
      }
      if (data && JSON.stringify(data) === JSON.stringify(next)) return;
      data = next;
      el('score').textContent=data.day.average===null?'—':data.day.average+' 分';
      trend(data.week);
      choices.clear();
      const options = data.foods.map(f => {
        let label = f.name;
        for (let i=2; choices.has(label); i++) label = f.name + '（' + i + '）';
        choices.set(label,f); return new Option(label,label);
      });
      el('options').replaceChildren(...options);
      library(); meals();
      el('templates').replaceChildren(...data.templates.map(t => {
        const row = node('p',t.name + ' · ' + t.items.map(i => i.basis.name).join('、') + ' ');
        row.append(button('刪除常吃餐點',() => save('template.delete',target(t))));
        return row;
      }));
      if (!data.templates.length) el('templates').textContent = '尚無常吃餐點。';
    }
  };
}
