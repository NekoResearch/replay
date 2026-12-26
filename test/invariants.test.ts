import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert } from "../src/manifest.ts";
import { BrowserDriver } from "../src/server/browser.ts";
import {
  BROWSER_ACTIONS,
  BROWSER_ENGINES,
  assertBrowserAction,
  assertBrowserEngine,
  assertShellAction,
  createBrowserDescriptor,
  DriverLifecycle,
  type BrowserCapability,
  type DriverLifecycleState,
} from "../src/verifier/contracts.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "replay-invariants-"));

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("INV-DRIVER-1 declared driver actions and engines", () => {
  test("accepts every declared browser engine and rejects undeclared values", () => {
    for (const engine of BROWSER_ENGINES) {
      expect(assertBrowserEngine(engine)).toBe(engine);
      const descriptor = createBrowserDescriptor(engine, "1.66.0");
      expect(descriptor.id).toBe(`playwright:${engine}`);
      expect(descriptor.metadata["engine"]).toBe(engine);
      expect(descriptor.kind).toBe("browser");
    }
    for (const invalid of ["", "chrome", "edge", "CHROMIUM", null, undefined, 7]) {
      expect(() => assertBrowserEngine(invalid)).toThrow();
    }
  });

  test("accepts every declared action and rejects unknown actions", () => {
    expect(BROWSER_ACTIONS.length).toBe(7);
    for (const action of BROWSER_ACTIONS) {
      expect(assertBrowserAction(action)).toBe(action);
    }
    for (const invalid of ["eval", "upload", "SNAPSHOT", "", null, 3]) {
      expect(() => assertBrowserAction(invalid)).toThrow();
    }
    expect(assertShellAction("exec")).toBe("exec");
    for (const invalid of ["sh", "host", "", null]) {
      expect(() => assertShellAction(invalid)).toThrow();
    }
  });
});

describe("INV-DRIVER-2 lifecycle monotonicity", () => {
  function step(
    state: DriverLifecycleState,
    event: "activate" | "close",
  ): { readonly state: DriverLifecycleState; readonly changed: boolean } {
    const lifecycle = new DriverLifecycle();
    if (state === "active") {
      lifecycle.activate();
    } else if (state === "closed") {
      lifecycle.close();
    }
    if (event === "activate") {
      if (state !== "created") {
        expect(() => lifecycle.activate()).toThrow();
        return { state, changed: false };
      }
      lifecycle.activate();
      return { state: "active", changed: true };
    }
    const changed = lifecycle.close();
    expect(lifecycle.current).toBe("closed");
    return { state: "closed", changed };
  }

  test("enumerates every reachable bounded transition sequence", () => {
    const alphabet = ["activate", "close"] as const;
    let checked = 0;
    const visit = (state: DriverLifecycleState, depth: number): void => {
      assert(depth >= 0 && depth <= 4, "bounded lifecycle traversal");
      if (depth === 4) {
        checked += 1;
        return;
      }
      for (const event of alphabet) {
        const next = step(state, event);
        expect(next.state).not.toBe("created");
        visit(next.state, depth + 1);
      }
    };
    visit("created", 0);
    expect(checked).toBe(16);
  });

  test("close is idempotent and activate never reopens", () => {
    const lifecycle = new DriverLifecycle();
    expect(lifecycle.close()).toBe(true);
    expect(lifecycle.close()).toBe(false);
    expect(lifecycle.close()).toBe(false);
    expect(() => lifecycle.activate()).toThrow();
    expect(lifecycle.current).toBe("closed");
    const active = new DriverLifecycle();
    active.activate();
    expect(active.close()).toBe(true);
    expect(active.close()).toBe(false);
    expect(() => active.assertActive()).toThrow();
  });
});

describe("INV-DRIVER-3 agent boundary", () => {
  test("agent source imports contracts instead of Playwright or concrete drivers", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "server", "agent.ts"), "utf8");
    expect(source).not.toContain("playwright-core");
    expect(source).not.toContain("class BrowserDriver");
    expect(source).not.toContain("BrowserDriver");
    expect(source).not.toContain("docker ");
    expect(source).toContain("BrowserCapability");
  });

  test("driver accepts injected engine factory without the agent module", async () => {
    const engineCalls: string[] = [];
    const driver = new BrowserDriver({
      targetUrl: "http://127.0.0.1:4174/",
      sessionId: "s-test-12345678",
      artifactsDir: tempRoot,
      recording: "fast",
      engine: "firefox",
      engineFactory: async (engine) => {
        engineCalls.push(engine);
        throw new Error("stub engine unavailable");
      },
      onLog: () => {},
    });
    expect(driver.descriptor.id).toBe("playwright:firefox");
    expect(driver.lifecycleState()).toBe("created");
    await expect(driver.launch()).rejects.toThrow("stub engine unavailable");
    expect(engineCalls).toEqual(["firefox"]);
    expect(driver.lifecycleState()).toBe("created");
    const closed = await driver.close();
    expect(closed).toEqual({ video: null, trace: null });
    expect(await driver.close()).toEqual({ video: null, trace: null });
    expect(driver.lifecycleState()).toBe("closed");
    expect(() => driver.execute("snapshot", {}, 1)).toThrow();
  });

  test("stub browser capability satisfies the contract shape", () => {
    const stub = {
      descriptor: createBrowserDescriptor("chromium", "1.66.0"),
      launch: async () => ({ url: "http://127.0.0.1:4174/", title: "", elements: [], text: "" }),
      execute: async () => ({
        ok: true,
        summary: "stub",
        error: null,
        text: "stub",
        durationMs: 0,
        screenshot: null,
        snapshot: null,
      }),
      close: async () => ({ video: null, trace: null }),
      blockedCount: () => 0,
      errorCount: () => 0,
      lifecycleState: () => "active" as const,
    } satisfies BrowserCapability;
    expect(stub.descriptor.kind).toBe("browser");
    expect(stub.lifecycleState()).toBe("active");
  });
});
