# Design / feature readiness — DES-0001: local runtime, TXT import and resume

Status: Draft. It becomes Approved when the owner merges the M-0001 plan.
Governing requirements and acceptance IDs: LOC-01–05, LOC-07 (TXT only), UPL-01, UPL-04–07, UPL-09, READ-01, READ-07 (TXT), READ-10, D-025, D-026, D-029, D-031; SECURITY.md *Local runtime boundary* and *Content isolation*; DATABASE.md; API.md. Acceptance IDs AC-001-1 to AC-001-6.
Decision owner and approval evidence: Mohad009; approval is the merge of the plan pull request (owner-merge).
Supersedes / superseded by: none.

This record turns the accepted decisions into the concrete contracts M-0001's tasks and acceptance tests share. Anything not fixed here is a delegated implementation detail inside the task's scope.

## Behaviour and examples

1. `npm start` (in `web/`) runs `node server.ts`. The server binds `127.0.0.1` only, on `READNEST_PORT` (default `47110`; `0` picks a free port), with data in `READNEST_DATA_DIR` or `%LOCALAPPDATA%\Readnest`. When it is ready it prints exactly these two lines to stdout, and then opens the default browser on the launch link unless `--no-open` is given:
   ```text
   Readnest is running at http://127.0.0.1:<port>/
   Launch link (works once): http://127.0.0.1:<port>/launch/<token>
   ```
   Startup errors (port in use, data folder refused, another runtime holds the lock, newer schema) print one line starting `Readnest could not start:` with the reason and the fix, then exit with code 1.
2. `GET /launch/<token>` with an unused, unexpired token sets the cookie `readnest_session` (HttpOnly, SameSite=Strict, Path=/, Max-Age 30 days) and redirects (303) to `/`. A used, expired or unknown token gets 403 with a page explaining `npm run open`. A second use of the same link always fails.
3. `npm run open` (in `web/`) runs `node scripts/open.ts`. It reads `runtime.json` from the data folder, asks the running app for a fresh one-use link (*Interfaces*), prints it in the same `Launch link (works once): …` format, and opens the browser unless `--no-open` is given. If no runtime is running it says so and exits 1. The runtime is not restarted.
4. Import: the library's Import button (file picker, several files at once) and desktop drag-and-drop send each file in its own request, so each file has its own progress and outcome (UPL-01). A UTF-8 `.txt` file becomes a ready book titled from its file name (`the-quiet-tide.txt` → "The quiet tide"; the name minus extension, `-`/`_` to spaces, first letter upper-cased), with a generated placeholder cover. Identical bytes imported again report the existing book (`duplicate_of`) and create nothing.
5. Reading: opening a ready TXT book shows its text as paragraphs of text nodes, each with `dir="auto"`, so Arabic paragraphs read right to left and mixed books stay readable. Opening an unread book sets its status to Reading (D-029). While the reader scrolls, the position is saved at most every 5 seconds when it changed, and on `visibilitychange` (hidden) and `pagehide`. The toolbar shows `Saving…`, `Saved to this PC` (only after the server acknowledges a durable commit) or `Not saved — retrying` with the error. Reopening the book, after a restart too, scrolls to the saved passage.

## Business rules, permissions and security boundaries

**Gate** (`web/server.ts`, before Next.js handles anything):
1. **Host** must equal `127.0.0.1:<port>` exactly. Otherwise the response is 403 `host_refused`. This is the DNS-rebinding defence. `localhost:<port>` is reserved for M-0002's content frame and is refused for app routes.
2. **Origin**: for `POST`, `PUT`, `PATCH`, `DELETE` and WebSocket upgrades, `Origin` must equal `http://127.0.0.1:<port>` exactly. A missing or other Origin gets 403 `origin_refused`.
3. **Session**: every other request needs a valid, unexpired, unrevoked `readnest_session`. That covers pages, `/_next/*` assets, API reads and book text alike. The exceptions are `GET /launch/<token>` and `POST /__control/launch-link` (the latter is checked by the control secret instead). Without a session, `/api/*` gets 401 `{"error":{"code":"session_expired","message":"…run npm run open in the web folder…"},"request_id":…}` and pages get a 401 HTML page with the same guidance. Any pending edits stay in the tab (READ-10, durable pending changes).
4. Launch tokens and session tokens are 32 random bytes, base64url. Only their SHA-256 is stored. Launch tokens expire after 10 minutes and are marked used in the same transaction that creates the session. Tokens are printed only to the console of the person who started the runtime, and never logged elsewhere.
5. The control secret: at startup the runtime writes `runtime.json` (`{pid, port, control_secret}`) into the data folder, which Windows account permissions on `%LOCALAPPDATA%` protect. `POST /__control/launch-link` needs header `X-Readnest-Control: <control_secret>` and the exact Host, and it needs no Origin, since it is called by a CLI, not a browser. A browser cannot read the file, so it cannot call this route. The file is removed on clean shutdown and rewritten at each start.

**Data folder** (D-025): the data root must be an absolute local path. Refuse UNC paths (`\\server\…`, `\\?\UNC\…`), device paths, any `:` after the drive letter (alternate data streams), and a root or any existing component that is a symbolic link or junction (`lstat`). Every storage path is built only from internal IDs (UUIDs) under the root and re-checked to stay inside it. No client-supplied name, path or ID selects a location. An exclusive `owner.lock` (created with `wx`, holding the PID) refuses a second runtime on the same folder. A lock whose PID is not running is stale and is replaced.

**Untrusted input**: an imported file is untrusted. Its extension and declared type are hints only. Validation runs in the worker, never in the request handler. The original file name is metadata (`source_filename`, at most 255 characters after NFC normalisation), never a path.

## Data ownership, lifecycle and invariants

SQLite at `<root>/library.sqlite` through `node:sqlite` with `journal_mode=WAL`, `synchronous=FULL` and `foreign_keys=ON`. Migrations are an ordered list. Each one runs in one transaction together with its `PRAGMA user_version` bump, and a database whose `user_version` is newer than the code knows is refused at startup. Migration copies (LOC-08) are M-0005 scope.

Tables for M-0001 (names from DATABASE.md): `profiles` (one row, created at first start), `sessions`, `launch_tokens`, `books`, `jobs`, `reading_state`, `operations`.
- `books`: `id` (UUID), `profile_id`, `format` (`txt`), `content_hash` (SHA-256 hex of the original bytes; unique per profile among books not `failed` or `canceled`, by a partial unique index), `byte_size`, `source_filename`, `source_title`, `edited_title` (null until edited), `state` (`importing`, `validating`, `processing`, `ready`, `failed`, `canceled`, `deleting`), `error_code`, `reading_status` (`to_read`, `reading`, `finished`; default `to_read`), `text_length` (UTF-16 code units of the normalised text), `added_at`, `last_opened_at`.
- `jobs`: `id`, `book_id`, `kind` (`prepare`), `state` (`queued`, `running`, `succeeded`, `failed`, `canceled`), `attempts`, `reserved_bytes`, `error_code`, `processing_version`, timestamps.
- `reading_state`: one row per book, holding `locator` (validated JSON), `revision` (integer, starts at 1 on first save), `saved_at` (server UTC). It cascades on book removal.
- `operations`: `operation_id` (primary key), `scope` (for example `progress:<book_id>`), `request_hash`, `response` (JSON), `created_at`. Retention: the latest 10,000 rows.

Files: `<root>/staging/<job_id>/original` (streamed, size-capped, fsynced before the job row commits), `<root>/work/<job_id>/` (the worker's only writable folder), and `<root>/books/<book_id>/original` and `<root>/books/<book_id>/prepared/` (moved into place before the ready commit).

Invariants, each with the acceptance ID whose automated test tries to break it:
- I1. No book is `ready` unless its original and prepared files exist and its manifest parses (AC-001-3, AC-001-4).
- I2. A failed or interrupted import leaves no file under `staging/` or `work/` for its job and no book row in `ready`, and it changes no other book (AC-001-4).
- I3. One `content_hash` maps to at most one book (AC-001-3).
- I4. `Saved to this PC` corresponds to a committed `reading_state` revision. A save returns its new revision only after `COMMIT` with `synchronous=FULL` (AC-001-5).
- I5. A stored locator always matches its book's format and `content_hash`, and its offset lies within `[0, text_length]` (AC-001-5).
- I6. No request without Host, Origin and session as above reaches a handler (AC-001-2).

## Interfaces, shared contracts and important UI states

**`web/src/lib/contracts.ts`** (shared by client and server; no Node imports):
```ts
type TxtLocatorV1 = {
  format: 'txt'; schema_version: 1;
  content_version: string;          // books.content_hash
  position: { text_offset: number }; // UTF-16 offset into the normalised text
  quote?: string;                    // ≤ 200 chars of text at the offset, for re-anchoring
};
type Mutation<T> = { operation_id: string /* 8–64 chars [A-Za-z0-9_-] */; expected_revision: number /* 0 when none saved yet */ } & T;
```
Normalised text (`txt-norm-v1`): UTF-8 decoded with `fatal: true`, a leading BOM removed, `\r\n` and `\r` turned into `\n`, and Unicode NFC. Offsets index this text. It is part of the prepared output, so it never changes for a stored book unless a migration says so.

**API** (all JSON, `{data, meta:{request_id}}` or `{error:{code,message}, request_id}`; paths under `/api`):
- `POST /api/imports`: raw body (`Content-Type: application/octet-stream`) with header `X-Readnest-Filename: <percent-encoded name>`. TXT limit 32 MiB, refused while streaming with 413 `file_too_large`. Responses: 202 `{data:{import_id, book_id, state}}`; 200 `{data:{duplicate_of: <book_id>}}`; 507 `disk_full`.
- `GET /api/imports/:id` → `{data:{import_id, book_id, state, error_code}}`.
- `GET /api/books` → `{data:[{id, title, format, state, reading_status, content_hash, added_at, last_opened_at, progress:{text_offset, text_length}|null}]}`, ready books only, newest first. Bounded: default 30, maximum 100, with a cursor.
- `GET /api/books/:id` → the same fields plus `error_code`.
- `GET /api/books/:id/text` → `text/plain; charset=utf-8`, the normalised text. Before sending, the server checks the original's SHA-256 against `content_hash` (D-029) and fails with 409 `content_mismatch` if they differ. Opening also sets `last_opened_at`, and `reading_status` to `reading` if it was `to_read`.
- `GET /api/books/:id/progress` → `{data:{revision, locator, saved_at}}`, or `{data:{revision:0, locator:null}}` when nothing is saved.
- `PUT /api/books/:id/progress` with `Mutation<{reading_locator: TxtLocatorV1}>` → 200 `{data:{revision, saved_at}}`. A stale `expected_revision` gets 409 `revision_conflict` with `data:{current:{revision, locator, saved_at}}`. A replayed `operation_id` with the same body gets the stored response. A reused `operation_id` with a different body gets 409 `operation_id_reused`. An invalid locator gets 422 `invalid_locator`. Unspecified fields are never reset.
- `POST /__control/launch-link` (CLI only, see the gate) → `{data:{launch_link}}`.

Error codes for M-0001: `host_refused`, `origin_refused`, `session_expired`, `not_found`, `invalid_request`, `file_too_large`, `unsupported_format`, `not_utf8`, `binary_content`, `empty_file`, `processing_timeout`, `processing_failed`, `disk_full`, `content_mismatch`, `revision_conflict`, `operation_id_reused`, `invalid_locator`. Messages are safe: they carry no paths, file names or book text.

**Worker** (`web/worker/prepare.ts`, D-026): one process per job, started as
`node --permission --allow-fs-read=<web/worker/>,<staged original> --allow-fs-write=<work/job_id> --max-old-space-size=512 worker/prepare.ts <staged original> <work dir>`. The worker is self-contained: it imports nothing outside `web/worker/` and no package (D-026 permits `node_modules/` reads for M-0002's parsers, which will widen this list then). It runs
with an environment of `SystemRoot`, `PATH` and `NODE_OPTIONS=""` only, a 60 s wall clock (then killed, `processing_timeout`) and a 10 MB output cap. TXT preparation rejects an empty file (`empty_file`), a known binary signature (`%PDF`, `PK\x03\x04`, NUL bytes in the first 8 KiB) (`binary_content`) and invalid UTF-8 (`not_utf8`). It writes `manifest.json` (`{format:'txt', schema_version:1, normalisation:'txt-norm-v1', content_version, text_length, title_guess:null}`) and `text.txt` (the normalised text). It exits 0 on success, or 3 after writing `error.json` (`{code}`) on a rejection. The worker cannot open the network (accepted exception, D-026/D-031), the database or anything outside its write folder.

**UI states** (DESIGN.md tokens and layout):
- Library: an empty state with Import; a book list showing title, format and progress percentage; per-file import rows with state and a readable error.
- Reader: a toolbar with Back to library, the title and the save state.
- Session expired: a full-page explanation with the `npm run open` instruction.
- Runtime stopped: a fetch network error shows "Readnest isn't running. Start it with npm start," distinct from an offline message.

## Failure, retry, conflict, concurrency and recovery

- Import request: the file streams to `staging/<job_id>/original` with a running byte count and SHA-256. Over the limit, it aborts and deletes. Then fsync. In one transaction: check `content_hash` (duplicate → delete staging and return `duplicate_of`), insert the book (`validating`) and the job (`queued`, `reserved_bytes` = 2 × size + 1 MiB). Before staging, the free disk space (`fs.statfs`) must cover `reserved_bytes` plus 100 MiB of headroom, otherwise 507 `disk_full`.
- Job runner: in-process, one job at a time (bounded). `running` → spawn the worker → on success, validate the manifest, move the original and prepared output into `books/<id>/`, then in one transaction set the book `ready` and the job `succeeded`. On a rejection, timeout or crash: book `failed` with `error_code`, job `failed`, then delete the staging and work folders. A move or commit failure leaves the book not ready and cleans up.
- Startup reconcile, before serving: jobs `running` go back to `queued` with `attempts + 1`, and after 3 attempts become `failed` with `processing_failed`. Staging or work folders with no live job are deleted. `books/<id>` folders whose book is not `ready` are deleted.
- Progress: an update matches `book_id` and `expected_revision` inside `BEGIN IMMEDIATE`. If the revision changed, the client receives 409 with the current record, adopts its revision and re-saves its own position on top (D-029: the latest tab's position wins). The pending save is kept in the tab (`sessionStorage`) until acknowledged, retried with the same `operation_id`, and backs off 1, 2, 4… up to 30 s. A 401 keeps it pending and shows the `npm run open` guidance.
- Graceful stop (Ctrl+C): stop accepting requests, let the running job finish or kill it (it requeues at the next start), close the database, then remove `runtime.json` and `owner.lock`.

## Dependencies, alternatives and decision rationale

- Pinned by D-025: `next@16.4.6` (16.4.2 until D-025 changed on 17 November 2026), `react@19.2.9`, `react-dom@19.2.9`, `tailwindcss@4.3.3` with `@tailwindcss/postcss@4.3.3`, `typescript@5.9.3`, Node `>=24.11 <25`. Lint: `eslint` with `eslint-config-next@16.4.6`. M-0001 adds no other runtime dependency. fflate, xmldom, Readium and pdfjs-dist arrive with M-0002.
- Opening the browser uses `cmd /c start "" <url>` on Windows (no dependency).
- TXT is rendered in the app document as text nodes, not in the separate-origin frame. Text nodes cannot execute content, and D-029 names text nodes as the TXT renderer. The frame (`localhost:<port>`, read grants) arrives with EPUB/PDF in M-0002, and TXT may move into it then for one reader shell. This is a delegated reading of D-029 that the owner can reject at plan review.
- `npm run open` asks the running app through a control route rather than writing tokens into SQLite itself, so only the runtime holds the database (exclusive owner lock).
- Uploads are raw request bodies, one file each, rather than multipart, so no multipart parser is added and each file gets an independent outcome.

## Verification and acceptance evidence

- Acceptance tests (`tests/acceptance/`, `node --test`) are black-box. They start `node web/server.ts --no-open` from a production build with `READNEST_PORT=0` and a fresh temporary `READNEST_DATA_DIR`, read the two stdout lines, and drive HTTP with explicit Host, Origin and Cookie headers. Restart tests stop the process and start it again on the same folder.
- Unit and integration tests (`web/test/`, `npm --prefix web test`) cover the gate's decisions, path refusal, migrations, normalisation and locator validation, the operation and revision logic, the worker's rejections, and permission denials (the worker cannot write outside its folder or read the database).
- AC-001-6 is the owner's trial walk on Windows 10 in Chrome and Edge from a production build.
- No model behaviour affects the product.

## Risks, delegated assumptions and unresolved decisions

- Node 24's permission model does not deny network to the worker (accepted, D-026/D-031). Heap limits do not cap external buffers. TXT preparation streams nothing large outside the heap, and the 32 MiB cap bounds it.
- `fs.statfs` free space on Windows is checked once per import, so a concurrent write by another program can still fill the disk. Write failures (`ENOSPC`) are caught and handled as `disk_full`, with cleanup (required before: verify, T-0003).
- The default port `47110` is a delegated choice. Required before: none.
- The visual reference (D-032) is required before T-0005 (implement). This plan proposes it.
- Retry and cancel controls for imports (UPL-05/08) come with M-0002, when slow EPUB/PDF jobs make them meaningful. In M-0001 a failed TXT import is retried by importing the file again (the failed row is replaced). Required before: M-0002.

## Choices made while building M-0001 that this design did not state

Recorded at the milestone's acceptance. Each was written down in its task's pull request, and the owner's merge of that pull request accepted it. None of them changes a contract above. The one-line wording is a summary; the pull request has the reason.

Development packages (pull request #3, T-0001):
- Four development-only packages are used beyond the pins above: `@types/node@24.19.2`, `@types/react@19.2.18`, `@types/react-dom@19.2.7` and `eslint@9.39.5`. They are not part of the shipped runtime.

Runtime and gate (pull request #5, T-0002):
- A wrong or missing control secret on `POST /__control/launch-link` answers 403 with the new error code `control_refused`.
- Stand-in routes under `web/app/api/` let the gate be tested against `/api` addresses before the real routes exist (T-0003 and T-0004 replaced them).
- An `/api` address containing a `.` or `..` segment gets 400 `invalid_request`, because Next.js would otherwise redirect it.

Import, worker and library API (pull request #8, T-0003):
- A book row is created as `validating` after staging; `importing` is never stored; the book becomes `processing` when its job starts.
- The worker may not call fsync, so the job runner flushes the files before the `ready` commit.
- The worker's "10 MB output cap" is read as captured stdout plus stderr.
- The runner does not trust the worker: it re-checks the manifest, the text length and the normalisation.
- An interrupted job is retried up to 3 attempts and then fails; start-up also clears every `work/` folder.
- A file name not ending `.txt` gets 415 `unsupported_format`; an empty or BOM-only file is `empty_file`.
- Importing the same bytes again replaces a failed or cancelled book, so the old import id then answers 404.
- `GET /api/books` lists ready books only, with an opaque cursor and `limit` clamped at 100; `progress` is `null` until something is saved.
- The text route answers 404 for a book that is not ready and 409 `content_mismatch` if the stored file changed.
- Routes reach the runtime's services through a `globalThis` symbol, because Next.js bundles each route separately.

Progress (pull request #9, T-0004):
- A missing or not-ready book answers 404 on GET and PUT of progress.
- PUT needs `Content-Type: application/json` (otherwise 400 `invalid_request`) and a body of at most 16 KiB (otherwise 413 with the code `invalid_request`, since no code is defined for it).
- A locator with unknown fields, or a quote over 200 UTF-16 units, is `invalid_locator`; a missing `reading_locator` is 400 and a present but malformed one is 422.
- A new save replaces the whole stored position; saving does not change the book's reading status.
- A reused `operation_id` is `operation_id_reused` even for another book or an invalid position (the idempotency key takes precedence); a replay returns the stored answer even if the revision has since moved on.
- A conflict or a refused position writes nothing, so a client can retry.
- `operations` keeps the latest 10,000 rows.
- A failure inside a save (a disk error, a lock held over 5 seconds) answers with Next.js's default 500, not the JSON error shape.

Library and reader screens (pull request #10, T-0005):
- A paragraph is a run of non-blank lines; single line breaks collapse, which suits hard-wrapped files.
- The saved position is the first line under the toolbar; after a restore nothing is saved until the reader scrolls.
- The save state is in the toolbar; the progress bar and percentage are in a bottom bar; the failure reason and `Retry now` appear in a panel under the toolbar, and the label is always `Not saved — retrying`.
- Files over 32 MiB are refused in the page before sending, because a browser cannot read the server's 413 for such a body.
- The library has no search, filters, favourites, view toggle, drawer or theme select yet; dark follows the system setting.
- Dropping a file on the reader is blocked, so the browser does not leave the page.
- On a conflict (409) the tab adopts the server revision and saves its own position again under a new operation id (latest tab wins).
- A pending save found in the tab when a book opens is sent at once and its position restored.
- Tokens added in `web/src/styles/tokens.css`: canvas, on-cover, a serif font and six placeholder cover colour pairs.

Data folder safety, lock and refused uploads (pull request #15, T-0007, from the milestone review R-0001):
- Readnest marks its own database (a fourth migration). At start-up a data folder that holds anything and no Readnest library, or a database that is not Readnest's, is refused with "Readnest could not start:" and the folder's name; nothing in it is changed. A library made before the mark is recognised by the exact text of migrations 1 to 3.
- The storage folders (`staging/`, `work/`, `books/`) must not be links or junctions.
- The start-up clean-up removes only folders named with a lower-case UUID, never a whole folder's contents, and writes each removal to stderr.
- A lock whose process is running is taken over when that runtime's port does not answer the control route; a lock naming the process that reads it counts as stale. The messages name `owner.lock` and say when it is safe to delete.
- Closing the console (SIGHUP) stops Readnest as Ctrl+C does.
- The library page refuses a file whose name does not end `.txt` before sending it, for a drop and for the file picker.
- The server reads a refused upload (400, 415 or 507) up to the 32 MiB limit before it answers, so a browser can read the reason. A body past the limit is read on, and thrown away, for at most 32 MiB more or 10 s (`OVERRUN` in `imports.ts`, T-0021), so the answer goes out on a connection nothing more is written to; then it answers with `Connection: close`, and past either bound the rest is let go.
