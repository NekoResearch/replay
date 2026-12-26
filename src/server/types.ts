import type { RefereeReport } from "../verifier/verdict.ts";

export type FindingSeverity = "blocker" | "major" | "minor" | "note";

export interface FindingEvidence {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface FindingReproduction {
  readonly attempts: number;
  readonly reproduced: number;
  readonly outcome: "confirmed" | "quarantined";
  readonly reason: string;
}

export interface Finding {
  readonly id?: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly steps: string;
  readonly expected: string;
  readonly actual: string;
  readonly evidence?: readonly FindingEvidence[];
  readonly reproduction?: FindingReproduction;
}

export type SessionStatus = "queued" | "running" | "completed" | "failed" | "stopped";
export type SessionVerdict = "passed" | "failed" | "blocked" | "inconclusive" | "unknown";

export interface SessionArtifacts {
  readonly video: string | null;
  readonly trace: string | null;
  readonly telemetry: string | null;
  readonly scenario?: string | null;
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

export interface SessionRecord {
  readonly id: string;
  readonly instruction: string;
  readonly targetUrl: string;
  readonly maxSteps: number;
  readonly targetRoot: string | null;
  readonly targetInstance: string | null;
  readonly targetId?: string | null;
  readonly targetName?: string | null;
  readonly targetDescription?: string | null;
  readonly source?: SourceContext | null;
  readonly groupId?: string | null;
  readonly direction?: string | null;
  readonly recording?: "full" | "fast";
  readonly model: string;
  readonly status: SessionStatus;
  readonly verdict: SessionVerdict;
  readonly summary: string | null;
  readonly findings: readonly Finding[];
  readonly quarantinedFindings?: readonly Finding[];
  readonly referee?: RefereeReport | null;
  readonly error: string | null;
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
  readonly instruction: string;
  readonly targetUrl: string;
  readonly maxSteps: number;
  readonly targetRoot: string | null;
  readonly targetInstance: string | null;
  readonly targetId?: string | null;
  readonly model?: string | null;
  readonly directions?: number;
  readonly recording?: "full" | "fast";
}

export interface StartSessionsResponse {
  readonly sessions: readonly SessionRecord[];
  readonly groupId: string | null;
}

export interface SessionDetail {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
}

export interface BrowserSnapshotElement {
  readonly ref: string;
  readonly role: string;
  readonly label: string;
  readonly detail: string;
}

export interface BrowserSnapshot {
  readonly url: string;
  readonly title: string;
  readonly elements: readonly BrowserSnapshotElement[];
  readonly text: string;
}

export interface FinishPayload {
  readonly status: SessionVerdict;
  readonly summary: string;
  readonly findings: readonly Finding[];
}
