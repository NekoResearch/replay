import { assert } from "../manifest.ts";
import {
  SCENARIO_STEPS_MAX,
  VIEWPORT_HEIGHT_MAX,
  VIEWPORT_HEIGHT_MIN,
  VIEWPORT_WIDTH_MAX,
  VIEWPORT_WIDTH_MIN,
} from "../core/limits.ts";
import {
  BROWSER_ACTIONS,
  SHELL_COMMAND_CHARS_MAX,
  assertBrowserAction,
  assertShellAction,
  type BrowserActionName,
} from "./contracts.ts";

export class ScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScenarioError";
  }
}

export { SCENARIO_STEPS_MAX };
const MAX_ARGS_KEYS = 8;
const MAX_ARG_STRING_CHARS = 2_000;
const MAX_ARGS_JSON_CHARS = 4_000;
const MAX_EVIDENCE_PER_STEP = 4;
const MAX_EVIDENCE_PATH_CHARS = 500;
const SERVICE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const EVIDENCE_PATH_PATTERN = /^[A-Za-z0-9._/-]{1,500}$/;

export interface ScenarioStep {
  readonly driver: "browser" | "shell";
  readonly action: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly evidence: readonly string[];
  readonly ok?: boolean;
}

export interface ScenarioRecorder {
  readonly steps: ScenarioStep[];
  overflow: boolean;
}

export function createScenarioRecorder(): ScenarioRecorder {
  return { steps: [], overflow: false };
}

function normalizeArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScenarioError("scenario step args must be an object");
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_ARGS_KEYS) {
    throw new ScenarioError("scenario step args have too many keys");
  }
  const args: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (key.length === 0 || key.length > 64) {
      throw new ScenarioError("scenario step arg key must be bounded");
    }
    if (typeof value === "string") {
      if (value.length > MAX_ARG_STRING_CHARS) {
        throw new ScenarioError("scenario step string argument is too long");
      }
      args[key] = value;
      continue;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new ScenarioError("scenario step numeric argument must be finite");
      }
      args[key] = value;
      continue;
    }
    if (typeof value === "boolean") {
      args[key] = value;
      continue;
    }
    throw new ScenarioError("scenario step arguments must be flat primitives");
  }
  const serialized = JSON.stringify(args);
  if (serialized.length > MAX_ARGS_JSON_CHARS) {
    throw new ScenarioError("scenario step args exceed size limit");
  }
  assert(serialized.length <= MAX_ARGS_JSON_CHARS, "scenario args must stay bounded");
  return args;
}

function normalizeEvidence(raw: unknown): string[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_EVIDENCE_PER_STEP) {
    throw new ScenarioError("scenario step evidence must be a bounded array");
  }
  const evidence: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !EVIDENCE_PATH_PATTERN.test(item) || item.includes("..")) {
      throw new ScenarioError("scenario evidence path must be relative and safe");
    }
    evidence.push(item);
  }
  return evidence;
}

function validateBrowserStep(action: BrowserActionName, args: Record<string, unknown>): void {
  assert(BROWSER_ACTIONS.includes(action), "browser step action must be declared");
  if (action === "snapshot" || action === "back" || action === "reload") {
    return;
  }
  if (action === "click") {
    if (typeof args["ref"] !== "string") {
      throw new ScenarioError("click scenario step needs ref");
    }
    return;
  }
  if (action === "type") {
    if (typeof args["ref"] !== "string" || typeof args["text"] !== "string") {
      throw new ScenarioError("type scenario step needs ref and text");
    }
    return;
  }
  if (action === "press") {
    if (typeof args["key"] !== "string") {
      throw new ScenarioError("press scenario step needs key");
    }
    return;
  }
  if (action === "navigate") {
    if (typeof args["url"] !== "string") {
      throw new ScenarioError("navigate scenario step needs url");
    }
    return;
  }
  if (action === "scroll") {
    if (typeof args["direction"] !== "string") {
      throw new ScenarioError("scroll scenario step needs direction");
    }
    return;
  }
  if (action === "resize") {
    const width = args["width"];
    const height = args["height"];
    if (
      typeof width !== "number" || !Number.isInteger(width) ||
      width < VIEWPORT_WIDTH_MIN || width > VIEWPORT_WIDTH_MAX ||
      typeof height !== "number" || !Number.isInteger(height) ||
      height < VIEWPORT_HEIGHT_MIN || height > VIEWPORT_HEIGHT_MAX
    ) {
      throw new ScenarioError("resize scenario step needs bounded width and height");
    }
  }
}

function validateShellStep(args: Record<string, unknown>): void {
  const command = args["command"];
  if (typeof command !== "string" || command.trim().length === 0) {
    throw new ScenarioError("shell scenario step needs command");
  }
  if (command.length > SHELL_COMMAND_CHARS_MAX || command.includes("\u0000")) {
    throw new ScenarioError("shell scenario command is invalid");
  }
  const service = args["service"];
  if (service !== undefined) {
    if (typeof service !== "string" || !SERVICE_PATTERN.test(service)) {
      throw new ScenarioError("shell scenario service is invalid");
    }
  }
  const timeoutMs = args["timeoutMs"];
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs)) {
      throw new ScenarioError("shell scenario timeout must be an integer");
    }
    if (timeoutMs < 1_000 || timeoutMs > 60_000) {
      throw new ScenarioError("shell scenario timeout out of range");
    }
  }
}

export function parseScenarioStep(raw: unknown): ScenarioStep {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScenarioError("scenario step must be an object");
  }
  const record = raw as Record<string, unknown>;
  const driver = record["driver"];
  const action = record["action"];
  if (driver !== "browser" && driver !== "shell") {
    throw new ScenarioError("scenario step driver must be browser or shell");
  }
  if (typeof action !== "string") {
    throw new ScenarioError("scenario step action must be a string");
  }
  const args = normalizeArgs(record["args"]);
  const evidence = normalizeEvidence(record["evidence"]);
  const okRaw = record["ok"];
  if (okRaw !== undefined && typeof okRaw !== "boolean") {
    throw new ScenarioError("scenario step ok must be a boolean");
  }
  if (driver === "browser") {
    const browserAction = assertBrowserAction(action);
    validateBrowserStep(browserAction, args);
  } else {
    assertShellAction(action);
    validateShellStep(args);
  }
  const step: ScenarioStep = { driver, action, args, evidence, ok: okRaw !== false };
  assert(step.action.length > 0, "parsed scenario step must have action");
  assert(step.evidence.length <= MAX_EVIDENCE_PER_STEP, "scenario evidence bounded");
  return step;
}

export function parseScenarioSteps(raw: unknown): ScenarioStep[] {
  if (!Array.isArray(raw) || raw.length > SCENARIO_STEPS_MAX) {
    throw new ScenarioError("scenario steps must be a bounded array");
  }
  const steps: ScenarioStep[] = [];
  for (const item of raw) {
    steps.push(parseScenarioStep(item));
  }
  assert(steps.length <= SCENARIO_STEPS_MAX, "parsed scenario steps bounded");
  return steps;
}

export function recordScenarioStep(recorder: ScenarioRecorder, raw: ScenarioStep): boolean {
  assert(SCENARIO_STEPS_MAX > 0, "scenario step limit must be positive");
  assert(recorder.steps.length <= SCENARIO_STEPS_MAX, "scenario recorder must stay bounded");
  if (recorder.overflow) {
    return false;
  }
  const step = parseScenarioStep(raw);
  if (recorder.steps.length >= SCENARIO_STEPS_MAX) {
    recorder.overflow = true;
    return false;
  }
  recorder.steps.push(step);
  assert(recorder.steps.length <= SCENARIO_STEPS_MAX, "recorded steps must stay bounded");
  return true;
}

export function scenarioStepSeq(recorder: ScenarioRecorder): number {
  assert(recorder.steps.length >= 0, "scenario steps count must be non-negative");
  assert(recorder.steps.length <= SCENARIO_STEPS_MAX, "scenario steps count must be bounded");
  return recorder.steps.length;
}

export const CANDIDATE_REPLAY_STEPS_MAX = 1_000;

export function compressScenarioSteps(steps: readonly ScenarioStep[]): ScenarioStep[] {
  assert(Array.isArray(steps) && steps.length <= SCENARIO_STEPS_MAX, "scenario compress bounded");
  const kept: ScenarioStep[] = [];
  for (const step of steps) {
    if (step.driver === "browser" && step.action === "snapshot") continue;
    if (kept.length >= CANDIDATE_REPLAY_STEPS_MAX) break;
    kept.push(step);
  }
  assert(kept.length <= CANDIDATE_REPLAY_STEPS_MAX, "compressed scenario bounded");
  return kept;
}
