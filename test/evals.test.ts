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

const tempRoot = mkdtempSync(join(tmpdir(), "replay-evals-test-"));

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
        expectedVerdict: "passed",
        observedVerdict: "passed",
        passed: true,
        checks: [{ name: "verdict", passed: true, detail: "ok" }],
        sessions: ["s-1"],
        claims: [],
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
        expectedVerdict: "failed",
        observedVerdict: "passed",
        passed: false,
        checks: [{ name: "verdict", passed: false, detail: "expected failed" }],
        sessions: ["s-2"],
        claims: [],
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
    });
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
