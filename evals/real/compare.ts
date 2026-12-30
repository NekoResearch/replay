import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assert } from "../../src/manifest.ts";
import type { EvalReport, EvalVariantResult } from "../types.ts";

const MAX_ARGV = 16;
const MAX_REPORT_CHARS = 20_000_000;
const USAGE = `bun run evals:real:compare -- --baseline PATH --candidate PATH [options]

Options:
  --baseline PATH   Baseline real eval report JSON
  --candidate PATH  Candidate real eval report JSON
  --data-dir PATH   Session store directory (default data/web-sessions)
  --json PATH       Write comparison JSON
  --markdown PATH   Write comparison Markdown
  --help            Show this help
`;

interface CompareOptions {
  readonly baseline: string;
  readonly candidate: string;
  readonly dataDir: string;
  readonly json: string | null;
  readonly markdown: string | null;
}

interface SessionPlanInfo {
  readonly hasPlan: boolean;
  readonly checks: number;
}

interface Row {
  readonly caseId: string;
  readonly variant: string;
  readonly baseline: EvalVariantResult | null;
  readonly candidate: EvalVariantResult | null;
  readonly plan: SessionPlanInfo;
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

function parseOptions(argv: readonly string[]): CompareOptions | null {
  assert(argv.length <= MAX_ARGV, "compare argv must be bounded");
  if (argv.includes("--help") || argv.includes("-h")) return null;
  const baseline = flagValue(argv, "--baseline");
  const candidate = flagValue(argv, "--candidate");
  if (baseline === null || candidate === null) {
    throw new Error("--baseline and --candidate reports are required");
  }
  const dataDirRaw = flagValue(argv, "--data-dir") ??
    resolve(import.meta.dir, "../../data/web-sessions");
  const json = flagValue(argv, "--json");
  const markdown = flagValue(argv, "--markdown");
  return {
    baseline: resolve(baseline),
    candidate: resolve(candidate),
    dataDir: resolve(dataDirRaw),
    json: json === null ? null : resolve(json),
    markdown: markdown === null ? null : resolve(markdown),
  };
}

function readReport(path: string): EvalReport {
  assert(path.length > 0, "report path must not be empty");
  if (!existsSync(path)) throw new Error(`report not found: ${path}`);
  const text = readFileSync(path, "utf8");
  if (text.length > MAX_REPORT_CHARS) throw new Error(`report too large: ${path}`);
  const parsed = JSON.parse(text) as EvalReport;
  if (parsed.version !== 1 || !Array.isArray(parsed.results)) {
    throw new Error(`invalid report: ${path}`);
  }
  return parsed;
}

function keyOf(result: EvalVariantResult): string {
  return `${result.caseId}::${result.variant}`;
}

function sessionPlanInfo(dataDir: string, sessionId: string | undefined): SessionPlanInfo {
  if (sessionId === undefined || sessionId.length === 0) {
    return { hasPlan: false, checks: 0 };
  }
  const metaPath = join(dataDir, sessionId, "session.json");
  const planPath = join(dataDir, sessionId, "artifacts", "discovery-plan.json");
  if (!existsSync(metaPath)) return { hasPlan: false, checks: 0 };
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
  } catch {
    return { hasPlan: false, checks: 0 };
  }
  const artifacts = meta["artifacts"];
  const discovery = typeof artifacts === "object" && artifacts !== null
    ? (artifacts as Record<string, unknown>)["discovery"]
    : null;
  if (typeof discovery !== "string" || !existsSync(planPath)) {
    return { hasPlan: false, checks: 0 };
  }
  try {
    const plan = JSON.parse(readFileSync(planPath, "utf8")) as { checks?: unknown };
    const checks = Array.isArray(plan.checks) ? plan.checks.length : 0;
    assert(checks >= 0 && checks <= 5, "discovery plan checks must stay bounded");
    return { hasPlan: true, checks };
  } catch {
    return { hasPlan: true, checks: 0 };
  }
}

function buildRows(
  baseline: EvalReport,
  candidate: EvalReport,
  dataDir: string,
): Row[] {
  const oldByKey = new Map(baseline.results.map((item) => [keyOf(item), item]));
  const newByKey = new Map(candidate.results.map((item) => [keyOf(item), item]));
  const keys = [...new Set([...oldByKey.keys(), ...newByKey.keys()])].sort();
  const rows: Row[] = [];
  for (const key of keys) {
    const oldResult = oldByKey.get(key) ?? null;
    const newResult = newByKey.get(key) ?? null;
    const identity = oldResult ?? newResult;
    if (identity === null) continue;
    const sessionId = newResult?.sessions[0];
    rows.push({
      caseId: identity.caseId,
      variant: identity.variant,
      baseline: oldResult,
      candidate: newResult,
      plan: sessionPlanInfo(dataDir, sessionId),
    });
  }
  assert(rows.length <= 100, "comparison rows must stay bounded");
  return rows;
}

function fmtPass(item: EvalVariantResult | null): string {
  if (item === null) return "missing";
  return `${item.passed ? "PASS" : "FAIL"} (${item.observedVerdict})`;
}

function fmtSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

function isBlocked(item: EvalVariantResult): boolean {
  return (item.error ?? "").includes("target not healthy") || item.observedVerdict === "blocked";
}

function summarize(report: EvalReport, label: string): Record<string, unknown> {
  const results = report.results;
  const avgMs = results.length === 0
    ? 0
    : Math.round(results.reduce((sum, item) => sum + item.durationMs, 0) / results.length);
  const tokens = results.reduce((sum, item) => sum + item.tokens, 0);
  const confirmed = results.reduce((sum, item) => sum + item.confirmedFindings, 0);
  const quarantined = results.reduce((sum, item) => sum + item.quarantinedFindings, 0);
  const timedOut = results.filter((item) => (item.error ?? "").includes("timed out")).length;
  const blocked = results.filter(isBlocked);
  const scored = results.filter((item) => !isBlocked(item));
  return {
    label,
    model: report.model,
    total: results.length,
    passed: report.summary.passed,
    passRate: report.summary.passRate,
    cleanPassed: report.summary.cleanPassed,
    cleanTotal: report.summary.cleanTotal,
    bugPassed: report.summary.bugPassed,
    bugTotal: report.summary.bugTotal,
    scoredTotal: scored.length,
    scoredPassed: scored.filter((item) => item.passed).length,
    blocked: blocked.length,
    totalTokens: tokens,
    avgDurationMs: avgMs,
    confirmedFindings: confirmed,
    quarantinedFindings: quarantined,
    timedOut,
  };
}

function markdownTable(rows: readonly Row[]): string {
  const lines = [
    "| Case | Variant | Baseline | Candidate | Old ms | New ms | Old tokens | New tokens | Plan |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const row of rows) {
    const old = row.baseline;
    const next = row.candidate;
    const plan = row.plan.hasPlan ? `${row.plan.checks} checks` : "none";
    lines.push(
      `| ${row.caseId} | ${row.variant} | ${fmtPass(old)} | ${fmtPass(next)} | ` +
        `${old === null ? "-" : old.durationMs} | ${next === null ? "-" : next.durationMs} | ` +
        `${old === null ? "-" : old.tokens} | ${next === null ? "-" : next.tokens} | ${plan} |`,
    );
  }
  assert(lines.length <= 200, "comparison table must stay bounded");
  return lines.join("\n");
}

function renderMarkdown(
  options: CompareOptions,
  baseline: EvalReport,
  candidate: EvalReport,
  rows: readonly Row[],
): string {
  const oldSum = summarize(baseline, "baseline");
  const newSum = summarize(candidate, "candidate");
  const changes = rows.filter((row) => row.baseline?.passed !== row.candidate?.passed);
  const planCount = rows.filter((row) => row.plan.hasPlan).length;
  const oldRate = (baseline.summary.passRate * 100).toFixed(1);
  const newRate = (candidate.summary.passRate * 100).toFixed(1);
  const oldSeconds = fmtSeconds(Number(oldSum["avgDurationMs"]));
  const newSeconds = fmtSeconds(Number(newSum["avgDurationMs"]));
  const lines = [
    "# Replay real eval side-by-side",
    "",
    `Baseline: \`${options.baseline}\``,
    `Candidate: \`${options.candidate}\``,
    "",
    "## Summary",
    "",
    "| Metric | Baseline | Candidate |",
    "| --- | ---: | ---: |",
    `| Strict pass | ${oldSum["passed"]}/${oldSum["total"]} (${oldRate}%) | ` +
      `${newSum["passed"]}/${newSum["total"]} (${newRate}%) |`,
    `| Pass excluding target/blocked | ${oldSum["scoredPassed"]}/${oldSum["scoredTotal"]} | ` +
      `${newSum["scoredPassed"]}/${newSum["scoredTotal"]} |`,
    `| Clean pass | ${oldSum["cleanPassed"]}/${oldSum["cleanTotal"]} | ` +
      `${newSum["cleanPassed"]}/${newSum["cleanTotal"]} |`,
    `| Bug recall | ${oldSum["bugPassed"]}/${oldSum["bugTotal"]} | ` +
      `${newSum["bugPassed"]}/${newSum["bugTotal"]} |`,
    `| Target-health blocked | ${oldSum["blocked"]} | ${newSum["blocked"]} |`,
    `| Tokens | ${oldSum["totalTokens"]} | ${newSum["totalTokens"]} |`,
    `| Avg duration | ${oldSeconds} | ${newSeconds} |`,
    `| Confirmed findings | ${oldSum["confirmedFindings"]} | ` +
      `${newSum["confirmedFindings"]} |`,
    `| Quarantined findings | ${oldSum["quarantinedFindings"]} | ` +
      `${newSum["quarantinedFindings"]} |`,
    `| Timed out runs | ${oldSum["timedOut"]} | ${newSum["timedOut"]} |`,
    `| Sessions with discovery plan | n/a | ${planCount}/${rows.length} |`,
    "",
    `Changed strict outcomes: ${changes.length}`,
    "",
    ...changes.map((row) =>
      `- ${row.caseId} [${row.variant}]: ${fmtPass(row.baseline)} -> ${fmtPass(row.candidate)}`
    ),
    "",
    "## Per-case comparison",
    "",
    markdownTable(rows),
    "",
  ];
  return lines.join("\n");
}

function writeOutput(path: string, text: string): void {
  assert(path.length > 0, "output path must not be empty");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function main(argv: readonly string[]): number {
  const options = parseOptions(argv);
  if (options === null) {
    process.stdout.write(USAGE);
    return 0;
  }
  const baseline = readReport(options.baseline);
  const candidate = readReport(options.candidate);
  const rows = buildRows(baseline, candidate, options.dataDir);
  const markdown = renderMarkdown(options, baseline, candidate, rows);
  if (options.markdown !== null) {
    writeOutput(options.markdown, markdown);
  }
  if (options.json !== null) {
    const payload = {
      baseline: summarize(baseline, "baseline"),
      candidate: summarize(candidate, "candidate"),
      planSessions: rows.filter((row) => row.plan.hasPlan).length,
      rows: rows.map((row) => ({
        caseId: row.caseId,
        variant: row.variant,
        baseline: row.baseline,
        candidate: row.candidate,
        plan: row.plan,
      })),
    };
    writeOutput(options.json, `${JSON.stringify(payload, null, 2)}\n`);
  }
  process.stdout.write(markdown);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
