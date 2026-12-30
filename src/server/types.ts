import type { ShellBackend } from "../verifier/contracts.ts";
import type { RefereeReport } from "../verifier/verdict.ts";
import type { DiscoveryArm } from "../core/arms.ts";
import type { DirectionBudget } from "../core/directions.ts";
import type { VerificationKind } from "../core/verification.ts";
import type { InvariantProfileBinding } from "../core/invariants/profile.ts";

export type { VerificationKind };

export type FindingSeverity = "blocker" | "major" | "minor" | "note";

export interface FindingEvidence {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface FindingReproduction {
  readonly attempts: number;
  readonly reproduced: number;
  readonly deterministic: boolean;
  readonly outcome: "confirmed" | "unverified" | "disproved" | "rejected";
  readonly reason: string;
}

export interface Finding {
  readonly id?: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly steps: string;
  readonly expected: string;
  readonly actual: string;
  readonly invariantId?: string | null;
  readonly oracleSignature?: string | null;
  readonly profileId?: string | null;
  readonly profileRevision?: string | null;
  readonly profileHash?: string | null;
  readonly evidence?: readonly FindingEvidence[];
  readonly reproduction?: FindingReproduction;
}

export type SessionStatus =
  | "queued"
  | "running"
  | "completed"
  | "completed_deadline"
  | "failed"
  | "stopped";
export type SessionVerdict = "passed" | "failed" | "blocked" | "inconclusive" | "unknown";

export type BrowserEngineName = "chromium" | "firefox" | "webkit";

export interface VerificationRequest {
  readonly kind?: VerificationKind;
  readonly revision?: string | null;
  readonly base?: string | null;
  readonly freshTargets?: boolean;
  readonly resetPolicy?: "fresh";
  readonly mode?: string | null;
  readonly discoveryArms?: readonly DiscoveryArm[] | null;
  readonly driverConfig?: {
    readonly browser?: {
      readonly driver?: "playwright";
      readonly engine?: BrowserEngineName;
    };
    readonly shell?: {
      readonly driver?: ShellBackend;
      readonly enabled?: boolean;
    };
    readonly faults?: {
      readonly plan?: string | null;
    };
  };
}

export interface NormalizedVerification {
  readonly kind: VerificationKind;
  readonly requestedRevision: string | null;
  readonly revision: string;
  readonly base: string | null;
  readonly freshTargets: boolean;
  readonly resetPolicy: "fresh";
  readonly mode: string | null;
  readonly discoveryArms: readonly DiscoveryArm[];
  readonly driverConfig: {
    readonly browser: {
      readonly driver: "playwright";
      readonly engine: BrowserEngineName;
    };
    readonly shell: {
      readonly driver: ShellBackend;
      readonly enabled: boolean | null;
    };
    readonly faults: {
      readonly plan: string | null;
    };
  };
}

export interface TargetBinding {
  readonly fresh: boolean;
  readonly instance: string;
  readonly entryUrl: string;
  readonly mode: string;
  readonly revision: string;
  readonly imageId: string | null;
  readonly imageFingerprint: string | null;
}

export interface SessionArtifacts {
  readonly video: string | null;
  readonly trace: string | null;
  readonly telemetry: string | null;
  readonly scenario?: string | null;
  readonly plan?: string | null;
  readonly report?: string | null;
  readonly states?: string | null;
  readonly coverage?: string | null;
  readonly discovery?: string | null;
  readonly directions?: string | null;
  readonly model?: string | null;
  readonly invariants?: string | null;
  readonly crossLensLinks?: string | null;
  readonly playwrightExport?: string | null;
  readonly pytestExport?: string | null;
  readonly ledger?: string | null;
  readonly timeline?: string | null;
  readonly missions?: string | null;
}

export interface SessionUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number | null;
  readonly estimated: boolean;
  readonly steps: number;
}

export interface SourceContext {
  readonly repoRoot: string;
  readonly branch: string;
  readonly revision: string;
  readonly baseBranch: string | null;
  readonly changedFiles: readonly string[];
  readonly diffStat: string;
  readonly diff: string;
  readonly dirty: boolean;
  readonly truncated: boolean;
}

export interface SessionCandidateReportEntry {
  readonly id: string | null;
  readonly status: "confirmed" | "unverified";
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly expected: string;
  readonly actual: string;
  readonly steps: string;
  readonly occurrenceCount: number;
  readonly limitations: readonly string[];
}

export interface SessionCandidateReport {
  readonly submitted: readonly SessionCandidateReportEntry[];
  readonly omitted: number;
}

export interface SessionRecord {
  readonly id: string;
  readonly label?: string | null;
  readonly instruction: string;
  readonly targetUrl: string;
  readonly maxSteps: number;
  readonly completionReason?:
    | "completed"
    | "deadline"
    | "token_budget"
    | "verification_deadline"
    | null;
  readonly timeBudgetMs?: number;
  readonly deadlineAtMs?: number | null;
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  readonly targetRoot: string | null;
  readonly targetInstance: string | null;
  readonly targetId?: string | null;
  readonly targetName?: string | null;
  readonly targetDescription?: string | null;
  readonly source?: SourceContext | null;
  readonly groupId?: string | null;
  readonly direction?: string | null;
  readonly directionId?: string | null;
  readonly arm?: DiscoveryArm | null;
  readonly directionBudget?: DirectionBudget | null;
  readonly recording?: "full" | "fast";
  readonly verification?: NormalizedVerification | null;
  readonly targetBinding?: TargetBinding | null;
  readonly invariantProfile?: InvariantProfileBinding | null;
  readonly model: string;
  readonly status: SessionStatus;
  readonly verdict: SessionVerdict;
  readonly summary: string | null;
  readonly findings: readonly Finding[];
  readonly unverifiedFindings?: readonly Finding[];
  readonly referee?: RefereeReport | null;
  readonly candidateReport?: SessionCandidateReport | null;
  readonly error: string | null;
  readonly failureKind?: string | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly durationMs: number | null;
  readonly stepCount: number;
  readonly artifacts: SessionArtifacts;
  readonly usage?: SessionUsage | null;
}

export interface SessionEvent {
  readonly seq: number;
  readonly ts: number;
  readonly type: string;
  readonly data: Record<string, unknown>;
}

export interface StartSessionRequest {
  readonly label?: string | null;
  readonly instruction: string;
  readonly targetUrl: string;
  readonly maxSteps: number;
  readonly timeBudgetMs?: number;
  readonly deadlineAtMs?: number | null;
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  readonly targetRoot: string | null;
  readonly targetInstance: string | null;
  readonly targetId?: string | null;
  readonly model?: string | null;
  readonly directions?: number | "auto";
  readonly recording?: "full" | "fast";
  readonly verification?: VerificationRequest;
  readonly invariantProfile?: unknown | null;
}

export interface StartSessionsResponse {
  readonly sessions: readonly SessionRecord[];
  readonly groupId: string | null;
}

export interface SessionDetail {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
}

export type { BrowserSnapshot, BrowserSnapshotElement } from "../core/browser-snapshot.ts";

export interface FinishPayload {
  readonly status: SessionVerdict;
  readonly summary: string;
  readonly findings: readonly Finding[];
}
