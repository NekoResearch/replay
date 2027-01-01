import { z } from "zod";
import { DISCOVERY_ARMS, type DiscoveryArm } from "../core/arms.ts";
import { VERIFICATION_KINDS, type VerificationKind } from "../core/verification.ts";
import { assert } from "../manifest.ts";
import {
  BROWSER_ENGINES,
  SHELL_BACKENDS,
  type BrowserEngine,
  type ShellBackend,
} from "./contracts.ts";

export class VerificationRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerificationRequestError";
  }
}

export interface ParsedVerificationRequest {
  readonly provided: boolean;
  readonly kind: VerificationKind;
  readonly requestedRevision: string | null;
  readonly base: string | null;
  readonly freshTargets: boolean;
  readonly mode: string | null;
  readonly browserEngine: BrowserEngine;
  readonly shellEnabled: boolean | null;
  readonly shellDriver: ShellBackend;
  readonly faultPlan: string | null;
  readonly discoveryArms: readonly DiscoveryArm[] | null;
}

const gitRef = z.string().trim().regex(/^[A-Za-z0-9._/@{}^~][A-Za-z0-9._/@{}^~-]{0,99}$/,
  "must be a safe Git ref");

const requestSchema = z.strictObject({
  kind: z.enum(VERIFICATION_KINDS).default("explore"),
  revision: gitRef.nullish(),
  base: gitRef.nullish(),
  freshTargets: z.boolean().optional(),
  resetPolicy: z.literal("fresh").nullish(),
  mode: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "must be a safe mode id").nullish(),
  discoveryArms: z.preprocess(
    (raw) => raw === "both" ? DISCOVERY_ARMS : typeof raw === "string" ? [raw] : raw,
    z.array(z.enum(DISCOVERY_ARMS)).min(1).max(DISCOVERY_ARMS.length)
      .refine((arms) => new Set(arms).size === arms.length, "must not repeat an arm").nullish(),
  ),
  driverConfig: z.strictObject({
    browser: z.strictObject({
      driver: z.literal("playwright").optional(), engine: z.enum(BROWSER_ENGINES).optional(),
    }).nullish(),
    shell: z.strictObject({
      driver: z.enum(SHELL_BACKENDS).optional(), enabled: z.boolean().nullish(),
    }).nullish(),
    faults: z.strictObject({
      plan: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "must be a safe plan id").nullish(),
    }).nullish(),
  }).nullish(),
});

export function parseVerificationRequest(raw: unknown): ParsedVerificationRequest {
  const parsed = requestSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = ["verification", ...(issue?.path ?? [])].join(".");
    throw new VerificationRequestError(`${path}: ${issue?.message ?? "is invalid"}`);
  }
  const { kind, driverConfig, ...request } = parsed.data;
  const freshTargets = request.freshTargets ?? kind !== "explore";
  if (kind !== "explore" && !freshTargets) {
    throw new VerificationRequestError(
      "bootstrap, commit and pr verifications require freshTargets: true",
    );
  }
  const arms = request.discoveryArms ?? null;
  assert(arms === null || arms.length > 0, "requested arms must not be empty");
  assert(VERIFICATION_KINDS.includes(kind), "parsed kind must be declared");
  return {
    provided: raw !== undefined && raw !== null,
    kind,
    requestedRevision: request.revision ?? null,
    base: request.base ?? null,
    freshTargets,
    mode: request.mode ?? null,
    browserEngine: driverConfig?.browser?.engine ?? "chromium",
    shellEnabled: driverConfig?.shell?.enabled ?? null,
    shellDriver: driverConfig?.shell?.driver ?? "target-exec",
    faultPlan: driverConfig?.faults?.plan ?? null,
    discoveryArms: arms === null ? null : DISCOVERY_ARMS.filter((arm) => arms.includes(arm)),
  };
}
