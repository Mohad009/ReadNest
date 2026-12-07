// The words of the collection dialogs (DES-0004, Behaviour 5; Interfaces): what a name may be and what a refused change says. Pure.
import { COLLECTION_NAME_MAX, COLLECTIONS_MAX } from '../../lib/contracts.ts';
import type { ApiFailure } from '../api/client.ts';
import { failureMessage } from '../api/messages.ts';

/** What a refused collection change says, and whether it is one the reader can only repeat (no answer: Needs attention). */
export function collectionFailure(failure: ApiFailure): { message: string; retry: boolean } {
  if (failure.kind === 'runtime_stopped') return { message: failureMessage(failure), retry: true };
  if (failure.code === 'name_taken') return { message: 'You already have a collection with that name. Choose another.', retry: false };
  if (failure.code === 'limit_reached') return { message: `You can have up to ${COLLECTIONS_MAX} collections. Delete one to make another.`, retry: false };
  if (failure.code === 'invalid_text') return { message: 'A name cannot have line breaks or other control characters.', retry: false };
  if (failure.status >= 500) return { message: 'Readnest could not save this. Try again.', retry: true };
  return { message: failureMessage(failure), retry: false };
}

/** The checked name, or the sentence that says what is wrong with it. */
export function checkCollectionName(input: string): { name: string } | { problem: string } {
  const name = input.trim();
  if (name === '') return { problem: 'Enter a name for the collection.' };
  if ([...name].length > COLLECTION_NAME_MAX) return { problem: `A name can have up to ${COLLECTION_NAME_MAX} characters.` };
  return { name };
}
