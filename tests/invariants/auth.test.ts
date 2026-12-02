import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enroll, harness, loadStepUp } from '../fixtures/harness.ts';

test('bank challenge consumption, idle sessions and recovery boundaries', async t => {
  const states = new Set<string>();
  let cases = 0, now = Date.now();
  t.mock.method(Date,'now',()=>now);
  for (const reset of ['recover','remove'] as const) for (const order of ['12R','21R','1R2','2R1','R12','R21']) {
    const h = await harness(t), first = await enroll(h);
    const secret = (cookie:string) => cookie.split(';')[0].split('=')[1];
    await loadStepUp(h,first.device,first.headers);
    const session = h.auth.session(secret(first.setCookie));
    const second = await enroll(h,h.auth.issueDevice(session));
    const other = h.auth.session(secret(second.setCookie));
    const challenges = await Promise.all([session,other].map(s=>h.auth.assertionOptions('bank',s)));
    const checks = [first,second].map(({device},i) => {
      const {options,challengeId} = challenges[i];
      const response = device.assertion(options.challenge,h.config.origin,h.config.rpId);
      return () => h.auth.assertionVerify('bank',challengeId,response,[session,other][i].hash);
    });
    let revoked = false;
    for (const op of order) {
      if (op !== 'R') {
        const check = checks[Number(op)-1];
        if (revoked) await assert.rejects(check(),{code:'auth_failed'});
        else { await check(); await assert.rejects(check(),{code:'auth_failed'}); }
        continue;
      }
      if (reset === 'recover') {
        const token = h.auth.recover(first.recoveryCodes[0]);
        assert.throws(()=>h.auth.recover(first.recoveryCodes[0]),{code:'auth_failed'});
        await enroll(h,token);
      } else h.auth.deletePasskey(session,String(h.store.db.prepare('SELECT id FROM credentials ORDER BY rowid DESC LIMIT 1').get()!.id));
      revoked = true;
    }
    for (const check of checks) await assert.rejects(check(),{code:'auth_failed'});
    const alive = [first,second].map(user => {
      try { h.auth.session(secret(user.setCookie)); return true; }
      catch (err) { assert.equal((err as {code:string}).code,'unauthorized'); return false; }
    });
    assert.deepEqual(alive,[reset === 'remove',false]);
    const bank = [session,other].map(s=>h.auth.useBank(s));
    assert.deepEqual(bank,[reset === 'remove' && order.indexOf('1') < order.indexOf('R'),false]);
    states.add(JSON.stringify([alive,bank]));
    cases++;
  }
  const h = await harness(t), user = await enroll(h);
  const session = h.auth.session(user.setCookie.split(';')[0].split('=')[1]);
  for (const offset of [-1,0,1]) {
    const {options,challengeId} = await h.auth.assertionOptions('bank',session);
    const until = Number(h.store.db.prepare('SELECT expires FROM challenges WHERE id=?').get(challengeId)!.expires);
    now = until+offset;
    const assertion = user.device.assertion(options.challenge,h.config.origin,h.config.rpId);
    const call = h.auth.assertionVerify('bank',challengeId,assertion,session.hash);
    if (offset < 0) await call;
    else await assert.rejects(call,{code:'auth_failed'});
    for (const idle of [-1,0,1]) for (const bank of [-1,0,1]) {
      h.store.db.prepare('UPDATE sessions SET idle=?,bank_until=? WHERE hash=?').run(now+idle,now+bank,session.hash);
      assert.equal(h.auth.useBank(session),idle > 0 && bank > 0);
      cases++;
    }
    h.store.db.prepare('UPDATE sessions SET idle=?').run(now+86400000);
  }
  t.diagnostic(`${cases} interleaving/deadline cases, ${states.size} post-revocation states`);
});

test('verification that is already in flight rechecks the credential and session', async t => {
  const h = await harness(t), first = await enroll(h);
  const session = h.auth.session(first.setCookie.split(';')[0].split('=')[1]);
  for (const change of ['keep','logout','remove','recover']) {
    await loadStepUp(h,first.device,first.headers);
    const fresh = h.auth.session(first.setCookie.split(';')[0].split('=')[1]);
    const other = await enroll(h,h.auth.issueDevice(fresh));
    const target = h.auth.session(other.setCookie.split(';')[0].split('=')[1]);
    const {options,challengeId} = await h.auth.assertionOptions('bank',target);
    const response = other.device.assertion(options.challenge,h.config.origin,h.config.rpId);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const subtle = crypto.subtle, verify = subtle.verify.bind(subtle);
    const hook = t.mock.method(subtle,'verify',async (...args:Parameters<typeof verify>)=>{
      const valid = await verify(...args);
      entered.resolve();
      await release.promise;
      return valid;
    });
    const flight = h.auth.assertionVerify('bank',challengeId,response,target.hash);
    await entered.promise;
    hook.mock.restore();
    if (change === 'logout') h.auth.logout(target);
    if (change === 'remove') h.auth.deletePasskey(fresh,response.id);
    if (change === 'recover') await enroll(h,h.auth.recover(first.recoveryCodes[0]));
    release.resolve();
    if (change === 'keep') await flight;
    else await assert.rejects(flight,{code:change === 'logout'?'unauthorized':'auth_failed'});
    assert.equal(h.auth.useBank(target),change === 'keep');
    if (change === 'recover') assert.equal(h.auth.useBank(session),false);
  }
  t.diagnostic('4 in-flight verification interleavings');
});
