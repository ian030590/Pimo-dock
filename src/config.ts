import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';

export function resolvedPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(resolvedPath(parent), relative(parent, absolute));
}

export function containsPath(parent: string, path: string): boolean {
  const subpath = relative(parent, path);
  return subpath === '' || (!isAbsolute(subpath) && subpath.split(/[\\/]/)[0] !== '..');
}

export const identifier = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
export const actionName = z.string().max(160).regex(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/);
const envSchema = z.object({
  PM_DATA_DIR: z.string().min(1).default('./data'),
  PM_MASTER_KEY_FILE: z.string().min(1).default('./master.key'),
  PM_HOST: z.string().refine(host => isIP(host) > 0 || host === 'localhost').default('127.0.0.1'),
  PM_PORT: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(65535)).default(3000),
  PM_BIBLE_DATA_DIR: z.string().optional(),
  PM_EXERCISE_ORIGIN: z.url().refine(value => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && value === url.origin && z.hostname().safeParse(url.hostname).success;
  }).optional(),
  PM_BIBLE_CALENDAR_ID: z.email().max(180).optional(),
  PM_PUSH_HOSTS: z.string().default('web.push.apple.com,fcm.googleapis.com,updates.push.services.mozilla.com')
    .transform(value => value.split(',').map(host => host.trim().toLowerCase()))
    .pipe(z.array(z.hostname().refine(host => !isIP(host) && host.includes('.') && !host.endsWith('.localhost')))),
  PM_ORIGIN: z.url().optional(),
  PM_RP_ID: z.string().min(1).optional(),
  PM_MODULES_DIR: z.string().min(1).default('./modules'),
  PM_DEPLOY_DIR: z.string().min(1).optional(),
  PM_APPROVAL_DELAY_MS: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(0).max(86400000)).default(8000),
  RESTIC_REPOSITORY: z.string().min(1).optional(),
  RESTIC_PASSWORD_FILE: z.string().min(1).optional()
});

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const validated = envSchema.safeParse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== '')));
  if (!validated.success) {
    const variables = validated.error.issues.map(issue => issue.path.join('.')).join('、');
    throw new Error(`啟動設定有誤（${variables}）。請依照 .env.example 修正後重試。`);
  }
  const v = validated.data;
  const origin = new URL(v.PM_ORIGIN ?? `http://localhost:${v.PM_PORT}`);
  const rpId = v.PM_RP_ID ?? origin.hostname;
  const local = origin.hostname === 'localhost';
  if ((!local && origin.protocol !== 'https:') ||
      !['http:', 'https:'].includes(origin.protocol) ||
      (v.PM_ORIGIN && v.PM_ORIGIN !== origin.origin) ||
      !/^(localhost|[a-z0-9-]+(\.[a-z0-9-]+)+)$/.test(rpId) ||
      (origin.hostname !== rpId && !origin.hostname.endsWith('.' + rpId))) {
    throw new Error('網站或通行密鑰設定有誤。PM_ORIGIN 請填完整的網站來源，PM_RP_ID 請填該網站的網域。非 localhost 網站必須使用 HTTPS。');
  }
  const dataDir = resolvedPath(v.PM_DATA_DIR);
  const keyFile = resolvedPath(v.PM_MASTER_KEY_FILE);
  if (containsPath(dataDir, keyFile)) {
    throw new Error('主金鑰必須放在資料目錄以外。請調整 PM_MASTER_KEY_FILE，並將金鑰另外保存。');
  }
  if (Boolean(v.RESTIC_REPOSITORY) !== Boolean(v.RESTIC_PASSWORD_FILE)) {
    throw new Error('加密備份設定未完成。請同時設定 RESTIC_REPOSITORY 和 RESTIC_PASSWORD_FILE。');
  }
  return {
    dataDir, keyFile, host: v.PM_HOST, port: v.PM_PORT, origin: origin.origin,
    bibleDataDir: resolvedPath(v.PM_BIBLE_DATA_DIR ?? join(v.PM_MODULES_DIR, 'bible/data')), exerciseOrigin: v.PM_EXERCISE_ORIGIN,
    bibleCalendarId: v.PM_BIBLE_CALENDAR_ID,
    pushHosts: v.PM_PUSH_HOSTS, originHost: origin.host, rpId, secureCookie: !local || origin.protocol === 'https:',
    modulesDir: resolvedPath(v.PM_MODULES_DIR), approvalDelay: v.PM_APPROVAL_DELAY_MS,
    deploymentDir: v.PM_DEPLOY_DIR ? resolvedPath(v.PM_DEPLOY_DIR) : undefined,
    restic: v.RESTIC_REPOSITORY && v.RESTIC_PASSWORD_FILE
      ? { repository: v.RESTIC_REPOSITORY, passwordFile: resolvedPath(v.RESTIC_PASSWORD_FILE) }
      : undefined
  };
}

export type Config = ReturnType<typeof loadConfig>;
