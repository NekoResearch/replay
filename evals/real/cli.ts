import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assert } from "../../src/manifest.ts";
import { buildReport, formatReport } from "../report.ts";
import { startEvalServer } from "../server.ts";
import type { EvalVariant, EvalVariantResult } from "../types.ts";
import { REAL_CASES, validateRealCases, type RealRepo } from "./cases.ts";
import { runRealVariant } from "./runner.ts";

const MAX_ARGV = 32;
const USAGE = `bun run evals:real -- [options]

Options:
  --repo linkding|pocketbase  Restrict to one real repository
  --case ID                   Exact case id
  --variant both|clean|bug    Variant selection (default both)
  --report PATH               JSON report destination
  --keep-work                 Keep temporary target repositories
  --help                      Show this help
`;

interface RealOptions {
  readonly repo: RealRepo | null;
  readonly caseId: string | null;
  readonly variant: "both" | EvalVariant;
  readonly report: string | null;
  readonly keepWork: boolean;
}

function flagValue(argv: readonly string[], name: string): string | null {
  const index = argv.indexOf(name);
  if (index === -1) return null;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} needs a value`);
  }
  return value;
}

function parseOptions(argv: readonly string[]): RealOptions | null {
  assert(argv.length <= MAX_ARGV, "real eval argv is bounded");
  if (argv.includes("--help") || argv.includes("-h")) return null;
  const repoRaw = flagValue(argv, "--repo");
  if (repoRaw !== null && repoRaw !== "linkding" && repoRaw !== "pocketbase") {
    throw new Error("--repo must be linkding or pocketbase");
  }
  const variantRaw = flagValue(argv, "--variant") ?? "both";
  if (variantRaw !== "both" && variantRaw !== "clean" && variantRaw !== "bug") {
    throw new Error("--variant must be both, clean or bug");
  }
  return {
    repo: repoRaw,
    caseId: flagValue(argv, "--case"),
    variant: variantRaw,
    report: flagValue(argv, "--report"),
    keepWork: argv.includes("--keep-work"),
  };
}

function selectCases(options: RealOptions): typeof REAL_CASES[number][] {
  return REAL_CASES.filter((item) => {
    if (options.repo !== null && item.repo !== options.repo) return false;
    if (options.caseId !== null && item.id !== options.caseId) return false;
    return true;
  });
}

function variantsFor(option: RealOptions["variant"]): EvalVariant[] {
  return option === "both" ? ["clean", "bug"] : [option];
}

function commitSha(): string {
  const result = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) return "unknown";
  const text = result.stdout.toString().trim();
  assert(text.length > 0, "git commit sha must not be empty");
  return text;
}

function reportPath(options: RealOptions): string {
  if (options.report !== null) return resolve(options.report);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return resolve(import.meta.dir, "../reports", `real-${stamp}.json`);
}

function progress(result: EvalVariantResult): void {
  const bad = result.checks.filter((check) => !check.passed).map((check) => check.name);
  const suffix = bad.length > 0 ? ` [${bad.join(",")}]` : "";
  process.stderr.write(
    `${result.passed ? "PASS" : "FAIL"} ${result.caseId} ${result.variant} ` +
      `${result.durationMs}ms${suffix}\n`,
  );
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseOptions(argv);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  validateRealCases(REAL_CASES);
  const cases = selectCases(options);
  if (cases.length === 0) {
    process.stderr.write("no real eval cases matched the selected filters\n");
    return 2;
  }
  const variants = variantsFor(options.variant);
  const server = await startEvalServer({ keepWork: options.keepWork });
  const results: EvalVariantResult[] = [];
  try {
    for (const item of cases) {
      for (const variant of variants) {
        const result = await runRealVariant(server, item, variant, options.keepWork);
        results.push(result);
        progress(result);
      }
    }
  } finally {
    await server.stop();
  }
  const report = buildReport(results, {
    commit: commitSha(),
    model: server.model,
    tier: cases.length === REAL_CASES.length ? "full" : "filtered",
    mode: "discover",
  });
  const output = reportPath(options);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(formatReport(report));
  process.stdout.write(`report: ${output}\n`);
  return report.summary.failed === 0 ? 0 : 1;
}

if (import.meta.main) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    });
}
