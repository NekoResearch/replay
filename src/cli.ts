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
`;

function assertArgvBounded(argv: readonly string[]): void {
  if (argv.length > MAX_ARGV_TOKENS) {
    throw new UsageError(`too many arguments, limit is ${MAX_ARGV_TOKENS}`);
  }
}

function parseNumberFlag(key: string, value: string): number {
  assert(key.length > 0, "flag key must not be empty");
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
  const value = flags[key];
  return typeof value === "string" ? value : fallback;
}

function optionalStringFlag(flags: Flags, key: string): string | null {
  assert(key.length > 0, "flag key must not be empty");
  const value = flags[key];
  return typeof value === "string" ? value : null;
}

function optionalNumberFlag(flags: Flags, key: string): number | null {
  assert(key.length > 0, "flag key must not be empty");
  const value = flags[key];
  return typeof value === "number" ? value : null;
}

function boolFlag(flags: Flags, key: string): boolean {
  assert(key.length > 0, "flag key must not be empty");
  return flags[key] === true;
}

function printJson(value: unknown): void {
  assert(value !== undefined, "json output must be defined");
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printLine(line: string): void {
  assert(line.length > 0, "output line must not be empty");
  process.stdout.write(`${line}\n`);
}

function formatMs(value: number | null): string {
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
  if (port !== null && (port < 1024 || port > 65_535)) {
    throw new UsageError("--port must be in [1024, 65535]");
  }
}

function validateTail(tail: number | null): void {
  if (tail !== null && (tail < 1 || tail > 10_000)) {
    throw new UsageError("--tail must be in [1, 10000]");
  }
}

function validateTelemetryLimit(limit: number | null): number {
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
};

export function isTargetCommand(command: string): boolean {
  assert(command.length > 0, "target command must not be empty");
  assert(Object.keys(COMMANDS).length > 0, "target command registry must not be empty");
  return Object.prototype.hasOwnProperty.call(COMMANDS, command);
}

export async function main(argv: readonly string[]): Promise<void> {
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
    if (error instanceof ManifestError || error instanceof TargetError) {
      process.stderr.write(`error: ${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`error: ${detail}\n`);
    process.exitCode = 1;
  });
}
