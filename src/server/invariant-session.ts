import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert } from "../manifest.ts";
import type { DiscoveryArm } from "../core/arms.ts";
import {
  buildBlackBoxModel,
  buildWhiteBoxModel,
  deriveInvariantCandidates,
  deriveTraceInvariants,
  type SourceClaim,
} from "../core/invariants/derivation.ts";
import type { Invariant } from "../core/invariants/invariant.ts";
import {
  evaluationSymbolSummary,
  observationFromSymbols,
  type InvariantEvaluationResult,
} from "../core/invariants/eval.ts";
import {
  planProbesForProfile,
  type ProbeTask,
} from "../core/invariants/probe.ts";
import { validateInvariants } from "../core/invariants/validation.ts";
import type {
  BlackBoxEvidence,
  SoftwareModel,
  SymbolObservation,
} from "../core/invariants/model.ts";
import type { InvariantProfileBinding } from "../core/invariants/profile.ts";
import { renderInvariantCoverageSummary } from "../core/invariants/render.ts";
import type { RefereeReport } from "../verifier/verdict.ts";
import type { CandidateFinding } from "../verifier/findings.ts";
import type { Finding } from "./types.ts";
import type { BrowserSnapshot, SessionRecord, SourceContext } from "./types.ts";
import { extractSourceClaims } from "./spec-extractor.ts";

const MAX_INVARIANT_ARTIFACT_CHARS = 1_000_000;

export interface SessionInvariantContext {
  readonly model: SoftwareModel;
  readonly invariants: readonly Invariant[];
  readonly rejected: readonly { readonly id: string; readonly reason: string }[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
  readonly probes: readonly ProbeTask[];
  readonly binding: InvariantProfileBinding;
}

export function profileStamp(binding: InvariantProfileBinding): Record<string, unknown> {
  assert(binding.hash.length === 64, "profile stamp needs a hash");
  return {
    id: binding.id,
    revision: binding.revision,
    hash: binding.hash,
    source: binding.source,
  };
}

function coreSnapshot(
  snapshot: BrowserSnapshot,
): BlackBoxEvidence["snapshot"] {
  assert(snapshot.url.length > 0, "browser snapshot needs URL");
  assert(snapshot.elements.length <= 500, "browser snapshot elements bounded");
  return {
    url: snapshot.url,
    title: snapshot.title,
    elements: snapshot.elements.map((element) => ({
      ref: element.ref,
      role: element.role,
      label: element.label,
      detail: element.detail,
    })),
    text: snapshot.text,
    viewport: snapshot.viewport ?? null,
    layoutWarnings: [...(snapshot.layout ?? [])],
    symbols: { ...(snapshot.symbols ?? {}) },
  };
}

export interface InvariantRecordInput {
  readonly id: string;
  readonly targetId?: string | null;
  readonly targetName?: string | null;
  readonly targetDescription?: string | null;
  readonly targetUrl: string;
  readonly instruction: string;
  readonly source?: SourceContext | null;
  readonly verification?: {
    readonly revision: string;
    readonly base: string | null;
  } | null;
}

export interface PlanningInvariantInput {
  readonly binding: InvariantProfileBinding;
  readonly arm: DiscoveryArm;
  readonly targetId: string;
  readonly targetName: string | null;
  readonly targetDescription: string | null;
  readonly targetUrl: string;
  readonly instruction: string;
  readonly source: SourceContext | null;
  readonly revision: string | null;
  readonly base: string | null;
}

export function buildSessionInvariants(args: {
  readonly record: InvariantRecordInput;
  readonly binding: InvariantProfileBinding;
  readonly snapshot: BrowserSnapshot;
  readonly shellAvailable: boolean;
  readonly arm: DiscoveryArm;
}): SessionInvariantContext {
  const { record, binding, snapshot, arm } = args;
  const stamp = { id: binding.id, revision: binding.revision, hash: binding.hash };
  const evidence: BlackBoxEvidence = {
    targetId: record.targetId ?? record.id,
    targetName: record.targetName ?? "Target",
    targetDescription: record.targetDescription ?? null,
    targetUrl: snapshot.url || record.targetUrl,
    instruction: record.instruction,
    snapshot: coreSnapshot(snapshot),
    hasShell: args.shellAvailable,
  };
  const sourceClaims: SourceClaim[] = arm === "white-box"
    ? extractSourceClaims(record.source ?? null)
    : [];
  const model = arm === "white-box"
    ? buildWhiteBoxModel({
      blackBox: evidence,
      changedFiles: record.source?.changedFiles ?? [],
      diff: record.source?.diff ?? "",
      revision: record.source?.revision ?? record.verification?.revision ?? "HEAD",
      base: record.source?.baseBranch ?? record.verification?.base ?? null,
      claims: sourceClaims,
    }, binding.config, stamp)
    : buildBlackBoxModel(evidence, binding.config, stamp);
  const brief = `${record.targetDescription ?? ""}\n${record.instruction}`;
  const candidates = deriveInvariantCandidates({
    model,
    arm,
    brief,
    instruction: record.instruction,
    profile: binding.config,
    profileHash: binding.hash,
    sourceClaims,
  });
  const initialObservation = observationFromSymbols({ ...(snapshot.symbols ?? {}) }, {
    url: snapshot.url,
    title: snapshot.title,
    stateId: "state.initial",
    layoutWarnings: (snapshot.layout ?? []).slice(0, 24),
  });
  const validation = validateInvariants(candidates, {
    model,
    arm,
    observations: [initialObservation],
  });
  const probes = planProbesForProfile(model, validation.accepted, binding.config);
  const context: SessionInvariantContext = {
    model,
    invariants: validation.accepted,
    rejected: validation.rejected,
    skipped: validation.skipped,
    probes,
    binding,
  };
  assert(context.invariants.length <= 256, "session invariants bounded");
  assert(context.probes.length <= 128, "session probes bounded");
  return context;
}

export function buildPlanningInvariants(
  input: PlanningInvariantInput,
): SessionInvariantContext {
  assert(input.binding.hash.length === 64, "planning profile hash must be valid");
  const snapshot: BrowserSnapshot = {
    url: input.targetUrl.length > 0 ? input.targetUrl : "http://127.0.0.1/",
    title: input.targetName ?? "",
    elements: [],
    text: "",
    layout: [],
    symbols: {},
  };
  const record: InvariantRecordInput = {
    id: "planning",
    targetId: input.targetId,
    targetName: input.targetName,
    targetDescription: input.targetDescription,
    targetUrl: input.targetUrl,
    instruction: input.instruction,
    source: input.source,
    verification: input.revision === null && input.base === null
      ? null
      : { revision: input.revision ?? "HEAD", base: input.base },
  };
  const context = buildSessionInvariants({
    record,
    binding: input.binding,
    snapshot,
    shellAvailable: false,
    arm: input.arm,
  });
  assert(context.probes.length <= 128, "planning probes bounded");
  assert(context.invariants.length <= 256, "planning invariants bounded");
  return context;
}

export interface RuntimeInvariantFeedback {
  readonly invariants: Invariant[];
  readonly addedTrace: number;
  readonly appliedEvaluations: number;
}

export function applyRuntimeInvariants(args: {
  readonly model: SoftwareModel;
  readonly arm: DiscoveryArm;
  readonly binding: InvariantProfileBinding;
  readonly invariants: readonly Invariant[];
  readonly evaluations: readonly InvariantEvaluationResult[];
  readonly observations: readonly SymbolObservation[];
}): RuntimeInvariantFeedback {
  assert(args.model.version === 1, "runtime feedback needs a model");
  assert(args.invariants.length <= 256, "runtime feedback invariants bounded");
  assert(args.evaluations.length <= 256, "runtime feedback evaluations bounded");
  assert(args.observations.length <= 500, "runtime feedback observations bounded");
  const evaluationById = new Map(args.evaluations.map((item) => [item.invariantId, item]));
  let appliedEvaluations = 0;
  const updated = args.invariants.map((invariant) => {
    const evaluation = evaluationById.get(invariant.id);
    if (evaluation === undefined) return invariant;
    if (evaluation.status === "falsified" && invariant.validationStatus !== "falsified") {
      appliedEvaluations += 1;
      return { ...invariant, validationStatus: "falsified" as const };
    }
    if (evaluation.status === "held" && invariant.validationStatus !== "falsified" &&
      invariant.validationStatus !== "held") {
      appliedEvaluations += 1;
      return { ...invariant, validationStatus: "held" as const };
    }
    return invariant;
  });
  const traceCandidates = deriveTraceInvariants({
    model: args.model,
    arm: args.arm,
    profile: args.binding.config,
    profileHash: args.binding.hash,
    observations: args.observations,
  });
  const validatedTrace = traceCandidates.length === 0
    ? []
    : validateInvariants(traceCandidates, {
      model: args.model,
      arm: args.arm,
      observations: args.observations,
    }).accepted;
  const existing = new Set(updated.map((invariant) => invariant.id));
  const maxInvariants = Math.min(256, args.binding.config.explorationPolicy.maxInvariants);
  assert(maxInvariants >= 1, "runtime invariant cap must be positive");
  let addedTrace = 0;
  for (const candidate of validatedTrace) {
    if (updated.length >= maxInvariants) break;
    if (existing.has(candidate.id)) continue;
    updated.push({ ...candidate, validationStatus: "planned" });
    existing.add(candidate.id);
    addedTrace += 1;
  }
  assert(updated.length <= 256, "updated invariants must stay bounded");
  assert(addedTrace <= traceCandidates.length, "trace additions cannot exceed candidates");
  return { invariants: updated, addedTrace, appliedEvaluations };
}

export interface InvariantRuntimeArtifact {
  readonly observations: number;
  readonly evaluations: readonly InvariantEvaluationResult[];
}

export interface ReviewPolicyResult {
  readonly findings: readonly Finding[];
  readonly waived: number;
}

export function applyReviewPolicy(args: {
  readonly findings: readonly Finding[];
  readonly candidates: readonly Pick<CandidateFinding, "id" | "invariantId">[];
  readonly invariants: readonly Invariant[];
  readonly profile: InvariantProfileBinding["config"];
  readonly nowMs: number;
}): ReviewPolicyResult {
  assert(args.profile.version === 1, "review policy needs a valid profile");
  assert(args.findings.length <= 64, "review policy findings bounded");
  assert(args.invariants.length <= 256, "review policy invariants bounded");
  const candidateInvariant = new Map(args.candidates.map((item) =>
    [item.id, item.invariantId ?? null]
  ));
  const invariantById = new Map(args.invariants.map((invariant) => [invariant.id, invariant]));
  const mapping = args.profile.reviewPolicy.severityMapping;
  const waivers = args.profile.reviewPolicy.waivers;
  const reviewed: Finding[] = [];
  let waived = 0;
  for (const finding of args.findings) {
    const invariantId = finding.invariantId ??
      (finding.id === undefined ? null : candidateInvariant.get(finding.id) ?? null);
    if (invariantId !== null && waivers.some((waiver) => {
      if (waiver.invariantId !== invariantId) return false;
      const expires = Date.parse(waiver.expiresAt);
      return Number.isFinite(expires) && expires >= args.nowMs;
    })) {
      waived += 1;
      continue;
    }
    const invariant = invariantId === null ? undefined : invariantById.get(invariantId);
    const mapped = invariant === undefined
      ? undefined
      : mapping[invariant.id] ?? mapping[invariant.kind];
    const bounded: Finding = mapped === undefined
      ? finding
      : { ...finding, severity: mapped };
    reviewed.push(bounded);
  }
  assert(reviewed.length + waived === args.findings.length, "review policy accounting");
  assert(reviewed.length <= args.findings.length, "reviewed findings cannot grow");
  return { findings: reviewed, waived };
}

export function writeInvariantArtifacts(
  artifactsDir: string,
  record: SessionRecord,
  context: SessionInvariantContext,
  arm: DiscoveryArm,
  invariants: readonly Invariant[],
  runtime?: InvariantRuntimeArtifact,
): void {
  assert(artifactsDir.length > 0, "invariant artifacts need directory");
  const modelPayload = `${JSON.stringify({
    version: 1,
    sessionId: record.id,
    arm,
    profile: profileStamp(context.binding),
    model: context.model,
  }, null, 2)}\n`;
  const invariantsPayload = `${JSON.stringify({
    version: 1,
    sessionId: record.id,
    arm,
    profile: profileStamp(context.binding),
    invariants,
    rejected: context.rejected,
    skipped: context.skipped,
    probes: context.probes,
    coverageSummary: renderInvariantCoverageSummary(invariants),
    runtime: runtime === undefined
      ? null
      : {
        observations: runtime.observations,
        evaluations: evaluationSymbolSummary(runtime.evaluations),
        probes: {
          total: context.probes.length,
          evaluated: context.probes.filter((task) =>
            runtime.evaluations.some((result) =>
              result.invariantId === task.invariantId &&
              (result.status === "held" || result.status === "falsified")
            )
          ).length,
        },
        falsified: runtime.evaluations
          .filter((result) => result.status === "falsified")
          .slice(0, 12)
          .map((result) => ({
            invariantId: result.invariantId,
            reason: result.reason.slice(0, 200),
          })),
      },
  }, null, 2)}\n`;
  assert(modelPayload.length <= MAX_INVARIANT_ARTIFACT_CHARS, "model artifact bounded");
  assert(invariantsPayload.length <= MAX_INVARIANT_ARTIFACT_CHARS, "invariants artifact bounded");
  writeFileSync(join(artifactsDir, "model.json"), modelPayload);
  writeFileSync(join(artifactsDir, "invariants.json"), invariantsPayload);
  assert(invariantsPayload.length > 0, "invariants artifact must not be empty");
}

export function finalizeInvariants(
  invariants: readonly Invariant[],
  candidates: readonly { readonly invariantId?: string; readonly id: string }[],
  report: RefereeReport,
): Invariant[] {
  assert(invariants.length <= 256, "final invariants bounded");
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const confirmedInvariantIds = new Set<string>();
  const quarantinedInvariantIds = new Set<string>();
  for (const outcome of report.candidates) {
    const candidate = byId.get(outcome.candidateId);
    const invariantId = candidate?.invariantId;
    if (invariantId === undefined) continue;
    if (outcome.outcome === "confirmed") confirmedInvariantIds.add(invariantId);
    if (outcome.outcome === "quarantined") quarantinedInvariantIds.add(invariantId);
  }
  return invariants.map((invariant) => {
    if (confirmedInvariantIds.has(invariant.id)) {
      const contradiction = invariant.provenance === "source" ||
        invariant.provenance === "diff" || invariant.provenance === "database";
      return {
        ...invariant,
        validationStatus: "falsified" as const,
        confidence: contradiction ? "confirmed" as const : invariant.confidence,
      };
    }
    if (quarantinedInvariantIds.has(invariant.id) &&
      invariant.validationStatus !== "held" && invariant.validationStatus !== "falsified") {
      return { ...invariant, validationStatus: "quarantined" as const };
    }
    return invariant;
  });
}

