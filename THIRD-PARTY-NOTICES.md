# Third-party notices

Readnest's own code is released under the MIT licence (see `LICENSE`).

This file lists third-party material that is copied into the Readnest build or
distributed with it, with the licence of each. Packages installed through npm
keep their own licences in `node_modules/`; they are not copied into the source
tree.

## Material copied into the build

M-0001 (local runtime and TXT reading) copies no third-party fonts, images,
icons or source files. M-0002 copies the Readium and PDF.js material below.

### Readium (EPUB reader, T-0012)

The reader frame's scripts (`.next/static/` in the build, served only on the
content origin) bundle the following, installed through npm from the lockfile
(D-029):

- `@readium/navigator` 2.10.0, BSD 3-Clause licence, Copyright (c) 2022,
  Readium Foundation. It carries, inside its own `dist/`:
  - Readium CSS 2.0.5 (`@readium/css`), the stylesheets the navigator injects
    into each content document, BSD 3-Clause licence, Copyright (c) 2017–2026
    Readium Foundation;
  - `path-browserify` 1.0.1, MIT licence, Copyright (c) James Halliday and
    contributors.
- `@readium/shared` 2.5.0, `@readium/navigator-html-injectables` 2.8.0,
  `@readium/helpers` 1.1.0 and `@readium/decorator` 1.2.0, BSD 3-Clause
  licence, Copyright (c) Readium Foundation.

The BSD 3-Clause licence of these packages:

> Redistribution and use in source and binary forms, with or without
> modification, are permitted provided that the following conditions are met:
>
> 1. Redistributions of source code must retain the above copyright notice,
>    this list of conditions and the following disclaimer.
> 2. Redistributions in binary form must reproduce the above copyright notice,
>    this list of conditions and the following disclaimer in the documentation
>    and/or other materials provided with the distribution.
> 3. Neither the name of the copyright holder nor the names of its
>    contributors may be used to endorse or promote products derived from this
>    software without specific prior written permission.
>
> THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
> AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
> IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
> ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
> LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
> CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
> SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
> INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
> CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
> ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
> POSSIBILITY OF SUCH DAMAGE.

`user-agent-data-types` 0.4.3 (MIT), a dependency of `@readium/helpers`,
provides TypeScript types only and adds nothing to the build.

### PDF.js (PDF reader, T-0013)

The reader frame's scripts and assets (`.next/static/` in the build, served
only on the content origin) bundle the following from `pdfjs-dist` 6.4.299,
installed through npm from the lockfile (D-029):

- PDF.js's display layer (`build/pdf.mjs`) and its worker
  (`build/pdf.worker.min.mjs`), Apache License 2.0, Copyright Mozilla
  Foundation and the PDF.js contributors. The full licence text is
  `node_modules/pdfjs-dist/LICENSE` (Apache License, Version 2.0,
  http://www.apache.org/licenses/LICENSE-2.0).
- The text layer's style rules in `web/src/features/reader/frame/frame.css`,
  adapted from `web/pdf_viewer.css` of the same package, under the same
  Apache License 2.0.
- The PDF.js standard fonts (`standard_fonts/`), copied unmodified into
  `.next/static/media/`, which the frame loads from its own origin for a
  standard PDF font (Symbol, ZapfDingbats, or one the PC has no match for):
  - `FoxitDingbats.pfb`, `FoxitFixed*.pfb`, `FoxitSerif*.pfb` and
    `FoxitSymbol.pfb`, Copyright 2014 PDFium Authors, under the BSD-style
    licence of `standard_fonts/LICENSE_FOXIT`:

    > Redistribution and use in source and binary forms, with or without
    > modification, are permitted provided that the following conditions are
    > met:
    >
    > - Redistributions of source code must retain the above copyright
    >   notice, this list of conditions and the following disclaimer.
    > - Redistributions in binary form must reproduce the above copyright
    >   notice, this list of conditions and the following disclaimer in the
    >   documentation and/or other materials provided with the distribution.
    > - Neither the name of Google Inc. nor the names of its contributors may
    >   be used to endorse or promote products derived from this software
    >   without specific prior written permission.
    >
    > THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS
    > IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED
    > TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A
    > PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER
    > OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
    > EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
    > PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
    > PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
    > LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
    > NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
    > SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
  - `LiberationSans-Regular.ttf`, `-Bold.ttf`, `-Italic.ttf` and
    `-BoldItalic.ttf`, Copyright © 2007-2011 Red Hat, Inc., under the
    Liberation font licence of `standard_fonts/LICENSE_LIBERATION`: the GNU
    General Public License, version 2, with the font exception (a document
    that uses or embeds the font is not thereby covered by the GPL).
    LIBERATION is a trademark of Red Hat, Inc. The fonts are distributed
    unmodified; their full licence text, with the GPL v2, is that file.
- PDF.js's plain-JavaScript image decoders (`wasm/`), copied unmodified into
  `.next/static/media/`, which the frame's PDF.js worker loads from its own
  origin to decode the JBIG2, CCITT fax and JPEG 2000 images of scanned pages
  with WebAssembly off (`web/src/features/reader/adapters/pdf-decoders.ts`):
  - `jbig2_nowasm_fallback.js`, compiled from PDFium's JBIG2 and CCITT fax
    decoders, Copyright 2014 The PDFium Authors, under the BSD-style licence
    of `wasm/LICENSE_JBIG2` (the same conditions as the Foxit fonts above;
    that file also carries the full Apache License 2.0 text), and PDF.js's
    wrapper around them, Copyright
    2026 Mozilla Foundation, Apache License 2.0 (`wasm/LICENSE_PDFJS_JBIG2`).
  - `openjpeg_nowasm_fallback.js`, compiled from OpenJPEG, Copyright
    2002-2014 Universite catholique de Louvain (UCL), Belgium, Professor
    Benoit Macq, Antonin Descampe, Francois-Olivier Devaux, Herve Drolon
    (FreeImage Team), Yannick Verschueren, David Janssens, 2011-2012 Centre
    National d'Etudes Spatiales (CNES), France and 2012 CS Systemes
    d'Information, France, and PDF.js's wrapper around it, Copyright 2024
    Mozilla Foundation, both under the 2-clause BSD licence of
    `wasm/LICENSE_OPENJPEG` and `wasm/LICENSE_PDFJS_OPENJPEG`:

    > Redistribution and use in source and binary forms, with or without
    > modification, are permitted provided that the following conditions are
    > met:
    >
    > 1. Redistributions of source code must retain the above copyright
    >    notice, this list of conditions and the following disclaimer.
    > 2. Redistributions in binary form must reproduce the above copyright
    >    notice, this list of conditions and the following disclaimer in the
    >    documentation and/or other materials provided with the distribution.
    >
    > THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS
    > IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED
    > TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A
    > PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER
    > OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
    > EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
    > PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
    > PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
    > LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
    > NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
    > SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

  The WebAssembly builds of the same decoders (`jbig2.wasm`,
  `openjpeg.wasm`) and the other files of `wasm/` are not copied.

## Runtime dependencies that read imported books

Installed through npm from the lockfile, not copied into the source tree. The
book-preparation worker reads them (D-025, D-026):

- `@xmldom/xmldom` 0.9.12, MIT licence: parses EPUB package and content
  documents.
- `pdfjs-dist` 6.4.299, Apache License 2.0: reads PDF documents. Its optional
  dependency `@napi-rs/canvas` (MIT) is installed by npm but not used: the
  worker's permission model refuses native add-ons, and nothing in Readnest
  renders a PDF on the server.

`fflate`, named in D-025, is not used: Node's own `node:zlib` inflates EPUB
entries, with an output cap that bounds archive bombs.

## Status

Open decision O-012 completes this file, including a check of the licences of
all dependencies and their transitive dependencies, before the first tagged
release.
