import type {
  DirectionBudget,
  DirectionSource,
  DirectionsArtifact,
  DiscoveryArm,
  PlannedDirection,
  RiskHypothesis,
  RiskPlanDropped,
  RiskPlanResult,
  SessionEvent,
} from "@/types";

export const MAX_DISPLAY_DIRECTIONS = 12;
export const MAX_DISPLAY_HYPOTHESES = 8;
export const MAX_DISPLAY_BADGES = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOf(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function stringList(value: unknown, maxItems: number): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: string[] = [];
  for (const item of value.slice(0, maxItems)) {
    if (typeof item === "string" && item.length > 0) {
      items.push(item);
    }
  }
  return items;
}

function parseArm(value: unknown): DiscoveryArm | null {
  return value === "black-box" || value === "white-box" ? value : null;
}

function parseSource(value: unknown): DirectionSource | null {
  const allowed: readonly DirectionSource[] = [
    "code-risk",
    "black-box-lens",
    "white-box-lens",
    "claim",
    "regression",
    "deterministic",
  ];
  return typeof value === "string" && allowed.includes(value as DirectionSource)
    ? (value as DirectionSource)
    : null;
}

function parseBudget(value: unknown): DirectionBudget | null {
  if (!isRecord(value)) {
    return null;
  }
  const browserActions = value["browserActions"];
  const sourceReads = value["sourceReads"];
  const shellCalls = value["shellCalls"];
  if (
    typeof browserActions !== "number" ||
    typeof sourceReads !== "number" ||
    typeof shellCalls !== "number"
  ) {
    return null;
  }
  return {
    browserActions: Math.max(0, Math.round(browserActions)),
    sourceReads: Math.max(0, Math.round(sourceReads)),
    shellCalls: Math.max(0, Math.round(shellCalls)),
  };
}

function parseHypothesis(raw: unknown): RiskHypothesis | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = stringOf(raw, "id");
  const statement = stringOf(raw, "statement");
  const observable = stringOf(raw, "observable");
  if (id === null || statement === null || observable === null) {
    return null;
  }
  const entryPath = stringOf(raw, "entryPath");
  return { id, statement, observable, entryPath };
}

function parseHypotheses(raw: unknown): RiskHypothesis[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const hypotheses: RiskHypothesis[] = [];
  for (const item of raw.slice(0, MAX_DISPLAY_HYPOTHESES)) {
    const parsed = parseHypothesis(item);
    if (parsed !== null) {
      hypotheses.push(parsed);
    }
  }
  return hypotheses;
}

export function parsePlannedDirection(raw: unknown): PlannedDirection | null {
  if (!isRecord(raw)) {
    return null;
  }
  const id = stringOf(raw, "id");
  const label = stringOf(raw, "label");
  const brief = stringOf(raw, "brief");
  const arm = parseArm(raw["arm"]);
  const source = parseSource(raw["source"]);
  const budget = parseBudget(raw["budget"]);
  if (
    id === null ||
    label === null ||
    brief === null ||
    arm === null ||
    source === null ||
    budget === null
  ) {
    return null;
  }
  const priority = raw["priority"];
  return {
    id,
    label,
    brief,
    claimIds: stringList(raw["claimIds"], MAX_DISPLAY_BADGES) ?? [],
    regressionIds: stringList(raw["regressionIds"], MAX_DISPLAY_BADGES) ?? [],
    roleIds: stringList(raw["roleIds"], MAX_DISPLAY_BADGES) ?? [],
    arm,
    source,
    riskHypotheses: parseHypotheses(raw["riskHypotheses"]),
    entryPaths: stringList(raw["entryPaths"], MAX_DISPLAY_BADGES) ?? [],
    scope: stringList(raw["scope"], MAX_DISPLAY_BADGES) ?? [],
    suggestedChecks: stringList(raw["suggestedChecks"], MAX_DISPLAY_BADGES) ?? [],
    priority: typeof priority === "number" ? Math.max(1, Math.round(priority)) : 3,
    budget,
  };
}

function parseDirections(raw: unknown): PlannedDirection[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const directions: PlannedDirection[] = [];
  for (const item of raw.slice(0, MAX_DISPLAY_DIRECTIONS)) {
    const parsed = parsePlannedDirection(item);
    if (parsed !== null) {
      directions.push(parsed);
    }
  }
  return directions;
}

function parseDropped(raw: unknown): RiskPlanDropped[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const dropped: RiskPlanDropped[] = [];
  for (const item of raw.slice(0, MAX_DISPLAY_DIRECTIONS)) {
    if (!isRecord(item)) {
      continue;
    }
    const index = item["index"];
    const reason = stringOf(item, "reason");
    if (typeof index === "number" && reason !== null) {
      dropped.push({ index: Math.max(0, Math.round(index)), reason });
    }
  }
  return dropped;
}

function parseRiskPlan(raw: unknown): RiskPlanResult | null {
  if (!isRecord(raw) || raw["version"] !== 1) {
    return null;
  }
  const directions = parseDirections(raw["directions"]) ?? [];
  const error = raw["error"];
  return {
    ...(raw as unknown as RiskPlanResult),
    directions,
    dropped: parseDropped(raw["dropped"]),
    error: typeof error === "string" ? error : null,
  };
}

export function parseDirectionsArtifact(raw: unknown): DirectionsArtifact | null {
  if (!isRecord(raw) || raw["version"] !== 1) {
    return null;
  }
  const selected = parsePlannedDirection(raw["selectedDirection"]);
  const directions = parseDirections(raw["directions"]);
  if (selected === null || directions === null) {
    return null;
  }
  const armsRaw = Array.isArray(raw["arms"]) ? raw["arms"] : [];
  const arms = armsRaw
    .slice(0, 2)
    .map(parseArm)
    .filter((arm): arm is DiscoveryArm => arm !== null);
  const plannerError = raw["plannerError"];
  return {
    version: 1,
    arms: arms.length > 0 ? arms : [selected.arm],
    selectedDirection: selected,
    directions,
    riskPlan: parseRiskPlan(raw["riskPlan"]),
    dropped: parseDropped(raw["dropped"]),
    plannerError: typeof plannerError === "string" ? plannerError : null,
  };
}

export function sourceDisplayLabel(source: DirectionSource | string): string {
  if (source === "code-risk") return "code risk";
  if (source === "black-box-lens") return "black-box lens";
  if (source === "white-box-lens") return "white-box lens";
  if (source === "claim") return "claim";
  if (source === "regression") return "regression";
  if (source === "deterministic") return "deterministic";
  return source;
}

export function armDisplayLabel(arm: DiscoveryArm | null | undefined): string {
  return arm ?? "unassigned";
}

export function directionBudgetSummary(budget: DirectionBudget): string {
  return (
    `${budget.browserActions} browser · ${budget.sourceReads} source · ` +
    `${budget.shellCalls} shell`
  );
}

export interface DirectionUsage {
  readonly browserActions: number;
  readonly sourceReads: number;
  readonly shellCalls: number;
}

export function usageFromEvents(events: readonly SessionEvent[]): DirectionUsage {
  let browserActions = 0;
  let sourceReads = 0;
  let shellCalls = 0;
  for (const event of events) {
    if (event.type === "step") {
      browserActions += 1;
    } else if (event.type === "source") {
      sourceReads += 1;
    } else if (event.type === "shell") {
      shellCalls += 1;
    }
  }
  return { browserActions, sourceReads, shellCalls };
}
