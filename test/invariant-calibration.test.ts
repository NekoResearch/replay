import { describe, expect, test } from "bun:test";
import {
  CALIBRATION_ARCHETYPES,
  runInvariantCalibration,
} from "../evals/invariant-calibration.ts";
import { BUILTIN_TEMPLATES } from "../src/core/invariants/templates.ts";

const BENCHMARK_SHAPED_PATTERN = /gitea|metabase|saleor|twenty|qa-bench/i;

describe("invariant archetype calibration", () => {
  test("clean variants produce no false positives and buggy variants are detected", () => {
    const report = runInvariantCalibration();
    expect(report.results.length).toBe(CALIBRATION_ARCHETYPES.length);
    expect(report.totalContracts).toBeGreaterThanOrEqual(14);
    expect(report.totalCleanFalsePositives).toBe(0);
    expect(report.precision).toBe(1);
    expect(report.recall).toBe(1);
    expect(report.tokenCostSource).toBe("invariant_cost_sum");
    expect(report.modelTokenCost).toBe(0);
    for (const result of report.results) {
      expect(result.cleanFalsePositives).toBe(0);
      expect(result.buggyDetectedContracts).toBeGreaterThanOrEqual(1);
      expect(result.buggyFalsifiedIds.length).toBe(result.buggyDetectedContracts);
      expect(result.estimatedTokens).toBeGreaterThan(0);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(CALIBRATION_ARCHETYPES.map((item) => item.id)).toEqual([
      "content-crud",
      "forms-workflows",
      "query-analytics",
      "commerce",
      "project-management",
      "auth-admin",
    ]);
  });

  test("built-in templates contain no benchmark-shaped defaults", () => {
    const identifiers = BUILTIN_TEMPLATES.map((template) =>
      `${template.id} ${template.title} ${template.statement} ${template.tags.join(" ")}`
    ).join("\n");
    expect(identifiers).not.toMatch(BENCHMARK_SHAPED_PATTERN);
    expect(BUILTIN_TEMPLATES.length).toBeGreaterThanOrEqual(50);
  });
});
