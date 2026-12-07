// A content document's resource references, resolved against its own address under the grant (DES-0002, rule 6). Readium gives
// each content document a `<base>` for its relative URLs, which the content origin's `base-uri 'none'` refuses, so a reference
// left relative would resolve against the document's `blob:` URL and fail. Kept apart from epub.ts so web/test/ runs it with
// @xmldom/xmldom in place of the browser's parser.
//
// Only XML documents are rewritten: the worker stores every HTML or XHTML resource as `application/xhtml+xml` after its XML
// sanitiser, and anything else is returned unchanged. An HTML parse re-serialised with `outerHTML` would be a mutation-XSS
// pattern (T-0012's review, finding 4), so there is no HTML branch.

/** The attributes that load a resource, by element (lower-case local name). Links between documents are left to Readium. */
const RESOURCE_ATTRIBUTES: Record<string, readonly string[]> = {
  link: ['href'],
  img: ['src'],
  image: ['href', 'xlink:href'],
  source: ['src'],
  audio: ['src'],
  video: ['src', 'poster'],
  track: ['src'],
  use: ['href', 'xlink:href'],
};

/** The elements whose `srcset` lists candidate images. */
const SRCSET_ELEMENTS = new Set(['img', 'source']);

/** Parses XML markup (null when it does not parse) and serialises a document back. */
export type XmlTools = {
  parse(markup: string): Document | null;
  serialize(doc: Document): string;
};

/** The browser's own parser and serialiser. */
const browserXml: XmlTools = {
  parse(markup) {
    const doc = new DOMParser().parseFromString(markup, 'application/xhtml+xml');
    return doc.getElementsByTagName('parsererror').length > 0 ? null : doc;
  },
  serialize: (doc) => new XMLSerializer().serializeToString(doc),
};

/** True for a media type the worker stores as XML (XHTML, SVG or another `+xml` type). */
export function isXmlMediaType(mediaType: string): boolean {
  const essence = (mediaType.split(';')[0] ?? '').trim().toLowerCase();
  return essence.endsWith('+xml') || essence === 'application/xml' || essence === 'text/xml';
}

/**
 * One reference resolved against `base`: a relative reference becomes absolute; a fragment, an empty value or one with a scheme
 * is returned as it is; null when it cannot be resolved.
 */
export function resolveReference(value: string, base: string): string | null {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return value;
  try {
    return new URL(trimmed, base).href;
  } catch {
    return null;
  }
}

const isSpace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';

/**
 * A `srcset` with each candidate's URL resolved, read as HTML reads it: a URL is a run of non-space characters (trailing commas
 * end the candidate), and its descriptors run to the next comma outside parentheses. A candidate that cannot be resolved is
 * dropped.
 */
export function resolveSrcset(value: string, base: string): string {
  const candidates: string[] = [];
  const n = value.length;
  let i = 0;
  while (i < n) {
    while (i < n && (isSpace(value.charAt(i)) || value.charAt(i) === ',')) i += 1;
    if (i >= n) break;
    let j = i;
    while (j < n && !isSpace(value.charAt(j))) j += 1;
    let url = value.slice(i, j);
    let descriptors = '';
    i = j;
    if (url.endsWith(',')) {
      url = url.replace(/,+$/, '');
    } else {
      let depth = 0;
      let k = i;
      while (k < n && !(value.charAt(k) === ',' && depth === 0)) {
        if (value.charAt(k) === '(') depth += 1;
        else if (value.charAt(k) === ')' && depth > 0) depth -= 1;
        k += 1;
      }
      descriptors = value.slice(i, k).trim().replace(/\s+/g, ' ');
      i = k + 1;
    }
    const resolved = url === '' ? null : resolveReference(url, base);
    if (resolved !== null && resolved !== '') candidates.push(descriptors === '' ? resolved : `${resolved} ${descriptors}`);
  }
  return candidates.join(', ');
}

/** The index just past a CSS string that opens at `start` (a newline ends an unclosed one, as CSS does). */
function stringEnd(css: string, start: number): number {
  const quote = css.charAt(start);
  let i = start + 1;
  while (i < css.length) {
    const ch = css.charAt(i);
    if (ch === '\\') i += 2;
    else if (ch === quote) return i + 1;
    else if (ch === '\n') return i;
    else i += 1;
  }
  return css.length;
}

const cssString = (value: string): string => `"${value.replace(/[\\"]/g, (ch) => `\\${ch}`).replace(/[\n\r\f]/g, '\\a ')}"`;

/**
 * CSS with the targets of `url(...)` and of `@import "..."` resolved against `base`. Comments and other strings are copied as
 * they are, so text that only looks like a reference is left alone; a reference that cannot be resolved is kept as written.
 */
export function resolveCssUrls(css: string, base: string): string {
  const n = css.length;
  let out = '';
  let i = 0;
  while (i < n) {
    const ch = css.charAt(i);
    if (ch === '/' && css.charAt(i + 1) === '*') {
      const end = css.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += css.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const stop = stringEnd(css, i);
      out += css.slice(i, stop);
      i = stop;
      continue;
    }
    const boundary = !/[A-Za-z0-9_-]/.test(css.charAt(i - 1));
    if ((ch === 'u' || ch === 'U') && boundary && css.slice(i, i + 4).toLowerCase() === 'url(') {
      let k = i + 4;
      while (k < n && isSpace(css.charAt(k))) k += 1;
      let target: string | null = null;
      const open = css.charAt(k);
      if (open === '"' || open === "'") {
        const stop = stringEnd(css, k);
        if (css.charAt(stop - 1) === open && stop - 1 > k) target = css.slice(k + 1, stop - 1);
        k = stop;
      } else {
        let j = k;
        while (j < n && css.charAt(j) !== ')' && !/['"(\s]/.test(css.charAt(j))) j += 1;
        target = css.slice(k, j);
        k = j;
      }
      while (k < n && isSpace(css.charAt(k))) k += 1;
      if (target === null || css.charAt(k) !== ')') {
        // Not a call CSS reads as url(): copied as it is, and reading goes on from where it stopped.
        out += css.slice(i, k);
        i = k;
        continue;
      }
      const resolved = resolveReference(target, base);
      out += resolved === null || resolved === target ? css.slice(i, k + 1) : `url(${cssString(resolved)})`;
      i = k + 1;
      continue;
    }
    if (ch === '@' && css.slice(i, i + 7).toLowerCase() === '@import' && !/[A-Za-z0-9_-]/.test(css.charAt(i + 7))) {
      let k = i + 7;
      while (k < n && isSpace(css.charAt(k))) k += 1;
      out += css.slice(i, k);
      i = k;
      const open = css.charAt(k);
      if (open === '"' || open === "'") {
        const stop = stringEnd(css, k);
        const target = css.charAt(stop - 1) === open && stop - 1 > k ? css.slice(k + 1, stop - 1) : null;
        const resolved = target === null ? null : resolveReference(target, base);
        out += resolved === null || resolved === target ? css.slice(k, stop) : cssString(resolved);
        i = stop;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * A content document with its resource references resolved against `url`, its address under the grant: the attributes in
 * RESOURCE_ATTRIBUTES, each `srcset` candidate, `url()` in `style` attributes and in `<style>` text. Markup that is not XML, or
 * does not parse, or has nothing to resolve, is returned unchanged.
 */
export function resolveReferences(markup: string, mediaType: string, url: string, xml: XmlTools = browserXml): string {
  if (!isXmlMediaType(mediaType)) return markup;
  const doc = xml.parse(markup);
  if (doc === null) return markup;
  let changed = false;
  const set = (element: Element, name: string, value: string | null): void => {
    const before = element.getAttribute(name);
    if (value === null) {
      element.removeAttribute(name);
      changed = true;
    } else if (value !== before) {
      element.setAttribute(name, value);
      changed = true;
    }
  };
  for (const element of Array.from(doc.getElementsByTagName('*'))) {
    const name = element.localName.toLowerCase();
    for (const attribute of RESOURCE_ATTRIBUTES[name] ?? []) {
      const value = element.getAttribute(attribute);
      if (value !== null) set(element, attribute, resolveReference(value, url));
    }
    if (SRCSET_ELEMENTS.has(name)) {
      const srcset = element.getAttribute('srcset');
      if (srcset !== null) set(element, 'srcset', resolveSrcset(srcset, url));
    }
    const style = element.getAttribute('style');
    if (style !== null) set(element, 'style', resolveCssUrls(style, url));
    if (name === 'style') {
      const text = element.textContent ?? '';
      const resolved = resolveCssUrls(text, url);
      if (resolved !== text) {
        element.textContent = resolved;
        changed = true;
      }
    }
  }
  return changed ? xml.serialize(doc) : markup;
}

/**
 * True for the `<base>` Readium adds to each content document before it makes the document's `blob:` URL: it marks it
 * `data-readium="true"`. The content origin's `base-uri 'none'` refuses it anyway, so a document reads the same without it; let
 * in, each chapter logs the refusal to the console (T-0049). A `<base>` the publication wrote itself is not Readium's.
 */
export function isReadiumBase(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) return false;
  const element = node as Element;
  return element.nodeType === 1 && element.nodeName.toLowerCase() === 'base' && element.getAttribute('data-readium') === 'true';
}
