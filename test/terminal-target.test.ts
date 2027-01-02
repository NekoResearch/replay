import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManifest, targetPaths } from "../src/state.ts";
import {
  buildTarget, captureInTarget, downTarget, resetTarget, statusTarget, upTarget,
} from "../src/target.ts";
import { verifyTarget } from "../src/verify.ts";
import { runCheck } from "../src/verifier/check.ts";
import { PauseGate } from "../src/verifier/human-control.ts";
import { FreshTargetOrchestrator } from "../src/verifier/orchestrator.ts";
import { runSession } from "../src/server/session-run.ts";
import { SessionStore } from "../src/server/store.ts";
import { scriptedModel, type Script } from "./support/scripted-model.ts";
import { sessionRecord } from "./support/session-record.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe", stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const root = mkdtempSync(join(tmpdir(), "replay-terminal-"));
const TOOL = "#!/bin/sh\\nif [ \"$1\" = save ]; then echo wrong > \"$2\"; else echo usage; fi";

mkdirSync(join(root, ".replay", "target"), { recursive: true });
writeFileSync(join(root, ".replay", "target", "Dockerfile"), [
  "FROM python:3.13-bookworm",
  `RUN printf '${TOOL}\\n' > /usr/local/bin/keep && chmod +x /usr/local/bin/keep`,
  'ENTRYPOINT ["keep"]',
  "",
].join("\n"));
writeFileSync(join(root, ".replay", "target.json"), JSON.stringify({
  version: 1, id: "terminal-fixture", name: "Terminal fixture",
  build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
  limits: { readyTimeoutMs: 20_000 },
}));

afterAll(() => rmSync(root, { recursive: true, force: true }));

const paths = targetPaths(root);
const manifest = readManifest(paths);
const run = async (name: string, command: string) => {
  const { code, stdout } = await captureInTarget(paths, manifest, name, {
    service: "target", command: ["sh", "-c", command], timeoutMs: 5_000, outputCharsMax: 1_000,
  });
  return { code, stdout };
};

const SAVE = "keep save /tmp/a hello && cat /tmp/a";
const findWrongText: Script = ({ role, turn }) => {
  const claim = {
    title: "save stores other text", severity: "major", expected: "hello", actual: "wrong",
    steps: [SAVE], startPath: "/", signedOut: true,
  };
  if (role === "surveyor") {
    const charter = {
      area: "Save", mission: "Is the text kept?", scenarios: ["Save hello"], risks: [],
      startPath: "/", modifies: [],
    };
    return [
      { tool: "add_charters", input: { charters: [charter] } },
      { tool: "finish_survey", input: { surfaces: "keep save FILE TEXT" } },
    ];
  }
  if (role === "investigator") {
    return turn === 0 ? [{ tool: "file_suspicion", input: claim }]
      : [{ tool: "finish_charter", input: { outcome: "Broken" } }];
  }
  if (role !== "reproducer") return [{ tool: "finish_planning", input: { reason: "Done" } }];
  if (turn === 0) return [{ tool: "run_command", input: { command: SAVE } }];
  return [{ tool: "submit_verdict", input: {
    outcome: "confirmed", reason: "It stored wrong", steps: [SAVE],
    check: { kind: "output_contains", text: "wrong" },
    intent: { explanation: "It may encode", test: "Read its usage", holds: false },
  } }];
};

describe.skipIf(!dockerAvailable)("a target that is used in a terminal", () => {
  test("starts without a port, keeps running, resets and stops", async () => {
    await buildTarget(paths, manifest);
    const name = "terminal";
    const { state } = await upTarget(paths, manifest, {
      name, port: null, skipBuild: true, mode: null,
    });
    try {
      expect(state).toMatchObject({ entryPort: null, entryUrl: null });
      expect(await run(name, "keep; touch /tmp/left")).toEqual({ code: 0, stdout: "usage\n" });
      const [status] = await statusTarget(paths, manifest, name);
      expect(status).toMatchObject({ healthy: true, live: true, entryUrl: null });
      const again = await upTarget(paths, manifest, {
        name, port: null, skipBuild: true, mode: null,
      });
      expect(again.created).toBe(false);
      await resetTarget(paths, manifest, name);
      expect((await run(name, "test -e /tmp/left")).code).toBe(1);
    } finally {
      await downTarget(paths, manifest, { name, all: false });
    }
    expect(await verifyTarget(paths, manifest)).toMatchObject({
      ok: true, entryUrl: null, cleanedUp: true, error: null,
    });
  }, 180_000);

  test("a default black-box session tests it and saves a check that replays", async () => {
    const store = new SessionStore(join(root, "store"));
    const record = sessionRecord({
      targetUrl: "", targetRoot: root, parallel: 1, timeBudgetMs: 300_000,
      verification: {
        kind: "bootstrap", requestedRevision: null, revision: "nogit", base: null,
        freshTargets: true, resetPolicy: "fresh", mode: null, discoveryArms: ["black-box"],
        driverConfig: {
          browser: { driver: "playwright", engine: "chromium" },
          shell: { driver: "target-exec", enabled: null }, faults: { plan: null },
        },
      },
    });
    store.create(record);
    const model = scriptedModel(findWrongText);
    const result = await runSession(record, {
      store, provisioner: new FreshTargetOrchestrator(1), gate: new PauseGate(),
      signal: new AbortController().signal, emit: () => undefined, createModel: () => model,
    });
    expect(result).toMatchObject({ status: "completed", verdict: "failed", error: null });
    expect(result.targetBinding?.entryUrl).toBeNull();
    const names = (model.doGenerateCalls[0]?.tools ?? []).map((tool) => tool.name);
    expect(names).toContain("run_command");
    expect(names).not.toContain("click");
    const checked = await runCheck({ root, timeoutMs: 120_000 });
    expect(checked).toMatchObject({ verdict: "failed", entryUrl: null });
    expect(checked.regressions[0]).toMatchObject({ outcome: "failed", reproduced: 2 });
  }, 180_000);
});
