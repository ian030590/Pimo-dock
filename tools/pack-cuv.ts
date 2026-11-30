import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { canon } from '../modules/bible/canon.ts';
const [source, dest] = process.argv.slice(2);
assert.equal(readdirSync(source).filter(f => f.endsWith('.json')).length, 1189);
let chapterCount = 0, verseCount = 0;
const packed = new Map<string, Buffer>();
const books = canon.map((entry, index) => {
  const [book, count] = entry.split(':');
  const chapters = Array.from({ length: Number(count) }, (_, i) => {
    const file = book + '.' + (i + 1) + '.json';
    const row = JSON.parse(readFileSync(join(source, file), 'utf8'));
    assert(row.book === book && row.chapter === i + 1 && row.name && row.short, file);
    assert(Array.isArray(row.verses) && row.verses.length, file);
    for (const [j, pair] of row.verses.entries()) {
      assert(Array.isArray(pair) && pair.length === 2 && pair[0] === j + 1 &&
        typeof pair[1] === 'string' && pair[1].trim(), file);
    }
    verseCount += row.verses.length;
    chapterCount++;
    return { book, chapter: i + 1, name: row.name, short: row.short, verses: row.verses };
  });
  assert(chapters.every(c => c.name === chapters[0].name && c.short === chapters[0].short));
  packed.set(book, gzipSync(JSON.stringify(chapters), { level: 9 }));
  return { index, book, name: chapters[0].name, chapters: chapters.length };
});
assert.equal(packed.size, 66);
assert.equal(chapterCount, 1189);
assert.equal(verseCount, 31103);
mkdirSync(dest, { recursive: true });
for (const [book, data] of packed) writeFileSync(join(dest, book + '.json.gz'), data);
writeFileSync(join(dest, 'index.json'), JSON.stringify({
  attribution: '經文：和合本，資料取自信望愛聖經網站 bible.fhl.net', books
}, null, 2) + '\n');
