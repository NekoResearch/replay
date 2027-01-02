import type { DiscoveryArm } from "../core/arms.ts";
import type { JobWork } from "../qa/ledger.ts";
import type { Charter } from "../qa/notebook.ts";
import type { VerificationKind } from "../core/verification.ts";
import type { CheckResult } from "../verifier/check.ts";
import type { ShellBackend } from "../verifier/contracts.ts";
import type { FindingSeverity } from "../verifier/verdict.ts";

export type { FindingSeverity, VerificationKind };

export interface Finding {
  readonly id: string;
  readonly status: "confirmed" | "unverified" | "dismissed";
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly steps: string;
  readonly expected: string;
  readonly actual: string;
  readonly reason: string;
  readonly charterId: string;
  readonly occurrences: number;
  readonly evidence: readonly string[];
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
  readonly entryUrl: string | null;
  readonly mode: string;
  readonly revision: string;
  readonly imageId: string | null;
  readonly imageFingerprint: string | null;
}

export interface SessionRecording {
  readonly job: string;
  readonly role: string;
  readonly video: string | null;
  readonly trace: string | null;
}

export type SessionCharter = Pick<Charter, "id" | "area" | "origin" | "status">;

export interface SessionArtifacts {
  readonly recordings: readonly SessionRecording[];
  readonly telemetry: string | null;
  readonly report: string | null;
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
  readonly id: string;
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

export type CompletionReason = "completed" | "deadline" | "token_budget";

export interface SessionRecord {
  readonly id: string;
  readonly label: string | null;
  readonly instruction: string;
  readonly targetUrl: string;
  readonly timeBudgetMs: number;
  readonly deadlineAtMs: number | null;
  readonly maxTokens: number;
  readonly maxCostUsd: number;
  readonly parallel: number;
  readonly targetRoot: string | null;
  readonly targetInstance: string | null;
  readonly targetId: string | null;
  readonly targetName: string | null;
  readonly targetDescription: string | null;
  readonly source: SourceContext | null;
  readonly groupId: string | null;
  readonly arm: DiscoveryArm;
  readonly runsChecks: boolean;
  readonly recording: "full" | "fast";
  readonly confirmsElsewhere?: boolean;
  readonly duplicates?: readonly (readonly string[])[];
  readonly jobs?: readonly JobWork[];
  readonly charters?: readonly SessionCharter[];
  readonly verification: NormalizedVerification | null;
  readonly targetBinding: TargetBinding | null;
  readonly model: string;
  readonly status: SessionStatus;
  readonly verdict: SessionVerdict;
  readonly summary: string | null;
  readonly findings: readonly Finding[];
  readonly unverifiedFindings: readonly Finding[];
  readonly dismissedFindings: readonly Finding[];
  readonly checks: CheckResult | null;
  readonly candidateReport: SessionCandidateReport | null;
  readonly completionReason: CompletionReason | null;
  readonly error: string | null;
  readonly failureKind: string | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly durationMs: number | null;
  readonly stepCount: number;
  readonly artifacts: SessionArtifacts;
  readonly usage: SessionUsage;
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
  readonly targetUrl?: string;
  readonly timeBudgetMs?: number;
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  readonly parallel?: number;
  readonly targetRoot?: string | null;
  readonly targetInstance?: string | null;
  readonly targetId?: string | null;
  readonly model?: string | null;
  readonly recording?: "full" | "fast";
  readonly verification?: VerificationRequest;
}

export interface StartSessionsResponse {
  readonly sessions: readonly SessionRecord[];
  readonly groupId: string | null;
}

export interface SessionDetail {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
}
