# Reader comparison

Official documentation reviewed 22 October 2026 during the requirements interview. This is documentation research, not hands-on verification of playback, rendering, privacy, or reliability. Prices/allowances may change; recheck before publishing comparisons. The voice column is historical: read-aloud is out of scope (D-024).

| Reader | Browser/private-book workflow and sync | Voice qualification | Free/paid model |
| --- | --- | --- | --- |
| Readest | Web reader; personal books, progress, highlights and notes sync | Browser Web Speech documented; voice availability varies. Premium voice/hour claims are separate | 500 MB free cloud storage advertised; paid subscriptions/one-time upgrades and donations. [Pricing](https://www.readest.com/pricing), [Sync](https://www.readest.com/docs/sync), [Listen](https://www.readest.com/docs/listen) |
| BookFusion | Browser uploads/reader, progress and annotation sync | Standard browser/OS TTS included free; streaming realistic voices require higher plans. Downloadable realistic mobile voices do not establish web availability | Free 10-book allowance, with additional upload restrictions; subscriptions expand limits. [Pricing](https://www.bookfusion.com/pricing), [Web TTS](https://docs.bookfusion.com/docs/text-to-speech-&-audio/web) |
| Google Play Books | Personal EPUB/PDF uploads and cross-device annotations with a Google account | Built-in Read Aloud documented for mobile; do not label it an equivalent browser control | Personal upload workflow available without a reader subscription. Current numeric allowance not established by this review. [Uploads](https://support.google.com/googleplay/answer/11012086?hl=en-CA), [Voice](https://support.google.com/googleplay/answer/11938821?hl=en-GB) |
| PocketBook Cloud | Browser EPUB/PDF reading, uploads and synced positions/bookmarks/notes | Browser TTS not verified; app/device voice claims do not establish it | Terms describe free service; definitive current storage allowance not verified. [FAQ](https://cloud.pocketbook.digital/browser/en/faq/file_storage), [Terms](https://cloud.pocketbook.digital/browser/en/terms-of-use) |
| Koodo Reader | Web/local-first reader; connected-storage sync and optional sync service have different scope | TTS advertised; exact browser/voice combinations require testing | Free base reader; Pro sync after trial. Optional Koodo Sync excludes book files/covers. [Features](https://www.koodoreader.com/en), [FAQ](https://koodoreader.com/en/faq) |
| Readwise Reader | Browser EPUB/PDF/article reading, annotations and export | Browser TTS documented | 30-day trial; USD 12.99/month or USD 9.99/month billed annually at review time. [Pricing](https://readwise.io/pricing/reader), [TTS](https://docs.readwise.io/reader/docs/faqs/text-to-speech) |
| ReadEra | Mobile/offline interface reference; no official browser reader found | Do not infer browser speech from mobile capabilities | Base free/ad-free/no registration; one-time Premium adds Google Drive sync. [Reader](https://readera.org/), [Premium](https://readera.org/premium) |

## Implications for Readnest

Readest and BookFusion are direct browser/voice/sync comparators. Free cloud synchronization or basic narration alone is not a unique product claim. Existing storage allowances also cannot be compared with a whole Readnest deployment's shared free storage as if both were per-user quotas.

The user chose a community/portfolio project: a Windows PC reader first, with phone reading an open choice (O-014, D-031). Candidate strengths to test are simple browser reading, comfortable English/Arabic text, portable notes, reliable local backup/recovery, no account and no paid feature gates. This review does not prove that competitors handle any of these poorly.

Use lawful shared samples for future comparative journeys; test actual browser features separately from native-app features. Private-by-default storage is not proof of end-to-end encryption. Preserve an original interface and review licences before reusing any code or assets; an open-source competitor may impose obligations incompatible with an unqualified MIT distribution claim.

Product scope is authoritative in [PRODUCT.md](PRODUCT.md), choice status in [DECISIONS.md](DECISIONS.md), and release gates in [TESTING.md](TESTING.md).
