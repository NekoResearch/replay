import { assert } from "../manifest.ts";

export const FINDING_SEVERITIES = ["blocker", "major", "minor", "note"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export type Verdict = "passed" | "failed" | "blocked" | "inconclusive";
export type CheckOutcome = "passed" | "failed" | "blocked" | "inconclusive";

export interface ClaimOutcome {
  readonly claimId: string;
  readonly title: string;
  readonly required: boolean;
  readonly outcome: CheckOutcome;
  readonly reason: string;
  readonly evidence: readonly string[];
}

export interface RegressionOutcome {
  readonly regressionId: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly outcome: CheckOutcome;
  readonly reproduced: number;
  readonly attempts: number;
  readonly reason: string;
  readonly evidence: readonly string[];
}

export interface CheckReport {
  readonly version: 3;
  readonly verdict: Verdict;
  readonly summary: string;
  readonly claims: readonly ClaimOutcome[];
  readonly regressions: readonly RegressionOutcome[];
  readonly coverageMet: boolean;
  readonly deadlineReached: boolean;
}

const OUTCOMES_MAX = 400;

export function classifyRegression(attempts: number, reproduced: number): CheckOutcome {
  assert(attempts >= 1 && attempts <= 2, "regression attempts must be 1 or 2");
  assert(reproduced >= 0 && reproduced <= attempts, "reproduced cannot exceed attempts");
  if (attempts < 2) return "inconclusive";
  if (reproduced === 2) return "failed";
  return reproduced === 0 ? "passed" : "inconclusive";
}

export function buildCheckReport(
  claims: readonly ClaimOutcome[],
  regressions: readonly RegressionOutcome[],
  deadlineReached: boolean,
): CheckReport {
  const required = claims.filter((claim) => claim.required);
  const outcomes = [...required, ...regressions].map((item) => item.outcome);
  assert(outcomes.length <= OUTCOMES_MAX, "check outcomes must stay bounded");
  const passed = outcomes.filter((outcome) => outcome === "passed").length;
  const coverageMet = outcomes.length > 0 && passed === outcomes.length;
  const verdict: Verdict = outcomes.includes("failed")
    ? "failed"
    : outcomes.includes("blocked")
      ? "blocked"
      : coverageMet ? "passed" : "inconclusive";
  const claimsPassed = required.filter((claim) => claim.outcome === "passed").length;
  const regressionsPassed = regressions.filter((item) => item.outcome === "passed").length;
  assert(claimsPassed + regressionsPassed === passed, "passed checks must add up");
  return {
    version: 3,
    verdict,
    summary: `Check ${verdict}: ${claimsPassed}/${required.length} required claims and ` +
      `${regressionsPassed}/${regressions.length} regressions passed.`,
    claims,
    regressions,
    coverageMet,
    deadlineReached,
  };
}
