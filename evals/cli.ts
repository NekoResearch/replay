import { assert } from "../src/manifest.ts";
import { EVAL_CASES, EVAL_CATEGORIES, EVAL_DIFFICULTIES, validateCatalog } from "./catalog.ts";
import { formatReport, buildReport } from "./report.ts";
import {
  parseEvalNumber,
  resolveEvalOutputPaths,
  writeEvalReport,
} from "./eval-store.ts";
import { runVariant } from "./runner.ts";
import { startEvalServer } from "./server.ts";
import type {
  EvalCase,
  EvalCategory,
  EvalDifficulty,
  EvalDiscoveryArm,
  EvalRunMode,
  EvalVariant,
  EvalVariantResult,
} from "./types.ts";

const MAX_ARGV = 64;
const USAGE = `bun run evals -- [options]

Options:
  --tier smoke|full          Case tier (default smoke)
  --mode discover|verify     Discovery (no claims) or verify mode (default discover)
  --variant both|clean|bug   Variant selection (default both)
  --category LIST            Comma-separated categories
  --difficulty LIST          Comma-separated easy|medium|hard|super-hard
  --split all|dev|holdout    Case split (default all)
  --case ID                  Exact case id
  --arms black-box|white-box|both  Discovery arms (default black-box)
  --eval-number N            Versioned output slot under data/evals/eval-NNNN
  --report PATH              Override JSON report destination
  --keep-work                Keep temporary fixtures and server data
  --help                     Show this help
`;

interface EvalOptions {
  readonly tier: "smoke" | "full";
  readonly mode: EvalRunMode;
  readonly variant: "both" | EvalVariant;
  readonly categories: readonly EvalCategory[];
  readonly difficulties: readonly EvalDifficulty[];
  readonly split: "all" | "dev" | "holdout";
  readonly caseId: string | null;
  readonly arms: EvalDiscoveryArm;
  readonly evalNumber: number | null;
  readonly report: string | null;
  readonly keepWork: boolean;
}

function splitList(value: string): string[] {
  assert(value.length > 0, "list value must not be empty");
  return value.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
}

function flagValue(argv: readonly string[], name: string): string | null {
  const index = argv.indexOf(name);
  if (index === -1) {
    return null;
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} needs a value`);
  }
  return value;
}

function parseOptions(argv: readonly string[]): EvalOptions | null {
  assert(argv.length <= MAX_ARGV, "eval argv is bounded");
  if (argv.includes("--help") || argv.includes("-h")) {
    return null;
  }
  const tierRaw = flagValue(argv, "--tier") ?? "smoke";
  if (tierRaw !== "smoke" && tierRaw !== "full") {
    throw new Error("--tier must be smoke or full");
  }
  const modeRaw = flagValue(argv, "--mode") ?? "discover";
  if (modeRaw !== "discover" && modeRaw !== "verify") {
    throw new Error("--mode must be discover or verify");
  }
  const variantRaw = flagValue(argv, "--variant") ?? "both";
  if (variantRaw !== "both" && variantRaw !== "clean" && variantRaw !== "bug") {
    throw new Error("--variant must be both, clean or bug");
  }
  const splitRaw = flagValue(argv, "--split") ?? "all";
  if (splitRaw !== "all" && splitRaw !== "dev" && splitRaw !== "holdout") {
    throw new Error("--split must be all, dev or holdout");
  }
  const categories = (flagValue(argv, "--category") === null
    ? [...EVAL_CATEGORIES]
    : splitList(flagValue(argv, "--category") as string)) as EvalCategory[];
  const difficulties = (flagValue(argv, "--difficulty") === null
    ? [...EVAL_DIFFICULTIES]
    : splitList(flagValue(argv, "--difficulty") as string)) as EvalDifficulty[];
  for (const category of categories) {
    assert(EVAL_CATEGORIES.includes(category), `unknown eval category: ${category}`);
  }
  for (const difficulty of difficulties) {
    assert(EVAL_DIFFICULTIES.includes(difficulty), `unknown difficulty: ${difficulty}`);
  }
  const armsRaw = flagValue(argv, "--arms") ?? "black-box";
  if (armsRaw !== "black-box" && armsRaw !== "white-box" && armsRaw !== "both") {
    throw new Error("--arms must be black-box, white-box or both");
  }
  return {
    tier: tierRaw,
    mode: modeRaw,
    variant: variantRaw,
    arms: armsRaw,
    evalNumber: parseEvalNumber(flagValue(argv, "--eval-number")),
    categories,
    difficulties,
    split: splitRaw,
    caseId: flagValue(argv, "--case"),
    report: flagValue(argv, "--report"),
    keepWork: argv.includes("--keep-work"),
  };
}

function selectCases(options: EvalOptions): EvalCase[] {
  const selected = EVAL_CASES.filter((item) => {
    if (options.caseId !== null && item.id !== options.caseId) return false;
    if (options.tier === "smoke" && !item.smoke) return false;
    if (!options.categories.includes(item.category)) return false;
    if (!options.difficulties.includes(item.difficulty)) return false;
    if (options.split !== "all" && (item.split ?? "dev") !== options.split) return false;
    return true;
  });
  assert(selected.length >= 0, "selected eval cases must be an array");
  return selected;
}

function variantsFor(option: EvalOptions["variant"]): EvalVariant[] {
  if (option === "both") return ["clean", "bug"];
  return [option];
}

function commitSha(): string {
  const result = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    return "unknown";
  }
  const text = result.stdout.toString().trim();
  assert(text.length > 0, "git commit sha must not be empty");
  return text;
}

function progress(result: EvalVariantResult): void {
  const mark = result.passed ? "PASS" : "FAIL";
  const bad = result.checks.filter((check) => !check.passed).map((check) => check.name);
  const suffix = bad.length > 0 ? ` [${bad.join(",")}]` : "";
  process.stderr.write(
    `${mark} ${result.caseId} ${result.variant} ${result.durationMs}ms${suffix}\n`,
  );
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseOptions(argv);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  validateCatalog(EVAL_CASES);
  const cases = selectCases(options);
  if (cases.length === 0) {
    process.stderr.write("no eval cases matched the selected filters\n");
    return 2;
  }
  const variants = variantsFor(options.variant);
  const server = await startEvalServer({ keepWork: options.keepWork });
  const results: EvalVariantResult[] = [];
  try {
    for (const item of cases) {
      for (const variant of variants) {
        const result = await runVariant(
          server,
          item,
          variant,
          options.mode,
          options.arms,
          options.keepWork,
        );
        results.push(result);
        progress(result);
      }
    }
  } finally {
    await server.stop();
  }
  const tier = options.tier === "full" && cases.length === EVAL_CASES.length
    ? "full"
    : options.tier === "smoke" && cases.length > 0 &&
        cases.every((item) => item.smoke) &&
        options.categories.length === EVAL_CATEGORIES.length &&
        options.difficulties.length === EVAL_DIFFICULTIES.length &&
        options.split === "all" &&
        options.caseId === null
      ? "smoke"
      : "filtered";
  const report = buildReport(results, {
    commit: commitSha(),
    model: server.model,
    tier,
    mode: options.mode,
    discoveryArms: options.arms,
  });
  const paths = resolveEvalOutputPaths({
    evalNumber: options.evalNumber,
    arm: options.arms,
    reportPath: options.report,
  });
  const markdown = formatReport(report);
  writeEvalReport(paths, report, markdown);
  process.stdout.write(markdown);
  process.stdout.write(
    `eval: ${paths.evalNumber}\nreport: ${paths.reportPath}\nsummary: ${paths.summaryPath}\n`,
  );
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
