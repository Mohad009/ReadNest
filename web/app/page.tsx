import { Suspense } from 'react';
import { LibraryPage } from '../src/features/library/library-page.tsx';

// The library reads its view and filters from the address (`useSearchParams`), which a statically built page needs a boundary for.
export default function HomePage() {
  return (
    <Suspense fallback={null}>
      <LibraryPage />
    </Suspense>
  );
}
