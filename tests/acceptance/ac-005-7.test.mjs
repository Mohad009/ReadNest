// AC-005-7 (DATA-01, ANN-05, DATA-06; docs/specs/DES-0005-export-backup-restore-migration-copies.md, Behaviour 1 to 6, Interfaces
// (library channel) and UI states), a browser journey in Chrome and Edge at 1280 px and 360 px against the production build: the
// reader downloads a book's original (the same bytes) and its notes as Markdown from Details; goes to Backup and restore from the
// library's sidebar, makes a backup and downloads it (Readnest keeps no copy); after a book is deleted and a highlight added, restores
// the downloaded file, sees what the backup holds beside the library now, confirms in the Replace library dialog, and sees the library
// as it was at the backup; a reader tab open meanwhile says the library was replaced. Every dialog (Export notes, Replace library)
// keeps focus inside it, closes on Escape and gives focus back to the control that opened it; Cancel has focus first in Replace
// library. At 360 px nothing scrolls sideways.
//
// The names relied on, beyond helpers/library-ui.mjs and helpers/browser.mjs: in Details a section with buttons "Download original"
// and "Export notes…", the latter opening a dialog "Export notes" with buttons "Markdown (.md)", "JSON (.json)" and "Cancel"; in the
// library's sidebar (the drawer at 360 px) a link "Backup and restore" to a page whose heading is "Backup and restore", with buttons
// "Make a backup", "Restore from a backup…" (a file chooser), "Replace library…" and "Cancel", a link "Download backup" and a link
// "Go to library"; a dialog "Replace library" with buttons "Cancel" and "Replace library".
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixture, importReady, listBooks, operationId, sha256 } from './helpers/books.mjs';
import { expectData, find, listAnnotations, postAnnotation, tabId, txtRange, txtText } from './helpers/annotations.mjs';
import { deletedBook } from './helpers/deletion.mjs';
import { CHANNELS, DESKTOP, NARROW, assertNoHorizontalScroll, readerUrl } from './helpers/browser.mjs';
import { txtArticle } from './helpers/reader.mjs';
import { awaitShelf, dialogOf, exerciseDialog, isNarrow, openDetails, openNav, withRestartableBrowserRuntime } from './helpers/library-ui.mjs';
import { waitFor } from './helpers/runtime.mjs';

const TIDE = { upload: 'the-quiet-tide.txt', file: 'txt/the-quiet-tide.txt' };
const LANTERN = { upload: 'the-lantern-walk.epub', file: 'epub/the-lantern-walk.epub' };
const QUOTE = 'Every morning the tide went out';

const fit = async (page, what) => {
  if (isNarrow(page)) await assertNoHorizontalScroll(page, `${what} at ${page.viewportSize().width} px`);
};
const button = (scope, name) => scope.getByRole('button', { name, exact: true }).first();
const link = (scope, name) => scope.getByRole('link', { name, exact: true }).first();
const shown = async (page, text, what, timeout = 30_000) => {
  await page.getByText(text).first().waitFor({ state: 'visible', timeout }).catch(() => assert.fail(`${what}: the page shows ${text}`));
};

/** Clicks `control` and returns the browser download it starts, saved under `dir`. */
async function downloadFrom(page, control, dir, what) {
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), control.click()]).catch((error) => assert.fail(`${what} starts a download (${error.message})`));
  const file = path.join(dir, download.suggestedFilename());
  await download.saveAs(file);
  assert.equal(await download.failure(), null, `${what}: the download completes`);
  return { name: download.suggestedFilename(), bytes: readFileSync(file), file };
}

async function journey(channel, viewport) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'readnest-ac-005-7-'));
  try {
    await withRestartableBrowserRuntime(
      channel,
      async (ctx) => {
        const { page, rt, cookie } = ctx;
        const tideBytes = fixture(TIDE.file);
        const tide = (await importReady(rt, cookie, TIDE.upload, tideBytes)).book_id;
        const lantern = (await importReady(rt, cookie, LANTERN.upload, fixture(LANTERN.file))).book_id;
        const titles = Object.fromEntries((await listBooks(rt, cookie)).map((book) => [book.id, book.title]));
        const tab = tabId();
        const text = await txtText(rt, cookie, tide);
        const span = find(text, QUOTE);
        expectData(
          await postAnnotation(rt, cookie, tide, { operation_id: operationId('hl'), tab_id: tab, range: txtRange(sha256(tideBytes), text, span.start, span.end), color: 'blue', note: 'Low water.' }),
          201,
          'a highlight with a note',
        );

        // Details: Download original gives the same bytes under the file's name; Export notes asks the format in a dialog.
        await page.goto(`${rt.origin}/`);
        await awaitShelf(page, Object.values(titles), Object.values(titles), 'the library');
        await openDetails(page, titles[tide]);
        const original = await downloadFrom(page, button(page, 'Download original'), dir, 'Download original');
        assert.equal(original.name, TIDE.upload, 'the original is offered under its file name');
        assert.equal(sha256(original.bytes), sha256(tideBytes), 'the original downloads byte for byte as imported');
        const exportButton = button(page, 'Export notes…');
        await exerciseDialog(page, exportButton, 'Export notes', 'Export notes', 'keyboard');
        await exportButton.click();
        const exportDialog = dialogOf(page, 'Export notes');
        const notes = await downloadFrom(page, button(exportDialog, 'Markdown (.md)'), dir, 'Export notes as Markdown');
        assert.match(notes.name, /\.md$/, 'the Markdown export is a .md file');
        const markdown = notes.bytes.toString('utf8');
        assert.ok(markdown.startsWith('# '), 'the export starts with the title as a heading');
        assert.ok(markdown.includes('Low water'), 'the export holds the note');
        assert.ok(/Every morning the tide went out/.test(markdown.replace(/\\/g, '')), 'the export quotes the highlighted passage');
        await exportDialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('choosing a format closes the Export notes dialog'));
        await fit(page, 'Details');

        // Backup and restore, from the sidebar (the drawer at 360 px): make a backup and download it.
        await page.goto(`${rt.origin}/`);
        await awaitShelf(page, Object.values(titles), Object.values(titles), 'the library again');
        if (isNarrow(page)) await openNav(page);
        await link(page, 'Backup and restore').click();
        await page.getByRole('heading', { name: 'Backup and restore', level: 1 }).waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail('the sidebar link opens the Backup and restore page'));
        await shown(page, /It is not encrypted: keep it somewhere safe\./, 'the page');
        await fit(page, 'the Backup and restore page');
        await button(page, 'Make a backup').click();
        await shown(page, /^Your backup is ready \(.+\)\.$/, 'a backup that has been made', 60_000);
        const backup = await downloadFrom(page, link(page, 'Download backup'), dir, 'Download backup');
        assert.match(backup.name, /^readnest-backup-\d{4}-\d{2}-\d{2}-\d{4}\.tar$/, 'the backup is offered under a dated name');
        await shown(page, 'Backup downloaded. Readnest kept no copy.', 'a downloaded backup');

        // The library changes after the backup: a book is deleted and a highlight added.
        await deletedBook(rt, cookie, lantern, 'delete the EPUB after the backup');
        const later = { start: span.end + 1, end: span.end + 21 };
        expectData(await postAnnotation(rt, cookie, tide, { operation_id: operationId('hl'), tab_id: tab, range: txtRange(sha256(tideBytes), text, later.start, later.end), color: 'green', note: '' }), 201, 'a later highlight');

        // A reader tab is open on the book while the library is replaced.
        const readerTab = await ctx.context.newPage();
        await readerTab.goto(readerUrl(rt, tide));
        await txtArticle(readerTab).waitFor({ state: 'visible', timeout: 30_000 }).catch(() => assert.fail('the reader tab shows the book'));

        // Restore: pick the downloaded file; it is checked and each book prepared again; the page shows the backup beside the library.
        await page.bringToFront();
        const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10_000 }), button(page, 'Restore from a backup…').click()]);
        await chooser.setFiles(backup.file);
        await shown(page, /^Backup made on .+: 2 books, 1 highlight, 0 bookmarks, 0 collections\.$/, 'a checked restore', 90_000);
        await shown(page, /^Your library now: 1 book, 2 highlights, 0 bookmarks, 0 collections\.$/, 'a checked restore');
        await fit(page, 'the restore summary');
        assert.equal((await listBooks(rt, cookie)).length, 1, 'nothing in the library changed before the confirmation');

        // The confirmation traps focus, closes on Escape and gives focus back; Cancel has focus first; then Replace library.
        const replaceOpener = button(page, 'Replace library…');
        await exerciseDialog(page, replaceOpener, 'Replace library', 'Replace library', 'keyboard');
        await replaceOpener.click();
        const confirm = dialogOf(page, 'Replace library');
        await confirm.waitFor({ state: 'visible', timeout: 10_000 });
        assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Cancel', 'Cancel has focus when the dialog opens');
        const said = (await confirm.innerText()).replace(/\s+/g, ' ');
        assert.match(said, /Your library will be exactly as it was on .+\. Books, notes, bookmarks, positions, collections and settings added or changed since then will be lost, and books you deleted since then will come back\. This cannot be undone\./);
        await fit(page, 'the Replace library dialog');
        await button(confirm, 'Replace library').click();
        await shown(page, /^Library restored from the backup of .+\.$/, 'a confirmed restore', 30_000);
        await confirm.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail('the dialog closes once the library is replaced'));

        // The other tab learns of it; the library is as it was at the backup.
        await readerTab.getByText('Your library was replaced from a backup.').first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail('a reader tab open meanwhile says the library was replaced'));
        await readerTab.close();
        await link(page, 'Go to library').click();
        await awaitShelf(page, Object.values(titles), Object.values(titles), 'the restored library');
        const restored = await listBooks(rt, cookie);
        assert.deepEqual(restored.map((book) => book.title).sort(), Object.values(titles).sort(), 'the books are those of the backup');
        const restoredTide = restored.find((book) => book.title === titles[tide]);
        const highlights = await listAnnotations(rt, cookie, restoredTide.id);
        assert.deepEqual(
          highlights.map((h) => [h.note, h.color]),
          [['Low water.', 'blue']],
          'the highlights are those of the backup (the later one is gone)',
        );
        await waitFor(async () => (await listBooks(rt, cookie)).length === 2, { what: 'the library to stay as restored', timeoutMs: 2000 });
      },
      { viewport },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const channel of CHANNELS) {
  test(`AC-005-7 [${channel}] at 1280 px, the reader downloads an original and a note export from Details, makes and downloads a backup, restores it with the confirmation and sees the library as it was; every dialog traps focus, closes on Escape and returns focus`, async () => {
    await journey(channel, DESKTOP);
  });
  test(`AC-005-7 [${channel}] at 360 px, the reader downloads an original and a note export from Details, makes and downloads a backup, restores it with the confirmation and sees the library as it was, without scrolling sideways; every dialog traps focus, closes on Escape and returns focus`, async () => {
    await journey(channel, NARROW);
  });
}
