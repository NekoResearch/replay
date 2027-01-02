import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { CliError } from "./errors.ts";
import { assert } from "./manifest.ts";
import { ArmPolicyError, parseDiscoveryArms } from "./core/arms.ts";
import { TOKENS_MAX } from "./server/session-request.ts";
import {
  PARALLEL_MAX,
  PARALLEL_MIN,
  TIME_BUDGET_MAX_MS,
  TIME_BUDGET_MIN_MS,
} from "./session-limits.ts";

export { CliError } from "./errors.ts";

const DEFAULT_BASE_URL = "http://127.0.0.1:4174";
const REQUEST_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 1_000;
const WAIT_GRACE_SEC = 600;
const WAIT_TIMEOUT_MAX_SEC = 15_000;
const REMOVED_RUN_FLAGS = ["--directions", "--max-steps"] as const;
const CHROMIUM_INSTALL_TIMEOUT_MS = 10 * 60_000;
const TERMINAL_STATUSES = new Set(["completed", "completed_deadline", "failed", "stopped"]);

type Json = Record<string, unknown>;

interface SessionRow {
  readonly id: string;
  readonly status: string;
  readonly verdict: string;
  readonly arm?: string | null;
  readonly timeBudgetMs?: number;
  readonly summary?: string | null;
  readonly error?: string | null;
  readonly stepCount?: number;
  readonly durationMs?: number | null;
  readonly findings?: readonly unknown[];
  readonly artifacts?: Record<string, string | null>;
}

function baseUrl(): string {
  const configured = process.env["REPLAY_WEB_URL"] ?? DEFAULT_BASE_URL;
  const parsed = new URL(configured);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError("REPLAY_WEB_URL must be http or https");
  }
  return configured.replace(/\/+$/, "");
}

async function request(method: string, path: string, body?: unknown): Promise<Json> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const token = process.env["REPLAY_API_TOKEN"];
    const headers: Record<string, string> = body === undefined
      ? {}
      : { "content-type": "application/json" };
    if (typeof token === "string" && token.length > 0) {
      headers["authorization"] = `Bearer ${token}`;
    }
    const response = await fetch(`${baseUrl()}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const message =
        typeof parsed === "object" && parsed !== null && "error" in parsed
          ? String((parsed as Json)["error"])
          : `request failed (${response.status})`;
      throw new CliError(message);
    }
    assert(typeof parsed === "object" && parsed !== null, "API response must be an object");
    return parsed as Json;
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new CliError(`could not reach Replay web at ${baseUrl()}: ${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

function flagValue(args: readonly string[], name: string): string | null {
  assert(name.startsWith("--"), "a flag name starts with two dashes");
  const index = args.indexOf(name);
  if (index === -1) {
    return null;
  }
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new CliError(`${name} needs a value`, 2);
  }
  return value;
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

function parsePositiveInt(
  raw: string | null,
  name: string,
  min: number,
  max: number,
): number | null {
  if (raw === null) {
    return null;
  }
  assert(min <= max, "an integer flag needs an ordered range");
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CliError(`${name} must be an integer in [${min}, ${max}]`, 2);
  }
  return value;
}

function sessionsOf(response: Json): SessionRow[] {
  const raw = response["sessions"];
  if (!Array.isArray(raw)) {
    throw new CliError("API response is missing sessions");
  }
  return raw as SessionRow[];
}

const CHROMIUM_VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;

interface ChromiumHealth {
  readonly installed: boolean;
  readonly executablePath: string;
  readonly version: string;
  readonly installCommand: string;
}

function parseChromiumHealth(health: Json): ChromiumHealth | null {
  const raw = health["chromium"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const installed = record["installed"];
  const executablePath = record["executablePath"];
  const version = record["version"];
  const installCommand = record["installCommand"];
  if (
    typeof installed !== "boolean" ||
    typeof executablePath !== "string" ||
    typeof version !== "string" ||
    typeof installCommand !== "string" ||
    version.length > 64 ||
    !CHROMIUM_VERSION_PATTERN.test(version) ||
    installCommand.length === 0
  ) {
    return null;
  }
  assert(installCommand.length > 0, "chromium install command must not be empty");
  assert(executablePath.length > 0, "chromium executable path must not be empty");
  return { installed, executablePath, version, installCommand };
}

function isLocalServer(): boolean {
  const hostname = new URL(baseUrl()).hostname;
  assert(hostname.length > 0, "server hostname must not be empty");
  return hostname === "127.0.0.1" || hostname === "localhost" ||
    hostname === "::1" || hostname === "[::1]";
}

async function promptConfirm(question: string): Promise<boolean> {
  assert(question.length > 0, "prompt question must not be empty");
  assert(process.stdin.isTTY === true, "interactive prompt needs a TTY");
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await reader.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    reader.close();
  }
}

async function installChromium(version: string): Promise<void> {
  assert(CHROMIUM_VERSION_PATTERN.test(version), "chromium install needs a valid version");
  const proc = Bun.spawn(
    ["bunx", `playwright-core@${version}`, "install", "chromium"],
    { stdin: "inherit", stdout: "inherit", stderr: "inherit" },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, CHROMIUM_INSTALL_TIMEOUT_MS);
  const code = await proc.exited;
  clearTimeout(timer);
  if (timedOut) {
    throw new CliError(`Chromium install timed out after ${CHROMIUM_INSTALL_TIMEOUT_MS} ms`);
  }
  if (code !== 0) {
    throw new CliError(`Chromium install failed with exit code ${code}`);
  }
  assert(code === 0, "chromium install must exit cleanly");
}

async function ensureChromiumForRun(): Promise<void> {
  const chromium = parseChromiumHealth(await request("GET", "/api/health"));
  if (chromium === null || chromium.installed) {
    return;
  }
  const missing = `Chromium is not installed at ${chromium.executablePath}.`;
  if (!isLocalServer()) {
    throw new CliError(
      `${missing} Run "${chromium.installCommand}" on the Replay server host, then retry.`,
    );
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new CliError(`${missing} Run "${chromium.installCommand}" and retry.`);
  }
  const question = `${missing}\nInstall it now with "${chromium.installCommand}"? [y/N] `;
  if (!(await promptConfirm(question))) {
    throw new CliError(`${missing} Run "${chromium.installCommand}" and retry.`);
  }
  await installChromium(chromium.version);
  const updated = parseChromiumHealth(await request("GET", "/api/health"));
  if (updated === null || !updated.installed) {
    throw new CliError(
      `Chromium is still missing after installation. Check write access to ` +
        `${chromium.executablePath}.`,
    );
  }
  assert(updated.installed, "chromium must be installed after installation");
}

function printSessionLine(session: SessionRow): void {
  const arm = session.arm ? ` [${session.arm}]` : "";
  const summary = session.summary ? ` · ${session.summary.slice(0, 80)}` : "";
  const steps = session.stepCount ?? 0;
  process.stdout.write(
    `${session.id}${arm} ${session.status}/${session.verdict} steps=${steps}${summary}\n`,
  );
}

function printSessionsHuman(sessions: readonly SessionRow[]): void {
  if (sessions.length === 0) {
    process.stdout.write("no sessions\n");
    return;
  }
  for (const session of sessions) {
    printSessionLine(session);
  }
}

async function waitForSessions(
  ids: readonly string[],
  timeoutSec: number,
): Promise<SessionRow[]> {
  assert(ids.length > 0, "waiting needs at least one session");
  assert(timeoutSec > 0, "waiting needs a positive timeout");
  const deadline = Date.now() + timeoutSec * 1_000;
  const latest = new Map<string, SessionRow>();
  for (;;) {
    for (const id of ids) {
      const detail = await request("GET", `/api/sessions/${encodeURIComponent(id)}`);
      const session = detail["session"] as SessionRow | undefined;
      if (session !== undefined) {
        latest.set(id, session);
      }
    }
    const allDone = ids.every((id) => TERMINAL_STATUSES.has(latest.get(id)?.status ?? ""));
    if (allDone) {
      return ids
        .map((id) => latest.get(id))
        .filter((row): row is SessionRow => row !== undefined);
    }
    if (Date.now() >= deadline) {
      throw new CliError(`timed out after ${timeoutSec}s waiting for sessions`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

async function commandHealth(args: readonly string[]): Promise<number> {
  const health = await request("GET", "/api/health");
  process.stdout.write(`${JSON.stringify(health, null, 2)}\n`);
  return 0;
}

async function commandList(args: readonly string[]): Promise<number> {
  const response = await request("GET", "/api/sessions");
  const sessions = sessionsOf(response);
  if (hasFlag(args, "--json")) {
    process.stdout.write(`${JSON.stringify({ sessions }, null, 2)}\n`);
  } else {
    printSessionsHuman(sessions);
  }
  return 0;
}

async function commandShow(args: readonly string[]): Promise<number> {
  const id = args.find((arg) => !arg.startsWith("--"));
  if (id === undefined) {
    throw new CliError("show needs a session id", 2);
  }
  const detail = await request("GET", `/api/sessions/${encodeURIComponent(id)}`);
  if (hasFlag(args, "--json")) {
    process.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
    return 0;
  }
  const session = detail["session"] as SessionRow;
  printSessionLine(session);
  if (session.summary) {
    process.stdout.write(`\n${session.summary}\n`);
  }
  const events = detail["events"];
  if (Array.isArray(events)) {
    for (const event of events) {
      const row = event as Json;
      if (row["type"] === "step") {
        const data = row["data"] as Json;
        const step = String(data["seq"]);
        const tool = `${String(data["job"])} ${String(data["action"])}`;
        const summary = String(data["summary"]);
        process.stdout.write(`  #${step} ${tool}: ${summary}\n`);
      }
    }
  }
  if (session.artifacts) {
    process.stdout.write(`\nartifacts: ${JSON.stringify(session.artifacts)}\n`);
  }
  return 0;
}

export function runExitCode(sessions: readonly SessionRow[]): number {
  assert(Array.isArray(sessions), "run exit code needs sessions");
  if (sessions.length === 0) {
    return 5;
  }
  const terminalValid = (status: string): boolean =>
    status === "completed" || status === "completed_deadline";
  if (sessions.every((session) => terminalValid(session.status) && session.verdict === "passed")) {
    return 0;
  }
  if (sessions.some((session) => session.verdict === "failed")) {
    return 1;
  }
  if (sessions.some((session) => session.verdict === "blocked")) {
    return 3;
  }
  if (sessions.some((session) => !terminalValid(session.status))) {
    return 5;
  }
  return 4;
}

function buildCliDriverConfig(
  engine: string | null,
  shellRaw: boolean | undefined,
  shellDriver: string | null,
  faultPlan: string | null,
): Record<string, unknown> | undefined {
  if (
    engine === null &&
    shellRaw === undefined &&
    shellDriver === null &&
    faultPlan === null
  ) {
    return undefined;
  }
  const driverConfig: Record<string, unknown> = {};
  if (engine !== null) {
    driverConfig["browser"] = { driver: "playwright", engine };
  }
  const shellConfig: Record<string, unknown> = {};
  if (shellDriver !== null) {
    shellConfig["driver"] = shellDriver;
  }
  if (shellRaw !== undefined) {
    shellConfig["enabled"] = shellRaw;
  }
  if (Object.keys(shellConfig).length > 0) {
    driverConfig["shell"] = shellConfig;
  }
  if (faultPlan !== null) {
    driverConfig["faults"] = { plan: faultPlan };
  }
  return driverConfig;
}

function switchValue(args: readonly string[], on: string, off: string): boolean | undefined {
  assert(on.startsWith("--") && off.startsWith("--"), "switches must be flags");
  assert(on !== off, "a switch needs two different flags");
  if (hasFlag(args, on)) return true;
  return hasFlag(args, off) ? false : undefined;
}

function armsFlag(args: readonly string[]): readonly string[] | undefined {
  const raw = flagValue(args, "--arms");
  if (raw === null) return undefined;
  try {
    const arms = parseDiscoveryArms(raw);
    assert(arms !== null && arms.length > 0, "given arms must parse to at least one arm");
    return arms;
  } catch (error) {
    if (error instanceof ArmPolicyError) throw new CliError(`--arms: ${error.message}`, 2);
    throw error;
  }
}

function parseVerificationFlags(args: readonly string[]): Record<string, unknown> | null {
  const shellDriver = flagValue(args, "--shell-driver");
  if (shellDriver !== null && shellDriver !== "target-exec" && shellDriver !== "remote-http") {
    throw new CliError("--shell-driver must be target-exec or remote-http", 2);
  }
  assert(shellDriver === null || shellDriver.length > 0, "a shell driver needs a name");
  const fields: Record<string, unknown> = {
    kind: flagValue(args, "--kind") ?? undefined,
    revision: flagValue(args, "--revision") ?? undefined,
    base: flagValue(args, "--base") ?? undefined,
    mode: flagValue(args, "--mode") ?? undefined,
    freshTargets: switchValue(args, "--fresh-targets", "--no-fresh-targets"),
    discoveryArms: armsFlag(args),
    driverConfig: buildCliDriverConfig(
      flagValue(args, "--browser-engine"),
      switchValue(args, "--shell", "--no-shell"),
      shellDriver,
      flagValue(args, "--fault-plan"),
    ),
  };
  const given = Object.entries(fields).filter(([, value]) => value !== undefined);
  assert(given.length <= 7, "verification flags must stay bounded");
  return given.length === 0 ? null : Object.fromEntries(given);
}

function costFlag(args: readonly string[]): number | undefined {
  const raw = flagValue(args, "--max-cost-usd");
  if (raw === null) return undefined;
  const cost = Number(raw);
  if (!Number.isFinite(cost) || cost <= 0 || cost > 1_000) {
    throw new CliError("--max-cost-usd must be a number in (0, 1000]", 2);
  }
  assert(cost > 0, "a cost limit must be positive");
  return cost;
}

function notesFlag(args: readonly string[]): unknown {
  const file = flagValue(args, "--notes");
  if (file === null) return undefined;
  assert(file.length > 0, "a notes file needs a name");
  if (!existsSync(file)) throw new CliError(`--notes file not found: ${file}`, 2);
  const notes: unknown = JSON.parse(readFileSync(file, "utf8"));
  assert(notes !== undefined, "parsed notes must exist");
  return notes;
}

function runBody(args: readonly string[]): Record<string, unknown> {
  for (const flag of REMOVED_RUN_FLAGS) {
    if (!hasFlag(args, flag)) continue;
    const instead = "use --parallel, --time-budget-ms or --max-cost-usd";
    throw new CliError(`${flag} was removed; ${instead}`, 2);
  }
  const url = flagValue(args, "--url");
  const targetRoot = flagValue(args, "--target-root");
  const instruction = flagValue(args, "--instruction");
  const verification = parseVerificationFlags(args);
  const kind = verification?.["kind"];
  const fresh = kind !== undefined && kind !== "explore" && targetRoot !== null;
  if (instruction === null || (url === null && !fresh)) {
    throw new CliError("run needs --instruction and either --url or fresh --target-root", 2);
  }
  assert(instruction.length > 0, "a run needs instruction text");
  const integer = (flag: string, min: number, max: number): number | undefined =>
    parsePositiveInt(flagValue(args, flag), flag, min, max) ?? undefined;
  return {
    targetUrl: url ?? undefined,
    instruction,
    parallel: integer("--parallel", PARALLEL_MIN, PARALLEL_MAX),
    recording: hasFlag(args, "--fast") ? "fast" : "full",
    timeBudgetMs: integer("--time-budget-ms", TIME_BUDGET_MIN_MS, TIME_BUDGET_MAX_MS),
    maxTokens: integer("--max-tokens", 1_000, TOKENS_MAX),
    maxCostUsd: costFlag(args),
    targetRoot,
    targetInstance: flagValue(args, "--target-instance"),
    verification: verification ?? undefined,
    confirmsElsewhere: hasFlag(args, "--confirm-elsewhere") || undefined,
    notes: notesFlag(args),
  };
}

function printRun(args: readonly string[], result: Json, sessions: SessionRow[]): void {
  assert(Object.keys(result).length > 0, "a run result must not be empty");
  if (hasFlag(args, "--json")) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else printSessionsHuman(sessions);
}

async function commandRun(args: readonly string[]): Promise<number> {
  const body = runBody(args);
  const timeoutFlag = parsePositiveInt(
    flagValue(args, "--timeout"), "--timeout", 1, WAIT_TIMEOUT_MAX_SEC,
  );
  await ensureChromiumForRun();
  const started = await request("POST", "/api/sessions", body);
  const sessions = sessionsOf(started);
  if (!hasFlag(args, "--wait")) {
    printRun(args, started, sessions);
    return 0;
  }
  const budgetsMs = sessions.map((session) => session.timeBudgetMs ?? TIME_BUDGET_MAX_MS);
  const timeoutSec = timeoutFlag ?? Math.max(...budgetsMs) / 1_000 + WAIT_GRACE_SEC;
  const final = await waitForSessions(sessions.map((session) => session.id), timeoutSec);
  printRun(args, { groupId: started["groupId"] ?? null, sessions: final }, final);
  return runExitCode(final);
}

async function commandNotebook(args: readonly string[]): Promise<number> {
  const id = args.find((arg) => !arg.startsWith("--"));
  if (id === undefined) throw new CliError("notebook needs a session id", 2);
  const path = `/api/sessions/${encodeURIComponent(id)}/notebook?full=1`;
  const { notebook } = await request("GET", path);
  if (notebook === null || notebook === undefined) throw new CliError("no notebook yet", 4);
  assert(typeof notebook === "object", "a notebook is an object");
  process.stdout.write(`${JSON.stringify(notebook)}\n`);
  return 0;
}

async function commandStop(args: readonly string[]): Promise<number> {
  const id = flagValue(args, "--id") ?? args.find((arg) => !arg.startsWith("--")) ?? null;
  if (id === null) {
    throw new CliError("stop needs a session id", 2);
  }
  const result = await request("POST", `/api/sessions/${encodeURIComponent(id)}/stop`, {});
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

async function commandPauseResume(args: readonly string[], resume: boolean): Promise<number> {
  const id = flagValue(args, "--id") ?? args.find((arg) => !arg.startsWith("--")) ?? null;
  if (id === null) {
    throw new CliError(`${resume ? "resume" : "pause"} needs a session id`, 2);
  }
  const action = resume ? "resume" : "pause";
  const result = await request("POST", `/api/sessions/${encodeURIComponent(id)}/${action}`, {});
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

async function commandSettings(args: readonly string[]): Promise<number> {
  const response = await request("GET", "/api/settings");
  if (hasFlag(args, "--json")) {
    process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
    return 0;
  }
  const settings = response["settings"] as Json | undefined;
  process.stdout.write(`${JSON.stringify(settings ?? {}, null, 2)}\n`);
  return 0;
}

const USAGE = `replay <command> [flags]

Session commands:
  health                                   Show server and model status
  list [--json]                            List sessions
  show <id> [--json]                       Show one session and its steps
  run --url URL --instruction TEXT         Start an agent run
      [--parallel 1..8] [--time-budget-ms N] [--fast]
      [--max-tokens N] [--max-cost-usd N]
      [--target-root DIR] [--target-instance NAME]
      [--kind bootstrap|commit|pr|explore] [--fresh-targets|--no-fresh-targets]
      [--revision REF] [--base REF] [--mode ID]
      [--browser-engine chromium|firefox|webkit] [--shell|--no-shell]
      [--shell-driver target-exec|remote-http] [--fault-plan NAME]
      [--arms black-box|white-box|both|comma-list]
      [--notes FILE] [--confirm-elsewhere]
      [--wait] [--timeout seconds] [--json]
  notebook <id>                            Print the full notes of a session as JSON
  stop <id>                                Stop a running session
  pause <id>                               Pause before the next agent action
  resume <id>                              Resume a paused session
  settings [--json]                        Show model provider settings

Environment:
  REPLAY_WEB_URL                           Server URL (default ${DEFAULT_BASE_URL})
`;

const WEB_COMMANDS: Readonly<Record<string, (args: readonly string[]) => Promise<number>>> = {
  health: commandHealth,
  list: commandList,
  show: commandShow,
  run: commandRun,
  notebook: commandNotebook,
  stop: commandStop,
  pause: (args) => commandPauseResume(args, false),
  resume: (args) => commandPauseResume(args, true),
  settings: commandSettings,
};

export function isWebCommand(command: string): boolean {
  assert(command.length > 0, "web command must not be empty");
  assert(Object.keys(WEB_COMMANDS).length > 0, "web command registry must not be empty");
  return Object.prototype.hasOwnProperty.call(WEB_COMMANDS, command);
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined || command === "--help" || command === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  const handler = WEB_COMMANDS[command];
  if (handler === undefined) {
    throw new CliError(`unknown command: ${command}`, 2);
  }
  return handler(args);
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      if (error instanceof CliError) {
        process.stderr.write(`error: ${error.message}\n`);
        process.exitCode = error.exitCode;
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`error: ${message}\n`);
      process.exitCode = 1;
    });
}
