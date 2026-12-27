import { z } from "zod";
import { assert } from "../manifest.ts";
import type { TargetBinding } from "../server/types.ts";
import { readBoundedHttpBody } from "./http-oracle.ts";
import {
  FreshTargetPool,
  type FreshTargetLease,
  type FreshTargetProvisioner,
  type FreshVerificationContext,
} from "./orchestrator.ts";

export class RemoteRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteRunnerError";
  }
}

export interface RemoteFreshTargetConfig {
  readonly endpoint: string;
  readonly maxFresh?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

const ENDPOINT_MAX_CHARS = 500;
const REQUEST_TIMEOUT_DEFAULT_MS = 120_000;
const REQUEST_TIMEOUT_MAX_MS = 300_000;
const BODY_CHARS_MAX = 32_768;
const BODY_BYTES_MAX = 65_536;
const ERROR_CHARS_MAX = 400;
const INSTANCE_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RESPONSE_SCHEMA = z
  .object({
    instance: z.string().regex(INSTANCE_PATTERN),
    entryUrl: z.string().min(1).max(2_000),
    mode: z.string().min(1).max(40),
    revision: z.string().min(1).max(100),
    imageId: z.string().min(1).max(200).nullable().optional(),
    imageFingerprint: z.string().min(1).max(200).nullable().optional(),
  })
  .strict();

function runnerError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  assert(raw.length >= 0, "remote runner error length must be non-negative");
  return raw.length > ERROR_CHARS_MAX ? `${raw.slice(0, ERROR_CHARS_MAX)}...` : raw;
}

function resolveEndpoint(raw: string): URL {
  assert(raw.length > 0, "remote runner endpoint must not be empty");
  if (raw.length > ENDPOINT_MAX_CHARS) {
    throw new RemoteRunnerError(`remote runner endpoint exceeds ${ENDPOINT_MAX_CHARS} chars`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RemoteRunnerError("remote runner endpoint must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RemoteRunnerError("remote runner endpoint must use http or https");
  }
  assert(url.toString().length <= ENDPOINT_MAX_CHARS, "remote runner endpoint bounded");
  return url;
}

function resolveTimeout(raw: number | undefined): number {
  const value = raw ?? REQUEST_TIMEOUT_DEFAULT_MS;
  if (!Number.isInteger(value) || value < 1 || value > REQUEST_TIMEOUT_MAX_MS) {
    throw new RemoteRunnerError(`remote runner timeout must be 1 to ${REQUEST_TIMEOUT_MAX_MS} ms`);
  }
  assert(value > 0 && value <= REQUEST_TIMEOUT_MAX_MS, "remote runner timeout must be bounded");
  return value;
}

function runnerHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = process.env["REPLAY_TARGET_RUNNER_TOKEN"];
  if (typeof token === "string" && token.length > 0 && token.length <= 500) {
    headers["authorization"] = `Bearer ${token}`;
  }
  assert(headers["content-type"] === "application/json", "remote runner needs json type");
  return headers;
}

function bindingFromResponse(
  raw: unknown,
  context: FreshVerificationContext,
): TargetBinding {
  const parsed = RESPONSE_SCHEMA.safeParse(raw);
  if (!parsed.success) {
    throw new RemoteRunnerError("remote runner response failed validation");
  }
  const data = parsed.data;
  let entry: URL;
  try {
    entry = new URL(data.entryUrl);
  } catch {
    throw new RemoteRunnerError("remote runner entryUrl must be valid");
  }
  if (entry.protocol !== "http:" && entry.protocol !== "https:") {
    throw new RemoteRunnerError("remote runner entryUrl must use http or https");
  }
  if (data.revision !== context.expectedRevision) {
    throw new RemoteRunnerError(
      `remote runner revision mismatch: expected ${context.expectedRevision}, got ${data.revision}`,
    );
  }
  if (data.mode !== context.modeId) {
    throw new RemoteRunnerError(
      `remote runner mode mismatch: expected ${context.modeId}, got ${data.mode}`,
    );
  }
  assert(INSTANCE_PATTERN.test(data.instance), "remote runner instance must be valid");
  assert(entry.toString().length <= 2_000, "remote runner entryUrl must stay bounded");
  return {
    fresh: true,
    instance: data.instance,
    entryUrl: entry.toString(),
    mode: data.mode,
    revision: data.revision,
    imageId: data.imageId ?? null,
    imageFingerprint: data.imageFingerprint ?? null,
  };
}

async function fetchBounded(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetchImpl: typeof fetch,
): Promise<Response> {
  assert(url.length > 0, "remote runner request URL must not be empty");
  const isAborted = (): boolean => signal?.aborted === true;
  if (isAborted()) {
    throw new Error("session stopped");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = (): void => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (isAborted()) {
      throw new Error("session stopped");
    }
    return response;
  } catch (error) {
    if (isAborted()) {
      throw new Error("session stopped");
    }
    if (controller.signal.aborted) {
      throw new RemoteRunnerError(`remote runner timed out after ${timeoutMs} ms`);
    }
    throw new RemoteRunnerError(runnerError(error));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export class RemoteFreshTargetOrchestrator implements FreshTargetProvisioner {
  private readonly endpoint: URL;
  private readonly pool: FreshTargetPool;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: RemoteFreshTargetConfig) {
    this.endpoint = resolveEndpoint(config.endpoint);
    this.pool = new FreshTargetPool(config.maxFresh);
    this.timeoutMs = resolveTimeout(config.timeoutMs);
    this.fetchImpl = config.fetchImpl ?? fetch;
    assert(this.pool.max >= 1, "remote runner pool must allow at least one target");
    assert(this.timeoutMs > 0, "remote runner timeout must be positive");
  }

  get activeTargets(): number {
    return this.pool.activeCount;
  }

  get maxTargets(): number {
    return this.pool.max;
  }

  private instancesUrl(instance?: string): string {
    const base = this.endpoint.toString().replace(/\/+$/, "");
    if (instance === undefined) {
      return `${base}/instances`;
    }
    return `${base}/instances/${encodeURIComponent(instance)}`;
  }

  private async deleteInstance(instance: string): Promise<void> {
    const response = await fetchBounded(
      this.instancesUrl(instance),
      { method: "DELETE", headers: runnerHeaders() },
      this.timeoutMs,
      undefined,
      this.fetchImpl,
    );
    try {
      await response.body?.cancel();
    } catch {
      void response.status;
    }
    if (!response.ok) {
      throw new RemoteRunnerError(`remote runner delete returned HTTP ${response.status}`);
    }
  }

  async provision(
    sessionId: string,
    context: FreshVerificationContext,
    signal?: AbortSignal,
  ): Promise<FreshTargetLease> {
    assert(sessionId.length > 0, "remote runner provision needs a session id");
    assert(context.expectedRevision.length > 0, "remote runner provision needs a revision");
    await this.pool.acquire(signal);
    let leased = false;
    let created: string | null = null;
    try {
      const response = await fetchBounded(
        this.instancesUrl(),
        {
          method: "POST",
          headers: runnerHeaders(),
          body: JSON.stringify({
            sessionId,
            root: context.root,
            targetId: context.manifest.id,
            revision: context.expectedRevision,
            modeId: context.modeId,
          }),
        },
        this.timeoutMs,
        signal,
        this.fetchImpl,
      );
      if (!response.ok) {
        throw new RemoteRunnerError(`remote runner provision returned HTTP ${response.status}`);
      }
      const body = await readBoundedHttpBody(response, BODY_CHARS_MAX, BODY_BYTES_MAX);
      let decoded: unknown;
      try {
        decoded = JSON.parse(body);
      } catch {
        throw new RemoteRunnerError("remote runner returned invalid JSON");
      }
      if (typeof decoded === "object" && decoded !== null && !Array.isArray(decoded)) {
        const candidate = (decoded as Record<string, unknown>)["instance"];
        if (typeof candidate === "string" && INSTANCE_PATTERN.test(candidate)) {
          created = candidate;
        }
      }
      const binding = bindingFromResponse(decoded, context);
      created = binding.instance;
      let released = false;
      leased = true;
      assert(binding.fresh, "remote runner binding must be fresh");
      return {
        binding,
        release: async (): Promise<void> => {
          if (released) {
            return;
          }
          released = true;
          try {
            await this.deleteInstance(binding.instance);
          } finally {
            this.pool.release();
          }
        },
      };
    } catch (error) {
      if (created !== null) {
        try {
          await this.deleteInstance(created);
        } catch {
          void created;
        }
      }
      if (error instanceof RemoteRunnerError || error instanceof Error) {
        throw error;
      }
      throw new RemoteRunnerError(runnerError(error));
    } finally {
      if (!leased) {
        this.pool.release();
      }
    }
  }
}
