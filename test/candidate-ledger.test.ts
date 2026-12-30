import { describe, expect, test } from "bun:test";
import {
  beginVerification,
  createCandidateLedger,
  deriveCandidates,
  finishVerification,
  flushLedgerForDeadline,
  parseCandidateLedger,
  projectLedger,
  projectReportCandidates,
  proposeCandidate,
  rejectCandidate,
} from "../src/core/findings/ledger.ts";

function proposed(
  id: string,
  title: string,
  severity: "blocker" | "major" | "minor" | "note" = "major",
) {
  return {
    id,
    area: "records",
    title,
    severity,
    expected: "expected",
    actual: "actual",
    invariantId: null,
    oracleKind: "text_present",
    oracleSignature: `oracle-${id}`,
    replayAnchor: { checkpointHash: "abc123", startStep: 0, endStep: 4 },
    evidencePaths: ["steps/0001.png"],
    dedupeKey: `key-${id}`,
    createdAtMs: 100,
  };
}

describe("candidate ledger", () => {
  test("never drops candidates on timeout and projects unverified separately", () => {
    let ledger = createCandidateLedger();
    const first = proposeCandidate(ledger, proposed("cand-01", "Broken save"));
    ledger = first.ledger;
    const second = proposeCandidate(ledger, proposed("cand-02", "Broken delete"));
    ledger = second.ledger;
    expect(deriveCandidates(ledger).length).toBe(2);
    ledger = beginVerification(ledger, "cand-01", 1, 5_000, 200);
    ledger = finishVerification(ledger, "cand-01", {
      attempt: 1,
      sliceMs: 5_000,
      outcome: "confirmed",
      deterministic: true,
      confidence: "confirmed",
      reason: "oracle matched twice",
    }, 250);
    ledger = flushLedgerForDeadline(ledger, "deadline reached", 300);
    const projection = projectLedger(ledger);
    expect(projection.confirmed.map((item) => item.id)).toEqual(["cand-01"]);
    expect(projection.unverified.map((item) => item.id)).toEqual(["cand-02"]);
    expect(projection.unverified[0]?.limitations).toContain("deadline reached");
    expect(projection.all.length).toBe(2);
  });

  test("collapses duplicate observations into occurrence counts", () => {
    let ledger = createCandidateLedger();
    ledger = proposeCandidate(ledger, proposed("cand-01", "Broken save")).ledger;
    const duplicate = proposeCandidate(ledger, {
      ...proposed("cand-02", "Broken save duplicate"),
      dedupeKey: "key-cand-01",
    });
    ledger = duplicate.ledger;
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.candidate.id).toBe("cand-01");
    expect(deriveCandidates(ledger)[0]?.occurrenceCount).toBe(2);
    expect(deriveCandidates(ledger).length).toBe(1);
  });

  test("triage cannot mark unverified confirmed and disproof stays distinct", () => {
    let ledger = createCandidateLedger();
    ledger = proposeCandidate(ledger, proposed("cand-01", "Claim")).ledger;
    ledger = beginVerification(ledger, "cand-01", 1, 1_000, 200);
    ledger = finishVerification(ledger, "cand-01", {
      attempt: 1,
      sliceMs: 1_000,
      outcome: "disproved",
      deterministic: true,
      confidence: "hypothesis",
      reason: "oracle did not fire",
    }, 210);
    expect(projectLedger(ledger).disproved.map((item) => item.id)).toEqual(["cand-01"]);
    expect(projectLedger(ledger).confirmed.length).toBe(0);
  });

  test("reports confirmed findings first with bounded deterministic priority", () => {
    let ledger = createCandidateLedger();
    ledger = proposeCandidate(ledger, proposed("cand-01", "Minor", "minor")).ledger;
    ledger = proposeCandidate(ledger, proposed("cand-02", "Blocker", "blocker")).ledger;
    ledger = beginVerification(ledger, "cand-01", 1, 1_000, 200);
    ledger = finishVerification(ledger, "cand-01", {
      attempt: 1,
      sliceMs: 1_000,
      outcome: "confirmed",
      deterministic: true,
      confidence: "confirmed",
      reason: "matched",
    }, 210);
    ledger = beginVerification(ledger, "cand-02", 1, 1_000, 200);
    ledger = finishVerification(ledger, "cand-02", {
      attempt: 1,
      sliceMs: 1_000,
      outcome: "unverified",
      deterministic: false,
      confidence: "hypothesis",
      reason: "deadline",
    }, 210);
    const report = projectReportCandidates(ledger, 1);
    expect(report.submitted[0]?.id).toBe("cand-01");
    expect(report.omitted).toBe(1);
  });

  test("deadline-flushed unverified candidates can be reverified without crashing", () => {
    let ledger = createCandidateLedger();
    ledger = proposeCandidate(ledger, proposed("cand-01", "Broken save")).ledger;
    ledger = flushLedgerForDeadline(ledger, "deadline reached", 200);
    expect(deriveCandidates(ledger)[0]?.status).toBe("unverified");
    ledger = beginVerification(ledger, "cand-01", 2, 5_000, 210);
    expect(deriveCandidates(ledger)[0]?.status).toBe("verifying");
    ledger = finishVerification(ledger, "cand-01", {
      attempt: 2,
      sliceMs: 5_000,
      outcome: "confirmed",
      deterministic: true,
      confidence: "confirmed",
      reason: "matched after reserve",
    }, 220);
    expect(deriveCandidates(ledger)[0]?.status).toBe("confirmed");
  });

  test("event cap compacts a verifying candidate without breaking the next result", () => {
    let ledger = createCandidateLedger();
    ledger = proposeCandidate(ledger, proposed("cand-01", "Broken save")).ledger;
    ledger = beginVerification(ledger, "cand-01", 1, 5_000, 200);
    for (let index = 0; index < 3_999; index += 1) {
      ledger = proposeCandidate(ledger, {
        ...proposed("cand-01", "Broken save"),
        dedupeKey: "key-cand-01",
      }).ledger;
    }
    ledger = finishVerification(ledger, "cand-01", {
      attempt: 1,
      sliceMs: 5_000,
      outcome: "confirmed",
      deterministic: true,
      confidence: "confirmed",
      reason: "matched",
    }, 300);
    const compacted = deriveCandidates(ledger).find((item) => item.id === "cand-01");
    expect(compacted?.status).toBe("confirmed");
    expect(compacted?.occurrenceCount).toBeGreaterThan(1);
  });

  test("ledger round-trips through json and rejects invalid data", () => {
    let ledger = createCandidateLedger();
    ledger = proposeCandidate(ledger, proposed("cand-01", "Broken save")).ledger;
    ledger = beginVerification(ledger, "cand-01", 1, 1_000, 200);
    const parsed = parseCandidateLedger(JSON.parse(JSON.stringify(ledger)));
    expect(parsed).not.toBeNull();
    expect(deriveCandidates(parsed!).length).toBe(1);
    expect(parseCandidateLedger({ version: 2, events: [] })).toBeNull();
    expect(rejectCandidate(ledger, "cand-01", "invalid oracle", 220).events.length).toBe(3);
  });
});
