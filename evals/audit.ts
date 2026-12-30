import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { assert } from "../src/manifest.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import { EVAL_CASES, validateCatalog } from "./catalog.ts";
import { buildProfile, materializeCase, manifestRaw } from "./fixtures.ts";
import { REAL_CASES, validateRealCases } from "./real/cases.ts";
import {
  materializeRealCase,
  realInstruction,
  realTargetDescription,
  realTargetName,
} from "./real/fixtures.ts";

function listFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === ".git") continue;
      const full = join(dir, name);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile()) {
        files.set(relative(root, full), readFileSync(full, "utf8"));
      }
    }
  };
  walk(root);
  assert(files.size > 0, "audit repo must contain files");
  return files;
}

function assertSameFiles(
  left: Map<string, string>,
  right: Map<string, string>,
  label: string,
): void {
  assert(left.size === right.size, `${label}: file count differs`);
  for (const [path, body] of left) {
    assert(right.get(path) === body, `${label}: file differs: ${path}`);
  }
}

function assertOpaquePath(root: string, itemId: string, variant: string): void {
  const parts = root.split("/");
  const leaf = basename(root);
  assert(leaf.startsWith("eval-"), "fixture directory must be opaque");
  assert(!root.includes(itemId) && !root.includes(variant), "path must not reveal case or variant");
  assert(parts.length > 1, "fixture path must have a parent");
}

function auditSynthetic(auditRoot: string): number {
  validateCatalog(EVAL_CASES);
  let repos = 0;
  for (const item of EVAL_CASES) {
    const verifyClean = buildProfile(item, "clean", "verify");
    const verifyBug = buildProfile(item, "bug", "verify");
    const discoverClean = buildProfile(item, "clean", "discover");
    const discoverBug = buildProfile(item, "bug", "discover");
    assert(JSON.stringify(verifyClean) === JSON.stringify(verifyBug), "verify profiles differ");
    assert(
      JSON.stringify(discoverClean) === JSON.stringify(discoverBug),
      "discover profiles differ",
    );
    const parsedDiscover = parseVerificationProfile(discoverClean);
    assert(parsedDiscover.claims.length === 0, "discover profile must have no claims");
    const manifest = manifestRaw(item);
    assert(!String(manifest["id"]).includes(item.id), "manifest id must not leak case id");
    const cleanRoot = materializeCase(item, "clean", auditRoot, {
      mode: "discover",
      hiddenImage: "replay-eval-hidden:audit",
    });
    const bugRoot = materializeCase(item, "bug", auditRoot, {
      mode: "discover",
      hiddenImage: "replay-eval-hidden:audit",
    });
    assertOpaquePath(cleanRoot, item.id, "clean");
    assertOpaquePath(bugRoot, item.id, "bug");
    const cleanFiles = listFiles(cleanRoot);
    const bugFiles = listFiles(bugRoot);
    assert(cleanFiles.size === bugFiles.size, `synthetic ${item.id}: file count differs`);
    const changed: string[] = [];
    for (const [path, body] of cleanFiles) {
      if (bugFiles.get(path) !== body) changed.push(path);
    }
    if (item.differential === true) {
      assert(
        changed.length === 1 && changed[0] === ".replay/target/version.txt",
        "differential case may only differ in version.txt",
      );
    } else {
      assertSameFiles(cleanFiles, bugFiles, `synthetic ${item.id}`);
    }
    for (const [path, body] of cleanFiles) {
      assert(!body.includes(item.id), `synthetic repo leaks case id in ${path}`);
    }
    assert(!cleanFiles.has(".replay/target/app.py"), "discover repo must hide app source");
    assert(!cleanFiles.has(".replay/target/scenario.json"), "discover repo must hide scenario");
    repos += 2;
  }
  return repos;
}

function auditReal(auditRoot: string): number {
  validateRealCases(REAL_CASES);
  const instruction = realInstruction();
  let repos = 0;
  for (const item of REAL_CASES) {
    assert(
      !instruction.includes(item.id) && !instruction.includes(item.title),
      "hint in instruction",
    );
    assert(!realTargetName(item).includes(item.id), "target name leaks case id");
    assert(!realTargetDescription(item).includes(item.id), "description leaks case id");
    const cleanRoot = materializeRealCase(item, "clean", auditRoot);
    const bugRoot = materializeRealCase(item, "bug", auditRoot);
    assertOpaquePath(cleanRoot, item.id, "clean");
    assertOpaquePath(bugRoot, item.id, "bug");
    const cleanFiles = listFiles(cleanRoot);
    const bugFiles = listFiles(bugRoot);
    assert(cleanFiles.size === bugFiles.size, "real clean/bug must have same files");
    const changed: string[] = [];
    for (const [path, body] of cleanFiles) {
      assert(!body.includes(item.id), `real repo leaks case id in ${path}`);
      if (bugFiles.get(path) !== body) changed.push(path);
    }
    assert(
      changed.length === 1 && changed[0] === item.patch.file,
      "real patch must touch one file",
    );
    const profile = JSON.parse(cleanFiles.get(".replay/target/verify.json") ?? "{}") as {
      claims?: unknown[];
    };
    const claims = profile.claims;
    assert(
      claims === undefined || (Array.isArray(claims) && claims.length === 0),
      "real profile must supply no claims",
    );
    for (const root of [cleanRoot, bugRoot]) {
      const log = Bun.spawnSync(["git", "-C", root, "log", "--format=%s"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      assert(log.exitCode === 0, "audit git log must work");
      const lines = log.stdout.toString().trim().split("\n").filter((line) => line.length > 0);
      assert(lines.length === 2, "real fixture must have base and feature commits");
      const changedFiles = Bun.spawnSync(
        ["git", "-C", root, "diff", "--name-only", "main..HEAD"],
        { stdout: "pipe", stderr: "pipe" },
      );
      assert(changedFiles.exitCode === 0, "audit feature diff must work");
      const paths = changedFiles.stdout.toString().trim().split("\n").filter((line) => line > "");
      assert(
        paths.length === 1 && paths[0] === item.patch.file,
        "real feature branch must change one file",
      );
    }
    assert(
      (cleanFiles.get(item.patch.file) ?? "").includes("replay eval harmless change"),
      "clean feature change must be harmless",
    );
    assert(
      !(bugFiles.get(item.patch.file) ?? "").includes("replay eval harmless change"),
      "bug feature change must apply the patch",
    );
    repos += 2;
  }
  return repos;
}

function main(): void {
  const auditRoot = mkdtempSync(join(tmpdir(), "replay-eval-audit-"));
  try {
    const syntheticRepos = auditSynthetic(auditRoot);
    const realRepos = auditReal(auditRoot);
    process.stdout.write(
      `eval audit passed: ${syntheticRepos} synthetic repos, ${realRepos} real repos\n`,
    );
  } finally {
    rmSync(auditRoot, { recursive: true, force: true });
  }
}

main();
