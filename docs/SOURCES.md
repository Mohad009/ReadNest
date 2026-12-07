# Sources and specification provenance

The initial references were researched 30 September 2026; the modular pack was reorganized 19 October 2026. Additional official pricing, competitor, licensing and local-hosting documentation was reviewed 22 October 2026 during the user-confirmed requirements review. Source research does not verify application integration or installed-version behavior.

## Reader and browser foundations

- [ReadEra](https://readera.org/) and [Premium](https://readera.org/premium) — simplicity/mobile reference, not evidence of a web implementation.
- [Readium Web](https://readium.org/web/) — selected EPUB engine (Readium Navigator, D-029); confirm bundled-asset licences (O-012).
- [Mozilla PDF.js](https://mozilla.github.io/pdf.js/) — selected PDF engine (6.4.299, D-025).
- [Next.js self-hosting](https://nextjs.org/docs/app/guides/self-hosting) and [static exports](https://nextjs.org/docs/app/guides/static-exports) — a downloaded local server can serve browser UI; a static/file copy does not itself provide server persistence/jobs.
- [Next.js Route Handlers](https://nextjs.org/docs/app/getting-started/route-handlers) — API integration reference.
- [Web Speech API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Speech_API) and [SpeechSynthesisVoice.localService](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisVoice/localService) — historical; read-aloud is out of scope (D-024).
- [Browser storage quotas/eviction](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria) — browser cache is not a durable local library or backup.
- [MIT licence](https://opensource.org/license/mit) — original-code licensing direction; dependencies keep their own terms and require a compatibility/notice audit.

## Free infrastructure comparison

The 22 October 2026 Supabase/Firebase snapshot moved to [future/CLOUD.md](future/CLOUD.md) with the parked cloud plan (D-031).

## Competitive research and provenance

See [COMPETITORS.md](COMPETITORS.md) for dated official references and browser-versus-native qualifications. No competing reader was tested hands-on in this review.

All 72 original requirement IDs from Readnest-Requirements.md v1.1 remain in their owning files. Version 2.1 adds local and transfer/recovery IDs, marks paid-plan requirements excluded/retired, and aligns the two-edition scope after explicit user confirmation. Numeric limits, runtime choices, licences, availability, retention and voice claims retain their accepted/provisional/open distinctions in [DECISIONS.md](DECISIONS.md).

Before installing dependencies or relying on precise external APIs, prices or quotas, check current official documentation and the selected versions. Selected local components are recorded in D-025–D-029; cloud choices are deferred (D-031).
