# Hosted cloud beta — parked

Status: **parked by D-031 (8 November 2026).** Nothing in this file gates a release, and no cloud work is scheduled. It keeps the hosted-beta requirements, decisions and research written before D-031, with their original IDs, so they can be reused if open choice **O-014 (phone reading delivery)** selects a hosted service. If O-014 selects something else (LAN access to the local runtime, or sync through the reader's own storage), rewrite or retire this file then.

The local edition does not depend on anything here. Local code must not import cloud services or require cloud configuration.

## Former product scope

| Concern | Hosted cloud beta (as planned before D-031) |
| --- | --- |
| Start | Visit the hosted site and sign in |
| Identity | Supabase account and owner-scoped data |
| Persistence | Supabase PostgreSQL and private Storage |
| Connectivity | Online synchronization with reconnect recovery; full offline/PWA downloads deferred |
| Continuation | Online cross-device reading positions |
| Capacity | Provisional invitation, per-user and shared-project limits |
| Availability | Experimental service; no uptime guarantee |

- Local and cloud libraries were to be independent (D-011). Signing in never uploads local files; transfer is a deliberate export/import (DATA-07) that obeys cloud quotas.
- Provisional limits (P-012): 10 invited accounts, 20 MiB/source file, 50 MiB/account for originals plus retained derived resources, 10 files/batch. At 50 MiB/account an account holds roughly 2–5 books.
- Cloud operational analytics would avoid titles, passages, notes and individual reading histories.
- Restricted operators see operational metadata, not book/note content. Exceptional support access requires explicit authorization, a documented reason and an audit record.
- Hosted browser matrix: desktop Chrome, Edge, Firefox and Safari; Android Chrome; iPhone/iPad Safari.

Deferred decisions: D-002 (Supabase part), D-007, D-011, D-012, D-014, P-007, P-008, P-012; open choices O-003 (cloud part), O-004, O-006, O-011. See [DECISIONS.md](../DECISIONS.md).

## A. Accounts and sessions

- **ACC-01:** Sign up, sign in, sign out, verify email, and recover access using a maintained authentication service. Proposed baseline: verified email and password; social login optional later.
- **ACC-02:** Account settings, a list of active sessions, and a way to revoke other sessions. Recovery responses must not reveal whether an email is registered.
- **ACC-03:** Preserve the intended destination after sign-in and handle expired sessions without discarding pending local changes.
- **ACC-04:** Separate local data by account. Switching accounts or signing out must not expose another person's books or notes. Clear locally cached private content on sign-out after addressing unsynced changes.
- **ACC-05:** Require fresh authentication for account deletion and sensitive account changes.

Acceptance: two accounts in separate sessions cannot access each other's records, files, book resources, search results or exported data, including by guessing identifiers.

## B. Uploads and capacity

- **UPL-02 (cloud part):** Provisional settings as P-012. Enforce byte limits server-side and show them before upload. Measure the full free deployment before invitations; lower settings with a recorded reason if needed. The project shares provider storage/DB/egress limits. Pause registrations/uploads before exhaustion, with conservative headroom for existing readers, notes/sync, exports and deletion. No pay-as-you-go billing or sponsorship income is assumed.
- **UPL-03 (cloud part):** Reserve account and shared-project capacity atomically across concurrent uploads/imports/retries. Charge originals and retained derived resources; project budgets also cover quarantine, staging, temporary exports, database growth, egress and job headroom. Reserve permitted derived growth before writes. If capacity cannot be reserved, fail before ready publication, clean staging and release reservations; never exceed quota silently or remove existing books/notes. Show charged usage, pending reservations and recovery guidance.
- **LIB-06 (cloud part):** Cloud active-storage cleanup completes within 24 hours, with scheduling verified before invitations.

Upload flow: authenticate owner → check invitations/shared capacity → reserve per-user and project budgets → issue scoped quarantine upload → finalize ownership/size/hash → queue isolated validation/preparation → publish private resources/metadata atomically → mark ready → client polls. Large files go direct to private storage, not through a Server Action body.

## G. Synchronization and conflicts

- **SYNC-01:** Synchronize library metadata, collections, bookmarks, annotations, reading progress and reader preferences. Keep device-specific settings local to each device.
- **SYNC-02:** Server state is authoritative for acknowledged changes; locally queue unacknowledged operations with unique IDs. Retry reconnects without duplicate notes/bookmarks. Implement alongside the first synchronized progress.
- **SYNC-03:** Every mutable record carries a service-authoritative revision. Reject stale updates rather than silently overwriting newer versions.
- **SYNC-04:** For divergent reading positions across devices, offer Resume from other device or Keep this position when appropriate. Do not equate furthest location with latest intent. (Tabs on one PC use latest-tab-wins instead; see LOC-05.)
- **SYNC-05:** Merge independent annotations by ID. Preserve both versions of concurrent same-note edits. Use deletion tombstones so disconnected clients cannot resurrect deleted content.
- **SYNC-06:** Service revision/order is authoritative, not client clocks. Device labels and timestamps assist the user.
- **SYNC-07:** Refresh on book open, focus, reconnect and active polling. Proposed target: acknowledged changes visible on another active device within 10 seconds under recorded conditions.
- **SYNC-08:** Pause sync on expired authorization and request sign-in. Preserve pending edits for the same account until it returns or the user explicitly exports/discards them.

Acceptance: two devices edit one note, diverge reading positions, delete while disconnected, retry and reconnect with an incorrect clock. No silent note loss, wrong-account delivery or stale resurrection.

Tombstone compaction needs a defined maximum offline replay window and minimum sync generation; older clients fetch a fresh snapshot rather than replaying stale state.

## H. Hosted offline and PWA

- **OFF-01:** The hosted service does not advertise complete offline reading. Loaded resources may remain usable and pending edits survive transient loss where browser storage is available.
- **OFF-02 — Next:** Download for offline reports downloading, available, failed and removed.
- **OFF-03 — Next:** Cached books/metadata usable offline with queued changes. Cloud deletion cannot remotely erase a disconnected device's copy before reconnect.
- **OFF-04 — Next:** Optional installable PWA where supported.
- **OFF-05 — Next:** Show offline-cache usage and remove copies; handle quotas/eviction. Browser cache is not a backup.
- **OFF-06 — Removed:** offline narration (D-024).

## I. Cloud data control

- **DATA-02:** Account deletion requires fresh authentication and explicit confirmation. Immediately revoke sessions and further file/resource access, including pre-issued delivery links; cancel/fence jobs. Delete primary files, extracted text, covers, indexes, annotations and jobs within 24 hours.
- **DATA-03:** Proposed backup expiry at most 30 days after deletion. Verify the actual backup method/expiry and publish it. Cloud restore reapplies current deletion records so data cannot reappear.
- **DATA-07 (cloud target):** Deliberate import into an explicitly selected cloud account, revalidating archives/books, ownership, source/locator compatibility and quota. No implicit upload or silent merge. See DATA-07 in [SYNC-DATA.md](../requirements/SYNC-DATA.md).

## J. Hosted operations

- **OPS-01:** Restricted operational views for failures, latency, storage, transfer, capacity, account state and errors. Operator MFA and audited privileged actions; no routine book/note content access.
- **OPS-02:** Retry/quarantine failures, suspend abusive accounts with reasons, configure quotas/rate limits and pause admissions/uploads without raw database edits. Do not enable pay-as-you-go billing.

## Security and privacy

- TLS, private buckets, encrypted storage/backups as verified for the chosen deployment, least-privilege roles and secret management. Every metadata, manifest, resource, search, export and download request checks the current authenticated owner and account/book/session state.
- Keep privileged Supabase credentials out of browser bundles. Enable and test RLS/private Storage policies; privileged worker/server paths still enforce ownership explicitly. Test direct SDK/storage requests with two owners.
- Signed URLs must not become permanent public links; expiry alone does not satisfy immediate deletion/session revocation. A deleted account/book fences queued and in-flight processing.
- Cloud workers must deny network access (D-031); the local D-026 exception does not carry over.
- Cloud books are private but not end-to-end encrypted, because processing services access content.
- Metadata and original source files need a verified zero-spend backup and restore drill. Keep deletion records recoverable independently of a data snapshot and reapply them before serving restored data.
- Before launch settle deployment region, privacy/retention wording, upload terms, third-party disclosures and a rights/abuse process.

## Database and API (cloud parts)

- Supabase PostgreSQL/Auth; reviewed migrations; RLS on exposed tables, deny by default. Same-owner compound constraints. Additional entities: DeviceSession (owner, device label, session reference, last seen, revoked) and AuditEvent (actor, action, target, timestamp, reason; no book/note body). Accounts track charged/remaining/reserved bytes and shared project headroom.
- Routes: GET /me/sessions, DELETE /me/sessions/{id}, DELETE /me, and upload preparation returning scoped upload instructions only after account and shared-capacity reservation. Errors include quota_exceeded and capacity_reached.

## Zero-spend deployment

Use Supabase Free and supporting services without enabled pay-as-you-go billing. First choose web hosting, isolated workers/durable jobs, database/auth/email, source/metadata backups, monitoring and egress that work together at zero spend. If no safe free solution is proven, keep the hosted beta unreleased.

Free infrastructure snapshot, 22 October 2026:

- [Supabase pricing](https://supabase.com/pricing): Free advertised 1 GB file storage, 500 MB database, 5 GB egress plus a separate 5 GB cached egress allowance, and inactivity pausing after one week. These are shared project resources, not per-user allowances.
- [Supabase upload limits](https://supabase.com/docs/guides/storage/uploads/file-limits): Free global maximum file size 50 MB at review time.
- [Supabase billing](https://supabase.com/docs/guides/platform/billing-on-supabase), [egress](https://supabase.com/docs/guides/platform/manage-your-usage/egress), [Auth](https://supabase.com/docs/guides/auth), [Storage](https://supabase.com/docs/guides/storage).
- [Firebase pricing](https://firebase.google.com/pricing) and [storage billing requirements](https://firebase.google.com/docs/storage/faqs-storage-changes-announced-sept-2024): object storage requires Blaze and a linked billing account even for no-cost usage.

Inactivity pausing conflicts with the 24-hour cleanup target; resolve before any invitation.

## Testing (cloud gates)

| Test | Required evidence |
| --- | --- |
| Cloud isolation | Two owners cannot cross-access via UI/API/RLS/direct SDK/Storage/ranges/covers/exports, including privileged paths |
| Cloud sync | Two devices, incorrect clock, divergent progress, same-note edit, reconnect and deletion races pass from first sync release |
| Cloud capacity | Account + shared reservations, derived overflow and repeated exports work safely; admissions pause while retaining headroom |
| Cloud revocation | Previously issued manifest/resource/range/original/export links deny fresh access after deletion/session revocation; late jobs cannot republish |
| Cloud data exit | Exports, fresh-auth deletion, cleanup deadlines, backup expiry and deletion replay after restore verified |
| Cloud recovery | Real source-object and metadata backups restore permissions/data consistently at zero spend |

Hosted trials use a 20 Mbps / 100 ms network profile plus slow-network/reconnect tests. Proposed recovery objectives: at most 24 hours lost data and 24 hours restoration, to be measured.

## Former delivery stages

| Stage | Deliverable | Exit condition |
| --- | --- | --- |
| 3. Cloud beta integration | Supabase accounts/private uploads, quotas, sync, operations and recovery | All cloud safety/cleanup gates pass under a verified zero-spend deployment |
| 4. Invitation-only hosted beta | Up to 10 accounts, measured limits and feedback | Beta acceptance evidence and documented capacity/availability limits |
| 5. Optional expansion | Additional OSes/launcher, hosted offline/PWA, qualified formats | Each addition passes its own gate |

## Former design screens and journeys

- Landing: local download/setup, hosted beta sign-in, lawful demo, format/privacy/capacity limits.
- Authentication: invitation/sign-up, verification, sign-in, recovery, session errors.
- Settings: account sessions, storage/reservations, account deletion, experimental availability.
- Operator console: restricted operational/capacity views and audited actions.
- Save labels: Saved to cloud only after server acknowledgement; Pending on this device.
- Journeys: cloud first read (landing → account → upload → ready → reader → acknowledgement); continue elsewhere (sign in on another device → Continue Reading → resolve divergence); leave cloud (export → fresh-auth deletion → access revoked).
