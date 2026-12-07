// Pure parts of the EPUB adapter (epub.ts), kept apart so web/test/ runs them without a browser or Readium: the contents list
// from the manifest's `toc`, the overall progression, the Readium preferences an appearance becomes, and the stylesheet of a
// direction override.
import type { DirectionSetting, FrameAppearance, FramePosition, ReaderContentsEntry } from '../../../lib/contracts.ts';
import { FONT_STACKS, PAGE_WIDTH_CHARS } from '../appearance.ts';

/** A `toc` entry of publication.json (Readium Web Publication Manifest): a link with a title and children. */
type TocLink = { href?: unknown; title?: unknown; children?: unknown };

/** The deepest contents level shown; deeper entries are kept at this depth. */
const MAX_DEPTH = 6;
const MAX_ENTRIES = 5000;

/**
 * The contents, flattened in order: each entry has an id (its index) for the frame's map back to its href. An entry without a
 * title or href is skipped (its children are kept).
 */
export function flattenContents(toc: unknown): { entries: ReaderContentsEntry[]; hrefs: Map<string, string> } {
  const entries: ReaderContentsEntry[] = [];
  const hrefs = new Map<string, string>();
  const walk = (items: unknown, depth: number): void => {
    if (!Array.isArray(items)) return;
    for (const item of items as TocLink[]) {
      if (entries.length >= MAX_ENTRIES) return;
      if (typeof item !== 'object' || item === null) continue;
      const title = typeof item.title === 'string' ? item.title.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
      if (title !== '' && typeof item.href === 'string' && item.href !== '' && item.href.length <= 1024) {
        const id = String(entries.length);
        entries.push({ id, title, depth: Math.min(depth, MAX_DEPTH) });
        hrefs.set(id, item.href);
      }
      walk(item.children, depth + 1);
    }
  };
  walk(toc, 0);
  return { entries, hrefs };
}

const unit = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/**
 * The position the frame reports: overall progression counts each resource of the reading order as an equal share (the
 * manifest gives no sizes), which is for display only (DES-0002, Locators).
 */
export function framePosition(readingOrder: readonly string[], href: string, progression: number, quote?: string, chapterTitle?: string): FramePosition | null {
  const index = readingOrder.indexOf(href);
  if (index < 0) return null;
  const within = unit(progression);
  const position: FramePosition = {
    href,
    progression: within,
    total_progression: unit((index + within) / readingOrder.length),
    chapter_index: index,
    chapter_count: readingOrder.length,
  };
  const text = quote?.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (text) position.quote = text;
  if (chapterTitle !== undefined && chapterTitle !== '') position.chapter_title = chapterTitle;
  return position;
}

/**
 * The contents title of the chapter that holds `href`: the first contents entry that points into that resource, or else the
 * nearest entry before it in the reading order (a resource the contents list does not name belongs to the chapter before it).
 * Undefined when no entry is at or before it.
 */
export function chapterTitle(
  readingOrder: readonly string[],
  entries: readonly ReaderContentsEntry[],
  hrefs: ReadonlyMap<string, string>,
  href: string,
): string | undefined {
  const here = readingOrder.indexOf(href);
  if (here < 0) return undefined;
  let best: { index: number; title: string } | null = null;
  for (const entry of entries) {
    const target = hrefs.get(entry.id);
    const index = target === undefined ? -1 : readingOrder.indexOf(target.split('#')[0]);
    if (index < 0 || index > here) continue;
    if (best === null || index > best.index) best = { index, title: entry.title };
  }
  return best?.title;
}

/** The reading-order resource `step` away from `href`, or null at either end. */
export function neighbour(readingOrder: readonly string[], href: string, step: 1 | -1): string | null {
  const index = readingOrder.indexOf(href);
  if (index < 0) return null;
  return readingOrder[index + step] ?? null;
}

/** The Readium preferences an appearance becomes (scroll mode always; text size in Readium's scale, where 1 is 16 px). */
export function readiumPreferences(appearance: FrameAppearance) {
  const chars = PAGE_WIDTH_CHARS[appearance.page_width];
  return {
    scroll: true,
    fontSize: Math.round((appearance.font_size / 16) * 10000) / 10000,
    lineHeight: appearance.line_height,
    fontFamily: appearance.font_family === 'original' ? null : FONT_STACKS[appearance.font_family],
    optimalLineLength: chars,
    maximalLineLength: chars,
    minimalLineLength: Math.min(chars, 40),
    backgroundColor: appearance.colours.canvas,
    textColor: appearance.colours.text,
    linkColor: appearance.colours.link,
    visitedColor: appearance.colours.link,
  };
}

/**
 * The stylesheet a direction override adds to every content document: the root and body take the chosen direction, which the
 * text inherits (elements with their own `dir` keep it, so a quotation in another script still reads its own way). Null for
 * "Book": the package's direction stands.
 */
export function directionStylesheet(direction: DirectionSetting): string | null {
  if (direction === 'book') return null;
  return `:root, :root[dir], :root > body, :root > body[dir] { direction: ${direction} !important; }\n`;
}

/** The package's own direction, as the manifest states it (`readingProgression`), LTR when it says nothing. */
export function bookDirection(manifest: unknown): 'ltr' | 'rtl' {
  const metadata = (manifest as { metadata?: { readingProgression?: unknown } } | null)?.metadata;
  return metadata?.readingProgression === 'rtl' ? 'rtl' : 'ltr';
}

/** The Readium Web Publication profile of an EPUB: Readium decides the layout (and so scroll mode) only for a manifest that states it. */
export const EPUB_PROFILE = 'https://readium.org/webpub-manifest/profiles/epub';

/**
 * The manifest as the navigator reads it: `publication.json` comes from an EPUB package, but the worker does not state the EPUB
 * profile, without which Readium falls back to paginated columns whatever the scroll preference says. The profile is added, and
 * the layout is reflowable (a fixed-layout package is rejected at import: `unsupported_layout`). Anything else is kept as is.
 */
export function asEpubManifest(manifest: unknown): unknown {
  if (typeof manifest !== 'object' || manifest === null) return manifest;
  const record = manifest as { metadata?: unknown };
  const metadata = typeof record.metadata === 'object' && record.metadata !== null ? (record.metadata as Record<string, unknown>) : {};
  const conformsTo = Array.isArray(metadata.conformsTo) ? metadata.conformsTo : typeof metadata.conformsTo === 'string' ? [metadata.conformsTo] : [];
  return {
    ...record,
    metadata: { ...metadata, conformsTo: conformsTo.includes(EPUB_PROFILE) ? conformsTo : [...conformsTo, EPUB_PROFILE], layout: 'reflowable' },
  };
}
