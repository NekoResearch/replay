import { setTimeout } from "node:timers/promises";
import {
  APICallError,
  generateText,
  tool,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai";
import type { z } from "zod";
import { assert } from "../manifest.ts";
import { BrowserLostError } from "../verifier/contracts.ts";
import type { UsageMeter, UsageTotals } from "./usage.ts";

export interface ToolOutput {
  readonly text: string;
  readonly screenshot?: Uint8Array | null;
  readonly end?: boolean;
}

export interface AgentTool {
  readonly description: string;
  readonly schema: z.ZodType;
  readonly run: (input: never) => Promise<ToolOutput>;
}

export interface SessionModel {
  readonly model: LanguageModel;
  readonly usage: UsageMeter;
  acceptsImages: boolean;
  resumeAtMs?: number;
}

export interface TurnLoopOptions {
  readonly session: SessionModel;
  readonly system: string;
  readonly prompt: string;
  readonly tools: Readonly<Record<string, AgentTool>>;
  readonly turnsMax: number;
  readonly signal: AbortSignal;
  readonly windDown?: AbortSignal;
  readonly beforeTurn?: (signal: AbortSignal) => Promise<void>;
  readonly onText?: (text: string) => void;
  readonly onUsage?: (usage: UsageTotals) => void;
  readonly onTurn?: (modelMs: number) => void;
  readonly retryDelayMs?: number;
}

export type TurnLoopEnd = "finished" | "turns" | "silent";

export class FatalModelError extends Error {
  constructor(message: string, readonly kind: "provider" | "budget") {
    super(message);
    this.name = "FatalModelError";
  }
}

const MODEL_TIMEOUT_MS = 120_000;
const MODEL_ATTEMPTS_MAX = 3;
const CALLS_PER_TURN_MAX = 60;
const RETRY_DELAY_MS = 2_000;
const RATE_DELAY_MAX_MS = 120_000;
const BUSY_CALLS_MAX = 10;
const BUSY_DELAY_MAX_MS = 60_000;
const TOOL_CALLS_PER_TURN_MAX = 8;
const TURNS_LIMIT = 200;
const WIND_DOWN_TURNS = 4;
const SILENT_TURNS_MAX = 3;
const OUTPUT_TOKENS_MAX = 8_000;
const TRANSCRIPT_CHARS_MAX = 160_000;
const RESULTS_KEPT_WHOLE = [8, 4, 2, 1] as const;
const OLD_RESULT_CHARS = 400;
const SCREENSHOTS_KEPT = 2;

function errorText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).slice(0, 600);
  assert(text.length <= 600, "model error text must stay bounded");
  return text.length > 0 ? text : "unknown error";
}

function statedWaitMs(error: unknown): number | null {
  if (!APICallError.isInstance(error) || error.statusCode !== 429) return null;
  const header = error.responseHeaders?.["retry-after"] ?? "";
  const stated = /retry in ([\d.]+) ?s/i.exec(error.message)?.[1] ?? header;
  const waitMs = Math.ceil(Number.parseFloat(stated) * 1_000);
  assert(error.statusCode === 429, "only a rate limit states a wait");
  return Number.isSafeInteger(waitMs) && waitMs > 0 ? waitMs : null;
}

export function isFatalProviderError(error: unknown): boolean {
  const status = APICallError.isInstance(error) ? error.statusCode ?? 0 : 0;
  assert(Number.isInteger(status), "provider status must be an integer");
  if (status === 401 || status === 402 || status === 403) return true;
  if ((statedWaitMs(error) ?? 0) > RATE_DELAY_MAX_MS) return true;
  return /insufficient (balance|credit|quota)|quota (exceeded|exhausted)|usage limit|billing/i
    .test(errorText(error));
}

export function rateLimitDelayMs(error: unknown): number | null {
  const delayMs = statedWaitMs(error);
  assert(delayMs === null || delayMs > 0, "a rate limit delay must be positive");
  return delayMs !== null && delayMs <= RATE_DELAY_MAX_MS ? delayMs : null;
}

function isBusyProvider(error: unknown): boolean {
  if (!APICallError.isInstance(error)) return false;
  const status = error.statusCode ?? 0;
  assert(Number.isInteger(status), "provider status must be an integer");
  assert(BUSY_DELAY_MAX_MS <= RATE_DELAY_MAX_MS, "a busy wait must fit the longest wait");
  return status === 429 || (status >= 500 && status < 600);
}

function screenshotMessage(data: Uint8Array): ModelMessage {
  assert(data.byteLength > 0, "screenshot must not be empty");
  return {
    role: "user",
    content: [
      { type: "text", text: "Screenshot after that action:" },
      { type: "file", data, mediaType: "image/jpeg" },
    ],
  };
}

function hasScreenshot(message: ModelMessage): boolean {
  assert(message.role.length > 0, "message needs a role");
  return message.role === "user" && Array.isArray(message.content) &&
    message.content.some((part) => part.type === "file");
}

export function dropOldScreenshots(
  messages: readonly ModelMessage[],
  keep: number,
): ModelMessage[] {
  assert(keep >= 0, "kept screenshots must be non-negative");
  const positions = messages.flatMap((message, index) => hasScreenshot(message) ? [index] : []);
  const dropped = new Set(positions.slice(0, Math.max(0, positions.length - keep)));
  const kept = messages.filter((_, index) => !dropped.has(index));
  assert(kept.length === messages.length - dropped.size, "only screenshots may be dropped");
  return kept;
}

function shortenResults(message: ModelMessage): ModelMessage {
  assert(message.role === "tool", "only tool messages are shortened");
  return {
    ...message,
    content: message.content.map((part) => {
      if (part.type !== "tool-result" || part.output.type !== "text") return part;
      if (part.output.value.length <= OLD_RESULT_CHARS) return part;
      const value = `${part.output.value.slice(0, OLD_RESULT_CHARS)}\n(older page state removed)`;
      return { ...part, output: { type: "text" as const, value } };
    }),
  };
}

export function transcriptChars(messages: readonly ModelMessage[]): number {
  const visible = messages.filter((message) => !hasScreenshot(message));
  const chars = visible.reduce((sum, message) => sum + JSON.stringify(message.content).length, 0);
  assert(chars >= 0, "transcript size must be non-negative");
  return chars;
}

export function compactTranscript(
  messages: readonly ModelMessage[],
  charsMax = TRANSCRIPT_CHARS_MAX,
): ModelMessage[] {
  assert(charsMax > 0, "transcript limit must be positive");
  let compacted = [...messages];
  for (const keep of RESULTS_KEPT_WHOLE) {
    if (transcriptChars(compacted) <= charsMax) break;
    const results = compacted.flatMap((item, index) => item.role === "tool" ? [index] : []);
    const old = new Set(results.slice(0, -keep));
    compacted = compacted.map((item, index) => old.has(index) ? shortenResults(item) : item);
  }
  assert(compacted.length === messages.length, "compaction keeps every message");
  return compacted;
}

class TurnLoop {
  private messages: ModelMessage[];
  private readonly toolSet: ToolSet;
  private busyCalls = 0;

  constructor(private readonly options: TurnLoopOptions) {
    assert(options.turnsMax >= 1 && options.turnsMax <= TURNS_LIMIT, "turns must stay bounded");
    assert(Object.keys(options.tools).length > 0, "an agent needs at least one tool");
    this.messages = [{ role: "user", content: options.prompt }];
    this.toolSet = Object.fromEntries(Object.entries(options.tools).map(([name, spec]) =>
      [name, tool({ description: spec.description, inputSchema: spec.schema })]));
  }

  private async callModel() {
    const { session, system, signal } = this.options;
    signal.throwIfAborted();
    assert(this.messages.length > 0, "a model call needs messages");
    return generateText({
      model: session.model,
      system,
      messages: this.messages,
      tools: this.toolSet,
      maxOutputTokens: OUTPUT_TOKENS_MAX,
      maxRetries: 0,
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(MODEL_TIMEOUT_MS)]),
    });
  }

  private rejectsImages(error: unknown): boolean {
    const status = APICallError.isInstance(error) ? error.statusCode ?? 0 : 0;
    assert(Number.isInteger(status), "provider status must be an integer");
    return [400, 404, 415, 422].includes(status) && this.messages.some(hasScreenshot);
  }

  private async sleep(delayMs: number): Promise<void> {
    assert(delayMs >= 0, "sleep must be non-negative");
    assert(delayMs <= RATE_DELAY_MAX_MS, "sleep must stay bounded");
    const { signal } = this.options;
    await setTimeout(delayMs, undefined, { signal }).catch(() => signal.throwIfAborted());
  }

  private async waitForRateLimit(): Promise<void> {
    const { session } = this.options;
    const waitMs = (session.resumeAtMs ?? 0) - Date.now();
    assert(waitMs <= RATE_DELAY_MAX_MS, "a rate limit wait must stay bounded");
    if (waitMs > 0) await this.sleep(waitMs);
    this.options.signal.throwIfAborted();
  }

  private async recover(error: unknown, failures: number): Promise<number> {
    assert(failures >= 0 && failures < MODEL_ATTEMPTS_MAX, "failures must stay bounded");
    const { session, retryDelayMs = RETRY_DELAY_MS } = this.options;
    const limitedMs = rateLimitDelayMs(error);
    if (limitedMs !== null) {
      session.resumeAtMs = Math.max(session.resumeAtMs ?? 0, Date.now() + limitedMs);
      return failures;
    }
    if (isFatalProviderError(error)) throw new FatalModelError(errorText(error), "provider");
    if (isBusyProvider(error)) {
      if (this.busyCalls >= BUSY_CALLS_MAX) return MODEL_ATTEMPTS_MAX;
      const busyMs = Math.min(retryDelayMs * 2 ** this.busyCalls, BUSY_DELAY_MAX_MS);
      this.busyCalls += 1;
      session.resumeAtMs = Math.max(session.resumeAtMs ?? 0, Date.now() + busyMs);
      return failures;
    }
    if (this.rejectsImages(error)) {
      session.acceptsImages = false;
      this.messages = dropOldScreenshots(this.messages, 0);
      return failures + 1;
    }
    const failed = failures + 1;
    if (failed < MODEL_ATTEMPTS_MAX) await this.sleep(retryDelayMs * failed * failed);
    assert(failed > failures, "a failed call must count");
    return failed;
  }

  private async callWithRetry() {
    let lastError: unknown = null;
    let failures = 0;
    this.busyCalls = 0;
    for (let call = 0; call < CALLS_PER_TURN_MAX && failures < MODEL_ATTEMPTS_MAX; call += 1) {
      await this.waitForRateLimit();
      try {
        return await this.callModel();
      } catch (error) {
        this.options.signal.throwIfAborted();
        lastError = error;
        failures = await this.recover(error, failures);
      }
    }
    assert(lastError !== null, "exhausted retries need a cause");
    throw new Error(`model call failed: ${errorText(lastError)}`, { cause: lastError });
  }

  private async runTool(name: string, input: unknown): Promise<ToolOutput> {
    const spec = this.options.tools[name];
    if (spec === undefined) return { text: `Error: there is no tool named ${name}` };
    const parsed = spec.schema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { text: `Error: invalid input, ${issue?.path.join(".")}: ${issue?.message}` };
    }
    assert(name.length > 0, "tool name must not be empty");
    try {
      return await spec.run(parsed.data as never);
    } catch (error) {
      if (error instanceof FatalModelError || error instanceof BrowserLostError) throw error;
      this.options.signal.throwIfAborted();
      return { text: `Error: ${errorText(error)}` };
    }
  }

  private async turn(): Promise<{ readonly calls: number; readonly ended: boolean }> {
    const { session, onText, onUsage, onTurn } = this.options;
    const askedAt = Date.now();
    const reply = await this.callWithRetry()
      .finally(() => onTurn?.(Math.max(0, Date.now() - askedAt)));
    const usage = session.usage.add({
      inputTokens: reply.usage.inputTokens,
      cachedInputTokens: reply.usage.inputTokenDetails.cacheReadTokens,
      outputTokens: reply.usage.outputTokens,
      providerMetadata: reply.providerMetadata,
      raw: reply.usage.raw,
    });
    onUsage?.(usage);
    this.messages.push(...reply.response.messages.filter((item) => item.role === "assistant"));
    const results: Extract<ModelMessage, { role: "tool" }>["content"] = [];
    let screenshot: Uint8Array | null = null;
    let ended = false;
    for (const [index, call] of reply.toolCalls.entries()) {
      const output: ToolOutput = ended || index >= TOOL_CALLS_PER_TURN_MAX
        ? { text: "Error: not run, too many calls in one turn" }
        : await this.runTool(call.toolName, call.input);
      ended ||= output.end === true;
      screenshot = output.screenshot ?? screenshot;
      results.push({
        type: "tool-result",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: { type: "text", value: output.text },
      });
    }
    if (reply.text.trim().length > 0) onText?.(reply.text.trim().slice(0, 4_000));
    assert(results.length === reply.toolCalls.length, "every tool call needs a result");
    if (results.length > 0) this.messages.push({ role: "tool", content: results });
    if (screenshot !== null && session.acceptsImages && !ended) {
      this.messages.push(screenshotMessage(screenshot));
    }
    this.messages = compactTranscript(dropOldScreenshots(this.messages, SCREENSHOTS_KEPT));
    return { calls: results.length, ended };
  }

  private say(text: string): void {
    assert(text.length > 0, "a loop message must not be empty");
    this.messages.push({ role: "user", content: text });
  }

  async run(): Promise<TurnLoopEnd> {
    const { turnsMax, windDown, session, beforeTurn, signal } = this.options;
    let turnsLeft = turnsMax;
    let warned = false;
    let silent = 0;
    for (let turn = 0; turn < turnsMax && turnsLeft > 0; turn += 1) {
      signal.throwIfAborted();
      await beforeTurn?.(signal);
      signal.throwIfAborted();
      if (session.usage.exhausted()) {
        throw new FatalModelError("token or cost limit reached", "budget");
      }
      const runningOut = turnsMax > WIND_DOWN_TURNS * 2 && turnsLeft <= WIND_DOWN_TURNS;
      if (!warned && (runningOut || windDown?.aborted === true)) {
        warned = true;
        turnsLeft = Math.min(turnsLeft, WIND_DOWN_TURNS);
        this.say("Time is nearly up. File anything you have already seen, then finish now.");
      }
      const { calls, ended } = await this.turn();
      if (ended) return "finished";
      silent = calls === 0 ? silent + 1 : 0;
      if (silent >= SILENT_TURNS_MAX) return "silent";
      if (calls === 0) this.say("Continue by calling a tool, or call the finishing tool.");
      turnsLeft -= 1;
    }
    assert(turnsLeft >= 0, "turns left must be non-negative");
    return "turns";
  }
}

export async function runTurnLoop(options: TurnLoopOptions): Promise<TurnLoopEnd> {
  assert(options.system.length > 0, "an agent needs a system prompt");
  assert(options.prompt.length > 0, "an agent needs a task");
  return new TurnLoop(options).run();
}
