'use client';
// Demo mode in the browser (DES-0006, "Hosted demo"). The runtime answers GET /api/demo; when it says demo, the page gets
// `data-demo` on <html> (globals.css hides everything marked `data-write`), a slim banner, and `useDemo()` is true for the
// components that must not render a write action at all. The gate refuses every write anyway: this only keeps the page honest.
import { asksRuntime } from './demo-paths.ts';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

export const DEMO_REPO_URL = 'https://github.com/Mohad009/ReadNest';

const DemoContext = createContext(false);

/** True in the read-only hosted demo. False until the runtime has said so, and always false in the downloaded app. */
export const useDemo = (): boolean => useContext(DemoContext);

export function DemoProvider({ children }: { children: ReactNode }) {
  const [demo, setDemo] = useState(false);
  useEffect(() => {
    if (!asksRuntime(window.location.pathname)) return undefined;
    let live = true;
    fetch('/api/demo', { credentials: 'same-origin', cache: 'no-store' })
      .then((response) => (response.ok ? (response.json() as Promise<{ data?: { demo?: unknown } }>) : null))
      .then((body) => {
        if (live && body?.data?.demo === true) {
          document.documentElement.dataset.demo = '1';
          setDemo(true);
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return (
    <DemoContext.Provider value={demo}>
      {demo ? (
        <p role="note" data-testid="demo-banner" className="bg-surface-muted px-4 py-1.5 text-center text-sm text-text">
          Demo: read-only.{' '}
          <a href={DEMO_REPO_URL} className="font-semibold text-accent underline" rel="noopener noreferrer">
            Download ReadNest
          </a>{' '}
          to use your own books.
        </p>
      ) : null}
      {children}
    </DemoContext.Provider>
  );
}
