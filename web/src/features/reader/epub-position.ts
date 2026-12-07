// Pure parts of the EPUB reader's app side (epub-reader.tsx), kept apart so web/test/ runs them: where a book opens, and the
// percentage its overall progression shows.
import type { FrameStart, ReadingLocator } from '../../lib/contracts.ts';

/**
 * Where to open (DES-0002, Behaviour 7): an unacknowledged save this tab left, else the saved locator when it is an EPUB locator
 * of this version of the book (`content_hash`), else the start (null).
 */
export function startOf(contentHash: string, saved: ReadingLocator | null, pending: { epub?: FrameStart } | null): FrameStart | null {
  if (pending?.epub !== undefined) return { href: pending.epub.href, progression: pending.epub.progression };
  if (saved !== null && saved.format === 'epub' && saved.content_version === contentHash) return { href: saved.position.href, progression: saved.position.progression };
  return null;
}

/** The whole percentage an overall progression shows, 0 to 100. */
export function percentOf(totalProgression: number): number {
  if (!Number.isFinite(totalProgression)) return 0;
  return Math.min(100, Math.max(0, Math.floor(totalProgression * 100 + 1e-9)));
}
