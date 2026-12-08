# The hosted demo: Render behind Cloudflare

This folder builds the public, read-only demo of Readnest: the same app people download, started with `READNEST_DEMO=1`, with
a library made from the books you choose. Visitors can open and read those books; nothing they do changes anything. What demo
mode opens and refuses is in [SECURITY.md](../../docs/SECURITY.md), "Demo mode".

| File | What it is |
| --- | --- |
| `Dockerfile` | Builds the app, imports the books at build time, and starts Readnest in demo mode on `$PORT`. |
| `seed.ts` | Imports a books folder into a fresh data folder through the real import pipeline (used by the `Dockerfile`). |
| `books/` | The books the demo shows. Empty: three sample books from the test corpus are used. |
| `render.yaml` | The same Render settings as below, as a Blueprint (optional). |

> **Built on CI, on demand.** The project's own checks run where there is no Docker, so CI builds this image, starts it and
> checks it from outside when asked: `gh workflow run ci.yml --repo Mohad009/ReadNest --ref <branch> -f demo_image=true` (the
> `demo-image` job; see the result with `gh run list --repo Mohad009/ReadNest --workflow ci.yml --branch <branch>`). It passed
> on 8 December 2026 (run 47997073951, at commit 94aa5ef), the demo code of this version. Run it again after changing the
> `Dockerfile`, `seed.ts` or the runtime's demo code, before deploying.

The steps below use two example host names. Use your own throughout:

- **app host**, the address visitors open: `demo.example.com`
- **content host**, where book files are served from (a second origin, so a book's own code never runs beside the app): `books.example.com`

Both must be in a domain whose DNS is on Cloudflare. Render's own `….onrender.com` address is refused by Readnest on purpose:
every visit must come through Cloudflare.

## 1. Choose the books

Put the EPUB, PDF and TXT files in `deploy/demo/books/` and commit them. They become public, in the repository and in the demo:
add only books you have the right to publish. With no book there, the demo shows the three sample books.

## 2. Make the edge secret

Cloudflare adds this value to every request it passes on, and Readnest refuses any request without it, so nobody can reach the
demo around Cloudflare. Make one on your PC:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

It is 43 characters (Readnest needs at least 32, no spaces). Keep it only in Render's settings and in the Cloudflare rule
below; never commit it, and do not reuse it elsewhere.

## 3. Create the service on Render

1. In the Render dashboard: **New** → **Web Service** → connect GitHub and choose the Readnest repository.
2. **Language** (or **Runtime**): **Docker**. **Branch**: the one to deploy (normally `main`).
3. **Root Directory**: leave empty. **Dockerfile Path**: `./deploy/demo/Dockerfile`. **Docker Build Context Directory**: `.`
4. **Instance Type**: **Free** sleeps after 15 minutes without visitors, and the next visit waits about a minute while it
   wakes; **Starter** is always on and costs a monthly fee.
5. **Environment Variables**, add four:
   - `READNEST_DEMO` = `1`
   - `READNEST_DEMO_APP_HOST` = `demo.example.com`
   - `READNEST_DEMO_CONTENT_HOST` = `books.example.com`
   - `READNEST_DEMO_EDGE_SECRET` = the secret from step 2

   Do not set `READNEST_DEMO_SCHEME`: it exists only for the browser test, and the demo warns at start if it is `http`.
   Do not set `PORT`: Render sets it.
6. **Advanced** → **Health Check Path**: leave it empty. Render then only checks that the port is open. An HTTP health check
   would be refused (403), because it does not come through Cloudflare and so has no edge header.
7. **Auto-Deploy**: your choice. Off means a new version goes live only when you press **Manual Deploy**.
8. **Create Web Service**. The build installs, builds and imports the books (a few minutes). The log ends with
   `Readnest demo (read-only) is listening on port 10000 for https://demo.example.com/`.

Opening the `….onrender.com` address now shows a 403 refusal. That is expected.

## 4. Add the two host names to Render

In the service: **Settings** → **Custom Domains** → **Add Custom Domain**: add `demo.example.com`, then `books.example.com`.
Render shows the target for each (your `….onrender.com` name). Leave this page open.

## 5. Point Cloudflare at Render

In Cloudflare, choose the domain, then:

1. **DNS** → **Records** → **Add record**, twice:
   - Type `CNAME`, Name `demo`, Target your `….onrender.com` name.
   - Type `CNAME`, Name `books`, the same target.

   Create both as **DNS only** (grey cloud) first, so Render can check them and issue its certificates. When Render shows both
   custom domains as verified with a certificate, edit each record and switch it to **Proxied** (orange cloud).
2. **SSL/TLS** → **Overview**: encryption mode **Full (strict)**.

## 6. Add the edge header (Transform Rule)

**Rules** → **Transform Rules** → **Modify Request Header** → **Create rule**:

- Rule name: `Readnest edge header`
- **If incoming requests match**: **Custom filter expression**, then **Edit expression**:
  `(http.host eq "demo.example.com") or (http.host eq "books.example.com")`
- **Then**: **Set static**. Header name `x-readnest-edge`, Value: the secret from step 2.
- **Deploy**.

Use **Set**, not **Add**. Set replaces any `x-readnest-edge` a visitor sent. Add would append a second value; Readnest compares
the whole header with the secret, so a doubled header is refused, not accepted.

## 7. Keep bots out

1. **Security** → **Security rules** → **Custom rules** → **Create rule** (older dashboards: **Security** → **WAF** →
   **Custom rules**):
   - Name: `Readnest demo challenge`
   - Expression: `(http.host eq "demo.example.com")`
   - Action: **Managed Challenge** → **Deploy**.

   Only the app host. The content host serves book files inside the reader's frame, where a challenge could not be answered;
   it sets no cookie and serves a book only under a read grant that a challenged visitor made.
2. Optional: **Security** → **Settings** → **Bot Fight Mode** → on (older dashboards: **Security** → **Bots**). It covers
   the whole domain; if books stop loading in the reader, turn it off again and rely on the challenge and the rate limit.
   The demo is protected without it.
3. **Security** → **Security rules** → **Rate limiting rules** → **Create rule** (older dashboards: **Security** →
   **WAF** → **Rate limiting rules**):
   - Name: `Readnest demo opens`
   - Expression: **Edit expression**,
     `(http.request.uri.path contains "/api/books/" and http.request.uri.path contains "/open")`
   - Characteristics: **IP**. When rate exceeds: `10` requests per `10 seconds`. Action: **Block** for `10 seconds` → **Deploy**.

   This fits Cloudflare's Free plan, which allows one rate-limiting rule, matching on the path only, counting by IP, over
   10 seconds, with the path matched by `contains` only: book files inside the reader (under `/r/`) are not counted, and nothing
   else under `/api/books/` has `/open` in its path. Opening an EPUB or PDF (`POST /api/books/<id>/open`) makes a read grant; Readnest keeps at most 512 in all and
   4 per session, so without a limit one address could push other readers' open books out. A new demo session is made by any
   page visited without the cookie. The challenge above only slows that: a client that has passed it once can keep sending
   requests without the cookie. So Readnest itself lets one address open at most 20 new sessions a minute (the address is the
   `cf-connecting-ip` header Cloudflare sets, and an IPv6 address counts by its /64 network; requests without it share one
   count), and keeps at most 2000 sessions, dropping
   the least recently used. On Enterprise with Advanced Rate Limiting (the only plan whose rate-limiting rules can match on cookies) you can add a
   second **rate-limiting** rule, with the same characteristics and action as
   this one (never a custom rule that blocks them: every first visit has no cookie yet), for requests without the
   demo's cookie:
   `(http.host eq "demo.example.com" and not http.cookie contains "__Host-readnest_session=")`. It only slows clients that
   drop the cookie: any client can send a made-up one and pass it. The real control is Readnest's own limit of 20 new sessions
   a minute per address.

## 8. Check it

1. Open `https://demo.example.com/` in a private window. Cloudflare's check appears, then the library with the demo banner.
2. Open each kind of book. For an EPUB or PDF, the browser's developer tools (**Network**) show the book's files coming from
   `books.example.com`.
3. Open the `….onrender.com` address: refused (403).
4. Nothing offers to import, edit, delete, highlight, bookmark or back up.

When all of that holds, add the "Try the demo" link to the main README (AC-007-6).

## Changing the books or the version

Commit the new books (or the new version of Readnest), then in Render press **Manual Deploy** → **Deploy latest commit** (or
let Auto-Deploy do it). Every deploy builds the library again from `books/`. Visitors' sessions are not kept across a deploy or
a wake from sleep; a visitor simply gets a new one on their next page.
