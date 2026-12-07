// How the search field follows the address (DES-0004, Behaviour 3; R-0016/1). The field follows the typing at once and the address
// follows the field 250 ms after the typing stops, so the address is always a little behind the field. The field takes a value from
// the address only when the address CHANGES to a value the field did not itself commit; an address value the page has already seen
// (the old one, rendered again while the new one is on its way) never writes to the field, so a keystroke typed between the commit
// and the address catching up is not lost.

export interface SearchSync {
  /** The address's search text as of the last render that saw a change. */
  readonly address: string;
  /** What the field has committed to the address and the address has not shown yet, oldest first. */
  readonly pending: readonly string[];
}

export interface SearchFollow {
  readonly state: SearchSync;
  /** The text the field must take, or null when it keeps what it holds. */
  readonly field: string | null;
}

export function startSearchSync(address: string): SearchSync {
  return { address, pending: [] };
}

/** The field has committed `value` to the address (the timer, or Clear filters). A value the address already holds changes nothing. */
export function committed(sync: SearchSync, value: string): SearchSync {
  if (value === sync.address || sync.pending.includes(value)) return sync;
  return { address: sync.address, pending: [...sync.pending, value] };
}

/**
 * A render with the address's search text. The same text as before is no change (whatever the field holds). A text the field
 * committed is the field's own value arriving: the field keeps what it holds, which may be newer. Any other text came from outside
 * (Back, a view, a link): the field takes it and what was pending is dropped.
 */
export function followAddress(sync: SearchSync, address: string): SearchFollow {
  if (address === sync.address) return { state: sync, field: null };
  const at = sync.pending.indexOf(address);
  if (at >= 0) return { state: { address, pending: sync.pending.slice(at + 1) }, field: null };
  return { state: { address, pending: [] }, field: address };
}

/**
 * A view link was followed (T-0062): the view opens with no search, so the page empties the field, and what the field committed is
 * forgotten. A commit the page has not shown yet may never be shown: clicked just after the delayed search is written to the address,
 * the router applies that search and the view in one render, so the address goes from "" to the view's "" and, compared with the
 * last address seen, nothing changed. Kept as pending, that commit would also stop a later address with its text (Back) from
 * reaching the field. Forgotten, an address the page has not seen is news again, and the field follows it.
 */
export function followedViewLink(sync: SearchSync): SearchSync {
  return sync.pending.length === 0 ? sync : { address: sync.address, pending: [] };
}
