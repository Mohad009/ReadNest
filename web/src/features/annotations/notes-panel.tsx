'use client';
// The Notes panel's contents (DES-0003, Behaviour 2 and 4; DESIGN.md, Reader): the book's highlights in reading order, each with its
// colour, the quoted passage (at most 300 characters shown) and its note as plain text, and a search field that filters them by
// quoted text and note text as you type, with the same matching as in-book search (features/search/match.ts). Choosing an entry
// moves the reader to its passage. A highlight whose passage is not in the book says "Passage not found" and is drawn nowhere,
// but can still be read, edited and deleted. A PDF book has none: the panel says why. Quotes and notes are text nodes, never markup.
import { useEffect, useMemo, useState } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { AlertIcon, CheckIcon, RefreshIcon } from '../../components/icons.tsx';
import { foldQuery, includesQuery } from '../search/match.ts';
import { colorOf, noteOf, type AnnotationItem } from './annotation-controller.ts';
import { HighlightActions, Swatch, quoteOf, shownQuote } from './highlight-ui.tsx';
import type { Annotations } from './use-annotations.ts';
import { useDemo } from '../demo/demo-mode.tsx';

export const PDF_NOTES_NOTICE = 'Highlights and notes are not available for PDF books yet.';

const link = `${buttonClass.secondary} px-3! text-sm! aria-disabled:cursor-not-allowed aria-disabled:opacity-60`;

/** What an item says about its save, or null when there is nothing to say. */
function stateOf(item: AnnotationItem): { text: string; tone: 'muted' | 'success' | 'danger' } | null {
  switch (item.status) {
    case 'saving':
      return { text: item.op?.type === 'delete' ? 'Deleting…' : 'Saving…', tone: 'muted' };
    case 'saved':
      return item.fresh ? { text: 'Saved to this PC', tone: 'success' } : null;
    default:
      return { text: item.problem ?? 'Needs attention', tone: 'danger' };
  }
}

/** The Notes panel of a PDF book: highlights are not offered for PDF in this milestone (ANN-06 is Next). */
export function PdfNotesNotice() {
  return <p className="text-base text-text-muted">{PDF_NOTES_NOTICE}</p>;
}

function Entry({ item, annotations, found, onGoTo, onEditNote }: { item: AnnotationItem; annotations: Annotations; found: boolean; onGoTo: (item: AnnotationItem) => void; onEditNote: (item: AnnotationItem) => void }) {
  const { controller } = annotations;
  const state = stateOf(item);
  const note = noteOf(item);
  const attention = item.status === 'attention';
  const choose = item.status === 'conflict' || item.status === 'deleted';
  return (
    <li className="rounded-lg border border-border bg-surface p-3" data-annotation={item.key}>
      <button
        type="button"
        data-action="go-to"
        className="flex w-full min-h-11 items-start gap-2 rounded-lg text-start text-base hover:bg-surface-muted"
        onClick={() => onGoTo(item)}
      >
        <span className="mt-1.5">
          <Swatch colour={colorOf(item)} />
        </span>
        <span dir="auto" className="min-w-0 flex-1 break-words">
          {shownQuote(quoteOf(item))}
        </span>
      </button>
      {found ? null : <p className="mt-1 text-sm font-semibold text-warning">Passage not found</p>}
      {note === '' ? null : (
        <p dir="auto" className="mt-2 text-base break-words whitespace-pre-wrap">
          {note}
        </p>
      )}
      {state === null ? null : (
        <p className={`mt-1 flex items-center gap-1.5 text-sm ${state.tone === 'danger' ? 'font-semibold text-danger' : state.tone === 'success' ? 'text-success' : 'text-text-muted'}`}>
          {state.tone === 'danger' ? <AlertIcon className="size-4" /> : state.tone === 'success' ? <CheckIcon className="size-4" /> : null}
          <span>{state.text}</span>
        </p>
      )}
      <div data-write className="mt-2 flex flex-wrap gap-2">
        {attention ? (
          <>
            <button type="button" className={link} onClick={() => controller.retry(item.key)}>
              <RefreshIcon className="size-4" />
              Retry
            </button>
            <button type="button" className={link} onClick={() => controller.discard(item.key)}>
              Discard
            </button>
          </>
        ) : choose ? (
          <button type="button" className={link} data-action="resolve" onClick={() => controller.resolve(item.key)}>
            Choose
          </button>
        ) : (
          <HighlightActions item={item} controller={controller} onEditNote={() => onEditNote(item)} />
        )}
      </div>
    </li>
  );
}

/**
 * `unresolved` holds the keys of highlights whose passage is not in the book (re-anchoring step 3); `onGoTo` moves the reader to an
 * entry's passage (for an unresolved one, to where it was stored).
 */
export function NotesPanelBody({
  annotations,
  unresolved,
  onGoTo,
  onEditNote,
}: {
  annotations: Annotations;
  unresolved: ReadonlySet<string>;
  onGoTo: (item: AnnotationItem) => void;
  onEditNote: (item: AnnotationItem) => void;
}) {
  const demo = useDemo();
  const { state, reload, controller } = annotations;
  const [query, setQuery] = useState('');

  // Opening the panel shows the list as the server has it now, whatever another tab saved while it was closed.
  useEffect(() => {
    if (controller.getState().phase === 'ready') reload();
  }, [controller, reload]);

  const wanted = useMemo(() => foldQuery(query), [query]);
  const shown = useMemo(
    () => (wanted === '' ? state.items : state.items.filter((item) => includesQuery(quoteOf(item), wanted) || includesQuery(noteOf(item), wanted))),
    [state.items, wanted],
  );

  if (state.phase === 'loading') {
    return (
      <p role="status" className="text-base text-text-muted">
        Loading highlights…
      </p>
    );
  }
  if (state.phase === 'failed') {
    return (
      <div role="alert" className="flex flex-col gap-3">
        <p className="flex items-center gap-2 text-base font-semibold text-danger">
          <AlertIcon />
          <span>Highlights could not be loaded</span>
        </p>
        <p className="text-base">{state.failure}</p>
        <div>
          <button type="button" className={buttonClass.secondary} onClick={reload}>
            <RefreshIcon />
            Retry
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {state.refreshFailure === null ? null : (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-base">
          <p className="flex items-center gap-2 font-semibold text-danger">
            <AlertIcon />
            <span>Highlights could not be refreshed</span>
          </p>
          <p>{state.refreshFailure}</p>
          <button type="button" className={buttonClass.secondary} onClick={reload}>
            <RefreshIcon />
            Retry
          </button>
        </div>
      )}
      {state.items.length === 0 ? (
        // The demo cannot highlight, so it does not ask (owner, 7 December 2026: "4 fix").
        <p className="text-base text-text-muted">{demo ? 'No highlights yet.' : 'No highlights yet. Select text to highlight it.'}</p>
      ) : (
        <>
          <input
            type="search"
            aria-label="Search notes"
            placeholder="Search highlights and notes"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            autoComplete="off"
            dir="auto"
            className="h-11 w-full rounded-lg border border-control-border bg-background px-3 text-base text-text"
          />
          {shown.length === 0 ? (
            <p className="text-base text-text-muted" role="status">
              No highlights or notes match what you typed.
            </p>
          ) : (
            <ul className="flex flex-col gap-3">
              {shown.map((item) => (
                <Entry key={item.key} item={item} annotations={annotations} found={!unresolved.has(item.key)} onGoTo={onGoTo} onEditNote={onEditNote} />
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
