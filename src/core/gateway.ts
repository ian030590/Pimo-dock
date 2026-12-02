import { Grants } from './grants.ts';
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import { owner, type Actor, type Owner } from './agents.ts';
import type { Store } from './store.ts';
import { actionName } from '../config.ts';
import { sha256, transaction } from '../db/index.ts';
import { canonical, derive, seal, unseal, withinJsonDepth } from './crypto.ts';
import { AppError, errorBody, errorCode, logFailure } from './errors.ts';
import type { ErrorCode } from './errors.ts';
import { activationAction } from '../deployment/ticket.ts';

const day = 24 * 60 * 60 * 1000;
const risks = ['read', 'reversible', 'high', 'forbidden'] as const;
const definiteFailures = new Set<ErrorCode>([
  'food_response', 'food_nutrition', 'auth_expired', 'permission_missing', 'rate_limited', 'grant_missing', 'blocked_host', 'invalid_input', 'older_release', 'action_disabled', 'action_conflict'
]);
const actionResultLimit = 64 * 1024;
const bankActions = new Set(['finance.import', 'finance.edit', 'finance.month']);

function quickBankAccess(name: string, actor?: Actor) {
  if (name !== 'quick.today' && name !== 'quick.month') return;
  if (actor?.kind === 'agent') return () => true;
  if (actor?.kind === 'owner') return actor.useBank;
}

function requireBank(actor: Actor, name: string) {
  if (bankActions.has(name) && actor.kind === 'owner' && !actor.useBank?.()) throw new AppError('bank_locked');
}

export type Risk = typeof risks[number];
export type State = 'pending' | 'scheduled' | 'executing' | 'succeeded' | 'failed' | 'rejected' | 'cancelled' | 'expired' | 'needs_attention';

export function strictRisk(...values: unknown[]): Risk {
  const levels = values.map(value => {
    const index = risks.indexOf(value as Risk);
    return index < 0 ? 2 : index;
  });
  return risks[Math.max(...levels)];
}

export type Action<T = unknown> = {
  schema: ZodType<T>;
  risk?: unknown;
  describe: (input: T) => string;
  run: (input: T, id: string, useBank?: () => boolean, actor?: Actor) => { result?: unknown; undo?: unknown } | Promise<{ result?: unknown; undo?: unknown }>;
  pendingCreated?: () => void;
  undo?: (undo: unknown) => void | Promise<void>;
  // Return the trusted destination for this payload, or undefined for an ineligible effect.
  automationScope?: string | ((input: T) => string | undefined);
  redact?: string[];
};

type Definition = Omit<Action, 'risk'> & { risk: Risk; available: () => boolean; revision: string };
type Row = {
  id: string; actor: string; name: string; risk: Risk; state: State;
  payload: string; payload_hash: string; summary: string; request_key: string | null;
  created: number; due: number | null; result: string | null; error: ReturnType<typeof errorCode> | null;
  undo_data: string | null; undo_state: string | null;
};

function scrub(value: string, secrets: string[]) {
  for (const secret of secrets) if (secret) value = value.replaceAll(secret, '[已隱藏]');
  return value;
}

function redact(input: unknown, fields: string[], secrets: string[], collect = true): unknown {
  if (typeof input === 'string') return collect ? input : scrub(input, secrets);
  if (Array.isArray(input)) return input.map(value => redact(value, fields, secrets, collect));
  if (input && typeof input === 'object') {
    return Object.fromEntries(Object.entries(input).map(([key, value]) => {
      if (fields.includes(key)) {
        if (collect) secrets.push(...leaves(value));
        return [key, '[已隱藏]'];
      }
      return [collect ? key : scrub(key, secrets), redact(value, fields, secrets, collect)];
    }));
  }
  if (!collect && input !== null && secrets.includes(String(input))) return '[已隱藏]';
  return input;
}

function leaves(value: unknown): string[] {
  if (value && typeof value === 'object') return Object.values(value).flatMap(leaves);
  return value === null || value === undefined ? [] : [String(value)];
}

function serializeResult(definition: Definition, data: unknown, result: unknown) {
  if (result === undefined) return null;
  const secrets: string[] = [];
  redact(data, definition.redact ?? [], secrets);
  return canonical(redact(JSON.parse(canonical(result)), definition.redact ?? [], secrets, false));
}

export class Gateway {
  private store: Store;
  readonly grants: Grants;
  onPending?: (name: string) => Promise<void>;
  private delay: number;
  private key: Buffer;
  private definitions = new Map<string, Definition>();
  private deferredResults = new Map<string, unknown>();

  constructor(store: Store, approvalDelay: number) {
    this.store = store;
    this.delay = approvalDelay;
    this.key = derive(store.key, 'actions');
    this.grants = new Grants(store, this, (name,destination) => {
      const d = this.definitions.get(name);
      return d?.automationScope && (typeof d.automationScope !== 'string' || d.automationScope === destination) ? d.revision : undefined;
    });
  }

  register<T>(name: string, action: Action<T>, manifestRisk: unknown, available = () => true, revision = '1') {
    const risk = strictRisk(action.risk, manifestRisk);
    if (!actionName.safeParse(name).success || this.definitions.has(name) || risk === 'forbidden' ||
        (risk === 'reversible' && typeof action.undo !== 'function')) throw new Error('動作名稱重複、動作禁止執行，或缺少復原方法。');
    this.definitions.set(name, { ...action as Action, risk, available, revision });
  }

  has(name: string) {
    return this.definitions.has(name);
  }

  private row(id: string): Row {
    const row = this.store.db.prepare('SELECT * FROM actions WHERE id = ?').get(id) as Row | undefined;
    if (!row) throw new AppError('not_found');
    return row;
  }

  private visible(row: Row, immediate?: { result: unknown }) {
    return { id: row.id, actor: row.actor, name: row.name, risk: row.risk, state: row.state, payloadHash: row.payload_hash,
      summary: row.summary, created: row.created, due: row.due,
      result: immediate ? immediate.result : row.result === null ? null : JSON.parse(unseal(this.key, row.id + ':result', row.result)) as unknown,
      resultRetained: row.result !== null, error: row.error,
      failure: row.error ? errorBody(row.error, row.id, row.state === 'needs_attention' || row.undo_state === 'needs_attention').body : null,
      undoState: row.undo_state, canUndo: row.state === 'succeeded' && row.undo_data !== null && row.undo_state === null };
  }

  private definition(name: string) {
    const definition = this.definitions.get(name);
    if (!definition?.available()) throw new AppError('action_disabled');
    return definition;
  }

  async read(name: string, input?: unknown, actor: Owner = owner) {
    const definition = this.definition(name);
    if (definition.risk !== 'read') throw new AppError('forbidden');
    requireBank(actor, name);
    if (!withinJsonDepth(input)) throw new AppError('invalid_input');
    let parsed = definition.schema.safeParse(input === undefined ? null : input);
    if (!parsed.success && input === undefined) parsed = definition.schema.safeParse({});
    if (!parsed.success) throw new AppError('invalid_input');
    const { result } = await definition.run(parsed.data, randomUUID(), quickBankAccess(name, actor));
    const json = serializeResult(definition, parsed.data, result);
    return json === null ? null : JSON.parse(json);
  }

  private note(row: Row, actor: string, transition: string) {
    this.store.audit.append({ actor, action: row.name, risk: row.risk, transition, payload_hash: row.payload_hash, summary: row.summary });
  }

  private transition(row: Row, state: State, actor: string, due: number | null = null, reason?: string) {
    this.store.db.prepare('UPDATE actions SET state = ?, due = ? WHERE id = ?').run(state, due, row.id);
    if (reason) {
      this.store.db.prepare('UPDATE deployments SET reason = ? WHERE action_id = ?').run(reason, row.id);
    }
    this.note(reason ? { ...row, summary: row.summary + '。' + reason } : row, actor, `${row.state} → ${state}`);
  }

  private moduleGrant(actor: Actor | undefined, name: string, definition: Definition, input: unknown) {
    if (actor?.kind !== 'module') return;
    const moduleId = actor.id.slice('module:'.length);
    if (this.store.db.prepare('SELECT enabled FROM module_state WHERE id=?').get(moduleId)?.enabled === 0) {
      throw new AppError('action_disabled');
    }
    if (definition.risk === 'high' || !name.startsWith(moduleId + '.')) {
      return this.grants.require(actor.id, name, typeof definition.automationScope === 'string' ? definition.automationScope : definition.automationScope?.(input));
    }
  }

  async submit(actor: Actor, name: string, input: unknown, requestKey?: string) {
    if (actor.kind === 'agent' && (name.startsWith('system.') || !actor.actions.includes(name))) throw new AppError('forbidden');
    if (name.startsWith('system.grant.') && actor.kind !== 'owner') throw new AppError('forbidden');
    if (actor.kind === 'module' && !name.startsWith('system.') && !name.startsWith('connector.') &&
        (!name.startsWith(actor.id.slice('module:'.length) + '.') || !actor.actions.includes(name))) throw new AppError('forbidden');
    if (name === activationAction && actor.kind !== 'system') throw new AppError('forbidden');
    requireBank(actor, name);
    if (!withinJsonDepth(input)) throw new AppError('invalid_input');
    const decoded = canonical(input);
    const hash = sha256(canonical([name, JSON.parse(decoded)]));
    const find = () => requestKey === undefined ? undefined : this.store.db.prepare('SELECT * FROM actions WHERE actor = ? AND request_key = ?')
      .get(actor.id, requestKey) as Row | undefined;
    const replay = (row: Row) => {
      if (row.payload_hash !== hash) throw new AppError('idempotency_conflict');
      return this.visible(row);
    };
    const previous = find();
    if (previous && actor.kind !== 'module') return replay(previous);
    const definition = this.definition(name);
    const parsed = definition.schema.safeParse(JSON.parse(decoded));
    if (!parsed.success) throw new AppError('invalid_input');
    const grant = this.moduleGrant(actor, name, definition, parsed.data);
    if (previous) return replay(previous);
    const secrets: string[] = [];
    const validated = JSON.parse(canonical(parsed.data)) as unknown;
    const summaryInput = redact(validated, definition.redact ?? [], secrets);
    const description = scrub(definition.describe(summaryInput), secrets);
    const summary = (grant ? `授權 ${grant} · ${description}` : description).slice(0, 1000);
    const preview = redact(summaryInput, [], secrets, false);
    const id = randomUUID();
    const initial = definition.risk === 'high' && !grant ? 'pending' : 'executing';
    const result = transaction(this.store.db, () => {
      const existing = find();
      if (existing) return replay(existing);
      this.store.db.prepare('INSERT INTO actions(id, actor, name, risk, state, payload, payload_hash, summary, request_key, created, due) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, actor.id, name, definition.risk, initial,
          seal(this.key, id, canonical([definition.revision, JSON.parse(decoded), validated, preview])), hash, summary, requestKey ?? null, Date.now(),
          initial === 'pending' ? Date.now() + day : null);
      const row = this.row(id);
      this.note(row, actor.id, initial);
      if (initial === 'pending' && definition.pendingCreated) {
        definition.pendingCreated();
        return this.visible(this.row(id));
      }
      return this.visible(row);
    });
    if (result.id === id && result.state === 'pending') void this.onPending?.(name).catch(() => {});
    return result.id === id && initial === 'executing' ? this.execute(this.row(id), actor) : result;
  }

  get(actor: Actor, id: string) {
    const row = this.row(id);
    if ((actor.kind === 'agent' || actor.kind === 'module') && row.actor !== actor.id) throw new AppError('not_found');
    requireBank(actor, row.name);
    const status = actor.kind === 'owner' && row.risk === 'high' ? this.approval(row) : this.visible(row);
    if (!this.deferredResults.has(id)) return status;
    const result = this.deferredResults.get(id);
    this.deferredResults.delete(id);
    return { ...status, result };
  }

  private approval(row: Row) {
    const [, , , input] = this.payload(row);
    return { ...this.visible(row), input };
  }

  pendingCount() {
    return Number(this.store.db.prepare("SELECT count(*) AS n FROM actions WHERE state='pending' AND due > ?").get(Date.now())!.n);
  }

  listApprovals(includeDeploymentResults = false) {
    this.expire();
    const active = this.store.db.prepare("SELECT * FROM actions WHERE state IN ('pending', 'scheduled') ORDER BY created DESC LIMIT 100").all();
    const recent = includeDeploymentResults ? this.store.db.prepare(`SELECT a.*, d.reason FROM deployments d JOIN actions a ON a.id = d.action_id
      WHERE d.state = 'failed' AND d.reason IS NOT NULL AND a.state != 'cancelled' ORDER BY d.updated_at DESC LIMIT 10`).all() : [];
    return [...active, ...recent].map(row => ({ ...this.approval(row as Row), reason: row.reason ?? null }));
  }

  approve(id: string, payloadHash: string, stepUpUntil: number) {
    if (stepUpUntil <= Date.now()) throw new AppError('step_up');
    this.expire();
    return transaction(this.store.db, () => {
      const row = this.row(id);
      if (row.state !== 'pending' || row.due === null || row.due <= Date.now()) throw new AppError('action_conflict');
      if (row.payload_hash !== payloadHash) throw new AppError('hash_mismatch');
      this.executionInput(row, this.definition(row.name));
      this.transition(row, 'scheduled', 'owner', Date.now() + this.delay);
      return this.visible(this.row(id));
    });
  }

  decide(id: string, decision: 'reject' | 'cancel') {
    this.expire();
    return transaction(this.store.db, () => {
      const row = this.row(id);
      if (row.state !== (decision === 'reject' ? 'pending' : 'scheduled') || row.due === null || row.due <= Date.now()) {
        throw new AppError('action_conflict');
      }
      this.transition(row, decision === 'reject' ? 'rejected' : 'cancelled', 'owner');
      return this.visible(this.row(id));
    });
  }

  // The caller holds the transaction that changes the deployment.
  finishDeployment(id: string, state: 'cancelled' | 'failed', reason: string) {
    const row = this.row(id);
    if (row.name !== activationAction || row.actor !== 'system:delivery') throw new AppError('action_conflict');
    if (state === 'failed') this.store.db.prepare("UPDATE actions SET error = 'older_release' WHERE id = ?").run(id);
    this.transition(row, state, 'system:delivery', null, reason);
  }

  private expire() {
    if (!this.store.db.prepare("SELECT 1 FROM actions WHERE state = 'pending' AND due <= ? LIMIT 1").get(Date.now())) return;
    transaction(this.store.db, () => {
      const rows = this.store.db.prepare("SELECT * FROM actions WHERE state = 'pending' AND due <= ?").all(Date.now()) as Row[];
      for (const row of rows) this.transition(row, 'expired', 'system');
    });
  }

  recover() {
    transaction(this.store.db, () => {
      const rows = this.store.db.prepare("SELECT * FROM actions WHERE state = 'executing' OR undo_state = 'executing'").all() as Row[];
      for (const row of rows) {
        if (row.undo_state === 'executing') this.store.db.prepare("UPDATE actions SET undo_state = 'needs_attention' WHERE id = ?").run(row.id);
        this.store.db.prepare("UPDATE actions SET error = 'internal' WHERE id = ?").run(row.id);
        this.transition(row, 'needs_attention', 'system');
      }
    });
  }

  async tick() {
    this.expire();
    const ids = this.store.db.prepare("SELECT id FROM actions WHERE state = 'scheduled' AND due <= ? ORDER BY due LIMIT 50").all(Date.now());
    for (const { id } of ids) {
      const claimed = transaction(this.store.db, () => {
        const row = this.row(String(id));
        if (row.state !== 'scheduled' || row.due === null || row.due > Date.now()) return;
        this.transition(row, 'executing', 'system');
        return this.row(row.id);
      });
      if (claimed) {
        const receipt = await this.execute(claimed);
        if (receipt.state === 'succeeded' && !receipt.resultRetained && receipt.result !== null) {
          // shortcut: one-time delivery lives in this process, add a result channel if durable delivery is required.
          if (this.deferredResults.size >= 16) this.deferredResults.delete(this.deferredResults.keys().next().value!);
          this.deferredResults.set(claimed.id, receipt.result);
          setTimeout(() => this.deferredResults.delete(claimed.id), 60_000).unref();
        }
      }
    }
  }

  private payload(row: Row) {
    return JSON.parse(unseal(this.key, row.id, row.payload)) as [string, unknown, unknown, unknown];
  }

  private executionInput(row: Row, definition: Definition) {
    const [revision, input, validated] = this.payload(row);
    if (revision !== definition.revision || row.payload_hash !== sha256(canonical([row.name, input])) ||
        risks.indexOf(definition.risk) > risks.indexOf(row.risk)) throw new AppError('action_conflict');
    return validated;
  }

  private async execute(row: Row, actor?: Actor): Promise<ReturnType<Gateway['visible']>> {
    let phase: 'prepare' | 'run' | 'persist' = 'prepare';
    try {
      const definition = this.definition(row.name);
      const data = this.executionInput(row, definition);
      this.moduleGrant(actor, row.name, definition, data);
      phase = 'run';
      const outcome = await definition.run(data, row.id, quickBankAccess(row.name, actor), actor);
      phase = 'persist';
      const result = serializeResult(definition, data, outcome.result);
      const response = { result: result === null ? null : JSON.parse(result) as unknown };
      const retained = row.risk !== 'read' && result !== null && Buffer.byteLength(result) <= actionResultLimit
        ? seal(this.key, row.id + ':result', result) : null;
      const undo = row.risk === 'reversible' ? seal(this.key, row.id + ':undo', canonical(outcome.undo)) : null;
      const cancelled = transaction(this.store.db, () => {
        if (row.name === activationAction && this.row(row.id).state === 'cancelled') return this.visible(this.row(row.id));
        this.store.db.prepare('UPDATE actions SET result = ?, undo_data = ? WHERE id = ?').run(retained, undo, row.id);
        this.transition(row, 'succeeded', 'system');
      });
      if (cancelled) return cancelled;
      return this.visible({ ...row, state: 'succeeded', due: null, result: retained, undo_data: undo }, response);
    } catch (error) {
      const code = errorCode(error);
      const uncertain = row.risk !== 'read' && (phase === 'persist' ||
        (phase === 'run' && (!definiteFailures.has(code) || (error instanceof AppError && error.outcomeUncertain))));
      let state: State = uncertain ? 'needs_attention' : 'failed';
      if (code === 'internal') logFailure(uncertain ? 'action_needs_attention' : 'action_failed', row.id);
      try {
        const cancelled = transaction(this.store.db, () => {
          if (row.name === activationAction && this.row(row.id).state === 'cancelled') return this.visible(this.row(row.id));
          this.store.db.prepare('UPDATE actions SET error = ? WHERE id = ?').run(code, row.id);
          this.transition(row, state, 'system', null, code === 'older_release' ? errorBody(code, row.id).body.what : undefined);
        });
        if (cancelled) return cancelled;
      } catch {
        logFailure('action_outcome_not_recorded', row.id);
        if (row.risk !== 'read' && phase !== 'prepare') state = 'needs_attention';
      }
      return this.visible({ ...row, state, due: null, error: code });
    }
  }

  async undo(id: string, actor: Owner = owner) {
    const { row, undo, data } = transaction(this.store.db, () => {
      const row = this.row(id);
      requireBank(actor, row.name);
      if (row.state !== 'succeeded' || !row.undo_data || row.undo_state !== null) throw new AppError('action_conflict');
      const definition = this.definition(row.name);
      if (definition.risk !== 'reversible' || !definition.undo) throw new AppError('action_conflict');
      this.executionInput(row, definition);
      const data: unknown = JSON.parse(unseal(this.key, row.id + ':undo', row.undo_data));
      this.store.db.prepare("UPDATE actions SET undo_state = 'executing' WHERE id = ?").run(id);
      this.note(row, 'owner', 'undo → executing');
      return { row, undo: definition.undo, data };
    });
    let code: ReturnType<typeof errorCode> | null = null;
    try {
      await undo(data);
    } catch (error) {
      code = errorCode(error);
      if (code === 'internal') logFailure('undo_failed', id);
    }
    transaction(this.store.db, () => {
      const state = code ? 'needs_attention' : 'succeeded';
      this.store.db.prepare('UPDATE actions SET undo_state = ?, undo_data = NULL, error = ? WHERE id = ?').run(state, code, id);
      this.note(row, 'system', `undo → ${state}`);
    });
    return this.visible(this.row(id));
  }
}
