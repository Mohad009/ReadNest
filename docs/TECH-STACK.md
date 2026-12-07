# Technology stack

The Windows local edition uses Next.js App Router, TypeScript, Tailwind CSS and browser reader components, served by a local Node runtime with its own disk persistence (D-025). The parked hosted beta's Supabase stack is described in [future/CLOUD.md](future/CLOUD.md).

| Layer | Direction | Responsibility |
| --- | --- | --- |
| Web framework | Next.js 16 App Router + TypeScript 5.9, React 19 | UI and Route Handlers |
| Styling | Tailwind CSS 4 and semantic tokens | Shell and reader themes |
| Runtime | Node 24 LTS with native TypeScript type stripping | Custom `server.ts`, worker and tests run without a compile step |
| Reader | Readium Navigator 2.10.0 (EPUB), PDF.js 6.4.299 (PDF), text nodes (TXT) | Separate-origin content frame with revocable read grants (D-029) |
| Book parsing | fflate, @xmldom/xmldom | Archive and XML handling inside the restricted worker |
| Voice | None | Read-aloud removed from scope (D-024) |
| Identity | One profile; loopback session from a one-use launch link | `npm start` opens the browser; `npm run open` issues a fresh link (D-031) |
| Persistence | Built-in `node:sqlite` (WAL/FULL) plus original/derived files under `%LOCALAPPDATA%\Readnest` | Ordered migrations under `user_version`, with copies before each migration (LOC-08) |
| Processing | One permission-restricted Node process per job (D-026) | Read/write scope, heap, time and output bounds; network not restricted (accepted exception) |
| Backup/restore | One versioned archive format (DATA-06) | Reuse immutable source identity and versioned locators |
| Tests | `node:test` for domain and integration; browser journeys on Chrome/Edge with `playwright-core` (development only) | D-033 closes O-007 |
| Package manager | npm with a committed lockfile | Pin versions at least ten days old |

## Boundaries

- Keep one repository and one reader. Route handlers call the local services directly; there is no edition-abstraction layer (D-031). Local code must not need cloud environment variables or credentials.
- The runtime serves the browser on loopback, persists data independently of browser cache, and launches bounded processing outside ordinary request handlers. It is not a file opened directly from the download folder.
- No component library or ORM is selected. Select routine tooling when needed, without overlapping tools.
- Original application code uses MIT. Check dependency/transitive licences and notices for files copied into the build before the first tagged release (O-012).

## Setup and targets

The application lives in `web/`; its README holds the verified install/start/test commands. Testers install from source at a release tag: Node 24 LTS, `npm ci`, `npm run build`, `npm start` (D-031). The visual reference is [DESIGN.md](design/DESIGN.md) with its screenshots; the earlier `design-reference/` prototype is not in the repository (D-032), and its [handoff](design/PROTOTYPE-HANDOFF.md) is kept as history.

Windows 10 x64 with current Chrome/Edge is the first target (D-024). Other Windows versions/architectures, other OSes and one-click launchers follow separate validation; a source checkout does not imply supported installation on every platform. See [architecture](ARCHITECTURE.md), [local behavior](requirements/LOCAL.md), and [testing](TESTING.md).
