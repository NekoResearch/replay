import { assert } from "../src/manifest.ts";
import type { SessionRecord } from "../src/server/types.ts";
import type { EvalCheck, EvalClaimResult, EvalDiscoveryArm, EvalVariant } from "./types.ts";

export interface EvalSession {
  readonly id: string;
  readonly status: string;
  readonly verdict: string;
  readonly error: string | null;
  readonly arm: string | null;
  readonly claims: readonly EvalClaimResult[];
  readonly checksPassed: boolean;
  readonly confirmed: number;
  readonly unverified: number;
  readonly budgetExhausted: boolean;
  readonly tokens: number;
  readonly costUsd: number | null;
  readonly durationMs: number;
}

export interface EvalTotals {
  readonly tokens: number;
  readonly costUsd: number | null;
  readonly observed: string;
  readonly confirmed: number;
  readonly unverified: number;
}

const FINISHED_STATUSES = ["completed", "completed_deadline"];
const TIME_BUDGET_MIN_MS = 120_000;
const STARTUP_MARGIN_MS = 90_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asEvalSession(raw: unknown): EvalSession {
  assert(isRecord(raw) && typeof raw["id"] === "string", "a session payload needs an id");
  const record = raw as unknown as Partial<SessionRecord> & { readonly id: string };
  assert(typeof record.status === "string", "a session payload needs a status");
  return {
    id: record.id,
    status: record.status,
    verdict: record.verdict ?? "unknown",
    error: record.error ?? null,
    arm: record.arm ?? null,
    claims: (record.checks?.claims ?? []).map(({ claimId, outcome, required, reason }) =>
      ({ claimId, outcome, required, reason })),
    checksPassed: record.checks?.verdict === "passed",
    confirmed: record.findings?.length ?? 0,
    unverified: record.unverifiedFindings?.length ?? 0,
    budgetExhausted: record.completionReason === "token_budget",
    tokens: record.usage?.totalTokens ?? 0,
    costUsd: record.usage?.costUsd ?? null,
    durationMs: record.durationMs ?? 0,
  };
}

export function isFinished(session: EvalSession): boolean {
  assert(session.status.length > 0, "a session needs a status");
  return FINISHED_STATUSES.includes(session.status);
}

export function timeBudgetFor(timeoutMs: number): number {
  assert(timeoutMs > 0, "an eval timeout must be positive");
  return Math.max(TIME_BUDGET_MIN_MS, timeoutMs - STARTUP_MARGIN_MS);
}

export function armsList(arms: EvalDiscoveryArm): string[] {
  assert(["black-box", "white-box", "both"].includes(arms), "eval arms valid");
  return arms === "both" ? ["black-box", "white-box"] : [arms];
}

export function armsCheck(arms: EvalDiscoveryArm, sessions: readonly EvalSession[]): EvalCheck {
  const expected = armsList(arms);
  const observed = sessions.map((session) => session.arm ?? "none").toSorted();
  assert(expected.length >= 1, "an eval expects at least one arm");
  return {
    name: "arms",
    passed: observed.join() === expected.join(),
    detail: `expected ${expected.join()}, observed ${observed.join() || "none"}`,
  };
}

export function statusChecks(
  sessions: readonly EvalSession[],
  expected: string,
  verdictPassed: boolean,
): EvalCheck[] {
  assert(sessions.length >= 1, "eval checks need sessions");
  assert(expected.length > 0, "eval checks need an expected verdict");
  return [
    {
      name: "completed",
      passed: sessions.every(isFinished),
      detail: sessions.map((session) => `${session.id}:${session.status}`).join(", "),
    },
    {
      name: "verdict",
      passed: verdictPassed,
      detail: `expected ${expected}, observed ${sessions.map((item) => item.verdict).join()}`,
    },
    {
      name: "errors",
      passed: sessions.every((session) => session.error === null),
      detail: sessions.map((session) => session.error ?? "none").join(" | "),
    },
  ];
}

export function discoveryVerdictPassed(
  variant: EvalVariant,
  sessions: readonly EvalSession[],
): boolean {
  const verdicts = sessions.map((session) => session.verdict);
  assert(verdicts.length === sessions.length, "every session has a verdict");
  assert(variant === "clean" || variant === "bug", "eval variant valid");
  if (variant === "clean") {
    return verdicts.length > 0 && verdicts.every((verdict) => verdict === "inconclusive");
  }
  return verdicts.includes("failed") &&
    verdicts.every((verdict) => verdict === "failed" || verdict === "inconclusive");
}

export function findingsCheck(
  variant: EvalVariant,
  sessions: readonly EvalSession[],
  needsFinding: boolean,
): EvalCheck {
  assert(sessions.length >= 1, "a findings check needs sessions");
  const confirmed = sessions.reduce((sum, session) => sum + session.confirmed, 0);
  const problems = sessions.filter((session) => session.budgetExhausted)
    .map((session) => `${session.id}:budget-exhausted`);
  if (variant === "clean" && confirmed > 0) problems.push(`false-findings:${confirmed}`);
  if (variant === "bug" && needsFinding && confirmed < 1) problems.push("no-confirmed-finding");
  assert(confirmed >= 0, "confirmed findings must be non-negative");
  return {
    name: "findings",
    passed: problems.length === 0,
    detail: problems.join(", ") || `confirmed=${confirmed}`,
  };
}

export function noAssistanceCheck(sessions: readonly EvalSession[]): EvalCheck {
  assert(sessions.length >= 1, "an assistance check needs sessions");
  const claims = sessions.reduce((sum, session) => sum + session.claims.length, 0);
  assert(claims >= 0, "claim count must be non-negative");
  return { name: "no-assistance", passed: claims === 0, detail: `${claims} claims supplied` };
}

export function artifactsCheck(
  sessionId: string,
  response: { readonly status: number; readonly body: Record<string, unknown> },
): EvalCheck {
  assert(sessionId.length > 0, "an artifact check needs a session");
  const raw = response.body["artifacts"];
  const paths = Array.isArray(raw) ? raw.filter(isRecord).map((entry) => entry["path"]) : [];
  const passed = response.status === 200 && paths.includes("report.json");
  assert(!passed || paths.length > 0, "a passing artifact check has files");
  return {
    name: `artifacts:${sessionId}`,
    passed,
    detail: passed ? `${paths.length} artifacts` : `report.json missing (${response.status})`,
  };
}

export function sessionTotals(sessions: readonly EvalSession[]): EvalTotals {
  assert(sessions.length <= 16, "session totals must stay bounded");
  const sum = (read: (session: EvalSession) => number): number =>
    sessions.reduce((total, session) => total + read(session), 0);
  const priced = sessions.length > 0 && sessions.every((session) => session.costUsd !== null);
  const totals: EvalTotals = {
    tokens: sum((session) => session.tokens),
    costUsd: priced ? sum((session) => session.costUsd ?? 0) : null,
    observed: [...new Set(sessions.map((session) => session.verdict))].join() || "none",
    confirmed: sum((session) => session.confirmed),
    unverified: sum((session) => session.unverified),
  };
  assert(totals.observed.length > 0, "observed verdict summary must not be empty");
  return totals;
}
