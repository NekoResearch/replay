import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { BrowserSnapshot } from "../core/browser-snapshot.ts";
import { TargetError } from "../errors.ts";
import { assert, type TargetManifest } from "../manifest.ts";
import { BrowserDriver } from "../server/browser.ts";
import { readInstanceState, type TargetPaths } from "../state.ts";
import { probeHttp, resetTarget, resetTargetSnapshot } from "../target.ts";
import type { BrowserEngine, ShellBackend, ShellCapability } from "./contracts.ts";
import { fetchHttpOracle } from "./http-oracle.ts";
import { requestOfStep, sendHttp, type HttpRequest } from "./http-request.ts";
import {
  emptyDetectors,
  evaluateOracle,
  oracleNeedsBrowser,
  type HttpOracleResponse,
  type OracleEvaluation,
  type OracleSpec,
  type ShellOracleResult,
} from "./oracle.ts";
import { faultRulesFor, type VerificationClaim, type VerificationProfile } from "./profile.ts";
import type { RegressionScenario } from "./regressions.ts";
import { SCENARIO_STEPS_MAX, type ScenarioStep } from "./scenario.ts";
import { startShell } from "./shell-factory.ts";
import {
  buildCheckReport,
  classifyRegression,
  type CheckReport,
  type ClaimOutcome,
  type RegressionOutcome,
} from "./verdict.ts";

export interface CheckLaneOptions {
  readonly paths: TargetPaths;
  readonly manifest: TargetManifest;
  readonly instance: string;
  readonly profile: VerificationProfile | null;
  readonly claims: readonly VerificationClaim[];
  readonly regressions: readonly RegressionScenario[];
  readonly artifactsDir: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly engine?: BrowserEngine;
  readonly shellBackend?: ShellBackend;
  readonly shellEnabled: boolean;
  readonly faultPlan?: string | null;
  readonly proxyUrl?: string | null;
  readonly probeMode?: (mode: string, path: string) => Promise<HttpOracleResponse | null>;
  readonly probeBase?: (path: string) => Promise<HttpOracleResponse | null>;
}

const OUT_OF_TIME = { outcome: "inconclusive", reason: "check time ran out" } as const;

interface Scenario {
  readonly label: string;
  readonly roleId: string | null;
  readonly steps: readonly ScenarioStep[];
  readonly oracle: OracleSpec;
}

interface ScenarioRun {
  readonly outcome: "passed" | "failed" | "blocked" | "inconclusive";
  readonly reason: string;
  readonly evidence: readonly string[];
}

const SCENARIO_TIMEOUT_MS = 180_000;
const RESET_REQUEST_TIMEOUT_MS = 5_000;
const SHELL_TIMEOUT_MS = 30_000;
const CHECKS_MAX = 400;
const ORACLE_POLLS_MAX = 4;
const ORACLE_POLL_MS = 500;
const ROLE_SECRET_CHARS_MAX = 500;

function errorText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  assert(text.length <= 500, "scenario error text must stay bounded");
  return text.length > 0 ? text : "unknown error";
}

async function resetByEndpoint(
  lane: CheckLaneOptions,
  path: string,
  signal: AbortSignal,
): Promise<string> {
  const current = readInstanceState(lane.paths, lane.instance);
  if (current === null) throw new TargetError(`no such target instance: ${lane.instance}`);
  if (current.entryUrl === null) throw new Error("an endpoint reset needs an entry port");
  const url = new URL(path, current.entryUrl);
  assert(url.origin === new URL(current.entryUrl).origin, "reset must stay on the target");
  const response = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(RESET_REQUEST_TIMEOUT_MS)]),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`endpoint reset returned ${response.status}`);
  const health = lane.manifest.health;
  const probe = await probeHttp(`${current.entryUrl}${health.path}`, RESET_REQUEST_TIMEOUT_MS);
  if (probe.status !== health.expectStatus) {
    throw new Error("endpoint reset did not return the target to a healthy state");
  }
  assert(probe.status === health.expectStatus, "a reset target must be healthy");
  return current.entryUrl;
}

async function resetState(lane: CheckLaneOptions, signal: AbortSignal): Promise<string | null> {
  assert(lane.instance.length > 0, "reset needs a target instance");
  signal.throwIfAborted();
  const reset = lane.profile?.reset ?? { strategy: "fresh" as const };
  if (reset.strategy === "endpoint") return resetByEndpoint(lane, reset.path, signal);
  const state = reset.strategy === "snapshot"
    ? await resetTargetSnapshot(lane.paths, lane.manifest, lane.instance, { signal })
    : (await resetTarget(lane.paths, lane.manifest, lane.instance, { signal })).state;
  assert(state.entryUrl !== "", "reset target needs an entry URL");
  return state.entryUrl;
}

function roleSecret(name: string | null): string {
  const value = name === null ? "" : process.env[name] ?? "";
  assert(name === null || name.length > 0, "role secret name must not be empty");
  return value.length <= ROLE_SECRET_CHARS_MAX ? value : "";
}

class ScenarioSession {
  private driver: BrowserDriver | null = null;
  private shell: ShellCapability | null = null;
  private shellCalls = 0;
  private snapshot: BrowserSnapshot | null = null;
  private screenshot: string | null = null;

  constructor(
    private readonly lane: CheckLaneOptions,
    private readonly entryUrl: string | null,
    private readonly dir: string,
    private readonly signal: AbortSignal,
  ) {
    assert(entryUrl === null || entryUrl.startsWith("http"), "an entry URL must be a web address");
    mkdirSync(join(lane.artifactsDir, dir), { recursive: true });
  }

  evidence(): readonly string[] {
    assert(this.dir.length > 0, "scenario evidence needs a directory");
    return this.screenshot === null ? [] : [`${this.dir}/${this.screenshot}`];
  }

  private async browser(): Promise<BrowserDriver> {
    if (this.driver !== null) return this.driver;
    if (this.entryUrl === null) throw new Error("this application has no web page");
    this.driver = new BrowserDriver({
      targetUrl: this.entryUrl,
      artifactsDir: join(this.lane.artifactsDir, this.dir),
      recording: "fast",
      refMode: "position",
      engine: this.lane.engine ?? "chromium",
      faults: faultRulesFor(this.lane.profile, this.lane.faultPlan ?? null),
      signal: this.signal,
    });
    this.snapshot = await this.driver.launch();
    this.screenshot = "steps/0000.jpg";
    assert(this.driver.lifecycleState() === "active", "launched browser must be active");
    return this.driver;
  }

  async login(roleId: string): Promise<string | null> {
    assert(roleId.length > 0, "role login needs a role id");
    const role = this.lane.profile?.roles.find((item) => item.id === roleId);
    if (role === undefined) return `claim role "${roleId}" is not declared`;
    if (role.login === null) return `claim role "${roleId}" has no login flow`;
    const username = roleSecret(role.usernameEnv);
    const password = roleSecret(role.passwordEnv);
    if (username.length === 0 || password.length === 0) {
      return `claim role "${roleId}" credentials are not configured`;
    }
    const auth = await (await this.browser()).login(role.login, { username, password });
    this.snapshot = auth.snapshot ?? this.snapshot;
    return auth.ok ? null : `role "${roleId}": ${auth.error}`;
  }

  async step(step: ScenarioStep, seq: number): Promise<string | null> {
    assert(seq >= 1 && seq <= SCENARIO_STEPS_MAX + 1, "scenario step sequence must be bounded");
    this.signal.throwIfAborted();
    if (step.driver === "shell") {
      const service = step.args["service"];
      const result = await this.exec(
        String(step.args["command"]), typeof service === "string" ? service : null,
        Number(step.args["timeoutMs"] ?? SHELL_TIMEOUT_MS),
      );
      return result.exitCode === -1 ? "shell step was rejected" : null;
    }
    if (step.driver === "http") {
      await this.send(requestOfStep(step.args));
      return null;
    }
    const outcome = await (await this.browser()).execute(step.action, { ...step.args }, seq);
    this.snapshot = outcome.snapshot ?? this.snapshot;
    this.screenshot = outcome.screenshot ?? this.screenshot;
    return outcome.error;
  }

  private async send(request: HttpRequest): Promise<string> {
    if (this.entryUrl === null) throw new Error("this application has no web address");
    assert(request.path.startsWith("/"), "a request needs an absolute path");
    return sendHttp(this.entryUrl, request, this.signal);
  }

  private async exec(
    command: string,
    service: string | null,
    timeoutMs = SHELL_TIMEOUT_MS,
  ): Promise<ShellOracleResult> {
    assert(command.length > 0, "shell command must not be empty");
    if (!this.lane.shellEnabled) throw new Error("the shell is off for this run");
    this.shell ??= startShell({
      ...this.lane,
      artifactsDir: join(this.lane.artifactsDir, this.dir),
      backend: this.lane.shellBackend ?? "target-exec",
    });
    this.shellCalls += 1;
    const args = { command, timeoutMs, ...(service === null ? {} : { service }) };
    const result = await this.shell.execute("exec", args, this.shellCalls, this.signal);
    if (result.exitCode === -1) throw new Error(result.error ?? "shell command was rejected");
    return result;
  }

  private async evaluateOnce(oracle: OracleSpec): Promise<OracleEvaluation> {
    assert(oracle.kind !== "persists_after_reload", "persistence is evaluated in two phases");
    const evaluation = await evaluateOracle(oracle, {
      snapshot: this.snapshot,
      detectors: this.driver?.detectors() ?? emptyDetectors(),
      runShell: (command, service) => this.exec(command, service),
      sendHttp: (request) => this.send(request),
      fetchHttp: async (path) =>
        this.entryUrl === null ? null : fetchHttpOracle(this.entryUrl, path),
      fetchMode: this.lane.probeMode,
      fetchBase: this.lane.probeBase,
    });
    assert(evaluation.reason.length > 0, "oracle evaluation needs a reason");
    return evaluation;
  }

  private async evaluateEventually(oracle: OracleSpec, seq: number): Promise<OracleEvaluation> {
    if (!oracleNeedsBrowser(oracle)) return this.evaluateOnce(oracle);
    const browser = await this.browser();
    let evaluation = await this.evaluateOnce(oracle);
    for (let poll = 1; poll < ORACLE_POLLS_MAX && !evaluation.passed; poll += 1) {
      this.signal.throwIfAborted();
      const fresh = await browser.execute("wait", { ms: ORACLE_POLL_MS }, seq);
      this.snapshot = fresh.snapshot ?? this.snapshot;
      this.screenshot = fresh.screenshot ?? this.screenshot;
      evaluation = await this.evaluateOnce(oracle);
    }
    assert(evaluation.reason.length > 0, "eventual evaluation needs a reason");
    return evaluation;
  }

  async evaluate(oracle: OracleSpec, seq: number): Promise<OracleEvaluation> {
    assert(seq >= 1, "oracle evaluation needs a step sequence");
    if (oracle.kind !== "persists_after_reload") return this.evaluateEventually(oracle, seq);
    const kind = oracle.absent === true ? "text_absent" : "text_present";
    const before = await this.evaluateEventually({ kind, text: oracle.text }, seq);
    if (!before.passed) return { ...before, reason: `before reload: ${before.reason}` };
    const reload = { driver: "browser", action: "reload", args: {}, evidence: [] } as const;
    const error = await this.step(reload, seq);
    if (error !== null) return { passed: false, blocked: true, reason: error };
    const after = await this.evaluateEventually({ kind, text: oracle.text }, seq);
    assert(after.reason.length > 0, "persistence evaluation needs a reason");
    return { ...after, reason: `after reload: ${after.reason}` };
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.driver?.close(), this.shell?.close()]);
    this.driver = null;
    this.shell = null;
    assert(this.driver === null, "closed scenario session must drop its browser");
  }
}

async function replay(session: ScenarioSession, scenario: Scenario): Promise<ScenarioRun> {
  assert(scenario.steps.length <= SCENARIO_STEPS_MAX, "scenario steps must stay bounded");
  const blocked = (reason: string): ScenarioRun =>
    ({ outcome: "blocked", reason, evidence: session.evidence() });
  if (scenario.roleId !== null) {
    const error = await session.login(scenario.roleId);
    if (error !== null) return blocked(error);
  }
  for (const [index, step] of scenario.steps.entries()) {
    if (step.ok === false) continue;
    const error = await session.step(step, index + 1);
    if (error !== null) return blocked(`step ${index + 1} failed: ${error}`);
  }
  const evaluation = await session.evaluate(scenario.oracle, scenario.steps.length + 1);
  if (evaluation.blocked) return blocked(evaluation.reason);
  assert(evaluation.reason.length > 0, "scenario result needs a reason");
  return {
    outcome: evaluation.passed ? "passed" : "failed",
    reason: evaluation.reason,
    evidence: session.evidence(),
  };
}

async function runScenario(
  lane: CheckLaneOptions,
  scenario: Scenario,
  parent: AbortSignal,
): Promise<ScenarioRun> {
  assert(scenario.label.length > 0, "scenario needs a label");
  assert(lane.instance.length > 0, "scenario needs a target instance");
  const signal = AbortSignal.any([parent, AbortSignal.timeout(SCENARIO_TIMEOUT_MS)]);
  let session: ScenarioSession | null = null;
  try {
    const entryUrl = await resetState(lane, signal);
    session = new ScenarioSession(
      lane, lane.proxyUrl ?? entryUrl, `repro/${scenario.label}`, signal,
    );
    const run = await replay(session, scenario);
    return parent.aborted && run.outcome === "blocked" ? { ...run, ...OUT_OF_TIME } : run;
  } catch (error) {
    const evidence = session?.evidence() ?? [];
    if (parent.aborted) return { ...OUT_OF_TIME, evidence };
    const reason = signal.aborted ? "scenario stopped or timed out" : errorText(error);
    return { outcome: "blocked", reason, evidence };
  } finally {
    await session?.close();
  }
}

async function checkClaim(
  lane: CheckLaneOptions,
  claim: VerificationClaim,
  signal: AbortSignal,
): Promise<ClaimOutcome> {
  assert(claim.id.length > 0, "claim needs an id");
  const run = signal.aborted
    ? { ...OUT_OF_TIME, evidence: [] }
    : await runScenario(lane, { ...claim, label: `claim-${claim.id}`, roleId: claim.role }, signal);
  assert(run.reason.length > 0, "claim outcome needs a reason");
  return { claimId: claim.id, title: claim.title, required: claim.required, ...run };
}

async function checkRegression(
  lane: CheckLaneOptions,
  regression: RegressionScenario,
  signal: AbortSignal,
): Promise<RegressionOutcome> {
  const { id, title, severity, steps, oracle } = regression;
  assert(id.length > 0, "a regression needs an id");
  const base = { regressionId: id, title, severity };
  let reproduced = 0;
  let last: ScenarioRun | null = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (signal.aborted) {
      return {
        ...base, outcome: "inconclusive", reproduced, attempts: attempt - 1,
        reason: "check time ran out", evidence: last?.evidence ?? [],
      };
    }
    const label = `${id}-${attempt}`;
    last = await runScenario(lane, { label, roleId: null, steps, oracle }, signal);
    if (last.outcome === "blocked" || last.outcome === "inconclusive") {
      return { ...base, ...last, reproduced, attempts: attempt };
    }
    if (last.outcome === "passed") reproduced += 1;
  }
  assert(last !== null, "a finished regression has a last run");
  assert(reproduced <= 2, "a regression reproduces at most twice");
  return {
    ...base, outcome: classifyRegression(2, reproduced), reproduced, attempts: 2,
    reason: `the bug reproduced in ${reproduced} of 2 attempts: ${last.reason}`,
    evidence: last.evidence,
  };
}

export async function runCheckLane(lane: CheckLaneOptions): Promise<CheckReport> {
  assert(lane.claims.length + lane.regressions.length <= CHECKS_MAX, "checks must stay bounded");
  assert(lane.timeoutMs > 0, "check lane needs a positive timeout");
  const timeout = AbortSignal.timeout(lane.timeoutMs);
  const signal = lane.signal === undefined ? timeout : AbortSignal.any([lane.signal, timeout]);
  const claims: ClaimOutcome[] = [];
  const regressions: RegressionOutcome[] = [];
  for (const claim of lane.claims) claims.push(await checkClaim(lane, claim, signal));
  for (const item of lane.regressions) regressions.push(await checkRegression(lane, item, signal));
  return buildCheckReport(claims, regressions, timeout.aborted);
}
