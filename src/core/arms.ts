import { assert } from "../manifest.ts";
import type { VerificationKind } from "./verification.ts";

export const DISCOVERY_ARMS = ["black-box", "white-box"] as const;
export type DiscoveryArm = (typeof DISCOVERY_ARMS)[number];

export class ArmPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArmPolicyError";
  }
}

function assertArm(value: unknown): DiscoveryArm {
  if (typeof value !== "string" || !DISCOVERY_ARMS.includes(value as DiscoveryArm)) {
    throw new ArmPolicyError(`discovery arm must be one of ${DISCOVERY_ARMS.join(", ")}`);
  }
  assert(DISCOVERY_ARMS.includes(value as DiscoveryArm), "discovery arm must be declared");
  return value as DiscoveryArm;
}

export function parseDiscoveryArms(raw: unknown): DiscoveryArm[] | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (raw === "both") {
    return ["black-box", "white-box"];
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      throw new ArmPolicyError("discovery arm must not be empty");
    }
    if (trimmed.includes(",")) {
      const parts = trimmed.split(",").map((part) => part.trim());
      if (parts.length > DISCOVERY_ARMS.length) {
        throw new ArmPolicyError("discovery arm list is too long");
      }
      return parseDiscoveryArms(parts);
    }
    return [assertArm(trimmed)];
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > DISCOVERY_ARMS.length) {
    throw new ArmPolicyError("discoveryArms must be a non-empty array of black-box or white-box");
  }
  const arms: DiscoveryArm[] = [];
  for (const item of raw) {
    const arm = assertArm(item);
    if (arms.includes(arm)) {
      throw new ArmPolicyError(`duplicate discovery arm: ${arm}`);
    }
    arms.push(arm);
  }
  assert(arms.length >= 1 && arms.length <= DISCOVERY_ARMS.length, "arms bounded");
  return DISCOVERY_ARMS.filter((arm) => arms.includes(arm));
}

export function defaultDiscoveryArms(kind: VerificationKind): DiscoveryArm[] {
  assert(kind.length > 0, "default arms need a verification kind");
  if (kind === "pr") {
    return ["black-box", "white-box"];
  }
  if (kind === "commit") {
    return ["white-box"];
  }
  return ["black-box"];
}

export function resolveDiscoveryArms(
  requested: readonly DiscoveryArm[] | null,
  kind: VerificationKind,
  hasSource: boolean,
): DiscoveryArm[] {
  assert(kind.length > 0, "arm resolution needs a verification kind");
  const candidate = requested === null ? defaultDiscoveryArms(kind) : [...requested];
  assert(candidate.length >= 1 && candidate.length <= DISCOVERY_ARMS.length, "arms bounded");
  const unique = DISCOVERY_ARMS.filter((arm) => candidate.includes(arm));
  if (unique.length === 0) {
    throw new ArmPolicyError("at least one discovery arm is required");
  }
  if (hasSource) {
    return unique;
  }
  if (requested !== null && unique.includes("white-box")) {
    throw new ArmPolicyError("white-box discovery arm requires an attached repository");
  }
  const withoutWhiteBox = unique.filter((arm) => arm !== "white-box");
  assert(withoutWhiteBox.length <= unique.length, "arm filter must not grow");
  return withoutWhiteBox.length > 0 ? withoutWhiteBox : ["black-box"];
}
