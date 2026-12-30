import { generateText, type LanguageModel } from "ai";
import { assert } from "../manifest.ts";
import { BROWSER_ACTIONS_MAX } from "../core/limits.ts";
import {
  MAX_PLANNED_DIRECTIONS,
  MAX_RISK_DIRECTIONS,
  parseRiskDirections,
  riskPlannerPrompt,
  type PlannedDirection,
  type RiskPlanDropped,
  type RiskPlannerContext,
} from "../core/directions.ts";
import type { VerificationKind } from "../core/verification.ts";
import type { VerificationProfile } from "../verifier/profile.ts";
import { createLanguageModel, pricingForModel } from "./providers.ts";
import { listSourceFiles, readSourceFile } from "./source.ts";
import type { SourceContext } from "./types.ts";

export interface RiskPlannerInput {
  readonly model: string;
  readonly languageModel?: LanguageModel;
  readonly sessionId: string;
  readonly kind: VerificationKind;
  readonly revision: string | null;
  readonly base: string | null;
  readonly targetName: string | null;
  readonly targetDescription: string | null;
  readonly targetUrl: string;
  readonly source: SourceContext;
  readonly profile: VerificationProfile | null;
  readonly manifestGaps: readonly string[];
  readonly maxDirections: number;
  readonly maxSteps: number;
  readonly signal?: AbortSignal;
}

export interface RiskPlanUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number | null;
  readonly estimated: boolean;
}

export interface RiskPlanResult {
  readonly version: 1;
  readonly arm: "white-box";
  readonly model: string;
  readonly kind: VerificationKind;
  readonly revision: string | null;
  readonly base: string | null;
  readonly changedFiles: readonly string[];
  readonly allowedFilesCount: number;
  readonly maxDirections: number;
  readonly durationMs: number;
  readonly promptChars: number;
  readonly rawText: string | null;
  readonly directions: readonly PlannedDirection[];
  readonly dropped: readonly RiskPlanDropped[];
  readonly error: string | null;
  readonly usage: RiskPlanUsage;
}

export type RiskPlanner = (input: RiskPlannerInput) => Promise<RiskPlanResult>;

const RISK_PLANNER_TIMEOUT_MS = 60_000;
const MAX_RAW_TEXT_CHARS = 32_000;
const MAX_SNIPPETS = 6;
const MAX_SNIPPET_CHARS = 3_000;
const MAX_ALLOWED_FILES = 400;
const MAX_PROMPT_CHARS = 48_000;
const MAX_RETRIES = 1;
const MAX_FILES_FOR_SCOPE = 200;

function truncate(value: string, limit: number): string {
  assert(limit > 0, "risk planner truncate limit must be positive");
  return value.length > limit ? value.slice(0, limit) : value;
}

function positiveInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function riskUsage(model: string, usage: unknown): RiskPlanUsage {
  assert(model.length > 0, "risk usage needs a model");
  const record = typeof usage === "object" && usage !== null
    ? (usage as Record<string, unknown>)
    : {};
  const inputTokens = positiveInt(record["inputTokens"]);
  const outputTokens = positiveInt(record["outputTokens"]);
  const pricing = pricingForModel(model);
  let costUsd: number | null = null;
  if (pricing !== null) {
    costUsd = Math.round(
      (inputTokens * pricing.inputPerToken + outputTokens * pricing.outputPerToken) * 1_000_000,
    ) / 1_000_000;
  }
  const result: RiskPlanUsage = {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd,
    estimated: costUsd !== null,
  };
  assert(result.totalTokens >= 0, "risk usage tokens non-negative");
  assert(result.costUsd === null || result.costUsd >= 0, "risk usage cost non-negative");
  return result;
}

async function readChangedSnippets(
  source: SourceContext,
): Promise<{ readonly path: string; readonly content: string }[]> {
  assert(source.changedFiles.length <= 30, "changed files list must stay bounded");
  const snippets: { readonly path: string; readonly content: string }[] = [];
  for (const changed of source.changedFiles.slice(0, MAX_SNIPPETS)) {
    try {
      const slice = readSourceFile(source, changed, 1);
      snippets.push({
        path: slice.path,
        content: truncate(slice.content, MAX_SNIPPET_CHARS),
      });
    } catch {
      continue;
    }
  }
  assert(snippets.length <= MAX_SNIPPETS, "risk snippets must stay bounded");
  return snippets;
}

async function buildRiskContext(input: RiskPlannerInput): Promise<{
  readonly context: RiskPlannerContext;
  readonly allowedFiles: readonly string[];
}> {
  assert(input.source.changedFiles.length <= 30, "risk changed files bounded");
  assert(input.maxDirections >= 1 && input.maxDirections <= MAX_RISK_DIRECTIONS, "risk cap");
  const repoFiles = await listSourceFiles(input.source, MAX_ALLOWED_FILES);
  const allowedFiles: string[] = [];
  for (const file of [...input.source.changedFiles, ...repoFiles]) {
    if (allowedFiles.length >= MAX_ALLOWED_FILES) {
      break;
    }
    if (!allowedFiles.includes(file)) {
      allowedFiles.push(file);
    }
  }
  const snippets = await readChangedSnippets(input.source);
  const profile = input.profile;
  const context: RiskPlannerContext = {
    targetName: input.targetName,
    targetDescription: input.targetDescription,
    targetUrl: input.targetUrl,
    kind: input.kind,
    revision: input.revision,
    base: input.base,
    changedFiles: [...input.source.changedFiles],
    diffStat: input.source.diffStat,
    diff: truncate(input.source.diff, 12_000),
    fileSnippets: snippets,
    claimTitles: (profile?.claims ?? []).slice(0, 80).map((claim) => claim.title),
    roleIds: (profile?.roles ?? []).slice(0, 16).map((role) => role.id),
    flows: (profile?.flows ?? []).slice(0, 40),
    profileGaps: (profile?.gaps ?? []).slice(0, 30),
    manifestGaps: input.manifestGaps.slice(0, 30),
    allowedFiles: allowedFiles.slice(0, MAX_FILES_FOR_SCOPE),
    maxDirections: Math.min(MAX_RISK_DIRECTIONS, input.maxDirections),
  };
  assert(context.changedFiles.length >= 1, "risk context needs changed files");
  assert(context.allowedFiles.length <= MAX_FILES_FOR_SCOPE, "risk allowed files bounded");
  return { context, allowedFiles };
}

function emptyRiskResult(
  input: RiskPlannerInput,
  startedAt: number,
  promptChars: number,
  allowedFilesCount: number,
  error: string,
): RiskPlanResult {
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  const result: RiskPlanResult = {
    version: 1,
    arm: "white-box",
    model: input.model,
    kind: input.kind,
    revision: input.revision,
    base: input.base,
    changedFiles: [...input.source.changedFiles],
    allowedFilesCount,
    maxDirections: input.maxDirections,
    durationMs,
    promptChars,
    rawText: null,
    directions: [],
    dropped: [],
    error: truncate(error, 300),
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null, estimated: false },
  };
  assert(result.error !== null && result.error.length > 0, "risk error must be recorded");
  assert(result.directions.length === 0, "failed risk plan has no directions");
  return result;
}

async function generateRiskText(
  input: RiskPlannerInput,
  system: string,
  prompt: string,
): Promise<{ readonly text: string; readonly usage: unknown }> {
  const model = input.languageModel ?? createLanguageModel(input.model, input.sessionId);
  const timeout = AbortSignal.timeout(RISK_PLANNER_TIMEOUT_MS);
  const signal = input.signal === undefined
    ? timeout
    : AbortSignal.any([input.signal, timeout]);
  const result = await generateText({
    model,
    system,
    prompt,
    maxRetries: MAX_RETRIES,
    abortSignal: signal,
  });
  const text = truncate(result.text ?? "", MAX_RAW_TEXT_CHARS);
  assert(text.length <= MAX_RAW_TEXT_CHARS, "risk planner raw text bounded");
  return { text, usage: result.usage };
}

function successRiskResult(
  input: RiskPlannerInput,
  startedAt: number,
  promptChars: number,
  allowedFilesCount: number,
  rawText: string,
  usage: RiskPlanUsage,
  parsed: ReturnType<typeof parseRiskDirections>,
): RiskPlanResult {
  assert(input.maxDirections >= 1 && input.maxDirections <= MAX_RISK_DIRECTIONS, "success cap");
  assert(parsed.directions.length <= input.maxDirections, "parsed directions must respect cap");
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  const result: RiskPlanResult = {
    version: 1,
    arm: "white-box",
    model: input.model,
    kind: input.kind,
    revision: input.revision,
    base: input.base,
    changedFiles: [...input.source.changedFiles],
    allowedFilesCount,
    maxDirections: input.maxDirections,
    durationMs,
    promptChars,
    rawText: truncate(rawText, MAX_RAW_TEXT_CHARS),
    directions: parsed.directions,
    dropped: parsed.dropped,
    error: parsed.error,
    usage,
  };
  assert(result.version === 1, "risk result version must be one");
  assert(result.rawText === null || result.rawText.length <= MAX_RAW_TEXT_CHARS, "raw text cap");
  return result;
}

export async function planRiskDirections(input: RiskPlannerInput): Promise<RiskPlanResult> {
  assert(input.model.length > 0, "risk planner needs a model");
  assert(input.sessionId.length > 0, "risk planner needs a session id");
  assert(input.maxDirections >= 1 && input.maxDirections <= MAX_RISK_DIRECTIONS, "risk cap");
  assert(input.maxSteps >= 1 && input.maxSteps <= BROWSER_ACTIONS_MAX, "risk max steps bounded");
  const startedAt = performance.now();
  let context: RiskPlannerContext;
  let allowedFiles: readonly string[];
  try {
    const built = await buildRiskContext(input);
    context = built.context;
    allowedFiles = built.allowedFiles;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return emptyRiskResult(input, startedAt, 0, 0, `risk context failed: ${detail}`);
  }
  const prompt = riskPlannerPrompt(context);
  assert(prompt.prompt.length <= MAX_PROMPT_CHARS, "risk planner prompt bounded");
  if (prompt.prompt.length > MAX_PROMPT_CHARS) {
    return emptyRiskResult(input, startedAt, 0, allowedFiles.length, "risk prompt too large");
  }
  let rawText: string;
  let usage: RiskPlanUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: null,
    estimated: false,
  };
  try {
    const generated = await generateRiskText(input, prompt.system, prompt.prompt);
    rawText = generated.text;
    usage = riskUsage(input.model, generated.usage);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return emptyRiskResult(
      input,
      startedAt,
      prompt.system.length + prompt.prompt.length,
      allowedFiles.length,
      `risk planner call failed: ${detail}`,
    );
  }
  const parsed = parseRiskDirections(rawText, {
    allowedFiles,
    maxDirections: Math.min(context.maxDirections, MAX_PLANNED_DIRECTIONS),
    maxSteps: input.maxSteps,
  });
  const result = successRiskResult(
    input,
    startedAt,
    prompt.system.length + prompt.prompt.length,
    allowedFiles.length,
    rawText,
    usage,
    parsed,
  );
  assert(result.directions.length <= context.maxDirections, "risk directions match cap");
  return result;
}
