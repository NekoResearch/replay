import { existsSync, rmSync } from "node:fs";
import { assert } from "../../src/manifest.ts";
import { evalApi, type EvalServer } from "../server.ts";
import type {
  EvalCheck,
  EvalClaimResult,
  EvalVariant,
  EvalVariantResult,
} from "../types.ts";
import type { RealCase } from "./cases.ts";
import {
  materializeRealCase,
  realInstruction,
  realTargetDescription,
  realTargetName,
} from "./fixtures.ts";

interface RefereeClaim {
  readonly claimId: string;
  readonly required: boolean;
  readonly outcome: string;
  readonly reason: string;
}

interface RefereeShape {
  readonly claims?: readonly RefereeClaim[];
  readonly confirmedFindings?: number;
  readonly quarantinedFindings?: number;
  readonly detectorIssues?: number;
  readonly coverageMet?: boolean;
  readonly budgetExhausted?: boolean;
  readonly runtimeBlocked?: boolean;
}

interface SessionShape {
  readonly id: string;
  readonly status: string;
  readonly verdict: string;
  readonly error: string | null;
  readonly referee: RefereeShape | null;
  readonly artifacts: Readonly<Record<string, unknown>> | null;
  readonly usage: { readonly totalTokens?: number; readonly costUsd?: number | null } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asSession(raw: unknown): SessionShape {
  assert(isRecord(raw), "real session payload must be an object");
  assert(typeof raw["id"] === "string" && raw["id"].length > 0, "real session id required");
  assert(typeof raw["status"] === "string", "real session status required");
  const refereeRaw = raw["referee"];
  const artifactsRaw = raw["artifacts"];
  const usageRaw = raw["usage"];
  return {
    id: raw["id"] as string,
    status: raw["status"] as string,
    verdict: typeof raw["verdict"] === "string" ? raw["verdict"] : "unknown",
    error: typeof raw["error"] === "string" ? raw["error"] : null,
    referee: isRecord(refereeRaw) ? (refereeRaw as unknown as RefereeShape) : null,
    artifacts: isRecord(artifactsRaw) ? artifactsRaw : null,
    usage: isRecord(usageRaw)
      ? {
          totalTokens: typeof usageRaw["totalTokens"] === "number"
            ? usageRaw["totalTokens"]
            : 0,
          costUsd: typeof usageRaw["costUsd"] === "number" ? usageRaw["costUsd"] : null,
        }
      : null,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function sessionDetail(server: EvalServer, id: string): Promise<SessionShape> {
  const response = await evalApi(server, "GET", `/api/sessions/${encodeURIComponent(id)}`);
  if (response.status !== 200) {
    throw new Error(`real session detail ${id} returned ${response.status}`);
  }
  return asSession(response.body["session"]);
}

async function waitForTerminal(
  server: EvalServer,
  ids: readonly string[],
  timeoutMs: number,
): Promise<SessionShape[]> {
  assert(ids.length >= 1, "real wait needs session ids");
  const terminal = new Set(["completed", "failed", "stopped"]);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const sessions: SessionShape[] = [];
    for (const id of ids) {
      sessions.push(await sessionDetail(server, id));
    }
    if (sessions.every((session) => terminal.has(session.status))) {
      return sessions;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${ids.length} real eval session(s)`);
    }
    await sleep(500);
  }
}

function sessionRequest(item: RealCase, targetId: string): Record<string, unknown> {
  const request: Record<string, unknown> = {
    targetId,
    instruction: realInstruction(),
    directions: 1,
    maxSteps: item.maxSteps ?? (item.repo === "linkding" ? 20 : 16),
    recording: "fast",
    verification: { kind: "bootstrap", freshTargets: true },
  };
  assert(request["targetId"] === targetId, "real request binds target");
  assert(Number(request["maxSteps"]) >= 1, "real request maxSteps positive");
  return request;
}

function expectedVerdict(variant: EvalVariant): "inconclusive" | "failed" {
  return variant === "clean" ? "inconclusive" : "failed";
}

function verdictChecks(
  variant: EvalVariant,
  sessions: readonly SessionShape[],
): EvalCheck[] {
  const verdicts = sessions.map((session) => session.verdict);
  const completed = sessions.every((session) => session.status === "completed");
  const expected = expectedVerdict(variant);
  const verdictPassed = variant === "clean"
    ? verdicts.length > 0 && verdicts.every((verdict) => verdict === "inconclusive")
    : verdicts.includes("failed") &&
        verdicts.every((verdict) => verdict === "failed" || verdict === "inconclusive");
  return [
    {
      name: "completed",
      passed: completed,
      detail: sessions.map((session) => `${session.id}:${session.status}`).join(", "),
    },
    { name: "directions", passed: sessions.length === 1, detail: `${sessions.length} session(s)` },
    {
      name: "verdict",
      passed: verdictPassed,
      detail: `expected ${expected}, observed ${verdicts.join(",")}`,
    },
    {
      name: "errors",
      passed: sessions.every((session) => session.error === null),
      detail: sessions.map((session) => session.error ?? "none").join(" | "),
    },
  ];
}

function claimResults(sessions: readonly SessionShape[]): EvalClaimResult[] {
  const claims: EvalClaimResult[] = [];
  for (const session of sessions) {
    for (const claim of session.referee?.claims ?? []) {
      claims.push({
        claimId: claim.claimId,
        outcome: claim.outcome,
        required: claim.required,
        reason: claim.reason,
      });
    }
  }
  return claims;
}

function refereeCheck(
  variant: EvalVariant,
  sessions: readonly SessionShape[],
): EvalCheck {
  const problems: string[] = [];
  let confirmed = 0;
  for (const session of sessions) {
    if (session.referee === null) {
      problems.push(`${session.id}:missing-referee`);
      continue;
    }
    confirmed += session.referee.confirmedFindings ?? 0;
    if (session.referee.runtimeBlocked === true) problems.push(`${session.id}:runtime-blocked`);
    if (session.referee.budgetExhausted === true) problems.push(`${session.id}:budget-exhausted`);
    if (variant === "clean" && (session.referee.confirmedFindings ?? 0) !== 0) {
      problems.push(`${session.id}:confirmed-findings`);
    }
  }
  if (variant === "bug" && confirmed < 1) problems.push("no-confirmed-finding");
  return {
    name: "referee",
    passed: problems.length === 0,
    detail: problems.length === 0
      ? `referee report matched (confirmed=${confirmed})`
      : problems.join(", "),
  };
}

function noAssistanceCheck(sessions: readonly SessionShape[]): EvalCheck {
  const claims = sessions.reduce(
    (sum, session) => sum + (session.referee?.claims?.length ?? 0),
    0,
  );
  return {
    name: "no-assistance",
    passed: claims === 0,
    detail: `${claims} profile claims supplied`,
  };
}

async function artifactCheck(server: EvalServer, session: SessionShape): Promise<EvalCheck> {
  const problems: string[] = [];
  for (const key of ["plan", "scenario", "report", "coverage", "states"] as const) {
    const value = session.artifacts?.[key];
    if (typeof value !== "string" || value.length === 0) problems.push(`${key}:missing-ref`);
  }
  const response = await evalApi(server, "GET", `/api/sessions/${session.id}/artifacts`);
  if (response.status !== 200) {
    problems.push(`manifest-status:${response.status}`);
  } else if (!Array.isArray(response.body["artifacts"])) {
    problems.push("manifest:invalid");
  } else {
    const paths = new Set(
      (response.body["artifacts"] as unknown[])
        .filter((entry): entry is Record<string, unknown> => isRecord(entry))
        .map((entry) => String(entry["path"])),
    );
    const required = ["plan.json", "scenario.json", "report.json", "coverage.json", "states.json"];
    for (const file of required) {
      if (!paths.has(file)) problems.push(`${file}:missing`);
    }
  }
  return {
    name: `artifacts:${session.id}`,
    passed: problems.length === 0,
    detail: problems.length === 0 ? "artifacts present" : problems.join(", "),
  };
}

async function cleanupCheck(server: EvalServer, targetId: string): Promise<EvalCheck> {
  const deadline = Date.now() + 10_000;
  let leftover = -1;
  let active = -1;
  for (;;) {
    const instances = await evalApi(server, "GET", `/api/targets/${targetId}/runtime/instances`);
    const reports = instances.body["reports"];
    leftover = instances.status === 200 && Array.isArray(reports) ? reports.length : -1;
    const health = await evalApi(server, "GET", "/api/health");
    active = typeof health.body["activeSessions"] === "number"
      ? health.body["activeSessions"]
      : -1;
    if (leftover === 0 && active === 0) break;
    if (Date.now() >= deadline) break;
    await sleep(150);
  }
  return {
    name: "cleanup",
    passed: leftover === 0 && active === 0,
    detail: `instances=${leftover}, activeSessions=${active}`,
  };
}

async function stopSessions(server: EvalServer, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    await evalApi(server, "POST", `/api/sessions/${encodeURIComponent(id)}/stop`, {}).catch(
      () => undefined,
    );
  }
}

async function cleanupTarget(server: EvalServer, targetId: string | null): Promise<void> {
  if (targetId === null || targetId.length === 0) return;
  await evalApi(server, "POST", `/api/targets/${targetId}/runtime/down`, { all: true }).catch(
    () => undefined,
  );
  await evalApi(server, "DELETE", `/api/targets/${targetId}`).catch(() => undefined);
}

interface RealState {
  targetId: string | null;
  repoRoot: string;
  ids: string[];
  sessions: SessionShape[];
  checks: EvalCheck[];
  error: string | null;
}

async function executeRealVariant(
  server: EvalServer,
  item: RealCase,
  variant: EvalVariant,
  state: RealState,
): Promise<void> {
  assert(item.id.length > 0 && state.checks.length === 0, "real state must start empty");
  try {
    state.repoRoot = materializeRealCase(item, variant, server.workDir);
    const target = await evalApi(server, "POST", "/api/targets", {
      name: realTargetName(item),
      url: "http://127.0.0.1:1/",
      description: realTargetDescription(item),
      repoRoot: state.repoRoot,
    });
    if (target.status !== 201 || !isRecord(target.body["target"])) {
      throw new Error(`real target create failed: ${target.status}`);
    }
    state.targetId = String(target.body["target"]["id"] ?? "");
    assert(state.targetId.length > 0, "real target id required");
    const started = await evalApi(
      server,
      "POST",
      "/api/sessions",
      sessionRequest(item, state.targetId),
    );
    if (started.status !== 201 || !Array.isArray(started.body["sessions"])) {
      throw new Error(`real session start failed: ${started.status}`);
    }
    state.ids = (started.body["sessions"] as unknown[]).map((raw) => asSession(raw).id);
    const timeout = item.timeoutMs ?? (item.repo === "linkding" ? 420_000 : 600_000);
    state.sessions = await waitForTerminal(server, state.ids, timeout);
    state.checks.push(...verdictChecks(variant, state.sessions));
    state.checks.push(noAssistanceCheck(state.sessions));
    state.checks.push(refereeCheck(variant, state.sessions));
    for (const session of state.sessions) {
      state.checks.push(await artifactCheck(server, session));
    }
    if (state.targetId !== null) {
      state.checks.push(await cleanupCheck(server, state.targetId));
    }
  } catch (caught) {
    state.error = caught instanceof Error ? caught.message : String(caught);
    state.checks.push({ name: "run", passed: false, detail: state.error });
    if (state.ids.length > 0) await stopSessions(server, state.ids);
    if (state.targetId !== null) state.checks.push(await cleanupCheck(server, state.targetId));
  }
}

export async function runRealVariant(
  server: EvalServer,
  item: RealCase,
  variant: EvalVariant,
  keepWork = false,
): Promise<EvalVariantResult> {
  const started = Date.now();
  const state: RealState = {
    targetId: null,
    repoRoot: "",
    ids: [],
    sessions: [],
    checks: [],
    error: null,
  };
  try {
    await executeRealVariant(server, item, variant, state);
  } finally {
    await cleanupTarget(server, state.targetId);
    if (!keepWork && state.repoRoot.length > 0 && existsSync(state.repoRoot)) {
      rmSync(state.repoRoot, { recursive: true, force: true });
    }
  }
  const tokens = state.sessions.reduce(
    (sum, session) => sum + (session.usage?.totalTokens ?? 0),
    0,
  );
  const costValues = state.sessions
    .map((session) => session.usage?.costUsd)
    .filter((cost): cost is number => typeof cost === "number");
  const costUsd = costValues.length === state.sessions.length && costValues.length > 0
    ? costValues.reduce((sum, cost) => sum + cost, 0)
    : null;
  const confirmed = state.sessions.reduce(
    (sum, session) => sum + (session.referee?.confirmedFindings ?? 0),
    0,
  );
  const quarantined = state.sessions.reduce(
    (sum, session) => sum + (session.referee?.quarantinedFindings ?? 0),
    0,
  );
  const observed = state.sessions.length === 0
    ? "none"
    : [...new Set(state.sessions.map((session) => session.verdict))].join(",");
  const passed = state.error === null && state.checks.length > 0 &&
    state.checks.every((check) => check.passed);
  assert(observed.length > 0, "real observed verdict must not be empty");
  assert(state.checks.length >= 1, "real variant needs checks");
  return {
    caseId: item.id,
    category: item.category,
    difficulty: item.difficulty,
    variant,
    split: "dev",
    mode: "discover",
    expectedVerdict: expectedVerdict(variant),
    observedVerdict: observed,
    passed,
    checks: state.checks,
    sessions: state.ids,
    claims: claimResults(state.sessions),
    confirmedFindings: confirmed,
    quarantinedFindings: quarantined,
    durationMs: Date.now() - started,
    tokens,
    costUsd,
    error: state.error,
  };
}
