// The words the screens use for a failed request. The runtime's own messages are not shown: they are for API readers, and
// these say what to do next in the screen's context (DESIGN.md: a stopped runtime is not an internet outage; an expired
// session explains `npm run open`). None of them carries a path, a file name or book text.
import type { ApiFailure } from './client.ts';

export const RUNTIME_STOPPED_MESSAGE = "Readnest isn't running. Start it with npm start.";

export const SESSION_EXPIRED_MESSAGE =
  'Your Readnest session has ended. Open a terminal in the web folder and run npm run open to get a new link; nothing you read is lost, and anything unsaved stays in this tab.';

/** The hosted demo's words (T-0078): a demo visitor has no terminal and no launch link; reloading the page gives a new session. */
export const DEMO_SESSION_EXPIRED_MESSAGE = 'Your demo session has ended. Reload the page to keep reading.';

/**
 * The session-expired words for this page: the demo's when the page is the hosted demo (`data-demo` on <html>, set by the
 * root layout from the runtime, T-0079), the local app's otherwise, and always the local app's outside a browser.
 */
export function sessionExpiredMessage(): string {
  return typeof document !== 'undefined' && document.documentElement.dataset.demo === '1' ? DEMO_SESSION_EXPIRED_MESSAGE : SESSION_EXPIRED_MESSAGE;
}

const IMPORT_MESSAGES: Record<string, string> = {
  file_too_large: 'This file is larger than Readnest imports: EPUB and PDF up to 100 MiB, text (.txt) up to 32 MiB.',
  unsupported_format: 'Readnest imports EPUB, PDF and text (.txt) files.',
  not_utf8: 'This file is not UTF-8 text. Save it as UTF-8 and import it again.',
  binary_content: 'This file looks like a binary file, not plain text.',
  empty_file: 'This file has no text in it.',
  processing_timeout: 'Preparing this file took too long. Retry it, or discard it.',
  processing_failed: 'Readnest could not prepare this file. Retry it, or discard it.',
  disk_full: 'There is not enough free disk space for this file. Free some space and try again.',
  invalid_request: 'Readnest could not understand this import. Try importing it again.',
  drm_protected: 'This book is protected with DRM or encryption. Readnest reads DRM-free books only.',
  encrypted_pdf: 'This PDF is encrypted or needs a password, so Readnest cannot open it.',
  corrupt_pdf: 'This PDF is damaged and cannot be opened.',
  invalid_archive: 'This EPUB is damaged or not a valid EPUB, so it cannot be opened.',
  unsupported_layout: 'This is a fixed-layout EPUB. Readnest reads reflowable EPUBs for now.',
  archive_too_large: 'This EPUB unpacks to more than Readnest allows (10,000 files, 512 MiB in all, 64 MiB for one file).',
  not_cancelable: 'This import had already finished, so it could not be canceled.',
  not_retryable: 'This import can no longer be retried. Import the file again instead.',
};

/** Why an import (the request or the job behind it) failed, from the error code it reported. */
export function importFailureMessage(code: string | null): string {
  return (code !== null && IMPORT_MESSAGES[code]) || 'This import failed. Try importing the file again.';
}

/** A failed request of any screen, in a sentence. */
export function failureMessage(failure: ApiFailure, forImport = false): string {
  switch (failure.kind) {
    case 'runtime_stopped':
      return RUNTIME_STOPPED_MESSAGE;
    case 'session_expired':
      return sessionExpiredMessage();
    default:
      if (forImport) return importFailureMessage(failure.code);
      if (failure.code === 'not_found') return 'This book is not in your library.';
      if (failure.code === 'content_mismatch') return 'The stored copy of this book no longer matches what was imported, so it was not opened.';
      return `Readnest could not finish this request${failure.status > 0 ? ` (error ${failure.status})` : ''}.`;
  }
}
