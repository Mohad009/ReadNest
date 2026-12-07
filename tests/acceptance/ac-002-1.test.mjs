// AC-002-1 (UPL-04/05/06/07/09, LOC-05, D-029; docs/specs/DES-0002-epub-pdf-content-frame.md, Behaviour 1, Untrusted
// input, invariants I7 and I8): a valid reflowable EPUB (English, Arabic RTL, EPUB 2, no metadata) becomes a ready
// book in the worker; the library lists format epub with package title and author or the file-name title, language
// and content hash, and serves the declared cover; the prepared publication holds nothing executable or remote;
// the same bytes again report the existing book.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { request, signIn, withRuntime } from './helpers/runtime.mjs';
import { assertResourceFiles, corpus, fixture, importFile, importReady, listBooks, preparedDir, sha256, walk } from './helpers/books.mjs';

async function bookById(rt, cookie, id) {
  const book = (await listBooks(rt, cookie)).find((entry) => entry.id === id);
  assert.ok(book, `book ${id} is listed once ready`);
  return book;
}

test('AC-002-1 an English EPUB becomes ready with its package title, author, language, content hash and cover', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bytes = fixture('epub/the-lantern-walk.epub');
    const accepted = await importReady(rt, cookie, 'the-lantern-walk.epub', bytes);
    const book = await bookById(rt, cookie, accepted.book_id);
    assert.equal(book.format, 'epub');
    assert.equal(book.state, 'ready');
    assert.equal(book.title, corpus.LANTERN_TITLE, 'the title comes from dc:title, not the file name');
    assert.equal(book.author, corpus.LANTERN_CREATOR, 'the author is the first dc:creator');
    assert.equal(book.language, 'en');
    assert.equal(book.content_hash, sha256(bytes));
    assert.equal(book.has_cover, true);
    assertResourceFiles(rt.dataDir, accepted.book_id);

    const cover = await request(rt, { path: `/api/books/${accepted.book_id}/cover`, cookie });
    assert.equal(cover.status, 200, cover.text.slice(0, 200));
    assert.match(String(cover.headers['content-type']), /^image\/png\b/, 'the cover is served with its sniffed type');
    assert.equal(cover.headers['x-content-type-options'], 'nosniff');
    assert.match(String(cover.headers['content-security-policy']), /default-src 'none'/);
  });
});

test('AC-002-1 an Arabic RTL EPUB and an EPUB 2 with an NCX become ready with their own metadata', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const arabic = await importReady(rt, cookie, 'arabic-lantern.epub', fixture('epub/arabic-lantern.epub'));
    const arabicBook = await bookById(rt, cookie, arabic.book_id);
    assert.equal(arabicBook.format, 'epub');
    assert.equal(arabicBook.title, corpus.ARABIC_TITLE);
    assert.equal(arabicBook.author, corpus.ARABIC_CREATOR);
    assert.equal(arabicBook.language, 'ar');

    const two = await importReady(rt, cookie, 'two-directions.epub', fixture('epub/two-directions.epub'));
    const twoBook = await bookById(rt, cookie, two.book_id);
    assert.equal(twoBook.format, 'epub');
    assert.equal(twoBook.title, 'Two Directions');
    assert.equal(twoBook.has_cover, false, 'no cover declared');
    const cover = await request(rt, { path: `/api/books/${two.book_id}/cover`, cookie });
    assert.equal(cover.status, 404, 'no cover, no cover route');
  });
});

test('AC-002-1 an EPUB with no title or author falls back to the file-name title', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const accepted = await importReady(rt, cookie, 'quiet_harbour-notes.epub', fixture('epub/no-metadata.epub'));
    const book = await bookById(rt, cookie, accepted.book_id);
    assert.equal(book.title, 'Quiet harbour notes', 'DES-0001 file-name rule');
    assert.ok(book.author === null || book.author === undefined || book.author === '', `no author is invented: ${book.author}`);
  });
});

test('AC-002-1 an EPUB whose only encryption is font obfuscation is not DRM and becomes ready', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const accepted = await importReady(rt, cookie, 'font-obfuscation-only.epub', fixture('epub/font-obfuscation-only.epub'));
    assert.equal((await bookById(rt, cookie, accepted.book_id)).format, 'epub');
  });
});

// I8: what may never be found in a prepared publication. Attribute values are checked, not namespace declarations.
const FORBIDDEN = [
  [/<script\b/i, 'a script element'],
  [/\son[a-z]+\s*=/i, 'an event-handler attribute'],
  [/javascript:/i, 'a javascript: URL'],
  [/vbscript:/i, 'a vbscript: URL'],
  [/\bdata:(?!image\/)/i, 'a non-image data: URL'],
  [/<base\b/i, 'a base element'],
  [/http-equiv\s*=\s*["']?refresh/i, 'a refresh meta'],
  [/<(iframe|frame|frameset|object|embed|applet)\b/i, 'a frame, object or embed'],
  [/<\?xml-stylesheet/i, 'an XSLT processing instruction'],
  [/<!ATTLIST/i, 'an ATTLIST declaration'],
  [/<!DOCTYPE[^>]*\[/i, 'a DOCTYPE internal subset'],
  [/<(animate|set)\b[^>]*\b(href|xlink:href)\b/i, 'an SVG link-rewriting animation'],
  [/\b(src|href|xlink:href|poster|data|action)\s*=\s*["']\s*(https?:)?[\/\\]{2}/i, 'a remote resource reference'],
  [/\b(image)?srcset\s*=\s*["']([^"']*,)?\s*(https?:)?[\/\\]{2}/i, 'a remote srcset candidate'],
  [/<link\b[^>]*\brel\s*=\s*["'][^"']*\b(preconnect|dns-prefetch|prefetch|preload|modulepreload|prerender)\b/i, 'a resource hint'],
  [/url\(\s*["']?\s*(https?:)?[\/\\]{2}/i, 'a remote CSS url()'],
  [/@import\s+(url\()?\s*["']?\s*(https?:)?[\/\\]{2}/i, 'a remote CSS @import'],
];

test('AC-002-1 the prepared hostile EPUB holds no script, handler, unsafe URL, base, refresh, frame, object, embed or remote reference', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const accepted = await importReady(rt, cookie, 'hostile-careful-reader.epub', fixture('epub/hostile-careful-reader.epub'));
    const dir = preparedDir(rt.dataDir, accepted.book_id);
    const files = walk(dir);
    assert.ok(files.length > 0, 'the prepared folder holds the publication');
    for (const relative of files) {
      assert.doesNotMatch(relative, /\.(js|mjs|xsl|xslt|swf)$/i, `no script or XSLT file is kept: ${relative}`);
    }
    const textual = files.filter((relative) => !/\.(png|jpe?g|gif|webp|bin)$/i.test(relative));
    let scanned = 0;
    for (const relative of textual) {
      const text = readFileSync(path.join(dir, ...relative.split('/')), 'utf8');
      if (!/<|url\(|@import/.test(text)) continue;
      scanned += 1;
      for (const [pattern, what] of FORBIDDEN) assert.doesNotMatch(text, pattern, `${relative} contains ${what}`);
    }
    assert.ok(scanned >= 2, `the chapters and the publication manifest were scanned (${scanned} files)`);

    const rows = assertResourceFiles(rt.dataDir, accepted.book_id);
    for (const row of rows) {
      assert.doesNotMatch(row.media_type, /javascript|ecmascript|xslt/i, `no script resource is served: ${row.href}`);
    }
    for (const row of rows) assert.doesNotMatch(row.href, /\.(js|mjs|xsl|xslt|swf)$/i, `no script or XSLT resource is listed: ${row.href}`);
    const manifestPresent = files.some((relative) => relative === 'publication.json');
    assert.ok(manifestPresent, 'prepared/publication.json (the Readium Web Publication manifest) exists');
    JSON.parse(readFileSync(path.join(dir, 'publication.json'), 'utf8'));
  });
});

test('AC-002-1 importing the same EPUB bytes again reports the existing book', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const bytes = fixture('epub/the-lantern-walk.epub');
    const accepted = await importReady(rt, cookie, 'the-lantern-walk.epub', bytes);
    const again = await importFile(rt, cookie, 'renamed-copy.epub', bytes);
    assert.equal(again.status, 200, again.text.slice(0, 300));
    assert.deepEqual(again.json().data, { duplicate_of: accepted.book_id });
    assert.equal((await listBooks(rt, cookie)).length, 1);
  });
});
