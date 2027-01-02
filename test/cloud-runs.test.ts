import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carriedNotesSchema, carryNotebook } from "../src/qa/carry.ts";
import type { Charter, Notebook, ReproductionOutcome } from "../src/qa/notebook.ts";
import { reproduceClaim } from "../src/qa/reproduce.ts";
import { closeSharedBrowsers } from "../src/server/browser.ts";
import { SessionManager } from "../src/server/manager.ts";
import type { ModelCatalog } from "../src/server/providers.ts";
import { SessionStore } from "../src/server/store.ts";
import { TargetStore } from "../src/server/targets.ts";
import type { SessionRecord } from "../src/server/types.ts";
import { scriptedModel, type Script, type ScriptedCall } from "./support/scripted-model.ts";

const root = mkdtempSync(join(tmpdir(), "replay-cloud-runs-"));
const MODEL = "opencode/deepseek-v4.1-flash";
let app: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  app = Bun.serve({ port: 0, fetch: () => new Response("<title>App</title><h1>Total 1</h1>", {
    headers: { "content-type": "text/html" },
  }) });
});

afterAll(async () => {
  await closeSharedBrowsers();
  await app.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const call = (tool: string, input: Record<string, unknown>): ScriptedCall => ({ tool, input });
const claim = {
  title: "Total is wrong", severity: "major" as const, expected: "2", actual: "1",
  steps: ["Open the home page"], startPath: "/",
};
const charter = (id: string, area: string, status: Charter["status"] = "done"): Charter => ({
  id, area, mission: `Check ${area}`, scenarios: ["Look"], risks: [], startPath: "/", modifies: [],
  origin: "survey", status, attempts: 1, outcome: status === "done" ? "Fine." : null,
});
const suspicion = (id: string, title: string, outcome: ReproductionOutcome | null) => ({
  ...claim, title, id, charterId: "C1", evidence: ["jobs/S1/1.jpg"],
  reproduction: outcome === null ? null
    : { outcome, reason: "seen", steps: ["x"], evidence: ["a.jpg"], scenario: [], oracle: null },
});
const notes = (notebook: Partial<Notebook>, changedFiles: string[]) => carriedNotesSchema.parse({
  notebook: { version: 1, surfaces: "All", charters: [], suspicions: [], replans: 3, ...notebook },
  changedFiles,
});

describe("notes from an earlier run", () => {
  const charters = [
    charter("C1", "Invoices list"), charter("C2", "Settings"), charter("C3", "Users", "queued"),
  ];

  test("a charter is done again only when its area changed or it never finished", () => {
    const carried = carryNotebook(notes({ charters }, ["src/invoices/total.ts"]));
    expect(carried.charters.map((item) => item.status)).toEqual(["queued", "done", "queued"]);
    expect(carried.surfaces).toBeNull();
    const unchanged = carryNotebook(notes({ charters }, []));
    expect(unchanged.charters.map((item) => item.status)).toEqual(["done", "done", "queued"]);
  });

  test("a change that fits no area reopens everything", () => {
    const carried = carryNotebook(notes({ charters }, ["src/invoices/a.ts", "package.json"]));
    expect(carried.charters.every((item) => item.status === "queued")).toBe(true);
  });

  test("found and suspected bugs are tried again and dismissed ones stay dismissed", () => {
    const suspicions = [
      suspicion("S1", "a", "confirmed"), suspicion("S2", "b", "not_a_bug"),
      suspicion("S3", "c", null), suspicion("S4", "d", "blocked"),
    ];
    const carried = carryNotebook(notes({ charters, suspicions }, []));
    expect(carried.suspicions.map((item) => item.reproduction?.outcome ?? null))
      .toEqual([null, "not_a_bug", null, null]);
    expect(carried.suspicions.every((item) => item.evidence.length === 0)).toBe(true);
  });

  test("notes stay bounded however often they are handed on", () => {
    const many = Array.from({ length: 64 }, (_, index) => charter(`C${index + 1}`, `Area${index}`));
    const carried = carryNotebook(notes({ charters: many }, []));
    expect(carried.charters).toHaveLength(32);
    expect(carried.charters.map((item) => item.id).slice(0, 2)).toEqual(["C1", "C2"]);
  });

  test("notes with the wrong shape are refused", () => {
    const broken = { notebook: { version: 2, charters: [], suspicions: [] }, changedFiles: [] };
    expect(carriedNotesSchema.safeParse(broken).success).toBe(false);
  });
});

const catalog = { snapshot: async () => ({
  models: [{ id: MODEL, providerId: "opencode", providerName: "O", modelId: "m", name: "M" }],
  providers: [{ id: "opencode", name: "O", configured: true, keySource: "settings",
    defaultModel: MODEL, modelCount: 1 }],
  defaultModel: MODEL, error: null,
}) } as unknown as ModelCatalog;

const explorer: Script = ({ role }) => {
  if (role === "surveyor") return [
    call("add_charters", { charters: [{ area: "Home", mission: "Check", scenarios: ["Read"],
      risks: [], startPath: "/", modifies: [] }] }),
    call("finish_survey", { surfaces: "Home" }),
  ];
  if (role === "investigator") return [
    call("file_suspicion", { ...claim, signedOut: false }),
    call("finish_charter", { outcome: "Done." }),
  ];
  if (role === "editor") return [call("submit_groups", { groups: [["S1", "S2"]] })];
  return [call("finish_planning", { reason: "Done" })];
};

const verdict: Script = () => [call("submit_verdict", {
  outcome: "confirmed", reason: "It says 1", steps: ["Open the home page"], check: null,
  intent: { explanation: "It may be a cap", test: "Reloaded", holds: false },
})];

describe("bugs confirmed on another machine", () => {
  test("a session files them, keeps them open and starts with the earlier ones", async () => {
    const roles: string[] = [];
    const store = new SessionStore(join(root, "sessions"));
    const manager = new SessionManager(store, {
      catalog, targets: new TargetStore(join(root, "targets.json")),
      createModel: () => scriptedModel((turn) => {
        roles.push(turn.role);
        return explorer(turn);
      }),
    });
    const earlier = { version: 1, charters: [], suspicions: [suspicion("S1", "Old", null)] };
    const { sessions } = await manager.start({
      instruction: "Test", targetUrl: `http://127.0.0.1:${app.port}/`, recording: "fast",
      confirmsElsewhere: true, notes: { notebook: earlier, changedFiles: [] },
    });
    const id = sessions[0]?.id ?? "";
    let record: SessionRecord | null = null;
    for (let attempt = 0; attempt < 300 && !record?.finishedAt; attempt += 1) {
      await Bun.sleep(100);
      record = store.read(id);
    }
    expect(record).toMatchObject({
      status: "completed", findings: [], duplicates: [["S1", "S2"]],
    });
    expect(roles).not.toContain("reproducer");
    const found = manager.fullNotebook(id)?.suspicions ?? [];
    expect(found.map((item) => [item.title, item.reproduction])).toEqual([
      ["Old", null], ["Total is wrong", null],
    ]);
  }, 60_000);

  test("one claim gets one verdict", async () => {
    const result = await reproduceClaim({
      file: { instruction: "Test", surfaces: null, claim }, url: `http://127.0.0.1:${app.port}/`,
      model: MODEL, artifactsDir: join(root, "claim"), signal: AbortSignal.timeout(50_000),
      createModel: () => scriptedModel(verdict),
    });
    expect(result).toMatchObject({ outcome: "confirmed", reason: expect.stringContaining("1") });
  }, 60_000);

  test("a claim that gets no verdict is blocked", async () => {
    const result = await reproduceClaim({
      file: { instruction: "Test", surfaces: null, claim }, url: `http://127.0.0.1:${app.port}/`,
      model: MODEL, artifactsDir: join(root, "stuck"), signal: AbortSignal.timeout(50_000),
      createModel: () => scriptedModel(() => []),
    });
    expect(result.outcome).toBe("blocked");
  }, 60_000);
});
