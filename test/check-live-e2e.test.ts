import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumStatus } from "../src/server/chromium.ts";
import { readManifest, targetPaths } from "../src/state.ts";
import { statusTarget } from "../src/target.ts";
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
    expect(result.regressions[0]?.candidateId).toBe(passing.id);
    expect(result.regressions[0]?.outcome).toBe("passed");
    expect(result.cleanup).toEqual({ removed: true, error: null });
    expect(checkExitCode(result)).toBe(0);
    const files = ["plan.json", "scenario.json", "report.json", "coverage.json", "states.json"];
    for (const file of files) {
      expect(existsSync(join(artifactsDir, file))).toBe(true);
    }
    expect(existsSync(join(artifactsDir, "exports", "regressions.playwright.ts"))).toBe(true);
    expect(existsSync(join(artifactsDir, "exports", "regressions.pytest.py"))).toBe(true);
    const report = JSON.parse(readFileSync(join(artifactsDir, "report.json"), "utf8")) as {
      sessionId: string;
      referee: { verdict: string; coverageMet: boolean };
    };
    expect(report.sessionId).toBe(result.checkId);
    expect(report.referee.verdict).toBe("passed");
    expect(report.referee.coverageMet).toBe(true);
    const coverage = JSON.parse(readFileSync(join(artifactsDir, "coverage.json"), "utf8")) as {
      coverageMet: boolean;
      regressions: Array<{ outcome: string }>;
    };
    expect(coverage.coverageMet).toBe(true);
    expect(coverage.regressions[0]?.outcome).toBe("passed");

    const paths = targetPaths(fixtureRoot);
    const manifest = readManifest(paths);
    expect(await statusTarget(paths, manifest, null)).toEqual([]);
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
    expect(result.referee.coverageMet).toBe(true);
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
    expect(result.regressions[0]?.outcome).toBe("confirmed");
    expect(result.findings.length).toBe(1);
    expect(result.findings[0]?.title).toContain("Marker bug is still active");
    expect(result.referee.coverageMet).toBe(false);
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
