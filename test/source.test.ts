import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TargetStore } from "../src/server/targets.ts";
import {
  collectSourceContext,
  normalizeRepoRootPath,
  readSourceFile,
  searchSource,
  SourceContextError,
} from "../src/server/source.ts";

const root = mkdtempSync(join(tmpdir(), "replay-source-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): void {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

function makeFeatureRepo(name: string): string {
  const dir = join(root, name);
  writeFileSync(join(root, `${name}-placeholder`), "");
  git(root, ["init", "-q", "-b", "master", dir]);
  git(dir, ["config", "user.email", "replay@example.com"]);
  git(dir, ["config", "user.name", "Replay Test"]);
  writeFileSync(join(dir, "app.txt"), "healthy behavior\n");
  git(dir, ["add", "app.txt"]);
  git(dir, ["commit", "-q", "-m", "baseline"]);
  git(dir, ["checkout", "-q", "-b", "feature/broken-flow"]);
  writeFileSync(join(dir, "app.txt"), "broken feature behavior\n");
  git(dir, ["add", "app.txt"]);
  git(dir, ["commit", "-q", "-m", "change flow"]);
  return dir;
}

describe("branch source context", () => {
  test("collects branch, base, changed files and bounded diff", async () => {
    const dir = makeFeatureRepo("repo");
    const context = await collectSourceContext(dir);
    expect(context.branch).toBe("feature/broken-flow");
    expect(context.baseBranch).toBe("master");
    expect(context.changedFiles).toEqual(["app.txt"]);
    expect(context.diff).toContain("-healthy behavior");
    expect(context.diff).toContain("+broken feature behavior");
    expect(context.diffStat).toContain("app.txt");
    expect(context.dirty).toBe(false);
    expect(context.truncated).toBe(false);
  });

  test("reads bounded repository slices and rejects escapes", async () => {
    const dir = makeFeatureRepo("repo-read");
    const context = await collectSourceContext(dir);
    const slice = readSourceFile(context, "app.txt");
    expect(slice.path).toBe("app.txt");
    expect(slice.lineCount).toBe(2);
    expect(slice.content).toContain("broken feature behavior");
    expect(() => readSourceFile(context, "../outside.txt")).toThrow(SourceContextError);
    expect(() => readSourceFile(context, ".git/config")).toThrow(SourceContextError);
    expect(() => readSourceFile(context, ".GIT/config")).toThrow(SourceContextError);
    writeFileSync(join(dir, ".env"), "KEY=secret\n");
    symlinkSync(".env", join(dir, "settings.txt"));
    expect(() => readSourceFile(context, ".env")).toThrow("not tracked");
    expect(() => readSourceFile(context, "settings.txt")).toThrow("not tracked");
    expect(() => readSourceFile(context, "/etc/passwd")).toThrow(SourceContextError);
    expect(() => normalizeRepoRootPath("relative/path")).toThrow(SourceContextError);
  });
});

describe("source search", () => {
  test("finds bounded matches with line numbers and rejects escapes", async () => {
    const context = await collectSourceContext(makeFeatureRepo("repo-search"));
    expect(await searchSource(context, "FEATURE|absent", null)).toBe(
      "app.txt:1:broken feature behavior",
    );
    expect(await searchSource(context, "nowhere", "app.txt")).toBe("No matches.");
    expect(await searchSource(context, "--help", null)).toBe("No matches.");
    await expect(searchSource(context, "x", "../outside")).rejects.toThrow(SourceContextError);
    await expect(searchSource(context, "(", null)).rejects.toThrow("source search failed");
  });

  test("uses the requested base and shows uncommitted changes", async () => {
    const dir = makeFeatureRepo("repo-base");
    writeFileSync(join(dir, "app.txt"), "uncommitted edit\n");
    const context = await collectSourceContext(dir, "HEAD");
    expect(context.baseBranch).toBe("HEAD");
    expect(context.diff).toContain("+uncommitted edit");
    expect(context.diff).not.toContain("healthy");
  });
});

describe("target repository root", () => {
  test("persists an absolute repository root and rejects relative paths", () => {
    const file = join(root, "targets.json");
    const store = new TargetStore(file);
    const created = store.create({
      name: "Branch target",
      url: "http://127.0.0.1:50700/",
      repoRoot: join(root, "repo"),
    });
    expect(created.repoRoot).toBe(join(root, "repo"));
    const reloaded = new TargetStore(file);
    expect(reloaded.get(created.id)?.repoRoot).toBe(join(root, "repo"));
    const cleared = reloaded.update(created.id, { repoRoot: null });
    expect(cleared?.repoRoot).toBeNull();
    expect(() =>
      store.create({
        name: "Bad root",
        url: "http://127.0.0.1:50700/",
        repoRoot: "relative/path",
      }),
    ).toThrow();
  });
});
