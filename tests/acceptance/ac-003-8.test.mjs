// AC-003-8 (LOC-05, D-029, D-031, DESIGN.md Conflicts, TESTING.md Tabs; docs/specs/DES-0003-bookmarks-notes-search.md,
// Behaviour 9, Failure), a browser journey with two tabs of one browser on one book, in Chrome and Edge, in a TXT book
// and an EPUB, at 1280 px and at 360 px:
// - a note edited in both tabs: the tab that saves second is shown both versions, with when and where each was made;
//   Keep both leaves two highlights on the passage with the two notes; Keep this tab's version and Keep the other
//   version leave one, with the chosen note; the other tab shows the outcome; a reload of the second tab while it has
//   to choose does not lose its unsaved note (sessionStorage);
// - a bookmark renamed in both tabs offers the two choices (no Keep both), and the chosen label is kept;
// - a tab that edits a bookmark or a highlight the other tab deleted is told "This was deleted in another tab": Dismiss
//   leaves it deleted, and Save as new keeps the note as a new highlight on the same passage; the deleted record is
//   never revived;
// - reading positions move to the latest tab's without a prompt: the saved position is the tab's that moved last, and
//   the other tab, reloaded, opens there and does not write its own older place back.
//
// The highlights and bookmarks the journeys start from are made over HTTP (DES-0003 Interfaces), with a tab id of
// neither browser tab; what the tabs then do is done on screen, and what was saved is read back over HTTP. The
// accessible names relied on are those of helpers/browser.mjs and helpers/reader.mjs, and:
//   activating an entry of the Notes panel (a click on its quoted text) offers buttons whose names start "Edit note"
//     and "Delete" (in the entry, or in a menu or bar of their own); Edit note opens a textarea holding the note
//   an open note editor or rename field keeps its unsaved text while the tab reloads its lists after the other tab's
//     change, and while the tab is in the background
//   the conflict dialog is a dialog or alertdialog in the app holding both versions, the words "another tab" with a
//     time (h:mm), and "this tab" and "not saved", and buttons "Keep this tab's version", "Keep the other version" and,
//     for a note only, "Keep both"
//   the deleted dialog is a dialog or alertdialog saying "This was deleted in another tab", with buttons "Dismiss" and,
//     for a note, "Save as new"
//   after a reload of the tab that has to choose, the conflict dialog is shown again, or its note editor holds its
//     unsaved note (and Save shows the dialog)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from './helpers/runtime.mjs';
import { corpus, fixture, getProgress, importReady, operationId, sha256 } from './helpers/books.mjs';
import { bodyTextContent, epubPublication, epubRange, expectData, find, listAnnotations, listBookmarks, postAnnotation, postBookmark, tabId, txtRange, txtText } from './helpers/annotations.mjs';
import { CHANNELS, DESKTOP, NARROW, assertNoHorizontalScroll, contentFrame, firstVisibleParagraph, readerUrl, scrollBook, withBrowserRuntime } from './helpers/browser.mjs';
import { activate, assertPanelShape, awaitTxtText, firstVisibleTxtParagraph, panel, scrollTxt } from './helpers/reader.mjs';

const SAVE_WAIT_MS = 20_000; // READ-10 saves at most every 5 s; allow for a slow CI runner
const QUIET_MS = 7000; // longer than READ-10's save interval: a save would have landed
const KEEP_MINE = /^Keep this tab['’]s version$/i;
const KEEP_THEIRS = /^Keep the other version$/i;
const KEEP_BOTH = /^Keep both$/i;

/**
 * Per format: the book, how a tab waits for it to show and moves on, where a tab is (a passage number, from the screen), where a
 * saved position is (a number that grows through the book), and the range and bookmark locator of passage n.
 */
const BOOKS = {
  TXT: {
    name: 'the-long-walk.txt',
    file: 'txt/the-long-walk.txt',
    async load(ctx) {
      ctx.text = await txtText(ctx.rt, ctx.cookie, ctx.bookId);
    },
    async ready(page) {
      await awaitTxtText(page, 'Passage 1.');
    },
    async move(page, steps) {
      await scrollTxt(page, steps);
    },
    async screenPlace(page) {
      const text = await firstVisibleTxtParagraph(page);
      return Number(/^Passage (\d+)\./.exec(text ?? '')?.[1]);
    },
    place(ctx, locator) {
      return locator.position.text_offset;
    },
    highlight(ctx, n) {
      const phrase = passagePhrase(ctx.text, n);
      const at = find(ctx.text, phrase);
      return { phrase, range: txtRange(ctx.version, ctx.text, at.start, at.end) };
    },
    bookmark(ctx, n) {
      return { format: 'txt', schema_version: 1, content_version: ctx.version, position: { text_offset: find(ctx.text, `Passage ${n}.`).start } };
    },
  },
  EPUB: {
    name: 'the-lantern-walk.epub',
    file: 'epub/the-lantern-walk.epub',
    async load(ctx) {
      const publication = await epubPublication(ctx.rt, ctx.cookie, ctx.bookId);
      ctx.hrefs = publication.hrefs;
      ctx.href = publication.hrefs.find((h) => /chapter-1\b/.test(h));
      assert.ok(ctx.href, 'chapter 1 is in the reading order');
      ctx.text = bodyTextContent(await publication.resource(ctx.href));
    },
    async ready(page, ctx) {
      await contentFrame(page, ctx.rt);
      await waitFor(async () => (await firstVisibleParagraph(page, ctx.rt)) !== null, { what: 'book text on screen', timeoutMs: 30_000 });
    },
    async move(page, steps) {
      await scrollBook(page, steps);
    },
    async screenPlace(page, ctx) {
      const id = await firstVisibleParagraph(page, ctx.rt);
      if (id === corpus.LANTERN_NOTEREF.paragraph) return 3.5;
      if (id === corpus.LANTERN_INTERNAL_LINK.target) return 130.5;
      return Number(/^p(\d+)$/.exec(id ?? '')?.[1]);
    },
    place(ctx, locator) {
      const href = locator.position.href;
      const index = ctx.hrefs.findIndex((h) => h === href || href.endsWith(h) || h.endsWith(href));
      assert.ok(index >= 0, `the saved href ${href} is in the reading order`);
      return index + locator.position.progression;
    },
    highlight(ctx, n) {
      const phrase = passagePhrase(ctx.text, n);
      const at = find(ctx.text, phrase);
      return { phrase, range: epubRange(ctx.version, ctx.href, ctx.text, at.start, at.end) };
    },
    bookmark(ctx, n) {
      return { format: 'epub', schema_version: 1, content_version: ctx.version, position: { href: ctx.href, progression: find(ctx.text, `Passage ${n}.`).start / ctx.text.length } };
    },
  },
};

/** "Passage n." and the five words after it: text that only passage n holds. */
function passagePhrase(text, n) {
  const at = find(text, `Passage ${n}.`);
  return text.slice(at.start, at.start + 200).split(/\s+/).slice(0, 7).join(' ');
}

function anyDialog(page) {
  return page.getByRole('dialog').or(page.getByRole('alertdialog'));
}

function conflictDialog(page) {
  return anyDialog(page).filter({ has: page.getByRole('button', { name: KEEP_THEIRS }) }).first();
}

function deletedDialog(page) {
  return anyDialog(page).filter({ hasText: /deleted in another tab/i }).first();
}

/** Opens the named panel unless it is open, and checks its shape at this width. */
async function openPanel(page, name) {
  const found = panel(page, name);
  if (!(await found.isVisible())) {
    await activate(page, 'pointer', name, { what: `the ${name} button` });
    await found.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`the ${name} panel opens`));
  }
  await assertPanelShape(page, found, `the ${name} panel`);
  if (page.viewportSize().width < 768) await assertNoHorizontalScroll(page, `the ${name} sheet`);
  return found;
}

async function closePanel(page, name) {
  const found = panel(page, name);
  if (!(await found.isVisible())) return;
  await activate(page, 'pointer', /^Close\b/i, { within: found, what: `the ${name} panel's Close button` });
  await found.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail(`the ${name} panel closes`));
}

/** Waits until `text` is visible in the named panel (opening it), or, with `gone`, until it is not. */
async function awaitInPanel(page, name, text, what, { gone = false } = {}) {
  const found = await openPanel(page, name);
  await waitFor(async () => (await found.getByText(text).first().isVisible()) !== gone, { what, timeoutMs: 15_000, intervalMs: 250 }).catch(() =>
    assert.fail(`${what}: the ${name} panel ${gone ? 'no longer shows' : 'shows'} ${JSON.stringify(text)}`),
  );
}

/** A visible button named `name` that belongs to the entry showing `phrase` (or the only one, in a menu of its own). */
async function actionFor(page, phrase, name) {
  const holder = page.locator('*').filter({ has: page.getByText(phrase) }).filter({ has: page.getByRole('button', { name }) });
  if (await holder.count()) {
    const inEntry = holder.last().getByRole('button', { name }).filter({ visible: true }).first();
    if (await inEntry.count()) return inEntry;
  }
  return page.getByRole('button', { name }).filter({ visible: true }).first();
}

/** Activates the Notes panel entry showing `phrase` and chooses `name` (Edit note, Delete) from what it offers. */
async function onNote(page, phrase, name, what) {
  const notes = await openPanel(page, 'Notes');
  await notes.getByText(phrase).first().click();
  const button = await actionFor(page, phrase, name);
  await button.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`${what}: the highlight offers ${name}`));
  await button.click();
}

/** Opens the note editor of the highlight showing `phrase` and types `note` into it, without saving. */
async function editNote(page, phrase, note, what) {
  await onNote(page, phrase, /^Edit note\b/i, what);
  const editor = page.locator('textarea').filter({ visible: true }).first();
  await editor.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`${what}: Edit note opens a text area`));
  await editor.fill(note);
}

/** Focuses the text field or area that still holds `value` (an unsaved edit). */
async function focusFieldHolding(page, value, what) {
  let ok = false;
  await waitFor(
    async () => {
      ok = await page.evaluate((v) => {
        const el = [...document.querySelectorAll('input, textarea')].find((e) => e.value === v && e.getClientRects().length > 0);
        if (!el) return false;
        el.focus();
        return true;
      }, value);
      return ok;
    },
    { what, timeoutMs: 5000, intervalMs: 200 },
  ).catch(() => assert.fail(`${what}: the tab still holds its unsaved text ${JSON.stringify(value)}`));
}

async function saveNote(page, note, what) {
  await focusFieldHolding(page, note, what);
  await page.getByRole('button', { name: /^Save( note)?$/i }).filter({ visible: true }).first().click();
}

/** Renames the only bookmark in the panel to `label` without saving it (Rename, then type). */
async function startRename(page, label, what) {
  const bookmarks = await openPanel(page, 'Bookmarks');
  await activate(page, 'pointer', /^Rename\b/, { within: bookmarks, what: `${what}: Rename` });
  await page.waitForTimeout(200);
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type(label);
}

/** Checks the conflict dialog: both versions, where and when each was made, and the choices. */
async function assertConflict(page, theirs, mine, { note }, what) {
  const dialog = conflictDialog(page);
  await dialog.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail(`${what}: the tab that saves second sees the conflict dialog`));
  const text = (await dialog.textContent()).replace(/\s+/g, ' ');
  assert.ok(text.includes(theirs), `${what}: the dialog shows the other tab's version (${JSON.stringify(text.slice(0, 300))})`);
  assert.ok(text.includes(mine), `${what}: the dialog shows this tab's version`);
  assert.match(text, /another tab/i, `${what}: the other version says it was made in another tab`);
  assert.match(text, /\b\d{1,2}:\d{2}\b/, `${what}: the other version says when it was made`);
  assert.match(text, /this tab/i, `${what}: this tab's version says it is this tab's`);
  assert.match(text, /not saved/i, `${what}: this tab's version says it is not saved`);
  for (const name of [KEEP_MINE, KEEP_THEIRS]) assert.equal(await dialog.getByRole('button', { name }).count(), 1, `${what}: the dialog offers ${name}`);
  assert.equal(await dialog.getByRole('button', { name: KEEP_BOTH }).count(), note ? 1 : 0, `${what}: ${note ? 'a note offers Keep both' : 'a bookmark label offers no Keep both'}`);
  if (page.viewportSize().width < 768) await assertNoHorizontalScroll(page, `${what}: the conflict dialog at 360 px`);
  return dialog;
}

async function choose(dialog, name, what) {
  await dialog.getByRole('button', { name }).first().click();
  await dialog.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail(`${what}: the dialog closes once a version is chosen`));
}

async function awaitList(list, check, what) {
  let listed;
  await waitFor(
    async () => {
      listed = await list();
      return check(listed);
    },
    { what, timeoutMs: 15_000, intervalMs: 250 },
  ).catch(() => assert.fail(`${what} (listed: ${JSON.stringify(listed).slice(0, 600)})`));
  return listed;
}

/** Two signed-in tabs of one browser on the book, recording any prompt the browser itself shows. */
async function twoTabs(channel, format, viewport, body) {
  const spec = BOOKS[format];
  await withBrowserRuntime(
    channel,
    async ({ rt, context, page, cookie }) => {
      const bytes = fixture(spec.file);
      const book = await importReady(rt, cookie, spec.name, bytes);
      const ctx = { rt, cookie, bookId: book.book_id, version: sha256(bytes), setupTab: tabId('setup') };
      await spec.load(ctx);
      const prompts = [];
      const tabA = page;
      const tabB = await context.newPage();
      for (const [name, tab] of [['A', tabA], ['B', tabB]]) {
        tab.on('dialog', (dialog) => {
          prompts.push(`tab ${name}: ${dialog.message()}`);
          dialog.dismiss().catch(() => {});
        });
      }
      for (const tab of [tabA, tabB]) {
        await tab.bringToFront();
        await tab.goto(readerUrl(rt, book.book_id));
        await spec.ready(tab, ctx);
      }
      await body({ spec, ctx, tabA, tabB, prompts });
      assert.deepEqual(prompts, [], 'neither tab showed a browser prompt');
    },
    { viewport },
  );
}

async function noteConflicts(channel, format, viewport) {
  await twoTabs(channel, format, viewport, async ({ spec, ctx, tabA, tabB }) => {
    const { rt, cookie, bookId } = ctx;
    const made = [];
    for (const [n, note] of [[2, 'The first note.'], [3, 'The second note.'], [5, 'The third note.']]) {
      const { phrase, range } = spec.highlight(ctx, n);
      const data = expectData(await postAnnotation(rt, cookie, bookId, { operation_id: operationId('hl'), tab_id: ctx.setupTab, range, color: 'yellow', note }), 201, `the highlight on passage ${n}`);
      made.push({ ...data, phrase });
    }
    const annotations = () => listAnnotations(rt, cookie, bookId);
    const onPassage = (listed, h) => listed.filter((a) => JSON.stringify(a.range) === JSON.stringify(h.range));

    /** Tab B starts editing, tab A edits and saves, tab B saves: the conflict. Returns tab A's saved highlight. */
    async function conflict(h, mine, theirs, what) {
      await tabB.bringToFront();
      await editNote(tabB, h.phrase, mine, `${what}, tab B`);
      await tabA.bringToFront();
      await editNote(tabA, h.phrase, theirs, `${what}, tab A`);
      await saveNote(tabA, theirs, `${what}, tab A saves`);
      const [saved] = await awaitList(annotations, (l) => l.find((a) => a.id === h.id)?.note === theirs, `${what}: tab A's note is saved`).then((l) => l.filter((a) => a.id === h.id));
      await tabA.waitForTimeout(1000);
      assert.equal(await conflictDialog(tabA).isVisible(), false, `${what}: the tab that saves first is not asked`);
      await tabB.bringToFront();
      await saveNote(tabB, mine, `${what}, tab B saves`);
      return saved;
    }

    // Keep both, after a reload of tab B while it has to choose.
    {
      const h = made[0];
      const mine = 'Tab B: the steps were wet.';
      const theirs = 'Tab A: the steps were dry.';
      const saved = await conflict(h, mine, theirs, 'Keep both');
      await assertConflict(tabB, theirs, mine, { note: true }, 'Keep both');
      await tabB.reload();
      await spec.ready(tabB, ctx);
      let dialogBack = false;
      await waitFor(
        async () => {
          dialogBack = await conflictDialog(tabB).isVisible();
          if (dialogBack) return true;
          return tabB.evaluate((v) => [...document.querySelectorAll('textarea')].some((e) => e.value === v && e.getClientRects().length > 0), mine);
        },
        { what: 'the unsaved note after a reload', timeoutMs: 20_000, intervalMs: 250 },
      ).catch(() => assert.fail('a reload of the tab that has to choose keeps its unsaved note (the conflict dialog, or the editor holding it)'));
      if (!dialogBack) await saveNote(tabB, mine, 'Keep both, tab B saves after the reload');
      const dialog = await assertConflict(tabB, theirs, mine, { note: true }, 'Keep both, after the reload');
      await choose(dialog, KEEP_BOTH, 'Keep both');
      const both = await awaitList(annotations, (l) => onPassage(l, h).length === 2, 'Keep both leaves two highlights on the passage').then((l) => onPassage(l, h));
      assert.deepEqual(both.map((a) => a.note).sort(), [mine, theirs].sort(), 'Keep both: the two highlights carry the two notes');
      const kept = both.find((a) => a.id === h.id);
      assert.ok(kept && kept.note === theirs && kept.revision === saved.revision, "Keep both: tab A's highlight is unchanged");
      assert.ok(both.find((a) => a.id !== h.id && a.note === mine), "Keep both: tab B's note is a new highlight on the same passage");
      await awaitInPanel(tabA, 'Notes', mine, 'Keep both: tab A shows the new highlight');
      await awaitInPanel(tabB, 'Notes', theirs, "Keep both: tab B shows tab A's note");
    }

    // Keep this tab's version.
    {
      const h = made[1];
      const mine = 'Tab B: the lamp was green.';
      const theirs = 'Tab A: the lamp was red.';
      const saved = await conflict(h, mine, theirs, "Keep this tab's version");
      await choose(await assertConflict(tabB, theirs, mine, { note: true }, "Keep this tab's version"), KEEP_MINE, "Keep this tab's version");
      const [one] = await awaitList(annotations, (l) => onPassage(l, h).length === 1 && onPassage(l, h)[0].note === mine, "Keep this tab's version leaves one highlight with tab B's note").then((l) => onPassage(l, h));
      assert.equal(one.id, h.id, "Keep this tab's version: the same highlight");
      assert.ok(one.revision > saved.revision, "Keep this tab's version: saved on the current revision");
      await awaitInPanel(tabA, 'Notes', mine, "Keep this tab's version: tab A shows tab B's note");
      await awaitInPanel(tabA, 'Notes', theirs, "Keep this tab's version: tab A no longer shows its own note", { gone: true });
    }

    // Keep the other version.
    {
      const h = made[2];
      const mine = 'Tab B: the gate was open.';
      const theirs = 'Tab A: the gate was shut.';
      const saved = await conflict(h, mine, theirs, 'Keep the other version');
      await choose(await assertConflict(tabB, theirs, mine, { note: true }, 'Keep the other version'), KEEP_THEIRS, 'Keep the other version');
      await tabB.waitForTimeout(2000);
      const listed = await annotations();
      assert.deepEqual(onPassage(listed, h).map((a) => [a.id, a.note, a.revision]), [[h.id, theirs, saved.revision]], "Keep the other version leaves tab A's highlight as it was");
      assert.equal(listed.filter((a) => a.note === mine).length, 0, "Keep the other version: tab B's note is not saved");
      await awaitInPanel(tabB, 'Notes', theirs, "Keep the other version: tab B shows tab A's note");
      await awaitInPanel(tabB, 'Notes', mine, "Keep the other version: tab B no longer shows its own note", { gone: true });
    }
  });
}

async function positionsBookmarksDeletions(channel, format, viewport) {
  await twoTabs(channel, format, viewport, async ({ spec, ctx, tabA, tabB }) => {
    const { rt, cookie, bookId } = ctx;

    // Reading positions: the latest tab's wins, and nobody is asked.
    await tabA.waitForTimeout(QUIET_MS);
    const start = await getProgress(rt, cookie, bookId);
    const awaitSave = async (after, what) => {
      let now;
      await waitFor(
        async () => {
          now = await getProgress(rt, cookie, bookId);
          return Boolean(now?.locator) && (!after || now.revision > after.revision);
        },
        { what, timeoutMs: SAVE_WAIT_MS, intervalMs: 250 },
      ).catch(() => assert.fail(`${what}: a new position is saved`));
      await tabA.waitForTimeout(QUIET_MS); // the tab's last save after its scroll has landed
      return getProgress(rt, cookie, bookId);
    };
    await tabA.bringToFront();
    await spec.move(tabA, 3);
    const savedA = await awaitSave(start, "tab A's position");
    await tabB.bringToFront();
    await spec.move(tabB, 8);
    const savedB = await awaitSave(savedA, "tab B's position");
    const placeA = spec.place(ctx, savedA.locator);
    const placeB = spec.place(ctx, savedB.locator);
    assert.ok(placeB > placeA, `tab B read further on than tab A (${placeA} then ${placeB})`);
    const screenB = await spec.screenPlace(tabB, ctx);
    assert.ok(Number.isFinite(screenB), 'tab B shows a passage');
    for (const [name, tab] of [['A', tabA], ['B', tabB]]) assert.equal(await anyDialog(tab).filter({ visible: true }).count(), 0, `tab ${name} asks nothing about the reading position`);
    await tabA.bringToFront();
    await tabA.reload();
    await spec.ready(tabA, ctx);
    let screenA;
    await waitFor(
      async () => {
        screenA = await spec.screenPlace(tabA, ctx);
        return Math.abs(screenA - screenB) <= 2;
      },
      { what: "tab A reopens at tab B's place", timeoutMs: 20_000, intervalMs: 300 },
    ).catch(() => assert.fail(`tab A, reloaded, opens at the latest tab's place (passage ${screenB}; it shows ${screenA})`));
    await tabA.waitForTimeout(QUIET_MS);
    const after = await getProgress(rt, cookie, bookId);
    const placeAfter = spec.place(ctx, after.locator);
    assert.ok(Math.abs(placeAfter - placeB) < Math.abs(placeAfter - placeA), `the saved position stays the latest tab's (${placeAfter}; tab A read at ${placeA}, tab B at ${placeB})`);
    for (const [name, tab] of [['A', tabA], ['B', tabB]]) assert.equal(await anyDialog(tab).filter({ visible: true }).count(), 0, `tab ${name} still asks nothing`);

    // A bookmark renamed in both tabs: the two choices; Keep this tab's version keeps tab B's label.
    const bookmark = expectData(await postBookmark(rt, cookie, bookId, { operation_id: operationId('bm'), tab_id: ctx.setupTab, locator: spec.bookmark(ctx, 2), label: 'Where the walk began' }), 201, 'the bookmark');
    const bookmarks = () => listBookmarks(rt, cookie, bookId);
    await tabB.bringToFront();
    await awaitInPanel(tabB, 'Bookmarks', bookmark.label, 'tab B lists the bookmark');
    await startRename(tabB, 'Tab B: the first step', 'tab B');
    await tabA.bringToFront();
    await awaitInPanel(tabA, 'Bookmarks', bookmark.label, 'tab A lists the bookmark');
    await startRename(tabA, 'Tab A: the harbour', 'tab A');
    await tabA.keyboard.press('Enter');
    const [savedLabel] = await awaitList(bookmarks, (l) => l.length === 1 && l[0].label === 'Tab A: the harbour', "tab A's label is saved");
    await tabA.waitForTimeout(1000);
    assert.equal(await conflictDialog(tabA).isVisible(), false, 'the tab that renames first is not asked');
    await tabB.bringToFront();
    await focusFieldHolding(tabB, 'Tab B: the first step', 'tab B renames second');
    await tabB.keyboard.press('Enter');
    await choose(await assertConflict(tabB, 'Tab A: the harbour', 'Tab B: the first step', { note: false }, 'a bookmark renamed in both tabs'), KEEP_MINE, "the bookmark: Keep this tab's version");
    const [renamed] = await awaitList(bookmarks, (l) => l.length === 1 && l[0].label === 'Tab B: the first step', "Keep this tab's version keeps tab B's label");
    assert.equal(renamed.id, bookmark.id, 'the same bookmark');
    assert.ok(renamed.revision > savedLabel.revision, "tab B's label is saved on the current revision");
    await awaitInPanel(tabA, 'Bookmarks', 'Tab B: the first step', "tab A shows tab B's label");

    // The bookmark deleted in tab A while tab B renames it: tab B is told, and Dismiss leaves it deleted.
    await tabB.bringToFront();
    await startRename(tabB, 'Tab B: renamed after it was deleted', 'tab B renames again');
    await tabA.bringToFront();
    const panelA = await openPanel(tabA, 'Bookmarks');
    await activate(tabA, 'pointer', /^Delete\b/, { within: panelA, what: 'tab A deletes the bookmark' });
    await awaitList(bookmarks, (l) => l.length === 0, 'tab A deletes the bookmark');
    await closePanel(tabA, 'Bookmarks');
    await tabB.bringToFront();
    await focusFieldHolding(tabB, 'Tab B: renamed after it was deleted', 'tab B saves the rename');
    await tabB.keyboard.press('Enter');
    let told = deletedDialog(tabB);
    await told.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail('tab B is told "This was deleted in another tab" for the bookmark'));
    await choose(told, /^Dismiss$/i, 'the deleted bookmark: Dismiss');
    await tabB.waitForTimeout(2000);
    assert.deepEqual(await bookmarks(), [], 'the bookmark stays deleted: tab B did not revive it');
    await closePanel(tabB, 'Bookmarks');

    // Highlights deleted in tab A while tab B edits their notes: Dismiss, and Save as new.
    const annotations = () => listAnnotations(rt, cookie, bookId);
    const lost = [];
    for (const [n, note] of [[6, 'A note to lose.'], [7, 'A note to save as new.']]) {
      const { phrase, range } = spec.highlight(ctx, n);
      const data = expectData(await postAnnotation(rt, cookie, bookId, { operation_id: operationId('hl'), tab_id: ctx.setupTab, range, color: 'green', note }), 201, `the highlight on passage ${n}`);
      lost.push({ ...data, phrase });
    }
    for (const [h, mine, choice] of [
      [lost[0], 'Tab B: this edit meets a deleted highlight.', /^Dismiss$/i],
      [lost[1], 'Tab B: this note is kept as a new highlight.', /^Save as new$/i],
    ]) {
      const what = `a highlight deleted in tab A, then ${choice.source.replace(/[\^$/i]/g, '')}`;
      await tabB.bringToFront();
      await editNote(tabB, h.phrase, mine, `${what}, tab B`);
      await tabA.bringToFront();
      await onNote(tabA, h.phrase, /^Delete\b/i, `${what}, tab A`);
      await awaitList(annotations, (l) => !l.some((a) => a.id === h.id), `${what}: tab A deletes it`);
      await tabB.bringToFront();
      await saveNote(tabB, mine, `${what}, tab B saves`);
      told = deletedDialog(tabB);
      await told.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail(`${what}: tab B is told "This was deleted in another tab"`));
      for (const name of [/^Dismiss$/i, /^Save as new$/i]) assert.equal(await told.getByRole('button', { name }).count(), 1, `${what}: the dialog offers ${name}`);
      if (tabB.viewportSize().width < 768) await assertNoHorizontalScroll(tabB, `${what}: the dialog at 360 px`);
      await choose(told, choice, what);
      if (choice.source.includes('Dismiss')) {
        await tabB.waitForTimeout(2000);
        const listed = await annotations();
        assert.ok(!listed.some((a) => a.id === h.id), `${what}: the highlight stays deleted`);
        assert.ok(!listed.some((a) => a.note === mine), `${what}: tab B's edit is not saved anywhere`);
      } else {
        const listed = await awaitList(annotations, (l) => l.some((a) => a.note === mine), `${what}: tab B's note is saved as a new highlight`);
        const fresh = listed.find((a) => a.note === mine);
        assert.notEqual(fresh.id, h.id, `${what}: a new highlight, not the deleted one revived`);
        assert.deepEqual(fresh.range, h.range, `${what}: on the same passage`);
        assert.ok(!listed.some((a) => a.id === h.id), `${what}: the deleted highlight stays deleted`);
        await awaitInPanel(tabA, 'Notes', mine, `${what}: tab A shows the new highlight`);
      }
    }
  });
}

for (const channel of CHANNELS) {
  for (const [format, viewport, width] of [['EPUB', DESKTOP, '1280 px'], ['TXT', NARROW, '360 px']]) {
    test(`AC-003-8 [${channel}] two tabs of ${format === 'EPUB' ? 'an' : 'a'} ${format} book at ${width}: a note edited in both shows the tab that saves second both versions with when and where each was made, a reload keeps its unsaved note, Keep both leaves two highlights with the two notes, and Keep this tab's version and Keep the other version leave one`, async () => {
      await noteConflicts(channel, format, viewport);
    });
  }
  for (const [format, viewport, width] of [['TXT', DESKTOP, '1280 px'], ['EPUB', NARROW, '360 px']]) {
    test(`AC-003-8 [${channel}] two tabs of ${format === 'EPUB' ? 'an' : 'a'} ${format} book at ${width}: reading positions move to the latest tab's without a prompt, a bookmark renamed in both offers the two choices, and a bookmark or highlight deleted in one tab is not revived by the other`, async () => {
      await positionsBookmarksDeletions(channel, format, viewport);
    });
  }
}
