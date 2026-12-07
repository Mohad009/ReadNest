// The data folder and every storage path (DES-0001, "Data folder"; SECURITY.md, "Local runtime boundary"; D-025).
//
// The data root must be a plain absolute local folder. It is refused when it is a UNC or device path, carries an
// alternate data stream, contains a traversal segment, or when it or any existing folder above it is a symbolic
// link or junction. Storage paths below the root are built only from internal IDs and re-checked to stay inside.
import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const FIX = 'Set READNEST_DATA_DIR to a plain folder on a local drive, for example C:\\Users\\you\\Readnest.';

/** A refused data folder. The message is one line: the reason and the fix. */
export class DataFolderError extends Error {
  constructor(reason: string, fix: string = FIX) {
    super(`${reason}. ${fix}`);
    this.name = 'DataFolderError';
  }
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WINDOWS_FORBIDDEN_CHARACTER = /[<>"|?*]/;

const shown = (raw: string): string => raw.replace(/[\u0000-\u001f\u007f]/g, '?');

/**
 * The string rules for a data root, with no file system access. Returns the normalised path or throws a
 * DataFolderError. `platform` selects the rule set so both can be tested anywhere; Windows is the supported one.
 */
export function checkDataPathString(raw: string, platform: NodeJS.Platform = process.platform): string {
  if (typeof raw !== 'string' || raw.length === 0) throw new DataFolderError('The data folder path is empty');
  if (CONTROL_CHARACTERS.test(raw)) throw new DataFolderError('The data folder path contains control characters');
  const text = shown(raw);

  if (platform !== 'win32') {
    if (!path.posix.isAbsolute(raw)) throw new DataFolderError(`The data folder "${text}" is not an absolute path`);
    const parts = raw.split('/').filter(Boolean);
    if (parts.some((part) => part === '.' || part === '..')) {
      throw new DataFolderError(`The data folder "${text}" contains a "." or ".." segment`);
    }
    return path.posix.normalize(raw);
  }

  if (/^[\\/]{2}/.test(raw)) {
    throw new DataFolderError(`The data folder "${text}" is a network (UNC) or device path`);
  }
  if (!/^[A-Za-z]:[\\/]/.test(raw)) {
    throw new DataFolderError(`The data folder "${text}" is not an absolute path on a local drive`);
  }
  const rest = raw.slice(2);
  if (rest.includes(':')) {
    throw new DataFolderError(`The data folder "${text}" contains ":" (an alternate data stream)`);
  }
  if (WINDOWS_FORBIDDEN_CHARACTER.test(rest)) {
    throw new DataFolderError(`The data folder "${text}" contains a character Windows does not allow in names`);
  }
  const segments = rest.split(/[\\/]+/).filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new DataFolderError(`The data folder "${text}" contains a "." or ".." segment`);
    }
    if (/[. ]$/.test(segment)) {
      throw new DataFolderError(`The data folder "${text}" has a folder name ending in a dot or a space`);
    }
    if (RESERVED_DEVICE_NAME.test(segment)) {
      throw new DataFolderError(`The data folder "${text}" uses the reserved device name "${segment}"`);
    }
  }
  return [`${raw[0]!.toUpperCase()}:`, ...segments].join('\\') + (segments.length === 0 ? '\\' : '');
}

/** The folders from the root of the drive down to `normalised`, each as a full path. */
function chain(normalised: string): string[] {
  const parsed = path.parse(normalised);
  const parts = normalised.slice(parsed.root.length).split(path.sep).filter(Boolean);
  const folders = [parsed.root];
  let current = parsed.root;
  for (const part of parts) {
    current = path.join(current, part);
    folders.push(current);
  }
  return folders;
}

/**
 * lstat on every folder from the drive root down: a symbolic link or junction (Node reports both as links) or a
 * file is refused. Folders that do not exist yet end the walk. With `mustExist`, the root itself has to exist.
 */
export function assertNoLinks(normalised: string, { mustExist = false } = {}): void {
  for (const folder of chain(normalised)) {
    let stat;
    try {
      stat = lstatSync(folder);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (mustExist && folder === normalised) throw new DataFolderError('The data folder could not be created');
        return;
      }
      throw new DataFolderError(`The data folder "${shown(folder)}" cannot be inspected (${code ?? 'unknown error'})`);
    }
    if (stat.isSymbolicLink()) {
      throw new DataFolderError(`The data folder "${shown(normalised)}" is, or is below, a symbolic link or junction ("${shown(folder)}")`);
    }
    if (!stat.isDirectory()) {
      throw new DataFolderError(`"${shown(folder)}" in the data folder path is a file, not a folder`);
    }
  }
}

/** The data folder from the environment: READNEST_DATA_DIR, else %LOCALAPPDATA%\Readnest. Not checked yet. */
export function resolveDataRoot(env: Readonly<Record<string, string | undefined>>): string {
  const configured = env.READNEST_DATA_DIR;
  if (typeof configured === 'string' && configured.length > 0) return configured;
  const local = env.LOCALAPPDATA;
  if (typeof local === 'string' && local.length > 0) return `${local.replace(/[\\/]+$/, '')}\\Readnest`;
  throw new DataFolderError('There is no default data folder because LOCALAPPDATA is not set');
}

/** Checks a data root without touching the disk beyond lstat. Used by `npm run open`, which must not create folders. */
export function inspectDataRoot(raw: string): string {
  const normalised = checkDataPathString(raw);
  assertNoLinks(normalised);
  return normalised;
}

/** Checks a data root, creates it when missing, and checks it again once every folder exists. Returns the normalised root. */
export function prepareDataRoot(raw: string): string {
  const normalised = inspectDataRoot(raw);
  try {
    mkdirSync(normalised, { recursive: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new DataFolderError(`The data folder could not be created (${code})`);
  }
  assertNoLinks(normalised, { mustExist: true });
  return normalised;
}

const STORAGE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

/**
 * A path below the data root built from internal names only (UUIDs, fixed folder and file names). Every segment
 * must be a plain name; the result is re-checked to stay inside the root. No client-supplied value may be passed here.
 */
export function storagePath(root: string, ...segments: string[]): string {
  for (const segment of segments) {
    if (!STORAGE_SEGMENT.test(segment) || /[. ]$/.test(segment)) {
      throw new DataFolderError('A storage name is not a plain internal name', 'This is a bug in Readnest.');
    }
  }
  const resolved = path.join(root, ...segments);
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new DataFolderError('A storage path left the data folder', 'This is a bug in Readnest.');
  }
  return resolved;
}
