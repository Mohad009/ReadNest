// Ordered schema migrations under PRAGMA user_version (DES-0001, "Data ownership"; DATABASE.md; D-025).
//
// Each migration runs in one transaction together with its user_version bump, so a failure leaves the library
// exactly as it was. A database whose user_version is newer than this code knows is refused at start-up.
// Start-up copies the database before migrating it and puts the copy back if a migration fails (migration-copies.ts, LOC-08).
// Append new migrations; never edit an applied one.
//
// Migration 4 marks the database as Readnest's own (PRAGMA application_id). Start-up checks the mark, or for a library made
// before it, that its whole schema (every table, column and index, as the CREATE text) equals what migrations 1 to 3 make, before
// any migration runs (data-folder.ts). So migrations 1 to 3 must stay as they are, down to a comment inside a statement.
import { inTransaction, type DatabaseSync } from './database.ts';
import { writeAllKeys } from './library-search.ts';

/** PRAGMA application_id of every Readnest library ("RDNT"). It is on users' disks: never change it. */
export const APPLICATION_ID = 0x52444e54;

/** Migrations 1 to this many were written before the mark existed, so a library at one of those versions has none. */
export const UNMARKED_VERSIONS = 3;

/**
 * `rebuildsTables` marks a migration that rebuilds a table other tables point at (SQLite cannot change a CHECK in place). It runs
 * with foreign keys off, which SQLite only allows outside a transaction, so that dropping the old table does not cascade into
 * the rows that point at it; `PRAGMA foreign_key_check` must then find nothing before the transaction commits (SQLite's
 * "other kinds of table schema changes" procedure).
 */
export type Migration = {
  version: number;
  description: string;
  sql: string;
  rebuildsTables?: true;
  /** Fills what SQL cannot (migration 7's search keys), in the migration's own transaction, after its `sql`. */
  backfill?: (db: DatabaseSync) => void;
};

export class SchemaTooNewError extends Error {
  readonly found: number;
  readonly known: number;
  constructor(found: number, known: number) {
    super(
      `This library was written by a newer Readnest (schema version ${found}; this version understands up to ${known}). ` +
        'Start the newer release tag instead, or go back to the copy of the library you made before updating.',
    );
    this.name = 'SchemaTooNewError';
    this.found = found;
    this.known = known;
  }
}

export class MigrationError extends Error {
  /** The migration that failed, when one did (not for a misnumbered list). */
  readonly version: number | null;
  /** What went wrong inside it, one line. */
  readonly reason: string;
  constructor(message: string, options?: ErrorOptions & { version?: number; reason?: string }) {
    super(message, options);
    this.name = 'MigrationError';
    this.version = options?.version ?? null;
    this.reason = options?.reason ?? message;
  }
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'profile, sessions and launch tokens',
    sql: `
      CREATE TABLE profiles (
        id TEXT PRIMARY KEY,
        locale TEXT NOT NULL DEFAULT 'en',
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;
      CREATE INDEX sessions_expires_at ON sessions (expires_at);
      CREATE TABLE launch_tokens (
        token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      ) STRICT;
      CREATE INDEX launch_tokens_expires_at ON launch_tokens (expires_at);
    `,
  },
  {
    version: 2,
    description: 'books and jobs',
    sql: `
      CREATE TABLE books (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        format TEXT NOT NULL CHECK (format IN ('txt')),
        content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
        byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
        source_filename TEXT NOT NULL,
        source_title TEXT NOT NULL,
        edited_title TEXT,
        state TEXT NOT NULL CHECK (state IN ('importing', 'validating', 'processing', 'ready', 'failed', 'canceled', 'deleting')),
        error_code TEXT,
        reading_status TEXT NOT NULL DEFAULT 'to_read' CHECK (reading_status IN ('to_read', 'reading', 'finished')),
        text_length INTEGER CHECK (text_length IS NULL OR text_length >= 0),
        added_at TEXT NOT NULL,
        last_opened_at TEXT
      ) STRICT;
      -- I3: one content_hash maps to at most one book among those that are not failed or canceled.
      CREATE UNIQUE INDEX books_profile_content_hash ON books (profile_id, content_hash) WHERE state NOT IN ('failed', 'canceled');
      CREATE INDEX books_profile_added ON books (profile_id, added_at DESC, id DESC) WHERE state = 'ready';
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('prepare')),
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'canceled')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes >= 0),
        error_code TEXT,
        processing_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX jobs_state_created ON jobs (state, created_at, id);
      CREATE INDEX jobs_book ON jobs (book_id);
    `,
  },
  {
    version: 3,
    description: 'reading state and operations',
    sql: `
      -- One row per book; it goes with the book (D-029). revision starts at 1 on the first save (DES-0001).
      CREATE TABLE reading_state (
        book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
        locator TEXT NOT NULL CHECK (json_valid(locator)),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        saved_at TEXT NOT NULL
      ) STRICT;
      -- Retry safety for mutations: the answer stored under its operation_id (retention: the latest 10,000 rows).
      CREATE TABLE operations (
        operation_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
        response TEXT NOT NULL CHECK (json_valid(response)),
        created_at TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 4,
    description: "Readnest's mark on its database",
    sql: `
      -- Start-up refuses a database without this number, so it never migrates or cleans a library some other program made.
      PRAGMA application_id = ${APPLICATION_ID};
    `,
  },
  {
    version: 5,
    description: 'EPUB and PDF books, their resources, reader preferences and kept originals',
    rebuildsTables: true,
    sql: `
      -- DES-0002, Data ownership. books is rebuilt to allow epub and pdf and to add the package's metadata, the cover and the
      -- per-book direction override with its revision.
      CREATE TABLE books_new (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        format TEXT NOT NULL CHECK (format IN ('txt', 'epub', 'pdf')),
        content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
        byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
        source_filename TEXT NOT NULL,
        source_title TEXT NOT NULL,
        edited_title TEXT,
        source_author TEXT CHECK (source_author IS NULL OR length(source_author) <= 500),
        language TEXT CHECK (language IS NULL OR length(language) <= 35),
        has_cover INTEGER NOT NULL DEFAULT 0 CHECK (has_cover IN (0, 1)),
        direction_override TEXT CHECK (direction_override IS NULL OR direction_override IN ('ltr', 'rtl')),
        direction_revision INTEGER NOT NULL DEFAULT 0 CHECK (direction_revision >= 0),
        state TEXT NOT NULL CHECK (state IN ('importing', 'validating', 'processing', 'ready', 'failed', 'canceled', 'deleting')),
        error_code TEXT,
        reading_status TEXT NOT NULL DEFAULT 'to_read' CHECK (reading_status IN ('to_read', 'reading', 'finished')),
        text_length INTEGER CHECK (text_length IS NULL OR text_length >= 0),
        added_at TEXT NOT NULL,
        last_opened_at TEXT
      ) STRICT;
      INSERT INTO books_new (id, profile_id, format, content_hash, byte_size, source_filename, source_title, edited_title, state,
                             error_code, reading_status, text_length, added_at, last_opened_at)
        SELECT id, profile_id, format, content_hash, byte_size, source_filename, source_title, edited_title, state,
               error_code, reading_status, text_length, added_at, last_opened_at FROM books;
      DROP TABLE books;
      ALTER TABLE books_new RENAME TO books;
      -- I3: one content_hash maps to at most one book among those that are not failed or canceled.
      CREATE UNIQUE INDEX books_profile_content_hash ON books (profile_id, content_hash) WHERE state NOT IN ('failed', 'canceled');
      CREATE INDEX books_profile_added ON books (profile_id, added_at DESC, id DESC) WHERE state = 'ready';
      -- A retryable failure keeps staging/<job_id>/original and its reservation until it is retried, discarded or replaced.
      ALTER TABLE jobs ADD COLUMN keeps_original INTEGER NOT NULL DEFAULT 0 CHECK (keeps_original IN (0, 1));
      -- The resources a read grant may serve, by publication-relative href (DES-0002, rule 5); files at prepared/r/<file_key>.
      CREATE TABLE book_resources (
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        href TEXT NOT NULL CHECK (length(href) BETWEEN 1 AND 1024),
        file_key TEXT NOT NULL CHECK (file_key GLOB 'r[0-9][0-9][0-9][0-9][0-9]'),
        media_type TEXT NOT NULL CHECK (length(media_type) BETWEEN 1 AND 100),
        byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
        PRIMARY KEY (book_id, href)
      ) STRICT, WITHOUT ROWID;
      -- One row per profile once saved; the defaults stand until then (DES-0002, Behaviour 6).
      CREATE TABLE preferences (
        profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
        theme TEXT NOT NULL CHECK (theme IN ('follow', 'light', 'sepia', 'dark')),
        font_size INTEGER NOT NULL CHECK (font_size BETWEEN 16 AND 36),
        font_family TEXT NOT NULL CHECK (font_family IN ('original', 'serif', 'sans')),
        line_height REAL NOT NULL CHECK (line_height BETWEEN 1.3 AND 2.0),
        page_width TEXT NOT NULL CHECK (page_width IN ('narrow', 'comfortable', 'wide')),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 6,
    description: 'bookmarks and highlights with notes',
    sql: `
      -- DES-0003, Data ownership. Both tables go with the book (cascade, D-029). A deleted record stays as a tombstone: deleted_at
      -- and its last revision, so a stale tab's edit or a replayed operation is recognised; start-up removes tombstones older
      -- than 30 days. id is derived from the operation_id of the request that made the record. sort_key orders by position in
      -- the book and is computed by the server from the validated locator or range; updated_in is the tab ID of the last change.
      CREATE TABLE bookmarks (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        locator TEXT NOT NULL CHECK (json_valid(locator)),
        label TEXT NOT NULL CHECK (length(label) <= 200),
        sort_key INTEGER NOT NULL CHECK (sort_key >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_in TEXT NOT NULL CHECK (length(updated_in) BETWEEN 1 AND 64),
        deleted_at TEXT
      ) STRICT;
      CREATE INDEX bookmarks_book_position ON bookmarks (book_id, deleted_at, sort_key);
      CREATE TABLE annotations (
        id TEXT PRIMARY KEY,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('highlight')),
        "range" TEXT NOT NULL CHECK (json_valid("range")),
        color TEXT NOT NULL CHECK (color IN ('yellow', 'green', 'blue')),
        note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 10000),
        sort_key INTEGER NOT NULL CHECK (sort_key >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_in TEXT NOT NULL CHECK (length(updated_in) BETWEEN 1 AND 64),
        deleted_at TEXT
      ) STRICT;
      CREATE INDEX annotations_book_position ON annotations (book_id, deleted_at, sort_key);
    `,
  },
  {
    version: 7,
    description: 'edited authors, favourites, book revisions, collections, deletion records and library preferences',
    sql: `
      -- DES-0004, Data ownership. revision is the revision of the user-owned fields edited_title, edited_author, reading_status
      -- and favorite (I23): every change to one of them adds 1, including the To Read to Reading change on opening. A column
      -- is added in place, so books, reading_state, bookmarks, annotations and book_resources stay as they were.
      ALTER TABLE books ADD COLUMN edited_author TEXT CHECK (edited_author IS NULL OR length(edited_author) <= 500);
      ALTER TABLE books ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1));
      ALTER TABLE books ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0);
      -- I3 (changed from DES-0001): one content_hash maps to at most one book among those that are not failed, canceled or
      -- deleting, so importing a deleted book's file again makes a new book even while the old one is being cleaned up.
      DROP INDEX books_profile_content_hash;
      CREATE UNIQUE INDEX books_profile_content_hash ON books (profile_id, content_hash) WHERE state NOT IN ('failed', 'canceled', 'deleting');
      -- name_key is the name case-folded, in NFC; it is what makes a name unique per profile.
      CREATE TABLE collections (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
        name_key TEXT NOT NULL CHECK (length(name_key) BETWEEN 1 AND 400),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (profile_id, name_key)
      ) STRICT;
      CREATE TABLE collection_books (
        collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
        book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        added_at TEXT NOT NULL,
        PRIMARY KEY (collection_id, book_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX collection_books_book ON collection_books (book_id);
      -- No foreign key to books: the record must outlive the step that removes the book's row (I24).
      CREATE TABLE deletion_records (
        book_id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        error_code TEXT,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX deletion_records_state ON deletion_records (state, requested_at);
      -- The shelf's view and sort, kept with the reader's preferences (DES-0002's revision rule).
      ALTER TABLE preferences ADD COLUMN library_view TEXT NOT NULL DEFAULT 'grid' CHECK (library_view IN ('grid', 'list'));
      ALTER TABLE preferences ADD COLUMN library_sort TEXT NOT NULL DEFAULT 'added' CHECK (library_sort IN ('title', 'author', 'last_opened', 'added'));
      -- The library list's search and sort keys (DES-0004, Data ownership): the shown title and author folded as in-book search folds text
      -- (library-search.ts), stored so that a sort or a page reads an index and a search compares stored text. The backfill below fills
      -- them for the books a library already holds; jobs.ts and book-edits.ts keep them after that. A book with no author has the empty
      -- author_key, which the author sort puts last. The indexes serve ready books, the only ones the list shows (I22): the added order
      -- is books_profile_added of migration 1.
      ALTER TABLE books ADD COLUMN title_key TEXT NOT NULL DEFAULT '';
      ALTER TABLE books ADD COLUMN author_key TEXT NOT NULL DEFAULT '';
      CREATE INDEX books_ready_title ON books (profile_id, title_key, id) WHERE state = 'ready';
      CREATE INDEX books_ready_author ON books (profile_id, (author_key = ''), author_key, title_key, id) WHERE state = 'ready';
      CREATE INDEX books_ready_opened ON books (profile_id, last_opened_at DESC, added_at DESC, id DESC) WHERE state = 'ready';
    `,
    backfill: writeAllKeys,
  },
  {
    version: 8,
    description: 'backup and restore jobs',
    sql: `
      -- DES-0005, Data ownership: one row per backup or restore, files under archives/<id>/. DATABASE.md's export_jobs is this table;
      -- a note export has no job. Only one job is active at a time (I31), which the service checks in the transaction that adds one.
      -- summary is a restore's counts; error_detail a safe short text (a book's title), never a path.
      CREATE TABLE archive_jobs (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('backup', 'restore')),
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'ready', 'downloaded', 'expired', 'validating', 'preparing', 'staged', 'replacing', 'done', 'failed', 'canceled')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
        progress_done INTEGER NOT NULL DEFAULT 0 CHECK (progress_done >= 0),
        progress_total INTEGER NOT NULL DEFAULT 0 CHECK (progress_total >= 0),
        byte_size INTEGER CHECK (byte_size IS NULL OR byte_size >= 0),
        summary TEXT CHECK (summary IS NULL OR json_valid(summary)),
        error_code TEXT,
        error_detail TEXT CHECK (error_detail IS NULL OR length(error_detail) <= 300),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT
      ) STRICT;
      CREATE INDEX archive_jobs_profile_kind ON archive_jobs (profile_id, kind, created_at);
    `,
  },
];

export function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

function assertOrdered(migrations: readonly Migration[]): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new MigrationError(`Migration ${index + 1} is numbered ${migration.version}; migrations must be numbered 1, 2, 3 … in order`);
    }
  });
}

/** Brings the database up to the newest version in `migrations`. Returns the versions it moved between. */
export function migrate(db: DatabaseSync, migrations: readonly Migration[] = MIGRATIONS): { from: number; to: number } {
  assertOrdered(migrations);
  const from = userVersion(db);
  if (from > migrations.length) throw new SchemaTooNewError(from, migrations.length);
  for (const migration of migrations.slice(from)) {
    try {
      if (migration.rebuildsTables) db.exec('PRAGMA foreign_keys = OFF');
      try {
        inTransaction(db, () => {
          db.exec(migration.sql);
          migration.backfill?.(db);
          if (migration.rebuildsTables && db.prepare('PRAGMA foreign_key_check').all().length > 0) {
            throw new Error('a rebuilt table left rows pointing at nothing');
          }
          db.exec(`PRAGMA user_version = ${migration.version}`);
        });
      } finally {
        if (migration.rebuildsTables) db.exec('PRAGMA foreign_keys = ON');
      }
    } catch (error) {
      const reason = (error as Error).message;
      throw new MigrationError(`Migration ${migration.version} (${migration.description}) failed and was rolled back (migrations before it in this run stay applied): ${reason}`, {
        cause: error,
        version: migration.version,
        reason,
      });
    }
  }
  return { from, to: migrations.length };
}
