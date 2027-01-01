import { expect, test } from "bun:test";
import { checkLines } from "../src/cli.ts";

type Result = Parameters<typeof checkLines>[0];

function resultWith(outcome: "passed" | "failed"): Result {
  const claim = { claimId: "home", title: "Home", required: true, outcome, reason: "why",
    evidence: [] };
  return {
    checkId: "check-1", targetId: "app", mode: "default", revision: "abc", verdict: outcome,
    claims: [claim], regressions: [], durationMs: 1_000, artifactsDir: "/tmp/check-1",
    cleanup: { removed: true, error: null },
  } as unknown as Result;
}

test("a check that passes prints its four summary lines", () => {
  const lines = checkLines(resultWith("passed"));
  expect(lines).toHaveLength(4);
  expect(lines[0]).toBe("check app mode=default rev=abc: PASSED");
  expect(lines[1]).toBe("  claims 1/1 passed");
});

test("a check that fails also names the claim", () => {
  const lines = checkLines(resultWith("failed"));
  expect(lines).toHaveLength(5);
  expect(lines[4]).toBe("  claim home: failed why");
});
