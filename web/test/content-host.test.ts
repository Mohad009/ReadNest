// The content host and read grants (DES-0002, "Two hosts on one port" rules 1 to 6 and 8; I10 and I11) in one process, with a
// stand-in for Next.js: the gate's host split over real HTTP, the grant lifecycle and its rechecks, the path lookup, the media
// types served, and the headers forced on whatever Next.js writes. The books are seeded straight into the library and the data
// folder, so no worker runs; the black-box tests (tests/acceptance/ac-002-5.test.mjs) drive the real build with real imports.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { ApiError, ApiSuccess, EpubManifestV1, OpenedBook, PdfManifestV1 } from '../src/lib/contracts.ts';
import { GRANT_IDLE_MS, GRANT_MAX_LIVE } from '../src/lib/contracts.ts';
import { contentHeaders, resourceKey, splitGrantPath } from '../src/lib/local/content.ts';
import { DEMO_GRANT_MAX_PER_SESSION, DEMO_SESSION_TTL_SECONDS, startRuntime, type App, type Runtime } from '../src/lib/local/runtime.ts';
import { DEMO_EDGE_HEADER, type DemoSettings } from '../src/lib/local/demo.ts';
import * as grantRoute from '../app/api/grants/[grant]/route.ts';
import * as openRoute from '../app/api/books/[id]/open/route.ts';
import { send, sessionPair, type Reply } from './helpers/http.ts';
import { idParams } from './helpers/routes.ts';

const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-content-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

type Call = { method: string | undefined; url: string | undefined; host: string | undefined };

/** A Next.js that answers whatever it is given with headers of its own, which the content host must override. */
function fakeNext(calls: Call[]): () => Promise<App> {
  return async () => ({
    handle(req, res) {
      calls.push({ method: req.method, url: req.url, host: req.headers.host });
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Content-Security-Policy', 'default-src *');
      res.setHeader('Set-Cookie', 'next=1');
      res.writeHead(200, { 'Content-Type': 'text/html', 'x-content-type-options': 'sniff', 'Referrer-Policy': 'origin', 'Cross-Origin-Resource-Policy': 'cross-origin' });
      res.end(`<p>next saw ${req.url}</p>`);
    },
  });
}

type Fixture = { runtime: Runtime; calls: Call[]; clock: { now: number }; cookie: string; profile: string };

const DEMO: DemoSettings = { appHost: 'demo.example.test', contentHost: 'books.example.test', edgeSecret: 'e'.repeat(40), scheme: 'https' };
const EDGE = { [DEMO_EDGE_HEADER]: DEMO.edgeSecret };

async function withContentRuntime(body: (f: Fixture) => Promise<void>, demo: DemoSettings | null = null): Promise<void> {
  const dir = mkdtempSync(path.join(scratch, 'data-'));
  const calls: Call[] = [];
  const clock = { now: Date.now() };
  const staticDir = path.join(dir, '..', path.basename(dir) + '-static');
  mkdirSync(path.join(staticDir, 'chunks'), { recursive: true });
  writeFileSync(path.join(staticDir, 'chunks', 'app.js'), 'console.log(1)');
  const runtime = await startRuntime({ env: { READNEST_PORT: '0', READNEST_DATA_DIR: dir }, createApp: fakeNext(calls), now: () => clock.now, staticDir, demo });
  try {
    const token = runtime.launchLink.slice(runtime.launchLink.lastIndexOf('/') + 1);
    const cookie = demo
      ? sessionPair(await send({ port: runtime.port, host: demo.appHost, path: '/', headers: EDGE }))
      : sessionPair(await send({ port: runtime.port, path: `/launch/${token}` }));
    assert.ok(cookie, 'a session');
    const profile = (runtime.db.prepare('SELECT id FROM profiles').get() as { id: string }).id;
    await body({ runtime, calls, clock, cookie, profile });
  } finally {
    await runtime.stop();
  }
}

let counter = 0;
const newBookId = (): string => `00000000-0000-4000-8000-${String((counter += 1)).padStart(12, '0')}`;
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

type Resource = { href: string; file_key: string; media_type: string; body: string; byte_size?: number };

function insertBook(f: Fixture, format: 'epub' | 'pdf' | 'txt', hash: string, state = 'ready'): string {
  const id = newBookId();
  f.runtime.db
    .prepare(
      `INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, state, added_at)
       VALUES (?, ?, ?, ?, 10, ?, 'A book', ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(id, f.profile, format, hash, `book.${format}`, state);
  mkdirSync(path.join(f.runtime.dataRoot, 'books', id, 'prepared', 'r'), { recursive: true });
  return id;
}

function seedEpub(f: Fixture, resources: Resource[], { contentVersion }: { contentVersion?: string } = {}): string {
  const hash = sha(`epub-${counter}`);
  const id = insertBook(f, 'epub', hash);
  const prepared = path.join(f.runtime.dataRoot, 'books', id, 'prepared');
  for (const resource of resources) {
    writeFileSync(path.join(prepared, 'r', resource.file_key), resource.body);
    f.runtime.db
      .prepare('INSERT INTO book_resources (book_id, href, file_key, media_type, byte_size) VALUES (?, ?, ?, ?, ?)')
      .run(id, resource.href, resource.file_key, resource.media_type, resource.byte_size ?? Buffer.byteLength(resource.body));
  }
  const manifest: EpubManifestV1 = {
    format: 'epub',
    schema_version: 1,
    content_version: contentVersion ?? hash,
    title_guess: null,
    author_guess: null,
    language: null,
    direction: null,
    cover: null,
    resources: [],
    reading_order: [],
  };
  writeFileSync(path.join(prepared, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(path.join(prepared, 'publication.json'), JSON.stringify({ readingOrder: resources.map((r) => ({ href: r.href })) }));
  return id;
}

function seedPdf(f: Fixture, { outline = false, hasText = true }: { outline?: boolean; hasText?: boolean } = {}): string {
  const hash = sha(`pdf-${counter}`);
  const id = insertBook(f, 'pdf', hash);
  writeFileSync(path.join(f.runtime.dataRoot, 'books', id, 'original'), '%PDF-1.4 the original');
  const manifest: PdfManifestV1 = {
    format: 'pdf',
    schema_version: 1,
    content_version: hash,
    page_count: 2,
    has_text: hasText,
    title_guess: null,
    author_guess: null,
    outline: outline ? [{ title: 'One', page: 1, children: [] }] : [],
  };
  writeFileSync(path.join(f.runtime.dataRoot, 'books', id, 'prepared', 'manifest.json'), JSON.stringify(manifest));
  return id;
}

const LANTERN: Resource[] = [
  { href: 'OEBPS/chapter-1.xhtml', file_key: 'r00001', media_type: 'application/xhtml+xml', body: '<p>chapter one</p>' },
  { href: 'OEBPS/images/stone.png', file_key: 'r00002', media_type: 'image/png', body: 'png bytes' },
  // Hrefs are percent-encoded per segment, as the worker writes them.
  { href: 'OEBPS/ch%20ap%25ter%C3%A9.xhtml', file_key: 'r00003', media_type: 'application/xhtml+xml', body: '<p>encoded</p>' },
  { href: 'OEBPS/mystery.bin', file_key: 'r00004', media_type: 'application/octet-stream', body: '<script>alert(1)</script>' },
];

async function open(f: Fixture, bookId: string, cookie: string | null = f.cookie): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  return openRoute.POST(new Request(`${f.runtime.origin}/api/books/${bookId}/open`, { method: 'POST', headers }), idParams(bookId));
}

async function opened(f: Fixture, bookId: string): Promise<OpenedBook> {
  const response = await open(f, bookId);
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as ApiSuccess<OpenedBook>).data;
}

const onContent = (f: Fixture, urlPath: string, extra: { method?: string; cookie?: string } = {}): Promise<Reply> =>
  send({ port: f.runtime.port, host: `localhost:${f.runtime.port}`, path: urlPath, ...extra });

/**
 * A refusal under a grant is 404 with one fixed answer, whichever check failed (DES-0002, rule 4), and it is the API's `not_found`
 * envelope (DES-0004: AC-004-4 reads its code), so no part of it but the request ID differs between a deleted book, a closed grant and a path that is not listed.
 */
function assertNoDetail(reply: Reply, what: string): void {
  const body = JSON.parse(reply.text) as ApiError;
  assert.deepEqual(body.error, { code: 'not_found', message: 'Nothing here.' }, `${what}: no detail`);
  assert.deepEqual(Object.keys(body).sort(), ['error', 'request_id'], `${what}: nothing else`);
  assert.match(reply.headers['content-type'] ?? '', /^application\/json/, what);
}

function assertContentHeaders(reply: Reply, port: number, what: string): void {
  for (const [name, value] of Object.entries(contentHeaders(port))) assert.equal(reply.headers[name.toLowerCase()], value, `${what}: ${name}`);
  assert.equal(reply.headers['set-cookie'], undefined, `${what}: no cookie`);
}

test('open: a grant is 32 random bytes in the frame URL on the content origin, with capabilities and the direction setting', async () => {
  await withContentRuntime(async (f) => {
    const id = seedEpub(f, LANTERN);
    const data = await opened(f, id);
    assert.match(data.grant, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(data.frame_url, `http://localhost:${f.runtime.port}/r/${data.grant}/`);
    assert.equal(data.format, 'epub');
    assert.deepEqual(data.capabilities, ['toc', 'text_settings', 'search', 'highlights']);
    assert.equal(data.direction, 'book');
    assert.notEqual((await opened(f, id)).grant, data.grant, 'every open is a new grant');
    f.runtime.db.prepare("UPDATE books SET direction_override = 'rtl' WHERE id = ?").run(id);
    assert.equal((await opened(f, id)).direction, 'rtl');
  });
});

test('open: a PDF lists what its manifest supports', async () => {
  await withContentRuntime(async (f) => {
    assert.deepEqual((await opened(f, seedPdf(f))).capabilities, ['zoom', 'page_entry', 'text_layer', 'search']);
    assert.deepEqual((await opened(f, seedPdf(f, { outline: true }))).capabilities, ['zoom', 'page_entry', 'outline', 'text_layer', 'search']);
    assert.deepEqual((await opened(f, seedPdf(f, { hasText: false }))).capabilities, ['zoom', 'page_entry']);
  });
});

test('open: sets last_opened_at and moves an unread book to Reading, and refuses what has no grant', async () => {
  await withContentRuntime(async (f) => {
    const id = seedEpub(f, LANTERN);
    const before = f.runtime.db.prepare('SELECT reading_status, last_opened_at FROM books WHERE id = ?').get(id);
    assert.deepEqual({ ...before }, { reading_status: 'to_read', last_opened_at: null });
    await opened(f, id);
    const after = f.runtime.db.prepare('SELECT reading_status, last_opened_at FROM books WHERE id = ?').get(id) as { reading_status: string; last_opened_at: string };
    assert.equal(after.reading_status, 'reading');
    assert.equal(after.last_opened_at, new Date(f.clock.now).toISOString());
    f.runtime.db.prepare("UPDATE books SET reading_status = 'finished' WHERE id = ?").run(id);
    await opened(f, id);
    assert.equal((f.runtime.db.prepare('SELECT reading_status FROM books WHERE id = ?').get(id) as { reading_status: string }).reading_status, 'finished', 'a finished book stays finished');

    const expectRefused = async (bookId: string, status: number, code: string, why: string, cookie?: string | null) => {
      const response = await open(f, bookId, cookie);
      assert.equal(response.status, status, why);
      assert.equal(((await response.json()) as ApiError).error.code, code, why);
    };
    await expectRefused(insertBook(f, 'txt', sha('t')), 404, 'not_found', 'a TXT book is read in the app document and has no grant');
    await expectRefused('11111111-2222-4333-8444-555555555555', 404, 'not_found', 'an unknown book');
    await expectRefused(seedEpubWithState(f, 'deleting'), 404, 'not_found', 'a book that is not ready');
    await expectRefused(seedEpub(f, LANTERN, { contentVersion: sha('another book') }), 409, 'content_mismatch', 'prepared files that are not this book');
    await expectRefused(id, 401, 'session_expired', 'no session behind the request', null);
    assert.equal((await openRoute.POST(new Request(`${f.runtime.origin}/api/books/not-a-uuid/open`, { method: 'POST' }), idParams('not-a-uuid'))).status, 400);
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'] as const) {
      const handler = openRoute[method];
      assert.equal(handler().status, 405, method);
    }
  });
});

function seedEpubWithState(f: Fixture, state: string): string {
  const id = seedEpub(f, LANTERN);
  f.runtime.db.prepare('UPDATE books SET state = ? WHERE id = ?').run(state, id);
  return id;
}

test('the content host refuses everything but GET and HEAD under /r/ and build assets, with its headers and no cookie', async () => {
  await withContentRuntime(async (f) => {
    const cases: { method?: string; path: string }[] = [
      { path: '/' },
      { path: '/books/x' },
      { path: '/api/books' },
      { method: 'POST', path: '/api/books/x/open' },
      { path: `/launch/${'A'.repeat(43)}` },
      { method: 'POST', path: '/__control/launch-link' },
      { path: '/_next/image?url=x' },
      { path: '/_next/static/../../package.json' },
      { path: '/r' },
      { method: 'POST', path: `/r/${'A'.repeat(43)}/` },
      { method: 'DELETE', path: `/r/${'A'.repeat(43)}/publication.json` },
      { method: 'OPTIONS', path: `/r/${'A'.repeat(43)}/` },
    ];
    for (const c of cases) {
      // A browser would not send the app's cookie to localhost; a client that does gets nothing from it.
      const reply = await onContent(f, c.path, { ...(c.method ? { method: c.method } : {}), cookie: f.cookie });
      assert.equal(reply.status, 403, `${c.method ?? 'GET'} ${c.path}`);
      assert.equal(reply.json<ApiError>().error.code, 'host_refused');
      assertContentHeaders(reply, f.runtime.port, `${c.method ?? 'GET'} ${c.path}`);
    }
    assert.deepEqual(f.calls, [], 'nothing reached the app');
  });
});

test('the app host never serves /r/, with a session or without, and nothing reaches Next.js', async () => {
  await withContentRuntime(async (f) => {
    const { grant } = await opened(f, seedEpub(f, LANTERN));
    for (const url of ['/r', '/r/', `/r/${grant}`, `/r/${grant}/`, `/r/${grant}/publication.json`, `/R/${grant}/`, `/%72/${grant}/`, `/x/../r/${grant}/`]) {
      for (const cookie of [f.cookie, undefined]) {
        const reply = await send({ port: f.runtime.port, path: url, ...(cookie ? { cookie } : {}) });
        assert.equal(reply.status, 404, `${url} ${cookie ? 'with' : 'without'} a session`);
        assert.doesNotMatch(reply.text, /readingOrder|next saw/);
      }
    }
    assert.deepEqual(f.calls, []);
  });
});

test('the frame document is handed to Next.js as its fixed frame route, and Next.js headers are overridden', async () => {
  await withContentRuntime(async (f) => {
    const { grant } = await opened(f, seedEpub(f, LANTERN));
    const frame = await onContent(f, `/r/${grant}/?x=1`);
    assert.equal(frame.status, 200);
    assert.equal(frame.text, `<p>next saw /r/${grant}</p>`, 'no trailing slash and no query, so Next.js does not redirect');
    assertContentHeaders(frame, f.runtime.port, 'the frame');
    assert.equal(frame.headers['content-type'], 'text/html');

    const head = await onContent(f, `/r/${grant}/`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assertContentHeaders(head, f.runtime.port, 'HEAD of the frame');

    const asset = await onContent(f, '/_next/static/chunks/app.js?v=1');
    assert.equal(asset.status, 200);
    assertContentHeaders(asset, f.runtime.port, 'a build asset');

    // Only files the build has: anything else under /_next/static/ is refused like the rest of the content host.
    for (const missing of ['/_next/static/chunks/missing.js', '/_next/static/chunks', '/_next/static/chunks/', '/_next/static/', '/_next/static/chunks/app.js/x']) {
      const refused = await onContent(f, missing);
      assert.equal(refused.status, 403, missing);
      assert.equal(refused.json<ApiError>().error.code, 'host_refused');
      assertContentHeaders(refused, f.runtime.port, missing);
    }
    assert.deepEqual(
      f.calls.map((call) => [call.method, call.url, call.host]),
      [
        ['GET', `/r/${grant}`, `localhost:${f.runtime.port}`],
        ['HEAD', `/r/${grant}`, `localhost:${f.runtime.port}`],
        ['GET', '/_next/static/chunks/app.js?v=1', `localhost:${f.runtime.port}`],
      ],
    );
  });
});

test('no frame without a live grant: unknown, malformed and closed grants are 404 with the same not_found answer', async () => {
  await withContentRuntime(async (f) => {
    const { grant } = await opened(f, seedEpub(f, LANTERN));
    for (const url of ['/r/', `/r/${grant}`, `/r/${'B'.repeat(43)}/`, '/r/short/', `/r/${grant}x/`, `/r/${grant.slice(1)}/`]) {
      const reply = await onContent(f, url);
      assert.equal(reply.status, 404, url);
      assertNoDetail(reply, url);
      assertContentHeaders(reply, f.runtime.port, url);
    }
    assert.deepEqual(f.calls, []);
  });
});

test('resources: served only from the book_resources table, under the stored media type, nosniff and the content headers', async () => {
  await withContentRuntime(async (f) => {
    const { grant } = await opened(f, seedEpub(f, LANTERN));
    const base = `/r/${grant}/`;
    const manifest = await onContent(f, `${base}publication.json`);
    assert.equal(manifest.status, 200);
    assert.match(String(manifest.headers['content-type']), /^application\/webpub\+json/);
    assertContentHeaders(manifest, f.runtime.port, 'publication.json');

    const chapter = await onContent(f, `${base}OEBPS/chapter-1.xhtml`);
    assert.equal(chapter.status, 200);
    assert.equal(chapter.text, '<p>chapter one</p>');
    assert.equal(chapter.headers['content-type'], 'application/xhtml+xml');
    assert.equal(chapter.headers['content-length'], String(Buffer.byteLength('<p>chapter one</p>')));
    assertContentHeaders(chapter, f.runtime.port, 'a chapter');

    assert.equal((await onContent(f, `${base}OEBPS/images/stone.png`)).headers['content-type'], 'image/png');
    // An unrecognised file was stored as application/octet-stream: it is served that way, never sniffed into something that runs.
    const mystery = await onContent(f, `${base}OEBPS/mystery.bin`);
    assert.equal(mystery.headers['content-type'], 'application/octet-stream');
    assert.equal(mystery.headers['x-content-type-options'], 'nosniff');

    // The percent-encoded href is found by decoding each segment and writing it again.
    const encoded = await onContent(f, `${base}OEBPS/ch%20ap%25ter%C3%A9.xhtml`);
    assert.equal(encoded.status, 200);
    assert.equal(encoded.text, '<p>encoded</p>');
    // Hex digits of an escape are case-insensitive, and lookup is by the decoded name.
    assert.equal((await onContent(f, `${base}OEBPS/ch%20ap%25ter%c3%a9.xhtml`)).status, 200);
    assert.equal((await onContent(f, `${base}OEBPS/ch%20ap%25ter.xhtml`)).status, 404, 'a different name');

    const head = await onContent(f, `${base}OEBPS/chapter-1.xhtml`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
    assert.equal(head.headers['content-length'], String(Buffer.byteLength('<p>chapter one</p>')));
    assertContentHeaders(head, f.runtime.port, 'HEAD');
  });
});

test('resources: traversal, encoded escapes, NUL, empty segments and anything not in the table are 404', async () => {
  await withContentRuntime(async (f) => {
    const { grant } = await opened(f, seedEpub(f, LANTERN));
    const base = `/r/${grant}/`;
    const refused = [
      '../../library.sqlite',
      '../library.sqlite',
      '%2e%2e/%2e%2e/library.sqlite',
      '%2E%2E/library.sqlite',
      '..%2flibrary.sqlite',
      '..%2Flibrary.sqlite',
      '..%5clibrary.sqlite',
      'OEBPS%5cchapter-1.xhtml',
      'OEBPS%2fchapter-1.xhtml',
      'OEBPS/chapter-1%2exhtml',
      'OEBPS/%2e/chapter-1.xhtml',
      'OEBPS/./chapter-1.xhtml',
      'OEBPS/../OEBPS/chapter-1.xhtml',
      'OEBPS//chapter-1.xhtml',
      'OEBPS/chapter-1.xhtml/',
      'OEBPS/',
      'OEBPS',
      'OEBPS%00/chapter-1.xhtml',
      'OEBPS/chapter-1.xhtml%00',
      'OEBPS/chapter-1.xhtml%',
      'OEBPS/%zz.xhtml',
      'OEBPS/%c0%af.xhtml',
      'OEBPS\\chapter-1.xhtml',
      'oebps/chapter-1.xhtml',
      'OEBPS/CHAPTER-1.xhtml',
      'book.pdf',
      'manifest.json',
      'prepared/manifest.json',
      'r/r00001',
      'original',
      'library.sqlite',
    ];
    for (const rest of refused) {
      const reply = await onContent(f, `${base}${rest}`);
      assert.equal(reply.status, 404, rest);
      assertNoDetail(reply, rest);
      assertContentHeaders(reply, f.runtime.port, rest);
    }
  });
});

test('resources: a file that is not what the table says, or is gone, is 404', async () => {
  await withContentRuntime(async (f) => {
    const id = seedEpub(f, [
      { href: 'a.xhtml', file_key: 'r00001', media_type: 'application/xhtml+xml', body: '<p>a</p>', byte_size: 99 },
      { href: 'b.xhtml', file_key: 'r00002', media_type: 'application/xhtml+xml', body: '<p>b</p>' },
    ]);
    rmSync(path.join(f.runtime.dataRoot, 'books', id, 'prepared', 'r', 'r00002'));
    const { grant } = await opened(f, id);
    assert.equal((await onContent(f, `/r/${grant}/a.xhtml`)).status, 404, 'a size that is not the recorded one');
    assert.equal((await onContent(f, `/r/${grant}/b.xhtml`)).status, 404, 'a missing file');
  });
});

test("a grant serves only its own book: another book's resources are 404, and a PDF grant serves its original only", async () => {
  await withContentRuntime(async (f) => {
    const one = await opened(f, seedEpub(f, LANTERN));
    const two = await opened(f, seedEpub(f, [{ href: 'only-here.xhtml', file_key: 'r00001', media_type: 'application/xhtml+xml', body: '<p>two</p>' }]));
    assert.equal((await onContent(f, `/r/${two.grant}/only-here.xhtml`)).status, 200);
    assert.equal((await onContent(f, `/r/${one.grant}/only-here.xhtml`)).status, 404);
    assert.equal((await onContent(f, `/r/${two.grant}/OEBPS/chapter-1.xhtml`)).status, 404);
    assert.equal((await onContent(f, `/r/${one.grant}/book.pdf`)).status, 404, 'an EPUB has no book.pdf');

    const pdf = await opened(f, seedPdf(f));
    const original = await onContent(f, `/r/${pdf.grant}/book.pdf`);
    assert.equal(original.status, 200);
    assert.equal(original.text, '%PDF-1.4 the original');
    assert.equal(original.headers['content-type'], 'application/pdf');
    assertContentHeaders(original, f.runtime.port, 'book.pdf');
    assert.equal((await onContent(f, `/r/${pdf.grant}/publication.json`)).status, 404, 'a PDF has no publication.json');
    assert.equal((await onContent(f, `/r/${pdf.grant}/anything.xhtml`)).status, 404);
  });
});

test('a grant ends when it is closed, its session is revoked or expires, its book is not ready, or it has been idle for 8 hours', async () => {
  await withContentRuntime(async (f) => {
    const id = seedEpub(f, LANTERN);
    const probe = async (grant: string): Promise<number> => (await onContent(f, `/r/${grant}/publication.json`)).status;

    // Closed by the reader: DELETE answers 204, also for an unknown or malformed grant.
    const closed = await opened(f, id);
    assert.equal(await probe(closed.grant), 200);
    const deleted = await grantRoute.DELETE(new Request(`${f.runtime.origin}/api/grants/${closed.grant}`, { method: 'DELETE' }), { params: Promise.resolve({ grant: closed.grant }) });
    assert.equal(deleted.status, 204);
    assert.equal(await probe(closed.grant), 404);
    for (const unknown of [closed.grant, 'B'.repeat(43), 'nonsense', '']) {
      assert.equal((await grantRoute.DELETE(new Request(`${f.runtime.origin}/api/grants/x`, { method: 'DELETE' }), { params: Promise.resolve({ grant: unknown }) })).status, 204, JSON.stringify(unknown));
    }

    // The session is revoked.
    const revoked = await opened(f, id);
    assert.equal(await probe(revoked.grant), 200);
    f.runtime.db.prepare('UPDATE sessions SET revoked_at = ?').run(new Date(f.clock.now).toISOString());
    assert.equal(await probe(revoked.grant), 404);
    f.runtime.db.prepare('UPDATE sessions SET revoked_at = NULL').run();

    // The session expires.
    const expiring = await opened(f, id);
    assert.equal(await probe(expiring.grant), 200);
    f.runtime.db.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
    assert.equal(await probe(expiring.grant), 404);
    f.runtime.db.prepare("UPDATE sessions SET expires_at = '2999-01-01T00:00:00.000Z'").run();

    // The book stops being ready, or is gone; coming back does not bring the grant back.
    const book = await opened(f, id);
    assert.equal(await probe(book.grant), 200);
    f.runtime.db.prepare("UPDATE books SET state = 'deleting' WHERE id = ?").run(id);
    assert.equal(await probe(book.grant), 404);
    f.runtime.db.prepare("UPDATE books SET state = 'ready' WHERE id = ?").run(id);
    assert.equal(await probe(book.grant), 404, 'a grant that failed a recheck is gone for good');
    const gone = await opened(f, id);
    f.runtime.db.prepare('DELETE FROM books WHERE id = ?').run(id);
    assert.equal(await probe(gone.grant), 404);
  });
});

test('a grant goes idle after 8 hours without a request, and each request counts as a use', async () => {
  await withContentRuntime(async (f) => {
    const id = seedEpub(f, LANTERN);
    const probe = async (grant: string): Promise<number> => (await onContent(f, `/r/${grant}/publication.json`)).status;
    const busy = await opened(f, id);
    const idle = await opened(f, id);
    f.clock.now += GRANT_IDLE_MS - 1000;
    assert.equal(await probe(busy.grant), 200, 'just inside the limit');
    f.clock.now += GRANT_IDLE_MS - 1000;
    assert.equal(await probe(busy.grant), 200, 'a use restarts the idle time');
    assert.equal(await probe(idle.grant), 404, 'the one that was not used has expired');
    f.clock.now += GRANT_IDLE_MS;
    assert.equal(await probe(busy.grant), 404);
    assert.equal(f.runtime.services.grants.size(), 0, 'expired grants are dropped as they are found');
  });
});

test('at most 32 grants live; the least recently used is dropped first', async () => {
  await withContentRuntime(async (f) => {
    const id = seedEpub(f, LANTERN);
    const probe = async (grant: string): Promise<number> => (await onContent(f, `/r/${grant}/publication.json`)).status;
    const grants: string[] = [];
    for (let i = 0; i < GRANT_MAX_LIVE; i += 1) grants.push((await opened(f, id)).grant);
    assert.equal(f.runtime.services.grants.size(), GRANT_MAX_LIVE);
    // Using the oldest makes the second oldest the least recently used.
    assert.equal(await probe(grants[0] as string), 200);
    const extra = await opened(f, id);
    assert.equal(f.runtime.services.grants.size(), GRANT_MAX_LIVE);
    assert.equal(await probe(grants[1] as string), 404, 'the least recently used was dropped');
    assert.equal(await probe(grants[0] as string), 200);
    assert.equal(await probe(extra.grant), 200);
    assert.equal(await probe(grants[2] as string), 200);
  });
});

test('splitGrantPath and resourceKey', () => {
  assert.deepEqual(splitGrantPath('/r/abc/'), { grant: 'abc', rest: '' });
  assert.deepEqual(splitGrantPath('/r/abc/x/y'), { grant: 'abc', rest: 'x/y' });
  assert.deepEqual(splitGrantPath('/r/abc'), { grant: 'abc', rest: null });
  assert.deepEqual(splitGrantPath('/r/'), { grant: '', rest: null });
  assert.equal(resourceKey('OEBPS/ch%20ap.xhtml'), 'OEBPS/ch%20ap.xhtml');
  assert.equal(resourceKey('a/%C3%A9.xhtml'), 'a/%C3%A9.xhtml');
  assert.equal(resourceKey('a/%c3%a9.xhtml'), 'a/%C3%A9.xhtml', 'segments are written again the way the worker writes them');
  assert.equal(resourceKey("a/it's.xhtml"), "a/it's.xhtml");
  assert.equal(resourceKey('a/%27.xhtml'), "a/'.xhtml", "encodeURIComponent leaves ' alone, as the worker's encoder does");
  for (const bad of ['', '/', 'a//b', 'a/', '/a', '.', '..', 'a/./b', 'a/%2e%2e/b', 'a%2fb', 'a%5Cb', 'a\\b', 'a%00b', 'a%', 'a/%zz', 'a/%ff']) assert.equal(resourceKey(bad), null, JSON.stringify(bad));
});

test('deleting a book drops its grants from memory at once, and a grant of another book is untouched (DES-0004, Risks; I21)', async () => {
  await withContentRuntime(async (f) => {
    const doomed = seedEpub(f, LANTERN);
    const kept = seedEpub(f, LANTERN);
    const probe = async (grant: string): Promise<number> => (await onContent(f, `/r/${grant}/publication.json`)).status;
    const first = await opened(f, doomed);
    const second = await opened(f, doomed);
    const other = await opened(f, kept);
    assert.equal(f.runtime.services.grants.size(), 3);
    assert.equal(await probe(first.grant), 200);

    const answer = f.runtime.services.deletions.request(doomed, { operation_id: 'delete-op-000001' });
    assert.equal(answer.kind, 'saved');
    // Dropped from memory by the delete, before any request finds them refused.
    assert.equal(f.runtime.services.grants.size(), 1, 'the two grants of the deleted book are gone from memory');
    assert.equal(await probe(first.grant), 404);
    assert.equal(await probe(second.grant), 404);
    assert.equal(await probe(other.grant), 200, 'the grant of the other book still serves');
    assert.equal((await open(f, doomed)).status, 404, 'a new open of the deleted book is refused');
    await f.runtime.services.deletions.idle();
  });
});

// T-0076: the hosted demo opens EPUB and PDF books. No grant is ever closed there, so they are capped per session, and a grant
// keeps its session alive while it is used, so a visitor is not cut off mid-book; an unused one ends with its session.
const onDemoContent = (f: Fixture, urlPath: string): Promise<Reply> => send({ port: f.runtime.port, host: DEMO.contentHost, path: urlPath, headers: EDGE });

test('demo: the gate lets the open route through with the app Origin only, and grants are capped per session', async () => {
  await withContentRuntime(async (f) => {
    const id = seedEpub(f, LANTERN);
    const pdf = seedPdf(f);
    const viaGate = (origin?: string) => send({ port: f.runtime.port, host: DEMO.appHost, method: 'POST', path: `/api/books/${id}/open`, cookie: f.cookie, origin, headers: EDGE });
    assert.equal((await viaGate('https://demo.example.test')).status, 200, 'handed to the app');
    assert.equal(f.calls.at(-1)?.url, `/api/books/${id}/open`);
    for (const origin of [undefined, 'http://demo.example.test', 'https://books.example.test']) {
      const refused = await viaGate(origin);
      assert.equal(refused.status, 403, String(origin));
      assert.equal(refused.json<ApiError>().error.code, 'origin_refused');
    }

    const first = await opened(f, pdf);
    assert.match(first.frame_url, /^https:\/\/books\.example\.test\/r\//);
    const probe = async (grant: string): Promise<number> => (await onDemoContent(f, `/r/${grant}/publication.json`)).status;
    const mine: string[] = [];
    for (let i = 0; i < DEMO_GRANT_MAX_PER_SESSION; i += 1) mine.push((await opened(f, id)).grant);
    assert.equal(f.runtime.services.grants.size(), DEMO_GRANT_MAX_PER_SESSION, "the session's oldest grant (the PDF's) was dropped");
    const other = sessionPair(await send({ port: f.runtime.port, host: DEMO.appHost, path: '/', headers: EDGE }))!;
    const theirs = await open(f, id, other);
    assert.equal(theirs.status, 200);
    const theirGrant = ((await theirs.json()) as ApiSuccess<OpenedBook>).data.grant;
    mine.push((await opened(f, id)).grant);
    assert.equal(await probe(mine[0] as string), 404, 'the oldest of this session went');
    for (const grant of mine.slice(1)) assert.equal(await probe(grant), 200);
    assert.equal(await probe(theirGrant), 200, "another session's grant is untouched");
  }, DEMO);
});

test('demo: a grant in use keeps its session alive; an unused one ends with the session', async () => {
  await withContentRuntime(async (f) => {
    const id = seedEpub(f, LANTERN);
    const reading = (await opened(f, id)).grant;
    const idle = sessionPair(await send({ port: f.runtime.port, host: DEMO.appHost, path: '/', headers: EDGE }))!;
    const idleGrant = ((await (await open(f, id, idle)).json()) as ApiSuccess<OpenedBook>).data.grant;
    const step = (DEMO_SESSION_TTL_SECONDS - 5 * 60) * 1000;
    for (let i = 0; i < 3; i += 1) {
      f.clock.now += step;
      assert.equal((await onDemoContent(f, `/r/${reading}/publication.json`)).status, 200, `still reading after ${i + 1} steps`);
    }
    assert.equal((await onDemoContent(f, `/r/${idleGrant}/publication.json`)).status, 404, 'the idle session expired, and its grant with it');
    const page = await send({ port: f.runtime.port, host: DEMO.appHost, path: '/api/books', cookie: f.cookie, headers: EDGE });
    assert.equal(page.status, 200, "the reader's session is still valid on the app host");
    f.clock.now += DEMO_SESSION_TTL_SECONDS * 1000 + 1;
    assert.equal((await onDemoContent(f, `/r/${reading}/publication.json`)).status, 404, 'unused for half an hour, it ends');
  }, DEMO);
});

// T-0077: the hosted demo is read-only, so reading changes nothing in the shared library; outside the demo, opening marks the book.
function seedTxt(f: Fixture, text: string): string {
  const id = insertBook(f, 'txt', sha(text));
  f.runtime.db.prepare('UPDATE books SET text_length = ? WHERE id = ?').run(text.length, id);
  writeFileSync(path.join(f.runtime.dataRoot, 'books', id, 'original'), text);
  writeFileSync(path.join(f.runtime.dataRoot, 'books', id, 'prepared', 'text.txt'), text);
  return id;
}
const bookRow = (f: Fixture, id: string): unknown => ({ ...(f.runtime.db.prepare('SELECT last_opened_at, reading_status, revision FROM books WHERE id = ?').get(id) as object) });

test('demo: opening an EPUB or PDF and reading a TXT book leave the book rows unchanged', async () => {
  await withContentRuntime(async (f) => {
    const ids = [seedEpub(f, LANTERN), seedPdf(f)];
    const txt = seedTxt(f, 'The tide came in quietly.');
    const before = [...ids, txt].map((id) => bookRow(f, id));
    for (const id of ids) await opened(f, id);
    const read = await f.runtime.services.reader.openText(txt);
    assert.equal(read.kind, 'text');
    assert.deepEqual([...ids, txt].map((id) => bookRow(f, id)), before);
    assert.deepEqual(before[0], { last_opened_at: null, reading_status: 'to_read', revision: (before[0] as { revision: number }).revision });
  }, DEMO);
});

test('outside the demo, opening an EPUB and reading a TXT book still mark them opened and Reading', async () => {
  await withContentRuntime(async (f) => {
    const epub = seedEpub(f, LANTERN);
    const txt = seedTxt(f, 'The tide came in quietly.');
    await opened(f, epub);
    assert.equal((await f.runtime.services.reader.openText(txt)).kind, 'text');
    for (const id of [epub, txt]) {
      const row = bookRow(f, id) as { last_opened_at: string | null; reading_status: string };
      assert.ok(row.last_opened_at !== null, `${id} has a last-opened time`);
      assert.equal(row.reading_status, 'reading');
    }
  });
});
