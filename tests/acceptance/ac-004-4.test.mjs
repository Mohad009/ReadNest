// AC-004-4 (LIB-06, D-025, D-029; docs/specs/DES-0004-library-organisation-and-deletion.md, Behaviour 7-9, Business
// rules, Data (deletion lifecycle), invariants I3, I21 and I24, Interfaces (DELETE /api/books/:id, GET /api/deletions,
// retry)): DELETE /api/books/:id answers 202 and, in the same transaction, removes the book from every list, view and
// collection count; its read grants, opened before the delete, answer 404 at once, as do its text, cover, progress,
// bookmarks, annotations and details; once cleanup finishes its folder, resources, reading state, bookmarks and
// highlights (tombstones included) and memberships are gone, and its collections remain; a runtime stopped after the
// delete and before cleanup finishes resumes it at the next start without the book ever reappearing; a file held open
// during cleanup leaves the deletion failed with cleanup_failed in GET /api/deletions, and Retry or the next start
// completes it; a replayed delete gets the same answer; deleting a book whose import is not finished gets 409
// book_busy; importing the same file again makes a new book with no bookmarks, highlights or position.
//
// Test code only. A cleanup that a test must hold back is held back with a file kept open by another process (a
// PowerShell child with a read handle that shares reads only, so Windows refuses to delete or rename the file: the
// sharing violation of a document open in another program). A cleanup interrupted by stopping the runtime is the
// runtime killed outright, as AC-001-5 does, while such a file is held, so the cleanup cannot have finished. Both need
// Windows; the tests that need them are skipped elsewhere. No product hook is needed.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { request, signIn, startRuntime, waitFor, withRuntime } from './helpers/runtime.mjs';
import {
  awaitSettled,
  contentGet,
  corpus,
  fixture,
  getBook,
  importAccepted,
  importFile,
  importReady,
  importStatus,
  listBooks,
  openBook,
  operationId,
  saveProgress,
  sha256,
  withDatabase,
} from './helpers/books.mjs';
import {
  deleteAnnotation,
  deleteBookmark,
  expectData,
  find,
  listAnnotations,
  listBookmarks,
  patchAnnotation,
  patchBookmark,
  postAnnotation,
  postBookmark,
  sendJson,
  tabId,
  txtRange,
  txtText,
} from './helpers/annotations.mjs';
import { changedMembership, collectionList, createdCollection, errorCode, patchedBook } from './helpers/organise.mjs';
import { CAN_HOLD, awaitCleaned, awaitFailed, bookFolder, deleteBook, deletedBook, deletionRows, deletions, heldFileOf, holdOpen, retryDeletion, rowsLeft } from './helpers/deletion.mjs';
import { listedIds } from './helpers/library.mjs';

const TXT = { name: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt' };
const LONG = { name: 'the-long-walk.txt', file: 'txt/the-long-walk.txt' };
const EPUB = { name: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub' };
const NEEDS_WINDOWS = CAN_HOLD ? false : 'holding a file open (a sharing violation) needs Windows';

/**
 * A library for the delete tests: a TXT book with a position, a live and a deleted bookmark and highlight, a favourite
 * mark; an EPUB book with its prepared resources and cover; a TXT book that is not deleted; and a collection of all three.
 */
async function seed(rt, cookie) {
  const txtBytes = fixture(TXT.file);
  const txt = (await importReady(rt, cookie, TXT.name, txtBytes)).book_id;
  const epub = (await importReady(rt, cookie, EPUB.name, fixture(EPUB.file))).book_id;
  const longBytes = fixture(LONG.file);
  const keep = (await importReady(rt, cookie, LONG.name, longBytes)).book_id;
  const text = await txtText(rt, cookie, txt);
  const tab = tabId();
  const locator = { format: 'txt', schema_version: 1, content_version: sha256(txtBytes), position: { text_offset: 40 } };

  const saved = await saveProgress(rt, cookie, txt, { operationId: operationId('pos'), expectedRevision: 0, locator });
  assert.equal(saved.status, 200, `setup: save a position: ${saved.status} ${saved.text.slice(0, 200)}`);
  const bookmark = (offset, label) => postBookmark(rt, cookie, txt, { operation_id: operationId('bm'), tab_id: tab, locator: { ...locator, position: { text_offset: offset } }, label });
  const liveBookmark = expectData(await bookmark(10, 'Kept'), 201, 'setup: bookmark');
  const goneBookmark = expectData(await bookmark(20, 'Removed'), 201, 'setup: bookmark to remove');
  expectData(await deleteBookmark(rt, cookie, goneBookmark.id, { operation_id: operationId('bm'), expected_revision: goneBookmark.revision, tab_id: tab }), 200, 'setup: remove the bookmark (a tombstone)');
  const span = (phrase) => find(text, phrase);
  const range = (phrase) => txtRange(sha256(txtBytes), text, span(phrase).start, span(phrase).end);
  const highlight = (phrase) => postAnnotation(rt, cookie, txt, { operation_id: operationId('hl'), tab_id: tab, range: range(phrase), color: 'yellow', note: 'a note' });
  const liveHighlight = expectData(await highlight('the tide went out'), 201, 'setup: highlight');
  const goneHighlight = expectData(await highlight('wet sand'), 201, 'setup: highlight to remove');
  expectData(await deleteAnnotation(rt, cookie, goneHighlight.id, { operation_id: operationId('hl'), expected_revision: goneHighlight.revision, tab_id: tab }), 200, 'setup: remove the highlight (a tombstone)');
  const keepLocator = { format: 'txt', schema_version: 1, content_version: sha256(longBytes), position: { text_offset: 30 } };
  expectData(await postBookmark(rt, cookie, keep, { operation_id: operationId('bm'), tab_id: tab, locator: keepLocator, label: 'Of the book that stays' }), 201, 'setup: bookmark of the book that stays');

  const favourite = await getBook(rt, cookie, txt);
  await patchedBook(rt, cookie, txt, favourite.revision, { favorite: true }, 'setup: favourite the book');
  const shelf = await createdCollection(rt, cookie, 'Shelf');
  for (const id of [txt, epub, keep]) await changedMembership(rt, cookie, shelf.id, id, true, 'setup: add to the shelf');

  // The EPUB's read grant and a resource under it, opened before anything is deleted.
  const open = await openBook(rt, cookie, epub);
  const grantBase = `/r/${open.grant}/`;
  const publication = await contentGet(rt, `${grantBase}publication.json`);
  assert.equal(publication.status, 200, 'setup: the grant serves publication.json');
  const firstHref = publication.json().readingOrder[0].href;
  const resourcePath = new URL(firstHref, `http://localhost:${rt.port}${grantBase}publication.json`).pathname;
  assert.equal((await contentGet(rt, resourcePath)).status, 200, 'setup: the grant serves a chapter');
  const cover = await request(rt, { path: `/api/books/${epub}/cover`, cookie });
  assert.equal(cover.status, 200, 'setup: the EPUB has a cover');

  return { txt, epub, keep, shelf, text, locator, liveBookmark, goneBookmark, liveHighlight, goneHighlight, grantBase, resourcePath, tab };
}

const notFound = (response, what) => {
  assert.equal(response.status, 404, `${what}: ${response.status} ${response.text.slice(0, 200)}`);
  assert.equal(errorCode(response), 'not_found', `${what}: the code`);
};

/** Everything that reaches a deleted book answers as if it had never existed (I21). */
async function assertGone(rt, cookie, seeded, ids, what) {
  const get = (path) => request(rt, { path, cookie });
  for (const id of ids) {
    notFound(await get(`/api/books/${id}`), `${what}: GET the book`);
    notFound(await sendJson(rt, cookie, 'PATCH', `/api/books/${id}`, { operation_id: operationId('bk'), expected_revision: 0, favorite: true }), `${what}: PATCH the book`);
    notFound(await sendJson(rt, cookie, 'DELETE', `/api/books/${id}`, { operation_id: operationId('del') }), `${what}: a new DELETE of the book`);
  }
  if (ids.includes(seeded.txt)) {
    const id = seeded.txt;
    notFound(await get(`/api/books/${id}/text`), `${what}: the text`);
    notFound(await get(`/api/books/${id}/progress`), `${what}: the progress`);
    notFound(await get(`/api/books/${id}/bookmarks`), `${what}: the bookmarks`);
    notFound(await get(`/api/books/${id}/annotations`), `${what}: the annotations`);
    const put = await saveProgress(rt, cookie, id, { operationId: operationId('pos'), expectedRevision: 1, locator: seeded.locator });
    notFound(put, `${what}: saving a position`);
    notFound(await postBookmark(rt, cookie, id, { operation_id: operationId('bm'), tab_id: seeded.tab, locator: seeded.locator, label: 'New' }), `${what}: a new bookmark`);
    notFound(await patchBookmark(rt, cookie, seeded.liveBookmark.id, { operation_id: operationId('bm'), expected_revision: seeded.liveBookmark.revision, tab_id: seeded.tab, label: 'Renamed' }), `${what}: renaming a bookmark`);
    notFound(await deleteBookmark(rt, cookie, seeded.liveBookmark.id, { operation_id: operationId('bm'), expected_revision: seeded.liveBookmark.revision, tab_id: seeded.tab }), `${what}: deleting a bookmark`);
    notFound(await patchAnnotation(rt, cookie, seeded.liveHighlight.id, { operation_id: operationId('hl'), expected_revision: seeded.liveHighlight.revision, tab_id: seeded.tab, color: 'blue' }), `${what}: recolouring a highlight`);
    notFound(await deleteAnnotation(rt, cookie, seeded.liveHighlight.id, { operation_id: operationId('hl'), expected_revision: seeded.liveHighlight.revision, tab_id: seeded.tab }), `${what}: deleting a highlight`);
  }
  if (ids.includes(seeded.epub)) {
    const id = seeded.epub;
    notFound(await get(`/api/books/${id}/cover`), `${what}: the cover`);
    notFound(await request(rt, { method: 'POST', path: `/api/books/${id}/open`, cookie, origin: rt.origin }), `${what}: opening the book`);
    notFound(await contentGet(rt, `${seeded.grantBase}publication.json`), `${what}: publication.json under a grant opened before`);
    notFound(await contentGet(rt, seeded.resourcePath), `${what}: a chapter under a grant opened before`);
  }
}

/** The library as the reader sees it: no list, view or collection count has the deleted books (I22). */
async function assertHidden(rt, cookie, seeded, ids, what) {
  const views = [{}, { view: 'continue' }, { view: 'favorites' }, { collection: seeded.shelf.id }, { sort: 'title' }, { sort: 'last_opened' }];
  for (const params of views) {
    const listed = await listedIds(rt, cookie, params, `${what}: ${JSON.stringify(params)}`);
    for (const id of ids) assert.ok(!listed.includes(id), `${what}: ${JSON.stringify(params)} still lists ${id}`);
  }
  const kept = (await listedIds(rt, cookie, { collection: seeded.shelf.id }, `${what}: the shelf`)).sort();
  assert.deepEqual(kept, [seeded.txt, seeded.epub, seeded.keep].filter((id) => !ids.includes(id)).sort(), `${what}: the shelf holds the books that were not deleted`);
  const shelf = (await collectionList(rt, cookie)).find((c) => c.id === seeded.shelf.id);
  assert.ok(shelf, `${what}: the collection remains`);
  assert.equal(shelf.book_count, kept.length, `${what}: the collection counts only the books that remain`);
}

test('AC-004-4 DELETE answers 202 and the book disappears at once from every list, view and count, and everything that reaches it answers 404', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const seeded = await seed(rt, cookie);
    const doomed = [seeded.txt, seeded.epub];
    // While another program keeps each original open, the cleanup cannot finish: the books stay in the `deleting` state
    // for the whole test, so what is checked below is the transaction that hides them, not a cleanup that was quick.
    const holds = CAN_HOLD ? [await holdOpen(heldFileOf(rt, seeded.txt)), await holdOpen(heldFileOf(rt, seeded.epub))] : [];
    try {
      for (const id of doomed) await deletedBook(rt, cookie, id, `delete ${id}`);
      await assertGone(rt, cookie, seeded, doomed, 'right after the delete');
      await assertHidden(rt, cookie, seeded, doomed, 'right after the delete');
      assert.equal((await getBook(rt, cookie, seeded.keep)).id, seeded.keep, 'the book that was not deleted is untouched');
      assert.equal((await listBooks(rt, cookie)).length, 1);

      const pending = await deletions(rt, cookie);
      // Only a held file keeps both deletions in progress until this is read; off Windows (no hold) the cleanup may already be
      // done, so there the list may hold fewer of them, never another book.
      if (CAN_HOLD) assert.deepEqual(pending.map((entry) => entry.book_id).sort(), [...doomed].sort(), 'GET /api/deletions lists the two deletions');
      else for (const entry of pending) assert.ok(doomed.includes(entry.book_id), `GET /api/deletions lists only the deleted books (${entry.book_id})`);
      for (const entry of pending) {
        assert.ok(['pending', 'failed'].includes(entry.state), `a deletion in progress is pending or failed (${entry.state})`);
        assert.equal(typeof entry.title, 'string');
      }
      if (CAN_HOLD) {
        for (const id of doomed) {
          const rows = deletionRows(rt, id);
          assert.equal(rows.book?.state, 'deleting', 'the book row is in the deleting state, with its deletion record from the same transaction (I21, I24)');
          assert.ok(rows.record, 'a deletion record exists for the deleting book (I24)');
        }
      }
    } finally {
      for (const hold of holds) await hold.release();
    }
  });
});

test('AC-004-4 once cleanup finishes the folder, resources, reading state, bookmarks, highlights with their tombstones and memberships are gone, and the collections remain', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const seeded = await seed(rt, cookie);
    const before = { txt: rowsLeft(rt, seeded.txt), epub: rowsLeft(rt, seeded.epub) };
    assert.equal(before.txt.reading_state, 1, 'setup: a saved position');
    assert.equal(before.txt.bookmarks, 2, 'setup: a live and a deleted bookmark');
    assert.equal(before.txt.annotations, 2, 'setup: a live and a deleted highlight');
    assert.equal(before.txt.collection_books, 1, 'setup: a membership');
    assert.ok(before.epub.book_resources > 0, 'setup: prepared resources');
    assert.ok(existsSync(bookFolder(rt, seeded.txt)) && existsSync(bookFolder(rt, seeded.epub)), 'setup: the folders exist');
    assert.equal(withDatabase(rt.dataDir, (db) => db.prepare('SELECT count(*) AS n FROM bookmarks WHERE book_id = ? AND deleted_at IS NOT NULL').get(seeded.txt).n), 1, 'setup: one bookmark is a tombstone');
    assert.equal(withDatabase(rt.dataDir, (db) => db.prepare('SELECT count(*) AS n FROM annotations WHERE book_id = ? AND deleted_at IS NOT NULL').get(seeded.txt).n), 1, 'setup: one highlight is a tombstone');

    for (const id of [seeded.txt, seeded.epub]) await deletedBook(rt, cookie, id);
    for (const id of [seeded.txt, seeded.epub]) await awaitCleaned(rt, cookie, id, 'after the delete');

    assert.deepEqual(await deletions(rt, cookie), [], 'GET /api/deletions lists nothing once the cleanup is done');
    assert.ok(!existsSync(bookFolder(rt, seeded.txt)) && !existsSync(bookFolder(rt, seeded.epub)), 'the folders are gone');
    assert.ok(existsSync(bookFolder(rt, seeded.keep)), 'the folder of the book that stays is not touched');
    await assertGone(rt, cookie, seeded, [seeded.txt, seeded.epub], 'after the cleanup');
    await assertHidden(rt, cookie, seeded, [seeded.txt, seeded.epub], 'after the cleanup');

    // The collection remains, with the book that stays; the book that stays keeps its own records.
    const collections = await collectionList(rt, cookie);
    assert.deepEqual(collections.map((c) => [c.id, c.name, c.book_count]), [[seeded.shelf.id, 'Shelf', 1]], 'the collection remains');
    assert.equal((await listBookmarks(rt, cookie, seeded.keep)).length, 1, 'the bookmark of the book that stays');
    assert.ok((await txtText(rt, cookie, seeded.keep)).length > 0, 'the book that stays is still readable');
    assert.deepEqual(rowsLeft(rt, seeded.keep).books, 1);
  });
});

test('AC-004-4 a replayed delete gets the same answer, before and after the cleanup, and a new delete of the book gets 404', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const book = (await importReady(rt, cookie, TXT.name, fixture(TXT.file))).book_id;
    await importReady(rt, cookie, LONG.name, fixture(LONG.file));
    const opId = operationId('del');
    const first = await deleteBook(rt, cookie, book, { opId });
    assert.equal(first.status, 202, `${first.status} ${first.text.slice(0, 200)}`);
    const replay = await deleteBook(rt, cookie, book, { opId });
    assert.equal(replay.status, 202, 'the replay is acknowledged the same way');
    assert.deepEqual(replay.json().data, first.json().data, 'the replay carries the same answer');
    await awaitCleaned(rt, cookie, book, 'after the delete');
    const late = await deleteBook(rt, cookie, book, { opId });
    assert.equal(late.status, 202, `a replay after the cleanup: ${late.status} ${late.text.slice(0, 200)}`);
    assert.deepEqual(late.json().data, first.json().data, 'the same answer after the cleanup');
    notFound(await deleteBook(rt, cookie, book), 'a delete with a new operation_id of a book that is gone');
    assert.equal((await listBooks(rt, cookie)).length, 1, 'the other book is untouched');
  });
});

test('AC-004-4 deleting a book whose import is not finished gets 409 book_busy and the import carries on', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const running = await importAccepted(rt, cookie, 'long-lantern-walk.epub', corpus.heavyEpub(6000, 11));
    await waitFor(async () => (await importStatus(rt, cookie, running.import_id)).state === 'processing', { what: 'the heavy import to be processing', intervalMs: 10, timeoutMs: 60_000 });
    const queued = await importAccepted(rt, cookie, 'the-lantern-walk.epub', fixture(EPUB.file));
    assert.notEqual((await importStatus(rt, cookie, queued.import_id)).state, 'ready', 'setup: the second import waits for the first');

    for (const [what, accepted] of [['a running import', running], ['a queued import', queued]]) {
      const response = await deleteBook(rt, cookie, accepted.book_id);
      assert.equal(response.status, 409, `${what}: ${response.status} ${response.text.slice(0, 300)}`);
      assert.equal(errorCode(response), 'book_busy', what);
    }
    assert.deepEqual(await deletions(rt, cookie), [], 'a refused delete leaves no deletion behind');
    for (const accepted of [running, queued]) {
      const state = (await importStatus(rt, cookie, accepted.import_id)).state;
      assert.ok(['queued', 'importing', 'validating', 'processing', 'ready'].includes(state), `the import was not disturbed (${state})`);
    }
    // The way to remove it stays the import's own: cancel it, then it is no book at all.
    const cancel = await sendJson(rt, cookie, 'POST', `/api/imports/${running.import_id}/cancel`);
    assert.equal(cancel.status, 200, `cancel: ${cancel.status} ${cancel.text.slice(0, 200)}`);
  });
});

test('AC-004-4 importing the same file again makes a new book with no bookmarks, highlights or position', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const seeded = await seed(rt, cookie);
    const bytes = fixture(TXT.file);
    // The old book is kept in the deleting state by a held file: its content hash must not stop the new import (I3).
    const hold = CAN_HOLD ? await holdOpen(heldFileOf(rt, seeded.txt)) : null;
    try {
      await deletedBook(rt, cookie, seeded.txt);
      const again = await importFile(rt, cookie, TXT.name, bytes);
      assert.equal(again.status, 202, `the same file again: ${again.status} ${again.text.slice(0, 300)}`);
      const accepted = again.json().data;
      assert.notEqual(accepted.book_id, seeded.txt, 'a new book, not the old one');
      assert.equal((await awaitSettled(rt, cookie, accepted.import_id)).state, 'ready');
      const fresh = await getBook(rt, cookie, accepted.book_id);
      assert.equal(fresh.reading_status, 'to_read', 'a new book has not been read');
      assert.ok(fresh.favorite === false || fresh.favorite === 0, 'a new book is not a favourite');
      assert.equal(fresh.progress, null, 'a new book has no position');
      assert.deepEqual(await listBookmarks(rt, cookie, accepted.book_id), [], 'no bookmarks');
      assert.deepEqual(await listAnnotations(rt, cookie, accepted.book_id), [], 'no highlights');
      const position = await request(rt, { path: `/api/books/${accepted.book_id}/progress`, cookie });
      assert.equal(position.status, 200);
      assert.equal(position.json().data.revision, 0, 'no saved position');
      assert.equal(position.json().data.locator ?? null, null, 'no saved locator');
      assert.deepEqual(fresh.collection_ids ?? [], [], 'in no collection');
      if (hold) await hold.release();
      await awaitCleaned(rt, cookie, seeded.txt, 'the old book');
      // Its cleanup did not touch the new book.
      assert.ok(existsSync(bookFolder(rt, accepted.book_id)), 'the new book keeps its folder');
      assert.equal((await txtText(rt, cookie, accepted.book_id)).length, seeded.text.length, 'the new book reads');
      assert.ok((await listedIds(rt, cookie, {}, 'the library')).includes(accepted.book_id));
    } finally {
      await hold?.release();
    }
  });
});

test('AC-004-4 a runtime stopped after the delete and before cleanup finishes resumes it at the next start, and the book never reappears', { skip: NEEDS_WINDOWS }, async () => {
  let rt = await startRuntime();
  const dataDir = rt.dataDir;
  let hold;
  try {
    let cookie = await signIn(rt);
    const seeded = await seed(rt, cookie);
    const doomed = [seeded.txt, seeded.epub];
    const holds = [await holdOpen(heldFileOf(rt, seeded.txt)), await holdOpen(heldFileOf(rt, seeded.epub))];
    hold = { release: async () => Promise.all(holds.map((h) => h.release())) };
    for (const id of doomed) await deletedBook(rt, cookie, id);
    // Stopped straight after the acknowledgement, with the cleanup unable to finish.
    await rt.stop({ keepData: true });
    for (const id of doomed) {
      const rows = deletionRows(rt, id);
      assert.equal(rows.book?.state, 'deleting', 'the book was hidden durably, in the same commit as its deletion record');
      assert.ok(rows.record, 'a deletion record survives the stop (I24)');
      assert.ok(existsSync(bookFolder(rt, id)), 'the files were not all removed');
      // With a file held, the cleanup may have failed before the stop. Put the record back to what a crash straight after
      // the acknowledgement leaves (pending, no error), so the next start resumes a pending record and not only a failed one.
      withDatabase(dataDir, (db) => db.prepare("UPDATE deletion_records SET state = 'pending', error_code = NULL WHERE book_id = ?").run(id), { readOnly: false });
      assert.equal(deletionRows(rt, id).record?.state, 'pending', 'the deletion record is pending at the stop (a crash before the cleanup ran)');
      assert.equal(deletionRows(rt, id).record?.error_code, null, 'a pending record carries no error');
    }
    await hold.release();

    rt = await startRuntime({ dataDir });
    cookie = await signIn(rt);
    // Never back, at the first look or any look after.
    await assertHidden(rt, cookie, seeded, doomed, 'right after the restart');
    await assertGone(rt, cookie, seeded, doomed, 'right after the restart');
    for (const id of doomed) await awaitCleaned(rt, cookie, id, 'resumed at the start');
    await assertHidden(rt, cookie, seeded, doomed, 'after the resumed cleanup');
    assert.deepEqual(await deletions(rt, cookie), []);
    assert.ok(existsSync(bookFolder(rt, seeded.keep)), 'the book that stays keeps its folder');
    assert.deepEqual((await collectionList(rt, cookie)).map((c) => [c.name, c.book_count]), [['Shelf', 1]], 'the collection remains');
  } finally {
    await hold?.release();
    await rt.stop();
  }
});

test('AC-004-4 a file held open during cleanup leaves the deletion failed with cleanup_failed, hidden, and Retry completes it', { skip: NEEDS_WINDOWS }, async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const seeded = await seed(rt, cookie);
    const book = seeded.txt;
    const title = (await getBook(rt, cookie, book)).title;
    const hold = await holdOpen(heldFileOf(rt, book));
    try {
      await deletedBook(rt, cookie, book);
      const failed = await awaitFailed(rt, cookie, book, 'a held file');
      assert.equal(failed.error_code, 'cleanup_failed');
      assert.equal(failed.title, title, 'the entry names the book');
      assert.ok(failed.attempts >= 1, `it counts the attempt (${failed.attempts})`);
      assert.equal(deletionRows(rt, book).book?.state, 'deleting', 'the book stays hidden, not restored');
      assert.equal(deletionRows(rt, book).record?.error_code, 'cleanup_failed');
      assert.ok(existsSync(bookFolder(rt, book)), 'the held file keeps its folder');
      await assertGone(rt, cookie, seeded, [book], 'while the deletion has failed');
      await assertHidden(rt, cookie, seeded, [book], 'while the deletion has failed');

      // Retry while the file is still held: accepted, tried, failed again with one more attempt.
      const again = await retryDeletion(rt, cookie, book);
      assert.equal(again.status, 202, `retry: ${again.status} ${again.text.slice(0, 300)}`);
      const second = await awaitFailed(rt, cookie, book, 'a retry with the file still held', { after: failed.attempts });
      assert.equal(second.error_code, 'cleanup_failed');
      assert.ok(second.attempts > failed.attempts, `the retry is counted (${failed.attempts} then ${second.attempts})`);

      // Let go of the file and retry: the cleanup completes.
      await hold.release();
      const last = await retryDeletion(rt, cookie, book);
      assert.equal(last.status, 202, `retry after the file is let go: ${last.status} ${last.text.slice(0, 300)}`);
      await awaitCleaned(rt, cookie, book, 'after Retry');
      assert.deepEqual(await deletions(rt, cookie), [], 'nothing left to retry');
      await assertHidden(rt, cookie, seeded, [book], 'after Retry');
    } finally {
      await hold.release();
    }
  });
});

test('AC-004-4 a deletion that failed on a held file is completed by the next start', { skip: NEEDS_WINDOWS }, async () => {
  let rt = await startRuntime();
  const dataDir = rt.dataDir;
  let hold;
  try {
    let cookie = await signIn(rt);
    const seeded = await seed(rt, cookie);
    const book = seeded.epub;
    hold = await holdOpen(heldFileOf(rt, book));
    await deletedBook(rt, cookie, book);
    const failed = await awaitFailed(rt, cookie, book, 'a held file');
    assert.equal(failed.error_code, 'cleanup_failed');
    await rt.stop({ keepData: true });
    assert.equal(deletionRows(rt, book).record?.state, 'failed', 'the failure is recorded durably');
    await hold.release();

    rt = await startRuntime({ dataDir });
    cookie = await signIn(rt);
    await assertHidden(rt, cookie, seeded, [book], 'right after the restart');
    await assertGone(rt, cookie, seeded, [book], 'right after the restart');
    await awaitCleaned(rt, cookie, book, 'completed by the start');
    assert.deepEqual(await deletions(rt, cookie), [], 'nothing left to retry');
    assert.ok(existsSync(bookFolder(rt, seeded.txt)) && existsSync(bookFolder(rt, seeded.keep)), 'the other books keep their folders');
    assert.equal((await getBook(rt, cookie, seeded.txt)).id, seeded.txt, 'the other books are untouched');
  } finally {
    await hold?.release();
    await rt.stop();
  }
});
