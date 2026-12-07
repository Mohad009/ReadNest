// EPUB preparation in the worker (DES-0002, "Untrusted input", "Data ownership"; D-029). Pure apart from hashing: it takes the
// original's bytes and returns either a rejection code or the prepared output, which prepare.ts writes into the work folder:
//   r/<file_key>        every resource the frame may load, sanitised where it is markup or CSS
//   publication.json    the Readium Web Publication manifest the frame reads
//   cover               the cover image, when the package declares a usable one
//   manifest.json       what the runner checks and records (contracts.ts, EpubManifestV1)
import { createHash } from 'node:crypto';
import path from 'node:path/posix';
import type { Element as XmlElement, Document as XmlDocument } from '@xmldom/xmldom';
import { EntityDeclarationError, noticeDocument, parseXml, sanitizeCss, sanitizeMarkup } from './sanitize.ts';
import { ZipRefusal, readCentralDirectory, readEntry, type ZipEntry, type ZipLimits } from './zip.ts';

/** The worker's own copy of contracts.ts's EPUB_LIMITS (it imports nothing from src/); web/test holds the two together. */
export const LIMITS: ZipLimits = { entries: 10_000, expandedBytes: 512 * 1024 * 1024, entryBytes: 64 * 1024 * 1024, ratio: 100, ratioFromBytes: 1024 * 1024 };

const FONT_OBFUSCATION = new Set(['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC']);
const COVER_MAX_BYTES = 5 * 1024 * 1024;
const TEXT_MAX = 500;

export type EpubRejection = 'invalid_archive' | 'archive_too_large' | 'drm_protected' | 'unsupported_layout';

export type EpubResource = { href: string; file_key: string; media_type: string; byte_size: number };

export type EpubPrepared = {
  ok: true;
  manifest: {
    format: 'epub';
    schema_version: 1;
    content_version: string;
    title_guess: string | null;
    author_guess: string | null;
    language: string | null;
    direction: 'ltr' | 'rtl' | null;
    cover: string | null;
    resources: EpubResource[];
    reading_order: string[];
  };
  publication: unknown;
  files: Map<string, Buffer>;
  cover: Buffer | null;
};

export type EpubResult = EpubPrepared | { ok: false; code: EpubRejection };

class Rejected extends Error {
  readonly code: EpubRejection;
  constructor(code: EpubRejection) {
    super(code);
    this.code = code;
  }
}

const reject = (code: EpubRejection): never => {
  throw new Rejected(code);
};

const textOf = (element: XmlElement | null | undefined): string => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
const clip = (text: string): string | null => (text === '' ? null : Array.from(text).slice(0, TEXT_MAX).join(''));

function elements(root: XmlDocument | XmlElement, localName: string): XmlElement[] {
  return Array.from(root.getElementsByTagNameNS('*', localName) as unknown as ArrayLike<XmlElement>);
}

/** A document that may be missing or broken (contents, NCX): null if it does not parse; a declared entity refuses the book. */
function parseOptional(text: string, mime: 'application/xhtml+xml' | 'text/xml'): XmlDocument | null {
  try {
    return parseXml(text, mime);
  } catch (error) {
    if (error instanceof EntityDeclarationError) return reject('invalid_archive');
    throw error;
  }
}

function parse(text: string, mime: 'application/xhtml+xml' | 'text/xml'): XmlDocument {
  try {
    return parseXml(text, mime) ?? reject('invalid_archive');
  } catch (error) {
    if (error instanceof EntityDeclarationError) return reject('invalid_archive');
    throw error;
  }
}

/** An href inside the archive, resolved against the document that names it; null when it leaves the archive or is not local. */
function resolveHref(base: string, href: string): string | null {
  const withoutFragment = href.split('#')[0] ?? '';
  if (withoutFragment === '' || /^[a-z][a-z0-9+.-]*:/i.test(withoutFragment) || withoutFragment.startsWith('/')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {
    return null;
  }
  const joined = path.normalize(path.join(path.dirname(base), decoded));
  return joined.startsWith('../') || joined === '..' || joined.startsWith('/') ? null : joined;
}

/** The archive path as the URL path the frame asks for: each segment percent-encoded. */
const encodePath = (name: string): string => name.split('/').map(encodeURIComponent).join('/');

function sniffImage(bytes: Buffer, maxBytes = COVER_MAX_BYTES): string | null {
  if (bytes.length > maxBytes) return null;
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.subarray(0, 6).toString('latin1') === 'GIF87a' || bytes.subarray(0, 6).toString('latin1') === 'GIF89a') return 'image/gif';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** A declared media type with its parameters cut and in lower case ("application/xhtml+xml; charset=utf-8" is XHTML). */
export const normaliseType = (declared: string): string => (declared.split(';')[0] ?? '').trim().toLowerCase();

/** Types never published: scripts, XSLT, Flash and the NCX (the contents come from it, but it is not served). */
const SKIPPED_TYPES = /^((application|text)\/(x-)?(javascript|ecmascript|jscript)|application\/xslt\+xml|text\/xsl|application\/x-shockwave-flash|application\/x-dtbncx\+xml)$/;
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const FONT_TYPES = /^(font\/(otf|ttf|woff|woff2|sfnt|collection)|application\/(font-woff|font-woff2|font-sfnt|vnd\.ms-opentype|x-font-ttf|x-font-otf|x-font-truetype|x-font-opentype))$/;
const MEDIA_TYPES = /^(audio|video)\/[a-z0-9.+-]{1,50}$/;

/** Bytes that start, after a BOM and whitespace, with "<": markup, whatever the package says they are. */
function looksLikeMarkup(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 512).toString('latin1').replace(/^\xef\xbb\xbf/, '').trimStart();
  return head.startsWith('<');
}
const SCRIPT_NAMES = /\.(js|mjs|xsl|xslt|swf)$/i;
const BCP47 = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

type TocEntry = { href: string; title: string; children?: TocEntry[] };

function navToc(doc: XmlDocument, base: string, known: Set<string>): TocEntry[] {
  const nav = elements(doc, 'nav').find((element) => {
    const type = element.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || element.getAttribute('epub:type') || '';
    return type.split(/\s+/).includes('toc');
  });
  if (!nav) return [];
  const list = (ol: XmlElement, depth: number): TocEntry[] => {
    if (depth > 6) return [];
    const out: TocEntry[] = [];
    for (const li of Array.from(ol.childNodes as unknown as ArrayLike<XmlElement>).filter((node) => node.nodeType === 1 && (node.localName ?? '') === 'li')) {
      const anchor = elements(li, 'a')[0];
      const href = anchor ? resolveHref(base, anchor.getAttribute('href') ?? '') : null;
      const fragment = anchor?.getAttribute('href')?.split('#')[1];
      const nested = elements(li, 'ol')[0];
      const children = nested ? list(nested, depth + 1) : [];
      if (anchor && href && known.has(href)) {
        const entry: TocEntry = { href: encodePath(href) + (fragment ? `#${encodeURIComponent(fragment)}` : ''), title: clip(textOf(anchor)) ?? 'Untitled' };
        if (children.length) entry.children = children;
        out.push(entry);
      } else {
        out.push(...children);
      }
    }
    return out;
  };
  const ol = elements(nav, 'ol')[0];
  return ol ? list(ol, 0) : [];
}

function ncxToc(doc: XmlDocument, base: string, known: Set<string>): TocEntry[] {
  const map = elements(doc, 'navMap')[0];
  if (!map) return [];
  const points = (parent: XmlElement, depth: number): TocEntry[] => {
    if (depth > 6) return [];
    const out: TocEntry[] = [];
    for (const point of Array.from(parent.childNodes as unknown as ArrayLike<XmlElement>).filter((node) => node.nodeType === 1 && node.localName === 'navPoint')) {
      const src = elements(point, 'content')[0]?.getAttribute('src') ?? '';
      const href = resolveHref(base, src);
      const fragment = src.split('#')[1];
      const children = points(point, depth + 1);
      if (href && known.has(href)) {
        const entry: TocEntry = { href: encodePath(href) + (fragment ? `#${encodeURIComponent(fragment)}` : ''), title: clip(textOf(elements(point, 'text')[0])) ?? 'Untitled' };
        if (children.length) entry.children = children;
        out.push(entry);
      } else {
        out.push(...children);
      }
    }
    return out;
  };
  return points(map, 0);
}

function prepare(bytes: Uint8Array): EpubPrepared {
  let entries: ZipEntry[];
  try {
    entries = readCentralDirectory(bytes, LIMITS);
  } catch (error) {
    if (error instanceof ZipRefusal) return reject(error.code === 'drm_protected' ? 'drm_protected' : error.code);
    throw error;
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const read = (entry: ZipEntry): Buffer => {
    try {
      return readEntry(bytes, entry);
    } catch (error) {
      if (error instanceof ZipRefusal) return reject(error.code === 'drm_protected' ? 'drm_protected' : error.code);
      throw error;
    }
  };
  const utf8 = (data: Buffer): string => {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      return reject('invalid_archive');
    }
  };

  // The OCF container: an uncompressed `mimetype` first, then META-INF/container.xml naming the package document.
  const first = entries[0];
  if (!first || first.name !== 'mimetype' || first.method !== 0 || read(first).toString('latin1') !== 'application/epub+zip') reject('invalid_archive');
  if (byName.has('META-INF/rights.xml')) reject('drm_protected');
  const encryption = byName.get('META-INF/encryption.xml');
  if (encryption) {
    const doc = parse(utf8(read(encryption)), 'text/xml');
    for (const data of elements(doc, 'EncryptedData')) {
      const algorithm = elements(data, 'EncryptionMethod')[0]?.getAttribute('Algorithm') ?? '';
      if (!FONT_OBFUSCATION.has(algorithm)) reject('drm_protected');
    }
  }
  const container = byName.get('META-INF/container.xml') ?? reject('invalid_archive');
  const rootfile = elements(parse(utf8(read(container)), 'text/xml'), 'rootfile')[0]?.getAttribute('full-path') ?? '';
  const opfName = resolveHref('', rootfile);
  const opfEntry = (opfName !== null && byName.get(opfName)) || reject('invalid_archive');
  const opf = parse(utf8(read(opfEntry)), 'text/xml');
  const metadata = elements(opf, 'metadata')[0] ?? reject('invalid_archive');

  for (const meta of elements(metadata, 'meta')) {
    if (meta.getAttribute('property') === 'rendition:layout' && textOf(meta) === 'pre-paginated') reject('unsupported_layout');
  }
  const title = clip(textOf(elements(metadata, 'title')[0]));
  const author = clip(textOf(elements(metadata, 'creator')[0]));
  const languageText = textOf(elements(metadata, 'language')[0]);
  const language = BCP47.test(languageText) && languageText.length <= 35 ? languageText : null;

  // The manifest's items that exist in the archive, by id.
  type Item = { id: string; name: string; mediaType: string; properties: string[] };
  const items = new Map<string, Item>();
  for (const item of elements(opf, 'item')) {
    const id = item.getAttribute('id') ?? '';
    const name = resolveHref(opfEntry.name, item.getAttribute('href') ?? '');
    if (id === '' || name === null || !byName.has(name) || items.has(id)) continue;
    items.set(id, { id, name, mediaType: (item.getAttribute('media-type') ?? 'application/octet-stream').trim().slice(0, 100) || 'application/octet-stream', properties: (item.getAttribute('properties') ?? '').split(/\s+/) });
  }
  const spine = elements(opf, 'spine')[0] ?? reject('invalid_archive');
  const progression = spine.getAttribute('page-progression-direction');
  const direction = progression === 'rtl' || progression === 'ltr' ? progression : null;

  // Every resource the frame may load (R1-F1 of T-0010's review): the declared media type is normalised (parameters cut, lower
  // case) and decides a class; whatever is stored is one of an allow-listed set of types the runner checks again. Scripts, XSLT,
  // Flash and the NCX are skipped. Every XML type is sanitised as markup. A raster image must sniff as one. Anything else is
  // stored as application/octet-stream, which nothing renders, unless its bytes look like markup: then it is dropped.
  const files = new Map<string, Buffer>();
  const resources: EpubResource[] = [];
  const keyOf = new Map<string, string>();
  for (const item of items.values()) {
    const type = normaliseType(item.mediaType);
    if (SKIPPED_TYPES.test(type) || SCRIPT_NAMES.test(item.name) || keyOf.has(item.name)) continue;
    let data = read(byName.get(item.name) as ZipEntry);
    let stored: string | null;
    try {
      if (type === 'image/svg+xml') {
        data = Buffer.from(sanitizeMarkup(utf8(data), 'image/svg+xml') ?? '<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8');
        stored = 'image/svg+xml';
      } else if (type === 'application/xhtml+xml' || type === 'text/html') {
        data = Buffer.from(sanitizeMarkup(utf8(data), 'application/xhtml+xml') ?? noticeDocument(), 'utf8');
        stored = 'application/xhtml+xml';
      } else if (/[/+]xml$/.test(type)) {
        // Generic XML can carry XHTML-namespaced script; it is sanitised like any markup and served as XML.
        data = Buffer.from(sanitizeMarkup(utf8(data), 'text/xml') ?? '<?xml version="1.0"?><empty/>', 'utf8');
        stored = 'application/xml';
      } else if (type === 'text/css') {
        data = Buffer.from(sanitizeCss(utf8(data)), 'utf8');
        stored = 'text/css';
      } else if (RASTER_TYPES.has(type)) {
        stored = sniffImage(data, Number.MAX_SAFE_INTEGER) === null ? null : type;
      } else if (looksLikeMarkup(data)) {
        stored = null;
      } else if (FONT_TYPES.test(type) || MEDIA_TYPES.test(type)) {
        stored = type;
      } else {
        stored = 'application/octet-stream';
      }
    } catch (error) {
      if (error instanceof EntityDeclarationError) reject('invalid_archive');
      throw error;
    }
    if (stored === null) continue;
    const key = `r${String(resources.length).padStart(5, '0')}`;
    keyOf.set(item.name, key);
    files.set(key, data);
    resources.push({ href: encodePath(item.name), file_key: key, media_type: stored, byte_size: data.length });
  }

  // The reading order holds only documents the reader can show: sanitised XHTML or SVG.
  const typeByHref = new Map(resources.map((resource) => [resource.href, resource.media_type]));
  const readingOrder: string[] = [];
  for (const itemref of elements(spine, 'itemref')) {
    const item = items.get(itemref.getAttribute('idref') ?? '');
    const href = item ? encodePath(item.name) : '';
    const shown = typeByHref.get(href);
    if (item && (shown === 'application/xhtml+xml' || shown === 'image/svg+xml') && !readingOrder.includes(href)) readingOrder.push(href);
  }
  if (readingOrder.length === 0) reject('invalid_archive');

  // The table of contents: the EPUB 3 navigation document, else the EPUB 2 NCX. A document that declares entities refuses the book.
  const known = new Set(keyOf.keys());
  let toc: TocEntry[] = [];
  const navItem = [...items.values()].find((item) => item.properties.includes('nav'));
  if (navItem) {
    const doc = parseOptional(utf8(read(byName.get(navItem.name) as ZipEntry)), 'application/xhtml+xml');
    if (doc) toc = navToc(doc, navItem.name, known);
  }
  if (toc.length === 0) {
    const ncx = items.get(spine.getAttribute('toc') ?? '') ?? [...items.values()].find((item) => normaliseType(item.mediaType) === 'application/x-dtbncx+xml');
    if (ncx) {
      const doc = parseOptional(utf8(read(byName.get(ncx.name) as ZipEntry)), 'text/xml');
      if (doc) toc = ncxToc(doc, ncx.name, known);
    }
  }

  // The cover: EPUB 3's cover-image property, else EPUB 2's <meta name="cover">; only a real raster image counts.
  let coverItem = [...items.values()].find((item) => item.properties.includes('cover-image'));
  if (!coverItem) {
    const id = elements(metadata, 'meta').find((meta) => meta.getAttribute('name') === 'cover')?.getAttribute('content') ?? '';
    coverItem = items.get(id);
  }
  const coverKey = coverItem ? keyOf.get(coverItem.name) : undefined;
  const coverBytes = coverKey ? (files.get(coverKey) ?? null) : null;
  const cover = coverBytes && sniffImage(coverBytes) ? coverBytes : null;

  const typeOf = new Map(resources.map((resource) => [resource.href, resource.media_type]));
  const publication = {
    '@context': 'https://readium.org/webpub-manifest/context.jsonld',
    metadata: {
      title: title ?? 'Untitled',
      ...(author ? { author } : {}),
      ...(language ? { language } : {}),
      ...(direction ? { readingProgression: direction } : {}),
    },
    links: [],
    readingOrder: readingOrder.map((href) => ({ href, type: typeOf.get(href) })),
    resources: resources.filter((resource) => !readingOrder.includes(resource.href)).map((resource) => ({ href: resource.href, type: resource.media_type })),
    toc,
  };

  return {
    ok: true,
    manifest: {
      format: 'epub',
      schema_version: 1,
      content_version: createHash('sha256').update(bytes).digest('hex'),
      title_guess: title,
      author_guess: author,
      language,
      direction,
      cover: cover && coverKey ? coverKey : null,
      resources,
      reading_order: readingOrder,
    },
    publication,
    files,
    cover,
  };
}

/** Prepares an EPUB, or says why it is refused. Anything unexpected inside is the archive's fault: `invalid_archive`. */
export function prepareEpub(bytes: Uint8Array): EpubResult {
  try {
    return prepare(bytes);
  } catch (error) {
    if (error instanceof Rejected) return { ok: false, code: error.code };
    if (error instanceof RangeError) return { ok: false, code: 'invalid_archive' };
    throw error;
  }
}
