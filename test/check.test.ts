import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOracle } from "../src/verifier/oracle.ts";
import { CheckInputError, runCheck } from "../src/verifier/check.ts";
import { buildCheckPlan } from "../src/verifier/planner.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import { createRegressionScenario } from "../src/verifier/regressions.ts";

const root = mkdtempSync(join(tmpdir(), "replay-check-unit-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeFixture(name: string, profile: unknown): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".replay", "target"), { recursive: true });
  writeFileSync(
    join(dir, ".replay", "target.json"),
    JSON.stringify({
      version: 1,
      id: "check-unit-fixture",
      name: "Check unit fixture",
      build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
      entryPort: 8080,
      health: { path: "/", expectStatus: 200 },
    }),
  );
  if (profile !== undefined) {
    writeFileSync(join(dir, ".replay", "target", "verify.json"), JSON.stringify(profile));
  }
  return dir;
}

describe("deterministic check runner input and plan", () => {
  test("builds a single deterministic plan for selected claims and regressions", () => {
    const profile = parseVerificationProfile({
      version: 1,
      shell: { enabled: true, allowedServices: ["target"] },
      claims: [
        {
          id: "required-claim",
          title: "Required claim",
          steps: [],
          oracle: { kind: "http_status", path: "/", expectStatus: 200 },
        },
        {
          id: "optional-claim",
          title: "Optional claim",
          required: false,
          steps: [],
          oracle: { kind: "text_present", text: "ok" },
        },
      ],
      gaps: ["profile gap"],
    });
    const regression = createRegressionScenario({
      title: "Stored regression",
      severity: "major",
      expected: "bug absent",
      actual: "bug present",
      steps: [],
      oracle: parseOracle({ kind: "text_present", text: "BUG" }),
      sourceSessionId: "s-test-12345678",
      lastRevision: "abc123",
    });
    const plan = buildCheckPlan({
      profile,
      revision: null,
      base: "main",
      targetMode: "default",
      claimIds: ["required-claim", "optional-claim"],
      regressionIds: [regression.id],
      availableRegressionIds: [regression.id, "reg-aaaaaaaaaaaa"],
      manifestGaps: ["manifest gap"],
    });
    expect(plan.kind).toBe("bootstrap");
    expect(plan.freshTargets).toBe(true);
    expect(plan.base).toBe("main");
    expect(plan.requiredClaimIds).toEqual(["required-claim"]);
    expect(plan.optionalClaimIds).toEqual(["optional-claim"]);
    expect(plan.selectedClaimIds).toEqual(["required-claim", "optional-claim"]);
    expect(plan.selectedRegressionIds).toEqual([regression.id]);
    expect(plan.availableRegressionIds).toEqual([regression.id, "reg-aaaaaaaaaaaa"]);
    expect(plan.gaps).toContain("profile gap");
    expect(plan.gaps).toContain("manifest gap");
    expect(plan.directions.length).toBe(1);
    expect(plan.directions[0]?.claimIds).toEqual(["required-claim", "optional-claim"]);
    expect(plan.directions[0]?.regressionIds).toEqual([regression.id]);
    expect(plan.directionStrategy).toContain("deterministic");
  });

  test("rejects empty checks, unknown ids and base-less differential checks", async () => {
    const empty = writeFixture("empty", undefined);
    await expect(runCheck({ root: empty })).rejects.toBeInstanceOf(CheckInputError);
    const profile = {
      version: 1,
      claims: [
        {
          id: "known",
          title: "Known claim",
          steps: [],
          oracle: { kind: "http_status", path: "/", expectStatus: 200 },
        },
      ],
    };
    const fixture = writeFixture("valid", profile);
    await expect(
      runCheck({ root: fixture, claimIds: ["missing"] }),
    ).rejects.toThrow(CheckInputError);
    const differential = writeFixture("differential", {
      version: 1,
      claims: [
        {
          id: "diff",
          title: "Differential claim",
          steps: [],
          oracle: { kind: "differential_json", path: "/api", field: "ok" },
        },
      ],
    });
    await expect(
      runCheck({ root: differential }),
    ).rejects.toThrow("differential_json checks require --base");
    await expect(
      runCheck({ root: fixture, claimIds: ["known"], timeoutMs: 1 }),
    ).rejects.toThrow("timeoutMs");
  });
});
