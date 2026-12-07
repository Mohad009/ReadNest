'use client';
// The reader's panels and toolbar parts (DESIGN.md, Reader; DES-0002, Behaviour 4-6 and 8), shared by the TXT, EPUB and PDF
// readers: the Back to library control, a side panel (a sheet below the toolbar at narrow widths), the Appearance panel, the
// Contents panel and the save state. Every control is a named button or field in the app document, reachable by Tab with the
// visible focus ring. The accessible names are the ones tests/acceptance/helpers/browser.mjs lists.
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { buttonClass } from '../../components/button.tsx';
import { AlertIcon, ArrowLeftIcon, CheckIcon, CloseIcon, InfoIcon, RefreshIcon } from '../../components/icons.tsx';
import {
  FONT_SIZE_RANGE,
  LINE_HEIGHT_RANGE,
  type DirectionSetting,
  type ReaderContentsEntry,
  type ReaderPreferences,
} from '../../lib/contracts.ts';
import { FONT_SIZE_STEP, LINE_HEIGHT_STEP, clampFontSize, roundLineHeight } from './appearance.ts';
import type { SaveView } from './save-machine.ts';

/** A square toolbar button: an icon, with its name shown beside it from `sm` up and kept for screen readers below. */
/**
 * `unavailable` marks a control that does nothing just now (Previous chapter in the first one): it stays focusable, so the
 * toolbar keeps one Tab order, and says so with aria-disabled. `iconOnly` never shows the name; `wideLabels` shows it only from 1700 px (the
 * EPUB toolbar, whose nine tools with their names need about 1,400 px and leave the title too little below that), the others from 1024 px.
 * `narrow` makes the button 36 px wide below 640 px, for a one-row toolbar that has no more room at 360 px (the TXT reader's).
 */
export function ToolButton({ label, icon, onClick, pressed, unavailable, iconOnly, wideLabels, narrow }: { label: string; icon: ReactNode; onClick: () => void; pressed?: boolean; unavailable?: boolean; iconOnly?: boolean; wideLabels?: boolean; narrow?: boolean }) {
  return (
    <button
      type="button"
      className={`${buttonClass.quiet} ${narrow === true ? 'max-sm:min-w-9! max-sm:px-1.5! sm:min-w-11!' : 'min-w-11!'} shrink-0 px-2.5! lg:px-3! ${pressed === true ? 'bg-surface-muted text-text' : ''} aria-disabled:cursor-not-allowed aria-disabled:opacity-60`}
      aria-expanded={pressed}
      aria-disabled={unavailable === true ? true : undefined}
      title={iconOnly === true || wideLabels === true ? label : undefined}
      onClick={() => {
        if (unavailable !== true) onClick();
      }}
    >
      {icon}
      <span className={iconOnly === true ? 'sr-only' : wideLabels === true ? 'max-[1699px]:sr-only' : 'max-lg:sr-only'}>{label}</span>
    </button>
  );
}

/** The bar under the toolbar when saving keeps failing (DES-0001's save states), with Retry now. Nothing when saves go through. */
export function SaveFailureBar({ view, onRetry }: { view: SaveView; onRetry: () => void }) {
  if (view.tone !== 'danger' || view.detail === null) return null;
  return (
    <div role="alert" className="border-t border-border bg-surface px-4 py-3 shadow-md">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 basis-64 text-base">{view.detail}</p>
        <button type="button" className={buttonClass.secondary} onClick={onRetry}>
          <RefreshIcon />
          Retry now
        </button>
      </div>
    </div>
  );
}

/** The save state at the bottom of the reader ("Saved to this PC" and the others of DES-0001). */
export function SaveStatus({ view }: { view: SaveView }) {
  const failing = view.tone === 'danger';
  return (
    <p role="status" className={`flex shrink-0 items-center gap-1.5 text-sm ${failing ? 'font-semibold text-danger' : view.tone === 'success' ? 'text-success' : 'text-text-muted'}`}>
      {view.label === null ? null : failing ? <AlertIcon className="size-4" /> : view.tone === 'success' ? <CheckIcon className="size-4" /> : null}
      <span>{view.label}</span>
    </p>
  );
}

/** Book details (DES-0004, Behaviour 6): the book's own view, which has Back to come back to the reader. Icon only, so the toolbar keeps its room at 360 px. */
export function BookDetailsButton({ bookId }: { bookId: string }) {
  const router = useRouter();
  return <ToolButton iconOnly narrow label="Book details" icon={<InfoIcon />} onClick={() => router.push(`/books/${bookId}/details`)} />;
}

/** Back to the library: a button, so it is named the same in both readers (DESIGN.md, Reader). */
export function BackToLibrary() {
  const router = useRouter();
  return (
    <button type="button" className={`${buttonClass.secondary} min-w-11! shrink-0 px-2.5! sm:px-3!`} onClick={() => router.push('/')}>
      <ArrowLeftIcon />
      <span className="max-sm:sr-only">Back to library</span>
    </button>
  );
}

/**
 * A panel beside the canvas from 1024 px, a sheet under the toolbar below that. It is not modal: the book stays readable. When
 * it opens, focus moves to it; Escape or Close shuts it and gives focus back to the control that opened it.
 */
export function SidePanel({
  title,
  onClose,
  children,
  returnFocus,
  top = 'top-14',
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  returnFocus: () => void;
  /** Where the panel starts: below the toolbar, which is one row (56 px) unless the reader says otherwise (the EPUB toolbar takes a second row below 768 px). */
  top?: 'top-14' | 'top-26' | 'top-26 md:top-14';
}) {
  const ref = useRef<HTMLElement>(null);
  const headingId = useId();
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const close = (): void => {
    onClose();
    returnFocus();
  };
  return (
    <aside
      ref={ref}
      tabIndex={-1}
      aria-labelledby={headingId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          close();
        }
      }}
      className={`fixed inset-x-0 ${top} bottom-10 z-30 flex flex-col overflow-hidden border-t border-border bg-background text-text shadow-md outline-none lg:start-auto lg:w-[300px] lg:border-s`}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
        <h2 id={headingId} className="text-xl font-semibold">
          {title}
        </h2>
        <button type="button" className={`${buttonClass.quiet} min-w-11! px-2.5!`} onClick={close}>
          <CloseIcon />
          <span className="sr-only">Close {title.toLowerCase()}</span>
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">{children}</div>
    </aside>
  );
}

export function ContentsList({ entries, onChoose }: { entries: readonly ReaderContentsEntry[]; onChoose: (entry: ReaderContentsEntry) => void }) {
  if (entries.length === 0) return <p className="text-base text-text-muted">This book has no contents list.</p>;
  return (
    <ul className="flex flex-col gap-1">
      {entries.map((entry) => (
        <li key={entry.id} style={{ paddingInlineStart: `${Math.min(entry.depth, 4) * 16}px` }}>
          <button
            type="button"
            dir="auto"
            className="min-h-11 w-full rounded-lg px-3 py-2 text-start text-base break-words hover:bg-surface-muted"
            onClick={() => onChoose(entry)}
          >
            {entry.title}
          </button>
        </li>
      ))}
    </ul>
  );
}

type Option<T extends string> = { value: T; label: string };

function RadioGroup<T extends string>({ label, name, options, value, onChange }: { label: string; name: string; options: readonly Option<T>[]; value: T; onChange: (value: T) => void }) {
  const labelId = useId();
  return (
    <div role="radiogroup" aria-labelledby={labelId} className="flex flex-col gap-2">
      <span id={labelId} className="text-sm font-semibold">
        {label}
      </span>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => (
          <label
            key={option.value}
            className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-control-border px-3 text-base has-checked:border-accent has-checked:bg-surface-muted has-focus-visible:outline-2 has-focus-visible:outline-focus"
          >
            <input type="radio" name={name} value={option.value} checked={value === option.value} onChange={() => onChange(option.value)} className="size-4 accent-current" />
            {option.label}
          </label>
        ))}
      </div>
    </div>
  );
}

function Slider({ label, value, min, max, step, display, onChange }: { label: string; value: number; min: number; max: number; step: number; display: string; onChange: (value: number) => void }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-sm font-semibold">
          {label}
        </label>
        <output htmlFor={id} className="text-sm text-text-muted">
          {display}
        </output>
      </div>
      <input id={id} type="range" min={min} max={max} step={step} value={value} aria-valuetext={display} onChange={(event) => onChange(Number(event.target.value))} className="h-11 w-full accent-current" />
    </div>
  );
}

const THEMES = [
  { value: 'follow', label: 'Follow app' },
  { value: 'light', label: 'Light' },
  { value: 'sepia', label: 'Sepia' },
  { value: 'dark', label: 'Dark' },
] as const;
const FONTS = [
  { value: 'original', label: 'Original' },
  { value: 'serif', label: 'Serif' },
  { value: 'sans', label: 'Sans' },
] as const;
const WIDTHS = [
  { value: 'narrow', label: 'Narrow' },
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'wide', label: 'Wide' },
] as const;
const DIRECTIONS = [
  { value: 'book', label: 'Book' },
  { value: 'ltr', label: 'Left to right' },
  { value: 'rtl', label: 'Right to left' },
] as const;

/**
 * The Appearance panel's controls (DES-0002, Behaviour 6). `direction` is offered only by a reader that supports a per-book
 * direction (EPUB); the TXT reader reads each paragraph in its own direction.
 */
export function AppearanceControls({
  preferences,
  onChange,
  direction,
}: {
  preferences: ReaderPreferences;
  onChange: (patch: Partial<ReaderPreferences>) => void;
  direction?: { value: DirectionSetting; onChange: (value: DirectionSetting) => void };
}) {
  return (
    <div className="flex flex-col gap-6">
      <RadioGroup label="Page colour" name="page-colour" options={THEMES} value={preferences.theme} onChange={(theme) => onChange({ theme })} />
      <Slider
        label="Text size"
        value={preferences.font_size}
        min={FONT_SIZE_RANGE.min}
        max={FONT_SIZE_RANGE.max}
        step={FONT_SIZE_STEP}
        display={`${preferences.font_size} px`}
        onChange={(value) => onChange({ font_size: clampFontSize(value) })}
      />
      <RadioGroup label="Font" name="font" options={FONTS} value={preferences.font_family} onChange={(font_family) => onChange({ font_family })} />
      <Slider
        label="Line spacing"
        value={preferences.line_height}
        min={LINE_HEIGHT_RANGE.min}
        max={LINE_HEIGHT_RANGE.max}
        step={LINE_HEIGHT_STEP}
        display={preferences.line_height.toFixed(2)}
        onChange={(value) => onChange({ line_height: roundLineHeight(value) })}
      />
      <RadioGroup label="Page width" name="page-width" options={WIDTHS} value={preferences.page_width} onChange={(page_width) => onChange({ page_width })} />
      {direction === undefined ? null : <RadioGroup label="Direction" name="direction" options={DIRECTIONS} value={direction.value} onChange={direction.onChange} />}
    </div>
  );
}
