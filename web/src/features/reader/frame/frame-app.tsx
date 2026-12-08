'use client';
// The reader frame's own script (DES-0002, rules 7 and 8): it runs on the content origin, takes its grant from its own URL and
// nothing else, opens the book with the format's adapter when the app says `open` (EPUB) or `open-pdf` (PDF), and reports back
// by typed messages. It
// accepts messages only from `window.parent` on the app origin and posts only to that origin. It makes no request to Next.js
// (no router, no links, no server actions: T-0011's review, F1); its only requests are the book's files under its grant.
import { useEffect, useRef } from 'react';
import type { AppToFrameMessage, FrameToAppMessage } from '../../../lib/contracts.ts';
import { createEpubAdapter } from '../adapters/epub.ts';
import { createPdfAdapter, type PdfReaderAdapter } from '../adapters/pdf.ts';
import { AdapterFailure, type ReaderAdapter } from '../adapters/types.ts';
import { appOrigin, isFromPeer, readAppMessage } from '../frame-protocol.ts';
import './frame.css';

/** The grant in a frame URL `/r/<grant>/` (or `/r/<grant>`): 43 base64url characters, null for anything else. */
export function grantFromPath(pathname: string): string | null {
  const match = /^\/r\/([A-Za-z0-9_-]{43})\/?$/.exec(pathname);
  return match === null ? null : match[1];
}

/** `appOrigin` is given only by the hosted demo (T-0070), where the app is not at `http://127.0.0.1:<port>`; it comes from the runtime. */
export function FrameApp({ appOrigin: givenAppOrigin = null }: { appOrigin?: string | null } = {}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    const grant = grantFromPath(window.location.pathname);
    if (container === null || grant === null || window.parent === window) return undefined;
    const parent = window.parent;
    const parentOrigin = givenAppOrigin ?? appOrigin(window.location.port);
    const baseUrl = `${window.location.origin}/r/${grant}/`;
    const post = (message: FrameToAppMessage): void => parent.postMessage(message, parentOrigin);

    let adapter: ReaderAdapter | null = null;
    let pdf: PdfReaderAdapter | null = null;
    let closed = false;
    let reportedGone = false;
    // One message at a time, in order: an appearance change waits for the book to be open.
    let queue: Promise<void> = Promise.resolve();

    /** Reports a failure once; nothing more is reported after the grant was reported gone or a failure was posted. */
    const fail = (error: unknown): void => {
      if (!reportedGone) post({ type: 'failed', reason: error instanceof AdapterFailure ? error.reason : 'failed' });
      reportedGone = true;
    };

    const handle = async (message: AppToFrameMessage): Promise<void> => {
      if (closed) return;
      if (message.type === 'open-pdf') {
        if (adapter !== null || pdf !== null) return;
        const opened = createPdfAdapter({ container, baseUrl, events: {
            position: (position, moved) => post({ type: 'pdf-position', position, moved }),
            searchProgress: (progress) => post({ type: 'search-progress', ...progress }),
            searchDone: (done) => post({ type: 'search-done', ...done }),
          },
        });
        pdf = opened;
        try {
          const result = await opened.open(message.start);
          post({ type: 'opened', contents: result.contents, book_direction: 'ltr' });
        } catch (error) {
          fail(error);
        }
        return;
      }
      if (pdf !== null) {
        try {
          switch (message.type) {
            case 'go-contents':
              return await pdf.navigate({ kind: 'contents', id: message.id });
            case 'go-page':
              return await pdf.navigate({ kind: 'page', page: message.page });
            case 'go-place':
              return await pdf.navigate({ kind: 'place', page: message.place.page, offset_y: message.place.offset_y });
            case 'zoom':
              return await pdf.zoom(message.action);
            case 'search':
              return pdf.search(message.id, message.query);
            case 'search-cancel':
              return pdf.cancelSearch(message.id);
            case 'search-mark':
              // Not awaited: a mark waits for its page to draw, and must not hold up a cancel or the next search behind it.
              void pdf.markSearch(message.id, message.index).catch(() => undefined);
              return;
          }
        } catch (error) {
          fail(error);
        }
        return;
      }
      if (message.type === 'open') {
        if (adapter !== null) return;
        const opened = createEpubAdapter({
          container,
          baseUrl,
          events: {
            position: (position, moved) => post({ type: 'position', position, moved }),
            externalLink: (url) => post({ type: 'external-link', url }),
            footnote: (text) => post({ type: 'footnote', text }),
            internalLink: (from) => post({ type: 'internal-link', from }),
            selection: (selection) => post({ type: 'selection', selection }),
            highlightActivated: (id) => post({ type: 'highlight-activated', id }),
            decorationsStatus: (unresolved) => post({ type: 'decorations-status', unresolved }),
            searchProgress: (progress) => post({ type: 'search-progress', ...progress }),
            searchDone: (done) => post({ type: 'search-done', ...done }),
            unavailable: () => {
              if (reportedGone) return;
              reportedGone = true;
              post({ type: 'failed', reason: 'unavailable' });
            },
          },
        });
        adapter = opened;
        try {
          const result = await opened.open({ start: message.start, appearance: message.appearance, direction: message.direction });
          post({ type: 'opened', contents: result.contents, book_direction: result.bookDirection });
        } catch (error) {
          fail(error);
        }
        return;
      }
      if (adapter === null) return;
      // A step that fails (the navigator built again for a direction does not load, say) leaves the frame with nothing to show,
      // so it is reported as a failure rather than dropped (DES-0002, Failure; T-0012's review, finding 1).
      try {
        switch (message.type) {
          case 'go-contents':
            return await adapter.navigate({ kind: 'contents', id: message.id });
          case 'go-chapter':
            return await adapter.navigate({ kind: 'chapter', step: message.step });
          case 'go-start':
            return await adapter.navigate({ kind: 'place', href: message.start.href, progression: message.start.progression });
          case 'appearance':
            return await adapter.applyPreferences(message.appearance);
          case 'direction':
            return await adapter.setDirection(message.direction);
          case 'decorations':
            return adapter.setHighlights(message.highlights);
          case 'go-range':
            return await adapter.showRange(message.target);
          case 'clear-selection':
            return adapter.clearSelection();
          case 'restore-focus':
            return adapter.restoreFocus();
          case 'search':
            return adapter.search(message.id, message.query);
          case 'search-cancel':
            return adapter.cancelSearch(message.id);
          case 'search-mark':
            // Not awaited: a mark waits for its chapter to load, and must not hold up a cancel or the next search behind it.
            void adapter.markSearch(message.id, message.index).catch(() => undefined);
            return;
        }
      } catch (error) {
        fail(error);
      }
    };

    // Readium's navigator listens for every message on this window and warns "Ignoring …" about any that is not its own (T-0049).
    // The app's messages are therefore taken first (capture, which runs before Readium's listener on the window) and go no further.
    // Messages from Readium's own frames do not come from the parent and pass through.
    const onMessage = (event: MessageEvent): void => {
      if (!isFromPeer(event, parentOrigin, parent)) return;
      event.stopImmediatePropagation();
      const message = readAppMessage(event.data);
      if (message === null) return;
      queue = queue.then(() => handle(message)).catch(() => undefined);
    };

    window.addEventListener('message', onMessage, { capture: true });
    post({ type: 'frame-ready' });
    return () => {
      closed = true;
      window.removeEventListener('message', onMessage, { capture: true });
      void adapter?.dispose();
      void pdf?.dispose();
    };
  }, [givenAppOrigin]);

  return (
    <main className="fixed inset-0 overflow-hidden">
      <div ref={containerRef} className="relative h-full w-full" />
    </main>
  );
}
