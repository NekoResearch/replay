import { describe, expect, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { BrowserDriver } from "../src/server/browser.ts";
import { buildSessionSchedule, MIN_SESSION_TIME_BUDGET_MS } from "../src/core/time-budget.ts";
import { createCandidateLedger, proposeCandidate } from "../src/core/findings/ledger.ts";
import { parseAgentCheckpoint, runAgent } from "../src/server/agent.ts";
import type { BrowserCapability } from "../src/verifier/contracts.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";

const SNAPSHOT = {
  url: "http://app.test/",
  title: "App",
  text: "Create record",
  elements: [{ ref: "e1", role: "button", label: "Create", detail: "" }],
};

function stubBrowser(): BrowserCapability {
  return {
    descriptor: { id: "browser:test", kind: "browser", version: "1.0", metadata: {} },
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

function checkpointWithCandidate() {
  const ledger = proposeCandidate(createCandidateLedger(), {
    id: "cand-01",
    area: "records",
    title: "Save fails",
    severity: "major",
    expected: "record saved",
    actual: "record missing",
    invariantId: null,
    oracleKind: "text_present",
    oracleSignature: "{\"kind\":\"text_present\"}",
    replayAnchor: { checkpointHash: "abc", startStep: 0, endStep: 1 },
    evidencePaths: [],
    dedupeKey: "candidate:cand-01",
    createdAtMs: 100,
  }).ledger;
  return {
    version: 2,
    messages: [{ role: "user", content: "test" }],
    actions: 1,
    sourceReads: 0,
    shellCalls: 0,
    shellMs: 0,
    scenario: [],
    scenarioOverflow: false,
    candidates: [],
    budgetExhausted: false,
    stateGraph: null,
    finish: null,
    discoveryPlan: null,
    stuckCount: 0,
    ledger,
    portfolio: null,
    deadlineAtMs: 1,
    remainingMs: 0,
    timeBudgetMs: MIN_SESSION_TIME_BUDGET_MS,
  };
}

describe("time-bounded agent lifecycle", () => {
  test("expired schedule returns partial result without calling the model", async () => {
    const now = Date.now();
    const schedule = buildSessionSchedule({
      startedAtMs: now - MIN_SESSION_TIME_BUDGET_MS,
      totalMs: MIN_SESSION_TIME_BUDGET_MS,
    });
    expect(schedule.deadlineAtMs).toBeLessThanOrEqual(Date.now() + 1);
    const result = await runAgent({
      sessionId: "s-deadline-12345678",
      instruction: "Explore the app and report bugs.",
      targetUrl: SNAPSHOT.url,
      targetName: "App",
      targetDescription: null,
      source: null,
      maxSteps: 120,
      timeBudgetMs: MIN_SESSION_TIME_BUDGET_MS,
      schedule,
      model: "opencode/deepseek-v4.1-flash",
      languageModel: {
        specificationVersion: "v2",
        provider: "test",
        modelId: "test",
        supportedUrls: {},
        doGenerate: async () => {
          throw new Error("model must not be called after deadline");
        },
        doStream: async () => {
          throw new Error("model must not be called after deadline");
        },
      } as never,
      signal: new AbortController().signal,
      browser: stubBrowser(),
      shell: null,
      initialSnapshot: SNAPSHOT,
      state: { load: () => null, save: () => {} },
      onEvent: () => {},
    });
    expect(result.deadlineReached).toBe(true);
    expect(result.verdict).toBe("inconclusive");
    expect(result.summary).toContain("Time budget reached");
    expect(result.ledger.version).toBe(1);
    expect(result.portfolio).not.toBeNull();
  });

  test("hanging model turn times out near its slice and preserves a partial result", async () => {
    process.env["REPLAY_MODEL_TURN_TIMEOUT_MS"] = "100";
    try {
      const hanging = new MockLanguageModelV4({
        doGenerate: async () => await new Promise(() => undefined),
      });
      const now = Date.now();
      const schedule = buildSessionSchedule({
        startedAtMs: now,
        totalMs: MIN_SESSION_TIME_BUDGET_MS,
      });
      const started = Date.now();
      const result = await runAgent({
        sessionId: "s-model-hang-12345678",
        instruction: "Explore the app and report bugs.",
        targetUrl: SNAPSHOT.url,
        targetName: "App",
        targetDescription: null,
        source: null,
        maxSteps: 120,
        timeBudgetMs: MIN_SESSION_TIME_BUDGET_MS,
        schedule,
        model: "test/model",
        languageModel: hanging,
        signal: new AbortController().signal,
        browser: stubBrowser(),
        shell: null,
        initialSnapshot: SNAPSHOT,
        state: { load: () => null, save: () => {} },
        onEvent: () => {},
      });
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(result.deadlineReached).toBe(true);
      expect(result.summary).toContain("model turn timeout");
    } finally {
      delete process.env["REPLAY_MODEL_TURN_TIMEOUT_MS"];
    }
  });

  test("hanging browser launch times out within the configured launch slice", async () => {
    const browser = new BrowserDriver({
      targetUrl: "http://127.0.0.1:9/",
      sessionId: "s-launch-hang-12345678",
      artifactsDir: "/tmp/replay-launch-hang",
      recording: "fast",
      engineFactory: async () => await new Promise(() => undefined),
      launchTimeoutMs: 100,
      onLog: () => {},
    });
    const started = Date.now();
    await expect(browser.launch()).rejects.toThrow("browser launch deadline reached");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("late-resolving browser launch is closed after the launch timeout", async () => {
    let closes = 0;
    const lateBrowser = {
      close: async () => {
        closes += 1;
      },
      isConnected: () => true,
    };
    let release: () => void = () => undefined;
    const browser = new BrowserDriver({
      targetUrl: "http://127.0.0.1:9/",
      sessionId: "s-launch-late-12345678",
      artifactsDir: "/tmp/replay-launch-late",
      recording: "fast",
      isolated: true,
      engineFactory: async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return lateBrowser as never;
      },
      launchTimeoutMs: 50,
      onLog: () => {},
    });
    await expect(browser.launch()).rejects.toThrow("browser launch deadline reached");
    release();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closes).toBe(1);
  });

  test("legacy v1 checkpoint migrates to ledger and v2 deadline metadata", () => {
    const raw = {
      version: 1,
      messages: [{ role: "user", content: "test" }],
      actions: 1,
      sourceReads: 0,
      shellCalls: 0,
      shellMs: 0,
      scenario: [],
      scenarioOverflow: false,
      candidates: [{
        id: "cand-01",
        title: "Old candidate",
        severity: "major",
        expected: "a",
        actual: "b",
        oracle: { kind: "text_present", text: "x" },
        stepCount: 0,
      }],
      budgetExhausted: false,
      stateGraph: null,
      finish: null,
      discoveryPlan: null,
      stuckCount: 0,
    };
    const parsed = parseAgentCheckpoint(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe(2);
    expect(parsed?.ledger.events.length).toBe(1);
    expect(parsed?.timeBudgetMs).toBeGreaterThanOrEqual(MIN_SESSION_TIME_BUDGET_MS);
    expect(parsed?.deadlineAtMs).toBeNull();
  });

  test("v2 checkpoint round-trips ledger, portfolio and remaining deadline", () => {
    const checkpoint = checkpointWithCandidate();
    const parsed = parseAgentCheckpoint(JSON.parse(JSON.stringify(checkpoint)));
    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe(2);
    expect(parsed?.ledger.events.length).toBe(1);
    expect(parsed?.deadlineAtMs).toBe(1);
    expect(parsed?.remainingMs).toBe(0);
    expect(parsed?.timeBudgetMs).toBe(MIN_SESSION_TIME_BUDGET_MS);
  });
});
