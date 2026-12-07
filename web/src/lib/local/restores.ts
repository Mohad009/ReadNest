// Restoring a full backup (DES-0005: Behaviour 5 to 7; Data ownership, the restore lifecycle and the replace; Interfaces, POST
// /api/restores, POST /api/restores/:id/confirm and POST /api/archive-jobs/:id/cancel; Failure; invariants I28, I29 and I31; DATA-06).
//
// 1. Upload. POST /api/restores streams the archive to archives/<id>/upload.tar (Content-Length required; past the bounds 413
//    `restore_too_large`; 507 `disk_full` below twice the upload plus the prepared copies plus 100 MiB; 409 `job_busy` while another
//    backup or restore is active, I31). No row exists until the upload is complete and flushed; then the job is `validating`.
// 2. Validating. The archive is read as a stream of 512-byte ustar headers (ustar.ts), never extracted by a general tool: exactly the
//    manifest, library.json and each original named by its SHA-256, in the manifest's order, regular files only, with the sizes the
//    manifest states, then the end marker and nothing after it (restore-archive.ts checks the two JSON entries). Each original is
//    copied to archives/<id>/books/<new id>/original while its SHA-256 is checked; a mismatch fails the restore naming the book.
// 3. Preparing. Each original goes through the isolated worker exactly as an import does, one at a time and in the import runner's
//    worker slot; its output is validated as untrusted (jobs.ts) and placed in the staged book's prepared/. Every position, bookmark
//    and highlight is then checked against the newly prepared book with the API's own rules, and the records are written, under new
//    IDs, to staged.json. A book the worker rejects or cannot prepare fails the whole restore (`restore_failed`, the book's title).
// 4. Staged (24 h): the upload is deleted and the summary holds the backup's counts beside the library's.
// 5. Confirm: refused while an import is queued or running (409 `restore_busy`). The job is `replacing`, each staged book folder moves
//    into books/, and one transaction hides every current book for DES-0004's cleanup, deletes the collections and preferences,
//    inserts the staged library and marks the job `done`. Until that commit the library is as it was (I28).
//
// Start-up (recover): a restore left validating or preparing restarts from its kept upload, failing with `restore_interrupted` at the
// third attempt; a staged one stays staged until it expires; one left replacing did not commit (the commit marks it done), so it fails
// with `restore_interrupted`, and the moved book folders, which have no rows, are removed by reconcile (jobs.ts).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mkdir, open, readFile, rename, writeFile, type FileHandle } from 'node:fs/promises';
import type { ArchiveJob, BookFormat, ErrorCode, RestoreCounts, RestoreSummary, TextRange } from '../contracts.ts';
import { annotationSortKey, rangeProblem } from './annotations.ts';
import { LIBRARY_ENTRY, MANIFEST_ENTRY, MAX_ARCHIVE_BOOKS, MAX_LIBRARY_JSON_BYTES, MAX_MANIFEST_BYTES, originalEntry, toArchiveJob, type ManifestV1 } from './backups.ts';
import { sortKeyOf } from './bookmarks.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import type { DeletionService } from './deletions.ts';
import { newId } from './ids.ts';
import { DISK_HEADROOM_BYTES, discardOverrun, drainBody, reservationFor, statfsFreeBytes, titleFromFilename, OVERRUN, type Overrun } from './imports.ts';
import {
  PreparedOutputError,
  filesUnder,
  flush,
  movePreparedOutput,
  renameWithRetry,
  validatePreparedOutput,
  type PreparedRecord,
  type WorkerSlot,
} from './jobs.ts';
import { createKeyWriter } from './library-search.ts';
import { userVersion } from './migrations.ts';
import { createOperations, hasOnly, hashOf, isObject, operationIdOf } from './operations.ts';
import { createPreparedFacts } from './prepared.ts';
import { checkedLocator, type BookFacts } from './progress.ts';
import { checkLibrary, checkManifest, damaged, notABackup, RestoreError, type LibraryPlan, type PlanBook } from './restore-archive.ts';
import {
  archiveDir,
  bookDir,
  removeTree,
  restoreUpload,
  stagedBookDir,
  stagedBookOriginal,
  stagedBooksDir,
  stagedPlan,
  stagedPrepared,
  workDir,
} from './storage.ts';
import { BLOCK_SIZE, entryBytes, readHeader, type TarHeader } from './ustar.ts';
import { WORKER_EXIT_REJECTED, runWorker, workerCommand, type WorkerCommand, type WorkerOutcome } from './worker-process.ts';

const MIB = 1024 * 1024;
const CHUNK_BYTES = MIB;

/** How long a staged restore waits for its confirmation (DES-0005, restore lifecycle). */
export const STAGED_KEEP_MS = 24 * 60 * 60 * 1000;
/** A restore interrupted this many times while being checked or prepared fails (DES-0005, Failure). */
export const MAX_RESTORE_ATTEMPTS = 3;
/** The largest archive a restore takes: the manifest, library.json and 10,000 originals at the largest import limit, and the end marker. */
export const MAX_UPLOAD_BYTES = entryBytes(MAX_MANIFEST_BYTES) + entryBytes(MAX_LIBRARY_JSON_BYTES) + MAX_ARCHIVE_BOOKS * entryBytes(100 * MIB) + 2 * BLOCK_SIZE;
/** The tab ID a restored bookmark or highlight records as its last change (8 to 64 characters, as a tab ID is). */
export const RESTORED_IN = 'restored-backup';
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/** States in which any archive job is active: only one may be (I31). */
const ACTIVE_STATES = "'queued', 'running', 'validating', 'preparing', 'staged', 'replacing'";
const CANCELABLE = ['validating', 'preparing', 'staged'];

type Refusal = { kind: 'refused'; status: 400 | 404 | 409 | 413 | 500 | 507; code: ErrorCode; closeConnection?: true };
export type RestoreOutcome = { kind: 'saved'; data: ArchiveJob } | { kind: 'replayed'; data: ArchiveJob } | Refusal;

export type RestoreRequest = {
  /** The raw `X-Readnest-Operation-Id` header. */
  operationId: string | null;
  /** The declared Content-Length, or null. */
  contentLength: number | null;
  body: ReadableStream<Uint8Array> | null;
};

export type RestoreService = {
  /** POST /api/restores: streams the archive to disk and queues its check. */
  accept(request: RestoreRequest): Promise<RestoreOutcome>;
  /** POST /api/restores/:id/confirm with `{operation_id}`: replaces the library with a staged restore. */
  confirm(jobId: string, body: unknown): Promise<RestoreOutcome>;
  /** POST /api/archive-jobs/:id/cancel for a restore: before `replacing`; its files are deleted. */
  cancel(jobId: string, body: unknown): RestoreOutcome;
  /** Whether `jobId` is one of this profile's restores (the cancel route serves backups and restores). */
  owns(jobId: string): boolean;
  /** Staged restores past their 24 hours expire and their files go. */
  sweep(): void;
  /** Start-up, before the runtime serves (and before the backups' recover, which removes the folders no job keeps). */
  recover(): Promise<{ requeued: number; failed: number }>;
  wake(): void;
  /** Resolves when no restore is being checked or prepared and none is waiting (or the service has stopped). */
  idle(): Promise<void>;
  /** Stops the restore being checked or prepared (it restarts at the next start) and refuses further work. */
  stop(): Promise<void>;
};

export type RestoreOptions = {
  db: DatabaseSync;
  dataRoot: string;
  profileId: string;
  deletions: Pick<DeletionService, 'hideLibrary' | 'cleanUpHidden'>;
  /** The worker slot shared with the import runner. */
  slot: WorkerSlot;
  now?: () => number;
  log?: (line: string) => void;
  freeBytes?: (dir: string) => Promise<number>;
  runWorker?: (input: { command: WorkerCommand; signal: AbortSignal }) => Promise<WorkerOutcome>;
  workerCommand?: (input: { format: BookFormat; original: string; workDir: string }) => WorkerCommand;
  overrun?: Overrun;
};

type JobRow = Parameters<typeof toArchiveJob>[0] & { profile_id?: string };
const JOB_COLUMNS = 'id, kind, state, attempts, progress_done, progress_total, byte_size, summary, error_code, error_detail, created_at, updated_at, expires_at';

/** staged.json: what the confirmation writes, under the new IDs, every record already checked against its staged book. */
type StagedBook = {
  id: string;
  format: BookFormat;
  content_hash: string;
  byte_size: number;
  source_filename: string;
  source_title: string;
  source_author: string | null;
  language: string | null;
  has_cover: boolean;
  text_length: number | null;
  edited_title: string | null;
  edited_author: string | null;
  reading_status: string;
  favorite: boolean;
  direction_override: string | null;
  added_at: string;
  last_opened_at: string | null;
  resources: PreparedRecord['resources'];
};
export type StagedLibrary = {
  version: 1;
  job_id: string;
  books: StagedBook[];
  reading_state: { book_id: string; locator: unknown; saved_at: string }[];
  bookmarks: { book_id: string; locator: unknown; label: string; sort_key: number; created_at: string; updated_at: string }[];
  annotations: { book_id: string; range: TextRange; color: string; note: string; sort_key: number; created_at: string; updated_at: string }[];
  collections: { name: string; name_key: string; created_at: string; members: { book_id: string; added_at: string }[] }[];
  preferences: LibraryPlan['preferences'];
};

const errnoOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? 'error';
const isDiskFull = (error: unknown): boolean => ['ENOSPC', 'EDQUOT'].includes(errnoOf(error));
const refuse = (status: Refusal['status'], code: ErrorCode, closeConnection?: true): Refusal => (closeConnection ? { kind: 'refused', status, code, closeConnection } : { kind: 'refused', status, code });

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
    offset += bytesWritten;
  }
}

/** Reads an uploaded archive from the start, block by block. Running out of bytes is a damaged backup. */
class ArchiveCursor {
  offset = 0;
  private readonly handle: FileHandle;
  readonly size: number;
  constructor(handle: FileHandle, size: number) {
    this.handle = handle;
    this.size = size;
  }

  async read(length: number): Promise<Buffer> {
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await this.handle.read(buffer, filled, length - filled, this.offset + filled);
      if (bytesRead === 0) throw damaged('the file ends too early');
      filled += bytesRead;
    }
    this.offset += length;
    return buffer;
  }

  async header(): Promise<TarHeader> {
    if (this.offset + BLOCK_SIZE > this.size) throw damaged('the file ends too early');
    return readHeader(await this.read(BLOCK_SIZE));
  }

  /** Skips an entry's padding, which must be zeros. */
  async padding(size: number): Promise<void> {
    const rest = size % BLOCK_SIZE;
    if (rest === 0) return;
    const zeros = await this.read(BLOCK_SIZE - rest);
    if (zeros.some((byte) => byte !== 0)) throw damaged('an entry is not padded as a tar file pads it');
  }
}

/** The next header, which must be a regular file named `name` of `size` bytes (`size` null: any size). */
async function expectEntry(cursor: ArchiveCursor, name: string, size: number | null): Promise<number> {
  const header = await cursor.header();
  if (header.kind === 'end') throw damaged('some of its entries are missing');
  if (header.kind === 'refused') {
    switch (header.reason) {
      case 'not_a_file':
        throw damaged('it holds an entry that is not a file');
      case 'bad_name':
        throw damaged('it holds an entry outside the backup');
      default:
        throw damaged('an entry header is broken');
    }
  }
  if (header.name !== name) throw damaged('it holds an unexpected or repeated entry');
  if (size !== null && header.size !== size) throw damaged('an entry is not the size its manifest states');
  if (cursor.offset + header.size > cursor.size) throw damaged('the file ends too early');
  return header.size;
}

export function createRestoreService(options: RestoreOptions): RestoreService {
  const { db, dataRoot, profileId, deletions, slot } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));
  const freeBytes = options.freeBytes ?? statfsFreeBytes;
  const run = options.runWorker ?? runWorker;
  const commandFor = options.workerCommand ?? workerCommand;
  const overrun = options.overrun ?? OVERRUN;
  const at = (): string => new Date(now()).toISOString();
  const operations = createOperations(db);
  const keyWriter = createKeyWriter(db);

  const jobOf = db.prepare(`SELECT ${JOB_COLUMNS} FROM archive_jobs WHERE profile_id = ? AND id = ?`);
  const restoreOf = db.prepare(`SELECT ${JOB_COLUMNS} FROM archive_jobs WHERE profile_id = ? AND id = ? AND kind = 'restore'`);
  const activeJob = db.prepare(`SELECT id FROM archive_jobs WHERE profile_id = ? AND state IN (${ACTIVE_STATES}) LIMIT 1`);
  const reservedByImports = db.prepare("SELECT COALESCE(SUM(reserved_bytes), 0) AS bytes FROM jobs WHERE state IN ('queued', 'running') OR keeps_original = 1");
  const importsInProgress = db.prepare("SELECT count(*) AS n FROM jobs JOIN books ON books.id = jobs.book_id WHERE books.profile_id = ? AND jobs.state IN ('queued', 'running')");
  const insertJob = db.prepare(
    "INSERT INTO archive_jobs (id, profile_id, kind, state, reserved_bytes, byte_size, created_at, updated_at) VALUES (?, ?, 'restore', 'validating', ?, ?, ?, ?)",
  );
  const nextWaiting = db.prepare("SELECT id FROM archive_jobs WHERE profile_id = ? AND kind = 'restore' AND state = 'validating' ORDER BY created_at, rowid LIMIT 1");
  const setProgress = db.prepare("UPDATE archive_jobs SET progress_done = ?, progress_total = ?, updated_at = ? WHERE id = ? AND state IN ('validating', 'preparing')");
  const setSummary = db.prepare("UPDATE archive_jobs SET summary = ?, updated_at = ? WHERE id = ? AND state = 'validating'");
  const toPreparing = db.prepare("UPDATE archive_jobs SET state = 'preparing', progress_done = 0, updated_at = ? WHERE id = ? AND state = 'validating'");
  const toStaged = db.prepare("UPDATE archive_jobs SET state = 'staged', summary = ?, reserved_bytes = 0, expires_at = ?, updated_at = ? WHERE id = ? AND state = 'preparing'");
  const failJob = db.prepare(
    "UPDATE archive_jobs SET state = 'failed', error_code = ?, error_detail = ?, reserved_bytes = 0, expires_at = NULL, updated_at = ? WHERE id = ? AND state IN ('validating', 'preparing', 'staged', 'replacing')",
  );
  const cancelJob = db.prepare("UPDATE archive_jobs SET state = 'canceled', reserved_bytes = 0, expires_at = NULL, updated_at = ? WHERE id = ? AND state IN ('validating', 'preparing', 'staged')");
  const toReplacing = db.prepare("UPDATE archive_jobs SET state = 'replacing', updated_at = ? WHERE id = ? AND state = 'staged'");
  const backToStaged = db.prepare("UPDATE archive_jobs SET state = 'staged', updated_at = ? WHERE id = ? AND state = 'replacing'");
  const toDone = db.prepare("UPDATE archive_jobs SET state = 'done', expires_at = NULL, reserved_bytes = 0, updated_at = ? WHERE id = ? AND state = 'replacing'");
  const staleStaged = db.prepare("SELECT id FROM archive_jobs WHERE profile_id = ? AND kind = 'restore' AND state = 'staged' AND expires_at <= ?");
  const expireOne = db.prepare("UPDATE archive_jobs SET state = 'expired', updated_at = ? WHERE id = ? AND state = 'staged'");

  const countBooks = db.prepare("SELECT count(*) AS n FROM books WHERE profile_id = ? AND state = 'ready'");
  const countHighlights = db.prepare("SELECT count(*) AS n FROM annotations a JOIN books b ON b.id = a.book_id WHERE b.profile_id = ? AND b.state = 'ready' AND a.deleted_at IS NULL");
  const countBookmarks = db.prepare("SELECT count(*) AS n FROM bookmarks a JOIN books b ON b.id = a.book_id WHERE b.profile_id = ? AND b.state = 'ready' AND a.deleted_at IS NULL");
  const countCollections = db.prepare('SELECT count(*) AS n FROM collections WHERE profile_id = ?');

  // The replace (DES-0005, Data ownership: "The replace").
  const dropCollections = db.prepare('DELETE FROM collections WHERE profile_id = ?');
  const preferencesRevision = db.prepare('SELECT revision FROM preferences WHERE profile_id = ?');
  const dropPreferences = db.prepare('DELETE FROM preferences WHERE profile_id = ?');
  const insertBook = db.prepare(
    `INSERT INTO books (id, profile_id, format, content_hash, byte_size, source_filename, source_title, edited_title, source_author, language, has_cover,
                        direction_override, direction_revision, state, error_code, reading_status, text_length, added_at, last_opened_at, edited_author, favorite, revision)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ready', NULL, ?, ?, ?, ?, ?, ?, 0)`,
  );
  const insertResource = db.prepare('INSERT INTO book_resources (book_id, href, file_key, media_type, byte_size) VALUES (?, ?, ?, ?, ?)');
  const insertState = db.prepare('INSERT INTO reading_state (book_id, locator, revision, saved_at) VALUES (?, ?, 1, ?)');
  const insertBookmark = db.prepare(
    'INSERT INTO bookmarks (id, book_id, locator, label, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)',
  );
  const insertAnnotation = db.prepare(
    `INSERT INTO annotations (id, book_id, kind, "range", color, note, sort_key, revision, created_at, updated_at, updated_in, deleted_at) VALUES (?, ?, 'highlight', ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
  );
  const insertCollection = db.prepare('INSERT INTO collections (id, profile_id, name, name_key, revision, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)');
  const insertMember = db.prepare('INSERT INTO collection_books (collection_id, book_id, added_at) VALUES (?, ?, ?)');
  const insertPreferences = db.prepare(
    'INSERT INTO preferences (theme, font_size, font_family, line_height, page_width, library_view, library_sort, updated_at, profile_id, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );

  let stopping = false;
  let active = false;
  let loop: Promise<void> = Promise.resolve();
  let current: { jobId: string; controller: AbortController } | null = null;

  const jobData = (jobId: string): ArchiveJob => toArchiveJob(jobOf.get(profileId, jobId) as JobRow);

  async function removeFolder(jobId: string): Promise<void> {
    try {
      await removeTree(archiveDir(dataRoot, jobId));
    } catch (error) {
      log(`Readnest could not remove the files of restore ${jobId} (${errnoOf(error)}); the next start removes them.`);
    }
  }

  function libraryCounts(): RestoreCounts {
    const n = (statement: typeof countBooks): number => Number((statement.get(profileId) as { n: number }).n);
    return { books: n(countBooks), highlights: n(countHighlights), bookmarks: n(countBookmarks), collections: n(countCollections) };
  }

  const replayOf = (operationId: string, scope: string, hash: string): RestoreOutcome | null => {
    const earlier = operations.find(operationId);
    if (!earlier) return null;
    return earlier.scope === scope && earlier.request_hash === hash ? { kind: 'replayed', data: JSON.parse(earlier.response) as ArchiveJob } : refuse(409, 'operation_id_reused');
  };

  // ---- Validating: the archive, entry by entry ----

  /** Copies one original out of the archive to its staged book, checking its SHA-256 as it goes. */
  async function stageOriginal(cursor: ArchiveCursor, jobId: string, bookId: string, book: PlanBook, signal: AbortSignal): Promise<void> {
    await mkdir(stagedBookDir(dataRoot, jobId, bookId), { recursive: true });
    const out = await open(stagedBookOriginal(dataRoot, jobId, bookId), 'wx');
    const hash = createHash('sha256');
    try {
      let left = book.byteSize;
      while (left > 0) {
        signal.throwIfAborted();
        const chunk = await cursor.read(Math.min(CHUNK_BYTES, left));
        hash.update(chunk);
        await writeAll(out, chunk);
        left -= chunk.length;
      }
      await out.sync();
    } finally {
      await out.close();
    }
    if (hash.digest('hex') !== book.contentHash) throw new RestoreError('restore_failed', book.title);
    await cursor.padding(book.byteSize);
  }

  /** Reads and checks the whole archive, staging every original. Returns the checked records and each book's new ID. */
  async function validate(jobId: string, signal: AbortSignal): Promise<{ plan: LibraryPlan; manifest: ManifestV1; ids: string[] }> {
    const handle = await open(restoreUpload(dataRoot, jobId), 'r');
    try {
      const cursor = new ArchiveCursor(handle, (await handle.stat()).size);
      // The first entry says whether this is a Readnest backup at all.
      const first = cursor.size >= BLOCK_SIZE ? await cursor.header() : null;
      if (first === null || first.kind !== 'file' || first.name !== MANIFEST_ENTRY) throw notABackup();
      if (first.size > MAX_MANIFEST_BYTES) throw new RestoreError('restore_too_large', 'its manifest is larger than Readnest reads');
      if (cursor.offset + first.size > cursor.size) throw damaged('the file ends too early');
      let manifestValue: unknown;
      try {
        manifestValue = JSON.parse((await cursor.read(first.size)).toString('utf8'));
      } catch (error) {
        if (error instanceof RestoreError) throw error;
        throw notABackup();
      }
      const manifest = checkManifest(manifestValue, { schemaVersion: userVersion(db) });
      await cursor.padding(first.size);

      // The disk must hold every original again and its prepared copy (DES-0002's reservation), beside the upload, plus headroom.
      const needed = manifest.originals.reduce((total, original) => total + reservationFor(original.byte_size, original.format), 0);
      const free = (await freeBytes(dataRoot)) - Number((reservedByImports.get() as { bytes: number }).bytes);
      if (free < needed + DISK_HEADROOM_BYTES) throw new RestoreError('disk_full', `about ${Math.ceil((needed + DISK_HEADROOM_BYTES - free) / MIB)} MiB more is needed`);

      await expectEntry(cursor, LIBRARY_ENTRY, manifest.library.byte_size);
      const libraryBytes = await cursor.read(manifest.library.byte_size);
      if (createHash('sha256').update(libraryBytes).digest('hex') !== manifest.library.sha256) throw damaged('its library records do not match its manifest');
      let libraryValue: unknown;
      try {
        libraryValue = JSON.parse(libraryBytes.toString('utf8'));
      } catch {
        throw damaged('its library records are not readable');
      }
      const plan = checkLibrary(libraryValue, manifest);
      await cursor.padding(manifest.library.byte_size);
      const counts: RestoreCounts = { books: plan.books.length, highlights: plan.annotations.length, bookmarks: plan.bookmarks.length, collections: plan.collections.length };
      const summary: RestoreSummary = { created_at: manifest.created_at, backup: counts, library: null };
      setSummary.run(JSON.stringify(summary), at(), jobId);

      const ids: string[] = [];
      setProgress.run(0, plan.books.length, at(), jobId);
      for (const [index, book] of plan.books.entries()) {
        signal.throwIfAborted();
        await expectEntry(cursor, originalEntry(book.contentHash), book.byteSize);
        const id = newId();
        await stageOriginal(cursor, jobId, id, book, signal);
        ids.push(id);
        setProgress.run(index + 1, plan.books.length, at(), jobId);
      }
      const end = await cursor.header();
      if (end.kind !== 'end') throw damaged('it holds an unexpected or repeated entry');
      if (cursor.offset + BLOCK_SIZE !== cursor.size || (await cursor.read(BLOCK_SIZE)).some((byte) => byte !== 0)) throw damaged('there are bytes after its end');
      return { plan, manifest, ids };
    } finally {
      await handle.close();
    }
  }

  // ---- Preparing: each original through the isolated worker ----

  async function prepareBook(jobId: string, bookId: string, book: PlanBook, signal: AbortSignal): Promise<PreparedRecord> {
    const work = workDir(dataRoot, bookId);
    const facts = { id: bookId, content_hash: book.contentHash, byte_size: book.byteSize, format: book.format };
    await removeTree(work);
    await mkdir(work);
    try {
      const outcome = await slot.run(() =>
        signal.aborted ? Promise.resolve<WorkerOutcome>({ kind: 'aborted' }) : run({ command: commandFor({ format: book.format, original: stagedBookOriginal(dataRoot, jobId, bookId), workDir: work }), signal }),
      );
      if (outcome.kind === 'aborted') signal.throwIfAborted();
      if (outcome.kind !== 'exited' || outcome.code !== 0) {
        if (outcome.kind === 'exited' && outcome.code === WORKER_EXIT_REJECTED) log(`Readnest restore ${jobId}: the worker rejected a book.`);
        throw new RestoreError('restore_failed', book.title);
      }
      let record: PreparedRecord;
      try {
        record = await validatePreparedOutput(work, facts);
      } catch (error) {
        if (error instanceof PreparedOutputError) throw new RestoreError('restore_failed', book.title);
        throw error;
      }
      const prepared = stagedPrepared(dataRoot, jobId, bookId);
      await removeTree(prepared);
      await movePreparedOutput(book.format, work, prepared, renameWithRetry);
      for (const file of await filesUnder(prepared)) await flush(file);
      return record;
    } finally {
      await removeTree(work).catch(() => undefined);
    }
  }

  /** Every record checked against the newly prepared books (I29), with its new book ID and sort key. */
  function stagedLibrary(jobId: string, plan: LibraryPlan, ids: string[], records: PreparedRecord[]): StagedLibrary {
    const prepared = createPreparedFacts(dataRoot, (bookId) => path.join(stagedPrepared(dataRoot, jobId, bookId), 'manifest.json'));
    const byArchiveId = new Map<string, { facts: BookFacts; book: PlanBook }>();
    plan.books.forEach((book, index) => {
      byArchiveId.set(book.archiveId, { book, facts: { id: ids[index], content_hash: book.contentHash, text_length: records[index].textLength, format: book.format } });
    });
    const resolve = (archiveId: string): { facts: BookFacts; book: PlanBook } => byArchiveId.get(archiveId) as { facts: BookFacts; book: PlanBook };
    const texts = new Map<string, string | null>();
    const textOf = (facts: BookFacts): string | null => {
      if (!texts.has(facts.id)) {
        let text: string | null;
        try {
          text = readFileSync(path.join(stagedPrepared(dataRoot, jobId, facts.id), 'text.txt'), 'utf8');
        } catch {
          text = null;
        }
        texts.set(facts.id, text !== null && text.length === facts.text_length ? text : null);
      }
      return texts.get(facts.id) ?? null;
    };
    const misplaced = (book: PlanBook): RestoreError => damaged(`a position or note in "${book.title}" is not a place in that book`);

    const readingState = plan.readingState.map((row) => {
      const { facts, book } = resolve(row.book);
      const checked = checkedLocator(row.locator, facts, prepared);
      if (!('locator' in checked)) throw misplaced(book);
      return { book_id: facts.id, locator: checked.locator as unknown, saved_at: row.savedAt };
    });
    const bookmarks = plan.bookmarks.map((row) => {
      const { facts, book } = resolve(row.book);
      const checked = checkedLocator(row.locator, facts, prepared);
      if (!('locator' in checked)) throw misplaced(book);
      return { book_id: facts.id, locator: checked.locator as unknown, label: row.label, sort_key: sortKeyOf(checked.locator, facts, prepared), created_at: row.createdAt, updated_at: row.updatedAt };
    });
    const annotations = plan.annotations.map((row) => {
      const { facts, book } = resolve(row.book);
      if (rangeProblem(row.range, facts, () => textOf(facts), prepared) !== null) throw misplaced(book);
      return { book_id: facts.id, range: row.range, color: row.color, note: row.note, sort_key: annotationSortKey(row.range, facts, prepared), created_at: row.createdAt, updated_at: row.updatedAt };
    });
    const collections = plan.collections.map((collection) => ({
      name: collection.name,
      name_key: collection.nameKey,
      created_at: collection.createdAt,
      members: plan.members.filter((member) => member.collection === collection.archiveId).map((member) => ({ book_id: resolve(member.book).facts.id, added_at: member.addedAt })),
    }));
    const books = plan.books.map((book, index): StagedBook => {
      const record = records[index];
      return {
        id: ids[index],
        format: book.format,
        content_hash: book.contentHash,
        byte_size: book.byteSize,
        source_filename: book.sourceFilename,
        // As an import names it: the package's title when it has one, else the file name's (jobs.ts, the ready commit).
        source_title: record.title ?? titleFromFilename(book.sourceFilename),
        source_author: record.author,
        language: record.language,
        has_cover: record.hasCover,
        text_length: record.textLength,
        edited_title: book.editedTitle,
        edited_author: book.editedAuthor,
        reading_status: book.readingStatus,
        favorite: book.favorite,
        direction_override: book.directionOverride,
        added_at: book.addedAt,
        last_opened_at: book.lastOpenedAt,
        resources: record.resources,
      };
    });
    return { version: 1, job_id: jobId, books, reading_state: readingState, bookmarks, annotations, collections, preferences: plan.preferences };
  }

  async function restoreJob(jobId: string, signal: AbortSignal): Promise<void> {
    try {
      // What an interrupted earlier attempt staged is made again from the upload.
      await removeTree(stagedBooksDir(dataRoot, jobId));
      await removeTree(stagedPlan(dataRoot, jobId));
      const { plan, manifest, ids } = await validate(jobId, signal);
      signal.throwIfAborted();
      if (Number(toPreparing.run(at(), jobId).changes) !== 1) return;
      const records: PreparedRecord[] = [];
      for (const [index, book] of plan.books.entries()) {
        signal.throwIfAborted();
        records.push(await prepareBook(jobId, ids[index], book, signal));
        setProgress.run(index + 1, plan.books.length, at(), jobId);
      }
      const staged = stagedLibrary(jobId, plan, ids, records);
      const planFile = stagedPlan(dataRoot, jobId);
      await writeFile(`${planFile}.part`, JSON.stringify(staged), { flag: 'w' });
      await flush(`${planFile}.part`);
      await rename(`${planFile}.part`, planFile);
      signal.throwIfAborted();
      await removeTree(restoreUpload(dataRoot, jobId));
      const counts: RestoreCounts = { books: plan.books.length, highlights: plan.annotations.length, bookmarks: plan.bookmarks.length, collections: plan.collections.length };
      const summary: RestoreSummary = { created_at: manifest.created_at, backup: counts, library: libraryCounts() };
      if (Number(toStaged.run(JSON.stringify(summary), new Date(now() + STAGED_KEEP_MS).toISOString(), at(), jobId).changes) !== 1) {
        await removeFolder(jobId);
        return;
      }
      log(`Readnest staged restore ${jobId}: ${plan.books.length} book(s) checked and prepared again.`);
    } catch (error) {
      // A stop leaves the job as it is; the next start makes it again from the upload.
      if (stopping) return;
      if (!signal.aborted) {
        const failure = error instanceof RestoreError ? error : isDiskFull(error) ? new RestoreError('disk_full') : new RestoreError('restore_failed');
        failJob.run(failure.code, failure.detail, at(), jobId);
        log(`Readnest could not restore ${jobId} (${failure.code}${error instanceof RestoreError ? '' : `: ${errnoOf(error)}`}).`);
      }
      await removeFolder(jobId);
    }
  }

  async function drain(): Promise<void> {
    try {
      for (;;) {
        if (stopping) return;
        const next = nextWaiting.get(profileId) as { id: string } | undefined;
        if (next === undefined) return;
        const controller = new AbortController();
        current = { jobId: next.id, controller };
        try {
          await restoreJob(next.id, controller.signal);
        } finally {
          current = null;
        }
        // A job that is still validating was not touched (a stop); the loop ends rather than starting it again.
        if ((jobOf.get(profileId, next.id) as JobRow | undefined)?.state === 'validating') return;
      }
    } finally {
      active = false;
    }
  }

  function wake(): void {
    if (active || stopping) return;
    active = true;
    loop = drain().catch((error: unknown) => {
      log(`Readnest's restore job stopped (${error instanceof Error ? error.message : 'unknown error'}).`);
    });
  }

  function sweep(): void {
    const when = at();
    for (const row of staleStaged.all(profileId, when) as { id: string }[]) {
      if (Number(expireOne.run(when, row.id).changes) === 1) void removeFolder(row.id);
    }
  }

  const sweepTimer = setInterval(() => {
    try {
      sweep();
    } catch {
      // The database may be closing; the next start expires them.
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  // ---- The replace ----

  /** Moves staged book folders between archives/<job>/books/ and books/. Returns the IDs moved; on a failure, throws after the move it stopped at. */
  async function moveBooks(ids: readonly string[], from: (id: string) => string, to: (id: string) => string, moved: string[]): Promise<void> {
    for (const id of ids) {
      await renameWithRetry(from(id), to(id));
      moved.push(id);
    }
  }

  function writeLibrary(staged: StagedLibrary, when: string): string[] {
    const hidden = deletions.hideLibrary(when);
    const previous = preferencesRevision.get(profileId) as { revision: number } | undefined;
    dropCollections.run(profileId);
    dropPreferences.run(profileId);
    for (const book of staged.books) {
      insertBook.run(
        book.id,
        profileId,
        book.format,
        book.content_hash,
        book.byte_size,
        book.source_filename,
        book.source_title,
        book.edited_title,
        book.source_author,
        book.language,
        book.has_cover ? 1 : 0,
        book.direction_override,
        book.reading_status,
        book.text_length,
        book.added_at,
        book.last_opened_at,
        book.edited_author,
        book.favorite ? 1 : 0,
      );
      keyWriter.refresh(book.id);
      for (const resource of book.resources) insertResource.run(book.id, resource.href, resource.file_key, resource.media_type, resource.byte_size);
    }
    for (const row of staged.reading_state) insertState.run(row.book_id, JSON.stringify(row.locator), row.saved_at);
    for (const row of staged.bookmarks) insertBookmark.run(newId(), row.book_id, JSON.stringify(row.locator), row.label, row.sort_key, row.created_at, row.updated_at, RESTORED_IN);
    for (const row of staged.annotations) insertAnnotation.run(newId(), row.book_id, JSON.stringify(row.range), row.color, row.note, row.sort_key, row.created_at, row.updated_at, RESTORED_IN);
    for (const collection of staged.collections) {
      const id = newId();
      insertCollection.run(id, profileId, collection.name, collection.name_key, collection.created_at, collection.created_at);
      for (const member of collection.members) insertMember.run(id, member.book_id, member.added_at);
    }
    if (staged.preferences !== null) {
      const p = staged.preferences;
      // A revision past the replaced one, so a tab still holding the old preferences gets a conflict instead of overwriting these.
      insertPreferences.run(p.theme, p.font_size, p.font_family, p.line_height, p.page_width, p.library_view, p.library_sort, when, profileId, (previous?.revision ?? 0) + 1);
    }
    return hidden;
  }

  return {
    async accept({ operationId: rawOperationId, contentLength, body }) {
      const reader = body === null ? null : body.getReader();
      const received = { bytes: 0 };
      const refuseUnread = async (status: Refusal['status'], code: ErrorCode, cap: number): Promise<Refusal> =>
        (await drainBody(reader, received.bytes, cap, overrun)) ? refuse(status, code) : refuse(status, code, true);

      const operationId = operationIdOf({ operation_id: rawOperationId });
      if (operationId === null || contentLength === null) return refuseUnread(400, 'invalid_request', contentLength ?? 0);
      const scope = 'restore-start';
      const hash = hashOf({ op: 'restore', byte_size: contentLength });
      const earlier = replayOf(operationId, scope, hash);
      if (earlier) {
        if (earlier.kind === 'refused') return refuseUnread(earlier.status, earlier.code, contentLength);
        await drainBody(reader, 0, contentLength, overrun);
        return earlier;
      }
      if (contentLength > MAX_UPLOAD_BYTES) return refuseUnread(413, 'restore_too_large', 0);
      if (activeJob.get(profileId) !== undefined) return refuseUnread(409, 'job_busy', contentLength);
      // 507 below twice the upload (the upload and the originals copied out of it) plus the prepared copies' estimate plus 100 MiB.
      const reserved = Number((reservedByImports.get() as { bytes: number }).bytes);
      const needed = contentLength + reservationFor(contentLength);
      if ((await freeBytes(dataRoot)) - reserved < needed + DISK_HEADROOM_BYTES) return refuseUnread(507, 'disk_full', contentLength);

      const jobId = newId();
      let published = false;
      try {
        await mkdir(archiveDir(dataRoot, jobId));
        const file = await open(restoreUpload(dataRoot, jobId), 'wx');
        let over = false;
        try {
          if (reader !== null) {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              received.bytes += value.byteLength;
              if (received.bytes > contentLength) {
                over = true;
                break;
              }
              await writeAll(file, value);
            }
          }
          if (!over) await file.sync();
        } finally {
          await file.close();
        }
        if (over) {
          await discardOverrun(reader, overrun);
          return refuse(400, 'invalid_request', true);
        }
        if (received.bytes !== contentLength) return refuse(400, 'invalid_request');

        const outcome = inTransaction<RestoreOutcome>(db, () => {
          const replay = replayOf(operationId, scope, hash);
          if (replay) return replay;
          if (activeJob.get(profileId) !== undefined) return refuse(409, 'job_busy');
          const when = at();
          insertJob.run(jobId, profileId, needed, contentLength, when, when);
          const data = jobData(jobId);
          operations.record(operationId, scope, hash, data, when);
          return { kind: 'saved', data };
        });
        published = outcome.kind === 'saved';
        if (published) wake();
        return outcome;
      } catch (error) {
        if (isDiskFull(error)) return refuseUnread(507, 'disk_full', contentLength);
        // The body failed before its end (the client went away): nothing was kept.
        if (received.bytes < contentLength) return refuse(400, 'invalid_request', true);
        throw error;
      } finally {
        if (!published) await removeTree(archiveDir(dataRoot, jobId)).catch(() => undefined);
      }
    },

    async confirm(jobId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id'])) return refuse(400, 'invalid_request');
      const operationId = operationIdOf(body);
      if (operationId === null) return refuse(400, 'invalid_request');
      const scope = `restore-confirm:${jobId}`;
      const hash = hashOf({ op: 'confirm' });
      sweep();
      const started = inTransaction<RestoreOutcome | null>(db, () => {
        const replay = replayOf(operationId, scope, hash);
        if (replay) return replay;
        const row = restoreOf.get(profileId, jobId) as JobRow | undefined;
        if (row === undefined) return refuse(404, 'not_found');
        if (row.state !== 'staged') return refuse(409, 'not_staged');
        if (Number((importsInProgress.get(profileId) as { n: number }).n) > 0) return refuse(409, 'restore_busy');
        if (Number(toReplacing.run(at(), jobId).changes) !== 1) throw new Error('the restore changed during its own transaction');
        return null;
      });
      if (started !== null) return started;

      const fail = async (code: ErrorCode, moved: readonly string[]): Promise<RestoreOutcome> => {
        failJob.run(code, null, at(), jobId);
        // The moved folders have no rows: they go now, or at the next start's reconcile.
        for (const id of moved) await removeTree(bookDir(dataRoot, id)).catch(() => undefined);
        await removeFolder(jobId);
        log(`Readnest could not replace the library from restore ${jobId} (${code}); the library is unchanged.`);
        return refuse(500, code);
      };

      let staged: StagedLibrary;
      try {
        staged = JSON.parse(await readFile(stagedPlan(dataRoot, jobId), 'utf8')) as StagedLibrary;
        if (staged.version !== 1 || staged.job_id !== jobId) throw new Error('not this restore');
      } catch {
        return fail('restore_interrupted', []);
      }
      const ids = staged.books.map((book) => book.id);
      const moved: string[] = [];
      try {
        await moveBooks(ids, (id) => stagedBookDir(dataRoot, jobId, id), (id) => bookDir(dataRoot, id), moved);
      } catch (error) {
        return fail(isDiskFull(error) ? 'disk_full' : 'restore_failed', moved);
      }

      let hidden: string[] = [];
      let outcome: RestoreOutcome;
      try {
        outcome = inTransaction<RestoreOutcome>(db, () => {
          // An import that started between the two steps: the books go back to staging and the restore waits (restore_busy).
          if (Number((importsInProgress.get(profileId) as { n: number }).n) > 0) return refuse(409, 'restore_busy');
          const when = at();
          hidden = writeLibrary(staged, when);
          if (Number(toDone.run(when, jobId).changes) !== 1) throw new Error('the restore changed during its own transaction');
          const data = jobData(jobId);
          operations.record(operationId, scope, hash, data, when);
          return { kind: 'saved', data };
        });
      } catch (error) {
        log(`Readnest restore ${jobId}: the replace transaction failed (${error instanceof Error ? error.message : 'unknown error'}).`);
        return fail('restore_failed', moved);
      }
      if (outcome.kind === 'refused') {
        try {
          const back: string[] = [];
          await moveBooks(moved, (id) => bookDir(dataRoot, id), (id) => stagedBookDir(dataRoot, jobId, id), back);
          backToStaged.run(at(), jobId);
          return outcome;
        } catch {
          return fail('restore_failed', moved);
        }
      }
      deletions.cleanUpHidden(hidden);
      await removeFolder(jobId);
      log(`Readnest replaced the library from restore ${jobId}: ${staged.books.length} book(s).`);
      return outcome;
    },

    cancel(jobId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id'])) return refuse(400, 'invalid_request');
      const operationId = operationIdOf(body);
      if (operationId === null) return refuse(400, 'invalid_request');
      const scope = `archive-job-cancel:${jobId}`;
      const hash = hashOf({ op: 'cancel' });
      const outcome = inTransaction<RestoreOutcome>(db, () => {
        const replay = replayOf(operationId, scope, hash);
        if (replay) return replay;
        const row = restoreOf.get(profileId, jobId) as JobRow | undefined;
        if (row === undefined) return refuse(404, 'not_found');
        if (!CANCELABLE.includes(row.state)) return refuse(409, 'not_cancelable');
        const when = at();
        if (Number(cancelJob.run(when, jobId).changes) !== 1) throw new Error('the job changed during its own transaction');
        const data = jobData(jobId);
        operations.record(operationId, scope, hash, data, when);
        return { kind: 'saved', data };
      });
      if (outcome.kind === 'saved') {
        // The job being checked or prepared sees the abort and removes its files itself.
        if (current?.jobId === jobId) current.controller.abort();
        else void removeFolder(jobId);
      }
      return outcome;
    },

    owns(jobId) {
      return restoreOf.get(profileId, jobId) !== undefined;
    },

    sweep,

    async recover() {
      const when = at();
      const report = { requeued: 0, failed: 0 };
      const rows = db.prepare("SELECT id, state, attempts FROM archive_jobs WHERE profile_id = ? AND kind = 'restore' AND state IN ('validating', 'preparing', 'staged', 'replacing')").all(profileId) as {
        id: string;
        state: string;
        attempts: number;
      }[];
      const exists = async (file: string): Promise<boolean> => {
        try {
          await (await open(file, 'r')).close();
          return true;
        } catch {
          return false;
        }
      };
      for (const job of rows) {
        if (job.state === 'validating' || job.state === 'preparing') {
          const attempts = job.attempts + 1;
          if (attempts >= MAX_RESTORE_ATTEMPTS || !(await exists(restoreUpload(dataRoot, job.id)))) {
            db.prepare("UPDATE archive_jobs SET state = 'failed', attempts = ?, error_code = 'restore_interrupted', reserved_bytes = 0, updated_at = ? WHERE id = ?").run(attempts, when, job.id);
            report.failed += 1;
          } else {
            db.prepare("UPDATE archive_jobs SET state = 'validating', attempts = ?, progress_done = 0, updated_at = ? WHERE id = ?").run(attempts, when, job.id);
            report.requeued += 1;
          }
        } else if (job.state === 'replacing') {
          // The replace commits the job `done` with the library; a job still replacing did not commit, and the library is as it was (I28).
          failJob.run('restore_interrupted', null, when, job.id);
          report.failed += 1;
        } else if (!(await exists(stagedPlan(dataRoot, job.id)))) {
          failJob.run('restore_interrupted', null, when, job.id);
          report.failed += 1;
        }
      }
      sweep();
      return report;
    },

    wake,

    async idle() {
      while (active) await loop;
    },

    async stop() {
      stopping = true;
      clearInterval(sweepTimer);
      current?.controller.abort();
      await loop;
    },
  };
}
