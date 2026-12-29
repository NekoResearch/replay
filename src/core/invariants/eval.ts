import { assert } from "../../manifest.ts";
import { evaluatePredicate, evaluateTemporalFormula, type DataValue } from "./expression.ts";
import {
  invariantIsExecutable,
  type Invariant,
  type InvariantValidationStatus,
} from "./invariant.ts";
import type { SymbolObservation } from "./model.ts";
import { SOFTWARE_MODEL_SYMBOLS_MAX, TEMPORAL_TRACE_LENGTH_MAX } from "./limits.ts";

export interface InvariantEvaluationResult {
  readonly invariantId: string;
  readonly status: "held" | "falsified" | "unverifiable" | "skipped";
  readonly reason: string;
  readonly failedIndex: number | null;
  readonly symbolsUsed: readonly string[];
}

export interface EvaluateInvariantInput {
  readonly observations: readonly SymbolObservation[];
  readonly applicable?: boolean;
}

function invariantCollation(invariant: Invariant): string | null {
  assert(invariant.id.length > 0, "collation lookup needs invariant");
  for (const tag of invariant.tags.slice(0, 32)) {
    if (tag.startsWith("collation:")) return tag.slice("collation:".length) || null;
  }
  return null;
}

function detectorFailed(
  invariant: Invariant,
  observation: SymbolObservation,
): { readonly failed: boolean; readonly reason: string } {
  assert(invariant.id.length > 0, "detector invariant needs id");
  assert(observation.detectorKinds.length <= 32, "detector kinds must be bounded");
  if (invariant.oracle.kind !== "detector") {
    return { failed: false, reason: "not a detector oracle" };
  }
  const detector = invariant.oracle.detector;
  if (detector === "any") {
    const failed = observation.detectorKinds.length > 0;
    return {
      failed,
      reason: failed
        ? `detector observed: ${observation.detectorKinds.slice(0, 4).join(", ")}`
        : "no detector issues observed",
    };
  }
  const failed = observation.detectorKinds.includes(detector);
  return {
    failed,
    reason: failed ? `detector ${detector} observed` : `detector ${detector} clean`,
  };
}

function layoutFailed(
  invariant: Invariant,
  observation: SymbolObservation,
): { readonly failed: boolean; readonly reason: string } {
  assert(invariant.id.length > 0, "layout invariant needs id");
  assert(observation.layoutWarnings.length <= 24, "layout warnings must be bounded");
  if (invariant.oracle.kind !== "layout_issue") {
    return { failed: false, reason: "not a layout oracle" };
  }
  const warning = invariant.oracle.warning;
  if (warning === null || warning.length === 0) {
    const failed = observation.layoutWarnings.length > 0;
    return {
      failed,
      reason: failed ? observation.layoutWarnings[0] ?? "layout warning observed" : "layout clean",
    };
  }
  const failed = observation.layoutWarnings.some((item) => item.includes(warning));
  return {
    failed,
    reason: failed ? `layout warning matched: ${warning}` : "layout warning not observed",
  };
}

export function validateObservationSymbols(observation: SymbolObservation): void {
  assert(observation.url.length > 0, "observation needs a URL");
  const keys = Object.keys(observation.symbols);
  if (keys.length > SOFTWARE_MODEL_SYMBOLS_MAX) {
    throw new Error(`observation has more than ${SOFTWARE_MODEL_SYMBOLS_MAX} symbols`);
  }
  assert(keys.length <= SOFTWARE_MODEL_SYMBOLS_MAX, "observation symbols must be bounded");
  assert(observation.layoutWarnings.length <= 24, "observation layout warnings bounded");
  assert(observation.detectorKinds.length <= 32, "observation detector kinds bounded");
  const serialized = JSON.stringify(observation.symbols);
  assert(serialized.length <= 200_000, "observation symbols must serialize within bounds");
}

function finalObservation(observations: readonly SymbolObservation[]): SymbolObservation | null {
  assert(Array.isArray(observations), "observation trace must be an array");
  assert(observations.length <= TEMPORAL_TRACE_LENGTH_MAX, "observation trace must be bounded");
  const last = observations[observations.length - 1];
  return last ?? null;
}

function evaluateDetectorOrLayout(
  invariant: Invariant,
  observation: SymbolObservation,
  symbolsUsed: readonly string[],
): InvariantEvaluationResult {
  assert(invariant.id.length > 0, "oracle evaluation needs invariant");
  if (invariant.oracle.kind === "detector") {
    const outcome = detectorFailed(invariant, observation);
    return {
      invariantId: invariant.id,
      status: outcome.failed ? "falsified" : "held",
      reason: outcome.reason,
      failedIndex: null,
      symbolsUsed: [...symbolsUsed],
    };
  }
  if (invariant.oracle.kind === "layout_issue") {
    const outcome = layoutFailed(invariant, observation);
    return {
      invariantId: invariant.id,
      status: outcome.failed ? "falsified" : "held",
      reason: outcome.reason,
      failedIndex: null,
      symbolsUsed: [...symbolsUsed],
    };
  }
  return {
    invariantId: invariant.id,
    status: "unverifiable",
    reason: "legacy oracle requires typed oracle execution",
    failedIndex: null,
    symbolsUsed: [...symbolsUsed],
  };
}

function unverifiableResult(
  invariant: Invariant,
  reason: string,
  symbolsUsed: readonly string[] = [],
): InvariantEvaluationResult {
  assert(invariant.id.length > 0, "unverifiable result needs invariant id");
  assert(reason.length > 0, "unverifiable result needs reason");
  return {
    invariantId: invariant.id,
    status: "unverifiable",
    reason,
    failedIndex: null,
    symbolsUsed: [...symbolsUsed],
  };
}

function evaluateFormulaInvariant(
  invariant: Invariant,
  observations: readonly SymbolObservation[],
): InvariantEvaluationResult {
  assert(invariant.formula !== null, "formula evaluation needs formula");
  const last = finalObservation(observations);
  if (last === null) {
    return unverifiableResult(invariant, "no observation available", invariant.symbols);
  }
  const evaluated = evaluatePredicate(invariant.formula, {
    symbols: last.symbols,
    tolerance: invariant.oracle.tolerance,
    collation: invariantCollation(invariant),
  });
  if (evaluated.status === "unverifiable") {
    return unverifiableResult(invariant, evaluated.reason, invariant.symbols);
  }
  const falsified = evaluated.status === "false";
  return {
    invariantId: invariant.id,
    status: falsified ? "falsified" : "held",
    reason: evaluated.reason,
    failedIndex: falsified ? observations.length - 1 : null,
    symbolsUsed: [...invariant.symbols],
  };
}

function evaluateTemporalInvariant(
  invariant: Invariant,
  observations: readonly SymbolObservation[],
): InvariantEvaluationResult {
  assert(invariant.temporal !== null, "temporal evaluation needs formula");
  const evaluated = evaluateTemporalFormula(invariant.temporal,
    observations.map((observation) => ({
      symbols: observation.symbols,
      tolerance: invariant.oracle.tolerance,
      collation: invariantCollation(invariant),
      stateId: observation.stateId,
    })));
  return {
    invariantId: invariant.id,
    status: evaluated.status === "unverifiable" ? "unverifiable" :
      evaluated.status === "false" ? "falsified" : "held",
    reason: evaluated.reason,
    failedIndex: evaluated.failedIndex,
    symbolsUsed: [...invariant.symbols],
  };
}

export function evaluateInvariant(
  invariant: Invariant,
  input: EvaluateInvariantInput,
): InvariantEvaluationResult {
  assert(invariant.id.length > 0, "evaluation needs invariant id");
  assert(input.observations.length <= TEMPORAL_TRACE_LENGTH_MAX, "trace length bounded");
  if (input.applicable === false) {
    return {
      invariantId: invariant.id,
      status: "skipped",
      reason: "invariant does not apply to this model",
      failedIndex: null,
      symbolsUsed: [],
    };
  }
  if (!invariantIsExecutable(invariant)) {
    return unverifiableResult(invariant, "invariant has no executable predicate");
  }
  if (invariant.formula !== null) {
    return evaluateFormulaInvariant(invariant, input.observations);
  }
  if (invariant.temporal !== null) {
    return evaluateTemporalInvariant(invariant, input.observations);
  }
  const last = finalObservation(input.observations);
  if (last === null) {
    return unverifiableResult(invariant, "no observation available for oracle");
  }
  return evaluateDetectorOrLayout(invariant, last, invariant.symbols);
}

export function evaluateInvariants(
  invariants: readonly Invariant[],
  input: EvaluateInvariantInput,
): readonly InvariantEvaluationResult[] {
  assert(invariants.length <= 512, "invariant evaluation set must be bounded");
  validateObservationSymbolsIfPresent(input.observations);
  const results = invariants.map((invariant) => evaluateInvariant(invariant, input));
  assert(results.length === invariants.length, "evaluation must cover every invariant");
  return results;
}

function validateObservationSymbolsIfPresent(observations: readonly SymbolObservation[]): void {
  assert(Array.isArray(observations), "observations must be an array");
  assert(observations.length <= 100_000, "observation list must be bounded");
  for (const observation of observations.slice(0, 32)) {
    validateObservationSymbols(observation);
  }
}

export function validationStatusFromEvaluation(
  result: InvariantEvaluationResult,
): InvariantValidationStatus {
  assert(result.invariantId.length > 0, "evaluation result needs invariant id");
  assert(typeof result.status === "string", "evaluation result status must be text");
  if (result.status === "held") return "held";
  if (result.status === "falsified") return "falsified";
  if (result.status === "skipped") return "quarantined";
  return "planned";
}

export function evaluationSymbolSummary(
  results: readonly InvariantEvaluationResult[],
): Readonly<Record<string, number>> {
  assert(Array.isArray(results), "evaluation summary needs results");
  assert(results.length <= 512, "evaluation summary result count must be bounded");
  const summary: Record<string, number> = { held: 0, falsified: 0, unverifiable: 0, skipped: 0 };
  for (const result of results) {
    summary[result.status] = (summary[result.status] ?? 0) + 1;
  }
  assert(Object.values(summary).reduce((sum, value) => sum + value, 0) === results.length,
    "evaluation summary must cover all results");
  return summary;
}

export function observationFromSymbols(
  symbols: Readonly<Record<string, DataValue>>,
  options?: {
    readonly url?: string;
    readonly title?: string;
    readonly stateId?: string | null;
    readonly roleId?: string | null;
    readonly layoutWarnings?: readonly string[];
    readonly detectorKinds?: readonly string[];
  },
): SymbolObservation {
  assert(typeof symbols === "object" && symbols !== null, "symbols must be object");
  assert(options?.url === undefined || options.url.length > 0, "observation URL must be valid");
  const observation: SymbolObservation = {
    url: options?.url ?? "http://localhost/",
    title: options?.title ?? "",
    viewport: null,
    stateId: options?.stateId ?? null,
    roleId: options?.roleId ?? null,
    symbols,
    layoutWarnings: [...(options?.layoutWarnings ?? [])],
    detectorKinds: [...(options?.detectorKinds ?? [])],
  };
  validateObservationSymbols(observation);
  return observation;
}
