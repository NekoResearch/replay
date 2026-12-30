import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TargetManifest } from "../manifest.ts";
import { assert } from "../manifest.ts";
import type { TargetPaths } from "../state.ts";
import {
  captureInTarget,
  type CaptureExecOptions,
  type CaptureExecResult,
} from "../target.ts";
import {
  DriverLifecycle,
  SHELL_ARTIFACT_BYTES_MAX,
  SHELL_COMMAND_CHARS_MAX,
  SHELL_OUTPUT_CHARS_MAX,
  SHELL_TIMEOUT_DEFAULT_MS,
  SHELL_TIMEOUT_MAX_MS,
  SHELL_TIMEOUT_MIN_MS,
  assertShellAction,
  createDriverDescriptor,
  type DriverDescriptor,
  type DriverLifecycleState,
  type ShellCapability,
  type ShellObservation,
} from "./contracts.ts";
import type { DeadlineView } from "../core/time-budget.ts";
import { shellServiceAllowed, type VerificationProfile } from "./profile.ts";

type CaptureExecFn = (
  paths: TargetPaths,
  manifest: TargetManifest,
  name: string,
  options: CaptureExecOptions,
) => Promise<CaptureExecResult>;

export interface TargetShellDriverOptions {
  readonly paths: TargetPaths;
  readonly manifest: TargetManifest;
  readonly instanceName: string;
  readonly profile: VerificationProfile;
  readonly artifactsDir: string;
  readonly capture?: CaptureExecFn;
}

const CALL_ID_PATTERN = /^shell-\d{4}$/;
export const MAX_SUMMARY_CHARS = 240;
export const MAX_ERROR_CHARS = 500;

export function truncate(value: string, limit: number): string {
  assert(limit > 0, "truncate limit must be positive");
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function callIdFor(callSeq: number): string {
  assert(Number.isInteger(callSeq), "shell call sequence must be an integer");
  assert(callSeq >= 1 && callSeq <= 9_999, "shell call sequence out of range");
  return `shell-${String(callSeq).padStart(4, "0")}`;
}

export function invalidObservation(
  callSeq: number,
  service: string,
  message: string,
): ShellObservation {
  assert(message.length > 0, "invalid shell observation needs a message");
  assert(callSeq >= 1, "invalid shell call sequence must be positive");
  return {
    ok: false,
    summary: "Shell call rejected",
    error: truncate(message, MAX_ERROR_CHARS),
    text: `Shell call rejected: ${truncate(message, MAX_ERROR_CHARS)}`,
    durationMs: 0,
    callId: callIdFor(callSeq),
    service,
    exitCode: -1,
    stdout: "",
    stderr: "",
    timedOut: false,
    truncated: false,
    artifact: null,
  };
}

export interface ParsedShellArgs {
  readonly command: string;
  readonly service: string;
  readonly timeoutMs: number;
}

export interface ParsedShellArgsResult {
  readonly parsed: ParsedShellArgs | null;
  readonly error: string | null;
  readonly service: string;
}

export function parseShellArgs(
  profile: VerificationProfile,
  args: unknown,
): ParsedShellArgsResult {
  assert(profile.version === 1, "shell profile version must be 1");
  if (!isPlainRecord(args)) {
    return { parsed: null, error: "shell arguments must be an object", service: "" };
  }
  const rawService = args["service"];
  const fallback = profile.shell.defaultService ?? "";
  const service = typeof rawService === "string" ? rawService : fallback;
  if (service.length === 0 || !shellServiceAllowed(profile, service)) {
    return { parsed: null, error: "shell service is not allowed by the profile", service };
  }
  const rawCommand = args["command"];
  if (typeof rawCommand !== "string") {
    return { parsed: null, error: "shell command must be a string", service };
  }
  if (rawCommand.trim().length === 0 || rawCommand.length > SHELL_COMMAND_CHARS_MAX) {
    return {
      parsed: null,
      error: `shell command must be 1 to ${SHELL_COMMAND_CHARS_MAX} characters`,
      service,
    };
  }
  if (rawCommand.includes("\u0000")) {
    return { parsed: null, error: "shell command must not contain NUL", service };
  }
  const rawTimeout = args["timeoutMs"];
  let timeoutMs = SHELL_TIMEOUT_DEFAULT_MS;
  if (rawTimeout !== undefined && rawTimeout !== null) {
    if (typeof rawTimeout !== "number" || !Number.isInteger(rawTimeout)) {
      return { parsed: null, error: "shell timeoutMs must be an integer", service };
    }
    if (rawTimeout < SHELL_TIMEOUT_MIN_MS || rawTimeout > SHELL_TIMEOUT_MAX_MS) {
      return {
        parsed: null,
        error: `shell timeoutMs must be in [${SHELL_TIMEOUT_MIN_MS}, ${SHELL_TIMEOUT_MAX_MS}]`,
        service,
      };
    }
    timeoutMs = rawTimeout;
  }
  assert(service.length > 0, "parsed shell service must be non-empty");
  assert(timeoutMs >= SHELL_TIMEOUT_MIN_MS && timeoutMs <= SHELL_TIMEOUT_MAX_MS, "timeout bounds");
  return { parsed: { command: rawCommand, service, timeoutMs }, error: null, service };
}

export function shellOutputText(result: CaptureExecResult, service: string): string {
  assert(service.length > 0, "shell output needs a service");
  assert(result.stdout.length + result.stderr.length <= SHELL_OUTPUT_CHARS_MAX, "shell output cap");
  const header = [
    `service: ${service}`,
    `exit code: ${result.code}`,
    `timed out: ${result.timedOut ? "yes" : "no"}`,
    `truncated: ${result.truncated ? "yes" : "no"}`,
    "",
    "stdout:",
    result.stdout || "(empty)",
    "",
    "stderr:",
    result.stderr || "(empty)",
  ];
  return header.join("\n");
}

export function writeShellArtifact(
  artifactsDir: string,
  callId: string,
  text: string,
): string | null {
  assert(artifactsDir.length > 0, "shell artifact dir must not be empty");
  assert(CALL_ID_PATTERN.test(callId), "shell call id must be canonical");
  const dir = join(artifactsDir, "shell");
  mkdirSync(dir, { recursive: true });
  const relative = `shell/${callId}.txt`;
  const file = join(artifactsDir, relative);
  const payload = `${text}\n`;
  assert(Buffer.byteLength(payload, "utf8") <= SHELL_ARTIFACT_BYTES_MAX, "shell artifact bounded");
  writeFileSync(file, payload);
  return relative;
}

export interface ShellExecOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly durationMs: number;
}

export function buildShellObservation(
  parsed: ParsedShellArgs,
  callSeq: number,
  outcome: ShellExecOutcome,
  artifactsDir: string,
  command: string,
): ShellObservation {
  assert(callSeq >= 1, "shell observation call sequence must be positive");
  assert(parsed.service.length > 0, "shell observation needs a service");
  assert(
    outcome.stdout.length + outcome.stderr.length <= SHELL_OUTPUT_CHARS_MAX,
    "shell observation output must stay bounded",
  );
  const callId = callIdFor(callSeq);
  const resultLike = {
    code: outcome.exitCode,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    timedOut: outcome.timedOut,
    truncated: outcome.truncated,
    durationMs: outcome.durationMs,
  };
  const text = shellOutputText(resultLike, parsed.service);
  const artifact = writeShellArtifact(artifactsDir, callId, text);
  assert(artifact === `shell/${callId}.txt`, "shell artifact path must round-trip");
  assert(outcome.durationMs >= 0, "shell observation duration must be non-negative");
  return {
    ok: !outcome.timedOut && outcome.exitCode === 0,
    summary: truncate(
      `shell ${command} -> exit ${outcome.exitCode}${outcome.timedOut ? " (timed out)" : ""}`,
      MAX_SUMMARY_CHARS,
    ),
    error: outcome.timedOut ? "shell command timed out" : null,
    text,
    durationMs: outcome.durationMs,
    callId,
    service: parsed.service,
    exitCode: outcome.exitCode,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    timedOut: outcome.timedOut,
    truncated: outcome.truncated,
    artifact,
  };
}

export class TargetShellDriver implements ShellCapability {
  readonly descriptor: DriverDescriptor;
  private readonly paths: TargetPaths;
  private readonly manifest: TargetManifest;
  private readonly instanceName: string;
  private readonly profile: VerificationProfile;
  private readonly artifactsDir: string;
  private readonly capture: CaptureExecFn;
  private readonly lifecycle = new DriverLifecycle();
  private activeController: AbortController | null = null;

  constructor(options: TargetShellDriverOptions) {
    assert(options.instanceName.length > 0, "shell driver needs an instance name");
    assert(options.profile.shell.enabled, "shell driver requires an enabled profile");
    assert(options.artifactsDir.length > 0, "shell driver needs an artifacts directory");
    this.paths = options.paths;
    this.manifest = options.manifest;
    this.instanceName = options.instanceName;
    this.profile = options.profile;
    this.artifactsDir = options.artifactsDir;
    this.capture = options.capture ?? captureInTarget;
    this.descriptor = createDriverDescriptor(
      `target-exec:${this.manifest.build.kind}`,
      "shell",
      "1",
      {
        target_id: this.manifest.id,
        allowed_services: String(this.profile.shell.allowedServices.length),
      },
    );
    assert(this.descriptor.kind === "shell", "shell driver descriptor kind must be shell");
    assert(this.profile.shell.allowedServices.length >= 1, "shell profile needs services");
  }

  start(): void {
    assert(this.profile.shell.enabled, "shell driver can start only when enabled");
    this.lifecycle.activate();
  }

  lifecycleState(): DriverLifecycleState {
    return this.lifecycle.current;
  }

  private async runCapture(
    parsed: ParsedShellArgs,
    callSeq: number,
    deadline?: DeadlineView,
    signal?: AbortSignal,
  ): Promise<ShellObservation> {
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
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = (): void => controller.abort();
    if (signal?.aborted === true) controller.abort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    this.activeController = controller;
    let result: CaptureExecResult;
    try {
      result = await this.capture(this.paths, this.manifest, this.instanceName, {
        service: parsed.service,
        command: ["sh", "-c", parsed.command],
        timeoutMs,
        outputCharsMax: SHELL_OUTPUT_CHARS_MAX,
        signal: controller.signal,
      });
    } catch (error) {
      const message = truncate(error instanceof Error ? error.message : String(error), 500);
      assert(message.length > 0, "shell execution error must not be empty");
      return invalidObservation(callSeq, parsed.service, message);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (this.activeController === controller) this.activeController = null;
    }
    assert(result.stdout.length + result.stderr.length <= SHELL_OUTPUT_CHARS_MAX, "output bounded");
    return buildShellObservation(
      parsed,
      callSeq,
      {
        exitCode: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        truncated: result.truncated,
        durationMs: result.durationMs,
      },
      this.artifactsDir,
      parsed.command,
    );
  }

  async execute(
    action: string,
    args: Record<string, unknown>,
    callSeq: number,
    deadline?: DeadlineView,
    signal?: AbortSignal,
  ): Promise<ShellObservation> {
    assertShellAction(action);
    assert(callSeq >= 1, "shell call sequence must be positive");
    assert(this.lifecycle.current !== "created", "shell driver must start before execute");
    this.lifecycle.assertActive();
    const parsed = parseShellArgs(this.profile, args);
    if (parsed.parsed === null) {
      const message = parsed.error ?? "invalid shell arguments";
      assert(message.length > 0, "invalid shell args need a reason");
      return invalidObservation(callSeq, parsed.service, message);
    }
    return this.runCapture(parsed.parsed, callSeq, deadline, signal);
  }

  async cancel(): Promise<void> {
    this.activeController?.abort();
  }

  async close(): Promise<void> {
    this.activeController?.abort();
    if (!this.lifecycle.close()) {
      assert(this.lifecycle.current === "closed", "closed shell driver must stay closed");
      return;
    }
    assert(this.lifecycle.current === "closed", "shell driver close must transition state");
  }
}
