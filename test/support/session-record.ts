import type { SessionRecord } from "../../src/server/types.ts";

export function sessionRecord(change: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "s-test-12345678", label: null, instruction: "Test the app",
    targetUrl: "http://127.0.0.1:50700/", timeBudgetMs: 120_000, deadlineAtMs: null,
    maxTokens: 1_000_000, maxCostUsd: 1, parallel: 2, targetRoot: null, targetInstance: null,
    targetId: null, targetName: null, targetDescription: null, source: null, groupId: null,
    arm: "black-box", runsChecks: false, recording: "fast", verification: null,
    targetBinding: null, model: "zai/glm-4.7", status: "queued", verdict: "unknown",
    summary: null, findings: [], unverifiedFindings: [], dismissedFindings: [], checks: null,
    candidateReport: null, completionReason: null, error: null, failureKind: null, startedAt: 1,
    finishedAt: null, durationMs: null, stepCount: 0,
    artifacts: { recordings: [], telemetry: null, report: null },
    usage: {
      inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null, estimated: false, steps: 0,
    },
    ...change,
  };
}
