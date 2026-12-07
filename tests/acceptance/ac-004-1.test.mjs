// AC-004-1 (LIB-02/05, UPL-06/09, D-029; docs/specs/DES-0004-library-organisation-and-deletion.md, Behaviour 4 and 6,
// Interfaces (PATCH /api/books/:id), invariants I23 and I25): PATCH /api/books/:id changes a book's title and author,
// puts back the source values with null, sets its reading status to To Read, Reading or Finished and marks and unmarks
// it as a favourite, each only on the revision it names and acknowledged with a new revision only after a durable
// commit; after the runtime restarts on the same data directory every change is still there; a stale revision gets 409
// revision_conflict with the current book and changes nothing; a replay with the same operation_id returns the same
// answer; a title of 0 or over 500 characters, an author over 500 or text with control characters gets 422; the original
// file's SHA-256 and the source title and author are unchanged; opening a To Read book makes it Reading, opening a
// Finished book leaves it Finished, and saving a position at the end of a book does not make it Finished.
//
// The restart kills the runtime outright straight after the last acknowledgement (as AC-001-5 does), so only what was
// committed durably can be read afterwards. A favourite may be written as a boolean or as 1 (DES-0004 gives the column
// 0 or 1 and says nothing of the JSON type); the tests send true and false and read either.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { signIn, withRuntime } from './helpers/runtime.mjs';
import { corpus, fixture, getBook, importReady, openBook, operationId, saveProgress, sha256, withDatabase } from './helpers/books.mjs';
import { expectData, sendJson, txtText, withRestartableRuntime } from './helpers/annotations.mjs';
import { errorCode, isFavourite, patchBook, patchedBook } from './helpers/organise.mjs';

const EPUB = { name: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub' };
const TXT = { name: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt' };
const LONG = { name: 'the-long-walk.txt', file: 'txt/the-long-walk.txt' };

function originalOf(rt, bookId) {
  return readFileSync(path.join(rt.dataDir, 'books', bookId, 'original'));
}

function sourceRow(rt, bookId) {
  return withDatabase(rt.dataDir, (db) => db.prepare('SELECT source_title, source_author, content_hash FROM books WHERE id = ?').get(bookId));
}

test('AC-004-1 title, author, status and favourite are changed on the revision they name, put back with null, and survive a restart', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const bytes = fixture(EPUB.file);
    const { book_id: bookId } = await importReady(current(), cookie(), EPUB.name, bytes);
    const first = await getBook(current(), cookie(), bookId);
    assert.ok(Number.isInteger(first.revision) && first.revision >= 0, `the book carries a revision (${first.revision})`);
    assert.equal(first.title, corpus.LANTERN_TITLE);
    assert.equal(first.author, corpus.LANTERN_CREATOR);
    assert.equal(first.source_title, corpus.LANTERN_TITLE, 'BookDetail names the source title');
    assert.equal(first.source_author, corpus.LANTERN_CREATOR, 'BookDetail names the source author');
    assert.equal(first.edited_title, null);
    assert.equal(first.edited_author, null);
    assert.equal(first.reading_status, 'to_read');
    assert.equal(isFavourite(first), false);
    const sourceBefore = sourceRow(current(), bookId);

    let book = first;
    const step = async (fields, what) => {
      const next = await patchedBook(current(), cookie(), bookId, book.revision, fields, what);
      assert.ok(next.revision > book.revision, `${what}: a new revision (${book.revision} then ${next.revision})`);
      book = next;
      return next;
    };

    let next = await step({ title: 'My own title' }, 'edit the title');
    assert.equal(next.title, 'My own title', 'the title is the edited one');
    assert.equal(next.edited_title, 'My own title');
    assert.equal(next.source_title, corpus.LANTERN_TITLE, 'the source title is not touched');

    next = await step({ author: 'An Edited Author' }, 'edit the author');
    assert.equal(next.author, 'An Edited Author');
    assert.equal(next.edited_author, 'An Edited Author');
    assert.equal(next.source_author, corpus.LANTERN_CREATOR, 'the source author is not touched');

    next = await step({ reading_status: 'finished' }, 'mark finished');
    assert.equal(next.reading_status, 'finished');
    next = await step({ reading_status: 'to_read' }, 'mark to read');
    assert.equal(next.reading_status, 'to_read');
    next = await step({ reading_status: 'reading' }, 'mark reading');
    assert.equal(next.reading_status, 'reading');

    next = await step({ favorite: true }, 'mark favourite');
    assert.equal(isFavourite(next), true);
    next = await step({ favorite: false }, 'unmark favourite');
    assert.equal(isFavourite(next), false);
    await step({ favorite: true }, 'mark favourite again');

    const edited = await getBook(current(), cookie(), bookId);
    assert.deepEqual(edited, book, 'the details read back are the last acknowledged answer');
    assert.equal(edited.title, 'My own title');
    assert.equal(edited.author, 'An Edited Author');
    assert.equal(edited.reading_status, 'reading');
    assert.equal(isFavourite(edited), true);

    await restart();
    const afterRestart = await getBook(current(), cookie(), bookId);
    assert.deepEqual(afterRestart, edited, 'every change, and the revision, is still there after a restart');

    // Putting back the source values: null on title and author.
    book = afterRestart;
    next = await step({ title: null }, 'put back the title');
    assert.equal(next.title, corpus.LANTERN_TITLE);
    assert.equal(next.edited_title, null);
    assert.equal(next.author, 'An Edited Author', 'putting back the title leaves the author edit');
    next = await step({ author: null }, 'put back the author');
    assert.equal(next.author, corpus.LANTERN_CREATOR);
    assert.equal(next.edited_author, null);

    await restart();
    const restored = await getBook(current(), cookie(), bookId);
    assert.deepEqual(restored, book, 'the restored values are durable too');
    assert.equal(restored.title, corpus.LANTERN_TITLE);
    assert.equal(restored.author, corpus.LANTERN_CREATOR);
    assert.equal(restored.reading_status, 'reading', 'status and favourite stay as set');
    assert.equal(isFavourite(restored), true);

    // I25 and UPL-06/09: the file and the source metadata never change.
    assert.equal(sha256(originalOf(current(), bookId)), sha256(bytes), 'the original file is byte for byte as imported');
    assert.equal(restored.content_hash, sha256(bytes));
    assert.deepEqual(sourceRow(current(), bookId), sourceBefore, 'source_title, source_author and content_hash are unchanged');
  });
});

test('AC-004-1 a change on a stale revision gets 409 revision_conflict with the current book and changes nothing', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const { book_id: bookId } = await importReady(rt, cookie, EPUB.name, fixture(EPUB.file));
    const start = await getBook(rt, cookie, bookId);
    assert.ok(Number.isInteger(start.revision), 'the book carries a revision');
    const changed = await patchedBook(rt, cookie, bookId, start.revision, { title: 'First edit' }, 'first edit');

    for (const [what, fields] of [
      ['title', { title: 'Stale title' }],
      ['author', { author: 'Stale Author' }],
      ['status', { reading_status: 'finished' }],
      ['favourite', { favorite: true }],
    ]) {
      const response = await patchBook(rt, cookie, bookId, start.revision, fields);
      assert.equal(response.status, 409, `a stale ${what} change: ${response.status} ${response.text.slice(0, 300)}`);
      assert.equal(errorCode(response), 'revision_conflict', `a stale ${what} change`);
      assert.deepEqual(response.json().data.current, changed, `a stale ${what} change returns the current book`);
    }
    assert.deepEqual(await getBook(rt, cookie, bookId), changed, 'nothing changed');
  });
});

test('AC-004-1 a replay with the same operation_id returns the same answer and applies once, after a restart too', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const { book_id: bookId } = await importReady(current(), cookie(), EPUB.name, fixture(EPUB.file));
    const start = await getBook(current(), cookie(), bookId);
    const fields = { title: 'Replayed title' };
    const opId = operationId('bk');

    const first = expectData(await patchBook(current(), cookie(), bookId, start.revision, fields, { opId }), 200, 'the change');
    const replay = expectData(await patchBook(current(), cookie(), bookId, start.revision, fields, { opId }), 200, 'the replay');
    assert.deepEqual(replay, first, 'the replay returns the same answer');
    assert.equal((await getBook(current(), cookie(), bookId)).revision, first.revision, 'applied once: the revision moved once');

    await restart();
    const later = expectData(await patchBook(current(), cookie(), bookId, start.revision, fields, { opId }), 200, 'the replay after a restart');
    assert.deepEqual(later, first, 'the operation record is durable (DES-0001)');
    assert.deepEqual(await getBook(current(), cookie(), bookId), first, 'still applied once');
  });
});

test('AC-004-1 a title of 0 or over 500 characters, an author over 500 and text with control characters get 422 and change nothing', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const { book_id: bookId } = await importReady(rt, cookie, EPUB.name, fixture(EPUB.file));
    const start = await getBook(rt, cookie, bookId);
    assert.ok(Number.isInteger(start.revision), 'the book carries a revision');

    const refused = [
      ['an empty title', { title: '' }, undefined],
      ['a title of 501 characters', { title: 'T'.repeat(501) }, undefined],
      ['an author of 501 characters', { author: 'A'.repeat(501) }, undefined],
      ['a title with a line break', { title: 'Two\nlines' }, 'invalid_text'],
      ['a title with a NUL', { title: 'Nul\u0000title' }, 'invalid_text'],
      ['an author with a carriage return', { author: 'Two\rlines' }, 'invalid_text'],
      ['an author with a bell character', { author: 'Bell\u0007author' }, 'invalid_text'],
    ];
    for (const [what, fields, code] of refused) {
      const response = await patchBook(rt, cookie, bookId, start.revision, fields);
      assert.equal(response.status, 422, `${what}: ${response.status} ${response.text.slice(0, 300)}`);
      if (code) assert.equal(errorCode(response), code, what);
    }
    assert.deepEqual(await getBook(rt, cookie, bookId), start, 'nothing was changed by the refused requests');

    // The limits themselves are allowed: 500 characters of title, 500 of author.
    const edited = await patchedBook(rt, cookie, bookId, start.revision, { title: 'T'.repeat(500), author: 'A'.repeat(500) }, 'a title and an author of 500 characters');
    assert.equal(edited.title, 'T'.repeat(500));
    assert.equal(edited.author, 'A'.repeat(500));

    // The text is plain text: markup is kept as typed, not interpreted or stripped.
    const markup = await patchedBook(rt, cookie, bookId, edited.revision, { title: '<b>Bold</b> & "quoted"' }, 'a title with markup');
    assert.equal(markup.title, '<b>Bold</b> & "quoted"');
  });
});

test('AC-004-1 opening a To Read book makes it Reading, opening a Finished book leaves it Finished, and a position at the end does not finish a book', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);

    // A TXT book: its text is its read.
    const txt = await importReady(rt, cookie, TXT.name, fixture(TXT.file));
    const unopened = await getBook(rt, cookie, txt.book_id);
    assert.equal(unopened.reading_status, 'to_read');
    assert.ok(Number.isInteger(unopened.revision), 'the book carries a revision');
    await txtText(rt, cookie, txt.book_id);
    const reading = await getBook(rt, cookie, txt.book_id);
    assert.equal(reading.reading_status, 'reading', 'opening a To Read book makes it Reading');
    assert.equal(reading.revision, unopened.revision + 1, 'the change on opening adds 1 to the revision (DES-0004, Data)');

    const finished = await patchedBook(rt, cookie, txt.book_id, reading.revision, { reading_status: 'finished' }, 'mark finished');
    await txtText(rt, cookie, txt.book_id);
    const stillFinished = await getBook(rt, cookie, txt.book_id);
    assert.equal(stillFinished.reading_status, 'finished', 'opening a Finished book leaves it Finished');
    assert.equal(stillFinished.revision, finished.revision, 'opening a Finished book changes no user-owned field, so no revision');

    // An EPUB book: its open route.
    const epub = await importReady(rt, cookie, EPUB.name, fixture(EPUB.file));
    assert.equal((await getBook(rt, cookie, epub.book_id)).reading_status, 'to_read');
    await openBook(rt, cookie, epub.book_id);
    assert.equal((await getBook(rt, cookie, epub.book_id)).reading_status, 'reading', 'opening a To Read EPUB makes it Reading');

    // Reaching the end of a book is not finishing it.
    const longBytes = fixture(LONG.file);
    const long = await importReady(rt, cookie, LONG.name, longBytes);
    const text = await txtText(rt, cookie, long.book_id);
    const progress = await saveProgress(rt, cookie, long.book_id, {
      operationId: operationId('pos'),
      expectedRevision: 0,
      locator: { format: 'txt', schema_version: 1, content_version: sha256(longBytes), position: { text_offset: text.length } },
    });
    assert.equal(progress.status, 200, `save a position at the very end: ${progress.status} ${progress.text.slice(0, 300)}`);
    const atEnd = await getBook(rt, cookie, long.book_id);
    assert.equal(atEnd.reading_status, 'reading', 'a position at the end does not make the book Finished (DES-0004 Behaviour 4)');
    const listed = await sendJson(rt, cookie, 'GET', '/api/books');
    assert.equal(listed.json().data.find((b) => b.id === long.book_id).reading_status, 'reading');
  });
});
