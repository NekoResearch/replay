import { describe, expect, test } from "bun:test";
import { parseManifest } from "../src/manifest.ts";
import { TargetError } from "../src/errors.ts";
import { preflightTargetPlatform } from "../src/target.ts";

function manifest(platform: unknown) {
  return parseManifest({
    version: 1,
    id: "platform-target",
    name: "Platform target",
    build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
    entryPort: 8080,
    platform,
  });
}

const hostArch = process.arch === "arm64" ? "arm64" : "amd64";
const opposite = hostArch === "arm64" ? "linux/amd64" : "linux/arm64";

describe("target platform contract", () => {
  test("parses explicit per-service platform policy and rejects malformed values", () => {
    const parsed = manifest({
      default: "linux/amd64",
      services: { app: "linux/arm64" },
      emulation: "always",
    });
    expect(parsed.platform.default).toBe("linux/amd64");
    expect(parsed.platform.services["app"]).toBe("linux/arm64");
    expect(parsed.platform.emulation).toBe("always");
    expect(() => manifest({ default: "windows/amd64" })).toThrow();
    expect(() => manifest({ services: { app: "nope" } })).toThrow();
    expect(() => manifest({ emulation: "sometimes" })).toThrow();
  });

  test("preflight rejects impossible emulation policy with typed platform failure", () => {
    const blocked = manifest({ default: opposite, emulation: "never" });
    let caught: unknown = null;
    try {
      preflightTargetPlatform(blocked);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TargetError);
    expect((caught as TargetError).kind).toBe("platform_incompatible");
    const allowed = manifest({ default: opposite, emulation: "auto" });
    expect(preflightTargetPlatform(allowed)).toBe(opposite);
    const serviceBlocked = manifest({
      services: { app: opposite },
      emulation: "never",
    });
    expect(() => preflightTargetPlatform(serviceBlocked)).toThrow(TargetError);
  });

  test("absent platform uses host default without forcing emulation", () => {
    const parsed = manifest(undefined);
    expect(parsed.platform.default).toBeNull();
    expect(parsed.platform.emulation).toBe("auto");
    expect(preflightTargetPlatform(parsed)).toBeNull();
  });
});
