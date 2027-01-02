import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBuildRecord, readInstanceState, targetPaths } from "../src/state.ts";
import {
  FreshTargetOrchestrator,
  freshInstanceName,
  resolveFreshVerificationContext,
  type FreshVerificationContext,
  type FreshTargetLease,
} from "../src/verifier/orchestrator.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-orchestrator-e2e-"));

function writeFixture(): void {
  mkdirSync(join(fixtureRoot, ".replay", "target"), { recursive: true });
  writeFileSync(
    join(fixtureRoot, "index.html"),
    "<html><body>orchestrator fixture</body></html>\n",
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target", "Dockerfile"),
    [
      "FROM python:3.13-bookworm",
      "RUN mkdir -p /www",
      "COPY index.html /www/index.html",
      'CMD ["python3", "-m", "http.server", "8080", "--directory", "/www"]',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target.json"),
    JSON.stringify({
      version: 1,
      id: "orchestrator-e2e-fixture",
      name: "Orchestrator E2E fixture",
      build: {
        kind: "dockerfile",
        dockerfile: ".replay/target/Dockerfile",
        context: ".",
      },
      entryPort: 8080,
      health: { path: "/", expectStatus: 200 },
      limits: { readyTimeoutMs: 20_000 },
    }),
  );
}

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("fresh target orchestrator e2e", () => {
  test("isolates concurrent directions, caps slots, binds revisions and cleans up", async () => {
    if (!dockerAvailable) {
      return;
    }
    writeFixture();
    const paths = targetPaths(fixtureRoot);
    const context = await resolveFreshVerificationContext(fixtureRoot, null, null);
    expect(context.expectedRevision).toBe("nogit");
    expect(context.modeId).toBe("default");
    const orchestrator = new FreshTargetOrchestrator(2);
    const leases: FreshTargetLease[] = [];
    try {
      const first = await orchestrator.provision("s-aaaa-1111111111111111", context);
      leases.push(first);
      const buildAfterFirst = readBuildRecord(paths);
      expect(buildAfterFirst).not.toBeNull();
      expect(first.binding.fresh).toBe(true);
      expect(first.binding.revision).toBe("nogit");
      expect(first.binding.instance).toBe(freshInstanceName("s-aaaa-1111111111111111"));
      expect(first.binding.imageId).toMatch(/^sha256:/);
      expect(first.binding.entryUrl?.startsWith("http://127.0.0.1:")).toBe(true);
      const second = await orchestrator.provision("s-bbbb-2222222222222222", context);
      leases.push(second);
      expect(second.binding.instance).not.toBe(first.binding.instance);
      expect(second.binding.entryUrl).not.toBe(first.binding.entryUrl);
      expect(readInstanceState(paths, second.binding.instance)?.rev).toBe("nogit");
      expect(readBuildRecord(paths)?.builtAt).toBe(buildAfterFirst?.builtAt);
      expect(orchestrator.activeTargets).toBe(2);
      let thirdResolved = false;
      const thirdPromise = orchestrator
        .provision("s-cccc-3333333333333333", context)
        .then((lease) => {
          thirdResolved = true;
          return lease;
        });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(thirdResolved).toBe(false);
      expect(orchestrator.activeTargets).toBe(2);
      await first.release();
      await first.release();
      const third = await thirdPromise;
      leases.push(third);
      expect(thirdResolved).toBe(true);
      expect(third.binding.instance).toBe(freshInstanceName("s-cccc-3333333333333333"));
      expect(third.binding.entryUrl).not.toBe(second.binding.entryUrl);
      expect(readInstanceState(paths, first.binding.instance)).toBeNull();
      await third.release();
      expect(orchestrator.activeTargets).toBe(1);
      const mismatch: FreshVerificationContext = {
        ...context,
        expectedRevision: "deadbeef0000",
      };
      await expect(
        orchestrator.provision("s-dddd-4444444444444444", mismatch),
      ).rejects.toThrow("does not match expected");
      expect(orchestrator.activeTargets).toBe(1);
      const aborted = new AbortController();
      aborted.abort();
      await expect(
        orchestrator.provision("s-eeee-5555555555555555", context, aborted.signal),
      ).rejects.toThrow("session stopped");
      expect(readInstanceState(paths, freshInstanceName("s-eeee-5555555555555555"))).toBeNull();
    } finally {
      for (const lease of leases) {
        await lease.release().catch(() => {});
      }
    }
    expect(orchestrator.activeTargets).toBe(0);
    for (const lease of leases) {
      expect(readInstanceState(paths, lease.binding.instance)).toBeNull();
    }
  }, 180_000);
});
