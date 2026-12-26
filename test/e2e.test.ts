import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert } from "../src/manifest.ts";

const cli = join(import.meta.dir, "..", "src", "replay-cli.ts");
const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;

const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-e2e-"));

function writeFixture(mode: "container" | "compose"): void {
  mkdirSync(join(fixtureRoot, ".replay", "target"), { recursive: true });
  writeFileSync(join(fixtureRoot, "index.html"), "<html><body>replay fixture</body></html>\n");
  writeFileSync(
    join(fixtureRoot, ".replay", "target", "Dockerfile"),
    [
      "FROM python:3.13-bookworm",
      "RUN mkdir -p /www",
      "COPY index.html /www/index.html",
      'CMD ["python3", "-m", "http.server", "8080", "--directory", "/www"]',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target", "compose.yaml"),
    [
      "services:",
      "  web:",
      "    build:",
      '      context: "../.."',
      '      dockerfile: ".replay/target/Dockerfile"',
      "    ports:",
      '      - "127.0.0.1:${TARGET_ENTRY_PORT}:8080"',
      "",
    ].join("\n"),
  );
  const manifest =
    mode === "container"
      ? {
          version: 1,
          id: "e2e-fixture",
          name: "E2E fixture",
          build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
          entryPort: 8080,
          health: { path: "/", expectStatus: 200 },
          limits: { readyTimeoutMs: 20000 },
        }
      : {
          version: 1,
          id: "e2e-fixture",
          name: "E2E compose fixture",
          build: { kind: "compose", file: ".replay/target/compose.yaml" },
          entryPort: 8080,
          health: { path: "/", expectStatus: 200 },
          limits: { readyTimeoutMs: 30000 },
        };
  writeFileSync(join(fixtureRoot, ".replay", "target.json"), JSON.stringify(manifest, null, 2));
}

const WEB_PY = `import os
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/api":
            upstream = os.environ["API_UPSTREAM"]
            with urllib.request.urlopen(f"http://{upstream}/data", timeout=5) as response:
                body = response.read()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        body = b"<html><body>modes fixture</body></html>\\n"
        self.send_response(200)
        self.send_header("content-type", "text/html")
        self.end_headers()
        self.wfile.write(body)


HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
`;

const API_PY = `import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/data":
            body = json.dumps({"source": os.environ.get("API_SOURCE", "real")}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()


HTTPServer(("0.0.0.0", 9000), Handler).serve_forever()
`;

function writeModesScripts(targetDir: string): void {
  assert(targetDir.length > 0, "target dir must not be empty");
  writeFileSync(join(targetDir, "web.py"), WEB_PY);
  writeFileSync(join(targetDir, "api.py"), API_PY);
  writeFileSync(
    join(targetDir, "Dockerfile"),
    [
      "FROM python:3.13-bookworm",
      "WORKDIR /app",
      "COPY .replay/target/web.py .replay/target/api.py /app/",
      "",
    ].join("\n"),
  );
}

function writeModesCompose(targetDir: string): void {
  assert(join(targetDir, "Dockerfile").length > 0, "dockerfile path must exist");
  writeFileSync(
    join(targetDir, "compose.yaml"),
    [
      "services:",
      "  web:",
      "    build:",
      '      context: "../.."',
      '      dockerfile: ".replay/target/Dockerfile"',
      "    ports:",
      '      - "127.0.0.1:${TARGET_ENTRY_PORT}:8080"',
      "    environment:",
      '      API_UPSTREAM: "${API_UPSTREAM}"',
      '    command: ["python3", "/app/web.py"]',
      "  api:",
      "    build:",
      '      context: "../.."',
      '      dockerfile: ".replay/target/Dockerfile"',
      '    profiles: ["full"]',
      '    command: ["python3", "/app/api.py"]',
      "    environment:",
      '      API_SOURCE: "real"',
      "  mock-api:",
      "    build:",
      '      context: "../.."',
      '      dockerfile: ".replay/target/Dockerfile"',
      '    profiles: ["mock"]',
      '    command: ["python3", "/app/api.py"]',
      "    environment:",
      '      API_SOURCE: "mock"',
      "",
    ].join("\n"),
  );
}

function writeModesFixture(): void {
  const targetDir = join(fixtureRoot, ".replay", "target");
  mkdirSync(targetDir, { recursive: true });
  writeModesScripts(targetDir);
  writeModesCompose(targetDir);
  const manifest = {
    version: 1,
    id: "e2e-modes",
    name: "E2E modes fixture",
    build: { kind: "compose", file: ".replay/target/compose.yaml" },
    entryPort: 8080,
    health: { path: "/", expectStatus: 200 },
    limits: { readyTimeoutMs: 30000 },
    modes: [
      {
        id: "full",
        default: true,
        profiles: ["full"],
        env: { API_UPSTREAM: "api:9000" },
        description: "real backend",
      },
      {
        id: "mock",
        profiles: ["mock"],
        env: { API_UPSTREAM: "mock-api:9000" },
        description: "mock backend data",
      },
    ],
    services: [
      { id: "web", role: "frontend", kind: "real" },
      { id: "api", role: "backend", kind: "real" },
      { id: "mock-api", role: "backend", kind: "mock" },
    ],
  };
  writeFileSync(join(fixtureRoot, ".replay", "target.json"), JSON.stringify(manifest, null, 2));
}

async function runCli(
  args: string[],
  timeoutMs = 120_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", "run", cli, ...args], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { code, stdout, stderr };
}


async function assertTelemetryReports(): Promise<void> {
  const all = await runCli(["telemetry", "--root", fixtureRoot, "--name", "obs", "--json"]);
  expect(all.code).toBe(0);
  const report = JSON.parse(all.stdout);
  expect(report.exists).toBe(true);
  expect(report.files.length).toBe(3);
  expect(report.malformedLines).toBeGreaterThan(0);
  const names = report.events.map((event: { name?: string }) => event.name);
  expect(names).toContain("up.start");
  expect(names).toContain("up.ready");
  expect(names).toContain("snapshot");
  expect(report.events.some((event: { kind: string }) => event.kind === "access")).toBe(true);
  const filtered = await runCli([
    "telemetry",
    "--root",
    fixtureRoot,
    "--name",
    "obs",
    "--service",
    "web",
    "--kind",
    "state",
    "--since",
    "1893456000000",
    "--json",
  ]);
  expect(filtered.code).toBe(0);
  const filteredReport = JSON.parse(filtered.stdout);
  expect(filteredReport.events.length).toBe(1);
  expect(filteredReport.events[0].name).toBe("snapshot");
  const limited = await runCli([
    "telemetry",
    "--root",
    fixtureRoot,
    "--name",
    "obs",
    "--limit",
    "1",
    "--json",
  ]);
  const limitedReport = JSON.parse(limited.stdout);
  expect(limitedReport.events.length).toBe(1);
  expect(limitedReport.truncated).toBe(true);
}

afterEach(async () => {
  if (dockerAvailable) {
    await runCli(["down", "--root", fixtureRoot, "--all"], 60_000);
  }
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("replay target e2e", () => {
  test.skipIf(!dockerAvailable)("container target: verify passes", async () => {
    writeFixture("container");
    const result = await runCli(["verify", "--root", fixtureRoot, "--json"], 180_000);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.ok).toBe(true);
    expect(report.firstProbe.status).toBe(200);
    expect(report.resetProbe.status).toBe(200);
    expect(report.cleanedUp).toBe(true);
    expect(report.readyMs).toBeGreaterThan(0);
  }, 200_000);

  test.skipIf(!dockerAvailable)(
    "container target: parallel instances are isolated and removable",
    async () => {
    writeFixture("container");
    const [upA, upB] = await Promise.all([
      runCli(["up", "--root", fixtureRoot, "--name", "alpha", "--json"]),
      runCli(["up", "--root", fixtureRoot, "--name", "beta", "--json"]),
    ]);
    expect(upA.code).toBe(0);
    expect(upB.code).toBe(0);
    const stateA = JSON.parse(upA.stdout);
    const stateB = JSON.parse(upB.stdout);
    expect(stateA.entryPort).not.toBe(stateB.entryPort);
    const [bodyA, bodyB] = await Promise.all([
      fetch(`${stateA.entryUrl}/`).then((response) => response.text()),
      fetch(`${stateB.entryUrl}/`).then((response) => response.text()),
    ]);
    expect(bodyA).toContain("replay fixture");
    expect(bodyB).toContain("replay fixture");
    const again = await runCli(["up", "--root", fixtureRoot, "--name", "alpha", "--json"]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout).created).toBe(false);
    const reset = await runCli(["reset", "--root", fixtureRoot, "--name", "alpha", "--json"]);
    expect(reset.code).toBe(0);
    expect(JSON.parse(reset.stdout).entryPort).toBe(stateA.entryPort);
    const status = await runCli(["status", "--root", fixtureRoot, "--json"]);
    const parsedStatus = JSON.parse(status.stdout) as Array<{ healthy: boolean }>;
    expect(parsedStatus.filter((item) => item.healthy).length).toBe(2);
    const logs = await runCli(["logs", "--root", fixtureRoot, "--name", "alpha"]);
    expect(logs.code).toBe(0);
    const execArgs = ["exec", "--root", fixtureRoot, "--name", "alpha", "--", "cat"];
    const exec = await runCli([...execArgs, "/www/index.html"]);
    expect(exec.code).toBe(0);
    expect(exec.stdout).toContain("replay fixture");
    const down = await runCli(["down", "--root", fixtureRoot, "--all", "--json"]);
    expect(down.code).toBe(0);
    expect(JSON.parse(down.stdout).destroyed.sort()).toEqual(["alpha", "beta"]);
    const statusAfter = await runCli(["status", "--root", fixtureRoot, "--json"]);
    expect(JSON.parse(statusAfter.stdout)).toEqual([]);
    for (const entryUrl of [stateA.entryUrl, stateB.entryUrl]) {
      let reachable = true;
      try {
        await fetch(`${entryUrl}/`, { signal: AbortSignal.timeout(1_000) });
      } catch {
        reachable = false;
      }
      expect(reachable).toBe(false);
    }
  }, 200_000);

  test.skipIf(!dockerAvailable)("container target: up converges after a source edit", async () => {
    writeFixture("container");
    const upArgs = ["up", "--root", fixtureRoot, "--name", "converge", "--json"];
    const first = await runCli(upArgs, 120_000);
    expect(first.code).toBe(0);
    const firstState = JSON.parse(first.stdout);
    const bodyBefore = await fetch(`${firstState.entryUrl}/`).then((response) => response.text());
    expect(bodyBefore).toContain("replay fixture");
    writeFileSync(join(fixtureRoot, "index.html"), "<html><body>replay fixture v2</body></html>\n");
    const second = await runCli(upArgs, 120_000);
    expect(second.code).toBe(0);
    const secondState = JSON.parse(second.stdout);
    expect(secondState.created).toBe(true);
    const bodyAfter = await fetch(`${secondState.entryUrl}/`).then((response) => response.text());
    expect(bodyAfter).toContain("replay fixture v2");
    const third = await runCli(upArgs, 120_000);
    expect(third.code).toBe(0);
    expect(JSON.parse(third.stdout).created).toBe(false);
  }, 200_000);

  test.skipIf(!dockerAvailable)(
    "observability: injects env and collects runtime, service and proxy events",
    async () => {
      writeFixture("container");
      const up = await runCli(["up", "--root", fixtureRoot, "--name", "obs", "--json"], 120_000);
      expect(up.code).toBe(0);
      const envResult = await runCli([
        "exec",
        "--root",
        fixtureRoot,
        "--name",
        "obs",
        "--",
        "sh",
        "-c",
        'printf "%s|%s|%s|%s|%s" "$REPLAY_TARGET_ID" "$REPLAY_INSTANCE" "$REPLAY_MODE" ' +
          '"$REPLAY_SERVICE" "$REPLAY_TELEMETRY_DIR"',
      ]);
      expect(envResult.code).toBe(0);
      expect(envResult.stdout.trim()).toBe("e2e-fixture|obs|default|target|/replay/telemetry");
      const serviceLine =
        '{"ts":1893456000000,"service":"web","kind":"state","name":"snapshot","data":{"items":2}}';
      const accessLine =
        '{"ts":"2026-12-22T10:00:00Z","kind":"access","service":"proxy","uri":"/","status":200}';
      const script = [
        `printf '%s\\n' '${serviceLine}' >> "$REPLAY_TELEMETRY_DIR/events.jsonl"`,
        `printf '%s\\n' '${accessLine}' >> "$REPLAY_TELEMETRY_DIR/proxy-access.log"`,
        `printf '%s\\n' 'not json' >> "$REPLAY_TELEMETRY_DIR/events.jsonl"`,
      ].join("; ");
      const execArgs = ["exec", "--root", fixtureRoot, "--name", "obs", "--", "sh", "-c"];
      const emit = await runCli([...execArgs, script]);
      expect(emit.code).toBe(0);
      await assertTelemetryReports();
      const down = await runCli(["down", "--root", fixtureRoot, "--name", "obs"]);
      expect(down.code).toBe(0);
      const afterDown = await runCli([
        "telemetry",
        "--root",
        fixtureRoot,
        "--name",
        "obs",
        "--json",
      ]);
      expect(afterDown.code).toBe(0);
      const afterReport = JSON.parse(afterDown.stdout);
      expect(afterReport.exists).toBe(true);
      const downEvents = afterReport.events as Array<{ name?: string }>;
      expect(downEvents.some((event) => event.name === "target.down")).toBe(true);
    },
    200_000,
  );

  test.skipIf(!dockerAvailable)(
    "compose target: boots, serves and tears down cleanly",
    async () => {
      writeFixture("compose");
      const up = await runCli(["up", "--root", fixtureRoot, "--name", "combo", "--json"], 180_000);
      expect(up.code).toBe(0);
      const state = JSON.parse(up.stdout);
      const body = await fetch(`${state.entryUrl}/`).then((response) => response.text());
      expect(body).toContain("replay fixture");
      const down = await runCli(["down", "--root", fixtureRoot, "--name", "combo"], 60_000);
      expect(down.code).toBe(0);
      const status = await runCli(["status", "--root", fixtureRoot, "--json"]);
      expect(JSON.parse(status.stdout)).toEqual([]);
    },
    240_000,
  );

  test.skipIf(!dockerAvailable)("compose modes toggle the backend to mock data", async () => {
    writeModesFixture();
    const mockUp = await runCli(
      ["up", "--root", fixtureRoot, "--name", "toggler", "--mode", "mock", "--json"],
      180_000,
    );
    expect(mockUp.code).toBe(0);
    const mockState = JSON.parse(mockUp.stdout);
    expect(mockState.targetMode).toBe("mock");
    const mockPage = await fetch(`${mockState.entryUrl}/`).then((response) => response.text());
    expect(mockPage).toContain("modes fixture");
    const mockApi = await fetch(`${mockState.entryUrl}/api`).then((response) => response.json());
    expect(mockApi.source).toBe("mock");
    const composeEnv = await runCli([
      "exec",
      "--root",
      fixtureRoot,
      "--name",
      "toggler",
      "--service",
      "web",
      "--",
      "sh",
      "-c",
      'printf "%s|%s|%s" "$REPLAY_SERVICE" "$REPLAY_MODE" "$REPLAY_TELEMETRY_DIR"',
    ]);
    expect(composeEnv.code).toBe(0);
    expect(composeEnv.stdout.trim()).toBe("web|mock|/replay/telemetry");
    const composeEmit = await runCli([
      "exec",
      "--root",
      fixtureRoot,
      "--name",
      "toggler",
      "--service",
      "web",
      "--",
      "sh",
      "-c",
      "printf '%s\\n' " +
        `'{"ts":1893456000000,"service":"web","kind":"state","name":"compose-snapshot"}' >> ` +
        '"$REPLAY_TELEMETRY_DIR/events.jsonl"',
    ]);
    expect(composeEmit.code).toBe(0);
    const composeTelemetry = await runCli([
      "telemetry",
      "--root",
      fixtureRoot,
      "--name",
      "toggler",
      "--service",
      "web",
      "--kind",
      "state",
      "--json",
    ]);
    const composeReport = JSON.parse(composeTelemetry.stdout);
    expect(composeReport.events.length).toBe(1);
    expect(composeReport.events[0].name).toBe("compose-snapshot");
    const reset = await runCli(
      ["reset", "--root", fixtureRoot, "--name", "toggler", "--json"],
      120_000,
    );
    expect(reset.code).toBe(0);
    expect(JSON.parse(reset.stdout).targetMode).toBe("mock");
    const mockReset = await fetch(`${mockState.entryUrl}/api`).then((response) => response.json());
    expect(mockReset.source).toBe("mock");
    const fullUp = await runCli(
      ["up", "--root", fixtureRoot, "--name", "toggler", "--mode", "full", "--json"],
      180_000,
    );
    expect(fullUp.code).toBe(0);
    const fullState = JSON.parse(fullUp.stdout);
    expect(fullState.targetMode).toBe("full");
    expect(fullState.created).toBe(true);
    const fullApi = await fetch(`${fullState.entryUrl}/api`).then((response) => response.json());
    expect(fullApi.source).toBe("real");
    const mockVerify = await runCli(
      ["verify", "--root", fixtureRoot, "--mode", "mock", "--json"],
      180_000,
    );
    expect(mockVerify.code).toBe(0);
    expect(JSON.parse(mockVerify.stdout).ok).toBe(true);
    expect(JSON.parse(mockVerify.stdout).mode).toBe("mock");
    const badMode = await runCli(
      ["up", "--root", fixtureRoot, "--name", "toggler", "--mode", "nope"],
      60_000,
    );
    expect(badMode.code).toBe(1);
    expect(badMode.stderr).toContain('unknown mode "nope"');
    const status = await runCli(["status", "--root", fixtureRoot, "--json"]);
    expect(JSON.parse(status.stdout)[0].targetMode).toBe("full");
  }, 300_000);
});
