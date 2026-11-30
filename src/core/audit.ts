import { createHmac } from 'node:crypto';
import type { DatabaseSync } from '../db/index.ts';
import { canonical, derive, equal } from './crypto.ts';

type Event = { actor: string; action: string; risk: string; transition: string; payload_hash: string | null; summary: string };
type Row = Event & { seq: number; time: number; mac: string };
type Head = { seq: number; mac: string; signature: string };
const broken = '操作紀錄驗證失敗。請先保留現有資料，並從已驗證的備份確認原始紀錄。';

export class Audit {
  private db: DatabaseSync;
  private key: Buffer;

  constructor(db: DatabaseSync, master: Buffer, namespace = 'pimo') {
    this.db = db;
    this.key = derive(master, 'audit', namespace);
  }

  private sign(...fields: unknown[]) {
    return createHmac('sha256', this.key).update(canonical(fields)).digest('hex');
  }

  private head(): Head {
    const row = this.db.prepare('SELECT seq, mac, signature FROM audit_head WHERE singleton = 1').get() as Head | undefined;
    if (!row || !equal(row.signature, this.sign('head', row.seq, row.mac))) throw new Error(broken);
    return row;
  }

  initialize() {
    this.db.prepare('INSERT INTO audit_head VALUES (1, 0, ?, ?)').run('', this.sign('head', 0, ''));
  }

  // The caller's transaction commits the event, its head, and the state transition together.
  append(event: Event) {
    const head = this.head();
    const seq = head.seq + 1;
    const time = Date.now();
    const mac = this.sign('event', head.mac, seq, time, event);
    this.db.prepare('INSERT INTO audit VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(seq, time, event.actor, event.action, event.risk, event.transition, event.payload_hash, event.summary, mac);
    this.db.prepare('UPDATE audit_head SET seq = ?, mac = ?, signature = ? WHERE singleton = 1')
      .run(seq, mac, this.sign('head', seq, mac));
  }

  verify() {
    const head = this.head();
    let previous = '';
    let expected = 0;
    for (const row of this.db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) {
      const { seq, time, mac, ...event } = row as Row;
      expected += 1;
      if (seq !== expected || !equal(mac, this.sign('event', previous, seq, time, event))) throw new Error(broken);
      previous = mac;
    }
    if (head.seq !== expected || !equal(head.mac, previous)) throw new Error(broken);
    return expected;
  }

  resign() {
    this.db.exec('DROP TRIGGER audit_no_update');
    let seq = 0, mac = '';
    for (const row of this.db.prepare('SELECT * FROM audit ORDER BY seq').iterate()) {
      const { seq: number, time, mac: _old, ...event } = row as Row;
      seq = number;
      mac = this.sign('event', mac, seq, time, event);
      this.db.prepare('UPDATE audit SET mac=? WHERE seq=?').run(mac, seq);
    }
    this.db.prepare('UPDATE audit_head SET seq=?, mac=?, signature=? WHERE singleton=1').run(seq, mac, this.sign('head', seq, mac));
    this.db.exec("CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'append only'); END");
  }

  list(before: number) {
    return this.db.prepare('SELECT seq, time, actor, action, risk, transition, payload_hash, summary FROM audit WHERE seq < ? ORDER BY seq DESC LIMIT 100').all(before);
  }
}
