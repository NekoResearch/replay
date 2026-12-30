import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeadlineView } from "../src/core/time-budget.ts";
import { candidateReplayWindow, type CandidateFinding } from "../src/verifier/findings.ts";
import { compressScenarioSteps } from "../src/verifier/scenario.ts";
import { emptyDetectors } from "../src/verifier/oracle.ts";
import {
  createCandidateLedger,
  flushLedgerForDeadline,
  proposeCandidate,
} from "../src/core/findings/ledger.ts";
import { runReferee } from "../src/verifier/referee.ts";

function candidate(stepCount: number, extra: Partial<CandidateFinding> = {}): CandidateFinding {
  return {
    id: "cand-01",
    title: "Late candidate",
    severity: "major",
    expected: "expected",
    actual: "actual",
    oracle: { kind: "text_present", text: "BUG_MARKER" },
    stepCount,
    replayStart: 0,
    replayEnd: stepCount,
    ...extra,
  };
}

function step(index: number) {
  return { driver: "browser" as const, action: "snapshot", args: { index }, evidence: [] };
}

describe("time-bounded verification contracts", () => {
  test("candidate replay windows use the full recorded prefix beyond the old 160-step cap", () => {
    const scenario = Array.from({ length: 320 }, (_, index) => step(index));
    const late = candidate(300, { replayStart: 0, replayEnd: 300 });
    const window = candidateReplayWindow(late, scenario);
    expect(window.complete).toBe(true);
    expect(window.steps.length).toBe(300);
    expect(window.end).toBe(300);
    expect(window.steps[299]?.args["index"]).toBe(299);
    const overflow = candidateReplayWindow(
      candidate(300, { scenarioOverflow: true }),
      scenario,
    );
    expect(overflow.complete).toBe(false);
    expect(overflow.reason).toContain("overflow");
    const incomplete = candidateReplayWindow(candidate(400), scenario);
    expect(incomplete.complete).toBe(false);
  });

  test("compressed candidate traces keep mutating steps and reject hash mismatches", () => {
    const scenario = [
      { driver: "browser" as const, action: "snapshot", args: {}, evidence: [] },
      { driver: "browser" as const, action: "click", args: { ref: "e1" }, evidence: [] },
      { driver: "browser" as const, action: "snapshot", args: {}, evidence: [] },
      { driver: "browser" as const, action: "type", args: { ref: "e2", text: "x" }, evidence: [] },
      ...Array.from({ length: 20 }, (_, index) => ({
        driver: "browser" as const,
        action: "navigate",
        args: { url: `/page-${index}` },
        evidence: [],
      })),
    ];
    const compressed = compressScenarioSteps(scenario);
    expect(compressed.length).toBe(2 + 20);
    expect(compressed.some((item) => item.action === "snapshot")).toBe(false);
    const late = candidate(200);
    const withTrace = candidate(200, {
      replaySteps: compressed,
      traceHash: "mismatch",
    });
    expect(candidateReplayWindow(late, scenario).complete).toBe(false);
    const mismatch = candidateReplayWindow(withTrace, scenario);
    expect(mismatch.complete).toBe(false);
    expect(mismatch.reason).toContain("hash mismatch");
  });

  test("compresses more than 1,000 non-snapshot steps without overflow", () => {
    const scenario = Array.from({ length: 1_500 }, (_, index) => ({
      driver: "browser" as const,
      action: "navigate",
      args: { url: `/p-${index}` },
      evidence: [],
    }));
    const compressed = compressScenarioSteps(scenario);
    expect(compressed.length).toBe(1_500);
    const window = candidateReplayWindow(candidate(1_500, {
      replaySteps: compressed,
    }), scenario);
    expect(window.complete).toBe(true);
    expect(window.steps.length).toBe(1_500);
  });

  test("expired verification deadline preserves unverified candidates", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-deadline-verify-"));
    const artifactsDir = join(root, "artifacts");
    mkdirSync(artifactsDir, { recursive: true });
    try {
      let now = 10_000;
      const deadline = createDeadlineView({ nowMs: () => now }, 10_001);
      now = 10_002;
      const result = await runReferee({
        sessionId: "s-deadline-12345678",
        artifactsDir,
        mode: "ad-hoc",
        target: null,
        profile: null,
        scenario: [step(0)],
        scenarioOverflow: false,
        candidates: [candidate(1)],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        deadline,
        signal: new AbortController().signal,
      });
      expect(result.findings.length).toBe(0);
      expect(result.unverifiedFindings.length).toBe(1);
      expect(result.report.unverifiedFindings).toBe(1);
      expect(result.report.deadlineReached).toBe(true);
      expect(result.report.candidates[0]?.outcome).toBe("unverified");
      expect(result.ledger.events.length).toBeGreaterThan(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("referee accepts a deadline-flushed ledger and preserves candidates", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-flushed-ledger-"));
    const artifactsDir = join(root, "artifacts");
    mkdirSync(artifactsDir, { recursive: true });
    try {
      let ledger = createCandidateLedger();
      ledger = proposeCandidate(ledger, {
        id: "cand-01",
        area: "records",
        title: "Save fails",
        severity: "major",
        expected: "saved",
        actual: "missing",
        invariantId: null,
        oracleKind: "text_present",
        oracleSignature: "{\"kind\":\"text_present\",\"text\":\"x\"}",
        replayAnchor: { checkpointHash: "abc", startStep: 0, endStep: 0 },
        evidencePaths: [],
        dedupeKey: "candidate:cand-01",
        createdAtMs: 10,
      }).ledger;
      ledger = flushLedgerForDeadline(ledger, "exploration deadline reached", 20);
      const result = await runReferee({
        sessionId: "s-flushed-12345678",
        artifactsDir,
        mode: "ad-hoc",
        target: null,
        profile: null,
        scenario: [],
        scenarioOverflow: false,
        candidates: [candidate(0, {
          title: "Save fails",
          expected: "saved",
          actual: "missing",
        })],
        ledger,
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        signal: new AbortController().signal,
      });
      expect(result.unverifiedFindings.length).toBe(1);
      expect(result.report.deadlineReached).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("verification refuses to reset a target while an explorer is attached", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-attached-verify-"));
    const artifactsDir = join(root, "artifacts");
    mkdirSync(join(root, ".replay", "target"), { recursive: true });
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(root, ".replay", "target.json"), JSON.stringify({
      version: 1,
      id: "attached-target",
      name: "Attached target",
      build: {
        kind: "dockerfile",
        dockerfile: ".replay/target/Dockerfile",
        context: ".",
      },
      entryPort: 8080,
    }));
    try {
      const result = await runReferee({
        sessionId: "s-attached-12345678",
        artifactsDir,
        mode: "ad-hoc",
        target: { root, instance: "default" },
        profile: null,
        scenario: [step(0)],
        scenarioOverflow: false,
        candidates: [candidate(1)],
        legacyFindings: [],
        detectors: emptyDetectors(),
        budgetExhausted: false,
        explorerAttached: true,
        signal: new AbortController().signal,
      });
      expect(result.unverifiedFindings.length).toBe(1);
      expect(result.report.candidates[0]?.reason).toContain("explorer attached");
      expect(result.report.confirmedFindings).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
