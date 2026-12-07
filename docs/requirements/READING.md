# Reading and annotations

Priority: **MVP** gates the Windows local release; **Next/Later** follows it. Keep IDs stable. See [Product](../PRODUCT.md) and [local requirements](LOCAL.md). All reading/annotation MVP capabilities apply subject to the format/browser matrix. Narration (section F) is out of scope under D-024.

## D. Reader interface

- **READ-01 — MVP:** Open ready books into a distraction-free reader with a collapsible toolbar; remember the last saved location.
- **READ-02 — MVP:** Provide table of contents where available, next/previous navigation, progress indication, and return-to-library. Restore the library filter and scroll position on return.
- **READ-03 — MVP:** For EPUB/TXT, support font size, a small font-family selection, line height, content width/margins, and light/dark/sepia themes. Settings must not change the saved logical location.
- **READ-04 — MVP:** Use scrolling as the baseline reading mode. Paginated EPUB layout is Next scope; PDF retains its document pages in a scrolling viewer.
- **READ-05 — MVP:** PDF controls include zoom, fit width/page, page number entry, and outline if present. Do not show EPUB font controls as if they can reflow PDF text.
- **READ-06 — MVP:** Search within supported text; indicate match count, jump between matches, and handle cancellation or large books without freezing the interface.
- **READ-07 — MVP:** Preserve Arabic/RTL and mixed-direction book content where supported. EPUB reading direction follows publication metadata with a user override. An English application interface is the baseline; Arabic interface localization is Next scope.
- **READ-08 — MVP:** Support keyboard navigation, visible focus, named controls, and sensible tab order. Touch must not be broken on Windows touch screens (D-031). Fullscreen is optional enhancement, not required to read.
- **READ-09 — MVP:** Handle footnote and internal links without losing the prior position. External links require explicit activation and must not navigate the app unexpectedly.
- **READ-10 — MVP:** Save reading position at least every five seconds during navigation and on supported lifecycle events; do not rely only on page close. Show pending/saved/error state unobtrusively. Saved state requires durable PC persistence. Ship operation IDs, revision checks and durable pending changes alongside this feature.

Acceptance: changing font, window size, or theme returns to the same passage, rather than a page number from a previous layout.

## E. Bookmarks, highlights, and notes

- **ANN-01 — MVP:** Create, list, rename, navigate to, and delete bookmarks in all MVP formats.
- **ANN-02 — MVP:** Highlight EPUB/TXT selections using a small color palette; attach and edit plain-text notes. Canceling selection must not create an annotation.
- **ANN-03 — MVP:** Show an annotation panel per book, searchable by selected text and note text. Selecting an entry returns to its passage.
- **ANN-04 — MVP:** Store EPUB locators plus quoted text/context; TXT normalized text offsets plus quote/context; PDF bookmarks use page identity and relative position. Never use only viewport page numbers for reflowable content.
- **ANN-05 — MVP:** Export a book's notes/highlights as Markdown and structured JSON with title, author, locator, quoted passage, note, and timestamps. Exports are private downloads initiated by the owner.
- **ANN-06 — Next:** Add PDF text highlights using page-relative coordinates/quadrilaterals, PDF notes, and an all-books annotation view.

Acceptance: a highlight still identifies the original passage after a font change, reload, and backup restore. An unresolved anchor is visibly marked; it must not silently attach to unrelated text.

## F. Voice reading — removed from scope

D-024 (3 November 2026) removes read-aloud from the MVP of both editions. TTS-01–TTS-10 below are retained only as a record for a possible future scope decision; they gate no release, and no listening position, voice preference or Read Aloud control is implemented.

- **TTS-01 — Removed (was MVP):** Offer Read Aloud for supported EPUB/TXT text, starting from a selected passage or the current logical reading position.
- **TTS-02 — Removed (was MVP):** Provide play, pause, resume, stop, previous/next text segment, available voice selection, and playback rate. Proposed rate range: 0.5–2.0, clamped to tested voice support.
- **TTS-03 — Removed (was MVP):** Read in logical publication order and advance through chapters. Highlight the active segment; word-by-word highlighting is optional because boundary events vary.
- **TTS-04 — Removed (was MVP):** Persist listening position separately from visual reading position. Let users explicitly jump the reader to the listening position; narration must not unexpectedly overwrite manual navigation.
- **TTS-05 — Removed (was MVP):** Enumerate voices available on the current browser/device. Store language preference in the active local profile or synchronized cloud preferences, but resolve voice identifiers per device; unavailable voices trigger a selectable fallback, never silent wrong-language playback.
- **TTS-06 — Removed (was MVP):** Distinguish local and remote voices when the browser reports it. Explain before activating a remote voice that text may be processed by that voice service. Do not describe all browser speech as private or offline.
- **TTS-07 — Removed (was MVP):** Handle no voices, speech API unavailability, long passages, voice errors, lost connectivity, and interrupted playback with understandable messages and preserved segment position.
- **TTS-08 — Removed (was MVP):** Guarantee only tested foreground playback on the published compatibility matrix. Do not promise uninterrupted narration while the browser is backgrounded or the phone is locked. Show the limitation before the first listening session.
- **TTS-09 — Removed (was Next):** Add sleep timer and qualified text-PDF narration with a warning about document reading order. Scanned pages remain unavailable unless OCR is added.
- **TTS-10 — Removed (was Later):** Evaluate cloud narration for consistent voices. Require explicit user opt-in, provider disclosure, quotas, cost controls, and separate retention/deletion rules for generated audio. No book text is sent to a paid voice provider by default.

Former acceptance (not a current gate): a tested long EPUB can play across a chapter boundary, pause, recover after an interruption, and resume near the saved segment. Missing-language voices must not be presented as guaranteed Arabic/English support.

Related: [Product](../PRODUCT.md), [formats](../FORMATS.md), [design](../design/DESIGN.md), [testing](../TESTING.md).
