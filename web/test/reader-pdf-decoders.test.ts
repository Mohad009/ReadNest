// Scanned PDFs (FORMATS.md, Scanned PDF; DES-0002 Behaviour 5; R1/F1 of the T-0013 review): their page images are usually
// JBIG2, CCITT fax or JPEG 2000, which PDF.js 6.4.299 decodes only through its WasmImage decoders. The reader runs with
// WebAssembly off, so PDF.js imports the plain-JavaScript decoders from `${wasmUrl}<fixed name>`; the reader's `wasmUrl` is a
// module of its own making that hands over the decoders the build serves (pdf-decoders.ts). These tests run PDF.js itself
// (the legacy build, which runs in Node; its decoder loading is the same code) on a CCITT image-only PDF built here.
//
// In the frame the module is a blob URL; Node cannot import blob URLs, so here it is a data URL. Both are resolved without
// their fragment, and in both the fragment is part of the module's URL.
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DECODER_FILES, decoderFolder, decoderModuleSource, decoderUrls, documentOptions } from '../src/features/reader/adapters/pdf-decoders.ts';

type ImageObject = { width: number; height: number; data: Uint8Array | Uint8ClampedArray } | null;
type Pdfjs = {
  getDocument(source: Record<string, unknown>): {
    promise: Promise<{ getPage(n: number): Promise<PdfPage> }>;
    destroy(): Promise<void>;
  };
  OPS: Record<string, number>;
};
type PdfPage = {
  getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
  objs: { get(id: string, callback: (value: ImageObject) => void): void };
};

const loadPdfjs = async (): Promise<Pdfjs> => (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as Pdfjs;

/** The module PDF.js is given as its decoder folder, as a data URL (a blob URL in the frame). */
const folderFor = (urls: ReturnType<typeof decoderUrls>): string =>
  decoderFolder(`data:text/javascript,${encodeURIComponent(decoderModuleSource(urls, 'http://localhost:1/r/grant/'))}`);

const SIZE = 16;

/**
 * A 16 x 16 bilevel image in which every row is 4 white pixels, 8 black and 4 white, CCITT coded with parameter K (ITU-T T.4
 * and T.6): K = 0 is Group 3 one-dimensional, each row its runs (white 4 = 1011, black 8 = 000101); K = -1 is Group 4, what
 * scanners and `tiff2pdf` write: the first row in horizontal mode (001, white 4, black 8) then vertical mode 0 (1) to its end,
 * and every later row, the same as the one above, three vertical-mode-0 codes.
 */
type K = 0 | -1;
function ccittImage(k: K): Uint8Array {
  const bits = k === 0 ? ('1011' + '000101' + '1011').repeat(SIZE) : '001' + '1011' + '000101' + '1' + '111'.repeat(SIZE - 1);
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i += 1) if (bits[i] === '1') bytes[i >> 3] |= 0x80 >> (i & 7);
  return bytes;
}

/** A one-page PDF whose page is that image and nothing else (no text layer: a scanned page). */
function scannedPdf(image: Uint8Array, k: K): Uint8Array {
  const encoder = new TextEncoder();
  const content = 'q 160 0 0 160 0 0 cm /Im0 Do Q';
  const imageDict = `<< /Type /XObject /Subtype /Image /Width ${SIZE} /Height ${SIZE} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K ${k} /Columns ${SIZE} /Rows ${SIZE} >> /Length ${image.length} >>`;
  const objects: (string | Uint8Array)[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 160 160] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    image,
  ];
  const parts: Uint8Array[] = [encoder.encode('%PDF-1.7\n')];
  let length = parts[0].length;
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(length);
    const chunks =
      typeof object === 'string'
        ? [encoder.encode(`${index + 1} 0 obj\n${object}\nendobj\n`)]
        : [encoder.encode(`${index + 1} 0 obj\n${imageDict}\nstream\n`), object, encoder.encode('\nendstream\nendobj\n')];
    for (const chunk of chunks) {
      parts.push(chunk);
      length += chunk.length;
    }
  });
  const entries = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(encoder.encode(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`));
  const pdf = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    pdf.set(part, at);
    at += part.length;
  }
  return pdf;
}

/** Opens the PDF with `options` and returns its page's image as PDF.js decoded it, or null when PDF.js could not decode it. */
async function decodedImage(options: Record<string, unknown>, k: K = -1): Promise<ImageObject> {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({ data: scannedPdf(ccittImage(k), k), verbosity: 0, ...options });
  try {
    const page = await (await task.promise).getPage(1);
    const operators = await page.getOperatorList();
    const at = operators.fnArray.findIndex((fn) => fn === pdfjs.OPS.paintImageXObject);
    assert.notEqual(at, -1, 'the page paints its image');
    const id = operators.argsArray[at][0] as string;
    return await new Promise<ImageObject>((resolve) => page.objs.get(id, resolve));
  } finally {
    await task.destroy();
  }
}

test('each decoder PDF.js asks for by name is a file of pdfjs-dist 6.4.299, which the build copies and serves', async () => {
  const urls = decoderUrls();
  assert.deepEqual(Object.keys(urls).sort(), [...DECODER_FILES].sort());
  for (const name of DECODER_FILES) {
    const url = new URL(urls[name]);
    assert.equal(url.protocol, 'file:', 'in Node the bundler has not rewritten it: it names the package file');
    assert.ok(url.pathname.endsWith(`/node_modules/pdfjs-dist/wasm/${name}`), url.pathname);
    assert.ok((await stat(fileURLToPath(url))).isFile(), `${name} exists`);
  }
});

test('the decoder module names each decoder by its absolute address: the bundler gives paths from the root, which a blob cannot resolve', () => {
  const source = decoderModuleSource(
    { 'jbig2_nowasm_fallback.js': '/_next/static/media/jbig2_nowasm_fallback.0c_u.js', 'openjpeg_nowasm_fallback.js': '/_next/static/media/openjpeg_nowasm_fallback.2j_1.js' },
    'http://localhost:4321/r/grant-1/',
  );
  assert.match(source, /"jbig2_nowasm_fallback\.js":"http:\/\/localhost:4321\/_next\/static\/media\/jbig2_nowasm_fallback\.0c_u\.js"/);
  assert.match(source, /"openjpeg_nowasm_fallback\.js":"http:\/\/localhost:4321\/_next\/static\/media\/openjpeg_nowasm_fallback\.2j_1\.js"/);
  assert.doesNotMatch(source, /"\/_next/, 'no path from the root is left');
});

test('the decoder folder hands each fixed name its own decoder, and refuses any other name', async () => {
  const folder = folderFor(decoderUrls());
  assert.ok(folder.endsWith('/'), 'PDF.js requires a trailing slash');
  const exportsOf = async (name: string): Promise<string[]> => {
    const factory = ((await import(`${folder}${name}`)) as { default: () => Promise<Record<string, unknown>> }).default;
    return Object.keys(await factory()).filter((key) => /_decode$/.test(key)).sort();
  };
  assert.deepEqual(await exportsOf('jbig2_nowasm_fallback.js'), ['_ccitt_decode', '_jbig2_decode']);
  assert.deepEqual(await exportsOf('openjpeg_nowasm_fallback.js'), ['_jp2_decode']);
  await assert.rejects(import(`${folder}qcms_bg.wasm`), /does not bundle this decoder/);
});

test("with the reader's document options a CCITT fax page image (Group 4 and Group 3) is decoded with WebAssembly off", async () => {
  const options = documentOptions(folderFor(decoderUrls()));
  assert.equal(options.useWasm, false, 'WebAssembly stays off (DES-0002 rule 6)');
  for (const k of [-1, 0] as const) {
    const image = await decodedImage(options, k);
    assert.ok(image !== null, `PDF.js decoded the image (K = ${k})`);
    assert.equal(image.width, SIZE);
    assert.equal(image.height, SIZE);
    // One bit per pixel, a row in 2 bytes, 1 = white (DeviceGray, no /Decode): 4 white, 8 black, 4 white on every row.
    assert.deepEqual(Array.from(image.data.slice(0, 2 * SIZE)), Array.from({ length: SIZE }, () => [0xf0, 0x0f]).flat(), `K = ${k}`);
  }
});

test('without a decoder folder (the options before R1/F1) the same image is not decoded, so the page would stay white', async () => {
  const withoutFolder: Record<string, unknown> = { ...documentOptions('unused/') };
  delete withoutFolder.wasmUrl;
  assert.equal(await decodedImage(withoutFolder), null);
});
