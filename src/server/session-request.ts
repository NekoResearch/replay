import { z } from "zod";
import { assert } from "../manifest.ts";
import { carriedNotesSchema, type CarriedNotes } from "../qa/carry.ts";
import {
  PARALLEL_DEFAULT,
  PARALLEL_MAX,
  PARALLEL_MIN,
  TIME_BUDGET_DEFAULT_MS,
  TIME_BUDGET_MAX_MS,
  TIME_BUDGET_MIN_MS,
} from "../session-limits.ts";
import {
  parseVerificationRequest,
  VerificationRequestError,
  type ParsedVerificationRequest,
} from "../verifier/verification-request.ts";
import { parseModelParts } from "./settings.ts";
import type { TargetRecord, TargetStore } from "./targets.ts";

export class SessionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionInputError";
  }
}

export const TOKENS_MAX = 200_000_000;
const TOKENS_DEFAULT = 100_000_000;
const COST_USD_DEFAULT = 250;

const optionalText = (max: number) =>
  z.string().trim().max(max).nullish().transform((value) => value || null);

const requestSchema = z.object({
  label: optionalText(200).refine(
    (value) => value === null || !/[\u0000-\u001f\u007f]/.test(value),
    "must not contain control characters",
  ),
  instruction: z.string().trim().min(1).max(4_000),
  targetUrl: optionalText(2_000).refine(
    (value) => value === null || /^https?:$/.test(URL.parse(value)?.protocol ?? ""),
    "must be a valid http or https URL",
  ),
  timeBudgetMs: z.number().int().min(TIME_BUDGET_MIN_MS).max(TIME_BUDGET_MAX_MS).nullish(),
  maxTokens: z.number().int().min(1_000).max(TOKENS_MAX).nullish(),
  maxCostUsd: z.number().positive().max(1_000).nullish(),
  parallel: z.number().int().min(PARALLEL_MIN).max(PARALLEL_MAX).nullish(),
  targetRoot: optionalText(500),
  targetInstance: optionalText(32).refine(
    (value) => value === null || /^[a-z0-9][a-z0-9-]*$/.test(value),
    "must be an instance name",
  ),
  targetId: optionalText(200),
  model: optionalText(200).refine(
    (value) => value === null || parseModelParts(value) !== null,
    "must use the provider/model format",
  ),
  recording: z.enum(["full", "fast"]).nullish(),
  confirmsElsewhere: z.boolean().nullish(),
  notes: carriedNotesSchema.nullish(),
});

export interface SessionInput {
  readonly label: string | null;
  readonly instruction: string;
  readonly targetUrl: string;
  readonly timeBudgetMs: number;
  readonly maxTokens: number;
  readonly maxCostUsd: number;
  readonly parallel: number;
  readonly targetRoot: string | null;
  readonly targetInstance: string | null;
  readonly target: TargetRecord | null;
  readonly repoRoot: string | null;
  readonly model: string | null;
  readonly recording: "full" | "fast";
  readonly verification: ParsedVerificationRequest;
  readonly confirmsElsewhere: boolean;
  readonly notes: CarriedNotes | null;
}

function parseVerification(raw: unknown): ParsedVerificationRequest {
  try {
    const parsed = parseVerificationRequest(raw);
    assert(parsed.kind.length > 0, "verification needs a kind");
    assert(parsed.kind === "explore" || parsed.freshTargets, "only explore may share a target");
    return parsed;
  } catch (error) {
    if (error instanceof VerificationRequestError) throw new SessionInputError(error.message);
    throw error;
  }
}

export function parseSessionInput(raw: unknown, targets: TargetStore): SessionInput {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new SessionInputError(`${issue?.path.join(".") || "request"}: ${issue?.message}`);
  }
  const request = parsed.data;
  const verification = parseVerification((raw as Record<string, unknown>)["verification"]);
  const target = request.targetId === null ? null : targets.get(request.targetId);
  if (request.targetId !== null && target === null) throw new SessionInputError("target not found");
  const repoRoot = request.targetRoot ?? target?.repoRoot ?? null;
  const targetUrl = (target?.url || null) ?? request.targetUrl;
  if (targetUrl === null && !verification.freshTargets) {
    throw new SessionInputError(
      "targetUrl: is required for a running app; without one, test a fresh build",
    );
  }
  if (verification.freshTargets && repoRoot === null) {
    throw new SessionInputError(
      "fresh target verification requires targetRoot or a target with repoRoot",
    );
  }
  if (verification.freshTargets && request.targetInstance !== null) {
    throw new SessionInputError("targetInstance cannot be combined with freshTargets");
  }
  assert(request.instruction.length > 0, "instruction must survive parsing");
  assert(target === null || target.id === request.targetId, "the requested target must be used");
  return {
    label: request.label,
    instruction: request.instruction,
    targetUrl: targetUrl === null ? "" : new URL(targetUrl).toString(),
    timeBudgetMs: request.timeBudgetMs ?? TIME_BUDGET_DEFAULT_MS,
    maxTokens: request.maxTokens ?? TOKENS_DEFAULT,
    maxCostUsd: request.maxCostUsd ?? COST_USD_DEFAULT,
    parallel: request.parallel ?? PARALLEL_DEFAULT,
    targetRoot: verification.freshTargets ? repoRoot : request.targetRoot,
    targetInstance: request.targetInstance,
    target,
    repoRoot,
    model: request.model,
    recording: request.recording ?? "full",
    verification,
    confirmsElsewhere: request.confirmsElsewhere ?? false,
    notes: request.notes ?? null,
  };
}
