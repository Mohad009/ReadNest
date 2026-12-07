// Whether the browser tests (test/*-browser.test.ts) have a production build to run against, and one made from the code as it is now
// (T-0064). Without one they cannot test anything: with no build they would have nothing to load, and with an older one they would
// test the code as it was when it was built, so a change that broke the page would pass.
//
// - In the fast step (`npm test`, run before any build) and in CI's unit job, a missing or older build skips them, with the reason.
// - With READNEST_REQUIRE_BUILD=1, as `npm run test:browser` sets it in the full check right after `npm run build`, a missing or
//   older build is an error: the file fails to load, with the message, so the tests can never pass by being skipped.
//
// "Older" is by modification time: .next/BUILD_ID, written anew by every build, against the newest file the build is made from (the
// app and src folders and the build's own configuration). server.ts and the worker are not in the build: tests run them from source.
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = fileURLToPath(new URL('../../', import.meta.url));
const BUILD_ID = path.join(WEB, '.next', 'BUILD_ID');
const SOURCE_FOLDERS = ['app', 'src'];
const SOURCE_FILES = ['next.config.ts', 'postcss.config.mjs', 'package.json', 'package-lock.json'];
const REBUILD = 'run `npm --prefix web run build` first';

/** The newest file the build is made from, and its modification time in milliseconds. */
function newestSource(): { file: string; ms: number } {
  let newest = { file: '', ms: 0 };
  const consider = (file: string): void => {
    const ms = statSync(file).mtimeMs;
    if (ms > newest.ms) newest = { file, ms };
  };
  const walk = (folder: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) consider(full);
    }
  };
  for (const folder of SOURCE_FOLDERS) if (existsSync(path.join(WEB, folder))) walk(path.join(WEB, folder));
  for (const file of SOURCE_FILES) if (existsSync(path.join(WEB, file))) consider(path.join(WEB, file));
  return newest;
}

/** Why there is no build these tests can use, or null when there is one. */
export function missingBuild(): string | null {
  if (!existsSync(BUILD_ID)) return `no production build (web/.next/BUILD_ID): ${REBUILD}`;
  const built = statSync(BUILD_ID).mtimeMs;
  const source = newestSource();
  if (source.ms > built) {
    return `the production build is older than web/${path.relative(WEB, source.file).split(path.sep).join('/')} (built ${new Date(built).toISOString()}, changed ${new Date(source.ms).toISOString()}): ${REBUILD}`;
  }
  return null;
}

/** True when the browser tests must run, never skip (READNEST_REQUIRE_BUILD=1). */
export const BUILD_REQUIRED = process.env.READNEST_REQUIRE_BUILD === '1';

/**
 * The `skip` option for a browser test: false when there is a current build, else the reason. With READNEST_REQUIRE_BUILD=1 a missing
 * or older build throws instead, when the test file loads.
 */
export const skipWithoutBuild: false | string = (() => {
  const reason = missingBuild();
  if (reason === null) return false;
  if (BUILD_REQUIRED) throw new Error(`The browser tests need a current production build, and READNEST_REQUIRE_BUILD=1 does not let them skip: ${reason}.`);
  return reason;
})();
