# Readnest prototype handoff

## What this is

User-confirmed purpose, 22 October 2026 (D-015): this Next.js prototype is kept as the visual reference for Readnest implementation. Preserve its visual identity and layout. Its generated backend, database and workspace tooling do not need to become the production foundation.

An editable, frontend-only prototype for Readnest's first two screens. It uses fictional fixture books and fictional excerpt text. The persistent **Design preview · sample data** marker and scenario labels are deliberate; this UI does not claim that sample interactions have been saved, uploaded, synced, or narrated.

## Routes and organization

- `/` — Library, first-launch local preview, navigation, filters, grid/list, favorites, sample scenario selector, and import-boundary dialog.
- `/reader` — reflowable fixture reader, with optional `?book=<fixture-id>` context. All fixture titles explicitly open the canonical *The Quiet Tide* excerpt; no other publication or PDF is rendered.
- `app/` — Next.js App Router layout and route entry points.
- `src/components/` — Library and Reader screens, reusable cover and preview marker.
- `src/lib/fixtures.ts` — typed fictional books, chapters and excerpts.
- `src/lib/service-boundaries.ts` — UI-facing interfaces for future library, annotation and speech integration. No implementations are present. The speech interfaces are out of scope (D-024).
- `src/index.css` — semantic shell tokens, responsive styles, canvas themes, and reduced-motion handling.

## Visual system

Layout paradigm: a quiet, left-anchored bookshelf with a spacious reading canvas and a utility rail. Mood: **library-calm editorial**. UI uses native system sans; the page and reading text use a publication serif stack with Arabic-capable system fallbacks. Cover art uses local CSS-only original color studies. Shell semantic tokens define light and dark appearance; the reader canvas independently supports light, dark, and sepia. Controls use visible two-pixel focus outlines and 8px corners.

## Sample scenarios and working interactions

Library has explicitly labelled **Local preview** and **Cloud beta preview** modes; the cloud preview mode is out of scope for version 1 (D-031) and is not a design target. Its scenario picker exposes Sample shelf, Empty library, Service unavailable, Disk full, Cloud offline, and Session expired preview states. Search matches title and author; format/status/collection filters, sorting, view toggle, collection/status navigation, favorite toggles and book opening all operate on the fixture array. The empty shelf and no-results state are both reachable. The fixture set includes a missing-cover book and an intentionally long title.

Reader controls switch contents, bookmarks, notes, appearance, and Read Aloud preview panels. The Read Aloud panel is out of scope (D-024) and must not be copied. Chapter selection changes the sample chapter heading/text; search matches sample excerpts; bookmarks and the editable sample note use component-local state only. Font style, size, line spacing, column width, canvas theme, shell theme and reading-direction override are interactive. An Arabic sample is included with explicit language and RTL direction.

## UX review — 22 October 2026

The existing visual identity is preserved. Search and sort stay visible, with secondary filters and sample scenarios in separate disclosures. Grid cards show sample progress, and the responsive list retains title/author/status/format/favorite without horizontal page scrolling. Sample dates drive “Recently added”; publication year is separate.

Reader tools start closed and close on every viewport. On mobile, the full sample title and all six tools remain available with 44px targets. Application appearance lives inside Appearance; the canvas follows the shell until manually selected. Canvas text/muted/focus/selection colors are independent from shell theme. Selected text size (16–36px) also applies on mobile and to the Arabic sample. Bookmarks return to their sample chapter. Original type remains unavailable until a real publication provides it.

Dialogs and mobile navigation/tools contain keyboard focus, make background controls inert, close with Escape, and return focus. New collection names cannot duplicate existing navigation/collection names. These remain temporary preview interactions.

## Integration boundaries and unmet requirements

Plainly not implemented: actual ebook engines, durable storage, upload, sync, backups, accounts, and speech. Also not implemented are PDF rendering/zoom, safe file parsing, notes/highlights/bookmark persistence, conflict handling, real service status, import, export/restore, settings, onboarding, cloud capacity enforcement, actual system/browser voice enumeration, and account flows. Add Books opens an explanation only; it does not choose or parse a file. Read Aloud does not start narration. No database, API hooks, auth, upload parser, or persistence claim is included. The scenario labels are not service-state evidence.

The service contracts are placeholders only and should be implemented behind the UI rather than embedding API logic in the screen components. The Next.js `BASE_PATH` is read by `next.config.ts` at build/start configuration time (`/` normalizes to Next's default root). `PORT` is consumed by the dev/start scripts and both bind to `0.0.0.0`.

## Setup and checks

This folder is a standalone npm package (D-028); the original pnpm workspace was removed. From `design-reference/`:

```powershell
npm ci
npm run dev        # http://127.0.0.1:3000
npm run typecheck
npm run build
```

Verified 3 November 2026 after the move: `npm install`, `npm run typecheck` and `npm run build` succeeded with the pinned versions below. The dev server was not re-checked visually after the move. `BASE_PATH` is optional and defaults to the site root.

This is a frozen visual reference. The working app is in [`web/`](../../web/README.md).

## Verification history

The 22 October 2026 UX pass ran on Windows / Chrome with Next.js 15.5.28 from the original pnpm workspace and Playwright 1.56.1, using temporary review tooling outside the app. That workspace was removed by D-028, so those commands no longer apply; use the npm commands above. There is no lint or formal test script in this prototype. Screen-reader and real-device touch testing were not done.
