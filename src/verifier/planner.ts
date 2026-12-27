import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert } from "../manifest.ts";
import type { VerificationKind } from "../server/types.ts";
import type { VerificationClaim, VerificationProfile } from "./profile.ts";
import {
  REGRESSION_SELECTED_MAX,
  type RegressionScenario,
} from "./regressions.ts";

export interface PlanInput {
  readonly profile: VerificationProfile | null;
  readonly kind: VerificationKind;
  readonly revision: string | null;
  readonly base: string | null;
  readonly targetMode: string | null;
  readonly freshTargets: boolean;
  readonly changedFiles: readonly string[];
  readonly manifestGaps?: readonly string[];
  readonly regressionScenarios?: readonly RegressionScenario[];
  readonly maxParallel?: number;
  readonly requestedDirections?: number | null;
}

export interface PlannedDirection {
  readonly id: string;
  readonly label: string;
  readonly brief: string;
  readonly claimIds: readonly string[];
  readonly regressionIds: readonly string[];
  readonly roleIds: readonly string[];
}

export interface VerificationPlan {
  readonly version: 1;
  readonly kind: VerificationKind;
  readonly revision: string | null;
  readonly base: string | null;
  readonly targetMode: string | null;
  readonly freshTargets: boolean;
  readonly changedFiles: readonly string[];
  readonly requiredClaimIds: readonly string[];
  readonly optionalClaimIds: readonly string[];
  readonly selectedClaimIds: readonly string[];
  readonly impactedClaims: readonly string[];
  readonly availableRegressionIds: readonly string[];
  readonly selectedRegressionIds: readonly string[];
  readonly impactedRegressions: readonly string[];
  readonly flows: readonly string[];
  readonly gaps: readonly string[];
  readonly shellServices: readonly string[];
  readonly roles: readonly VerificationProfile["roles"][number][];
  readonly selectionReason: string;
  readonly maxParallel: number;
  readonly directions: readonly PlannedDirection[];
  readonly directionStrategy: string;
}

export const MAX_PLANNED_DIRECTIONS = 8;
const EXPLORATION_LENSES = [
  {
    label: "Primary flows",
    brief:
      "Start from the entry state and follow the main end-to-end journey and primary controls.",
  },
  {
    label: "Edge cases",
    brief:
      "Probe empty inputs, invalid values, boundary conditions, error messages and recovery.",
  },
  {
    label: "Navigation and stubs",
    brief:
      "Explore menus, secondary pages, modals, deep links, back navigation and visible stubs.",
  },
  {
    label: "State and reliability",
    brief:
      "Cover reloads, repeated actions, persistence, back/forward navigation and responsiveness.",
  },
  {
    label: "Auth and roles",
    brief:
      "Exercise login/logout, role boundaries, permissions, session expiry and protected routes.",
  },
  {
    label: "Data and persistence",
    brief:
      "Verify create/update/delete flows, list/detail consistency, reload persistence and sorting.",
  },
  {
    label: "Errors and recovery",
    brief:
      "Trigger validation, upstream failures, empty states, retries and user-visible recovery.",
  },
  {
    label: "Integration contracts",
    brief:
      "Check API/UI shell parity, mode differences, cross-service flows and observable contracts.",
  },
] as const;

const COMMON_TOKENS = new Set([
  "src",
  "app",
  "lib",
  "test",
  "tests",
  "spec",
  "specs",
  "index",
  "main",
  "ts",
  "tsx",
  "js",
  "jsx",
  "py",
  "go",
  "rs",
  "md",
  "json",
  "yaml",
  "yml",
  "css",
  "html",
  "view",
  "views",
  "server",
  "client",
  "components",
  "utils",
]);
const TOKEN_PATTERN = /[a-z][a-z0-9]{2,}/g;
const SMOKE_PATTERN = /(smoke|health|startup|boot|login|home)/i;
const MAX_GAPS = 100;
const MAX_GAP_CHARS = 500;
const MAX_PLAN_FILE_CHARS = 200_000;

function fileTokens(path: string): string[] {
  assert(path.length > 0, "changed file path must not be empty");
  const tokens: string[] = [];
  for (const match of path.toLowerCase().matchAll(TOKEN_PATTERN)) {
    const token = match[0];
    if (!COMMON_TOKENS.has(token) && !tokens.includes(token)) {
      tokens.push(token);
    }
    if (tokens.length >= 16) {
      break;
    }
  }
  return tokens;
}

function claimText(claim: VerificationClaim): string {
  const payload = {
    id: claim.id,
    title: claim.title,
    steps: claim.steps,
    oracle: claim.oracle,
  };
  const text = JSON.stringify(payload).toLowerCase();
  assert(text.length <= 20_000, "claim search text must stay bounded");
  return text;
}

function tokensForFiles(changedFiles: readonly string[]): string[] {
  assert(changedFiles.length <= 30, "changed file list must stay bounded");
  const tokens: string[] = [];
  for (const file of changedFiles) {
    for (const token of fileTokens(file)) {
      if (!tokens.includes(token)) {
        tokens.push(token);
      }
    }
  }
  return tokens;
}

function matchesTokens(haystack: string, tokens: readonly string[]): boolean {
  return tokens.some((token) => {
    const singular = token.endsWith("s") ? token.slice(0, -1) : token;
    return haystack.includes(token) || (singular.length >= 3 && haystack.includes(singular));
  });
}

function impactedClaimIds(
  claims: readonly VerificationClaim[],
  changedFiles: readonly string[],
): string[] {
  const tokens = tokensForFiles(changedFiles);
  const impacted: string[] = [];
  for (const claim of claims) {
    if (tokens.length === 0) {
      break;
    }
    if (matchesTokens(claimText(claim), tokens)) {
      impacted.push(claim.id);
    }
  }
  assert(impacted.length <= claims.length, "impacted claims cannot exceed claims");
  return impacted;
}

function regressionText(scenario: RegressionScenario): string {
  const text = JSON.stringify({
    id: scenario.id,
    title: scenario.title,
    expected: scenario.expected,
    actual: scenario.actual,
    steps: scenario.steps,
    oracle: scenario.oracle,
  }).toLowerCase();
  assert(text.length <= 20_000, "regression search text must stay bounded");
  return text;
}

function impactedRegressionIds(
  scenarios: readonly RegressionScenario[],
  changedFiles: readonly string[],
): string[] {
  const tokens = tokensForFiles(changedFiles);
  if (tokens.length === 0) {
    return [];
  }
  const impacted: string[] = [];
  for (const scenario of scenarios) {
    if (matchesTokens(regressionText(scenario), tokens)) {
      impacted.push(scenario.id);
    }
  }
  return impacted;
}

function selectRegressions(
  scenarios: readonly RegressionScenario[],
  input: PlanInput,
  impacted: readonly string[],
  tokens: readonly string[],
): string[] {
  const all = scenarios.map((scenario) => scenario.id);
  if (scenarios.length === 0) {
    return [];
  }
  if (input.kind !== "commit" && input.kind !== "pr") {
    return all.slice(-REGRESSION_SELECTED_MAX);
  }
  if (input.changedFiles.length === 0 || tokens.length === 0) {
    return all.slice(-REGRESSION_SELECTED_MAX);
  }
  return impacted.slice(0, REGRESSION_SELECTED_MAX);
}

function dedupeBounded(items: readonly string[], max: number, maxChars: number): string[] {
  assert(max > 0 && maxChars > 0, "dedupe bounds must be positive");
  const output: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > maxChars || output.includes(trimmed)) {
      continue;
    }
    output.push(trimmed);
    if (output.length >= max) {
      break;
    }
  }
  return output;
}

function selectClaims(
  profile: VerificationProfile | null,
  input: PlanInput,
  impacted: readonly string[],
): { readonly ids: string[]; readonly reason: string } {
  const claims = profile?.claims ?? [];
  const allIds = claims.map((claim) => claim.id);
  if (input.kind !== "commit" && input.kind !== "pr") {
    return { ids: allIds, reason: "bootstrap/explore evaluates every declared claim" };
  }
  if (input.changedFiles.length === 0) {
    return { ids: allIds, reason: "no changed files detected; full-smoke fallback" };
  }
  const selected = new Set(impacted);
  for (const claim of claims) {
    if (claim.required && SMOKE_PATTERN.test(`${claim.id} ${claim.title}`)) {
      selected.add(claim.id);
    }
  }
  const requiredIds = claims.filter((claim) => claim.required).map((claim) => claim.id);
  const requiredSelected = requiredIds.filter((id) => selected.has(id));
  if (requiredSelected.length === 0 && requiredIds.length > 0) {
    return {
      ids: requiredIds,
      reason: "no required claim impacted; safe full-smoke fallback",
    };
  }
  if (selected.size === 0) {
    return { ids: allIds, reason: "no impacted claims; evaluate full plan" };
  }
  return {
    ids: allIds.filter((id) => selected.has(id)),
    reason: `impact map matched ${impacted.length} claim(s) plus required smoke claims`,
  };
}

function resolveDirectionCapacity(input: PlanInput): {
  readonly maxParallel: number;
  readonly requestedDirections: number | null;
} {
  const maxParallel = input.maxParallel ?? MAX_PLANNED_DIRECTIONS;
  assert(
    Number.isInteger(maxParallel) && maxParallel >= 1 &&
      maxParallel <= MAX_PLANNED_DIRECTIONS,
    `maxParallel must be in [1, ${MAX_PLANNED_DIRECTIONS}]`,
  );
  const requested = input.requestedDirections ?? null;
  if (requested !== null) {
    assert(
      Number.isInteger(requested) && requested >= 1 && requested <= MAX_PLANNED_DIRECTIONS,
      `requestedDirections must be in [1, ${MAX_PLANNED_DIRECTIONS}]`,
    );
  }
  return { maxParallel, requestedDirections: requested };
}

function partitionIds(ids: readonly string[], count: number): string[][] {
  assert(count >= 1 && count <= MAX_PLANNED_DIRECTIONS, "direction partition count bounded");
  const buckets: string[][] = Array.from({ length: count }, () => []);
  for (let index = 0; index < ids.length; index += 1) {
    const bucket = buckets[index % count];
    assert(bucket !== undefined, "partition bucket must exist");
    bucket.push(ids[index] as string);
  }
  assert(buckets.length === count, "partition must produce requested bucket count");
  return buckets;
}

function roleIdsForClaims(
  profile: VerificationProfile | null,
  claimIds: readonly string[],
): string[] {
  const roles: string[] = [];
  for (const claimId of claimIds) {
    const claim = profile?.claims.find((item) => item.id === claimId);
    if (claim !== undefined && claim.role !== null && !roles.includes(claim.role)) {
      roles.push(claim.role);
    }
  }
  assert(roles.length <= claimIds.length, "direction roles cannot exceed assigned claims");
  return roles;
}

function buildDirections(
  profile: VerificationProfile | null,
  selectedClaimIds: readonly string[],
  selectedRegressionIds: readonly string[],
  input: PlanInput,
): {
  readonly directions: PlannedDirection[];
  readonly maxParallel: number;
  readonly strategy: string;
} {
  const capacity = resolveDirectionCapacity(input);
  const workCount = selectedClaimIds.length + selectedRegressionIds.length;
  const count = capacity.requestedDirections !== null
    ? capacity.requestedDirections
    : workCount > 0
      ? Math.min(capacity.maxParallel, workCount)
      : Math.max(1, Math.min(capacity.maxParallel, EXPLORATION_LENSES.length));
  const claimBuckets = partitionIds(selectedClaimIds, count);
  const regressionBuckets = partitionIds(selectedRegressionIds, count);
  const directions: PlannedDirection[] = [];
  for (let index = 0; index < count; index += 1) {
    const lens = EXPLORATION_LENSES[index % EXPLORATION_LENSES.length];
    assert(lens !== undefined, "planner lens must exist");
    const claimIds = claimBuckets[index] ?? [];
    const direction: PlannedDirection = {
      id: `dir-${String(index + 1).padStart(2, "0")}`,
      label: lens.label,
      brief: lens.brief,
      claimIds: [...claimIds],
      regressionIds: [...(regressionBuckets[index] ?? [])],
      roleIds: roleIdsForClaims(profile, claimIds),
    };
    directions.push(direction);
  }
  const strategy = capacity.requestedDirections !== null
    ? `explicit ${count} direction(s), maxParallel ${capacity.maxParallel}`
    : `planner partitioned ${selectedClaimIds.length} claim(s) and ` +
      `${selectedRegressionIds.length} regression(s) into ${count} direction(s), ` +
      `maxParallel ${capacity.maxParallel}`;
  assert(directions.length === count, "direction count must match planner decision");
  assert(strategy.length <= 500, "direction strategy must stay bounded");
  return { directions, maxParallel: capacity.maxParallel, strategy };
}

export function buildVerificationPlan(input: PlanInput): VerificationPlan {
  assert(input.changedFiles.length <= 30, "plan changed files must stay bounded");
  const claims = input.profile?.claims ?? [];
  const regressions = input.regressionScenarios ?? [];
  const requiredClaimIds = claims.filter((claim) => claim.required).map((claim) => claim.id);
  const optionalClaimIds = claims.filter((claim) => !claim.required).map((claim) => claim.id);
  const impactedClaims = impactedClaimIds(claims, input.changedFiles);
  const selected = selectClaims(input.profile, input, impactedClaims);
  const tokens = tokensForFiles(input.changedFiles);
  const impactedRegressions = impactedRegressionIds(regressions, input.changedFiles);
  const selectedRegressionIds = selectRegressions(
    regressions,
    input,
    impactedRegressions,
    tokens,
  );
  const gaps = dedupeBounded(
    [...(input.profile?.gaps ?? []), ...(input.manifestGaps ?? [])],
    MAX_GAPS,
    MAX_GAP_CHARS,
  );
  const regressionNote = selectedRegressionIds.length > 0
    ? `; ${selectedRegressionIds.length} regression scenario(s) selected`
    : "";
  const directionPlan = buildDirections(
    input.profile,
    selected.ids,
    selectedRegressionIds,
    input,
  );
  const plan: VerificationPlan = {
    version: 1,
    kind: input.kind,
    revision: input.revision,
    base: input.base,
    targetMode: input.targetMode,
    freshTargets: input.freshTargets,
    changedFiles: dedupeBounded(input.changedFiles, 30, 400),
    requiredClaimIds,
    optionalClaimIds,
    selectedClaimIds: selected.ids,
    impactedClaims,
    availableRegressionIds: regressions.map((scenario) => scenario.id),
    selectedRegressionIds,
    impactedRegressions,
    flows: dedupeBounded(input.profile?.flows ?? [], 200, MAX_GAP_CHARS),
    gaps,
    shellServices: [...(input.profile?.shell.allowedServices ?? [])],
    roles: [...(input.profile?.roles ?? [])],
    selectionReason: `${selected.reason}${regressionNote}`,
    maxParallel: directionPlan.maxParallel,
    directions: directionPlan.directions,
    directionStrategy: directionPlan.strategy,
  };
  assert(plan.version === 1, "plan version must be 1");
  assert(plan.selectedClaimIds.length <= 200, "selected claims must stay bounded");
  assert(plan.selectedRegressionIds.length <= REGRESSION_SELECTED_MAX, "selected regressions");
  assert(plan.selectionReason.length > 0, "plan must explain claim selection");
  assert(plan.directions.length >= 1, "plan must have at least one direction");
  assert(
    plan.directions.length <= MAX_PLANNED_DIRECTIONS,
    "plan directions must stay bounded",
  );
  assert(
    plan.directions.every((direction) => direction.claimIds.length <= 200),
    "direction claims must stay bounded",
  );
  return plan;
}

export function serializePlan(plan: VerificationPlan): string {
  assert(plan.version === 1, "plan version must be 1");
  const text = `${JSON.stringify(plan, null, 2)}\n`;
  assert(text.length <= MAX_PLAN_FILE_CHARS, "plan artifact must stay bounded");
  assert(text.endsWith("\n"), "plan artifact must end with newline");
  return text;
}

export function writeVerificationPlan(
  artifactsDir: string,
  plan: VerificationPlan,
): string {
  assert(artifactsDir.length > 0, "plan write needs an artifacts dir");
  const file = join(artifactsDir, "plan.json");
  const text = serializePlan(plan);
  writeFileSync(file, text);
  assert(text.length > 0, "written plan must not be empty");
  return "plan.json";
}
