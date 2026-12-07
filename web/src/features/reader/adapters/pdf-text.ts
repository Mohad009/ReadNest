// The text of a PDF page as search reads it (DES-0003, Behaviour 6; FORMATS.md: a PDF with a text layer). PDF.js gives a page's text as
// items (`str`, and `hasEOL` where a line ends). The text layer the reader draws holds each item's `str` in a span, one after the other,
// with a line break between lines that has no text of its own. Search reads the same strings, with a new line where a line ends, so a word
// that PDF.js split in two items is still one word and a match can run over a line end; `domOffset` turns an offset in this text into the
// offset in the text layer's own text, which is where the mark goes. No DOM here.

export type PdfTextItem = { str?: unknown; hasEOL?: unknown; transform?: unknown; height?: unknown };

export type PageText = {
  /** The page's strings in order, a new line after each item that ends a line. */
  text: string;
  /** The offset in the text layer's text (the items' strings, with no new lines) of an offset in `text`. */
  domOffset(offset: number): number;
  /** How far down the page (0 to 1) the line holding `offset` is, for the place of a result. */
  offsetY(offset: number): number;
};

const unit = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** The number of entries of the sorted `list` that are less than `value`. */
function below(list: readonly number[], value: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** `view` is the page's box [x0, y0, x1, y1] in PDF units, which the top of a line is measured from. */
export function pageTextOf(items: readonly PdfTextItem[], view: readonly number[]): PageText {
  let text = '';
  const starts: number[] = [];
  const tops: number[] = [];
  const breaks: number[] = [];
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    const transform = Array.isArray(item.transform) ? (item.transform as unknown[]) : [];
    const baseline = typeof transform[5] === 'number' ? transform[5] : Number.NaN;
    starts.push(text.length);
    tops.push(baseline + (typeof item.height === 'number' ? item.height : 0));
    text += item.str;
    if (item.hasEOL === true) {
      breaks.push(text.length);
      text += '\n';
    }
  }
  const height = (view[3] ?? 0) - (view[1] ?? 0);
  return {
    text,
    domOffset: (offset) => offset - below(breaks, offset),
    offsetY(offset) {
      if (starts.length === 0 || height <= 0) return 0;
      // The last item that starts at or before the offset.
      const index = Math.max(0, below(starts, offset + 1) - 1);
      return unit(((view[3] ?? 0) - tops[index]) / height);
    },
  };
}
