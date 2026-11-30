import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import '../modules/calendar/index.ts';
import { owner } from '../src/core/agents.ts';
import { harness } from './fixtures/harness.ts';

test('calendar series, range boundaries, iCalendar and reversible writes', async t => {
  const { gateway, store } = await harness(t, { PM_MODULES_DIR: fileURLToPath(new URL('../modules/', import.meta.url)) });
  const write = (name: string,input: unknown) => gateway.submit(owner,'calendar.'+name,input);
  const day = (day: string) => gateway.read('calendar.agenda',{ day });
  const event = { title:'月底', allDay:true, start:'2024-01-31', end:'2024-02-01', repeat:'monthly', until:'2024-03-31' };
  const created = await write('create',event);
  const [first] = await day('2024-02-01');
  assert.equal(first.event.source,null);
  assert.equal(first.event.source_id,null);
  assert.deepEqual(await day('2024-02-29'),[]);
  assert.equal((await day('2024-04-01'))[0].start,'2024-03-31');
  assert.deepEqual(await day('2024-05-01'),[]);
  const before = { id:first.event.id, updated:first.event.updated };
  const edit = await write('edit',{ ...event,...before,title:'盤點' });
  assert.equal((await write('edit',{ ...event,...before })).error,'action_conflict');
  assert.equal((await write('delete',before)).error,'action_conflict');
  const remove = await write('delete',{id:before.id});
  assert.deepEqual(await day('2024-01-31'),[]);
  assert.equal((await gateway.undo(remove.id)).undoState,'succeeded');
  assert.equal((await day('2024-03-31'))[0].event.title,'盤點');
  assert.equal((await gateway.undo(edit.id)).undoState,'succeeded');
  assert.deepEqual((await day('2024-03-31'))[0].event,first.event);
  const timed = { title:'會議',allDay:false,start:'2024-02-28T23:30',end:'2024-02-29T00:00',
    repeat:'daily', until:'2024-03-01',location:'家,中;北',note:'文'.repeat(80)+'\\a\r\nb' };
  await write('create',timed);
  assert.deepEqual((await day('2024-02-29')).map((o:{start:string})=>o.start),['2024-02-29T23:30']);
  await write('create',{...event,start:'2024-02-29',end:'2024-02-29',repeat:'yearly',until:null});
  assert.equal((await day('2028-02-29')).length,1);
  assert.deepEqual(await day('2025-02-28'),[]);
  await write('create',{...timed,repeat:'weekly',until:null});
  assert.equal((await day('2024-03-06')).length,1);
  const range = await gateway.read('calendar.range',{from:'2024-02-29',to:'2024-03-01'});
  assert.deepEqual(range.map((o:{start:string})=>o.start),['2024-02-29','2024-02-29T23:30','2024-03-01T23:30']);
  const { ics } = await gateway.read('calendar.export');
  assert.ok(ics.split('\r\n').every((s:string)=>Buffer.byteLength(s)<=75));
  const unfolded = ics.replaceAll('\r\n ','');
  for (const line of ['DTSTART;VALUE=DATE:20240131','DTEND;VALUE=DATE:20240202','RRULE:FREQ=MONTHLY;UNTIL=20240331',
    'DTSTART;TZID=Asia/Taipei:20240228T233000','RRULE:FREQ=DAILY;UNTIL=20240301T155959Z','BEGIN:VTIMEZONE',
    'LOCATION:家\\,中\\;北','DESCRIPTION:'+'文'.repeat(80)+'\\\\a\\nb']) assert.ok(unfolded.includes(line),line);
  assert.equal((await gateway.undo(created.id)).undoState,'succeeded');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM m_calendar_events').get()?.n,3);
  for (const invalid of [{title:' '},{allDay:false},{end:'2024-01-30'},{start:'2024-02-30'},{until:'2023-01-01'},
    {repeat:'none'},{repeat:'hourly'},{source:'external'},{allDay:false,start:'2024-01-31T24:00'}])
    await assert.rejects(write('create',{...event,...invalid}),{code:'invalid_input'});
  await assert.rejects(gateway.read('calendar.range',{from:'2024-03-04',to:'2024-03-03'}),{code:'invalid_input'});
});

test('month grid shows six weeks and limits event chips while preserving the agenda', async t => {
  class Element {
    children: Element[] = [];
    dataset: Record<string,string> = {};
    textContent = '';
    className = '';
    attrs: Record<string,string> = {};
    setAttribute(name:string,value:string) { this.attrs[name]=value; }
    append(...items:Element[]) { this.children.push(...items); }
    prepend(...items:Element[]) { this.children.unshift(...items); }
    replaceChildren(...items:Element[]) { this.children=items; }
    get childElementCount() { return this.children.length; }
  }
  t.after(()=>Reflect.deleteProperty(globalThis,'document'));
  Object.defineProperty(globalThis,'document',{configurable:true,value:{createElement:()=>new Element()}});
  const elements:Record<string,Element> = {};
  const $ = (id:string)=>elements[id] ??= new Element();
  Object.assign($('calendar-form'),{elements:{allDay:{},start:{},repeat:{}}});
  const {setup}=await import(new URL('../public/calendar.page.js',import.meta.url).href);
  const page=setup({$});
  page.render([]);
  const cells=$('calendar-grid').children.slice(7);
  assert.equal(cells.length,42);
  assert.equal(new Date(cells[0].dataset.date).getUTCDay(),0);
  const date=cells.find(cell=>cell.attrs['aria-current']==='date')!.dataset.date;
  page.render(['甲','乙','丙'].map(title=>({start:date,end:date,event:{title,allDay:true}})));
  const selected=$('calendar-grid').children.find(cell=>cell.attrs['aria-pressed']==='true')!;
  assert.deepEqual(selected.children.slice(1).map(el=>el.textContent),['甲','乙','+1']);
  assert.equal($('calendar-agenda').childElementCount,3);
});
