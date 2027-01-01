import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { assert } from "../manifest.ts";
import { OracleError, parseOracle, type OracleSpec } from "./oracle.ts";
import { parseScenarioSteps, ScenarioError, type ScenarioStep } from "./scenario.ts";
import { FINDING_SEVERITIES, type FindingSeverity } from "./verdict.ts";

export class RegressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegressionError";
  }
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
}

export interface RegressionScenario extends RegressionInput {
  readonly id: string;
}

export const REGRESSIONS_MAX = 200;
export const REGRESSIONS_FILE_BYTES_MAX = 1_000_000;
const TITLE_CHARS_MAX = 200;
const TEXT_CHARS_MAX = 600;

const regressionSchema = z.object({
  title: z.string().trim().min(1),
  severity: z.enum(FINDING_SEVERITIES),
  expected: z.string(),
  actual: z.string(),
  steps: z.unknown().transform((steps) => parseScenarioSteps(steps)),
  oracle: z.unknown().transform((oracle) => parseOracle(oracle)),
  sourceSessionId: z.string().regex(/^s-[a-z0-9]{2,8}-[a-z0-9]{8,24}$/),
  lastRevision: z.string().regex(/^[A-Za-z0-9._/-]{1,100}$/).nullable().catch(null),
});

export function createRegressionScenario(input: unknown): RegressionScenario {
  let parsed: ReturnType<typeof regressionSchema.safeParse>;
  try {
    parsed = regressionSchema.safeParse(input);
  } catch (error) {
    if (error instanceof ScenarioError || error instanceof OracleError) {
      throw new RegressionError(error.message);
    }
    throw error;
  }
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new RegressionError(`regression ${issue?.path.join(".")}: ${issue?.message}`);
  }
  const { steps, oracle, ...rest } = parsed.data;
  const title = rest.title.slice(0, TITLE_CHARS_MAX);
  const digest = createHash("sha256").update(JSON.stringify({ title, steps, oracle }))
    .digest("hex").slice(0, 12);
  assert(digest.length === 12, "regression digest must be 12 characters");
  assert(title.length > 0, "regression title must not be empty");
  return {
    ...rest,
    id: `reg-${digest}`,
    title,
    expected: rest.expected.slice(0, TEXT_CHARS_MAX),
    actual: rest.actual.slice(0, TEXT_CHARS_MAX),
    steps,
    oracle,
  };
}

function parseStored(raw: unknown): RegressionScenario | null {
  assert(raw !== undefined, "stored regression must be a JSON value");
  try {
    const scenario = createRegressionScenario(raw);
    const storedId = (raw as { readonly id?: unknown }).id;
    assert(scenario.id.startsWith("reg-"), "regression id must be canonical");
    return storedId === scenario.id ? scenario : null;
  } catch (error) {
    if (error instanceof RegressionError) return null;
    throw error;
  }
}

export function regressionStorePath(root: string): string {
  assert(root.length > 0 && root.length <= 10_000, "regression root must be bounded");
  const path = join(root, ".replay", ".state", "verify", "regressions.json");
  assert(path.length > root.length, "regression store must stay under the root");
  return path;
}

function readStore(file: string): readonly unknown[] {
  assert(file.length > 0, "regression store path must not be empty");
  if (!existsSync(file) || statSync(file).size > REGRESSIONS_FILE_BYTES_MAX) return [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown> | null;
    const scenarios = raw?.["version"] === 1 ? raw["scenarios"] : null;
    assert(raw !== undefined, "parsed JSON is never undefined");
    return Array.isArray(scenarios) ? scenarios.slice(0, REGRESSIONS_MAX) : [];
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

export function loadRegressions(root: string): RegressionScenario[] {
  const byId = new Map<string, RegressionScenario>();
  for (const raw of readStore(regressionStorePath(root))) {
    const scenario = parseStored(raw);
    if (scenario !== null && !byId.has(scenario.id)) byId.set(scenario.id, scenario);
  }
  assert(byId.size <= REGRESSIONS_MAX, "loaded regressions must stay bounded");
  return [...byId.values()];
}

export function saveRegressions(root: string, scenarios: readonly RegressionScenario[]): void {
  const unique = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  let room = REGRESSIONS_FILE_BYTES_MAX - 100;
  const newestFirst = [...unique.values()].toReversed().slice(0, REGRESSIONS_MAX);
  const kept = newestFirst.filter((scenario) => {
    const size = Buffer.byteLength(JSON.stringify(scenario), "utf8") + 2;
    if (size > room) return false;
    room -= size;
    return true;
  }).toReversed();
  const text = `${JSON.stringify({ version: 1, scenarios: kept })}\n`;
  assert(Buffer.byteLength(text) <= REGRESSIONS_FILE_BYTES_MAX, "saved regressions must fit");
  const file = regressionStorePath(root);
  mkdirSync(dirname(file), { recursive: true });
  const partial = `${file}.tmp`;
  writeFileSync(partial, text, { mode: 0o600 });
  renameSync(partial, file);
  assert(existsSync(file), "regression store must exist after save");
  assert(kept.length <= REGRESSIONS_MAX, "saved regressions must stay bounded");
}

export function upsertRegressions(
  root: string,
  incoming: readonly RegressionScenario[],
): RegressionScenario[] {
  assert(incoming.length <= REGRESSIONS_MAX, "regression batch must stay bounded");
  const ids = new Set(incoming.map((scenario) => scenario.id));
  const kept = loadRegressions(root).filter((scenario) => !ids.has(scenario.id));
  const merged = [...kept, ...incoming].slice(-REGRESSIONS_MAX);
  saveRegressions(root, merged);
  assert(merged.length <= REGRESSIONS_MAX, "merged regressions must stay bounded");
  return merged;
}
