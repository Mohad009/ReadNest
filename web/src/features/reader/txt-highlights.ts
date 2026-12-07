// Selections and highlight ranges in the TXT reader (DES-0003, Behaviour 2 and 10), in the app document. The article holds one `p` per
// paragraph with one text node that is exactly text.slice(paragraph.start, paragraph.end) (reader-text.tsx), so an offset in the
// normalised text (txt-norm-v1) is `paragraph.start` plus the offset in the node (offsets.ts). The DOM half of what anchoring.ts does
// for the text.
import type { TxtRangeV1 } from '../../lib/contracts.ts';
import { txtSelection } from '../annotations/anchoring.ts';
import { locateOffset, type Paragraph } from './offsets.ts';

/** The offset in the text of a point in the article (a node and an offset), or null when the point is not in the article's text. */
function boundaryOffset(article: HTMLElement, paragraphs: readonly Paragraph[], node: Node, offset: number): number | null {
  if (paragraphs.length === 0) return null;
  if (node === article) return offset >= paragraphs.length ? paragraphs[paragraphs.length - 1].end : paragraphs[offset].start;
  let paragraphElement: Node | null = node;
  while (paragraphElement !== null && paragraphElement.parentNode !== article) paragraphElement = paragraphElement.parentNode;
  if (paragraphElement === null) return null;
  const paragraph = paragraphs[Array.prototype.indexOf.call(article.children, paragraphElement)];
  if (paragraph === undefined) return null;
  if (node === paragraphElement) return offset === 0 ? paragraph.start : paragraph.end;
  return paragraph.start + Math.min(Math.max(0, offset), paragraph.end - paragraph.start);
}

/**
 * The selection as a TXT highlight range (the passage without white space at its ends), `'page-break'` when the passage holds a
 * control character the server refuses (R-0009/F2), or null when nothing in the text is selected.
 */
export function readTxtSelection(article: HTMLElement, paragraphs: readonly Paragraph[], text: string, contentVersion: string): TxtRangeV1 | 'page-break' | null {
  const picked = window.getSelection();
  if (picked === null || picked.rangeCount === 0 || picked.isCollapsed) return null;
  const range = picked.getRangeAt(0);
  if (!article.contains(range.startContainer) || !article.contains(range.endContainer)) return null;
  const from = boundaryOffset(article, paragraphs, range.startContainer, range.startOffset);
  const to = boundaryOffset(article, paragraphs, range.endContainer, range.endOffset);
  if (from === null || to === null) return null;
  const chosen = txtSelection(text, Math.min(from, to), Math.max(from, to));
  if (chosen === null || chosen === 'page-break') return chosen;
  return { format: 'txt', schema_version: 1, content_version: contentVersion, range: chosen.range, quote: chosen.quote };
}

/** A DOM range over text[start, end) in the article, or null when there is no text there. */
export function txtRangeOver(article: HTMLElement, paragraphs: readonly Paragraph[], start: number, end: number): Range | null {
  const from = locateOffset(paragraphs, start);
  const to = locateOffset(paragraphs, end);
  if (from === null || to === null) return null;
  const startNode = article.children[from.index]?.firstChild;
  const endNode = article.children[to.index]?.firstChild;
  if (startNode?.nodeType !== Node.TEXT_NODE || endNode?.nodeType !== Node.TEXT_NODE) return null;
  const range = document.createRange();
  try {
    range.setStart(startNode, Math.min(from.inner, (startNode as Text).length));
    range.setEnd(endNode, Math.min(to.inner, (endNode as Text).length));
  } catch {
    return null;
  }
  return range.collapsed ? null : range;
}
