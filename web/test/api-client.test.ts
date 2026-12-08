// The browser's API client: what it sends (the contracts the server binds it to) and how it classifies a failure.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiFailure, createApiClient } from '../src/features/api/client.ts';
import { DEMO_SESSION_EXPIRED_MESSAGE, failureMessage, importFailureMessage, RUNTIME_STOPPED_MESSAGE, SESSION_EXPIRED_MESSAGE, sessionExpiredMessage } from '../src/features/api/messages.ts';

const jsonResponse = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

type Seen = { path: string; init: RequestInit | undefined };
function client(respond: (path: string, init?: RequestInit) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const api = createApiClient(async (path, init) => {
    seen.push({ path, init });
    return respond(path, init);
  });
  return { api, seen };
}

const failureOf = async (promise: Promise<unknown>): Promise<ApiFailure> => {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ApiFailure);
    return error;
  }
  throw new assert.AssertionError({ message: 'expected a failure' });
};

const request = {
  operation_id: 'operation-1',
  expected_revision: 0,
  reading_locator: { format: 'txt' as const, schema_version: 1 as const, content_version: 'h', position: { text_offset: 3 } },
};

test('putProgress sends JSON with Content-Type application/json, the body as given, and keepalive only when asked', async () => {
  const { api, seen } = client(() => jsonResponse(200, { data: { revision: 1, saved_at: 't' }, meta: { request_id: 'r' } }));
  assert.deepEqual(await api.putProgress('book-1', request), { revision: 1, saved_at: 't' });
  const init = seen[0].init as RequestInit;
  assert.equal(seen[0].path, '/api/books/book-1/progress');
  assert.equal(init.method, 'PUT');
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json' });
  assert.equal(init.keepalive, false);
  assert.deepEqual(JSON.parse(init.body as string), request);
  assert.ok((init.body as string).length < 16 * 1024);
  await api.putProgress('book-1', request, { keepalive: true });
  assert.equal(seen[1].init?.keepalive, true);
});

test('postImport sends the raw file with the percent-encoded name and an octet-stream type', async () => {
  const { api, seen } = client(() => jsonResponse(202, { data: { import_id: 'i', book_id: 'b', state: 'validating' }, meta: { request_id: 'r' } }));
  const file = new File(['hello'], 'رحلة المصباح.txt', { type: 'text/plain' });
  await api.postImport(file);
  const init = seen[0].init as RequestInit;
  assert.equal(seen[0].path, '/api/imports');
  assert.equal(init.method, 'POST');
  assert.equal(init.body, file);
  const headers = init.headers as Record<string, string>;
  assert.equal(headers['Content-Type'], 'application/octet-stream');
  assert.equal(decodeURIComponent(headers['X-Readnest-Filename']), 'رحلة المصباح.txt');
  assert.match(headers['X-Readnest-Filename'], /^[\x20-\x7e]+$/);
});

test('listBooks passes the cursor and returns the next cursor', async () => {
  const { api, seen } = client(() => jsonResponse(200, { data: [], meta: { request_id: 'r', next_cursor: 'c2' } }));
  assert.deepEqual(await api.listBooks('a b'), { books: [], nextCursor: 'c2' });
  assert.equal(seen[0].path, '/api/books?cursor=a%20b');
  await api.listBooks(null);
  assert.equal(seen[1].path, '/api/books');
});

test('a request that gets no answer is a stopped runtime, and a 401 is an ended session', async () => {
  const stopped = client(() => {
    throw new TypeError('Failed to fetch');
  });
  const one = await failureOf(stopped.api.getBook('b'));
  assert.equal(one.kind, 'runtime_stopped');
  const ended = client(() => jsonResponse(401, { error: { code: 'session_expired', message: 'm' }, request_id: 'r' }));
  const two = await failureOf(ended.api.getProgress('b'));
  assert.equal(two.kind, 'session_expired');
  assert.equal(two.status, 401);
  // A 401 whose body is a page, not JSON.
  const page = client(() => new Response('<html></html>', { status: 401, headers: { 'Content-Type': 'text/html' } }));
  assert.equal((await failureOf(page.api.getText('b'))).kind, 'session_expired');
});

test('a 409 revision_conflict carries the current record, operation_id_reused is its own kind, other errors keep status and code', async () => {
  const current = { revision: 4, locator: { format: 'txt', schema_version: 1, content_version: 'h', position: { text_offset: 9 } }, saved_at: 't' };
  const conflict = client(() => jsonResponse(409, { error: { code: 'revision_conflict', message: 'm' }, data: { current }, request_id: 'r' }));
  const a = await failureOf(conflict.api.putProgress('b', request));
  assert.equal(a.kind, 'conflict');
  assert.equal(a.current?.revision, 4);
  const reused = client(() => jsonResponse(409, { error: { code: 'operation_id_reused', message: 'm' }, request_id: 'r' }));
  assert.equal((await failureOf(reused.api.putProgress('b', request))).kind, 'operation_reused');
  const invalid = client(() => jsonResponse(422, { error: { code: 'invalid_locator', message: 'm' }, request_id: 'r' }));
  const c = await failureOf(invalid.api.putProgress('b', request));
  assert.deepEqual([c.kind, c.status, c.code], ['http', 422, 'invalid_locator']);
  const crash = client(() => new Response('Internal Server Error', { status: 500 }));
  const d = await failureOf(crash.api.getBook('b'));
  assert.deepEqual([d.kind, d.status, d.code], ['http', 500, null]);
});

test('the messages for a stopped runtime and an ended session name the fix', () => {
  assert.equal(RUNTIME_STOPPED_MESSAGE, "Readnest isn't running. Start it with npm start.");
  assert.match(SESSION_EXPIRED_MESSAGE, /npm run open/);
  assert.equal(failureMessage(new ApiFailure('runtime_stopped', 0, null)), RUNTIME_STOPPED_MESSAGE);
  assert.equal(failureMessage(new ApiFailure('session_expired', 401, null)), SESSION_EXPIRED_MESSAGE);
  assert.match(importFailureMessage('not_utf8'), /UTF-8/);
  assert.match(importFailureMessage('file_too_large'), /32 MiB/);
  assert.match(importFailureMessage(null), /failed/);
});

test('cancelImport and retryImport POST to the import, and their refusals keep the 409 codes (DES-0002, Interfaces)', async () => {
  const { api, seen } = client((path) => {
    if (path.endsWith('/cancel')) return jsonResponse(200, { data: { import_id: 'imp 1', state: 'canceled' }, meta: { request_id: 'r' } });
    if (path.endsWith('/retry')) return jsonResponse(202, { data: { import_id: 'imp 1', state: 'queued' }, meta: { request_id: 'r' } });
    return jsonResponse(404, { error: { code: 'not_found', message: 'x' }, request_id: 'r' });
  });
  assert.deepEqual(await api.cancelImport('imp 1'), { import_id: 'imp 1', state: 'canceled' });
  assert.deepEqual(await api.retryImport('imp 1'), { import_id: 'imp 1', state: 'queued' });
  assert.deepEqual(
    seen.map((s) => [s.path, s.init?.method]),
    [
      ['/api/imports/imp%201/cancel', 'POST'],
      ['/api/imports/imp%201/retry', 'POST'],
    ],
  );

  const refused = client((path) => jsonResponse(409, { error: { code: path.endsWith('/cancel') ? 'not_cancelable' : 'not_retryable', message: 'x' }, request_id: 'r' }));
  const cancel = await failureOf(refused.api.cancelImport('i'));
  assert.deepEqual([cancel.kind, cancel.status, cancel.code], ['http', 409, 'not_cancelable']);
  const retry = await failureOf(refused.api.retryImport('i'));
  assert.deepEqual([retry.kind, retry.status, retry.code], ['http', 409, 'not_retryable']);
});

test('postImport passes the abort signal, and an aborted upload rejects as a request with no answer', async () => {
  const controller = new AbortController();
  const { api, seen } = client((_path, init) => {
    controller.abort();
    if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    return jsonResponse(202, { data: {}, meta: { request_id: 'r' } });
  });
  const failure = await failureOf(api.postImport(new File(['x'], 'a.epub'), { signal: controller.signal }));
  assert.equal(failure.kind, 'runtime_stopped');
  assert.equal(seen[0].init?.signal, controller.signal);
});

test('coverUrl is the cover route of the book, with the id encoded', () => {
  assert.equal(createApiClient(async () => jsonResponse(200, {})).coverUrl('a/b'), '/api/books/a%2Fb/cover');
});

test('the new import failures have readable words that name no path or file (DES-0002, Interfaces)', () => {
  for (const code of ['drm_protected', 'encrypted_pdf', 'corrupt_pdf', 'invalid_archive', 'unsupported_layout', 'archive_too_large', 'not_cancelable', 'not_retryable']) {
    const message = importFailureMessage(code);
    assert.notEqual(message, importFailureMessage(null), code);
    assert.doesNotMatch(message, /[\/]|\.epub|\.pdf/i, code);
  }
  assert.match(importFailureMessage('unsupported_format'), /EPUB, PDF and text/);
  assert.match(importFailureMessage('encrypted_pdf'), /password/);
  assert.match(importFailureMessage('processing_failed'), /Retry it, or discard it/);
});

const bookmark = {
  id: 'b1',
  locator: { format: 'txt' as const, schema_version: 1 as const, content_version: 'h', position: { text_offset: 3 } },
  label: 'Passage 1.',
  revision: 1,
  created_at: '2026-11-28T10:00:00.000Z',
  updated_at: '2026-11-28T10:00:00.000Z',
  updated_in: 'tab-aaaaaaaa',
};

test('the bookmark routes send JSON as the contracts say, and a stale or deleted answer is told apart', async () => {
  const { api, seen } = client((path, init) => {
    if (init?.method === 'DELETE') return jsonResponse(409, { error: { code: 'record_deleted', message: 'm' }, request_id: 'r', data: { current: { id: 'b1', revision: 3, deleted_at: 't' } } });
    if (init?.method === 'PATCH') return jsonResponse(409, { error: { code: 'revision_conflict', message: 'm' }, request_id: 'r', data: { current: { ...bookmark, revision: 4 } } });
    if (init?.method === 'POST') return jsonResponse(201, { data: bookmark, meta: { request_id: 'r' } });
    return jsonResponse(200, { data: [bookmark], meta: { request_id: 'r', next_cursor: path.includes('cursor') ? null : 'c1' } });
  });
  assert.deepEqual(await api.listBookmarks('book 1', null), { bookmarks: [bookmark], nextCursor: 'c1' });
  assert.equal(seen[0].path, '/api/books/book%201/bookmarks?limit=100');
  assert.equal((await api.listBookmarks('book 1', 'c1')).nextCursor, null);
  assert.equal(seen[1].path, '/api/books/book%201/bookmarks?limit=100&cursor=c1');

  const created = { operation_id: 'op-00000001', tab_id: 'tab-aaaaaaaa', locator: bookmark.locator, label: 'Passage 1.' };
  assert.deepEqual(await api.createBookmark('book 1', created), bookmark);
  assert.equal(seen[2].path, '/api/books/book%201/bookmarks');
  assert.equal(seen[2].init?.method, 'POST');
  assert.deepEqual(JSON.parse(seen[2].init?.body as string), created);

  const stale = await failureOf(api.updateBookmark('b1', { operation_id: 'op-00000002', expected_revision: 1, tab_id: 'tab-aaaaaaaa', label: 'New' }));
  assert.equal(stale.kind, 'conflict');
  assert.equal((stale.current as { revision: number }).revision, 4);
  assert.equal(seen[3].path, '/api/bookmarks/b1');

  const deleted = await failureOf(api.deleteBookmark('b1', { operation_id: 'op-00000003', expected_revision: 1, tab_id: 'tab-aaaaaaaa' }));
  assert.equal(deleted.kind, 'deleted');
  assert.deepEqual(deleted.tombstone, { id: 'b1', revision: 3, deleted_at: 't' });
  assert.equal(seen[4].init?.method, 'DELETE');
  assert.deepEqual(JSON.parse(seen[4].init?.body as string), { operation_id: 'op-00000003', expected_revision: 1, tab_id: 'tab-aaaaaaaa' });
});

test('T-0078: the session-expired words of the hosted demo ask for a reload, not a launch link', () => {
  const holder = globalThis as { document?: unknown };
  const saved = holder.document;
  try {
    assert.equal(sessionExpiredMessage(), SESSION_EXPIRED_MESSAGE, 'outside a browser: the local words');
    holder.document = { documentElement: { dataset: {} } };
    assert.equal(sessionExpiredMessage(), SESSION_EXPIRED_MESSAGE, 'the local app');
    holder.document = { documentElement: { dataset: { demo: '1' } } };
    assert.equal(sessionExpiredMessage(), DEMO_SESSION_EXPIRED_MESSAGE);
    assert.equal(failureMessage(new ApiFailure('session_expired', 401, null)), DEMO_SESSION_EXPIRED_MESSAGE);
    assert.match(DEMO_SESSION_EXPIRED_MESSAGE, /Reload the page/);
    assert.doesNotMatch(DEMO_SESSION_EXPIRED_MESSAGE, /npm|terminal|link/);
  } finally {
    holder.document = saved;
  }
});
