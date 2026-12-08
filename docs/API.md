# API contract

Exact schemas belong in an OpenAPI contract during implementation. The local service resolves the protected loopback session and the single profile (D-025). The following capabilities are required; path names are illustrative. Cloud-only routes are parked in [future/CLOUD.md](future/CLOUD.md).

| Capability | Example endpoints |
| --- | --- |
| Library | GET /books; GET/PATCH/DELETE /books/{id} |
| Import | POST /imports; GET/DELETE /imports/{id} |
| Reader resources | GET /books/{id}/manifest; resources under the per-open read grant `/r/<grant>/` (D-029) |
| Progress | GET/PUT /books/{id}/progress |
| Bookmarks | GET/POST /books/{id}/bookmarks; PATCH/DELETE /bookmarks/{id} |
| Annotations | GET/POST /books/{id}/annotations; PATCH/DELETE /annotations/{id} |
| Collections | GET/POST /collections; PATCH/DELETE /collections/{id}; PUT/DELETE membership |
| Settings | GET/PATCH /me/preferences; GET /me/storage |
| Exports/downloads | GET /books/{id}/download (the original, byte for byte); GET /books/{id}/notes-export?format=markdown\|json (DES-0005) |
| Backup and restore | POST /backups; GET /backups/{id}/file; GET /archive-jobs/current; POST /archive-jobs/{id}/cancel; POST /restores; POST /restores/{id}/confirm (DES-0005) |

Requirements: schema validation, bounded pagination, stable machine-readable errors, request correlation IDs, idempotency for retried creates/jobs, and expected-revision checks for updates. Use errors such as unsupported_format, processing_failed, session_expired, revision_conflict, disk_full, import_incompatible, and restore_failed with useful user-facing explanations.

## Route and payload conventions

Implement API paths under `/api` in Next.js; the table above omits that prefix. Every request passes the `server.ts` gate: exact Host, a valid session cookie, and exact Origin for state-changing requests (D-025). Never put book text, filenames, or tokens in diagnostic URLs. Book/resource IDs are internal identifiers, not raw storage paths. In the hosted demo (DES-0006) every change but `POST /books/:id/open` is refused with HTTP 403 `demo_read_only`, and there is no `/launch/` or `/__control/`.

Proposed conventions to finalize in an OpenAPI schema during implementation:

- Success returns a `data` field and, where useful, a `meta` field with `request_id`/pagination.
- Errors return `error.code`, a safe `error.message`, and `request_id`. Field-specific validation errors can be added without exposing internal paths or stack traces.
- Lists use a bounded cursor and limit (default 30, maximum 100). Validate filters and ordering server-side. A library list cursor is tied to its view, collection, search, filter and sort: one used with another query, not made by this runtime, or made before a restart of it gets 422 `invalid_cursor`, and the client starts the list again. A book edited or opened between two pages is never missed, and may be listed again on a later page.
- `GET/PATCH /me/preferences` carries `library_view` (`grid`, `list`) and `library_sort` (`title`, `author`, `last_opened`, `added`) with the reading preferences.
- Mutations include an `operation_id` for retry safety. Updates to revisioned records also include `expected_revision`. A stale revision returns HTTP 409 with the current record.
- A missing or expired session returns 401 and the UI explains how to get a fresh link (`npm run open`). Unknown IDs return 404. Use 400/422 for malformed/invalid requests and 413 for oversized payloads.
- Import stages files into the protected data directory under disk/parser budgets and returns 202 while processing is pending. Polling exposes explicit states and safe error codes. Do not acknowledge ready before validation finishes.
- Downloads and note exports (DES-0005, Interfaces) are explicit `GET`s for a `ready` book of the profile, else the fixed 404 `not_found`. They answer `Content-Disposition: attachment` with an ASCII `filename` and a UTF-8 `filename*` (the source file name, or `<title> - notes.md`/`.json`, made safe for Windows: control characters and `<>:"/\|?*` become `_`, trailing dots and spaces go, a device name such as `CON` gets a leading `_`, at most 150 characters with the extension), plus `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'`. A download whose stored file's SHA-256 is not `content_hash` sends nothing but 409 `content_mismatch`. A note export with another `format` is 422 `invalid_request`; its JSON is `{format: 'readnest-notes', version: 1, exported_at, book: {title, author, format, content_version}, highlights: [{location, locator, quote, color, note, created_at, updated_at}]}`, live highlights in reading order; its Markdown backslash-escapes only what could be Markdown or HTML syntax (`\` `` ` `` `*` `_` `[` `]` `<` `>` `&` `|` `~` `!` `@` anywhere; `#` at the start of a line or after a space or tab; `-` `+` `=` and the `.` or `)` of "1." / "1)" at the start of a line; the `:` of `://` and the `.` of `www.`), and writes spaces and tabs that start a line as `&#32;` / `&#9;`, so the file shows as written in CommonMark and GFM renderers. GitHub's site adds links, mentions, emoji and math after rendering and ignores backslashes for those, so the file does not promise that on GitHub (T-0061).
- A full backup (DES-0005, Interfaces) is a background job, `ArchiveJob` = `{id, kind, state, progress: {done, total}, byte_size, summary, error_code, error_detail, created_at, expires_at}`. `POST /backups` with `{operation_id}` answers 202 with the job (`queued`), the same answer for a replay; 409 `job_busy` while another backup or restore is active (one at a time); 507 `disk_full` when the free space is below the originals' total plus the database plus 100 MiB. A backup's `summary` is `{created_at, book_count}` once it has started. `GET /archive-jobs/current` is `{data: {backup, restore}}`, the latest of each not finished more than 24 hours ago. `GET /backups/{id}/file` is answered by the runtime itself, not Next.js, so it carries `Content-Length`: for a `ready` backup it sends `readnest-backup-YYYY-MM-DD-HHMM.tar` (`application/x-tar`, with the download headers above), and once the last byte is sent the job is `downloaded` and its file deleted; an incomplete send leaves it `ready`; otherwise 404 `not_found`, and 409 `job_busy` while the same backup is being sent. A ready backup expires after 24 hours, or when another is made. `POST /archive-jobs/{id}/cancel` with `{operation_id}` answers 200 with the `canceled` job for a backup that is `queued`, `running` or `ready`, deleting its files; 409 `not_cancelable` otherwise. A backup whose original no longer has its `content_hash` fails with `backup_failed` and the book's title as `error_detail`.
- A restore (DES-0005, Interfaces) is an archive job too. `POST /restores` takes the archive as a raw body (`application/octet-stream`) with `X-Readnest-Operation-Id` and a `Content-Length`, and answers 202 with the job (`validating`), the same answer for a replay; 400 `invalid_request` without the operation ID or the length, or for a body that is not its length; 413 `restore_too_large` over the largest archive a restore takes; 409 `job_busy` while another backup or restore is active; 507 `disk_full` below twice the upload plus the prepared copies plus 100 MiB. The job then checks every entry, hash and record (`validating`), prepares every book again in the worker (`preparing`), and is `staged` for 24 hours. A restore's `summary` is `{created_at, backup: {books, highlights, bookmarks, collections}, library: {…} | null}`: the backup's time and counts once its records are read, and the library's counts once staged. A refused archive fails the job: `restore_invalid` with `error_detail` null (not a Readnest backup) or a short reason (a damaged backup: "it holds an entry outside the backup", "the file ends too early"…); `restore_incompatible` (made by a newer Readnest); `restore_too_large` (past a bound, with the bound as detail); `disk_full` (with about how much more is needed); `restore_failed` with the book's title (an original that is not its hash, or a book the worker cannot prepare); `restore_interrupted` (stopped three times while checked, or stopped while replacing). `POST /restores/{id}/confirm` with `{operation_id}` replaces the whole library with a `staged` restore and answers 200 with the job `done`, the same answer for a replay; 409 `not_staged` for a restore that is not staged, `restore_busy` while an import is queued or running; 500 with the restore's error code when the replace could not be made (the library is unchanged). The replaced books are removed by the deletion cleanup and listed in `GET /deletions` until they are gone. `POST /archive-jobs/{id}/cancel` cancels a restore that is `validating`, `preparing` or `staged`, deleting its files; 409 `not_cancelable` otherwise.
- Collection membership can use `PUT/DELETE /collections/{collectionId}/books/{bookId}`. Document exact schemas before implementation.

Example progress update (illustrative; actual locator schema is format-specific):

```json
{
  "operation_id": "client-generated-unique-id",
  "expected_revision": 8,
  "reading_locator": {
    "format": "txt",
    "schema_version": 1,
    "content_version": "immutable-content-hash",
    "position": { "text_offset": 1250 },
    "quote": "Short anchor text"
  }
}
```

```json
{
  "data": { "revision": 9, "saved_at": "2026-10-19T15:00:00Z" },
  "meta": { "request_id": "request-reference" }
}
```

Unspecified fields must not be reset by a progress update. Revisions are authoritative; client timestamps are descriptive only. For progress, a 409 is resolved by the client adopting the current revision and saving its own position on top (D-029).

Example note conflict:

```json
{
  "error": {
    "code": "revision_conflict",
    "message": "This note was changed in another tab."
  },
  "request_id": "request-reference"
}
```

No real-time subscription, voice, or payment endpoint is required. The published endpoints still need schemas, implementation, and integration tests; this file does not claim they already work.

## Backup and restore safeguards

Restore validates the archive's files, schema/content versions and size/count/expanded-byte bounds before anything changes. It reports status, supports cancellation before the replace step, and asks for confirmation before replacing the library. Archive identities or paths never establish authority, and imported operation IDs are not replayed. A note export or browser storage is not a full backup.

Save acknowledgements require a durable DB/file commit. Resource delivery enforces deletion on every request through the per-open read grant (D-029).
