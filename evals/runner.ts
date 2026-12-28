import { existsSync, rmSync } from "node:fs";
import { assert } from "../src/manifest.ts";
import { REQUIREMENTS } from "./cases/requirements.ts";
import { buildHiddenImage, materializeCase } from "./fixtures.ts";
import { defaultSteps, defaultTimeoutMs, evalApi, type EvalServer } from "./server.ts";
import type {
  EvalCase,
  EvalCheck,
  EvalClaimResult,
  EvalDiscoveryArm,
  EvalRunMode,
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
  readonly arm: string | null;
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
    arm: typeof raw["arm"] === "string" ? raw["arm"] : null,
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

function discoverySteps(difficulty: EvalCase["difficulty"]): number {
  if (difficulty === "easy") return 10;
  if (difficulty === "medium") return 12;
  if (difficulty === "hard") return 14;
  return 16;
}

function armsList(arms: EvalDiscoveryArm): string[] {
  if (arms === "both") {
    return ["black-box", "white-box"];
  }
  return [arms];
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
      `Evaluate "${item.title}". The verification profile already declares every required claim. ` +
      "Do not read source files, explore additional routes, or duplicate claim checks; " +
      "call finish now.";
  } else {
    const requirement = REQUIREMENTS[item.id];
    assert(typeof requirement === "string" && requirement.length > 0, "discovery requirement");
    const lines = [
      `Verify this requirement in the running application: ${requirement}`,
      "No verification profile claims or expected oracles are provided. Explore the application " +
        "yourself, decide how to check the requirement, and look for a reproducible violation.",
      "If you find a violation, call propose_finding with a deterministic typed oracle based on " +
        "the steps you performed, then call finish. If no violation exists, call finish without " +
        "proposing a finding.",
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
  if (item.faultPlan !== undefined && item.faultPlan.length > 0) {
    verification["driverConfig"] = { faults: { plan: item.faultPlan } };
  }
  const request: Record<string, unknown> = {
    targetId,
    instruction: instructionFor(item, mode, arms),
    directions: mode === "discover" ? 1 : item.directions ?? 1,
    maxSteps: item.maxSteps ?? (mode === "discover"
      ? discoverySteps(item.difficulty)
      : defaultSteps(item.difficulty)),
    recording: "fast",
    verification,
  };
  assert(request["targetId"] === targetId, "session request must bind eval target");
  assert(Number(request["maxSteps"]) >= 1, "session request maxSteps must be positive");
  return request;
}

function armsCheck(
  arms: EvalDiscoveryArm,
  sessions: readonly SessionShape[],
): EvalCheck {
  const expected = armsList(arms);
  const observed = new Set(sessions.map((session) => session.arm));
  const missing = expected.filter((arm) => !observed.has(arm));
  const unexpected = [...observed].filter((arm) => arm === null || !expected.includes(arm));
  return {
    name: "arms",
    passed: missing.length === 0 && unexpected.length === 0,
    detail: missing.length === 0 && unexpected.length === 0
      ? `observed ${[...observed].join(",")}`
      : `missing=${missing.join(",") || "none"} unexpected=${unexpected.join(",") || "none"}`,
  };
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

function refereeCheck(
  mode: EvalRunMode,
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
    if (session.referee.runtimeBlocked === true) {
      problems.push(`${session.id}:runtime-blocked`);
    }
    if (session.referee.budgetExhausted === true) {
      problems.push(`${session.id}:budget-exhausted`);
    }
    if (variant === "clean") {
      if ((session.referee.confirmedFindings ?? 0) !== 0) {
        problems.push(`${session.id}:confirmed-findings`);
      }
      if (mode === "verify") {
        if ((session.referee.quarantinedFindings ?? 0) !== 0) {
          problems.push(`${session.id}:quarantined-findings`);
        }
        if ((session.referee.detectorIssues ?? 0) !== 0) {
          problems.push(`${session.id}:detector-issues`);
        }
        if (session.referee.coverageMet !== true) {
          problems.push(`${session.id}:coverage-unmet`);
        }
      }
    }
  }
  if (mode === "discover" && variant === "bug" && confirmed < 1) {
    problems.push("no-confirmed-finding");
  }
  return {
    name: "referee",
    passed: problems.length === 0,
    detail: problems.length === 0
      ? `referee report matched (confirmed=${confirmed})`
      : problems.join(", "),
  };
}

function verdictCheck(
  item: EvalCase,
  variant: EvalVariant,
  mode: EvalRunMode,
  sessions: readonly SessionShape[],
  arms: EvalDiscoveryArm,
): readonly EvalCheck[] {
  const expected = expectedVerdict(variant, mode);
  const verdicts = sessions.map((session) => session.verdict);
  const completed = sessions.every((session) => session.status === "completed");
  const verdictPassed = mode === "discover"
    ? variant === "clean"
      ? verdicts.length > 0 && verdicts.every((verdict) => verdict === "inconclusive")
      : verdicts.includes("failed") &&
          verdicts.every((verdict) => verdict === "failed" || verdict === "inconclusive")
    : variant === "clean"
      ? verdicts.every((verdict) => verdict === "passed")
      : verdicts.includes("failed") &&
          verdicts.every((verdict) => verdict === "passed" || verdict === "failed");
  const expectedDirections = mode === "discover"
    ? (arms === "both" ? 2 : 1)
    : item.expectedDirections;
  const directionsPassed = expectedDirections !== undefined
    ? sessions.length === expectedDirections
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
    ...(mode === "discover" ? [armsCheck(arms, sessions)] : []),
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
  const requiredRefs = [
    "plan",
    "scenario",
    "report",
    "coverage",
    "states",
    "directions",
  ] as const;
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
        "directions.json",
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
      ? "plan, scenario, report, coverage, states and directions present"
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
    const timeout = item.timeoutMs ?? defaultTimeoutMs(item.difficulty, mode);
    state.sessions = await waitForTerminal(server, state.ids, timeout);
    const claims = aggregateClaims(state.sessions);
    state.checks.push(...verdictCheck(item, variant, mode, state.sessions, arms));
    if (mode === "verify") {
      state.checks.push(claimCheck(item, variant, claims));
    } else {
      state.checks.push({
        name: "no-assistance",
        passed: claims.length === 0,
        detail: `${claims.length} profile claims supplied`,
      });
    }
    state.checks.push(refereeCheck(mode, variant, state.sessions));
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

interface SessionTotals {
  readonly claims: readonly EvalClaimResult[];
  readonly tokens: number;
  readonly costUsd: number | null;
  readonly observed: string;
  readonly confirmedFindings: number;
  readonly quarantinedFindings: number;
}

function sessionTotals(sessions: readonly SessionShape[]): SessionTotals {
  assert(sessions.length <= 16, "session totals must stay bounded");
  const claims = aggregateClaims(sessions);
  const tokens = sessions.reduce(
    (sum, session) => sum + (session.usage?.totalTokens ?? 0),
    0,
  );
  const costs = sessions
    .map((session) => session.usage?.costUsd)
    .filter((cost): cost is number => typeof cost === "number");
  const costUsd = costs.length === sessions.length && costs.length > 0
    ? costs.reduce((sum, cost) => sum + cost, 0)
    : null;
  const observed = sessions.length === 0
    ? "none"
    : [...new Set(sessions.map((session) => session.verdict))].join(",");
  const totals: SessionTotals = {
    claims,
    tokens,
    costUsd,
    observed,
    confirmedFindings: sessions.reduce(
      (sum, session) => sum + (session.referee?.confirmedFindings ?? 0),
      0,
    ),
    quarantinedFindings: sessions.reduce(
      (sum, session) => sum + (session.referee?.quarantinedFindings ?? 0),
      0,
    ),
  };
  assert(totals.observed.length > 0, "observed verdict summary must not be empty");
  assert(totals.tokens >= 0 && totals.confirmedFindings >= 0, "session totals bounded");
  return totals;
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
    claims: totals.claims,
    confirmedFindings: totals.confirmedFindings,
    quarantinedFindings: totals.quarantinedFindings,
    durationMs: Date.now() - started,
    tokens: totals.tokens,
    costUsd: totals.costUsd,
    error: state.error,
  };
}
