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
import type { CatalogSnapshot, ProviderOption } from "./providers.ts";

export const PROVIDER_IDS = [
  "openai",
  "anthropic",
  "google",
  "openrouter",
  "zai",
  "opencode",
  "vercel",
  "gateway",
] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export type ModelSource = "settings" | "env" | "default";
export type KeySource = "settings" | "env" | "missing";

export interface PublicSettings {
  readonly model: string | null;
  readonly modelSource: ModelSource;
  readonly providerId: string | null;
  readonly providerName: string | null;
  readonly configured: boolean;
  readonly providers: readonly ProviderOption[];
  readonly error: string | null;
}

export interface ModelParts {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant: string | null;
}

interface StoredSettings {
  model: string | null;
  keys: Record<ProviderId, string | null>;
  disabled: ProviderId[];
}

const MODEL_PATTERN = /^[^/#\s]+\/[^#\s]+(?:#[^#\s]+)?$/;
const MAX_MODEL_CHARS = 200;
const MIN_KEY_CHARS = 8;
const MAX_KEY_CHARS = 4_096;
const ENV_KEYS: Record<ProviderId, readonly string[]> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  zai: ["ZAI_API_KEY"],
  opencode: ["OPENCODE_API_KEY"],
  vercel: ["AI_GATEWAY_API_KEY", "VERCEL_AI_API_KEY"],
  gateway: ["REPLAY_GATEWAY_TOKEN"],
};

let cache: StoredSettings | null = null;

export function isProviderId(value: unknown): value is ProviderId {
  const valid = typeof value === "string" && (PROVIDER_IDS as readonly string[]).includes(value);
  assert(valid || typeof value !== "string" || value.length > 0, "provider id check");
  return valid;
}

function defaultSettingsFile(): string {
  const configured = process.env["REPLAY_WEB_SETTINGS_FILE"];
  if (configured !== undefined && configured.length > 0) {
    const path = resolve(configured);
    assert(path.length > 0, "configured settings path must not be empty");
    assert(path === resolve(configured), "configured path must resolve deterministically");
    return path;
  }
  const fallback = join(defaultDataRoot(), "web-settings.json");
  assert(fallback.endsWith("web-settings.json"), "fallback settings path must match");
  return fallback;
}

function emptyKeys(): Record<ProviderId, string | null> {
  const keys = {
    openai: null,
    anthropic: null,
    google: null,
    openrouter: null,
    zai: null,
    opencode: null,
    vercel: null,
    gateway: null,
  };
  assert(Object.keys(keys).length === PROVIDER_IDS.length, "every provider needs a key slot");
  return keys;
}

function emptySettings(): StoredSettings {
  return { model: null, keys: emptyKeys(), disabled: [] };
}

export function parseModelParts(model: string): ModelParts | null {
  if (model.length === 0 || model.length > MAX_MODEL_CHARS || !MODEL_PATTERN.test(model)) {
    return null;
  }
  const hash = model.indexOf("#");
  const base = hash === -1 ? model : model.slice(0, hash);
  const variant = hash === -1 ? null : model.slice(hash + 1);
  const slash = base.indexOf("/");
  if (slash <= 0 || slash >= base.length - 1) {
    return null;
  }
  const providerId = base.slice(0, slash);
  const modelId = base.slice(slash + 1);
  if (modelId.length === 0) {
    return null;
  }
  if (variant !== null && variant.length === 0) {
    return null;
  }
  assert(providerId.length > 0, "model provider must not be empty");
  assert(modelId.length > 0, "model id must not be empty");
  return { providerId, modelId, variant };
}

function parseStored(raw: unknown): StoredSettings {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return emptySettings();
  }
  const record = raw as Record<string, unknown>;
  const modelRaw = record["model"];
  let model: string | null = null;
  if (typeof modelRaw === "string") {
    const trimmed = modelRaw.trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_MODEL_CHARS) {
      if (parseModelParts(trimmed) !== null) {
        model = trimmed;
      } else {
        const provider = record["provider"];
        if (typeof provider === "string" && provider.length > 0) {
          const legacy = `${provider}/${trimmed}`;
          if (parseModelParts(legacy) !== null) {
            model = legacy;
          }
        }
      }
    }
  }
  const keys = emptyKeys();
  const disabled: ProviderId[] = [];
  const disabledRaw = record["disabled"];
  if (Array.isArray(disabledRaw)) {
    for (const entry of disabledRaw.slice(0, PROVIDER_IDS.length)) {
      if (isProviderId(entry) && !disabled.includes(entry)) {
        disabled.push(entry);
      }
    }
  }
  const keysRaw = record["keys"];
  if (typeof keysRaw === "object" && keysRaw !== null && !Array.isArray(keysRaw)) {
    const keyRecord = keysRaw as Record<string, unknown>;
    for (const id of PROVIDER_IDS) {
      const value = keyRecord[id];
      if (
        typeof value === "string" &&
        value.length >= MIN_KEY_CHARS &&
        value.length <= MAX_KEY_CHARS
      ) {
        keys[id] = value;
      }
    }
  }
  const parsed = { model, keys, disabled };
  assert(parsed.model === null || parseModelParts(parsed.model) !== null, "parsed model");
  assert(Object.values(parsed.keys).every((key) => key === null || key.length >= MIN_KEY_CHARS),
    "parsed keys must respect minimum length");
  assert(parsed.disabled.length <= PROVIDER_IDS.length, "disabled providers must stay bounded");
  return parsed;
}

function stored(): StoredSettings {
  if (cache !== null) {
    return cache;
  }
  const file = defaultSettingsFile();
  assert(file.length > 0, "settings file path must not be empty");
  if (!existsSync(file)) {
    cache = emptySettings();
    return cache;
  }
  try {
    cache = parseStored(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    cache = emptySettings();
  }
  assert(cache !== null, "settings cache must be initialized");
  return cache;
}

function envKey(providerId: ProviderId): string | null {
  const names = ENV_KEYS[providerId];
  for (const name of names) {
    const raw = process.env[name];
    if (raw === undefined) {
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed.length >= MIN_KEY_CHARS && trimmed.length <= MAX_KEY_CHARS) {
      assert(trimmed.length > 0, "environment key must not be empty");
      return trimmed;
    }
  }
  return null;
}

function envModel(): string | null {
  const raw = process.env["REPLAY_AGENT_MODEL"];
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  assert(trimmed.length <= MAX_MODEL_CHARS + 1, "environment model must be bounded");
  assert(trimmed.length <= MAX_MODEL_CHARS + 1, "environment model must be bounded");
  const parsed = parseModelParts(trimmed) !== null ? trimmed : null;
  assert(parsed === null || parseModelParts(parsed) !== null, "parsed env model");
  return parsed;
}

export function providerKey(providerId: ProviderId): string | null {
  assert(isProviderId(providerId), "provider id must be valid");
  const settings = stored();
  if (settings.disabled.includes(providerId)) {
    return null;
  }
  const storedKey = settings.keys[providerId];
  if (storedKey !== null) {
    return storedKey;
  }
  return envKey(providerId);
}

export function providerKeySource(providerId: ProviderId): KeySource {
  assert(isProviderId(providerId), "provider id must be valid");
  const settings = stored();
  if (settings.disabled.includes(providerId)) {
    return "missing";
  }
  if (settings.keys[providerId] !== null) {
    return "settings";
  }
  return envKey(providerId) !== null ? "env" : "missing";
}

export function activeModelSelection(catalogDefault: string | null): {
  readonly model: string | null;
  readonly source: ModelSource;
} {
  assert(catalogDefault === null || parseModelParts(catalogDefault) !== null, "default model");
  const saved = stored().model;
  if (saved !== null) {
    assert(parseModelParts(saved) !== null, "stored model must be parseable");
    return { model: saved, source: "settings" };
  }
  const env = envModel();
  if (env !== null) {
    assert(parseModelParts(env) !== null, "environment model must be parseable");
    return { model: env, source: "env" };
  }
  return { model: catalogDefault, source: "default" };
}

export function validateModelValue(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new Error("model must be a string");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (parseModelParts(trimmed) === null) {
    throw new Error("model must use the provider/model format");
  }
  assert(trimmed.length <= MAX_MODEL_CHARS, "model length must stay bounded");
  return trimmed;
}

function persist(settings: StoredSettings): void {
  const file = defaultSettingsFile();
  assert(settings.model === null || parseModelParts(settings.model) !== null, "model shape");
  const keys: Record<string, string> = {};
  for (const id of PROVIDER_IDS) {
    const value = settings.keys[id];
    if (value !== null) {
      keys[id] = value;
    }
  }
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const payload = `${JSON.stringify(
    { model: settings.model, keys, disabled: settings.disabled },
    null,
    2,
  )}\n`;
  writeFileSync(tmp, payload, { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
  assert(existsSync(file), "settings file must exist after write");
  assert(readFileSync(file, "utf8").length > 0, "settings file must not be empty");
}

export function updateModelSetting(value: unknown): string | null {
  assert(value !== undefined, "model update value must be provided");
  const model = validateModelValue(value);
  const current = stored();
  const next: StoredSettings = {
    model,
    keys: { ...current.keys },
    disabled: [...current.disabled],
  };
  assert(next.model === model, "updated model must match input");
  persist(next);
  cache = next;
  assert(cache !== null, "settings cache must update");
  assert(stored().model === model, "saved model must match input");
  return model;
}

export function updateProviderKey(providerId: unknown, rawKey: unknown): ProviderId {
  if (!isProviderId(providerId)) {
    throw new Error("providerId must be a supported provider");
  }
  if (typeof rawKey !== "string") {
    throw new Error("apiKey must be a string");
  }
  const key = rawKey.trim();
  if (key.length < MIN_KEY_CHARS || key.length > MAX_KEY_CHARS) {
    throw new Error(`apiKey must be ${MIN_KEY_CHARS} to ${MAX_KEY_CHARS} characters`);
  }
  if (/[\s\u0000-\u001f]/.test(key)) {
    throw new Error("apiKey must not contain whitespace");
  }
  assert(key.length <= MAX_KEY_CHARS, "provider key must stay bounded");
  const current = stored();
  const next: StoredSettings = {
    model: current.model,
    keys: { ...current.keys, [providerId]: key },
    disabled: current.disabled.filter((id) => id !== providerId),
  };
  persist(next);
  cache = next;
  assert(next.disabled.includes(providerId) === false, "added provider must be enabled");
  assert(providerKeySource(providerId) === "settings", "saved key must be active");
  return providerId;
}

export function clearProviderKey(providerId: unknown): ProviderId {
  if (!isProviderId(providerId)) {
    throw new Error("providerId must be a supported provider");
  }
  const current = stored();
  assert(isProviderId(providerId), "provider id must be valid before clearing");
  const disabled = current.disabled.includes(providerId)
    ? [...current.disabled]
    : [...current.disabled, providerId];
  const modelParts = current.model === null ? null : parseModelParts(current.model);
  const model = modelParts?.providerId === providerId ? null : current.model;
  const next: StoredSettings = {
    model,
    keys: { ...current.keys, [providerId]: null },
    disabled,
  };
  persist(next);
  cache = next;
  assert(next.keys[providerId] === null, "cleared key slot must be null");
  assert(next.disabled.includes(providerId), "removed provider must be disabled");
  assert(providerKeySource(providerId) === "missing", "removed provider must be unavailable");
  return providerId;
}

export function publicSettings(
  snapshot: CatalogSnapshot | null,
  error: string | null,
): PublicSettings {
  assert(snapshot === null || snapshot.providers.length <= 1_000, "provider list bound");
  const selection = activeModelSelection(snapshot?.defaultModel ?? null);
  const parts = selection.model === null ? null : parseModelParts(selection.model);
  const providerId = parts?.providerId ?? null;
  const provider = snapshot?.providers.find((item) => item.id === providerId) ?? null;
  const configured = snapshot !== null && provider !== null && provider.configured;
  assert(snapshot === null || snapshot.models.length <= 10_000, "snapshot model bound");
  assert(providerId !== null || selection.model === null, "provider id requires a model");
  assert(provider === null || provider.id === providerId, "provider lookup must match");
  return {
    model: selection.model,
    modelSource: selection.source,
    providerId,
    providerName: provider?.name ?? providerId,
    configured,
    providers: snapshot?.providers ?? [],
    error,
  };
}
