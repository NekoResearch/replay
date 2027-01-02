import { join } from "node:path";
import type { BrowserSnapshot } from "../core/browser-snapshot.ts";
import { assert } from "../manifest.ts";
import { BrowserDriver, type StorageState } from "../server/browser.ts";
import type { BrowserEngine, ShellCapability } from "../verifier/contracts.ts";
import type { OracleSpec } from "../verifier/oracle.ts";
import type { FaultRule } from "../verifier/profile.ts";
import type { ScenarioStep } from "../verifier/scenario.ts";
import {
  addCharters,
  addSuspicion,
  charterDraftSchema,
  charterRoom,
  countReplan,
  finishCharter,
  interruptCharter,
  nextCharter,
  nextSuspicion,
  recordReproduction,
  REPLANS_MAX,
  startCharter,
  filedSuspicionSchema,
  type Charter,
  type CharterDraft,
  type CharterOrigin,
  type Notebook,
  type Reproduction,
  type Suspicion,
  type SuspicionDraft,
} from "./notebook.ts";
import { JobMeter, JOBS_MAX } from "./ledger.ts";
import {
  addChartersSchema,
  editorPrompt,
  finishCharterSchema,
  finishPlanningSchema,
  finishSurveySchema,
  groupsSchema,
  investigatorPrompt,
  plannerPrompt,
  reproducerPrompt,
  ROLE_LIMITS,
  surveyorPrompt,
  verdictReason,
  verdictSchema,
  type MissionBrief,
  type RoleName,
  type RolePrompt,
  type Verdict,
} from "./roles.ts";
import { provenOutputCheck, type ProvenCheck } from "./output-check.ts";
import { LoginWatch } from "./login-watch.ts";
import { pageCheckProblem } from "./page-check.ts";
import { SecretMask } from "./secrets.ts";
import { renderPage, sourceTools, Toolbox, type StepEvent } from "./tools.ts";
import {
  FatalModelError,
  runTurnLoop,
  type AgentTool,
  type SessionModel,
  type TurnLoopEnd,
} from "./turn-loop.ts";

export interface MissionState {
  readonly notebook: Notebook;
  readonly login: StorageState | null;
  readonly signedIn: boolean;
  readonly secrets: readonly string[];
}

export interface MissionOptions {
  readonly brief: MissionBrief;
  readonly state: MissionState;
  readonly session: SessionModel;
  readonly artifactsDir: string;
  readonly parallel: number;
  readonly schedule: MissionSchedule;
  readonly signal: AbortSignal;
  readonly recording: "full" | "fast";
  readonly keepsTimeline?: boolean;
  readonly engine: BrowserEngine;
  readonly faults: readonly FaultRule[];
  readonly shell: ((artifactsDir: string) => ShellCapability) | null;
  readonly beforeTurn: (signal: AbortSignal) => Promise<void>;
  readonly onState: (state: MissionState) => void;
  readonly onEvent: (type: string, data: Record<string, unknown>) => void;
  readonly isAlive?: () => Promise<boolean>;
  readonly retryDelayMs?: number;
  readonly confirmsElsewhere?: boolean;
}

export type MissionEnd =
  | "completed"
  | "deadline"
  | "budget"
  | "target_unavailable"
  | "provider"
  | "survey_failed";

export interface MissionResult {
  readonly end: MissionEnd;
  readonly detail: string | null;
  readonly state: MissionState;
  readonly groups: readonly (readonly string[])[];
}

export interface MissionSchedule {
  readonly surveyMs: number;
  readonly charterStopAtMs: number;
  readonly finalizeAtMs: number;
  readonly deadlineAtMs: number;
}

interface Job {
  readonly id: string;
  readonly role: RoleName;
  readonly subject: string | null;
  readonly run: (job: Job) => Promise<void>;
}

const SURVEY_ATTEMPTS_MAX = 2;
const SURVEY_BUDGET_RATIO = 0.15;
const JOB_FAILURES_MAX = 2;
const UNHEALTHY_PROBES_MAX = 3;
const FOLLOW_UPS_PER_CHARTER = 2;
const CHARTERS_PER_WORKER = 4;
const FINALIZE_MARGIN_MS = 3_000;
const PROBE_TIMEOUT_MS = 4_000;

function clamp(value: number, min: number, max: number): number {
  assert(min <= max, "clamp bounds must be ordered");
  assert(Number.isFinite(value), "clamp needs a finite value");
  return Math.max(min, Math.min(max, value));
}

export function missionSchedule(budgetMs: number, deadlineAtMs: number): MissionSchedule {
  assert(budgetMs > 0, "mission budget must be positive");
  const finalizeAtMs = deadlineAtMs - clamp(budgetMs * 0.03, 10_000, 60_000);
  const charterStopAtMs = deadlineAtMs - Math.max(budgetMs * 0.15, 60_000);
  assert(charterStopAtMs <= finalizeAtMs, "charters stop before finalising starts");
  const surveyMs = clamp(
    budgetMs * SURVEY_BUDGET_RATIO, 60_000, ROLE_LIMITS.surveyor.timeoutMs,
  );
  return { surveyMs, charterStopAtMs, finalizeAtMs, deadlineAtMs };
}

function signalAt(atMs: number): AbortSignal {
  const waitMs = Math.ceil(atMs - Date.now());
  assert(waitMs < 2 ** 31, "a deadline must fit in one timer");
  return waitMs <= 0 ? AbortSignal.abort() : AbortSignal.timeout(waitMs);
}

function errorText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  assert(text.length <= 500, "mission error text must stay bounded");
  return text.length > 0 ? text : "unknown error";
}

async function isAnswering(url: string): Promise<boolean> {
  assert(url.startsWith("http"), "a health probe needs an HTTP URL");
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "manual",
    });
    await response.body?.cancel();
    return ![502, 503, 504].includes(response.status);
  } catch {
    return false;
  }
}

function claimText(claim: Suspicion): string {
  assert(claim.title.length > 0, "a claim has a title");
  return [claim.title, claim.expected, claim.actual, ...claim.steps].join("\n");
}

function openStart(browser: BrowserDriver | null): ScenarioStep[] {
  if (browser === null) return [];
  const { pathname, search, hash } = new URL(browser.targetUrl);
  const url = `${pathname}${search}${hash}`;
  assert(url.startsWith("/"), "a scenario opens a path of the target");
  return [{ driver: "browser", action: "navigate", args: { url }, evidence: [] }];
}

export class Mission {
  private state: MissionState;
  private readonly secrets: SecretMask;
  private readonly work: AbortSignal;
  private readonly windDown: AbortSignal;
  private readonly halt = new AbortController();
  private readonly busy = new Set<string>();
  private readonly failures = new Map<string, number>();
  private readonly meters = new Map<string, JobMeter>();
  private wake: () => void = () => undefined;
  private halted: { readonly end: MissionEnd; readonly detail: string } | null = null;
  private surveys = 0;
  private plannerDry = false;
  private unhealthyProbes = 0;
  private jobsStarted = 0;
  private lastError: string | null = null;

  constructor(private readonly options: MissionOptions) {
    const { parallel, schedule, signal } = options;
    assert(parallel >= 1 && parallel <= 8, "parallel workers must be in [1, 8]");
    assert(schedule.finalizeAtMs <= schedule.deadlineAtMs, "finalising fits the deadline");
    if (options.state.signedIn) assert(options.state.login !== null, "a login is kept to use it");
    this.state = options.state;
    this.secrets = new SecretMask(options.state.secrets);
    this.windDown = signalAt(schedule.charterStopAtMs);
    this.work = AbortSignal.any([
      signal, this.halt.signal, signalAt(schedule.finalizeAtMs),
    ]);
  }

  private get notebook(): Notebook {
    assert(this.state.notebook.version === 1, "mission notebook version must be 1");
    return this.state.notebook;
  }

  private save(change: Partial<MissionState>, reason: string): void {
    assert(reason.length > 0, "a state change needs a reason");
    this.state = { ...this.state, ...change };
    this.options.onState(this.state);
    this.emit("notebook", { reason });
    this.wake();
    assert(this.state.notebook.version === 1, "saved notebook version must be 1");
  }

  private emit(type: string, data: Record<string, unknown>): void {
    assert(type.length > 0, "an event needs a type");
    this.options.onEvent(type, this.secrets.hideEvent(data));
  }

  private rememberSecret(secret: string): void {
    assert(typeof secret === "string", "a remembered secret must be text");
    if (secret.trim().length === 0 || this.secrets.values.includes(secret)) return;
    this.secrets.add(secret);
    this.state = { ...this.state, secrets: this.secrets.values };
    this.options.onState(this.state);
    assert(this.state.secrets.length > 0, "a remembered secret must be saved");
  }

  private stop(end: MissionEnd, detail: string): void {
    assert(detail.length > 0, "stopping a mission needs a reason");
    this.halted ??= { end, detail };
    this.halt.abort();
    assert(this.halt.signal.aborted, "a stopped mission must abort its work");
  }

  private nextJob(): Job | null {
    const notebook = this.notebook;
    assert(this.busy.size <= this.options.parallel, "busy workers must stay bounded");
    if (notebook.surfaces === null && !this.busy.has("survey") &&
      this.surveys < SURVEY_ATTEMPTS_MAX) {
      this.surveys += 1;
      return { id: "survey", role: "surveyor", subject: null, run: (job) => this.survey(job) };
    }
    const exploring = !this.windDown.aborted;
    const charter = exploring ? nextCharter(notebook) : null;
    const suspicion = this.options.confirmsElsewhere === true
      ? null : nextSuspicion(notebook, this.busy);
    const reproducing = [...this.busy].filter((id) => id.startsWith("S")).length;
    const keepOneExploring = charter !== null && this.options.parallel > 1 &&
      reproducing >= this.options.parallel - 1;
    if (suspicion !== null && !keepOneExploring) {
      return {
        id: suspicion.id, role: "reproducer", subject: suspicion.id,
        run: (job) => this.reproduce(job, suspicion),
      };
    }
    if (charter !== null) {
      return {
        id: charter.id, role: "investigator", subject: charter.id,
        run: (job) => this.investigate(job, charter),
      };
    }
    return exploring ? this.planningJob() : null;
  }

  private planningJob(): Job | null {
    const { charters, replans, surfaces } = this.notebook;
    const queued = charters.some((charter) => charter.status === "queued");
    assert(replans <= REPLANS_MAX, "replans must stay bounded");
    if (surfaces === null || charters.length === 0 || queued || this.plannerDry) return null;
    if (this.busy.has("plan") || replans >= REPLANS_MAX) return null;
    return { id: "plan", role: "planner", subject: null, run: (job) => this.plan(job) };
  }

  private async runJob(job: Job): Promise<void> {
    assert(this.busy.has(job.id), "a running job must be marked busy");
    assert(this.busy.size <= this.options.parallel, "running jobs must fit the worker pool");
    const { id, role } = job;
    const meter = new JobMeter(id, role, Date.now());
    this.meters.set(id, meter);
    this.emit("job", { id, role, state: "started" });
    try {
      await job.run(job);
      this.emit("job", { id, role, state: "finished", work: meter.end("finished", Date.now()) });
    } catch (error) {
      this.lastError = errorText(error);
      const work = meter.end("failed", Date.now());
      this.emit("job", { id, role, state: "failed", error: this.lastError, work });
      if (error instanceof FatalModelError) this.stop(error.kind, error.message);
      if (!this.work.aborted) await this.checkTarget();
    } finally {
      this.busy.delete(job.id);
      this.meters.delete(job.id);
      this.wake();
    }
    assert(!this.busy.has(job.id), "a finished job must release its worker");
  }

  private async isTargetAlive(): Promise<boolean> {
    const { brief, isAlive } = this.options;
    if (brief.targetUrl !== null) return isAnswering(brief.targetUrl);
    assert(brief.targetUrl === null, "only a target without an address is checked another way");
    return await isAlive?.() ?? true;
  }

  private async checkTarget(): Promise<void> {
    const healthy = await this.isTargetAlive();
    this.unhealthyProbes = healthy ? 0 : this.unhealthyProbes + 1;
    assert(this.unhealthyProbes <= UNHEALTHY_PROBES_MAX + this.options.parallel, "probes bounded");
    if (this.unhealthyProbes >= UNHEALTHY_PROBES_MAX) {
      this.stop("target_unavailable", "the target stopped answering");
    }
  }

  async run(): Promise<MissionResult> {
    const running = new Set<Promise<void>>();
    while (this.jobsStarted < JOBS_MAX && !this.work.aborted) {
      const changed = new Promise<void>((done) => { this.wake = done; });
      const job = running.size < this.options.parallel ? this.nextJob() : null;
      if (job !== null) {
        this.jobsStarted += 1;
        this.busy.add(job.id);
        const task = this.runJob(job).finally(() => running.delete(task));
        running.add(task);
        continue;
      }
      if (running.size === 0) break;
      await Promise.race([changed, ...running]);
    }
    await Promise.allSettled(running);
    assert(this.jobsStarted <= JOBS_MAX, "jobs per session must stay bounded");
    assert(this.busy.size === 0, "no job may outlive the pool");
    const groups = await this.groupDuplicates();
    return { ...this.ending(), state: this.state, groups };
  }

  private ending(): { readonly end: MissionEnd; readonly detail: string | null } {
    if (this.halted !== null) return this.halted;
    if (this.notebook.charters.length === 0) {
      return { end: "survey_failed", detail: this.lastError ?? "the survey wrote no charters" };
    }
    const late = Date.now() >= this.options.schedule.finalizeAtMs;
    assert(this.busy.size === 0, "a mission ends only when idle");
    return { end: late ? "deadline" : "completed", detail: null };
  }

  private browserFor(
    job: Job,
    login: StorageState | null,
    startPath: string,
    artifactsDir: string,
    signal: AbortSignal,
  ): BrowserDriver | null {
    const { brief, recording, keepsTimeline, engine, faults } = this.options;
    if (brief.targetUrl === null) return null;
    const start = new URL(startPath, brief.targetUrl);
    const target = new URL(brief.targetUrl);
    const targetUrl = start.origin === target.origin ? start.toString() : target.toString();
    assert(targetUrl.startsWith("http"), "a browser opens a web address");
    return new BrowserDriver({
      targetUrl, artifactsDir, recording, keepsTimeline: keepsTimeline === true,
      engine, faults, signal, ...(login === null ? {} : { storageState: login }),
      onLog: (entry) => this.emit("log", { ...entry, job: job.id }),
      onSecret: (secret) => this.rememberSecret(secret),
      hide: (text, isCutOnly) => this.secrets.hide(text, isCutOnly),
    });
  }

  private async withTools(
    job: Job,
    login: StorageState | null,
    startPath: string,
    signal: AbortSignal,
    body: (browser: BrowserDriver | null, toolbox: Toolbox, page: string) => Promise<void>,
  ): Promise<void> {
    const { options } = this;
    const jobDir = `jobs/${job.id}-${Date.now().toString(36)}`;
    const artifactsDir = join(options.artifactsDir, jobDir);
    assert(jobDir.length > 0, "a job needs an artifacts directory");
    const browser = this.browserFor(job, login, startPath, artifactsDir, signal);
    const shell = options.shell;
    assert(browser !== null || shell !== null, "a job needs a browser or a terminal");
    const toolbox = new Toolbox({
      browser, artifactsDir: options.artifactsDir, jobDir, signal,
      shell: shell === null ? null : () => shell(artifactsDir),
      services: options.brief.services ?? [],
      apiUrl: options.brief.isApi === true ? options.brief.targetUrl : null,
      onSecret: (secret) => this.rememberSecret(secret),
      source: job.role === "reproducer" ? null : options.brief.source,
      login: job.role === "surveyor" && browser !== null ? new LoginWatch(browser) : null,
      onStep: (step) => this.emitStep(job, step),
    });
    try {
      if (browser === null && !(await this.isTargetAlive())) {
        throw new Error("the application is not running");
      }
      const first: BrowserSnapshot | null = await browser?.launch() ?? null;
      if (first !== null) toolbox.remember(first);
      await body(browser, toolbox, first === null
        ? "Start in the terminal." : `CURRENT PAGE\n${renderPage(first, null)}`);
      this.unhealthyProbes = 0;
    } finally {
      await Promise.allSettled([toolbox.close()]);
      if (browser !== null) await this.saveRecording(job, browser, jobDir);
    }
  }

  private async saveRecording(job: Job, browser: BrowserDriver, jobDir: string): Promise<void> {
    assert(jobDir.length > 0, "a recording belongs to a job");
    const { video, trace, timeline } = await browser.close();
    const inJob = (file: string | null): string | null =>
      file === null ? null : `${jobDir}/${file}`;
    this.emit("recording", {
      job: job.id, role: job.role, video: inJob(video), trace: inJob(trace),
      timeline: inJob(timeline),
    });
  }

  private emitStep(job: Job, step: StepEvent): void {
    assert(step.action.length > 0, "a step needs an action");
    assert(step.durationMs >= 0, "a step needs a duration");
    this.meters.get(job.id)?.addStep(step.durationMs);
    this.emit("step", { job: job.id, role: job.role, ...step });
  }

  private loop(
    job: Job,
    prompt: RolePrompt,
    tools: Readonly<Record<string, AgentTool>>,
    signal: AbortSignal,
    windDown?: AbortSignal,
  ): Promise<TurnLoopEnd> {
    const { session, beforeTurn, retryDelayMs } = this.options;
    assert(prompt.system.length > 0, "a role needs a system prompt");
    assert(Object.keys(tools).length > 0, "a role needs tools");
    return runTurnLoop({
      ...prompt, session, tools, signal, beforeTurn,
      turnsMax: ROLE_LIMITS[job.role].turnsMax,
      onText: (text) => this.emit("assistant", { job: job.id, role: job.role, text }),
      onUsage: (usage) => this.emit("usage", { ...usage }),
      onTurn: (modelMs) => this.meters.get(job.id)?.addTurn(modelMs),
      ...(windDown === undefined ? {} : { windDown }),
      ...(retryDelayMs === undefined ? {} : { retryDelayMs }),
    });
  }

  private jobSignal(role: RoleName): AbortSignal {
    const { timeoutMs } = ROLE_LIMITS[role];
    assert(timeoutMs > 0, "a job needs a positive timeout");
    return AbortSignal.any([this.work, AbortSignal.timeout(timeoutMs)]);
  }

  private charterTool(origin: CharterOrigin, before: () => Promise<void>): AgentTool {
    return {
      description: "Add test charters. Testers pick them up immediately.",
      schema: addChartersSchema,
      run: async (input: { charters: CharterDraft[] }) => {
        await before();
        const { notebook, added } = addCharters(this.notebook, input.charters, origin);
        if (added.length > 0) this.save({ notebook }, "charters added");
        const skipped = input.charters.length - added.length;
        assert(skipped >= 0, "added charters cannot exceed the request");
        return {
          text: `Added ${added.map((charter) => charter.id).join(", ") || "none"}. ` +
            `${skipped} skipped as duplicates or over the limit. Room for ` +
            `${charterRoom(notebook)} more.`,
        };
      },
    };
  }

  private async survey(job: Job): Promise<void> {
    const signal = this.jobSignal("surveyor");
    const windDown = AbortSignal.timeout(this.options.schedule.surveyMs);
    const wanted = Math.min(this.options.parallel * CHARTERS_PER_WORKER, 16);
    assert(wanted >= 1, "a survey must ask for charters");
    assert(this.notebook.surfaces === null, "a finished survey must not run again");
    const path = this.options.brief.targetUrl ?? "/";
    await this.withTools(job, null, path, signal, async (browser, toolbox, page) => {
      const saveLogin = async (): Promise<void> => {
        if (browser === null) return;
        const login = await browser.storageState();
        this.state = { ...this.state, login, signedIn: toolbox.signedIn };
      };
      const end = await this.loop(job, surveyorPrompt(this.options.brief, page, wanted), {
        ...toolbox.tools(),
        add_charters: this.charterTool("survey", saveLogin),
        finish_survey: {
          description: "Finish the survey with notes for the team.",
          schema: finishSurveySchema,
          run: async ({ surfaces }: { surfaces: string }) => {
            if (this.notebook.charters.length === 0) {
              return { text: "Error: add charters first; the team has nothing to do." };
            }
            await saveLogin();
            this.save({ notebook: { ...this.notebook, surfaces } }, "survey finished");
            return { text: "Survey saved.", end: true };
          },
        },
      }, signal, windDown);
      if (end === "finished") return;
      if (this.notebook.charters.length === 0) throw new Error("the survey wrote no charters");
      const surfaces = "The survey ended early. Explore from the start page.";
      this.save({ notebook: { ...this.notebook, surfaces } }, "survey ended early");
    });
  }

  private suspicionTool(charter: Charter, toolbox: Toolbox): AgentTool {
    assert(charter.id.length > 0, "a suspicion tool needs a charter");
    return {
      description: "File a defect you have seen. Someone else will verify it from the steps.",
      schema: filedSuspicionSchema,
      run: async (draft: SuspicionDraft) => {
        const { notebook, suspicion, duplicate } = addSuspicion(
          this.notebook, charter.id, draft, toolbox.screenshots.slice(-2),
        );
        if (duplicate) return { text: `Already filed as ${suspicion.id}. Carry on.` };
        this.save({ notebook }, `suspicion ${suspicion.id} filed`);
        assert(suspicion.reproduction === null, "a new suspicion is not judged yet");
        return { text: `Filed as ${suspicion.id}. Carry on with the charter.` };
      },
    };
  }

  private followUpTool(): AgentTool {
    let left = FOLLOW_UPS_PER_CHARTER;
    return {
      description: "Propose a charter for something worth testing outside your own.",
      schema: charterDraftSchema,
      run: async (draft: CharterDraft) => {
        if (left <= 0) return { text: "No more proposals from this charter. Carry on." };
        left -= 1;
        assert(left >= 0, "follow-up budget must not go negative");
        const { notebook, added } = addCharters(this.notebook, [draft], "follow-up");
        if (added.length > 0) this.save({ notebook }, "follow-up charter added");
        const text = added.length > 0 ? `Added ${added[0]?.id}.` : "Not added: already covered.";
        return { text };
      },
    };
  }

  private async investigate(job: Job, charter: Charter): Promise<void> {
    this.state = { ...this.state, notebook: startCharter(this.notebook, charter.id) };
    const signal = this.jobSignal("investigator");
    const warnAt = AbortSignal.timeout(ROLE_LIMITS.investigator.timeoutMs - 60_000);
    const windDown = AbortSignal.any([this.windDown, warnAt]);
    let outcome: string | null = null;
    try {
      this.save({}, `${charter.id} started`);
      const { login } = this.state;
      await this.withTools(job, login, charter.startPath, signal, async (_, toolbox, page) => {
        const prompt = investigatorPrompt(this.options.brief, this.notebook, charter, page);
        const end = await this.loop(job, prompt, {
          ...toolbox.tools(),
          file_suspicion: this.suspicionTool(charter, toolbox),
          propose_charter: this.followUpTool(),
          finish_charter: {
            description: "Finish this charter with a short summary.",
            schema: finishCharterSchema,
            run: async (input: { outcome: string }) => {
              outcome = input.outcome;
              return { text: "Charter finished.", end: true };
            },
          },
        }, signal, windDown);
        outcome ??= `Ended without a summary (${end}).`;
      });
    } catch (error) {
      const timeUp = signal.aborted && !this.options.signal.aborted && this.halted === null;
      if (!timeUp) throw error;
      outcome ??= "Stopped when its time ran out.";
    } finally {
      const notebook = outcome === null
        ? interruptCharter(this.notebook, charter.id, "The investigation was interrupted.")
        : finishCharter(this.notebook, charter.id, outcome);
      this.plannerDry = false;
      this.save({ notebook }, `${charter.id} ended`);
    }
  }

  private async confirmedOracle(
    browser: BrowserDriver | null,
    toolbox: Toolbox,
    check: Verdict["check"],
    expected: string,
  ): Promise<ProvenCheck | null> {
    if (check === null || toolbox.typedSecret) return null;
    if (toolbox.steps.some((step) => step.action === "drag")) return null;
    const { kind, text } = check;
    const { lastOutput, steps } = toolbox;
    if (kind === "output_contains" || kind === "output_absent") {
      return provenOutputCheck(kind, text, expected, lastOutput, steps);
    }
    if (lastOutput !== null || browser === null) return null;
    const oracle: OracleSpec = { kind, text };
    assert(oracle.kind.length > 0, "a regression check needs a kind");
    const problem = await pageCheckProblem(browser, oracle, steps.length + 1_000);
    if (problem === null) return { oracle, steps };
    this.emit("log", { channel: "regressions", data: { reason: `check not saved: ${problem}` } });
    return null;
  }

  private judge(suspicion: Suspicion, reproduction: Reproduction): void {
    assert(reproduction.reason.length > 0, "a verdict needs a reason");
    const notebook = recordReproduction(this.notebook, suspicion.id, reproduction);
    this.save({ notebook }, `${suspicion.id} ${reproduction.outcome}`);
    assert(nextSuspicion(notebook, this.busy)?.id !== suspicion.id, "a judged claim is closed");
  }

  private async reproduce(job: Job, claim: Suspicion): Promise<void> {
    const signal = this.jobSignal("reproducer");
    const login = this.state.signedIn && claim.signedOut !== true ? this.state.login : null;
    const signedIn = login !== null;
    assert(claim.reproduction === null, "a claim is judged once");
    const start = claim.startPath;
    let end: TurnLoopEnd | null = null;
    try {
      await this.withTools(job, login, start, signal, async (browser, toolbox, page) => {
        const prompt = reproducerPrompt(this.options.brief, this.notebook, claim, page, signedIn);
        end = await this.loop(job, prompt, {
          ...toolbox.tools(),
          submit_verdict: {
            description: "Give your verdict on the claim. This ends your work.",
            schema: verdictSchema,
            run: async (verdict: Verdict) => {
              const { outcome, steps, check, intent } = verdict;
              const problem = outcome === "not_a_bug"
                ? toolbox.quoteProblem(intent?.proof ?? "", claimText(claim)) : null;
              if (problem !== null) {
                return { text: `Error: ${problem}. Quote other words of the application, or ` +
                  "answer unclear if it does not settle whether this is by design." };
              }
              const reason = verdictReason(verdict);
              const proven = outcome === "confirmed" && !signedIn
                ? await this.confirmedOracle(browser, toolbox, check, claim.expected)
                : null;
              const evidence = toolbox.screenshots.slice(-3);
              const scenario = proven === null ? [] : [...openStart(browser), ...proven.steps];
              this.judge(claim, {
                outcome: outcome === "unclear" ? "blocked" : outcome,
                reason, steps, evidence, scenario, oracle: proven?.oracle ?? null,
              });
              return { text: "Verdict saved.", end: true };
            },
          },
        }, signal, AbortSignal.timeout(ROLE_LIMITS.reproducer.timeoutMs - 60_000));
      });
    } catch (error) {
      const failures = (this.failures.get(claim.id) ?? 0) + 1;
      this.failures.set(claim.id, failures);
      if (!signal.aborted && failures < JOB_FAILURES_MAX) throw error;
      if (this.work.aborted) return;
      this.closeUnjudged(claim, errorText(error));
      throw error;
    }
    if (end !== "finished") this.closeUnjudged(claim, "the reproducer ended without a verdict");
  }

  private closeUnjudged(claim: Suspicion, reason: string): void {
    const current = this.notebook.suspicions.find((item) => item.id === claim.id);
    assert(current !== undefined, "an unjudged claim must exist");
    assert(reason.length > 0, "an unjudged claim needs a reason");
    if (current.reproduction !== null) return;
    this.judge(claim, {
      outcome: "blocked", reason: `Not verified: ${reason}`, steps: [], evidence: [],
      scenario: [], oracle: null,
    });
  }

  private async plan(job: Job): Promise<void> {
    const before = this.notebook.charters.length;
    this.save({ notebook: countReplan(this.notebook) }, "replanning");
    const wanted = Math.min(this.options.parallel * 2, Math.max(1, charterRoom(this.notebook)));
    const prompt = plannerPrompt(this.options.brief, this.notebook, wanted);
    const source = this.options.brief.source;
    const tools: Record<string, AgentTool> = {
      ...(source === null ? {} : sourceTools(source)),
      add_charters: this.charterTool("replan", async () => undefined),
      finish_planning: {
        description: "Finish planning.",
        schema: finishPlanningSchema,
        run: async () => ({ text: "Done.", end: true }),
      },
    };
    this.plannerDry = true;
    try {
      await this.loop(job, prompt, tools, this.jobSignal("planner"));
    } catch (error) {
      this.plannerDry = false;
      throw error;
    }
    if (this.notebook.charters.length > before) this.plannerDry = false;
    assert(this.notebook.replans <= REPLANS_MAX, "replans must stay bounded");
  }

  private async groupDuplicates(): Promise<readonly (readonly string[])[]> {
    const { signal, schedule } = this.options;
    const known = new Set(this.notebook.suspicions.map((item) => item.id));
    const providerDown = this.halted?.end === "provider" || this.halted?.end === "budget";
    if (known.size < 2 || signal.aborted || providerDown) return [];
    const job: Job = { id: "report", role: "editor", subject: null, run: async () => undefined };
    let groups: string[][] = [];
    const limit = AbortSignal.any([
      signal, signalAt(schedule.deadlineAtMs - FINALIZE_MARGIN_MS),
      AbortSignal.timeout(ROLE_LIMITS.editor.timeoutMs),
    ]);
    try {
      await this.loop(job, editorPrompt(this.notebook), {
        submit_groups: {
          description: "Submit groups of duplicate reports. Use an empty list if there are none.",
          schema: groupsSchema,
          run: async (input: { groups: string[][] }) => {
            groups = input.groups.map((group) => group.filter((id) => known.has(id)))
              .filter((group) => group.length > 1).slice(0, known.size);
            return { text: "Saved.", end: true };
          },
        },
      }, limit);
    } catch (error) {
      this.emit("log", { channel: "report", data: { error: errorText(error) } });
    }
    assert(groups.length <= known.size, "groups must stay bounded");
    return groups;
  }
}
