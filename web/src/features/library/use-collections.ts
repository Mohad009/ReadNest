'use client';
// The collections of the sidebar (DES-0004, Interfaces: GET /api/collections, by name, each with the count of its ready books).
// `list` is null until the first answer; a failure keeps what was shown and says so, with a way to try again.
import { useCallback, useEffect, useState } from 'react';
import type { Collection } from '../../lib/contracts.ts';
import { api } from '../api/client.ts';

export type CollectionsHandle = {
  list: Collection[] | null;
  failed: boolean;
  reload(): void;
};

export function useCollections(): CollectionsHandle {
  const [list, setList] = useState<Collection[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let current = true;
    api.listCollections().then(
      (collections) => {
        if (!current) return;
        setList(collections);
        setFailed(false);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [tick]);

  const reload = useCallback((): void => setTick((now) => now + 1), []);
  return { list, failed, reload };
}
