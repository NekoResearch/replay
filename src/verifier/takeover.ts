import { z } from "zod";
import { assert } from "../manifest.ts";
import {
  VIEWPORT_HEIGHT_MAX,
  VIEWPORT_HEIGHT_MIN,
  VIEWPORT_WIDTH_MAX,
  VIEWPORT_WIDTH_MIN,
} from "../core/limits.ts";
import {
  BROWSER_ACTIONS,
  assertBrowserAction,
  type BrowserActionName,
} from "./contracts.ts";

export class TakeoverInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TakeoverInputError";
  }
}

export class TakeoverStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TakeoverStateError";
  }
}

export interface TakeoverRequest {
  readonly action: BrowserActionName;
  readonly args: Readonly<Record<string, unknown>>;
}

const REF_PATTERN = /^e\d{1,4}$/;
const MAX_JSON_CHARS = 3_000;
const refSchema = z.string().regex(REF_PATTERN);
const emptyArgs = z.object({}).strict();
const actionSchemas: Readonly<Record<BrowserActionName, z.ZodTypeAny>> = {
  snapshot: emptyArgs,
  click: z.object({ ref: refSchema }).strict(),
  type: z.object({ ref: refSchema, text: z.string().min(1).max(2_000) }).strict(),
  press: z.object({ key: z.string().min(1).max(40) }).strict(),
  navigate: z.object({ url: z.string().min(1).max(2_000) }).strict(),
  scroll: z
    .object({
      direction: z.enum(["up", "down", "left", "right", "top", "bottom"]),
      amount: z.number().int().min(50).max(2_000).optional(),
    })
    .strict(),
  resize: z
    .object({
      width: z.number().int().min(VIEWPORT_WIDTH_MIN).max(VIEWPORT_WIDTH_MAX),
      height: z.number().int().min(VIEWPORT_HEIGHT_MIN).max(VIEWPORT_HEIGHT_MAX),
    })
    .strict(),
  back: emptyArgs,
  reload: emptyArgs,
};

const bodySchema = z
  .object({
    action: z.string(),
    args: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseTakeoverRequest(raw: unknown): TakeoverRequest {
  assert(BROWSER_ACTIONS.length === 9, "takeover action table must stay complete");
  assert(Object.keys(actionSchemas).length === BROWSER_ACTIONS.length, "schemas complete");
  if (JSON.stringify(raw ?? null).length > MAX_JSON_CHARS) {
    throw new TakeoverInputError("takeover request is too large");
  }
  const parsedBody = bodySchema.safeParse(raw);
  if (!parsedBody.success) {
    throw new TakeoverInputError("takeover request must contain action and optional args");
  }
  let action: BrowserActionName;
  try {
    action = assertBrowserAction(parsedBody.data.action);
  } catch (error) {
    throw new TakeoverInputError(
      error instanceof Error ? error.message : String(error),
    );
  }
  const argsInput = parsedBody.data.args ?? {};
  if (!isPlainRecord(argsInput)) {
    throw new TakeoverInputError("takeover args must be an object");
  }
  const parsedArgs = actionSchemas[action].safeParse(argsInput);
  if (!parsedArgs.success) {
    const issue = parsedArgs.error.issues[0];
    const detail = issue === undefined
      ? "invalid arguments"
      : `${issue.path.join(".") || "args"}: ${issue.message}`;
    throw new TakeoverInputError(detail.slice(0, 300));
  }
  const args = parsedArgs.data as Record<string, unknown>;
  const request: TakeoverRequest = { action, args };
  assert(BROWSER_ACTIONS.includes(request.action), "takeover action must be declared");
  assert(JSON.stringify(request).length <= MAX_JSON_CHARS, "takeover request must stay bounded");
  return request;
}
