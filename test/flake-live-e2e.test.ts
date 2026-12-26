import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumStatus } from "../src/server/chromium.ts";
import {
  listInstanceNames,
  readInstanceState,
  readManifest,
  targetPaths,
} from "../src/state.ts";
import { buildTarget, downTarget, loadPaths, upTarget } from "../src/target.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import { runReferee } from "../src/verifier/referee.ts";
import {
  createRegressionScenario,
  type RegressionScenario,
} from "../src/verifier/regressions.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const chromiumAvailable = chromiumStatus().installed;
const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-flake-live-"));

const SERVER_PY = `import json
from http.server import BaseHTTPRequestHandler, HTTPServer


STATE = {"x": 0}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
            return
        if self.path == "/":
            body = b"<!doctype html><title>Flake</title><h1>ready</h1>"
            self.send_response(200)
            self.send_header("content-type", "text/html")
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/api/flake":
            STATE["x"] += 1
            value = STATE["x"] % 2 == 0
            self.respond_json({"ok": value})
            return
        if self.path == "/api/fixed":
            self.respond_json({"ok": False})
            return
        if self.path == "/api/bug":
            self.respond_json({"ok": True})
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        if self.path == "/__reset":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"reset")
            return
        self.send_response(404)
        self.end_headers()

    def respond_json(self, payload):
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.end_headers()
        self.wfile.write(body)


HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
`;

function writeFixture(): void {
  mkdirSync(join(fixtureRoot, ".replay", "target"), { recursive: true });
  writeFileSync(join(fixtureRoot, ".replay", "target", "server.py"), SERVER_PY);
  writeFileSync(
    join(fixtureRoot, ".replay", "target", "Dockerfile"),
    [
      "FROM python:3.13-bookworm",
      "COPY .replay/target/server.py /app/server.py",
      'CMD ["python3", "/app/server.py"]',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target.json"),
    JSON.stringify({
      version: 1,
      id: "flake-live-fixture",
      name: "Flake live fixture",
      build: {
        kind: "dockerfile",
        dockerfile: ".replay/target/Dockerfile",
        context: ".",
      },
      entryPort: 8080,
      health: { path: "/health", expectStatus: 200 },
      limits: { readyTimeoutMs: 20_000 },
    }),
  );
}

function regression(title: string, path: string): RegressionScenario {
  return createRegressionScenario({
    title,
    severity: "major",
    expected: "ok true",
    actual: "ok false",
    steps: [],
    oracle: { kind: "http_json_equals", path, field: "ok", value: true },
    sourceSessionId: "s-flake-12345678",
    lastRevision: "nogit",
  });
}

function profile() {
  return parseVerificationProfile({
    version: 1,
    reset: { strategy: "endpoint", path: "/__reset", method: "POST" },
    claims: [
      {
        id: "control-health",
        title: "Control endpoint returns false",
        steps: [],
        oracle: {
          kind: "http_json_equals",
          path: "/api/fixed",
          field: "ok",
          value: false,
        },
      },
    ],
  });
}

async function evaluate(
  sessionId: string,
  instanceName: string,
  regressions: readonly RegressionScenario[],
): Promise<Awaited<ReturnType<typeof runReferee>>> {
  return runReferee({
    sessionId,
    artifactsDir: join(fixtureRoot, `artifacts-${sessionId}`),
    mode: "verified",
    target: { root: fixtureRoot, instance: instanceName },
    profile: profile(),
    scenario: [],
    scenarioOverflow: false,
    candidates: [],
    legacyFindings: [],
    detectors: emptyDetectors(),
    budgetExhausted: false,
    regressionScenarios: regressions,
    signal: new AbortController().signal,
  });
}

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("INV-FLAKE-1 live regression classification e2e", () => {
  test(
    "quarantines flaky regressions and promotes only deterministic 2-of-2 outcomes",
    async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const paths = loadPaths(fixtureRoot);
    const manifest = readManifest(targetPaths(fixtureRoot));
    await buildTarget(paths, manifest);
    const defaultMode = manifest.modes.find((mode) => mode.default)?.id ?? "default";
    const up = await upTarget(paths, manifest, {
      name: "flake-live",
      port: null,
      skipBuild: true,
      mode: defaultMode,
    });
    const flaky = regression("Flaky regression", "/api/flake");
    const fixed = regression("Fixed regression", "/api/fixed");
    const bug = regression("Bug regression", "/api/bug");
    try {
      const quarantinedRun = await evaluate(
        "s-flake-12345678",
        up.state.name,
        [flaky, fixed],
      );
      const byId = new Map(
        quarantinedRun.report.candidates.map((candidate) => [candidate.candidateId, candidate]),
      );
      const flakyOutcome = byId.get(flaky.id);
      expect(flakyOutcome?.outcome).toBe("quarantined");
      expect(flakyOutcome?.attempts).toBe(2);
      expect(flakyOutcome?.reproduced).toBe(1);
      expect(flakyOutcome?.deterministic).toBe(false);
      const fixedOutcome = byId.get(fixed.id);
      expect(fixedOutcome?.outcome).toBe("passed");
      expect(fixedOutcome?.attempts).toBe(2);
      expect(fixedOutcome?.reproduced).toBe(0);
      expect(fixedOutcome?.deterministic).toBe(true);
      expect(quarantinedRun.report.confirmedFindings).toBe(0);
      expect(quarantinedRun.verdict).toBe("inconclusive");
      const confirmedRun = await evaluate(
        "s-flake-12345679",
        up.state.name,
        [fixed, bug],
      );
      const bugOutcome = confirmedRun.report.candidates.find(
        (candidate) => candidate.candidateId === bug.id,
      );
      expect(bugOutcome?.outcome).toBe("confirmed");
      expect(bugOutcome?.attempts).toBe(2);
      expect(bugOutcome?.reproduced).toBe(2);
      expect(bugOutcome?.deterministic).toBe(true);
      expect(confirmedRun.verdict).toBe("failed");
    } finally {
      await downTarget(paths, manifest, { name: up.state.name, all: false });
    }
    expect(listInstanceNames(paths)).toEqual([]);
    expect(readInstanceState(paths, up.state.name)).toBeNull();
    },
    180_000,
  );
});
