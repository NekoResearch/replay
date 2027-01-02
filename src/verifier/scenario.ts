import { z } from "zod";
import { SCENARIO_STEPS_MAX } from "../core/limits.ts";
import { assert } from "../manifest.ts";
import { requestOfStep } from "./http-request.ts";
import { BROWSER_ACTIONS, SHELL_COMMAND_CHARS_MAX } from "./contracts.ts";

export { SCENARIO_STEPS_MAX };

export class ScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScenarioError";
  }
}

export interface ScenarioStep {
  readonly driver: "browser" | "shell" | "http";
  readonly action: string;
  readonly args: Readonly<Record<string, string | number | boolean>>;
  readonly evidence: readonly string[];
  readonly ok?: boolean;
}

const ARG_KEYS_MAX = 8;
const ARGS_JSON_CHARS_MAX = 12_000;
const ELEMENT_ACTIONS: ReadonlySet<string> = new Set([
  "click", "hover", "drag", "type", "select", "upload",
]);
const REQUIRED_ARGS: Readonly<Record<string, readonly string[]>> = {
  type: ["text"], select: ["value"], press: ["key"], navigate: ["url"], scroll: ["direction"],
  resize: ["width", "height"], drag: ["toRef"], upload: ["fileName", "fileContent"],
  tab: ["index"], exec: ["command"], request: ["method", "path"],
};

const evidencePath = z.string().max(500).regex(/^[A-Za-z0-9._/-]+$/)
  .refine((path) => !path.includes("..") && !path.startsWith("/"), "must be relative and safe");
const args = z.record(
  z.string().min(1).max(64),
  z.union([z.string().max(10_000), z.number().finite(), z.boolean()]),
).refine((value) => Object.keys(value).length <= ARG_KEYS_MAX, "has too many keys")
  .refine((value) => JSON.stringify(value).length <= ARGS_JSON_CHARS_MAX, "is too large");
function isHttpRequest(value: Readonly<Record<string, string | number | boolean>>): boolean {
  assert(ARG_KEYS_MAX >= 4, "a request fits into the step arguments");
  try {
    return requestOfStep(value).path.length > 0;
  } catch {
    return false;
  }
}

const common = { args, evidence: z.array(evidencePath).max(4).default([]), ok: z.boolean() };
const stepSchema = z.discriminatedUnion("driver", [
  z.object({ ...common, driver: z.literal("browser"), action: z.enum(BROWSER_ACTIONS) }),
  z.object({
    ...common,
    driver: z.literal("shell"),
    action: z.literal("exec"),
    args: args.refine((value) => {
      const command = value["command"];
      const timeoutMs = value["timeoutMs"] ?? 1_000;
      return typeof command === "string" && command.trim().length > 0 &&
        command.length <= SHELL_COMMAND_CHARS_MAX && !command.includes("\u0000") &&
        typeof timeoutMs === "number" && timeoutMs >= 1_000 && timeoutMs <= 60_000;
    }, "need a bounded command and timeout"),
  }),
  z.object({
    ...common,
    driver: z.literal("http"),
    action: z.literal("request"),
    args: args.refine(isHttpRequest, "need a bounded request"),
  }),
]);

export function parseScenarioStep(raw: unknown): ScenarioStep {
  const withOk = typeof raw === "object" && raw !== null ? { ok: true, ...raw } : raw;
  const parsed = stepSchema.safeParse(withOk);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = `${issue?.path.join(".") ?? "step"} ${issue?.message ?? "is invalid"}`;
    throw new ScenarioError(`scenario step ${detail}`.slice(0, 300));
  }
  const step = parsed.data;
  const missing = (REQUIRED_ARGS[step.action] ?? []).find((key) => step.args[key] === undefined);
  if (missing !== undefined) throw new ScenarioError(`${step.action} step needs ${missing}`);
  const addressed = typeof step.args["ref"] === "string" ||
    typeof step.args["targetRole"] === "string";
  if (ELEMENT_ACTIONS.has(step.action) && !addressed) {
    throw new ScenarioError(`${step.action} step needs ref or targetRole and targetLabel`);
  }
  assert(step.action.length > 0, "parsed scenario step must have an action");
  assert(step.evidence.length <= 4, "parsed scenario evidence must stay bounded");
  return {
    driver: step.driver, action: step.action, args: step.args, evidence: step.evidence, ok: step.ok,
  };
}

export function parseScenarioSteps(raw: unknown): ScenarioStep[] {
  if (!Array.isArray(raw) || raw.length > SCENARIO_STEPS_MAX) {
    throw new ScenarioError("scenario steps must be a bounded array");
  }
  const steps = raw.map(parseScenarioStep);
  assert(steps.length <= SCENARIO_STEPS_MAX, "parsed scenario steps must stay bounded");
  assert(steps.length === raw.length, "every scenario step must be parsed");
  return steps;
}
