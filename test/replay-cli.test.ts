import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isTargetCommand } from "../src/cli.ts";
import { chromiumStatus } from "../src/server/chromium.ts";
import { isWebCommand } from "../src/web-cli.ts";

const binary = join(import.meta.dir, "..", "bin", "replay");

function run(args: readonly string[]) {
  return Bun.spawnSync([binary, ...args], { stdout: "pipe", stderr: "pipe" });
}

describe("replay CLI", () => {
  test("routes target and session command names", () => {
    expect(isTargetCommand("build")).toBe(true);
    expect(isTargetCommand("verify")).toBe(true);
    expect(isTargetCommand("check")).toBe(true);
    expect(isTargetCommand("invariant-profile")).toBe(true);
    expect(isTargetCommand("run")).toBe(false);
    expect(isWebCommand("run")).toBe(true);
    expect(isWebCommand("show")).toBe(true);
    expect(isWebCommand("build")).toBe(false);
  });

  test("prints unified usage for help", () => {
    const result = run(["--help"]);
    expect(result.exitCode).toBe(0);
    const stdout = new TextDecoder().decode(result.stdout);
    expect(stdout).toContain("Target commands:");
    expect(stdout).toContain("Session commands:");
    expect(stdout).toContain("check");
    expect(stdout).toContain("Check flags:");
  });

  test("check rejects an unknown claim id before touching Docker", () => {
    const result = run([
      "check",
      "--root",
      join(import.meta.dir, ".."),
      "--claim",
      "missing-claim",
    ]);
    expect(result.exitCode).toBe(2);
    const stderr = new TextDecoder().decode(result.stderr);
    expect(stderr).toContain("unknown claim id");
  });

  test("rejects oversized numeric flags with a typed usage error", () => {
    const result = run([
      "up", "--root", ".", "--port", "00000000000000000000000000000000000000001",
    ]);
    expect(result.exitCode).toBe(2);
    const stderr = new TextDecoder().decode(result.stderr);
    expect(stderr).toContain("must be a bounded integer");
    expect(stderr).not.toContain("assertion failed");
  });

  test("rejects unknown commands with exit code 2", () => {
    const result = run(["definitely-not-a-command"]);
    expect(result.exitCode).toBe(2);
    const stderr = new TextDecoder().decode(result.stderr);
    expect(stderr).toContain("unknown command: definitely-not-a-command");
  });

  test("reports Chromium status and install command", () => {
    const status = chromiumStatus();
    expect(status.executablePath.length).toBeGreaterThan(0);
    expect(status.version.length).toBeGreaterThan(0);
    expect(status.installCommand).toContain(`playwright-core@${status.version}`);
    expect(status.installCommand).toContain("install chromium");
    expect(typeof status.installed).toBe("boolean");
  });

  test("writes and reads a target invariant profile from the CLI", () => {
    const root = mkdtempSync(join(tmpdir(), "replay-invariant-cli-"));
    try {
      const profile = JSON.stringify({
        version: 1,
        id: "cli-shop",
        contracts: [{ id: "total", statement: "total >= 0" }],
      });
      const written = run(["invariant-profile", "--root", root, "--set", profile, "--json"]);
      expect(written.exitCode).toBe(0);
      const writeBody = JSON.parse(new TextDecoder().decode(written.stdout));
      expect(writeBody.id).toBe("cli-shop");
      expect(writeBody.source).toBe("file");
      expect(existsSync(join(root, ".replay", "target", "invariant-profile.json"))).toBe(true);
      const read = run(["invariant-profile", "--root", root, "--json"]);
      expect(read.exitCode).toBe(0);
      const readBody = JSON.parse(new TextDecoder().decode(read.stdout));
      expect(readBody.effective.contracts[0].id).toBe("total");
      const invalid = run(["invariant-profile", "--root", root, "--set", "{"]);
      expect(invalid.exitCode).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("installs the bundled replay-target skill into a custom directory", () => {
    const directory = mkdtempSync(join(tmpdir(), "replay-skill-"));
    try {
      const result = run(["skill", "install", "--dir", directory]);
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(directory, "replay-target", "SKILL.md"))).toBe(true);
      expect(existsSync(join(directory, "replay-target", "references", "stack-pattern.md"))).toBe(
        true,
      );
      const stdout = new TextDecoder().decode(result.stdout);
      expect(stdout).toContain("Installed replay-target skill");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("run fails with the install command when Chromium is missing", async () => {
    let sessionPosts = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/api/health") {
          return Response.json({
            ok: true,
            model: null,
            modelConfigured: true,
            activeSessions: 0,
            maxActiveSessions: 5,
            chromium: {
              installed: false,
              executablePath: "/tmp/replay-missing-chromium",
              version: "1.66.0",
              installCommand: "bunx playwright-core@1.66.0 install chromium",
            },
          });
        }
        if (path === "/api/sessions" && request.method === "POST") {
          sessionPosts += 1;
          return Response.json({ sessions: [] });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    try {
      const proc = Bun.spawn(
        [binary, "run", "--url", "http://127.0.0.1:50700/", "--instruction", "test"],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, REPLAY_WEB_URL: `http://127.0.0.1:${server.port}` },
        },
      );
      const [stderr, exitCode] = await Promise.all([
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("Chromium is not installed at /tmp/replay-missing-chromium");
      expect(stderr).toContain("bunx playwright-core@1.66.0 install chromium");
      expect(sessionPosts).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});
