import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asksRuntime } from '../src/features/demo/demo-paths.ts';

test('the demo flag is asked for on app pages and never from the reader frame page on the content origin (F1)', () => {
  for (const pathname of ['/', '/books/abc', '/backup']) assert.equal(asksRuntime(pathname), true, pathname);
  for (const pathname of ['/r/abc/', '/r/abc', '/r/']) assert.equal(asksRuntime(pathname), false, pathname);
});
