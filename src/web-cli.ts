import { createInterface } from "node:readline/promises";
import { CliError } from "./errors.ts";
import { assert } from "./manifest.ts";
import { BROWSER_ACTIONS_MAX } from "./core/limits.ts";
import {
  MAX_SESSION_TIME_BUDGET_MS,
  MIN_SESSION_TIME_BUDGET_MS,
} from "./core/time-budget.ts";
import { ArmPolicyError, parseDiscoveryArms } from "./core/arms.ts";

export { CliError } from "./errors.ts";

const DEFAULT_BASE_URL = "http://127.0.0.1:4174";
const REQUEST_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 1_000;
const WAIT_TIMEOUT_DEFAULT_SEC = 300;
const WAIT_TIMEOUT_MAX_SEC = 900;
const CHROMIUM_INSTALL_TIMEOUT_MS = 10 * 60_000;
const TERMINAL_STATUSES = new Set(["completed", "completed_deadline", "failed", "stopped"]);

type Json = Record<string, unknown>;

interface SessionRow {
  readonly id: string;
  readonly status: string;
  readonly verdict: string;
  readonly direction?: string | null;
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
  const direction = session.direction ? ` [${session.direction}]` : "";
  const summary = session.summary ? ` · ${session.summary.slice(0, 80)}` : "";
  const steps = session.stepCount ?? 0;
  process.stdout.write(
    `${session.id}${direction} ${session.status}/${session.verdict} steps=${steps}${summary}\n`,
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
        const tool = String(data["tool"]);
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

function parseVerificationFlags(args: readonly string[]): Record<string, unknown> | null {
  const kind = flagValue(args, "--kind");
  const revision = flagValue(args, "--revision");
  const base = flagValue(args, "--base");
  const mode = flagValue(args, "--mode");
  const engine = flagValue(args, "--browser-engine");
  const freshRaw = hasFlag(args, "--fresh-targets")
    ? true
    : hasFlag(args, "--no-fresh-targets")
      ? false
      : undefined;
  const shellRaw = hasFlag(args, "--shell")
    ? true
    : hasFlag(args, "--no-shell")
      ? false
      : undefined;
  const shellDriver = flagValue(args, "--shell-driver");
  if (shellDriver !== null && shellDriver !== "target-exec" && shellDriver !== "remote-http") {
    throw new CliError("--shell-driver must be target-exec or remote-http", 2);
  }
  const faultPlan = flagValue(args, "--fault-plan");
  const armsRaw = flagValue(args, "--arms");
  let discoveryArms: readonly string[] | null = null;
  if (armsRaw !== null) {
    try {
      discoveryArms = parseDiscoveryArms(armsRaw);
    } catch (error) {
      if (error instanceof ArmPolicyError) {
        throw new CliError(`--arms: ${error.message}`, 2);
      }
      throw error;
    }
  }
  const provided =
    kind !== null ||
    revision !== null ||
    base !== null ||
    mode !== null ||
    engine !== null ||
    freshRaw !== undefined ||
    shellRaw !== undefined ||
    shellDriver !== null ||
    faultPlan !== null ||
    discoveryArms !== null;
  if (!provided) {
    return null;
  }
  assert(provided, "verification flags must be present");
  const verification: Record<string, unknown> = {};
  if (kind !== null) {
    verification["kind"] = kind;
  }
  if (revision !== null) {
    verification["revision"] = revision;
  }
  if (base !== null) {
    verification["base"] = base;
  }
  if (mode !== null) {
    verification["mode"] = mode;
  }
  if (freshRaw !== undefined) {
    verification["freshTargets"] = freshRaw;
  }
  if (discoveryArms !== null) {
    verification["discoveryArms"] = discoveryArms;
  }
  const driverConfig = buildCliDriverConfig(engine, shellRaw, shellDriver, faultPlan);
  if (driverConfig !== undefined) {
    verification["driverConfig"] = driverConfig;
  }
  return verification;
}

async function commandRun(args: readonly string[]): Promise<number> {
  const url = flagValue(args, "--url");
  const targetRoot = flagValue(args, "--target-root");
  const instruction = flagValue(args, "--instruction");
  const verification = parseVerificationFlags(args);
  const freshRun = verification !== null &&
    verification["kind"] !== undefined &&
    verification["kind"] !== "explore" &&
    targetRoot !== null;
  if (instruction === null || (url === null && !freshRun)) {
    throw new CliError("run needs --instruction and either --url or fresh --target-root", 2);
  }
  const directionsRaw = flagValue(args, "--directions");
  const directions = directionsRaw === null || directionsRaw === "auto"
    ? directionsRaw
    : parsePositiveInt(directionsRaw, "--directions", 1, 12);
  const maxSteps = parsePositiveInt(
    flagValue(args, "--max-steps"),
    "--max-steps",
    1,
    BROWSER_ACTIONS_MAX,
  );
  const timeBudgetMs = parsePositiveInt(
    flagValue(args, "--time-budget-ms"),
    "--time-budget-ms",
    MIN_SESSION_TIME_BUDGET_MS,
    MAX_SESSION_TIME_BUDGET_MS,
  );
  const maxTokens = parsePositiveInt(
    flagValue(args, "--max-tokens"),
    "--max-tokens",
    1_000,
    50_000_000,
  );
  const maxCostRaw = flagValue(args, "--max-cost-usd");
  let maxCostUsd: number | null = null;
  if (maxCostRaw !== null) {
    const parsedCost = Number(maxCostRaw);
    if (!Number.isFinite(parsedCost) || parsedCost <= 0 || parsedCost > 1_000) {
      throw new CliError("--max-cost-usd must be a number in (0, 1000]", 2);
    }
    maxCostUsd = parsedCost;
  }
  const timeoutSec =
    parsePositiveInt(flagValue(args, "--timeout"), "--timeout", 1, WAIT_TIMEOUT_MAX_SEC) ??
    WAIT_TIMEOUT_DEFAULT_SEC;
  const body: Record<string, unknown> = {
    targetUrl: url ?? undefined,
    instruction,
    directions: directions ?? undefined,
    recording: hasFlag(args, "--fast") ? "fast" : "full",
    maxSteps: maxSteps ?? undefined,
    timeBudgetMs: timeBudgetMs ?? undefined,
    maxTokens: maxTokens ?? undefined,
    maxCostUsd: maxCostUsd ?? undefined,
    targetRoot,
    targetInstance: flagValue(args, "--target-instance"),
    verification: verification ?? undefined,
  };
  await ensureChromiumForRun();
  const started = await request("POST", "/api/sessions", body);
  const sessions = sessionsOf(started);
  const ids = sessions.map((session) => session.id);
  if (!hasFlag(args, "--wait")) {
    if (hasFlag(args, "--json")) {
      process.stdout.write(`${JSON.stringify(started, null, 2)}\n`);
    } else {
      printSessionsHuman(sessions);
    }
    return 0;
  }
  const final = await waitForSessions(ids, timeoutSec);
  if (hasFlag(args, "--json")) {
    process.stdout.write(
      `${JSON.stringify({ groupId: started["groupId"] ?? null, sessions: final }, null, 2)}\n`,
    );
  } else {
    printSessionsHuman(final);
  }
  return runExitCode(final);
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

function takeoverArgs(action: string, args: readonly string[]): Record<string, unknown> {
  const rawJson = flagValue(args, "--args");
  if (rawJson !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new CliError("--args must be a JSON object", 2);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new CliError("--args must be a JSON object", 2);
    }
    return parsed as Record<string, unknown>;
  }
  const result: Record<string, unknown> = {};
  const ref = flagValue(args, "--ref");
  const text = flagValue(args, "--text");
  const key = flagValue(args, "--key");
  const url = flagValue(args, "--url");
  const direction = flagValue(args, "--direction");
  const amount = flagValue(args, "--amount");
  if (ref !== null) {
    result["ref"] = ref;
  }
  if (text !== null) {
    result["text"] = text;
  }
  if (key !== null) {
    result["key"] = key;
  }
  if (url !== null) {
    result["url"] = url;
  }
  if (direction !== null) {
    result["direction"] = direction;
  }
  if (amount !== null) {
    const parsed = Number(amount);
    if (!Number.isInteger(parsed)) {
      throw new CliError("--amount must be an integer", 2);
    }
    result["amount"] = parsed;
  }
  assert(action.length > 0, "takeover action must not be empty");
  return result;
}

async function commandTakeover(args: readonly string[]): Promise<number> {
  const id = args.find((arg) => !arg.startsWith("--"));
  const idIndex = id === undefined ? -1 : args.indexOf(id);
  const action = idIndex >= 0 ? args[idIndex + 1] : undefined;
  if (id === undefined || action === undefined || action.startsWith("--")) {
    throw new CliError("takeover needs a session id and action", 2);
  }
  const actionArgs = args.slice(idIndex + 2);
  const payload = { action, args: takeoverArgs(action, actionArgs) };
  const result = await request(
    "POST",
    `/api/sessions/${encodeURIComponent(id)}/takeover`,
    payload,
  );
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
      [--directions auto|1..12] [--time-budget-ms N] [--max-steps N] [--fast]
      [--max-tokens N] [--max-cost-usd N]
      [--target-root DIR] [--target-instance NAME]
      [--kind bootstrap|commit|pr|explore] [--fresh-targets|--no-fresh-targets]
      [--revision REF] [--base REF] [--mode ID]
      [--browser-engine chromium|firefox|webkit] [--shell|--no-shell]
      [--shell-driver target-exec|remote-http] [--fault-plan NAME]
      [--arms black-box|white-box|both|comma-list]
      [--wait] [--timeout seconds] [--json]
  stop <id>                                Stop a running session
  pause <id>                               Pause before the next agent action
  resume <id>                              Resume a paused session
  takeover <id> <action> [--args JSON]     Run one audited human action while paused
      actions: snapshot|click|type|press|navigate|scroll|resize|back|reload
      flags: --ref e1 --text TEXT --key KEY --url URL --direction down --amount 600
  settings [--json]                        Show model provider settings

Environment:
  REPLAY_WEB_URL                           Server URL (default ${DEFAULT_BASE_URL})
`;

const WEB_COMMANDS: Readonly<Record<string, (args: readonly string[]) => Promise<number>>> = {
  health: commandHealth,
  list: commandList,
  show: commandShow,
  run: commandRun,
  stop: commandStop,
  pause: (args) => commandPauseResume(args, false),
  resume: (args) => commandPauseResume(args, true),
  takeover: commandTakeover,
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
