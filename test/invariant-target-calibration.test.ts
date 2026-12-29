import { describe, expect, test } from "bun:test";
import { chromiumStatus } from "../src/server/chromium.ts";
import {
  runInvariantTargetCalibration,
  TARGET_ARCHETYPES,
} from "../evals/invariant-target-calibration.ts";

describe("invariant target calibration harness", () => {
  test.skipIf(!chromiumStatus().installed)(
    "evaluates clean and buggy HTTP targets without clean false positives",
    async () => {
      const report = await runInvariantTargetCalibration(TARGET_ARCHETYPES);
      expect(report.areas.length).toBe(TARGET_ARCHETYPES.length);
      expect(report.totalContracts).toBeGreaterThanOrEqual(14);
      expect(report.totalCleanFalsePositives).toBe(0);
      expect(report.totalHits).toBe(report.totalContracts);
      expect(report.precision).toBe(1);
      expect(report.recall).toBe(1);
      expect(report.score).toBe(1);
      expect(report.estimatedTokenCost).toBeGreaterThan(0);
      expect(report.tokenCostSource).toBe("invariant_cost_sum");
      expect(report.modelTokenCost).toBe(0);
      for (const area of report.areas) {
        expect(area.profileId).toBe(`target-calibration-${area.area}`);
        expect(area.profileRevision).toBe("1");
        expect(area.profileHash).toHaveLength(64);
        expect(area.defaultTemplateFalsePositives).toBe(0);
        expect(area.hits).toBeGreaterThanOrEqual(1);
        expect(area.falseNegatives).toBe(0);
        expect(area.durationMs).toBeGreaterThanOrEqual(0);
      }
    },
    180_000,
  );
});
