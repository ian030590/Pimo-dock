import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { identifier } from '../config.ts';
import { sha256 } from '../db/index.ts';
import { AppError } from '../core/errors.ts';
import { strictRisk } from '../core/gateway.ts';
import type { Gateway } from '../core/gateway.ts';
import { localEntry } from '../core/modules.ts';
import type { Vault } from '../core/vault.ts';
import { connectorErrors, runConnector } from './runner.ts';

const operationId = z.string().max(90).regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/);
const host = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
const param = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/);
const pathPattern = /^\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z][A-Za-z0-9_]*\})(?:\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z][A-Za-z0-9_]*\}))*$/;
const operation = z.strictObject({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().regex(pathPattern).refine(path => !path.split('/').some(part => part === '.' || part === '..')),
  risk: z.unknown().optional(),
  redact: z.array(z.string().min(1)).optional(),
  undo: z.strictObject({
    operation: operationId,
    pathParams: z.record(param, z.string().regex(/^(input|result)\.[a-zA-Z][a-zA-Z0-9_.]*$/))
  }).optional()
});
const manifestSchema = z.strictObject({
  id: identifier,
  name: z.string().min(1).max(100),
  version: z.string().min(1).max(64).optional(),
  auth: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('none') }),
    z.strictObject({ type: z.literal('bearer'), credential: identifier.optional() }),
    z.strictObject({ type: z.literal('oauth2'), credential: identifier.optional(), scopes: z.array(z.string()).optional() })
  ]),
  baseUrl: z.url(),
  hosts: z.array(host).min(1).max(20).optional(),
  tailnetHost: host.optional(),
  test: operationId.optional(),
  readOnly: z.boolean().default(false),
  operations: z.record(operationId, operation),
  errors: z.record(z.string().regex(/^[45]\d\d$/), z.enum(connectorErrors)).default({})
});
type Manifest = z.infer<typeof manifestSchema>;
type Operation = z.infer<typeof operation>;

const pathParams = z.record(param, z.union([z.string().min(1).max(500), z.number().finite()]));
const input = z.strictObject({
  pathParams: pathParams.optional(),
  query: z.record(z.string().min(1), z.union([z.string(), z.number().finite(), z.boolean()])).optional(),
  body: z.json().optional()
});
type Input = z.infer<typeof input>;

function placeholders(path: string) {
  return Array.from(path.matchAll(/\{(\w+)\}/g), match => match[1]);
}

function encodeParam(value: unknown) {
  if ((typeof value !== 'string' && typeof value !== 'number') ||
      !String(value) || /[\\/%\p{Cc}]/u.test(String(value)) || /^\.{1,2}$/.test(String(value))) throw new AppError('invalid_input');
  try {
    return encodeURIComponent(String(value));
  } catch {
    throw new AppError('invalid_input');
  }
}

export function operationUrl(base: URL, path: string, data: Input) {
  const url = new URL(base);
  const expected = placeholders(path);
  const parameters = data.pathParams ?? {};
  if (Object.keys(parameters).some(key => !expected.includes(key))) throw new AppError('invalid_input');
  url.pathname = base.pathname.replace(/\/$/, '') + path.replace(/\{(\w+)\}/g, (_, key: string) =>
    encodeParam(Object.hasOwn(parameters, key) ? parameters[key] : undefined));
  for (const [key, value] of Object.entries(data.query ?? {})) url.searchParams.set(key, String(value));
  return url;
}

export function validateConnector(value: unknown) {
  const manifest = manifestSchema.parse(value);
  const base = new URL(manifest.baseUrl);
  const hosts = manifest.hosts ?? [base.hostname];
  if (!Object.keys(manifest.operations).length || base.protocol !== 'https:' || base.username || base.password ||
      base.search || base.hash || !host.safeParse(base.hostname).success || /[\\%]/.test(manifest.baseUrl) ||
      !hosts.includes(base.hostname) || (manifest.tailnetHost && !hosts.includes(manifest.tailnetHost)) ||
      (manifest.test && (!Object.hasOwn(manifest.operations, manifest.test) || manifest.operations[manifest.test].risk !== 'read'))) {
    throw new Error('連接器的網址、網域或測試操作設定有誤。');
  }
  const risks = new Map<string, ReturnType<typeof strictRisk>>();
  for (const [id, op] of Object.entries(manifest.operations)) {
    const risk = strictRisk(op.risk, op.method === 'GET' ? 'read' : op.method === 'DELETE' ? 'high' : 'reversible');
    if (risk === 'forbidden' || (manifest.readOnly && risk !== 'read') || (risk === 'reversible' && !op.undo)) {
      throw new Error('連接器的操作風險或復原設定有誤。');
    }
    if (op.undo) {
      const rollback = Object.hasOwn(manifest.operations, op.undo.operation) ? manifest.operations[op.undo.operation] : undefined;
      const params = rollback ? new Set(placeholders(rollback.path)) : new Set();
      if (!rollback || op.undo.operation === id || rollback.method === 'GET' ||
          Object.keys(op.undo.pathParams).length !== params.size ||
          Object.keys(op.undo.pathParams).some(key => !params.has(key))) throw new Error('找不到符合設定的復原操作。');
    }
    risks.set(id, risk);
  }
  return { manifest, base, hosts, risks };
}

export function scrubCredential(value: unknown, credential: string): unknown {
  if (typeof value === 'string') return value.replaceAll(credential, '[已隱藏]');
  if (Array.isArray(value)) return value.map(entry => scrubCredential(entry, credential));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
      [key.replaceAll(credential, '[已隱藏]'), scrubCredential(entry, credential)]));
  }
  return value !== null && String(value) === credential ? '[已隱藏]' : value;
}

function selectValue(data: unknown, path: string[]) {
  let value = data;
  for (const key of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) throw new AppError('invalid_response');
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export function loadConnector(folder: string, id: string, gateway: Gateway, vault: Vault, available: () => boolean) {
  const source = readFileSync(localEntry(folder, 'connector.json'), 'utf8');
  const { manifest, base, hosts, risks } = validateConnector(JSON.parse(source));
  if (manifest.id !== id || Object.keys(manifest.operations).some(op => gateway.has(`connector.${id}.${op}`))) {
    throw new Error('連接器名稱與目錄不符或動作名稱重複。');
  }

  async function call(op: Operation, data: Input) {
    const url = operationUrl(base, op.path, data);
    const credential = manifest.auth.type === 'none' ? undefined : vault.get(manifest.auth.credential ?? id);
    if (manifest.auth.type !== 'none' && !credential) throw new AppError('auth_expired');
    const headers: Record<string, string> = { accept: 'application/json' };
    if (credential) headers.authorization = 'Bearer ' + credential;
    const body = data.body === undefined ? undefined : JSON.stringify(data.body);
    if (body !== undefined) headers['content-type'] = 'application/json';
    const result = await runConnector({ url: url.href, hosts, tailnetHost: manifest.tailnetHost, method: op.method,
      body, headers, errors: manifest.errors });
    return credential ? scrubCredential(result, credential) : result;
  }

  for (const [opId, op] of Object.entries(manifest.operations)) {
    const risk = risks.get(opId)!;
    const rollback = op.undo;
    gateway.register(`connector.${id}.${opId}`, {
      risk, redact: op.redact,
      schema: input.superRefine((value, ctx) => {
        try {
          operationUrl(base, op.path, value);
          if (op.method === 'GET' && value.body !== undefined) throw new AppError('invalid_input');
        } catch {
          ctx.addIssue({ code: 'custom', message: '網址參數或要求內容有誤。' });
        }
      }),
      describe: value => `${manifest.name} · ${opId} · ${op.method} ${op.path} ${JSON.stringify(value)}`,
      run: async value => {
        const result = await call(op, value);
        const undo = rollback && Object.fromEntries(Object.entries(rollback.pathParams).map(([key, sourcePath]) => {
          const [from, ...path] = sourcePath.split('.');
          return [key, selectValue(from === 'input' ? value.pathParams : result, path)];
        }));
        return { result, undo };
      },
      undo: rollback && (async data => {
        await call(manifest.operations[rollback.operation], { pathParams: pathParams.parse(data) });
      })
    }, risk, available, sha256(source));
  }
  return { id, name: manifest.name, version: manifest.version };
}
