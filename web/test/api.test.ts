// The API helpers (DES-0001, "Interfaces": JSON envelopes and error codes) and the ID checks of the progress route. Books,
// imports and progress are in routes.test.ts and progress.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ApiError, ApiSuccess } from '../src/lib/contracts.ts';
import { apiData, apiError, parseId } from '../src/lib/local/api.ts';
import * as bookProgress from '../app/api/books/[id]/progress/route.ts';
import * as fallback from '../app/api/[...path]/route.ts';

const ID = '3f2b8c1e-5a6d-4e7f-9a0b-1c2d3e4f5a6b';
const HOSTILE = [
  '',
  '..',
  '.',
  'books',
  '../../owner.lock',
  '..\\..\\owner.lock',
  'C:\\Windows\\win.ini',
  '\\\\localhost\\c$\\windows',
  `${ID}\0`,
  `${ID}\n`,
  ` ${ID}`,
  `${ID}/text`,
  `{${ID}}`,
  ID.replaceAll('-', ''),
  ID.slice(0, -1),
  `${ID}0`,
  ID.replace('3f2b', 'zf2b'),
  'a'.repeat(300),
];

test('parseId: a canonical UUID is accepted and lower-cased, anything else is refused', () => {
  assert.equal(parseId(ID), ID);
  assert.equal(parseId(ID.toUpperCase()), ID);
  assert.equal(parseId('00000000-0000-0000-0000-000000000000'), '00000000-0000-0000-0000-000000000000');
  for (const hostile of HOSTILE) assert.equal(parseId(hostile), null, JSON.stringify(hostile));
});

test('apiError: the error envelope with a safe message, a request_id and no caching', async () => {
  const response = apiError('not_found', 404);
  assert.equal(response.status, 404);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const body = (await response.json()) as ApiError;
  assert.equal(body.error.code, 'not_found');
  assert.equal(typeof body.error.message, 'string');
  assert.ok(body.request_id);
  assert.notEqual(((await apiError('not_found', 404).json()) as ApiError).request_id, body.request_id, 'a new request_id each time');
});

test('apiData: the success envelope', async () => {
  const response = apiData([{ a: 1 }]);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = (await response.json()) as ApiSuccess<unknown>;
  assert.deepEqual(body.data, [{ a: 1 }]);
  assert.ok(body.meta.request_id);
});

test('routes: progress refuses a malformed ID with invalid_request before it looks at anything else', async () => {
  for (const id of HOSTILE) {
    const response = await bookProgress.GET(new Request('http://127.0.0.1/'), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 400, JSON.stringify(id));
    assert.equal(((await response.json()) as ApiError).error.code, 'invalid_request', JSON.stringify(id));
    const put = await bookProgress.PUT(new Request('http://127.0.0.1/', { method: 'PUT', body: '{}' }), { params: Promise.resolve({ id }) });
    assert.equal(put.status, 400, JSON.stringify(id));
  }
});

test('routes: an /api path nothing serves yet is a JSON not_found for every method, never an HTML page', async () => {
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    const response = await fallback[method]();
    assert.equal(response.status, 404, method);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/, method);
    assert.equal(((await response.json()) as ApiError).error.code, 'not_found', method);
  }
});
