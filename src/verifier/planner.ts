import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert } from "../manifest.ts";
import { BROWSER_ACTIONS_MAX } from "../core/limits.ts";
import type { DiscoveryArm } from "../core/arms.ts";
import {
  MAX_PLANNED_DIRECTIONS,
  defaultDirectionBudget,
  type PlannedDirection,
  type RiskHypothesis,
} from "../core/directions.ts";
import type { VerificationKind } from "../core/verification.ts";
import type { Invariant, InvariantKind } from "../core/invariants/invariant.ts";
import type { ProbeTask } from "../core/invariants/probe.ts";
import { invariantVisibleToArm } from "../core/invariants/policy.ts";
import { BUILTIN_TEMPLATES } from "../core/invariants/templates.ts";
import type { DiscoveryOracleTemplate } from "../core/discovery.ts";
import type { VerificationClaim, VerificationProfile } from "./profile.ts";
import { REGRESSION_SELECTED_MAX, type RegressionScenario } from "./regressions.ts";
export { MAX_PLANNED_DIRECTIONS, type PlannedDirection } from "../core/directions.ts";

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
  readonly arms?: readonly DiscoveryArm[];
  readonly riskDirections?: readonly PlannedDirection[];
  readonly probes?: readonly ProbeTask[];
  readonly invariants?: readonly Invariant[];
  readonly maxSteps?: number;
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
  readonly arms: readonly DiscoveryArm[];
}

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
  assert(Array.isArray(tokens), "token match input must be an array");
  assert(haystack.length <= 20_000, "token match haystack must be bounded");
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
  assert(Array.isArray(scenarios), "impacted regressions need scenario list");
  assert(changedFiles.length <= 30, "impacted regressions need bounded changed files");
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
  assert(Array.isArray(scenarios) && Array.isArray(impacted), "regression selection input valid");
  assert(tokens.length <= 78, "regression token list must be bounded");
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
  assert(Array.isArray(impacted), "claim selection input must be an array");
  assert(input.changedFiles.length <= 30, "claim selection changed files bounded");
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

const LEGACY_BY_TEMPLATE = new Map(
  BUILTIN_TEMPLATES.map((template) => [template.id, template.legacyOracleTemplate]),
);
const PROBE_LENS_BY_KIND: Readonly<Record<InvariantKind, number>> = {
  universal_runtime: 0,
  contract: 0,
  schema: 7,
  field: 1,
  collection: 5,
  operation: 0,
  transition: 3,
  temporal: 6,
  metamorphic: 5,
  differential: 7,
  role_security: 4,
  visual_layout: 3,
  inferred_observed: 3,
};

interface LensProbeBundle {
  readonly lensIndex: number;
  readonly tasks: ProbeTask[];
  score: number;
}

function probeLensIndex(task: ProbeTask): number {
  assert(task.kind in PROBE_LENS_BY_KIND, "probe kind must map to an exploration lens");
  const lens = PROBE_LENS_BY_KIND[task.kind];
  assert(lens !== undefined && lens >= 0 && lens < EXPLORATION_LENSES.length, "probe lens index");
  return lens;
}

function visibleProbeTasks(
  probes: readonly ProbeTask[],
  invariants: readonly Invariant[],
  arm: DiscoveryArm,
): ProbeTask[] {
  assert(probes.length <= 128, "planner probes must stay bounded");
  const byId = new Map(invariants.map((invariant) => [invariant.id, invariant]));
  const visible = probes.filter((task) => {
    const invariant = byId.get(task.invariantId);
    return invariant === undefined || invariantVisibleToArm(invariant, arm);
  });
  assert(visible.length <= probes.length, "visible probes cannot exceed input");
  return visible;
}

function lensProbeBundles(
  probes: readonly ProbeTask[],
  invariants: readonly Invariant[],
  arm: DiscoveryArm,
): LensProbeBundle[] {
  const bundles: LensProbeBundle[] = Array.from(
    { length: EXPLORATION_LENSES.length },
    (_, lensIndex) => ({ lensIndex, tasks: [], score: 0 }),
  );
  for (const task of visibleProbeTasks(probes, invariants, arm)) {
    const bundle = bundles[probeLensIndex(task)];
    assert(bundle !== undefined, "probe lens bundle must exist");
    bundle.tasks.push(task);
    bundle.score += task.priority;
  }
  assert(bundles.length === EXPLORATION_LENSES.length, "all lens bundles must exist");
  return bundles;
}

function isSourceProvenance(invariant: Invariant | undefined): boolean {
  assert(invariant === undefined || invariant.id.length > 0, "source provenance input valid");
  return invariant !== undefined &&
    (invariant.provenance === "source" || invariant.provenance === "diff" ||
      invariant.provenance === "database");
}

function lensSourceScore(
  bundle: LensProbeBundle,
  byId: ReadonlyMap<string, Invariant>,
): number {
  assert(bundle.lensIndex >= 0, "lens bundle needs index");
  let score = 0;
  for (const task of bundle.tasks.slice(0, 128)) {
    if (isSourceProvenance(byId.get(task.invariantId))) score += task.priority;
  }
  assert(score >= 0, "source lens score must be non-negative");
  return score;
}

function orderedLensIndices(
  bundles: readonly LensProbeBundle[],
  arm: DiscoveryArm = "black-box",
  invariants: readonly Invariant[] = [],
): number[] {
  assert(bundles.length === EXPLORATION_LENSES.length, "lens order needs all bundles");
  if (arm !== "white-box") {
    return [...bundles].sort((left, right) =>
      right.score - left.score || left.lensIndex - right.lensIndex
    ).map((bundle) => bundle.lensIndex);
  }
  const byId = new Map(invariants.map((invariant) => [invariant.id, invariant]));
  return [...bundles].sort((left, right) =>
    lensSourceScore(right, byId) - lensSourceScore(left, byId) ||
    right.score - left.score || left.lensIndex - right.lensIndex
  ).map((bundle) => bundle.lensIndex);
}

function suggestedChecksFor(
  tasks: readonly ProbeTask[],
  invariants: readonly Invariant[],
): DiscoveryOracleTemplate[] {
  const byId = new Map(invariants.map((invariant) => [invariant.id, invariant]));
  const checks: DiscoveryOracleTemplate[] = [];
  for (const task of tasks) {
    const invariant = byId.get(task.invariantId);
    if (invariant === undefined) continue;
    const legacy = LEGACY_BY_TEMPLATE.get(invariant.templateId);
    if (legacy !== undefined && !checks.includes(legacy)) checks.push(legacy);
    if (checks.length >= 6) break;
  }
  assert(checks.length <= 6, "direction suggested checks must stay bounded");
  return checks;
}

function probeEnrichment(
  lensIndex: number,
  bundles: readonly LensProbeBundle[],
  invariants: readonly Invariant[],
  arm: DiscoveryArm,
): {
  readonly probeTaskIds: readonly string[];
  readonly invariantIds: readonly string[];
  readonly suggestedChecks: readonly DiscoveryOracleTemplate[];
  readonly averagePriority: number | null;
} {
  const bundle = bundles[lensIndex];
  assert(bundle !== undefined, "probe enrichment lens must exist");
  const ranked = [...bundle.tasks].sort((left, right) =>
    right.priority - left.priority || left.id.localeCompare(right.id)
  );
  const visible = ranked.slice(0, 6).filter((task) =>
    visibleProbeTasks([task], invariants, arm).length === 1
  );
  const averagePriority = visible.length === 0
    ? null
    : Math.round((visible.reduce((sum, task) => sum + task.priority, 0) / visible.length) * 100) /
      100;
  return {
    probeTaskIds: visible.map((task) => task.id),
    invariantIds: visible.map((task) => task.invariantId),
    suggestedChecks: suggestedChecksFor(visible, invariants),
    averagePriority,
  };
}

function enrichRiskDirections(
  riskDirections: readonly PlannedDirection[],
  probes: readonly ProbeTask[],
  invariants: readonly Invariant[],
  arm: DiscoveryArm,
): PlannedDirection[] {
  assert(Array.isArray(riskDirections), "risk directions must be an array");
  assert(probes.length <= 128 && invariants.length <= 256, "risk enrichment input bounded");
  if (probes.length === 0) return [...riskDirections];
  const byId = new Map(invariants.map((invariant) => [invariant.id, invariant]));
  const visible = visibleProbeTasks(probes, invariants, arm);
  return riskDirections.map((direction) => {
    const matching = visible.filter((task) => {
      const invariant = byId.get(task.invariantId);
      if (invariant === undefined) return false;
      const legacy = LEGACY_BY_TEMPLATE.get(invariant.templateId);
      return legacy !== undefined && direction.suggestedChecks.includes(legacy);
    }).sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id))
      .slice(0, 6);
    if (matching.length === 0) return direction;
    return {
      ...direction,
      probeTaskIds: matching.map((task) => task.id),
      invariantIds: matching.map((task) => task.invariantId),
    };
  });
}

function lensDirection(
  index: number,
  arm: DiscoveryArm,
  source: "black-box-lens" | "white-box-lens",
  maxSteps: number,
  priority: number,
  options?: {
    readonly lensIndex?: number;
    readonly bundles?: readonly LensProbeBundle[];
    readonly invariants?: readonly Invariant[];
  },
): PlannedDirection {
  const lensIndex = options?.lensIndex ?? index;
  const lens = EXPLORATION_LENSES[lensIndex % EXPLORATION_LENSES.length];
  assert(lens !== undefined, "planner lens must exist");
  const bundles = options?.bundles ?? lensProbeBundles([], [], arm);
  const enrichment = probeEnrichment(lensIndex, bundles, options?.invariants ?? [], arm);
  const direction: PlannedDirection = {
    id: `dir-${String(index + 1).padStart(2, "0")}`,
    label: lens.label,
    brief: lens.brief,
    claimIds: [],
    regressionIds: [],
    roleIds: [],
    arm,
    source,
    riskHypotheses: [],
    entryPaths: ["/"],
    scope: [],
    suggestedChecks: [...enrichment.suggestedChecks],
    probeTaskIds: [...enrichment.probeTaskIds],
    invariantIds: [...enrichment.invariantIds],
    priority,
    budget: defaultDirectionBudget(arm, maxSteps, priority),
  };
  assert(direction.id.length > 0, "lens direction needs an id");
  assert(direction.budget.browserActions >= 1, "lens direction needs a budget");
  return direction;
}

function renumberDirections(directions: readonly PlannedDirection[]): PlannedDirection[] {
  assert(directions.length <= MAX_PLANNED_DIRECTIONS, "direction list must stay bounded");
  const output = directions.map((direction, index) => ({
    ...direction,
    id: `dir-${String(index + 1).padStart(2, "0")}`,
  }));
  assert(output.length === directions.length, "renumbering must preserve count");
  assert(new Set(output.map((direction) => direction.id)).size === output.length, "ids unique");
  return output;
}

function buildWorkDirections(
  profile: VerificationProfile | null,
  selectedClaimIds: readonly string[],
  selectedRegressionIds: readonly string[],
  input: PlanInput,
  capacity: { readonly maxParallel: number; readonly requestedDirections: number | null },
): { readonly directions: PlannedDirection[]; readonly strategy: string } {
  const workCount = selectedClaimIds.length + selectedRegressionIds.length;
  assert(workCount >= 1, "work directions need claims or regressions");
  const count = capacity.requestedDirections !== null
    ? capacity.requestedDirections
    : Math.min(capacity.maxParallel, workCount);
  assert(count >= 1 && count <= MAX_PLANNED_DIRECTIONS, "work direction count bounded");
  const claimBuckets = partitionIds(selectedClaimIds, count);
  const regressionBuckets = partitionIds(selectedRegressionIds, count);
  const maxSteps = input.maxSteps ?? BROWSER_ACTIONS_MAX;
  const arm = input.arms?.[0] ?? "black-box";
  const probes = input.probes ?? [];
  const invariants = input.invariants ?? [];
  const bundles = lensProbeBundles(probes, invariants, arm);
  const lensOrder = orderedLensIndices(bundles, arm, invariants);
  const directions: PlannedDirection[] = [];
  for (let index = 0; index < count; index += 1) {
    const lensIndex = lensOrder[index % lensOrder.length] ?? 0;
    const lens = EXPLORATION_LENSES[lensIndex % EXPLORATION_LENSES.length];
    assert(lens !== undefined, "planner lens must exist");
    const enrichment = probeEnrichment(lensIndex, bundles, invariants, arm);
    const claimIds = claimBuckets[index] ?? [];
    const regressionIds = regressionBuckets[index] ?? [];
    const priority = Math.min(5, index + 1);
    const source = claimIds.length > 0 ? "claim" : "regression";
    directions.push({
      id: `dir-${String(index + 1).padStart(2, "0")}`,
      label: lens.label,
      brief: lens.brief,
      claimIds: [...claimIds],
      regressionIds: [...regressionIds],
      roleIds: roleIdsForClaims(profile, claimIds),
      arm,
      source,
      riskHypotheses: [],
      entryPaths: ["/"],
      scope: [],
      suggestedChecks: [...enrichment.suggestedChecks],
      probeTaskIds: [...enrichment.probeTaskIds],
      invariantIds: [...enrichment.invariantIds],
      priority,
      budget: defaultDirectionBudget(arm, maxSteps, priority),
    });
  }
  const strategy = capacity.requestedDirections !== null
    ? `explicit ${count} direction(s), maxParallel ${capacity.maxParallel}`
    : `planner partitioned ${selectedClaimIds.length} claim(s) and ` +
      `${selectedRegressionIds.length} regression(s) into ${count} direction(s), ` +
      `maxParallel ${capacity.maxParallel}`;
  assert(directions.length === count, "work direction count must match planner decision");
  return { directions, strategy };
}

function buildArmLensDirections(
  arm: DiscoveryArm,
  count: number,
  startIndex: number,
  probes: readonly ProbeTask[],
  invariants: readonly Invariant[],
  maxSteps: number,
): PlannedDirection[] {
  assert(count >= 0 && count <= EXPLORATION_LENSES.length, "arm lens count bounded");
  assert(startIndex >= 0, "arm lens start index must be non-negative");
  const bundles = lensProbeBundles(probes, invariants, arm);
  const lensOrder = orderedLensIndices(bundles, arm, invariants);
  const source = arm === "black-box" ? "black-box-lens" : "white-box-lens";
  const directions: PlannedDirection[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    const index = startIndex + offset;
    const lensIndex = lensOrder[offset % lensOrder.length] ?? offset % EXPLORATION_LENSES.length;
    const priority = probes.length > 0
      ? Math.max(1, Math.min(5, 6 - index))
      : Math.min(5, index + 1);
    directions.push(lensDirection(index, arm, source, maxSteps, priority, {
      lensIndex,
      bundles,
      invariants,
    }));
  }
  assert(directions.length === count, "arm lens directions match requested count");
  return directions;
}

function buildArmDiscoveryDirections(
  input: PlanInput,
  capacity: { readonly maxParallel: number; readonly requestedDirections: number | null },
  arms: readonly DiscoveryArm[],
): { readonly directions: PlannedDirection[]; readonly strategy: string } {
  assert(arms.length >= 1, "discovery arms must not be empty");
  const maxSteps = input.maxSteps ?? BROWSER_ACTIONS_MAX;
  const probes = input.probes ?? [];
  const invariants = input.invariants ?? [];
  const riskDirections = enrichRiskDirections(
    (input.riskDirections ?? []).filter((direction) =>
      direction.arm === "white-box" && direction.source === "code-risk"
    ),
    probes,
    invariants,
    "white-box",
  );
  const defaultCap = arms.length > 1
    ? 4
    : arms[0] === "white-box"
      ? 4
      : Math.max(1, Math.min(capacity.maxParallel, EXPLORATION_LENSES.length));
  const totalCap = Math.min(
    MAX_PLANNED_DIRECTIONS,
    Math.max(arms.length, capacity.requestedDirections ?? defaultCap),
  );
  const directions: PlannedDirection[] = [];
  let blackCount = 0;
  if (arms.includes("black-box")) {
    blackCount = arms.length > 1 ? 1 : totalCap;
    directions.push(...buildArmLensDirections(
      "black-box", blackCount, 0, probes, invariants, maxSteps,
    ));
  }
  let whiteCount = 0;
  if (arms.includes("white-box")) {
    const remaining = Math.max(0, totalCap - directions.length);
    const selectedRisk = riskDirections.slice(0, remaining);
    if (selectedRisk.length > 0) {
      directions.push(...selectedRisk);
      whiteCount = selectedRisk.length;
    } else {
      const fallbackCount = Math.min(EXPLORATION_LENSES.length, Math.max(1, remaining));
      directions.push(...buildArmLensDirections(
        "white-box", fallbackCount, blackCount, probes, invariants, maxSteps,
      ));
      whiteCount = fallbackCount;
    }
  }
  const finalDirections = renumberDirections(directions);
  const whiteSource = riskDirections.length > 0 ? "code-risk" : "white-box lens fallback";
  const probeNote = probes.length > 0 ? `; ${probes.length} probe priority task(s)` : "";
  const strategy =
    `arms ${arms.join(",")}; ${blackCount} black-box lens, ` +
    `${whiteCount} white-box ${whiteSource}; maxParallel ${capacity.maxParallel}${probeNote}`;
  assert(finalDirections.length >= 1, "arm plan needs at least one direction");
  assert(finalDirections.every((direction) => arms.includes(direction.arm)), "arms match");
  return { directions: finalDirections, strategy };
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
  if (workCount > 0) {
    const result = buildWorkDirections(
      profile,
      selectedClaimIds,
      selectedRegressionIds,
      input,
      capacity,
    );
    return { ...result, maxParallel: capacity.maxParallel };
  }
  if (input.arms !== undefined) {
    const result = buildArmDiscoveryDirections(input, capacity, input.arms);
    return { ...result, maxParallel: capacity.maxParallel };
  }
  const count = capacity.requestedDirections !== null
    ? capacity.requestedDirections
    : Math.max(1, Math.min(capacity.maxParallel, EXPLORATION_LENSES.length));
  const probes = input.probes ?? [];
  const invariants = input.invariants ?? [];
  const bundles = lensProbeBundles(probes, invariants, "black-box");
  const lensOrder = orderedLensIndices(bundles, "black-box", invariants);
  const directions: PlannedDirection[] = [];
  for (let index = 0; index < count; index += 1) {
    const lensIndex = lensOrder[index % lensOrder.length] ?? index;
    const priority = probes.length > 0
      ? Math.max(1, Math.min(5, 6 - index))
      : Math.min(5, index + 1);
    directions.push(
      lensDirection(index, "black-box", "black-box-lens", input.maxSteps ?? BROWSER_ACTIONS_MAX,
        priority, { lensIndex, bundles, invariants }),
    );
  }
  const probeNote = probes.length > 0 ? `; ${probes.length} probe priority task(s)` : "";
  const strategy = capacity.requestedDirections !== null
    ? `explicit ${count} lens direction(s), maxParallel ${capacity.maxParallel}${probeNote}`
    : `planner selected ${count} exploration lens direction(s), maxParallel ` +
      `${capacity.maxParallel}${probeNote}`;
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
    arms: input.arms ?? ["black-box"],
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

export interface CheckPlanInput {
  readonly profile: VerificationProfile | null;
  readonly revision: string | null;
  readonly base: string | null;
  readonly targetMode: string | null;
  readonly claimIds: readonly string[];
  readonly regressionIds: readonly string[];
  readonly availableRegressionIds?: readonly string[];
  readonly manifestGaps?: readonly string[];
}

export function buildCheckPlan(input: CheckPlanInput): VerificationPlan {
  const profile = input.profile;
  const claims = profile?.claims ?? [];
  const claimIds = dedupeBounded(input.claimIds, 200, 64);
  const regressionIds = dedupeBounded(input.regressionIds, 200, 64);
  const claimLookup = new Map(claims.map((claim) => [claim.id, claim]));
  assert(
    claimIds.every((id) => claimLookup.has(id)),
    "check plan claims must exist in the profile",
  );
  const requiredClaimIds = claimIds.filter((id) => claimLookup.get(id)?.required === true);
  const optionalClaimIds = claimIds.filter((id) => claimLookup.get(id)?.required === false);
  const gaps = dedupeBounded(
    [...(profile?.gaps ?? []), ...(input.manifestGaps ?? [])],
    MAX_GAPS,
    MAX_GAP_CHARS,
  );
  const availableRegressionIds = dedupeBounded(
    input.availableRegressionIds ?? regressionIds,
    200,
    64,
  );
  const direction: PlannedDirection = {
    id: "dir-01",
    label: "Deterministic checks",
    brief: "Run selected claims and regression scenarios from fresh target state.",
    claimIds: [...claimIds],
    regressionIds: [...regressionIds],
    roleIds: roleIdsForClaims(profile, claimIds),
    arm: "black-box",
    source: "deterministic",
    riskHypotheses: [],
    entryPaths: ["/"],
    scope: [],
    suggestedChecks: [],
    priority: 1,
    budget: defaultDirectionBudget("black-box", 40, 1),
  };
  const plan: VerificationPlan = {
    version: 1,
    kind: "bootstrap",
    revision: input.revision,
    base: input.base,
    targetMode: input.targetMode,
    freshTargets: true,
    changedFiles: [],
    requiredClaimIds,
    optionalClaimIds,
    selectedClaimIds: [...claimIds],
    impactedClaims: [],
    availableRegressionIds,
    selectedRegressionIds: [...regressionIds],
    impactedRegressions: [],
    flows: dedupeBounded(profile?.flows ?? [], 200, MAX_GAP_CHARS),
    gaps,
    shellServices: [...(profile?.shell.allowedServices ?? [])],
    roles: [...(profile?.roles ?? [])],
    selectionReason: "deterministic check runner executes all selected claims and regressions",
    maxParallel: 1,
    directions: [direction],
    directionStrategy: "deterministic single direction",
    arms: ["black-box"],
  };
  assert(plan.version === 1, "check plan version must be 1");
  assert(plan.directions.length === 1, "check plan needs one direction");
  assert(plan.directions[0]?.claimIds.length === plan.selectedClaimIds.length, "check plan claims");
  assert(plan.directions[0]?.regressionIds.length === plan.selectedRegressionIds.length,
    "check plan regressions");
  return plan;
}

export function planForArm(plan: VerificationPlan, arm: DiscoveryArm): VerificationPlan {
  assert(plan.version === 1, "plan arm projection needs version one");
  assert(arm === "black-box" || arm === "white-box", "plan arm projection needs valid arm");
  const directions = plan.directions.filter((direction) => direction.arm === arm);
  assert(directions.length <= plan.directions.length, "arm projection cannot grow directions");
  const projected: VerificationPlan = {
    ...plan,
    arms: [arm],
    changedFiles: arm === "black-box" ? [] : [...plan.changedFiles],
    impactedClaims: arm === "black-box" ? [] : [...plan.impactedClaims],
    impactedRegressions: arm === "black-box" ? [] : [...plan.impactedRegressions],
    directions,
  };
  assert(projected.arms.length === 1, "arm projection exposes exactly one arm");
  return projected;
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
