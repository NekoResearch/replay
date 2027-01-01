export type FindingSeverity = "blocker" | "major" | "minor" | "note";
export type SessionStatus =
  | "queued"
  | "running"
  | "completed"
  | "completed_deadline"
  | "failed"
  | "stopped";
export type SessionVerdict = "passed" | "failed" | "blocked" | "inconclusive" | "unknown";
export type DiscoveryArm = "black-box" | "white-box";

export interface Finding {
  readonly id?: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly steps: string;
  readonly expected: string;
  readonly actual: string;
  readonly reason?: string;
  readonly charterId?: string;
  readonly occurrences?: number;
  readonly evidence?: readonly (string | { readonly path: string })[];
}

export interface CheckOutcome {
  readonly outcome: string;
  readonly reason: string;
}

export interface CheckResult {
  readonly verdict: SessionVerdict;
  readonly summary: string;
  readonly claims: readonly (CheckOutcome & {
    readonly claimId: string;
    readonly required: boolean;
  })[];
  readonly regressions: readonly (CheckOutcome & {
    readonly regressionId: string;
    readonly title: string;
  })[];
}

export interface Charter {
  readonly id: string;
  readonly area: string;
  readonly mission: string;
  readonly scenarios: readonly string[];
  readonly origin: "survey" | "replan" | "follow-up";
  readonly status: "queued" | "running" | "done" | "interrupted";
  readonly outcome: string | null;
}

export interface Suspicion {
  readonly id: string;
  readonly charterId: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly outcome: "confirmed" | "not_reproduced" | "not_a_bug" | "blocked" | null;
  readonly reason: string | null;
}

export interface Notebook {
  readonly charters: readonly Charter[];
  readonly suspicions: readonly Suspicion[];
  readonly replans: number;
}

export interface SessionRecording {
  readonly job: string;
  readonly role: string;
  readonly video: string | null;
  readonly trace: string | null;
}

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

export interface TargetBinding {
  readonly fresh: boolean;
  readonly instance: string;
  readonly entryUrl: string;
  readonly mode: string;
  readonly revision: string;
  readonly imageId: string | null;
  readonly imageFingerprint: string | null;
}

export interface SessionRecord {
  readonly id: string;
  readonly label?: string | null;
  readonly instruction: string;
  readonly targetUrl: string;
  readonly completionReason?: string | null;
  readonly timeBudgetMs?: number;
  readonly parallel?: number;
  readonly targetId?: string | null;
  readonly targetName?: string | null;
  readonly source?: SourceContext | null;
  readonly groupId?: string | null;
  readonly arm?: DiscoveryArm | null;
  readonly verification?: { readonly kind: string } | null;
  readonly targetBinding?: TargetBinding | null;
  readonly model: string;
  readonly status: SessionStatus;
  readonly verdict: SessionVerdict;
  readonly summary: string | null;
  readonly findings: readonly Finding[];
  readonly unverifiedFindings: readonly Finding[];
  readonly dismissedFindings: readonly Finding[];
  readonly checks: CheckResult | null;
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

export interface SessionDetail {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
}

export interface Health {
  readonly ok: boolean;
  readonly model: string | null;
  readonly modelConfigured: boolean;
  readonly error?: string | null;
  readonly activeSessions: number;
  readonly maxActiveSessions: number;
  readonly chromium?: {
    readonly installed: boolean;
    readonly executablePath: string;
    readonly version: string;
    readonly installCommand: string;
  };
}

export interface Target {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly description: string | null;
  readonly repoRoot: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TargetInput {
  readonly name: string;
  readonly url: string;
  readonly description?: string | null;
  readonly repoRoot?: string | null;
}

export interface ModelOption {
  readonly id: string;
  readonly providerId: string;
  readonly providerName: string;
  readonly modelId: string;
  readonly name: string;
}

export interface ProviderOption {
  readonly id: string;
  readonly name: string;
  readonly configured: boolean;
  readonly keySource: "settings" | "env" | "missing";
  readonly defaultModel: string;
  readonly modelCount: number;
}

export type ModelSource = "settings" | "env" | "default";

export interface PublicSettings {
  readonly model: string | null;
  readonly modelSource: ModelSource;
  readonly providerId: string | null;
  readonly providerName: string | null;
  readonly configured: boolean;
  readonly providers: readonly ProviderOption[];
  readonly error: string | null;
}

export interface ModelsResponse {
  readonly models: readonly ModelOption[];
  readonly providers: readonly ProviderOption[];
  readonly defaultModel: string | null;
  readonly error: string | null;
}
