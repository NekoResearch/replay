import { assert } from "../manifest.ts";
import type { Finding } from "../server/types.ts";
import {
  createRegressionScenario,
  RegressionError,
  type RegressionScenario,
} from "../verifier/regressions.ts";
import { FINDING_SEVERITIES } from "../verifier/verdict.ts";
import type { Notebook, Suspicion } from "./notebook.ts";

export interface QaReport {
  readonly confirmed: readonly Finding[];
  readonly unverified: readonly Finding[];
  readonly dismissed: readonly Finding[];
}

type FindingStatus = Finding["status"];

const STATUS_ORDER: readonly FindingStatus[] = ["confirmed", "unverified", "dismissed"];

function statusOf(suspicion: Suspicion): FindingStatus {
  const outcome = suspicion.reproduction?.outcome ?? "blocked";
  assert(outcome.length > 0, "a reproduction needs an outcome");
  if (outcome === "confirmed") return "confirmed";
  return outcome === "blocked" ? "unverified" : "dismissed";
}

function toFinding(suspicion: Suspicion, occurrences: number): Finding {
  assert(occurrences >= 1, "a finding occurs at least once");
  const reproduction = suspicion.reproduction;
  const confirmedSteps = reproduction?.outcome === "confirmed" ? reproduction.steps : [];
  const steps = confirmedSteps.length > 0
    ? confirmedSteps
    : [`Open ${suspicion.startPath}`, ...suspicion.steps];
  const evidence = [...(reproduction?.evidence ?? []), ...suspicion.evidence];
  assert(steps.length > 0, "a finding needs steps");
  return {
    id: suspicion.id,
    status: statusOf(suspicion),
    title: suspicion.title,
    severity: suspicion.severity,
    steps: steps.join("\n"),
    expected: suspicion.expected,
    actual: suspicion.actual,
    reason: reproduction?.reason ?? "The session ended before this could be reproduced.",
    charterId: suspicion.charterId,
    occurrences,
    evidence: [...new Set(evidence)].slice(0, 6),
  };
}

function rank(suspicion: Suspicion): number {
  const status = STATUS_ORDER.indexOf(statusOf(suspicion));
  const severity = FINDING_SEVERITIES.indexOf(suspicion.severity);
  assert(status >= 0 && severity >= 0, "status and severity must be known");
  return status * FINDING_SEVERITIES.length + severity;
}

export function buildReport(
  notebook: Notebook,
  groups: readonly (readonly string[])[],
): QaReport {
  const groupOf = new Map<string, number>();
  for (const [index, group] of groups.entries()) {
    for (const id of group) if (!groupOf.has(id)) groupOf.set(id, index);
  }
  const clusters = new Map<string, Suspicion[]>();
  for (const suspicion of notebook.suspicions) {
    const group = groupOf.get(suspicion.id);
    const key = group === undefined ? suspicion.id : `group-${group}`;
    clusters.set(key, [...(clusters.get(key) ?? []), suspicion]);
  }
  assert(clusters.size <= notebook.suspicions.length, "clusters cannot exceed suspicions");
  const leads = [...clusters.values()].flatMap((members) => {
    const lead = members.toSorted((left, right) => rank(left) - rank(right))[0];
    return lead === undefined ? [] : [{ lead, occurrences: members.length }];
  });
  const findings = leads.toSorted((left, right) => rank(left.lead) - rank(right.lead))
    .map(({ lead, occurrences }) => toFinding(lead, occurrences));
  const withStatus = (status: FindingStatus): Finding[] =>
    findings.filter((finding) => finding.status === status);
  assert(findings.length === clusters.size, "every cluster becomes one finding");
  return {
    confirmed: withStatus("confirmed"),
    unverified: withStatus("unverified"),
    dismissed: withStatus("dismissed"),
  };
}

export function regressionsFrom(
  notebook: Notebook,
  sessionId: string,
  revision: string | null,
): RegressionScenario[] {
  assert(sessionId.length > 0, "regressions need a source session");
  const regressions: RegressionScenario[] = [];
  for (const { title, severity, expected, actual, reproduction } of notebook.suspicions) {
    if (reproduction?.outcome !== "confirmed" || reproduction.oracle === null) continue;
    try {
      regressions.push(createRegressionScenario({
        title, severity, expected, actual,
        steps: reproduction.scenario,
        oracle: reproduction.oracle,
        sourceSessionId: sessionId,
        lastRevision: revision,
      }));
    } catch (error) {
      if (!(error instanceof RegressionError)) throw error;
    }
  }
  assert(regressions.length <= notebook.suspicions.length, "one regression per suspicion at most");
  return regressions;
}
