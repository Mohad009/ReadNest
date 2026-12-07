// The app <-> frame message protocol (DES-0002, rules 7 and 8): only the listed types, well formed, from the right origin and
// window, are taken; links that leave the publication travel as `external-link` only when they are web or mail links; and the
// frame page makes no request to Next.js (T-0011's review, F1): it uses no router, link, server action or refresh.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_PREFERENCES, type FrameToAppMessage } from '../src/lib/contracts.ts';
import { frameAppearance } from '../src/features/reader/appearance.ts';
import { createFrameProxy } from '../src/features/reader/frame-proxy.ts';
import { appOrigin, contentOrigin, isExternalUrl, isFromPeer, readAppMessage, readFrameMessage } from '../src/features/reader/frame-protocol.ts';

const appearance = frameAppearance(DEFAULT_PREFERENCES, false);
const position = { href: 'OEBPS/chapter-1.xhtml', progression: 0.5, total_progression: 0.25, chapter_index: 0, chapter_count: 2 };

test('the two origins share the port: the app on 127.0.0.1, the content on localhost', () => {
  assert.equal(appOrigin('4173'), 'http://127.0.0.1:4173');
  assert.equal(contentOrigin('4173'), 'http://localhost:4173');
});

test('the app reads only the frame messages on the list, with fields of the right kind', () => {
  assert.deepEqual(readFrameMessage({ type: 'frame-ready' }), { type: 'frame-ready' });
  assert.deepEqual(readFrameMessage({ type: 'position', position, moved: true, extra: 'dropped' }), { type: 'position', position, moved: true });
  assert.deepEqual(readFrameMessage({ type: 'opened', contents: [{ id: '0', title: 'One', depth: 0 }], book_direction: 'rtl' }), {
    type: 'opened',
    contents: [{ id: '0', title: 'One', depth: 0 }],
    book_direction: 'rtl',
  });
  assert.deepEqual(readFrameMessage({ type: 'failed', reason: 'unavailable' }), { type: 'failed', reason: 'unavailable' });
  for (const bad of [
    null,
    'frame-ready',
    { type: 'unknown' },
    { type: 'position', position: { ...position, progression: 2 }, moved: true },
    { type: 'position', position: { ...position, chapter_index: 2 }, moved: true },
    { type: 'position', position, moved: 'yes' },
    { type: 'position', position: { ...position, quote: 'x'.repeat(201) }, moved: true },
    { type: 'opened', contents: [{ id: '0', title: '', depth: 0 }], book_direction: 'ltr' },
    { type: 'opened', contents: [], book_direction: 'up' },
    { type: 'failed', reason: 'because' },
    { type: 'external-link', url: 'javascript:alert(1)' },
  ]) {
    assert.equal(readFrameMessage(bad), null, JSON.stringify(bad));
  }
});

test('the frame reads only the app messages on the list, with values in range', () => {
  assert.deepEqual(readAppMessage({ type: 'open', start: null, appearance, direction: 'book' }), { type: 'open', start: null, appearance, direction: 'book' });
  assert.deepEqual(readAppMessage({ type: 'go-chapter', step: -1 }), { type: 'go-chapter', step: -1 });
  assert.deepEqual(readAppMessage({ type: 'direction', direction: 'rtl' }), { type: 'direction', direction: 'rtl' });
  for (const bad of [
    { type: 'open', start: { href: '', progression: 0 }, appearance, direction: 'book' },
    { type: 'open', start: null, appearance: { ...appearance, font_size: 99 }, direction: 'book' },
    { type: 'open', start: null, appearance: { ...appearance, colours: { ...appearance.colours, canvas: 'red' } }, direction: 'book' },
    { type: 'open', start: null, appearance, direction: 'sideways' },
    { type: 'go-chapter', step: 2 },
    { type: 'appearance', appearance: { ...appearance, line_height: 3 } },
    { type: 'eval', code: '1' },
  ]) {
    assert.equal(readAppMessage(bad), null, JSON.stringify(bad));
  }
});

test('only web and mail links leave as external-link', () => {
  assert.equal(isExternalUrl('https://example.org/a'), true);
  assert.equal(isExternalUrl('mailto:someone@example.org'), true);
  for (const url of ['javascript:alert(1)', 'file:///C:/Windows', 'data:text/html,x', 'not a url', '', `https://example.org/${'a'.repeat(2100)}`]) {
    assert.equal(isExternalUrl(url), false, url);
  }
});

test('a message counts only from the exact origin and the expected window', () => {
  const peer = {};
  assert.equal(isFromPeer({ origin: 'http://localhost:4173', source: peer }, 'http://localhost:4173', peer), true);
  assert.equal(isFromPeer({ origin: 'http://localhost:4174', source: peer }, 'http://localhost:4173', peer), false);
  assert.equal(isFromPeer({ origin: 'http://localhost:4173', source: {} }, 'http://localhost:4173', peer), false);
  assert.equal(isFromPeer({ origin: 'http://localhost:4173', source: null }, 'http://localhost:4173', null), false);
});

test('the app proxy takes messages from the frame window on the content origin only, and posts only to that origin', () => {
  let listener: ((event: MessageEvent) => void) | null = null;
  const target = {
    addEventListener: (_type: string, fn: EventListener) => {
      listener = fn as (event: MessageEvent) => void;
    },
    removeEventListener: () => {
      listener = null;
    },
  };
  const posted: Array<[unknown, string]> = [];
  const frameWindow = { postMessage: (message: unknown, origin: string): void => void posted.push([message, origin]) } as unknown as Pick<Window, 'postMessage'>;
  const received: FrameToAppMessage[] = [];
  const proxy = createFrameProxy({ target, frame: { contentWindow: frameWindow }, port: '4173', onMessage: (message) => received.push(message) });
  const deliver = (origin: string, source: unknown, data: unknown) => listener?.({ origin, source, data } as MessageEvent);
  deliver('http://localhost:4173', frameWindow, { type: 'frame-ready' });
  deliver('http://127.0.0.1:4173', frameWindow, { type: 'frame-ready' });
  deliver('http://localhost:4173', {}, { type: 'frame-ready' });
  deliver('http://localhost:4173', frameWindow, { type: 'nonsense' });
  assert.deepEqual(received, [{ type: 'frame-ready' }]);
  proxy.send({ type: 'go-chapter', step: 1 });
  assert.deepEqual(posted, [[{ type: 'go-chapter', step: 1 }, 'http://localhost:4173']]);
  proxy.dispose();
  assert.equal(listener, null);
  proxy.send({ type: 'go-chapter', step: 1 });
  assert.equal(posted.length, 1, 'nothing is posted after dispose');
});

test('in the hosted demo the proxy uses the content origin it is given, and nothing else (T-0070)', () => {
  let listener: ((event: MessageEvent) => void) | null = null;
  const target = {
    addEventListener: (_type: string, fn: EventListener) => {
      listener = fn as (event: MessageEvent) => void;
    },
    removeEventListener: () => {
      listener = null;
    },
  };
  const posted: Array<[unknown, string]> = [];
  const frameWindow = { postMessage: (message: unknown, origin: string): void => void posted.push([message, origin]) } as unknown as Pick<Window, 'postMessage'>;
  const received: FrameToAppMessage[] = [];
  const proxy = createFrameProxy({ target, frame: { contentWindow: frameWindow }, port: '', origin: 'https://books.example.test', onMessage: (message) => received.push(message) });
  const deliver = (origin: string, data: unknown) => listener?.({ origin, source: frameWindow, data } as MessageEvent);
  deliver('http://localhost:', { type: 'frame-ready' });
  deliver('https://demo.example.test', { type: 'frame-ready' });
  deliver('http://books.example.test', { type: 'frame-ready' });
  deliver('https://books.example.test', { type: 'frame-ready' });
  assert.deepEqual(received, [{ type: 'frame-ready' }]);
  proxy.send({ type: 'go-chapter', step: 1 });
  assert.deepEqual(posted, [[{ type: 'go-chapter', step: 1 }, 'https://books.example.test']]);
  proxy.dispose();
});

test('the frame page and its scripts make no Next.js request: no router, link, refresh or server action (F1)', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = ['app/r/[grant]/page.tsx', 'src/features/reader/frame/frame-app.tsx', 'src/features/reader/adapters/epub.ts', 'src/features/reader/adapters/epub-model.ts', 'src/features/reader/adapters/epub-references.ts', 'src/features/reader/frame-protocol.ts'];
  for (const file of files) {
    const source = readFileSync(path.join(root, file), 'utf8');
    for (const banned of ['next/link', 'next/navigation', 'next/router', "'use server'", 'router.refresh', 'next/form']) {
      assert.ok(!source.includes(banned), `${file} uses ${banned}`);
    }
  }
});

test('Go to messages: an EPUB place and a PDF place are read strictly, and a position may carry a chapter title', () => {
  assert.deepEqual(readAppMessage({ type: 'go-start', start: { href: 'OEBPS/chapter-2.xhtml', progression: 0.4, extra: 1 } }), { type: 'go-start', start: { href: 'OEBPS/chapter-2.xhtml', progression: 0.4 } });
  assert.equal(readAppMessage({ type: 'go-start', start: { href: 'OEBPS/chapter-2.xhtml', progression: 2 } }), null);
  assert.equal(readAppMessage({ type: 'go-start' }), null);
  assert.deepEqual(readAppMessage({ type: 'go-place', place: { page: 3, offset_y: 0.5 } }), { type: 'go-place', place: { page: 3, offset_y: 0.5 } });
  assert.equal(readAppMessage({ type: 'go-place', place: { page: 0, offset_y: 0.5 } }), null);
  assert.equal(readAppMessage({ type: 'go-place', place: { page: 3, offset_y: -1 } }), null);
  const titled = { ...position, chapter_title: 'Chapter 2. The lettered stones' };
  assert.deepEqual(readFrameMessage({ type: 'position', position: titled, moved: false }), { type: 'position', position: titled, moved: false });
  assert.equal(readFrameMessage({ type: 'position', position: { ...position, chapter_title: 'x'.repeat(501) }, moved: false }), null);
  assert.equal(readFrameMessage({ type: 'position', position: { ...position, chapter_title: 7 }, moved: false }), null);
});
