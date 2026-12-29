import { assert } from "../manifest.ts";
import type { FindingSeverity } from "../server/types.ts";
import { OracleError, parseOracle, type OracleSpec } from "./oracle.ts";
import { SCENARIO_STEPS_MAX } from "./scenario.ts";

export class CandidateFindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CandidateFindingError";
  }
}

export const FINDING_SEVERITIES: readonly FindingSeverity[] = [
  "blocker",
  "major",
  "minor",
  "note",
];
export const MAX_CANDIDATE_FINDINGS = 30;
const MAX_TITLE_CHARS = 200;
const MAX_TEXT_CHARS = 600;
const CANDIDATE_ID_PATTERN = /^(cand|auto)-[a-z0-9._-]{1,64}$/;

export interface CandidateFinding {
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly expected: string;
  readonly actual: string;
  readonly oracle: OracleSpec;
  readonly stepCount: number;
  readonly invariantId?: string;
}

export function candidateIdFor(index: number): string {
  assert(Number.isInteger(index), "candidate index must be an integer");
  assert(index >= 1 && index <= MAX_CANDIDATE_FINDINGS, "candidate index out of range");
  return `cand-${String(index).padStart(2, "0")}`;
}

export function parseCandidateFinding(raw: unknown): CandidateFinding {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new CandidateFindingError("candidate finding must be an object");
  }
  const record = raw as Record<string, unknown>;
  const id = record["id"];
  if (typeof id !== "string" || !CANDIDATE_ID_PATTERN.test(id)) {
    throw new CandidateFindingError("candidate id must be valid");
  }
  const title = typeof record["title"] === "string" ? record["title"].trim() : "";
  if (title.length === 0 || title.length > MAX_TITLE_CHARS) {
    throw new CandidateFindingError("candidate title must be 1 to 200 characters");
  }
  const severity = record["severity"];
  if (typeof severity !== "string" || !FINDING_SEVERITIES.includes(severity as FindingSeverity)) {
    throw new CandidateFindingError("candidate severity must be valid");
  }
  const expected = typeof record["expected"] === "string" ? record["expected"] : "";
  const actual = typeof record["actual"] === "string" ? record["actual"] : "";
  if (expected.length > MAX_TEXT_CHARS || actual.length > MAX_TEXT_CHARS) {
    throw new CandidateFindingError("candidate expected/actual text must stay bounded");
  }
  const stepCount = record["stepCount"];
  if (
    typeof stepCount !== "number" ||
    !Number.isInteger(stepCount) ||
    stepCount < 0 ||
    stepCount > SCENARIO_STEPS_MAX
  ) {
    throw new CandidateFindingError("candidate stepCount must be bounded");
  }
  const invariantIdRaw = record["invariantId"];
  if (invariantIdRaw !== undefined && invariantIdRaw !== null) {
    if (typeof invariantIdRaw !== "string" || invariantIdRaw.length === 0 ||
      invariantIdRaw.length > 80) {
      throw new CandidateFindingError("candidate invariantId must be bounded");
    }
  }
  let oracle: OracleSpec;
  try {
    oracle = parseOracle(record["oracle"]);
  } catch (error) {
    if (error instanceof OracleError) {
      throw new CandidateFindingError(`candidate oracle: ${error.message}`);
    }
    throw error;
  }
  const candidate: CandidateFinding = {
    id,
    title,
    severity: severity as FindingSeverity,
    expected,
    actual,
    oracle,
    stepCount,
    ...(typeof invariantIdRaw === "string" ? { invariantId: invariantIdRaw } : {}),
  };
  assert(candidate.stepCount <= SCENARIO_STEPS_MAX, "candidate step count bounded");
  assert(candidate.oracle.kind.length > 0, "candidate oracle kind must exist");
  return candidate;
}

export function parseCandidateFindings(raw: unknown): CandidateFinding[] {
  if (!Array.isArray(raw) || raw.length > MAX_CANDIDATE_FINDINGS) {
    throw new CandidateFindingError("candidates must be a bounded array");
  }
  const candidates: CandidateFinding[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const candidate = parseCandidateFinding(item);
    if (ids.has(candidate.id)) {
      throw new CandidateFindingError(`duplicate candidate id: ${candidate.id}`);
    }
    ids.add(candidate.id);
    candidates.push(candidate);
  }
  assert(candidates.length <= MAX_CANDIDATE_FINDINGS, "parsed candidates bounded");
  return candidates;
}

export function makeCandidateInput(
  index: number,
  input: {
    readonly title: string;
    readonly severity: FindingSeverity;
    readonly expected: string;
    readonly actual: string;
    readonly oracle: OracleSpec;
    readonly invariantId?: string;
  },
  stepCount: number,
): CandidateFinding {
  assert(stepCount >= 0 && stepCount <= SCENARIO_STEPS_MAX, "candidate step count out of range");
  assert(input.title.trim().length > 0, "candidate title must not be empty");
  const candidate: CandidateFinding = {
    id: candidateIdFor(index),
    title: input.title.trim().slice(0, MAX_TITLE_CHARS),
    severity: input.severity,
    expected: input.expected.slice(0, MAX_TEXT_CHARS),
    actual: input.actual.slice(0, MAX_TEXT_CHARS),
    oracle: input.oracle,
    stepCount,
    ...(input.invariantId === undefined || input.invariantId.length === 0
      ? {}
      : { invariantId: input.invariantId.slice(0, 80) }),
  };
  assert(candidate.id.length > 0, "candidate id must exist");
  assert(candidate.title.length > 0, "candidate title must exist");
  return candidate;
}
