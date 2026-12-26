import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { assert } from "../manifest.ts";

export class VerificationProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerificationProfileError";
  }
}

export interface ShellProfile {
  readonly enabled: boolean;
  readonly defaultService: string | null;
  readonly allowedServices: readonly string[];
}

export interface VerificationProfile {
  readonly version: 1;
  readonly shell: ShellProfile;
}

const PROFILE_KEYS = new Set(["version", "shell"]);
const SHELL_KEYS = new Set(["enabled", "defaultService", "allowedServices"]);
const MAX_PROFILE_BYTES = 65_536;
const MAX_SERVICES = 16;
const SERVICE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const SECRET_KEY_PATTERN = /(secret|password|token|apikey|api_key|credential)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNoSecretKeys(value: unknown, path: string, depth = 0): void {
  assert(depth >= 0 && depth <= 8, "profile nesting must stay bounded");
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoSecretKeys(item, path, depth + 1);
    }
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key)) {
      throw new VerificationProfileError(`${path}.${key} must not embed secrets`);
    }
    assertNoSecretKeys(child, `${path}.${key}`, depth + 1);
  }
}

function parseAllowedServices(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SERVICES) {
    throw new VerificationProfileError(
      `shell.allowedServices must contain 1 to ${MAX_SERVICES} service names`,
    );
  }
  const services: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !SERVICE_PATTERN.test(item)) {
      throw new VerificationProfileError(
        "shell.allowedServices entries must match a safe service name",
      );
    }
    if (services.includes(item)) {
      throw new VerificationProfileError(`duplicate shell service: ${item}`);
    }
    services.push(item);
  }
  assert(services.length >= 1 && services.length <= MAX_SERVICES, "services count bounded");
  return services;
}

function parseShellProfile(raw: unknown): ShellProfile {
  if (raw === undefined) {
    return { enabled: false, defaultService: null, allowedServices: [] };
  }
  if (!isRecord(raw)) {
    throw new VerificationProfileError("shell must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!SHELL_KEYS.has(key)) {
      throw new VerificationProfileError(`shell: unknown key "${key}"`);
    }
  }
  if (raw["enabled"] !== undefined && typeof raw["enabled"] !== "boolean") {
    throw new VerificationProfileError("shell.enabled must be a boolean");
  }
  const enabled = raw["enabled"] === true;
  const allowedRaw = raw["allowedServices"];
  const allowedServices = allowedRaw === undefined ? [] : parseAllowedServices(allowedRaw);
  const defaultRaw = raw["defaultService"];
  let defaultService: string | null = null;
  if (defaultRaw !== undefined && defaultRaw !== null) {
    if (typeof defaultRaw !== "string" || !SERVICE_PATTERN.test(defaultRaw)) {
      throw new VerificationProfileError("shell.defaultService must be a safe service name");
    }
    defaultService = defaultRaw;
  }
  if (enabled) {
    if (allowedServices.length === 0) {
      throw new VerificationProfileError("shell.enabled requires shell.allowedServices");
    }
    if (defaultService === null) {
      defaultService = allowedServices[0] ?? null;
    }
    assert(defaultService !== null, "enabled shell needs a default service");
    if (!allowedServices.includes(defaultService)) {
      throw new VerificationProfileError(
        "shell.defaultService must be listed in shell.allowedServices",
      );
    }
  } else if (defaultService !== null && !allowedServices.includes(defaultService)) {
    throw new VerificationProfileError(
      "shell.defaultService must be listed in shell.allowedServices when present",
    );
  }
  const profile: ShellProfile = { enabled, defaultService, allowedServices };
  if (profile.enabled) {
    assert(profile.defaultService !== null, "enabled shell profile needs default service");
  }
  return profile;
}

export function parseVerificationProfile(raw: unknown): VerificationProfile {
  if (!isRecord(raw)) {
    throw new VerificationProfileError("verification profile must be a JSON object");
  }
  assertNoSecretKeys(raw, "profile");
  for (const key of Object.keys(raw)) {
    if (!PROFILE_KEYS.has(key)) {
      throw new VerificationProfileError(`profile: unknown key "${key}"`);
    }
  }
  if (raw["version"] !== 1) {
    throw new VerificationProfileError("verification profile version must be 1");
  }
  const shell = parseShellProfile(raw["shell"]);
  const profile: VerificationProfile = { version: 1, shell };
  assert(profile.version === 1, "profile version must stay 1");
  assert(profile.shell.enabled || profile.shell.defaultService === null, "disabled shell default");
  return profile;
}

export function verificationProfilePath(root: string): string {
  assert(root.length > 0, "target root must not be empty");
  const path = join(root, ".replay", "target", "verify.json");
  assert(path.endsWith("verify.json"), "profile path must end in verify.json");
  return path;
}

export function readVerificationProfile(root: string): VerificationProfile | null {
  assert(root.length > 0, "profile root must not be empty");
  const path = verificationProfilePath(root);
  if (!existsSync(path)) {
    return null;
  }
  const size = statSync(path).size;
  if (size > MAX_PROFILE_BYTES) {
    throw new VerificationProfileError(
      `verification profile exceeds ${MAX_PROFILE_BYTES} bytes`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new VerificationProfileError(`verification profile is not valid JSON: ${String(error)}`);
  }
  const profile = parseVerificationProfile(parsed);
  assert(profile.version === 1, "loaded profile version must be 1");
  assert(size >= 0, "loaded profile size must be non-negative");
  return profile;
}

export function shellServiceAllowed(profile: VerificationProfile, service: string): boolean {
  assert(profile.version === 1, "shell allow check needs a profile");
  assert(service.length > 0, "shell service must not be empty");
  return profile.shell.enabled && profile.shell.allowedServices.includes(service);
}
