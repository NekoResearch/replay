import { afterAll, describe, expect, test } from "bun:test";
import {
  FaultProxyServer,
  type ProxyFaultEntry,
} from "../src/verifier/fault-proxy.ts";
import type { FaultRule } from "../src/verifier/profile.ts";

let targetPort = 0;
const target = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/data") {
      return Response.json({ ok: true, method: request.method });
    }
    if (url.pathname === "/api/echo") {
      const body = await request.text();
      return Response.json({
        method: request.method,
        body,
        cookie: request.headers.get("cookie"),
        origin: request.headers.get("origin"),
        referer: request.headers.get("referer"),
      });
    }
    if (url.pathname === "/api/method") {
      return new Response(`method:${request.method}`);
    }
    if (url.pathname === "/slow") {
      return new Response("slow-ok");
    }
    if (url.pathname === "/redirect") {
      return new Response(null, {
        status: 302,
        headers: { location: `http://127.0.0.1:${targetPort}/api/data` },
      });
    }
    return new Response("not found", { status: 404 });
  },
});
targetPort = target.port ?? 0;

afterAll(() => {
  target.stop(true);
});

function rules(): FaultRule[] {
  return [
    {
      id: "data-503",
      match: "/api/data",
      method: "GET",
      action: "status",
      status: 503,
      count: 1,
      delayMs: 10,
    },
    {
      id: "echo-abort",
      match: "/api/echo",
      method: "POST",
      action: "abort",
      status: 502,
      count: 1,
      delayMs: 10,
    },
    {
      id: "method-only-get",
      match: "/api/method",
      method: "GET",
      action: "status",
      status: 500,
      count: 1,
      delayMs: 10,
    },
    {
      id: "slow-once",
      match: "/slow",
      action: "delay",
      status: 503,
      count: 1,
      delayMs: 120,
    },
  ];
}

function proxyFor(entries?: ProxyFaultEntry[]): FaultProxyServer {
  return new FaultProxyServer({
    targetUrl: `http://127.0.0.1:${target.port}/`,
    rules: rules(),
    onLog: entries === undefined ? undefined : (entry) => entries.push(entry),
  });
}

describe("bounded target-side fault proxy", () => {
  test("applies counted status, delay and redirect rules with audit logs", async () => {
    const entries: ProxyFaultEntry[] = [];
    const proxy = proxyFor(entries);
    const entryUrl = await proxy.start();
    expect(proxy.entryUrl).toBe(entryUrl);
    expect(await proxy.start()).toBe(entryUrl);
    try {
      const first = await fetch(`${entryUrl}api/data`);
      expect(first.status).toBe(503);
      expect(first.headers.get("x-replay-fault")).toBe("data-503");
      const second = await fetch(`${entryUrl}api/data`);
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({ ok: true, method: "GET" });
      const startedAt = performance.now();
      expect(await (await fetch(`${entryUrl}slow`)).text()).toBe("slow-ok");
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(100);
      const slowSecond = performance.now();
      expect(await (await fetch(`${entryUrl}slow`)).text()).toBe("slow-ok");
      expect(performance.now() - slowSecond).toBeLessThan(100);
      const redirect = await fetch(`${entryUrl}redirect`, { redirect: "manual" });
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get("location")).toBe(`${entryUrl}api/data`);
      expect(proxy.entries()).toEqual(entries);
      expect(entries.map((entry) => entry.ruleId)).toEqual([
        "data-503",
        "slow-once",
      ]);
      expect(entries.map((entry) => entry.remaining)).toEqual([0, 0]);
    } finally {
      await proxy.close();
    }
    expect(proxy.entryUrl).toBeNull();
    await proxy.close();
  });

  test("forwards method, body, cookies and rewritten origins while bounding bodies", async () => {
    const entries: ProxyFaultEntry[] = [];
    const proxy = proxyFor(entries);
    const entryUrl = await proxy.start();
    try {
      const aborted = await fetch(`${entryUrl}api/echo`, {
        method: "POST",
        headers: { "content-type": "text/plain", cookie: "a=1" },
        body: "hello",
      });
      expect(aborted.status).toBe(502);
      expect(aborted.headers.get("x-replay-fault")).toBe("echo-abort");
      const forwarded = await fetch(`${entryUrl}api/echo`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          cookie: "a=1",
          origin: new URL(entryUrl).origin,
          referer: `${entryUrl}page`,
        },
        body: "hello-proxy",
      });
      expect(forwarded.status).toBe(200);
      expect(await forwarded.json()).toEqual({
        method: "POST",
        body: "hello-proxy",
        cookie: "a=1",
        origin: `http://127.0.0.1:${target.port}`,
        referer: `http://127.0.0.1:${target.port}/page`,
      });
      const postMethod = await fetch(`${entryUrl}api/method`, { method: "POST" });
      expect(await postMethod.text()).toBe("method:POST");
      const getMethod = await fetch(`${entryUrl}api/method`);
      expect(getMethod.status).toBe(500);
      const entriesBefore = entries.length;
      const oversized = await fetch(`${entryUrl}api/echo`, {
        method: "POST",
        body: "x".repeat(1_048_577),
      });
      expect(oversized.status).toBe(413);
      expect(entries.length).toBe(entriesBefore);
      expect(entries.map((entry) => entry.ruleId)).toEqual(["echo-abort", "method-only-get"]);
    } finally {
      await proxy.close();
    }
  });

  test("rejects invalid targets and bounds rule collections", () => {
    expect(() => new FaultProxyServer({ targetUrl: "ftp://x", rules: [] })).toThrow();
    expect(() => new FaultProxyServer({ targetUrl: "not-url", rules: [] })).toThrow();
    const sample = rules()[0] as FaultRule;
    const duplicate = [sample, { ...sample, count: 2 }];
    const base = `http://127.0.0.1:${target.port}/`;
    expect(() => new FaultProxyServer({ targetUrl: base, rules: duplicate })).toThrow();
    const many = Array.from({ length: 17 }, (_, index) => ({ ...sample, id: `r${index}` }));
    expect(() => new FaultProxyServer({ targetUrl: base, rules: many })).toThrow();
  });
});
