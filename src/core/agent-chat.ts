import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction } from '../db/index.ts';
import { withinJsonDepth } from './crypto.ts';
import { AppError } from './errors.ts';
import type { Store } from './store.ts';
import type { Push } from './push.ts';

const text = z.string().min(1).max(32000);
const message = { text: z.string().max(32000), images: z.array(z.uuid()).max(4).optional() };
const hasContent = (v: {text:string; images?:string[]}) => !!(v.text.trim() || v.images?.length);
const label = z.string().min(1).max(512);
const agent = z.enum(['claude','codex']);
const state = z.enum(['starting','working','idle','waiting','ended','failed']);
const object = z.strictObject;
const question = object({ question: label, header: label, multiSelect: z.boolean(),
  options: z.array(object({ label, description: z.string().max(4096) })).min(1).max(32) });
const input = z.unknown().refine(v => v !== undefined && withinJsonDepth(v)).pipe(z.json()).transform(v => {
  const encoded = typeof v === 'string' ? v : JSON.stringify(v);
  if (Buffer.byteLength(encoded) <= 16384) return v;
  return Buffer.from(encoded).subarray(0,16384).toString('utf8').replace(/\uFFFD$/, '');
});
const prompt = z.discriminatedUnion('kind', [
  object({ id: label, kind: z.literal('permission'), data: object({ agent, tool: label, input,
    description: text.optional(), canAlways: z.boolean() }) }),
  object({ id: label, kind: z.literal('question'), data: object({ questions: z.array(question).min(1).max(4) }) }),
  object({ id: label, kind: z.literal('plan'), data: object({ plan: text }) }),
  object({ id: label, kind: z.literal('attention'), data: object({ message: text }) })
]);
const item = z.discriminatedUnion('type', [
  object({ type: z.literal('state'), state, detail: text.optional() }),
  object({ type: z.literal('session'), agentSessionId: label, transcriptPath: z.string().max(4096).optional() }),
  object({ type: z.literal('message'), role: z.enum(['user','assistant']), ...message, key: label }).refine(hasContent),
  object({ type: z.literal('tool'), name: label, summary: text, key: label }),
  object({ type: z.literal('prompt.open'), prompt }),
  object({ type: z.literal('prompt.closed'), id: label, reason: z.enum(['answered','cancelled','terminal']) }),
  object({ type: z.literal('screen'), text: z.string().max(100000).transform(s => s.split('\n').slice(-200).join('\n')) })
]);
const wait = z.coerce.number().int().min(0).max(25).default(0);
export const chatInput = {
  start: object({ kind: agent, cwd: z.string().min(1).max(4096).regex(/^(?:~|~?\/[^\0]*)$/), mode: z.enum(['auto','plan','ask','edits']), ...message }).refine(hasContent),
  message: object(message).refine(hasContent), keys: object({ keys: z.array(z.enum(['Up','Down','Left','Right','Enter','Escape','Tab','BTab',
    'Space','BSpace','C-c','0','1','2','3','4','5','6','7','8','9','y','n'])).min(1).max(16) }),
  answer: object({ answer: z.record(z.string(),z.unknown()) }), promptId: label,
  poll: object({ after: z.coerce.number().int().nonnegative().default(0), rev: z.coerce.number().int().nonnegative().default(0), wait }),
  commands: object({ wait }), ack: object({ ok: z.boolean(), error: text.optional() }),
  events: object({ chat: z.uuid(), items: z.array(item).min(1).max(100) })
};
const select = `SELECT id,kind,title,cwd,mode,state,lastText,updated,rev,
  (SELECT count(*) FROM agent_prompts WHERE chat=c.id AND state='open') AS openPrompts FROM agent_chats c`;
const terminal = (state: unknown) => state === 'ended' || state === 'failed';
function conflict(): never { throw new AppError('action_conflict'); }
function missing(): never { throw new AppError('not_found'); }
function validated<T>(schema: z.ZodType<T>, data: unknown) {
  const result = schema.safeParse(data);
  if (!result.success) throw new AppError('invalid_input');
  return result.data;
}

function checkAnswer(p: z.infer<typeof prompt>, value: unknown) {
  const message = text.optional();
  if (p.kind === 'permission') {
    const answer = validated(object({ decision: z.enum(['allow','allow_session','deny','terminal']), message }), value);
    if (answer.decision === 'allow_session' && !(p.data.agent === 'claude' && p.data.canAlways)) throw new AppError('invalid_input');
    return answer;
  }
  if (p.kind === 'plan') return validated(object({ decision: z.enum(['approve_edits','approve_ask','revise']), message }), value);
  if (p.kind === 'attention') throw new AppError('invalid_input');
  const answer = validated(object({ answers: z.record(z.string(),text) }), value);
  if (Object.keys(answer.answers).length !== p.data.questions.length ||
      p.data.questions.some(q => !Object.hasOwn(answer.answers,q.question))) throw new AppError('invalid_input');
  return answer;
}

export class AgentChat {
  private store: Store;
  private db: Store['db'];
  private push: Pick<Push,'list'|'send'>;
  private waiters = new Map<string,Set<() => void>>();
  private lastSeen: number | null = null;
  constructor(store: Store, push: Pick<Push,'list'|'send'>) {
    this.store = store;
    this.db = store.db;
    this.push = push;
  }
  private wait(key: string, ms: number, signal: AbortSignal) {
    return new Promise<void>(resolve => {
      if (!ms || signal.aborted) return resolve();
      const set = this.waiters.get(key) ?? new Set();
      this.waiters.set(key,set);
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort',finish);
        set.delete(finish);
        if (!set.size) this.waiters.delete(key);
        resolve();
      };
      const timer = setTimeout(finish,ms);
      set.add(finish);
      signal.addEventListener('abort',finish,{ once: true });
    });
  }
  private wake(key: string) { this.waiters.get(key)?.forEach(f => f()); }
  private bridge() { return { online: this.lastSeen !== null && Date.now()-this.lastSeen <= 45000, lastSeen: this.lastSeen }; }
  status() {
    return { bridge: this.bridge(), recentCwds: this.db.prepare('SELECT cwd FROM agent_chats GROUP BY cwd ORDER BY max(updated) DESC LIMIT 20').all().map(r => r.cwd) };
  }
  list() { return this.db.prepare(select+' WHERE archived=0 ORDER BY (openPrompts>0) DESC,updated DESC').all(); }
  private chat(id: string) { return this.db.prepare(select+' WHERE id=?').get(id) ?? missing(); }
  private touch(id: string) { this.db.prepare('UPDATE agent_chats SET rev=rev+1,updated=? WHERE id=?').run(Date.now(),id); }
  private queue(id: string, type: string, payload: unknown) {
    this.db.prepare('INSERT INTO agent_commands(id,chat,type,payload) VALUES (?,?,?,?)').run(randomUUID(),id,type,JSON.stringify(payload));
  }
  private audit(id: string, action: string, summary: string) {
    this.store.audit.append({ actor: 'owner', action: 'agents.chat.'+action, risk: 'high', transition: action, payload_hash: null, summary: id+' '+summary });
  }
  private purgeImages() {
    this.db.prepare('DELETE FROM agent_images WHERE chat IS NULL AND created<?').run(Date.now()-3600000);
  }
  uploadImage(data: Buffer) {
    if (!data.subarray(0,3).equals(Buffer.from([255,216,255]))) throw new AppError('invalid_input');
    this.purgeImages();
    const id = randomUUID();
    this.db.prepare('INSERT INTO agent_images VALUES (?,NULL,?,?)').run(id,data,Date.now());
    return {id};
  }
  image(id: string) {
    this.purgeImages();
    const row = this.db.prepare('SELECT data FROM agent_images WHERE id=?').get(id) ?? missing();
    return row.data as Uint8Array;
  }
  private attach(chat: string, images?: string[]) {
    if (!images?.length) return;
    this.purgeImages();
    const update = this.db.prepare('UPDATE agent_images SET chat=? WHERE id=? AND (chat IS NULL OR chat=?)');
    for (const id of images) if (!update.run(chat,id,chat).changes) throw new AppError('invalid_input');
  }
  start(data: z.infer<typeof chatInput.start>) {
    const id = randomUUID();
    const title = Array.from(data.text.trim().split(/[。！？!?\n]|\.\s/)[0]).slice(0,40).join('');
    transaction(this.db,() => {
      this.db.prepare(`INSERT INTO agent_chats(id,kind,title,cwd,mode,state,lastText,updated)
        VALUES (?,?,?,?,?,'starting',?,?)`).run(id,data.kind,data.text.trim() ? title : '[圖片]',data.cwd,data.mode,data.text.trim() ? data.text : '[圖片]',Date.now());
      this.attach(id,data.images);
      this.queue(id,'start',data);
      this.audit(id,'start','開啟聊天');
    });
    this.wake('commands');
    return this.chat(id);
  }
  async poll(id: string, q: z.infer<typeof chatInput.poll>, signal: AbortSignal) {
    if (Number(this.chat(id).rev) <= q.rev && !this.db.prepare('SELECT 1 FROM agent_events WHERE chat=? AND seq>?').get(id,q.after))
      await this.wait(id,q.wait*1000,signal);
    return { chat: { ...this.chat(id), ...this.db.prepare('SELECT detail,agentSessionId,transcriptPath FROM agent_chats WHERE id=?').get(id) },
      events: this.db.prepare('SELECT seq,item FROM agent_events WHERE chat=? AND seq>? ORDER BY seq').all(id,q.after)
        .map(r => ({ ...JSON.parse(String(r.item)), seq: r.seq })),
      prompts: this.db.prepare('SELECT id,kind,data,state,reason FROM agent_prompts WHERE chat=? ORDER BY rowid').all(id)
        .map(r => ({ ...r, data: JSON.parse(String(r.data)) })),
      screen: this.db.prepare('SELECT text FROM agent_screens WHERE chat=?').get(id)?.text ?? null, bridge: this.bridge() };
  }
  control(id: string, type: 'send'|'keys'|'interrupt'|'stop'|'archive', payload: {text?: string; images?: string[]; keys?: string[]} = {}) {
    transaction(this.db,() => {
      const chat = this.chat(id);
      if (type === 'archive') {
        if (!terminal(chat.state)) conflict();
        this.db.prepare('UPDATE agent_chats SET archived=1 WHERE id=?').run(id);
        this.db.prepare('DELETE FROM agent_images WHERE chat=?').run(id);
      } else {
        if (terminal(chat.state) || (type === 'send' && chat.openPrompts)) conflict();
        if (type === 'send') this.attach(id,payload.images);
        if (type === 'send') this.db.prepare("UPDATE agent_chats SET state='working',lastText=? WHERE id=?").run(payload.text?.trim() ? payload.text : '[圖片]',id);
        if (type === 'stop') this.audit(id,'stop','結束聊天');
        this.queue(id,type,payload);
      }
      this.touch(id);
    });
    this.wake(id);
    if (type !== 'archive') this.wake('commands');
  }
  answer(id: string, value: unknown) {
    const chat = transaction(this.db,() => {
      const r = this.db.prepare('SELECT * FROM agent_prompts WHERE id=?').get(id) ?? missing();
      const chat = String(r.chat);
      if (r.state !== 'open' || terminal(this.chat(chat).state)) conflict();
      const p = prompt.parse({ id, kind: r.kind, data: JSON.parse(String(r.data)) });
      const answer = checkAnswer(p,value);
      this.db.prepare("UPDATE agent_prompts SET state='answering' WHERE id=?").run(id);
      if (!this.chat(chat).openPrompts) this.db.prepare("UPDATE agent_chats SET state='working' WHERE id=?").run(chat);
      this.queue(chat,'answer',{ id, answer });
      if (p.kind === 'permission' && 'decision' in answer) this.audit(chat,'permission',id+' '+answer.decision);
      this.touch(chat);
      return chat;
    });
    this.wake(chat);
    this.wake('commands');
  }
  async commands(wait: number, signal: AbortSignal, authorize: () => void) {
    this.lastSeen = Date.now();
    const claim = () => transaction(this.db,() => {
      const rows = this.db.prepare(`SELECT id,chat,type,payload FROM agent_commands WHERE ok IS NULL
        AND (delivered IS NULL OR delivered<=?) ORDER BY rowid LIMIT 100`).all(Date.now()-60000);
      const mark = this.db.prepare('UPDATE agent_commands SET delivered=? WHERE id=?');
      return rows.map(r => { mark.run(Date.now(),r.id); return { ...r, payload: JSON.parse(String(r.payload)) }; });
    });
    const rows = claim();
    if (rows.length || !wait) return rows;
    const next = this.db.prepare('SELECT min(delivered) AS at FROM agent_commands WHERE ok IS NULL').get()?.at;
    await this.wait('commands',Math.max(0,Math.min(wait*1000,next == null ? Infinity : Number(next)+60000-Date.now())),signal);
    authorize();
    return signal.aborted ? [] : claim();
  }
  async ack(id: string, data: z.infer<typeof chatInput.ack>) {
    const command = this.db.prepare('SELECT chat,type,payload,ok FROM agent_commands WHERE id=? AND delivered IS NOT NULL').get(id) ?? missing();
    if (command.ok !== null) return;
    const chat = String(command.chat);
    const failure = transaction(this.db,() => {
      this.db.prepare('UPDATE agent_commands SET ok=?,error=? WHERE id=?').run(Number(data.ok),data.error ?? null,id);
      if (data.ok) return;
      if (command.type === 'start' && this.chat(chat).state === 'starting') {
        const detail = data.error ?? '橋接程式無法啟動聊天。';
        return this.applyEvents(chat,[{ type:'state',state:'failed',detail }]);
      }
      if (command.type === 'answer' && !terminal(this.chat(chat).state)) {
        const promptId = JSON.parse(String(command.payload)).id;
        if (this.db.prepare("UPDATE agent_prompts SET state='open' WHERE id=? AND chat=? AND state='answering'").run(promptId,chat).changes) {
          this.db.prepare("UPDATE agent_chats SET state='waiting' WHERE id=?").run(chat);
          this.touch(chat);
        }
      }
    });
    if (!data.ok && ['start','answer'].includes(String(command.type))) this.wake(chat);
    if (failure) await this.notify(failure);
  }
  async events(id: string, items: z.infer<typeof item>[]) {
    const previous = this.chat(id).rev;
    const notices = transaction(this.db,() => this.applyEvents(id,items));
    if (this.chat(id).rev !== previous) this.wake(id);
    await this.notify(notices);
  }
  private async notify(notices: Parameters<Push['send']>[1][]) {
    for (const notice of notices) await Promise.allSettled(this.push.list().map(r => this.push.send(String(r.id),notice)));
  }
  private applyEvents(id: string, items: z.infer<typeof item>[]) {
    const notices: Parameters<Push['send']>[1][] = [];
    for (const e of items) {
      const chat = this.chat(id);
      let title: 'Agent 需要你回覆'|'Agent 回覆了'|'Agent 已結束'|undefined;
      let summary = String(chat.lastText);
      if (e.type === 'screen') {
        const changed = this.db.prepare(`INSERT INTO agent_screens VALUES (?,?) ON CONFLICT(chat) DO UPDATE
          SET text=excluded.text WHERE text<>excluded.text`).run(id,e.text).changes;
        if (changed) this.touch(id);
        continue;
      }
      if (e.type === 'prompt.open') {
        if (terminal(chat.state)) conflict();
        const p = e.prompt;
        if (!this.db.prepare("INSERT INTO agent_prompts VALUES (?,?,?,?,'open',NULL) ON CONFLICT(id) DO NOTHING")
          .run(p.id,id,p.kind,JSON.stringify(p.data)).changes) continue;
        this.db.prepare("UPDATE agent_chats SET state='waiting' WHERE id=?").run(id);
        title = 'Agent 需要你回覆';
        summary = p.kind === 'permission' ? p.data.tool : p.kind === 'question' ? p.data.questions[0].question :
          p.kind === 'plan' ? p.data.plan : p.data.message;
      } else if (e.type === 'prompt.closed') {
        if (!this.db.prepare("UPDATE agent_prompts SET state='closed',reason=? WHERE id=? AND chat=? AND state<>'closed'")
          .run(e.reason,e.id,id).changes) continue;
        if (!this.chat(id).openPrompts && chat.state === 'waiting') this.db.prepare("UPDATE agent_chats SET state='working' WHERE id=?").run(id);
      } else if (e.type === 'state') {
        if (terminal(chat.state) && e.state !== chat.state) continue;
        const next = chat.openPrompts && !terminal(e.state) ? 'waiting' : e.state;
        if (terminal(next)) this.db.prepare("UPDATE agent_prompts SET state='closed',reason='cancelled' WHERE chat=? AND state<>'closed'").run(id);
        this.db.prepare('UPDATE agent_chats SET state=?,detail=? WHERE id=?').run(next,e.detail ?? null,id);
        if (next !== chat.state && terminal(next)) title = 'Agent 已結束';
        if (chat.state === 'working' && next === 'idle') title = 'Agent 回覆了';
        summary = e.detail ?? summary;
      } else if (e.type === 'session') {
        this.db.prepare('UPDATE agent_chats SET agentSessionId=?,transcriptPath=? WHERE id=?').run(e.agentSessionId,e.transcriptPath ?? null,id);
      }
      const key = 'key' in e ? e.key : null;
      if (!this.db.prepare(`INSERT INTO agent_events SELECT ?,coalesce(max(seq),0)+1,?,? FROM agent_events WHERE chat=?
        ON CONFLICT(chat,key) DO NOTHING`).run(id,key,JSON.stringify(e),id).changes) continue;
      if (e.type === 'message') this.db.prepare('UPDATE agent_chats SET lastText=? WHERE id=?').run(e.text.trim() ? e.text : '[圖片]',id);
      this.touch(id);
      if (title && !this.waiters.has(id)) notices.push({ title, body: (chat.title+'：'+summary).slice(0,150), url: '/#agents/'+id });
    }
    return notices;
  }
}
