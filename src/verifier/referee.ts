import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { TargetManifest } from "../manifest.ts";
import { assert } from "../manifest.ts";
import {
  createDeadlineView,
  fairVerificationSliceMs,
  type DeadlineView,
} from "../core/time-budget.ts";
import {
  beginVerification,
  createCandidateLedger,
  deriveCandidates,
  finishVerification,
  flushLedgerForDeadline,
  parseCandidateLedger,
  proposeCandidate,
  rejectCandidate,
  type CandidateLedger,
} from "../core/findings/ledger.ts";
import { assertTargetLeaseAllowed, verificationTargetCapabilities,
  type VerificationTargetLease } from "./target-lease.ts";
import { BrowserDriver } from "../server/browser.ts";
import type { DiscoveryArm } from "../core/arms.ts";
import type { Invariant } from "../core/invariants/invariant.ts";
import {
  isIgnoredRoute,
  type InvariantProfile,
  type SymbolExtractor,
} from "../core/invariants/profile.ts";
import {
  findingPolicyForInvariant,
  isProvenanceAdmissible,
} from "../core/invariants/policy.ts";
import type {
  BrowserSnapshot,
  Finding,
  FindingEvidence,
} from "../server/types.ts";
import {
  readInstanceState,
  readManifest,
  targetPaths,
  type TargetPaths,
} from "../state.ts";
import { probeHttp, resetTarget, resetTargetSnapshot } from "../target.ts";
import {
  SHELL_BACKENDS,
  SHELL_TOTAL_MS_MAX,
  type RoleCredentials,
  type RoleLoginSpec,
  type ShellBackend,
  type ShellCapability,
} from "./contracts.ts";
import {
  MAX_CANDIDATE_FINDINGS,
  candidateReplayWindow,
  type CandidateFinding,
} from "./findings.ts";
import { fetchHttpOracle } from "./http-oracle.ts";
import {
  detectorIssueCount,
  detectorIssuesFor,
  evaluateOracle,
  type BrowserDetectors,
  type DetectorKind,
  type HttpOracleResponse,
  type OracleEvaluation,
  type OracleSpec,
  type ShellOracleResult,
} from "./oracle.ts";
import {
  faultRulesFor,
  type VerificationClaim,
  type VerificationProfile,
} from "./profile.ts";
import {
  REGRESSION_SELECTED_MAX,
  type RegressionScenario,
} from "./regressions.ts";
import { SCENARIO_STEPS_MAX, type ScenarioStep } from "./scenario.ts";
import { TargetShellDriver } from "./shell-driver.ts";
import { RemoteShellDriver } from "./remote-shell.ts";
import {
  classifyReproduction,
  deriveVerdict,
  type CandidateOutcome,
  type CandidateOutcomeStatus,
  type ClaimOutcome,
  type RefereeReport,
  type ReproductionClassification,
  type Verdict,
} from "./verdict.ts";

export interface RefereeTarget {
  readonly root: string;
  readonly instance: string;
}

export interface RefereeOptions {
  readonly sessionId: string;
  readonly artifactsDir: string;
  readonly mode: "ad-hoc" | "verified";
  readonly target: RefereeTarget | null;
  readonly profile: VerificationProfile | null;
  readonly scenario: readonly ScenarioStep[];
  readonly scenarioOverflow: boolean;
  readonly candidates: readonly CandidateFinding[];
  readonly invariants?: readonly Invariant[];
  readonly arm?: DiscoveryArm;
  readonly symbolExtractors?: Readonly<Record<string, SymbolExtractor>>;
  readonly invariantProfile?: {
    readonly id: string;
    readonly revision: string;
    readonly hash: string | null;
  } | null;
  readonly invariantProfileConfig?: InvariantProfile | null;
  readonly legacyFindings: readonly Finding[];
  readonly detectors: BrowserDetectors;
  readonly budgetExhausted: boolean;
  readonly claimIds?: readonly string[] | null;
  readonly regressionScenarios?: readonly RegressionScenario[] | null;
  readonly probeMode?: (mode: string, path: string) => Promise<HttpOracleResponse | null>;
  readonly probeBase?: (path: string) => Promise<HttpOracleResponse | null>;
  readonly shellBackend?: ShellBackend;
  readonly faultPlan?: string | null;
  readonly proxyUrl?: string | null;
  readonly timeoutMs?: number;
  readonly deadline?: DeadlineView;
  readonly explorerAttached?: boolean;
  readonly targetLease?: VerificationTargetLease | null;
  readonly attemptCapMs?: number;
  readonly ledger?: CandidateLedger;
  readonly shrink?: boolean;
  readonly reproductionRetries?: number;
  readonly signal: AbortSignal;
}

export interface RefereeResult {
  readonly verdict: Verdict;
  readonly summary: string;
  readonly findings: readonly Finding[];
  readonly unverifiedFindings: readonly Finding[];
  readonly report: RefereeReport;
  readonly scenarioJson: string;
  readonly ledger: CandidateLedger;
}

interface TargetContext {
  readonly paths: TargetPaths;
  readonly manifest: TargetManifest;
  readonly instance: string;
}

interface ScenarioRun {
  readonly outcome: "pass" | "fail" | "blocked" | "error";
  readonly reason: string;
  readonly evidence: readonly string[];
  readonly deadlineReached?: boolean;
}

const REFEREE_TIMEOUT_MS = 300_000;
const REFEREE_TIMEOUT_MIN_MS = 1_000;
const REFEREE_TIMEOUT_MAX_MS = 3_600_000;
const MAX_REGRESSION_SCENARIOS = MAX_CANDIDATE_FINDINGS + REGRESSION_SELECTED_MAX;
const MAX_REPRO_ATTEMPTS = 2;
const DEFAULT_ATTEMPT_CAP_MS = 120_000;
const MIN_ATTEMPT_SLICE_MS = 1_000;
const PERF_CLOCK = { nowMs: () => performance.now() };
const MAX_EVIDENCE_LINKS = 32;
const MAX_EVIDENCE_BYTES = 10_000_000;
const MAX_FETCH_TIMEOUT_MS = 5_000;
const MAX_ARTIFACT_CHARS = 1_000_000;
const MAX_STEP_TEXT_CHARS = 2_000;
const SHELL_REPLAY_TIMEOUT_MS = 20_000;
const ERROR_CHARS = 300;

function simpleHash(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function truncate(value: string, limit: number): string {
  assert(typeof value === "string", "truncate input must be text");
  assert(limit > 0, "truncate limit must be positive");
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

function errorMessage(error: unknown): string {
  assert(error !== undefined, "error message input must exist");
  const message = error instanceof Error ? error.message : String(error);
  assert(message.length >= 0, "error message length must be non-negative");
  return truncate(message, ERROR_CHARS);
}

function stepSummary(step: ScenarioStep, index: number): string {
  assert(step.driver.length > 0 && step.action.length > 0, "step needs driver and action");
  assert(index >= 0, "step index must be non-negative");
  const detail = step.driver === "shell"
    ? String(step.args["command"] ?? "")
    : JSON.stringify(step.args);
  return truncate(`${index + 1}. ${step.driver}.${step.action} ${detail}`, 170);
}

function scenarioStepsText(steps: readonly ScenarioStep[]): string {
  assert(Array.isArray(steps) && steps.length <= SCENARIO_STEPS_MAX, "step text input bounded");
  const usable = steps.filter((step) => step.ok !== false);
  const selected = usable.length <= 12
    ? usable
    : [...usable.slice(0, 4), ...usable.slice(-8)];
  const lines = selected.map((step, index) => stepSummary(step, index));
  if (usable.length > selected.length) {
    const omitted = usable.length - selected.length;
    lines.splice(4, 0, `... ${omitted} steps omitted ...`);
  }
  const text = lines.join("\n");
  assert(text.length <= 14 * 180, "scenario text must stay bounded");
  return truncate(text, MAX_STEP_TEXT_CHARS);
}

function loadTargetContext(target: RefereeTarget | null): {
  readonly context: TargetContext | null;
  readonly error: string | null;
} {
  assert(target === null || target.root.length > 0, "target root must be present");
  assert(target === null || target.instance.length > 0, "target instance must be present");
  if (target === null) {
    return { context: null, error: null };
  }
  try {
    const paths = targetPaths(target.root);
    const manifest = readManifest(paths);
    const context: TargetContext = { paths, manifest, instance: target.instance };
    assert(context.instance.length > 0, "referee target instance must not be empty");
    return { context, error: null };
  } catch (error) {
    return { context: null, error: errorMessage(error) };
  }
}

function safeArtifactPath(artifactsDir: string, relativePath: string): string | null {
  assert(relativePath.length <= 4_000, "artifact path must stay bounded");
  assert(artifactsDir.length > 0, "artifact dir must not be empty");
  if (relativePath.length === 0 || relativePath.startsWith("/") || relativePath.includes("..")) {
    return null;
  }
  const base = resolve(artifactsDir);
  const full = resolve(base, relativePath);
  if (full !== base && !full.startsWith(base + sep)) {
    return null;
  }
  return full;
}

function hashEvidence(artifactsDir: string, paths: readonly string[]): FindingEvidence[] {
  assert(MAX_EVIDENCE_LINKS > 0, "evidence link limit must be positive");
  const unique: string[] = [];
  for (const path of paths) {
    if (path.length > 0 && !unique.includes(path)) {
      unique.push(path);
    }
    if (unique.length >= MAX_EVIDENCE_LINKS) {
      break;
    }
  }
  const evidence: FindingEvidence[] = [];
  for (const path of unique) {
    const full = safeArtifactPath(artifactsDir, path);
    if (full === null || !existsSync(full) || !statSync(full).isFile()) {
      continue;
    }
    const size = statSync(full).size;
    if (size > MAX_EVIDENCE_BYTES) {
      continue;
    }
    const bytes = readFileSync(full);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    assert(sha256.length === 64, "evidence hash must be 64 hex chars");
    evidence.push({ path, sha256, bytes: bytes.byteLength });
  }
  assert(evidence.length <= MAX_EVIDENCE_LINKS, "evidence links must stay bounded");
  return evidence;
}

function relevantEvidencePaths(
  steps: readonly ScenarioStep[],
  limit: number,
  extra: readonly string[],
): string[] {
  assert(Array.isArray(extra), "extra evidence must be an array");
  assert(limit >= 0 && limit <= SCENARIO_STEPS_MAX, "step slice limit out of range");
  const paths: string[] = [];
  for (const step of steps.slice(0, limit)) {
    for (const item of step.evidence) {
      if (paths.length < MAX_EVIDENCE_LINKS && !paths.includes(item)) {
        paths.push(item);
      }
    }
  }
  for (const item of extra) {
    if (paths.length < MAX_EVIDENCE_LINKS && !paths.includes(item)) {
      paths.push(item);
    }
  }
  return paths;
}

async function resetForAttempt(
  context: TargetContext,
  profile: VerificationProfile | null,
  options: { readonly signal?: AbortSignal; readonly deadline?: DeadlineView } = {},
): Promise<{ readonly state: { readonly entryUrl: string }; readonly error: null } | {
  readonly state: null;
  readonly error: string;
}> {
  assert(context.instance.length > 0, "reset needs target instance");
  assert(profile === null || profile.version === 1, "reset profile must be valid");
  try {
    if (options.signal?.aborted === true || options.deadline?.expired() === true) {
      throw new Error("reset cancelled by deadline");
    }
    const resetProfile = profile?.reset ?? { strategy: "fresh" as const };
    const strategy = resetProfile.strategy;
    if (strategy === "snapshot") {
      const next = await resetTargetSnapshot(
        context.paths,
        context.manifest,
        context.instance,
        { signal: options.signal, deadline: options.deadline },
      );
      assert(next.entryUrl.length > 0, "snapshot reset state must have entry URL");
      return { state: next, error: null };
    }
    if (resetProfile.strategy === "endpoint") {
      const current = readInstanceState(context.paths, context.instance);
      if (current === null) {
        throw new Error(`no such target instance: ${context.instance}`);
      }
      const base = new URL(current.entryUrl);
      const resetUrl = new URL(resetProfile.path, base.origin);
      if (resetUrl.origin !== base.origin) {
        throw new Error("endpoint reset must stay on the target origin");
      }
      const timeoutMs = options.deadline === undefined
        ? 5_000
        : Math.max(1, Math.min(5_000, options.deadline.sliceMs(5_000, 1)));
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = options.signal === undefined
        ? timeoutSignal
        : AbortSignal.any([options.signal, timeoutSignal]);
      const response = await fetch(resetUrl, {
        method: "POST",
        redirect: "manual",
        signal,
      });
      try {
        await response.body?.cancel();
      } catch {
        void response.status;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`endpoint reset returned ${response.status}`);
      }
      const probeTimeout = options.deadline === undefined
        ? 5_000
        : Math.max(1, Math.min(5_000, options.deadline.remainingMs()));
      const probe = await probeHttp(
        `${current.entryUrl}${context.manifest.health.path}`,
        probeTimeout,
      );
      if (!probe.ok || probe.status !== context.manifest.health.expectStatus) {
        throw new Error("endpoint reset did not return the target to healthy state");
      }
      return { state: current, error: null };
    }
    const reset = await resetTarget(
      context.paths,
      context.manifest,
      context.instance,
      { signal: options.signal, deadline: options.deadline },
    );
    assert(reset.state.entryUrl.length > 0, "reset state must have entry URL");
    return { state: reset.state, error: null };
  } catch (error) {
    return { state: null, error: errorMessage(error) };
  }
}

function shellDriverFor(
  context: TargetContext,
  profile: VerificationProfile | null,
  artifactsDir: string,
  backend: ShellBackend,
): ShellCapability {
  if (profile === null || !profile.shell.enabled) {
    throw new Error("shell is unavailable without an enabled verification profile");
  }
  if (!SHELL_BACKENDS.includes(backend)) {
    throw new Error("shell backend must be target-exec or remote-http");
  }
  if (backend === "remote-http") {
    const endpoint = process.env["REPLAY_REMOTE_RUNNER_URL"];
    if (typeof endpoint !== "string" || endpoint.length === 0) {
      throw new Error("remote shell driver requires REPLAY_REMOTE_RUNNER_URL");
    }
    const driver = new RemoteShellDriver({ profile, endpoint, artifactsDir });
    driver.start();
    assert(driver.lifecycleState() === "active", "remote shell driver must start active");
    return driver;
  }
  const driver = new TargetShellDriver({
    paths: context.paths,
    manifest: context.manifest,
    instanceName: context.instance,
    profile,
    artifactsDir,
  });
  driver.start();
  assert(driver.lifecycleState() === "active", "target shell driver must start active");
  return driver;
}

interface ReplayState {
  browser: BrowserDriver;
  shell: ShellCapability | null;
  shellBackend: ShellBackend;
  snapshot: BrowserSnapshot | null;
  shellCalls: number;
  shellMs: number;
  lastScreenshot: string | null;
  deadline: DeadlineView | null;
}

async function replaySteps(
  replay: ReplayState,
  context: TargetContext,
  profile: VerificationProfile | null,
  artifactsDir: string,
  steps: readonly ScenarioStep[],
  signal: AbortSignal,
  deadline?: DeadlineView,
): Promise<{ readonly ok: boolean; readonly reason: string }> {
  assert(Array.isArray(steps) && steps.length <= SCENARIO_STEPS_MAX, "replay steps bounded");
  assert(replay.snapshot !== null || replay.browser !== null, "replay state must be initialized");
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step === undefined) {
      return { ok: false, reason: "scenario step is missing" };
    }
    if (signal.aborted) {
      return { ok: false, reason: "session stopped" };
    }
    if (deadline?.expired() === true) {
      return { ok: false, reason: "verification deadline reached" };
    }
    if (step.ok === false) {
      continue;
    }
    if (step.driver === "browser") {
      const outcome = await replay.browser.execute(
        step.action,
        { ...step.args },
        index + 1,
        deadline ?? replay.deadline ?? undefined,
      );
      if (!outcome.ok) {
        return { ok: false, reason: `step ${index + 1} failed: ${outcome.error ?? "error"}` };
      }
      replay.snapshot = outcome.snapshot ?? replay.snapshot;
      replay.lastScreenshot = outcome.screenshot;
      continue;
    }
    if (replay.shell === null) {
      replay.shell = shellDriverFor(context, profile, artifactsDir, replay.shellBackend);
    }
    const remainingMs = SHELL_TOTAL_MS_MAX - replay.shellMs;
    if (remainingMs <= 0) {
      return { ok: false, reason: "shell replay budget exhausted" };
    }
    const rawTimeout = step.args["timeoutMs"];
    const requested = typeof rawTimeout === "number" ? rawTimeout : SHELL_REPLAY_TIMEOUT_MS;
    const deadlineRemaining = deadline?.remainingMs() ?? replay.deadline?.remainingMs();
    const timeoutMs = Math.max(
      1_000,
      Math.min(requested, remainingMs, deadlineRemaining ?? remainingMs),
    );
    const args: Record<string, unknown> = { command: step.args["command"], timeoutMs };
    if (typeof step.args["service"] === "string") {
      args["service"] = step.args["service"];
    }
    replay.shellCalls += 1;
    const outcome = await replay.shell.execute(
      "exec", args, replay.shellCalls, deadline ?? replay.deadline ?? undefined, signal,
    );
    replay.shellMs += Math.max(0, Math.round(outcome.durationMs));
    if (outcome.exitCode === -1) {
      return { ok: false, reason: outcome.error ?? "shell step rejected" };
    }
  }
  return { ok: true, reason: "steps replayed" };
}

async function replayShellCommand(
  replay: ReplayState,
  context: TargetContext,
  profile: VerificationProfile | null,
  artifactsDir: string,
  signal: AbortSignal,
  command: string,
  service: string | null,
): Promise<ShellOracleResult> {
  assert(command.length > 0 && command.length <= 4_000, "replay command bounded");
  assert(service === null || service.length > 0, "shell service must be valid");
  if (signal.aborted) {
    throw new Error("session stopped");
  }
  if (replay.shell === null) {
    replay.shell = shellDriverFor(context, profile, artifactsDir, replay.shellBackend);
  }
  const remainingMs = SHELL_TOTAL_MS_MAX - replay.shellMs;
  if (remainingMs <= 0) {
    throw new Error("shell oracle budget exhausted");
  }
  const timeoutMs = Math.max(1_000, Math.min(SHELL_REPLAY_TIMEOUT_MS, remainingMs));
  const args: Record<string, unknown> = { command, timeoutMs };
  if (service !== null) {
    args["service"] = service;
  }
  replay.shellCalls += 1;
  const result = await replay.shell.execute(
    "exec", args, replay.shellCalls, replay.deadline ?? undefined, signal,
  );
  replay.shellMs += Math.max(0, Math.round(result.durationMs));
  if (result.exitCode === -1) {
    throw new Error(result.error ?? "shell oracle rejected");
  }
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    truncated: result.truncated,
  };
}

async function evaluatePersistenceOracle(
  replay: ReplayState,
  oracle: Extract<OracleSpec, { readonly kind: "persists_after_reload" }>,
  reloadSeq: number,
): Promise<{ readonly passed: boolean; readonly blocked: boolean; readonly reason: string }> {
  assert(oracle.text.length > 0, "persistence oracle needs text");
  assert(Number.isInteger(reloadSeq) && reloadSeq >= 0, "reload sequence must be valid");
  const matchOracle: OracleSpec = oracle.absent === true
    ? { kind: "text_absent", text: oracle.text }
    : { kind: "text_present", text: oracle.text };
  const before = await evaluateOracle(matchOracle, {
    snapshot: replay.snapshot,
    detectors: replay.browser.detectors(),
  });
  if (!before.passed) {
    return { passed: false, blocked: before.blocked, reason: `before reload: ${before.reason}` };
  }
  const reloaded = await replay.browser.execute(
    "reload",
    {},
    reloadSeq,
    replay.deadline ?? undefined,
  );
  if (!reloaded.ok) {
    return { passed: false, blocked: false, reason: `reload failed: ${reloaded.error ?? "error"}` };
  }
  replay.snapshot = reloaded.snapshot ?? replay.snapshot;
  replay.lastScreenshot = reloaded.screenshot ?? replay.lastScreenshot;
  const after = await evaluateOracle(matchOracle, {
    snapshot: replay.snapshot,
    detectors: replay.browser.detectors(),
  });
  if (!after.passed) {
    return { passed: false, blocked: after.blocked, reason: `after reload: ${after.reason}` };
  }
  return { passed: true, blocked: false, reason: "text persisted after reload" };
}

async function evaluateReplayOracle(
  replay: ReplayState,
  context: TargetContext,
  profile: VerificationProfile | null,
  artifactsDir: string,
  oracle: OracleSpec,
  targetUrl: string,
  signal: AbortSignal,
  reloadSeq: number,
  probeMode?: (mode: string, path: string) => Promise<HttpOracleResponse | null>,
  probeBase?: (path: string) => Promise<HttpOracleResponse | null>,
): Promise<{ readonly passed: boolean; readonly blocked: boolean; readonly reason: string }> {
  assert(oracle !== null && targetUrl.length > 0, "replay oracle needs target URL");
  assert(Number.isInteger(reloadSeq) && reloadSeq >= 0, "oracle reload sequence valid");
  if (oracle.kind === "persists_after_reload") {
    return evaluatePersistenceOracle(replay, oracle, reloadSeq);
  }
  const runShell = (command: string, service: string | null): Promise<ShellOracleResult> =>
    replayShellCommand(replay, context, profile, artifactsDir, signal, command, service);
  const evaluation = await evaluateOracle(oracle, {
    snapshot: replay.snapshot,
    detectors: replay.browser.detectors(),
    runShell,
    fetchHttp: (path) => fetchHttpOracle(targetUrl, path),
    fetchMode: probeMode,
    fetchBase: probeBase,
  });
  assert(evaluation.reason.length > 0, "oracle evaluation needs a reason");
  return evaluation;
}

async function evaluateMetamorphicOracle(
  replay: ReplayState,
  context: TargetContext,
  profile: VerificationProfile | null,
  artifactsDir: string,
  signal: AbortSignal,
  pre: ShellOracleResult | null,
  oracle: Extract<OracleSpec, { readonly kind: "metamorphic_unchanged" }>,
): Promise<{ readonly passed: boolean; readonly blocked: boolean; readonly reason: string }> {
  assert(oracle.command.length > 0, "metamorphic oracle needs command");
  assert(signal !== null && typeof signal.aborted === "boolean", "metamorphic needs signal");
  if (pre === null) {
    return { passed: false, blocked: true, reason: "metamorphic pre-command failed" };
  }
  if (pre.timedOut || pre.exitCode !== 0) {
    return { passed: false, blocked: false, reason: "metamorphic pre-command exited nonzero" };
  }
  let post: ShellOracleResult;
  try {
    post = await replayShellCommand(
      replay,
      context,
      profile,
      artifactsDir,
      signal,
      oracle.command,
      oracle.service ?? null,
    );
  } catch (error) {
    return { passed: false, blocked: true, reason: `post-command failed: ${errorMessage(error)}` };
  }
  if (post.timedOut || post.exitCode !== 0) {
    return { passed: false, blocked: false, reason: "metamorphic post-command exited nonzero" };
  }
  const passed = pre.stdout === post.stdout;
  return {
    passed,
    blocked: false,
    reason: passed ? "metamorphic stdout remained unchanged" : "metamorphic stdout changed",
  };
}

async function openReplay(
  options: RefereeOptions,
  entryUrl: string,
  replayDir: string,
  label: string,
  profile: VerificationProfile | null,
  deadline?: DeadlineView,
  signal?: AbortSignal,
): Promise<{ readonly browser: BrowserDriver; readonly replay: ReplayState }> {
  assert(entryUrl.length > 0, "replay entry URL must not be empty");
  assert(label.length > 0, "replay label must not be empty");
  const browser = new BrowserDriver({
    targetUrl: entryUrl,
    sessionId: `${options.sessionId}-${label}`.slice(0, 80),
    artifactsDir: replayDir,
    recording: "fast",
    isolated: true,
    browserKey: `referee-${simpleHash(options.sessionId) % 4}`,
    ...(signal === undefined ? {} : { signal }),
    faults: faultRulesFor(profile, options.faultPlan ?? null),
    symbolExtractors: options.symbolExtractors ?? {},
    actionWaitMs: options.invariantProfileConfig?.tolerances.debounceMs,
    eventualConsistencyMs: options.invariantProfileConfig?.tolerances.eventualConsistencyMs,
    isIgnoredRoute: options.invariantProfileConfig === null ||
      options.invariantProfileConfig === undefined
      ? undefined
      : (route: string) =>
        isIgnoredRoute(options.invariantProfileConfig as InvariantProfile, route),
    onLog: () => {},
  });
  const initial = await browser.launch(deadline);
  return {
    browser,
    replay: {
      browser,
      shell: null,
      shellBackend: options.shellBackend ?? "target-exec",
      snapshot: initial,
      shellCalls: 0,
      shellMs: 0,
      lastScreenshot: "steps/0000.png",
      deadline: deadline ?? null,
    },
  };
}

async function closeReplayQuietly(
  browser: BrowserDriver | null,
  replayState: ReplayState | null,
  cancelFirst = false,
): Promise<void> {
  assert(browser === null || typeof browser.close === "function", "browser close must be callable");
  assert(replayState === null || typeof replayState === "object", "replay state must be valid");
  const shell = replayState?.shell ?? null;
  if (shell !== null) {
    try {
      await shell.close();
    } catch (error) {
      void error;
    }
  }
  if (browser !== null) {
    if (cancelFirst) {
      try {
        await browser.cancel();
      } catch (error) {
        void error;
      }
    }
    try {
      await browser.close();
    } catch (error) {
      void error;
    }
  }
}

async function preMetamorphicShell(
  replay: ReplayState,
  context: TargetContext,
  profile: VerificationProfile | null,
  replayDir: string,
  signal: AbortSignal,
  oracle: OracleSpec,
): Promise<ShellOracleResult | null> {
  assert(oracle !== null, "pre metamorphic shell needs oracle");
  assert(replayDir.length > 0, "pre metamorphic shell needs replay dir");
  if (oracle.kind !== "metamorphic_unchanged") {
    return null;
  }
  try {
    return await replayShellCommand(
      replay,
      context,
      profile,
      replayDir,
      signal,
      oracle.command,
      oracle.service ?? null,
    );
  } catch {
    return null;
  }
}

function replayEvidence(
  replayDirRelative: string,
  replayState: ReplayState,
): readonly string[] {
  assert(replayState !== null, "replay evidence state must exist");
  assert(replayDirRelative.length > 0, "replay evidence needs a directory");
  return replayState.lastScreenshot === null
    ? []
    : [`${replayDirRelative}/${replayState.lastScreenshot}`];
}

interface ScenarioOracleInput {
  readonly replay: ReplayState;
  readonly context: TargetContext;
  readonly profile: VerificationProfile | null;
  readonly replayDir: string;
  readonly oracle: OracleSpec;
  readonly entryUrl: string;
  readonly signal: AbortSignal;
  readonly stepCount: number;
  readonly probeMode?: (mode: string, path: string) => Promise<HttpOracleResponse | null>;
  readonly probeBase?: (path: string) => Promise<HttpOracleResponse | null>;
  readonly preShell: ShellOracleResult | null;
}

async function evaluateScenarioOracle(input: ScenarioOracleInput): Promise<OracleEvaluation> {
  assert(input !== null && input.stepCount >= 0, "scenario oracle input valid");
  assert(input.entryUrl.length > 0, "scenario oracle needs entry URL");
  if (input.oracle.kind === "metamorphic_unchanged") {
    return evaluateMetamorphicOracle(
      input.replay,
      input.context,
      input.profile,
      input.replayDir,
      input.signal,
      input.preShell,
      input.oracle,
    );
  }
  return evaluateReplayOracle(
    input.replay,
    input.context,
    input.profile,
    input.replayDir,
    input.oracle,
    input.entryUrl,
    input.signal,
    input.stepCount + 1,
    input.probeMode,
    input.probeBase,
  );
}

interface ResolvedRole {
  readonly login: RoleLoginSpec;
  readonly credentials: RoleCredentials;
}

const MAX_ROLE_SECRET_CHARS = 500;

function readRoleSecret(envName: string): string | null {
  assert(envName.length > 0, "role env name must not be empty");
  const value = process.env[envName];
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ROLE_SECRET_CHARS) {
    return null;
  }
  assert(value.length <= MAX_ROLE_SECRET_CHARS, "role secret must stay bounded");
  return value;
}

function resolveRole(
  profile: VerificationProfile | null,
  roleId: string,
): { readonly role: ResolvedRole | null; readonly error: string | null } {
  assert(roleId.length > 0, "role id must not be empty");
  assert(profile === null || profile.version === 1, "profile version must be 1");
  const role = profile?.roles.find((item) => item.id === roleId);
  if (role === undefined) {
    return { role: null, error: `claim role "${roleId}" is not declared` };
  }
  if (
    role.login === null ||
    role.usernameEnv === null ||
    role.passwordEnv === null
  ) {
    return { role: null, error: `claim role "${roleId}" has no login flow` };
  }
  const username = readRoleSecret(role.usernameEnv);
  const password = readRoleSecret(role.passwordEnv);
  if (username === null || password === null) {
    return { role: null, error: `claim role "${roleId}" credentials are not configured` };
  }
  assert(username.length > 0 && password.length > 0, "role credentials must be non-empty");
  assert(role.login.usernameSelector.length > 0, "role login needs a username selector");
  return { role: { login: role.login, credentials: { username, password } }, error: null };
}

async function authenticateRole(
  replay: ReplayState,
  profile: VerificationProfile | null,
  roleId: string,
): Promise<{ readonly ok: boolean; readonly blocked: boolean; readonly reason: string }> {
  const resolved = resolveRole(profile, roleId);
  if (resolved.role === null) {
    return { ok: false, blocked: true, reason: resolved.error ?? "role unavailable" };
  }
  assert(replay.browser.lifecycleState() === "active", "role login needs an active browser");
  const auth = await replay.browser.login(resolved.role.login, resolved.role.credentials);
  if (auth.screenshot !== null) {
    replay.lastScreenshot = auth.screenshot;
  }
  if (auth.snapshot !== null) {
    replay.snapshot = auth.snapshot;
  }
  if (!auth.ok) {
    const detail = auth.error ?? auth.summary;
    return { ok: false, blocked: true, reason: `role "${roleId}": ${detail}` };
  }
  assert(auth.ok, "role authentication must succeed here");
  assert(replay.snapshot !== null, "authenticated role must provide a snapshot");
  return { ok: true, blocked: false, reason: `role "${roleId}" authenticated` };
}

async function scenarioRoleBlock(
  replay: ReplayState,
  profile: VerificationProfile | null,
  roleId: string | null,
  replayDirRelative: string,
): Promise<ScenarioRun | null> {
  if (roleId === null) {
    return null;
  }
  assert(replayDirRelative.length > 0, "role replay directory must not be empty");
  const auth = await authenticateRole(replay, profile, roleId);
  if (auth.ok) {
    return null;
  }
  assert(!auth.ok, "blocked role auth result must be recorded");
  assert(auth.reason.length > 0, "blocked role auth needs a reason");
  const screenshot = replay.lastScreenshot;
  const evidence = screenshot === null ? [] : [`${replayDirRelative}/${screenshot}`];
  return { outcome: "blocked", reason: auth.reason, evidence };
}

async function finishScenarioReplay(input: {
  readonly options: RefereeOptions;
  readonly context: TargetContext;
  readonly profile: VerificationProfile | null;
  readonly replayState: ReplayState;
  readonly replayDir: string;
  readonly replayDirRelative: string;
  readonly replayUrl: string;
  readonly steps: readonly ScenarioStep[];
  readonly oracle: OracleSpec;
  readonly deadline?: DeadlineView;
  readonly signal: AbortSignal;
}): Promise<ScenarioRun> {
  assert(input.replayDir.length > 0 && input.replayDirRelative.length > 0, "replay paths valid");
  assert(input.steps.length <= SCENARIO_STEPS_MAX, "replay steps bounded");
  if (input.deadline?.expired() === true) {
    return { outcome: "blocked", reason: "verification deadline reached", evidence: [],
      deadlineReached: true };
  }
  const preShell = await preMetamorphicShell(
    input.replayState, input.context, input.profile, input.replayDir,
    input.signal, input.oracle,
  );
  const replayed = await replaySteps(
    input.replayState, input.context, input.profile, input.replayDir,
    input.steps, input.signal, input.deadline,
  );
  const evidence = replayEvidence(input.replayDirRelative, input.replayState);
  if (!replayed.ok) {
    return {
      outcome: input.deadline?.expired() === true ? "blocked" : "error",
      reason: replayed.reason,
      evidence,
      ...(input.deadline?.expired() === true ? { deadlineReached: true } : {}),
    };
  }
  const evaluation = await evaluateScenarioOracle({
    replay: input.replayState,
    context: input.context,
    profile: input.profile,
    replayDir: input.replayDir,
    oracle: input.oracle,
    entryUrl: input.replayUrl,
    signal: input.signal,
    stepCount: input.steps.length,
    probeMode: input.options.probeMode,
    probeBase: input.options.probeBase,
    preShell,
  });
  if (evaluation.blocked) return { outcome: "blocked", reason: evaluation.reason, evidence };
  return {
    outcome: evaluation.passed ? "pass" : "fail",
    reason: evaluation.reason,
    evidence,
  };
}

async function runScenario(
  options: RefereeOptions,
  context: TargetContext,
  profile: VerificationProfile | null,
  roleId: string | null,
  steps: readonly ScenarioStep[],
  oracle: OracleSpec,
  label: string,
  deadline?: DeadlineView,
): Promise<ScenarioRun> {
  assert(Array.isArray(steps) && steps.length <= SCENARIO_STEPS_MAX, "scenario steps bounded");
  assert(oracle !== null, "scenario run needs oracle");
  assert(label.length > 0, "replay label must not be empty");
  const deadlineReached = deadline?.expired() === true;
  if (deadlineReached || options.signal.aborted) {
    return {
      outcome: "blocked",
      reason: deadlineReached ? "verification deadline reached" : "session stopped",
      evidence: [],
      ...(deadlineReached ? { deadlineReached: true } : {}),
    };
  }
  if (options.explorerAttached === true && options.target !== null &&
    options.targetLease?.mode !== "isolated-clone") {
    return {
      outcome: "blocked",
      reason: "explorer attached: active target reset forbidden",
      evidence: [],
    };
  }
  const replayDirRelative = `repro/${label}`;
  const replayDir = join(options.artifactsDir, replayDirRelative);
  mkdirSync(replayDir, { recursive: true });
  const attemptController = new AbortController();
  const onParentAbort = (): void => attemptController.abort();
  options.signal.addEventListener("abort", onParentAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (deadline !== undefined) {
    const remaining = deadline.remainingMs();
    timer = setTimeout(() => attemptController.abort(), Math.max(1, remaining));
  }
  const reset = await resetForAttempt(context, profile, {
    signal: attemptController.signal,
    deadline,
  });
  if (reset.state === null) {
    options.signal.removeEventListener("abort", onParentAbort);
    if (timer !== null) clearTimeout(timer);
    return {
      outcome: "blocked",
      reason: `fresh reset failed: ${reset.error}`,
      evidence: [],
      ...(deadline?.expired() === true ? { deadlineReached: true } : {}),
    };
  }
  let browser: BrowserDriver | null = null;
  let replayState: ReplayState | null = null;
  const replayUrl = options.proxyUrl ?? reset.state.entryUrl;
  try {
    const opened = await openReplay(
      options, replayUrl, replayDir, label, profile, deadline, attemptController.signal,
    );
    browser = opened.browser;
    replayState = opened.replay;
    const roleBlocked = await scenarioRoleBlock(
      replayState,
      profile,
      roleId,
      replayDirRelative,
    );
    if (roleBlocked !== null) {
      return roleBlocked;
    }
    return await finishScenarioReplay({
      options, context, profile, replayState, replayDir, replayDirRelative,
      replayUrl, steps, oracle, deadline, signal: attemptController.signal,
    });
  } catch (error) {
    return {
      outcome: "error",
      reason: errorMessage(error),
      evidence: [],
      ...(deadline?.expired() === true ? { deadlineReached: true } : {}),
    };
  } finally {
    options.signal.removeEventListener("abort", onParentAbort);
    if (timer !== null) clearTimeout(timer);
    const cancelFirst = deadline?.expired() === true || options.signal.aborted ||
      attemptController.signal.aborted;
    await closeReplayQuietly(browser, replayState, cancelFirst);
  }
}

async function evaluateClaim(
  options: RefereeOptions,
  context: TargetContext | null,
  claim: VerificationClaim,
  deadline?: DeadlineView,
): Promise<ClaimOutcome> {
  assert(claim.steps.length <= SCENARIO_STEPS_MAX, "claim steps bounded");
  assert(typeof claim.required === "boolean", "claim required flag must be boolean");
  assert(claim.id.length > 0, "claim needs an id");
  if (context === null) {
    return {
      claimId: claim.id,
      required: claim.required,
      outcome: "blocked",
      reason: "fresh target instance is unavailable",
    };
  }
  const run = await runScenario(
    options,
    context,
    options.profile,
    claim.role,
    claim.steps,
    claim.oracle,
    `claim-${claim.id}`,
    deadline,
  );
  const outcome = run.outcome === "pass"
    ? "passed"
    : run.outcome === "fail"
      ? "failed"
      : "blocked";
  return { claimId: claim.id, required: claim.required, outcome, reason: run.reason };
}

function detectorCandidates(
  candidates: readonly CandidateFinding[],
  detectors: BrowserDetectors,
  stepCount: number,
  scenarioOverflow: boolean,
): CandidateFinding[] {
  assert(stepCount >= 0 && stepCount <= SCENARIO_STEPS_MAX, "detector step count bounded");
  assert(detectors !== null, "detector candidates need detectors");
  const merged = [...candidates];
  const hasDetectorCandidate = candidates.some(
    (candidate) => candidate.oracle.kind === "detector",
  );
  if (hasDetectorCandidate) {
    return merged;
  }
  const kinds: DetectorKind[] = [
    "page_error",
    "http_5xx",
    "request_failure",
    "stuck_loading",
  ];
  for (const kind of kinds) {
    if (merged.length >= MAX_CANDIDATE_FINDINGS) {
      break;
    }
    const issues = detectorIssuesFor(detectors, kind);
    if (issues.length === 0) {
      continue;
    }
    const title = `Browser detector triggered: ${kind}`;
    const excerpt = truncate(issues.slice(0, 3).join("; "), 500);
    merged.push({
      id: `auto-${kind}`,
      title,
      severity: "major",
      expected: "No browser detector issues occur during the scenario",
      actual: excerpt.length > 0 ? excerpt : kind,
      oracle: { kind: "detector", detector: kind },
      stepCount,
      replayStart: 0,
      replayEnd: stepCount,
      ...(scenarioOverflow ? { scenarioOverflow: true } : {}),
    });
  }
  assert(merged.length <= MAX_CANDIDATE_FINDINGS, "detector candidates must stay bounded");
  return merged;
}

interface CandidateEvaluation {
  readonly finding: Finding | null;
  readonly outcome: CandidateOutcome;
}

interface CandidateTask {
  readonly candidate: CandidateFinding;
  readonly steps: readonly ScenarioStep[];
  readonly regression: boolean;
  readonly traceComplete: boolean;
}

const SHRINK_ATTEMPTS_MAX = 6;
const SHRINK_RESERVE_MS = 20_000;

function narrowDeadline(parent: DeadlineView, sliceMs: number): DeadlineView {
  assert(parent !== null && typeof parent.remainingMs === "function", "narrow deadline needs view");
  assert(Number.isFinite(sliceMs) && sliceMs > 0, "slice deadline must be positive");
  const startedAt = performance.now();
  const localDeadline = startedAt + Math.floor(sliceMs);
  const child: DeadlineView = {
    startedAtMs: parent.startedAtMs,
    deadlineAtMs: parent.deadlineAtMs,
    remainingMs: () => {
      const parentRemaining = parent.remainingMs();
      const localRemaining = Math.max(0, Math.floor(localDeadline - performance.now()));
      return Math.min(parentRemaining, localRemaining);
    },
    sliceMs: (maxSliceMs: number, minStartMs = 1) => {
      const remaining = child.remainingMs();
      if (remaining < minStartMs || remaining <= 0) return 0;
      return Math.max(1, Math.min(Math.floor(maxSliceMs), remaining));
    },
    expired: () => child.remainingMs() <= 0,
    started: () => true,
  };
  assert(child.deadlineAtMs >= child.startedAtMs, "narrow deadline must be ordered");
  assert(child.remainingMs() <= parent.remainingMs(), "narrow deadline bounded by parent");
  return child;
}

function severityRank(severity: CandidateFinding["severity"]): number {
  assert(severity.length > 0, "severity must exist");
  if (severity === "blocker") return 0;
  if (severity === "major") return 1;
  if (severity === "minor") return 2;
  return 3;
}

function sortCandidateTasks(tasks: readonly CandidateTask[]): CandidateTask[] {
  assert(Array.isArray(tasks), "candidate tasks must be an array");
  return [...tasks].sort((left, right) => {
    if (left.regression !== right.regression) return left.regression ? -1 : 1;
    const rank = severityRank(left.candidate.severity) - severityRank(right.candidate.severity);
    if (rank !== 0) return rank;
    const provenanceLeft = left.candidate.invariantId === undefined ? 1 : 0;
    const provenanceRight = right.candidate.invariantId === undefined ? 1 : 0;
    if (provenanceLeft !== provenanceRight) return provenanceLeft - provenanceRight;
    const stepsLeft = left.candidate.stepCount;
    const stepsRight = right.candidate.stepCount;
    if (stepsLeft !== stepsRight) return stepsLeft - stepsRight;
    return left.candidate.id.localeCompare(right.candidate.id);
  });
}

function ensureCandidateInLedger(
  ledger: CandidateLedger,
  options: RefereeOptions,
  candidate: CandidateFinding,
  tsMs: number,
): CandidateLedger {
  assert(candidate.id.length > 0, "ledger candidate needs id");
  const existing = deriveCandidates(ledger).find((item) => item.id === candidate.id);
  if (existing !== undefined) return ledger;
  const anchor = {
    checkpointHash: createHash("sha256")
      .update(JSON.stringify({ oracle: candidate.oracle, stepCount: candidate.stepCount }))
      .digest("hex")
      .slice(0, 32),
    startStep: candidate.replayStart ?? 0,
    endStep: candidate.replayEnd ?? candidate.stepCount,
  };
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
    replayAnchor: anchor,
    evidencePaths: relevantEvidencePaths(
      options.scenario.slice(
        candidate.replayStart ?? 0,
        candidate.replayEnd ?? candidate.stepCount,
      ),
      32,
      [],
    ),
    dedupeKey: `candidate:${candidate.id}`,
    createdAtMs: tsMs,
  });
  assert(proposed.ledger.events.length === ledger.events.length + 1,
    "ledger proposal must append one event");
  return proposed.ledger;
}

function recordLedgerOutcome(
  ledgerValue: { value: CandidateLedger },
  options: RefereeOptions,
  task: CandidateTask,
  outcome: CandidateOutcomeStatus,
  reason: string,
  deterministic: boolean,
  attempts: number,
  sliceMs: number,
  tsMs: number,
): void {
  if (task.regression) return;
  assert(attempts >= 0 && sliceMs >= 0, "ledger verification counts must be non-negative");
  const candidate = task.candidate;
  let ledger = ensureCandidateInLedger(ledgerValue.value, options, candidate, tsMs);
  const current = deriveCandidates(ledger).find((item) => item.id === candidate.id);
  assert(current !== undefined, "ledger candidate must exist");
  if (outcome === "rejected") {
    ledger = rejectCandidate(ledger, candidate.id, reason || "rejected", tsMs);
    ledgerValue.value = ledger;
    return;
  }
  if (outcome === "passed") {
    ledgerValue.value = ledger;
    return;
  }
  if (current.status === "confirmed" || current.status === "disproved" ||
    current.status === "rejected") {
    ledgerValue.value = ledger;
    return;
  }
  const ledgerOutcome = outcome === "confirmed" ? "confirmed"
    : outcome === "disproved" ? "disproved" : "unverified";
  if (current.status !== "verifying") {
    ledger = beginVerification(ledger, candidate.id, 1, sliceMs, tsMs);
  }
  ledger = finishVerification(ledger, candidate.id, {
    attempt: Math.max(1, Math.min(16, attempts)),
    sliceMs,
    outcome: ledgerOutcome,
    deterministic,
    confidence: ledgerOutcome === "confirmed" ? "confirmed" : "hypothesis",
    reason: reason.length > 0 ? reason : ledgerOutcome,
  }, tsMs);
  ledgerValue.value = ledger;
  const finalCandidate = deriveCandidates(ledger).find((item) => item.id === candidate.id);
  assert(finalCandidate?.status === ledgerOutcome, "ledger outcome must match evaluation");
}

async function shrinkScenario(
  options: RefereeOptions,
  context: TargetContext,
  profile: VerificationProfile | null,
  task: CandidateTask,
  deadline: DeadlineView,
): Promise<{ readonly steps: readonly ScenarioStep[]; readonly attempts: number }> {
  assert(task.candidate.id.length > 0, "shrink needs candidate id");
  assert(Array.isArray(task.steps) && task.steps.length <= SCENARIO_STEPS_MAX,
    "shrink steps bounded");
  let current = [...task.steps];
  let attempts = 0;
  if (current.length <= 1) return { steps: current, attempts };
  let changed = true;
  while (changed && attempts < SHRINK_ATTEMPTS_MAX && current.length > 0) {
    changed = false;
    for (let index = 0; index < current.length && attempts < SHRINK_ATTEMPTS_MAX; index += 1) {
      if (options.signal.aborted) return { steps: current, attempts };
      if (deadline.remainingMs() < SHRINK_RESERVE_MS) return { steps: current, attempts };
      const candidate = [...current.slice(0, index), ...current.slice(index + 1)];
      attempts += 1;
      const run = await runScenario(
        options, context, profile, null, candidate, task.candidate.oracle,
        `${task.candidate.id}-shrink-${attempts}`, deadline,
      );
      if (run.outcome === "pass") {
        current = candidate;
        changed = true;
        break;
      }
      if (run.deadlineReached === true) return { steps: current, attempts };
    }
  }
  assert(current.length <= task.steps.length, "shrink must not add steps");
  return { steps: current, attempts };
}

interface PolicyGateResult {
  readonly failure: string | null;
  readonly requiresFreshConfirmation: boolean;
  readonly reason: string;
}

function regressionForCandidate(
  options: RefereeOptions,
  candidate: CandidateFinding,
): RegressionScenario | null {
  assert(candidate.id.length > 0, "regression lookup needs candidate id");
  const match = (options.regressionScenarios ?? []).find((scenario) =>
    scenario.id === candidate.id
  );
  assert(match === undefined || match.id === candidate.id, "regression lookup must match id");
  return match ?? null;
}

function regressionPolicyGate(
  options: RefereeOptions,
  candidate: CandidateFinding,
  scenario: RegressionScenario,
): PolicyGateResult {
  assert(scenario.id.length > 0, "regression gate needs scenario id");
  assert(scenario.invariantId === null || scenario.invariantId.length > 0,
    "regression invariant id valid");
  assert(candidate.id.length > 0 && scenario.id === candidate.id, "regression gate needs task");
  if (scenario.invariantProvenance !== null) {
    const arm = options.arm ?? "black-box";
    if (!isProvenanceAdmissible(scenario.invariantProvenance, arm)) {
      return {
        failure: `invariant ${candidate.invariantId ?? scenario.id} provenance is not admissible ` +
          `for ${arm}`,
        requiresFreshConfirmation: false,
        reason: "regression invariant provenance is not admissible for arm",
      };
    }
  }
  return {
    failure: null,
    requiresFreshConfirmation: true,
    reason: "regression scenarios require fresh deterministic confirmation",
  };
}

function invariantPolicyGate(
  options: RefereeOptions,
  candidate: CandidateFinding,
): PolicyGateResult {
  assert(candidate.id.length > 0, "policy gate needs candidate id");
  if (candidate.invariantId === undefined) {
    return {
      failure: null,
      requiresFreshConfirmation: true,
      reason: "unattributed candidate requires fresh deterministic confirmation",
    };
  }
  const invariant = (options.invariants ?? []).find((item) =>
    item.id === candidate.invariantId
  );
  if (invariant === undefined) {
    const regression = regressionForCandidate(options, candidate);
    if (regression !== null) return regressionPolicyGate(options, candidate, regression);
    return {
      failure: `candidate references unknown invariant ${candidate.invariantId}`,
      requiresFreshConfirmation: false,
      reason: "unknown invariant",
    };
  }
  const arm = options.arm ?? "black-box";
  const decision = findingPolicyForInvariant(invariant, arm);
  assert(decision.reason.length > 0, "policy decision needs reason");
  return {
    failure: decision.allowed ? null : decision.reason,
    requiresFreshConfirmation: decision.requiresFreshConfirmation,
    reason: decision.reason,
  };
}

type CandidateBase = Pick<
  Finding,
  | "id" | "title" | "severity" | "expected" | "actual"
  | "invariantId" | "oracleSignature"
  | "profileId" | "profileRevision" | "profileHash"
>;

interface ReproductionOutcome {
  readonly attempts: number;
  readonly reproduced: number;
  readonly blockedOrError: boolean;
  readonly lastReason: string;
  readonly extraEvidence: readonly string[];
  readonly deadlineReached: boolean;
}

function candidateBase(options: RefereeOptions, candidate: CandidateFinding): CandidateBase {
  assert(options !== null, "candidate base needs options");
  assert(candidate.oracle !== null, "candidate base needs oracle");
  assert(candidate.id.length > 0 && candidate.title.length > 0, "candidate identity required");
  return {
    id: candidate.id,
    title: candidate.title,
    severity: candidate.severity,
    expected: candidate.expected,
    actual: candidate.actual,
    invariantId: candidate.invariantId ?? null,
    oracleSignature: JSON.stringify(candidate.oracle),
    profileId: options.invariantProfile?.id ?? null,
    profileRevision: options.invariantProfile?.revision ?? null,
    profileHash: options.invariantProfile?.hash ?? null,
  };
}

async function reproduceCandidate(
  options: RefereeOptions,
  context: TargetContext,
  profile: VerificationProfile | null,
  task: CandidateTask,
  deadline: DeadlineView,
  budget: { exhausted: boolean; deadlineReached?: boolean },
): Promise<ReproductionOutcome> {
  assert(context.instance.length > 0, "reproduction needs target instance");
  assert(deadline.deadlineAtMs > 0, "reproduction needs deadline");
  assert(task.candidate.id.length > 0, "reproduction task needs candidate id");
  assert(typeof budget.exhausted === "boolean", "reproduction budget flag must be boolean");
  let attempts = 0;
  let reproduced = 0;
  let blockedOrError = false;
  let deadlineReached = false;
  let lastReason = "oracle did not match";
  const extraEvidence: string[] = [];
  const retries = options.reproductionRetries === undefined
    ? 1
    : Math.min(1, Math.max(0, Math.trunc(options.reproductionRetries)));
  const maxAttempts = Math.min(MAX_REPRO_ATTEMPTS, 1 + retries);
  assert(maxAttempts >= 1 && maxAttempts <= MAX_REPRO_ATTEMPTS, "reproduction attempts bounded");
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (options.signal.aborted) {
      blockedOrError = true;
      lastReason = "session stopped";
      break;
    }
    if (deadline.expired()) {
      deadlineReached = true;
      blockedOrError = true;
      lastReason = "verification time budget exhausted";
      break;
    }
    const attemptsLeft = maxAttempts - attempt;
    const perAttemptSlice = Math.max(
      MIN_ATTEMPT_SLICE_MS,
      Math.floor(deadline.remainingMs() / attemptsLeft),
    );
    const attemptDeadline = narrowDeadline(deadline, perAttemptSlice);
    attempts += 1;
    const run = await runScenario(
      options, context, profile, null, task.steps, task.candidate.oracle,
      `${task.candidate.id}-attempt-${attempts}`, attemptDeadline,
    );
    extraEvidence.push(...run.evidence);
    lastReason = run.reason;
    if (run.deadlineReached === true) {
      deadlineReached = true;
    }
    if (run.outcome === "pass") {
      reproduced += 1;
      continue;
    }
    if (run.outcome === "blocked" || run.outcome === "error") blockedOrError = true;
    if (run.outcome === "blocked") lastReason = `blocked: ${run.reason}`;
    if (deadlineReached) break;
  }
  assert(reproduced <= attempts, "reproduced count bounded by attempts");
  return { attempts, reproduced, blockedOrError, lastReason, extraEvidence, deadlineReached };
}

async function confirmedCandidate(
  options: RefereeOptions,
  context: TargetContext,
  profile: VerificationProfile | null,
  task: CandidateTask,
  base: CandidateBase,
  reproduction: ReproductionOutcome,
  classification: ReproductionClassification,
  hashed: readonly FindingEvidence[],
  deadline: DeadlineView,
): Promise<CandidateEvaluation> {
  assert(task.candidate.id.length > 0, "confirmed candidate needs identity");
  assert(context !== null, "confirmed candidate needs fresh target context");
  const shrunk = options.mode === "verified" && options.shrink !== false &&
      task.steps.length > 1
    ? await shrinkScenario(options, context, profile, task, deadline)
    : { steps: task.steps, attempts: 0 };
  const finding: Finding = {
    ...base,
    steps: scenarioStepsText(shrunk.steps),
    evidence: hashed,
    reproduction: {
      attempts: reproduction.attempts,
      reproduced: reproduction.reproduced,
      deterministic: classification.deterministic,
      outcome: "confirmed",
      reason: reproduction.lastReason,
    },
  };
  assert(shrunk.steps.length <= task.steps.length, "finding scenario must shrink or stay same");
  return {
    finding,
    outcome: {
      candidateId: task.candidate.id,
      title: task.candidate.title,
      severity: task.candidate.severity,
      outcome: "confirmed",
      attempts: reproduction.attempts,
      reproduced: reproduction.reproduced,
      deterministic: classification.deterministic,
      reason: reproduction.lastReason,
    },
  };
}

function passedCandidate(
  candidate: CandidateFinding,
  reproduction: ReproductionOutcome,
  classification: ReproductionClassification,
): CandidateEvaluation {
  assert(reproduction.attempts >= 0, "passed candidate attempts valid");
  assert(classification !== null, "passed candidate needs classification");
  assert(candidate.id.length > 0, "passed candidate needs identity");
  return {
    finding: null,
    outcome: {
      candidateId: candidate.id,
      title: candidate.title,
      severity: candidate.severity,
      outcome: "passed",
      attempts: reproduction.attempts,
      reproduced: reproduction.reproduced,
      deterministic: classification.deterministic,
      reason: reproduction.lastReason,
    },
  };
}

function buildUnverified(
  base: CandidateBase,
  stepsText: string,
  evidence: readonly FindingEvidence[],
  attempts: number,
  reproduced: number,
  reason: string,
): Finding {
  assert(reason.length > 0, "unverified finding needs a reason");
  assert(attempts >= 0 && reproduced >= 0, "reproduction counts must be non-negative");
  return {
    ...base,
    steps: stepsText,
    evidence,
    reproduction: {
      attempts,
      reproduced,
      deterministic: false,
      outcome: "unverified",
      reason,
    },
  };
}

function unverifiedEvaluation(
  options: RefereeOptions,
  candidate: CandidateFinding,
  steps: readonly ScenarioStep[],
  reason: string,
  attempts = 0,
  reproduced = 0,
  extraEvidence: readonly string[] = [],
): CandidateEvaluation {
  assert(candidate.id.length > 0 && reason.length > 0, "unverified evaluation needs identity");
  const base = candidateBase(options, candidate);
  const evidencePaths = relevantEvidencePaths(steps, steps.length, extraEvidence);
  const hashed = hashEvidence(options.artifactsDir, evidencePaths);
  const finding = buildUnverified(
    base, scenarioStepsText(steps), hashed, attempts, reproduced, reason,
  );
  return {
    finding,
    outcome: {
      candidateId: candidate.id,
      title: candidate.title,
      severity: candidate.severity,
      outcome: "unverified",
      attempts,
      reproduced,
      deterministic: false,
      reason,
    },
  };
}

function rejectedEvaluation(candidate: CandidateFinding, reason: string): CandidateEvaluation {
  assert(candidate.id.length > 0 && reason.length > 0, "rejected evaluation needs reason");
  return {
    finding: null,
    outcome: {
      candidateId: candidate.id,
      title: candidate.title,
      severity: candidate.severity,
      outcome: "rejected",
      attempts: 0,
      reproduced: 0,
      deterministic: false,
      reason,
    },
  };
}

function expiredDeadlineEvaluation(
  options: RefereeOptions,
  candidate: CandidateFinding,
  steps: readonly ScenarioStep[],
  reason: string,
): CandidateEvaluation {
  return unverifiedEvaluation(options, candidate, steps, reason, 0, 0);
}

interface TriageResult {
  readonly action: "verify" | "reject" | "unverified";
  readonly reason: string;
  readonly requiresFreshConfirmation: boolean;
}

function triageCandidate(
  options: RefereeOptions,
  context: TargetContext | null,
  profile: VerificationProfile | null,
  task: CandidateTask,
  deadline: DeadlineView,
): TriageResult {
  assert(task.candidate.id.length > 0, "triage needs candidate");
  assert(deadline.deadlineAtMs > 0, "triage needs deadline");
  const policyGate = invariantPolicyGate(options, task.candidate);
  if (policyGate.failure !== null) {
    return {
      action: "reject",
      reason: policyGate.failure,
      requiresFreshConfirmation: false,
    };
  }
  if (options.signal.aborted) {
    return { action: "unverified", reason: "session stopped", requiresFreshConfirmation: false };
  }
  if (deadline.expired()) {
    return {
      action: "unverified",
      reason: "verification time budget exhausted",
      requiresFreshConfirmation: false,
    };
  }
  if (!task.traceComplete) {
    const reason = task.candidate.scenarioOverflow === true
      ? "scenario trace overflow: exact replay trace unavailable"
      : "candidate trace incomplete: replay would not start from the recorded prefix";
    return { action: "unverified", reason, requiresFreshConfirmation: false };
  }
  if (task.steps.length > 0 && task.steps.every((step) => step.ok === false) &&
    !task.regression) {
    return {
      action: "reject",
      reason: "all recorded candidate steps failed; no successful precondition",
      requiresFreshConfirmation: false,
    };
  }
  if (task.candidate.oracle.kind === "detector" &&
    detectorIssuesFor(options.detectors, task.candidate.oracle.detector).length === 0) {
    return {
      action: "reject",
      reason: "detector oracle has no captured detector issue",
      requiresFreshConfirmation: false,
    };
  }
  if (context === null) {
    return {
      action: "unverified",
      reason: "fresh target unavailable",
      requiresFreshConfirmation: false,
    };
  }
  if (options.explorerAttached === true &&
    options.targetLease?.mode !== "isolated-clone" && options.target !== null) {
    return {
      action: "unverified",
      reason: "explorer attached: active target reset forbidden",
      requiresFreshConfirmation: false,
    };
  }
  if (options.targetLease !== null && options.targetLease !== undefined) {
    try {
      assertTargetLeaseAllowed(
        verificationTargetCapabilities(context.manifest),
        false,
        false,
      );
    } catch (error) {
      return {
        action: "unverified",
        reason: error instanceof Error ? error.message : "target lease unavailable",
        requiresFreshConfirmation: false,
      };
    }
  }
  assert(profile === null || profile.version === 1, "triage profile must be valid");
  return {
    action: "verify",
    reason: policyGate.reason,
    requiresFreshConfirmation: policyGate.requiresFreshConfirmation,
  };
}

async function evaluateCandidate(
  options: RefereeOptions,
  context: TargetContext | null,
  profile: VerificationProfile | null,
  task: CandidateTask,
  deadline: DeadlineView,
  budget: { exhausted: boolean; deadlineReached?: boolean },
  ledgerValue: { value: CandidateLedger },
  triage: TriageResult,
): Promise<CandidateEvaluation> {
  assert(deadline.deadlineAtMs > 0, "candidate evaluation needs deadline");
  assert(task.steps.length <= SCENARIO_STEPS_MAX, "candidate steps bounded");
  assert(task.candidate.id.length > 0, "candidate evaluation needs id");
  const candidate = task.candidate;
  const base = candidateBase(options, candidate);
  const steps = task.steps;
  const stepsText = scenarioStepsText(steps);
  if (triage.action === "reject") {
    recordLedgerOutcome(ledgerValue, options, task, "rejected", triage.reason, false, 0, 0,
      Date.now());
    return rejectedEvaluation(candidate, triage.reason);
  }
  if (triage.action === "unverified" || context === null) {
    const reason = triage.action === "unverified" ? triage.reason : "fresh target unavailable";
    recordLedgerOutcome(ledgerValue, options, task, "unverified", reason, false, 0, 0,
      Date.now());
    return unverifiedEvaluation(options, candidate, steps, reason);
  }
  const sliceMs = deadline.remainingMs();
  const run = await reproduceCandidate(options, context, profile, task, deadline, budget);
  const classification = classifyReproduction(
    run.attempts, run.reproduced, run.blockedOrError, task.regression,
  );
  const allEvidence = relevantEvidencePaths(steps, steps.length, run.extraEvidence);
  const hashed = hashEvidence(options.artifactsDir, allEvidence);
  if (classification.outcome === "confirmed" && triage.requiresFreshConfirmation &&
    !classification.deterministic) {
    const reason = "fresh deterministic confirmation required by invariant policy";
    recordLedgerOutcome(ledgerValue, options, task, "unverified", reason, false,
      run.attempts, sliceMs, Date.now());
    return {
      finding: buildUnverified(base, stepsText, hashed, run.attempts, run.reproduced, reason),
      outcome: {
        candidateId: candidate.id,
        title: candidate.title,
        severity: candidate.severity,
        outcome: "unverified",
        attempts: run.attempts,
        reproduced: run.reproduced,
        deterministic: false,
        reason,
      },
    };
  }
  if (classification.outcome === "confirmed") {
    const result = await confirmedCandidate(
      options, context, profile, task, base, run, classification, hashed, deadline,
    );
    recordLedgerOutcome(ledgerValue, options, task, "confirmed", run.lastReason,
      classification.deterministic, run.attempts, sliceMs, Date.now());
    return result;
  }
  if (classification.outcome === "passed") {
    recordLedgerOutcome(ledgerValue, options, task, "passed", run.lastReason,
      classification.deterministic, run.attempts, sliceMs, Date.now());
    return passedCandidate(candidate, run, classification);
  }
  if (classification.outcome === "disproved") {
    recordLedgerOutcome(ledgerValue, options, task, "disproved", run.lastReason,
      classification.deterministic, run.attempts, sliceMs, Date.now());
    return {
      finding: null,
      outcome: {
        candidateId: candidate.id,
        title: candidate.title,
        severity: candidate.severity,
        outcome: "disproved",
        attempts: run.attempts,
        reproduced: run.reproduced,
        deterministic: classification.deterministic,
        reason: run.lastReason,
      },
    };
  }
  recordLedgerOutcome(ledgerValue, options, task, "unverified", run.lastReason, false,
    run.attempts, sliceMs, Date.now());
  return {
    finding: buildUnverified(base, stepsText, hashed, run.attempts, run.reproduced,
      run.lastReason),
    outcome: {
      candidateId: candidate.id,
      title: candidate.title,
      severity: candidate.severity,
      outcome: "unverified",
      attempts: run.attempts,
      reproduced: run.reproduced,
      deterministic: false,
      reason: run.lastReason,
    },
  };
}

interface EvidenceContext {
  readonly options: RefereeOptions;
  readonly context: TargetContext | null;
  readonly profile: VerificationProfile | null;
  readonly deadline: DeadlineView;
  readonly budget: { exhausted: boolean; deadlineReached?: boolean };
  readonly ledger: { value: CandidateLedger };
}

async function evaluateAllClaims(
  options: RefereeOptions,
  context: TargetContext | null,
  deadline: DeadlineView,
  budget: { exhausted: boolean; deadlineReached?: boolean },
): Promise<ClaimOutcome[]> {
  assert(Array.isArray(options.profile?.claims ?? []), "claims must be a list");
  assert(deadline.deadlineAtMs > 0, "claim evaluation needs deadline");
  const outcomes: ClaimOutcome[] = [];
  const allClaims = options.profile?.claims ?? [];
  const selected = options.claimIds === undefined || options.claimIds === null
    ? null
    : new Set(options.claimIds);
  const claims = selected === null
    ? allClaims
    : allClaims.filter((claim) => selected.has(claim.id));
  for (const claim of claims) {
    if (options.signal.aborted) throw new Error("session stopped");
    if (deadline.expired()) {
      budget.exhausted = true;
      budget.deadlineReached = true;
      outcomes.push({
        claimId: claim.id,
        required: claim.required,
        outcome: "inconclusive",
        reason: "referee time budget exhausted",
      });
      continue;
    }
    if (options.explorerAttached === true && options.target !== null &&
      options.targetLease?.mode !== "isolated-clone") {
      outcomes.push({
        claimId: claim.id,
        required: claim.required,
        outcome: "blocked",
        reason: "explorer attached: active target reset forbidden",
      });
      continue;
    }
    const futureClaims = claims.length - outcomes.length;
    const futureCandidates = (options.candidates?.length ?? 0) +
      (options.regressionScenarios?.length ?? 0);
    const slice = fairVerificationSliceMs({
      pendingCandidates: Math.max(1, futureClaims + futureCandidates),
      remainingVerifyMs: deadline.remainingMs(),
      attemptCapMs: 120_000,
    });
    if (slice < MIN_ATTEMPT_SLICE_MS) {
      outcomes.push({
        claimId: claim.id,
        required: claim.required,
        outcome: "inconclusive",
        reason: "referee time budget exhausted before claim start",
      });
      continue;
    }
    outcomes.push(await evaluateClaim(
      options,
      context,
      claim,
      narrowDeadline(deadline, slice),
    ));
  }
  assert(outcomes.length <= 200, "claim outcomes must stay bounded");
  return outcomes;
}

function deadlineUnverifiedRemaining(
  evidence: EvidenceContext,
  tasks: readonly CandidateTask[],
  start: number,
  reason: string,
): CandidateEvaluation[] {
  assert(start >= 0 && start <= tasks.length, "remaining candidate index valid");
  let ledger = evidence.ledger.value;
  for (let index = start; index < tasks.length; index += 1) {
    const task = tasks[index];
    if (task === undefined || task.regression) continue;
    ledger = ensureCandidateInLedger(ledger, evidence.options, task.candidate, Date.now());
  }
  ledger = flushLedgerForDeadline(ledger, reason, Date.now());
  evidence.ledger.value = ledger;
  const evaluations: CandidateEvaluation[] = [];
  for (let index = start; index < tasks.length; index += 1) {
    const task = tasks[index];
    if (task === undefined) continue;
    if (task.regression) {
      evaluations.push({
        finding: null,
        outcome: {
          candidateId: task.candidate.id,
          title: task.candidate.title,
          severity: task.candidate.severity,
          outcome: "unverified",
          attempts: 0,
          reproduced: 0,
          deterministic: false,
          reason,
        },
      });
      continue;
    }
    evaluations.push(
      expiredDeadlineEvaluation(evidence.options, task.candidate, task.steps, reason),
    );
  }
  return evaluations;
}

function persistLedgerArtifact(artifactsDir: string, ledger: CandidateLedger): void {
  assert(artifactsDir.length > 0, "ledger persistence needs artifacts dir");
  const text = `${JSON.stringify({ version: 1, ledger }, null, 2)}\n`;
  assert(text.length <= MAX_ARTIFACT_CHARS, "ledger artifact must stay bounded");
  const target = join(artifactsDir, "ledger.json");
  mkdirSync(artifactsDir, { recursive: true });
  writeFileSync(target, text);
  assert(existsSync(target), "ledger artifact must exist after persistence");
}

async function evaluateAllCandidates(
  evidence: EvidenceContext,
  tasks: readonly CandidateTask[],
): Promise<CandidateEvaluation[]> {
  assert(Array.isArray(tasks), "candidate tasks must be a list");
  assert(evidence.deadline.deadlineAtMs > 0, "candidate evaluation needs deadline");
  const ordered = sortCandidateTasks(tasks);
  const results: CandidateEvaluation[] = [];
  const attemptCapMs = evidence.options.attemptCapMs ?? DEFAULT_ATTEMPT_CAP_MS;
  assert(Number.isFinite(attemptCapMs) && attemptCapMs >= MIN_ATTEMPT_SLICE_MS,
    "attempt cap must be bounded");
  for (let index = 0; index < ordered.length; index += 1) {
    const task = ordered[index];
    if (task === undefined) continue;
    if (evidence.options.signal.aborted || evidence.deadline.expired()) {
      evidence.budget.exhausted = true;
      evidence.budget.deadlineReached = true;
      const reason = evidence.options.signal.aborted
        ? "session stopped"
        : "verification time budget exhausted";
      results.push(...deadlineUnverifiedRemaining(evidence, ordered, index, reason));
      persistLedgerArtifact(evidence.options.artifactsDir, evidence.ledger.value);
      break;
    }
    const triage = triageCandidate(
      evidence.options, evidence.context, evidence.profile, task, evidence.deadline,
    );
    if (triage.action === "verify") {
      const pendingHighPriority = ordered.slice(index).filter((item) =>
        item.traceComplete
      ).length;
      const pending = Math.max(1, pendingHighPriority);
      const slice = fairVerificationSliceMs({
        pendingCandidates: pending,
        remainingVerifyMs: evidence.deadline.remainingMs(),
        attemptCapMs,
      });
      if (slice < MIN_ATTEMPT_SLICE_MS) {
        results.push(
          expiredDeadlineEvaluation(
            evidence.options, task.candidate, task.steps,
            "verification time budget exhausted before attempt start",
          ),
        );
        recordLedgerOutcome(
          evidence.ledger, evidence.options, task, "unverified",
          "verification time budget exhausted before attempt start", false, 0, 0, Date.now(),
        );
        continue;
      }
      const candidateDeadline = narrowDeadline(evidence.deadline, slice);
      const evaluation = await evaluateCandidate(
        evidence.options, evidence.context, evidence.profile, task, candidateDeadline,
        evidence.budget, evidence.ledger, triage,
      );
      results.push(evaluation);
      persistLedgerArtifact(evidence.options.artifactsDir, evidence.ledger.value);
      continue;
    }
    const evaluation = triage.action === "reject"
      ? rejectedEvaluation(task.candidate, triage.reason)
      : unverifiedEvaluation(evidence.options, task.candidate, task.steps, triage.reason);
    recordLedgerOutcome(
      evidence.ledger, evidence.options, task,
      triage.action === "reject" ? "rejected" : "unverified",
      triage.reason, false, 0, 0, Date.now(),
    );
    results.push(evaluation);
    persistLedgerArtifact(evidence.options.artifactsDir, evidence.ledger.value);
  }
  persistLedgerArtifact(evidence.options.artifactsDir, evidence.ledger.value);
  if (evidence.deadline.expired()) {
    evidence.budget.exhausted = true;
    evidence.budget.deadlineReached = true;
  }
  assert(results.length <= tasks.length, "candidate results cannot exceed tasks");
  return results;
}

function withInvariantCollation(
  options: RefereeOptions,
  candidate: CandidateFinding,
): CandidateFinding {
  assert(candidate.id.length > 0, "candidate collation projection needs id");
  if (candidate.oracle.kind !== "invariant_expression" ||
    candidate.oracle.collation !== undefined) {
    return candidate;
  }
  const invariantId = candidate.invariantId ?? candidate.oracle.invariantId;
  const invariant = (options.invariants ?? []).find((item) => item.id === invariantId);
  const tag = invariant?.tags.find((item) => item.startsWith("collation:"));
  if (tag === undefined) return candidate;
  const collation = tag.slice("collation:".length);
  if (collation.length === 0) return candidate;
  assert(collation.length <= 40, "invariant collation must be bounded");
  return { ...candidate, oracle: { ...candidate.oracle, collation } };
}

function buildCandidateTasks(
  options: RefereeOptions,
  normalCandidates: readonly CandidateFinding[],
): CandidateTask[] {
  assert(Array.isArray(normalCandidates), "candidate list must be an array");
  assert(options !== null, "candidate tasks need options");
  const tasks: CandidateTask[] = normalCandidates.map((candidate) => {
    const window = candidateReplayWindow(candidate, options.scenario);
    return {
      candidate: withInvariantCollation(options, candidate),
      steps: window.steps,
      regression: false,
      traceComplete: window.complete,
    };
  });
  const regressions = options.regressionScenarios ?? [];
  const maxTasks = MAX_REGRESSION_SCENARIOS;
  for (const regression of regressions) {
    if (tasks.length >= maxTasks) break;
    const regressionCandidate: CandidateFinding = {
      id: regression.id,
      title: `Regression: ${regression.title}`,
      severity: regression.severity,
      expected: regression.expected,
      actual: regression.actual,
      oracle: regression.oracle,
      stepCount: regression.steps.length,
      invariantId: regression.invariantId ?? undefined,
      replayStart: 0,
      replayEnd: regression.steps.length,
    };
    tasks.push({
      candidate: withInvariantCollation(options, regressionCandidate),
      steps: regression.steps,
      regression: true,
      traceComplete: regression.steps.length === regressionCandidate.stepCount,
    });
  }
  assert(tasks.length <= maxTasks, "candidate task list must stay bounded");
  return tasks;
}

function recordLegacyLedger(
  ledgerValue: { value: CandidateLedger },
  options: RefereeOptions,
  finding: Finding,
  candidateId: string,
  reason: string,
): void {
  assert(candidateId.length > 0 && reason.length > 0, "legacy ledger needs id and reason");
  let ledger = ledgerValue.value;
  const existing = deriveCandidates(ledger).find((item) => item.id === candidateId);
  if (existing === undefined) {
    const proposed = proposeCandidate(ledger, {
      id: candidateId,
      area: "legacy-finish",
      title: finding.title,
      severity: finding.severity,
      expected: finding.expected.length > 0 ? finding.expected : "(unspecified expected)",
      actual: finding.actual.length > 0 ? finding.actual : "(unspecified actual)",
      invariantId: finding.invariantId ?? null,
      oracleKind: "legacy_finish",
      oracleSignature: JSON.stringify({ title: finding.title, steps: finding.steps }),
      replayAnchor: { checkpointHash: "legacy", startStep: 0, endStep: 0 },
      evidencePaths: [],
      dedupeKey: `legacy:${candidateId}`,
      createdAtMs: Date.now(),
    });
    ledger = proposed.ledger;
  }
  if (existing?.status === "proposed" || existing === undefined) {
    ledger = beginVerification(ledger, candidateId, 1, 0, Date.now());
    ledger = finishVerification(ledger, candidateId, {
      attempt: 1,
      sliceMs: 0,
      outcome: "unverified",
      deterministic: false,
      confidence: "hypothesis",
      reason,
    }, Date.now());
  }
  ledgerValue.value = ledger;
  assert(options !== null, "legacy ledger options required");
}

function mergeLegacyFindings(
  options: RefereeOptions,
  candidateEvaluations: readonly CandidateEvaluation[],
  unverifiedFindings: Finding[],
  ledgerValue: { value: CandidateLedger },
): CandidateOutcome[] {
  assert(Array.isArray(unverifiedFindings), "legacy unverified list must exist");
  assert(options !== null, "legacy merge needs options");
  const slots = Math.max(0, MAX_CANDIDATE_FINDINGS - candidateEvaluations.length);
  const legacy = options.legacyFindings.slice(0, slots);
  const outcomes: CandidateOutcome[] = [];
  for (let index = 0; index < legacy.length; index += 1) {
    const finding = legacy[index];
    if (finding === undefined) continue;
    const candidateId = `legacy-${String(index + 1).padStart(2, "0")}`;
    const reason = "finish findings lack a typed oracle; use propose_finding";
    outcomes.push({
      candidateId,
      title: finding.title,
      severity: finding.severity,
      outcome: "unverified",
      attempts: 0,
      reproduced: 0,
      deterministic: false,
      reason,
    });
    unverifiedFindings.push({
      ...finding,
      id: candidateId,
      profileId: options.invariantProfile?.id ?? null,
      profileRevision: options.invariantProfile?.revision ?? null,
      profileHash: options.invariantProfile?.hash ?? null,
      evidence: [],
      reproduction: {
        attempts: 0,
        reproduced: 0,
        deterministic: false,
        outcome: "unverified",
        reason,
      },
    });
    recordLegacyLedger(ledgerValue, options, finding, candidateId, reason);
  }
  return outcomes;
}

interface RefereeAssembly {
  readonly options: RefereeOptions;
  readonly runtimeBlocked: boolean;
  readonly deadline: DeadlineView;
  readonly budget: { exhausted: boolean; deadlineReached?: boolean };
  readonly ledger: CandidateLedger;
  readonly claimOutcomes: readonly ClaimOutcome[];
  readonly candidateEvaluations: readonly CandidateEvaluation[];
}

function findingList(
  evaluations: readonly CandidateEvaluation[],
  outcome: "confirmed" | "unverified",
): Finding[] {
  assert(outcome === "confirmed" || outcome === "unverified", "finding list outcome valid");
  const findings: Finding[] = [];
  for (const evaluation of evaluations) {
    if (evaluation.outcome.outcome === outcome && evaluation.finding !== null) {
      findings.push(evaluation.finding);
    }
  }
  assert(findings.length <= evaluations.length, "findings cannot exceed evaluations");
  return findings;
}

interface RefereeCoverage {
  readonly requiredClaimsTotal: number;
  readonly requiredClaimsPassed: number;
  readonly requiredClaimsFailed: number;
  readonly requiredClaimsBlocked: number;
  readonly requiredRegressionsTotal: number;
  readonly requiredRegressionsPassed: number;
  readonly coverageMet: boolean;
}

function computeRefereeCoverage(
  options: RefereeOptions,
  claimOutcomes: readonly ClaimOutcome[],
  candidateEvaluations: readonly CandidateEvaluation[],
): RefereeCoverage {
  const requiredClaims = claimOutcomes.filter((claim) => claim.required);
  const requiredClaimsPassed =
    requiredClaims.filter((claim) => claim.outcome === "passed").length;
  const requiredClaimsFailed =
    requiredClaims.filter((claim) => claim.outcome === "failed").length;
  const requiredClaimsBlocked =
    requiredClaims.filter((claim) => claim.outcome === "blocked").length;
  const regressionIds = new Set(
    (options.regressionScenarios ?? []).map((scenario) => scenario.id),
  );
  const regressionOutcomes = candidateEvaluations
    .map((evaluation) => evaluation.outcome)
    .filter((outcome) => regressionIds.has(outcome.candidateId));
  assert(
    regressionOutcomes.length === regressionIds.size,
    "every regression scenario must have one outcome",
  );
  const requiredRegressionsTotal = regressionOutcomes.length;
  const requiredRegressionsPassed = regressionOutcomes.filter(
    (outcome) => outcome.outcome === "passed",
  ).length;
  const claimsCovered = requiredClaims.every((claim) => claim.outcome === "passed");
  const regressionsCovered = regressionOutcomes.every(
    (outcome) => outcome.outcome === "passed",
  );
  const coverageMet =
    (requiredClaims.length > 0 || requiredRegressionsTotal > 0) &&
    claimsCovered &&
    regressionsCovered;
  assert(requiredClaimsPassed <= requiredClaims.length, "claim coverage must be bounded");
  assert(
    requiredRegressionsPassed <= requiredRegressionsTotal,
    "regression coverage must be bounded",
  );
  return {
    requiredClaimsTotal: requiredClaims.length,
    requiredClaimsPassed,
    requiredClaimsFailed,
    requiredClaimsBlocked,
    requiredRegressionsTotal,
    requiredRegressionsPassed,
    coverageMet,
  };
}

function assembleReferee(assembly: RefereeAssembly): RefereeResult {
  const {
    options, runtimeBlocked, budget, claimOutcomes, candidateEvaluations,
  } = assembly;
  const ledgerValue = { value: assembly.ledger };
  const confirmed = findingList(candidateEvaluations, "confirmed");
  const unverifiedFindings = findingList(candidateEvaluations, "unverified");
  const legacyOutcomes = mergeLegacyFindings(
    options, candidateEvaluations, unverifiedFindings, ledgerValue,
  );
  const coverage = computeRefereeCoverage(options, claimOutcomes, candidateEvaluations);
  const detectorIssues = detectorIssueCount(options.detectors);
  const disprovedCandidates = candidateEvaluations.filter((evaluation) =>
    evaluation.outcome.outcome === "disproved"
  ).length;
  const rejectedCandidates = candidateEvaluations.filter((evaluation) =>
    evaluation.outcome.outcome === "rejected"
  ).length;
  const verdict = deriveVerdict({
    mode: options.mode,
    requiredClaimsTotal: coverage.requiredClaimsTotal,
    requiredClaimsPassed: coverage.requiredClaimsPassed,
    requiredClaimsFailed: coverage.requiredClaimsFailed,
    requiredClaimsBlocked: coverage.requiredClaimsBlocked,
    requiredRegressionsTotal: coverage.requiredRegressionsTotal,
    requiredRegressionsPassed: coverage.requiredRegressionsPassed,
    confirmedFindings: confirmed.length,
    unverifiedFindings: unverifiedFindings.length,
    detectorIssues,
    coverageMet: coverage.coverageMet,
    budgetExhausted: budget.exhausted,
    runtimeBlocked,
  });
  const candidateOutcomes = [
    ...candidateEvaluations.map((evaluation) => evaluation.outcome),
    ...legacyOutcomes,
  ];
  assert(candidateOutcomes.length <= MAX_CANDIDATE_FINDINGS * 2, "report bounded");
  const summary = refereeSummary(
    verdict,
    coverage.requiredClaimsTotal,
    coverage.requiredClaimsPassed,
    coverage.requiredRegressionsTotal,
    coverage.requiredRegressionsPassed,
    confirmed.length,
    unverifiedFindings.length,
    detectorIssues,
  );
  const report: RefereeReport = {
    version: 2,
    ledgerVersion: 1,
    mode: options.mode,
    verdict,
    summary,
    claims: claimOutcomes,
    candidates: candidateOutcomes,
    confirmedFindings: confirmed.length,
    unverifiedFindings: unverifiedFindings.length,
    disprovedCandidates,
    rejectedCandidates,
    detectorIssues,
    coverageMet: coverage.coverageMet,
    budgetExhausted: budget.exhausted,
    deadlineReached: budget.deadlineReached === true,
    runtimeBlocked,
  };
  const scenarioJson = buildScenarioArtifact(
    options, report, confirmed, unverifiedFindings, ledgerValue.value,
  );
  writeFileSync(join(options.artifactsDir, "scenario.json"), scenarioJson);
  assert(scenarioJson.length <= MAX_ARTIFACT_CHARS, "written scenario must stay bounded");
  return {
    verdict,
    summary,
    findings: confirmed,
    unverifiedFindings,
    report,
    scenarioJson,
    ledger: ledgerValue.value,
  };
}

export async function runReferee(options: RefereeOptions): Promise<RefereeResult> {
  assert(options.sessionId.length > 0, "referee needs a session id");
  assert(options.artifactsDir.length > 0, "referee needs an artifact directory");
  assert(options.scenario.length <= SCENARIO_STEPS_MAX, "referee scenario must stay bounded");
  assert(options.candidates.length <= MAX_CANDIDATE_FINDINGS, "referee candidates bounded");
  assert(
    (options.regressionScenarios ?? []).length <= MAX_REGRESSION_SCENARIOS,
    "referee regressions must stay bounded",
  );
  if (options.targetLease !== undefined && options.targetLease !== null) {
    assert(options.targetLease.mode === "post-exploration-sequential" ||
      options.targetLease.mode === "isolated-clone", "target lease mode must be valid");
  }
  const timeoutMs = options.timeoutMs ?? REFEREE_TIMEOUT_MS;
  assert(
    Number.isInteger(timeoutMs) &&
      timeoutMs >= REFEREE_TIMEOUT_MIN_MS &&
      timeoutMs <= REFEREE_TIMEOUT_MAX_MS,
    "referee timeout must be bounded",
  );
  const deadline = options.deadline ??
    createDeadlineView(PERF_CLOCK, performance.now() + timeoutMs);
  const budget: { exhausted: boolean; deadlineReached?: boolean } = {
    exhausted: options.budgetExhausted,
  };
  const loaded = loadTargetContext(options.target);
  const runtimeBlocked = options.target !== null && loaded.error !== null;
  if (loaded.context !== null && options.targetLease !== undefined &&
    options.targetLease !== null) {
    assertTargetLeaseAllowed(
      verificationTargetCapabilities(loaded.context.manifest),
      options.explorerAttached === true,
      false,
    );
  }
  const claimOutcomes = await evaluateAllClaims(options, loaded.context, deadline, budget);
  const detectorList = detectorCandidates(
    options.candidates,
    options.detectors,
    options.scenario.length,
    options.scenarioOverflow,
  );
  const tasks = buildCandidateTasks(options, detectorList);
  const ledgerSeed = options.ledger === undefined
    ? createCandidateLedger()
    : parseCandidateLedger(options.ledger);
  assert(ledgerSeed !== null, "referee ledger must be valid");
  const ledgerValue = { value: ledgerSeed };
  const candidateEvaluations = await evaluateAllCandidates(
    {
      options,
      context: loaded.context,
      profile: options.profile,
      deadline,
      budget,
      ledger: ledgerValue,
    },
    tasks,
  );
  return assembleReferee({
    options,
    runtimeBlocked,
    deadline,
    budget,
    ledger: ledgerValue.value,
    claimOutcomes,
    candidateEvaluations,
  });
}

function refereeSummary(
  verdict: Verdict,
  requiredTotal: number,
  requiredPassed: number,
  regressionTotal: number,
  regressionPassed: number,
  confirmed: number,
  unverified: number,
  detectorIssues: number,
): string {
  assert(requiredPassed <= requiredTotal, "passed claims cannot exceed required total");
  assert(regressionPassed <= regressionTotal, "passed regressions cannot exceed total");
  assert(confirmed >= 0 && unverified >= 0, "finding counts must be non-negative");
  const text =
    `Referee verdict ${verdict}: ${requiredPassed}/${requiredTotal} required claims passed, ` +
    `${regressionPassed}/${regressionTotal} regressions passed, ` +
    `${confirmed} confirmed findings, ${unverified} unverified, ` +
    `${detectorIssues} detector issues.`;
  assert(text.length > 0 && text.length <= 500, "referee summary must stay bounded");
  return text;
}

function buildScenarioArtifact(
  options: RefereeOptions,
  report: RefereeReport,
  confirmed: readonly Finding[],
  unverified: readonly Finding[],
  ledger: CandidateLedger,
): string {
  const artifact = {
    version: 2,
    sessionId: options.sessionId,
    mode: options.mode,
    target: options.target,
    initial: {
      reset: options.profile?.reset.strategy ?? "fresh",
      scenarioOverflow: options.scenarioOverflow,
    },
    steps: options.scenario,
    candidates: options.candidates.map((candidate) => {
      const { replaySteps: omittedReplaySteps, ...metadata } = candidate;
      void omittedReplaySteps;
      return metadata;
    }),
    ledger,
    regressions: options.regressionScenarios ?? [],
    claims: options.profile?.claims ?? [],
    referee: report,
    findings: confirmed,
    unverified,
  };
  const json = `${JSON.stringify(artifact, null, 2)}\n`;
  assert(json.length <= MAX_ARTIFACT_CHARS, "scenario artifact must stay bounded");
  assert(json.endsWith("\n"), "scenario artifact must end with newline");
  return json;
}
