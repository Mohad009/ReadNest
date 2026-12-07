// AC-003-6 (READ-06, FORMATS.md; docs/specs/DES-0003-bookmarks-notes-search.md, Behaviour 6 and 10, Frame messages,
// I20), a browser journey in Chrome and Edge: searching a TXT book, an EPUB and a text PDF shows the match count and
// each result in its context (at most 60 characters on each side, with the chapter title in an EPUB); choosing a
// result, Next and Previous move the reader to each match and mark it until the search closes; a query with no match
// says "No matches for …"; none of this saves a reading position until the reader moves by itself (at 1280 px, and at
// 360 px without sideways scrolling). An Arabic query without diacritics or tatweel finds the words written with
// them, in the Arabic EPUB and the Arabic TXT. A search of the largest fixture (a 10 MiB, 1,000-chapter EPUB, the
// TESTING.md workload) runs while the reader scrolls, and typing a new query or closing the search cancels it. An
// image-only PDF says it has no searchable text.
//
// Where the reader is comes from the screen (the match's text inside the window) and from the position it saves
// (GET /api/books/:id/progress); a mark is a background behind the match's text unlike the one behind other words of
// the same passage, read from the screen (helpers/reader.mjs). The expected counts and contexts come from the book's
// own text: GET /api/books/:id/text for TXT, the prepared resources for an EPUB. The accessible names relied on are
// listed in helpers/browser.mjs and helpers/reader.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from './helpers/runtime.mjs';
import { corpus, fixture, getProgress, importReady } from './helpers/books.mjs';
import { bodyTextContent, epubPublication, txtText } from './helpers/annotations.mjs';
import { CHANNELS, DESKTOP, NARROW, assertNoHorizontalScroll, contentFrame, firstVisibleParagraph, readerUrl, scrollBook, withBrowserRuntime } from './helpers/browser.mjs';
import { activate, assertNotDrawn, awaitMarked, awaitTxtText, locateText, panel, scrollTxt } from './helpers/reader.mjs';

const TXT_P = 'article[aria-label="Book text"] p';
const SAVE_WAIT_MS = 20_000; // READ-10 saves at most every 5 s; allow for a slow CI runner
const QUIET_MS = 7000; // longer than READ-10's save interval: a save would have landed

/** The search UI: a panel named "Search" or a search landmark (helpers/reader.mjs). */
function searchUi(page) {
  return panel(page, 'Search').or(page.getByRole('search')).first();
}

function searchField(page) {
  const ui = searchUi(page);
  return ui.getByRole('searchbox').or(ui.getByRole('textbox', { name: /^Search/i })).first();
}

async function openSearch(page) {
  const field = searchField(page);
  if (!(await field.isVisible())) {
    await activate(page, 'pointer', 'Search', { what: 'the Search button' });
    await field.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('Search opens a search field'));
  }
  if (page.viewportSize().width < 768) await assertNoHorizontalScroll(page, 'the search at 360 px');
  return searchUi(page);
}

async function runSearch(page, query) {
  const field = searchField(page);
  await field.fill(query);
  await field.press('Enter');
}

async function closeSearch(page) {
  const ui = searchUi(page);
  const close = ui.getByRole('button', { name: /^Close\b/i }).first();
  if (await close.isVisible()) await close.click();
  else await searchField(page).press('Escape');
  await searchField(page).waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail('the search closes'));
}

function countText(n) {
  return new RegExp(`(^|\\D)${n.toLocaleString('en-US')} match${n === 1 ? '' : 'es'}\\b`);
}

async function awaitCount(page, n, what, timeout = 30_000) {
  await searchUi(page).getByText(countText(n)).first().waitFor({ state: 'visible', timeout }).catch(() => assert.fail(`${what}: the search shows "${n.toLocaleString('en-US')} match${n === 1 ? '' : 'es'}"`));
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function noMatches(page, query) {
  return searchUi(page).getByText(new RegExp(`No matches for\\W*${escapeRegExp(query)}`)).first();
}

async function searchRunning(page) {
  const ui = searchUi(page);
  if (!(await ui.isVisible())) return false;
  if ((await ui.getAttribute('aria-busy')) === 'true') return true;
  return (await ui.getByRole('progressbar').or(ui.locator('[aria-busy="true"], progress')).or(ui.getByText(/Searching/i)).filter({ visible: true }).count()) > 0;
}

/** The result whose text matches `pattern`, and the text of its entry (the result's button, link, option or item). */
async function result(page, pattern) {
  const found = searchUi(page).getByText(pattern).first();
  await found.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`a result shows ${pattern}`));
  const text = await found.evaluate((el) => (el.closest('li, button, a, [role="option"], [role="listitem"]') ?? el).textContent);
  return { locator: found, text: text.replace(/\s+/g, ' ') };
}

/** At 360 px the search sheet may give way to the page once a match is shown; Search brings it back. */
async function ensureSearchOpen(page) {
  if (!(await searchField(page).isVisible())) await openSearch(page);
}

async function step(page, which) {
  const name = which === 'Next' ? /^Next( match| result)?$/i : /^Previous( match| result)?$/i;
  await ensureSearchOpen(page);
  await activate(page, 'pointer', name, { within: searchUi(page), what: which });
}

/** Asserts the result entry shows the match with the book's text after it, and nothing from 70 or more characters before. */
function assertContext(entry, bookText, index, query, what) {
  const collapse = (s) => s.replace(/\s+/g, ' ').trim();
  const after = collapse(bookText.slice(index + query.length, index + query.length + 20));
  assert.ok(entry.text.includes(after), `${what}: the result shows the text after the match (${JSON.stringify(after)} in ${JSON.stringify(entry.text)})`);
  const far = collapse(bookText.slice(Math.max(0, index - 100), Math.max(0, index - 70)));
  if (far.length >= 12) assert.ok(!entry.text.includes(far), `${what}: the context stops within 60 characters before the match`);
}

function occurrences(text, query) {
  const out = [];
  const lower = text.toLowerCase();
  for (let i = lower.indexOf(query.toLowerCase()); i >= 0; i = lower.indexOf(query.toLowerCase(), i + 1)) out.push(i);
  return out;
}

async function settledProgress(ctx) {
  await ctx.page.waitForTimeout(QUIET_MS);
  return getProgress(ctx.rt, ctx.cookie, ctx.bookId);
}

async function awaitMovedSave(ctx, before, what) {
  await waitFor(
    async () => {
      const now = await getProgress(ctx.rt, ctx.cookie, ctx.bookId);
      return Boolean(now?.locator) && (!before || now.revision > before.revision);
    },
    { what, timeoutMs: SAVE_WAIT_MS, intervalMs: 250 },
  );
}

/**
 * Per format: the file, how to open it, the query, where the reader shows match k (by the passage that holds it),
 * an undrawn reference in that passage, the matches' passages in order, how the reader moves by itself, and the book
 * text the counts and contexts come from.
 */
const FORMATS = {
  TXT: {
    name: 'the-long-walk.txt',
    file: 'txt/the-long-walk.txt',
    query: 'Passage 12',
    passages: ['12', '120', '121', '122', '123', '124', '125', '126', '127', '128', '129'],
    at: (p) => ({ selector: TXT_P, startsWith: `Passage ${p}.`, exact: 'Passage 12' }),
    result: (p) => new RegExp(`Passage ${p}\\b`),
    async reference(ctx, p) {
      const words = (await locateText(ctx.page, ctx.rt, { selector: TXT_P, startsWith: `Passage ${p}.` })).text.trim().split(/\s+/);
      return { selector: TXT_P, startsWith: `Passage ${p}.`, exact: words.slice(-3).join(' ') };
    },
    async open(ctx) {
      await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
      await awaitTxtText(ctx.page, 'Passage 1.');
    },
    async bookText(ctx) {
      return txtText(ctx.rt, ctx.cookie, ctx.bookId);
    },
    async move(ctx) {
      await scrollTxt(ctx.page, 3);
    },
  },
  EPUB: {
    name: 'the-lantern-walk.epub',
    file: 'epub/the-lantern-walk.epub',
    query: 'Passage 12',
    passages: ['12', '120', '121', '122', '123', '124', '125', '126', '127', '128', '129'],
    label: 'Chapter 3. The hilltop',
    at: (p) => ({ id: `p${p}`, exact: 'Passage 12' }),
    result: (p) => new RegExp(`Passage ${p}\\b`),
    async reference(ctx, p) {
      const words = (await locateText(ctx.page, ctx.rt, { id: `p${p}` })).text.trim().split(/\s+/);
      return { id: `p${p}`, exact: words.slice(-3).join(' ') };
    },
    async open(ctx) {
      await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
      await contentFrame(ctx.page, ctx.rt);
      await waitFor(async () => (await firstVisibleParagraph(ctx.page, ctx.rt)) !== null, { what: 'book text on screen', timeoutMs: 30_000 });
    },
    async bookText(ctx) {
      const publication = await epubPublication(ctx.rt, ctx.cookie, ctx.bookId);
      const texts = [];
      for (const href of publication.hrefs) texts.push(bodyTextContent(await publication.resource(href)));
      return texts.join('\n');
    },
    async move(ctx) {
      await scrollBook(ctx.page, 3);
    },
  },
  PDF: {
    name: 'the-river-notebook.pdf',
    file: 'pdf/the-river-notebook.pdf',
    query: 'Chapter',
    passages: ['1', '2', '3'],
    at: (p) => ({ selector: 'span', contains: corpus.RIVER_OUTLINE[Number(p) - 1], exact: 'Chapter' }),
    result: (p) => new RegExp(escapeRegExp(corpus.RIVER_OUTLINE[Number(p) - 1].slice('Chapter '.length))),
    async reference(ctx, p) {
      return { selector: 'span', contains: `${p}.2 `, exact: `${p}.2` };
    },
    async open(ctx) {
      await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
      await contentFrame(ctx.page, ctx.rt);
      await waitFor(async () => (await locateText(ctx.page, ctx.rt, { selector: 'span', contains: corpus.RIVER_OUTLINE[0] }))?.onScreen, { what: 'page 1 on screen', timeoutMs: 30_000 });
    },
    async bookText() {
      return corpus.RIVER_OUTLINE.join('\n');
    },
    async move(ctx) {
      await scrollBook(ctx.page, 3);
    },
    async onPage(ctx, p) {
      assert.equal(await ctx.page.getByLabel('Page number').inputValue(), p, `the page field shows page ${p}`);
    },
  },
};

async function journey(channel, format, viewport) {
  const spec = FORMATS[format];
  const marks = viewport.width >= 1024; // at 360 px the search sheet covers the page, so only the place is checked
  await withBrowserRuntime(
    channel,
    async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, spec.name, fixture(spec.file));
      const ctx = { rt, page, cookie, bookId: book.book_id };
      await spec.open(ctx);
      const text = await spec.bookText(ctx);
      const found = occurrences(text, spec.query);
      assert.equal(found.length, spec.passages.length, `the fixture holds ${spec.passages.length} matches of ${spec.query}`);
      const before = await settledProgress(ctx);

      async function shows(k, what) {
        const p = spec.passages[k];
        await waitFor(async () => (await locateText(page, rt, spec.at(p)))?.onScreen, { what: `${what}: match ${k + 1} (passage ${p}) on screen`, timeoutMs: 15_000 });
        if (spec.onPage) await spec.onPage(ctx, p);
        if (marks) await awaitMarked(page, rt, spec.at(p), await spec.reference(ctx, p), `${what}: match ${k + 1}`);
      }

      // The count and the results in context.
      await openSearch(page);
      await runSearch(page, spec.query.toLowerCase());
      await awaitCount(page, found.length, 'a lower-case query');
      const late = Math.min(spec.passages.length - 1, 6);
      const lateEntry = await result(page, spec.result(spec.passages[late]));
      if (format !== 'PDF') {
        assertContext(lateEntry, text, found[late], spec.query, `result ${late + 1}`);
        if (spec.label) assert.ok(lateEntry.text.includes(spec.label) || (await searchUi(page).textContent()).includes(spec.label), `the result shows its chapter title (${spec.label})`);
      }

      // Choosing a result, Next and Previous move the reader to each match and mark it.
      const firstEntry = await result(page, spec.result(spec.passages[0]));
      await firstEntry.locator.click();
      await shows(0, 'choosing the first result');
      await step(page, 'Next');
      await shows(1, 'Next');
      await step(page, 'Next');
      await shows(2, 'Next again');
      await step(page, 'Previous');
      await shows(1, 'Previous');
      await ensureSearchOpen(page);
      await lateEntry.locator.click();
      await shows(late, `choosing result ${late + 1}`);

      // None of it saved a position; the mark goes with the search.
      await page.waitForTimeout(QUIET_MS);
      assert.deepEqual(await getProgress(rt, cookie, ctx.bookId), before, 'searching and showing results saved no reading position (I20)');
      if (await searchField(page).isVisible()) await closeSearch(page);
      if (marks) await assertNotDrawn(page, rt, spec.at(spec.passages[late]), await spec.reference(ctx, spec.passages[late]), 'the match once the search is closed');

      // A query with no match says so.
      await openSearch(page);
      await runSearch(page, 'quokka lantern');
      await noMatches(page, 'quokka lantern').waitFor({ state: 'visible', timeout: 30_000 }).catch(() => assert.fail('a query with no match says "No matches for quokka lantern"'));
      await closeSearch(page);

      // The reader's own move saves.
      assert.deepEqual(await getProgress(rt, cookie, ctx.bookId), before, 'a search with no match saved no reading position');
      await spec.move(ctx);
      await awaitMovedSave(ctx, before, 'the reader’s own move to save a position');
    },
    { viewport },
  );
}

for (const channel of CHANNELS) {
  for (const format of Object.keys(FORMATS)) {
    test(`AC-003-6 [${channel}] searching ${format === 'EPUB' ? 'an' : 'a'} ${format} book at 1280 px shows the count and results in context, choosing a result, Next and Previous move to each match and mark it, no match says so, and no position is saved until the reader moves`, async () => {
      await journey(channel, format, DESKTOP);
    });

    test(`AC-003-6 [${channel}] searching ${format === 'EPUB' ? 'an' : 'a'} ${format} book at 360 px shows the count and results in context without sideways scrolling, choosing a result, Next and Previous move to each match, no match says so, and no position is saved until the reader moves`, async () => {
      await journey(channel, format, NARROW);
    });
  }

  for (const [kind, file, open, at] of [
    [
      'Arabic EPUB',
      'epub/arabic-lantern.epub',
      async (ctx) => {
        await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
        await contentFrame(ctx.page, ctx.rt);
        await waitFor(async () => (await firstVisibleParagraph(ctx.page, ctx.rt)) !== null, { what: 'book text on screen', timeoutMs: 30_000 });
      },
      (exact) => ({ id: 'diacritics', exact }),
    ],
    [
      'Arabic TXT',
      'txt/arabic-sample.txt',
      async (ctx) => {
        await ctx.page.goto(readerUrl(ctx.rt, ctx.bookId));
        await awaitTxtText(ctx.page);
      },
      (exact) => ({ selector: TXT_P, startsWith: corpus.ARABIC_DIACRITICS_PASSAGE.slice(0, 12), exact }),
    ],
  ]) {
    test(`AC-003-6 [${channel}] in the ${kind}, a query without diacritics or tatweel finds the words written with them`, async () => {
      await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
        const book = await importReady(rt, cookie, file.split('/')[1], fixture(file));
        const ctx = { rt, page, cookie, bookId: book.book_id };
        await open(ctx);
        const lastWord = corpus.ARABIC_DIACRITICS_PASSAGE.split(' ').at(-1);
        await openSearch(page);
        for (const { query, written, matches } of corpus.ARABIC_SEARCH) {
          await runSearch(page, query);
          await awaitCount(page, matches, `the query ${query}`);
          const entry = await result(page, written.replace(/[ً-ٰٟ]+$/u, ''));
          assert.ok(entry.text.normalize('NFC').includes(written.replace(/[ً-ٰٟ]+$/u, '')), `the result shows the word as the book writes it (${written})`);
          await entry.locator.click();
          await waitFor(async () => (await locateText(page, rt, at(written)))?.onScreen, { what: `${written} on screen`, timeoutMs: 15_000 });
          await awaitMarked(page, rt, at(written), at(lastWord), `the match for ${query}`);
        }
      });
    });
  }

  test(`AC-003-6 [${channel}] a search of the largest fixture runs while the reader scrolls, and typing a new query or closing the search cancels it`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'the-long-lantern-walk.epub', corpus.heavyEpub(1000, 4));
      await page.goto(readerUrl(rt, book.book_id));
      await contentFrame(page, rt);
      await waitFor(async () => (await firstVisibleParagraph(page, rt)) !== null, { what: 'book text on screen', timeoutMs: 30_000 });
      await openSearch(page);

      // It runs in steps that yield: the reader scrolls while it runs.
      const started = Date.now();
      await runSearch(page, 'zebra');
      await waitFor(() => searchRunning(page), { what: 'the search to show it is running', timeoutMs: 10_000 });
      const passage = await firstVisibleParagraph(page, rt);
      await scrollBook(page, 4);
      await waitFor(async () => (await firstVisibleParagraph(page, rt)) !== passage, { what: 'the reader to scroll while the search runs', timeoutMs: 5000 });
      assert.ok(await searchRunning(page), 'the search was still running while the reader scrolled');
      await noMatches(page, 'zebra').waitFor({ state: 'visible', timeout: 240_000 }).catch(() => assert.fail('the whole search ends with "No matches for zebra"'));
      const full = Date.now() - started;

      // Typing a new query cancels the running one: it never reports.
      await runSearch(page, 'quokka');
      await waitFor(() => searchRunning(page), { what: 'the second search to run', timeoutMs: 10_000 });
      await runSearch(page, 'wombat');
      const watchUntil = Date.now() + full + 5000;
      while (Date.now() < watchUntil) {
        assert.equal(await noMatches(page, 'quokka').isVisible(), false, 'the replaced search never reports its result');
        await page.waitForTimeout(250);
      }
      await noMatches(page, 'wombat').waitFor({ state: 'visible', timeout: full * 2 + 30_000 }).catch(() => assert.fail('the new query runs to its end'));

      // Closing the search cancels it, and the reader keeps working.
      await runSearch(page, 'ibex');
      await waitFor(() => searchRunning(page), { what: 'the third search to run', timeoutMs: 10_000 });
      await closeSearch(page);
      await waitFor(async () => !(await searchRunning(page)), { what: 'nothing to show a running search once it is closed', timeoutMs: 3000 });
      const now = await firstVisibleParagraph(page, rt);
      await scrollBook(page, 4);
      await waitFor(async () => (await firstVisibleParagraph(page, rt)) !== now, { what: 'the reader to scroll after the search is closed', timeoutMs: 5000 });
    });
  });

  test(`AC-003-6 [${channel}] an image-only PDF says it has no searchable text`, async () => {
    await withBrowserRuntime(channel, async ({ rt, page, cookie }) => {
      const book = await importReady(rt, cookie, 'pictures-of-the-weir.pdf', fixture('pdf/pictures-of-the-weir.pdf'));
      await page.goto(readerUrl(rt, book.book_id));
      await contentFrame(page, rt);
      const search = page.getByRole('button', { name: 'Search', exact: true }).first();
      await search.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail('the toolbar has Search'));
      if (await search.isEnabled()) await search.click();
      await page.getByText('This PDF has no searchable text.').first().waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('the reader says "This PDF has no searchable text."'));
      assert.equal(await searchField(page).isVisible(), false, 'there is no search field for an image-only PDF');
    });
  });
}
