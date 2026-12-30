import { describe, expect, test } from "bun:test";
import { SerializedBrowser } from "../src/verifier/browser-lock.ts";
import type { BrowserCapability } from "../src/verifier/contracts.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";

describe("serialized browser cancellation", () => {
  test("cancel bypasses a stuck queued operation and disposes the inner driver", async () => {
    let cancelled = 0;
    let release: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const inner: BrowserCapability = {
      descriptor: { id: "browser:test", kind: "browser", version: "1.0", metadata: {} },
      launch: async () => ({
        url: "http://app.test/",
        title: "",
        text: "",
        elements: [],
      }),
      execute: async () => {
        markStarted();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          ok: true,
          summary: "done",
          error: null,
          text: "",
          durationMs: 1,
          screenshot: null,
          snapshot: null,
        };
      },
      close: async () => ({ video: null, trace: null }),
      cancel: async () => {
        cancelled += 1;
      },
      blockedCount: () => 0,
      errorCount: () => 0,
      detectors: () => emptyDetectors(),
      lifecycleState: () => "created",
    };
    const browser = new SerializedBrowser(inner);
    const pending = browser.execute("snapshot", {}, 1);
    await started;
    await browser.cancel();
    expect(cancelled).toBe(1);
    expect(browser.pendingCount).toBe(1);
    release();
    await pending;
    expect(cancelled).toBe(1);
  });
});
