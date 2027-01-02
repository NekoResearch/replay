import { join, resolve, sep } from "node:path";

export type BuildSpec =
  | {
      readonly kind: "dockerfile";
      readonly dockerfile: string;
      readonly context: string;
      readonly args: Readonly<Record<string, string>>;
      readonly target: string | null;
    }
  | {
      readonly kind: "compose";
      readonly file: string;
    };

export interface HealthSpec {
  readonly path: string;
  readonly expectStatus: number;
}

export interface Limits {
  readonly buildTimeoutMs: number;
  readonly readyTimeoutMs: number;
  readonly stopTimeoutSec: number;
  readonly cpus: number;
  readonly memoryMb: number;
  readonly pidsLimit: number;
}

export const SERVICE_ROLES = [
  "frontend",
  "backend",
  "database",
  "cache",
  "queue",
  "worker",
  "storage",
  "auth",
  "websocket",
  "stub",
  "proxy",
  "other",
] as const;

export const SERVICE_KINDS = ["real", "emulator", "mock", "stub"] as const;

export type ServiceRole = (typeof SERVICE_ROLES)[number];
export type ServiceKind = (typeof SERVICE_KINDS)[number];

export interface ServiceSpec {
  readonly id: string;
  readonly role: ServiceRole;
  readonly kind: ServiceKind;
}

export interface ModeSpec {
  readonly id: string;
  readonly default: boolean;
  readonly profiles: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly description: string | null;
}

export interface ObservabilitySpec {
  readonly telemetryDir: string;
  readonly eventsFile: string;
  readonly proxyAccessFile: string;
}

export type PlatformEmulation = "auto" | "always" | "never";

export interface PlatformSpec {
  readonly default: string | null;
  readonly services: Readonly<Record<string, string>>;
  readonly emulation: PlatformEmulation;
}

export interface TargetManifest {
  readonly version: 1;
  readonly id: string;
  readonly name: string;
  readonly build: BuildSpec;
  readonly entryPort: number | null;
  readonly health: HealthSpec;
  readonly env: Readonly<Record<string, string>>;
  readonly limits: Limits;
  readonly modes: readonly ModeSpec[];
  readonly services: readonly ServiceSpec[];
  readonly gaps: readonly string[];
  readonly observability: ObservabilitySpec;
  readonly platform: PlatformSpec;
}

export class ManifestError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`Invalid target manifest:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "ManifestError";
    this.issues = issues;
  }
}

const MANIFEST_KEYS = new Set([
  "version",
  "id",
  "name",
  "build",
  "entryPort",
  "health",
  "env",
  "limits",
  "modes",
  "services",
  "gaps",
  "observability",
  "platform",
]);
const BUILD_KEYS = new Set(["kind", "dockerfile", "context", "args", "target", "file"]);
const HEALTH_KEYS = new Set(["path", "expectStatus"]);
const LIMIT_KEYS = new Set([
  "buildTimeoutMs",
  "readyTimeoutMs",
  "stopTimeoutSec",
  "cpus",
  "memoryMb",
  "pidsLimit",
]);
const MODE_KEYS = new Set(["id", "default", "profiles", "env", "description"]);
const SERVICE_KEYS = new Set(["id", "role", "kind"]);
const OBSERVABILITY_KEYS = new Set(["telemetryDir", "eventsFile", "proxyAccessFile"]);
const PLATFORM_KEYS = new Set(["default", "services", "emulation"]);
const PLATFORM_PATTERN = /^linux\/(amd64|arm64|arm|386|ppc64le|s390x)(\/[a-z0-9._-]+)?$/;

const RUNTIME_EVENTS_FILE = "runtime.jsonl";
const TELEMETRY_DIR_PATTERN = /^\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const TELEMETRY_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TELEMETRY_DIR_CHARS_MAX = 200;
const DEFAULT_OBSERVABILITY: ObservabilitySpec = {
  telemetryDir: "/replay/telemetry",
  eventsFile: "events.jsonl",
  proxyAccessFile: "proxy-access.log",
};
const DEFAULT_PLATFORM: PlatformSpec = {
  default: null,
  services: {},
  emulation: "auto",
};

const DEFAULT_LIMITS: Limits = {
  buildTimeoutMs: 900_000,
  readyTimeoutMs: 60_000,
  stopTimeoutSec: 2,
  cpus: 1,
  memoryMb: 512,
  pidsLimit: 256,
};

const DEFAULT_MODE_ID = "default";
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const MAX_MODES = 16;
const MAX_PROFILES = 16;
const MAX_SERVICES = 64;
const MAX_GAPS = 64;
const MAX_GAP_CHARS = 500;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`assertion failed: ${message}`);
  }
}

function checkUnknownKeys(
  record: Record<string, unknown>,
  allowed: Set<string>,
  label: string,
  issues: string[],
): void {
  assert(allowed.size > 0, "allowed key set must not be empty");
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      issues.push(`${label}: unknown key "${key}"`);
    }
  }
}

function readString(
  record: Record<string, unknown>,
  key: string,
  label: string,
  issues: string[],
): string | null {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    issues.push(`${label}.${key}: must be a non-empty string`);
    return null;
  }
  return value;
}

function readBoundedNumber(
  record: Record<string, unknown>,
  key: string,
  label: string,
  min: number,
  max: number,
  issues: string[],
): number | null {
  assert(min <= max, "number bounds must be ordered");
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    issues.push(`${label}.${key}: must be a number in [${min}, ${max}]`);
    return null;
  }
  return value;
}

function readRelativePath(value: string, label: string, issues: string[]): string | null {
  assert(value.length > 0, "path value must be non-empty");
  if (value.startsWith("/") || value.includes("\\")) {
    issues.push(`${label}: must be a relative POSIX path`);
    return null;
  }
  if (value.split("/").includes("..")) {
    issues.push(`${label}: must not contain ".."`);
    return null;
  }
  return value;
}

function readStringMap(
  value: unknown,
  label: string,
  issues: string[],
): Record<string, string> | null {
  assert(label.length > 0, "map label must not be empty");
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    issues.push(`${label}: must be an object of string values`);
    return null;
  }
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== "string") {
      issues.push(`${label}.${key}: must be a string`);
      continue;
    }
    out[key] = item;
  }
  return out;
}

function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
  issues: string[],
): T | null {
  assert(allowed.length > 0, "enum must have values");
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  issues.push(`${label}: must be one of ${allowed.join(", ")}`);
  return null;
}

function parseBuild(raw: unknown, issues: string[]): BuildSpec | null {
  if (!isRecord(raw)) {
    issues.push("build: must be an object");
    return null;
  }
  checkUnknownKeys(raw, BUILD_KEYS, "build", issues);
  const kind = raw["kind"];
  if (kind === "dockerfile") {
    const dockerfileRaw = readString(raw, "dockerfile", "build", issues);
    const contextRaw = readString(raw, "context", "build", issues);
    const args = readStringMap(raw["args"], "build.args", issues);
    const targetRaw = raw["target"];
    let target: string | null = null;
    if (targetRaw !== undefined) {
      if (typeof targetRaw !== "string" || targetRaw.length === 0) {
        issues.push("build.target: must be a non-empty string");
      } else {
        target = targetRaw;
      }
    }
    if (dockerfileRaw === null || contextRaw === null || args === null) {
      return null;
    }
    const dockerfile = readRelativePath(dockerfileRaw, "build.dockerfile", issues);
    const context = readRelativePath(contextRaw, "build.context", issues);
    if (dockerfile === null || context === null) {
      return null;
    }
    return { kind, dockerfile, context, args, target };
  }
  if (kind === "compose") {
    const fileRaw = readString(raw, "file", "build", issues);
    if (fileRaw === null) {
      return null;
    }
    const file = readRelativePath(fileRaw, "build.file", issues);
    if (file === null) {
      return null;
    }
    if (raw["dockerfile"] !== undefined || raw["context"] !== undefined) {
      issues.push("build: compose mode takes only file");
      return null;
    }
    return { kind, file };
  }
  issues.push('build.kind: must be "dockerfile" or "compose"');
  return null;
}

function parseHealth(raw: unknown, issues: string[]): HealthSpec | null {
  if (raw === undefined) {
    return { path: "/", expectStatus: 200 };
  }
  if (!isRecord(raw)) {
    issues.push("health: must be an object");
    return null;
  }
  checkUnknownKeys(raw, HEALTH_KEYS, "health", issues);
  const pathRaw = raw["path"] === undefined ? "/" : readString(raw, "path", "health", issues);
  const statusRaw =
    raw["expectStatus"] === undefined
      ? 200
      : readBoundedNumber(raw, "expectStatus", "health", 100, 599, issues);
  if (pathRaw === null || statusRaw === null) {
    return null;
  }
  if (!pathRaw.startsWith("/")) {
    issues.push('health.path: must start with "/"');
    return null;
  }
  return { path: pathRaw, expectStatus: Math.trunc(statusRaw) };
}

function parseLimits(raw: unknown, issues: string[]): Limits {
  if (raw === undefined) {
    return DEFAULT_LIMITS;
  }
  if (!isRecord(raw)) {
    issues.push("limits: must be an object");
    return DEFAULT_LIMITS;
  }
  checkUnknownKeys(raw, LIMIT_KEYS, "limits", issues);
  const pick = (key: keyof Limits, min: number, max: number): number => {
    if (raw[key] === undefined) {
      return DEFAULT_LIMITS[key];
    }
    return readBoundedNumber(raw, key, "limits", min, max, issues) ?? DEFAULT_LIMITS[key];
  };
  return {
    buildTimeoutMs: Math.trunc(pick("buildTimeoutMs", 1_000, 3_600_000)),
    readyTimeoutMs: Math.trunc(pick("readyTimeoutMs", 100, 600_000)),
    stopTimeoutSec: Math.trunc(pick("stopTimeoutSec", 0, 60)),
    cpus: pick("cpus", 0.1, 64),
    memoryMb: Math.trunc(pick("memoryMb", 32, 65_536)),
    pidsLimit: Math.trunc(pick("pidsLimit", 16, 4_096)),
  };
}

function parseProfiles(raw: unknown, label: string, issues: string[]): string[] | null {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_PROFILES) {
    issues.push(`${label}: must be an array of at most ${MAX_PROFILES} profile names`);
    return null;
  }
  const profiles: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !NAME_PATTERN.test(item)) {
      issues.push(`${label}: every profile must match ${NAME_PATTERN.source}`);
      continue;
    }
    if (!profiles.includes(item)) {
      profiles.push(item);
    }
  }
  return profiles;
}

function parseMode(
  raw: unknown,
  label: string,
  buildKind: string | undefined,
  issues: string[],
): ModeSpec | null {
  if (!isRecord(raw)) {
    issues.push(`${label}: must be an object`);
    return null;
  }
  checkUnknownKeys(raw, MODE_KEYS, label, issues);
  const id = readString(raw, "id", label, issues);
  if (id !== null && !MODE_ID_PATTERN.test(id)) {
    issues.push(`${label}.id: must match ${MODE_ID_PATTERN.source}`);
  }
  const defaultRaw = raw["default"];
  if (defaultRaw !== undefined && typeof defaultRaw !== "boolean") {
    issues.push(`${label}.default: must be a boolean`);
  }
  const profiles = parseProfiles(raw["profiles"], `${label}.profiles`, issues);
  const env = readStringMap(raw["env"], `${label}.env`, issues);
  const descriptionRaw = raw["description"];
  if (descriptionRaw !== undefined && typeof descriptionRaw !== "string") {
    issues.push(`${label}.description: must be a string`);
  }
  if (profiles !== null && profiles.length > 0 && buildKind === "dockerfile") {
    issues.push(`${label}.profiles: only valid for compose builds`);
  }
  if (id === null || profiles === null || env === null) {
    return null;
  }
  return {
    id,
    default: defaultRaw === true,
    profiles,
    env,
    description: typeof descriptionRaw === "string" ? descriptionRaw : null,
  };
}

function parseModes(raw: unknown, buildKind: string | undefined, issues: string[]): ModeSpec[] {
  if (raw === undefined) {
    return [{ id: DEFAULT_MODE_ID, default: true, profiles: [], env: {}, description: null }];
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MODES) {
    issues.push(`modes: must be an array of 1 to ${MAX_MODES} modes`);
    return [];
  }
  const modes: ModeSpec[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const mode = parseMode(raw[index], `modes[${index}]`, buildKind, issues);
    if (mode === null) {
      continue;
    }
    if (seen.has(mode.id)) {
      issues.push(`modes[${index}].id: duplicate mode "${mode.id}"`);
      continue;
    }
    seen.add(mode.id);
    modes.push(mode);
  }
  const defaults = modes.filter((mode) => mode.default).length;
  if (defaults !== 1) {
    issues.push("modes: exactly one mode must set default: true");
  }
  return modes;
}

function parseServices(raw: unknown, issues: string[]): ServiceSpec[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_SERVICES) {
    issues.push(`services: must be an array of at most ${MAX_SERVICES} entries`);
    return [];
  }
  const services: ServiceSpec[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const label = `services[${index}]`;
    const item = raw[index];
    if (!isRecord(item)) {
      issues.push(`${label}: must be an object`);
      continue;
    }
    checkUnknownKeys(item, SERVICE_KEYS, label, issues);
    const id = readString(item, "id", label, issues);
    if (id !== null && !NAME_PATTERN.test(id)) {
      issues.push(`${label}.id: must match ${NAME_PATTERN.source}`);
    }
    const role = readEnum(item["role"], SERVICE_ROLES, `${label}.role`, issues);
    const kind = readEnum(item["kind"], SERVICE_KINDS, `${label}.kind`, issues);
    if (id === null || role === null || kind === null) {
      continue;
    }
    if (seen.has(id)) {
      issues.push(`${label}.id: duplicate service "${id}"`);
      continue;
    }
    seen.add(id);
    services.push({ id, role, kind });
  }
  return services;
}

function parseGaps(raw: unknown, issues: string[]): string[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_GAPS) {
    issues.push(`gaps: must be an array of at most ${MAX_GAPS} strings`);
    return [];
  }
  const gaps: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0 || item.length > MAX_GAP_CHARS) {
      issues.push(`gaps: every entry must be a non-empty string of at most ${MAX_GAP_CHARS} chars`);
      continue;
    }
    gaps.push(item);
  }
  return gaps;
}

function parseTelemetryFile(
  raw: Record<string, unknown>,
  key: string,
  fallback: string,
  label: string,
  issues: string[],
): string {
  assert(label.length > 0, "observability label must not be empty");
  if (raw[key] === undefined) {
    return fallback;
  }
  const value = readString(raw, key, label, issues);
  if (value === null) {
    return fallback;
  }
  if (!TELEMETRY_FILE_PATTERN.test(value) || value === RUNTIME_EVENTS_FILE) {
    issues.push(`${label}.${key}: must be a simple filename other than ${RUNTIME_EVENTS_FILE}`);
    return fallback;
  }
  return value;
}

function parseObservability(raw: unknown, issues: string[]): ObservabilitySpec {
  if (raw === undefined) {
    return DEFAULT_OBSERVABILITY;
  }
  if (!isRecord(raw)) {
    issues.push("observability: must be an object");
    return DEFAULT_OBSERVABILITY;
  }
  checkUnknownKeys(raw, OBSERVABILITY_KEYS, "observability", issues);
  let telemetryDir = DEFAULT_OBSERVABILITY.telemetryDir;
  if (raw["telemetryDir"] !== undefined) {
    const dir = readString(raw, "telemetryDir", "observability", issues);
    if (dir !== null) {
      const segments = dir.split("/").slice(1);
      const clean =
        dir.length <= TELEMETRY_DIR_CHARS_MAX &&
        TELEMETRY_DIR_PATTERN.test(dir) &&
        !segments.includes(".") &&
        !segments.includes("..") &&
        !dir.includes(",") &&
        !dir.includes(":");
      if (clean) {
        telemetryDir = dir;
      } else {
        issues.push("observability.telemetryDir: must be a clean absolute container path");
      }
    }
  }
  const eventsFile = parseTelemetryFile(
    raw,
    "eventsFile",
    DEFAULT_OBSERVABILITY.eventsFile,
    "observability",
    issues,
  );
  const proxyAccessFile = parseTelemetryFile(
    raw,
    "proxyAccessFile",
    DEFAULT_OBSERVABILITY.proxyAccessFile,
    "observability",
    issues,
  );
  if (eventsFile === proxyAccessFile) {
    issues.push("observability: eventsFile and proxyAccessFile must be different files");
  }
  const spec = { telemetryDir, eventsFile, proxyAccessFile };
  assert(spec.telemetryDir.startsWith("/"), "telemetry dir must be absolute");
  assert(spec.eventsFile !== RUNTIME_EVENTS_FILE, "events file must not shadow runtime file");
  return spec;
}


function parsePlatformValue(
  value: unknown,
  label: string,
  issues: string[],
): string | null {
  if (typeof value !== "string" || !PLATFORM_PATTERN.test(value)) {
    issues.push(`${label}: must be a linux platform like linux/amd64 or linux/arm64`);
    return null;
  }
  return value;
}

function parsePlatform(raw: unknown, issues: string[]): PlatformSpec {
  if (raw === undefined) {
    return DEFAULT_PLATFORM;
  }
  if (!isRecord(raw)) {
    issues.push("platform: must be an object");
    return DEFAULT_PLATFORM;
  }
  checkUnknownKeys(raw, PLATFORM_KEYS, "platform", issues);
  let defaultPlatform: string | null = null;
  if (raw["default"] !== undefined && raw["default"] !== null) {
    defaultPlatform = parsePlatformValue(raw["default"], "platform.default", issues);
  }
  const services: Record<string, string> = {};
  const servicesRaw = raw["services"];
  if (servicesRaw !== undefined) {
    if (!isRecord(servicesRaw)) {
      issues.push("platform.services: must be an object");
    } else {
      for (const [service, value] of Object.entries(servicesRaw)) {
        if (!NAME_PATTERN.test(service)) {
          issues.push(`platform.services.${service}: invalid service name`);
          continue;
        }
        const parsed = parsePlatformValue(value, `platform.services.${service}`, issues);
        if (parsed !== null) services[service] = parsed;
      }
    }
  }
  const emulationRaw = raw["emulation"] ?? "auto";
  const emulation = emulationRaw === "auto" || emulationRaw === "always" ||
      emulationRaw === "never"
    ? emulationRaw
    : null;
  if (emulation === null) {
    issues.push('platform.emulation: must be "auto", "always" or "never"');
  }
  return {
    default: defaultPlatform,
    services,
    emulation: emulation ?? "auto",
  };
}

function parseEntryPort(raw: Record<string, unknown>, issues: string[]): number | null {
  assert(issues.length <= 1_000, "manifest issues must stay bounded");
  if (raw["entryPort"] !== undefined) {
    const port = readBoundedNumber(raw, "entryPort", "manifest", 1, 65_535, issues);
    return port === null ? null : Math.trunc(port);
  }
  if (raw["health"] !== undefined) issues.push("health: needs entryPort");
  if (isRecord(raw["build"]) && raw["build"]["kind"] === "compose") {
    issues.push("entryPort: is required for a compose build");
  }
  assert(raw["entryPort"] === undefined, "only a missing port means a terminal application");
  return null;
}

export function parseManifest(raw: unknown): TargetManifest {
  const issues: string[] = [];
  if (!isRecord(raw)) {
    throw new ManifestError(["manifest: must be a JSON object"]);
  }
  checkUnknownKeys(raw, MANIFEST_KEYS, "manifest", issues);
  if (raw["version"] !== 1) {
    issues.push("version: must be 1");
  }
  const id = readString(raw, "id", "manifest", issues);
  if (id !== null && !ID_PATTERN.test(id)) {
    issues.push("id: must match ^[a-z0-9][a-z0-9-]{0,39}$");
  }
  const name = readString(raw, "name", "manifest", issues);
  const build = parseBuild(raw["build"], issues);
  const entryPort = parseEntryPort(raw, issues);
  const health = parseHealth(raw["health"], issues);
  const env = readStringMap(raw["env"], "env", issues);
  const limits = parseLimits(raw["limits"], issues);
  const buildKind = isRecord(raw["build"]) && typeof raw["build"]["kind"] === "string"
    ? String(raw["build"]["kind"])
    : undefined;
  const modes = parseModes(raw["modes"], buildKind, issues);
  const services = parseServices(raw["services"], issues);
  const gaps = parseGaps(raw["gaps"], issues);
  const observability = parseObservability(raw["observability"], issues);
  const platform = parsePlatform(raw["platform"], issues);
  if (
    id === null ||
    name === null ||
    build === null ||
    health === null ||
    env === null
  ) {
    throw new ManifestError(issues);
  }
  if (issues.length > 0) {
    throw new ManifestError(issues);
  }
  return {
    version: 1,
    id,
    name,
    build,
    entryPort,
    health,
    env,
    limits,
    modes,
    services,
    gaps,
    observability,
    platform,
  };
}

export function defaultModeOf(manifest: TargetManifest): ModeSpec {
  const mode = manifest.modes.find((candidate) => candidate.default);
  assert(mode !== undefined, "manifest must have a default mode");
  return mode;
}

export function resolveMode(manifest: TargetManifest, modeId: string | null): ModeSpec {
  if (modeId === null) {
    return defaultModeOf(manifest);
  }
  const mode = manifest.modes.find((candidate) => candidate.id === modeId);
  if (mode === undefined) {
    const available = manifest.modes.map((candidate) => candidate.id).join(", ");
    throw new ManifestError([`unknown mode "${modeId}"; available modes: ${available}`]);
  }
  assert(mode.id === modeId, "resolved mode id must match request");
  return mode;
}

export function resolveInsideRoot(root: string, relativePath: string): string {
  assert(root.length > 0, "root must not be empty");
  assert(relativePath.length > 0, "relative path must not be empty");
  const absoluteRoot = resolve(root);
  const absolutePath = resolve(join(absoluteRoot, relativePath));
  const withinRoot =
    absolutePath === absoluteRoot || absolutePath.startsWith(absoluteRoot + sep);
  assert(withinRoot, "path escapes root");
  return absolutePath;
}
