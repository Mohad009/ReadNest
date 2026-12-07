# Readnest screenshots

Screenshots of every screen the Windows local edition (`web/`) has today. They show the app as built, not a mock-up. Compare them with [DESIGN.md](../DESIGN.md); differences are tracked as O-013 in [DECISIONS.md](../../DECISIONS.md). These screenshots are kept under the D-030 exception for current-state visuals (D-031).

- **Captured:** 8 November 2026, branch `stage1-reader` (after commit `43d8aa4`), Chrome on Windows 10.
- **Widths:** desktop 1280 × 800, mobile 360 × 780. App appearance is Light unless the file name says dark.
- **Content:** the lawful test books in `tests/fixtures`, imported through the app's own **Add books** picker into a temporary library. Plain-text files have no title metadata, so they appear under their file names (`arabic`, `english`).
- **Covers:** generated covers take their colour from the book's ID, so colours change each time the screenshots are captured.
- **Regenerate:** build `web/` (`npm ci`, `npm run build`), then run `node docs/design/screenshots/capture.mjs` from the repository root. See the comments at the top of [capture.mjs](capture.mjs).

## Library

| State | Desktop | Mobile |
| --- | --- | --- |
| Empty library | ![Empty library, desktop](library-empty-desktop.png) | ![Empty library, mobile](library-empty-mobile.png) |
| Books in grid, light | ![Grid, light, desktop](library-grid-light-desktop.png) | ![Grid, light, mobile](library-grid-light-mobile.png) |
| Books in grid, dark | ![Grid, dark, desktop](library-grid-dark-desktop.png) | ![Grid, dark, mobile](library-grid-dark-mobile.png) |
| Books in list | ![List, desktop](library-list-desktop.png) | ![List, mobile](library-list-mobile.png) |
| Navigation drawer | — (sidebar always shown) | ![Drawer, mobile](library-drawer-mobile.png) |

| State | Screenshot |
| --- | --- |
| Whole library page | [library-grid-light-desktop-full.png](library-grid-light-desktop-full.png) |
| Imports finished, one file refused (damaged PDF) | ![Import results](library-import-results-desktop.png) |
| Filters open, EPUB only | ![Filters](library-filters-desktop.png) |
| Search with no results | ![No results](library-no-results-desktop.png) |

## Book details

| State | Desktop | Mobile |
| --- | --- | --- |
| Details dialog | ![Book details, desktop](book-details-desktop.png) | ![Book details, mobile](book-details-mobile.png) |
| Delete confirmation | ![Delete confirmation](book-delete-confirm-desktop.png) | — |

## Reader

| State | Desktop | Mobile |
| --- | --- | --- |
| EPUB, light page | ![EPUB light, desktop](reader-epub-light-desktop.png) | ![EPUB light, mobile](reader-epub-light-mobile.png) |
| Contents panel | ![Contents, desktop](reader-contents-desktop.png) | ![Contents sheet, mobile](reader-contents-mobile.png) |
| Arabic plain text (right to left) | ![Arabic TXT, desktop](reader-txt-arabic-desktop.png) | ![Arabic TXT, mobile](reader-txt-arabic-mobile.png) |

| State | Screenshot |
| --- | --- |
| Bookmarks panel | ![Bookmarks](reader-bookmarks-desktop.png) |
| Appearance panel | ![Appearance](reader-appearance-desktop.png) |
| EPUB, sepia page | ![EPUB sepia](reader-epub-sepia-desktop.png) |
| EPUB, dark page (the app frame stays light) | ![EPUB dark](reader-epub-dark-desktop.png) |
| Arabic EPUB | ![Arabic EPUB](reader-epub-arabic-desktop.png) |
| PDF, original page colours | ![PDF](reader-pdf-desktop.png) |

## Not built yet

These screens are in [DESIGN.md](../DESIGN.md) but do not exist in the app, so there is nothing to capture: settings, backup and restore, PC storage use, collections, reader search, highlights and notes. Cloud screens are parked in [future/CLOUD.md](../../future/CLOUD.md) and are not planned for version 1.
