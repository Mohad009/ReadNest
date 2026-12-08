// `npm start` (in web/): the Readnest runtime. It binds 127.0.0.1 only, puts the gate (Host, Origin, session) in front
// of Next.js, and prints the address and a one-use launch link (DES-0001, "Behaviour" 1). Options: --no-open.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { openInBrowser } from './src/lib/local/browser.ts';
import { onStopSignal, startRuntime, type App } from './src/lib/local/runtime.ts';

// Production only: server.ts serves a build. There is no telemetry (D-031).
Object.assign(process.env, { NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' });

const webDir = import.meta.dirname;

// stdout carries exactly the two lines below (DES-0001, Behaviour 1). Next.js writes its own notices with console.log,
// so those go to stderr instead; the two lines are printed with the original function.
const print = console.log.bind(console);
console.log = console.info = console.error;

async function createNextApp({ port, demo }: { port: number; demo: boolean }): Promise<App> {
  if (!existsSync(path.join(webDir, '.next', 'BUILD_ID'))) {
    throw new Error('There is no production build yet. Run npm run build in the web folder, then start again.');
  }
  const { default: next } = await import('next');
  const app = next({ dev: false, dir: webDir, hostname: demo ? '0.0.0.0' : '127.0.0.1', port });
  await app.prepare();
  const handle = app.getRequestHandler();
  return { handle: (req, res) => handle(req, res), close: () => app.close() };
}

function oneLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function fail(error: unknown): void {
  console.error(`Readnest could not start: ${oneLine(error)}`);
  process.exitCode = 1;
  // Let the line flush; a handle left open by a half-started component must not keep the process alive.
  setTimeout(() => process.exit(1), 1000).unref();
}

let runtime;
try {
  runtime = await startRuntime({ createApp: createNextApp, staticDir: path.join(webDir, '.next', 'static') });
} catch (error) {
  fail(error);
}

if (runtime) {
  const started = runtime;
  if (started.demo) {
    // Demo mode: no launch link, no browser. The host's router forwards visitors to this port.
    print(`Readnest demo (read-only) is listening on port ${started.port} for ${started.origin}/`);
    // READNEST_DEMO_SCHEME=http exists for the browser test only (T-0081, N4): a public demo on http sends its cookie in the clear.
    if (started.origin.startsWith('http:')) {
      console.error('Warning: READNEST_DEMO_SCHEME=http is for tests only. A public demo must use https (leave READNEST_DEMO_SCHEME unset): on http the session cookie is not Secure and cannot use the __Host- prefix.');
    }
  } else {
    print(`Readnest is running at ${started.origin}/`);
    print(`Launch link (works once): ${started.launchLink}`);
    if (!process.argv.slice(2).includes('--no-open')) openInBrowser(started.launchLink);
  }

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    started.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(`Readnest did not stop cleanly: ${oneLine(error)}`);
        process.exit(1);
      },
    );
  };
  onStopSignal(shutdown);
}
