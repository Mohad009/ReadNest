// A bounded ZIP reader for EPUB (DES-0002, "Untrusted input"; SECURITY.md, "Content isolation"). Pure functions over the
// archive's bytes, no file system. Every limit is checked twice: on the sizes the central directory declares, before anything is
// inflated, and again while inflating, where node:zlib's maxOutputLength stops an entry that lies about its size.
import { crc32, inflateRawSync } from 'node:zlib';

export type ZipLimits = {
  entries: number;
  expandedBytes: number;
  entryBytes: number;
  /** An entry larger than `ratioFromBytes` may expand at most `ratio` times its compressed size. */
  ratio: number;
  ratioFromBytes: number;
};

export type ZipEntry = {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  crc: number;
  localOffset: number;
  encrypted: boolean;
};

/** Why an archive was refused, as a worker rejection code. */
export class ZipRefusal extends Error {
  readonly code: 'invalid_archive' | 'archive_too_large' | 'drm_protected';
  constructor(code: 'invalid_archive' | 'archive_too_large' | 'drm_protected', reason: string) {
    super(reason);
    this.code = code;
  }
}

const invalid = (reason: string): ZipRefusal => new ZipRefusal('invalid_archive', reason);
const tooLarge = (reason: string): ZipRefusal => new ZipRefusal('archive_too_large', reason);

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * An entry name is safe when it is a relative path of plain segments: no `..` or `.` segment, no leading `/`, no drive letter,
 * no backslash, no NUL or control character, no Windows-reserved device name, and no segment ending in a dot or a space.
 */
export function safeEntryName(name: string): boolean {
  if (name === '' || name.length > 1024 || name.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(name) || /^[A-Za-z]:/.test(name)) return false;
  const segments = name.endsWith('/') ? name.slice(0, -1).split('/') : name.split('/');
  return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..' && !WINDOWS_RESERVED.test(segment) && !/[. ]$/.test(segment) && !/[<>:"|?*]/.test(segment));
}

/** Reads the central directory and checks every declared size and name against the limits. Throws ZipRefusal. */
export function readCentralDirectory(bytes: Uint8Array, limits: ZipLimits): ZipEntry[] {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.length < 22 || view.readUInt32LE(0) !== 0x04034b50) throw invalid('not a ZIP archive');
  // The end-of-central-directory record is in the last 22 + 65535 bytes (its comment is at most 65535 bytes).
  let end = -1;
  for (let at = view.length - 22; at >= Math.max(0, view.length - 22 - 65535); at -= 1) {
    if (view.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw invalid('no end of central directory');
  const count = view.readUInt16LE(end + 10);
  const directorySize = view.readUInt32LE(end + 12);
  const directoryOffset = view.readUInt32LE(end + 16);
  if (count === 0xffff || directoryOffset === 0xffffffff) throw invalid('ZIP64 is not used by EPUB books of this size');
  if (count > limits.entries) throw tooLarge('too many entries');
  if (directoryOffset + directorySize > end) throw invalid('the central directory runs past its end');

  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  let expanded = 0;
  let at = directoryOffset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > end || view.readUInt32LE(at) !== 0x02014b50) throw invalid('a broken central directory entry');
    const flags = view.readUInt16LE(at + 8);
    const method = view.readUInt16LE(at + 10);
    const crc = view.readUInt32LE(at + 16);
    const compressedSize = view.readUInt32LE(at + 20);
    const size = view.readUInt32LE(at + 24);
    const nameLength = view.readUInt16LE(at + 28);
    const extraLength = view.readUInt16LE(at + 30);
    const commentLength = view.readUInt16LE(at + 32);
    const localOffset = view.readUInt32LE(at + 42);
    const rawName = view.subarray(at + 46, at + 46 + nameLength);
    let name: string;
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(rawName);
    } catch {
      throw invalid('an entry name is not UTF-8');
    }
    at += 46 + nameLength + extraLength + commentLength;
    if (!safeEntryName(name)) throw invalid('an entry name is not a safe relative path');
    if (names.has(name)) throw invalid('two entries share a name');
    names.add(name);
    if (method !== 0 && method !== 8) throw invalid('an entry uses a compression method EPUB does not');
    if (size > limits.entryBytes) throw tooLarge('an entry is larger than the per-entry limit');
    if (size > limits.ratioFromBytes && size > limits.ratio * Math.max(compressedSize, 1)) throw tooLarge('an entry expands too much');
    expanded += size;
    if (expanded > limits.expandedBytes) throw tooLarge('the archive expands past the limit');
    if (localOffset + 30 > directoryOffset) throw invalid('an entry starts outside the archive');
    entries.push({ name, method, compressedSize, size, crc, localOffset, encrypted: (flags & 1) === 1 });
  }
  return entries;
}

/** The bytes of one entry, inflated with a hard cap at its declared size and checked against its CRC-32. Throws ZipRefusal. */
export function readEntry(bytes: Uint8Array, entry: ZipEntry): Buffer {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (entry.encrypted) throw new ZipRefusal('drm_protected', 'an entry is encrypted');
  const at = entry.localOffset;
  if (view.readUInt32LE(at) !== 0x04034b50) throw invalid('a local header is missing');
  const start = at + 30 + view.readUInt16LE(at + 26) + view.readUInt16LE(at + 28);
  if (start + entry.compressedSize > view.length) throw invalid('an entry runs past the end of the archive');
  const raw = view.subarray(start, start + entry.compressedSize);
  let data: Buffer;
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.size) throw invalid('a stored entry has two sizes');
    data = Buffer.from(raw);
  } else {
    try {
      data = inflateRawSync(raw, { maxOutputLength: Math.max(entry.size, 1) });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) throw tooLarge('an entry inflates past its declared size');
      throw invalid('an entry does not inflate');
    }
  }
  if (data.length !== entry.size) throw invalid('an entry is not the size it declares');
  if ((crc32(data) >>> 0) !== entry.crc) throw invalid('an entry fails its checksum');
  return data;
}
