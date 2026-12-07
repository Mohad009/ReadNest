// AC-003-3 (LOC-05, D-031; docs/specs/DES-0003-bookmarks-notes-search.md, Interfaces (bookmark and annotation routes),
// Data ownership (tombstones, I16, I17), Failure (retry, conflict)): a bookmark rename, a highlight note edit and a
// delete sent with a stale expected_revision get 409 revision_conflict with the current record and change nothing; an
// update or delete of a deleted bookmark or highlight gets 409 record_deleted with its tombstone and does not revive
// it, after a restart too; a replayed create, update or delete returns its original answer and applies once; two
// creates with different operation_ids make two records.
//
// Two tab ids stand for two reader tabs of the same book: one changes a record, the other then writes on the revision
// it last saw. The replay rules are DES-0001's (Interfaces): a replayed operation_id with the same body gets the stored
// answer, even after the revision has moved on; the same operation_id with a different body gets 409
// operation_id_reused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signIn, withRuntime } from './helpers/runtime.mjs';
import { fixture, importReady, operationId, sha256 } from './helpers/books.mjs';
import {
  bodyTextContent,
  deleteAnnotation,
  deleteBookmark,
  epubPublication,
  epubRange,
  expectData,
  find,
  listAnnotations,
  listBookmarks,
  patchAnnotation,
  patchBookmark,
  postAnnotation,
  postBookmark,
  tabId,
  txtRange,
  txtText,
  withRestartableRuntime,
} from './helpers/annotations.mjs';

const TXT = { name: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt' };
const EPUB = { name: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub' };
const PDF = { name: 'the-river-notebook.pdf', file: 'pdf/the-river-notebook.pdf' };

/**
 * The three books, imported, each with a valid bookmark locator, and for TXT and EPUB a valid highlight range.
 * `range` is null for the PDF (I18: no highlights).
 */
async function books(rt, cookie) {
  const txtBytes = fixture(TXT.file);
  const epubBytes = fixture(EPUB.file);
  const pdfBytes = fixture(PDF.file);
  const txt = await importReady(rt, cookie, TXT.name, txtBytes);
  const epub = await importReady(rt, cookie, EPUB.name, epubBytes);
  const pdf = await importReady(rt, cookie, PDF.name, pdfBytes);

  const text = await txtText(rt, cookie, txt.book_id);
  const txtAt = find(text, 'the lamp on the breakwater went pale');

  const publication = await epubPublication(rt, cookie, epub.book_id);
  const href = publication.hrefs.find((h) => /chapter-1/.test(h));
  assert.ok(href, 'the reading order has chapter 1');
  const chapter = bodyTextContent(await publication.resource(href));
  const epubAt = find(chapter, 'Mira stopped at the first lettered stone.');

  return [
    {
      what: 'TXT',
      bookId: txt.book_id,
      locator: { format: 'txt', schema_version: 1, content_version: sha256(txtBytes), position: { text_offset: 30 } },
      range: txtRange(sha256(txtBytes), text, txtAt.start, txtAt.end),
    },
    {
      what: 'EPUB',
      bookId: epub.book_id,
      locator: { format: 'epub', schema_version: 1, content_version: sha256(epubBytes), position: { href, progression: 0.4 } },
      range: epubRange(sha256(epubBytes), href, chapter, epubAt.start, epubAt.end),
    },
    {
      what: 'PDF',
      bookId: pdf.book_id,
      locator: { format: 'pdf', schema_version: 1, content_version: sha256(pdfBytes), position: { page: 2, offset_y: 0.25 } },
      range: null,
    },
  ];
}

/** Asserts a 409 with `code`, and returns data.current. */
function expectConflict(response, code, what) {
  assert.equal(response.status, 409, `${what}: ${response.status} ${response.text.slice(0, 300)}`);
  const body = response.json();
  assert.equal(body.error?.code, code, `${what}: the error code`);
  assert.ok(body.data && body.data.current, `${what}: the answer carries data.current`);
  return body.data.current;
}

/** Asserts a tombstone as DES-0003 gives it in data.current of record_deleted: {id, deleted_at, revision}. */
function assertTombstone(current, removed, what) {
  assert.equal(current.id, removed.id, `${what}: the tombstone is the deleted record's`);
  assert.equal(current.revision, removed.revision, `${what}: the tombstone has the delete's revision`);
  assert.equal(current.deleted_at, removed.deleted_at, `${what}: the tombstone has the delete's deleted_at`);
}

test('AC-003-3 a stale bookmark rename or delete gets 409 revision_conflict with the current bookmark and changes nothing', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const tabA = tabId('taba');
    const tabB = tabId('tabb');
    for (const book of await books(rt, cookie)) {
      const made = expectData(await postBookmark(rt, cookie, book.bookId, { operation_id: operationId('bm'), tab_id: tabA, locator: book.locator, label: 'First label' }), 201, `${book.what}: create`);

      // Tab B renames it; tab A has not seen that.
      const theirs = expectData(
        await patchBookmark(rt, cookie, made.id, { operation_id: operationId('bm'), expected_revision: made.revision, tab_id: tabB, label: 'Renamed in tab B' }),
        200,
        `${book.what}: tab B renames`,
      );
      assert.ok(theirs.revision > made.revision);
      const listed = await listBookmarks(rt, cookie, book.bookId);

      const rename = await patchBookmark(rt, cookie, made.id, { operation_id: operationId('bm'), expected_revision: made.revision, tab_id: tabA, label: 'Renamed in tab A' });
      const current = expectConflict(rename, 'revision_conflict', `${book.what}: tab A renames on the old revision`);
      assert.deepEqual(current, theirs, `${book.what}: the conflict carries the current bookmark, tab B's`);
      assert.equal(current.updated_in, tabB, `${book.what}: the current version says it was changed in tab B`);

      const remove = await deleteBookmark(rt, cookie, made.id, { operation_id: operationId('bm'), expected_revision: made.revision, tab_id: tabA });
      assert.deepEqual(expectConflict(remove, 'revision_conflict', `${book.what}: tab A deletes on the old revision`), theirs, `${book.what}: the stale delete gets the current bookmark`);

      assert.deepEqual(await listBookmarks(rt, cookie, book.bookId), listed, `${book.what}: neither stale request changed anything`);

      // Keep this tab's version: the same change sent again on the current revision applies.
      const mine = expectData(
        await patchBookmark(rt, cookie, made.id, { operation_id: operationId('bm'), expected_revision: current.revision, tab_id: tabA, label: 'Renamed in tab A' }),
        200,
        `${book.what}: tab A renames on the current revision`,
      );
      assert.equal(mine.label, 'Renamed in tab A');
      assert.ok(mine.revision > theirs.revision);
    }
  });
});

test('AC-003-3 a stale highlight note edit, colour change or delete gets 409 revision_conflict with the current highlight and changes nothing', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const tabA = tabId('taba');
    const tabB = tabId('tabb');
    for (const book of (await books(rt, cookie)).filter((b) => b.range)) {
      const made = expectData(
        await postAnnotation(rt, cookie, book.bookId, { operation_id: operationId('hl'), tab_id: tabA, range: book.range, color: 'yellow', note: 'A first note.' }),
        201,
        `${book.what}: create`,
      );

      const theirs = expectData(
        await patchAnnotation(rt, cookie, made.id, { operation_id: operationId('hl'), expected_revision: made.revision, tab_id: tabB, note: 'The note as tab B wrote it.' }),
        200,
        `${book.what}: tab B edits the note`,
      );
      assert.ok(theirs.revision > made.revision);
      const listed = await listAnnotations(rt, cookie, book.bookId);

      const stale = [
        [patchAnnotation, { note: 'The note as tab A wrote it.' }, 'a note edit'],
        [patchAnnotation, { color: 'blue' }, 'a colour change'],
        [patchAnnotation, { color: 'green', note: 'Both at once.' }, 'a colour and note change'],
        [deleteAnnotation, {}, 'a delete'],
      ];
      for (const [send, change, what] of stale) {
        const response = await send(rt, cookie, made.id, { operation_id: operationId('hl'), expected_revision: made.revision, tab_id: tabA, ...change });
        const current = expectConflict(response, 'revision_conflict', `${book.what}: ${what} on the old revision`);
        assert.deepEqual(current, theirs, `${book.what}: ${what} gets the current highlight, tab B's`);
        assert.equal(current.updated_in, tabB);
      }
      assert.deepEqual(await listAnnotations(rt, cookie, book.bookId), listed, `${book.what}: no stale request changed anything`);

      // Keep both (D-031): this tab's note becomes a new highlight on the same range; the other version stays.
      const both = expectData(
        await postAnnotation(rt, cookie, book.bookId, { operation_id: operationId('hl'), tab_id: tabA, range: book.range, color: 'yellow', note: 'The note as tab A wrote it.' }),
        201,
        `${book.what}: keep both`,
      );
      const after = await listAnnotations(rt, cookie, book.bookId);
      assert.deepEqual(after.map((a) => a.note).sort(), ['The note as tab A wrote it.', 'The note as tab B wrote it.'], `${book.what}: both versions are kept`);
      assert.ok(after.some((a) => a.id === both.id) && after.some((a) => a.id === made.id));
    }
  });
});

test('AC-003-3 an update or delete of a deleted bookmark or highlight gets 409 record_deleted and does not revive it, after a restart too', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const tabA = tabId('taba');
    const tabB = tabId('tabb');
    const deleted = [];
    for (const book of await books(current(), cookie())) {
      // [kind, create body, create, update change, update, remove, list]
      const kinds = [
        ['bookmark', { locator: book.locator, label: 'A label' }, postBookmark, { label: 'A stale rename' }, patchBookmark, deleteBookmark, listBookmarks],
      ];
      if (book.range) kinds.push(['highlight', { range: book.range, color: 'green', note: 'A note.' }, postAnnotation, { note: 'A stale note edit' }, patchAnnotation, deleteAnnotation, listAnnotations]);
      for (const [kind, fields, create, change, update, remove, list] of kinds) {
        const what = `${book.what} ${kind}`;
        const createBody = { operation_id: operationId('mk'), tab_id: tabA, ...fields };
        const made = expectData(await create(current(), cookie(), book.bookId, createBody), 201, `${what}: create`);
        const removed = expectData(await remove(current(), cookie(), made.id, { operation_id: operationId('rm'), expected_revision: made.revision, tab_id: tabB }), 200, `${what}: tab B deletes`);
        assert.equal(removed.id, made.id);
        assert.ok(removed.revision > made.revision);
        assert.ok(!Number.isNaN(Date.parse(removed.deleted_at)), `${what}: the delete reports deleted_at`);
        deleted.push({ book, what, made, removed, createBody, create, change, update, remove, list });
      }
    }

    const tryRevive = async (phase) => {
      for (const { book, what, made, removed, createBody, create, change, update, remove, list } of deleted) {
        // A stale tab writes on the revision it saw, and a tab that somehow learnt the tombstone's revision tries too.
        for (const revision of [made.revision, removed.revision]) {
          const edit = await update(current(), cookie(), made.id, { operation_id: operationId('up'), expected_revision: revision, tab_id: tabA, ...change });
          assertTombstone(expectConflict(edit, 'record_deleted', `${what} (${phase}): an update on revision ${revision}`), removed, `${what} (${phase})`);
          const again = await remove(current(), cookie(), made.id, { operation_id: operationId('rm'), expected_revision: revision, tab_id: tabA });
          assertTombstone(expectConflict(again, 'record_deleted', `${what} (${phase}): a delete on revision ${revision}`), removed, `${what} (${phase})`);
        }
        // The create, replayed after the delete, returns its original answer and does not bring the record back.
        const replay = expectData(await create(current(), cookie(), book.bookId, createBody), 200, `${what} (${phase}): the replayed create`);
        assert.deepEqual(replay, made, `${what} (${phase}): the replay returns the original answer`);
        assert.deepEqual(await list(current(), cookie(), book.bookId), [], `${what} (${phase}): the deleted record stays deleted`);
      }
    };
    await tryRevive('before a restart');
    await restart();
    await tryRevive('after a restart');
  });
});

test('AC-003-3 a replayed bookmark or highlight create, update or delete returns its original answer and applies once', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const tab = tabId();
    const sent = [];
    for (const book of await books(current(), cookie())) {
      const kinds = [['bookmark', { locator: book.locator, label: 'Label 1' }, { label: 'Label 2' }, { label: 'Label 3' }, postBookmark, patchBookmark, deleteBookmark, listBookmarks]];
      if (book.range) kinds.push(['highlight', { range: book.range, color: 'yellow', note: 'Note 1' }, { note: 'Note 2' }, { color: 'blue', note: 'Note 3' }, postAnnotation, patchAnnotation, deleteAnnotation, listAnnotations]);
      for (const [kind, fields, first, second, create, update, remove, list] of kinds) {
        const what = `${book.what} ${kind}`;
        const createBody = { operation_id: operationId('mk'), tab_id: tab, ...fields };
        const made = expectData(await create(current(), cookie(), book.bookId, createBody), 201, `${what}: create`);
        assert.deepEqual(expectData(await create(current(), cookie(), book.bookId, createBody), 200, `${what}: the replayed create`), made, `${what}: the replayed create returns the original answer`);
        assert.equal((await list(current(), cookie(), book.bookId)).length, 1, `${what}: one record, not two`);

        const updateBody = { operation_id: operationId('up'), expected_revision: made.revision, tab_id: tab, ...first };
        const updated = expectData(await update(current(), cookie(), made.id, updateBody), 200, `${what}: update`);
        assert.deepEqual(expectData(await update(current(), cookie(), made.id, updateBody), 200, `${what}: the replayed update`), updated, `${what}: the replayed update returns the original answer`);
        assert.equal((await list(current(), cookie(), book.bookId))[0].revision, updated.revision, `${what}: the replayed update applied once`);

        // The same operation_id with a different body is refused, and changes nothing.
        const reused = await update(current(), cookie(), made.id, { ...updateBody, ...second });
        assert.equal(reused.status, 409, `${what}: a reused operation_id with another body: ${reused.status} ${reused.text.slice(0, 200)}`);
        assert.equal(reused.json().error?.code, 'operation_id_reused');

        // A later change moves the revision on; the earlier update, replayed, still gets its own answer and undoes nothing.
        const later = expectData(await update(current(), cookie(), made.id, { operation_id: operationId('up'), expected_revision: updated.revision, tab_id: tab, ...second }), 200, `${what}: a later update`);
        assert.deepEqual(expectData(await update(current(), cookie(), made.id, updateBody), 200, `${what}: the earlier update replayed after a later one`), updated, `${what}: the stored answer`);
        assert.deepEqual(await list(current(), cookie(), book.bookId), [later], `${what}: the later change stands`);

        const deleteBody = { operation_id: operationId('rm'), expected_revision: later.revision, tab_id: tab };
        const removed = expectData(await remove(current(), cookie(), made.id, deleteBody), 200, `${what}: delete`);
        assert.deepEqual(expectData(await remove(current(), cookie(), made.id, deleteBody), 200, `${what}: the replayed delete`), removed, `${what}: the replayed delete returns the original answer, not record_deleted`);
        assert.deepEqual(await list(current(), cookie(), book.bookId), [], `${what}: deleted once`);
        sent.push({ book, what, createBody, made, updateBody, updated, deleteBody, removed, create, update, remove, list });
      }
    }

    // The operation records are durable: a retry that arrives after a restart gets the same answers.
    await restart();
    for (const { book, what, createBody, made, updateBody, updated, deleteBody, removed, create, update, remove, list } of sent) {
      assert.deepEqual(expectData(await create(current(), cookie(), book.bookId, createBody), 200, `${what}: the create replayed after a restart`), made);
      assert.deepEqual(expectData(await update(current(), cookie(), made.id, updateBody), 200, `${what}: the update replayed after a restart`), updated);
      assert.deepEqual(expectData(await remove(current(), cookie(), made.id, deleteBody), 200, `${what}: the delete replayed after a restart`), removed);
      assert.deepEqual(await list(current(), cookie(), book.bookId), [], `${what}: still deleted after the replays`);
    }
  });
});

test('AC-003-3 two creates with different operation_ids make two bookmarks or two highlights', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const tab = tabId();
    for (const book of await books(rt, cookie)) {
      const kinds = [['bookmark', { locator: book.locator, label: 'The same label' }, postBookmark, listBookmarks]];
      if (book.range) kinds.push(['highlight', { range: book.range, color: 'yellow', note: 'The same note.' }, postAnnotation, listAnnotations]);
      for (const [kind, fields, create, list] of kinds) {
        const what = `${book.what} ${kind}`;
        const one = expectData(await create(rt, cookie, book.bookId, { operation_id: operationId('one'), tab_id: tab, ...fields }), 201, `${what}: the first create`);
        const two = expectData(await create(rt, cookie, book.bookId, { operation_id: operationId('two'), tab_id: tab, ...fields }), 201, `${what}: the second create`);
        assert.notEqual(one.id, two.id, `${what}: two operation_ids make two records`);
        const listed = await list(rt, cookie, book.bookId);
        assert.deepEqual(listed.map((r) => r.id).sort(), [one.id, two.id].sort(), `${what}: both are listed`);
      }
    }
  });
});
