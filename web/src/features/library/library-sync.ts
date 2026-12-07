// How the tabs hear of a change to a book (DES-0004, Interfaces): a `BroadcastChannel` named `readnest-library` on the app origin
// carries `{book_id, change: 'deleted' | 'updated'}` and nothing else. The tab that edits or deletes a book posts it; a library tab
// reloads its list when another tab posts one (a reader tab reacts as DES-0004 Behaviour 8 says, in T-0028). The tab that confirms a
// restore posts `{change: 'restored'}`, with no book (DES-0005, Interfaces): every book was replaced. A tab hears the other tabs only,
// never its own post. No React imports.

export const LIBRARY_CHANNEL = 'readnest-library';

export type LibraryChange = { book_id: string; change: 'deleted' | 'updated' } | { change: 'restored' };

export interface LibrarySync {
  /** Tells the other tabs that this tab edited or deleted a book, or replaced the library from a backup. */
  announce(change: LibraryChange): void;
  /** Calls `onChange` when another tab announces a change; returns the way to stop. */
  subscribe(onChange: (change: LibraryChange) => void): () => void;
}

/** A message from another tab is `{book_id, change}` with a known change, or `{change: 'restored'}`, and no other member; anything else is ignored. */
export function parseLibraryChange(data: unknown): LibraryChange | null {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const keys = Object.keys(data).sort();
  if (keys.length === 1 && keys[0] === 'change') return (data as { change?: unknown }).change === 'restored' ? { change: 'restored' } : null;
  if (keys.length !== 2 || keys[0] !== 'book_id' || keys[1] !== 'change') return null;
  const { book_id: bookId, change } = data as { book_id?: unknown; change?: unknown };
  if (typeof bookId !== 'string' || bookId === '') return null;
  return change === 'deleted' || change === 'updated' ? { book_id: bookId, change } : null;
}

export function createLibrarySync(): LibrarySync {
  let channel: BroadcastChannel | null = null;
  const open = (): BroadcastChannel | null => {
    if (channel === null && typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(LIBRARY_CHANNEL);
      } catch {
        channel = null;
      }
    }
    return channel;
  };
  return {
    announce(change) {
      try {
        open()?.postMessage(change.change === 'restored' ? { change: 'restored' } : { book_id: change.book_id, change: change.change });
      } catch {
        // A closed channel or a refused message: the other tabs read the library again when they next load it.
      }
    },
    subscribe(onChange) {
      const heard = open();
      const listener = (event: MessageEvent): void => {
        const change = parseLibraryChange(event.data);
        if (change !== null) onChange(change);
      };
      heard?.addEventListener('message', listener);
      return () => {
        heard?.removeEventListener('message', listener);
        heard?.close();
        if (channel === heard) channel = null;
      };
    },
  };
}
