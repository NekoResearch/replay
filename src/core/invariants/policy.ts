import { assert } from "../../manifest.ts";
import type { DiscoveryArm } from "../arms.ts";
import type { ArmScope } from "./model.ts";
import {
  INVARIANT_PROVENANCES,
  type Invariant,
  type InvariantConfidence,
  type InvariantProvenance,
  type InvariantValidationStatus,
} from "./invariant.ts";

export class InvariantPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvariantPolicyError";
  }
}

export interface ProvenancePolicy {
  readonly blackBox: boolean;
  readonly whiteBox: boolean;
  readonly defaultConfidence: InvariantConfidence;
  readonly traceOnly: boolean;
  readonly sourceDerived: boolean;
  readonly defaultVisibility: ArmScope;
}

export const PROVENANCE_POLICIES: Readonly<Record<InvariantProvenance, ProvenancePolicy>> = {
  brief: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "confirmed",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  external_spec: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  schema: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  source: {
    blackBox: false,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: true,
    defaultVisibility: "white-box",
  },
  diff: {
    blackBox: false,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: true,
    defaultVisibility: "white-box",
  },
  DOM: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  network: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  trace: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "hypothesis",
    traceOnly: true,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  differential: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  database: {
    blackBox: false,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: true,
    defaultVisibility: "white-box",
  },
  profile: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  user_contract: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "confirmed",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  template_pack: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
  universal_runtime: {
    blackBox: true,
    whiteBox: true,
    defaultConfidence: "supported",
    traceOnly: false,
    sourceDerived: false,
    defaultVisibility: "both",
  },
};

function assertProvenance(provenance: string): InvariantProvenance {
  if (!INVARIANT_PROVENANCES.includes(provenance as InvariantProvenance)) {
    throw new InvariantPolicyError(`unknown invariant provenance: ${provenance}`);
  }
  assert(INVARIANT_PROVENANCES.includes(provenance as InvariantProvenance), "provenance exists");
  return provenance as InvariantProvenance;
}

export function provenancePolicy(provenance: InvariantProvenance): ProvenancePolicy {
  assert(provenance.length > 0, "provenance must not be empty");
  const checked = assertProvenance(provenance);
  const policy = PROVENANCE_POLICIES[checked];
  assert(policy !== undefined, "provenance policy must exist");
  assert(policy.defaultVisibility.length > 0, "provenance policy must set visibility");
  return policy;
}

export function isProvenanceAdmissible(
  provenance: InvariantProvenance,
  arm: DiscoveryArm,
): boolean {
  assert(provenance.length > 0, "provenance must not be empty");
  assert(arm === "black-box" || arm === "white-box", "arm must be declared");
  const policy = provenancePolicy(provenance);
  return arm === "black-box" ? policy.blackBox : policy.whiteBox;
}

export function armVisibilityFor(provenance: InvariantProvenance): ArmScope {
  const policy = provenancePolicy(provenance);
  assert(policy !== undefined, "visibility policy must exist");
  assert(policy.defaultVisibility === "both" || policy.defaultVisibility === "white-box",
    "visibility must be supported");
  return policy.defaultVisibility;
}

export function defaultConfidenceFor(provenance: InvariantProvenance): InvariantConfidence {
  const policy = provenancePolicy(provenance);
  assert(policy !== undefined, "default confidence policy must exist");
  const confidence = policy.defaultConfidence;
  assert(confidence.length > 0, "default confidence must exist");
  return confidence;
}

export function isTraceOnly(provenance: InvariantProvenance): boolean {
  assert(provenance.length > 0, "trace-only provenance must not be empty");
  const policy = provenancePolicy(provenance);
  assert(policy !== undefined, "trace-only policy must exist");
  return policy.traceOnly;
}

export function isSourceDerived(provenance: InvariantProvenance): boolean {
  assert(provenance.length > 0, "source-derived provenance must not be empty");
  const policy = provenancePolicy(provenance);
  assert(policy !== undefined, "source-derived policy must exist");
  return policy.sourceDerived;
}

export function invariantVisibleToArm(
  invariant: Invariant,
  arm: DiscoveryArm,
): boolean {
  assert(invariant.id.length > 0, "invariant visibility needs id");
  assert(invariant.armVisibility.length > 0, "invariant visibility needs arm scope");
  assert(arm === "black-box" || arm === "white-box", "invariant visibility needs arm");
  if (invariant.armVisibility === "both") {
    return isProvenanceAdmissible(invariant.provenance, arm);
  }
  if (invariant.armVisibility === "black-box") return arm === "black-box";
  return arm === "white-box";
}

export function filterInvariantsForArm(
  invariants: readonly Invariant[],
  arm: DiscoveryArm,
): Invariant[] {
  assert(Array.isArray(invariants), "filter needs invariant array");
  assert(arm === "black-box" || arm === "white-box", "filter needs valid arm");
  const visible = invariants.filter((invariant) => invariantVisibleToArm(invariant, arm));
  assert(visible.length <= invariants.length, "filtered invariants cannot grow");
  return visible;
}

export function assertInvariantAdmissible(invariant: Invariant, arm: DiscoveryArm): void {
  assert(invariant.id.length > 0, "admissibility check needs invariant id");
  if (arm === "black-box" && isSourceDerived(invariant.provenance)) {
    throw new InvariantPolicyError(
      `black-box invariant ${invariant.id} cannot use ${invariant.provenance} provenance`,
    );
  }
  if (!invariantVisibleToArm(invariant, arm)) {
    throw new InvariantPolicyError(`invariant ${invariant.id} is not visible to ${arm}`);
  }
  const allowed = isProvenanceAdmissible(invariant.provenance, arm);
  assert(allowed, "admissible invariant must pass provenance policy");
}

export interface FindingPolicyDecision {
  readonly allowed: boolean;
  readonly requiresFreshConfirmation: boolean;
  readonly reason: string;
}

export function findingPolicyForInvariant(
  invariant: Invariant,
  arm: DiscoveryArm,
): FindingPolicyDecision {
  assert(invariant.id.length > 0, "finding policy needs invariant id");
  if (!invariantVisibleToArm(invariant, arm) ||
    !isProvenanceAdmissible(invariant.provenance, arm)) {
    return {
      allowed: false,
      requiresFreshConfirmation: false,
      reason: `invariant ${invariant.id} provenance is not admissible for ${arm}`,
    };
  }
  if (invariant.validationStatus === "quarantined") {
    return {
      allowed: false,
      requiresFreshConfirmation: false,
      reason: `invariant ${invariant.id} is quarantined`,
    };
  }
  if (invariant.validationStatus === "falsified") {
    return {
      allowed: true,
      requiresFreshConfirmation: true,
      reason: "falsified invariant requires fresh confirmation",
    };
  }
  const confirmation = invariant.tags.find((tag) => tag.startsWith("confirmation:"));
  if (confirmation === "confirmation:strict" || confirmation === "confirmation:fresh-only") {
    return {
      allowed: true,
      requiresFreshConfirmation: true,
      reason: "profile template pack requires fresh deterministic confirmation",
    };
  }
  const policy = provenancePolicy(invariant.provenance);
  const confidence = invariant.confidence;
  if (policy.traceOnly || confidence === "hypothesis") {
    return {
      allowed: true,
      requiresFreshConfirmation: true,
      reason: "hypothesis requires fresh deterministic confirmation",
    };
  }
  if (invariant.provenance === "user_contract" || invariant.provenance === "brief") {
    return {
      allowed: true,
      requiresFreshConfirmation: true,
      reason: "contract still requires deterministic fresh reproduction",
    };
  }
  return {
    allowed: true,
    requiresFreshConfirmation: false,
    reason: "supported invariant may be confirmed by fresh reproduction",
  };
}

export function provenanceCanPromote(
  current: InvariantProvenance,
  support: InvariantProvenance,
): boolean {
  assert(isProvenanceAdmissible(current, "white-box") || current === "source", "current valid");
  assert(support.length > 0, "support provenance must exist");
  if (current === "trace") {
    return !isTraceOnly(support) && support !== "source" && support !== "diff" &&
      support !== "database";
  }
  if (current === "template_pack") {
    return support === "brief" || support === "schema" || support === "network" ||
      support === "user_contract" || support === "external_spec";
  }
  return false;
}

export function statusAllowsConfirmation(status: InvariantValidationStatus): boolean {
  assert(status.length > 0, "validation status must exist");
  return status !== "falsified" && status !== "quarantined";
}
