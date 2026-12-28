import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveFreshVerificationContext } from "../src/verifier/orchestrator.ts";
import {
  RemoteFreshTargetOrchestrator,
} from "../src/verifier/remote-runner.ts";

const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-remote-runner-"));
mkdirSync(join(fixtureRoot, ".replay", "target"), { recursive: true });
writeFileSync(
  join(fixtureRoot, ".replay", "target.json"),
  JSON.stringify({
    version: 1,
    id: "remote-runner-fixture",
    name: "Remote runner fixture",
    build: {
      kind: "dockerfile",
      dockerfile: ".replay/target/Dockerfile",
      context: ".",
    },
    entryPort: 8080,
    health: { path: "/", expectStatus: 200 },
  }),
);
writeFileSync(join(fixtureRoot, ".replay", "target", "Dockerfile"), "FROM scratch\n");

interface RunnerCall {
  readonly method: string;
  readonly path: string;
  readonly auth: string | null;
  readonly body: Record<string, unknown> | null;
}

const calls: RunnerCall[] = [];
const instances = new Map<string, string>();
let failDelete: string | null = null;
let counter = 0;
let port = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request): Promise<Response> {
    const url = new URL(request.url);
    const auth = request.headers.get("authorization");
    if (url.pathname === "/instances" && request.method === "POST") {
      const body = (await request.json()) as Record<string, unknown>;
      calls.push({ method: "POST", path: url.pathname, auth, body });
      const sessionId = String(body["sessionId"] ?? "");
      if (sessionId.includes("fail")) {
        return new Response("runner failed", { status: 500 });
      }
      if (sessionId.includes("badjson")) {
        return new Response("not-json", { status: 200 });
      }
      if (sessionId.includes("hang")) {
        await sleep(600);
      }
      counter += 1;
      const name = `rr-${counter}`;
      instances.set(name, sessionId);
      const revision = sessionId.includes("mismatch")
        ? "deadbeef0000"
        : String(body["revision"] ?? "");
      return Response.json({
        instance: name,
        entryUrl: `http://127.0.0.1:${port}/instance/${name}`,
        mode: body["modeId"],
        revision,
        imageId: "sha256:remote",
        imageFingerprint: null,
      });
    }
    if (url.pathname.startsWith("/instances/") && request.method === "DELETE") {
      const name = decodeURIComponent(url.pathname.slice("/instances/".length));
      calls.push({ method: "DELETE", path: url.pathname, auth, body: null });
      if (failDelete === name) {
        return new Response("delete failed", { status: 500 });
      }
      instances.delete(name);
      return Response.json({ deleted: true });
    }
    return new Response("not found", { status: 404 });
  },
});

port = server.port ?? 0;
afterAll(() => {
  delete process.env["REPLAY_TARGET_RUNNER_TOKEN"];
  server.stop(true);
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function runner(maxFresh: number, timeoutMs = 5_000): RemoteFreshTargetOrchestrator {
  return new RemoteFreshTargetOrchestrator({
    endpoint: `http://127.0.0.1:${port}/`,
    maxFresh,
    timeoutMs,
  });
}

describe("remote fresh target runner lifecycle", () => {
  test("provisions under the pool cap, binds revisions and deletes idempotently", async () => {
    process.env["REPLAY_TARGET_RUNNER_TOKEN"] = "runner-token";
    const context = await resolveFreshVerificationContext(fixtureRoot, null, null);
    const orchestrator = runner(2);
    const first = await orchestrator.provision("s-remote-1111111111111111", context);
    expect(first.binding.fresh).toBe(true);
    expect(first.binding.mode).toBe("default");
    expect(first.binding.revision).toBe("nogit");
    expect(first.binding.imageId).toBe("sha256:remote");
    expect(first.binding.entryUrl).toContain("/instance/rr-");
    expect(calls.at(-1)?.auth).toBe("Bearer runner-token");
    expect(calls.at(-1)?.body?.["root"]).toBe(context.root);
    expect(calls.at(-1)?.body?.["targetId"]).toBe("remote-runner-fixture");
    const second = await orchestrator.provision("s-remote-2222222222222222", context);
    expect(second.binding.instance).not.toBe(first.binding.instance);
    expect(orchestrator.activeTargets).toBe(2);
    let thirdResolved = false;
    const thirdPromise = orchestrator
      .provision("s-remote-3333333333333333", context)
      .then((lease) => {
        thirdResolved = true;
        return lease;
      });
    await sleep(80);
    expect(thirdResolved).toBe(false);
    await first.release();
    await first.release();
    expect(calls.filter((call) => call.method === "DELETE").length).toBe(1);
    const third = await thirdPromise;
    expect(thirdResolved).toBe(true);
    expect(third.binding.instance).not.toBe(second.binding.instance);
    await second.release();
    await third.release();
    expect(orchestrator.activeTargets).toBe(0);
    expect(instances.size).toBe(0);
  });

  test(
    "cleans failed binds, aborts, timeouts and delete errors without leaking slots",
    async () => {
    process.env["REPLAY_TARGET_RUNNER_TOKEN"] = "runner-token";
    const context = await resolveFreshVerificationContext(fixtureRoot, null, null);
    const orchestrator = runner(2, 200);
    await expect(
      orchestrator.provision("s-remote-mismatch-11111111", context),
    ).rejects.toThrow("revision mismatch");
    expect(orchestrator.activeTargets).toBe(0);
    expect(instances.size).toBe(0);
    await expect(
      orchestrator.provision("s-remote-badjson-22222222", context),
    ).rejects.toThrow("invalid JSON");
    expect(orchestrator.activeTargets).toBe(0);
    await expect(
      orchestrator.provision("s-remote-fail-33333333", context),
    ).rejects.toThrow("HTTP 500");
    expect(orchestrator.activeTargets).toBe(0);
    await expect(
      orchestrator.provision("s-remote-hang-44444444", context),
    ).rejects.toThrow("timed out");
    expect(orchestrator.activeTargets).toBe(0);
    const aborted = new AbortController();
    aborted.abort();
    const before = calls.length;
    await expect(
      orchestrator.provision("s-remote-abort-55555555", context, aborted.signal),
    ).rejects.toThrow("session stopped");
    expect(calls.length).toBe(before);
    const lease = await orchestrator.provision("s-remote-delerr-66666666", context);
    failDelete = lease.binding.instance;
    await expect(lease.release()).rejects.toThrow("HTTP 500");
    expect(orchestrator.activeTargets).toBe(0);
    instances.delete(lease.binding.instance);
    failDelete = null;
    },
  );
});
