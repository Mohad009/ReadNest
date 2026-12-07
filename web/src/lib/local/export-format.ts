// What a download and a note export are made of (DES-0005, Behaviour 1 and 2; Business rules; Interfaces: the safe file name,
// GET /api/books/:id/download and GET /api/books/:id/notes-export). Pure: no database, no files, so web/test/ runs all of it.
//
// A file name is the book's source file name, or for a note export its shown title, made safe for Windows. A note export holds the
// book's live highlights in reading order; in Markdown what CommonMark or GFM could read as syntax is escaped with a backslash
// (escapeMarkdown), so in a CommonMark or GFM renderer a title, a quote or a note shows as written and nothing in it becomes a link,
// an image or HTML (DATA-04: an export makes no remote request). GitHub's site adds links, mentions, emoji and math after rendering and ignores backslashes for those, so the file
// does not promise that on GitHub (T-0061).
import type { AnnotationColor, BookFormat, TextQuote, TextRange } from '../contracts.ts';

/** The longest file name offered, extension included (DES-0005, Interfaces). */
export const SAFE_NAME_MAX = 150;

/** Windows device names, which are refused as a file name whatever extension follows them. */
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** Control characters (C0, DEL, C1) and the characters a Windows file name cannot hold. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/g;

const trimEnd = (name: string): string => name.replace(/[. ]+$/u, '');

/**
 * The file name a download is offered under: `name` in NFC with control characters and `<>:"/\|?*` replaced by `_`, trailing dots and
 * spaces removed, a device name (`CON`, `NUL`, `COM1`…) prefixed with `_`, `extension` added when the name does not already end with
 * it, and at most 150 characters with the extension kept. A name with nothing left is `book<extension>`.
 */
export function safeFileName(name: string, extension: string): string {
  const cleaned = trimEnd(name.toWellFormed().normalize('NFC').replace(UNSAFE, '_'));
  const hasExtension = cleaned.toLowerCase().endsWith(extension.toLowerCase());
  let stem = hasExtension ? cleaned.slice(0, cleaned.length - extension.length) : cleaned;
  const ending = hasExtension ? cleaned.slice(cleaned.length - extension.length) : extension;
  const room = SAFE_NAME_MAX - Array.from(ending).length;
  const characters = Array.from(stem);
  if (characters.length > room) stem = characters.slice(0, room).join('');
  stem = trimEnd(stem);
  if (stem === '') return `book${extension}`;
  // Windows treats `CON.txt` and `con .notes.md` as the device too: what counts is the part before the first dot, without trailing spaces.
  if (RESERVED.test(stem.split('.')[0].trimEnd())) stem = `_${stem}`;
  return `${stem}${ending}`;
}

/** The plain-ASCII name for browsers that ignore `filename*`: every character outside printable ASCII becomes `_`. */
export function asciiFallback(name: string): string {
  return name.replace(/[^ -~]/gu, '_');
}

/** RFC 8187 `ext-value` of a name: UTF-8, percent-encoded, with every character outside `attr-char` encoded. */
function extValue(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** `Content-Disposition: attachment` for a name `safeFileName` made (it holds no `"` or `\`, so it needs no quoting). */
export function attachmentDisposition(safeName: string): string {
  return `attachment; filename="${asciiFallback(safeName)}"; filename*=UTF-8''${extValue(safeName)}`;
}

/** The type a downloaded original is sent with. TXT has no charset: its bytes are as imported, whatever they are. */
export const ORIGINAL_TYPES: Record<BookFormat, string> = { txt: 'text/plain', epub: 'application/epub+zip', pdf: 'application/pdf' };

export const NOTES_FORMATS = ['markdown', 'json'] as const;
export type NotesFormat = (typeof NOTES_FORMATS)[number];

export const NOTES_TYPES: Record<NotesFormat, { type: string; extension: string }> = {
  markdown: { type: 'text/markdown; charset=utf-8', extension: '.md' },
  json: { type: 'application/json; charset=utf-8', extension: '.json' },
};

/** The book a note export is of: its shown title and author, format and content version (the original's SHA-256). */
export type ExportBook = { title: string; author: string | null; format: BookFormat; content_version: string };

/** One highlight in an export: `location` is the reader's label for its place (a chapter title for EPUB, a percentage for TXT). */
export type ExportHighlight = {
  location: string;
  locator: TextRange;
  quote: TextQuote;
  color: AnnotationColor;
  note: string;
  created_at: string;
  updated_at: string;
};

/** The JSON note export, version 1 (DES-0005, Interfaces). */
export type NotesExportV1 = {
  format: 'readnest-notes';
  version: 1;
  exported_at: string;
  book: ExportBook;
  highlights: ExportHighlight[];
};

export function notesJson(book: ExportBook, highlights: readonly ExportHighlight[], exportedAt: string): string {
  const body: NotesExportV1 = { format: 'readnest-notes', version: 1, exported_at: exportedAt, book, highlights: [...highlights] };
  return `${JSON.stringify(body, null, 2)}\n`;
}

/**
 * Text as Markdown that shows exactly as written in a CommonMark or GFM renderer, escaping only what they could read as syntax (T-0052;
 * T-0039 escaped every ASCII punctuation character, so ordinary text read "one\: the light\."):
 * - anywhere: `\` `` ` `` `*` `_` `[` `]` `<` `>` `&` `|` `~` `!` (escapes, code, emphasis, links, images, HTML, entities, tables,
 *   strikethrough, fences);
 * - `#` at the start of a line or after a space or tab (a heading, a heading's closing `#`s);
 * - `-` `+` `=` at the start of a line (lists, thematic breaks, setext underlines), and the `.` or `)` of "1." or "1)" there
 *   (ordered lists);
 * - the bare links of GFM's autolink extension: the `:` of `://`, the `.` of every `www.` (even after a letter, digit or `_`: GFM
 *   links "_www.x.org" too, so no word boundary is asked for), and every `@` (email addresses);
 * - spaces and tabs at the start of a line become character references, so indentation never starts a code block.
 * An escaped character is never syntax there, and shows as the character itself. Not a promise for GitHub's site, which adds links,
 * mentions, emoji and math after rendering and ignores these backslashes for them (T-0061); math and `:shortcode:` are not CommonMark
 * or GFM syntax, so `$` and `:` are left as written (T-0060).
 */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/[\\`*_[\]<>&|~!@]/g, (c) => `\\${c}`)
    .replace(/(^|[ \t])#/gm, '$1\\#')
    .replace(/^[-+=]/gm, (c) => `\\${c}`)
    .replace(/^(\d{1,9})([.)])(?=[ \t]|$)/gm, '$1\\$2')
    .replace(/:(?=\/\/)/g, '\\:')
    .replace(/(www)\./gi, '$1\\.')
    .replace(/^[ \t]+/gm, (lead) => lead.replace(/ /g, '&#32;').replace(/\t/g, '&#9;'));
}

/**
 * Lines of plain text as Markdown lines: each escaped; a line followed by another non-empty line ends in a hard break (`\`), so the
 * line breaks a note was written with are kept; an empty line stays one, a paragraph break.
 */
function markdownLines(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  return lines.map((line, index) => {
    const escaped = escapeMarkdown(line);
    const next = lines[index + 1];
    return escaped !== '' && next !== undefined && next.trim() !== '' ? `${escaped}\\` : escaped;
  });
}

const COLOR_NAMES: Record<AnnotationColor, string> = { yellow: 'Yellow', green: 'Green', blue: 'Blue' };

/** A date as the export shows it, in the PC's time zone: `5 December 2026`. */
export function shownDate(iso: string, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone }).format(new Date(iso));
}

/**
 * The Markdown note export: `# {title}`, `by {author}` when there is one, `Exported from Readnest on {date}`, then per highlight a
 * `## {location}` heading, the quote as a block quote, the note, and its colour and dates. A book with none says so.
 */
export function notesMarkdown(book: ExportBook, highlights: readonly ExportHighlight[], exportedAt: string, timeZone?: string): string {
  const out: string[] = [`# ${escapeMarkdown(book.title)}`, ''];
  if (book.author !== null && book.author !== '') out.push(`by ${escapeMarkdown(book.author)}`, '');
  out.push(`Exported from Readnest on ${shownDate(exportedAt, timeZone)}`, '');
  if (highlights.length === 0) out.push('No highlights or notes.', '');
  for (const highlight of highlights) {
    out.push(`## ${escapeMarkdown(highlight.location)}`, '');
    out.push(...markdownLines(highlight.quote.exact).map((line) => (line === '' ? '>' : `> ${line}`)), '');
    if (highlight.note.trim() !== '') out.push(...markdownLines(highlight.note), '');
    const edited = highlight.updated_at === highlight.created_at ? '' : ` · edited ${shownDate(highlight.updated_at, timeZone)}`;
    out.push(`${COLOR_NAMES[highlight.color]} · Highlighted ${shownDate(highlight.created_at, timeZone)}${edited}`, '');
  }
  return out.join('\n');
}
