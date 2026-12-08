import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { DemoProvider } from '../src/features/demo/demo-mode.tsx';
import { DEMO_PAGE_HEADER } from '../src/lib/local/demo.ts';
import '../src/styles/globals.css';

export const metadata: Metadata = {
  title: 'Readnest',
  description: 'A private ebook reader that runs on your own PC.',
};

// Demo mode comes with the page (T-0079): the runtime marks app-host requests of the hosted demo with a header no client can
// set, so the page is drawn read-only from the first paint, the downloaded app asks nothing, and the frame page (content host)
// is never marked. Reading the header renders pages per request.
export default async function RootLayout({ children }: { children: ReactNode }) {
  const demo = (await headers()).get(DEMO_PAGE_HEADER) === '1';
  return (
    <html lang="en" data-demo={demo ? '1' : undefined}>
      <body className="min-h-screen bg-background text-text"><DemoProvider demo={demo}>{children}</DemoProvider></body>
    </html>
  );
}
