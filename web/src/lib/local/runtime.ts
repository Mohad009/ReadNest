// The protected loopback runtime (DES-0001, "Behaviour" 1 to 3 and "Gate"). It takes the data folder, the owner lock,
// the SQLite library and migrations, binds 127.0.0.1, and puts the gate in front of whatever serves the app
// (Next.js in production, anything in tests). server.ts prints the lines and opens the browser; this module does not.
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { SESSION_COOKIE_NAME, type LaunchLinkData } from '../contracts.ts';
import { SESSION_TTL_SECONDS, createAuthStore, newToken, secretsMatch, type AuthStore } from './auth.ts';
import { createContentServer, enforceContentHeaders, isBuildAsset, setContentHeaders, setFrameAncestor, type ContentServer } from './content.ts';
import { assertUsableDataFolder } from './data-folder.ts';
import { openDatabase, type DatabaseSync } from './database.ts';
import { DEMO_CLIENT_ADDRESS_HEADER, DEMO_EDGE_HEADER, DEMO_PAGE_HEADER, DemoConfigError, createNewSessionLimiter, demoClientAddress, readDemoSettings, type DemoSettings, type NewSessionLimiter } from './demo.ts';
import { decideGate, sessionCookieName, sessionCookieValues } from './gate.ts';
import { createReadGrants } from './grants.ts';
import { createImportService, type ImportOptions } from './imports.ts';
import { createJobRunner, createWorkerSlot, reconcile, type RunnerOptions } from './jobs.ts';
import { createAnnotationService } from './annotations.ts';
import { createBackupService, type BackupOptions, type BackupService } from './backups.ts';
import { createBookEditService } from './book-edits.ts';
import { createBookmarkService } from './bookmarks.ts';
import { createCollectionService } from './collections.ts';
import { createDeletionService, type DeletionOptions, type DeletionService } from './deletions.ts';
import { createExportService } from './exports.ts';
import { createLibrary } from './library.ts';
import { acquireOwnerLock, clearStaleOwnerLock, type OwnerLock } from './lock.ts';
import { migrateLibrary } from './migration-copies.ts';
import { DEMO_SESSION_EXPIRED_PAGE, DEMO_TOO_MANY_SESSIONS_PAGE, LAUNCH_REFUSED_PAGE, SESSION_EXPIRED_PAGE, sendApiData, sendApiError, sendPage, sendRedirect, sendText } from './pages.ts';
import { prepareDataRoot, resolveDataRoot, storagePath } from './paths.ts';
import { createPreparedFacts } from './prepared.ts';
import { createProgressService } from './progress.ts';
import { createRestoreService, type RestoreOptions, type RestoreService } from './restores.ts';
import { purgeTombstones } from './records.ts';
import { createBookReader } from './reader.ts';
import { removeRuntimeFile, writeRuntimeFile } from './runtime-file.ts';
import { installServices, type LocalServices } from './services.ts';
import { createDirectionService, createPreferencesService } from './settings.ts';
import { assertPlainStorageFolders, ensureStorageFolders } from './storage.ts';

export const DEFAULT_PORT = 47110;
const HOST = '127.0.0.1';
/** Demo mode listens on every interface (the host's router needs it), on $PORT. */
const DEMO_HOST = '0.0.0.0';
/**
 * A demo visitor's session ends half an hour after its last use (it slides while the visitor reads, T-0076); at most this many
 * are kept (the least recently used go first).
 */
export const DEMO_SESSION_TTL_SECONDS = 30 * 60;
export const DEMO_MAX_SESSIONS = 2000;
/** Read grants in demo mode: at most this many in all, and per session (T-0076; normal mode keeps 32, `GRANT_MAX_LIVE`). */
export const DEMO_GRANT_MAX_LIVE = 512;
export const DEMO_GRANT_MAX_PER_SESSION = 4;
/** How long a graceful stop lets requests being served finish before it cuts their connections. */
export const DEFAULT_DRAIN_MS = 10_000;

/**
 * What stops Readnest gracefully: Ctrl+C, a terminate request, Ctrl+Break, and SIGHUP, which Node raises on Windows
 * when the console window is closed (and on other systems when the terminal goes away).
 */
export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const;

/** Calls `handler` on each of STOP_SIGNALS. */
export function onStopSignal(handler: () => void, target: Pick<NodeJS.Process, 'on'> = process): void {
  for (const signal of STOP_SIGNALS) target.on(signal, handler);
}

/** Serves everything the gate lets through. */
export type AppHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
export type App = { handle: AppHandler; close?: () => Promise<void> };

export type RuntimeOptions = {
  env?: Readonly<Record<string, string | undefined>>;
  /** Called once the port is known. Next.js is prepared here in production. */
  /** `demo` is true in the hosted demo (T-0079): the app binds as the runtime does, without reading the environment again. */
  createApp: (info: { port: number; demo: boolean }) => Promise<App>;
  now?: () => number;
  /** The build's static output (`.next/static`): the content host serves files from it under /_next/static/ and nothing else outside /r/. */
  staticDir?: string;
  /** Graceful stop: how long requests in flight may take to finish before their connections are cut. */
  drainMs?: number;
  /** Replacements for the import and job parts, for the tests that inject failures. Production code passes none. */
  overrides?: {
    runner?: Partial<RunnerOptions>;
    freeBytes?: ImportOptions['freeBytes'];
    removeFolder?: DeletionOptions['removeFolder'];
    backupFreeBytes?: BackupOptions['freeBytes'];
    restore?: Partial<Pick<RestoreOptions, 'freeBytes' | 'runWorker' | 'workerCommand'>>;
  };
  /** The version a backup's manifest records; defaults to web/package.json's. */
  appVersion?: string;
  /** Demo settings; by default they are read from the environment (READNEST_DEMO=1 and its three companions). Tests pass them. */
  demo?: DemoSettings | null;
};

/** `web/package.json`'s version: the app version until the first release is tagged (DES-0005, Risks). */
function packageVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'package.json'), 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** GET /api/backups/:id/file, which the runtime answers itself (owner, 5 December 2026: it carries Content-Length, and the runtime sees the last byte sent). */
const BACKUP_FILE_PATH = /^\/api\/backups\/([^/?#]+)\/file(?:\?.*)?$/;

export type Runtime = {
  port: number;
  host: string;
  origin: string;
  dataRoot: string;
  db: DatabaseSync;
  /** What the API routes use: the library, the import request and the job runner. */
  services: LocalServices;
  /** Demo mode is on: no launch link exists. */
  demo: boolean;
  /** The one-use link printed at start-up; empty in demo mode. */
  launchLink: string;
  /** A new one-use launch link, as `npm run open` gets from the control route. */
  issueLaunchLink(): string;
  /** Graceful stop: no more requests, close the app and the database, then remove runtime.json and owner.lock. */
  stop(): Promise<void>;
};

/** A start-up failure whose message is one line with the reason and the fix. */
export class StartupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StartupError';
  }
}

export function parsePort(value: string | undefined): number {
  if (value === undefined || value === '') return DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) {
    throw new StartupError('READNEST_PORT must be a whole number from 0 to 65535 (0 picks a free port). Fix or unset READNEST_PORT.');
  }
  return Number(value);
}

/**
 * Demo cookies are Lax, not Strict: a visitor arriving from the README link would otherwise lose the cookie on the redirect back.
 * They carry no Max-Age: the session slides on the server (T-0076), so a fixed cookie lifetime would cut a reader off mid-book.
 */
function sessionCookie(token: string, demo: DemoSettings | null = null): string {
  // On https the demo cookie is `__Host-` (Secure, Path=/, no Domain): only the app host can set it (T-0099).
  return demo
    ? `${sessionCookieName(demo)}=${token}; HttpOnly;${demo.scheme === 'https' ? ' Secure;' : ''} SameSite=Lax; Path=/`
    : `${SESSION_COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_SECONDS}`;
}

const STATUS_TEXT: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' };

function rejectUpgrade(socket: Duplex, status: number): void {
  socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

type Parts = {
  auth: AuthStore;
  controlSecret: string;
  origin: string;
  port: number;
  getApp: () => App | null;
  content: ContentServer;
  staticDir: string | null;
  backups: BackupService;
  demo: DemoSettings | null;
  /** Demo mode: new sessions per visitor address (owner, 7 December 2026). */
  newSessions: NewSessionLimiter | null;
};

const firstHeader = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

function gateInput(parts: Parts, req: IncomingMessage, upgrade: boolean) {
  return {
    method: req.method ?? 'GET',
    url: req.url,
    host: req.headers.host,
    origin: req.headers.origin,
    upgrade,
    edgeHeader: parts.demo ? firstHeader(req.headers[DEMO_EDGE_HEADER]) : undefined,
    hasSession: () =>
      sessionCookieValues(req.headers.cookie, sessionCookieName(parts.demo)).some((value) =>
        parts.demo ? parts.auth.useDemoSession(value, DEMO_SESSION_TTL_SECONDS * 1000) : parts.auth.isSessionValid(value),
      ),
  };
}

function failed(res: ServerResponse, error: unknown): void {
  // The message only: no URL, header or token goes to the console (SECURITY.md, "Privacy").
  console.error(`Readnest request failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  if (!res.headersSent) sendApiError(res, 500, 'processing_failed');
  else res.destroy();
}

/** Said once per process: a demo request without the visitor's address means Cloudflare is not in front, or not as expected. */
let warnedNoAddress = false;

/** `expectContinue`: the client sent Expect: 100-continue, so it is told to send its body only when the gate lets the request through. */
function handleRequest(parts: Parts, req: IncomingMessage, res: ServerResponse, expectContinue = false): void {
  const method = req.method ?? 'GET';
  const head = method === 'HEAD';
  const decision = decideGate(gateInput(parts, req, false), parts.port, parts.demo);

  // Only the runtime says whether a page is the hosted demo's (T-0079): a client's own copy of the header is dropped, and it is
  // set below for app-host requests in demo mode. The root layout reads it; the frame page on the content host never has it.
  delete req.headers[DEMO_PAGE_HEADER];
  switch (decision.kind) {
    case 'refuse':
      // Every response from the content origin carries its headers, a refusal too (DES-0002, rule 6).
      if (req.headers.host === (parts.demo?.contentHost ?? `localhost:${parts.port}`)) setContentHeaders(res, parts.port);
      if (decision.json) sendApiError(res, decision.status, decision.code, head);
      else sendPage(res, decision.status, parts.demo ? DEMO_SESSION_EXPIRED_PAGE : SESSION_EXPIRED_PAGE, head);
      return;
    case 'launch': {
      const session = parts.auth.exchangeLaunchToken(decision.token);
      if (session === null) sendPage(res, 403, LAUNCH_REFUSED_PAGE);
      else sendRedirect(res, '/', { 'Set-Cookie': sessionCookie(session) });
      return;
    }
    case 'demo-session': {
      // Nobody launches a demo, so a visitor's first request for `/` opens a short session and comes straight back. One address
      // may open only so many a minute, so a client past Cloudflare's challenge cannot push every other visitor's session out by
      // dropping its cookie (the cap of DEMO_MAX_SESSIONS drops the least recently used). Requests without a usable address share
      // one count (fail safe).
      const address = demoClientAddress(req.headers[DEMO_CLIENT_ADDRESS_HEADER]);
      if (address === '' && !warnedNoAddress) {
        warnedNoAddress = true;
        console.error(`Warning: a demo request came without a usable ${DEMO_CLIENT_ADDRESS_HEADER} header; such requests share one limit on new sessions. Is Cloudflare in front?`);
      }
      if (parts.newSessions !== null && !parts.newSessions.allow(address)) {
        res.setHeader('Retry-After', '60');
        sendPage(res, 429, DEMO_TOO_MANY_SESSIONS_PAGE, head);
        return;
      }
      const session = parts.auth.issueDemoSession(DEMO_SESSION_TTL_SECONDS * 1000, DEMO_MAX_SESSIONS);
      sendRedirect(res, decision.location, { 'Set-Cookie': sessionCookie(session, parts.demo) });
      return;
    }
    case 'control': {
      req.resume();
      const given = req.headers['x-readnest-control'];
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        sendApiError(res, 405, 'invalid_request');
      } else if (typeof given !== 'string' || !secretsMatch(given, parts.controlSecret)) {
        sendApiError(res, 403, 'control_refused');
      } else {
        parts.auth.purgeExpired();
        const data: LaunchLinkData = { launch_link: `${parts.origin}/launch/${parts.auth.issueLaunchToken()}` };
        sendApiData(res, 200, data);
      }
      return;
    }
    case 'pass': {
      // The gate has let it through (Host, Origin for changes, session); a backup's file is sent here, not by Next.js.
      const backupFile = BACKUP_FILE_PATH.exec(req.url ?? '');
      if (backupFile !== null) parts.backups.serveFile(req, res, backupFile[1]);
      else {
        if (parts.demo) req.headers[DEMO_PAGE_HEADER] = '1';
        handOver(parts, req, res, expectContinue);
      }
      return;
    }
    case 'content-static':
      // Build assets are public output of the one Next.js build; Next.js serves those the build has, with the content headers forced on.
      // A path the build has no file for is not an asset, so it is refused like any other (rule 2).
      void (parts.staticDir === null ? Promise.resolve(false) : isBuildAsset(parts.staticDir, decision.pathname)).then((exists) => {
        setContentHeaders(res, parts.port);
        if (!exists) sendApiError(res, 403, 'host_refused', head);
        else {
          enforceContentHeaders(res, parts.port);
          handOver(parts, req, res, false);
        }
      }, (error: unknown) => failed(res, error));
      return;
    case 'content-grant':
      req.resume();
      void serveGrant(parts, req, res, decision.pathname).catch((error: unknown) => {
        if (!res.headersSent) setContentHeaders(res, parts.port);
        failed(res, error);
      });
  }
}

/** Gives a request to the app (Next.js), or says it is not up yet. */
function handOver(parts: Parts, req: IncomingMessage, res: ServerResponse, expectContinue: boolean): void {
  const app = parts.getApp();
  if (app === null) {
    sendText(res, 503, 'Readnest is still starting. Try again in a moment.', { 'Retry-After': '1' });
    return;
  }
  if (expectContinue) res.writeContinue();
  void Promise.resolve(app.handle(req, res)).catch((error: unknown) => failed(res, error));
}

/**
 * A request under /r/<grant>/ on the content host: the content server answers files and refusals itself, and hands the frame
 * document to Next.js as its fixed frame route (no trailing slash, no query), with the content headers forced on.
 */
async function serveGrant(parts: Parts, req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  const outcome = await parts.content.serve(req, res, pathname);
  if (outcome.kind !== 'frame') return;
  enforceContentHeaders(res, parts.port);
  req.url = outcome.route;
  handOver(parts, req, res, false);
}

function handleUpgrade(parts: Parts, req: IncomingMessage, socket: Duplex): void {
  const decision = decideGate(gateInput(parts, req, true), parts.port, parts.demo);
  // The production app has no WebSocket endpoints, so an upgrade that passes the gate is simply not found.
  rejectUpgrade(socket, decision.kind === 'refuse' ? decision.status : 404);
}

/**
 * Stops accepting connections and lets the requests being served finish, for up to `drainMs`; only then are the rest cut.
 * A request cut off mid-way would otherwise be reset while it still writes, and the database could close under it.
 */
async function drainServer(server: http.Server, drainMs: number): Promise<void> {
  if (!server.listening) return;
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // A keep-alive connection that goes idle during the drain would hold the close up, so idle ones are closed as they appear.
  const sweep = setInterval(() => server.closeIdleConnections(), 25);
  const cut = setTimeout(() => server.closeAllConnections(), drainMs);
  try {
    await closed;
  } finally {
    clearInterval(sweep);
    clearTimeout(cut);
  }
}

function listen(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') {
        reject(new StartupError(`Port ${port} is already in use. Stop the other program, or set READNEST_PORT to another port (0 picks a free one).`));
      } else if (error.code === 'EACCES') {
        reject(new StartupError(`Port ${port} may not be used by this account. Set READNEST_PORT to another port.`));
      } else {
        reject(error);
      }
    };
    server.once('error', onError);
    server.listen({ port, host, exclusive: true }, () => {
      server.off('error', onError);
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : port);
    });
  });
}

export async function startRuntime(options: RuntimeOptions): Promise<Runtime> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  let demo: DemoSettings | null;
  try {
    demo = options.demo !== undefined ? options.demo : readDemoSettings(env);
  } catch (error) {
    if (error instanceof DemoConfigError) throw new StartupError(error.message, { cause: error });
    throw error;
  }
  const port = demo ? parsePort(env.PORT ?? env.READNEST_PORT) : parsePort(env.READNEST_PORT);

  let dataRoot: string | undefined;
  let lock: OwnerLock | undefined;
  let db: DatabaseSync | undefined;
  let server: http.Server | undefined;
  let app: App | null = null;
  let wroteRuntimeFile = false;
  let runner: ReturnType<typeof createJobRunner> | undefined;
  let deletions: DeletionService | undefined;
  let backups: BackupService | undefined;
  let restores: RestoreService | undefined;
  let uninstallServices: (() => void) | undefined;

  const cleanup = async (): Promise<void> => {
    setFrameAncestor(null);
    // runtime.json goes first. Once the server stops accepting, nothing answers on its port, and a starter that found that
    // port silent beside a lock held by a running process would take the lock from a runtime that is still finishing.
    if (dataRoot && wroteRuntimeFile) removeRuntimeFile(dataRoot);
    // Stop accepting, drain what is being served, then stop the job runner (a running job's worker is killed and its job
    // requeues at the next start), and only then close the database: nothing may write to it after that.
    if (server) await drainServer(server, options.drainMs ?? DEFAULT_DRAIN_MS);
    uninstallServices?.();
    // A backup being made stops and is made again at the next start; one being sent was given the drain above.
    await backups?.stop().catch(() => undefined);
    // A restore being checked or prepared stops and starts again from its upload at the next start.
    await restores?.stop().catch(() => undefined);
    // A cleanup in progress finishes its book (its files, then its rows) before the database closes; the rest resume at the next start.
    await deletions?.stop().catch(() => undefined);
    await runner?.stop().catch(() => undefined);
    await app?.close?.().catch(() => undefined);
    try {
      db?.close();
    } catch {
      // Already closed.
    }
    lock?.release();
  };

  try {
    dataRoot = prepareDataRoot(resolveDataRoot(env));
    // Before anything is created, migrated or deleted here: the folder must be Readnest's own or empty (R-0001/F1).
    assertUsableDataFolder(dataRoot);
    // staging/, work/, books/ and archives/ are plain folders here, or reconcile would delete through a link (R-0001's review of T-0007, F2).
    assertPlainStorageFolders(dataRoot);
    // A lock left by a stop that never finished, whose PID is now another program's, must not block start-up for good.
    if (await clearStaleOwnerLock(dataRoot)) {
      console.error('Readnest replaced an owner.lock left by a runtime that is no longer running (its process number now belongs to another program).');
    }
    lock = acquireOwnerLock(dataRoot);
    const libraryFile = storagePath(dataRoot, 'library.sqlite');
    db = openDatabase(libraryFile);
    // A copy first, then the migrations; a failure leaves the library as it was and stops the start (DES-0005, Behaviour 9).
    await migrateLibrary({ db, dataRoot, libraryFile, now, log: (line) => console.error(line) });
    const auth = createAuthStore(db, now);
    auth.purgeExpired();
    // Bookmarks and highlights deleted more than 30 days ago go now (DES-0003, Data ownership).
    purgeTombstones(db, now());
    ensureStorageFolders(dataRoot);
    const log = (line: string): void => console.error(line);
    const recovered = await reconcile({ db, dataRoot, now, log });
    if (recovered.requeued > 0) log(`Readnest will finish ${recovered.requeued} import(s) that a stop interrupted.`);
    if (recovered.failed > 0) log(`Readnest gave up on ${recovered.failed} import(s) that kept being interrupted; import those files again.`);
    // One worker at a time, for imports and a restore's books alike (DES-0005).
    const slot = createWorkerSlot();
    runner = createJobRunner({ db, dataRoot, now, slot, ...options.overrides?.runner });
    const grants = createReadGrants({
      db,
      dataRoot,
      profileId: auth.profileId,
      contentOrigin: () => (demo ? `${demo.scheme}://${demo.contentHost}` : `http://localhost:${parts.port}`),
      now,
      cookieName: sessionCookieName(demo),
      demo: demo
        ? { maxLive: DEMO_GRANT_MAX_LIVE, maxPerSession: DEMO_GRANT_MAX_PER_SESSION, onUse: (sessionId) => auth.slideDemoSession(sessionId, DEMO_SESSION_TTL_SECONDS * 1000) }
        : undefined,
    });
    deletions = createDeletionService({ db, dataRoot, profileId: auth.profileId, grants, now, log, removeFolder: options.overrides?.removeFolder });
    // Every book that was being deleted when the runtime stopped is finished before it serves (DES-0004, I24); a failure is recorded, and Retry is offered.
    const resumed = await deletions.resume();
    if (resumed > 0) log(`Readnest resumed removing ${resumed} deleted book(s) that a stop or an earlier failure left.`);
    backups = createBackupService({ db, dataRoot, profileId: auth.profileId, deletions, appVersion: options.appVersion ?? packageVersion(), now, log, freeBytes: options.overrides?.backupFreeBytes });
    restores = createRestoreService({ db, dataRoot, profileId: auth.profileId, deletions, slot, now, log, ...options.overrides?.restore });
    // Restores first: a restore that cannot go on fails here, so the backups' sweep of archives/ removes its folder.
    const restored = await restores.recover();
    if (restored.requeued > 0) log(`Readnest will check again ${restored.requeued} restore(s) that a stop interrupted.`);
    if (restored.failed > 0) log(`Readnest stopped ${restored.failed} restore(s) that a stop interrupted; the library is unchanged. Start the restore again from the backup file.`);
    const archives = await backups.recover();
    if (archives.requeued > 0) log(`Readnest will make again ${archives.requeued} backup(s) that a stop interrupted.`);
    if (archives.failed > 0) log(`Readnest gave up on ${archives.failed} backup(s) that kept being interrupted; make the backup again.`);
    const prepared = createPreparedFacts(dataRoot);
    const library = createLibrary(db, auth.profileId, prepared);
    const services: LocalServices = {
      dataRoot,
      library,
      bookEdits: createBookEditService({ db, profileId: auth.profileId, library, now }),
      collections: createCollectionService({ db, profileId: auth.profileId, now }),
      deletions,
      reader: createBookReader({ db, dataRoot, profileId: auth.profileId, now, readOnly: demo !== null }),
      exports: createExportService({ db, dataRoot, profileId: auth.profileId, prepared, now }),
      grants,
      progress: createProgressService({ db, profileId: auth.profileId, prepared, now }),
      bookmarks: createBookmarkService({ db, profileId: auth.profileId, prepared, now }),
      annotations: createAnnotationService({ db, dataRoot, profileId: auth.profileId, prepared, now }),
      preferences: createPreferencesService({ db, profileId: auth.profileId, now }),
      direction: createDirectionService({ db, profileId: auth.profileId, now }),
      imports: createImportService({ db, dataRoot, profileId: auth.profileId, wake: () => runner?.wake(), now, freeBytes: options.overrides?.freeBytes }),
      runner,
      backups,
      restores,
      demo: demo ? { appOrigin: `${demo.scheme}://${demo.appHost}` } : null,
    };
    uninstallServices = installServices(services);

    const controlSecret = newToken();
    const parts: Parts = { auth, controlSecret, origin: '', port: 0, getApp: () => app, content: createContentServer({ db, dataRoot, grants, port: () => parts.port }), staticDir: options.staticDir ? path.resolve(options.staticDir) : null, backups, demo, newSessions: demo ? createNewSessionLimiter() : null };
    server = http.createServer((req, res) => {
      try {
        handleRequest(parts, req, res);
      } catch (error) {
        failed(res, error);
      }
    });
    server.on('checkContinue', (req, res) => {
      try {
        handleRequest(parts, req, res, true);
      } catch (error) {
        failed(res, error);
      }
    });
    server.on('upgrade', (req, socket) => {
      try {
        handleUpgrade(parts, req, socket);
      } catch {
        socket.destroy();
      }
    });
    server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      else socket.destroy();
    });

    const boundPort = await listen(server, port, demo ? DEMO_HOST : HOST);
    parts.port = boundPort;
    parts.origin = demo ? `${demo.scheme}://${demo.appHost}` : `http://${HOST}:${boundPort}`;
    if (demo) setFrameAncestor(parts.origin);

    app = await options.createApp({ port: boundPort, demo: demo !== null });
    writeRuntimeFile(dataRoot, { pid: process.pid, port: boundPort, control_secret: controlSecret });
    wroteRuntimeFile = true;
    runner.wake(); // jobs requeued by reconcile resume now that the app is up
    backups.wake();
    restores.wake();

    const issueLaunchLink = (): string => {
      if (demo) throw new Error('A demo has no launch links.');
      auth.purgeExpired();
      return `${parts.origin}/launch/${auth.issueLaunchToken()}`;
    };
    let stopping: Promise<void> | null = null;
    return {
      port: boundPort,
      host: demo ? demo.appHost : `${HOST}:${boundPort}`,
      origin: parts.origin,
      dataRoot,
      db,
      services,
      demo: demo !== null,
      launchLink: demo ? '' : issueLaunchLink(),
      issueLaunchLink,
      stop() {
        stopping ??= cleanup();
        return stopping;
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
