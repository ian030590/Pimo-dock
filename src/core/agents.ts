import { randomUUID } from 'node:crypto';
import { actionName, identifier } from '../config.ts';
import { sha256, transaction } from '../db/index.ts';
import type { Store } from './store.ts';
import { token } from './crypto.ts';
import { AppError } from './errors.ts';

export type Owner = { id: 'owner'; kind: 'owner'; useBank?: () => boolean };
export type ModuleActor = { id: `module:${string}`; kind: 'module'; actions: string[] };
export type Actor = ModuleActor | Owner | { id: string; kind: 'agent'; actions: string[] } |
  { id: 'system:delivery'; kind: 'system' };
export const owner = { id: 'owner', kind: 'owner' } as const;

export function createAgent(store: Store, name: string, actions: string[]) {
  if (!identifier.safeParse(name).success || actions.length === 0 || actions.some(action =>
    !actionName.safeParse(action).success || action.startsWith('system.'))) {
    throw new Error('代理程式名稱或動作範圍有誤。請填寫名稱及至少一個允許的動作。');
  }
  const secret = token();
  transaction(store.db, () => {
    if (store.db.prepare('SELECT 1 FROM agents WHERE name = ? AND revoked IS NULL').get(name)) {
      throw new Error('已有同名的代理程式使用中。請改用其他名稱或先撤銷舊權杖。');
    }
    store.db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, NULL)')
      .run('agent:' + randomUUID(), name, sha256(secret), JSON.stringify([...new Set(actions)]));
    store.audit.append({ actor: 'owner', action: 'system.agent.create', risk: 'high', transition: 'created', payload_hash: null, summary: `建立代理程式 ${name}` });
  });
  return secret;
}

export function revokeAgent(store: Store, name: string) {
  transaction(store.db, () => {
    if (!store.db.prepare('UPDATE agents SET revoked = ? WHERE name = ? AND revoked IS NULL').run(Date.now(), name).changes) {
      throw new Error('找不到這個仍在使用中的代理程式。請用 pm agent list 確認名稱。');
    }
    store.audit.append({ actor: 'owner', action: 'system.agent.revoke', risk: 'high', transition: 'revoked', payload_hash: null, summary: `撤銷代理程式 ${name} 的權杖` });
  });
}

export function listAgents(store: Store) {
  return store.db.prepare('SELECT id, name, actions, revoked FROM agents ORDER BY name, revoked').all()
    .map(row => ({ ...row, actions: JSON.parse(String(row.actions)) as string[] }));
}

export function authenticateAgent(store: Store, header: string): Actor {
  const secret = /^Bearer ([\w-]{43})$/i.exec(header)?.[1];
  const row = secret && store.db.prepare('SELECT id, actions FROM agents WHERE hash = ? AND revoked IS NULL').get(sha256(secret));
  if (!row) throw new AppError('unauthorized');
  return { kind: 'agent', id: String(row.id), actions: JSON.parse(String(row.actions)) as string[] };
}
