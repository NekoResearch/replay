import { assert } from "../src/manifest.ts";
import {
  observationFromSymbols,
  evaluateInvariants,
} from "../src/core/invariants/eval.ts";
import {
  buildBlackBoxModel,
  deriveInvariantCandidates,
} from "../src/core/invariants/derivation.ts";
import {
  parseInvariantProfile,
  hashInvariantProfile,
  type InvariantProfile,
} from "../src/core/invariants/profile.ts";
import { validateInvariants } from "../src/core/invariants/validation.ts";
import type { DataValue } from "../src/core/invariants/expression.ts";

export interface CalibrationArchetype {
  readonly id: string;
  readonly entity: string;
  readonly contracts: readonly { readonly id: string; readonly statement: string }[];
  readonly cleanSymbols: Readonly<Record<string, DataValue>>;
  readonly buggySymbols: Readonly<Record<string, DataValue>>;
}

export interface CalibrationArchetypeResult {
  readonly archetype: string;
  readonly area: string;
  readonly hits: number;
  readonly score: number;
  readonly derivedInvariants: number;
  readonly contracts: number;
  readonly cleanHeldContracts: number;
  readonly cleanFalsePositives: number;
  readonly buggyDetectedContracts: number;
  readonly buggyFalsifiedIds: readonly string[];
  readonly estimatedTokens: number;
  readonly estimatedTokenCost: number;
  readonly tokenCostSource: "invariant_cost_sum";
  readonly modelTokenCost: 0;
  readonly durationMs: number;
}

export interface CalibrationReport {
  readonly version: 1;
  readonly corpus: "deterministic-symbol-contracts";
  readonly results: readonly CalibrationArchetypeResult[];
  readonly areaHits: Readonly<Record<string, number>>;
  readonly totalContracts: number;
  readonly totalCleanFalsePositives: number;
  readonly precision: number;
  readonly recall: number;
  readonly score: number;
  readonly estimatedTokenCost: number;
  readonly tokenCostSource: "invariant_cost_sum";
  readonly modelTokenCost: 0;
  readonly durationMs: number;
}

export const CALIBRATION_ARCHETYPES: readonly CalibrationArchetype[] = [
  {
    id: "content-crud",
    entity: "bookmark",
    contracts: [
      { id: "bookmark-unique-id", statement: "unique(records, \"id\")" },
      { id: "bookmark-count", statement: "count == len(records)" },
      { id: "bookmark-title", statement: "all(records, r => len(r.title) > 0)" },
    ],
    cleanSymbols: {
      records: [{ id: "b1", title: "Replay" }, { id: "b2", title: "Testing" }],
      count: 2,
    },
    buggySymbols: {
      records: [{ id: "b1", title: "Replay" }, { id: "b1", title: "" }],
      count: 3,
    },
  },
  {
    id: "forms-workflows",
    entity: "form",
    contracts: [
      { id: "form-name-length", statement: "len(name) >= 3" },
      { id: "form-outcome", statement: "saved implies len(errors) == 0" },
    ],
    cleanSymbols: { name: "valid", errors: [], saved: true },
    buggySymbols: { name: "x", errors: ["invalid"], saved: true },
  },
  {
    id: "query-analytics",
    entity: "query",
    contracts: [
      { id: "query-filter-subset", statement: "len(filtered) <= len(rows)" },
      { id: "query-sorted", statement: "sorted(rows, \"score\")" },
      { id: "query-sum", statement: "sum(values) == total" },
    ],
    cleanSymbols: {
      rows: [{ score: 1 }, { score: 2 }],
      filtered: [{ score: 2 }],
      values: [1, 2],
      total: 3,
    },
    buggySymbols: {
      rows: [{ score: 2 }, { score: 1 }],
      filtered: [{ score: 2 }, { score: 1 }, { score: 3 }],
      values: [1, 2],
      total: 4,
    },
  },
  {
    id: "commerce",
    entity: "cart",
    contracts: [
      {
        id: "cart-total",
        statement: "cart.total == sum(cart.rows, r => r.price * r.quantity)",
      },
      { id: "cart-quantity", statement: "all(cart.rows, r => r.quantity > 0)" },
    ],
    cleanSymbols: {
      cart: { total: 26, rows: [{ price: 2, quantity: 3 }, { price: 4, quantity: 5 }] },
    },
    buggySymbols: {
      cart: { total: 999, rows: [{ price: 2, quantity: 0 }] },
    },
  },
  {
    id: "project-management",
    entity: "task",
    contracts: [
      {
        id: "task-status-enum",
        statement: "all(tasks, t => t.status in allowedStatuses)",
      },
      { id: "task-count", statement: "count == len(tasks)" },
    ],
    cleanSymbols: {
      tasks: [{ status: "todo" }, { status: "done" }],
      allowedStatuses: ["todo", "done"],
      count: 2,
    },
    buggySymbols: {
      tasks: [{ status: "todo" }, { status: "blocked" }],
      allowedStatuses: ["todo", "done"],
      count: 3,
    },
  },
  {
    id: "auth-admin",
    entity: "user",
    contracts: [
      {
        id: "auth-protected-role",
        statement: "protectedVisible implies sessionRole in allowedRoles",
      },
      { id: "auth-admin-count", statement: "adminCount <= userCount" },
    ],
    cleanSymbols: {
      protectedVisible: true,
      sessionRole: "admin",
      allowedRoles: ["user", "admin"],
      adminCount: 1,
      userCount: 2,
    },
    buggySymbols: {
      protectedVisible: true,
      sessionRole: "guest",
      allowedRoles: ["user", "admin"],
      adminCount: 3,
      userCount: 2,
    },
  },
];

function profileForArchetype(archetype: CalibrationArchetype): InvariantProfile {
  assert(archetype.id.length > 0, "calibration archetype needs id");
  return parseInvariantProfile({
    version: 1,
    id: `calibration-${archetype.id}`,
    revision: "1",
    domainPriors: {
      entities: [{
        id: archetype.entity,
        name: archetype.entity,
        fields: [{ name: "id", type: "string" }],
      }],
    },
    contracts: archetype.contracts.map((contract) => ({
      id: contract.id,
      provenance: "user_contract" as const,
      statement: contract.statement,
      oracle: { kind: "expression" as const, compare: "boolean_true" as const, tolerance: 0.01 },
    })),
  });
}

function calibrationEvidence(archetype: CalibrationArchetype) {
  assert(archetype.id.length > 0, "calibration archetype needs id");
  return {
    targetId: archetype.id,
    targetName: archetype.id,
    targetDescription: null,
    targetUrl: "http://calibration.test/",
    instruction: "Calibrate invariant derivation on this archetype.",
    hasShell: false,
    snapshot: {
      url: "http://calibration.test/",
      title: archetype.id,
      elements: [],
      text: "",
      viewport: null,
      layoutWarnings: [],
      symbols: {},
    },
  };
}

function runCalibrationArchetype(
  archetype: CalibrationArchetype,
): CalibrationArchetypeResult {
  const itemStarted = performance.now();
  const profile = profileForArchetype(archetype);
  const hash = hashInvariantProfile(profile);
  const evidence = calibrationEvidence(archetype);
  const model = buildBlackBoxModel(evidence, profile, {
    id: profile.id,
    revision: profile.revision,
    hash,
  });
  const invariants = validateInvariants(deriveInvariantCandidates({
    model,
    arm: "black-box",
    brief: "",
    instruction: evidence.instruction,
    profile,
    profileHash: hash,
  }), { model, arm: "black-box" }).accepted;
  const contractIds = new Set(invariants.filter((invariant) =>
    invariant.templateId === "profile.contract"
  ).map((invariant) => invariant.id));
  const cleanResults = evaluateInvariants(invariants, {
    observations: [observationFromSymbols(archetype.cleanSymbols)],
  });
  const buggyResults = evaluateInvariants(invariants, {
    observations: [observationFromSymbols(archetype.buggySymbols)],
  });
  const cleanFalsified = cleanResults.filter((result) =>
    result.status === "falsified" && contractIds.has(result.invariantId)
  );
  const cleanHeld = cleanResults.filter((result) =>
    result.status === "held" && contractIds.has(result.invariantId)
  );
  const buggyFalsified = buggyResults.filter((result) =>
    result.status === "falsified" && contractIds.has(result.invariantId)
  );
  const contracts = invariants.filter((invariant) => contractIds.has(invariant.id));
  const estimatedTokens = contracts.reduce((sum, invariant) => sum + invariant.cost.tokens, 0);
  const recall = contractIds.size === 0 ? 0 : buggyFalsified.length / contractIds.size;
  const precision = cleanHeld.length + cleanFalsified.length === 0
    ? 0
    : cleanHeld.length / (cleanHeld.length + cleanFalsified.length);
  const score = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const result: CalibrationArchetypeResult = {
    archetype: archetype.id,
    area: archetype.id,
    hits: buggyFalsified.length,
    score: Math.round(score * 10_000) / 10_000,
    derivedInvariants: invariants.length,
    contracts: contractIds.size,
    cleanHeldContracts: cleanHeld.length,
    cleanFalsePositives: cleanFalsified.length,
    buggyDetectedContracts: buggyFalsified.length,
    buggyFalsifiedIds: buggyFalsified.map((entry) => entry.invariantId),
    estimatedTokens,
    estimatedTokenCost: estimatedTokens,
    tokenCostSource: "invariant_cost_sum",
    modelTokenCost: 0,
    durationMs: Math.round((performance.now() - itemStarted) * 100) / 100,
  };
  assert(result.contracts === archetype.contracts.length, "all archetype contracts derived");
  return result;
}

function summarizeCalibration(
  results: readonly CalibrationArchetypeResult[],
  started: number,
): CalibrationReport {
  assert(results.length <= 16, "calibration results must be bounded");
  assert(Number.isFinite(started), "calibration start time must be finite");
  const totalContracts = results.reduce((sum, result) => sum + result.contracts, 0);
  const totalCleanFalsePositives = results.reduce(
    (sum, result) => sum + result.cleanFalsePositives,
    0,
  );
  const totalBuggyDetected = results.reduce(
    (sum, result) => sum + result.buggyDetectedContracts,
    0,
  );
  const totalCleanHeld = results.reduce((sum, result) => sum + result.cleanHeldContracts, 0);
  const precision = totalCleanHeld + totalCleanFalsePositives === 0
    ? 0
    : totalCleanHeld / (totalCleanHeld + totalCleanFalsePositives);
  const recall = totalContracts === 0 ? 0 : totalBuggyDetected / totalContracts;
  const score = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const areaHits: Record<string, number> = {};
  for (const result of results) areaHits[result.area] = result.hits;
  const report: CalibrationReport = {
    version: 1,
    corpus: "deterministic-symbol-contracts",
    results,
    areaHits,
    totalContracts,
    totalCleanFalsePositives,
    precision: Math.round(precision * 10_000) / 10_000,
    recall: Math.round(recall * 10_000) / 10_000,
    score: Math.round(score * 10_000) / 10_000,
    estimatedTokenCost: results.reduce((sum, item) => sum + item.estimatedTokenCost, 0),
    tokenCostSource: "invariant_cost_sum",
    modelTokenCost: 0,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
  };
  assert(report.totalCleanFalsePositives >= 0, "false positives non-negative");
  assert(report.totalCleanFalsePositives <= totalContracts, "false positives bounded");
  return report;
}

export function runInvariantCalibration(
  archetypes: readonly CalibrationArchetype[] = CALIBRATION_ARCHETYPES,
): CalibrationReport {
  assert(archetypes.length >= 1 && archetypes.length <= 16, "calibration archetypes bounded");
  assert(archetypes.every((item) => item.id.length > 0), "calibration archetypes need ids");
  const started = performance.now();
  const results: CalibrationArchetypeResult[] = [];
  for (const archetype of archetypes) {
    results.push(runCalibrationArchetype(archetype));
  }
  const report = summarizeCalibration(results, started);
  assert(report.results.length === archetypes.length, "calibration results match corpus");
  return report;
}

if (import.meta.main) {
  const report = runInvariantCalibration();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.totalCleanFalsePositives > 0 || report.recall < 1) {
    process.exitCode = 1;
  }
}
