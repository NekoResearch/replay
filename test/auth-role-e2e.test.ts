import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromiumStatus } from "../src/server/chromium.ts";
import { readManifest, targetPaths } from "../src/state.ts";
import { buildTarget, downTarget, loadPaths, upTarget } from "../src/target.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";
import { runReferee } from "../src/verifier/referee.ts";

const dockerProbe = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"], {
  stdout: "pipe",
  stderr: "pipe",
});
const dockerAvailable = dockerProbe.exitCode === 0;
const chromiumAvailable = chromiumStatus().installed;
const fixtureRoot = mkdtempSync(join(tmpdir(), "replay-auth-role-"));
const SECRET = "role-test-secret-42";

const SERVER_PY = `import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs


LOGIN_HTML = """<!doctype html>
<title>Login</title>
<form method="post" action="/login">
<input name="username" autocomplete="username">
<input name="password" type="password" autocomplete="current-password">
<button type="submit">Sign in</button>
</form>"""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/health":
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
            return
        if self.path == "/login":
            self.send_response(200)
            self.send_header("content-type", "text/html")
            self.end_headers()
            self.wfile.write(LOGIN_HTML.encode())
            return
        if self.path == "/dashboard":
            if "session=valid" in self.headers.get("Cookie", ""):
                body = b"<!doctype html><title>Dashboard</title><h1>Admin dashboard</h1>"
                self.send_response(200)
                self.send_header("content-type", "text/html")
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(302)
                self.send_header("Location", "/login")
                self.end_headers()
            return
        self.send_response(302)
        self.send_header("Location", "/dashboard")
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode()
        params = parse_qs(raw)
        user = params.get("username", [""])[0]
        password = params.get("password", [""])[0]
        valid_user = user == os.environ["EXPECTED_USER"]
        valid_password = password == os.environ["EXPECTED_PASSWORD"]
        if self.path == "/login" and valid_user and valid_password:
            self.send_response(302)
            self.send_header("Location", "/dashboard")
            self.send_header("Set-Cookie", "session=valid; Path=/")
            self.end_headers()
            return
        self.send_response(401)
        self.end_headers()
        self.wfile.write(b"Login failed")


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
    join(fixtureRoot, ".replay", "target", "verify.json"),
    JSON.stringify({
      version: 1,
      roles: [
        {
          id: "admin",
          username_env: "REPLAY_TEST_ADMIN_USER",
          password_env: "REPLAY_TEST_ADMIN_PASSWORD",
          login: {
            path: "/login",
            username_selector: "input[name=username]",
            password_selector: "input[name=password]",
            submit_selector: "button[type=submit]",
            success_path: "/dashboard",
          },
        },
      ],
      claims: [
        {
          id: "admin-dashboard",
          title: "Admin role reaches dashboard",
          role: "admin",
          steps: [],
          oracle: { kind: "text_present", text: "Admin dashboard" },
        },
      ],
    }),
  );
  writeFileSync(
    join(fixtureRoot, ".replay", "target.json"),
    JSON.stringify({
      version: 1,
      id: "auth-role-fixture",
      name: "Auth role fixture",
      build: {
        kind: "dockerfile",
        dockerfile: ".replay/target/Dockerfile",
        context: ".",
      },
      entryPort: 8080,
      health: { path: "/health", expectStatus: 200 },
      limits: { readyTimeoutMs: 20_000 },
      env: {
        EXPECTED_USER: "admin",
        EXPECTED_PASSWORD: SECRET,
      },
    }),
  );
}

afterAll(() => {
  delete process.env["REPLAY_TEST_ADMIN_USER"];
  delete process.env["REPLAY_TEST_ADMIN_PASSWORD"];
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("auth profile role e2e", () => {
  test("authenticates a claim role without leaking credentials and blocks unset env", async () => {
    if (!dockerAvailable || !chromiumAvailable) {
      return;
    }
    writeFixture();
    const paths = loadPaths(fixtureRoot);
    const manifest = readManifest(targetPaths(fixtureRoot));
    await buildTarget(paths, manifest);
    const defaultMode = manifest.modes.find((mode) => mode.default)?.id ?? "default";
    const up = await upTarget(paths, manifest, {
      name: "auth-test",
      port: null,
      skipBuild: true,
      mode: defaultMode,
    });
    const profile = parseVerificationProfile(
      JSON.parse(
        await Bun.file(join(fixtureRoot, ".replay", "target", "verify.json")).text(),
      ),
    );
    process.env["REPLAY_TEST_ADMIN_USER"] = "admin";
    process.env["REPLAY_TEST_ADMIN_PASSWORD"] = SECRET;
    const artifactsDir = join(fixtureRoot, "artifacts-pass");
    try {
      const passed = await runReferee({
        sessionId: "s-auth-12345678",
        artifactsDir,
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal: new AbortController().signal,
      });
      expect(passed.verdict).toBe("passed");
      expect(passed.report.claims.map((claim) => claim.outcome)).toEqual(["passed"]);
      expect(JSON.stringify(passed.report)).not.toContain(SECRET);
      expect(passed.scenarioJson).not.toContain(SECRET);
      const replayDir = join(artifactsDir, "repro", "claim-admin-dashboard");
      expect(existsSync(join(replayDir, "steps", "role-login.png"))).toBe(true);
      delete process.env["REPLAY_TEST_ADMIN_PASSWORD"];
      const blocked = await runReferee({
        sessionId: "s-auth-12345679",
        artifactsDir: join(fixtureRoot, "artifacts-blocked"),
        mode: "verified",
        target: { root: fixtureRoot, instance: up.state.name },
        profile,
        scenario: [],
        scenarioOverflow: false,
        candidates: [],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal: new AbortController().signal,
      });
      expect(blocked.verdict).toBe("blocked");
      expect(blocked.report.claims[0]?.outcome).toBe("blocked");
      expect(blocked.report.claims[0]?.reason).toContain("credentials are not configured");
      expect(JSON.stringify(blocked.report)).not.toContain(SECRET);
    } finally {
      await downTarget(paths, manifest, { name: up.state.name, all: false });
    }
    expect(existsSync(join(fixtureRoot, ".replay", ".state", "target", "auth-test.json")))
      .toBe(false);
  }, 180_000);
});
