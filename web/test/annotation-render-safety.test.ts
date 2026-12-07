// Notes, quotes and labels are rendered as text nodes only, never as markup (DES-0003, Business rules; SECURITY.md): the code that
// shows a highlight's quote or note, in the app document and in the frame, builds no HTML from them.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.join(import.meta.dirname, '..', 'src', 'features');
const files = [
  'annotations/highlight-ui.tsx',
  'annotations/highlight-controls.tsx',
  'annotations/notes-panel.tsx',
  'annotations/highlight-paint.ts',
  'annotations/record-dialogs.tsx',
  'reader/use-txt-highlights.ts',
  'reader/txt-highlights.ts',
  'reader/adapters/epub-annotations.ts',
  'reader/reader-page.tsx',
  'reader/epub-reader.tsx',
];

test('no code that shows highlights, quotes or notes writes markup', () => {
  for (const file of files) {
    const source = readFileSync(path.join(root, file), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'dangerouslySetInnerHTML', 'document.write', 'createContextualFragment']) {
      assert.ok(!source.includes(forbidden), `${file} does not use ${forbidden}`);
    }
  }
});
