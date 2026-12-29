import { assert } from "../../manifest.ts";
import type { Capability } from "./model.ts";

export type MetamorphicPattern =
  | "permutation"
  | "inclusion"
  | "exclusion"
  | "ordering"
  | "filtering"
  | "pagination"
  | "rename"
  | "duplicate_submit"
  | "role_difference"
  | "mode_parity"
  | "api_ui";

export interface MetamorphicRelation {
  readonly id: string;
  readonly pattern: MetamorphicPattern;
  readonly templateId: string;
  readonly description: string;
  readonly transformation: string;
  readonly expectation: string;
  readonly requiredCapabilities: readonly string[];
  readonly optionalCapabilities: readonly string[];
}

export const METAMORPHIC_RELATIONS: readonly MetamorphicRelation[] = [
  {
    id: "metamorphic.query.permutation",
    pattern: "permutation",
    templateId: "metamorphic.input_permutation",
    description: "Permuting input order preserves semantic result.",
    transformation: "Shuffle the order of equivalent input records.",
    expectation: "Set membership and aggregate values stay equal.",
    requiredCapabilities: ["query"],
    optionalCapabilities: [],
  },
  {
    id: "metamorphic.query.inclusion",
    pattern: "inclusion",
    templateId: "metamorphic.filtering",
    description: "Filtering returns a subset of the baseline collection.",
    transformation: "Apply one filter to the baseline query.",
    expectation: "Every filtered row exists in the baseline result.",
    requiredCapabilities: ["query"],
    optionalCapabilities: ["control.filter"],
  },
  {
    id: "metamorphic.query.exclusion",
    pattern: "exclusion",
    templateId: "metamorphic.inclusion_exclusion",
    description: "Adding and removing a filter restores the baseline.",
    transformation: "Add a filter then clear it.",
    expectation: "Cleared result matches the original query.",
    requiredCapabilities: ["query"],
    optionalCapabilities: ["control.filter"],
  },
  {
    id: "metamorphic.query.ordering",
    pattern: "ordering",
    templateId: "metamorphic.ordering",
    description: "Sorting changes order without changing membership.",
    transformation: "Apply ascending sort to the result list.",
    expectation: "Sorted row set equals the original row set and order is monotonic.",
    requiredCapabilities: ["query"],
    optionalCapabilities: ["control.sort"],
  },
  {
    id: "metamorphic.query.filtering",
    pattern: "filtering",
    templateId: "metamorphic.filtering",
    description: "Conjunction of filters narrows results.",
    transformation: "Add a second filter to an existing filter.",
    expectation: "The result is a subset of the single-filter result.",
    requiredCapabilities: ["query"],
    optionalCapabilities: ["control.filter"],
  },
  {
    id: "metamorphic.query.pagination",
    pattern: "pagination",
    templateId: "metamorphic.pagination",
    description: "Pages partition the full result.",
    transformation: "Read consecutive pages at fixed page size.",
    expectation: "Concatenated pages equal the unpaginated sequence.",
    requiredCapabilities: ["query"],
    optionalCapabilities: ["control.pagination"],
  },
  {
    id: "metamorphic.operation.rename",
    pattern: "rename",
    templateId: "metamorphic.rename_propagation",
    description: "Renaming an entity propagates to views.",
    transformation: "Rename an existing entity and inspect list and detail views.",
    expectation: "All views render the new name consistently.",
    requiredCapabilities: ["operation"],
    optionalCapabilities: ["operation.update"],
  },
  {
    id: "metamorphic.operation.duplicate_submit",
    pattern: "duplicate_submit",
    templateId: "metamorphic.duplicate_submit",
    description: "Repeated submission is idempotent or rejected.",
    transformation: "Submit the same operation twice.",
    expectation: "Only one persisted effect occurs or the duplicate is rejected.",
    requiredCapabilities: ["operation"],
    optionalCapabilities: ["control.submit"],
  },
  {
    id: "metamorphic.role.difference",
    pattern: "role_difference",
    templateId: "metamorphic.role_difference",
    description: "Roles differ only where authorization differs.",
    transformation: "Run the same flow as two declared roles.",
    expectation: "Unauthorized actions are denied and shared actions agree.",
    requiredCapabilities: ["role"],
    optionalCapabilities: [],
  },
  {
    id: "metamorphic.mode.parity",
    pattern: "mode_parity",
    templateId: "metamorphic.mode_parity",
    description: "Modes preserve shared behavior.",
    transformation: "Compare the same API path across two modes.",
    expectation: "Shared fields agree unless the mode explicitly differs.",
    requiredCapabilities: ["api"],
    optionalCapabilities: [],
  },
  {
    id: "metamorphic.api_ui.agreement",
    pattern: "api_ui",
    templateId: "metamorphic.api_ui_agreement",
    description: "API state agrees with rendered state.",
    transformation: "Compare an API response field with the rendered value.",
    expectation: "Rendered and API values agree.",
    requiredCapabilities: ["api", "query"],
    optionalCapabilities: [],
  },
];

export function metamorphicRelationById(id: string): MetamorphicRelation | null {
  assert(id.length > 0, "metamorphic lookup needs an id");
  return METAMORPHIC_RELATIONS.find((relation) => relation.id === id) ?? null;
}

export function capabilitySatisfies(capability: Capability, required: string): boolean {
  assert(capability.id.length > 0 && required.length > 0, "capability match needs names");
  return capability.id === required || capability.kind === required ||
    capability.id.startsWith(`${required}.`) || capability.id.endsWith(`.${required}`);
}

export function metamorphicApplicable(
  relation: MetamorphicRelation,
  capabilities: readonly Capability[],
): boolean {
  assert(relation.id.length > 0, "relation must have an id");
  assert(Array.isArray(capabilities), "capabilities must be an array");
  if (relation.requiredCapabilities.length === 0) return true;
  return relation.requiredCapabilities.every((required) =>
    capabilities.some((capability) => capabilitySatisfies(capability, required))
  );
}

export function applicableMetamorphicRelations(
  capabilities: readonly Capability[],
): readonly MetamorphicRelation[] {
  assert(capabilities.length <= 256, "capability list must be bounded");
  const applicable = METAMORPHIC_RELATIONS.filter((relation) =>
    metamorphicApplicable(relation, capabilities)
  );
  assert(applicable.length <= METAMORPHIC_RELATIONS.length, "applicable relations bounded");
  return applicable;
}

export function metamorphicFromCapability(
  capability: Capability,
  modelCapabilities: readonly Capability[],
): readonly MetamorphicRelation[] {
  assert(capability.id.length > 0, "capability must have an id");
  assert(modelCapabilities.length <= 256, "model capabilities must be bounded");
  const matching = METAMORPHIC_RELATIONS.filter((relation) =>
    relation.requiredCapabilities.some((required) =>
      capabilitySatisfies(capability, required)
    ) && metamorphicApplicable(relation, modelCapabilities)
  );
  assert(matching.length <= METAMORPHIC_RELATIONS.length, "matching relations bounded");
  return matching;
}
