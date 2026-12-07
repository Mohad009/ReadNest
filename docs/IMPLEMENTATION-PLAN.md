# Implementation plan

Delivery order: shared reader foundations → usable Windows local edition → decide phone reading (O-014) (D-031). Anything that needs proving is an acceptance criterion of the stage that builds it. Read-aloud is out of scope. The first target is Windows 10 x64 with current Chrome/Edge. [DESIGN.md](design/DESIGN.md) with its screenshots is the visual reference (D-015, D-032). Milestone and task records under `docs/workflow/` break these stages down and track their progress.

| Stage | Deliverable | Exit condition |
| --- | --- | --- |
| 1. Reader foundations | Next.js scaffold, local runtime gate, import/processing, reader adapters, durable mutation semantics | Lawful fixtures open with stable locators, bounded isolated processing, and real save/error states |
| 2. Usable Windows local edition | Library, notes, search, collections, backup/restore, migration copies, installation docs, first tagged release | Local release gate in [TESTING.md](TESTING.md) passes |
| After Stage 2 | Use version 1; collect tester reports | Success criteria (D-031) assessed; O-014 decided from actual use |

Complete one bounded task at a time. MVP requirements gate Stage 2. No public general-availability date or fixed delivery estimate is promised. The former cloud Stages 3–5 are parked in [future/CLOUD.md](future/CLOUD.md).

## Stage 1 — reader foundations

- [ ] Scaffold `web/` per D-025: Next.js App Router/TypeScript/Tailwind with semantic themes, npm lockfile, pinned versions, and actual install/dev/build/lint/typecheck/test commands.
- [ ] Add the MIT licence and a third-party notices file covering files copied into the build, Readium build provenance and PDF.js font notices (O-012).
- [ ] Implement the protected loopback runtime (D-025): Host/Origin checks, launch token and session cookie, app-managed data directory, SQLite migrations, owner lock and path refusal.
- [ ] Add the locator and operation-ID/revision contracts in `src/lib/contracts.ts`. No edition-abstraction layer (D-031).
- [ ] Implement staged import and isolated preparation (D-026): EPUB/PDF/TXT validation, metadata and covers, DRM/archive rejection, durable jobs and restart reconcile.
- [ ] Integrate EPUB/PDF/TXT adapters (D-029) with explicit capabilities, source-versioned locators, separate-origin content frame and revocable read grants.
- [ ] Add reader controls, contents, themes, accessibility and Arabic/RTL behavior.
- [ ] Add operation IDs, durable pending mutations, revision checks, and deletion semantics alongside the first persisted progress/bookmarks.
- [ ] Verify fixtures, errors/cancellation, reflow, keyboard access, deletion revocation in an open reader, and desktop/narrow-width visual states on Chrome and Edge.

Exit: foundations demonstrate actual reading and persistence behavior, not placeholders.

## Stage 2 — usable Windows local edition

- [ ] Complete library grid/list, search/filter/collections, metadata editing, bookmarks, saved progress, and EPUB/TXT highlights/notes.
- [ ] Add in-book search (READ-06) and footnote/internal-link handling (READ-09).
- [ ] Implement disk-full handling, bounded processing, retries, multiple-tab handling (latest tab wins for positions; both versions kept for notes) and visible Saved to this PC/error states.
- [ ] Implement unchanged original downloads, Markdown/JSON annotation export, full backup/restore with one versioned archive, and deletion/cleanup (DATA-01/06).
- [ ] Make `npm start` open the browser with the launch link and add `npm run open` for a fresh link to the running app (LOC-02).
- [ ] Copy the database before each migration, keep the last 3 copies, and refuse to start on a failed migration with rollback instructions (LOC-08).
- [ ] Validate reading/import/notes/backup without internet after installation.
- [ ] Publish accurate GitHub README instructions: prerequisites, install/start/stop, `npm run open`, update by release tag, backup/restore, data location, uninstall, and known limitations. The README is also the landing page (screenshots, format limits, optional Sponsors link). No fabricated commands or download links.
- [ ] Pass the local gate in [TESTING.md](TESTING.md), including browser-cache clearing, restart, migration and restore failure recovery, and malicious imports.
- [ ] Tag the first release.

Exit: a useful Windows local release. macOS/Linux, a one-click launcher and phone reading remain future work until chosen and tested.

## After Stage 2

- [ ] Use Readnest as the only PC ebook reader for 4 weeks; get at least 3 testers through the README and collect their reports (D-031).
- [ ] Decide O-014 (phone reading: LAN access, sync through the reader's own storage, or a hosted service) from actual use. Only a hosted choice reopens [future/CLOUD.md](future/CLOUD.md).
- [ ] Select further additions individually (one-click launcher, other OSes, paginated EPUB, PDF notes, merge-import DATA-07, additional formats), each with its own acceptance gate.

Paid plans, subscriptions, entitlements, and in-app billing are outside the agreed direction. An external sponsorship link does not require a payment subsystem.
