# Security and privacy

Scope: the Windows local edition. Cloud authorization, delivery, retention and zero-spend operations are parked in [future/CLOUD.md](future/CLOUD.md).

## Content isolation

- Treat every imported book and backup archive as untrusted. Validate signatures/structure and bounded schemas rather than trusting extensions, MIME types, names or imported IDs.
- Disable publication scripts, handlers, forms, unsafe URLs and embedded active content. Block remote publication resources by default. Preserve isolation for HTML/CSS/SVG/fonts/links as well as archive extraction.
- Render publication content in a separate content origin with no application credentials (D-029). Test the origin/CSP/resource bridge; never put session tokens in publication markup or logs.
- Isolate parsing outside ordinary Next.js requests. Deny network access where the runtime supports it, confine filesystem access, and cap CPU, memory, elapsed time, entries, expanded bytes and compression ratio. Reject traversal, symlink escapes, XML external entities, malformed files and archive bombs.
- **Accepted exception (D-026, D-031):** Node 24's permission model cannot deny network to the local worker. This is accepted for the local edition because the books are the owner's own files and scripts and remote resources are stripped before rendering. Revisit when `--allow-net` reaches the Node LTS line. Any future cloud worker must deny network.
- Proposed parser ceilings to validate: 60 seconds/job, 512 MiB expanded resources and 10,000 entries, with no recursive nested-book archive processing. Available disk always takes precedence. Backup archives use a separately bounded validated format, never arbitrary recursive extraction.
- Use bounded/idempotent jobs, cancellation and cleanup; keep dependencies patched. Never log raw text, notes, credentials, tokens or content-bearing diagnostic URLs. Do not weaken isolation to fit a local install.

## Local runtime boundary

Serve only on loopback. Every request passes three checks (D-025):

- **Host** must be exactly the app host, which stops DNS-rebinding attacks from websites.
- **Origin** must be exactly the app origin for state-changing requests and WebSocket upgrades, which stops other websites from changing the library.
- **Session:** a valid session cookie is required for every request, including reads, resources and exports.

The session exists because loopback is reachable by every Windows account and every program on the PC, and non-browser clients send no Origin header; only a secret stops them (D-031). The secret reaches the browser through a one-use launch link: `npm start` prints it and opens the browser, the browser exchanges it for an HttpOnly SameSite=Strict cookie, and the link stops working. `npm run open` issues a fresh one-use link to the running app when cookies have been cleared. Launch links are never written to logs other than the console of the person who started the runtime.

No wildcard cross-origin access or unprotected filesystem endpoint. Other websites or book frames must not be able to read or modify the library through the browser. Test host/origin/session validation, CSRF and DNS rebinding.

Keep private metadata, originals, resources, jobs and backups outside public web assets, build output and tracked source files. Use internal IDs and canonical paths confined to the data directory; reject traversal, absolute paths, UNC paths, alternate data streams, symlinks and hard links (D-025). Windows account permissions protect `%LOCALAPPDATA%`; do not claim protection from a compromised PC or automatic disk encryption. LAN/public serving is outside the version 1 contract.

Worker isolation must be proven on Windows. Disk full, failed writes, interrupted imports and failed migrations must preserve acknowledged data. Restore must validate and stage the archive, keep the existing library if it fails, and require confirmation. Do not erase user-created backup files implicitly. See LOC requirements and DATA-06.

## Privacy

Book processing and storage stay on the PC. There is no telemetry (D-031). Books and notes never enter logs or diagnostics automatically. Backups are user-managed files: explain their sensitivity, the user's responsibility for copies, and that restoring an old backup can intentionally bring back deleted books.

## Support

Local users can inspect safe job/error diagnostics in the app and the runtime console without sending their library to anyone. Support happens through GitHub issues; users can attach lawful samples voluntarily.

## Distribution

Testers install from source at a release tag (D-031). The repository carries the MIT licence and a third-party notices file covering files copied into the build, such as Readium build assets and PDF.js fonts (O-012). Plan with zero sponsorship income; sponsorship unlocks nothing. Current source references are in [SOURCES.md](SOURCES.md).
