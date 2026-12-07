// Which content document the reader's selection is in, so that the app is told when it is gone (DES-0003, Behaviour 2; T-0018's
// review). The app shows the highlight bar for the last selection the frame reported. A document a selection is in can leave the
// screen without saying so: Readium removes a chapter's frame when the reader jumps more than a few chapters away (FramePoolManager,
// UPPER_BOUNDARY), and the `selectionchange` that its hiding raises is lost with the frame, since the report waits a moment
// (SELECTION_DELAY_MS) in a timer of that frame's own window. Without this the bar stayed and saved a highlight for a chapter the
// reader no longer saw. No DOM here: documents are only compared.
import type { FrameSelection } from '../../../lib/contracts.ts';

export interface SelectionTracker {
  /** A selection read in `doc`, or null when there is none (the report is sent only when it differs from the last). */
  report(selection: FrameSelection | null, doc: object | null): void;
  /** The documents on screen now: a selection in one that is not among them is told to be gone. */
  keepLive(live: readonly object[]): void;
  /** The selection was cleared by the app: the next one is new, whatever it is. */
  cleared(): void;
}

export function createSelectionTracker(send: (selection: FrameSelection | null) => void): SelectionTracker {
  let last = 'null';
  let from: object | null = null;
  const report = (selection: FrameSelection | null, doc: object | null): void => {
    const key = JSON.stringify(selection);
    from = selection === null ? null : doc;
    if (key === last) return;
    last = key;
    send(selection);
  };
  return {
    report,
    keepLive(live) {
      if (from !== null && !live.includes(from)) report(null, null);
    },
    cleared() {
      last = 'null';
      from = null;
    },
  };
}
