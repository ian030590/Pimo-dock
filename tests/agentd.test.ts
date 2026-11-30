import test from 'node:test'
import assert from 'node:assert/strict'
import { statSync, existsSync, mkdtempSync, mkdirSync, realpathSync, symlinkSync, rmSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Socket, createConnection } from 'node:net'
import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { Bridge } from '../agentd/agentd.ts'
import { hook, stateDir } from '../agentd/hook.ts'
import { Tmux } from '../agentd/tmux.ts'
import { parseLine, Tail } from '../agentd/transcript.ts'

function setup(t: import('node:test').TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'pimo-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const calls:string[][]=[]
  const requests:any[]=[]
  const chat='abcd1234-test'
  const bridge=new Bridge(dir,new Tmux(async(args,input)=>{
    calls.push(input===undefined ? args : [...args,input])
    return ''
  }),async(path,body)=>{requests.push([path,body]); return [{id:'c1',type:'interrupt',chat,payload:{}}]},dir)
  return {dir,calls,requests,chat,bridge}
}

test('launch matrix, literal paste, keys, acknowledgement and death',async t=>{
  const {bridge,calls,requests,chat}=setup(t)
  for (const kind of ['claude','codex']) for (const mode of ['auto','edits','ask','plan'] as const) {
    delete bridge.data.chats[chat]
    await bridge.command({chat,type:'start',payload:{kind,mode,cwd:'~',text:'-literal ; text'}})
    assert.deepEqual(calls.at(-1),['set-option','-w','-t','=pimo-abcd1234:','remain-on-exit','on'])
    const argv=calls.at(-2)!
    assert.deepEqual(argv.slice(0,13),['new-session','-d','-s','pimo-abcd1234','-c',realpathSync(bridge.home),'-x','80','-y','40','-e','PIMO_CHAT_ID='+chat,'-e'])
    assert.equal(argv.at(-1),'-literal ; text')
    if (kind==='claude') {
      assert.equal(argv.at(-3),{auto:'auto',edits:'acceptEdits',ask:'default',plan:'plan'}[mode])
      const settings=JSON.parse(argv[argv.indexOf('--settings')+1])
      assert.deepEqual(settings.permissions,{allow:['Read(/'+join(stateDir,'images')+'/**)']})
      assert.equal(settings.hooks.PreToolUse[0].matcher,'AskUserQuestion')
    } else {
      assert.equal(argv[argv.indexOf('--sandbox')+1],mode==='auto'||mode==='edits'?'workspace-write':'read-only')
      assert.equal(argv[argv.indexOf('--ask-for-approval')+1],mode==='plan'?'never':'on-request')
      assert.equal(argv.slice(argv.indexOf('codex')).filter(x=>x==='-c').length,4)
    }
  }
  await bridge.command({chat,type:'send',payload:{text:'$(literal)'}})
  assert.equal(calls.at(-3)?.at(-1),'$(literal)')
  assert.deepEqual(calls.at(-2),['paste-buffer','-p','-d','-b','pimo-abcd1234','-t','=pimo-abcd1234:'])
  assert.deepEqual(calls.at(-1),['send-keys','-t','=pimo-abcd1234:','Enter'])
  await bridge.tmux.screen('pimo-abcd1234')
  await bridge.tmux.dead('pimo-abcd1234')
  await bridge.tmux.identity('pimo-abcd1234')
  assert.deepEqual(calls.slice(-3),[
    ['capture-pane','-p','-J','-S','-200','-t','=pimo-abcd1234:'],
    ['display-message','-p','-t','=pimo-abcd1234:','#{pane_dead}'],
    ['show-environment','-t','=pimo-abcd1234'],
  ])
  await assert.rejects(bridge.command({chat,type:'keys',payload:{keys:[';']}}))
  await bridge.poll()
  assert.equal(calls.at(-1)?.at(-1),'Escape')
  assert.deepEqual(requests.at(-1),['commands/c1/ack',{ok:true}])
  await bridge.screensTick()
  assert.equal(bridge.data.chats[chat].state,'ended')
  await bridge.flush()
  assert.equal(requests.at(-1)[1].items.at(-1).state,'ended')
})

test('reaper removes finished sessions and protects active and starting names',async t=>{
  const {bridge,chat,calls}=setup(t)
  const name='pimo-abcd1234'
  bridge.data.chats[chat]={name,kind:'claude',state:'ended'}
  const newer=chat+'-new'
  bridge.data.chats[newer]={name,kind:'claude',state:'idle'}
  bridge.tmux=new Tmux(async args=>{
    calls.push(args)
    return args[0]==='list-sessions' ? name : ''
  })
  await bridge.screensTick()
  bridge.data.chats[newer].state='failed'
  bridge.starting.add(newer)
  await bridge.screensTick()
  assert.ok(!calls.some(args=>args[0]==='kill-session'))
  bridge.starting.delete(newer)
  await bridge.screensTick()
  assert.deepEqual(calls.filter(args=>args[0]==='kill-session'),[['kill-session','-t','='+name]])
})

test('stop ends a missing session and propagates other tmux errors',async t=>{
  const {bridge,chat}=setup(t)
  const record=bridge.data.chats[chat]={name:'pimo-abcd1234',kind:'claude',state:'idle'}
  let error='permission denied'
  bridge.tmux=new Tmux(async()=>{throw Error(error)})
  const stop=()=>bridge.command({chat,type:'stop',payload:{}})
  await assert.rejects(stop(),/permission denied/)
  assert.equal(record.state,'idle')
  error="can't find session: pimo-abcd1234"
  await stop()
  assert.equal(record.state,'ended')
})

async function waitFor(fn:()=>boolean) {
  for (let i=0;i<100 && !fn();i++) await sleep(10)
  assert.ok(fn())
}
test('hook decisions, fallback and cancellation over Unix socket',async t=>{
  const {dir,bridge,chat}=setup(t)
  bridge.data.chats[chat]={name:'pimo-abcd1234',kind:'claude',state:'working'}
  const server=await bridge.listen()
  t.after(()=>server.close())
  const path=join(dir,'hook.sock')
  async function decision(tool:string,event:string,answer:any,tool_input:any={}) {
    const pending=hook('claude',event,chat,{tool_name:tool,tool_input,
      permission_suggestions:[{type:'addRules',destination:'localSettings'}]},path)
    await waitFor(()=>bridge.prompts.size===1)
    bridge.answer(chat,[...bridge.prompts.keys()][0],answer)
    return (await pending as any)?.hookSpecificOutput
  }
  for (const action of ['allow','allow_session','deny','terminal']) {
    const out=await decision('Read','PermissionRequest',{decision:action,message:'later'})
    if (action==='terminal') assert.equal(out,undefined)
    else {
      assert.equal(out.decision.behavior,action==='deny'?'deny':'allow')
      if (action==='allow_session') assert.deepEqual(out.decision.updatedPermissions,[{type:'addRules',destination:'session'}])
    }
  }
  const questions=[{question:'Color?',header:'Color',options:[{label:'Blue',description:''}],multiSelect:false}]
  const answers={'Color?':'Blue'}
  const q=await decision('AskUserQuestion','PreToolUse',{answers},{questions})
  assert.deepEqual(q,{hookEventName:'PreToolUse',permissionDecision:'allow',updatedInput:{questions,answers}})
  for (const action of ['approve_edits','approve_ask','revise']) {
    const out=await decision('ExitPlanMode','PermissionRequest',{decision:action,message:'later'},{plan:'Paint'})
    assert.deepEqual(out.decision,action==='revise'?{behavior:'deny',message:'later'}:{
      behavior:'allow',updatedInput:{plan:'Paint'},updatedPermissions:[{type:'setMode',mode:action==='approve_edits'?'acceptEdits':'default',destination:'session'}]})
  }
  const socket:Socket=createConnection(path)
  await once(socket,'connect')
  socket.write(JSON.stringify({agent:'claude',chat,event:'PermissionRequest',input:{tool_name:'Read'}})+'\n')
  await waitFor(()=>bridge.prompts.size===1)
  socket.destroy()
  await waitFor(()=>bridge.prompts.size===0)
  assert.equal(bridge.data.queue.at(-1)?.items[0].reason,'cancelled')
  bridge.data.chats[chat].kind='codex'
  assert.deepEqual(await hook('codex','Stop',chat,{},path),{})
})

test('Codex Stop fallback stdout',()=>{
  const r=spawnSync(process.execPath,['agentd/hook.ts','codex','Stop'],{input:'{}',env:{...process.env,PIMO_CHAT_ID:''}})
  assert.equal(r.status,0)
  assert.equal(r.stdout.toString(),'{}\n')
})
test('synthetic transcript records and split UTF-8 line',async t=>{
  const {dir}=setup(t)
  for (const kind of ['claude','codex'] as const) {
    const fixture=readFileSync(new URL('./fixtures/agentd/'+kind+'.jsonl',import.meta.url),'utf8')
    const items=fixture.trim().split('\n').flatMap((line,i)=>parseLine(kind,line,''+i))
    assert.deepEqual(items.map(x=>x.type),kind==='claude'?['message','message','tool']:['message','tool','message'])
    assert.deepEqual(items.filter(i=>i.type==='message').map(i=>i.text),kind==='claude'
      ? ['Count the paper boats.','Three boats.'] : ['Sort the buttons.','Blue goes first.'])
    assert.equal(items.find(i=>i.type==='tool')?.summary,kind==='claude'?'讀取 boats.txt':'執行 sort buttons.txt')
  }
  const path=join(dir,'tail')
  const bytes=Buffer.from('{"type":"user","message":{"role":"user","content":"紙"}}\n')
  const split=bytes.indexOf(Buffer.from('紙'))+1
  writeFileSync(path,bytes.subarray(0,split))
  const tail=new Tail()
  const items:any[]=[]
  const poll=()=>tail.poll(path,'claude',batch=>items.push(...batch))
  await poll()
  assert.equal(items.length,0)
  appendFileSync(path,bytes.subarray(split))
  await poll(); await poll()
  assert.equal(items.length,1)
  assert.equal(items[0].text,'紙')
})

test('durable ordered prompt delivery and disconnect recovery',async t=>{
  const {dir,bridge,chat}=setup(t)
  bridge.data.chats[chat]={name:'pimo-abcd1234',kind:'claude',state:'working'}
  const socket=new Socket()
  bridge.onHook({chat,agent:'claude',event:'PermissionRequest',input:{tool_name:'Write'}},socket)
  const id=[...bridge.prompts.keys()][0]
  bridge.request=async()=>{throw Error('offline')}
  await assert.rejects(bridge.flush())
  const batches:any[]=[]
  const restarted=new Bridge(dir,bridge.tmux,async(_path,body)=>batches.push(body))
  await restarted.flush()
  assert.deepEqual(batches[0].items.map((i:any)=>i.type),['prompt.open','prompt.closed'])
  assert.deepEqual(batches[0].items[1],{type:'prompt.closed',id,reason:'cancelled'})
  socket.removeAllListeners('close')
  socket.destroy()
})
test('Claude question fallback reuses answer, Codex permission omits session rules',t=>{
  const {bridge,chat}=setup(t)
  const record=bridge.data.chats[chat]={name:'pimo-abcd1234',kind:'claude' as 'claude'|'codex',state:'working'}
  let output:any
  const socket=new Socket()
  socket.end=((raw:string)=>{output=JSON.parse(raw).output; return socket}) as typeof socket.end
  const questions=[{question:'Shape?',header:'Shape',multiSelect:false,options:[{label:'Oval',description:''}]}]
  const input={tool_name:'AskUserQuestion',tool_input:{questions},tool_use_id:'example'}
  bridge.onHook({chat,agent:'claude',event:'PreToolUse',input},socket)
  const answers={'Shape?':'Oval'}
  bridge.answer(chat,[...bridge.prompts.keys()][0],{answers})
  bridge.onHook({chat,agent:'claude',event:'PermissionRequest',input},socket)
  assert.equal(bridge.prompts.size,0)
  assert.deepEqual(output.hookSpecificOutput.decision,{behavior:'allow',updatedInput:{questions,answers}})
  record.kind='codex'
  for (const decision of ['allow','deny']) {
    bridge.onHook({chat,agent:'codex',event:'PermissionRequest',input:{tool_name:'shell'}},socket)
    bridge.answer(chat,[...bridge.prompts.keys()][0],{decision,message:'reason'})
    assert.deepEqual(output.hookSpecificOutput.decision,decision==='allow'?{behavior:'allow'}:{behavior:'deny',message:'reason'})
  }
  socket.destroy()
})

test('screen changes close keyed attention and dead panes end the chat',async t=>{
  const {bridge,chat}=setup(t)
  const record=bridge.data.chats[chat]={name:'pimo-abcd1234',kind:'claude',state:'idle'}
  let dead=false, screen='one'
  bridge.tmux=new Tmux(async args=>{
    if (args[0]==='list-sessions') return record.name
    if (args[0]==='display-message') return dead?'1':'0'
    return args[0]==='capture-pane'?screen:''
  })
  await bridge.screensTick()
  const socket=new Socket()
  socket.end=(()=>socket) as typeof socket.end
  bridge.onHook({chat,agent:'claude',event:'Notification',input:{notification_type:'elicitation_dialog',message:'Choose'}},socket)
  await bridge.command({chat,type:'keys',payload:{keys:['y','Enter']}})
  const count=bridge.data.queue.length
  await bridge.screensTick()
  assert.equal(bridge.data.queue.length,count)
  screen='two'
  await bridge.screensTick()
  assert.equal(bridge.prompts.size,0)
  assert.equal(bridge.data.queue.at(-2)?.items[0].type,'prompt.closed')
  dead=true
  await bridge.screensTick()
  assert.equal(record.state,'ended')
  socket.destroy()
})

test('flush discards only HTTP 400 and preserves later batches for retry',async t=>{
  const {bridge,chat}=setup(t)
  const warning=t.mock.method(console,'warn',()=>{})
  bridge.emit(chat,{type:'message',text:'private content'})
  bridge.emit('other-chat',{type:'screen',text:'next'})
  const statuses=[400,503,200]
  bridge.request=async()=>{
    const status=statuses.shift()
    if (status!==200) throw Object.assign(Error('request failed'),{status})
  }
  await assert.rejects(bridge.flush())
  assert.deepEqual(bridge.data.queue.map(entry=>entry.chat),['other-chat'])
  assert.deepEqual(warning.mock.calls.map(call=>call.arguments),[['Bridge discarded an event batch rejected with HTTP 400']])
  await bridge.flush()
  assert.equal(bridge.data.queue.length,0)
})

test('Codex permission descriptions use the fallback and respect the server limit',t=>{
  const {bridge,chat}=setup(t)
  bridge.data.chats[chat]={name:'pimo-abcd1234',kind:'codex',state:'working'}
  const socket=new Socket()
  for (const description of [undefined,'top level',42]) {
    const input={tool_name:'shell',description,tool_input:{description:'x'.repeat(32001)}}
    bridge.onHook({chat,agent:'codex',event:'PermissionRequest',input},socket)
    const prompt=bridge.data.queue.at(-1)?.items[0].prompt as {data:{description?:string}}
    if (description===42) assert.ok(!Object.hasOwn(prompt.data,'description'))
    else assert.equal(prompt.data.description,description ?? 'x'.repeat(32000))
  }
  socket.removeAllListeners('close')
  socket.destroy()
})

test('start checks the resolved working directory before launching tmux',async t=>{
  const {bridge,dir,chat,calls}=setup(t)
  const home=join(dir,'user'), sibling=join(dir,'user2')
  bridge.home=home
  mkdirSync(join(home,'sub'),{recursive:true})
  mkdirSync(sibling)
  symlinkSync(dir,join(home,'outside'))
  const start=(cwd:string)=>bridge.command({chat,type:'start',payload:{kind:'codex',mode:'ask',cwd,text:'test'}})
  await assert.rejects(start('~other'),/invalid start/)
  for (const cwd of [dir,sibling,'~/outside','~/missing']) {
    const detail=cwd==='~/missing' ? '找不到這個工作目錄。' : '工作目錄必須在家目錄（~）之內。'
    await assert.rejects(start(cwd),{message:detail})
    assert.deepEqual(bridge.data.queue.at(-1)?.items,[{type:'state',state:'failed',detail}])
    delete bridge.data.chats[chat]
  }
  assert.equal(calls.length,0)
  await start('~/sub')
  assert.equal(calls[0][5],realpathSync(join(home,'sub')))
  assert.equal(calls[0][calls[0].indexOf('-C')+1],calls[0][5])
})

test('failed start acknowledges tmux stderr and cleans up only after creation',async t=>{
  for (const failure of ['new-session','set-option']) {
    const {bridge,chat,calls}=setup(t)
    const token='1234567890abcdef.'+'a'.repeat(22)
    const message='no such window: '+token+' '+ 'x'.repeat(300)
    const expected=message.replace(token,'[redacted]').slice(0,300)
    bridge.tmux=new Tmux(async args=>{
      calls.push(args)
      if (args[0]===failure) throw Error(message)
      if (args[0]==='kill-session') throw Error('session already exited')
      return ''
    })
    const payload={kind:'claude',mode:'ask',cwd:'~',text:'test'}
    let ack
    bridge.request=async(_path,body)=>{
      if (body) ack=body
      else return [{id:'start',chat,type:'start',payload}]
    }
    await bridge.poll()
    assert.deepEqual(ack,{ok:false,error:expected})
    assert.deepEqual(bridge.data.queue.at(-1)?.items,[{type:'state',state:'failed',detail:expected}])
    assert.deepEqual(calls.filter(args=>args[0]==='kill-session'),
      failure==='set-option'?[['kill-session','-t','=pimo-abcd1234']]:[])
  }
})

test('blocking menus open once per appearance and close when dismissed locally or by keys',async t=>{
  const {bridge,chat}=setup(t)
  const name='pimo-abcd1234'
  bridge.data.chats[chat]={name,kind:'claude',state:'working'}
  const trust='Yes, I trust this folder\n❯ No, exit\nEnter to confirm · Esc to cancel'
  let visible=trust
  bridge.tmux=new Tmux(async args=>{
    if (args[0]==='list-sessions') return name
    if (args[0]==='capture-pane') return args.includes('-S') ? trust+'\n'+visible : visible
    return ''
  })
  bridge.prompts.set('hook',{chat,kind:'question',event:'PreToolUse',input:{}})
  await bridge.screensTick()
  assert.equal(bridge.prompts.size,1)
  bridge.closed(chat,'hook','answered')
  const opens=()=>bridge.data.queue.flatMap(entry=>entry.items).filter(item=>item.type==='prompt.open')
  for (const [screen,message] of [
    [trust,'Claude Code 詢問是否信任這個資料夾。按 ↓ 選「Yes, I trust this folder」，再按 Enter。'],
    ['Hooks need review','Codex 要你檢查新的 hooks。選擇是否信任後按 Enter。'],
    ['ENTER CONFIRM · ESC','Agent 在終端機顯示了一個選單，請在終端畫面選擇。'],
  ]) {
    visible=screen
    const before=opens().length
    await bridge.screensTick()
    const [id]=bridge.prompts.keys()
    assert.deepEqual(opens().at(-1)?.prompt,{id,kind:'attention',data:{message}})
    if (screen===trust) await bridge.command({chat,type:'keys',payload:{keys:['Down']}})
    visible+='\nselection changed'
    await bridge.screensTick()
    await bridge.screensTick()
    assert.equal(opens().length,before+1)
    visible='Ready'
    await bridge.screensTick()
    assert.equal(bridge.prompts.size,0)
    assert.ok(bridge.data.queue.some(entry=>entry.items.some(item=>item.type==='prompt.closed' && item.id===id && item.reason==='answered')))
  }
  visible=trust
  await bridge.screensTick()
  assert.equal(opens().length,4)
})

test('Codex code-mode summaries preserve call order and one event per record',()=>{
  const fixture=readFileSync(new URL('./fixtures/agentd/code-mode.jsonl',import.meta.url),'utf8')
  const items=fixture.trim().split('\n').flatMap(line=>parseLine('codex',line,'fallback'))
  const summaries=[
    '執行 echo "tools.hidden()"；執行 echo "ok"；執行 pwd；list_files',
    '編輯 boat.txt 等 3 個檔案；inspect', '編輯 paper boat.txt', '執行程式碼',
    ('執行 '+'a'.repeat(80)+'；執行 '+'b'.repeat(80)).slice(0,160),
  ]
  assert.deepEqual(items,summaries.map((summary,i)=>({type:'tool',name:i===2?'apply_patch':'exec',summary,key:'demo-'+i})))
})

test('private chat images reach launch, paste and transcript and expire on stop',async t=>{
  const {dir,bridge,chat,calls}=setup(t)
  const id=crypto.randomUUID(), imageDir=join(dir,'images',chat), path=join(imageDir,id+'.jpg')
  const jpeg=Buffer.from([255,216,255])
  bridge.request=async url=>{ assert.equal(url,'images/'+id); return jpeg }
  const payload={kind:'codex',mode:'ask',cwd:'~',text:'',images:[id]}
  await bridge.command({chat,type:'start',payload})
  assert.deepEqual(readFileSync(path),jpeg)
  assert.equal(statSync(path).mode & 0o777,0o600)
  assert.equal(statSync(imageDir).mode & 0o777,0o700)
  assert.deepEqual(calls[0].slice(calls[0].indexOf('-i'),calls[0].indexOf('-i')+2),['-i',path])
  assert.equal(calls[0].at(-1),'請看附圖。\n附圖：\n'+path)
  const initial=JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:calls[0].at(-1)}})
  assert.deepEqual(parseLine('codex',initial,'k',imageDir),[{type:'message',role:'user',text:'',images:[id],key:'k:0'}])
  await assert.rejects(bridge.command({chat,type:'send',payload:{text:'',images:['../escape']}}))
  await bridge.command({chat,type:'send',payload:{text:'看這張',images:[id]}})
  const text='看這張\n\n附圖：\n'+path
  assert.ok(calls.some(args=>args.at(-1)===text))
  const line=JSON.stringify({type:'user',message:{role:'user',content:text}})
  assert.deepEqual(parseLine('claude',line,'k',imageDir),[{type:'message',role:'user',text:'看這張',images:[id],key:'k:0'}])
  await bridge.command({chat,type:'stop',payload:{}})
  assert.equal(existsSync(imageDir),false)
})
