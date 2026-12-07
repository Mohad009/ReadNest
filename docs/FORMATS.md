# Format support

“Supported” must specify what works: opening, layout, search, and annotation are separate capabilities. Narration is out of scope (D-024). This format contract applies to the Windows local edition. It does not include OCR. Qualify actual browser/engine results separately.

| Format | Phase | Reading and navigation | Search / notes |
| --- | --- | --- | --- |
| Reflowable EPUB 2/3, DRM-free | MVP | Chapters, images, basic tables, footnotes, links, font changes, LTR/RTL | Search, highlights, and notes for extractable text |
| PDF, unencrypted | MVP | Original pages, zoom, fit width/page, page selection, available outline | Search/select only with usable text layer; bookmarks; PDF notes deferred |
| UTF-8 TXT | MVP | Reflowable paragraphs; preserve source text | Search, highlights, notes |
| Scanned PDF | MVP viewer only | Image pages and page bookmarks | No text search or selection without later OCR |
| Fixed-layout EPUB | Next | Dedicated layout validation before advertising support | Capabilities depend on text and reading order |
| DOCX | Next | Controlled conversion to readable content; preserve original | Disclose possible layout changes |
| FB2 | Next | Parse into a normalized reading model | Enable only after text/locator validation |
| CBZ | Next | Ordered comic images and page navigation | No text search without OCR |
| MOBI/AZW3, DRM-free | Later | Conversion and licensing review before any support claim | No promise to open protected purchases |
| CBR, DJVU, ODT, RTF, legacy DOC | Later | Separate security and rendering evaluation | Publish specific limitations |

MVP rejects encrypted/password-protected files, DRM-protected ebooks, unsupported formats, invalid archives, and structurally unreadable files with actionable explanations. EPUB scripts, embedded executable content, media overlays, and complex interactive features are outside the support contract. If unsupported EPUB features are detected, show a warning or reject the file; never claim full EPUB conformance.

## Integration gate

Do not label a format supported until its declared viewing, locator, annotation, and search behaviors pass against lawful sample files. Separate unavailable controls by capability rather than only extension. For image-only PDFs, disable text-only features and explain why. Record verified engine versions and format exceptions in [DECISIONS.md](DECISIONS.md).
