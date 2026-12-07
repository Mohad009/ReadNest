import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { DemoProvider } from '../src/features/demo/demo-mode.tsx';
import '../src/styles/globals.css';

export const metadata: Metadata = {
  title: 'Readnest',
  description: 'A private ebook reader that runs on your own PC.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-background text-text"><DemoProvider>{children}</DemoProvider></body>
    </html>
  );
}
