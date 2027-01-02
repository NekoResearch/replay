import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APICallError } from "ai";
import { closeSharedBrowsers } from "../src/server/browser.ts";
import { SessionManager, SessionInputError } from "../src/server/manager.ts";
import type { ModelCatalog } from "../src/server/providers.ts";
import { runSession } from "../src/server/session-run.ts";
import { SessionStore } from "../src/server/store.ts";
import { TargetStore } from "../src/server/targets.ts";
import type { SessionRecord, StartSessionRequest } from "../src/server/types.ts";
import {
  createRegressionScenario, loadRegressions, saveRegressions,
} from "../src/verifier/regressions.ts";
import { scriptedModel, type Script, type ScriptedCall } from "./support/scripted-model.ts";
import { PauseGate } from "../src/verifier/human-control.ts";
import { OracleError, parseOracle } from "../src/verifier/oracle.ts";
import { sessionRecord } from "./support/session-record.ts";

const suite = describe.concurrent ?? describe;

const root = mkdtempSync(join(tmpdir(), "replay-manager-"));
let app: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  app = Bun.serve({
    port: 0,
    fetch: () => new Response("<title>App</title><h1>Total 1</h1>", {
      headers: { "content-type": "text/html" },
    }),
  });
});

afterAll(async () => {
  await closeSharedBrowsers();
  await app.stop(true);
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

const call = (tool: string, input: Record<string, unknown>): ScriptedCall => ({ tool, input });

const findOneDefect: Script = ({ role }) => {
  if (role === "surveyor") {
    return [
      call("add_charters", { charters: [{
        area: "Home", mission: "Check the total", scenarios: ["Read the total"], risks: [],
        startPath: "/", modifies: [],
      }] }),
      call("finish_survey", { surfaces: "Home" }),
    ];
  }
  if (role === "investigator") {
    return [
      call("file_suspicion", {
        title: "Total is wrong", severity: "major", expected: "2", actual: "1",
        steps: ["Open the home page"], startPath: "/", signedOut: false,
      }),
      call("finish_charter", { outcome: "Total is wrong." }),
    ];
  }
  if (role === "reproducer") {
    return [
      call("navigate", { url: "/" }),
      call("submit_verdict", {
        outcome: "confirmed", reason: "It says 1", steps: ["Open the home page"],
        check: { kind: "text_present", text: "Total 1" },
        intent: { explanation: "It may be a cap", test: "Reloaded the page", holds: false },
      }),
    ];
  }
  return [call("finish_planning", { reason: "Done" })];
};

function setup(name: string, script: Script = findOneDefect) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const store = new SessionStore(join(dir, "sessions"));
  const targets = new TargetStore(join(dir, "targets.json"));
  const manager = new SessionManager(store, {
    targets, catalog: fakeCatalog(), createModel: () => scriptedModel(script),
  });
  const start = (request: Partial<StartSessionRequest> = {}) => manager.start({
    instruction: "Test the app", targetUrl: `http://127.0.0.1:${app.port}/`, recording: "fast",
    ...request,
  });
  return { manager, store, targets, start };
}

async function finished(store: SessionStore, id: string): Promise<SessionRecord> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const record = store.read(id);
    if (record !== null && record.finishedAt !== null) return record;
    await Bun.sleep(100);
  }
  throw new Error(`session ${id} did not finish`);
}

suite("session lifecycle", () => {
  test("runs a session to a report, a regression and a done event", async () => {
    const { manager, store, start } = setup("happy");
    const repo = featureRepo("happy-repo");
    const { sessions, groupId } = await start({ targetRoot: repo });
    const record = await finished(store, sessions[0]?.id ?? "");
    expect(groupId).toBeNull();
    expect(record).toMatchObject({
      status: "completed", verdict: "failed", completionReason: "completed", error: null,
      summary: "1 of 1 charter finished, 1 confirmed defect, 0 unverified, 0 dismissed.",
    });
    expect(record.candidateReport?.submitted[0]).toMatchObject({
      status: "confirmed", title: "Total is wrong", steps: "Open the home page",
    });
    expect(record.stepCount).toBe(1);
    expect(record.usage.steps).toBeGreaterThanOrEqual(4);
    expect(manager.notebook(record.id)?.suspicions.length).toBe(1);
    expect(loadRegressions(repo).map((item) => item.title)).toEqual(["Total is wrong"]);
    const report = readFileSync(store.artifactPath(record.id, "report.json"), "utf8");
    expect(JSON.parse(report)).toMatchObject({ confirmed: [{ title: "Total is wrong" }] });
    const jobs = (record.jobs ?? []).map((job) => `${job.id} ${job.role} ${job.state}`);
    expect([...new Set(jobs)].toSorted()).toEqual([
      "C1 investigator finished", "S1 reproducer finished", "plan planner finished",
      "survey surveyor finished",
    ]);
    expect(record.charters).toEqual([
      { id: "C1", area: "Home", origin: "survey", status: "done" },
    ]);
    for (const recording of record.artifacts.recordings) expect(recording.video).toBeNull();
    const types = store.readEvents(record.id).map((event) => event.type);
    expect(types.at(-1)).toBe("session.done");
    expect(types).toContain("step");
  }, 60_000);

  test("stop keeps what was found and marks the session stopped", async () => {
    const { manager, store, start } = setup("stop", (turn) => {
      if (turn.role !== "reproducer") return findOneDefect(turn);
      const signal = turn.options.abortSignal;
      return new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason as Error)));
    });
    const id = (await start()).sessions[0]?.id ?? "";
    for (let wait = 0; wait < 100 && !manager.notebook(id)?.suspicions.length; wait += 1) {
      await Bun.sleep(100);
    }
    expect(manager.stop(id)).toBe(true);
    const record = await finished(store, id);
    expect(record).toMatchObject({ status: "stopped", error: "Stopped by user" });
    expect(record.unverifiedFindings.map((item) => item.title)).toEqual(["Total is wrong"]);
  }, 60_000);

  test("pause holds the next turn until resume", async () => {
    let turns = 0;
    const { manager, store, start } = setup("pause", (turn) => {
      turns += 1;
      return findOneDefect(turn);
    });
    const id = (await start()).sessions[0]?.id ?? "";
    expect(manager.pause(id)).toBe(true);
    await Bun.sleep(2_000);
    expect(turns).toBe(0);
    expect(manager.resume(id)).toBe(false);
    expect((await finished(store, id)).status).toBe("completed");
  }, 60_000);

  test("a restart resumes new sessions and closes ones it cannot read", async () => {
    const { manager, store } = setup("recover");
    const id = "s-test-aaaaaaaa";
    store.create(sessionRecord({
      id, status: "running", startedAt: Date.now(), model: "opencode/deepseek-v4.1-flash",
      targetUrl: `http://127.0.0.1:${app.port}/`,
    }));
    const old = "s-test-bbbbbbbb";
    store.create({ ...sessionRecord({ id: old, status: "running" }), artifacts: {} as never });
    expect(manager.recover()).toBe(1);
    expect(store.read(old)?.status).toBe("failed");
    expect((await finished(store, id)).verdict).toBe("failed");
  }, 60_000);

  test("stop also ends a session that is paused in the middle of a job", async () => {
    let pause = (): void => undefined;
    const { manager, store, start } = setup("paused-stop", (turn) => {
      if (turn.role === "investigator") pause();
      return findOneDefect(turn);
    });
    const id = (await start()).sessions[0]?.id ?? "";
    pause = () => void manager.pause(id);
    for (let wait = 0; wait < 100 && !manager.notebook(id)?.suspicions.length; wait += 1) {
      await Bun.sleep(100);
    }
    expect(manager.stop(id)).toBe(true);
    expect((await finished(store, id)).status).toBe("stopped");
  }, 60_000);

  test("an unreachable app fails with the reason", async () => {
    const { store, start } = setup("unreachable");
    const { sessions } = await start({ targetUrl: "http://127.0.0.1:9/" });
    const record = await finished(store, sessions[0]?.id ?? "");
    expect(record).toMatchObject({ status: "failed", failureKind: "survey_failed" });
    expect(record.error).toContain("ERR_");
  }, 60_000);
});

function commitVerification(shellEnabled: boolean | null): SessionRecord["verification"] {
  return {
    kind: "commit", requestedRevision: null, revision: "HEAD", base: null,
    freshTargets: false, resetPolicy: "fresh", mode: null, discoveryArms: ["black-box"],
    driverConfig: {
      browser: { driver: "playwright", engine: "chromium" },
      shell: { driver: "target-exec", enabled: shellEnabled }, faults: { plan: null },
    },
  };
}

describe("an application without a web address", () => {
  test("says so when the terminal was turned off", async () => {
    const repo = featureRepo("terminal-off");
    const file = join(repo, ".replay", "target.json");
    const { entryPort: _, health: __, ...manifest } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify(manifest));
    const store = new SessionStore(join(root, "terminal-off-store"));
    const record = sessionRecord({
      id: "s-test-terminal2", targetUrl: "", targetRoot: repo,
      verification: commitVerification(false),
    });
    store.create(record);
    const result = await runSession(record, {
      store, provisioner: {} as never, signal: new AbortController().signal,
      gate: new PauseGate(), emit: () => undefined, createModel: () => scriptedModel(() => []),
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("only be tested in a terminal");
  }, 30_000);
});

describe("a failed exploration", () => {
  async function run(id: string, change: Partial<SessionRecord>, script: Script) {
    const targetRoot = join(root, id);
    saveRegressions(targetRoot, [createRegressionScenario({
      title: "Old bug", severity: "minor", expected: "e", actual: "a", steps: [],
      oracle: { kind: "text_present", text: "x" }, sourceSessionId: id, lastRevision: null,
    })]);
    const store = new SessionStore(join(root, `${id}-store`));
    const record = sessionRecord({
      id, targetUrl: `http://127.0.0.1:${app.port}/`, targetRoot, runsChecks: true,
      verification: commitVerification(null),
      ...change,
    });
    store.create(record);
    let aborted = false;
    let shellEnabled: boolean | undefined;
    const result = await runSession(record, {
      store, provisioner: {} as never, signal: new AbortController().signal,
      gate: new PauseGate(), emit: () => undefined, createModel: () => scriptedModel(script),
      check: (options) => new Promise((_, reject) => {
        shellEnabled = options.shellEnabled;
        options.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("stopped"));
        });
      }),
    });
    return { result, aborted, shellEnabled };
  }

  test("a quota failure also stops the checks", async () => {
    const { result, aborted } = await run("s-test-quota111", {}, () => {
      throw new APICallError({
        message: "Insufficient balance", statusCode: 402, url: "http://m", requestBodyValues: {},
      });
    });
    expect(aborted).toBe(true);
    expect(result).toMatchObject({ status: "failed", error: "Insufficient balance" });
  }, 30_000);

  test("turning the shell off also turns it off for the checks", async () => {
    const look: Script = () => [call("look", {})];
    const change = { maxTokens: 1_000, verification: commitVerification(false) };
    const off = await run("s-test-shelloff", change, look);
    const unset = await run("s-test-shellany", { maxTokens: 1_000 }, look);
    expect([off.shellEnabled, unset.shellEnabled]).toEqual([false, true]);
  }, 30_000);

  test("a budget spent before the first charter is a failure", async () => {
    const { result } = await run("s-test-budget11", { maxTokens: 1_000 }, () => [call("look", {})]);
    expect(result).toMatchObject({ status: "failed", completionReason: "token_budget" });
  }, 30_000);
});

describe("saved regressions", () => {
  test("one oversized entry does not push out the others", () => {
    const dir = join(root, "oversized");
    const entry = (title: string, text: string) => createRegressionScenario({
      title, severity: "minor", expected: "e", actual: "a",
      steps: Array.from({ length: 120 }, () => ({
        driver: "browser" as const, action: "type" as const, evidence: [],
        args: { targetRole: "textbox", targetLabel: "Name", text },
      })),
      oracle: { kind: "text_present", text: title },
      sourceSessionId: "s-test-12345678", lastRevision: null,
    });
    saveRegressions(dir, [entry("One", "a"), entry("Two", "b"), entry("Huge", "c".repeat(9_900))]);
    expect(loadRegressions(dir).map((item) => item.title)).toEqual(["One", "Two"]);
  });

  test("a full store drops the oldest entries and keeps the newest", () => {
    const dir = join(root, "full-store");
    const scenarios = Array.from({ length: 200 }, (_, index) => createRegressionScenario({
      title: `Bug ${index}`, severity: "minor", expected: "e".repeat(450), actual: "a",
      steps: Array.from({ length: 20 }, () => ({
        driver: "browser" as const, action: "click" as const, evidence: [],
        args: { targetRole: "button", targetLabel: `${index} ${"x".repeat(380)}` },
      })),
      oracle: { kind: "text_present", text: `Bug ${index}` },
      sourceSessionId: "s-test-12345678", lastRevision: null,
    }));
    saveRegressions(dir, scenarios);
    const titles = loadRegressions(dir).map((item) => item.title);
    expect(titles.length).toBeGreaterThan(20);
    expect(titles.length).toBeLessThan(200);
    expect(titles.at(-1)).toBe("Bug 199");
  });

  test("an oversized check is refused as bad input", () => {
    const headers = "\u0001".repeat(500);
    expect(() => parseOracle({ kind: "text_present", text: headers })).toThrow(OracleError);
  });
});

describe("arms", () => {
  test("only the white-box session receives source and tools", async () => {
    const prompts = new Map<string, string>();
    const { store, start } = setup("arms", (turn) => {
      const isWhite = turn.options.tools?.some((tool) => tool.name === "search_source") === true;
      if (turn.role === "surveyor") prompts.set(isWhite ? "white" : "black", turn.text);
      return findOneDefect(turn);
    });
    const { sessions, groupId } = await start({
      targetRoot: featureRepo("arms-repo"),
      verification: { discoveryArms: ["white-box", "black-box"] },
    });
    expect(groupId).toStartWith("g-");
    expect(sessions.map((item) => item.arm)).toEqual(["black-box", "white-box"]);
    expect(sessions.map((item) => item.source?.changedFiles ?? null)).toEqual([null, ["app.py"]]);
    await Promise.all(sessions.map((item) => finished(store, item.id)));
    expect(prompts.get("white")).toContain("return False");
    expect(prompts.get("black")).not.toContain("app.py");
  }, 60_000);

  test("explicit white-box without a repository is rejected", async () => {
    const { start } = setup("arms-missing");
    await expect(start({ verification: { discoveryArms: ["white-box"] } }))
      .rejects.toBeInstanceOf(SessionInputError);
  });
});

describe("request validation", () => {
  test("names the field that is wrong", async () => {
    const { start } = setup("invalid");
    const cases: [Record<string, unknown>, string][] = [
      [{ instruction: " " }, "instruction"],
      [{ targetUrl: "file:///etc/passwd" }, "targetUrl"],
      [{ timeBudgetMs: 1 }, "timeBudgetMs"],
      [{ parallel: 99 }, "parallel"],
      [{ model: "nope" }, "model"],
      [{ verification: { kind: "commit", freshTargets: false } }, "freshTargets"],
      [{ verification: { base: "--upload-pack=x" } }, "verification.base"],
      [{ verification: { surprise: 1 } }, "surprise"],
    ];
    for (const [change, field] of cases) {
      await expect(start(change as never)).rejects.toThrow(field);
    }
    expect(existsSync(join(root, "invalid", "sessions"))).toBe(false);
  });

  test("tolerates the retired directions option", async () => {
    const { store, start } = setup("directions");
    const { sessions } = await start({ directions: 1 } as never);
    expect((await finished(store, sessions[0]?.id ?? "")).status).toBe("completed");
  }, 60_000);
});
