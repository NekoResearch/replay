import { assert } from "../manifest.ts";
import type { ClaimOutcome } from "./verdict.ts";

export interface CoverageStates {
  readonly nodes: number;
  readonly edges: number;
  readonly frontier: number;
  readonly overflow: boolean;
}

export interface CoverageReport {
  readonly version: 1;
  readonly sessionId: string;
  readonly states: CoverageStates;
  readonly selectedClaims: readonly string[];
  readonly selectedRegressionIds: readonly string[];
  readonly claims: readonly ClaimOutcome[];
  readonly detectorIssues: number;
  readonly coverageMet: boolean;
  readonly gaps: readonly string[];
}

export interface CoverageInput {
  readonly sessionId: string;
  readonly states: CoverageStates;
  readonly selectedClaims: readonly string[];
  readonly selectedRegressionIds: readonly string[];
  readonly claims: readonly ClaimOutcome[];
  readonly detectorIssues: number;
  readonly gaps: readonly string[];
}

export function buildCoverageReport(input: CoverageInput): CoverageReport {
  assert(input.sessionId.length > 0, "coverage report needs a session id");
  assert(input.states.nodes >= 0 && input.states.edges >= 0, "coverage counts non-negative");
  assert(input.states.frontier >= 0, "coverage frontier non-negative");
  assert(input.selectedClaims.length <= 200, "coverage claims bounded");
  assert(input.claims.length <= 200, "coverage outcomes bounded");
  assert(input.detectorIssues >= 0, "coverage detector issues non-negative");
  const required = input.claims.filter((claim) => claim.required);
  const coverageMet =
    required.length > 0 && required.every((claim) => claim.outcome === "passed");
  if (coverageMet) {
    assert(required.every((claim) => claim.outcome === "passed"), "coverage requires passed");
  }
  const report: CoverageReport = {
    version: 1,
    sessionId: input.sessionId,
    states: input.states,
    selectedClaims: [...input.selectedClaims],
    selectedRegressionIds: [...input.selectedRegressionIds],
    claims: input.claims.map((claim) => ({ ...claim })),
    detectorIssues: input.detectorIssues,
    coverageMet,
    gaps: [...input.gaps],
  };
  assert(report.version === 1, "coverage report version must be 1");
  assert(report.claims.length === input.claims.length, "coverage claims must round-trip");
  return report;
}
