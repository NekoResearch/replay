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
import { createHash } from "node:crypto";
import { assert } from "../manifest.ts";
import {
  BROWSER_ACTIONS_MAX,
  MAX_AGENT_STEP_LIMIT,
  SCENARIO_STEPS_MAX,
  VIEWPORT_HEIGHT_MAX,
  VIEWPORT_HEIGHT_MIN,
  VIEWPORT_WIDTH_MAX,
  VIEWPORT_WIDTH_MIN,
} from "../core/limits.ts";
import { formatSnapshot } from "./browser.ts";
import {
  DEFAULT_SESSION_TIME_BUDGET_MS,
  buildSessionSchedule,
  createDeadlineView,
  reanchorExploreDeadline,
  MAX_SESSION_TIME_BUDGET_MS,
  MIN_SESSION_TIME_BUDGET_MS,
  type DeadlineView,
  type SessionSchedule,
} from "../core/time-budget.ts";
import {
  createCandidateLedger,
  flushLedgerForDeadline,
  parseCandidateLedger,
  proposeCandidate,
  rejectCandidate,
  type CandidateLedger,
} from "../core/findings/ledger.ts";
import {
  buildMissionPortfolio,
  completeActiveMission,
  discoverCapabilities,
  missionPromptLines,
  parseMissionPlannerState,
  portfolioCoverage,
  recordPlannerTurn,
  selectNextMission,
  updateDiscovery,
  type MissionPlannerState,
  type MissionOutcome,
} from "../core/portfolio.ts";
import { armAllowsReadFile, armPromptLines, type DiscoveryArm } from "../core/arms.ts";
import {
  defaultInvariantProfile,
  effectiveViewports,
  formatViewportPresets,
  isIgnoredRoute,
  type InvariantProfile,
} from "../core/invariants/profile.ts";
import {
  renderBoundaryGuidance,
  renderInvariantTasks,
  renderOnlineEvaluationNotice,
  renderProbePlan,
} from "../core/invariants/render.ts";
import type { Invariant } from "../core/invariants/invariant.ts";
import type { SoftwareModel, SymbolObservation } from "../core/invariants/model.ts";
import type { ProbeTask } from "../core/invariants/probe.ts";
import {
  evaluateInvariants,
  evaluationSymbolSummary,
  type InvariantEvaluationResult,
} from "../core/invariants/eval.ts";
import {
  directionPromptLines,
  type DirectionBudget,
  type PlannedDirection,
} from "../core/directions.ts";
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
import { evaluateOracle, oracleSchema, type OracleSpec } from "../verifier/oracle.ts";
import {
  buildDiscoveryPrepass,
  discoveryPromptLines,
  discoveryPlanSchema,
  parseDiscoveryPlan,
  parseDiscoveryPlanOrNull,
  type DiscoveryPlan,
  type DiscoveryPrepass,
} from "../core/discovery.ts";
import {
  CANDIDATE_REPLAY_STEPS_MAX,
  compressScenarioSteps,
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

export class ModelTurnTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelTurnTimeoutError";
  }
}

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
  readonly discoveryPrepass: DiscoveryPrepass | null;
  readonly discoveryPlan: DiscoveryPlan | null;
  readonly observations: readonly SymbolObservation[];
  readonly invariantEvaluations: readonly InvariantEvaluationResult[];
  readonly ledger: CandidateLedger;
  readonly portfolio: MissionPlannerState | null;
  readonly deadlineReached: boolean;
  readonly tokenBudgetExhausted: boolean;
}

export interface AgentCheckpoint {
  readonly version: 2;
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
  readonly discoveryPlan: DiscoveryPlan | null;
  readonly stuckCount: number;
  readonly ledger: CandidateLedger;
  readonly portfolio: MissionPlannerState | null;
  readonly deadlineAtMs: number | null;
  readonly remainingMs: number | null;
  readonly timeBudgetMs: number;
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
  readonly timeBudgetMs?: number;
  readonly verificationAttemptCostMs?: number;
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  readonly schedule?: SessionSchedule;
  readonly requiredClaims?: readonly string[];
  readonly regressionCount?: number;
  readonly model: string;
  readonly languageModel?: LanguageModel;
  readonly signal: AbortSignal;
  readonly browser: BrowserCapability;
  readonly shell: ShellCapability | null;
  readonly shellServices?: readonly string[];
  readonly control?: AgentControl | null;
  readonly initialSnapshot: BrowserSnapshot;
  readonly discoveryEnabled?: boolean;
  readonly invariantProfile?: InvariantProfile;
  readonly invariantProfileHash?: string | null;
  readonly targetModel?: SoftwareModel;
  readonly targetInvariants?: readonly Invariant[];
  readonly targetProbes?: readonly ProbeTask[];
  readonly arm?: DiscoveryArm;
  readonly direction?: PlannedDirection | null;
  readonly state: AgentStateStore;
  readonly onEvent: (type: string, data: Record<string, unknown>) => void;
}

const MAX_CONTENT_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_SYSTEM_PROMPT_CHARS = 10_000;
const MAX_FINDINGS = 30;
const MAX_TOOL_OUTPUT_CHARS = 16_000;
const MAX_USER_PROMPT_CHARS = 48_000;
const MAX_SOURCE_READS = 12;
const MAX_CHECKPOINT_CHARS = 3_000_000;
const MAX_CHECKPOINT_MESSAGES = 200;
const MAX_MODEL_CONTEXT_CHARS = 72_000;
const MAX_MODEL_TEXT_EXCERPT_CHARS = 1_800;
const MODEL_MAX_RETRIES = 2;
const MODEL_TURN_TIMEOUT_DEFAULT_MS = 120_000;
const MODEL_TURN_TIMEOUT_MIN_MS = 50;
function modelTurnTimeoutMs(): number {
  const raw = process.env["REPLAY_MODEL_TURN_TIMEOUT_MS"];
  if (raw === undefined || raw.length === 0) return MODEL_TURN_TIMEOUT_DEFAULT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= MODEL_TURN_TIMEOUT_MIN_MS &&
    value <= MODEL_TURN_TIMEOUT_DEFAULT_MS ? Math.trunc(value) : MODEL_TURN_TIMEOUT_DEFAULT_MS;
}
const MAX_NON_BROWSER_STEPS = 16;
const MAX_MODEL_TOKENS_SAFETY = 50_000_000;
const MAX_MODEL_COST_USD_SAFETY = 1_000;
const MAX_MACRO_PRIMITIVES = 12;
const MAX_MACRO_FIELDS = 8;
const PORTFOLIO_REFRESH_ACTIONS = 5;
const STUCK_WARNING_THRESHOLD = 2;
const FINISH_RESERVE_ACTIONS = 2;
const MAX_AGENT_TURNS = 4;
const MAX_ONLINE_OBSERVATIONS = 500;
const CONTINUE_PROMPT =
  "Continue testing with a tool call now. Do not reply with plain text only; " +
  "call finish when the session is done.";
const BROWSER_TOOLS = [
  "snapshot",
  "click",
  "type",
  "press",
  "navigate",
  "scroll",
  "resize",
  "back",
  "reload",
] as const;
const SEVERITIES: readonly FindingSeverity[] = ["blocker", "major", "minor", "note"];
const VERDICTS: readonly SessionVerdict[] = ["passed", "failed", "blocked"];

function visibleSource(ctx: AgentContext): SourceContext | null {
  assert(ctx !== null && typeof ctx === "object", "visible source needs context");
  assert(ctx.arm === undefined || ctx.arm.length > 0, "visible source arm must be valid");
  if (ctx.source === null) {
    return null;
  }
  if (ctx.arm !== undefined && !armAllowsReadFile(ctx.arm)) {
    return null;
  }
  return ctx.source;
}

function effectiveBudget(ctx: AgentContext): DirectionBudget {
  const fallbackSourceReads = visibleSource(ctx) === null ? 0 : MAX_SOURCE_READS;
  const raw = ctx.direction?.budget ?? {
    browserActions: ctx.maxSteps,
    sourceReads: fallbackSourceReads,
    shellCalls: SHELL_CALLS_MAX,
  };
  const allowedSourceReads = visibleSource(ctx) === null ? 0 : raw.sourceReads;
  const budget: DirectionBudget = {
    browserActions: Math.max(1, Math.min(ctx.maxSteps, raw.browserActions)),
    sourceReads: Math.max(0, Math.min(MAX_SOURCE_READS, allowedSourceReads)),
    shellCalls: Math.max(0, Math.min(SHELL_CALLS_MAX, raw.shellCalls)),
  };
  assert(budget.browserActions <= ctx.maxSteps, "effective browser budget bounded");
  assert(budget.sourceReads <= MAX_SOURCE_READS, "effective source budget bounded");
  return budget;
}

function sourceReadsEnabled(ctx: AgentContext): boolean {
  assert(ctx !== null && typeof ctx === "object", "source read check needs context");
  assert(typeof effectiveBudget(ctx).sourceReads === "number", "source read budget exists");
  if (visibleSource(ctx) === null) {
    return false;
  }
  return effectiveBudget(ctx).sourceReads > 0;
}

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
const resizeSchema = z.object({
  width: z.number().int().min(VIEWPORT_WIDTH_MIN).max(VIEWPORT_WIDTH_MAX),
  height: z.number().int().min(VIEWPORT_HEIGHT_MIN).max(VIEWPORT_HEIGHT_MAX),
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
  invariantId: z.string().min(1).max(80).optional(),
  oracle: oracleSchema,
});
const finishSchema = z.object({
  status: z.enum(["passed", "failed", "blocked"]),
  summary: z.string(),
  findings: z.array(findingSchema),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  assert(value !== undefined, "record check input must exist");
  assert(typeof value !== "function" && typeof value !== "symbol", "record check needs data");
  const record = typeof value === "object" && value !== null && !Array.isArray(value);
  assert(record || value === null || typeof value !== "object", "record type check");
  return record;
}

function truncate(value: string, limit: number): string {
  assert(limit > 0 && limit <= 1_000_000, "truncate limit must be positive and bounded");
  assert(typeof value === "string", "truncate value must be text");
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function errorText(error: unknown): string {
  assert(error !== undefined, "error text input must exist");
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 800);
  assert(message.length <= 800, "error text must stay bounded");
  return message;
}

function shellPromptLines(shellServices: readonly string[]): string[] {
  assert(SHELL_CALLS_MAX >= 1, "shell prompt needs bounded calls");
  assert(SHELL_TOTAL_MS_MAX >= 1_000, "shell prompt needs bounded time");
  const lines = [
    "- Use shell for bounded API, backend, database or CLI checks inside the target.",
    "- Shell commands execute only inside the isolated target container, never on the host.",
    `- You have at most ${SHELL_CALLS_MAX} shell calls and ` +
      `${SHELL_TOTAL_MS_MAX / 1_000} seconds total shell execution.`,
  ];
  if (shellServices.length > 0) {
    lines.push(`- Allowed shell services: ${shellServices.join(", ")}.`);
  }
  assert(lines.length >= 3 && lines.length <= 4, "shell prompt lines bounded");
  return lines;
}

function sourcePromptLines(hasSource: boolean): string[] {
  assert(typeof hasSource === "boolean", "source prompt flag must be boolean");
  const lines = hasSource
    ? [
        "- Use read_file only to inspect the attached source repository.",
        "- Branch context describes changes on the current code branch.",
        "- Derive concrete invariants from the changed code, then verify every affected flow.",
        "- Use read_file to inspect files in the attached repository when the diff is not enough.",
        "- Do not report a finding from code inspection alone; confirm it in the running app.",
      ]
    : ["- No source repository or read_file tool is available for this session."];
  assert(lines.length >= 1 && lines.length <= 5, "source prompt lines bounded");
  return lines;
}

function discoveryModePromptLines(invariants: readonly Invariant[]): string[] {
  assert(FINISH_RESERVE_ACTIONS >= 1, "discovery reserve must be positive");
  const lines = [
    "- Discovery mode: start by calling submit_discovery_plan with 1 to 5 bounded checks " +
      "from the deterministic prepass. Browser and shell tools stay locked until it succeeds.",
    "- Follow the plan one check at a time. Use the oracle template library for typed " +
      "oracles instead of inventing new assertion shapes.",
    "- A candidate whose typed oracle does not match the observed failure is rejected before " +
      "the referee; fix the oracle or finish with what you actually observed.",
    "- The oracle must assert the observed failure condition (for example body code 500 " +
      "when the API reports 500), not the desired healthy behavior.",
    ...renderBoundaryGuidance(invariants),
    "- After a layout anomaly appears in LAYOUT WARNINGS, snapshot the page and confirm it " +
      "with oracle kind layout_issue using a warning substring.",
    "- Call propose_finding immediately when you observe a defect; do not save findings for " +
      "the end. Include invariantId when the finding maps to a rendered target invariant.",
    "- Do not finish after only the happy paths when planned checks or boundary cases remain.",
    "- Reserve the final part of your time budget for propose_finding and finish. " +
      "Do not start a new workflow when little time remains.",
  ];
  assert(lines.length >= 10 && lines.length <= 18, "discovery prompt lines must stay bounded");
  return lines;
}

function boundedGuardrailList(items: readonly string[], maxItems: number): string {
  assert(maxItems >= 1 && maxItems <= 8, "guardrail display limit bounded");
  const joined = items.slice(0, maxItems).map((item) => item.slice(0, 80)).join(", ");
  const bounded = joined.length > 400 ? `${joined.slice(0, 397)}...` : joined;
  assert(bounded.length <= 400, "bounded guardrail list must stay short");
  return bounded;
}

function profileGuardrailLines(profile: InvariantProfile): string[] {
  assert(profile.version === 1, "profile guardrails need profile");
  const lines: string[] = [];
  if (profile.scope.ignoredRoutes.length > 0) {
    lines.push("- Do not navigate to profile-ignored routes: " +
      boundedGuardrailList(profile.scope.ignoredRoutes, 8) + ".");
  }
  if (profile.scope.destructiveActionGuardrails.length > 0) {
    lines.push("- Respect destructive action guardrails: " +
      boundedGuardrailList(profile.scope.destructiveActionGuardrails, 6) + ".");
  }
  if (profile.explorationPolicy.stopConditions.length > 0) {
    lines.push("- Stop and report when these conditions occur: " +
      boundedGuardrailList(profile.explorationPolicy.stopConditions, 6) + ".");
  }
  const policy = profile.explorationPolicy;
  lines.push(
    `- Exploration policy: breadth ${policy.breadth}, depth ${policy.depth}, ` +
      `shrink ${policy.shrink ? "on" : "off"}, retry ${policy.retry}.`,
  );
  const weights = Object.entries(policy.actionWeights).slice(0, 6)
    .map(([key, value]) => `${key}=${value}`).join(", ");
  if (weights.length > 0) lines.push(`- Action weights: ${weights.slice(0, 240)}.`);
  const tolerances = profile.tolerances;
  lines.push(
    `- Tolerances: rounding ${tolerances.rounding}, debounce ${tolerances.debounceMs}ms, ` +
      `eventual consistency ${tolerances.eventualConsistencyMs}ms, ` +
      `collation ${tolerances.collation}.`,
  );
  const env = profile.environment;
  const envParts: string[] = [];
  if (env.modes.length > 0) envParts.push(`modes ${boundedGuardrailList(env.modes, 4)}`);
  const flagParts = Object.entries(env.featureFlags).slice(0, 6)
    .map(([key, enabled]) => `${key}=${enabled ? "on" : "off"}`);
  if (flagParts.length > 0) envParts.push(`flags ${flagParts.join(", ")}`);
  if (env.seedAssumptions.length > 0) {
    envParts.push(`seeds ${boundedGuardrailList(env.seedAssumptions, 3)}`);
  }
  if (env.resetHooks.length > 0) {
    envParts.push(`reset ${boundedGuardrailList(env.resetHooks, 3)}`);
  }
  if (envParts.length > 0) {
    lines.push(`- Environment context: ${envParts.join("; ").slice(0, 380)}.`);
  }
  if (profile.roles.length > 0) {
    const roles = profile.roles.slice(0, 6).map((role) => {
      const refs = role.usernameEnv !== null && role.passwordEnv !== null
        ? ` (env ${role.usernameEnv}/${role.passwordEnv})`
        : "";
      return `${role.id}${refs}`;
    }).join(", ");
    lines.push(`- Declared roles: ${roles.slice(0, 380)}.`);
  }
  assert(lines.length <= 9, "profile guardrail lines bounded");
  assert(lines.every((line) => line.length <= 500), "guardrail lines must stay bounded");
  return lines;
}

function systemPrompt(
  maxSteps: number,
  remainingMs: number,
  portfolio: MissionPlannerState | null,
  hasSource: boolean,
  hasShell: boolean,
  shellServices: readonly string[],
  discoveryEnabled: boolean,
  arm: DiscoveryArm | undefined,
  profile: InvariantProfile,
  invariants: readonly Invariant[],
): string {
  assert(remainingMs >= 0, "remaining time must be non-negative");
  const viewportText = formatViewportPresets(effectiveViewports(profile));
  const lines = [
    "You are Replay, an autonomous end-to-end QA agent for software applications.",
    "You drive a real headless browser against one deployed application target.",
    `Use browser tools: ${BROWSER_TOOLS.join(", ")}.`,
    `Use resize with the configured viewport presets: ${viewportText}.`,
    ...profileGuardrailLines(profile),
    "Use propose_finding to record a suspected bug with a typed oracle, then finish.",
    "You operate under a wall-clock time budget, not a fixed action count.",
    `- Approximately ${Math.max(0, Math.ceil(remainingMs / 1_000))} seconds remain.`,
    "Use most of your time budget: cover planned flows plus boundary, state and layout cases.",
    "- Prioritize functional workflow and data/state defects: exercise create, edit, delete, " +
      "validation, filters, sorting, navigation, persistence and role boundaries end to end.",
    "- Re-check transient loading or empty-shell states before reporting; avoid repeating the " +
      "same viewport or scroll checks once verified.",
    "Every assistant turn must call at least one tool. Never reply with plain text only.",
    "Rules:",
    "- Only interact with the target. External requests are blocked.",
    `- You have at most ${maxSteps} browser actions.`,
    "- Element refs (e0, e1...) come from the most recent snapshot.",
    "- Re-read the snapshot after every action.",
    "- Never invent behavior. Record only behavior you observed in the running application.",
    "- If target notes include test credentials, use them to sign in instead of guessing.",
    "- Users may give only a high-level goal; you own the verification.",
    "- Use the target-derived invariants shown in the prompt and test each applicable flow.",
    "- Call propose_finding with a deterministic oracle matching the failure after fresh replay.",
    "- Browser tool results include automatic ONLINE INVARIANT CHECK notices; treat FALSIFIED " +
      "invariants as failure signals and verify or propose them.",
    "- The oracle must check observed state, shell stdout/exit, HTTP status or a browser " +
      "detector; do not use subjective prose as the oracle.",
    "- Finish status is advisory. The referee reproduces candidates from fresh state and " +
      "derives the final verdict.",
    "- Findings passed directly to finish are unverified candidates, not confirmed.",
    "- Call finish before the time budget expires; finish is never blocked by action counts.",
    "- Finish by calling finish with status, summary and any advisory findings.",
    ...(portfolio === null ? [] : missionPromptLines(portfolio)),
    "- Prefer complete_mission to mark an active mission complete, blocked or no-yield.",
  ];
  if (arm !== undefined) {
    lines.push(...armPromptLines(arm));
  }
  if (hasShell) {
    lines.push(...shellPromptLines(shellServices));
  }
  lines.push(...sourcePromptLines(hasSource));
  if (discoveryEnabled) {
    lines.push(...discoveryModePromptLines(invariants));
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

function buildUserPrompt(ctx: AgentContext, discoveryPrepass: DiscoveryPrepass | null): string {
  assert(ctx.instruction.length > 0, "agent instruction must not be empty");
  assert(ctx.maxSteps >= 1 && ctx.maxSteps <= BROWSER_ACTIONS_MAX, "agent max steps out of range");
  const initial = formatSnapshot(ctx.initialSnapshot);
  const discoveryLines = discoveryPrepass === null
    ? []
    : discoveryPromptLines(discoveryPrepass);
  const targetInvariantLines = discoveryPrepass !== null ||
    ctx.targetInvariants === undefined || ctx.targetInvariants.length === 0
    ? []
    : [
        "",
        ...renderInvariantTasks(ctx.targetInvariants, {
          maxTasks: 24,
          maxChars: 6_000,
          arm: ctx.arm ?? "black-box",
        }),
        ...renderBoundaryGuidance(ctx.targetInvariants),
      ];
  const probeLines = ctx.targetProbes === undefined || ctx.targetProbes.length === 0
    ? []
    : ["", ...renderProbePlan(ctx.targetProbes)];
  const targetLines: string[] = [];
  if (ctx.targetName !== null && ctx.targetName.length > 0) {
    targetLines.push(`Target: ${ctx.targetName}`);
  }
  if (ctx.targetDescription !== null && ctx.targetDescription.trim().length > 0) {
    targetLines.push(`Target notes: ${truncate(ctx.targetDescription.trim(), 1_000)}`);
  }
  const budget = effectiveBudget(ctx);
  const directionLines = ctx.direction === undefined || ctx.direction === null
    ? []
    : directionPromptLines(ctx.direction);
  const browserLine = budget.sourceReads > 0
    ? `You have ${ctx.maxSteps} browser actions and up to ${budget.sourceReads} source reads.`
    : `You have ${ctx.maxSteps} browser actions.`;
  const timeBudgetMs = ctx.schedule?.totalMs ?? ctx.timeBudgetMs ??
    DEFAULT_SESSION_TIME_BUDGET_MS;
  const budgetLines = [
    `Time budget: ${Math.round(timeBudgetMs / 1_000)} seconds.`,
    `${browserLine} Begin testing and call finish when done.`,
  ];
  if (ctx.shell !== null) {
    budgetLines.push(
      `Shell budget: ${budget.shellCalls} calls and ${SHELL_TOTAL_MS_MAX / 1_000} seconds ` +
        "total. Use shell for backend, API or database checks.",
    );
  }
  const prompt = [
    `Target application: ${ctx.targetUrl}`,
    ...targetLines,
    ...sourceContextLines(visibleSource(ctx)),
    ...directionLines,
    "",
    "Instruction:",
    ctx.instruction,
    ...probeLines,
    ...discoveryLines,
    ...targetInvariantLines,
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
  const source = visibleSource(ctx);
  const sourceLines = source === null
    ? []
    : [
        `Branch under verification: ${source.branch} (${source.revision})`,
        `Changed files: ${source.changedFiles.length}`,
      ];
  const budget = effectiveBudget(ctx);
  const shellLine = ctx.shell === null
    ? []
    : [
        `Shell used: ${shellCalls}/${budget.shellCalls} calls, ` +
          `${shellMs}/${SHELL_TOTAL_MS_MAX} ms.`,
      ];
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
    `Time budget total: ${Math.round((ctx.schedule?.totalMs ?? ctx.timeBudgetMs ??
      DEFAULT_SESSION_TIME_BUDGET_MS) / 1_000)} seconds. ` +
      `Action safety counter: ${actions}/${ctx.maxSteps}.`,
    `Remaining action safety count: ${remaining}.`,
    ...shellLine,
    ...(ctx.targetProbes === undefined || ctx.targetProbes.length === 0
      ? []
      : ["", ...renderProbePlan(ctx.targetProbes).slice(0, 14)]),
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

function parseCheckpointDiscoveryPlan(raw: unknown): DiscoveryPlan | null | undefined {
  if (raw === undefined || raw === null) {
    return null;
  }
  const plan = parseDiscoveryPlanOrNull(raw);
  return plan === null ? undefined : plan;
}

function parseCheckpointStuckCount(raw: unknown): number | null {
  if (raw === undefined) {
    return 0;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 60) {
    return null;
  }
  assert(raw >= 0 && raw <= 60, "stuck count must stay bounded");
  return raw;
}

function parseCheckpointDiscovery(raw: Record<string, unknown>): {
  readonly plan: DiscoveryPlan | null;
  readonly stuckCount: number;
} | null {
  const plan = parseCheckpointDiscoveryPlan(raw["discoveryPlan"]);
  if (plan === undefined) return null;
  const stuckCount = parseCheckpointStuckCount(raw["stuckCount"]);
  if (stuckCount === null) return null;
  return { plan, stuckCount };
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
  if (
    typeof actions !== "number" || !Number.isInteger(actions) ||
    actions < 0 || actions > BROWSER_ACTIONS_MAX
  ) {
    return null;
  }
  for (const message of messages) {
    if (!isRecord(message) || typeof message["role"] !== "string") {
      return null;
    }
  }
  return { messages, actions };
}

function parseCheckpointLedger(
  raw: unknown,
  candidates: readonly CandidateFinding[],
): CandidateLedger | null {
  if (raw === undefined) {
    let ledger = createCandidateLedger();
    for (const candidate of candidates) {
      const proposed = proposeCandidate(ledger, {
        id: candidate.id,
        area: candidate.invariantId ?? "exploration",
        title: candidate.title,
        severity: candidate.severity,
        expected: candidate.expected.length > 0 ? candidate.expected : "(unspecified expected)",
        actual: candidate.actual.length > 0 ? candidate.actual : "(unspecified actual)",
        invariantId: candidate.invariantId ?? null,
        oracleKind: candidate.oracle.kind,
        oracleSignature: JSON.stringify(candidate.oracle),
        replayAnchor: {
          checkpointHash: "legacy",
          startStep: candidate.replayStart ?? 0,
          endStep: candidate.replayEnd ?? candidate.stepCount,
        },
        evidencePaths: [],
        dedupeKey: `candidate:${candidate.id}`,
        createdAtMs: Date.now(),
      });
      ledger = proposed.ledger;
    }
    return ledger;
  }
  return parseCandidateLedger(raw);
}

function parseCheckpointDeadline(raw: Record<string, unknown>): {
  readonly deadlineAtMs: number | null;
  readonly remainingMs: number | null;
  readonly timeBudgetMs: number;
} | null {
  const deadlineRaw = raw["deadlineAtMs"];
  const remainingRaw = raw["remainingMs"];
  const budgetRaw = raw["timeBudgetMs"];
  let deadlineAtMs: number | null = null;
  if (deadlineRaw !== undefined && deadlineRaw !== null) {
    if (typeof deadlineRaw !== "number" || !Number.isFinite(deadlineRaw) || deadlineRaw <= 0) {
      return null;
    }
    deadlineAtMs = deadlineRaw;
  }
  let remainingMs: number | null = null;
  if (remainingRaw !== undefined && remainingRaw !== null) {
    if (typeof remainingRaw !== "number" || !Number.isFinite(remainingRaw) || remainingRaw < 0) {
      return null;
    }
    remainingMs = remainingRaw;
  }
  let timeBudgetMs = DEFAULT_SESSION_TIME_BUDGET_MS;
  if (budgetRaw !== undefined) {
    if (typeof budgetRaw !== "number" || !Number.isInteger(budgetRaw) ||
      budgetRaw < MIN_SESSION_TIME_BUDGET_MS || budgetRaw > MAX_SESSION_TIME_BUDGET_MS) {
      return null;
    }
    timeBudgetMs = budgetRaw;
  }
  return { deadlineAtMs, remainingMs, timeBudgetMs };
}

export function parseAgentCheckpoint(raw: unknown): AgentCheckpoint | null {
  assert(MAX_CHECKPOINT_MESSAGES > 0, "checkpoint message limit must be positive");
  if (!isRecord(raw)) return null;
  if (raw["version"] !== 1 && raw["version"] !== 2) return null;
  const core = parseCheckpointCore(raw);
  if (core === null) return null;
  const { messages, actions } = core;
  const sourceReads = parseCheckpointSourceReads(raw["sourceReads"]);
  if (sourceReads === null) return null;
  const shellCalls = parseCheckpointCounter(raw["shellCalls"], "shell calls", SHELL_CALLS_MAX);
  if (shellCalls === null) return null;
  const shellMs = parseCheckpointCounter(raw["shellMs"], "shell ms", SHELL_TOTAL_MS_MAX);
  if (shellMs === null) return null;
  const scenario = parseCheckpointScenario(raw["scenario"]);
  if (scenario === null) return null;
  const scenarioOverflow = raw["scenarioOverflow"] === true;
  if (raw["scenarioOverflow"] !== undefined && typeof raw["scenarioOverflow"] !== "boolean") {
    return null;
  }
  const candidates = parseCheckpointCandidates(raw["candidates"]);
  if (candidates === null) return null;
  const budgetExhausted = raw["budgetExhausted"] === true;
  if (raw["budgetExhausted"] !== undefined && typeof raw["budgetExhausted"] !== "boolean") {
    return null;
  }
  const finish = parseCheckpointFinish(raw["finish"]);
  if (finish === undefined) return null;
  const stateGraph = parseCheckpointGraph(raw["stateGraph"]);
  if (stateGraph === undefined) return null;
  const discovery = parseCheckpointDiscovery(raw);
  if (discovery === null) return null;
  const discoveryPlan = discovery.plan;
  const stuckCount = discovery.stuckCount;
  const ledger = parseCheckpointLedger(raw["ledger"], candidates);
  if (ledger === null) return null;
  let portfolio: MissionPlannerState | null = null;
  if (raw["portfolio"] !== undefined && raw["portfolio"] !== null) {
    portfolio = parseMissionPlannerState(raw["portfolio"]);
    if (portfolio === null) return null;
  }
  const deadline = parseCheckpointDeadline(raw);
  if (deadline === null) return null;
  assert(messages.length <= MAX_CHECKPOINT_MESSAGES, "checkpoint messages must stay bounded");
  assert(actions >= 0, "checkpoint actions must be non-negative");
  assert(finish === null || finish.summary.length > 0, "checkpoint finish must have summary");
  assert(sourceReads >= 0 && sourceReads <= MAX_SOURCE_READS, "checkpoint reads bounded");
  assert(shellCalls >= 0 && shellCalls <= SHELL_CALLS_MAX, "checkpoint shell calls bounded");
  assert(shellMs >= 0 && shellMs <= SHELL_TOTAL_MS_MAX, "checkpoint shell ms bounded");
  assert(scenario.length <= SCENARIO_STEPS_MAX, "checkpoint scenario steps bounded");
  assert(candidates.length <= MAX_CANDIDATE_FINDINGS, "checkpoint candidates bounded");
  return {
    version: 2,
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
    discoveryPlan,
    stuckCount,
    ledger,
    portfolio,
    deadlineAtMs: deadline.deadlineAtMs,
    remainingMs: deadline.remainingMs,
    timeBudgetMs: deadline.timeBudgetMs,
  };
}

function boundCheckpoint(state: AgentCheckpoint): AgentCheckpoint {
  let messages = [...state.messages].slice(-MAX_CHECKPOINT_MESSAGES);
  let candidate = { ...state, messages };
  while (messages.length > 2 && JSON.stringify(candidate).length > MAX_CHECKPOINT_CHARS) {
    messages = messages.slice(2);
    candidate = { ...state, messages };
  }
  while (JSON.stringify(candidate).length > MAX_CHECKPOINT_CHARS) {
    const hasReplaySteps = candidate.candidates.some((item) =>
      item.replaySteps !== undefined && item.replaySteps.length > 1
    );
    if (hasReplaySteps) {
      candidate = {
        ...candidate,
        candidates: candidate.candidates.map((item) => {
          if (item.replaySteps === undefined || item.replaySteps.length <= 1) return item;
          const keep = Math.max(1, Math.floor(item.replaySteps.length / 2));
          return {
            ...item,
            replaySteps: item.replaySteps.slice(0, keep),
            scenarioOverflow: true,
          };
        }),
      };
      continue;
    }
    if (candidate.scenario.length <= 1) break;
    const keep = Math.max(1, Math.floor(candidate.scenario.length / 2));
    candidate = {
      ...candidate,
      scenario: candidate.scenario.slice(-keep),
      scenarioOverflow: true,
    };
  }
  const serialized = JSON.stringify(candidate);
  assert(candidate.messages.length <= MAX_CHECKPOINT_MESSAGES, "checkpoint message count");
  assert(candidate.sourceReads >= 0 && candidate.sourceReads <= MAX_SOURCE_READS, "reads");
  assert(candidate.shellCalls >= 0 && candidate.shellCalls <= SHELL_CALLS_MAX, "shell calls");
  assert(candidate.shellMs >= 0 && candidate.shellMs <= SHELL_TOTAL_MS_MAX, "shell ms");
  assert(candidate.scenario.length <= SCENARIO_STEPS_MAX, "scenario steps");
  assert(candidate.candidates.length <= MAX_CANDIDATE_FINDINGS, "candidate findings");
  assert(candidate.version === 2, "checkpoint version must be 2");
  assert(candidate.ledger.version === 1, "checkpoint ledger version must be 1");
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
  readonly schedule: SessionSchedule;
  exploreDeadline: DeadlineView;
  rescheduleDeadline: (() => void) | null;
  readonly deadlineReached: { value: boolean };
  readonly tokenBudgetExhausted: { value: boolean };
  readonly tokenUsage: { inputTokens: number; outputTokens: number; totalTokens: number;
    costUsd: number };
  readonly ledger: { value: CandidateLedger };
  portfolio: MissionPlannerState | null;
  missionActiveId: string | null;
  portfolioRefreshAction: number;
  readonly discoveryPrepass: DiscoveryPrepass | null;
  readonly targetInvariants: readonly Invariant[];
  readonly targetProbes: readonly ProbeTask[];
  readonly observations: SymbolObservation[];
  readonly onlineEvaluations: Map<string, InvariantEvaluationResult>;
  discoveryPlan: DiscoveryPlan | null;
  lastSnapshot: BrowserSnapshot | null;
  stuckCount: number;
}

function discoveryPlanGate(state: RunState): string | null {
  if (state.discoveryPrepass === null) {
    return null;
  }
  if (state.discoveryPlan !== null) {
    return null;
  }
  return (
    "Submit a discovery plan first using submit_discovery_plan with 1 to 5 checks " +
    "from the deterministic prepass."
  );
}

function finishReserveNotice(state: RunState): string {
  if (state.discoveryPrepass === null) {
    return "";
  }
  const remainingSec = Math.ceil(state.exploreDeadline.remainingMs() / 1_000);
  if (remainingSec > 30) {
    return "";
  }
  return (
    `\n\nTIME RESERVE ACTIVE: ~${Math.max(0, remainingSec)}s left. ` +
    "Call propose_finding for any observed bug and then finish instead of starting a new flow."
  );
}

function loopNotice(state: RunState): string {
  if (state.discoveryPrepass === null || state.stuckCount < STUCK_WARNING_THRESHOLD) {
    return "";
  }
  return (
    `\n\nLOOP WARNING: the page state repeated ${state.stuckCount} times without progress. ` +
    "Change approach, revisit the plan, or finish instead of repeating the same action."
  );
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
    lines.push(`URL: ${snapshot.url}`, `TITLE: ${snapshot.title || "(none)"}`);
    if (snapshot.viewport !== undefined) {
      lines.push(`VIEWPORT: ${snapshot.viewport.width}x${snapshot.viewport.height}`);
    }
    if ((snapshot.layout?.length ?? 0) > 0) {
      lines.push("LAYOUT WARNINGS:");
      for (const warning of snapshot.layout ?? []) {
        lines.push(`- ${truncate(warning, 220)}`);
      }
    }
    lines.push("INTERACTIVE:");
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

function scenarioArgs(
  snapshot: BrowserSnapshot | null,
  action: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (action !== "click" && action !== "type") return args;
  const ref = args["ref"];
  if (snapshot === null || typeof ref !== "string") return args;
  const element = snapshot.elements.find((item) => item.ref === ref);
  if (element === undefined) return args;
  const enriched: Record<string, unknown> = {
    ...args,
    targetRole: truncate(element.role, 40),
    targetLabel: truncate(element.label, 160),
  };
  assert(Object.keys(enriched).length <= 8, "scenario target args must stay bounded");
  return enriched;
}

function recordScenario(
  state: RunState,
  driver: "browser" | "shell",
  action: string,
  args: Record<string, unknown>,
  evidence: readonly string[],
  ok: boolean,
): void {
  assert(driver === "browser" || driver === "shell", "scenario driver must be valid");
  assert(action.length > 0, "scenario action must not be empty");
  const wasOverflow = state.scenario.overflow;
  try {
    recordScenarioStep(state.scenario, { driver, action, args, evidence, ok });
  } catch (error) {
    state.ctx.onEvent("scenario_step_skipped", {
      driver,
      action,
      reason: truncate(errorText(error), 200),
    });
  }
  if (!wasOverflow && state.scenario.overflow) {
    state.ctx.onEvent("scenario_overflow", { limit: SCENARIO_STEPS_MAX });
  }
  assert(state.scenario.steps.length <= SCENARIO_STEPS_MAX, "recorded scenario bounded");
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

function updateBrowserProgress(
  state: RunState,
  name: string,
  beforeState: string | null,
  outcome: BrowserObservation,
): void {
  if (outcome.snapshot !== null) {
    state.lastSnapshot = outcome.snapshot;
  }
  if (state.discoveryPrepass === null || name === "snapshot" || name === "scroll" ||
    name === "resize" || !outcome.ok) {
    return;
  }
  if (beforeState !== null && state.graph.currentStateId === beforeState) {
    state.stuckCount += 1;
  } else {
    state.stuckCount = 0;
  }
}

function detectorKindsFor(browser: BrowserCapability): string[] {
  assert(browser !== null && typeof browser === "object", "browser capability required");
  const detectors = browser.detectors();
  const kinds: string[] = [];
  if (detectors.pageErrors.length > 0) kinds.push("page_error");
  if (detectors.consoleErrors.length > 0) kinds.push("console_error");
  if (detectors.httpErrors.length > 0) kinds.push("http_5xx");
  if ((detectors.http4xxErrors?.length ?? 0) > 0) kinds.push("http_4xx");
  if (detectors.requestFailures.length > 0) kinds.push("request_failure");
  if ((detectors.stuckLoading?.length ?? 0) > 0) kinds.push("stuck_loading");
  assert(kinds.length <= 6, "detector kind list must stay bounded");
  return kinds;
}

function observationForSnapshot(
  state: RunState,
  snapshot: BrowserSnapshot,
  stability?: string,
): SymbolObservation {
  assert(snapshot.url.length > 0, "observed snapshot needs URL");
  const symbols = { ...(snapshot.symbols ?? {}) };
  assert(Object.keys(symbols).length <= 500, "observed symbols must stay bounded");
  const observation: SymbolObservation = {
    url: snapshot.url,
    title: snapshot.title,
    viewport: snapshot.viewport ?? null,
    stateId: state.graph.currentStateId,
    roleId: null,
    symbols,
    layoutWarnings: stability === "loading" ? [] : [...(snapshot.layout ?? [])].slice(0, 24),
    detectorKinds: detectorKindsFor(state.ctx.browser),
  };
  return observation;
}

function evaluatedProbeCount(state: RunState): number {
  assert(state.targetProbes.length <= 128, "target probe list bounded");
  const count = state.targetProbes.filter((task) => {
    const evaluation = state.onlineEvaluations.get(task.invariantId);
    return evaluation?.status === "held" || evaluation?.status === "falsified";
  }).length;
  assert(count <= state.targetProbes.length, "evaluated probes cannot exceed plan");
  return count;
}

function evaluateOnlineInvariants(
  state: RunState,
  snapshot: BrowserSnapshot | null,
  stability?: string,
): readonly InvariantEvaluationResult[] {
  if (state.targetInvariants.length === 0) return [];
  const source = snapshot ?? state.lastSnapshot;
  if (source === null) return [];
  state.observations.push(observationForSnapshot(state, source, stability));
  if (state.observations.length > MAX_ONLINE_OBSERVATIONS) state.observations.shift();
  const evaluations = evaluateInvariants(state.targetInvariants, {
    observations: state.observations,
  });
  const changed: InvariantEvaluationResult[] = [];
  for (const result of evaluations) {
    const previous = state.onlineEvaluations.get(result.invariantId);
    const merged = previous?.status === "falsified" && result.status !== "falsified"
      ? previous
      : result;
    if (previous?.status !== merged.status) changed.push(merged);
    state.onlineEvaluations.set(result.invariantId, merged);
  }
  if (changed.length > 0) {
    state.ctx.onEvent("invariant_evaluation", {
      summary: evaluationSymbolSummary(evaluations),
      changed: changed.slice(0, 12).map((result) => ({
        invariantId: result.invariantId,
        status: result.status,
        reason: result.reason.slice(0, 160),
      })),
      observations: state.observations.length,
      probesTotal: state.targetProbes.length,
      probesEvaluated: evaluatedProbeCount(state),
    });
  }
  assert(state.observations.length <= MAX_ONLINE_OBSERVATIONS, "observation trace bounded");
  return evaluations;
}

function ignoredNavigation(
  state: RunState,
  name: string,
  args: Record<string, unknown>,
): string | null {
  if (name !== "navigate" || state.ctx.invariantProfile === undefined) return null;
  const raw = args["url"];
  if (typeof raw !== "string" || raw.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw, state.ctx.targetUrl);
  } catch {
    return null;
  }
  const route = `${parsed.pathname}${parsed.search}`;
  if (!isIgnoredRoute(state.ctx.invariantProfile, route)) return null;
  const bounded = route.slice(0, 200);
  assert(bounded.length > 0, "blocked route must be non-empty");
  return bounded;
}

function destructiveGuardrailViolation(
  state: RunState,
  name: string,
  args: Record<string, unknown>,
): string | null {
  const profile = state.ctx.invariantProfile;
  assert(profile === undefined || profile.version === 1, "guardrail profile must be valid");
  if (profile === undefined || name !== "click" && name !== "type" && name !== "press") {
    return null;
  }
  const guardrails = profile.scope.destructiveActionGuardrails.slice(0, 12);
  if (guardrails.length === 0) return null;
  const snapshot = state.lastSnapshot;
  const ref = typeof args["ref"] === "string" ? args["ref"] : null;
  const element = snapshot?.elements.find((item) => item.ref === ref);
  const value = typeof args["value"] === "string" ? args["value"] : "";
  const text = `${element?.label ?? ""} ${element?.detail ?? ""} ${value}`.toLowerCase();
  if (text.trim().length === 0) return null;
  for (const guardrail of guardrails) {
    const phrase = guardrail.trim().toLowerCase();
    if (phrase.length >= 3 && text.includes(phrase)) return guardrail.slice(0, 80);
  }
  return null;
}

function stopAtActionLimit(state: RunState): string {
  assert(state.actions.value >= state.ctx.maxSteps, "action limit helper requires exhaustion");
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

interface PrimitiveResult {
  readonly ok: boolean;
  readonly message: string;
}

async function runBrowserPrimitive(
  state: RunState,
  name: (typeof BROWSER_TOOLS)[number],
  input: unknown,
): Promise<PrimitiveResult> {
  assert(BROWSER_TOOLS.includes(name), "browser primitive must be declared");
  assert(state.ctx.maxSteps >= 1, "browser tool needs a positive max steps");
  if (state.ctx.signal.aborted) throw new SessionStoppedError();
  if (state.finish !== null) return { ok: false, message: "Session already finished." };
  await awaitHumanControl(state);
  const planGate = discoveryPlanGate(state);
  if (planGate !== null) return { ok: false, message: planGate };
  if (state.exploreDeadline.expired()) {
    state.deadlineReached.value = true;
    return { ok: false, message: "Time budget reached. Finalizing recorded findings." };
  }
  if (state.actions.value >= state.ctx.maxSteps) {
    return { ok: false, message: stopAtActionLimit(state) };
  }
  const args = isRecord(input) ? input : {};
  const ignored = ignoredNavigation(state, name, args);
  if (ignored !== null) {
    state.ctx.onEvent("navigation_blocked", { url: ignored, reason: "ignored route" });
    return {
      ok: false,
      message: `Navigation blocked: ${ignored} is listed in profile scope.ignoredRoutes.`,
    };
  }
  const guardrail = destructiveGuardrailViolation(state, name, args);
  if (guardrail !== null) {
    state.ctx.onEvent("action_blocked", { guardrail, reason: "destructive guardrail" });
    return { ok: false, message: `Action blocked by profile destructive guardrail: ${guardrail}.` };
  }
  const seq = state.actions.value + 1;
  state.actions.value = seq;
  const beforeState = state.graph.currentStateId;
  const priorSnapshot = state.lastSnapshot;
  const outcome = await state.ctx.browser.execute(
    name,
    args,
    seq,
    state.exploreDeadline,
  );
  emitStep(state.ctx, seq, name, args, outcome);
  recordStateTransition(state, name, args, outcome);
  updateBrowserProgress(state, name, beforeState, outcome);
  const stateChanged = state.graph.currentStateId !== beforeState;
  recordMissionTurn(state, outcome.ok && stateChanged);
  recordScenario(
    state,
    "browser",
    name,
    scenarioArgs(priorSnapshot, name, args),
    outcome.screenshot === null ? [] : [outcome.screenshot],
    outcome.ok,
  );
  const onlineEvaluations = evaluateOnlineInvariants(
    state, state.lastSnapshot, outcome.stability,
  );
  syncPortfolio(state, state.lastSnapshot, false);
  saveCheckpoint(state);
  const remainingSec = Math.ceil(state.exploreDeadline.remainingMs() / 1_000);
  const used = `${state.actions.value}/${state.ctx.maxSteps}`;
  const onlineNotice = renderOnlineEvaluationNotice(onlineEvaluations).join("\n");
  const onlineText = onlineNotice.length === 0 ? "" : `\n\n${onlineNotice}`;
  const stability = browserObservationStability(outcome);
  const stabilityText = stability === "never_settled"
    ? "\n\nSTABILITY: page never settled within the stability deadline; verify before reporting."
    : stability === "loading"
      ? "\n\nSTABILITY: page was still loading at observation time."
      : "";
  const tail = onlineText + stabilityText +
    `\n\n[Budget: ${used} actions used; ~${remainingSec}s exploration time left. ` +
    "Call finish when done or blocked.]" +
    finishReserveNotice(state) + loopNotice(state);
  assert(tail.length <= 3_600, "browser tool notices must stay bounded");
  const body = truncate(
    formatCompactObservation(outcome, state),
    MAX_TOOL_OUTPUT_CHARS - tail.length,
  );
  assert(body.length + tail.length <= MAX_TOOL_OUTPUT_CHARS + 3, "browser output bounded");
  return { ok: outcome.ok, message: `${body}${tail}` };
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
      const result = await runBrowserPrimitive(state, name, input);
      return result.message;
    },
  });
}

interface MacroFieldInput {
  readonly ref: string;
  readonly text: string;
}

const macroFieldSchema = z.object({
  ref: z.string().min(1).max(16),
  text: z.string().max(4_000),
});

const macroSchema = z.object({
  name: z.enum([
    "snapshot_and_settle",
    "reload_and_observe",
    "fill_form_and_submit",
    "login_and_settle",
    "filter_sort_paginate",
    "create_and_verify",
  ]),
  fields: z.array(macroFieldSchema).max(MAX_MACRO_FIELDS).optional(),
  submitRef: z.string().min(1).max(16).optional(),
  usernameRef: z.string().min(1).max(16).optional(),
  passwordRef: z.string().min(1).max(16).optional(),
  username: z.string().max(500).optional(),
  password: z.string().max(500).optional(),
  searchRef: z.string().min(1).max(16).optional(),
  searchText: z.string().max(1_000).optional(),
  sortRef: z.string().min(1).max(16).optional(),
  nextRef: z.string().min(1).max(16).optional(),
}).strict();

type MacroInput = z.infer<typeof macroSchema>;

function fieldActions(fields: readonly MacroFieldInput[] | undefined): Array<{
  readonly action: "type";
  readonly args: Record<string, unknown>;
}> {
  const actions: Array<{ readonly action: "type"; readonly args: Record<string, unknown> }> = [];
  for (const field of (fields ?? []).slice(0, MAX_MACRO_FIELDS)) {
    actions.push({ action: "type", args: { ref: field.ref, text: field.text } });
  }
  return actions;
}

function expandMacro(input: MacroInput): Array<{
  readonly action: (typeof BROWSER_TOOLS)[number];
  readonly args: Record<string, unknown>;
}> {
  assert(input.name.length > 0, "macro needs name");
  if (input.name === "snapshot_and_settle") {
    return [{ action: "snapshot", args: {} }];
  }
  if (input.name === "reload_and_observe") {
    return [{ action: "reload", args: {} }, { action: "snapshot", args: {} }];
  }
  if (input.name === "fill_form_and_submit" || input.name === "create_and_verify") {
    assert(input.submitRef !== undefined, "form macro needs submitRef");
    const actions: Array<{
      readonly action: (typeof BROWSER_TOOLS)[number];
      readonly args: Record<string, unknown>;
    }> = fieldActions(input.fields).map((item) => ({ action: item.action, args: item.args }));
    actions.push({ action: "click", args: { ref: input.submitRef } });
    actions.push({ action: "snapshot", args: {} });
    assert(actions.length <= MAX_MACRO_PRIMITIVES, "macro primitive count bounded");
    return actions;
  }
  if (input.name === "login_and_settle") {
    assert(
      input.usernameRef !== undefined && input.passwordRef !== undefined &&
        input.username !== undefined && input.password !== undefined &&
        input.submitRef !== undefined,
      "login macro needs usernameRef, passwordRef, credentials and submitRef",
    );
    return [
      { action: "type", args: { ref: input.usernameRef, text: input.username } },
      { action: "type", args: { ref: input.passwordRef, text: input.password } },
      { action: "click", args: { ref: input.submitRef } },
      { action: "snapshot", args: {} },
    ];
  }
  assert(input.name === "filter_sort_paginate", "unknown macro name");
  const actions: Array<{
    readonly action: (typeof BROWSER_TOOLS)[number];
    readonly args: Record<string, unknown>;
  }> = [];
  if (input.searchRef !== undefined && input.searchText !== undefined) {
    actions.push({ action: "type", args: { ref: input.searchRef, text: input.searchText } });
  }
  if (input.sortRef !== undefined) {
    actions.push({ action: "click", args: { ref: input.sortRef } });
  }
  if (input.nextRef !== undefined) {
    actions.push({ action: "click", args: { ref: input.nextRef } });
  }
  actions.push({ action: "snapshot", args: {} });
  assert(actions.length <= MAX_MACRO_PRIMITIVES, "filter macro primitive count bounded");
  return actions;
}

function createMacroTool(state: RunState) {
  assert(state !== null, "macro tool needs state");
  return tool({
    description:
      "Execute a bounded deterministic macro (snapshot_and_settle, reload_and_observe, " +
      "fill_form_and_submit, login_and_settle, filter_sort_paginate, create_and_verify). " +
      "Primitives are recorded individually for replay; partial failures stop without retry.",
    inputSchema: macroSchema,
    execute: async (input: unknown): Promise<string> => {
      if (state.ctx.signal.aborted) throw new SessionStoppedError();
      if (state.finish !== null) return "Session already finished.";
      const parsed = macroSchema.safeParse(input);
      if (!parsed.success) return "Invalid macro arguments.";
      let actions: ReturnType<typeof expandMacro>;
      try {
        actions = expandMacro(parsed.data);
      } catch (error) {
        return `Invalid macro: ${errorText(error)}`;
      }
      const outputs: string[] = [];
      for (const primitive of actions) {
        if (state.finish !== null || state.exploreDeadline.expired()) break;
        const result = await runBrowserPrimitive(state, primitive.action, primitive.args);
        outputs.push(truncate(`${primitive.action}: ${result.message}`, 2_000));
        if (!result.ok) {
          outputs.push(`Macro stopped after failed ${primitive.action}; no automatic retry.`);
          break;
        }
      }
      const combined = `Macro ${parsed.data.name} (${outputs.length}/${actions.length} steps):\n` +
        outputs.join("\n");
      return truncate(combined, MAX_TOOL_OUTPUT_CHARS);
    },
  });
}

function createCompleteMissionTool(state: RunState) {
  const schema = z.object({
    outcome: z.enum(["completed", "blocked", "no_yield", "skipped"]),
    summary: z.string().min(1).max(500),
    candidateIds: z.array(z.string().max(64)).max(32).optional(),
  });
  return tool({
    description: "Complete or release the active exploration mission and receive the next mission.",
    inputSchema: schema,
    execute: async (input: unknown): Promise<string> => {
      if (state.ctx.signal.aborted) throw new SessionStoppedError();
      if (state.finish !== null) return "Session already finished.";
      const parsed = schema.safeParse(input);
      if (!parsed.success) return "Invalid mission completion arguments.";
      if (state.portfolio === null || state.portfolio.activeMissionId === null) {
        return "No active mission to complete.";
      }
      const activeId = state.portfolio.activeMissionId;
      const outcome = parsed.data.outcome as MissionOutcome;
      state.portfolio = completeActiveMission(state.portfolio, outcome, {
        candidateIds: parsed.data.candidateIds ?? [],
        yieldScore: outcome === "completed" ? 1 : 0,
        nowMs: Date.now(),
      });
      state.portfolio = selectNextMission(state.portfolio, Date.now());
      state.ctx.onEvent("mission", {
        completedMissionId: activeId,
        outcome,
        summary: parsed.data.summary,
        activeMissionId: state.portfolio.activeMissionId,
        coverage: portfolioCoverage(state.portfolio),
      });
      saveCheckpoint(state);
      return missionPromptLines(state.portfolio).join("\n");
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
  assert(state !== null && state.ctx.shell !== null, "shell budget needs shell context");
  const budget = effectiveBudget(state.ctx);
  assert(budget.shellCalls >= 0, "shell budget must be non-negative");
  return (
    `[Budget: ${state.shellCalls.value}/${budget.shellCalls} shell calls, ` +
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
      const planGate = discoveryPlanGate(state);
      if (planGate !== null) {
        return planGate;
      }
      if (state.exploreDeadline.expired()) {
        state.deadlineReached.value = true;
        return "Time budget reached. Finalizing recorded findings.";
      }
      if (state.ctx.shell === null) {
        return "Shell is not available for this target.";
      }
      const parsed = shellSchema.safeParse(input);
      if (!parsed.success) {
        return "Invalid shell arguments.";
      }
      const shellLimit = effectiveBudget(state.ctx).shellCalls;
      if (state.shellCalls.value >= shellLimit) {
        return `Shell call limit reached (${shellLimit}). Continue with browser verification.`;
      }
      const remainingMs = SHELL_TOTAL_MS_MAX - state.shellMs.value;
      if (remainingMs <= 0) {
        return "Shell time limit reached. Continue with browser verification.";
      }
      const requested = parsed.data.timeoutMs ?? SHELL_TIMEOUT_DEFAULT_MS;
      const deadlineSlice = state.exploreDeadline.sliceMs(requested, 1_000);
      if (deadlineSlice <= 0) {
        state.deadlineReached.value = true;
        return "Time budget reached. Finalizing recorded findings.";
      }
      const effectiveTimeout = Math.max(1_000, Math.min(requested, remainingMs, deadlineSlice));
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
      const observation = await state.ctx.shell.execute(
        "exec", args, seq, state.exploreDeadline, state.ctx.signal,
      );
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
        observation.ok,
      );
      saveCheckpoint(state);
      const body = `${observation.text}\n\n${shellBudgetText(state)}`;
      assert(body.length <= MAX_TOOL_OUTPUT_CHARS + 1_000, "shell tool output must stay bounded");
      return truncate(body, MAX_TOOL_OUTPUT_CHARS);
    },
  });
}

const IMMEDIATE_ORACLE_KINDS = new Set<OracleSpec["kind"]>([
  "text_present",
  "text_absent",
  "url_contains",
  "url_absent",
  "detector",
  "layout_issue",
  "http_status",
  "http_json_equals",
  "invariant_expression",
]);

function shellOracleUnavailable(state: RunState, oracle: OracleSpec): string | null {
  assert(oracle.kind.length > 0, "candidate oracle must have a kind");
  if (state.ctx.shell !== null) {
    return null;
  }
  if (oracle.kind.startsWith("shell_") || oracle.kind === "metamorphic_unchanged") {
    return "shell oracles are unavailable without shell access; use browser, HTTP, " +
      "detector or layout_issue oracles";
  }
  return null;
}

function oracleWithInvariantCollation(state: RunState, oracle: OracleSpec): OracleSpec {
  assert(oracle.kind.length > 0, "oracle collation needs an oracle kind");
  if (oracle.kind !== "invariant_expression" || oracle.collation !== undefined) return oracle;
  const invariant = state.targetInvariants.find((item) => item.id === oracle.invariantId);
  const tag = invariant?.tags.find((item) => item.startsWith("collation:"));
  const collation = tag?.slice("collation:".length) ?? "";
  if (collation.length === 0 || collation.length > 40) return oracle;
  assert(collation.length <= 40, "invariant collation must be bounded");
  return { ...oracle, collation };
}

async function immediateOracleRejection(
  state: RunState,
  oracle: OracleSpec,
): Promise<string | null> {
  assert(oracle.kind.length > 0, "candidate oracle must have a kind");
  const unavailable = shellOracleUnavailable(state, oracle);
  if (unavailable !== null) {
    return unavailable;
  }
  if (state.discoveryPrepass === null || !IMMEDIATE_ORACLE_KINDS.has(oracle.kind)) {
    return null;
  }
  const effectiveOracle = oracleWithInvariantCollation(state, oracle);
  const snapshot = state.lastSnapshot ?? state.ctx.initialSnapshot;
  const detectors = state.ctx.browser.detectors();
  const probeHttp = state.ctx.browser.probeHttp;
  const evaluation = await evaluateOracle(effectiveOracle, {
    snapshot,
    detectors,
    fetchHttp: probeHttp === undefined
      ? undefined
      : (path) => state.ctx.browser.probeHttp!(path),
    fetchStatus: probeHttp === undefined
      ? undefined
      : async (path) => (await state.ctx.browser.probeHttp!(path))?.status ?? null,
  });
  if (evaluation.blocked || evaluation.passed) {
    return null;
  }
  assert(evaluation.reason.length > 0, "oracle rejection needs a reason");
  return evaluation.reason;
}

function createSubmitPlanTool(state: RunState) {
  assert(state.discoveryPrepass !== null, "submit_discovery_plan needs discovery prepass");
  return tool({
    description:
      "Submit a bounded discovery plan with 1 to 5 checks derived from the deterministic prepass.",
    inputSchema: discoveryPlanSchema,
    execute: async (input: unknown): Promise<string> => {
      if (state.ctx.signal.aborted) {
        throw new SessionStoppedError();
      }
      if (state.finish !== null) {
        return "Session already finished.";
      }
      await awaitHumanControl(state);
      if (state.discoveryPrepass === null) {
        return "Discovery mode is not enabled for this session.";
      }
      if (state.discoveryPlan !== null) {
        return "Discovery plan already accepted. Execute it with browser or shell tools.";
      }
      let plan: DiscoveryPlan;
      try {
        plan = parseDiscoveryPlan(input);
      } catch (error) {
        return `Invalid discovery plan: ${errorText(error)}`;
      }
      state.discoveryPlan = plan;
      state.ctx.onEvent("discovery_plan", { plan });
      saveCheckpoint(state);
      const first = plan.checks[0];
      assert(first !== undefined, "accepted discovery plan must have a first check");
      return (
        `Discovery plan accepted: ${plan.checks.length} checks. Start with ${first.id} ` +
        `[${first.template}]: ${first.goal}`
      );
    },
  });
}

function boundedDedupeKey(prefix: string, raw: string, maxChars = 400): string {
  assert(prefix.length > 0 && raw.length >= 0, "dedupe key inputs required");
  if (raw.length <= maxChars) return `${prefix}${raw}`;
  const digest = createHash("sha256").update(raw).digest("hex");
  const key = `${prefix}sha256:${digest}`;
  assert(key.length <= 500, "dedupe key must stay bounded");
  return key;
}

function scenarioEvidencePaths(steps: readonly ScenarioStep[]): string[] {
  const paths: string[] = [];
  for (let index = steps.length - 1; index >= 0 && paths.length < 32; index -= 1) {
    const step = steps[index];
    if (step === undefined) continue;
    for (const evidence of step.evidence) {
      if (paths.length >= 32) break;
      if (evidence.length > 0 && !paths.includes(evidence)) paths.push(evidence);
    }
  }
  return paths;
}

function recordAgentRejectedCandidate(
  state: RunState,
  input: { readonly title: string; readonly severity: "blocker" | "major" | "minor" | "note";
    readonly expected: string; readonly actual: string; readonly oracle: OracleSpec;
    readonly invariantId?: string },
  reason: string,
): void {
  const rejectedCount = state.ledger.value.events.filter((event) =>
    event.type === "rejected"
  ).length;
  const id = `cand-rej-${String(rejectedCount + 1).padStart(3, "0")}`;
  let ledger = proposeCandidate(state.ledger.value, {
    id,
    area: input.invariantId ?? "exploration",
    title: input.title,
    severity: input.severity,
    expected: input.expected.length > 0 ? input.expected : "(unspecified expected)",
    actual: input.actual.length > 0 ? input.actual : "(unspecified actual)",
    invariantId: input.invariantId ?? null,
    oracleKind: input.oracle.kind,
    oracleSignature: JSON.stringify(input.oracle),
    replayAnchor: {
      checkpointHash: scenarioTraceHash(state.scenario.steps),
      startStep: 0,
      endStep: scenarioStepSeq(state.scenario),
    },
    evidencePaths: scenarioEvidencePaths(state.scenario.steps),
    dedupeKey: `rejected:${id}`,
    createdAtMs: Date.now(),
  }).ledger;
  ledger = rejectCandidate(ledger, id, reason, Date.now());
  state.ledger.value = ledger;
  recordMissionTurn(state, true);
  saveCheckpoint(state);
}

function deriveLedgerCandidate(
  ledger: CandidateLedger,
  id: string,
) {
  for (const event of ledger.events) {
    if (event.type === "proposed" && event.candidate.id === id) {
      return event.candidate;
    }
  }
  return null;
}

function normalizeCandidateTitle(value: string): string {
  assert(value.length <= 200, "candidate title bounded before normalization");
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function duplicateCandidate(
  state: RunState,
  input: { readonly title: string; readonly oracle: OracleSpec },
): CandidateFinding | null {
  const title = normalizeCandidateTitle(input.title);
  const oracle = JSON.stringify(input.oracle);
  const grouping = state.ctx.invariantProfile?.reviewPolicy.duplicateGrouping ?? "oracle";
  for (const existing of state.candidates) {
    const titleMatch = normalizeCandidateTitle(existing.title) === title;
    const oracleMatch = JSON.stringify(existing.oracle) === oracle;
    if (grouping === "title" && titleMatch) return existing;
    if (grouping === "oracle" && oracleMatch) return existing;
    if (grouping === "root-cause" && (titleMatch || oracleMatch)) return existing;
  }
  return null;
}

function createProposeFindingTool(state: RunState) {
  assert(state !== null, "propose_finding tool needs run state");
  return tool({
    description:
      "Record a suspected bug with a typed oracle asserting the observed failure condition " +
      "(not the desired healthy state). The referee replays steps from fresh state.",
    inputSchema: candidateSchema,
    execute: async (input: unknown): Promise<string> => {
      if (state.ctx.signal.aborted) {
        throw new SessionStoppedError();
      }
      if (state.finish !== null) {
        return "Session already finished.";
      }
      await awaitHumanControl(state);
      if (state.exploreDeadline.expired()) {
        state.deadlineReached.value = true;
        return "Time budget reached. Finalizing recorded findings.";
      }
      const parsed = candidateSchema.safeParse(input);
      if (!parsed.success) {
        return "Invalid finding candidate. Provide title, severity, expected, actual and oracle.";
      }
      if (state.candidates.length >= MAX_CANDIDATE_FINDINGS) {
        return `Finding candidate limit reached (${MAX_CANDIDATE_FINDINGS}).`;
      }
      const duplicate = duplicateCandidate(state, parsed.data);
      if (duplicate !== null) {
        const reason = `duplicate of ${duplicate.id}`;
        const existingLedger = deriveLedgerCandidate(state.ledger.value, duplicate.id);
        const dedupeKey = existingLedger?.dedupeKey ?? `candidate:${duplicate.id}`;
        const recorded = proposeCandidate(state.ledger.value, {
          id: duplicate.id,
          area: duplicate.invariantId ?? "exploration",
          title: duplicate.title,
          severity: duplicate.severity,
          expected: duplicate.expected.length > 0 ? duplicate.expected : "(unspecified expected)",
          actual: duplicate.actual.length > 0 ? duplicate.actual : "(unspecified actual)",
          invariantId: duplicate.invariantId ?? null,
          oracleKind: duplicate.oracle.kind,
          oracleSignature: JSON.stringify(duplicate.oracle),
          replayAnchor: {
            checkpointHash: scenarioTraceHash(state.scenario.steps),
            startStep: duplicate.replayStart ?? 0,
            endStep: duplicate.replayEnd ?? duplicate.stepCount,
          },
          evidencePaths: [],
          dedupeKey,
          createdAtMs: Date.now(),
        });
        state.ledger.value = recorded.ledger;
        state.ctx.onEvent("finding_candidate_rejected", {
          title: parsed.data.title,
          oracle: parsed.data.oracle,
          reason,
        });
        state.ctx.onEvent("finding_candidate_duplicate", {
          candidateId: duplicate.id,
          occurrences: recorded.candidate.occurrenceCount,
        });
        recordMissionTurn(state, true);
        saveCheckpoint(state);
        return (
          `Candidate duplicate of ${duplicate.id} recorded as occurrence ` +
          `${recorded.candidate.occurrenceCount}. Continue testing other behavior.`
        );
      }
      const rejection = await immediateOracleRejection(state, parsed.data.oracle);
      if (rejection !== null) {
        recordAgentRejectedCandidate(state, parsed.data, rejection);
        state.ctx.onEvent("finding_candidate_rejected", {
          title: parsed.data.title,
          oracle: parsed.data.oracle,
          reason: rejection,
        });
        return (
          `Candidate not recorded: the typed oracle does not match the current observed ` +
          `state (${truncate(rejection, 300)}). Adjust the oracle to the failure you ` +
          "actually observed, or take the missing action, then call propose_finding again."
        );
      }
      const stepCount = scenarioStepSeq(state.scenario);
      const compressed = compressScenarioSteps(state.scenario.steps);
      const replaySteps = compressed.slice(0, CANDIDATE_REPLAY_STEPS_MAX);
      const replayOverflow = state.scenario.overflow ||
        compressed.length > CANDIDATE_REPLAY_STEPS_MAX;
      const traceHash = scenarioTraceHash(replaySteps);
      const candidate = makeCandidateInput(
        state.candidates.length + 1,
        {
          ...parsed.data,
          replayStart: 0,
          replayEnd: stepCount,
          traceHash,
          stateHash: state.graph.currentStateId ?? "root",
          scenarioOverflow: replayOverflow,
          replaySteps,
        },
        stepCount,
      );
      const grouping = state.ctx.invariantProfile?.reviewPolicy.duplicateGrouping ?? "oracle";
      const oracleSignature = JSON.stringify(candidate.oracle);
      const dedupeKey = grouping === "title"
        ? boundedDedupeKey("title:", normalizeCandidateTitle(candidate.title))
        : grouping === "root-cause"
          ? boundedDedupeKey(
            "root:", `${normalizeCandidateTitle(candidate.title)}|${oracleSignature}`,
          )
          : boundedDedupeKey("oracle:", oracleSignature);
      const proposed = proposeCandidate(state.ledger.value, {
        id: candidate.id,
        area: candidate.invariantId ?? "exploration",
        title: candidate.title,
        severity: candidate.severity,
        expected: candidate.expected.length > 0 ? candidate.expected : "(unspecified expected)",
        actual: candidate.actual.length > 0 ? candidate.actual : "(unspecified actual)",
        invariantId: candidate.invariantId ?? null,
        oracleKind: candidate.oracle.kind,
        oracleSignature: JSON.stringify(candidate.oracle),
        replayAnchor: { checkpointHash: traceHash, startStep: 0, endStep: stepCount },
        evidencePaths: scenarioEvidencePaths(state.scenario.steps),
        dedupeKey,
        createdAtMs: Date.now(),
      });
      if (proposed.duplicate) {
        state.ledger.value = proposed.ledger;
        state.ctx.onEvent("finding_candidate_duplicate", {
          candidateId: proposed.candidate.id,
          occurrences: proposed.candidate.occurrenceCount,
        });
        recordMissionTurn(state, true);
        saveCheckpoint(state);
        return (
          `Candidate duplicate of ${proposed.candidate.id} recorded as occurrence ` +
          `${proposed.candidate.occurrenceCount}.`
        );
      }
      state.ledger.value = proposed.ledger;
      state.candidates.push(candidate);
      const reanchored = reanchorExploreDeadline(
        state.schedule,
        state.candidates.length,
        state.ctx.verificationAttemptCostMs ?? 30_000,
      );
      state.exploreDeadline = createDeadlineView(
        { nowMs: () => Date.now() },
        reanchored.exploreDeadlineAtMs,
      );
      state.rescheduleDeadline?.();
      state.ctx.onEvent("time_reserve_updated", {
        pendingCandidates: state.candidates.length,
        verifyReserveMs: reanchored.verifyReserveMs,
        exploreDeadlineAtMs: reanchored.exploreDeadlineAtMs,
      });
      state.ctx.onEvent("finding_candidate", { candidate });
      recordMissionTurn(state, true);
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
      const cleaned = state.candidates.length > 0
        ? { ...result, findings: [] }
        : result;
      state.finish = cleaned;
      state.ctx.onEvent("finish", { ...cleaned, findings: cleaned.findings });
      saveCheckpoint(state);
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
      if (state.exploreDeadline.expired()) {
        state.deadlineReached.value = true;
        return "Time budget reached. Finalizing recorded findings.";
      }
      const parsed = readFileSchema.safeParse(input);
      if (!parsed.success) {
        return "Invalid read_file arguments.";
      }
      const source = state.ctx.source;
      if (!sourceReadsEnabled(state.ctx) || source === null) {
        return "Source reading is not available for this session.";
      }
      const readsLimit = effectiveBudget(state.ctx).sourceReads;
      if (state.sourceReads.value >= readsLimit) {
        return (
          `Source read limit reached (${readsLimit}). ` +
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
          `[Source reads: ${state.sourceReads.value}/${readsLimit}]`;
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

function createBrowserActionTools(state: RunState) {
  assert(BROWSER_TOOLS.length === 9, "browser tool registry must stay complete");
  return {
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
    resize: createBrowserTool(
      state,
      "resize",
      `Set the viewport size in CSS pixels. Presets: ` +
        formatViewportPresets(effectiveViewports(
          state.ctx.invariantProfile ?? defaultInvariantProfile(),
        )) + ".",
      resizeSchema,
    ),
    back: createBrowserTool(state, "back", "Go back in browser history.", emptyObjectSchema),
    reload: createBrowserTool(state, "reload", "Reload the current page.", emptyObjectSchema),
  };
}

function createTools(state: RunState): ToolSet {
  assert(state.ctx.maxSteps >= 1, "tool creation needs a positive budget");
  const baseTools = {
    ...createBrowserActionTools(state),
    macro: createMacroTool(state),
    complete_mission: createCompleteMissionTool(state),
    propose_finding: createProposeFindingTool(state),
    finish: createFinishTool(state),
    ...(sourceReadsEnabled(state.ctx) ? { read_file: createReadFileTool(state) } : {}),
  };
  if (state.ctx.shell === null) {
    if (state.discoveryPrepass === null) {
      return baseTools;
    }
    return { ...baseTools, submit_discovery_plan: createSubmitPlanTool(state) };
  }
  if (state.discoveryPrepass === null) {
    return { ...baseTools, shell: createShellTool(state) };
  }
  return {
    ...baseTools,
    shell: createShellTool(state),
    submit_discovery_plan: createSubmitPlanTool(state),
  };
}

function resolveSessionSchedule(
  ctx: AgentContext,
  checkpoint: AgentCheckpoint | null,
  nowMs: number,
): SessionSchedule {
  assert(Number.isFinite(nowMs) && nowMs > 0, "agent schedule needs current time");
  if (ctx.schedule !== undefined) {
    assert(ctx.schedule.deadlineAtMs > ctx.schedule.startedAtMs, "agent schedule must be ordered");
    return ctx.schedule;
  }
  const configured = ctx.timeBudgetMs ??
    checkpoint?.timeBudgetMs ?? DEFAULT_SESSION_TIME_BUDGET_MS;
  assert(
    Number.isInteger(configured) &&
      configured >= MIN_SESSION_TIME_BUDGET_MS &&
      configured <= MAX_SESSION_TIME_BUDGET_MS,
    "agent time budget out of range",
  );
  let totalMs = configured;
  if (checkpoint?.deadlineAtMs !== null && checkpoint?.deadlineAtMs !== undefined) {
    const paused = process.env["REPLAY_PAUSE_SESSION_CLOCK"] === "1";
    if (paused) {
      totalMs = Math.max(
        MIN_SESSION_TIME_BUDGET_MS,
        Math.min(configured, checkpoint.remainingMs ?? configured),
      );
    } else {
      const remaining = Math.floor(checkpoint.deadlineAtMs - nowMs);
      if (remaining <= 0) {
        return buildSessionSchedule({
          startedAtMs: nowMs - configured,
          totalMs: configured,
        });
      }
      totalMs = Math.min(configured, Math.max(MIN_SESSION_TIME_BUDGET_MS, remaining));
    }
  }
  return buildSessionSchedule({ startedAtMs: nowMs, totalMs });
}

function portfolioFor(
  ctx: AgentContext,
  snapshot: BrowserSnapshot,
  routeHistory: readonly string[],
  nowMs: number,
  existing: MissionPlannerState | null,
): MissionPlannerState {
  const profile = ctx.invariantProfile ?? defaultInvariantProfile();
  const discovery = discoverCapabilities({
    snapshot,
    model: ctx.targetModel,
    networkPaths: ctx.browser.networkPaths?.() ?? [],
    routes: routeHistory,
    roles: profile.roles.map((role) => role.id),
    profile,
    hasShell: ctx.shell !== null,
    requiredClaims: ctx.requiredClaims ?? [],
  });
  const options = {
    requiredClaims: ctx.requiredClaims ?? [],
    regressionCount: ctx.regressionCount ?? 0,
    nowMs,
  };
  const next = existing === null
    ? buildMissionPortfolio(discovery, options)
    : updateDiscovery(existing, discovery, options);
  return selectNextMission(next, nowMs);
}

function snapshotRoute(snapshot: BrowserSnapshot): string | null {
  assert(snapshot.url.length > 0, "snapshot route needs URL");
  try {
    const parsed = new URL(snapshot.url);
    return `${parsed.pathname}${parsed.search}`.slice(0, 300);
  } catch {
    return null;
  }
}

function syncPortfolio(
  state: RunState,
  snapshot: BrowserSnapshot | null,
  force: boolean,
): void {
  if (snapshot === null) return;
  assert(snapshot.url.length > 0, "portfolio sync needs snapshot URL");
  const nowMs = Date.now();
  const route = snapshotRoute(snapshot);
  const knownRoute = route !== null && state.portfolio !== null &&
    state.portfolio.discovery.routes.includes(route);
  const elapsedActions = state.actions.value - state.portfolioRefreshAction;
  if (!force && knownRoute && elapsedActions < PORTFOLIO_REFRESH_ACTIONS) {
    return;
  }
  const routes = [
    ...(state.portfolio?.discovery.routes ?? []),
    ...(route === null ? [] : [route]),
  ];
  const priorActive = state.portfolio?.activeMissionId ?? null;
  state.portfolio = portfolioFor(state.ctx, snapshot, routes, nowMs, state.portfolio);
  state.portfolioRefreshAction = state.actions.value;
  if (state.portfolio.activeMissionId !== priorActive) {
    state.ctx.onEvent("mission", {
      activeMissionId: state.portfolio.activeMissionId,
      coverage: portfolioCoverage(state.portfolio),
      prompt: missionPromptLines(state.portfolio),
    });
  }
  saveCheckpoint(state);
}

function recordMissionTurn(state: RunState, yielded: boolean): void {
  if (state.portfolio === null) return;
  const nowMs = Date.now();
  const priorActive = state.portfolio.activeMissionId;
  state.portfolio = recordPlannerTurn(state.portfolio, yielded, nowMs);
  state.portfolio = selectNextMission(state.portfolio, nowMs);
  if (state.portfolio.activeMissionId !== priorActive) {
    state.ctx.onEvent("mission", {
      activeMissionId: state.portfolio.activeMissionId,
      coverage: portfolioCoverage(state.portfolio),
      prompt: missionPromptLines(state.portfolio),
    });
  }
}

function scenarioTraceHash(steps: readonly ScenarioStep[]): string {
  assert(Array.isArray(steps), "trace hash needs scenario steps");
  return createHash("sha256").update(JSON.stringify(steps)).digest("hex").slice(0, 32);
}

function browserObservationStability(outcome: BrowserObservation): string {
  assert(outcome.summary.length > 0, "browser observation needs summary");
  return outcome.stability ?? "settled";
}

function saveCheckpoint(state: RunState): void {
  assert(state.messages.length > 0, "checkpoint needs messages");
  assert(state.actions.value >= 0, "checkpoint actions must be non-negative");
  assert(state.sourceReads.value >= 0, "source read count must be non-negative");
  assert(state.sourceReads.value <= MAX_SOURCE_READS, "source read count must be bounded");
  assert(state.shellCalls.value >= 0 && state.shellCalls.value <= SHELL_CALLS_MAX, "shell calls");
  assert(state.shellMs.value >= 0 && state.shellMs.value <= SHELL_TOTAL_MS_MAX, "shell ms");
  assert(state.scenario.steps.length <= SCENARIO_STEPS_MAX, "scenario steps bounded");
  assert(state.candidates.length <= MAX_CANDIDATE_FINDINGS, "candidate findings bounded");
  assert(state.stuckCount >= 0 && state.stuckCount <= 60, "stuck count must stay bounded");
  const compacted = compactModelMessages(state.messages);
  if (compacted !== state.messages) {
    state.messages.splice(0, state.messages.length, ...compacted);
  }
  const stateGraph = state.graph.toSnapshot();
  assert(state.schedule.deadlineAtMs > state.schedule.startedAtMs, "checkpoint schedule valid");
  assert(state.ledger.value.version === 1, "checkpoint ledger version valid");
  const checkpoint = boundCheckpoint({
    version: 2,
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
    discoveryPlan: state.discoveryPlan,
    stuckCount: state.stuckCount,
    ledger: state.ledger.value,
    portfolio: state.portfolio,
    deadlineAtMs: state.schedule.deadlineAtMs,
    remainingMs: Math.max(0, state.schedule.deadlineAtMs - Date.now()),
    timeBudgetMs: state.schedule.totalMs,
  });
  state.ctx.state.save(checkpoint);
}

function initialMessages(
  checkpoint: AgentCheckpoint | null,
  ctx: AgentContext,
  discoveryPrepass: DiscoveryPrepass | null,
): ModelMessage[] {
  if (checkpoint === null) {
    return [{ role: "user", content: buildUserPrompt(ctx, discoveryPrepass) }];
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
    Number.isInteger(maxSteps) && maxSteps >= 1 && maxSteps <= BROWSER_ACTIONS_MAX,
    "agent max steps out of range",
  );
  const nonBrowser = MAX_SOURCE_READS + SHELL_CALLS_MAX + MAX_CANDIDATE_FINDINGS +
    MAX_NON_BROWSER_STEPS;
  const limit = Math.min(MAX_AGENT_STEP_LIMIT, maxSteps + nonBrowser);
  assert(limit > maxSteps && limit <= MAX_AGENT_STEP_LIMIT, "agent step limit must be bounded");
  assert(limit >= maxSteps + SHELL_CALLS_MAX, "agent step limit must cover shell actions");
  return limit;
}

function tokenBudgetExceeded(state: RunState): boolean {
  const maxTokens = state.ctx.maxTokens ?? MAX_MODEL_TOKENS_SAFETY;
  const maxCost = state.ctx.maxCostUsd ?? MAX_MODEL_COST_USD_SAFETY;
  assert(Number.isInteger(maxTokens) && maxTokens >= 1, "maxTokens must be positive");
  assert(Number.isFinite(maxCost) && maxCost > 0, "maxCostUsd must be positive");
  return state.tokenUsage.totalTokens >= maxTokens || state.tokenUsage.costUsd >= maxCost;
}

async function runModelTurn(
  ctx: AgentContext,
  state: RunState,
  tools: ReturnType<typeof createTools>,
  model: ReturnType<typeof createLanguageModel>,
  controller: AbortController,
  messages: ModelMessage[],
  usage: UsageAccumulator,
): Promise<string> {
  assert(messages.length > 0, "agent turn messages must not be empty");
  let turnText = "";
  const turnLimitMs = Math.max(1, Math.min(modelTurnTimeoutMs(), state.exploreDeadline.remainingMs()));
  let turnTimer: ReturnType<typeof setTimeout> | null = null;
  let rejectTurn: ((error: Error) => void) | null = null;
  const armTurnTimer = (): void => {
    if (turnTimer !== null) clearTimeout(turnTimer);
    turnTimer = setTimeout(() => {
      ctx.onEvent("model_turn_timeout", { limitMs: turnLimitMs });
      controller.abort();
      rejectTurn?.(new ModelTurnTimeoutError(`model turn timed out after ${turnLimitMs} ms`));
    }, turnLimitMs);
  };
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTurn = reject;
    armTurnTimer();
  });
  const result = await Promise.race([generateText({
    model,
    system: systemPrompt(
      ctx.maxSteps,
      state.exploreDeadline.remainingMs(),
      state.portfolio,
      visibleSource(ctx) !== null,
      ctx.shell !== null,
      ctx.shellServices ?? [],
      state.discoveryPrepass !== null,
      ctx.arm,
      ctx.invariantProfile ?? defaultInvariantProfile(),
      state.discoveryPrepass?.invariants ?? [],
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
      () => state.finish !== null || state.deadlineReached.value ||
        state.tokenBudgetExhausted.value,
    ],
    onStepFinish: (step) => {
      if (step.text.trim().length > 0) {
        turnText = truncate(step.text, MAX_CONTENT_CHARS);
        ctx.onEvent("assistant", { text: turnText });
      }
      const usageSnapshot = usageFromStep(usage, step);
      state.tokenUsage.inputTokens = usageSnapshot.inputTokens;
      state.tokenUsage.outputTokens = usageSnapshot.outputTokens;
      state.tokenUsage.totalTokens = usageSnapshot.totalTokens;
      state.tokenUsage.costUsd = usageSnapshot.costUsd ?? state.tokenUsage.costUsd;
      ctx.onEvent("usage", usageSnapshot);
      if (tokenBudgetExceeded(state)) {
        state.tokenBudgetExhausted.value = true;
      }
      armTurnTimer();
      appendStep(state.messages, step);
      saveCheckpoint(state);
    },
  }), timeoutPromise]).finally(() => {
    if (turnTimer !== null) clearTimeout(turnTimer);
  });
  assert(result !== null, "model generation must return a result");
  return result.text || turnText;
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
  const usage: UsageAccumulator = {
    inputTokens: 0,
    outputTokens: 0,
    reportedCost: 0,
    estimatedCost: 0,
    allReported: true,
    steps: 0,
    pricing: pricingForModel(ctx.model),
  };
  let finalText = "";
  for (let turn = 0; turn < MAX_AGENT_TURNS; turn += 1) {
    if (controller.signal.aborted) {
      break;
    }
    if (state.finish !== null || state.actions.value >= ctx.maxSteps ||
      state.deadlineReached.value || state.tokenBudgetExhausted.value ||
      state.exploreDeadline.expired()) {
      break;
    }
    const turnMessages = turn === 0
      ? [...messages]
      : compactModelMessages(state.messages);
    const text = await runModelTurn(
      ctx,
      state,
      tools,
      model,
      controller,
      turnMessages,
      usage,
    );
    if (text.trim().length > 0) {
      finalText = truncate(text, MAX_CONTENT_CHARS);
    }
    if (state.finish !== null || state.actions.value >= ctx.maxSteps ||
      state.deadlineReached.value || state.tokenBudgetExhausted.value ||
      state.exploreDeadline.expired()) {
      break;
    }
    if (turn + 1 < MAX_AGENT_TURNS) {
      state.messages.push({ role: "user", content: CONTINUE_PROMPT });
      saveCheckpoint(state);
    }
  }
  assert(agentStepLimit(ctx.maxSteps) <= MAX_AGENT_STEP_LIMIT, "agent step cap bounded");
  return finalText;
}

function assembleAgentResult(state: RunState, finish: AgentFinish): AgentResult {
  assert(finish.summary.length > 0, "agent result needs a summary");
  assert(state.scenario.steps.length <= SCENARIO_STEPS_MAX, "agent scenario must stay bounded");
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
    discoveryPrepass: state.discoveryPrepass,
    discoveryPlan: state.discoveryPlan,
    observations: state.observations.map((observation) => ({
      ...observation,
      symbols: { ...observation.symbols },
      layoutWarnings: [...observation.layoutWarnings],
      detectorKinds: [...observation.detectorKinds],
    })),
    invariantEvaluations: [...state.onlineEvaluations.values()]
      .sort((left, right) => left.invariantId.localeCompare(right.invariantId)),
    ledger: state.ledger.value,
    portfolio: state.portfolio,
    deadlineReached: state.deadlineReached.value,
    tokenBudgetExhausted: state.tokenBudgetExhausted.value,
  };
}

function deadlineFinish(state: RunState, reason: string): AgentResult {
  assert(reason.length > 0, "deadline finish needs a reason");
  state.deadlineReached.value = true;
  state.budgetExhausted.value = true;
  state.ledger.value = flushLedgerForDeadline(state.ledger.value, reason, Date.now());
  const summary = truncate(
    `Time budget reached before finish: ${reason}. ` +
      `Recorded ${state.candidates.length} candidate finding(s) are preserved for verification.`,
    MAX_SUMMARY_CHARS,
  );
  state.ctx.onEvent("deadline_reached", {
    reason,
    actions: state.actions.value,
    candidates: state.candidates.length,
  });
  saveCheckpoint(state);
  return assembleAgentResult(state, { verdict: "inconclusive", summary, findings: [] });
}

function tokenBudgetFinish(state: RunState): AgentResult {
  state.tokenBudgetExhausted.value = true;
  state.budgetExhausted.value = true;
  state.ledger.value = flushLedgerForDeadline(
    state.ledger.value,
    "token or cost safety budget exhausted",
    Date.now(),
  );
  const summary = truncate(
    "Token or cost safety budget exhausted before finish; candidate findings are preserved.",
    MAX_SUMMARY_CHARS,
  );
  state.ctx.onEvent("token_budget_exhausted", {
    inputTokens: state.tokenUsage.inputTokens,
    outputTokens: state.tokenUsage.outputTokens,
    costUsd: state.tokenUsage.costUsd,
  });
  saveCheckpoint(state);
  return assembleAgentResult(state, { verdict: "inconclusive", summary, findings: [] });
}

function resumedAgentResult(
  checkpoint: AgentCheckpoint,
  discoveryPrepass: DiscoveryPrepass | null,
): AgentResult | null {
  if (checkpoint.finish === null) {
    return null;
  }
  assert(checkpoint.finish.summary.length > 0, "checkpoint finish needs summary");
  assert(
    checkpoint.scenario.length <= SCENARIO_STEPS_MAX,
    "checkpoint scenario must be bounded",
  );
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
    discoveryPrepass,
    discoveryPlan: checkpoint.discoveryPlan,
    observations: [],
    invariantEvaluations: [],
    ledger: checkpoint.ledger,
    portfolio: checkpoint.portfolio,
    deadlineReached: false,
    tokenBudgetExhausted: false,
  };
}

function buildRunState(
  checkpoint: AgentCheckpoint | null,
  messages: ModelMessage[],
  ctx: AgentContext,
  discoveryPrepass: DiscoveryPrepass | null,
): RunState {
  assert(messages.length > 0, "run state needs messages");
  assert(ctx.maxSteps >= 1 && ctx.maxSteps <= BROWSER_ACTIONS_MAX, "bounded run steps");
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
  const nowMs = Date.now();
  const schedule = resolveSessionSchedule(ctx, checkpoint, nowMs);
  const initialReserve = reanchorExploreDeadline(
    schedule,
    checkpoint?.candidates.length ?? 0,
    ctx.verificationAttemptCostMs ?? 30_000,
  );
  const exploreDeadline = createDeadlineView({ nowMs: () => Date.now() },
    initialReserve.exploreDeadlineAtMs);
  const initialPortfolio = checkpoint?.portfolio ??
    portfolioFor(ctx, ctx.initialSnapshot, [], nowMs, null);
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
    schedule,
    exploreDeadline,
    rescheduleDeadline: null,
    deadlineReached: { value: false },
    tokenBudgetExhausted: { value: false },
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    ledger: { value: checkpoint?.ledger ?? createCandidateLedger() },
    portfolio: initialPortfolio,
    missionActiveId: initialPortfolio?.activeMissionId ?? null,
    portfolioRefreshAction: checkpoint?.actions ?? 0,
    discoveryPrepass,
    targetInvariants: ctx.targetInvariants ?? discoveryPrepass?.invariants ?? [],
    targetProbes: ctx.targetProbes ?? [],
    observations: [],
    onlineEvaluations: new Map(),
    discoveryPlan: checkpoint?.discoveryPlan ?? null,
    lastSnapshot: ctx.initialSnapshot,
    stuckCount: checkpoint?.stuckCount ?? 0,
  };
  assert(
    runState.actions.value >= 0 && runState.actions.value <= BROWSER_ACTIONS_MAX,
    "resumed actions bounded",
  );
  assert(runState.sourceReads.value >= 0, "resumed source reads must be non-negative");
  assert(runState.sourceReads.value <= MAX_SOURCE_READS, "resumed source reads bounded");
  assert(runState.shellCalls.value >= 0, "resumed shell calls must be non-negative");
  assert(runState.shellCalls.value <= SHELL_CALLS_MAX, "resumed shell calls bounded");
  assert(runState.shellMs.value >= 0, "resumed shell ms must be non-negative");
  assert(runState.shellMs.value <= SHELL_TOTAL_MS_MAX, "resumed shell ms bounded");
  assert(runState.scenario.steps.length <= SCENARIO_STEPS_MAX, "resumed scenario bounded");
  assert(runState.candidates.length <= MAX_CANDIDATE_FINDINGS, "resumed candidates bounded");
  assert(runState.stuckCount >= 0 && runState.stuckCount <= 60, "resumed stuck bounded");
  assert(runState.schedule.deadlineAtMs > 0, "run state schedule deadline valid");
  assert(runState.exploreDeadline.deadlineAtMs > 0, "run state explore deadline valid");
  assert(runState.ledger.value.version === 1, "run state ledger version valid");
  return runState;
}

function discoveryPrepassFor(ctx: AgentContext): DiscoveryPrepass | null {
  if (ctx.discoveryEnabled !== true) return null;
  const prepass = buildDiscoveryPrepass({
    targetUrl: ctx.targetUrl,
    targetDescription: ctx.targetDescription,
    snapshot: ctx.initialSnapshot,
    hasShell: ctx.shell !== null,
    instruction: ctx.instruction,
    profile: ctx.invariantProfile ?? defaultInvariantProfile(),
    profileHash: ctx.invariantProfileHash ?? null,
    targetName: ctx.targetName,
    model: ctx.targetModel,
    invariants: ctx.targetInvariants,
    arm: ctx.arm,
  });
  assert(prepass.invariants.length >= 1, "discovery prepass needs invariants");
  return prepass;
}

export async function runAgent(ctx: AgentContext): Promise<AgentResult> {
  assert(ctx.instruction.length > 0, "agent needs an instruction");
  assert(ctx.maxSteps >= 1 && ctx.maxSteps <= BROWSER_ACTIONS_MAX, "agent max steps range");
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
  const discoveryPrepass = discoveryPrepassFor(ctx);
  if (checkpoint !== null) {
    const resumed = resumedAgentResult(checkpoint, discoveryPrepass);
    if (resumed !== null) {
      return resumed;
    }
  }
  const messages = initialMessages(checkpoint, ctx, discoveryPrepass);
  const runState = buildRunState(checkpoint, messages, ctx, discoveryPrepass);
  evaluateOnlineInvariants(runState, runState.lastSnapshot);
  syncPortfolio(runState, runState.lastSnapshot, true);
  if (runState.exploreDeadline.expired()) {
    return deadlineFinish(runState, "exploration time budget expired before start");
  }
  const tools = createTools(runState);
  const model = ctx.languageModel ?? createLanguageModel(ctx.model, ctx.sessionId);
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  if (ctx.signal.aborted) {
    controller.abort();
  } else {
    ctx.signal.addEventListener("abort", onAbort, { once: true });
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const armTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    const remaining = runState.exploreDeadline.remainingMs();
    timer = setTimeout(() => {
      if (!runState.tokenBudgetExhausted.value) runState.deadlineReached.value = true;
      controller.abort();
    }, Math.max(1, remaining));
  };
  runState.rescheduleDeadline = armTimer;
  armTimer();
  try {
    const text = await generateWithAgent(ctx, runState, tools, model, controller, messages);
    if (runState.finish !== null) {
      return assembleAgentResult(runState, runState.finish);
    }
    if (runState.tokenBudgetExhausted.value) {
      return tokenBudgetFinish(runState);
    }
    if (runState.deadlineReached.value || runState.exploreDeadline.expired()) {
      return deadlineFinish(runState, "exploration time budget reached");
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
    if (runState.tokenBudgetExhausted.value) {
      return tokenBudgetFinish(runState);
    }
    if (error instanceof ModelTurnTimeoutError) {
      return deadlineFinish(runState, "model turn timeout");
    }
    if (runState.deadlineReached.value || runState.exploreDeadline.expired() ||
      controller.signal.aborted) {
      return deadlineFinish(runState, "exploration time budget reached");
    }
    if (error instanceof SessionStoppedError) {
      throw error;
    }
    throw new Error(errorText(error));
  } finally {
    if (timer !== null) clearTimeout(timer);
    runState.rescheduleDeadline = null;
    ctx.signal.removeEventListener("abort", onAbort);
    assert(controller.signal.aborted || !ctx.signal.aborted, "abort state must be consistent");
  }
}
