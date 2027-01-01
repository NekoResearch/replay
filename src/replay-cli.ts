import { isTargetCommand, main as runTargetCommand } from "./cli.ts";
import { TargetError, CliError, UsageError } from "./errors.ts";
import { runSkillCommand, runWebCommand } from "./local-cli.ts";
import { assert, ManifestError } from "./manifest.ts";
import { isWebCommand, main as runSessionCommand } from "./web-cli.ts";

const MAX_ARGV_TOKENS = 256;

const USAGE = `replay <command> [flags]

Target commands:
  build     Build the target image for the current git revision
  up        Create and start a target instance in a mode, wait until healthy
  status    Show instance state, mode and health
  ps        List instances for this root
  logs      Print container or compose logs
  telemetry Show runtime, service and proxy telemetry events
  reset     Recreate an instance fresh on the same port and mode
  down      Destroy an instance (or --all)
  exec      Run a command inside the instance: replay exec -- <cmd...>
  verify    Build, boot, probe, reset, probe, destroy and report timings
  check     Run deterministic claims and regressions from fresh state, without an agent
  reproduce Try one claimed bug in a fresh browser and print a verdict

Session commands:
  health    Show server and model status
  list      List sessions
  show <id> Show one session and its steps
  notebook <id> Print the full notes of a session as JSON
  run       Start an agent run
  stop <id> Stop a running session
  pause <id>   Pause a running session
  resume <id>  Resume a paused session
  settings  Show model provider settings

Target flags:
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
  --help            Show this help

Check flags:
  --claim <ids>      Comma-separated claim ids (default all)
  --regression <ids> Comma-separated regression ids (default all)
  --base <ref>       Base Git ref for differential_json checks
  --artifacts <dir>  Artifact directory
  --timeout-ms <n>   Check time limit in ms (default 900000)
  --browser-engine <engine>  chromium, firefox or webkit
  --shell-driver <driver>    target-exec or remote-http
  --fault-plan <name>        Fault plan from the verification profile
  --attach <name>            Use a running instance and leave it running

Reproduce flags:
  --claim <file> --url <url> --model <id>  Try one claimed bug once and print a verdict

Session flags:
  --url URL                URL of the target application
  --instruction TEXT       Instruction for the agent
  --parallel 1..8          Testers working at the same time (default 4)
  --time-budget-ms N       Session time budget, 120000 to 14400000 (default 1800000)
  --max-tokens N --max-cost-usd N  Spending limits
  --fast                   Skip video and trace recording
  --target-root DIR        Target root for telemetry or fresh verification
  --target-instance NAME   Target instance for telemetry attachment
  --kind bootstrap|commit|pr|explore
  --revision REF --base REF --mode ID
  --browser-engine chromium|firefox|webkit
  --shell|--no-shell --shell-driver target-exec|remote-http
  --fault-plan NAME
  --arms black-box|white-box|both  Discovery arms
                                   (default: explore/bootstrap black-box, commit white-box, pr both)
  --notes FILE             Notes from an earlier run, with the files changed since
  --confirm-elsewhere      File suspected bugs without trying to confirm them here
  --wait                   Wait for sessions to finish
  --timeout seconds        Wait timeout, 1 to 15000 (default: budget plus 10 min)
  --id <session-id>        Session id for stop
  --json                   Machine-readable output
  --help                   Show this help

Environment:
  REPLAY_WEB_URL           Web server URL (default http://127.0.0.1:4174)
  REPLAY_API_TOKEN         Optional bearer token for /api/* routes

Local commands:
  web       Start the local Replay web app and server
  skill     Install or locate the bundled replay-target skill

Web flags:
  --port <n>   Server port (default: 4174)
  --host <h>   Bind address (default: 127.0.0.1)

Skill commands:
  replay skill install [--agent opencode,claude,cursor,codex,agents|all] [--dir <dir>]
  replay skill path
`;

function reportError(error: unknown): number {
  assert(error !== undefined, "error to report must be defined");
  if (error instanceof UsageError) {
    process.stderr.write(`error: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (error instanceof ManifestError || error instanceof TargetError) {
    process.stderr.write(`error: ${error.message}\n`);
    return 1;
  }
  if (error instanceof CliError) {
    process.stderr.write(`error: ${error.message}\n`);
    return error.exitCode;
  }
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  assert(detail.length > 0, "error detail must not be empty");
  process.stderr.write(`error: ${detail}\n`);
  return 1;
}

export async function main(argv: readonly string[]): Promise<number> {
  assert(MAX_ARGV_TOKENS > 0, "argv limit must be positive");
  if (argv.length > MAX_ARGV_TOKENS) {
    throw new UsageError(`too many arguments, limit is ${MAX_ARGV_TOKENS}`);
  }
  const command = argv[0];
  if (command === undefined || command === "help" || command === "--help") {
    process.stdout.write(USAGE);
    return 0;
  }
  assert(command.length > 0, "command must not be empty");
  if (argv.length === 2 && argv[1] === "--help") {
    if (command === "skill") {
      return await runSkillCommand(["--help"]);
    }
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === "web") {
    return await runWebCommand(argv.slice(1));
  }
  if (command === "skill") {
    return await runSkillCommand(argv.slice(1));
  }
  if (isTargetCommand(command)) {
    await runTargetCommand(argv);
    const code = process.exitCode;
    return typeof code === "number" ? code : 0;
  }
  if (isWebCommand(command)) {
    return await runSessionCommand(argv);
  }
  throw new UsageError(`unknown command: ${command}`);
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.exitCode = reportError(error);
    });
}
