import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert } from "../manifest.ts";
import type { DiscoveryArm } from "../core/arms.ts";
import {
  buildBlackBoxModel,
  buildWhiteBoxModel,
  deriveInvariantCandidates,
  type SourceClaim,
} from "../core/invariants/derivation.ts";
import type { Invariant } from "../core/invariants/invariant.ts";
import {
  planProbesForProfile,
  type ProbeTask,
} from "../core/invariants/probe.ts";
import { validateInvariants } from "../core/invariants/validation.ts";
import type { BlackBoxEvidence, SoftwareModel } from "../core/invariants/model.ts";
import type { InvariantProfileBinding } from "../core/invariants/profile.ts";
import { renderInvariantCoverageSummary } from "../core/invariants/render.ts";
import type { RefereeReport } from "../verifier/verdict.ts";
import type { BrowserSnapshot, SessionRecord } from "./types.ts";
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

export function buildSessionInvariants(args: {
  readonly record: SessionRecord;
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
  const validation = validateInvariants(candidates, { model, arm });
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

export function writeInvariantArtifacts(
  artifactsDir: string,
  record: SessionRecord,
  context: SessionInvariantContext,
  arm: DiscoveryArm,
  invariants: readonly Invariant[],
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
      return { ...invariant, validationStatus: "held" };
    }
    if (quarantinedInvariantIds.has(invariant.id) && invariant.validationStatus !== "held") {
      return { ...invariant, validationStatus: "quarantined" };
    }
    return invariant;
  });
}

