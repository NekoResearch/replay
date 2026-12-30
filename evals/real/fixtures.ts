import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { assert } from "../../src/manifest.ts";
import type { EvalVariant } from "../types.ts";
import type { RealCase, RealPatch } from "./cases.ts";

export function realReposRoot(): string {
  const configured = process.env["REPLAY_REAL_REPOS_DIR"];
  const root = configured !== undefined && configured.length > 0
    ? resolve(configured)
    : resolve(import.meta.dir, "../../../examples");
  assert(root.length > 0 && existsSync(root), `real repos root not found: ${root}`);
  return root;
}

function writeFile(root: string, path: string, text: string): void {
  assert(path.length > 0 && !path.startsWith("/"), "real fixture path must be relative");
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text, "utf8");
  assert(existsSync(full), `real fixture file missing: ${path}`);
}

function copyRepo(source: string, destination: string): void {
  assert(existsSync(source), `real source repo missing: ${source}`);
  const skip = [".git", ".replay/.state", "__pycache__", ".pytest_cache", "node_modules"];
  cpSync(source, destination, {
    recursive: true,
    filter: (src) => {
      const rel = relative(source, src);
      if (rel.length === 0) return true;
      return !skip.some((part) => rel === part || rel.startsWith(`${part}/`));
    },
  });
  assert(existsSync(join(destination, ".replay")), "real source needs .replay config");
}

function replaceText(path: string, find: string, replace: string): void {
  assert(existsSync(path), `patch target missing: ${path}`);
  const text = readFileSync(path, "utf8");
  const first = text.indexOf(find);
  assert(first >= 0, `patch text not found in ${path}`);
  assert(first === text.lastIndexOf(find), `patch text is ambiguous in ${path}`);
  const next = `${text.slice(0, first)}${replace}${text.slice(first + find.length)}`;
  assert(next !== text, "patch must change the file");
  writeFileSync(path, next, "utf8");
}

function applyPatch(root: string, patch: RealPatch): void {
  assert(patch.find.length > 0 && patch.find !== patch.replace, "real patch must change text");
  replaceText(join(root, patch.file), patch.find, patch.replace);
}

function restoreLinkdingBase(root: string): void {
  const path = join(root, "bookmarks", "views", "bookmarks.py");
  const clean =
    "    if request.method == \"POST\" and form.is_valid():\n" +
    "        form.save()\n" +
    "        if form.is_auto_close:";
  const buggy =
    "    if request.method == \"POST\" and form.is_valid():\n" +
    "        if form.is_auto_close:";
  const text = readFileSync(path, "utf8");
  if (!text.includes(clean) && text.includes(buggy)) {
    writeFileSync(path, text.replace(buggy, clean), "utf8");
  }
  assert(readFileSync(path, "utf8").includes(clean), "linkding base creation must save");
}

function prepareLinkdingConfig(root: string): void {
  restoreLinkdingBase(root);
  writeFile(
    root,
    ".replay/target/verify.json",
    `${JSON.stringify({
      version: 1,
      shell: { enabled: true, defaultService: "app", allowedServices: ["app"] },
    }, null, 2)}\n`,
  );
}

function rewritePocketBaseTarget(root: string): void {
  const cellDir = join(root, ".replay", "cell");
  const targetDir = join(root, ".replay", "target");
  assert(existsSync(cellDir), "pocketbase cell directory missing");
  cpSync(cellDir, targetDir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, ".replay", "cell.json"), "utf8")) as {
    build?: Record<string, unknown>;
    [key: string]: unknown;
  };
  assert(typeof manifest === "object" && manifest !== null, "pocketbase manifest valid");
  manifest.build = { kind: "compose", file: ".replay/target/compose.yaml" };
  writeFile(root, ".replay/target.json", `${JSON.stringify(manifest, null, 2)}\n`);
  const files = [
    ".replay/target/compose.yaml",
    ".replay/target/Dockerfile.app",
    ".replay/target/proxy/default.conf.template",
  ];
  for (const file of files) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8")
      .replaceAll(".replay/cell", ".replay/target")
      .replaceAll("CELL_ENTRY_PORT", "TARGET_ENTRY_PORT");
    writeFile(root, file, text);
  }
  rmSync(cellDir, { recursive: true, force: true });
  rmSync(join(root, ".replay", "cell.json"), { force: true });
  rmSync(join(targetDir, "REPORT.md"), { force: true });
  writeFile(
    root,
    ".replay/target/verify.json",
    `${JSON.stringify({
      version: 1,
      shell: { enabled: true, defaultService: "app", allowedServices: ["app"] },
    }, null, 2)}\n`,
  );
}

function preparePocketBaseConfig(root: string): void {
  rewritePocketBaseTarget(root);
}

function git(root: string, args: readonly string[]): void {
  const result = Bun.spawnSync(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert(result.exitCode === 0, `real git ${args.join(" ")} failed: ${result.stderr.toString()}`);
}

function initBaseRepo(root: string): void {
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "evals@example.com"]);
  git(root, ["config", "user.name", "Replay Real Evals"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "real eval base"]);
  assert(existsSync(join(root, ".git")), "real fixture must be a git repo");
}

function applyCleanChange(root: string, item: RealCase): void {
  const path = join(root, item.patch.file);
  assert(existsSync(path), `clean change target missing: ${path}`);
  const marker = item.repo === "linkding"
    ? "# replay eval harmless change"
    : "// replay eval harmless change";
  const text = readFileSync(path, "utf8");
  writeFileSync(path, `${text.trimEnd()}\n\n${marker}\n`, "utf8");
  assert(readFileSync(path, "utf8") !== text, "clean change must touch the feature file");
}

function commitFeature(root: string, variant: EvalVariant): void {
  git(root, ["checkout", "-q", "-b", "feature/replay-eval"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", variant === "bug" ? "replay eval bug" : "replay eval clean change"]);
  const head = Bun.spawnSync(["git", "-C", root, "rev-parse", "--short", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  assert(head.exitCode === 0, "real eval feature commit must exist");
}

export function materializeRealCase(
  item: RealCase,
  variant: EvalVariant,
  workDir: string,
): string {
  assert(item.id.length > 0 && workDir.length > 0, "real materialize needs case and work dir");
  assert(variant === "clean" || variant === "bug", "real variant must be clean or bug");
  const source = join(realReposRoot(), item.repo);
  const root = join(workDir, `eval-${crypto.randomUUID().slice(0, 12)}`);
  if (existsSync(root)) {
    rmSync(root, { recursive: true, force: true });
  }
  copyRepo(source, root);
  if (item.repo === "linkding") {
    prepareLinkdingConfig(root);
  } else {
    preparePocketBaseConfig(root);
  }
  initBaseRepo(root);
  if (variant === "bug") {
    applyPatch(root, item.patch);
  } else {
    applyCleanChange(root, item);
  }
  commitFeature(root, variant);
  assert(statSync(join(root, ".replay", "target.json")).size > 0, "real target manifest written");
  assert(existsSync(join(root, ".replay", "target")), "real target directory present");
  return root;
}

export function realTargetName(item: RealCase): string {
  return item.repo === "linkding" ? "Linkding" : "PocketBase";
}

export function realTargetDescription(item: RealCase): string {
  if (item.repo === "linkding") {
    return "Local Linkding application. Login credentials: admin / admin.";
  }
  return "Local PocketBase application. Login credentials: agent@local.test / replay-agent-pass.";
}

export function realInstruction(): string {
  const text =
    "Explore the running application as an autonomous QA agent. Exercise its main user flows " +
    "through the browser or shell. If you find a reproducible defect, call propose_finding " +
    "with a deterministic typed oracle based on the steps you performed, then call finish. " +
    "If you find no reproducible defect, call finish without proposing a finding.";
  assert(text.length > 0 && text.length <= 4_000, "real instruction must be bounded");
  return text;
}
