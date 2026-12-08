# Security and privacy

Scope: the Windows local edition, and its read-only hosted demo (*Demo mode* below). Cloud authorization, delivery, retention and zero-spend operations are parked in [future/CLOUD.md](future/CLOUD.md).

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

## Demo mode

The hosted demo (M-0007, [DES-0006](specs/DES-0006-hosted-read-only-demo.md)) is the same runtime started with `READNEST_DEMO=1`
on a public host behind Cloudflare, serving a library made at image build time. It is off unless that setting and three others are
given; with it off every rule above holds unchanged. What it changes:

- **What it opens.** It listens on every interface on `$PORT`, because the host's router must reach it. There is no launch
  link: a visitor without a session who asks for a page gets a new session and is sent back to that page. The cookie is
  `__Host-readnest_session`, HttpOnly, `Secure`, `Path=/` with no Domain, and `SameSite=Lax` (so the link from the README
  arrives signed in), with no `Max-Age`. A session lasts
  30 minutes from its last use, at most 8 hours, and the runtime keeps at most 2000, dropping the least recently used.
- **What stays refused.** Every request must name one of the two configured hosts (the app host, or the content host for
  `/r/` only) and carry the edge header. Every method that changes something is refused with 403 `demo_read_only`, except
  `POST /api/books/<uuid>/open` from the app origin with a session, which makes a read grant so an EPUB or PDF can be read
  (at most 512 live grants, 4 per session). Reading changes nothing in the shared library: no position is saved, and a book is
  not marked as opened. `/launch/` and `/__control/`, in any spelling, are not found. The interface hides every write action.
- **Why the edge header.** Render gives the service a public `….onrender.com` address that does not pass through Cloudflare,
  so Cloudflare's challenge and rate limit would not apply there. Cloudflare adds a secret header (`x-readnest-edge`, at least 32
  characters, compared in constant time) to every request it forwards, and the runtime refuses any request without exactly that
  value. The rule must *Set* the header so that a visitor's own value is replaced; a repeated header is refused. The secret lives
  only in Render's settings and the Cloudflare rule.
- **What it relies on outside the runtime.** Cloudflare's Managed Challenge on the app host, Bot Fight Mode and a rate limit on
  opening books make floods harder, and the caps above bound what a flood can do. A client that passes the challenge once and
  then sends requests without the session cookie makes a new session each time; to keep it from pushing every other visitor's
  session out, one address (an IPv6 address by its /64 network) may open at most 20 new sessions a minute, after which it gets 429 (owner, 7 December 2026). This raises the cost
  of a flood; it does not end it: 100 keys a minute fill the 2000 sessions, and a client holding an IPv6 /56 or /48 (common for
  home lines) has hundreds of /64s, so it can still push every visitor out in under a minute. The
  address is Cloudflare's `cf-connecting-ip` header, trusted because every request must come through Cloudflare (the edge
  header); requests without a usable value share one count, so a missing header limits more, never less, and the runtime warns
  once. A browser that refuses cookies is redirected until the limit stops it. Steps:
  [deploy/demo/README.md](../deploy/demo/README.md).
- **One site, two hosts.** On a PC the app (`127.0.0.1`) and the books (`localhost`) are different sites (DES-0002). In the
  demo they are two subdomains of one domain, so they are the same site: a script inside a book, running on the content host
  (the reader frames allow scripts), could set a `readnest_session` cookie for the whole domain, and the app host would then
  see the visitor in that session. Closed (owner, 7 December 2026: "add the cookie prefix"): the demo's cookie is
  `__Host-readnest_session`, which a browser accepts only from the host that set it (Secure, `Path=/`, no Domain), and the demo
  reads only that name, so a planted `readnest_session` is ignored. Over http (`READNEST_DEMO_SCHEME=http`, tests only) a
  browser refuses `__Host-` cookies, so that path keeps the plain name; the start warns.
- **Books.** The demo's books are committed to the repository and public; add only books you may publish. They are imported at
  build time by the ordinary import pipeline, with the same isolation as on a PC; no visitor can import.

## Privacy

Book processing and storage stay on the PC. There is no telemetry (D-031). Books and notes never enter logs or diagnostics automatically. Backups are user-managed files: explain their sensitivity, the user's responsibility for copies, and that restoring an old backup can intentionally bring back deleted books.

## Support

Local users can inspect safe job/error diagnostics in the app and the runtime console without sending their library to anyone. Support happens through GitHub issues; users can attach lawful samples voluntarily.

## Distribution

Testers install from source at a release tag (D-031). The repository carries the MIT licence and a third-party notices file covering files copied into the build, such as Readium build assets and PDF.js fonts (O-012). Plan with zero sponsorship income; sponsorship unlocks nothing. Current source references are in [SOURCES.md](SOURCES.md).
