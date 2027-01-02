import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { TargetError } from "./errors.ts";
import {
  assert,
  resolveInsideRoot,
  resolveMode,
  type TargetManifest,
  type ModeSpec,
} from "./manifest.ts";
import { withLock } from "./lock.ts";
import { runCapture, runInherit } from "./proc.ts";
import {
  assertInstanceName,
  targetPaths,
  listInstanceNames,
  readInstanceState,
  removeInstanceState,
  rootHash,
  writeBuildRecord,
  writeInstanceState,
  type TargetPaths,
  type InstanceState,
} from "./state.ts";
import {
  appendRuntimeEvent,
  prepareTelemetryDir,
  writeComposeOverride,
} from "./telemetry.ts";

export { TargetError };

export interface BuildResult {
  readonly image: string | null;
  readonly imageId: string | null;
  readonly rev: string;
  readonly buildMs: number;
}

export interface UpOptions {
  readonly name: string;
  readonly port: number | null;
  readonly skipBuild: boolean;
  readonly mode: string | null;
  readonly rev?: string;
}

export interface UpResult {
  readonly state: InstanceState;
  readonly created: boolean;
}

export interface StatusReport {
  readonly name: string;
  readonly targetId: string;
  readonly mode: string;
  readonly targetMode: string;
  readonly entryUrl: string | null;
  readonly healthy: boolean;
  readonly live: boolean;
  readonly readyMs: number;
  readonly image: string | null;
}

export interface ProbeResult {
  readonly ok: boolean;
  readonly status: number | null;
  readonly bytes: number;
  readonly contentType: string | null;
  readonly error: string | null;
}

const REMOVE_ATTEMPTS_MAX = 60;
const REMOVE_WAIT_MS = 500;
const DOCKER_QUERY_TIMEOUT_MS = 30_000;
const MAX_PORT_ATTEMPTS = 5;
const HEALTH_POLL_MS = 250;
const PROBE_BODY_LIMIT_BYTES = 262_144;
const EXEC_TIMEOUT_FLOOR_MS = 120_000;
const SHELL_TIMEOUT_MIN_MS = 1_000;
const SHELL_TIMEOUT_MAX_MS = 60_000;
const SHELL_OUTPUT_CHARS_MAX = 16_000;
const SHELL_ARGS_MAX = 64;
const SHELL_ARG_CHARS_MAX = 4_000;
const SHELL_GRACE_MS = 5_000;
const SERVICE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const PLATFORM_PATTERN = /^linux\/(amd64|arm64|arm|386|ppc64le|s390x)(\/[a-z0-9._-]+)?$/;
const MAX_INFRA_RETRIES = 2;
const INFRA_RETRY_BASE_MS = 250;

function hostPlatform(): string {
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "amd64" : process.arch;
  const platform = `linux/${arch}`;
  assert(platform.length > 0, "host platform must be non-empty");
  return platform;
}

function explicitPlatform(manifest: TargetManifest): string | null {
  assert(manifest.platform !== null && typeof manifest.platform === "object", "platform spec");
  if (manifest.platform.default !== null) {
    assert(PLATFORM_PATTERN.test(manifest.platform.default), "manifest platform must be valid");
    return manifest.platform.default;
  }
  return null;
}

function platformReceiptPath(paths: TargetPaths): string {
  return resolve(paths.stateDir, "platform-failure.json");
}

function writePlatformReceipt(
  paths: TargetPaths,
  manifest: TargetManifest,
  requested: readonly string[],
  reason: string,
): void {
  assert(reason.length > 0, "platform receipt needs reason");
  mkdirSync(paths.stateDir, { recursive: true });
  const receipt = {
    version: 1,
    targetId: manifest.id,
    host: hostPlatform(),
    requested: [...requested].slice(0, 16),
    emulation: manifest.platform.emulation,
    reason: reason.slice(0, 500),
    recordedAtMs: Date.now(),
  };
  writeFileSync(platformReceiptPath(paths), `${JSON.stringify(receipt, null, 2)}\n`);
}

export function preflightTargetPlatform(
  manifest: TargetManifest,
  paths?: TargetPaths,
): string | null {
  assert(manifest.id.length > 0, "platform preflight needs target id");
  const chosen = explicitPlatform(manifest);
  const host = hostPlatform();
  const requested = [
    ...(chosen === null ? [] : [chosen]),
    ...Object.values(manifest.platform.services),
  ];
  if (manifest.platform.emulation === "never") {
    for (const platform of requested) {
      if (!PLATFORM_PATTERN.test(platform)) {
        throw new TargetError(`invalid target platform ${platform}`, "platform_incompatible");
      }
      if (platform !== host) {
        const reason = `platform mismatch: manifest requests ${platform} on ${host} ` +
          "with emulation=never";
        if (paths !== undefined) writePlatformReceipt(paths, manifest, requested, reason);
        throw new TargetError(reason, "platform_incompatible");
      }
    }
  }
  return chosen;
}

async function inspectImagePlatform(image: string): Promise<string | null> {
  assert(image.length > 0, "image platform inspection needs image");
  const result = await dockerCapture(
    ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image],
    10_000,
  );
  if (result.code !== 0) return null;
  const platform = result.stdout.trim();
  return PLATFORM_PATTERN.test(platform) ? platform : null;
}

async function preflightImagePlatform(
  paths: TargetPaths,
  manifest: TargetManifest,
  image: string | null,
): Promise<string | null> {
  if (image === null) return explicitPlatform(manifest);
  const detected = await inspectImagePlatform(image);
  if (detected === null) return explicitPlatform(manifest);
  const host = hostPlatform();
  if (detected !== host && manifest.platform.emulation === "never") {
    const requested = [detected, ...Object.values(manifest.platform.services)];
    const reason = `image ${image} requires ${detected} on ${host} with emulation=never`;
    writePlatformReceipt(paths, manifest, requested, reason);
    throw new TargetError(reason, "platform_incompatible");
  }
  return explicitPlatform(manifest) ?? (detected === host ? null : detected);
}

function isTransientTargetError(error: unknown): boolean {
  if (!(error instanceof TargetError)) return false;
  if (error.kind === "platform_incompatible") return false;
  const text = error.message.toLowerCase();
  return text.includes("docker daemon is not reachable") ||
    text.includes("timed out") ||
    text.includes("connection refused") ||
    text.includes("temporary failure") ||
    text.includes("service") && text.includes("unavailable");
}

async function withTransientRetry<T>(
  label: string,
  paths: TargetPaths,
  instanceName: string,
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  assert(label.length > 0 && instanceName.length > 0, "retry needs label and instance");
  let lastError: unknown = null;
  const startedAt = performance.now();
  for (let attempt = 0; attempt <= MAX_INFRA_RETRIES; attempt += 1) {
    if (signal?.aborted === true) {
      throw new TargetError(`${label} aborted`, "target_reset_failure");
    }
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isTransientTargetError(error) || attempt === MAX_INFRA_RETRIES ||
        performance.now() - startedAt > 15_000) {
        appendRuntimeEvent(paths, instanceName, "infra.failure", {
          label,
          attempts: attempt + 1,
          reason: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        });
        throw error;
      }
      const jitter = (Date.now() + attempt * 53) % 150;
      appendRuntimeEvent(paths, instanceName, "infra.retry", {
        label,
        attempt: attempt + 1,
        delayMs: INFRA_RETRY_BASE_MS * (attempt + 1) + jitter,
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      });
      try {
        await sleep(INFRA_RETRY_BASE_MS * (attempt + 1) + jitter, undefined, { signal });
      } catch {
        throw new TargetError(`${label} aborted`, "target_reset_failure");
      }
    }
  }
  throw lastError instanceof Error ? lastError : new TargetError(`${label} retries exhausted`);
}

function dockerArgs(args: readonly string[]): string[] {
  assert(args.length > 0, "docker args must not be empty");
  return ["docker", ...args];
}

async function dockerCapture(
  args: readonly string[],
  timeoutMs = DOCKER_QUERY_TIMEOUT_MS,
  signal?: AbortSignal,
) {
  assert(timeoutMs > 0, "timeout must be positive");
  assert(args.length > 0, "docker query args must not be empty");
  return runCapture(dockerArgs(args), {
    timeoutMs,
    ...(signal === undefined ? {} : { signal }),
  });
}

export async function requireDocker(): Promise<string> {
  const result = await dockerCapture(["info", "--format", "{{.ServerVersion}}"], 15_000);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new TargetError(`Docker daemon is not reachable: ${detail}`);
  }
  const version = result.stdout.trim();
  assert(version.length > 0, "docker server version must not be empty");
  return version;
}

async function gitRev(root: string): Promise<string> {
  assert(root.length > 0, "root must not be empty");
  const result = await runCapture(["git", "-C", root, "rev-parse", "--short=12", "HEAD"], {
    timeoutMs: 5_000,
  });
  if (result.code !== 0) {
    return "nogit";
  }
  const rev = result.stdout.trim();
  return /^[0-9a-f]{4,40}$/.test(rev) ? rev : "nogit";
}

function imageTag(manifest: TargetManifest, root: string, rev: string): string {
  assert(manifest.id.length > 0, "target id must not be empty");
  assert(rev.length > 0, "revision must not be empty");
  const tag = `replay-${manifest.id}-${rootHash(root)}:${rev}`;
  return tag;
}

async function imageIdOf(image: string): Promise<string | null> {
  assert(image.length > 0, "image must not be empty");
  const result = await dockerCapture(["image", "inspect", "--format", "{{.Id}}", image], 10_000);
  if (result.code !== 0) {
    return null;
  }
  const imageId = result.stdout.trim();
  return imageId.length > 0 ? imageId : null;
}

function imageFingerprintFromInspect(stdout: string): string | null {
  assert(stdout.length > 0, "image inspect output must not be empty");
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return null;
  }
  const entry = parsed[0];
  if (typeof entry !== "object" || entry === null) {
    return null;
  }
  const record = entry as Record<string, unknown>;
  const rootfs = record["RootFS"];
  const config = record["Config"];
  if (typeof rootfs !== "object" || rootfs === null) {
    return null;
  }
  if (typeof config !== "object" || config === null) {
    return null;
  }
  const layers = (rootfs as Record<string, unknown>)["Layers"];
  if (!Array.isArray(layers)) {
    return null;
  }
  const payload = JSON.stringify({ layers, config });
  const digest = createHash("sha256").update(payload).digest("hex");
  assert(payload.length > 0, "image fingerprint payload must not be empty");
  assert(digest.length === 64, "image fingerprint digest must be 64 hex chars");
  return `sha256:${digest}`;
}

async function imageFingerprintOf(image: string): Promise<string | null> {
  assert(image.length > 0, "image must not be empty");
  const result = await dockerCapture(["image", "inspect", image], 10_000);
  if (result.code !== 0) {
    return null;
  }
  return imageFingerprintFromInspect(result.stdout);
}

function containerName(manifest: TargetManifest, root: string, instance: string): string {
  assertInstanceName(instance);
  assert(manifest.id.length > 0, "target id must not be empty");
  return `replay-${manifest.id}-${rootHash(root)}-${instance}`;
}

function composeProjectName(manifest: TargetManifest, root: string, instance: string): string {
  assertInstanceName(instance);
  assert(manifest.id.length > 0, "target id must not be empty");
  return `replay-${manifest.id}-${rootHash(root)}-${instance}`;
}

interface BuildFiles {
  readonly dockerfile: string | null;
  readonly context: string;
  readonly composeFile: string | null;
}

function buildFiles(root: string, manifest: TargetManifest): BuildFiles {
  assert(root.length > 0, "root must not be empty");
  if (manifest.build.kind === "dockerfile") {
    const dockerfile = resolveInsideRoot(root, manifest.build.dockerfile);
    const context = resolveInsideRoot(root, manifest.build.context);
    if (!existsSync(dockerfile)) {
      throw new TargetError(`Dockerfile not found: ${dockerfile}`);
    }
    assert(existsSync(context), "build context must exist");
    return { dockerfile, context, composeFile: null };
  }
  const composeFile = resolveInsideRoot(root, manifest.build.file);
  if (!existsSync(composeFile)) {
    throw new TargetError(`Compose file not found: ${composeFile}`);
  }
  return { dockerfile: null, context: root, composeFile };
}

function instanceLockKey(name: string): string {
  assert(name.length > 0, "instance lock needs a name");
  return `instance-${name}`;
}

function instanceLockOptions(manifest: TargetManifest): { waitMs: number; staleMs: number } {
  const boundMs = manifest.limits.buildTimeoutMs + manifest.limits.readyTimeoutMs + 60_000;
  assert(boundMs > 0, "instance lock bound must be positive");
  return { waitMs: boundMs, staleMs: boundMs + 60_000 };
}

function buildLockKey(manifest: TargetManifest, root: string): string {
  assert(manifest.id.length > 0, "build lock needs a target id");
  return `build-${manifest.id}-${rootHash(root)}`;
}

export async function buildTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
): Promise<BuildResult> {
  assert(paths.root.length > 0, "root must not be empty");
  assert(manifest.id.length > 0, "target id must not be empty");
  const waitMs = manifest.limits.buildTimeoutMs + 60_000;
  const options = { waitMs, staleMs: waitMs + 60_000 };
  return withTransientRetry("build", paths, "build", () =>
    withLock(paths, buildLockKey(manifest, paths.root), options, async () => {
      await requireDocker();
      preflightTargetPlatform(manifest, paths);
      const rev = await gitRev(paths.root);
      const files = buildFiles(paths.root, manifest);
      const startedAt = performance.now();
      if (manifest.build.kind === "dockerfile") {
        return buildDockerfileTarget(paths, manifest, rev, files, startedAt);
      }
      return buildComposeTarget(paths, manifest, rev, files, startedAt);
    })
  );
}

async function buildDockerfileTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
  rev: string,
  files: BuildFiles,
  startedAt: number,
): Promise<BuildResult> {
  assert(manifest.build.kind === "dockerfile", "dockerfile build required");
  assert(files.dockerfile !== null, "dockerfile path required");
  const image = imageTag(manifest, paths.root, rev);
  const args = ["build", "--progress=plain", "-f", files.dockerfile, "-t", image];
  const platform = preflightTargetPlatform(manifest, paths);
  if (platform !== null) {
    args.push("--platform", platform);
  }
  for (const [key, value] of Object.entries(manifest.build.args)) {
    args.push("--build-arg", `${key}=${value}`);
  }
  if (manifest.build.target !== null) {
    args.push("--target", manifest.build.target);
  }
  args.push(files.context);
  const result = await runInherit(dockerArgs(args), { timeoutMs: manifest.limits.buildTimeoutMs });
  if (result.timedOut) {
    throw new TargetError(`docker build timed out after ${manifest.limits.buildTimeoutMs} ms`);
  }
  if (result.code !== 0) {
    throw new TargetError(`docker build failed with exit code ${result.code}`);
  }
  const imageId = await imageIdOf(image);
  if (imageId === null) {
    throw new TargetError(`built image ${image} is missing`);
  }
  await preflightImagePlatform(paths, manifest, image);
  const buildMs = performance.now() - startedAt;
  const builtAt = Date.now();
  writeBuildRecord(paths, { targetId: manifest.id, rev, image, imageId, builtAt, buildMs });
  assert(buildMs >= 0, "build duration must not be negative");
  return { image, imageId, rev, buildMs };
}

async function buildComposeTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
  rev: string,
  files: BuildFiles,
  startedAt: number,
): Promise<BuildResult> {
  assert(manifest.build.kind === "compose", "compose build required");
  assert(files.composeFile !== null, "compose file required");
  const check = await dockerCapture(["compose", "-f", files.composeFile, "config", "--quiet"]);
  if (check.code !== 0) {
    const detail = (check.stderr || check.stdout).trim();
    throw new TargetError(`compose config is invalid: ${detail}`);
  }
  const buildMs = performance.now() - startedAt;
  const builtAt = Date.now();
  writeBuildRecord(paths, {
    targetId: manifest.id,
    rev,
    image: null,
    imageId: null,
    builtAt,
    buildMs,
  });
  assert(buildMs >= 0, "compose config check must not be negative");
  return { image: null, imageId: null, rev, buildMs };
}

export function allocatePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new TargetError("could not allocate a loopback port"));
        return;
      }
      const port = address.port;
      assert(port >= 1 && port <= 65_535, "allocated port must be valid");
      server.close(() => resolvePort(port));
    });
  });
}

async function readBoundedBytes(response: Response): Promise<number> {
  assert(PROBE_BODY_LIMIT_BYTES > 0, "probe body limit must be positive");
  if (response.body === null) {
    return 0;
  }
  const reader = response.body.getReader();
  let total = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) {
      return total;
    }
    total += chunk.value.byteLength;
    if (total >= PROBE_BODY_LIMIT_BYTES) {
      await reader.cancel();
      return total;
    }
  }
}

export async function probeHttp(url: string, timeoutMs = 4_000): Promise<ProbeResult> {
  assert(url.startsWith("http://127.0.0.1:"), "probe url must be loopback");
  assert(timeoutMs > 0, "probe timeout must be positive");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "manual" });
    const bytes = await readBoundedBytes(response);
    return {
      ok: true,
      status: response.status,
      bytes,
      contentType: response.headers.get("content-type"),
      error: null,
    };
  } catch (error) {
    return { ok: false, status: null, bytes: 0, contentType: null, error: String(error) };
  } finally {
    clearTimeout(timer);
  }
}

async function containerStatus(containerNameValue: string): Promise<string | null> {
  assert(containerNameValue.length > 0, "container name must not be empty");
  const args = ["inspect", "--format", "{{.State.Status}}", containerNameValue];
  const result = await dockerCapture(args, 10_000);
  if (result.code !== 0) {
    return null;
  }
  return result.stdout.trim();
}

async function containerRunning(containerNameValue: string): Promise<boolean> {
  const status = await containerStatus(containerNameValue);
  return status === "running";
}

function containerFailed(status: string | null): boolean {
  assert(status === null || status.length > 0, "container status must be null or non-empty");
  return status === "exited" || status === "dead";
}

const KEEP_RUNNING = "trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done";

async function waitForTerminal(
  container: string,
  manifest: TargetManifest,
  signal?: AbortSignal,
): Promise<void> {
  assert(manifest.entryPort === null, "only an application without a port waits for its terminal");
  assert(manifest.limits.readyTimeoutMs > 0, "ready timeout must be positive");
  const deadline = performance.now() + manifest.limits.readyTimeoutMs;
  let detail = "not tried";
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const command = timeoutWrappedCommand(["sh", "-c", "true"], SHELL_TIMEOUT_MIN_MS);
    const tried = await dockerCapture(["exec", container, ...command], 5_000, signal);
    if (tried.code === 0) return;
    detail = `${tried.stderr}${tried.stdout}`.trim().slice(0, 500) || `exit ${tried.code}`;
    if (containerFailed(await containerStatus(container))) break;
    await sleep(HEALTH_POLL_MS);
  }
  throw new TargetError(
    `the terminal of ${container} is not ready; its image needs sh and timeout: ${detail}`,
  );
}

export async function probeInstance(
  state: InstanceState,
  manifest: TargetManifest,
  timeoutMs: number,
): Promise<ProbeResult> {
  assert(timeoutMs > 0, "probe timeout must be positive");
  if (state.entryUrl !== null) {
    return probeHttp(`${state.entryUrl}${manifest.health.path}`, timeoutMs);
  }
  assert(state.containerName !== null, "a terminal application runs in one container");
  const ok = await containerRunning(state.containerName);
  return { ok, status: null, bytes: 0, contentType: null, error: ok ? null : "not running" };
}

export function isHealthyProbe(probe: ProbeResult, manifest: TargetManifest): boolean {
  assert(probe.bytes >= 0, "a probe reads a non-negative size");
  assert(manifest.health.expectStatus >= 100, "expected status must be a valid HTTP status");
  return probe.ok && (manifest.entryPort === null || probe.status === manifest.health.expectStatus);
}

async function waitHealthy(
  entryUrl: string,
  manifest: TargetManifest,
  containerNameValue: string | null,
  signal?: AbortSignal,
): Promise<void> {
  assert(entryUrl.startsWith("http://127.0.0.1:"), "entry url must be loopback");
  assert(manifest.limits.readyTimeoutMs > 0, "ready timeout must be positive");
  const deadline = performance.now() + manifest.limits.readyTimeoutMs;
  const target = `${entryUrl}${manifest.health.path}`;
  let lastProbe: ProbeResult = {
    ok: false,
    status: null,
    bytes: 0,
    contentType: null,
    error: "not probed",
  };
  let attempt = 0;
  while (performance.now() < deadline) {
    if (signal?.aborted === true) {
      throw new TargetError("target health wait aborted", "target_reset_failure");
    }
    const shouldCheck = containerNameValue !== null && attempt % 4 === 0;
    if (shouldCheck && containerNameValue !== null) {
      const status = await containerStatus(containerNameValue);
      if (containerFailed(status)) {
        throw new TargetError(`container ${containerNameValue} exited before becoming healthy`);
      }
    }
    const remainingMs = Math.floor(deadline - performance.now());
    const probeTimeoutMs = Math.max(500, Math.min(2_000, remainingMs));
    lastProbe = await probeHttp(target, probeTimeoutMs);
    if (lastProbe.ok && lastProbe.status === manifest.health.expectStatus) {
      return;
    }
    attempt += 1;
    await sleep(HEALTH_POLL_MS);
  }
  const status = lastProbe.status ?? "none";
  const error = lastProbe.error ?? "none";
  throw new TargetError(
    `target not healthy after ${manifest.limits.readyTimeoutMs} ms at ${target}: ` +
      `status=${status} error=${error}`,
  );
}

function mergedRuntimeEnv(
  manifest: TargetManifest,
  mode: ModeSpec,
): Record<string, string> {
  assert(manifest.id.length > 0, "manifest id must not be empty");
  assert(mode.id.length > 0, "mode id must not be empty");
  return { ...manifest.env, ...mode.env };
}

function runtimeEnv(
  manifest: TargetManifest,
  mode: ModeSpec,
  name: string,
  service: string,
): Record<string, string> {
  assert(manifest.id.length > 0, "runtime env needs a target id");
  assert(service.length > 0, "runtime env needs a service name");
  return {
    REPLAY_TARGET_ID: manifest.id,
    REPLAY_INSTANCE: name,
    REPLAY_MODE: mode.id,
    REPLAY_SERVICE: service,
    REPLAY_TELEMETRY_DIR: manifest.observability.telemetryDir,
  };
}

function containerEnvArgs(
  manifest: TargetManifest,
  mode: ModeSpec,
  name: string,
): string[] {
  assert(name.length > 0, "container env needs an instance name");
  const env = {
    ...mergedRuntimeEnv(manifest, mode),
    ...runtimeEnv(manifest, mode, name, "target"),
  };
  const args: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    assert(key.length > 0, "env key must not be empty");
    args.push("--env", `${key}=${value}`);
  }
  return args;
}

function containerRunArgs(
  manifest: TargetManifest,
  root: string,
  name: string,
  image: string,
  port: number | null,
  mode: ModeSpec,
  telemetryHostDir: string,
): string[] {
  assert((port === null) === (manifest.entryPort === null), "only an entry port is published");
  assert(port === null || (port >= 1 && port <= 65_535), "host port must be valid");
  assert(!telemetryHostDir.includes(","), "telemetry host path must not contain a comma");
  const target = manifest.observability.telemetryDir;
  assert(!target.includes(","), "telemetry target path must not contain a comma");
  const container = containerName(manifest, root, name);
  const limits = manifest.limits;
  const platform = preflightTargetPlatform(manifest);
  const platformArgs = platform === null ? [] : ["--platform", platform];
  return [
    "run",
    "-d",
    ...platformArgs,
    "--name",
    container,
    "--label",
    "replay.managed=true",
    "--label",
    `replay.target=${manifest.id}`,
    "--label",
    `replay.root=${rootHash(root)}`,
    "--label",
    `replay.instance=${name}`,
    ...(port === null
      ? ["--init", "--entrypoint", "sh"] : ["-p", `127.0.0.1:${port}:${manifest.entryPort}`]),
    "--cpus",
    String(limits.cpus),
    "--memory",
    `${limits.memoryMb}m`,
    "--memory-swap",
    `${limits.memoryMb}m`,
    "--pids-limit",
    String(limits.pidsLimit),
    "--stop-timeout",
    String(limits.stopTimeoutSec),
    "--security-opt",
    "no-new-privileges:true",
    "--mount",
    `type=bind,source=${telemetryHostDir},target=${target}`,
    ...containerEnvArgs(manifest, mode, name),
    image,
    ...(port === null ? ["-c", KEEP_RUNNING] : []),
  ];
}

function isPortConflict(output: string): boolean {
  assert(output.length > 0, "conflict scan needs output");
  return output.includes("port is already allocated") || output.includes("address already in use");
}

function stateFromContainer(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  image: string,
  imageId: string | null,
  imageFingerprint: string | null,
  rev: string,
  port: number | null,
  mode: ModeSpec,
  createdAt: number,
  readyMs: number,
): InstanceState {
  assert(port === null || (port >= 1 && port <= 65_535), "state port must be valid");
  assert(manifest.id.length > 0, "state target id must not be empty");
  return {
    version: 1,
    name,
    targetId: manifest.id,
    root: paths.root,
    mode: "container",
    targetMode: mode.id,
    entryPort: port,
    entryUrl: port === null ? null : `http://127.0.0.1:${port}`,
    containerName: containerName(manifest, paths.root, name),
    projectName: null,
    composeFile: null,
    image,
    imageId,
    imageFingerprint,
    rev,
    createdAt,
    readyMs,
  };
}

async function tailContainerLogs(container: string): Promise<string> {
  assert(container.length > 0, "container name required for logs");
  const result = await dockerCapture(["logs", "--tail", "40", container], 10_000);
  return `${result.stdout}${result.stderr}`.trim();
}

interface ContainerAttempt {
  readonly paths: TargetPaths;
  readonly manifest: TargetManifest;
  readonly name: string;
  readonly image: string;
  readonly imageId: string | null;
  readonly imageFingerprint: string | null;
  readonly rev: string;
  readonly fixedPort: number | null;
  readonly mode: ModeSpec;
  readonly telemetryHostDir: string;
  readonly signal?: AbortSignal;
}

async function removeContainer(container: string, signal?: AbortSignal): Promise<void> {
  assert(container.length > 0, "a removed container needs a name");
  let detail = "";
  for (let attempt = 1; attempt <= REMOVE_ATTEMPTS_MAX; attempt += 1) {
    const result = await dockerCapture(["rm", "-f", "-v", container], 30_000, signal);
    signal?.throwIfAborted();
    detail = `${result.stderr}${result.stdout}`.trim();
    if (result.code === 0 || detail.includes("No such container")) return;
    if (!detail.includes("already in progress")) break;
    await sleep(REMOVE_WAIT_MS, undefined, { signal });
  }
  throw new TargetError(`docker rm failed: ${detail}`);
}

async function startContainerAttempt(ctx: ContainerAttempt): Promise<InstanceState | null> {
  assert(ctx.image.length > 0, "image must not be empty");
  assert(ctx.name.length > 0, "instance name must not be empty");
  const container = containerName(ctx.manifest, ctx.paths.root, ctx.name);
  const port = ctx.manifest.entryPort === null ? null : ctx.fixedPort ?? (await allocatePort());
  const startedAt = performance.now();
  await removeContainer(container, ctx.signal);
  const runArgs = containerRunArgs(
    ctx.manifest,
    ctx.paths.root,
    ctx.name,
    ctx.image,
    port,
    ctx.mode,
    ctx.telemetryHostDir,
  );
  const run = await dockerCapture(runArgs, 30_000, ctx.signal);
  if (run.code !== 0) {
    const detail = (run.stderr || run.stdout).trim();
    await dockerCapture(["rm", "-f", "-v", container], 15_000);
    if (ctx.fixedPort === null && isPortConflict(detail)) {
      return null;
    }
    appendRuntimeEvent(ctx.paths, ctx.name, "up.error", { reason: detail.slice(0, 500) });
    throw new TargetError(`docker run failed: ${detail}`);
  }
  const createdAt = Date.now();
  const initialMs = performance.now() - startedAt;
  const state = stateFromContainer(
    ctx.paths,
    ctx.manifest,
    ctx.name,
    ctx.image,
    ctx.imageId,
    ctx.imageFingerprint,
    ctx.rev,
    port,
    ctx.mode,
    createdAt,
    initialMs,
  );
  try {
    if (state.entryUrl === null) await waitForTerminal(container, ctx.manifest, ctx.signal);
    else await waitHealthy(state.entryUrl, ctx.manifest, container, ctx.signal);
  } catch (error) {
    const logs = await tailContainerLogs(container);
    await dockerCapture(["rm", "-f", "-v", container], 15_000, ctx.signal);
    const reason = error instanceof Error ? error.message : String(error);
    appendRuntimeEvent(ctx.paths, ctx.name, "up.error", { reason: reason.slice(0, 500) });
    throw new TargetError(`${reason}\n--- logs ---\n${logs}`);
  }
  const readyMs = performance.now() - startedAt;
  assert(readyMs > 0, "ready time must be positive");
  appendRuntimeEvent(ctx.paths, ctx.name, "up.ready", {
    targetId: ctx.manifest.id,
    mode: ctx.mode.id,
    entryUrl: state.entryUrl,
    readyMs: Math.round(readyMs),
  });
  const finalState = { ...state, readyMs };
  writeInstanceState(ctx.paths, finalState);
  return finalState;
}

async function startContainer(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  image: string,
  imageId: string | null,
  imageFingerprint: string | null,
  rev: string,
  fixedPort: number | null,
  mode: ModeSpec,
  signal?: AbortSignal,
): Promise<InstanceState> {
  assert(image.length > 0, "image must not be empty");
  assert(name.length > 0, "instance name must not be empty");
  const telemetryHostDir = prepareTelemetryDir(paths, name);
  appendRuntimeEvent(paths, name, "up.start", {
    targetId: manifest.id,
    mode: mode.id,
    component: "container",
  });
  const ctx: ContainerAttempt = {
    paths,
    manifest,
    name,
    image,
    imageId,
    imageFingerprint,
    rev,
    fixedPort,
    mode,
    telemetryHostDir,
    ...(signal === undefined ? {} : { signal }),
  };
  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt += 1) {
    const state = await startContainerAttempt(ctx);
    if (state !== null) {
      return state;
    }
  }
  throw new TargetError(`could not find a free port after ${MAX_PORT_ATTEMPTS} attempts`);
}

function composeEnv(
  manifest: TargetManifest,
  mode: ModeSpec,
  port: number,
  name: string,
): Record<string, string> {
  assert(port >= 1 && port <= 65_535, "compose port must be valid");
  assert(name.length > 0, "compose instance name must not be empty");
  const env = mergedRuntimeEnv(manifest, mode);
  return { ...env, TARGET_ENTRY_PORT: String(port), TARGET_INSTANCE: name };
}

function composeArgsWithFiles(
  composeFiles: readonly string[],
  project: string,
  profiles: readonly string[],
  subArgs: readonly string[],
): string[] {
  assert(composeFiles.length > 0, "compose needs at least one file");
  assert(project.length > 0, "compose project must not be empty");
  assert(subArgs.length > 0, "compose subcommand must not be empty");
  const args = ["compose"];
  for (const file of composeFiles) {
    assert(file.length > 0, "compose file must not be empty");
    args.push("-f", file);
  }
  args.push("-p", project);
  for (const profile of profiles) {
    assert(profile.length > 0, "profile must not be empty");
    args.push("--profile", profile);
  }
  args.push(...subArgs);
  return args;
}

function composeArgs(
  composeFile: string,
  project: string,
  profiles: readonly string[],
  subArgs: readonly string[],
): string[] {
  return composeArgsWithFiles([composeFile], project, profiles, subArgs);
}

const COMPOSE_SERVICE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

async function listComposeServices(
  paths: TargetPaths,
  files: BuildFiles,
  project: string,
  mode: ModeSpec,
  env: Record<string, string>,
): Promise<string[]> {
  assert(files.composeFile !== null, "compose file required for service list");
  assert(project.length > 0, "compose project required for service list");
  const args = composeArgs(files.composeFile, project, mode.profiles, ["config", "--services"]);
  const result = await runCapture(dockerArgs(args), {
    cwd: paths.root,
    env,
    timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new TargetError(`compose service list failed: ${detail}`);
  }
  const services = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (services.length === 0) {
    throw new TargetError("compose service list is empty");
  }
  for (const service of services) {
    if (!COMPOSE_SERVICE_PATTERN.test(service)) {
      throw new TargetError(`compose service name is invalid: ${service}`);
    }
  }
  return services;
}

function composeOverrideYaml(
  manifest: TargetManifest,
  services: readonly string[],
  hostTelemetryDir: string,
  name: string,
  mode: ModeSpec,
  platformDefault: string | null,
): string {
  assert(services.length > 0, "override needs services");
  assert(!hostTelemetryDir.includes(","), "telemetry host path must not contain a comma");
  const target = manifest.observability.telemetryDir;
  assert(!target.includes(","), "telemetry target path must not contain a comma");
  const lines = ["services:"];
  for (const service of services) {
    const env = runtimeEnv(manifest, mode, name, service);
    const servicePlatform = manifest.platform.services[service] ?? platformDefault;
    lines.push(`  ${service}:`);
    if (servicePlatform !== null) {
      assert(PLATFORM_PATTERN.test(servicePlatform), "compose service platform must be valid");
      lines.push(`    platform: ${servicePlatform}`);
    }
    lines.push("    environment:");
    for (const [key, value] of Object.entries(env)) {
      lines.push(`      ${key}: ${JSON.stringify(value)}`);
    }
    lines.push("    volumes:");
    lines.push("      - type: bind");
    lines.push(`        source: ${JSON.stringify(hostTelemetryDir)}`);
    lines.push(`        target: ${JSON.stringify(target)}`);
  }
  const text = `${lines.join("\n")}\n`;
  assert(text.length > 0, "override text must not be empty");
  return text;
}

function modeEnvById(manifest: TargetManifest, modeId: string): Record<string, string> {
  assert(modeId.length > 0, "mode id must not be empty");
  const found = manifest.modes.find((mode) => mode.id === modeId);
  return found === undefined ? {} : { ...found.env };
}

function modeProfilesById(manifest: TargetManifest, modeId: string): readonly string[] {
  assert(modeId.length > 0, "mode id must not be empty");
  const found = manifest.modes.find((mode) => mode.id === modeId);
  return found === undefined ? [] : found.profiles;
}

function allModeProfiles(manifest: TargetManifest): string[] {
  assert(manifest.modes.length > 0, "manifest must have at least one mode");
  const profiles: string[] = [];
  for (const mode of manifest.modes) {
    for (const profile of mode.profiles) {
      if (!profiles.includes(profile)) {
        profiles.push(profile);
      }
    }
  }
  return profiles;
}

async function composeDownQuiet(
  composeFile: string,
  project: string,
  profiles: readonly string[],
  env: Record<string, string>,
  timeoutSec: number,
): Promise<void> {
  assert(timeoutSec >= 0, "stop timeout must not be negative");
  const args = composeArgs(composeFile, project, profiles, [
    "down",
    "-v",
    "--remove-orphans",
    "--timeout",
    String(timeoutSec),
  ]);
  await runCapture(dockerArgs(args), { timeoutMs: 60_000, env });
}

async function composeLogsText(
  composeFile: string,
  project: string,
  profiles: readonly string[],
  port: number,
  instance: string,
  tail: number,
): Promise<string> {
  assert(tail >= 1 && tail <= 10_000, "tail must stay in [1, 10000]");
  assert(port >= 1 && port <= 65_535, "logs port must be valid");
  const args = composeArgs(composeFile, project, profiles, [
    "logs",
    "--no-color",
    "--tail",
    String(tail),
  ]);
  const env = { TARGET_ENTRY_PORT: String(port), TARGET_INSTANCE: instance };
  const result = await runCapture(dockerArgs(args), {
    timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    env,
  });
  return `${result.stdout}${result.stderr}`.trim();
}

function composeUpFailed(
  manifest: TargetManifest,
  paths: TargetPaths,
  name: string,
  files: BuildFiles,
  project: string,
  env: Record<string, string>,
  profiles: readonly string[],
): Promise<void> {
  assert(files.composeFile !== null, "compose file required for cleanup");
  assert(project.length > 0, "compose project required for cleanup");
  const quiet = composeDownQuiet(
    files.composeFile,
    project,
    profiles,
    env,
    manifest.limits.stopTimeoutSec,
  );
  return quiet.then(() => removeInstanceState(paths, name));
}

function buildComposeState(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  rev: string,
  port: number,
  mode: ModeSpec,
  project: string,
  composeFile: string,
  createdAt: number,
  readyMs: number,
): InstanceState {
  assert(composeFile.length > 0, "compose file required for state");
  assert(port >= 1 && port <= 65_535, "compose state port must be valid");
  return {
    version: 1,
    name,
    targetId: manifest.id,
    root: paths.root,
    mode: "compose",
    targetMode: mode.id,
    entryPort: port,
    entryUrl: `http://127.0.0.1:${port}`,
    containerName: null,
    projectName: project,
    composeFile,
    image: null,
    imageId: null,
    imageFingerprint: null,
    rev,
    createdAt,
    readyMs,
  };
}

async function awaitComposeHealthy(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  files: BuildFiles,
  project: string,
  port: number,
  mode: ModeSpec,
  env: Record<string, string>,
  state: InstanceState,
): Promise<void> {
  assert(files.composeFile !== null, "compose file required for health");
  assert(state.mode === "compose", "compose state required for health");
  try {
    assert(state.entryUrl !== null, "a compose target has an entry URL");
    await waitHealthy(state.entryUrl, manifest, null);
  } catch (error) {
    const profiles = allModeProfiles(manifest);
    const logs = await composeLogsText(files.composeFile, project, profiles, port, name, 40);
    await composeUpFailed(manifest, paths, name, files, project, env, profiles);
    const reason = error instanceof Error ? error.message : String(error);
    appendRuntimeEvent(paths, name, "up.error", { reason: reason.slice(0, 500) });
    throw new TargetError(`${reason}\n--- logs ---\n${logs}`);
  }
}

async function prepareComposeRuntime(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  files: BuildFiles,
  mode: ModeSpec,
): Promise<string> {
  assert(manifest.build.kind === "compose", "compose runtime needs a compose manifest");
  assert(files.composeFile !== null, "compose runtime needs a compose file");
  const hostDir = prepareTelemetryDir(paths, name);
  const project = composeProjectName(manifest, paths.root, name);
  const env = composeEnv(manifest, mode, 1, name);
  const services = await listComposeServices(paths, files, project, mode, env);
  const platformDefault = preflightTargetPlatform(manifest, paths);
  const yaml = composeOverrideYaml(manifest, services, hostDir, name, mode, platformDefault);
  return writeComposeOverride(paths, name, yaml);
}

interface ComposeAttempt {
  readonly paths: TargetPaths;
  readonly manifest: TargetManifest;
  readonly name: string;
  readonly rev: string;
  readonly fixedPort: number | null;
  readonly mode: ModeSpec;
  readonly files: BuildFiles;
  readonly project: string;
  readonly overrideFile: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

async function startComposeAttempt(ctx: ComposeAttempt): Promise<InstanceState | null> {
  assert(ctx.files.composeFile !== null, "compose attempt needs a compose file");
  assert(ctx.manifest.build.kind === "compose", "compose attempt needs a compose manifest");
  const port = ctx.fixedPort ?? (await allocatePort());
  const startedAt = performance.now();
  const env = composeEnv(ctx.manifest, ctx.mode, port, ctx.name);
  preflightTargetPlatform(ctx.manifest, ctx.paths);
  const upArgs = composeArgsWithFiles(
    [ctx.files.composeFile, ctx.overrideFile],
    ctx.project,
    ctx.mode.profiles,
    ["up", "-d", "--build", "--force-recreate", "--remove-orphans", "--wait"],
  );
  const up = await runCapture(dockerArgs(upArgs), {
    cwd: ctx.paths.root,
    env,
    timeoutMs: ctx.timeoutMs,
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
  });
  const output = `${up.stdout}${up.stderr}`;
  if (output.trim().length > 0) {
    process.stderr.write(output.endsWith("\n") ? output : `${output}\n`);
  }
  if (up.code !== 0) {
    const cleanupProfiles = allModeProfiles(ctx.manifest);
    await composeUpFailed(
      ctx.manifest,
      ctx.paths,
      ctx.name,
      ctx.files,
      ctx.project,
      env,
      cleanupProfiles,
    );
    const reason = up.timedOut
      ? `compose up timed out after ${ctx.timeoutMs} ms`
      : `compose up failed with exit code ${up.code}`;
    appendRuntimeEvent(ctx.paths, ctx.name, "up.error", { reason });
    if (up.timedOut) {
      throw new TargetError(reason);
    }
    if (ctx.fixedPort === null && isPortConflict(output)) {
      return null;
    }
    throw new TargetError(reason);
  }
  return finishComposeStart(ctx, port, env, startedAt);
}

async function finishComposeStart(
  ctx: ComposeAttempt,
  port: number,
  env: Record<string, string>,
  startedAt: number,
): Promise<InstanceState> {
  assert(ctx.files.composeFile !== null, "compose start needs a compose file");
  assert(port >= 1 && port <= 65_535, "compose start port must be valid");
  const createdAt = Date.now();
  const initialReadyMs = performance.now() - startedAt;
  const state = buildComposeState(
    ctx.paths,
    ctx.manifest,
    ctx.name,
    ctx.rev,
    port,
    ctx.mode,
    ctx.project,
    ctx.files.composeFile,
    createdAt,
    initialReadyMs,
  );
  await awaitComposeHealthy(
    ctx.paths,
    ctx.manifest,
    ctx.name,
    ctx.files,
    ctx.project,
    port,
    ctx.mode,
    env,
    state,
  );
  const finalReadyMs = performance.now() - startedAt;
  assert(finalReadyMs > 0, "compose ready time must be positive");
  appendRuntimeEvent(ctx.paths, ctx.name, "up.ready", {
    targetId: ctx.manifest.id,
    mode: ctx.mode.id,
    entryUrl: state.entryUrl,
    readyMs: Math.round(finalReadyMs),
  });
  const finalState = { ...state, readyMs: finalReadyMs };
  writeInstanceState(ctx.paths, finalState);
  return finalState;
}

async function startCompose(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  rev: string,
  fixedPort: number | null,
  mode: ModeSpec,
  signal?: AbortSignal,
): Promise<InstanceState> {
  assert(manifest.build.kind === "compose", "compose build required");
  assert(name.length > 0, "compose instance name required");
  const files = buildFiles(paths.root, manifest);
  assert(files.composeFile !== null, "compose file required");
  const project = composeProjectName(manifest, paths.root, name);
  preflightTargetPlatform(manifest, paths);
  const overrideFile = await prepareComposeRuntime(paths, manifest, name, files, mode);
  const imageList = await runCapture(dockerArgs(composeArgs(
    files.composeFile, project, mode.profiles, ["config", "--images"],
  )), { timeoutMs: DOCKER_QUERY_TIMEOUT_MS });
  if (imageList.code === 0) {
    for (const image of imageList.stdout.split("\n").map((line) => line.trim()).filter(
      (line) => line.length > 0,
    ).slice(0, 16)) {
      await preflightImagePlatform(paths, manifest, image);
    }
  }
  appendRuntimeEvent(paths, name, "up.start", {
    targetId: manifest.id,
    mode: mode.id,
    component: "compose",
  });
  const ctx: ComposeAttempt = {
    paths,
    manifest,
    name,
    rev,
    fixedPort,
    mode,
    files,
    project,
    overrideFile,
    timeoutMs: manifest.limits.buildTimeoutMs + manifest.limits.readyTimeoutMs,
    ...(signal === undefined ? {} : { signal }),
  };
  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt += 1) {
    const state = await startComposeAttempt(ctx);
    if (state !== null) {
      return state;
    }
  }
  throw new TargetError(`could not start compose target after ${MAX_PORT_ATTEMPTS} attempts`);
}

async function composeRunning(state: InstanceState): Promise<boolean> {
  if (state.projectName === null) {
    return false;
  }
  const filters = [
    "ps",
    "-q",
    "--filter",
    `label=com.docker.compose.project=${state.projectName}`,
    "--filter",
    "status=running",
  ];
  const result = await dockerCapture(filters, 10_000);
  return result.code === 0 && result.stdout.trim().length > 0;
}

async function instanceHealthy(state: InstanceState, manifest: TargetManifest): Promise<boolean> {
  const { entryUrl } = state;
  assert(entryUrl === null || entryUrl.startsWith("http://127.0.0.1:"), "entry must be loopback");
  if ((entryUrl === null) !== (manifest.entryPort === null)) return false;
  if (state.mode === "container") {
    if (state.containerName === null) {
      return false;
    }
    if (!(await containerRunning(state.containerName))) {
      return false;
    }
  }
  return isHealthyProbe(await probeInstance(state, manifest, 3_000), manifest);
}

async function startContainerForUp(
  paths: TargetPaths,
  manifest: TargetManifest,
  options: UpOptions,
  rev: string,
  mode: ModeSpec,
): Promise<UpResult> {
  assert(manifest.build.kind === "dockerfile", "container up requires dockerfile build");
  let existing = readInstanceState(paths, options.name);
  if (existing?.resetInterrupted === true) {
    await destroyInstance(paths, manifest, existing);
    existing = null;
  }
  let image: string;
  let imageId: string | null;
  let imageFingerprint: string | null;
  if (options.skipBuild) {
    image = imageTag(manifest, paths.root, rev);
    imageId = await imageIdOf(image);
    imageFingerprint = await imageFingerprintOf(image);
    if (imageId === null || imageFingerprint === null) {
      throw new TargetError(`image ${image} is not built; run replay build first`);
    }
  } else {
    const built = await buildTarget(paths, manifest);
    const builtImage = built.image;
    const builtImageId = built.imageId;
    assert(builtImage !== null && builtImageId !== null, "dockerfile build must return image");
    image = builtImage;
    imageId = builtImageId;
    imageFingerprint = await imageFingerprintOf(image);
    if (imageFingerprint === null) {
      throw new TargetError(`built image ${image} has no readable fingerprint`);
    }
  }
  const detectedPlatform = await preflightImagePlatform(paths, manifest, image);
  const runtimeManifest = detectedPlatform === null || explicitPlatform(manifest) !== null
    ? manifest
    : { ...manifest, platform: { ...manifest.platform, default: detectedPlatform } };
  if (existing !== null) {
    const sameTarget = existing.targetId === manifest.id;
    const sameImage = sameTarget && existing.imageFingerprint !== null &&
      existing.imageFingerprint === imageFingerprint;
    const sameMode = sameTarget && existing.targetMode === mode.id;
    if (sameImage && sameMode && (await instanceHealthy(existing, manifest))) {
      return { state: existing, created: false };
    }
  }
  if (existing !== null) {
    await destroyInstance(paths, manifest, existing);
  }
  const state = await startContainer(
    paths,
    runtimeManifest,
    options.name,
    image,
    imageId,
    imageFingerprint,
    rev,
    options.port,
    mode,
  );
  return { state, created: true };
}

async function upTargetLocked(
  paths: TargetPaths,
  manifest: TargetManifest,
  options: UpOptions,
  mode: ModeSpec,
  rev: string,
): Promise<UpResult> {
  assert(options.name.length > 0, "locked up needs a name");
  assert(mode.id.length > 0, "locked up needs a mode");
  if (manifest.build.kind === "dockerfile") {
    return startContainerForUp(paths, manifest, options, rev, mode);
  }
  let existing = readInstanceState(paths, options.name);
  if (existing?.resetInterrupted === true) {
    await destroyInstance(paths, manifest, existing);
    existing = null;
  }
  const modeChanged = existing !== null && existing.targetMode !== mode.id;
  const targetChanged = existing !== null && existing.targetId !== manifest.id;
  let previous = existing;
  if (existing !== null && (modeChanged || targetChanged)) {
    await destroyInstance(paths, manifest, existing);
    previous = null;
  }
  const port = options.port ?? (previous !== null ? previous.entryPort : null);
  const state = await startCompose(paths, manifest, options.name, rev, port, mode);
  return { state, created: previous === null };
}

export async function upTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
  options: UpOptions,
): Promise<UpResult> {
  assert(paths.root.length > 0, "root must not be empty");
  assert(options.name.length > 0, "instance name must not be empty");
  await requireDocker();
  assertInstanceName(options.name);
  const mode = resolveMode(manifest, options.mode);
  const rev = options.rev ?? (await gitRev(paths.root));
  const lockKey = instanceLockKey(options.name);
  const lockOptions = instanceLockOptions(manifest);
  preflightTargetPlatform(manifest, paths);
  return withTransientRetry("up", paths, options.name, () =>
    withLock(paths, lockKey, lockOptions, () =>
      upTargetLocked(paths, manifest, options, mode, rev),
    )
  );
}

export async function destroyInstance(
  paths: TargetPaths,
  manifest: TargetManifest,
  state: InstanceState,
  signal?: AbortSignal,
): Promise<void> {
  assert(state.name.length > 0, "state name must not be empty");
  assert(paths.root.length > 0, "root must not be empty");
  if (state.mode === "container") {
    if (state.containerName !== null) {
      await removeContainer(state.containerName, signal);
    }
  } else if (state.composeFile !== null && state.projectName !== null) {
    const mode = manifest.modes.find((candidate) => candidate.id === state.targetMode);
    const env: Record<string, string> = {
      ...manifest.env,
      ...(mode === undefined ? {} : mode.env),
      TARGET_ENTRY_PORT: String(state.entryPort),
      TARGET_INSTANCE: state.name,
    };
    const args = composeArgs(state.composeFile, state.projectName, allModeProfiles(manifest), [
      "down",
      "-v",
      "--remove-orphans",
      "--timeout",
      String(manifest.limits.stopTimeoutSec),
    ]);
    const result = await runCapture(dockerArgs(args), {
      timeoutMs: 60_000,
      env,
      ...(signal === undefined ? {} : { signal }),
    });
    if (result.code !== 0) {
      throw new TargetError(`compose down failed: ${(result.stderr || result.stdout).trim()}`);
    }
  }
  appendRuntimeEvent(paths, state.name, "target.down", {
    targetId: state.targetId,
    mode: state.targetMode,
  });
  removeInstanceState(paths, state.name);
}

async function reapOrphanContainers(manifest: TargetManifest, root: string): Promise<number> {
  assert(manifest.id.length > 0, "target id must not be empty");
  const filters = [
    "ps",
    "-aq",
    "--filter",
    "label=replay.managed=true",
    "--filter",
    `label=replay.target=${manifest.id}`,
    "--filter",
    `label=replay.root=${rootHash(root)}`,
  ];
  const listed = await dockerCapture(filters, 10_000);
  const ids = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (const id of ids) {
    await dockerCapture(["rm", "-f", "-v", id], 30_000);
  }
  return ids.length;
}

export async function downTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
  options: { name: string; all: boolean },
): Promise<string[]> {
  assert(paths.root.length > 0, "root must not be empty");
  await requireDocker();
  const names = options.all ? listInstanceNames(paths) : [options.name];
  const destroyed: string[] = [];
  const errors: string[] = [];
  const lockOptions = instanceLockOptions(manifest);
  for (const name of names) {
    try {
      const removed = await withLock(paths, instanceLockKey(name), lockOptions, async () => {
        const state = readInstanceState(paths, name);
        if (state === null) {
          if (options.all) {
            return false;
          }
          throw new TargetError(`no such target instance: ${name}`);
        }
        await destroyInstance(paths, manifest, state);
        return true;
      });
      if (removed) {
        destroyed.push(name);
      }
    } catch (error) {
      if (!options.all) {
        throw error;
      }
      const reason = error instanceof Error ? error.message : String(error);
      errors.push(`${name}: ${reason}`);
    }
  }
  if (options.all) {
    const orphans = await reapOrphanContainers(manifest, paths.root);
    if (orphans > 0) {
      assert(orphans > 0, "orphan count must be positive");
      destroyed.push(...Array.from({ length: orphans }, () => "<orphan>"));
    }
  }
  if (errors.length > 0) {
    throw new TargetError(errors.join("\n"));
  }
  for (const name of destroyed) {
    if (name !== "<orphan>") {
      await cleanupTargetSnapshot(paths, manifest, name);
    }
  }
  assert(options.all || destroyed.length === 1, "single down must destroy one instance");
  return destroyed;
}

export async function statusTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string | null,
): Promise<StatusReport[]> {
  assert(paths.root.length > 0, "root must not be empty");
  await requireDocker();
  const names = name === null ? listInstanceNames(paths) : [name];
  const reports: StatusReport[] = [];
  for (const instanceName of names) {
    const state = readInstanceState(paths, instanceName);
    if (state === null) {
      if (name === null) {
        continue;
      }
      throw new TargetError(`no such target instance: ${instanceName}`);
    }
    const live = state.mode === "container" && state.containerName !== null
      ? await containerRunning(state.containerName)
      : await composeRunning(state);
    const probe = await probeInstance(state, manifest, 3_000);
    reports.push({
      name: state.name,
      targetId: state.targetId,
      mode: state.mode,
      targetMode: state.targetMode,
      entryUrl: state.entryUrl,
      healthy: isHealthyProbe(probe, manifest),
      live,
      readyMs: state.readyMs,
      image: state.image,
    });
  }
  assert(name === null || reports.length === 1, "named status must return one report");
  return reports;
}

interface ResetOptions {
  readonly signal?: AbortSignal;
}

function resetImageFor(
  paths: TargetPaths,
  state: InstanceState,
  fromSnapshot: boolean,
): Pick<InstanceState, "image" | "imageId" | "imageFingerprint"> {
  assert(state.name.length > 0, "reset image needs an instance name");
  if (!fromSnapshot) return state;
  if (state.mode !== "container") {
    throw new TargetError("snapshot reset supports Dockerfile container targets only");
  }
  const record = readSnapshotRecord(paths, state.name);
  if (record === null) {
    throw new TargetError("snapshot reset called before snapshot preparation");
  }
  assert(record.image.length > 0, "snapshot record needs an image");
  return record;
}

async function resetTargetLocked(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  fromSnapshot: boolean,
  signal?: AbortSignal,
): Promise<{ state: InstanceState; resetMs: number }> {
  signal?.throwIfAborted();
  const state = readInstanceState(paths, name);
  if (state === null) throw new TargetError(`no such target instance: ${name}`);
  const mode = resolveMode(manifest, state.targetMode);
  const source = resetImageFor(paths, state, fromSnapshot);
  const interrupted: InstanceState = { ...state, resetInterrupted: true };
  const startedAt = performance.now();
  const event = { targetId: manifest.id, strategy: fromSnapshot ? "snapshot" : "fresh" };
  writeInstanceState(paths, interrupted);
  try {
    if (state.resetInterrupted === true) {
      appendRuntimeEvent(paths, name, "reset.recovering", event);
    }
    await destroyInstance(paths, manifest, state, signal);
    if (state.mode === "container" && source.image === null) {
      throw new TargetError(`instance ${name} has no built image`);
    }
    const next = state.mode === "container" && source.image !== null
      ? await startContainer(
        paths, manifest, name, source.image, source.imageId, source.imageFingerprint,
        state.rev, state.entryPort, mode, signal,
      )
      : await startCompose(paths, manifest, name, state.rev, state.entryPort, mode, signal);
    assert(next.entryUrl === state.entryUrl, "reset must keep the same entry url");
    const resetMs = Math.round(performance.now() - startedAt);
    const cleaned: InstanceState = { ...next, lastResetMs: resetMs };
    writeInstanceState(paths, cleaned);
    appendRuntimeEvent(paths, name, "target.reset", { ...event, mode: next.targetMode, resetMs });
    return { state: cleaned, resetMs };
  } catch (error) {
    writeInstanceState(paths, interrupted);
    const reason = error instanceof Error ? error.message : String(error);
    appendRuntimeEvent(paths, name, "reset.interrupted", {
      ...event, reason: reason.slice(0, 400),
    });
    assert(readInstanceState(paths, name) !== null, "an interrupted reset must stay recoverable");
    throw new TargetError(`reset_interrupted: ${reason}`, "target_reset_failure");
  }
}

async function resetWith(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  fromSnapshot: boolean,
  options: ResetOptions,
): Promise<{ state: InstanceState; resetMs: number }> {
  assertInstanceName(name);
  assert(paths.root.length > 0, "reset needs a target root");
  const lockOptions = { ...instanceLockOptions(manifest), signal: options.signal };
  try {
    preflightTargetPlatform(manifest, paths);
    return await withTransientRetry("reset", paths, name, () =>
      withLock(paths, instanceLockKey(name), lockOptions, () =>
        resetTargetLocked(paths, manifest, name, fromSnapshot, options.signal)), options.signal);
  } catch (error) {
    if (error instanceof TargetError && error.kind === "platform_incompatible") throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new TargetError(reason, "target_reset_failure");
  }
}

export async function resetTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  options: ResetOptions = {},
): Promise<{ state: InstanceState; resetMs: number }> {
  return resetWith(paths, manifest, name, false, options);
}

export async function readLogs(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  options: { tail: number; service: string | null },
): Promise<string> {
  assert(name.length > 0, "logs need an instance name");
  assert(options.tail >= 1 && options.tail <= 10_000, "tail must stay in [1, 10000]");
  const state = readInstanceState(paths, name);
  if (state === null) {
    throw new TargetError(`no such target instance: ${name}`);
  }
  if (state.mode === "container") {
    if (state.containerName === null) {
      throw new TargetError(`instance ${name} has no container`);
    }
    const args = ["logs", "--tail", String(options.tail), state.containerName];
    const result = await dockerCapture(args);
    return `${result.stdout}${result.stderr}`;
  }
  if (manifest.build.kind !== "compose") {
    throw new TargetError(`instance ${name} is compose but manifest is not compose`);
  }
  const composeFile = resolve(paths.root, manifest.build.file);
  const project = state.projectName ?? "";
  const profiles = modeProfilesById(manifest, state.targetMode);
  const env = {
    ...manifest.env,
    ...modeEnvById(manifest, state.targetMode),
    TARGET_ENTRY_PORT: String(state.entryPort),
    TARGET_INSTANCE: state.name,
  };
  const subArgs = ["logs", "--no-color", "--tail", String(options.tail)];
  if (options.service !== null) {
    subArgs.push(options.service);
  }
  const args = composeArgs(composeFile, project, profiles, subArgs);
  const result = await runCapture(dockerArgs(args), {
    timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    env,
  });
  return `${result.stdout}${result.stderr}`;
}

export async function execInTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  command: readonly string[],
  service: string | null,
): Promise<number> {
  assert(command.length > 0, "exec needs a command");
  assert(name.length > 0, "exec needs an instance name");
  const state = readInstanceState(paths, name);
  if (state === null) {
    throw new TargetError(`no such target instance: ${name}`);
  }
  const timeoutMs = Math.max(manifest.limits.readyTimeoutMs, EXEC_TIMEOUT_FLOOR_MS);
  if (state.mode === "container") {
    if (state.containerName === null) {
      throw new TargetError(`instance ${name} has no container`);
    }
    const args = ["exec", "-i", state.containerName, ...command];
    const result = await runInherit(dockerArgs(args), { timeoutMs, stream: "stdout" });
    return result.code;
  }
  if (manifest.build.kind !== "compose") {
    throw new TargetError(`instance ${name} is compose but manifest is not compose`);
  }
  if (service === null) {
    throw new TargetError("exec against a compose target needs --service <name>");
  }
  const composeFile = resolve(paths.root, manifest.build.file);
  const project = state.projectName ?? "";
  const profiles = modeProfilesById(manifest, state.targetMode);
  const env = {
    ...manifest.env,
    ...modeEnvById(manifest, state.targetMode),
    TARGET_ENTRY_PORT: String(state.entryPort),
    TARGET_INSTANCE: state.name,
  };
  const subArgs = ["exec", "-T", service, ...command];
  const args = composeArgs(composeFile, project, profiles, subArgs);
  const result = await runInherit(dockerArgs(args), {
    timeoutMs,
    env,
    stream: "stdout",
  });
  return result.code;
}

export interface CaptureExecOptions {
  readonly service: string | null;
  readonly command: readonly string[];
  readonly timeoutMs: number;
  readonly outputCharsMax: number;
  readonly signal?: AbortSignal;
}

export interface CaptureExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly durationMs: number;
}

function assertCaptureExecOptions(options: CaptureExecOptions): void {
  assert(options.command.length >= 1, "capture exec needs a command");
  assert(options.command.length <= SHELL_ARGS_MAX, "capture exec argv must stay bounded");
  for (const arg of options.command) {
    assert(arg.length <= SHELL_ARG_CHARS_MAX, "capture exec argument must stay bounded");
    assert(!arg.includes("\u0000"), "capture exec argument must not contain NUL");
  }
  assert(Number.isInteger(options.timeoutMs), "capture exec timeout must be an integer");
  assert(
    options.timeoutMs >= SHELL_TIMEOUT_MIN_MS && options.timeoutMs <= SHELL_TIMEOUT_MAX_MS,
    "capture exec timeout out of range",
  );
  assert(Number.isInteger(options.outputCharsMax), "capture exec output limit must be an integer");
  assert(
    options.outputCharsMax >= 1 && options.outputCharsMax <= SHELL_OUTPUT_CHARS_MAX,
    "capture exec output limit out of range",
  );
  if (options.service !== null) {
    assert(SERVICE_PATTERN.test(options.service), "capture exec service name must be safe");
  }
}

function clipStream(text: string, maxChars: number): string {
  assert(maxChars >= 0, "clip budget must be non-negative");
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars === 0) {
    return "";
  }
  const dropped = text.length - maxChars;
  const marker = `\n...[truncated ${dropped} chars]\n`;
  if (marker.length >= maxChars) {
    return text.slice(0, maxChars);
  }
  const keep = maxChars - marker.length;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  const clipped = `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
  assert(clipped.length <= maxChars, "clipped stream must respect budget");
  assert(clipped.length > 0, "clipped stream must not be empty when budget is positive");
  return clipped;
}

function boundCaptureOutput(
  stdout: string,
  stderr: string,
  limit: number,
): { readonly stdout: string; readonly stderr: string; readonly truncated: boolean } {
  assert(limit >= 1, "output limit must be positive");
  assert(stdout.length >= 0, "stdout length must be non-negative");
  if (stdout.length + stderr.length <= limit) {
    return { stdout, stderr, truncated: false };
  }
  let stdoutBudget = Math.min(stdout.length, Math.floor(limit * 0.7));
  let stderrBudget = Math.min(stderr.length, limit - stdoutBudget);
  stdoutBudget = Math.min(stdout.length, limit - stderrBudget);
  const boundedStdout = clipStream(stdout, stdoutBudget);
  const boundedStderr = clipStream(stderr, stderrBudget);
  assert(boundedStdout.length + boundedStderr.length <= limit, "bounded output must fit limit");
  assert(boundedStdout.length + boundedStderr.length > 0 || limit === 0, "bounded output shape");
  return { stdout: boundedStdout, stderr: boundedStderr, truncated: true };
}

function timeoutWrappedCommand(command: readonly string[], timeoutMs: number): string[] {
  assert(command.length >= 1, "timeout wrapper needs a command");
  assert(timeoutMs >= SHELL_TIMEOUT_MIN_MS, "timeout wrapper needs bounded time");
  const seconds = Math.ceil(timeoutMs / 1_000);
  return ["timeout", "--kill-after=2s", `${seconds}s`, ...command];
}

export async function captureInTarget(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  options: CaptureExecOptions,
): Promise<CaptureExecResult> {
  assertCaptureExecOptions(options);
  assert(paths.root.length > 0, "capture exec needs a target root");
  assert(name.length > 0, "capture exec needs an instance name");
  const state = readInstanceState(paths, name);
  if (state === null) {
    throw new TargetError(`no such target instance: ${name}`);
  }
  const wrapped = timeoutWrappedCommand(options.command, options.timeoutMs);
  let cmd: string[];
  let env: Record<string, string> | undefined;
  if (state.mode === "container") {
    if (state.containerName === null) {
      throw new TargetError(`instance ${name} has no container`);
    }
    cmd = dockerArgs(["exec", state.containerName, ...wrapped]);
  } else {
    if (manifest.build.kind !== "compose") {
      throw new TargetError(`instance ${name} is compose but manifest is not compose`);
    }
    if (options.service === null) {
      throw new TargetError("exec against a compose target needs an allowed service");
    }
    const composeFile = resolve(paths.root, manifest.build.file);
    const project = state.projectName ?? "";
    const profiles = modeProfilesById(manifest, state.targetMode);
    env = {
      ...manifest.env,
      ...modeEnvById(manifest, state.targetMode),
      TARGET_ENTRY_PORT: String(state.entryPort),
      TARGET_INSTANCE: state.name,
    };
    const subArgs = ["exec", "-T", options.service, ...wrapped];
    cmd = dockerArgs(composeArgs(composeFile, project, profiles, subArgs));
  }
  const result = await runCapture(cmd, {
    timeoutMs: options.timeoutMs + SHELL_GRACE_MS,
    env,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const timedOut = result.timedOut || result.code === 124 || result.code === 137;
  const bounded = boundCaptureOutput(result.stdout, result.stderr, options.outputCharsMax);
  assert(bounded.stdout.length + bounded.stderr.length <= options.outputCharsMax, "output cap");
  assert(result.durationMs >= 0, "capture exec duration must be non-negative");
  return {
    code: result.code,
    stdout: bounded.stdout,
    stderr: bounded.stderr,
    timedOut,
    truncated: bounded.truncated || result.stdout.includes("...[truncated "),
    durationMs: Math.round(result.durationMs),
  };
}

export interface TargetSnapshotRecord {
  readonly version: 1;
  readonly name: string;
  readonly image: string;
  readonly imageId: string;
  readonly imageFingerprint: string;
  readonly rev: string;
  readonly targetMode: string;
  readonly createdAt: number;
}

const SNAPSHOT_IMAGE_PREFIX = "replay-snapshot-";
const SNAPSHOT_COMMIT_TIMEOUT_MS = 30_000;

function snapshotRecordFile(paths: TargetPaths, name: string): string {
  assert(name.length > 0, "snapshot record needs an instance name");
  const dir = resolve(paths.stateDir, "snapshots");
  const file = resolve(dir, `${name}.json`);
  assert(file.startsWith(paths.stateDir), "snapshot record must stay under state");
  return file;
}

function readSnapshotRecord(paths: TargetPaths, name: string): TargetSnapshotRecord | null {
  const file = snapshotRecordFile(paths, name);
  if (!existsSync(file)) {
    return null;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return null;
    }
    const record = raw as Record<string, unknown>;
    if (
      record["version"] !== 1 ||
      record["name"] !== name ||
      typeof record["image"] !== "string" ||
      typeof record["imageId"] !== "string" ||
      typeof record["imageFingerprint"] !== "string" ||
      typeof record["rev"] !== "string" ||
      typeof record["targetMode"] !== "string" ||
      typeof record["createdAt"] !== "number"
    ) {
      return null;
    }
    const parsed: TargetSnapshotRecord = {
      version: 1,
      name,
      image: record["image"],
      imageId: record["imageId"],
      imageFingerprint: record["imageFingerprint"],
      rev: record["rev"],
      targetMode: record["targetMode"],
      createdAt: record["createdAt"],
    };
    return parsed.image.startsWith(SNAPSHOT_IMAGE_PREFIX) ? parsed : null;
  } catch {
    return null;
  }
}

function writeSnapshotRecord(paths: TargetPaths, record: TargetSnapshotRecord): void {
  assert(record.name.length > 0, "snapshot record needs a name");
  const file = snapshotRecordFile(paths, record.name);
  mkdirSync(resolve(paths.stateDir, "snapshots"), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, file);
  assert(existsSync(file), "snapshot record must exist after write");
}

export async function prepareTargetSnapshot(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
): Promise<TargetSnapshotRecord> {
  assert(paths.root.length > 0, "snapshot preparation needs a target root");
  assert(name.length > 0, "snapshot preparation needs an instance name");
  const state = readInstanceState(paths, name);
  if (state === null) {
    throw new TargetError(`no such target instance: ${name}`);
  }
  if (state.mode !== "container" || state.containerName === null) {
    throw new TargetError("snapshot reset supports Dockerfile container targets only");
  }
  const existing = readSnapshotRecord(paths, name);
  if (existing !== null) {
    const existingId = await imageIdOf(existing.image);
    if (existingId === existing.imageId) {
      return existing;
    }
  }
  const image = `${SNAPSHOT_IMAGE_PREFIX}${manifest.id}-${rootHash(paths.root)}-${name}`;
  const commit = await dockerCapture(
    ["commit", state.containerName, image],
    SNAPSHOT_COMMIT_TIMEOUT_MS,
  );
  if (commit.code !== 0) {
    const detail = (commit.stderr || commit.stdout).trim();
    throw new TargetError(`docker commit snapshot failed: ${detail}`);
  }
  const imageId = await imageIdOf(image);
  const imageFingerprint = await imageFingerprintOf(image);
  if (imageId === null || imageFingerprint === null) {
    throw new TargetError(`snapshot image ${image} could not be inspected`);
  }
  const record: TargetSnapshotRecord = {
    version: 1,
    name,
    image,
    imageId,
    imageFingerprint,
    rev: state.rev,
    targetMode: state.targetMode,
    createdAt: Date.now(),
  };
  writeSnapshotRecord(paths, record);
  assert(record.imageId === imageId, "snapshot image id must round-trip");
  return record;
}

export async function resetTargetSnapshot(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  options: ResetOptions = {},
): Promise<InstanceState> {
  return (await resetWith(paths, manifest, name, true, options)).state;
}

export async function cleanupTargetSnapshot(
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
): Promise<void> {
  assert(paths.root.length > 0, "snapshot cleanup needs a root");
  assert(name.length > 0, "snapshot cleanup needs a name");
  const record = readSnapshotRecord(paths, name);
  rmSync(snapshotRecordFile(paths, name), { force: true });
  if (record === null) {
    return;
  }
  if (!record.image.startsWith(`${SNAPSHOT_IMAGE_PREFIX}${manifest.id}-`)) {
    return;
  }
  await dockerCapture(["image", "rm", "-f", record.image], 30_000);
}

export function loadPaths(root: string): TargetPaths {
  assert(root.length > 0, "root must not be empty");
  return targetPaths(root);
}
