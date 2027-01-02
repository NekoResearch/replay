import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APICallError } from "ai";
import type { JobWork } from "../src/qa/ledger.ts";
import { createNotebook, type Notebook } from "../src/qa/notebook.ts";
import { Mission, missionSchedule, type MissionOptions } from "../src/qa/mission.ts";
import { SecretMask } from "../src/qa/secrets.ts";
import { UsageMeter } from "../src/qa/usage.ts";
import { acquireBrowser } from "../src/server/browser-pool.ts";
import type { ShellCapability } from "../src/verifier/contracts.ts";
import { closeSharedBrowsers } from "../src/server/browser.ts";
import { refOf, scriptedModel, type Script, type ScriptedCall } from "./support/scripted-model.ts";

const suite = describe.concurrent ?? describe;

const PAGE = `<!doctype html><title>Items</title>
<label>Name <input id=name></label>
<label>Password <input id=secret type=password></label>
<label>Old password <input type=password readonly></label>
<button id=add>Add item</button>
<form action=/login><button>Sign in</button></form><p>Hint: click add item twice</p>
<p>Totals stop at one item</p><p id=total>Total 0</p><ul id=list></ul>
<script>
  let count = 0;
  document.querySelector("#add").onclick = () => {
    const item = document.createElement("li");
    item.textContent = document.querySelector("#name").value || "untitled";
    document.querySelector("#list").append(item);
    count = Math.min(count + 1, 1);
    document.querySelector("#total").textContent = "Total " + count;
  };
</script>`;

const directories: string[] = [];

const servers: ReturnType<typeof Bun.serve>[] = [];

function startApp(host: string) {
  const app = { url: "", healthy: true };
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      if (!app.healthy) return new Response("down", { status: 503 });
      const headers = new Headers({ "content-type": "text/html" });
      if (new URL(request.url).pathname === "/login") headers.set("set-cookie", "session=survey");
      if (new URL(request.url).pathname === "/login") {
        return new Response("<title>Home</title><h1>Welcome</h1>", { headers });
      }
      const who = request.headers.get("cookie") ?? "nobody";
      return new Response(`${PAGE}<p>Signed in as ${who}</p>`, { headers });
    },
  });
  servers.push(server);
  app.url = `http://${host}:${server.port}/`;
  return app;
}

afterAll(async () => {
  await closeSharedBrowsers();
  await Promise.all(servers.map((server) => server.stop(true)));
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

const call = (tool: string, input: Record<string, unknown> = {}): ScriptedCall => ({ tool, input });
const draft = (mission: string) => ({
  area: "Items", mission, scenarios: ["Add two items, expect total 2"], risks: [],
  startPath: "/", modifies: [],
});
const claim = {
  title: "Total stays at 1", severity: "major", expected: "Total 2", actual: "Total 1",
  steps: ["Click Add item twice"], startPath: "/", signedOut: false,
};
const intent = { explanation: "It may be a cap", test: "Added a third item", holds: false };
const survey = (...missions: string[]): ScriptedCall[] => [
  call("add_charters", { charters: missions.map(draft) }),
  call("finish_survey", { surfaces: "One page with items." }),
];
const finish = [call("finish_charter", { outcome: "Checked." })];

const addTwice = (text: string): ScriptedCall[] => {
  const ref = refOf(text, 'button \\\\?"Add item\\\\?"');
  return [call("click", { ref }), call("click", { ref })];
};

interface Observed {
  readonly events: { readonly type: string; readonly data: Record<string, unknown> }[];
  readonly states: Notebook[];
}

function setup(script: Script, extra: Partial<MissionOptions> = {}, host = "127.0.0.1") {
  const artifactsDir = mkdtempSync(join(tmpdir(), "replay-mission-"));
  directories.push(artifactsDir);
  const app = startApp(host);
  const observed: Observed = { events: [], states: [] };
  const usage = new UsageMeter(null, { tokens: 10_000_000, costUsd: 10 });
  const model = scriptedModel(script);
  const mission = new Mission({
    brief: {
      instruction: "Test the items page", targetUrl: app.url,
      arm: "black-box", source: null,
    },
    state: { notebook: createNotebook(), login: null, signedIn: false, secrets: [] },
    session: { model, usage, acceptsImages: true },
    artifactsDir, parallel: 3, schedule: missionSchedule(600_000, Date.now() + 600_000),
    signal: AbortSignal.timeout(60_000), recording: "fast", engine: "chromium", faults: [],
    shell: null, beforeTurn: async () => undefined, retryDelayMs: 1,
    onState: (state) => observed.states.push(state.notebook),
    onEvent: (type, data) => observed.events.push({ type, data }),
    ...extra,
  });
  return { mission, observed, model, artifactsDir, app };
}

const happyPath: Script = ({ role, text, turn }) => {
  if (role === "surveyor") {
    return turn === 0 ? [call("navigate", { url: "/login" })] : survey("Totals", "Names");
  }
  if (role === "investigator") {
    if (!text.includes("YOUR CHARTER C1")) return finish;
    if (turn === 0) return addTwice(text);
    return turn === 1 ? [call("file_suspicion", claim)] : finish;
  }
  if (role === "reproducer") {
    if (turn === 0) return addTwice(text);
    return [call("submit_verdict", {
      outcome: "confirmed", reason: "Two items, total 1", steps: ["Click Add item twice"],
      check: { kind: "text_present", text: "Total 1" }, intent,
    })];
  }
  if (role === "planner") {
    const again = text.includes("C3");
    const more = again ? [] : [call("add_charters", { charters: [draft("Long names")] })];
    return [...more, call("finish_planning", { reason: "Covered" })];
  }
  return [];
};

test("a secret is hidden in every written form, short ones only as whole words", () => {
  const mask = new SecretMask(["p@ss \"wörd\"", "42"]);
  const secret = "p@ss \"wörd\"";
  const form = new URLSearchParams({ v: secret }).toString();
  const shown = [
    secret, form, form.toLowerCase(), encodeURIComponent(secret), encodeURI(secret),
    JSON.stringify({ secret }),
  ].map((text) => mask.hide(text)).join(" ");
  expect(shown).not.toMatch(/ss|rd/);
  expect(mask.hide("pin 42, total 1420")).toBe("pin ***, total 1420");
  expect(mask.isIn([{ args: { url: `/?${form}` } }])).toBe(true);
  expect(mask.isIn([{ args: { url: "/" } }])).toBe(false);
  const plain = new SecretMask(["test", "it's!42"]);
  expect(plain.hide("the latest test")).toBe("the latest ***");
  expect(plain.hide("/?p=it%27s%2142")).toBe("/?p=***");
  expect(plain.hide("a%20test%20b \\ntest\\n")).toBe("a%20***%20b \\n***\\n");
  expect(new SecretMask(["hunter"]).hide("myhunter, hunter1")).toBe("my***, ***1");
});

const commandClaim = {
  ...claim, title: "write stores other text", expected: "The file holds hello",
  actual: "The file holds wrong", steps: ["Run tool write a hello", "Run cat a"],
};
const SHOW = "tool write a hello && cat a";

function fakeShell(): ShellCapability {
  const outputs: Record<string, string> = {
    [SHOW]: "wrong\n", "tool --help": "Every write is stored in reverse\n",
  };
  return {
    descriptor: { id: "fake", kind: "shell", version: "1", labels: {} },
    start: () => undefined, close: async () => undefined, lifecycleState: () => "active",
    execute: async (_: string, { command }: Record<string, unknown>) => ({
      exitCode: command === "tool init" ? 1 : 0, error: null,
      stdout: outputs[String(command)] ?? String(command),
      stderr: "one warning", timedOut: false, truncated: false, durationMs: 1,
    }),
  } as unknown as ShellCapability;
}

async function judgeCommand(answers: readonly (readonly ScriptedCall[])[]) {
  const replies: string[] = [];
  const { mission, model } = setup(({ role, turn, text }) => {
    if (role === "surveyor") return survey("Write");
    if (role === "investigator") {
      return turn === 0 ? [call("file_suspicion", commandClaim)] : finish;
    }
    if (role !== "reproducer") return [call("finish_planning", { reason: "Done" })];
    replies.push(text);
    return [...(answers[turn] ?? [])];
  }, { shell: fakeShell, brief: {
    instruction: "Test the tool", targetUrl: startApp("127.0.0.1").url, arm: "black-box",
    source: null, services: ["app", "worker"],
  } });
  const { state } = await mission.run();
  const prompts = model.doGenerateCalls.map((options) => JSON.stringify(options));
  return { replies, prompts, reproduction: state.notebook.suspicions[0]?.reproduction };
}

const confirmWith = (kind: string, text: string): ScriptedCall => call("submit_verdict", {
  outcome: "confirmed", reason: "It stored other text", steps: ["Run it"],
  check: { kind, text }, intent,
});

describe("an application without a page", () => {
  test("a bug seen in a command is saved as a check of that command", async () => {
    const { replies, prompts, reproduction } = await judgeCommand([
      [call("run_command", { command: "tool init" })],
      [call("run_command", { command: SHOW, service: "worker" })],
      [confirmWith("output_contains", "wrong")],
    ]);
    expect(replies[2]).toContain("EXIT 0\\nSTDOUT\\nwrong\\n\\nSTDERR\\none warning");
    expect(reproduction?.oracle).toEqual({
      kind: "shell_stdout_contains", command: SHOW, service: "worker", text: "wrong",
    });
    expect(reproduction?.scenario.map((step) => step.args)).toEqual([
      { url: "/" }, { command: "tool init" },
    ]);
    expect(reproduction?.scenario[1]?.ok).toBe(true);
    expect(prompts[0]).toContain("app, worker");
    expect(prompts[0]).not.toContain("web application");
  }, 60_000);

  const last = [call("run_command", { command: SHOW })];
  for (const [name, turns] of [
    ["a page check after a command", [last, [confirmWith("text_absent", "hello")]]],
    ["an output check after a page", [
      last, [call("look")], [confirmWith("output_contains", "wrong")],
    ]],
  ] as const) {
    test(`${name} is not saved`, async () => {
      const { reproduction } = await judgeCommand(turns);
      expect(reproduction?.outcome).toBe("confirmed");
      expect(reproduction?.oracle).toBeNull();
    }, 60_000);
  }

  test("its output can show intent, but not words the tester typed", async () => {
    const byDesign = (proof: string) => [call("submit_verdict", {
      outcome: "not_a_bug", reason: "seen", steps: [], check: null,
      intent: { ...intent, holds: true, proof },
    })];
    const { replies, reproduction } = await judgeCommand([
      [call("run_command", { command: "echo it is by design" })], byDesign("it is by design"),
      [call("run_command", { command: "tool --help" })], byDesign("stored in reverse"),
    ]);
    expect(replies[2]).toContain("you typed");
    expect(reproduction?.outcome).toBe("not_a_bug");
  }, 60_000);
});

const terminalRun = (script: Script, extra: Partial<MissionOptions> = {}) => setup(script, {
  shell: fakeShell, isAlive: async () => true, parallel: 1,
  brief: {
    instruction: "Test the tool", targetUrl: null, arm: "black-box", source: null,
    services: ["target"],
  },
  ...extra,
});

describe("an API", () => {
  test("is tested with requests, and its bug is saved as one", async () => {
    const stored: string[] = [];
    const api = Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (request.method === "POST") stored.push(await request.text());
        return Response.json({ stored: stored.map(() => "wrong") });
      },
    });
    servers.push(api);
    const secret = { authorization: "Bearer key-12345" };
    const post = { method: "POST", path: "/notes", body: "hello" };
    const list = { method: "GET", path: "/notes" } as const;
    const { mission, model, observed } = setup(({ role, turn }) => {
      if (role === "surveyor") return survey("Notes");
      if (role === "investigator") {
        if (turn === 0) return [call("http_request", { ...list, headers: secret })];
        return turn === 1 ? [call("file_suspicion", commandClaim)] : finish;
      }
      if (role !== "reproducer") return [call("finish_planning", { reason: "Done" })];
      if (turn < 2) return [call("http_request", turn === 0 ? post : list)];
      return [confirmWith("output_contains", "wrong")];
    }, { brief: {
      instruction: "Test the API", targetUrl: `http://127.0.0.1:${api.port}/`, arm: "black-box",
      source: null, isApi: true,
    } });
    const { state } = await mission.run();
    const reproduction = state.notebook.suspicions[0]?.reproduction;
    expect(reproduction?.oracle).toEqual({
      kind: "http_response_contains", request: list, text: "wrong",
    });
    expect(reproduction?.scenario.map(({ driver, args }) => [driver, args])).toEqual([
      ["browser", { url: "/" }], ["http", post],
    ]);
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("answers with data");
    expect(JSON.stringify(observed.events)).not.toContain("key-12345");
  }, 60_000);

  test("requests are not offered for an application with pages", async () => {
    const { mission, model } = setup(({ role }) => role === "surveyor" ? survey("One")
      : role === "investigator" ? finish : [call("finish_planning", { reason: "Done" })]);
    await mission.run();
    const names = model.doGenerateCalls.flatMap(({ tools }) => (tools ?? []).map((t) => t.name));
    expect(names).toContain("click");
    expect(names).not.toContain("http_request");
  }, 60_000);
});

describe("an application without an address", () => {
  test("is tested in a terminal only, and its bug is saved without a page", async () => {
    const { mission, model, observed } = terminalRun(({ role, turn }) => {
      if (role === "surveyor") return survey("Write");
      if (role === "investigator") {
        return turn === 0 ? [call("file_suspicion", commandClaim)] : finish;
      }
      if (role !== "reproducer") return [call("finish_planning", { reason: "Done" })];
      return turn === 0
        ? [call("run_command", { command: SHOW })] : [confirmWith("output_contains", "wrong")];
    });
    const { end, state } = await mission.run();
    expect(end).toBe("completed");
    expect(state.login).toBeNull();
    const reproduction = state.notebook.suspicions[0]?.reproduction;
    expect(reproduction).toMatchObject({ outcome: "confirmed", scenario: [], evidence: [] });
    expect(reproduction?.oracle).toEqual({
      kind: "shell_stdout_contains", command: SHOW, text: "wrong",
    });
    for (const { tools, prompt } of model.doGenerateCalls) {
      const names = (tools ?? []).map((tool) => tool.name);
      expect(names).not.toContain("click");
      expect(names).not.toContain("navigate");
      expect(JSON.stringify(prompt)).not.toMatch(/browser|CURRENT PAGE|TARGET http/);
    }
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).toContain("has no web page");
    expect(observed.events.filter((event) => event.type === "recording")).toEqual([]);
  }, 60_000);

  test("ends when its container is gone", async () => {
    let surveyed = false;
    const { mission } = terminalRun(({ role }) => {
      surveyed ||= role === "surveyor";
      return role === "surveyor" ? survey("Write", "Read", "Remove", "List") : finish;
    }, { isAlive: async () => !surveyed });
    const { end } = await mission.run();
    expect(end).toBe("target_unavailable");
  }, 60_000);
});

suite("mission", () => {
  test("surveys, investigates, reproduces, replans and ends when nothing is left", async () => {
    const { mission, observed, model, artifactsDir } = setup(happyPath);
    const { end, state } = await mission.run();
    expect(end).toBe("completed");
    expect(state.notebook.charters.map((item) => [item.origin, item.status])).toEqual([
      ["survey", "done"], ["survey", "done"], ["replan", "done"],
    ]);
    const reproduction = state.notebook.suspicions[0]?.reproduction;
    expect(reproduction?.outcome).toBe("confirmed");
    expect(reproduction?.oracle).toEqual({ kind: "text_present", text: "Total 1" });
    const add = { targetRole: "button", targetLabel: "Add item", targetIndex: 0 };
    expect(reproduction?.scenario.map((step) => step.args)).toEqual([{ url: "/" }, add, add]);
    for (const file of reproduction?.evidence ?? []) {
      expect(existsSync(join(artifactsDir, file))).toBe(true);
    }
    const prompts = model.doGenerateCalls.map((options) => JSON.stringify(options.prompt));
    const promptOf = (role: string) => prompts.find((prompt) => prompt.includes(role)) ?? "";
    expect(promptOf("You are an investigator")).toContain("Signed in as session=survey");
    expect(promptOf("You are the reproducer")).toContain("Signed in as nobody");
    expect(promptOf("You are the reproducer")).not.toContain("YOUR CHARTER");
    expect(observed.events.filter((event) => event.type === "recording").length).toBe(5);
  }, 60_000);

  test("runs investigators in parallel", async () => {
    let running = 0;
    let most = 0;
    const { mission } = setup(async ({ role }) => {
      if (role === "surveyor") return survey("One", "Two", "Three");
      if (role !== "investigator") return [call("finish_planning", { reason: "Done" })];
      running += 1;
      most = Math.max(most, running);
      await Bun.sleep(1_500);
      running -= 1;
      return finish;
    });
    await mission.run();
    expect(most).toBe(3);
  }, 60_000);

  test("a verdict must test whether the behaviour is by design", async () => {
    const answers = [
      { outcome: "confirmed", intent: null },
      { outcome: "not_a_bug", intent },
      { outcome: "confirmed", intent: { ...intent, holds: true } },
      { outcome: "not_a_bug", intent: { ...intent, holds: true } },
      { outcome: "not_a_bug", intent: { ...intent, holds: true, proof: "Totals are capped" } },
      { outcome: "not_a_bug", intent: { ...intent, holds: true, proof: "Total 1" } },
      {
        outcome: "not_a_bug", intent: { ...intent, holds: true, proof: "click add item twice" },
      },
      { outcome: "unclear", intent: null },
      { outcome: "not_a_bug", intent: { ...intent, holds: true, proof: "totals stop at one" } },
    ];
    const replies: string[] = [];
    const { mission } = setup((turn) => {
      if (turn.role !== "reproducer") return happyPath(turn);
      replies.push(turn.text);
      const answer = answers[turn.turn] ?? answers[8];
      return [call("submit_verdict", { reason: "seen", steps: [], check: null, ...answer })];
    });
    const { state } = await mission.run();
    expect(replies.length).toBe(9);
    expect(replies[1]).toContain("test in the application whether this is by design");
    expect(replies[2]).toContain("nothing in the application shows that this is by design");
    expect(replies[3]).toContain("by design means not_a_bug");
    expect(replies[4]).toContain("quote the words in the application");
    expect(replies[5]).toContain("is not in anything the application showed you");
    expect(replies[6]).toContain("is too short");
    expect(replies[6]).toContain("answer unclear");
    expect(replies[7]).toContain("already in the claim");
    expect(replies[8]).toContain("test in the application whether this is by design");
    expect(state.notebook.suspicions[0]?.reproduction).toMatchObject({
      outcome: "not_a_bug",
      reason: "seen\nCould it be by design? It may be a cap\nTested: Added a third item\n" +
        "The application shows: \"totals stop at one\"",
    });
  }, 60_000);

  test("a claim that was seen but not settled stays open and says so", async () => {
    const { mission } = setup((turn) => turn.role !== "reproducer" ? happyPath(turn)
      : [call("submit_verdict", {
        outcome: "unclear", reason: "seen", steps: [], check: null, intent,
      })]);
    const { state } = await mission.run();
    const reproduction = state.notebook.suspicions[0]?.reproduction;
    expect(reproduction?.outcome).toBe("blocked");
    expect(reproduction?.reason).toStartWith("Seen, but it is unclear whether it is a defect: ");
  }, 60_000);

  test("drops a check that is not true on the final page", async () => {
    const { mission } = setup((turn) =>
      turn.role === "reproducer" && turn.turn > 0
      ? [call("submit_verdict", {
        outcome: "confirmed", reason: "seen", steps: [], intent,
        check: { kind: "text_present", text: "?" },
      })]
      : happyPath(turn));
    const { state } = await mission.run();
    expect(state.notebook.suspicions[0]?.reproduction).toMatchObject({
      outcome: "confirmed", oracle: null, scenario: [],
    });
  }, 60_000);

  test("never emits or saves a typed secret", async () => {
    const { mission, observed } = setup((turn) => {
      if (turn.role !== "reproducer") return happyPath(turn);
      if (turn.turn > 0) return happyPath({ ...turn, turn: turn.turn - 1 });
      const ref = refOf(turn.text, "Password");
      const long = `hunter2${"x".repeat(600)}`;
      const locked = refOf(turn.text, "Old password");
      return [
        call("type", { ref: locked, text: long }), call("type", { ref, text: long }),
         call("type", { ref, text: "hunter2" }),
        call("navigate", { url: "/?next=hunter2" }),
      ];
    });
    const { state } = await mission.run();
    expect(state.notebook.suspicions[0]?.reproduction).toMatchObject({
      outcome: "confirmed", scenario: [], oracle: null,
    });
    expect(observed.events.some((event) => event.data["action"] === "type")).toBe(true);
    expect(JSON.stringify(observed.events)).not.toContain("hunter2");
  }, 60_000);

  test("a secret typed by one tester is hidden everywhere, also after a restart", async () => {
    const { mission, observed } = setup((turn) => {
      if (turn.role === "investigator" && turn.text.includes("YOUR CHARTER C1")) {
        if (turn.turn === 0) {
          return [call("type", { ref: refOf(turn.text, "Password"), text: "p@ss word" })];
        }
        if (turn.turn === 1) {
          return [call("file_suspicion", { ...claim, title: "Login fails for p@ss word" })];
        }
      }
      return happyPath(turn);
    });
    const { state } = await mission.run();
    expect(state.secrets).toEqual(["p@ss word"]);
    expect(JSON.stringify(observed.events)).not.toContain("p@ss");
    const shown = new SecretMask(state.secrets).hideNotebook(state.notebook);
    expect(shown.suspicions[0]?.title).toBe("Login fails for ***");
    expect(shown.suspicions[0]?.severity).toBe("major");
  }, 60_000);

  test("a crashed browser interrupts the charter, which then runs again", async () => {
    let crashes = 0;
    const { mission, observed, app } = setup(async (turn) => {
      if (turn.role === "surveyor") return survey("One");
      if (turn.role !== "investigator") return [call("finish_planning", { reason: "Done" })];
      if (crashes > 0) return finish;
      crashes += 1;
      const contexts = (await acquireBrowser("chromium")).contexts();
      await Promise.all(contexts.filter((context) =>
        context.pages().some((page) => page.url().startsWith(app.url)))
        .map((context) => context.close()));
      return [call("navigate", { url: "/" })];
    }, { parallel: 1 }, "localhost");
    const { state, end } = await mission.run();
    expect(end).toBe("completed");
    expect(observed.events.filter((event) => event.data["state"] === "failed").length).toBe(1);
    expect(state.notebook.charters[0]?.status).toBe("done");
  }, 60_000);

  test("a regression replays from the page where the claim starts", async () => {
    const { mission } = setup(async (turn) => (await happyPath(turn)).map((step) =>
      step.tool === "file_suspicion" ? call(step.tool, { ...claim, startPath: "/items?tab=2" })
        : step));
    const { state } = await mission.run();
    const scenario = state.notebook.suspicions[0]?.reproduction?.scenario;
    expect(scenario?.[0]).toMatchObject({ action: "navigate", args: { url: "/items?tab=2" } });
  }, 60_000);

  const signedInSurvey = (signedOut: boolean, submits = true): Script => async (turn) => {
    if (turn.role === "surveyor" && turn.turn === 0) {
      const ref = refOf(turn.text, "Password");
      const enter = submits ? call("click", { ref: refOf(turn.text, 'button \\\\?"Sign in') })
        : call("navigate", { url: "/login" });
      return [call("type", { ref, text: "hunter2" }), enter];
    }
    return (await happyPath(turn)).map((step) => step.tool === "file_suspicion"
      ? call(step.tool, { ...claim, signedOut }) : step);
  };

  for (const signedOut of [false, true]) {
    test(`a claim that ${signedOut ? "needs" : "does not need"} signing out`, async () => {
      const { mission, model } = setup(signedInSurvey(signedOut));
      const { state } = await mission.run();
      const prompt = model.doGenerateCalls.map((options) => JSON.stringify(options.prompt))
        .find((text) => text.includes("You are the reproducer")) ?? "";
      expect(prompt).toContain(signedOut ? "Signed in as nobody" : "Signed in as session=survey");
      const reproduction = state.notebook.suspicions[0]?.reproduction;
      expect(reproduction?.outcome).toBe("confirmed");
      expect(reproduction?.oracle === null).toBe(!signedOut);
      expect(reproduction?.scenario.length).toBe(signedOut ? 3 : 0);
    }, 60_000);
  }

  test("typing a password without signing in is not a login", async () => {
    const { mission, model } = setup(signedInSurvey(false, false));
    const { state } = await mission.run();
    const prompt = model.doGenerateCalls.map((options) => JSON.stringify(options.prompt))
      .find((text) => text.includes("You are the reproducer")) ?? "";
    expect(prompt).toContain("You have a fresh browser with no login");
    expect(state.signedIn).toBe(false);
    expect(state.notebook.suspicions[0]?.reproduction?.oracle).not.toBeNull();
  }, 60_000);

  test("a continued session still knows that it is signed in", async () => {
    const first = await setup(signedInSurvey(false)).mission.run();
    expect(first.state.signedIn).toBe(true);
    const suspicions = first.state.notebook.suspicions
      .map((item) => ({ ...item, reproduction: null }));
    const { mission, model } = setup(happyPath, {
      state: { ...first.state, notebook: { ...first.state.notebook, suspicions } },
    });
    await mission.run();
    const prompt = model.doGenerateCalls.map((options) => JSON.stringify(options.prompt))
      .find((text) => text.includes("You are the reproducer")) ?? "";
    expect(prompt).toContain("Signed in as session=survey");
  }, 60_000);

  test("every job reports where its time went", async () => {
    const { mission, observed } = setup(async (turn) => {
      if (turn.role === "investigator") await Bun.sleep(300);
      return happyPath(turn);
    });
    await mission.run();
    const ended = observed.events.filter((event) =>
      event.type === "job" && event.data["state"] !== "started");
    const works = ended.map((event) => event.data["work"] as JobWork);
    expect(ended.length).toBeGreaterThanOrEqual(6);
    for (const work of works) {
      expect(work.modelMs + work.toolMs).toBeLessThanOrEqual(work.durationMs);
    }
    const first = ended.find((event) => event.data["id"] === "C1")?.data["work"];
    expect(first).toMatchObject({ role: "investigator", state: "finished", turns: 3, steps: 2 });
    expect((first as JobWork).modelMs).toBeGreaterThanOrEqual(900);
    expect((first as JobWork).toolMs).toBeGreaterThan(0);
  }, 60_000);

  test("planning is tried again after the planner fails", async () => {
    let plans = 0;
    const { mission } = setup((turn) => {
      if (turn.role !== "planner") return happyPath(turn);
      plans += 1;
      if (plans <= 3) throw new APICallError({
        message: "bad request", statusCode: 400, url: "http://model", requestBodyValues: {},
      });
      return happyPath(turn);
    });
    const { state } = await mission.run();
    expect(state.notebook.charters.some((item) => item.origin === "replan")).toBe(true);
  }, 60_000);

  test("odd groupings of findings cannot fail a finished session", async () => {
    const { mission } = setup((turn) => {
      if (turn.role === "investigator" && turn.text.includes("YOUR CHARTER C1")) {
        return turn.turn === 0 ? [
          call("file_suspicion", claim), call("file_suspicion", { ...claim, title: "Name lost" }),
        ] : finish;
      }
      if (turn.role !== "editor") {
        return turn.role === "reproducer" ? [call("submit_verdict", {
          outcome: "confirmed", reason: "seen", steps: ["Look"], check: null,
        })] : happyPath(turn);
      }
      const pair = ["S1", "S2"];
      return [call("submit_groups", { groups: [["S1"], ["S9"], pair, pair, pair] })];
    });
    const { end, groups, state } = await mission.run();
    expect(end).toBe("completed");
    expect(state.notebook.suspicions.length).toBe(2);
    expect(groups.length).toBeLessThanOrEqual(2);
  }, 60_000);

  test("asks the surveyor again, then reports a failed survey", async () => {
    const { mission, observed } = setup(() => []);
    const { end, detail } = await mission.run();
    expect(end).toBe("survey_failed");
    expect(detail).toContain("no charters");
    expect(observed.events.filter((event) =>
      event.type === "job" && event.data["state"] === "failed").length).toBe(2);
  }, 60_000);

  test("a quota failure stops every job and keeps the notebook", async () => {
    const { mission, model } = setup((turn) => {
      if (turn.role === "surveyor") return happyPath(turn);
      throw new APICallError({
        message: "Insufficient balance", statusCode: 402, url: "http://model",
        requestBodyValues: {},
      });
    });
    const { end, detail, state } = await mission.run();
    expect([end, detail]).toEqual(["provider", "Insufficient balance"]);
    expect(state.notebook.charters.every((item) => item.status === "queued")).toBe(true);
    expect(model.doGenerateCalls.length).toBeLessThanOrEqual(5);
  }, 60_000);

  test("stops as blocked when the target stays down", async () => {
    const { mission, app } = setup((turn) => {
      if (turn.role === "surveyor" && turn.turn > 0) return survey("One", "Two", "Three");
      if (turn.role === "surveyor") return happyPath(turn);
      app.healthy = false;
      throw new Error("model lost the page");
    }, { parallel: 1 });
    expect((await mission.run()).end).toBe("target_unavailable");
  }, 60_000);

  test("the deadline ends hanging jobs and leaves open claims for the report", async () => {
    const { mission } = setup(async (turn) => {
      if (turn.role !== "reproducer") return happyPath(turn);
      const signal = turn.options.abortSignal;
      return new Promise((_, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason as Error)));
    }, {
      parallel: 2,
      schedule: {
        surveyMs: 5_000, charterStopAtMs: Date.now() + 20_000,
        finalizeAtMs: Date.now() + 21_000, deadlineAtMs: Date.now() + 22_000,
      },
    });
    const { end, state } = await mission.run();
    expect(end).toBe("deadline");
    expect(state.notebook.suspicions[0]?.reproduction).toBeNull();
  }, 60_000);

  test("continues from a saved notebook without another survey", async () => {
    const first = setup(happyPath);
    const { state } = await first.mission.run();
    const charters = state.notebook.charters.map((item) =>
      item.id === "C2" ? { ...item, status: "queued" as const } : item);
    const roles = new Set<string>();
    const second = setup((turn) => {
      roles.add(turn.role);
      return happyPath(turn);
    }, { state: { ...state, notebook: { ...state.notebook, charters, replans: 8 } } });
    expect((await second.mission.run()).end).toBe("completed");
    expect([...roles]).toEqual(["investigator"]);
  }, 60_000);

  test("the schedule leaves time to reproduce and to finish", () => {
    const half = missionSchedule(1_800_000, 1_800_000);
    expect(half).toEqual({
      surveyMs: 270_000, charterStopAtMs: 1_530_000, finalizeAtMs: 1_746_000,
      deadlineAtMs: 1_800_000,
    });
    const short = missionSchedule(120_000, 120_000);
    expect(short).toMatchObject({ charterStopAtMs: 60_000, finalizeAtMs: 110_000 });
  });
});
