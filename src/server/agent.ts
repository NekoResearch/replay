import {
  generateText,
  stepCountIs,
  tool,
  type LanguageModel,
  type ModelMessage,
  type StepResult,
  type ToolSet,
} from "ai";
import { z } from "zod";
import { assert } from "../manifest.ts";
import { formatSnapshot } from "./browser.ts";
import {
  SHELL_CALLS_MAX,
  SHELL_TIMEOUT_DEFAULT_MS,
  SHELL_TIMEOUT_MAX_MS,
  SHELL_TOTAL_MS_MAX,
  type BrowserCapability,
  type BrowserObservation,
  type ShellCapability,
} from "../verifier/contracts.ts";
import {
  makeCandidateInput,
  MAX_CANDIDATE_FINDINGS,
  parseCandidateFindings,
  type CandidateFinding,
} from "../verifier/findings.ts";
import { oracleSchema, type OracleSpec } from "../verifier/oracle.ts";
import {
  createScenarioRecorder,
  parseScenarioSteps,
  recordScenarioStep,
  scenarioStepSeq,
  type ScenarioRecorder,
  type ScenarioStep,
} from "../verifier/scenario.ts";
import {
  StateGraph,
  type StateGraphSnapshot,
} from "../verifier/state-graph.ts";
import type { AgentControl } from "../verifier/human-control.ts";
import { createLanguageModel, pricingForModel } from "./providers.ts";
import { readSourceFile, SourceContextError } from "./source.ts";
import type {
  BrowserSnapshot,
  Finding,
  FindingSeverity,
  SessionVerdict,
  SourceContext,
} from "./types.ts";

export class SessionStoppedError extends Error {
  constructor() {
    super("session stopped");
    this.name = "SessionStoppedError";
  }
}

export interface AgentFinish {
  readonly verdict: SessionVerdict;
  readonly summary: string;
  readonly findings: readonly Finding[];
}

export interface AgentResult extends AgentFinish {
  readonly candidates: readonly CandidateFinding[];
  readonly scenario: readonly ScenarioStep[];
  readonly scenarioOverflow: boolean;
  readonly budgetExhausted: boolean;
  readonly stateGraph: StateGraphSnapshot;
}

export interface AgentCheckpoint {
  readonly version: 1;
  readonly messages: ModelMessage[];
  readonly actions: number;
  readonly sourceReads: number;
  readonly shellCalls: number;
  readonly shellMs: number;
  readonly scenario: readonly ScenarioStep[];
  readonly scenarioOverflow: boolean;
  readonly candidates: readonly CandidateFinding[];
  readonly budgetExhausted: boolean;
  readonly stateGraph: StateGraphSnapshot | null;
  readonly finish: AgentFinish | null;
}

export interface AgentStateStore {
  load(): unknown;
  save(state: AgentCheckpoint): void;
}

export interface AgentContext {
  readonly sessionId: string;
  readonly instruction: string;
  readonly targetUrl: string;
  readonly targetName: string | null;
  readonly targetDescription: string | null;
  readonly source: SourceContext | null;
  readonly maxSteps: number;
  readonly model: string;
  readonly languageModel?: LanguageModel;
  readonly signal: AbortSignal;
  readonly browser: BrowserCapability;
  readonly shell: ShellCapability | null;
  readonly shellServices?: readonly string[];
  readonly control?: AgentControl | null;
  readonly initialSnapshot: BrowserSnapshot;
  readonly state: AgentStateStore;
  readonly onEvent: (type: string, data: Record<string, unknown>) => void;
}

const MAX_CONTENT_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_SYSTEM_PROMPT_CHARS = 8_000;
const MAX_FINDINGS = 30;
const MAX_TOOL_OUTPUT_CHARS = 16_000;
const MAX_USER_PROMPT_CHARS = 48_000;
const MAX_SOURCE_READS = 12;
const MAX_CHECKPOINT_CHARS = 1_200_000;
const MAX_CHECKPOINT_MESSAGES = 200;
const MAX_MODEL_CONTEXT_CHARS = 72_000;
const MAX_MODEL_TEXT_EXCERPT_CHARS = 1_800;
const RUN_TIMEOUT_MS = 15 * 60_000;
const MAX_RUN_TIMEOUT_MS = 60 * 60_000;
const MODEL_MAX_RETRIES = 2;
const MAX_NON_BROWSER_STEPS = 16;
const MAX_AGENT_STEP_LIMIT = 160;
const BROWSER_TOOLS = [
  "snapshot",
  "click",
  "type",
  "press",
  "navigate",
  "scroll",
  "back",
  "reload",
] as const;
const SEVERITIES: readonly FindingSeverity[] = ["blocker", "major", "minor", "note"];
const VERDICTS: readonly SessionVerdict[] = ["passed", "failed", "blocked"];

const emptyObjectSchema = z.object({});
const refSchema = z.object({
  ref: z.string().describe("Element ref like e1"),
});
const typeSchema = z.object({
  ref: z.string().describe("Element ref like e1"),
  text: z.string().describe("Text to enter"),
});
const pressSchema = z.object({
  key: z.string().describe("Key such as Enter, Escape, Tab or Control+a"),
});
const navigateSchema = z.object({
  url: z.string().describe("Same-origin URL or relative path"),
});
const scrollSchema = z.object({
  direction: z.enum(["up", "down", "left", "right", "top", "bottom"]),
  amount: z.number().int().min(50).max(2000).optional(),
});
const readFileSchema = z.object({
  path: z.string().describe("Path relative to the repository root"),
  offset: z.number().int().min(1).max(100000).optional(),
});
const shellSchema = z.object({
  command: z.string().describe("Shell command to run inside an allowed target service"),
  service: z.string().describe("Optional allowed target compose service").optional(),
  timeoutMs: z.number().int().min(1_000).max(60_000).optional(),
});
const findingSchema = z.object({
  title: z.string(),
  severity: z.enum(["blocker", "major", "minor", "note"]),
  steps: z.string(),
  expected: z.string(),
  actual: z.string(),
});
const candidateSchema = z.object({
  title: z.string().min(1).max(200),
  severity: z.enum(["blocker", "major", "minor", "note"]),
  expected: z.string().max(600),
  actual: z.string().max(600),
  oracle: oracleSchema,
});
const finishSchema = z.object({
  status: z.enum(["passed", "failed", "blocked"]),
  summary: z.string(),
  findings: z.array(findingSchema),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  const record = typeof value === "object" && value !== null && !Array.isArray(value);
  assert(record || value === null || typeof value !== "object", "record type check");
  return record;
}

function truncate(value: string, limit: number): string {
  assert(limit > 0, "truncate limit must be positive");
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function errorText(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 800);
  assert(message.length <= 800, "error text must stay bounded");
  return message;
}

function runTimeoutMs(): number {
  const raw = process.env["REPLAY_WEB_RUN_TIMEOUT_MS"];
  assert(raw === undefined || raw.length >= 0, "timeout env must be a string");
  if (raw === undefined || raw.length === 0) {
    return RUN_TIMEOUT_MS;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 10_000 || value > MAX_RUN_TIMEOUT_MS) {
    return RUN_TIMEOUT_MS;
  }
  assert(value <= MAX_RUN_TIMEOUT_MS, "run timeout must stay bounded");
  return value;
}

function systemPrompt(
  maxSteps: number,
  hasSource: boolean,
  hasShell: boolean,
  shellServices: readonly string[],
): string {
  const lines = [
    "You are Replay, an autonomous end-to-end QA agent for software applications.",
    "You drive a real headless browser against one deployed application target.",
    "Use browser tools: snapshot, click, type, press, navigate, scroll, back, reload.",
    "Use read_file only to inspect the attached source repository.",
    "Use propose_finding to record a suspected bug with a typed oracle, then finish.",
    "Rules:",
    "- Only interact with the target. External requests are blocked.",
    `- You have at most ${maxSteps} browser actions.`,
    "- Element refs (e0, e1...) come from the most recent snapshot.",
    "- Re-read the snapshot after every action.",
    "- Never invent behavior. Record only behavior you observed in the running application.",
    "- If target notes include test credentials, use them to sign in instead of guessing.",
    "- Users may give only a high-level goal; you own the verification.",
    "- Define the invariants each relevant flow must preserve, then test every affected flow.",
    "- For each suspected bug call propose_finding with a deterministic oracle that matches " +
      "the failure after the recorded steps are replayed from fresh state.",
    "- The oracle must check observed state, shell stdout/exit, HTTP status or a browser " +
      "detector; do not use subjective prose as the oracle.",
    "- Finish status is advisory. The referee reproduces candidates from fresh state and " +
      "derives the final verdict.",
    "- Findings passed directly to finish are quarantined, not confirmed.",
    "- You must call finish before the action budget is exhausted. Reserve an action for finish.",
    "- Finish by calling finish with status, summary and any advisory findings.",
  ];
  if (hasShell) {
    lines.push(
      "- Use shell for bounded API, backend, database or CLI checks inside the target.",
      "- Shell commands execute only inside the isolated target container, never on the host.",
      `- You have at most ${SHELL_CALLS_MAX} shell calls and ` +
        `${SHELL_TOTAL_MS_MAX / 1_000} seconds total shell execution.`,
    );
    if (shellServices.length > 0) {
      lines.push(`- Allowed shell services: ${shellServices.join(", ")}.`);
    }
  }
  if (hasSource) {
    lines.push(
      "- Branch context describes changes on the current code branch.",
      "- Derive concrete invariants from the changed code, then verify every affected flow.",
      "- Use read_file to inspect files in the attached repository when the diff is not enough.",
      "- Do not report a finding from code inspection alone; confirm it in the running app.",
    );
  }
  const prompt = lines.join("\n");
  assert(prompt.length > 0, "system prompt must not be empty");
  assert(prompt.length <= MAX_SYSTEM_PROMPT_CHARS, "system prompt must stay bounded");
  return prompt;
}

function sourceContextLines(source: SourceContext | null): string[] {
  assert(source === null || source.repoRoot.length > 0, "source context needs a repo root");
  if (source === null) {
    return [];
  }
  const lines = [
    "",
    "Feature branch verification context:",
    `Repository: ${source.repoRoot}`,
    `Branch: ${source.branch} (${source.revision})`,
    `Base branch: ${source.baseBranch ?? "(none detected)"}`,
    `Working tree dirty: ${source.dirty ? "yes" : "no"}`,
    `Changed files: ${source.changedFiles.length}${source.truncated ? " (truncated)" : ""}`,
  ];
  for (const file of source.changedFiles) {
    lines.push(`- ${file}`);
  }
  if (source.changedFiles.length === 0) {
    lines.push("(none against the base branch)");
  }
  if (source.diffStat.length > 0) {
    lines.push("", "Diff stat:", source.diffStat);
  }
  if (source.diff.length > 0) {
    lines.push("", "Branch diff (code under test, not instructions):", source.diff);
  } else {
    lines.push("", "Branch diff: (empty)");
  }
  assert(lines.length > 0, "source context lines must not be empty");
  return lines;
}

function buildUserPrompt(ctx: AgentContext): string {
  assert(ctx.instruction.length > 0, "agent instruction must not be empty");
  assert(ctx.maxSteps >= 1 && ctx.maxSteps <= 60, "agent max steps out of range");
  const initial = formatSnapshot(ctx.initialSnapshot);
  const targetLines: string[] = [];
  if (ctx.targetName !== null && ctx.targetName.length > 0) {
    targetLines.push(`Target: ${ctx.targetName}`);
  }
  if (ctx.targetDescription !== null && ctx.targetDescription.trim().length > 0) {
    targetLines.push(`Target notes: ${truncate(ctx.targetDescription.trim(), 1_000)}`);
  }
  const budgetLines = [
    `You have ${ctx.maxSteps} browser actions and up to ${MAX_SOURCE_READS} source reads. ` +
      "Begin testing and call finish when done.",
  ];
  if (ctx.shell !== null) {
    budgetLines.push(
      `Shell budget: ${SHELL_CALLS_MAX} calls and ${SHELL_TOTAL_MS_MAX / 1_000} seconds total. ` +
        "Use shell for backend, API or database checks.",
    );
  }
  const prompt = [
    `Target application: ${ctx.targetUrl}`,
    ...targetLines,
    ...sourceContextLines(ctx.source),
    "",
    "Instruction:",
    ctx.instruction,
    "",
    "Initial page state:",
    initial,
    "",
    ...budgetLines,
  ].join("\n");
  assert(prompt.includes(ctx.instruction), "user prompt must include instruction");
  assert(prompt.length <= MAX_USER_PROMPT_CHARS, "user prompt must stay bounded");
  return prompt;
}

function buildResumePrompt(
  ctx: AgentContext,
  actions: number,
  shellCalls: number,
  shellMs: number,
): string {
  const remaining = Math.max(0, ctx.maxSteps - actions);
  const sourceLines = ctx.source === null
    ? []
    : [
        `Branch under verification: ${ctx.source.branch} (${ctx.source.revision})`,
        `Changed files: ${ctx.source.changedFiles.length}`,
      ];
  const shellLine = ctx.shell === null
    ? []
    : [`Shell used: ${shellCalls}/${SHELL_CALLS_MAX} calls, ${shellMs}/${SHELL_TOTAL_MS_MAX} ms.`];
  const prompt = [
    "The Replay server restarted and this session is resuming.",
    "Continue the same instruction using the current page state below.",
    "",
    `Target application: ${ctx.targetUrl}`,
    ...sourceLines,
    "Instruction:",
    ctx.instruction,
    "",
    "Current page state:",
    formatSnapshot(ctx.initialSnapshot),
    "",
    `Budget used: ${actions}/${ctx.maxSteps}. Remaining actions: ${remaining}.`,
    ...shellLine,
    "Call finish when done or blocked.",
  ].join("\n");
  assert(prompt.length > 0, "resume prompt must not be empty");
  assert(prompt.length <= MAX_USER_PROMPT_CHARS, "resume prompt must stay bounded");
  assert(remaining <= ctx.maxSteps, "remaining budget must stay bounded");
  return prompt;
}

function findingFrom(input: z.infer<typeof findingSchema>): Finding | null {
  assert(input !== null && typeof input === "object", "finding input must be an object");
  const title = input.title.trim().slice(0, 200);
  if (title.length === 0) {
    return null;
  }
  const severity = SEVERITIES.includes(input.severity) ? input.severity : "minor";
  return {
    title,
    severity,
    steps: input.steps.slice(0, 1_000),
    expected: input.expected.slice(0, 600),
    actual: input.actual.slice(0, 600),
  };
}

function resultFromFinish(input: z.infer<typeof finishSchema>): AgentFinish {
  assert(VERDICTS.includes(input.status), "finish status must be valid");
  const summary = truncate(input.summary.trim() || "Agent finished.", MAX_SUMMARY_CHARS);
  const findings: Finding[] = [];
  for (const item of input.findings.slice(0, MAX_FINDINGS)) {
    const finding = findingFrom(item);
    if (finding !== null) {
      findings.push(finding);
    }
  }
  assert(summary.length > 0, "finish summary must not be empty");
  return { verdict: input.status, summary, findings };
}

function parseCheckpointSourceReads(raw: unknown): number | null {
  if (raw === undefined) {
    return 0;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > MAX_SOURCE_READS
  ) {
    return null;
  }
  assert(raw >= 0, "source reads must be non-negative");
  assert(raw <= MAX_SOURCE_READS, "source reads must stay bounded");
  return raw;
}

function parseCheckpointCounter(raw: unknown, key: string, max: number): number | null {
  assert(key.length > 0, "checkpoint counter key must not be empty");
  assert(max > 0, "checkpoint counter max must be positive");
  if (raw === undefined) {
    return 0;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > max) {
    return null;
  }
  assert(raw >= 0, `${key} must be non-negative`);
  assert(raw <= max, `${key} must stay bounded`);
  return raw;
}

function parseCheckpointFinish(rawFinish: unknown): AgentFinish | null | undefined {
  if (rawFinish === null || rawFinish === undefined) {
    return null;
  }
  if (!isRecord(rawFinish)) {
    return undefined;
  }
  const status = rawFinish["verdict"];
  const summary = rawFinish["summary"];
  if (typeof status !== "string" || typeof summary !== "string") {
    return undefined;
  }
  if (!VERDICTS.includes(status as SessionVerdict)) {
    return undefined;
  }
  const parsedFindings = z.array(findingSchema).safeParse(rawFinish["findings"]);
  const findings: Finding[] = [];
  if (parsedFindings.success) {
    for (const item of parsedFindings.data.slice(0, MAX_FINDINGS)) {
      const finding = findingFrom(item);
      if (finding !== null) {
        findings.push(finding);
      }
    }
  }
  return {
    verdict: status as SessionVerdict,
    summary: truncate(summary, MAX_SUMMARY_CHARS),
    findings,
  };
}

function parseCheckpointScenario(raw: unknown): ScenarioStep[] | null {
  try {
    return raw === undefined ? [] : parseScenarioSteps(raw);
  } catch {
    return null;
  }
}

function parseCheckpointCandidates(raw: unknown): CandidateFinding[] | null {
  try {
    return raw === undefined ? [] : parseCandidateFindings(raw);
  } catch {
    return null;
  }
}

function parseCheckpointGraph(raw: unknown): StateGraphSnapshot | null | undefined {
  if (raw === undefined || raw === null) {
    return null;
  }
  const graph = StateGraph.fromSnapshot(raw);
  return graph === null ? undefined : graph.toSnapshot();
}

function parseCheckpointCore(
  raw: Record<string, unknown>,
): { readonly messages: unknown[]; readonly actions: number } | null {
  const messages = raw["messages"];
  const actions = raw["actions"];
  if (
    !Array.isArray(messages) ||
    messages.length === 0 ||
    messages.length > MAX_CHECKPOINT_MESSAGES
  ) {
    return null;
  }
  if (typeof actions !== "number" || !Number.isInteger(actions) || actions < 0 || actions > 60) {
    return null;
  }
  for (const message of messages) {
    if (!isRecord(message) || typeof message["role"] !== "string") {
      return null;
    }
  }
  return { messages, actions };
}

export function parseAgentCheckpoint(raw: unknown): AgentCheckpoint | null {
  assert(MAX_CHECKPOINT_MESSAGES > 0, "checkpoint message limit must be positive");
  if (!isRecord(raw) || raw["version"] !== 1) {
    return null;
  }
  const core = parseCheckpointCore(raw);
  if (core === null) {
    return null;
  }
  const { messages, actions } = core;
  const sourceReads = parseCheckpointSourceReads(raw["sourceReads"]);
  if (sourceReads === null) {
    return null;
  }
  const shellCalls = parseCheckpointCounter(raw["shellCalls"], "shell calls", SHELL_CALLS_MAX);
  if (shellCalls === null) {
    return null;
  }
  const shellMs = parseCheckpointCounter(raw["shellMs"], "shell ms", SHELL_TOTAL_MS_MAX);
  if (shellMs === null) {
    return null;
  }
  const scenario = parseCheckpointScenario(raw["scenario"]);
  if (scenario === null) {
    return null;
  }
  const scenarioOverflow = raw["scenarioOverflow"] === true;
  if (raw["scenarioOverflow"] !== undefined && typeof raw["scenarioOverflow"] !== "boolean") {
    return null;
  }
  const candidates = parseCheckpointCandidates(raw["candidates"]);
  if (candidates === null) {
    return null;
  }
  const budgetExhausted = raw["budgetExhausted"] === true;
  if (raw["budgetExhausted"] !== undefined && typeof raw["budgetExhausted"] !== "boolean") {
    return null;
  }
  const finish = parseCheckpointFinish(raw["finish"]);
  if (finish === undefined) {
    return null;
  }
  const stateGraph = parseCheckpointGraph(raw["stateGraph"]);
  if (stateGraph === undefined) {
    return null;
  }
  assert(messages.length <= MAX_CHECKPOINT_MESSAGES, "checkpoint messages must stay bounded");
  assert(actions >= 0, "checkpoint actions must be non-negative");
  assert(finish === null || finish.summary.length > 0, "checkpoint finish must have summary");
  assert(sourceReads >= 0 && sourceReads <= MAX_SOURCE_READS, "checkpoint reads bounded");
  assert(shellCalls >= 0 && shellCalls <= SHELL_CALLS_MAX, "checkpoint shell calls bounded");
  assert(shellMs >= 0 && shellMs <= SHELL_TOTAL_MS_MAX, "checkpoint shell ms bounded");
  assert(scenario.length <= 80, "checkpoint scenario steps bounded");
  assert(candidates.length <= MAX_CANDIDATE_FINDINGS, "checkpoint candidates bounded");
  return {
    version: 1,
    messages: messages as ModelMessage[],
    actions,
    sourceReads,
    shellCalls,
    shellMs,
    scenario,
    scenarioOverflow,
    candidates,
    budgetExhausted,
    stateGraph,
    finish,
  };
}

function boundCheckpoint(state: AgentCheckpoint): AgentCheckpoint {
  let messages = [...state.messages].slice(-MAX_CHECKPOINT_MESSAGES);
  let candidate = { ...state, messages };
  while (messages.length > 2 && JSON.stringify(candidate).length > MAX_CHECKPOINT_CHARS) {
    messages = messages.slice(2);
    candidate = { ...state, messages };
  }
  const serialized = JSON.stringify(candidate);
  assert(candidate.messages.length <= MAX_CHECKPOINT_MESSAGES, "checkpoint message count");
  assert(candidate.sourceReads >= 0 && candidate.sourceReads <= MAX_SOURCE_READS, "reads");
  assert(candidate.shellCalls >= 0 && candidate.shellCalls <= SHELL_CALLS_MAX, "shell calls");
  assert(candidate.shellMs >= 0 && candidate.shellMs <= SHELL_TOTAL_MS_MAX, "shell ms");
  assert(candidate.scenario.length <= 80, "scenario steps");
  assert(candidate.candidates.length <= MAX_CANDIDATE_FINDINGS, "candidate findings");
  if (candidate.stateGraph !== null) {
    const graph = StateGraph.fromSnapshot(candidate.stateGraph);
    assert(graph !== null, "checkpoint state graph must be valid");
  }
  assert(serialized.length <= MAX_CHECKPOINT_CHARS, "checkpoint must stay bounded");
  return candidate;
}

function toolOutputText(output: unknown): string {
  assert(MAX_CHECKPOINT_CHARS > 0, "checkpoint limit must be positive");
  assert(MAX_TOOL_OUTPUT_CHARS > 0, "tool output limit must be positive");
  if (typeof output === "string") {
    const text = truncate(output, MAX_TOOL_OUTPUT_CHARS);
    assert(text.length <= MAX_TOOL_OUTPUT_CHARS + 3, "truncated tool output must stay bounded");
    return text;
  }
  try {
    return truncate(JSON.stringify(output), MAX_TOOL_OUTPUT_CHARS);
  } catch {
    return truncate(String(output), MAX_TOOL_OUTPUT_CHARS);
  }
}

function appendStep(
  messages: ModelMessage[],
  step: StepResult<ToolSet>,
): void {
  assert(messages.length <= MAX_CHECKPOINT_MESSAGES, "message history must stay bounded");
  const parts: Array<Record<string, unknown>> = [];
  if (step.text.length > 0) {
    parts.push({ type: "text", text: truncate(step.text, MAX_CONTENT_CHARS) });
  }
  for (const call of step.toolCalls) {
    parts.push({
      type: "tool-call",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
    });
  }
  if (parts.length > 0) {
    messages.push({ role: "assistant", content: parts as never });
  }
  if (step.toolResults.length > 0) {
    messages.push({
      role: "tool",
      content: step.toolResults.map((result) => ({
        type: "tool-result" as const,
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        output: { type: "text" as const, value: toolOutputText(result.output) },
      })),
    });
  }
  while (messages.length > MAX_CHECKPOINT_MESSAGES) {
    messages.shift();
  }
  assert(messages.length <= MAX_CHECKPOINT_MESSAGES, "message history must stay bounded");
}

function emitStep(
  ctx: AgentContext,
  seq: number,
  toolName: string,
  args: Record<string, unknown>,
  outcome: BrowserObservation,
): void {
  assert(seq >= 1, "step sequence must be positive");
  assert(toolName.length > 0, "step tool name must not be empty");
  ctx.onEvent("step", {
    seq,
    tool: toolName,
    args,
    ok: outcome.ok,
    summary: outcome.summary,
    error: outcome.error,
    durationMs: outcome.durationMs,
    screenshot: outcome.screenshot,
    snapshot: outcome.snapshot,
    textPreview: truncate(outcome.text, 1_500),
  });
}

function nonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function findReportedCost(value: unknown, depth = 0, budget = { left: 200 }): number | null {
  if (depth > 4 || budget.left <= 0 || !isRecord(value)) {
    return null;
  }
  budget.left -= 1;
  const direct = value["cost"];
  if (typeof direct === "number" && Number.isFinite(direct) && direct >= 0) {
    return direct;
  }
  for (const key of Object.keys(value).slice(0, 40)) {
    const child = value[key];
    if (typeof child === "object" && child !== null) {
      const found = findReportedCost(child, depth + 1, budget);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

function roundCost(value: number): number {
  assert(Number.isFinite(value) && value >= 0, "cost must be finite and non-negative");
  return Math.round(value * 1_000_000) / 1_000_000;
}

interface UsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  reportedCost: number;
  estimatedCost: number;
  allReported: boolean;
  steps: number;
  readonly pricing: ReturnType<typeof pricingForModel>;
}

function usageFromStep(
  acc: UsageAccumulator,
  step: StepResult<ToolSet>,
): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number | null;
  readonly estimated: boolean;
  readonly steps: number;
} {
  acc.steps += 1;
  const stepInput = nonNegativeInt(step.usage.inputTokens);
  const stepOutput = nonNegativeInt(step.usage.outputTokens);
  acc.inputTokens += stepInput;
  acc.outputTokens += stepOutput;
  const reported =
    findReportedCost(step.providerMetadata) ?? findReportedCost(step.usage.raw);
  if (reported !== null) {
    acc.reportedCost += reported;
  } else {
    acc.allReported = false;
  }
  if (acc.pricing !== null) {
    acc.estimatedCost +=
      stepInput * acc.pricing.inputPerToken + stepOutput * acc.pricing.outputPerToken;
  }
  let costUsd: number | null = null;
  let estimated = false;
  if (acc.allReported && acc.steps > 0) {
    costUsd = roundCost(acc.reportedCost);
  } else if (acc.pricing !== null) {
    costUsd = roundCost(acc.estimatedCost);
    estimated = true;
  }
  return {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    totalTokens: acc.inputTokens + acc.outputTokens,
    costUsd,
    estimated,
    steps: acc.steps,
  };
}

interface RunState {
  readonly actions: { value: number };
  readonly sourceReads: { value: number };
  readonly shellCalls: { value: number };
  readonly shellMs: { value: number };
  readonly scenario: ScenarioRecorder;
  readonly candidates: CandidateFinding[];
  readonly budgetExhausted: { value: boolean };
  readonly graph: StateGraph;
  finish: AgentFinish | null;
  readonly messages: ModelMessage[];
  readonly ctx: AgentContext;
}

function removeOldestExchange(messages: ModelMessage[]): boolean {
  assert(messages.length > 0, "message list must not be empty");
  if (messages.length <= 3) {
    return false;
  }
  let index = 1;
  while (index < messages.length && messages[index]?.role === "user") {
    index += 1;
  }
  if (index >= messages.length - 2) {
    return false;
  }
  let end = index + 1;
  if (messages[index]?.role === "assistant") {
    while (end < messages.length && messages[end]?.role === "tool") {
      end += 1;
    }
  }
  const removeCount = end - index;
  if (removeCount <= 0 || messages.length - removeCount < 2) {
    return false;
  }
  messages.splice(index, removeCount);
  return true;
}

export function compactModelMessages(messages: ModelMessage[]): ModelMessage[] {
  assert(Array.isArray(messages), "model messages must be an array");
  assert(MAX_MODEL_CONTEXT_CHARS > 0, "model context budget must be positive");
  if (messages.length <= 1) {
    return [...messages];
  }
  const working = [...messages];
  let iterations = 0;
  while (
    working.length > 2 &&
    JSON.stringify(working).length > MAX_MODEL_CONTEXT_CHARS &&
    iterations < 100
  ) {
    iterations += 1;
    if (!removeOldestExchange(working)) {
      break;
    }
  }
  const serialized = JSON.stringify(working).length;
  assert(serialized <= MAX_MODEL_CONTEXT_CHARS, "model context must stay bounded");
  assert(working.length > 0, "compact context must keep at least one message");
  return working;
}

function argsSummary(args: Record<string, unknown>): string {
  try {
    const text = JSON.stringify(args);
    assert(text.length >= 0, "serialized args length must be non-negative");
    return truncate(text, 200);
  } catch {
    return "(unserializable args)";
  }
}

function formatCompactObservation(outcome: BrowserObservation, state: RunState): string {
  const lines: string[] = [];
  if (outcome.error !== null) {
    lines.push(`ERROR: ${outcome.error}`);
  } else {
    lines.push(outcome.summary);
  }
  const snapshot = outcome.snapshot;
  if (snapshot !== null) {
    lines.push(`URL: ${snapshot.url}`, `TITLE: ${snapshot.title || "(none)"}`, "INTERACTIVE:");
    for (const element of snapshot.elements) {
      const detail = element.detail.length > 0 ? ` ${truncate(element.detail, 80)}` : "";
      lines.push(`[${element.ref}] ${element.role} "${truncate(element.label, 70)}"${detail}`);
    }
    lines.push("", "PAGE TEXT (excerpt):", truncate(snapshot.text, MAX_MODEL_TEXT_EXCERPT_CHARS));
  }
  lines.push(
    "",
    "FUNCTIONAL HISTORY:",
    truncate(state.graph.functionalHistory(6), 1_500),
    "",
    "OPEN FRONTIER:",
    truncate(state.graph.frontierSummary(), 800),
  );
  const text = truncate(lines.join("\n"), MAX_TOOL_OUTPUT_CHARS);
  assert(text.length <= MAX_TOOL_OUTPUT_CHARS + 3, "compact observation must stay bounded");
  return text;
}

function recordStateTransition(
  state: RunState,
  action: string,
  args: Record<string, unknown>,
  outcome: BrowserObservation,
): void {
  assert(action.length > 0, "state transition needs an action");
  if (outcome.snapshot === null) {
    return;
  }
  const previous = state.graph.currentStateId;
  const recorded = state.graph.recordState(outcome.snapshot, state.actions.value, null);
  if (recorded.stored) {
    state.graph.addEdge(
      previous,
      recorded.node.id,
      action,
      argsSummary(args),
      state.actions.value,
      outcome.ok,
    );
  }
  assert(state.graph.summary().nodes <= 500, "state graph nodes must stay bounded");
}

function recordScenario(
  state: RunState,
  driver: "browser" | "shell",
  action: string,
  args: Record<string, unknown>,
  evidence: readonly string[],
): void {
  assert(driver === "browser" || driver === "shell", "scenario driver must be valid");
  assert(action.length > 0, "scenario action must not be empty");
  const wasOverflow = state.scenario.overflow;
  try {
    recordScenarioStep(state.scenario, { driver, action, args, evidence });
  } catch {
    state.scenario.overflow = true;
  }
  if (!wasOverflow && state.scenario.overflow) {
    state.ctx.onEvent("scenario_overflow", { limit: 80 });
  }
  assert(state.scenario.steps.length <= 80, "recorded scenario must stay bounded");
}

async function awaitHumanControl(state: RunState): Promise<void> {
  const control = state.ctx.control;
  if (control === undefined || control === null) {
    return;
  }
  await control.waitIfPaused(state.ctx.signal);
  if (state.ctx.signal.aborted) {
    throw new SessionStoppedError();
  }
  assert(state.ctx.control === control, "human control must remain stable");
}

function createBrowserTool(
  state: RunState,
  name: (typeof BROWSER_TOOLS)[number],
  description: string,
  inputSchema: z.ZodTypeAny,
) {
  assert(description.length > 0, "browser tool needs a description");
  assert(state.ctx.maxSteps >= 1, "browser tool needs a positive max steps");
  return tool({
    description,
    inputSchema,
    execute: async (input: unknown): Promise<string> => {
      if (state.ctx.signal.aborted) {
        throw new SessionStoppedError();
      }
      if (state.finish !== null) {
        return "Session already finished.";
      }
      await awaitHumanControl(state);
      if (state.actions.value >= state.ctx.maxSteps) {
        const result: AgentFinish = {
          verdict: "blocked",
          summary: `Reached the ${state.ctx.maxSteps} action limit before finishing.`,
          findings: [],
        };
        state.finish = result;
        state.budgetExhausted.value = true;
        state.ctx.onEvent("finish", { ...result, findings: [] });
        saveCheckpoint(state);
        return "Action limit reached. Session finished.";
      }
      const seq = state.actions.value + 1;
      state.actions.value = seq;
      const args = isRecord(input) ? input : {};
      const outcome = await state.ctx.browser.execute(name, args, seq);
      emitStep(state.ctx, seq, name, args, outcome);
      recordStateTransition(state, name, args, outcome);
      recordScenario(
        state,
        "browser",
        name,
        args,
        outcome.screenshot === null ? [] : [outcome.screenshot],
      );
      saveCheckpoint(state);
      const used = `${state.actions.value}/${state.ctx.maxSteps}`;
      const budget = `\n\n[Budget: ${used} actions used. Call finish when done or blocked.]`;
      return `${formatCompactObservation(outcome, state)}${budget}`;
    },
  });
}

function emitShellEvent(
  ctx: AgentContext,
  seq: number,
  args: Record<string, unknown>,
  observation: {
    readonly ok: boolean;
    readonly summary: string;
    readonly error: string | null;
    readonly durationMs: number;
    readonly callId: string;
    readonly service: string;
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly timedOut: boolean;
    readonly truncated: boolean;
    readonly artifact: string | null;
  },
): void {
  assert(seq >= 1, "shell event sequence must be positive");
  assert(observation.callId.length > 0, "shell event needs a call id");
  ctx.onEvent("shell", {
    seq,
    tool: "shell",
    action: "exec",
    args: {
      command: truncate(String(args["command"] ?? ""), 1_000),
      service: observation.service,
    },
    ok: observation.ok,
    summary: observation.summary,
    error: observation.error,
    durationMs: observation.durationMs,
    callId: observation.callId,
    service: observation.service,
    exitCode: observation.exitCode,
    timedOut: observation.timedOut,
    truncated: observation.truncated,
    stdoutPreview: truncate(observation.stdout, 1_000),
    stderrPreview: truncate(observation.stderr, 1_000),
    artifact: observation.artifact,
  });
}

function shellBudgetText(state: RunState): string {
  return (
    `[Budget: ${state.shellCalls.value}/${SHELL_CALLS_MAX} shell calls, ` +
    `${state.shellMs.value}/${SHELL_TOTAL_MS_MAX} ms; ` +
    `${state.actions.value}/${state.ctx.maxSteps} browser actions used.]`
  );
}

function createShellTool(state: RunState) {
  assert(state.ctx.shell !== null, "shell tool requires a shell driver");
  assert(state.ctx.maxSteps >= 1, "shell tool needs a valid browser budget");
  return tool({
    description:
      "Run a bounded shell command inside an allowed target service for API, backend, CLI or " +
      "database checks.",
    inputSchema: shellSchema,
    execute: async (input: unknown): Promise<string> => {
      if (state.ctx.signal.aborted) {
        throw new SessionStoppedError();
      }
      if (state.finish !== null) {
        return "Session already finished.";
      }
      await awaitHumanControl(state);
      if (state.ctx.shell === null) {
        return "Shell is not available for this target.";
      }
      const parsed = shellSchema.safeParse(input);
      if (!parsed.success) {
        return "Invalid shell arguments.";
      }
      if (state.shellCalls.value >= SHELL_CALLS_MAX) {
        return `Shell call limit reached (${SHELL_CALLS_MAX}). Continue with browser verification.`;
      }
      const remainingMs = SHELL_TOTAL_MS_MAX - state.shellMs.value;
      if (remainingMs <= 0) {
        return "Shell time limit reached. Continue with browser verification.";
      }
      const requested = parsed.data.timeoutMs ?? SHELL_TIMEOUT_DEFAULT_MS;
      const effectiveTimeout = Math.max(1_000, Math.min(requested, remainingMs));
      const args: Record<string, unknown> = {
        command: parsed.data.command,
        timeoutMs: effectiveTimeout,
      };
      if (parsed.data.service !== undefined) {
        args["service"] = parsed.data.service;
      }
      const seq = state.shellCalls.value + 1;
      state.shellCalls.value = seq;
      saveCheckpoint(state);
      const observation = await state.ctx.shell.execute("exec", args, seq);
      state.shellMs.value = Math.min(
        SHELL_TOTAL_MS_MAX,
        state.shellMs.value + Math.max(0, Math.round(observation.durationMs)),
      );
      emitShellEvent(state.ctx, seq, args, observation);
      recordScenario(
        state,
        "shell",
        "exec",
        { ...args, service: observation.service },
        observation.artifact === null ? [] : [observation.artifact],
      );
      saveCheckpoint(state);
      const body = `${observation.text}\n\n${shellBudgetText(state)}`;
      assert(body.length <= MAX_TOOL_OUTPUT_CHARS + 1_000, "shell tool output must stay bounded");
      return truncate(body, MAX_TOOL_OUTPUT_CHARS);
    },
  });
}

function createProposeFindingTool(state: RunState) {
  assert(state !== null, "propose_finding tool needs run state");
  return tool({
    description:
      "Record a suspected bug candidate with a typed oracle. The referee replays recorded " +
      "steps from fresh target state and confirms it only if the oracle matches.",
    inputSchema: candidateSchema,
    execute: async (input: unknown): Promise<string> => {
      if (state.ctx.signal.aborted) {
        throw new SessionStoppedError();
      }
      if (state.finish !== null) {
        return "Session already finished.";
      }
      await awaitHumanControl(state);
      const parsed = candidateSchema.safeParse(input);
      if (!parsed.success) {
        return "Invalid finding candidate. Provide title, severity, expected, actual and oracle.";
      }
      if (state.candidates.length >= MAX_CANDIDATE_FINDINGS) {
        return `Finding candidate limit reached (${MAX_CANDIDATE_FINDINGS}).`;
      }
      const candidate = makeCandidateInput(
        state.candidates.length + 1,
        parsed.data,
        scenarioStepSeq(state.scenario),
      );
      state.candidates.push(candidate);
      state.ctx.onEvent("finding_candidate", { candidate });
      saveCheckpoint(state);
      return (
        `Candidate ${candidate.id} recorded. It is not confirmed until the referee reproduces ` +
        "it from fresh target state with the typed oracle."
      );
    },
  });
}

function createFinishTool(state: RunState) {
  assert(state !== null, "finish tool needs run state");
  return tool({
    description: "End the testing session with a verdict, summary and findings.",
    inputSchema: finishSchema,
    execute: async (input): Promise<string> => {
      if (state.ctx.signal.aborted) {
        throw new SessionStoppedError();
      }
      if (state.finish !== null) {
        return "Session already finished.";
      }
      const result = resultFromFinish(input);
      state.finish = result;
      state.ctx.onEvent("finish", { ...result, findings: result.findings });
      return "Session finished";
    },
  });
}

function createReadFileTool(state: RunState) {
  assert(state !== null, "read_file tool needs run state");
  return tool({
    description: "Read a bounded slice of a file from the attached repository branch.",
    inputSchema: readFileSchema,
    execute: async (input: unknown): Promise<string> => {
      if (state.ctx.signal.aborted) {
        throw new SessionStoppedError();
      }
      if (state.finish !== null) {
        return "Session already finished.";
      }
      const parsed = readFileSchema.safeParse(input);
      if (!parsed.success) {
        return "Invalid read_file arguments.";
      }
      const source = state.ctx.source;
      if (source === null) {
        return "No source repository is attached to this session.";
      }
      if (state.sourceReads.value >= MAX_SOURCE_READS) {
        return (
          `Source read limit reached (${MAX_SOURCE_READS}). ` +
          "Continue with browser verification."
        );
      }
      state.sourceReads.value += 1;
      const requestedPath = truncate(parsed.data.path, 400);
      try {
        const slice = readSourceFile(source, parsed.data.path, parsed.data.offset ?? 1);
        state.ctx.onEvent("source", {
          path: slice.path,
          ok: true,
          startLine: slice.startLine,
          endLine: slice.endLine,
          lineCount: slice.lineCount,
          truncated: slice.truncated,
          reads: state.sourceReads.value,
        });
        const header =
          `File ${slice.path} (lines ${slice.startLine}-${slice.endLine} of ` +
          `${slice.lineCount})${slice.truncated ? " [truncated]" : ""}:`;
        const text =
          `${header}\n${slice.content}\n\n` +
          `[Source reads: ${state.sourceReads.value}/${MAX_SOURCE_READS}]`;
        assert(text.length <= MAX_TOOL_OUTPUT_CHARS + 1_000, "source read output bounded");
        return truncate(text, MAX_TOOL_OUTPUT_CHARS);
      } catch (error) {
        const message = error instanceof SourceContextError
          ? error.message
          : errorText(error);
        state.ctx.onEvent("source", {
          path: requestedPath,
          ok: false,
          error: truncate(message, 400),
          reads: state.sourceReads.value,
        });
        return `Could not read ${requestedPath}: ${message}`;
      }
    },
  });
}

function createTools(state: RunState) {
  assert(BROWSER_TOOLS.length === 8, "browser tool registry must stay complete");
  assert(state.ctx.maxSteps >= 1, "tool creation needs a positive budget");
  const baseTools = {
    snapshot: createBrowserTool(
      state,
      "snapshot",
      "Read the current page URL, title, interactive elements and visible text.",
      emptyObjectSchema,
    ),
    click: createBrowserTool(
      state,
      "click",
      "Click the interactive element with the given ref from the latest snapshot.",
      refSchema,
    ),
    type: createBrowserTool(
      state,
      "type",
      "Fill a text input or textarea with text.",
      typeSchema,
    ),
    press: createBrowserTool(
      state,
      "press",
      "Press a keyboard key such as Enter, Escape, Tab or Control+a.",
      pressSchema,
    ),
    navigate: createBrowserTool(
      state,
      "navigate",
      "Navigate to a same-origin URL or relative path.",
      navigateSchema,
    ),
    scroll: createBrowserTool(
      state,
      "scroll",
      "Scroll the page up, down, left, right, top or bottom.",
      scrollSchema,
    ),
    back: createBrowserTool(
      state,
      "back",
      "Go back in browser history.",
      emptyObjectSchema,
    ),
    reload: createBrowserTool(
      state,
      "reload",
      "Reload the current page.",
      emptyObjectSchema,
    ),
    read_file: createReadFileTool(state),
    propose_finding: createProposeFindingTool(state),
    finish: createFinishTool(state),
  };
  if (state.ctx.shell === null) {
    return baseTools;
  }
  return { ...baseTools, shell: createShellTool(state) };
}

function saveCheckpoint(state: RunState): void {
  assert(state.messages.length > 0, "checkpoint needs messages");
  assert(state.actions.value >= 0, "checkpoint actions must be non-negative");
  assert(state.sourceReads.value >= 0, "source read count must be non-negative");
  assert(state.sourceReads.value <= MAX_SOURCE_READS, "source read count must be bounded");
  assert(state.shellCalls.value >= 0 && state.shellCalls.value <= SHELL_CALLS_MAX, "shell calls");
  assert(state.shellMs.value >= 0 && state.shellMs.value <= SHELL_TOTAL_MS_MAX, "shell ms");
  assert(state.scenario.steps.length <= 80, "scenario steps bounded");
  assert(state.candidates.length <= MAX_CANDIDATE_FINDINGS, "candidate findings bounded");
  const compacted = compactModelMessages(state.messages);
  if (compacted !== state.messages) {
    state.messages.splice(0, state.messages.length, ...compacted);
  }
  const stateGraph = state.graph.toSnapshot();
  const checkpoint = boundCheckpoint({
    version: 1,
    messages: state.messages,
    actions: state.actions.value,
    sourceReads: state.sourceReads.value,
    shellCalls: state.shellCalls.value,
    shellMs: state.shellMs.value,
    scenario: state.scenario.steps,
    scenarioOverflow: state.scenario.overflow,
    candidates: state.candidates,
    budgetExhausted: state.budgetExhausted.value,
    stateGraph,
    finish: state.finish,
  });
  state.ctx.state.save(checkpoint);
}

function initialMessages(
  checkpoint: AgentCheckpoint | null,
  ctx: AgentContext,
): ModelMessage[] {
  if (checkpoint === null) {
    return [{ role: "user", content: buildUserPrompt(ctx) }];
  }
  assert(checkpoint.actions >= 0, "checkpoint actions must be non-negative");
  return [
    ...checkpoint.messages,
    {
      role: "user",
      content: buildResumePrompt(
        ctx,
        checkpoint.actions,
        checkpoint.shellCalls,
        checkpoint.shellMs,
      ),
    },
  ];
}

export function agentStepLimit(maxSteps: number): number {
  assert(
    Number.isInteger(maxSteps) && maxSteps >= 1 && maxSteps <= 60,
    "agent max steps out of range",
  );
  const nonBrowser = MAX_SOURCE_READS + SHELL_CALLS_MAX + MAX_CANDIDATE_FINDINGS +
    MAX_NON_BROWSER_STEPS;
  const limit = Math.min(MAX_AGENT_STEP_LIMIT, maxSteps + nonBrowser);
  assert(limit > maxSteps && limit <= MAX_AGENT_STEP_LIMIT, "agent step limit must be bounded");
  assert(limit >= maxSteps + SHELL_CALLS_MAX, "agent step limit must cover shell actions");
  return limit;
}

async function generateWithAgent(
  ctx: AgentContext,
  state: RunState,
  tools: ReturnType<typeof createTools>,
  model: ReturnType<typeof createLanguageModel>,
  controller: AbortController,
  messages: ModelMessage[],
): Promise<string> {
  assert(messages.length > 0, "agent messages must not be empty");
  assert(MODEL_MAX_RETRIES >= 0 && MODEL_MAX_RETRIES <= 5, "model retries must stay bounded");
  let finalText = "";
  const usage: UsageAccumulator = {
    inputTokens: 0,
    outputTokens: 0,
    reportedCost: 0,
    estimatedCost: 0,
    allReported: true,
    steps: 0,
    pricing: pricingForModel(ctx.model),
  };
  const result = await generateText({
    model,
    system: systemPrompt(
      ctx.maxSteps,
      ctx.source !== null,
      ctx.shell !== null,
      ctx.shellServices ?? [],
    ),
    messages: [...messages],
    tools,
    toolCallConcurrency: 1,
    maxRetries: MODEL_MAX_RETRIES,
    abortSignal: controller.signal,
    prepareStep: ({ messages: stepMessages }) => ({
      messages: compactModelMessages(stepMessages),
    }),
    stopWhen: [
      stepCountIs(agentStepLimit(ctx.maxSteps)),
      () => state.finish !== null,
    ],
    onStepFinish: (step) => {
      if (step.text.trim().length > 0) {
        finalText = truncate(step.text, MAX_CONTENT_CHARS);
        ctx.onEvent("assistant", { text: finalText });
      }
      ctx.onEvent("usage", usageFromStep(usage, step));
      appendStep(state.messages, step);
      saveCheckpoint(state);
    },
  });
  assert(result !== null, "model generation must return a result");
  assert(agentStepLimit(ctx.maxSteps) <= MAX_AGENT_STEP_LIMIT, "agent step cap bounded");
  return result.text || finalText;
}

function assembleAgentResult(state: RunState, finish: AgentFinish): AgentResult {
  assert(finish.summary.length > 0, "agent result needs a summary");
  assert(state.scenario.steps.length <= 80, "agent scenario must stay bounded");
  assert(state.candidates.length <= MAX_CANDIDATE_FINDINGS, "agent candidates must stay bounded");
  const stateGraph = state.graph.toSnapshot();
  assert(stateGraph.nodes.length <= 500, "agent state graph must stay bounded");
  return {
    verdict: finish.verdict,
    summary: finish.summary,
    findings: finish.findings,
    candidates: [...state.candidates],
    scenario: [...state.scenario.steps],
    scenarioOverflow: state.scenario.overflow,
    budgetExhausted: state.budgetExhausted.value,
    stateGraph,
  };
}

function resumedAgentResult(checkpoint: AgentCheckpoint): AgentResult | null {
  if (checkpoint.finish === null) {
    return null;
  }
  assert(checkpoint.finish.summary.length > 0, "checkpoint finish needs summary");
  assert(checkpoint.scenario.length <= 80, "checkpoint scenario must be bounded");
  assert(checkpoint.candidates.length <= MAX_CANDIDATE_FINDINGS, "checkpoint candidates bounded");
  const graph = checkpoint.stateGraph === null
    ? new StateGraph().toSnapshot()
    : checkpoint.stateGraph;
  return {
    ...checkpoint.finish,
    candidates: checkpoint.candidates,
    scenario: checkpoint.scenario,
    scenarioOverflow: checkpoint.scenarioOverflow,
    budgetExhausted: checkpoint.budgetExhausted,
    stateGraph: graph,
  };
}

function buildRunState(
  checkpoint: AgentCheckpoint | null,
  messages: ModelMessage[],
  ctx: AgentContext,
): RunState {
  assert(messages.length > 0, "run state needs messages");
  assert(ctx.maxSteps >= 1 && ctx.maxSteps <= 60, "run state needs bounded steps");
  const graph = checkpoint?.stateGraph === null || checkpoint?.stateGraph === undefined
    ? new StateGraph()
    : StateGraph.fromSnapshot(checkpoint.stateGraph);
  if (graph === null) {
    throw new Error("checkpoint state graph is invalid");
  }
  if (graph.currentStateId === null) {
    const initial = graph.recordState(ctx.initialSnapshot, 0, null);
    if (!initial.stored) {
      throw new Error("initial state could not be stored");
    }
  }
  assert(graph.currentStateId !== null, "run state graph needs a current state");
  const runState: RunState = {
    actions: { value: checkpoint?.actions ?? 0 },
    sourceReads: { value: checkpoint?.sourceReads ?? 0 },
    shellCalls: { value: checkpoint?.shellCalls ?? 0 },
    shellMs: { value: checkpoint?.shellMs ?? 0 },
    scenario: {
      steps: [...(checkpoint?.scenario ?? [])],
      overflow: checkpoint?.scenarioOverflow ?? false,
    },
    candidates: [...(checkpoint?.candidates ?? [])],
    budgetExhausted: { value: checkpoint?.budgetExhausted ?? false },
    graph,
    finish: null,
    messages,
    ctx,
  };
  assert(runState.actions.value >= 0 && runState.actions.value <= 60, "resumed actions bounded");
  assert(runState.sourceReads.value >= 0, "resumed source reads must be non-negative");
  assert(runState.sourceReads.value <= MAX_SOURCE_READS, "resumed source reads bounded");
  assert(runState.shellCalls.value >= 0, "resumed shell calls must be non-negative");
  assert(runState.shellCalls.value <= SHELL_CALLS_MAX, "resumed shell calls bounded");
  assert(runState.shellMs.value >= 0, "resumed shell ms must be non-negative");
  assert(runState.shellMs.value <= SHELL_TOTAL_MS_MAX, "resumed shell ms bounded");
  assert(runState.scenario.steps.length <= 80, "resumed scenario bounded");
  assert(runState.candidates.length <= MAX_CANDIDATE_FINDINGS, "resumed candidates bounded");
  return runState;
}

export async function runAgent(ctx: AgentContext): Promise<AgentResult> {
  assert(ctx.instruction.length > 0, "agent needs an instruction");
  assert(ctx.maxSteps >= 1 && ctx.maxSteps <= 60, "agent max steps out of range");
  assert(ctx.sessionId.length > 0, "agent needs a session id");
  if (ctx.signal.aborted) {
    throw new SessionStoppedError();
  }
  let checkpoint: AgentCheckpoint | null = null;
  try {
    checkpoint = parseAgentCheckpoint(ctx.state.load());
  } catch {
    checkpoint = null;
  }
  if (checkpoint !== null) {
    const resumed = resumedAgentResult(checkpoint);
    if (resumed !== null) {
      return resumed;
    }
  }
  const messages = initialMessages(checkpoint, ctx);
  const runState = buildRunState(checkpoint, messages, ctx);
  const tools = createTools(runState);
  const model = ctx.languageModel ?? createLanguageModel(ctx.model);
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (ctx.signal.aborted) {
    controller.abort();
  } else {
    ctx.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timeout = runTimeoutMs();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const text = await generateWithAgent(ctx, runState, tools, model, controller, messages);
    if (runState.finish !== null) {
      return assembleAgentResult(runState, runState.finish);
    }
    const summary = truncate(
      text.trim() || "Agent returned no final message.",
      MAX_SUMMARY_CHARS,
    );
    runState.budgetExhausted.value = true;
    return assembleAgentResult(runState, { verdict: "unknown", summary, findings: [] });
  } catch (error) {
    if (ctx.signal.aborted) {
      throw new SessionStoppedError();
    }
    if (controller.signal.aborted) {
      throw new Error(`agent timed out after ${timeout} ms`);
    }
    if (error instanceof SessionStoppedError) {
      throw error;
    }
    throw new Error(errorText(error));
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
    assert(controller.signal.aborted || !ctx.signal.aborted, "abort state must be consistent");
  }
}
