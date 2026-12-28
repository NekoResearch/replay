import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assert } from "../src/manifest.ts";
import type {
  EvalCase,
  EvalClaim,
  EvalFaultRule,
  EvalRunMode,
  EvalVariant,
} from "./types.ts";

const FIXTURE_DIR = join(import.meta.dir, "fixtures");
const FIXTURE_FILES = [
  "app.py",
  "cli.py",
  "db_ops.py",
  "redis_min.py",
  "worker.py",
] as const;

function writeFile(root: string, relative: string, text: string): void {
  assert(relative.length > 0 && !relative.startsWith("/"), "fixture path must be relative");
  const full = join(root, relative);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text, "utf8");
  assert(existsSync(full), `fixture file missing after write: ${relative}`);
}

function rawFault(rule: EvalFaultRule): Record<string, unknown> {
  return {
    id: rule.id,
    match: rule.match,
    action: rule.action,
    count: rule.count,
    status: rule.status ?? 503,
    method: rule.method ?? "GET",
  };
}

function rawClaim(claim: EvalClaim): Record<string, unknown> {
  const steps = (claim.steps ?? []).map((step) => ({
    driver: step.driver,
    action: step.action,
    args: { ...step.args },
    evidence: [...(step.evidence ?? [])],
  }));
  const raw: Record<string, unknown> = {
    id: claim.id,
    title: claim.title,
    required: true,
    steps,
    oracle: claim.oracle,
  };
  if (claim.role !== undefined) {
    raw["role"] = claim.role;
  }
  return raw;
}

export function buildProfile(
  item: EvalCase,
  variant: EvalVariant,
  mode: EvalRunMode = "verify",
): Record<string, unknown> {
  assert(mode === "verify" || mode === "discover", "profile needs a valid eval mode");
  if (mode === "verify") {
    assert(item.claims.length >= 1, "verify mode eval case needs claims");
  }
  const profile: Record<string, unknown> = {
    version: 1,
    reset: { strategy: "fresh" },
    claims: mode === "discover" ? [] : item.claims.map(rawClaim),
  };
  if (item.shell === true) {
    profile["shell"] = {
      enabled: true,
      defaultService: "target",
      allowedServices: ["target"],
    };
  }
  if (item.roleEnv === true) {
    profile["roles"] = [
      {
        id: "admin",
        username_env: "EVAL_ROLE_USER",
        password_env: "EVAL_ROLE_PASS",
        login: {
          path: "/login",
          username_selector: "input[name=username]",
          password_selector: "input[name=password]",
          submit_selector: "button[type=submit]",
          success_path: "/dashboard",
        },
      },
    ];
  }
  if (item.reset !== undefined) {
    if (item.reset.strategy === "endpoint") {
      profile["reset"] = {
        strategy: "endpoint",
        path: item.reset.path ?? "/api/reset",
        method: item.reset.method ?? "POST",
      };
    } else {
      profile["reset"] = { strategy: item.reset.strategy };
    }
  }
  if (item.proxyFaults !== undefined && item.proxyFaults.length > 0) {
    profile["proxy_faults"] = item.proxyFaults.map(rawFault);
  }
  if (item.faultPlans !== undefined) {
    const plans: Record<string, unknown> = {};
    for (const [name, rules] of Object.entries(item.faultPlans)) {
      plans[name] = rules.map(rawFault);
    }
    profile["fault_plans"] = plans;
  }
  assert(profile["version"] === 1, "profile must stay version one");
  assert(variant === "clean" || variant === "bug", "profile needs clean or bug variant");
  return profile;
}

function anonymizedManifestId(item: EvalCase): string {
  const digest = createHash("sha256").update(item.id).digest("hex").slice(0, 10);
  return `eval-${digest}`;
}

export function manifestRaw(item: EvalCase): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    version: 1,
    id: anonymizedManifestId(item),
    name: "Evaluation target",
    build: item.compose === true
      ? { kind: "compose", file: ".replay/target/compose.yaml" }
      : { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
    entryPort: 8080,
    health: { path: "/health", expectStatus: 200 },
    limits: { readyTimeoutMs: item.compose === true ? 30_000 : 20_000 },
  };
  if (item.roleEnv === true) {
    raw["env"] = { EXPECTED_USER: "ada", EXPECTED_PASSWORD: "pw" };
  }
  if (item.modes !== undefined) {
    raw["modes"] = item.modes.map((mode) => ({
      id: mode.id,
      ...(mode.default === true ? { default: true } : {}),
      env: { ...mode.env },
    }));
  }
  assert(typeof raw["id"] === "string" && String(raw["id"]).startsWith("eval-"), "manifest id");
  return raw;
}

function visibleDockerfileText(): string {
  const lines = ["FROM python:3.13-bookworm", "WORKDIR /app"];
  for (const file of FIXTURE_FILES) {
    lines.push(`COPY .replay/target/${file} /app/${file}`);
  }
  lines.push("COPY .replay/target/scenario.json /app/scenario.json");
  lines.push("COPY .replay/target/version.txt /app/version.txt");
  lines.push('CMD ["python3", "/app/app.py"]');
  return `${lines.join("\n")}\n`;
}

function hiddenDockerfileText(): string {
  const lines = ["FROM python:3.13-bookworm", "WORKDIR /app"];
  for (const file of FIXTURE_FILES) {
    lines.push(`COPY ${file} /app/${file}`);
  }
  lines.push("COPY scenario.json /app/scenario.json");
  lines.push("COPY version.txt /app/version.txt");
  lines.push('CMD ["python3", "/app/app.py"]');
  return `${lines.join("\n")}\n`;
}

function discoveryDockerfileText(image: string): string {
  assert(image.length > 0 && !image.includes("\n"), "hidden image tag must be valid");
  return [
    `FROM ${image}`,
    "WORKDIR /app",
    "COPY .replay/target/version.txt /app/version.txt",
    "",
  ].join("\n");
}

function composeText(hiddenImage: string | null): string {
  const serviceImage = (command: string, extra: readonly string[]): string[] => {
    if (hiddenImage !== null) {
      return [`    image: ${hiddenImage}`, ...extra];
    }
    return [
      "    build:",
      '      context: "../.."',
      '      dockerfile: ".replay/target/Dockerfile"',
      ...extra,
    ];
  };
  const lines = [
    "services:",
    "  api:",
    ...serviceImage("api", [
      '    command: ["python3", "/app/app.py"]',
      "    environment:",
      "      REDIS_HOST: redis",
      "    depends_on:",
      "      - redis",
      "    ports:",
      '      - "127.0.0.1:${TARGET_ENTRY_PORT}:8080"',
    ]),
    "  worker:",
    ...serviceImage("worker", [
      '    command: ["python3", "/app/worker.py"]',
      "    environment:",
      "      REDIS_HOST: redis",
      "    depends_on:",
      "      - redis",
    ]),
    "  redis:",
    "    image: redis:7-alpine",
    "",
  ];
  return lines.join("\n");
}

function runGit(root: string, args: readonly string[]): void {
  const result = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert(result.exitCode === 0, `git ${args.join(" ")} failed in eval fixture`);
}

function initRepo(root: string, version: string, differential: boolean): void {
  runGit(root, ["init", "-q", "-b", "main"]);
  runGit(root, ["config", "user.email", "evals@example.com"]);
  runGit(root, ["config", "user.name", "Replay Evals"]);
  writeFile(root, ".replay/target/version.txt", `${version}\n`);
  runGit(root, ["add", "-A"]);
  runGit(root, ["commit", "-qm", differential ? "eval base" : "eval fixture"]);
}

function fixtureDigest(item: EvalCase, variant: EvalVariant): string {
  const hash = createHash("sha256");
  hash.update(item.id);
  hash.update(item.scenario);
  hash.update(variant);
  for (const file of FIXTURE_FILES) {
    hash.update(readFileSync(join(FIXTURE_DIR, file), "utf8"));
  }
  return hash.digest("hex").slice(0, 16);
}

export function buildHiddenImage(
  item: EvalCase,
  variant: EvalVariant,
  workDir: string,
): string {
  assert(item.id.length > 0 && workDir.length > 0, "hidden image needs case and work dir");
  const digest = fixtureDigest(item, variant);
  const tag = `replay-eval-hidden:${digest}`;
  const inspect = Bun.spawnSync(["docker", "image", "inspect", tag], {
    stdout: "ignore",
    stderr: "ignore",
  });
  if (inspect.exitCode === 0) {
    return tag;
  }
  const contextDir = join(workDir, "hidden", digest);
  mkdirSync(contextDir, { recursive: true });
  for (const file of FIXTURE_FILES) {
    writeFile(contextDir, file, readFileSync(join(FIXTURE_DIR, file), "utf8"));
  }
  writeFile(
    contextDir,
    "scenario.json",
    `${JSON.stringify({ scenario: item.scenario, bug: variant === "bug", caseId: item.id })}\n`,
  );
  writeFile(contextDir, "version.txt", "v1\n");
  writeFile(contextDir, "Dockerfile", hiddenDockerfileText());
  const built = Bun.spawnSync(["docker", "build", "--quiet", "-t", tag, contextDir], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert(
    built.exitCode === 0,
    `hidden fixture image build failed: ${built.stderr.toString().slice(0, 500)}`,
  );
  return tag;
}

export interface MaterializeOptions {
  readonly mode?: EvalRunMode;
  readonly hiddenImage?: string | null;
}

export function materializeCase(
  item: EvalCase,
  variant: EvalVariant,
  workDir: string,
  options: MaterializeOptions = {},
): string {
  assert(item.id.length > 0 && workDir.length > 0, "eval materialize needs case and work dir");
  const mode = options.mode ?? "verify";
  const root = join(workDir, `eval-${crypto.randomUUID().slice(0, 12)}`);
  if (existsSync(root)) {
    rmSync(root, { recursive: true, force: true });
  }
  mkdirSync(join(root, ".replay", "target"), { recursive: true });
  if (mode === "verify") {
    for (const file of FIXTURE_FILES) {
      const source = readFileSync(join(FIXTURE_DIR, file), "utf8");
      writeFile(root, `.replay/target/${file}`, source);
    }
    const scenario = { scenario: item.scenario, bug: variant === "bug", caseId: item.id };
    writeFile(root, ".replay/target/scenario.json", `${JSON.stringify(scenario, null, 2)}\n`);
    writeFile(root, ".replay/target/Dockerfile", visibleDockerfileText());
  } else {
    const image = options.hiddenImage;
    assert(typeof image === "string" && image.length > 0, "discovery needs a hidden image");
    writeFile(root, ".replay/target/Dockerfile", discoveryDockerfileText(image));
  }
  const profileText = `${JSON.stringify(buildProfile(item, variant, mode), null, 2)}\n`;
  writeFile(root, ".replay/target/verify.json", profileText);
  if (item.compose === true) {
    writeFile(
      root,
      ".replay/target/compose.yaml",
      composeText(mode === "discover" ? options.hiddenImage ?? null : null),
    );
  }
  writeFile(root, ".replay/target.json", `${JSON.stringify(manifestRaw(item), null, 2)}\n`);
  const baseVersion = "v1";
  const headVersion = item.differential === true && variant === "clean" ? "v2" : "v1";
  initRepo(root, baseVersion, item.differential === true);
  if (item.differential === true) {
    writeFile(root, ".replay/target/version.txt", `${headVersion}\n`);
    writeFile(root, ".replay/target/head-marker.txt", "head\n");
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-qm", "eval head"]);
  }
  assert(existsSync(join(root, ".git")), "eval fixture must be a git repo");
  assert(existsSync(join(root, ".replay", "target", "verify.json")), "profile must exist");
  return root;
}
