import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText } from "ai";
import { createLanguageModel, ModelCatalog, pricingForModel } from "../src/server/providers.ts";
import { createHandler } from "../src/server/server.ts";
import { PROVIDER_IDS, providerKeySource, updateProviderKey } from "../src/server/settings.ts";
import { SessionStore } from "../src/server/store.ts";
import { TargetStore } from "../src/server/targets.ts";
import { isFatalProviderError, rateLimitDelayMs } from "../src/qa/turn-loop.ts";
import { findReportedCost } from "../src/qa/usage.ts";

const root = mkdtempSync(join(tmpdir(), "replay-providers-"));
const realFetch = globalThis.fetch;
const realEnv = { ...process.env };
const requests: { url: string; key: string | null; body: string }[] = [];
let windowSpent = false;
let gatewayDown = false;
let modelsHeld: Promise<void> | null = null;

const price = { input: "0.0000003", output: "0.0000012", input_cache_read: "0.000000007" };
const models = [
  { id: "deepseek/deepseek-v4.1-flash", type: "language", tags: ["tool-use"], pricing: price },
  { id: "vendor/no-tools", type: "language", tags: ["vision"], pricing: price },
  { id: "vendor/pictures", type: "image", tags: ["tool-use"], pricing: {} },
];

function reply(url: string): Response {
  if (gatewayDown && url.includes("gateway.test")) return new Response("no", { status: 503 });
  if (url.endsWith("/models")) return Response.json({ data: models });
  if (windowSpent) {
    const message = "Your Vercel Token Pass 5-hour limit is used up.";
    return Response.json({ error: { message, type: "rate_limit_exceeded" } },
      { status: 429, headers: { "retry-after": "9000" } });
  }
  return Response.json({
    id: "1", created: 1, model: "deepseek/deepseek-v4.1-flash",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 100, completion_tokens: 5, total_tokens: 105,
      prompt_tokens_details: { cached_tokens: 90 }, cost: 0.25,
    },
  });
}

beforeAll(() => {
  for (const name of Object.keys(process.env)) {
    if (name.endsWith("_API_KEY")) delete process.env[name];
  }
  process.env["REPLAY_WEB_SETTINGS_FILE"] = join(root, "settings.json");
  process.env["REPLAY_WEB_MODEL_CACHE_FILE"] = join(root, "models.json");
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const key = new Headers(init?.headers).get("authorization");
    requests.push({ url, key, body: String(init?.body ?? "") });
    const answer = reply(url);
    if (modelsHeld !== null) await modelsHeld;
    return answer;
  };
  globalThis.fetch = Object.assign(fake, { preconnect: realFetch.preconnect });
  updateProviderKey("vercel", "test-key-vercel");
});

afterAll(() => {
  globalThis.fetch = realFetch;
  process.env = realEnv;
  rmSync(root, { recursive: true, force: true });
});

async function askProviders(
  action: "connect" | "disconnect", body: Record<string, string>,
): Promise<{ status: number; error: string | null; configured: string[] }> {
  const handler = createHandler({
    targets: new TargetStore(join(root, "targets.json")),
    store: new SessionStore(join(root, "sessions")),
  });
  const response = await handler(new Request(`http://127.0.0.1:4174/api/providers/${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const { settings } = await response.json() as {
    settings?: { error: string | null; providers: { id: string; configured: boolean }[] };
  };
  const configured = (settings?.providers ?? []).filter((provider) => provider.configured);
  return {
    status: response.status,
    error: settings?.error ?? null,
    configured: configured.map((provider) => provider.id),
  };
}

test("adding and removing a provider key succeeds when no gateway is set", async () => {
  expect(process.env["REPLAY_GATEWAY_URL"]).toBeUndefined();
  const added = await askProviders("connect", { providerId: "zai", apiKey: "test-key-zai" });
  expect(added).toEqual({ status: 200, error: null, configured: ["zai", "vercel"] });
  const removed = await askProviders("disconnect", { providerId: "zai" });
  expect(removed).toEqual({ status: 200, error: null, configured: ["vercel"] });
  const refused = await askProviders("connect", { providerId: "zai", apiKey: "short" });
  expect(refused.status).toBe(400);
  expect(providerKeySource("zai")).toBe("missing");
});

test("a model list that was loading when a key changed does not come back", async () => {
  const held = Promise.withResolvers<void>();
  const catalog = new ModelCatalog();
  modelsHeld = held.promise;
  const older = catalog.snapshot();
  modelsHeld = null;
  updateProviderKey("zai", "test-key-zai");
  catalog.invalidate();
  const isReady = (snapshot: Awaited<typeof older>): boolean =>
    snapshot.providers.some((provider) => provider.id === "zai" && provider.configured);
  expect(isReady(await catalog.snapshot())).toBe(true);
  held.resolve();
  expect(isReady(await older)).toBe(false);
  expect(isReady(await catalog.snapshot())).toBe(true);
  expect((await askProviders("disconnect", { providerId: "zai" })).status).toBe(200);
});

test("Vercel lists tool-capable chat models with their cached price", async () => {
  const catalog = await new ModelCatalog().snapshot(true);
  expect(catalog.providers.map((provider) => provider.id) as string[])
    .toEqual(PROVIDER_IDS.filter((id) => id !== "gateway"));
  expect(catalog.defaultModel).toBe("vercel/deepseek/deepseek-v4.1-flash");
  expect(catalog.models.filter((model) => model.providerId === "vercel").map((model) => model.id))
    .toEqual(["vercel/deepseek/deepseek-v4.1-flash"]);
  expect(pricingForModel("vercel/deepseek/deepseek-v4.1-flash")).toEqual({
    inputPerToken: 3e-7, outputPerToken: 1.2e-6, cachedInputPerToken: 7e-9,
  });
});

test("Vercel runs go to the gateway and a spent window is fatal", async () => {
  const model = createLanguageModel("vercel/deepseek/deepseek-v4.1-flash");
  const { text, usage } = await generateText({ model, prompt: "hi", maxRetries: 0 });
  expect(text).toBe("ok");
  expect(usage.inputTokenDetails.cacheReadTokens).toBe(90);
  const sent = requests.at(-1);
  expect(sent?.url).toBe("https://ai-gateway.vercel.sh/v1/chat/completions");
  expect(sent?.key).toBe("Bearer test-key-vercel");
  expect(JSON.parse(sent?.body ?? "{}").model).toBe("deepseek/deepseek-v4.1-flash");
  windowSpent = true;
  const error = await generateText({ model, prompt: "hi", maxRetries: 0 })
    .catch((caught: unknown) => caught);
  expect(isFatalProviderError(error)).toBe(true);
  expect(rateLimitDelayMs(error)).toBeNull();
});

test("a gateway run sends its token to the configured address and takes its cost", async () => {
  process.env["REPLAY_GATEWAY_TOKEN"] = "rpl_test-token";
  expect(() => createLanguageModel("gateway/deepseek-v4.1-flash")).toThrow("REPLAY_GATEWAY_URL");
  process.env["REPLAY_GATEWAY_URL"] = "file:///etc/passwd";
  expect(() => createLanguageModel("gateway/deepseek-v4.1-flash")).toThrow("http or https");
  process.env["REPLAY_GATEWAY_URL"] = "http://gateway.test/v1/";
  const catalog = await new ModelCatalog().snapshot(true);
  expect(catalog.providers.find((provider) => provider.id === "gateway")?.configured).toBe(true);
  expect(requests.map((request) => request.url)).toContain("http://gateway.test/v1/models");
  windowSpent = false;
  const model = createLanguageModel("gateway/deepseek-v4.1-flash");
  const { usage } = await generateText({ model, prompt: "hi", maxRetries: 0 });
  const sent = requests.at(-1);
  expect(sent?.url).toBe("http://gateway.test/v1/chat/completions");
  expect(sent?.key).toBe("Bearer rpl_test-token");
  expect(findReportedCost(undefined, usage.raw)).toBe(0.25);
});

test("a gateway that does not answer is reported, not hidden behind example models", async () => {
  process.env["REPLAY_GATEWAY_TOKEN"] = "rpl_test-token";
  process.env["REPLAY_GATEWAY_URL"] = "http://gateway.test/v1";
  gatewayDown = true;
  await expect(new ModelCatalog().snapshot(true)).rejects.toThrow("Replay gateway");
  const added = await askProviders("connect", { providerId: "zai", apiKey: "test-key-zai" });
  expect(added.status).toBe(200);
  expect(added.error).toContain("Replay gateway");
  expect(providerKeySource("zai")).toBe("settings");
  const removed = await askProviders("disconnect", { providerId: "zai" });
  expect(removed.status).toBe(200);
  expect(providerKeySource("zai")).toBe("missing");
  gatewayDown = false;
  expect((await new ModelCatalog().snapshot(true)).error).toBeNull();
});
