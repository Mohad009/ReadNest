import { ReaderPage } from '../../../src/features/reader/reader-page.tsx';

// The reader for one book. The ID is only passed on to the API, which parses it as a UUID before it reaches anything else.
export default async function BookPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ReaderPage key={id} bookId={id} />;
}
