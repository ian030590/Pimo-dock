import { gzipSync } from 'node:zlib';

type Entry = { path: string; text?: string; type?: string };

export function fixtureRelease(sha: string, extra: Entry[] = [], manifestSha = sha, time = '2026-01-01T00:00:00.000Z') {
  const entries: Entry[] = [
    { path: 'package.json', text: '{"version":"1.2.3"}' },
    { path: 'package-lock.json', text: '{}' },
    { path: 'src/', type: '5' },
    { path: 'src/server.ts', text: 'export {}' },
    { path: 'src/cli.ts', text: 'export {}' },
    { path: 'PM_RELEASE.json', text: JSON.stringify({ sha: manifestSha, title: '<commit note>\n\u0007', createdAt: time }) },
    ...extra
  ];
  const blocks: Buffer[] = [];
  for (const { path, type, text = '' } of entries) {
    const header = Buffer.alloc(512);
    const bytes = Buffer.from(text);
    header.write(path, 0, 100, 'utf8');
    header.write('0000644', 100, 'ascii');
    header.write('0000000', 108, 'ascii');
    header.write('0000000', 116, 'ascii');
    header.write(bytes.length.toString(8).padStart(11, '0'), 124, 'ascii');
    header.write('00000000000', 136, 'ascii');
    header.fill(32, 148, 156);
    header.write(type ?? '0', 156, 'ascii');
    header.write('ustar\0' + '00', 257, 'ascii');
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
