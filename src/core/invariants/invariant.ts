import { assert } from "../../manifest.ts";
import type { ArmScope } from "./model.ts";
import type { Expression, TemporalFormula } from "./expression.ts";
import {
  INVARIANT_ID_CHARS_MAX,
  INVARIANT_PROBE_ACTIONS_MAX,
  INVARIANT_SOURCE_REFS_MAX,
  INVARIANT_STATEMENT_CHARS_MAX,
  INVARIANT_SYMBOLS_MAX,
  INVARIANT_TITLE_CHARS_MAX,
} from "./limits.ts";

export const INVARIANT_KINDS = [
  "universal_runtime",
  "contract",
  "schema",
  "field",
  "collection",
  "operation",
  "transition",
  "temporal",
  "metamorphic",
  "differential",
  "role_security",
  "visual_layout",
  "inferred_observed",
] as const;
export type InvariantKind = (typeof INVARIANT_KINDS)[number];

export const INVARIANT_SCOPES = [
  "global",
  "entity",
  "field",
  "operation",
  "transition",
  "query",
  "role",
  "view",
  "viewport",
] as const;
export type InvariantScope = (typeof INVARIANT_SCOPES)[number];

export const INVARIANT_PROVENANCES = [
  "brief",
  "external_spec",
  "schema",
  "source",
  "diff",
  "DOM",
  "network",
  "trace",
  "differential",
  "database",
  "profile",
  "user_contract",
  "template_pack",
  "universal_runtime",
] as const;
export type InvariantProvenance = (typeof INVARIANT_PROVENANCES)[number];

export const INVARIANT_CONFIDENCES = ["confirmed", "supported", "hypothesis"] as const;
export type InvariantConfidence = (typeof INVARIANT_CONFIDENCES)[number];

export const VALIDATION_STATUSES = [
  "untested",
  "planned",
  "held",
  "falsified",
  "quarantined",
] as const;
export type InvariantValidationStatus = (typeof VALIDATION_STATUSES)[number];

export const INVARIANT_ORACLE_KINDS = [
  "detector",
  "layout_issue",
  "expression",
  "temporal",
  "legacy",
] as const;
export type InvariantOracleKind = (typeof INVARIANT_ORACLE_KINDS)[number];

export const DETECTOR_KIND_NAMES = [
  "any",
  "page_error",
  "console_error",
  "http_5xx",
  "http_4xx",
  "request_failure",
] as const;
export type InvariantDetectorKind = (typeof DETECTOR_KIND_NAMES)[number];

export interface AppliesWhen {
  readonly allCapabilities: readonly string[];
  readonly anyCapabilities: readonly string[];
  readonly noneCapabilities: readonly string[];
  readonly requiredSymbols: readonly string[];
  readonly responsive: boolean | null;
}

export interface InvariantProbeAction {
  readonly kind:
    | "snapshot"
    | "click"
    | "type"
    | "press"
    | "navigate"
    | "scroll"
    | "resize"
    | "back"
    | "reload"
    | "http"
    | "shell";
  readonly target: string | null;
  readonly value: string | null;
  readonly width: number | null;
  readonly height: number | null;
}

export interface InvariantProbe {
  readonly strategy: string;
  readonly navigate: string | null;
  readonly actions: readonly InvariantProbeAction[];
  readonly inputRequirements: readonly string[];
  readonly shrinkHints: readonly string[];
}

export type InvariantOracle =
  | {
      readonly kind: "detector";
      readonly detector: InvariantDetectorKind;
      readonly tolerance: number | null;
    }
  | {
      readonly kind: "layout_issue";
      readonly warning: string | null;
      readonly tolerance: number | null;
    }
  | {
      readonly kind: "expression";
      readonly tolerance: number | null;
    }
  | {
      readonly kind: "temporal";
      readonly tolerance: number | null;
    }
  | {
      readonly kind: "legacy";
      readonly legacyKind: string;
      readonly tolerance: number | null;
    };

export interface Invariant {
  readonly id: string;
  readonly title: string;
  readonly kind: InvariantKind;
  readonly scope: InvariantScope;
  readonly statement: string;
  readonly formula: Expression | null;
  readonly temporal: TemporalFormula | null;
  readonly appliesWhen: AppliesWhen;
  readonly provenance: InvariantProvenance;
  readonly confidence: InvariantConfidence;
  readonly validationStatus: InvariantValidationStatus;
  readonly armVisibility: ArmScope;
  readonly probe: InvariantProbe;
  readonly oracle: InvariantOracle;
  readonly cost: { readonly actions: number; readonly tokens: number };
  readonly version: string;
  readonly templateId: string;
  readonly templatePack: string;
  readonly profileId: string;
  readonly profileRevision: string;
  readonly profileHash: string | null;
  readonly sourceRefs: readonly string[];
  readonly symbols: readonly string[];
  readonly tags: readonly string[];
}

export interface InvariantValidationResult {
  readonly accepted: readonly Invariant[];
  readonly rejected: readonly { readonly id: string; readonly reason: string }[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,79}$/;

export function emptyAppliesWhen(): AppliesWhen {
  const applies: AppliesWhen = {
    allCapabilities: [],
    anyCapabilities: [],
    noneCapabilities: [],
    requiredSymbols: [],
    responsive: null,
  };
  assert(applies.allCapabilities.length === 0, "empty applicability has no capabilities");
  return applies;
}

export function probeAction(
  kind: InvariantProbeAction["kind"],
  options?: {
    readonly target?: string | null;
    readonly value?: string | null;
    readonly width?: number | null;
    readonly height?: number | null;
  },
): InvariantProbeAction {
  assert(kind.length > 0, "probe action needs a kind");
  const action: InvariantProbeAction = {
    kind,
    target: options?.target ?? null,
    value: options?.value ?? null,
    width: options?.width ?? null,
    height: options?.height ?? null,
  };
  assert(action.kind === kind, "probe action kind must round-trip");
  return action;
}

export function makeProbe(input: {
  readonly strategy: string;
  readonly navigate?: string | null;
  readonly actions?: readonly InvariantProbeAction[];
  readonly inputRequirements?: readonly string[];
  readonly shrinkHints?: readonly string[];
}): InvariantProbe {
  assert(input.strategy.length > 0 && input.strategy.length <= 300, "probe strategy bounded");
  const actions = [...(input.actions ?? [])];
  if (actions.length > INVARIANT_PROBE_ACTIONS_MAX) {
    throw new Error(`probe has more than ${INVARIANT_PROBE_ACTIONS_MAX} actions`);
  }
  const probe: InvariantProbe = {
    strategy: input.strategy,
    navigate: input.navigate ?? null,
    actions,
    inputRequirements: [...(input.inputRequirements ?? [])],
    shrinkHints: [...(input.shrinkHints ?? [])],
  };
  assert(probe.actions.length <= INVARIANT_PROBE_ACTIONS_MAX, "probe actions bounded");
  assert(probe.shrinkHints.length <= 16, "probe shrink hints bounded");
  return probe;
}

export function makeInvariant(input: Omit<Invariant, "appliesWhen"> & {
  readonly appliesWhen?: Partial<AppliesWhen>;
}): Invariant {
  assert(input.id.length > 0 && input.id.length <= INVARIANT_ID_CHARS_MAX, "invariant id bounded");
  assert(ID_PATTERN.test(input.id), "invariant id must be a stable slug");
  assert(input.title.length > 0 && input.title.length <= INVARIANT_TITLE_CHARS_MAX, "title");
  assert(input.statement.length > 0, "invariant needs a statement");
  assert(
    input.statement.length <= INVARIANT_STATEMENT_CHARS_MAX,
    "invariant statement must stay bounded",
  );
  assert(INVARIANT_KINDS.includes(input.kind), "invariant kind must be declared");
  assert(INVARIANT_SCOPES.includes(input.scope), "invariant scope must be declared");
  assert(INVARIANT_PROVENANCES.includes(input.provenance), "invariant provenance declared");
  assert(INVARIANT_CONFIDENCES.includes(input.confidence), "invariant confidence declared");
  assert(VALIDATION_STATUSES.includes(input.validationStatus), "validation status declared");
  const applies = input.appliesWhen ?? {};
  const invariant: Invariant = {
    ...input,
    appliesWhen: {
      allCapabilities: [...(applies.allCapabilities ?? [])],
      anyCapabilities: [...(applies.anyCapabilities ?? [])],
      noneCapabilities: [...(applies.noneCapabilities ?? [])],
      requiredSymbols: [...(applies.requiredSymbols ?? [])],
      responsive: applies.responsive ?? null,
    },
    sourceRefs: [...input.sourceRefs].slice(0, INVARIANT_SOURCE_REFS_MAX),
    symbols: [...input.symbols].slice(0, INVARIANT_SYMBOLS_MAX),
    tags: [...input.tags].slice(0, 32),
  };
  assert(invariant.sourceRefs.length <= INVARIANT_SOURCE_REFS_MAX, "source refs bounded");
  assert(invariant.symbols.length <= INVARIANT_SYMBOLS_MAX, "invariant symbols bounded");
  assert(invariant.cost.actions >= 0 && invariant.cost.actions <= 120, "invariant action cost");
  assert(invariant.cost.tokens >= 0 && invariant.cost.tokens <= 100_000, "invariant token cost");
  return invariant;
}

export function invariantSymbolNames(invariant: Invariant): readonly string[] {
  assert(invariant.id.length > 0, "symbol extraction needs an invariant");
  return invariant.symbols;
}

export function invariantIsExecutable(invariant: Invariant): boolean {
  assert(invariant.id.length > 0, "executable check needs an invariant id");
  if (invariant.formula !== null || invariant.temporal !== null) return true;
  if (invariant.oracle.kind === "detector") return true;
  if (invariant.oracle.kind === "layout_issue") return true;
  if (invariant.oracle.kind === "legacy") return invariant.oracle.legacyKind.length > 0;
  return false;
}

export function invariantWithStatus(
  invariant: Invariant,
  validationStatus: InvariantValidationStatus,
  confidence?: InvariantConfidence,
): Invariant {
  assert(invariant.id.length > 0, "status update needs invariant id");
  assert(VALIDATION_STATUSES.includes(validationStatus), "status must be declared");
  const updated: Invariant = {
    ...invariant,
    validationStatus,
    confidence: confidence ?? invariant.confidence,
  };
  assert(updated.id === invariant.id, "status update must keep id");
  return updated;
}
