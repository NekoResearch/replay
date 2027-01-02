import { writeFileSync } from "node:fs";
import { assert } from "../manifest.ts";
import { JOBS_MAX, type JobWork } from "../qa/ledger.ts";
import { SecretMask } from "../qa/secrets.ts";
import { createNotebook, recoverNotebook, viewNotebook, type Notebook } from "../qa/notebook.ts";
import { Mission, missionSchedule, type MissionResult, type MissionState } from "../qa/mission.ts";
import { buildReport, regressionsFrom, type QaReport } from "../qa/report.ts";
import { entryKind } from "../qa/entry-kind.ts";
import { UsageMeter, type UsageTotals } from "../qa/usage.ts";
import { readInstanceState, readManifest, targetPaths } from "../state.ts";
import { isHealthyProbe, probeInstance } from "../target.ts";
import { readTelemetry } from "../telemetry.ts";
import { runCheck, type CheckResult } from "../verifier/check.ts";
import { FaultProxyServer } from "../verifier/fault-proxy.ts";
import type { PauseGate } from "../verifier/human-control.ts";
import {
  resolveFreshVerificationContext,
  type FreshTargetLease,
  type FreshTargetProvisioner,
} from "../verifier/orchestrator.ts";
import {
  faultRulesFor,
  readVerificationProfile,
  withTerminal,
  type VerificationProfile,
} from "../verifier/profile.ts";
import { loadRegressions, upsertRegressions } from "../verifier/regressions.ts";
import { startShell } from "../verifier/shell-factory.ts";
import { createLanguageModel, pricingForModel } from "./providers.ts";
import type { SessionStore } from "./store.ts";
import type {
  Finding,
  SessionCandidateReport,
  SessionRecord,
  SessionRecording,
  SessionVerdict,
} from "./types.ts";

export interface SessionRunOptions {
  readonly store: SessionStore;
  readonly provisioner: FreshTargetProvisioner;
  readonly signal: AbortSignal;
  readonly gate: PauseGate;
  readonly emit: (type: string, data: Record<string, unknown>) => void;
  readonly createModel?: typeof createLanguageModel;
  readonly check?: typeof runCheck;
}

const CANDIDATES_REPORTED_MAX = 30;
const TELEMETRY_EVENTS_MAX = 2_000;
const RECORDINGS_MAX = 400;
const PROBE_TIMEOUT_MS = 5_000;
const CHECK_TIMEOUT_MIN_MS = 1_000;
const CHECK_TIMEOUT_MAX_MS = 3_600_000;

export function errorText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
  assert(text.length <= 1_000, "session error text must stay bounded");
  return text.length > 0 ? text : "unknown error";
}

export function readMissionState(store: SessionStore, id: string): MissionState | null {
  const raw = store.readAgentState(id) as Partial<MissionState> | null;
  const notebook = raw?.notebook;
  if (notebook?.version !== 1 || !Array.isArray(notebook.charters)) return null;
  assert(Array.isArray(notebook.suspicions), "a stored notebook needs suspicions");
  assert(id.length > 0, "a stored notebook belongs to a session");
  const secrets = Array.isArray(raw?.secrets) ? raw.secrets : [];
  const login = raw?.login ?? null;
  return { notebook, login, signedIn: login !== null && raw?.signedIn === true, secrets };
}

export function candidateReport(report: QaReport): SessionCandidateReport {
  const all = [...report.confirmed, ...report.unverified];
  const submitted = all.slice(0, CANDIDATES_REPORTED_MAX).map((finding) => {
    const confirmed = finding.status === "confirmed";
    return {
      id: finding.id,
      status: confirmed ? "confirmed" as const : "unverified" as const,
      title: finding.title,
      severity: finding.severity,
      expected: finding.expected,
      actual: finding.actual,
      steps: finding.steps,
      occurrenceCount: finding.occurrences,
      limitations: confirmed ? [] : [finding.reason],
    };
  });
  assert(submitted.length <= all.length, "submitted findings are a subset");
  assert(submitted.every((entry) => entry.title.length > 0), "submitted findings need titles");
  return { submitted, omitted: all.length - submitted.length };
}

export function sessionVerdict(
  report: QaReport,
  checks: CheckResult | null,
  end: MissionResult["end"],
): SessionVerdict {
  assert(end.length > 0, "a verdict needs a mission end");
  if (report.confirmed.length > 0 || checks?.verdict === "failed") return "failed";
  if (end === "target_unavailable" || checks?.verdict === "blocked") return "blocked";
  const explored = end === "completed" || end === "deadline";
  const passed = explored && checks?.verdict === "passed" && report.unverified.length === 0;
  assert(!passed || report.confirmed.length === 0, "a passed session has no findings");
  return passed ? "passed" : "inconclusive";
}

function countText(count: number, singular: string, plural = `${singular}s`): string {
  assert(count >= 0, "a count must be non-negative");
  assert(singular.length > 0, "a count needs a noun");
  return `${count} ${count === 1 ? singular : plural}`;
}

function summarize(notebook: Notebook, report: QaReport, checks: CheckResult | null): string {
  const done = notebook.charters.filter((charter) => charter.status === "done").length;
  const parts = [
    `${done} of ${countText(notebook.charters.length, "charter")} finished`,
    countText(report.confirmed.length, "confirmed defect"),
    `${report.unverified.length} unverified`,
    `${report.dismissed.length} dismissed`,
  ];
  assert(done <= notebook.charters.length, "finished charters are a subset");
  assert(parts.length === 4, "a summary has four counts");
  return `${parts.join(", ")}.${checks === null ? "" : ` Checks: ${checks.summary}`}`;
}

class SessionRun {
  private record: SessionRecord;
  private lease: FreshTargetLease | null = null;
  private proxy: FaultProxyServer | null = null;
  private readonly recordings: SessionRecording[];

  constructor(record: SessionRecord, private readonly options: SessionRunOptions) {
    assert(record.id.length > 0, "a session run needs an id");
    assert(record.instruction.length > 0, "a session run needs an instruction");
    this.record = { ...record, status: "running" };
    this.recordings = [...record.artifacts.recordings];
  }

  private update(change: Partial<SessionRecord>): void {
    this.record = { ...this.record, ...change };
    assert(this.record.id.length > 0, "an updated session keeps its id");
    this.options.store.writeMeta(this.record);
    assert(this.record.stepCount >= 0, "session steps must be non-negative");
  }

  private onMissionEvent(type: string, data: Record<string, unknown>): void {
    assert(type.length > 0, "a mission event needs a type");
    if (type === "usage") this.update({ usage: data as unknown as UsageTotals });
    if (type === "recording" && this.recordings.length < RECORDINGS_MAX) {
      this.recordings.push(data as unknown as SessionRecording);
      this.update({ artifacts: { ...this.record.artifacts, recordings: [...this.recordings] } });
    }
    const jobs = this.record.jobs ?? [];
    if (type === "job" && data["work"] !== undefined && jobs.length < JOBS_MAX) {
      this.update({ jobs: [...jobs, data["work"] as JobWork] });
    }
    if (type === "step") {
      const seq = this.record.stepCount + 1;
      this.record = { ...this.record, stepCount: seq };
      return this.options.emit(type, { seq, ...data });
    }
    assert(this.recordings.length <= RECORDINGS_MAX, "recordings must stay bounded");
    this.options.emit(type, data);
  }

  private async provision(): Promise<void> {
    const { verification, targetRoot, id } = this.record;
    if (verification?.freshTargets !== true) return;
    assert(targetRoot !== null, "a fresh target needs a root");
    const context = await resolveFreshVerificationContext(
      targetRoot, verification.revision, verification.mode,
    );
    this.lease = await this.options.provisioner.provision(id, context, this.options.signal);
    const { binding } = this.lease;
    this.update({
      targetUrl: binding.entryUrl ?? "", targetInstance: binding.instance, targetBinding: binding,
    });
    this.options.emit("target.binding", { ...binding });
    assert(this.record.targetInstance === binding.instance, "a fresh target must be bound");
  }

  private async entryUrl(profile: VerificationProfile | null): Promise<string | null> {
    if (this.record.targetUrl.length === 0) return null;
    assert(this.record.targetUrl.startsWith("http"), "a target URL is a web address");
    if (profile === null || profile.proxyFaults.length === 0) return this.record.targetUrl;
    this.proxy = new FaultProxyServer({
      targetUrl: this.record.targetUrl,
      rules: profile.proxyFaults,
      onLog: (entry) => this.options.emit("log", { channel: "proxy_fault", data: { ...entry } }),
    });
    const url = await this.proxy.start();
    assert(url.startsWith("http"), "the fault proxy must return a URL");
    return url;
  }

  private shell(profile: VerificationProfile | null) {
    const { targetRoot, targetInstance, verification } = this.record;
    const hasPage = this.record.targetUrl.length > 0;
    const wanted = verification?.driverConfig.shell.enabled ??
      (this.record.arm === "black-box" && hasPage ? false : null);
    const available = profile?.shell.enabled === true && targetRoot !== null &&
      targetInstance !== null;
    if (wanted === true && !available) {
      throw new Error("shell was requested but the target profile does not enable it");
    }
    if (!hasPage && (wanted === false || !available)) {
      throw new Error("this application has no web page, so it can only be tested in a terminal");
    }
    if (wanted === false || !available) return null;
    assert(profile !== null, "an available shell has a profile");
    const paths = targetPaths(targetRoot);
    const manifest = readManifest(paths);
    const backend = verification?.driverConfig.shell.driver ?? "target-exec";
    assert(targetInstance.length > 0, "an available shell has an instance");
    return (artifactsDir: string) =>
      startShell({ paths, manifest, instance: targetInstance, profile, artifactsDir, backend });
  }

  private profile(): VerificationProfile | null {
    const { targetRoot, targetUrl } = this.record;
    if (targetRoot === null) return null;
    assert(targetRoot.length > 0, "a target root must not be empty");
    const profile = readVerificationProfile(targetRoot);
    if (targetUrl.length > 0) return profile;
    const opened = withTerminal(profile, readManifest(targetPaths(targetRoot)));
    assert(opened !== null, "an application without an address has a terminal");
    return opened;
  }

  private async isAlive(): Promise<boolean> {
    const { targetRoot, targetInstance } = this.record;
    if (targetRoot === null || targetInstance === null) return true;
    const paths = targetPaths(targetRoot);
    const state = readInstanceState(paths, targetInstance);
    assert(PROBE_TIMEOUT_MS > 0, "a probe needs time");
    if (state === null) return false;
    const manifest = readManifest(paths);
    return isHealthyProbe(await probeInstance(state, manifest, PROBE_TIMEOUT_MS), manifest);
  }

  private commandServices(shell: unknown, profile: VerificationProfile | null): string[] {
    if (shell === null || profile === null) return [];
    const { allowedServices, defaultService } = profile.shell;
    assert(defaultService !== null, "an available shell has a default service");
    assert(allowedServices.includes(defaultService), "the default service must be allowed");
    return [defaultService, ...allowedServices.filter((name) => name !== defaultService)];
  }

  private async explore(): Promise<MissionResult> {
    const { store, signal, gate, emit, createModel = createLanguageModel } = this.options;
    const { id, verification, maxTokens, maxCostUsd } = this.record;
    const saved = readMissionState(store, id);
    const profile = this.profile();
    const deadlineAtMs = this.record.deadlineAtMs ?? Date.now() + this.record.timeBudgetMs;
    this.update({ deadlineAtMs });
    const usage = new UsageMeter(
      pricingForModel(this.record.model), { tokens: maxTokens, costUsd: maxCostUsd },
      this.record.usage,
    );
    const targetUrl = await this.entryUrl(profile);
    const shell = this.shell(profile);
    assert(deadlineAtMs > 0, "a mission needs a deadline");
    const mission = new Mission({
      brief: {
        instruction: this.record.instruction, targetUrl, arm: this.record.arm,
        source: this.record.source, services: this.commandServices(shell, profile),
        isApi: targetUrl !== null && await entryKind(targetUrl) === "api",
      },
      state: {
        notebook: saved === null ? createNotebook() : recoverNotebook(saved.notebook),
        login: this.lease === null ? saved?.login ?? null : null,
        signedIn: this.lease === null && saved?.signedIn === true,
        secrets: saved?.secrets ?? [],
      },
      session: { model: createModel(this.record.model, id), usage, acceptsImages: true },
      artifactsDir: store.artifactsDir(id),
      parallel: this.record.parallel,
      schedule: missionSchedule(this.record.timeBudgetMs, deadlineAtMs),
      signal,
      recording: this.record.recording,
      engine: verification?.driverConfig.browser.engine ?? "chromium",
      faults: faultRulesFor(profile, verification?.driverConfig.faults.plan ?? null),
      shell,
      isAlive: () => this.isAlive(),
      beforeTurn: (jobSignal) => gate.waitIfPaused(jobSignal),
      onState: (state) => store.writeAgentState(id, state),
      onEvent: (type, data) => this.onMissionEvent(type, data),
      confirmsElsewhere: this.record.confirmsElsewhere === true,
    });
    emit("mission", { deadlineAtMs, parallel: this.record.parallel, resumed: saved !== null });
    return mission.run();
  }

  private async runChecks(signal: AbortSignal): Promise<CheckResult | null> {
    const { targetRoot, verification, runsChecks, timeBudgetMs } = this.record;
    if (!runsChecks || targetRoot === null || verification === null) return null;
    const claims = readVerificationProfile(targetRoot)?.claims ?? [];
    if (claims.length + loadRegressions(targetRoot).length === 0) return null;
    const timeoutMs = Math.min(timeBudgetMs, CHECK_TIMEOUT_MAX_MS);
    assert(timeoutMs >= CHECK_TIMEOUT_MIN_MS, "checks need time to run");
    const result = await (this.options.check ?? runCheck)({
      root: targetRoot,
      mode: verification.mode,
      base: verification.base,
      browserEngine: verification.driverConfig.browser.engine,
      shellBackend: verification.driverConfig.shell.driver,
      shellEnabled: verification.driverConfig.shell.enabled !== false,
      faultPlan: verification.driverConfig.faults.plan,
      artifactsDir: this.options.store.artifactPath(this.record.id, "checks"),
      instance: `ck-${this.record.id}`,
      timeoutMs,
      signal,
    });
    this.options.emit("checks", { verdict: result.verdict, summary: result.summary });
    assert(result.verdict.length > 0, "checks need a verdict");
    return result;
  }

  private saveTelemetry(): string | null {
    const { id, targetRoot, targetInstance, startedAt } = this.record;
    if (targetRoot === null || targetInstance === null) return null;
    const file = "telemetry.json";
    try {
      const paths = targetPaths(targetRoot);
      const telemetry = readTelemetry(paths, readManifest(paths), targetInstance, {
        service: null, kind: null, sinceMs: startedAt, limit: TELEMETRY_EVENTS_MAX,
      });
      writeFileSync(this.options.store.artifactPath(id, file), JSON.stringify(telemetry));
      return file;
    } catch (error) {
      this.options.emit("log", { channel: "telemetry", data: { error: errorText(error) } });
      return null;
    }
  }

  private saveRegressions(notebook: Notebook, secrets: SecretMask): void {
    const { id, targetRoot, verification } = this.record;
    if (targetRoot === null) return;
    const all = regressionsFrom(notebook, id, verification?.revision ?? null);
    const found = all.filter(({ steps, oracle }) => !secrets.isIn([steps, oracle]));
    if (found.length < all.length) {
      const reason = `${all.length - found.length} not saved: they contain a typed secret`;
      this.options.emit("log", { channel: "regressions", data: { reason } });
    }
    assert(found.length <= notebook.suspicions.length, "regressions come from suspicions");
    try {
      if (found.length > 0) upsertRegressions(targetRoot, found);
    } catch (error) {
      this.options.emit("log", { channel: "regressions", data: { error: errorText(error) } });
    }
  }

  private conclude(result: MissionResult, checks: CheckResult | null): void {
    const secrets = new SecretMask(result.state.secrets);
    const notebook = secrets.hideNotebook(result.state.notebook);
    const report = buildReport(notebook, result.groups);
    const listed = (findings: readonly Finding[]): readonly Finding[] => findings.slice(0, 96);
    this.update({
      findings: listed(report.confirmed),
      unverifiedFindings: listed(report.unverified),
      dismissedFindings: listed(report.dismissed),
      checks,
      duplicates: result.groups,
      charters: notebook.charters.map(({ id, area, origin, status }) =>
        ({ id, area, origin, status })),
      candidateReport: candidateReport(report),
      verdict: sessionVerdict(report, checks, result.end),
      summary: summarize(notebook, report, checks),
    });
    writeFileSync(
      this.options.store.artifactPath(this.record.id, "report.json"),
      `${JSON.stringify({ ...report, checks, notebook: viewNotebook(notebook) }, null, 2)}\n`,
      { mode: 0o600 },
    );
    this.saveRegressions(notebook, secrets);
    assert(this.record.summary !== null, "a concluded session has a summary");
    assert(this.record.candidateReport !== null, "a concluded session has a report");
  }

  private isFailed({ end, state }: MissionResult): boolean {
    assert(end.length > 0, "a finished mission has an end");
    assert(state.notebook.version === 1, "a finished mission has a notebook");
    return end === "provider" || end === "survey_failed" || state.notebook.charters.length === 0;
  }

  private async work(): Promise<void> {
    const { signal } = this.options;
    const halt = new AbortController();
    const checks = this.runChecks(AbortSignal.any([signal, halt.signal]))
      .catch((error: unknown) => ({ error: errorText(error) }));
    let result: MissionResult;
    try {
      signal.throwIfAborted();
      await this.provision();
      result = await this.explore();
      if (this.isFailed(result)) halt.abort();
    } catch (error) {
      halt.abort();
      await checks;
      throw error;
    } finally {
      await this.release();
    }
    const checked = await checks;
    const failedCheck = checked !== null && "error" in checked ? checked.error : null;
    this.conclude(result, checked !== null && "error" in checked ? null : checked);
    const failed = this.isFailed(result);
    const completed = result.end === "deadline" ? "completed_deadline" : "completed";
    const status = failed ? "failed" : completed;
    const detail = result.detail === null
      ? null : new SecretMask(result.state.secrets).hide(result.detail);
    const reasons = { deadline: "deadline", budget: "token_budget" } as const;
    this.update({
      status,
      completionReason: result.end in reasons
        ? reasons[result.end as keyof typeof reasons]
        : failed ? null : "completed",
      failureKind: failed || result.end === "target_unavailable" ? result.end : null,
      error: detail ?? (failedCheck === null ? null : `checks: ${failedCheck}`),
    });
    assert(this.record.status !== "running", "finished work must settle the status");
  }

  private async release(): Promise<void> {
    const telemetry = this.saveTelemetry();
    this.record = {
      ...this.record,
      artifacts: { ...this.record.artifacts, telemetry },
    };
    const releases = await Promise.allSettled([this.proxy?.close(), this.lease?.release()]);
    for (const item of releases) {
      if (item.status === "fulfilled") continue;
      this.options.emit("log", { channel: "cleanup", data: { error: errorText(item.reason) } });
    }
    this.proxy = null;
    this.lease = null;
    assert(releases.length === 2, "a session releases its proxy and target");
  }

  async run(): Promise<SessionRecord> {
    this.update({});
    this.options.emit("session.status", { status: "running" });
    try {
      await this.work();
    } catch (error) {
      this.update({
        status: "failed", failureKind: "session_error", error: errorText(error),
        verdict: this.record.verdict === "unknown" ? "inconclusive" : this.record.verdict,
      });
    }
    if (this.options.signal.aborted) {
      this.update({ status: "stopped", error: "Stopped by user", failureKind: null });
    }
    const report = this.record.candidateReport === null ? null : "report.json";
    const finishedAt = Date.now();
    this.update({
      artifacts: { ...this.record.artifacts, report },
      finishedAt,
      durationMs: Math.max(0, finishedAt - this.record.startedAt),
    });
    assert(this.record.finishedAt !== null, "a finished session has an end time");
    assert(this.lease === null, "a finished session holds no target");
    return this.record;
  }
}

export function runSession(
  record: SessionRecord,
  options: SessionRunOptions,
): Promise<SessionRecord> {
  assert(record.finishedAt === null, "a finished session cannot run again");
  assert(record.model.length > 0, "a session run needs a model");
  return new SessionRun(record, options).run();
}
