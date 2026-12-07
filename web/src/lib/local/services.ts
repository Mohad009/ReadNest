// What the API routes use: the library queries, the import request and the job runner (DES-0001, "Interfaces").
//
// Next.js loads the route handlers as its own bundles, so a module-level variable in this file would not be the runtime's.
// The runtime installs its services on `globalThis` under a registered symbol instead, and the routes read them from there.
// The services close over the database and the data folder; nothing that reaches storage takes a path from a request.
import type { AnnotationService } from './annotations.ts';
import type { BackupService } from './backups.ts';
import type { BookEditService } from './book-edits.ts';
import type { BookmarkService } from './bookmarks.ts';
import type { CollectionService } from './collections.ts';
import type { DeletionService } from './deletions.ts';
import type { ExportService } from './exports.ts';
import type { ReadGrants } from './grants.ts';
import type { RestoreService } from './restores.ts';
import type { ImportService } from './imports.ts';
import type { JobRunner } from './jobs.ts';
import type { Library } from './library.ts';
import type { ProgressService } from './progress.ts';
import type { BookReader } from './reader.ts';
import type { DirectionService, PreferencesService } from './settings.ts';

export type LocalServices = {
  dataRoot: string;
  library: Library;
  /** Changes to a book's title, author, status and favourite mark (DES-0004). */
  bookEdits: BookEditService;
  /** Collections and the books in them (DES-0004). */
  collections: CollectionService;
  /** Deleting a book, its cleanup and the deletions still to finish (DES-0004). */
  deletions: DeletionService;
  reader: BookReader;
  /** A book's original file and its notes as downloads (DES-0005). */
  exports: ExportService;
  /** Read grants for EPUB and PDF content (DES-0002, rule 3). */
  grants: ReadGrants;
  progress: ProgressService;
  /** Bookmarks, in every format (DES-0003). */
  bookmarks: BookmarkService;
  /** Highlights with notes, in TXT and EPUB books (DES-0003). */
  annotations: AnnotationService;
  /** Reader preferences, shared by every book (DES-0002, Behaviour 6). */
  preferences: PreferencesService;
  /** The per-book direction setting (DES-0002, Behaviour 4). */
  direction: DirectionService;
  imports: ImportService;
  runner: JobRunner;
  /** Full backups and the archive jobs (DES-0005). */
  backups: BackupService;
  /** Restores from a full backup (DES-0005). */
  restores: RestoreService;
  /**
   * The hosted demo's settings that pages may know, or null outside demo mode. Only the app origin, which the reader frame page
   * needs to talk to the app (T-0070); never the edge secret.
   */
  demo: { appOrigin: string } | null;
};

const KEY = Symbol.for('readnest.local-services');
type Holder = { [KEY]?: LocalServices };

/** Makes `services` the ones the routes use. Returns a function that removes them again, and only if they are still installed. */
export function installServices(services: LocalServices): () => void {
  (globalThis as Holder)[KEY] = services;
  return () => {
    if ((globalThis as Holder)[KEY] === services) delete (globalThis as Holder)[KEY];
  };
}

/** The installed services, or null before the runtime has started and after it has stopped. */
export function services(): LocalServices | null {
  return (globalThis as Holder)[KEY] ?? null;
}
