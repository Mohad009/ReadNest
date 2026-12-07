// AC-003-5 (ANN-02/03/04, READ-03/07; docs/specs/DES-0003-bookmarks-notes-search.md, Behaviour 2-5 and 10, Data
// re-anchoring, I19), a browser journey in Chrome and Edge, at 1280 px and at 360 px: in a TXT book, an English EPUB and
// an Arabic (right-to-left) EPUB, selecting text with the mouse shows the highlight bar near the bottom of the reader;
// Cancel and Escape save nothing; Green saves a green highlight drawn behind the passage; Add note saves a yellow
// highlight and opens its note editor, whose Save keeps the note as plain text; the Notes panel lists both in reading
// order with the quoted passage and the note, and its search filters by quoted text and by note text, ignoring case;
// after reading elsewhere, selecting an entry brings its passage back on screen; after a text size change, a page width
// change and a reload each highlight is still drawn on the same passage. A highlight whose quote is not in the book
// (made over HTTP, as only a damaged or edited record could be) is listed as "Passage not found" and drawn nowhere,
// not even on the text at its stored offsets. A PDF book shows no highlight bar, and its Notes panel says why.
//
// What is drawn is read from the screen: the background behind the passage's text, in the DESIGN.md highlight colour,
// compared with the background behind other words of the same passage (helpers/reader.mjs). The highlights themselves
// come from GET /api/books/:id/annotations. The accessible names relied on are listed in helpers/browser.mjs and
// helpers/reader.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from './helpers/runtime.mjs';
import { fixture, importReady, operationId, sha256 } from './helpers/books.mjs';
import { bodyTextContent, epubPublication, expectData, find, listAnnotations, postAnnotation, quoteAt, tabId } from './helpers/annotations.mjs';
import { CHANNELS, DESKTOP, NARROW, assertNoHorizontalScroll, contentFrame, readerUrl, withBrowserRuntime } from './helpers/browser.mjs';
import {
  activate,
  assertNotDrawn,
  assertPanelShape,
  awaitHighlightDrawn,
  awaitTxtText,
  dominantColour,
  locateText,
  panel,
  scrollTxt,
  selectWithMouse,
  tintedTiles,
  unionRect,
} from './helpers/reader.mjs';

const TXT_P = 'article[aria-label="Book text"] p';
const BAR = ['Yellow', 'Green', 'Blue', 'Add note', 'Cancel'];
const NOTE = 'Zinnia: ask Tomas <b>why</b> & when the letters were cut';
const PDF_NOTICE = 'Highlights and notes are not available for PDF books yet.';

async function contentsTo(page, title) {
  await page.getByRole('button', { name: 'Contents', exact: true }).click();
  await page.getByRole('link', { name: title }).or(page.getByRole('button', { name: title })).first().click();
}

async function awaitAnnotations(ctx, check, what) {
  let listed;
  await waitFor(
    async () => {
      listed = await listAnnotations(ctx.rt, ctx.cookie, ctx.bookId);
      return check(listed);
    },
    { what, timeoutMs: 10_000, intervalMs: 200 },
  );
  return listed;
}

function button(page, name) {
  return page.getByRole('button', { name, exact: true });
}

/** Waits for the highlight bar, and checks it sits in the lower half of the reader (DES-0003 Behaviour 2). */
async function awaitBar(page, what) {
  for (const name of BAR) await button(page, name).first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`${what}: the highlight bar shows ${name}`));
  const box = await button(page, 'Yellow').first().boundingBox();
  assert.ok(box && box.y > page.viewportSize().height / 2, `${what}: the highlight bar is near the bottom of the reader (Yellow at y ${Math.round(box?.y)})`);
}

async function awaitNoBar(page, what) {
  await waitFor(async () => !(await button(page, 'Yellow').first().isVisible()) && !(await button(page, 'Add note').first().isVisible()), { what: `${what}: the highlight bar to go`, timeoutMs: 5000 });
}

/** The saved quote is the selected phrase (a character's leeway at either end, as a mouse selection gives). */
function assertQuote(annotation, phrase, what) {
  const exact = annotation.range.quote.exact.normalize('NFC').trim();
  const core = phrase.split(' ').slice(1, -1).join(' ');
  assert.ok(exact.includes(core) && exact.length <= phrase.length + 4, `${what}: the quote is the selected text (${JSON.stringify(exact)} for ${JSON.stringify(phrase)})`);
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

function notesFilter(notes) {
  return notes.getByRole('searchbox').or(notes.getByRole('textbox', { name: /^(Search|Filter)/i })).first();
}

async function awaitEntries(notes, shown, hidden, what) {
  await waitFor(
    async () => {
      for (const text of shown) if (!(await notes.getByText(text).first().isVisible())) return false;
      for (const text of hidden) if (await notes.getByText(text).first().isVisible()) return false;
      return true;
    },
    { what, timeoutMs: 5000, intervalMs: 150 },
  );
}

/** Per book: how to open it, which passages to highlight (by element), and where to read elsewhere. */
const BOOKS = {
  TXT: {
    name: 'the-long-walk.txt',
    file: 'txt/the-long-walk.txt',
    format: 'txt',
    passage: (n) => ({ selector: TXT_P, startsWith: `Passage ${n}.` }),
    async open(ctx) {
      await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
      await awaitTxtText(ctx.page, 'Passage 1.');
    },
    async elsewhere(ctx) {
      await scrollTxt(ctx.page, 16);
    },
  },
  EPUB: {
    name: 'the-lantern-walk.epub',
    file: 'epub/the-lantern-walk.epub',
    format: 'epub',
    passage: (n) => ({ id: `p${n}` }),
    async open(ctx) {
      await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
      await contentFrame(ctx.page, ctx.rt);
      await waitFor(async () => (await locateText(ctx.page, ctx.rt, { id: 'p3' }))?.found, { what: 'chapter 1 on screen', timeoutMs: 30_000 });
    },
    async elsewhere(ctx) {
      await contentsTo(ctx.page, 'Chapter 3. The hilltop');
    },
  },
  'Arabic EPUB': {
    name: 'arabic-lantern.epub',
    file: 'epub/arabic-lantern.epub',
    format: 'epub',
    passage: (n) => ({ id: `p${n}` }),
    async open(ctx) {
      await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
      await contentFrame(ctx.page, ctx.rt);
      await waitFor(async () => (await locateText(ctx.page, ctx.rt, { id: 'p3' }))?.found, { what: 'chapter 1 on screen', timeoutMs: 30_000 });
    },
    async elsewhere(ctx) {
      await contentsTo(ctx.page, 'الفصل الثاني. الحجارة المنقوشة');
    },
  },
};

/** A phrase of a passage (its third to eighth words, after "Passage N."), and its last words as an undrawn reference. */
async function spots(ctx, spec, n) {
  const where = spec.passage(n);
  const located = await locateText(ctx.page, ctx.rt, where);
  assert.ok(located?.found, `passage ${n} is in the reader`);
  const words = located.text.trim().split(/\s+/);
  const phrase = words.slice(2, 8).join(' ');
  return { n, phrase, core: words.slice(3, 7).join(' '), at: { ...where, exact: phrase }, reference: { ...where, exact: words.slice(-3).join(' ') } };
}

async function changeAppearance(page, change) {
  await openPanel(page, 'Appearance');
  await change();
  await page.waitForTimeout(500);
  await closePanel(page, 'Appearance');
}

async function journey(channel, kind, viewport) {
  const spec = BOOKS[kind];
  await withBrowserRuntime(
    channel,
    async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, spec.name, fixture(spec.file));
      const ctx = { rt, page, cookie, bookId: book.book_id };
      await spec.open(ctx);
      const green = await spots(ctx, spec, 3);
      const yellow = await spots(ctx, spec, 2);

      // Cancel and Escape save nothing.
      await selectWithMouse(page, rt, yellow.at);
      await awaitBar(page, 'a mouse selection');
      await button(page, 'Cancel').first().click();
      await awaitNoBar(page, 'Cancel');
      await selectWithMouse(page, rt, yellow.at);
      await awaitBar(page, 'a second selection');
      await page.keyboard.press('Escape');
      await awaitNoBar(page, 'Escape');
      await page.waitForTimeout(1500);
      assert.deepEqual(await listAnnotations(rt, cookie, ctx.bookId), [], 'Cancel and Escape save no highlight');
      await assertNotDrawn(page, rt, yellow.at, yellow.reference, 'after Cancel');

      // A colour saves a highlight, drawn behind the passage.
      await selectWithMouse(page, rt, green.at);
      await awaitBar(page, 'a selection to colour');
      await button(page, 'Green').first().click();
      const [first] = await awaitAnnotations(ctx, (list) => list.length === 1, 'the green highlight to be saved');
      assert.equal(first.color, 'green');
      assert.equal(first.range.format, spec.format);
      assert.equal(first.note, '', 'a colour alone saves no note');
      assertQuote(first, green.phrase, 'the green highlight');
      await awaitHighlightDrawn(page, rt, green.at, green.reference, 'green', 'the new green highlight');

      // Add note saves a yellow highlight and opens its note editor; Save keeps the note.
      await selectWithMouse(page, rt, yellow.at);
      await awaitBar(page, 'a selection to note');
      await button(page, 'Add note').first().click();
      const added = await awaitAnnotations(ctx, (list) => list.length === 2, 'Add note to save a yellow highlight');
      const noted = added.find((a) => a.id !== first.id);
      assert.equal(noted.color, 'yellow', 'Add note saves a yellow highlight');
      assertQuote(noted, yellow.phrase, 'the noted highlight');
      const editor = page.locator('textarea').filter({ visible: true }).first();
      await editor.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('Add note opens a text area for the note'));
      await editor.fill(NOTE);
      await page.getByRole('button', { name: /^Save( note)?$/ }).first().click();
      const saved = await awaitAnnotations(ctx, (list) => list.some((a) => a.id === noted.id && a.note === NOTE), 'the note to be saved');
      assert.deepEqual(saved.map((a) => a.id), [noted.id, first.id], 'listed in reading order: passage 2 before passage 3');
      await awaitHighlightDrawn(page, rt, yellow.at, yellow.reference, 'yellow', 'the noted highlight');

      // The Notes panel lists both in reading order, with the quote and the note as plain text, and filters them.
      let notes = await openPanel(page, 'Notes');
      await awaitEntries(notes, [green.core, yellow.core], [], 'both highlights listed');
      await notes.getByText('<b>why</b>', { exact: false }).first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => assert.fail('the note is shown as text, its markup as written'));
      const order = await notes.evaluate((el, cores) => cores.map((c) => el.textContent.indexOf(c)), [yellow.core, green.core]);
      assert.ok(order[0] >= 0 && order[1] >= 0 && order[0] < order[1], `the Notes panel lists passage 2 before passage 3 (${order})`);
      const filter = notesFilter(notes);
      await filter.waitFor({ state: 'visible', timeout: 5000 }).catch(() => assert.fail('the Notes panel has a search field'));
      await filter.fill(green.core.split(' ').slice(0, 2).join(' ').toUpperCase());
      await awaitEntries(notes, [green.core], [yellow.core], 'filtering by quoted text, in another case');
      await filter.fill('zinnia');
      await awaitEntries(notes, [yellow.core], [green.core], 'filtering by note text');
      await filter.fill('');
      await awaitEntries(notes, [green.core, yellow.core], [], 'a cleared filter lists both');

      // Read elsewhere; selecting an entry brings its passage back.
      await closePanel(page, 'Notes');
      await spec.elsewhere(ctx);
      await waitFor(async () => !(await locateText(page, rt, yellow.at))?.onScreen, { what: 'passage 2 to leave the screen', timeoutMs: 15_000 });
      notes = await openPanel(page, 'Notes');
      await notes.getByText(yellow.core).first().click();
      await waitFor(async () => (await locateText(page, rt, yellow.at))?.onScreen, { what: 'the noted passage on screen after selecting its entry', timeoutMs: 15_000 });
      await closePanel(page, 'Notes');
      await awaitHighlightDrawn(page, rt, yellow.at, yellow.reference, 'yellow', 'the noted highlight after selecting its entry');
      await awaitHighlightDrawn(page, rt, green.at, green.reference, 'green', 'the green highlight after selecting an entry');

      // Re-anchoring: a text size change, a page width change and a reload keep each highlight on its passage.
      await changeAppearance(page, async () => {
        await page.getByLabel('Text size').focus();
        for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp');
      });
      await awaitHighlightDrawn(page, rt, yellow.at, yellow.reference, 'yellow', 'the noted highlight after a larger text size');
      await awaitHighlightDrawn(page, rt, green.at, green.reference, 'green', 'the green highlight after a larger text size');
      await changeAppearance(page, async () => {
        const widths = page.getByRole('radiogroup', { name: 'Page width' });
        const target = (await widths.getByRole('radio', { name: 'Wide' }).isChecked()) ? 'Narrow' : 'Wide';
        await widths.getByRole('radio', { name: target }).check();
      });
      await awaitHighlightDrawn(page, rt, yellow.at, yellow.reference, 'yellow', 'the noted highlight after a page width change');
      await awaitHighlightDrawn(page, rt, green.at, green.reference, 'green', 'the green highlight after a page width change');
      await page.reload();
      await spec.open(ctx);
      await awaitHighlightDrawn(page, rt, yellow.at, yellow.reference, 'yellow', 'the noted highlight after a reload');
      await awaitHighlightDrawn(page, rt, green.at, green.reference, 'green', 'the green highlight after a reload');
      assert.deepEqual(
        (await listAnnotations(rt, cookie, ctx.bookId)).map((a) => [a.id, a.color, a.note, a.range]),
        saved.map((a) => [a.id, a.color, a.note, a.range]),
        'the stored highlights are unchanged: the reader never rewrites a range',
      );
    },
    { viewport },
  );
}

for (const channel of CHANNELS) {
  for (const kind of Object.keys(BOOKS)) {
    for (const [width, viewport] of [['1280 px', DESKTOP], ['360 px', NARROW]]) {
      test(`AC-003-5 [${channel}] in the ${kind} book at ${width}, a selection shows the highlight bar, Cancel saves nothing, a colour and a note are saved, listed, filtered and gone to from the Notes panel, and stay on their passages after a text size change, a page width change and a reload`, async () => {
        await journey(channel, kind, viewport);
      });
    }
  }

  test(`AC-003-5 [${channel}] a highlight whose quote is not in the book is listed as Passage not found and drawn nowhere, not even at its stored offsets (I19)`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const bytes = fixture('epub/the-lantern-walk.epub');
      const book = await importReady(rt, cookie, 'the-lantern-walk.epub', bytes);
      const contentVersion = sha256(bytes);
      const publication = await epubPublication(rt, cookie, book.book_id);
      const href = publication.hrefs.find((h) => /chapter-2/.test(h));
      assert.ok(href, 'chapter 2 is in the reading order');
      const text = bodyTextContent(await publication.resource(href));
      const tab = tabId();
      const lostAt = find(text, 'Passage 61.');
      const lostExact = 'Words that are nowhere in this book: quokka, zebra and wombat.';
      const lostRange = { start: lostAt.start, end: lostAt.start + lostExact.length }; // as long as its quote
      const lost = {
        format: 'epub',
        schema_version: 1,
        content_version: contentVersion,
        href,
        progression: lostRange.start / text.length,
        range: lostRange,
        quote: { ...quoteAt(text, lostRange.start, lostRange.end), exact: lostExact },
      };
      expectData(await postAnnotation(rt, cookie, book.book_id, { operation_id: operationId('lost'), tab_id: tab, range: lost, color: 'blue', note: 'A note on a lost passage' }), 201, 'the unresolvable highlight');
      const p62 = find(text, 'Passage 62.');
      const words = text.slice(p62.start, p62.start + 200).split(/\s+/);
      const phrase = words.slice(2, 8).join(' ');
      const kept = find(text, phrase, p62.start);
      expectData(
        await postAnnotation(rt, cookie, book.book_id, {
          operation_id: operationId('kept'),
          tab_id: tab,
          range: { format: 'epub', schema_version: 1, content_version: contentVersion, href, progression: kept.start / text.length, range: kept, quote: quoteAt(text, kept.start, kept.end) },
          color: 'green',
          note: '',
        }),
        201,
        'the resolvable highlight',
      );

      await page.goto(readerUrl(rt, book.book_id));
      await contentFrame(page, rt);
      const notes = await openPanel(page, 'Notes');
      await notes.getByText('A note on a lost passage').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('the unresolved highlight is listed'));
      await notes.getByText('Passage not found').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('the unresolved highlight says "Passage not found"'));
      assert.equal(await notes.getByText('Passage not found').count(), 1, 'only the unresolved highlight says "Passage not found"');
      await closePanel(page, 'Notes');

      await contentsTo(page, 'Chapter 2. The lettered stones');
      await closePanel(page, 'Contents'); // nothing of the app's own over the page while it is read for colour
      await waitFor(async () => (await locateText(page, rt, { id: 'p61' }))?.onScreen, { what: 'passage 61 on screen', timeoutMs: 15_000 });
      const keptAt = { id: 'p62', exact: phrase };
      const reference = { id: 'p62', exact: words.slice(8, 11).join(' ') };
      await awaitHighlightDrawn(page, rt, keptAt, reference, 'green', 'the resolvable highlight');
      const storedText = text.slice(lostRange.start, lostRange.end).trim();
      const p61Words = text.slice(lostAt.start, p62.start).trim().split(/\s+/);
      await assertNotDrawn(page, rt, { id: 'p61', exact: storedText }, { id: 'p61', exact: p61Words.slice(-3).join(' ') }, 'the text at the unresolved highlight’s stored offsets');
      const frameBox = await page.locator('iframe[title="Book content"]').boundingBox();
      const area = { x: frameBox.x, y: Math.max(frameBox.y, 64), width: frameBox.width, height: Math.min(frameBox.height, page.viewportSize().height - 64 - 48) };
      const background = await dominantColour(page, area);
      const keptBox = unionRect((await locateText(page, rt, keptAt)).rects);
      const stray = (await tintedTiles(page, area, background)).filter(
        (t) => t.x + t.width < keptBox.x - 8 || t.x > keptBox.x + keptBox.width + 8 || t.y + t.height < keptBox.y - 8 || t.y > keptBox.y + keptBox.height + 8,
      );
      assert.deepEqual(stray.map((t) => [t.x, t.y]), [], 'nothing but the resolvable highlight is drawn on the page');
    });
  });

  test(`AC-003-5 [${channel}] a PDF book shows no highlight bar for a selection, and its Notes panel says highlights and notes are not available for PDF books yet`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-river-notebook.pdf', fixture('pdf/the-river-notebook.pdf'));
      await page.goto(readerUrl(rt, book.book_id));
      await contentFrame(page, rt);
      const where = { selector: 'span', contains: 'The river kept', exact: 'The river kept its own notebook' };
      await waitFor(async () => (await locateText(page, rt, where))?.onScreen, { what: 'the PDF text layer on screen', timeoutMs: 30_000 });
      await selectWithMouse(page, rt, where);
      await page.waitForTimeout(2000);
      for (const name of BAR.slice(0, 4)) assert.equal(await button(page, name).filter({ visible: true }).count(), 0, `no ${name} button for a PDF selection`);
      const notes = await openPanel(page, 'Notes');
      await notes.getByText(PDF_NOTICE).first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`the Notes panel says "${PDF_NOTICE}"`));
      assert.deepEqual(await listAnnotations(rt, cookie, book.book_id), [], 'nothing is saved');
    });
  });
}
