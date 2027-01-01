import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumStatus } from "../src/server/chromium.ts";
import { readManifest, targetPaths } from "../src/state.ts";
import { downTarget, statusTarget, upTarget } from "../src/target.ts";
import { checkExitCode, runCheck } from "../src/verifier/check.ts";
import { parseOracle } from "../src/verifier/oracle.ts";
import {
  createRegressionScenario,
  saveRegressions,
} from "../src/verifier/regressions.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const chromiumAvailable = chromiumStatus().installed;
const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-check-live-"));
const artifactsRoot = mkdtempSync(join(tmpdir(), "replay-check-artifacts-"));

function writeFixture(): void {
  mkdirSync(join(fixtureRoot, ".replay", "target"), { recursive: true });
  writeFileSync(
    join(fixtureRoot, "index.html"),
    "<!doctype html><title>Check fixture</title><h1>CHECK_MARKER</h1>\n",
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
      id: "check-live-fixture",
      name: "Check live fixture",
      build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
      entryPort: 8080,
      health: { path: "/", expectStatus: 200 },
      limits: { readyTimeoutMs: 20_000 },
    }),
  );
  writeProfile(false);
}

function writeProfile(includeFailing: boolean): void {
  const claims: Record<string, unknown>[] = [
    {
      id: "marker-visible",
      title: "Marker is visible",
      steps: [],
      oracle: { kind: "text_present", text: "CHECK_MARKER" },
    },
    {
      id: "http-ok",
      title: "Root responds 200",
      steps: [],
      oracle: { kind: "http_status", path: "/", expectStatus: 200 },
    },
    {
      id: "shell-ok",
      title: "Shell exits zero",
      steps: [],
      oracle: { kind: "shell_exit_zero", command: "true" },
    },
  ];
  if (includeFailing) {
    claims.push({
      id: "failing-claim",
      title: "Missing marker is required",
      steps: [],
      oracle: { kind: "text_present", text: "ABSENT_MARKER" },
    });
  }
  writeFileSync(
    join(fixtureRoot, ".replay", "target", "verify.json"),
    JSON.stringify({
      version: 1,
      shell: { enabled: true, defaultService: "target", allowedServices: ["target"] },
      claims,
    }),
  );
}

function passingRegression() {
  return createRegressionScenario({
    title: "Missing marker regression is fixed",
    severity: "major",
    expected: "missing marker absent",
    actual: "missing marker present",
    steps: [],
    oracle: parseOracle({ kind: "text_present", text: "MISSING_MARKER" }),
    sourceSessionId: "s-test-12345678",
    lastRevision: "abc123",
  });
}

function activeRegression() {
  return createRegressionScenario({
    title: "Marker bug is still active",
    severity: "major",
    expected: "marker absent",
    actual: "marker present",
    steps: [],
    oracle: parseOracle({ kind: "text_present", text: "CHECK_MARKER" }),
    sourceSessionId: "s-test-12345678",
    lastRevision: "abc123",
  });
}

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
  rmSync(artifactsRoot, { recursive: true, force: true });
});

describe("deterministic check runner live e2e", () => {
  test("runs claims and regressions, writes evidence and cleans up", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const passing = passingRegression();
    saveRegressions(fixtureRoot, [passing]);
    const artifactsDir = join(artifactsRoot, "mixed");
    const result = await runCheck({ root: fixtureRoot, artifactsDir });
    expect(result.verdict).toBe("passed");
    expect(result.claims.length).toBe(3);
    expect(result.claims.every((claim) => claim.outcome === "passed")).toBe(true);
    expect(result.regressions.length).toBe(1);
    expect(result.regressions[0]?.regressionId).toBe(passing.id);
    expect(result.regressions[0]?.outcome).toBe("passed");
    expect(result.cleanup).toEqual({ removed: true, error: null });
    expect(checkExitCode(result)).toBe(0);
    expect(existsSync(join(artifactsDir, "exports", "regressions.playwright.ts"))).toBe(true);
    expect(existsSync(join(artifactsDir, "exports", "regressions.pytest.py"))).toBe(true);
    const report = JSON.parse(readFileSync(join(artifactsDir, "report.json"), "utf8")) as unknown;
    expect(report).toEqual(JSON.parse(JSON.stringify(result)));

    const paths = targetPaths(fixtureRoot);
    const manifest = readManifest(paths);
    expect(await statusTarget(paths, manifest, null)).toEqual([]);
  }, 180_000);

  test("checks a running instance and leaves it running", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const paths = targetPaths(fixtureRoot);
    const manifest = readManifest(paths);
    const options = { root: fixtureRoot, instance: "warm", attach: true };
    await expect(runCheck(options)).rejects.toThrow("no such target instance");
    await upTarget(paths, manifest, { name: "warm", port: null, skipBuild: false, mode: null });
    try {
      const result = await runCheck(options);
      expect(result.verdict).toBe("passed");
      expect(result.cleanup).toEqual({ removed: true, error: null });
      expect((await statusTarget(paths, manifest, "warm"))[0]?.healthy).toBe(true);
    } finally {
      await downTarget(paths, manifest, { name: "warm", all: false });
    }
  }, 180_000);

  test("blocks a claim that needs the shell when the shell is off", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const result = await runCheck({
      root: fixtureRoot, claimIds: ["http-ok", "shell-ok"], regressionIds: [],
      shellEnabled: false, artifactsDir: join(artifactsRoot, "shell-off"),
    });
    expect(result.claims.map((claim) => claim.outcome)).toEqual(["passed", "blocked"]);
    expect(result.claims[1]?.reason).toContain("shell is off");
    expect(result.verdict).toBe("blocked");
  }, 180_000);

  test("passes a regressions-only check when stored bugs stay fixed", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const passing = passingRegression();
    saveRegressions(fixtureRoot, [passing]);
    const result = await runCheck({
      root: fixtureRoot,
      claimIds: [],
      regressionIds: [passing.id],
      artifactsDir: join(artifactsRoot, "regressions-pass"),
    });
    expect(result.verdict).toBe("passed");
    expect(result.claims).toEqual([]);
    expect(result.regressions[0]?.outcome).toBe("passed");
    expect(result.coverageMet).toBe(true);
    expect(checkExitCode(result)).toBe(0);
  }, 180_000);

  test("fails a regressions-only check when a stored bug reproduces", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const active = activeRegression();
    saveRegressions(fixtureRoot, [active]);
    const result = await runCheck({
      root: fixtureRoot,
      claimIds: [],
      regressionIds: [active.id],
      artifactsDir: join(artifactsRoot, "regressions-fail"),
    });
    expect(result.verdict).toBe("failed");
    expect(result.regressions[0]?.outcome).toBe("failed");
    expect(result.regressions[0]?.title).toBe("Marker bug is still active");
    expect(result.regressions[0]?.reproduced).toBe(2);
    expect(result.coverageMet).toBe(false);
    expect(checkExitCode(result)).toBe(1);
  }, 180_000);

  test("fails a claim with a clear outcome and exit code", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    writeProfile(true);
    const result = await runCheck({
      root: fixtureRoot,
      claimIds: ["failing-claim"],
      regressionIds: [],
      artifactsDir: join(artifactsRoot, "claim-fail"),
    });
    expect(result.verdict).toBe("failed");
    expect(result.claims[0]?.claimId).toBe("failing-claim");
    expect(result.claims[0]?.outcome).toBe("failed");
    expect(result.claims[0]?.reason).toContain("did not contain");
    expect(checkExitCode(result)).toBe(1);
    expect(result.cleanup.removed).toBe(true);
  }, 180_000);
});
