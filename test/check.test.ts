import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckInputError, runCheck } from "../src/verifier/check.ts";

const root = mkdtempSync(join(tmpdir(), "replay-check-unit-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeFixture(name: string, profile: unknown): string {
  const dir = join(root, name);
  mkdirSync(join(dir, ".replay", "target"), { recursive: true });
  writeFileSync(
    join(dir, ".replay", "target.json"),
    JSON.stringify({
      version: 1,
      id: "check-unit-fixture",
      name: "Check unit fixture",
      build: { kind: "dockerfile", dockerfile: ".replay/target/Dockerfile", context: "." },
      entryPort: 8080,
      health: { path: "/", expectStatus: 200 },
    }),
  );
  if (profile !== undefined) {
    writeFileSync(join(dir, ".replay", "target", "verify.json"), JSON.stringify(profile));
  }
  return dir;
}

describe("deterministic check runner input and plan", () => {
  test("rejects empty checks, unknown ids and base-less differential checks", async () => {
    const empty = writeFixture("empty", undefined);
    await expect(runCheck({ root: empty })).rejects.toBeInstanceOf(CheckInputError);
    const profile = {
      version: 1,
      claims: [
        {
          id: "known",
          title: "Known claim",
          steps: [],
          oracle: { kind: "http_status", path: "/", expectStatus: 200 },
        },
      ],
    };
    const fixture = writeFixture("valid", profile);
    await expect(
      runCheck({ root: fixture, claimIds: ["missing"] }),
    ).rejects.toThrow(CheckInputError);
    const differential = writeFixture("differential", {
      version: 1,
      claims: [
        {
          id: "diff",
          title: "Differential claim",
          steps: [],
          oracle: { kind: "differential_json", path: "/api", field: "ok" },
        },
      ],
    });
    await expect(
      runCheck({ root: differential }),
    ).rejects.toThrow("differential_json checks require --base");
    await expect(
      runCheck({ root: fixture, claimIds: ["known"], timeoutMs: 1 }),
    ).rejects.toThrow("timeoutMs");
  });
});
