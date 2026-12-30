import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, parseManifest } from "../src/manifest.ts";
import {
  agentStepLimit,
  compactModelMessages,
  parseAgentCheckpoint,
} from "../src/server/agent.ts";
import type { BrowserSnapshot } from "../src/server/types.ts";
import { BrowserDriver } from "../src/server/browser.ts";
import { createHandler } from "../src/server/server.ts";
import { SessionStore } from "../src/server/store.ts";
import { TargetStore } from "../src/server/targets.ts";
import { readManifest, targetPaths } from "../src/state.ts";
import type { CaptureExecOptions, CaptureExecResult } from "../src/target.ts";
import { makeCandidateInput, parseCandidateFinding } from "../src/verifier/findings.ts";
import {
  evaluateOracle,
  parseOracle,
  type BrowserDetectors,
  type OracleSpec,
} from "../src/verifier/oracle.ts";
import {
  BROWSER_ACTIONS,
  BROWSER_ENGINES,
  SHELL_CALLS_MAX,
  SHELL_OUTPUT_CHARS_MAX,
  SHELL_TIMEOUT_DEFAULT_MS,
  SHELL_TIMEOUT_MAX_MS,
  SHELL_TOTAL_MS_MAX,
  assertBrowserAction,
  assertBrowserEngine,
  assertShellAction,
  createBrowserDescriptor,
  DriverLifecycle,
  type BrowserCapability,
  type DriverLifecycleState,
} from "../src/verifier/contracts.ts";
import {
  createRegressionScenario,
  loadRegressions,
  REGRESSION_SELECTED_MAX,
  saveRegressions,
  upsertRegressions,
} from "../src/verifier/regressions.ts";
import { PauseGate } from "../src/verifier/human-control.ts";
import { parseTakeoverRequest, TakeoverInputError } from "../src/verifier/takeover.ts";
import { BrowserBusyError, SerializedBrowser } from "../src/verifier/browser-lock.ts";
import { buildCoverageReport } from "../src/verifier/coverage.ts";
import { runExitCode } from "../src/web-cli.ts";
import {
  faultRulesFor,
  parseVerificationProfile,
  readVerificationProfile,
  VerificationProfileError,
} from "../src/verifier/profile.ts";
import {
  buildVerificationPlan,
  serializePlan,
} from "../src/verifier/planner.ts";
import {
  createScenarioRecorder,
  parseScenarioStep,
  recordScenarioStep,
  SCENARIO_STEPS_MAX,
} from "../src/verifier/scenario.ts";
import { TargetShellDriver } from "../src/verifier/shell-driver.ts";
import {
  StateGraph,
  STATE_GRAPH_FRONTIER_MAX,
  STATE_GRAPH_NODES_MAX,
} from "../src/verifier/state-graph.ts";
import {
  FreshTargetError,
  FreshTargetPool,
  freshInstanceName,
} from "../src/verifier/orchestrator.ts";
import {
  parseVerificationRequest,
  VerificationRequestError,
} from "../src/verifier/verification-request.ts";
import {
  renderPlaywrightExport,
  renderPytestExport,
} from "../src/verifier/export.ts";
import {
  classifyReproduction,
  deriveVerdict,
  type VerdictInput,
} from "../src/verifier/verdict.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "replay-invariants-"));

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("INV-DRIVER-1 declared driver actions and engines", () => {
  test("accepts every declared browser engine and rejects undeclared values", () => {
    for (const engine of BROWSER_ENGINES) {
      expect(assertBrowserEngine(engine)).toBe(engine);
      const descriptor = createBrowserDescriptor(engine, "1.66.0");
      expect(descriptor.id).toBe(`playwright:${engine}`);
      expect(descriptor.metadata["engine"]).toBe(engine);
      expect(descriptor.kind).toBe("browser");
    }
    for (const invalid of ["", "chrome", "edge", "CHROMIUM", null, undefined, 7]) {
      expect(() => assertBrowserEngine(invalid)).toThrow();
    }
  });

  test("accepts every declared action and rejects unknown actions", () => {
    expect(BROWSER_ACTIONS.length).toBe(9);
    for (const action of BROWSER_ACTIONS) {
      expect(assertBrowserAction(action)).toBe(action);
    }
    for (const invalid of ["eval", "upload", "SNAPSHOT", "", null, 3]) {
      expect(() => assertBrowserAction(invalid)).toThrow();
    }
    expect(assertShellAction("exec")).toBe("exec");
    for (const invalid of ["sh", "host", "", null]) {
      expect(() => assertShellAction(invalid)).toThrow();
    }
  });
});

describe("INV-DRIVER-2 lifecycle monotonicity", () => {
  function step(
    state: DriverLifecycleState,
    event: "activate" | "close",
  ): { readonly state: DriverLifecycleState; readonly changed: boolean } {
    const lifecycle = new DriverLifecycle();
    if (state === "active") {
      lifecycle.activate();
    } else if (state === "closed") {
      lifecycle.close();
    }
    if (event === "activate") {
      if (state !== "created") {
        expect(() => lifecycle.activate()).toThrow();
        return { state, changed: false };
      }
      lifecycle.activate();
      return { state: "active", changed: true };
    }
    const changed = lifecycle.close();
    expect(lifecycle.current).toBe("closed");
    return { state: "closed", changed };
  }

  test("enumerates every reachable bounded transition sequence", () => {
    const alphabet = ["activate", "close"] as const;
    let checked = 0;
    const visit = (state: DriverLifecycleState, depth: number): void => {
      assert(depth >= 0 && depth <= 4, "bounded lifecycle traversal");
      if (depth === 4) {
        checked += 1;
        return;
      }
      for (const event of alphabet) {
        const next = step(state, event);
        expect(next.state).not.toBe("created");
        visit(next.state, depth + 1);
      }
    };
    visit("created", 0);
    expect(checked).toBe(16);
  });

  test("close is idempotent and activate never reopens", () => {
    const lifecycle = new DriverLifecycle();
    expect(lifecycle.close()).toBe(true);
    expect(lifecycle.close()).toBe(false);
    expect(lifecycle.close()).toBe(false);
    expect(() => lifecycle.activate()).toThrow();
    expect(lifecycle.current).toBe("closed");
    const active = new DriverLifecycle();
    active.activate();
    expect(active.close()).toBe(true);
    expect(active.close()).toBe(false);
    expect(() => active.assertActive()).toThrow();
  });
});

describe("INV-SHELL-1 profile service allowlist", () => {
  const manifest = parseManifest({
    version: 1,
    id: "shell-fixture",
    name: "Shell fixture",
    build: {
      kind: "dockerfile",
      dockerfile: ".replay/target/Dockerfile",
      context: ".",
    },
    entryPort: 8080,
    health: { path: "/", expectStatus: 200 },
    limits: { readyTimeoutMs: 1_000 },
  });
  const profile = parseVerificationProfile({
    version: 1,
    shell: {
      enabled: true,
      defaultService: "app",
      allowedServices: ["app", "postgres"],
    },
  });

  function makeDriver(
    capture: (options: CaptureExecOptions) => Promise<CaptureExecResult>,
  ): TargetShellDriver {
    return new TargetShellDriver({
      paths: targetPaths(tempRoot),
      manifest,
      instanceName: "agent",
      profile,
      artifactsDir: join(tempRoot, "shell-artifacts"),
      capture: async (_paths, _manifest, _name, options) => capture(options),
    });
  }

  test("rejects malformed or secret-bearing profiles", () => {
    expect(parseVerificationProfile({ version: 1 }).shell.enabled).toBe(false);
    expect(() => parseVerificationProfile({ version: 2 })).toThrow(VerificationProfileError);
    expect(() =>
      parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: [] },
      }),
    ).toThrow(VerificationProfileError);
    expect(() =>
      parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: ["app", "app"] },
      }),
    ).toThrow(VerificationProfileError);
    expect(() =>
      parseVerificationProfile({
        version: 1,
        shell: { enabled: true, defaultService: "db", allowedServices: ["app"] },
      }),
    ).toThrow(VerificationProfileError);
    expect(() =>
      parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: ["-bad"] },
      }),
    ).toThrow(VerificationProfileError);
    expect(() =>
      parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: ["app"], password: "nope" },
      }),
    ).toThrow(VerificationProfileError);
    expect(() =>
      parseVerificationProfile({
        version: 1,
        shell: { enabled: true, allowedServices: ["app"] },
        secretToken: "nope",
      }),
    ).toThrow(VerificationProfileError);
  });

  test("reads missing and valid profile files from a target root", () => {
    const root = mkdtempSync(join(tmpdir(), "replay-profile-"));
    expect(readVerificationProfile(root)).toBeNull();
    mkdirSync(join(root, ".replay", "target"), { recursive: true });
    const file = join(root, ".replay", "target", "verify.json");
    writeFileSync(
      file,
      JSON.stringify({ version: 1, shell: { enabled: true, allowedServices: ["app"] } }),
    );
    const loaded = readVerificationProfile(root);
    expect(loaded?.shell.enabled).toBe(true);
    expect(loaded?.shell.defaultService).toBe("app");
    writeFileSync(file, "{bad json");
    expect(() => readVerificationProfile(root)).toThrow(VerificationProfileError);
    rmSync(root, { recursive: true, force: true });
  });

  test("executes only allowed services with bounded command and timeout", async () => {
    const calls: CaptureExecOptions[] = [];
    const driver = makeDriver(async (options) => {
      calls.push(options);
      return {
        code: 0,
        stdout: "healthy",
        stderr: "",
        timedOut: false,
        truncated: false,
        durationMs: 4,
      };
    });
    expect(() => driver.execute("exec", { command: "true" }, 1)).toThrow();
    driver.start();
    const observation = await driver.execute(
      "exec",
      { command: "curl -fsS http://127.0.0.1:8080/healthz" },
      1,
    );
    expect(observation.ok).toBe(true);
    expect(observation.exitCode).toBe(0);
    expect(observation.artifact).toBe("shell/shell-0001.txt");
    expect(existsSync(join(tempRoot, "shell-artifacts", "shell", "shell-0001.txt"))).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0]?.service).toBe("app");
    expect(calls[0]?.command).toEqual(["sh", "-c", "curl -fsS http://127.0.0.1:8080/healthz"]);
    expect(calls[0]?.timeoutMs).toBe(SHELL_TIMEOUT_DEFAULT_MS);
    expect(calls[0]?.outputCharsMax).toBe(SHELL_OUTPUT_CHARS_MAX);
    const blocked = await driver.execute("exec", { command: "true", service: "host" }, 2);
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain("not allowed");
    expect(calls.length).toBe(1);
    for (const bad of [
      { command: "" },
      { command: "x".repeat(2_001) },
      { command: "echo \u0000" },
      { command: "true", timeoutMs: 999 },
      { command: "true", timeoutMs: 60_001 },
      { command: "true", timeoutMs: 1.5 },
    ]) {
      const result = await driver.execute("exec", bad, 3);
      expect(result.ok).toBe(false);
    }
    expect(calls.length).toBe(1);
    const timedOutDriver = makeDriver(async () => ({
      code: 124,
      stdout: "partial",
      stderr: "",
      timedOut: true,
      truncated: true,
      durationMs: 60_000,
    }));
    timedOutDriver.start();
    const timedOut = await timedOutDriver.execute("exec", { command: "sleep 30" }, 1);
    expect(timedOut.ok).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.truncated).toBe(true);
    expect(timedOut.error).toContain("timed out");
    await driver.close();
    await driver.close();
    expect(driver.lifecycleState()).toBe("closed");
    expect(() => driver.execute("exec", { command: "true" }, 4)).toThrow();
  });
});

describe("INV-PROFILE-1 and INV-PR-1 profile roles and plan selection", () => {
  test("parses roles, reset, flows and gaps without secret values", () => {
    const profile = parseVerificationProfile({
      version: 1,
      shell: { enabled: true, allowedServices: ["app"] },
      roles: [
        {
          id: "admin",
          description: "Local admin",
          username_env: "VERIFY_ADMIN_USER",
          password_env: "VERIFY_ADMIN_PASSWORD",
          login: {
            path: "/login/",
            username_selector: "input[name=username]",
            password_selector: "input[name=password]",
            submit_selector: "button[type=submit]",
            success_path: "/bookmarks",
          },
        },
      ],
      reset: { strategy: "fresh" },
      flows: ["login", "create bookmark"],
      gaps: ["email stub"],
      claims: [
        {
          id: "health",
          title: "Health check",
          required: true,
          role: "admin",
          steps: [],
          oracle: { kind: "shell_exit_zero", command: "true" },
        },
      ],
    });
    expect(profile.roles.length).toBe(1);
    expect(profile.roles[0]?.passwordEnv).toBe("VERIFY_ADMIN_PASSWORD");
    expect(profile.roles[0]?.login?.usernameSelector).toBe("input[name=username]");
    expect(profile.roles[0]?.login?.successPath).toBe("/bookmarks");
    expect(profile.claims[0]?.role).toBe("admin");
    expect(profile.reset.strategy).toBe("fresh");
    expect(parseVerificationProfile({ version: 1, reset: { strategy: "snapshot" } }).reset.strategy)
      .toBe("snapshot");
    const endpoint = parseVerificationProfile({
      version: 1,
      reset: { strategy: "endpoint", path: "/__reset", method: "POST" },
    });
    expect(endpoint.reset.strategy).toBe("endpoint");
    const withFaults = parseVerificationProfile({
      version: 1,
      faults: [
        {
          id: "api-down",
          match: "/api/*",
          action: "status",
          status: 503,
          count: 2,
        },
        { id: "slow-login", match: "/login", action: "delay", delayMs: 250 },
      ],
    });
    expect(withFaults.faults.length).toBe(2);
    expect(withFaults.faults[0]?.status).toBe(503);
    expect(withFaults.faults[1]?.delayMs).toBe(250);
    expect(profile.flows).toEqual(["login", "create bookmark"]);
    expect(profile.gaps).toEqual(["email stub"]);
    const planned = parseVerificationProfile({
      version: 1,
      faults: [
        { id: "default", match: "/x", action: "abort" },
      ],
      fault_plans: {
        degraded: [
          { id: "first", match: "/api/*", action: "status", status: 503, count: 1 },
          { id: "second", match: "/api/*", action: "delay", delayMs: 50, count: 1 },
        ],
      },
    });
    expect(planned.faultPlans.degraded?.length).toBe(2);
    expect(planned.faultPlans.degraded?.[1]?.action).toBe("delay");
    const proxied = parseVerificationProfile({
      version: 1,
      proxy_faults: [
        {
          id: "proxy-503",
          match: "/api/*",
          method: "GET",
          action: "status",
          status: 503,
          count: 1,
        },
      ],
    });
    expect(proxied.proxyFaults.length).toBe(1);
    expect(proxied.proxyFaults[0]?.method).toBe("GET");
    expect(proxied.proxyFaults[0]?.status).toBe(503);
    expect(faultRulesFor(planned, null).map((rule) => rule.id)).toEqual(["default"]);
    expect(faultRulesFor(planned, "degraded").map((rule) => rule.id)).toEqual([
      "first",
      "second",
    ]);
    expect(() => faultRulesFor(planned, "missing")).toThrow(VerificationProfileError);
    for (const bad of [
      { version: 1, roles: [{ id: "admin", password: "plain" }] },
      { version: 1, roles: [{ id: "admin", password_env: "lowercase" }] },
      { version: 1, roles: [{ id: "admin" }, { id: "admin" }] },
      { version: 1, roles: [{ id: "admin", username_env: "USER_ONLY" }] },
      {
        version: 1,
        roles: [
          {
            id: "admin",
            login: {
              path: "/login",
              username_selector: "input",
              password_selector: "input",
              submit_selector: "button",
            },
          },
        ],
      },
      {
        version: 1,
        roles: [
          {
            id: "admin",
            username_env: "VERIFY_USER",
            password_env: "VERIFY_PASSWORD",
            login: {
              path: "//evil.example",
              username_selector: "#u",
              password_selector: "#p",
              submit_selector: "#s",
            },
          },
        ],
      },
      {
        version: 1,
        roles: [
          {
            id: "admin",
            username_env: "VERIFY_USER",
            password_env: "VERIFY_PASSWORD",
            login: {
              path: "/login",
              username_selector: "#u\n{",
              password_selector: "#p",
              submit_selector: "#s",
            },
          },
        ],
      },
      {
        version: 1,
        claims: [
          {
            id: "role-claim",
            title: "Unknown role claim",
            role: "missing",
            steps: [],
            oracle: { kind: "text_present", text: "x" },
          },
        ],
      },
      { version: 1, reset: { strategy: "magic" } },
      { version: 1, reset: { strategy: "snapshot", path: "/x" } },
      { version: 1, reset: { strategy: "endpoint" } },
      { version: 1, reset: { strategy: "endpoint", path: "no-slash" } },
      { version: 1, reset: { strategy: "endpoint", path: "/x", method: "GET" } },
      { version: 1, reset: { strategy: "fresh", extra: true } },
      { version: 1, flows: [""] },
      { version: 1, gaps: ["x".repeat(501)] },
      { version: 1, roles: "admin" },
      { version: 1, flows: "login" },
      { version: 1, faults: [{ id: "a", match: "relative", action: "abort" }] },
      { version: 1, faults: [{ id: "a", match: "/x", action: "bogus" }] },
      { version: 1, faults: [{ id: "a", match: "/x", action: "abort", count: 0 }] },
      { version: 1, faults: [{ id: "a", match: "/x", action: "status", status: 99 }] },
      { version: 1, faults: [{ id: "a", match: "/x", action: "delay", delayMs: 1 }] },
      { version: 1, faults: [{ id: "a", match: "/x", action: "abort", count: 51 }] },
      { version: 1, faults: [{ id: "a", match: "/x", action: "abort", extra: true }] },
      {
        version: 1,
        faults: [
          { id: "a", match: "/x", action: "abort" },
          { id: "a", match: "/y", action: "abort" },
        ],
      },
      {
        version: 1,
        faults: Array.from({ length: 17 }, (_, index) => ({
          id: `f${index}`,
          match: "/x",
          action: "abort",
        })),
      },
      { version: 1, proxy_faults: "bad" },
      { version: 1, proxy_faults: [{ id: "a", match: "/x", action: "abort", method: "get" }] },
      { version: 1, proxy_faults: [{ id: "a", match: "/x", action: "abort", method: "TRACE" }] },
      {
        version: 1,
        proxy_faults: Array.from({ length: 17 }, (_, index) => ({
          id: `p${index}`,
          match: "/x",
          action: "abort",
        })),
      },
      { version: 1, fault_plans: [] },
      { version: 1, fault_plans: { "Bad Plan": [] } },
      {
        version: 1,
        fault_plans: {
          p: Array.from({ length: 9 }, (_, index) => ({
            id: `f${index}`,
            match: "/x",
            action: "abort",
          })),
        },
      },
      {
        version: 1,
        fault_plans: Object.fromEntries(
          Array.from({ length: 9 }, (_, index) => [`p${index}`, []]),
        ),
      },
    ]) {
      expect(() => parseVerificationProfile(bad)).toThrow(VerificationProfileError);
    }
  });

  test("selects impacted claims plus smoke and falls back safely", () => {
    const profile = parseVerificationProfile({
      version: 1,
      shell: { enabled: true, allowedServices: ["app"] },
      claims: [
        {
          id: "smoke-health",
          title: "Health smoke check",
          steps: [],
          oracle: { kind: "shell_exit_zero", command: "true" },
        },
        {
          id: "bookmark-save",
          title: "Save a bookmark",
          steps: [],
          oracle: { kind: "text_present", text: "bookmark" },
        },
        {
          id: "profile-edit",
          title: "Edit user profile",
          required: false,
          steps: [],
          oracle: { kind: "text_present", text: "profile" },
        },
      ],
    });
    const impacted = buildVerificationPlan({
      profile,
      kind: "commit",
      revision: "abc123",
      base: "main",
      targetMode: "full",
      freshTargets: true,
      changedFiles: ["bookmarks/views/bookmarks.py"],
    });
    expect(impacted.impactedClaims).toEqual(["bookmark-save"]);
    expect(impacted.selectedClaimIds).toEqual(["smoke-health", "bookmark-save"]);
    expect(impacted.selectionReason).toContain("impact map");
    const fallback = buildVerificationPlan({
      profile,
      kind: "pr",
      revision: "abc123",
      base: "main",
      targetMode: "full",
      freshTargets: true,
      changedFiles: ["static/unrelated.css"],
    });
    expect(fallback.selectedClaimIds).toEqual(["smoke-health"]);
    expect(fallback.impactedClaims).toEqual([]);
    const noSmokeProfile = parseVerificationProfile({
      version: 1,
      claims: [
        {
          id: "bookmark-save",
          title: "Save a bookmark",
          steps: [],
          oracle: { kind: "text_present", text: "bookmark" },
        },
        {
          id: "profile-edit",
          title: "Edit user profile",
          steps: [],
          oracle: { kind: "text_present", text: "profile" },
        },
      ],
    });
    const safeFallback = buildVerificationPlan({
      profile: noSmokeProfile,
      kind: "commit",
      revision: "abc123",
      base: "main",
      targetMode: "full",
      freshTargets: true,
      changedFiles: ["static/unrelated.css"],
    });
    expect(safeFallback.selectedClaimIds).toEqual(["bookmark-save", "profile-edit"]);
    expect(safeFallback.selectionReason).toContain("full-smoke fallback");
    const bootstrap = buildVerificationPlan({
      profile,
      kind: "bootstrap",
      revision: "abc123",
      base: null,
      targetMode: "full",
      freshTargets: true,
      changedFiles: [],
      manifestGaps: ["mock mode missing"],
    });
    expect(bootstrap.selectedClaimIds).toEqual([
      "smoke-health",
      "bookmark-save",
      "profile-edit",
    ]);
    expect(bootstrap.gaps).toContain("mock mode missing");
    const text = serializePlan(bootstrap);
    expect(JSON.parse(text).selectionReason).toBe(bootstrap.selectionReason);
    expect(text.length).toBeLessThanOrEqual(200_000);
  });

  test("INV-DIRECTIONS-1 planner partitions claims and regressions by capacity", () => {
    const profile = parseVerificationProfile({
      version: 1,
      claims: Array.from({ length: 5 }, (_, index) => ({
        id: `claim-${index}`,
        title: `Claim ${index}`,
        steps: [],
        oracle: { kind: "text_present", text: "ok" },
      })),
    });
    const scenarios = Array.from({ length: 3 }, (_, index) =>
      createRegressionScenario({
        title: `Regression ${index}`,
        severity: "major",
        expected: "ok",
        actual: "missing",
        steps: [],
        oracle: parseOracle({ kind: "text_present", text: "ok" }),
        sourceSessionId: "s-test-12345678",
        lastRevision: "abc123",
      }),
    );
    const base = {
      profile,
      kind: "bootstrap" as const,
      revision: "abc123",
      base: null,
      targetMode: "full",
      freshTargets: true,
      changedFiles: [],
      regressionScenarios: scenarios,
    };
    const auto = buildVerificationPlan({ ...base, maxParallel: 8 });
    expect(auto.directions.length).toBe(8);
    expect(auto.directions.map((direction) => direction.id)).toEqual(
      Array.from({ length: 8 }, (_, index) => `dir-${String(index + 1).padStart(2, "0")}`),
    );
    expect(auto.directions.flatMap((direction) => direction.claimIds).sort()).toEqual(
      ["claim-0", "claim-1", "claim-2", "claim-3", "claim-4"],
    );
    expect(auto.directions.flatMap((direction) => direction.regressionIds).sort()).toEqual(
      scenarios.map((scenario) => scenario.id).sort(),
    );
    expect(auto.directionStrategy).toContain("maxParallel 8");
    const capped = buildVerificationPlan({ ...base, maxParallel: 2 });
    expect(capped.directions.length).toBe(2);
    expect(capped.directions.flatMap((direction) => direction.claimIds).length).toBe(5);
    expect(capped.directions.flatMap((direction) => direction.regressionIds).length).toBe(3);
    const explicit = buildVerificationPlan({
      ...base,
      maxParallel: 2,
      requestedDirections: 6,
    });
    expect(explicit.directions.length).toBe(6);
    expect(explicit.directions.flatMap((direction) => direction.claimIds).length).toBe(5);
    expect(explicit.directionStrategy).toContain("explicit 6 direction(s)");
    const empty = buildVerificationPlan({
      ...base,
      profile: null,
      regressionScenarios: [],
      maxParallel: 5,
    });
    expect(empty.directions.length).toBe(5);
    expect(empty.directions.every((direction) => direction.claimIds.length === 0)).toBe(true);
    const allEight = buildVerificationPlan({
      ...base,
      profile: null,
      regressionScenarios: [],
      maxParallel: 8,
    });
    expect(allEight.directions.length).toBe(8);
    expect(new Set(allEight.directions.map((direction) => direction.label)).size).toBe(8);
    expect(JSON.parse(serializePlan(auto)).directions.length).toBe(8);
    expect(() => buildVerificationPlan({ ...base, maxParallel: 0 })).toThrow();
    expect(() =>
      buildVerificationPlan({ ...base, requestedDirections: 13 })
    ).toThrow();
  });
});

describe("INV-PR-1 regression pack selection and CLI exit codes", () => {
  test("persists deterministic regression scenarios and selects by impact", () => {
    const root = mkdtempSync(join(tmpdir(), "replay-regressions-"));
    const input = {
      title: "Bookmark is not saved",
      severity: "blocker" as const,
      expected: "bookmark appears",
      actual: "bookmark missing",
      steps: [],
      oracle: parseOracle({ kind: "text_present", text: "BUG_MARKER" }),
      sourceSessionId: "s-test-12345678",
      lastRevision: "abc123",
    };
    const scenario = createRegressionScenario(input);
    expect(scenario.id).toMatch(/^reg-[0-9a-f]{12}$/);
    expect(createRegressionScenario(input).id).toBe(scenario.id);
    expect(loadRegressions(root)).toEqual([]);
    upsertRegressions(root, [scenario]);
    expect(loadRegressions(root)).toEqual([scenario]);
    const profile = parseVerificationProfile({
      version: 1,
      claims: [
        {
          id: "health-smoke",
          title: "Health smoke",
          steps: [],
          oracle: { kind: "shell_exit_zero", command: "true" },
        },
      ],
    });
    const selected = buildVerificationPlan({
      profile,
      kind: "commit",
      revision: "abc123",
      base: "main",
      targetMode: "full",
      freshTargets: true,
      changedFiles: ["bookmarks/models.py"],
      regressionScenarios: [scenario],
    });
    expect(selected.availableRegressionIds).toEqual([scenario.id]);
    expect(selected.selectedRegressionIds).toEqual([scenario.id]);
    const skipped = buildVerificationPlan({
      profile: parseVerificationProfile({
        version: 1,
        claims: [
          {
            id: "health-smoke",
            title: "Health smoke",
            steps: [],
            oracle: { kind: "shell_exit_zero", command: "true" },
          },
        ],
      }),
      kind: "commit",
      revision: "abc123",
      base: "main",
      targetMode: "full",
      freshTargets: true,
      changedFiles: ["payments/stripe.py"],
      regressionScenarios: [scenario],
    });
    expect(skipped.impactedRegressions).toEqual([]);
    expect(skipped.selectedRegressionIds).toEqual([]);
    const allIn = buildVerificationPlan({
      profile: null,
      kind: "bootstrap",
      revision: "abc123",
      base: null,
      targetMode: "full",
      freshTargets: true,
      changedFiles: [],
      regressionScenarios: Array.from({ length: 20 }, (_, index) =>
        createRegressionScenario({ ...input, title: `Regression ${index}` })
      ),
    });
    expect(allIn.selectedRegressionIds.length).toBe(REGRESSION_SELECTED_MAX);
    saveRegressions(root, []);
    expect(loadRegressions(root)).toEqual([]);
    const capped = Array.from({ length: 205 }, (_, index) =>
      createRegressionScenario({ ...input, title: `Cap ${index}` })
    );
    saveRegressions(root, capped);
    expect(loadRegressions(root).length).toBeLessThanOrEqual(200);
    expect(() =>
      createRegressionScenario({ ...input, sourceSessionId: "bad" })
    ).toThrow();
    expect(() =>
      createRegressionScenario({ ...input, oracle: { kind: "bogus" } as never })
    ).toThrow();
    rmSync(root, { recursive: true, force: true });
  });

  test("computes deterministic exit codes across verdicts", () => {
    const session = (status: string, verdict: string) => ({
      id: "s-test-12345678",
      status,
      verdict,
    });
    expect(runExitCode([session("completed", "passed")])).toBe(0);
    expect(runExitCode([session("completed", "failed")])).toBe(1);
    expect(runExitCode([session("completed", "blocked")])).toBe(3);
    expect(runExitCode([session("completed", "inconclusive")])).toBe(4);
    expect(runExitCode([session("completed", "unknown")])).toBe(4);
    expect(runExitCode([session("stopped", "unknown")])).toBe(5);
    expect(runExitCode([])).toBe(5);
    expect(
      runExitCode([session("completed", "passed"), session("completed", "blocked")]),
    ).toBe(3);
    expect(
      runExitCode([session("completed", "blocked"), session("completed", "failed")]),
    ).toBe(1);
  });
});

describe("INV-FLAKE-1 and INV-EXPORT-1 classification and export contracts", () => {
  test("classifies bounded reproduction attempts for deterministic and flaky outcomes", () => {
    let checked = 0;
    for (let attempts = 0; attempts <= 2; attempts += 1) {
      for (let reproduced = 0; reproduced <= attempts; reproduced += 1) {
        for (const blocked of [false, true]) {
          for (const regression of [false, true]) {
            const result = classifyReproduction(attempts, reproduced, blocked, regression);
            checked += 1;
            if (reproduced === 2 && attempts === 2 && !blocked) {
              expect(result).toEqual({ outcome: "confirmed", deterministic: true });
            } else if (regression && reproduced > 0 && reproduced < 2) {
              expect(result).toEqual({ outcome: "unverified", deterministic: false });
            } else if (reproduced > 0) {
              expect(result.outcome).toBe("confirmed");
              expect(result.deterministic).toBe(false);
            } else if (regression && attempts > 0 && !blocked) {
              expect(result.outcome).toBe("passed");
              expect(result.deterministic).toBe(attempts === 2);
            } else if (!regression && attempts > 0 && !blocked) {
              expect(result).toEqual({ outcome: "disproved", deterministic: attempts === 2 });
            } else {
              expect(result).toEqual({ outcome: "unverified", deterministic: false });
            }
          }
        }
      }
    }
    expect(checked).toBe(24);
    expect(() => classifyReproduction(3, 1, false, false)).toThrow();
    expect(() => classifyReproduction(1, 2, false, false)).toThrow();
  });

  test("pause gate holds actions until resume and wakes bounded waiters on abort", async () => {
    const gate = new PauseGate();
    const signal = new AbortController().signal;
    await expect(gate.waitIfPaused(signal)).resolves.toBeUndefined();
    expect(gate.pause()).toBe(true);
    expect(gate.pause()).toBe(false);
    expect(gate.paused).toBe(true);
    let resumed = false;
    const waiting = gate.waitIfPaused(signal).then(() => {
      resumed = true;
    });
    await Promise.resolve();
    expect(resumed).toBe(false);
    expect(gate.waiterCount).toBe(1);
    expect(gate.resume()).toBe(true);
    expect(gate.resume()).toBe(false);
    await waiting;
    expect(resumed).toBe(true);
    expect(gate.waiterCount).toBe(0);
    gate.pause();
    const aborted = new AbortController();
    const cancelled = gate.waitIfPaused(aborted.signal);
    aborted.abort();
    await expect(cancelled).rejects.toThrow("session stopped");
    expect(gate.pause()).toBe(false);
    const controllers: AbortController[] = [];
    const waiters: Promise<void>[] = [];
    for (let index = 0; index < 64; index += 1) {
      const controller = new AbortController();
      controllers.push(controller);
      waiters.push(gate.waitIfPaused(controller.signal));
    }
    await Promise.resolve();
    expect(gate.waiterCount).toBe(64);
    const extra = new AbortController();
    await expect(gate.waitIfPaused(extra.signal)).rejects.toThrow("full");
    for (const controller of controllers) {
      controller.abort();
    }
    const settled = await Promise.allSettled(waiters);
    expect(settled.every((item) => item.status === "rejected")).toBe(true);
    expect(gate.waiterCount).toBe(0);
    expect(gate.resume()).toBe(true);
    expect(gate.paused).toBe(false);
  });

  test("coverage reports only exercised passed required claims as covered", () => {
    const base = {
      sessionId: "s-test-12345678",
      states: { nodes: 3, edges: 2, frontier: 1, overflow: false },
      selectedClaims: ["a", "b"],
      selectedRegressionIds: ["reg-0123456789ab"],
      gaps: ["stub gap"],
      detectorIssues: 0,
    };
    const allPassed = buildCoverageReport({
      ...base,
      claims: [
        { claimId: "a", required: true, outcome: "passed", reason: "ok" },
        { claimId: "b", required: true, outcome: "passed", reason: "ok" },
      ],
    });
    expect(allPassed.coverageMet).toBe(true);
    for (const badOutcome of ["failed", "blocked", "inconclusive"] as const) {
      const report = buildCoverageReport({
        ...base,
        claims: [
          { claimId: "a", required: true, outcome: "passed", reason: "ok" },
          { claimId: "b", required: true, outcome: badOutcome, reason: "no" },
        ],
      });
      expect(report.coverageMet).toBe(false);
      expect(report.claims.every((claim) => claim.outcome !== "passed" || claim.claimId === "a"))
        .toBe(true);
    }
    expect(buildCoverageReport({ ...base, claims: [] }).coverageMet).toBe(false);
    const regression = {
      candidateId: "reg-0123456789ab",
      title: "Regression: checkout bug",
      severity: "major" as const,
      outcome: "passed" as const,
      attempts: 2,
      reproduced: 0,
      deterministic: true,
      reason: "oracle did not match",
    };
    const regressionOnly = buildCoverageReport({
      ...base,
      claims: [],
      selectedClaims: [],
      regressions: [regression],
    });
    expect(regressionOnly.coverageMet).toBe(true);
    expect(regressionOnly.regressions).toEqual([regression]);
    expect(buildCoverageReport({
      ...base,
      claims: [],
      selectedClaims: [],
      regressions: [{ ...regression, outcome: "confirmed", reproduced: 2 }],
    }).coverageMet).toBe(false);
    expect(buildCoverageReport({ ...base, claims: [], regressions: [] }).coverageMet).toBe(false);
    expect(() => buildCoverageReport({ ...base, claims: [], sessionId: "" })).toThrow();
  });

  test("exports Playwright and pytest artifacts with identical scenario data", () => {
    const scenarios = [
      createRegressionScenario({
        title: "Bookmark bug",
        severity: "blocker",
        expected: "no marker",
        actual: "marker visible",
        steps: [
          { driver: "browser", action: "navigate", args: { url: "/bookmarks" }, evidence: [] },
          { driver: "shell", action: "exec", args: { command: "true" }, evidence: [] },
        ],
        oracle: parseOracle({ kind: "text_present", text: "BUG_MARKER" }),
        sourceSessionId: "s-test-12345678",
        lastRevision: "abc123",
      }),
      createRegressionScenario({
        title: "Settings status",
        severity: "minor",
        expected: "ok true",
        actual: "ok false",
        steps: [],
        oracle: parseOracle({
          kind: "http_json_equals",
          path: "/api/status",
          field: "ok",
          value: true,
        }),
        sourceSessionId: "s-test-12345678",
        lastRevision: null,
      }),
    ];
    const playwright = renderPlaywrightExport(scenarios);
    const pytest = renderPytestExport(scenarios);
    expect(playwright).toContain("test.describe");
    expect(pytest).toContain("sync_playwright");
    expect(playwright.length).toBeLessThanOrEqual(500_000);
    expect(pytest.length).toBeLessThanOrEqual(500_000);
    const extract = (source: string): unknown => {
      const match = /REPLAY_SCENARIOS_JSON = ("(?:\\.|[^"\\])*")/.exec(source);
      expect(match).not.toBeNull();
      const literal = JSON.parse(match?.[1] ?? "\"\"") as string;
      return JSON.parse(literal);
    };
    expect(extract(playwright)).toEqual(scenarios);
    expect(extract(pytest)).toEqual(scenarios);
  });
});

describe("INV-BUDGET-1 and INV-BUDGET-2 shell budgets", () => {
  function checkpoint(shellCalls: unknown, shellMs: unknown) {
    return {
      version: 1,
      messages: [{ role: "user", content: "verify" }],
      actions: 1,
      sourceReads: 0,
      shellCalls,
      shellMs,
      finish: null,
    };
  }

  test("parses and preserves monotonic shell counters across checkpoints", () => {
    let calls = 0;
    let ms = 0;
    for (let index = 0; index < 64; index += 1) {
      const nextCalls = Number(checkpoint(calls, ms)["shellCalls"]);
      const nextMs = Number(checkpoint(calls, ms)["shellMs"]);
      expect(nextCalls).toBe(calls);
      expect(nextMs).toBe(ms);
      const parsed = parseAgentCheckpoint(checkpoint(calls, ms));
      expect(parsed?.shellCalls).toBe(calls);
      expect(parsed?.shellMs).toBe(ms);
      const callStep = index % 3 === 0 ? 1 : 0;
      const msStep = index % 5 === 0 ? 7_500 : 1_000;
      calls = Math.min(SHELL_CALLS_MAX, calls + callStep);
      ms = Math.min(SHELL_TOTAL_MS_MAX, ms + msStep);
      expect(calls).toBeGreaterThanOrEqual(nextCalls);
      expect(ms).toBeGreaterThanOrEqual(nextMs);
    }
  });

  test("rejects counters outside bounds and defaults legacy checkpoints to zero", () => {
    expect(parseAgentCheckpoint(checkpoint(undefined, undefined))?.shellCalls).toBe(0);
    expect(parseAgentCheckpoint(checkpoint(undefined, undefined))?.shellMs).toBe(0);
    for (const bad of [-1, 1.5, SHELL_CALLS_MAX + 1, "2", null]) {
      expect(parseAgentCheckpoint(checkpoint(bad, 0))).toBeNull();
    }
    for (const bad of [-1, 1.5, SHELL_TOTAL_MS_MAX + 1, "2", null]) {
      expect(parseAgentCheckpoint(checkpoint(0, bad))).toBeNull();
    }
    expect(parseAgentCheckpoint(checkpoint(SHELL_CALLS_MAX, SHELL_TOTAL_MS_MAX))).not.toBeNull();
    expect(SHELL_TIMEOUT_DEFAULT_MS).toBeLessThanOrEqual(SHELL_TIMEOUT_MAX_MS);
    expect(SHELL_CALLS_MAX * SHELL_TIMEOUT_MAX_MS).toBeGreaterThan(SHELL_TOTAL_MS_MAX);
  });
});

describe("INV-SCENARIO-1 and INV-FINDING-1 scenario and candidate bounds", () => {
  test("scenario steps round-trip and enforce bounds and evidence safety", () => {
    const step = parseScenarioStep({
      driver: "browser",
      action: "click",
      args: { ref: "e1" },
      evidence: ["steps/0001.png"],
    });
    expect(step.evidence).toEqual(["steps/0001.png"]);
    expect(step.ok).toBe(true);
    const failedStep = parseScenarioStep({
      driver: "browser",
      action: "resize",
      args: { width: 390, height: 844 },
      ok: false,
    });
    expect(failedStep.ok).toBe(false);
    expect(() =>
      parseScenarioStep({
        driver: "browser",
        action: "resize",
        args: { width: 100, height: 844 },
      })
    ).toThrow();
    const shellStep = parseScenarioStep({
      driver: "shell",
      action: "exec",
      args: { command: "echo ok", service: "app", timeoutMs: 5_000 },
      evidence: ["shell/shell-0001.txt"],
    });
    expect(shellStep.driver).toBe("shell");
    for (const bad of [
      { driver: "browser", action: "eval", args: {} },
      { driver: "browser", action: "click", args: {} },
      { driver: "shell", action: "exec", args: { command: "" } },
      { driver: "shell", action: "exec", args: { command: "x", service: "-bad" } },
      { driver: "browser", action: "navigate", args: {}, evidence: ["../escape.png"] },
      { driver: "browser", action: "navigate", args: { url: "x", nested: { a: 1 } } },
    ]) {
      expect(() => parseScenarioStep(bad)).toThrow();
    }
    const recorder = createScenarioRecorder();
    for (let index = 0; index < SCENARIO_STEPS_MAX; index += 1) {
      expect(
        recordScenarioStep(recorder, {
          driver: "browser",
          action: "snapshot",
          args: {},
          evidence: [],
        }),
      ).toBe(true);
    }
    expect(recorder.steps.length).toBe(SCENARIO_STEPS_MAX);
    expect(
      recordScenarioStep(recorder, {
        driver: "browser",
        action: "snapshot",
        args: {},
        evidence: [],
      }),
    ).toBe(false);
    expect(recorder.overflow).toBe(true);
    expect(recorder.steps.length).toBe(SCENARIO_STEPS_MAX);
  });

  test("candidate findings require valid oracle and bounded step pointers", () => {
    const oracle = parseOracle({ kind: "text_present", text: "saved" });
    const candidate = makeCandidateInput(
      1,
      {
        title: "  bug  ",
        severity: "blocker",
        expected: "saved",
        actual: "missing",
        oracle,
      },
      4,
    );
    expect(candidate.id).toBe("cand-01");
    expect(candidate.title).toBe("bug");
    expect(parseCandidateFinding(candidate)).toEqual(candidate);
    for (const bad of [
      { ...candidate, id: "x" },
      { ...candidate, oracle: { kind: "text_present", text: "" } },
      { ...candidate, oracle: { kind: "eval", command: "x" } },
      { ...candidate, stepCount: -1 },
      { ...candidate, stepCount: SCENARIO_STEPS_MAX + 1 },
      { ...candidate, severity: "critical" },
      { ...candidate, title: "" },
    ]) {
      expect(() => parseCandidateFinding(bad)).toThrow();
    }
    expect(() => makeCandidateInput(0, { ...candidate }, 0)).toThrow();
    expect(() => makeCandidateInput(31, { ...candidate }, 0)).toThrow();
  });

  test("oracle evaluation is deterministic and never passes missing evidence", async () => {
    const snapshot = {
      url: "http://127.0.0.1:4174/bookmarks",
      title: "Bookmarks",
      elements: [{ ref: "e1", role: "button", label: "Save", detail: "" }],
      text: "Saved bookmark",
    };
    const detectors: BrowserDetectors = {
      consoleErrors: [],
      pageErrors: ["boom"],
      httpErrors: [],
      requestFailures: [],
    };
    const base = { snapshot, detectors };
    const present = parseOracle({ kind: "text_present", text: "bookmark" });
    expect((await evaluateOracle(present, base)).passed).toBe(true);
    const layoutOracle = parseOracle({ kind: "layout_issue", text: "overlap" });
    const layoutSnapshot = {
      ...snapshot,
      layout: ["overlap \"Long label\" with \"3 open issues\""],
    };
    expect((await evaluateOracle(layoutOracle, { ...base, snapshot: layoutSnapshot })).passed)
      .toBe(true);
    expect((await evaluateOracle(layoutOracle, base)).passed).toBe(false);
    const absent = parseOracle({ kind: "text_absent", text: "boom" });
    expect((await evaluateOracle(absent, base)).passed).toBe(true);
    const urlOracle = parseOracle({ kind: "url_contains", text: "/bookmarks" });
    expect((await evaluateOracle(urlOracle, base)).passed).toBe(true);
    const pageError = parseOracle({ kind: "detector", detector: "page_error" });
    expect((await evaluateOracle(pageError, base)).passed).toBe(true);
    const httpError = parseOracle({ kind: "detector", detector: "http_5xx" });
    expect((await evaluateOracle(httpError, base)).passed).toBe(false);
    const missing = await evaluateOracle(
      parseOracle({ kind: "text_present", text: "x" }),
      { snapshot: null, detectors },
    );
    expect(missing.passed).toBe(false);
    expect(missing.blocked).toBe(true);
    const shellPass = await evaluateOracle(
      parseOracle({ kind: "shell_exit_zero", command: "true" }),
      {
        ...base,
        runShell: async () => ({
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          timedOut: false,
          truncated: false,
        }),
      },
    );
    expect(shellPass.passed).toBe(true);
    const shellFail = await evaluateOracle(
      parseOracle({ kind: "shell_stdout_contains", command: "echo bad", text: "good" }),
      {
        ...base,
        runShell: async () => ({
          exitCode: 0,
          stdout: "bad",
          stderr: "",
          timedOut: false,
          truncated: false,
        }),
      },
    );
    expect(shellFail.passed).toBe(false);
    const shellBlocked = await evaluateOracle(
      parseOracle({ kind: "shell_exit_zero", command: "true" }),
      base,
    );
    expect(shellBlocked.blocked).toBe(true);
    const httpPass = await evaluateOracle(
      parseOracle({ kind: "http_status", path: "/health", expectStatus: 200 }),
      { ...base, fetchStatus: async () => 200 },
    );
    expect(httpPass.passed).toBe(true);
    const httpFail = await evaluateOracle(
      parseOracle({ kind: "http_status", path: "/health", expectStatus: 200 }),
      { ...base, fetchStatus: async () => 500 },
    );
    expect(httpFail.passed).toBe(false);
    const jsonOracle = parseOracle({
      kind: "http_json_equals",
      path: "/api",
      field: "data.ok",
      value: true,
    });
    const jsonPass = await evaluateOracle(jsonOracle, {
      ...base,
      fetchHttp: async () => ({ status: 200, body: '{"data":{"ok":true}}' }),
    });
    expect(jsonPass.passed).toBe(true);
    const jsonFail = await evaluateOracle(jsonOracle, {
      ...base,
      fetchHttp: async () => ({ status: 200, body: '{"data":{"ok":false}}' }),
    });
    expect(jsonFail.passed).toBe(false);
    const jsonBlocked = await evaluateOracle(jsonOracle, base);
    expect(jsonBlocked.blocked).toBe(true);
    const parityEqual = parseOracle({
      kind: "mode_parity",
      referenceMode: "mock",
      path: "/api",
      field: "ok",
    });
    const parityPass = await evaluateOracle(parityEqual, {
      ...base,
      fetchHttp: async () => ({ status: 200, body: '{"ok":true,"source":"real"}' }),
      fetchMode: async () => ({ status: 200, body: '{"ok":true,"source":"mock"}' }),
    });
    expect(parityPass.passed).toBe(true);
    const parityDiff = parseOracle({
      kind: "mode_parity",
      referenceMode: "mock",
      path: "/api",
      field: "source",
      relation: "different",
    });
    const parityDiffPass = await evaluateOracle(parityDiff, {
      ...base,
      fetchHttp: async () => ({ status: 200, body: '{"ok":true,"source":"real"}' }),
      fetchMode: async () => ({ status: 200, body: '{"ok":true,"source":"mock"}' }),
    });
    expect(parityDiffPass.passed).toBe(true);
    const parityBlocked = await evaluateOracle(parityEqual, base);
    expect(parityBlocked.blocked).toBe(true);
    const differential = parseOracle({
      kind: "differential_json",
      path: "/api",
      field: "version",
      relation: "different",
    });
    const differentialPass = await evaluateOracle(differential, {
      ...base,
      fetchHttp: async () => ({ status: 200, body: '{"version":"v2","stable":true}' }),
      fetchBase: async () => ({ status: 200, body: '{"version":"v1","stable":true}' }),
    });
    expect(differentialPass.passed).toBe(true);
    const differentialSame = parseOracle({
      kind: "differential_json",
      path: "/api",
      field: "stable",
    });
    const differentialSamePass = await evaluateOracle(differentialSame, {
      ...base,
      fetchHttp: async () => ({ status: 200, body: '{"version":"v2","stable":true}' }),
      fetchBase: async () => ({ status: 200, body: '{"version":"v1","stable":true}' }),
    });
    expect(differentialSamePass.passed).toBe(true);
    expect((await evaluateOracle(differential, base)).blocked).toBe(true);
    const differentialNullBase = await evaluateOracle(differential, {
      ...base,
      fetchHttp: async () => ({ status: 200, body: '{"version":"v2"}' }),
      fetchBase: async () => null,
    });
    expect(differentialNullBase.blocked).toBe(true);
    const reloadOracle = parseOracle({
      kind: "persists_after_reload",
      text: "saved",
    });
    expect((await evaluateOracle(reloadOracle, base)).blocked).toBe(true);
    const metamorphicOracle = parseOracle({
      kind: "metamorphic_unchanged",
      command: "echo stable",
    });
    expect((await evaluateOracle(metamorphicOracle, base)).blocked).toBe(true);
    for (const bad of [
      { kind: "persists_after_reload", text: "" },
      { kind: "metamorphic_unchanged", command: "" },
      { kind: "mode_parity", referenceMode: "Bad", path: "/api", field: "ok" },
      { kind: "mode_parity", referenceMode: "mock", path: "no-slash", field: "ok" },
      { kind: "differential_json", path: "no-slash", field: "ok" },
      { kind: "differential_json", path: "/api", field: "a..b" },
    ]) {
      expect(() => parseOracle(bad)).toThrow();
    }
    for (const bad of [
      { kind: "http_status", path: "https://evil", expectStatus: 200 },
      { kind: "http_status", path: "/x", expectStatus: 99 },
      { kind: "http_json_equals", path: "/x", field: "a..b", value: 1 },
      { kind: "http_json_equals", path: "/x", field: "a", value: { nested: true } },
      { kind: "shell_exit_zero", command: "" },
      { kind: "unknown" },
    ]) {
      expect(() => parseOracle(bad)).toThrow();
    }
  });
});

describe("INV-VERDICT-1..3 referee verdict derivation", () => {
  test("enumerates bounded verdict inputs and enforces derivation laws", () => {
    let checked = 0;
    for (const mode of ["ad-hoc", "verified"] as const) {
      for (let total = 0; total <= 2; total += 1) {
        for (let passed = 0; passed <= total; passed += 1) {
          for (let failed = 0; failed <= total - passed; failed += 1) {
            for (let blocked = 0; blocked <= total - passed - failed; blocked += 1) {
              for (let confirmed = 0; confirmed <= 1; confirmed += 1) {
                for (let quarantined = 0; quarantined <= 1; quarantined += 1) {
                  for (let detector = 0; detector <= 1; detector += 1) {
                    for (const coverage of [false, true]) {
                      for (const budget of [false, true]) {
                        for (const runtime of [false, true]) {
                          for (const runState of [false, true]) {
                            const input: VerdictInput = {
                              mode,
                              requiredClaimsTotal: total,
                              requiredClaimsPassed: passed,
                              requiredClaimsFailed: failed,
                              requiredClaimsBlocked: blocked,
                              requiredRegressionsTotal: 0,
                              requiredRegressionsPassed: 0,
                              confirmedFindings: confirmed + (runState ? 1 : 0),
                              unverifiedFindings: quarantined,
                              detectorIssues: detector,
                              coverageMet: coverage,
                              budgetExhausted: budget,
                              runtimeBlocked: runtime,
                            };
                            const verdict = deriveVerdict(input);
                            const hasFailure =
                              input.confirmedFindings > 0 || input.requiredClaimsFailed > 0;
                            checked += 1;
                            if (hasFailure) {
                              expect(verdict).toBe("failed");
                            } else if (runtime || blocked > 0) {
                              expect(verdict).toBe("blocked");
                            } else if (mode === "ad-hoc") {
                              expect(verdict).toBe("inconclusive");
                            } else {
                              const canPass =
                                total > 0 &&
                                passed === total &&
                                coverage &&
                                !budget &&
                                detector === 0 &&
                                quarantined === 0;
                              expect(verdict).toBe(canPass ? "passed" : "inconclusive");
                            }
                            if (verdict === "passed") {
                              expect(total).toBeGreaterThan(0);
                              expect(passed).toBe(total);
                              expect(failed).toBe(0);
                              expect(blocked).toBe(0);
                              expect(input.confirmedFindings).toBe(0);
                              expect(input.unverifiedFindings).toBe(0);
                              expect(input.detectorIssues).toBe(0);
                              expect(input.coverageMet).toBe(true);
                              expect(input.budgetExhausted).toBe(false);
                              expect(input.runtimeBlocked).toBe(false);
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(500);
  });

  test("rejects malformed verdict inputs", () => {
    const base: VerdictInput = {
      mode: "verified",
      requiredClaimsTotal: 1,
      requiredClaimsPassed: 1,
      requiredClaimsFailed: 0,
      requiredClaimsBlocked: 0,
      requiredRegressionsTotal: 0,
      requiredRegressionsPassed: 0,
      confirmedFindings: 0,
      unverifiedFindings: 0,
      detectorIssues: 0,
      coverageMet: true,
      budgetExhausted: false,
      runtimeBlocked: false,
    };
    expect(deriveVerdict(base)).toBe("passed");
    expect(() => deriveVerdict({ ...base, requiredClaimsPassed: 2 })).toThrow();
    expect(() => deriveVerdict({ ...base, requiredClaimsTotal: -1 })).toThrow();
    expect(() => deriveVerdict({ ...base, requiredClaimsFailed: 1 })).toThrow();
    expect(() => deriveVerdict({ ...base, confirmedFindings: 1.5 })).toThrow();
    expect(() => deriveVerdict({ ...base, coverageMet: "yes" as never })).toThrow();
    expect(() => deriveVerdict({
      ...base,
      requiredClaimsTotal: 0,
      requiredClaimsPassed: 0,
      requiredRegressionsTotal: 2,
      requiredRegressionsPassed: 1,
      coverageMet: true,
    })).not.toThrow();
  });

  test("passes a verified regressions-only check when every regression passes", () => {
    const base: VerdictInput = {
      mode: "verified",
      requiredClaimsTotal: 0,
      requiredClaimsPassed: 0,
      requiredClaimsFailed: 0,
      requiredClaimsBlocked: 0,
      requiredRegressionsTotal: 2,
      requiredRegressionsPassed: 2,
      confirmedFindings: 0,
      unverifiedFindings: 0,
      detectorIssues: 0,
      coverageMet: true,
      budgetExhausted: false,
      runtimeBlocked: false,
    };
    expect(deriveVerdict(base)).toBe("passed");
    expect(deriveVerdict({ ...base, requiredRegressionsPassed: 1 })).toBe("inconclusive");
    expect(deriveVerdict({ ...base, confirmedFindings: 1 })).toBe("failed");
    expect(deriveVerdict({ ...base, requiredRegressionsTotal: 0, requiredRegressionsPassed: 0,
      coverageMet: false })).toBe("inconclusive");
  });
});

describe("INV-TARGET-4 verification requests and fresh target pool", () => {
  test("parses verification requests with safe defaults and rejects invalid input", () => {
    const explore = parseVerificationRequest(undefined);
    expect(explore.kind).toBe("explore");
    expect(explore.freshTargets).toBe(false);
    expect(explore.browserEngine).toBe("chromium");
    const commit = parseVerificationRequest({
      kind: "commit",
      revision: "HEAD~1",
      base: "main",
      mode: "full",
      driverConfig: {
        browser: { driver: "playwright", engine: "webkit" },
        shell: { driver: "target-exec", enabled: false },
      },
    });
    expect(commit.freshTargets).toBe(true);
    expect(commit.browserEngine).toBe("webkit");
    expect(commit.shellEnabled).toBe(false);
    expect(commit.shellDriver).toBe("target-exec");
    const remote = parseVerificationRequest({
      kind: "explore",
      driverConfig: { shell: { driver: "remote-http", enabled: true } },
    });
    expect(remote.shellDriver).toBe("remote-http");
    expect(remote.shellEnabled).toBe(true);
    const planned = parseVerificationRequest({
      kind: "explore",
      driverConfig: {
        shell: { driver: "target-exec" },
        faults: { plan: "degraded_api" },
      },
    });
    expect(planned.faultPlan).toBe("degraded_api");
    expect(planned.shellDriver).toBe("target-exec");
    expect(parseVerificationRequest(undefined).faultPlan).toBeNull();
    expect(commit.requestedRevision).toBe("HEAD~1");
    for (const bad of [
      { kind: "bogus" },
      { kind: "commit", freshTargets: false },
      { kind: "explore", resetPolicy: "snapshot" },
      { kind: "explore", extra: true },
      { kind: "explore", revision: "-bad" },
      { kind: "explore", revision: "bad ref" },
      { kind: "explore", mode: "Bad Mode" },
      { kind: "explore", driverConfig: { browser: { driver: "selenium" } } },
      { kind: "explore", driverConfig: { browser: { engine: "edge" } } },
      { kind: "explore", driverConfig: { shell: { driver: "host-shell" } } },
      { kind: "explore", driverConfig: { extra: {} } },
      { kind: "explore", driverConfig: { shell: { enabled: "yes" } } },
      { kind: "explore", driverConfig: { faults: "degraded" } },
      { kind: "explore", driverConfig: { faults: { plan: "Bad Plan" } } },
      { kind: "explore", driverConfig: { faults: { extra: true } } },
    ]) {
      expect(() => parseVerificationRequest(bad)).toThrow(VerificationRequestError);
    }
  });

  test("derives valid unique deterministic fresh instance names", () => {
    const first = freshInstanceName("s-abcd-1234567890abcdef");
    const second = freshInstanceName("s-abcd-fedcba0987654321");
    expect(first).toBe(freshInstanceName("s-abcd-1234567890abcdef"));
    expect(first).not.toBe(second);
    expect(first).toMatch(/^[a-z0-9][a-z0-9-]{0,31}$/);
    expect(second).toMatch(/^[a-z0-9][a-z0-9-]{0,31}$/);
    expect(() => freshInstanceName("")).toThrow();
  });

  test("bounds pool concurrency, queues and aborts without leaking slots", async () => {
    const pool = new FreshTargetPool(2);
    await pool.acquire();
    await pool.acquire();
    expect(pool.activeCount).toBe(2);
    let thirdResolved = false;
    const third = pool.acquire().then(() => {
      thirdResolved = true;
    });
    await Promise.resolve();
    expect(pool.waiterCount).toBe(1);
    expect(thirdResolved).toBe(false);
    pool.release();
    await third;
    expect(thirdResolved).toBe(true);
    expect(pool.activeCount).toBe(2);
    const controller = new AbortController();
    const waiting = pool.acquire(controller.signal);
    await Promise.resolve();
    expect(pool.waiterCount).toBe(1);
    controller.abort();
    await expect(waiting).rejects.toThrow("session stopped");
    expect(pool.waiterCount).toBe(0);
    pool.release();
    pool.release();
    expect(pool.activeCount).toBe(0);
    const aborted = new AbortController();
    aborted.abort();
    await expect(pool.acquire(aborted.signal)).rejects.toThrow("session stopped");
    expect(() => new FreshTargetPool(0)).toThrow();
    expect(() => new FreshTargetPool(9)).toThrow();
    expect(() => pool.release()).toThrow();
    const overflow = new FreshTargetPool(1);
    await overflow.acquire();
    const signals: AbortController[] = [];
    const waiters: Promise<void>[] = [];
    for (let index = 0; index < 32; index += 1) {
      const signal = new AbortController();
      signals.push(signal);
      waiters.push(overflow.acquire(signal.signal));
    }
    await Promise.resolve();
    expect(overflow.waiterCount).toBe(32);
    const extraController = new AbortController();
    await expect(overflow.acquire(extraController.signal)).rejects.toBeInstanceOf(
      FreshTargetError,
    );
    for (const signal of signals) {
      signal.abort();
    }
    const settled = await Promise.allSettled(waiters);
    expect(settled.every((item) => item.status === "rejected")).toBe(true);
    expect(overflow.waiterCount).toBe(0);
    overflow.release();
    expect(overflow.activeCount).toBe(0);
  });
});

describe("INV-STATE-1 and INV-CONTEXT-1 state graph and context bounds", () => {
  function snapshot(path: string, text: string): BrowserSnapshot {
    return {
      url: `http://127.0.0.1:4174${path}`,
      title: `Title ${path}`,
      elements: [
        { ref: "e1", role: "button", label: "Save", detail: "" },
        { ref: "e2", role: "link", label: "Home", detail: "href=/" },
      ],
      text,
    };
  }

  test("round-trips state graph nodes beyond the legacy 60 action bound", () => {
    const graph = new StateGraph();
    const snapshot: BrowserSnapshot = {
      url: "http://127.0.0.1:4174/items/70",
      title: "Items",
      elements: [{ ref: "e1", role: "button", label: "Delete", detail: "" }],
      text: "Item 70 delete",
    };
    graph.recordState(snapshot, 0, null);
    graph.recordState(snapshot, 70, null);
    const restored = StateGraph.fromSnapshot(graph.toSnapshot());
    expect(restored).not.toBeNull();
    expect(restored?.toSnapshot().nodes[0]?.lastStepSeq).toBe(70);
  });

  test("dedupes states, links edges, caps graph size and round-trips", () => {
    const graph = new StateGraph();
    const first = graph.recordState(snapshot("/bookmarks", "Saved 42 items"), 0);
    expect(first.isNew).toBe(true);
    expect(first.node.route).toBe("http://127.0.0.1:4174/bookmarks");
    const repeated = graph.recordState(snapshot("/bookmarks", "Saved 77 items"), 1);
    expect(repeated.isNew).toBe(false);
    expect(repeated.node.visits).toBe(2);
    const second = graph.recordState(snapshot("/settings", "Settings"), 2);
    expect(second.isNew).toBe(true);
    const edge = graph.addEdge(
      first.node.id,
      second.node.id,
      "navigate",
      '{"url":"/settings"}',
      2,
      true,
    );
    expect(edge?.to).toBe(second.node.id);
    expect(graph.summary().nodes).toBe(2);
    expect(graph.summary().edges).toBe(1);
    expect(graph.frontierNodes().some((node) => node.id === first.node.id)).toBe(false);
    expect(graph.frontierSummary().length).toBeLessThanOrEqual(2_000);
    expect(graph.functionalHistory().length).toBeLessThanOrEqual(4_000);
    expect(graph.functionalHistory()).toContain("navigate");
    const restored = StateGraph.fromSnapshot(graph.toSnapshot());
    expect(restored?.summary()).toEqual(graph.summary());
    expect(restored?.functionalHistory()).toBe(graph.functionalHistory());
    expect(restored?.currentStateId).toBe(graph.currentStateId);
    expect(StateGraph.fromSnapshot({ ...graph.toSnapshot(), version: 2 })).toBeNull();
    const bogus = graph.toSnapshot();
    expect(
      StateGraph.fromSnapshot({ ...bogus, edges: [{ ...bogus.edges[0], to: "bad" }] }),
    ).toBeNull();
    for (let index = 0; index < 520; index += 1) {
      graph.recordState(snapshot(`/page-${index}`, `Page ${index}`), 0);
    }
    expect(graph.summary().nodes).toBe(STATE_GRAPH_NODES_MAX);
    expect(graph.summary().overflow).toBe(true);
    expect(graph.summary().frontier).toBeLessThanOrEqual(STATE_GRAPH_FRONTIER_MAX);
    const nodes = graph.toSnapshot().nodes;
    expect(nodes.every((node) => JSON.stringify(node).length <= 4_000)).toBe(true);
    for (let index = 0; index < 2_100; index += 1) {
      const target = nodes[index % nodes.length];
      if (target !== undefined) {
        graph.addEdge(null, target.id, "snapshot", "", 1, true);
      }
    }
    expect(graph.summary().edges).toBeLessThanOrEqual(2_000);
    expect(graph.summary().overflow).toBe(true);
  });

  test("keeps compact model history bounded across a 40-action run", () => {
    const messages: unknown[] = [{ role: "user", content: "Verify the app." }];
    for (let index = 0; index < 40; index += 1) {
      messages.push({
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: `call-${index}`,
            toolName: "snapshot",
            input: {},
          },
        ],
      });
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `call-${index}`,
            toolName: "snapshot",
            output: { type: "text", value: "x".repeat(5_000) },
          },
        ],
      });
    }
    const compacted = compactModelMessages(messages as never);
    const size = JSON.stringify(compacted).length;
    expect(size).toBeLessThanOrEqual(72_000);
    expect(compacted.length).toBeLessThan(messages.length);
    expect(compacted.length).toBeGreaterThanOrEqual(2);
    expect((compacted[0] as { role: string }).role).toBe("user");
    expect(compactModelMessages([{ role: "user", content: "keep" }] as never).length).toBe(1);
  });
});

describe("INV-DRIVER-3 agent boundary", () => {
  test("agent source imports contracts instead of Playwright or concrete drivers", () => {
    const source = readFileSync(join(import.meta.dir, "..", "src", "server", "agent.ts"), "utf8");
    expect(source).not.toContain("playwright-core");
    expect(source).not.toContain("class BrowserDriver");
    expect(source).not.toContain("BrowserDriver");
    expect(source).not.toContain("docker ");
    expect(source).toContain("BrowserCapability");
  });

  test("driver accepts injected engine factory without the agent module", async () => {
    const engineCalls: string[] = [];
    const driver = new BrowserDriver({
      targetUrl: "http://127.0.0.1:4174/",
      sessionId: "s-test-12345678",
      artifactsDir: tempRoot,
      recording: "fast",
      engine: "firefox",
      engineFactory: async (engine) => {
        engineCalls.push(engine);
        throw new Error("stub engine unavailable");
      },
      onLog: () => {},
    });
    expect(driver.descriptor.id).toBe("playwright:firefox");
    expect(driver.lifecycleState()).toBe("created");
    await expect(driver.launch()).rejects.toThrow("stub engine unavailable");
    expect(engineCalls).toEqual(["firefox"]);
    expect(driver.lifecycleState()).toBe("created");
    const closed = await driver.close();
    expect(closed).toEqual({ video: null, trace: null });
    expect(await driver.close()).toEqual({ video: null, trace: null });
    expect(driver.lifecycleState()).toBe("closed");
    expect(() => driver.execute("snapshot", {}, 1)).toThrow();
  });

  test("stub browser capability satisfies the contract shape", () => {
    const stub = {
      descriptor: createBrowserDescriptor("chromium", "1.66.0"),
      launch: async () => ({ url: "http://127.0.0.1:4174/", title: "", elements: [], text: "" }),
      execute: async () => ({
        ok: true,
        summary: "stub",
        error: null,
        text: "stub",
        durationMs: 0,
        screenshot: null,
        snapshot: null,
      }),
      close: async () => ({ video: null, trace: null }),
      blockedCount: () => 0,
      errorCount: () => 0,
      detectors: () => ({
        consoleErrors: [],
        pageErrors: [],
        httpErrors: [],
        requestFailures: [],
      }),
      lifecycleState: () => "active" as const,
    } satisfies BrowserCapability;
    expect(stub.descriptor.kind).toBe("browser");
    expect(stub.lifecycleState()).toBe("active");
  });
});

describe("INV-TAKEOVER-1 audited human takeover", () => {
  test("parses every declared action and rejects malformed or oversized requests", () => {
    const valid: Array<{ action: string; args?: Record<string, unknown> }> = [
      { action: "snapshot", args: {} },
      { action: "click", args: { ref: "e1" } },
      { action: "type", args: { ref: "e12", text: "hello" } },
      { action: "press", args: { key: "Enter" } },
      { action: "navigate", args: { url: "/items" } },
      { action: "scroll", args: { direction: "down", amount: 600 } },
      { action: "resize", args: { width: 390, height: 844 } },
      { action: "back", args: {} },
      { action: "reload" },
    ];
    for (const input of valid) {
      const parsed = parseTakeoverRequest(input);
      expect(String(parsed.action)).toBe(input.action);
      expect(Object.keys(parsed.args).length).toBeLessThanOrEqual(2);
    }
    const rejected = [
      { action: "eval", args: {} },
      { action: "click", args: { ref: "bad" } },
      { action: "click", args: { ref: "e1", extra: true } },
      { action: "type", args: { ref: "e1", text: "x".repeat(2_001) } },
      { action: "press", args: { key: "x".repeat(41) } },
      { action: "navigate", args: { url: "x".repeat(2_001) } },
      { action: "scroll", args: { direction: "sideways" } },
      { action: "scroll", args: { direction: "down", amount: 10 } },
      { action: "resize", args: { width: 100, height: 844 } },
      { action: "resize", args: { width: 390 } },
      { action: "resize", args: { width: 390, height: 844, extra: true } },
      { action: "snapshot", args: { ref: "e1" } },
      { action: "snapshot", args: { text: "x".repeat(3_000) } },
      { action: "snapshot", extra: true },
      "snapshot",
    ];
    for (const input of rejected) {
      expect(() => parseTakeoverRequest(input)).toThrow(TakeoverInputError);
    }
  });

  test("serializes browser commands, bounds the queue and surfaces errors", async () => {
    let state: "created" | "active" | "closed" = "created";
    const currentState = (): "created" | "active" | "closed" => state;
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let concurrent = 0;
    let maxConcurrent = 0;
    let clicked = 0;
    const order: string[] = [];
    const stub: BrowserCapability = {
      descriptor: createBrowserDescriptor("chromium", "1.66.0"),
      launch: async () => {
        state = "active";
        order.push("launch");
        return { url: "http://127.0.0.1:4174/", title: "", elements: [], text: "" };
      },
      execute: async (name) => {
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        order.push(`start:${name}`);
        if (name === "click") {
          clicked += 1;
          await gate;
        }
        concurrent -= 1;
        order.push(`end:${name}`);
        return {
          ok: true,
          summary: name,
          error: null,
          text: name,
          durationMs: 1,
          screenshot: null,
          snapshot: null,
        };
      },
      close: async () => {
        state = "closed";
        order.push("close");
        return { video: null, trace: null };
      },
      blockedCount: () => 0,
      errorCount: () => 0,
      detectors: () => ({
        consoleErrors: [],
        pageErrors: [],
        httpErrors: [],
        requestFailures: [],
      }),
      lifecycleState: () => state,
    };
    const browser = new SerializedBrowser(stub);
    await browser.launch();
    const first = browser.execute("click", {}, 1);
    const second = browser.execute("reload", {}, 2);
    expect(browser.pendingCount).toBeGreaterThanOrEqual(1);
    const overflowing: Promise<unknown>[] = [];
    for (let index = 0; index < 20; index += 1) {
      overflowing.push(browser.execute("snapshot", {}, index + 3).catch((error) => error));
    }
    const overflowResults = await Promise.all(overflowing.slice(14));
    expect(overflowResults.some((result) => result instanceof BrowserBusyError)).toBe(true);
    releaseGate();
    await first;
    await second;
    expect(clicked).toBe(1);
    expect(maxConcurrent).toBe(1);
    expect(order.filter((entry) => entry === "start:click")).toHaveLength(1);
    expect(browser.lifecycleState()).toBe("active");
    await browser.close();
    expect(currentState()).toBe("closed");
    expect(browser.lifecycleState()).toBe("closed");
  });
});

interface ApiFixture {
  readonly handler: (request: Request) => Promise<Response>;
  readonly root: string;
  readonly store: SessionStore;
  readonly targets: TargetStore;
}

function makeApiFixture(): ApiFixture {
  const root = mkdtempSync(join(tempRoot, "api-"));
  mkdirSync(join(root, ".replay", "target"), { recursive: true });
  writeFileSync(
    join(root, ".replay", "target.json"),
    JSON.stringify({
      version: 1,
      id: "api-invariant-fixture",
      name: "API invariant fixture",
      build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
      entryPort: 8080,
      health: { path: "/", expectStatus: 200 },
    }),
  );
  writeFileSync(join(root, ".replay", "target", "Dockerfile"), "FROM scratch\n");
  writeFileSync(
    join(root, ".replay", "target", "verify.json"),
    JSON.stringify({
      version: 1,
      claims: [
        {
          id: "claim-one",
          title: "Claim one",
          steps: [],
          oracle: { kind: "text_present", text: "one" },
        },
        {
          id: "claim-two",
          title: "Claim two",
          steps: [],
          oracle: { kind: "text_present", text: "two" },
        },
      ],
    }),
  );
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["config", "user.email", "api@example.com"],
    ["config", "user.name", "API Invariant"],
    ["add", ".replay"],
    ["commit", "-qm", "api fixture"],
  ]) {
    const result = Bun.spawnSync(["git", "-C", root, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    assert(result.exitCode === 0, `api fixture git step failed: ${args.join(" ")}`);
  }
  const targets = new TargetStore(join(root, "targets.json"));
  const store = new SessionStore(join(root, "sessions"));
  const handler = createHandler({ targets, store });
  assert(root.length > 0 && handler !== undefined, "api fixture must be initialized");
  return { handler, root, store, targets };
}

async function apiCall(
  handler: (request: Request) => Promise<Response>,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  assert(method.length > 0 && path.startsWith("/api/"), "api call needs method and API path");
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { ...headers, "content-type": "application/json" };
    init.body = JSON.stringify(body);
  } else if (Object.keys(headers).length > 0) {
    init.headers = headers;
  }
  const response = await handler(new Request(`http://127.0.0.1:4174${path}`, init));
  const parsed = (await response.json()) as Record<string, unknown>;
  assert(typeof parsed === "object" && parsed !== null, "api response must be an object");
  return { status: response.status, body: parsed };
}

describe("INV-API-1 HTTP orchestration surface", () => {
  test("routes profile, regressions, plan preview and runtime operations", async () => {
    const { handler, root } = makeApiFixture();
    const created = await apiCall(handler, "POST", "/api/targets", {
      name: "API invariant target",
      url: "http://127.0.0.1:50700/",
      repoRoot: root,
    });
    expect(created.status).toBe(201);
    const targetId = (created.body["target"] as { id: string }).id;
    const profile = await apiCall(handler, "GET", `/api/targets/${targetId}/profile`);
    expect(profile.status).toBe(200);
    expect((profile.body["profile"] as { claims: unknown[] }).claims.length).toBe(2);
    const rewritten = await apiCall(handler, "PUT", `/api/targets/${targetId}/profile`, {
      version: 1,
      claims: [
        {
          id: "claim-one",
          title: "Claim one",
          steps: [],
          oracle: { kind: "text_present", text: "one" },
        },
        {
          id: "claim-two",
          title: "Claim two",
          steps: [],
          oracle: { kind: "text_present", text: "two" },
        },
      ],
    });
    expect(rewritten.status).toBe(200);
    const regressions = await apiCall(handler, "GET", `/api/targets/${targetId}/regressions`);
    expect(regressions.status).toBe(200);
    expect(regressions.body["regressions"]).toEqual([]);
    const planned = await apiCall(handler, "POST", "/api/plans", {
      targetId,
      directions: "auto",
      verification: { kind: "bootstrap", freshTargets: true },
    });
    expect(planned.status).toBe(200);
    const plan = planned.body["plan"] as { directions: Array<{ claimIds: string[] }> };
    expect(plan.directions.flatMap((direction) => direction.claimIds).sort()).toEqual([
      "claim-one",
      "claim-two",
    ]);
    const badExec = await apiCall(handler, "POST", `/api/targets/${targetId}/runtime/exec`, {
      command: [],
    });
    expect(badExec.status).toBe(400);
    const badTelemetry = await apiCall(
      handler,
      "GET",
      `/api/targets/${targetId}/runtime/telemetry?limit=0`,
    );
    expect(badTelemetry.status).toBe(400);
    const telemetry = await apiCall(
      handler,
      "GET",
      `/api/targets/${targetId}/runtime/telemetry`,
    );
    expect(telemetry.status).toBe(200);
  });

  test("routes artifact manifests and enforces optional bearer auth uniformly", async () => {
    const { handler, store } = makeApiFixture();
    const id = "s-api-12345678";
    store.create({
      id,
      instruction: "Artifact manifest test.",
      targetUrl: "http://127.0.0.1:50700/",
      maxSteps: 2,
      targetRoot: null,
      targetInstance: null,
      model: "zai/glm-4.7",
      status: "completed",
      verdict: "inconclusive",
      summary: null,
      findings: [],
      error: null,
      startedAt: 1,
      finishedAt: 2,
      durationMs: 1,
      stepCount: 0,
      artifacts: { video: null, trace: null, telemetry: null },
    });
    mkdirSync(store.artifactsDir(id), { recursive: true });
    writeFileSync(join(store.artifactsDir(id), "report.json"), "{}");
    const manifest = await apiCall(handler, "GET", `/api/sessions/${id}/artifacts`);
    expect(manifest.status).toBe(200);
    const artifacts = manifest.body["artifacts"] as Array<{ path: string; bytes: number }>;
    expect(artifacts.length).toBe(1);
    expect(artifacts[0]?.path).toBe("report.json");
    expect(artifacts[0]?.bytes).toBe(2);
    process.env["REPLAY_API_TOKEN"] = "invariant-api-token";
    try {
      const routes: readonly [string, string][] = [
        ["GET", "/api/health"],
        ["GET", "/api/targets"],
        ["POST", "/api/plans"],
        ["GET", "/api/settings"],
        ["GET", "/api/sessions"],
        ["GET", `/api/sessions/${id}/artifacts`],
        ["GET", "/api/targets/c-missing-12345678/runtime/instances"],
      ];
      for (const [method, path] of routes) {
        const body = method === "POST" ? {} : undefined;
        const denied = await apiCall(handler, method, path, body);
        expect(denied.status).toBe(401);
        const wrong = await apiCall(handler, method, path, body, {
          authorization: "Bearer wrong-token",
        });
        expect(wrong.status).toBe(401);
      }
      const allowed = await apiCall(handler, "GET", "/api/targets", undefined, {
        authorization: "Bearer invariant-api-token",
      });
      expect(allowed.status).toBe(200);
    } finally {
      delete process.env["REPLAY_API_TOKEN"];
    }
  });
});

describe("INV-BUDGET-3 agent step cap includes non-browser actions", () => {
  test("non-browser shell, source and proposal turns do not exhaust the agent loop early", () => {
    const forTwo = agentStepLimit(2);
    const forTwenty = agentStepLimit(20);
    const forMax = agentStepLimit(120);
    const forLong = agentStepLimit(360);
    const forSafety = agentStepLimit(10_000);
    expect(forTwo).toBeGreaterThan(2 + 30);
    expect(forTwenty).toBeGreaterThan(20 + 12 + 30);
    expect(forMax).toBeGreaterThanOrEqual(120 + 30);
    expect(forMax).toBeLessThanOrEqual(12_000);
    expect(forLong).toBeGreaterThanOrEqual(360 + 30);
    expect(forLong).toBeLessThanOrEqual(12_000);
    expect(forSafety).toBeLessThanOrEqual(12_000);
    for (const steps of [0, 10_001, 1.5]) {
      expect(() => agentStepLimit(steps)).toThrow();
    }
  });
});
