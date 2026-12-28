import { assert } from "../src/manifest.ts";
import type {
  EvalDiscoveryArm,
  EvalReport,
  EvalRunMode,
  EvalSummary,
  EvalVariantResult,
} from "./types.ts";

function summarize(results: readonly EvalVariantResult[]): EvalSummary {
  const total = results.length;
  const passed = results.filter((result) => result.passed).length;
  const clean = results.filter((result) => result.variant === "clean");
  const bug = results.filter((result) => result.variant === "bug");
  const duration = results.reduce((sum, result) => sum + result.durationMs, 0);
  const tokens = results.reduce((sum, result) => sum + result.tokens, 0);
  const cleanPassed = clean.filter((result) => result.passed).length;
  const bugPassed = bug.filter((result) => result.passed).length;
  const summary: EvalSummary = {
    total,
    passed,
    failed: total - passed,
    passRate: total === 0 ? 0 : passed / total,
    cleanPassed,
    cleanTotal: clean.length,
    bugPassed,
    bugTotal: bug.length,
    avgDurationMs: total === 0 ? 0 : Math.round(duration / total),
    totalTokens: tokens,
  };
  assert(summary.passed + summary.failed === summary.total, "summary counts must reconcile");
  assert(summary.passRate >= 0 && summary.passRate <= 1, "pass rate must stay bounded");
  return summary;
}

function byGroup(
  results: readonly EvalVariantResult[],
  keyOf: (result: EvalVariantResult) => string,
): Record<string, EvalSummary> {
  const groups: Record<string, EvalSummary> = {};
  const keys = [...new Set(results.map(keyOf))].sort();
  for (const key of keys) {
    groups[key] = summarize(results.filter((result) => keyOf(result) === key));
  }
  return groups;
}

export function buildReport(
  results: readonly EvalVariantResult[],
  meta: {
    readonly commit: string;
    readonly model: string | null;
    readonly tier: EvalReport["tier"];
    readonly mode: EvalRunMode;
    readonly discoveryArms?: EvalDiscoveryArm;
  },
): EvalReport {
  assert(results.length >= 0, "eval results must be bounded");
  const report: EvalReport = {
    version: 1,
    generatedAt: new Date().toISOString(),
    commit: meta.commit,
    model: meta.model,
    tier: meta.tier,
    mode: meta.mode,
    ...(meta.discoveryArms === undefined ? {} : { discoveryArms: meta.discoveryArms }),
    results,
    summary: summarize(results),
    byCategory: byGroup(results, (result) => result.category),
    byDifficulty: byGroup(results, (result) => result.difficulty),
    bySplit: byGroup(results, (result) => result.split),
  };
  assert(report.version === 1, "eval report version must be one");
  assert(report.summary.total === results.length, "report summary must cover results");
  return report;
}

function percent(value: number): string {
  assert(value >= 0 && value <= 1, "percent value must stay bounded");
  return `${(value * 100).toFixed(1)}%`;
}

function table(rows: readonly string[]): string {
  assert(rows.length <= 100, "report table must stay bounded");
  return rows.join("\n");
}

export function formatReport(report: EvalReport): string {
  const lines: string[] = [];
  lines.push(
    `Replay evals (${report.mode}/${report.tier}) commit=${report.commit} ` +
      `model=${report.model ?? "unknown"}`,
  );
  lines.push(
    `total=${report.summary.passed}/${report.summary.total} ` +
      `pass=${percent(report.summary.passRate)} ` +
      `clean=${report.summary.cleanPassed}/${report.summary.cleanTotal} ` +
      `bug=${report.summary.bugPassed}/${report.summary.bugTotal} ` +
      `avgMs=${report.summary.avgDurationMs} tokens=${report.summary.totalTokens}`,
  );
  const categoryRows = ["category       passed total clean bug avgMs"];
  for (const [category, summary] of Object.entries(report.byCategory)) {
    const counts = `${String(summary.passed).padStart(3)}/${String(summary.total).padEnd(4)}`;
    categoryRows.push(
      `${category.padEnd(14)} ${counts} ${summary.cleanPassed}/${summary.cleanTotal} ` +
        `${summary.bugPassed}/${summary.bugTotal} ${summary.avgDurationMs}`,
    );
  }
  lines.push("", table(categoryRows));
  const difficultyRows = ["difficulty     passed total clean bug avgMs"];
  for (const [difficulty, summary] of Object.entries(report.byDifficulty)) {
    const counts = `${String(summary.passed).padStart(3)}/${String(summary.total).padEnd(4)}`;
    difficultyRows.push(
      `${difficulty.padEnd(13)} ${counts} ${summary.cleanPassed}/${summary.cleanTotal} ` +
        `${summary.bugPassed}/${summary.bugTotal} ${summary.avgDurationMs}`,
    );
  }
  lines.push("", table(difficultyRows));
  const splitRows = ["split          passed total clean bug avgMs"];
  for (const [split, summary] of Object.entries(report.bySplit)) {
    const counts = `${String(summary.passed).padStart(3)}/${String(summary.total).padEnd(4)}`;
    splitRows.push(
      `${split.padEnd(14)} ${counts} ${summary.cleanPassed}/${summary.cleanTotal} ` +
        `${summary.bugPassed}/${summary.bugTotal} ${summary.avgDurationMs}`,
    );
  }
  lines.push("", table(splitRows));
  const failed = report.results.filter((result) => !result.passed).slice(0, 30);
  if (failed.length > 0) {
    lines.push("", "failures:");
    for (const result of failed) {
      const bad = result.checks.filter((check) => !check.passed).map((check) => check.name);
      lines.push(
        `  ${result.caseId} [${result.variant}] ${bad.join(",")} ${result.error ?? ""}`.trim(),
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
