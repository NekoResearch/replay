import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import {
  ArmPolicyError,
  defaultDiscoveryArms,
  parseDiscoveryArms,
  resolveDiscoveryArms,
} from "../src/core/arms.ts";
import {
  parseRiskDirections,
  riskPlannerPrompt,
  type PlannedDirection,
  type RiskPlannerContext,
} from "../src/core/directions.ts";
import type { SourceContext } from "../src/server/types.ts";
import { planRiskDirections } from "../src/server/risk-planner.ts";
import { buildVerificationPlan } from "../src/verifier/planner.ts";

const root = mkdtempSync(join(tmpdir(), "replay-core-directions-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function sourceContext(): SourceContext {
  const file = join(root, "bookmarks.py");
  writeFileSync(file, "def archive(bookmark):\n    pass\n");
  return {
    repoRoot: root,
    branch: "feature/archive",
    revision: "abc123",
    baseBranch: "main",
    changedFiles: ["bookmarks.py"],
    diffStat: " bookmarks.py | 4 ++--",
    diff: "-    bookmark.save()\n+    pass",
    dirty: false,
    truncated: false,
  };
}

function riskContext(): RiskPlannerContext {
  return {
    targetName: "Bookmarks",
    targetDescription: "Login admin/admin",
    targetUrl: "http://127.0.0.1:8080/",
    kind: "commit",
    revision: "abc123",
    base: "main",
    changedFiles: ["bookmarks.py"],
    diffStat: " bookmarks.py | 4 ++--",
    diff: "-    bookmark.save()\n+    pass",
    fileSnippets: [{ path: "bookmarks.py", content: "def archive(bookmark):\n    pass\n" }],
    claimTitles: [],
    roleIds: ["admin"],
    flows: ["archive bookmark"],
    profileGaps: ["outbound fetch stubbed"],
    manifestGaps: ["single mode"],
    allowedFiles: ["bookmarks.py", "bookmarks/views.py"],
    maxDirections: 3,
  };
}

function riskJson(): string {
  return JSON.stringify({
    directions: [
      {
        label: "Archive toggle state",
        brief: "Archive action no longer saves state.",
        riskHypotheses: ["Archived bookmark stays in active list", {
          statement: "Unarchive loses state after reload",
          observable: "After reload bookmark returns to active list",
          entryPath: "/bookmarks?archived=yes",
        }],
        entryPaths: ["/bookmarks", "/bookmarks?archived=yes"],
        scope: ["bookmarks.py", "not/a/file.py"],
        suggestedChecks: ["created_record_appears", "reload_persists", "not-a-template"],
        priority: 1,
      },
      {
        label: "Archive toggle state",
        brief: "Duplicate direction should be dropped.",
        riskHypotheses: ["Duplicate"],
        entryPaths: ["/bookmarks", "/bookmarks?archived=yes"],
        scope: ["bookmarks.py"],
        priority: 2,
      },
      {
        label: "Invalid scope direction",
        brief: "All scope paths are outside the repository.",
        riskHypotheses: ["Should be dropped"],
        entryPaths: ["/bookmarks"],
        scope: ["missing.py"],
        priority: 1,
      },
    ],
  });
}

function textModel(text: string): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text" as const, text }],
      finishReason: { unified: "stop" as const, raw: undefined },
      usage: {
        inputTokens: { total: 40, noCache: 40, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 20, text: 20, reasoning: undefined },
      },
      warnings: [],
    }) as never,
  });
}

function riskDirection(): PlannedDirection {
  return {
    id: "risk-01",
    label: "Archive toggle state",
    brief: "Archive changes may not persist.",
    claimIds: [],
    regressionIds: [],
    roleIds: [],
    arm: "white-box",
    source: "code-risk",
    riskHypotheses: [{
      id: "hyp-1",
      statement: "Archived bookmark stays in active list",
      observable: "Active list shows archived bookmark",
      entryPath: "/bookmarks",
    }],
    entryPaths: ["/bookmarks"],
    scope: ["bookmarks.py"],
    suggestedChecks: ["created_record_appears"],
    priority: 1,
    budget: { browserActions: 16, sourceReads: 5, shellCalls: 8 },
  };
}

describe("discovery arms and code-aware directions", () => {
  test("parses arms and resolves defaults with source policy", () => {
    expect(defaultDiscoveryArms("explore")).toEqual(["black-box"]);
    expect(defaultDiscoveryArms("bootstrap")).toEqual(["black-box"]);
    expect(defaultDiscoveryArms("commit")).toEqual(["white-box"]);
    expect(defaultDiscoveryArms("pr")).toEqual(["black-box", "white-box"]);
    expect(parseDiscoveryArms("both")).toEqual(["black-box", "white-box"]);
    expect(parseDiscoveryArms(["white-box"])).toEqual(["white-box"]);
    expect(() => parseDiscoveryArms([])).toThrow(ArmPolicyError);
    expect(() => parseDiscoveryArms(["black-box", "black-box"])).toThrow(ArmPolicyError);
    expect(() => resolveDiscoveryArms(["white-box"], "commit", false)).toThrow(ArmPolicyError);
    expect(resolveDiscoveryArms(["white-box"], "commit", true)).toEqual(["white-box"]);
    expect(resolveDiscoveryArms(null, "commit", false)).toEqual(["black-box"]);
    expect(resolveDiscoveryArms(["black-box"], "pr", true)).toEqual(["black-box"]);
  });

  test("validates, filters, merges and ranks planner directions", () => {
    const parsed = parseRiskDirections(riskJson(), {
      allowedFiles: ["bookmarks.py", "bookmarks/views.py"],
      maxDirections: 3,
      maxSteps: 20,
    });
    expect(parsed.error).toBeNull();
    expect(parsed.directions.length).toBe(1);
    expect(parsed.dropped.length).toBe(2);
    const direction = parsed.directions[0];
    expect(direction?.arm).toBe("white-box");
    expect(direction?.source).toBe("code-risk");
    expect(direction?.scope).toEqual(["bookmarks.py"]);
    expect(direction?.entryPaths).toEqual(["/bookmarks", "/bookmarks?archived=yes"]);
    expect(direction?.suggestedChecks).toEqual(["created_record_appears", "reload_persists"]);
    expect(direction?.riskHypotheses.length).toBe(2);
    expect(direction?.riskHypotheses[0]?.id).toBe("hyp-1");
    expect(direction?.budget.browserActions).toBe(20);
    expect(direction?.budget.sourceReads).toBe(5);
    expect(parsed.dropped.some((item) => item.reason.includes("scope"))).toBe(true);
    expect(parsed.dropped.some((item) => item.reason === "duplicate")).toBe(true);
  });

  test("rejects malformed planner JSON and caps valid directions", () => {
    const bad = parseRiskDirections("not json", {
      allowedFiles: ["bookmarks.py"],
      maxDirections: 2,
      maxSteps: 10,
    });
    expect(bad.error).not.toBeNull();
    expect(bad.directions.length).toBe(0);
    const two = JSON.stringify({
      directions: [
        {
          label: "First",
          brief: "First risk",
          riskHypotheses: ["One"],
          entryPaths: ["/a"],
          scope: ["bookmarks.py"],
          priority: 2,
        },
        {
          label: "Second",
          brief: "Second risk",
          riskHypotheses: ["Two"],
          entryPaths: ["/b"],
          scope: ["bookmarks.py"],
          priority: 1,
        },
      ],
    });
    const parsed = parseRiskDirections(two, {
      allowedFiles: ["bookmarks.py"],
      maxDirections: 1,
      maxSteps: 10,
    });
    expect(parsed.error).toBeNull();
    expect(parsed.directions.length).toBe(1);
    expect(parsed.directions[0]?.label).toBe("Second");
    expect(parsed.dropped.some((item) => item.reason === "direction cap")).toBe(true);
    const context = riskContext();
    const prompt = riskPlannerPrompt(context);
    expect(prompt.system).toContain("risk planner");
    expect(prompt.prompt).toContain("bookmarks.py");
    expect(prompt.prompt).toContain("archive bookmark");
    expect(prompt.prompt).toContain("outbound fetch stubbed");
    expect(prompt.prompt.length).toBeLessThanOrEqual(48_000);
  });

  test("builds black-box, white-box and dual-arm plans with budgets", () => {
    const base = {
      profile: null,
      kind: "commit" as const,
      revision: "abc123",
      base: "main",
      targetMode: "full",
      freshTargets: true,
      changedFiles: ["bookmarks.py"],
      maxParallel: 4,
      maxSteps: 20,
    };
    const black = buildVerificationPlan({ ...base, arms: ["black-box"] });
    expect(black.arms).toEqual(["black-box"]);
    expect(black.directions.length).toBeGreaterThanOrEqual(1);
    expect(black.directions.every((direction) => direction.arm === "black-box")).toBe(true);
    expect(black.directions.every((direction) => direction.budget.sourceReads === 0)).toBe(true);
    const white = buildVerificationPlan({
      ...base,
      arms: ["white-box"],
      riskDirections: [riskDirection()],
    });
    expect(white.directions.some((direction) => direction.source === "code-risk")).toBe(true);
    expect(white.directions[0]?.riskHypotheses.length).toBe(1);
    const both = buildVerificationPlan({
      ...base,
      arms: ["black-box", "white-box"],
      riskDirections: [riskDirection()],
      requestedDirections: 2,
    });
    expect(both.directions.length).toBe(2);
    expect(both.directions.map((direction) => direction.arm)).toEqual(["black-box", "white-box"]);
    expect(both.directions[1]?.source).toBe("code-risk");
    const fallback = buildVerificationPlan({ ...base, arms: ["white-box"], riskDirections: [] });
    expect(fallback.directions[0]?.source).toBe("white-box-lens");
  });

  test("calls the planner model with a bounded prompt and parses directions", async () => {
    const result = await planRiskDirections({
      model: "opencode/deepseek-v4.1-flash",
      languageModel: textModel(riskJson()),
      sessionId: "risk-12345678",
      kind: "commit",
      revision: "abc123",
      base: "main",
      targetName: "Bookmarks",
      targetDescription: "Login admin/admin",
      targetUrl: "http://127.0.0.1:8080/",
      source: sourceContext(),
      profile: null,
      manifestGaps: ["single mode"],
      maxDirections: 3,
      maxSteps: 20,
    });
    expect(result.error).toBeNull();
    expect(result.arm).toBe("white-box");
    expect(result.directions.length).toBe(1);
    expect(result.allowedFilesCount).toBeGreaterThanOrEqual(1);
    expect(result.promptChars).toBeGreaterThan(100);
    expect(result.usage.totalTokens).toBeGreaterThan(0);
    expect(result.rawText).toContain("Archive toggle state");
    const failed = await planRiskDirections({
      model: "opencode/deepseek-v4.1-flash",
      languageModel: textModel("not json"),
      sessionId: "risk-12345679",
      kind: "commit",
      revision: "abc123",
      base: "main",
      targetName: null,
      targetDescription: null,
      targetUrl: "http://127.0.0.1:8080/",
      source: sourceContext(),
      profile: null,
      manifestGaps: [],
      maxDirections: 2,
      maxSteps: 20,
    });
    expect(failed.error).not.toBeNull();
    expect(failed.directions.length).toBe(0);
  });
});
