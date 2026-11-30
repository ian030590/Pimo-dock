import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createAgent } from '../src/core/agents.ts';
import { Gateway } from '../src/core/gateway.ts';
import { archiveDigest, releaseLabel, verifyRelease } from '../src/deployment/archive.ts';
import { Deployments } from '../src/deployment/deployments.ts';
import { activationAction, verifyTicket } from '../src/deployment/ticket.ts';
import { enroll, harness, loadStepUp } from './fixtures/harness.ts';
import { fixtureRelease } from './fixtures/release.ts';

const sha = 'a'.repeat(40);

async function deliveryHarness(t: TestContext, delay = 0) {
  const h = await harness(t, { PM_DEPLOY_DIR: '.', PM_APPROVAL_DELAY_MS: String(delay) });
  const root = join(h.root, 'delivery');
  for (const name of ['inbox', 'candidates', 'tickets']) mkdirSync(join(root, name), { recursive: true });
  const gateway = new Gateway(h.store, delay);
  const deployments = new Deployments(h.store, gateway, root, pathToFileURL(join(root, 'PM_RELEASE.json')));
  return { ...h, root, gateway, deployments };
}

test('release version shows the manifest commit time in Taipei to the minute', () => {
  assert.equal(releaseLabel('2026-11-25T13:26:57.000Z'), '2026-11-25 21:26');
  assert.equal(verifyRelease(fixtureRelease(sha), sha).version, '2026-01-01 08:00');
});

test('release parser rejects traversal, links, duplicate paths and a mismatched advertised SHA', () => {
  assert.equal(verifyRelease(fixtureRelease(sha), sha).title, '<commit note>');
  assert.throws(() => verifyRelease(fixtureRelease(sha, [{ path: 'src/../private' }]), sha));
  assert.throws(() => verifyRelease(fixtureRelease(sha, [{ path: 'src/link', type: '2' }]), sha));
  assert.throws(() => verifyRelease(fixtureRelease(sha, [{ path: 'src/server.ts' }]), sha));
  assert.throws(() => verifyRelease(fixtureRelease(sha, [], 'b'.repeat(40)), sha));
});

test('intake requires the owner to step up and approve exact held bytes before writing a signed ticket', async t => {
  const h = await deliveryHarness(t);
  const { root, gateway, deployments } = h;
  const valid = fixtureRelease(sha);
  const invalidSha = 'b'.repeat(40);
  writeFileSync(join(root, 'inbox', sha + '.tar.gz'), valid);
  writeFileSync(join(root, 'inbox', invalidSha + '.tar.gz'), fixtureRelease(invalidSha, [{ path: 'src/../private' }]));
  await deployments.intake();
  assert.deepEqual(readdirSync(join(root, 'inbox')), []);
  assert.deepEqual(readdirSync(join(root, 'candidates')), [sha + '.tar.gz']);
  assert.deepEqual(readdirSync(join(root, 'tickets')), []);
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE transition = 'candidate_rejected'").get()?.n, 1);
  const [row] = deployments.list();
  assert.equal(row.state, 'received');
  assert.equal(row.actionState, 'pending');
  const id = String(row.actionId);
  const hash = String(row.payloadHash);
  const { device, headers } = await enroll(h);
  const bearer = { Authorization: 'Bearer ' + createAgent(h.store, 'delivery-test', ['demo.read']) };
  assert.equal((await h.call('/api/deployments')).status, 401);
  assert.equal((await h.call('/api/deployments', 'GET', undefined, bearer)).status, 403);
  assert.equal((await h.call('/api/deployments', 'GET', undefined, headers)).status, 200);
  const approval = '/api/approvals/' + id + '/approve';
  assert.equal((await h.call(approval, 'POST', { payloadHash: hash }, bearer)).status, 403);
  assert.equal((await h.call('/api/actions', 'POST', { name: activationAction, input: {} }, headers)).status, 403);
  assert.equal((await h.call(approval, 'POST', { payloadHash: hash }, headers)).status, 403);
  await loadStepUp(h, device, headers);
  assert.equal((await h.call(approval, 'POST', { payloadHash: '0'.repeat(64) }, headers)).status, 409);
  assert.equal((await h.call(approval, 'POST', { payloadHash: hash }, headers)).status, 200);
  assert.equal(deployments.list()[0].state, 'approved');
  await gateway.tick();
  const ticket = readFileSync(join(root, 'tickets', id + '.json'));
  assert.deepEqual(verifyTicket(h.store.key, ticket), { sha, sha256: archiveDigest(valid), actionId: id });
  assert.throws(() => verifyTicket(h.store.key, Buffer.from(ticket.toString().replace(sha, invalidSha))));
  assert.throws(() => deployments.record(sha, '0'.repeat(64), id, 'activating', ''));
  deployments.record(sha, archiveDigest(valid), id, 'activating', '');
  deployments.record(sha, archiveDigest(valid), id, 'rolled_back', '演練回復');
  assert.equal(deployments.list()[0].state, 'rolled_back');
  assert.throws(() => deployments.record(sha, archiveDigest(valid), id, 'activating', ''));

  const other = fixtureRelease(invalidSha);
  writeFileSync(join(root, 'inbox', invalidSha + '.tar.gz'), other);
  await deployments.intake();
  const held = deployments.list().find(row => row.sha === invalidSha)!;
  const heldId = String(held.actionId);
  assert.equal((await h.call('/api/approvals/' + heldId + '/approve', 'POST', {
    payloadHash: held.payloadHash
  }, headers)).status, 200);
  writeFileSync(join(root, 'candidates', invalidSha + '.tar.gz'), fixtureRelease(invalidSha, [{ path: 'src/change.ts' }]));
  await gateway.tick();
  assert.deepEqual(readdirSync(join(root, 'tickets')), [id + '.json']);
  assert.equal(deployments.list().find(row => row.sha === invalidSha)?.state, 'failed');
});

test('redelivery after cancellation creates a fresh pending approval for the same release', async t => {
  const { root, store, gateway, deployments } = await deliveryHarness(t, 60_000);
  const bytes = fixtureRelease(sha);
  const file = join(root, 'inbox', sha + '.tar.gz');
  writeFileSync(file, bytes);
  await deployments.intake();
  const [first] = deployments.list();
  assert.equal(first.actionState, 'pending');
  gateway.approve(String(first.actionId), String(first.payloadHash), Date.now() + 60_000);
  gateway.decide(String(first.actionId), 'cancel');
  assert.equal(deployments.list()[0].state, 'failed');
  assert.equal(deployments.list()[0].actionState, 'cancelled');

  writeFileSync(file, bytes);
  await deployments.intake();
  const [retry] = deployments.list();
  assert.notEqual(retry.actionId, first.actionId);
  assert.equal(retry.state, 'received');
  assert.equal(retry.actionState, 'pending');
  assert.equal(retry.payloadHash, first.payloadHash);
  assert.equal(retry.approvedAt, null);
  assert.equal(retry.reason, null);
  assert.deepEqual(store.db.prepare('SELECT request_key FROM actions ORDER BY request_key').all().map(row => row.request_key),
    [sha + ':1', sha + ':2']);
});

test('redelivery is idempotent while pending and a different digest for the same SHA is audited', async t => {
  const { root, store, deployments } = await deliveryHarness(t);
  const bytes = fixtureRelease(sha);
  const file = join(root, 'inbox', sha + '.tar.gz');
  writeFileSync(file, bytes);
  await deployments.intake();
  const expected = deployments.list();
  assert.equal(expected[0].actionState, 'pending');

  writeFileSync(file, bytes);
  await deployments.intake();
  assert.deepEqual(deployments.list(), expected);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM actions').get()?.n, 1);

  const different = fixtureRelease(sha, [{ path: 'src/change.ts' }]);
  writeFileSync(file, different);
  await deployments.intake();
  assert.deepEqual(deployments.list(), expected);
  assert.deepEqual(readFileSync(join(root, 'candidates', sha + '.tar.gz')), bytes);
  assert.deepEqual(readdirSync(join(root, 'inbox')), []);
  assert.equal(store.db.prepare("SELECT payload_hash FROM audit WHERE transition = 'candidate_rejected'").get()?.payload_hash,
    archiveDigest(different));
});

test('the approval page serves its responsive stylesheet under the same-origin CSP', async t => {
  const { call } = await harness(t,{PM_DEPLOY_DIR:'.'});
  const page = await call('/deploy');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('Content-Security-Policy')!, /style-src 'self'/);
  assert.match(await page.text(), /rel="stylesheet" href="\/deploy\.css"/);
  const style = await call('/deploy.css');
  assert.equal(style.status, 200);
  assert.equal(style.headers.get('Content-Type'), 'text/css; charset=utf-8');
  const css = await style.text();
  assert.match(css, /overflow-wrap: anywhere/);
  assert.match(css, /min-height: 44px/);
  assert.match(css, /button\.primary\s*\{[^}]*background: var\(--primary\)/);
});

for (const stage of ['pending', 'scheduled', 'ticket', 'equal time', 'late older']) {
  test('superseding releases handles ' + stage, async t => {
    const { root, store, gateway, deployments } = await deliveryHarness(t);
    const other = 'b'.repeat(40);
    const firstTime = '2026-01-01T00:00:00.005Z';
    const nextTime = stage === 'equal time' ? firstTime :
      stage === 'late older' ? '2026-01-01T00:00:00.004Z' : '2026-01-01T00:00:00.006Z';
    writeFileSync(join(root, 'inbox', sha + '.tar.gz'), fixtureRelease(sha, [], sha, firstTime));
    await deployments.intake();
    const [first] = deployments.list();
    if (stage === 'equal time') store.db.prepare('UPDATE deployments SET release_created_at = NULL WHERE sha = ?').run(sha);
    if (stage === 'scheduled' || stage === 'ticket') {
      gateway.approve(String(first.actionId), String(first.payloadHash), Date.now() + 10000);
      if (stage === 'ticket') await gateway.tick();
    }
    writeFileSync(join(root, 'inbox', other + '.tar.gz'), fixtureRelease(other, [], other, nextTime));
    await deployments.intake();
    const older = stage === 'late older' ? other : sha;
    const cancelled = deployments.list().find(row => row.sha === older)!;
    const winner = deployments.list().find(row => row.sha !== older)!;
    assert.equal(cancelled.actionState, 'cancelled');
    assert.equal(cancelled.state, 'failed');
    assert.equal(cancelled.reason, '已有較新的版本 ' + winner.version + '，此版本不再上線');
    assert.ok(!gateway.listApprovals(true).some(row => row.id === cancelled.actionId));
    assert.ok(store.db.prepare('SELECT summary FROM audit WHERE summary LIKE ?').get('%' + cancelled.reason));
    assert.equal(winner.actionState, 'pending');
    gateway.approve(String(winner.actionId), String(winner.payloadHash), Date.now() + 10000);
    await gateway.tick();
    assert.throws(() => gateway.approve(String(cancelled.actionId), String(cancelled.payloadHash), Date.now() + 10000));
    assert.deepEqual(readdirSync(join(root, 'tickets')), [winner.actionId + '.json']);
    assert.deepEqual(readdirSync(join(root, 'candidates')), [winner.sha + '.tar.gz']);
  });
}

test('a newer live manifest prevents ticket issuance at execution', async t => {
  const { root, gateway, deployments } = await deliveryHarness(t);
  writeFileSync(join(root, 'inbox', sha + '.tar.gz'), fixtureRelease(sha));
  await deployments.intake();
  const [row] = deployments.list();
  gateway.approve(String(row.actionId), String(row.payloadHash), Date.now() + 10000);
  writeFileSync(join(root, 'PM_RELEASE.json'), JSON.stringify({ createdAt: '2026-01-01T00:00:00.001Z' }));
  await gateway.tick();
  const [failed] = deployments.list();
  assert.equal(failed.actionState, 'failed');
  assert.equal(failed.reason, '此版本比目前上線的版本舊，已略過');
  assert.deepEqual(readdirSync(join(root, 'tickets')), []);
});

test('Control host refusal after ticket issuance records a failed approval and its reason', async t => {
  const { root, gateway, deployments } = await deliveryHarness(t);
  const bytes = fixtureRelease(sha);
  writeFileSync(join(root, 'inbox', sha + '.tar.gz'), bytes);
  await deployments.intake();
  const [row] = deployments.list();
  const id = String(row.actionId);
  gateway.approve(id, String(row.payloadHash), Date.now() + 10000);
  await gateway.tick();
  deployments.record(sha, archiveDigest(bytes), id, 'activating', '');
  deployments.record(sha, archiveDigest(bytes), id, 'failed', '此版本比目前上線的版本舊，已略過');
  const [result] = gateway.listApprovals(true);
  assert.equal(result.state, 'failed');
  assert.equal(result.error, 'older_release');
  assert.equal(result.reason, '此版本比目前上線的版本舊，已略過');
});
