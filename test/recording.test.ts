import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Recorder } from "../src/qa/recording.ts";
import { reproduceClaim } from "../src/qa/reproduce.ts";
import { closeSharedBrowsers, keepPrivate } from "../src/server/browser.ts";
import { SecretMask } from "../src/qa/secrets.ts";
import { withoutSecretFields, withoutSecrets } from "../src/server/secret-fields.ts";
import { refOf, scriptedModel, type Script } from "./support/scripted-model.ts";

const MODEL = "opencode/deepseek-v4.1-flash";
const PASSWORD = "hunter2'correct-horse";
const PAGE = `<title>Shop</title><h1>Cart</h1><input type=password aria-label=Password>
<button onclick="pay()">Pay</button><p id=out></p><script>
console.warn("slow start");
fetch("/api/hang");
async function pay() {
  const typed = document.querySelector("input").value;
  const sent = await fetch("/api/pay", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cart: 7, password: typed }) });
  await fetch("/api/log", { method: "POST", body: "tried with password=" + typed });
  document.querySelector("#out").textContent = "Status " + sent.status;
  console.error("payment failed for " + typed);
  setTimeout(() => { throw new Error("cart is undefined"); }, 0);
}</script>`;
const root = mkdtempSync(join(tmpdir(), "replay-recording-"));
let app: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  app = Bun.serve({ port: 0, idleTimeout: 60, fetch: (request) =>
    request.url.endsWith("/api/hang") ? new Promise<Response>(() => undefined)
    : new URL(request.url).pathname === "/api/pay"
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
  const { outcome, recording, recordingError } = await reproduce("full", true);
  expect(outcome).toBe("confirmed");
  expect(recordingError).toBeNull();
  const at = (path: string | null | undefined): string => join(root, "full", path ?? "missing");
  expect(statSync(at(recording?.video)).size).toBeGreaterThan(1_000);
  expect(statSync(at(recording?.trace)).size).toBeGreaterThan(1_000);
  for (const file of [recording?.video, recording?.trace, recording?.timeline]) {
    expect(statSync(at(file)).mode & 0o777).toBe(0o600);
  }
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
  const hung = found.network.find((entry: { url: string }) => entry.url.endsWith("/api/hang"));
  expect(hung).toMatchObject({ status: null, failure: "no answer before the recording ended" });
  const lines = found.console as { level: string; text: string }[];
  expect(lines.find((line) => line.level === "warning")?.text).toBe("slow start");
  expect(lines.find((line) => line.text.startsWith("payment"))?.text)
    .toBe("payment failed for ***");
  expect(lines.find((line) => line.level === "exception")?.text).toContain("cart is undefined");
  const logged = found.network.find((entry: { url: string }) => entry.url.endsWith("/api/log"));
  expect(logged.requestBody).toBe("tried with password=***");
  expect(text).not.toContain("correct-horse");
  expect(text).not.toContain("tok_live_1");
}, 60_000);

test("a claim is recorded only when asked", async () => {
  const { outcome, recording } = await reproduce("fast", false);
  expect(outcome).toBe("confirmed");
  expect(recording).toBeNull();
  const files = readdirSync(join(root, "fast"), { recursive: true }).map(String);
  expect(files.filter((name) => /\.(webm|zip)$|(timeline|recording)\.json$/.test(name)))
    .toEqual([]);
}, 60_000);

test("a recording that cannot be saved leaves the verdict alone", async () => {
  mkdirSync(join(root, "blocked", "recording.json"), { recursive: true });
  const { outcome, recording, recordingError } = await reproduce("blocked", true);
  expect(outcome).toBe("confirmed");
  expect(recording).toBeNull();
  expect(recordingError).toContain("EISDIR");
}, 60_000);

test("values of secret fields are hidden wherever they are written", () => {
  const cases = [
    ['{"apiKey":"a\\"b1","name":"Ann","Token" : 12, "x":1}',
      '{"apiKey":"***","name":"Ann","Token":"***","x":1}'],
    ['{"state":{"tokens":{"value":"abc1"}},"hasPassword":true,"ids":[1]}',
      '{"state":{"tokens":"***"},"hasPassword":true,"ids":[1]}'],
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
    ["{password: correcthorse, apiToken: abcdefghijk}", "{password: ***, apiToken: ***}"],
    ["X-Api-Key: abcdefghijk", "X-Api-Key: ***"],
    ["{'password': 'hunter22x'}", "{'password': '***'}"],
    ['login(password:"hunter22x", page:2)', 'login(password:"***", page:2)'],
    ["<password>hunter22x</password><page>2</page>", "<password>***</password><page>2</page>"],
    ['{"name":"password","value":"hunter22x"}', '{"name":"password","value":"***"}'],
    ['[["password","hunter22x"],["page","2"]]', '[["password","***"],["page","2"]]'],
    ['<input type="hidden" name="csrf_token" value="abc12">',
      '<input type="hidden" name="csrf_token" value="***">'],
    ['<input value="abc12" name=page>', '<input value="abc12" name=page>'],
    ["http://u:hunter22x@a.test/", "http://u:***@a.test/"],
    ["/login?next=%2Freset%3Ftoken%3Dabc123", "/login?next=%2Freset%3Ftoken%3D***"],
    ["/reset/3f9c1a77b2d84", "/reset/***"],
    ["/cb?code=4f9c1a77b2d84e55aa&page=2", "/cb?code=***&page=2"],
    ["?X-Amz-Signature=abcdef&sid=abcdef&page=2", "?X-Amz-Signature=***&sid=***&page=2"],
    ['{"otp":"123456","code":"TEN"}', '{"otp":"***","code":"TEN"}'],
    ["user=ann&password=abc'def\"ghi<jk&page=2", "user=ann&password=***&page=2"],
    ["{password: correct horse battery, page: 2}", "{password: ***, page: 2}"],
    ["<password><![CDATA[a<b c]]></password>", "<password>***</password>"],
    ["connect.sid=s%3Aabc; PHPSESSID=abcdef; page=2", "connect.sid=***; PHPSESSID=***; page=2"],
    ['{"user_pass":"abc","db_pass":"abc","userPin":"abc","authCode":"abc","compass":"n"}',
      '{"user_pass":"***","db_pass":"***","userPin":"***","authCode":"***","compass":"n"}'],
    ["sent basic YWxhZGRpbjpvcGVuc2VzYW1l", "sent basic ***"],
    ['{"id":9007199254740993123,"price":1.10,"max_tokens":5}',
      '{"id":9007199254740993123,"price":1.10,"max_tokens":5}'],
  ] as const;
  for (const [text, shown] of cases) expect(withoutSecretFields(text)).toBe(shown);
});

test("keys of well-known services are hidden without a name", () => {
  const mixed = "aB3".repeat(12);
  for (const key of [`sk_live_${mixed}`, `rk_test_${mixed}`, `ghp_${mixed}`, `ghs_${mixed}`,
    `github_pat_${mixed}`, `xoxb-${mixed}`, `AKIA${"A1".repeat(8)}`, `AIza${mixed}`,
    `glpat-${mixed}`, `npm_${mixed}`, `whsec_${mixed}`, `sk-proj-${mixed}`]) {
    expect(withoutSecretFields(`used ${key} here`)).toBe("used *** here");
    expect(withoutSecretFields(JSON.stringify({ key }))).toBe('{"key":"***"}');
  }
});

test("ordinary text that only sounds secret stays readable", () => {
  for (const text of ["Basic information here", "sk-button-primary-large-rounded",
    '{"errors":{"password":["is too short","needs a number too"]}}',
    '{"missing":["password","email"]}', '{"tokenCount":12,"secretary":"Ann"}',
    "The secretary: Ann", "{page: 2, token: undefined}"]) {
    expect(withoutSecretFields(text)).toBe(text);
  }
});

test("a secret with a plain name inside a secret object stays hidden", () => {
  for (const [text, shown] of [
    ['{"session":{"id":"k3jq9vx2m8ab7c","userId":"u1"}}', '{"session":"***"}'],
    ['{"otp":{"code":"493817"}}', '{"otp":"***"}'],
    ['{"auth":{"key":"Zq8kLmWp3xTn"}}', '{"auth":"***"}'],
    ['{"password":["correct horse battery staple"]}', '{"password":"***"}'],
    ['{"recoveryTokens":["apple pear plum grape"]}', '{"recoveryTokens":"***"}'],
    ['{"secretArn":"abc"}', '{"secretArn":"***"}'],
    ['[["user","b"],["password","x"],["remember",true]]',
      '[["user","b"],["password","***"],["remember",true]]'],
    ['{"args":["--password","x"]}', '{"args":["--password","***"]}'],
    ["sent Bearer my-static-token", "sent Bearer ***"],
    ["{token: abcdef, page: 2}", "{token: ***, page: 2}"],
    ["{pin: 1234}", "{pin: ***}"],
    ["DB_PASS=abc", "DB_PASS=***"],
    ["user%5Bpin%5D=1234&page=2", "user%5Bpin%5D=***&page=2"],
  ] as const) expect(withoutSecretFields(text)).toBe(shown);
});

test("a known password is hidden whole in a form that is sent", async () => {
  const typed = "abc'defghijk";
  const mask = new SecretMask([typed]);
  const body = `user=a&note=${encodeURIComponent(typed)}&password=${encodeURIComponent(typed)}`;
  expect(withoutSecrets(body, (text, isCutOnly) => mask.hide(text, isCutOnly)))
    .toBe("user=a&note=***&password=***");
  expect(withoutSecrets(`tried password=${typed} twice`, (text, isCutOnly) =>
    mask.hide(text, isCutOnly))).toBe("tried password=*** twice");
});

test("a typed password that is also a field name does not uncover other secrets", () => {
  const shownWith = (typed: string, text: string): string => {
    const mask = new SecretMask([typed]);
    return withoutSecrets(text, (part, isCutOnly) => mask.hide(part, isCutOnly));
  };
  for (const [typed, text] of [
    ["password", '{"users":[{"name":"bob","password":"OTHER"},{"password_hash":"OTHER"}]}'],
    ["password", "username=admin&password=password&new_password=OTHER"],
    ["password", '{"fields":[{"name":"password","value":"OTHER"}]}'],
    ["password", '<input name="password" value="OTHER">'],
    ["password", "<password>OTHER</password>"],
    ["password", "login failed, password: OTHER1234"],
    ["secret", '{"client_secret":"OTHER","secret":"OTHER"}'],
    ["token", "GET /?access_token=OTHER&token=OTHER"],
    ["1234", '{"id":12345,"fields":[{"name":"token","value":"OTHER"}]}'],
  ] as const) expect([text, shownWith(typed, text)]).toEqual([text,
    expect.not.stringContaining("OTHER")]);
  expect(shownWith("hunter22", '{"note":"my hunter22","n":1}')).toBe('{"note":"my ***","n":1}');
});

test("a file that cannot be made private does not stop the browser from closing", () => {
  expect(keepPrivate(join(root, "no-such-file"))).toBe(false);
  const path = join(root, "open.txt");
  writeFileSync(path, "x", { mode: 0o644 });
  expect(keepPrivate(path)).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);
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

test("hiding secrets in a large hostile text stays quick", () => {
  for (const part of [" token:", "token:", "-eyJabcdefghij", '"token', "<token>", "amp;&token",
    "sk-", "sk_live_", "<a><![CDATA[", "{token: ", ",token: a ", "basic ", "a=&"]) {
    const text = part.repeat(Math.ceil(256 * 1024 / part.length));
    const startedAtMs = performance.now();
    expect(withoutSecretFields(text).length).toBeGreaterThan(0);
    expect(performance.now() - startedAtMs).toBeLessThan(1_000);
  }
});
