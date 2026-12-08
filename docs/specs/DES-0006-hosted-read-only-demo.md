# Design / feature readiness — DES-0006: the hosted read-only demo

Status: Approved by the owner on 7 December 2026 ("DES-0006 is APPROVED by the owner", relayed by HQ; PLAN.md, M-0007).
Written in T-0069 after the code; it records what was built and the owner's decisions relayed by the coordinating session.
Governing requirements and acceptance IDs: AC-007-1 to AC-007-6 (PLAN.md, M-0007); D-025, D-029, D-031; DES-0001 (the gate,
sessions), DES-0002 (the content origin, read grants).
Decision owner and approval evidence: Mohad009; approval to be recorded in PLAN.md under M-0007.
Supersedes / superseded by: extends DES-0001 and DES-0002 for demo mode only. With demo mode off they hold unchanged (AC-007-1).

This record describes the public demo people can try before downloading Readnest: the same runtime and interface, started with
`READNEST_DEMO=1` on Render behind Cloudflare, showing a library made at image build time. SECURITY.md, *Demo mode*, says the
same in terms of what it opens and refuses; `deploy/demo/README.md` gives the deployment steps.

## Behaviour and examples

1. A visitor opens `https://<app host>/`. Cloudflare challenges them, then forwards the request with the edge header. They have no
   session, so the runtime makes one and redirects to the same path and query; the library shows with a banner: "Demo:
   read-only. Download Readnest to use your own books."
2. They open a TXT book and read it in the app. They open an EPUB or PDF: the app asks `POST /api/books/<id>/open` for a read
   grant, and the reader frame loads from `https://<content host>/r/<grant>/`, as on a PC (DES-0002), with the app origin as
   the frame's parent.
3. Nothing offers to import, delete, edit, organise, highlight, note, bookmark, back up, restore or export. A write sent anyway
   is refused with 403 `demo_read_only`. The reader saves no position and closes no grant. Appearance, EPUB direction and the
   library's view and sort apply on screen and are not saved (milestone review at e269d49).
4. After 30 minutes without a request the session ends; the next page gets a new one, and an API call says "Your demo session
   has ended. Reload the page to keep reading."

## Business rules, permissions and security boundaries

- **Switch.** Demo mode needs `READNEST_DEMO=1`, `READNEST_DEMO_APP_HOST`, `READNEST_DEMO_CONTENT_HOST` and
  `READNEST_DEMO_EDGE_SECRET` (at least 32 characters, no white space); anything missing or malformed stops the start with one
  line (AC-007-2). `READNEST_DEMO_SCHEME=http` exists only for the browser test, and the start warns when it is set.
- **Edge.** Every request must carry `x-readnest-edge` equal to the secret (constant-time comparison of SHA-256 digests); a
  missing, wrong or repeated header is refused with 403. This shuts the `….onrender.com` address, which does not pass through
  Cloudflare. The Cloudflare rule *Sets* the header, replacing any value a visitor sent.
- **Hosts.** The app host serves the app; the content host serves `/r/` only, as in DES-0002. Any other host is refused.
- **Writes.** Every method other than GET, HEAD and OPTIONS is refused with 403 `demo_read_only`, except
  `POST /api/books/<uuid>/open` on the app host with Origin exactly the app origin and a valid session (owner's option A,
  T-0076). A wrong or missing Origin gives 403 `origin_refused`; no session gives 401 `session_expired`.
- **Launch and control.** `/launch/` and `/__control/` do not exist in demo mode: any spelling, after decoding and resolving
  dot and empty segments, gives 404.
- **The frame.** In demo mode the frame page is given the app origin by the runtime, and the readers take the content origin
  from the grant's frame URL (owner's decision, T-0070). Normal mode keeps `http://127.0.0.1:<port>`.
- **The interface.** The server tells the root layout whether demo mode is on (an internal request header the runtime sets after
  the gate and strips from incoming requests); the client never asks.

## Data ownership, lifecycle and invariants

- The library is made at build time by `deploy/demo/seed.ts`: the runtime in its ordinary local mode imports each book through
  `/api/imports`, with the same worker isolation as on a PC. The image runs as the `node` user over that data folder.
- Visitors change nothing in the library: no reading position, no "opened" mark, no import or edit. The only rows they add are
  sessions, and the only memory they add is read grants.
- **Sessions** slide: each use moves the end 30 minutes on, written at most once a minute, never past 8 hours after the session
  began. At most 2000 are kept; making one more drops the least recently used. The cookie is `__Host-readnest_session` (Secure,
  `Path=/`, no Domain), and only that name is read, so the content host, a subdomain of the same domain, cannot plant a session
  (owner, 7 December 2026: "add the cookie prefix"; the plain name only on the test-only http path). It has no `Max-Age`. One visitor address
  (Cloudflare's `cf-connecting-ip`; an IPv6 address counts by its /64) may open at most 20 new sessions a minute; past that the page is 429 "Too many new visits"
  with `Retry-After: 60`, and no session is made. Requests without a usable address share one count (fail safe), and the
  runtime warns once on stderr. The counts live in memory for at most 10,000 addresses, oldest forgotten first.
- **Read grants** live in memory: at most 512 in all and 4 per session, the oldest dropped first. Using a grant also slides its
  session, so a reader is not signed out mid-book. A grant ends with its session; nothing closes it.
- A deploy, restart or wake from sleep starts with no sessions and no grants; a visitor simply gets a new session.

## Interfaces, shared contracts and important UI states

- No new route. `GET /api/demo` existed during M-0007 and was removed (T-0079).
- Error codes added: `demo_read_only` (403). The expired-session message in demo mode says to reload the page.
- The demo banner links to the GitHub repository. The page `<html>` carries `data-demo="1"` in demo mode.

## Failure, retry, conflict, concurrency and recovery

- A refused write shows no save error, because the reader sends none; any other refused action is hidden from the interface.
- A dropped session or grant (cap reached under load) gives the visitor a new session on their next page, and a book reopens
  with a new grant.
- If the seed fails (a book refused or not prepared), the image build fails with one line naming the book.

## Dependencies, alternatives and decision rationale

- Render runs the image; Cloudflare is the only way in (edge header), and provides the challenge, Bot Fight Mode and rate limit.
- Option not taken for the frame (T-0070): the frame pinning its parent from the first message, and a query parameter in the
  frame URL.
- Option not taken for EPUB and PDF (T-0076): keeping every write refused, which would have left only TXT readable.
- Cloudflare's Free plan allows one rate-limiting rule, on the path only; the rule covers opening books. Floods of new
  sessions are slowed by the challenge and held per address by the runtime's own limit of 20 a minute (owner, 7 December 2026);
  a paid plan can also limit requests without the cookie at the edge.

## Verification and acceptance evidence

- Gate table tests (`web/test/gate-demo.test.ts`): hosts, the edge header, every method, the open route (Origin, session, id
  shape), launch and control spellings, the redirect location (AC-007-3).
- Runtime tests (`web/test/runtime-demo.test.ts`, `demo-limit.test.ts`, `auth.test.ts`, `content-host.test.ts`): the switch, binding, cookie,
  sliding sessions and caps, grant caps, no "opened" mark, a repeated edge header refused, 20 new sessions per address a minute (AC-007-2, AC-007-3).
- Browser test (`web/test/demo-browser.test.ts`, Chrome, against a production build): the normal app shows every write control
  and the demo none; TXT, EPUB and PDF open in the demo; a forced write is refused; the demo sends no position,
  preference or direction save and no grant close; the banner text (AC-007-4).
- AC-007-1: the existing tests pass unchanged with demo mode off. AC-007-5 is inspected; AC-007-6 is the owner's deployment.

## Risks, delegated assumptions and unresolved decisions

- The project's own checks cannot build the image (no Docker on the build machine); the CI `demo-image` job builds and checks
  it on demand (passed on 7 December 2026, run 47917003824 at 7853586). Run it again after changing the image or the demo code,
  before a deploy (AC-007-6).
- Bot Fight Mode covers the whole domain and might challenge the content host's requests inside the reader frame; the README
  says to turn it off if books stop loading. Required before: accept (AC-007-6).
- Delegated values the owner can change: 30-minute sliding sessions, 8-hour cap, 2000 sessions, 20 new sessions per address a
  minute, 512 grants, 4 per session; the
  rate limit of 10 opens per 10 seconds per address (paths with `/api/books/` and `/open`).
- The root layout reads a request header for the demo flag, so pages render per request in normal mode too (at 1.0.0 `/`,
  `/_not-found` and `/backup` were prerendered). The output is the same; it is the accepted cost of a flag the client never
  asks for (T-0079). The owner accepted AC-007-1 with this and the AC-005-8 harness wait (T-0096) on 7 December 2026 ("1 accept",
  relayed by HQ; PLAN.md, M-0007).
- The per-address limit raises the cost of a session flood but does not end it: 100 keys a minute fill the 2000 sessions, and
  one IPv6 /56 or /48 holds hundreds of /64s. A second, looser count per /48 would narrow this; the owner chose not to add one (7 December 2026, "2 leave").
- The narrower Free-plan rate limit was accepted by the owner on 7 December 2026 (relayed by HQ; PLAN.md, M-0007).
