// `npm run test:browser` (in web/): the browser tests (test/*-browser.test.ts) against the production build, as the full check runs
// them right after `npm run build` (T-0064). READNEST_REQUIRE_BUILD=1 makes a missing or older build an error instead of a skip
// (test/helpers/production-build.ts), so these tests can never pass by not running. `npm test` runs the same files too, earlier,
// where a missing or older build skips them.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../', import.meta.url));
const files = readdirSync(new URL('../test/', import.meta.url))
  .filter((name) => name.endsWith('-browser.test.ts'))
  .sort()
  .map((name) => `test/${name}`);
if (files.length === 0) {
  console.error('No browser tests (test/*-browser.test.ts) were found.');
  process.exit(1);
}
const run = spawnSync(process.execPath, ['--test', ...files], { cwd: web, stdio: 'inherit', env: { ...process.env, READNEST_REQUIRE_BUILD: '1' } });
process.exit(run.status ?? 1);
