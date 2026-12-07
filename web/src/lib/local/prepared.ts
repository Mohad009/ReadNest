// What a prepared EPUB or PDF says about itself, for the checks and the library answers that need it (DES-0002, Data
// ownership): the hrefs of an EPUB's reading order and a PDF's page count, read from prepared/manifest.json. A manifest is
// used only when it is the book's own (its format and `content_version` match the book's), and a file that cannot be read or
// does not parse says nothing. Prepared files never change once a book is ready, so what is read is kept, a few books' worth,
// under the book's ID and content hash; a failed read is not kept.
import { readFileSync } from 'node:fs';
import { isObject } from './operations.ts';
import { preparedManifest } from './storage.ts';

export type PreparedFacts = {
  /** The reading-order hrefs of a ready EPUB (percent-encoded per segment, as publication.json writes them), or null when its manifest is not the book's. */
  readingOrder(bookId: string, contentHash: string): ReadonlySet<string> | null;
  /** The page count of a ready PDF, or null when its manifest is not the book's. */
  pageCount(bookId: string, contentHash: string): number | null;
};

type Facts = { contentHash: string; readingOrder: ReadonlySet<string> | null; pageCount: number | null };

/** How many books' facts are kept; the least recently used goes first. */
export const PREPARED_FACTS_KEPT = 64;

/** `manifestOf` names a book's prepared manifest; a restore reads its staged books' from their staging folder (DES-0005). */
export function createPreparedFacts(dataRoot: string, manifestOf: (bookId: string) => string = (bookId) => preparedManifest(dataRoot, bookId)): PreparedFacts {
  // A Map keeps insertion order, and a use re-inserts, so the first key is always the least recently used book.
  const kept = new Map<string, Facts>();

  function read(bookId: string, contentHash: string): Facts | null {
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(manifestOf(bookId), 'utf8'));
    } catch {
      return null;
    }
    if (!isObject(manifest) || manifest.content_version !== contentHash) return null;
    if (manifest.format === 'epub') {
      const order = manifest.reading_order;
      if (!Array.isArray(order) || order.length === 0 || !order.every((href) => typeof href === 'string')) return null;
      return { contentHash, readingOrder: new Set<string>(order as string[]), pageCount: null };
    }
    if (manifest.format === 'pdf') {
      const count = manifest.page_count;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) return null;
      return { contentHash, readingOrder: null, pageCount: count };
    }
    return null;
  }

  function factsOf(bookId: string, contentHash: string): Facts | null {
    const found = kept.get(bookId);
    if (found !== undefined && found.contentHash === contentHash) {
      kept.delete(bookId);
      kept.set(bookId, found);
      return found;
    }
    const facts = read(bookId, contentHash);
    if (facts === null) return null;
    kept.delete(bookId);
    kept.set(bookId, facts);
    if (kept.size > PREPARED_FACTS_KEPT) {
      const oldest = kept.keys().next();
      if (!oldest.done) kept.delete(oldest.value);
    }
    return facts;
  }

  return {
    readingOrder: (bookId, contentHash) => factsOf(bookId, contentHash)?.readingOrder ?? null,
    pageCount: (bookId, contentHash) => factsOf(bookId, contentHash)?.pageCount ?? null,
  };
}
