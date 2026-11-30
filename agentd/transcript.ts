import { open } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import { z } from 'zod'
import type { Kind } from './tmux.ts'

export function summary(name: string, input: any) {
  const field = ({
    Bash:['執行',input?.command], exec_command:['執行',input?.cmd],
    Edit:['編輯',input?.file_path], Write:['編輯',input?.file_path], Read:['讀取',input?.file_path],
    Grep:['搜尋',input?.pattern], Glob:['搜尋',input?.pattern],
  } as Record<string, unknown[]>)[name]
  return field && typeof field[1] === 'string' ? field[0]+' '+field[1].split(/\r?\n/)[0].slice(0,80) : name
}
function patchSummary(patch: string) {
  const paths = [...patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(match=>match[1].trim())
  if (!paths.length) return 'apply_patch'
  return '編輯 '+paths[0]+(paths.length>1 ? ' 等 '+paths.length+' 個檔案' : '')
}
function codeSummary(source: string) {
  const parts: string[] = []
  // Skip comments and quoted text so examples inside commands do not become tool calls.
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1|\btools\.(\w+)\s*\(\s*/g
  const literal = /(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/y
  for (const match of source.matchAll(tokens)) {
    const name = match[2]
    if (!name) continue
    let start = match.index + match[0].length
    if (name==='exec_command') {
      const cmd = /\{\s*(?:cmd|"cmd"|'cmd')\s*:\s*/y
      cmd.lastIndex=start
      if (cmd.test(source)) start=cmd.lastIndex
    }
    literal.lastIndex=start
    const argument = literal.exec(source)
    if (argument && (name==='exec_command' || name==='apply_patch')) {
      const value = argument[2].replace(/\\([\\"'`nrt])/g, (_, c:string)=>({n:'\n',r:'\r',t:'\t'}[c] ?? c))
      parts.push(name==='apply_patch' ? patchSummary(value) : summary(name,{cmd:value}))
    } else parts.push(name)
  }
  return (parts.join('；') || '執行程式碼').slice(0,160)
}
const codexContext = /^(?:<[A-Za-z][\w.:-]*>|# AGENTS\.md instructions)/
const claudeContext = /^<(?:command-name|command-message|command-args|local-command-stdout|local-command-caveat|system-reminder|bash-input|bash-stdout|task-notification)>/
export function parseLine(kind: Kind, line: string, fallback: string, imageDir?: string) {
  const items = []
  let row
  try { row = JSON.parse(line) } catch { return [] }
  if (!row) return []
  if (kind === 'claude' && (row.isMeta === true || row.isSidechain === true || Object.hasOwn(row,'toolUseResult'))) return []
  const payload = kind === 'claude' ? row.message : row.payload
  if (!payload || (kind === 'claude' ? !['user','assistant'].includes(row.type) :
    row.type !== 'response_item')) return []
  const key = row.uuid || payload.id || fallback
  if (['function_call','custom_tool_call'].includes(payload.type)) {
    if (kind==='codex' && payload.type==='custom_tool_call' && ['exec','apply_patch'].includes(payload.name)) {
      const input=typeof payload.input==='string' ? payload.input : ''
      const detail=payload.name==='exec' ? codeSummary(input) : patchSummary(input).slice(0,160)
      return [{type:'tool' as const,name:payload.name,summary:detail,key:payload.call_id || key}]
    }
    let args = payload.input
    try { args = JSON.parse(payload.arguments) } catch {}
    return [{type:'tool' as const,name:payload.name,summary:summary(payload.name,args),key:payload.call_id || key}]
  }
  if (kind === 'codex' && payload.type !== 'message') return []
  if (!['assistant','user'].includes(payload.role)) return []
  const blocks = typeof payload.content === 'string' ? [{type:'text',text:payload.content}] : payload.content
  if (!Array.isArray(blocks)) return []
  for (const [index,block] of blocks.entries()) {
    if (['input_text','output_text','text'].includes(block?.type) && typeof block.text === 'string' && block.text) {
      const context = kind === 'codex' ? codexContext : claudeContext
      if (payload.role === 'user' && context.test(block.text.trimStart())) continue
      let text:string=block.text
      let images:string[]|undefined
      const imageOnly=text.startsWith('請看附圖。\n附圖：\n')
      const marker=imageOnly ? '請看附圖。\n附圖：\n' : '\n\n附圖：\n'
      const at=text.lastIndexOf(marker)
      if (payload.role==='user' && imageDir && at>=0) {
        const paths=text.slice(at+marker.length).split('\n')
        const ids=paths.map(path=>basename(path,'.jpg'))
        if (paths.length<=4 && paths.every((path,i)=>dirname(path)===imageDir && path===join(imageDir,ids[i]+'.jpg') && z.uuid().safeParse(ids[i]).success)) {
          images=ids
          text=text.slice(0,at)
        }
      }
      items.push({type:'message' as const,role:payload.role,text:text.slice(0,32000),...(images && {images}),key:key+':'+index})
    }
    if (block?.type === 'tool_use') items.push({type:'tool' as const,name:block.name,
      summary:summary(block.name,block.input),key:block.id || key+':'+index})
  }
  return items
}
export class Tail {
  imageDir?:string
  constructor(imageDir?:string) { this.imageDir=imageDir }
  offset = 0
  partial = Buffer.alloc(0)
  inode = 0
  async poll(path: string, kind: Kind, emit: (items: ReturnType<typeof parseLine>) => void) {
    const file = await open(path,'r')
    try {
      const stat = await file.stat()
      if (stat.ino !== this.inode || stat.size < this.offset) { this.offset=0; this.partial=Buffer.alloc(0) }
      this.inode = stat.ino
      while (this.offset < stat.size) {
        const buf = Buffer.alloc(Math.min(65536,stat.size-this.offset))
        const {bytesRead} = await file.read(buf,0,buf.length,this.offset)
        if (!bytesRead) break
        const chunk = Buffer.concat([this.partial,buf.subarray(0,bytesRead)])
        let start = 0
        let end
        while ((end=chunk.indexOf(10,start)) >= 0) {
          emit(parseLine(kind,chunk.toString('utf8',start,end),path+':'+(this.offset-this.partial.length+start),this.imageDir))
          start=end+1
        }
        this.partial=chunk.subarray(start)
        this.offset+=bytesRead
      }
    } finally { await file.close() }
  }
}
