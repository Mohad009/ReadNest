// `npm run open` (in web/): asks the running Readnest for a fresh one-use launch link, prints it, and opens the
// browser on it unless --no-open is given (DES-0001, "Behaviour" 3). It never restarts the runtime and never
// touches the database: only the runtime holds it, so the link comes from the control route.
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { openInBrowser } from '../src/lib/local/browser.ts';
import { isProcessRunning, OWNER_LOCK_FILE } from '../src/lib/local/lock.ts';
import { inspectDataRoot, resolveDataRoot } from '../src/lib/local/paths.ts';
import { readRuntimeFile, type RuntimeInfo } from '../src/lib/local/runtime-file.ts';

const NOT_RUNNING = 'Readnest is not running. Start it with npm start in the web folder, then run npm run open again.';

/**
 * A runtime that stopped without cleaning up (console window closed, Windows shut down) leaves owner.lock behind. npm start
 * replaces it when it can tell that runtime is gone, and refuses when it cannot; this names the file for that case.
 */
function lockNote(root: string): string {
  const lock = path.join(root, OWNER_LOCK_FILE);
  if (!existsSync(lock)) return '';
  return (
    ` This data folder still has a lock file, ${lock}. If npm start says another Readnest is using the data folder but none is running, ` +
    'that file was left by a stop that did not finish, and it is safe to delete it.'
  );
}

/** POST /__control/launch-link with the control secret; resolves with the link or null for any failure. */
function requestLaunchLink(info: RuntimeInfo): Promise<string | null> {
  return new Promise((resolve) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: info.port,
        method: 'POST',
        path: '/__control/launch-link',
        headers: { Host: `127.0.0.1:${info.port}`, 'X-Readnest-Control': info.control_secret, 'Content-Length': 0 },
        agent: false,
        timeout: 10_000,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { data?: { launch_link?: unknown } };
            const link = body.data?.launch_link;
            const expected = new RegExp(`^http://127\\.0\\.0\\.1:${info.port}/launch/[A-Za-z0-9_-]{43}$`);
            resolve(response.statusCode === 200 && typeof link === 'string' && expected.test(link) ? link : null);
          } catch {
            resolve(null);
          }
        });
        response.on('error', () => resolve(null));
      },
    );
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
    request.end();
  });
}

async function main(): Promise<number> {
  let root: string;
  try {
    root = inspectDataRoot(resolveDataRoot(process.env));
  } catch (error) {
    console.error(`${NOT_RUNNING} (The data folder was refused: ${error instanceof Error ? error.message : String(error)})`);
    return 1;
  }

  const info = readRuntimeFile(root);
  const link = info !== null && isProcessRunning(info.pid) ? await requestLaunchLink(info) : null;
  if (link === null) {
    console.error(NOT_RUNNING + lockNote(root));
    return 1;
  }

  console.log(`Launch link (works once): ${link}`);
  if (!process.argv.slice(2).includes('--no-open')) openInBrowser(link);
  return 0;
}

// Set the code and let the process end by itself, so the output is flushed.
process.exitCode = await main();
