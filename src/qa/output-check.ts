import { assert } from "../manifest.ts";
import type { HttpRequest } from "../verifier/http-request.ts";
import type { OracleSpec } from "../verifier/oracle.ts";
import type { ScenarioStep } from "../verifier/scenario.ts";
import { plainWords } from "./quote.ts";

export const OUTPUT_CHECKS = ["output_contains", "output_absent"] as const;
export type OutputCheckKind = (typeof OUTPUT_CHECKS)[number];

export type SeenOutput =
  | {
      readonly kind: "command";
      readonly command: string;
      readonly service: string | null;
      readonly exitCode: number;
      readonly text: string;
    }
  | { readonly kind: "response"; readonly request: HttpRequest; readonly text: string };

export interface ProvenCheck {
  readonly oracle: OracleSpec;
  readonly steps: readonly ScenarioStep[];
}

function isLastStep(seen: SeenOutput, last: ScenarioStep | undefined): boolean {
  assert(seen.kind.length > 0, "an output was seen somewhere");
  if (seen.kind === "command") {
    return last?.driver === "shell" && last.args["command"] === seen.command;
  }
  assert(seen.request.path.startsWith("/"), "a request has an absolute path");
  return last?.driver === "http" && last.args["path"] === seen.request.path &&
    last.args["method"] === seen.request.method;
}

function oracleFor(seen: SeenOutput, isPresent: boolean, text: string): OracleSpec {
  assert(text.length > 0, "an output check needs text");
  if (seen.kind === "response") {
    const kind = isPresent ? "http_response_contains" : "http_response_absent";
    return { kind, request: seen.request, text };
  }
  assert(seen.exitCode === 0, "only a command that succeeded can be a check");
  const service = seen.service === null ? {} : { service: seen.service };
  const kind = isPresent ? "shell_stdout_contains" : "shell_stdout_absent";
  return { kind, command: seen.command, text, ...service };
}

export function provenOutputCheck(
  kind: OutputCheckKind,
  text: string,
  expected: string,
  seen: SeenOutput | null,
  steps: readonly ScenarioStep[],
): ProvenCheck | null {
  assert(text.length > 0, "an output check needs text");
  assert(expected.length > 0, "an output check is weighed against what was expected");
  const isPresent = kind === "output_contains";
  if (seen === null || (seen.kind === "command" && seen.exitCode !== 0)) return null;
  if (!isLastStep(seen, steps.at(-1))) return null;
  if (seen.text.includes(text) !== isPresent) return null;
  if (!isPresent && !plainWords(expected).includes(plainWords(text))) return null;
  return { oracle: oracleFor(seen, isPresent, text), steps: steps.slice(0, -1) };
}
