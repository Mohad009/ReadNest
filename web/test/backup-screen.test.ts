// What the Backup and restore page and Details' downloads say (DES-0005, Behaviour 1 to 7; UI states): the progress, ready and done
// lines, the plain refusals of a restore, the restore's summary, and the file name a download is saved under. The page itself is
// driven in the browser by AC-005-7 (tests/acceptance/ac-005-7.test.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ArchiveJob } from '../src/lib/contracts.ts';
import { ApiFailure, attachmentName } from '../src/features/api/client.ts';
import { RUNTIME_STOPPED_MESSAGE, SESSION_EXPIRED_MESSAGE } from '../src/features/api/messages.ts';
import {
  BACKUP_DOWNLOADED,
  backupFailureLine,
  backupProgressLine,
  backupReadyLine,
  countsLabel,
  requestFailureLine,
  restoreFailureLine,
  restoreProgressLine,
  restoreSummaryOf,
  restoredLine,
  sizeLabel,
  uploadLine,
  whenLabel,
} from '../src/features/backup/archive-messages.ts';
import { downloadFailureMessage, downloadPath, fallbackFileName } from '../src/features/library/downloads.ts';

const job = (over: Partial<ArchiveJob>): ArchiveJob => ({
  id: 'j1',
  kind: 'backup',
  state: 'running',
  progress: { done: 0, total: 0 },
  byte_size: null,
  summary: null,
  error_code: null,
  error_detail: null,
  created_at: '2026-12-05T14:32:00.000Z',
  expires_at: null,
  ...over,
});

test('the progress lines count books once the count is known', () => {
  assert.equal(backupProgressLine(job({})), 'Preparing your backup…');
  assert.equal(backupProgressLine(job({ progress: { done: 12, total: 40 } })), 'Preparing your backup… 12 of 40 books');
  assert.equal(restoreProgressLine(job({ kind: 'restore', progress: { done: 1, total: 1 } })), 'Checking the backup… 1 of 1 book');
  assert.equal(uploadLine(40, 100), 'Uploading… 40%');
  assert.equal(uploadLine(0, 0), 'Uploading… 0%');
  assert.equal(uploadLine(120, 100), 'Uploading… 100%');
});

test('a ready backup gives its size', () => {
  assert.equal(backupReadyLine(job({ state: 'ready', byte_size: 1_200_000_000 })), 'Your backup is ready (1.2 GB).');
  assert.equal(backupReadyLine(job({ state: 'ready' })), 'Your backup is ready.');
  assert.equal(sizeLabel(512), '512 bytes');
  assert.equal(sizeLabel(12_400), '12 KB');
  assert.equal(sizeLabel(3_450_000), '3.5 MB');
  assert.equal(sizeLabel(340_000_000), '340 MB');
});

test('a downloaded backup says to make it again if the browser did not save it (Readnest kept no copy once it was sent)', () => {
  assert.equal(BACKUP_DOWNLOADED, 'Backup downloaded. Readnest kept no copy. If your browser did not save the file, make the backup again.');
});

test("a restore's summary is read only in the runtime's shape, and the page counts what it holds", () => {
  const counts = { books: 40, highlights: 212, bookmarks: 31, collections: 4 };
  const staged = job({ kind: 'restore', state: 'staged', summary: { created_at: '2026-12-05T14:32:00.000Z', backup: counts, library: { books: 1, highlights: 0, bookmarks: 1, collections: 0 } } });
  const summary = restoreSummaryOf(staged);
  assert.ok(summary);
  assert.equal(countsLabel(summary.backup), '40 books, 212 highlights, 31 bookmarks, 4 collections');
  assert.equal(countsLabel(summary.library!), '1 book, 0 highlights, 1 bookmark, 0 collections');
  assert.equal(restoreSummaryOf(job({ kind: 'restore', summary: { created_at: 'x', backup: counts, library: null } }))?.library, null);
  for (const bad of [null, 'text', { created_at: 5, backup: counts }, { created_at: 'x', backup: { books: 1 } }]) assert.equal(restoreSummaryOf(job({ summary: bad })), null, JSON.stringify(bad));
  assert.match(restoredLine(summary), /^Library restored from the backup of \d{1,2} December 2026\.$/);
  assert.equal(restoredLine(null), 'Library restored from the backup.');
  assert.match(whenLabel('2026-12-05T14:32:00.000Z'), /^\d{1,2} December 2026 at \d{2}:\d{2}$/);
});

test('every refused restore has a plain message that says what to do (DES-0005, Behaviour 7)', () => {
  assert.equal(restoreFailureLine('restore_invalid', null), 'This file is not a Readnest backup.');
  assert.equal(restoreFailureLine('restore_invalid', 'a book file does not match its hash'), 'This backup is damaged: a book file does not match its hash.');
  assert.equal(restoreFailureLine('restore_incompatible', null), 'This backup was made by a newer version of Readnest. Update Readnest, then restore it.');
  assert.equal(restoreFailureLine('restore_too_large', 'more than 10,000 books'), 'This backup is larger than Readnest can restore (more than 10,000 books).');
  assert.equal(restoreFailureLine('disk_full', 'about 300 MiB more is needed'), 'There is not enough free disk space to restore this backup: about 300 MiB more is needed.');
  assert.equal(restoreFailureLine('restore_failed', 'Salt <b>Road</b>'), 'The book "Salt <b>Road</b>" in this backup could not be prepared again, so nothing was restored.');
  assert.equal(restoreFailureLine('restore_busy', null), 'Finish or cancel the imports in progress first.');
  assert.match(restoreFailureLine('restore_interrupted', null), /nothing was restored/);
  assert.match(restoreFailureLine(null, null), /nothing was restored/);
  assert.equal(backupFailureLine('backup_failed', 'Salt Road'), 'The file of "Salt Road" is not as it was imported, so the backup was not made.');
  assert.equal(backupFailureLine('backup_failed', null), 'Readnest stopped while making your backup. Make it again.');
  assert.match(backupFailureLine('disk_full', null), /not enough free disk space/);
});

test('a request the page made says why it failed', () => {
  assert.equal(requestFailureLine(new ApiFailure('runtime_stopped', 0, null), 'backup'), RUNTIME_STOPPED_MESSAGE);
  assert.equal(requestFailureLine(new ApiFailure('session_expired', 401, 'session_expired'), 'restore'), SESSION_EXPIRED_MESSAGE);
  assert.match(requestFailureLine(new ApiFailure('http', 409, 'job_busy'), 'backup'), /already in progress/);
  assert.match(requestFailureLine(new ApiFailure('http', 507, 'disk_full'), 'backup'), /not enough free disk space/);
  assert.match(requestFailureLine(new ApiFailure('http', 413, 'restore_too_large'), 'restore'), /larger than Readnest can restore/);
  assert.equal(requestFailureLine(new ApiFailure('http', 409, 'restore_busy'), 'restore'), 'Finish or cancel the imports in progress first.');
});

test('a download is saved under the name the runtime offers: its UTF-8 name, else its plain one', () => {
  assert.equal(attachmentName(`attachment; filename="Pride and Prejudice.epub"; filename*=UTF-8''Pride%20and%20Prejudice.epub`), 'Pride and Prejudice.epub');
  assert.equal(attachmentName(`attachment; filename="_____.txt"; filename*=UTF-8''%D9%82%D8%B5%D8%A9.txt`), 'قصة.txt');
  assert.equal(attachmentName('attachment; filename="a \\"b\\".md"'), 'a "b".md');
  assert.equal(attachmentName(`attachment; filename="plain.txt"; filename*=UTF-8''%E0%A4%A`), 'plain.txt', 'a broken encoding falls back to the plain name');
  assert.equal(attachmentName('attachment'), null);
  assert.equal(attachmentName(null), null);
});

test("Details' download failures say what happened; a changed file is named as such", () => {
  assert.equal(downloadFailureMessage(new ApiFailure('runtime_stopped', 0, null), 'original'), RUNTIME_STOPPED_MESSAGE);
  assert.match(downloadFailureMessage(new ApiFailure('http', 404, 'not_found'), 'notes'), /not in your library/);
  assert.match(downloadFailureMessage(new ApiFailure('http', 409, 'content_mismatch'), 'original'), /not as it was imported/);
  assert.match(downloadFailureMessage(new ApiFailure('http', 500, null), 'notes'), /could not be exported/);
});

test('a download from Details or a book menu asks the same address and has a name when the runtime offers none (T-0051)', () => {
  assert.equal(downloadPath('b/1', { kind: 'original' }), '/api/books/b%2F1/download');
  assert.equal(downloadPath('b1', { kind: 'notes', format: 'json' }), '/api/books/b1/notes-export?format=json');
  assert.equal(fallbackFileName('epub', { kind: 'original' }), 'book.epub');
  assert.equal(fallbackFileName('pdf', { kind: 'notes', format: 'markdown' }), 'notes.md');
  assert.equal(fallbackFileName('txt', { kind: 'notes', format: 'json' }), 'notes.json');
});
