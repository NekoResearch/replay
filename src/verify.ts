import type { TargetManifest } from "./manifest.ts";
import { assert, resolveMode } from "./manifest.ts";
import {
  buildTarget,
  destroyInstance,
  downTarget,
  isHealthyProbe,
  probeInstance,
  resetTarget,
  upTarget,
  type ProbeResult,
} from "./target.ts";
import {
  newInstanceName,
  readInstanceState,
  type TargetPaths,
  type InstanceState,
} from "./state.ts";

export interface VerifyOptions {
  readonly mode: string | null;
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly targetId: string;
  readonly mode: string;
  readonly entryUrl: string | null;
  readonly firstProbe: ProbeResult | null;
  readonly resetProbe: ProbeResult | null;
  readonly buildMs: number | null;
  readonly readyMs: number | null;
  readonly resetMs: number | null;
  readonly downMs: number | null;
  readonly cleanedUp: boolean;
  readonly error: string | null;
}

function elapsedSince(startedAt: number): number {
  assert(startedAt > 0, "start time must be positive");
  const elapsed = performance.now() - startedAt;
  assert(elapsed >= 0, "elapsed time must not be negative");
  return Math.round(elapsed);
}

async function cleanupVerified(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
): Promise<boolean> {
  assert(name.length > 0, "verify instance name must not be empty");
  try {
    const current = readInstanceState(paths, name);
    if (current !== null) {
      await destroyInstance(paths, manifest, current);
    }
    return readInstanceState(paths, name) === null;
  } catch {
    return false;
  }
}

async function takeDown(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  state: InstanceState | null,
): Promise<{ readonly cleanedUp: boolean; readonly error: string | null }> {
  assert(name.length > 0, "verify instance name must not be empty");
  try {
    if (readInstanceState(paths, name) !== null) {
      await downTarget(paths, manifest, { name, all: false });
    }
    const isGone = readInstanceState(paths, name) === null;
    const isSilent = state === null || !(await probeInstance(state, manifest, 1_000)).ok;
    return { cleanedUp: isGone && isSilent, error: null };
  } catch (caught) {
    const cleanedUp = await cleanupVerified(paths, manifest, name);
    const error = caught instanceof Error ? caught.message : String(caught);
    assert(typeof cleanedUp === "boolean", "a cleanup reports whether it worked");
    return { cleanedUp, error };
  }
}

function probesPassed(
  firstProbe: ProbeResult | null,
  resetProbe: ProbeResult | null,
  manifest: TargetManifest,
): boolean {
  if (firstProbe === null || resetProbe === null) {
    return false;
  }
  assert(manifest.id.length > 0, "probes belong to a target");
  return isHealthyProbe(firstProbe, manifest) && isHealthyProbe(resetProbe, manifest);
}

export async function verifyTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
  options: VerifyOptions = { mode: null },
): Promise<VerifyReport> {
  assert(paths.root.length > 0, "root must not be empty");
  assert(manifest.id.length > 0, "target id must not be empty");
  const mode = resolveMode(manifest, options.mode);
  const verifyInstance = newInstanceName("verify");
  let buildMs: number | null = null;
  let readyMs: number | null = null;
  let resetMs: number | null = null;
  let downMs: number | null = null;
  let firstProbe: ProbeResult | null = null;
  let resetProbe: ProbeResult | null = null;
  let entryUrl: string | null = null;
  let state: InstanceState | null = null;
  let error: string | null = null;
  try {
    const buildStartedAt = performance.now();
    await buildTarget(paths, manifest);
    buildMs = elapsedSince(buildStartedAt);
    const upStartedAt = performance.now();
    const up = await upTarget(paths, manifest, {
      name: verifyInstance,
      port: null,
      skipBuild: true,
      mode: mode.id,
    });
    state = up.state;
    entryUrl = state.entryUrl;
    readyMs = elapsedSince(upStartedAt);
    firstProbe = await probeInstance(state, manifest, 5_000);
    const resetStartedAt = performance.now();
    const reset = await resetTarget(paths, manifest, verifyInstance);
    state = reset.state;
    resetMs = elapsedSince(resetStartedAt);
    resetProbe = await probeInstance(state, manifest, 5_000);
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const downStartedAt = performance.now();
  const { cleanedUp, error: downError } = await takeDown(paths, manifest, verifyInstance, state);
  error ??= downError;
  downMs = elapsedSince(downStartedAt);
  const probesOk = probesPassed(firstProbe, resetProbe, manifest);
  const ok = error === null && probesOk && cleanedUp;
  assert(entryUrl === null || entryUrl.startsWith("http://127.0.0.1:"), "entry must be loopback");
  return {
    ok,
    targetId: manifest.id,
    mode: mode.id,
    entryUrl,
    firstProbe,
    resetProbe,
    buildMs,
    readyMs,
    resetMs,
    downMs,
    cleanedUp,
    error,
  };
}
