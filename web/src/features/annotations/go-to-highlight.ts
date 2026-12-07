// What choosing an entry of the Notes panel does to the panel (DES-0003, Behaviour 2 and 4): below 1024 px the sheet covers the book, so
// an entry whose passage is shown closes it (as Go to of a bookmark does) and the reader offers that highlight's actions in the bar at
// the bottom; an entry whose passage is not found has nothing to show and stays in the sheet with its actions. From 1024 px the panel
// sits beside the text and stays. One rule for the TXT and the EPUB reader.

/** The media query of the narrow layout: DESIGN.md's sheet below 1024 px (the Bookmarks panel's Go to uses the same). */
export const NARROW_LAYOUT = '(max-width: 1023px)';

export type GoToOutcome = 'stay' | 'close-sheet';

export function goToOutcome(passageFound: boolean, narrow: boolean): GoToOutcome {
  return passageFound && narrow ? 'close-sheet' : 'stay';
}
