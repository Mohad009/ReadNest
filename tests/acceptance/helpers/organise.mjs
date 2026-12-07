// Shared helpers for M-0004's black-box acceptance tests (docs/specs/DES-0004-library-organisation-and-deletion.md,
// Interfaces): the book, collection and deletion routes, driven over HTTP with the session cookie and the exact
// Origin as the earlier milestones' helpers do. Nothing here imports the app's code.
import assert from 'node:assert/strict';
import { sendJson } from './annotations.mjs';
import { operationId } from './books.mjs';

/** PATCH /api/books/:id with Mutation<{title?, author?, reading_status?, favorite?}>. */
export function patchBook(rt, cookie, bookId, expectedRevision, fields, { opId = operationId('bk') } = {}) {
  return sendJson(rt, cookie, 'PATCH', `/api/books/${bookId}`, { operation_id: opId, expected_revision: expectedRevision, ...fields });
}

/** A PATCH that must answer 200; returns the BookDetail. */
export async function patchedBook(rt, cookie, bookId, expectedRevision, fields, what) {
  const response = await patchBook(rt, cookie, bookId, expectedRevision, fields);
  assert.equal(response.status, 200, `${what}: ${response.status} ${response.text.slice(0, 300)}`);
  return response.json().data;
}

/** True for a favourite book, whether the API writes the mark as a boolean or as 1. */
export function isFavourite(book) {
  return book.favorite === true || book.favorite === 1;
}

export async function collectionList(rt, cookie) {
  const response = await sendJson(rt, cookie, 'GET', '/api/collections');
  assert.equal(response.status, 200, `GET /api/collections: ${response.status} ${response.text.slice(0, 300)}`);
  return response.json().data;
}

export function createCollection(rt, cookie, name, { opId = operationId('col') } = {}) {
  return sendJson(rt, cookie, 'POST', '/api/collections', { operation_id: opId, name });
}

/** A create that must answer 201; returns {id, name, revision, book_count}. */
export async function createdCollection(rt, cookie, name) {
  const response = await createCollection(rt, cookie, name);
  assert.equal(response.status, 201, `create collection "${name}": ${response.status} ${response.text.slice(0, 300)}`);
  return response.json().data;
}

export function renameCollection(rt, cookie, id, expectedRevision, name) {
  return sendJson(rt, cookie, 'PATCH', `/api/collections/${id}`, { operation_id: operationId('col'), expected_revision: expectedRevision, name });
}

export function removeCollection(rt, cookie, id, expectedRevision) {
  return sendJson(rt, cookie, 'DELETE', `/api/collections/${id}`, { operation_id: operationId('col'), expected_revision: expectedRevision });
}

/** PUT or DELETE /api/collections/:id/books/:book_id; returns the response. */
export function setMembership(rt, cookie, collectionId, bookId, member) {
  return sendJson(rt, cookie, member ? 'PUT' : 'DELETE', `/api/collections/${collectionId}/books/${bookId}`, { operation_id: operationId('mem') });
}

/** A membership change that must answer 200 with the given `member`; returns its data. */
export async function changedMembership(rt, cookie, collectionId, bookId, member, what) {
  const response = await setMembership(rt, cookie, collectionId, bookId, member);
  assert.equal(response.status, 200, `${what}: ${response.status} ${response.text.slice(0, 300)}`);
  const data = response.json().data;
  assert.deepEqual(data, { collection_id: collectionId, book_id: bookId, member }, `${what}: the answer names the collection, the book and whether it is a member`);
  return data;
}

/** The error code of a JSON error answer. */
export function errorCode(response) {
  return response.json().error?.code;
}
