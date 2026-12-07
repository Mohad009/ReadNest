// AC-002-4 (UPL-05/08, LOC-05; docs/specs/DES-0002-epub-pdf-content-frame.md, Behaviour 2, Interfaces, Failure,
// invariant I9): cancelling a queued or running import makes it canceled and removes its folders; retrying an import
// that failed with processing_failed requeues the same book and it becomes ready without a duplicate; a rejected
// file is not retryable and a finished import is not cancelable.
//
// The runtime has no test hooks, so the tests make the conditions from outside: a generated EPUB of 6,000 chapters,
// each of which the worker must parse and sanitise, keeps its job running for seconds, long enough to be seen and
// cancelled, and stopping the runtime during processing until DES-0001's startup
// reconcile gives up (3 attempts) produces processing_failed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request, signIn, startRuntime, waitFor, withRuntime } from './helpers/runtime.mjs';
import { awaitSettled, corpus, fixture, importAccepted, importReady, importStatus, leftoverJobFolders, listBooks, resourceRows } from './helpers/books.mjs';

function post(rt, cookie, urlPath) {
  return request(rt, { method: 'POST', path: urlPath, cookie, origin: rt.origin });
}

async function awaitState(rt, cookie, importId, wanted, what) {
  let last;
  await waitFor(
    async () => {
      last = await importStatus(rt, cookie, importId);
      if (['ready', 'failed', 'canceled'].includes(last.state) && !wanted.includes(last.state)) {
        throw new Error(`${what}: the import settled as ${last.state} (${last.error_code}) before reaching ${wanted.join('/')}`);
      }
      return wanted.includes(last.state);
    },
    { what, intervalMs: 10, timeoutMs: 60_000 },
  );
  return last;
}

async function assertCanceledAndClean(rt, cookie, accepted, label) {
  const status = await awaitSettled(rt, cookie, accepted.import_id);
  assert.equal(status.state, 'canceled', `${label}: the import is canceled`);
  await waitFor(
    () => {
      const { staging, work } = leftoverJobFolders(rt.dataDir);
      return staging.length === 0 && work.length === 0;
    },
    { what: `${label}: its staging and work folders to go`, timeoutMs: 15_000 },
  );
  assert.deepEqual(resourceRows(rt.dataDir, accepted.book_id), [], `${label}: no book_resources row`);
  assert.equal((await listBooks(rt, cookie)).some((book) => book.id === accepted.book_id), false, `${label}: not listed`);
}

test('AC-002-4 cancelling a running import makes it canceled and removes its folders', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const accepted = await importAccepted(rt, cookie, 'long-lantern-walk.epub', corpus.heavyEpub(6000, 1));
    await awaitState(rt, cookie, accepted.import_id, ['processing'], 'the heavy import to be processing');
    const cancel = await post(rt, cookie, `/api/imports/${accepted.import_id}/cancel`);
    assert.equal(cancel.status, 200, cancel.text.slice(0, 300));
    assert.deepEqual(cancel.json().data, { import_id: accepted.import_id, state: 'canceled' });
    await assertCanceledAndClean(rt, cookie, accepted, 'the running import');
  });
});

test('AC-002-4 cancelling a queued import makes it canceled while the running one carries on', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const running = await importAccepted(rt, cookie, 'long-lantern-walk.epub', corpus.heavyEpub(6000, 2));
    await awaitState(rt, cookie, running.import_id, ['processing'], 'the first import to be processing');
    const queued = await importAccepted(rt, cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
    const before = await importStatus(rt, cookie, queued.import_id);
    assert.notEqual(before.state, 'processing', 'jobs run one at a time, so the second waits');
    const cancel = await post(rt, cookie, `/api/imports/${queued.import_id}/cancel`);
    assert.equal(cancel.status, 200, cancel.text.slice(0, 300));
    assert.equal(cancel.json().data.state, 'canceled');
    const first = await awaitSettled(rt, cookie, running.import_id);
    assert.equal(first.state, 'ready', 'the running import is not affected');
    await assertCanceledAndClean(rt, cookie, queued, 'the queued import');
    assert.equal((await listBooks(rt, cookie)).length, 1);
  });
});

test('AC-002-4 a finished import is not cancelable and a rejected or ready one is not retryable', async () => {
  await withRuntime(async (rt) => {
    const cookie = await signIn(rt);
    const ready = await importReady(rt, cookie, 'the-lantern-walk.epub', fixture('epub/the-lantern-walk.epub'));
    const rejected = await importAccepted(rt, cookie, 'drm-protected.epub', fixture('epub/rejected/drm-protected.epub'));
    const rejectedStatus = await awaitSettled(rt, cookie, rejected.import_id);
    assert.equal(rejectedStatus.error_code, 'drm_protected');

    for (const [label, accepted] of [['ready', ready], ['rejected', rejected]]) {
      const cancel = await post(rt, cookie, `/api/imports/${accepted.import_id}/cancel`);
      assert.equal(cancel.status, 409, `${label}: ${cancel.text.slice(0, 200)}`);
      assert.equal(cancel.json().error.code, 'not_cancelable');
      const retry = await post(rt, cookie, `/api/imports/${accepted.import_id}/retry`);
      assert.equal(retry.status, 409, `${label}: ${retry.text.slice(0, 200)}`);
      assert.equal(retry.json().error.code, 'not_retryable');
    }
    assert.equal((await importStatus(rt, cookie, ready.import_id)).state, 'ready', 'the refused calls changed nothing');
    assert.equal((await importStatus(rt, cookie, rejected.import_id)).state, 'failed');
  });
});

test('AC-002-4 retrying an import that failed with processing_failed requeues the same book and it becomes ready once', async () => {
  let rt = await startRuntime();
  const dataDir = rt.dataDir;
  try {
    const cookie = await signIn(rt);
    const accepted = await importAccepted(rt, cookie, 'long-lantern-walk.epub', corpus.heavyEpub(6000, 3));

    // Interrupt the job while it processes, restart, and repeat until the startup reconcile gives up.
    let status;
    for (let cycle = 0; cycle < 6; cycle++) {
      status = await importStatus(rt, cookie, accepted.import_id);
      if (status.state === 'failed') break;
      await awaitState(rt, cookie, accepted.import_id, ['processing', 'failed'], `cycle ${cycle}: processing`);
      status = await importStatus(rt, cookie, accepted.import_id);
      if (status.state === 'failed') break;
      await rt.stop({ keepData: true });
      rt = await startRuntime({ dataDir });
    }
    assert.equal(status?.state, 'failed', 'repeated interruptions end in failed');
    assert.equal(status.error_code, 'processing_failed');

    const retry = await post(rt, cookie, `/api/imports/${accepted.import_id}/retry`);
    assert.equal(retry.status, 202, retry.text.slice(0, 300));
    assert.deepEqual(retry.json().data, { import_id: accepted.import_id, state: 'queued' });
    const done = await awaitSettled(rt, cookie, accepted.import_id);
    assert.equal(done.state, 'ready', `the retried import becomes ready (${done.error_code})`);
    assert.equal(done.book_id, accepted.book_id, 'the same book');
    const books = await listBooks(rt, cookie);
    assert.equal(books.length, 1, 'no duplicate book');
    assert.equal(books[0].id, accepted.book_id);
  } finally {
    await rt.stop();
  }
});
