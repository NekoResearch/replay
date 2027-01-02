import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { TargetError, UsageError } from "../errors.ts";
import { assert, ManifestError, resolveMode, type TargetManifest } from "../manifest.ts";
import { readInstanceState, readManifest, targetPaths, type TargetPaths } from "../state.ts";
import { buildTarget, downTarget, prepareTargetSnapshot, upTarget } from "../target.ts";
import { BaseTargetProbe } from "./base-probe.ts";
import {
  assertBrowserEngine,
  SHELL_BACKENDS,
  type BrowserEngine,
  type ShellBackend,
} from "./contracts.ts";
import { renderPlaywrightExport, renderPytestExport } from "./export.ts";
import { FaultProxyServer } from "./fault-proxy.ts";
import { TargetModeProbe } from "./mode-probe.ts";
import {
  faultRulesFor,
  readVerificationProfile,
  withTerminal,
  type VerificationClaim,
  type VerificationProfile,
} from "./profile.ts";
import { loadRegressions, type RegressionScenario } from "./regressions.ts";
import { runCheckLane } from "./scenario-runner.ts";
import type { CheckReport, ClaimOutcome, RegressionOutcome, Verdict } from "./verdict.ts";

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
  readonly shellEnabled?: boolean;
  readonly faultPlan?: string | null;
  readonly artifactsDir?: string | null;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly instance?: string;
  readonly attach?: boolean;
}

export interface CheckCleanup {
  readonly removed: boolean;
  readonly error: string | null;
}

export interface CheckResult {
  readonly version: 2;
  readonly checkId: string;
  readonly targetId: string;
  readonly mode: string;
  readonly revision: string;
  readonly base: string | null;
  readonly entryUrl: string | null;
  readonly verdict: Verdict;
  readonly summary: string;
  readonly coverageMet: boolean;
  readonly deadlineReached: boolean;
  readonly durationMs: number;
  readonly claims: readonly ClaimOutcome[];
  readonly regressions: readonly RegressionOutcome[];
  readonly gaps: readonly string[];
  readonly artifactsDir: string;
  readonly artifacts: Readonly<Record<string, string>>;
  readonly cleanup: CheckCleanup;
}

interface CheckInput {
  readonly paths: TargetPaths;
  readonly manifest: TargetManifest;
  readonly modeId: string;
  readonly base: string | null;
  readonly profile: VerificationProfile | null;
  readonly claims: readonly VerificationClaim[];
  readonly regressions: readonly RegressionScenario[];
  readonly browserEngine: BrowserEngine;
  readonly shellBackend: ShellBackend;
  readonly shellEnabled: boolean;
  readonly faultPlan: string | null;
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
  readonly checkId: string;
  readonly instanceName: string;
  readonly isAttached: boolean;
  readonly artifactsDir: string;
}

const DEFAULT_TIMEOUT_MS = 900_000;
const TIMEOUT_MIN_MS = 1_000;
const TIMEOUT_MAX_MS = 3_600_000;
const ARTIFACT_CHARS_MAX = 2_000_000;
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

function normalizeMode(manifest: TargetManifest, raw: unknown): string {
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

function assertDifferentialBase(
  claims: readonly VerificationClaim[],
  regressions: readonly RegressionScenario[],
  base: string | null,
): void {
  const total = claims.length + regressions.length;
  assert(total <= 400, "selected checks must stay bounded");
  if (total === 0) {
    throw new CheckInputError(
      "no deterministic checks selected; add claims to .replay/target/verify.json or a regression",
    );
  }
  assert(base === null || base.length > 0, "base ref must not be empty");
  if (base === null && usesOracle({ claims, regressions }, "differential_json")) {
    throw new CheckInputError("differential_json checks require --base");
  }
}

function usesOracle(
  input: Pick<CheckInput, "claims" | "regressions">,
  kind: "mode_parity" | "differential_json",
): boolean {
  assert(kind.length > 0, "oracle lookup needs a kind");
  return [...input.claims, ...input.regressions].some((item) => item.oracle.kind === kind);
}

function prepareCheck(options: CheckRunOptions): CheckInput {
  const paths = targetPaths(normalizeRoot(options.root));
  const manifest = readManifest(paths);
  const modeId = normalizeMode(manifest, options.mode);
  const profile = withTerminal(loadProfile(paths.root), manifest);
  const claims = selectItems(profile?.claims ?? [], options.claimIds, "claim");
  const regressions = selectItems(
    loadRegressions(paths.root), options.regressionIds, "regression",
  );
  const base = normalizeBase(options.base);
  assertDifferentialBase(claims, regressions, base);
  const checkId = newCheckId();
  const input: Omit<CheckInput, "artifactsDir"> = {
    paths,
    manifest,
    modeId,
    base,
    profile,
    claims,
    regressions,
    browserEngine: normalizeBrowserEngine(options.browserEngine),
    shellBackend: normalizeShellBackend(options.shellBackend),
    shellEnabled: options.shellEnabled ?? true,
    faultPlan: normalizeFaultPlan(profile, options.faultPlan),
    timeoutMs: normalizeTimeout(options.timeoutMs),
    signal: options.signal,
    checkId,
    instanceName: options.instance ?? checkInstanceName(checkId),
    isAttached: options.attach === true,
  };
  const artifactsDir = prepareArtifactsDir(paths.root, options.artifactsDir, checkId);
  assert(artifactsDir.length > 0, "check needs an artifacts directory");
  return { ...input, artifactsDir };
}

function writeArtifact(input: CheckInput, name: string, text: string): string {
  assert(name.length > 0 && !name.startsWith("/"), "artifact name must be relative");
  assert(text.length > 0 && text.length <= ARTIFACT_CHARS_MAX, "artifact text must be bounded");
  mkdirSync(join(input.artifactsDir, "exports"), { recursive: true });
  writeFileSync(join(input.artifactsDir, name), text);
  return name;
}

class CheckRuntime {
  private readonly closers: (() => Promise<unknown>)[] = [];
  private started = false;
  revision = "";
  entryUrl: string | null = null;

  constructor(private readonly input: CheckInput) {
    assert(input.instanceName.length > 0, "check runtime needs an instance name");
  }

  private async attach(): Promise<void> {
    const { paths, manifest, instanceName } = this.input;
    const state = readInstanceState(paths, instanceName);
    if (state === null) throw new TargetError(`no such target instance: ${instanceName}`);
    this.revision = state.rev;
    this.entryUrl = state.entryUrl;
    if (this.input.profile?.reset.strategy === "snapshot") {
      await prepareTargetSnapshot(paths, manifest, instanceName);
    }
    assert(this.revision.length > 0, "an attached target needs a revision");
    assert(!this.started, "an attached target is not ours to remove");
  }

  async start(): Promise<void> {
    const { paths, manifest, instanceName, modeId, signal } = this.input;
    signal?.throwIfAborted();
    if (this.input.isAttached) return this.attach();
    this.revision = (await buildTarget(paths, manifest)).rev;
    signal?.throwIfAborted();
    this.started = true;
    if (readInstanceState(paths, instanceName) !== null) {
      await downTarget(paths, manifest, { name: instanceName, all: false });
    }
    const up = await upTarget(paths, manifest, {
      name: instanceName, port: null, skipBuild: true, mode: modeId, rev: this.revision,
    });
    this.entryUrl = up.state.entryUrl;
    if (this.input.profile?.reset.strategy === "snapshot") {
      await prepareTargetSnapshot(paths, manifest, instanceName);
    }
    assert(this.revision.length > 0, "started check target needs a revision");
    assert(this.entryUrl !== "", "started check target needs an entry URL");
  }

  private async startProxy(): Promise<string | null> {
    const rules = this.input.profile?.proxyFaults ?? [];
    assert(this.revision.length > 0, "fault proxy needs a running target");
    if (rules.length === 0 || this.entryUrl === null) return null;
    const proxy = new FaultProxyServer({ targetUrl: this.entryUrl, rules, onLog: () => {} });
    this.closers.push(() => proxy.close());
    const url = await proxy.start();
    assert(url.startsWith("http://127.0.0.1:"), "fault proxy must listen on loopback");
    return url;
  }

  async run(): Promise<CheckReport> {
    const { input } = this;
    const proxyUrl = await this.startProxy();
    let modeProbe: TargetModeProbe | null = null;
    let baseProbe: BaseTargetProbe | null = null;
    if (usesOracle(input, "mode_parity")) {
      modeProbe = new TargetModeProbe(input.paths, input.manifest, input.instanceName);
      this.closers.push(() => modeProbe?.close() ?? Promise.resolve());
    }
    if (usesOracle(input, "differential_json") && input.base !== null) {
      baseProbe = new BaseTargetProbe({
        root: input.paths.root, baseRef: input.base, modeId: input.modeId,
      });
      this.closers.push(() => baseProbe?.close() ?? Promise.resolve());
      await baseProbe.provision();
    }
    assert(this.revision.length > 0, "check needs a running target");
    return runCheckLane({
      ...input,
      instance: input.instanceName,
      engine: input.browserEngine,
      proxyUrl,
      probeMode: modeProbe?.fetchMode.bind(modeProbe),
      probeBase: baseProbe?.fetchBase.bind(baseProbe),
    });
  }

  async stop(): Promise<CheckCleanup> {
    const { paths, manifest, instanceName: name } = this.input;
    const closed = await Promise.allSettled(this.closers.map((close) => close()));
    const failed = closed.find((result) => result.status === "rejected");
    let error = failed === undefined ? null : errorMessage(failed.reason);
    if (this.started && readInstanceState(paths, name) !== null) {
      await downTarget(paths, manifest, { name, all: false })
        .catch((caught: unknown) => { error ??= `cleanup failed: ${errorMessage(caught)}`; });
    }
    const removed = this.input.isAttached || readInstanceState(paths, name) === null;
    if (!removed) error ??= "target instance still exists after cleanup";
    assert(removed || error !== null, "failed cleanup must report an error");
    return { removed, error };
  }
}

async function runAttempt(input: CheckInput, runtime: CheckRuntime): Promise<{
  readonly report: CheckReport;
  readonly cleanup: CheckCleanup;
}> {
  assert(runtime.revision.length === 0, "check runtime must start only once");
  let report: CheckReport;
  try {
    await runtime.start();
    report = await runtime.run();
  } catch (error) {
    const cleanup = await runtime.stop();
    if (cleanup.error === null) throw error;
    throw new Error(
      `check failed: ${errorMessage(error)}; cleanup failed: ${cleanup.error}`, { cause: error },
    );
  }
  assert(report.claims.length === input.claims.length, "every claim must have an outcome");
  return { report, cleanup: await runtime.stop() };
}

export async function runCheck(options: CheckRunOptions): Promise<CheckResult> {
  const startedAt = performance.now();
  const input = prepareCheck(options);
  const runtime = new CheckRuntime(input);
  const { report, cleanup } = await runAttempt(input, runtime);
  const artifacts: Record<string, string> = {};
  if (input.regressions.length > 0) {
    artifacts["playwrightExport"] = writeArtifact(
      input, "exports/regressions.playwright.ts", renderPlaywrightExport(input.regressions),
    );
    artifacts["pytestExport"] = writeArtifact(
      input, "exports/regressions.pytest.py", renderPytestExport(input.regressions),
    );
  }
  artifacts["report"] = "report.json";
  const { version: reportVersion, ...outcome } = report;
  assert(reportVersion === 3, "check report version must be 3");
  const result: CheckResult = {
    ...outcome,
    version: 2,
    checkId: input.checkId,
    targetId: input.manifest.id,
    mode: input.modeId,
    revision: runtime.revision,
    base: input.base,
    entryUrl: runtime.entryUrl,
    durationMs: Math.round(performance.now() - startedAt),
    gaps: [...input.manifest.gaps, ...(input.profile?.gaps ?? [])],
    artifactsDir: input.artifactsDir,
    artifacts,
    cleanup,
  };
  writeArtifact(input, "report.json", `${JSON.stringify(result, null, 2)}\n`);
  assert(result.checkId === input.checkId, "check id must round-trip");
  return result;
}

export function checkExitCode(result: CheckResult): number {
  assert(result.checkId.length > 0, "check result needs an id");
  if (result.cleanup.error !== null || !result.cleanup.removed) return 1;
  const codes: Readonly<Record<Verdict, number>> = {
    passed: 0, failed: 1, blocked: 3, inconclusive: 4,
  };
  const code = codes[result.verdict];
  assert(Number.isInteger(code), "check verdict must have an exit code");
  return code;
}
