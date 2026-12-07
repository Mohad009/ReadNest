// The project-authored EPUB/PDF corpus and the Arabic TXT sample (D-034; DES-0002 and DES-0003, "Verification and
// acceptance evidence"): the committed files are exactly what tests/fixtures/corpus.mjs writes, so anyone can see where
// every byte came from, and no file sits in the EPUB and PDF folders without a builder.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
// @ts-expect-error -- a plain JavaScript module with no type declarations
import { CORPUS, writeCorpus } from '../tests/fixtures/corpus.mjs';

const FIXTURES = path.join(import.meta.dirname, '..', 'tests', 'fixtures');

function listFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const relative = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...listFiles(full, relative));
    else out.push(relative);
  }
  return out;
}

test('the committed EPUB, PDF and generated TXT fixtures are byte for byte what the generator writes', () => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'readnest-corpus-'));
  try {
    const written: string[] = writeCorpus(scratch);
    assert.ok(written.length >= 18, 'the generator writes the whole corpus');
    for (const relative of written) {
      const fresh = readFileSync(path.join(scratch, ...relative.split('/')));
      const committed = readFileSync(path.join(FIXTURES, ...relative.split('/')));
      assert.ok(fresh.equals(committed), `tests/fixtures/${relative} differs from the generator's output: run node tests/fixtures/corpus.mjs`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('every file in the EPUB and PDF fixture folders has a builder', () => {
  const known = new Set(Object.keys(CORPUS));
  for (const folder of ['epub', 'pdf']) {
    for (const relative of listFiles(path.join(FIXTURES, folder), folder)) {
      assert.ok(known.has(relative), `tests/fixtures/${relative} has no builder in corpus.mjs`);
    }
  }
});
