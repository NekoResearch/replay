import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/qa/recording.ts";
import { reproduceClaim } from "../src/qa/reproduce.ts";
import { closeSharedBrowsers } from "../src/server/browser.ts";
import { withoutSecretFields } from "../src/server/secret-fields.ts";
import { refOf, scriptedModel, type Script } from "./support/scripted-model.ts";

const MODEL = "opencode/deepseek-v4.1-flash";
const PASSWORD = "hunter2-correct-horse";
const PAGE = `<title>Shop</title><h1>Cart</h1><input type=password aria-label=Password>
<button onclick="pay()">Pay</button><p id=out></p><script>
console.warn("slow start");
async function pay() {
  const typed = document.querySelector("input").value;
  const sent = await fetch("/api/pay", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cart: 7, password: typed }) });
  document.querySelector("#out").textContent = "Status " + sent.status;
  console.error("payment failed for " + typed);
  setTimeout(() => { throw new Error("cart is undefined"); }, 0);
}</script>`;
const root = mkdtempSync(join(tmpdir(), "replay-recording-"));
let app: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  app = Bun.serve({ port: 0, fetch: (request) => new URL(request.url).pathname === "/api/pay"
    ? Response.json({ error: "no such cart", token: "tok_live_1" }, { status: 500 })
    : new Response(PAGE, { headers: { "content-type": "text/html" } }) });
});
afterAll(async () => {
  await closeSharedBrowsers();
  await app.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const script: Script = ({ turn, text }) => {
  if (turn === 0) {
    return [{ tool: "type", input: { ref: refOf(text, "Password"), text: PASSWORD } }];
  }
  if (turn === 1) return [{ tool: "click", input: { ref: refOf(text, "button \\\\*\"Pay") } }];
  return [{ tool: "submit_verdict", input: { outcome: "confirmed", reason: "It says 500",
    steps: ["Press Pay"], check: null,
    intent: { explanation: "A limit", test: "Pressed again", holds: false } } }];
};
const reproduce = (name: string, isRecorded: boolean) => reproduceClaim({
  file: { instruction: "Test", surfaces: null, claim: { title: "Paying fails", severity: "major",
    expected: "Paid", actual: "Status 500", steps: ["Press Pay"], startPath: "/" } },
  url: `http://127.0.0.1:${app.port}/`, model: MODEL, artifactsDir: join(root, name), isRecorded,
  signal: AbortSignal.timeout(50_000), createModel: () => scriptedModel(script),
});

test("a recorded claim keeps its video, trace, steps, requests and console", async () => {
  const { outcome, recording } = await reproduce("full", true);
  expect(outcome).toBe("confirmed");
  const at = (path: string | null | undefined): string => join(root, "full", path ?? "missing");
  expect(statSync(at(recording?.video)).size).toBeGreaterThan(1_000);
  expect(statSync(at(recording?.trace)).size).toBeGreaterThan(1_000);
  const text = readFileSync(at(recording?.timeline), "utf8");
  const found = JSON.parse(text);
  expect(found.steps.map((step: { action: string }) => step.action)).toEqual(["type", "click"]);
  const [typed, clicked] = found.steps;
  expect(clicked).toMatchObject({ ok: true, error: null });
  expect(clicked.atMs).toBeGreaterThanOrEqual(typed.atMs + typed.durationMs);
  expect(clicked.atMs + clicked.durationMs).toBeLessThanOrEqual(found.durationMs);
  const paid = found.network.find((entry: { method: string }) => entry.method === "POST");
  expect(paid).toMatchObject({ status: 500, type: "fetch", failure: null });
  expect(paid.atMs).toBeGreaterThanOrEqual(clicked.atMs);
  expect(JSON.parse(paid.requestBody)).toEqual({ cart: 7, password: "***" });
  expect(JSON.parse(paid.responseBody)).toEqual({ error: "no such cart", token: "***" });
  const lines = found.console as { level: string; text: string }[];
  expect(lines.find((line) => line.level === "warning")?.text).toBe("slow start");
  expect(lines.find((line) => line.text.startsWith("payment"))?.text)
    .toBe("payment failed for ***");
  expect(lines.find((line) => line.level === "exception")?.text).toContain("cart is undefined");
  expect(text).not.toContain(PASSWORD);
  expect(text).not.toContain("tok_live_1");
}, 60_000);

test("a claim is recorded only when asked", async () => {
  const { outcome, recording } = await reproduce("fast", false);
  expect(outcome).toBe("confirmed");
  expect(recording).toBeNull();
  expect(existsSync(join(root, "fast", "recording.json"))).toBe(false);
}, 60_000);

test("values of secret fields are hidden wherever they are written", () => {
  const cases = [
    ['{"apiKey":"a\\"b1","name":"Ann","Token" : 12, "x":1}',
      '{"apiKey":"***","name":"Ann","Token":"***","x":1}'],
    ['{"auth":{"tokens":{"value":"abc1"}},"hasPassword":true,"ids":[1]}',
      '{"auth":{"tokens":"***"},"hasPassword":true,"ids":[1]}'],
    ['{"log":"GET /?access_token=abc1&page=2"}', '{"log":"GET /?access_token=***&page=2"}'],
    ['{"password":"cut off 1', '{"password":"***"'],
    ['{"token":{"value":"cut off 1', '{"token":"***"'],
    ["http://a.test/?access_token=abc&page=2", "http://a.test/?access_token=***&page=2"],
    ["user=ann&password=p%40ss", "user=ann&password=***"],
    ['--b\r\nContent-Disposition: form-data; name="password"\r\n\r\na b\r\n--b--',
      '--b\r\nContent-Disposition: form-data; name="password"\r\n\r\n***\r\n--b--'],
    ["Authorization: Token abc def", "Authorization: ***"],
    ["sent with bearer abcdefgh123", "sent with bearer ***"],
    ["session eyJhbGciOiJI.eyJzdWIiOiIx.c2ln ended", "session *** ended"],
    ["token: a1b2c3d4 expired", "token: *** expired"],
    ["Unexpected token: undefined", "Unexpected token: undefined"],
    ["cart 7 has 2 mugs", "cart 7 has 2 mugs"],
  ] as const;
  for (const [text, shown] of cases) expect(withoutSecretFields(text)).toBe(shown);
});

test("an action hides a secret in the address of its page", () => {
  const dir = mkdtempSync(join(root, "steps-"));
  writeFileSync(join(dir, "timeline.json"), JSON.stringify({
    startedAtMs: 1, endedAtMs: 2, network: [], console: [] }));
  const recorder = new Recorder(dir);
  recorder.onEvent("step", { durationMs: 1, action: "open", ok: true, error: null,
    summary: "Open /reset?token=abc", url: "http://a.test/reset?token=abc" });
  recorder.onEvent("recording", { video: null, trace: null, timeline: "timeline.json" });
  expect(recorder.save((text) => text)?.timeline).toBe("recording.json");
  const { steps } = JSON.parse(readFileSync(join(dir, "recording.json"), "utf8"));
  expect(steps[0]).toMatchObject({
    summary: "Open /reset?token=***", url: "http://a.test/reset?token=***" });
});
