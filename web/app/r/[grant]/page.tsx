import type { Metadata } from 'next';
import { FrameApp } from '../../../src/features/reader/frame/frame-app.tsx';
import { services } from '../../../src/lib/local/services.ts';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Readnest reader frame', robots: { index: false, follow: false } };

// The reader frame (DES-0002, rule 8): a page of this build, served only on the content origin at /r/<grant>/ (the runtime's
// gate checks the grant and hands Next.js this route; it is never served on the app host). The page takes nothing from the
// route: its script reads the grant from its own URL and loads the book through it, and makes no request to Next.js (F1).
// In the hosted demo the app is not at http://127.0.0.1:<port>, so the runtime gives the page the app origin (T-0070); outside
// the demo it gives nothing and the frame keeps its fixed local origins.
export default function FramePage() {
  return <FrameApp appOrigin={services()?.demo?.appOrigin ?? null} />;
}
