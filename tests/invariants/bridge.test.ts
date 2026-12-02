import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { Bridge } from '../../agentd/agentd.ts';
import { Tmux } from '../../agentd/tmux.ts';
import { workspace } from '../fixtures/harness.ts';

const chat = 'chat0001';
for (const type of ['send','keys','interrupt','answer']) {
  for (const boundary of ['claim-save','before-effect','after-effect','receipt','ack','same-process']) {
    test(type+' redelivery at '+boundary, async t => {
      const dir = workspace(t).root, file = join(dir,'chats.json');
      const old = {chats:{[chat]:{name:'pimo-chat0001',kind:'codex',state:'working'}},queue:[],open:{},receipts:{}};
      writeFileSync(file,JSON.stringify(old));
      const cmd = {id:'c',chat,type,payload:{text:'hello',keys:['Enter'],id:'p',answer:{decision:'allow'}}};
      let effects = 0, acknowledged = false, failAck = true;
      const acks:{ok:boolean,error?:string}[] = [];
      const restart = () => {
        const bridge = new Bridge(dir,new Tmux(),async (path,body) => {
          if (path.startsWith('commands?')) return acknowledged?[]:[cmd];
          acks.push(body as typeof acks[number]);
          if (boundary === 'ack') acknowledged = true;
          if (failAck) throw Error('ack failed');
          acknowledged = true;
        });
        const effect = () => { effects++; };
        t.mock.method(bridge.tmux,'keys',effect);
        t.mock.method(bridge.tmux,'send',effect);
        const socket = new Socket();
        t.mock.method(socket,'end',effect);
        bridge.prompts.set('p',{chat,kind:'permission',event:'PermissionRequest',input:{},socket});
        return bridge;
      };
      let bridge = restart();
      assert.deepEqual(bridge.data.claims,{});
      const save = bridge.save.bind(bridge);
      const fail = t.mock.method(bridge,'save',()=>{
        if (bridge.data.claims.c && boundary === 'claim-save') throw Error('crash');
        if (bridge.data.receipts.c && ['after-effect','same-process'].includes(boundary)) throw Error('crash');
        save();
        if (bridge.data.claims.c && boundary === 'before-effect') throw Error('crash');
      });
      await assert.rejects(bridge.poll(),/crash|ack failed/);
      assert.equal(effects,['claim-save','before-effect'].includes(boundary)?0:1);
      if (boundary !== 'same-process') fail.mock.restore();
      if (boundary !== 'same-process') bridge = restart();
      const uncertain = ['before-effect','after-effect'].includes(boundary);
      if (uncertain) {
        await assert.rejects(bridge.poll(),/ack failed/);
        bridge = restart();
      }
      failAck = false;
      await bridge.poll();
      assert.ok(acknowledged);
      assert.equal(effects,boundary === 'before-effect'?0:1);
      assert.equal(acks.at(-1)?.ok,!uncertain);
      assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).claims,{});
      const notices = bridge.data.queue.flatMap(e=>e.items).filter(e=>e.type === 'prompt.open');
      assert.equal(notices.length,uncertain?1:0);
      if (uncertain) {
        assert.match(acks.at(-1)!.error!,/中斷.*可能已經執行.*檢查終端畫面.*重新傳送/);
        const id = (notices[0].prompt as {id:string}).id;
        t.mock.method(bridge.tmux,'sessions',async()=>['pimo-chat0001']);
        t.mock.method(bridge.tmux,'dead',async()=>false);
        t.mock.method(bridge.tmux,'screen',async()=>'new screen');
        await bridge.screensTick();
        assert.equal(bridge.data.open[id],chat);
        await bridge.command({...cmd,type:'keys'});
        bridge.screens.clear();
        await bridge.screensTick();
        assert.equal(bridge.data.open[id],undefined);
      }
    });
  }
}
