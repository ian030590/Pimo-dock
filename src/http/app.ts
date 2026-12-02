import { jobInput, resultInput } from '../core/rag-schema.ts';
import { connection as literatureConnection, ConnectionProblem, MissingWebdav } from '../../modules/literature/client.ts';
import { photoMeta } from '../core/food-photo.ts';
import { models } from '../../modules/food/services.ts';
import { workout } from '../../modules/exercise/index.ts';
import { gzipSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { html } from 'hono/html';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { chatInput } from '../core/agent-chat.ts';
import { reminderGrant } from '../core/push.ts';
import { actionName, identifier } from '../config.ts';
import { authToken, login, registration, stepUp } from '../auth/validation.ts';
import { authenticateAgent, owner } from '../core/agents.ts';
import { withinJsonDepth } from '../core/crypto.ts';
import { AppError, errorBody, errorCode, logFailure } from '../core/errors.ts';
import type { Runtime } from '../core/runtime.ts';
import { previewProblem, statementUpload, uploadPath } from '../finance/upload.ts';

const setup = readFileSync(new URL('../../public/setup.html', import.meta.url), 'utf8');
const deployPage = readFileSync(new URL('../../public/deploy.html', import.meta.url), 'utf8');
const home = readFileSync(new URL('../../public/app.html', import.meta.url), 'utf8');
const pageScripts = readdirSync(new URL('../../public/', import.meta.url), { withFileTypes: true })
  .filter(file => file.isFile() && /^[a-z][a-z0-9-]*\.page\.js$/.test(file.name)).map(file => file.name);
const assetNames = [
  ...pageScripts, 'agents-chat.js', 'sw.js', 'app.js', 'apps.js', 'legacy.js',
  'app.css', 'palette.css', 'audit.js', 'problem.js', 'qr.js', 'setup.js', 'deploy.js', 'deploy.css',
  'logo.svg', 'mark.svg', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png',
  'vendor/zxing-library-0.21.3/index.min.js', 'vendor/zxing-library-0.21.3/LICENSE'
];
const mime: Record<string,string> = { js:'text/javascript; charset=utf-8', css:'text/css; charset=utf-8',
  svg:'image/svg+xml', png:'image/png', webmanifest:'application/manifest+json' };
const assets = assetNames.map(name => {
  const content = readFileSync(new URL('../../public/' + name, import.meta.url));
  return { name, type:mime[name.split('.').pop()!] ?? 'text/plain', content, gzip:name.endsWith('.png') ? null : gzipSync(content),
    etag:'W/"' + createHash('sha256').update(content).digest('base64url') + '"' };
});

function acceptsGzip(header: string) {
  let wildcard = false;
  for (const token of header.toLowerCase().split(',')) {
    const match = /^\s*(gzip|\*)\s*(?:;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(token);
    if (!match) continue;
    const accepted = Number(match[2] ?? 1) > 0;
    if (match[1] === 'gzip') return accepted;
    wildcard = accepted;
  }
  return wildcard;
}
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const submit = z.object({
  name: actionName,
  input: z.preprocess(value => {
    if (!withinJsonDepth(value)) throw new AppError('invalid_input');
    return value;
  }, z.json()),
  idempotencyKey: z.string().min(1).max(200).optional()
});
const approval = z.object({ payloadHash: z.string().regex(/^[a-f0-9]{64}$/) });
const idSchema = z.uuid();
const passkeyId = z.string().max(2048).regex(/^[\w-]+$/);
type Env = { Variables: { requestId: string; authSession: ReturnType<Runtime['auth']['session']> } };
type Ctx = Context<Env>;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new AppError('invalid_input');
  return result.data;
}

async function json<T>(c: Ctx, schema: z.ZodType<T>) {
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) throw new AppError('invalid_input');
  const value: unknown = await c.req.json().catch(() => { throw new AppError('invalid_input'); });
  return parse(schema, value);
}

export function createApp(runtime: Runtime) {
  const { config, store, auth, gateway, modules, deployments, release } = runtime;
  const app = new Hono<Env>();
  const cookie = config.secureCookie ? '__Host-pm_session' : 'pm_session';
  const cookieOptions = { path: '/', secure: config.secureCookie, httpOnly: true, sameSite: 'Strict' as const, maxAge: 400 * 86400 };
  const session = (c: Ctx) => {
    if (c.req.header('authorization') !== undefined) throw new AppError('forbidden');
    const current = auth.session(getCookie(c, cookie));
    c.set('authSession', current);
    return current;
  };
  const ownerActor = (c: Ctx) => {
    const current = session(c);
    return { ...owner, useBank: () => auth.useBank(current) };
  };
  const actor = (c: Ctx) => {
    const authorization = c.req.header('authorization');
    if (authorization !== undefined) return authenticateAgent(store, authorization);
    return ownerActor(c);
  };

  app.use('*', async (c, next) => {
    c.set('requestId', randomUUID());
    c.header('Content-Security-Policy', csp);
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    c.header('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    if (config.secureCookie) c.header('Strict-Transport-Security', 'max-age=31536000');
    const host = c.req.header('host');
    if (host?.toLowerCase() !== config.originHost.toLowerCase()) {
      const localHealth = c.req.path === '/healthz' && c.req.method === 'GET' &&
        ['127.0.0.1', 'localhost', '[::1]'].map(address => `${address}:${config.port}`).includes(host ?? '');
      if (!localHealth) throw new AppError('origin');
    }
    const bridgePath = c.req.path.startsWith('/api/agent-bridge/') &&
      c.req.header('cookie') === undefined && c.req.header('sec-fetch-site') === undefined;
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const origin = c.req.header('origin');
      const agentPost = c.req.method === 'POST' && (c.req.path === '/api/actions' || bridgePath) && c.req.header('authorization') &&
        !c.req.header('cookie') && !c.req.header('sec-fetch-site');
      if (origin !== config.origin && (origin !== undefined || !agentPost)) throw new AppError('origin');
    }
    if (c.req.path.startsWith('/api/') && c.req.header('authorization') !== undefined &&
        !bridgePath && !(c.req.method === 'POST' && c.req.path === '/api/actions') &&
        !(c.req.method === 'GET' && /^\/api\/actions\/[^/]+$/.test(c.req.path))) throw new AppError('forbidden');
    await next();
    if (c.get('authSession') && !c.res.headers.has('Set-Cookie')) setCookie(c, cookie, getCookie(c, cookie)!, cookieOptions);
  });
  const preview = statementUpload(runtime);
  app.post(uploadPath, async c => {
    if (!auth.useBank(session(c))) throw new AppError('bank_locked');
    try { return c.json(await preview(c.req.raw)); }
    catch (error) { return c.json(previewProblem(error,c.get('requestId')),400); }
  });
  app.post('/api/agent-chat/images',async (c,next) => { session(c); chatEnabled(); await next(); },
    bodyLimit({maxSize:5*1024*1024,onError:()=>{throw new AppError('body_limit');}}),async c => {
      if (c.req.header('content-type') !== 'image/jpeg') throw new AppError('invalid_input');
      return c.json(chats.uploadImage(Buffer.from(await c.req.arrayBuffer())));
    });
  app.post('/api/food/recognize',async(c,next)=>{session(c);await next();},
    bodyLimit({maxSize:5242880,onError:()=>{throw new AppError('body_limit');}}),async c=>{
      if(c.req.header('content-type')!=='image/jpeg')throw new AppError('invalid_input');
      const id=parse(z.uuid().optional(),c.req.header('idempotency-key'));
      return c.json(await runtime.food.upload(parse(photoMeta,c.req.query()),Buffer.from(await c.req.arrayBuffer()),id));
    });
  app.post('/api/exercise/upload', async (c,next)=>{
    session(c);
    if (!runtime.exercise.grant) throw new AppError('action_disabled');
    await next();
  },
    bodyLimit({maxSize:5*1024*1024,onError:()=>{throw new AppError('body_limit');}}),async c=>{
      if (c.req.header('content-type') !== 'image/jpeg') throw new AppError('invalid_input');
      const data = parse(workout,{...c.req.query(),durationSeconds:Number(c.req.query('durationSeconds') ?? NaN),
        ...(c.req.query('reps') !== undefined && {reps:Number(c.req.query('reps'))})});
      return c.json(await runtime.exercise.upload(data,Buffer.from(await c.req.arrayBuffer())));
    });
  app.post('/api/agent-bridge/rag/:id',async(c,next)=>{bridgeAuth(c);runtime.rag.guard();await next();},
    bodyLimit({maxSize:2*1024*1024+4096,onError:()=>{throw new AppError('body_limit');}}),async c=>{
      const result=await json(c,resultInput);
      await runtime.rag.complete(parse(idSchema,c.req.param('id')),result);
      return c.json({ok:true});
    });
  app.use('/api/*', bodyLimit({ maxSize: 128 * 1024, onError: () => { throw new AppError('body_limit'); } }));
  let windowStart = 0;
  let total = 0;
  const counts = new Map<string, number>();
  const sessionCounts = new Map<string, number>();
  const limitAuth = (c: Ctx, sessionHash?: string) => {
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      total = 0;
      counts.clear();
      sessionCounts.clear();
    }
    const bucket = sessionHash === undefined ? counts : sessionCounts;
    const path = c.req.path.startsWith('/api/auth/passkeys/') ? '/api/auth/passkeys/:id' : c.req.path;
    const key = sessionHash === undefined ? path : sessionHash + ':' + path;
    const hits = (bucket.get(key) ?? 0) + 1;
    if (hits > 12 || (sessionHash === undefined && total >= 45)) {
      c.header('Retry-After', String(Math.ceil((windowStart + 60_000 - now) / 1000)));
      throw new AppError('rate_limited');
    }
    bucket.set(key, hits);
    if (sessionHash === undefined) total += 1;
  };
  const anonymousAuth = async (c: Ctx, next: () => Promise<void>) => {
    limitAuth(c);
    await next();
  };
  const ownerAuth = async (c: Ctx, next: () => Promise<void>) => {
    const authenticated = session(c);
    limitAuth(c, authenticated.hash);
    await next();
  };

  app.get('/', c => c.html(home));
  for (const asset of assets) app.get('/' + asset.name, c => {
    c.header('Cache-Control', asset.name.startsWith('vendor/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    c.header('Vary', 'Accept-Encoding');
    c.header('ETag', asset.etag);
    const tags = c.req.header('If-None-Match')?.split(',').map(tag => tag.trim().replace(/^W\//, ''));
    if (tags?.includes('*') || tags?.includes(asset.etag.slice(2))) return c.body(null, 304);
    c.header('Content-Type', asset.type);
    if (!asset.gzip || !acceptsGzip(c.req.header('Accept-Encoding') ?? '')) return c.body(asset.content);
    c.header('Content-Encoding', 'gzip');
    return c.body(asset.gzip);
  });
  app.get('/healthz', c => c.json({ ok: true }));
  app.get('/setup', c => c.html(setup));
  if (config.deploymentDir) app.get('/deploy', c => c.html(deployPage));

  app.post('/api/auth/setup/options', anonymousAuth, async c => {
    const body = await json(c, z.object({ token: authToken }));
    return c.json(await auth.setupOptions(body.token));
  });
  app.post('/api/auth/setup/verify', anonymousAuth, async c => {
    const body = await json(c, registration);
    const result = await auth.setupVerify(body.token, body.challengeId, body.response);
    setCookie(c, cookie, result.session, cookieOptions);
    return c.json({ ok: true, recoveryCodes: result.recoveryCodes });
  });
  app.post('/api/auth/login/options', anonymousAuth, async c => c.json(await auth.assertionOptions('login')));
  app.post('/api/auth/login/verify', anonymousAuth, async c => {
    const body = await json(c, login);
    const { session: secret } = await auth.assertionVerify('login', body.challengeId, body.response, body.flowToken);
    if (!secret) throw new AppError('auth_failed');
    setCookie(c, cookie, secret, cookieOptions);
    return c.json({ ok: true });
  });
  for (const kind of ['step-up', 'bank'] as const) {
    app.post(`/api/auth/${kind}/options`, ownerAuth, async c => c.json(await auth.assertionOptions(kind, c.get('authSession'))));
    app.post(`/api/auth/${kind}/verify`, ownerAuth, async c => {
      const body = await json(c, stepUp);
      return c.json(await auth.assertionVerify(kind, body.challengeId, body.response, c.get('authSession').hash));
    });
  }
  app.post('/api/auth/recovery', anonymousAuth, async c => {
    const body = await json(c, z.object({ code: z.string().max(100) }));
    return c.json({ token: auth.recover(body.code) });
  });
  app.post('/api/auth/logout', ownerAuth, c => {
    auth.logout(c.get('authSession'));
    deleteCookie(c, cookie, cookieOptions);
    return c.json({ ok: true });
  });
  app.get('/api/auth/passkeys', ownerAuth, c => c.json(auth.passkeys()));
  app.post('/api/auth/device-token', ownerAuth, c => c.json({ token: auth.issueDevice(c.get('authSession')) }));
  app.delete('/api/auth/passkeys/:id', ownerAuth, c => {
    auth.deletePasskey(c.get('authSession'), parse(passkeyId, c.req.param('id')));
    return c.json({ ok: true });
  });

  const chats = runtime.agentChat;
  const chatEnabled = () => {
    if (!modules.list().some(m => m.id === 'agents' && m.enabled)) throw new AppError('not_found');
  };
  const bridgeAuth = (c: Ctx) => {
    chatEnabled();
    const agent = authenticateAgent(store,c.req.header('authorization') ?? '');
    if (agent.kind !== 'agent' || !agent.actions.includes('agents.bridge')) throw new AppError('forbidden');
  };
  app.use('/api/agent-chat/*',async (c,next) => { session(c); chatEnabled(); await next(); });
  app.use('/api/agent-bridge/*',async (c,next) => { bridgeAuth(c); await next(); });
  const rag=runtime.rag, root='/api/research-rag';
  const ragId=(c:Ctx)=>parse(idSchema,c.req.param('id'));
  app.use(root+'/*',async(c,next)=>{session(c);rag.guard();await next();});
  app.get(root+'/topic/:id',async c=>c.json(await rag.overview(ragId(c),rag.bridge(chats.status().bridge))));
  app.post(root+'/topic/:id/index',async c=>c.json(await rag.refresh(ragId(c))));
  app.post(root+'/jobs',async c=>c.json(await rag.create(await json(c,jobInput))));
  app.get(root+'/jobs/:id',c=>c.json(rag.detail(ragId(c))));
  app.post(root+'/jobs/:id/cancel',c=>c.json(rag.cancel(ragId(c))));
  app.post(root+'/jobs/:id/save',async c=>c.json(await rag.save(ragId(c))));
  app.delete(root+'/jobs/:id',c=>c.json(rag.remove(ragId(c))));
  app.get('/api/agent-bridge/rag/:id',c=>c.json(rag.active(ragId(c),parse(z.uuid(),c.req.query('lease')))));
  app.get('/api/agent-bridge/rag',async c=>c.json(await rag.poll(parse(chatInput.commands,c.req.query()).wait,c.req.raw.signal,()=>bridgeAuth(c))));
  const chatRoot = '/api/agent-chat/chats';
  const chatId = (c: Ctx) => parse(idSchema,c.req.param('id'));
  for (const root of ['/api/agent-chat','/api/agent-bridge']) app.get(root+'/images/:id',c =>
    c.body(new Uint8Array(chats.image(chatId(c))),200,{'Content-Type':'image/jpeg','Cache-Control':'private, no-store'}));
  app.get('/api/agent-chat/status',c => c.json({...chats.status(),bridge:rag.bridge(chats.status().bridge)}));
  app.get(chatRoot,c => c.json(chats.list()));
  app.post(chatRoot,async c => {
    const data = await json(c,chatInput.start);
    if (c.get('authSession').step_up <= Date.now()) throw new AppError('step_up_required');
    return c.json(chats.start(data));
  });
  app.get(chatRoot+'/:id',async c => {
    const result = await chats.poll(chatId(c),parse(chatInput.poll,c.req.query()),c.req.raw.signal);
    session(c);
    chatEnabled();
    return c.json({...result,bridge:rag.bridge(result.bridge)});
  });
  app.post(chatRoot+'/:id/messages',async c => {
    chats.control(chatId(c),'send',await json(c,chatInput.message));
    return c.json({ ok: true });
  });
  app.post(chatRoot+'/:id/keys',async c => {
    chats.control(chatId(c),'keys',await json(c,chatInput.keys));
    return c.json({ ok: true });
  });
  for (const type of ['interrupt','stop','archive'] as const) {
    app.post(chatRoot+'/:id/'+type,async c => {
      if (c.req.raw.body) await json(c,z.strictObject({}));
      chats.control(chatId(c),type);
      return c.json({ ok: true });
    });
  }
  app.post('/api/agent-chat/prompts/:id/answer',async c => {
    chats.answer(parse(chatInput.promptId,c.req.param('id')),(await json(c,chatInput.answer)).answer);
    return c.json({ ok: true });
  });
  app.get('/api/agent-bridge/commands',async c => c.json(await chats.commands(
    parse(chatInput.commands,c.req.query()).wait,c.req.raw.signal,() => bridgeAuth(c))));
  app.post('/api/agent-bridge/commands/:id/ack',async c => {
    await chats.ack(chatId(c),await json(c,chatInput.ack));
    return c.json({ ok: true });
  });
  app.post('/api/agent-bridge/events',async c => {
    const data = await json(c,chatInput.events);
    await chats.events(data.chat,data.items);
    return c.json({ ok: true });
  });

  app.use('/api/push/*', async (c, next) => {
    const origin = c.req.header('origin'), site = c.req.header('sec-fetch-site');
    if ((origin && origin !== config.origin) || (site && site !== 'same-origin')) throw new AppError('origin');
    session(c);
    await next();
  });
  app.get('/api/food/photo/:id',c=>{session(c);return c.body(runtime.food.photo(parse(idSchema,c.req.param('id'))),200,{'Content-Type':'image/jpeg'});});
  app.get('/api/food/connection',ownerAuth,c=>c.json(runtime.food.status()));
  app.post('/api/food/connection',ownerAuth,async c=>{
    const {key,model}=await json(c,z.strictObject({key:z.string().regex(/^[A-Za-z0-9_-]{16,200}$/).optional(),model:models}));
    if(key)store.vault.set('food-gemma',key);
    store.vault.set('food-model',model);
    return c.json({ok:true});
  });
  app.get('/api/literature/connection',ownerAuth,c=>c.json(runtime.literature.status()));
  app.post('/api/literature/connection',ownerAuth,async c=>c.json(runtime.literature.configure(await json(c,literatureConnection))));
  app.post('/api/literature/check',ownerAuth,c=>{runtime.literature.check(true); return c.json(runtime.literature.status());});
  app.post('/api/literature/sync',ownerAuth,async c=>c.json(await runtime.literature.sync()));
  app.get('/api/literature/file/:key',ownerAuth,async c=>{
    const file=await runtime.literature.file(c.req.param('key') ?? '');
    const name=encodeURIComponent(file.name).replace(/['()*]/g,ch=>'%'+ch.charCodeAt(0).toString(16));
    return c.body(new Uint8Array(file.data),200,{'Content-Type':file.type,'Content-Security-Policy':"sandbox; default-src 'none'",
      'Content-Disposition':"inline; filename*=UTF-8''"+name});
  });
  app.get('/api/exercise/connection',c=>{session(c);return c.json({connected:runtime.exercise.configured(),configured:!!runtime.exercise.grant,grant:runtime.exercise.grant,enabled:runtime.exercise.enabled()});});
  app.post('/api/exercise/connection',ownerAuth,async c=>{
    if (!runtime.exercise.grant) throw new AppError('action_disabled');
    const {token} = await json(c,z.strictObject({token:z.string().regex(/^ec_[A-Za-z0-9_-]{43}$/).nullable()}));
    runtime.exercise.clear();
    if (token) store.vault.set('exercise',token);
    else store.vault.delete('exercise');
    return c.json({connected:!!token});
  });
  app.get('/api/exercise/photo/:id',ownerAuth,async c=>c.body(new Uint8Array(await runtime.exercise.photo(c.req.param('id') ?? '')),200,{'Content-Type':'image/jpeg'}));
  app.get('/api/bible-calendar/status', c => {
    session(c);
    return c.json(runtime.calendar.status(parse(z.iso.date(), c.req.query('day'))));
  });
  app.post('/api/bible-calendar/retry', ownerAuth, c => {
    runtime.calendar.retry();
    return c.json({ok:true});
  });
  app.get('/api/push/devices', c => {
    return c.json(runtime.push.list());
  });
  app.get('/api/push/settings', c => {
    let enabled = false;
    try {
      gateway.grants.require(reminderGrant.actor, 'system.push.send', reminderGrant.destination);
      enabled = true;
    } catch (err) { if (!(err instanceof AppError && err.code === 'grant_missing')) throw err; }
    return c.json({ publicKey: runtime.push.publicKey(), enabled, grant: reminderGrant });
  });
  app.post('/api/push/subscribe', async c => {
    return c.json(await runtime.push.subscribe(await json(c, z.unknown()), c.req.header('user-agent') ?? ''));
  });
  for (const operation of ['remove', 'test']) {
    app.post('/api/push/' + operation, async c => {
      const { id } = await json(c, z.strictObject({ id: idSchema }));
      if (operation === 'remove') runtime.push.remove(id);
      else return c.json(await gateway.submit(owner, 'system.push.test', { id }));
      return c.json({ ok: true });
    });
  }
  app.get('/api/system/status', c => {
    session(c);
    return c.json({ ok: true, setupComplete: auth.configured(), deploymentConfigured: !!config.deploymentDir, resticConfigured: Boolean(config.restic),
      modules: modules.list().length, pendingApprovals: gateway.pendingCount(), ...release });
  });
  app.get('/api/deployments', c => {
    session(c);
    return c.json(deployments.list());
  });
  app.get('/api/modules', c => {
    session(c);
    return c.json(modules.list());
  });
  for (const operation of ['enable', 'disable'] as const) {
    app.post(`/api/modules/:id/${operation}`, async c => {
      session(c);
      const id = parse(identifier, c.req.param('id'));
      return c.json(await gateway.submit(owner, `system.module.${operation}`, { id }));
    });
  }
  app.get('/api/read/:name', async c => {
    const current = ownerActor(c);
    const params = new URL(c.req.url).searchParams;
    if (params.size > 8) throw new AppError('invalid_input');
    const input = Object.fromEntries(params);
    if (Object.keys(input).length !== params.size) throw new AppError('invalid_input');
    return c.json(await gateway.read(parse(actionName, c.req.param('name')), params.size ? input : undefined, current));
  });
  app.post('/api/actions', async c => {
    actor(c);
    const body = await json(c, submit);
    const current = actor(c);
    const key = c.req.header('idempotency-key');
    return c.json(await gateway.submit(current, body.name, body.input,
      key === undefined ? body.idempotencyKey : parse(z.string().min(1).max(200), key)));
  });
  app.get('/api/actions/:id', c => c.json(gateway.get(actor(c), parse(idSchema, c.req.param('id')))));
  app.post('/api/actions/:id/undo', async c => {
    const current = ownerActor(c);
    return c.json(await gateway.undo(parse(idSchema, c.req.param('id')), current));
  });
  app.get('/api/approvals', c => {
    session(c);
    return c.json(gateway.listApprovals(c.req.query('deploymentResults') === '1'));
  });
  app.post('/api/approvals/:id/approve', async c => {
    session(c);
    const { payloadHash } = await json(c, approval);
    const current = session(c);
    return c.json(gateway.approve(parse(idSchema, c.req.param('id')), payloadHash, current.step_up));
  });
  for (const decision of ['reject', 'cancel'] as const) {
    app.post(`/api/approvals/:id/${decision}`, c => {
      session(c);
      return c.json(gateway.decide(parse(idSchema, c.req.param('id')), decision));
    });
  }
  app.get('/api/audit', c => {
    session(c);
    const raw = c.req.query('before');
    const before = raw === undefined ? Number.MAX_SAFE_INTEGER : parse(z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER), raw);
    return c.json(store.audit.list(before));
  });
  app.notFound(() => { throw new AppError('not_found'); });
  app.onError((error, c) => {
    const requestId = c.get('requestId') ?? randomUUID();
    const code = errorCode(error);
    if (code === 'internal') logFailure('request_failed', requestId);
    const { status, body } = errorBody(code, requestId);
    if(error instanceof ConnectionProblem) return c.json({...body,what:'文獻連線設定未儲存。',fix:error.fix},status);
    if (/^\/api\/literature\/file\/[^/]+$/.test(c.req.path)) {
      let what:string=body.what, fix:string=body.fix;
      if(error instanceof MissingWebdav) {
        what='pCloud WebDAV 尚未設定。';
        fix='請開啟文獻頁的連線設定，輸入 pCloud 帳號與密碼。';
      } else if(code==='auth_expired') {
        what='pCloud 拒絕登入。';
        fix='請檢查 pCloud 電子郵件、密碼及地區。歐洲帳號使用 ewebdav.pcloud.com。啟用兩步驟驗證的帳號可能無法使用 WebDAV。';
      } else if(code==='not_found') what='找不到這份附件，或全文不在 pCloud。';
      const accept=c.req.header('Accept')?.toLowerCase()??'';
      c.header('Vary','Accept');
      if(accept.includes('text/html') && !accept.includes('application/json')) {
        c.header('Content-Security-Policy',`sandbox; default-src 'none'; style-src 'nonce-${requestId}'; base-uri 'none'; frame-ancestors 'none'`);
        return c.html(html`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
          <title>文獻附件</title><style nonce="${requestId}">html{color-scheme:dark;background:#121212;color:#e8e8e8;font:1rem/1.7 "Noto Sans TC","PingFang TC","Microsoft JhengHei",system-ui,sans-serif}main{max-width:36rem;margin:12vh auto;padding:1rem}h1{font-size:1.25rem}small{color:#999999}</style>
          <main><h1>${what}</h1><p>${fix}</p><small>查詢編號 ${requestId}</small></main></html>`,status);
      }
      return c.json({...body,what,fix},status);
    }
    return c.json(body, status as ContentfulStatusCode);
  });
  return app;
}
