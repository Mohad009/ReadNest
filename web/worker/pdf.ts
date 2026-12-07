// PDF preparation in the worker (DES-0002, "Untrusted input", "Data ownership"). PDF.js 6.4.299 opens the document with no font
// loading (it has no eval path); the worker records the page count, title, author, outline and whether the first pages carry text. Any
// encryption is refused (FORMATS.md): a password the reader would have to type, and owner-only encryption alike. The original is
// served to the frame as it is, so the prepared output is only manifest.json.
import { createHash } from 'node:crypto';

export type PdfRejection = 'corrupt_pdf' | 'encrypted_pdf';

export type PdfOutlineEntry = { title: string; page: number | null; children: PdfOutlineEntry[] };

export type PdfPrepared = {
  ok: true;
  manifest: {
    format: 'pdf';
    schema_version: 1;
    content_version: string;
    page_count: number;
    has_text: boolean;
    title_guess: string | null;
    author_guess: string | null;
    outline: PdfOutlineEntry[];
  };
};

export type PdfResult = PdfPrepared | { ok: false; code: PdfRejection };

const TEXT_MAX = 500;
const TEXT_PAGES = 10;
const OUTLINE_MAX_ENTRIES = 1000;
const OUTLINE_MAX_DEPTH = 6;

const clip = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text === '' ? null : Array.from(text).slice(0, TEXT_MAX).join('');
};

/** The header must be within the first 1 KiB (DES-0002). */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024)).toString('latin1').includes('%PDF-');
}

/** A trailer naming an /Encrypt dictionary, found without parsing: the belt to PDF.js's braces. */
export function declaresEncryption(bytes: Uint8Array): boolean {
  return /\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1'));
}

type PdfjsOutlineItem = { title?: unknown; dest?: unknown; items?: PdfjsOutlineItem[] };
type PdfjsDocument = {
  numPages: number;
  getMetadata(): Promise<{ info?: Record<string, unknown> }>;
  getOutline(): Promise<PdfjsOutlineItem[] | null>;
  getDestination(name: string): Promise<unknown[] | null>;
  getPageIndex(ref: unknown): Promise<number>;
  getPage(n: number): Promise<{ getTextContent(): Promise<{ items: { str?: string }[] }>; cleanup(): void }>;
};

export async function preparePdf(bytes: Uint8Array): Promise<PdfResult> {
  if (!hasPdfHeader(bytes)) return { ok: false, code: 'corrupt_pdf' };
  if (declaresEncryption(bytes)) return { ok: false, code: 'encrypted_pdf' };
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      // PDF.js 6 has no eval-based code path left (its isEvalSupported option is gone).
      disableFontFace: true,
      useSystemFonts: false,
      stopAtErrors: true,
      verbosity: 0,
  });
  let doc: PdfjsDocument;
  try {
    doc = (await task.promise) as unknown as PdfjsDocument;
  } catch (error) {
    await task.destroy().catch(() => undefined);
    return { ok: false, code: (error as { name?: string } | null)?.name === 'PasswordException' ? 'encrypted_pdf' : 'corrupt_pdf' };
  }
  try {
    const info = (await doc.getMetadata()).info ?? {};
    if (info.EncryptFilterName) return { ok: false, code: 'encrypted_pdf' };

    let entries = 0;
    const pageOf = async (dest: unknown): Promise<number | null> => {
      try {
        const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
        if (!Array.isArray(explicit) || explicit.length === 0) return null;
        const target = explicit[0];
        const index = typeof target === 'number' ? target : await doc.getPageIndex(target);
        return Number.isInteger(index) && index >= 0 && index < doc.numPages ? index + 1 : null;
      } catch {
        return null;
      }
    };
    const outlineOf = async (items: PdfjsOutlineItem[] | null | undefined, depth: number): Promise<PdfOutlineEntry[]> => {
      const out: PdfOutlineEntry[] = [];
      if (!items || depth > OUTLINE_MAX_DEPTH) return out;
      for (const item of items) {
        if (entries >= OUTLINE_MAX_ENTRIES) break;
        entries += 1;
        out.push({ title: clip(item.title) ?? 'Untitled', page: await pageOf(item.dest), children: await outlineOf(item.items, depth + 1) });
      }
      return out;
    };
    const outline = await outlineOf(await doc.getOutline(), 0);

    let hasText = false;
    for (let n = 1; n <= Math.min(doc.numPages, TEXT_PAGES) && !hasText; n += 1) {
      const page = await doc.getPage(n);
      hasText = (await page.getTextContent()).items.some((item) => typeof item.str === 'string' && item.str.trim() !== '');
      page.cleanup();
    }

    if (!Number.isInteger(doc.numPages) || doc.numPages < 1) return { ok: false, code: 'corrupt_pdf' };
    return {
      ok: true,
      manifest: {
        format: 'pdf',
        schema_version: 1,
        content_version: createHash('sha256').update(bytes).digest('hex'),
        page_count: doc.numPages,
        has_text: hasText,
        title_guess: clip(info.Title),
        author_guess: clip(info.Author),
        outline,
      },
    };
  } catch {
    return { ok: false, code: 'corrupt_pdf' };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}
