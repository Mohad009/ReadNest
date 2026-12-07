'use client';
// The controls above the shelf (DES-0004, Behaviour 2 and 3): a labelled search field, the Format and Status filters, Sort and the
// Grid and List buttons. They wrap at narrow widths, one control per line at the narrowest, and every one has a visible focus ring
// (the global :focus-visible rule). A status view (To Read, Reading, Finished) is the status already, so it has no Status filter;
// Continue Reading is always most recently opened first, so it has no Sort.
import { useId, useRef, type ChangeEvent, type ReactNode } from 'react';
import { CloseIcon, GridIcon, ListIcon } from '../../components/icons.tsx';
import type { BookFormat, LibraryLayout, LibrarySort, ReadingStatus } from '../../lib/contracts.ts';
import { isStatusView, type LibraryScreen } from './library-address.ts';

const fieldClass = 'mt-1 min-h-11 w-full rounded-lg border border-control-border bg-surface px-3 text-base text-text';

export const FORMAT_OPTIONS: readonly (readonly [BookFormat | '', string])[] = [
  ['', 'All formats'],
  ['txt', 'TXT'],
  ['epub', 'EPUB'],
  ['pdf', 'PDF'],
];
export const STATUS_OPTIONS: readonly (readonly [ReadingStatus | '', string])[] = [
  ['', 'All statuses'],
  ['to_read', 'To Read'],
  ['reading', 'Reading'],
  ['finished', 'Finished'],
];
export const SORT_OPTIONS: readonly (readonly [LibrarySort, string])[] = [
  ['title', 'Title'],
  ['author', 'Author'],
  ['last_opened', 'Last opened'],
  ['added', 'Date added'],
];

function Select<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void }): ReactNode {
  const id = useId();
  return (
    <div className="min-w-0 flex-1 basis-36 sm:w-40 sm:flex-none">
      <label htmlFor={id} className="block text-sm font-medium text-text-muted">
        {label}
      </label>
      <select
        id={id}
        value={value}
        className={fieldClass}
        onChange={(event: ChangeEvent<HTMLSelectElement>) => {
          const select = event.target;
          onChange(select.value as T);
          // A letter typed after a choice starts a new search for an option: the browser would otherwise add it to the last one
          // ("E" then "A" looks for an option starting "EA"), and the first letter of the next choice would find nothing.
          select.blur();
          select.focus();
        }}
      >
        {options.map(([optionValue, text]) => (
          <option key={optionValue} value={optionValue}>
            {text}
          </option>
        ))}
      </select>
    </div>
  );
}

export function LibraryToolbar({
  screen,
  searchText,
  onSearchText,
  onFormat,
  onStatus,
  sort,
  onSort,
  layout,
  onLayout,
}: {
  screen: LibraryScreen;
  /** What the search field holds: it follows the typing at once; the list follows 250 ms after the typing stops. */
  searchText: string;
  onSearchText: (text: string) => void;
  onFormat: (format: BookFormat | null) => void;
  onStatus: (status: ReadingStatus | null) => void;
  sort: LibrarySort;
  onSort: (sort: LibrarySort) => void;
  layout: LibraryLayout;
  onLayout: (layout: LibraryLayout) => void;
}) {
  const searchId = useId();
  const field = useRef<HTMLInputElement>(null);
  // Clear search removes itself, so the focus goes to the field it cleared rather than falling to the page (R-0016/3).
  const clearSearch = (): void => {
    onSearchText('');
    field.current?.focus();
  };
  return (
    <div role="search" aria-label="Search and filter your books" className="mt-6 flex flex-wrap items-end gap-3">
      <div className="min-w-0 flex-1 basis-full sm:basis-56">
        <label htmlFor={searchId} className="block text-sm font-medium text-text-muted">
          Search
        </label>
        <div className="relative">
          <input
            ref={field}
            id={searchId}
            type="search"
            dir="auto"
            value={searchText}
            autoComplete="off"
            placeholder="Title or author"
            className={`${fieldClass} pe-11 placeholder:text-text-muted [&::-webkit-search-cancel-button]:appearance-none`}
            onChange={(event) => onSearchText(event.target.value)}
          />
          {searchText === '' ? null : (
            <button
              type="button"
              aria-label="Clear search"
              className="absolute inset-y-0 end-0 flex w-11 items-center justify-center rounded-e-lg text-text-muted hover:text-text"
              onClick={clearSearch}
            >
              <CloseIcon />
            </button>
          )}
        </div>
      </div>
      <Select label="Format" value={screen.format ?? ''} options={FORMAT_OPTIONS} onChange={(value) => onFormat(value === '' ? null : value)} />
      {isStatusView(screen.view) ? null : <Select label="Status" value={screen.status ?? ''} options={STATUS_OPTIONS} onChange={(value) => onStatus(value === '' ? null : value)} />}
      {screen.view === 'continue' ? null : <Select label="Sort" value={sort} options={SORT_OPTIONS} onChange={onSort} />}
      <div role="group" aria-label="Layout" className="flex shrink-0 gap-1">
        {(
          [
            ['grid', 'Grid', <GridIcon key="grid" />],
            ['list', 'List', <ListIcon key="list" />],
          ] as const
        ).map(([value, text, icon]) => (
          <button
            key={value}
            type="button"
            aria-pressed={layout === value}
            className={`inline-flex min-h-11 items-center gap-2 rounded-lg border px-3 text-base font-semibold ${layout === value ? 'border-accent bg-surface-muted text-accent' : 'border-control-border bg-surface text-text-muted hover:text-text'}`}
            onClick={() => onLayout(value)}
          >
            {icon}
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}
