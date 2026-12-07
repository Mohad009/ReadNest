# Testing and release acceptance

Use a lawful corpus with recorded usage permission: EPUB/TXT, Arabic RTL and mixed direction, footnotes/images/basic tables, missing metadata, text PDFs, scanned PDFs, corrupt/protected files, and malicious archive/HTML/backup fixtures. The corpus is project-authored (D-034): scripts under `web/tests/fixtures/` generate it from the project's own text. Browser journeys run on the installed Chrome and Edge with `playwright-core` under `node:test` (D-033). Requirements are specifications, not completed tests.

## Release gate

MVP library/reading/annotation behavior and LOC/DATA requirements gate the Windows local release. Next/Later work, parked cloud requirements ([future/CLOUD.md](future/CLOUD.md)) and retired payment workflows are not release gates.

| Test | Required evidence |
| --- | --- |
| Local installation | Follow the GitHub instructions from a release tag on supported Windows (clone, `npm ci`, `npm run build`, `npm start`); the browser opens signed in; stop and start again |
| Session recovery | After clearing browser cookies, `npm run open` restores access without restarting the runtime; a used launch link cannot be reused |
| Local persistence | Books, settings, notes, collections and positions survive browser cache clearing and runtime restart |
| Local boundary | Host/origin/session checks block hostile sites, book frames and requests without a session (another Windows account, plain HTTP clients); file paths cannot escape the private data root |
| Happy path | Import each supported format → process → open → navigate → save → close/reopen, with Saved to this PC only after durable commit |
| Import failures | Corrupt/protected/oversized files, cancellation, crash, concurrency, disk full and retries preserve prior data and clean staging |
| Reader/locators | Readable order, navigation and passage identity survive reflow, window resizing, fonts, restart and backup restore |
| Tabs | Two tabs: the latest tab's reading position wins; conflicting note edits keep both versions; retry is idempotent and stale tabs cannot revive deleted items |
| Security corpus | Script/resources, traversal/symlinks, bombs, imported IDs/credentials and invalid API requests remain contained |
| Accessibility | Core flows work with keyboard/screen readers, zoom, focus and actual theme contrast |
| Narrow widths | Library and reader work at 360 px wide and at 200–400% zoom without horizontal page scrolling |
| Local offline | After installation, import/read/search/note/export/backup/restore with internet disconnected |
| Backup/restore | A full backup restores originals/notes/locations/collections/preferences on a fresh install; failed or incompatible restore leaves the existing library intact; restore warns before bringing back deleted books |
| Migrations | Before a migration, a database copy is made and only the last 3 are kept; a failed migration refuses to start and the documented rollback (previous tag + copy) works |
| Performance | Actual dataset, PC hardware and browser recorded |

All MVP requirements must pass or be explicitly revised through the decision log. No unresolved high/critical security finding, known data-loss defect or silent anchor reassignment is acceptable. Publish tested OS/browser/format limitations and support/recovery instructions.

A harness, screenshots, mock service or documentation-only review is not release evidence. Keep a requirement-to-check map using the original IDs. Optional sponsorship setup is not a release prerequisite.

## Success after release

Release acceptance proves the software works; success is measured separately and without telemetry (D-031): the owner uses Readnest as their only PC ebook reader for 4 weeks, and at least 3 testers set it up from the README without help and report back through GitHub issues or a short check-in.

## Performance targets and workload

Targets below are provisional engineering measurements, not service promises. Document Windows hardware and browser versions.

| Measure | Proposed target / dataset |
| --- | --- |
| Library useful view | p95 ≤ 3 seconds with a 1,000-book metadata fixture |
| Processed 10 MiB EPUB first content | p95 ≤ 3 seconds, excluding import/processing |
| Processed 20 MiB PDF first page | p95 ≤ 5 seconds |
| Already loaded page/section interaction | p95 ≤ 200 ms |
| Normal supported 20 MiB file processing | p95 ≤ 30 seconds, within parser/disk budgets |

Start concurrency checks with two tabs and bounded parallel imports.

## Reliability, cleanup and recovery

- Availability depends on the user's running runtime; there is no uptime objective.
- Test durable jobs, bounded retries, idempotent mutations, stopped-runtime recovery and transactional ready publication.
- Validate full backup/restore, disk-write failures and migration failure recovery before release. Browser storage and a note export alone are not a full backup.
- Verify that deletion cleanup completes while the runtime runs and resumes after restart.

## Accessibility and compatibility

- Target WCAG 2.2 AA for application navigation/interface; validate contrast, keyboard, screen readers, scaling and reduced motion. Imported books may have their own accessibility defects.
- First target: Windows 10 x64 with current Chrome/Edge (D-024); document tested browser versions. Other browser/OS combinations require their own evidence before support claims.
- Inspect UI at 360 px and desktop widths, 200–400% zoom, English/Arabic mixed content, light/dark shell and light/dark/sepia reader where applicable. Orientation and safe-area handling are not version 1 checks (D-031). Touch must not be broken on Windows touch screens; it is not a fully tested journey.
- Reading remains usable if fullscreen or persistent browser-storage APIs are unavailable.

## Evidence and test placement

Domain checks cover locator mapping, revision/conflict decisions, import identity and state transitions. Integration checks cover durable persistence/migrations, Windows isolation, the session gate, exports, backup/restore and deletion. Browser journeys cover actual selections, responsive themes, save labels and resume.

Record actual commands, versions, environment, fixtures and outcomes. Checks on the frontend-only visual reference do not establish format, isolation, persistence or release acceptance. Documentation link/ID/consistency checks are distinct from runtime tests.

| IDs | Owning specification |
| --- | --- |
| LOC | [LOCAL.md](requirements/LOCAL.md) |
| UPL, LIB | [ACCOUNTS-LIBRARY.md](requirements/ACCOUNTS-LIBRARY.md) |
| READ, ANN, TTS | [READING.md](requirements/READING.md) |
| DATA, OPS-03, PAY | [SYNC-DATA.md](requirements/SYNC-DATA.md) |
| ACC, SYNC, OFF, DATA-02/03, OPS-01/02, cloud parts of UPL-02/03 | [future/CLOUD.md](future/CLOUD.md) — parked, not gates |

PAY-01 is optional external support; PAY-02 excludes paid plans and PAY-03 is retired. Preserve their IDs for history without implementing billing. Test failure and recovery for every behavior included in the active stage.
