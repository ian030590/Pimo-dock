import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import '../modules/agents/index.ts';
import { createAgent, owner } from '../src/core/agents.ts';
import { harness } from './fixtures/harness.ts';

test('agents board dispatch, guarded transitions, bounded logs and undo through the gateway', async t => {
  const { gateway,store,call } = await harness(t,{ PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url)) });
  const submit = (name:string,input:unknown) => gateway.submit(owner,'agents.'+name,input);
  const read = (name:string,input?:unknown) => gateway.read('agents.'+name,input);
  const undo = async (receipt:{ id:string }) => assert.equal((await gateway.undo(receipt.id)).undoState,'succeeded');
  const p = { name:'mini',kind:'Codex' };
  const created = await submit('profile.create',p);
  const [profile] = await read('profiles');
  assert.equal(profile.name,'mini');
  const rename = await submit('profile.edit',{ ...p,id:profile.id,name:'mini-2' });
  assert.equal((await read('profiles'))[0].name,'mini-2');
  await undo(rename);
  for (const v of [{ name:'Mini' },{ kind:'bad' },{ extra:true }])
    await assert.rejects(submit('profile.create',{ ...p,...v }),{ code:'invalid_input' });
  const input = { profile:profile.id,title:'一般工作',instructions:'<script>literal</script>' };
  const first = await submit('job.create',input);
  const urgent = await submit('job.create',{ ...input,title:'優先工作',priority:'優先' });
  const [{ id,updated }] = await read('board',{ profile:profile.id });
  const detail = () => read('job.detail',{ id });
  const edit = await submit('job.edit',{ ...input,id,updated,title:'新版' });
  assert.equal((await submit('job.cancel',{ id,updated })).error,'action_conflict');
  await undo(edit);
  const cancel = await submit('job.cancel',{ id,updated });
  assert.equal((await detail()).state,'已停止');
  await undo(cancel);
  assert.equal((await submit('profile.delete',{ id:profile.id })).error,'action_conflict');
  const token = createAgent(store,'mini',['agents.job.claim','agents.job.report']);
  const headers = { Authorization:'Bearer '+token };
  const post = (name:string,input:unknown) => call('/api/actions','POST',{ name:'agents.'+name,input },headers);
  assert.equal((await post('job.delete',{ id })).status,403);
  const claims = await Promise.all(Array.from({ length:3 },() => post('job.claim',{ name:'mini' }).then(r => r.json())));
  assert.equal(claims.filter(r => r.result).length,2);
  assert.deepEqual(claims.filter(r => r.result).map(r => r.result.title),['優先工作','一般工作']);
  assert.equal((await submit('job.edit',{ ...input,id })).error,'action_conflict');
  assert.equal((await submit('job.report',{ name:'other',id })).error,'action_conflict');
  await assert.rejects(submit('job.report',{ name:'mini',id,lines:['x'.repeat(4001)] }),{ code:'invalid_input' });
  for (let i=0;i<10;i++)
    await submit('job.report',{ name:'mini',id,lines:Array.from({ length:50 },(_,j) => String(50*i+j)) });
  const logged = await detail();
  assert.equal(logged.log.length,500);
  assert.equal(logged.log[0].text,'0');
  const extra = await submit('job.report',{ name:'mini',id,lines:['500','501'] });
  assert.equal((await detail()).log[0].text,'2');
  await undo(extra);
  assert.deepEqual(await detail(),logged);
  const request = await submit('job.request-stop',{ id });
  assert.equal((await detail()).stopRequested,true);
  await undo(request);
  await submit('job.request-stop',{ id });
  const stopped = await (await post('job.report',{ id,name:'mini',finish:'完成',summary:'收到停止要求' })).json();
  assert.deepEqual(stopped.result,{ stopRequested:true });
  const done = await detail();
  assert.equal(done.state,'已停止');
  assert.ok(done.finished >= done.claimed);
  assert.equal(done.summary,'收到停止要求');
  assert.equal((await submit('job.report',{ name:'mini',id })).error,'action_conflict');
  const retry = await submit('job.retry',{ id });
  assert.equal((await read('board')).length,3);
  await undo(retry);
  const removed = await submit('job.delete',{ id });
  await undo(removed);
  assert.deepEqual(await detail(),done);
  assert.ok((await read('export')).jobs.some((j:typeof done) => j.id === id && j.log.length === 500));
  for (const claim of claims.filter(r => r.result && r.result.id !== id)) await undo(claim);
  await undo(first);
  await undo(stopped);
  for (const finish of ['失敗','完成']) {
    // An existing stop request takes precedence over the result supplied by the agent.
    assert.equal((await detail()).state,'執行中');
    const r = await submit('job.report',{ id,name:'mini',finish });
    assert.equal((await detail()).state,'已停止');
    await undo(r);
  }
  assert.equal((await gateway.undo(urgent.id)).undoState,'needs_attention');
  assert.equal((await gateway.undo(created.id)).undoState,'needs_attention');
});

test('finished profiles retain history and can be deleted and restored', async t => {
  const { gateway } = await harness(t,{ PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url)) });
  const submit = (name:string,input:unknown) => gateway.submit(owner,'agents.'+name,input);
  const read = (name:string,input?:unknown) => gateway.read('agents.'+name,input);
  await submit('profile.create',{ name:'mini',kind:'Hermes' });
  const [p] = await read('profiles');
  for (const finish of ['完成','失敗']) {
    await submit('job.create',{ title:finish,instructions:'',profile:p.id });
    await submit('job.claim',{ name:'mini' });
    const running = (await read('board')).find((j:{state:string}) => j.state === '執行中');
    await submit('job.report',{ id:running.id,name:'mini',finish });
    assert.equal((await read('job.detail',{ id:running.id })).state,finish);
  }
  const removed = await submit('profile.delete',{ id:p.id });
  assert.deepEqual(await read('profiles'),[]);
  assert.equal((await read('board')).length,2);
  assert.equal((await gateway.undo(removed.id)).undoState,'succeeded');
  assert.deepEqual(await read('profiles'),[p]);
});
