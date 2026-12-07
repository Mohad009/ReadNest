// Captures the screenshots in this folder from the real app (web/) with lawful fixtures.
// Usage, from the repository root, after `npm ci && npm run build` in web/:
//   node docs/design/screenshots/capture.mjs
// Needs Chrome and Playwright; it reuses the Playwright install in experiments/speech
// (`npm ci` there) or the path in PLAYWRIGHT_MODULE. Uses a temporary library, never your own.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE ?? join(repo, "experiments/speech/node_modules/playwright/index.mjs")).href);
const out = here;
const fixtures = join(repo, "tests/fixtures");
const port = 4291;
const dataDir = mkdtempSync(join(tmpdir(), "readnest-shots-"));
mkdirSync(out, { recursive: true });

const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 360, height: 780 };

const server = spawn(process.execPath, ["server.ts"], {
  cwd: join(repo, "web"),
  env: { ...process.env, READNEST_PORT: String(port), READNEST_DATA_DIR: dataDir },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stderr.on("data", (d) => process.stderr.write(d));
const launchUrl = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("server did not start:\n" + log)), 60000);
  server.stdout.on("data", (d) => {
    log += d;
    const m = log.match(/http:\/\/127\.0\.0\.1:\d+\/launch\?token=\S+/);
    if (m) { clearTimeout(timer); resolve(m[0]); }
  });
});

const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: DESKTOP, colorScheme: "light", reducedMotion: "reduce" });
const page = await context.newPage();
const pause = (ms) => page.waitForTimeout(ms);
const shot = async (name, opts = {}) => {
  await pause(opts.wait ?? 400);
  await page.screenshot({ path: join(out, `${name}.png`), fullPage: opts.fullPage ?? false });
  console.log("captured", name);
};
const size = (v) => page.setViewportSize(v).then(() => pause(300));
const appearance = async (value) => {
  await page.getByLabel("App appearance").selectOption(value);
  await pause(300);
};
const top = () => page.evaluate(() => window.scrollTo(0, 0));
const books = () => page.evaluate(() => fetch("/api/books").then((r) => r.json()).then((r) => r.books));

try {
  await page.goto(launchUrl);
  await page.waitForSelector(".app-shell");

  // Empty library
  await top();
  await shot("library-empty-desktop");
  await size(MOBILE);
  await top();
  await shot("library-empty-mobile");
  await size(DESKTOP);

  // Import through the real file picker
  const files = ["epub/english.epub", "epub/arabic.epub", "epub/mixed.epub", "formats/text.pdf", "formats/english.txt", "formats/arabic.txt", "formats/corrupt.pdf"]
    .map((f) => join(fixtures, f));
  await page.locator('input[type="file"]').setInputFiles(files);
  await page.waitForFunction(() => {
    const items = [...document.querySelectorAll(".import-item .import-state")].map((e) => e.textContent ?? "");
    return items.length === 7 && items.every((t) => !/Waiting|Saving|Preparing/.test(t));
  }, null, { timeout: 120000 });
  await top();
  await shot("library-import-results-desktop");

  const list = await books();
  const byFile = (name) => list.find((b) => b.fileName === name);
  const epub = byFile("english.epub"), pdf = byFile("text.pdf"), arabicTxt = byFile("arabic.txt"), arabicEpub = byFile("arabic.epub");

  // PDF reader with its appearance panel (zoom instead of text settings)
  await page.goto(`http://127.0.0.1:${port}/read/${pdf.id}`);
  await page.waitForFunction(() => document.querySelector(".reader-title-bar span")?.textContent !== "Opening…", null, { timeout: 30000 });
  await shot("reader-pdf-desktop", { wait: 4000 });

  // Arabic TXT (RTL)
  await page.goto(`http://127.0.0.1:${port}/read/${arabicTxt.id}`);
  await page.waitForFunction(() => document.querySelector(".reader-title-bar span")?.textContent !== "Opening…", null, { timeout: 30000 });
  await shot("reader-txt-arabic-desktop", { wait: 1500 });
  await size(MOBILE);
  await shot("reader-txt-arabic-mobile", { wait: 1200 });
  await size(DESKTOP);

  // Arabic EPUB
  await page.goto(`http://127.0.0.1:${port}/read/${arabicEpub.id}`);
  await page.waitForFunction(() => document.querySelector(".reader-title-bar span")?.textContent !== "Opening…", null, { timeout: 30000 });
  await shot("reader-epub-arabic-desktop", { wait: 1500 });

  // Open one book so "Continue reading" appears, scroll a little and let the position save
  await page.goto(`/read/${epub.id}`.replace(/^/, `http://127.0.0.1:${port}`));
  await page.waitForFunction(() => document.querySelector(".reader-title-bar span")?.textContent !== "Opening…", null, { timeout: 30000 });
  await pause(1500);
  await page.mouse.move(640, 400);
  await page.mouse.wheel(0, 900);
  await page.waitForFunction(() => document.querySelector(".saved-note")?.textContent === "Saved to this PC", null, { timeout: 15000 });
  await shot("reader-epub-light-desktop");

  // Reader panels (desktop)
  await page.getByRole("button", { name: "Contents", exact: true }).click();
  await shot("reader-contents-desktop");
  await page.getByRole("button", { name: "Bookmark this place" }).first().click();
  await page.waitForSelector(".bookmark-list li");
  await shot("reader-bookmarks-desktop");
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  await shot("reader-appearance-desktop");
  await page.getByRole("button", { name: "Sepia" }).click();
  await shot("reader-epub-sepia-desktop", { wait: 1200 });
  await page.getByRole("button", { name: "Dark", exact: true }).click();
  await page.getByRole("button", { name: "Close panel" }).last().click();
  await shot("reader-epub-dark-desktop", { wait: 1200 });

  // Mobile reader and a panel as a sheet
  await size(MOBILE);
  await page.getByRole("button", { name: "Appearance", exact: true }).click();
  await page.getByRole("button", { name: "Light" }).click();
  await page.getByRole("button", { name: "Close panel" }).last().click();
  await shot("reader-epub-light-mobile", { wait: 1200 });
  await page.getByRole("button", { name: "Contents", exact: true }).click();
  await shot("reader-contents-mobile");
  await page.keyboard.press("Escape");
  await size(DESKTOP);

  // Library with books
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForSelector(".book-grid");
  await page.getByRole("button", { name: "Remove from list" }).click();
  await page.waitForFunction(() => !document.body.textContent.includes("Couldn't import"));
  await page.getByRole("button", { name: "Grid view" }).click();
  await top();
  await shot("library-grid-light-desktop");
  await top();
  await shot("library-grid-light-desktop-full", { fullPage: true });
  await appearance("dark");
  await top();
  await shot("library-grid-dark-desktop");
  await appearance("light");
  await page.getByRole("button", { name: "List view" }).click();
  await top();
  await shot("library-list-desktop");
  await page.locator(".library-filter-panel > summary").click();
  await page.getByLabel("Filter by format").selectOption("epub");
  await top();
  await shot("library-filters-desktop");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await page.locator(".library-filter-panel > summary").click();
  await page.getByLabel("Search title or author").fill("no such book");
  await top();
  await shot("library-no-results-desktop");
  await page.getByLabel("Search title or author").fill("");
  await page.getByRole("button", { name: "Grid view" }).click();

  // Book details and delete confirmation
  await page.getByRole("button", { name: `Details for ${epub.title}` }).first().click();
  await page.waitForSelector(".modal");
  await shot("book-details-desktop");
  await page.getByRole("button", { name: "Delete book…" }).click();
  await shot("book-delete-confirm-desktop");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Close dialog" }).click();

  // Mobile library
  await size(MOBILE);
  await top();
  await shot("library-grid-light-mobile");
  await appearance("dark");
  await top();
  await shot("library-grid-dark-mobile");
  await appearance("light");
  await page.getByRole("button", { name: "Open library navigation" }).click();
  await top();
  await shot("library-drawer-mobile");
  await page.getByRole("button", { name: "Close library navigation" }).click();
  await page.getByRole("button", { name: "List view" }).click();
  await top();
  await shot("library-list-mobile");
  await page.getByRole("button", { name: "Grid view" }).click();
  await page.getByRole("button", { name: `Details for ${epub.title}` }).first().click();
  await page.waitForSelector(".modal");
  await shot("book-details-mobile");
} finally {
  await browser.close();
  server.kill("SIGTERM");
  await new Promise((r) => server.once("exit", r));
  rmSync(dataDir, { recursive: true, force: true });
}
