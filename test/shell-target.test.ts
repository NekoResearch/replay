import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManifest, targetPaths } from "../src/state.ts";
import {
  buildTarget,
  captureInTarget,
  downTarget,
  loadPaths,
  upTarget,
} from "../src/target.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-shell-target-"));

function writeFixture(): void {
  mkdirSync(join(fixtureRoot, ".replay", "target"), { recursive: true });
  writeFileSync(join(fixtureRoot, "index.html"), "<html><body>shell fixture</body></html>\n");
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
      id: "shell-target-fixture",
      name: "Shell target fixture",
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

describe("target capture exec", () => {
  test("runs inside the target with bounded output and timeout", async () => {
    if (!dockerAvailable) {
      return;
    }
    writeFixture();
    const paths = loadPaths(fixtureRoot);
    const manifest = readManifest(targetPaths(fixtureRoot));
    await buildTarget(paths, manifest);
    const up = await upTarget(paths, manifest, {
      name: "shell-test",
      port: null,
      skipBuild: true,
      mode: null,
    });
    try {
      const basic = await captureInTarget(paths, manifest, up.state.name, {
        service: "target",
        command: ["sh", "-c", "printf hello; printf error >&2"],
        timeoutMs: 5_000,
        outputCharsMax: 16_000,
      });
      expect(basic.code).toBe(0);
      expect(basic.stdout).toBe("hello");
      expect(basic.stderr).toBe("error");
      expect(basic.timedOut).toBe(false);
      expect(basic.truncated).toBe(false);
      const overflow = await captureInTarget(paths, manifest, up.state.name, {
        service: "target",
        command: ["python3", "-c", "print('x' * 20000)"],
        timeoutMs: 5_000,
        outputCharsMax: 1_000,
      });
      expect(overflow.code).toBe(0);
      expect(overflow.truncated).toBe(true);
      expect(overflow.stdout.length + overflow.stderr.length).toBeLessThanOrEqual(1_000);
      const timedOut = await captureInTarget(paths, manifest, up.state.name, {
        service: "target",
        command: ["sh", "-c", "sleep 10"],
        timeoutMs: 1_000,
        outputCharsMax: 1_000,
      });
      expect(timedOut.timedOut).toBe(true);
      expect(timedOut.code).not.toBe(0);
      expect(timedOut.durationMs).toBeLessThan(10_000);
    } finally {
      await downTarget(paths, manifest, { name: up.state.name, all: false });
    }
  }, 120_000);
});
