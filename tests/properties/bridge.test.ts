import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Bridge } from '../../agentd/agentd.ts';
import { Tmux } from '../../agentd/tmux.ts';
import { check } from '../fixtures/property.ts';
import { workspace } from '../fixtures/harness.ts';

test('terminal tmux cleanup protects shared session names', t=>check({
  runs:5,generate:r=>({suffix:r.int(1,99999),state:r.pick(['ended','failed'] as const)})
},async ({suffix,state})=>{
  const {root}=workspace(t), name='pimo-'+suffix, live=new Set([name,name+'-done']);
  const kills:string[]=[];
  const tmux=new Tmux(async args=>{
    if(args[0]==='list-sessions') return [...live].join('\n');
    if(args[0]==='kill-session') {kills.push(args[2]); live.delete(args[2].slice(1));}
    return '';
  });
  const bridge=new Bridge(root,tmux,async()=>[],root);
  bridge.data.chats.one={kind:'claude',name,state};
  bridge.data.chats.active123={kind:'claude',name,state:'idle'};
  bridge.data.chats.three={kind:'claude',name:name+'-done',state};
  await bridge.screensTick();
  await bridge.screensTick();
  assert.deepEqual(kills,['='+name+'-done']);
  assert.ok(live.has(name));
  bridge.tmux=new Tmux(async()=>{throw Error("can't find session: "+name)});
  await bridge.command({chat:'active123',type:'stop',payload:{}});
  assert.equal(bridge.data.chats.active123.state,'ended');
}));

test('launch uses an existing directory inside the resolved home',t=>check({
  runs:4,generate:r=>'user'+r.int(1,999)
},async name=>{
  const {root}=workspace(t), home=join(root,name), sibling=home+'2';
  mkdirSync(join(home,'sub'),{recursive:true});mkdirSync(sibling);
  symlinkSync(sibling,join(home,'escape'));
  const calls:string[][]=[];
  const bridge=new Bridge(root,new Tmux(async args=>{calls.push(args);return '';}),async()=>[],home);
  for(const [index,cwd] of [sibling,'~/escape','~/missing','~','~/sub'].entries()) {
    const start=()=>bridge.command({chat:'abcd123'+index,type:'start',payload:{kind:'codex',mode:'ask',cwd,text:'test'}});
    if(index<3) await assert.rejects(start);
    else await start();
  }
  assert.deepEqual(calls.filter(args=>args[0]==='new-session').map(args=>args[5]),[home,join(home,'sub')].map(p=>realpathSync(p)));
}));
