// Shared helpers for M-0004's browser journeys (AC-004-5 to AC-004-7; docs/specs/DES-0004-library-organisation-and-deletion.md,
// Behaviour 1-7 and UI states; docs/design/DESIGN.md Library, Components and behavior). Built on helpers/browser.mjs
// (D-033: playwright-core drives the installed Chrome and Edge). The accessible names the library screen must provide, which
// the tasks that build it (T-0027, T-0028) keep:
//   navigation "Library": the sidebar at 1024 px and wider; below that a drawer opened by a button named Menu (or "Open
//     menu", "Open navigation"), which Escape closes. It holds links named Continue Reading, All Books, Favorites, To Read,
//     Reading, Finished (a link's name may carry a count after it), one link per collection named by the collection, and
//     a button New collection. The selected view's link has aria-current="page". The address is /?view=favorites and
//     /?view=collection&id=<id>.
//   the shelf: a list named "Books" (grid and list alike) whose direct children are the books; each holds the title, the
//     author, the format (TXT, EPUB, PDF) and a link to the reader; the list row also holds the status and when it was
//     last opened. Each holds a button or link named Details (directly, or in a menu opened by a button named "More
//     actions", "Actions" or "Menu" inside it). Continue Reading, when shown above the shelf, is another list.
//   a search field (searchbox, or a textbox) whose name starts "Search"; selects (comboboxes) named Format, Status and Sort
//     whose first option of Format and Status starts "All"; the options are TXT, EPUB, PDF; To Read, Reading, Finished; Title,
//     Author, Last opened, Date added. Below 1024 px they may sit behind a button named Filters. Buttons or radios named
//     Grid and List; "No books match" with a button Clear filters.
//   Details, a view of the book that replaces the library: a heading with the title, a button Back, buttons Edit details and
//     Use original details (in the view or in the Edit details dialog), a control named Status (a select or radios), a
//     control named Favorite (a checkbox, a switch or a button), a group of checkboxes named by the collections, and the
//     text of the title, author and format. The saved state shows "Saved to this PC".
//   dialogs (role dialog or alertdialog) named New collection (textbox Name, button Create), Edit details (textboxes Title and
//     Author, button Save), Rename collection (textbox Name, button Save) and Delete collection (button Delete collection);
//     a collection's view has buttons Rename collection and Delete collection. Every dialog has a button Cancel or Close.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { WEB_DIR, request, startRuntime, waitFor } from './runtime.mjs';

const requireFromWeb = createRequire(path.join(WEB_DIR, 'package.json'));
const { chromium } = requireFromWeb('playwright-core');

export const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const squash = (text) => text.replace(/\s+/g, ' ').trim();

/**
 * withBrowserRuntime (helpers/browser.mjs), plus ctx.restart(): the runtime is stopped and started again on the same data
 * folder (a new port, so the browser's own storage for the old address is out of reach), and the browser signs in again
 * through the new launch link. ctx.rt and ctx.cookie always hold the current ones.
 */
export async function withRestartableBrowserRuntime(channel, body, { viewport }) {
  const ctx = { rt: await startRuntime(), cookie: '' };
  let browser;
  try {
    browser = await chromium.launch({ channel, headless: true });
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    Object.assign(ctx, { browser, context, page });
    ctx.signIn = async () => {
      await page.goto(`${ctx.rt.origin}/launch/${ctx.rt.launchToken}`);
      await page.waitForURL(`${ctx.rt.origin}/`);
      const session = (await context.cookies(`${ctx.rt.origin}/`)).find((c) => c.name === 'readnest_session');
      assert.ok(session, 'the browser holds the session cookie');
      ctx.cookie = `readnest_session=${session.value}`;
    };
    ctx.restart = async () => {
      const dataDir = ctx.rt.dataDir;
      await ctx.rt.stop({ keepData: true });
      ctx.rt = await startRuntime({ dataDir });
      await ctx.signIn();
    };
    await ctx.signIn();
    return await body(ctx);
  } finally {
    await browser?.close().catch(() => {});
    await ctx.rt.stop();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The sidebar and its views
// ---------------------------------------------------------------------------------------------------------------

export const isNarrow = (page) => page.viewportSize().width < 1024;
export const nav = (page) => page.getByRole('navigation', { name: 'Library', exact: true }).first();

/** Opens the drawer below 1024 px (the sidebar is always open above it). */
export async function openNav(page) {
  if (await nav(page).isVisible()) return;
  const menu = page.getByRole('button', { name: /^(Menu|Open menu|Open navigation)$/i }).first();
  await menu.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`at ${page.viewportSize().width} px the navigation is a drawer opened by a button named Menu`));
  await menu.click();
  await nav(page).waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('Menu opens the navigation drawer'));
}

/** The link of a view in the navigation (a RegExp for its name; a link's name may carry a count after it). */
export async function viewLink(page, name, what = String(name)) {
  await openNav(page);
  const link = nav(page).getByRole('link', { name }).first();
  await link.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`the navigation has a link named ${what}`));
  return link;
}

export async function goView(page, name, what) {
  await (await viewLink(page, name, what)).click();
}

export const VIEWS = {
  continue: /^Continue Reading\b/i,
  all: /^All Books\b/i,
  favorites: /^Favou?rites\b/i,
  toRead: /^To Read\b/i,
  reading: /^Reading\b/i,
  finished: /^Finished\b/i,
};
export const collectionLink = (name) => new RegExp(`^${escapeRe(name)}(\\s+\\d+)?$`);

/** Waits until the view named by `name` is the selected one (aria-current="page" on its link). */
export async function awaitSelected(page, name, what) {
  await openNav(page);
  await waitFor(async () => (await nav(page).getByRole('link', { name }).first().getAttribute('aria-current')) === 'page', { what: `${what} to be the selected view`, timeoutMs: 10_000 }).catch(() =>
    assert.fail(`${what} is the selected view (aria-current="page" on its link)`),
  );
  if (isNarrow(page)) await page.keyboard.press('Escape'); // the drawer, if still open
}

// ---------------------------------------------------------------------------------------------------------------
// The shelf
// ---------------------------------------------------------------------------------------------------------------

const ITEM = ':scope > li, :scope > [role="listitem"]';
export const shelf = (page) => page.getByRole('list', { name: 'Books', exact: true }).first();
const items = (page) => shelf(page).locator(ITEM);

/** One entry per book on the shelf, in order: the first of `titles` its text holds (else its text). */
export async function shelfOrder(page, titles) {
  if ((await page.getByRole('list', { name: 'Books', exact: true }).count()) === 0) return [];
  const texts = (await items(page).allInnerTexts()).map(squash);
  return texts.map((text) => titles.find((title) => text.includes(title)) ?? text);
}

/** Waits until the shelf lists exactly these books (any order, or `ordered`). */
export async function awaitShelf(page, titles, want, what, { ordered = false } = {}) {
  const same = (got) => (ordered ? JSON.stringify(got) === JSON.stringify(want) : got.length === want.length && [...got].sort().join('\n') === [...want].sort().join('\n'));
  let got = [];
  try {
    await waitFor(async () => same((got = await shelfOrder(page, titles))), { what, timeoutMs: 15_000, intervalMs: 150 });
  } catch {
    assert.fail(`${what}: the shelf lists ${JSON.stringify(want)}${ordered ? ' in that order' : ''} (it lists ${JSON.stringify(got)})`);
  }
}

/** 'grid' when the first two books sit side by side, 'list' when one is under the other. */
export async function layoutOf(page) {
  const boxes = [];
  for (const item of (await items(page).all()).slice(0, 2)) boxes.push(await item.boundingBox());
  if (boxes.length < 2 || boxes.some((box) => !box)) return null;
  const [a, b] = boxes;
  if (Math.abs(a.y - b.y) < 8 && Math.abs(b.x - a.x) > 20) return 'grid';
  if (Math.abs(a.x - b.x) < 8 && b.y > a.y + 8) return 'list';
  return null;
}

const toggle = (page, label) => page.getByRole('radio', { name: new RegExp(`^${label}\\b`, 'i') }).or(page.getByRole('button', { name: new RegExp(`^${label}\\b`, 'i') })).first();

export async function chooseLayout(page, label) {
  const control = toggle(page, label);
  await control.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`the library has a ${label} control`));
  await control.click();
}

/** Opens the filters panel below 1024 px when the controls sit behind a button named Filters. */
async function revealControls(page) {
  if (await page.getByRole('combobox', { name: /^Format\b/i }).first().isVisible()) return;
  const filters = page.getByRole('button', { name: /^(Filters?|Filter and sort|Sort and filter)\b/i }).first();
  if (await filters.isVisible()) await filters.click();
}

/** Picks the option of the select named `name` whose text matches `option`. */
export async function choose(page, name, option) {
  await revealControls(page);
  const select = page.getByRole('combobox', { name }).first();
  await select.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`the library has a select named ${name}`));
  const options = await select.locator('option').evaluateAll((els) => els.map((e) => [e.value, (e.textContent || '').trim()]));
  const hit = options.find(([, text]) => option.test(text));
  assert.ok(hit, `${name} offers ${option} (offers ${options.map((o) => o[1]).join(', ')})`);
  await select.selectOption(hit[0]);
}

/** The text of the selected option of the select named `name`. */
export async function chosen(page, name) {
  await revealControls(page);
  const select = page.getByRole('combobox', { name }).first();
  await select.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`the library has a select named ${name}`));
  return select.evaluate((el) => (el.selectedOptions[0]?.textContent || '').trim());
}

export const searchField = (page) => page.getByRole('searchbox', { name: /^Search/i }).or(page.getByRole('textbox', { name: /^Search/i })).first();

export async function searchFor(page, text) {
  const field = searchField(page);
  await field.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('the library has a search field named Search'));
  await field.fill(text);
}

/** The user's preferences as the runtime holds them. */
export async function preferences(rt, cookie) {
  const response = await request(rt, { path: '/api/preferences', cookie });
  assert.equal(response.status, 200, `GET /api/preferences: ${response.status}`);
  return response.json().data;
}

// ---------------------------------------------------------------------------------------------------------------
// Details, collections and dialogs
// ---------------------------------------------------------------------------------------------------------------

export const dialogOf = (page, name) => page.getByRole('dialog', { name }).or(page.getByRole('alertdialog', { name })).first();
const DETAILS = /^Details\b/i;
export const BACK = /^Back\b/i;
export const backControl = (page) => page.getByRole('button', { name: BACK }).or(page.getByRole('link', { name: BACK })).first();
export const detailsHeading = (page, title) => page.getByRole('heading', { name: title, exact: true }).first();
export const mainText = async (page) => squash(await page.getByRole('main').first().innerText());

/** Opens a book's Details from its card or row, and waits for the Details view (its heading). */
export async function openDetails(page, title) {
  const item = items(page).filter({ hasText: title }).first();
  await item.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail(`"${title}" is on the shelf`));
  const direct = item.getByRole('button', { name: DETAILS }).or(item.getByRole('link', { name: DETAILS })).first();
  if (await direct.isVisible()) {
    await direct.click();
  } else {
    await item.getByRole('button', { name: /^(More actions|Actions|Menu)\b/i }).first().click();
    await page.getByRole('menuitem', { name: DETAILS }).first().click();
  }
  await detailsHeading(page, title).waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail(`Details opens the book's view with the heading "${title}"`));
}

export async function editDetails(page, { title, author }) {
  await page.getByRole('button', { name: /^Edit details\b/i }).first().click();
  const dialog = dialogOf(page, /^Edit details\b/i);
  await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail('Edit details opens a dialog named Edit details'));
  if (title !== undefined) await dialog.getByRole('textbox', { name: /^Title\b/i }).fill(title);
  if (author !== undefined) await dialog.getByRole('textbox', { name: /^Author\b/i }).fill(author);
  await dialog.getByRole('button', { name: /^Save\b/i }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => assert.fail('Save closes the Edit details dialog'));
}

export async function awaitSaved(page, what) {
  await page.getByText(/Saved to this PC/).first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => assert.fail(`${what}: the page shows "Saved to this PC"`));
}

/** Sets the book's status in Details: a select named Status, or radios named by the status. */
export async function setStatus(page, label) {
  const select = page.getByRole('combobox', { name: /^Status\b/i }).first();
  if (await select.isVisible()) {
    const options = await select.locator('option').evaluateAll((els) => els.map((e) => [e.value, (e.textContent || '').trim()]));
    const hit = options.find(([, text]) => label.test(text));
    assert.ok(hit, `Status offers ${label}`);
    await select.selectOption(hit[0]);
  } else {
    await page.getByRole('radio', { name: label }).first().click();
  }
}

export const favouriteControl = (page) =>
  page.getByRole('checkbox', { name: /^Favou?rite\b/i }).or(page.getByRole('switch', { name: /^Favou?rite\b/i })).or(page.getByRole('button', { name: /^Favou?rite\b/i })).first();

export const collectionCheckbox = (page, name) => page.getByRole('checkbox', { name: new RegExp(`^${escapeRe(name)}\\b`) }).first();

/**
 * Opens a dialog from `opener`, checks it traps focus (Tab and Shift+Tab stay inside it), closes on Escape and returns
 * focus to the opener. `by` is 'keyboard' (focus the opener and press Enter) or 'pointer'.
 */
export async function exerciseDialog(page, opener, name, what, by) {
  await opener.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`${what}: its control is on screen`));
  if (by === 'keyboard') {
    await opener.focus();
    await page.keyboard.press('Enter');
  } else {
    await opener.click();
  }
  const dialog = dialogOf(page, name);
  await dialog.waitFor({ state: 'visible', timeout: 10_000 }).catch(() => assert.fail(`${what}: opens a dialog named ${name}`));
  const inside = () => dialog.evaluate((el) => el.contains(document.activeElement));
  assert.ok(await inside(), `${what}: focus starts inside the dialog`);
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press(key);
      assert.ok(await inside(), `${what}: ${key} number ${i + 1} stays inside the dialog (focus is trapped)`);
    }
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => assert.fail(`${what}: Escape closes the dialog`));
  await waitFor(() => opener.evaluate((el) => el === document.activeElement), { what: `focus to return to the control that opened ${what}`, timeoutMs: 3000 }).catch(() =>
    assert.fail(`${what}: focus returns to the control that opened the dialog`),
  );
}
