import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webkit } from "playwright-core";
import { chromiumStatus } from "../src/server/chromium.ts";
import { BrowserDriver, type BrowserLogEntry } from "../src/server/browser.ts";
import type { FaultRule } from "../src/verifier/profile.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "replay-fault-engine-"));
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/data") {
      return new Response("DATA_OK", {
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response(
      [
        "<html><body><h1>Fault fixture</h1><div id='out'>loading</div><script>",
        "fetch('/api/data').then(r => r.text()).then(t => {",
        "document.getElementById('out').textContent = t;",
        "}).catch(e => { document.getElementById('out').textContent = 'fetch-failed'; });",
        "</script></body></html>",
      ].join(""),
      { headers: { "content-type": "text/html" } },
    );
  },
});

afterAll(() => {
  server.stop(true);
  rmSync(tempRoot, { recursive: true, force: true });
});

function baseUrl(): string {
  return `http://127.0.0.1:${server.port}/`;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("bounded browser fault injection", () => {
  test("applies bounded status, delay and abort faults with audit logs", async () => {
    if (!chromiumStatus().installed) {
      return;
    }
    const logs: BrowserLogEntry[] = [];
    const faults: FaultRule[] = [
      {
        id: "api-down",
        match: "/api/*",
        action: "status",
        count: 1,
        status: 503,
        delayMs: 500,
      },
    ];
    const driver = new BrowserDriver({
      targetUrl: baseUrl(),
      artifactsDir: join(tempRoot, "chromium"),
      recording: "fast",
      engine: "chromium",
      faults,
      onLog: (entry) => logs.push(entry),
    });
    await driver.launch();
    await wait(400);
    const first = await driver.execute("snapshot", {}, 1);
    expect(first.ok).toBe(true);
    expect(first.snapshot?.text ?? "").toContain("Replay injected fault");
    const faultLogs = logs.filter((entry) => entry.channel === "fault");
    expect(faultLogs.length).toBe(1);
    expect(faultLogs[0]?.data["ruleId"]).toBe("api-down");
    expect(driver.detectors().httpErrors.length).toBeGreaterThanOrEqual(1);
    await driver.execute("navigate", { url: "/" }, 2);
    await wait(400);
    const second = await driver.execute("snapshot", {}, 3);
    expect(second.snapshot?.text ?? "").toContain("DATA_OK");
    const postFaultLogs = logs.filter((entry) => entry.channel === "fault");
    expect(postFaultLogs.length).toBe(faultLogs.length);
    await driver.close();

    const delayLogs: BrowserLogEntry[] = [];
    const delayDriver = new BrowserDriver({
      targetUrl: baseUrl(),
      artifactsDir: join(tempRoot, "delay"),
      recording: "fast",
      engine: "chromium",
      faults: [
        {
          id: "api-slow",
          match: "/api/*",
          action: "delay",
          count: 1,
          status: 503,
          delayMs: 250,
        },
      ],
      onLog: (entry) => delayLogs.push(entry),
    });
    await delayDriver.launch();
    await wait(450);
    expect(delayLogs.some((entry) => entry.channel === "fault" && entry.data["action"] === "delay"))
      .toBe(true);
    await delayDriver.close();

    const abortLogs: BrowserLogEntry[] = [];
    const abortDriver = new BrowserDriver({
      targetUrl: baseUrl(),
      artifactsDir: join(tempRoot, "abort"),
      recording: "fast",
      engine: "chromium",
      faults: [
        { id: "abort-api", match: "/api/*", action: "abort", count: 1, status: 500, delayMs: 10 },
      ],
      onLog: (entry) => abortLogs.push(entry),
    });
    await abortDriver.launch();
    await wait(250);
    expect(abortLogs.some((entry) => entry.channel === "fault" && entry.data["action"] === "abort"))
      .toBe(true);
    await abortDriver.close();
  }, 30_000);
});

describe("ordered fault plan fallthrough", () => {
  test("applies plan rules in order and falls through when a rule expires", async () => {
    if (!chromiumStatus().installed) {
      return;
    }
    const logs: BrowserLogEntry[] = [];
    const driver = new BrowserDriver({
      targetUrl: baseUrl(),
      artifactsDir: join(tempRoot, "plan"),
      recording: "fast",
      engine: "chromium",
      faults: [
        {
          id: "first-503",
          match: "/api/data",
          action: "status",
          status: 503,
          count: 1,
          delayMs: 10,
        },
        {
          id: "second-502",
          match: "/api/*",
          action: "status",
          status: 502,
          count: 1,
          delayMs: 10,
        },
      ],
      onLog: (entry) => logs.push(entry),
    });
    try {
      await driver.launch();
      await wait(350);
      const first = logs.filter((entry) => entry.channel === "fault");
      expect(first.map((entry) => entry.data["ruleId"])).toEqual(["first-503"]);
      const firstSnap = await driver.execute("snapshot", {}, 1);
      expect(firstSnap.snapshot?.text ?? "").toContain("Replay injected fault");
      await driver.execute("reload", {}, 2);
      await wait(350);
      const second = logs.filter((entry) => entry.channel === "fault");
      expect(second.map((entry) => entry.data["ruleId"])).toEqual(["first-503", "second-502"]);
      const secondSnap = await driver.execute("snapshot", {}, 3);
      expect(secondSnap.snapshot?.text ?? "").toContain("Replay injected fault");
      await driver.execute("reload", {}, 4);
      await wait(350);
      const cleaned = await driver.execute("snapshot", {}, 5);
      expect(cleaned.snapshot?.text ?? "").toContain("DATA_OK");
      expect(logs.filter((entry) => entry.channel === "fault").length).toBe(2);
    } finally {
      await driver.close();
    }
  }, 30_000);
});

describe("alternate browser engine contract", () => {
  test("runs the same BrowserDriver interface on WebKit when installed", async () => {
    const executable = webkit.executablePath();
    if (!existsSync(executable)) {
      return;
    }
    const logs: BrowserLogEntry[] = [];
    const driver = new BrowserDriver({
      targetUrl: baseUrl(),
      artifactsDir: join(tempRoot, "webkit"),
      recording: "fast",
      engine: "webkit",
      onLog: (entry) => logs.push(entry),
    });
    expect(driver.descriptor.id).toBe("playwright:webkit");
    const snapshot = await driver.launch();
    expect(snapshot.url).toContain("127.0.0.1");
    await wait(300);
    const observed = await driver.execute("snapshot", {}, 1);
    expect(observed.ok).toBe(true);
    expect(observed.snapshot?.text ?? "").toContain("DATA_OK");
    const reachable = await driver.page().evaluate(() => {
      const frame = document.body.appendChild(document.createElement("iframe"));
      return ["RTCPeerConnection", "webkitRTCPeerConnection"].filter((name) =>
        name in globalThis || (frame.contentWindow !== null && name in frame.contentWindow));
    });
    expect(reachable).toEqual([]);
    const closed = await driver.close();
    expect(closed).toEqual({ video: null, trace: null, timeline: null });
    expect(driver.lifecycleState()).toBe("closed");
  }, 30_000);
});
