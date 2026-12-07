// A plain reader of ustar archives for the tests: it lists every entry with its header fields and bytes, and checks the header
// checksums and the end marker. It trusts its input; the restore's own reader (T-0041) is the one that refuses.
import assert from 'node:assert/strict';

export type TarEntry = { name: string; size: number; mode: number; typeflag: string; magic: string; version: string; mtime: number; bytes: Buffer };

const text = (block: Buffer, offset: number, width: number): string => block.subarray(offset, offset + width).toString('ascii').replace(/\0.*$/s, '');
const octal = (block: Buffer, offset: number, width: number): number => parseInt(text(block, offset, width).trim() || '0', 8);

export function readTar(archive: Buffer): TarEntry[] {
  assert.equal(archive.length % 512, 0, 'an archive is whole 512-byte blocks');
  const entries: TarEntry[] = [];
  let offset = 0;
  for (;;) {
    assert.ok(offset + 512 <= archive.length, 'the archive ends with its end marker');
    const block = archive.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) {
      assert.ok(archive.subarray(offset, offset + 1024).every((byte) => byte === 0) && offset + 1024 === archive.length, 'two zero blocks end the archive, and nothing follows');
      return entries;
    }
    let sum = 0;
    for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 0x20 : block[index];
    assert.equal(octal(block, 148, 8), sum, 'the header checksum');
    const size = octal(block, 124, 12);
    const start = offset + 512;
    entries.push({
      name: text(block, 0, 100),
      size,
      mode: octal(block, 100, 8),
      typeflag: text(block, 156, 1),
      magic: block.subarray(257, 263).toString('latin1'),
      version: block.subarray(263, 265).toString('latin1'),
      mtime: octal(block, 136, 12),
      bytes: Buffer.from(archive.subarray(start, start + size)),
    });
    const padded = Math.ceil(size / 512) * 512;
    assert.ok(archive.subarray(start + size, start + padded).every((byte) => byte === 0), 'an entry is padded with zeros');
    offset = start + padded;
  }
}
