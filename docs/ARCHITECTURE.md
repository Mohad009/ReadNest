# Architecture and source organization

The visual reference for the reader and library is [DESIGN.md](design/DESIGN.md) with its screenshots (D-015, D-032). Preserve that visual identity and layout while implementing the local architecture below.

## Local runtime boundaries

Version 1 is the Windows local edition only (D-031). The parked cloud design is in [future/CLOUD.md](future/CLOUD.md); local code must not import cloud services or need cloud configuration.

| Boundary | Windows local |
| --- | --- |
| Identity | One profile; protected loopback session from a one-use launch link (D-025, D-031) |
| Metadata | App-managed SQLite (`node:sqlite`, D-025) |
| Publication bytes | Private application data directory on the PC |
| API | Loopback Next.js Route Handlers behind the `server.ts` Host/Origin/session gate |
| Jobs | Durable local jobs and isolated per-job worker processes (D-026) |
| Concurrency | Same-PC persistence and multiple-tab revisions |
| Recovery | Full backup/restore with one versioned archive (DATA-06); migration copies (LOC-08) |

Keep database/filesystem access and the session check outside browser bundles. The browser handles interaction. Parsing runs outside ordinary web requests, untrusted book content is isolated, and resource use is bounded under [SECURITY.md](SECURITY.md).

Readium Navigator renders EPUB, PDF.js renders PDF, and TXT renders as plain text nodes (D-029). Use adapters that declare actual capabilities rather than assuming one engine supports every format.

## Services and contracts

There is no edition-abstraction layer (D-031): route handlers call the local services directly. Two contracts are shared across the code and are kept stable because stored data and backups depend on them:

- **Locators:** format, immutable content hash, locator schema version, and format-specific position.
- **Mutations:** operation IDs for retry safety and expected revisions for updates.

The server resolves the single profile itself; never let client-supplied IDs or paths select a storage root. Persistent data lives in the data directory, outside browser cache and build output. Use versioned schemas, immutable source hashes, safe internal resource IDs, and durable jobs (D-025/D-026).

## Import flow

Validate local session → reserve disk/job budget → stage selected files → enqueue isolated validation/preparation → commit complete disk resources and metadata → mark ready → report actual state.

Workers reserve additional allowed budget before writing generated resources. If resources exceed the remaining disk/job budget, stop before publishing ready, fail clearly, clean staged data, release reservations, and preserve existing books/notes. Parser expansion limits are upper bounds, not permission to exceed available disk.

Finalize, retry, cancellation and cleanup must be idempotent. A manifest is usable only after complete preparation. No untrusted parser runs in an ordinary import request.

## Reading and persistence

1. The service verifies the local session and the book's ready state.
2. It returns a private manifest and a per-open read grant; no application credentials enter publication content (D-029).
3. The browser adapter restores the source-versioned content locator.
4. Mutations carry operation IDs and expected revisions from the first persisted progress/bookmark implementation.
5. The service validates scope/revision, commits transactionally, and returns acknowledgement/new revision. Saved to this PC means a durable disk commit.
6. Across tabs, the latest tab's reading position wins (D-029). Conflicting note and bookmark edits keep both versions for the reader to resolve (D-031).

Deletion is checked at resource delivery: the per-open read grant is rechecked on every request, so an open reader loses access immediately (D-029).

## Backup and restore

One versioned archive format covers originals, metadata, annotations, bookmarks, positions, collections and preferences (DATA-06). Restore validates and stages the whole archive, asks for confirmation, then replaces the library; the existing library stays intact if anything fails. No imported credentials, sessions, grants or queued operations become authority. Import into an existing library with merge is Next scope (DATA-07).

Schema migrations are protected separately: before migrating, startup copies the database (and changed prepared files) and keeps the last 3 copies (LOC-08).

## Reader adapter contract

Define a common typed interface for open/dispose, table of contents, navigate, current locator, search, preferences, bookmark navigation, and selections/annotations. Each adapter declares capabilities for honest UI controls.

EPUB locators use a stable publication reference plus quote/context fallback; TXT normalized text offsets plus quote/context; PDF bookmarks page identity and relative position. Never use viewport page numbers as universal positions.

## Source layout

The application lives in `web/` (D-025). Paths below are relative to `web/`.

```text
server.ts              # Loopback gate: Host, Origin, launch link and session (D-025)
app/                   # Pages, layouts and Route Handlers
src/
  components/          # Shared accessible primitives
  features/
    library/
    imports/
    reader/adapters/
    annotations/
    backup/
  lib/
    contracts.ts       # Locator, mutation/revision and archive schemas
    local/             # Server-only profile/session, SQLite and migrations, files, jobs
  styles/
worker/                # Isolated preparation entry points; separate process boundary (D-026)
tests/
  fixtures/            # Lawful and hostile fixtures; no private books
  integration/
  e2e/
```

The repository root holds `AGENTS.md`, `README.md`, `docs/` and `web/` (no `design-reference/`, D-032), plus the workflow's files (`docs/workflow/`, `scripts/wf`, `tests/acceptance/`). Do not create separately deployed services. Migrations, startup and job processing are application-managed. LAN/public serving is outside the version 1 contract.

## Failure handling

Use explicit import/job states, durable pending changes, bounded retries and cleanup. Disk-full/permission errors, stopped runtimes and failed migrations preserve existing data. Reader failures return safely to the library. A missing or expired session shows how to get a fresh link (`npm run open`) without losing pending edits.
