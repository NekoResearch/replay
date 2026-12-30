import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "../src/manifest.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import { EVAL_CASES, EVAL_CATEGORIES, validateCatalog } from "../evals/catalog.ts";
import { buildProfile, manifestRaw, materializeCase } from "../evals/fixtures.ts";
import { buildReport, formatReport } from "../evals/report.ts";
import type { EvalVariantResult } from "../evals/types.ts";
import { REAL_CASES, validateRealCases } from "../evals/real/cases.ts";
import {
  parseEvalNumber,
  resolveEvalOutputPaths,
  writeEvalReport,
  nextEvalNumber,
  evalNumberLabel,
} from "../evals/eval-store.ts";
import {
  armsList,
  artifactManifestProblems,
  asEvalSession,
  verdictChecks,
} from "../evals/real/checks.ts";
import { materializeRealCase } from "../evals/real/fixtures.ts";
import { collectSourceContext } from "../src/server/source.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "replay-evals-test-"));
const realReposRoot =
  process.env["REPLAY_REAL_REPOS_DIR"] ?? join(import.meta.dir, "../../examples");
const realReposAvailable = existsSync(realReposRoot);

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("eval corpus catalog", () => {
  test("has seventy balanced cases across categories and difficulties", () => {
    validateCatalog(EVAL_CASES);
    expect(EVAL_CASES.length).toBe(70);
    expect(EVAL_CATEGORIES.length).toBe(7);
    for (const category of EVAL_CATEGORIES) {
      const bucket = EVAL_CASES.filter((item) => item.category === category);
      expect(bucket.length).toBe(10);
      for (const difficulty of ["easy", "medium", "hard", "super-hard"] as const) {
        const count = bucket.filter((item) => item.difficulty === difficulty).length;
        expect(count).toBeGreaterThanOrEqual(2);
      }
      expect(bucket.filter((item) => item.split === "holdout").length).toBe(2);
      expect(bucket.filter((item) => item.smoke).length).toBe(2);
    }
  });

  test("every clean and bug variant has a valid manifest and profile", () => {
    let parsed = 0;
    for (const item of EVAL_CASES) {
      parseManifest(manifestRaw(item));
      const clean = parseVerificationProfile(buildProfile(item, "clean"));
      const bug = parseVerificationProfile(buildProfile(item, "bug"));
      expect(clean.claims.length).toBe(item.claims.length);
      expect(bug.claims.length).toBe(item.claims.length);
      parsed += 2;
    }
    expect(parsed).toBe(140);
  });
});

describe("eval fixtures", () => {
  test("materializes differential head commits and scenario/profile files", () => {
    const differential = EVAL_CASES.find((item) => item.id === "combined-differential");
    expect(differential).toBeDefined();
    const root = materializeCase(differential!, "bug", tempRoot);
    expect(existsSync(join(root, ".replay", "target", "verify.json"))).toBe(true);
    const scenario = JSON.parse(
      readFileSync(join(root, ".replay", "target", "scenario.json"), "utf8"),
    ) as { scenario: string; bug: boolean };
    expect(scenario.scenario).toBe("combo-differential");
    expect(scenario.bug).toBe(true);
    const version = readFileSync(join(root, ".replay", "target", "version.txt"), "utf8").trim();
    expect(version).toBe("v1");
    expect(existsSync(join(root, ".replay", "target", "head-marker.txt"))).toBe(true);
    const log = Bun.spawnSync(["git", "-C", root, "log", "--oneline"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(log.stdout.toString().trim().split("\n").length).toBe(2);
  });

  test("discovery fixtures omit claims and hidden app source", () => {
    const item = EVAL_CASES.find((entry) => entry.id === "backend-ping");
    expect(item).toBeDefined();
    const root = materializeCase(item!, "bug", tempRoot, {
      mode: "discover",
      hiddenImage: "replay-eval-hidden:test",
    });
    const profileText = readFileSync(
      join(root, ".replay", "target", "verify.json"),
      "utf8",
    );
    const profile = JSON.parse(profileText) as { claims: unknown[] };
    expect(profile.claims).toEqual([]);
    expect(profileText.includes("http_status")).toBe(false);
    expect(existsSync(join(root, ".replay", "target", "app.py"))).toBe(false);
    expect(existsSync(join(root, ".replay", "target", "scenario.json"))).toBe(false);
    const dockerfile = readFileSync(
      join(root, ".replay", "target", "Dockerfile"),
      "utf8",
    );
    expect(dockerfile.startsWith("FROM replay-eval-hidden:test")).toBe(true);
    expect(dockerfile.includes("COPY .replay/target/version.txt")).toBe(true);
  });
});

describe("real-codebase eval catalog", () => {
  test("has eight cases across linkding and pocketbase", () => {
    validateRealCases(REAL_CASES);
    expect(REAL_CASES.length).toBe(8);
    expect(REAL_CASES.filter((item) => item.repo === "linkding").length).toBe(6);
    expect(REAL_CASES.filter((item) => item.repo === "pocketbase").length).toBe(2);
    for (const item of REAL_CASES) {
      expect(item.patch.find.length).toBeGreaterThan(0);
      expect(item.patch.find).not.toBe(item.patch.replace);
    }
  });
});

describe("eval report", () => {
  test("summarizes pass rates by category, difficulty and split", () => {
    const results: EvalVariantResult[] = [
      {
        caseId: "backend-ping",
        category: "backend",
        difficulty: "easy",
        variant: "clean",
        split: "dev",
        mode: "discover",
        expectedVerdict: "passed",
        observedVerdict: "passed",
        passed: true,
        checks: [{ name: "verdict", passed: true, detail: "ok" }],
        sessions: ["s-1"],
        claims: [],
        confirmedFindings: 0,
        quarantinedFindings: 0,
        durationMs: 1000,
        tokens: 100,
        costUsd: 0.01,
        error: null,
      },
      {
        caseId: "backend-sorting",
        category: "backend",
        difficulty: "hard",
        variant: "bug",
        split: "holdout",
        mode: "discover",
        expectedVerdict: "failed",
        observedVerdict: "passed",
        passed: false,
        checks: [{ name: "verdict", passed: false, detail: "expected failed" }],
        sessions: ["s-2"],
        claims: [],
        confirmedFindings: 0,
        quarantinedFindings: 0,
        durationMs: 3000,
        tokens: 200,
        costUsd: 0.02,
        error: null,
      },
    ];
    const report = buildReport(results, {
      commit: "abc1234",
      model: "test/model",
      tier: "filtered",
      mode: "discover",
    });
    expect(report.mode).toBe("discover");
    expect(report.summary.passed).toBe(1);
    expect(report.summary.failed).toBe(1);
    expect(report.summary.passRate).toBe(0.5);
    expect(report.byCategory["backend"]?.total).toBe(2);
    expect(report.byDifficulty["hard"]?.passed).toBe(0);
    expect(report.bySplit["dev"]?.passed).toBe(1);
    expect(report.bySplit["holdout"]?.passed).toBe(0);
    const text = formatReport(report);
    expect(text).toContain("backend-sorting [bug] verdict");
  });
});

describe("versioned eval store", () => {
  test("allocates versioned eval numbers and writes json plus markdown", () => {
    const root = join(tempRoot, "eval-store");
    expect(nextEvalNumber(root)).toBe(1);
    const paths = resolveEvalOutputPaths({
      evalNumber: parseEvalNumber("7"),
      arm: "white-box",
      root,
    });
    expect(evalNumberLabel(paths.evalNumber)).toBe("eval-0007");
    expect(paths.reportPath.endsWith(join("eval-0007", "white-box", "report.json"))).toBe(true);
    const report = buildReport([], {
      commit: "abc1234",
      model: "test/model",
      tier: "filtered",
      mode: "discover",
      discoveryArms: "white-box",
    });
    writeEvalReport(paths, report, formatReport(report));
    expect(existsSync(paths.reportPath)).toBe(true);
    expect(existsSync(paths.summaryPath)).toBe(true);
    expect(readFileSync(paths.summaryPath, "utf8")).toContain("eval-0007");
    expect(nextEvalNumber(root)).toBe(8);
    expect(() => parseEvalNumber("0")).toThrow();
    expect(() => parseEvalNumber("abc")).toThrow();
    expect(parseEvalNumber(null)).toBeNull();
  });
});

describe("real eval shared checks", () => {
  test("checks arm separation, verdicts and artifact files", () => {
    expect(armsList("both")).toEqual(["black-box", "white-box"]);
    expect(armsList("white-box")).toEqual(["white-box"]);
    const session = (arm: string, id: string) => asEvalSession({
      id,
      status: "completed",
      verdict: "failed",
      error: null,
      arm,
      referee: { confirmedFindings: 1, claims: [] },
      artifacts: {
        plan: "plan.json",
        scenario: "scenario.json",
        report: "report.json",
        coverage: "coverage.json",
        states: "states.json",
        directions: "directions.json",
      },
      usage: { totalTokens: 100 },
    });
    const sessions = [session("black-box", "s-1"), session("white-box", "s-2")];
    const checks = verdictChecks("bug", sessions, "both");
    expect(checks.every((check) => check.passed)).toBe(true);
    const wrong = verdictChecks("bug", [session("black-box", "s-1")], "both");
    expect(wrong.some((check) => !check.passed && check.name === "arms")).toBe(true);
    const files = [
      "plan.json",
      "scenario.json",
      "report.json",
      "coverage.json",
      "states.json",
      "directions.json",
    ];
    expect(artifactManifestProblems(files)).toEqual([]);
    expect(artifactManifestProblems(["plan.json"])).toContain("directions.json:missing");
    expect(artifactManifestProblems(null)).toEqual(["manifest:invalid"]);
  });

  test.skipIf(!realReposAvailable)(
    "real fixtures expose a feature branch diff for both clean and bug variants",
    async () => {
      const item = REAL_CASES.find((entry) => entry.id === "real-linkding-create-bookmark");
      expect(item).toBeDefined();
      const clean = materializeRealCase(item!, "clean", join(tempRoot, "real-fixture"));
      const bug = materializeRealCase(item!, "bug", join(tempRoot, "real-fixture"));
      const cleanSource = await collectSourceContext(clean);
      const bugSource = await collectSourceContext(bug);
      expect(cleanSource.changedFiles).toEqual(["bookmarks/views/bookmarks.py"]);
      expect(bugSource.changedFiles).toEqual(["bookmarks/views/bookmarks.py"]);
      expect(cleanSource.branch).toBe("feature/replay-eval");
      expect(bugSource.diff).toContain("form.save()");
      expect(cleanSource.diff).not.toContain("form.save()");
    },
  );
});
