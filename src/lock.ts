import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { TargetError } from "./errors.ts";
import { assert } from "./manifest.ts";
import type { TargetPaths } from "./state.ts";

export interface LockOptions {
  readonly waitMs: number;
  readonly staleMs: number;
  readonly signal?: AbortSignal;
}

const LOCK_POLL_MS = 100;
const LOCK_KEY_PATTERN = /^[a-zA-Z0-9_.-]{1,96}$/;

function lockAgeMs(lockDir: string): number {
  try {
    return Date.now() - statSync(lockDir).mtimeMs;
  } catch {
    return 0;
  }
}

function tryCreateLock(lockDir: string): boolean {
  try {
    mkdirSync(lockDir);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

export async function withLock<T>(
  paths: TargetPaths,
  key: string,
  options: LockOptions,
  run: () => Promise<T>,
): Promise<T> {
  assert(LOCK_KEY_PATTERN.test(key), "lock key must be a simple name");
  assert(options.waitMs >= 0 && options.staleMs > 0, "lock bounds must be valid");
  const locksDir = join(paths.stateDir, "locks");
  mkdirSync(locksDir, { recursive: true });
  const lockDir = join(locksDir, `${key}.lock`);
  const deadline = performance.now() + options.waitMs;
  let acquired = false;
  while (!acquired) {
    if (options.signal?.aborted === true) {
      throw new TargetError(`target operation aborted while waiting for ${key}`);
    }
    if (tryCreateLock(lockDir)) {
      acquired = true;
      break;
    }
    const stale = lockAgeMs(lockDir) > options.staleMs;
    if (stale) {
      rmSync(lockDir, { recursive: true, force: true });
      continue;
    }
    if (performance.now() >= deadline) {
      throw new TargetError(`target operation busy for ${key}; use another --name or retry`);
    }
    await sleep(LOCK_POLL_MS);
  }
  assert(acquired, "lock must be held before running");
  try {
    return await run();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}
