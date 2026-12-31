import { useCallback, useEffect, useRef, useState } from "react";

interface CacheRecord<T> {
  readonly data: T;
  readonly updatedAt: number;
}

const cache = new Map<string, CacheRecord<unknown>>();
const listeners = new Map<string, Set<() => void>>();

export function getCached<T>(key: string): T | undefined {
  return cache.get(key)?.data as T | undefined;
}

export function setCached<T>(key: string, data: T): void {
  cache.set(key, { data, updatedAt: Date.now() });
  const set = listeners.get(key);
  if (set === undefined) {
    return;
  }
  for (const listener of [...set]) {
    listener();
  }
}

export function subscribeCache(key: string, listener: () => void): () => void {
  let set = listeners.get(key);
  if (set === undefined) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(key);
    if (current === undefined) {
      return;
    }
    current.delete(listener);
    if (current.size === 0) {
      listeners.delete(key);
    }
  };
}

export interface CachedQuery<T> {
  readonly data: T | null;
  readonly error: string | null;
  readonly loading: boolean;
  readonly refresh: () => Promise<void>;
}

export function useCachedQuery<T>(
  key: string,
  loader: () => Promise<T>,
  options: { readonly refreshMs?: number; readonly fetchOnMount?: boolean } = {},
): CachedQuery<T> {
  const refreshMs = options.refreshMs ?? 0;
  const fetchOnMount = options.fetchOnMount ?? true;
  const [data, setData] = useState<T | null>(() => getCached<T>(key) ?? null);
  const [error, setError] = useState<string | null>(null);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await loaderRef.current();
      setCached(key, next);
      setData(next);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [key]);

  useEffect(() => {
    setData(getCached<T>(key) ?? null);
    const unsubscribe = subscribeCache(key, () => {
      setData(getCached<T>(key) ?? null);
    });
    if (fetchOnMount) {
      void refresh();
    }
    const timer =
      refreshMs > 0 ? window.setInterval(() => void refresh(), refreshMs) : undefined;
    return () => {
      unsubscribe();
      if (timer !== undefined) {
        window.clearInterval(timer);
      }
    };
  }, [key, refresh, fetchOnMount, refreshMs]);

  return {
    data,
    error,
    loading: data === null && error === null,
    refresh,
  };
}

