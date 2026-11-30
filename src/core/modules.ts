import { loadReading } from '../../modules/bible/reading.ts';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { actionName, containsPath, identifier } from '../config.ts';
import { migrateModule, useModuleDb } from '../db/module-db.ts';
import type { ModuleDb } from '../db/module-db.ts';
import { AppError } from './errors.ts';
import { strictRisk } from './gateway.ts';
import type { Action, Gateway } from './gateway.ts';
import type { Store } from './store.ts';

const declaration = z.union([actionName.transform(name => ({ name, risk: undefined as string | undefined })),
  z.object({ name: actionName, risk: z.unknown().optional() })]);
const moduleManifest = z.object({
  id: identifier,
  name: z.string().min(1).max(100),
  group: z.enum(['今天', '生活', '工作', '學習']),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/),
  provides: z.object({ actions: z.array(declaration).max(100) }),
  schedules: z.array(z.strictObject({
    action: actionName, at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    zone: z.literal('Asia/Taipei'), maxLateMinutes: z.int().nonnegative()
  })).optional(),
  uses: z.array(actionName).optional(),
  migrations: z.string().regex(/^\.\/[a-zA-Z0-9_-]+$/).optional(),
  capabilities: z.object({ readOnly: z.boolean().default(false) }).optional()
});

export type Context = { db: ModuleDb; reading?: ReturnType<typeof loadReading>; calendarDestination?: string; useBank?: () => boolean; submit?: (name: string, input: unknown, key: string) => Promise<void> };
export type ModuleAction<T = unknown> = Omit<Action<T>, 'run' | 'undo'> & {
  run: (input: T, ctx: Context) => ReturnType<Action<T>['run']>;
  undo?: (undo: unknown, ctx: Context) => void | Promise<void>;
};
type Pending = (db: ModuleDb, now: number, destination: string) => { day: string; rev: number }[];
type Listing = { id: string; name: string; group?: string; version?: string; error?: string };

export function localEntry(root: string, name: string) {
  const result = realpathSync(join(root, name));
  if (!containsPath(root, result) || result === root) throw new Error('檔案必須位於模組目錄內。');
  return result;
}

export class Modules {
  private store: Store;
  private gateway: Gateway;
  readonly schedules = new Map<string, NonNullable<z.infer<typeof moduleManifest>['schedules']>>();
  private pendingReaders = new Map<string, Pending>();
  private entries = new Map<string, Listing>();

  private calendar: () => string | undefined;

  constructor(store: Store, gateway: Gateway, calendar = (): string | undefined => undefined) {
    this.calendar = calendar;
    this.store = store;
    this.gateway = gateway;
    for (const enabled of [true, false]) {
      gateway.register(enabled ? 'system.module.enable' : 'system.module.disable', {
        schema: z.object({ id: identifier }).strict(), risk: 'reversible',
        describe: ({ id }) => enabled ? `啟用模組 ${id}` : `停用模組 ${id}`,
        run: ({ id }) => {
          const previous = this.enabled(id);
          this.setEnabled(id, enabled);
          return { result: { id, enabled }, undo: { id, enabled: previous } };
        },
        undo: value => {
          const previous = z.object({ id: identifier, enabled: z.boolean() }).parse(value);
          this.setEnabled(previous.id, previous.enabled);
        }
      }, 'reversible');
    }
  }

  hasPending(id: string) { return this.pendingReaders.has(id); }

  async pending(id: string, now: number, destination: string) {
    const read = this.pendingReaders.get(id);
    return read && this.enabled(id) ? useModuleDb(this.store.path, id, true, db => read(db, now, destination)) : [];
  }

  enabled(id: string) {
    return this.store.db.prepare('SELECT enabled FROM module_state WHERE id = ?').get(id)?.enabled !== 0;
  }

  private setEnabled(id: string, enabled: boolean) {
    const entry = this.entries.get(id);
    if (!entry) throw new AppError('not_found');
    if (entry.error) throw new AppError('action_disabled');
    this.store.db.prepare('INSERT INTO module_state VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled')
      .run(id, Number(enabled));
  }

  list() {
    return Array.from(this.entries.values(), entry => ({ ...entry, enabled: !entry.error && this.enabled(entry.id) }));
  }

  async load(root: string, loadConnector: (folder: string, id: string) => Listing, bibleDataDir = join(root,'bible/data')) {
    let folders;
    try {
      folders = readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error('無法讀取模組目錄。請確認服務帳號可讀取 PM_MODULES_DIR。');
    }
    for (const entry of folders.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!identifier.safeParse(entry.name).success || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      try {
        if (entry.isSymbolicLink()) throw new Error('模組目錄不可使用連結。');
        const folder = localEntry(root, entry.name);
        const files = readdirSync(folder);
        if (files.includes('connector.json') && !files.includes('module.json')) {
          this.entries.set(entry.name, loadConnector(folder, entry.name));
        } else {
          if (files.includes('connector.json')) throw new Error('每個目錄只能提供一種宣告。');
          this.entries.set(entry.name, await this.loadModule(folder, entry.name, bibleDataDir));
        }
      } catch {
        this.entries.set(entry.name, { id: entry.name, name: entry.name, error: '模組載入失敗。請維護人員確認宣告、程式及資料庫版本。' });
      }
    }
  }

  private async loadModule(folder: string, id: string, bibleDataDir: string): Promise<Listing> {
    const manifest = moduleManifest.parse(JSON.parse(readFileSync(localEntry(folder, 'module.json'), 'utf8')));
    if (manifest.id !== id || ['system', 'connector'].includes(id)) throw new Error('模組名稱與目錄不符，或使用了保留名稱。');
    const file = localEntry(folder, 'index.ts');
    const loaded = await import(pathToFileURL(file).href) as { actions?: Record<string, ModuleAction>; pending?: Pending };
    const reading = id === 'bible' ? loadReading(bibleDataDir) : undefined;
    const declared = new Set<string>();
    const actions = manifest.provides.actions.map(({ name, risk }) => {
      const action = loaded.actions && Object.hasOwn(loaded.actions, name) ? loaded.actions[name] : undefined;
      if (!name.startsWith(id + '.') || declared.has(name) || this.gateway.has(name) || !action ||
          !(action.schema instanceof z.ZodType) || typeof action.run !== 'function' || typeof action.describe !== 'function' ||
          (action.redact !== undefined && !z.array(z.string().min(1)).safeParse(action.redact).success)) {
        throw new Error('模組的動作宣告有誤或名稱重複。');
      }
      declared.add(name);
      const effectiveRisk = strictRisk(action.risk, risk);
      if (effectiveRisk === 'forbidden' || (manifest.capabilities?.readOnly && effectiveRisk !== 'read') ||
          (effectiveRisk === 'reversible' && typeof action.undo !== 'function')) throw new Error('模組的動作權限或復原方法不符。');
      return { name, action, effectiveRisk };
    });
    if (manifest.schedules?.some(s => !declared.has(s.action))) throw new Error('排程必須使用模組自己的動作。');
    const migrations = manifest.migrations ? this.migrations(folder, manifest.migrations) : [];
    migrateModule(this.store.path, id, migrations);
    for (const { name, action, effectiveRisk } of actions) {
      const undo = action.undo;
      this.gateway.register(name, {
        ...action, risk: effectiveRisk,
        run: (input, _, useBank, actor) => useModuleDb(this.store.path, id, effectiveRisk === 'read', db => {
          const calendarDestination = id === 'bible' && ['bible.save', 'bible.clear'].includes(name) ? this.calendar() : undefined;
          if (calendarDestination && actor?.kind !== 'owner') throw new AppError('forbidden');
          return action.run(input, {
            db, reading, useBank, calendarDestination,
            submit: actor?.kind === 'module' && actor.id === 'module:' + id ? async (target, value, key) => {
              if (!manifest.uses?.includes(target)) throw new AppError('forbidden');
              const receipt = await this.gateway.submit(actor, target, value, key);
              if (receipt.state !== 'succeeded') throw new AppError(receipt.error ?? 'action_conflict', receipt.state === 'needs_attention');
            } : undefined
          });
        }),
        undo: undo && (data => useModuleDb(this.store.path, id, false, db => undo(data, { db, reading, calendarDestination: id === 'bible' ? this.calendar() : undefined })))
      }, effectiveRisk, () => this.enabled(id), manifest.version);
    }
    if (loaded.pending) this.pendingReaders.set(id, loaded.pending);
    if (manifest.schedules) this.schedules.set(id, manifest.schedules);
    return { id, name: manifest.name, group: manifest.group, version: manifest.version };
  }

  private migrations(folder: string, directory: string) {
    const path = localEntry(folder, directory);
    return readdirSync(path).filter(name => name.endsWith('.sql')).sort().map(name => {
      if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(name)) throw new Error('模組遷移檔名有誤。');
      const file = localEntry(path, name);
      if (dirname(file) !== path || !statSync(file).isFile()) throw new Error('模組遷移必須是一般檔案。');
      return { name, source: readFileSync(file, 'utf8') };
    });
  }
}
