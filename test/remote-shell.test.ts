import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SHELL_OUTPUT_CHARS_MAX,
} from "../src/verifier/contracts.ts";
import {
  parseVerificationProfile,
} from "../src/verifier/profile.ts";
import { RemoteShellDriver } from "../src/verifier/remote-shell.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "replay-remote-shell-"));
interface RemoteCall {
  readonly service: string;
  readonly command: string;
  readonly auth: string | null;
  readonly timeoutMs: number;
}

const calls: RemoteCall[] = [];
let unauthorized = false;

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = (await request.json()) as {
      service: string;
      command: string;
      timeoutMs: number;
    };
    calls.push({
      service: body.service,
      command: body.command,
      auth: request.headers.get("authorization"),
      timeoutMs: body.timeoutMs,
    });
    if (body.command === "unauth" || unauthorized) {
      return new Response("no", { status: 401 });
    }
    if (body.command === "oversize") {
      return new Response(`{"stdout":"${"x".repeat(80_000)}"}`, {
        headers: { "content-type": "application/json" },
      });
    }
    if (body.command === "malformed") {
      return new Response("not-json", { headers: { "content-type": "application/json" } });
    }
    if (body.command === "big-field") {
      return Response.json({
        exitCode: 0,
        stdout: "x".repeat(SHELL_OUTPUT_CHARS_MAX + 1),
        stderr: "",
        timedOut: false,
        truncated: false,
      });
    }
    if (body.command === "combined") {
      return Response.json({
        exitCode: 0,
        stdout: "x".repeat(9_000),
        stderr: "y".repeat(9_000),
        timedOut: false,
        truncated: false,
      });
    }
    if (body.command === "timeout") {
      return Response.json({
        exitCode: 124,
        stdout: "partial",
        stderr: "",
        timedOut: true,
        truncated: false,
      });
    }
    if (body.command === "fail") {
      return Response.json({
        exitCode: 7,
        stdout: "",
        stderr: "boom",
        timedOut: false,
        truncated: false,
      });
    }
    return Response.json({
      exitCode: 0,
      stdout: "remote-ok\n",
      stderr: "",
      timedOut: false,
      truncated: false,
    });
  },
});

afterAll(() => {
  server.stop(true);
  delete process.env["REPLAY_REMOTE_RUNNER_TOKEN"];
  rmSync(tempRoot, { recursive: true, force: true });
});

function makeDriver(artifactsDir: string): RemoteShellDriver {
  const profile = parseVerificationProfile({
    version: 1,
    shell: {
      enabled: true,
      defaultService: "app",
      allowedServices: ["app"],
    },
  });
  return new RemoteShellDriver({
    profile,
    artifactsDir,
    endpoint: `http://127.0.0.1:${server.port}/exec`,
  });
}

describe("INV-SHELL-1/2 and INV-DRIVER-2 remote shell backend contract", () => {
  test("executes allowed services, bounds outputs and writes bounded artifacts", async () => {
    process.env["REPLAY_REMOTE_RUNNER_TOKEN"] = "runner-secret";
    const artifactsDir = join(tempRoot, "ok");
    const driver = makeDriver(artifactsDir);
    expect(driver.descriptor.id).toBe("remote-exec:http");
    expect(JSON.stringify(driver.descriptor)).not.toContain("runner-secret");
    driver.start();
    expect(driver.lifecycleState()).toBe("active");
    const ok = await driver.execute("exec", { command: "ok" }, 1);
    expect(ok.ok).toBe(true);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toBe("remote-ok\n");
    expect(ok.artifact).toBe("shell/shell-0001.txt");
    expect(readFileSync(join(artifactsDir, "shell", "shell-0001.txt"), "utf8"))
      .toContain("remote-ok");
    expect(calls.at(-1)?.auth).toBe("Bearer runner-secret");
    expect(calls.at(-1)?.service).toBe("app");
    const beforeRejected = calls.length;
    const rejected = await driver.execute("exec", { command: "ok", service: "db" }, 2);
    expect(rejected.ok).toBe(false);
    expect(rejected.exitCode).toBe(-1);
    expect(rejected.artifact).toBeNull();
    expect(calls.length).toBe(beforeRejected);
    const fail = await driver.execute("exec", { command: "fail" }, 3);
    expect(fail.ok).toBe(false);
    expect(fail.exitCode).toBe(7);
    expect(fail.stderr).toBe("boom");
    const timeout = await driver.execute("exec", { command: "timeout" }, 4);
    expect(timeout.ok).toBe(false);
    expect(timeout.timedOut).toBe(true);
    expect(timeout.error).toBe("shell command timed out");
    expect(timeout.stdout).toBe("partial");
    for (const command of ["big-field", "combined", "oversize", "malformed", "unauth"]) {
      const observation = await driver.execute("exec", { command }, 5);
      expect(observation.ok).toBe(false);
      expect(observation.exitCode).toBe(-1);
    }
    expect(calls.at(-1)?.command).toBe("unauth");
    unauthorized = true;
    const unauthorizedResult = await driver.execute("exec", { command: "ok" }, 6);
    expect(unauthorizedResult.ok).toBe(false);
    expect(unauthorizedResult.error).toContain("HTTP 401");
    await driver.close();
    expect(driver.lifecycleState()).toBe("closed");
    await driver.close();
    expect(driver.lifecycleState()).toBe("closed");
    expect(() => driver.execute("exec", { command: "ok" }, 7)).toThrow();
  });

  test("uses bounded request timeouts and default service when args omit it", async () => {
    unauthorized = false;
    process.env["REPLAY_REMOTE_RUNNER_TOKEN"] = "runner-secret";
    const artifactsDir = join(tempRoot, "timeout-default");
    const driver = makeDriver(artifactsDir);
    driver.start();
    const before = calls.length;
    const result = await driver.execute("exec", { command: "ok", timeoutMs: 1_000 }, 1);
    expect(result.ok).toBe(true);
    expect(calls.length).toBe(before + 1);
    expect(calls.at(-1)?.timeoutMs).toBe(1_000);
    expect(calls.at(-1)?.service).toBe("app");
    expect(existsSync(join(artifactsDir, "shell", "shell-0001.txt"))).toBe(true);
    const bad = await driver.execute("exec", { command: "x".repeat(2_001) }, 2);
    expect(bad.ok).toBe(false);
    expect(calls.length).toBe(before + 1);
    await driver.close();
  });
});
