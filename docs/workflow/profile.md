---
record: profile
project: ReadNest
workflow_version: v2.19.11
approval_mechanism: owner-merge
approval_label: owner-merge
coordinator: Mohad009
owners: []
measure: The owner reads their own EPUB, PDF and TXT books in Readnest on their Windows PC, and after closing everything and starting it again each book reopens where they stopped.
client_measure:
readiness: Ready
required_checks: [result]
permitted_assumptions: []
setup_budget_days: 2
---
# Project profile

## Purpose
Readnest is a free, ad-free, open-source browser reader for the reader's own DRM-free ebooks (EPUB, PDF, TXT), running on their own Windows PC with dependable resume (D-031). First user: the owner, reading their own books. Then technically comfortable Windows testers who can install Node and follow a README. Casual readers only once a one-click launcher exists.

Problems solved: comfortable, private reading without ads, accounts or paid features; reliable continuation (positions, bookmarks, notes survive restarts and browser-cache clearing); full backup/restore.

Success, without telemetry (D-031): the owner uses Readnest as their only PC ebook reader for 4 weeks; at least 3 testers set it up from the README without help and report back through GitHub issues or a short check-in.

**Measure** (also `measure:` above): the owner reads their own EPUB, PDF and TXT books in Readnest on their Windows PC, and after closing everything and starting it again each book reopens where they stopped. Checked by: `npm start`, open a book, read, stop the runtime with Ctrl+C, `npm start` again, reopen the book.

## Owner's words
- 2026-11-08, in the adoption session: "implement this project by using this D:\agent-workflow." Settled: the agent-workflow governs implementation of the planning pack in `docs/`.
- 2026-11-08, adoption choices (answers to the agent's questions): repository **Mohad009/ReadNest** under the owner's own account (D-027 spells it `Mohad009/Readnest`; GitHub names are case-insensitive and the config uses D-027's spelling); start **"Docs only, nothing copied"**, so neither `D:\FreeRead2\design-reference\` nor its `web/` is brought in (the visual reference is `docs/design/DESIGN.md` plus its screenshots; see *Starting position*); checkpoint **"Each milestone"**; this session **"Setup + plan M1, then stop"**.
- 2026-11-19, starting M-0002 ("merged, start milestone 2"), answers to the agent's questions: browser-journey tooling **"Playwright (Recommended)"** (D-033, closes O-007); EPUB/PDF corpus **"Project-authored (Recommended)"** (D-034); workflow version **"Upgrade first (Recommended)"**, so M-0002's first task, T-0008, moves the pin to the newest release (v2.19.11), since `procedures/operate.md` makes an upgrade a task under an authorised milestone. The owner added: "i was using this D:\agent-workflow", the workflow checkout the upgrade runs from.
- 2026-11-24, after M-0002's acceptance: "What is next? Hiw many milestones left to finish this project?", then, to the agent's offer to draft the M-0003 plan in the forecast order (M-0003 before M-0004): "Yes. Also put all the milestones and task in the github issue". Settled: M-0003 is planned next, as forecast below.
- 2026-12-02, after M-0003's acceptance: "M-0004." Settled: M-0004 is planned next, as forecast below, with T-0021 and T-0022, which the owner moved to it on 1 December 2026.
- Earlier owner decisions are recorded with dates in `docs/DECISIONS.md` (D-024, D-027, D-028, D-030, D-031 are marked "accepted (user)") and `docs/reviews/2026-10-24-requirements-clarification.md` (Q1 "only reading").

## Scope
Governing planning pack, in this precedence: `docs/DECISIONS.md` (accepted decisions are the plan of record) → requirements (`docs/requirements/LOCAL.md`, `READING.md`, `ACCOUNTS-LIBRARY.md`, `SYNC-DATA.md`) → `docs/PRODUCT.md`, `ARCHITECTURE.md`, `TECH-STACK.md`, `DATABASE.md`, `API.md`, `SECURITY.md`, `FORMATS.md`, `TESTING.md` → `docs/design/DESIGN.md` → `docs/IMPLEMENTATION-PLAN.md` (delivery order). Reference only, no authority: `docs/COMPETITORS.md`, `docs/SOURCES.md`, `docs/reviews/`, `docs/design/PROTOTYPE-HANDOFF.md`, `docs/design/screenshots/`. Parked, gates nothing: `docs/future/CLOUD.md`.

Included (version 1, Windows local edition): Stage 1 reader foundations and Stage 2 usable local edition as listed in `docs/IMPLEMENTATION-PLAN.md`; MVP requirement IDs LOC-01–09, UPL-01/03–09, LIB-01–06, READ-01–10, ANN-01–05, DATA-01/04/05/06, OPS-03.

Excluded: read-aloud/narration (D-024); hosted cloud, sync, accounts, PWA (parked, D-031); phone reading (O-014, decided after Stage 2); native mobile apps, public catalogue, sales, DRM removal, OCR, AI features, payments/subscriptions/entitlements (PRODUCT.md); macOS/Linux and one-click launcher; Next/Later IDs (LIB-07, ANN-06, DATA-07, fixed-layout EPUB and other formats).

Constraints: Windows 10 x64 with current Chrome/Edge is the only first target (D-024); Node 24 LTS; npm with committed lockfile and versions at least ten days old (D-025); no external database or cloud configuration; MIT for original code (D-010); no edition-abstraction layer (D-031).

## Starting position
New project. The repository holds only the planning pack (`docs/`) and this workflow's scaffold; there is no application code yet.

`docs/` refers in several places to a frozen prototype in `design-reference/` (D-015, D-028, ARCHITECTURE.md, TECH-STACK.md, PROTOTYPE-HANDOFF.md). By the owner's choice on 2026-11-08 it is **not** in this repository. The visual target is `docs/design/DESIGN.md` with `docs/design/screenshots/`. Recording that change in `docs/DECISIONS.md` is a governing change for the owner (proposed as D-032 in the first milestone's plan).

An earlier implementation exists outside this repository (`D:\FreeRead2`, commits of 3 November 2026, written to the pre-D-031 pack). It is not a source and is not copied (owner's choice above).

## Product expectations
Journeys (in delivery order): start the local runtime and land in the library signed in → import EPUB/PDF/TXT → open and read with themes and controls → resume exactly where you left off → bookmarks, highlights, notes → library organisation (collections, statuses, search) → export and full backup/restore.

Visual direction: DESIGN.md. Calm green, book-centred, semantic tokens for a light/dark shell and a light/dark/sepia reader canvas, visible 2 px focus ring, no decorative gradients. Accessibility: WCAG 2.2 AA for the application UI; keyboard, screen readers, 200–400% zoom, 360 px narrow width. Languages: English UI; Arabic/RTL and mixed-direction book content are mandatory test cases. Devices: Windows 10 x64 desktop, Chrome and Edge; touch must not be broken.

No client design system and no separate client: the owner is the client. `client.*` is left unset.

## Technical context
Confirmed (D-025, D-026, D-029; TECH-STACK.md, ARCHITECTURE.md): a standalone `web/` app with Next.js 16.4.6 App Router, React 19.2.9, TypeScript 5.9.3 and Tailwind 4.3.3, served by a custom `server.ts` on 127.0.0.1 under Node 24 LTS with native type stripping. The loopback gate checks Host, Origin and a session from a one-use launch link. Persistence is `node:sqlite` (WAL/FULL, migrations under `user_version`) plus files under `%LOCALAPPDATA%\Readnest` (`READNEST_DATA_DIR` override). Book preparation runs as one Node process per job under the permission model. Readers: Readium Navigator 2.10.0 for EPUB, pdfjs-dist 6.4.299 for PDF, text nodes for TXT, inside a separate-origin frame (`localhost`) with revocable per-open read grants. Tests: `node:test`.

Components and allowed dependencies (ARCHITECTURE.md *Source layout*):
- `web/server.ts`: the gate. It owns Host/Origin/session and starts Next.
- `web/src/lib/local/`: server-only profile, session, SQLite, migrations, files and jobs. It is never imported by client components.
- `web/src/lib/contracts.ts`: locator, mutation/revision and archive schemas, shared by client and server.
- `web/app/` route handlers call `src/lib/local` services directly (no edition layer).
- `web/worker/`: isolated preparation entry points. It talks to the app only through job files/database rows, never by import into a request handler.
- `web/src/features/*`: UI.

Checks enforcing them: `none yet`. The first milestone adds lint (`eslint`, including a restricted-import rule keeping `src/lib/local` and `node:*` out of client code) and `tsc --noEmit`. Reviewers check every change against this list.

Unresolved technical choices: dependency licence inventory (O-012, before first tag). Browser-journey tooling is `playwright-core` (D-033).

## Authority
- Governing sources: the planning pack listed under *Scope*, this profile, milestone records, design records under `docs/specs/`, `docs/workflow/acceptance.json` and the acceptance tests under `tests/acceptance/`. All are classified governing or acceptance-test in `docs/workflow/config.json`, so a change to them waits for the owner's merge.
- Decision owner: Mohad009, for every reserved decision (product scope, requirements, decisions in DECISIONS.md, accepted findings, releases, workflow settings).
- Delegated to the agent: reversible implementation details inside an authorised milestone (internal module layout, naming, test structure, choice of routine dev tooling that does not overlap existing tools, per TECH-STACK.md *Boundaries*), task breakdown within a milestone's scope.
- Reserved: anything that changes a requirement, a decision, an acceptance test, the dependency pin policy, the licence, supported platforms, or the workflow configuration; adding a runtime dependency not named in D-025/D-029 (a reviewed plan or task names it first).
- **Approved deviation (one account):** there is no worker account. The agent works with the owner's GitHub account `Mohad009`, so GitHub cannot tell the agent's actions from the owner's. Enforced mode is unavailable. Approval is owner-merge: the owner's own merge of a pull request is the approval, and nothing proves who merged (POLICY § 7 deviation chosen at adoption, 2026-11-08).
- Lifecycle authority: there is no deployment. Releases are git tags that only the owner creates (`release_authority` in each milestone). Incidents and maintenance follow `procedures/operate.md` defaults.

## Delivery
Verification commands, run from the repository root once the first milestone's first task lands:
- fast (`checks.fast`, `scripts/wf precheck`): `npm --prefix web run lint`, `npm --prefix web run typecheck`, `npm --prefix web test`
- full (`checks.full`): `npm --prefix web run build`, `node --test tests/acceptance/`
- CI: `.github/workflows/ci.yml`, shaped on the workflow's `templates/github/project-ci.yml`, with product jobs on `windows-latest` (worker isolation must be proven on Windows, SECURITY.md). Its `result` job is the one required check (`required_checks: [result]`). `wf ci` is the workflow's own check (`.github/workflows/wf-ci.yml`).

Review and approval: owner-merge with checkpoint **milestone**. The agent merges a task's pull request only when `wf ci` reports `merge: agent` and `result` passed. Independent review runs in a separate context (`.claude/agents/independent-reviewer.md`). The agent stops at the end of each milestone until the owner tries it and accepts it. Governing, acceptance-test and workflow changes always wait for the owner's merge.

Trial walkthrough: the build the owner is given is a local production build from the milestone's candidate commit on the owner's Windows PC: `npm --prefix web ci`, `npm --prefix web run build`, `npm --prefix web start`. It is never `next dev`. Demo data: the lawful fixtures under `web/tests/fixtures/`, imported by the walker into a throwaway `READNEST_DATA_DIR`, never the owner's real data folder. Languages: English UI, with Arabic/RTL fixture content. Screen sizes: desktop (1280 px) and narrow (360 px), plus 200% zoom.

Milestones (forecast, revised as work teaches; only an authorised milestone record grants authority):
1. **M-0001**: start Readnest from the command line, import a TXT book, read it, and resume at the same passage after restarting. Needs: the plan merged.
2. **M-0002**: EPUB and PDF import and reading in the isolated content frame, with contents, controls, themes, Arabic/RTL (Stage 1 remainder). Needs: M-0001 accepted.
3. **M-0003**: bookmarks, highlights/notes, in-book search, footnotes, multi-tab conflicts (Stage 2). Needs: M-0002.
4. **M-0004**: library completeness (grid/list, collections, statuses, metadata editing, deletion with revocation). Needs: M-0002.
5. **M-0005**: export, full backup/restore, migration copies, offline validation, README and the local release gate; first tag by the owner. Needs: M-0003, M-0004.

## Quality expectations
| Expectation | Acceptance condition | Evidence method | Responsible role | Required stage |
|---|---|---|---|---|
| Local boundary | Wrong Host, cross-site Origin, missing/expired session and path escapes are refused | automated integration tests | implementer, reviewer | verify |
| Saved to this PC is true | The label appears only after a durable commit; failures say so | automated + trial walk | implementer, walker | verify / accept |
| No silent data loss | Failed import/migration/restore leaves existing data intact | automated failure-injection tests | implementer, reviewer | verify |
| Untrusted content contained | Hostile fixtures cannot script, escape paths or exhaust bounds | automated security corpus | implementer, reviewer | verify |
| Accessibility | Keyboard, focus, named controls, contrast, 360 px, 200–400% zoom | inspection + trial walk | walker, owner | accept |
| Honest capabilities | Unsupported controls are hidden or explained per format | review + trial walk | reviewer, owner | accept |

No model behaviour affects the product.

## Operations
No hosted environment and no deployment: the user runs the runtime on their PC. Migrations are application-managed with copies before each one (LOC-08, Stage 2). Support is through GitHub issues (OPS-03). Rollback means the previous release tag plus a migration copy. Monitoring and incident contacts: not applicable until the first tagged release; then the owner triages issues. The maintenance milestone is chosen after release.

## Execution
Tools: Claude Code in VS Code (model Claude Opus 5.5) on Windows 10 Home 10.0.19045; Node v24.22.1; npm 11.17.0; git 2.45.2.windows.1. GitHub CLI `gh` is installed and logged in as `Mohad009` (pull requests #3 to #16 were opened with it). Assisted mode only. The runner is not adopted.

Accounts: owner and agent both use GitHub `Mohad009` (one account; see *Authority*). Single clone `D:\ReadNest`.

Delegation: independent review with the Claude Code subagent `.claude/agents/independent-reviewer.md` (a fresh context), trial walks with `.claude/agents/trial-walker.md`.

App verification: tests start `web/server.ts` with a temporary `READNEST_DATA_DIR`, a free port and no browser launch. There are no accounts or secrets. Test effects stay inside the temporary data directory. Never point a test at `%LOCALAPPDATA%\Readnest`.

Limits: per task, at most 3 CI retries of the same failing check before stopping with a handoff. Usage is reported where the harness shows it, otherwise recorded as unknown.

## Workflow configuration
Adopted `Cazy00/agent-workflow` v2.19.0 at `1a173c3444eb46f84cff863d6ebb3644d1745e6a` (the scaffold recorded the `channels` tag on the same commit; relabelled to the release tag). Approval owner-merge, checkpoint milestone, no auto-merge, no defer-to-acceptance, no second reviewer model, no client page. `review.same_vendor: separate-session` (the owner's choice, 15 November 2026): a review by a fresh Claude session, a new process such as `claude -p` with none of the implementer's conversation, counts as the independent review; a subagent or a resumed session does not. `review.deep_paths`: `web/server.ts`, `web/src/lib/local/**`, `web/worker/**` (the gate, storage and the worker). Classification additions: the governing planning pack, `web/**` as production, `.gitattributes` and `THIRD-PARTY-NOTICES.md` as production. Approved deviation: one account. Setup budget: 2 days. Optional tooling (graphify, Spec Kit) not adopted. `roles.implementer.model: sonnet` (the owner's choice, 28 November 2026, after a review of the sessions to 24 November): with `null` the implementer helpers inherited the session's Opus, and from T-0012 on they were the largest single use of tokens. A deep task keeps `xhigh` effort, its deep review and its one fix check. The session rules that came out of the same review are in `CLAUDE.md`, *Session economy*.

## Unknowns
- Whether the GitHub repository will be public or private. Required before: setup step 5 (rulesets need public or Pro), and before the first CI run (GitHub-hosted Windows minutes on a private repository are billed at 2×).
- `gh` installation and login. Required before: the first pull request (the plan of M-0001).
- Dependency licence inventory (O-012). Required before: the first tagged release (M-0005). The notices file starts in M-0001.
- Performance targets on the owner's hardware (P-009). Required before: M-0005 acceptance.
- Reconciliation of `design-reference/` references in the pack (proposed D-032). Required before: implementing M-0001's UI task (T-0004).
