import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { TargetError } from "./errors.ts";
import { assert, isRecord, ManifestError, parseManifest, type TargetManifest } from "./manifest.ts";

export const INSTANCE_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface TargetPaths {
  readonly root: string;
  readonly manifestFile: string;
  readonly targetDir: string;
  readonly stateDir: string;
  readonly instancesDir: string;
  readonly buildFile: string;
  readonly telemetryDir: string;
  readonly overridesDir: string;
}

export function targetPaths(rootInput: string): TargetPaths {
  const root = resolve(rootInput);
  const replayDir = join(root, ".replay");
  const stateDir = join(replayDir, ".state", "target");
  return {
    root,
    manifestFile: join(replayDir, "target.json"),
    targetDir: join(replayDir, "target"),
    stateDir,
    instancesDir: join(stateDir, "instances"),
    buildFile: join(stateDir, "build.json"),
    telemetryDir: join(stateDir, "telemetry"),
    overridesDir: join(stateDir, "overrides"),
  };
}

export function instanceTelemetryDir(paths: TargetPaths, name: string): string {
  assertInstanceName(name);
  const dir = join(paths.telemetryDir, name);
  assert(dir.startsWith(paths.telemetryDir), "telemetry dir must stay under state");
  return dir;
}

export function composeOverrideFile(paths: TargetPaths, name: string): string {
  assertInstanceName(name);
  const file = join(paths.overridesDir, `${name}.yaml`);
  assert(file.startsWith(paths.overridesDir), "override file must stay under state");
  return file;
}

export function rootHash(root: string): string {
  assert(root.length > 0, "root must not be empty");
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 6);
  assert(hash.length === 6, "root hash must be six hex chars");
  return hash;
}

export function assertInstanceName(name: string): void {
  if (!INSTANCE_PATTERN.test(name)) {
    throw new TargetError(`instance name "${name}" must match ${INSTANCE_PATTERN.source}`);
  }
}

export function readManifest(paths: TargetPaths): TargetManifest {
  assert(paths.manifestFile.length > 0, "manifest path must not be empty");
  if (!existsSync(paths.manifestFile)) {
    const hint = `No target manifest at ${paths.manifestFile}. Run the replay-target skill first.`;
    throw new TargetError(hint);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(paths.manifestFile, "utf8"));
  } catch (error) {
    throw new ManifestError([`manifest is not valid JSON: ${String(error)}`]);
  }
  const manifest = parseManifest(raw);
  assert(manifest.version === 1, "parsed manifest version must be 1");
  return manifest;
}

export type EntryMode = "container" | "compose";

export interface InstanceState {
  readonly version: 1;
  readonly name: string;
  readonly targetId: string;
  readonly root: string;
  readonly mode: EntryMode;
  readonly targetMode: string;
  readonly entryPort: number | null;
  readonly entryUrl: string | null;
  readonly containerName: string | null;
  readonly projectName: string | null;
  readonly composeFile: string | null;
  readonly image: string | null;
  readonly imageId: string | null;
  readonly imageFingerprint: string | null;
  readonly rev: string;
  readonly createdAt: number;
  readonly readyMs: number;
  readonly resetInterrupted?: boolean;
  readonly lastResetMs?: number;
}

export function instanceFile(paths: TargetPaths, name: string): string {
  assertInstanceName(name);
  const file = join(paths.instancesDir, `${name}.json`);
  assert(file.startsWith(paths.instancesDir), "instance file must stay in state dir");
  return file;
}

function readNullableString(raw: Record<string, unknown>, key: string): string | null | undefined {
  const value = raw[key];
  if (value === null) {
    return null;
  }
  return typeof value === "string" ? value : undefined;
}

function readStateNumber(raw: Record<string, unknown>, key: string): number | null {
  const value = raw[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readOptionalNullableString(
  raw: Record<string, unknown>,
  key: string,
): string | null | undefined {
  assert(key.length > 0, "optional state field key must not be empty");
  if (!(key in raw)) {
    return null;
  }
  return readNullableString(raw, key);
}

function readEntry(
  raw: Record<string, unknown>,
): Pick<InstanceState, "entryPort" | "entryUrl"> | null {
  const { entryPort, entryUrl } = raw;
  if (entryPort === null && entryUrl === null) return { entryPort, entryUrl };
  if (typeof entryPort !== "number" || !Number.isInteger(entryPort)) return null;
  if (entryPort < 1 || entryPort > 65_535 || typeof entryUrl !== "string") return null;
  assert(entryPort >= 1, "a stored entry port must be valid");
  assert(typeof entryUrl === "string", "a stored entry port has a URL");
  return { entryPort, entryUrl };
}

export function parseInstanceState(raw: unknown, expectedName: string): InstanceState | null {
  assert(expectedName.length > 0, "expected name must not be empty");
  if (!isRecord(raw)) {
    return null;
  }
  if (raw["version"] !== 1 || raw["name"] !== expectedName) {
    return null;
  }
  if (raw["mode"] !== "container" && raw["mode"] !== "compose") {
    return null;
  }
  const root = raw["root"];
  const targetId = raw["targetId"];
  const targetMode = raw["targetMode"];
  const entry = readEntry(raw);
  const rev = raw["rev"];
  const createdAt = readStateNumber(raw, "createdAt");
  const readyMs = readStateNumber(raw, "readyMs");
  if (typeof root !== "string" || typeof targetId !== "string" || entry === null) {
    return null;
  }
  if (typeof targetMode !== "string" || targetMode.length === 0) {
    return null;
  }
  if (typeof rev !== "string" || createdAt === null || readyMs === null) {
    return null;
  }
  const containerName = readNullableString(raw, "containerName");
  const projectName = readNullableString(raw, "projectName");
  const composeFile = readNullableString(raw, "composeFile");
  const image = readNullableString(raw, "image");
  const imageId = readNullableString(raw, "imageId");
  const imageFingerprint = readOptionalNullableString(raw, "imageFingerprint");
  const resetInterrupted = raw["resetInterrupted"] === true;
  const lastResetRaw = raw["lastResetMs"];
  const lastResetMs = typeof lastResetRaw === "number" && Number.isFinite(lastResetRaw) &&
    lastResetRaw >= 0 ? Math.round(lastResetRaw) : undefined;
  if (
    containerName === undefined ||
    projectName === undefined ||
    composeFile === undefined ||
    image === undefined ||
    imageId === undefined ||
    imageFingerprint === undefined
  ) {
    return null;
  }
  return {
    version: 1,
    name: expectedName,
    targetId,
    root,
    mode: raw["mode"],
    targetMode,
    ...entry,
    containerName,
    projectName,
    composeFile,
    image,
    imageId,
    imageFingerprint,
    rev,
    createdAt,
    readyMs,
    ...(resetInterrupted ? { resetInterrupted: true } : {}),
    ...(lastResetMs === undefined ? {} : { lastResetMs }),
  };
}

export function readInstanceState(paths: TargetPaths, name: string): InstanceState | null {
  assert(paths.instancesDir.length > 0, "instances dir must not be empty");
  const file = instanceFile(paths, name);
  if (!existsSync(file)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new TargetError(`instance state ${file} is not valid JSON: ${String(error)}`);
  }
  const state = parseInstanceState(parsed, name);
  if (state === null) {
    throw new TargetError(`instance state ${file} has an invalid shape; repair or remove it`);
  }
  assert(state.name === name, "loaded state name must match request");
  return state;
}

export function writeInstanceState(paths: TargetPaths, state: InstanceState): void {
  assert(state.name.length > 0, "state name must not be empty");
  mkdirSync(paths.instancesDir, { recursive: true });
  const file = instanceFile(paths, state.name);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, file);
}

export function removeInstanceState(paths: TargetPaths, name: string): void {
  rmSync(instanceFile(paths, name), { force: true });
}

export function listInstanceNames(paths: TargetPaths): string[] {
  assert(paths.instancesDir.length > 0, "instances dir must not be empty");
  if (!existsSync(paths.instancesDir)) {
    return [];
  }
  const names = readdirSync(paths.instancesDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .filter((name) => INSTANCE_PATTERN.test(name));
  names.sort();
  return names;
}

export interface BuildRecord {
  readonly targetId: string;
  readonly rev: string;
  readonly image: string | null;
  readonly imageId: string | null;
  readonly builtAt: number;
  readonly buildMs: number;
}

export function readBuildRecord(paths: TargetPaths): BuildRecord | null {
  assert(paths.buildFile.length > 0, "build record path must not be empty");
  if (!existsSync(paths.buildFile)) {
    return null;
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(paths.buildFile, "utf8"));
    if (!isRecord(raw)) {
      return null;
    }
    const image = readNullableString(raw, "image");
    const imageId = readNullableString(raw, "imageId");
    const builtAt = readStateNumber(raw, "builtAt");
    const buildMs = readStateNumber(raw, "buildMs");
    if (
      typeof raw["targetId"] !== "string" ||
      typeof raw["rev"] !== "string" ||
      builtAt === null ||
      buildMs === null ||
      image === undefined ||
      imageId === undefined
    ) {
      return null;
    }
    return {
      targetId: raw["targetId"],
      rev: raw["rev"],
      image,
      imageId,
      builtAt,
      buildMs,
    };
  } catch {
    return null;
  }
}

export function writeBuildRecord(paths: TargetPaths, record: BuildRecord): void {
  assert(record.targetId.length > 0, "build record needs a target id");
  mkdirSync(paths.stateDir, { recursive: true });
  const tmp = `${paths.buildFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, paths.buildFile);
}

export function newInstanceName(prefix: string): string {
  assert(INSTANCE_PATTERN.test(prefix), "instance prefix must be a valid name");
  const suffix = Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0");
  const name = `${prefix}-${suffix}`;
  assertInstanceName(name);
  return name;
}
