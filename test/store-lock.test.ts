import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLock } from "../src/lock.ts";
import { targetPaths } from "../src/state.ts";

describe("lock cancellation", () => {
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
