import { assert } from "../manifest.ts";

export const MIN_SESSION_TIME_BUDGET_MS = 120_000;
export const MAX_SESSION_TIME_BUDGET_MS = 4 * 60 * 60_000;
export const EXTERNAL_GRACE_MS = 30_000;
export const DEFAULT_SESSION_TIME_BUDGET_MS = 15 * 60_000;
export const FINALIZE_RATIO = 0.03;
export const FINALIZE_MIN_MS = 10_000;
export const FINALIZE_MAX_MS = 90_000;
export const VERIFY_RESERVE_RATIO = 0.25;
export const VERIFY_RESERVE_MIN_MS = 60_000;
export const VERIFY_RESERVE_MAX_MS = 15 * 60_000;
export const VERIFY_RESERVE_HARD_RATIO = 0.35;

export interface Clock {
  nowMs(): number;
}

export interface DeadlineView {
  readonly startedAtMs: number;
  readonly deadlineAtMs: number;
  remainingMs(): number;
  sliceMs(maxSliceMs: number, minStartMs?: number): number;
  expired(): boolean;
  started(): boolean;
}

export interface SessionSchedule {
  readonly startedAtMs: number;
  readonly totalMs: number;
  readonly deadlineAtMs: number;
  readonly finalizeMs: number;
  readonly verifyReserveMs: number;
  readonly minimumVerifyHoldMs: number;
  readonly exploreMs: number;
  readonly exploreDeadlineAtMs: number;
  readonly internalDeadlineAtMs: number;
  readonly externalDeadlineAtMs: number;
}

export interface SessionScheduleInput {
  readonly startedAtMs: number;
  readonly totalMs: number;
  readonly pendingCandidates?: number;
  readonly measuredAttemptCostMs?: number;
}

export interface TimeLedgerSnapshot {
  readonly exploreAllocatedMs: number;
  readonly verifyReserveMs: number;
  readonly minimumVerifyHoldMs: number;
  readonly borrowedMs: number;
  readonly spentExploreMs: number;
  readonly spentVerifyMs: number;
}

const MAX_PENDING_FOR_RESERVE = 256;
const MAX_ATTEMPT_COST_MS = 600_000;

function clamp(value: number, min: number, max: number): number {
  assert(min <= max, "clamp bounds must be ordered");
  assert(Number.isFinite(value) && Number.isFinite(min) && Number.isFinite(max), "clamp finite");
  return Math.max(min, Math.min(max, value));
}

function assertFiniteNonNegative(value: number, label: string): void {
  assert(typeof value === "number" && Number.isFinite(value), `${label} must be finite`);
  assert(value >= 0, `${label} must be non-negative`);
}

export const systemClock: Clock = {
  nowMs: () => Date.now(),
};

export function createDeadlineView(clock: Clock, deadlineAtMs: number): DeadlineView {
  assert(clock !== null && typeof clock.nowMs === "function", "deadline needs a clock");
  assert(Number.isFinite(deadlineAtMs) && deadlineAtMs > 0, "deadline must be finite and positive");
  const startedAtMs = clock.nowMs();
  assert(startedAtMs >= 0, "clock start must be non-negative");
  const view: DeadlineView = {
    startedAtMs,
    deadlineAtMs,
    remainingMs: () => {
      const remaining = deadlineAtMs - clock.nowMs();
      assert(Number.isFinite(remaining), "remaining time must be finite");
      return Math.max(0, Math.floor(remaining));
    },
    sliceMs: (maxSliceMs: number, minStartMs = 1) => {
      assert(Number.isFinite(maxSliceMs) && maxSliceMs > 0, "slice max must be positive");
      assert(Number.isFinite(minStartMs) && minStartMs >= 0, "min start must be non-negative");
      const remaining = Math.max(0, Math.floor(deadlineAtMs - clock.nowMs()));
      if (remaining < minStartMs || remaining <= 0) {
        return 0;
      }
      return Math.max(1, Math.min(Math.floor(maxSliceMs), remaining));
    },
    expired: () => deadlineAtMs - clock.nowMs() <= 0,
    started: () => clock.nowMs() >= startedAtMs,
  };
  assert(view.deadlineAtMs === deadlineAtMs, "deadline view must keep its deadline");
  assert(view.sliceMs(1_000, 0) <= 1_000, "slice must stay bounded");
  return view;
}

export function computeFinalizeMs(totalMs: number): number {
  assert(Number.isInteger(totalMs) && totalMs >= MIN_SESSION_TIME_BUDGET_MS, "total budget range");
  assert(totalMs <= MAX_SESSION_TIME_BUDGET_MS, "total budget must stay bounded");
  return Math.trunc(clamp(totalMs * FINALIZE_RATIO, FINALIZE_MIN_MS, FINALIZE_MAX_MS));
}

export function computeMinimumVerifyHoldMs(
  totalMs: number,
  pendingCandidates: number,
  measuredAttemptCostMs: number,
): number {
  assert(Number.isInteger(totalMs) && totalMs >= MIN_SESSION_TIME_BUDGET_MS, "total budget range");
  assert(Number.isInteger(pendingCandidates) && pendingCandidates >= 0, "pending count range");
  assert(pendingCandidates <= MAX_PENDING_FOR_RESERVE, "pending candidate count bounded");
  assertFiniteNonNegative(measuredAttemptCostMs, "measured attempt cost");
  assert(measuredAttemptCostMs <= MAX_ATTEMPT_COST_MS, "measured attempt cost bounded");
  const cost = pendingCandidates * measuredAttemptCostMs;
  assert(Number.isFinite(cost), "reserve hold cost must be finite");
  return Math.trunc(Math.min(totalMs * VERIFY_RESERVE_HARD_RATIO, cost));
}

export function computeVerifyReserveMs(
  totalMs: number,
  pendingCandidates: number,
  measuredAttemptCostMs: number,
): number {
  assert(Number.isInteger(totalMs) && totalMs >= MIN_SESSION_TIME_BUDGET_MS, "total budget range");
  assert(totalMs <= MAX_SESSION_TIME_BUDGET_MS, "total budget must stay bounded");
  const base = clamp(totalMs * VERIFY_RESERVE_RATIO, VERIFY_RESERVE_MIN_MS, VERIFY_RESERVE_MAX_MS);
  const hold = computeMinimumVerifyHoldMs(totalMs, pendingCandidates, measuredAttemptCostMs);
  const reserve = Math.max(base, hold);
  assert(reserve >= 0 && reserve < totalMs, "reserve bounded");
  return Math.trunc(reserve);
}

export function buildSessionSchedule(input: SessionScheduleInput): SessionSchedule {
  assert(input !== null && typeof input === "object", "schedule input required");
  assert(Number.isFinite(input.startedAtMs) && input.startedAtMs > 0, "schedule start positive");
  assert(
    Number.isInteger(input.totalMs) &&
      input.totalMs >= MIN_SESSION_TIME_BUDGET_MS &&
      input.totalMs <= MAX_SESSION_TIME_BUDGET_MS,
    "schedule total budget out of range",
  );
  const pending = input.pendingCandidates ?? 0;
  const attemptCost = input.measuredAttemptCostMs ?? 0;
  const finalizeMs = computeFinalizeMs(input.totalMs);
  const verifyReserveMs = computeVerifyReserveMs(input.totalMs, pending, attemptCost);
  const minimumVerifyHoldMs = computeMinimumVerifyHoldMs(input.totalMs, pending, attemptCost);
  const exploreMs = Math.max(0, input.totalMs - finalizeMs - verifyReserveMs);
  const deadlineAtMs = input.startedAtMs + input.totalMs;
  const schedule: SessionSchedule = {
    startedAtMs: input.startedAtMs,
    totalMs: input.totalMs,
    deadlineAtMs,
    finalizeMs,
    verifyReserveMs,
    minimumVerifyHoldMs,
    exploreMs,
    exploreDeadlineAtMs: deadlineAtMs - finalizeMs - verifyReserveMs,
    internalDeadlineAtMs: deadlineAtMs - finalizeMs,
    externalDeadlineAtMs: deadlineAtMs + EXTERNAL_GRACE_MS,
  };
  assert(schedule.exploreDeadlineAtMs >= schedule.startedAtMs, "explore deadline must be future");
  assert(schedule.internalDeadlineAtMs <= schedule.deadlineAtMs, "internal deadline bounded");
  assert(schedule.externalDeadlineAtMs > schedule.deadlineAtMs, "external grace must be positive");
  return schedule;
}

export function deadlineFor(schedule: SessionSchedule, clock: Clock): DeadlineView {
  assert(schedule !== null && typeof schedule === "object", "deadline needs schedule");
  assert(schedule.deadlineAtMs >= schedule.startedAtMs, "schedule deadline must follow start");
  return createDeadlineView(clock, schedule.internalDeadlineAtMs);
}

export function explorationDeadlineFor(schedule: SessionSchedule, clock: Clock): DeadlineView {
  assert(schedule.exploreDeadlineAtMs >= schedule.startedAtMs, "explore deadline valid");
  return createDeadlineView(clock, schedule.exploreDeadlineAtMs);
}

export interface VerificationSliceInput {
  readonly pendingCandidates: number;
  readonly remainingVerifyMs: number;
  readonly attemptCapMs: number;
}

export function fairVerificationSliceMs(input: VerificationSliceInput): number {
  assert(input !== null && typeof input === "object", "slice input required");
  assert(
    Number.isInteger(input.pendingCandidates) && input.pendingCandidates >= 0,
    "pending bounded",
  );
  assertFiniteNonNegative(input.remainingVerifyMs, "remaining verify time");
  assert(Number.isFinite(input.attemptCapMs) && input.attemptCapMs > 0, "attempt cap positive");
  if (input.pendingCandidates === 0 || input.remainingVerifyMs <= 0) {
    return 0;
  }
  const share = Math.floor(input.remainingVerifyMs / input.pendingCandidates);
  const slice = Math.max(0, Math.min(Math.floor(input.attemptCapMs), share));
  assert(slice <= input.attemptCapMs, "verification slice cannot exceed cap");
  assert(slice <= input.remainingVerifyMs, "verification slice cannot exceed remaining");
  return slice;
}

export class SessionTimeLedger {
  readonly schedule: SessionSchedule;
  private spentExplore = 0;
  private spentVerify = 0;
  private borrowed = 0;

  constructor(schedule: SessionSchedule) {
    assert(schedule !== null && typeof schedule === "object", "ledger needs a schedule");
    assert(schedule.verifyReserveMs >= 0 && schedule.exploreMs >= 0, "schedule budgets valid");
    this.schedule = schedule;
  }

  snapshot(): TimeLedgerSnapshot {
    const snapshot: TimeLedgerSnapshot = {
      exploreAllocatedMs: this.schedule.exploreMs,
      verifyReserveMs: this.schedule.verifyReserveMs,
      minimumVerifyHoldMs: this.schedule.minimumVerifyHoldMs,
      borrowedMs: this.borrowed,
      spentExploreMs: this.spentExplore,
      spentVerifyMs: this.spentVerify,
    };
    assert(
      snapshot.borrowedMs >= 0 && snapshot.borrowedMs <= this.schedule.verifyReserveMs,
      "borrow",
    );
    assert(snapshot.spentExploreMs >= 0 && snapshot.spentVerifyMs >= 0, "spent times nonnegative");
    return snapshot;
  }

  availableForExplorationMs(): number {
    const base = Math.max(0, this.schedule.exploreMs - this.spentExplore);
    const loanable = this.loanableVerificationMs();
    return base + loanable;
  }

  loanableVerificationMs(): number {
    const held = Math.max(this.schedule.minimumVerifyHoldMs, this.spentVerify);
    const loanable = this.schedule.verifyReserveMs - held - this.borrowed;
    assert(loanable <= this.schedule.verifyReserveMs, "loanable time bounded by reserve");
    return Math.max(0, loanable);
  }

  loanToExploration(requestedMs: number): number {
    assertFiniteNonNegative(requestedMs, "requested loan");
    const granted = Math.min(Math.floor(requestedMs), this.loanableVerificationMs());
    this.borrowed += granted;
    assert(this.borrowed <= this.schedule.verifyReserveMs, "borrowed time bounded");
    assert(this.loanableVerificationMs() >= 0, "loanable time must not go negative");
    return granted;
  }

  spendExploration(durationMs: number): void {
    assertFiniteNonNegative(durationMs, "exploration duration");
    this.spentExplore += Math.round(durationMs);
    assert(this.spentExplore >= 0, "exploration spend must stay bounded");
  }

  recallBorrowedMs(requestedMs: number): number {
    assertFiniteNonNegative(requestedMs, "requested recall");
    const recalled = Math.min(Math.floor(requestedMs), this.borrowed);
    this.borrowed -= recalled;
    assert(this.borrowed >= 0, "borrowed time cannot go negative");
    assert(this.borrowed <= this.schedule.verifyReserveMs, "borrowed time stays bounded");
    return recalled;
  }

  spendVerification(durationMs: number): void {
    assertFiniteNonNegative(durationMs, "verification duration");
    const total = this.spentVerify + Math.round(durationMs);
    assert(total + this.borrowed <= this.schedule.verifyReserveMs, "verification spend bounded");
    this.spentVerify = total;
    assert(this.availableForExplorationMs() >= 0, "exploration balance cannot go negative");
  }

  verificationRemainingMs(): number {
    const remaining = this.schedule.verifyReserveMs - this.borrowed - this.spentVerify;
    assert(remaining >= 0, "verification remaining must not be negative");
    return remaining;
  }

  remainingTotalMs(nowMs: number): number {
    assert(Number.isFinite(nowMs) && nowMs >= 0, "ledger time must be finite");
    return Math.max(0, Math.floor(this.schedule.internalDeadlineAtMs - nowMs));
  }
}

export interface ReanchoredExploreDeadline {
  readonly exploreDeadlineAtMs: number;
  readonly verifyReserveMs: number;
}

export function reanchorExploreDeadline(
  schedule: SessionSchedule,
  pendingCandidates: number,
  measuredAttemptCostMs: number,
): ReanchoredExploreDeadline {
  assert(schedule !== null && typeof schedule === "object", "reanchor needs schedule");
  const verifyReserveMs = computeVerifyReserveMs(
    schedule.totalMs, pendingCandidates, measuredAttemptCostMs,
  );
  const candidateDeadline = schedule.internalDeadlineAtMs - verifyReserveMs;
  const exploreDeadlineAtMs = Math.max(
    schedule.startedAtMs,
    Math.min(schedule.exploreDeadlineAtMs, candidateDeadline),
  );
  assert(exploreDeadlineAtMs <= schedule.exploreDeadlineAtMs, "explore deadline only tightens");
  assert(exploreDeadlineAtMs >= schedule.startedAtMs, "explore deadline not before start");
  return { exploreDeadlineAtMs, verifyReserveMs };
}
