import { describe, expect, test } from "bun:test";
import {
  EXTERNAL_GRACE_MS,
  MIN_SESSION_TIME_BUDGET_MS,
  SessionTimeLedger,
  buildSessionSchedule,
  computeFinalizeMs,
  computeVerifyReserveMs,
  createDeadlineView,
  fairVerificationSliceMs,
} from "../src/core/time-budget.ts";

function clockAt(start = 0) {
  let now = start;
  return {
    nowMs: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("session time budget kernel", () => {
  test("computes bounded finalize and reserve ratios", () => {
    expect(computeFinalizeMs(30 * 60_000)).toBe(54_000);
    expect(computeFinalizeMs(60 * 60_000)).toBe(90_000);
    expect(computeFinalizeMs(MIN_SESSION_TIME_BUDGET_MS)).toBe(10_000);
    expect(computeVerifyReserveMs(30 * 60_000, 0, 0)).toBe(450_000);
    expect(computeVerifyReserveMs(60 * 60_000, 0, 0)).toBe(900_000);
    expect(computeVerifyReserveMs(30 * 60_000, 100, 30_000)).toBe(630_000);
  });

  test("builds a 30 minute schedule with exploration, reserve and grace", () => {
    const schedule = buildSessionSchedule({ startedAtMs: 1_000, totalMs: 30 * 60_000 });
    expect(schedule.finalizeMs).toBe(54_000);
    expect(schedule.verifyReserveMs).toBe(450_000);
    expect(schedule.exploreMs).toBe(30 * 60_000 - 54_000 - 450_000);
    expect(schedule.internalDeadlineAtMs).toBe(1_000 + 30 * 60_000 - 54_000);
    expect(schedule.externalDeadlineAtMs).toBe(1_000 + 30 * 60_000 + EXTERNAL_GRACE_MS);
    expect(schedule.exploreDeadlineAtMs).toBeLessThan(schedule.internalDeadlineAtMs);
  });

  test("rejects budgets below the supported minimum and above maximum", () => {
    expect(() => buildSessionSchedule({ startedAtMs: 1, totalMs: 1_000 })).toThrow();
    expect(() => buildSessionSchedule({ startedAtMs: 1, totalMs: 99 * 60 * 60_000 })).toThrow();
  });

  test("deadline views expose monotonic remaining time and bounded slices", () => {
    const clock = clockAt(1_000);
    const deadline = createDeadlineView(clock, 6_000);
    expect(deadline.remainingMs()).toBe(5_000);
    expect(deadline.sliceMs(10_000)).toBe(5_000);
    expect(deadline.sliceMs(2_000)).toBe(2_000);
    clock.advance(4_800);
    expect(deadline.sliceMs(5_000, 200)).toBe(200);
    expect(deadline.sliceMs(5_000, 201)).toBe(0);
    clock.advance(300);
    expect(deadline.expired()).toBe(true);
    expect(deadline.remainingMs()).toBe(0);
  });

  test("time ledger loans only excess reserve and never double-spends", () => {
    const schedule = buildSessionSchedule({
      startedAtMs: 1_000,
      totalMs: 30 * 60_000,
      pendingCandidates: 4,
      measuredAttemptCostMs: 30_000,
    });
    const ledger = new SessionTimeLedger(schedule);
    expect(schedule.minimumVerifyHoldMs).toBe(120_000);
    expect(ledger.loanableVerificationMs()).toBe(330_000);
    expect(ledger.loanToExploration(400_000)).toBe(330_000);
    expect(ledger.loanableVerificationMs()).toBe(0);
    expect(ledger.loanToExploration(100_000)).toBe(0);
    ledger.spendExploration(12_000);
    ledger.spendVerification(30_000);
    expect(ledger.snapshot().borrowedMs).toBe(330_000);
    expect(ledger.verificationRemainingMs()).toBe(schedule.verifyReserveMs - 330_000 - 30_000);
    expect(ledger.availableForExplorationMs()).toBe(schedule.exploreMs - 12_000);
    expect(ledger.recallBorrowedMs(100_000)).toBe(100_000);
    expect(ledger.loanableVerificationMs()).toBe(100_000);
  });

  test("fair verification slices split remaining time across pending candidates", () => {
    expect(fairVerificationSliceMs({
      pendingCandidates: 4,
      remainingVerifyMs: 120_000,
      attemptCapMs: 90_000,
    })).toBe(30_000);
    expect(fairVerificationSliceMs({
      pendingCandidates: 1,
      remainingVerifyMs: 120_000,
      attemptCapMs: 90_000,
    })).toBe(90_000);
    expect(fairVerificationSliceMs({
      pendingCandidates: 0,
      remainingVerifyMs: 120_000,
      attemptCapMs: 90_000,
    })).toBe(0);
  });
});

test("reanchors exploration deadline earlier when measured reserve grows", async () => {
  const { reanchorExploreDeadline } = await import("../src/core/time-budget.ts");
  const schedule = buildSessionSchedule({ startedAtMs: 1_000, totalMs: 30 * 60_000 });
  const base = reanchorExploreDeadline(schedule, 0, 30_000);
  expect(base.exploreDeadlineAtMs).toBe(schedule.exploreDeadlineAtMs);
  const grown = reanchorExploreDeadline(schedule, 100, 30_000);
  expect(grown.verifyReserveMs).toBe(630_000);
  expect(grown.exploreDeadlineAtMs).toBeLessThan(base.exploreDeadlineAtMs);
  expect(grown.exploreDeadlineAtMs).toBeGreaterThanOrEqual(schedule.startedAtMs);
});
