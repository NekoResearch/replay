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
  armsCheck,
  armsList,
  artifactsCheck,
  asEvalSession,
  discoveryVerdictPassed,
  findingsCheck,
  isRecord,
  noAssistanceCheck,
  sessionTotals,
  statusChecks,
  timeBudgetFor,
  type EvalSession,
} from "../session.ts";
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

async function sessionDetail(server: EvalServer, id: string): Promise<EvalSession> {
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
): Promise<EvalSession[]> {
  assert(ids.length >= 1, "real wait needs session ids");
  const terminal = new Set(["completed", "completed_deadline", "failed", "stopped"]);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const sessions: EvalSession[] = [];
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

function timeoutFor(item: RealCase): number {
  const timeoutMs = item.timeoutMs ?? (item.repo === "linkding" ? 420_000 : 600_000);
  assert(timeoutMs > 0, "a real eval timeout must be positive");
  assert(timeoutMs <= 3_600_000, "a real eval timeout must stay bounded");
  return timeoutMs;
}

function sessionRequest(
  item: RealCase,
  targetId: string,
  arms: EvalDiscoveryArm,
): Record<string, unknown> {
  const request: Record<string, unknown> = {
    targetId,
    instruction: realInstruction(),
    timeBudgetMs: timeBudgetFor(timeoutFor(item)),
    recording: "fast",
    verification: {
      kind: "bootstrap",
      freshTargets: true,
      discoveryArms: armsList(arms),
    },
  };
  assert(request["targetId"] === targetId, "real request binds target");
  assert(Number(request["timeBudgetMs"]) > 0, "real request needs a time budget");
  return request;
}

function expectedVerdict(variant: EvalVariant): "inconclusive" | "failed" {
  return variant === "clean" ? "inconclusive" : "failed";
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
  sessions: EvalSession[];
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
    if (target.status !== 201 || !isRecord(target.body["target"])) {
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
    state.sessions = await waitForTerminal(server, state.ids, timeoutFor(item));
    state.checks.push(
      ...statusChecks(
        state.sessions, expectedVerdict(variant), discoveryVerdictPassed(variant, state.sessions),
      ),
      armsCheck(arms, state.sessions),
      noAssistanceCheck(state.sessions),
      findingsCheck(variant, state.sessions, true),
    );
    for (const { id } of state.sessions) {
      const response = await evalApi(server, "GET", `/api/sessions/${id}/artifacts`);
      state.checks.push(artifactsCheck(id, response));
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
  const totals = sessionTotals(state.sessions);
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
    claims: state.sessions.flatMap((session) => session.claims),
    confirmedFindings: totals.confirmed,
    quarantinedFindings: totals.unverified,
    durationMs: Date.now() - started,
    tokens: totals.tokens,
    costUsd: totals.costUsd,
    error: state.error,
  };
}
