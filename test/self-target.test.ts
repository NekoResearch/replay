import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseManifest } from "../src/manifest.ts";
import { parseVerificationProfile } from "../src/verifier/profile.ts";

const root = resolve(import.meta.dir, "..");

function readJson(relative: string): unknown {
  const file = join(root, relative);
  expect(existsSync(file)).toBe(true);
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

describe("self-QA target", () => {
  test("declares an isolated inner Replay target without provider keys", () => {
    const manifest = parseManifest(readJson(".replay/target.json"));
    expect(manifest.id).toBe("replay-self");
    expect(manifest.health).toEqual({ path: "/api/health", expectStatus: 200 });
    expect(manifest.entryPort).toBe(8080);
    expect(manifest.env["REPLAY_WEB_HOST"]).toBe("0.0.0.0");
    expect(manifest.env["REPLAY_WEB_PORT"]).toBe("8080");
    expect(manifest.env["REPLAY_WEB_DATA_DIR"]).toBe("/tmp/replay-self-data/sessions");
    expect(Object.keys(manifest.env).some((key) => key.includes("API_KEY"))).toBe(false);
    expect(manifest.services.map((service) => service.id)).toEqual(["target"]);
    expect(manifest.gaps.length).toBeGreaterThan(0);
  });

  test("ships deterministic health, UI, route and API validation claims", () => {
    const profile = parseVerificationProfile(readJson(".replay/target/verify.json"));
    expect(profile.shell.enabled).toBe(true);
    expect(profile.shell.defaultService).toBe("target");
    expect(profile.reset.strategy).toBe("fresh");
    const ids = profile.claims.map((claim) => claim.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("health-status");
    expect(ids).toContain("home-ui");
    expect(ids).toContain("targets-route");
    expect(ids).toContain("api-target-validation");
    expect(ids).toContain("api-session-validation");
    expect(ids).toContain("api-settings-no-keys");
    expect(profile.claims.every((claim) => claim.required)).toBe(true);
  });

  test("Dockerfile builds the server runtime and UI bundle from the repo", () => {
    const text = readFileSync(join(root, ".replay/target/Dockerfile"), "utf8");
    expect(text).toContain("bun install --frozen-lockfile --production");
    expect(text).toContain("COPY src ./src");
    expect(text).toContain("RUN bun run build:web");
    expect(text).toContain("COPY --from=web /app/web/dist ./web/dist");
    expect(text).toContain('CMD ["bun", "run", "src/server/server.ts"]');
    expect(text).not.toContain("OPENCODE_API_KEY");
  });

  test("Dockerfile copies only files that a fresh clone has", () => {
    const text = readFileSync(join(root, ".replay/target/Dockerfile"), "utf8");
    const sources = text.split("\n")
      .filter((line) => line.startsWith("COPY ") && !line.includes("--from="))
      .flatMap((line) => line.split(" ").slice(1, -1));
    expect(sources.length).toBeGreaterThan(0);
    const ignored = readFileSync(join(root, ".dockerignore"), "utf8").split("\n");
    for (const source of sources) {
      const listed = Bun.spawnSync(["git", "ls-files", "--", source], { cwd: root });
      expect({ source, isTracked: listed.stdout.length > 0 }).toEqual({ source, isTracked: true });
      expect(ignored.filter((line) => line === source || line === `${source}/src`)).toEqual([]);
    }
  });

  test("excludes local state from the Docker build context", () => {
    const text = readFileSync(join(root, ".dockerignore"), "utf8");
    const lines = text.split("\n").map((line) => line.trim());
    expect(lines).toContain("node_modules");
    expect(lines).toContain("data");
    expect(lines).toContain("workingdocs");
    expect(lines).toContain(".git");
  });
});
