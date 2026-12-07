'use client';
// The search panel's body (DES-0003, Behaviour 6; DESIGN.md, Components: label, clear button, loading indicator, no-results explanation
// and retry for failures): the search field, the count, Previous and Next, and the results, each in its context with the chapter title or
// page number. It shows what `BookSearch` holds; the reader decides where the panel sits (reader-panels.tsx, SidePanel) and what a shown
// result does at narrow widths. An image-only PDF gets its explanation in place of the field.
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { AlertIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, RefreshIcon, SearchIcon } from '../../components/icons.tsx';
import { countLabel, searchQuery } from './search-model.ts';
import type { BookSearch } from './use-search.ts';

/** The note an image-only PDF shows in place of the search field (FORMATS.md, DES-0003 Behaviour 6); its text is one the acceptance tests look for. */
export const NO_SEARCHABLE_TEXT = 'This PDF has no searchable text.';

function StepButton({ label, direction, icon, onClick }: { label: string; direction: string; icon: ReactNode; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} className={buttonClass.secondary} onClick={onClick}>
      {icon}
      <span>{direction}</span>
    </button>
  );
}

export function SearchPanelBody({
  search,
  noText = false,
  onShown,
}: {
  search: BookSearch;
  /** The book has no text to search (an image-only PDF): the explanation takes the field's place. */
  noText?: boolean;
  /** A result was shown and marked in the book (chosen, or by Previous or Next). */
  onShown?: () => void;
}) {
  const fieldId = useId();
  const field = useRef<HTMLInputElement>(null);
  // The panel takes focus when it opens (SidePanel); the field takes it from the panel a moment later, so the reader can type at once.
  useEffect(() => {
    const timer = window.setTimeout(() => field.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, []);
  if (noText) {
    return (
      <p role="note" className="text-base">
        {NO_SEARCHABLE_TEXT}
      </p>
    );
  }
  const { state } = search;
  const running = state.phase === 'running';
  const nothing = state.results.length === 0;
  const choose = (index: number): void => {
    search.choose(index);
    onShown?.();
  };
  const step = (direction: 1 | -1): void => {
    search.step(direction);
    onShown?.();
  };
  return (
    <div className="flex flex-col gap-3">
      <form
        role="search"
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          search.submit();
        }}
      >
        <label htmlFor={fieldId} className="text-base font-semibold">
          Search in this book
        </label>
        <div className="relative">
          <input
            id={fieldId}
            ref={field}
            type="search"
            value={state.draft}
            maxLength={400}
            onChange={(event) => search.setDraft(event.target.value)}
            autoComplete="off"
            enterKeyHint="search"
            dir="auto"
            className="h-11 w-full rounded-lg border border-control-border bg-background ps-3 pe-11 text-base text-text [&::-webkit-search-cancel-button]:hidden"
          />
          {state.draft === '' ? null : (
            <button type="button" className={`${buttonClass.quiet} absolute inset-y-0 end-0 min-h-0! min-w-11! px-2.5!`} onClick={() => search.setDraft('')}>
              <CloseIcon />
              <span className="sr-only">Clear search</span>
            </button>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={buttonClass.primary} disabled={searchQuery(state.draft) === null}>
            <SearchIcon />
            Find
          </button>
          {running ? (
            <button type="button" className={buttonClass.secondary} onClick={search.cancel}>
              Cancel
            </button>
          ) : null}
        </div>
      </form>

      <div aria-busy={running ? true : undefined} className="flex flex-col gap-3">
        {state.phase === 'idle' ? <p className="text-base text-text-muted">Type a word or phrase and press Enter.</p> : null}
        {running ? (
          <p role="status" className="text-base text-text-muted">
            Searching… {state.count.toLocaleString('en-US')} found so far
          </p>
        ) : null}
        {state.phase === 'done' && nothing ? (
          <p role="status" className="text-base" dir="auto">
            No matches for “{state.query}”.
          </p>
        ) : null}
        {state.phase === 'done' && !nothing ? (
          <p role="status" className="text-base font-semibold">
            {countLabel(state.count, state.capped)}
          </p>
        ) : null}
        {state.phase === 'canceled' ? (
          <p role="status" className="text-base text-text-muted">
            Search canceled.
          </p>
        ) : null}
        {state.phase === 'failed' ? (
          <div role="alert" className="flex flex-col gap-2 text-base">
            <p className="flex items-center gap-2 font-semibold text-danger">
              <AlertIcon />
              <span>The search could not finish.</span>
            </p>
            {nothing ? null : <p>{countLabel(state.count, state.capped)} found before it stopped.</p>}
            <div>
              <button type="button" className={buttonClass.secondary} onClick={search.retry}>
                <RefreshIcon />
                Retry
              </button>
            </div>
          </div>
        ) : null}

        {nothing ? null : (
          <div className="flex gap-2">
            <StepButton label="Previous match" direction="Previous" icon={<ChevronLeftIcon />} onClick={() => step(-1)} />
            <StepButton label="Next match" direction="Next" icon={<ChevronRightIcon />} onClick={() => step(1)} />
          </div>
        )}
        {nothing ? null : (
          <ol aria-label="Search results" className="flex flex-col gap-2">
            {state.results.map((entry, index) => (
              <li key={index}>
                <button
                  type="button"
                  aria-current={state.current === index ? 'true' : undefined}
                  onClick={() => choose(index)}
                  className={`w-full rounded-lg border px-3 py-2 text-start text-base ${state.current === index ? 'border-accent bg-surface-muted' : 'border-border hover:bg-surface-muted'}`}
                >
                  {entry.label === '' ? null : <span className="mb-1 block text-sm text-text-muted">{entry.label}</span>}
                  <span dir="auto" className="block break-words">
                    {entry.before}
                    <mark className="rounded-sm bg-[#FDBA74] px-0.5 text-[#1D2922]">{entry.match}</mark>
                    {entry.after}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}
