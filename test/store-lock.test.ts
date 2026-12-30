import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/server/store.ts";
import { withLock } from "../src/lock.ts";
import { targetPaths } from "../src/state.ts";

describe("ledger persistence and lock cancellation", () => {
  test("empty first checkpoint writes an empty ledger file and appends later events", () => {
    const root = mkdtempSync(join(tmpdir(), "replay-ledger-store-"));
    try {
      const store = new SessionStore(root);
      const id = "s-store-12345678";
      store.create({
        id,
        instruction: "test",
        targetUrl: "http://127.0.0.1:1/",
        maxSteps: 10,
        targetRoot: null,
        targetInstance: null,
        model: "test/model",
        status: "queued",
        verdict: "unknown",
        summary: null,
        findings: [],
        error: null,
        startedAt: 1,
        finishedAt: null,
        durationMs: null,
        stepCount: 0,
        artifacts: { video: null, trace: null, telemetry: null },
      });
      store.writeLedger(id, []);
      expect(existsSync(store.ledgerFile(id))).toBe(true);
      store.writeLedger(id, [{ seq: 1, type: "proposed" }]);
      store.writeLedger(id, [{ seq: 1, type: "proposed" }, { seq: 2, type: "duplicate" }]);
      const text = readFileSync(store.ledgerFile(id), "utf8");
      expect(text.trim().split("\n").length).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("withLock aborts a contended wait when the signal is aborted", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-lock-abort-"));
    try {
      const paths = targetPaths(root);
      mkdirSync(join(paths.stateDir, "locks"), { recursive: true });
      mkdirSync(join(paths.stateDir, "locks", "busy.lock"));
      const controller = new AbortController();
      const started = Date.now();
      setTimeout(() => controller.abort(), 50);
      await expect(withLock(paths, "busy", {
        waitMs: 10_000,
        staleMs: 60_000,
        signal: controller.signal,
      }, async () => "never")).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
