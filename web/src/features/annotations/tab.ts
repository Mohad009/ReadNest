// This tab's identity for bookmarks and notes (DES-0003, Interfaces): a `tab_id` made once per tab and kept in `sessionStorage`.
// It tells "this tab" from "another tab" in a conflict; it is not a credential. No React imports: the controller and its tests use it.

const KEY = 'readnest:tab-id';
const TAB_ID = /^[A-Za-z0-9_-]{8,64}$/;

let remembered: string | null = null;

function storage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** The tab's ID: the stored one when it is well formed, else a new one (kept in memory too, for a tab without storage). */
export function tabId(): string {
  if (remembered !== null) return remembered;
  const store = storage();
  try {
    const stored = store?.getItem(KEY) ?? null;
    if (stored !== null && TAB_ID.test(stored)) return (remembered = stored);
  } catch {
    // Storage refused: the ID lives in memory for this page.
  }
  const made = crypto.randomUUID();
  remembered = made;
  try {
    store?.setItem(KEY, made);
  } catch {
    // Storage full or refused.
  }
  return made;
}
