import { assert } from "../../manifest.ts";
import type { Invariant, InvariantProbe, InvariantValidationStatus } from "./invariant.ts";
import { capabilityMatchesId, type SoftwareModel } from "./model.ts";
import { PROBE_TASKS_MAX } from "./limits.ts";
import type { InvariantProfile } from "./profile.ts";

export interface CoverageCell {
  readonly key: string;
  readonly dimension:
    | "entity"
    | "operation"
    | "field"
    | "role"
    | "transition"
    | "invariant_kind"
    | "capability";
  readonly id: string;
  readonly name: string;
  readonly invariantIds: readonly string[];
  readonly covered: boolean;
}

export interface InvariantCoverageMatrix {
  readonly version: 1;
  readonly sessionId: string | null;
  readonly cells: readonly CoverageCell[];
  readonly coveredCount: number;
  readonly uncoveredCount: number;
  readonly uncovered: readonly string[];
  readonly invariantStatuses: Readonly<Record<string, InvariantValidationStatus>>;
}

export interface ProbeTask {
  readonly id: string;
  readonly invariantId: string;
  readonly title: string;
  readonly kind: Invariant["kind"];
  readonly priority: number;
  readonly rationale: string;
  readonly probe: InvariantProbe;
  readonly cost: { readonly actions: number; readonly tokens: number };
  readonly coverageKeys: readonly string[];
  readonly profileId: string;
  readonly profileRevision: string;
  readonly profileHash: string | null;
}

export interface ProbePlanOptions {
  readonly maxProbes?: number;
  readonly maxActions?: number;
  readonly riskWeights?: Readonly<Record<string, number>>;
  readonly actionWeights?: Readonly<Record<string, number>>;
}

function statusCovers(status: InvariantValidationStatus): boolean {
  assert(status.length > 0, "coverage status must exist");
  return status === "held" || status === "falsified";
}

function cellFor(
  dimension: CoverageCell["dimension"],
  id: string,
  name: string,
  invariantIds: readonly string[],
  statuses: ReadonlyMap<string, InvariantValidationStatus>,
): CoverageCell {
  assert(id.length > 0 && name.length > 0, "coverage cell needs id and name");
  const covered = invariantIds.some((invariantId) =>
    statusCovers(statuses.get(invariantId) ?? "untested")
  );
  const cell: CoverageCell = {
    key: `${dimension}:${id}`,
    dimension,
    id,
    name,
    invariantIds: [...invariantIds],
    covered,
  };
  assert(cell.key.length > 0, "coverage cell key must exist");
  return cell;
}

function invariantIdsForCapability(
  invariants: readonly Invariant[],
  capabilityId: string,
): string[] {
  assert(capabilityId.length > 0, "capability id must exist");
  return invariants.filter((invariant) => {
    const required = [
      ...invariant.appliesWhen.allCapabilities,
      ...invariant.appliesWhen.anyCapabilities,
    ];
    return required.some((id) => capabilityMatchesId(capabilityId, id));
  }).map((invariant) => invariant.id);
}

function capabilityCells(
  model: SoftwareModel,
  invariants: readonly Invariant[],
  statuses: ReadonlyMap<string, InvariantValidationStatus>,
): CoverageCell[] {
  assert(model.capabilities.length <= 256, "capability cells need bounded model");
  const cells: CoverageCell[] = [];
  for (const capability of model.capabilities) {
    cells.push(cellFor(
      "capability",
      capability.id,
      capability.name,
      invariantIdsForCapability(invariants, capability.id),
      statuses,
    ));
  }
  assert(cells.length <= 256, "capability cells bounded");
  return cells;
}

function invariantIdsForCapabilities(
  invariants: readonly Invariant[],
  capabilityIds: readonly string[],
): string[] {
  assert(capabilityIds.length <= 256, "coverage capability set must be bounded");
  if (capabilityIds.length === 0) return [];
  const wanted = [...capabilityIds];
  const ids: string[] = [];
  for (const invariant of invariants) {
    const applies = [...invariant.appliesWhen.allCapabilities,
      ...invariant.appliesWhen.anyCapabilities];
    if (applies.some((required) =>
      wanted.some((actual) => capabilityMatchesId(actual, required))
    )) ids.push(invariant.id);
  }
  assert(ids.length <= invariants.length, "capability links cannot exceed invariants");
  return ids;
}

function capabilityIdsForEntity(model: SoftwareModel, entityId: string): string[] {
  assert(entityId.length > 0, "entity id must be present");
  return model.capabilities
    .filter((capability) => capability.entityId === entityId ||
      capability.id === `domain.entity.${entityId}`)
    .map((capability) => capability.id)
    .slice(0, 256);
}

function capabilityIdsForOperation(model: SoftwareModel, operationId: string): string[] {
  assert(operationId.length > 0, "operation id must be present");
  return model.capabilities
    .filter((capability) => capability.operationId === operationId ||
      capability.id.startsWith(`operation.${operationId}`))
    .map((capability) => capability.id)
    .slice(0, 256);
}

function capabilityIdsForRole(model: SoftwareModel, roleId: string): string[] {
  assert(roleId.length > 0, "role id must be present");
  return model.capabilities
    .filter((capability) => capability.roleId === roleId ||
      capability.id === `role.${roleId}`)
    .map((capability) => capability.id)
    .slice(0, 256);
}

function modelCells(
  model: SoftwareModel,
  invariants: readonly Invariant[],
  statuses: ReadonlyMap<string, InvariantValidationStatus>,
): CoverageCell[] {
  assert(model.version === 1, "model cells need model");
  const cells: CoverageCell[] = [];
  for (const entity of model.entities) {
    const entityCaps = capabilityIdsForEntity(model, entity.id);
    cells.push(cellFor(
      "entity",
      entity.id,
      entity.name,
      invariantIdsForCapabilities(invariants, entityCaps),
      statuses,
    ));
    for (const field of entity.fields) {
      const fieldCaps = entityCaps.filter((id) => id === `capability.field.${field.id}`);
      cells.push(cellFor(
        "field",
        field.id,
        field.name,
        invariantIdsForCapabilities(invariants, fieldCaps),
        statuses,
      ));
    }
  }
  for (const operation of model.operations) {
    const opCaps = capabilityIdsForOperation(model, operation.id);
    const linked = invariantIdsForCapabilities(invariants, opCaps);
    cells.push(cellFor("operation", operation.id, operation.label, linked, statuses));
  }
  for (const role of model.roles) {
    const roleCaps = capabilityIdsForRole(model, role.id);
    cells.push(cellFor(
      "role",
      role.id,
      role.name,
      invariantIdsForCapabilities(invariants, roleCaps),
      statuses,
    ));
  }
  for (const transition of model.transitions) {
    const caps = transition.operationId === null
      ? []
      : capabilityIdsForOperation(model, transition.operationId);
    const linked = invariantIdsForCapabilities(invariants, caps);
    const ids = linked.length > 0 ? linked : invariants
      .filter((invariant) => invariant.scope === "transition" || invariant.kind === "transition")
      .map((invariant) => invariant.id);
    cells.push(cellFor("transition", transition.id, transition.description, ids, statuses));
  }
  const kinds = new Set(invariants.map((invariant) => invariant.kind));
  for (const kind of kinds) {
    const ids = invariants.filter((invariant) => invariant.kind === kind)
      .map((invariant) => invariant.id);
    cells.push(cellFor("invariant_kind", kind, kind, ids, statuses));
  }
  assert(cells.length <= 1024, "model coverage cells bounded");
  return cells;
}

export function buildCoverageMatrix(
  model: SoftwareModel,
  invariants: readonly Invariant[],
  options?: { readonly sessionId?: string | null },
): InvariantCoverageMatrix {
  assert(model.version === 1, "coverage matrix needs model");
  assert(invariants.length <= 256, "coverage matrix needs bounded invariants");
  const statuses = new Map<string, InvariantValidationStatus>();
  const statusRecord: Record<string, InvariantValidationStatus> = {};
  for (const invariant of invariants) {
    statuses.set(invariant.id, invariant.validationStatus);
    statusRecord[invariant.id] = invariant.validationStatus;
  }
  const cells = [
    ...capabilityCells(model, invariants, statuses),
    ...modelCells(model, invariants, statuses),
  ];
  const uncovered = cells.filter((cell) => !cell.covered)
    .map((cell) => cell.key)
    .slice(0, 512);
  const coveredCount = cells.filter((cell) => cell.covered).length;
  const matrix: InvariantCoverageMatrix = {
    version: 1,
    sessionId: options?.sessionId ?? null,
    cells,
    coveredCount,
    uncoveredCount: cells.length - coveredCount,
    uncovered,
    invariantStatuses: statusRecord,
  };
  assert(matrix.coveredCount + matrix.uncoveredCount === cells.length, "coverage counts add up");
  assert(matrix.cells.length <= 1024, "coverage matrix bounded");
  return matrix;
}

function tagNumber(tags: readonly string[], prefix: string, fallback: number): number {
  assert(Array.isArray(tags), "tag list must be an array");
  assert(prefix.length > 0, "tag prefix must exist");
  for (const tag of tags.slice(0, 32)) {
    if (!tag.startsWith(prefix)) continue;
    const value = Number(tag.slice(prefix.length));
    if (Number.isFinite(value)) return value;
  }
  return fallback;
}

function actionWeightFor(
  invariant: Invariant,
  weights: Readonly<Record<string, number>> | undefined,
): number {
  assert(invariant.id.length > 0, "action weight needs invariant");
  assert(Array.isArray(invariant.probe.actions), "action weight probe actions must exist");
  if (weights === undefined) return 1;
  let total = 0;
  for (const action of invariant.probe.actions.slice(0, 16)) {
    const weight = weights[action.kind];
    total += typeof weight === "number" && Number.isFinite(weight) && weight >= 0 ? weight : 1;
  }
  return Math.min(32, total);
}

function priorityFor(
  invariant: Invariant,
  options: ProbePlanOptions,
  coverage: ReadonlyMap<string, number>,
): number {
  assert(invariant.id.length > 0, "probe priority needs invariant");
  const confidence = invariant.confidence === "confirmed" ? 5 :
    invariant.confidence === "supported" ? 3 : 1;
  const provenance = invariant.provenance === "brief" || invariant.provenance === "user_contract"
    ? 4 : invariant.provenance === "source" || invariant.provenance === "diff" ||
      invariant.provenance === "database" ? 3 : invariant.provenance === "trace" ? 1 : 2;
  const weight = options.riskWeights?.[invariant.kind] ?? 1;
  const packPriority = tagNumber(invariant.tags, "priority:", 3);
  const gain = coverage.get(invariant.id) ?? 0;
  const actionWeight = actionWeightFor(invariant, options.actionWeights);
  const costPenalty = Math.min(10, invariant.cost.actions * 0.2 + actionWeight * 0.1);
  const priority = confidence + provenance + weight * 2 + (packPriority - 3) +
    Math.min(6, gain) - costPenalty;
  assert(Number.isFinite(priority), "probe priority must be finite");
  return Math.round(priority * 100) / 100;
}

function coverageKeysFor(invariant: Invariant, matrix: InvariantCoverageMatrix): string[] {
  assert(invariant.id.length > 0, "probe coverage needs invariant");
  const keys = matrix.cells
    .filter((cell) => cell.invariantIds.includes(invariant.id))
    .map((cell) => cell.key)
    .slice(0, 32);
  assert(keys.length <= 32, "probe coverage keys must stay bounded");
  return keys;
}

export function planProbes(
  model: SoftwareModel,
  invariants: readonly Invariant[],
  options: ProbePlanOptions = {},
): readonly ProbeTask[] {
  assert(model.version === 1, "probe planning needs model");
  assert(invariants.length <= 256, "probe planning invariants bounded");
  const maxProbes = Math.min(PROBE_TASKS_MAX, options.maxProbes ?? 64);
  const maxActions = Math.min(120, Math.max(1, options.maxActions ?? 120));
  assert(maxProbes >= 1 && maxProbes <= PROBE_TASKS_MAX, "probe cap must be bounded");
  const matrix = buildCoverageMatrix(model, invariants);
  const coverageCounts = new Map<string, number>();
  for (const cell of matrix.cells) {
    for (const invariantId of cell.invariantIds) {
      coverageCounts.set(invariantId, (coverageCounts.get(invariantId) ?? 0) + 1);
    }
  }
  const ranked: ProbeTask[] = [];
  for (const invariant of invariants) {
    if (invariant.validationStatus === "falsified" ||
      invariant.validationStatus === "quarantined") {
      continue;
    }
    if (invariant.validationStatus === "held") continue;
    const priority = priorityFor(invariant, options, coverageCounts);
    ranked.push({
      id: `probe.${invariant.id}`,
      invariantId: invariant.id,
      title: invariant.title,
      kind: invariant.kind,
      priority,
      rationale: `${invariant.provenance} provenance, ${invariant.confidence} confidence`,
      probe: invariant.probe,
      cost: { ...invariant.cost },
      coverageKeys: coverageKeysFor(invariant, matrix),
      profileId: invariant.profileId,
      profileRevision: invariant.profileRevision,
      profileHash: invariant.profileHash,
    });
  }
  ranked.sort((left, right) => {
    if (right.priority !== left.priority) return right.priority - left.priority;
    if (left.cost.actions !== right.cost.actions) return left.cost.actions - right.cost.actions;
    return left.id.localeCompare(right.id);
  });
  const tasks: ProbeTask[] = [];
  let actionSum = 0;
  for (const task of ranked) {
    if (tasks.length >= maxProbes) break;
    if (tasks.length > 0 && actionSum + task.cost.actions > maxActions) continue;
    tasks.push(task);
    actionSum += task.cost.actions;
  }
  assert(tasks.length <= maxProbes, "planned probes must stay capped");
  assert(actionSum <= maxActions + (tasks[0]?.cost.actions ?? 0), "probe actions bounded");
  return tasks;
}

export function planProbesForProfile(
  model: SoftwareModel,
  invariants: readonly Invariant[],
  profile: InvariantProfile,
  options: ProbePlanOptions = {},
): readonly ProbeTask[] {
  assert(profile.version === 1, "probe profile must be valid");
  const policy = profile.explorationPolicy;
  const breadthDepthBudget = Math.max(1, Math.min(64_000, policy.breadth * policy.depth * 4));
  const maxProbes = Math.min(
    options.maxProbes ?? policy.maxProbes,
    128,
    breadthDepthBudget,
  );
  const maxActions = Math.min(
    120,
    Math.max(1, options.maxActions ?? breadthDepthBudget),
  );
  return planProbes(model, invariants, {
    maxProbes,
    maxActions,
    riskWeights: options.riskWeights ?? policy.riskWeights,
    actionWeights: options.actionWeights ?? policy.actionWeights,
  });
}


export interface InvariantCoverageGap {
  readonly invariantId: string;
  readonly provenance: string;
  readonly reason: string;
  readonly statement: string;
}

export function invariantCoverageGaps(
  invariants: readonly Invariant[],
  evaluations: readonly import("./eval.ts").InvariantEvaluationResult[],
): readonly InvariantCoverageGap[] {
  assert(invariants.length <= 256, "coverage gap invariants bounded");
  assert(evaluations.length <= 256, "coverage gap evaluations bounded");
  const evaluationById = new Map(evaluations.map((item) => [item.invariantId, item]));
  const gaps: InvariantCoverageGap[] = [];
  for (const invariant of invariants) {
    if (gaps.length >= 64) break;
    if (invariant.validationStatus === "held" || invariant.validationStatus === "falsified") {
      continue;
    }
    const evaluation = evaluationById.get(invariant.id);
    if (evaluation !== undefined && evaluation.status === "held") continue;
    if (evaluation !== undefined && evaluation.status === "falsified") continue;
    const reason = evaluation === undefined
      ? "not evaluated at runtime"
      : evaluation.status === "unverifiable"
        ? evaluation.reason
        : "not exercised by an applied probe";
    gaps.push({
      invariantId: invariant.id,
      provenance: invariant.provenance,
      reason: reason.slice(0, 200),
      statement: invariant.statement.slice(0, 200),
    });
  }
  const sourceFirst = gaps.sort((left, right) => {
    const leftSource = left.provenance === "source" || left.provenance === "diff" ||
      left.provenance === "database";
    const rightSource = right.provenance === "source" || right.provenance === "diff" ||
      right.provenance === "database";
    if (leftSource !== rightSource) return leftSource ? -1 : 1;
    return left.invariantId.localeCompare(right.invariantId);
  });
  assert(sourceFirst.length <= 64, "coverage gaps bounded");
  return sourceFirst;
}
