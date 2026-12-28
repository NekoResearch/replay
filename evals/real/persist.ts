import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assert } from "../../src/manifest.ts";
import {
  parseEvalNumber,
  resolveEvalOutputPaths,
  writeEvalReport,
  type EvalOutputPaths,
} from "../eval-store.ts";
import { buildReport, formatReport } from "../report.ts";
import type {
  EvalCategory,
  EvalCheck,
  EvalDiscoveryArm,
  EvalDifficulty,
  EvalVariant,
  EvalVariantResult,
} from "../types.ts";
import { REAL_CASES, validateRealCases, type RealCase, type RealRepo } from "./cases.ts";
import {
  armsList,
  artifactManifestProblems,
  artifactRefProblems,
  asEvalSession,
  claimResults,
  isEvalRecord,
  noAssistanceCheck,
  refereeCheck,
  verdictChecks,
  type EvalSessionShape,
} from "./checks.ts";
import {
  materializeRealCase,
  realInstruction,
  realTargetDescription,
  realTargetName,
} from "./fixtures.ts";

const MAX_ARGV = 32;
const MAX_JOBS = 64;
const MAX_PARALLEL = 4;
const DEFAULT_SERVER = "http://127.0.0.1:4174";
const DEFAULT_MODEL = "opencode/deepseek-v4.1-flash-fast";
const DEFAULT_PREFIX = "baseline";
const DEFAULT_TIMEOUT_MS = 900_000;
const POLL_INTERVAL_MS = 500;
const STOP_WAIT_MS = 30_000;
const CLEANUP_WAIT_MS = 10_000;
const ACTIVE_WAIT_MS = 60_000;
const API_TIMEOUT_MS = 20_000;
const MAX_POLL_ERRORS = 5;
const SESSION_TERMINAL = new Set(["completed", "failed", "stopped"]);
const USAGE = `bun run evals:real:persist -- [options]

Options:
  --server URL         Running Replay server (default ${DEFAULT_SERVER})
  --model ID           Model id passed to each session (default ${DEFAULT_MODEL})
  --prefix NAME        Session label prefix (default ${DEFAULT_PREFIX})
  --repo linkding|pocketbase
  --case ID            Exact real case id
  --variant both|clean|bug
  --arms black-box|white-box|both  Discovery arms (default black-box)
  --eval-number N      Output slot data/evals/eval-NNNN (default next)
  --parallel N         1 to ${MAX_PARALLEL} concurrent variants (default 2)
  --timeout-ms N       Override per-session timeout
  --work-root PATH     Persistent repo root (default data/real-eval-repos)
  --report PATH        Override JSON report destination
  --keep-targets       Keep UI target records after each run
  --help               Show this help
`;

interface PersistOptions {
  readonly server: string;
  readonly model: string;
  readonly prefix: string;
  readonly repo: RealRepo | null;
  readonly caseId: string | null;
  readonly variant: "both" | EvalVariant;
  readonly arms: EvalDiscoveryArm;
  readonly evalNumber: number | null;
  readonly parallel: number;
  readonly timeoutMs: number | null;
  readonly workRoot: string;
  readonly report: string | null;
  readonly keepTargets: boolean;
}

interface ApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

interface Job {
  readonly index: number;
  readonly caseId: string;
  readonly item: RealCase;
  readonly category: EvalCategory;
  readonly difficulty: EvalDifficulty;
  readonly variant: EvalVariant;
  readonly maxSteps: number;
  readonly timeoutMs: number;
}

interface JobResult {
  readonly result: EvalVariantResult;
  readonly sessionIds: readonly string[];
  readonly targetId: string | null;
  readonly label: string;
  readonly repoRoot: string;
}

function flagValue(argv: readonly string[], name: string): string | null {
  const index = argv.indexOf(name);
  if (index === -1) return null;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} needs a value`);
  }
  return value;
}

function positiveInt(raw: string, name: string, max: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer in [1, ${max}]`);
  }
  assert(value >= 1 && value <= max, `${name} out of range`);
  return value;
}

function parseArms(raw: string | null): EvalDiscoveryArm {
  const value = raw ?? "black-box";
  if (value !== "black-box" && value !== "white-box" && value !== "both") {
    throw new Error("--arms must be black-box, white-box or both");
  }
  return value;
}

function parseServer(raw: string | null): string {
  const server = (raw ?? DEFAULT_SERVER).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(server);
  } catch {
    throw new Error("--server must be a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("--server must use http or https");
  }
  assert(server.length > 0, "persist server must not be empty");
  return server;
}

function parseOptions(argv: readonly string[]): PersistOptions | null {
  assert(argv.length <= MAX_ARGV, "persist argv is bounded");
  if (argv.includes("--help") || argv.includes("-h")) return null;
  const repoRaw = flagValue(argv, "--repo");
  if (repoRaw !== null && repoRaw !== "linkding" && repoRaw !== "pocketbase") {
    throw new Error("--repo must be linkding or pocketbase");
  }
  const variantRaw = flagValue(argv, "--variant") ?? "both";
  if (variantRaw !== "both" && variantRaw !== "clean" && variantRaw !== "bug") {
    throw new Error("--variant must be both, clean or bug");
  }
  const parallelRaw = flagValue(argv, "--parallel");
  const timeoutRaw = flagValue(argv, "--timeout-ms");
  const timeout = timeoutRaw === null ? null : positiveInt(timeoutRaw, "--timeout-ms", 3_600_000);
  const workRootRaw = flagValue(argv, "--work-root");
  const reportRaw = flagValue(argv, "--report");
  const options: PersistOptions = {
    server: parseServer(flagValue(argv, "--server")),
    model: flagValue(argv, "--model") ?? DEFAULT_MODEL,
    prefix: flagValue(argv, "--prefix") ?? DEFAULT_PREFIX,
    repo: repoRaw,
    caseId: flagValue(argv, "--case"),
    variant: variantRaw,
    arms: parseArms(flagValue(argv, "--arms")),
    evalNumber: parseEvalNumber(flagValue(argv, "--eval-number")),
    parallel: parallelRaw === null ? 2 : positiveInt(parallelRaw, "--parallel", MAX_PARALLEL),
    timeoutMs: timeout,
    workRoot: resolve(workRootRaw ?? join(import.meta.dir, "../../data/real-eval-repos")),
    report: reportRaw === null ? null : resolve(reportRaw),
    keepTargets: argv.includes("--keep-targets"),
  };
  assert(options.model.length > 0, "persist model must not be empty");
  assert(options.arms.length > 0, "persist arms must not be empty");
  return options;
}

function buildJobs(options: PersistOptions): Job[] {
  const variants: EvalVariant[] = options.variant === "both" ? ["clean", "bug"] : [options.variant];
  const jobs: Job[] = [];
  for (const item of REAL_CASES) {
    if (options.repo !== null && item.repo !== options.repo) continue;
    if (options.caseId !== null && item.id !== options.caseId) continue;
    for (const variant of variants) {
      jobs.push({
        index: jobs.length,
        caseId: item.id,
        item,
        category: item.category,
        difficulty: item.difficulty,
        variant,
        maxSteps: item.maxSteps ?? (item.repo === "linkding" ? 20 : 16),
        timeoutMs: options.timeoutMs ?? item.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
    }
  }
  if (jobs.length > MAX_JOBS) {
    throw new Error(`too many jobs (${jobs.length} > ${MAX_JOBS})`);
  }
  assert(jobs.length <= REAL_CASES.length * 2, "persist jobs bounded by catalog");
  return jobs;
}

function headers(token: string | null, hasBody: boolean): Record<string, string> {
  const result: Record<string, string> = {};
  if (token !== null && token.length > 0) result["authorization"] = `Bearer ${token}`;
  if (hasBody) result["content-type"] = "application/json";
  assert(result["authorization"] === undefined || result["authorization"].length > 7, "auth");
  return result;
}

async function api(
  options: PersistOptions,
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResponse> {
  assert(path.startsWith("/api/"), "persist API path must start with /api/");
  const response = await fetch(`${options.server}${path}`, {
    method,
    headers: headers(token, body !== undefined),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  const text = await response.text();
  let parsed: unknown = {};
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text.slice(0, 500) };
    }
  }
  if (!isEvalRecord(parsed)) {
    throw new Error(`persist API ${path} returned a non-object response`);
  }
  assert(isEvalRecord(parsed), "persist API response must be an object");
  return { status: response.status, body: parsed };
}

async function readSession(
  options: PersistOptions,
  token: string | null,
  id: string,
): Promise<EvalSessionShape | null> {
  const response = await api(options, token, "GET", `/api/sessions/${encodeURIComponent(id)}`);
  if (response.status !== 200) return null;
  const raw = response.body["session"];
  if (!isEvalRecord(raw)) {
    throw new Error(`persist session ${id} payload must be an object`);
  }
  return asEvalSession(raw);
}

async function stopSession(
  options: PersistOptions,
  token: string | null,
  id: string,
): Promise<void> {
  assert(id.length > 0, "stop needs a session id");
  await api(options, token, "POST", `/api/sessions/${encodeURIComponent(id)}/stop`, {})
    .catch(() => undefined);
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline) {
    const session = await readSession(options, token, id).catch(() => null);
    if (session === null || SESSION_TERMINAL.has(session.status)) return;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, POLL_INTERVAL_MS));
  }
  throw new Error(`session ${id} did not stop within ${STOP_WAIT_MS}ms`);
}

async function waitForSessions(
  options: PersistOptions,
  token: string | null,
  ids: readonly string[],
  timeoutMs: number,
): Promise<EvalSessionShape[]> {
  assert(ids.length >= 1, "persist wait needs session ids");
  assert(timeoutMs >= 1, "persist wait needs a positive timeout");
  const deadline = Date.now() + timeoutMs;
  let errors = 0;
  for (;;) {
    try {
      const sessions: EvalSessionShape[] = [];
      for (const id of ids) {
        const session = await readSession(options, token, id);
        if (session === null) throw new Error(`session ${id} disappeared`);
        sessions.push(session);
      }
      errors = 0;
      if (sessions.every((session) => SESSION_TERMINAL.has(session.status))) {
        return sessions;
      }
    } catch (error) {
      errors += 1;
      if (errors >= MAX_POLL_ERRORS) throw error;
    }
    if (Date.now() >= deadline) {
      for (const id of ids) await stopSession(options, token, id).catch(() => undefined);
      throw new Error(`timed out waiting for session(s) ${ids.join(",")} after ${timeoutMs}ms`);
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, POLL_INTERVAL_MS));
  }
}

function jobLabel(options: PersistOptions, job: Job): string {
  const label = `${options.prefix} · ${job.caseId} · ${job.variant}`;
  assert(label.length > 0 && label.length <= 200, "persist label must stay bounded");
  return label;
}

async function createTarget(
  options: PersistOptions,
  token: string | null,
  job: Job,
  repoRoot: string,
): Promise<string> {
  assert(repoRoot.length > 0, "target create needs a repository root");
  const response = await api(options, token, "POST", "/api/targets", {
    name: realTargetName(job.item),
    url: "http://127.0.0.1:1/",
    description: realTargetDescription(job.item),
    repoRoot,
  });
  const target = response.body["target"];
  if (response.status !== 201 || !isEvalRecord(target) || typeof target["id"] !== "string") {
    throw new Error(`target create failed: ${response.status}`);
  }
  const id = target["id"];
  assert(id.length > 0, "target create returned no id");
  return id;
}

async function startSessions(
  options: PersistOptions,
  token: string | null,
  job: Job,
  targetId: string,
  label: string,
): Promise<EvalSessionShape[]> {
  assert(targetId.length > 0, "session start needs target id");
  const deadline = Date.now() + ACTIVE_WAIT_MS;
  for (;;) {
    const response = await api(options, token, "POST", "/api/sessions", {
      label,
      targetId,
      instruction: realInstruction(),
      directions: 1,
      maxSteps: job.maxSteps,
      model: options.model,
      recording: "fast",
      verification: {
        kind: "bootstrap",
        freshTargets: true,
        discoveryArms: armsList(options.arms),
      },
    });
    const activeLimit = response.status === 400 &&
      JSON.stringify(response.body).includes("too many active sessions");
    if (activeLimit && Date.now() < deadline) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, POLL_INTERVAL_MS));
      continue;
    }
    if (response.status !== 201 || !Array.isArray(response.body["sessions"])) {
      throw new Error(`session start failed: ${response.status}`);
    }
    const raw = response.body["sessions"] as unknown[];
    if (raw.length === 0) throw new Error("session start returned no session");
    return raw.map((item) => asEvalSession(item));
  }
}

async function artifactChecks(
  options: PersistOptions,
  token: string | null,
  session: EvalSessionShape,
): Promise<EvalCheck> {
  const problems = artifactRefProblems(session);
  const response = await api(
    options,
    token,
    "GET",
    `/api/sessions/${encodeURIComponent(session.id)}/artifacts`,
  );
  if (response.status !== 200) {
    problems.push(`manifest-status:${response.status}`);
  } else {
    const entries = response.body["artifacts"];
    const paths = Array.isArray(entries)
      ? entries
          .filter((entry): entry is Record<string, unknown> => isEvalRecord(entry))
          .map((entry) => String(entry["path"]))
      : null;
    problems.push(...artifactManifestProblems(paths));
  }
  return {
    name: `artifacts:${session.id}`,
    passed: problems.length === 0,
    detail: problems.length === 0 ? "artifacts present" : problems.join(", "),
  };
}

async function cleanupTarget(
  options: PersistOptions,
  token: string | null,
  targetId: string,
): Promise<EvalCheck> {
  assert(targetId.length > 0, "cleanup needs a target id");
  await api(options, token, "POST", `/api/targets/${targetId}/runtime/down`, { all: true })
    .catch(() => undefined);
  let leftover = -1;
  const deadline = Date.now() + CLEANUP_WAIT_MS;
  for (;;) {
    const instances = await api(
      options,
      token,
      "GET",
      `/api/targets/${targetId}/runtime/instances`,
    ).catch(() => null);
    const reports = instances?.body["reports"];
    leftover = instances?.status === 200 && Array.isArray(reports) ? reports.length : -1;
    if (leftover === 0 || Date.now() >= deadline) break;
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 150));
  }
  await api(options, token, "DELETE", `/api/targets/${targetId}`).catch(() => undefined);
  return {
    name: "cleanup",
    passed: leftover === 0,
    detail: `instances=${leftover}`,
  };
}

async function relabelTarget(
  options: PersistOptions,
  token: string | null,
  targetId: string,
  label: string,
): Promise<void> {
  await api(options, token, "PATCH", `/api/targets/${targetId}`, { name: label.slice(0, 80) })
    .catch(() => undefined);
}

function evalResult(
  job: Job,
  arms: EvalDiscoveryArm,
  sessions: readonly EvalSessionShape[],
  checks: readonly EvalCheck[],
  durationMs: number,
  error: string | null,
): EvalVariantResult {
  const tokens = sessions.reduce((sum, session) => sum + (session.usage?.totalTokens ?? 0), 0);
  const costs = sessions
    .map((session) => session.usage?.costUsd)
    .filter((cost): cost is number => typeof cost === "number");
  const costUsd = costs.length === sessions.length && costs.length > 0
    ? costs.reduce((sum, cost) => sum + cost, 0)
    : null;
  const confirmed = sessions.reduce(
    (sum, session) => sum + (session.referee?.confirmedFindings ?? 0),
    0,
  );
  const quarantined = sessions.reduce(
    (sum, session) => sum + (session.referee?.quarantinedFindings ?? 0),
    0,
  );
  const observed = sessions.length === 0
    ? "none"
    : [...new Set(sessions.map((session) => session.verdict))].join(",");
  const passed = error === null && checks.length > 0 && checks.every((check) => check.passed);
  const result: EvalVariantResult = {
    caseId: job.caseId,
    category: job.category,
    difficulty: job.difficulty,
    variant: job.variant,
    split: "dev",
    mode: "discover",
    discoveryArms: arms,
    expectedVerdict: job.variant === "clean" ? "inconclusive" : "failed",
    observedVerdict: observed,
    passed,
    checks,
    sessions: sessions.map((session) => session.id),
    claims: claimResults(sessions),
    confirmedFindings: confirmed,
    quarantinedFindings: quarantined,
    durationMs,
    tokens,
    costUsd,
    error,
  };
  assert(result.sessions.length <= 2, "persist result sessions bounded");
  assert(result.caseId.length > 0, "persist result case id required");
  return result;
}

async function markChecks(
  options: PersistOptions,
  token: string | null,
  job: Job,
  sessions: readonly EvalSessionShape[],
): Promise<EvalCheck[]> {
  const checks: EvalCheck[] = [
    ...verdictChecks(job.variant, sessions, options.arms),
    noAssistanceCheck(sessions),
    refereeCheck(job.variant, sessions),
  ];
  for (const session of sessions) {
    checks.push(await artifactChecks(options, token, session));
  }
  return checks;
}

async function runJob(
  options: PersistOptions,
  token: string | null,
  job: Job,
  runRoot: string,
): Promise<JobResult> {
  assert(job.caseId.length > 0, "persist job needs case id");
  const started = Date.now();
  const label = jobLabel(options, job);
  const prefix = String(job.index).padStart(2, "0");
  const jobDir = join(runRoot, `${prefix}-${job.caseId}-${job.variant}`);
  mkdirSync(jobDir, { recursive: true });
  const repoRoot = materializeRealCase(job.item, job.variant, jobDir);
  let targetId: string | null = null;
  let sessions: EvalSessionShape[] = [];
  const checks: EvalCheck[] = [];
  let error: string | null = null;
  try {
    targetId = await createTarget(options, token, job, repoRoot);
    const startedSessions = await startSessions(options, token, job, targetId, label);
    sessions = await waitForSessions(
      options,
      token,
      startedSessions.map((session) => session.id),
      job.timeoutMs,
    );
    checks.push(...(await markChecks(options, token, job, sessions)));
    if (!options.keepTargets) {
      checks.push(await cleanupTarget(options, token, targetId));
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    checks.push({ name: "run", passed: false, detail: error });
    for (const session of sessions) {
      await stopSession(options, token, session.id).catch(() => undefined);
    }
    if (targetId !== null && !options.keepTargets) {
      checks.push(await cleanupTarget(options, token, targetId).catch(() => ({
        name: "cleanup",
        passed: false,
        detail: "cleanup failed",
      })));
    }
  }
  if (targetId !== null && options.keepTargets) {
    await relabelTarget(options, token, targetId, `${label}`);
  }
  const result = evalResult(job, options.arms, sessions, checks, Date.now() - started, error);
  assert(result.caseId.length > 0, "persist result must have case id");
  return {
    result,
    sessionIds: result.sessions,
    targetId,
    label,
    repoRoot,
  };
}

function commitSha(): string {
  const result = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return result.exitCode === 0 ? result.stdout.toString().trim() : "unknown";
}

function runId(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function writePersistOutputs(
  options: PersistOptions,
  paths: EvalOutputPaths,
  outcomes: readonly (JobResult | null)[],
  expectedTotal: number | null,
): ReturnType<typeof buildReport> {
  assert(paths.evalNumber >= 1, "persist output needs eval number");
  const completed = outcomes.filter((item): item is JobResult => item !== null);
  if (expectedTotal !== null) assert(completed.length === expectedTotal, "result count");
  const report = buildReport(
    completed.map((item) => item.result),
    {
      commit: commitSha(),
      model: options.model,
      tier: expectedTotal === REAL_CASES.length * 2 ? "full" : "filtered",
      mode: "discover",
      discoveryArms: options.arms,
    },
  );
  writeEvalReport(paths, report, formatReport(report));
  const runsPath = paths.reportPath.replace(/\.json$/i, ".runs.json");
  const runs = completed.map((item) => ({
    caseId: item.result.caseId,
    variant: item.result.variant,
    label: item.label,
    sessionIds: item.sessionIds,
    targetId: item.targetId,
    repoRoot: item.repoRoot,
    passed: item.result.passed,
    observedVerdict: item.result.observedVerdict,
  }));
  const runsText = `${JSON.stringify({
    evalNumber: paths.evalNumber,
    arm: options.arms,
    report: paths.reportPath,
    runs,
  }, null, 2)}\n`;
  mkdirSync(dirname(runsPath), { recursive: true });
  writeFileSync(runsPath, runsText, "utf8");
  return report;
}

function progress(job: Job, outcome: JobResult): void {
  const bad = outcome.result.checks.filter((check) => !check.passed).map((check) => check.name);
  const suffix = bad.length > 0 ? ` [${bad.join(",")}]` : "";
  const error = outcome.result.error === null ? "" : ` error=${outcome.result.error.slice(0, 160)}`;
  process.stderr.write(
    `${outcome.result.passed ? "PASS" : "FAIL"} ${job.caseId} ${job.variant} ` +
      `${outcome.result.durationMs}ms sessions=${outcome.sessionIds.join("+") || "none"}` +
      `${suffix}${error}\n`,
  );
}

async function runPool(
  options: PersistOptions,
  token: string | null,
  jobs: readonly Job[],
  runRoot: string,
  paths: EvalOutputPaths,
): Promise<Array<JobResult | null>> {
  assert(jobs.length >= 1, "persist pool needs jobs");
  assert(options.parallel >= 1, "persist pool needs parallel slots");
  const outcomes: Array<JobResult | null> = new Array(jobs.length).fill(null);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(options.parallel, jobs.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= jobs.length) return;
      const job = jobs[index];
      if (job === undefined) return;
      const outcome = await runJob(options, token, job, runRoot);
      outcomes[index] = outcome;
      progress(job, outcome);
      writePersistOutputs(options, paths, outcomes, null);
    }
  });
  await Promise.all(workers);
  assert(outcomes.every((item) => item !== null), "every persist job must produce a result");
  return outcomes;
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseOptions(argv);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  validateRealCases(REAL_CASES);
  const jobs = buildJobs(options);
  if (jobs.length === 0) {
    process.stderr.write("no real eval cases matched the selected filters\n");
    return 2;
  }
  const token = process.env["REPLAY_API_TOKEN"]?.trim() || null;
  const health = await api(options, token, "GET", "/api/health");
  if (health.status !== 200) throw new Error(`Replay server health failed: ${health.status}`);
  const runRoot = join(options.workRoot, runId());
  const paths = resolveEvalOutputPaths({
    evalNumber: options.evalNumber,
    arm: options.arms,
    reportPath: options.report,
  });
  mkdirSync(runRoot, { recursive: true });
  if (!existsSync(runRoot)) throw new Error("persist run root was not created");
  const outcomes = await runPool(options, token, jobs, runRoot, paths);
  const report = writePersistOutputs(options, paths, outcomes, jobs.length);
  process.stdout.write(formatReport(report));
  process.stdout.write(
    `eval: ${paths.evalNumber}\nreport: ${paths.reportPath}\nsummary: ${paths.summaryPath}\n`,
  );
  return report.summary.failed === 0 ? 0 : 1;
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    });
}
