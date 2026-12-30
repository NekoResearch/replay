import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assert } from "../manifest.ts";
import {
  defaultInvariantProfile,
  hashInvariantProfile,
  InvariantProfileError,
  mergeProfileLayers,
  parseInvariantProfile,
  type InvariantProfile,
  type InvariantProfileBinding,
} from "../core/invariants/profile.ts";
import { INVARIANT_PROFILE_BYTES_MAX } from "../core/invariants/limits.ts";

export class InvariantProfileFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvariantProfileFileError";
  }
}

export type { InvariantProfileBinding } from "../core/invariants/profile.ts";

export function invariantProfilePath(root: string): string {
  assert(root.length > 0, "invariant profile root must not be empty");
  const file = join(root, ".replay", "target", "invariant-profile.json");
  assert(file.endsWith("invariant-profile.json"), "profile path must end with profile file");
  return file;
}

function parseFileText(text: string, file: string): Record<string, unknown> {
  assert(text.length >= 0, "profile text must exist");
  if (Buffer.byteLength(text, "utf8") > INVARIANT_PROFILE_BYTES_MAX) {
    throw new InvariantProfileFileError(
      `invariant profile exceeds ${INVARIANT_PROFILE_BYTES_MAX} bytes`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InvariantProfileFileError(`invariant profile is not valid JSON: ${file}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new InvariantProfileFileError("invariant profile must be a JSON object");
  }
  const raw = parsed as Record<string, unknown>;
  parseInvariantProfile(raw);
  return raw;
}

export function readInvariantProfileLayer(root: string): Record<string, unknown> | null {
  assert(root.length > 0, "profile layer read needs root");
  const file = invariantProfilePath(root);
  if (!existsSync(file)) return null;
  const size = statSync(file).size;
  if (size > INVARIANT_PROFILE_BYTES_MAX) {
    throw new InvariantProfileFileError(
      `invariant profile exceeds ${INVARIANT_PROFILE_BYTES_MAX} bytes`,
    );
  }
  return parseFileText(readFileSync(file, "utf8"), file);
}

export function readInvariantProfileFile(root: string): InvariantProfile | null {
  const layer = readInvariantProfileLayer(root);
  if (layer === null) return null;
  return parseInvariantProfile(layer);
}

export function validateSessionProfileOverride(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvariantProfileFileError("invariantProfile session override must be an object");
  }
  const record = raw as Record<string, unknown>;
  const layer: Record<string, unknown> = record["version"] === undefined
    ? { ...record, version: 1 }
    : record;
  try {
    parseInvariantProfile(layer);
  } catch (error) {
    if (error instanceof InvariantProfileError) {
      throw new InvariantProfileFileError(error.message);
    }
    throw error;
  }
  assert(layer["version"] === 1, "session override version must be one");
  return layer;
}

export function resolveInvariantProfile(
  root: string | null,
  sessionOverride: Record<string, unknown> | null,
): InvariantProfileBinding {
  assert(root === null || root.length > 0, "profile root must be null or non-empty");
  const layers: Record<string, unknown>[] = [];
  let source: InvariantProfileBinding["source"] = "default";
  const fileLayer = root === null ? null : readInvariantProfileLayer(root);
  if (fileLayer !== null) {
    layers.push(fileLayer);
    source = "file";
  }
  if (sessionOverride !== null) {
    layers.push(sessionOverride);
    source = layers.length > 1 ? "layered" : "session";
  }
  const profile = layers.length === 0
    ? defaultInvariantProfile()
    : mergeProfileLayers(layers);
  const hash = hashInvariantProfile(profile);
  assert(hash.length === 64, "profile binding hash must be sha256");
  assert(profile.version === 1, "profile binding needs version one");
  return {
    id: profile.id,
    revision: profile.revision,
    hash,
    config: profile,
    source,
  };
}

export function writeInvariantProfileFile(root: string, raw: unknown): InvariantProfile {
  assert(root.length > 0, "profile write needs root");
  const profile = parseInvariantProfile(raw);
  const text = `${JSON.stringify(profile, null, 2)}\n`;
  if (Buffer.byteLength(text, "utf8") > INVARIANT_PROFILE_BYTES_MAX) {
    throw new InvariantProfileFileError(
      `invariant profile output exceeds ${INVARIANT_PROFILE_BYTES_MAX} bytes`,
    );
  }
  const file = invariantProfilePath(root);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, file);
  assert(existsSync(file), "invariant profile file must exist after write");
  assert(statSync(file).size <= INVARIANT_PROFILE_BYTES_MAX, "written profile must be bounded");
  return profile;
}

export function profileBindingFromRecord(
  record: { readonly invariantProfile?: InvariantProfileBinding | null },
  root: string | null,
): InvariantProfileBinding {
  assert(record.invariantProfile === undefined || record.invariantProfile === null ||
    record.invariantProfile.hash.length === 64, "stored profile binding must be valid");
  if (record.invariantProfile !== undefined && record.invariantProfile !== null) {
    return record.invariantProfile;
  }
  return resolveInvariantProfile(root, null);
}
