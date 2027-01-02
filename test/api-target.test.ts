import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeSharedBrowsers } from "../src/server/browser.ts";
import { runSession } from "../src/server/session-run.ts";
import { SessionStore } from "../src/server/store.ts";
import { runCheck } from "../src/verifier/check.ts";
import { PauseGate } from "../src/verifier/human-control.ts";
import { FreshTargetOrchestrator } from "../src/verifier/orchestrator.ts";
import { scriptedModel, type Script, type ScriptedCall } from "./support/scripted-model.ts";
import { sessionRecord } from "./support/session-record.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe", stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const root = mkdtempSync(join(tmpdir(), "replay-api-"));
const SERVER = `import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
notes = []
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def answer(self, status, value):
        body = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        self.answer(200, {"notes": notes})
    def do_POST(self):
        text = self.rfile.read(int(self.headers["content-length"])).decode()
        notes.append(text[:3])
        self.answer(201, {"saved": text})
ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
`;

mkdirSync(join(root, ".replay", "target"), { recursive: true });
writeFileSync(join(root, "server.py"), SERVER);
writeFileSync(join(root, ".replay", "target", "Dockerfile"),
  'FROM python:3.13-bookworm\nCOPY server.py /server.py\nCMD ["python3", "/server.py"]\n');
writeFileSync(join(root, ".replay", "target.json"), JSON.stringify({
  version: 1, id: "api-fixture", name: "API fixture",
  build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
  entryPort: 8080, limits: { readyTimeoutMs: 20_000 },
}));

afterAll(async () => {
  await closeSharedBrowsers();
  rmSync(root, { recursive: true, force: true });
});

const call = (tool: string, input: Record<string, unknown>): ScriptedCall => ({ tool, input });
const save = call("http_request", { method: "POST", path: "/notes", body: "hello" });
const list = call("http_request", { method: "GET", path: "/notes" });
const findCutText: Script = ({ role, turn }) => {
  if (role === "surveyor") {
    const charter = {
      area: "Notes", mission: "Is a note kept?", scenarios: ["Save hello, list it"], risks: [],
      startPath: "/", modifies: [],
    };
    return [
      call("add_charters", { charters: [charter] }),
      call("finish_survey", { surfaces: "POST and GET /notes" }),
    ];
  }
  if (role === "investigator") {
    return turn > 0 ? [call("finish_charter", { outcome: "Broken" })] : [
      call("file_suspicion", {
        title: "A note is cut", severity: "major", expected: "hello", actual: "hel",
        steps: ["POST hello to /notes", "GET /notes"], startPath: "/", signedOut: true,
      }),
    ];
  }
  if (role !== "reproducer") return [call("finish_planning", { reason: "Done" })];
  if (turn < 2) return [turn === 0 ? save : list];
  return [call("submit_verdict", {
    outcome: "confirmed", reason: "The list shows hel", steps: ["Save hello", "List"],
    check: { kind: "output_contains", text: '["hel"]' },
    intent: { explanation: "It may be a preview", test: "Read the answers", holds: false },
  })];
};

describe.skipIf(!dockerAvailable)("a target that is an API", () => {
  test("a default black-box session sends requests and saves a check that replays", async () => {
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
    const model = scriptedModel(findCutText);
    const result = await runSession(record, {
      store, provisioner: new FreshTargetOrchestrator(1), gate: new PauseGate(),
      signal: new AbortController().signal, emit: () => undefined, createModel: () => model,
    });
    expect(result).toMatchObject({ status: "completed", verdict: "failed", error: null });
    const names = (model.doGenerateCalls[0]?.tools ?? []).map((tool) => tool.name);
    expect(names).toContain("http_request");
    expect(names).not.toContain("run_command");
    const broken = await runCheck({ root, timeoutMs: 120_000 });
    expect(broken.regressions[0]).toMatchObject({ outcome: "failed", reproduced: 2 });
    writeFileSync(join(root, "server.py"), SERVER.replace("text[:3]", "text"));
    const fixed = await runCheck({ root, timeoutMs: 120_000 });
    expect(fixed).toMatchObject({ verdict: "passed" });
    expect(fixed.regressions[0]).toMatchObject({ outcome: "passed", reproduced: 0 });
  }, 240_000);
});
