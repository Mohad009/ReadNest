// PDF.js's image decoders for JBIG2, CCITT fax (G3/G4) and JPEG 2000, the codecs of most scanned books (FORMATS.md, Scanned
// PDF). PDF.js 6.4.299 decodes those three only through its WasmImage decoders. With WebAssembly off (the content origin's CSP
// allows no wasm compilation, DES-0002 rule 6) its worker imports the plain-JavaScript build of each decoder instead:
// `import(`${wasmUrl}${name}`)`, where `name` is `jbig2_nowasm_fallback.js` or `openjpeg_nowasm_fallback.js`. Without a
// `wasmUrl` that import fails and the page's picture is left out, so a scanned page stays white.
//
// The two files are copied unmodified into the build (`new URL(..., import.meta.url)`, THIRD-PARTY-NOTICES.md) and served from
// the content origin, but under hashed names (`/_next/static/media/jbig2_nowasm_fallback.<hash>.js`), while PDF.js asks for
// fixed names in one folder. So the folder PDF.js is given is a small module of the frame's own making, as a blob URL followed
// by `#/`: a blob URL is resolved without its fragment, so `<blob>#/jbig2_nowasm_fallback.js` loads that module, which reads
// the name back from its own URL and hands over the decoder the build serves under that name. Each name is its own module
// (the fragment is part of the module's URL), so each decoder gets its own instance. Blob scripts and same-origin scripts are
// what the content CSP already allows (`script-src 'self' 'unsafe-inline' blob:`); nothing else is loaded.

/** The decoder files PDF.js asks for by name (pdf.worker.mjs: `JBig2CCITTFaxImage` and `JpxImage`, `_noWasmFilename`). */
export const DECODER_FILES = ['jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js'] as const;
export type DecoderFile = (typeof DECODER_FILES)[number];

/**
 * Where this build serves each decoder. The bundler may give these as paths from the root of the origin
 * (`/_next/static/media/...`); decoderModuleSource makes them absolute.
 */
export function decoderUrls(): Record<DecoderFile, string> {
  return {
    'jbig2_nowasm_fallback.js': new URL('../../../../node_modules/pdfjs-dist/wasm/jbig2_nowasm_fallback.js', import.meta.url).href,
    'openjpeg_nowasm_fallback.js': new URL('../../../../node_modules/pdfjs-dist/wasm/openjpeg_nowasm_fallback.js', import.meta.url).href,
  };
}

/**
 * The source of the module PDF.js imports as `<folder><name>`: it reads `<name>` from its own URL's fragment and re-exports
 * the default export (the decoder's factory) of the file served for that name. Any other name fails to load, as a missing
 * file would. The URLs are resolved against `base` (the frame's own address): the module is a blob, and a path from the root
 * means nothing to a blob URL.
 */
export function decoderModuleSource(urls: Record<DecoderFile, string>, base: string): string {
  const absolute = Object.fromEntries(DECODER_FILES.map((name) => [name, new URL(urls[name], base).href]));
  return [
    `const files = ${JSON.stringify(absolute)};`,
    "const name = new URL(import.meta.url).hash.replace(/^#\\/?/, '');",
    "if (!Object.hasOwn(files, name)) throw new Error('Readnest does not bundle this decoder.');",
    'export default (await import(files[name])).default;',
  ].join('\n');
}

/** The `wasmUrl` for PDF.js: the module's URL as a folder (PDF.js requires the trailing slash and appends the file name). */
export const decoderFolder = (moduleUrl: string): string => `${moduleUrl}#/`;

/**
 * The document options the reader opens every PDF with, apart from the data, the worker and the standard-font factory: no
 * fetching from the worker, no WebAssembly, the decoders from `wasmUrl`, no XFA forms, and a page that has errors still drawn.
 */
export function documentOptions(wasmUrl: string) {
  return { useWorkerFetch: false, useWasm: false, wasmUrl, enableXfa: false, stopAtErrors: false } as const;
}
