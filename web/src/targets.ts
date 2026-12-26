import { fetchTargets } from "@/api";
import { setCached, useCachedQuery } from "@/cache";
import type { Target } from "@/types";

export const TARGETS_CACHE_KEY = "targets";

export function useTargetsQuery() {
  return useCachedQuery<{ targets: Target[] }>(TARGETS_CACHE_KEY, fetchTargets, { refreshMs: 10_000 });
}

export async function reloadTargets(): Promise<void> {
  try {
    setCached(TARGETS_CACHE_KEY, await fetchTargets());
  } catch {
    return;
  }
}
