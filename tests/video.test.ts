import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { owner } from '../src/core/agents.ts';
import { harness } from './fixtures/harness.ts';

test('video library, watch history and ordered collections round-trip through gateway undo', async t => {
  const {gateway}=await harness(t,{PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url))});
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-26T00:01:00+08:00')});
  const read=(name:string,input?:unknown)=>gateway.read('video.'+name,input);
  const submit=(name:string,input:unknown)=>gateway.submit(owner,'video.'+name,input);
  const write=async(name:string,input:unknown)=>{
    const receipt=await submit(name,input);
    assert.equal(receipt.state,'succeeded',name);
    return receipt;
  };
  const undo=async(receipt:{id:string})=>assert.equal((await gateway.undo(receipt.id)).undoState,'succeeded');
  const base={title:'台北散步',link:'https://example.org/1',channel:'小林',tags:['旅行'],note:'=1+1'};
  for(const invalid of [{title:''},{link:''},{link:'javascript:alert(1)'},{link:'//example.org'},{source:'youtube'},{duration:2.5},{rating:0},{tags:['']}])
    await assert.rejects(submit('create',{...base,...invalid}),{code:'invalid_input'});
  const key='a-b_C012345';
  for(const [url,expected] of [
    ['youtube.com/watch?x=1&v='+key,key],['youtu.be/'+key+'?t=7',key],['m.youtube.com/watch?v='+key,key],
    ['www.youtube.com/shorts/'+key,key],['youtube.com.evil.test/watch?v='+key,null],
    ['example.org/?q=youtu.be/'+key,null],['youtu.be/'+key+'x',null]
  ]) {
    const receipt=await write('create',{...base,link:'https://'+url});
    assert.equal((await read('search'))[0].youtube_id,expected);
    await undo(receipt);
  }
  await write('create',base);
  const [video]=await read('search',{channel:base.channel,tag:'旅行',state:'想看',q:'散步'});
  const {id,updated}=video;
  await undo(await write('edit',{...base,id,updated,title:'另一版'}));
  assert.deepEqual((await read('search'))[0],video);
  assert.deepEqual(await read('search',{channel:'其他'}),[]);
  await assert.rejects(submit('set-state',{id,state:'看完',position:25}),{code:'invalid_input'});
  await assert.rejects(submit('log.add',{id,date:'2026-02-30'}),{code:'invalid_input'});
  await write('set-state',{id,updated,state:'看到一半',position:75});
  assert.equal((await submit('delete',{id,updated})).error,'action_conflict');
  const done=await write('set-state',{id,state:'看完'});
  let home=await read('home');
  assert.equal(home.videos[0].position,null);
  assert.equal(home.logs[0].date,'2026-11-26');
  await undo(await write('set-state',{id,state:'看完'}));
  assert.equal((await read('home')).logs.length,1);
  await undo(done);
  home=await read('home');
  assert.equal(home.videos[0].position,75);
  assert.equal(home.logs.length,0);
  await undo(await write('log.add',{id}));
  assert.equal((await read('home')).logs.length,0);
  await write('log.add',{id,date:'2001-01-02',note:'重看'});
  const [log]=(await read('home')).logs;
  await undo(await write('log.delete',{id:log.id,updated:log.updated}));
  await write('create',{title:'新片',link:'https://example.org/2'});
  home=await read('home');
  assert.equal(home.videos[0].id,id);
  const second=home.videos[1].id;
  const created=await write('collection.create',{name:'週末'});
  const p={id:(created.result as {id:string}).id};
  const detail=()=>read('collection.detail',p);
  await undo(await write('collection.edit',{...p,name:'改名'}));
  await write('collection.add',{...p,video:id});
  await write('collection.add',{...p,video:second});
  assert.equal((await submit('collection.add',{...p,video:id})).error,'action_conflict');
  const move=await write('collection.move',{...p,video:second,direction:'up'});
  assert.deepEqual((await detail()).videos,[second,id]);
  await undo(move);
  await undo(await write('collection.remove',{...p,video:id}));
  await undo(await write('collection.delete',p));
  const deleted=await write('delete',{id});
  assert.deepEqual((await detail()).videos,[second]);
  home=await read('home');
  assert.equal(home.logs[0].video,null);
  assert.equal(home.logs[0].title,base.title);
  await undo(deleted);
  assert.deepEqual((await detail()).videos,[id,second]);
  assert.deepEqual((await read('home')).logs,[log]);
  const secondDelete=await write('delete',{id});
  await write('collection.edit',{...p,name:'週末新版'});
  assert.notEqual((await gateway.undo(secondDelete.id)).undoState,'succeeded');
  assert.equal((await read('home')).logs[0].video,null);
  assert.deepEqual(await read('search',{q:'台北散步'}),[]);
  await write('edit',{...base,id:second});
  assert.match((await read('export')).csv,/"'=1\+1"/);
  assert.match((await read('export',{kind:'logs'})).csv,/2001-01-02/);
  assert.match((await read('export',{kind:'collections'})).csv,/週末/);
});
