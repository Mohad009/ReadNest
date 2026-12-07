// The text of an EPUB resource as the frame's DOM holds it, and where a range of it is on the page (DES-0003, Data: ranges): the
// resource's text is the `textContent` of its `body`, in document order, offsets in UTF-16 code units. It runs in the content frame,
// in the document of one resource; the app never parses publication markup.

/** The body's text nodes in document order, where each starts in the text, and the text itself. */
export type TextIndex = { nodes: Text[]; starts: number[]; text: string };

/** Indexes `root`'s text nodes, CDATA sections included (comments and processing instructions are not text, as in `textContent`). */
export function indexText(root: Node): TextIndex {
  const nodes: Text[] = [];
  const starts: number[] = [];
  const parts: string[] = [];
  let length = 0;
  const walker = (root.ownerDocument ?? (root as Document)).createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text;
    nodes.push(text);
    starts.push(length);
    parts.push(text.data);
    length += text.data.length;
  }
  return { nodes, starts, text: parts.join('') };
}

/** The offset in the text of a point in the document (a text node and an offset in it, or an element and a child index). */
export function offsetOfPoint(root: Node, container: Node, offset: number): number {
  const probe = (root.ownerDocument ?? (root as Document)).createRange();
  probe.setStart(root, 0);
  probe.setEnd(container, offset);
  return probe.toString().length;
}

/** A DOM range over text[start, end), or null when the offsets are not in the text. */
export function rangeOver(doc: Document, index: TextIndex, start: number, end: number): Range | null {
  if (end <= start || start < 0 || end > index.text.length || index.nodes.length === 0) return null;
  const locate = (offset: number, atEnd: boolean): [Text, number] => {
    let low = 0;
    let high = index.nodes.length - 1;
    // The last node that starts at or before the offset (for an end, the last that starts before it).
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (atEnd ? index.starts[middle] < offset : index.starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return [index.nodes[low], offset - index.starts[low]];
  };
  const range = doc.createRange();
  try {
    const [startNode, startOffset] = locate(start, false);
    const [endNode, endOffset] = locate(end, true);
    range.setStart(startNode, Math.min(startOffset, startNode.data.length));
    range.setEnd(endNode, Math.min(endOffset, endNode.data.length));
  } catch {
    return null;
  }
  return range;
}
