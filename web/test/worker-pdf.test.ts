// PDF preparation in the worker (DES-0002, "Untrusted input", "Data ownership"): preparePdf() on the project-authored PDFs (D-034).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
// @ts-expect-error -- a plain JavaScript module with no type declarations
import * as corpus from '../tests/fixtures/corpus.mjs';
import { declaresEncryption, hasPdfHeader, preparePdf } from '../worker/pdf.ts';

const pdf = (name: string): Buffer => readFileSync(path.join(import.meta.dirname, '..', 'tests', 'fixtures', 'pdf', ...name.split('/')));

test('preparePdf: a text PDF gives its page count, title, author, outline with pages, and has text', async () => {
  const result = await preparePdf(pdf('the-river-notebook.pdf'));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.manifest.page_count, corpus.RIVER_PAGES);
  assert.equal(result.manifest.title_guess, corpus.RIVER_TITLE);
  assert.equal(result.manifest.author_guess, corpus.RIVER_AUTHOR);
  assert.equal(result.manifest.has_text, true);
  assert.deepEqual(
    result.manifest.outline.map((entry) => [entry.title, entry.page]),
    corpus.RIVER_OUTLINE.map((title: string, index: number) => [title, index + 1]),
  );
});

test('preparePdf: an image-only PDF has no text and no outline', async () => {
  const result = await preparePdf(pdf('pictures-of-the-weir.pdf'));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.manifest.page_count, corpus.SCANNED_PAGES);
  assert.equal(result.manifest.has_text, false);
  assert.deepEqual(result.manifest.outline, []);
});

test('preparePdf: encryption, damage and a missing header are refused with their codes', async () => {
  assert.deepEqual(await preparePdf(pdf('rejected/encrypted.pdf')), { ok: false, code: 'encrypted_pdf' });
  assert.deepEqual(await preparePdf(pdf('rejected/corrupt.pdf')), { ok: false, code: 'corrupt_pdf' });
  assert.deepEqual(await preparePdf(Buffer.from('not a PDF at all')), { ok: false, code: 'corrupt_pdf' });
  assert.deepEqual(await preparePdf(Buffer.alloc(0)), { ok: false, code: 'corrupt_pdf' });
});

test('declaresEncryption and hasPdfHeader read the raw bytes', () => {
  assert.equal(declaresEncryption(pdf('rejected/encrypted.pdf')), true);
  assert.equal(declaresEncryption(pdf('the-river-notebook.pdf')), false);
  assert.equal(declaresEncryption(Buffer.from('trailer << /Encrypt << /Filter /Standard >> >>')), true);
  assert.equal(hasPdfHeader(Buffer.concat([Buffer.alloc(500, 0x20), Buffer.from('%PDF-1.7')])), true, 'within the first 1 KiB');
  assert.equal(hasPdfHeader(Buffer.concat([Buffer.alloc(2000, 0x20), Buffer.from('%PDF-1.7')])), false, 'not past it');
});
