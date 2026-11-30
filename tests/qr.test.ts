import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

const { qrMatrix }: { qrMatrix: (text: string) => boolean[][] } = await import(new URL('../public/qr.js', import.meta.url).href);
const capacities = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
const formatM = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];
const digest = (matrix: boolean[][]) => createHash('sha256').update(matrix.flat().map(Number).join('')).digest('hex');

test('QR chooses the smallest M version, includes finders, timing and both BCH metadata copies', () => {
  for (const [index, max] of capacities.entries()) {
    const version = index + 1, size = 17 + 4 * version;
    assert.equal(qrMatrix('a'.repeat(index ? capacities[index - 1] + 1 : 0)).length, size);
    const matrix = qrMatrix('x'.repeat(max));
    assert.equal(matrix.length, size);
    assert.ok(matrix.every(row => row.length === size && row.every(cell => typeof cell === 'boolean')));
    for (const [left, top] of [[0,0], [size-7,0], [0,size-7]]) {
      for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
        assert.equal(matrix[top+y][left+x], Math.max(Math.abs(x-3), Math.abs(y-3)) !== 2);
      }
    }
    for (let i = 8; i < size - 8; i++) {
      assert.equal(matrix[i][6], i % 2 === 0);
      assert.equal(matrix[6][i], i % 2 === 0);
    }
    let first = 0, second = 0;
    for (let i = 0; i < 15; i++) {
      const bit = i < 8 ? matrix[i + Number(i >= 6)][8] : matrix[8][i === 8 ? 7 : 14-i];
      first |= Number(bit) << i;
      second |= Number(i < 8 ? matrix[8][size-1-i] : matrix[size-15+i][8]) << i;
    }
    assert.ok(formatM.includes(first));
    assert.equal(second, first);
    assert.equal(matrix[size-8][8], true);
    if (version >= 7) {
      let bits = 0;
      for (let i = 0; i < 18; i++) {
        const x = size - 11 + i % 3, y = Math.floor(i / 3);
        assert.equal(matrix[y][x], matrix[x][y]);
        bits |= Number(matrix[y][x]) << i;
      }
      assert.equal(bits, [0x7c94, 0x85bc, 0x9a99, 0xa4d3][version-7]);
    }
  }
  assert.throws(() => qrMatrix('x'.repeat(214)), /內容過長/);
  assert.throws(() => qrMatrix('手'.repeat(71)), /內容過長/);
});

test('byte-mode output is deterministic and matches independently checked symbols', () => {
  // ASCII matrices cross-checked with QRCode at the selected mask; OpenCV decoded the UTF-8 ECI symbol.
  for (const [input, expected] of [
    ['x'.repeat(14), 'fe48bea0ca5d8d5a101dc0005756acfff3c8b99556d664914be4796b748e9c2c'],
    ['x'.repeat(152), '30299613ddcb50f5151cd4eedee943edd2bf38881d70d368de4cf9a43dbca797'],
    ['x'.repeat(213), 'f673820bb5ccd3f0f6035d879c98fa30d6d1f03153cace0b9a23da4e0a681a53'],
    ['手機加入測試', 'e2df9a2b5d963dffc757dc4df71103f786a2dbe58e2a578e25019689031bfad6']
  ]) {
    const matrix = qrMatrix(input);
    assert.deepEqual(qrMatrix(input), matrix);
    assert.equal(digest(matrix), expected);
  }
});
