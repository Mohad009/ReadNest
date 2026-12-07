// The text of an EPUB resource that is not on screen (DES-0003, Data: ranges): the resource is read through the grant and parsed with the
// frame's own DOMParser, and its text is the `textContent` of its `body`, as the navigator's content document reads it, so offsets into
// it are the same ones. It is never shown. Used by the highlights (epub-annotations.ts) and by in-book search (epub-search.ts).

/** The text, or why there is none: `gone` when the grant no longer serves (a 404, DES-0002 rule 4), `failed` for anything else. */
export type ResourceText = { status: 'ok'; text: string } | { status: 'gone' } | { status: 'failed' };

export async function readResourceText(url: string): Promise<ResourceText> {
  try {
    const response = await fetch(url, { credentials: 'omit' });
    if (response.status === 404) return { status: 'gone' };
    if (!response.ok) return { status: 'failed' };
    const type = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
    const parsed = new DOMParser().parseFromString(await response.text(), type === 'text/html' ? 'text/html' : 'application/xhtml+xml');
    if (parsed.getElementsByTagName('parsererror').length > 0) return { status: 'failed' };
    // A resource with no `body` (an SVG image in the reading order, whose root is not `html`) has no text: it is read, and has nothing to find.
    return { status: 'ok', text: (parsed.body as HTMLElement | null)?.textContent ?? '' };
  } catch {
    return { status: 'failed' };
  }
}

/** A resource of the reading order parsed as above, to look for a link in it that is not on screen; null when it cannot be read or has no `body`. */
export async function readResourceDocument(url: string): Promise<Document | null> {
  try {
    const response = await fetch(url, { credentials: 'omit' });
    if (!response.ok) return null;
    const type = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
    const parsed = new DOMParser().parseFromString(await response.text(), type === 'text/html' ? 'text/html' : 'application/xhtml+xml');
    if ((parsed.body as HTMLElement | null) === null || parsed.getElementsByTagName('parsererror').length > 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * The element with this id in an EPUB resource that is not on screen (a note in another chapter, DES-0003 Behaviour 7), read and parsed
 * as above; null when the resource cannot be read or has no such element. The element is in a document that is never shown.
 */
export async function readResourceElement(url: string, id: string): Promise<Element | null> {
  try {
    const response = await fetch(url, { credentials: 'omit' });
    if (!response.ok) return null;
    const type = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
    const parsed = new DOMParser().parseFromString(await response.text(), type === 'text/html' ? 'text/html' : 'application/xhtml+xml');
    if (parsed.body === null || parsed.getElementsByTagName('parsererror').length > 0) return null;
    return parsed.getElementById(id);
  } catch {
    return null;
  }
}
