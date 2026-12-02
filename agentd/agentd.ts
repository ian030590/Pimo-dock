import { pollRag } from './rag.ts'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { stateDir } from './hook.ts'
import { Tmux, type Kind, type Mode } from './tmux.ts'
import { Tail } from './transcript.ts'

const label = z.string().min(1).max(512)
const questionList = z.array(z.object({
  question: label, header: label, multiSelect: z.boolean(),
  options: z.array(z.object({label, description: z.string().transform(s=>s.slice(0,4096))})).min(1).max(32),
})).min(1).max(4)
type Item = {type: string, [field: string]: unknown}
type Chat = {name:string, kind:Kind, state:string, path?:string, session?:string, offset?:number, inode?:number}
const menus = [
  [/Yes, I trust this folder/, 'Claude Code 詢問是否信任這個資料夾。按 ↓ 選「Yes, I trust this folder」，再按 Enter。'],
  [/Hooks need review/, 'Codex 要你檢查新的 hooks。選擇是否信任後按 Enter。'],
  [/Enter to confirm · Esc to cancel|enter confirm · esc/i, 'Agent 在終端機顯示了一個選單，請在終端畫面選擇。'],
] as const
function menuMessage(screen:string) { return menus.find(([pattern])=>pattern.test(screen))?.[1] }
type Prompt = {chat:string, kind:string, event:string, input:any, socket?:Socket, keyed?:boolean}
type Store = {chats:Record<string,Chat>, queue:{chat:string,items:Item[]}[], open:Record<string,string>,
  claims:Record<string,boolean>, receipts:Record<string,{ok:boolean,error?:string}>}
function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message)
}
export class Bridge {
  dir: string
  tmux: Tmux
  request: (path:string,body?:unknown)=>Promise<any>
  data: Store
  prompts = new Map<string,Prompt>()
  answered = new Map<string,unknown>()
  starting = new Set<string>()
  shownMenus = new Map<string,{message:string,id:string}>()
  screens = new Map<string,string>()
  tails = new Map<string,Tail>()
  home: string
  constructor(dir:string, tmux:Tmux, request:Bridge['request'], home=homedir()) {
    this.home=home
    this.dir=resolve(dir)
    this.tmux=tmux
    this.request=request
    mkdirSync(dir,{recursive:true,mode:0o700})
    chmodSync(dir,0o700)
    const file=join(dir,'chats.json')
    this.data=existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) :
      {chats:{},queue:[],open:{},receipts:{},claims:{}}
    this.data.claims ??= {}
    for (const [id,chat] of Object.entries(this.data.open)) {
      if (id.startsWith('interrupted-')) this.prompts.set(id,{chat,kind:'attention',event:'interrupted',input:null})
      else this.closed(chat,id,'cancelled')
    }
  }
  save() {
    const file=join(this.dir,'chats.json')
    writeFileSync(file+'.tmp',JSON.stringify(this.data),{mode:0o600,flush:true})
    renameSync(file+'.tmp',file)
  }
  emit(chat:string,...items:Item[]) {
    if (!items.length) return
    this.data.queue.push({chat,items})
    this.save()
  }
  async flush() {
    while (this.data.queue.length) {
      const chat=this.data.queue[0].chat
      const items:Item[]=[]
      let count=0
      for (const entry of this.data.queue) {
        if (entry.chat!==chat || items.length+entry.items.length>100) break
        items.push(...entry.items)
        count++
      }
      try { await this.request('events',{chat,items}) }
      catch (error) {
        if (!(error instanceof Error && 'status' in error && error.status===400)) throw error
        console.warn('Bridge discarded an event batch rejected with HTTP 400')
      }
      this.data.queue.splice(0,count)
      this.save()
    }
  }
  closed(chat:string,id:string,reason:string) {
    this.prompts.delete(id)
    delete this.data.open[id]
    this.emit(chat,{type:'prompt.closed',id,reason})
  }
  attention(chat:string) {
    for (const [id,p] of this.prompts) if (p.chat===chat && p.keyed) this.closed(chat,id,'answered')
  }
  state(chat:string,state:string,detail?:string) {
    if (this.data.chats[chat].state===state) return
    this.attention(chat)
    this.data.chats[chat].state=state
    if (state==='ended' || state==='failed') {
      rmSync(join(this.dir,'images',chat),{recursive:true,force:true})
      for (const [id,p] of this.prompts) if (p.chat===chat) {
        this.closed(chat,id,'cancelled')
        p.socket?.end('{}')
      }
    }
    this.emit(chat,{type:'state',state,detail})
  }
  listen() {
    const path=join(this.dir,'hook.sock')
    rmSync(path,{force:true})
    const server=createServer(socket=>{
      let raw=''
      socket.setEncoding('utf8')
      socket.on('error',()=>socket.destroy())
      socket.on('data',function receive(chunk) {
        raw+=chunk
        if (raw.length>16*1024*1024) return socket.destroy()
        if (!raw.includes('\n')) return
        socket.off('data',receive)
        try { handle(JSON.parse(raw),socket) } catch { socket.end('{}') }
      })
    })
    const handle=this.onHook.bind(this)
    return new Promise<typeof server>((resolve,reject)=>{
      server.once('error',reject)
      server.listen(path,()=>{ chmodSync(path,0o600); resolve(server) })
    })
  }
  onHook({chat,agent,event,input}:any,socket:Socket) {
    const record=this.data.chats[chat]
    requireValue(record && record.kind===agent && input,'unknown chat')
    const reply=(output:unknown=null)=>socket.end(JSON.stringify({output}))
    if (input.session_id && (input.session_id!==record.session || input.transcript_path && input.transcript_path!==record.path)) {
      if (input.transcript_path && input.transcript_path!==record.path) {
        this.tails.delete(chat); delete record.offset; delete record.inode
      }
      record.session=input.session_id
      record.path=input.transcript_path ?? record.path
      this.emit(chat,{type:'session',agentSessionId:record.session,transcriptPath:record.path})
    }
    const tool=input.tool_name
    const toolInput=input.tool_input ?? {}
    let kind:string, data:unknown
    if (agent==='claude' && ['PreToolUse','PermissionRequest'].includes(event) && tool==='AskUserQuestion') {
      const answerKey=chat+':'+(input.tool_use_id ?? JSON.stringify(toolInput.questions))
      const prior=this.answered.get(answerKey)
      this.answered.delete(answerKey)
      if (event==='PermissionRequest' && prior) {
        return reply({hookSpecificOutput:{hookEventName:event,decision:{behavior:'allow',updatedInput:prior}}})
      }
      const questions=questionList.safeParse(toolInput.questions)
      if (!questions.success) return reply()
      kind='question'; data={questions:questions.data}
    } else if (event==='PermissionRequest' && agent==='claude' && tool==='ExitPlanMode') {
      if (typeof toolInput.plan!=='string' || !toolInput.plan) return reply()
      kind='plan'; data={plan:toolInput.plan.slice(0,32000)}
    } else if (event==='PermissionRequest') {
      kind='permission'
      const raw=JSON.stringify(toolInput)
      const description=input.description ?? toolInput.description
      data={agent,tool,input:Buffer.byteLength(raw)>16384 ? Buffer.from(raw).subarray(0,16380).toString() : toolInput,
        ...(typeof description==='string' && description && {description:description.slice(0,32000)}),canAlways:agent==='claude' && !!input.permission_suggestions?.length}
    } else if (agent==='claude' && event==='Notification' && input.notification_type?.startsWith('elicitation_')) {
      if (typeof input.message!=='string' || !input.message) return reply()
      kind='attention'; data={message:input.message.slice(0,32000)}
    } else {
      if (event==='Stop') this.state(chat,'idle')
      if (event==='SessionEnd') this.state(chat,'ended')
      if (event==='UserPromptSubmit' || event==='SessionStart') this.state(chat,'working')
      return reply(agent==='codex' && event==='Stop' ? {} : null)
    }
    const id=randomUUID()
    this.prompts.set(id,{chat,kind,event,input,socket:kind==='attention' ? undefined : socket})
    this.data.open[id]=chat
    this.emit(chat,{type:'prompt.open',prompt:{id,kind,data}})
    if (kind==='attention') return reply()
    socket.once('close',()=>{ if (this.prompts.has(id)) this.closed(chat,id,'cancelled') })
  }
  answer(chat:string,id:string,answer:any) {
    const p=this.prompts.get(id)
    requireValue(p && p.chat===chat && p.socket && answer,'prompt unavailable')
    const {decision,message}=answer
    const claude=this.data.chats[chat].kind==='claude'
    let result:any
    if (p.kind==='question') {
      const questions=p.input.tool_input.questions
      requireValue(questions.every((q:any)=>typeof answer.answers?.[q.question]==='string'),'invalid answers')
      const updatedInput={questions,answers:answer.answers}
      if (p.event==='PreToolUse') {
        this.answered.set(chat+':'+(p.input.tool_use_id ?? JSON.stringify(questions)),updatedInput)
        result={permissionDecision:'allow',updatedInput}
      } else result={decision:{behavior:'allow',updatedInput}}
    } else if (p.kind==='plan') {
      requireValue(['approve_edits','approve_ask','revise'].includes(decision),'invalid plan decision')
      result={decision:decision==='revise' ? {behavior:'deny',message} : {
        behavior:'allow',updatedInput:p.input.tool_input,updatedPermissions:[{type:'setMode',
          mode:decision==='approve_edits' ? 'acceptEdits' : 'default',destination:'session'}]}}
    } else {
      requireValue(['allow','allow_session','deny','terminal'].includes(decision),'invalid decision')
      if (decision==='allow_session') requireValue(claude && p.input.permission_suggestions?.length,'no session rule')
      result={decision:{behavior:decision==='deny' ? 'deny' : 'allow',...(decision==='deny' && {message}),
        ...(decision==='allow_session' && {updatedPermissions:p.input.permission_suggestions.map((s:any)=>({...s,destination:'session'}))})}}
    }
    const output=decision==='terminal' ? null : {hookSpecificOutput:{hookEventName:p.event,...result}}
    p.socket.end(JSON.stringify({output}))
    this.closed(chat,id,decision==='terminal' ? 'terminal' : 'answered')
    this.state(chat,'working')
  }
  private async attachments(chat:string,payload:{text:string,images?:string[]}) {
    const ids=z.array(z.uuid()).max(4).parse(payload.images ?? [])
    const paths:string[]=[]
    for (const id of ids) {
      const bytes=await this.request('images/'+id)
      requireValue(!['ended','failed'].includes(this.data.chats[chat].state),'inactive chat')
      const dir=join(this.dir,'images',chat)
      mkdirSync(dir,{recursive:true,mode:0o700})
      const path=join(dir,id+'.jpg')
      writeFileSync(path,bytes,{mode:0o600})
      paths.push(path)
    }
    const text=paths.length ? (payload.text.trim() ? payload.text+'\n\n' : '請看附圖。\n')+'附圖：\n'+paths.join('\n') : payload.text
    return {text,paths}
  }
  async command({chat,type,payload}:any) {
    requireValue(typeof chat==='string' && /^[a-zA-Z0-9-]{8,128}$/.test(chat),'invalid chat')
    const record=this.data.chats[chat]
    if (type==='start') {
      if (record) return
      const {kind,mode,cwd,text}=payload as {kind:Kind,mode:Mode,cwd:string,text:string}
      requireValue(['claude','codex'].includes(kind) && ['auto','plan','ask','edits'].includes(mode) &&
        typeof cwd==='string' && (isAbsolute(cwd) || cwd==='~' || cwd.startsWith('~/')) && typeof text==='string','invalid start')
      const name='pimo-'+chat.slice(0,8)
      requireValue(!Object.values(this.data.chats).some(r=>r.name===name && !['ended','failed'].includes(r.state)),'tmux name in use')
      this.starting.add(chat)
      this.data.chats[chat]={name,kind,state:'starting'}
      this.save()
      try {
        let home:string, path:string
        try {
          home=realpathSync.native(this.home)
          path=realpathSync.native(cwd.startsWith('~') ? home+cwd.slice(1) : cwd)
          requireValue(statSync(path).isDirectory(),'not a directory')
        } catch { throw Error('找不到這個工作目錄。') }
        const sub=relative(home,path)
        requireValue(sub!=='..' && !sub.startsWith('..'+sep) && !isAbsolute(sub),'工作目錄必須在家目錄（~）之內。')
        const prompt=await this.attachments(chat,payload)
        await this.tmux.start(name,chat,kind,mode,path,prompt.text,prompt.paths)
      }
      catch (error) {
        const message=error instanceof Error ? error.message : String(error)
        const detail=message.replace(/Bearer\s+[^\s]+/gi,'Bearer [redacted]')
          .replace(/[0-9a-f]{16}\.[A-Za-z0-9_-]{22}/gi,'[redacted]').slice(0,300) || 'tmux failed'
        this.state(chat,'failed',detail)
        throw Error(detail)
      }
      finally { this.starting.delete(chat) }
      return
    }
    requireValue(record && !['ended','failed'].includes(record.state),'inactive chat')
    if (type==='answer') return this.answer(chat,payload.promptId ?? payload.prompt ?? payload.id,payload.answer)
    if (type==='stop') {
      try { await this.tmux.kill(record.name) }
      catch (error) {
        if (!/can't find session|no server running|session not found|error connecting to .*No such file or directory/i.test(String(error))) throw error
      }
      this.state(chat,'ended')
      return
    }
    if (type==='send') {
      requireValue(typeof payload.text==='string' && payload.text.length<=32000,'invalid text')
      const prompt=await this.attachments(chat,payload)
      await this.tmux.send(record.name,prompt.text)
      this.state(chat,'working')
      return
    }
    requireValue(type==='interrupt' || type==='keys','unknown command')
    await this.tmux.keys(record.name,type==='interrupt' ? ['Escape'] : payload.keys)
    for (const p of this.prompts.values()) if (p.chat===chat && p.kind==='attention') p.keyed=true
  }
  async poll() {
    for (const cmd of await this.request('commands?wait=25')) {
      let ack=this.data.receipts[cmd.id]
      if (!ack) {
        if (this.data.claims[cmd.id]) {
          const message='橋接程式曾中斷，這個指令可能已經執行。請先檢查終端畫面，再決定是否重新傳送。'
          ack={ok:false,error:message}
          const record=this.data.chats[cmd.chat]
          if (record && !['ended','failed'].includes(record.state)) {
            const id='interrupted-'+cmd.id
            this.prompts.set(id,{chat:cmd.chat,kind:'attention',event:'interrupted',input:null})
            this.data.open[id]=cmd.chat
            this.data.queue.push({chat:cmd.chat,items:[{type:'prompt.open',prompt:{id,kind:'attention',data:{message}}}]})
          }
        } else {
          if (['send','keys','interrupt','answer'].includes(cmd.type)) {
            this.data.claims[cmd.id]=true
            try { this.save() }
            catch (error) { delete this.data.claims[cmd.id]; throw error }
          }
          try { await this.command(cmd); ack={ok:true} }
          catch (e) { ack={ok:false,error:e instanceof Error ? e.message : 'command failed'} }
        }
        this.data.receipts[cmd.id]=ack
        delete this.data.claims[cmd.id]
        this.save()
      }
      await this.request('commands/'+encodeURIComponent(cmd.id)+'/ack',ack)
      delete this.data.receipts[cmd.id]
      this.save()
    }
  }
  async adopt() {
    for (const name of await this.tmux.sessions()) {
      if (!/^pimo-[a-zA-Z0-9-]{8}$/.test(name)) continue
      const identity=await this.tmux.identity(name)
      if (identity && !Object.hasOwn(this.data.chats,identity.chat)) {
        this.data.chats[identity.chat]={name,kind:identity.kind,state:'starting'}
        this.save()
      }
    }
  }
  async screensTick() {
    const records=Object.entries(this.data.chats).filter(([chat])=>!this.starting.has(chat))
    const sessions=new Set(await this.tmux.sessions())
    for (const [chat,r] of records) {
      if (['ended','failed'].includes(r.state)) {
        if (sessions.has(r.name) && !Object.entries(this.data.chats).some(([id,other])=>
          other.name===r.name && (this.starting.has(id) || !['ended','failed'].includes(other.state)))) {
          sessions.delete(r.name)
          await this.tmux.kill(r.name).catch(()=>{})
        }
        continue
      }
      if (!sessions.has(r.name) || await this.tmux.dead(r.name)) { this.state(chat,'ended'); continue }
      const text=(await this.tmux.screen(r.name)).replace(/\n$/,'').split('\n').slice(-200).join('\n')
      if (this.screens.get(chat)!==text) {
        this.screens.set(chat,text)
        this.attention(chat)
        this.emit(chat,{type:'screen',text:text.slice(-100000)})
      }
      const message=menuMessage(text) && menuMessage(await this.tmux.screen(r.name,true))
      const previous=this.shownMenus.get(chat)
      if (previous?.message===message) continue
      if (previous) {
        if (this.prompts.has(previous.id)) this.closed(chat,previous.id,'answered')
        this.shownMenus.delete(chat)
      }
      if (!message || Array.from(this.prompts.values()).some(p=>p.chat===chat && p.kind!=='attention')) continue
      const id=randomUUID()
      this.shownMenus.set(chat,{message,id})
      this.prompts.set(id,{chat,kind:'attention',event:'screen',input:null})
      this.data.open[id]=chat
      this.emit(chat,{type:'prompt.open',prompt:{id,kind:'attention',data:{message}}})
    }
  }
  async transcriptsTick() {
    for (const [chat,r] of Object.entries(this.data.chats)) if (r.path) {
      let tail=this.tails.get(chat)
      if (!tail) {
        tail=new Tail(join(this.dir,'images',chat)); tail.offset=r.offset ?? 0; tail.inode=r.inode ?? 0
        this.tails.set(chat,tail)
      }
      try {
        await tail.poll(r.path,r.kind,items=>{
          for (let i=0;i<items.length;i+=100) this.emit(chat,...items.slice(i,i+100))
        })
        const complete=tail.offset-tail.partial.length
        if (r.offset!==complete || r.inode!==tail.inode) { r.offset=complete; r.inode=tail.inode; this.save() }
      }
      catch (e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e }
    }
  }
}
async function loop(fn:()=>Promise<void>,interval:number,quiet=false) {
  let delay=1000
  for (;;) {
    try { await fn(); delay=1000; await sleep(interval) }
    catch { if(!quiet) console.error('Bridge operation failed, retrying'); await sleep(delay); delay=Math.min(delay*2,30000) }
  }
}
if (import.meta.main) {
  const {origin,tokenFile}=JSON.parse(readFileSync(join(homedir(),'.config/pimo-agentd/config.json'),'utf8'))
  const url=new URL(origin)
  requireValue(url.protocol==='https:' || url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname),'HTTPS required')
  requireValue((statSync(tokenFile).mode & 0o777)===0o600,'token file requires mode 600')
  const token=readFileSync(tokenFile,'utf8').trim()
  const bridge=new Bridge(stateDir,new Tmux(),async (path,body)=>{
    const res=await fetch(new URL('/api/agent-bridge/'+path,url.origin),{method:body?'POST':'GET',redirect:'error',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),
      signal:AbortSignal.timeout(40000)})
    if (!res.ok) throw Object.assign(Error('HTTP '+res.status),{status:res.status})
    if (path.startsWith('images/')) return Buffer.from(await res.arrayBuffer())
    if (!body) return res.json()
  })
  await bridge.listen()
  await bridge.adopt()
  await Promise.all([loop(()=>bridge.poll(),0),loop(()=>pollRag(bridge.request),0,true),loop(()=>bridge.flush(),200),
    loop(()=>bridge.screensTick(),1500),loop(()=>bridge.transcriptsTick(),1000)])
}
