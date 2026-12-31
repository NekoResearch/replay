import { describe, expect, test } from "bun:test";
import { APICallError, type ModelMessage } from "ai";
import { z } from "zod";
import {
  compactTranscript, FatalModelError, runTurnLoop, type SessionModel,
} from "../src/qa/turn-loop.ts";
import { findReportedCost, UsageMeter } from "../src/qa/usage.ts";
import { scriptedModel, type Script } from "./support/scripted-model.ts";

const limits = { tokens: 1_000_000, costUsd: 10 };
const image = new Uint8Array([1, 2, 3]);

function apiError(
  statusCode: number, message: string, responseHeaders: Record<string, string> = {},
): APICallError {
  return new APICallError({
    message, statusCode, url: "http://model", requestBodyValues: {}, responseHeaders,
  });
}

function setup(script: Script, usage = new UsageMeter(null, limits)) {
  const model = scriptedModel(script);
  const session: SessionModel = { model, usage, acceptsImages: true };
  const seen: string[] = [];
  const run = (extra: { turnsMax?: number; signal?: AbortSignal; windDown?: AbortSignal } = {}) =>
    runTurnLoop({
      session, system: "You are the surveyor.", prompt: "Go", turnsMax: 20, retryDelayMs: 1,
      signal: AbortSignal.timeout(10_000),
      tools: {
        look: {
          description: "Look", schema: z.object({ id: z.number() }),
          run: async ({ id }: { id: number }) => {
            seen.push(`look ${id}`);
            return { text: `page ${id}`, screenshot: image };
          },
        },
        fail: {
          description: "Fail", schema: z.object({}),
          run: async () => { throw new Error("element vanished"); },
        },
        done: {
          description: "Done", schema: z.object({}),
          run: async () => ({ text: "ok", end: true }),
        },
      },
      ...extra,
    });
  return { model, session, seen, run };
}

const look = (id: unknown) => ({ tool: "look", input: { id } });
const done = { tool: "done", input: {} };

describe("turn loop", () => {
  test("runs calls in order, stops at the ending call and keeps two screenshots", async () => {
    const { run, seen, model } = setup(({ turn }) =>
      turn < 4 ? [look(turn * 2), look(turn * 2 + 1)] : [done, look(99)]);
    expect(await run()).toBe("finished");
    expect(seen).toEqual(Array.from({ length: 8 }, (_, index) => `look ${index}`));
    const files = model.doGenerateCalls.at(-1)?.prompt.flatMap((message) =>
      Array.isArray(message.content) ? message.content.filter((part) => part.type === "file") : []);
    expect(files?.length).toBe(2);
  });

  test("reports bad input, unknown tools and tool errors to the model", async () => {
    const { run, model } = setup(({ turn }) =>
      turn === 0 ? [look("x"), { tool: "nope", input: {} }, { tool: "fail", input: {} }] : [done]);
    expect(await run()).toBe("finished");
    const text = JSON.stringify(model.doGenerateCalls.at(-1)?.prompt);
    expect(text).toContain("Error: invalid input, id");
    expect(text).toContain("there is no tool named nope");
    expect(text).toContain("Error: element vanished");
  });

  test("retries a failed turn, then gives up", async () => {
    let calls = 0;
    const flaky = setup(() => {
      calls += 1;
      if (calls === 1) throw apiError(503, "overloaded");
      return [done];
    });
    expect(await flaky.run()).toBe("finished");
    const broken = setup(() => { throw apiError(400, "bad request"); });
    await expect(broken.run()).rejects.toThrow("model call failed: bad request");
    expect(broken.model.doGenerateCalls.length).toBe(3);
  });

  test("outlasts a busy provider, but not forever", async () => {
    for (const status of [503, 429]) {
      let busy = 9;
      const slow = setup(() => {
        busy -= 1;
        if (busy >= 0) throw apiError(status, "high demand");
        return [done];
      });
      expect(await slow.run()).toBe("finished");
    }
    const down = setup(() => { throw apiError(503, "high demand"); });
    await expect(down.run()).rejects.toThrow("model call failed: high demand");
    expect(down.model.doGenerateCalls.length).toBe(11);
  });

  test("stops at once on authentication, quota and budget failures", async () => {
    const spentWindow = apiError(
      429, "Your Vercel Token Pass 5-hour limit is used up.", { "retry-after": "9000" },
    );
    for (const error of [
      apiError(401, "bad key"), apiError(429, "Insufficient balance"), spentWindow,
    ]) {
      const { run, model } = setup(() => { throw error; });
      await expect(run()).rejects.toBeInstanceOf(FatalModelError);
      expect(model.doGenerateCalls.length).toBe(1);
    }
    const spent = setup(() => [look(1)], new UsageMeter(null, { tokens: 200, costUsd: 1 }));
    const caught = await spent.run().catch((error: unknown) => error);
    expect(caught).toMatchObject({ kind: "budget" });
    expect(spent.model.doGenerateCalls.length).toBe(2);
  });

  test("waits out a stated rate limit, for every job in the session", async () => {
    let limited = 5;
    const { run, session, model } = setup(() => {
      if (limited === 0) return [done];
      limited -= 1;
      throw apiError(429, "You exceeded your current quota, check billing. Please retry in 0.05s.");
    });
    expect(await run()).toBe("finished");
    expect(model.doGenerateCalls.length).toBe(6);
    expect(session.resumeAtMs).toBeGreaterThan(Date.now() - 5_000);
  });

  test("stops waiting for a rate limit when the job is aborted", async () => {
    const { run } = setup(() => { throw apiError(429, "Please retry in 60s."); });
    const startedMs = performance.now();
    await expect(run({ signal: AbortSignal.timeout(100) })).rejects.toThrow();
    expect(performance.now() - startedMs).toBeLessThan(2_000);
  });

  test("continues with text when the provider rejects images", async () => {
    const { run, session, model } = setup(({ turn, text }) => {
      if (text.includes("image/jpeg")) throw apiError(400, "images are not supported");
      return turn < 2 ? [look(turn)] : [done];
    });
    expect(await run()).toBe("finished");
    expect(session.acceptsImages).toBe(false);
    expect(model.doGenerateCalls.length).toBe(4);
  });

  test("nudges a silent model and bounds the turns", async () => {
    const silent = setup(() => []);
    expect(await silent.run()).toBe("silent");
    expect(silent.model.doGenerateCalls.length).toBe(3);
    const busy = setup(({ turn }) => [look(turn)]);
    expect(await busy.run({ turnsMax: 12 })).toBe("turns");
    expect(busy.model.doGenerateCalls.length).toBe(12);
    const winding = setup(({ turn }) => [look(turn)]);
    expect(await winding.run({ windDown: AbortSignal.abort() })).toBe("turns");
    expect(winding.model.doGenerateCalls.length).toBe(4);
    expect(JSON.stringify(winding.model.doGenerateCalls[0]?.prompt)).toContain("nearly up");
  });

  test("an aborted signal ends the loop without another call", async () => {
    const { run, model } = setup(() => [done]);
    await expect(run({ signal: AbortSignal.abort() })).rejects.toThrow();
    expect(model.doGenerateCalls.length).toBe(0);
  });
});

describe("transcript", () => {
  test("shortens old results first and keeps every call paired with a result", () => {
    const messages: ModelMessage[] = Array.from({ length: 12 }, (_, index) => ({
      role: "tool",
      content: [{
        type: "tool-result", toolCallId: `${index}`, toolName: "look",
        output: { type: "text", value: "x".repeat(10_000) },
      }],
    }));
    const lengths = (limit: number) => compactTranscript(messages, limit)
      .map((message) => JSON.stringify(message).length > 5_000);
    expect(lengths(200_000).filter(Boolean).length).toBe(12);
    expect(lengths(90_000)).toEqual([...Array(4).fill(false), ...Array(8).fill(true)]);
    expect(lengths(15_000).filter(Boolean).length).toBe(1);
  });
});

describe("usage", () => {
  test("prefers the list cost, then a reported cost, then the price", () => {
    expect(findReportedCost({ gateway: { cost: 1 } }, { nested: { list_cost: 2 } })).toBe(2);
    expect(findReportedCost({ openrouter: { usage: { cost: 0.5 } } }, {})).toBe(0.5);
    expect(findReportedCost({ cost: "1" }, null)).toBeNull();
    const step = { inputTokens: 1_000, outputTokens: 100, providerMetadata: {}, raw: {} };
    const price = { inputPerToken: 0.001, outputPerToken: 0.01, cachedInputPerToken: null };
    const priced = new UsageMeter(price, limits);
    expect(priced.add(step)).toMatchObject({ costUsd: 2, estimated: true, totalTokens: 1_100 });
    const discounted = new UsageMeter({ ...price, cachedInputPerToken: 0.0001 }, limits);
    expect(discounted.add({ ...step, cachedInputTokens: 900 }).costUsd).toBe(1.19);
    expect(priced.add({ ...step, cachedInputTokens: 900 }).costUsd).toBe(4);
    const unknown = new UsageMeter(null, limits);
    expect(unknown.add(step).costUsd).toBeNull();
  });

  test("continues from the totals of an earlier run", () => {
    const first = new UsageMeter(null, limits);
    const totals = first.add({
      inputTokens: 5, outputTokens: 5, providerMetadata: { cost: 9.5 }, raw: null,
    });
    const second = new UsageMeter(null, limits, totals);
    second.add({ inputTokens: 1, outputTokens: 1, providerMetadata: { cost: 1 }, raw: null });
    expect(second.totals()).toMatchObject({ costUsd: 10.5, steps: 2, totalTokens: 12 });
    expect(second.exhausted()).toBe(true);
  });
});
