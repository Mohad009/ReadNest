# Design / feature readiness — DES-0003: bookmarks, highlights and notes, in-book search, footnotes and links

Status: Draft. It becomes Approved when the owner merges the M-0003 plan.
Governing requirements and acceptance IDs: ANN-01–04, READ-06, READ-08, READ-09, LOC-03, LOC-05, LOC-07, D-029, D-031; FORMATS.md; SECURITY.md *Content isolation*; DATABASE.md *Concurrency and deletion*; API.md; DESIGN.md *Reader* and *Components and behavior*; TESTING.md *Tabs*. Acceptance IDs AC-003-1 to AC-003-9.
Decision owner and approval evidence: Mohad009; approval is the merge of the plan pull request (owner-merge).
Supersedes / superseded by: extends DES-0001 and DES-0002, which stay in force for everything this record does not change.

This record sets the contracts M-0003's tasks and acceptance tests share. Anything not fixed here is a delegated implementation detail inside the task's scope.

## Behaviour and examples

1. **Bookmarks** (ANN-01), in every format. The reader toolbar has Bookmark this place and a Bookmarks panel (DESIGN.md *Reader*: a 300 px side panel at 1024 px and wider, a sheet below that). Adding saves the current reading locator with a label: the chapter title (EPUB), `Page 7` (PDF), or the first words at the position (TXT), at most 200 characters. The panel lists the book's bookmarks in reading order with their labels and when they were made. Each entry offers Go to, Rename and Delete. Go to moves the reader there, and the reading position then saves as usual. Delete asks for no confirmation; it shows Undo for 8 seconds, which recreates the bookmark.
2. **Highlights** (ANN-02), in EPUB and TXT. Selecting text in the reader shows a small bar near the bottom of the reader: Yellow, Green, Blue (DESIGN.md *Reading themes*), Add note and Cancel. Choosing a colour saves a highlight. Add note saves a yellow highlight and opens its note editor. Cancel, Escape, or a click elsewhere clears the selection and saves nothing. A highlight is drawn behind its passage in its colour; in the dark reading theme the highlighted passage takes `#1D2922` text so it stays readable (DESIGN.md). Activating a highlight, by click or by Enter on it in the Notes panel, offers Change colour, Edit note and Delete. PDF has no highlights in this milestone (ANN-06 is Next): its reader shows no highlight bar, and the Notes panel says "Highlights and notes are not available for PDF books yet."
3. **Notes** (ANN-02). A note is plain text up to 10,000 characters, attached to one highlight. It is edited in a text area and saved by Save; Cancel discards the edit. A note never renders as markup.
4. **Notes panel** (ANN-03). It lists the book's highlights in reading order, each with its colour, the quoted passage (at most 300 characters shown) and the note. A search field filters the list by quoted text and note text as you type: case-insensitive, with the same matching as in-book search (*Behaviour* 6). Selecting an entry moves the reader to its passage and briefly outlines it. An entry whose passage cannot be found in the book (*Data*: re-anchoring) is shown with "Passage not found" and is never drawn on other text. It can still be read, edited and deleted.
5. **Re-anchoring** (ANN-04 and READ-03's acceptance). A highlight stays on the same passage after a font change, a page-width change, a resize, a reload and a restart, because it is stored by text position and quote, never by screen position.
6. **In-book search** (READ-06). The toolbar's Search opens a search field (DESIGN.md *Components*: label, clear button, loading indicator, no-results explanation, retry for failures). Searching shows the match count (`12 matches`, or `1,000+ matches` past 1,000), a result list with each match in a short context (at most 60 characters on each side), the chapter title or page number, and Previous and Next. Choosing a result, or Previous and Next, moves the reader to the match and marks it until the search closes. Matching ignores case, treats runs of white space as one space, uses Unicode NFC, and ignores Arabic diacritics (U+064B–U+065F, U+0670) and tatweel (U+0640) in both the text and the query, so `كتاب` finds `كِتَاب`. A query is 1 to 200 characters after trimming. TXT, EPUB and a PDF with a text layer can be searched; an image-only PDF shows "This PDF has no searchable text." in place of the field (FORMATS.md). A search runs in steps that yield to the page, so scrolling and the other controls keep working while it runs. Typing a new query or closing the field cancels the running search.
7. **Footnotes** (READ-09). In an EPUB, activating a link marked as a note reference (`epub:type="noteref"` or `role="doc-noteref"`) whose target is in the same publication shows the note's text in a dialog in the app, with Close. The reader does not move and saves no new position. Notes that publications hide (`epub:type` `footnote`, `endnote` or `rearnote`, or `role` `doc-footnote` or `doc-endnote`, inside an `aside`) stay hidden in the text, as Readium shows them.
8. **Internal links** (READ-09). Activating any other link to a place in the same publication moves the reader there, and the toolbar shows Back to where you were for this open of the book. Back returns to the position before the link; the stack holds up to 20 places. The new position saves as usual, because it is where the reader now reads. Links to another site keep DES-0002 rule 7: the app asks before opening them in a new tab.
9. **Two tabs** (LOC-05, D-031, DESIGN.md *Conflicts*). Reading positions keep DES-0002: the latest tab wins and nobody is asked. Bookmarks and notes change only with the revision the tab last saw. A tab that saves on an old revision gets the current version back and shows a conflict dialog with both versions, each saying when and where it was made ("Changed in another tab at 14:02", "Your version in this tab, not saved"), with Keep this tab's version, Keep the other version and, for a note, Keep both. Keep both saves this tab's note as a new highlight on the same passage. The tab keeps its unsaved text in `sessionStorage` until the reader chooses, so a reload of that tab does not lose it. A tab that edits a bookmark or highlight that another tab deleted is told "This was deleted in another tab"; it offers Save as new for a note (the text is kept) and Dismiss, and never revives the deleted record (TESTING.md *Tabs*). A reader tab reloads the book's bookmarks and highlights when it becomes visible and when another app tab of the same book saves a change: a `BroadcastChannel` named `readnest-annotations` on the app origin carries `{book_id}` and nothing else.
10. **Keyboard, narrow widths, direction** (READ-08, READ-07). Every new control is a named button or field in the app document, reachable by Tab with the visible focus ring; the dialogs trap focus, close on Escape and return focus to the control that opened them. A selection made by keyboard (Shift with the arrow keys, in the frame or the TXT canvas) shows the same highlight bar, which can then be reached by Tab. At 360 px the panels open as sheets and the toolbar keeps every tool reachable (P-013). Highlights, search marks and footnotes work in Arabic right-to-left text and in mixed-direction text.

## Business rules, permissions and security boundaries

- Every new route is on the app host behind the DES-0001 gate (Host, session, and Origin for state-changing requests). The content host serves nothing new beyond `/r/<grant>/` (DES-0002, I10).
- Notes, bookmark labels and quotes are stored as plain text and rendered as text nodes, never as HTML, in the app and in the frame. Server checks: every text field is a string in Unicode NFC after the server normalises it, without NUL or other C0 controls except tab and line feed, within its length limit.
- Locators are checked by the server against the book (DES-0002, I12, extended by I14 below). The server never stores a client's markup, selector or CSS.
- **Frame messages** (DES-0002 rule 7 holds: fixed type lists, origin and source checked, strict reading in `frame-protocol.ts`). New frame-to-app types: `selection` (an EPUB range and its quote, or `null` when the selection is cleared), `highlight-activated` (an id the app sent), `footnote` (the note's plain text, at most 4,000 characters, which the app shows as text), `internal-link` (the place the reader left, as a `FrameStart`), `search-progress` and `search-done` (the match count, whether it is capped, and results, each with a `FrameStart`-like place, the match and its context as plain text of at most 60 characters on each side, and a label of at most 200 characters; at most 1,000 results are sent). New app-to-frame types: `decorations` (the book's highlights to draw: id, range, colour; no note text), `go-range` (a range to show and outline), `search` (an id and the query), `search-cancel`, `search-mark` (which result to mark), `clear-selection`. Text from the frame is untrusted: it is length-checked and only ever inserted as text.
- Nothing the app sends the frame carries a session, a token, a path, a note or a bookmark label (DES-0002 rule 8). A search query and a highlight's range do travel to the frame: the query is what the reader typed into the search field for that book, and a range is a position.
- The `BroadcastChannel` message carries only a book id. A tab that receives one reloads from the API; it never trusts the message's content.

## Data ownership, lifecycle and invariants

Schema (one migration, after the five of M-0001 and M-0002):
- `bookmarks`: `id` (internal, from the client's operation id as D-029 says), `book_id` (cascade on book removal), `locator` (JSON, a `ReadingLocator`), `label` (≤ 200), `sort_key` (*below*), `revision`, `created_at`, `updated_at`, `updated_in` (the tab id of the last change, ≤ 64), `deleted_at` (null, or the time it was deleted).
- `annotations`: `id`, `book_id` (cascade), `kind` (`highlight`), `range` (JSON, a `TextRange`), `color` (`yellow`, `green`, `blue`), `note` (≤ 10,000, empty when none), `sort_key`, `revision`, `created_at`, `updated_at`, `updated_in`, `deleted_at`.
- Indexes: `(book_id, deleted_at, sort_key)` on both. At most 5,000 live bookmarks and 5,000 live highlights per book; one more gets 422 `limit_reached`.
- A deleted record stays as a tombstone with `deleted_at` and its last revision, so a stale tab's edit or a replayed operation is recognised. Tombstones older than 30 days are removed at start-up. Book deletion (M-0004) removes them with the book (cascade).
- `sort_key` orders by position in the book: for TXT the start offset; for EPUB the reading-order index and then the start offset (or the progression of a bookmark); for PDF the page and then `offset_y`. It is computed by the server from the validated locator.

Ranges (shared, `contracts.ts`):
```ts
type TextQuote = { exact: string; prefix: string; suffix: string }; // exact 1–4,000 chars; prefix and suffix 0–64 each
type TxtRangeV1 = {
  format: 'txt'; schema_version: 1; content_version: string;
  range: { start: number; end: number };        // txt-norm-v1 offsets, 0 ≤ start < end ≤ text_length, end − start ≤ 4,000
  quote: TextQuote;
};
type EpubRangeV1 = {
  format: 'epub'; schema_version: 1; content_version: string;
  href: string;                                 // in the reading order, as publication.json writes it
  progression: number;                          // 0..1 within the resource, where the range starts: for Go to
  range: { start: number; end: number };        // offsets into the resource's text (below), end − start ≤ 4,000
  quote: TextQuote;
};
type TextRange = TxtRangeV1 | EpubRangeV1;
```
An EPUB resource's text is the `textContent` of its prepared `body`, in document order, as the frame's DOM reads it, offsets in UTF-16 code units. The prepared files of a book never change (DES-0002), so offsets into them are stable for that `content_version`.

Re-anchoring, in the reader, in this order: (1) the text at `range` equals `quote.exact`: draw it there; (2) otherwise find `quote.exact` in the same TXT text or EPUB resource, choosing the occurrence whose surrounding text best matches `prefix` and `suffix`, and only an occurrence where at least one of `prefix` and `suffix` matches exactly when both are given: draw it there for this open; (3) otherwise mark it unresolved (*Behaviour* 4). The stored range is not rewritten by the reader.

Invariants, each with the acceptance ID whose automated test tries to break it:
- I14. A stored bookmark's locator and a stored highlight's range match their book's format and content hash; an EPUB `href` is in the reading order; a PDF page is within the page count; TXT offsets are within the text, and a TXT highlight's `quote.exact` equals the book's text between its offsets (AC-003-1, AC-003-2).
- I15. A bookmark or highlight change is acknowledged with its new revision only after a durable commit; after a restart the list returns the same records (AC-003-1, AC-003-2).
- I16. An update or delete applies only to the revision the request names; otherwise the record is unchanged and the answer is 409 with the current record (AC-003-3).
- I17. No request revives a deleted bookmark or highlight: an update or delete of one gets 409 `record_deleted`, and a replayed create returns the original answer without a second record (AC-003-3).
- I18. A PDF book has no highlights (AC-003-2).
- I19. A highlight is drawn only where re-anchoring step 1 or 2 found its quote; otherwise it is listed as not found and drawn nowhere (AC-003-5).
- I20. Opening a footnote, searching, and showing a search result save no position by themselves; following an internal link saves the new position (AC-003-6, AC-003-7).

## Interfaces, shared contracts and important UI states

**API** (additions to DES-0001 and DES-0002; same envelope, gate, `Mutation<T>` and operation-id replay rules):
- `GET /api/books/:id/bookmarks?cursor=&limit=` → `{data: Bookmark[], meta:{next_cursor}}` in `sort_key` order, live records only, `limit` 1–100 (default 100). `Bookmark = {id, locator, label, revision, created_at, updated_at, updated_in}`.
- `POST /api/books/:id/bookmarks` with `{operation_id, tab_id, locator, label}` → 201 `{data: Bookmark}`; the bookmark's `id` is derived from `operation_id`, so a replay returns the same record with 200.
- `PATCH /api/bookmarks/:id` with `Mutation<{tab_id, label}>` → 200 `{data: Bookmark}`; 409 `revision_conflict` with `data.current`; 409 `record_deleted` with `data.current` the tombstone (`{id, deleted_at, revision}`).
- `DELETE /api/bookmarks/:id` with `{operation_id, expected_revision, tab_id}` in the body → 200 `{data:{id, revision, deleted_at}}`; the same 409s.
- `GET /api/books/:id/annotations?cursor=&limit=`, `POST /api/books/:id/annotations` with `{operation_id, tab_id, range, color, note}`, `PATCH /api/annotations/:id` with `Mutation<{tab_id, color?, note?}>` (at least one of the two), `DELETE /api/annotations/:id`: as for bookmarks. `Annotation = {id, kind:'highlight', range, color, note, revision, created_at, updated_at, updated_in}`. A highlight on a PDF book gets 422 `unsupported_annotation`.
- `tab_id` is 8–64 characters of `[A-Za-z0-9_-]`, made by the reader page once per tab and kept in `sessionStorage`; it tells "this tab" from "another tab" and is not a credential.
- `POST /api/books/:id/open` adds `search` and `highlights` to `capabilities` where the adapter supports them (`search`: TXT, EPUB, PDF with text; `highlights`: TXT and EPUB). TXT's reader learns its capabilities the same way from `GET /api/books/:id`.
- New error codes: `record_deleted`, `unsupported_annotation`, `limit_reached`. Messages stay safe.

**Reader adapters** (`web/src/features/reader/adapters/types.ts`) gain: `search(query, onProgress)` with cancel, `showSearchResult(index)`, `setDecorations(highlights)`, `goToRange(range)`, and events `selection`, `highlightActivated`, `footnote`, `internalLink`. The EPUB adapter uses Readium Navigator 2.10.0's own `textSelected` listener and `applyDecorations` (from `@readium/decorator@1.2.0`, which the navigator already pins) where they serve, and its own DOM range code where they do not. TXT implements the same contract in the app document.

**UI states**: the Bookmarks and Notes panels have loading, empty ("No bookmarks yet." / "No highlights yet. Select text to highlight it."), error with Retry, and the PDF notice. Every change shows the DES-0001 save states for that record (Saving…, Saved to this PC, Needs attention with Retry). Search has idle, running with its count so far, done, no results ("No matches for …"), canceled and failed with Retry. The conflict and deleted dialogs are described in *Behaviour* 9.

## Failure, retry, conflict, concurrency and recovery

- A create, update or delete that fails or gets no answer keeps its request, with the same `operation_id`, in `sessionStorage` and in the panel as Needs attention with Retry; a retry replays it and the server's operation record makes the replay safe (DES-0001). Nothing shows Saved to this PC before the acknowledgement (LOC-07).
- A 409 `revision_conflict` opens the conflict dialog (*Behaviour* 9). Keep this tab's version sends the change again on the current revision with a new `operation_id`. Keep the other version drops this tab's change. Keep both creates a new highlight with this tab's note and the same range.
- A 409 `record_deleted` opens the deleted dialog (*Behaviour* 9).
- A search that throws (a resource fails to load, a PDF page fails to give its text) ends as failed with Retry; the results found before stay listed. A grant that stops working during a search follows DES-0002 *Failure*.
- A footnote whose target cannot be found or is empty is followed as an internal link instead.
- An unresolved highlight is a display state only: nothing is changed on the server.

## Dependencies, alternatives and decision rationale

- No new dependency. Highlights in EPUB use Readium Navigator 2.10.0 and `@readium/decorator@1.2.0`, already pinned (DES-0002). Search uses the browser's own text APIs and PDF.js 6.4.299's `getTextContent`.
- Search runs in the reader, not in the runtime. The EPUB text is in the frame and the PDF text layer in PDF.js; a server-side index would need extracted text stored per book, a migration of prepared books and an index format, with no gain for one reader on one PC. It also keeps D-029's rule that the app document never parses publication markup.
- The highlight bar sits at the bottom of the reader rather than next to the selection, because the app cannot place UI inside the cross-origin frame (DES-0002 rule 7), and a bar the app owns is reachable by keyboard and by a screen reader.
- Keep both versions applies to notes as D-031 says. For a bookmark label there is no third choice, since a second bookmark with the other label at the same place is what Keep both would make, and the reader can add it.
- Annotation export (ANN-05) and including bookmarks and highlights in backups (DATA-01, DATA-06) are M-0005.

## Verification and acceptance evidence

- Fixtures (D-034): the corpus generator gains what the scenarios need that it does not yet have: an EPUB with an internal link to another chapter and a `role="doc-noteref"` footnote, and an Arabic passage with diacritics in the Arabic EPUB and TXT. The byte-for-byte regeneration test still holds.
- HTTP acceptance tests (`tests/acceptance/`, `node --test`): AC-003-1 to AC-003-3.
- Browser journeys (`playwright-core`, D-033): AC-003-4 to AC-003-8, in Chrome and Edge, at 1280 px and at 360 px, against a production build, on `windows-latest` in CI.
- Unit and integration tests (`web/test/`): range and quote validation, sort keys, tombstones and their clean-up, operation replay for each route, the new frame messages read strictly, search normalisation (case, white space, NFC, Arabic diacritics and tatweel) and its mapping back to the original offsets, and re-anchoring steps 1 to 3.
- AC-003-9 is the owner's trial walk.
- No model behaviour affects the product.

## Risks, delegated assumptions and unresolved decisions

- Readium Navigator 2.10.0's `textSelected` and `applyDecorations` in scroll mode inside the cross-origin frame: checked against the installed package in T-0018 before the EPUB highlights are built. A gap is handled with DOM ranges and an overlay in the frame's own document; if neither works, it is a stop condition (milestone *Stop conditions*). Required before: implement (T-0018).
- Whether Readium 2.10.0 hands same-publication links to `handleLocator` or follows them itself decides where T-0020 intercepts them. Required before: implement (T-0020).
- PDF internal links (link annotations) and PDF text highlights are not in this milestone: PDF.js's annotation layer is not rendered, so a PDF's own links do nothing, as in M-0002. The PDF outline still navigates. Required before: none (ANN-06 and a later milestone).
- The limits (5,000 bookmarks and highlights per book, 10,000-character notes, 4,000-character highlights, 1,000 search results, 30-day tombstones, 20 Back places) are delegated values; the owner can change them at plan review. Required before: none.
