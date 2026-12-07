// Opens the default browser on a launch link (DES-0001, "Dependencies": `cmd /c start "" <url>` on Windows).
import { spawn } from 'node:child_process';

/** Only ever called with a link this program built: digits, base64url characters and punctuation of a URL. */
export function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === 'win32'
      ? (['cmd', ['/c', 'start', '""', url]] as const)
      : process.platform === 'darwin'
        ? (['open', [url]] as const)
        : (['xdg-open', [url]] as const);
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: process.platform === 'win32' });
    child.on('error', () => {
      // The link is printed anyway; a browser that cannot be opened is not a failure.
    });
    child.unref();
  } catch {
    // Same: the printed link still works.
  }
}
