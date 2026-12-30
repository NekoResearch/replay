import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { runAgent, type AgentContext } from "../src/server/agent.ts";
import type { DiscoveryArm } from "../src/core/arms.ts";
import type { PlannedDirection } from "../src/core/directions.ts";
import type { BrowserSnapshot, SourceContext } from "../src/server/types.ts";
import {
  createBrowserDescriptor,
  type BrowserCapability,
} from "../src/verifier/contracts.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";

const root = mkdtempSync(join(tmpdir(), "replay-arms-agent-"));
const SNAPSHOT: BrowserSnapshot = {
  url: "http://example.test/bookmarks",
  title: "Bookmarks",
  elements: [],
  text: "Bookmarks",
};

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function sourceContext(): SourceContext {
  writeFileSync(join(root, "bookmarks.py"), "def archive(bookmark):\n    pass\n");
  return {
    repoRoot: realpathSync(root),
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

function direction(): PlannedDirection {
  return {
    id: "dir-01",
    label: "Archive toggle state",
    brief: "Archive action may not persist changes.",
    claimIds: [],
    regressionIds: [],
    roleIds: [],
    arm: "white-box",
    source: "code-risk",
    riskHypotheses: [{
      id: "hyp-1",
      statement: "Archive toggle resets after reload",
      observable: "Archived bookmark returns to active list after reload",
      entryPath: "/bookmarks",
    }],
    entryPaths: ["/bookmarks"],
    scope: ["bookmarks.py"],
    suggestedChecks: ["reload_persists"],
    priority: 1,
    budget: { browserActions: 6, sourceReads: 1, shellCalls: 2 },
  };
}

function finishModel(prompts: string[], tools: string[]): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      tools.push(JSON.stringify(options.tools ?? []));
      return {
        content: [{
          type: "tool-call" as const,
          toolCallId: "call-1",
          toolName: "finish",
          input: JSON.stringify({ status: "passed", summary: "done", findings: [] }),
        }],
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      } as never;
    },
  });
}

function readTwiceModel(prompts: string[]): MockLanguageModelV4 {
  let step = 0;
  return new MockLanguageModelV4({
    doGenerate: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      step += 1;
      const toolName = step <= 2 ? "read_file" : "finish";
      const input = step <= 2
        ? { path: "bookmarks.py" }
        : { status: "passed", summary: "done", findings: [] };
      return {
        content: [{
          type: "tool-call" as const,
          toolCallId: `call-${step}`,
          toolName,
          input: JSON.stringify(input),
        }],
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      } as never;
    },
  });
}

function stubBrowser(): BrowserCapability {
  return {
    descriptor: createBrowserDescriptor("chromium", "test"),
    launch: async () => SNAPSHOT,
    execute: async () => ({
      ok: true,
      summary: "ok",
      error: null,
      text: "",
      durationMs: 1,
      screenshot: null,
      snapshot: SNAPSHOT,
    }),
    close: async () => ({ video: null, trace: null }),
    blockedCount: () => 0,
    errorCount: () => 0,
    detectors: () => emptyDetectors(),
    lifecycleState: () => "active",
  };
}

function context(
  model: MockLanguageModelV4,
  options: {
    readonly arm: DiscoveryArm;
    readonly source: SourceContext | null;
    readonly direction: PlannedDirection | null;
  },
): AgentContext {
  return {
    sessionId: "s-arms-12345678",
    instruction: "Explore the application and report reproducible defects.",
    targetUrl: SNAPSHOT.url,
    targetName: "Bookmarks",
    targetDescription: "Login admin/admin",
    source: options.source,
    maxSteps: 6,
    model: "opencode/deepseek-v4.1-flash",
    languageModel: model,
    signal: new AbortController().signal,
    browser: stubBrowser(),
    shell: null,
    initialSnapshot: SNAPSHOT,
    discoveryEnabled: false,
    arm: options.arm,
    direction: options.direction,
    state: { load: () => null, save: () => {} },
    onEvent: () => {},
  };
}

describe("arm source policy and direction budgets in agent", () => {
  test("black-box omits source, diff and read_file even when source is supplied", async () => {
    const prompts: string[] = [];
    const tools: string[] = [];
    const result = await runAgent(context(finishModel(prompts, tools), {
      arm: "black-box",
      source: sourceContext(),
      direction: null,
    }));
    expect(result.summary).toBe("done");
    const prompt = prompts.join("\n");
    expect(prompt).not.toContain("Branch diff");
    expect(prompt).not.toContain("bookmark.save()");
    expect(prompt).toContain("Arm: black-box");
    expect(tools.join("\n")).not.toContain("read_file");
    expect(tools.join("\n")).toContain("finish");
  });

  test("white-box includes diff, direction hypotheses and read_file", async () => {
    const prompts: string[] = [];
    const tools: string[] = [];
    const dir = direction();
    const result = await runAgent(context(finishModel(prompts, tools), {
      arm: "white-box",
      source: sourceContext(),
      direction: dir,
    }));
    expect(result.summary).toBe("done");
    const prompt = prompts.join("\n");
    expect(prompt).toContain("Arm: white-box");
    expect(prompt).toContain("Branch diff");
    expect(prompt).toContain("bookmark.save()");
    expect(prompt).toContain("Assigned direction dir-01: Archive toggle state");
    expect(prompt).toContain("Archive toggle resets after reload");
    expect(prompt).toContain("Scope files: bookmarks.py");
    expect(prompt).toContain("1 source reads");
    expect(tools.join("\n")).toContain("read_file");
  });

  test("enforces per-direction source read budget", async () => {
    const prompts: string[] = [];
    const result = await runAgent(context(readTwiceModel(prompts), {
      arm: "white-box",
      source: sourceContext(),
      direction: direction(),
    }));
    expect(result.summary).toBe("done");
    const combined = prompts.join("\n");
    expect(combined).toContain("Source read limit reached (1)");
    expect(combined).toContain("[Source reads: 1/1]");
  });
});
