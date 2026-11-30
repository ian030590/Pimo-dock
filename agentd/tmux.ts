import { execFile } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { join } from 'node:path'
import { stateDir } from './hook.ts'
import { fileURLToPath } from 'node:url'

export type Kind = 'claude' | 'codex'
export type Mode = 'auto' | 'plan' | 'ask' | 'edits'
const events = ['SessionStart', 'UserPromptSubmit', 'Stop', 'PermissionRequest'] as const
const hookPath = fileURLToPath(new URL('./hook.ts', import.meta.url))
const commands = {
  claude: {
    SessionStart: 'node "$PIMO_HOOK" claude SessionStart',
    UserPromptSubmit: 'node "$PIMO_HOOK" claude UserPromptSubmit',
    Stop: 'node "$PIMO_HOOK" claude Stop',
    PermissionRequest: 'node "$PIMO_HOOK" claude PermissionRequest',
    SessionEnd: 'node "$PIMO_HOOK" claude SessionEnd',
    Notification: 'node "$PIMO_HOOK" claude Notification',
    PreToolUse: 'node "$PIMO_HOOK" claude PreToolUse',
  },
  codex: {
    SessionStart: 'node "$PIMO_HOOK" codex SessionStart',
    UserPromptSubmit: 'node "$PIMO_HOOK" codex UserPromptSubmit',
    Stop: 'node "$PIMO_HOOK" codex Stop',
    PermissionRequest: 'node "$PIMO_HOOK" codex PermissionRequest',
  },
}
export function launch(kind: Kind, mode: Mode, cwd: string, text: string, images: string[] = []) {
  if (kind === 'claude') {
    const hooks = Object.fromEntries(Object.entries(commands.claude).map(([event, command]) => [
      event, [{ ...(event === 'PreToolUse' && {matcher: 'AskUserQuestion'}),
        hooks: [{type: 'command', command, ...(['PermissionRequest','PreToolUse'].includes(event) && {timeout: 86400})}] }],
    ]))
    return ['claude','--settings',JSON.stringify({hooks,permissions:{allow:['Read(/'+join(stateDir,'images')+'/**)']}}),'--permission-mode',
      {auto:'auto', plan:'plan', ask:'default', edits:'acceptEdits'}[mode],'--',text]
  }
  return ['codex','-C',cwd,'--sandbox',mode === 'auto' || mode === 'edits' ? 'workspace-write' : 'read-only',
    '--ask-for-approval',mode === 'plan' ? 'never' : 'on-request','--dangerously-bypass-hook-trust',
    ...images.flatMap(path => ['-i',path]),
    ...events.flatMap(event => ['-c', `hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify(commands.codex[event])}${event === 'PermissionRequest' ? ',timeout=86400' : ''}}]}]`]),'--',text]
}

type Run = (args: string[], input?: string) => Promise<string>
const execute: Run = (args, input) => new Promise((resolve,reject) => {
  const child = execFile('tmux', args.map(arg=>arg.replace(/;$/, '\\;')), {maxBuffer: 4*1024*1024}, (error,out,stderr) =>
    error ? reject(new Error(stderr.trim() || 'tmux failed')) : resolve(out))
  child.stdin?.on('error', reject)
  child.stdin?.end(input)
})
export class Tmux {
  run: Run
  constructor(run = execute) { this.run = run }
  async start(name: string, chat: string, kind: Kind, mode: Mode, cwd: string, text: string, images: string[] = []) {
    await this.run(['new-session','-d','-s',name,'-c',cwd.replaceAll('#','##'),'-x','80','-y','40','-e','PIMO_CHAT_ID='+chat,
      '-e','PIMO_HOOK='+hookPath,'-e','PIMO_AGENT='+kind,'-e','PATH='+process.env.PATH,'--',...launch(kind,mode,cwd,text,images)])
    try { await this.run(['set-option','-w','-t','='+name+':','remain-on-exit','on']) }
    catch (error) {
      await this.kill(name).catch(()=>{})
      throw error
    }
  }
  async send(name: string, text: string) {
    await this.run(['load-buffer','-b',name,'-'],text)
    await this.run(['paste-buffer','-p','-d','-b',name,'-t','='+name+':'])
    await sleep(150)
    await this.keys(name,['Enter'])
  }
  keys(name: string, keys: string[]) {
    if (!Array.isArray(keys) || !keys.length || keys.length > 16 || !keys.every(k =>
      typeof k === 'string' && /^(Up|Down|Left|Right|Enter|Escape|Tab|BTab|Space|BSpace|C-c|[0-9yn])$/.test(k)))
      throw Error('invalid keys')
    return this.run(['send-keys','-t','='+name+':',...keys])
  }
  screen(name: string, visibleOnly=false) { return this.run(['capture-pane','-p','-J',...(visibleOnly ? [] : ['-S','-200']),'-t','='+name+':']) }
  kill(name: string) { return this.run(['kill-session','-t','='+name]) }
  async identity(name: string): Promise<{chat:string,kind:Kind} | undefined> {
    const vars=(await this.run(['show-environment','-t','='+name])).split('\n')
    const chat=vars.find(v=>v.startsWith('PIMO_CHAT_ID='))?.slice('PIMO_CHAT_ID='.length)
    const kind=vars.find(v=>v.startsWith('PIMO_AGENT='))?.slice('PIMO_AGENT='.length)
    if (chat && /^[a-zA-Z0-9-]{8,128}$/.test(chat) && name==='pimo-'+chat.slice(0,8) &&
      (kind==='claude' || kind==='codex')) return {chat,kind}
  }
  async dead(name: string) {
    return (await this.run(['display-message','-p','-t','='+name+':','#{pane_dead}'])).trim()==='1'
  }
  async sessions() {
    try { return (await this.run(['list-sessions','-F','#{session_name}'])).trim().split('\n') }
    catch (e) { if (/no server running|No such file or directory|no sessions/.test(String(e))) return []; throw e }
  }
}
