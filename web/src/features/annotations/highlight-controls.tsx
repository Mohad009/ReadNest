'use client';
// What the readers add around the book for highlights (DES-0003, Behaviour 2, 3 and 9): the highlight bar while text is selected, the
// note editor, the dialog of an activated highlight, and the conflict and deleted dialogs of a note that two tabs changed. The reader
// gives it the current selection (a TextRange, from the TXT text or the EPUB frame) and how to clear it, and gets back `activate`
// (a drawn highlight was clicked), `editNote` (the Notes panel's Edit note) and the element to render after its main area.
import { useCallback, useState, type ReactNode } from 'react';
import type { AnnotationColor, TextRange } from '../../lib/contracts.ts';
import { mayBeCutAtLimit, PAGE_BREAK_NOTICE } from './anchoring.ts';
import { noteOf, rangeOf, type AnnotationItem } from './annotation-controller.ts';
import { HighlightActionBar, HighlightBar, HighlightDialog, HighlightNotice, NoteEditor, COLOUR_LABELS, quoteOf } from './highlight-ui.tsx';
import { ConflictDialog, DeletedDialog } from './record-dialogs.tsx';
import { tabId } from './tab.ts';
import type { Annotations } from './use-annotations.ts';

export type HighlightControls = {
  /** A drawn highlight was clicked (its record's id). */
  activate: (id: string) => void;
  editNote: (key: string) => void;
  /** Below 1024 px, after the Notes sheet closed on an entry: the bar at the bottom offers that highlight's actions (Behaviour 4). */
  showActions: (key: string) => void;
  /** Takes the actions bar away (a panel opens over it). */
  hideActions: () => void;
  /** The height (px) the reader leaves under the end of the text while the Needs attention bar shows, else 0, so that the bar never covers text. */
  room: number;
  element: ReactNode;
};

/** The dialog of the first highlight whose change needs a choice (Escape closes it with the change unsaved; the panel's Choose reopens it). */
function ProblemDialog({ annotations, item }: { annotations: Annotations; item: AnnotationItem }) {
  const { controller } = annotations;
  const op = item.op;
  const note = op?.type === 'update' ? op.note : undefined;
  const colour = op?.type === 'update' ? op.color : undefined;
  const mine = op?.type === 'delete' ? 'Delete this highlight.' : (note ?? (colour === undefined ? noteOf(item) : `Colour: ${COLOUR_LABELS[colour]}`));
  const back = (): HTMLElement | null => document.querySelector<HTMLElement>(`[data-annotation="${CSS.escape(item.key)}"] [data-action="resolve"], [data-annotation="${CSS.escape(item.key)}"] [data-action="go-to"]`);
  if (item.status === 'conflict' && item.current !== null) {
    const other = item.current;
    return (
      <ConflictDialog
        key={item.key}
        what={note === undefined ? 'highlight' : 'note'}
        other={{ text: note === undefined ? `Colour: ${COLOUR_LABELS[other.color]}` : other.note || '(no note)', at: other.updated_at, inThisTab: other.updated_in === tabId() }}
        mine={mine}
        onKeepMine={() => controller.keepMine(item.key)}
        onKeepTheirs={() => controller.keepTheirs(item.key)}
        onKeepBoth={note === undefined ? undefined : () => controller.keepBoth(item.key)}
        onClose={() => controller.defer(item.key)}
        returnTo={back}
      />
    );
  }
  return (
    <DeletedDialog
      key={item.key}
      what="highlight"
      text={mine}
      onDismiss={() => controller.dismiss(item.key)}
      onSaveAsNew={note === undefined || rangeOf(item) === null ? undefined : () => controller.saveAsNew(item.key)}
      onClose={() => controller.defer(item.key)}
      returnTo={back}
    />
  );
}

/**
 * `raised`: another note of the reader (the bookmark notice) is on screen at the bottom, so this stack stands above it rather than
 * over it: an Undo is never hidden behind another message.
 */
export function useHighlightControls({ annotations, selection, clearSelection, raised = false, pageBreak = false }: { annotations: Annotations; selection: TextRange | null; clearSelection: () => void; raised?: boolean; pageBreak?: boolean }): HighlightControls {
  const { state, controller } = annotations;
  const [editing, setEditing] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const [actions, setActions] = useState<string | null>(null);
  const hideActions = useCallback((): void => setActions(null), []);
  const [barHeight, setBarHeight] = useState(0);
  // The bar stands at bottom-12 (above the reader's footer), or above the bookmark notice (`raised`); the room is its height and that gap.
  const room = barHeight === 0 ? 0 : barHeight + (raised ? 80 : 8);

  // A new selection takes the bar's place: the highlight bar and the actions bar are never both on screen.
  const selecting = selection !== null;
  const [wasSelecting, setWasSelecting] = useState(false);
  if (selecting !== wasSelecting) {
    setWasSelecting(selecting);
    if (selecting) setActions(null);
  }

  const startEditing = useCallback(
    (key: string): void => {
      controller.beginEdit(key);
      setEditing(key);
    },
    [controller],
  );

  const save = useCallback(
    (color: AnnotationColor, withNote: boolean): void => {
      if (selection === null) return;
      clearSelection();
      void controller.create(selection, color).then((record) => {
        if (withNote && record !== null) startEditing(record.id);
      });
    },
    [controller, selection, clearSelection, startEditing],
  );

  const activate = useCallback(
    (id: string): void => {
      const item = controller.getState().items.find((entry) => entry.base?.id === id);
      if (item !== undefined) setActive(item.key);
    },
    [controller],
  );

  const editItem = state.items.find((item) => item.key === editing);
  const activeItem = state.items.find((item) => item.key === active);
  const actionsItem = selecting || editItem !== undefined ? undefined : state.items.find((item) => item.key === actions);
  const problem = state.items.find((item) => (item.status === 'conflict' || item.status === 'deleted') && !item.deferred);

  const element = (
    <>
      {/* One stack at the bottom of the reader: the note on a delete (Undo), the highlight bar, the actions of a chosen entry. */}
      <div className={`pointer-events-none fixed inset-x-0 z-40 flex flex-col items-center gap-2 px-2 ${raised ? 'bottom-[7.5rem]' : 'bottom-12'}`}>
        <HighlightNotice annotations={annotations} onShow={setActive} onHeight={setBarHeight} />
        {/* A selection across a page break offers no highlight and says why (R-0009/F2). */}
        <div role="status" aria-live="polite" className="flex max-w-full justify-center empty:hidden">
          {!pageBreak || selection !== null ? null : (
            <p className="pointer-events-auto max-w-full rounded-xl border border-control-border bg-surface px-4 py-2 text-base shadow-md">{PAGE_BREAK_NOTICE}</p>
          )}
        </div>
        {selection === null ? null : <HighlightBar limited={mayBeCutAtLimit(selection.range)} onColour={(colour) => save(colour, false)} onAddNote={() => save('yellow', true)} onCancel={clearSelection} />}
        {actionsItem === undefined ? null : (
          <HighlightActionBar
            key={actionsItem.key}
            item={actionsItem}
            controller={controller}
            onEditNote={() => {
              setActions(null);
              startEditing(actionsItem.key);
            }}
            onClose={hideActions}
          />
        )}
      </div>
      {editItem === undefined ? null : (
        <NoteEditor
          key={editItem.key}
          quote={quoteOf(editItem)}
          initial={noteOf(editItem)}
          onSave={(note) => {
            controller.setNote(editItem.key, note);
            setEditing(null);
          }}
          onCancel={() => {
            controller.endEdit(editItem.key);
            setEditing(null);
          }}
        />
      )}
      {activeItem === undefined || editItem !== undefined ? null : (
        <HighlightDialog
          key={activeItem.key}
          item={activeItem}
          controller={controller}
          onEditNote={() => {
            setActive(null);
            startEditing(activeItem.key);
          }}
          onClose={() => setActive(null)}
        />
      )}
      {problem === undefined || editItem !== undefined ? null : <ProblemDialog annotations={annotations} item={problem} />}
    </>
  );
  return { activate, editNote: startEditing, showActions: setActions, hideActions, room, element };
}
