import { assert, resolveMode, type TargetManifest } from "../manifest.ts";
import { runCapture } from "../proc.ts";
import {
  readInstanceState,
  readManifest,
  targetPaths,
  type InstanceState,
  type TargetPaths,
} from "../state.ts";
import { buildTarget, downTarget, upTarget, type BuildResult } from "../target.ts";
import type { TargetBinding } from "../server/types.ts";

export class FreshTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FreshTargetError";
  }
}

export interface FreshVerificationContext {
  readonly root: string;
  readonly paths: TargetPaths;
  readonly manifest: TargetManifest;
  readonly expectedRevision: string;
  readonly modeId: string;
}

export interface FreshTargetLease {
  readonly binding: TargetBinding;
  release(): Promise<void>;
}

export interface FreshTargetProvisioner {
  readonly activeTargets: number;
  readonly maxTargets: number;
  provision(
    sessionId: string,
    context: FreshVerificationContext,
    signal?: AbortSignal,
  ): Promise<FreshTargetLease>;
}

const GIT_TIMEOUT_MS = 5_000;
const MAX_REVISION_CHARS = 100;
const REVISION_PATTERN = /^[A-Za-z0-9._/@{}^~-]{1,100}$/;
const SHORT_REV_PATTERN = /^[0-9a-f]{4,40}$/;
const FRESH_TARGETS_DEFAULT = 4;
const FRESH_TARGETS_LIMIT = 8;
const FRESH_WAITERS_MAX = 32;
const FRESH_WAIT_MS = 300_000;
const BUILD_CACHE_MAX = 16;
const INSTANCE_NAME_LIMIT = 32;
const INSTANCE_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  assert(message.length >= 0, "error message length must be non-negative");
  return message.slice(0, 500);
}

export function maxFreshTargets(): number {
  const raw = process.env["REPLAY_FRESH_TARGETS_MAX"];
  if (raw === undefined || raw.length === 0) {
    return FRESH_TARGETS_DEFAULT;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > FRESH_TARGETS_LIMIT) {
    return FRESH_TARGETS_DEFAULT;
  }
  assert(value >= 1 && value <= FRESH_TARGETS_LIMIT, "fresh target limit must stay bounded");
  return value;
}

export function freshInstanceName(sessionId: string): string {
  assert(sessionId.length > 0, "session id must not be empty");
  const compact = sessionId.replace(/[^a-z0-9]/g, "");
  assert(compact.length > 0, "session id must contain alphanumeric characters");
  const suffix = compact.slice(-(INSTANCE_NAME_LIMIT - 2));
  const name = `v-${suffix}`;
  assert(INSTANCE_PATTERN.test(name), "fresh instance name must be valid");
  assert(name.length <= INSTANCE_NAME_LIMIT, "fresh instance name must stay bounded");
  return name;
}

async function gitHeadRevision(root: string): Promise<string> {
  assert(root.length > 0, "git revision needs a root");
  const result = await runCapture(
    ["git", "-C", root, "rev-parse", "--short=12", "HEAD"],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (result.code !== 0) {
    return "nogit";
  }
  const rev = result.stdout.trim();
  return SHORT_REV_PATTERN.test(rev) ? rev : "nogit";
}

export async function resolveRepositoryRevision(
  root: string,
  requested: string | null,
): Promise<string> {
  assert(root.length > 0, "revision root must not be empty");
  const head = await gitHeadRevision(root);
  if (requested === null || requested === "HEAD") {
    return head;
  }
  const trimmed = requested.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_REVISION_CHARS ||
    trimmed.startsWith("-") ||
    !REVISION_PATTERN.test(trimmed)
  ) {
    throw new FreshTargetError("revision must be a safe Git ref or commit id");
  }
  if (trimmed === "nogit") {
    if (head === "nogit") {
      return "nogit";
    }
    throw new FreshTargetError("nogit is not a valid revision for this repository");
  }
  if (head === "nogit") {
    throw new FreshTargetError("target root is not a Git repository; cannot resolve revision");
  }
  const result = await runCapture(
    ["git", "-C", root, "rev-parse", "--short=12", "--verify", `${trimmed}^{commit}`],
    { timeoutMs: GIT_TIMEOUT_MS },
  );
  if (result.code !== 0) {
    throw new FreshTargetError(`cannot resolve revision "${trimmed}"`);
  }
  const rev = result.stdout.trim();
  if (!SHORT_REV_PATTERN.test(rev)) {
    throw new FreshTargetError(`revision "${trimmed}" did not resolve to a commit`);
  }
  if (rev !== head) {
    throw new FreshTargetError(
      `revision ${trimmed} resolves to ${rev}, but target root HEAD is ${head}; ` +
        "use a worktree checked out at the revision under test",
    );
  }
  assert(rev === head, "resolved revision must match checked out target HEAD");
  assert(rev.length > 0, "resolved revision must not be empty");
  return rev;
}

export async function resolveFreshVerificationContext(
  rootInput: string,
  requestedRevision: string | null,
  modeInput: string | null,
): Promise<FreshVerificationContext> {
  assert(rootInput.length > 0, "fresh verification root must not be empty");
  const paths = targetPaths(rootInput);
  const manifest = readManifest(paths);
  const mode = resolveMode(manifest, modeInput);
  const expectedRevision = await resolveRepositoryRevision(paths.root, requestedRevision);
  const context: FreshVerificationContext = {
    root: paths.root,
    paths,
    manifest,
    expectedRevision,
    modeId: mode.id,
  };
  assert(context.expectedRevision.length > 0, "fresh verification needs a revision");
  assert(context.modeId.length > 0, "fresh verification needs a mode");
  return context;
}

interface PoolWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly signal: AbortSignal | null;
  readonly onAbort: (() => void) | null;
}

export class FreshTargetPool {
  readonly max: number;
  private active = 0;
  private readonly waiters: PoolWaiter[] = [];

  constructor(max = maxFreshTargets()) {
    assert(Number.isInteger(max), "fresh target pool max must be an integer");
    assert(max >= 1 && max <= FRESH_TARGETS_LIMIT, "fresh target pool max out of range");
    this.max = max;
  }

  get activeCount(): number {
    assert(this.active >= 0 && this.active <= this.max, "fresh target pool counter bounds");
    return this.active;
  }

  get waiterCount(): number {
    assert(this.waiters.length >= 0 && this.waiters.length <= FRESH_WAITERS_MAX, "waiter bounds");
    return this.waiters.length;
  }

  private removeWaiter(waiter: PoolWaiter): boolean {
    const index = this.waiters.indexOf(waiter);
    if (index === -1) {
      return false;
    }
    this.waiters.splice(index, 1);
    clearTimeout(waiter.timer);
    if (waiter.signal !== null && waiter.onAbort !== null) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    return true;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) {
      throw new Error("session stopped");
    }
    if (this.active < this.max) {
      this.active += 1;
      assert(this.active <= this.max, "fresh target slots must stay bounded");
      return;
    }
    if (this.waiters.length >= FRESH_WAITERS_MAX) {
      throw new FreshTargetError("fresh target wait queue is full");
    }
    await new Promise<void>((resolve, reject) => {
      let waiter: PoolWaiter;
      const timer = setTimeout(() => {
        if (this.removeWaiter(waiter)) {
          waiter.reject(new FreshTargetError("timed out waiting for a fresh target slot"));
        }
      }, FRESH_WAIT_MS);
      const abortHandler = (): void => {
        if (this.removeWaiter(waiter)) {
          waiter.reject(new Error("session stopped"));
        }
      };
      waiter = {
        resolve,
        reject,
        timer,
        signal: signal ?? null,
        onAbort: signal === undefined ? null : abortHandler,
      };
      if (signal !== undefined) {
        signal.addEventListener("abort", abortHandler, { once: true });
      }
      this.waiters.push(waiter);
      assert(this.waiters.length <= FRESH_WAITERS_MAX, "fresh target waiter queue bounded");
      assert(this.active <= this.max, "fresh target slots bounded while waiting");
    });
  }

  release(): void {
    assert(this.active >= 1, "cannot release an unused fresh target slot");
    const waiter = this.waiters.shift();
    if (waiter === undefined) {
      this.active -= 1;
      assert(this.active >= 0, "fresh target active count must not go negative");
      return;
    }
    clearTimeout(waiter.timer);
    if (waiter.signal !== null && waiter.onAbort !== null) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    assert(this.active <= this.max, "fresh target slot handed directly to waiter");
    waiter.resolve();
  }
}

function assertBinding(
  context: FreshVerificationContext,
  name: string,
  state: InstanceState,
  built: BuildResult,
): TargetBinding {
  assert(state.name === name, "fresh target state name must match request");
  if (state.targetId !== context.manifest.id) {
    throw new FreshTargetError(`target id mismatch: ${state.targetId}`);
  }
  if (state.rev !== context.expectedRevision) {
    throw new FreshTargetError(
      `revision mismatch: expected ${context.expectedRevision}, got ${state.rev}`,
    );
  }
  if (state.targetMode !== context.modeId) {
    throw new FreshTargetError(
      `mode mismatch: expected ${context.modeId}, got ${state.targetMode}`,
    );
  }
  if (state.entryUrl?.startsWith("http://127.0.0.1:") === false) {
    throw new FreshTargetError(`target entry URL must be loopback, got ${state.entryUrl}`);
  }
  if (context.manifest.build.kind === "dockerfile") {
    if (built.imageId === null || state.imageId !== built.imageId) {
      throw new FreshTargetError("image mismatch between build result and started instance");
    }
  }
  const binding: TargetBinding = {
    fresh: true,
    instance: state.name,
    entryUrl: state.entryUrl,
    mode: state.targetMode,
    revision: state.rev,
    imageId: state.imageId,
    imageFingerprint: state.imageFingerprint,
  };
  assert(binding.revision.length > 0, "binding revision must not be empty");
  assert(binding.entryUrl !== "", "binding URL must not be empty");
  return binding;
}

export class FreshTargetOrchestrator implements FreshTargetProvisioner {
  private readonly pool: FreshTargetPool;
  private readonly builds = new Map<string, Promise<BuildResult>>();

  constructor(maxFresh = maxFreshTargets()) {
    this.pool = new FreshTargetPool(maxFresh);
  }

  get activeTargets(): number {
    return this.pool.activeCount;
  }

  get maxTargets(): number {
    return this.pool.max;
  }

  private buildOnce(
    paths: TargetPaths,
    manifest: TargetManifest,
    expectedRevision: string,
  ): Promise<BuildResult> {
    const key = `${paths.root}:${manifest.id}:${expectedRevision}`;
    const existing = this.builds.get(key);
    if (existing !== undefined) {
      return existing;
    }
    if (this.builds.size >= BUILD_CACHE_MAX) {
      const oldest = this.builds.keys().next().value;
      if (oldest !== undefined) {
        this.builds.delete(oldest);
      }
    }
    const promise = buildTarget(paths, manifest)
      .then((result) => {
        if (result.rev !== expectedRevision) {
          throw new FreshTargetError(
            `built revision ${result.rev} does not match expected ${expectedRevision}`,
          );
        }
        return result;
      })
      .catch((error: unknown) => {
        this.builds.delete(key);
        throw error;
      });
    this.builds.set(key, promise);
    assert(this.builds.size <= BUILD_CACHE_MAX, "build cache must stay bounded");
    return promise;
  }

  async provision(
    sessionId: string,
    context: FreshVerificationContext,
    signal?: AbortSignal,
  ): Promise<FreshTargetLease> {
    const name = freshInstanceName(sessionId);
    await this.pool.acquire(signal);
    let leased = false;
    let stateName: string | null = null;
    try {
      if (readInstanceState(context.paths, name) !== null) {
        await downTarget(context.paths, context.manifest, { name, all: false });
      }
      const built = await this.buildOnce(context.paths, context.manifest, context.expectedRevision);
      if (signal?.aborted === true) {
        throw new Error("session stopped");
      }
      const up = await upTarget(context.paths, context.manifest, {
        name,
        port: null,
        skipBuild: true,
        mode: context.modeId,
        rev: context.expectedRevision,
      });
      stateName = up.state.name;
      const binding = assertBinding(context, name, up.state, built);
      const paths = context.paths;
      const manifest = context.manifest;
      let released = false;
      leased = true;
      return {
        binding,
        release: async (): Promise<void> => {
          if (released) {
            return;
          }
          released = true;
          assert(released, "lease release must be idempotent");
          let failure: unknown = null;
          try {
            if (readInstanceState(paths, name) !== null) {
              await downTarget(paths, manifest, { name, all: false });
            }
          } catch (error) {
            failure = error;
          } finally {
            this.pool.release();
          }
          if (failure !== null) {
            throw new Error(`fresh target cleanup failed: ${errorMessage(failure)}`);
          }
        },
      };
    } catch (error) {
      if (stateName !== null) {
        try {
          await downTarget(context.paths, context.manifest, { name: stateName, all: false });
        } catch (cleanupError) {
          void cleanupError;
        }
      }
      throw error;
    } finally {
      if (!leased) {
        this.pool.release();
      }
    }
  }
}
