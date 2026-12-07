# Database model and integrity rules

## Scope

The local edition uses an app-managed SQLite database via `node:sqlite` (D-025) with one local profile and no external database setup. The parked cloud schema (PostgreSQL, RLS, device sessions, audit events, quotas) is in [future/CLOUD.md](future/CLOUD.md). Immutable IDs, source identity, locator versions, transactional updates and conflict preservation apply throughout.

| Entity | Minimum fields / relationships |
| --- | --- |
| Profile | ID, locale |
| Session | Hashed session token, created/expiry, revoked state; hashed one-use launch tokens with expiry (D-025, D-031) |
| Book | ID, profile ID, content hash/version, original file key, format, source metadata, edited metadata, processing state |
| BookResource | Book ID, resource path/key, content type, size, processing version |
| Collection / CollectionBook | Profile, name, book membership, revision |
| ReadingState | Profile/book, reader locator, reading status, revision, server timestamp |
| Bookmark | Profile/book, client ID, locator, label, revision |
| Annotation | Profile/book, type, locator, quoted text/context, color, note, revision, deletion marker |
| Preference | Profile, key/value, revision |
| Job | Book, kind, disk reservation, expected hash/size, state, attempts, safe error code, processing version |
| ArchiveJob (`archive_jobs`, DES-0005) | Kind (backup or restore), state, attempts, progress, archive size, restore summary, error code and safe detail, expiry; files under `archives/<id>/` (a backup's `backup.tar`; a restore's `upload.tar`, staged `books/<id>/` and `staged.json`, the checked records under their new IDs) |
| DeletionRecord | Object identity, request time, cleanup state |

Do not use filenames as storage keys. Store UTC timestamps; render in the user's timezone. Version locators and extracted-text normalization so future processing changes can be handled without silently invalidating annotations.

## Schema implementation guidance

Use ordered migrations under `user_version`, each committed with its version bump; refuse newer schemas (D-025). Before applying any migration, copy the database and keep the last 3 copies; a failed migration refuses to start (LOC-08). Since T-0042 (DES-0005, Behaviour 9): start-up writes `<data folder>/migration-copies/library-v{from}-{UTC time}.sqlite` with `VACUUM INTO` (a `.part` file, flushed, then renamed), deletes all but the 3 newest (a copy's time is never at or before the newest copy's, so with the PC clock gone back the names still sort in the order the copies were made: T-0056), then migrates; a failure after earlier migrations of the same start committed puts the copy back through SQLite's backup API, so the library is at the version the previous release reads (`web/src/lib/local/migration-copies.ts`). A new library (version 0) is not copied. Table names follow D-029 where already chosen: profiles, sessions, books, book_resources, collections, collection_books, reading_state, bookmarks, annotations, preferences, jobs, archive_jobs (DES-0005; was export_jobs), deletion_records.

- Use immutable IDs. Every owned row is associated with the profile, directly or through its parent.
- Enforce relationships for collection membership, annotations, bookmarks, resources and progress with foreign keys and cascades on book removal (D-029).
- One reading state per book. Persist reading status explicitly; there is no listening locator (D-024). Use an integral revision and a service-side timestamp.
- Store structured locators as validated JSON, not arbitrary client markup. Include locator schema and source content version. Store user notes as plain text.
- Use a unique hash rule for identical immutable source content. A different edition has a different content identity and must not inherit annotations silently.
- Give jobs explicit states, attempts, reservation bytes, expiry, and processing version. Reserve/release disk budget transactionally, including concurrent imports and retries.
- Keep user-edited descriptive metadata separate from immutable source metadata so future parsing cannot erase edits.
- Add indexes for last opened, date added, collection membership, book annotations, job state/next attempt, and deletion cleanup. Validate title/author search indexes on real query plans.
- The library list (migration 7, DES-0004): `books.title_key` and `books.author_key` hold the shown title and author folded as in-book search folds text, kept by import and metadata edits; a book with no author has the empty `author_key`, sorted last. Three partial indexes over ready books serve the sorts and pages: `books_ready_title (profile_id, title_key, id)`, `books_ready_author (profile_id, author_key = '', author_key, title_key, id)` and `books_ready_opened (profile_id, last_opened_at DESC, added_at DESC, id DESC)`; the added order uses `books_profile_added`. `preferences` gains `library_view` (`grid` or `list`, default `grid`) and `library_sort` (`title`, `author`, `last_opened` or `added`, default `added`). Migration 7 was applied without a copy first; migration copies (LOC-08) come in M-0005 (owner, 2 December 2026).
- Define reasonable text/array/JSON bounds in schemas and database checks. Do not let metadata or notes become unbounded request payloads.

## Concurrency and deletion

Update mutable records by matching ID and expected revision in a transaction. Return a conflict if the revision changed. Record operation IDs with bounded retention so replayed creates are safe. For reading positions, a tab that loses the race adopts the current revision and saves its own position on top (D-029). For notes and bookmarks, a conflict keeps both versions for the reader to resolve (D-031). A deleted record refuses later edits from stale tabs.

Book deletion hides the book and revokes resource access in one transaction; file and derived-resource cleanup follows and resumes on restart (D-025).

## Storage boundary

Store file keys, MIME type, size, hash, and processing version in the database. Originals, publication resources and covers live in the protected data directory under `%LOCALAPPDATA%\Readnest`. Storage keys use internal IDs, not user-controlled paths or original filenames. Keep staging separate from approved resources.

## Backup and restore integrity

A full backup covers original bytes and associated metadata, annotations, bookmarks, reading positions, collections, preferences, and content/locator/schema versions in one versioned archive (DATA-06). Validate source hashes and schema versions and stage the restore before replacing the library; keep the existing library if the operation fails. Restore replaces the library only after confirmation, and may bring back books deleted since the backup. Never trust imported credentials, sessions, grants or operation queues.

Local acceptance covers restart, browser-cache clearing, multiple tabs, disk-full failures, migrations with rollback from a copy, and complete backup restoration.
