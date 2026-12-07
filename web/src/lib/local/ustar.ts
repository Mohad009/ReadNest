// The POSIX `ustar` tar format, as Readnest's backup archive uses it (DES-0005, Data ownership: Archive format, version 1).
//
// An archive is a sequence of entries, each a 512-byte header followed by the entry's bytes padded with zeros to a multiple of 512,
// and ends with two 512-byte blocks of zeros. Readnest writes regular files only, named by fixed ASCII names under 100 bytes, so the
// header's `prefix` field stays empty. A size is 11 octal digits, so one entry can hold up to 8 GiB less one byte, more than any
// bound of the archive. Windows 10 lists such a file with its built-in `tar -tf`. No dependency is used (DES-0005, Dependencies).

export const BLOCK_SIZE = 512;
/** The largest entry a ustar size field can state: 11 octal digits. */
export const MAX_ENTRY_BYTES = 8 ** 11 - 1;
/** The end of an archive: two blocks of zeros. */
export const END_OF_ARCHIVE: Buffer = Buffer.alloc(BLOCK_SIZE * 2);

const NAME_BYTES = 100;
/** The only characters an entry name may use: Readnest's names are fixed ASCII. */
const NAME_PATTERN = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

function writeOctal(header: Buffer, offset: number, width: number, value: number): void {
  // width - 1 digits, then a NUL, as POSIX writes numeric fields.
  header.write(value.toString(8).padStart(width - 1, '0') + '\0', offset, width, 'ascii');
}

/**
 * The 512-byte header of a regular file entry named `name` holding `size` bytes, last modified at `mtimeMs`. The mode is 0644 and
 * the owner fields are zero and empty: nothing about this PC's accounts goes into an archive.
 */
export function fileHeader(name: string, size: number, mtimeMs: number): Buffer {
  if (Buffer.byteLength(name, 'ascii') >= NAME_BYTES || !NAME_PATTERN.test(name) || name.split('/').some((part) => part === '.' || part === '..')) {
    throw new Error('A tar entry name must be a relative ASCII path under 100 bytes');
  }
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ENTRY_BYTES) throw new Error('A tar entry size must be 0 to 8 GiB');
  const header = Buffer.alloc(BLOCK_SIZE);
  header.write(name, 0, NAME_BYTES, 'ascii');
  writeOctal(header, 100, 8, 0o644); // mode
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, Math.max(0, Math.floor(mtimeMs / 1000)));
  header.write('        ', 148, 8, 'ascii'); // the checksum field counts as spaces while the checksum is summed
  header.write('0', 156, 1, 'ascii'); // typeflag: a regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  writeOctal(header, 329, 8, 0); // devmajor
  writeOctal(header, 337, 8, 0); // devminor
  header.write(checksumOf(header).toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

/** The sum of a header's bytes with its checksum field counted as eight spaces. */
export function checksumOf(header: Buffer): number {
  let sum = 0;
  for (let index = 0; index < BLOCK_SIZE; index += 1) sum += index >= 148 && index < 156 ? 0x20 : header[index];
  return sum;
}

/** The zeros that follow an entry of `size` bytes, so the next header starts on a block boundary. */
export function paddingFor(size: number): Buffer {
  const rest = size % BLOCK_SIZE;
  return Buffer.alloc(rest === 0 ? 0 : BLOCK_SIZE - rest);
}

/** The bytes an entry of `size` bytes takes in an archive: its header, its bytes and their padding. */
export function entryBytes(size: number): number {
  return BLOCK_SIZE + size + paddingFor(size).length;
}

/** A whole entry held in memory: its header, its bytes and their padding. */
export function fileEntry(name: string, bytes: Buffer, mtimeMs: number): Buffer {
  return Buffer.concat([fileHeader(name, bytes.length, mtimeMs), bytes, paddingFor(bytes.length)]);
}

// ---- Reading (DES-0005: an archive is untrusted input, read as a stream of 512-byte headers by Readnest's own reader) ----

/** One header block as read: the end marker's first block, a regular file entry, or a block Readnest does not accept and why. */
export type TarHeader = { kind: 'end' } | { kind: 'file'; name: string; size: number } | { kind: 'refused'; reason: TarRefusal };

/**
 * Why a header is not accepted: not a ustar header at all (`not_tar`: bad checksum or magic), an entry that is not a regular file
 * (a link, a folder, a device, a long-name or extended header), a name that is not a plain relative path (absolute, `..`, a prefix
 * part, a character outside Readnest's names), or a size field that is not plain octal.
 */
export type TarRefusal = 'not_tar' | 'not_a_file' | 'bad_name' | 'bad_size';

/** A NUL-terminated text field: the bytes up to the first NUL. Null when a byte after that NUL is not NUL as well. */
function textField(block: Buffer, offset: number, width: number): string | null {
  const field = block.subarray(offset, offset + width);
  const end = field.indexOf(0);
  if (end === -1) return field.toString('latin1');
  if (field.subarray(end).some((byte) => byte !== 0)) return null;
  return field.subarray(0, end).toString('latin1');
}

/** A numeric field: octal digits, optionally led by spaces and ended by NUL or space. Base-256 (a high first bit) and anything else is null. */
function octalField(block: Buffer, offset: number, width: number): number | null {
  const raw = block.subarray(offset, offset + width).toString('latin1');
  const match = /^ *([0-7]{1,12})[ \0]*$/.exec(raw);
  if (match === null) return null;
  const value = parseInt(match[1], 8);
  return Number.isSafeInteger(value) ? value : null;
}

/** Reads one 512-byte header block. Every check is on the bytes alone; the caller then compares the name and size with what it expects. */
export function readHeader(block: Buffer): TarHeader {
  if (block.length !== BLOCK_SIZE) return { kind: 'refused', reason: 'not_tar' };
  if (block.every((byte) => byte === 0)) return { kind: 'end' };
  const stored = octalField(block, 148, 8);
  if (stored === null || stored !== checksumOf(block)) return { kind: 'refused', reason: 'not_tar' };
  // POSIX ustar only: the magic "ustar\0" and version "00" (an old GNU header, "ustar  \0", is not what Readnest writes).
  if (block.toString('latin1', 257, 263) !== 'ustar\0' || block.toString('latin1', 263, 265) !== '00') return { kind: 'refused', reason: 'not_tar' };
  const typeflag = block[156];
  // '0' is a regular file; NUL is the old spelling of the same. Links, folders, devices, FIFOs and extended headers are refused.
  if (typeflag !== 0x30 && typeflag !== 0) return { kind: 'refused', reason: 'not_a_file' };
  const name = textField(block, 0, NAME_BYTES);
  const prefix = textField(block, 345, 155);
  if (name === null || prefix === null || prefix !== '' || name === '' || !NAME_PATTERN.test(name) || name.split('/').some((part) => part === '.' || part === '..')) {
    return { kind: 'refused', reason: 'bad_name' };
  }
  const size = octalField(block, 124, 12);
  if (size === null || size > MAX_ENTRY_BYTES) return { kind: 'refused', reason: 'bad_size' };
  return { kind: 'file', name, size };
}
