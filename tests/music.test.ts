import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import '../modules/music/index.ts';
import { owner } from '../src/core/agents.ts';
import { harness } from './fixtures/harness.ts';

test('music logs, ordered playlists, exports and atomic undo through the gateway', async t => {
  const { gateway } = await harness(t, { PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url)) });
  const submit = (name:string, input:unknown) => gateway.submit(owner,'music.'+name,input);
  const read = (name:string, input?:unknown) => gateway.read('music.'+name,input);
  const write = async (name:string,input:unknown) => {
    const r = await submit(name,input);
    assert.equal(r.state,'succeeded',name);
    return r;
  };
  const undo = async (id:string) => assert.equal((await gateway.undo(id)).undoState,'succeeded');
  const original = {title:'山,海',artist:'樂團',link:'https://example.org/song',tags:['獨立'],rating:4,note:'=1+1'};
  for(const invalid of [{title:''},{rating:6},{rating:1.5},{tags:['']},{link:'javascript:alert(1)'},{link:'https://x/\n#EXTM3U'},{source:'remote'}])
    await assert.rejects(submit('track.create',{...original,...invalid}),{code:'invalid_input'});
  await write('track.create',original);
  const [track] = await read('library',{q:'獨立'});
  const id=track.id;
  await undo((await write('track.edit',{...original,id,updated:track.updated,title:'新版'})).id);
  assert.deepEqual((await read('library'))[0],track);
  const wanted=await write('want',{id,updated:track.updated});
  assert.equal((await submit('track.delete',{id,updated:track.updated})).error,'action_conflict');
  const log=await write('listen.add',{id,note:'通勤'});
  let home=await read('home');
  assert.equal(home.want.length,0);
  assert.equal(home.artists[0].count,1);
  assert.equal(home.tracks[0].title,track.title);
  const later=await write('listen.add',{id});
  await undo(later.id);
  await undo(log.id);
  assert.equal((await read('home')).want.length,1);
  await undo(wanted.id);
  await write('listen.add',{id,at:'2001-01-02T00:01:00+08:00',note:'通勤'});
  home=await read('home');
  assert.deepEqual(home.artists,[]);
  await undo((await write('listen.delete',{id:home.recent[0].id})).id);
  assert.match((await read('export.listens')).csv,/2001-01-02T00:01:00.000\+08:00/);
  assert.match((await read('export.tracks')).csv,/"'=1\+1"/);
  await write('track.create',{title:'無連結',artist:'甲'});
  const [second]=await read('library',{q:'無連結'});
  await write('playlist.create',{name:'散步'});
  const p={id:(await read('home')).playlists[0].id};
  const detail=()=>read('playlist.detail',p);
  await undo((await write('playlist.edit',{...p,name:'新版'})).id);
  await write('playlist.add',{...p,track:id});
  await write('playlist.add',{...p,track:second.id});
  assert.equal((await submit('playlist.add',{...p,track:id})).error,'action_conflict');
  const move=await write('playlist.move',{...p,track:second.id,direction:'up'});
  assert.deepEqual((await detail()).tracks,[second.id,id]);
  await undo(move.id);
  assert.deepEqual((await detail()).tracks,[id,second.id]);
  assert.equal((await read('export.playlist',p)).text,'#EXTM3U\n#EXTINF:-1,樂團 - 山,海\nhttps://example.org/song\n');
  await undo((await write('playlist.remove',{...p,track:id})).id);
  await undo((await write('playlist.delete',p)).id);
  const deleted=await write('track.delete',{id});
  assert.deepEqual((await detail()).tracks,[second.id]);
  assert.equal((await read('home')).recent[0].track,null);
  assert.equal((await read('home')).recent[0].artist,'樂團');
  const change=await write('playlist.edit',{...p,name:'改名'});
  assert.notEqual((await gateway.undo(deleted.id)).undoState,'succeeded');
  assert.deepEqual(await read('library',{q:'獨立'}),[]);
  await undo(change.id);
  // A failed undo receipt is terminal. Exercise successful restoration on a fresh deletion.
  await write('listen.add',{id:second.id});
  await undo((await write('track.delete',{id:second.id})).id);
  assert.deepEqual((await detail()).tracks,[second.id]);
  assert.equal((await read('home')).recent[0].track,second.id);
  const temp=await write('track.create',{title:'測試',artist:'測試'});
  await undo(temp.id);
  const tempPlaylist=await write('playlist.create',{name:'測試'});
  await undo(tempPlaylist.id);
});


test('music monthly counts use Taipei midnight and distinguish tracks with identical names', async t => {
  const { gateway } = await harness(t, { PM_MODULES_DIR:fileURLToPath(new URL('../modules/',import.meta.url)) });
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-01T00:30:00+08:00')});
  for (const album of ['現場','錄音室']) {
    const r=await gateway.submit(owner,'music.track.create',{title:'雨',artist:'林',album});
    const {id}=r.result as {id:string};
    for (const at of ['2026-10-31T23:59:59+08:00','2026-11-01T00:00:00+08:00','2026-12-01T00:00:00+08:00']) {
      assert.equal((await gateway.submit(owner,'music.listen.add',{id,at})).state,'succeeded');
    }
  }
  const home=await gateway.read('music.home');
  assert.deepEqual(home.tracks.map((r:{count:number})=>r.count),[1,1]);
  assert.equal(home.artists[0].count,2);
});
