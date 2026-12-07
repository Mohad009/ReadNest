# Imports and library

Priority: **MVP** gates the Windows local release; **Next/Later** follows it. Keep IDs stable. See [Product](../PRODUCT.md) and [local requirements](LOCAL.md). The file keeps its old name so links and IDs stay stable.

## A. Accounts and sessions — parked

ACC-01–ACC-05 described hosted cloud accounts. They are parked in [future/CLOUD.md](../future/CLOUD.md) (D-031) and gate nothing. The local edition uses one protected profile under LOC-02/04 with no sign-up.

## B. File import and processing

Local file import uses disk staging and bounded isolated jobs. LOC-07 governs local disk/parser budgets.

- **UPL-01 — MVP:** Import through a file picker and desktop drag-and-drop. Multi-file import shows independent progress and errors per file.
- **UPL-02 — Parked:** Hosted beta size/account limits; see [future/CLOUD.md](../future/CLOUD.md). The local edition shows its tested parser limits (LOC-07) before import.
- **UPL-03 — MVP:** Reserve disk and job budget transactionally across concurrent imports and retries, including permitted derived-resource growth before writes. If the budget cannot be reserved, fail before ready publication, clean staging and release the reservation; never remove existing books/notes. On success release unused reservations. (The cloud charging contract is parked in future/CLOUD.md.)
- **UPL-04 — MVP:** Validate file signature and structure, not only filename/MIME declarations. Stage imports in private staging before processing.
- **UPL-05 — MVP:** Use explicit states: importing, validating, processing, ready, failed, canceled, and deleting. Show retry or cancel where valid. A file is not “ready” until its reader manifest is usable.
- **UPL-06 — MVP:** Extract title, author, cover, language, and table of contents where available. Supply filename-derived titles and generated placeholder covers when metadata is missing. Let the user edit descriptive metadata without altering the original book.
- **UPL-07 — MVP:** Detect identical content by hash within the library and offer to open the existing item.
- **UPL-08 — MVP:** Retry safe processing operations without creating duplicate books. Preserve error codes for diagnostics and readable recovery guidance for users.
- **UPL-09 — MVP:** Keep immutable source file identity and a content version/hash so annotations remain attached to the correct edition. Importing a different edition creates a separate book in MVP.

Acceptance: a valid mixed batch produces independent outcomes. Interrupt/retry/cancel, concurrent reservations, generated-resource growth beyond the budget, and local disk exhaustion must never publish partial books, leak files, strand reservations or lose existing data.

## C. Personal library

- **LIB-01 — MVP:** Display a responsive bookshelf in grid and list views, with covers, title, author, format, and progress.
- **LIB-02 — MVP:** Provide Continue Reading, All Books, Favorites, To Read, Reading, Finished, and Collections. Reading status is user-editable; reaching the final page does not silently mark a book finished.
- **LIB-03 — MVP:** Search title/author and filter by format, status, and collection. Sort by title, author, last opened, and date added. Full-library content search is later scope.
- **LIB-04 — MVP:** Create, rename, and delete collections; a book can belong to several. Deleting a collection does not delete books.
- **LIB-05 — MVP:** Provide book details, metadata editing, original download, export notes, and delete actions.
- **LIB-06 — MVP:** Confirm book deletion with a clear statement that annotations and progress will also be removed. No trash/undelete UI in MVP. Hide the item and revoke further resource access immediately, including in an open reader. Cleanup runs while the runtime is active and resumes on next start after interruption; show pending/failed cleanup honestly. Existing user-made backups and previously downloaded files require separate user deletion; restoring a backup is governed by DATA-06.
- **LIB-07 — Next:** Add tags, bulk collection changes, and bulk export/delete with explicit selection counts.

Acceptance: collections, edited metadata and statuses persist after reload/restart. Browser-cache clearing must not erase the PC library.

Related: [Product](../PRODUCT.md), [formats](../FORMATS.md), [design](../design/DESIGN.md), [testing](../TESTING.md).
