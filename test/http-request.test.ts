import { afterAll, describe, expect, test } from "bun:test";
import { entryKind } from "../src/qa/entry-kind.ts";
import { evaluateOracle, emptyDetectors, parseOracle } from "../src/verifier/oracle.ts";
import { httpRequestSchema, sendHttp } from "../src/verifier/http-request.ts";
import { parseScenarioStep } from "../src/verifier/scenario.ts";

const notes: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/page") {
      return new Response("<h1>Hi</h1>", { headers: { "content-type": "text/html" } });
    }
    if (pathname === "/old") return Response.redirect("/page", 302);
    if (pathname === "/away") return Response.redirect("http://example.invalid/", 302);
    if (pathname === "/big") return new Response("x".repeat(200_000));
    if (pathname === "/missing") return new Response("no such route", { status: 404 });
    if (request.method === "POST") notes.push(await request.text());
    const token = request.headers.get("x-team") ?? "none";
    return Response.json({ notes, token });
  },
});
const url = `http://127.0.0.1:${server.port}/`;
const signal = AbortSignal.timeout(20_000);
const ask = (raw: Record<string, unknown>) =>
  sendHttp(url, httpRequestSchema.parse({ method: "GET", ...raw }), signal);

afterAll(() => server.stop(true));

describe("what an address offers", () => {
  for (const [path, kind] of [
    ["page", "web"], ["old", "web"], ["", "api"], ["missing", "api"], ["away", "api"],
  ] as const) {
    test(`/${path} is ${kind}`, async () => expect(await entryKind(`${url}${path}`)).toBe(kind));
  }

  test("an address that does not answer is left to the browser", async () => {
    expect(await entryKind("http://127.0.0.1:9/")).toBe("web");
  });
});

describe("a request to an API", () => {
  test("sends the method, headers and body, and shows the answer", async () => {
    const answer = await ask({
      method: "POST", path: "/notes", headers: { "x-team": "red" }, body: "first",
    });
    expect(answer).toBe(
      'HTTP 200\ncontent-type: application/json;charset=utf-8\n\n{"notes":["first"],"token":"red"}',
    );
    expect(await ask({ path: "/away" })).toContain("HTTP 302\nlocation: http://example.invalid/");
    expect(await ask({ path: "/missing" })).toStartWith("HTTP 404");
  });

  test("stays on the target and stays bounded", async () => {
    await expect(ask({ path: "//example.invalid/x" })).rejects.toThrow("target application");
    expect(() => httpRequestSchema.parse({ method: "GET", path: "http://x/" })).toThrow();
    expect(() => httpRequestSchema.parse({ method: "TRACE", path: "/" })).toThrow();
    expect((await ask({ path: "/big" })).length).toBeLessThan(17_000);
  });

  test("can be replayed as a step and as a check", async () => {
    const step = { driver: "http", action: "request", args: { method: "POST", path: "/n" } };
    expect(parseScenarioStep({ ...step, evidence: [] })).toMatchObject(step);
    expect(() => parseScenarioStep({ ...step, args: { path: "/n" }, evidence: [] })).toThrow();
    const check = async (kind: string, text: string) => evaluateOracle(
      parseOracle({ kind, text, request: { method: "GET", path: "/notes" } }),
      { snapshot: null, detectors: emptyDetectors(), sendHttp: (request) => ask(request) },
    );
    expect(await check("http_response_contains", "first")).toMatchObject({ passed: true });
    expect(await check("http_response_contains", "HTTP 500")).toMatchObject({ passed: false });
    expect(await check("http_response_absent", "second")).toMatchObject({ passed: true });
  });
});
