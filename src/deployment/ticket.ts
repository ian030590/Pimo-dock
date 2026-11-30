import { createHmac } from 'node:crypto';
import { canonical, derive, equal } from '../core/crypto.ts';
import { releaseDigest, releaseSha } from './archive.ts';

export const activationAction = 'system.deploy.activate';
const actionId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export type Ticket = { sha: string; sha256: string; actionId: string };

function mac(key: Buffer, ticket: Ticket) {
  return createHmac('sha256', derive(key, 'deploy-ticket')).update(canonical(ticket)).digest('hex');
}

export function signTicket(key: Buffer, ticket: Ticket) {
  return { ...ticket, mac: mac(key, ticket) };
}

export function verifyTicket(key: Buffer, bytes: Buffer): Ticket {
  const value = JSON.parse(bytes.toString('utf8'));
  const { sha, sha256, actionId: id, mac: signature } = value ?? {};
  const ticket = { sha, sha256, actionId: id };
  if (typeof sha !== 'string' || !releaseSha.test(sha) || typeof sha256 !== 'string' || !releaseDigest.test(sha256) ||
      typeof id !== 'string' || !actionId.test(id) || typeof signature !== 'string' ||
      !releaseDigest.test(signature) || !equal(signature, mac(key, ticket))) {
    throw new Error('上線憑證無效或已損毀。未執行上線。');
  }
  return ticket;
}
