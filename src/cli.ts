import { readFileSync, statSync } from "node:fs";
import {
  buildTarget,
  downTarget,
  execInTarget,
  readLogs,
  resetTarget,
  statusTarget,
  upTarget,
  type StatusReport,
} from "./target.ts";
import { TargetError, UsageError } from "./errors.ts";
import { assert, ManifestError } from "./manifest.ts";
import { targetPaths, readManifest } from "./state.ts";
import { closeSharedBrowsers } from "./server/browser.ts";
import {
  InvariantProfileFileError,
  invariantProfilePath,
  readInvariantProfileLayer,
  resolveInvariantProfile,
  writeInvariantProfileFile,
} from "./server/invariant-profile.ts";
import { InvariantProfileError } from "./core/invariants/profile.ts";
import { INVARIANT_PROFILE_BYTES_MAX } from "./core/invariants/limits.ts";
import { checkExitCode, runCheck as runDeterministicCheck } from "./verifier/check.ts";
import { assertBrowserEngine, type ShellBackend } from "./verifier/contracts.ts";
import {
  parseSinceMs,
  readTelemetry,
  type TelemetryEvent,
} from "./telemetry.ts";
import { verifyTarget } from "./verify.ts";

type FlagType = "string" | "number" | "boolean";
type FlagValue = string | number | boolean;
type Flags = Record<string, FlagValue>;
type Handler = (flags: Flags, rest: string[]) => Promise<void>;

interface CommandSpec {
  readonly flags: Record<string, FlagType>;
  readonly handler: Handler;
}

const MAX_ARGV_TOKENS = 256;

const COMMON_FLAGS: Record<string, FlagType> = {
  root: "string",
  name: "string",
  json: "boolean",
};

const USAGE = `replay <command> [flags]

Target commands:
  build   Build the target image for the current git revision
  up      Create and start a target instance in a mode, wait until healthy
  status  Show instance state, mode and health
  ps      List instances for this root
  logs    Print container or compose logs
  telemetry Show runtime, service and proxy telemetry events
  reset   Recreate an instance fresh on the same port and mode
  down    Destroy an instance (or --all)
  exec    Run a command inside the instance: exec -- <cmd...>
  verify  Build, boot, probe, reset, probe, destroy and report timings
  check   Run deterministic claims and regressions from fresh state, without an agent
  invariant-profile  Read or write the target invariant profile

Flags:
  --root <dir>      Project root containing .replay/target.json (default: cwd)
  --name <name>     Instance name (default: default)
  --mode <id>       Target mode, for example full or mock (default: manifest default)
  --port <port>     Fixed host port for up
  --no-build        Skip build on up
  --all             Destroy every instance in down
  --tail <n>        Log lines (default: 100)
  --service <name>  Compose service for logs, exec or telemetry filter
  --kind <kind>     Telemetry kind filter, for example lifecycle or state
  --limit <n>       Telemetry events returned, 1 to 5000 (default: 200)
  --since <time>    Telemetry lower bound, epoch ms or ISO time
  --json            Machine-readable output

Check flags:
  --claim <ids>      Comma-separated claim ids (default all)
  --regression <ids> Comma-separated regression ids (default all)
  --base <ref>       Base Git ref for differential_json checks
  --artifacts <dir>  Artifact directory (default .replay/.state/verify/checks/<id>)
  --timeout-ms <n>   Check time limit in ms (default 900000, range 1000..3600000)
  --browser-engine <engine>  chromium, firefox or webkit (default chromium)
  --shell-driver <driver>    target-exec or remote-http (default target-exec)
  --fault-plan <name>        Fault plan from the verification profile

Invariant profile flags:
  --file <path>              Write an invariant profile from a JSON file
  --set <json>               Write an invariant profile from inline JSON
  --json                     Machine-readable output
`;

function assertArgvBounded(argv: readonly string[]): void {
  assert(Array.isArray(argv), "argv must be an array");
  assert(MAX_ARGV_TOKENS > 0, "argv token limit must be positive");
  if (argv.length > MAX_ARGV_TOKENS) {
    throw new UsageError(`too many arguments, limit is ${MAX_ARGV_TOKENS}`);
  }
}

function parseNumberFlag(key: string, value: string): number {
  assert(key.length > 0, "flag key must not be empty");
  assert(typeof value === "string", "flag number value must be text");
  if (value.length === 0 || value.length > 40) {
    throw new UsageError(`flag --${key} must be a bounded integer`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new UsageError(`flag --${key} must be an integer`);
  }
  return parsed;
}

function parseFlags(
  argv: readonly string[],
  spec: Record<string, FlagType>,
): { flags: Flags; rest: string[] } {
  assertArgvBounded(argv);
  assert(Object.keys(spec).length > 0, "flag spec must not be empty");
  const flags: Flags = {};
  const rest: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const token = argv[index] ?? "";
    assert(index < argv.length, "flag index must stay in bounds");
    if (token === "--") {
      rest.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith("--")) {
      throw new UsageError(`unexpected argument: ${token}`);
    }
    const equalsAt = token.indexOf("=");
    const key = equalsAt === -1 ? token.slice(2) : token.slice(2, equalsAt);
    const type = spec[key];
    if (type === undefined) {
      throw new UsageError(`unknown flag: --${key}`);
    }
    if (type === "boolean") {
      if (equalsAt !== -1) {
        throw new UsageError(`flag --${key} takes no value`);
      }
      flags[key] = true;
      index += 1;
      continue;
    }
    const inlineValue = equalsAt === -1 ? null : token.slice(equalsAt + 1);
    const value = inlineValue ?? argv[index + 1];
    if (value === undefined) {
      throw new UsageError(`flag --${key} needs a value`);
    }
    flags[key] = type === "number" ? parseNumberFlag(key, value) : value;
    index += equalsAt === -1 ? 2 : 1;
  }
  assert(rest.length <= MAX_ARGV_TOKENS, "rest args must stay bounded");
  return { flags, rest };
}

function stringFlag(flags: Flags, key: string, fallback: string): string {
  assert(key.length > 0, "flag key must not be empty");
  assert(flags !== null && typeof flags === "object", "flag map must exist");
  const value = flags[key];
  return typeof value === "string" ? value : fallback;
}

function optionalStringFlag(flags: Flags, key: string): string | null {
  assert(key.length > 0, "flag key must not be empty");
  assert(flags !== null && typeof flags === "object", "flag map must exist");
  const value = flags[key];
  return typeof value === "string" ? value : null;
}

function optionalNumberFlag(flags: Flags, key: string): number | null {
  assert(key.length > 0, "flag key must not be empty");
  assert(flags !== null && typeof flags === "object", "flag map must exist");
  const value = flags[key];
  return typeof value === "number" ? value : null;
}

function boolFlag(flags: Flags, key: string): boolean {
  assert(key.length > 0, "flag key must not be empty");
  assert(flags !== null && typeof flags === "object", "flag map must exist");
  return flags[key] === true;
}

function printJson(value: unknown): void {
  assert(value !== undefined, "json output must be defined");
  assert(typeof JSON.stringify === "function", "JSON serializer must exist");
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printLine(line: string): void {
  assert(line.length > 0, "output line must not be empty");
  assert(typeof line === "string", "output line must be text");
  process.stdout.write(`${line}\n`);
}

function formatMs(value: number | null): string {
  assert(value === null || Number.isFinite(value), "millisecond value must be finite");
  assert(value === null || Number.isInteger(Math.round(value)), "millisecond rounding valid");
  return value === null ? "n/a" : `${Math.round(value)}ms`;
}

function statusLine(report: StatusReport, verbose: boolean): string {
  assert(report.name.length > 0, "status report needs a name");
  const state = report.healthy && report.live ? "healthy" : "unhealthy";
  const base = `${report.name}\t${report.targetId}\t${report.mode}\t${report.targetMode}\t${state}`;
  const line = `${base}\t${report.entryUrl}`;
  return verbose ? `${line}\tready=${formatMs(report.readyMs)}` : line;
}

function validatePort(port: number | null): void {
  assert(port === null || Number.isInteger(port), "port must be an integer");
  if (port !== null && (port < 1024 || port > 65_535)) {
    throw new UsageError("--port must be in [1024, 65535]");
  }
}

function validateTail(tail: number | null): void {
  assert(tail === null || Number.isInteger(tail), "tail must be an integer");
  if (tail !== null && (tail < 1 || tail > 10_000)) {
    throw new UsageError("--tail must be in [1, 10000]");
  }
}

function validateTelemetryLimit(limit: number | null): number {
  assert(limit === null || Number.isInteger(limit), "telemetry limit must be an integer");
  if (limit === null) {
    return 200;
  }
  if (limit < 1 || limit > 5_000) {
    throw new UsageError("--limit must be in [1, 5000]");
  }
  return limit;
}

function telemetryLine(event: TelemetryEvent): string {
  assert(event.kind.length > 0, "telemetry event needs a kind");
  assert(event.service.length > 0, "telemetry event needs a service");
  const ts = typeof event.ts === "number" ? new Date(event.ts).toISOString() : (event.ts ?? "-");
  const name = typeof event["name"] === "string" ? event["name"] : "";
  const data = event["data"] === undefined ? "" : ` ${JSON.stringify(event["data"])}`;
  const raw = `${ts} ${event.service} ${event.kind} ${name}${data}`.trim();
  return raw.length > 300 ? `${raw.slice(0, 297)}...` : raw;
}

async function runBuild(flags: Flags): Promise<void> {
  assert(flags !== undefined, "build flags required");
  assert(typeof flags === "object" && flags !== null, "build flag map valid");
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const result = await buildTarget(paths, manifest);
  if (boolFlag(flags, "json")) {
    printJson({ targetId: manifest.id, ...result });
    return;
  }
  const image = result.image ?? "compose";
  printLine(`built ${manifest.id} rev=${result.rev} image=${image} in ${formatMs(result.buildMs)}`);
}

async function runUp(flags: Flags): Promise<void> {
  assert(flags !== undefined, "up flags required");
  assert(typeof flags === "object" && flags !== null, "up flag map valid");
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const port = optionalNumberFlag(flags, "port");
  validatePort(port);
  const result = await upTarget(paths, manifest, {
    name: stringFlag(flags, "name", "default"),
    port,
    skipBuild: boolFlag(flags, "no-build"),
    mode: optionalStringFlag(flags, "mode"),
  });
  if (boolFlag(flags, "json")) {
    printJson({ created: result.created, ...result.state });
    return;
  }
  const verb = result.created ? "started" : "already healthy";
  const state = result.state;
  printLine(
    `target ${state.targetId} instance=${state.name} mode=${state.targetMode} ${verb} at ` +
      `${state.entryUrl} (ready ${formatMs(state.readyMs)})`,
  );
}

async function runStatus(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "status flags required");
  assert(rest.length === 0, "status takes no positional args");
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const name = optionalStringFlag(flags, "name");
  const reports = await statusTarget(paths, manifest, name);
  if (boolFlag(flags, "json")) {
    printJson(reports);
    return;
  }
  if (reports.length === 0) {
    printLine("no target instances");
    return;
  }
  for (const report of reports) {
    printLine(statusLine(report, true));
  }
}

async function runPs(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "ps flags required");
  assert(rest.length === 0, "ps takes no positional args");
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const reports = await statusTarget(paths, manifest, null);
  if (boolFlag(flags, "json")) {
    printJson(reports);
    return;
  }
  if (reports.length === 0) {
    printLine("no target instances");
    return;
  }
  for (const report of reports) {
    printLine(statusLine(report, false));
  }
}

async function runLogs(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "logs flags required");
  assert(rest.length === 0, "logs takes no positional args");
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const tail = optionalNumberFlag(flags, "tail");
  validateTail(tail);
  const text = await readLogs(paths, manifest, stringFlag(flags, "name", "default"), {
    tail: tail ?? 100,
    service: optionalStringFlag(flags, "service"),
  });
  if (text.length === 0) {
    return;
  }
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

async function runTelemetry(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "telemetry flags required");
  assert(rest.length === 0, "telemetry takes no positional args");
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const sinceRaw = optionalStringFlag(flags, "since");
  const sinceMs = parseSinceMs(sinceRaw);
  if (sinceRaw !== null && sinceMs === null) {
    throw new UsageError("--since must be epoch milliseconds or an ISO timestamp");
  }
  const filter = {
    service: optionalStringFlag(flags, "service"),
    kind: optionalStringFlag(flags, "kind"),
    sinceMs,
    limit: validateTelemetryLimit(optionalNumberFlag(flags, "limit")),
  };
  const result = await readTelemetry(
    paths,
    manifest,
    stringFlag(flags, "name", "default"),
    filter,
  );
  if (boolFlag(flags, "json")) {
    printJson(result);
    return;
  }
  if (!result.exists) {
    printLine(`no telemetry for instance ${result.instance}`);
    return;
  }
  if (result.events.length === 0) {
    printLine(`no telemetry events for instance ${result.instance}`);
    return;
  }
  for (const event of result.events) {
    printLine(telemetryLine(event));
  }
}

async function runReset(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "reset flags required");
  assert(rest.length === 0, "reset takes no positional args");
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const result = await resetTarget(paths, manifest, stringFlag(flags, "name", "default"));
  if (boolFlag(flags, "json")) {
    printJson({ resetMs: result.resetMs, ...result.state });
    return;
  }
  const state = result.state;
  const summary = `reset ${state.name} mode=${state.targetMode} at ${state.entryUrl}`;
  printLine(`${summary} in ${formatMs(result.resetMs)}`);
}

async function runDown(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "down flags required");
  assert(rest.length === 0, "down takes no positional args");
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const destroyed = await downTarget(paths, manifest, {
    name: stringFlag(flags, "name", "default"),
    all: boolFlag(flags, "all"),
  });
  if (boolFlag(flags, "json")) {
    printJson({ destroyed });
    return;
  }
  const line = destroyed.length === 0 ? "nothing to destroy" : `destroyed ${destroyed.join(", ")}`;
  printLine(line);
}

async function runExec(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "exec flags required");
  assert(Array.isArray(rest), "exec arguments must be an array");
  if (rest.length === 0) {
    throw new UsageError("exec needs a command after --");
  }
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const code = await execInTarget(
    paths,
    manifest,
    stringFlag(flags, "name", "default"),
    rest,
    optionalStringFlag(flags, "service"),
  );
  if (code !== 0) {
    throw new TargetError(`exec exited with code ${code}`);
  }
}

function verifyLines(report: Awaited<ReturnType<typeof verifyTarget>>): string[] {
  assert(report.targetId.length > 0, "verify report needs a target id");
  assert(report.mode.length > 0, "verify report needs a mode");
  assert(typeof report.ok === "boolean", "verify report ok flag must be boolean");
  const verdict = report.ok ? "PASS" : "FAIL";
  const statuses = `${report.firstProbe?.status ?? "none"}/${report.resetProbe?.status ?? "none"}`;
  const lines = [
    `verify ${report.targetId} mode=${report.mode}: ${verdict}`,
    `  build=${formatMs(report.buildMs)} ready=${formatMs(report.readyMs)} ` +
      `reset=${formatMs(report.resetMs)} down=${formatMs(report.downMs)}`,
    `  entry=${report.entryUrl ?? "none"} status=${statuses} cleanedUp=${report.cleanedUp}`,
  ];
  if (report.error !== null) {
    lines.push(`  error=${report.error}`);
  }
  return lines;
}

async function runVerify(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "verify flags required");
  assert(typeof flags === "object" && flags !== null, "verify flag map valid");
  assert(rest.length === 0, "verify takes no positional args");
  const paths = targetPaths(stringFlag(flags, "root", process.cwd()));
  const manifest = readManifest(paths);
  const report = await verifyTarget(paths, manifest, {
    mode: optionalStringFlag(flags, "mode"),
  });
  if (boolFlag(flags, "json")) {
    printJson(report);
  } else {
    for (const line of verifyLines(report)) {
      printLine(line);
    }
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}

function idListFlag(flags: Flags, key: string): string[] | null {
  assert(key.length > 0, "id list flag needs a key");
  const raw = optionalStringFlag(flags, key);
  if (raw === null) {
    return null;
  }
  const ids = raw.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
  if (ids.length === 0) {
    throw new UsageError(`--${key} needs at least one id`);
  }
  if (ids.length > 200) {
    throw new UsageError(`--${key} must contain at most 200 ids`);
  }
  assert(ids.length >= 1 && ids.length <= 200, "id list flag must stay bounded");
  return ids;
}

function clip(text: string, max: number): string {
  assert(max > 0, "clip limit must be positive");
  assert(typeof text === "string", "clip input must be a string");
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function checkLines(result: Awaited<ReturnType<typeof runDeterministicCheck>>): string[] {
  assert(result.checkId.length > 0, "check result needs an id");
  assert(Array.isArray(result.claims) && Array.isArray(result.regressions), "check result lists");
  const claimsPassed = result.claims.filter((claim) => claim.outcome === "passed").length;
  const regressionsPassed =
    result.regressions.filter((regression) => regression.outcome === "passed").length;
  const lines = [
    `check ${result.targetId} mode=${result.mode} rev=${result.revision}: ` +
      result.verdict.toUpperCase(),
    `  claims ${claimsPassed}/${result.claims.length} passed`,
    `  regressions ${regressionsPassed}/${result.regressions.length} passed`,
    `  findings ${result.findings.length} confirmed, ` +
      `${result.quarantinedFindings.length} quarantined`,
    `  duration ${formatMs(result.durationMs)} artifacts ${result.artifactsDir}`,
  ];
  for (const claim of result.claims) {
    if (claim.outcome !== "passed") {
      lines.push(`  claim ${claim.claimId}: ${claim.outcome} ${clip(claim.reason, 160)}`);
    }
  }
  for (const regression of result.regressions) {
    if (regression.outcome !== "passed") {
      lines.push(
        `  regression ${regression.candidateId}: ${regression.outcome} ` +
          `${clip(regression.reason, 160)}`,
      );
    }
  }
  if (result.cleanup.error !== null) {
    lines.push(`  cleanup error: ${clip(result.cleanup.error, 200)}`);
  }
  if (!result.cleanup.removed) {
    lines.push("  cleanup: target instance was not removed");
  }
  assert(lines.length >= 5, "check output must include the summary lines");
  assert(lines.every((line) => line.length <= 500), "check output lines bounded");
  return lines;
}

function checkShellBackend(flags: Flags): ShellBackend | undefined {
  const raw = optionalStringFlag(flags, "shell-driver");
  if (raw === null) {
    return undefined;
  }
  assert(raw.length > 0, "shell driver flag must not be empty");
  if (raw !== "target-exec" && raw !== "remote-http") {
    throw new UsageError("--shell-driver must be target-exec or remote-http");
  }
  assert(raw === "target-exec" || raw === "remote-http", "shell driver flag must be valid");
  return raw;
}

function checkBrowserEngine(flags: Flags): ReturnType<typeof assertBrowserEngine> | undefined {
  const raw = optionalStringFlag(flags, "browser-engine");
  if (raw === null) {
    return undefined;
  }
  assert(raw.length > 0, "browser engine flag must not be empty");
  try {
    const engine = assertBrowserEngine(raw);
    assert(engine.length > 0, "browser engine must not be empty");
    return engine;
  } catch {
    throw new UsageError("--browser-engine must be chromium, firefox or webkit");
  }
}

async function runCheck(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "check flags required");
  assert(rest.length === 0, "check takes no positional args");
  const timeoutMs = optionalNumberFlag(flags, "timeout-ms");
  if (timeoutMs !== null && (timeoutMs < 1_000 || timeoutMs > 3_600_000)) {
    throw new UsageError("--timeout-ms must be in [1000, 3600000]");
  }
  let result: Awaited<ReturnType<typeof runDeterministicCheck>>;
  try {
    result = await runDeterministicCheck({
      root: stringFlag(flags, "root", process.cwd()),
      mode: optionalStringFlag(flags, "mode"),
      base: optionalStringFlag(flags, "base"),
      claimIds: idListFlag(flags, "claim"),
      regressionIds: idListFlag(flags, "regression"),
      browserEngine: checkBrowserEngine(flags),
      shellBackend: checkShellBackend(flags),
      faultPlan: optionalStringFlag(flags, "fault-plan"),
      artifactsDir: optionalStringFlag(flags, "artifacts"),
      timeoutMs: timeoutMs ?? undefined,
    });
  } finally {
    await closeSharedBrowsers();
  }
  if (boolFlag(flags, "json")) {
    printJson(result);
  } else {
    for (const line of checkLines(result)) {
      printLine(line);
    }
  }
  process.exitCode = checkExitCode(result);
}

function parseInvariantProfileJson(text: string, label: string): Record<string, unknown> {
  assert(label.length > 0, "profile json input needs a label");
  assert(typeof text === "string", "profile json input must be text");
  if (Buffer.byteLength(text, "utf8") > INVARIANT_PROFILE_BYTES_MAX) {
    throw new UsageError(`${label} exceeds ${INVARIANT_PROFILE_BYTES_MAX} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UsageError(`${label} must be valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new UsageError(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

async function runInvariantProfile(flags: Flags, rest: string[]): Promise<void> {
  assert(flags !== undefined, "invariant profile flags required");
  assert(rest.length === 0, "invariant-profile takes no positional args");
  const root = stringFlag(flags, "root", process.cwd());
  const file = optionalStringFlag(flags, "file");
  const set = optionalStringFlag(flags, "set");
  if (file !== null && set !== null) {
    throw new UsageError("use either --file or --set for invariant-profile");
  }
  if (file !== null) {
    if (file.length > 1_000) throw new UsageError("--file path is too long");
    const size = statSync(file).size;
    if (size > INVARIANT_PROFILE_BYTES_MAX) {
      throw new UsageError(`--file exceeds ${INVARIANT_PROFILE_BYTES_MAX} bytes`);
    }
    writeInvariantProfileFile(root, parseInvariantProfileJson(
      readFileSync(file, "utf8"),
      "--file",
    ));
  } else if (set !== null) {
    writeInvariantProfileFile(root, parseInvariantProfileJson(set, "--set"));
  }
  const layer = readInvariantProfileLayer(root);
  const binding = resolveInvariantProfile(root, null);
  if (boolFlag(flags, "json")) {
    printJson({
      path: invariantProfilePath(root),
      profile: layer,
      effective: binding.config,
      id: binding.id,
      revision: binding.revision,
      hash: binding.hash,
      source: binding.source,
    });
    return;
  }
  printLine(
    `invariant profile ${binding.id} rev=${binding.revision} hash=${binding.hash.slice(0, 12)} ` +
      `source=${binding.source} path=${invariantProfilePath(root)}`,
  );
}

const COMMANDS: Record<string, CommandSpec> = {
  build: { flags: { ...COMMON_FLAGS }, handler: runBuild },
  up: {
    flags: { ...COMMON_FLAGS, port: "number", "no-build": "boolean", mode: "string" },
    handler: runUp,
  },
  status: { flags: { ...COMMON_FLAGS }, handler: runStatus },
  ps: { flags: { ...COMMON_FLAGS }, handler: runPs },
  logs: {
    flags: { ...COMMON_FLAGS, tail: "number", service: "string" },
    handler: runLogs,
  },
  telemetry: {
    flags: {
      ...COMMON_FLAGS,
      service: "string",
      kind: "string",
      limit: "number",
      since: "string",
    },
    handler: runTelemetry,
  },
  reset: { flags: { ...COMMON_FLAGS }, handler: runReset },
  down: { flags: { ...COMMON_FLAGS, all: "boolean" }, handler: runDown },
  exec: {
    flags: { ...COMMON_FLAGS, service: "string" },
    handler: runExec,
  },
  verify: { flags: { ...COMMON_FLAGS, mode: "string" }, handler: runVerify },
  check: {
    flags: {
      root: "string",
      json: "boolean",
      mode: "string",
      base: "string",
      claim: "string",
      regression: "string",
      artifacts: "string",
      "timeout-ms": "number",
      "browser-engine": "string",
      "shell-driver": "string",
      "fault-plan": "string",
    },
    handler: runCheck,
  },
  "invariant-profile": {
    flags: { ...COMMON_FLAGS, file: "string", set: "string" },
    handler: runInvariantProfile,
  },
};

export function isTargetCommand(command: string): boolean {
  assert(command.length > 0, "target command must not be empty");
  assert(Object.keys(COMMANDS).length > 0, "target command registry must not be empty");
  return Object.prototype.hasOwnProperty.call(COMMANDS, command);
}

export async function main(argv: readonly string[]): Promise<void> {
  assert(Array.isArray(argv), "main argv must be an array");
  assert(argv.every((item) => typeof item === "string"), "main argv tokens must be text");
  assertArgvBounded(argv);
  const command = argv[0];
  if (command === undefined || command === "--help" || command === "help") {
    process.stdout.write(USAGE);
    return;
  }
  if (argv.length === 2 && argv[1] === "--help") {
    process.stdout.write(USAGE);
    return;
  }
  const spec = COMMANDS[command];
  if (spec === undefined) {
    throw new UsageError(`unknown command: ${command}`);
  }
  const { flags, rest } = parseFlags(argv.slice(1), spec.flags);
  await spec.handler(flags, rest);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    if (error instanceof UsageError) {
      process.stderr.write(`error: ${error.message}\n\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    if (error instanceof ManifestError || error instanceof TargetError ||
      error instanceof InvariantProfileError || error instanceof InvariantProfileFileError) {
      process.stderr.write(`error: ${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`error: ${detail}\n`);
    process.exitCode = 1;
  });
}
