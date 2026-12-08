// Seeds the hosted demo's library at image build time (T-0068): starts Readnest in its ordinary local mode on an empty data
// folder, signs in with the launch link it prints, imports every EPUB, PDF and TXT file given through the real import pipeline
// (the isolated worker, the same checks as on a PC), waits for each to be ready, and stops. The image then serves that data
// folder in demo mode, read-only.
//
//   node deploy/demo/seed.ts <data folder> <book file or folder>...
//
// Exits 1 with one line if Readnest does not start, a book is refused or fails, or no book is given.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const BOOK = /\.(epub|pdf|txt)$/i;
const SETTLE_MS = 5 * 60 * 1000;
const STOP_MS = 15_000;

function fail(message: string): never {
  console.error(`seed: ${message}`);
  process.exit(1);
}

/** A failure once Readnest is running: thrown, so the `finally` below stops Readnest before the script exits. */
class SeedFailure extends Error {}

/** Every book file named, or found directly in a folder named, sorted by name. */
function bookFiles(paths: string[]): string[] {
  const files: string[] = [];
  for (const given of paths) {
    const stat = statSync(given, { throwIfNoEntry: false });
    if (!stat) fail(`${given} does not exist`);
    if (stat.isDirectory()) {
      for (const name of readdirSync(given).sort()) if (BOOK.test(name)) files.push(path.join(given, name));
    } else if (BOOK.test(given)) files.push(given);
  }
  return files;
}

const [dataDir, ...sources] = process.argv.slice(2);
if (!dataDir || sources.length === 0) fail('usage: node deploy/demo/seed.ts <data folder> <book file or folder>...');
const books = bookFiles(sources);
if (books.length === 0) fail(`no .epub, .pdf or .txt file in ${sources.join(', ')}`);

const env: NodeJS.ProcessEnv = { ...process.env, READNEST_DATA_DIR: path.resolve(dataDir), READNEST_PORT: '0' };
for (const name of Object.keys(env)) if (name.startsWith('READNEST_DEMO')) delete env[name];
const server = spawn(process.execPath, [path.join(import.meta.dirname, '..', '..', 'web', 'server.ts'), '--no-open'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
server.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
server.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
let running = true;
const exited = new Promise<number | null>((resolve) =>
  server.once('exit', (code) => {
    running = false;
    resolve(code);
  }),
);

async function waitFor<T>(check: () => T | null | Promise<T | null>, what: string, timeoutMs: number): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== null) return value;
    if (!running) throw new SeedFailure(`Readnest stopped while waiting for ${what}`);
    if (Date.now() > until) throw new SeedFailure(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

let failure: string | null = null;
let ready = 0;
try {
  const launch = await waitFor(() => /Launch link \(works once\): (\S+)/.exec(output)?.[1] ?? null, 'Readnest to start', 60_000);
  const origin = new URL(launch).origin;
  const signIn = await fetch(launch, { redirect: 'manual' });
  const cookie = signIn.headers.get('set-cookie')?.split(';')[0];
  if (signIn.status !== 303 || !cookie) throw new SeedFailure(`the launch link did not sign in (${signIn.status})`);

  for (const file of books) {
    const name = path.basename(file);
    const response = await fetch(`${origin}/api/imports`, {
      method: 'POST',
      headers: { cookie, origin, 'content-type': 'application/octet-stream', 'x-readnest-filename': encodeURIComponent(name) },
      body: readFileSync(file),
    });
    const body = (await response.json()) as { data?: { import_id?: string; duplicate_of?: string }; error?: { code: string } };
    if (response.status === 200 && body.data?.duplicate_of) {
      console.log(`seed: ${name} is the same file as a book already imported; skipped`);
      continue;
    }
    if (response.status !== 202 || !body.data?.import_id) throw new SeedFailure(`${name} was refused: ${response.status} ${body.error?.code ?? ''}`);
    const importId = body.data.import_id;
    const settled = await waitFor(
      async () => {
        const status = (await (await fetch(`${origin}/api/imports/${importId}`, { headers: { cookie } })).json()) as { data: { state: string; error_code: string | null } };
        return ['ready', 'failed', 'canceled'].includes(status.data.state) ? status.data : null;
      },
      `${name} to be prepared`,
      SETTLE_MS,
    );
    if (settled.state !== 'ready') throw new SeedFailure(`${name} could not be prepared: ${settled.state} ${settled.error_code ?? ''}`);
    console.log(`seed: ${name} is ready`);
    ready += 1;
  }
  console.log(`seed: ${ready} book(s) in ${path.resolve(dataDir)}`);
} catch (error) {
  failure = error instanceof SeedFailure ? error.message : `unexpected error: ${error instanceof Error ? error.message : String(error)}`;
} finally {
  if (running) server.kill('SIGTERM');
  // A Readnest that does not stop must not hold the image build until the host's timeout.
  const kill = setTimeout(() => {
    console.error(`seed: Readnest did not stop within ${STOP_MS / 1000} s; killed`);
    server.kill('SIGKILL');
    failure ??= 'Readnest did not stop';
  }, STOP_MS);
  kill.unref();
  const code = await exited;
  clearTimeout(kill);
  if (code !== 0 && code !== null) console.error(`seed: Readnest stopped with code ${code}`);
}
if (failure !== null) fail(failure);
