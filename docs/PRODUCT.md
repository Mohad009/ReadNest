# Product and scope

Readnest is a free, ad-free, open-source browser reader for personal ebooks that runs on the reader's own Windows PC. Version 1 promises one thing: comfortable reading of your own EPUB/PDF/TXT books on your Windows PC, with dependable resume (D-031). ReadEra is a reference for simplicity, with Readnest's own branding, interface, and implementation.

The first reader is the project owner, reading their own books. Technically comfortable Windows testers follow: people who can install Node and run a few commands from a README. Casual readers become the audience only once a one-click launcher exists. Advanced research workflows are secondary. Read-aloud/narration is outside the current scope (D-024).

Reading on a phone is not part of version 1. How phone reading could be delivered (LAN access to the local runtime, sync through the reader's own storage, or a hosted service) is open choice O-014, decided after Stage 2. The earlier hosted cloud beta plan is parked in [future/CLOUD.md](future/CLOUD.md) and gates nothing.

All functionality is free. Optional external GitHub Sponsors support unlocks no features and never interrupts reading. Plan with zero sponsorship income. Original application code will use MIT, subject to dependency licence compatibility and required notices. The licence file and dependency inventory must accompany the first code release.

This is an agreed implementation brief, not evidence of working software. Accepted choices, provisional limits, and open questions are distinguished in [DECISIONS.md](DECISIONS.md).

## The local edition

| Concern | Windows local edition |
| --- | --- |
| Start | Clone the GitHub repository at a release tag, run `npm ci` and `npm run build`, then `npm start`, which opens the browser (D-031) |
| Identity | One local profile, protected by a one-use launch link and a session cookie; no account or separately administered database |
| Persistence | Books, metadata, notes, preferences, and jobs on PC disk; browser cache clearing must not erase them |
| Connectivity | Reading/import/notes after installation without internet, verified before advertised |
| Continuation | Same-PC resume; full backup and restore |
| Capacity | Disk availability and tested parser limits |
| Availability | User starts/stops the local runtime |

Build order: shared reader foundations → usable Windows local edition → decide O-014. One-click launchers, macOS/Linux support and LAN access require later validation and scope review.

The README on GitHub is the public landing page: what Readnest does, screenshots, format limits, setup, and an optional Sponsors link. There is no hosted site or demo.

## Product principles

- Start reading with few steps, minimal clutter, keyboard access, and comfortable themes.
- Keep books private by default; isolate untrusted publication content.
- Advertise viewing, search, and note capabilities separately for each format.
- Preserve original files, stable passage locations, and user annotations.
- Distinguish Saving…, Saved to this PC, and failures.
- Show actual limits and actionable errors; never present fixtures or mocks as working services.

## Release boundaries

**MVP** in feature files means required for the Windows local release. **Next/Later** work is not a prerequisite. Requirements moved to [future/CLOUD.md](future/CLOUD.md) gate nothing.

| Capability | Local release | Next / Later |
| --- | --- | --- |
| EPUB/PDF/TXT reading | Yes, qualified by format | Additional formats |
| Progress and bookmarks | Persistent on PC | Additional layouts |
| Highlights and notes | EPUB/TXT | PDF annotations |
| Read-aloud | Not in scope (D-024) | Only after a new scope decision |
| Library, collections, metadata search | Yes | Tags, bulk tools |
| Originals, annotation export, deletion | Yes | Additional export formats |
| Full backup/restore | One versioned archive; restore replaces the library | Import into an existing library with merge (DATA-07) |
| Installation | Source install from a release tag | One-click launcher; additional OS support |
| Phone reading | Not in version 1 | Decided by O-014 |
| Sponsorship | Optional external link in the README | No paid plans or entitlements in agreed scope |

Explicit exclusions: native mobile apps, public catalogue, book sales, public file links, DRM removal, OCR, AI summaries/chat, audiobook hosting, collaborative annotations, narration, subscriptions, paid feature unlocks, and in-app payment processing.

## Language, success, and permissions

The interface starts in English. Arabic/RTL and mixed-direction books are mandatory test cases; Arabic interface translation is Next scope.

There is no telemetry (D-031). Version 1 succeeds when:

- the owner uses Readnest as their only PC ebook reader for 4 weeks;
- at least 3 testers set it up from the README without help;
- those testers report back through GitHub issues or a short check-in.

The local reader controls their own PC library. Every request to the local service must come from the intended browser page with a valid local session (see [SECURITY.md](SECURITY.md)).

Format capabilities belong in [FORMATS.md](FORMATS.md), behavior in the requirements files, visuals in [DESIGN.md](design/DESIGN.md), and decision status in [DECISIONS.md](DECISIONS.md).
