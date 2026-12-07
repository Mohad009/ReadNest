// AC-005-9 (LOC-08; docs/TESTING.md, release gate row "Migrations": "the documented rollback (previous tag + copy) works"). The
// steps README.md gives under "Going back to an earlier release" are followed on a library an update has changed: a library made
// by this release is rewound to what an M-0004 library is to it (helpers/migrations.mjs), this release starts and updates it
// (copying it first), a highlight is added with the "newer" release, and Readnest is stopped. Then, as README.md says, the
// database files are removed and the newest migration copy is put in place of library.sqlite. The library is then exactly what it
// was before the update (the version, the schema and every row the earlier release reads), whole, and the book file unchanged;
// starting this release again updates it again and shows the book. As README.md's step 5 says, a book added with the newer release
// is not in the library (its folder goes at the next start), and a book deleted with it is listed again but does not open or
// download (409 content_mismatch): its file went with the delete.
//
// A browser journey in Chrome and Edge covers the gate rows "Session recovery" and "Local persistence" together: with a book, a
// highlight, a collection, a reading position and changed settings saved, the browser's cache, cookies and site storage for both
// Readnest origins are cleared; the app then asks for a new link, `npm run open` gives one to the same running runtime (no
// restart), and everything is there.
//
// The rest of TESTING.md's local gate is the suite as a whole; docs/LOCAL-GATE.md maps each gate row to its tests and records the
// runs.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fixture, getProgress, importReady, listBooks, operationId, sha256, withDatabase as withLibrary } from './helpers/books.mjs';
import { assertRefused, getBytes } from './helpers/exports.mjs';
import { expectData, find, listAnnotations, postAnnotation, sendJson, tabId, txtRange, txtText } from './helpers/annotations.mjs';
import { BEFORE_MIGRATION_8, copies, copiesDir, dump, libraryFile, rewind, withDatabase } from './helpers/migrations.mjs';
import { REPO_ROOT, removeDir, runOpen, signIn, startRuntime, waitFor } from './helpers/runtime.mjs';
import { CHANNELS, DESKTOP, readerUrl, withBrowserRuntime } from './helpers/browser.mjs';
import { awaitTxtText, scrollTxt } from './helpers/reader.mjs';
import { changedMembership, collectionList, createdCollection } from './helpers/organise.mjs';
import { awaitShelf, preferences } from './helpers/library-ui.mjs';

const TIDE = 'txt/the-quiet-tide.txt';

/** The commands of the README's "Going back to an earlier release" section, from its code blocks. */
function goingBackCommands() {
  const readme = readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const start = readme.indexOf('\n## Going back to an earlier release\n');
  assert.ok(start >= 0, 'README.md has the section "Going back to an earlier release"');
  const end = readme.indexOf('\n## ', start + 1);
  const section = readme.slice(start, end < 0 ? undefined : end);
  return [...section.matchAll(/```\n([\s\S]*?)```/g)].flatMap((m) => m[1].split('\n').map((line) => line.trim()).filter(Boolean));
}

test('AC-005-9 the README\'s steps for going back to an earlier release give back the library as it was before the update', async () => {
  // The steps README.md gives, with Readnest stopped: the database's side files removed, then the newest copy over library.sqlite.
  const commands = goingBackCommands();
  assert.ok(commands.includes('del library.sqlite-wal library.sqlite-shm'), `README.md removes the side files (${JSON.stringify(commands)})`);
  assert.ok(commands.includes('copy /y "migration-copies\\<newest copy>.sqlite" library.sqlite'), 'README.md puts the newest copy over library.sqlite');
  assert.ok(commands.indexOf('del library.sqlite-wal library.sqlite-shm') < commands.indexOf('copy /y "migration-copies\\<newest copy>.sqlite" library.sqlite'), 'the side files go first');
  assert.ok(commands.some((c) => /^git checkout <earlier tag>$/.test(c)), 'README.md checks out the earlier release');

  // A library from before the update: a book with a highlight and a second book, at version 7.
  let rt = await startRuntime();
  const dataDir = rt.dataDir;
  try {
    let cookie = await signIn(rt);
    const bytes = fixture(TIDE);
    const bookId = (await importReady(rt, cookie, 'the-quiet-tide.txt', bytes)).book_id;
    const deletedId = (await importReady(rt, cookie, 'the-long-walk.txt', fixture('txt/the-long-walk.txt'))).book_id;
    const text = await txtText(rt, cookie, bookId);
    const first = find(text, 'Every morning the tide went out');
    expectData(await postAnnotation(rt, cookie, bookId, { operation_id: operationId('hl'), tab_id: tabId(), range: txtRange(sha256(bytes), text, first.start, first.end), color: 'blue', note: 'Before the update.' }), 201, 'a highlight before the update');
    await rt.stop({ keepData: true });
    rewind(dataDir);
    const beforeUpdate = dump(libraryFile(dataDir));

    // The update: this release copies the library, updates it, and is used for a while.
    rt = await startRuntime({ dataDir });
    cookie = await signIn(rt);
    expectData(await postAnnotation(rt, cookie, bookId, { operation_id: operationId('hl'), tab_id: tabId(), range: txtRange(sha256(bytes), text, first.end + 1, first.end + 21), color: 'green', note: 'After the update.' }), 201, 'a highlight after the update');
    // A book added and a book deleted with the newer release.
    const addedId = (await importReady(rt, cookie, 'arabic-sample.txt', fixture('txt/arabic-sample.txt'))).book_id;
    const deleted = await sendJson(rt, cookie, 'DELETE', `/api/books/${deletedId}`, { operation_id: operationId('del') });
    assert.equal(deleted.status, 202, deleted.text.slice(0, 200));
    await waitFor(() => withLibrary(dataDir, (db) => db.prepare('SELECT count(*) AS n FROM books WHERE id = ?').get(deletedId).n === 0), { what: 'the deleted book to be cleaned up' });
    await rt.stop({ keepData: true });
    assert.equal(existsSync(path.join(dataDir, 'books', deletedId)), false, 'the delete removed the book\'s folder');
    assert.notEqual(dump(libraryFile(dataDir)), beforeUpdate, 'the update changed the library');
    const [newest] = copies(dataDir).sort().reverse();
    assert.ok(newest, 'the update left a migration copy');

    // Going back, as README.md says (Readnest stopped).
    for (const side of ['library.sqlite-wal', 'library.sqlite-shm']) rmSync(path.join(dataDir, side), { force: true });
    copyFileSync(path.join(copiesDir(dataDir), newest), libraryFile(dataDir));

    assert.equal(dump(libraryFile(dataDir)), beforeUpdate, 'the library is exactly as it was before the update');
    withDatabase(libraryFile(dataDir), (db) => {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok', 'the library is whole');
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, BEFORE_MIGRATION_8, 'the earlier release\'s version');
    }, { readOnly: true });
    assert.equal(sha256(readFileSync(path.join(dataDir, 'books', bookId, 'original'))), sha256(bytes), 'the book file is unchanged');

    // Updating again later works: this release starts on it, and the book and the highlight from before the update are there.
    rt = await startRuntime({ dataDir });
    cookie = await signIn(rt);
    assert.deepEqual((await listBooks(rt, cookie)).map((b) => b.id).sort(), [bookId, deletedId].sort(), 'the books from before the update are listed, the one added with the newer release is not');
    assert.deepEqual((await listAnnotations(rt, cookie, bookId)).map((a) => a.note), ['Before the update.'], 'the highlights are those from before the update');
    // What README.md's step 5 says: the book added with the newer release needs adding again (its folder is gone), and the book
    // deleted with it is listed but does not open or download, as its file went with the delete.
    assert.equal(existsSync(path.join(dataDir, 'books', addedId)), false, 'the start removed the folder of the book added with the newer release');
    assertRefused(await sendJson(rt, cookie, 'GET', `/api/books/${deletedId}/text`), 409, 'content_mismatch', 'opening (reading the text of) the book deleted with the newer release');
    assertRefused(await getBytes(rt, `/api/books/${deletedId}/download`, { cookie }), 409, 'content_mismatch', 'downloading the book deleted with the newer release');
    await rt.stop({ keepData: true });
  } finally {
    await rt.stop({ keepData: true }).catch(() => {});
    removeDir(dataDir);
  }
});

/** What the runtime holds for the profile, as the API reports it. */
async function snapshot(rt, cookie, bookId, readId) {
  const strip = ({ revision, ...rest }) => ({ ...rest, revision });
  return {
    books: (await listBooks(rt, cookie)).map((b) => [b.id, b.title]),
    highlights: (await listAnnotations(rt, cookie, bookId)).map((a) => [a.id, a.note, a.color]),
    collections: (await collectionList(rt, cookie)).map((c) => [c.id, c.name, c.book_count]),
    progress: await getProgress(rt, cookie, readId),
    preferences: strip(await preferences(rt, cookie)),
  };
}

for (const channel of CHANNELS) {
  test(`AC-005-9 [${channel}] after the browser's cache, cookies and site storage are cleared, npm run open signs back in without a restart and the library, notes, collections, position and settings are all there`, async () => {
    await withBrowserRuntime(
      channel,
      async ({ rt, context, page, cookie }) => {
        const bytes = fixture(TIDE);
        const bookId = (await importReady(rt, cookie, 'the-quiet-tide.txt', bytes)).book_id;
        const readId = (await importReady(rt, cookie, 'the-long-walk.txt', fixture('txt/the-long-walk.txt'))).book_id;
        const titles = (await listBooks(rt, cookie)).map((b) => b.title);
        const text = await txtText(rt, cookie, bookId);
        const span = find(text, 'Every morning the tide went out');
        expectData(await postAnnotation(rt, cookie, bookId, { operation_id: operationId('hl'), tab_id: tabId(), range: txtRange(sha256(bytes), text, span.start, span.end), color: 'yellow', note: 'Kept on this PC.' }), 201, 'a highlight');
        const shelf = await createdCollection(rt, cookie, 'Evening reading');
        await changedMembership(rt, cookie, shelf.id, bookId, true, 'the book in the collection');
        const prefs = await preferences(rt, cookie);
        const changed = await sendJson(rt, cookie, 'PUT', '/api/preferences', { operation_id: operationId('prefs'), expected_revision: prefs.revision, theme: 'sepia', font_size: prefs.font_size, font_family: prefs.font_family, line_height: prefs.line_height, page_width: prefs.page_width });
        assert.equal(changed.status, 200, `the settings are changed: ${changed.text.slice(0, 200)}`);

        // A reading position in the longer book, saved by the reader itself.
        await page.goto(readerUrl(rt, readId));
        await awaitTxtText(page);
        await scrollTxt(page, 8);
        await waitFor(async () => Boolean((await getProgress(rt, cookie, readId))?.locator), { what: 'the reader to save a position', timeoutMs: 30_000, intervalMs: 500 });
        const before = await snapshot(rt, cookie, bookId, readId);
        const pid = rt.child.pid;

        // Clear everything the browser holds for both Readnest origins.
        const cdp = await context.newCDPSession(page);
        await cdp.send('Network.clearBrowserCache');
        await cdp.send('Network.clearBrowserCookies');
        for (const origin of [rt.origin, `http://localhost:${rt.port}`]) await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
        assert.deepEqual(await context.cookies(), [], 'the browser holds no cookie');
        const signedOut = await page.goto(`${rt.origin}/`);
        assert.equal(signedOut?.status(), 401, 'without its session the browser is refused');
        assert.ok((await page.content()).includes('npm run open'), 'the page says to run npm run open');

        // npm run open gives the running runtime a new link; the runtime was not restarted.
        const opened = await runOpen(rt.dataDir);
        assert.equal(opened.code, 0, opened.text);
        assert.equal(opened.launchPort, rt.port, 'the link is for the running runtime');
        await page.goto(`${rt.origin}/launch/${opened.launchToken}`);
        await page.waitForURL(`${rt.origin}/`);
        const session = (await context.cookies(`${rt.origin}/`)).find((c) => c.name === 'readnest_session');
        assert.ok(session, 'the browser is signed in again');
        assert.equal(rt.child.pid, pid);
        assert.equal(rt.child.exitCode, null, 'the runtime kept running');
        await awaitShelf(page, titles, titles, 'the library after clearing the browser');
        assert.deepEqual(await snapshot(rt, `readnest_session=${session.value}`, bookId, readId), before, 'the books, highlight, collection, position and settings are all there');
      },
      { viewport: DESKTOP },
    );
  });
}
