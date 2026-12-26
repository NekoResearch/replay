import type { TargetManifest } from "./manifest.ts";
import { assert, resolveMode } from "./manifest.ts";
import {
  buildTarget,
  destroyInstance,
  downTarget,
  probeHttp,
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

function probesPassed(
  firstProbe: ProbeResult | null,
  resetProbe: ProbeResult | null,
  expectedStatus: number,
): boolean {
  if (firstProbe === null || resetProbe === null) {
    return false;
  }
  assert(expectedStatus >= 100, "expected status must be a valid HTTP status");
  const firstOk = firstProbe.ok && firstProbe.status === expectedStatus;
  const resetOk = resetProbe.ok && resetProbe.status === expectedStatus;
  return firstOk && resetOk;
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
    firstProbe = await probeHttp(`${state.entryUrl}${manifest.health.path}`, 5_000);
    const resetStartedAt = performance.now();
    const reset = await resetTarget(paths, manifest, verifyInstance);
    state = reset.state;
    resetMs = elapsedSince(resetStartedAt);
    resetProbe = await probeHttp(`${state.entryUrl}${manifest.health.path}`, 5_000);
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const downStartedAt = performance.now();
  let cleanedUp = false;
  try {
    const current = readInstanceState(paths, verifyInstance);
    if (current !== null) {
      await downTarget(paths, manifest, { name: verifyInstance, all: false });
    }
    cleanedUp = readInstanceState(paths, verifyInstance) === null;
    if (state !== null) {
      const afterDown = await probeHttp(`${state.entryUrl}${manifest.health.path}`, 1_000);
      cleanedUp = cleanedUp && !afterDown.ok;
    }
  } catch (caught) {
    cleanedUp = await cleanupVerified(paths, manifest, verifyInstance);
    if (error === null) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
  }
  downMs = elapsedSince(downStartedAt);
  const probesOk = probesPassed(firstProbe, resetProbe, manifest.health.expectStatus);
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
