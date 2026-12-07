# Design / feature readiness — DES-0004: library views, statuses, collections, metadata editing and book deletion

Status: Draft. It becomes Approved when the owner merges the M-0004 plan.
Governing requirements and acceptance IDs: LIB-01–06, UPL-05, UPL-06, UPL-09, LOC-03, LOC-05, LOC-07, D-025, D-029, D-031; DATABASE.md *Model*, *Concurrency and deletion*; API.md *Library*, *Collections*; SECURITY.md; DESIGN.md *Responsive layout*, *Screen composition*, *Components and behavior*, *Required journeys and screen states*; TESTING.md *Local persistence*, *Narrow widths*, *Performance*. Acceptance IDs AC-004-1 to AC-004-9.
Decision owner and approval evidence: Mohad009; approval is the merge of the plan pull request (owner-merge).
Supersedes / superseded by: extends DES-0001, DES-0002 and DES-0003, which stay in force for everything this record does not change. It changes DES-0001's invariant I3 (*Data*, below).

This record sets the contracts M-0004's tasks and acceptance tests share. Anything not fixed here is a delegated implementation detail inside the task's scope.

## Behaviour and examples

1. **Library navigation** (LIB-02, DESIGN.md *Screen composition*). The sidebar (a drawer below 1024 px) lists Continue Reading, All Books, Favorites, To Read, Reading, Finished and then Collections, each a view of the library. The selected view is in the address (`/?view=favorites`, `/?view=collection&id=…`) so Back and a reload keep it. All Books is the default. Continue Reading lists the books opened at least once whose status is not Finished, most recently opened first. All Books also shows at most 6 Continue Reading books in a row above the shelf when there are any.
2. **Grid and list** (LIB-01). A view toggle switches the shelf between the grid (2:3 covers, title, author, format, progress, as in M-0002) and a list. Each list row shows a small cover, title, author, format, status, progress and when it was last opened. At 360 px the list row wraps to two lines, with no horizontal scrolling. The choice, and the sort below, are saved to this PC as preferences (*Data*), so they survive a reload, a restart and cleared browser data.
3. **Search, filter and sort** (LIB-03). A labelled search field above the shelf matches the shown title and author (edited if edited, else the source values): case-insensitive and ignoring Arabic diacritics and tatweel, with DES-0003 *Behaviour* 6's normalisation. Filters for format (TXT, EPUB, PDF) and status combine with the view and the search. Sort by Title, Author (A–Z), Last opened or Date added (newest first); books never opened sort last under Last opened. Matching starts 250 ms after typing stops. No results shows "No books match" with the search text and Clear filters, which keeps the view and clears the search and filters.
4. **Reading status and Favorites** (LIB-02). Each book has one status, To Read, Reading or Finished, and a favourite mark. Both are set in the book's details and from the book's card or row menu. Opening a To Read book makes it Reading (D-029). Nothing makes a book Finished but the reader's own choice; reaching the last page does not.
5. **Collections** (LIB-04). New collection, in the sidebar, asks for a name (1–100 characters after trimming; unique, ignoring case). A collection can be renamed and deleted; deleting asks "Delete the collection "{name}"? Its books stay in your library." A book is added to or removed from collections in its details or its card menu, by a checklist of collections; a book can be in several. A collection view lists its books with the same search, filters, sort and toggle.
6. **Book details** (LIB-05). Each card and row has Details, and the reader's toolbar has Book details. Details shows the cover, title, author, format, size, language, date added, last opened, status, favourite, collections, and the format's capabilities (bookmarks in all formats; highlights, notes and search per M-0003's labels). Edit details changes the title (1–500 characters) and author (0–500); Use original details puts back the values from the file. The original file is never changed (UPL-06, UPL-09). Download original and Export notes are M-0005 (DES-0005, *Behaviour* 1 and 2); since M-0006 (T-0051, owner's decision of 5 December 2026) each card's and row's menu has them too, after Details, alongside the status, favourite and collection choices.
7. **Delete a book** (LIB-06). Delete book, at the end of Details in its own destructive area, asks: "Delete "{title}"? Its bookmarks, highlights, notes and reading position will be removed from this PC. Backups and copies you made are not changed." with Delete book and Cancel, Cancel focused first. Confirming removes the book from every view at once and returns to the library with a status message "Deleted "{title}"." There is no undo and no trash (LIB-06).
8. **An open reader when its book is deleted** (LIB-06, D-029). Every request for the book's content, position, bookmarks or highlights stops working at once. A reader tab that learns of it (*Interfaces*: the `readnest-library` channel, a 404 on its next request, or becoming visible) stops saving, drops any unsaved changes for that book and shows "This book was deleted from your library." with Back to library. Nothing it held is saved again.
9. **Cleanup** (LIB-06, D-025). After the book is hidden, the runtime removes its files and then its rows. While cleanup runs, the sidebar's storage line says "Removing 1 book…". If it fails, the line says "1 deleted book could not be fully removed from this PC." with Retry, and the runtime retries at the next start. A restart during cleanup resumes it.

## Business rules, permissions and security boundaries

- Every new route is behind the DES-0001 gate (Host, Origin for changes, session). No new frame message: the content frame learns nothing of collections, statuses or deletion; its grant simply stops serving (DES-0002 rule 4).
- Only a `ready` book can be edited, organised or deleted. A book with an import job that is not finished is removed with `DELETE /api/imports/:id` as before; `DELETE /api/books/:id` on it gets 409 `book_busy`.
- Titles, authors and collection names are plain text: no markup is interpreted, control characters (line breaks included) are refused with 422 `invalid_text`, and they are shown as text everywhere, including the details and the confirmation dialog.
- Deleting a book never deletes a backup, an export or a downloaded copy (LIB-06, SECURITY.md); the dialog says so.
- Deleting a collection never deletes or changes a book.

## Data ownership, lifecycle and invariants

Migration 7 (one migration, with the copy before it as DES-0001 sets):
- `books` gains `edited_author` (null until edited, ≤ 500), `favorite` (0 or 1, default 0) and `revision` (integer ≥ 0, default 0), the revision of the user-owned fields `edited_title`, `edited_author`, `reading_status` and `favorite`. Every change to one of them, including the To Read → Reading change on opening, adds 1.
- `collections`: `id`, `profile_id` (cascade), `name` (1–100), `name_key` (the name case-folded, NFC; unique per profile), `revision`, `created_at`, `updated_at`. At most 200 collections per profile; one more gets 422 `limit_reached`.
- `collection_books`: `collection_id` (cascade), `book_id` (cascade), `added_at`; primary key `(collection_id, book_id)`; index `(book_id)`.
- `deletion_records`: `book_id` (primary key), `profile_id`, `requested_at`, `state` (`pending`, `failed`), `attempts`, `error_code`, `updated_at`. No foreign key to `books`, since it must outlive the step that removes the row.
- `preferences` gains `library_view` (`grid`, `list`; default `grid`) and `library_sort` (`title`, `author`, `last_opened`, `added`; default `added`).
- The partial unique index on `(profile_id, content_hash)` excludes `deleting` as well as `failed` and `canceled`, so importing a deleted book's file again makes a new book even while the old one is being cleaned up.
- Search and sort keys for title and author (normalised as *Behaviour* 3, case-folded) are stored and indexed, or computed, as the implementer chooses, as long as the 1,000-book measure under *Verification* holds.

Deletion lifecycle: `ready` → (`DELETE`, one transaction) `deleting` with a `deletion_records` row `pending` → the cleanup removes `books/<id>/` and the book's prepared resources → (one transaction) the `books` row is deleted, which cascades to `reading_state`, `bookmarks` and `annotations` (tombstones too), `book_resources`, `collection_books` and `jobs`, and the `deletion_records` row is deleted. A failure leaves `deleting` with the record `failed`, its `error_code` and `attempts + 1`.

Invariants:
- I3 (changed from DES-0001). One `content_hash` maps to at most one book among those that are not `failed`, `canceled` or `deleting`.
- I21. Every route that reads or changes one book (`GET /api/books/:id`, its `text`, `cover`, `open`, `progress`, `direction`, `bookmarks`, `annotations`, `PATCH`, `DELETE`, and `PATCH`/`DELETE /api/bookmarks/:id` and `/api/annotations/:id` of its records), and every request under a read grant, answers as if the book did not exist once its state is `deleting` (404 `not_found`). The state change and the deletion record are one transaction (AC-004-4).
- I22. The library list, Continue Reading, every view and every collection count only `ready` books (AC-004-3, AC-004-4).
- I23. A change to a book's user-owned fields applies only on the revision it names (409 `revision_conflict` with the current book otherwise); a change to a collection likewise (AC-004-1, AC-004-2).
- I24. A deletion record exists for every `deleting` book, and start-up resumes every one before it reports ready; a `books/<id>/` folder is removed only for a book that is `deleting` or has no row (AC-004-4).
- I25. Source metadata (`source_title`, `source_author`) and the original file never change after import; edits live only in `edited_*` (UPL-06, DATABASE.md).

## Interfaces, shared contracts and important UI states

**API** (additions to DES-0001 to DES-0003; same envelope, gate, `Mutation<T>` and operation-id replay rules):
- `GET /api/books?view=&collection=&q=&format=&status=&sort=&cursor=&limit=` → `{data: BookSummary[], next_cursor}`. `view` is `all` (default), `continue`, `favorites`; `status` is `to_read`, `reading` or `finished`; `format` is `txt`, `epub` or `pdf`; `sort` is `title`, `author`, `last_opened` or `added` (default `added`). Unknown values get 422 `invalid_request`. `q` is at most 200 characters. The cursor is opaque and bound to the query; a cursor from another query gets 422 `invalid_cursor`. Default 30, maximum 100.
- `BookSummary` gains `author` (shown value or null), `favorite`, `revision` and `collection_ids`; `title` is the shown value. `BookDetail` adds `source_title`, `source_author`, `edited_title`, `edited_author`, `byte_size` and `language`.
- `PATCH /api/books/:id` with `Mutation<{title?, author?, reading_status?, favorite?}>`, at least one; `title: null` or `author: null` puts back the source value → 200 `{data: BookDetail}`; 409 `revision_conflict` with `data.current`; 422 `invalid_text`; 404 `not_found` for a book that is not `ready`.
- `DELETE /api/books/:id` with `{operation_id}` → 202 `{data: {id, state: 'deleting'}}`; a replay gets the same answer; 409 `book_busy`; 404 `not_found`.
- `GET /api/deletions` → `{data: [{book_id, title, state, error_code, attempts}]}`, pending and failed only. `POST /api/deletions/:book_id/retry` with `{operation_id}` → 202, for a `failed` one.
- `GET /api/collections` → `{data: [{id, name, revision, book_count}]}` by name. `POST /api/collections` with `{operation_id, name}` → 201; 409 `name_taken`; 422 `limit_reached`. `PATCH /api/collections/:id` with `Mutation<{name}>` → 200; `DELETE /api/collections/:id` with `Mutation<{}>` → 200 `{data: {id}}`; 409 `revision_conflict`.
- `PUT /api/collections/:id/books/:book_id` and `DELETE /api/collections/:id/books/:book_id`, each with `{operation_id}` → 200 `{data: {collection_id, book_id, member}}`; both idempotent (adding a member again or removing a non-member succeeds and changes nothing).
- Preferences (`GET/PUT /api/preferences`, DES-0002) carry `library_view` and `library_sort` with their existing revision rule.
- New error codes: `book_busy`, `name_taken`, `invalid_text`, `invalid_cursor`, `cleanup_failed`. Messages stay safe.

**Library channel**: a `BroadcastChannel` named `readnest-library` on the app origin carries `{book_id, change: 'deleted' | 'updated'}` and nothing else. The tab that deletes or edits a book posts it; reader tabs of that book react as in *Behaviour* 8, library tabs reload their list. A reader tab also checks `GET /api/books/:id` when it becomes visible.

**UI states**: the shelf keeps M-0001's loading skeleton, empty library ("Your library is empty" with Add Books), error with Retry, and adds no-results with Clear filters, an empty view ("No favourites yet.", "No books in this collection yet."), and the deleted-book state of the reader. Every change shows the DES-0001 save states (Saving…, Saved to this PC, Needs attention with Retry). The New collection, Rename, Delete collection, Edit details and Delete book dialogs trap focus, close on Escape and return focus to the control that opened them (DESIGN.md).

## Failure, retry, conflict, concurrency and recovery

- A change that fails or gets no answer keeps its request with the same `operation_id` and shows Needs attention with Retry; a retry replays it safely (DES-0001).
- A 409 `revision_conflict` on a status or favourite change is resolved without asking: the tab adopts the current book and sends its change again on the current revision, since it is the reader's latest intent (as reading positions, D-029). On a title or author change, the dialog shows both versions with when each was made ("Changed in another tab at 14:02", "Your version in this tab, not saved") and Keep this tab's version or Keep the other version (DESIGN.md *Conflicts*). On a collection rename, the same dialog.
- A delete that gets no answer is retried with the same `operation_id`; the book stays hidden in the tab meanwhile. The runtime's answer is authoritative.
- Cleanup removes files first and the rows last, so an interruption at any point leaves a `deleting` book with its record, which start-up resumes. A file that cannot be removed (locked by another program) makes the record `failed` with `cleanup_failed`; the book stays hidden; Retry and the next start try again.
- A delete that races an open in another tab: the open either gets its grant before the transaction and loses it at the next request, or gets 404. Neither revives the book.
- A delete that races an edit: the edit gets 404, which the tab shows as the deleted-book state.

## Dependencies, alternatives and decision rationale

- No new dependency.
- Deletion is hide-then-clean, as DATABASE.md *Concurrency and deletion* and D-025 set, rather than an immediate removal: the transaction that hides the book is what revokes access, and the slow, failure-prone file removal happens outside it and can resume.
- Status and favourite conflicts are not asked about, because they are one-click states the reader can see and set again; title, author and collection names are text the reader typed, so DESIGN.md's rule for both versions applies.
- Book details is a view, not a modal, so that it is reachable from the reader and has a Back. Its route is a delegated detail.
- Download original, Export notes (LIB-05, DATA-04, ANN-05) and deletion inside a full restore (DATA-06) are M-0005, as the profile's *Delivery* forecasts. Tags and bulk actions are LIB-07 (Next).

## Verification and acceptance evidence

- HTTP acceptance tests (`tests/acceptance/`, `node --test`): AC-004-1 to AC-004-4, including a cleanup interrupted by stopping the runtime and a file held open during cleanup (Windows sharing violation) to produce `cleanup_failed`.
- Browser journeys (`playwright-core`, D-033): AC-004-5 to AC-004-7, in Chrome and Edge, at 1280 px and at 360 px, against a production build, on `windows-latest` in CI.
- Unit and integration tests (`web/test/`): migration 7 on a copy of an M-0003 database, the changed index I3, each route's replay, query parsing and cursors per sort, search normalisation of titles and authors, the cascade on cleanup, and start-up resumption.
- Performance (TESTING.md *Performance*, "Library useful view"): a unit-level measure with 1,000 seeded books runs each sort with and without a search and a filter and reports p95 below 3 seconds on `windows-latest`; the query plans use the indexes. Reported in the task's evidence; P-009 sets the final targets before M-0005.
- AC-004-8 is inspected on T-0021's and T-0022's pull requests; AC-004-9 is the owner's trial walk.
- No model behaviour affects the product.

## Risks, delegated assumptions and unresolved decisions

- Windows file locking: a file under `books/<id>/` held open (by a read in progress or by another program) cannot be deleted. The runtime closes its own handles before cleanup; any other lock is the `cleanup_failed` path. Required before: implement (T-0026).
- The book's in-memory read grants are dropped at the delete as well as refused by the state check, so a grant does not keep the LRU slot. Required before: implement (T-0026).
- Limits: 200 collections, names up to 100 characters, titles and authors up to 500, 6 Continue Reading books above the shelf, a 250 ms search delay. Delegated values; the owner can change them at plan review. Required before: none.
- Whether the status and favourite controls also appear on the card itself rather than only in its menu is a delegated layout detail, checked in the trial walk. Required before: accept.
