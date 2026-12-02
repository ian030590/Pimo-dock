import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { loadReading } from '../../modules/bible/reading.ts';
import { monthReceipt } from '../../src/finance/quick.ts';
import { Scheduler } from '../../src/core/scheduler.ts';
import { syntheticBible } from '../fixtures/bible.ts';
import { harness, workspace } from '../fixtures/harness.ts';

test('Bible chapter identity and daily allocation agree with the Protestant canon', t => {
  const canon = `Gen:50 Exod:40 Lev:27 Num:36 Deut:34 Josh:24 Judg:21 Ruth:4 1Sam:31 2Sam:24
    1Kgs:22 2Kgs:25 1Chr:29 2Chr:36 Ezra:10 Neh:13 Esth:10 Job:42 Ps:150 Prov:31 Eccl:12 Song:8
    Isa:66 Jer:52 Lam:5 Ezek:48 Dan:12 Hos:14 Joel:3 Amos:9 Obad:1 Jonah:4 Mic:7 Nah:3 Hab:3
    Zeph:3 Hag:2 Zech:14 Mal:4 Matt:28 Mark:16 Luke:24 John:21 Acts:28 Rom:16 1Cor:16 2Cor:13
    Gal:6 Eph:6 Phil:4 Col:4 1Thess:5 2Thess:3 1Tim:6 2Tim:4 Titus:3 Phlm:1 Heb:13 Jas:5
    1Pet:5 2Pet:3 1John:5 2John:1 3John:1 Jude:1 Rev:22`;
  const expected = canon.split(/\s+/).flatMap(spec => {
    const [book, count] = spec.split(':');
    return Array.from({length:Number(count)}, (_, i) => [book, i + 1]);
  });
  const {root} = workspace(t);
  const {chapters} = loadReading(syntheticBible(resolve(root, 'bible')));
  let seen = 0;
  for (let day = 1; day <= 365; day++) {
    const end = Math.ceil(expected.length * day / 365);
    const rows = chapters(day);
    assert.deepEqual(rows.map(r => [r.book, r.chapter]), expected.slice(seen, end));
    assert.ok(rows.every(r => r.verses.length));
    seen = end;
  }
  assert.equal(seen, 1189);
  t.diagnostic(`365 days, ${seen} chapters`);
});

test('month navigation covers a Gregorian cycle', async t => {
  const {store:{db}} = await harness(t, {PM_MODULES_DIR:resolve('modules')});
  const {calendarCells} = await import(new URL('../../public/exercise.page.js',import.meta.url).href);
  const label = (i:number) => Math.floor(i / 12) + '-' + String(i % 12 + 1).padStart(2,'0');
  for (let i = 1600 * 12; i < 2000 * 12; i++) {
    const year = Math.floor(i/12), m = i%12+1;
    const leap = year%4 === 0 && (year%100 !== 0 || year%400 === 0);
    const days = m === 2 ? (leap?29:28) : [4,6,9,11].includes(m)?30:31;
    const cells:string[] = calendarCells(label(i));
    assert.deepEqual(cells.filter(day=>day.startsWith(label(i)+'-')),Array.from({length:days},(_,d)=>label(i)+'-'+String(d+1).padStart(2,'0')));
    const result = monthReceipt(label(i), {db, ledger:true});
    assert.deepEqual([result.previous,result.next], [label(i-1),label(i+1)]);
  }
  t.diagnostic('4800 months');
});

test('scheduler assigns every eligible minute to its Taipei occurrence', async t => {
  const h = await harness(t);
  t.mock.method(h.modules, 'enabled', () => true);
  const calls: unknown[] = [];
  t.mock.method(h.gateway, 'submit', async (_actor:unknown, _name:string, input:unknown, key:string) => { calls.push([input,key]); });
  const scheduler = new Scheduler(h.modules,h.gateway);
  const start = Date.parse('2024-02-29T00:00:00+08:00');
  let cases = 0;
  for (let minute = 0; minute < 1440; minute++) {
    const at = [Math.floor(minute/60),minute%60].map(n => String(n).padStart(2,'0')).join(':');
    for (const limit of [0,1,5,120]) {
      h.modules.schedules.set('demo',[{action:'demo.fire',at,zone:'Asia/Taipei',maxLateMinutes:limit}]);
      for (const late of new Set([-1,0,1,limit-1,limit,limit+1])) {
        calls.length = 0;
        await scheduler.tick(new Date(start + (minute+late)*60000));
        assert.deepEqual(calls, late >= 0 && late <= limit ? [[{day:'2024-02-29'},'schedule/demo.fire/2024-02-29']] : []);
        cases++;
      }
    }
  }
  t.diagnostic(`${cases} minute/window cases`);
});
