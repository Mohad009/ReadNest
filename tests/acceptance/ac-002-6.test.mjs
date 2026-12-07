// AC-002-6 (READ-10, ANN-04, D-029; docs/specs/DES-0002-epub-pdf-content-frame.md, Data ownership locators,
// Interfaces, invariant I12): EPUB and PDF progress saves with operation_id and expected_revision are acknowledged
// only after a durable commit and return the same locator after a runtime restart; a locator whose format,
// content_version, href or page does not match the book gets 422 invalid_locator; preferences and the per-book
// direction are saved with revisions and survive a restart.
//
// Preference values used here follow DES-0002's names: page colour Sepia -> "sepia", font Sans -> "sans", page width
// Wide -> "wide"; direction "book" | "ltr" | "rtl".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request, signIn, startRuntime } from './helpers/runtime.mjs';
import { contentGet, corpus, fixture, getBook, getProgress, importReady, openBook, operationId, saveProgress, sha256 } from './helpers/books.mjs';

/** Runs body(rt, cookie, restart) where restart() stops and starts the runtime on the same data folder. */
async function withRestartableRuntime(body) {
  let rt = await startRuntime();
  const dataDir = rt.dataDir;
  try {
    const cookie = await signIn(rt);
    await body(
      () => rt,
      cookie,
      async () => {
        await rt.stop({ keepData: true });
        rt = await startRuntime({ dataDir });
        return rt;
      },
    );
  } finally {
    await rt.stop();
  }
}

async function readingOrderHrefs(rt, cookie, bookId) {
  const open = await openBook(rt, cookie, bookId);
  const response = await contentGet(rt, `/r/${open.grant}/publication.json`);
  assert.equal(response.status, 200, response.text.slice(0, 200));
  return response.json().readingOrder.map((item) => item.href);
}

function put(rt, cookie, urlPath, body) {
  return request(rt, { method: 'PUT', path: urlPath, cookie, origin: rt.origin, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

test('AC-002-6 an EPUB position is acknowledged after commit and returns unchanged after a restart', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const bytes = fixture('epub/the-lantern-walk.epub');
    const book = await importReady(current(), cookie, 'the-lantern-walk.epub', bytes);
    const hrefs = await readingOrderHrefs(current(), cookie, book.book_id);
    assert.ok(hrefs.length >= 3, 'three chapters in the reading order');
    const locator = {
      format: 'epub',
      schema_version: 1,
      content_version: sha256(bytes),
      position: { href: hrefs[1], progression: 0.42 },
      total_progression: 0.47,
      quote: 'Every fortieth step there was a stone with a letter cut into it.',
    };
    const saved = await saveProgress(current(), cookie, book.book_id, { operationId: operationId('epub'), expectedRevision: 0, locator });
    assert.equal(saved.status, 200, saved.text.slice(0, 300));
    assert.equal(saved.json().data.revision, 1);

    await restart();
    const after = await getProgress(current(), cookie, book.book_id);
    assert.equal(after.revision, 1);
    assert.deepEqual(after.locator, locator, 'the same locator after a restart');

    const listed = await getBook(current(), cookie, book.book_id);
    assert.ok(listed.progress, 'the book reports its progress');
    assert.equal(listed.progress.total_progression, 0.47);
  });
});

test('AC-002-6 a PDF position is acknowledged after commit and returns unchanged after a restart', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const bytes = fixture('pdf/the-river-notebook.pdf');
    const book = await importReady(current(), cookie, 'the-river-notebook.pdf', bytes);
    const locator = { format: 'pdf', schema_version: 1, content_version: sha256(bytes), position: { page: 2, offset_y: 0.25 } };
    const saved = await saveProgress(current(), cookie, book.book_id, { operationId: operationId('pdf'), expectedRevision: 0, locator });
    assert.equal(saved.status, 200, saved.text.slice(0, 300));

    await restart();
    const after = await getProgress(current(), cookie, book.book_id);
    assert.deepEqual(after.locator, locator);
    const listed = await getBook(current(), cookie, book.book_id);
    assert.equal(listed.progress.page, 2);
    assert.equal(listed.progress.page_count, corpus.RIVER_PAGES);
  });
});

test('AC-002-6 a locator that does not match its book gets 422 invalid_locator and nothing is saved', async () => {
  await withRestartableRuntime(async (current, cookie) => {
    const rt = current();
    const epubBytes = fixture('epub/the-lantern-walk.epub');
    const pdfBytes = fixture('pdf/the-river-notebook.pdf');
    const epub = await importReady(rt, cookie, 'the-lantern-walk.epub', epubBytes);
    const pdf = await importReady(rt, cookie, 'the-river-notebook.pdf', pdfBytes);
    const hrefs = await readingOrderHrefs(rt, cookie, epub.book_id);
    const epubOk = { format: 'epub', schema_version: 1, content_version: sha256(epubBytes), position: { href: hrefs[0], progression: 0.1 } };
    const pdfOk = { format: 'pdf', schema_version: 1, content_version: sha256(pdfBytes), position: { page: 1, offset_y: 0 } };

    const bad = [
      [epub, { ...pdfOk, content_version: sha256(epubBytes) }, 'a PDF locator on an EPUB'],
      [epub, { format: 'txt', schema_version: 1, content_version: sha256(epubBytes), position: { text_offset: 3 } }, 'a TXT locator on an EPUB'],
      [epub, { ...epubOk, content_version: sha256(pdfBytes) }, 'another edition'],
      [epub, { ...epubOk, position: { href: 'not-in-the-book.xhtml', progression: 0.1 } }, 'an href outside the reading order'],
      [epub, { ...epubOk, position: { href: '../package.opf', progression: 0.1 } }, 'an href that escapes'],
      [epub, { ...epubOk, position: { href: hrefs[0], progression: 1.5 } }, 'a progression above 1'],
      [epub, { ...epubOk, position: { href: hrefs[0], progression: -0.1 } }, 'a progression below 0'],
      [epub, { ...epubOk, schema_version: 2 }, 'an unknown schema version'],
      [epub, { ...epubOk, quote: 'x'.repeat(201) }, 'a quote over 200 characters'],
      [epub, { ...epubOk, extra: true }, 'an unknown field'],
      [pdf, { ...pdfOk, position: { page: 0, offset_y: 0 } }, 'page 0'],
      [pdf, { ...pdfOk, position: { page: corpus.RIVER_PAGES + 1, offset_y: 0 } }, 'a page past the end'],
      [pdf, { ...pdfOk, position: { page: 1.5, offset_y: 0 } }, 'a fractional page'],
      [pdf, { ...pdfOk, position: { page: 1, offset_y: 1.2 } }, 'an offset past the page'],
      [pdf, { ...epubOk, content_version: sha256(pdfBytes) }, 'an EPUB locator on a PDF'],
    ];
    for (const [book, locator, label] of bad) {
      const response = await saveProgress(rt, cookie, book.book_id, { operationId: operationId('bad'), expectedRevision: 0, locator });
      assert.equal(response.status, 422, `${label}: ${response.status} ${response.text.slice(0, 200)}`);
      assert.equal(response.json().error.code, 'invalid_locator', label);
    }
    assert.equal((await getProgress(rt, cookie, epub.book_id)).revision, 0, 'nothing was saved for the EPUB');
    assert.equal((await getProgress(rt, cookie, pdf.book_id)).revision, 0, 'nothing was saved for the PDF');
  });
});

test('AC-002-6 reader preferences are saved with revisions, refuse a stale revision and survive a restart', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const initial = await request(current(), { path: '/api/preferences', cookie });
    assert.equal(initial.status, 200, initial.text.slice(0, 200));
    const start = initial.json().data;
    for (const key of ['revision', 'theme', 'font_size', 'font_family', 'line_height', 'page_width']) {
      assert.ok(key in start, `preferences report ${key}`);
    }
    const wanted = { theme: 'sepia', font_size: 26, font_family: 'sans', line_height: 1.8, page_width: 'wide' };
    const saved = await put(current(), cookie, '/api/preferences', { operation_id: operationId('prefs'), expected_revision: start.revision, ...wanted });
    assert.equal(saved.status, 200, saved.text.slice(0, 300));
    const revision = saved.json().data.revision;
    assert.ok(revision > start.revision, 'the revision moves on');

    const stale = await put(current(), cookie, '/api/preferences', { operation_id: operationId('prefs'), expected_revision: start.revision, ...wanted, font_size: 30 });
    assert.equal(stale.status, 409, stale.text.slice(0, 200));
    assert.equal(stale.json().error.code, 'revision_conflict');
    assert.equal(stale.json().data.current.font_size, 26, 'the conflict returns the current record');

    await restart();
    const after = (await request(current(), { path: '/api/preferences', cookie })).json().data;
    assert.equal(after.revision, revision);
    for (const [key, value] of Object.entries(wanted)) assert.equal(after[key], value, `${key} survives a restart`);
  });
});

test('AC-002-6 the per-book direction override is saved with a revision and survives a restart', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const book = await importReady(current(), cookie, 'arabic-lantern.epub', fixture('epub/arabic-lantern.epub'));
    assert.ok([null, undefined].includes((await getBook(current(), cookie, book.book_id)).direction_override), 'no override at first');
    const first = await put(current(), cookie, `/api/books/${book.book_id}/direction`, { operation_id: operationId('dir'), expected_revision: 0, direction: 'ltr' });
    assert.equal(first.status, 200, first.text.slice(0, 300));
    const revision = first.json().data.revision;

    const stale = await put(current(), cookie, `/api/books/${book.book_id}/direction`, { operation_id: operationId('dir'), expected_revision: 0, direction: 'rtl' });
    assert.equal(stale.status, 409, 'a stale revision is refused');

    await restart();
    assert.equal((await getBook(current(), cookie, book.book_id)).direction_override, 'ltr');
    const back = await put(current(), cookie, `/api/books/${book.book_id}/direction`, { operation_id: operationId('dir'), expected_revision: revision, direction: 'book' });
    assert.equal(back.status, 200, back.text.slice(0, 300));
    assert.ok([null, undefined].includes((await getBook(current(), cookie, book.book_id)).direction_override), '"book" clears the override');

    const invalid = await put(current(), cookie, `/api/books/${book.book_id}/direction`, { operation_id: operationId('dir'), expected_revision: back.json().data.revision, direction: 'diagonal' });
    assert.ok([400, 422].includes(invalid.status), `an unknown direction is refused: ${invalid.status}`);
  });
});
