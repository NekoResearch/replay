import { cpSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CliError, UsageError } from "./errors.ts";
import { packageRoot } from "./layout.ts";
import { assert } from "./manifest.ts";

const MAX_PATH_CHARS = 500;
const SKILL_NAME = "replay-target";
const MAX_PORT = 65_535;
const AGENT_NAMES = ["opencode", "claude", "cursor", "codex", "agents"] as const;
type AgentName = (typeof AGENT_NAMES)[number];

const SKILL_USAGE = `replay skill <command> [flags]

Commands:
  install  Install the bundled replay-target skill for coding agents
  path     Print the bundled replay-target skill path

Install flags:
  --agent <name>   opencode, claude, cursor, codex, agents, or all (default: all)
  --dir <dir>      Install into a custom skills directory instead of agent roots
`;

function agentSkillRoot(agent: AgentName): string {
  const home = homedir();
  if (agent === "opencode") {
    return join(home, ".config", "opencode", "skills");
  }
  if (agent === "claude") {
    return join(home, ".claude", "skills");
  }
  if (agent === "cursor") {
    return join(home, ".cursor", "skills");
  }
  if (agent === "codex") {
    return join(home, ".codex", "skills");
  }
  return join(home, ".agents", "skills");
}

function parsePort(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_PORT) {
    throw new UsageError(`--port must be an integer in [1, ${MAX_PORT}]`);
  }
  assert(value >= 1 && value <= MAX_PORT, "validated web port must be in range");
  return value;
}

function parseHost(raw: string | null): string | null {
  if (raw === null) {
    return null;
  }
  const host = raw.trim();
  if (host.length === 0 || host.length > 253 || /\s/.test(host)) {
    throw new UsageError("--host must be a non-empty hostname or IP address");
  }
  assert(host.length > 0, "validated host must not be empty");
  return host;
}

function parseWebOptions(args: readonly string[]): {
  readonly port: number | null;
  readonly host: string | null;
} {
  let port: string | null = null;
  let host: string | null = null;
  let index = 0;
  while (index < args.length) {
    const token = args[index];
    assert(token !== undefined, "web option index must stay in bounds");
    if (token !== "--port" && token !== "--host") {
      throw new UsageError(`unknown web option: ${token}`);
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${token} needs a value`);
    }
    if (token === "--port") {
      port = value;
    } else {
      host = value;
    }
    index += 2;
  }
  assert(index <= args.length, "web option index must stay bounded");
  return { port: parsePort(port), host: parseHost(host) };
}

function inheritedEnv(overrides: Readonly<Record<string, string>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return { ...env, ...overrides };
}

export async function runWebCommand(args: readonly string[]): Promise<number> {
  const options = parseWebOptions(args);
  const root = packageRoot();
  const serverEntry = join(root, "src", "server", "server.ts");
  const webIndex = join(root, "web", "dist", "index.html");
  if (!existsSync(serverEntry)) {
    throw new CliError(`Replay server entry is missing at ${serverEntry}`);
  }
  if (!existsSync(webIndex)) {
    throw new CliError(
      `Replay web assets are missing at ${webIndex}. Run "bun run build:web" first.`,
    );
  }
  const overrides: Record<string, string> = {};
  if (options.port !== null) {
    overrides["REPLAY_WEB_PORT"] = String(options.port);
  }
  if (options.host !== null) {
    overrides["REPLAY_WEB_HOST"] = options.host;
  }
  const proc = Bun.spawn(["bun", "run", serverEntry], {
    cwd: root,
    env: inheritedEnv(overrides),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  assert(Number.isInteger(code), "web server exit code must be an integer");
  return code;
}

function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PATH_CHARS) {
    throw new UsageError(`--dir must be 1 to ${MAX_PATH_CHARS} characters`);
  }
  let expanded = trimmed;
  if (trimmed === "~") {
    expanded = homedir();
  } else if (trimmed.startsWith("~/")) {
    expanded = join(homedir(), trimmed.slice(2));
  }
  const resolved = resolve(expanded);
  assert(resolved.length > 0, "resolved skill directory must not be empty");
  return resolved;
}

function parseAgents(raw: string | null): AgentName[] {
  if (raw === null || raw.trim() === "all") {
    return [...AGENT_NAMES];
  }
  const names = raw.split(",").map((name) => name.trim()).filter((name) => name.length > 0);
  if (names.length === 0) {
    throw new UsageError("--agent must name at least one agent");
  }
  const selected: AgentName[] = [];
  for (const name of names) {
    if (!AGENT_NAMES.includes(name as AgentName)) {
      throw new UsageError(`unknown agent "${name}"; use ${AGENT_NAMES.join(", ")} or all`);
    }
    if (!selected.includes(name as AgentName)) {
      selected.push(name as AgentName);
    }
  }
  assert(selected.length > 0, "agent selection must not be empty");
  assert(selected.length <= AGENT_NAMES.length, "agent selection must stay bounded");
  return selected;
}

interface SkillInstallOptions {
  readonly agents: readonly AgentName[];
  readonly dir: string | null;
}

function parseSkillInstallOptions(args: readonly string[]): SkillInstallOptions {
  let agentRaw: string | null = null;
  let dir: string | null = null;
  let index = 0;
  while (index < args.length) {
    const token = args[index];
    assert(token !== undefined, "skill option index must stay in bounds");
    if (token !== "--agent" && token !== "--dir") {
      throw new UsageError(`unknown skill install option: ${token}`);
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${token} needs a value`);
    }
    if (token === "--agent") {
      agentRaw = value;
    } else {
      dir = value;
    }
    index += 2;
  }
  if (agentRaw !== null && dir !== null) {
    throw new UsageError("use either --agent or --dir, not both");
  }
  assert(index <= args.length, "skill option index must stay bounded");
  return {
    agents: dir === null ? parseAgents(agentRaw) : [],
    dir: dir === null ? null : expandHome(dir),
  };
}

function skillSourceDir(): string {
  const source = join(packageRoot(), "skills", SKILL_NAME);
  if (!existsSync(join(source, "SKILL.md"))) {
    throw new CliError(`Bundled ${SKILL_NAME} skill was not found at ${source}`);
  }
  assert(statSync(source).isDirectory(), "skill source must be a directory");
  assert(source.length > 0, "skill source path must not be empty");
  return source;
}

function installSkill(skillsRoot: string, source: string): string {
  assert(skillsRoot.length > 0, "skill root must not be empty");
  assert(skillsRoot.length <= MAX_PATH_CHARS, "skill root must stay bounded");
  mkdirSync(skillsRoot, { recursive: true });
  const target = join(skillsRoot, SKILL_NAME);
  const temporary = join(skillsRoot, `.${SKILL_NAME}.tmp-${process.pid}`);
  rmSync(temporary, { recursive: true, force: true });
  cpSync(source, temporary, { recursive: true });
  if (!existsSync(join(temporary, "SKILL.md"))) {
    rmSync(temporary, { recursive: true, force: true });
    throw new CliError(`Copied skill is missing SKILL.md in ${temporary}`);
  }
  rmSync(target, { recursive: true, force: true });
  renameSync(temporary, target);
  assert(existsSync(join(target, "SKILL.md")), "installed skill must include SKILL.md");
  return target;
}

function installTargets(options: SkillInstallOptions): string[] {
  assert(options.dir === null || options.dir.length > 0, "custom skill dir must be non-empty");
  assert(options.dir !== null || options.agents.length > 0, "install needs at least one target");
  if (options.dir !== null) {
    return [options.dir];
  }
  return options.agents.map((agent) => agentSkillRoot(agent));
}

export async function runSkillCommand(args: readonly string[]): Promise<number> {
  const action = args[0];
  if (action === undefined || args.includes("--help")) {
    process.stdout.write(SKILL_USAGE);
    return 0;
  }
  assert(action.length > 0, "skill action must not be empty");
  if (action === "path") {
    assert(args.length >= 1, "skill path needs an action");
    if (args.length !== 1) {
      throw new UsageError("skill path takes no options");
    }
    process.stdout.write(`${skillSourceDir()}\n`);
    return 0;
  }
  if (action !== "install") {
    throw new UsageError(`unknown skill command: ${action}`);
  }
  const options = parseSkillInstallOptions(args.slice(1));
  const source = skillSourceDir();
  const targets = installTargets(options);
  assert(targets.length > 0, "skill install needs at least one target");
  for (const root of targets) {
    const target = installSkill(root, source);
    process.stdout.write(`Installed ${SKILL_NAME} skill at ${target}\n`);
  }
  process.stdout.write(
    "Use the replay-target skill from your coding agent, or run `replay web`.\n",
  );
  return 0;
}
