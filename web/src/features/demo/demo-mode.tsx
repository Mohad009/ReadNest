'use client';
// Demo mode in the browser (DES-0006, "Hosted demo"). The root layout learns it from the runtime with the page (T-0079) and puts
// `data-demo` on <html> (globals.css hides everything marked `data-write`); here it shows a slim banner and makes `useDemo()` true
// for the components that must not render a write action at all. The gate refuses every write anyway: this only keeps the page honest.
import { createContext, useContext, type ReactNode } from 'react';

export const DEMO_REPO_URL = 'https://github.com/Mohad009/ReadNest';

const DemoContext = createContext(false);

/** True in the read-only hosted demo; always false in the downloaded app. */
export const useDemo = (): boolean => useContext(DemoContext);

export function DemoProvider({ demo, children }: { demo: boolean; children: ReactNode }) {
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
