export type FindingSeverity = "blocker" | "major" | "minor" | "note";
export type SessionStatus = "queued" | "running" | "completed" | "failed" | "stopped";
export type SessionVerdict = "passed" | "failed" | "blocked" | "inconclusive" | "unknown";

export interface FindingEvidence {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface Finding {
  readonly id?: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly steps: string;
  readonly expected: string;
  readonly actual: string;
  readonly evidence?: readonly FindingEvidence[];
  readonly reproduction?: {
    readonly attempts: number;
    readonly reproduced: number;
    readonly deterministic?: boolean;
    readonly outcome: "confirmed" | "quarantined";
    readonly reason: string;
  };
}

export interface RefereeReport {
  readonly version: 1;
  readonly mode: "ad-hoc" | "verified";
  readonly verdict: SessionVerdict;
  readonly summary: string;
  readonly claims: readonly {
    readonly claimId: string;
    readonly required: boolean;
    readonly outcome: string;
    readonly reason: string;
  }[];
  readonly candidates: readonly {
    readonly candidateId: string;
    readonly title: string;
    readonly severity: FindingSeverity;
    readonly outcome: "confirmed" | "quarantined" | "passed";
    readonly attempts: number;
    readonly reproduced: number;
    readonly deterministic?: boolean;
    readonly reason: string;
  }[];
  readonly confirmedFindings: number;
  readonly quarantinedFindings: number;
  readonly detectorIssues: number;
  readonly coverageMet: boolean;
  readonly budgetExhausted: boolean;
  readonly runtimeBlocked: boolean;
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
  readonly playwrightExport?: string | null;
  readonly pytestExport?: string | null;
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

export interface VerificationRecord {
  readonly kind: "bootstrap" | "commit" | "pr" | "explore";
  readonly requestedRevision: string | null;
  readonly revision: string;
  readonly base: string | null;
  readonly freshTargets: boolean;
  readonly resetPolicy: "fresh";
  readonly mode: string | null;
  readonly driverConfig: {
    readonly browser: { readonly driver: "playwright"; readonly engine: string };
    readonly shell: {
      readonly driver: "target-exec" | "remote-http";
      readonly enabled: boolean | null;
    };
    readonly faults?: { readonly plan: string | null };
  };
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
  readonly directionId?: string | null;
  readonly recording?: "full" | "fast";
  readonly verification?: VerificationRecord | null;
  readonly targetBinding?: TargetBinding | null;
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

export interface SnapshotElement {
  readonly ref: string;
  readonly role: string;
  readonly label: string;
  readonly detail: string;
}

export interface BrowserSnapshot {
  readonly url: string;
  readonly title: string;
  readonly elements: readonly SnapshotElement[];
  readonly text: string;
}
