import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readInstanceState, readManifest, targetPaths } from "../src/state.ts";
import { downTarget, probeHttp, resetTarget, upTarget } from "../src/target.ts";

const dockerAvailable = Bun.spawnSync(["docker", "info"]).exitCode === 0;
const roots: string[] = [];

const BUILDS = {
  container: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
  compose: { kind: "compose", file: ".replay/target/compose.yaml" },
} as const;

function writeFixture(kind: keyof typeof BUILDS): string {
  const root = mkdtempSync(join(tmpdir(), `replay-reset-${kind}-`));
  roots.push(root);
  const dir = join(root, ".replay", "target");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "Dockerfile"), [
    "FROM python:3.13-bookworm",
    "RUN mkdir -p /www && echo ready > /www/index.html",
    'CMD ["sh", "-c", "sleep 2; python3 -m http.server 8080 --directory /www"]',
    "",
  ].join("\n"));
  writeFileSync(join(dir, "compose.yaml"), [
    "services:",
    "  web:",
    "    build:",
    '      context: "."',
    "    ports:",
    '      - "127.0.0.1:${TARGET_ENTRY_PORT}:8080"',
    "",
  ].join("\n"));
  writeFileSync(join(root, ".replay", "target.json"), JSON.stringify({
    version: 1,
    id: `reset-${kind}`,
    name: `Reset ${kind}`,
    build: BUILDS[kind],
    entryPort: 8080,
    health: { path: "/", expectStatus: 200 },
    limits: { readyTimeoutMs: 30_000 },
  }));
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("a reset that is cancelled half way", () => {
  for (const kind of ["container", "compose"] as const) {
    test(`keeps the ${kind} target recoverable`, async () => {
      if (!dockerAvailable) return;
      const paths = targetPaths(writeFixture(kind));
      const manifest = readManifest(paths);
      const name = "reset-test";
      const up = await upTarget(paths, manifest, {
        name, port: null, skipBuild: false, mode: "default", rev: "test",
      });
      try {
        const signal = AbortSignal.timeout(1_500);
        await expect(resetTarget(paths, manifest, name, { signal })).rejects.toThrow();
        expect(readInstanceState(paths, name)?.resetInterrupted).toBe(true);
        const next = await resetTarget(paths, manifest, name);
        expect(next.state.entryUrl).toBe(up.state.entryUrl);
        expect(next.state.resetInterrupted).toBeUndefined();
        expect((await probeHttp(String(next.state.entryUrl))).status).toBe(200);
      } finally {
        await downTarget(paths, manifest, { name, all: false });
      }
    }, 120_000);
  }
});
