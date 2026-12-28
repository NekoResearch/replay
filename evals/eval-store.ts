import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assert } from "../src/manifest.ts";
import type { EvalDiscoveryArm, EvalReport } from "./types.ts";

const EVAL_DIR_PATTERN = /^eval-(\d{4,6})$/;
const EVAL_NUMBER_MAX = 999_999;
const MAX_EVAL_DIRS = 10_000;

export function defaultEvalResultsRoot(): string {
  const root = resolve(import.meta.dir, "../data/evals");
  assert(root.length > 0, "eval results root must not be empty");
  return root;
}

export function parseEvalNumber(raw: string | null): number | null {
  if (raw === null) {
    return null;
  }
  if (!/^[1-9]\d{0,5}$/.test(raw)) {
    throw new Error("--eval-number must be an integer in [1, 999999]");
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > EVAL_NUMBER_MAX) {
    throw new Error("--eval-number must be an integer in [1, 999999]");
  }
  assert(value >= 1 && value <= EVAL_NUMBER_MAX, "eval number out of range");
  return value;
}

export function nextEvalNumber(root = defaultEvalResultsRoot()): number {
  assert(root.length > 0, "eval root must not be empty");
  if (!existsSync(root)) {
    return 1;
  }
  let max = 0;
  let count = 0;
  for (const entry of readdirSync(root)) {
    count += 1;
    if (count > MAX_EVAL_DIRS) {
      break;
    }
    const match = EVAL_DIR_PATTERN.exec(entry);
    if (match === null) {
      continue;
    }
    const value = Number(match[1]);
    if (Number.isInteger(value) && value > max) {
      max = value;
    }
  }
  const next = max + 1;
  assert(next >= 1 && next <= EVAL_NUMBER_MAX, "next eval number out of range");
  return next;
}

export function evalNumberLabel(evalNumber: number): string {
  assert(Number.isInteger(evalNumber), "eval number must be an integer");
  assert(evalNumber >= 1 && evalNumber <= EVAL_NUMBER_MAX, "eval number out of range");
  return `eval-${String(evalNumber).padStart(4, "0")}`;
}

export interface EvalOutputPaths {
  readonly evalNumber: number;
  readonly evalDirectory: string;
  readonly armDirectory: string;
  readonly reportPath: string;
  readonly summaryPath: string;
}

export function resolveEvalOutputPaths(options: {
  readonly evalNumber: number | null;
  readonly arm: EvalDiscoveryArm;
  readonly reportPath?: string | null;
  readonly root?: string;
}): EvalOutputPaths {
  const root = resolve(options.root ?? defaultEvalResultsRoot());
  const evalNumber = options.evalNumber ?? nextEvalNumber(root);
  const evalDirectory = join(root, evalNumberLabel(evalNumber));
  const armDirectory = join(evalDirectory, options.arm);
  const reportPath = options.reportPath !== undefined && options.reportPath !== null
    ? resolve(options.reportPath)
    : join(armDirectory, "report.json");
  const summaryPath = reportPath.endsWith(".json")
    ? `${reportPath.slice(0, -5)}.md`
    : `${reportPath}.md`;
  const paths: EvalOutputPaths = {
    evalNumber,
    evalDirectory,
    armDirectory,
    reportPath,
    summaryPath,
  };
  assert(paths.evalNumber >= 1, "eval output needs an eval number");
  assert(paths.reportPath.length > 0 && paths.summaryPath.length > 0, "output paths bounded");
  return paths;
}

export function writeEvalReport(
  paths: EvalOutputPaths,
  report: EvalReport,
  markdown: string,
): void {
  assert(report.version === 1, "eval report version must be one");
  assert(markdown.length > 0, "eval summary markdown must not be empty");
  mkdirSync(dirname(paths.reportPath), { recursive: true });
  writeFileSync(paths.reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  mkdirSync(dirname(paths.summaryPath), { recursive: true });
  const label = evalNumberLabel(paths.evalNumber);
  const heading = `# Replay eval ${label} (${report.results.length} results)\n\n`;
  writeFileSync(
    paths.summaryPath,
    `${heading}\`\`\`text\n${markdown}\`\`\`\n`,
    "utf8",
  );
  assert(existsSync(paths.reportPath), "eval report must exist after write");
  assert(existsSync(paths.summaryPath), "eval summary must exist after write");
}
