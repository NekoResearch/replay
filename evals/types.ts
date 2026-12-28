export type EvalCategory =
  | "backend"
  | "frontend"
  | "cli"
  | "database"
  | "fullstack"
  | "distributed"
  | "combined"
  | "real-linkding"
  | "real-pocketbase";

export type EvalDifficulty = "easy" | "medium" | "hard" | "super-hard";
export type EvalVariant = "clean" | "bug";
export type EvalDiscoveryArm = "black-box" | "white-box" | "both";
export type EvalSplit = "dev" | "holdout";
export type EvalRunMode = "verify" | "discover";
export type EvalVerificationKind = "bootstrap" | "commit" | "pr" | "explore";

export interface EvalStep {
  readonly driver: "browser" | "shell";
  readonly action: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly evidence?: readonly string[];
}

export interface EvalOracle extends Readonly<Record<string, unknown>> {}

export interface EvalClaim {
  readonly id: string;
  readonly title: string;
  readonly role?: string;
  readonly steps?: readonly EvalStep[];
  readonly oracle: EvalOracle;
}

export interface EvalFaultRule {
  readonly id: string;
  readonly match: string;
  readonly action: "abort" | "status" | "delay";
  readonly count: number;
  readonly status?: number;
  readonly delayMs?: number;
  readonly method?: string;
}

export interface EvalReset {
  readonly strategy: "fresh" | "snapshot" | "endpoint";
  readonly path?: string;
  readonly method?: string;
}

export interface EvalMode {
  readonly id: string;
  readonly default?: boolean;
  readonly env: Readonly<Record<string, string>>;
}

export interface EvalCase {
  readonly id: string;
  readonly category: EvalCategory;
  readonly difficulty: EvalDifficulty;
  readonly title: string;
  readonly scenario: string;
  readonly smoke: boolean;
  readonly split?: EvalSplit;
  readonly claims: readonly EvalClaim[];
  readonly expectedBugFailing: readonly string[];
  readonly instruction?: string;
  readonly kind?: EvalVerificationKind;
  readonly directions?: number | "auto";
  readonly expectedDirections?: number;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly shell?: boolean;
  readonly reset?: EvalReset;
  readonly proxyFaults?: readonly EvalFaultRule[];
  readonly faultPlans?: Readonly<Record<string, readonly EvalFaultRule[]>>;
  readonly faultPlan?: string;
  readonly roleEnv?: boolean;
  readonly modes?: readonly EvalMode[];
  readonly base?: string;
  readonly differential?: boolean;
  readonly compose?: boolean;
}

export interface EvalCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface EvalClaimResult {
  readonly claimId: string;
  readonly outcome: string;
  readonly required: boolean;
  readonly reason: string;
}

export interface EvalVariantResult {
  readonly caseId: string;
  readonly category: EvalCategory;
  readonly difficulty: EvalDifficulty;
  readonly variant: EvalVariant;
  readonly split: EvalSplit;
  readonly mode: EvalRunMode;
  readonly discoveryArms?: EvalDiscoveryArm;
  readonly expectedVerdict: "passed" | "failed" | "inconclusive";
  readonly observedVerdict: string;
  readonly passed: boolean;
  readonly checks: readonly EvalCheck[];
  readonly sessions: readonly string[];
  readonly claims: readonly EvalClaimResult[];
  readonly confirmedFindings: number;
  readonly quarantinedFindings: number;
  readonly durationMs: number;
  readonly tokens: number;
  readonly costUsd: number | null;
  readonly error: string | null;
}

export interface EvalSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
  readonly cleanPassed: number;
  readonly cleanTotal: number;
  readonly bugPassed: number;
  readonly bugTotal: number;
  readonly avgDurationMs: number;
  readonly totalTokens: number;
}

export interface EvalReport {
  readonly version: 1;
  readonly generatedAt: string;
  readonly commit: string;
  readonly model: string | null;
  readonly tier: "smoke" | "full" | "filtered";
  readonly mode: EvalRunMode;
  readonly discoveryArms?: EvalDiscoveryArm;
  readonly results: readonly EvalVariantResult[];
  readonly summary: EvalSummary;
  readonly byCategory: Readonly<Record<string, EvalSummary>>;
  readonly byDifficulty: Readonly<Record<string, EvalSummary>>;
  readonly bySplit: Readonly<Record<string, EvalSummary>>;
}
