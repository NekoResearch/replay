import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumStatus } from "../src/server/chromium.ts";
import { readManifest, targetPaths } from "../src/state.ts";
import { buildTarget, downTarget, loadPaths, upTarget } from "../src/target.ts";
import { renderPlaywrightExport, renderPytestExport } from "../src/verifier/export.ts";
import { makeCandidateInput } from "../src/verifier/findings.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import { runReferee } from "../src/verifier/referee.ts";
import {
  createRegressionScenario,
  loadRegressions,
  upsertRegressions,
  type RegressionScenario,
} from "../src/verifier/regressions.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const chromiumAvailable = chromiumStatus().installed;
const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-export-live-"));

function writeFixture(): void {
  mkdirSync(join(fixtureRoot, ".replay", "target"), { recursive: true });
  writeFileSync(
    join(fixtureRoot, ".replay", "target", "index.html"),
    "<!doctype html><title>Export fixture</title><h1>BUG_MARKER</h1>\n",
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target", "Dockerfile"),
    [
      "FROM python:3.13-bookworm",
      "RUN mkdir -p /www",
      "COPY .replay/target/index.html /www/index.html",
      'CMD ["python3", "-m", "http.server", "8080", "--directory", "/www"]',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target.json"),
    JSON.stringify({
      version: 1,
      id: "export-live-fixture",
      name: "Export live fixture",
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

function embeddedScenarios(exported: string): RegressionScenario[] {
  const line = exported
    .split("\n")
    .find((entry) => entry.includes("REPLAY_SCENARIOS_JSON = "));
  expect(line).toBeDefined();
  const literal = (line ?? "").split("REPLAY_SCENARIOS_JSON = ")[1]?.replace(/;$/, "") ?? "";
  const rawJson = JSON.parse(literal) as string;
  const parsed = JSON.parse(rawJson) as RegressionScenario[];
  expect(parsed.length).toBeGreaterThan(0);
  return parsed;
}

async function refereeRun(
  sessionId: string,
  instanceName: string,
  input: {
    readonly candidates?: ReturnType<typeof makeCandidateInput>[];
    readonly regressions?: RegressionScenario[];
  },
): Promise<Awaited<ReturnType<typeof runReferee>>> {
  return runReferee({
    sessionId,
    artifactsDir: join(fixtureRoot, `artifacts-${sessionId}`),
    mode: "verified",
    target: { root: fixtureRoot, instance: instanceName },
    profile: parseVerificationProfile({ version: 1 }),
    scenario: [],
    scenarioOverflow: false,
    candidates: input.candidates ?? [],
    legacyFindings: [],
    detectors: emptyDetectors(),
    budgetExhausted: false,
    regressionScenarios: input.regressions ?? [],
    signal: new AbortController().signal,
  });
}

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

async function persistRegression(instanceName: string): Promise<{
  readonly scenario: RegressionScenario;
  readonly saved: readonly RegressionScenario[];
  readonly playwright: string;
  readonly pytest: string;
}> {
  const candidate = makeCandidateInput(
    1,
    {
      title: "Bug marker visible",
      severity: "major",
      expected: "no marker",
      actual: "BUG_MARKER",
      oracle: { kind: "text_present", text: "BUG_MARKER" },
    },
    0,
  );
  const confirmed = await refereeRun("s-export-12345678", instanceName, {
    candidates: [candidate],
  });
  expect(confirmed.verdict).toBe("failed");
  expect(confirmed.report.confirmedFindings).toBe(1);
  const finding = confirmed.findings[0];
  expect(finding?.reproduction?.deterministic).toBe(true);
  const scenario = createRegressionScenario({
    title: "Bug marker visible",
    severity: "major",
    expected: finding?.expected ?? "no marker",
    actual: finding?.actual ?? "BUG_MARKER",
    steps: [],
    oracle: { kind: "text_present", text: "BUG_MARKER" },
    sourceSessionId: "s-export-12345678",
    lastRevision: "nogit",
    verdictAtCapture: "failed",
  });
  const saved = upsertRegressions(fixtureRoot, [scenario]);
  expect(loadRegressions(fixtureRoot)).toEqual([scenario]);
  const playwright = renderPlaywrightExport(saved);
  const pytest = renderPytestExport(saved);
  expect(embeddedScenarios(playwright)).toEqual(saved);
  expect(embeddedScenarios(pytest)).toEqual(saved);
  return { scenario, saved, playwright, pytest };
}

describe("INV-EXPORT-1 live regression export round-trip e2e", () => {
  test("persists a confirmed regression and round-trips export artifacts into replay", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const paths = loadPaths(fixtureRoot);
    const manifest = readManifest(targetPaths(fixtureRoot));
    await buildTarget(paths, manifest);
    const defaultMode = manifest.modes.find((mode) => mode.default)?.id ?? "default";
    const up = await upTarget(paths, manifest, {
      name: "export-live",
      port: null,
      skipBuild: true,
      mode: defaultMode,
    });
    try {
      const exported = await persistRegression(up.state.name);
      const exportDir = join(fixtureRoot, "exports");
      mkdirSync(exportDir, { recursive: true });
      writeFileSync(join(exportDir, "regressions.playwright.ts"), exported.playwright);
      writeFileSync(join(exportDir, "regressions.pytest.py"), exported.pytest);
      const pyCheck = Bun.spawnSync(
        ["python3", "-m", "py_compile", join(exportDir, "regressions.pytest.py")],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(pyCheck.exitCode).toBe(0);
      const replayed = await refereeRun("s-export-12345679", up.state.name, {
        regressions: embeddedScenarios(exported.playwright),
      });
      expect(replayed.verdict).toBe("failed");
      expect(replayed.report.candidates[0]?.candidateId).toBe(exported.scenario.id);
      expect(replayed.report.candidates[0]?.outcome).toBe("confirmed");
      expect(replayed.report.candidates[0]?.deterministic).toBe(true);
    } finally {
      await downTarget(paths, manifest, { name: up.state.name, all: false });
    }
  }, 180_000);
});
