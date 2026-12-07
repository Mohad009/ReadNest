// The book's text as paragraphs of text nodes (DES-0001, Behaviour 5). Each paragraph is one element holding one text node that is
// exactly text.slice(start, end), with dir="auto" so Arabic paragraphs read right to left and mixed books stay readable.
// Its text never changes while the book is open, and it is memoised so the toolbar's save state does not render it again.
import { memo, type CSSProperties, type Ref } from 'react';
import type { Paragraph } from './offsets.ts';

/** `style` is the Appearance panel's text size, spacing, font and column width (appearance.ts, txtAppearanceStyle). */
type Props = { text: string; paragraphs: readonly Paragraph[]; articleRef: Ref<HTMLElement>; style: CSSProperties };

export const ReaderText = memo(function ReaderText({ text, paragraphs, articleRef, style }: Props) {
  return (
    <article
      ref={articleRef}
      aria-label="Book text"
      className="mx-auto w-full px-4 sm:px-6"
      style={style}
    >
      {paragraphs.map((paragraph) => (
        <p key={paragraph.start} dir="auto" className="mb-[1em] break-words">
          {text.slice(paragraph.start, paragraph.end)}
        </p>
      ))}
    </article>
  );
});
