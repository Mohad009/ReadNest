// Sanitising EPUB content (D-029; DES-0002, "Untrusted input", invariant I8). The frame's CSP must allow inline and blob scripts
// for Readium, so removing everything active here, together with origin isolation, is the control. Removed: the DOCTYPE with its
// internal subset (R-0006/F1), script elements, event-handler attributes, javascript:/vbscript: and non-image data: URLs, base,
// refresh and other http-equiv meta, links other than local stylesheets (and, on those, every attribute this file does not read),
// frames, objects, embeds, forms, XSLT and other processing instructions, SVG animations that rewrite links, and every remote
// (http:, https:, //) resource reference, in markup, in CSS and in SVG attributes read as CSS. A URL is judged as a browser or the
// frame could read it: a backslash is a slash (and is written back as one), and white space and control characters, Unicode
// spaces included, hide no scheme and no "//" (R-0006/F2, R-0007/S1, N1). A link to another site keeps its address in
// data-external-href, without href: the frame never follows it and the app asks before opening it (DES-0002, rule 7).
import { DOMParser, XMLSerializer, type Document as XmlDocument, type Element as XmlElement, type Node as XmlNode } from '@xmldom/xmldom';

export const XHTML_NS = 'http://www.w3.org/1999/xhtml';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const SVG_NS = 'http://www.w3.org/2000/svg';

/** A document that declares entities is refused outright (no entity expansion, no billion laughs). */
export class EntityDeclarationError extends Error {}

const ENTITY_DECLARATION = /<!ENTITY/i;

/** Parses XML or XHTML. Returns null when it does not parse; throws EntityDeclarationError for a document that declares entities. */
export function parseXml(text: string, mimeType: 'application/xhtml+xml' | 'image/svg+xml' | 'text/xml'): XmlDocument | null {
  if (ENTITY_DECLARATION.test(text)) throw new EntityDeclarationError('the document declares entities');
  let broken = false;
  const parser = new DOMParser({
    onError: (level: string) => {
      if (level !== 'warning') broken = true;
    },
  });
  try {
    const doc = parser.parseFromString(text, mimeType) as unknown as XmlDocument;
    return broken || !doc.documentElement ? null : doc;
  } catch {
    return null;
  }
}

const REMOVED_ELEMENTS = new Set([
  'script',
  'base',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'portal',
  'handler',
  'listener',
  'foreignobject',
]);

const LINK_ANIMATIONS = new Set(['animate', 'set', 'animatemotion', 'animatetransform', 'animatecolor']);

/** Attributes that hold a URL. */
const URL_ATTRIBUTES = new Set(['href', 'src', 'poster', 'data', 'action', 'formaction', 'background', 'cite', 'longdesc', 'manifest', 'icon', 'dynsrc', 'lowsrc', 'ping', 'codebase', 'archive', 'classid', 'usemap']);

/** A URL with every backslash read as a slash, as a browser reads one (R-0006/F2, R-0007/N1): `\\host/x` is `//host/x`. */
const withSlashes = (url: string): string => url.replace(/\\/g, '/');

/**
 * What a browser or the frame may drop from a URL before reading it, taken out wherever it stands so that it hides no scheme
 * ("java\nscript:") and no "//" (R-0007/S1): C0 controls and space, which a URL parser strips at the ends and (tab and newlines)
 * inside; DEL; everything JavaScript's trim() and \s count as white space, which the frame's resolver trims (Unicode spaces, the
 * line and paragraph separators, U+FEFF); and, as a precaution, U+180E (a space before Unicode 6.3) and U+200B.
 */
const URL_IGNORED = /[\s\u0000-\u001f\u007f\u180e\u200b]+/g;

/** A URL as the scheme and "//" tests below read it. */
const urlView = (url: string): string => withSlashes(url).replace(URL_IGNORED, '').toLowerCase();

/**
 * A string in CSS that points off the book or runs script: a protocol-relative "//...", or a scheme that fetches or runs, with or
 * without slashes ("https:e/x.css" resolves off the book too; R5-F1 of T-0010's review), or a data: URL that is not an image.
 * Ordinary text such as "Note: see" is left alone.
 */
function pointsOffTheBook(text: string): boolean {
  const value = urlView(text);
  if (value.startsWith('//')) return true;
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(value)?.[1];
  if (scheme === undefined) return false;
  if (scheme === 'data') return !SAFE_DATA_IMAGE.test(value);
  return ['http', 'https', 'ftp', 'ws', 'wss', 'file', 'javascript', 'vbscript'].includes(scheme);
}

const SAFE_DATA_IMAGE = /^data:image\/(png|jpeg|jpg|gif|webp)[;,]/i;

/**
 * Where a URL points, read as urlView reads it: inside the book ('local': relative, a fragment or a safe data: image); another site
 * ('external-link': http:, https:, mailto: or a protocol-relative "//", which a link keeps as data-external-href); or anything else
 * with a scheme ('remove').
 */
function urlVerdict(raw: string): 'local' | 'external-link' | 'remove' {
  const value = urlView(raw);
  if (value === '' || value.startsWith('#')) return 'local';
  if (SAFE_DATA_IMAGE.test(value)) return 'local';
  if (value.startsWith('//')) return 'external-link';
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(value);
  if (!scheme) return 'local';
  return ['http', 'https', 'mailto'].includes(scheme[1] ?? '') ? 'external-link' : 'remove';
}

/**
 * CSS escapes (\\75 for "u", \\: for ":") decoded until none is left, and any backslash that remains dropped, so that what is
 * matched below is what a browser would read and no escape survives into the output to rebuild one (R2-F11 of T-0010's review:
 * \\5c 75rl( decoded once is \\75rl(, which a browser reads as url().
 */
function decodeCssEscapes(css: string): string {
  const once = (text: string): string =>
    text.replace(/\\([0-9a-fA-F]{1,6})[ \t\n\r\f]?|\\([^\n0-9a-fA-F])/g, (_whole, hex: string | undefined, other: string | undefined) => {
      if (hex === undefined) return other ?? '';
      const code = Number.parseInt(hex, 16);
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code);
    });
  let text = css;
  for (let round = 0; round < 16; round += 1) {
    const next = once(text);
    if (next === text) break;
    text = next;
  }
  return text.replace(/\\/g, '');
}

/**
 * One pass over (escape-free) CSS that knows comments, strings and url() as a browser's tokenizer does (R4-F1 of T-0010's review:
 * text matching found "url(" inside strings and comments and lost track of the real one after it):
 *   - comments are dropped;
 *   - a string runs to its own closing quote (or the end of its line) and is emptied if it points off the book or runs script, which
 *     covers @import "..." and image-set("...");
 *   - url( outside a string or comment is read as CSS reads it, and the call is kept only if its target is local and it closes
 *     cleanly; anything else becomes `none`.
 */
function sanitizeCssTokens(css: string): string {
  const n = css.length;
  const space = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);
  let out = '';
  let i = 0;
  while (i < n) {
    const ch = css[i] as string;
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n && css[j] !== ch && css[j] !== '\n') j += 1;
      const closed = j < n && css[j] === ch;
      const inner = css.slice(i + 1, j);
      out += pointsOffTheBook(inner) ? `${ch}${ch}` : css.slice(i, closed ? j + 1 : j);
      i = closed ? j + 1 : j;
      continue;
    }
    if ((ch === 'u' || ch === 'U') && css.slice(i, i + 4).toLowerCase() === 'url(' && !/[A-Za-z0-9_-]/.test(css[i - 1] ?? '')) {
      let k = i + 4;
      while (space(css[k])) k += 1;
      let target = '';
      let parsed = true;
      const quote = css[k];
      if (quote === '"' || quote === "'") {
        let j = k + 1;
        while (j < n && css[j] !== quote && css[j] !== '\n') j += 1;
        if (j < n && css[j] === quote) {
          target = css.slice(k + 1, j);
          k = j + 1;
        } else {
          parsed = false;
          k = j;
        }
      } else {
        let j = k;
        while (j < n && css[j] !== ')' && !/['"(\s]/.test(css[j] as string)) j += 1;
        target = css.slice(k, j);
        k = j;
      }
      while (space(css[k])) k += 1;
      if (parsed && css[k] === ')' && urlVerdict(target) === 'local') {
        out += css.slice(i, k + 1);
        i = k + 1;
      } else {
        // Drop the call up to its own ")" but never past the end of the declaration or the line.
        let j = k;
        while (j < n && css[j] !== ')' && css[j] !== ';' && css[j] !== '}' && css[j] !== '\n') j += 1;
        out += 'none';
        i = j < n && css[j] === ')' ? j + 1 : j;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** CSS's own preprocessing (CSS Syntax 3, 3.3): \r\n, \r and \f are all newlines (R5 of T-0010's review). */
const normaliseNewlines = (css: string): string => css.replace(/\r\n?|\f/g, '\n');

/**
 * CSS with remote or scripted references made inert: a string that points off the book (an @import target, an image-set()
 * candidate) emptied, and an unsafe url(...) replaced by `none`. Used for <style>, style attributes and SVG attributes read as CSS.
 */
export function sanitizeCss(css: string): string {
  // Newlines are normalised before and after escapes are decoded (an escape can spell \r); the no-op <!-- and --> markers go, so
  // that whatever follows them is read on its own.
  const prepared = normaliseNewlines(decodeCssEscapes(normaliseNewlines(css))).replace(/<!--|-->/g, ' ');
  return sanitizeCssTokens(prepared)
    .replace(/expression\s*\(/gi, 'invalid(')
    .replace(/(behavior|-moz-binding)\s*:/gi, 'x-removed:');
}

function localName(node: XmlNode): string {
  return ((node as XmlElement).localName ?? node.nodeName ?? '').toLowerCase();
}

/**
 * What a kept stylesheet link may carry. Anything else on it (imagesrcset, imagesizes, as, crossorigin and the like) is not read
 * here, so it goes (R-0007/S2).
 */
const LINK_ATTRIBUTES = new Set(['rel', 'href', 'type', 'media', 'title', 'id', 'class', 'lang', 'xml:lang', 'dir', 'disabled']);

function sanitizeElement(element: XmlElement): void {
  const name = localName(element);
  const svg = element.namespaceURI === SVG_NS;
  for (const attribute of Array.from(element.attributes ?? [])) {
    const attributeName = attribute.name.toLowerCase();
    const local = (attribute.localName ?? attribute.name).toLowerCase();
    if (/^on/.test(local)) {
      element.removeAttributeNode(attribute);
      continue;
    }
    if (attributeName === 'xml:base' || (local === 'base' && attribute.namespaceURI === 'http://www.w3.org/XML/1998/namespace')) {
      element.removeAttributeNode(attribute);
      continue;
    }
    if (name === 'link' && attributeName !== 'xmlns' && !attributeName.startsWith('xmlns:') && !LINK_ATTRIBUTES.has(attributeName)) {
      element.removeAttributeNode(attribute);
      continue;
    }
    if (name === 'link' && attributeName === 'rel') {
      // Only the stylesheet tokens: a resource hint sharing the link (preconnect, dns-prefetch, preload) would reach its host.
      const rel = attribute.value.toLowerCase().split(/\s+/).filter((token) => token === 'stylesheet' || token === 'alternate');
      element.setAttribute(attribute.name, rel.join(' '));
      continue;
    }
    if (local === 'style') {
      element.setAttribute(attribute.name, sanitizeCss(attribute.value));
      continue;
    }
    if (local === 'srcset') {
      // Candidate URLs and their descriptors, written back with slashes: kept only if every word, split at commas and at the
      // ASCII white space HTML and the frame split a srcset at, is local (R-0007/S1).
      const value = withSlashes(attribute.value);
      const allLocal = value.split(/[,\t\n\f\r ]+/).every((word) => urlVerdict(word) === 'local');
      if (!allLocal) element.removeAttributeNode(attribute);
      else if (value !== attribute.value) element.setAttribute(attribute.name, value);
      continue;
    }
    const isUrl = URL_ATTRIBUTES.has(local) || (local === 'href' && attribute.namespaceURI === XLINK_NS) || attributeName === 'xlink:href';
    if (!isUrl) {
      // SVG reads a presentation attribute (fill, stroke, mask, filter, clip-path, marker-end, cursor and the rest), and an
      // animation value that sets one, as CSS. So any SVG attribute that holds a call is cleaned as CSS is: a remote url() or
      // image-set() string becomes inert, and a local one, such as url(#gradient), stays (R-0007/S2).
      if (svg && attribute.value.includes('(')) {
        const css = sanitizeCss(attribute.value);
        if (css !== attribute.value) element.setAttribute(attribute.name, css);
      }
      continue;
    }
    // The URL is written back with slashes and then judged (R-0007/N1): ..\Images\a.png stays as ../Images/a.png, and \\host/x is
    // //host/x, which a link keeps as an external address and anything else loses.
    const value = withSlashes(attribute.value);
    const verdict = urlVerdict(value);
    if (verdict === 'local') {
      if (value !== attribute.value) element.setAttribute(attribute.name, value);
      continue;
    }
    const isLink = local === 'href' && name === 'a';
    if (verdict === 'external-link' && isLink) element.setAttribute('data-external-href', value.trim());
    element.removeAttributeNode(attribute);
  }
}

function shouldRemove(element: XmlElement): boolean {
  const name = localName(element);
  if (REMOVED_ELEMENTS.has(name)) return true;
  if (name === 'meta' && element.hasAttribute('http-equiv')) return true;
  if (name === 'link') {
    const rel = (element.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
    const href = element.getAttribute('href') ?? '';
    return !(rel.includes('stylesheet') && !rel.includes('import') && urlVerdict(href) === 'local');
  }
  if (LINK_ANIMATIONS.has(name)) {
    const target = (element.getAttribute('attributeName') ?? '').toLowerCase();
    return target === 'href' || target === 'xlink:href' || target.endsWith(':href');
  }
  return false;
}

function walk(node: XmlNode): void {
  for (const child of Array.from(node.childNodes ?? [])) {
    switch (child.nodeType) {
      case 1: {
        const element = child as XmlElement;
        if (shouldRemove(element)) {
          node.removeChild(child);
          break;
        }
        sanitizeElement(element);
        if (localName(element) === 'style') {
          const css = element.textContent ?? '';
          while (element.firstChild) element.removeChild(element.firstChild);
          const owner = element.ownerDocument;
          if (owner) element.appendChild(owner.createTextNode(sanitizeCss(css)));
        } else {
          walk(element);
        }
        break;
      }
      case 10: // the DOCTYPE, with its internal subset: an ATTLIST default or a processing instruction there is read by the browser's XML parser (R-0006/F1)
      case 7: // processing instructions (xml-stylesheet and the like)
      case 8: // comments (no conditional comments survive)
        node.removeChild(child);
        break;
      default:
        break;
    }
  }
}

/** The notice that replaces a document that does not parse (D-029). */
export function noticeDocument(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<html xmlns="${XHTML_NS}"><head><title>Not shown</title></head><body><p>This part of the book could not be shown safely.</p></body></html>\n`;
}

/** A sanitised XHTML or SVG document, or null when it does not parse. Throws EntityDeclarationError. */
export function sanitizeMarkup(text: string, mimeType: 'application/xhtml+xml' | 'image/svg+xml' | 'text/xml'): string | null {
  const doc = parseXml(text, mimeType);
  if (doc === null) return null;
  // Processing instructions before the root element (xml-stylesheet) are children of the document itself.
  walk(doc as unknown as XmlNode);
  return new XMLSerializer().serializeToString(doc as unknown as XmlNode);
}
