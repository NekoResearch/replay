import { assert } from "../manifest.ts";
import type { OracleSpec } from "../verifier/oracle.ts";
import type { ScenarioStep } from "../verifier/scenario.ts";
import { plainWords } from "./quote.ts";

export const OUTPUT_CHECKS = ["output_contains", "output_absent"] as const;
export type OutputCheckKind = (typeof OUTPUT_CHECKS)[number];

export interface SeenCommand {
  readonly command: string;
  readonly service: string | null;
  readonly exitCode: number;
  readonly stdout: string;
}

export interface ProvenCheck {
  readonly oracle: OracleSpec;
  readonly steps: readonly ScenarioStep[];
}

export function provenCommandCheck(
  kind: OutputCheckKind,
  text: string,
  expected: string,
  seen: SeenCommand | null,
  steps: readonly ScenarioStep[],
): ProvenCheck | null {
  assert(text.length > 0, "an output check needs text");
  assert(expected.length > 0, "an output check is weighed against what was expected");
  const last = steps.at(-1);
  if (seen === null || seen.exitCode !== 0) return null;
  if (last?.driver !== "shell" || last.args["command"] !== seen.command) return null;
  if (seen.stdout.includes(text) !== (kind === "output_contains")) return null;
  if (kind === "output_absent" && !plainWords(expected).includes(plainWords(text))) return null;
  const service = seen.service === null ? {} : { service: seen.service };
  return {
    oracle: {
      kind: kind === "output_contains" ? "shell_stdout_contains" : "shell_stdout_absent",
      command: seen.command, text, ...service,
    },
    steps: steps.slice(0, -1),
  };
}
