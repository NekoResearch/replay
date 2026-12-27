import type { EvalClaim, EvalFaultRule, EvalOracle, EvalStep } from "../types.ts";

export function httpStatus(path: string, expectStatus: number): EvalOracle {
  return { kind: "http_status", path, expectStatus };
}

export function jsonField(
  path: string,
  field: string,
  value: string | number | boolean,
): EvalOracle {
  return { kind: "http_json_equals", path, field, value };
}

export function textPresent(text: string): EvalOracle {
  return { kind: "text_present", text };
}

export function textAbsent(text: string): EvalOracle {
  return { kind: "text_absent", text };
}

export function persistsAfterReload(text: string): EvalOracle {
  return { kind: "persists_after_reload", text };
}

export function shellExit(command: string): EvalOracle {
  return { kind: "shell_exit_zero", command };
}

export function shellContains(command: string, text: string): EvalOracle {
  return { kind: "shell_stdout_contains", command, text };
}

export function shellAbsent(command: string, text: string): EvalOracle {
  return { kind: "shell_stdout_absent", command, text };
}

export function browserStep(action: string, args: Record<string, unknown> = {}): EvalStep {
  return { driver: "browser", action, args, evidence: [] };
}

export function shellStep(command: string): EvalStep {
  return { driver: "shell", action: "exec", args: { command }, evidence: [] };
}

export function navigate(url: string): EvalStep {
  return browserStep("navigate", { url });
}

export function click(ref: string): EvalStep {
  return browserStep("click", { ref });
}

export function typeText(ref: string, text: string): EvalStep {
  return browserStep("type", { ref, text });
}

export function press(key: string): EvalStep {
  return browserStep("press", { key });
}

export function reloadStep(): EvalStep {
  return browserStep("reload");
}

export function backStep(): EvalStep {
  return browserStep("back");
}

export function claim(
  id: string,
  title: string,
  oracle: EvalOracle,
  options: {
    readonly steps?: readonly EvalStep[];
    readonly role?: string;
  } = {},
): EvalClaim {
  const result: {
    id: string;
    title: string;
    role?: string;
    steps?: readonly EvalStep[];
    oracle: EvalOracle;
  } = { id, title, oracle };
  if (options.role !== undefined) {
    result.role = options.role;
  }
  if (options.steps !== undefined) {
    result.steps = options.steps;
  }
  return result;
}

export function faultRule(
  id: string,
  match: string,
  action: "abort" | "status" | "delay",
  count: number,
  status = 503,
): EvalFaultRule {
  return { id, match, action, count, status, method: "GET" };
}
