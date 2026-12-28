import { existsSync, rmSync } from "node:fs";
import { assert } from "../../src/manifest.ts";
import { evalApi, type EvalServer } from "../server.ts";
import type {
  EvalCheck,
  EvalDiscoveryArm,
  EvalVariant,
  EvalVariantResult,
} from "../types.ts";
import {
  armsList,
  artifactManifestProblems,
  artifactRefProblems,
  asEvalSession,
  claimResults,
  isEvalRecord,
  noAssistanceCheck,
  refereeCheck,
  verdictChecks,
  type EvalSessionShape as SessionShape,
} from "./checks.ts";
import type { RealCase } from "./cases.ts";
import {
  materializeRealCase,
  realInstruction,
  realTargetDescription,
  realTargetName,
} from "./fixtures.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function sessionDetail(server: EvalServer, id: string): Promise<SessionShape> {
  const response = await evalApi(server, "GET", `/api/sessions/${encodeURIComponent(id)}`);
  if (response.status !== 200) {
    throw new Error(`real session detail ${id} returned ${response.status}`);
  }
  return asEvalSession(response.body["session"]);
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

function sessionRequest(
  item: RealCase,
  targetId: string,
  arms: EvalDiscoveryArm,
): Record<string, unknown> {
  const request: Record<string, unknown> = {
    targetId,
    instruction: realInstruction(),
    directions: 1,
    maxSteps: item.maxSteps ?? (item.repo === "linkding" ? 20 : 16),
    recording: "fast",
    verification: {
      kind: "bootstrap",
      freshTargets: true,
      discoveryArms: armsList(arms),
    },
  };
  assert(request["targetId"] === targetId, "real request binds target");
  assert(Number(request["maxSteps"]) >= 1, "real request maxSteps positive");
  return request;
}

function expectedVerdict(variant: EvalVariant): "inconclusive" | "failed" {
  return variant === "clean" ? "inconclusive" : "failed";
}

async function artifactCheck(server: EvalServer, session: SessionShape): Promise<EvalCheck> {
  const problems = artifactRefProblems(session);
  const response = await evalApi(server, "GET", `/api/sessions/${session.id}/artifacts`);
  if (response.status !== 200) {
    problems.push(`manifest-status:${response.status}`);
  } else {
    const entries = response.body["artifacts"];
    const paths = Array.isArray(entries)
      ? entries
          .filter((entry): entry is Record<string, unknown> => isEvalRecord(entry))
          .map((entry) => String(entry["path"]))
      : null;
    problems.push(...artifactManifestProblems(paths));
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
  arms: EvalDiscoveryArm,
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
    if (target.status !== 201 || !isEvalRecord(target.body["target"])) {
      throw new Error(`real target create failed: ${target.status}`);
    }
    state.targetId = String(target.body["target"]["id"] ?? "");
    assert(state.targetId.length > 0, "real target id required");
    const started = await evalApi(
      server,
      "POST",
      "/api/sessions",
      sessionRequest(item, state.targetId, arms),
    );
    if (started.status !== 201 || !Array.isArray(started.body["sessions"])) {
      throw new Error(`real session start failed: ${started.status}`);
    }
    state.ids = (started.body["sessions"] as unknown[]).map((raw) => asEvalSession(raw).id);
    const timeout = item.timeoutMs ?? (item.repo === "linkding" ? 420_000 : 600_000);
    state.sessions = await waitForTerminal(server, state.ids, timeout);
    state.checks.push(...verdictChecks(variant, state.sessions, arms));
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

interface RealTotals {
  readonly tokens: number;
  readonly costUsd: number | null;
  readonly confirmed: number;
  readonly quarantined: number;
  readonly observed: string;
}

function realSessionTotals(sessions: readonly SessionShape[]): RealTotals {
  assert(sessions.length <= 16, "real session totals must stay bounded");
  const tokens = sessions.reduce(
    (sum, session) => sum + (session.usage?.totalTokens ?? 0),
    0,
  );
  const costValues = sessions
    .map((session) => session.usage?.costUsd)
    .filter((cost): cost is number => typeof cost === "number");
  const costUsd = costValues.length === sessions.length && costValues.length > 0
    ? costValues.reduce((sum, cost) => sum + cost, 0)
    : null;
  const observed = sessions.length === 0
    ? "none"
    : [...new Set(sessions.map((session) => session.verdict))].join(",");
  const totals: RealTotals = {
    tokens,
    costUsd,
    confirmed: sessions.reduce(
      (sum, session) => sum + (session.referee?.confirmedFindings ?? 0),
      0,
    ),
    quarantined: sessions.reduce(
      (sum, session) => sum + (session.referee?.quarantinedFindings ?? 0),
      0,
    ),
    observed,
  };
  assert(totals.observed.length > 0, "real observed verdict must not be empty");
  assert(totals.tokens >= 0 && totals.confirmed >= 0, "real totals bounded");
  return totals;
}

export async function runRealVariant(
  server: EvalServer,
  item: RealCase,
  variant: EvalVariant,
  arms: EvalDiscoveryArm = "black-box",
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
    await executeRealVariant(server, item, variant, state, arms);
  } finally {
    await cleanupTarget(server, state.targetId);
    if (!keepWork && state.repoRoot.length > 0 && existsSync(state.repoRoot)) {
      rmSync(state.repoRoot, { recursive: true, force: true });
    }
  }
  const totals = realSessionTotals(state.sessions);
  const passed = state.error === null && state.checks.length > 0 &&
    state.checks.every((check) => check.passed);
  assert(totals.observed.length > 0, "real observed verdict must not be empty");
  assert(state.checks.length >= 1, "real variant needs checks");
  return {
    caseId: item.id,
    category: item.category,
    difficulty: item.difficulty,
    variant,
    split: "dev",
    mode: "discover",
    discoveryArms: arms,
    expectedVerdict: expectedVerdict(variant),
    observedVerdict: totals.observed,
    passed,
    checks: state.checks,
    sessions: state.ids,
    claims: claimResults(state.sessions),
    confirmedFindings: totals.confirmed,
    quarantinedFindings: totals.quarantined,
    durationMs: Date.now() - started,
    tokens: totals.tokens,
    costUsd: totals.costUsd,
    error: state.error,
  };
}
