// A data folder with the library's database, the storage folders and one profile, without the HTTP runtime, for the tests of
// imports, the job runner, reconcile and the routes.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createAnnotationService, type AnnotationService } from '../../src/lib/local/annotations.ts';
import { createBackupService, type BackupOptions, type BackupService } from '../../src/lib/local/backups.ts';
import { createBookEditService, type BookEditService } from '../../src/lib/local/book-edits.ts';
import { createBookmarkService, type BookmarkService } from '../../src/lib/local/bookmarks.ts';
import { createCollectionService, type CollectionService } from '../../src/lib/local/collections.ts';
import { createDeletionService, type DeletionOptions, type DeletionService } from '../../src/lib/local/deletions.ts';
import { openDatabase, type DatabaseSync } from '../../src/lib/local/database.ts';
import { createExportService, type ExportService } from '../../src/lib/local/exports.ts';
import { createReadGrants, type ReadGrants } from '../../src/lib/local/grants.ts';
import { createImportService, type ImportOptions, type ImportService } from '../../src/lib/local/imports.ts';
import { createJobRunner, createWorkerSlot, type JobRunner, type RunnerOptions } from '../../src/lib/local/jobs.ts';
import { createLibrary, type Library } from '../../src/lib/local/library.ts';
import { migrate } from '../../src/lib/local/migrations.ts';
import { createPreparedFacts, type PreparedFacts } from '../../src/lib/local/prepared.ts';
import { createProgressService, type ProgressService } from '../../src/lib/local/progress.ts';
import { createBookReader, type BookReader } from '../../src/lib/local/reader.ts';
import { createRestoreService, type RestoreOptions, type RestoreService } from '../../src/lib/local/restores.ts';
import { installServices, type LocalServices } from '../../src/lib/local/services.ts';
import { createDirectionService, createPreferencesService, type DirectionService, type PreferencesService } from '../../src/lib/local/settings.ts';
import { ensureStorageFolders } from '../../src/lib/local/storage.ts';

export const PROFILE = '11111111-1111-4111-8111-111111111111';

export type Harness = {
  root: string;
  db: DatabaseSync;
  library: Library;
  bookEdits: BookEditService;
  collections: CollectionService;
  deletions: DeletionService;
  reader: BookReader;
  exports: ExportService;
  grants: ReadGrants;
  prepared: PreparedFacts;
  progress: ProgressService;
  bookmarks: BookmarkService;
  annotations: AnnotationService;
  preferences: PreferencesService;
  direction: DirectionService;
  imports: ImportService;
  runner: JobRunner;
  backups: BackupService;
  restores: RestoreService;
  /** Log lines of the runner. */
  logs: string[];
  wakes: { count: number };
  services: LocalServices;
  close(): Promise<void>;
};

export type HarnessOptions = {
  runner?: Partial<RunnerOptions>;
  freeBytes?: ImportOptions['freeBytes'];
  /** How much longer a body past its limit is read before the answer (defaults to the import service's own). */
  overrun?: ImportOptions['overrun'];
  /** Make the routes use these services. */
  install?: boolean;
  /** Do not start the job runner when an import is accepted (the test calls runner.wake() itself). */
  manualWake?: boolean;
  /** What removes a book's folder when it is deleted (a test makes it fail). */
  removeFolder?: DeletionOptions['removeFolder'];
  /** The backup service's clock and free space. */
  backups?: Partial<Pick<BackupOptions, 'now' | 'freeBytes' | 'appVersion'>>;
  /** The restore service's clock, free space and worker. */
  restores?: Partial<Pick<RestoreOptions, 'now' | 'freeBytes' | 'runWorker' | 'workerCommand' | 'overrun'>>;
};

export function makeHarness(parent: string, name: string, options: HarnessOptions = {}): Harness {
  const root = path.join(parent, name);
  mkdirSync(root, { recursive: true });
  ensureStorageFolders(root);
  const db = openDatabase(path.join(root, 'library.sqlite'));
  migrate(db);
  db.prepare("INSERT INTO profiles (id, created_at) VALUES (?, '2026-01-01T00:00:00.000Z')").run(PROFILE);
  const logs: string[] = [];
  const wakes = { count: 0 };
  const slot = createWorkerSlot();
  const runner = createJobRunner({ db, dataRoot: root, log: (line) => logs.push(line), slot, ...options.runner });
  const imports = createImportService({
    db,
    dataRoot: root,
    profileId: PROFILE,
    wake: () => {
      wakes.count += 1;
      if (!options.manualWake) runner.wake();
    },
    freeBytes: options.freeBytes ?? (async () => 10 * 1024 * 1024 * 1024),
    overrun: options.overrun,
  });
  const prepared = createPreparedFacts(root);
  const library = createLibrary(db, PROFILE, prepared);
  const reader = createBookReader({ db, dataRoot: root, profileId: PROFILE });
  const exports = createExportService({ db, dataRoot: root, profileId: PROFILE, prepared, timeZone: 'UTC' });
  const grants = createReadGrants({ db, dataRoot: root, profileId: PROFILE, contentOrigin: () => 'http://localhost:4711' });
  const progress = createProgressService({ db, profileId: PROFILE, prepared });
  const bookmarks = createBookmarkService({ db, profileId: PROFILE, prepared });
  const annotations = createAnnotationService({ db, dataRoot: root, profileId: PROFILE, prepared });
  const preferences = createPreferencesService({ db, profileId: PROFILE });
  const direction = createDirectionService({ db, profileId: PROFILE });
  const bookEdits = createBookEditService({ db, profileId: PROFILE, library });
  const collections = createCollectionService({ db, profileId: PROFILE });
  const deletions = createDeletionService({ db, dataRoot: root, profileId: PROFILE, grants, log: (line) => logs.push(line), removeFolder: options.removeFolder });
  const backups = createBackupService({
    db,
    dataRoot: root,
    profileId: PROFILE,
    deletions,
    appVersion: options.backups?.appVersion ?? '0.0.0-test',
    now: options.backups?.now,
    log: (line) => logs.push(line),
    freeBytes: options.backups?.freeBytes ?? (async () => 10 * 1024 * 1024 * 1024),
  });
  const restores = createRestoreService({
    db,
    dataRoot: root,
    profileId: PROFILE,
    deletions,
    slot,
    log: (line) => logs.push(line),
    ...options.restores,
    freeBytes: options.restores?.freeBytes ?? (async () => 10 * 1024 * 1024 * 1024),
  });
  const services: LocalServices = { dataRoot: root, library, bookEdits, collections, deletions, reader, exports, grants, progress, bookmarks, annotations, preferences, direction, imports, runner, backups, restores, demo: null };
  const uninstall = options.install ? installServices(services) : () => undefined;
  return {
    root,
    db,
    library,
    bookEdits,
    collections,
    deletions,
    reader,
    exports,
    grants,
    prepared,
    progress,
    bookmarks,
    annotations,
    preferences,
    direction,
    imports,
    runner,
    backups,
    restores,
    logs,
    wakes,
    services,
    async close() {
      uninstall();
      await backups.stop();
      await restores.stop();
      await deletions.stop();
      await runner.stop();
      db.close();
    },
  };
}

/** A body as the route handlers get it: a Web stream, in chunks. */
export function bodyOf(bytes: Uint8Array, chunkSize = 64 * 1024): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(offset, offset + chunkSize));
      offset += chunkSize;
    },
  });
}

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export const encodedName = (filename: string): string => encodeURIComponent(filename);

/** Imports `bytes` as `filename` and returns the accepted import (throws if it was not accepted). */
export async function importBytes(harness: Harness, filename: string, bytes: Uint8Array) {
  const outcome = await harness.imports.accept({ filename: encodedName(filename), contentLength: bytes.length, body: bodyOf(bytes) });
  if (outcome.kind !== 'accepted') throw new Error(`the import was not accepted: ${JSON.stringify(outcome)}`);
  return outcome.data;
}

export const fixture = (name: string): Buffer => readFileSync(path.join(import.meta.dirname, '..', '..', 'tests', 'fixtures', 'txt', name));

/** Every file below `dir` (relative paths, sorted); an absent folder has none. */
export function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function entriesOf(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export type BookRow = { id: string; state: string; error_code: string | null; text_length: number | null; reading_status: string; last_opened_at: string | null };
export type JobRow = { id: string; book_id: string; state: string; attempts: number; error_code: string | null; reserved_bytes: number; keeps_original: number };

export const bookRow = (db: DatabaseSync, id: string): BookRow | undefined =>
  db.prepare('SELECT id, state, error_code, text_length, reading_status, last_opened_at FROM books WHERE id = ?').get(id) as BookRow | undefined;
export const jobRow = (db: DatabaseSync, id: string): JobRow | undefined =>
  db.prepare('SELECT id, book_id, state, attempts, error_code, reserved_bytes, keeps_original FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
export const count = (db: DatabaseSync, table: string, where = '1 = 1'): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `check` is true. Used where a test waits for something another process or a timer does. */
export async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}
