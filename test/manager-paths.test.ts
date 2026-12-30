import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SessionInputError } from "../src/server/manager.ts";
import type { ModelCatalog } from "../src/server/providers.ts";
import { SessionStore } from "../src/server/store.ts";
import { TargetStore } from "../src/server/targets.ts";
import type { RiskPlanner, RiskPlanResult } from "../src/server/risk-planner.ts";
import { buildReport } from "../evals/report.ts";

const root = mkdtempSync(join(tmpdir(), "replay-manager-paths-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function git(dir: string, args: readonly string[]): void {
  const result = Bun.spawnSync(["git", "-C", dir, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
}

function writeManifest(repo: string): void {
  mkdirSync(join(repo, ".replay", "target"), { recursive: true });
  writeFileSync(join(repo, ".replay", "target", "Dockerfile"), "FROM scratch\n");
  const manifest = {
    version: 1,
    id: "sample-app",
    name: "Sample app",
    build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
    entryPort: 8080,
    health: { path: "/health", expectStatus: 200 },
    env: {},
  };
  writeFileSync(join(repo, ".replay", "target.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function featureRepo(name: string): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, "app.py"), "def ready():\n    return True\n");
  writeManifest(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "tests@example.com"]);
  git(repo, ["config", "user.name", "Replay Tests"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  git(repo, ["checkout", "-q", "-b", "feature/archive"]);
  writeFileSync(join(repo, "app.py"), "def ready():\n    return False\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "feature"]);
  expect(repo.length).toBeGreaterThan(0);
  return repo;
}

function fakeCatalog(): ModelCatalog {
  return {
    snapshot: async () => ({
      models: [{
        id: "opencode/deepseek-v4.1-flash",
        providerId: "opencode",
        providerName: "OpenCode",
        modelId: "deepseek-v4.1-flash",
        name: "DeepSeek V4.1 Flash",
      }],
      providers: [{
        id: "opencode",
        name: "OpenCode",
        configured: true,
        keySource: "settings",
        defaultModel: "opencode/deepseek-v4.1-flash",
        modelCount: 1,
      }],
      defaultModel: "opencode/deepseek-v4.1-flash",
      error: null,
    }),
  } as unknown as ModelCatalog;
}

function riskResult(maxDirections: number): RiskPlanResult {
  return {
    version: 1,
    arm: "white-box",
    model: "opencode/deepseek-v4.1-flash",
    kind: "pr",
    revision: "abc1234",
    base: null,
    changedFiles: ["app.py"],
    allowedFilesCount: 4,
    maxDirections,
    durationMs: 12,
    promptChars: 900,
    rawText: "{}",
    directions: [{
      id: "risk-01",
      label: "Readiness state",
      brief: "Readiness changed on the feature branch.",
      claimIds: [],
      regressionIds: [],
      roleIds: [],
      arm: "white-box",
      source: "code-risk",
      riskHypotheses: [{
        id: "hyp-1",
        statement: "Readiness endpoint reports false",
        observable: "GET /health returns body ready true",
        entryPath: "/",
      }],
      entryPaths: ["/"],
      scope: ["app.py"],
      suggestedChecks: ["created_record_appears"],
      priority: 1,
      budget: { browserActions: 12, sourceReads: 5, shellCalls: 8 },
    }],
    dropped: [],
    error: null,
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      costUsd: null,
      estimated: false,
    },
  };
}

function managerWith(
  name: string,
  riskPlanner: RiskPlanner,
): { manager: SessionManager; targets: TargetStore } {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const targets = new TargetStore(join(dir, "targets.json"));
  const store = new SessionStore(join(dir, "sessions"));
  const manager = new SessionManager(store, {
    targets,
    catalog: fakeCatalog(),
    riskPlanner,
  });
  return { manager, targets };
}

describe("manager arm planning and risk planner", () => {
  test("black-box plans never invoke the risk planner and keep source out of arms", async () => {
    const repo = featureRepo("black");
    const calls: Array<{ maxDirections: number }> = [];
    const { manager, targets } = managerWith("black-data", async (input) => {
      calls.push({ maxDirections: input.maxDirections });
      return riskResult(input.maxDirections);
    });
    const target = targets.create({
      name: "Sample",
      url: "http://127.0.0.1:1/",
      repoRoot: repo,
    });
    const planned = await manager.plan({
      targetId: target.id,
      instruction: "Verify the pull request.",
      directions: 1,
      verification: { kind: "pr", discoveryArms: ["black-box"] },
    });
    expect(calls.length).toBe(0);
    expect(planned.source?.changedFiles).toEqual(["app.py"]);
    expect(planned.planning).toBeNull();
    expect(planned.plan.arms).toEqual(["black-box"]);
    const arms = planned.plan.directions.map((direction) => direction.arm);
    expect(arms.every((arm) => arm === "black-box")).toBe(true);
    expect(planned.plan.directions.every((direction) => direction.budget.sourceReads === 0))
      .toBe(true);
  });

  test("white-box plans run risk planner with changed files and code directions", async () => {
    const repo = featureRepo("white");
    const calls: Array<{ maxDirections: number; changedFiles: readonly string[] }> = [];
    const { manager, targets } = managerWith("white-data", async (input) => {
      calls.push({
        maxDirections: input.maxDirections,
        changedFiles: input.source.changedFiles,
      });
      return riskResult(input.maxDirections);
    });
    const target = targets.create({
      name: "Sample",
      url: "http://127.0.0.1:1/",
      repoRoot: repo,
    });
    const planned = await manager.plan({
      targetId: target.id,
      instruction: "Verify the pull request.",
      directions: 1,
      verification: { kind: "pr", discoveryArms: ["white-box"] },
    });
    expect(calls).toEqual([{ maxDirections: 1, changedFiles: ["app.py"] }]);
    expect(planned.planning?.directions.length).toBe(1);
    expect(planned.plan.arms).toEqual(["white-box"]);
    expect(planned.plan.directions[0]?.source).toBe("code-risk");
    expect(planned.plan.directions[0]?.arm).toBe("white-box");
    expect(planned.plan.directions[0]?.scope).toEqual(["app.py"]);
  });

  test("both arms produce separate black-box and white-box directions", async () => {
    const repo = featureRepo("both");
    const { manager, targets } = managerWith("both-data", async (input) => {
      return riskResult(input.maxDirections);
    });
    const target = targets.create({
      name: "Sample",
      url: "http://127.0.0.1:1/",
      repoRoot: repo,
    });
    const planned = await manager.plan({
      targetId: target.id,
      instruction: "Verify the pull request.",
      directions: 2,
      verification: { kind: "pr", discoveryArms: ["black-box", "white-box"] },
    });
    expect(planned.plan.arms).toEqual(["black-box", "white-box"]);
    expect(planned.plan.directions.map((direction) => direction.arm)).toEqual([
      "black-box",
      "white-box",
    ]);
    expect(planned.plan.directions[0]?.source).toBe("black-box-lens");
    expect(planned.plan.directions[1]?.source).toBe("code-risk");
  });

  test("planner failure falls back to a white-box lens direction", async () => {
    const repo = featureRepo("failure");
    const { manager, targets } = managerWith("failure-data", async () => {
      throw new Error("model offline");
    });
    const target = targets.create({
      name: "Sample",
      url: "http://127.0.0.1:1/",
      repoRoot: repo,
    });
    const planned = await manager.plan({
      targetId: target.id,
      instruction: "Verify the commit.",
      directions: 1,
      verification: { kind: "commit", discoveryArms: ["white-box"] },
    });
    expect(planned.planning?.error).toContain("model offline");
    expect(planned.plan.directions[0]?.arm).toBe("white-box");
    expect(planned.plan.directions[0]?.source).toBe("white-box-lens");
  });

  test("explicit white-box without an attached repository is rejected", async () => {
    const { manager, targets } = managerWith("no-repo-data", async (input) => {
      return riskResult(input.maxDirections);
    });
    const target = targets.create({ name: "Remote", url: "http://127.0.0.1:1/" });
    await expect(
      manager.start({
        targetId: target.id,
        instruction: "Verify the commit.",
        verification: { kind: "commit", discoveryArms: ["white-box"] },
      }),
    ).rejects.toBeInstanceOf(SessionInputError);
  });
});

describe("eval report arms metadata", () => {
  test("keeps discoveryArms when provided", () => {
    const report = buildReport([], {
      commit: "abc1234",
      model: "test/model",
      tier: "filtered",
      mode: "discover",
      discoveryArms: "both",
    });
    expect(report.discoveryArms).toBe("both");
    expect(report.summary.total).toBe(0);
  });
});
