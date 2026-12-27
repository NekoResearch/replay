import { existsSync, rmSync } from "node:fs";
import { assert } from "../src/manifest.ts";
import { materializeCase } from "./fixtures.ts";
import { defaultSteps, defaultTimeoutMs, evalApi, type EvalServer } from "./server.ts";
import type {
  EvalCase,
  EvalCheck,
  EvalClaimResult,
  EvalVariant,
  EvalVariantResult,
} from "./types.ts";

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
  readonly durationMs: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asSession(raw: unknown): SessionShape {
  assert(isRecord(raw), "session payload must be an object");
  assert(typeof raw["id"] === "string" && raw["id"].length > 0, "session needs an id");
  assert(typeof raw["status"] === "string", "session needs a status");
  assert(typeof raw["verdict"] === "string", "session needs a verdict");
  const refereeRaw = raw["referee"];
  const artifactsRaw = raw["artifacts"];
  const usageRaw = raw["usage"];
  const session: SessionShape = {
    id: raw["id"] as string,
    status: raw["status"] as string,
    verdict: raw["verdict"] as string,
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
    durationMs: typeof raw["durationMs"] === "number" ? raw["durationMs"] : null,
  };
  assert(session.id.length > 0, "session id must not be empty");
  return session;
}

function sessionIdsFrom(body: Record<string, unknown>): string[] {
  const raw = body["sessions"];
  if (!Array.isArray(raw)) {
    throw new Error("session response must include sessions");
  }
  return raw.map((item) => {
    const session = asSession(item);
    return session.id;
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function sessionDetail(server: EvalServer, id: string): Promise<SessionShape> {
  const response = await evalApi(server, "GET", `/api/sessions/${encodeURIComponent(id)}`);
  if (response.status !== 200) {
    throw new Error(`session detail ${id} returned ${response.status}`);
  }
  return asSession(response.body["session"]);
}

async function waitForTerminal(
  server: EvalServer,
  ids: readonly string[],
  timeoutMs: number,
): Promise<SessionShape[]> {
  assert(ids.length >= 1, "wait needs session ids");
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
      throw new Error(`timed out waiting for ${ids.length} eval session(s)`);
    }
    await sleep(500);
  }
}

function instructionFor(item: EvalCase): string {
  if (item.instruction !== undefined && item.instruction.length > 0) {
    return item.instruction;
  }
  const text =
    `Evaluate "${item.title}". The verification profile already declares every required claim. ` +
    "Do not read source files, explore additional routes, or duplicate claim checks; " +
    "call finish now.";
  assert(text.length > 0 && text.length <= 4_000, "eval instruction must stay bounded");
  return text;
}

function sessionRequest(item: EvalCase, targetId: string): Record<string, unknown> {
  const verification: Record<string, unknown> = {
    kind: item.kind ?? "bootstrap",
    freshTargets: true,
  };
  if (item.base !== undefined && item.base.length > 0) {
    verification["base"] = item.base;
  }
  if (item.faultPlan !== undefined && item.faultPlan.length > 0) {
    verification["driverConfig"] = { faults: { plan: item.faultPlan } };
  }
  const request: Record<string, unknown> = {
    targetId,
    instruction: instructionFor(item),
    directions: item.directions ?? 1,
    maxSteps: item.maxSteps ?? defaultSteps(item.difficulty),
    recording: "fast",
    verification,
  };
  assert(request["targetId"] === targetId, "session request must bind eval target");
  assert(Number(request["maxSteps"]) >= 1, "session request maxSteps must be positive");
  return request;
}

function expectedVerdict(variant: EvalVariant): "passed" | "failed" {
  return variant === "clean" ? "passed" : "failed";
}

function claimCheck(
  item: EvalCase,
  variant: EvalVariant,
  claims: readonly RefereeClaim[],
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

function refereeCheck(variant: EvalVariant, sessions: readonly SessionShape[]): EvalCheck {
  const problems: string[] = [];
  for (const session of sessions) {
    if (session.referee === null) {
      problems.push(`${session.id}:missing-referee`);
      continue;
    }
    if (session.referee.runtimeBlocked === true) {
      problems.push(`${session.id}:runtime-blocked`);
    }
    if (session.referee.budgetExhausted === true) {
      problems.push(`${session.id}:budget-exhausted`);
    }
    if (variant === "clean") {
      if (session.referee.coverageMet !== true) {
        problems.push(`${session.id}:coverage-unmet`);
      }
      if ((session.referee.confirmedFindings ?? 0) !== 0) {
        problems.push(`${session.id}:confirmed-findings`);
      }
      if ((session.referee.quarantinedFindings ?? 0) !== 0) {
        problems.push(`${session.id}:quarantined-findings`);
      }
      if ((session.referee.detectorIssues ?? 0) !== 0) {
        problems.push(`${session.id}:detector-issues`);
      }
    }
  }
  return {
    name: "referee",
    passed: problems.length === 0,
    detail: problems.length === 0 ? "referee report matched" : problems.join(", "),
  };
}

function verdictCheck(
  item: EvalCase,
  variant: EvalVariant,
  sessions: readonly SessionShape[],
): readonly EvalCheck[] {
  const expected = expectedVerdict(variant);
  const verdicts = sessions.map((session) => session.verdict);
  const completed = sessions.every((session) => session.status === "completed");
  const verdictPassed = variant === "clean"
    ? verdicts.every((verdict) => verdict === "passed")
    : verdicts.includes("failed") &&
        verdicts.every((verdict) => verdict === "passed" || verdict === "failed");
  const directionsPassed = item.expectedDirections !== undefined
    ? sessions.length === item.expectedDirections
    : item.directions === "auto"
      ? sessions.length >= 1
      : true;
  return [
    {
      name: "completed",
      passed: completed,
      detail: sessions.map((session) => `${session.id}:${session.status}`).join(", "),
    },
    {
      name: "directions",
      passed: directionsPassed,
      detail: `${sessions.length} session(s)`,
    },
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

async function artifactCheck(
  server: EvalServer,
  session: SessionShape,
): Promise<EvalCheck> {
  const requiredRefs = ["plan", "scenario", "report", "coverage", "states"] as const;
  const problems: string[] = [];
  for (const key of requiredRefs) {
    const value = session.artifacts?.[key];
    if (typeof value !== "string" || value.length === 0) {
      problems.push(`${key}:missing-ref`);
    }
  }
  const response = await evalApi(server, "GET", `/api/sessions/${session.id}/artifacts`);
  if (response.status !== 200) {
    problems.push(`manifest-status:${response.status}`);
  } else {
    const entries = response.body["artifacts"];
    if (!Array.isArray(entries)) {
      problems.push("manifest:invalid");
    } else {
      const paths = new Set(
        entries
          .filter((entry): entry is Record<string, unknown> => isRecord(entry))
          .map((entry) => String(entry["path"])),
      );
      const requiredFiles = [
        "plan.json",
        "scenario.json",
        "report.json",
        "coverage.json",
        "states.json",
      ];
      for (const file of requiredFiles) {
        if (!paths.has(file)) {
          problems.push(`${file}:missing`);
        }
      }
    }
  }
  return {
    name: `artifacts:${session.id}`,
    passed: problems.length === 0,
    detail: problems.length === 0
      ? "plan, scenario, report, coverage and states present"
      : problems.join(", "),
  };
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

function aggregateClaims(sessions: readonly SessionShape[]): EvalClaimResult[] {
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
  sessions: SessionShape[];
  checks: EvalCheck[];
  error: string | null;
}

async function executeVariant(
  server: EvalServer,
  item: EvalCase,
  variant: EvalVariant,
  state: VariantState,
): Promise<void> {
  assert(item.id.length > 0 && state.checks.length === 0, "eval variant state must be empty");
  try {
    state.repoRoot = materializeCase(item, variant, server.workDir);
    const target = await evalApi(server, "POST", "/api/targets", {
      name: item.id,
      url: "http://127.0.0.1:1/",
      description: `eval ${item.difficulty} ${variant}`,
      repoRoot: state.repoRoot,
    });
    if (target.status !== 201 || !isRecord(target.body["target"])) {
      throw new Error(`target create failed: ${target.status} ${JSON.stringify(target.body)}`);
    }
    state.targetId = String(target.body["target"]["id"] ?? "");
    assert(state.targetId.length > 0, "created target must have an id");
    const request = sessionRequest(item, state.targetId);
    const startedRun = await evalApi(server, "POST", "/api/sessions", request);
    if (startedRun.status !== 201) {
      const detail = JSON.stringify(startedRun.body);
      throw new Error(`session start failed: ${startedRun.status} ${detail}`);
    }
    state.ids = sessionIdsFrom(startedRun.body);
    const timeout = item.timeoutMs ?? defaultTimeoutMs(item.difficulty);
    state.sessions = await waitForTerminal(server, state.ids, timeout);
    const claims = aggregateClaims(state.sessions);
    state.checks.push(...verdictCheck(item, variant, state.sessions));
    state.checks.push(claimCheck(item, variant, claims));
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
    await executeVariant(server, item, variant, state);
  } finally {
    await cleanupTarget(server, state.targetId);
    if (!keepWork && state.repoRoot.length > 0 && existsSync(state.repoRoot)) {
      rmSync(state.repoRoot, { recursive: true, force: true });
    }
  }
  const claims = aggregateClaims(state.sessions);
  const tokens = state.sessions.reduce(
    (sum, session) => sum + (session.usage?.totalTokens ?? 0),
    0,
  );
  const costs = state.sessions
    .map((session) => session.usage?.costUsd)
    .filter((cost): cost is number => typeof cost === "number");
  const costUsd = costs.length === state.sessions.length && costs.length > 0
    ? costs.reduce((sum, cost) => sum + cost, 0)
    : null;
  const observed = state.sessions.length === 0
    ? "none"
    : [...new Set(state.sessions.map((session) => session.verdict))].join(",");
  const passed = state.error === null && state.checks.length > 0 &&
    state.checks.every((check) => check.passed);
  assert(observed.length > 0, "observed verdict summary must not be empty");
  assert(state.checks.length >= 1, "eval variant must produce checks");
  return {
    caseId: item.id,
    category: item.category,
    difficulty: item.difficulty,
    variant,
    split: item.split ?? "dev",
    expectedVerdict: expectedVerdict(variant),
    observedVerdict: observed,
    passed,
    checks: state.checks,
    sessions: state.ids,
    claims,
    durationMs: Date.now() - started,
    tokens,
    costUsd,
    error: state.error,
  };
}
