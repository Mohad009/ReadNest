'use client';
// A book's Download original and Export notes (DES-0005, Behaviour 1 and 2; UI states), run from Details or from a card's or row's
// menu. Each is read whole by the page and then handed to the browser's download under the name the runtime offers, so a refusal
// shows as Needs attention with Retry instead of a broken download. `slow` is set only when the answer takes a while ("Preparing
// download…"). One runs at a time; a second asked for meanwhile is not run, and `notice` says a download is already in progress
// (T-0057) until the first ends or another is started.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, toFailure } from '../api/client.ts';
import { ALREADY_DOWNLOADING, downloadFailureMessage, downloadPath, fallbackFileName, type Want } from './downloads.ts';

/** How long a download may take before the page says it is being prepared. */
const SLOW_MS = 400;

/** The book a download is for: its ID, its format (for the name when the runtime offers none) and its title (for messages). */
export type DownloadTarget = { id: string; format: string; title: string };

export type DownloadProblem = { message: string; target: DownloadTarget; want: Want };

export type BookDownload = {
  busy: boolean;
  slow: boolean;
  problem: DownloadProblem | null;
  /** Set when a download was asked for while one ran, and not run: "A download is already in progress." */
  notice: string | null;
  run(target: DownloadTarget, want: Want): void;
  retry(): void;
};

/** Hands bytes to the browser's own download, under `name`. */
function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  // The browser has taken the file by the time this runs; the address is freed.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function useBookDownload(): BookDownload {
  const [busy, setBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const [problem, setProblem] = useState<DownloadProblem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);
  const running = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback((target: DownloadTarget, want: Want): void => {
    if (running.current) {
      setNotice(ALREADY_DOWNLOADING);
      return;
    }
    running.current = true;
    setNotice(null);
    setBusy(true);
    setProblem(null);
    const timer = window.setTimeout(() => {
      if (alive.current) setSlow(true);
    }, SLOW_MS);
    void (async () => {
      try {
        const { blob, name } = await api.download(downloadPath(target.id, want));
        if (alive.current) save(blob, name ?? fallbackFileName(target.format, want));
      } catch (error) {
        if (alive.current) setProblem({ message: downloadFailureMessage(toFailure(error), want.kind), target, want });
      } finally {
        window.clearTimeout(timer);
        running.current = false;
        if (alive.current) {
          setBusy(false);
          setSlow(false);
          setNotice(null);
        }
      }
    })();
  }, []);

  const retry = (): void => {
    if (problem !== null) run(problem.target, problem.want);
  };

  return { busy, slow, problem, notice, run, retry };
}
