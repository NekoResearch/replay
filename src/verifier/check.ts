import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { UsageError } from "../errors.ts";
import { profileExtractors } from "../core/invariants/derivation.ts";
import { buildPlanningInvariants } from "../server/invariant-session.ts";
import {
  resolveInvariantProfile,
  type InvariantProfileBinding,
} from "../server/invariant-profile.ts";
import { assert, ManifestError, resolveMode } from "../manifest.ts";
import { readInstanceState, readManifest, targetPaths, type TargetPaths } from "../state.ts";
import {
  buildTarget,
  downTarget,
  prepareTargetSnapshot,
  upTarget,
} from "../target.ts";
import type { Finding } from "../server/types.ts";
import {
  SHELL_BACKENDS,
  assertBrowserEngine,
  type BrowserEngine,
  type ShellBackend,
} from "./contracts.ts";
import { buildCoverageReport } from "./coverage.ts";
import {
  renderPlaywrightExport,
  renderPytestExport,
} from "./export.ts";
import { MAX_CANDIDATE_FINDINGS } from "./findings.ts";
import { BaseTargetProbe } from "./base-probe.ts";
import { FaultProxyServer } from "./fault-proxy.ts";
import { TargetModeProbe } from "./mode-probe.ts";
import { emptyDetectors, type OracleSpec } from "./oracle.ts";
import {
  buildCheckPlan,
  writeVerificationPlan,
  type VerificationPlan,
} from "./planner.ts";
import {
  faultRulesFor,
  readVerificationProfile,
  type VerificationClaim,
  type VerificationProfile,
} from "./profile.ts";
import { resolveRepositoryRevision } from "./orchestrator.ts";
import { runReferee, type RefereeOptions, type RefereeResult } from "./referee.ts";
import {
  loadRegressions,
  REGRESSION_SELECTED_MAX,
  type RegressionScenario,
} from "./regressions.ts";
import { StateGraph } from "./state-graph.ts";
import type {
  CandidateOutcome,
  ClaimOutcome,
  RefereeReport,
  Verdict,
} from "./verdict.ts";

export class CheckInputError extends UsageError {
  constructor(message: string) {
    super(message);
    this.name = "CheckInputError";
  }
}

export interface CheckRunOptions {
  readonly root: string;
  readonly mode?: string | null;
  readonly base?: string | null;
  readonly claimIds?: readonly string[] | null;
  readonly regressionIds?: readonly string[] | null;
  readonly browserEngine?: BrowserEngine;
  readonly shellBackend?: ShellBackend;
  readonly faultPlan?: string | null;
  readonly artifactsDir?: string | null;
  readonly timeoutMs?: number;
}

export interface CheckArtifacts {
  readonly plan: string;
  readonly scenario: string;
  readonly report: string;
  readonly coverage: string;
  readonly states: string;
  readonly playwrightExport: string | null;
  readonly pytestExport: string | null;
}

export interface CheckCleanup {
  readonly removed: boolean;
  readonly error: string | null;
}

export interface CheckResult {
  readonly version: 1;
  readonly checkId: string;
  readonly targetId: string;
  readonly mode: string;
  readonly revision: string;
  readonly base: string | null;
  readonly entryUrl: string;
  readonly verdict: Verdict;
  readonly summary: string;
  readonly durationMs: number;
  readonly claims: readonly ClaimOutcome[];
  readonly regressions: readonly CandidateOutcome[];
  readonly findings: readonly Finding[];
  readonly quarantinedFindings: readonly Finding[];
  readonly referee: RefereeReport;
  readonly artifactsDir: string;
  readonly artifacts: CheckArtifacts;
  readonly cleanup: CheckCleanup;
}

interface CheckInput {
  readonly paths: TargetPaths;
  readonly manifest: ReturnType<typeof readManifest>;
  readonly modeId: string;
  readonly base: string | null;
  readonly profile: VerificationProfile | null;
  readonly invariantBinding: InvariantProfileBinding;
  readonly claims: readonly VerificationClaim[];
  readonly regressions: readonly RegressionScenario[];
  readonly availableRegressionIds: readonly string[];
  readonly browserEngine: BrowserEngine;
  readonly shellBackend: ShellBackend;
  readonly faultPlan: string | null;
  readonly timeoutMs: number;
  readonly checkId: string;
  readonly instanceName: string;
  readonly artifactsDir: string;
  readonly usesModeProbe: boolean;
  readonly usesBaseProbe: boolean;
}

interface CheckAttempt {
  readonly referee: RefereeResult;
  readonly entryUrl: string;
  readonly revision: string;
  readonly cleanup: CheckCleanup;
}

const DEFAULT_TIMEOUT_MS = 900_000;
const TIMEOUT_MIN_MS = 1_000;
const TIMEOUT_MAX_MS = 3_600_000;
const MAX_CHECK_REGRESSIONS = MAX_CANDIDATE_FINDINGS + REGRESSION_SELECTED_MAX;
const MAX_ARTIFACT_CHARS = 1_000_000;
const ARTIFACTS_KEPT_MAX = 20;
const ROOT_CHARS_MAX = 500;
const BASE_PATTERN = /^[A-Za-z0-9._/@{}^~-]{1,100}$/;
const CHECK_ID_PREFIX = "check-";

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  assert(typeof raw === "string", "check error message must be a string");
  assert(raw.length >= 0, "check error message length must be non-negative");
  return raw.slice(0, 500);
}

function normalizeRoot(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new CheckInputError("root must be a directory path");
  }
  const root = raw.trim();
  if (root.length === 0 || root.length > ROOT_CHARS_MAX) {
    throw new CheckInputError(`root must be 1 to ${ROOT_CHARS_MAX} characters`);
  }
  assert(root.length > 0, "check root must not be empty");
  assert(root.length <= ROOT_CHARS_MAX, "check root length must stay bounded");
  return resolve(root);
}

function normalizeBase(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new CheckInputError("base must be a Git ref");
  }
  const base = raw.trim();
  if (base.length === 0 || base.startsWith("-") || !BASE_PATTERN.test(base)) {
    throw new CheckInputError("base must be a safe Git ref");
  }
  assert(BASE_PATTERN.test(base), "check base must match the safe ref pattern");
  assert(base.length > 0, "check base must not be empty");
  return base;
}

function normalizeTimeout(raw: unknown): number {
  if (raw === undefined || raw === null) {
    return DEFAULT_TIMEOUT_MS;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < TIMEOUT_MIN_MS ||
    raw > TIMEOUT_MAX_MS
  ) {
    throw new CheckInputError(
      `timeoutMs must be an integer in [${TIMEOUT_MIN_MS}, ${TIMEOUT_MAX_MS}]`,
    );
  }
  assert(raw >= TIMEOUT_MIN_MS && raw <= TIMEOUT_MAX_MS, "check timeout bounded");
  assert(Number.isInteger(raw), "check timeout must be an integer");
  return raw;
}

function normalizeFaultPlan(profile: VerificationProfile | null, raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 32) {
    throw new CheckInputError("faultPlan must be a non-empty plan name");
  }
  try {
    faultRulesFor(profile, raw);
  } catch (error) {
    throw new CheckInputError(errorMessage(error));
  }
  assert(raw.length > 0, "normalized fault plan must not be empty");
  assert(raw.length <= 32, "fault plan name must stay bounded");
  return raw;
}

function normalizeBrowserEngine(raw: unknown): BrowserEngine {
  const value = raw === undefined || raw === null ? "chromium" : raw;
  assert(typeof value === "string" && value.length > 0, "browser engine must be a string");
  try {
    const engine = assertBrowserEngine(value);
    assert(engine.length > 0, "browser engine must not be empty");
    return engine;
  } catch (error) {
    throw new CheckInputError(errorMessage(error));
  }
}

function normalizeShellBackend(raw: unknown): ShellBackend {
  const value = raw === undefined || raw === null ? "target-exec" : raw;
  if (typeof value !== "string" || !SHELL_BACKENDS.includes(value as ShellBackend)) {
    throw new CheckInputError(`shellBackend must be one of ${SHELL_BACKENDS.join(", ")}`);
  }
  assert(SHELL_BACKENDS.includes(value as ShellBackend), "check shell backend declared");
  assert(value.length > 0, "shell backend must not be empty");
  return value as ShellBackend;
}

function normalizeMode(manifest: ReturnType<typeof readManifest>, raw: unknown): string {
  assert(manifest.id.length > 0, "mode lookup needs a valid manifest");
  if (raw !== undefined && raw !== null && typeof raw !== "string") {
    throw new CheckInputError("mode must be a target mode id");
  }
  try {
    const mode = resolveMode(manifest, typeof raw === "string" ? raw : null);
    assert(mode.id.length > 0, "resolved check mode must have an id");
    return mode.id;
  } catch (error) {
    if (error instanceof ManifestError) {
      throw new CheckInputError(error.message);
    }
    throw error;
  }
}

function loadProfile(root: string): VerificationProfile | null {
  assert(root.length > 0, "profile root must not be empty");
  try {
    const profile = readVerificationProfile(root);
    assert(profile === null || profile.version === 1, "check profile must be version 1");
    return profile;
  } catch (error) {
    throw new CheckInputError(`verification profile: ${errorMessage(error)}`);
  }
}

function selectItems<T extends { readonly id: string }>(
  all: readonly T[],
  requested: readonly string[] | null | undefined,
  label: string,
): T[] {
  assert(all.length <= 200, `available ${label}s must stay bounded`);
  if (requested === undefined || requested === null) {
    return [...all];
  }
  if (requested.length > 200) {
    throw new CheckInputError(`too many requested ${label} ids`);
  }
  const byId = new Map(all.map((item) => [item.id, item]));
  const selected: T[] = [];
  const seen = new Set<string>();
  for (const raw of requested) {
    if (typeof raw !== "string") {
      throw new CheckInputError(`${label} ids must be strings`);
    }
    const id = raw.trim();
    if (id.length === 0 || id.length > 100) {
      throw new CheckInputError(`${label} id must be 1 to 100 characters`);
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const item = byId.get(id);
    if (item === undefined) {
      throw new CheckInputError(`unknown ${label} id "${id}"`);
    }
    selected.push(item);
  }
  assert(selected.length === seen.size, "selected items must be unique");
  return selected;
}

function selectionOracles(
  claims: readonly VerificationClaim[],
  regressions: readonly RegressionScenario[],
): OracleSpec[] {
  const oracles = [
    ...claims.map((claim) => claim.oracle),
    ...regressions.map((regression) => regression.oracle),
  ];
  assert(oracles.length <= 400, "check oracle list must stay bounded");
  assert(oracles.every((oracle) => oracle.kind.length > 0), "check oracles must have kinds");
  return oracles;
}

function newCheckId(): string {
  const id = `${CHECK_ID_PREFIX}${Date.now()}-${randomBytes(4).toString("hex")}`;
  assert(id.startsWith(CHECK_ID_PREFIX), "check id prefix must be stable");
  assert(id.length <= 64, "check id must stay bounded");
  return id;
}

function checkInstanceName(checkId: string): string {
  const compact = checkId.slice(-12).replace(/[^a-z0-9]/g, "");
  const name = `ck-${compact}`;
  assert(/^[a-z0-9][a-z0-9-]{0,31}$/.test(name), "check instance name must be valid");
  assert(compact.length > 0, "check instance suffix must not be empty");
  return name;
}

function pruneCheckArtifacts(checksRoot: string, keepId: string): void {
  assert(checksRoot.length > 0, "artifact prune needs a checks root");
  if (!existsSync(checksRoot)) {
    return;
  }
  const names = readdirSync(checksRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(CHECK_ID_PREFIX))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  const others = names.filter((name) => name !== keepId);
  const remove = others.slice(Math.max(0, ARTIFACTS_KEPT_MAX - 1));
  for (const name of remove) {
    const dir = resolve(checksRoot, name);
    if (dir.startsWith(`${resolve(checksRoot)}${sep}`)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert(others.length >= remove.length, "pruned check artifacts must be a subset");
}

function prepareArtifactsDir(
  root: string,
  configured: string | null | undefined,
  checkId: string,
): string {
  const checksRoot = join(root, ".replay", ".state", "verify", "checks");
  let dir: string;
  if (configured !== undefined && configured !== null) {
    if (typeof configured !== "string" || configured.trim().length === 0) {
      throw new CheckInputError("artifactsDir must be a non-empty path");
    }
    dir = resolve(configured.trim());
  } else {
    dir = join(checksRoot, checkId);
  }
  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    throw new CheckInputError(`artifactsDir is not a directory: ${dir}`);
  }
  mkdirSync(dir, { recursive: true });
  if (configured === undefined || configured === null) {
    pruneCheckArtifacts(checksRoot, checkId);
  }
  assert(existsSync(dir), "check artifacts directory must exist");
  assert(dir.length > 0, "check artifacts directory path must not be empty");
  return dir;
}

function prepareCheck(options: CheckRunOptions): CheckInput {
  assert(options !== null && typeof options === "object", "check options must be an object");
  const root = normalizeRoot(options.root);
  const paths = targetPaths(root);
  const manifest = readManifest(paths);
  const modeId = normalizeMode(manifest, options.mode ?? null);
  const profile = loadProfile(paths.root);
  let invariantBinding: InvariantProfileBinding;
  try {
    invariantBinding = resolveInvariantProfile(paths.root, null);
  } catch (error) {
    throw new CheckInputError(`invariant profile: ${errorMessage(error)}`);
  }
  const allRegressions = loadRegressions(paths.root);
  const claims = selectItems(profile?.claims ?? [], options.claimIds ?? null, "claim");
  const regressions = selectItems(allRegressions, options.regressionIds ?? null, "regression");
  if (claims.length === 0 && regressions.length === 0) {
    throw new CheckInputError(
      "no deterministic checks selected; add claims to .replay/target/verify.json or a regression",
    );
  }
  if (regressions.length > MAX_CHECK_REGRESSIONS) {
    throw new CheckInputError(
      `check runs at most ${MAX_CHECK_REGRESSIONS} regressions; select a subset with --regression`,
    );
  }
  const base = normalizeBase(options.base ?? null);
  const oracles = selectionOracles(claims, regressions);
  const usesBaseProbe = oracles.some((oracle) => oracle.kind === "differential_json");
  if (usesBaseProbe && base === null) {
    throw new CheckInputError("differential_json checks require --base");
  }
  const browserEngine = normalizeBrowserEngine(options.browserEngine ?? "chromium");
  const shellBackend = normalizeShellBackend(options.shellBackend ?? "target-exec");
  const faultPlan = normalizeFaultPlan(profile, options.faultPlan ?? null);
  const timeoutMs = normalizeTimeout(options.timeoutMs);
  const checkId = newCheckId();
  const artifactsDir = prepareArtifactsDir(paths.root, options.artifactsDir ?? null, checkId);
  const effectiveProfile = profile === null ? null : { ...profile, claims };
  assert(effectiveProfile === null || effectiveProfile.claims.length === claims.length, "profile");
  assert(artifactsDir.length > 0, "check artifacts dir must be non-empty");
  return {
    paths,
    manifest,
    modeId,
    base,
    profile: effectiveProfile,
    invariantBinding,
    claims,
    regressions,
    availableRegressionIds: allRegressions.map((scenario) => scenario.id),
    browserEngine,
    shellBackend,
    faultPlan,
    timeoutMs,
    checkId,
    instanceName: checkInstanceName(checkId),
    artifactsDir,
    usesModeProbe: oracles.some((oracle) => oracle.kind === "mode_parity"),
    usesBaseProbe,
  };
}

function writeArtifact(file: string, text: string): void {
  assert(file.length > 0, "artifact path must not be empty");
  assert(text.length > 0 && text.length <= MAX_ARTIFACT_CHARS, "artifact text must be bounded");
  writeFileSync(file, text);
  assert(existsSync(file), "written artifact must exist");
}

async function cleanupAttempt(
  input: CheckInput,
  instanceStarted: boolean,
  modeProbe: TargetModeProbe | null,
  baseProbe: BaseTargetProbe | null,
  proxy: FaultProxyServer | null,
): Promise<CheckCleanup> {
  assert(input.instanceName.length > 0, "cleanup needs a check instance name");
  assert(typeof instanceStarted === "boolean", "cleanup needs an instance flag");
  let error: string | null = null;
  for (const action of [
    async () => { await modeProbe?.close(); },
    async () => { await baseProbe?.close(); },
    async () => { await proxy?.close(); },
  ]) {
    try {
      await action();
    } catch (caught) {
      error = error ?? errorMessage(caught);
    }
  }
  if (!instanceStarted) {
    return { removed: true, error };
  }
  let removed = false;
  try {
    await downTarget(input.paths, input.manifest, {
      name: input.instanceName,
      all: false,
    });
    removed = readInstanceState(input.paths, input.instanceName) === null;
    if (!removed) {
      error = error ?? "target instance still exists after cleanup";
    }
  } catch (caught) {
    error = error ?? `cleanup failed: ${errorMessage(caught)}`;
  }
  assert(typeof removed === "boolean", "cleanup removed flag must be boolean");
  assert(error === null || error.length > 0, "cleanup error must be null or non-empty");
  return { removed, error };
}

interface CheckRuntime {
  instanceStarted: boolean;
  entryUrl: string;
  revision: string;
  modeProbe: TargetModeProbe | null;
  baseProbe: BaseTargetProbe | null;
  proxy: FaultProxyServer | null;
}

function createRuntime(): CheckRuntime {
  const runtime: CheckRuntime = {
    instanceStarted: false,
    entryUrl: "",
    revision: "",
    modeProbe: null,
    baseProbe: null,
    proxy: null,
  };
  assert(runtime.instanceStarted === false, "check runtime starts without an instance");
  assert(runtime.entryUrl.length === 0, "check runtime starts without an entry URL");
  return runtime;
}

async function startCheckTarget(input: CheckInput, runtime: CheckRuntime): Promise<void> {
  const built = await buildTarget(input.paths, input.manifest);
  runtime.revision = built.rev;
  const up = await upTarget(input.paths, input.manifest, {
    name: input.instanceName,
    port: null,
    skipBuild: true,
    mode: input.modeId,
    rev: runtime.revision,
  });
  runtime.instanceStarted = true;
  runtime.entryUrl = up.state.entryUrl;
  if (input.profile?.reset.strategy === "snapshot") {
    await prepareTargetSnapshot(input.paths, input.manifest, input.instanceName);
  }
  assert(runtime.revision.length > 0, "started check target needs a revision");
  assert(runtime.entryUrl.length > 0, "started check target needs an entry URL");
}

async function startCheckProbes(
  input: CheckInput,
  runtime: CheckRuntime,
): Promise<string | null> {
  assert(runtime.entryUrl.length > 0, "check probes need a running target");
  assert(input.instanceName.length > 0, "check probes need an instance name");
  let proxyUrl: string | null = null;
  if (input.profile !== null && input.profile.proxyFaults.length > 0) {
    const proxy = new FaultProxyServer({
      targetUrl: runtime.entryUrl,
      rules: input.profile.proxyFaults,
      onLog: () => {},
    });
    runtime.proxy = proxy;
    proxyUrl = await proxy.start();
  }
  if (input.usesModeProbe) {
    runtime.modeProbe = new TargetModeProbe(input.paths, input.manifest, input.instanceName);
  }
  if (input.usesBaseProbe && input.base !== null) {
    const baseProbe = new BaseTargetProbe({
      root: input.paths.root,
      baseRef: input.base,
      modeId: input.modeId,
    });
    runtime.baseProbe = baseProbe;
    await baseProbe.provision();
  }
  assert(proxyUrl === null || proxyUrl.startsWith("http://127.0.0.1:"), "proxy URL loopback");
  return proxyUrl;
}

function refereeOptionsFor(
  input: CheckInput,
  runtime: CheckRuntime,
  proxyUrl: string | null,
): RefereeOptions {
  const modeProbe = runtime.modeProbe;
  const baseProbe = runtime.baseProbe;
  const invariantContext = buildPlanningInvariants({
    binding: input.invariantBinding,
    arm: "black-box",
    targetId: input.manifest.id,
    targetName: input.manifest.name,
    targetDescription: null,
    targetUrl: runtime.entryUrl,
    instruction: "",
    source: null,
    revision: null,
    base: null,
  });
  const options: RefereeOptions = {
    sessionId: input.checkId,
    artifactsDir: input.artifactsDir,
    mode: "verified",
    target: { root: input.paths.root, instance: input.instanceName },
    profile: input.profile,
    invariants: invariantContext.invariants,
    arm: "black-box",
    scenario: [],
    scenarioOverflow: false,
    candidates: [],
    legacyFindings: [],
    detectors: emptyDetectors(),
    budgetExhausted: false,
    claimIds: input.claims.map((claim) => claim.id),
    regressionScenarios: input.regressions,
    symbolExtractors: profileExtractors(input.invariantBinding.config),
    invariantProfile: {
      id: input.invariantBinding.id,
      revision: input.invariantBinding.revision,
      hash: input.invariantBinding.hash,
    },
    invariantProfileConfig: input.invariantBinding.config,
    probeMode: modeProbe === null ? undefined : (mode, path) => modeProbe.fetchMode(mode, path),
    probeBase: baseProbe === null ? undefined : (path) => baseProbe.fetchBase(path),
    shellBackend: input.shellBackend,
    faultPlan: input.faultPlan,
    proxyUrl,
    timeoutMs: input.timeoutMs,
    shrink: input.invariantBinding.config.explorationPolicy.shrink,
    reproductionRetries: input.invariantBinding.config.explorationPolicy.retry,
    signal: new AbortController().signal,
  };
  assert(options.mode === "verified", "check referee runs in verified mode");
  assert(options.timeoutMs !== undefined, "check referee timeout must be set");
  return options;
}

async function runCheckAttempt(input: CheckInput): Promise<CheckAttempt> {
  const runtime = createRuntime();
  let referee: RefereeResult | null = null;
  let primaryError: unknown = null;
  try {
    await startCheckTarget(input, runtime);
    const proxyUrl = await startCheckProbes(input, runtime);
    referee = await runReferee(refereeOptionsFor(input, runtime, proxyUrl));
  } catch (error) {
    primaryError = error;
  }
  const cleanup = await cleanupAttempt(
    input,
    runtime.instanceStarted,
    runtime.modeProbe,
    runtime.baseProbe,
    runtime.proxy,
  );
  if (primaryError !== null) {
    if (cleanup.error !== null) {
      throw new Error(
        `check failed: ${errorMessage(primaryError)}; cleanup failed: ${cleanup.error}`,
        { cause: primaryError },
      );
    }
    throw primaryError;
  }
  if (referee === null) {
    throw new Error("check referee result is missing");
  }
  assert(runtime.entryUrl.length > 0, "check attempt needs an entry URL");
  assert(runtime.revision.length > 0, "check attempt needs a revision");
  return { referee, entryUrl: runtime.entryUrl, revision: runtime.revision, cleanup };
}

function regressionOutcomes(
  input: CheckInput,
  referee: RefereeResult,
): CandidateOutcome[] {
  assert(input.regressions.length <= MAX_CHECK_REGRESSIONS, "check regressions must stay bounded");
  assert(referee.report.candidates.length <= MAX_CANDIDATE_FINDINGS * 2, "candidates bounded");
  const outcomes = input.regressions.map((scenario) => {
    const outcome = referee.report.candidates.find(
      (candidate) => candidate.candidateId === scenario.id,
    );
    if (outcome === undefined) {
      throw new Error(`regression ${scenario.id} has no referee outcome`);
    }
    return outcome;
  });
  assert(outcomes.length === input.regressions.length, "regression outcomes must match selection");
  return outcomes;
}

function writeCheckExports(
  input: CheckInput,
): Pick<CheckArtifacts, "playwrightExport" | "pytestExport"> {
  assert(input.artifactsDir.length > 0, "check exports need an artifacts directory");
  assert(input.regressions.length <= MAX_CHECK_REGRESSIONS, "check exports stay bounded");
  if (input.regressions.length === 0) {
    return { playwrightExport: null, pytestExport: null };
  }
  const exportDir = join(input.artifactsDir, "exports");
  mkdirSync(exportDir, { recursive: true });
  writeArtifact(
    join(exportDir, "regressions.playwright.ts"),
    renderPlaywrightExport(input.regressions),
  );
  writeArtifact(
    join(exportDir, "regressions.pytest.py"),
    renderPytestExport(input.regressions),
  );
  assert(existsSync(join(exportDir, "regressions.playwright.ts")), "playwright export exists");
  return {
    playwrightExport: "exports/regressions.playwright.ts",
    pytestExport: "exports/regressions.pytest.py",
  };
}

function finalizeCheck(
  input: CheckInput,
  plan: VerificationPlan,
  attempt: CheckAttempt,
  startedAt: number,
): CheckResult {
  const { referee, cleanup } = attempt;
  const regressions = regressionOutcomes(input, referee);
  const graph = new StateGraph();
  const statesText = `${JSON.stringify(graph.toSnapshot(), null, 2)}\n`;
  writeArtifact(join(input.artifactsDir, "states.json"), statesText);
  const reportText = `${JSON.stringify({
    version: 1,
    sessionId: input.checkId,
    plan,
    referee: referee.report,
    findings: referee.findings,
    quarantinedFindings: referee.quarantinedFindings,
    scenario: "scenario.json",
  }, null, 2)}\n`;
  writeArtifact(join(input.artifactsDir, "report.json"), reportText);
  const coverage = buildCoverageReport({
    sessionId: input.checkId,
    states: { nodes: 0, edges: 0, frontier: 0, overflow: false },
    selectedClaims: input.claims.map((claim) => claim.id),
    selectedRegressionIds: input.regressions.map((scenario) => scenario.id),
    claims: referee.report.claims,
    regressions,
    detectorIssues: referee.report.detectorIssues,
    gaps: plan.gaps,
  });
  writeArtifact(
    join(input.artifactsDir, "coverage.json"),
    `${JSON.stringify(coverage, null, 2)}\n`,
  );
  const exports = writeCheckExports(input);
  const durationMs = Math.round(performance.now() - startedAt);
  assert(durationMs >= 0, "check duration must be non-negative");
  assert(referee.report.claims.length === input.claims.length, "claim outcomes must match");
  return {
    version: 1,
    checkId: input.checkId,
    targetId: input.manifest.id,
    mode: input.modeId,
    revision: attempt.revision,
    base: input.base,
    entryUrl: attempt.entryUrl,
    verdict: referee.verdict,
    summary: referee.summary,
    durationMs,
    claims: referee.report.claims,
    regressions,
    findings: referee.findings,
    quarantinedFindings: referee.quarantinedFindings,
    referee: referee.report,
    artifactsDir: input.artifactsDir,
    artifacts: {
      plan: "plan.json",
      scenario: "scenario.json",
      report: "report.json",
      coverage: "coverage.json",
      states: "states.json",
      ...exports,
    },
    cleanup,
  };
}

export async function runCheck(options: CheckRunOptions): Promise<CheckResult> {
  const startedAt = performance.now();
  const input = prepareCheck(options);
  const revision = await resolveRepositoryRevision(input.paths.root, null);
  const plan = buildCheckPlan({
    profile: input.profile,
    revision,
    base: input.base,
    targetMode: input.modeId,
    claimIds: input.claims.map((claim) => claim.id),
    regressionIds: input.regressions.map((scenario) => scenario.id),
    availableRegressionIds: input.availableRegressionIds,
    manifestGaps: input.manifest.gaps,
  });
  writeVerificationPlan(input.artifactsDir, plan);
  const attempt = await runCheckAttempt(input);
  assert(attempt.revision === revision, "check plan and built target revisions must match");
  const result = finalizeCheck(input, plan, attempt, startedAt);
  assert(result.checkId === input.checkId, "check id must round-trip");
  return result;
}

export function checkExitCode(result: CheckResult): number {
  assert(result !== null && typeof result === "object", "check exit code needs a result");
  assert(result.checkId.length > 0, "check result needs an id");
  if (result.cleanup.error !== null || !result.cleanup.removed) {
    return 1;
  }
  if (result.verdict === "passed") {
    return 0;
  }
  if (result.verdict === "failed") {
    return 1;
  }
  if (result.verdict === "blocked") {
    return 3;
  }
  if (result.verdict === "inconclusive") {
    return 4;
  }
  return 5;
}
