import { assert } from "../manifest.ts";
import type { BrowserSnapshot } from "../server/types.ts";
import type { BrowserDetectors, HttpOracleResponse } from "./oracle.ts";
import type { DeadlineView } from "../core/time-budget.ts";

export const BROWSER_ENGINES = ["chromium", "firefox", "webkit"] as const;
export type BrowserEngine = (typeof BROWSER_ENGINES)[number];

export const BROWSER_ACTIONS = [
  "snapshot",
  "click",
  "type",
  "press",
  "navigate",
  "scroll",
  "resize",
  "back",
  "reload",
] as const;
export type BrowserActionName = (typeof BROWSER_ACTIONS)[number];

export const SHELL_ACTIONS = ["exec"] as const;
export type ShellActionName = (typeof SHELL_ACTIONS)[number];

export const SHELL_BACKENDS = ["target-exec", "remote-http"] as const;
export type ShellBackend = (typeof SHELL_BACKENDS)[number];

export const DRIVER_KINDS = ["browser", "shell"] as const;
export type DriverKind = (typeof DRIVER_KINDS)[number];

export const DRIVER_LIFECYCLE_STATES = ["created", "active", "closed"] as const;
export type DriverLifecycleState = (typeof DRIVER_LIFECYCLE_STATES)[number];

export const SHELL_COMMAND_CHARS_MAX = 2_000;
export const SHELL_CALLS_MAX = 30;
export const SHELL_TIMEOUT_MIN_MS = 1_000;
export const SHELL_TIMEOUT_MAX_MS = 60_000;
export const SHELL_TIMEOUT_DEFAULT_MS = 20_000;
export const SHELL_TOTAL_MS_MAX = 120_000;
export const SHELL_OUTPUT_CHARS_MAX = 16_000;
export const SHELL_ARTIFACT_BYTES_MAX = 32_768;
export const SHELL_SERVICES_MAX = 16;

export interface DriverDescriptor {
  readonly id: string;
  readonly kind: DriverKind;
  readonly version: string;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface DriverObservation {
  readonly ok: boolean;
  readonly summary: string;
  readonly error: string | null;
  readonly text: string;
  readonly durationMs: number;
}

export interface BrowserToolArtifacts {
  readonly video: string | null;
  readonly trace: string | null;
}

export type BrowserStability = "settled" | "loading" | "never_settled";

export interface BrowserObservation extends DriverObservation {
  readonly screenshot: string | null;
  readonly snapshot: BrowserSnapshot | null;
  readonly stability?: BrowserStability;
}

export interface BrowserCapability {
  readonly descriptor: DriverDescriptor;
  launch(deadline?: DeadlineView): Promise<BrowserSnapshot>;
  execute(
    name: string,
    args: Record<string, unknown>,
    stepSeq: number,
    deadline?: DeadlineView,
  ): Promise<BrowserObservation>;
  close(): Promise<BrowserToolArtifacts>;
  cancel?(): Promise<void>;
  blockedCount(): number;
  errorCount(): number;
  detectors(): BrowserDetectors;
  probeHttp?(path: string): Promise<HttpOracleResponse | null>;
  networkPaths?(): readonly string[];
  lifecycleState(): DriverLifecycleState;
}

export interface ShellObservation extends DriverObservation {
  readonly callId: string;
  readonly service: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly artifact: string | null;
}

export interface ShellCapability {
  readonly descriptor: DriverDescriptor;
  start(): void;
  execute(
    action: string,
    args: Record<string, unknown>,
    callSeq: number,
    deadline?: DeadlineView,
    signal?: AbortSignal,
  ): Promise<ShellObservation>;
  close(): Promise<void>;
  cancel?(): Promise<void>;
  lifecycleState(): DriverLifecycleState;
}

export interface RoleLoginSpec {
  readonly path: string;
  readonly usernameSelector: string;
  readonly passwordSelector: string;
  readonly submitSelector: string;
  readonly successPath: string | null;
}

export interface RoleCredentials {
  readonly username: string;
  readonly password: string;
}

export interface AuthObservation {
  readonly ok: boolean;
  readonly summary: string;
  readonly error: string | null;
  readonly screenshot: string | null;
  readonly snapshot: BrowserSnapshot | null;
}

export interface AuthCapability {
  login(spec: RoleLoginSpec, credentials: RoleCredentials): Promise<AuthObservation>;
}

export interface DriverSet {
  readonly browser: BrowserCapability | null;
  readonly shell: ShellCapability | null;
}

export class DriverLifecycle {
  private state: DriverLifecycleState = "created";

  get current(): DriverLifecycleState {
    assert(DRIVER_LIFECYCLE_STATES.includes(this.state), "driver lifecycle state must be valid");
    return this.state;
  }

  activate(): void {
    assert(this.state === "created", "driver can only activate from created state");
    assert(DRIVER_LIFECYCLE_STATES.includes("active"), "active state must be declared");
    this.state = "active";
  }

  close(): boolean {
    if (this.state === "closed") {
      assert(this.current === "closed", "closed driver lifecycle must agree");
      return false;
    }
    assert(this.transitionAllowed(this.state, "closed"), "driver close transition must be legal");
    assert(this.current === this.state, "driver lifecycle must remain consistent");
    this.state = "closed";
    return true;
  }

  assertActive(): void {
    assert(this.state === "active", "driver must be active");
    assert(this.current === "active", "driver lifecycle current must agree");
  }

  transitionAllowed(from: DriverLifecycleState, to: DriverLifecycleState): boolean {
    assert(DRIVER_LIFECYCLE_STATES.includes(from), "source lifecycle state must be valid");
    assert(DRIVER_LIFECYCLE_STATES.includes(to), "target lifecycle state must be valid");
    if (from === "created") {
      return to === "active" || to === "closed";
    }
    if (from === "active") {
      return to === "closed";
    }
    return false;
  }
}

const DESCRIPTOR_ID_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,79}$/;
const DESCRIPTOR_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const MAX_DESCRIPTOR_METADATA_KEYS = 16;
const MAX_DESCRIPTOR_VALUE_CHARS = 200;

function assertDescriptorMetadata(metadata: Readonly<Record<string, string>>): void {
  const entries = Object.entries(metadata);
  assert(entries.length <= MAX_DESCRIPTOR_METADATA_KEYS, "descriptor metadata must stay bounded");
  for (const [key, value] of entries) {
    assert(DESCRIPTOR_ID_PATTERN.test(key), "descriptor metadata key must be simple");
    assert(value.length <= MAX_DESCRIPTOR_VALUE_CHARS, "descriptor metadata value must be bounded");
  }
}

export function createDriverDescriptor(
  id: string,
  kind: DriverKind,
  version: string,
  metadata: Readonly<Record<string, string>> = {},
): DriverDescriptor {
  assert(DESCRIPTOR_ID_PATTERN.test(id), "driver descriptor id must be valid");
  assert(DRIVER_KINDS.includes(kind), "driver descriptor kind must be valid");
  assert(DESCRIPTOR_VERSION_PATTERN.test(version), "driver descriptor version must be valid");
  assertDescriptorMetadata(metadata);
  const descriptor: DriverDescriptor = { id, kind, version, metadata: { ...metadata } };
  assert(descriptor.id === id, "descriptor id must round-trip");
  assert(descriptor.kind === kind, "descriptor kind must round-trip");
  return descriptor;
}

export function createBrowserDescriptor(
  engine: BrowserEngine,
  version: string,
): DriverDescriptor {
  assert(BROWSER_ENGINES.includes(engine), "browser engine must be declared");
  assert(version.length > 0, "browser driver version must not be empty");
  const descriptor = createDriverDescriptor(
    `playwright:${engine}`,
    "browser",
    version,
    { engine, provider: "playwright" },
  );
  assert(descriptor.metadata["engine"] === engine, "browser descriptor must record engine");
  return descriptor;
}

export function assertBrowserEngine(value: unknown): BrowserEngine {
  if (typeof value !== "string" || !BROWSER_ENGINES.includes(value as BrowserEngine)) {
    throw new Error(`browser engine must be one of ${BROWSER_ENGINES.join(", ")}`);
  }
  assert(BROWSER_ENGINES.includes(value as BrowserEngine), "browser engine must be valid");
  assert(value.length > 0, "browser engine must be non-empty");
  return value as BrowserEngine;
}

export function assertBrowserAction(value: unknown): BrowserActionName {
  if (typeof value !== "string" || !BROWSER_ACTIONS.includes(value as BrowserActionName)) {
    throw new Error(`unknown browser action`);
  }
  assert(BROWSER_ACTIONS.includes(value as BrowserActionName), "browser action must be declared");
  assert(value.length > 0, "browser action must be non-empty");
  return value as BrowserActionName;
}

export function assertShellAction(value: unknown): ShellActionName {
  if (typeof value !== "string" || !SHELL_ACTIONS.includes(value as ShellActionName)) {
    throw new Error("unknown shell action");
  }
  assert(SHELL_ACTIONS.includes(value as ShellActionName), "shell action must be declared");
  assert(value.length > 0, "shell action must be non-empty");
  return value as ShellActionName;
}
