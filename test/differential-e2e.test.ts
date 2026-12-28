import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumStatus } from "../src/server/chromium.ts";
import { listInstanceNames, readInstanceState, readManifest, targetPaths } from "../src/state.ts";
import { buildTarget, downTarget, loadPaths, upTarget } from "../src/target.ts";
import { BaseTargetProbe } from "../src/verifier/base-probe.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import { runReferee } from "../src/verifier/referee.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const chromiumAvailable = chromiumStatus().installed;
const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-differential-"));

const SERVER_PY = `import json
from http.server import BaseHTTPRequestHandler, HTTPServer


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
            body = b"<!doctype html><title>Diff</title><h1>ready</h1>"
            self.send_response(200)
            self.send_header("content-type", "text/html")
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path == "/api/info":
            with open("/app/version.txt", encoding="utf-8") as handle:
                value = handle.read().strip()
            body = json.dumps({"version": value, "stable": "same"}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()


HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
`;

function git(args: readonly string[]): void {
  const result = Bun.spawnSync(["git", "-C", fixtureRoot, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
}

function writeFixture(): void {
  mkdirSync(join(fixtureRoot, ".replay", "target"), { recursive: true });
  writeFileSync(join(fixtureRoot, ".replay", "target", "server.py"), SERVER_PY);
  writeFileSync(
    join(fixtureRoot, ".replay", "target", "Dockerfile"),
    [
      "FROM python:3.13-bookworm",
      "COPY .replay/target/server.py /app/server.py",
      "COPY app.txt /app/version.txt",
      'CMD ["python3", "/app/server.py"]',
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target.json"),
    JSON.stringify({
      version: 1,
      id: "differential-fixture",
      name: "Differential fixture",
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
  writeFileSync(join(fixtureRoot, "app.txt"), "v1\n");
  git(["init", "-q"]);
  git(["config", "user.email", "replay@example.com"]);
  git(["config", "user.name", "Replay"]);
  git(["add", ".replay", "app.txt"]);
  git(["commit", "-qm", "fixture: base version"]);
  writeFileSync(join(fixtureRoot, "app.txt"), "v2\n");
  git(["add", "app.txt"]);
  git(["commit", "-qm", "fixture: head version"]);
}

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function claimsProfile(mode: "pass" | "fail"): ReturnType<typeof parseVerificationProfile> {
  const claims = mode === "pass"
    ? [
        {
          id: "version-changed",
          title: "Version changed from base",
          steps: [],
          oracle: {
            kind: "differential_json",
            path: "/api/info",
            field: "version",
            relation: "different",
          },
        },
        {
          id: "stable-same",
          title: "Stable field matches base",
          steps: [],
          oracle: { kind: "differential_json", path: "/api/info", field: "stable" },
        },
      ]
    : [
        {
          id: "version-same",
          title: "Version must match base",
          steps: [],
          oracle: {
            kind: "differential_json",
            path: "/api/info",
            field: "version",
            relation: "same",
          },
        },
      ];
  return parseVerificationProfile({ version: 1, claims });
}

async function evaluateDifferential(
  sessionId: string,
  instanceName: string,
  probe: BaseTargetProbe,
  profile: ReturnType<typeof parseVerificationProfile>,
): Promise<Awaited<ReturnType<typeof runReferee>>> {
  return runReferee({
    sessionId,
    artifactsDir: join(fixtureRoot, `artifacts-${sessionId}`),
    mode: "verified",
    target: { root: fixtureRoot, instance: instanceName },
    profile,
    scenario: [],
    scenarioOverflow: false,
    candidates: [],
    legacyFindings: [],
    detectors: emptyDetectors(),
    budgetExhausted: false,
    probeBase: (path) => probe.fetchBase(path),
    signal: new AbortController().signal,
  });
}

describe("differential base-versus-head oracle e2e", () => {
  test("compares current and base responses and cleans up", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const paths = loadPaths(fixtureRoot);
    const manifest = readManifest(targetPaths(fixtureRoot));
    await buildTarget(paths, manifest);
    const defaultMode = manifest.modes.find((mode) => mode.default)?.id ?? "default";
    const up = await upTarget(paths, manifest, {
      name: "diff-head",
      port: null,
      skipBuild: true,
      mode: defaultMode,
    });
    const probe = new BaseTargetProbe({
      root: fixtureRoot,
      baseRef: "HEAD~1",
      modeId: defaultMode,
    });
    expect(await probe.provision()).toBe(true);
    try {
      const passed = await evaluateDifferential(
        "s-diff-12345678",
        up.state.name,
        probe,
        claimsProfile("pass"),
      );
      expect(passed.verdict).toBe("passed");
      expect(passed.report.claims.map((claim) => claim.outcome)).toEqual(["passed", "passed"]);
      const failed = await evaluateDifferential(
        "s-diff-12345679",
        up.state.name,
        probe,
        claimsProfile("fail"),
      );
      expect(failed.verdict).toBe("failed");
      expect(failed.report.claims[0]?.outcome).toBe("failed");
    } finally {
      await probe.close();
      await downTarget(paths, manifest, { name: up.state.name, all: false });
    }
    expect(probe.error).toBeNull();
    expect(listInstanceNames(paths)).toEqual([]);
    expect(readInstanceState(paths, up.state.name)).toBeNull();
  }, 240_000);
});
