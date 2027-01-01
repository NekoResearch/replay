import { existsSync, rmSync } from "node:fs";
import { assert } from "../src/manifest.ts";
import { REQUIREMENTS } from "./cases/requirements.ts";
import { buildHiddenImage, materializeCase } from "./fixtures.ts";
import { defaultTimeoutMs, evalApi, type EvalServer } from "./server.ts";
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
} from "./session.ts";
import type {
  EvalCase,
  EvalCheck,
  EvalClaimResult,
  EvalDiscoveryArm,
  EvalRunMode,
  EvalVariant,
  EvalVariantResult,
} from "./types.ts";

function sessionIdsFrom(body: Record<string, unknown>): string[] {
  const raw = body["sessions"];
  if (!Array.isArray(raw)) {
    throw new Error("session response must include sessions");
  }
  return raw.map((item) => {
    const session = asEvalSession(item);
    return session.id;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function sessionDetail(server: EvalServer, id: string): Promise<EvalSession> {
  const response = await evalApi(server, "GET", `/api/sessions/${encodeURIComponent(id)}`);
  if (response.status !== 200) {
    throw new Error(`session detail ${id} returned ${response.status}`);
  }
  return asEvalSession(response.body["session"]);
}

async function waitForTerminal(
  server: EvalServer,
  ids: readonly string[],
  timeoutMs: number,
): Promise<EvalSession[]> {
  assert(ids.length >= 1, "wait needs session ids");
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
      throw new Error(`timed out waiting for ${ids.length} eval session(s)`);
    }
    await sleep(500);
  }
}

function timeoutFor(item: EvalCase): number {
  const timeoutMs = item.timeoutMs ?? defaultTimeoutMs(item.difficulty);
  assert(timeoutMs > 0, "an eval timeout must be positive");
  assert(timeoutMs <= 3_600_000, "an eval timeout must stay bounded");
  return timeoutMs;
}

function instructionFor(
  item: EvalCase,
  mode: EvalRunMode,
  arms: EvalDiscoveryArm,
): string {
  if (item.instruction !== undefined && item.instruction.length > 0) {
    return item.instruction;
  }
  let text: string;
  if (mode === "verify") {
    text =
      `Evaluate "${item.title}". The verification profile already declares every required claim, ` +
      "and they are checked separately. Explore the same behaviour briefly.";
  } else {
    const requirement = REQUIREMENTS[item.id];
    assert(typeof requirement === "string" && requirement.length > 0, "discovery requirement");
    const lines = [
      `Verify this requirement in the running application: ${requirement}`,
      "No verification profile claims or expected oracles are provided. Explore the application " +
        "yourself, decide how to check the requirement, and look for a reproducible violation.",
      "Report only violations of this requirement.",
    ];
    if (arms === "black-box") {
      lines.push(
        "Do not read source files; the application implementation is not attached to " +
          "this repository.",
      );
    } else {
      lines.push("Confirm every suspected violation in the running application.");
    }
    if (item.roleEnv === true) {
      lines.push("Admin login credentials: username ada, password pw.");
    }
    text = lines.join("\n");
  }
  assert(text.length > 0 && text.length <= 4_000, "eval instruction must stay bounded");
  return text;
}

function sessionRequest(
  item: EvalCase,
  targetId: string,
  mode: EvalRunMode,
  arms: EvalDiscoveryArm,
): Record<string, unknown> {
  const verification: Record<string, unknown> = {
    kind: item.kind ?? "bootstrap",
    freshTargets: true,
  };
  if (mode === "discover") {
    verification["discoveryArms"] = armsList(arms);
  }
  if (item.base !== undefined && item.base.length > 0) {
    verification["base"] = item.base;
  }
  const faulty = item.faultPlan !== undefined && item.faultPlan.length > 0;
  verification["driverConfig"] = {
    ...(faulty ? { faults: { plan: item.faultPlan } } : {}),
    ...(item.shell === true ? { shell: { enabled: true } } : {}),
  };
  const request: Record<string, unknown> = {
    targetId,
    instruction: instructionFor(item, mode, arms),
    timeBudgetMs: timeBudgetFor(timeoutFor(item)),
    recording: "fast",
    verification,
  };
  assert(request["targetId"] === targetId, "session request must bind eval target");
  assert(Number(request["timeBudgetMs"]) > 0, "session request needs a time budget");
  return request;
}

function expectedVerdict(
  variant: EvalVariant,
  mode: EvalRunMode,
): "passed" | "failed" | "inconclusive" {
  if (mode === "discover" && variant === "clean") {
    return "inconclusive";
  }
  return variant === "clean" ? "passed" : "failed";
}

function claimCheck(
  item: EvalCase,
  variant: EvalVariant,
  claims: readonly EvalClaimResult[],
): EvalCheck {
  const expectedFailed = new Set(item.expectedBugFailing);
  const byId = new Map(claims.map((claim) => [claim.claimId, claim]));
  const problems: string[] = [];
  for (const claim of item.claims) {
    const observed = byId.get(claim.id);
    if (observed === undefined) {
      problems.push(`${claim.id}:missing`);
      continue;
    }
    const wanted = variant === "bug" && expectedFailed.has(claim.id) ? "failed" : "passed";
    if (observed.outcome !== wanted) {
      problems.push(`${claim.id}:${observed.outcome}!=${wanted}`);
    }
  }
  const duplicates = claims.length !== item.claims.length;
  if (duplicates) {
    problems.push(`claim-count:${claims.length}!=${item.claims.length}`);
  }
  return {
    name: "claims",
    passed: problems.length === 0,
    detail: problems.length === 0 ? `${claims.length} claims matched` : problems.join(", "),
  };
}

function verdictPassed(
  variant: EvalVariant,
  mode: EvalRunMode,
  sessions: readonly EvalSession[],
): boolean {
  assert(sessions.length >= 1, "a verdict check needs sessions");
  if (mode === "discover") return discoveryVerdictPassed(variant, sessions);
  const wanted = expectedVerdict(variant, mode);
  assert(wanted !== "inconclusive", "a verify run expects a definite verdict");
  return sessions[0]?.verdict === wanted;
}

async function cleanupCheck(server: EvalServer, targetId: string): Promise<EvalCheck> {
  const deadline = Date.now() + 5_000;
  let leftover = -1;
  let active = -1;
  for (;;) {
    const instances = await evalApi(
      server,
      "GET",
      `/api/targets/${targetId}/runtime/instances`,
    );
    const reports = instances.body["reports"];
    leftover = instances.status === 200 && Array.isArray(reports) ? reports.length : -1;
    const health = await evalApi(server, "GET", "/api/health");
    active = typeof health.body["activeSessions"] === "number"
      ? health.body["activeSessions"]
      : -1;
    if (leftover === 0 && active === 0) {
      break;
    }
    if (Date.now() >= deadline) {
      break;
    }
    await sleep(100);
  }
  const passed = leftover === 0 && active === 0;
  return {
    name: "cleanup",
    passed,
    detail: `instances=${leftover}, activeSessions=${active}`,
  };
}

async function cleanupTarget(server: EvalServer, targetId: string | null): Promise<void> {
  if (targetId === null || targetId.length === 0) {
    return;
  }
  await evalApi(server, "POST", `/api/targets/${targetId}/runtime/down`, { all: true }).catch(
    () => undefined,
  );
  await evalApi(server, "DELETE", `/api/targets/${targetId}`).catch(() => undefined);
}

async function stopSessions(server: EvalServer, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    await evalApi(server, "POST", `/api/sessions/${encodeURIComponent(id)}/stop`, {}).catch(
      () => undefined,
    );
  }
}

interface VariantState {
  targetId: string | null;
  repoRoot: string;
  ids: string[];
  sessions: EvalSession[];
  checks: EvalCheck[];
  error: string | null;
}

async function executeVariant(
  server: EvalServer,
  item: EvalCase,
  variant: EvalVariant,
  mode: EvalRunMode,
  arms: EvalDiscoveryArm,
  state: VariantState,
): Promise<void> {
  assert(item.id.length > 0 && state.checks.length === 0, "eval variant state must be empty");
  try {
    if (mode === "discover") {
      const hiddenImage = buildHiddenImage(item, variant, server.workDir);
      state.repoRoot = materializeCase(item, variant, server.workDir, {
        mode,
        hiddenImage,
      });
    } else {
      state.repoRoot = materializeCase(item, variant, server.workDir, { mode });
    }
    const target = await evalApi(server, "POST", "/api/targets", {
      name: "Evaluation target",
      url: "http://127.0.0.1:1/",
      description: "Evaluation target",
      repoRoot: state.repoRoot,
    });
    if (target.status !== 201 || !isRecord(target.body["target"])) {
      throw new Error(`target create failed: ${target.status} ${JSON.stringify(target.body)}`);
    }
    state.targetId = String(target.body["target"]["id"] ?? "");
    assert(state.targetId.length > 0, "created target must have an id");
    const request = sessionRequest(item, state.targetId, mode, arms);
    const startedRun = await evalApi(server, "POST", "/api/sessions", request);
    if (startedRun.status !== 201) {
      const detail = JSON.stringify(startedRun.body);
      throw new Error(`session start failed: ${startedRun.status} ${detail}`);
    }
    state.ids = sessionIdsFrom(startedRun.body);
    state.sessions = await waitForTerminal(server, state.ids, timeoutFor(item));
    const { sessions } = state;
    const passed = verdictPassed(variant, mode, sessions);
    state.checks.push(...statusChecks(sessions, expectedVerdict(variant, mode), passed));
    if (mode === "verify") {
      state.checks.push(claimCheck(item, variant, sessions.flatMap((session) => session.claims)));
    } else {
      state.checks.push(armsCheck(arms, sessions), noAssistanceCheck(sessions));
    }
    state.checks.push(findingsCheck(variant, sessions, mode === "discover"));
    for (const { id } of sessions) {
      const response = await evalApi(server, "GET", `/api/sessions/${id}/artifacts`);
      state.checks.push(artifactsCheck(id, response));
    }
    if (state.targetId !== null) {
      state.checks.push(await cleanupCheck(server, state.targetId));
    }
  } catch (caught) {
    state.error = caught instanceof Error ? caught.message : String(caught);
    state.checks.push({ name: "run", passed: false, detail: state.error });
    if (state.ids.length > 0) {
      await stopSessions(server, state.ids);
    }
    if (state.targetId !== null) {
      state.checks.push(await cleanupCheck(server, state.targetId));
    }
  }
}

export async function runVariant(
  server: EvalServer,
  item: EvalCase,
  variant: EvalVariant,
  mode: EvalRunMode = "discover",
  arms: EvalDiscoveryArm = "black-box",
  keepWork = false,
): Promise<EvalVariantResult> {
  const started = Date.now();
  const state: VariantState = {
    targetId: null,
    repoRoot: "",
    ids: [],
    sessions: [],
    checks: [],
    error: null,
  };
  try {
    await executeVariant(server, item, variant, mode, arms, state);
  } finally {
    await cleanupTarget(server, state.targetId);
    if (!keepWork && state.repoRoot.length > 0 && existsSync(state.repoRoot)) {
      rmSync(state.repoRoot, { recursive: true, force: true });
    }
  }
  const totals = sessionTotals(state.sessions);
  const passed = state.error === null && state.checks.length > 0 &&
    state.checks.every((check) => check.passed);
  assert(totals.observed.length > 0, "observed verdict summary must not be empty");
  assert(state.checks.length >= 1, "eval variant must produce checks");
  return {
    caseId: item.id,
    category: item.category,
    difficulty: item.difficulty,
    variant,
    split: item.split ?? "dev",
    mode,
    discoveryArms: arms,
    expectedVerdict: expectedVerdict(variant, mode),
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
