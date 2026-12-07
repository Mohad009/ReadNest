// AC-002-5 (D-029, LOC-04; docs/specs/DES-0002-epub-pdf-content-frame.md, Two hosts on one port rules 1-6 and 8,
// invariants I10 and I11): book content is served only on the content host (localhost:<port>) under a read grant from
// POST /api/books/:id/open; the content host refuses /api, pages, launch and control routes and sends no cookie; the
// app host never serves /r/; a grant serves only its own book's resources and refuses traversal and unknown paths;
// responses carry the stated CSP and nosniff headers; a deleted grant, a revoked session or a book that is no longer
// ready gets 404 on the next request.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readRuntimeFile, request, signIn, withRuntime } from './helpers/runtime.mjs';
import { contentGet, contentHost, fixture, importReady, openBook, withDatabase } from './helpers/books.mjs';

function grantBase(open, rt) {
  const url = new URL(open.frame_url);
  assert.equal(url.origin, `http://localhost:${rt.port}`, 'the frame URL is on the content origin');
  assert.equal(url.pathname, `/r/${open.grant}/`, 'the frame document lives at /r/<grant>/');
  return `/r/${open.grant}/`;
}

/** DES-0002 rule 6, exactly: the same directives with the same sources, nothing added. */
function expectedCsp(port) {
  return new Map([
    ['default-src', "'none'"],
    ['script-src', "'self' 'unsafe-inline' blob:"],
    ['style-src', "'self' 'unsafe-inline' blob:"],
    ['img-src', "'self' blob: data:"],
    ['font-src', "'self' blob: data:"],
    ['media-src', "'self' blob:"],
    ['connect-src', "'self'"],
    ['frame-src', "'self' blob:"],
    ['worker-src', "'self' blob:"],
    ['form-action', "'none'"],
    ['base-uri', "'none'"],
    ['frame-ancestors', `http://127.0.0.1:${port}`],
  ]);
}

function assertContentHeaders(response, rt, what) {
  const csp = String(response.headers['content-security-policy'] ?? '');
  const actual = new Map(
    csp
      .split(';')
      .map((part) => part.trim().split(/\s+/))
      .filter((words) => words[0])
      .map(([name, ...sources]) => [name.toLowerCase(), sources.join(' ')]),
  );
  assert.deepEqual(actual, expectedCsp(rt.port), `${what}: the CSP is exactly DES-0002 rule 6 (got: ${csp})`);
  assert.equal(response.headers['x-content-type-options'], 'nosniff', `${what}: nosniff`);
  assert.equal(response.headers['referrer-policy'], 'no-referrer', `${what}: no-referrer`);
  assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin', `${what}: CORP same-origin`);
  assert.match(String(response.headers['cache-control']), /no-store/, `${what}: no-store`);
  assert.equal(response.headers['set-cookie'], undefined, `${what}: the content host sets no cookie`);
  assert.equal(response.headers['access-control-allow-origin'], undefined, `${what}: no CORS grant`);
}

async function readyEpub(rt, cookie, name = 'the-lantern-walk.epub', file = 'epub/the-lantern-walk.epub') {
  return importReady(rt, cookie, name, fixture(file));
}

/** The publication manifest under a grant, and the absolute paths of its reading-order resources. */
async function publication(rt, base) {
  const response = await contentGet(rt, `${base}publication.json`);
  assert.equal(response.status, 200, `publication.json: ${response.status} ${response.text.slice(0, 200)}`);
  const manifest = response.json();
  assert.ok(Array.isArray(manifest.readingOrder) && manifest.readingOrder.length > 0, 'the manifest has a reading order');
  const resolve = (href) => new URL(href, `http://localhost:${rt.port}${base}publication.json`).pathname;
  return { manifest, response, readingOrder: manifest.readingOrder.map((item) => resolve(item.href)), resolve };
}

test('AC-002-5 the content host refuses everything outside /r/<grant>/ and static build assets, and sets no cookie', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const control = readRuntimeFile(rt.dataDir);
    const cases = [
      { method: 'GET', path: '/' },
      { method: 'GET', path: '/api/books', cookie },
      { method: 'POST', path: '/api/imports', cookie, origin: `http://localhost:${rt.port}` },
      { method: 'GET', path: `/launch/${rt.launchToken}` },
      { method: 'POST', path: '/__control/launch-link', headers: { 'X-Readnest-Control': control.control_secret } },
      { method: 'GET', path: '/books/anything' },
    ];
    for (const c of cases) {
      const response = await request(rt, { host: contentHost(rt), ...c });
      assert.equal(response.status, 403, `${c.method} ${c.path} on the content host: ${response.status}`);
      assert.equal(response.headers['set-cookie'], undefined, `${c.path}: no cookie`);
      if (c.path.startsWith('/api')) assert.equal(response.json().error.code, 'host_refused');
    }
  });
});

test('AC-002-5 a read grant serves the frame and its own book on the content host with the stated headers, never on the app host', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const book = await readyEpub(rt, cookie);
    const open = await openBook(rt, cookie, book.book_id);
    assert.equal(open.format, 'epub');
    assert.match(open.grant, /^[A-Za-z0-9_-]{43}$/, 'the grant is 32 random bytes, base64url');
    assert.ok(Array.isArray(open.capabilities), 'the open response lists the adapter capabilities');
    const base = grantBase(open, rt);

    const frame = await contentGet(rt, base);
    assert.equal(frame.status, 200, `the frame document: ${frame.text.slice(0, 200)}`);
    assert.match(String(frame.headers['content-type']), /^text\/html/);
    assertContentHeaders(frame, rt, 'the frame document');
    assert.equal(frame.text.includes(cookie.split('=')[1]), false, 'the session secret never appears in the frame');

    const { response, readingOrder } = await publication(rt, base);
    assertContentHeaders(response, rt, 'publication.json');
    for (const resourcePath of readingOrder) {
      const resource = await contentGet(rt, resourcePath);
      assert.equal(resource.status, 200, `${resourcePath}: ${resource.status}`);
      assertContentHeaders(resource, rt, resourcePath);
    }

    // The app host never serves /r/, not even with a valid session.
    const onApp = await request(rt, { path: `${base}publication.json`, cookie });
    assert.notEqual(onApp.status, 200, 'the app host does not serve grant paths');
    assert.doesNotMatch(onApp.text, /readingOrder/);
  });
});

test('AC-002-5 a PDF grant serves the original as book.pdf', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const book = await importReady(rt, cookie, 'the-river-notebook.pdf', fixture('pdf/the-river-notebook.pdf'));
    const open = await openBook(rt, cookie, book.book_id);
    assert.equal(open.format, 'pdf');
    const pdf = await contentGet(rt, `${grantBase(open, rt)}book.pdf`);
    assert.equal(pdf.status, 200);
    assert.match(String(pdf.headers['content-type']), /^application\/pdf/);
    assertContentHeaders(pdf, rt, 'book.pdf');
  });
});

test("AC-002-5 a grant serves only its own book's resources and refuses traversal, encoded escapes and unknown paths", async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const lantern = await readyEpub(rt, cookie);
    const arabic = await readyEpub(rt, cookie, 'arabic-lantern.epub', 'epub/arabic-lantern.epub');
    const lanternBase = grantBase(await openBook(rt, cookie, lantern.book_id), rt);
    const arabicBase = grantBase(await openBook(rt, cookie, arabic.book_id), rt);

    // The Lantern Walk has an image The Arabic book lacks; asking for it under the Arabic grant finds nothing.
    const lanternPub = await publication(rt, lanternBase);
    const resources = [...(lanternPub.manifest.resources ?? []), ...lanternPub.manifest.readingOrder];
    const stone = resources.find((item) => /stone\.png$/.test(item.href));
    assert.ok(stone, 'the Lantern Walk manifest lists its stone image');
    const stonePath = lanternPub.resolve(stone.href);
    assert.equal((await contentGet(rt, stonePath)).status, 200, 'its own grant serves it');
    const crossed = stonePath.replace(lanternBase, arabicBase);
    assert.equal((await contentGet(rt, crossed)).status, 404, 'another book\'s grant does not');

    const refused = [
      `${arabicBase}../../library.sqlite`,
      `${arabicBase}%2e%2e/%2e%2e/library.sqlite`,
      `${arabicBase}..%2f..%2flibrary.sqlite`,
      `${arabicBase}..%5c..%5clibrary.sqlite`,
      `${arabicBase}OEBPS%00.xhtml`,
      `${arabicBase}./publication.json`,
      `${arabicBase}no-such-file.xhtml`,
      `${arabicBase}book.pdf`,
      '/r/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/publication.json',
      '/r/not-a-grant/publication.json',
      '/r/', // no grant at all: rule 4, the grant does not exist
    ];
    for (const urlPath of refused) {
      const response = await contentGet(rt, urlPath);
      assert.equal(response.status, 404, `${urlPath}: ${response.status} (DES-0002 rules 4-5: 404 with no detail)`);
      assert.doesNotMatch(response.text, /SQLite format|readingOrder/, `${urlPath}: nothing leaks`);
    }
  });
});

test('AC-002-5 a deleted grant, a revoked session or a book that is no longer ready gets 404 on the next request', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const book = await readyEpub(rt, cookie);

    // 1. The reader closes its grant.
    const first = await openBook(rt, cookie, book.book_id);
    const firstBase = grantBase(first, rt);
    assert.equal((await contentGet(rt, `${firstBase}publication.json`)).status, 200);
    const closed = await request(rt, { method: 'DELETE', path: `/api/grants/${first.grant}`, cookie, origin: rt.origin });
    assert.equal(closed.status, 204, closed.text.slice(0, 200));
    assert.equal((await contentGet(rt, `${firstBase}publication.json`)).status, 404, 'a deleted grant serves nothing');
    const again = await request(rt, { method: 'DELETE', path: `/api/grants/${first.grant}`, cookie, origin: rt.origin });
    assert.equal(again.status, 204, 'deleting an unknown grant is still 204');

    // 2. The book stops being ready (as deletion will make it): its open grant dies at once.
    const second = await openBook(rt, cookie, book.book_id);
    const secondBase = grantBase(second, rt);
    assert.equal((await contentGet(rt, `${secondBase}publication.json`)).status, 200);
    withDatabase(rt.dataDir, (db) => db.prepare("UPDATE books SET state = 'deleting' WHERE id = ?").run(book.book_id), { readOnly: false });
    assert.equal((await contentGet(rt, `${secondBase}publication.json`)).status, 404, 'a book no longer ready is not served');
    withDatabase(rt.dataDir, (db) => db.prepare("UPDATE books SET state = 'ready' WHERE id = ?").run(book.book_id), { readOnly: false });

    // 3. The session behind the grant is revoked.
    const third = await openBook(rt, cookie, book.book_id);
    const thirdBase = grantBase(third, rt);
    assert.equal((await contentGet(rt, `${thirdBase}publication.json`)).status, 200);
    withDatabase(rt.dataDir, (db) => db.prepare('UPDATE sessions SET revoked_at = ?').run(new Date().toISOString()), { readOnly: false });
    assert.equal((await contentGet(rt, `${thirdBase}publication.json`)).status, 404, 'a revoked session ends its grants');
  });
});

test('AC-002-5 opening a book needs the app session and Origin like any state-changing request', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const book = await readyEpub(rt, cookie);
    const noOrigin = await request(rt, { method: 'POST', path: `/api/books/${book.book_id}/open`, cookie });
    assert.equal(noOrigin.status, 403);
    const noSession = await request(rt, { method: 'POST', path: `/api/books/${book.book_id}/open`, origin: rt.origin });
    assert.equal(noSession.status, 401);
    const contentOrigin = await request(rt, { method: 'POST', path: `/api/books/${book.book_id}/open`, cookie, origin: `http://localhost:${rt.port}` });
    assert.equal(contentOrigin.status, 403, 'the content origin cannot open books');
  });
});
