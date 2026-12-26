import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseAgentCheckpoint, runAgent, SessionStoppedError } from "../src/server/agent.ts";
import { seedSelfHostTarget, TargetInputError, TargetStore } from "../src/server/targets.ts";
import { createHandler } from "../src/server/server.ts";
import {
  clearProviderKey,
  parseModelParts,
  providerKey,
  providerKeySource,
  updateProviderKey,
  validateModelValue,
} from "../src/server/settings.ts";
import { SessionStore } from "../src/server/store.ts";

const root = mkdtempSync(join(tmpdir(), "replay-server-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeHandler() {
  const targets = new TargetStore(join(root, "targets.json"));
  const store = new SessionStore(join(root, "sessions"));
  return { targets, store, handler: createHandler({ targets, store }) };
}

async function call(
  handler: (request: Request) => Promise<Response>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await handler(new Request(`http://127.0.0.1:4174${path}`, init));
  const parsed = (await response.json()) as Record<string, unknown>;
  return { status: response.status, body: parsed };
}

describe("targets store", () => {
  test("persists create, update and delete across store reloads", () => {
    const file = join(root, "store-targets.json");
    const store = new TargetStore(file);
    const created = store.create({
      name: "Linkding local",
      url: "http://127.0.0.1:50700",
      description: "Local target",
    });
    expect(created.name).toBe("Linkding local");
    expect(created.url).toBe("http://127.0.0.1:50700/");
    const reloaded = new TargetStore(file);
    expect(reloaded.list().length).toBe(1);
    const updated = reloaded.update(created.id, { name: "Linkding QA", description: "" });
    expect(updated?.name).toBe("Linkding QA");
    expect(updated?.description).toBeNull();
    const again = new TargetStore(file);
    expect(again.get(created.id)?.name).toBe("Linkding QA");
    expect(again.delete(created.id)).toBe(true);
    expect(new TargetStore(file).list().length).toBe(0);
  });

  test("rejects invalid names and URLs", () => {
    const store = new TargetStore(join(root, "invalid-targets.json"));
    expect(() => store.create({ name: "", url: "http://127.0.0.1:1" })).toThrow(TargetInputError);
    expect(() => store.create({ name: "Bad", url: "ftp://127.0.0.1" })).toThrow(TargetInputError);
    expect(() => store.create({ name: "Bad", url: "not a url" })).toThrow(TargetInputError);
  });

  test("seeds the self-host target once when the store file is missing", () => {
    const file = join(root, "seed-targets.json");
    const store = new TargetStore(file);
    const seeded = seedSelfHostTarget(store, "http://127.0.0.1:4174/");
    expect(seeded?.name).toBe("Self host");
    expect(seeded?.url).toBe("http://127.0.0.1:4174/");
    expect(new TargetStore(file).list().map((target) => target.name)).toEqual(["Self host"]);
    expect(seedSelfHostTarget(store, "http://127.0.0.1:4174/")).toBeNull();
    expect(new TargetStore(file).list().length).toBe(1);
  });

  test("does not seed when the targets file already exists", () => {
    const file = join(root, "existing-targets.json");
    const store = new TargetStore(file);
    store.create({ name: "Linkding", url: "http://127.0.0.1:50700/" });
    expect(seedSelfHostTarget(store, "http://127.0.0.1:4174/")).toBeNull();
    expect(new TargetStore(file).list().map((target) => target.name)).toEqual(["Linkding"]);
  });
});

describe("targets API", () => {
  test("lists, creates, renames and deletes targets", async () => {
    const { handler } = makeHandler();
    const created = await call(handler, "POST", "/api/targets", {
      name: "Linkding",
      url: "http://127.0.0.1:50700/",
      description: "Local test target",
    });
    expect(created.status).toBe(201);
    const id = (created.body["target"] as { id: string }).id;
    const listed = await call(handler, "GET", "/api/targets");
    expect((listed.body["targets"] as unknown[]).length).toBe(1);
    const patched = await call(handler, "PATCH", `/api/targets/${id}`, {
      name: "Linkding renamed",
    });
    expect(patched.status).toBe(200);
    expect((patched.body["target"] as { name: string }).name).toBe("Linkding renamed");
    const bad = await call(handler, "POST", "/api/targets", { name: "Bad", url: "javascript:x" });
    expect(bad.status).toBe(400);
    const deleted = await call(handler, "DELETE", `/api/targets/${id}`);
    expect(deleted.status).toBe(200);
    const missing = await call(handler, "GET", `/api/targets/${id}`);
    expect(missing.status).toBe(404);
  });

  test("session start rejects invalid input before resolving the catalog", async () => {
    const { handler } = makeHandler();
    const missingInstruction = await call(handler, "POST", "/api/sessions", {
      targetId: "c-missing",
      model: "zai/glm-4.7",
    });
    expect(missingInstruction.status).toBe(400);
    const missingTarget = await call(handler, "POST", "/api/sessions", {
      instruction: "test",
      targetId: "c-0000-000000000000",
      model: "zai/glm-4.7",
    });
    expect(missingTarget.status).toBe(400);
    expect(String(missingTarget.body["error"])).toContain("target not found");
    const badModel = await call(handler, "POST", "/api/sessions", {
      instruction: "test",
      targetUrl: "http://127.0.0.1:50700/",
      model: "not-a-model",
    });
    expect(badModel.status).toBe(400);
  });

  test("takeover requires an active paused session and validates missing ids", async () => {
    const { handler, store } = makeHandler();
    const missing = await call(handler, "POST", "/api/sessions/s-test-12345678/takeover", {
      action: "snapshot",
      args: {},
    });
    expect(missing.status).toBe(404);
    const id = "s-test-12345679";
    store.create({
      id,
      instruction: "Paused session takeover.",
      targetUrl: "http://127.0.0.1:50700/",
      maxSteps: 10,
      targetRoot: null,
      targetInstance: null,
      model: "zai/glm-4.7",
      status: "completed",
      verdict: "unknown",
      summary: "ok",
      findings: [],
      error: null,
      startedAt: 1,
      finishedAt: 2,
      durationMs: 1,
      stepCount: 0,
      artifacts: { video: null, trace: null, telemetry: null },
    });
    const inactive = await call(handler, "POST", `/api/sessions/${id}/takeover`, {
      action: "snapshot",
      args: {},
    });
    expect(inactive.status).toBe(409);
    expect(String(inactive.body["error"])).toContain("not running");
    const noResume = await call(handler, "POST", `/api/sessions/${id}/resume`, {});
    expect(noResume.status).toBe(200);
    expect(noResume.body["paused"]).toBe(false);
  });
});

describe("artifact byte ranges", () => {
  test("serves video byte ranges for seeking", async () => {
    const { handler, store } = makeHandler();
    const id = "s-test-12345678";
    store.create({
      id,
      instruction: "Verify the invariants for the feature branch.",
      targetUrl: "http://127.0.0.1:50700/",
      maxSteps: 40,
      targetRoot: null,
      targetInstance: null,
      model: "zai/glm-4.7",
      status: "completed",
      verdict: "passed",
      summary: "ok",
      findings: [],
      error: null,
      startedAt: 1,
      finishedAt: 2,
      durationMs: 1,
      stepCount: 0,
      artifacts: { video: "video.webm", trace: null, telemetry: null },
    });
    mkdirSync(store.artifactsDir(id), { recursive: true });
    writeFileSync(store.artifactPath(id, "video.webm"), "0123456789");
    const path = `http://127.0.0.1:4174/api/sessions/${id}/artifacts/video.webm`;
    const full = await handler(new Request(path));
    expect(full.status).toBe(200);
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("content-length")).toBe("10");
    expect(await full.text()).toBe("0123456789");
    const range = await handler(new Request(path, { headers: { range: "bytes=2-5" } }));
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(range.headers.get("content-length")).toBe("4");
    expect(await range.text()).toBe("2345");
    const suffix = await handler(new Request(path, { headers: { range: "bytes=-3" } }));
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe("bytes 7-9/10");
    expect(await suffix.text()).toBe("789");
    const open = await handler(new Request(path, { headers: { range: "bytes=7-" } }));
    expect(open.status).toBe(206);
    expect(await open.text()).toBe("789");
    const invalid = await handler(new Request(path, { headers: { range: "bytes=50-" } }));
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toBe("bytes */10");
    const head = await handler(new Request(path, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("10");
    expect(await head.text()).toBe("");
  });
});

describe("stopped agent preflight", () => {
  test("does not call the browser or model when already stopped", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runAgent({
      sessionId: "s-test-12345678",
      instruction: "Verify the invariants for the feature branch.",
      targetUrl: "http://127.0.0.1:50700/",
      targetName: null,
      targetDescription: null,
      source: null,
      maxSteps: 1,
      model: "zai/glm-4.7",
      signal: controller.signal,
      browser: null,
      initialSnapshot: { url: "http://127.0.0.1:50700/", title: "", elements: [], text: "" },
      state: { load: () => null, save: () => {} },
      onEvent: () => {},
    } as never)).rejects.toBeInstanceOf(SessionStoppedError);
  });
});

describe("session checkpoints", () => {
  test("stores and reads agent checkpoints per session", () => {
    const store = new SessionStore(join(root, "state-sessions"));
    const id = "s-test-12345678";
    const state = {
      version: 1,
      messages: [{ role: "user", content: "hi" }],
      actions: 1,
      finish: null,
    };
    store.writeAgentState(id, state);
    expect(store.readAgentState(id)).toEqual(state);
    expect(store.readAgentState("s-miss-12345678")).toBeNull();
    const parsed = parseAgentCheckpoint({
      version: 1,
      messages: [{ role: "user", content: "hi" }],
      actions: 1,
      sourceReads: 2,
      finish: { verdict: "passed", summary: "ok", findings: [] },
    });
    expect(parsed?.finish?.verdict).toBe("passed");
    expect(parsed?.finish?.summary).toBe("ok");
    expect(parsed?.sourceReads).toBe(2);
    const legacy = parseAgentCheckpoint({
      version: 1,
      messages: [{ role: "user", content: "hi" }],
      actions: 0,
      finish: null,
    });
    expect(legacy?.sourceReads).toBe(0);
  });
});

describe("model settings", () => {
  test("accepts provider/model ids with slashes and variants", () => {
    expect(parseModelParts("zai/glm-4.7")).toEqual({
      providerId: "zai",
      modelId: "glm-4.7",
      variant: null,
    });
    expect(parseModelParts("openrouter/deepseek/deepseek-v4.1-flash-1214#max")).toEqual({
      providerId: "openrouter",
      modelId: "deepseek/deepseek-v4.1-flash-1214",
      variant: "max",
    });
    expect(parseModelParts("bad")).toBeNull();
    expect(validateModelValue("")).toBeNull();
    expect(() => validateModelValue("missing-provider")).toThrow();
  });

  test("stores provider keys locally without exposing them in public settings", () => {
    process.env["REPLAY_WEB_SETTINGS_FILE"] = join(root, "web-settings.json");
    updateProviderKey("zai", "test-key-12345678");
    expect(providerKeySource("zai")).toBe("settings");
    expect(providerKey("zai")).toBe("test-key-12345678");
    clearProviderKey("zai");
    expect(providerKeySource("zai")).not.toBe("settings");
    expect(providerKeySource("zai")).toBe("missing");
    updateProviderKey("zai", "test-key-87654321");
    expect(providerKeySource("zai")).toBe("settings");
    clearProviderKey("zai");
    expect(() => updateProviderKey("unknown", "test-key-12345678")).toThrow();
    expect(() => updateProviderKey("zai", "short")).toThrow();
  });
});
