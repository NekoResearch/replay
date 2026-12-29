import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assert } from "../manifest.ts";
import type { FindingSeverity, SessionVerdict } from "../server/types.ts";
import { FINDING_SEVERITIES, MAX_CANDIDATE_FINDINGS } from "./findings.ts";
import { OracleError, parseOracle, type OracleSpec } from "./oracle.ts";
import {
  SCENARIO_STEPS_MAX,
  ScenarioError,
  parseScenarioSteps,
  type ScenarioStep,
} from "./scenario.ts";

export class RegressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegressionError";
  }
}

export interface RegressionScenario {
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly expected: string;
  readonly actual: string;
  readonly steps: readonly ScenarioStep[];
  readonly oracle: OracleSpec;
  readonly sourceSessionId: string;
  readonly lastRevision: string | null;
  readonly verdictAtCapture: SessionVerdict;
  readonly deterministic: boolean;
  readonly invariantId: string | null;
  readonly oracleSignature: string | null;
  readonly profileId: string | null;
  readonly profileRevision: string | null;
  readonly profileHash: string | null;
}

export interface RegressionStore {
  readonly version: 1;
  readonly scenarios: readonly RegressionScenario[];
}

export interface RegressionInput {
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly expected: string;
  readonly actual: string;
  readonly steps: readonly ScenarioStep[];
  readonly oracle: OracleSpec;
  readonly sourceSessionId: string;
  readonly lastRevision: string | null;
  readonly verdictAtCapture?: SessionVerdict;
  readonly invariantId?: string | null;
  readonly oracleSignature?: string | null;
  readonly profileId?: string | null;
  readonly profileRevision?: string | null;
  readonly profileHash?: string | null;
}

export const REGRESSIONS_MAX = 200;
export const REGRESSIONS_FILE_BYTES_MAX = 1_000_000;
export const REGRESSION_SELECTED_MAX = 12;
const REGRESSION_ID_PATTERN = /^reg-[0-9a-f]{12}$/;
const SESSION_ID_PATTERN = /^s-[a-z0-9]{2,8}-[a-z0-9]{8,24}$/;
const MAX_TITLE_CHARS = 200;
const MAX_TEXT_CHARS = 600;
const REVISION_PATTERN = /^[A-Za-z0-9._/-]{1,100}$/;
const VERDICTS: readonly SessionVerdict[] = [
  "passed",
  "failed",
  "blocked",
  "inconclusive",
  "unknown",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function regressionId(
  title: string,
  steps: readonly ScenarioStep[],
  oracle: OracleSpec,
): string {
  const payload = JSON.stringify({ title, steps, oracle });
  const digest = createHash("sha256").update(payload).digest("hex").slice(0, 12);
  const id = `reg-${digest}`;
  assert(REGRESSION_ID_PATTERN.test(id), "regression id must be canonical");
  return id;
}

function boundedOptionalText(value: string | null | undefined, limit: number): string | null {
  assert(limit >= 1 && limit <= 1_000, "optional text limit bounded");
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, limit);
}

export function createRegressionScenario(input: RegressionInput): RegressionScenario {
  const title = input.title.trim().slice(0, MAX_TITLE_CHARS);
  if (title.length === 0) {
    throw new RegressionError("regression title must not be empty");
  }
  if (!FINDING_SEVERITIES.includes(input.severity)) {
    throw new RegressionError("regression severity must be valid");
  }
  if (input.steps.length > SCENARIO_STEPS_MAX) {
    throw new RegressionError("regression steps must stay bounded");
  }
  if (!SESSION_ID_PATTERN.test(input.sourceSessionId)) {
    throw new RegressionError("regression source session id must be valid");
  }
  const expected = input.expected.slice(0, MAX_TEXT_CHARS);
  const actual = input.actual.slice(0, MAX_TEXT_CHARS);
  const oracle = parseOracle(input.oracle);
  const parsedSteps = parseScenarioSteps(input.steps);
  const lastRevision = input.lastRevision !== null && REVISION_PATTERN.test(input.lastRevision)
    ? input.lastRevision
    : null;
  const scenario: RegressionScenario = {
    id: regressionId(title, parsedSteps, oracle),
    title,
    severity: input.severity,
    expected,
    actual,
    steps: parsedSteps,
    oracle,
    sourceSessionId: input.sourceSessionId,
    lastRevision,
    verdictAtCapture: input.verdictAtCapture ?? "failed",
    deterministic: true,
    invariantId: boundedOptionalText(input.invariantId, 80),
    oracleSignature: boundedOptionalText(input.oracleSignature, 600),
    profileId: boundedOptionalText(input.profileId, 64),
    profileRevision: boundedOptionalText(input.profileRevision, 64),
    profileHash: boundedOptionalText(input.profileHash, 64),
  };
  assert(scenario.id.length === 16, "regression id must be 16 characters");
  assert(scenario.steps.length <= SCENARIO_STEPS_MAX, "regression steps bounded");
  return scenario;
}

function parseRegressionScenario(raw: unknown): RegressionScenario | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = raw["id"];
  const title = raw["title"];
  const severity = raw["severity"];
  const expected = raw["expected"];
  const actual = raw["actual"];
  const sourceSessionId = raw["sourceSessionId"];
  const lastRevision = raw["lastRevision"];
  const verdict = raw["verdictAtCapture"];
  const deterministic = raw["deterministic"] === undefined ? true : raw["deterministic"];
  const invariantId = raw["invariantId"] ?? null;
  const oracleSignature = raw["oracleSignature"] ?? null;
  const profileId = raw["profileId"] ?? null;
  const profileRevision = raw["profileRevision"] ?? null;
  const profileHash = raw["profileHash"] ?? null;
  const optionalValid = [invariantId, oracleSignature, profileId, profileRevision, profileHash]
    .every((value, index) => value === null ||
      (typeof value === "string" && value.length <= [80, 600, 64, 64, 64][index]!));
  if (
    typeof id !== "string" || !REGRESSION_ID_PATTERN.test(id) ||
    typeof title !== "string" || title.trim().length === 0 || title.length > MAX_TITLE_CHARS ||
    typeof severity !== "string" || !FINDING_SEVERITIES.includes(severity as FindingSeverity) ||
    typeof expected !== "string" || expected.length > MAX_TEXT_CHARS ||
    typeof actual !== "string" || actual.length > MAX_TEXT_CHARS ||
    typeof sourceSessionId !== "string" || !SESSION_ID_PATTERN.test(sourceSessionId) ||
    (lastRevision !== null &&
      (typeof lastRevision !== "string" || !REVISION_PATTERN.test(lastRevision))) ||
    typeof verdict !== "string" || !VERDICTS.includes(verdict as SessionVerdict) ||
    typeof deterministic !== "boolean" || !optionalValid
  ) {
    return null;
  }
  let steps: ScenarioStep[];
  let oracle: OracleSpec;
  try {
    steps = parseScenarioSteps(raw["steps"]);
    oracle = parseOracle(raw["oracle"]);
  } catch (error) {
    if (error instanceof ScenarioError || error instanceof OracleError) {
      return null;
    }
    throw error;
  }
  if (regressionId(title, steps, oracle) !== id) {
    return null;
  }
  return {
    id,
    title,
    severity: severity as FindingSeverity,
    expected,
    actual,
    steps,
    oracle,
    sourceSessionId,
    lastRevision,
    verdictAtCapture: verdict as SessionVerdict,
    deterministic,
    invariantId: invariantId as string | null,
    oracleSignature: oracleSignature as string | null,
    profileId: profileId as string | null,
    profileRevision: profileRevision as string | null,
    profileHash: profileHash as string | null,
  };
}

export function regressionStorePath(root: string): string {
  assert(root.length > 0, "regression store root must not be empty");
  return join(root, ".replay", ".state", "verify", "regressions.json");
}

export function loadRegressions(root: string): RegressionScenario[] {
  assert(root.length > 0, "regression load root must not be empty");
  const file = regressionStorePath(root);
  if (!existsSync(file)) {
    return [];
  }
  const size = statSync(file).size;
  if (size > REGRESSIONS_FILE_BYTES_MAX) {
    return [];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  if (!isRecord(raw) || raw["version"] !== 1 || !Array.isArray(raw["scenarios"])) {
    return [];
  }
  if (raw["scenarios"].length > REGRESSIONS_MAX) {
    return [];
  }
  const scenarios: RegressionScenario[] = [];
  const ids = new Set<string>();
  for (const item of raw["scenarios"]) {
    const scenario = parseRegressionScenario(item);
    if (scenario === null || ids.has(scenario.id)) {
      continue;
    }
    ids.add(scenario.id);
    scenarios.push(scenario);
  }
  assert(scenarios.length <= REGRESSIONS_MAX, "loaded regressions must stay bounded");
  return scenarios;
}

export function saveRegressions(root: string, scenarios: readonly RegressionScenario[]): void {
  assert(root.length > 0, "regression save root must not be empty");
  const unique = new Map<string, RegressionScenario>();
  for (const scenario of scenarios) {
    if (unique.size >= REGRESSIONS_MAX && !unique.has(scenario.id)) {
      break;
    }
    unique.set(scenario.id, scenario);
  }
  const store: RegressionStore = { version: 1, scenarios: [...unique.values()] };
  const text = `${JSON.stringify(store, null, 2)}\n`;
  assert(Buffer.byteLength(text, "utf8") <= REGRESSIONS_FILE_BYTES_MAX, "regression store bounded");
  const file = regressionStorePath(root);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
  assert(existsSync(file), "regression store must exist after save");
  assert(unique.size <= REGRESSIONS_MAX, "saved regressions must stay bounded");
}

export function upsertRegressions(
  root: string,
  incoming: readonly RegressionScenario[],
): RegressionScenario[] {
  assert(root.length > 0, "regression upsert root must not be empty");
  assert(incoming.length <= MAX_CANDIDATE_FINDINGS, "regression upsert batch must stay bounded");
  const existing = loadRegressions(root);
  const byId = new Map(existing.map((scenario) => [scenario.id, scenario]));
  for (const scenario of incoming) {
    byId.set(scenario.id, scenario);
  }
  const merged = [...byId.values()].slice(-REGRESSIONS_MAX);
  saveRegressions(root, merged);
  return merged;
}
