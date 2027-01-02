import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManifest, targetPaths } from "../src/state.ts";
import { downTarget, loadPaths, upTarget } from "../src/target.ts";

const docker = Bun.spawnSync(["docker", "info", "--format", "{{.ServerVersion}}"]);
const root = mkdtempSync(join(tmpdir(), "replay-compose-revision-"));
const target = join(root, ".replay", "target");
const SERVE = "httpd -f -p 8080 -h /www";
const COMPOSE = `services:
  proxy:
    image: busybox:1.37
    command: ["sh", "-c", "mkdir -p /www; cat /proc/sys/kernel/random/uuid > /www/boot; ${SERVE}"]
    ports: ["127.0.0.1:\${TARGET_ENTRY_PORT}:8080"]
    volumes: ["data:/www/data"]
    depends_on: [app]
  app:
    build: { context: ../.., dockerfile: .replay/target/Dockerfile }
    volumes: ["data:/data"]
volumes:
  data:
`;

function writeFixture(): void {
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "compose.yaml"), COMPOSE);
  writeFileSync(join(target, "Dockerfile"), "FROM busybox:1.37\nCOPY version /version\n" +
    'CMD ["sh", "-c", "cat /version >> /data/log; exec sleep 3600"]\n');
  writeFileSync(join(root, ".replay", "target.json"), JSON.stringify({
    version: 1, id: "compose-revision-fixture", name: "Compose revision fixture",
    build: { kind: "compose", file: ".replay/target/compose.yaml" },
    entryPort: 8080, health: { path: "/boot", expectStatus: 200 },
    limits: { stopTimeoutSec: 1 }, modes: [{ id: "full", default: true }],
  }));
}

async function start(version: string): Promise<{ boot: string; log: string; port: number }> {
  writeFileSync(join(root, "version"), `${version}\n`);
  const { state } = await upTarget(loadPaths(root), readManifest(targetPaths(root)), {
    name: "default", port: null, skipBuild: false, mode: null });
  const read = async (path: string): Promise<string> =>
    (await fetch(`${state.entryUrl}${path}`)).text();
  expect(state.entryPort).toBeGreaterThan(0);
  return { boot: await read("/boot"), log: await read("/data/log"), port: Number(state.entryPort) };
}

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(docker.exitCode !== 0)("a compose target with changed code", () => {
  test("restarts every service together and keeps the data", async () => {
    writeFixture();
    try {
      const before = await start("one");
      const after = await start("two");
      expect(after.port).toBe(before.port);
      expect(after.log).toBe("one\ntwo\n");
      expect(after.boot).not.toBe(before.boot);
    } finally {
      await downTarget(loadPaths(root), readManifest(targetPaths(root)),
        { name: "default", all: false });
    }
  }, 120_000);
});
