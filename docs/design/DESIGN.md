# Design system and interface guidance

Status: the user confirmed the existing prototype as the visual reference on 22 October 2026 (D-015); version 1 is the Windows local edition only (D-031). The detailed tokens and typography below remain implementation defaults. Follow them consistently until changed through [DECISIONS.md](../DECISIONS.md).

The user confirmed on 22 October 2026 that the Next.js prototype was the visual reference for implementation; since 8 November 2026 that prototype is not in the repository, and this document with its screenshots carries its visual identity and layout (D-032). Preserve them. Its sample content, temporary interactions and generated infrastructure do not establish production behavior; real reading and persistence must meet their owning specifications (D-015).

**What the app looks like now:** [screenshots](screenshots/README.md) of every built screen at desktop and narrow widths, in light and dark. Differences between the built app and this document are tracked as O-013 in [DECISIONS.md](../DECISIONS.md); until each is resolved, this document remains the target.

## Local application

Version 1 has one edition, so no edition label is needed (D-031). First launch opens the local library without sign-up. The parked cloud screens are listed in [future/CLOUD.md](../future/CLOUD.md).

Settings expose the persistent PC data location, backup/restore, runtime limitations and installation help. No paid upgrade prompts. The optional GitHub Sponsors link lives in the README and About/help, never over book content.

Saved to this PC appears only after durable service acknowledgement. Distinguish saving/retry/error states. A stopped local runtime is different from an internet outage and needs its own message. If the session is missing or expired (for example after clearing cookies), explain how to get a fresh link with `npm run open`. Browser cache clearing must not imply deletion of the PC library.

## Visual direction

Calm, practical, and book-centered. Use generous whitespace, quiet surfaces, readable labels, and a restrained green accent. Book covers provide most of the color. Keep the reader simpler than the bookshelf. Use an original Readnest identity rather than reproducing ReadEra's assets or screen layouts.

Avoid decorative gradients, glass effects, oversized marketing typography inside the application, excessive cards, animated page-turn effects, and competing accent colors. Use a consistent outline icon style with text or accessible names; do not use emoji as navigation icons.

## Semantic color tokens

Use CSS custom properties mapped through the installed Tailwind version. Components refer to semantic tokens; never scatter literal hex colors through components. `accent` is a button fill/selected indicator, not a substitute for every link/text color. Use `on-accent` for text on filled accent controls.

| Token | Light | Dark | Role |
| --- | --- | --- | --- |
| background | #FAFAF7 | #111814 | Application canvas |
| surface | #FFFFFF | #19231D | Panels, menus, dialogs |
| surface-muted | #F0F1EB | #223028 | Hover/secondary surface |
| text | #1D2922 | #EDF4EE | Main text |
| text-muted | #566158 | #ACBBAF | Supporting text |
| border | #D7DCD3 | #3E5145 | Decorative separation |
| control-border | #6B786D | #829889 | Required input/control boundaries |
| accent | #166534 | #86EFAC | Primary action/selected indicator |
| on-accent | #FFFFFF | #102317 | Text/icons on accent |
| focus | #166534 | #86EFAC | Visible keyboard focus ring |
| danger | #B42318 | #FDA29B | Destructive/error text |
| warning | #854D0E | #FDE68A | Attention text |
| success | #166534 | #86EFAC | Saved/ready text |

Use decorative `border` for separators only. Input outlines and required state indicators use `control-border` or a checked accessible alternative. Keep a visible two-pixel focus ring with offset. Never communicate error, selection, or sync state only through color.

Example token shape (complete the same named tokens from the table for each theme):

```css
:root {
  color-scheme: light;
  --color-background: #FAFAF7;
  --color-surface: #FFFFFF;
  --color-text: #1D2922;
  --color-text-muted: #566158;
  --color-accent: #166534;
  --color-on-accent: #FFFFFF;
}
[data-app-theme="dark"] {
  color-scheme: dark;
  --color-background: #111814;
  --color-surface: #19231D;
  --color-text: #EDF4EE;
  --color-text-muted: #ACBBAF;
  --color-accent: #86EFAC;
  --color-on-accent: #102317;
}
```

## Reading themes

Reader theme is a separate preference from the application shell. The default follows the app theme; a manual selection overrides it. The shell can follow system light/dark; sepia applies only to the reading canvas. Apply text-color overrides to compatible reflowable content without destroying meaningful diagrams, source code, or book images.

| Reading theme | Canvas | Text | Muted text | Link/focus |
| --- | --- | --- | --- | --- |
| Light | #FFFFFF | #1D2922 | #566158 | #166534 |
| Dark | #111814 | #EDF4EE | #ACBBAF | #86EFAC |
| Sepia | #F4ECD8 | #403526 | #665844 | #71501A |

PDF page colors remain the document's original colors in MVP. Dark application chrome does not mean PDF pages have been recolored. Do not promise a PDF dark mode before validating a separate implementation.

Highlights: yellow #FDE68A, green #BBF7D0, blue #BFDBFE. In dark reading mode, render these as selected passage backgrounds with dark #1D2922 text to keep passage contrast readable. Preserve book emphasis where possible.

## Typography and spacing

- Interface font: system sans-serif stack with locally available Arabic-capable fallbacks. Do not require downloading a font to open a book.
- Reading font: publication font or platform serif by default; offer Serif, Sans, and Original where applicable. Arabic content uses an appropriate available Arabic font and source shaping.
- UI body: 16 px, line-height 1.5; small labels: 14 px. Page title: 28 px/1.25, weight 600; section title: 20 px/1.35, weight 600. Avoid tiny uppercase labels and all-caps buttons.
- Reading default: 22 px, line-height 1.65, 65ch text column, centered. Proposed controls: 16–36 px font, 1.3–2.0 line-height, and narrow/comfortable/wide column presets. Controls are unavailable when the source format cannot support them.
- Spacing scale: 4, 8, 12, 16, 24, 32, 48 px. Use 8 px field/button corners and 12 px panel/dialog corners. Shadows only for floating menus/dialogs.
- Button/interactive target: aim for 44 × 44 px minimum touch area, with compact visual icons inside. Normal input height: 44 px.

## Responsive layout

| Width | Library shell | Reader |
| --- | --- | --- |
| 360–767 px (narrow windows, high zoom) | Header + drawer navigation; two cover columns when space permits; compact search/Add Books | One column, toolbar actions open sheets |
| 768–1023 px | Collapsible navigation; three/four cover columns as space permits | Centered reading column; notes open a sheet |
| 1024 px+ | Approximately 240 px sidebar; flexible bookshelf content | Centered canvas; optional 300 px contents/notes panel |

Prefer CSS grid minimum cover widths to rigid device counts. At narrow widths, reduce columns before text or controls collide. Respect font scaling and zoom. Avoid horizontal application scrolling; allow explicit horizontal overflow for wide document tables only.

## Screen composition

**Library:** sidebar with Continue Reading, All Books, Favorites, status filters, and Collections. Main area has title, search, Add Books, view toggle, and sorted results. Show storage usage quietly in navigation/settings. Book cards show a 2:3 cover, title, author, format, and readable progress; full titles remain available in details. Use a neutral title-based placeholder when a cover is absent.

**Reader:** collapsible top toolbar with Back to library, book title, contents, search, bookmarks, notes, and appearance. Reader canvas dominates. Put subtle progress/save status near the bottom. Hide chrome only through an understandable control or gesture that does not conflict with text selection. Closing tools must reclaim the canvas at every width. At narrow widths retain the book identity and keep every tool reachable; do not hide notes or bookmarks to fit a single toolbar row. Keyboard focus must remain visible.

**Voice controls:** removed from scope (D-024); do not show a Read Aloud control.

**Import:** select files or drag them in; show format/size limits before import, individual progress, processing states, cancellation/retry, and concise errors. Do not block the whole library while jobs process.

**Settings:** simple groups for appearance/reading preferences, PC storage, and backup/restore. Put destructive actions in a clearly labeled final area, not alongside common reading actions.

## Components and behavior

- Primary button: accent fill/on-accent text. Secondary: surface with control border. Destructive: clear text and confirmation, not a generic red primary action everywhere.
- Menus/dialogs/sheets: accessible focus trapping where modal, escape/back behavior, initial focus, and focus restoration. Long dialogs scroll internally without hiding actions.
- Reading appearance: render the selected text size at every width, including Arabic text. Canvas text, muted text, selection, and focus colors belong to its own theme, independently of the shell.
- Search: label, clear button, loading indicator, no-results explanation, and retry for failures.
- Toasts: brief confirmation for transient actions; persistent failures and upload/sync errors stay inline with recovery actions. Never rely on a toast for an unresolved data-loss risk.
- Loading: skeleton only where layout is known. Progress bars reflect real progress; processing with unknown duration is labeled, not fabricated as a percentage.
- Empty library: “Your library is empty” plus Add Books and supported-format help. No-results state retains filters and offers Clear filters.
- Save states: Saving…, Saved to this PC, and Needs attention. Saved never precedes durable service acknowledgement.
- Conflicts: for notes and bookmarks, show both versions (when and in which tab each was made) with explicit choices; preserve note text while the user decides. Reading positions do not prompt; the latest tab wins (D-029).
- Disabled features: explain format or browser limitations near the unavailable action; do not imply an upgrade will unlock an unsupported feature.
- Motion: subtle 120–180 ms UI transitions; respect reduced-motion preferences. No automatic page or cover animation.

## Accessibility and direction

Validate contrast against the actual background for text, focus, and controls; target WCAG 2.2 AA. Decorative token pairs are not automatically valid control boundaries. Use semantic HTML and real buttons/labels. Test keyboard-only use, screen readers, 200% zoom, touch, and dark/sepia states. Preserve book reading direction independently from application language; use logical CSS properties and `dir` rather than forcing all content LTR. Do not reverse icons that have no directional meaning.

## Required journeys and screen states

| Screen | Required content and states |
| --- | --- |
| Local start / recovery | Library without an account, runtime and session errors, disk usage, backup/restore and install/update help |
| Library | Continue Reading, grid/list, search/filter/sort, collections, storage usage, empty state; each book's More actions menu also offers original download and annotation export |
| Import panel | File selection, limits, progress, isolated validation/processing and per-file recovery |
| Book details | Metadata, format capabilities, original download, annotation export, delete |
| Reader | Content, navigation, search, display controls, bookmarks/notes, save status |
| Settings | Appearance/preferences, PC storage, backup/restore |

All screens need loading, empty, success, error, and offline/expired-session states where applicable. Dialogs return keyboard focus to the control that opened them.

**First read:** GitHub setup → `npm start` opens the browser → select local files → isolated processing → reader → durable PC save.

**Recover failed import:** see actionable failure → fix file or retry → no duplicate library entry and no stranded reservation.

**Backup and restore:** create a full backup → later, choose restore → validate/stage the archive → confirm replacing the library → verify results.

**Remove local data:** confirm library deletion → report cleanup → explain user-managed backups; uninstall instructions preserve user data unless explicitly removed.

## Design acceptance

Before marking a UI task complete, inspect at 360 px and desktop widths, with a long book title and missing cover, light/dark shell, all three reading canvases where applicable, Arabic content, keyboard focus, and the relevant loading/error/empty states. Use the same tokens in every view. Follow [TESTING.md](../TESTING.md) for the broader release gate.
