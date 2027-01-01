import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { defaultDataRoot } from "../layout.ts";
import { assert } from "../manifest.ts";
import {
  isProviderId,
  parseModelParts,
  providerKey,
  providerKeySource,
  type KeySource,
  type ProviderId,
} from "./settings.ts";

export interface ModelOption {
  readonly id: string;
  readonly providerId: ProviderId;
  readonly providerName: string;
  readonly modelId: string;
  readonly name: string;
}

export interface ProviderOption {
  readonly id: ProviderId;
  readonly name: string;
  readonly configured: boolean;
  readonly keySource: KeySource;
  readonly defaultModel: string;
  readonly modelCount: number;
}

export interface CatalogSnapshot {
  readonly models: readonly ModelOption[];
  readonly providers: readonly ProviderOption[];
  readonly defaultModel: string | null;
  readonly error: string | null;
}

interface ModelPricing {
  readonly inputPerToken: number;
  readonly outputPerToken: number;
  readonly cachedInputPerToken: number | null;
}

interface RawModel {
  readonly id: string;
  readonly name: string;
  readonly pricing?: ModelPricing | null;
}

interface ProviderDefinition {
  readonly id: ProviderId;
  readonly name: string;
  readonly defaultModel: string;
  readonly staticModels: readonly string[];
  readonly fetchModels: (apiKey: string) => Promise<RawModel[]>;
  readonly createModel: (
    modelId: string,
    apiKey: string,
    sessionId: string | undefined,
  ) => LanguageModel;
}

const MODEL_FETCH_TIMEOUT_MS = 10_000;
const MAX_MODEL_RESPONSE_CHARS = 3_000_000;
const MAX_MODELS_PER_PROVIDER = 600;
const CATALOG_TTL_MS = 5 * 60_000;
const DEFAULT_MODEL_PREFERENCE = [
  "opencode/deepseek-v4.1-flash",
  "vercel/deepseek/deepseek-v4.1-flash",
  "zai/glm-4.7",
  "openrouter/deepseek/deepseek-v4.1-flash-1214",
  "openai/gpt-4.1-mini",
  "anthropic/claude-sonnet-4-5",
  "google/gemini-2.5-flash",
] as const;
const OPENCODE_BASE_URL = "https://opencode.ai/inference/go/openai/v1";
const OPENCODE_MODELS_URL = "https://opencode.ai/inference/go/v1/models";
const VERCEL_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const GATEWAY_URL_CHARS_MAX = 500;
const OPENCODE_USER_AGENT = "replay/0.2.0";
const OPENCODE_SESSION_MAX_CHARS = 120;
const OPENCODE_SESSION_PATTERN = /^[A-Za-z0-9._-]+$/;
const OPENAI_NON_CHAT = /(audio|realtime|transcribe|tts|search|embedding|image|moderation|dall-e)/;
const MAX_MODEL_CACHE_CHARS = 1_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  const record = typeof value === "object" && value !== null && !Array.isArray(value);
  assert(record || value === null || typeof value !== "object", "record type check");
  return record;
}

function stringOf(record: Record<string, unknown>, key: string): string | null {
  assert(key.length > 0, "record key must not be empty");
  const value = record[key];
  const parsed = typeof value === "string" && value.length > 0 ? value : null;
  assert(parsed === null || parsed.length > 0, "parsed string must be non-empty");
  return parsed;
}

function errorMessageOf(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
  assert(message.length <= 300, "error message must stay bounded");
  return message;
}

async function fetchJsonEndpoint(
  url: string,
  headers: Record<string, string>,
  label: string,
): Promise<unknown> {
  assert(label.length > 0, "endpoint label must not be empty");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    const text = await response.text();
    if (text.length > MAX_MODEL_RESPONSE_CHARS) {
      throw new Error(`${label} model list exceeded ${MAX_MODEL_RESPONSE_CHARS} chars`);
    }
    if (!response.ok) {
      throw new Error(`${label} model list failed (${response.status})`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${label} model list returned invalid JSON`);
    }
    assert(parsed !== null, "parsed model list must exist");
    return parsed;
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`${label} model list timed out after ${MODEL_FETCH_TIMEOUT_MS} ms`);
    }
    if (error instanceof Error && error.message.startsWith(label)) {
      throw error;
    }
    throw new Error(`${label} model list request failed: ${errorMessageOf(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

function dataArray(body: unknown): unknown[] {
  if (!isRecord(body) || !Array.isArray(body["data"])) {
    return [];
  }
  const data = body["data"];
  assert(data.length <= 10_000, "provider model data must stay bounded");
  return data;
}

function dedupeModels(models: readonly RawModel[]): RawModel[] {
  const seen = new Set<string>();
  const result: RawModel[] = [];
  for (const model of models) {
    if (seen.has(model.id) || result.length >= MAX_MODELS_PER_PROVIDER) {
      continue;
    }
    seen.add(model.id);
    result.push(model);
  }
  assert(result.length <= MAX_MODELS_PER_PROVIDER, "provider models must stay bounded");
  return result;
}

function pricingOf(entry: Record<string, unknown>, input: string, output: string) {
  assert(input !== output, "input and output prices use different fields");
  const raw = isRecord(entry["pricing"]) ? entry["pricing"] : {};
  const price = (key: string): number | null => {
    const value = Number(raw[key] ?? Number.NaN);
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const inputPerToken = price(input);
  const outputPerToken = price(output);
  if (inputPerToken === null || outputPerToken === null) return null;
  const cachedInputPerToken = price("input_cache_read");
  assert(inputPerToken >= 0 && outputPerToken >= 0, "prices must be non-negative");
  return { inputPerToken, outputPerToken, cachedInputPerToken };
}

async function fetchVercelModels(apiKey: string): Promise<RawModel[]> {
  assert(apiKey.length > 0, "Vercel AI Gateway key must not be empty");
  const headers = { Authorization: `Bearer ${apiKey}` };
  const body = await fetchJsonEndpoint(`${VERCEL_BASE_URL}/models`, headers, "Vercel");
  const models: RawModel[] = [];
  for (const entry of dataArray(body).slice(0, 2_000)) {
    if (!isRecord(entry) || entry["type"] !== "language") continue;
    const id = stringOf(entry, "id");
    const tags = Array.isArray(entry["tags"]) ? entry["tags"] : [];
    if (id === null || !tags.includes("tool-use")) continue;
    const pricing = pricingOf(entry, "input", "output");
    models.push({ id, name: stringOf(entry, "name") ?? id, pricing });
  }
  assert(models.length <= 2_000, "Vercel models must stay bounded");
  return dedupeModels(models);
}

function gatewayUrl(): string | null {
  const raw = process.env["REPLAY_GATEWAY_URL"]?.trim() ?? "";
  if (raw.length === 0) return null;
  assert(raw.length <= GATEWAY_URL_CHARS_MAX, "the gateway address must stay bounded");
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (url === null || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("REPLAY_GATEWAY_URL must be an http or https address");
  }
  assert(url.hostname.length > 0, "the gateway address needs a host");
  return raw.replace(/\/$/, "");
}

function requireGatewayUrl(): string {
  const url = gatewayUrl();
  if (url === null) throw new Error("REPLAY_GATEWAY_URL is not set");
  assert(url.startsWith("http"), "the gateway address must be a web address");
  assert(!url.endsWith("/"), "the gateway address must take a path");
  return url;
}

async function fetchGatewayModels(token: string): Promise<RawModel[]> {
  assert(token.length > 0, "the gateway token must not be empty");
  const headers = { Authorization: `Bearer ${token}` };
  const body = await fetchJsonEndpoint(`${requireGatewayUrl()}/models`, headers, "Replay gateway");
  const models: RawModel[] = [];
  for (const entry of dataArray(body).slice(0, MAX_MODELS_PER_PROVIDER)) {
    if (!isRecord(entry)) continue;
    const id = stringOf(entry, "id");
    if (id !== null) models.push({ id, name: id, pricing: pricingOf(entry, "input", "output") });
  }
  assert(models.length <= MAX_MODELS_PER_PROVIDER, "gateway models must stay bounded");
  return dedupeModels(models);
}

async function fetchOpenRouterModels(apiKey: string): Promise<RawModel[]> {
  const body = await fetchJsonEndpoint(
    "https://openrouter.ai/api/v1/models",
    {
      Authorization: `Bearer ${apiKey}`,
      "HTTP-Referer": "http://localhost:4174",
      "X-Title": "Replay",
    },
    "OpenRouter",
  );
  assert(MAX_MODELS_PER_PROVIDER > 0, "model limit must be positive");
  const models: RawModel[] = [];
  for (const entry of dataArray(body).slice(0, 2_000)) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = stringOf(entry, "id");
    if (id === null || id.startsWith("~") || id.includes(":")) {
      continue;
    }
    const params = Array.isArray(entry["supported_parameters"])
      ? entry["supported_parameters"]
      : [];
    if (params.length > 0 && !params.includes("tools")) {
      continue;
    }
    const pricing = pricingOf(entry, "prompt", "completion");
    models.push({ id, name: stringOf(entry, "name") ?? id, pricing });
  }
  assert(models.length <= 2_000, "parsed OpenRouter models must stay bounded");
  return dedupeModels(models);
}

async function fetchZaiModels(apiKey: string): Promise<RawModel[]> {
  const body = await fetchJsonEndpoint(
    "https://api.z.ai/api/paas/v4/models",
    { Authorization: `Bearer ${apiKey}` },
    "Z.AI",
  );
  const models: RawModel[] = [];
  for (const entry of dataArray(body).slice(0, 1_000)) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = stringOf(entry, "id");
    if (id !== null) {
      assert(id.length > 0, "Z.AI model id must not be empty");
      models.push({ id, name: stringOf(entry, "name") ?? id });
    }
  }
  assert(models.length <= 1_000, "Z.AI models must stay bounded");
  return dedupeModels(models);
}

async function fetchOpenAiModels(apiKey: string): Promise<RawModel[]> {
  const body = await fetchJsonEndpoint(
    "https://api.openai.com/v1/models",
    { Authorization: `Bearer ${apiKey}` },
    "OpenAI",
  );
  const models: RawModel[] = [];
  for (const entry of dataArray(body).slice(0, 2_000)) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = stringOf(entry, "id");
    if (id === null || !/^(gpt-|chatgpt-|o[1-9])/.test(id)) {
      continue;
    }
    if (OPENAI_NON_CHAT.test(id)) {
      continue;
    }
    models.push({ id, name: id });
  }
  assert(models.length <= 2_000, "OpenAI models must stay bounded");
  return dedupeModels(models);
}

async function fetchAnthropicModels(apiKey: string): Promise<RawModel[]> {
  const body = await fetchJsonEndpoint(
    "https://api.anthropic.com/v1/models?limit=100",
    { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    "Anthropic",
  );
  const models: RawModel[] = [];
  for (const entry of dataArray(body).slice(0, 500)) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = stringOf(entry, "id");
    if (id !== null) {
      models.push({ id, name: stringOf(entry, "display_name") ?? id });
    }
  }
  assert(models.length <= 500, "Anthropic models must stay bounded");
  return dedupeModels(models);
}

async function fetchGoogleModels(apiKey: string): Promise<RawModel[]> {
  const base = "https://generativelanguage.googleapis.com/v1beta/models";
  const url = `${base}?key=${encodeURIComponent(apiKey)}`;
  const body = await fetchJsonEndpoint(url, {}, "Google");
  const entries = isRecord(body) && Array.isArray(body["models"]) ? body["models"] : [];
  const models: RawModel[] = [];
  for (const entry of entries.slice(0, 1_000)) {
    if (!isRecord(entry)) {
      continue;
    }
    const methods = Array.isArray(entry["supportedGenerationMethods"])
      ? entry["supportedGenerationMethods"]
      : [];
    if (!methods.includes("generateContent")) {
      continue;
    }
    const rawName = stringOf(entry, "name");
    if (rawName === null) {
      continue;
    }
    const id = rawName.replace(/^models\//, "");
    if (id.length === 0 || /(tts|embedding|imagen|learnlm)/i.test(id)) {
      continue;
    }
    models.push({ id, name: stringOf(entry, "displayName") ?? id });
  }
  assert(models.length <= 1_000, "Google models must stay bounded");
  return dedupeModels(models);
}

function openCodeSupportsTools(entry: Record<string, unknown>): boolean {
  const capabilities = entry["capabilities"];
  if (!isRecord(capabilities)) {
    return false;
  }
  const tools = capabilities["tools"];
  if (!isRecord(tools)) {
    return false;
  }
  return tools["supported"] === true;
}

async function fetchOpenCodeModels(apiKey: string): Promise<RawModel[]> {
  assert(apiKey.length > 0, "OpenCode API key must not be empty");
  assert(OPENCODE_MODELS_URL.endsWith("/v1/models"), "OpenCode models URL must end in /v1/models");
  const body = await fetchJsonEndpoint(
    OPENCODE_MODELS_URL,
    {
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": OPENCODE_USER_AGENT,
      Accept: "application/json",
    },
    "OpenCode",
  );
  const models: RawModel[] = [];
  for (const entry of dataArray(body).slice(0, 1_000)) {
    if (!isRecord(entry) || entry["type"] !== "chat") {
      continue;
    }
    if (!openCodeSupportsTools(entry)) {
      continue;
    }
    const id = stringOf(entry, "id");
    if (id === null) {
      continue;
    }
    models.push({ id, name: stringOf(entry, "name") ?? id });
  }
  assert(models.length <= 1_000, "OpenCode models must stay bounded");
  assert(models.every((model) => model.id.length > 0), "OpenCode model ids must not be empty");
  return dedupeModels(models);
}

function openCodeSessionHeader(sessionId: string | undefined): string {
  if (sessionId === undefined) {
    const generated = randomUUID();
    assert(generated.length > 0, "generated OpenCode session id must not be empty");
    return `ses_replay_${generated}`;
  }
  assert(sessionId.length > 0, "session id must not be empty");
  assert(sessionId.length <= OPENCODE_SESSION_MAX_CHARS, "session id must stay bounded");
  assert(OPENCODE_SESSION_PATTERN.test(sessionId), "session id must be header safe");
  return `ses_${sessionId}`;
}

function createOpenCodeModel(
  modelId: string,
  apiKey: string,
  sessionId: string | undefined,
): LanguageModel {
  assert(modelId.length > 0, "OpenCode model id must not be empty");
  assert(apiKey.length > 0, "OpenCode API key must not be empty");
  const provider = createOpenAICompatible({
    name: "opencode",
    apiKey,
    baseURL: OPENCODE_BASE_URL,
    headers: {
      "User-Agent": OPENCODE_USER_AGENT,
      "x-opencode-session": openCodeSessionHeader(sessionId),
    },
  });
  return provider.chatModel(modelId);
}

function createOpenRouterModel(modelId: string, apiKey: string): LanguageModel {
  assert(modelId.length > 0, "OpenRouter model id must not be empty");
  assert(apiKey.length > 0, "OpenRouter API key must not be empty");
  const provider = createOpenAICompatible({
    name: "openrouter",
    apiKey,
    baseURL: "https://openrouter.ai/api/v1",
    headers: { "HTTP-Referer": "http://localhost:4174", "X-Title": "Replay" },
  });
  return provider.chatModel(modelId);
}

function createZaiModel(modelId: string, apiKey: string): LanguageModel {
  assert(modelId.length > 0, "Z.AI model id must not be empty");
  assert(apiKey.length > 0, "Z.AI API key must not be empty");
  const provider = createOpenAICompatible({
    name: "zai",
    apiKey,
    baseURL: "https://api.z.ai/api/paas/v4",
  });
  return provider.chatModel(modelId);
}

function createVercelModel(modelId: string, apiKey: string): LanguageModel {
  assert(modelId.length > 0, "Vercel model id must not be empty");
  assert(apiKey.length > 0, "Vercel AI Gateway key must not be empty");
  return createOpenAICompatible({ name: "vercel", apiKey, baseURL: VERCEL_BASE_URL })
    .chatModel(modelId);
}

function createGatewayModel(modelId: string, token: string): LanguageModel {
  assert(modelId.length > 0, "the gateway model id must not be empty");
  assert(token.length > 0, "the gateway token must not be empty");
  const baseURL = requireGatewayUrl();
  return createOpenAICompatible({ name: "gateway", apiKey: token, baseURL }).chatModel(modelId);
}

function staticModels(ids: readonly string[]): RawModel[] {
  assert(ids.length > 0, "static model list must not be empty");
  assert(ids.length <= MAX_MODELS_PER_PROVIDER, "static model list must stay bounded");
  return ids.map((id) => ({ id, name: id }));
}

const PROVIDER_DEFINITIONS: readonly ProviderDefinition[] = [
  {
    id: "openai",
    name: "OpenAI",
    defaultModel: "gpt-4.1-mini",
    staticModels: ["gpt-4.1-mini", "gpt-4.1", "gpt-4o-mini"],
    fetchModels: fetchOpenAiModels,
    createModel: (modelId, apiKey) => createOpenAI({ apiKey })(modelId),
  },
  {
    id: "anthropic",
    name: "Anthropic",
    defaultModel: "claude-sonnet-4-5",
    staticModels: ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-opus-4-1"],
    fetchModels: fetchAnthropicModels,
    createModel: (modelId, apiKey) => createAnthropic({ apiKey })(modelId),
  },
  {
    id: "google",
    name: "Google",
    defaultModel: "gemini-2.5-flash",
    staticModels: ["gemini-2.5-flash", "gemini-2.5-pro"],
    fetchModels: fetchGoogleModels,
    createModel: (modelId, apiKey) => createGoogle({ apiKey })(modelId),
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    defaultModel: "deepseek/deepseek-v4.1-flash-1214",
    staticModels: ["deepseek/deepseek-v4.1-flash-1214", "moonshotai/kimi-k3.2-flash"],
    fetchModels: fetchOpenRouterModels,
    createModel: createOpenRouterModel,
  },
  {
    id: "zai",
    name: "Z.AI",
    defaultModel: "glm-4.7",
    staticModels: ["glm-4.7", "glm-4.6", "glm-4.5"],
    fetchModels: fetchZaiModels,
    createModel: createZaiModel,
  },
  {
    id: "opencode",
    name: "OpenCode",
    defaultModel: "deepseek-v4.1-flash",
    staticModels: [
      "deepseek-v4.1-flash",
      "deepseek-v4-pro",
      "kimi-k3.1-pro",
      "kimi-k3",
      "glm-5.3",
      "glm-5.3-flash",
      "qwen3.8-max",
    ],
    fetchModels: fetchOpenCodeModels,
    createModel: createOpenCodeModel,
  },
  {
    id: "vercel",
    name: "Vercel AI Gateway",
    defaultModel: "deepseek/deepseek-v4.1-flash",
    staticModels: ["deepseek/deepseek-v4.1-flash", "zai/glm-5.3", "moonshotai/kimi-k3.1-pro"],
    fetchModels: fetchVercelModels,
    createModel: createVercelModel,
  },
  {
    id: "gateway",
    name: "Replay gateway",
    defaultModel: "deepseek-v4.1-flash",
    staticModels: ["deepseek-v4.1-flash"],
    fetchModels: fetchGatewayModels,
    createModel: createGatewayModel,
  },
];

function providerById(providerId: string): ProviderDefinition | null {
  assert(providerId.length > 0, "provider id must not be empty");
  return PROVIDER_DEFINITIONS.find((definition) => definition.id === providerId) ?? null;
}

export function createLanguageModel(model: string, sessionId?: string): LanguageModel {
  const parts = parseModelParts(model);
  if (parts === null) {
    throw new Error(`invalid model "${model}"`);
  }
  const definition = providerById(parts.providerId);
  if (definition === null) {
    throw new Error(`unsupported model provider "${parts.providerId}"`);
  }
  if (!isProviderId(parts.providerId)) {
    throw new Error(`unsupported model provider "${parts.providerId}"`);
  }
  const apiKey = providerKey(parts.providerId);
  if (apiKey === null) {
    throw new Error(`No API key configured for ${definition.name}`);
  }
  assert(parts.modelId.length > 0, "model id must be non-empty");
  const languageModel = definition.createModel(parts.modelId, apiKey, sessionId);
  assert(languageModel !== null, "provider must create a language model");
  return languageModel;
}

function modelCacheFile(): string {
  const configured = process.env["REPLAY_WEB_MODEL_CACHE_FILE"];
  if (configured !== undefined && configured.length > 0) {
    return resolve(configured);
  }
  return join(defaultDataRoot(), "web-models-cache.json");
}

function parseCachedPricing(raw: unknown): ModelPricing | null {
  if (!isRecord(raw)) {
    return null;
  }
  const input = raw["inputPerToken"];
  const output = raw["outputPerToken"];
  const cached = raw["cachedInputPerToken"];
  if (
    typeof input !== "number" ||
    typeof output !== "number" ||
    !Number.isFinite(input) ||
    !Number.isFinite(output) ||
    input < 0 ||
    output < 0
  ) {
    return null;
  }
  const cachedInputPerToken =
    typeof cached === "number" && Number.isFinite(cached) && cached >= 0 ? cached : null;
  return { inputPerToken: input, outputPerToken: output, cachedInputPerToken };
}

function parseCachedModels(raw: unknown): RawModel[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const models: RawModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw.slice(0, MAX_MODELS_PER_PROVIDER)) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = stringOf(entry, "id");
    if (id === null || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const pricing = parseCachedPricing(entry["pricing"]);
    models.push({ id, name: stringOf(entry, "name") ?? id, pricing });
  }
  assert(models.length <= MAX_MODELS_PER_PROVIDER, "cached model list must stay bounded");
  return models;
}

function loadModelCache(): Partial<Record<ProviderId, RawModel[]>> {
  const file = modelCacheFile();
  if (!existsSync(file)) {
    return {};
  }
  try {
    const text = readFileSync(file, "utf8");
    if (text.length > MAX_MODEL_CACHE_CHARS) {
      return {};
    }
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed["version"] !== 1 || !isRecord(parsed["providers"])) {
      return {};
    }
    const providers = parsed["providers"];
    const cache: Partial<Record<ProviderId, RawModel[]>> = {};
    for (const definition of PROVIDER_DEFINITIONS) {
      const models = parseCachedModels(providers[definition.id]);
      if (models.length > 0) {
        cache[definition.id] = models;
      }
    }
    return cache;
  } catch {
    return {};
  }
}

function saveModelCache(cache: Partial<Record<ProviderId, RawModel[]>>): void {
  const file = modelCacheFile();
  const providers: Record<string, RawModel[]> = {};
  for (const definition of PROVIDER_DEFINITIONS) {
    const models = cache[definition.id];
    if (models !== undefined && models.length > 0) {
      providers[definition.id] = models;
    }
  }
  const serialized = JSON.stringify({ version: 1, providers }, null, 2);
  assert(serialized.length > 0, "model cache must serialize");
  assert(serialized.length <= MAX_MODEL_CACHE_CHARS, "model cache must stay bounded");
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${serialized}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  assert(existsSync(file), "model cache file must exist after write");
}

export function pricingForModel(model: string): ModelPricing | null {
  const parts = parseModelParts(model);
  if (parts === null) {
    return null;
  }
  const providerId = parts.providerId as ProviderId;
  assert(providerId.length > 0, "pricing lookup needs a provider id");
  const cache = loadModelCache();
  const direct = cache[providerId]?.find((item) => item.id === parts.modelId);
  if (direct?.pricing !== undefined && direct.pricing !== null) {
    return direct.pricing;
  }
  const openRouter = cache["openrouter"] ?? [];
  const prefixByProvider: Partial<Record<ProviderId, string>> = {
    zai: "z-ai",
    openai: "openai",
    anthropic: "anthropic",
    google: "google",
  };
  const prefix = prefixByProvider[parts.providerId as ProviderId];
  if (prefix === undefined) {
    return null;
  }
  const equivalent = openRouter.find((item) => item.id === `${prefix}/${parts.modelId}`);
  return equivalent?.pricing ?? null;
}

export class ModelCatalog {
  private snapshotCache: CatalogSnapshot | null = null;
  private cacheAt = 0;
  private loading: Promise<CatalogSnapshot> | null = null;

  private async loadProvider(
    definition: ProviderDefinition,
    cache: Partial<Record<ProviderId, RawModel[]>>,
    updates: Partial<Record<ProviderId, RawModel[]>>,
  ): Promise<{
    readonly provider: ProviderOption;
    readonly models: readonly ModelOption[];
  }> {
    assert(definition.staticModels.length > 0, "provider needs static fallback models");
    assert(definition.defaultModel.length > 0, "provider needs a default model");
    const apiKey = providerKey(definition.id);
    const keySource = providerKeySource(definition.id);
    const cached = cache[definition.id] ?? [];
    let rawModels: RawModel[] = [];
    if (apiKey !== null) {
      try {
        rawModels = await definition.fetchModels(apiKey);
      } catch (error) {
        if (definition.id === "gateway") throw error;
        rawModels = [];
      }
      if (rawModels.length > 0) {
        const signature = (models: readonly RawModel[]): string =>
          models
            .map((model) => {
              const pricing = model.pricing;
              const priceKey = pricing === undefined || pricing === null
                ? ""
                : [
                  pricing.inputPerToken, pricing.outputPerToken, pricing.cachedInputPerToken,
                ].join(":");
              return `${model.id}|${model.name}|${priceKey}`;
            })
            .join("\n");
        if (signature(cached) !== signature(rawModels)) {
          updates[definition.id] = rawModels;
        }
      }
    }
    if (rawModels.length === 0) {
      rawModels = cached.length > 0 ? cached : staticModels(definition.staticModels);
    }
    const models = rawModels.slice(0, MAX_MODELS_PER_PROVIDER).map((raw): ModelOption => ({
      id: `${definition.id}/${raw.id}`,
      providerId: definition.id,
      providerName: definition.name,
      modelId: raw.id,
      name: raw.name,
    }));
    const chosenDefault =
      models.find((model) => model.modelId === definition.defaultModel)?.modelId ??
      models[0]?.modelId ??
      definition.defaultModel;
    const configured = apiKey !== null;
    const provider: ProviderOption = {
      id: definition.id,
      name: definition.name,
      configured,
      keySource,
      defaultModel: `${definition.id}/${chosenDefault}`,
      modelCount: models.length,
    };
    assert(provider.configured === (keySource !== "missing"), "key source must match config");
    assert(provider.modelCount <= MAX_MODELS_PER_PROVIDER, "model count must stay bounded");
    return { provider, models };
  }

  private async load(): Promise<CatalogSnapshot> {
    assert(PROVIDER_DEFINITIONS.length > 0, "provider registry must not be empty");
    const cache = loadModelCache();
    const updates: Partial<Record<ProviderId, RawModel[]>> = {};
    const definitions = PROVIDER_DEFINITIONS
      .filter((definition) => definition.id !== "gateway" || gatewayUrl() !== null);
    const loaded = await Promise.all(
      definitions.map((definition) => this.loadProvider(definition, cache, updates)),
    );
    if (Object.keys(updates).length > 0) {
      saveModelCache({ ...cache, ...updates });
    }
    assert(loaded.length === definitions.length, "provider load count must match");
    const providers: ProviderOption[] = [];
    const models: ModelOption[] = [];
    for (const entry of loaded) {
      providers.push(entry.provider);
      models.push(...entry.models);
    }
    const configuredIds = new Set(
      providers.filter((provider) => provider.configured).map((provider) => provider.id),
    );
    const configuredModels = models.filter((model) => configuredIds.has(model.providerId));
    const configuredCount = configuredIds.size;
    const preferred =
      DEFAULT_MODEL_PREFERENCE.find((id) =>
        configuredModels.some((model) => model.id === id),
      ) ??
      configuredModels[0]?.id ??
      null;
    const error = configuredCount === 0
      ? "No model provider keys configured. Add a provider key in Settings."
      : null;
    assert(models.length <= PROVIDER_DEFINITIONS.length * MAX_MODELS_PER_PROVIDER, "models bound");
    assert(preferred === null || preferred.includes("/"), "default model must include provider");
    return { models, providers, defaultModel: preferred, error };
  }

  async snapshot(force = false): Promise<CatalogSnapshot> {
    assert(typeof force === "boolean", "force flag must be boolean");
    const fresh = Date.now() - this.cacheAt < CATALOG_TTL_MS;
    if (!force && this.snapshotCache !== null && fresh) {
      return this.snapshotCache;
    }
    if (this.loading !== null) {
      return this.loading;
    }
    assert(CATALOG_TTL_MS > 0, "catalog cache ttl must be positive");
    const load = this.load()
      .then((snapshot) => {
        assert(snapshot.models.every((model) => model.id.includes("/")), "model id format");
        this.snapshotCache = snapshot;
        this.cacheAt = Date.now();
        this.loading = null;
        return snapshot;
      })
      .catch((error: unknown) => {
        this.loading = null;
        throw error;
      });
    this.loading = load;
    return load;
  }

  async invalidate(): Promise<CatalogSnapshot> {
    this.snapshotCache = null;
    this.cacheAt = 0;
    this.loading = null;
    const snapshot = await this.snapshot(true);
    assert(snapshot.providers.length === PROVIDER_DEFINITIONS.length, "provider count");
    assert(
      snapshot.models.length <= PROVIDER_DEFINITIONS.length * MAX_MODELS_PER_PROVIDER,
      "model bound",
    );
    return snapshot;
  }
}
