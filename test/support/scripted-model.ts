import type { LanguageModelV4CallOptions, LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";

export interface ScriptedCall {
  readonly tool: string;
  readonly input: Record<string, unknown>;
}

export interface Turn {
  readonly role: string;
  readonly text: string;
  readonly turn: number;
  readonly options: LanguageModelV4CallOptions;
}

export type Script = (turn: Turn) => readonly ScriptedCall[] | Promise<readonly ScriptedCall[]>;

function roleOf(system: string): string {
  const roles = ["surveyor", "investigator", "reproducer", "planner"];
  return roles.find((role) =>
    system.includes(`You are the ${role}`) || system.includes(`You are an ${role}`)) ?? "editor";
}

export function scriptedModel(script: Script): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: async (options): Promise<LanguageModelV4GenerateResult> => {
      const system = options.prompt.find((message) => message.role === "system");
      const calls = await script({
        role: roleOf(typeof system?.content === "string" ? system.content : ""),
        text: JSON.stringify(options.prompt, (key, value) => key === "data" ? "(image)" : value),
        turn: options.prompt.filter((message) => message.role === "assistant").length,
        options,
      });
      return {
        content: calls.map((call, index) => ({
          type: "tool-call" as const,
          toolCallId: `call-${Date.now()}-${index}`,
          toolName: call.tool,
          input: JSON.stringify(call.input),
        })),
        finishReason: { unified: "tool-calls", raw: "tool_calls" },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
}

export function refOf(text: string, label: string): string {
  const pattern = new RegExp(`${label}[^\\n]{0,60}?\\[ref=(\\w+)\\]`, "g");
  return [...text.replaceAll("\\n", "\n").matchAll(pattern)].at(-1)?.[1] ?? "missing";
}
