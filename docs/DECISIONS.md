# Decisions and proposed defaults

This is the status registry for planning decisions; behavior belongs in the owning specifications. Accepted decisions are the plan of record. Provisional numeric settings are agreed starting points, not verified capacity guarantees. **Deferred** marks a cloud decision parked by D-031; its text is kept for history and lives on in [future/CLOUD.md](future/CLOUD.md).

## Accepted direction

| ID | Decision | Basis / status |
| --- | --- | --- |
| D-001 | Simple, free, ad-free reader for private personal ebooks, with original interface/branding | Original direction; narrowed to a Windows PC reader for version 1 by D-031 |
| D-002 | Next.js App Router, TypeScript, Tailwind CSS; Supabase PostgreSQL/Auth/private Storage for hosted cloud only | Original stack accepted 30 September 2026; local independence accepted 22 October 2026. Supabase part **deferred** by D-031 |
| D-003 | PDF.js for PDF and isolated processing outside ordinary requests | Speech portion withdrawn by D-024; EPUB engine selected in D-029 |
| D-004 | Focused documentation with root AGENTS.md and clear document ownership | Accepted 19 October 2026 |
| D-005 | All functionality free, optional external GitHub Sponsors, no paid entitlements/subscriptions/in-app billing | User replaced the explored one-time payment idea with donation-only direction |
| D-006 | Downloadable Windows local edition: loopback browser UI, one local profile, app-managed disk persistence, no Supabase account or external DB setup | Source install from a release tag (D-031); one-click launcher and other OS support later |
| D-007 | Independent experimental cloud beta using Supabase Free and verified zero-spend supporting infrastructure, no pay-as-you-go billing | **Deferred** by D-031 |
| D-008 | Shared foundations → usable Windows local edition → invitation-only hosted beta | Revised by D-031: the step after the local edition is deciding O-014 |
| D-009 | EPUB/PDF/TXT; EPUB/TXT highlights and notes; English UI with required Arabic/RTL and mixed-direction book tests | Format-specific limitations remain explicit. Narration withdrawn by D-024 |
| D-010 | MIT for original application code, subject to dependency compatibility, attribution, and notices | Add licence/inventory with the first code; audit dependencies before distribution |
| D-011 | Local/cloud libraries separate; deliberate export/import; full local backup/restore; no automatic uploads or synchronization between editions | Cloud part **deferred** by D-031; local full backup/restore stays (DATA-06) |
| D-012 | Pause cloud admissions/uploads before shared capacity exhaustion, preserving operating headroom for existing data and recovery | **Deferred** by D-031 |
| D-013 | Useful community/portfolio project; a small group's repeated reading is initial success | Success criteria made concrete by D-031 |
| D-014 | Experimental cloud availability without an uptime promise; isolation, safe synchronization, export/deletion and verified recovery remain mandatory | **Deferred** by D-031 |
| D-015 | The Replit Next.js prototype in `design-reference/` is the visual reference; preserve its visual identity and layout | Its generated backend, database and workspace tooling do not select the production foundation. Its Read Aloud panel and cloud preview mode are out of scope. The prototype is not carried into the repository; its identity is kept through DESIGN.md and the screenshots (D-032) |
| D-016 | ~~First local installation target is Windows 11 x64~~ | Superseded by D-024 (Windows 10 x64) |

D-017–D-023 are retired IDs; do not reuse them.

## Scope revision — 3 November 2026

- **D-024 — accepted (user):**
  - Purpose is personal reading only. Read-aloud/narration is removed from the MVP of both editions; TTS-01–10, OFF-06, listening positions and voice preferences are out of scope.
  - First reader is the project owner. First target is a web app on **Windows 10 x64** with current Chrome/Edge; this supersedes D-016. Windows 11 verification is not required.
  - EPUB, PDF and TXT stay in MVP; EPUB/TXT highlights and notes stay in MVP.
  - The hosted cloud beta remains phase 2, after the local edition (later parked by D-031).
  - There is no feasibility stage. Parser isolation, the broader EPUB/PDF corpus, migrations and the licence inventory are acceptance criteria of the stages that build them.
  - Clarification record: [requirements clarification](reviews/2026-10-24-requirements-clarification.md).

## Production foundation

- **D-025 — accepted (resolves O-002, narrows O-007/O-009):** The application lives in a standalone `web/` folder using npm and a committed lockfile. Pin dependency versions at least ten days old: Next.js 16.4.6 (the owner's decision of 17 November 2026, replacing 16.4.2: the upgrade of pull request #11 for the moderate advisory GHSA-mfr8-8qww-v76h, kept when the owner answered "Keep 16.4.6 (Recommended)". 16.4.6 was published on 9 November, eight days before, an exception to the ten-day rule made by that decision), React 19.2.9, Tailwind CSS 4.3.3, TypeScript 5.9.3, pdfjs-dist 6.4.299, fflate 0.8.2, @xmldom/xmldom 0.9.12. Runtime is Node 24 LTS (`engines` >=24.11 <25) using built-in `node:sqlite` and native TypeScript type stripping, so the server, worker and `node:test` tests run without a compile step.
  - **Local runtime:** a custom `server.ts` binds 127.0.0.1 only and runs a gate before Next.js: exact Host (DNS-rebinding defence), a one-use launch token exchanged for an HttpOnly SameSite=Strict session cookie stored hashed in SQLite (30 days), and exact Origin for state-changing requests and WebSocket upgrades. Route handlers reach the runtime through a process-wide slot with type-only imports. D-031 adds how the token reaches the browser (`npm start`, `npm run open`).
  - **Storage:** `%LOCALAPPDATA%\Readnest` (override `READNEST_DATA_DIR`), WAL/FULL SQLite with ordered migrations under `user_version`, each committed with its version bump; newer schemas are refused. Originals are files (`books/<id>/original`), staged and fsynced before a job is queued and moved into place before the ready commit; startup reconcile requeues interrupted jobs and removes unreferenced files. Exclusive owner lock; refuse UNC paths, alternate data streams, symlinks and hard links.
  - **Mutations:** edits carry operation IDs and expected revisions; replays return the stored result, reused IDs and stale revisions are refused with the current record. Deletion hides the book and revokes resource access in one transaction; file cleanup follows and resumes on restart.
- **D-026 — accepted isolation choice:** Book preparation runs in a separate Node 24 process per job under the Node permission model, with read access only to the worker code, shared library code, `node_modules/` and the one staged file, write access to one fresh output folder, a 512 MB heap, 60 s wall clock, 10 MB output cap and a minimal environment. Writes outside the output folder, out-of-scope reads and child processes are denied. Known limits: Node 24's permission model does not restrict network, and heap limits do not cap external ArrayBuffer memory (bounded instead by per-entry archive limits and the timeout). **The missing network denial is an accepted local exception (D-031)**; revisit when `--allow-net` reaches the LTS line. Any cloud worker must deny network.
- **D-027 — accepted (user):** The product is named **Readnest** (GitHub repository `Mohad009/Readnest`). Identifiers: `READNEST_PORT`, `READNEST_DATA_DIR`, the `readnest_session` cookie and the `%LOCALAPPDATA%\Readnest` data folder.
- **D-028 — accepted (user):** The visual reference lives in `design-reference/` as a standalone frozen npm package (Next.js 15.5.28, React 19.1.0, Tailwind 3.4.19). No Replit workspace, API server or mock sandbox is retained. **Superseded by D-032** (8 November 2026): the repository carries no `design-reference/` folder.

## Reader

- **D-029 — accepted (READ-01–05/07–10, ANN-01, LOC-04; resolves O-001):**
  - **Isolation:** book content renders in an iframe served from `http://localhost:PORT`, a different origin from the app (`http://127.0.0.1:PORT`, the only app host). The frame has no session cookie, cannot call the app API or read the app document (CSP `connect-src 'self'`, cross-origin), and receives resources only through an unguessable per-open read grant under `/r/<grant>/`. Every resource request rechecks the book, so deletion revokes access immediately, including in an open reader. App and frame exchange typed `postMessage` messages with origin and source checked. External links are never followed by the frame; the app asks before opening them.
  - **EPUB:** the restricted worker extracts publication resources into its output folder, removes script elements, event attributes, `javascript:`/`vbscript:`/non-image `data:` URLs, `base`, refresh `meta`, non-stylesheet `link`, frames/objects/embeds, XSLT processing instructions and SVG link-rewriting animations, skips script files, and replaces unparseable documents with a notice. It writes a Readium Web Publication manifest; Windows-unsafe file names are stored encoded. Readium Navigator 2.10.0 renders in scroll mode; its frame CSP must allow inline/blob scripts, so sanitizing plus origin isolation are the controls. Readium 2.10 ignores line-length limits in scroll mode, so text is centred with side padding.
  - **PDF:** PDF.js 6.4.299 renders lazily (at most 8 pages kept rendered) with a text layer.
  - **TXT:** rendered as text nodes only, after checking the file's SHA-256 against the library record; positions use exact caret/Range measurement.
  - **Persistence:** `reading_state` and `bookmarks` tables (cascade on book removal). Progress saves carry operation IDs and expected revisions; a tab that loses a revision race adopts the current revision and saves its own position on top, since the active tab's position is the reader's latest intent. Bookmarks use client IDs as operation IDs; renames are revision-checked. Locators are validated server-side against the book's format and source hash. Opening an unread book marks it Reading, never Finished.

## Documentation layout

- **D-030 — accepted (user):** `docs/` holds planning only: product, requirements (`docs/requirements/`), design (`docs/design/`: specification, Replit brief, prototype handoff), architecture, API, database, security, testing gates, sources, parked future scope (`docs/future/`, added by D-031) and this registry. Implementation progress, experiment plans and experiment evidence are not kept in the planning pack (8 November 2026). **Exception (D-031):** `docs/design/screenshots/` may show the app as currently built, as a visual comparison against DESIGN.md.

## Version 1 focus — 8 November 2026

- **D-031 — accepted (user), from a consistency review of the planning pack:**
  - **Promise:** version 1 is comfortable reading of your own books on your Windows PC. Phone reading is not in version 1; how it could be delivered is O-014, decided after Stage 2.
  - **Audience:** the owner, then technically comfortable Windows testers. Casual readers only once a one-click launcher exists.
  - **Cloud parked:** the hosted beta's requirements, decisions and research move to [future/CLOUD.md](future/CLOUD.md) with original IDs. D-007, D-012, D-014, P-007, P-008, P-012 and the cloud parts of D-002, D-011, O-003, O-004, O-006 and O-011 are deferred.
  - **No edition layer:** code calls the local services directly. Keep the locator contracts (format, content hash, schema version) and the operation-ID/revision contracts; supersedes P-011.
  - **Reading positions vs notes:** across tabs on one PC the latest tab's position wins (as D-029). Notes and bookmarks always keep both conflicting versions.
  - **Worker network:** the D-026 gap is an accepted local exception; SECURITY.md says "deny network where the runtime supports it". Cloud workers must deny network.
  - **One archive format (closes O-010):** a single versioned archive serves full backup and restore. Restore replaces the library after validation, staging and confirmation. Import into an existing library with merge (DATA-07) moves to Next.
  - **Layouts:** narrow widths (360 px) and 200–400% zoom stay required. Orientation and safe-area handling are dropped from version 1. Touch only needs to be not broken on Windows touch screens.
  - **Success, no telemetry:** the owner uses Readnest as their only PC ebook reader for 4 weeks; at least 3 testers set it up from the README without help and report back through GitHub issues or a short check-in.
  - **Install:** clone the repository at a release tag, `npm ci`, `npm run build`, `npm start`. Testers use tagged releases, not `main`.
  - **Launch link kept:** `npm start` prints the one-use launch link and opens the default browser with it. `npm run open` gives the running app a fresh one-use link, so cleared cookies never need a restart. Reason: loopback is reachable by every Windows account and program on the PC; Host/Origin checks stop websites, only a session secret stops the rest.
  - **Migration safety:** before applying any schema migration, startup copies the database (and the prepared book files if the migration changes them) and keeps the last 3 copies. A failed migration refuses to start and explains how to roll back. This is separate from user-made backups (DATA-06).
  - **Landing page:** the GitHub README is the landing page. No hosted site or demo.

## Implementation start — 8 November 2026

- **D-032 — accepted (user)** when the owner merges the M-0001 plan. In the adoption session of 8 November 2026 the owner chose to start the repository with "Docs only, nothing copied": the frontend-only prototype is not brought into the repository and no earlier implementation is reused. The visual target is [DESIGN.md](design/DESIGN.md) with its [screenshots](design/screenshots/README.md). Where DESIGN.md is silent, the screenshots decide; differences found while building are recorded under O-013 as before. Supersedes D-028. Narrows D-015 (the identity and layout it confirmed are preserved through DESIGN.md and the screenshots). [PROTOTYPE-HANDOFF.md](design/PROTOTYPE-HANDOFF.md) is kept as history. Affects ARCHITECTURE.md, TECH-STACK.md, IMPLEMENTATION-PLAN.md and DESIGN.md.

## M-0002 planning — 19 November 2026

- **D-033 — accepted (user)** when the owner merges the M-0002 plan; closes O-007. Browser journeys are automated with `playwright-core@1.65.0` (Apache-2.0, published 5 November 2026), a development dependency only. It drives the Chrome and Edge already installed on the PC and on `windows-latest` through `channel: 'chrome'` and `channel: 'msedge'`, so no browser is downloaded. Tests stay on `node:test`; `@playwright/test` is not added, because it would be a second test runner (O-007: no overlapping tools without need). The owner's answer of 19 November 2026: "Playwright (Recommended)". Affects TECH-STACK.md and TESTING.md.
- **D-034 — accepted (user)** when the owner merges the M-0002 plan. The lawful EPUB/PDF corpus (TESTING.md) is project-authored: scripts in the repository generate every EPUB and PDF fixture (English, Arabic RTL, mixed direction, footnotes, images, a basic table, missing metadata, a text PDF, an image-only PDF, and corrupt, encrypted, DRM-marked and hostile files) from text the project wrote, under the MIT licence like the TXT fixtures. No third-party book is committed, so the usage permission is the project's own. The owner's answer of 19 November 2026: "Project-authored (Recommended)". Affects TESTING.md.

## Working defaults and supersession

Active defaults can be used unless contradicted by later instruction.

| ID | Status | Default / owning specification |
| --- | --- | --- |
| P-001 | Accepted as D-027 | Readnest name and original branding — PRODUCT.md |
| P-002 | Accepted as D-009 | EPUB/PDF/TXT scope and qualified notes — FORMATS.md, requirements/READING.md |
| P-003 | Superseded by D-006/D-011 | Old cloud-only/no-local MVP restriction removed |
| P-004 | Superseded by P-012 | Old 100 MiB/file and 1 GiB/account are not active limits |
| P-005 | Accepted as D-009 | English UI; Arabic/RTL reading tests |
| P-006 | Active | Calm green tokens, light/dark shell, light/dark/sepia reader — DESIGN.md |
| P-007 | Deferred (D-031) | Cloud polling/refresh, authoritative revisions and conflict recovery — future/CLOUD.md |
| P-008 | Deferred (D-031) | Cloud cleanup within 24 hours and backup expiry within 30 days — future/CLOUD.md |
| P-009 | Proposed | Parser/performance/recovery targets require measurements; no uptime objective — SECURITY.md, TESTING.md |
| P-010 | Active | No payments, OCR, AI, public catalogue, or hosted offline/PWA downloads in first releases. Installed local reading is included — PRODUCT.md |
| P-011 | Superseded by D-031 | No edition-aware layer; local-only conventions — ARCHITECTURE.md, DATABASE.md, API.md |
| P-012 | Deferred (D-031) | Provisional beta settings (10 accounts, 20 MiB/file, 50 MiB/account) — future/CLOUD.md |
| P-013 | Active design default | Preserve the calm green/serif bookshelf identity. Keep search/sort visible and disclose secondary filters. At narrow widths retain the book title and all reader tools; honor the selected text size and independent canvas themes. Use complete modal focus/Escape/return behavior — DESIGN.md |

## Open choices

| ID | Choice | Resolve by |
| --- | --- | --- |
| O-001 | Closed by D-029 | Readium Navigator 2.10.0 for EPUB |
| O-002 | Closed by D-025 | npm, pinned versions, Node 24 LTS |
| O-003 | Local closed by D-026; cloud part deferred (D-031) | Only if O-014 selects a hosted service |
| O-004 | Deferred (D-031) | Cloud web/worker hosting, region, monitoring/email — only if O-014 selects a hosted service |
| O-005 | Closed by D-024 | No voice feature in scope |
| O-006 | Deferred (D-031) | Measured cloud quota/headroom/retention |
| O-007 | Closed by D-025 and D-033 | `node:sqlite`, `node:test`; browser journeys with `playwright-core` on the installed Chrome and Edge |
| O-008 | Closed by D-005/D-013 | Community/portfolio and donation-only direction |
| O-009 | Narrowed by D-025 and D-031 (source install, tagged releases, launch commands, migration copies); one-click launcher open | No external DB configuration or browser-cache dependency |
| O-010 | Closed by D-031 | One versioned archive for backup and restore; merge-import is Next (DATA-07) |
| O-011 | Deferred (D-031) | Cloud backup method and recovery limits |
| O-012 | Dependency licence inventory open; narrowed by D-031 | Testers install dependencies themselves from the lockfile, so notices are needed for the repository and for third-party files copied into the build: Readium (BSD-3-Clause, bundled build-asset provenance to confirm) and PDF.js standard fonts (separate Foxit BSD-3 and Liberation GPL-2/font-exception notices). Known runtime dependencies are MIT/ISC/Apache-2.0/BSD/0BSD plus caniuse-lite (CC-BY-4.0); esbuild (MIT, build-time); Next's optional `sharp` brings libvips (LGPL-3.0-or-later) and is unused. Complete before the first tagged release |
| O-013 | Open | Reconcile the built app with DESIGN.md. Compare against [screenshots](design/screenshots/README.md); either change the app or record a design change here. DESIGN.md stays the target until each difference is resolved |
| O-014 | Open, after Stage 2 | Phone reading delivery. Candidates: (1) LAN access to the local runtime, (2) sync through the reader's own storage (for example a cloud folder they already have), (3) a hosted service as parked in future/CLOUD.md. Decide from actual use of version 1 |

## Recording new decisions

For later substantive choices record date, ID, status, reason, affected documents, and follow-up. Verify external APIs against current official documentation and installed versions.

## Pack history

- 8 November 2026 — v3.1: version 1 focus D-031; cloud parked in `future/CLOUD.md`; stale narration/cloud text removed.
- 8 November 2026 — v3.0: planning-only pack; implementation progress and experiment evidence removed (D-030).
- 3 November 2026 — scope revision D-024 and production foundation decisions D-025–D-029.
- 22 October 2026 — v2.1: user-confirmed requirements review and local/cloud scope alignment.
- 19 October 2026 — v2.0: modular documentation and proposed design/schema/API guidance, retaining original requirement IDs.
- 30 September 2026 — v1.1: application stack accepted; v1.0: initial requirements.
