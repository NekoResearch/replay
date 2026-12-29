import { assert } from "../../manifest.ts";
import type { DiscoveryArm } from "../arms.ts";
import {
  evaluatePredicate,
  evaluateTemporalFormula,
  type DataValue,
} from "./expression.ts";
import {
  invariantIsExecutable,
  invariantWithStatus,
  type Invariant,
  type InvariantConfidence,
  type InvariantValidationResult,
} from "./invariant.ts";
import {
  capabilitySatisfies,
  type Capability,
  type SoftwareModel,
  type SymbolObservation,
} from "./model.ts";
import {
  defaultConfidenceFor,
  findingPolicyForInvariant,
  invariantVisibleToArm,
  isProvenanceAdmissible,
  isTraceOnly,
} from "./policy.ts";
import { validateObservationSymbols } from "./eval.ts";

export interface ValidationContext {
  readonly model: SoftwareModel;
  readonly arm: DiscoveryArm;
  readonly observations?: readonly SymbolObservation[];
}

function invariantCollation(invariant: Invariant): string | null {
  assert(invariant.id.length > 0, "collation lookup needs invariant");
  for (const tag of invariant.tags.slice(0, 32)) {
    if (tag.startsWith("collation:")) return tag.slice("collation:".length) || null;
  }
  return null;
}

function modelCapabilities(model: SoftwareModel): readonly Capability[] {
  assert(model.version === 1, "capability set needs model");
  const ids = new Set(model.capabilities.map((capability) => capability.id));
  assert(ids.size === model.capabilities.length, "capability ids must be unique");
  return model.capabilities;
}

function availableSymbolSet(
  model: SoftwareModel,
  observations: readonly SymbolObservation[],
): ReadonlySet<string> {
  assert(model.version === 1, "symbol set needs model");
  const names = new Set(model.symbols
    .filter((symbol) => symbol.value !== null)
    .map((symbol) => symbol.name));
  for (const observation of observations.slice(0, 8)) {
    for (const name of Object.keys(observation.symbols)) names.add(name);
  }
  assert(names.size <= 1_000, "available symbol names bounded");
  return names;
}

function hasCapability(
  capabilities: readonly Capability[],
  required: string,
): boolean {
  assert(required.length > 0, "required capability must not be empty");
  return capabilities.some((capability) => capabilitySatisfies(capability, required));
}

function applicabilityReason(
  invariant: Invariant,
  capabilities: readonly Capability[],
  availableSymbols: ReadonlySet<string>,
): string | null {
  assert(invariant.id.length > 0, "applicability check needs invariant");
  assert(capabilities.length <= 256, "applicability capability list must be bounded");
  for (const required of invariant.appliesWhen.allCapabilities) {
    if (!hasCapability(capabilities, required)) return `missing capability ${required}`;
  }
  for (const required of invariant.appliesWhen.requiredSymbols) {
    if (!availableSymbols.has(required)) return `missing required symbol ${required}`;
  }
  if (invariant.appliesWhen.anyCapabilities.length > 0 &&
    !invariant.appliesWhen.anyCapabilities.some((id) => hasCapability(capabilities, id))) {
    return "no matching any-capability";
  }
  for (const forbidden of invariant.appliesWhen.noneCapabilities) {
    if (hasCapability(capabilities, forbidden)) return `excluded capability ${forbidden}`;
  }
  if (invariant.appliesWhen.responsive === true &&
    !hasCapability(capabilities, "responsive")) {
    return "responsive capability is absent";
  }
  return null;
}

function clampConfidence(invariant: Invariant): InvariantConfidence {
  assert(invariant.id.length > 0, "confidence clamp needs invariant id");
  if (isTraceOnly(invariant.provenance)) {
    assert(invariant.confidence === "confirmed" || invariant.confidence === "supported" ||
      invariant.confidence === "hypothesis", "confidence must be valid");
    return "hypothesis";
  }
  const maximum = defaultConfidenceFor(invariant.provenance);
  if (maximum === "confirmed") return invariant.confidence;
  if (maximum === "supported" && invariant.confidence === "confirmed") return "supported";
  if (maximum === "hypothesis") return "hypothesis";
  assert(maximum.length > 0, "maximum confidence must exist");
  return invariant.confidence;
}

function formulaKey(invariant: Invariant): string | null {
  assert(invariant.id.length > 0, "formula key needs invariant");
  if (invariant.formula === null && invariant.temporal === null) return null;
  return JSON.stringify({ formula: invariant.formula, temporal: invariant.temporal });
}

function crossValidate(
  invariants: readonly Invariant[],
): { readonly accepted: Invariant[]; readonly rejected: InvariantValidationResult["rejected"] } {
  assert(Array.isArray(invariants), "cross validation needs invariant array");
  const independentKeys = new Set<string>();
  for (const invariant of invariants) {
    if (isProvenanceAdmissible(invariant.provenance, "black-box") &&
      invariant.provenance !== "trace" && !isTraceOnly(invariant.provenance)) {
      const key = formulaKey(invariant);
      if (key !== null) independentKeys.add(key);
    }
  }
  const accepted: Invariant[] = [];
  for (const invariant of invariants) {
    const key = formulaKey(invariant);
    const corroborated = isTraceOnly(invariant.provenance) && key !== null &&
      independentKeys.has(key);
    if (isTraceOnly(invariant.provenance) && !corroborated) {
      const status = invariant.validationStatus === "falsified" ||
        invariant.validationStatus === "quarantined"
        ? invariant.validationStatus
        : "untested";
      accepted.push(invariantWithStatus(invariant, status, "hypothesis"));
      continue;
    }
    if (corroborated) {
      accepted.push(invariantWithStatus(invariant, "held", "supported"));
      continue;
    }
    accepted.push(invariantWithStatus(invariant, invariant.validationStatus,
      clampConfidence(invariant)));
  }
  assert(accepted.length === invariants.length, "cross validation must preserve count");
  return { accepted, rejected: [] };
}

function validateAgainstObservations(
  invariant: Invariant,
  observations: readonly SymbolObservation[],
): Invariant {
  assert(invariant.id.length > 0, "observation validation needs invariant id");
  if (observations.length === 0) return invariant;
  if (invariant.formula !== null) {
    const last = observations[observations.length - 1];
    if (last === undefined) return invariant;
    const result = evaluatePredicate(invariant.formula, {
      symbols: last.symbols,
      tolerance: invariant.oracle.tolerance,
      collation: invariantCollation(invariant),
    });
    if (result.status === "true") {
      return invariantWithStatus(invariant, "held", clampConfidence(invariant));
    }
    if (result.status === "false") {
      return invariantWithStatus(invariant, "falsified", clampConfidence(invariant));
    }
    return invariant;
  }
  if (invariant.temporal !== null) {
    const result = evaluateTemporalFormula(invariant.temporal,
      observations.map((observation) => ({
        symbols: observation.symbols,
        tolerance: invariant.oracle.tolerance,
        collation: invariantCollation(invariant),
        stateId: observation.stateId,
      })));
    if (result.status === "true") {
      return invariantWithStatus(invariant, "held", clampConfidence(invariant));
    }
    if (result.status === "false") {
      return invariantWithStatus(invariant, "falsified", clampConfidence(invariant));
    }
  }
  return invariant;
}

export function validateInvariants(
  candidates: readonly Invariant[],
  context: ValidationContext,
): InvariantValidationResult {
  assert(candidates.length <= 512, "candidate invariant list must be bounded");
  assert(context.model.version === 1, "validation context needs model");
  const capabilities = modelCapabilities(context.model);
  const observations = (context.observations ?? []).slice(0, 500);
  const availableSymbols = availableSymbolSet(context.model, observations);
  const acceptedCandidates: Invariant[] = [];
  const rejected: Array<{ readonly id: string; readonly reason: string }> = [];
  const skipped: Array<{ readonly id: string; readonly reason: string }> = [];
  const ids = new Set<string>();
  for (const candidate of candidates) {
    if (ids.has(candidate.id)) {
      rejected.push({ id: candidate.id, reason: "duplicate invariant id" });
      continue;
    }
    ids.add(candidate.id);
    if (!isProvenanceAdmissible(candidate.provenance, context.arm) ||
      !invariantVisibleToArm(candidate, context.arm)) {
      rejected.push({ id: candidate.id, reason: `provenance not admissible for ${context.arm}` });
      continue;
    }
    const gate = findingPolicyForInvariant(candidate, context.arm);
    if (!gate.allowed) {
      rejected.push({ id: candidate.id, reason: gate.reason });
      continue;
    }
    const reason = applicabilityReason(candidate, capabilities, availableSymbols);
    if (reason !== null) {
      skipped.push({ id: candidate.id, reason });
      continue;
    }
    if (!invariantIsExecutable(candidate)) {
      rejected.push({ id: candidate.id, reason: "invariant has no executable predicate" });
      continue;
    }
    const planned = invariantWithStatus(candidate, "planned", clampConfidence(candidate));
    acceptedCandidates.push(validateAgainstObservations(planned, observations));
  }
  const crossed = crossValidate(acceptedCandidates);
  for (const invariant of crossed.accepted) {
    if (invariant.validationStatus === "falsified" && isTraceOnly(invariant.provenance)) {
      rejected.push({ id: invariant.id, reason: "contradicted by observed values" });
    }
  }
  const accepted = crossed.accepted.filter((invariant) =>
    invariant.validationStatus !== "falsified" || !isTraceOnly(invariant.provenance)
  );
  assert(accepted.length <= candidates.length, "accepted invariants cannot exceed input");
  assert(rejected.length + skipped.length + accepted.length <= candidates.length * 2,
    "validation accounting must stay bounded");
  return { accepted, rejected: [...rejected, ...crossed.rejected], skipped };
}

export interface InvariantSetEvaluation {
  readonly invariant: Invariant;
  readonly status: "held" | "falsified" | "unverifiable";
  readonly reason: string;
}

function statusFromTemporal(status: string): "held" | "falsified" | "unverifiable" {
  assert(status.length > 0, "temporal status must exist");
  if (status === "unverifiable") return "unverifiable";
  return status === "true" ? "held" : "falsified";
}

function evaluateSetObservation(
  invariant: Invariant,
  observations: readonly SymbolObservation[],
): InvariantSetEvaluation {
  assert(invariant.id.length > 0, "set evaluation needs invariant id");
  if (!invariantIsExecutable(invariant)) {
    return { invariant, status: "unverifiable", reason: "no executable predicate" };
  }
  const last = observations[observations.length - 1];
  if (invariant.formula !== null) {
    if (last === undefined) {
      return { invariant, status: "unverifiable", reason: "no observation available" };
    }
    const evaluated = evaluatePredicate(invariant.formula, {
      symbols: last.symbols,
      tolerance: invariant.oracle.tolerance,
      collation: invariantCollation(invariant),
    });
    return {
      invariant,
      status: statusFromTemporal(evaluated.status),
      reason: evaluated.reason,
    };
  }
  if (invariant.temporal !== null) {
    const evaluated = evaluateTemporalFormula(invariant.temporal,
      observations.map((observation) => ({
        symbols: observation.symbols,
        tolerance: invariant.oracle.tolerance,
        collation: invariantCollation(invariant),
        stateId: observation.stateId,
      })));
    return {
      invariant,
      status: statusFromTemporal(evaluated.status),
      reason: evaluated.reason,
    };
  }
  if (last === undefined) {
    return { invariant, status: "unverifiable", reason: "no observation available" };
  }
  if (invariant.oracle.kind === "detector") {
    const detector = invariant.oracle.detector;
    const matched = detector === "any"
      ? last.detectorKinds.length > 0
      : last.detectorKinds.includes(detector);
    return {
      invariant,
      status: matched ? "falsified" : "held",
      reason: matched ? `detector ${detector} observed` : "detector clean",
    };
  }
  if (invariant.oracle.kind === "layout_issue") {
    const warning = invariant.oracle.warning;
    const warningMatched = warning === null
      ? last.layoutWarnings.length > 0
      : last.layoutWarnings.some((item) => item.includes(warning));
    return {
      invariant,
      status: warningMatched ? "falsified" : "held",
      reason: warningMatched ? "layout warning observed" : "layout clean",
    };
  }
  return { invariant, status: "unverifiable", reason: "legacy oracle requires runtime execution" };
}

export function evaluateInvariantSet(
  invariants: readonly Invariant[],
  observations: readonly SymbolObservation[],
): readonly InvariantSetEvaluation[] {
  assert(invariants.length <= 512, "invariant set must be bounded");
  assert(observations.length <= 500, "invariant set observations must be bounded");
  const boundedObservations = observations.slice(0, 500);
  const output = invariants.map((invariant) =>
    evaluateSetObservation(invariant, boundedObservations)
  );
  assert(output.length === invariants.length, "invariant set evaluation must cover all inputs");
  return output;
}

export function validateObservationValues(
  observations: readonly SymbolObservation[],
): readonly SymbolObservation[] {
  assert(Array.isArray(observations), "observation validation needs array");
  assert(observations.length <= 100_000, "observation validation input bounded");
  const checked = observations.slice(0, 500).map((observation) => {
    validateObservationSymbols(observation);
    return observation;
  });
  assert(checked.length <= 500, "validated observations bounded");
  return checked;
}

export function symbolValueCount(symbols: Readonly<Record<string, DataValue>>): number {
  assert(typeof symbols === "object" && symbols !== null, "symbol map must be an object");
  assert(!Array.isArray(symbols), "symbol map must not be an array");
  const count = Object.keys(symbols).length;
  assert(count <= 500, "symbol map must stay bounded");
  return count;
}
