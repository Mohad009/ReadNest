import { BookDetailsPage } from '../../../../src/features/library/book-details-page.tsx';

// The details of one book (DES-0004, Behaviour 6): a view of its own, so that the reader can reach it and come back. The ID is only
// passed on to the API, which parses it as a UUID before it reaches anything else.
export default async function BookDetailsRoute({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <BookDetailsPage key={id} bookId={id} />;
}
