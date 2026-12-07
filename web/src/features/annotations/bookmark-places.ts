// What a bookmark is made from (DES-0003, Behaviour 1): the reading locator of the place and its label. The label is the first
// words at the position (TXT), the chapter title (EPUB) or `Page 7` (PDF), at most 200 characters. Pure: no DOM, no React.
import { BOOKMARK_LABEL_MAX, type EpubLocatorV1, type FramePosition, type PdfLocatorV1, type PdfPlace, type TxtLocatorV1 } from '../../lib/contracts.ts';
import { quoteAt, snapOffset } from '../reader/offsets.ts';

/** How much of the text at a TXT position the label shows, before it is cut at a word. */
const TXT_LABEL_CHARS = 80;

// C0 controls other than tab and line feed (white space is folded to single spaces below, so those go too).
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** A label as the panel and the server take it: white space folded, no controls, 1 to 200 characters (`fallback` when empty). */
export function cleanLabel(raw: string, fallback = 'Bookmark'): string {
  const folded = raw.replace(CONTROLS, ' ').replace(/\s+/g, ' ').trim().normalize('NFC');
  const label = Array.from(folded).slice(0, BOOKMARK_LABEL_MAX).join('').trim();
  return label === '' ? fallback : label;
}

/** The first words at `offset` of the normalised text: about 80 characters, cut at a word with an ellipsis when the text goes on. */
export function txtLabel(text: string, offset: number): string {
  const from = snapOffset(text, offset);
  const window = text.slice(from, from + TXT_LABEL_CHARS * 3).replace(CONTROLS, ' ').replace(/\s+/g, ' ').trimStart();
  if (window.length <= TXT_LABEL_CHARS) return cleanLabel(window);
  const cut = window.slice(0, TXT_LABEL_CHARS);
  const space = cut.lastIndexOf(' ');
  const words = space > TXT_LABEL_CHARS / 2 ? cut.slice(0, space) : cut;
  return cleanLabel(`${words.trimEnd()}…`);
}

export function txtLocator(contentVersion: string, text: string, offset: number): TxtLocatorV1 {
  const at = snapOffset(text, offset);
  const quote = quoteAt(text, at);
  return { format: 'txt', schema_version: 1, content_version: contentVersion, position: { text_offset: at }, ...(quote === '' ? {} : { quote }) };
}

/** The EPUB place and its label: the chapter's contents title, or `Chapter N` when the contents list has none for it. */
export function epubBookmark(contentVersion: string, position: FramePosition): { locator: EpubLocatorV1; label: string } {
  const locator: EpubLocatorV1 = {
    format: 'epub',
    schema_version: 1,
    content_version: contentVersion,
    position: { href: position.href, progression: position.progression },
    total_progression: position.total_progression,
    ...(position.quote === undefined || position.quote === '' ? {} : { quote: position.quote }),
  };
  return { locator, label: cleanLabel(position.chapter_title ?? '', `Chapter ${position.chapter_index + 1}`) };
}

export function pdfBookmark(contentVersion: string, place: PdfPlace): { locator: PdfLocatorV1; label: string } {
  return {
    locator: { format: 'pdf', schema_version: 1, content_version: contentVersion, position: { page: place.page, offset_y: place.offset_y } },
    label: `Page ${place.page}`,
  };
}
