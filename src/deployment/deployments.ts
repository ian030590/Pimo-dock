import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { AppError, errorBody } from '../core/errors.ts';
import type { Store } from '../core/store.ts';
import type { Gateway } from '../core/gateway.ts';
import { transaction } from '../db/index.ts';
import { archiveDigest, olderThanLive, compressedLimit, readBounded, releaseDigest, releaseLabel, releaseSha, verifyRelease } from './archive.ts';
import { activationAction, signTicket } from './ticket.ts';

const actor = { id: 'system:delivery', kind: 'system' } as const;
const details = z.object({ sha: z.string().regex(releaseSha), digest: z.string().regex(releaseDigest),
  title: z.string().max(240), version: z.string().max(64) });
type State = 'approved' | 'activating' | 'live' | 'rolled_back' | 'failed';

export function installedRelease() {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const file = new URL('../../PM_RELEASE.json', import.meta.url);
  const { sha, createdAt } = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const version = typeof createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt)
    ? releaseLabel(createdAt) : String(pkg.version);
  return { releaseSha: typeof sha === 'string' && releaseSha.test(sha) ? sha : null, version };
}

export class Deployments {
  constructor(privateStore: Store, gateway: Gateway, directory: string | undefined, liveManifest = new URL('../../PM_RELEASE.json', import.meta.url)) {
    this.store = privateStore;
    this.gateway = gateway;
    this.directory = directory;
    gateway.register(activationAction, {
      risk: 'high',
      schema: details,
      pendingCreated: () => this.supersede(),
      describe: input => '上線版本 ' + input.version + '（' + input.sha + '）。提交附註：' + (input.title || '無'),
      run: (input, actionId) => {
        const root = this.root();
        const row = this.store.db.prepare("SELECT digest FROM deployments WHERE sha = ? AND action_id = ? AND state = 'approved'")
          .get(input.sha, actionId);
        if (row?.digest !== input.digest) throw new AppError('action_conflict');
        let release;
        try { release = verifyRelease(readBounded(join(root, 'candidates', input.sha + '.tar.gz'), compressedLimit), input.sha); }
        catch { throw new AppError('action_conflict'); }
        if (release.digest !== input.digest) throw new AppError('action_conflict');
        if (olderThanLive(release.createdAt, liveManifest)) throw new AppError('older_release');
        const ticket = signTicket(this.store.key, { sha: input.sha, sha256: input.digest, actionId });
        const tickets = join(root, 'tickets');
        const temp = join(tickets, '.stage-' + randomUUID());
        writeFileSync(temp, JSON.stringify(ticket), { flag: 'wx', mode: 0o600 });
        try { linkSync(temp, join(tickets, actionId + '.json')); }
        finally { rmSync(temp, { force: true }); }
        return {};
      }
    }, 'high', () => directory !== undefined);
  }
  private store: Store;
  private gateway: Gateway;
  private directory: string | undefined;

  private root() {
    if (!this.directory) throw new AppError('action_disabled');
    return this.directory;
  }

  private supersede() {
    const db = this.store.db;
    // Pending approvals from before migration 7 only have a minute-resolution label.
    const legacy = db.prepare(`SELECT sha, digest, action_id FROM deployments WHERE release_created_at IS NULL
      AND state IN ('received','approved') AND action_id IS NOT NULL`).all();
    for (const row of legacy) {
      const sha = String(row.sha);
      const file = join(this.root(), 'candidates', sha + '.tar.gz');
      let release;
      try { release = verifyRelease(readBounded(file, compressedLimit), sha); }
      catch { /* An unverifiable archive cannot compete with a verified candidate. */ }
      if (release && release.digest === row.digest) {
        db.prepare('UPDATE deployments SET release_created_at = ? WHERE sha = ?').run(Date.parse(release.createdAt), sha);
      } else {
        this.gateway.finishDeployment(String(row.action_id), 'cancelled', '候選版本的封存檔驗證失敗，已取消上線');
      }
    }
    const [latest, ...older] = db.prepare(`SELECT d.version, a.id FROM deployments d JOIN actions a ON a.id = d.action_id
      WHERE d.state IN ('received','approved') ORDER BY d.release_created_at DESC, d.received_at DESC, a.rowid DESC`).all();
    for (const row of older) {
      this.gateway.finishDeployment(String(row.id), 'cancelled', '已有較新的版本 ' + latest.version + '，此版本不再上線');
    }
  }

  list() {
    return this.store.db.prepare(`
      SELECT d.sha, d.version, d.title, d.state, d.reason, d.received_at AS receivedAt,
             d.approved_at AS approvedAt, d.updated_at AS updatedAt, d.action_id AS actionId,
             a.state AS actionState, a.payload_hash AS payloadHash, a.due
      FROM deployments d LEFT JOIN actions a ON a.id = d.action_id ORDER BY d.received_at DESC LIMIT 50
    `).all();
  }

  async intake() {
    const root = this.root();
    const db = this.store.db;
    const inbox = join(root, 'inbox');
    const candidates = join(root, 'candidates');
    const cleanTerminal = () => {
      const terminal = db.prepare(`SELECT d.sha, a.id, a.state FROM deployments d JOIN actions a ON a.id = d.action_id
        WHERE d.state IN ('live','rolled_back','failed') OR a.state IN ('rejected','cancelled','expired','failed','needs_attention')`).all();
      for (const { sha, id, state } of terminal) {
        if (typeof sha === 'string' && releaseSha.test(sha)) rmSync(join(candidates, sha + '.tar.gz'), { force: true });
        if (state === 'cancelled' && typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)) rmSync(join(root, 'tickets', id + '.json'), { force: true });
      }
    };
    transaction(db, () => this.supersede());
    cleanTerminal();
    for (const name of readdirSync(inbox).filter(name => name.endsWith('.tar.gz')).sort()) {
      const file = join(inbox, name);
      const sha = name.slice(0, -7);
      let bytes, release;
      try {
        bytes = readBounded(file, compressedLimit);
        release = verifyRelease(bytes, sha);
      } catch {
        transaction(db, () => this.store.audit.append({ actor: actor.id, action: activationAction, risk: 'high',
          transition: 'candidate_rejected', payload_hash: null, summary: '候選封存檔不合規格，已刪除。' }));
        rmSync(file, { force: true });
        continue;
      }
      const existing = db.prepare('SELECT digest, action_id, state FROM deployments WHERE sha = ?').get(sha);
      if (existing && existing.digest !== release.digest) {
        transaction(db, () => this.store.audit.append({ actor: actor.id, action: activationAction, risk: 'high',
          transition: 'candidate_rejected', payload_hash: release.digest, summary: '相同版本 ' + sha + ' 的封存檔校驗值不同，已拒收。' }));
        rmSync(file, { force: true });
        continue;
      }
      if (existing && existing.state !== 'failed' && existing.state !== 'rolled_back' &&
          (existing.state !== 'received' || existing.action_id !== null)) {
        rmSync(file, { force: true });
        continue;
      }
      const destination = join(candidates, name);
      if (!existsSync(destination) && readdirSync(candidates).filter(name => name.endsWith('.tar.gz')).length >= 5) {
        transaction(db, () => this.store.audit.append({ actor: actor.id, action: activationAction, risk: 'high',
          transition: 'candidate_rejected', payload_hash: release.digest, summary: '已有五個候選版本，請先處理待核可的版本。' }));
        rmSync(file, { force: true });
        continue;
      }
      if (!existsSync(destination)) {
        const staged = join(candidates, '.' + randomUUID());
        writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600 });
        try { linkSync(staged, destination); }
        finally { rmSync(staged, { force: true }); }
      }
      if (archiveDigest(readBounded(destination, compressedLimit)) !== release.digest) {
        rmSync(file, { force: true });
        continue;
      }
      const { digest, title, version } = release;
      const now = Date.now();
      const ready = transaction(db, () => {
        db.prepare("INSERT OR IGNORE INTO deployments (sha,digest,title,version,state,received_at,updated_at,release_created_at) VALUES (?,?,?,?,'received',?,?,?)")
          .run(sha, digest, title, version, now, now, Date.parse(release.createdAt));
        db.prepare(`UPDATE deployments SET state = 'received', action_id = NULL, approved_at = NULL, reason = NULL,
          attempt = attempt + 1, received_at = ?, updated_at = ?
          WHERE sha = ? AND digest = ? AND state IN ('failed','rolled_back')`).run(now, now, sha, digest);
        return db.prepare("SELECT attempt FROM deployments WHERE sha = ? AND digest = ? AND state = 'received' AND action_id IS NULL")
          .get(sha, digest);
      });
      if (ready) {
        const action = await this.gateway.submit(actor, activationAction, { sha, digest, title, version }, sha + ':' + ready.attempt);
        if (db.prepare('SELECT action_id FROM deployments WHERE sha = ?').get(sha)?.action_id !== action.id) {
          throw new AppError('action_conflict');
        }
      }
      cleanTerminal();
      rmSync(file, { force: true });
    }
  }

  record(sha: string, hash: string, actionId: string, state: Exclude<State, 'approved'>, reason: string) {
    if (!releaseSha.test(sha) || !releaseDigest.test(hash) ||
        !['activating', 'live', 'rolled_back', 'failed'].includes(state) || reason.length > 500) throw new AppError('invalid_input');
    const db = this.store.db;
    transaction(db, () => {
      const previous = state === 'activating' ? 'approved' : 'activating';
      const changed = db.prepare(`UPDATE deployments SET state = ?, updated_at = ?, reason = ?
        WHERE sha = ? AND digest = ? AND action_id = ? AND state = ?
        AND EXISTS (SELECT 1 FROM actions WHERE id = ? AND actor = 'system:delivery' AND name = ? AND state = 'succeeded')`)
        .run(state, Date.now(), reason, sha, hash, actionId, previous, actionId, activationAction);
      if (!changed.changes) throw new AppError('action_conflict');
      if (state === 'failed' && reason === errorBody('older_release', actionId).body.what) {
        this.gateway.finishDeployment(actionId, 'failed', reason);
      }
      this.store.audit.append({ actor: actor.id, action: activationAction, risk: 'high', transition: state,
        payload_hash: hash, summary: sha + (reason ? ' ' + reason : '') });
    });
  }
}
