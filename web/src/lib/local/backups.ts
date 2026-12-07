// Full backups (DES-0005: Behaviour 3 and 4; Data ownership, Archive format version 1, migration 8 and the backup lifecycle;
// Interfaces, POST /api/backups, GET /api/archive-jobs/current, GET /api/backups/:id/file and POST /api/archive-jobs/:id/cancel;
// Failure; invariants I27 and I31; DATA-06).
//
// A backup is a durable background job. POST /api/backups adds a `queued` row, unless another archive job is active (409 `job_busy`,
// I31) or the free disk space is below the originals' total plus the database plus 100 MiB (507 `disk_full`). The job, one at a time
// and in this process, holds the deletion cleanup, takes the snapshot (every ready book's record, reading state, live bookmarks and
// highlights, the collections and the preferences) in one synchronous transaction, and writes archives/<id>/backup.tar.part:
// manifest.json, library.json, then each original named by its SHA-256, whose bytes are checked against the book's hash while they
// are copied (a difference fails the backup: I27). Flushed and renamed to backup.tar, the job is `ready` for 24 hours. The runtime
// sends the file itself (runtime.ts), with its Content-Length, and once the last byte has gone the job is `downloaded` and the file
// deleted; an incomplete send leaves it `ready`. Making a backup again replaces a ready one, which then expires.
//
// Nothing that grants or proves access is in an archive (I27): no session, launch token, grant, operation, job, deletion record,
// import staging, tombstone or migration copy. Books and collections are named by archive-local IDs (b1, c1, …).
//
// Start-up (recover): a backup left `running` loses its folder and is queued again with one more attempt, failing with
// `backup_failed` at the third; a ready backup past its time expires; every folder under archives/ that no ready backup owns is
// deleted (only folders named by a Readnest ID). IDs from requests are parsed before they reach a query or a path.
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { mkdir, open, readdir, rename, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ArchiveJob, ArchiveJobKind, ArchiveJobState, BookFormat, CurrentArchiveJobs, ErrorCode } from '../contracts.ts';
import { inTransaction, type DatabaseSync } from './database.ts';
import type { DeletionService } from './deletions.ts';
import { attachmentDisposition } from './export-format.ts';
import { newId, parseId } from './ids.ts';
import { DISK_HEADROOM_BYTES, statfsFreeBytes } from './imports.ts';
import { shownTitle } from './library-search.ts';
import { userVersion } from './migrations.ts';
import { createOperations, hasOnly, hashOf, isObject, operationIdOf } from './operations.ts';
import { SECURITY_HEADERS, sendApiError } from './pages.ts';
import { storagePath } from './paths.ts';
import { archiveDir, backupFile, backupPart, bookOriginal, removeTree } from './storage.ts';
import { END_OF_ARCHIVE, fileEntry, fileHeader, paddingFor } from './ustar.ts';

const MIB = 1024 * 1024;

/** The archive format this release writes and reads (DES-0005, Data ownership). */
export const ARCHIVE_FORMAT = 'readnest-backup';
export const ARCHIVE_FORMAT_VERSION = 1;
/** The version of the worker's preparation, as `jobs.processing_version` records it. */
export const PROCESSING_VERSION = 1;
/** The schema_version of each format's locators and ranges (contracts.ts). */
export const LOCATOR_SCHEMA_VERSIONS = { txt: 1, epub: 1, pdf: 1 } as const;
/** The archive's fixed entry names. */
export const ARCHIVE_ROOT = 'readnest-backup';
export const MANIFEST_ENTRY = `${ARCHIVE_ROOT}/manifest.json`;
export const LIBRARY_ENTRY = `${ARCHIVE_ROOT}/library.json`;
export const originalEntry = (sha256: string): string => `${ARCHIVE_ROOT}/originals/${sha256}`;

/** Bounds (DES-0005, Data ownership). A backup the restore would refuse is not made. */
export const MAX_ARCHIVE_BOOKS = 10_000;
export const MAX_LIBRARY_JSON_BYTES = 256 * MIB;
/**
 * The manifest lists every original (about 120 bytes each), so 10,000 books need some 1.2 MiB. DES-0005 said 64 KiB, which holds
 * about 500; the bound is 2 MiB so that the book bound stands (recorded in PLAN.md under T-0040).
 */
export const MAX_MANIFEST_BYTES = 2 * MIB;

/** How long a ready backup is kept for its download (DES-0005, Behaviour 4). */
export const BACKUP_KEEP_MS = 24 * 60 * 60 * 1000;
/** A finished job stays in GET /api/archive-jobs/current for this long. */
export const FINISHED_SHOWN_MS = 24 * 60 * 60 * 1000;
/** A backup interrupted this many times fails (DES-0005, Failure). */
export const MAX_BACKUP_ATTEMPTS = 3;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const CHUNK_BYTES = MIB;

/** States in which a job is active: only one may be (I31). A ready backup is not: making another replaces it. */
const ACTIVE_STATES: readonly ArchiveJobState[] = ['queued', 'running', 'validating', 'preparing', 'staged', 'replacing'];
const FINISHED_STATES: readonly ArchiveJobState[] = ['downloaded', 'expired', 'done', 'failed', 'canceled'];
const BACKUP_CANCELABLE: readonly ArchiveJobState[] = ['queued', 'running', 'ready'];

const inList = (states: readonly string[]): string => states.map((state) => `'${state}'`).join(', ');

type Refusal = { kind: 'refused'; status: 400 | 404 | 409 | 507; code: ErrorCode };
export type ArchiveJobOutcome = { kind: 'saved'; data: ArchiveJob } | { kind: 'replayed'; data: ArchiveJob } | Refusal;

export type BackupService = {
  /** POST /api/backups: `body` (the parsed JSON, untrusted) is `{operation_id}`. */
  start(body: unknown): Promise<ArchiveJobOutcome>;
  /** GET /api/archive-jobs/current. */
  current(): CurrentArchiveJobs;
  /** POST /api/archive-jobs/:id/cancel: `{operation_id}`. A backup before it is downloaded; its files are deleted. */
  cancel(jobId: string, body: unknown): ArchiveJobOutcome;
  /** Answers GET /api/backups/:id/file, after the gate: the runtime calls it, not Next.js. `rawId` is the path's ID as sent. */
  serveFile(req: IncomingMessage, res: ServerResponse, rawId: string): void;
  /** Start-up, before the runtime serves: requeues or fails interrupted backups, expires old ones, and removes leftover folders. */
  recover(): Promise<{ requeued: number; failed: number }>;
  /** Starts working through the queued backups, if it is not already. */
  wake(): void;
  /** Resolves when no backup is being made and none is queued (or the service has stopped). */
  idle(): Promise<void>;
  /** Stops the job (it stays `running` and is made again at the next start) and refuses further work. */
  stop(): Promise<void>;
};

export type BackupOptions = {
  db: DatabaseSync;
  dataRoot: string;
  profileId: string;
  /** The cleanup of deleted books, held while a backup copies the originals. */
  deletions: Pick<DeletionService, 'hold'>;
  /** `web/package.json`'s version until the first release is tagged (DES-0005, Risks). */
  appVersion: string;
  now?: () => number;
  /** One line per notable event: codes and internal IDs only, never a path or a title. */
  log?: (line: string) => void;
  /** Free bytes on the volume holding the data folder. Defaults to fs.statfs. */
  freeBytes?: (dir: string) => Promise<number>;
};

type JobRow = {
  id: string;
  kind: ArchiveJobKind;
  state: ArchiveJobState;
  attempts: number;
  progress_done: number;
  progress_total: number;
  byte_size: number | null;
  summary: string | null;
  error_code: string | null;
  error_detail: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
};

const JOB_COLUMNS = 'id, kind, state, attempts, progress_done, progress_total, byte_size, summary, error_code, error_detail, created_at, updated_at, expires_at';

export function toArchiveJob(row: JobRow): ArchiveJob {
  return {
    id: row.id,
    kind: row.kind,
    state: row.state,
    progress: { done: row.progress_done, total: row.progress_total },
    byte_size: row.byte_size,
    summary: row.summary === null ? null : (JSON.parse(row.summary) as unknown),
    error_code: row.error_code as ErrorCode | null,
    error_detail: row.error_detail,
    created_at: row.created_at,
    expires_at: row.expires_at,
  };
}

// ---- The snapshot: library.json and the manifest ----

type BookSnapshotRow = {
  id: string;
  format: BookFormat;
  content_hash: string;
  byte_size: number;
  source_filename: string;
  source_title: string;
  edited_title: string | null;
  edited_author: string | null;
  reading_status: string;
  favorite: number;
  direction_override: string | null;
  added_at: string;
  last_opened_at: string | null;
};

/** One book to copy: its row, archive ID and shown title (for a failure's detail). */
export type SnapshotBook = { id: string; archiveId: string; format: BookFormat; contentHash: string; byteSize: number; title: string };

/** `library.json`, version 1 (DES-0005, Data ownership): the library's records by archive-local IDs. */
export type LibraryJsonV1 = {
  books: {
    id: string;
    format: BookFormat;
    content_hash: string;
    byte_size: number;
    source_filename: string;
    edited_title: string | null;
    edited_author: string | null;
    reading_status: string;
    favorite: boolean;
    direction_override: string | null;
    added_at: string;
    last_opened_at: string | null;
  }[];
  reading_state: { book: string; locator: unknown; saved_at: string }[];
  bookmarks: { book: string; locator: unknown; label: string; created_at: string; updated_at: string }[];
  annotations: { book: string; kind: string; range: unknown; color: string; note: string; created_at: string; updated_at: string }[];
  collections: { id: string; name: string; created_at: string }[];
  collection_books: { collection: string; book: string; added_at: string }[];
  preferences: Record<string, unknown> | null;
};

/** `manifest.json`, version 1 (DES-0005, Data ownership). */
export type ManifestV1 = {
  format: typeof ARCHIVE_FORMAT;
  format_version: 1;
  created_at: string;
  app_version: string;
  schema_version: number;
  processing_version: number;
  locator_schema_versions: { txt: number; epub: number; pdf: number };
  book_count: number;
  library: { path: string; byte_size: number; sha256: string };
  originals: { sha256: string; byte_size: number; format: BookFormat }[];
};

export type Snapshot = { createdAt: string; books: SnapshotBook[]; library: Buffer; manifest: Buffer };

/**
 * The library as it is now, read in one transaction: what library.json and manifest.json hold, and the books whose originals follow.
 * Only ready books are in it, with their records; deleted bookmarks and highlights (tombstones) are not.
 */
export function takeSnapshot(db: DatabaseSync, profileId: string, createdAt: string, appVersion: string): Snapshot {
  return inTransaction(db, () => {
    const books = db
      .prepare(
        `SELECT id, format, content_hash, byte_size, source_filename, source_title, edited_title, edited_author, reading_status, favorite,
                direction_override, added_at, last_opened_at
           FROM books WHERE profile_id = ? AND state = 'ready' ORDER BY added_at, id`,
      )
      .all(profileId) as BookSnapshotRow[];
    const archiveIds = new Map(books.map((book, index) => [book.id, `b${index + 1}`]));
    const bookOf = (id: string): string => {
      const archiveId = archiveIds.get(id);
      if (archiveId === undefined) throw new Error('a record of a book outside the snapshot');
      return archiveId;
    };
    const ofReadyBooks = 'JOIN books b ON b.id = r.book_id WHERE b.profile_id = ? AND b.state = \'ready\'';
    const readingState = db.prepare(`SELECT r.book_id, r.locator, r.saved_at FROM reading_state r ${ofReadyBooks} ORDER BY b.added_at, b.id`).all(profileId) as {
      book_id: string;
      locator: string;
      saved_at: string;
    }[];
    const bookmarks = db
      .prepare(`SELECT r.book_id, r.locator, r.label, r.created_at, r.updated_at FROM bookmarks r ${ofReadyBooks} AND r.deleted_at IS NULL ORDER BY b.added_at, b.id, r.sort_key, r.created_at, r.id`)
      .all(profileId) as { book_id: string; locator: string; label: string; created_at: string; updated_at: string }[];
    const annotations = db
      .prepare(
        `SELECT r.book_id, r.kind, r."range" AS range_json, r.color, r.note, r.created_at, r.updated_at FROM annotations r ${ofReadyBooks}
            AND r.deleted_at IS NULL ORDER BY b.added_at, b.id, r.sort_key, r.created_at, r.id`,
      )
      .all(profileId) as { book_id: string; kind: string; range_json: string; color: string; note: string; created_at: string; updated_at: string }[];
    const collections = db.prepare('SELECT id, name, created_at FROM collections WHERE profile_id = ? ORDER BY created_at, id').all(profileId) as {
      id: string;
      name: string;
      created_at: string;
    }[];
    const collectionIds = new Map(collections.map((collection, index) => [collection.id, `c${index + 1}`]));
    const members = db
      .prepare(
        `SELECT m.collection_id, m.book_id, m.added_at FROM collection_books m
           JOIN collections c ON c.id = m.collection_id JOIN books b ON b.id = m.book_id
          WHERE c.profile_id = ? AND b.state = 'ready' ORDER BY c.created_at, c.id, m.added_at, b.added_at, b.id`,
      )
      .all(profileId) as { collection_id: string; book_id: string; added_at: string }[];
    const preferences = db
      .prepare('SELECT theme, font_size, font_family, line_height, page_width, library_view, library_sort FROM preferences WHERE profile_id = ?')
      .get(profileId) as Record<string, unknown> | undefined;

    const library: LibraryJsonV1 = {
      books: books.map((book) => ({
        id: bookOf(book.id),
        format: book.format,
        content_hash: book.content_hash,
        byte_size: book.byte_size,
        source_filename: book.source_filename,
        edited_title: book.edited_title,
        edited_author: book.edited_author,
        reading_status: book.reading_status,
        favorite: book.favorite === 1,
        direction_override: book.direction_override,
        added_at: book.added_at,
        last_opened_at: book.last_opened_at,
      })),
      reading_state: readingState.map((row) => ({ book: bookOf(row.book_id), locator: JSON.parse(row.locator) as unknown, saved_at: row.saved_at })),
      bookmarks: bookmarks.map((row) => ({ book: bookOf(row.book_id), locator: JSON.parse(row.locator) as unknown, label: row.label, created_at: row.created_at, updated_at: row.updated_at })),
      annotations: annotations.map((row) => ({
        book: bookOf(row.book_id),
        kind: row.kind,
        range: JSON.parse(row.range_json) as unknown,
        color: row.color,
        note: row.note,
        created_at: row.created_at,
        updated_at: row.updated_at,
      })),
      collections: collections.map((row) => ({ id: collectionIds.get(row.id) as string, name: row.name, created_at: row.created_at })),
      collection_books: members.map((row) => ({ collection: collectionIds.get(row.collection_id) as string, book: bookOf(row.book_id), added_at: row.added_at })),
      preferences: preferences === undefined ? null : { ...preferences },
    };
    const libraryBytes = Buffer.from(JSON.stringify(library), 'utf8');
    const manifest: ManifestV1 = {
      format: ARCHIVE_FORMAT,
      format_version: ARCHIVE_FORMAT_VERSION,
      created_at: createdAt,
      app_version: appVersion,
      schema_version: userVersion(db),
      processing_version: PROCESSING_VERSION,
      locator_schema_versions: { ...LOCATOR_SCHEMA_VERSIONS },
      book_count: books.length,
      library: { path: LIBRARY_ENTRY, byte_size: libraryBytes.length, sha256: createHash('sha256').update(libraryBytes).digest('hex') },
      originals: books.map((book) => ({ sha256: book.content_hash, byte_size: book.byte_size, format: book.format })),
    };
    return {
      createdAt,
      books: books.map((book) => ({
        id: book.id,
        archiveId: bookOf(book.id),
        format: book.format,
        contentHash: book.content_hash,
        byteSize: book.byte_size,
        title: shownTitle(book),
      })),
      library: libraryBytes,
      manifest: Buffer.from(JSON.stringify(manifest), 'utf8'),
    };
  });
}

/** `readnest-backup-2026-12-05-1432.tar`: when the backup was made, in the PC's time zone (DES-0005, Behaviour 4). */
export function backupFileName(iso: string): string {
  const at = new Date(iso);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `readnest-backup-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}.tar`;
}

// ---- The service ----

/** A book whose original could not be copied as it was imported: the backup fails, naming the book. */
class OriginalError extends Error {
  readonly title: string;
  constructor(title: string) {
    super('an original is not the file that was imported');
    this.title = title;
  }
}

const errnoOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? 'error';
const isDiskFull = (error: unknown): boolean => ['ENOSPC', 'EDQUOT'].includes(errnoOf(error));
const refuse = (status: Refusal['status'], code: ErrorCode): Refusal => ({ kind: 'refused', status, code });

function fileSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

async function writeAll(handle: FileHandle, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
    offset += bytesWritten;
  }
}

export function createBackupService(options: BackupOptions): BackupService {
  const { db, dataRoot, profileId, deletions, appVersion } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));
  const freeBytes = options.freeBytes ?? statfsFreeBytes;
  const at = (): string => new Date(now()).toISOString();
  const operations = createOperations(db);

  const jobOf = db.prepare(`SELECT ${JOB_COLUMNS} FROM archive_jobs WHERE profile_id = ? AND id = ?`);
  const latestOf = db.prepare(`SELECT ${JOB_COLUMNS} FROM archive_jobs WHERE profile_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`);
  const activeJob = db.prepare(`SELECT id FROM archive_jobs WHERE profile_id = ? AND state IN (${inList(ACTIVE_STATES)}) LIMIT 1`);
  const readyBackups = db.prepare("SELECT id FROM archive_jobs WHERE profile_id = ? AND kind = 'backup' AND state = 'ready'");
  const expireReady = db.prepare("UPDATE archive_jobs SET state = 'expired', updated_at = ? WHERE profile_id = ? AND kind = 'backup' AND state = 'ready'");
  const staleReady = db.prepare("SELECT id FROM archive_jobs WHERE profile_id = ? AND kind = 'backup' AND state = 'ready' AND expires_at <= ?");
  const expireOne = db.prepare("UPDATE archive_jobs SET state = 'expired', updated_at = ? WHERE id = ? AND state = 'ready'");
  const insertJob = db.prepare(
    "INSERT INTO archive_jobs (id, profile_id, kind, state, reserved_bytes, created_at, updated_at) VALUES (?, ?, 'backup', 'queued', ?, ?, ?)",
  );
  const nextQueued = db.prepare("SELECT id FROM archive_jobs WHERE profile_id = ? AND kind = 'backup' AND state = 'queued' ORDER BY created_at, rowid LIMIT 1");
  const startJob = db.prepare("UPDATE archive_jobs SET state = 'running', progress_done = 0, progress_total = 0, updated_at = ? WHERE id = ? AND state = 'queued'");
  const setTotal = db.prepare("UPDATE archive_jobs SET progress_total = ?, summary = ?, updated_at = ? WHERE id = ? AND state = 'running'");
  const setDone = db.prepare("UPDATE archive_jobs SET progress_done = ?, updated_at = ? WHERE id = ? AND state = 'running'");
  const readyJob = db.prepare("UPDATE archive_jobs SET state = 'ready', byte_size = ?, reserved_bytes = 0, expires_at = ?, updated_at = ? WHERE id = ? AND state = 'running'");
  const failJob = db.prepare(
    "UPDATE archive_jobs SET state = 'failed', error_code = ?, error_detail = ?, reserved_bytes = 0, updated_at = ? WHERE id = ? AND state IN ('queued', 'running')",
  );
  const cancelJob = db.prepare(`UPDATE archive_jobs SET state = 'canceled', reserved_bytes = 0, updated_at = ? WHERE id = ? AND state IN (${inList(BACKUP_CANCELABLE)})`);
  const downloadedJob = db.prepare("UPDATE archive_jobs SET state = 'downloaded', updated_at = ? WHERE id = ? AND state = 'ready'");
  const keptFolders = db.prepare(
    "SELECT id FROM archive_jobs WHERE profile_id = ? AND ((kind = 'backup' AND state = 'ready') OR (kind = 'restore' AND state IN ('validating', 'preparing', 'staged')))",
  );
  const readyBooksBytes = db.prepare("SELECT COALESCE(SUM(byte_size), 0) AS bytes FROM books WHERE profile_id = ? AND state = 'ready'");
  const reservedByImports = db.prepare("SELECT COALESCE(SUM(reserved_bytes), 0) AS bytes FROM jobs WHERE state IN ('queued', 'running') OR keeps_original = 1");

  let stopping = false;
  let active = false;
  let loop: Promise<void> = Promise.resolve();
  let current: { jobId: string; controller: AbortController } | null = null;
  /** Backups being sent, so a second request waits its turn and a cancel can cut the send. */
  const sending = new Map<string, ServerResponse>();

  /** Deletes a job's folder, unless it is being sent (the send's end deletes it). A failure is logged; start-up tries again. */
  async function removeFolder(jobId: string): Promise<void> {
    if (sending.has(jobId)) return;
    try {
      await removeTree(archiveDir(dataRoot, jobId));
    } catch (error) {
      log(`Readnest could not remove the files of backup ${jobId} (${errnoOf(error)}); the next start removes them.`);
    }
  }

  /** Ready backups past their 24 hours expire and their files go. */
  function expireStale(): void {
    const when = at();
    const stale = staleReady.all(profileId, when) as { id: string }[];
    for (const row of stale) {
      if (sending.has(row.id)) continue;
      if (Number(expireOne.run(when, row.id).changes) === 1) void removeFolder(row.id);
    }
  }

  const replayOf = (operationId: string, scope: string, hash: string): ArchiveJobOutcome | null => {
    const earlier = operations.find(operationId);
    if (!earlier) return null;
    return earlier.scope === scope && earlier.request_hash === hash ? { kind: 'replayed', data: JSON.parse(earlier.response) as ArchiveJob } : refuse(409, 'operation_id_reused');
  };

  /** Copies one original into the archive after its header, checking its size and SHA-256 against the book's as it goes (I27). */
  async function appendOriginal(handle: FileHandle, book: SnapshotBook, mtimeMs: number, signal: AbortSignal): Promise<void> {
    await writeAll(handle, fileHeader(originalEntry(book.contentHash), book.byteSize, mtimeMs));
    let source: FileHandle;
    try {
      source = await open(bookOriginal(dataRoot, book.id), 'r');
    } catch (error) {
      if (isDiskFull(error)) throw error;
      throw new OriginalError(book.title);
    }
    const hash = createHash('sha256');
    try {
      if (!(await source.stat()).isFile()) throw new OriginalError(book.title);
      const buffer = Buffer.alloc(CHUNK_BYTES);
      let copied = 0;
      while (copied < book.byteSize) {
        signal.throwIfAborted();
        const { bytesRead } = await source.read(buffer, 0, Math.min(CHUNK_BYTES, book.byteSize - copied), copied);
        if (bytesRead === 0) throw new OriginalError(book.title); // shorter than imported
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        await writeAll(handle, chunk);
        copied += bytesRead;
      }
      const { bytesRead: more } = await source.read(buffer, 0, 1, copied);
      if (more !== 0 || hash.digest('hex') !== book.contentHash) throw new OriginalError(book.title);
    } finally {
      await source.close();
    }
    await writeAll(handle, paddingFor(book.byteSize));
  }

  async function makeBackup(jobId: string, signal: AbortSignal): Promise<void> {
    const dir = archiveDir(dataRoot, jobId);
    const part = backupPart(dataRoot, jobId);
    // From before the snapshot until the backup ends, no deleted book's files are removed: what the snapshot names stays on disk.
    const release = deletions.hold();
    try {
      const snapshot = takeSnapshot(db, profileId, at(), appVersion);
      if (snapshot.books.length > MAX_ARCHIVE_BOOKS || snapshot.library.length > MAX_LIBRARY_JSON_BYTES || snapshot.manifest.length > MAX_MANIFEST_BYTES) {
        throw new Error('the library is larger than a backup can hold');
      }
      setTotal.run(snapshot.books.length, JSON.stringify({ created_at: snapshot.createdAt, book_count: snapshot.books.length }), at(), jobId);
      await removeTree(dir);
      await mkdir(dir, { recursive: true });
      const mtimeMs = Date.parse(snapshot.createdAt);
      const handle = await open(part, 'wx');
      try {
        await writeAll(handle, fileEntry(MANIFEST_ENTRY, snapshot.manifest, mtimeMs));
        await writeAll(handle, fileEntry(LIBRARY_ENTRY, snapshot.library, mtimeMs));
        for (const [index, book] of snapshot.books.entries()) {
          signal.throwIfAborted();
          await appendOriginal(handle, book, mtimeMs, signal);
          setDone.run(index + 1, at(), jobId);
        }
        await writeAll(handle, END_OF_ARCHIVE);
        await handle.sync();
      } finally {
        await handle.close();
      }
      signal.throwIfAborted();
      const file = backupFile(dataRoot, jobId);
      await rename(part, file);
      const byteSize = fileSize(file);
      if (Number(readyJob.run(byteSize, new Date(now() + BACKUP_KEEP_MS).toISOString(), at(), jobId).changes) !== 1) {
        // Canceled as it finished: its files go.
        await removeFolder(jobId);
        return;
      }
      log(`Readnest made backup ${jobId}.`);
    } catch (error) {
      // A stop leaves the job running; the next start deletes its folder and makes it again.
      if (stopping) return;
      if (!signal.aborted) {
        const code: ErrorCode = isDiskFull(error) ? 'disk_full' : 'backup_failed';
        const detail = error instanceof OriginalError ? error.title.slice(0, 300) : null;
        failJob.run(code, detail, at(), jobId);
        log(`Readnest could not make backup ${jobId} (${code}${error instanceof OriginalError ? ': a book file is not as imported' : ''}).`);
      }
      await removeFolder(jobId);
    } finally {
      release();
    }
  }

  async function drain(): Promise<void> {
    try {
      for (;;) {
        if (stopping) return;
        const next = nextQueued.get(profileId) as { id: string } | undefined;
        if (next === undefined) return;
        if (Number(startJob.run(at(), next.id).changes) !== 1) continue;
        const controller = new AbortController();
        current = { jobId: next.id, controller };
        try {
          await makeBackup(next.id, controller.signal);
        } finally {
          current = null;
        }
      }
    } finally {
      active = false;
    }
  }

  function wake(): void {
    if (active || stopping) return;
    active = true;
    loop = drain().catch((error: unknown) => {
      log(`Readnest's backup job stopped (${error instanceof Error ? error.message : 'unknown error'}).`);
    });
  }

  const sweepTimer = setInterval(() => {
    try {
      expireStale();
    } catch {
      // The database may be closing; the next start expires them.
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  return {
    async start(body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id'])) return refuse(400, 'invalid_request');
      const operationId = operationIdOf(body);
      if (operationId === null) return refuse(400, 'invalid_request');
      const scope = 'backup-start';
      const hash = hashOf({ op: 'backup' });
      const earlier = replayOf(operationId, scope, hash);
      if (earlier) return earlier;

      // 507 when the free space is below the originals' total plus the database plus 100 MiB (DES-0005, Interfaces).
      const originals = Number((readyBooksBytes.get(profileId) as { bytes: number }).bytes);
      const library = storagePath(dataRoot, 'library.sqlite');
      const needed = originals + fileSize(library) + fileSize(`${library}-wal`);
      const free = (await freeBytes(dataRoot)) - Number((reservedByImports.get() as { bytes: number }).bytes);

      const replaced: string[] = [];
      const outcome = inTransaction<ArchiveJobOutcome>(db, () => {
        const replay = replayOf(operationId, scope, hash);
        if (replay) return replay;
        if (activeJob.get(profileId) !== undefined) return refuse(409, 'job_busy');
        if (free < needed + DISK_HEADROOM_BYTES) return refuse(507, 'disk_full');
        const when = at();
        // Making a backup again replaces an unsent one (DES-0005, Behaviour 4).
        for (const row of readyBackups.all(profileId) as { id: string }[]) replaced.push(row.id);
        expireReady.run(when, profileId);
        const id = newId();
        insertJob.run(id, profileId, needed, when, when);
        const data = toArchiveJob(jobOf.get(profileId, id) as JobRow);
        operations.record(operationId, scope, hash, data, when);
        return { kind: 'saved', data };
      });
      if (outcome.kind === 'saved') {
        for (const id of replaced) {
          sending.get(id)?.destroy();
          void removeFolder(id);
        }
        wake();
      }
      return outcome;
    },

    current() {
      expireStale();
      const shown = (kind: ArchiveJobKind): ArchiveJob | null => {
        const row = latestOf.get(profileId, kind) as JobRow | undefined;
        if (row === undefined) return null;
        if (FINISHED_STATES.includes(row.state) && Date.parse(row.updated_at) + FINISHED_SHOWN_MS < now()) return null;
        return toArchiveJob(row);
      };
      return { backup: shown('backup'), restore: shown('restore') };
    },

    cancel(jobId, body) {
      if (!isObject(body) || !hasOnly(body, ['operation_id'])) return refuse(400, 'invalid_request');
      const operationId = operationIdOf(body);
      if (operationId === null) return refuse(400, 'invalid_request');
      const scope = `archive-job-cancel:${jobId}`;
      const hash = hashOf({ op: 'cancel' });
      const outcome = inTransaction<ArchiveJobOutcome>(db, () => {
        const replay = replayOf(operationId, scope, hash);
        if (replay) return replay;
        const row = jobOf.get(profileId, jobId) as JobRow | undefined;
        if (row === undefined) return refuse(404, 'not_found');
        // A backup can be cancelled until it has been downloaded; a restore's cancel is restores.ts's.
        if (row.kind !== 'backup' || !BACKUP_CANCELABLE.includes(row.state)) return refuse(409, 'not_cancelable');
        const when = at();
        if (Number(cancelJob.run(when, jobId).changes) !== 1) throw new Error('the job changed during its own transaction');
        const data = toArchiveJob(jobOf.get(profileId, jobId) as JobRow);
        operations.record(operationId, scope, hash, data, when);
        return { kind: 'saved', data };
      });
      if (outcome.kind === 'saved') {
        if (current?.jobId === jobId) current.controller.abort();
        else {
          sending.get(jobId)?.destroy();
          void removeFolder(jobId);
        }
      }
      return outcome;
    },

    serveFile(req, res, rawId) {
      const method = req.method ?? 'GET';
      req.resume();
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        sendApiError(res, 405, 'invalid_request');
        return;
      }
      const head = method === 'HEAD';
      const jobId = parseId(rawId);
      if (jobId === null) {
        sendApiError(res, 400, 'invalid_request', head);
        return;
      }
      expireStale();
      const row = jobOf.get(profileId, jobId) as JobRow | undefined;
      if (row === undefined || row.kind !== 'backup' || row.state !== 'ready' || row.byte_size === null) {
        sendApiError(res, 404, 'not_found', head);
        return;
      }
      if (sending.has(jobId)) {
        sendApiError(res, 409, 'job_busy', head);
        return;
      }
      const file = backupFile(dataRoot, jobId);
      if (fileSize(file) !== row.byte_size) {
        // Its file is gone or not what was written: it can no longer be downloaded.
        expireOne.run(at(), jobId);
        void removeFolder(jobId);
        sendApiError(res, 404, 'not_found', head);
        return;
      }
      const createdAt = (row.summary === null ? null : (JSON.parse(row.summary) as { created_at?: string }).created_at) ?? row.created_at;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/x-tar',
        'Content-Disposition': attachmentDisposition(backupFileName(createdAt)),
        'Content-Security-Policy': "default-src 'none'",
        'Content-Length': row.byte_size,
      });
      if (head) {
        res.end();
        return;
      }
      sending.set(jobId, res);
      void pipeline(createReadStream(file), res).then(
        () => {
          // The last byte has been handed to the connection: the backup is downloaded and Readnest keeps no copy (Behaviour 4). The
          // copy goes first, and the job reads `downloaded` only after, so a page that sees it finds no copy kept; until then the backup
          // still counts as being sent (a second request is 409 `job_busy`).
          void removeTree(archiveDir(dataRoot, jobId))
            .catch((error: unknown) => log(`Readnest could not remove the files of backup ${jobId} (${errnoOf(error)}); the next start removes them.`))
            .finally(() => {
              sending.delete(jobId);
              try {
                if (Number(downloadedJob.run(at(), jobId).changes) === 1) log(`Readnest sent backup ${jobId} and removed its copy.`);
              } catch {
                // The database closed meanwhile (a stop): the next start finds the ready backup without its file and expires it.
              }
            });
        },
        () => {
          // An incomplete send leaves the backup ready, unless it was cancelled or replaced meanwhile.
          sending.delete(jobId);
          const latest = jobOf.get(profileId, jobId) as JobRow | undefined;
          if (latest !== undefined && latest.state !== 'ready') void removeFolder(jobId);
        },
      );
    },

    async recover() {
      const when = at();
      const report = { requeued: 0, failed: 0 };
      inTransaction(db, () => {
        const interrupted = db.prepare("SELECT id, attempts FROM archive_jobs WHERE profile_id = ? AND kind = 'backup' AND state = 'running'").all(profileId) as {
          id: string;
          attempts: number;
        }[];
        for (const job of interrupted) {
          const attempts = job.attempts + 1;
          if (attempts >= MAX_BACKUP_ATTEMPTS) {
            db.prepare("UPDATE archive_jobs SET state = 'failed', attempts = ?, error_code = 'backup_failed', reserved_bytes = 0, updated_at = ? WHERE id = ?").run(attempts, when, job.id);
            report.failed += 1;
          } else {
            db.prepare("UPDATE archive_jobs SET state = 'queued', attempts = ?, progress_done = 0, updated_at = ? WHERE id = ?").run(attempts, when, job.id);
            report.requeued += 1;
          }
        }
      });
      expireStale();
      // A ready backup whose file is not there can no longer be downloaded.
      for (const { id } of readyBackups.all(profileId) as { id: string }[]) {
        if (fileSize(backupFile(dataRoot, id)) !== (jobOf.get(profileId, id) as JobRow).byte_size) expireOne.run(when, id);
      }
      // Only a ready backup's folder is kept, and a restore's being checked, prepared or staged (restores.ts recovers those first); a
      // queued backup starts from an empty folder. Only folders named by a Readnest ID are touched.
      const keep = new Set((keptFolders.all(profileId) as { id: string }[]).map((row) => row.id));
      const base = storagePath(dataRoot, 'archives');
      for (const entry of await readdir(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || parseId(entry.name) !== entry.name || keep.has(entry.name)) continue;
        try {
          await removeTree(path.join(base, entry.name));
          log(`Readnest removed archives/${entry.name}, left over from a backup or restore that did not finish.`);
        } catch (error) {
          log(`Readnest start-up could not remove a leftover in archives/ (${errnoOf(error)})`);
        }
      }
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
