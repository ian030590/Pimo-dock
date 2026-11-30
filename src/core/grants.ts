import { z } from 'zod';
import { actionName, identifier } from '../config.ts';
import { sha256 } from '../db/index.ts';
import { canonical } from './crypto.ts';
import { AppError } from './errors.ts';
import type { Gateway } from './gateway.ts';
import type { Store } from './store.ts';
import { owner } from './agents.ts';

const policy = '1';
const specification = z.strictObject({
  id: identifier, actor: z.string().regex(/^module:[a-z][a-z0-9-]{0,62}$/),
  actions: z.array(actionName).min(1).max(16).refine(names => new Set(names).size === names.length),
  purpose: z.string().trim().max(200).regex(/\p{Script=Han}/u),
  destination: z.string().trim().min(1).max(200)
});
type Spec = z.infer<typeof specification>;
type Row = Omit<Spec, 'actions'> & { actions: string; scope_hash: string; enabled: number; created: number; revoked: number | null };

function spec(row: Row): Spec {
  return { id: row.id, actor: row.actor, actions: JSON.parse(row.actions), purpose: row.purpose, destination: row.destination };
}

export class Grants {
  private store: Store;
  private revision: (name: string, destination:string) => string | undefined;

  constructor(store: Store, gateway: Gateway, revision: (name: string, destination:string) => string | undefined) {
    this.store = store;
    this.revision = revision;
    gateway.register('system.grant.list', {
      schema: z.strictObject({}), risk: 'read', describe: () => '查看自動執行授權',
      run: () => ({ result: (store.db.prepare('SELECT * FROM automation_grants ORDER BY created DESC').all() as Row[])
        .map(row => ({ ...spec(row), enabled: Boolean(row.enabled), created: row.created })) })
    }, 'read');
    gateway.register('system.grant.enable', {
      schema: specification.transform((s, ctx) => {
        const scopeHash = this.hash(s);
        if (!scopeHash) { ctx.addIssue({ code: 'custom', message: '動作未提供自動執行範圍。' }); return z.NEVER; }
        return { ...s, scopeHash };
      }), risk: 'high', describe: s => `允許 ${s.actor} 自動執行：${s.purpose}（${s.destination}）`,
      run: s => {
        const hash = this.hash(s);
        if (!hash || hash !== s.scopeHash) throw new AppError('action_conflict');
        const changed = store.db.prepare(`INSERT INTO automation_grants(id, actor, actions, purpose, destination, scope_hash, enabled, created)
          VALUES (?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(id) DO UPDATE SET scope_hash=excluded.scope_hash, enabled=1, revoked=NULL
          WHERE actor=excluded.actor AND actions=excluded.actions AND purpose=excluded.purpose AND destination=excluded.destination`)
          .run(s.id, s.actor, canonical([...s.actions].sort()), s.purpose, s.destination, hash, Date.now());
        if (!changed.changes) throw new AppError('action_conflict');
        return {};
      }
    }, 'high', () => true, policy);
    gateway.register('system.grant.disable', {
      schema: z.strictObject({ id: identifier }), risk: 'reversible', describe: s => '停用自動執行授權 ' + s.id,
      run: ({ id }) => {
        const row = store.db.prepare('UPDATE automation_grants SET enabled=0, revoked=? WHERE id=? AND enabled=1 RETURNING *')
          .get(Date.now(), id) as Row | undefined;
        if (!row) throw new AppError('action_conflict');
        return { undo: spec(row) };
      },
      undo: async value => { await gateway.submit(owner, 'system.grant.enable', specification.parse(value)); }
    }, 'reversible');
  }

  private hash(s: Spec) {
    const actions = [...s.actions].sort();
    const revisions = actions.map(name => this.revision(name,s.destination));
    if (revisions.some(r => r === undefined)) return;
    return sha256(canonical([policy, s.id, s.actor, actions, s.purpose, s.destination, revisions]));
  }

  require(actor: string, name: string, destination: string | undefined) {
    const rows = this.store.db.prepare('SELECT * FROM automation_grants WHERE actor=? AND destination=? AND enabled=1 AND revoked IS NULL ORDER BY id')
      .all(actor, destination ?? null) as Row[];
    for (const row of rows) {
      const s = spec(row);
      if (s.actions.includes(name) && this.hash(s) === row.scope_hash) return row.id;
    }
    throw new AppError('grant_missing');
  }
}
