import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assert } from "../../src/manifest.ts";
import { readVerificationProfile } from "../../src/verifier/profile.ts";

const MAX_ARGV = 24;
const DEFAULT_SERVER = "http://127.0.0.1:4174";
const DEFAULT_MODEL = "opencode/deepseek-v4.1-flash";
const DEFAULT_LABEL = "selfqa";
const DEFAULT_TIMEOUT_MS = 900_000;
const API_TIMEOUT_MS = 20_000;
const POLL_INTERVAL_MS = 500;
const ACTIVE_WAIT_MS = 60_000;
const MAX_POLL_ERRORS = 5;
const STOP_WAIT_MS = 30_000;
const MAX_DISCOVERY_STEPS = 12;
const CLAIMS_INSTRUCTION =
  "The verification profile already declares every required claim. " +
  "Do not read source files, explore additional routes, or duplicate claim checks; " +
  "call finish now.";
const DISCOVERY_INSTRUCTION =
  "Explore the running Replay application as an autonomous QA agent. Exercise its main user " +
  "flows through the browser or its /api routes and look for reproducible defects. If you " +
  "find one, call propose_finding with a deterministic typed oracle based on steps you " +
  "performed, then call finish. If you find no reproducible defect, call finish without " +
  "proposing a finding.";
const USAGE = `bun run evals:self -- [options]

Options:
  --server URL         Running Replay server (default ${DEFAULT_SERVER})
  --model ID           Model id passed to sessions (default ${DEFAULT_MODEL})
  --mode claims|discovery|both  Self-QA layer (default claims)
  --label PREFIX       Session label prefix (default ${DEFAULT_LABEL})
  --timeout-ms N       Per-session timeout (default ${DEFAULT_TIMEOUT_MS})
  --report PATH        JSON result destination
  --keep-work          Keep discovery target copy and write a report
  --help               Show this help
`;

interface Options {
  readonly server: string;
  readonly model: string;
  readonly mode: "claims" | "discovery" | "both";
  readonly label: string;
  readonly timeoutMs: number;
  readonly report: string | null;
  readonly keepWork: boolean;
}

interface RefereeClaim {
  readonly claimId: string;
  readonly required: boolean;
  readonly outcome: string;
  readonly reason: string;
}

interface SessionShape {
  readonly id: string;
  readonly status: string;
  readonly verdict: string;
  readonly error: string | null;
  readonly referee: {
    readonly claims?: readonly RefereeClaim[];
    readonly confirmedFindings?: number;
    readonly quarantinedFindings?: number;
    readonly detectorIssues?: number;
    readonly coverageMet?: boolean;
    readonly budgetExhausted?: boolean;
    readonly runtimeBlocked?: boolean;
  } | null;
  readonly artifacts: Record<string, unknown> | null;
  readonly usage: { readonly totalTokens?: number; readonly costUsd?: number | null } | null;
  readonly durationMs?: number | null;
  readonly stepCount?: number | null;
}

interface LayerResult {
  readonly layer: "claims" | "discovery";
  readonly sessionId: string;
  readonly passed: boolean;
  readonly verdict: string;
  readonly durationMs: number;
  readonly tokens: number;
  readonly confirmedFindings: number;
  readonly quarantinedFindings: number;
  readonly claimsPassed: number;
  readonly claimsTotal: number;
  readonly problems: readonly string[];
  readonly error: string | null;
}

function flagValue(argv: readonly string[], name: string): string | null {
  const index = argv.indexOf(name);
  if (index === -1) return null;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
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

function parseOptions(argv: readonly string[]): Options | null {
  assert(argv.length <= MAX_ARGV, "self-QA argv is bounded");
  if (argv.includes("--help") || argv.includes("-h")) return null;
  const serverRaw = flagValue(argv, "--server") ?? DEFAULT_SERVER;
  const server = serverRaw.replace(/\/+$/, "");
  const parsed = new URL(server);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("--server must use http or https");
  }
  const modeRaw = flagValue(argv, "--mode") ?? "claims";
  if (modeRaw !== "claims" && modeRaw !== "discovery" && modeRaw !== "both") {
    throw new Error("--mode must be claims, discovery or both");
  }
  const timeoutRaw = flagValue(argv, "--timeout-ms");
  const timeoutMs = timeoutRaw === null
    ? DEFAULT_TIMEOUT_MS
    : positiveInt(timeoutRaw, "--timeout-ms", 3_600_000);
  const reportRaw = flagValue(argv, "--report");
  return {
    server,
    model: flagValue(argv, "--model") ?? DEFAULT_MODEL,
    mode: modeRaw,
    label: flagValue(argv, "--label") ?? DEFAULT_LABEL,
    timeoutMs,
    report: reportRaw === null ? null : resolve(reportRaw),
    keepWork: argv.includes("--keep-work"),
  };
}

function repoRoot(): string {
  const root = resolve(import.meta.dir, "../..");
  assert(existsSync(join(root, ".replay", "target.json")), "self-QA target manifest missing");
  return root;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function headers(token: string | null, hasBody: boolean): Record<string, string> {
  const result: Record<string, string> = {};
  if (token !== null && token.length > 0) result["authorization"] = `Bearer ${token}`;
  if (hasBody) result["content-type"] = "application/json";
  assert(result["authorization"] === undefined || result["authorization"].length > 7, "auth");
  return result;
}

async function api(
  options: Options,
  token: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  assert(path.startsWith("/api/"), "self-QA API path must start with /api/");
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
  assert(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed), "api object");
  return { status: response.status, body: parsed as Record<string, unknown> };
}

function asSession(raw: unknown): SessionShape | null {
  if (!isRecord(raw) || typeof raw["id"] !== "string" || typeof raw["status"] !== "string") {
    return null;
  }
  const refereeRaw = raw["referee"];
  const referee = isRecord(refereeRaw)
    ? {
        claims: Array.isArray(refereeRaw["claims"])
          ? (refereeRaw["claims"] as RefereeClaim[])
          : [],
        confirmedFindings: typeof refereeRaw["confirmedFindings"] === "number"
          ? refereeRaw["confirmedFindings"]
          : 0,
        quarantinedFindings: typeof refereeRaw["quarantinedFindings"] === "number"
          ? refereeRaw["quarantinedFindings"]
          : 0,
        detectorIssues: typeof refereeRaw["detectorIssues"] === "number"
          ? refereeRaw["detectorIssues"]
          : 0,
        coverageMet: refereeRaw["coverageMet"] === true,
        budgetExhausted: refereeRaw["budgetExhausted"] === true,
        runtimeBlocked: refereeRaw["runtimeBlocked"] === true,
      }
    : null;
  const usageRaw = raw["usage"];
  const usage = isRecord(usageRaw)
    ? {
        totalTokens: typeof usageRaw["totalTokens"] === "number" ? usageRaw["totalTokens"] : 0,
        costUsd: typeof usageRaw["costUsd"] === "number" ? usageRaw["costUsd"] : null,
      }
    : null;
  return {
    id: raw["id"],
    status: raw["status"],
    verdict: typeof raw["verdict"] === "string" ? raw["verdict"] : "unknown",
    error: typeof raw["error"] === "string" ? raw["error"] : null,
    referee,
    artifacts: isRecord(raw["artifacts"]) ? raw["artifacts"] : null,
    usage,
    durationMs: typeof raw["durationMs"] === "number" ? raw["durationMs"] : null,
    stepCount: typeof raw["stepCount"] === "number" ? raw["stepCount"] : null,
  };
}

async function readSession(
  options: Options,
  token: string | null,
  id: string,
): Promise<SessionShape | null> {
  assert(id.length > 0, "session id must not be empty");
  const response = await api(options, token, "GET", `/api/sessions/${encodeURIComponent(id)}`);
  if (response.status !== 200) return null;
  return asSession(response.body["session"]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function stopSession(options: Options, token: string | null, id: string): Promise<void> {
  await api(options, token, "POST", `/api/sessions/${encodeURIComponent(id)}/stop`, {})
    .catch(() => undefined);
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline) {
    const session = await readSession(options, token, id).catch(() => null);
    if (session !== null && ["completed", "failed", "stopped"].includes(session.status)) {
      return;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`session ${id} did not stop within ${STOP_WAIT_MS}ms`);
}

async function waitForTerminal(
  options: Options,
  token: string | null,
  id: string,
): Promise<SessionShape> {
  assert(id.length > 0, "wait needs a session id");
  const deadline = Date.now() + options.timeoutMs;
  let errors = 0;
  for (;;) {
    try {
      const session = await readSession(options, token, id);
      if (session === null) throw new Error(`session ${id} disappeared`);
      errors = 0;
      if (["completed", "failed", "stopped"].includes(session.status)) return session;
    } catch (error) {
      errors += 1;
      if (errors >= MAX_POLL_ERRORS) throw error;
    }
    if (Date.now() >= deadline) {
      await stopSession(options, token, id).catch(() => undefined);
      throw new Error(`timed out waiting for session ${id} after ${options.timeoutMs}ms`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function startSession(
  options: Options,
  token: string | null,
  layer: "claims" | "discovery",
  targetRoot: string,
): Promise<string> {
  const label = `${options.label} · ${layer}`;
  const body = {
    label,
    targetRoot,
    instruction: layer === "claims" ? CLAIMS_INSTRUCTION : DISCOVERY_INSTRUCTION,
    directions: 1,
    maxSteps: layer === "claims" ? 4 : MAX_DISCOVERY_STEPS,
    model: options.model,
    recording: "fast",
    verification: { kind: "bootstrap", freshTargets: true },
  };
  const deadline = Date.now() + ACTIVE_WAIT_MS;
  for (;;) {
    const response = await api(options, token, "POST", "/api/sessions", body);
    if (
      response.status === 400 &&
      JSON.stringify(response.body).includes("too many active sessions") &&
      Date.now() < deadline
    ) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }
    if (response.status !== 201 || !Array.isArray(response.body["sessions"])) {
      throw new Error(`session start failed: ${response.status} ${JSON.stringify(response.body)}`);
    }
    const sessions = response.body["sessions"] as unknown[];
    const first = sessions.length > 0 ? asSession(sessions[0]) : null;
    assert(sessions.length === 1, "self-QA starts one direction at a time");
    if (first === null) throw new Error("session start returned no session");
    return first.id;
  }
}

function claimProblems(session: SessionShape, expectedClaims: number): string[] {
  const problems: string[] = [];
  const referee = session.referee;
  const claims = referee?.claims ?? [];
  if (session.status !== "completed") problems.push(`status:${session.status}`);
  if (session.error !== null) problems.push(`error:${session.error.slice(0, 160)}`);
  if (session.verdict !== "passed") problems.push(`verdict:${session.verdict}`);
  if (referee === null) {
    problems.push("missing-referee");
    return problems;
  }
  if (claims.length !== expectedClaims) {
    problems.push(`claims-length:${claims.length}!=${expectedClaims}`);
  }
  const failed = claims.filter((claim) => claim.outcome !== "passed");
  if (failed.length > 0) {
    problems.push(`failed-claims:${failed.map((claim) => claim.claimId).join(",")}`);
  }
  if (referee.coverageMet !== true) problems.push("coverage-unmet");
  if ((referee.detectorIssues ?? 0) !== 0) problems.push("detector-issues");
  if ((referee.confirmedFindings ?? 0) !== 0) problems.push("confirmed-findings");
  if ((referee.quarantinedFindings ?? 0) !== 0) problems.push("quarantined-findings");
  if (referee.budgetExhausted === true) problems.push("budget-exhausted");
  if (referee.runtimeBlocked === true) problems.push("runtime-blocked");
  for (const key of ["plan", "scenario", "report", "coverage", "states"] as const) {
    const value = session.artifacts?.[key];
    if (typeof value !== "string" || value.length === 0) problems.push(`${key}:missing`);
  }
  return problems;
}

function discoveryProblems(session: SessionShape): string[] {
  const problems: string[] = [];
  if (session.status !== "completed") problems.push(`status:${session.status}`);
  if (session.error !== null) problems.push(`error:${session.error.slice(0, 160)}`);
  if (session.verdict === "blocked") problems.push("verdict:blocked");
  if (session.referee?.runtimeBlocked === true) problems.push("runtime-blocked");
  if (session.referee?.budgetExhausted === true) problems.push("budget-exhausted");
  if (session.artifacts?.["discovery"] === undefined) problems.push("discovery:missing");
  if (session.artifacts?.["plan"] === undefined) problems.push("plan:missing");
  for (const key of ["scenario", "report", "coverage", "states"] as const) {
    const value = session.artifacts?.[key];
    if (typeof value !== "string" || value.length === 0) problems.push(`${key}:missing`);
  }
  return problems;
}

function resultFor(
  session: SessionShape,
  layer: "claims" | "discovery",
  problems: string[],
): LayerResult {
  const claims = session.referee?.claims ?? [];
  const passedClaims = claims.filter((claim) => claim.outcome === "passed").length;
  const result: LayerResult = {
    layer,
    sessionId: session.id,
    passed: problems.length === 0,
    verdict: session.verdict,
    durationMs: session.durationMs ?? 0,
    tokens: session.usage?.totalTokens ?? 0,
    confirmedFindings: session.referee?.confirmedFindings ?? 0,
    quarantinedFindings: session.referee?.quarantinedFindings ?? 0,
    claimsPassed: passedClaims,
    claimsTotal: claims.length,
    problems,
    error: session.error,
  };
  assert(result.sessionId.length > 0, "self-QA result needs a session id");
  return result;
}

function git(root: string, args: readonly string[]): void {
  const result = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert(result.exitCode === 0, `self-QA git failed: ${result.stderr.toString()}`);
}

function materializeDiscoveryRoot(): string {
  const source = repoRoot();
  const root = mkdtempSync(join(tmpdir(), "replay-selfqa-discovery-"));
  for (const relative of ["package.json", "bun.lockb", "src", "web/dist", ".replay/target.json"]) {
    cpSync(join(source, relative), join(root, relative), { recursive: true });
  }
  mkdirSync(join(root, ".replay", "target"), { recursive: true });
  cpSync(
    join(source, ".replay", "target", "Dockerfile"),
    join(root, ".replay", "target", "Dockerfile"),
  );
  writeFileSync(join(root, ".replay", "target", "verify.json"), '{"version":1}\n');
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "selfqa@example.com"]);
  git(root, ["config", "user.name", "Replay Self QA"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "self-QA discovery fixture"]);
  assert(existsSync(join(root, ".replay", "target.json")), "discovery fixture missing manifest");
  return root;
}

async function runClaims(options: Options, token: string | null): Promise<LayerResult> {
  const root = repoRoot();
  const profile = readVerificationProfile(root);
  assert(profile !== null, "self-QA claim profile is missing");
  const sessionId = await startSession(options, token, "claims", root);
  const session = await waitForTerminal(options, token, sessionId);
  return resultFor(session, "claims", claimProblems(session, profile.claims.length));
}

async function runDiscovery(options: Options, token: string | null): Promise<LayerResult> {
  const root = materializeDiscoveryRoot();
  try {
    const sessionId = await startSession(options, token, "discovery", root);
    const session = await waitForTerminal(options, token, sessionId);
    return resultFor(session, "discovery", discoveryProblems(session));
  } finally {
    if (!options.keepWork) rmSync(root, { recursive: true, force: true });
  }
}

function printResult(result: LayerResult): void {
  const status = result.passed ? "PASS" : "FAIL";
  const problems = result.problems.length === 0 ? "" : ` [${result.problems.join(",")}]`;
  process.stdout.write(
    `${status} self-QA ${result.layer} verdict=${result.verdict} ` +
      `claims=${result.claimsPassed}/${result.claimsTotal} ` +
      `confirmed=${result.confirmedFindings} quarantined=${result.quarantinedFindings} ` +
      `tokens=${result.tokens} durationMs=${result.durationMs} ` +
      `session=${result.sessionId}${problems}\n`,
  );
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseOptions(argv);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const token = process.env["REPLAY_API_TOKEN"]?.trim() || null;
  const health = await api(options, token, "GET", "/api/health");
  if (health.status !== 200) throw new Error(`Replay server health failed: ${health.status}`);
  const results: LayerResult[] = [];
  if (options.mode === "claims" || options.mode === "both") {
    results.push(await runClaims(options, token));
  }
  if (options.mode === "discovery" || options.mode === "both") {
    results.push(await runDiscovery(options, token));
  }
  for (const result of results) printResult(result);
  const report = {
    version: 1,
    label: options.label,
    model: options.model,
    server: options.server,
    results,
    passed: results.every((result) => result.passed),
  };
  if (options.report !== null) {
    mkdirSync(resolve(options.report, ".."), { recursive: true });
    writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`);
  }
  return report.passed ? 0 : 1;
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
