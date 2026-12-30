import { assert } from "../manifest.ts";
import type { FindingSeverity, SessionVerdict } from "../server/types.ts";

export type Verdict = Exclude<SessionVerdict, "unknown">;

export interface VerdictInput {
  readonly mode: "ad-hoc" | "verified";
  readonly requiredClaimsTotal: number;
  readonly requiredClaimsPassed: number;
  readonly requiredClaimsFailed: number;
  readonly requiredClaimsBlocked: number;
  readonly requiredRegressionsTotal: number;
  readonly requiredRegressionsPassed: number;
  readonly confirmedFindings: number;
  readonly unverifiedFindings: number;
  readonly detectorIssues: number;
  readonly coverageMet: boolean;
  readonly budgetExhausted: boolean;
  readonly runtimeBlocked: boolean;
}

export interface ClaimOutcome {
  readonly claimId: string;
  readonly required: boolean;
  readonly outcome: "passed" | "failed" | "blocked" | "inconclusive";
  readonly reason: string;
}

export type CandidateOutcomeStatus =
  | "confirmed"
  | "unverified"
  | "disproved"
  | "passed"
  | "rejected";

export interface CandidateOutcome {
  readonly candidateId: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly outcome: CandidateOutcomeStatus;
  readonly attempts: number;
  readonly reproduced: number;
  readonly deterministic: boolean;
  readonly reason: string;
}

export interface ReproductionClassification {
  readonly outcome: "confirmed" | "unverified" | "disproved" | "passed";
  readonly deterministic: boolean;
}

export function classifyReproduction(
  attempts: number,
  reproduced: number,
  blockedOrError: boolean,
  regression: boolean,
): ReproductionClassification {
  assert(attempts >= 0 && attempts <= 2, "reproduction attempts must stay bounded");
  assert(reproduced >= 0 && reproduced <= attempts, "reproduced count cannot exceed attempts");
  assert(typeof blockedOrError === "boolean", "blocked flag must be boolean");
  assert(typeof regression === "boolean", "regression flag must be boolean");
  const deterministic = attempts === 2 && reproduced === 2 && !blockedOrError;
  if (reproduced > 0) {
    if (regression && reproduced < 2) {
      return { outcome: "unverified", deterministic: false };
    }
    return { outcome: "confirmed", deterministic };
  }
  if (regression) {
    if (attempts > 0 && !blockedOrError) {
      return { outcome: "passed", deterministic: attempts === 2 };
    }
    return { outcome: "unverified", deterministic: false };
  }
  if (attempts > 0 && !blockedOrError) {
    return { outcome: "disproved", deterministic: attempts === 2 };
  }
  return { outcome: "unverified", deterministic: false };
}

export interface RefereeReport {
  readonly version: 2;
  readonly ledgerVersion: 1;
  readonly mode: "ad-hoc" | "verified";
  readonly verdict: Verdict;
  readonly summary: string;
  readonly claims: readonly ClaimOutcome[];
  readonly candidates: readonly CandidateOutcome[];
  readonly confirmedFindings: number;
  readonly unverifiedFindings: number;
  readonly disprovedCandidates: number;
  readonly rejectedCandidates: number;
  readonly detectorIssues: number;
  readonly coverageMet: boolean;
  readonly budgetExhausted: boolean;
  readonly deadlineReached: boolean;
  readonly runtimeBlocked: boolean;
}

function assertCount(value: number, label: string, max: number): void {
  assert(Number.isInteger(value), `${label} must be an integer`);
  assert(value >= 0 && value <= max, `${label} out of range`);
}

export function assertVerdictInput(input: VerdictInput): void {
  assert(input.mode === "ad-hoc" || input.mode === "verified", "verdict mode must be valid");
  assertCount(input.requiredClaimsTotal, "claims total", 200);
  assertCount(input.requiredClaimsPassed, "claims passed", 200);
  assertCount(input.requiredClaimsFailed, "claims failed", 200);
  assertCount(input.requiredClaimsBlocked, "claims blocked", 200);
  assertCount(input.requiredRegressionsTotal, "regressions total", 200);
  assertCount(input.requiredRegressionsPassed, "regressions passed", 200);
  assert(
    input.requiredRegressionsPassed <= input.requiredRegressionsTotal,
    "passed regressions cannot exceed total regressions",
  );
  assertCount(input.confirmedFindings, "confirmed findings", 120);
  assertCount(input.unverifiedFindings, "unverified findings", 120);
  assertCount(input.detectorIssues, "detector issues", 200);
  const accounted =
    input.requiredClaimsPassed + input.requiredClaimsFailed + input.requiredClaimsBlocked;
  assert(accounted <= input.requiredClaimsTotal, "claim outcomes must not exceed total");
  assert(typeof input.coverageMet === "boolean", "coverage flag must be boolean");
  assert(typeof input.budgetExhausted === "boolean", "budget flag must be boolean");
  assert(typeof input.runtimeBlocked === "boolean", "runtime flag must be boolean");
  assert(input.unverifiedFindings >= 0, "unverified count non-negative");
}

export function deriveVerdict(input: VerdictInput): Verdict {
  assertVerdictInput(input);
  if (input.confirmedFindings > 0 || input.requiredClaimsFailed > 0) {
    assertVerdictInput(input);
    return "failed";
  }
  if (input.runtimeBlocked || input.requiredClaimsBlocked > 0) {
    assertVerdictInput(input);
    return "blocked";
  }
  if (input.mode === "ad-hoc") {
    assertVerdictInput(input);
    return "inconclusive";
  }
  const requiredChecksTotal = input.requiredClaimsTotal + input.requiredRegressionsTotal;
  if (requiredChecksTotal === 0) {
    assert(input.requiredClaimsFailed === 0, "no checks means no failed claims");
    return "inconclusive";
  }
  if (input.budgetExhausted) {
    assertVerdictInput(input);
    return "inconclusive";
  }
  if (!input.coverageMet) {
    assertVerdictInput(input);
    return "inconclusive";
  }
  if (input.detectorIssues > 0) {
    assertVerdictInput(input);
    return "inconclusive";
  }
  if (input.unverifiedFindings > 0) {
    assertVerdictInput(input);
    return "inconclusive";
  }
  const requiredChecksPassed =
    input.requiredClaimsPassed + input.requiredRegressionsPassed;
  if (requiredChecksPassed !== requiredChecksTotal) {
    assertVerdictInput(input);
    return "inconclusive";
  }
  assertVerdictInput(input);
  return "passed";
}
