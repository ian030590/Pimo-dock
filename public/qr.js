// Model 2, level M: data codewords, Reed–Solomon blocks, parity codewords per block.
const versions = [[16,1,10], [28,1,16], [44,1,26], [64,2,18], [86,2,24],
  [108,4,16], [124,4,18], [154,4,22], [182,5,22], [216,5,26]];

function multiply(a, b) {
  let product = 0;
  while (b) {
    if (b & 1) product ^= a;
    a = (a << 1) ^ (a & 128 ? 0x11d : 0);
    b >>>= 1;
  }
  return product;
}

function interleave(data, blocks, parity) {
  let divisor = [1], root = 1;
  for (let i = 0; i < parity; i++) {
    const next = [...divisor, 0];
    divisor.forEach((c, j) => { next[j + 1] ^= multiply(c, root); });
    divisor = next;
    root = multiply(root, 2);
  }
  const chunks = [], checks = [];
  const short = Math.floor(data.length / blocks);
  for (let i = 0, start = 0; i < blocks; i++) {
    const length = short + Number(i >= blocks - data.length % blocks);
    const chunk = data.slice(start, start + length);
    start += length;
    const work = chunk.concat(Array(parity).fill(0));
    for (let j = 0; j < length; j++) {
      const factor = work[j];
      divisor.forEach((c, k) => { work[j + k] ^= multiply(c, factor); });
    }
    chunks.push(chunk);
    checks.push(work.slice(length));
  }
  const words = [];
  for (const group of [chunks, checks]) {
    for (let j = 0; j < group.at(-1).length; j++) {
      for (const block of group) if (j < block.length) words.push(block[j]);
    }
  }
  return words;
}

function bch(value, degree, polynomial) {
  let remainder = value;
  for (let i = 0; i < degree; i++) remainder = (remainder << 1) ^ ((remainder >>> (degree - 1)) * polynomial);
  return (value << degree) | remainder;
}

function format(matrix, mask) {
  const size = matrix.length, bits = bch(mask, 10, 0x537) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const bit = Boolean((bits >>> i) & 1);
    if (i < 8) {
      matrix[i < 6 ? i : i + 1][8] = bit;
      matrix[8][size - 1 - i] = bit;
    } else {
      matrix[8][i === 8 ? 7 : 14 - i] = bit;
      matrix[size - 15 + i][8] = bit;
    }
  }
  matrix[size - 8][8] = true;
}

function layout(version) {
  const size = 17 + version * 4;
  const matrix = Array.from({ length: size }, () => Array(size).fill(null));
  for (let i = 0; i < size; i++) matrix[i][6] = matrix[6][i] = i % 2 === 0;
  function target(x, y, radius) {
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
      if (x + dx < 0 || x + dx >= size || y + dy < 0 || y + dy >= size) continue;
      const ring = Math.max(Math.abs(dx), Math.abs(dy));
      matrix[y + dy][x + dx] = radius === 4 ? ring !== 2 && ring !== 4 : ring !== 1;
    }
  }
  target(3, 3, 4);
  target(size - 4, 3, 4);
  target(3, size - 4, 4);
  const centers = version < 2 ? [] : version < 7 ? [6, size - 7] : [6, (size - 1) / 2, size - 7];
  for (const y of centers) for (const x of centers) {
    if ((x === 6 && (y === 6 || y === size - 7)) || (x === size - 7 && y === 6)) continue;
    target(x, y, 2);
  }
  format(matrix, 0);
  if (version >= 7) {
    const bits = bch(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const x = size - 11 + i % 3, y = Math.floor(i / 3);
      matrix[y][x] = matrix[x][y] = Boolean((bits >>> i) & 1);
    }
  }
  return matrix;
}

const masks = [
  (x,y) => (x+y)%2, (x,y) => y%2, x => x%3, (x,y) => (x+y)%3,
  (x,y) => (Math.floor(y/2)+Math.floor(x/3))%2, (x,y) => x*y%2+x*y%3,
  (x,y) => (x*y%2+x*y%3)%2, (x,y) => ((x+y)%2+x*y%3)%2
];

function linePenalty(line) {
  let score = 0, color = false, runs = [0];
  for (const cell of line) {
    if (cell !== color) { runs.push(0); color = cell; }
    runs[runs.length - 1]++;
  }
  for (const run of runs) if (run >= 5) score += run - 2;
  // Count scaled finder-like patterns, including light space at either symbol edge.
  runs[0] += line.length;
  if (color) runs.push(0);
  runs[runs.length - 1] += line.length;
  for (let i = 1; i + 5 < runs.length; i += 2) {
    const n = runs[i];
    if (runs[i+1] !== n || runs[i+2] !== 3*n || runs[i+3] !== n || runs[i+4] !== n) continue;
    if (runs[i-1] >= 4*n && runs[i+5] >= n) score += 40;
    if (runs[i-1] >= n && runs[i+5] >= 4*n) score += 40;
  }
  return score;
}

function penalty(matrix) {
  const size = matrix.length;
  let score = 0, dark = 0;
  for (let y = 0; y < size; y++) {
    score += linePenalty(matrix[y]) + linePenalty(matrix.map(row => row[y]));
    for (let x = 0; x < size; x++) {
      const cell = matrix[y][x];
      dark += Number(cell);
      if (x && y && cell === matrix[y-1][x] && cell === matrix[y][x-1] && cell === matrix[y-1][x-1]) score += 3;
    }
  }
  return score + 10 * Math.floor(Math.abs(20 * dark / (size * size) - 10));
}

export function qrMatrix(value) {
  const bytes = new TextEncoder().encode(value);
  const utf8 = bytes.some(byte => byte >= 128);
  const version = versions.findIndex(([capacity], i) =>
    (utf8 ? 12 : 0) + 4 + (i < 9 ? 8 : 16) + bytes.length * 8 <= capacity * 8) + 1;
  if (!version) throw new RangeError('內容過長，無法產生加入手機的 QR code。');
  const [capacity, blocks, parity] = versions[version - 1];
  const bits = [];
  function append(number, length) {
    for (let i = length - 1; i >= 0; i--) bits.push((number >>> i) & 1);
  }
  if (utf8) { append(7, 4); append(26, 8); } // ECI 26 identifies UTF-8 to readers.
  append(4, 4);
  append(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) append(byte, 8);
  append(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((n, bit) => n * 2 + bit, 0));
  for (let i = 0; data.length < capacity; i++) data.push(i % 2 ? 0x11 : 0xec);
  const words = interleave(data, blocks, parity);
  const base = layout(version), size = base.length;
  let best, lowest = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const matrix = base.map(row => [...row]);
    format(matrix, mask);
    let index = 0, up = true;
    for (let right = size - 1; right > 0; right -= 2) {
      if (right === 6) right--;
      for (let step = 0; step < size; step++) {
        const y = up ? size - 1 - step : step;
        for (const x of [right, right - 1]) {
          if (matrix[y][x] !== null) continue;
          const bit = (words[index >>> 3] >>> (7 - index % 8)) & 1;
          matrix[y][x] = Boolean(bit) !== (masks[mask](x, y) === 0);
          index++;
        }
      }
      up = !up;
    }
    const score = penalty(matrix);
    if (score < lowest) { lowest = score; best = matrix; }
  }
  return best;
}

export function renderQr(value) {
  const matrix = qrMatrix(value), size = matrix.length + 8;
  const svgElement = tag => document.createElementNS('http://www.w3.org/2000/svg', tag);
  const svg = svgElement('svg'), paper = svgElement('rect'), ink = svgElement('path');
  svg.setAttribute('viewBox', '0 0 ' + size + ' ' + size);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '加入手機的 QR code');
  paper.setAttribute('width', '100%');
  paper.setAttribute('height', '100%');
  paper.setAttribute('fill', 'var(--primary)');
  ink.setAttribute('fill', 'var(--primary-foreground)');
  ink.setAttribute('d', matrix.flatMap((row, y) => row.map((dark, x) =>
    dark ? 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z' : '')).join(''));
  svg.append(paper, ink);
  return svg;
}
