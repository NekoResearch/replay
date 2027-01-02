import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defaultDataRoot } from "../layout.ts";
import { assert } from "../manifest.ts";
import {
  normalizeRepoRootPath,
  SourceContextError,
} from "./source.ts";

export interface TargetRecord {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly description: string | null;
  readonly repoRoot: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TargetInput {
  readonly name?: unknown;
  readonly url?: unknown;
  readonly description?: unknown;
  readonly repoRoot?: unknown;
}

export class TargetInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetInputError";
  }
}

const TARGET_ID_PATTERN = /^c-[a-z0-9]{4,12}-[a-z0-9]{8,32}$/;
const MAX_TARGETS = 500;
const MAX_NAME_CHARS = 80;
const MAX_URL_CHARS = 2_000;
const MAX_DESCRIPTION_CHARS = 1_000;
const FILE_VERSION = 1;

function defaultTargetsFile(): string {
  const configured = process.env["REPLAY_WEB_TARGETS_FILE"];
  if (configured !== undefined && configured.length > 0) {
    return resolve(configured);
  }
  return join(defaultDataRoot(), "web-targets.json");
}

function newTargetId(): string {
  const random = randomBytes(6).toString("hex");
  const stamp = Date.now().toString(36).slice(-4).padStart(4, "0");
  const id = `c-${stamp}-${random}`;
  assert(TARGET_ID_PATTERN.test(id), "generated target id must match pattern");
  return id;
}

function normalizeName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new TargetInputError("name must be a string");
  }
  const name = raw.trim();
  if (name.length === 0 || name.length > MAX_NAME_CHARS) {
    throw new TargetInputError(`name must be 1 to ${MAX_NAME_CHARS} characters`);
  }
  assert(name.length > 0, "normalized name must not be empty");
  assert(name.length <= MAX_NAME_CHARS, "normalized name must stay bounded");
  return name;
}

function normalizeUrl(raw: unknown, repoRoot: string | null): string {
  assert(repoRoot === null || repoRoot.startsWith("/"), "a repository root must be absolute");
  const isEmpty = raw === undefined || raw === null || raw === "";
  if (isEmpty && repoRoot !== null) return "";
  if (typeof raw !== "string") {
    throw new TargetInputError("url must be a string");
  }
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_URL_CHARS) {
    throw new TargetInputError(`url must be 1 to ${MAX_URL_CHARS} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TargetInputError("url must be a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TargetInputError("url must use http or https");
  }
  const normalized = parsed.toString();
  assert(normalized.length > 0, "normalized URL must not be empty");
  assert(normalized.length <= MAX_URL_CHARS, "normalized URL must stay bounded");
  return normalized;
}

function normalizeDescription(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new TargetInputError("description must be a string");
  }
  const description = raw.trim();
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw new TargetInputError(`description must be at most ${MAX_DESCRIPTION_CHARS} characters`);
  }
  const result = description.length > 0 ? description : null;
  assert(result === null || result.length <= MAX_DESCRIPTION_CHARS, "description bound");
  return result;
}

function normalizeRepoRoot(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new TargetInputError("repoRoot must be a string");
  }
  if (raw.trim().length === 0) {
    return null;
  }
  try {
    const normalized = normalizeRepoRootPath(raw);
    assert(normalized.length > 0, "normalized repository root must not be empty");
    assert(normalized.startsWith("/"), "normalized repository root must be absolute");
    return normalized;
  } catch (error) {
    if (error instanceof SourceContextError) {
      throw new TargetInputError(error.message);
    }
    throw error;
  }
}

function parseTarget(raw: unknown): TargetRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const id = record["id"];
  const name = record["name"];
  const url = record["url"];
  const description = record["description"];
  const repoRoot = record["repoRoot"];
  const createdAt = record["createdAt"];
  const updatedAt = record["updatedAt"];
  if (typeof id !== "string" || !TARGET_ID_PATTERN.test(id)) {
    return null;
  }
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_NAME_CHARS) {
    return null;
  }
  if (typeof url !== "string" || url.length > MAX_URL_CHARS) {
    return null;
  }
  if (url.length === 0 && typeof repoRoot !== "string") {
    return null;
  }
  if (
    description !== null &&
    (typeof description !== "string" || description.length > MAX_DESCRIPTION_CHARS)
  ) {
    return null;
  }
  if (!Number.isSafeInteger(createdAt) || !Number.isSafeInteger(updatedAt)) {
    return null;
  }
  let normalizedRepoRoot: string | null = null;
  if (repoRoot !== undefined && repoRoot !== null) {
    if (typeof repoRoot !== "string" || repoRoot.length === 0) {
      return null;
    }
    try {
      normalizedRepoRoot = normalizeRepoRootPath(repoRoot);
    } catch {
      return null;
    }
  }
  assert(typeof id === "string", "validated id must be a string");
  return {
    id,
    name,
    url,
    description: description === "" ? null : description,
    repoRoot: normalizedRepoRoot,
    createdAt: createdAt as number,
    updatedAt: updatedAt as number,
  };
}

function parseTargets(raw: unknown): TargetRecord[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return [];
  }
  const record = raw as Record<string, unknown>;
  const entries = record["targets"];
  if (!Array.isArray(entries)) {
    return [];
  }
  const targets: TargetRecord[] = [];
  for (const entry of entries.slice(0, MAX_TARGETS)) {
    const target = parseTarget(entry);
    if (target !== null) {
      targets.push(target);
    }
  }
  targets.sort((left, right) => left.name.localeCompare(right.name));
  assert(targets.length <= MAX_TARGETS, "target count must stay bounded");
  return targets;
}

export class TargetStore {
  readonly file: string;
  private targets: TargetRecord[] | null = null;

  constructor(file = defaultTargetsFile()) {
    assert(file.length > 0, "targets file path must not be empty");
    this.file = resolve(file);
  }

  private load(): TargetRecord[] {
    if (this.targets !== null) {
      return this.targets;
    }
    if (!existsSync(this.file)) {
      this.targets = [];
      return this.targets;
    }
    try {
      this.targets = parseTargets(JSON.parse(readFileSync(this.file, "utf8")));
    } catch {
      this.targets = [];
    }
    return this.targets;
  }

  list(): TargetRecord[] {
    const targets = this.load();
    assert(targets.length <= MAX_TARGETS, "listed targets must stay bounded");
    return [...targets];
  }

  get(id: string): TargetRecord | null {
    if (!TARGET_ID_PATTERN.test(id)) {
      return null;
    }
    return this.load().find((target) => target.id === id) ?? null;
  }

  create(input: TargetInput): TargetRecord {
    const name = normalizeName(input.name);
    const description = normalizeDescription(input.description ?? null);
    const repoRoot = normalizeRepoRoot(input.repoRoot);
    const url = normalizeUrl(input.url, repoRoot);
    const targets = this.load();
    if (targets.length >= MAX_TARGETS) {
      throw new TargetInputError(`target limit reached (${MAX_TARGETS})`);
    }
    const now = Date.now();
    const target: TargetRecord = {
      id: newTargetId(),
      name,
      url,
      description,
      repoRoot,
      createdAt: now,
      updatedAt: now,
    };
    const next = [...targets, target].sort((left, right) => left.name.localeCompare(right.name));
    assert(next.length === targets.length + 1, "create must add exactly one target");
    this.persist(next);
    this.targets = next;
    assert(this.get(target.id) !== null, "created target must be readable");
    return target;
  }

  update(id: string, input: TargetInput): TargetRecord | null {
    if (!TARGET_ID_PATTERN.test(id)) {
      return null;
    }
    const targets = this.load();
    const index = targets.findIndex((target) => target.id === id);
    if (index === -1) {
      return null;
    }
    const current = targets[index];
    assert(current !== undefined, "target index must resolve");
    const name = input.name === undefined ? current.name : normalizeName(input.name);
    const description =
      input.description === undefined
        ? current.description
        : normalizeDescription(input.description);
    const repoRoot =
      input.repoRoot === undefined ? current.repoRoot : normalizeRepoRoot(input.repoRoot);
    const url = normalizeUrl(input.url === undefined ? current.url : input.url, repoRoot);
    const updated: TargetRecord = {
      ...current,
      name,
      url,
      description,
      repoRoot,
      updatedAt: Date.now(),
    };
    const next = targets.map((target, position) => (position === index ? updated : target));
    assert(next.length === targets.length, "update must preserve target count");
    next.sort((left, right) => left.name.localeCompare(right.name));
    this.persist(next);
    this.targets = next;
    assert(this.get(id)?.updatedAt === updated.updatedAt, "updated target must be readable");
    return updated;
  }

  delete(id: string): boolean {
    if (!TARGET_ID_PATTERN.test(id)) {
      return false;
    }
    const targets = this.load();
    const next = targets.filter((target) => target.id !== id);
    if (next.length === targets.length) {
      return false;
    }
    this.persist(next);
    this.targets = next;
    assert(this.get(id) === null, "deleted target must not be readable");
    return true;
  }

  private persist(targets: readonly TargetRecord[]): void {
    assert(targets.length <= MAX_TARGETS, "persisted targets must stay bounded");
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    const payload = { version: FILE_VERSION, targets };
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.file);
    chmodSync(this.file, 0o600);
    assert(existsSync(this.file), "targets file must exist after write");
  }
}

export function seedSelfHostTarget(store: TargetStore, url: string): TargetRecord | null {
  assert(store.file.length > 0, "seed target store file must not be empty");
  assert(url.length > 0, "seed target URL must not be empty");
  if (existsSync(store.file)) {
    return null;
  }
  if (store.list().length > 0) {
    return null;
  }
  const target = store.create({ name: "Self host", url });
  assert(target.name === "Self host", "seeded target must keep its display name");
  assert(store.list().length === 1, "seeding must create exactly one target");
  return target;
}
