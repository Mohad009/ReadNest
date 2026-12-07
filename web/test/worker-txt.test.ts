// TXT preparation (DES-0001, "Worker"): the rejections, txt-norm-v1 and the manifest. web/worker/txt.ts is the pure part of
// the worker; prepare.ts only reads, calls it and writes. The worker keeps its own copy of the normalisation because it
// imports nothing outside web/worker/, so a parity test holds it to the contract's copy in contracts.ts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { TXT_NORMALISATION, normaliseTxtV1, rejectionFor } from '../src/lib/contracts.ts';
import { normalise, prepareTxt } from '../worker/txt.ts';

const fixture = (name: string): Buffer => readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', 'txt', name));
const utf8 = (text: string): Buffer => Buffer.from(text, 'utf8');
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function accepted(bytes: Uint8Array) {
  const result = prepareTxt(bytes);
  assert.equal(result.ok, true, `expected acceptance, got ${JSON.stringify(result.ok ? null : result)}`);
  if (!result.ok) throw new Error('unreachable');
  return result;
}

test('txt-norm-v1: BOM removed, CRLF and CR become LF, NFC applied', () => {
  assert.equal(normalise('﻿Hello'), 'Hello');
  assert.equal(normalise('a\r\nb\rc\nd'), 'a\nb\nc\nd');
  assert.equal(normalise('\r\n\r\n'), '\n\n');
  assert.equal(normalise('\r\r\n'), '\n\n');
  assert.equal(normalise('café'), 'café');
  assert.equal(normalise('﻿﻿x'), '﻿x', 'only one leading BOM is removed');
  assert.equal(normalise('mid﻿dle'), 'mid﻿dle', 'a BOM inside the text is text');
  assert.equal(normalise(''), '');
});

test('txt-norm-v1: the worker copy and the contract copy agree', () => {
  const samples = [
    '',
    'plain',
    '﻿bom',
    'a\r\nb\rc\nd\r',
    '\r\n',
    'é å ẛ̣',
    '😀 emoji and \ud800 lone surrogate',
    'كتاب\r\nالليلً',
    fixture('the-quiet-tide.txt').toString('utf8'),
    fixture('arabic-sample.txt').toString('utf8'),
    fixture('mixed-direction.txt').toString('utf8'),
  ];
  for (const sample of samples) assert.equal(normalise(sample), normaliseTxtV1(sample), JSON.stringify(sample.slice(0, 30)));
  assert.equal(TXT_NORMALISATION, 'txt-norm-v1');
});

test('prepareTxt: valid UTF-8 gives the normalised text and a manifest', () => {
  const bytes = utf8('﻿First line\r\nSecond line\rcafé\n');
  const { text, manifest } = accepted(bytes);
  assert.equal(text, 'First line\nSecond line\ncafé\n');
  assert.deepEqual(manifest, {
    format: 'txt',
    schema_version: 1,
    normalisation: 'txt-norm-v1',
    content_version: sha256(bytes),
    text_length: text.length,
    title_guess: null,
  });
});

test('prepareTxt: text_length counts UTF-16 code units, not characters or bytes', () => {
  const { text, manifest } = accepted(utf8('a\u{1f600}bال'));
  assert.equal(manifest.text_length, 6);
  assert.equal(manifest.text_length, text.length);
  assert.equal(Buffer.byteLength(text), 1 + 4 + 1 + 2 + 2);
});

test('prepareTxt: the fixtures are accepted, and Arabic stays Arabic', () => {
  for (const name of ['the-quiet-tide.txt', 'arabic-sample.txt', 'mixed-direction.txt']) {
    const bytes = fixture(name);
    const { text, manifest } = accepted(bytes);
    assert.equal(manifest.content_version, sha256(bytes), name);
    assert.equal(text, normaliseTxtV1(bytes.toString('utf8')), name);
    assert.ok(!text.includes('\r'), name);
  }
  assert.match(accepted(fixture('arabic-sample.txt')).text, /[؀-ۿ]/);
});

const REJECTED: { why: string; bytes: Buffer; code: string }[] = [
  { why: 'zero bytes', bytes: Buffer.alloc(0), code: 'empty_file' },
  { why: 'only a BOM', bytes: Buffer.from([0xef, 0xbb, 0xbf]), code: 'empty_file' },
  { why: 'a PDF signature', bytes: Buffer.from('%PDF-1.7\n1 0 obj\n', 'latin1'), code: 'binary_content' },
  { why: 'a ZIP signature', bytes: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('mimetype', 'latin1')]), code: 'binary_content' },
  { why: 'a NUL byte among text', bytes: Buffer.concat([utf8('Hello'), Buffer.from([0]), utf8(' world')]), code: 'binary_content' },
  { why: 'UTF-16 text (NUL bytes)', bytes: Buffer.from('﻿hello', 'utf16le'), code: 'binary_content' },
  { why: 'a binary signature that is also not UTF-8', bytes: Buffer.concat([Buffer.from('%PDF', 'latin1'), Buffer.from([0xff, 0xfe])]), code: 'binary_content' },
  { why: 'Latin-1 text', bytes: Buffer.concat([utf8('the caf'), Buffer.from([0xe9]), utf8(' by the sea')]), code: 'not_utf8' },
  { why: 'a sequence cut off at the end', bytes: Buffer.concat([utf8('price 5 '), Buffer.from([0xe2, 0x82])]), code: 'not_utf8' },
  { why: 'an overlong encoding of "/"', bytes: Buffer.from([0x61, 0xc0, 0xaf, 0x62]), code: 'not_utf8' },
  { why: 'a UTF-8 encoded surrogate', bytes: Buffer.from([0xed, 0xa0, 0x80]), code: 'not_utf8' },
  { why: 'a lone continuation byte', bytes: Buffer.from([0x61, 0x80, 0x62]), code: 'not_utf8' },
];

test('prepareTxt: every rejection carries its stable code', () => {
  for (const { why, bytes, code } of REJECTED) assert.deepEqual(prepareTxt(bytes), { ok: false, code }, why);
});

test('prepareTxt: a NUL byte only after the first 8 KiB is not a binary signature', () => {
  const head = utf8('a'.repeat(8 * 1024));
  assert.deepEqual(prepareTxt(Buffer.concat([head.subarray(0, 8 * 1024 - 1), Buffer.from([0])])), { ok: false, code: 'binary_content' }, 'the last byte of the window');
  const { text } = accepted(Buffer.concat([head, Buffer.from([0]), utf8('tail')]));
  assert.equal(text.length, 8 * 1024 + 1 + 4);
});

test('prepareTxt: the same bytes always give the same answer, whatever the file is called', () => {
  const bytes = fixture('the-quiet-tide.txt');
  assert.deepEqual(accepted(bytes), accepted(Buffer.from(bytes)));
});

test('rejectionFor: only the codes a worker may report are accepted back', () => {
  for (const code of ['empty_file', 'binary_content', 'not_utf8', 'unsupported_format']) assert.equal(rejectionFor(code), code);
  for (const code of ['processing_failed', 'file_too_large', '', 'EMPTY_FILE', undefined, null, 3, {}]) assert.equal(rejectionFor(code), null);
});
