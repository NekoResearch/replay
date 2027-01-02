import { describe, expect, test } from "bun:test";
import {
  ManifestError,
  parseManifest,
  resolveInsideRoot,
  resolveMode,
} from "../src/manifest.ts";

const minimal = {
  version: 1,
  id: "demo",
  name: "Demo",
  build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
  entryPort: 80,
};

function expectInvalid(raw: unknown, fragment: string): void {
  let error: unknown = null;
  try {
    parseManifest(raw);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(ManifestError);
  const issues = (error as ManifestError).issues.join("\n");
  expect(issues).toContain(fragment);
}

describe("parseManifest", () => {
  test("accepts a minimal dockerfile manifest and fills defaults", () => {
    const manifest = parseManifest(minimal);
    expect(manifest.id).toBe("demo");
    expect(manifest.health).toEqual({ path: "/", expectStatus: 200 });
    expect(manifest.env).toEqual({});
    expect(manifest.limits.readyTimeoutMs).toBe(60_000);
    expect(manifest.limits.memoryMb).toBe(512);
    expect(manifest.modes).toEqual([
      { id: "default", default: true, profiles: [], env: {}, description: null },
    ]);
    expect(manifest.services).toEqual([]);
    expect(manifest.gaps).toEqual([]);
    expect(manifest.observability).toEqual({
      telemetryDir: "/replay/telemetry",
      eventsFile: "events.jsonl",
      proxyAccessFile: "proxy-access.log",
    });
    if (manifest.build.kind !== "dockerfile") {
      throw new Error("expected dockerfile build");
    }
    expect(manifest.build.args).toEqual({});
    expect(manifest.build.target).toBeNull();
  });

  test("accepts a compose manifest", () => {
    const manifest = parseManifest({
      ...minimal,
      build: { kind: "compose", file: ".replay/target/compose.yaml" },
      health: { path: "/health", expectStatus: 204 },
    });
    expect(manifest.build.kind).toBe("compose");
    expect(manifest.health.expectStatus).toBe(204);
  });

  test("an application without a port is used in a terminal", () => {
    const { entryPort: _, ...terminal } = minimal;
    expect(parseManifest(terminal).entryPort).toBeNull();
    expect(parseManifest(minimal).entryPort).toBe(80);
    expectInvalid({ ...terminal, health: { path: "/up" } }, "health: needs entryPort");
    const build = { kind: "compose", file: ".replay/target/compose.yaml" };
    expectInvalid({ ...terminal, build }, "entryPort: is required for a compose build");
  });

  test("rejects unknown top-level keys", () => {
    expectInvalid({ ...minimal, image: "nginx" }, 'unknown key "image"');
  });

  test("rejects path traversal and absolute paths", () => {
    expectInvalid(
      { ...minimal, build: { kind: "dockerfile", dockerfile: "../Dockerfile", context: "." } },
      'must not contain ".."',
    );
    expectInvalid(
      { ...minimal, build: { kind: "dockerfile", dockerfile: "/tmp/Dockerfile", context: "." } },
      "must be a relative POSIX path",
    );
  });

  test("rejects bad ids and ports", () => {
    expectInvalid({ ...minimal, id: "Demo_App" }, "id: must match");
    expectInvalid({ ...minimal, entryPort: 70_000 }, "entryPort");
    expectInvalid({ ...minimal, entryPort: "80" }, "entryPort");
  });

  test("rejects out-of-range limits and wrong types", () => {
    expectInvalid({ ...minimal, limits: { readyTimeoutMs: 10 } }, "limits.readyTimeoutMs");
    expectInvalid({ ...minimal, limits: { memoryMb: 1 } }, "limits.memoryMb");
    expectInvalid({ ...minimal, env: { PORT: 80 } }, "env.PORT: must be a string");
    expectInvalid({ ...minimal, health: { path: "health" } }, "health.path");
  });

  test("rejects unknown build keys", () => {
    const build = {
      kind: "dockerfile",
      dockerfile: ".replay/target/Dockerfile",
      context: ".",
      ports: [],
    };
    expectInvalid({ ...minimal, build }, 'build: unknown key "ports"');
  });

  test("rejects compose manifests that carry dockerfile fields", () => {
    expectInvalid(
      { ...minimal, build: { kind: "compose", file: ".replay/target/compose.yaml", context: "." } },
      "compose mode takes only file",
    );
  });

  test("accepts compose modes, services and gaps", () => {
    const manifest = parseManifest({
      ...minimal,
      build: { kind: "compose", file: ".replay/target/compose.yaml" },
      modes: [
        {
          id: "full",
          default: true,
          profiles: ["full"],
          env: { API_UPSTREAM: "api:3000" },
          description: "all real services",
        },
        { id: "mock", profiles: ["mock"], env: { API_UPSTREAM: "mock:3000" } },
      ],
      services: [
        { id: "web", role: "frontend", kind: "real" },
        { id: "api", role: "backend", kind: "real" },
        { id: "postgres", role: "database", kind: "real" },
        { id: "mock-api", role: "backend", kind: "mock" },
        { id: "stripe", role: "stub", kind: "stub" },
      ],
      gaps: ["Excalidraw Plus is proprietary"],
    });
    if (manifest.build.kind !== "compose") {
      throw new Error("expected compose build");
    }
    expect(manifest.modes.map((mode) => mode.id)).toEqual(["full", "mock"]);
    expect(manifest.services.length).toBe(5);
    expect(manifest.gaps).toEqual(["Excalidraw Plus is proprietary"]);
    expect(resolveMode(manifest, null).id).toBe("full");
    expect(resolveMode(manifest, "mock").env).toEqual({ API_UPSTREAM: "mock:3000" });
  });

  test("rejects mode default and profile mistakes", () => {
    const composeBase = {
      ...minimal,
      build: { kind: "compose", file: ".replay/target/compose.yaml" },
    };
    expectInvalid(
      { ...composeBase, modes: [{ id: "full", default: true }, { id: "mock", default: true }] },
      "exactly one mode must set default: true",
    );
    expectInvalid(
      { ...composeBase, modes: [{ id: "full" }, { id: "mock" }] },
      "exactly one mode must set default: true",
    );
    expectInvalid(
      {
        ...composeBase,
        modes: [{ id: "full", default: true }, { id: "full" }],
      },
      'duplicate mode "full"',
    );
    expectInvalid(
      { ...minimal, modes: [{ id: "full", default: true, profiles: ["full"] }] },
      "only valid for compose builds",
    );
    expectInvalid(
      { ...composeBase, modes: [{ id: "Full", default: true }] },
      "modes[0].id: must match",
    );
    expectInvalid(
      { ...composeBase, modes: [{ id: "full", default: true, extra: true }] },
      'unknown key "extra"',
    );
  });

  test("accepts observability overrides and rejects bad paths or files", () => {
    const manifest = parseManifest({
      ...minimal,
      observability: {
        telemetryDir: "/var/replay/telemetry",
        eventsFile: "service-events.jsonl",
        proxyAccessFile: "access.jsonl",
      },
    });
    expect(manifest.observability.telemetryDir).toBe("/var/replay/telemetry");
    expect(manifest.observability.eventsFile).toBe("service-events.jsonl");
    expectInvalid({ ...minimal, observability: { telemetryDir: "telemetry" } }, "telemetryDir");
    expectInvalid(
      { ...minimal, observability: { telemetryDir: "/replay/../etc" } },
      "telemetryDir",
    );
    expectInvalid(
      { ...minimal, observability: { telemetryDir: "/replay,telemetry" } },
      "telemetryDir",
    );
    expectInvalid({ ...minimal, observability: { eventsFile: "../events" } }, "eventsFile");
    expectInvalid({ ...minimal, observability: { eventsFile: "runtime.jsonl" } }, "eventsFile");
    expectInvalid(
      { ...minimal, observability: { eventsFile: "same.jsonl", proxyAccessFile: "same.jsonl" } },
      "must be different files",
    );
    expectInvalid({ ...minimal, observability: { unknown: true } }, 'unknown key "unknown"');
  });

  test("rejects invalid service inventory and gaps", () => {
    const composeBase = {
      ...minimal,
      build: { kind: "compose", file: ".replay/target/compose.yaml" },
    };
    expectInvalid(
      { ...composeBase, services: [{ id: "api", role: "server", kind: "real" }] },
      "services[0].role: must be one of",
    );
    expectInvalid(
      { ...composeBase, services: [{ id: "api", role: "backend", kind: "fake" }] },
      "services[0].kind: must be one of",
    );
    expectInvalid(
      {
        ...composeBase,
        services: [
          { id: "api", role: "backend", kind: "real" },
          { id: "api", role: "backend", kind: "mock" },
        ],
      },
      'duplicate service "api"',
    );
    expectInvalid({ ...composeBase, gaps: [""] }, "gaps: every entry");
    expectInvalid({ ...composeBase, gaps: "missing backend" }, "gaps: must be an array");
  });
});

describe("resolveMode", () => {
  test("rejects an unknown mode with available names", () => {
    const manifest = parseManifest(minimal);
    expect(() => resolveMode(manifest, "full")).toThrow('unknown mode "full"');
    expect(() => resolveMode(manifest, "full")).toThrow("available modes: default");
  });
});

describe("resolveInsideRoot", () => {
  test("resolves relative paths under the root", () => {
    const resolved = resolveInsideRoot("/repo", ".replay/target/Dockerfile");
    expect(resolved).toBe("/repo/.replay/target/Dockerfile");
    expect(resolveInsideRoot("/repo", ".")).toBe("/repo");
  });

  test("refuses paths that escape the root", () => {
    expect(() => resolveInsideRoot("/repo", "../outside")).toThrow("path escapes root");
  });
});
