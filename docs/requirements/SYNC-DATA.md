# Data control and recovery

Priority: **MVP** gates the Windows local release; **Next/Later** follows it. Keep original IDs stable. The file keeps its old name so links and IDs stay stable.

## G. Synchronization — parked

SYNC-01–SYNC-08 described cross-device cloud synchronization. They are parked in [future/CLOUD.md](../future/CLOUD.md) (D-031) and gate nothing. Multiple tabs on one PC are covered by LOC-05.

## H. Offline and PWA — parked

OFF-01–OFF-05 described the hosted service's offline caching and PWA; they are parked in [future/CLOUD.md](../future/CLOUD.md). OFF-06 was removed by D-024. The installed local runtime instead satisfies LOC-06 without internet after setup.

## I. Data control, backup, and deletion

- **DATA-01 — MVP:** Download originals unchanged. Export a book's metadata and annotations as structured JSON and notes as specified by ANN-05. Large exports use durable bounded jobs; exports are explicit user downloads. Full backup is DATA-06.
- **DATA-02 — Parked:** Cloud account deletion; see [future/CLOUD.md](../future/CLOUD.md). Locally, deleting books follows LIB-06 and removing all data follows the uninstall instructions in LOC-08.
- **DATA-03 — Parked:** Cloud backup expiry; see [future/CLOUD.md](../future/CLOUD.md). User-made local backup files remain under the user's control; the application cannot erase copies the user stored elsewhere.
- **DATA-04 — MVP:** Book import, metadata processing and storage stay on the PC. Imported content must not trigger undeclared remote resources or uploads.
- **DATA-05 — MVP:** There is no telemetry (D-031). Do not sell reading data or use private book text for training. Logs and diagnostics must not include book text or notes automatically.
- **DATA-06 — MVP:** Provide complete backup and verified restore using one versioned archive format (D-031). A backup contains originals, metadata, annotations, bookmarks, reading locations, collections, preferences, and schema/content/locator versions. Distinguish it from Markdown/JSON note export. Restore replaces the whole library: validate and stage the archive first, require explicit confirmation that states changes made since the backup will be lost (including that deleted books may return), and keep the existing library intact if validation or restore fails. Never accept credentials, sessions, grants or queued operations from an archive. Interrupted restores restart safely. Document creating and verifying backups before upgrades and the user's responsibility for copies.
- **DATA-07 — Next:** Import an archive into an existing library with merge, for moving books between libraries. Validate archives, original hashes, formats and metadata/locator schemas; remap internal IDs; revalidate books in isolated jobs; review same-source duplicates and preserve conflicting notes; changed editions cannot inherit anchors silently. Retry without duplication and fail safely on incompatible schemas, malicious paths or missing originals. A cloud target, if O-014 chooses one, is described in future/CLOUD.md.

Acceptance: original byte hashes survive download, backup and restore. Restore a complete library into a fresh supported installation; verify notes, anchors, collections and positions. Test malformed, incompatible and oversized archives, interruption and retry without damage to the existing library. Confirm that restore warns before bringing back deleted items.

## J. Support

- **OPS-01, OPS-02 — Parked:** Hosted operations; see [future/CLOUD.md](../future/CLOUD.md). Local startup/job errors stay visible in the app and the runtime console.
- **OPS-03 — MVP:** Publish a support route (GitHub issues) and known OS/format/browser limits. Diagnostics never attach personal books automatically. GitHub installation/recovery instructions must match verified commands.
- **PAY-01 — Optional support:** Offer an external GitHub Sponsors link in the README when an actual eligible account/link is available. No reading interruption, purchase requirement or feature unlock. Link setup is not a release prerequisite.
- **PAY-02 — Excluded:** Paid storage, subscriptions and one-time feature purchases are outside the agreed direction. All functionality stays free.
- **PAY-03 — Retired:** Earlier checkout/payment-webhook/entitlement requirements are superseded by donation-only support. Preserve this ID for traceability; do not implement an in-app billing subsystem. Any future commercial scope requires a new explicit product decision.

Related: [Product](../PRODUCT.md), [local](LOCAL.md), [database](../DATABASE.md), [security](../SECURITY.md), [testing](../TESTING.md).
