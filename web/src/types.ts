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

export interface DirectionBudget {
  readonly browserActions: number;
  readonly sourceReads: number;
  readonly shellCalls: number;
}

export type DirectionSource =
  | "code-risk"
  | "black-box-lens"
  | "white-box-lens"
  | "claim"
  | "regression"
  | "deterministic";

export interface RiskHypothesis {
  readonly id: string;
  readonly statement: string;
  readonly observable: string;
  readonly entryPath: string | null;
}

export interface PlannedDirection {
  readonly id: string;
  readonly label: string;
  readonly brief: string;
  readonly claimIds: readonly string[];
  readonly regressionIds: readonly string[];
  readonly roleIds: readonly string[];
  readonly arm: DiscoveryArm;
  readonly source: DirectionSource;
  readonly riskHypotheses: readonly RiskHypothesis[];
  readonly entryPaths: readonly string[];
  readonly scope: readonly string[];
  readonly suggestedChecks: readonly string[];
  readonly priority: number;
  readonly budget: DirectionBudget;
}

export interface VerificationPlan {
  readonly version: 1;
  readonly kind: "bootstrap" | "commit" | "pr" | "explore";
  readonly revision: string | null;
  readonly base: string | null;
  readonly targetMode: string | null;
  readonly freshTargets: boolean;
  readonly changedFiles: readonly string[];
  readonly requiredClaimIds: readonly string[];
  readonly optionalClaimIds: readonly string[];
  readonly selectedClaimIds: readonly string[];
  readonly impactedClaims: readonly string[];
  readonly availableRegressionIds: readonly string[];
  readonly selectedRegressionIds: readonly string[];
  readonly impactedRegressions: readonly string[];
  readonly flows: readonly string[];
  readonly gaps: readonly string[];
  readonly shellServices: readonly string[];
  readonly selectionReason: string;
  readonly maxParallel: number;
  readonly directions: readonly PlannedDirection[];
  readonly directionStrategy: string;
  readonly arms: readonly DiscoveryArm[];
}

export interface RiskPlanDropped {
  readonly index: number;
  readonly reason: string;
}

export interface RiskPlanUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number | null;
  readonly estimated: boolean;
}

export interface RiskPlanResult {
  readonly version: 1;
  readonly arm: "white-box";
  readonly model: string;
  readonly kind: VerificationPlan["kind"];
  readonly revision: string | null;
  readonly base: string | null;
  readonly changedFiles: readonly string[];
  readonly allowedFilesCount: number;
  readonly maxDirections: number;
  readonly durationMs: number;
  readonly promptChars: number;
  readonly rawText: string | null;
  readonly directions: readonly PlannedDirection[];
  readonly dropped: readonly RiskPlanDropped[];
  readonly error: string | null;
  readonly usage: RiskPlanUsage;
}

export interface PlanPreviewResponse {
  readonly plan: VerificationPlan;
  readonly source: SourceContext | null;
  readonly verification: VerificationRecord | null;
  readonly targetRoot: string | null;
  readonly targetInstance: string | null;
  readonly planning: RiskPlanResult | null;
}

export interface DirectionsArtifact {
  readonly version: 1;
  readonly arms: readonly DiscoveryArm[];
  readonly selectedDirection: PlannedDirection;
  readonly directions: readonly PlannedDirection[];
  readonly riskPlan: RiskPlanResult | null;
  readonly dropped: readonly RiskPlanDropped[];
  readonly plannerError: string | null;
}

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
  readonly invariantId?: string | null;
  readonly oracleSignature?: string | null;
  readonly profileId?: string | null;
  readonly profileRevision?: string | null;
  readonly profileHash?: string | null;
  readonly evidence?: readonly FindingEvidence[];
  readonly reproduction?: {
    readonly attempts: number;
    readonly reproduced: number;
    readonly deterministic?: boolean;
    readonly outcome: "confirmed" | "unverified" | "disproved" | "rejected";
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
    readonly outcome: "confirmed" | "unverified" | "disproved" | "passed" | "rejected";
    readonly attempts: number;
    readonly reproduced: number;
    readonly deterministic?: boolean;
    readonly reason: string;
  }[];
  readonly confirmedFindings: number;
  readonly unverifiedFindings: number;
  readonly disprovedCandidates?: number;
  readonly rejectedCandidates?: number;
  readonly deadlineReached?: boolean;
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
  readonly discoveryArms?: readonly DiscoveryArm[];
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
  readonly label?: string | null;
  readonly instruction: string;
  readonly targetUrl: string;
  readonly maxSteps: number;
  readonly completionReason?: string | null;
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
  readonly verification?: VerificationRecord | null;
  readonly targetBinding?: TargetBinding | null;
  readonly model: string;
  readonly status: SessionStatus;
  readonly verdict: SessionVerdict;
  readonly summary: string | null;
  readonly findings: readonly Finding[];
  readonly unverifiedFindings?: readonly Finding[];
  readonly referee?: RefereeReport | null;
  readonly candidateReport?: {
    readonly submitted: readonly {
      readonly id: string | null;
      readonly status: "confirmed" | "unverified";
      readonly title: string;
      readonly severity: string;
      readonly expected: string;
      readonly actual: string;
      readonly steps: string;
      readonly occurrenceCount: number;
      readonly limitations: readonly string[];
    }[];
    readonly omitted: number;
  } | null;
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
