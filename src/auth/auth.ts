import { legacyName } from '../core/legacy.ts';
import { randomBytes, scryptSync } from 'node:crypto';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON, WebAuthnCredential } from '@simplewebauthn/server';
import type { Config } from '../config.ts';
import { sha256, transaction } from '../db/index.ts';
import type { Store } from '../core/store.ts';
import { equal, token } from '../core/crypto.ts';
import { AppError } from '../core/errors.ts';

const minute = 60_000;
const day = 24 * 60 * minute;
const idleLifetime = 180 * day;
const bankLifetime = 30 * day;
const challengeLifetime = 2 * minute;
const tokenLifetime = 15 * minute;
const ownerId = new TextEncoder().encode('pimo-owner');
const ownerHandles = [ownerId, Buffer.from(legacyName + '-owner')].map(id => Buffer.from(id).toString('base64url'));
const setupPurpose = { initial: 0, recovery: 1, device: 2 } as const;
type SetupPurpose = typeof setupPurpose[keyof typeof setupPurpose];
type AssertionKind = 'login' | 'step-up' | 'bank';
type Kind = 'setup' | AssertionKind;
type Credential = { id: string; public_key: Uint8Array; counter: number; transports: string };
type Session = { hash: string; step_up: number };
type PasskeyChallenge = { challenge: string };

export class Auth {
  private store: Store;
  private config: Config;

  constructor(store: Store, config: Config) {
    this.store = store;
    this.config = config;
  }

  configured() {
    return Boolean(this.store.db.prepare("SELECT 1 FROM settings WHERE key = 'enrolled'").get());
  }

  issueSetup() {
    return transaction(this.store.db, () => {
      if (this.configured()) throw new AppError('setup_closed');
      this.store.db.prepare('DELETE FROM setup_tokens WHERE purpose = ?').run(setupPurpose.initial);
      return this.newSetup(setupPurpose.initial);
    });
  }

  private newSetup(purpose: SetupPurpose) {
    const secret = token();
    this.store.db.prepare('DELETE FROM setup_tokens WHERE expires <= ?').run(Date.now());
    this.store.db.prepare('INSERT INTO setup_tokens(hash, expires, purpose) VALUES (?, ?, ?)')
      .run(sha256(secret), Date.now() + tokenLifetime, purpose);
    return secret;
  }

  private checkSetup(binding: string): SetupPurpose {
    const purpose = this.store.db.prepare('SELECT purpose FROM setup_tokens WHERE hash = ? AND expires > ?')
      .get(binding, Date.now())?.purpose;
    if (purpose === setupPurpose.initial && this.configured()) throw new AppError('setup_closed');
    if (purpose === setupPurpose.initial || purpose === setupPurpose.recovery || purpose === setupPurpose.device) return purpose;
    throw new AppError('auth_failed');
  }

  passkeys() {
    const rows = this.store.db.prepare('SELECT id, created, last_used AS lastUsed, transports FROM credentials ORDER BY created, id').all();
    return rows.map(row => ({ ...row, transports: JSON.parse(String(row.transports)) as string[] }));
  }

  issueDevice(session: Session) {
    this.requireStepUp(session);
    return transaction(this.store.db, () => {
      const secret = this.newSetup(setupPurpose.device);
      this.note('device_token_issued');
      return secret;
    });
  }

  deletePasskey(session: Session, id: string) {
    this.requireStepUp(session);
    transaction(this.store.db, () => {
      const db = this.store.db;
      if (!db.prepare('SELECT 1 FROM credentials WHERE id = ?').get(id)) throw new AppError('not_found');
      if (db.prepare('SELECT COUNT(*) AS total FROM credentials').get()?.total === 1) throw new AppError('last_passkey');
      db.prepare('DELETE FROM credentials WHERE id = ?').run(id);
      db.prepare('DELETE FROM sessions WHERE hash <> ?').run(session.hash);
      db.prepare('DELETE FROM setup_tokens WHERE purpose = ?').run(setupPurpose.device);
      db.exec('DELETE FROM challenges');
      this.note('passkey_deleted');
    });
  }

  private requireStepUp(session: Session) {
    if (session.step_up <= Date.now()) throw new AppError('step_up');
  }

  private credentials() {
    return this.store.db.prepare('SELECT * FROM credentials').all() as Credential[];
  }

  private saveChallenge(kind: Kind, binding: string, challenge: string) {
    const id = token();
    transaction(this.store.db, () => {
      this.store.db.prepare('DELETE FROM challenges WHERE expires <= ? OR (kind = ? AND binding = ?)')
        .run(Date.now(), kind, binding);
      this.store.db.prepare('INSERT INTO challenges VALUES (?, ?, ?, ?, ?)').run(id, challenge, kind, binding, Date.now() + challengeLifetime);
    });
    return id;
  }

  private takeChallenge(id: string, kind: Kind, binding: string): PasskeyChallenge {
    const row = this.store.db.prepare('DELETE FROM challenges WHERE id = ? AND kind = ? AND binding = ? AND expires > ? RETURNING challenge')
      .get(id, kind, binding, Date.now()) as PasskeyChallenge | undefined;
    if (!row) throw new AppError('auth_failed');
    return row;
  }

  async setupOptions(secret: string) {
    const binding = sha256(secret);
    this.checkSetup(binding);
    const options = await generateRegistrationOptions({
      rpName: 'Pimo', rpID: this.config.rpId, userName: 'owner', userID: ownerId,
      userDisplayName: 'Pimo 擁有者', timeout: challengeLifetime, attestationType: 'none',
      excludeCredentials: this.credentials().map(credential => ({ id: credential.id })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' }
    });
    return { challengeId: this.saveChallenge('setup', binding, options.challenge), options };
  }

  async setupVerify(secret: string, id: string, response: RegistrationResponseJSON) {
    const binding = sha256(secret);
    this.checkSetup(binding);
    const { challenge } = this.takeChallenge(id, 'setup', binding);
    const verification = await verifyRegistrationResponse({
      response, expectedChallenge: challenge, expectedOrigin: this.config.origin, expectedRPID: this.config.rpId,
      requireUserVerification: true
    }).catch(() => { throw new AppError('auth_failed'); });
    if (!verification.verified) throw new AppError('auth_failed');
    const credential = verification.registrationInfo.credential;
    return transaction(this.store.db, () => {
      const purpose = this.checkSetup(binding);
      if (this.store.db.prepare('SELECT 1 FROM credentials WHERE id = ?').get(credential.id)) throw new AppError('auth_failed');
      if (purpose === setupPurpose.recovery) {
        this.store.db.exec('DELETE FROM credentials; DELETE FROM sessions; DELETE FROM setup_tokens; DELETE FROM challenges');
      } else {
        this.store.db.prepare('DELETE FROM setup_tokens WHERE hash = ?').run(binding);
      }
      this.store.db.prepare('INSERT INTO credentials(id, public_key, counter, transports, created) VALUES (?, ?, ?, ?, ?)')
        .run(credential.id, credential.publicKey, credential.counter, JSON.stringify(credential.transports ?? []), Date.now());
      let recoveryCodes: string[] = [];
      if (purpose === setupPurpose.initial) {
        this.store.db.prepare("INSERT INTO settings VALUES ('enrolled', '1')").run();
        recoveryCodes = this.createRecoveryCodes();
      }
      this.note(purpose === setupPurpose.initial ? 'enrolled' : purpose === setupPurpose.device ? 'device_enrolled' : 'recovered');
      return { session: this.newSession(), recoveryCodes };
    });
  }

  async assertionOptions(kind: AssertionKind, session?: Session) {
    const credentials = this.credentials();
    if (!credentials.length) throw new AppError('auth_failed');
    const options = await generateAuthenticationOptions({
      rpID: this.config.rpId, timeout: challengeLifetime, userVerification: 'required',
      allowCredentials: credentials.map(credential => ({ id: credential.id }))
    });
    const binding = kind === 'login' ? token() : session?.hash;
    if (!binding) throw new AppError('unauthorized');
    return { challengeId: this.saveChallenge(kind, binding, options.challenge), options,
      ...(kind === 'login' ? { flowToken: binding } : {}) };
  }

  async assertionVerify(kind: AssertionKind, id: string, response: AuthenticationResponseJSON, binding: string) {
    const { challenge } = this.takeChallenge(id, kind, binding);
    const row = this.store.db.prepare('SELECT * FROM credentials WHERE id = ?').get(response.id) as Credential | undefined;
    if (!row) throw new AppError('auth_failed');
    const handle = response.response.userHandle;
    if (handle && !ownerHandles.some(owner => equal(handle, owner))) {
      throw new AppError('auth_failed');
    }
    const credential: WebAuthnCredential = {
      id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: JSON.parse(row.transports) as WebAuthnCredential['transports']
    };
    const result = await verifyAuthenticationResponse({
      response, credential, expectedChallenge: challenge, expectedOrigin: this.config.origin, expectedRPID: this.config.rpId,
      requireUserVerification: true
    }).catch(() => { throw new AppError('auth_failed'); });
    if (!result.verified) throw new AppError('auth_failed');
    return transaction(this.store.db, () => {
      if (!this.store.db.prepare('UPDATE credentials SET counter = ?, last_used = ? WHERE id = ? AND counter = ?')
        .run(result.authenticationInfo.newCounter, Date.now(), row.id, row.counter).changes) throw new AppError('auth_failed');
      if (kind === 'login') {
        this.note('login');
        return { session: this.newSession() };
      }
      const now = Date.now();
      const bank = kind === 'bank';
      const until = now + (bank ? bankLifetime : 5 * minute);
      if (!this.store.db.prepare(`UPDATE sessions SET ${bank ? 'bank_until' : 'step_up'} = ? WHERE hash = ? AND idle > ?`)
        .run(until, binding, now).changes) throw new AppError('unauthorized');
      this.note(bank ? 'bank_unlock' : 'step_up');
      return bank ? { bankUntil: until } : { stepUpUntil: until };
    });
  }

  private createRecoveryCodes() {
    return Array.from({ length: 10 }, () => {
      const prefix = randomBytes(8).toString('hex');
      const secret = prefix + '.' + randomBytes(16).toString('base64url');
      const hash = scryptSync(secret, prefix, 32).toString('hex');
      this.store.db.prepare('INSERT INTO recovery_codes VALUES (?, ?)').run(hash, prefix);
      return secret;
    });
  }

  recover(code: string) {
    const prefix = /^([a-f0-9]{16})\.[\w-]{22}$/.exec(code.trim())?.[1];
    if (!prefix) throw new AppError('auth_failed');
    const hash = scryptSync(code.trim(), prefix, 32).toString('hex');
    return transaction(this.store.db, () => {
      if (!this.store.db.prepare('DELETE FROM recovery_codes WHERE salt = ? AND hash = ?').run(prefix, hash).changes) {
        throw new AppError('auth_failed');
      }
      this.note('recovery_started');
      return this.newSetup(setupPurpose.recovery);
    });
  }

  private newSession() {
    const now = Date.now();
    const secret = token();
    this.store.db.prepare('DELETE FROM sessions WHERE idle <= ?').run(now);
    this.store.db.prepare('INSERT INTO sessions(hash, idle) VALUES (?, ?)').run(sha256(secret), now + idleLifetime);
    return secret;
  }

  session(secret: string | undefined): Session {
    if (!secret) throw new AppError('unauthorized');
    const now = Date.now();
    const session = this.store.db.prepare('UPDATE sessions SET idle = ? WHERE hash = ? AND idle > ? RETURNING hash, step_up')
      .get(now + idleLifetime, sha256(secret), now) as Session | undefined;
    if (!session) throw new AppError('unauthorized');
    return session;
  }

  useBank(session: Session) {
    const now = Date.now();
    return Boolean(this.store.db.prepare('UPDATE sessions SET bank_until = ? WHERE hash = ? AND idle > ? AND bank_until > ?')
      .run(now + bankLifetime, session.hash, now, now).changes);
  }

  logout(session: Session) {
    transaction(this.store.db, () => {
      this.store.db.prepare('DELETE FROM sessions WHERE hash = ?').run(session.hash);
      this.note('logout');
    });
  }

  private note(transition: string) {
    this.store.audit.append({ actor: 'owner', action: 'system.auth', risk: 'high', transition,
      payload_hash: null, summary: '擁有者身分驗證' });
  }
}
