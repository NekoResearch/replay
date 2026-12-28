import { assert } from "../../src/manifest.ts";
import type {
  EvalCheck,
  EvalClaimResult,
  EvalDiscoveryArm,
  EvalVariant,
} from "../types.ts";

export interface RefereeClaim {
  readonly claimId: string;
  readonly required: boolean;
  readonly outcome: string;
  readonly reason: string;
}

export interface RefereeShape {
  readonly claims?: readonly RefereeClaim[];
  readonly confirmedFindings?: number;
  readonly quarantinedFindings?: number;
  readonly detectorIssues?: number;
  readonly coverageMet?: boolean;
  readonly budgetExhausted?: boolean;
  readonly runtimeBlocked?: boolean;
}

export interface EvalSessionShape {
  readonly id: string;
  readonly status: string;
  readonly verdict: string;
  readonly error: string | null;
  readonly arm: string | null;
  readonly referee: RefereeShape | null;
  readonly artifacts: Readonly<Record<string, unknown>> | null;
  readonly usage: { readonly totalTokens?: number; readonly costUsd?: number | null } | null;
  readonly durationMs: number | null;
}

export const REQUIRED_ARTIFACT_REFS = [
  "plan",
  "scenario",
  "report",
  "coverage",
  "states",
  "directions",
] as const;

export const REQUIRED_ARTIFACT_FILES = [
  "plan.json",
  "scenario.json",
  "report.json",
  "coverage.json",
  "states.json",
  "directions.json",
] as const;

export function isEvalRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asEvalSession(raw: unknown): EvalSessionShape {
  assert(isEvalRecord(raw), "real session payload must be an object");
  assert(typeof raw["id"] === "string" && raw["id"].length > 0, "real session id required");
  assert(typeof raw["status"] === "string", "real session status required");
  const refereeRaw = raw["referee"];
  const artifactsRaw = raw["artifacts"];
  const usageRaw = raw["usage"];
  const session: EvalSessionShape = {
    id: raw["id"] as string,
    status: raw["status"] as string,
    verdict: typeof raw["verdict"] === "string" ? raw["verdict"] : "unknown",
    error: typeof raw["error"] === "string" ? raw["error"] : null,
    arm: typeof raw["arm"] === "string" ? raw["arm"] : null,
    referee: isEvalRecord(refereeRaw) ? (refereeRaw as unknown as RefereeShape) : null,
    artifacts: isEvalRecord(artifactsRaw) ? artifactsRaw : null,
    usage: isEvalRecord(usageRaw)
      ? {
          totalTokens: typeof usageRaw["totalTokens"] === "number"
            ? usageRaw["totalTokens"]
            : 0,
          costUsd: typeof usageRaw["costUsd"] === "number" ? usageRaw["costUsd"] : null,
        }
      : null,
    durationMs: typeof raw["durationMs"] === "number" ? raw["durationMs"] : null,
  };
  assert(session.id.length > 0, "real session id must not be empty");
  return session;
}

export function armsList(arms: EvalDiscoveryArm): string[] {
  assert(arms === "black-box" || arms === "white-box" || arms === "both", "eval arms valid");
  return arms === "both" ? ["black-box", "white-box"] : [arms];
}

function armsCheck(
  arms: EvalDiscoveryArm,
  sessions: readonly EvalSessionShape[],
): EvalCheck {
  const expected = armsList(arms);
  const observed = new Set(sessions.map((session) => session.arm));
  const missing = expected.filter((arm) => !observed.has(arm));
  const unexpected = [...observed].filter((arm) => arm === null || !expected.includes(arm));
  const passed = missing.length === 0 && unexpected.length === 0;
  return {
    name: "arms",
    passed,
    detail: passed
      ? `observed ${[...observed].join(",")}`
      : `missing=${missing.join(",") || "none"} unexpected=${unexpected.join(",") || "none"}`,
  };
}

export function verdictChecks(
  variant: EvalVariant,
  sessions: readonly EvalSessionShape[],
  arms: EvalDiscoveryArm,
): EvalCheck[] {
  assert(sessions.length >= 1, "eval checks need sessions");
  assert(variant === "clean" || variant === "bug", "eval variant valid");
  const verdicts = sessions.map((session) => session.verdict);
  const completed = sessions.every((session) => session.status === "completed");
  const expected = variant === "clean" ? "inconclusive" : "failed";
  const verdictPassed = variant === "clean"
    ? verdicts.every((verdict) => verdict === "inconclusive")
    : verdicts.includes("failed") &&
      verdicts.every((verdict) => verdict === "failed" || verdict === "inconclusive");
  return [
    {
      name: "completed",
      passed: completed,
      detail: sessions.map((session) => `${session.id}:${session.status}`).join(", "),
    },
    {
      name: "directions",
      passed: sessions.length >= (arms === "both" ? 2 : 1),
      detail: `${sessions.length} session(s)`,
    },
    armsCheck(arms, sessions),
    {
      name: "verdict",
      passed: verdictPassed,
      detail: `expected ${expected}, observed ${verdicts.join(",")}`,
    },
    {
      name: "errors",
      passed: sessions.every((session) => session.error === null),
      detail: sessions.map((session) => session.error ?? "none").join(" | "),
    },
  ];
}

export function claimResults(sessions: readonly EvalSessionShape[]): EvalClaimResult[] {
  assert(sessions.length <= 16, "claim result sessions must stay bounded");
  const claims: EvalClaimResult[] = [];
  for (const session of sessions) {
    for (const claim of session.referee?.claims ?? []) {
      claims.push({
        claimId: claim.claimId,
        outcome: claim.outcome,
        required: claim.required,
        reason: claim.reason,
      });
    }
  }
  assert(claims.length <= 1_000, "claim results must stay bounded");
  return claims;
}

export function refereeCheck(
  variant: EvalVariant,
  sessions: readonly EvalSessionShape[],
): EvalCheck {
  assert(sessions.length >= 1, "referee check needs sessions");
  assert(variant === "clean" || variant === "bug", "referee variant valid");
  const problems: string[] = [];
  let confirmed = 0;
  for (const session of sessions) {
    if (session.referee === null) {
      problems.push(`${session.id}:missing-referee`);
      continue;
    }
    confirmed += session.referee.confirmedFindings ?? 0;
    if (session.referee.runtimeBlocked === true) problems.push(`${session.id}:runtime-blocked`);
    if (session.referee.budgetExhausted === true) problems.push(`${session.id}:budget-exhausted`);
    if (variant === "clean" && (session.referee.confirmedFindings ?? 0) !== 0) {
      problems.push(`${session.id}:confirmed-findings`);
    }
  }
  if (variant === "bug" && confirmed < 1) problems.push("no-confirmed-finding");
  return {
    name: "referee",
    passed: problems.length === 0,
    detail: problems.length === 0
      ? `referee report matched (confirmed=${confirmed})`
      : problems.join(", "),
  };
}

export function noAssistanceCheck(sessions: readonly EvalSessionShape[]): EvalCheck {
  assert(sessions.length >= 1, "assistance check needs sessions");
  const claims = sessions.reduce(
    (sum, session) => sum + (session.referee?.claims?.length ?? 0),
    0,
  );
  assert(claims >= 0, "claim count must be non-negative");
  return {
    name: "no-assistance",
    passed: claims === 0,
    detail: `${claims} profile claims supplied`,
  };
}

export function artifactRefProblems(session: EvalSessionShape): string[] {
  assert(session.id.length > 0, "artifact ref check needs session id");
  assert(REQUIRED_ARTIFACT_REFS.length > 0, "artifact ref list must not be empty");
  const problems: string[] = [];
  for (const key of REQUIRED_ARTIFACT_REFS) {
    const value = session.artifacts?.[key];
    if (typeof value !== "string" || value.length === 0) {
      problems.push(`${key}:missing-ref`);
    }
  }
  return problems;
}

export function artifactManifestProblems(paths: readonly string[] | null): string[] {
  assert(REQUIRED_ARTIFACT_FILES.length > 0, "artifact file list must not be empty");
  if (paths === null) {
    return ["manifest:invalid"];
  }
  const present = new Set(paths);
  const problems: string[] = [];
  for (const file of REQUIRED_ARTIFACT_FILES) {
    if (!present.has(file)) {
      problems.push(`${file}:missing`);
    }
  }
  return problems;
}
