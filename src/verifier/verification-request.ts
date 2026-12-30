import { assert } from "../manifest.ts";
import { ArmPolicyError, parseDiscoveryArms, type DiscoveryArm } from "../core/arms.ts";
import type {
  BrowserEngineName,
  VerificationKind,
  VerificationRequest,
} from "../server/types.ts";
import {
  BROWSER_ENGINES,
  SHELL_BACKENDS,
  assertBrowserEngine,
  type ShellBackend,
} from "./contracts.ts";

export class VerificationRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerificationRequestError";
  }
}

export interface ParsedVerificationRequest {
  readonly provided: boolean;
  readonly kind: VerificationKind;
  readonly requestedRevision: string | null;
  readonly base: string | null;
  readonly freshTargets: boolean;
  readonly resetPolicy: "fresh";
  readonly mode: string | null;
  readonly browserEngine: BrowserEngineName;
  readonly shellEnabled: boolean | null;
  readonly shellDriver: ShellBackend;
  readonly faultPlan: string | null;
  readonly discoveryArms: readonly DiscoveryArm[] | null;
}

const KINDS: readonly VerificationKind[] = ["bootstrap", "commit", "pr", "explore"];
const TOP_KEYS = new Set([
  "kind",
  "revision",
  "base",
  "freshTargets",
  "resetPolicy",
  "mode",
  "discoveryArms",
  "driverConfig",
]);
const DRIVER_KEYS = new Set(["browser", "shell", "faults"]);
const BROWSER_KEYS = new Set(["driver", "engine"]);
const SHELL_KEYS = new Set(["driver", "enabled"]);
const FAULTS_KEYS = new Set(["plan"]);
const PLAN_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const BASE_PATTERN = /^[A-Za-z0-9._/@{}^~-]{1,100}$/;
const REVISION_PATTERN = /^[A-Za-z0-9._/@{}^~-]{1,100}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(record: Record<string, unknown>, keys: Set<string>, label: string): void {
  assert(keys.size > 0, "known key set must not be empty");
  for (const key of Object.keys(record)) {
    if (!keys.has(key)) {
      throw new VerificationRequestError(`${label}: unknown key "${key}"`);
    }
  }
}

function parseRevision(raw: unknown, label: string): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (
    typeof raw !== "string" ||
    raw.trim().length === 0 ||
    raw.length > 100 ||
    raw.startsWith("-") ||
    !REVISION_PATTERN.test(raw.trim())
  ) {
    throw new VerificationRequestError(`${label} must be a safe Git revision`);
  }
  return raw.trim();
}

function parseBase(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (
    typeof raw !== "string" ||
    raw.trim().length === 0 ||
    raw.length > 100 ||
    raw.startsWith("-") ||
    !BASE_PATTERN.test(raw.trim())
  ) {
    throw new VerificationRequestError("base must be a safe Git ref");
  }
  return raw.trim();
}

function parseDriverConfig(raw: unknown): {
  readonly browserEngine: BrowserEngineName;
  readonly shellEnabled: boolean | null;
  readonly shellDriver: ShellBackend;
  readonly faultPlan: string | null;
} {
  if (raw === undefined || raw === null) {
    return {
      browserEngine: "chromium",
      shellEnabled: null,
      shellDriver: "target-exec",
      faultPlan: null,
    };
  }
  if (!isRecord(raw)) {
    throw new VerificationRequestError("verification.driverConfig must be an object");
  }
  assertKnownKeys(raw, DRIVER_KEYS, "driverConfig");
  let browserEngine: BrowserEngineName = "chromium";
  const rawBrowser = raw["browser"];
  if (rawBrowser !== undefined && rawBrowser !== null) {
    if (!isRecord(rawBrowser)) {
      throw new VerificationRequestError("driverConfig.browser must be an object");
    }
    assertKnownKeys(rawBrowser, BROWSER_KEYS, "driverConfig.browser");
    if (rawBrowser["driver"] !== undefined && rawBrowser["driver"] !== "playwright") {
      throw new VerificationRequestError("browser driver must be playwright");
    }
    if (rawBrowser["engine"] !== undefined) {
      let engine: string;
      try {
        engine = assertBrowserEngine(rawBrowser["engine"]);
      } catch (error) {
        throw new VerificationRequestError(
          error instanceof Error ? error.message : String(error),
        );
      }
      if (!BROWSER_ENGINES.includes(engine as BrowserEngineName)) {
        throw new VerificationRequestError("browser engine must be supported");
      }
      browserEngine = engine as BrowserEngineName;
    }
  }
  let shellEnabled: boolean | null = null;
  let shellDriver: ShellBackend = "target-exec";
  const rawShell = raw["shell"];
  if (rawShell !== undefined && rawShell !== null) {
    if (!isRecord(rawShell)) {
      throw new VerificationRequestError("driverConfig.shell must be an object");
    }
    assertKnownKeys(rawShell, SHELL_KEYS, "driverConfig.shell");
    if (rawShell["driver"] !== undefined) {
      if (
        typeof rawShell["driver"] !== "string" ||
        !SHELL_BACKENDS.includes(rawShell["driver"] as ShellBackend)
      ) {
        throw new VerificationRequestError(
          "shell driver must be target-exec or remote-http",
        );
      }
      shellDriver = rawShell["driver"] as ShellBackend;
    }
    if (rawShell["enabled"] !== undefined) {
      if (typeof rawShell["enabled"] !== "boolean") {
        throw new VerificationRequestError("driverConfig.shell.enabled must be a boolean");
      }
      shellEnabled = rawShell["enabled"];
    }
  }
  let faultPlan: string | null = null;
  const rawFaults = raw["faults"];
  if (rawFaults !== undefined && rawFaults !== null) {
    if (!isRecord(rawFaults)) {
      throw new VerificationRequestError("driverConfig.faults must be an object");
    }
    assertKnownKeys(rawFaults, FAULTS_KEYS, "driverConfig.faults");
    const rawPlan = rawFaults["plan"];
    if (rawPlan !== undefined && rawPlan !== null) {
      if (typeof rawPlan !== "string" || !PLAN_PATTERN.test(rawPlan)) {
        throw new VerificationRequestError("driverConfig.faults.plan must be a safe plan id");
      }
      faultPlan = rawPlan;
    }
  }
  assert(BROWSER_ENGINES.includes(browserEngine), "parsed browser engine must be supported");
  assert(SHELL_BACKENDS.includes(shellDriver), "parsed shell driver must be supported");
  assert(faultPlan === null || PLAN_PATTERN.test(faultPlan), "parsed fault plan must be safe");
  return { browserEngine, shellEnabled, shellDriver, faultPlan };
}

export function parseVerificationRequest(raw: unknown): ParsedVerificationRequest {
  if (raw === undefined || raw === null) {
    return {
      provided: false,
      kind: "explore",
      requestedRevision: null,
      base: null,
      freshTargets: false,
      resetPolicy: "fresh",
      mode: null,
      browserEngine: "chromium",
      shellEnabled: null,
      shellDriver: "target-exec",
      faultPlan: null,
      discoveryArms: null,
    };
  }
  if (!isRecord(raw)) {
    throw new VerificationRequestError("verification must be an object");
  }
  assertKnownKeys(raw, TOP_KEYS, "verification");
  const kindRaw = raw["kind"] ?? "explore";
  if (typeof kindRaw !== "string" || !KINDS.includes(kindRaw as VerificationKind)) {
    throw new VerificationRequestError(
      "verification.kind must be bootstrap, commit, pr or explore",
    );
  }
  const kind = kindRaw as VerificationKind;
  const rawFresh = raw["freshTargets"];
  if (rawFresh !== undefined && typeof rawFresh !== "boolean") {
    throw new VerificationRequestError("verification.freshTargets must be a boolean");
  }
  const freshTargets = rawFresh === undefined ? kind !== "explore" : rawFresh;
  if (kind !== "explore" && !freshTargets) {
    throw new VerificationRequestError(
      "bootstrap, commit and pr verifications require freshTargets: true",
    );
  }
  const resetPolicyRaw = raw["resetPolicy"] ?? "fresh";
  if (resetPolicyRaw !== "fresh") {
    throw new VerificationRequestError('verification.resetPolicy must be "fresh"');
  }
  const modeRaw = raw["mode"];
  let mode: string | null = null;
  if (modeRaw !== undefined && modeRaw !== null) {
    if (typeof modeRaw !== "string" || !MODE_PATTERN.test(modeRaw)) {
      throw new VerificationRequestError("verification.mode must be a safe mode id");
    }
    mode = modeRaw;
  }
  let discoveryArms: readonly DiscoveryArm[] | null = null;
  try {
    discoveryArms = parseDiscoveryArms(raw["discoveryArms"]);
  } catch (error) {
    if (error instanceof ArmPolicyError) {
      throw new VerificationRequestError(error.message);
    }
    throw error;
  }
  const driver = parseDriverConfig(raw["driverConfig"]);
  const parsed: ParsedVerificationRequest = {
    provided: true,
    kind,
    requestedRevision: parseRevision(raw["revision"], "verification.revision"),
    base: parseBase(raw["base"]),
    freshTargets,
    resetPolicy: "fresh",
    mode,
    browserEngine: driver.browserEngine,
    shellEnabled: driver.shellEnabled,
    shellDriver: driver.shellDriver,
    faultPlan: driver.faultPlan,
    discoveryArms,
  };
  assert(parsed.kind.length > 0, "parsed verification kind must exist");
  assert(parsed.resetPolicy === "fresh", "parsed reset policy must be fresh");
  assert(SHELL_BACKENDS.includes(parsed.shellDriver), "parsed shell backend must be supported");
  return parsed;
}

export function verificationFromRecord(
  verification: VerificationRequest | null | undefined,
): ParsedVerificationRequest {
  return parseVerificationRequest(verification);
}
