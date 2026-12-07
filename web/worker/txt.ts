// TXT preparation, the pure part of the worker (DES-0001, "Worker"; D-026). It imports nothing outside web/worker/ and no
// package: the worker runs under `node --permission` and may read only this folder and its one staged file.
//
// It rejects an empty file (`empty_file`), a known binary signature (`%PDF`, `PK\x03\x04`, a NUL byte in the first 8 KiB)
// (`binary_content`) and invalid UTF-8 (`not_utf8`), in that order, and otherwise returns the txt-norm-v1 text and the
// manifest. The checks look at the bytes only: a file name, extension or declared type never reaches this code.
import { createHash } from 'node:crypto';

export type Rejection = 'empty_file' | 'binary_content' | 'not_utf8';

export type TxtManifest = {
  format: 'txt';
  schema_version: 1;
  normalisation: 'txt-norm-v1';
  content_version: string;
  text_length: number;
  title_guess: null;
};

export type Prepared = { ok: true; text: string; manifest: TxtManifest } | { ok: false; code: Rejection };

const NUL_WINDOW = 8 * 1024;

/**
 * txt-norm-v1: a leading BOM removed, `\r\n` and `\r` turned into `\n`, then Unicode NFC. This is a copy of
 * `normaliseTxtV1` in web/src/lib/contracts.ts; web/test/worker-txt.test.ts holds the two together.
 */
export function normalise(decoded: string): string {
  const withoutBom = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  return withoutBom.replace(/\r\n?/g, '\n').normalize('NFC');
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return bytes.length >= signature.length && signature.every((value, index) => bytes[index] === value);
}

function looksBinary(bytes: Uint8Array): boolean {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46])) return true; // %PDF
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return true; // PK\x03\x04 (ZIP, EPUB, DOCX)
  return bytes.subarray(0, NUL_WINDOW).includes(0);
}

export function prepareTxt(bytes: Uint8Array): Prepared {
  if (bytes.length === 0) return { ok: false, code: 'empty_file' };
  if (looksBinary(bytes)) return { ok: false, code: 'binary_content' };
  let decoded: string;
  try {
    // ignoreBOM keeps a leading BOM in the string, so normalise() is the one place that removes it.
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, code: 'not_utf8' };
  }
  const text = normalise(decoded);
  // A file with nothing but a BOM has no text to read (a delegated choice: it is an empty file, not a book).
  if (text.length === 0) return { ok: false, code: 'empty_file' };
  return {
    ok: true,
    text,
    manifest: {
      format: 'txt',
      schema_version: 1,
      normalisation: 'txt-norm-v1',
      content_version: createHash('sha256').update(bytes).digest('hex'),
      text_length: text.length,
      title_guess: null,
    },
  };
}
