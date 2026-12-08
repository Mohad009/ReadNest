# PLAN

Imported by wf-lite from `docs/workflow/` (kept as a read-only archive). This file is now the plan of record.

Switched from agent-workflow v2.19.11 to wf-lite on 4 December 2026, part-way through M-0004. Rollback: the tag `pre-wf-lite` marks the last commit on the old workflow; see *Rolling back to agent-workflow* in `AGENTS.md`.

## Active Milestone

### M-0008 — Correct the demo's deploy notes
Status: from the owner's follow-ups to M-0007, 8 December 2026 ("Fix a and b", relayed by HQ). Branch m-0007-demo; the PR into main is opened by HQ after this.
Outcome: The deploy README cites the image build that checked the final demo code, and its optional paid-plan Cloudflare rule says what it does and does not stop.
Measure: The README names CI run 47997073951 at 94aa5ef; the optional rule matches `__Host-readnest_session=` and says the real control is Readnest's per-address limit.

Acceptance:
- AC-008-1 (inspection): `deploy/demo/README.md` cites run 47997073951 at 94aa5ef (not the older run), and the optional paid-plan rule is `(http.host eq "demo.example.com" and not http.cookie contains "__Host-readnest_session=")`, with a sentence that it only slows clients that drop the cookie, the real control being the per-address new-session limit. No code, Dockerfile or seed change, so no CI dispatch.

Tasks:
- [x] T-0102 — The deploy README cites run 47997073951 and the paid-plan rule matches the `__Host-` cookie (owner, 8 December 2026: "Fix a and b")
  The note cites run 47997073951 at 94aa5ef (the older run is gone); the optional paid-plan rule matches `__Host-readnest_session=` and says it only slows clients that drop the cookie, the per-address limit of 20 new sessions a minute being the real control. README only: no CI dispatch.
- [x] T-0103 — Milestone review nits for T-0102 (review pass at 073d87f)
  The paid-plan rule is a second rate-limiting rule with the same characteristics and action, never a custom block or challenge rule (every first visit has no cookie); DES-0006 cites run 47997073951 at 94aa5ef.
- [x] T-0104 — "never a custom rule that blocks them" (owner, 8 December 2026: "2 (fix the one word)")
  The README no longer says "blocks or challenges", which read as if step 7.1's Managed Challenge rule were wrong (second milestone review at 97c5a82).

Notes:
- Gotchas: Chrome in the browser test needs `--unsafely-treat-insecure-origin-as-secure` for the fake http hosts (`crypto.randomUUID`), and `READNEST_DEMO_SCHEME=http` (test only; `https` otherwise, which also makes the cookie `Secure`). The demo cookie is `SameSite=Lax` on purpose (arrival from the README link). Cookie-less floods are slowed by the Managed Challenge and limited by the runtime: 20 new sessions a minute per address, an IPv6 address by its /64 (T-0089, T-0091), with the 2000-session cap; Cloudflare's Free-plan rate limit covers opens only (T-0068 README). Render's health check sends no edge header and gets 403, so the service has no health-check path. "Download original" stays visible in the demo (owner has not said otherwise).
- Tooling: run `check` detached with output in a file (the fast check takes about 2 minutes); the browser tests need `npm --prefix web run build` first.

## Upcoming Milestones

## Completed Milestones

### M-0001 — Read a text book on your PC and pick up where you left off
Imported status: Accepted
Outcome: On the owner's Windows PC, Readnest starts from the command line signed in, imports a TXT book through the isolated pipeline, shows it in the library, and reopens it at the same passage after a restart.
Archived: docs/history/M-0001.md (7 of 7 tasks)

### M-0002 — Read your EPUB and PDF books on your PC
Imported status: Accepted
Outcome: On the owner's Windows PC, Readnest imports their EPUB and PDF books through the isolated pipeline, with cancel and retry, and reads them in a separate-origin content frame with contents, appearance settings, PDF zoom and page controls and Arabic/RTL, reopening each at the same passage after a restart.
Archived: docs/history/M-0002.md (7 of 7 tasks)

### M-0003 — Bookmark, highlight and search your books
Imported status: Accepted
Outcome: On the owner's Windows PC, Readnest keeps bookmarks in TXT, EPUB and PDF books and highlights with notes in TXT and EPUB books, lists and searches them per book, searches inside a book, opens footnotes and follows internal links without losing the place, and keeps both versions when two tabs change the same note, all surviving a restart.
Archived: docs/history/M-0003.md (7 of 7 tasks)

### M-0004 — Organise your library
Completed: 2026-12-05 at ca5b8383fc6c
Imported status: Authorised
Outcome: On the owner's Windows PC, the Readnest library shows books as a grid or a list, finds them by title or author, filters and sorts them, keeps a reading status, favourites and collections for each, lets the reader edit a book's title and author without changing its file, and deletes a book with its bookmarks, notes and position after confirmation, stopping an open reader at once; all of it surviving a restart.
Archived: docs/history/M-0004.md (13 of 13 tasks)

### M-0005 — Export, backup and the first local release
Completed: 2026-12-05 at b4751e44ae82
Imported status: Agreed by the owner on 5 December 2026 ("All good")
Outcome: On the owner's Windows PC, the reader downloads any book's original file unchanged, exports a book's notes and highlights as Markdown or JSON, makes one complete backup of the library and restores it into a fresh install with every book, note, position and collection back, and updates the app without losing the library (a database copy is kept before each migration); the README is accurate, the local release gate in TESTING.md passes, and the first release is tagged by the owner.
Archived: docs/history/M-0005.md (7 of 7 tasks)

### M-0006 — Fixes before the first release
Completed: 2026-12-06 at 29c4009e2d0b
Outcome: The review's findings and the walks' known errors from M-0004 and M-0005 are fixed or deliberately closed, and the owner tries Readnest on their Windows PC and tags the first release.
Archived: docs/history/M-0006.md (20 of 20 tasks)

### M-0007 — Try Readnest in the browser before downloading it
Completed: 2026-12-08 at 26bd49463232
Outcome: A visitor clicks "Try the demo" on GitHub, passes Cloudflare's human check, and reads the owner's sample books in the real Readnest, without being able to change anything; the downloaded app behaves exactly as before.
Archived: docs/history/M-0007.md (37 of 37 tasks)

## Decisions

### Open

- M-0007, for the owner at deploy time: the domain (on Cloudflare) and the two host names, the Render plan (free, which sleeps, or Starter, always on), and the books to show.

### Resolved

- T-0064: the browser regression tests run again right after the build in the full check, and a missing or older build fails them there instead of skipping them; `wf-lite.json`'s `checks.full` changed for it (owner, 6 December 2026: answered "1" to M-0006 gate 5's should-fix and approved editing `wf-lite.json`'s checks, relayed by the coordinating session).
- M-0006 gate 4: both walk findings are fixed, as T-0062 (the search field after a view link clicked just as the search is applied) and T-0063 (a Continue Reading card's open menu under the cards below it) (owner, 6 December 2026: answered "1" to the walk failure, relayed by the coordinating session). Not changed now: `docs/LOCAL-GATE.md:387`, where the only windows-latest unit run on record was older than M-0006's code; done 6 December 2026: the milestone PR #57's Windows run is in the Runs table.
- T-0060 and T-0061: T-0058's `$` and shortcode escapes are taken back, and nothing says the export shows as written on GitHub (owner, 6 December 2026: answered "1" to M-0006 gate 3's blocking finding, relayed by the coordinating session). The gate review tested GitHub's renderer: `\_www\.`, `https\://`, `a\@b.co`, `\:octocat:`, `\@octocat` and `\$..\$` still render as links, mentions, emoji and math there, because GitHub adds those after rendering and ignores the backslashes. The escapes make the file show as written in CommonMark and GFM renderers; the file promises nothing for GitHub. T-0054's `www.` escape and T-0052's escapes stay (they hold in CommonMark and GFM renderers).
- M-0006 gate 3 nits not fixed (owner decision, 6 December 2026, relayed by the coordinating session): a year past 9999 in a migration copy's name, a second click in Book details while a download runs, and GitHub references such as `#123` in an exported note.
- T-0058 (superseded by T-0060 below): the Markdown note export also escaped `$` (GitHub math) and the opening `:` of an emoji shortcode, meant to make a note show as written on GitHub (it did not: see T-0060), accepting that "$5" reads `\$5` in a plain-text viewer (owner, 6 December 2026: answered "1" to the M-0006 gate rerun's should-fix, relayed by the coordinating session).
- T-0057: a download asked for from a book's menu while another runs is not run, and the library's status line says "A download is already in progress."; DES-0005 *UI states* says so (owner, 6 December 2026: answered "1", relayed by the coordinating session). The alternatives were queueing it (the hook holds one failure, so a queued download could hide the first one's) and marking the menu's download items unavailable while one runs, as Details does (the menu had no unavailable items).
- M-0006 gate review nits (owner decisions, 6 December 2026, relayed by the coordinating session): first left for now with the two gate-fix tasks T-0054 and T-0055, then the owner chose to fix two of them: `web/src/lib/local/migration-copies.ts:179` (the "newer version" refusal named the newest copy by the time in its name, so with the PC clock gone back it could name an older copy) is T-0056, and `web/src/features/library/use-book-download.ts:54` (a second download asked from a menu while one is preparing is dropped without a word) is T-0057. Not fixed: `web/package.json`'s version still 0.0.0 (the owner sets it at the release tag, AC-006-5).
- T-0051: Download original and Export notes go in each book's More actions menu as well as in Details, and DES-0004, DES-0005 and DESIGN.md say so (owner, 5 December 2026: answered "T-0051:1", relayed by the coordinating session). The design had put them only in Book details (DES-0005 *Behaviour* 1–2, DESIGN.md's screen table) and DES-0004 *Behaviour* 4–6 listed the menu without them.
- T-0052: the Markdown note export escapes only what can be Markdown (`\` `` ` `` `*` `_` `[` `]` `<` `>` `&` `|` `~` `!` anywhere; `#` `>` `-` `+` `=` and "1." / "1)" at the start of a line), with tests that each escaped case still shows as written and AC-005-2's escaping tests still pass (owner, 5 December 2026: answered "T-0052:1", relayed by the coordinating session). Until then every ASCII punctuation character was escaped (T-0039), so "Walk note one\: the harbour light\." read oddly as plain text.
- T-0050's remaining console lines closed as the browser's own behaviour; the API's statuses stay (owner, 5 December 2026: answered "1" to the recommendation, relayed by the coordinating session). Chrome and Edge write "Failed to load resource: the server responded with a status of 404/409/422/503" or "net::ERR_CONNECTION_REFUSED" for every answer that is not 2xx, including ones the UI handles (an unknown book's Details page, a refused Create, the Backup page's 1-second polling while Readnest restarts, a second download of a backup, signed-out visits to API addresses). Page code cannot stop these lines. The only ways are to answer 200 for errors the UI handles (changes the API's meaning and many tests, and would hide real failures too) or to stop asking (the polling is how the page learns Readnest is back).
- Backup download served by the runtime, not Next.js, so it has `Content-Length` (owner, 5 December 2026: "Serve backup download from runtime"; applies to T-0040). The T-0039 original download and note export stay without `Content-Length`.
- DES-0005 agreed by the owner on 5 December 2026 ("Agree"), with its choices: a restore prepares every book again in the isolated worker (slower, never trusts the archive's prepared files); the archive is an uncompressed `ustar` tar written by Readnest's own code; backups are not encrypted; backups and staged restores are kept 24 hours, at most 10,000 books per backup, 3 migration copies.
- M-0004 accepted by the owner on 5 December 2026: "I accept M-0004. Leave width issue for later". The review passed at `5bc5c11` (two nits not done: the stray-focus Tab handler keeps hidden controls; a search of only ignored marks lists everything). The trial walk at `5bc5c11` is recorded fail, so `wf-lite done` ran with `--force` on the owner's explicit acceptance. Known issue, left for a later milestone: at 390 px, clearing a search and tapping a view link within about 15 ms of the delayed search being applied returns the shelf to All Books (`library-page.tsx` `onSearchText` timer; Next's router replays the old address). Two fix attempts (building the update on the current address; going through `router.replace`) did not close it (2 of 12 and 4 of 20 repro runs still lost the view); the walker's repro is `.wf-lite/walk/repro-view.mjs`. Windows CI run 47411617862 (`fa73194`) passed 15 of 15; AC-004-9, the owner's own Windows walk in Chrome and Edge, was not run by the owner on Windows as written; the owner accepted without it. Other walker notes not done: `/favicon.ico` 404, the EPUB reader's CSP `base-uri` console errors, the hidden file input read as a second button, a console error for each 409/404/422 the UI handles, no test for T-0036, AC-004-3's acceptance test does not cover the T-0035 case, a PATCH replayed after a delete returns 404.
- M-0005 accepted by the owner on 5 December 2026: "I accept". Gate at `b4751e4`: check --full pass (run with TMPDIR on the main disk: on the session machine's 1.7 GB `/tmp` memory disk AC-004-4 gets a real 507 `disk_full`), milestone review pass, walk pass (359 of 359 checks; Chrome at 1280 and 390 px, Edge at 1280 px). The owner chose to close M-0005 and fix the findings in M-0006 ("push and pr M5. then creaet another milestone M6. with all the errors and stuff to fix"; "go"), with the first release tag after M-0006's T-0045. Not done in M-0005: the review's three should-fix findings (T-0045 to T-0047, now in M-0006), so AC-005-8 and AC-005-9 are only partly met; AC-005-10, the owner's Windows 10 trial and the first release tag, has not been done, and `web/package.json`'s version is still 0.0.0. For the owner to check: the DES-0005 deviation (backup manifest bound 2 MiB, not 64 KiB; see T-0040) and README.md's "Going back to an earlier release".
- M-0006 accepted by the owner on 6 December 2026: "I accept"; and, asked afterwards, "windows trial is done. we can release this. i will make the repo public. force it". Gate at `4b7f9f6` (branch `m-0006-gate-fixes`, run 6 of the gate): check --full pass (unit 1181 of 1184 passed, 3 Windows-only skips; browser tests 10 of 10; acceptance 223 of 226, 3 Windows-only skips), review pass, walk pass (Chrome, 1280 px 45 of 45, 390 px 52 of 52; search-race script 0 bad of 100 on desktop and on mobile). Merged by pull request #57 (`f45e5cf`) after its CI passed in full on windows-latest (run 47653796522), then the version was set to 1.0.0 and tagged `v1.0.0` on `f45e5cf`; a docs commit (`29c4009`) added that run to LOCAL-GATE.md. `wf-lite done --force` closed the milestone because the recorded gate is at `4b7f9f6` and main is at `29c4009` (the merge, the version bump and the docs commit only), by the owner's explicit "force it". AC-006-5 (and AC-005-10) is met by the owner's own Windows 10 trial, reported done in conversation on 6 December 2026 (details not recorded here). Not fixed, by owner decision: the year-9999 copy name, no notice on Details' second download click, GitHub reference syntax unescaped, `web/tsconfig.json` missing from the stale-build check, the first-row menu running past an 800 px window.
- M-0004 review 4 (changes-required at `3aeb3c8`): finding 1, the failing full run, answered by re-running `check --full` with `TMPDIR` on the main disk (`.wf-lite/tmp`), away from the 1.7 GB `/tmp` memory disk; finding 2, the walk, is repeated after the review; finding 3, Shift+Tab when focus has fallen out of a dialog, fixed in T-0037.
- M-0004 gate checks after T-0037: `check --full` at `1d3c61c`: unit tests 1104 pass (3 skipped); acceptance 193 pass, 2 fail, 3 skipped. AC-004-4 (book_busy) got 507 `disk_full` and AC-002-4 (retry after processing_failed) ended `processing_timeout`: the machine's `/tmp` is a 1.7 GB memory disk, 645 MB of it held by another project's session, and the parallel suite's data folders live there. Both passed alone right after (1 of 1 each); neither touches T-0037's files. AC-004-6 [chrome] passed 2 of 2 at the same build. The review starts with `--allow-unchecked` on that evidence.
- M-0004 trial walk (fail at `fa73194`): AC-004-6, after a refused Create in New collection, focus left the dialog and Escape did nothing; fixed in T-0037. Everything else walked passed at 1280 and 390 px in Chrome. The walker's notes, not done: `GET /favicon.ico` 404; the EPUB reader's CSP `base-uri` console errors (from M-0003); a stale-revision 409 could not be produced from the UI; the hidden file input shows as a second button to screen readers; the walk's build replaces the owner's always-on app's `web/.next`.
- M-0004 review 3 (pass at `447d9ae`): finding 1 fixed on the owner's choice ("Fix it now", T-0036) with finding 3 (API.md); finding 2 (AC-004-3's acceptance test does not cover a book not yet shown moved ahead of the cursor; the unit test `library-list.test.ts` does, and fails without T-0035) not done.
- M-0004 re-review (changes-required at `67f464b`), the owner's choices on 4 December 2026: fix the paging gap (T-0035, "Fix it"); waive AC-003-5 [msedge] Arabic EPUB at 360 px, which failed once in `check --full` at `f307e1b` and passed 3 of 3 re-runs ("Waive it"). AC-001-2 and AC-004-4 passed on windows-latest at `67f464b`, 15 of 15 (run 47401037557); the test files have not changed since.
- M-0004 gate checks after the review fixes: `check --full` at `f307e1b`: unit tests 1102 pass (3 skipped); acceptance 194 pass, 1 fail, 3 skipped. The failure is AC-003-5 [msedge] Arabic EPUB at 360 px: its selection caught only part of the phrase ("كانت ال"); it passed 3 of 3 re-runs, and the same test passed in the first full run. It is the same kind of intermittent browser-journey failure the owner removed T-0022 and T-0031 over, so the re-review starts with `--allow-unchecked` on this evidence.
- M-0004 review (changes-required at `d301b13`), the owner's choices on 4 December 2026: fix findings 1, 4/5 and 7 (T-0032 to T-0034); finding 2 (AC-004-6 [msedge] helper waits without waiting) not fixed; finding 8 (migration 7 uses live fold code) not fixed. Rulings, "Accept both": AC-004-3's paging may show a book edited between pages twice, never missing it; AC-004-8's 200-run evidence (PR #42) and the Windows CI pass stand in for runs on the owner's PC.
- M-0004 gate checks, owner's choice on 4 December 2026 ("Windows CI, 2 tests"): `check --full` on the Linux machine at `8df9fcc` failed 3 of 198 acceptance tests (192 pass, 3 skipped; unit tests 1102 pass): AC-001-2's data-folder case and AC-004-4's first case need Windows (a `:` in a folder name is legal on Linux; a file cannot be held open there, so the cleanup ends before `GET /api/deletions` is read; AC-004-4 failed 3 of 3 re-runs), and AC-004-6 [msedge] at 1280 px failed once (Menu drawer not found) and passed 3 of 3 re-runs. AC-001-2 and AC-004-4 then passed on windows-latest at `8df9fcc`, 15 of 15 (run 47395113241). The review starts with `--allow-unchecked` on that evidence.
- T-0022 (intermittent AC-003-7 internal-link failure) and T-0031 (intermittent AC-003-4 Rename focus failure) removed by the owner on 4 December 2026: "Remove any useless task. Anything is not in our scope, remove it. If it's just a small thing that can be done later, remove it." Findings so far: commit 7167e78 (PLAN.md). AC-004-8 keeps only T-0021's part. At acceptance, state that AC-003-7 and AC-003-4 can still fail now and then in Chrome.
- T-0029 (scripted launch of the counted review) dropped by the owner on 4 December 2026: wf-lite has no per-task counted review.
- Product decisions D-001 onward: `docs/DECISIONS.md`. Earlier workflow records: `docs/workflow/` (read-only).
- M-0007: 7 resolved decision(s) archived in `docs/history/M-0007.md`
