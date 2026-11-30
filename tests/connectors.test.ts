import assert from 'node:assert/strict';
import { certificate } from './fixtures/tls.ts';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { allowedAddress, executeRequest, validatedAddress } from '../src/connectors/network.ts';
import type { RequestSpec } from '../src/connectors/network.ts';
import { operationUrl, validateConnector } from '../src/connectors/manifest.ts';
import { runConnector } from '../src/connectors/runner.ts';
import { owner } from '../src/core/agents.ts';
import { openRuntime } from '../src/core/runtime.ts';
import { workspace } from './fixtures/harness.ts';

const manifest = {
  id: 'fixture', name: '測試服務', baseUrl: 'https://localhost/api', auth: { type: 'none' },
  operations: { 'item.read': { method: 'GET', path: '/items/{id}', risk: 'read' } }
};

test('connector manifests validate risk, read-only capabilities, host allowlist, and encoded paths', () => {
  const config = validateConnector(manifest);
  assert.equal(config.risks.get('item.read'), 'read');
  assert.equal(validateConnector({ ...manifest, operations: { item: { method: 'GET', path: '/items' } } }).risks.get('item'), 'high');
  for (const value of [
    { ...manifest, test: 'missing' }, { ...manifest, baseUrl: 'http://localhost' },
    { ...manifest, hosts: ['different.test'] }, { ...manifest, testOnlyLoopback: true },
    { ...manifest, operations: { item: { method: 'GET', path: '/items', risk: 'forbidden' } } },
    { ...manifest, readOnly: true, operations: { item: { method: 'POST', path: '/items', risk: 'read' } } },
    { ...manifest, operations: { item: { method: 'POST', path: '/items', risk: 'reversible' } } }
  ]) assert.throws(() => validateConnector(value));
  for (const id of ['..', '.', 'a/b', 'a\\b', '100%']) {
    assert.throws(() => operationUrl(config.base, '/items/{id}', { pathParams: { id } }), { code: 'invalid_input' });
  }
  assert.equal(operationUrl(config.base, '/items/{id}', { pathParams: { id: '名稱?#' }, query: { page: 1 } }).href,
    'https://localhost/api/items/%E5%90%8D%E7%A8%B1%3F%23?page=1');
});

test('network policy rejects internal addresses and permits only exact declared or tailnet hosts', async () => {
  for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1',
    '192.168.0.1', '224.0.0.1', '::1', 'fe80::1', 'fc00::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254']) {
    assert.equal(allowedAddress(address, false), false, address);
  }
  assert.equal(allowedAddress('100.64.0.1', true), true);
  assert.equal(allowedAddress('fd7a:115c:a1e0::1', true), true);
  assert.equal(allowedAddress('169.254.169.254', true), false);
  assert.equal(allowedAddress('100.100.100.200', true), false);
  assert.equal(allowedAddress('::ffff:100.64.0.1', true), false);
  assert.equal(allowedAddress('1.1.1.1', false), true);
  assert.equal(allowedAddress('2606:4700::1111', false), true);
  const spec: RequestSpec = {
    url: 'https://fixture.test', method: 'GET', headers: {}, errors: {},
    hosts: ['fixture.test', 'tail.test'], tailnetHost: 'tail.test'
  };
  const noDNS = async () => { throw new Error('disallowed host reached DNS'); };
  await assert.rejects(validatedAddress(new URL('https://sub.fixture.test'), spec, noDNS), { code: 'blocked_host' });
  await assert.rejects(validatedAddress(new URL('https://fixture.test'), spec,
    async () => [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }]), { code: 'blocked_host' });
  const answer = async () => [{ address: '100.64.0.4', family: 4 }];
  await assert.rejects(validatedAddress(new URL(spec.url), spec, answer), { code: 'blocked_host' });
  assert.equal((await validatedAddress(new URL('https://tail.test'), spec, answer)).address, '100.64.0.4');
});

async function loopback(t: TestContext) {
  const {root} = workspace(t);
  const {key,cert} = certificate(root);
  const hits: string[] = [];
  const server = createServer({ cert, key }, (req, res) => {
    const path = req.url ?? '';
    hits.push(path);
    if (path.startsWith('/zotero/')) {
      const status=Number(path.slice(8));
      res.writeHead(status,{...(status===304?{}:{'Last-Modified-Version':'17'}),Backoff:'12','Retry-After':status===429?'999999':'5'});
      res.end(status===200?'[]':'');
    } else if (path === '/jpeg') {
      res.setHeader('content-type','image/jpeg');
      res.end(Buffer.from([255,216,255,0,128]));
    } else if (path === '/upload') {
      const chunks:Buffer[]=[];
      req.on('data',chunk=>chunks.push(chunk));
      req.on('end',()=>res.end(JSON.stringify({type:req.headers['content-type'],bytes:[...Buffer.concat(chunks)]})));
    } else if (path === '/denied') res.writeHead(302, { Location: 'https://undeclared.test/' }).end();
    else if (path === '/again') res.writeHead(302, { Location: '/ok' }).end();
    else if (path === '/redirect-loop') res.writeHead(302, { Location: '/redirect-loop' }).end();
    else if (path === '/large') {
      res.write(Buffer.alloc(5 * 1024 * 1024));
      res.end('x');
    } else if (path === '/unauthorized') res.writeHead(401).end();
    else if (path === '/permission') res.writeHead(403).end();
    else if (path === '/rate') res.writeHead(429).end();
    else if (path === '/malformed') res.end('plain text');
    else if (path !== '/slow') res.end(JSON.stringify({ ok: true, authorization: req.headers.authorization ?? null }));
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const spec = (path: string, hostname = '127.0.0.1'): RequestSpec => ({
    url: `https://${hostname}:${address.port}${path}`, hosts: [hostname], method: 'GET', headers: { authorization: 'Bearer fixture' },
    errors: {}, test: { loopback: true, ca: cert }
  });
  return { spec, hits, port: address.port };
}

test('child connector uses HTTPS, caps redirects, response size and time, and maps upstream failures', async t => {
  const { spec, hits } = await loopback(t);
  assert.deepEqual(await runConnector(spec('/ok')), { ok: true, authorization: 'Bearer fixture' });
  const bytes=[255,216,255,0,128];
  assert.equal(await runConnector({...spec('/jpeg'),jpeg:'download'}),Buffer.from(bytes).toString('base64'));
  assert.deepEqual(await runConnector({...spec('/upload'),method:'POST',headers:{'content-type':'image/jpeg'},
    jpeg:'upload',body:Buffer.from(bytes).toString('base64')}),{type:'image/jpeg',bytes});
  await assert.rejects(runConnector({...spec('/ok'),jpeg:'download'}),{code:'invalid_response'});
  assert.deepEqual(await runConnector(spec('/again')), { ok: true, authorization: 'Bearer fixture' });
  await assert.rejects(runConnector(spec('/denied')), { code: 'blocked_host' });
  await assert.rejects(runConnector({ ...spec('/denied'), method: 'POST' }), { code: 'blocked_host', outcomeUncertain: true });
  await assert.rejects(runConnector(spec('/redirect-loop')), { code: 'invalid_response' });
  assert.equal(hits.filter(path => path === '/redirect-loop').length, 4);
  for (const [path, code] of [
    ['/large', 'invalid_response'], ['/unauthorized', 'auth_expired'], ['/permission', 'permission_missing'],
    ['/rate', 'rate_limited'], ['/malformed', 'invalid_response']
  ]) await assert.rejects(runConnector(spec(path)), { code });
  const slow = spec('/slow');
  slow.test!.timeoutMs = 1000;
  await assert.rejects(runConnector(slow), { code: 'timeout' });
  assert.ok(hits.includes('/slow'));
});

test('connection uses the validated DNS result and revalidates each HTTPS redirect', async t => {
  const { spec, hits } = await loopback(t);
  const options = spec('/again', 'loopback.test');
  const addresses = [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.1', family: 4 }];
  let resolutions = 0;
  await assert.rejects(executeRequest(options, async () => [addresses[resolutions++]]), { code: 'blocked_host' });
  assert.deepEqual(hits, ['/again']);
  assert.equal(resolutions, 2);
});

test('connector child crash returns a structured error and the next operation starts a new child', async t => {
  const { spec } = await loopback(t);
  const failed = fileURLToPath(new URL('./fixtures/worker-exit.ts', import.meta.url));
  await assert.rejects(runConnector(spec('/ok'), failed), { code: 'network' });
  const previous = process.env.PM_MASTER_KEY_FILE;
  process.env.PM_MASTER_KEY_FILE = 'dummy-test-fixture';
  try {
    const worker = fileURLToPath(new URL('./fixtures/worker-environment.ts', import.meta.url));
    assert.deepEqual(await runConnector(spec('/ok'), worker), { masterKeyConfigured: false });
  } finally {
    if (previous === undefined) delete process.env.PM_MASTER_KEY_FILE;
    else process.env.PM_MASTER_KEY_FILE = previous;
  }
  assert.deepEqual(await runConnector(spec('/ok')), { ok: true, authorization: 'Bearer fixture' });
});

test('loaded connector routes through the gateway and production cannot enable loopback', async t => {
  const w = workspace(t);
  const { hits, port } = await loopback(t);
  const folder = join(w.config.modulesDir, 'fixture');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'connector.json'), JSON.stringify({ ...manifest, baseUrl: `https://localhost:${port}` }));
  const runtime = await openRuntime(w.config);
  try {
    const result = await runtime.gateway.submit(owner, 'connector.fixture.item.read', { pathParams: { id: 'demo' } });
    assert.equal(result.state, 'failed');
    assert.equal(result.error, 'blocked_host');
    assert.deepEqual(hits, []);
  } finally { runtime.store.db.close(); }
});


test('oversize JPEG and wrong upload media type are rejected before DNS',async()=>{
  const spec:RequestSpec={url:'https://example.test',hosts:['example.test'],method:'POST',headers:{'content-type':'image/jpeg'},errors:{},jpeg:'upload'};
  const dns=async()=>assert.fail('invalid media reached DNS');
  await assert.rejects(executeRequest({...spec,body:Buffer.alloc(5*1024*1024+1).toString('base64')},dns),{code:'invalid_input'});
  await assert.rejects(executeRequest({...spec,body:'AA==',headers:{'content-type':'image/png'}},dns),{code:'invalid_input'});
});


test('Zotero GET captures version and wait on cached, successful and failed responses',async t=>{
  const {spec}=await loopback(t);
  const send=(path:string,overrides:Partial<RequestSpec>={})=>executeRequest({...spec(path,'api.zotero.org'),zotero:true,...overrides},
    async()=>[{address:'127.0.0.1',family:4}]);
  for(const status of [200,304,429,503]) assert.deepEqual(await send('/zotero/'+status),{
    status,version:status===304?null:17,wait:status===429?86400:12,data:status===200?[]:null
  });
  await assert.rejects(send('/again'),{code:'blocked_host'});
});

test('incompatible Zotero requests are rejected before resolving a host',async()=>{
  const spec:RequestSpec={method:'GET',url:'https://api.zotero.org',hosts:['api.zotero.org'],headers:{},errors:{},zotero:true};
  const send=(overrides:Partial<RequestSpec>)=>executeRequest({...spec,...overrides},()=>assert.fail('unexpected DNS lookup'));
  await assert.rejects(send({url:'https://localhost',hosts:['localhost']}),{code:'blocked_host'});
  for(const mode of [{method:'POST'},{google:true},{body:''},{binary:'download'},{push:true},{jpeg:'download'}] as const)
    await assert.rejects(send(mode),{code:'invalid_input'});
});
