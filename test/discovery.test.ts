import { describe, expect, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { runAgent, type AgentContext } from "../src/server/agent.ts";
import {
  buildDiscoveryPrepass,
  parseDiscoveryPlan,
} from "../src/core/discovery.ts";
import type { BrowserSnapshot } from "../src/server/types.ts";
import {
  createBrowserDescriptor,
  type BrowserCapability,
  type BrowserObservation,
  type ShellCapability,
} from "../src/verifier/contracts.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";
import {
  parseInvariantProfile,
  type InvariantProfile,
} from "../src/core/invariants/profile.ts";

const SNAPSHOT: BrowserSnapshot = {
  url: "http://example.test/bookmarks",
  title: "Bookmarks",
  elements: [
    { ref: "e1", role: "link", label: "Add bookmark", detail: "" },
    { ref: "e2", role: "textbox", label: "Title", detail: "" },
    { ref: "e3", role: "button", label: "Save", detail: "" },
  ],
  text: "Bookmarks Add bookmark Title Save",
};

function toolCall(toolName: string, input: unknown, id: string) {
  return {
    type: "tool-call" as const,
    toolCallId: id,
    toolName,
    input: JSON.stringify(input),
  };
}

function scriptedModel(steps: readonly unknown[][]): MockLanguageModelV4 {
  let index = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => {
      const content = steps[index] ?? [];
      index += 1;
      return {
        content,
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

function stubBrowser(snapshot: BrowserSnapshot): BrowserCapability {
  const descriptors = createBrowserDescriptor("chromium", "test");
  let executions = 0;
  return {
    descriptor: descriptors,
    launch: async () => snapshot,
    execute: async (): Promise<BrowserObservation> => {
      executions += 1;
      return {
        ok: true,
        summary: `executed ${executions}`,
        error: null,
        text: "",
        durationMs: 1,
        screenshot: null,
        snapshot,
      };
    },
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
    readonly discoveryEnabled?: boolean;
    readonly browser: BrowserCapability;
    readonly shell?: ShellCapability | null;
    readonly invariantProfile?: InvariantProfile;
  },
): AgentContext {
  return {
    sessionId: "s-discovery-12345678",
    instruction: "Explore the running application and report reproducible defects.",
    targetUrl: SNAPSHOT.url,
    targetName: "Bookmarks",
    targetDescription: "Login credentials: admin / admin.",
    source: null,
    maxSteps: 10,
    model: "opencode/deepseek-v4.1-flash",
    languageModel: model,
    signal: new AbortController().signal,
    browser: options.browser,
    shell: options.shell ?? null,
    initialSnapshot: SNAPSHOT,
    discoveryEnabled: options.discoveryEnabled ?? true,
    invariantProfile: options.invariantProfile,
    state: { load: () => null, save: () => {} },
    onEvent: () => {},
  };
}

function stubShell(): ShellCapability {
  return {
    descriptor: { id: "shell:test", kind: "shell", version: "1.0", metadata: {} },
    start: () => {},
    execute: async (_action, _args, callSeq) => ({
      ok: true,
      summary: "ok",
      error: null,
      text: "ok",
      durationMs: 1,
      callId: `call-${callSeq}`,
      service: "app",
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      timedOut: false,
      truncated: false,
      artifact: null,
    }),
    close: async () => {},
    lifecycleState: () => "active",
  };
}

function validPlanCheck(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "load-clean",
    goal: "Confirm the entry page loads cleanly.",
    template: "load_clean",
    symbols: ["page: Bookmarks"],
    steps: ["Read the initial snapshot and detector state."],
    priority: 1,
    ...overrides,
  };
}

describe("discovery prepass and plan validation", () => {
  test("builds a deterministic bounded checklist from the initial snapshot", () => {
    const prepass = buildDiscoveryPrepass({
      targetUrl: SNAPSHOT.url,
      targetDescription: "Login credentials: admin / admin.",
      snapshot: SNAPSHOT,
      hasShell: true,
    });
    expect(prepass.inventory).toMatchObject({ total: 3, links: 1, buttons: 1, inputs: 1 });
    expect(prepass.checklist.length).toBeGreaterThanOrEqual(1);
    expect(prepass.checklist.length).toBeLessThanOrEqual(5);
    expect(prepass.checklist[0]?.template).toBe("load_clean");
    expect(prepass.checklist.some((check) => check.template === "validation_error")).toBe(true);
    expect(prepass.checklist.some((check) => check.template === "created_record_appears"))
      .toBe(true);
    expect(prepass.invariants.length).toBeGreaterThan(3);
    expect(prepass.oracleTemplates.length).toBeGreaterThan(5);
    expect(prepass.shellAvailable).toBe(true);
    expect(prepass.responsive).toBe(false);
  });

  test("includes validation and auth checks for a logged-out entry page", () => {
    const landing: BrowserSnapshot = {
      url: "http://example.test/",
      title: "Books",
      elements: [{ ref: "e1", role: "link", label: "Sign In", detail: "" }],
      text: "Welcome Sign In",
    };
    const prepass = buildDiscoveryPrepass({
      targetUrl: landing.url,
      targetDescription: null,
      snapshot: landing,
      hasShell: false,
      instruction: "Test the book list area.",
    });
    const templates = prepass.checklist.map((check) => check.template);
    expect(templates).toContain("auth_boundary");
    expect(templates).toContain("validation_error");
    expect(prepass.shellAvailable).toBe(false);
  });

  test("adds a responsive layout check when the instruction requests widths", () => {
    const prepass = buildDiscoveryPrepass({
      targetUrl: SNAPSHOT.url,
      targetDescription: "Login credentials: admin / admin.",
      snapshot: SNAPSHOT,
      hasShell: false,
      instruction: "Test at desktop, tablet and mobile widths around 1440, 768 and 390.",
    });
    expect(prepass.responsive).toBe(true);
    expect(prepass.shellAvailable).toBe(false);
    expect(prepass.checklist.some((check) => check.template === "responsive_layout")).toBe(true);
  });

  test("accepts valid plans and rejects duplicates, unknown templates and overflow", () => {
    const plan = parseDiscoveryPlan({ checks: [validPlanCheck()] });
    expect(plan.version).toBe(1);
    expect(plan.checks.length).toBe(1);
    expect(() => parseDiscoveryPlan({ checks: [] })).toThrow();
    expect(() =>
      parseDiscoveryPlan({
        checks: [
          validPlanCheck({ id: "same" }),
          validPlanCheck({ id: "same" }),
        ],
      })
    ).toThrow(/duplicate/);
    expect(() =>
      parseDiscoveryPlan({
        checks: [validPlanCheck({ template: "not-a-template" })],
      })
    ).toThrow();
    expect(() =>
      parseDiscoveryPlan({
        checks: Array.from({ length: 6 }, (_, index) =>
          validPlanCheck({ id: `check-${index}` })
        ),
      })
    ).toThrow();
  });
});

describe("discovery agent loop", () => {
  test("requires a valid plan before browser actions and emits the plan event", async () => {
    const events: string[] = [];
    const browser = stubBrowser(SNAPSHOT);
    const model = scriptedModel([
      [toolCall("snapshot", {}, "call-1")],
      [toolCall("submit_discovery_plan", { checks: [validPlanCheck()] }, "call-2")],
      [toolCall("finish", { status: "passed", summary: "planned", findings: [] }, "call-3")],
    ]);
    const ctx = context(model, { browser, discoveryEnabled: true });
    const result = await runAgent({
      ...ctx,
      onEvent: (type) => events.push(type),
    });
    expect(result.summary).toBe("planned");
    expect(result.discoveryPrepass).not.toBeNull();
    expect(result.discoveryPlan?.checks.length).toBe(1);
    expect(events).toContain("discovery_plan");
    expect(result.scenario.length).toBe(0);
  });

  test("records semantic target role and label alongside ephemeral refs", async () => {
    const browser = stubBrowser(SNAPSHOT);
    const model = scriptedModel([
      [toolCall("submit_discovery_plan", { checks: [validPlanCheck()] }, "call-0")],
      [toolCall("click", { ref: "e3" }, "call-1")],
      [toolCall("finish", { status: "passed", summary: "planned", findings: [] }, "call-2")],
    ]);
    const ctx = context(model, { browser, discoveryEnabled: true });
    const result = await runAgent(ctx);
    expect(result.scenario.length).toBe(1);
    expect(result.scenario[0]?.args).toMatchObject({
      ref: "e3",
      targetRole: "button",
      targetLabel: "Save",
    });
  });

  test("skips an invalid scenario step without poisoning later recording", async () => {
    const events: Array<{ readonly type: string }> = [];
    const browser = stubBrowser(SNAPSHOT);
    const shell = stubShell();
    const model = scriptedModel([
      [toolCall("submit_discovery_plan", { checks: [validPlanCheck()] }, "call-0")],
      [toolCall("shell", { command: "x".repeat(2_100) }, "call-1")],
      [toolCall("click", { ref: "e3" }, "call-2")],
      [toolCall("finish", { status: "passed", summary: "done", findings: [] }, "call-3")],
    ]);
    const ctx = context(model, { browser, shell, discoveryEnabled: true });
    const result = await runAgent({
      ...ctx,
      onEvent: (type) => events.push({ type }),
    });
    expect(result.scenarioOverflow).toBe(false);
    expect(result.scenario.length).toBe(1);
    expect(events.some((event) => event.type === "scenario_step_skipped")).toBe(true);
  });

  test("rejects an HTTP oracle that contradicts the current response", async () => {
    const events: Array<{ readonly type: string; readonly data: Record<string, unknown> }> = [];
    const browser = {
      ...stubBrowser(SNAPSHOT),
      probeHttp: async () => ({
        status: 200,
        body: "{\"message\":\"API is healthy.\",\"code\":500,\"data\":{}}",
      }),
    };
    const model = scriptedModel([
      [toolCall("submit_discovery_plan", { checks: [validPlanCheck()] }, "call-0")],
      [toolCall("propose_finding", {
        title: "/api/health reports code 500",
        severity: "major",
        expected: "body code 200",
        actual: "body code 500",
        oracle: { kind: "http_json_equals", path: "/api/health", field: "code", value: 200 },
      }, "call-1")],
      [toolCall("finish", { status: "failed", summary: "done", findings: [] }, "call-2")],
    ]);
    const ctx = context(model, { browser, discoveryEnabled: true });
    const result = await runAgent({
      ...ctx,
      onEvent: (type, data) => events.push({ type, data }),
    });
    expect(result.candidates.length).toBe(0);
    const rejection = events.find((event) => event.type === "finding_candidate_rejected");
    expect(String(rejection?.data["reason"] ?? "")).toContain("HTTP JSON field");
  });

  test("continues after a plain-text turn until finish is called", async () => {
    const browser = stubBrowser(SNAPSHOT);
    const model = scriptedModel([
      [{ type: "text" as const, text: "I will check the next flow." }],
      [toolCall("finish", { status: "passed", summary: "finished", findings: [] }, "call-2")],
    ]);
    const ctx = context(model, { browser, discoveryEnabled: false });
    const result = await runAgent(ctx);
    expect(result.summary).toBe("finished");
    expect(result.budgetExhausted).toBe(false);
  });

  test("rejects duplicate candidate findings with the same oracle", async () => {
    const events: Array<{ readonly type: string; readonly data: Record<string, unknown> }> = [];
    const browser = stubBrowser(SNAPSHOT);
    const candidate = {
      title: "Bookmarks list visible",
      severity: "major",
      expected: "missing",
      actual: "present",
      oracle: { kind: "text_present", text: "Bookmarks" },
    };
    const model = scriptedModel([
      [toolCall("submit_discovery_plan", { checks: [validPlanCheck()] }, "call-0")],
      [toolCall("propose_finding", candidate, "call-1")],
      [toolCall("propose_finding", { ...candidate, title: "Different wording" }, "call-2")],
      [toolCall("finish", { status: "failed", summary: "done", findings: [] }, "call-3")],
    ]);
    const ctx = context(model, { browser, discoveryEnabled: true });
    const result = await runAgent({
      ...ctx,
      onEvent: (type, data) => events.push({ type, data }),
    });
    expect(result.candidates.length).toBe(1);
    const rejections = events.filter((event) => event.type === "finding_candidate_rejected");
    expect(rejections.length).toBe(1);
    expect(String(rejections[0]?.data["reason"] ?? "")).toContain("duplicate");
  });

  test("honors profile duplicate grouping and blocks ignored route navigation", async () => {
    const duplicateEvents: Array<{
      readonly type: string;
      readonly data: Record<string, unknown>;
    }> = [];
    const browser = stubBrowser(SNAPSHOT);
    const duplicateProfile = parseInvariantProfile({
      version: 1,
      reviewPolicy: { duplicateGrouping: "title" },
    });
    const duplicateModel = scriptedModel([
      [toolCall("propose_finding", {
        title: "Same visible title",
        severity: "major",
        expected: "missing",
        actual: "present",
        oracle: { kind: "text_present", text: "Bookmarks" },
      }, "call-1")],
      [toolCall("propose_finding", {
        title: "same visible title",
        severity: "major",
        expected: "missing",
        actual: "present",
        oracle: { kind: "text_present", text: "Save" },
      }, "call-2")],
      [toolCall("finish", { status: "failed", summary: "done", findings: [] }, "call-3")],
    ]);
    const duplicateResult = await runAgent({
      ...context(duplicateModel, {
        browser,
        discoveryEnabled: false,
        invariantProfile: duplicateProfile,
      }),
      onEvent: (type, data) => duplicateEvents.push({ type, data }),
    });
    expect(duplicateResult.candidates.length).toBe(1);
    expect(duplicateEvents.some((event) =>
      event.type === "finding_candidate_rejected" &&
      String(event.data["reason"]).includes("duplicate")
    )).toBe(true);

    const routeEvents: Array<{
      readonly type: string;
      readonly data: Record<string, unknown>;
    }> = [];
    const routeProfile = parseInvariantProfile({
      version: 1,
      scope: { ignoredRoutes: ["/blocked"] },
    });
    const routeModel = scriptedModel([
      [toolCall("navigate", { url: "/blocked" }, "call-1")],
      [toolCall("finish", {
        status: "passed",
        summary: "blocked route skipped",
        findings: [],
      }, "call-2")],
    ]);
    const routeResult = await runAgent({
      ...context(routeModel, {
        browser: stubBrowser(SNAPSHOT),
        discoveryEnabled: false,
        invariantProfile: routeProfile,
      }),
      onEvent: (type, data) => routeEvents.push({ type, data }),
    });
    expect(routeResult.scenario.length).toBe(0);
    expect(routeEvents.some((event) => event.type === "navigation_blocked")).toBe(true);

    const guardEvents: Array<{
      readonly type: string;
      readonly data: Record<string, unknown>;
    }> = [];
    const guardProfile = parseInvariantProfile({
      version: 1,
      scope: { destructiveActionGuardrails: ["save"] },
    });
    const guardModel = scriptedModel([
      [toolCall("click", { ref: "e3", targetRole: "button", targetLabel: "Save" }, "call-1")],
      [toolCall("finish", {
        status: "passed",
        summary: "destructive action skipped",
        findings: [],
      }, "call-2")],
    ]);
    const guardResult = await runAgent({
      ...context(guardModel, {
        browser: stubBrowser(SNAPSHOT),
        discoveryEnabled: false,
        invariantProfile: guardProfile,
      }),
      onEvent: (type, data) => guardEvents.push({ type, data }),
    });
    expect(guardResult.scenario.length).toBe(0);
    expect(guardEvents.some((event) => event.type === "action_blocked")).toBe(true);
  });

  test("rejects a shell oracle immediately when shell is unavailable", async () => {
    const events: Array<{ readonly type: string; readonly data: Record<string, unknown> }> = [];
    const browser = stubBrowser(SNAPSHOT);
    const model = scriptedModel([
      [toolCall("submit_discovery_plan", { checks: [validPlanCheck()] }, "call-0")],
      [toolCall("propose_finding", {
        title: "API state mismatch",
        severity: "major",
        expected: "API lists record",
        actual: "API missing record",
        oracle: {
          kind: "shell_stdout_contains",
          command: "curl -s http://localhost/api/items",
          text: "record",
        },
      }, "call-1")],
      [toolCall("finish", { status: "failed", summary: "done", findings: [] }, "call-2")],
    ]);
    const ctx = context(model, { browser, discoveryEnabled: true, shell: null });
    const result = await runAgent({
      ...ctx,
      onEvent: (type, data) => events.push({ type, data }),
    });
    expect(result.candidates.length).toBe(0);
    const rejection = events.find((event) => event.type === "finding_candidate_rejected");
    expect(String(rejection?.data["reason"] ?? "")).toContain("shell oracles are unavailable");
  });

  test("rejects a candidate whose typed oracle does not match observed state", async () => {
    const events: Array<{ readonly type: string; readonly data: Record<string, unknown> }> = [];
    const browser = stubBrowser(SNAPSHOT);
    const candidate = (text: string) => ({
      title: "Observed bug",
      severity: "major",
      expected: "State should be visible",
      actual: "State missing",
      oracle: { kind: "text_present", text },
    });
    const model = scriptedModel([
      [toolCall("submit_discovery_plan", { checks: [validPlanCheck()] }, "call-0")],
      [toolCall("propose_finding", candidate("Missing bug"), "call-1")],
      [toolCall("propose_finding", candidate("Bookmarks"), "call-2")],
      [toolCall("finish", { status: "failed", summary: "checked", findings: [] }, "call-3")],
    ]);
    const ctx = context(model, { browser, discoveryEnabled: true });
    const result = await runAgent({
      ...ctx,
      onEvent: (type, data) => events.push({ type, data }),
    });
    expect(result.candidates.length).toBe(1);
    expect(result.candidates[0]?.title).toBe("Observed bug");
    expect(events.some((event) => event.type === "finding_candidate_rejected")).toBe(true);
    expect(events.some((event) => event.type === "finding_candidate")).toBe(true);
    const rejection = events.find((event) => event.type === "finding_candidate_rejected");
    expect(String(rejection?.data["reason"] ?? "")).toContain("did not contain");
  });

  test("runs replayable macros and completes portfolio missions", async () => {
    const events: Array<{ readonly type: string; readonly data: Record<string, unknown> }> = [];
    const browser = stubBrowser(SNAPSHOT);
    const model = scriptedModel([
      [toolCall("macro", {
        name: "fill_form_and_submit",
        fields: [{ ref: "e2", text: "Hello" }],
        submitRef: "e3",
      }, "call-1")],
      [toolCall("complete_mission", {
        outcome: "completed",
        summary: "form submitted",
      }, "call-2")],
      [toolCall("propose_finding", {
        title: "Bookmark list missing saved item",
        severity: "major",
        expected: "saved bookmark appears",
        actual: "saved bookmark absent",
        oracle: { kind: "text_present", text: "Bookmarks" },
      }, "call-3")],
      [toolCall("finish", { status: "failed", summary: "checked", findings: [] }, "call-4")],
    ]);
    const ctx = context(model, { browser, discoveryEnabled: false });
    const result = await runAgent({
      ...ctx,
      onEvent: (type, data) => events.push({ type, data }),
    });
    expect(result.scenario.length).toBe(3);
    expect(result.scenario.map((step) => step.action)).toEqual(["type", "click", "snapshot"]);
    expect(result.portfolio?.missions.some((mission) => mission.status === "done")).toBe(true);
    expect(events.some((event) => event.type === "mission")).toBe(true);
    expect(result.candidates.length).toBe(1);
    expect(result.ledger.events.some((event) => event.type === "proposed")).toBe(true);
  });
});
