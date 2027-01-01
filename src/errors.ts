export type TargetFailureKind =
  | "target_provision_failure"
  | "platform_incompatible"
  | "target_reset_failure"
  | "browser_failure"
  | "model_provider_failure"
  | "quota_or_auth_failure"
  | "agent_timeout"
  | "agent_error";

export class TargetError extends Error {
  readonly kind: TargetFailureKind;

  constructor(message: string, kind: TargetFailureKind = "target_provision_failure") {
    super(message);
    this.name = "TargetError";
    this.kind = kind;
  }
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

