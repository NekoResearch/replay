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

export function classifyRuntimeFailure(error: unknown): TargetFailureKind {
  if (error instanceof TargetError) {
    return error.kind;
  }
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (message.includes("quota") || message.includes("401") || message.includes("403") ||
    message.includes("api key") || message.includes("unauthorized") ||
    message.includes("authentication")) {
    return "quota_or_auth_failure";
  }
  if (message.includes("timed out") || message.includes("timeout") ||
    message.includes("deadline")) {
    return "agent_timeout";
  }
  if (message.includes("browser") || message.includes("playwright") ||
    message.includes("chromium") || message.includes("page")) {
    return "browser_failure";
  }
  if (message.includes("model") || message.includes("provider") ||
    message.includes("ai_api") || message.includes("generate")) {
    return "model_provider_failure";
  }
  return "agent_error";
}
