import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const stateDir = join(homedir(),'.local/state/pimo-agentd')
export async function hook(agent: string,event: string,chat: string | undefined,input: unknown,
  path = join(stateDir,'hook.sock')) {
  const fallback = agent === 'codex' && event === 'Stop' ? {} : null
  if (!chat) return fallback
  return new Promise(resolve => {
    const socket = createConnection(path)
    let reply = ''
    socket.setEncoding('utf8')
    socket.on('connect',() => socket.write(JSON.stringify({chat,agent,event,input})+'\n'))
    socket.on('data',chunk => { reply += chunk })
    socket.on('error',() => resolve(fallback))
    socket.on('close',() => {
      try { resolve(JSON.parse(reply).output ?? fallback) } catch { resolve(fallback) }
    })
  })
}
if (import.meta.main) {
  const [, ,agent,event] = process.argv
  let output: unknown = agent === 'codex' && event === 'Stop' ? {} : null
  try {
    let raw=''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) raw+=chunk
    output=await hook(agent,event,process.env.PIMO_CHAT_ID,JSON.parse(raw))
  } catch {}
  if (output != null) console.log(JSON.stringify(output))
}
