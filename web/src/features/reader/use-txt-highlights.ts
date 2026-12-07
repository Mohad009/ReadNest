'use client';
// Highlights in the TXT reader (DES-0003, Behaviour 2, 4, 5 and 10): the reader's selection as a range to highlight, each saved
// highlight re-anchored in the book's text (anchoring.ts, steps 1 to 3) and drawn behind its passage in the app document, a click on a
// drawn highlight, and going to a passage. A highlight that cannot be anchored is drawn nowhere and reported as unresolved (I19).
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { AnnotationColor, TxtRangeV1 } from '../../lib/contracts.ts';
import { resolveRange } from '../annotations/anchoring.ts';
import type { Annotations } from '../annotations/use-annotations.ts';
import { clearHighlights, highlightAt, paintHighlights, type DrawnHighlight } from '../annotations/highlight-paint.ts';
import type { Paragraph } from './offsets.ts';
import { readTxtSelection, txtRangeOver } from './txt-highlights.ts';

const SELECTION_DELAY_MS = 120;

export type TxtHighlights = {
  selection: TxtRangeV1 | null;
  /** The selection holds a control character the server refuses (a page break): no highlight is offered, and the reader is told why. */
  pageBreak: boolean;
  clearSelection: () => void;
  /** The keys of the highlights whose passage is not in the text. */
  unresolved: ReadonlySet<string>;
  /** Where a highlight's passage is now: its re-anchored start, or where it was stored when it has no place. */
  startOf: (key: string) => number | null;
  /** A DOM range over a highlight's passage, for outlining it; null when it is unresolved. */
  rangeOf: (key: string) => Range | null;
};

export function useTxtHighlights({
  articleRef,
  paragraphs,
  text,
  contentVersion,
  annotations,
  dark,
  onActivate,
}: {
  articleRef: RefObject<HTMLElement | null>;
  paragraphs: readonly Paragraph[];
  text: string;
  contentVersion: string;
  annotations: Annotations;
  dark: boolean;
  onActivate: (id: string) => void;
}): TxtHighlights {
  const [selection, setSelection] = useState<TxtRangeV1 | null>(null);
  const [pageBreak, setPageBreak] = useState(false);
  const drawn = useRef<DrawnHighlight[]>([]);
  const onActivateRef = useRef(onActivate);
  useEffect(() => {
    onActivateRef.current = onActivate;
  });

  // The selection, read a moment after it changes (a drag changes it many times).
  useEffect(() => {
    let timer: number | undefined;
    const read = (): void => {
      const article = articleRef.current;
      const picked = article === null ? null : readTxtSelection(article, paragraphs, text, contentVersion);
      const next = picked === 'page-break' ? null : picked;
      setPageBreak(picked === 'page-break');
      setSelection((was) => (was !== null && next !== null && was.range.start === next.range.start && was.range.end === next.range.end ? was : next));
    };
    const onChange = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, SELECTION_DELAY_MS);
    };
    document.addEventListener('selectionchange', onChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('selectionchange', onChange);
    };
  }, [articleRef, paragraphs, text, contentVersion]);

  const clearSelection = useCallback((): void => {
    window.getSelection()?.removeAllRanges();
    setSelection(null);
    setPageBreak(false);
  }, []);

  // Re-anchoring: each saved highlight finds its passage again in this text, or has none.
  const placed = useMemo(() => {
    const map = new Map<string, { color: AnnotationColor; found: { start: number; end: number } | null; stored: number }>();
    for (const item of annotations.state.items) {
      const record = item.base;
      if (record === null || record.range.format !== 'txt') continue;
      const found = resolveRange(text, record.range.range, record.range.quote);
      map.set(item.key, { color: item.op?.type === 'update' && item.op.color !== undefined ? item.op.color : record.color, found: found === null ? null : { start: found.start, end: found.end }, stored: record.range.range.start });
    }
    return map;
  }, [annotations.state.items, text]);

  const unresolved = useMemo(() => new Set([...placed].filter(([, entry]) => entry.found === null).map(([key]) => key)), [placed]);

  useEffect(() => {
    const article = articleRef.current;
    if (article === null) return undefined;
    const ranges: Partial<Record<AnnotationColor, Range[]>> = {};
    const list: DrawnHighlight[] = [];
    for (const [key, entry] of placed) {
      if (entry.found === null) continue;
      const range = txtRangeOver(article, paragraphs, entry.found.start, entry.found.end);
      if (range === null) continue;
      (ranges[entry.color] ??= []).push(range);
      list.push({ id: key, range });
    }
    drawn.current = list;
    paintHighlights(document, ranges, dark);
    return () => clearHighlights(document);
  }, [articleRef, paragraphs, placed, dark]);

  // A click on a drawn highlight activates it (a drag that ended in a selection does not).
  useEffect(() => {
    const article = articleRef.current;
    if (article === null) return undefined;
    const onClick = (event: MouseEvent): void => {
      if (window.getSelection()?.isCollapsed === false) return;
      if ((event.target as Element | null)?.closest?.('a[href], button')) return;
      const id = highlightAt(document, drawn.current, event.clientX, event.clientY);
      if (id !== null) onActivateRef.current(id);
    };
    article.addEventListener('click', onClick);
    return () => article.removeEventListener('click', onClick);
  }, [articleRef]);

  const startOf = useCallback((key: string): number | null => {
    const entry = placed.get(key);
    return entry === undefined ? null : (entry.found?.start ?? entry.stored);
  }, [placed]);

  const rangeOf = useCallback(
    (key: string): Range | null => {
      const entry = placed.get(key);
      const article = articleRef.current;
      return entry === undefined || entry.found === null || article === null ? null : txtRangeOver(article, paragraphs, entry.found.start, entry.found.end);
    },
    [placed, articleRef, paragraphs],
  );

  return { selection, pageBreak, clearSelection, unresolved, startOf, rangeOf };
}
