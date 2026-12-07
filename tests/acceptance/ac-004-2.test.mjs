// AC-004-2 (LIB-04; docs/specs/DES-0004-library-organisation-and-deletion.md, Behaviour 5, Interfaces (collection
// routes), invariant I23): a collection can be created, listed with its book count, renamed on its revision and
// deleted; a second collection whose name differs only in case gets 409 name_taken; a book can be added to two
// collections and removed from one, and adding or removing it again succeeds and changes nothing; deleting a collection
// leaves every book, its status and its other collections as they were; a stale revision gets 409 revision_conflict;
// the 201st collection gets 422 limit_reached; after a restart the collections and their members are the same.
//
// The restart kills the runtime outright straight after the last acknowledgement (as AC-001-5 does).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signIn, withRuntime } from './helpers/runtime.mjs';
import { fixture, getBook, importReady } from './helpers/books.mjs';
import { withRestartableRuntime } from './helpers/annotations.mjs';
import {
  changedMembership,
  collectionList,
  createCollection,
  createdCollection,
  errorCode,
  patchedBook,
  removeCollection,
  renameCollection,
} from './helpers/organise.mjs';

const TXT = { name: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt' };
const EPUB = { name: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub' };

const byId = (list, id) => list.find((c) => c.id === id);

test('AC-004-2 a collection is created, listed with its book count by name, renamed on its revision and deleted', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    assert.deepEqual(await collectionList(rt, cookie), [], 'no collections at first');
    const txt = await importReady(rt, cookie, TXT.name, fixture(TXT.file));

    const zebra = await createdCollection(rt, cookie, 'Zebra shelf');
    const apple = await createdCollection(rt, cookie, 'Apple shelf');
    for (const made of [zebra, apple]) {
      assert.equal(typeof made.id, 'string');
      assert.ok(Number.isInteger(made.revision), `the collection carries a revision (${made.revision})`);
      assert.equal(made.book_count, 0, 'a new collection is empty');
    }
    assert.notEqual(zebra.id, apple.id);
    await changedMembership(rt, cookie, apple.id, txt.book_id, true, 'add a book');

    const listed = await collectionList(rt, cookie);
    assert.deepEqual(listed.map((c) => c.name), ['Apple shelf', 'Zebra shelf'], 'listed by name');
    assert.equal(byId(listed, apple.id).book_count, 1, 'the book count counts the member');
    assert.equal(byId(listed, zebra.id).book_count, 0);

    // Rename on the revision it names.
    // (The revision is read afresh: DES-0004 does not say whether a membership change moves a collection's revision.)
    const zebraNow = byId(listed, zebra.id);
    const response = await renameCollection(rt, cookie, zebra.id, zebraNow.revision, 'Aardvark shelf');
    assert.equal(response.status, 200, `rename: ${response.status} ${response.text.slice(0, 300)}`);
    const renamed = response.json().data;
    assert.equal(renamed.id, zebra.id);
    assert.equal(renamed.name, 'Aardvark shelf');
    assert.ok(renamed.revision > zebraNow.revision, `a rename gets a new revision (${zebraNow.revision} then ${renamed.revision})`);
    assert.deepEqual((await collectionList(rt, cookie)).map((c) => c.name), ['Aardvark shelf', 'Apple shelf'], 'listed by its new name');

    // The name is free again once it is not in use.
    const reused = await createCollection(rt, cookie, 'Zebra shelf');
    assert.equal(reused.status, 201, `the old name can be used again: ${reused.status} ${reused.text.slice(0, 300)}`);

    // A name is 1 to 100 characters after trimming, and plain text.
    const padded = await createdCollection(rt, cookie, '  Padded name  ');
    assert.equal(padded.name, 'Padded name', 'the name is trimmed');
    for (const [what, name] of [['an empty name', ''], ['a name of spaces', '   '], ['a name of 101 characters', 'N'.repeat(101)], ['a name with a line break', 'Two\nlines']]) {
      const refused = await createCollection(rt, cookie, name);
      assert.equal(refused.status, 422, `${what}: ${refused.status} ${refused.text.slice(0, 300)}`);
    }
    assert.equal((await createdCollection(rt, cookie, 'N'.repeat(100))).name, 'N'.repeat(100), 'a name of 100 characters is kept');
    const markup = await createdCollection(rt, cookie, '<i>Not markup</i>');
    assert.equal(markup.name, '<i>Not markup</i>', 'a name is plain text, kept as typed');

    // Delete on the revision it names.
    const appleNow = byId(await collectionList(rt, cookie), apple.id);
    const gone = await removeCollection(rt, cookie, apple.id, appleNow.revision);
    assert.equal(gone.status, 200, `delete: ${gone.status} ${gone.text.slice(0, 300)}`);
    assert.deepEqual(gone.json().data, { id: apple.id });
    assert.equal(byId(await collectionList(rt, cookie), apple.id), undefined, 'the deleted collection is no longer listed');
    assert.equal((await getBook(rt, cookie, txt.book_id)).id, txt.book_id, 'its book is still in the library');
  });
});

test('AC-004-2 a second collection whose name differs only in case gets 409 name_taken', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const first = await createdCollection(rt, cookie, 'Holiday reads');
    for (const name of ['HOLIDAY READS', 'holiday reads', ' Holiday Reads ']) {
      const response = await createCollection(rt, cookie, name);
      assert.equal(response.status, 409, `"${name}": ${response.status} ${response.text.slice(0, 300)}`);
      assert.equal(errorCode(response), 'name_taken', `"${name}"`);
    }
    const other = await createdCollection(rt, cookie, 'Winter reads');
    const clash = await renameCollection(rt, cookie, other.id, other.revision, 'HOLIDAY reads');
    assert.equal(clash.status, 409, `a rename to a taken name: ${clash.status} ${clash.text.slice(0, 300)}`);
    assert.equal(errorCode(clash), 'name_taken', 'a rename to a taken name');
    assert.deepEqual((await collectionList(rt, cookie)).map((c) => c.name), ['Holiday reads', 'Winter reads'], 'no second collection was made and nothing was renamed');
    assert.equal(byId(await collectionList(rt, cookie), first.id).revision, first.revision);
  });
});

test('AC-004-2 a stale revision on a rename or a delete gets 409 revision_conflict and changes nothing', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const made = await createdCollection(rt, cookie, 'Original name');
    const renameResponse = await renameCollection(rt, cookie, made.id, made.revision, 'Second name');
    assert.equal(renameResponse.status, 200, `rename: ${renameResponse.status} ${renameResponse.text.slice(0, 300)}`);
    const renamed = renameResponse.json().data;

    const staleRename = await renameCollection(rt, cookie, made.id, made.revision, 'Third name');
    assert.equal(staleRename.status, 409, `a stale rename: ${staleRename.status} ${staleRename.text.slice(0, 300)}`);
    assert.equal(errorCode(staleRename), 'revision_conflict');
    const staleDelete = await removeCollection(rt, cookie, made.id, made.revision);
    assert.equal(staleDelete.status, 409, `a stale delete: ${staleDelete.status} ${staleDelete.text.slice(0, 300)}`);
    assert.equal(errorCode(staleDelete), 'revision_conflict');

    assert.deepEqual(await collectionList(rt, cookie), [{ id: made.id, name: 'Second name', revision: renamed.revision, book_count: 0 }], 'the collection is as the first rename left it');
  });
});

test('AC-004-2 a book is added to two collections and removed from one, repeats change nothing, and deleting a collection leaves the books as they were', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const txt = await importReady(rt, cookie, TXT.name, fixture(TXT.file));
    const epub = await importReady(rt, cookie, EPUB.name, fixture(EPUB.file));
    const reread = await createdCollection(rt, cookie, 'To reread');
    const gifts = await createdCollection(rt, cookie, 'Gift ideas');

    await changedMembership(rt, cookie, reread.id, txt.book_id, true, 'add the TXT book to the first collection');
    await changedMembership(rt, cookie, gifts.id, txt.book_id, true, 'add the TXT book to the second collection');
    await changedMembership(rt, cookie, reread.id, epub.book_id, true, 'add the EPUB book to the first collection');
    let listed = await collectionList(rt, cookie);
    assert.equal(byId(listed, reread.id).book_count, 2);
    assert.equal(byId(listed, gifts.id).book_count, 1);
    assert.deepEqual([...(await getBook(rt, cookie, txt.book_id)).collection_ids].sort(), [reread.id, gifts.id].sort(), 'a book can be in several collections');

    // Adding again, and removing a non-member, succeed and change nothing.
    await changedMembership(rt, cookie, reread.id, txt.book_id, true, 'add a member again');
    await changedMembership(rt, cookie, gifts.id, epub.book_id, false, 'remove a non-member');
    listed = await collectionList(rt, cookie);
    assert.equal(byId(listed, reread.id).book_count, 2, 'adding again changed no count');
    assert.equal(byId(listed, gifts.id).book_count, 1, 'removing a non-member changed no count');

    // Remove from one of the two; the other stays.
    await changedMembership(rt, cookie, reread.id, txt.book_id, false, 'remove the TXT book from the first collection');
    await changedMembership(rt, cookie, reread.id, txt.book_id, false, 'remove it again');
    assert.deepEqual((await getBook(rt, cookie, txt.book_id)).collection_ids, [gifts.id], 'still in the other collection');
    listed = await collectionList(rt, cookie);
    assert.equal(byId(listed, reread.id).book_count, 1);
    assert.equal(byId(listed, gifts.id).book_count, 1);

    // Put the TXT book back into the first, give both books a status and a mark, then delete the first collection.
    await changedMembership(rt, cookie, reread.id, txt.book_id, true, 'add it back');
    const txtBook = await getBook(rt, cookie, txt.book_id);
    await patchedBook(rt, cookie, txt.book_id, txtBook.revision, { reading_status: 'finished' }, 'finish the TXT book');
    const epubBook = await getBook(rt, cookie, epub.book_id);
    await patchedBook(rt, cookie, epub.book_id, epubBook.revision, { favorite: true }, 'favourite the EPUB book');
    const txtBefore = await getBook(rt, cookie, txt.book_id);
    const epubBefore = await getBook(rt, cookie, epub.book_id);

    const current = byId(await collectionList(rt, cookie), reread.id);
    const gone = await removeCollection(rt, cookie, reread.id, current.revision);
    assert.equal(gone.status, 200, `delete: ${gone.status} ${gone.text.slice(0, 300)}`);

    const txtAfter = await getBook(rt, cookie, txt.book_id);
    const epubAfter = await getBook(rt, cookie, epub.book_id);
    assert.deepEqual(txtAfter, { ...txtBefore, collection_ids: [gifts.id] }, 'the TXT book is as it was apart from the collection that is gone: status, title and revision included');
    assert.deepEqual(epubAfter, { ...epubBefore, collection_ids: [] }, 'the EPUB book is as it was apart from the collection that is gone');
    assert.equal(txtAfter.reading_status, 'finished', 'its status is kept');
    assert.deepEqual((await collectionList(rt, cookie)).map((c) => [c.id, c.book_count]), [[gifts.id, 1]], 'the other collection keeps its member');
  });
});

test('AC-004-2 the 201st collection gets 422 limit_reached', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    for (let n = 1; n <= 200; n++) {
      const response = await createCollection(rt, cookie, `Shelf ${String(n).padStart(3, '0')}`);
      assert.equal(response.status, 201, `collection ${n}: ${response.status} ${response.text.slice(0, 300)}`);
    }
    const over = await createCollection(rt, cookie, 'One too many');
    assert.equal(over.status, 422, `the 201st: ${over.status} ${over.text.slice(0, 300)}`);
    assert.equal(errorCode(over), 'limit_reached');
    assert.equal((await collectionList(rt, cookie)).length, 200, 'still 200 collections');

    // Deleting one makes room for one.
    const first = (await collectionList(rt, cookie))[0];
    assert.equal((await removeCollection(rt, cookie, first.id, first.revision)).status, 200);
    assert.equal((await createCollection(rt, cookie, 'One too many')).status, 201, 'a place is free again');
  });
});

test('AC-004-2 after a restart the collections and their members are the same', async () => {
  await withRestartableRuntime(async (current, cookie, restart) => {
    const txt = await importReady(current(), cookie(), TXT.name, fixture(TXT.file));
    const epub = await importReady(current(), cookie(), EPUB.name, fixture(EPUB.file));
    const reread = await createdCollection(current(), cookie(), 'To reread');
    const gifts = await createdCollection(current(), cookie(), 'Gift ideas');
    const doomed = await createdCollection(current(), cookie(), 'Short lived');
    await changedMembership(current(), cookie(), reread.id, txt.book_id, true, 'add');
    await changedMembership(current(), cookie(), reread.id, epub.book_id, true, 'add');
    await changedMembership(current(), cookie(), gifts.id, txt.book_id, true, 'add');
    await changedMembership(current(), cookie(), gifts.id, epub.book_id, true, 'add');
    await changedMembership(current(), cookie(), gifts.id, epub.book_id, false, 'remove');
    const now = await collectionList(current(), cookie());
    const renamed = await renameCollection(current(), cookie(), gifts.id, byId(now, gifts.id).revision, 'Presents');
    assert.equal(renamed.status, 200, `rename: ${renamed.status} ${renamed.text.slice(0, 300)}`);
    assert.equal((await removeCollection(current(), cookie(), doomed.id, byId(now, doomed.id).revision)).status, 200);

    const before = await collectionList(current(), cookie());
    const txtBefore = await getBook(current(), cookie(), txt.book_id);
    const epubBefore = await getBook(current(), cookie(), epub.book_id);
    assert.deepEqual(before.map((c) => [c.name, c.book_count]), [['Presents', 1], ['To reread', 2]]);

    await restart();
    assert.deepEqual(await collectionList(current(), cookie()), before, 'the same collections, revisions and counts after a restart');
    assert.deepEqual(await getBook(current(), cookie(), txt.book_id), txtBefore, 'the same memberships on the TXT book');
    assert.deepEqual(await getBook(current(), cookie(), epub.book_id), epubBefore, 'the same memberships on the EPUB book');
  });
});
