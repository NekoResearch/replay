import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { chromiumStatus } from "../src/server/chromium.ts";
import { BrowserDriver } from "../src/server/browser.ts";
import { runAgent, type AgentCheckpoint } from "../src/server/agent.ts";

const chromiumAvailable = chromiumStatus().installed;
const tempRoot = mkdtempSync(join(tmpdir(), "replay-context-live-"));
const SNAPSHOT_STEPS = 12;
const MAX_PROMPT_CHARS = 86_000;

function fixtureHtml(): string {
  const label = "with a deliberately long label for context size";
  const buttons = Array.from(
    { length: 80 },
    (_, index) => `<button>Action ${index} ${label}</button>`,
  ).join("");
  const sentence = "Verify context compaction remains bounded across browser steps. ";
  const paragraph = sentence.repeat(80);
  return `<!doctype html><title>Context fixture</title><body>${buttons}<p>${paragraph}</p></body>`;
}

function contextModel(promptLengths: number[]) {
  return new MockLanguageModelV4({
    doGenerate: async (options) => {
      promptLengths.push(JSON.stringify(options.prompt).length);
      const callIndex = promptLengths.length;
      const toolName = callIndex <= SNAPSHOT_STEPS ? "snapshot" : "finish";
      const finishInput = { status: "passed", summary: "Context bounded live", findings: [] };
      const input = toolName === "finish" ? JSON.stringify(finishInput) : "{}";
      return {
        content: [{
          type: "tool-call" as const,
          toolCallId: `call-${callIndex}`,
          toolName,
          input,
        }],
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        usage: {
          inputTokens: {
            total: 10,
            noCache: 10,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });
}

describe("INV-CONTEXT-1 live agent context compaction e2e", () => {
  test("keeps model prompts and saved messages bounded across real browser steps", async () => {
    if (!chromiumAvailable) {
      return;
    }
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(fixtureHtml(), {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    });
    const targetUrl = `http://127.0.0.1:${server.port}/`;
    const browser = new BrowserDriver({
      targetUrl,
      sessionId: "s-context-12345678",
      artifactsDir: join(tempRoot, "artifacts"),
      recording: "fast",
      onLog: () => {},
    });
    const promptLengths: number[] = [];
    const checkpoints: AgentCheckpoint[] = [];
    try {
      const initialSnapshot = await browser.launch();
      const result = await runAgent({
        sessionId: "s-context-12345678",
        instruction: "Take repeated snapshots and finish.",
        targetUrl,
        targetName: "Context fixture",
        targetDescription: null,
        source: null,
        maxSteps: SNAPSHOT_STEPS + 2,
        model: "zai/glm-4.7",
        languageModel: contextModel(promptLengths),
        signal: new AbortController().signal,
        browser,
        shell: null,
        initialSnapshot,
        state: { load: () => null, save: (next) => checkpoints.push(next) },
        onEvent: () => {},
      });
      expect(result.verdict).toBe("passed");
      expect(result.summary).toBe("Context bounded live");
      expect(result.scenario.length).toBe(SNAPSHOT_STEPS);
      expect(promptLengths.length).toBe(SNAPSHOT_STEPS + 1);
      const maxPrompt = Math.max(...promptLengths);
      expect(maxPrompt).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
      expect(promptLengths[0]).toBeLessThan(maxPrompt);
      const finalCheckpoint = checkpoints.at(-1);
      expect(finalCheckpoint).toBeDefined();
      expect(JSON.stringify(finalCheckpoint?.messages ?? []).length).toBeLessThanOrEqual(72_000);
      expect(finalCheckpoint?.actions).toBe(SNAPSHOT_STEPS);
    } finally {
      await browser.close();
      server.stop(true);
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);
});
