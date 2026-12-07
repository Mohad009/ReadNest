"use client";
// The small pieces of highlighting that the readers and the Notes panel share (DES-0003, Behaviour 2 and 3): the highlight bar near
// the bottom of the reader, the note editor (plain text in a text area), and the actions a highlight offers (Change colour, Edit
// note, Delete). Every piece is a named button or field in the app document, reachable by Tab with the visible focus ring (Behaviour
// 10). Quotes and notes are rendered as text nodes only, never as markup.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { buttonClass } from "../../components/button.tsx";
import { ModalDialog } from "../../components/modal-dialog.tsx";
import {
  ANNOTATION_COLORS,
  ANNOTATION_NOTE_MAX,
  type AnnotationColor,
} from "../../lib/contracts.ts";
import {
  colorOf,
  needsAttention,
  noteOf,
  quoteStart,
  rangeOf,
  type AnnotationController,
  type AnnotationItem,
} from "./annotation-controller.ts";
import { LIMIT_NOTICE } from "./anchoring.ts";
import { HIGHLIGHT_BACKGROUNDS } from "./highlight-paint.ts";
import type { Annotations } from "./use-annotations.ts";

export const COLOUR_LABELS: Record<AnnotationColor, string> = {
  yellow: "Yellow",
  green: "Green",
  blue: "Blue",
};

/** The characters of a quote the panel shows (DES-0003, Behaviour 4), cut with an ellipsis. */
const QUOTE_SHOWN = 300;

export function shownQuote(exact: string): string {
  const chars = Array.from(exact);
  return chars.length <= QUOTE_SHOWN
    ? exact
    : `${chars.slice(0, QUOTE_SHOWN).join("").trimEnd()}…`;
}

export const quoteOf = (item: AnnotationItem): string =>
  rangeOf(item)?.quote.exact ?? "";

export function Swatch({ colour }: { colour: AnnotationColor }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block size-4 shrink-0 rounded-full border border-control-border"
      style={{ backgroundColor: HIGHLIGHT_BACKGROUNDS[colour] }}
    />
  );
}

/**
 * The bar shown while text is selected: Yellow, Green, Blue, Add note and Cancel. It sits near the bottom of the reader (the app
 * cannot place UI inside the frame; highlight-controls.tsx places it). Pressing a button does not disturb the selection; Escape
 * cancels. `limited`: the selection is at the 4,000-character limit, which the bar says in words before the reader chooses.
 */
export function HighlightBar({
  limited = false,
  onColour,
  onAddNote,
  onCancel,
}: {
  limited?: boolean;
  onColour: (colour: AnnotationColor) => void;
  onAddNote: () => void;
  onCancel: () => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div
      role="toolbar"
      aria-label="Highlight selection"
      className="flex max-w-full justify-center"
    >
      <div
        className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-2 rounded-xl border border-control-border bg-surface px-3 py-2 shadow-md"
        onMouseDown={(event) => event.preventDefault()}
      >
        {limited ? (
          <p className="basis-full text-center text-sm text-text-muted">
            {LIMIT_NOTICE}
          </p>
        ) : null}
        {ANNOTATION_COLORS.map((colour) => (
          <button
            key={colour}
            type="button"
            className={`${buttonClass.secondary} px-3!`}
            onClick={() => onColour(colour)}
          >
            <Swatch colour={colour} />
            {COLOUR_LABELS[colour]}
          </button>
        ))}
        <button
          type="button"
          className={`${buttonClass.secondary} px-3!`}
          onClick={onAddNote}
        >
          Add note
        </button>
        <button
          type="button"
          className={`${buttonClass.quiet} px-3!`}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * The actions of one highlight in a bar at the bottom of the reader (DES-0003, Behaviour 2 and 4): below 1024 px, choosing a Notes
 * entry closes the sheet so that the passage and its outline show, and this bar offers Change colour, Edit note and Delete for it.
 * Focus goes to its first button when it opens (the sheet that held focus has gone); Escape and Done close it.
 */
export function HighlightActionBar({
  item,
  controller,
  onEditNote,
  onClose,
}: {
  item: AnnotationItem;
  controller: AnnotationController;
  onEditNote: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector("button")?.focus();
  }, []);
  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Highlight actions"
      className="flex max-w-full justify-center"
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <div className="pointer-events-auto flex max-w-full flex-col gap-2 rounded-xl border border-control-border bg-surface px-3 py-2 shadow-md">
        <p dir="auto" className="flex min-w-0 items-center gap-2 text-base">
          <Swatch colour={colorOf(item)} />
          <span className="min-w-0 truncate">{shownQuote(quoteOf(item))}</span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <HighlightActions
            item={item}
            controller={controller}
            onEditNote={onEditNote}
            onDone={onClose}
          />
          <button type="button" className={small} onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

/** The characters of a quote the bar names its highlight by. */
const NAME_SHOWN = 40;

/**
 * The note on the last delete of a highlight, above the reader's footer, as for a bookmark: "Highlight deleted." with Undo for 8
 * seconds, "Highlight saved to this PC." once an Undo is acknowledged. A change that did not save is told here wherever the reader is,
 * in one element (so keyboard focus stays on it) that names the highlight: what failed with Retry, then Saving…, and Show, which opens
 * the highlight's dialog (Discard is there and in the Notes panel, not here, so that a double click cannot drop two changes). A status
 * message with named buttons, not a toast: when a delete leaves focus nowhere, Undo takes it. `onHeight` is told the height of the
 * element (0 when there is none), for the room the reader leaves under the text.
 */
export function HighlightNotice({ annotations, onShow, onHeight }: { annotations: Annotations; onShow: (key: string) => void; onHeight: (height: number) => void }) {
  const { state, controller } = annotations;
  const notice = state.notice;
  const undo = useRef<HTMLButtonElement>(null);
  const showRef = useRef<HTMLButtonElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const noticeId = notice?.id ?? null;
  const isDelete = notice?.kind === "deleted";
  useEffect(() => {
    if (!isDelete) return;
    const active = document.activeElement;
    if (active === null || active === document.body) undo.current?.focus();
  }, [noticeId, isDelete]);
  // The change a failure names while its note lasts, the one Retry in this bar sent until it has an answer, else the first that waits:
  // a change that did not save is told wherever the reader is, until it is saved or discarded (the Notes panel lists every one). A
  // failure never replaces the note on a delete; this element shows beside it.
  const named = notice?.kind === "failed" ? state.items.find((entry) => entry.key === notice.key) : undefined;
  const waiting = needsAttention(state);
  const subject = named ?? state.items.find((entry) => entry.key === retrying && entry.status === "saving") ?? waiting[0];
  const subjectKey = subject?.key ?? null;
  // Once the retried change has its answer, it is not "Saving…" for a later save of the same item.
  if (retrying !== null && state.items.find((entry) => entry.key === retrying)?.status !== "saving") setRetrying(null);
  useLayoutEffect(() => {
    const element = bar.current;
    if (element === null || typeof ResizeObserver === "undefined") {
      onHeight(0);
      return undefined;
    }
    const measure = (): void => onHeight(Math.ceil(element.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      onHeight(0);
    };
  }, [subjectKey, onHeight]);
  const shown = notice !== null && notice.kind !== "failed";
  const name = subject === undefined ? "" : quoteStart(quoteOf(subject), NAME_SHOWN);
  return (
    <div role="status" aria-live="polite" className="flex max-w-full flex-col items-center gap-2 empty:hidden">
      {subject === undefined ? null : (
        <div
          key={subject.key}
          ref={bar}
          data-highlight-attention={subject.key}
          className="pointer-events-auto flex max-w-full flex-wrap items-center gap-3 rounded-xl border border-control-border bg-surface px-4 py-2 text-base shadow-md"
        >
          <span className="min-w-0 break-words">
            {name === "" ? null : (
              <>
                <bdi className="font-semibold">{`“${name}”`}</bdi>{" "}
              </>
            )}
            {subject.status === "saving"
              ? "Saving…"
              : subject.status === "attention"
                ? `Needs attention: ${subject.problem ?? "This change was not saved."}${waiting.length > 1 ? ` (and ${waiting.length - 1} more in Notes)` : ""}`
                : (subject.problem ?? "A highlight change needs attention.")}
          </span>
          {subject.status === "attention" ? (
            <button
              type="button"
              className={`${buttonClass.secondary} px-3!`}
              onClick={() => {
                setRetrying(subject.key);
                controller.retry(subject.key);
                showRef.current?.focus();
              }}
            >
              Retry
            </button>
          ) : null}
          {subject.status === "attention" || subject.status === "saving" ? (
            <button ref={showRef} type="button" className={`${buttonClass.secondary} px-3!`} onClick={() => onShow(subject.key)}>
              Show
            </button>
          ) : null}
        </div>
      )}
      {!shown ? null : (
        <div className="pointer-events-auto flex max-w-full flex-wrap items-center gap-3 rounded-xl border border-control-border bg-surface px-4 py-2 text-base shadow-md">
          {notice.kind === "restored" ? (
            <span>Highlight saved to this PC.</span>
          ) : (
            <>
              <span>Highlight deleted.</span>
              <button ref={undo} type="button" className={`${buttonClass.secondary} px-3!`} onClick={() => controller.undo(notice.id)}>
                Undo
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The note editor: the passage, a text area (up to 10,000 characters of plain text), Save and Cancel. */
export function NoteEditor({
  quote,
  initial,
  onSave,
  onCancel,
  returnTo,
}: {
  quote: string;
  initial: string;
  onSave: (note: string) => void;
  onCancel: () => void;
  returnTo?: () => HTMLElement | null;
}) {
  const [draft, setDraft] = useState(initial);
  return (
    <ModalDialog
      title="Note"
      role="dialog"
      onClose={onCancel}
      returnTo={returnTo}
    >
      <blockquote
        dir="auto"
        className="border-s-4 border-control-border ps-3 text-base break-words text-text-muted"
      >
        {shownQuote(quote)}
      </blockquote>
      <textarea
        aria-label="Note text"
        value={draft}
        maxLength={ANNOTATION_NOTE_MAX}
        rows={6}
        dir="auto"
        onChange={(event) => setDraft(event.target.value)}
        className="min-h-32 w-full rounded-lg border border-control-border bg-background p-3 text-base text-text"
      />
      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
        <button
          type="button"
          className={buttonClass.primary}
          onClick={() => onSave(draft)}
        >
          Save
        </button>
        <button
          type="button"
          className={buttonClass.secondary}
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </ModalDialog>
  );
}

const small = `${buttonClass.secondary} px-3! text-sm! aria-disabled:cursor-not-allowed aria-disabled:opacity-60`;

/**
 * What a highlight offers: Change colour (the three colours), Edit note, Delete (at once, as a bookmark is deleted; AC-003-8 deletes so).
 * `busy` while a change of it is on its way.
 */
export function HighlightActions({
  item,
  controller,
  onEditNote,
  onDone,
}: {
  item: AnnotationItem;
  controller: AnnotationController;
  onEditNote: () => void;
  onDone?: () => void;
}) {
  const [mode, setMode] = useState<"menu" | "colour">("menu");
  const busy = item.status === "saving" || item.base === null;
  const current = colorOf(item);
  if (mode === "colour") {
    return (
      <div
        role="group"
        aria-label="Highlight colour"
        className="flex flex-wrap gap-2"
      >
        {ANNOTATION_COLORS.map((colour) => (
          <button
            key={colour}
            type="button"
            className={small}
            aria-pressed={colour === current}
            onClick={() => {
              controller.setColor(item.key, colour);
              setMode("menu");
              onDone?.();
            }}
          >
            <Swatch colour={colour} />
            {COLOUR_LABELS[colour]}
          </button>
        ))}
        <button type="button" className={small} onClick={() => setMode("menu")}>
          Back
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-2">
      <button
        type="button"
        className={small}
        aria-disabled={busy ? true : undefined}
        onClick={() => !busy && setMode("colour")}
      >
        Change colour
      </button>
      <button
        type="button"
        className={small}
        aria-disabled={busy ? true : undefined}
        onClick={() => !busy && onEditNote()}
      >
        Edit note
      </button>
      <button
        type="button"
        className={small}
        aria-disabled={busy ? true : undefined}
        onClick={() => {
          if (busy) return;
          controller.remove(item.key);
          onDone?.();
        }}
      >
        Delete
      </button>
    </div>
  );
}

/** The dialog an activated highlight (a click on it in the text) opens: its passage and note, and the actions. */
export function HighlightDialog({
  item,
  controller,
  onEditNote,
  onClose,
  returnTo,
}: {
  item: AnnotationItem;
  controller: AnnotationController;
  onEditNote: () => void;
  onClose: () => void;
  returnTo?: () => HTMLElement | null;
}) {
  const note = noteOf(item);
  return (
    <ModalDialog
      title="Highlight"
      role="dialog"
      onClose={onClose}
      returnTo={returnTo}
    >
      <blockquote dir="auto" className="flex gap-2 text-base break-words">
        <Swatch colour={colorOf(item)} />
        <span>{shownQuote(quoteOf(item))}</span>
      </blockquote>
      {note === "" ? null : (
        <p dir="auto" className="text-base break-words whitespace-pre-wrap">
          {note}
        </p>
      )}
      {item.status !== "attention" ? null : (
        <div role="status" className="flex flex-col gap-2">
          <p className="text-base font-semibold text-danger">
            Needs attention: {item.problem ?? "This change was not saved."}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={small} onClick={() => controller.retry(item.key)}>
              Retry
            </button>
            <button type="button" className={small} onClick={() => controller.discard(item.key)}>
              Discard
            </button>
          </div>
        </div>
      )}
      <HighlightActions
        item={item}
        controller={controller}
        onEditNote={onEditNote}
        onDone={onClose}
      />
      <div className="flex justify-end">
        <button
          type="button"
          className={buttonClass.secondary}
          onClick={onClose}
        >
          Close
        </button>
      </div>
    </ModalDialog>
  );
}
