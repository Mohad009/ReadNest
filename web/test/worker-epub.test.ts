// EPUB preparation in the worker (DES-0002, "Untrusted input", I7, I8): the bounded ZIP reader, the sanitiser and prepareEpub(),
// tested as pure functions on the project-authored corpus (D-034) and on archives built here. The acceptance tests (AC-002-1, -3)
// drive the same code through the real permission-restricted worker.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DOMParser, XMLSerializer, type Node as XmlNode } from '@xmldom/xmldom';
import { resolveReferences, type XmlTools } from '../src/features/reader/adapters/epub-references.ts';
import { EPUB_LIMITS } from '../src/lib/contracts.ts';
// @ts-expect-error -- a plain JavaScript module with no type declarations
import * as corpus from '../tests/fixtures/corpus.mjs';
import { LIMITS, prepareEpub, type EpubPrepared } from '../worker/epub.ts';
import { sanitizeCss, sanitizeMarkup } from '../worker/sanitize.ts';
import { ZipRefusal, readCentralDirectory, readEntry, safeEntryName, type ZipLimits } from '../worker/zip.ts';
import { STORED_TYPES, trickyEpub } from './helpers/tricky-epub.ts';

const FIXTURES = path.join(import.meta.dirname, '..', 'tests', 'fixtures');
const epubFixture = (name: string): Buffer => readFileSync(path.join(FIXTURES, 'epub', ...name.split('/')));
const zip = corpus.zip as (entries: { name: string; data: Buffer | string; method?: 'store' | 'deflate'; declaredSize?: number }[]) => Buffer;

function prepared(bytes: Uint8Array): EpubPrepared {
  const result = prepareEpub(bytes);
  assert.equal(result.ok, true, `expected a prepared book, got ${JSON.stringify(result.ok ? null : result)}`);
  if (!result.ok) throw new Error('unreachable');
  return result;
}

// The frame's reference resolver (epub-references.ts), with @xmldom/xmldom in place of the browser's parser as in
// epub-references.test.ts, run on what the sanitiser keeps (R-0007/S1).
const FRAME_DOC = 'http://127.0.0.1:4174/r/GRANT/OEBPS/text/chapter-1.xhtml';
const frameXml: XmlTools = {
  parse(markup) {
    let broken = false;
    const parser = new DOMParser({
      onError: (level: string) => {
        if (level !== 'warning') broken = true;
      },
    });
    try {
      const doc = parser.parseFromString(markup, 'application/xhtml+xml');
      return broken ? null : (doc as unknown as Document);
    } catch {
      return null;
    }
  },
  serialize: (doc) => new XMLSerializer().serializeToString(doc as unknown as XmlNode),
};

/** The addresses CSS would load: url() targets and @import strings. */
const cssAddresses = (css: string): string[] =>
  [...css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|@import\s*(?:"([^"]*)"|'([^']*)')/gi)].map((match) => match.slice(1).find((group) => group !== undefined) ?? '');

/** Every address in `markup` that a browser would load or follow: src, href, xlink:href, poster, data, srcset candidates, CSS. */
function addresses(markup: string): string[] {
  const doc = frameXml.parse(markup);
  assert.ok(doc, `the markup parses: ${markup}`);
  const found: string[] = [];
  for (const element of Array.from(doc.getElementsByTagName('*'))) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      if (['src', 'href', 'xlink:href', 'poster', 'data'].includes(name)) found.push(attribute.value);
      if (name === 'srcset') for (const candidate of attribute.value.split(',')) found.push(candidate.trim().split(/[ \t\n\r\f]+/)[0] ?? '');
      if (name === 'style') found.push(...cssAddresses(attribute.value));
    }
    if (element.localName.toLowerCase() === 'style') found.push(...cssAddresses(element.textContent ?? ''));
  }
  return found;
}

/** True when a browser reading `address` in the document at FRAME_DOC would reach another origin or run script. */
function offTheBook(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address, FRAME_DOC);
  } catch {
    return false;
  }
  return url.protocol !== 'data:' && url.origin !== new URL(FRAME_DOC).origin;
}

const refusal = (action: () => unknown): string => {
  try {
    action();
  } catch (error) {
    if (error instanceof ZipRefusal) return error.code;
    throw error;
  }
  return 'accepted';
};

test('the worker keeps its own copy of the EPUB limits, equal to the contract', () => {
  assert.deepEqual({ ...LIMITS }, { ...EPUB_LIMITS });
});

test('safeEntryName: only plain relative paths', () => {
  for (const name of ['mimetype', 'OEBPS/chapter-1.xhtml', 'META-INF/', 'a/b/c.png', 'كتاب/فصل.xhtml']) assert.equal(safeEntryName(name), true, name);
  for (const name of ['', '../x', 'a/../../x', '/abs', 'C:/x', 'c:x', 'a\\b', 'a/./b', 'a//b', 'nul', 'COM1.txt', 'a/aux.xhtml', 'name.', 'name ', 'a<b', 'a\u0000b', 'a\nb']) {
    assert.equal(safeEntryName(name), false, JSON.stringify(name));
  }
});

test('readCentralDirectory: every limit is checked on the declared sizes before anything is inflated', () => {
  const small: ZipLimits = { entries: 3, expandedBytes: 1000, entryBytes: 600, ratio: 100, ratioFromBytes: 1 << 20 };
  const entry = (name: string, size = 10) => ({ name, data: Buffer.alloc(size, 0x61) });
  assert.equal(refusal(() => readCentralDirectory(zip([entry('a'), entry('b'), entry('c')]), small)), 'accepted');
  assert.equal(refusal(() => readCentralDirectory(zip([entry('a'), entry('b'), entry('c'), entry('d')]), small)), 'archive_too_large', 'entries');
  assert.equal(refusal(() => readCentralDirectory(zip([entry('a', 601)]), small)), 'archive_too_large', 'one entry');
  assert.equal(refusal(() => readCentralDirectory(zip([entry('a', 500), entry('b', 501)]), small)), 'archive_too_large', 'expanded total');
  const ratio: ZipLimits = { entries: 10, expandedBytes: 1 << 30, entryBytes: 1 << 30, ratio: 100, ratioFromBytes: 1000 };
  assert.equal(refusal(() => readCentralDirectory(zip([{ name: 'z', data: Buffer.alloc(200_000), method: 'deflate' }]), ratio)), 'archive_too_large', 'ratio');
  assert.equal(refusal(() => readCentralDirectory(zip([entry('../x')]), small)), 'invalid_archive', 'traversal');
  assert.equal(refusal(() => readCentralDirectory(zip([entry('a'), entry('a')]), small)), 'invalid_archive', 'duplicate names');
  assert.equal(refusal(() => readCentralDirectory(Buffer.from('PK\u0003\u0004 not really'), small)), 'invalid_archive', 'no directory');
  assert.equal(refusal(() => readCentralDirectory(Buffer.from('plain text, not a zip at all'), small)), 'invalid_archive', 'not a zip');
});

test('readEntry: an entry that lies about its size cannot inflate past it, and a bad checksum is refused', () => {
  const limits: ZipLimits = { entries: 10, expandedBytes: 1 << 30, entryBytes: 1 << 30, ratio: 1 << 20, ratioFromBytes: 1 << 30 };
  const lying = zip([{ name: 'z', data: Buffer.alloc(1_000_000), method: 'deflate', declaredSize: 1000 }]);
  const [lie] = readCentralDirectory(lying, limits);
  assert.equal(refusal(() => readEntry(lying, lie!)), 'archive_too_large');

  const honest = zip([{ name: 'a.txt', data: 'hello' }]);
  const corrupted = Buffer.from(honest);
  corrupted[30 + 'a.txt'.length] = 'j'.charCodeAt(0); // the first byte of the stored data
  const [entry] = readCentralDirectory(corrupted, limits);
  assert.equal(refusal(() => readEntry(corrupted, entry!)), 'invalid_archive');

  const encrypted = Buffer.from(honest);
  const directory = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  encrypted.writeUInt16LE(1, directory + 8); // the "encrypted" flag
  const [flagged] = readCentralDirectory(encrypted, limits);
  assert.equal(refusal(() => readEntry(encrypted, flagged!)), 'drm_protected');
});

test('sanitizeMarkup: scripts, handlers, unsafe URLs and active elements go; text, local links and safe images stay (I8)', () => {
  const hostile = `<?xml version="1.0"?><?xml-stylesheet href="x.xsl"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><head><base href="https://x/"/><meta http-equiv="refresh" content="0"/><link rel="stylesheet" href="local.css"/><link rel="stylesheet" href="https://x/remote.css"/><style>@import url("https://x/i.css"); p { background: url(https://x/b.png); color: red }</style></head>
<body onload="evil()"><script>evil()</script><p onclick="evil()" id="p1">Kept <a href="#n">note</a> <a href="javascript:evil()">js</a> <a href="https://example.org/">site</a></p>
<img src="https://x/t.png"/><img src="data:image/png;base64,AAAA"/><img src="local.png"/><iframe src="a.html"></iframe><object data="x"></object><embed src="x"/><form action="https://x"><input/></form>
<svg xmlns="http://www.w3.org/2000/svg"><script>evil()</script><a xlink:href="javascript:evil()"><rect/></a><animate attributeName="href" to="javascript:evil()"/></svg><!-- a comment --></body></html>`;
  const out = sanitizeMarkup(hostile, 'application/xhtml+xml');
  assert.ok(out);
  for (const banned of ['<script', 'onload', 'onclick', 'javascript:', '<base', 'refresh', 'remote.css', 'https://x', '<iframe', '<object', '<embed', '<form', '<input', 'xml-stylesheet', '<animate', 'a comment']) {
    assert.ok(!out.includes(banned), `${banned} is gone`);
  }
  for (const kept of ['Kept', 'href="#n"', 'local.css', 'src="local.png"', 'data:image/png', 'color: red', 'data-external-href="https://example.org/"']) {
    assert.ok(out.includes(kept), `${kept} stays`);
  }
  assert.equal(sanitizeMarkup('<html><p>not closed', 'application/xhtml+xml'), null, 'markup that does not parse is replaced by the caller');
});

test('sanitizeCss: remote @import and url() become inert, local ones stay', () => {
  const css = sanitizeCss('@import "local.css"; @import url(https://x/a.css); a { background: url("img/a.png") } b { background: url(//x/b.png) } c { width: expression(alert(1)) }');
  assert.ok(css.includes('@import "local.css"'));
  assert.ok(css.includes('url("img/a.png")'));
  assert.ok(!/https:|\/\/x|expression\(/.test(css), css);
});

test('prepareEpub: The Lantern Walk: metadata, cover, reading order, contents, and resources with keys', () => {
  const book = prepared(epubFixture('the-lantern-walk.epub'));
  assert.equal(book.manifest.title_guess, corpus.LANTERN_TITLE);
  assert.equal(book.manifest.author_guess, corpus.LANTERN_CREATOR);
  assert.equal(book.manifest.language, 'en');
  assert.equal(book.manifest.direction, null);
  assert.deepEqual(book.manifest.reading_order, ['OEBPS/chapter-1.xhtml', 'OEBPS/chapter-2.xhtml', 'OEBPS/chapter-3.xhtml']);
  assert.ok(book.manifest.cover && book.cover, 'the declared PNG cover is kept');
  for (const resource of book.manifest.resources) {
    assert.match(resource.file_key, /^r\d{5}$/);
    assert.equal(book.files.get(resource.file_key)?.length, resource.byte_size);
  }
  const publication = book.publication as { readingOrder: { href: string }[]; toc: { title: string; href: string }[] };
  assert.deepEqual(publication.readingOrder.map((item) => item.href), book.manifest.reading_order);
  assert.deepEqual(publication.toc.map((entry) => entry.title), ['Chapter 1. The harbour steps', 'Chapter 2. The lettered stones', 'Chapter 3. The hilltop']);
  assert.ok(!book.manifest.resources.some((resource) => resource.href.endsWith('.ncx')), 'the NCX is not served');
});

test('prepareEpub: Arabic RTL, EPUB 2 with an NCX, and no metadata', () => {
  const arabic = prepared(epubFixture('arabic-lantern.epub'));
  assert.equal(arabic.manifest.title_guess, corpus.ARABIC_TITLE);
  assert.equal(arabic.manifest.language, 'ar');
  assert.equal(arabic.manifest.direction, 'rtl');
  assert.equal((arabic.publication as { metadata: { readingProgression?: string } }).metadata.readingProgression, 'rtl');

  const two = prepared(epubFixture('two-directions.epub'));
  assert.deepEqual((two.publication as { toc: { title: string }[] }).toc.map((entry) => entry.title), ['Part one', 'Part two'], 'contents from the NCX');
  assert.equal(two.manifest.cover, null);

  const none = prepared(epubFixture('no-metadata.epub'));
  assert.equal(none.manifest.title_guess, null);
  assert.equal(none.manifest.author_guess, null);
});

test('prepareEpub: the hostile book keeps nothing executable or remote, and no script resource (I8)', () => {
  const book = prepared(epubFixture('hostile-careful-reader.epub'));
  assert.ok(!book.manifest.resources.some((resource) => /\.(js|xsl)$/.test(resource.href)), 'evil.js and evil.xsl are not resources');
  for (const [key, data] of book.files) {
    const text = data.toString('utf8');
    for (const banned of ['<script', 'javascript:', 'vbscript:', 'onload=', 'onclick=', 'onmouseover=', '<iframe', '<object', '<embed', '<base', 'https://example.invalid', '//example.invalid', 'xml-stylesheet', 'imagesrcset', 'preconnect', 'preload']) {
      assert.ok(!text.includes(banned), `${key} still holds ${banned}`);
    }
  }
  // R-0007/S1: nor does the frame's resolver turn anything the sanitiser kept into an address off the book.
  for (const resource of book.manifest.resources.filter((entry) => entry.media_type === 'application/xhtml+xml')) {
    const text = book.files.get(resource.file_key)!.toString('utf8');
    const framed = resolveReferences(text, resource.media_type, `http://127.0.0.1:4174/r/GRANT/${resource.href}`, frameXml);
    assert.deepEqual(addresses(framed).filter((address) => offTheBook(address)), [], `${resource.href}: the frame resolves nothing off the book`);
  }
});

test('prepareEpub: refusals carry their stable codes', () => {
  const cases: [string, Buffer, string][] = [
    ['DRM (encryption.xml)', epubFixture('rejected/drm-protected.epub'), 'drm_protected'],
    ['DRM (rights.xml)', epubFixture('rejected/rights-protected.epub'), 'drm_protected'],
    ['fixed layout', epubFixture('rejected/fixed-layout.epub'), 'unsupported_layout'],
    ['traversal', epubFixture('rejected/traversal.epub'), 'invalid_archive'],
    ['backslash', epubFixture('rejected/backslash-name.epub'), 'invalid_archive'],
    ['entity declaration', epubFixture('rejected/entity-declaration.epub'), 'invalid_archive'],
    ['not a zip', epubFixture('rejected/not-a-zip.epub'), 'invalid_archive'],
    ['wrong mimetype', epubFixture('rejected/wrong-mimetype.epub'), 'invalid_archive'],
    ['bomb', corpus.bombEpub(), 'archive_too_large'],
    ['too many entries', corpus.manyEntriesEpub(), 'archive_too_large'],
    ['empty file', Buffer.alloc(0), 'invalid_archive'],
  ];
  for (const [label, bytes, code] of cases) assert.deepEqual(prepareEpub(bytes), { ok: false, code }, label);
  assert.equal(prepareEpub(epubFixture('font-obfuscation-only.epub')).ok, true, 'font obfuscation alone is not DRM');
});

test('prepareEpub: declared types are normalised; every markup type is sanitised; scripts and markup posing as images are dropped (R1-F1)', () => {
  const book = prepared(trickyEpub());
  for (const resource of book.manifest.resources) {
    assert.match(resource.media_type, STORED_TYPES, `${resource.href} is stored with an allow-listed type`);
    const text = book.files.get(resource.file_key)!.toString('utf8');
    for (const banned of ['<script', 'h:script', 'onclick', 'onload', 'alert(']) assert.ok(!text.includes(banned), `${resource.href} still holds ${banned}`);
  }
  const hrefs = book.manifest.resources.map((resource) => resource.href);
  assert.ok(hrefs.includes('OEBPS/param.xhtml') && hrefs.includes('OEBPS/upper.xhtml'), 'XHTML with a parameter or in capitals is kept, sanitised');
  assert.ok(!hrefs.includes('OEBPS/evil.js'), 'a script with a charset parameter is skipped');
  assert.ok(!hrefs.includes('OEBPS/fake.png'), 'markup declared as an image is dropped');
  assert.ok(!hrefs.includes('OEBPS/odd.html'), 'markup with an unknown type is dropped');
  assert.equal(book.manifest.resources.find((resource) => resource.href === 'OEBPS/odd.bin')?.media_type, 'application/octet-stream');
  assert.equal(book.manifest.resources.find((resource) => resource.href === 'OEBPS/font.otf')?.media_type, 'font/otf');
  assert.deepEqual(book.manifest.reading_order, ['OEBPS/plain.xhtml', 'OEBPS/param.xhtml', 'OEBPS/upper.xhtml'], 'only XHTML or SVG is in the reading order');
});

test('prepareEpub: a contents document that declares an entity refuses the book as invalid_archive (R1-F2)', () => {
  // An EPUB 2 book (its contents come from the NCX), with the NCX swapped for one that declares an entity.
  const ncx = '<?xml version="1.0"?>\n<!DOCTYPE ncx [<!ENTITY a "x">]>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap/></ncx>\n';
  const epub2 = corpus.epub({ version: 2, title: 'Entity NCX', creator: corpus.LANTERN_CREATOR, chapters: [{ id: 'c1', title: 'One', body: '<p>One.</p>' }] }) as Buffer;
  const entries: { name: string; data: Buffer }[] = [];
  let at = 0;
  while (epub2.readUInt32LE(at) === 0x04034b50) {
    const size = epub2.readUInt32LE(at + 18);
    const nameLength = epub2.readUInt16LE(at + 26);
    const name = epub2.subarray(at + 30, at + 30 + nameLength).toString('utf8');
    const start = at + 30 + nameLength + epub2.readUInt16LE(at + 28);
    entries.push({ name, data: name.endsWith('toc.ncx') ? Buffer.from(ncx) : Buffer.from(epub2.subarray(start, start + size)) });
    at = start + size;
  }
  assert.ok(entries.some((entry) => entry.name.endsWith('toc.ncx')), 'the book has an NCX to swap');
  assert.deepEqual(prepareEpub(zip(entries)), { ok: false, code: 'invalid_archive' });
});

test('sanitizeCss and sanitizeMarkup: escaped url(), image-set() strings and xml:base do not carry a remote reference (R1-F4)', () => {
  const css = sanitizeCss('a { background: \\75 rl(http://x/a.png) } b { background-image: image-set("https://x/b.png" 1x) } c { content: "Note: see" }');
  assert.ok(!/https?:|\/\/x/.test(css), css);
  assert.ok(css.includes('"Note: see"'), 'ordinary strings stay');
  // R3: a quoted URL that holds the other kind of quote, in url(), @import and image-set().
  for (const input of [
    `p{background:url('http://e/14"y')}`,
    `p{background:url("https://e/a'b")}`,
    `@import 'https://e/i"x.css';`,
    `p{background-image:image-set('https://e/s"1.png' 1x)}`,
    'p{background:url(  http://e/unquoted.png  )}',
    "p{background:url('http://e/unclosed.png}",
  ]) {
    const out = sanitizeCss(input);
    assert.ok(!/https?:|\/\/e\//.test(out), `no remote reference survives: ${input} -> ${out}`);
  }
  assert.equal(sanitizeCss("p{background:url('img/a\"b.png')}"), "p{background:url('img/a\"b.png')}", 'a local url() with an odd quote is kept');
  // R4-F1 and its older gap: a "url(" or a quote inside a string or a comment must not hide a real remote reference after it.
  for (const input of [
    'a{content:"url("}b{background:url(http://e/x)}c{content:"x)"}',
    '/* url(" */ p{background:url(http://e/x)} /* " ) */',
    "/*url('*/p{background:url(https://e/y.png)}/*')*/",
    "/*'*/p{background-image:image-set('https://e/s.png' 1x)}",
    "/*'*/@import'https://e/i.css';",
    'p{background:url(url(http://e/nested))}',
    "@import url('https://e/a.css') screen;",
    'p{background:URL( "https://e/u.png" )}',
  ]) {
    const out = sanitizeCss(input);
    assert.ok(!/https?:|\/\/e\//.test(out), `no remote reference survives: ${input} -> ${out}`);
  }
  // R5: \r and \f end a string as \n does; a scheme without slashes still points off the book; <!-- and --> hide nothing.
  for (const input of [
    'a{content:"\r}p{background:url(http://e/cr)}',
    'a{b:"\r}@import url(https://e/cr6.css);"}',
    'a{content:"\f}p{background:url(http://e/ff)}',
    'p{background:url("a\r) url(http://e/cr3) ")}',
    '@import "https:e/imp.css";',
    '@import"https:e/imp2.css";',
    'p{background-image:image-set("https:e/s.png" 1x)}',
    '<!--url(http://e/cdo)-->',
    'p{background:url(https:e/noslash.png)}',
  ]) {
    const out = sanitizeCss(input);
    assert.ok(!/https?:|\/\/e\//.test(out), `no remote reference survives: ${JSON.stringify(input)} -> ${JSON.stringify(out)}`);
  }
  // Ordinary book CSS passes through unchanged.
  for (const local of [
    "@font-face{font-family:B;src:url(fonts/b.woff2) format('woff2'),url(\"fonts/b.woff\") format(\"woff\")}",
    'p{background:url(img/a.png) no-repeat}',
    '@import "base.css";',
    'h1::before{content:"Chapter: one"}',
    'p{background:url(data:image/png;base64,AAAA)}',
  ]) {
    assert.equal(sanitizeCss(local), local, `local CSS is unchanged: ${local}`);
  }
  // R2-F11: an escaped backslash must not rebuild an escape that a browser reads as url().
  for (const input of [String.raw`p{background:\5c 75rl(http://evil.example/d1.png)}`, String.raw`p{background:\\75 rl(http://evil.example/d2.png)}`]) {
    const out = sanitizeCss(input);
    assert.ok(!out.includes('\\'), `no backslash survives: ${out}`);
    assert.ok(!/https?:/.test(out), `no remote reference survives: ${out}`);
  }
  const markup = sanitizeMarkup('<html xmlns="http://www.w3.org/1999/xhtml" xml:base="https://x/"><body><p xml:base="https://x/">t</p></body></html>', 'application/xhtml+xml');
  assert.ok(markup && !markup.includes('xml:base'), markup ?? '');
});

// R-0006/F1: a DOCTYPE's internal subset is dropped, whatever it declares, for XHTML, SVG and generic XML.
const ATTLIST_INPUTS: [string, string][] = [
  ['img onerror', '<!DOCTYPE html [<!ATTLIST img onerror CDATA "alert(document.domain)">]><html xmlns="http://www.w3.org/1999/xhtml"><head><title>c</title></head><body><img src="missing.png" alt=""/></body></html>'],
  ['body onload', '<!DOCTYPE html [<!ATTLIST body onload CDATA "alert(1)">]><html xmlns="http://www.w3.org/1999/xhtml"><head><title>c</title></head><body><p>t</p></body></html>'],
  ['a href javascript', '<!DOCTYPE html [<!ATTLIST a href CDATA "javascript:alert(1)">]><html xmlns="http://www.w3.org/1999/xhtml"><head><title>c</title></head><body><a>t</a></body></html>'],
  ['a processing instruction in the subset', '<!DOCTYPE html [<?xml-stylesheet type="text/xsl" href="evil.xsl"?>]><html xmlns="http://www.w3.org/1999/xhtml"><head><title>c</title></head><body><p>t</p></body></html>'],
];

test('sanitizeMarkup: no DOCTYPE internal subset survives (R-0006/F1)', () => {
  for (const [what, input] of ATTLIST_INPUTS) {
    const out = sanitizeMarkup(input, 'application/xhtml+xml');
    assert.notEqual(out, null, what);
    assert.doesNotMatch(out ?? '', /<!ATTLIST|<!DOCTYPE[^>]*\[|onerror|onload|javascript:|xml-stylesheet/i, `${what}: ${out}`);
  }
  const svg = sanitizeMarkup('<!DOCTYPE svg [<!ATTLIST svg onload CDATA "alert(1)">]><svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>', 'image/svg+xml');
  assert.doesNotMatch(svg ?? '<!ATTLIST', /<!ATTLIST|<!DOCTYPE|onload/i, 'svg');
  const generic = sanitizeMarkup('<!DOCTYPE r [<!ATTLIST r onload CDATA "x">]><r/>', 'text/xml');
  assert.doesNotMatch(generic ?? '<!ATTLIST', /<!ATTLIST|<!DOCTYPE/i, 'generic xml');
});

test('prepareEpub: a chapter with a DOCTYPE internal subset is prepared without it (R-0006/F1)', () => {
  const prolog = '<!DOCTYPE html [<!ATTLIST img onerror CDATA "console.log(1)">]>\n';
  const book = prepared(corpus.epub({ version: 3, title: 'Attlist Lantern', creator: corpus.LANTERN_CREATOR, lang: 'en', identifier: 'urn:uuid:5f0c1a52-6a77-4b1e-9b7a-1a2b3c4d5e99', chapters: [{ id: 'chapter-1', title: 'Chapter 1', prolog, body: '<p><img src="missing.png" alt=""/></p>' }] }));
  const texts = [...book.files.values()].map((data) => data.toString('utf8'));
  assert.ok(texts.some((text) => text.includes('missing.png')), 'the chapter is kept');
  for (const text of texts) assert.doesNotMatch(text, /<!ATTLIST|<!DOCTYPE[^>]*\[|onerror/i);
});

// R-0006/F2 and R-0007/N1: a browser reads a backslash in a URL as a slash, and so does the sanitiser, which writes the URL back
// with slashes and then judges it. `\\host/x`, `/\host/x` and `\/host/x` are protocol-relative; `..\Images\a.png` stays in the book.
test('sanitizeMarkup: a backslash in a URL is read and written as a slash, so backslash spellings of a protocol-relative URL are not local (R-0006/F2, R-0007/N1, N2)', () => {
  const B = String.fromCharCode(92);
  for (const [url, slashed] of [
    [`${B}${B}evil.example/a`, '//evil.example/a'],
    [`/${B}evil.example/b`, '//evil.example/b'],
    [`${B}/evil.example/c`, '//evil.example/c'],
  ] as const) {
    const out =
      sanitizeMarkup(
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title><link rel="stylesheet" href="${url}.css"/></head><body><img src="${url}.png" alt="i"/><img srcset="${url}.png 2x" alt="s"/><video poster="${url}.png"></video><a href="${url}">l</a></body></html>`,
        'application/xhtml+xml',
      ) ?? '';
    assert.doesNotMatch(out, /<link/, `${url}: the stylesheet link is removed: ${out}`);
    assert.ok(out.includes(`<a data-external-href="${slashed}">l</a>`), `${url}: the link is an external link, as ${slashed} is, written with slashes: ${out}`);
    assert.doesNotMatch(out.replace(/ data-external-href="[^"]*"/g, ''), /evil\.example|\\/, `${url}: nothing else keeps the address: ${out}`);
  }
  // A Windows-style path stays inside the book, written with slashes, and the frame resolves it there.
  const local =
    sanitizeMarkup(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title><link rel="stylesheet" href="..${B}Styles${B}style.css"/></head><body><img src="..${B}Images${B}figure1.png" alt="Figure 1"/><img srcset="..${B}Images${B}figure1.png 2x" alt="f"/><a href="Text${B}chapter2.xhtml">note 2</a><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="..${B}Images${B}figure1.png"/></svg></body></html>`,
      'application/xhtml+xml',
    ) ?? '';
  for (const kept of ['href="../Styles/style.css"', 'src="../Images/figure1.png"', 'srcset="../Images/figure1.png 2x"', 'href="Text/chapter2.xhtml"', 'xlink:href="../Images/figure1.png"']) {
    assert.ok(local.includes(kept), `${kept} is kept: ${local}`);
  }
  assert.doesNotMatch(local, /\\/, 'no backslash is left');
  const framed = resolveReferences(local, 'application/xhtml+xml', FRAME_DOC, frameXml);
  assert.ok(framed.includes('src="http://127.0.0.1:4174/r/GRANT/OEBPS/Images/figure1.png"'), framed);
  assert.ok(framed.includes('href="http://127.0.0.1:4174/r/GRANT/OEBPS/Styles/style.css"'), framed);
});

// R-0007/S1: what JavaScript's trim() or a URL parser drops from a URL (Unicode spaces included) cannot hide a `//` or a scheme
// from the sanitiser, and the frame's resolver turns no URL the sanitiser keeps into an address off the book.
const SPACES = ['\u00a0', '\u1680', '\u2000', '\u2003', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff', '\u180e', '\u200b'];
const charRef = (ch: string): string => `&#x${(ch.codePointAt(0) ?? 0).toString(16)};`;

/** One chapter with `url` in every place that loads or links: a stylesheet link, CSS in <style> and style, srcset, media, SVG. */
const everyPlace = (url: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><head><title>t</title><link rel="stylesheet" href="${url}"/><style>@import "${url}"; p { background: url('${url}') } q { background: url(${url}) }</style></head><body>
<p style='background: url("${url}")'><img src="${url}" alt="i"/><img srcset="${url} 2x" alt="s"/><a href="${url}">l</a></p>
<video src="${url}" poster="${url}"><source src="${url}"/><track src="${url}"/></video><audio src="${url}"></audio>
<svg xmlns="http://www.w3.org/2000/svg"><image href="${url}" xlink:href="${url}"/><use href="${url}"/><feImage href="${url}"/></svg></body></html>`;

test('sanitizeMarkup: white space a browser or the frame drops cannot hide a // or a scheme, and the frame resolves nothing kept off the book (R-0007/S1)', () => {
  for (const space of SPACES) {
    const ref = charRef(space);
    for (const url of [`${ref}//evil.example/s1`, `${ref}https://evil.example/s1`, `${ref}javascript:alert(1)`, `/${ref}/evil.example/s1`, `java${ref}script:alert(1)`]) {
      const out = sanitizeMarkup(everyPlace(url), 'application/xhtml+xml');
      assert.notEqual(out, null, url);
      assert.doesNotMatch((out ?? '').replace(/ data-external-href="[^"]*"/g, ''), /evil\.example|javascript:/, `${url} is not kept: ${out}`);
      const framed = resolveReferences(out ?? '', 'application/xhtml+xml', FRAME_DOC, frameXml);
      assert.deepEqual(addresses(framed).filter(offTheBook), [], `${url}: the frame resolves nothing off the book`);
    }
  }
  // A local reference with a leading space is still local, and the frame resolves it inside the book.
  const local = sanitizeMarkup(everyPlace(`${charRef('\u00a0')}images/a.png`), 'application/xhtml+xml') ?? '';
  const framed = addresses(resolveReferences(local, 'application/xhtml+xml', FRAME_DOC, frameXml));
  assert.ok(framed.includes('http://127.0.0.1:4174/r/GRANT/OEBPS/text/images/a.png'), framed.join(' '));
  assert.deepEqual(framed.filter(offTheBook), []);
  // CSS escapes can spell the same spaces.
  const css = sanitizeCss(String.raw`p{background:url("\a0 //evil.example/e.png")} @import "\3000 //evil.example/i.css"; q{background-image:image-set("\feff https://evil.example/s.png" 1x)}`);
  assert.doesNotMatch(css, /evil\.example/, css);
});

// R-0007/S2: an SVG attribute is read as CSS when it is a presentation attribute or an animation value that sets one, and a kept
// stylesheet link carries only what the sanitiser reads.
test('sanitizeMarkup: url() in SVG presentation attributes and animation values, and a kept link\'s other attributes, hold no remote reference (R-0007/S2)', () => {
  const svg =
    sanitizeMarkup(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><linearGradient id="g"/></defs>
<rect width="9" height="9" fill="url(https://evil.example/p.svg#p)" stroke="url(#g)" mask="url(//evil.example/m.svg#m)" filter="url('https://evil.example/f.svg#f')" clip-path="url(https://evil.example/c.svg#c)" marker-end="url(https://evil.example/k.svg#k)" cursor="url(https://evil.example/c.png), auto"/>
<rect width="9" height="9" fill="\\75 rl(https://evil.example/e.svg#e)" cursor="image-set('https://evil.example/i.png' 1x), auto" transform="translate(1 2)"/>
<set attributeName="cursor" to="url(https://evil.example/s.png), auto"/>
<animate attributeName="fill" values="url(#g);url(https://evil.example/v.svg#v)" from="url(https://evil.example/a.svg#a)" by="url(https://evil.example/b.svg#b)"/>
<rect width="9" height="9" fill="url(#g)" stroke="url(images/p.svg#p)"/></svg>`,
      'image/svg+xml',
    ) ?? '';
  assert.doesNotMatch(svg, /evil\.example/, svg);
  for (const kept of ['stroke="url(#g)"', 'fill="url(#g)"', 'stroke="url(images/p.svg#p)"', 'values="url(#g);none"', 'transform="translate(1 2)"']) assert.ok(svg.includes(kept), `${kept} stays: ${svg}`);

  const page =
    sanitizeMarkup(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title>
<link rel="stylesheet preload" as="image" href="s.css" imagesrcset="https://evil.example/i.png 1x" imagesizes="1px" crossorigin="anonymous"/>
<link rel="stylesheet preconnect" href="t.css"/>
<link rel="alternate stylesheet" title="Night" href="night.css" type="text/css" media="screen"/>
</head><body><svg xmlns="http://www.w3.org/2000/svg"><rect width="9" height="9" fill="url(https://evil.example/p.svg#p)"/></svg></body></html>`,
      'application/xhtml+xml',
    ) ?? '';
  assert.doesNotMatch(page, /evil\.example|imagesrcset|imagesizes|preload|preconnect|crossorigin|\sas=/, page);
  for (const kept of ['<link rel="stylesheet" href="s.css"/>', '<link rel="stylesheet" href="t.css"/>', '<link rel="alternate stylesheet" title="Night" href="night.css" type="text/css" media="screen"/>']) {
    assert.ok(page.includes(kept), `${kept} stays: ${page}`);
  }
});
