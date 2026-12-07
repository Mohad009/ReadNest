# Design / feature readiness — DES-0002: EPUB and PDF in the isolated content frame

Status: Draft. It becomes Approved when the owner merges the M-0002 plan.
Governing requirements and acceptance IDs: UPL-01, UPL-03–09, LOC-05, LOC-07, READ-01–05, READ-07, READ-08, READ-10, ANN-04 (positions only), D-025, D-026, D-029, D-031, D-033, D-034; FORMATS.md; SECURITY.md *Content isolation* and *Local runtime boundary*; DESIGN.md *Reader*. Acceptance IDs AC-002-1 to AC-002-9.
Decision owner and approval evidence: Mohad009; approval is the merge of the plan pull request (owner-merge).
Supersedes / superseded by: extends DES-0001, which stays in force for everything this record does not change.

This record turns D-029 into the contracts M-0002's tasks and acceptance tests share. Anything not fixed here is a delegated implementation detail inside the task's scope.

## Behaviour and examples

1. **Import.** The library's Import button and drag-and-drop accept `.epub` and `.pdf` as well as `.txt`, still one request per file (UPL-01). The page shows the limits before import (LOC-07): EPUB and PDF up to 100 MiB, TXT up to 32 MiB. A valid EPUB becomes a ready book titled from its package metadata (`dc:title`, first `dc:creator` as author, `dc:language`), falling back to the file-name title of DES-0001. Its cover image is shown if the package declares one; otherwise the generated placeholder cover stays. A PDF takes its title and author from the document information, or the file name, and always uses the placeholder cover in this milestone.
2. **Cancel and retry** (UPL-05, UPL-08). While an import is queued or processing, its row shows Cancel. Cancel stops the job (the worker is killed if it runs), the book becomes `canceled`, and staging and work folders are removed. A failed import whose failure is not a rejection of the file (`processing_timeout`, `processing_failed`, `disk_full`) keeps its staged original and shows Retry and Discard. Retry requeues the same job with the same book id; Discard removes the kept original and makes the import `canceled`. A rejected file (`drm_protected`, `encrypted_pdf`, `invalid_archive` and the others below) shows its reason and no Retry, since the same bytes fail again.
3. **Opening a book** (EPUB or PDF) asks the app for a read grant and shows the reader page. The book's content renders inside one iframe whose document comes from the content origin `http://localhost:<port>`, never from the app origin `http://127.0.0.1:<port>`. The app's toolbar, panels and save state stay in the app document. TXT keeps rendering as text nodes in the app document (DES-0001) and gets the same appearance controls.
4. **EPUB reading** (READ-01–04, READ-07): Readium Navigator 2.10.0 in scroll mode, inside the frame. A contents panel lists the publication's navigation (EPUB 3 nav or EPUB 2 NCX) and jumps to an entry; next and previous chapter controls move through the reading order; a bottom bar shows overall progress. Reading direction follows the package (`page-progression-direction`, `xml:lang`/`dir` of the content), with a per-book override of Book, Left to right or Right to left.
5. **PDF reading** (READ-05): PDF.js 6.4.299 inside the frame, pages stacked in a scrolling viewer, rendered lazily (at most 8 pages kept rendered) with a text layer when the page has text. Controls: zoom (50–400 %), fit width, fit page, page number entry (`Page 3 of 12`), and the outline when the document has one. An image-only PDF opens and scrolls; its text layer is absent and the reader says "This PDF has no selectable text."
6. **Appearance** (READ-03, DESIGN.md *Reader*): an Appearance panel with page colour (Follow app, Light, Sepia, Dark), text size (16–36 px, default 22), font (Original, Serif, Sans), line spacing (1.3–2.0, default 1.65) and page width (Narrow, Comfortable, Wide). These apply to EPUB and TXT. The PDF reader offers zoom and fit instead and hides the text controls (READ-05, honest capabilities); PDF pages keep their own colours (DESIGN.md). A change keeps the reader at the same passage, never at a page number from the previous layout.
7. **Resume** (READ-10): the reader saves its position as in DES-0001 (at most every 5 seconds when changed, on `visibilitychange` hidden and on `pagehide`), with the same save states. Reopening the book, after a restart too, returns to the saved passage. Opening an unread book marks it Reading (D-029).
8. **Keyboard and narrow widths** (READ-08): every reader control is a named button or field in the app document, reachable by Tab with the visible focus ring. Arrow keys, Page Up/Down and Space scroll the content while focus is in the frame or on the reader canvas. At 360 px the toolbar keeps the title and every tool (DESIGN.md P-013), and nothing scrolls horizontally except a wide table or a zoomed PDF page inside the frame.

## Business rules, permissions and security boundaries

**Two hosts on one port** (`web/server.ts`, extending DES-0001 *Gate*):
1. Host `127.0.0.1:<port>` is the app, unchanged: Host, Origin and session as in DES-0001. It never serves `/r/…`.
2. Host `localhost:<port>` is the content origin. It serves only `GET`/`HEAD` under `/r/<grant>/…` and the frame's static build assets (below); everything else, including `/api/*`, pages, `/launch/*` and `/__control/*`, gets 403 `host_refused`. It reads no cookie and sets none. The session cookie is host-only on `127.0.0.1`, so a browser never sends it to `localhost`.
3. A read grant is created by `POST /api/books/:id/open` on the app host (session and Origin as usual). It is 32 random bytes, base64url, held only in the runtime's memory with its SHA-256, the book id, the session id, the creation time and the last use. It lasts until the reader closes it (`DELETE /api/grants/:grant`, sent with `keepalive` on `pagehide`), until 8 hours pass without a request, until the session is revoked, or until the runtime stops. At most 32 grants live at once; the least recently used is dropped first.
4. Every request under `/r/<grant>/` rechecks, in this order: the grant exists and has not expired; its session is still valid; its book still exists and is `ready`. Any failure gets the same fixed 404 `{"error":{"code":"not_found"}}`, whichever check failed, so a deleted book or a revoked grant stops serving at once, in an open reader too, and the answer does not say which check failed (D-029; clarified by the owner on 3 December 2026, T-0028).
5. A resource path under a grant is looked up in the book's prepared resource table (`book_resources`), never joined onto a file-system path. Anything not in the table, any `..`, `.`, backslash, `%2e`/`%2f`/`%5c` after decoding, or NUL gets 404.
6. Every response from the content origin carries `Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline' blob:; img-src 'self' blob: data:; font-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; frame-src 'self' blob:; worker-src 'self' blob:; form-action 'none'; base-uri 'none'; frame-ancestors http://127.0.0.1:<port>`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin` and `Cache-Control: no-store`. `connect-src 'self'` keeps the frame from reaching the app origin or the internet; remote publication resources are therefore blocked (SECURITY.md). The inline and blob script allowances are the ones D-029 accepts for Readium; the controls are sanitising plus origin isolation.
7. **Messages between app and frame** are typed `postMessage` objects (`{type, …}` from a fixed list in `contracts.ts`). The app accepts a message only when `event.origin` is exactly `http://localhost:<port>` and `event.source` is the reader frame's window; the frame accepts only `http://127.0.0.1:<port>` and `window.parent`. Unknown types are ignored. A link the publication activates to another site is never followed by the frame: it posts `external-link` and the app asks before opening it in a new tab with `noopener` (READ-09 is M-0003; this one rule is here because it is a boundary).
8. **Frame code**: the frame document is a page of the same Next.js build, served only on the content host at `/r/<grant>/` (the gate checks the grant and hands Next the frame route). Its `/_next/static/` assets are public build output with no secrets and are the only path the content host serves outside `/r/`. The frame page receives the grant from its own URL and nothing else: no session, token, path or book text crosses in `postMessage` from the app.

**Untrusted input** (DES-0001 rules hold): validation and preparation run in the worker only.
- **EPUB**: the file must be a ZIP whose first entry is an uncompressed `mimetype` equal to `application/epub+zip`, with `META-INF/container.xml` naming one package document. Limits (SECURITY.md proposed ceilings): at most 10,000 entries, 512 MiB total expanded, 64 MiB for one entry, and a compression ratio of at most 100 for any entry over 1 MiB, all checked from the central directory before inflating and enforced again while inflating. Entry names with `..`, a leading `/` or drive letter, backslashes, NUL or a Windows-reserved name are rejected (`invalid_archive`). XML is parsed with `@xmldom/xmldom` after refusing any document with a `<!DOCTYPE` that declares entities (`invalid_archive`). `META-INF/encryption.xml` with any `EncryptedData` whose algorithm is not font obfuscation (`http://www.idpf.org/2008/embedding`, `http://ns.adobe.com/pdf/enc#RC`), or a `META-INF/rights.xml`, rejects the book as `drm_protected`. A fixed-layout package (`rendition:layout` `pre-paginated`) is `unsupported_layout` (Next scope, FORMATS.md). Sanitising follows D-029 exactly. Remote (`http:`, `https:`, `//`) resource references are removed.
- **PDF**: the file must start with `%PDF-` within its first 1 KiB. PDF.js loads it in the worker with `isEvalSupported: false` and no fonts fetched. Any encryption dictionary rejects it as `encrypted_pdf` (FORMATS.md: encrypted and password-protected files are rejected). A document PDF.js cannot open is `corrupt_pdf`. The worker records page count, title, author, outline and whether the first 10 pages carry text.

## Data ownership, lifecycle and invariants

Schema changes (one migration, after the four of M-0001): `books.format` allows `epub` and `pdf`; new columns `books.source_author` (text, ≤ 500), `books.language` (BCP 47, ≤ 35), `books.direction_override` (`null`, `ltr`, `rtl`), `books.has_cover` (0/1). New table `book_resources` (`book_id` cascade, `href` (the publication-relative path, ≤ 1,024), `file_key` (an internal id), `media_type`, `byte_size`; primary key `(book_id, href)`). New table `preferences` (one row per profile: `theme`, `font_size`, `font_family`, `line_height`, `page_width`, `revision`, `updated_at`), with defaults when no row exists.

Files: prepared EPUB resources at `<root>/books/<book_id>/prepared/r/<file_key>`, with `publication.json` (the Readium Web Publication manifest the frame reads) and `cover` when present. A PDF's prepared folder holds `manifest.json` (`{format:'pdf', schema_version:1, content_version, page_count, has_text, title_guess, author_guess, outline}`); the reader reads the original through the grant as `/r/<grant>/book.pdf`.

Locators (shared, `contracts.ts`):
```ts
type EpubLocatorV1 = {
  format: 'epub'; schema_version: 1;
  content_version: string;                         // books.content_hash
  position: { href: string; progression: number }; // href in the reading order; 0 ≤ progression ≤ 1 within it
  total_progression?: number;                      // 0..1, display only
  quote?: string;                                  // ≤ 200 chars, for re-anchoring
};
type PdfLocatorV1 = {
  format: 'pdf'; schema_version: 1;
  content_version: string;
  position: { page: number; offset_y: number };    // 1 ≤ page ≤ page_count; 0 ≤ offset_y ≤ 1 down the page
};
type ReadingLocator = TxtLocatorV1 | EpubLocatorV1 | PdfLocatorV1;
```

Invariants, each with the acceptance ID whose automated test tries to break it:
- I7. No EPUB or PDF book is `ready` unless its original, its prepared manifest and every `book_resources` file exist, and the manifest parses (AC-002-1, AC-002-2).
- I8. A prepared EPUB contains no script element, event-handler attribute, `javascript:`/`vbscript:` URL, non-image `data:` URL, `base`, refresh `meta`, frame, object, embed, XSLT instruction or remote resource reference (AC-002-1, AC-002-7).
- I9. A rejected or canceled EPUB/PDF import, and a failed one that cannot be retried, leaves no staging or work folder and no `book_resources` row, and changes no other book; a failed import that can be retried keeps only its staged original (AC-002-3, AC-002-4).
- I10. Nothing is served on the content host except under a live grant whose session is valid and whose book is ready, plus `/_next/static/`; the app host never serves `/r/` (AC-002-5).
- I11. A grant serves only its own book's `book_resources` entries (AC-002-5).
- I12. A stored EPUB or PDF locator matches its book's format and content hash; its href is in the reading order, or its page is within the page count (AC-002-6).
- I13. Changing appearance does not change the saved locator (AC-002-7).

## Interfaces, shared contracts and important UI states

**API** (additions to DES-0001; same envelope and gate):
- `POST /api/imports` accepts `.epub` and `.pdf` names; limits as in *Behaviour* 1, refused while streaming with 413 `file_too_large`.
- `POST /api/imports/:id/cancel` → 200 `{data:{import_id, state:'canceled'}}` for a queued or running import, and for a retryable failure (Discard, *Failure*); 409 `not_cancelable` for a ready, rejected or canceled one.
- `POST /api/imports/:id/retry` → 202 `{data:{import_id, state:'queued'}}`; 409 `not_retryable` for a rejection or a finished job.
- `GET /api/books` and `GET /api/books/:id` add `author`, `language`, `has_cover`, `direction_override` and, for progress, `{total_progression}` for EPUB, `{page, page_count}` for PDF.
- `GET /api/books/:id/cover` → the extracted image with its sniffed type (JPEG, PNG, GIF or WebP only), `Content-Security-Policy: default-src 'none'`, `nosniff`; 404 without a cover.
- `POST /api/books/:id/open` → `{data:{grant, frame_url, format, capabilities, direction}}`, where `capabilities` lists the controls the adapter supports (`toc`, `text_settings`, `zoom`, `page_entry`, `outline`, `text_layer`). Sets `last_opened_at` and Reading as TXT does.
- `DELETE /api/grants/:grant` → 204, also for an unknown grant.
- `PUT /api/books/:id/progress` accepts `Mutation<{reading_locator: ReadingLocator}>` with the DES-0001 rules.
- `GET /api/preferences` → `{data:{revision, theme, font_size, font_family, line_height, page_width}}`; `PUT /api/preferences` with `Mutation<…>`, revision-checked; a stale revision gets 409 with the current record and the tab adopts it (latest tab wins, as for positions).
- `PUT /api/books/:id/direction` with `Mutation<{direction: 'book'|'ltr'|'rtl'}>` against the book's revision of this setting.

New error codes: `drm_protected`, `encrypted_pdf`, `corrupt_pdf`, `invalid_archive`, `unsupported_layout`, `archive_too_large`, `not_cancelable`, `not_retryable`. Messages stay safe (no paths, names or book text).

**Worker**: the same process model as DES-0001, with read access widened to the three parser packages' folders under `node_modules/` (`fflate`, `@xmldom/xmldom`, `pdfjs-dist`), as D-026 allows. EPUB and PDF output still goes only to the job's work folder. The 60 s wall clock and 512 MB heap stay; the expanded-size limits above bound external memory.

**Reader adapters** (`web/src/features/reader/adapters/`): one typed interface for open, dispose, contents, navigate, current locator, apply preferences and capabilities (ARCHITECTURE.md *Reader adapter contract*). The EPUB and PDF adapters run inside the frame; the app side holds a proxy that speaks the message protocol. Search, bookmarks and selections are M-0003.

**UI states**: import rows gain Cancel and Retry and the new readable errors; the reader shows loading, "This book can't be opened" with Back to library when the frame reports a failure, the save states of DES-0001, and the image-only PDF note.

## Failure, retry, conflict, concurrency and recovery

- Cancel of a running job kills the worker, then removes its folders, then commits `canceled`; a crash in between is cleaned by DES-0001's startup reconcile. Cancel and the job's own finish race inside `BEGIN IMMEDIATE`: the first to commit wins. If the job won by becoming ready or rejected, the cancel gets `not_cancelable`; if it won by failing in a retryable way, the cancel goes on as Discard; if the cancel won, the job discards its output.
- Retry reuses the job row and the staged original and gives the job a fresh set of up to 3 attempts: DES-0001's startup limit counts automatic restarts, not the reader's own retries.
- A failure that can be retried (`processing_timeout`, `processing_failed`, `disk_full`) keeps `staging/<job_id>/original`, and its `reserved_bytes` stay reserved, until it is retried, discarded or the same file is imported again (which replaces it, as DES-0001 replaces a failed book). This overrides, for that one folder, DES-0001's I2 and its failure and startup clean-up rules: the startup reconcile that marks a job `processing_failed` keeps its staging folder. Its work folder is removed as usual. Discard is `POST /api/imports/:id/cancel` on such a failure: it removes the original, releases the reservation and makes the import `canceled`. (Clarified in T-0009's pull request, from its review: the earlier wording, "counts towards DES-0001's limit of 3 attempts", left a `processing_failed` import impossible to retry.)
- Reservation: `reserved_bytes` for EPUB is 2 × size + the declared expanded size + 1 MiB, checked against free space plus 100 MiB headroom before staging (UPL-03), and released when the job ends, except that a retryable failure keeps the reservation for its kept original until it is retried, discarded or replaced (below).
- The frame reports a load or render failure by message; the reader shows the failure state and saves nothing for that open.
- A grant that stops working while the reader is open (book removed, session revoked, runtime restarted) makes the frame's next request fail; the frame reports it and the app reopens the book once with a new grant, or shows the session-expired or failure state.

## Dependencies, alternatives and decision rationale

- Runtime dependencies named by D-025 and D-029, pinned exactly: `@readium/navigator@2.10.0` (BSD-3-Clause; it pins `@readium/shared@2.5.0`, `@readium/navigator-html-injectables@2.8.0`, `@readium/helpers@1.1.0`, `@readium/decorator@1.2.0`), `pdfjs-dist@6.4.299` (Apache-2.0; its optional `@napi-rs/canvas` is not used), `fflate@0.8.2` (MIT), `@xmldom/xmldom@0.9.12` (MIT). Development only: `playwright-core@1.65.0` (D-033). All are older than ten days (D-025). PDF.js standard fonts and the Readium build assets copied into the build get notices in `THIRD-PARTY-NOTICES.md` (O-012).
- The whole reader engine runs inside the content origin, rather than Readium in the app document loading cross-origin iframes, so the app document never parses publication markup and needs no CORS between the two origins.
- Grants live in memory, not SQLite: they are per-open and per-run, a restart must end them anyway, and the frame recovers by asking again.
- The frame route is part of the one Next.js build rather than a separate bundle, so no build tool is added.
- PDF covers would need a canvas package in the worker; the placeholder stays until a later milestone decides.
- TXT stays in the app document (DES-0001's delegated reading of D-029), so this milestone does not move a reader that already passed acceptance.

## Verification and acceptance evidence

- Fixtures (D-034): `web/tests/fixtures/` gains a generator script that writes every EPUB and PDF fixture from project-authored text, with no dependency beyond those above (PDFs are written as plain PDF syntax). The generated files are committed, and a unit test checks that running the generator reproduces them byte for byte.
- HTTP acceptance tests (`tests/acceptance/`, `node --test`) as in DES-0001: AC-002-1 to AC-002-6.
- Browser journeys (`tests/acceptance/`, `node --test` with `playwright-core`, D-033): AC-002-7 and AC-002-8 run in Chrome and in Edge (`channel: 'chrome'`, `channel: 'msedge'`) at 1280 px and at 360 px against a production build. CI runs them on `windows-latest`, where both browsers are installed.
- Unit and integration tests (`web/test/`): archive limits, sanitising, DRM and encryption detection, locator validation, grant lifecycle and the gate's host split, and the worker's permission denials with the widened read list.
- AC-002-9 is the owner's trial walk.
- No model behaviour affects the product.

## Risks, delegated assumptions and unresolved decisions

- Readium Navigator 2.10.0 in scroll mode inside a frame that is itself cross-origin to the app: the API surface used (navigator creation, `go`, locator events, preference submission) is checked against the installed package in T-0012 before the adapter is built; a gap found then is a stop condition (milestone *Stop conditions*). Required before: implement (T-0012).
- The 100 MiB EPUB/PDF limit and the per-entry limits are delegated values within SECURITY.md's ceilings; the owner can change them at plan review. Required before: none.
- Readium's own CSS variables decide how far text settings apply to publisher styles; "Original" font means the publisher's. Required before: verify (T-0012).
- In-memory grants end at restart; a reader left open across a restart reopens once (*Failure*). Required before: none.
- Moving TXT into the frame, real PDF covers and PDF dark mode are not in this milestone.

Choices made while building M-0002 that this design did not state (written in at the milestone's acceptance; no sentence of the contract above is changed, and where a choice looks different from one it is here for the owner to decide):
- Archive entries are read with Node's built-in `zlib`, not `fflate` (named by D-025, *Worker* and *Dependencies*, and TECH-STACK.md); `fflate` is not added. The owner acknowledged it on pull request #21 (T-0010).
- The disk reservation for an EPUB assumes the most the limits allow, min(512 MiB, 100 × size), because the real expanded size is known only after the worker opens the archive (*Reservation* above names the declared size).
- A refused upload is still read to the end, up to the limit, before the answer is sent; a body past the limit is read on for at most 32 MiB more or 10 s, as DES-0001 says.
- A link to another site keeps its address in `data-external-href` and loses `href`; form controls are removed along with forms.
- `href` values in `publication.json` and `book_resources` are stored percent-encoded, one path segment at a time; the content host decodes and re-encodes each segment the same way (T-0011).
- PDF.js 6 has no `isEvalSupported` option and no eval path, so the option is not passed.
- A worker that reports an unknown rejection code or unusable output counts as `processing_failed` (retryable).
- The default preferences are font "Original" and page width "Comfortable". A progress save against a manifest that is missing or does not match returns 409 `content_mismatch`. Direction can be saved for any ready book, TXT included. The EPUB reading order that checks `href` is the prepared `manifest.json`. `/_next/static/` on the content host serves only files that exist.
- The `<base>` element versus `base-uri 'none'`: the frame resolves each chapter's resource references to absolute addresses under the grant before Readium loads it, and Readium's `FrameManager.hide` and `show` are wrapped, with a unit test that fails if an upgrade removes the wrapping.
- `@readium/shared@2.5.0` is pinned directly. The frame's scanned-PDF decoders (JBIG2, CCITT, JPEG 2000) are loaded from a blob URL module with WebAssembly still off (T-0013, from its review's blocking finding that such pages drew white).
- Found task T-0014 (from the milestone review R-0006): the sanitiser drops every DOCTYPE internal subset (no ATTLIST default can add a handler or a script address) and removes any web address spelled with a backslash, white space or a backslash inside the address included; a book that writes its own image, style or link paths with backslashes loses those references (R-0007 N1, accepted).
