import { z } from "zod";
import { assert } from "../manifest.ts";
import type { DeadlineView } from "../core/time-budget.ts";
import {
  DriverLifecycle,
  SHELL_OUTPUT_CHARS_MAX,
  SHELL_TIMEOUT_MAX_MS,
  SHELL_TIMEOUT_MIN_MS,
  assertShellAction,
  createDriverDescriptor,
  type DriverDescriptor,
  type DriverLifecycleState,
  type ShellCapability,
  type ShellObservation,
} from "./contracts.ts";
import { readBoundedHttpBody } from "./http-oracle.ts";
import type { VerificationProfile } from "./profile.ts";
import {
  buildShellObservation,
  invalidObservation,
  parseShellArgs,
  truncate,
  type ParsedShellArgs,
} from "./shell-driver.ts";

export interface RemoteShellDriverOptions {
  readonly profile: VerificationProfile;
  readonly artifactsDir: string;
  readonly endpoint: string;
  readonly fetchImpl?: typeof fetch;
}

const ENDPOINT_MAX_CHARS = 500;
const JSON_BODY_CHARS_MAX = 65_536;
const JSON_BODY_BYTES_MAX = 131_072;
const REMOTE_TIMEOUT_GRACE_MS = 5_000;
const MAX_ERROR_CHARS = 500;
const REMOTE_RESPONSE_SCHEMA = z
  .object({
    exitCode: z.number().int().min(-1).max(255),
    stdout: z.string().max(SHELL_OUTPUT_CHARS_MAX),
    stderr: z.string().max(SHELL_OUTPUT_CHARS_MAX),
    timedOut: z.boolean(),
    truncated: z.boolean(),
  })
  .strict();

function resolveEndpoint(raw: string): URL {
  assert(raw.length > 0, "remote shell endpoint must not be empty");
  if (raw.length > ENDPOINT_MAX_CHARS) {
    throw new Error(`remote shell endpoint exceeds ${ENDPOINT_MAX_CHARS} characters`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("remote shell endpoint must be a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("remote shell endpoint must use http or https");
  }
  assert(url.toString().length <= ENDPOINT_MAX_CHARS, "remote shell endpoint must stay bounded");
  assert(url.host.length > 0, "remote shell endpoint must have a host");
  return url;
}

function remoteErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  assert(raw.length >= 0, "remote error message length must be non-negative");
  return truncate(raw, MAX_ERROR_CHARS);
}

export class RemoteShellDriver implements ShellCapability {
  readonly descriptor: DriverDescriptor;
  private readonly profile: VerificationProfile;
  private readonly artifactsDir: string;
  private readonly endpoint: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly lifecycle = new DriverLifecycle();
  private activeController: AbortController | null = null;

  constructor(options: RemoteShellDriverOptions) {
    assert(options.profile.shell.enabled, "remote shell driver requires an enabled profile");
    assert(options.artifactsDir.length > 0, "remote shell driver needs an artifacts directory");
    this.profile = options.profile;
    this.artifactsDir = options.artifactsDir;
    this.endpoint = resolveEndpoint(options.endpoint);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.descriptor = createDriverDescriptor("remote-exec:http", "shell", "1", {
      endpoint_host: this.endpoint.host.slice(0, 200),
      allowed_services: String(this.profile.shell.allowedServices.length),
    });
    assert(this.descriptor.kind === "shell", "remote shell descriptor kind must be shell");
    assert(this.profile.shell.allowedServices.length >= 1, "remote shell needs allowed services");
  }

  start(): void {
    assert(this.profile.shell.enabled, "remote shell driver can start only when enabled");
    this.lifecycle.activate();
  }

  lifecycleState(): DriverLifecycleState {
    return this.lifecycle.current;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const token = process.env["REPLAY_REMOTE_RUNNER_TOKEN"];
    if (typeof token === "string" && token.length > 0 && token.length <= 500) {
      headers["authorization"] = `Bearer ${token}`;
    }
    assert(headers["content-type"] === "application/json", "remote shell needs json content type");
    return headers;
  }

  private async runRemote(
    parsed: ParsedShellArgs,
    callSeq: number,
    deadline?: DeadlineView,
    signal?: AbortSignal,
  ): Promise<ShellObservation> {
    assert(callSeq >= 1, "remote shell call sequence must be positive");
    const startedAt = performance.now();
    const remaining = deadline === undefined
      ? parsed.timeoutMs
      : deadline.sliceMs(parsed.timeoutMs, 1);
    if (remaining <= 0) {
      return invalidObservation(callSeq, parsed.service, "shell deadline reached");
    }
    if (remaining < SHELL_TIMEOUT_MIN_MS) {
      return invalidObservation(callSeq, parsed.service, "shell deadline below minimum slice");
    }
    const timeoutMs = Math.max(SHELL_TIMEOUT_MIN_MS, Math.min(parsed.timeoutMs, remaining));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs + REMOTE_TIMEOUT_GRACE_MS);
    const onAbort = (): void => controller.abort();
    if (signal?.aborted === true) controller.abort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    this.activeController = controller;
    try {
      const response = await this.fetchImpl(this.endpoint.toString(), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          action: "exec",
          service: parsed.service,
          command: parsed.command,
          timeoutMs,
          outputCharsMax: SHELL_OUTPUT_CHARS_MAX,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`remote runner returned HTTP ${response.status}`);
      }
      const rawBody = await readBoundedHttpBody(
        response,
        JSON_BODY_CHARS_MAX,
        JSON_BODY_BYTES_MAX,
      );
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawBody);
      } catch {
        throw new Error("remote runner returned invalid JSON");
      }
      const parsedResponse = REMOTE_RESPONSE_SCHEMA.safeParse(decoded);
      if (!parsedResponse.success) {
        throw new Error("remote runner response failed schema validation");
      }
      const data = parsedResponse.data;
      if (data.stdout.length + data.stderr.length > SHELL_OUTPUT_CHARS_MAX) {
        throw new Error("remote runner output exceeds the combined output limit");
      }
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      assert(durationMs >= 0, "remote shell duration must be non-negative");
      assert(data.exitCode >= -1 && data.exitCode <= 255, "remote exit code out of range");
      return buildShellObservation(
        parsed,
        callSeq,
        {
          exitCode: data.exitCode,
          stdout: data.stdout,
          stderr: data.stderr,
          timedOut: data.timedOut,
          truncated: data.truncated,
          durationMs,
        },
        this.artifactsDir,
        parsed.command,
      );
    } catch (error) {
      return invalidObservation(callSeq, parsed.service, remoteErrorMessage(error));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (this.activeController === controller) this.activeController = null;
    }
  }

  async execute(
    action: string,
    args: Record<string, unknown>,
    callSeq: number,
    deadline?: DeadlineView,
    signal?: AbortSignal,
  ): Promise<ShellObservation> {
    assertShellAction(action);
    assert(callSeq >= 1, "remote shell call sequence must be positive");
    assert(this.lifecycle.current !== "created", "remote shell driver must start before execute");
    this.lifecycle.assertActive();
    const parsed = parseShellArgs(this.profile, args);
    if (parsed.parsed === null) {
      return invalidObservation(callSeq, parsed.service, parsed.error ?? "invalid shell arguments");
    }
    return this.runRemote(parsed.parsed, callSeq, deadline, signal);
  }

  async cancel(): Promise<void> {
    this.activeController?.abort();
  }

  async close(): Promise<void> {
    this.activeController?.abort();
    if (!this.lifecycle.close()) {
      assert(this.lifecycle.current === "closed", "closed remote shell must stay closed");
      return;
    }
    assert(this.lifecycle.current === "closed", "remote shell close must transition state");
  }
}
