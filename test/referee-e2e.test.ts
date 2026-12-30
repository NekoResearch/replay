import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumStatus } from "../src/server/chromium.ts";
import { readManifest, targetPaths } from "../src/state.ts";
import {
  buildTarget,
  captureInTarget,
  downTarget,
  loadPaths,
  prepareTargetSnapshot,
  upTarget,
} from "../src/target.ts";
import { type CandidateFinding } from "../src/verifier/findings.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import {
  hashInvariantProfile,
  parseInvariantProfile,
} from "../src/core/invariants/profile.ts";
import { profileExtractors } from "../src/core/invariants/derivation.ts";
import { buildPlanningInvariants } from "../src/server/invariant-session.ts";
import { runReferee } from "../src/verifier/referee.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const chromiumAvailable = chromiumStatus().installed;
const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-referee-e2e-"));

function writeFixture(): void {
  mkdirSync(join(fixtureRoot, ".replay", "target"), { recursive: true });
  mkdirSync(join(fixtureRoot, "site"), { recursive: true });
  writeFileSync(
    join(fixtureRoot, "site", "index.html"),
    "<html><body><h1>Referee fixture</h1><p>BUG_MARKER visible on fresh page</p></body></html>\n",
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target", "Dockerfile"),
    [
      "FROM python:3.13-bookworm",
      "RUN mkdir -p /www",
      "COPY site/index.html /www/index.html",
      'CMD ["python3", "-m", "http.server", "8080", "--directory", "/www"]',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target.json"),
    JSON.stringify({
      version: 1,
      id: "referee-e2e-fixture",
      name: "Referee E2E fixture",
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

describe("referee fresh-state reproduction e2e", () => {
  test("confirms real candidates, quarantines fabricated ones, fails bad claims", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const paths = loadPaths(fixtureRoot);
    const manifest = readManifest(targetPaths(fixtureRoot));
    await buildTarget(paths, manifest);
    const up = await upTarget(paths, manifest, {
      name: "referee-test",
      port: null,
      skipBuild: true,
      mode: null,
    });
    await prepareTargetSnapshot(paths, manifest, up.state.name);
    try {
      const artifactsDir = mkdtempSync(join(tmpdir(), "replay-referee-artifacts-"));
      const profile = parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: ["target"] },
        claims: [
          {
            id: "page-marker",
            title: "Fixture page shows its marker",
            steps: [],
            oracle: { kind: "text_present", text: "BUG_MARKER" },
          },
          {
            id: "shell-ok",
            title: "Shell command succeeds",
            steps: [],
            oracle: { kind: "shell_exit_zero", command: "true" },
          },
        ],
      });
      const candidate: CandidateFinding = {
        id: "cand-01",
        title: "BUG_MARKER is visible",
        severity: "blocker",
        expected: "marker absent",
        actual: "marker present",
        oracle: { kind: "text_present", text: "BUG_MARKER" },
        stepCount: 0,
      };
      const signal = new AbortController().signal;
      const confirmed = await runReferee({
        sessionId: "s-referee-12345678",
        artifactsDir,
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [candidate],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(confirmed.verdict).toBe("failed");
      expect(confirmed.report.confirmedFindings).toBe(1);
      expect(confirmed.report.claims.length).toBe(2);
      expect(confirmed.report.claims.every((claim) => claim.outcome === "passed")).toBe(true);
      expect(confirmed.findings.length).toBe(1);
      expect(confirmed.findings[0]?.id).toBe("cand-01");
      expect(confirmed.findings[0]?.reproduction?.outcome).toBe("confirmed");
      expect(confirmed.findings[0]?.reproduction?.reproduced).toBe(2);
      expect(confirmed.findings[0]?.reproduction?.deterministic).toBe(true);
      const evidence = confirmed.findings[0]?.evidence ?? [];
      expect(evidence.length).toBeGreaterThan(0);
      expect(evidence[0]?.sha256.length).toBe(64);
      expect(evidence[0]?.bytes).toBeGreaterThan(0);
      expect(confirmed.scenarioJson).toContain("BUG_MARKER");

      const invariantProfile = parseInvariantProfile({
        version: 1,
        id: "referee-invariant",
        revision: "r1",
        contracts: [{
          id: "marker-contract",
          symbols: {
            marker: { from: "dom", selector: "body", type: "string" },
          },
          statement: 'contains(marker, "BUG_MARKER")',
          probe: { actions: [{ kind: "snapshot" }] },
        }],
      });
      const binding = {
        id: invariantProfile.id,
        revision: invariantProfile.revision,
        hash: hashInvariantProfile(invariantProfile),
        config: invariantProfile,
        source: "file" as const,
      };
      const invariantContext = buildPlanningInvariants({
        binding,
        arm: "black-box",
        targetId: "referee-e2e-fixture",
        targetName: "Referee E2E fixture",
        targetDescription: null,
        targetUrl: up.state.entryUrl,
        instruction: "",
        source: null,
        revision: null,
        base: null,
      });
      const contractInvariant = invariantContext.invariants.find((invariant) =>
        invariant.templateId === "profile.contract"
      );
      expect(contractInvariant).toBeDefined();
      const contractChecked = await runReferee({
        sessionId: "s-referee-12345682",
        artifactsDir: join(artifactsDir, "invariant-contract"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile: null,
        scenario: [],
        scenarioOverflow: false,
        candidates: [{
          id: "cand-03",
          title: "Marker contract fails",
          severity: "major",
          expected: "marker absent",
          actual: "marker present",
          oracle: {
            kind: "invariant_expression",
            invariantId: contractInvariant?.id ?? "contract.marker",
            expression: 'contains(marker, "BUG_MARKER")',
            tolerance: 0.01,
          },
          stepCount: 0,
          invariantId: contractInvariant?.id,
        }],
        invariants: invariantContext.invariants,
        arm: "black-box",
        symbolExtractors: profileExtractors(invariantProfile),
        invariantProfile: {
          id: binding.id,
          revision: binding.revision,
          hash: binding.hash,
        },
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(contractChecked.verdict).toBe("failed");
      expect(contractChecked.report.confirmedFindings).toBe(1);
      expect(contractChecked.findings[0]?.invariantId).toBe(contractInvariant?.id);
      expect(contractChecked.findings[0]?.profileHash).toBe(binding.hash);
      expect(contractChecked.findings[0]?.reproduction?.deterministic).toBe(true);

      const retryZero = await runReferee({
        sessionId: "s-referee-12345683",
        artifactsDir: join(artifactsDir, "invariant-contract-retry-zero"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile: null,
        scenario: [],
        scenarioOverflow: false,
        candidates: [{
          id: "cand-04",
          title: "Marker contract requires deterministic confirmation",
          severity: "major",
          expected: "marker absent",
          actual: "marker present",
          oracle: {
            kind: "invariant_expression",
            invariantId: contractInvariant?.id ?? "contract.marker",
            expression: 'contains(marker, "BUG_MARKER")',
            tolerance: 0.01,
          },
          stepCount: 0,
          invariantId: contractInvariant?.id,
        }],
        invariants: invariantContext.invariants,
        arm: "black-box",
        symbolExtractors: profileExtractors(invariantProfile),
        invariantProfile: {
          id: binding.id,
          revision: binding.revision,
          hash: binding.hash,
        },
        reproductionRetries: 0,
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(retryZero.report.confirmedFindings).toBe(0);
      expect(retryZero.report.unverifiedFindings).toBe(1);
      expect(retryZero.unverifiedFindings[0]?.reproduction?.reason)
        .toContain("fresh deterministic confirmation");

      const mixed = await runReferee({
        sessionId: "s-referee-12345681",
        artifactsDir: join(artifactsDir, "mixed"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [
          candidate,
          {
            id: "cand-02",
            title: "Backend file contains bug marker",
            severity: "major",
            expected: "file does not contain marker",
            actual: "cat shows marker",
            oracle: {
              kind: "shell_stdout_contains",
              command: "cat /www/index.html",
              text: "BUG_MARKER",
            },
            stepCount: 0,
          },
        ],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(mixed.findings.length).toBe(2);
      expect(mixed.findings.map((finding) => finding.id).sort()).toEqual(["cand-01", "cand-02"]);
      expect(mixed.findings.every((finding) => (finding.evidence ?? []).length > 0)).toBe(true);
      expect(mixed.findings.every((finding) => finding.reproduction?.outcome === "confirmed"))
        .toBe(true);

      const fabricated: CandidateFinding = {
        id: "cand-02",
        title: "Fabricated missing text",
        severity: "major",
        expected: "text should exist",
        actual: "invented finding",
        oracle: { kind: "text_present", text: "NEVER_PRESENT_ANYWHERE_987" },
        stepCount: 0,
      };
      const rejected = await runReferee({
        sessionId: "s-referee-12345679",
        artifactsDir: join(artifactsDir, "fabricated"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [fabricated],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(rejected.verdict).toBe("passed");
      expect(rejected.report.confirmedFindings).toBe(0);
      expect(rejected.report.unverifiedFindings).toBe(0);
      expect(rejected.report.disprovedCandidates).toBe(1);
      expect(rejected.findings.length).toBe(0);
      expect(rejected.unverifiedFindings.length).toBe(0);
      expect(rejected.report.candidates[0]?.outcome).toBe("disproved");
      expect(rejected.report.candidates[0]?.attempts).toBe(2);

      const failingClaim = parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: ["target"] },
        claims: [
          {
            id: "forced-failure",
            title: "Deterministic failing claim",
            steps: [],
            oracle: { kind: "shell_exit_zero", command: "false" },
          },
        ],
      });
      const failed = await runReferee({
        sessionId: "s-referee-12345680",
        artifactsDir: join(artifactsDir, "claim-fail"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile: failingClaim,
        scenario: [],
        scenarioOverflow: false,
        candidates: [],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(failed.verdict).toBe("failed");
      expect(failed.report.claims[0]?.outcome).toBe("failed");
      expect(failed.report.confirmedFindings).toBe(0);

      const extendedProfile = parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: ["target"] },
        claims: [
          {
            id: "persist-marker",
            title: "Marker persists after reload",
            steps: [],
            oracle: { kind: "persists_after_reload", text: "BUG_MARKER" },
          },
          {
            id: "meta-unchanged",
            title: "Shell output unchanged by scenario steps",
            steps: [],
            oracle: { kind: "metamorphic_unchanged", command: "echo stable" },
          },
        ],
      });
      const extended = await runReferee({
        sessionId: "s-referee-12345685",
        artifactsDir: join(artifactsDir, "extended-oracles"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile: extendedProfile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(extended.verdict).toBe("passed");
      expect(extended.report.claims.map((claim) => claim.outcome)).toEqual([
        "passed",
        "passed",
      ]);

      const shrinkScenario = [
        { driver: "browser" as const, action: "snapshot", args: {}, evidence: [] },
        {
          driver: "browser" as const,
          action: "navigate",
          args: { url: "/" },
          evidence: [],
        },
      ];
      const shrunk = await runReferee({
        sessionId: "s-referee-12345682",
        artifactsDir: join(artifactsDir, "shrink"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile,
        scenario: shrinkScenario,
        scenarioOverflow: false,
        candidates: [{ ...candidate, id: "cand-03", stepCount: 2 }],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(shrunk.findings.length).toBe(1);
      const shrunkLines = shrunk.findings[0]?.steps.split("\n").filter((line) => line.length > 0)
        ?? [];
      expect(shrunkLines.length).toBeLessThan(2);

      const failedNoiseScenario = [
        {
          driver: "browser" as const,
          action: "click",
          args: { ref: "e999" },
          evidence: [],
          ok: false,
        },
        {
          driver: "browser" as const,
          action: "navigate",
          args: { url: "/" },
          evidence: [],
          ok: true,
        },
      ];
      const skipped = await runReferee({
        sessionId: "s-referee-12345686",
        artifactsDir: join(artifactsDir, "skip-failed"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile,
        scenario: failedNoiseScenario,
        scenarioOverflow: false,
        candidates: [{ ...candidate, id: "cand-04", stepCount: 2 }],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(skipped.findings.length).toBe(1);

      const consoleNoiseDir = join(artifactsDir, "console-noise");
      mkdirSync(consoleNoiseDir, { recursive: true });
      const consoleNoise = await runReferee({
        sessionId: "s-referee-12345687",
        artifactsDir: consoleNoiseDir,
        mode: "ad-hoc",
        target: { root: fixtureRoot, instance: up.state.name },
        profile: null,
        scenario: [],
        scenarioOverflow: false,
        candidates: [],
        legacyFindings: [],
        detectors: {
          consoleErrors: ["benign app console error"],
          pageErrors: [],
          httpErrors: [],
          requestFailures: [],
        },
        budgetExhausted: false,
        signal,
      });
      expect(consoleNoise.report.candidates.length).toBe(0);
      expect(consoleNoise.findings.length).toBe(0);

      const endpointProfile = parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: ["target"] },
        reset: { strategy: "endpoint", path: "/__reset" },
      });
      const endpointFailed = await runReferee({
        sessionId: "s-referee-12345683",
        artifactsDir: join(artifactsDir, "endpoint-fail"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile: endpointProfile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [candidate],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(endpointFailed.verdict).toBe("inconclusive");
      expect(endpointFailed.report.candidates[0]?.outcome).toBe("unverified");
      expect(endpointFailed.report.candidates[0]?.reason).toContain("endpoint reset");

      const mutated = await captureInTarget(paths, manifest, up.state.name, {
        service: "target",
        command: ["sh", "-c", "printf mutated > /www/index.html"],
        timeoutMs: 5_000,
        outputCharsMax: 1_000,
      });
      expect(mutated.code).toBe(0);
      const snapshotProfile = parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: ["target"] },
        reset: { strategy: "snapshot" },
      });
      const snapshotRun = await runReferee({
        sessionId: "s-referee-12345684",
        artifactsDir: join(artifactsDir, "snapshot-reset"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile: snapshotProfile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [{ ...candidate, id: "cand-04" }],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal,
      });
      expect(snapshotRun.findings.length).toBe(1);
      expect(snapshotRun.findings[0]?.reproduction?.outcome).toBe("confirmed");
      expect(snapshotRun.verdict).toBe("failed");

      rmSync(artifactsDir, { recursive: true, force: true });
    } finally {
      await downTarget(paths, manifest, { name: up.state.name, all: false });
    }
    expect(
      existsSync(join(paths.stateDir, "snapshots", `${up.state.name}.json`)),
    ).toBe(false);
  }, 300_000);
});
