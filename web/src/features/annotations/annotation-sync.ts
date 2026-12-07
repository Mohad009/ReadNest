// How the tabs of one book hear of each other's bookmark and note changes (DES-0003, Behaviour 9): a `BroadcastChannel` named
// `readnest-annotations` on the app origin carries `{book_id}` and nothing else; a tab also reloads when it becomes visible again.
// A tab hears the other tabs only, never its own announcement. No React imports; T-0018's notes use the same module.

export const ANNOTATION_CHANNEL = 'readnest-annotations';

export interface AnnotationSync {
  /** Tells the other tabs of the book that this tab saved a change. */
  announce(): void;
  /** Calls `onStale` when another tab of the book saved a change or this tab becomes visible; returns the way to stop. */
  subscribe(onStale: () => void): () => void;
}

/** A message from another tab is `{book_id}` for this book and has no other member. */
export function isAnnouncementFor(bookId: string, data: unknown): boolean {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  const keys = Object.keys(data);
  return keys.length === 1 && keys[0] === 'book_id' && (data as { book_id?: unknown }).book_id === bookId;
}

export function createAnnotationSync(bookId: string): AnnotationSync {
  let channel: BroadcastChannel | null = null;
  const open = (): BroadcastChannel | null => {
    if (channel === null && typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel(ANNOTATION_CHANNEL);
      } catch {
        channel = null;
      }
    }
    return channel;
  };
  return {
    announce() {
      try {
        open()?.postMessage({ book_id: bookId });
      } catch {
        // A closed channel or a refused message: the other tabs reload when they next become visible.
      }
    },
    subscribe(onStale) {
      const listener = (event: MessageEvent): void => {
        if (isAnnouncementFor(bookId, event.data)) onStale();
      };
      const visible = (): void => {
        if (document.visibilityState === 'visible') onStale();
      };
      const heard = open();
      heard?.addEventListener('message', listener);
      document.addEventListener('visibilitychange', visible);
      return () => {
        heard?.removeEventListener('message', listener);
        document.removeEventListener('visibilitychange', visible);
        heard?.close();
        if (channel === heard) channel = null;
      };
    },
  };
}
