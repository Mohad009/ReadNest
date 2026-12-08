// The hosted demo's seed script (deploy/demo/seed.ts, T-0068, T-0084): it runs Readnest from the production build, so it needs a
// current build (`npm --prefix web run build`); without one it is skipped, as the browser tests are. It must import good books
// and exit 0, and on a book that cannot be prepared exit 1 with one line, with Readnest stopped (no owner lock left).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { skipWithoutBuild } from './helpers/production-build.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SEED = path.join(ROOT, 'deploy', 'demo', 'seed.ts');
const TXT = path.join(ROOT, 'web', 'tests', 'fixtures', 'txt', 'the-quiet-tide.txt');

function runSeed(args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SEED, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, out }));
  });
}

test('T-0068/T-0084: the seed imports good books, and on a bad one exits 1 with Readnest stopped', { skip: skipWithoutBuild, timeout: 240_000 }, async () => {
  const work = mkdtempSync(path.join(tmpdir(), 'readnest-seed-'));
  try {
    const good = await runSeed([path.join(work, 'good'), TXT]);
    assert.equal(good.code, 0, good.out);
    assert.match(good.out, /seed: the-quiet-tide\.txt is ready/);
    assert.match(good.out, /seed: 1 book\(s\) in /);
    assert.equal(existsSync(path.join(work, 'good', 'owner.lock')), false, 'Readnest stopped and released the folder');

    const books = path.join(work, 'books');
    mkdirSync(books);
    copyFileSync(TXT, path.join(books, 'a-good.txt'));
    writeFileSync(path.join(books, 'b-Broken.EPUB'), Buffer.alloc(4096, 7));
    const bad = await runSeed([path.join(work, 'bad'), books]);
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /seed: b-Broken\.EPUB could not be prepared: failed /, 'an upper-case extension is still a book, and its failure is named');
    assert.equal(existsSync(path.join(work, 'bad', 'owner.lock')), false, 'Readnest was stopped before the seed exited');

    const none = await runSeed([path.join(work, 'none'), path.join(work, 'missing')]);
    assert.equal(none.code, 1);
    assert.match(none.out, /does not exist/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
