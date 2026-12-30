import { assert } from "../manifest.ts";
import type { FindingSeverity } from "../server/types.ts";
import { createHash } from "node:crypto";
import { OracleError, parseOracle, type OracleSpec } from "./oracle.ts";
import {
  CANDIDATE_REPLAY_STEPS_MAX,
  SCENARIO_STEPS_MAX,
  parseScenarioSteps,
  type ScenarioStep,
} from "./scenario.ts";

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
export const MAX_CANDIDATE_FINDINGS = 120;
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
  readonly replayStart?: number;
  readonly replayEnd?: number;
  readonly traceHash?: string;
  readonly stateHash?: string;
  readonly scenarioOverflow?: boolean;
  readonly replaySteps?: readonly ScenarioStep[];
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
  const replayStartRaw = record["replayStart"];
  const replayEndRaw = record["replayEnd"];
  if (replayStartRaw !== undefined && (typeof replayStartRaw !== "number" ||
    !Number.isInteger(replayStartRaw) || replayStartRaw < 0 ||
    replayStartRaw > SCENARIO_STEPS_MAX)) {
    throw new CandidateFindingError("candidate replayStart must be bounded");
  }
  if (replayEndRaw !== undefined && (typeof replayEndRaw !== "number" ||
    !Number.isInteger(replayEndRaw) || replayEndRaw < 0 || replayEndRaw > SCENARIO_STEPS_MAX)) {
    throw new CandidateFindingError("candidate replayEnd must be bounded");
  }
  const replayStart = replayStartRaw === undefined ? 0 : replayStartRaw;
  const replayEnd = replayEndRaw === undefined ? stepCount : replayEndRaw;
  if (replayStart > replayEnd || replayEnd > stepCount) {
    throw new CandidateFindingError("candidate replay window must lie within recorded steps");
  }
  const traceHashRaw = record["traceHash"];
  if (traceHashRaw !== undefined && (typeof traceHashRaw !== "string" ||
    traceHashRaw.length > 128)) {
    throw new CandidateFindingError("candidate traceHash must be bounded");
  }
  const stateHashRaw = record["stateHash"];
  if (stateHashRaw !== undefined && (typeof stateHashRaw !== "string" ||
    stateHashRaw.length === 0 || stateHashRaw.length > 128)) {
    throw new CandidateFindingError("candidate stateHash must be bounded");
  }
  const scenarioOverflowRaw = record["scenarioOverflow"];
  if (scenarioOverflowRaw !== undefined && typeof scenarioOverflowRaw !== "boolean") {
    throw new CandidateFindingError("candidate scenarioOverflow must be boolean");
  }
  let replaySteps: ScenarioStep[] | undefined;
  if (record["replaySteps"] !== undefined) {
    if (!Array.isArray(record["replaySteps"]) ||
      record["replaySteps"].length > CANDIDATE_REPLAY_STEPS_MAX) {
      throw new CandidateFindingError("candidate replaySteps must be bounded");
    }
    try {
      replaySteps = parseScenarioSteps(record["replaySteps"]);
    } catch {
      throw new CandidateFindingError("candidate replaySteps are invalid");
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
    replayStart,
    replayEnd,
    ...(typeof traceHashRaw === "string" ? { traceHash: traceHashRaw } : {}),
    ...(typeof stateHashRaw === "string" ? { stateHash: stateHashRaw } : {}),
    ...(typeof scenarioOverflowRaw === "boolean" ? { scenarioOverflow: scenarioOverflowRaw } : {}),
    ...(replaySteps === undefined ? {} : { replaySteps }),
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
    readonly replayStart?: number;
    readonly replayEnd?: number;
    readonly traceHash?: string;
    readonly stateHash?: string;
    readonly scenarioOverflow?: boolean;
    readonly replaySteps?: readonly ScenarioStep[];
  },
  stepCount: number,
): CandidateFinding {
  assert(stepCount >= 0 && stepCount <= SCENARIO_STEPS_MAX, "candidate step count out of range");
  assert(input.title.trim().length > 0, "candidate title must not be empty");
  const replayStart = input.replayStart ?? 0;
  const replayEnd = input.replayEnd ?? stepCount;
  assert(replayStart >= 0 && replayStart <= replayEnd && replayEnd <= stepCount,
    "candidate replay window bounded");
  const candidate: CandidateFinding = {
    id: candidateIdFor(index),
    title: input.title.trim().slice(0, MAX_TITLE_CHARS),
    severity: input.severity,
    expected: input.expected.slice(0, MAX_TEXT_CHARS),
    actual: input.actual.slice(0, MAX_TEXT_CHARS),
    oracle: input.oracle,
    stepCount,
    replayStart,
    replayEnd,
    ...(input.traceHash === undefined ? {} : { traceHash: input.traceHash.slice(0, 128) }),
    ...(input.stateHash === undefined ? {} : { stateHash: input.stateHash.slice(0, 128) }),
    ...(input.scenarioOverflow === undefined
      ? {}
      : { scenarioOverflow: input.scenarioOverflow }),
    ...(input.replaySteps === undefined ? {} : { replaySteps: input.replaySteps.slice(
      0,
      CANDIDATE_REPLAY_STEPS_MAX,
    ) }),
    ...(input.invariantId === undefined || input.invariantId.length === 0
      ? {}
      : { invariantId: input.invariantId.slice(0, 80) }),
  };
  assert(candidate.id.length > 0, "candidate id must exist");
  assert(candidate.title.length > 0, "candidate title must exist");
  return candidate;
}

export interface CandidateReplayWindow {
  readonly steps: readonly import("./scenario.ts").ScenarioStep[];
  readonly start: number;
  readonly end: number;
  readonly complete: boolean;
  readonly reason: string | null;
}

function scenarioStepsHash(steps: readonly ScenarioStep[]): string {
  assert(Array.isArray(steps), "scenario hash needs steps");
  return createHash("sha256").update(JSON.stringify(steps)).digest("hex").slice(0, 32);
}

export function candidateReplayWindow(
  candidate: CandidateFinding,
  scenario: readonly ScenarioStep[],
): CandidateReplayWindow {
  assert(candidate.stepCount >= 0 && candidate.stepCount <= SCENARIO_STEPS_MAX,
    "candidate replay window needs bounded step count");
  assert(Array.isArray(scenario) && scenario.length <= SCENARIO_STEPS_MAX,
    "candidate replay window needs bounded scenario");
  const start = candidate.replayStart ?? 0;
  const end = candidate.replayEnd ?? candidate.stepCount;
  if (candidate.scenarioOverflow === true) {
    return {
      steps: [], start, end, complete: false,
      reason: "scenario trace overflow: exact replay trace unavailable",
    };
  }
  if (candidate.replaySteps !== undefined) {
    if (candidate.replaySteps.length > CANDIDATE_REPLAY_STEPS_MAX) {
      return {
        steps: [], start, end, complete: false,
        reason: "candidate replay trace exceeds bounded window",
      };
    }
    if (candidate.traceHash !== undefined &&
      scenarioStepsHash(candidate.replaySteps) !== candidate.traceHash) {
      return {
        steps: [], start, end, complete: false,
        reason: "candidate replay trace hash mismatch",
      };
    }
    const replay = [...candidate.replaySteps];
    assert(replay.length <= CANDIDATE_REPLAY_STEPS_MAX, "candidate replay trace bounded");
    return { steps: replay, start, end: replay.length, complete: true, reason: null };
  }
  if (start < 0 || end < start || end > candidate.stepCount || end > scenario.length) {
    return {
      steps: [], start, end, complete: false,
      reason: "candidate trace incomplete: replay would not start from recorded prefix",
    };
  }
  const steps = scenario.slice(start, end);
  if (candidate.traceHash !== undefined &&
    scenarioStepsHash(scenario.slice(0, end)) !== candidate.traceHash) {
    return {
      steps: [], start, end, complete: false,
      reason: "candidate replay trace hash mismatch",
    };
  }
  assert(steps.length <= SCENARIO_STEPS_MAX, "candidate replay steps bounded");
  assert(steps.length === end - start, "candidate replay window exact");
  return { steps, start, end, complete: true, reason: null };
}
