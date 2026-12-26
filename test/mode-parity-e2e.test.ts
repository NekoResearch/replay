import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumStatus } from "../src/server/chromium.ts";
import { listInstanceNames, readInstanceState, readManifest, targetPaths } from "../src/state.ts";
import { buildTarget, downTarget, loadPaths, upTarget } from "../src/target.ts";
import { TargetModeProbe } from "../src/verifier/mode-probe.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import { runReferee } from "../src/verifier/referee.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const chromiumAvailable = chromiumStatus().installed;
const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-mode-parity-"));

const SERVER_PY = `import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/health":
            body = b"ok"
            self.send_response(200)
            self.send_header("content-type", "text/plain")
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/api/data":
            body = json.dumps({
                "ok": True,
                "source": os.environ.get("MODE_SOURCE", "real"),
            }).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()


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
      id: "mode-parity-fixture",
      name: "Mode parity fixture",
      build: {
        kind: "dockerfile",
        dockerfile: ".replay/target/Dockerfile",
        context: ".",
      },
      entryPort: 8080,
      health: { path: "/health", expectStatus: 200 },
      limits: { readyTimeoutMs: 20_000 },
      modes: [
        { id: "full", default: true, env: { MODE_SOURCE: "real" } },
        { id: "mock", env: { MODE_SOURCE: "mock" } },
      ],
    }),
  );
}

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("mode parity oracle e2e", () => {
  test("compares reference mode responses through a bounded probe and cleans up", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const paths = loadPaths(fixtureRoot);
    const manifest = readManifest(targetPaths(fixtureRoot));
    await buildTarget(paths, manifest);
    const up = await upTarget(paths, manifest, {
      name: "mode-test",
      port: null,
      skipBuild: true,
      mode: "full",
    });
    const probe = new TargetModeProbe(paths, manifest, up.state.name);
    try {
      const profile = parseVerificationProfile({
        version: 1,
        claims: [
          {
            id: "parity-ok",
            title: "Full and mock both report ok",
            steps: [],
            oracle: {
              kind: "mode_parity",
              referenceMode: "mock",
              path: "/api/data",
              field: "ok",
            },
          },
          {
            id: "parity-source-differs",
            title: "Full and mock source fields differ",
            steps: [],
            oracle: {
              kind: "mode_parity",
              referenceMode: "mock",
              path: "/api/data",
              field: "source",
              relation: "different",
            },
          },
        ],
      });
      const passed = await runReferee({
        sessionId: "s-mode-12345678",
        artifactsDir: join(fixtureRoot, "artifacts-pass"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        probeMode: (mode, path) => probe.fetchMode(mode, path),
        signal: new AbortController().signal,
      });
      expect(passed.verdict).toBe("passed");
      expect(passed.report.claims.map((claim) => claim.outcome)).toEqual([
        "passed",
        "passed",
      ]);
      const failingProfile = parseVerificationProfile({
        version: 1,
        claims: [
          {
            id: "parity-source-equal",
            title: "Full and mock source fields must match",
            steps: [],
            oracle: {
              kind: "mode_parity",
              referenceMode: "mock",
              path: "/api/data",
              field: "source",
              relation: "equal",
            },
          },
        ],
      });
      const failed = await runReferee({
        sessionId: "s-mode-12345679",
        artifactsDir: join(fixtureRoot, "artifacts-fail"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile: failingProfile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        probeMode: (mode, path) => probe.fetchMode(mode, path),
        signal: new AbortController().signal,
      });
      expect(failed.verdict).toBe("failed");
      expect(failed.report.claims[0]?.outcome).toBe("failed");
      expect(readInstanceState(paths, up.state.name)?.targetMode).toBe("full");
    } finally {
      await probe.close();
      await downTarget(paths, manifest, { name: up.state.name, all: false });
    }
    expect(readInstanceState(paths, up.state.name)).toBeNull();
    expect(listInstanceNames(paths)).toEqual([]);
  }, 180_000);
});
