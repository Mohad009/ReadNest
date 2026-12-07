// What the library page does with the files it is given, and what each import row offers (UPL-01, UPL-05, UPL-08, LOC-07,
// AC-001-4; DES-0002 Behaviour 1 and 2; R-0001/F3). A file the server would refuse before reading its body is not sent: it gets
// a failed row with the reason, and is never queued. A row can be canceled while it waits, is sent or is processed; a failure
// that is not a verdict on the file offers Retry and Discard; a rejected file shows its reason and no Retry. An upload canceled
// while it was being sent is never aborted: its answer decides what the cancel does (R1/F2 of the T-0013 review).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importFailureMessage } from '../src/features/api/messages.ts';
import {
  CANCELED_MESSAGE,
  canceledUploadStep,
  formatOfName,
  IMPORT_ACCEPT,
  importLimitsText,
  phaseOfBookState,
  refusalBeforeSending,
  rowActions,
  rowChangeForStatus,
  rowsForNewFiles,
  tooLargeMessage,
  waitingRow,
  type ImportRow,
  type UploadAnswer,
} from '../src/features/library/import-rows.ts';
import { EPUB_MAX_BYTES, PDF_MAX_BYTES, RETRYABLE_FAILURES, TXT_MAX_BYTES, type ErrorCode } from '../src/lib/contracts.ts';

const file = (name: string, size = 10): File => ({ name, size }) as File;
const keys = (): (() => string) => {
  let next = 0;
  return () => `row-${(next += 1)}`;
};
const row = (change: Partial<ImportRow>, name = 'book.epub'): ImportRow => ({ ...waitingRow('k', file(name)), ...change });

test('a name that is not .txt, .epub or .pdf is refused before sending, with the message the 415 maps to', () => {
  for (const name of ['notes.md', 'no-extension', 'notes.txt.exe', 'notes.txt ', 'archive.zip', '.txt.bak', 'book.epub.zip', 'scan.pdfx', 'book.mobi']) {
    assert.equal(refusalBeforeSending(file(name)), importFailureMessage('unsupported_format'), name);
  }
  assert.equal(importFailureMessage('unsupported_format'), 'Readnest imports EPUB, PDF and text (.txt) files.');
});

test('.txt, .epub and .pdf in any case are sent, and choose their format', () => {
  for (const [name, format] of [
    ['notes.txt', 'txt'],
    ['NOTES.TXT', 'txt'],
    ['the quiet tide.txt', 'txt'],
    ['كتاب.txt', 'txt'],
    ['.txt', 'txt'],
    ['book.epub', 'epub'],
    ['Book.EPUB', 'epub'],
    ['رحلة المصباح.epub', 'epub'],
    ['scan.pdf', 'pdf'],
    ['SCAN.Pdf', 'pdf'],
  ] as const) {
    assert.equal(refusalBeforeSending(file(name)), null, name);
    assert.equal(formatOfName(name), format, name);
  }
  assert.equal(formatOfName('notes.md'), null);
});

test("each format's limit applies to its own files: exactly the limit is sent, one byte over is refused with that format's limit", () => {
  assert.equal(refusalBeforeSending(file('big.txt', TXT_MAX_BYTES)), null);
  assert.equal(refusalBeforeSending(file('big.txt', TXT_MAX_BYTES + 1)), tooLargeMessage('txt'));
  assert.equal(tooLargeMessage('txt'), 'This file is too large. A text file can be up to 32 MiB.');
  assert.equal(refusalBeforeSending(file('big.epub', TXT_MAX_BYTES + 1)), null, 'an EPUB over 32 MiB is still within its 100 MiB');
  assert.equal(refusalBeforeSending(file('big.epub', EPUB_MAX_BYTES)), null);
  assert.equal(refusalBeforeSending(file('big.epub', EPUB_MAX_BYTES + 1)), tooLargeMessage('epub'));
  assert.equal(tooLargeMessage('epub'), 'This file is too large. An EPUB can be up to 100 MiB.');
  assert.equal(refusalBeforeSending(file('big.pdf', PDF_MAX_BYTES)), null);
  assert.equal(refusalBeforeSending(file('big.pdf', PDF_MAX_BYTES + 1)), tooLargeMessage('pdf'));
  assert.equal(tooLargeMessage('pdf'), 'This file is too large. A PDF can be up to 100 MiB.');
  assert.equal(refusalBeforeSending(file('big.zip', EPUB_MAX_BYTES + 1)), importFailureMessage('unsupported_format'), 'the server checks the name before the size');
});

test('the limits shown before import come from the limits the runtime enforces (LOC-07), and the picker offers the three formats', () => {
  assert.equal(importLimitsText(), 'EPUB and PDF books up to 100 MiB each, UTF-8 text (.txt) files up to 32 MiB.');
  for (const accepted of ['.epub', '.pdf', '.txt']) assert.ok(IMPORT_ACCEPT.split(',').includes(accepted), accepted);
});

test('dropping a mix: the refused files get failed rows with their reason and are never queued', () => {
  const dropped = [file('one.txt'), file('book.epub', 10 * 1024 * 1024), file('notes.md'), file('scan.pdf'), file('huge.txt', TXT_MAX_BYTES + 1)];
  const { rows, queued } = rowsForNewFiles(dropped, keys());
  assert.deepEqual(
    rows.map((r) => [r.key, r.file.name, r.phase, r.message, r.importId, r.busy]),
    [
      ['row-1', 'one.txt', 'queued', null, null, false],
      ['row-2', 'book.epub', 'queued', null, null, false],
      ['row-3', 'notes.md', 'failed', importFailureMessage('unsupported_format'), null, false],
      ['row-4', 'scan.pdf', 'queued', null, null, false],
      ['row-5', 'huge.txt', 'failed', tooLargeMessage('txt'), null, false],
    ],
  );
  assert.deepEqual(queued, ['row-1', 'row-2', 'row-4'], 'only the files that will be sent wait for an upload slot');
  assert.deepEqual(rowsForNewFiles([], keys()), { rows: [], queued: [] });
});

test('a job status becomes its row: canceled is its own outcome, a retryable failure offers Retry, a rejection does not', () => {
  assert.equal(phaseOfBookState('canceled'), 'canceled');
  assert.deepEqual(rowChangeForStatus({ state: 'canceled', error_code: null, book_id: 'b' }), { phase: 'canceled', message: CANCELED_MESSAGE, recovery: 'resend' });
  assert.deepEqual(rowChangeForStatus({ state: 'processing', error_code: null, book_id: 'b' }), { phase: 'preparing', bookId: 'b', message: null, recovery: 'none' });
  assert.deepEqual(rowChangeForStatus({ state: 'ready', error_code: null, book_id: 'b' }).phase, 'ready');
  for (const code of RETRYABLE_FAILURES) {
    assert.deepEqual(rowChangeForStatus({ state: 'failed', error_code: code, book_id: 'b' }), { phase: 'failed', message: importFailureMessage(code), recovery: 'retry' }, code);
  }
  const rejections: ErrorCode[] = ['drm_protected', 'encrypted_pdf', 'corrupt_pdf', 'invalid_archive', 'unsupported_layout', 'archive_too_large', 'not_utf8', 'binary_content', 'empty_file'];
  for (const code of rejections) {
    const change = rowChangeForStatus({ state: 'failed', error_code: code, book_id: 'b' });
    assert.deepEqual(change, { phase: 'failed', message: importFailureMessage(code), recovery: 'none' }, code);
    assert.notEqual(change.message, importFailureMessage(null), `${code} has its own words`);
  }
});

test('the buttons of a row: Cancel while waiting, sending or processing; Retry and Discard for a retryable failure; none for a rejection', () => {
  assert.deepEqual(rowActions(row({ phase: 'queued' })), ['cancel']);
  assert.deepEqual(rowActions(row({ phase: 'uploading' })), ['cancel']);
  assert.deepEqual(rowActions(row({ phase: 'checking', importId: 'i' })), ['cancel']);
  assert.deepEqual(rowActions(row({ phase: 'preparing', importId: 'i' })), ['cancel']);
  assert.deepEqual(rowActions(row({ phase: 'checking', importId: null })), [], 'nothing to cancel without the job');
  assert.deepEqual(rowActions(row({ phase: 'failed', importId: 'i', recovery: 'retry' })), ['retry', 'discard']);
  assert.deepEqual(rowActions(row({ phase: 'failed', importId: null, recovery: 'retry' })), [], 'Retry needs the job');
  assert.deepEqual(rowActions(row({ phase: 'failed', importId: 'i', recovery: 'none' })), [], 'a rejected file has no Retry');
  assert.deepEqual(rowActions(row({ phase: 'failed', recovery: 'resend' })), ['resend'], 'a request with no answer can be sent again');
  assert.deepEqual(rowActions(row({ phase: 'failed', recovery: 'resend' }, 'notes.md')), [], 'never a file the runtime refuses by name');
  assert.deepEqual(rowActions(row({ phase: 'failed', recovery: 'none' }, 'notes.md')), []);
  assert.deepEqual(rowActions(row({ phase: 'canceled', recovery: 'resend' })), ['resend']);
  assert.deepEqual(rowActions(row({ phase: 'duplicate', bookId: 'b' })), ['open']);
  assert.deepEqual(rowActions(row({ phase: 'ready', bookId: 'b' })), []);
});

test('Cancel while a file is being sent: an import the runtime accepted is canceled by id, and the row shows it until the runtime answers', () => {
  const step = canceledUploadStep({ kind: 'accepted', importId: 'imp-1', bookId: 'book-1', state: 'importing' });
  assert.deepEqual(step, { kind: 'cancel', importId: 'imp-1', change: { phase: 'checking', importId: 'imp-1', bookId: 'book-1', message: null, busy: true } });
  // The row it makes still offers Cancel (shown as "Canceling…" and disabled while busy), so a cancel with no answer can be pressed again.
  assert.deepEqual(rowActions(row(step.change)), ['cancel']);
  assert.equal(row(step.change).busy, true);
  const processing = canceledUploadStep({ kind: 'accepted', importId: 'imp-2', bookId: 'book-2', state: 'processing' });
  assert.equal(processing.kind, 'cancel');
  assert.equal(processing.change.phase, 'preparing');
});

test('Cancel while a file is being sent: no import to cancel, so the row shows how the request ended', () => {
  assert.deepEqual(canceledUploadStep({ kind: 'duplicate', bookId: 'book-9' }), { kind: 'show', change: { phase: 'duplicate', bookId: 'book-9', busy: false } }, 'nothing new was added: the book that was already there');
  const refused: UploadAnswer = { kind: 'failed', answered: true, message: importFailureMessage('file_too_large') };
  assert.deepEqual(canceledUploadStep(refused), { kind: 'show', change: { phase: 'canceled', message: CANCELED_MESSAGE, recovery: 'resend', busy: false } }, 'a refusal keeps nothing');
  const noAnswer: UploadAnswer = { kind: 'failed', answered: false, message: 'Readnest is not running.' };
  assert.deepEqual(
    canceledUploadStep(noAnswer),
    { kind: 'show', change: { phase: 'failed', message: 'Readnest is not running.', recovery: 'resend', busy: false } },
    'with no answer the runtime may have the file: never "Nothing was added"',
  );
  for (const answer of [refused, noAnswer]) {
    const change = canceledUploadStep(answer).change;
    assert.deepEqual(rowActions(row(change)), ['resend'], 'the file can be sent again');
  }
});
