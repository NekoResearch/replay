import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert } from "../manifest.ts";
import { classifyRuntimeFailure } from "../errors.ts";
import { BROWSER_ACTIONS_MAX } from "../core/limits.ts";
import { portfolioCoverage } from "../core/portfolio.ts";
import {
  DEFAULT_SESSION_TIME_BUDGET_MS,
  MAX_SESSION_TIME_BUDGET_MS,
  MIN_SESSION_TIME_BUDGET_MS,
  SessionTimeLedger,
  buildSessionSchedule,
  computeVerifyReserveMs,
  createDeadlineView,
  type SessionSchedule,
} from "../core/time-budget.ts";
import { projectReportCandidates } from "../core/findings/ledger.ts";
import { parseAgentCheckpoint } from "./agent.ts";
import {
  SequentialVerificationTargetProvider,
  registerExplorerAttachment,
  unregisterExplorerAttachment,
  type VerificationTargetLease,
} from "../verifier/target-lease.ts";
import { TargetStore, type TargetRecord } from "./targets.ts";
import { repoRoot, newSessionId, type SessionStore } from "./store.ts";
import { BrowserDriver, type BrowserLogEntry } from "./browser.ts";
import { chromiumStatus } from "./chromium.ts";
import { readInstanceState, readManifest, targetPaths } from "../state.ts";
import { prepareTargetSnapshot } from "../target.ts";
import { TargetShellDriver } from "../verifier/shell-driver.ts";
import { RemoteShellDriver } from "../verifier/remote-shell.ts";
import type { ShellCapability } from "../verifier/contracts.ts";
import {
  armPolicy,
  ArmPolicyError,
  defaultDiscoveryArms,
  resolveDiscoveryArms,
  type DiscoveryArm,
} from "../core/arms.ts";
import {
  MAX_RISK_DIRECTIONS,
  type DirectionBudget,
  type PlannedDirection as CorePlannedDirection,
} from "../core/directions.ts";
import {
  faultRulesFor,
  readVerificationProfile,
  type VerificationProfile,
} from "../verifier/profile.ts";
import { runReferee } from "../verifier/referee.ts";
import type { RefereeReport } from "../verifier/verdict.ts";
import {
  FreshTargetOrchestrator,
  maxFreshTargets,
  resolveFreshVerificationContext,
  type FreshTargetLease,
  type FreshTargetProvisioner,
  type FreshVerificationContext,
} from "../verifier/orchestrator.ts";
import { RemoteFreshTargetOrchestrator } from "../verifier/remote-runner.ts";
import {
  parseVerificationRequest,
  VerificationRequestError,
  type ParsedVerificationRequest,
} from "../verifier/verification-request.ts";
import {
  MAX_PLANNED_DIRECTIONS,
  buildVerificationPlan,
  planForArm,
  writeVerificationPlan,
  type PlannedDirection,
  type VerificationPlan,
} from "../verifier/planner.ts";
import {
  createRegressionScenario,
  loadRegressions,
  upsertRegressions,
  type RegressionScenario,
} from "../verifier/regressions.ts";
import {
  renderPlaywrightExport,
  renderPytestExport,
} from "../verifier/export.ts";
import { PauseGate } from "../verifier/human-control.ts";
import { buildCoverageReport } from "../verifier/coverage.ts";
import { TargetModeProbe } from "../verifier/mode-probe.ts";
import { BaseTargetProbe } from "../verifier/base-probe.ts";
import { FaultProxyServer } from "../verifier/fault-proxy.ts";
import { SerializedBrowser, BrowserBusyError } from "../verifier/browser-lock.ts";
import {
  parseTakeoverRequest,
  TakeoverInputError,
  TakeoverStateError,
} from "../verifier/takeover.ts";
import { profileExtractors } from "../core/invariants/derivation.ts";
import {
  buildCoverageMatrix,
  invariantCoverageGaps,
  type InvariantCoverageMatrix,
  type ProbeTask,
} from "../core/invariants/probe.ts";
import type { Invariant } from "../core/invariants/invariant.ts";
import {
  isIgnoredRoute,
  type InvariantProfile,
  type InvariantProfileBinding,
} from "../core/invariants/profile.ts";
import {
  applyReviewPolicy,
  applyRuntimeInvariants,
  buildPlanningInvariants,
  buildSessionInvariants,
  finalizeInvariants,
  profileStamp,
  writeInvariantArtifacts,
  type SessionInvariantContext,
} from "./invariant-session.ts";
import {
  InvariantProfileFileError,
  profileBindingFromRecord,
  resolveInvariantProfile,
  validateSessionProfileOverride,
} from "./invariant-profile.ts";
import { buildCrossLensLinks } from "./cross-lens-links.ts";
import { modelWithStateGraph } from "../verifier/state-graph-model.ts";
import type { BrowserObservation } from "../verifier/contracts.ts";
import {
  runAgent,
  SessionStoppedError,
  type AgentCheckpoint,
  type AgentResult,
} from "./agent.ts";
import { ModelCatalog, type CatalogSnapshot } from "./providers.ts";
import { collectSourceContext, SourceContextError } from "./source.ts";
import { activeModelSelection, parseModelParts } from "./settings.ts";
import { planRiskDirections, type RiskPlanner, type RiskPlanResult } from "./risk-planner.ts";
import type {
  BrowserSnapshot,
  Finding,
  NormalizedVerification,
  SessionDetail,
  SessionEvent,
  SessionRecord,
  SessionUsage,
  SessionStatus,
  SessionVerdict,
  SourceContext,
  StartSessionRequest,
  StartSessionsResponse,
} from "./types.ts";

const MAX_ACTIVE_DEFAULT = 5;
const MAX_ACTIVE_LIMIT = 12;
const MAX_DIRECTIONS = MAX_PLANNED_DIRECTIONS;
const MAX_INSTRUCTION_CHARS = 4_000;
const MAX_URL_CHARS = 2_000;
const MAX_TARGET_ROOT_CHARS = 500;
const MAX_MODEL_CHARS = 200;
const MAX_STEPS_LIMIT = BROWSER_ACTIONS_MAX;
const MAX_TOKENS_LIMIT = 50_000_000;
const MAX_COST_USD_LIMIT = 1_000;
const MAX_TOKENS_DEFAULT = 20_000_000;
const MAX_COST_USD_DEFAULT = 250;
const TELEMETRY_TIMEOUT_MS = 15_000;
const MAX_SESSIONS_RECOVERED = 20;
const MAX_REPORT_ARTIFACT_CHARS = 1_000_000;
const MAX_TAKEOVER_ACTIONS = 100;
const TAKEOVER_STEP_BASE = 9_000;
const MAX_PENDING_SESSIONS = 64;
function discoveryRedesignEnabled(): boolean {
  return process.env["REPLAY_DISCOVERY_REDESIGN"] !== "0";
}

function maxActiveSessions(): number {
  const raw = process.env["REPLAY_WEB_MAX_ACTIVE"];
  if (raw === undefined || raw.length === 0) {
    return MAX_ACTIVE_DEFAULT;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_ACTIVE_LIMIT) {
    return MAX_ACTIVE_DEFAULT;
  }
  return value;
}

export class SessionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionInputError";
  }
}

interface ActiveSession {
  readonly controller: AbortController;
  readonly gate: PauseGate;
  browser: SerializedBrowser | null;
  takeoverSeq: number;
}

export interface TakeoverResult {
  readonly ok: boolean;
  readonly action: string;
  readonly seq: number;
  readonly summary: string;
  readonly error: string | null;
  readonly screenshot: string | null;
  readonly snapshot: BrowserObservation["snapshot"];
}

interface RunState {
  status: SessionStatus;
  verdict: SessionVerdict;
  summary: string | null;
  findings: readonly Finding[];
  unverifiedFindings: readonly Finding[];
  referee: RefereeReport | null;
  error: string | null;
  failureKind: string | null;
  stepCount: number;
  artifacts: SessionRecord["artifacts"];
  usage: SessionUsage;
  deadlineReached: boolean;
  tokenBudgetExhausted: boolean;
  schedule: SessionSchedule | null;
  timeLedger: SessionTimeLedger | null;
  measuredVerifyReserveMs: number;
  completionReason: SessionRecord["completionReason"];
  candidateReport: SessionRecord["candidateReport"];
  explorationOverrunMs: number;
  effectiveExploreDeadlineAtMs: number | null;
  effectiveVerifyReserveMs: number | null;
  reserveReanchorCount: number;
}

function emptyUsage(): SessionUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: null,
    estimated: false,
    steps: 0,
  };
}

function parseUsageEvent(data: Record<string, unknown>): SessionUsage {
  const inputTokens = data["inputTokens"];
  const outputTokens = data["outputTokens"];
  const totalTokens = data["totalTokens"];
  const costUsd = data["costUsd"];
  const estimated = data["estimated"];
  const steps = data["steps"];
  if (
    typeof inputTokens !== "number" ||
    typeof outputTokens !== "number" ||
    typeof totalTokens !== "number" ||
    !Number.isFinite(inputTokens) ||
    !Number.isFinite(outputTokens) ||
    !Number.isFinite(totalTokens) ||
    inputTokens < 0 ||
    outputTokens < 0 ||
    typeof steps !== "number" ||
    !Number.isInteger(steps) ||
    steps < 0
  ) {
    throw new Error("invalid usage event");
  }
  const validCost =
    costUsd === null ||
    (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0);
  if (!validCost || typeof estimated !== "boolean") {
    throw new Error("invalid usage cost");
  }
  return {
    inputTokens: Math.round(inputTokens),
    outputTokens: Math.round(outputTokens),
    totalTokens: Math.round(totalTokens),
    costUsd: costUsd === null ? null : Math.round((costUsd as number) * 1_000_000) / 1_000_000,
    estimated,
    steps,
  };
}

export interface SessionManagerOptions {
  readonly targets?: TargetStore;
  readonly catalog?: ModelCatalog;
  readonly freshOrchestrator?: FreshTargetProvisioner;
  readonly riskPlanner?: RiskPlanner;
}

const MAX_LABEL_CHARS = 200;

interface NormalizedStart {
  readonly label: string | null;
  readonly instruction: string;
  readonly targetUrl: string;
  readonly maxSteps: number;
  readonly timeBudgetMs: number;
  readonly maxTokens: number;
  readonly maxCostUsd: number;
  readonly targetRoot: string | null;
  readonly targetInstance: string | null;
  readonly requestedDirections: number | null;
  readonly recording: "full" | "fast";
  readonly targetId: string | null;
  readonly targetName: string | null;
  readonly targetDescription: string | null;
  readonly repoRoot: string | null;
  readonly requestedModel: string | null;
  readonly verification: ParsedVerificationRequest;
  readonly invariantProfileOverride: Record<string, unknown> | null;
}

function targetKeyFor(record: SessionRecord): string | null {
  if (record.targetRoot === null || record.targetInstance === null) return null;
  assert(record.targetRoot.length > 0 && record.targetInstance.length > 0, "target key needs root");
  return `${record.targetRoot}:${record.targetInstance}`;
}

function messageOf(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
  assert(message.length <= 1_000, "error message must stay bounded");
  return message;
}

function normalizeTargetUrl(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (value.length === 0 || value.length > MAX_URL_CHARS) {
    throw new SessionInputError(`targetUrl must be 1 to ${MAX_URL_CHARS} characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new SessionInputError("targetUrl must be a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SessionInputError("targetUrl must use http or https");
  }
  const normalized = parsed.toString();
  assert(normalized.length > 0, "normalized target URL must not be empty");
  return normalized;
}

function normalizeTarget(
  raw: Partial<StartSessionRequest>,
  targets: TargetStore,
): TargetRecord | null {
  const rawId = raw.targetId;
  if (rawId === undefined || rawId === null) {
    return null;
  }
  if (typeof rawId !== "string" || rawId.trim().length === 0) {
    throw new SessionInputError("targetId must be a non-empty string");
  }
  const target = targets.get(rawId.trim());
  if (target === null) {
    throw new SessionInputError("target not found");
  }
  assert(target.id === rawId.trim(), "resolved target must match requested id");
  assert(target.url.length > 0, "resolved target must have a URL");
  return target;
}

function normalizeModel(raw: Partial<StartSessionRequest>): string | null {
  if (raw.model === undefined || raw.model === null) {
    return null;
  }
  if (typeof raw.model !== "string") {
    throw new SessionInputError("model must be a string");
  }
  const trimmed = raw.model.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > MAX_MODEL_CHARS || parseModelParts(trimmed) === null) {
    throw new SessionInputError("model must use the provider/model format");
  }
  assert(trimmed.length <= MAX_MODEL_CHARS, "model must stay bounded");
  return trimmed;
}

function normalizeInputUrl(
  raw: Partial<StartSessionRequest>,
  target: TargetRecord | null,
  verification: ParsedVerificationRequest,
): string {
  if (target !== null) {
    return target.url;
  }
  const rawUrl = raw.targetUrl;
  if (
    verification.freshTargets &&
    (rawUrl === undefined || rawUrl === null || rawUrl === "")
  ) {
    return "";
  }
  const url = normalizeTargetUrl(rawUrl);
  assert(url.length > 0, "normalized input URL must not be empty");
  return url;
}

function normalizeMaxSteps(raw: Partial<StartSessionRequest>): number {
  const rawSteps = raw.maxSteps;
  if (rawSteps === undefined || rawSteps === null) {
    return MAX_STEPS_LIMIT;
  }
  if (!Number.isInteger(rawSteps) || rawSteps < 1 || rawSteps > MAX_STEPS_LIMIT) {
    throw new SessionInputError(`maxSteps must be an integer in [1, ${MAX_STEPS_LIMIT}]`);
  }
  assert(rawSteps >= 1 && rawSteps <= MAX_STEPS_LIMIT, "maxSteps must stay bounded");
  return rawSteps;
}

function normalizeTimeBudgetMs(raw: Partial<StartSessionRequest>): number {
  const value = raw.timeBudgetMs;
  if (value === undefined || value === null) {
    return DEFAULT_SESSION_TIME_BUDGET_MS;
  }
  if (
    !Number.isInteger(value) ||
    value < MIN_SESSION_TIME_BUDGET_MS ||
    value > MAX_SESSION_TIME_BUDGET_MS
  ) {
    throw new SessionInputError(
      `timeBudgetMs must be an integer in [${MIN_SESSION_TIME_BUDGET_MS}, ` +
        `${MAX_SESSION_TIME_BUDGET_MS}]`,
    );
  }
  assert(value >= MIN_SESSION_TIME_BUDGET_MS && value <= MAX_SESSION_TIME_BUDGET_MS,
    "timeBudgetMs must stay bounded");
  return value;
}

function normalizeMaxTokens(raw: Partial<StartSessionRequest>): number {
  const value = raw.maxTokens;
  if (value === undefined || value === null) return MAX_TOKENS_DEFAULT;
  if (!Number.isInteger(value) || value < 1_000 || value > MAX_TOKENS_LIMIT) {
    throw new SessionInputError(`maxTokens must be an integer in [1000, ${MAX_TOKENS_LIMIT}]`);
  }
  assert(value >= 1_000 && value <= MAX_TOKENS_LIMIT, "maxTokens bounded");
  return value;
}

function normalizeMaxCostUsd(raw: Partial<StartSessionRequest>): number {
  const value = raw.maxCostUsd;
  if (value === undefined || value === null) return MAX_COST_USD_DEFAULT;
  if (!Number.isFinite(value) || value <= 0 || value > MAX_COST_USD_LIMIT) {
    throw new SessionInputError(`maxCostUsd must be a number in (0, ${MAX_COST_USD_LIMIT}]`);
  }
  assert(value > 0 && value <= MAX_COST_USD_LIMIT, "maxCostUsd bounded");
  return value;
}

function verificationCostFile(record: SessionRecord): string | null {
  if (record.targetRoot === null) return null;
  return join(targetPaths(record.targetRoot).stateDir, "verification-cost.json");
}

function recordedVerificationAttemptMs(record: SessionRecord): number | null {
  const file = verificationCostFile(record);
  if (file === null || !existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const value = raw["averageAttemptMs"];
    if (typeof value === "number" && Number.isFinite(value) && value >= 1_000) {
      return Math.min(120_000, Math.round(value));
    }
  } catch {
    return null;
  }
  return null;
}

function verificationAttemptCostMs(record?: SessionRecord): number {
  const raw = process.env["REPLAY_VERIFY_ATTEMPT_COST_MS"];
  assert(raw === undefined || raw.length >= 0, "verification attempt cost env string");
  if (raw !== undefined && raw.length > 0) {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0 && value <= 600_000) return Math.trunc(value);
  }
  if (record !== undefined) {
    const recorded = recordedVerificationAttemptMs(record);
    if (recorded !== null) return recorded;
    if (record.targetRoot !== null && record.targetInstance !== null) {
      try {
        const state = readInstanceState(targetPaths(record.targetRoot), record.targetInstance);
        if (state?.lastResetMs !== undefined) {
          const measured = Math.min(120_000, Math.max(10_000, state.lastResetMs + 10_000));
          return Math.trunc(measured);
        }
      } catch {
        return 30_000;
      }
    }
  }
  return 30_000;
}

function normalizeBindingTarget(
  raw: Partial<StartSessionRequest>,
  target: TargetRecord | null,
  verification: ParsedVerificationRequest,
): { readonly targetRoot: string | null; readonly targetInstance: string | null } {
  const rawRoot = raw.targetRoot;
  let targetRoot: string | null = null;
  if (typeof rawRoot === "string" && rawRoot.trim().length > 0) {
    const trimmed = rawRoot.trim();
    if (trimmed.length > MAX_TARGET_ROOT_CHARS) {
      throw new SessionInputError(`targetRoot must be at most ${MAX_TARGET_ROOT_CHARS} chars`);
    }
    targetRoot = trimmed;
  }
  const rawInstance = raw.targetInstance;
  let targetInstance: string | null = null;
  if (typeof rawInstance === "string" && rawInstance.trim().length > 0) {
    const trimmed = rawInstance.trim();
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(trimmed)) {
      throw new SessionInputError("targetInstance must match ^[a-z0-9][a-z0-9-]{0,31}$");
    }
    targetInstance = trimmed;
  }
  if (!verification.freshTargets) {
    return { targetRoot, targetInstance };
  }
  targetRoot = targetRoot ?? target?.repoRoot ?? null;
  if (targetRoot === null) {
    throw new SessionInputError(
      "fresh target verification requires targetRoot or a target with repoRoot",
    );
  }
  if (targetInstance !== null) {
    throw new SessionInputError("targetInstance cannot be combined with freshTargets");
  }
  return { targetRoot, targetInstance };
}

function normalizeExecution(raw: Partial<StartSessionRequest>): {
  readonly requestedDirections: number | null;
  readonly recording: "full" | "fast";
} {
  const rawDirections = raw.directions;
  let requestedDirections: number | null = null;
  if (rawDirections !== undefined && rawDirections !== "auto") {
    if (
      !Number.isInteger(rawDirections) ||
      rawDirections < 1 ||
      rawDirections > MAX_DIRECTIONS
    ) {
      throw new SessionInputError(
        `directions must be "auto" or an integer in [1, ${MAX_DIRECTIONS}]`,
      );
    }
    requestedDirections = rawDirections;
  }
  const rawRecording = raw.recording;
  let recording: "full" | "fast" = "full";
  if (rawRecording !== undefined) {
    if (rawRecording !== "full" && rawRecording !== "fast") {
      throw new SessionInputError('recording must be "full" or "fast"');
    }
    recording = rawRecording;
  }
  assert(
    requestedDirections === null ||
      (requestedDirections >= 1 && requestedDirections <= MAX_DIRECTIONS),
    "requested directions must stay bounded",
  );
  return { requestedDirections, recording };
}

function normalizeLabel(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new SessionInputError("label must be a string");
  }
  const label = raw.trim();
  if (label.length === 0) {
    return null;
  }
  if (label.length > MAX_LABEL_CHARS) {
    throw new SessionInputError(`label must be at most ${MAX_LABEL_CHARS} characters`);
  }
  if (/[\u0000-\u001f\u007f]/.test(label)) {
    throw new SessionInputError("label must not contain control characters");
  }
  assert(label.length <= MAX_LABEL_CHARS, "normalized label must stay bounded");
  return label;
}

function normalizeInput(raw: Partial<StartSessionRequest>, targets: TargetStore): NormalizedStart {
  const label = normalizeLabel(raw.label);
  const instruction = typeof raw.instruction === "string" ? raw.instruction.trim() : "";
  if (instruction.length === 0 || instruction.length > MAX_INSTRUCTION_CHARS) {
    throw new SessionInputError(`instruction must be 1 to ${MAX_INSTRUCTION_CHARS} characters`);
  }
  const target = normalizeTarget(raw, targets);
  let verification: ParsedVerificationRequest;
  try {
    verification = parseVerificationRequest(raw.verification);
  } catch (error) {
    if (error instanceof VerificationRequestError) {
      throw new SessionInputError(error.message);
    }
    throw error;
  }
  const targetUrl = normalizeInputUrl(raw, target, verification);
  const maxSteps = normalizeMaxSteps(raw);
  const timeBudgetMs = normalizeTimeBudgetMs(raw);
  const maxTokens = normalizeMaxTokens(raw);
  const maxCostUsd = normalizeMaxCostUsd(raw);
  const { targetRoot, targetInstance } = normalizeBindingTarget(raw, target, verification);
  const { requestedDirections, recording } = normalizeExecution(raw);
  let invariantProfileOverride: Record<string, unknown> | null;
  try {
    invariantProfileOverride = validateSessionProfileOverride(raw.invariantProfile);
  } catch (error) {
    if (error instanceof InvariantProfileFileError) {
      throw new SessionInputError(`invariant profile: ${error.message}`);
    }
    throw error;
  }
  assert(instruction.length > 0, "instruction must survive normalization");
  assert(targetUrl.length === 0 || targetUrl.length <= MAX_URL_CHARS, "target URL bounded");
  return {
    label,
    instruction,
    targetUrl,
    maxSteps,
    timeBudgetMs,
    maxTokens,
    maxCostUsd,
    targetRoot,
    targetInstance,
    requestedDirections,
    recording,
    targetId: target?.id ?? null,
    targetName: target?.name ?? null,
    targetDescription: target?.description ?? null,
    repoRoot: targetRoot ?? target?.repoRoot ?? null,
    requestedModel: normalizeModel(raw),
    verification,
    invariantProfileOverride,
  };
}

function normalizeVerificationRecord(
  parsed: ParsedVerificationRequest,
  freshContext: FreshVerificationContext | null,
  discoveryArms: readonly DiscoveryArm[],
): NormalizedVerification | null {
  if (!parsed.provided && !parsed.freshTargets) {
    return null;
  }
  if (parsed.freshTargets) {
    assert(freshContext !== null, "fresh verification needs resolved context");
  }
  const revision = freshContext !== null
    ? freshContext.expectedRevision
    : parsed.requestedRevision ?? "HEAD";
  const mode = freshContext !== null ? freshContext.modeId : parsed.mode;
  const record: NormalizedVerification = {
    kind: parsed.kind,
    requestedRevision: parsed.requestedRevision,
    revision,
    base: parsed.base,
    freshTargets: parsed.freshTargets,
    resetPolicy: parsed.resetPolicy,
    mode,
    discoveryArms: [...discoveryArms],
    driverConfig: {
      browser: { driver: "playwright", engine: parsed.browserEngine },
      shell: { driver: parsed.shellDriver, enabled: parsed.shellEnabled },
      faults: { plan: parsed.faultPlan },
    },
  };
  assert(record.revision.length > 0, "normalized verification needs a revision");
  assert(record.driverConfig.browser.driver === "playwright", "browser driver name fixed");
  return record;
}

function resolveArmsForInput(
  input: NormalizedStart,
  source: SourceContext | null,
): DiscoveryArm[] {
  try {
    return resolveDiscoveryArms(
      input.verification.discoveryArms,
      input.verification.kind,
      source !== null,
    );
  } catch (error) {
    if (error instanceof ArmPolicyError) {
      throw new SessionInputError(error.message);
    }
    throw error;
  }
}

interface PreparedPlan {
  readonly plan: VerificationPlan;
  readonly direction: PlannedDirection;
  readonly planning: RiskPlanResult | null;
}

function readProfileForStart(root: string | null): VerificationProfile | null {
  if (root === null) {
    return null;
  }
  assert(root.length > 0, "target root must not be empty");
  try {
    return readVerificationProfile(root);
  } catch (error) {
    throw new SessionInputError(`verification profile: ${messageOf(error)}`);
  }
}

function resolveBindingForStart(input: NormalizedStart): InvariantProfileBinding {
  try {
    return resolveInvariantProfile(input.targetRoot, input.invariantProfileOverride);
  } catch (error) {
    if (error instanceof InvariantProfileFileError || error instanceof Error) {
      throw new SessionInputError(`invariant profile: ${messageOf(error)}`);
    }
    throw error;
  }
}

function plannerMaxParallel(freshTargets: boolean, activeCount: number): number {
  const raw = process.env["REPLAY_PLANNER_MAX_DIRECTIONS"];
  let configured = MAX_PLANNED_DIRECTIONS;
  if (raw !== undefined && raw.length > 0) {
    const value = Number(raw);
    if (Number.isInteger(value) && value >= 1 && value <= MAX_PLANNED_DIRECTIONS) {
      configured = value;
    }
  }
  const activeSlots = Math.max(1, maxActiveSessions() - activeCount);
  const infra = freshTargets ? Math.min(activeSlots, maxFreshTargets()) : activeSlots;
  const parallel = Math.max(1, Math.min(infra, configured, MAX_PLANNED_DIRECTIONS));
  assert(parallel >= 1 && parallel <= MAX_PLANNED_DIRECTIONS, "planner parallel bounded");
  return parallel;
}

interface StartPlanArgs {
  readonly input: NormalizedStart;
  readonly storedVerification: NormalizedVerification | null;
  readonly freshContext: FreshVerificationContext | null;
  readonly source: SourceContext | null;
  readonly profile: VerificationProfile | null;
  readonly regressions: readonly RegressionScenario[];
  readonly activeCount: number;
  readonly arms: readonly DiscoveryArm[];
  readonly riskDirections: readonly PlannedDirection[];
  readonly probes?: readonly ProbeTask[];
  readonly invariants?: readonly Invariant[];
}

function planningArm(arms: readonly DiscoveryArm[]): DiscoveryArm {
  assert(arms.length >= 1, "planning requires at least one arm");
  return arms.includes("white-box") ? "white-box" : "black-box";
}

function planningContextForStart(
  input: NormalizedStart,
  source: SourceContext | null,
  storedVerification: NormalizedVerification | null,
  arms: readonly DiscoveryArm[],
  binding: InvariantProfileBinding,
): ReturnType<typeof buildPlanningInvariants> {
  const context = buildPlanningInvariants({
    binding,
    arm: planningArm(arms),
    targetId: input.targetId ?? "planning",
    targetName: input.targetName,
    targetDescription: input.targetDescription,
    targetUrl: input.targetUrl.length > 0 ? input.targetUrl : "http://127.0.0.1/",
    instruction: input.instruction,
    source,
    revision: storedVerification?.revision ?? null,
    base: storedVerification?.base ?? null,
  });
  assert(context.probes.length <= 128, "start planning probes bounded");
  return context;
}

function buildStartPlan(args: StartPlanArgs): VerificationPlan {
  const { input, storedVerification, freshContext, source, profile, regressions, arms } = args;
  const plan = buildVerificationPlan({
    profile,
    kind: input.verification.kind,
    revision: storedVerification?.revision ?? null,
    base: storedVerification?.base ?? null,
    targetMode: freshContext?.modeId ?? storedVerification?.mode ?? null,
    freshTargets: input.verification.freshTargets,
    changedFiles: source?.changedFiles ?? [],
    manifestGaps: freshContext?.manifest.gaps ?? [],
    regressionScenarios: regressions,
    maxParallel: plannerMaxParallel(input.verification.freshTargets, args.activeCount),
    requestedDirections: input.requestedDirections,
    arms,
    riskDirections: args.riskDirections,
    probes: args.probes,
    invariants: args.invariants,
    maxSteps: input.maxSteps,
  });
  assert(plan.directions.length >= 1, "start plan must contain a direction");
  return plan;
}

function buildStartPlanFor(args: {
  readonly input: NormalizedStart;
  readonly storedVerification: NormalizedVerification | null;
  readonly freshContext: FreshVerificationContext | null;
  readonly source: SourceContext | null;
  readonly profile: VerificationProfile | null;
  readonly regressions: readonly RegressionScenario[];
  readonly activeCount: number;
  readonly arms: readonly DiscoveryArm[];
  readonly riskDirections: readonly PlannedDirection[];
  readonly invariantBinding: InvariantProfileBinding;
}): VerificationPlan {
  const planningContext = planningContextForStart(
    args.input,
    args.source,
    args.storedVerification,
    args.arms,
    args.invariantBinding,
  );
  const plan = buildStartPlan({
    input: args.input,
    storedVerification: args.storedVerification,
    freshContext: args.freshContext,
    source: args.source,
    profile: args.profile,
    regressions: args.regressions,
    activeCount: args.activeCount,
    arms: args.arms,
    riskDirections: args.riskDirections,
    probes: planningContext.probes,
    invariants: planningContext.invariants,
  });
  assert(plan.directions.length >= 1, "start plan must contain a direction");
  return plan;
}

function assertChromiumForEngine(engine: string): void {
  assert(engine.length > 0, "browser engine must be present");
  if (engine !== "chromium") return;
  const chromium = chromiumStatus();
  if (chromium.installed) return;
  throw new SessionInputError(
    `Chromium is not installed at ${chromium.executablePath}. ` +
      `Run "${chromium.installCommand}" to install it.`,
  );
}

function emptyQueuedArtifacts(): SessionRecord["artifacts"] {
  const artifacts: SessionRecord["artifacts"] = {
    video: null,
    trace: null,
    telemetry: null,
    scenario: null,
    plan: null,
    report: null,
    states: null,
    coverage: null,
    discovery: null,
    directions: null,
    model: null,
    invariants: null,
    crossLensLinks: null,
    playwrightExport: null,
    pytestExport: null,
    ledger: null,
    timeline: null,
    missions: null,
  };
  assert(artifacts.model === null, "queued artifacts must be empty");
  return artifacts;
}

function buildPlanForRun(
  record: SessionRecord,
  profile: VerificationProfile | null,
  freshCtx: FreshVerificationContext | undefined,
): VerificationPlan {
  const regressions = record.targetRoot === null ? [] : loadRegressions(record.targetRoot);
  const kind = record.verification?.kind ?? "explore";
  const arms = record.verification?.discoveryArms ?? defaultDiscoveryArms(kind);
  const binding = profileBindingFromRecord(record, record.targetRoot);
  const planning = buildPlanningInvariants({
    binding,
    arm: planningArm(arms),
    targetId: record.targetId ?? record.id,
    targetName: record.targetName ?? null,
    targetDescription: record.targetDescription ?? null,
    targetUrl: record.targetUrl,
    instruction: record.instruction,
    source: record.source ?? null,
    revision: record.verification?.revision ?? null,
    base: record.verification?.base ?? null,
  });
  const plan = buildVerificationPlan({
    profile,
    kind,
    revision: record.verification?.revision ?? null,
    base: record.verification?.base ?? null,
    targetMode: record.targetBinding?.mode ?? record.verification?.mode ?? null,
    freshTargets: record.verification?.freshTargets ?? false,
    changedFiles: record.source?.changedFiles ?? [],
    manifestGaps: freshCtx?.manifest.gaps ?? [],
    regressionScenarios: regressions,
    maxParallel: Math.min(MAX_PLANNED_DIRECTIONS, maxFreshTargets()),
    requestedDirections: null,
    arms,
    probes: planning.probes,
    invariants: planning.invariants,
    maxSteps: record.maxSteps,
  });
  assert(plan.directions.length >= 1, "rebuilt plan must have a direction");
  return plan;
}

function selectDirection(plan: VerificationPlan, record: SessionRecord): PlannedDirection {
  const byId = record.directionId === undefined || record.directionId === null
    ? undefined
    : plan.directions.find((direction) => direction.id === record.directionId);
  const byLabel = record.direction === undefined || record.direction === null
    ? undefined
    : plan.directions.find((direction) => direction.label === record.direction);
  const direction = byId ?? byLabel ?? plan.directions[0];
  assert(direction !== undefined, "plan must contain a direction");
  return direction;
}

function branchInstruction(
  base: string,
  direction: PlannedDirection,
  directionCount: number,
): string {
  assert(direction.label.length > 0, "planned direction needs a label");
  assert(direction.brief.length > 0, "planned direction needs a brief");
  if (directionCount === 1) {
    return base;
  }
  return `${base}\n\nExploration direction: ${direction.label}. ${direction.brief}`;
}

function readBestEffortSnapshot(catalog: ModelCatalog): Promise<{
  readonly snapshot: CatalogSnapshot | null;
  readonly error: string | null;
}> {
  return catalog.snapshot()
    .then((snapshot) => ({ snapshot, error: null }))
    .catch((caught: unknown) => ({ snapshot: null, error: messageOf(caught) }));
}

async function resolveRunModel(
  catalog: ModelCatalog,
  requested: string | null,
): Promise<{ readonly model: string; readonly snapshot: CatalogSnapshot }> {
  let snapshot: CatalogSnapshot;
  try {
    snapshot = await catalog.snapshot();
  } catch (error) {
    throw new SessionInputError(`Model catalog unavailable: ${messageOf(error)}`);
  }
  if (snapshot.models.length === 0) {
    throw new SessionInputError(
      snapshot.error ?? "No models available. Add a provider key in Settings.",
    );
  }
  const selection = requested ?? activeModelSelection(snapshot.defaultModel).model;
  if (selection === null) {
    throw new SessionInputError("No model selected. Add a provider key in Settings.");
  }
  const parts = parseModelParts(selection);
  if (parts === null) {
    throw new SessionInputError("model must use the provider/model format");
  }
  const provider = snapshot.providers.find((item) => item.id === parts.providerId);
  if (provider === undefined) {
    throw new SessionInputError(`Unsupported model provider "${parts.providerId}"`);
  }
  if (!provider.configured) {
    throw new SessionInputError(
      `Model provider ${provider.name} has no API key. Add one in Settings.`,
    );
  }
  const base = selection.split("#")[0] ?? selection;
  const model = snapshot.models.find((item) => item.id === base);
  if (model === undefined) {
    throw new SessionInputError(`model ${base} is not available for ${provider.name}`);
  }
  assert(snapshot.models.includes(model), "resolved model must come from snapshot");
  return { model: base, snapshot };
}

async function collectTelemetry(
  store: SessionStore,
  sessionId: string,
  record: SessionRecord,
): Promise<string | null> {
  assert(sessionId.length > 0, "telemetry needs a session id");
  if (record.targetRoot === null || record.targetInstance === null) {
    return null;
  }
  const binary = join(repoRoot(), "bin/replay");
  if (!existsSync(binary)) {
    return null;
  }
  const proc = Bun.spawn(
    [
      binary,
      "telemetry",
      "--root",
      record.targetRoot,
      "--name",
      record.targetInstance,
      "--json",
    ],
    { cwd: repoRoot(), stdout: "pipe", stderr: "pipe" },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, TELEMETRY_TIMEOUT_MS);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (timedOut || code !== 0 || stdout.trim().length === 0) {
    return null;
  }
  const target = store.artifactPath(sessionId, "telemetry.json");
  const body = `${stdout.trim()}\n`;
  writeFileSync(target, body);
  assert(stderr.length >= 0, "stderr length must be non-negative");
  return "telemetry.json";
}

type EventListener = (event: SessionEvent) => void;

async function loadSourceContext(repoRoot: string | null): Promise<SourceContext | null> {
  assert(repoRoot === null || repoRoot.length > 0, "repository root must be valid");
  if (repoRoot === null) {
    return null;
  }
  try {
    const source = await collectSourceContext(repoRoot);
    assert(source !== null, "collected source context must exist");
    return source;
  } catch (error) {
    if (error instanceof SourceContextError) {
      throw new SessionInputError(`repository source context: ${error.message}`);
    }
    throw error;
  }
}

async function resolveStartFreshContext(
  input: NormalizedStart,
): Promise<FreshVerificationContext | null> {
  if (!input.verification.freshTargets) {
    return null;
  }
  assert(input.targetRoot !== null, "fresh verification requires a target root");
  try {
    const context = await resolveFreshVerificationContext(
      input.targetRoot,
      input.verification.requestedRevision,
      input.verification.mode,
    );
    assert(context.expectedRevision.length > 0, "fresh context needs a revision");
    return context;
  } catch (error) {
    throw new SessionInputError(`verification target: ${messageOf(error)}`);
  }
}

function createQueuedRecords(
  input: NormalizedStart,
  plan: VerificationPlan,
  storedVerification: NormalizedVerification | null,
  source: SourceContext | null,
  model: string,
  groupId: string | null,
  startedAt: number,
  invariantProfile: InvariantProfileBinding,
): SessionRecord[] {
  assert(plan.directions.length >= 1, "plan needs at least one direction");
  assert(plan.directions.length <= MAX_DIRECTIONS, "plan directions bounded");
  assert(startedAt > 0, "session start timestamp must be positive");
  const sessions: SessionRecord[] = [];
  const directionCount = plan.directions.length;
  const perSessionBudgetMs = Math.max(
    MIN_SESSION_TIME_BUDGET_MS,
    Math.floor(input.timeBudgetMs / directionCount),
  );
  assert(perSessionBudgetMs >= MIN_SESSION_TIME_BUDGET_MS, "direction time budget bounded");
  for (const direction of plan.directions) {
    const id = newSessionId();
    const record: SessionRecord = {
      id,
      label: input.label,
      instruction: branchInstruction(input.instruction, direction, plan.directions.length),
      targetUrl: input.targetUrl,
      maxSteps: Math.min(input.maxSteps, direction.budget.browserActions),
      timeBudgetMs: perSessionBudgetMs,
      deadlineAtMs: null,
      maxTokens: input.maxTokens,
      maxCostUsd: input.maxCostUsd,
      targetRoot: input.targetRoot,
      targetInstance: input.targetInstance,
      targetId: input.targetId,
      targetName: input.targetName,
      targetDescription: input.targetDescription,
      source: armPolicy(direction.arm).allowSource ? source : null,
      groupId,
      direction: direction.label,
      directionId: direction.id,
      arm: direction.arm,
      directionBudget: direction.budget,
      recording: input.recording,
      verification: storedVerification,
      targetBinding: null,
      invariantProfile,
      model,
      status: "queued",
      verdict: "unknown",
      summary: null,
      findings: [],
      error: null,
      startedAt,
      finishedAt: null,
      durationMs: null,
      stepCount: 0,
      artifacts: emptyQueuedArtifacts(),
      usage: emptyUsage(),
    };
    sessions.push(record);
  }
  assert(sessions.length === plan.directions.length, "queued sessions must match plan");
  assert(sessions.length <= MAX_DIRECTIONS, "queued sessions must stay bounded");
  return sessions;
}

function writeDiscoveryArtifacts(artifactsDir: string, result: AgentResult): string | null {
  assert(artifactsDir.length > 0, "discovery artifacts need a directory");
  if (result.discoveryPrepass === null && result.discoveryPlan === null) {
    return null;
  }
  const payload = `${JSON.stringify({
    version: 1,
    prepass: result.discoveryPrepass,
    plan: result.discoveryPlan,
  }, null, 2)}\n`;
  assert(payload.length > 0, "discovery artifact must not be empty");
  assert(payload.length <= MAX_REPORT_ARTIFACT_CHARS, "discovery artifact must stay bounded");
  writeFileSync(join(artifactsDir, "discovery.json"), payload);
  if (result.discoveryPlan !== null) {
    const planText = `${JSON.stringify(result.discoveryPlan, null, 2)}\n`;
    assert(planText.length <= MAX_REPORT_ARTIFACT_CHARS, "discovery plan artifact bounded");
    writeFileSync(join(artifactsDir, "discovery-plan.json"), planText);
  }
  return "discovery.json";
}

function writeDirectionsArtifact(
  artifactsDir: string,
  plan: VerificationPlan,
  direction: PlannedDirection,
  planning: RiskPlanResult | null,
): string {
  assert(artifactsDir.length > 0, "directions artifact needs an artifacts dir");
  assert(direction.arm.length > 0, "directions artifact needs an arm");
  const payload = {
    version: 1,
    arms: plan.arms,
    selectedDirection: direction,
    directions: plan.directions.filter((item) => item.arm === direction.arm),
    riskPlan: planning,
    dropped: planning?.dropped ?? [],
    plannerError: planning?.error ?? null,
  };
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  assert(
    text.length > 0 && text.length <= MAX_REPORT_ARTIFACT_CHARS,
    "directions artifact bounded",
  );
  writeFileSync(join(artifactsDir, "directions.json"), text);
  assert(existsSync(join(artifactsDir, "directions.json")), "directions artifact written");
  return "directions.json";
}

function writeCrossLensArtifact(
  artifactsDir: string,
  sessionId: string,
  groupId: string,
  arm: DiscoveryArm,
  links: readonly import("../core/invariants/links.ts").CrossLensLink[],
): void {
  assert(artifactsDir.length > 0 && sessionId.length > 0, "cross-lens artifact needs identity");
  assert(groupId.length > 0 && arm.length > 0, "cross-lens artifact needs group and arm");
  const text = `${JSON.stringify({
    version: 1,
    sessionId,
    groupId,
    arm,
    links,
  }, null, 2)}\n`;
  assert(text.length > 0 && text.length <= MAX_REPORT_ARTIFACT_CHARS,
    "cross-lens artifact bounded");
  writeFileSync(join(artifactsDir, "cross-lens-links.json"), text);
  assert(existsSync(join(artifactsDir, "cross-lens-links.json")),
    "cross-lens artifact written");
}

function isTerminalStatus(status: SessionStatus): boolean {
  assert(status.length > 0, "session status must exist");
  return status === "completed" || status === "completed_deadline" ||
    status === "failed" || status === "stopped";
}

function persistConfirmedRegressions(
  root: string,
  sessionId: string,
  candidates: AgentResult["candidates"],
  scenario: AgentResult["scenario"],
  findings: readonly Finding[],
  verdict: SessionVerdict,
  revision: string | null,
  finalInvariants: readonly import("../core/invariants/invariant.ts").Invariant[],
): void {
  assert(root.length > 0, "regression persistence needs a target root");
  const incoming: RegressionScenario[] = [];
  for (const finding of findings) {
    if (finding.id === undefined || finding.reproduction?.deterministic !== true) {
      continue;
    }
    const candidate = candidates.find((item) => item.id === finding.id);
    if (candidate === undefined) {
      continue;
    }
    try {
      incoming.push(
        createRegressionScenario({
          title: candidate.title,
          severity: candidate.severity,
          expected: candidate.expected,
          actual: candidate.actual,
          steps: scenario.slice(0, candidate.stepCount),
          oracle: candidate.oracle,
          sourceSessionId: sessionId,
          lastRevision: revision,
          verdictAtCapture: verdict,
          invariantId: finding.invariantId ?? null,
          invariantProvenance: finding.invariantId === undefined
            ? null
            : finalInvariants.find((item) => item.id === finding.invariantId)?.provenance ?? null,
          oracleSignature: finding.oracleSignature ?? null,
          profileId: finding.profileId ?? null,
          profileRevision: finding.profileRevision ?? null,
          profileHash: finding.profileHash ?? null,
        }),
      );
    } catch {
      continue;
    }
  }
  if (incoming.length > 0) {
    upsertRegressions(root, incoming);
  }
}

export class SessionManager {
  private readonly store: SessionStore;
  private readonly targets: TargetStore;
  private readonly catalog: ModelCatalog;
  private readonly orchestrator: FreshTargetProvisioner;
  private readonly riskPlanner: RiskPlanner;
  private readonly active = new Map<string, ActiveSession>();
  private readonly queued = new Map<string, SessionRecord>();
  private readonly queuedOrder: string[] = [];
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly freshContexts = new Map<string, FreshVerificationContext>();
  private readonly preparedPlans = new Map<string, PreparedPlan>();

  constructor(store: SessionStore, options: SessionManagerOptions = {}) {
    this.store = store;
    this.targets = options.targets ?? new TargetStore();
    this.catalog = options.catalog ?? new ModelCatalog();
    const runnerUrl = process.env["REPLAY_TARGET_RUNNER_URL"];
    const remote = typeof runnerUrl === "string" && runnerUrl.length > 0
      ? new RemoteFreshTargetOrchestrator({ endpoint: runnerUrl })
      : null;
    this.orchestrator = options.freshOrchestrator ?? remote ?? new FreshTargetOrchestrator();
    this.riskPlanner = options.riskPlanner ?? planRiskDirections;
  }

  subscribe(id: string, afterSeq: number, listener: EventListener): () => void {
    assert(id.length > 0, "subscribe needs a session id");
    assert(afterSeq >= 0, "subscribe cursor must be non-negative");
    assert(this.listeners.size <= MAX_ACTIVE_LIMIT * 10, "listener map must stay bounded");
    let set = this.listeners.get(id);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(id, set);
    }
    set.add(listener);
    for (const event of this.store.readEvents(id, afterSeq)) {
      listener(event);
    }
    return () => {
      const current = this.listeners.get(id);
      if (current === undefined) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(id);
      }
    };
  }

  private notify(id: string, event: SessionEvent): void {
    const set = this.listeners.get(id);
    if (set === undefined) {
      return;
    }
    for (const listener of [...set]) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
  }

  async health(): Promise<Record<string, unknown>> {
    const { snapshot, error } = await readBestEffortSnapshot(this.catalog);
    const selection = activeModelSelection(snapshot?.defaultModel ?? null);
    const base = selection.model === null ? null : selection.model.split("#")[0];
    const model = base === null
      ? null
      : snapshot?.models.find((item) => item.id === base) ?? null;
    const provider = model === null
      ? null
      : snapshot?.providers.find((item) => item.id === model.providerId) ?? null;
    const configured = model !== null && provider !== null && provider.configured;
    const modelError = model !== null && !configured
      ? `Model provider ${provider?.name ?? model.providerName} has no API key. Add it in Settings.`
      : null;
    return {
      ok: true,
      model: selection.model,
      modelConfigured: configured,
      error: modelError ?? error ?? snapshot?.error ?? null,
      activeSessions: this.active.size,
      maxActiveSessions: maxActiveSessions(),
      chromium: chromiumStatus(),
    };
  }

  private async planRiskFor(
    input: NormalizedStart,
    source: SourceContext | null,
    profile: VerificationProfile | null,
    regressions: readonly RegressionScenario[],
    storedVerification: NormalizedVerification | null,
    freshContext: FreshVerificationContext | null,
    arms: readonly DiscoveryArm[],
    model: string,
  ): Promise<RiskPlanResult | null> {
    if (!arms.includes("white-box") || source === null || source.changedFiles.length === 0) {
      return null;
    }
    if (profile !== null && profile.claims.length > 0) {
      return null;
    }
    if (regressions.length > 0) {
      return null;
    }
    const requested = input.requestedDirections;
    const blackCount = arms.includes("black-box") ? 1 : 0;
    const defaultCap = arms.length > 1 ? 3 : 4;
    const maxDirections = Math.min(
      MAX_RISK_DIRECTIONS,
      Math.max(1, requested === null ? defaultCap : requested - blackCount),
    );
    assert(maxDirections >= 1 && maxDirections <= MAX_RISK_DIRECTIONS, "risk direction cap");
    const startedAt = performance.now();
    try {
      const result = await this.riskPlanner({
        model,
        sessionId: newSessionId(),
        kind: input.verification.kind,
        revision: storedVerification?.revision ?? freshContext?.expectedRevision ?? null,
        base: storedVerification?.base ?? input.verification.base,
        targetName: input.targetName,
        targetDescription: input.targetDescription,
        targetUrl: input.targetUrl,
        source,
        profile,
        manifestGaps: freshContext?.manifest.gaps ?? [],
        maxDirections,
        maxSteps: input.maxSteps,
      });
      assert(result.version === 1, "risk plan result version must be one");
      assert(result.directions.length <= maxDirections, "risk result respects cap");
      return result;
    } catch (error) {
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      return {
        version: 1,
        arm: "white-box",
        model,
        kind: input.verification.kind,
        revision: storedVerification?.revision ?? freshContext?.expectedRevision ?? null,
        base: storedVerification?.base ?? input.verification.base,
        changedFiles: [...source.changedFiles],
        allowedFilesCount: 0,
        maxDirections,
        durationMs,
        promptChars: 0,
        rawText: null,
        directions: [],
        dropped: [],
        error: `risk planner failed: ${messageOf(error)}`,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null, estimated: false },
      };
    }
  }

  async plan(raw: Partial<StartSessionRequest>): Promise<{
    readonly plan: VerificationPlan;
    readonly source: SourceContext | null;
    readonly verification: NormalizedVerification | null;
    readonly targetRoot: string | null;
    readonly targetInstance: string | null;
    readonly planning: RiskPlanResult | null;
  }> {
    assert(raw !== null && typeof raw === "object", "plan request must be an object");
    const planRaw = raw.instruction === undefined || raw.instruction === null
      ? { ...raw, instruction: "Plan preview" }
      : raw;
    const input = normalizeInput(planRaw, this.targets);
    const freshContext = await resolveStartFreshContext(input);
    const source = await loadSourceContext(input.repoRoot);
    const profile = readProfileForStart(input.targetRoot);
    const invariantBinding = resolveBindingForStart(input);
    const regressions = input.targetRoot === null ? [] : loadRegressions(input.targetRoot);
    const arms = resolveArmsForInput(input, source);
    const storedVerification = normalizeVerificationRecord(
      input.verification,
      freshContext,
      arms,
    );
    let planning: RiskPlanResult | null = null;
    try {
      const resolved = await resolveRunModel(this.catalog, input.requestedModel);
      planning = await this.planRiskFor(
        input,
        source,
        profile,
        regressions,
        storedVerification,
        freshContext,
        arms,
        resolved.model,
      );
    } catch {
      planning = null;
    }
    const plan = buildStartPlanFor({
      input,
      storedVerification,
      freshContext,
      source,
      profile,
      regressions,
      activeCount: this.active.size + this.queued.size,
      arms,
      riskDirections: planning?.directions ?? [],
      invariantBinding,
    });
    assert(plan.directions.length >= 1, "plan preview needs at least one direction");
    assert(invariantBinding.hash.length === 64, "plan preview profile hash must be bounded");
    return {
      plan,
      source,
      verification: storedVerification,
      targetRoot: input.targetRoot,
      targetInstance: input.targetInstance,
      planning,
    };
  }

  list(): SessionRecord[] {
    const sessions = this.store.list();
    assert(sessions.length <= 100, "listed sessions must stay bounded");
    return sessions;
  }

  crossLensLinks(groupId: string): readonly import("../core/invariants/links.ts").CrossLensLink[] {
    assert(/^g-[a-z0-9-]+$/.test(groupId), "cross-lens group id must be valid");
    const links = buildCrossLensLinks(this.store.list(), groupId);
    assert(links.every((link) => link.groupId === groupId), "cross-lens links match group");
    return links;
  }

  detail(id: string): SessionDetail | null {
    assert(id.length > 0, "session detail needs an id");
    const session = this.store.read(id);
    if (session === null) {
      return null;
    }
    const events = this.store.readEvents(id);
    assert(events.every((event) => event.seq >= 0), "event sequences must be non-negative");
    return { session, events };
  }

  async start(raw: Partial<StartSessionRequest>): Promise<StartSessionsResponse> {
    assert(raw !== null && typeof raw === "object", "session request must be an object");
    assert(this.active.size <= maxActiveSessions(), "active session count must stay bounded");
    const input = normalizeInput(raw, this.targets);
    assertChromiumForEngine(input.verification.browserEngine);
    const resolved = await resolveRunModel(this.catalog, input.requestedModel);
    const freshContext = await resolveStartFreshContext(input);
    const source = await loadSourceContext(input.repoRoot);
    const profile = readProfileForStart(input.targetRoot);
    const invariantBinding = resolveBindingForStart(input);
    const regressions = input.targetRoot === null ? [] : loadRegressions(input.targetRoot);
    const arms = resolveArmsForInput(input, source);
    const storedVerification = normalizeVerificationRecord(
      input.verification,
      freshContext,
      arms,
    );
    const planning = await this.planRiskFor(
      input,
      source,
      profile,
      regressions,
      storedVerification,
      freshContext,
      arms,
      resolved.model,
    );
    const plan = buildStartPlanFor({
      input,
      storedVerification,
      freshContext,
      source,
      profile,
      regressions,
      activeCount: this.active.size + this.queued.size,
      arms,
      riskDirections: planning?.directions ?? [],
      invariantBinding,
    });
    const pending = this.active.size + this.queued.size + plan.directions.length;
    if (pending > MAX_PENDING_SESSIONS) {
      throw new SessionInputError(
        `too many pending sessions (limit ${MAX_PENDING_SESSIONS}); wait for sessions to finish`,
      );
    }
    const groupId = plan.directions.length > 1
      ? newSessionId().replace(/^s-/, "g-")
      : null;
    const startedAt = Date.now();
    const sessions = createQueuedRecords(
      input,
      plan,
      storedVerification,
      source,
      resolved.model,
      groupId,
      startedAt,
      invariantBinding,
    );
    this.enqueueRecords(sessions, plan, planning, freshContext);
    this.drainQueue();
    assert(sessions.length === plan.directions.length, "created sessions match plan");
    assert(sessions.length <= MAX_DIRECTIONS, "created sessions must stay bounded");
    return { sessions, groupId };
  }

  private enqueueRecords(
    sessions: readonly SessionRecord[],
    plan: VerificationPlan,
    planning: RiskPlanResult | null,
    freshContext: FreshVerificationContext | null,
  ): void {
    assert(sessions.length <= MAX_DIRECTIONS, "queued records must stay bounded");
    for (const record of sessions) {
      const direction = selectDirection(plan, record);
      this.store.create(record);
      if (freshContext !== null) {
        this.freshContexts.set(record.id, freshContext);
      }
      this.preparedPlans.set(record.id, { plan, direction, planning });
      this.queued.set(record.id, record);
      this.queuedOrder.push(record.id);
    }
    assert(this.queuedOrder.length <= MAX_PENDING_SESSIONS, "queued order must be bounded");
  }

  private drainQueue(): void {
    const limit = maxActiveSessions();
    while (this.active.size < limit && this.queuedOrder.length > 0) {
      const id = this.queuedOrder.shift();
      assert(id !== undefined, "queued session id must exist");
      const record = this.queued.get(id);
      this.queued.delete(id);
      if (record === undefined || this.active.has(id)) {
        continue;
      }
      assert(record.id === id, "queued record id must match queue id");
      assert(!this.active.has(id), "session cannot be active and queued");
      const controller = new AbortController();
      this.active.set(id, {
        controller,
        gate: new PauseGate(),
        browser: null,
        takeoverSeq: 0,
      });
      void this.run(id, record, controller);
    }
    assert(this.active.size <= limit, "active sessions must stay bounded after drain");
    assert(this.queued.size <= MAX_PENDING_SESSIONS, "queued sessions must stay bounded");
  }

  stop(id: string): boolean {
    assert(id.length > 0, "stop needs a session id");
    const active = this.active.get(id);
    if (active !== undefined) {
      active.controller.abort();
      return true;
    }
    const queued = this.queued.get(id);
    if (queued === undefined) {
      return false;
    }
    this.queued.delete(id);
    const index = this.queuedOrder.indexOf(id);
    if (index >= 0) {
      this.queuedOrder.splice(index, 1);
    }
    this.preparedPlans.delete(id);
    this.freshContexts.delete(id);
    const finishedAt = Date.now();
    const record: SessionRecord = {
      ...queued,
      status: "stopped",
      verdict: "unknown",
      error: "Stopped by user",
      finishedAt,
      durationMs: Math.max(0, finishedAt - queued.startedAt),
    };
    this.store.writeMeta(record);
    this.emitSystemEvent(id, "session.status", {
      status: "stopped",
      verdict: "unknown",
      durationMs: record.durationMs,
      error: record.error,
    });
    this.emitSystemEvent(id, "session.done", {
      status: "stopped",
      verdict: "unknown",
      durationMs: record.durationMs,
      error: record.error,
    });
    assert(!this.queued.has(id), "stopped queued session must leave queue");
    return true;
  }

  private emitSystemEvent(id: string, type: string, data: Record<string, unknown>): void {
    assert(id.length > 0, "system event needs a session id");
    assert(type.length > 0, "system event needs a type");
    try {
      const events = this.store.readEvents(id);
      const seq = (events[events.length - 1]?.seq ?? -1) + 1;
      const event: SessionEvent = { seq, ts: Date.now(), type, data };
      this.store.appendEvent(id, event);
      this.notify(id, event);
    } catch {
      return;
    }
  }

  pause(id: string): boolean {
    assert(id.length > 0, "pause needs a session id");
    const active = this.active.get(id);
    if (active === undefined) {
      return false;
    }
    if (active.gate.pause()) {
      this.emitSystemEvent(id, "human.pause", { paused: true });
    }
    return active.gate.paused;
  }

  async takeover(id: string, raw: unknown): Promise<TakeoverResult> {
    assert(id.length > 0, "takeover needs a session id");
    const active = this.active.get(id);
    if (active === undefined) {
      throw new TakeoverStateError("session is not running");
    }
    if (!active.gate.paused) {
      throw new TakeoverStateError("session must be paused before takeover");
    }
    if (active.browser === null) {
      throw new TakeoverStateError("browser is not ready");
    }
    const request = parseTakeoverRequest(raw);
    if (active.takeoverSeq >= MAX_TAKEOVER_ACTIONS) {
      throw new TakeoverStateError("takeover action limit reached");
    }
    active.takeoverSeq += 1;
    const seq = TAKEOVER_STEP_BASE + active.takeoverSeq;
    let observation: BrowserObservation;
    try {
      observation = await active.browser.execute(request.action, request.args, seq);
    } catch (error) {
      if (error instanceof BrowserBusyError) {
        throw new TakeoverStateError(error.message);
      }
      if (error instanceof TakeoverInputError || error instanceof TakeoverStateError) {
        throw error;
      }
      throw new TakeoverStateError(messageOf(error));
    }
    const data = {
      seq,
      action: request.action,
      args: request.args,
      ok: observation.ok,
      summary: observation.summary,
      error: observation.error,
      screenshot: observation.screenshot,
    };
    this.emitSystemEvent(id, "human.action", data);
    assert(seq > TAKEOVER_STEP_BASE && seq <= TAKEOVER_STEP_BASE + MAX_TAKEOVER_ACTIONS, "seq");
    return {
      ok: observation.ok,
      action: request.action,
      seq,
      summary: observation.summary,
      error: observation.error,
      screenshot: observation.screenshot,
      snapshot: observation.snapshot,
    };
  }

  resume(id: string): boolean {
    assert(id.length > 0, "resume needs a session id");
    const active = this.active.get(id);
    if (active === undefined) {
      return false;
    }
    if (active.gate.resume()) {
      this.emitSystemEvent(id, "human.resume", { paused: false });
    }
    return active.gate.paused;
  }

  close(): void {
    assert(this.active.size <= maxActiveSessions(), "active sessions must be bounded");
    for (const active of this.active.values()) {
      active.controller.abort();
    }
  }

  async recover(): Promise<number> {
    const sessions = this.store.list().filter(
      (session) =>
        session.finishedAt === null &&
        (session.status === "queued" || session.status === "running"),
    );
    const recovered: string[] = [];
    for (const session of sessions.slice(0, MAX_SESSIONS_RECOVERED)) {
      if (this.active.has(session.id) || this.queued.has(session.id)) {
        continue;
      }
      if (recovered.length >= MAX_PENDING_SESSIONS) {
        break;
      }
      const record: SessionRecord = { ...session, status: "queued" };
      this.store.writeMeta(record);
      this.queued.set(record.id, record);
      this.queuedOrder.push(record.id);
      recovered.push(record.id);
    }
    this.drainQueue();
    assert(recovered.length <= MAX_SESSIONS_RECOVERED, "recovered sessions must stay bounded");
    assert(recovered.every((id) => this.queued.has(id) || this.active.has(id)), "recovered");
    return recovered.length;
  }

  private async launchBrowser(
    id: string,
    record: SessionRecord,
    emit: (type: string, data: Record<string, unknown>) => void,
    profile: VerificationProfile | null,
    targetUrl: string,
    symbolExtractors: Readonly<Record<
      string,
      import("../core/invariants/profile.ts").SymbolExtractor
    >>,
    invariantProfile: InvariantProfile,
  ): Promise<{ readonly browser: SerializedBrowser; readonly snapshot: BrowserSnapshot }> {
    assert(record.targetUrl.length > 0, "browser target URL must be set");
    assert(id.length > 0, "browser session id must be set");
    assert(targetUrl.length > 0, "browser launch URL must be set");
    const driver = new BrowserDriver({
      targetUrl,
      sessionId: id,
      artifactsDir: this.store.artifactsDir(id),
      recording: record.recording ?? "full",
      engine: record.verification?.driverConfig.browser.engine ?? "chromium",
      faults: faultRulesFor(
        profile,
        record.verification?.driverConfig.faults.plan ?? null,
      ),
      symbolExtractors,
      actionWaitMs: invariantProfile.tolerances.debounceMs,
      eventualConsistencyMs: invariantProfile.tolerances.eventualConsistencyMs,
      isIgnoredRoute: (route) => isIgnoredRoute(invariantProfile, route),
      signal: this.active.get(id)?.controller.signal,
      onLog: (entry: BrowserLogEntry) => emit("log", { channel: entry.channel, ...entry.data }),
    });
    const browser = new SerializedBrowser(driver);
    const active = this.active.get(id);
    if (active !== undefined) {
      active.browser = browser;
    }
    emit("driver", { kind: "browser", descriptor: browser.descriptor });
    let snapshot: BrowserSnapshot;
    try {
      snapshot = await browser.launch();
    } catch (error) {
      if (active !== undefined) active.browser = null;
      await browser.cancel?.().catch(() => undefined);
      throw error;
    }
    assert(snapshot.url.length > 0, "initial snapshot must include URL");
    emit("initial_state", {
      url: snapshot.url,
      title: snapshot.title,
      screenshot: "steps/0000.png",
      snapshot,
    });
    return { browser, snapshot };
  }

  private async launchShell(
    id: string,
    record: SessionRecord,
    profile: VerificationProfile | null,
    emit: (type: string, data: Record<string, unknown>) => void,
  ): Promise<{ readonly driver: ShellCapability; readonly services: readonly string[] } | null> {
    assert(id.length > 0, "shell session id must be set");
    assert(record.targetRoot === null || record.targetRoot.length > 0, "target root must be valid");
    if (record.targetRoot === null || record.targetInstance === null) {
      return null;
    }
    const shellPreference = record.verification?.driverConfig.shell.enabled ?? null;
    if (shellPreference === false) {
      return null;
    }
    if (profile === null || !profile.shell.enabled) {
      if (shellPreference === true) {
        throw new Error("Shell was requested but the target profile does not enable shell");
      }
      return null;
    }
    const backend = record.verification?.driverConfig.shell.driver ?? "target-exec";
    let driver: ShellCapability;
    if (backend === "remote-http") {
      const endpoint = process.env["REPLAY_REMOTE_RUNNER_URL"];
      if (typeof endpoint !== "string" || endpoint.length === 0) {
        throw new Error("remote shell driver requires REPLAY_REMOTE_RUNNER_URL");
      }
      driver = new RemoteShellDriver({
        profile,
        endpoint,
        artifactsDir: this.store.artifactsDir(id),
      });
    } else {
      const paths = targetPaths(record.targetRoot);
      const manifest = readManifest(paths);
      driver = new TargetShellDriver({
        paths,
        manifest,
        instanceName: record.targetInstance,
        profile,
        artifactsDir: this.store.artifactsDir(id),
      });
    }
    driver.start();
    emit("driver", { kind: "shell", descriptor: driver.descriptor });
    assert(driver.lifecycleState() === "active", "shell driver must be active after start");
    return { driver, services: profile.shell.allowedServices };
  }

  private async closeBrowser(browser: SerializedBrowser | null): Promise<{
    readonly artifacts: SessionRecord["artifacts"];
    readonly error: string | null;
  }> {
    assert(browser === null || browser.blockedCount() >= 0, "browser counters must be valid");
    if (browser === null) {
      return { artifacts: { video: null, trace: null, telemetry: null }, error: null };
    }
    try {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("browser close timed out")), 10_000);
      });
      const saved = await Promise.race([browser.close(), timeout]);
      if (timer !== null) clearTimeout(timer);
      return {
        artifacts: { video: saved.video, trace: saved.trace, telemetry: null },
        error: null,
      };
    } catch (caught) {
      try {
        await browser.cancel?.();
      } catch {
        void caught;
      }
      return {
        artifacts: { video: null, trace: null, telemetry: null },
        error: messageOf(caught),
      };
    }
  }

  private async releaseFreshTarget(
    lease: FreshTargetLease | null,
    state: RunState,
  ): Promise<void> {
    if (lease === null) {
      return;
    }
    assert(state.stepCount >= 0, "lease release needs valid run state");
    try {
      await lease.release();
    } catch (error) {
      const message = `fresh target cleanup failed: ${messageOf(error)}`;
      state.error = state.error ?? message;
    }
  }

  private async finalizeRun(
    id: string,
    queued: SessionRecord,
    emit: (type: string, data: Record<string, unknown>) => void,
    state: RunState,
    browser: SerializedBrowser | null,
    shell: ShellCapability | null,
    lease: FreshTargetLease | null,
    proxy: FaultProxyServer | null,
  ): Promise<void> {
    assert(id.length > 0, "finalize needs a session id");
    assert(state.stepCount >= 0, "final step count must be non-negative");
    if (shell !== null) {
      try {
        await shell.close();
      } catch {
        state.error = state.error ?? "shell driver close failed";
      }
    }
    const closed = await this.closeBrowser(browser);
    state.error = state.error ?? closed.error;
    state.artifacts = { ...state.artifacts, ...closed.artifacts };
    if (proxy !== null) {
      try {
        await proxy.close();
      } catch {
        state.error = state.error ?? "fault proxy close failed";
      }
    }
    try {
      const telemetry = await collectTelemetry(this.store, id, queued);
      if (telemetry !== null) {
        state.artifacts = { ...state.artifacts, telemetry };
      }
    } catch {
      state.artifacts = { ...state.artifacts };
    }
    await this.releaseFreshTarget(lease, state);
    const finalizeExplorerKey = targetKeyFor(queued);
    if (finalizeExplorerKey !== null) unregisterExplorerAttachment(finalizeExplorerKey, id);
    this.freshContexts.delete(id);
    this.preparedPlans.delete(id);
    const finishedAt = Date.now();
    const durationMs = Math.max(0, finishedAt - queued.startedAt);
    assert(durationMs >= 0, "session duration must be non-negative");
    const record: SessionRecord = {
      ...queued,
      status: state.status,
      verdict: state.verdict,
      summary: state.summary,
      findings: state.findings,
      unverifiedFindings: state.unverifiedFindings,
      referee: state.referee,
      error: state.error,
      failureKind: state.failureKind,
      completionReason: state.completionReason,
      candidateReport: state.candidateReport,
      finishedAt,
      durationMs,
      stepCount: state.stepCount,
      artifacts: state.artifacts,
      usage: state.usage,
    };
    try {
      this.store.writeMeta(record);
    } catch (caught) {
      state.error = state.error ?? messageOf(caught);
    }
    this.active.delete(id);
    assert(!this.active.has(id), "active session must be cleared on finalize");
    emit("artifacts", { ...state.artifacts });
    emit("session.status", {
      status: state.status,
      verdict: state.verdict,
      durationMs,
      error: state.error,
    });
    emit("session.done", {
      status: state.status,
      verdict: state.verdict,
      durationMs,
      error: state.error,
    });
    this.drainQueue();
  }

  private createEmitter(
    id: string,
    state: RunState,
    startSeq: number,
  ): (type: string, data: Record<string, unknown>) => void {
    assert(id.length > 0, "emitter needs a session id");
    assert(startSeq >= 0, "event start sequence must be non-negative");
    let seq = startSeq;
    return (type: string, data: Record<string, unknown>): void => {
      assert(seq >= 0, "event sequence must be non-negative");
      const event: SessionEvent = { seq: seq++, ts: Date.now(), type, data };
      if (type === "step" && typeof data["seq"] === "number") {
        state.stepCount = Math.max(state.stepCount, data["seq"]);
      }
      try {
        this.store.appendEvent(id, event);
      } catch {
        return;
      }
      this.notify(id, event);
    };
  }

  private forwardAgentEvent(
    id: string,
    queued: SessionRecord,
    state: RunState,
    emit: (type: string, data: Record<string, unknown>) => void,
    type: string,
    data: Record<string, unknown>,
  ): void {
    if (type === "usage") {
      state.usage = parseUsageEvent(data);
    }
    emit(type, data);
    if (type !== "usage") {
      return;
    }
    try {
      this.store.writeMeta({
        ...queued,
        status: "running",
        startedAt: queued.startedAt,
        usage: state.usage,
        stepCount: state.stepCount,
      });
    } catch {
      return;
    }
  }

  private async provisionFreshLease(
    id: string,
    record: SessionRecord,
    emit: (type: string, data: Record<string, unknown>) => void,
    signal: AbortSignal,
  ): Promise<{ readonly record: SessionRecord; readonly lease: FreshTargetLease }> {
    assert(record.verification?.freshTargets === true, "provision needs fresh verification");
    assert(record.targetRoot !== null, "fresh verification needs a target root");
    let context = this.freshContexts.get(id);
    if (context === undefined) {
      const revision = record.verification.revision;
      context = await resolveFreshVerificationContext(
        record.targetRoot,
        revision,
        record.verification.mode,
      );
      this.freshContexts.set(id, context);
    }
    const lease = await this.orchestrator.provision(id, context, signal);
    try {
      const updated: SessionRecord = {
        ...record,
        targetUrl: lease.binding.entryUrl,
        targetInstance: lease.binding.instance,
        targetBinding: lease.binding,
      };
      this.store.writeMeta({ ...updated, status: "running", startedAt: record.startedAt });
      emit("target.binding", { ...lease.binding });
      assert(updated.targetInstance === lease.binding.instance, "fresh instance id must bind");
      return { record: updated, lease };
    } catch (error) {
      try {
        await lease.release();
      } catch (releaseError) {
        void releaseError;
      }
      throw error;
    }
  }

  private async run(
    id: string,
    queued: SessionRecord,
    controller: AbortController,
  ): Promise<void> {
    let browser: SerializedBrowser | null = null;
    let shell: ShellCapability | null = null;
    let lease: FreshTargetLease | null = null;
    let proxy: FaultProxyServer | null = null;
    let record = queued;
    const state: RunState = {
      status: "completed",
      verdict: "unknown",
      summary: null,
      findings: [],
      unverifiedFindings: [],
      referee: null,
      error: null,
      failureKind: null,
      stepCount: 0,
      artifacts: {
        video: null,
        trace: null,
        telemetry: null,
        scenario: null,
        plan: null,
        report: null,
        states: null,
        coverage: null,
        playwrightExport: null,
        pytestExport: null,
      },
      usage: emptyUsage(),
      deadlineReached: false,
      tokenBudgetExhausted: false,
      schedule: null,
      timeLedger: null,
      measuredVerifyReserveMs: 0,
      completionReason: null,
      candidateReport: null,
      explorationOverrunMs: 0,
      effectiveExploreDeadlineAtMs: null,
      effectiveVerifyReserveMs: null,
      reserveReanchorCount: 0,
    };
    const existing = this.store.readEvents(id);
    const lastSeq = existing[existing.length - 1]?.seq ?? -1;
    const emit = this.createEmitter(id, state, lastSeq + 1);
    const agentEvent = (type: string, data: Record<string, unknown>): void => {
      if (type === "time_reserve_updated") {
        const deadline = data["exploreDeadlineAtMs"];
        const reserve = data["verifyReserveMs"];
        if (typeof deadline === "number" && Number.isFinite(deadline)) {
          state.effectiveExploreDeadlineAtMs = deadline;
        }
        if (typeof reserve === "number" && Number.isFinite(reserve)) {
          state.effectiveVerifyReserveMs = reserve;
        }
        state.reserveReanchorCount += 1;
      }
      this.forwardAgentEvent(id, record, state, emit, type, data);
    };
    try {
      this.store.writeMeta({ ...record, status: "running", startedAt: record.startedAt });
      emit("session.status", { status: "running" });
      if (controller.signal.aborted) {
        throw new SessionStoppedError();
      }
      if (record.verification?.freshTargets === true) {
        const provisioned = await this.provisionFreshLease(
          id,
          record,
          emit,
          controller.signal,
        );
        record = provisioned.record;
        lease = provisioned.lease;
        if (controller.signal.aborted) {
          throw new SessionStoppedError();
        }
      }
      const profile = record.targetRoot === null
        ? null
        : readVerificationProfile(record.targetRoot);
      if (profile?.reset.strategy === "snapshot") {
        if (record.targetRoot === null || record.targetInstance === null) {
          throw new Error("snapshot reset requires an attached target instance");
        }
        const paths = targetPaths(record.targetRoot);
        const manifest = readManifest(paths);
        const snapshot = await prepareTargetSnapshot(paths, manifest, record.targetInstance);
        emit("reset.prepared", {
          strategy: "snapshot",
          instance: record.targetInstance,
          imageId: snapshot.imageId,
        });
      }
      let browserTargetUrl = record.targetUrl;
      if (profile !== null && profile.proxyFaults.length > 0) {
        proxy = new FaultProxyServer({
          targetUrl: record.targetUrl,
          rules: profile.proxyFaults,
          onLog: (entry) => emit("log", { channel: "proxy_fault", ...entry }),
        });
        browserTargetUrl = await proxy.start();
        emit("proxy", {
          entryUrl: browserTargetUrl,
          rules: profile.proxyFaults.length,
        });
      }
      const invariantBinding = profileBindingFromRecord(record, record.targetRoot);
      const symbolExtractors = profileExtractors(invariantBinding.config);
      const explorerKey = targetKeyFor(record);
      if (explorerKey !== null) registerExplorerAttachment(explorerKey, id);
      const launched = await this.launchBrowser(
        id,
        record,
        emit,
        profile,
        browserTargetUrl,
        symbolExtractors,
        invariantBinding.config,
      );
      browser = launched.browser;
      if (controller.signal.aborted) {
        throw new SessionStoppedError();
      }
      const freshCtx = this.freshContexts.get(id);
      const regressions = record.targetRoot === null
        ? []
        : loadRegressions(record.targetRoot);
      const prepared = this.preparedPlans.get(id);
      this.preparedPlans.delete(id);
      const plan = prepared?.plan ?? buildPlanForRun(record, profile, freshCtx);
      const direction = prepared?.direction ?? selectDirection(plan, record);
      const planning = direction.arm === "white-box" ? (prepared?.planning ?? null) : null;
      const selectedRegressions = regressions.filter((scenario) =>
        plan.selectedRegressionIds.includes(scenario.id) &&
        direction.regressionIds.includes(scenario.id)
      );
      const sessionPlan = planForArm(plan, direction.arm);
      const planArtifact = writeVerificationPlan(this.store.artifactsDir(id), sessionPlan);
      state.artifacts = { ...state.artifacts, plan: planArtifact };
      const directionsArtifact = writeDirectionsArtifact(
        this.store.artifactsDir(id),
        sessionPlan,
        direction,
        planning,
      );
      state.artifacts = { ...state.artifacts, directions: directionsArtifact };
      emit("plan", { plan: sessionPlan });
      emit("directions", {
        directionId: direction.id,
        arm: direction.arm,
        source: direction.source,
        riskHypotheses: direction.riskHypotheses.length,
        plannerError: planning?.error ?? null,
      });
      const launchedShell = await this.launchShell(id, record, profile, emit);
      shell = launchedShell?.driver ?? null;
      const invariantContext = buildSessionInvariants({
        record,
        binding: invariantBinding,
        snapshot: launched.snapshot,
        shellAvailable: shell !== null,
        arm: direction.arm,
      });
      writeInvariantArtifacts(
        this.store.artifactsDir(id),
        record,
        invariantContext,
        direction.arm,
        invariantContext.invariants,
      );
      state.artifacts = {
        ...state.artifacts,
        model: "model.json",
        invariants: "invariants.json",
      };
      emit("invariant_model", {
        profileId: invariantBinding.id,
        profileRevision: invariantBinding.revision,
        profileHash: invariantBinding.hash,
        arm: direction.arm,
        invariants: invariantContext.invariants.length,
        rejected: invariantContext.rejected.length,
        skipped: invariantContext.skipped.length,
        probes: invariantContext.probes.length,
      });
      const discoveryEnabled = discoveryRedesignEnabled() &&
        (profile === null || profile.claims.length === 0);
      const executionStartedAt = Date.now();
      let savedCheckpoint: AgentCheckpoint | null = null;
      try {
        savedCheckpoint = parseAgentCheckpoint(this.store.readAgentState(id));
      } catch {
        savedCheckpoint = null;
      }
      const timeBudgetMs = record.timeBudgetMs ??
        savedCheckpoint?.timeBudgetMs ?? DEFAULT_SESSION_TIME_BUDGET_MS;
      let schedule: SessionSchedule;
      let durationStart = executionStartedAt;
      if (savedCheckpoint?.deadlineAtMs !== null && savedCheckpoint?.deadlineAtMs !== undefined) {
        const pauseClock = process.env["REPLAY_PAUSE_SESSION_CLOCK"] === "1";
        if (pauseClock) {
          schedule = buildSessionSchedule({
            startedAtMs: executionStartedAt,
            totalMs: Math.max(
              MIN_SESSION_TIME_BUDGET_MS,
              Math.min(timeBudgetMs, savedCheckpoint.remainingMs ?? timeBudgetMs),
            ),
            pendingCandidates: 0,
            measuredAttemptCostMs: verificationAttemptCostMs(record),
          });
        } else {
          const remaining = savedCheckpoint.deadlineAtMs - executionStartedAt;
          const startedAt = remaining <= 0
            ? executionStartedAt - timeBudgetMs
            : executionStartedAt - (timeBudgetMs - remaining);
          schedule = buildSessionSchedule({
            startedAtMs: startedAt,
            totalMs: timeBudgetMs,
            pendingCandidates: 0,
            measuredAttemptCostMs: verificationAttemptCostMs(record),
          });
          durationStart = record.startedAt;
        }
      } else {
        schedule = buildSessionSchedule({
          startedAtMs: executionStartedAt,
          totalMs: timeBudgetMs,
          pendingCandidates: 0,
          measuredAttemptCostMs: verificationAttemptCostMs(record),
        });
      }
      state.schedule = schedule;
      state.effectiveExploreDeadlineAtMs = schedule.exploreDeadlineAtMs;
      state.effectiveVerifyReserveMs = schedule.verifyReserveMs;
      state.timeLedger = new SessionTimeLedger(schedule);
      record = {
        ...record,
        startedAt: durationStart,
        timeBudgetMs,
        deadlineAtMs: schedule.internalDeadlineAtMs,
      };
      this.store.writeMeta({ ...record, status: "running" });
      emit("time_budget", {
        timeBudgetMs,
        finalizeMs: schedule.finalizeMs,
        verifyReserveMs: schedule.verifyReserveMs,
        exploreMs: schedule.exploreMs,
        deadlineAtMs: schedule.deadlineAtMs,
        exploreDeadlineAtMs: schedule.exploreDeadlineAtMs,
        internalDeadlineAtMs: schedule.internalDeadlineAtMs,
        externalDeadlineAtMs: schedule.externalDeadlineAtMs,
      });
      const result = await runAgent({
        sessionId: id,
        instruction: record.instruction,
        targetUrl: browserTargetUrl,
        targetName: record.targetName ?? null,
        targetDescription: record.targetDescription ?? null,
        source: record.source ?? null,
        maxSteps: record.maxSteps,
        timeBudgetMs,
        maxTokens: record.maxTokens,
        maxCostUsd: record.maxCostUsd,
        verificationAttemptCostMs: verificationAttemptCostMs(record),
        schedule,
        requiredClaims: direction.claimIds,
        regressionCount: selectedRegressions.length,
        model: record.model,
        signal: controller.signal,
        browser,
        shell,
        shellServices: launchedShell?.services ?? [],
        control: this.active.get(id)?.gate ?? null,
        initialSnapshot: launched.snapshot,
        discoveryEnabled,
        arm: direction.arm,
        invariantProfile: invariantBinding.config,
        invariantProfileHash: invariantBinding.hash,
        targetModel: invariantContext.model,
        targetInvariants: invariantContext.invariants,
        targetProbes: invariantContext.probes,
        direction,
        state: {
          load: () => this.store.readAgentState(id),
          save: (checkpoint: AgentCheckpoint) => {
            this.store.writeAgentState(id, checkpoint);
            this.store.writeLedger(id, checkpoint.ledger.events);
          },
        },
        onEvent: agentEvent,
      });
      state.deadlineReached = result.deadlineReached;
      state.tokenBudgetExhausted = result.tokenBudgetExhausted;
      const explorationEndedAt = Date.now();
      const measuredSchedule = buildSessionSchedule({
        startedAtMs: schedule.startedAtMs,
        totalMs: timeBudgetMs,
        pendingCandidates: result.candidates.length,
        measuredAttemptCostMs: verificationAttemptCostMs(record),
      });
      state.timeLedger = new SessionTimeLedger(measuredSchedule);
      state.measuredVerifyReserveMs = computeVerifyReserveMs(
        timeBudgetMs, result.candidates.length, verificationAttemptCostMs(record),
      );
      const finalInvariantContext: SessionInvariantContext = {
        ...invariantContext,
        model: modelWithStateGraph(invariantContext.model, result.stateGraph),
      };
      const runtimeFeedback = applyRuntimeInvariants({
        model: finalInvariantContext.model,
        arm: direction.arm,
        binding: invariantBinding,
        invariants: invariantContext.invariants,
        evaluations: result.invariantEvaluations,
        observations: result.observations,
      });
      emit("invariant_runtime", {
        evaluations: result.invariantEvaluations.length,
        observations: result.observations.length,
        applied: runtimeFeedback.appliedEvaluations,
        traceInvariants: runtimeFeedback.addedTrace,
      });
      const statesText = `${JSON.stringify(result.stateGraph, null, 2)}\n`;
      assert(statesText.length <= MAX_REPORT_ARTIFACT_CHARS, "states artifact must stay bounded");
      writeFileSync(join(this.store.artifactsDir(id), "states.json"), statesText);
      state.artifacts = { ...state.artifacts, states: "states.json" };
      const discoveryArtifact = writeDiscoveryArtifacts(this.store.artifactsDir(id), result);
      if (discoveryArtifact !== null) {
        state.artifacts = { ...state.artifacts, discovery: discoveryArtifact };
      }
      emit("state_graph", {
        nodes: result.stateGraph.nodes.length,
        edges: result.stateGraph.edges.length,
        frontier: result.stateGraph.frontier.length,
        overflow: result.stateGraph.overflow,
      });
      const detectors = browser.detectors();
      const closedBrowser = await this.closeBrowser(browser);
      const browserClosed = closedBrowser.error === null;
      state.artifacts = { ...state.artifacts, ...closedBrowser.artifacts };
      if (!browserClosed) {
        state.error = state.error ??
          `browser close before verification failed: ${closedBrowser.error}`;
        state.failureKind = "browser_failure";
        state.status = "failed";
      } else {
        browser = null;
      }
      if (shell !== null) {
        try {
          await shell.close();
          shell = null;
        } catch {
          state.error = state.error ?? "shell close before verification failed";
          state.failureKind = state.failureKind ?? "agent_error";
        }
      }
      const target = record.targetRoot !== null && record.targetInstance !== null
        ? { root: record.targetRoot, instance: record.targetInstance }
        : null;
      if (target !== null && browserClosed && explorerKey !== null) {
        unregisterExplorerAttachment(explorerKey, id);
      }
      const verifyDeadline = state.schedule === null
        ? createDeadlineView({ nowMs: () => Date.now() }, Date.now() + 300_000)
        : createDeadlineView({ nowMs: () => Date.now() }, state.schedule.internalDeadlineAtMs);
      let verifyLease: VerificationTargetLease | null = null;
      let verificationExplorerAttached = !browserClosed;
      if (target !== null && browserClosed) {
        const provider = new SequentialVerificationTargetProvider(
          readManifest(targetPaths(target.root)),
          target.instance,
          async () => undefined,
          `${target.root}:${target.instance}`,
        );
        try {
          verifyLease = await provider.acquireLease("referee-candidates", {
            explorerAttached: false,
            signal: controller.signal,
          });
        } catch (error) {
          verificationExplorerAttached = true;
          emit("verification.lease_blocked", {
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const verified = (record.verification?.kind !== undefined &&
        record.verification.kind !== "explore") ||
        (profile !== null && profile.claims.length > 0);
      const usesModeProbe = profile?.claims.some(
        (claim) => claim.oracle.kind === "mode_parity",
      ) === true;
      let modeProbe: TargetModeProbe | null = null;
      if (usesModeProbe && record.targetRoot !== null && record.targetInstance !== null) {
        const paths = targetPaths(record.targetRoot);
        const manifest = readManifest(paths);
        modeProbe = new TargetModeProbe(paths, manifest, record.targetInstance);
      }
      const usesBaseProbe = profile?.claims.some(
        (claim) => claim.oracle.kind === "differential_json",
      ) === true;
      let baseProbe: BaseTargetProbe | null = null;
      if (
        usesBaseProbe &&
        record.targetRoot !== null &&
        record.verification?.base !== null &&
        record.verification?.base !== undefined
      ) {
        baseProbe = new BaseTargetProbe({
          root: record.targetRoot,
          baseRef: record.verification.base,
          modeId: record.targetBinding?.mode ?? record.verification.mode ?? null,
        });
        const provisioned = await baseProbe.provision();
        if (!provisioned) {
          emit("base_probe.failed", { error: baseProbe.error });
        }
      }
      let referee: Awaited<ReturnType<typeof runReferee>>;
      const refereeStartedAt = Date.now();
      const baseProbeForRun = baseProbe;
      try {
        referee = await runReferee({
          sessionId: id,
          artifactsDir: this.store.artifactsDir(id),
          mode: verified ? "verified" : "ad-hoc",
          target,
          profile,
          scenario: result.scenario,
          scenarioOverflow: result.scenarioOverflow,
          candidates: result.candidates,
          invariants: runtimeFeedback.invariants,
          arm: direction.arm,
          symbolExtractors,
          invariantProfile: {
            id: invariantBinding.id,
            revision: invariantBinding.revision,
            hash: invariantBinding.hash,
          },
          invariantProfileConfig: invariantBinding.config,
          legacyFindings: result.findings,
          detectors,
          budgetExhausted: result.budgetExhausted,
          claimIds: direction.claimIds,
          regressionScenarios: selectedRegressions,
          probeMode: modeProbe === null
            ? undefined
            : (mode, path) => modeProbe.fetchMode(mode, path),
          probeBase: baseProbeForRun === null
            ? undefined
            : (path) => baseProbeForRun.fetchBase(path),
          shellBackend: record.verification?.driverConfig.shell.driver ?? "target-exec",
          faultPlan: record.verification?.driverConfig.faults.plan ?? null,
          proxyUrl: proxy?.entryUrl ?? null,
          deadline: verifyDeadline,
          ledger: result.ledger,
          explorerAttached: verificationExplorerAttached,
          targetLease: verifyLease,
          attemptCapMs: 90_000,
          shrink: invariantBinding.config.explorationPolicy.shrink,
          reproductionRetries: invariantBinding.config.explorationPolicy.retry,
          signal: controller.signal,
        });
      } finally {
        if (verifyLease !== null) {
          await verifyLease.release();
        }
        if (modeProbe !== null) {
          await modeProbe.close();
        }
        if (baseProbe !== null) {
          await baseProbe.close();
        }
      }
      if (controller.signal.aborted) throw new SessionStoppedError();
      state.verdict = referee.verdict;
      state.summary = result.summary;
      const reviewed = applyReviewPolicy({
        findings: referee.findings,
        candidates: result.candidates,
        invariants: runtimeFeedback.invariants,
        profile: invariantBinding.config,
        nowMs: Date.now(),
      });
      state.findings = reviewed.findings;
      state.unverifiedFindings = referee.unverifiedFindings;
      state.referee = referee.report;
      if (referee.report.deadlineReached) state.deadlineReached = true;
      this.store.writeLedger(id, referee.ledger.events);
      const costFile = verificationCostFile(record);
      if (costFile !== null && result.candidates.length > 0) {
        const averageAttemptMs = Math.min(
          120_000,
          Math.max(1_000, Math.round((Date.now() - refereeStartedAt) / result.candidates.length)),
        );
        try {
          writeFileSync(costFile, `${JSON.stringify({
            version: 1,
            averageAttemptMs,
            measuredAtMs: Date.now(),
          }, null, 2)}\n`);
        } catch {
          void costFile;
        }
      }
      if (state.timeLedger !== null && state.schedule !== null) {
        const explorationUsed = Math.max(0, explorationEndedAt - executionStartedAt);
        const explorationSpent = Math.min(explorationUsed, measuredSchedule.exploreMs);
        state.explorationOverrunMs = Math.max(0, explorationUsed - explorationSpent);
        const verificationUsed = Math.max(0, Date.now() - refereeStartedAt);
        state.timeLedger.spendExploration(explorationSpent);
        if (verificationUsed > 0) {
          const boundedVerify = Math.min(
            verificationUsed,
            state.timeLedger.verificationRemainingMs(),
          );
          state.timeLedger.spendVerification(boundedVerify);
        }
      }
      if (reviewed.waived > 0) {
        emit("findings_waived", { count: reviewed.waived });
      }
      if (record.groupId !== undefined && record.groupId !== null && record.groupId.length > 0) {
        const groupId = record.groupId;
        const arm = record.arm ?? direction.arm;
        const others = this.store.list().filter((session) =>
          session.groupId === groupId && session.id !== id
        );
        const current: SessionRecord = {
          ...record,
          arm,
          findings: state.findings,
        };
        const links = buildCrossLensLinks([...others, current], groupId);
        writeCrossLensArtifact(this.store.artifactsDir(id), id, groupId, arm, links);
        for (const session of others) {
          if (!isTerminalStatus(session.status) || session.arm === null ||
            session.arm === undefined) continue;
          const dir = this.store.artifactsDir(session.id);
          if (!existsSync(dir)) continue;
          writeCrossLensArtifact(dir, session.id, groupId, session.arm, links);
        }
        state.artifacts = { ...state.artifacts, crossLensLinks: "cross-lens-links.json" };
        emit("cross_lens_links", { groupId, links: links.length });
      }
      const finalInvariants = finalizeInvariants(
        runtimeFeedback.invariants,
        result.candidates,
        referee.report,
      );
      writeInvariantArtifacts(
        this.store.artifactsDir(id),
        record,
        finalInvariantContext,
        direction.arm,
        finalInvariants,
        {
          observations: result.observations.length,
          evaluations: result.invariantEvaluations,
        },
      );
      if (record.targetRoot !== null && referee.findings.length > 0) {
        try {
          persistConfirmedRegressions(
            record.targetRoot,
            id,
            result.candidates,
            result.scenario,
            state.findings,
            referee.verdict,
            record.targetBinding?.revision ?? record.verification?.revision ?? null,
            finalInvariants,
          );
        } catch (caught) {
          state.error = state.error ?? `regression persistence failed: ${messageOf(caught)}`;
        }
      }
      if (record.targetRoot !== null) {
        try {
          const pack = loadRegressions(record.targetRoot);
          if (pack.length > 0) {
            const exportDir = join(this.store.artifactsDir(id), "exports");
            mkdirSync(exportDir, { recursive: true });
            const playwright = renderPlaywrightExport(pack);
            const pytest = renderPytestExport(pack);
            writeFileSync(join(exportDir, "regressions.playwright.ts"), playwright);
            writeFileSync(join(exportDir, "regressions.pytest.py"), pytest);
            state.artifacts = {
              ...state.artifacts,
              playwrightExport: "exports/regressions.playwright.ts",
              pytestExport: "exports/regressions.pytest.py",
            };
          }
        } catch (caught) {
          state.error = state.error ?? `regression export failed: ${messageOf(caught)}`;
        }
      }
      const ledgerText = `${JSON.stringify({
        version: 1,
        sessionId: id,
        ledger: referee.ledger,
        report: referee.report,
      }, null, 2)}\n`;
      assert(ledgerText.length <= MAX_REPORT_ARTIFACT_CHARS, "ledger artifact must stay bounded");
      writeFileSync(join(this.store.artifactsDir(id), "ledger.json"), ledgerText);
      const missionsText = `${JSON.stringify({
        version: 1,
        sessionId: id,
        portfolio: result.portfolio,
        coverage: result.portfolio === null ? null : portfolioCoverage(result.portfolio),
      }, null, 2)}\n`;
      assert(missionsText.length <= MAX_REPORT_ARTIFACT_CHARS, "missions artifact bounded");
      writeFileSync(join(this.store.artifactsDir(id), "missions.json"), missionsText);
      const projectedReport = projectReportCandidates(referee.ledger);
      const ledgerReportSummary = {
        submitted: projectedReport.submitted.length,
        omitted: projectedReport.omitted,
        confirmed: projectedReport.submitted.filter((item) => item.status === "confirmed").length,
        unverified: projectedReport.submitted.filter((item) => item.status === "unverified").length,
      };
      const reviewedById = new Map(reviewed.findings.map((finding) => [finding.id, finding]));
      const unverifiedById = new Map(
        referee.unverifiedFindings.map((finding) => [finding.id, finding]),
      );
      const reportable = projectedReport.submitted.filter((candidate) =>
        candidate.status !== "confirmed" || reviewedById.has(candidate.id)
      );
      state.candidateReport = {
        omitted: projectedReport.omitted + projectedReport.submitted.length - reportable.length,
        submitted: reportable.map((candidate) => {
          const finding = candidate.status === "confirmed"
            ? reviewedById.get(candidate.id)
            : unverifiedById.get(candidate.id);
          return {
            id: candidate.id,
            status: candidate.status === "confirmed" ? "confirmed" as const : "unverified" as const,
            title: candidate.title,
            severity: finding?.severity ?? candidate.severity,
            expected: finding?.expected ?? candidate.expected,
            actual: finding?.actual ?? candidate.actual,
            steps: finding?.steps ?? "",
            occurrenceCount: candidate.occurrenceCount,
            limitations: candidate.limitations.slice(0, 8),
          };
        }),
      };
      const timelineText = `${JSON.stringify({
        version: 1,
        sessionId: id,
        timeBudgetMs: state.schedule?.totalMs ?? record.timeBudgetMs ?? null,
        deadlineAtMs: state.schedule?.deadlineAtMs ?? record.deadlineAtMs ?? null,
        exploreDeadlineAtMs: state.effectiveExploreDeadlineAtMs ??
          state.schedule?.exploreDeadlineAtMs ?? null,
        initialExploreDeadlineAtMs: state.schedule?.exploreDeadlineAtMs ?? null,
        internalDeadlineAtMs: state.schedule?.internalDeadlineAtMs ?? null,
        externalDeadlineAtMs: state.schedule?.externalDeadlineAtMs ?? null,
        verificationReserveMs: state.effectiveVerifyReserveMs ??
          state.schedule?.verifyReserveMs ?? null,
        reserveReanchorCount: state.reserveReanchorCount,
        startedAtMs: record.startedAt,
        deadlineReached: state.deadlineReached,
        tokenBudgetExhausted: state.tokenBudgetExhausted,
        usage: state.usage,
        steps: state.stepCount,
        verificationLedger: referee.ledger.events.length,
        timeLedger: state.timeLedger?.snapshot() ?? null,
        measuredVerifyReserveMs: state.measuredVerifyReserveMs,
        reservePolicy: "sequential-no-borrowing",
        explorationOverrunMs: state.explorationOverrunMs,
        ledgerReport: ledgerReportSummary,
        explorerAttachedDuringVerification: verificationExplorerAttached,
      }, null, 2)}\n`;
      assert(timelineText.length <= MAX_REPORT_ARTIFACT_CHARS, "timeline artifact bounded");
      writeFileSync(join(this.store.artifactsDir(id), "timeline.json"), timelineText);
      state.artifacts = {
        ...state.artifacts,
        ledger: "ledger.json",
        missions: "missions.json",
        timeline: "timeline.json",
      };
      const reportText = `${JSON.stringify({
        version: 2,
        sessionId: id,
        plan: sessionPlan,
        referee: referee.report,
        findings: state.findings,
        unverifiedFindings: referee.unverifiedFindings,
        ledger: referee.ledger,
        ledgerReport: ledgerReportSummary,
        deadlineReached: state.deadlineReached,
        tokenBudgetExhausted: state.tokenBudgetExhausted,
        completionReason: state.completionReason,
        scenario: "scenario.json",
      }, null, 2)}\n`;
      assert(reportText.length <= MAX_REPORT_ARTIFACT_CHARS, "report artifact must stay bounded");
      writeFileSync(join(this.store.artifactsDir(id), "report.json"), reportText);
      const selectedRegressionSet = new Set(plan.selectedRegressionIds);
      const regressionOutcomes = referee.report.candidates.filter((candidate) =>
        selectedRegressionSet.has(candidate.candidateId)
      );
      const coverageBase = buildCoverageReport({
        sessionId: id,
        states: {
          nodes: result.stateGraph.nodes.length,
          edges: result.stateGraph.edges.length,
          frontier: result.stateGraph.frontier.length,
          overflow: result.stateGraph.overflow,
        },
        selectedClaims: direction.claimIds,
        selectedRegressionIds: plan.selectedRegressionIds,
        claims: referee.report.claims,
        regressions: regressionOutcomes,
        detectorIssues: referee.report.detectorIssues,
        gaps: plan.gaps,
      });
      const invariantCoverage: InvariantCoverageMatrix = buildCoverageMatrix(
        finalInvariantContext.model,
        finalInvariants,
        { sessionId: id },
      );
      const invariantGaps = invariantCoverageGaps(
        finalInvariants,
        result.invariantEvaluations,
      );
      const coverage = {
        ...coverageBase,
        arm: direction.arm,
        profile: profileStamp(invariantBinding),
        invariantCoverage,
        invariantGaps,
        timeBudget: {
          schedule: state.schedule,
          deadlineReached: state.deadlineReached,
          tokenBudgetExhausted: state.tokenBudgetExhausted,
        },
        portfolio: result.portfolio === null ? null : portfolioCoverage(result.portfolio),
      };
      emit("invariant_coverage", {
        covered: invariantCoverage.coveredCount,
        uncovered: invariantCoverage.uncoveredCount,
        gaps: invariantGaps.length,
      });
      const coverageText = `${JSON.stringify(coverage, null, 2)}\n`;
      assert(coverageText.length <= MAX_REPORT_ARTIFACT_CHARS, "coverage artifact bound");
      writeFileSync(join(this.store.artifactsDir(id), "coverage.json"), coverageText);
      state.artifacts = {
        ...state.artifacts,
        scenario: "scenario.json",
        report: "report.json",
        coverage: "coverage.json",
      };
      if (state.status === "completed") {
        if (state.deadlineReached && !state.tokenBudgetExhausted) {
          state.status = "completed_deadline";
          state.completionReason = referee.report.deadlineReached &&
            !result.deadlineReached ? "verification_deadline" : "deadline";
        } else if (state.tokenBudgetExhausted) {
          state.status = "completed_deadline";
          state.completionReason = "token_budget";
        } else {
          state.status = "completed";
          state.completionReason = "completed";
        }
      }
      emit("referee", { report: referee.report, summary: referee.summary });
      emit("result", {
        status: state.verdict,
        summary: state.summary,
        findings: state.findings,
        unverifiedFindings: state.unverifiedFindings,
        referee: state.referee,
      });
    } catch (caught) {
      if (caught instanceof SessionStoppedError || controller.signal.aborted) {
        state.status = "stopped";
        state.error = "Stopped by user";
      } else {
        state.status = "failed";
        state.verdict = "blocked";
        state.error = messageOf(caught);
        state.failureKind = classifyRuntimeFailure(caught);
        emit("error", { message: state.error, failureKind: state.failureKind });
      }
    } finally {
      await this.finalizeRun(id, record, emit, state, browser, shell, lease, proxy);
    }
    assert(state.stepCount >= 0, "run state must stay valid");
  }
}
