import { resolveDiscoveryArms, ArmPolicyError, type DiscoveryArm } from "../core/arms.ts";
import { assert } from "../manifest.ts";
import { carryNotebook } from "../qa/carry.ts";
import { viewNotebook, type Notebook, type NotebookView } from "../qa/notebook.ts";
import { SecretMask } from "../qa/secrets.ts";
import { PauseGate } from "../verifier/human-control.ts";
import {
  FreshTargetOrchestrator,
  resolveFreshVerificationContext,
  type FreshTargetProvisioner,
} from "../verifier/orchestrator.ts";
import { RemoteFreshTargetOrchestrator } from "../verifier/remote-runner.ts";
import { chromiumStatus } from "./chromium.ts";
import { ModelCatalog, type CatalogSnapshot, type createLanguageModel } from "./providers.ts";
import { parseSessionInput, SessionInputError, type SessionInput } from "./session-request.ts";
import { errorText, readMissionState, runSession } from "./session-run.ts";
import { activeModelSelection, parseModelParts } from "./settings.ts";
import { collectSourceContext, SourceContextError } from "./source.ts";
import { newSessionId, type SessionStore } from "./store.ts";
import { TargetStore } from "./targets.ts";
import type {
  NormalizedVerification,
  SessionDetail,
  SessionEvent,
  SessionRecord,
  SourceContext,
  StartSessionsResponse,
} from "./types.ts";

export { SessionInputError } from "./session-request.ts";

const ACTIVE_DEFAULT = 5;
const ACTIVE_MAX = 12;
const PENDING_MAX = 64;
const RECOVERED_MAX = 20;

export interface SessionManagerOptions {
  readonly targets?: TargetStore;
  readonly catalog?: ModelCatalog;
  readonly provisioner?: FreshTargetProvisioner;
  readonly createModel?: typeof createLanguageModel;
}

interface ActiveSession {
  readonly controller: AbortController;
  readonly gate: PauseGate;
  readonly emit: (type: string, data: Record<string, unknown>) => void;
}

type EventListener = (event: SessionEvent) => void;

function maxActiveSessions(): number {
  const value = Number(process.env["REPLAY_WEB_MAX_ACTIVE"] || ACTIVE_DEFAULT);
  const valid = Number.isInteger(value) && value >= 1 && value <= ACTIVE_MAX;
  assert(ACTIVE_DEFAULT <= ACTIVE_MAX, "default sessions must fit the limit");
  return valid ? value : ACTIVE_DEFAULT;
}

async function resolveModel(catalog: ModelCatalog, requested: string | null): Promise<string> {
  let snapshot: CatalogSnapshot;
  try {
    snapshot = await catalog.snapshot();
  } catch (error) {
    throw new SessionInputError(`Model catalog unavailable: ${errorText(error)}`);
  }
  const selection = requested ?? activeModelSelection(snapshot.defaultModel).model;
  const parts = selection === null ? null : parseModelParts(selection);
  if (selection === null || parts === null || snapshot.models.length === 0) {
    throw new SessionInputError(
      snapshot.error ?? "No model selected. Add a provider key in Settings.",
    );
  }
  const provider = snapshot.providers.find((item) => item.id === parts.providerId);
  if (provider === undefined) {
    throw new SessionInputError(`Unsupported model provider "${parts.providerId}"`);
  }
  if (!provider.configured) {
    throw new SessionInputError(
      `Model provider ${provider.name} has no API key. Add one in Settings.`,
    );
  }
  const model = selection.split("#")[0] ?? selection;
  if (!snapshot.models.some((item) => item.id === model)) {
    throw new SessionInputError(`model ${model} is not available for ${provider.name}`);
  }
  assert(model.length > 0, "a resolved model must not be empty");
  return model;
}

async function resolveSource(input: SessionInput): Promise<SourceContext | null> {
  assert(input.repoRoot === null || input.repoRoot.length > 0, "repository root must be valid");
  if (input.repoRoot === null) return null;
  try {
    return await collectSourceContext(input.repoRoot, input.verification.base);
  } catch (error) {
    if (!(error instanceof SourceContextError)) throw error;
    throw new SessionInputError(`repository source context: ${error.message}`);
  }
}

function resolveArms(input: SessionInput, hasSource: boolean): DiscoveryArm[] {
  assert(input.verification.kind.length > 0, "arms need a verification kind");
  try {
    return resolveDiscoveryArms(
      input.verification.discoveryArms, input.verification.kind, hasSource,
    );
  } catch (error) {
    if (error instanceof ArmPolicyError) throw new SessionInputError(error.message);
    throw error;
  }
}

async function resolveVerification(
  input: SessionInput,
  arms: readonly DiscoveryArm[],
): Promise<NormalizedVerification | null> {
  const request = input.verification;
  if (!request.provided) return null;
  let revision = request.requestedRevision ?? "HEAD";
  let mode = request.mode;
  if (request.freshTargets) {
    assert(input.targetRoot !== null, "a fresh target needs a root");
    try {
      const context = await resolveFreshVerificationContext(
        input.targetRoot, request.requestedRevision, request.mode,
      );
      revision = context.expectedRevision;
      mode = context.modeId;
    } catch (error) {
      throw new SessionInputError(`verification target: ${errorText(error)}`);
    }
  }
  assert(revision.length > 0, "a verification needs a revision");
  return {
    kind: request.kind,
    requestedRevision: request.requestedRevision,
    revision,
    base: request.base,
    freshTargets: request.freshTargets,
    resetPolicy: "fresh",
    mode,
    discoveryArms: arms,
    driverConfig: {
      browser: { driver: "playwright", engine: request.browserEngine },
      shell: { driver: request.shellDriver, enabled: request.shellEnabled },
      faults: { plan: request.faultPlan },
    },
  };
}

function createRecord(
  input: SessionInput,
  shared: Pick<SessionRecord, "model" | "groupId" | "startedAt" | "verification">,
  arm: DiscoveryArm,
  isFirst: boolean,
  source: SourceContext | null,
): SessionRecord {
  assert(shared.startedAt > 0, "a session needs a start time");
  assert(arm === "black-box" || source !== null, "white-box needs a repository");
  const { target, verification, repoRoot, notes, ...plain } = input;
  return {
    ...plain,
    ...shared,
    id: newSessionId(),
    arm,
    source: arm === "white-box" ? source : null,
    runsChecks: isFirst && verification.kind !== "explore",
    deadlineAtMs: null,
    targetId: target?.id ?? null,
    targetName: target?.name ?? null,
    targetDescription: target?.description ?? null,
    targetBinding: null,
    status: "queued",
    verdict: "unknown",
    summary: null,
    findings: [],
    unverifiedFindings: [],
    dismissedFindings: [],
    checks: null,
    candidateReport: null,
    completionReason: null,
    error: null,
    failureKind: null,
    finishedAt: null,
    durationMs: null,
    stepCount: 0,
    artifacts: { recordings: [], telemetry: null, report: null },
    usage: {
      inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, estimated: false, steps: 0,
    },
  };
}

function leftoverHint(session: SessionRecord): string {
  const { id, targetRoot, targetBinding, runsChecks } = session;
  assert(id.length > 0, "a closed session needs an id");
  if (typeof targetRoot !== "string") return "";
  const names = [targetBinding?.instance ?? null, runsChecks === true ? `ck-${id}` : null]
    .filter((name) => name !== null);
  assert(names.length <= 2, "a session owns at most two instances");
  return names.map((name) => ` To remove its instance: replay down --root ${targetRoot} ` +
    `--name ${name}`).join(".");
}

export class SessionManager {
  private readonly targets: TargetStore;
  private readonly catalog: ModelCatalog;
  private readonly provisioner: FreshTargetProvisioner;
  private readonly active = new Map<string, ActiveSession>();
  private readonly queued = new Map<string, SessionRecord>();
  private readonly listeners = new Map<string, Set<EventListener>>();

  constructor(
    private readonly store: SessionStore,
    private readonly options: SessionManagerOptions = {},
  ) {
    this.targets = options.targets ?? new TargetStore();
    this.catalog = options.catalog ?? new ModelCatalog();
    const endpoint = process.env["REPLAY_TARGET_RUNNER_URL"] ?? "";
    this.provisioner = options.provisioner ?? (endpoint.length > 0
      ? new RemoteFreshTargetOrchestrator({ endpoint })
      : new FreshTargetOrchestrator());
    assert(this.provisioner.maxTargets >= 1, "a provisioner must allow one target");
  }

  subscribe(id: string, afterSeq: number, listener: EventListener): () => void {
    assert(id.length > 0, "subscribe needs a session id");
    assert(afterSeq >= 0, "subscribe cursor must be non-negative");
    const listeners = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, listeners);
    listeners.add(listener);
    for (const event of this.store.readEvents(id, afterSeq)) listener(event);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(id);
    };
  }

  private createEmitter(id: string): ActiveSession["emit"] {
    let seq = (this.store.readEvents(id).at(-1)?.seq ?? -1) + 1;
    assert(seq >= 0, "event sequence must be non-negative");
    return (type, data) => {
      assert(type.length > 0, "an event needs a type");
      const event: SessionEvent = { seq, ts: Date.now(), type, data };
      seq += 1;
      try {
        this.store.appendEvent(id, event);
      } catch (error) {
        process.stderr.write(`session ${id} event ${type} was not stored: ${errorText(error)}\n`);
      }
      for (const listener of this.listeners.get(id) ?? []) listener(event);
    };
  }

  async health(): Promise<Record<string, unknown>> {
    let snapshot: CatalogSnapshot | null = null;
    let catalogError: string | null = null;
    try {
      snapshot = await this.catalog.snapshot();
    } catch (error) {
      catalogError = errorText(error);
    }
    const selection = activeModelSelection(snapshot?.defaultModel ?? null);
    const base = selection.model?.split("#")[0] ?? null;
    const model = snapshot?.models.find((item) => item.id === base) ?? null;
    const provider = snapshot?.providers.find((item) => item.id === model?.providerId) ?? null;
    const configured = provider?.configured === true;
    const keyError = model !== null && !configured
      ? `Model provider ${provider?.name ?? model.providerName} has no API key. Add it in Settings.`
      : null;
    assert(this.active.size <= ACTIVE_MAX, "active sessions must stay bounded");
    assert(this.queued.size <= PENDING_MAX, "queued sessions must stay bounded");
    return {
      ok: true,
      model: selection.model,
      modelConfigured: configured,
      error: keyError ?? catalogError ?? snapshot?.error ?? null,
      activeSessions: this.active.size,
      maxActiveSessions: maxActiveSessions(),
      chromium: chromiumStatus(),
    };
  }

  list(): SessionRecord[] {
    const sessions = this.store.list();
    assert(sessions.length <= 100, "listed sessions must stay bounded");
    return sessions;
  }

  detail(id: string): SessionDetail | null {
    assert(id.length > 0, "session detail needs an id");
    const session = this.store.read(id);
    return session === null ? null : { session, events: this.store.readEvents(id) };
  }

  notebook(id: string): NotebookView | null {
    assert(id.length > 0, "a notebook needs a session id");
    const state = readMissionState(this.store, id);
    if (state === null) return null;
    return viewNotebook(new SecretMask(state.secrets).hideNotebook(state.notebook));
  }

  fullNotebook(id: string): Notebook | null {
    assert(id.length > 0, "a notebook needs a session id");
    const state = readMissionState(this.store, id);
    if (state === null) return null;
    const notebook = new SecretMask(state.secrets).hideNotebook(state.notebook);
    assert(notebook.version === 1, "an exported notebook keeps its version");
    return notebook;
  }

  async start(raw: unknown): Promise<StartSessionsResponse> {
    const input = parseSessionInput(raw, this.targets);
    const chromium = chromiumStatus();
    if (input.verification.browserEngine === "chromium" && !chromium.installed) {
      throw new SessionInputError(
        `Chromium is not installed at ${chromium.executablePath}. ` +
          `Run "${chromium.installCommand}".`,
      );
    }
    const model = await resolveModel(this.catalog, input.model);
    const source = await resolveSource(input);
    const arms = resolveArms(input, source !== null);
    const verification = await resolveVerification(input, arms);
    if (this.active.size + this.queued.size + arms.length > PENDING_MAX) {
      throw new SessionInputError(`too many pending sessions (limit ${PENDING_MAX})`);
    }
    const groupId = arms.length > 1 ? newSessionId().replace(/^s-/, "g-") : null;
    const shared = { model, groupId, verification, startedAt: Date.now() };
    const sessions = arms.map((arm, index) =>
      createRecord(input, shared, arm, index === 0, source));
    for (const record of sessions) {
      this.store.create(record);
      if (input.notes !== null) {
        const notebook = carryNotebook(input.notes);
        this.store.writeAgentState(record.id, {
          notebook, login: null, signedIn: false, secrets: [],
        });
      }
      this.queued.set(record.id, record);
    }
    this.drainQueue();
    assert(sessions.length === arms.length, "every arm gets one session");
    assert(sessions.length >= 1, "a start creates at least one session");
    return { sessions, groupId };
  }

  private drainQueue(): void {
    const limit = maxActiveSessions();
    for (const [id, record] of this.queued) {
      if (this.active.size >= limit) break;
      this.queued.delete(id);
      assert(!this.active.has(id), "a session cannot be active and queued");
      const active: ActiveSession = {
        controller: new AbortController(), gate: new PauseGate(), emit: this.createEmitter(id),
      };
      this.active.set(id, active);
      void this.execute(record, active);
    }
    assert(this.queued.size <= PENDING_MAX, "queued sessions must stay bounded");
  }

  private async execute(record: SessionRecord, active: ActiveSession): Promise<void> {
    const { controller, gate, emit } = active;
    let finished: SessionRecord = record;
    try {
      const { createModel } = this.options;
      finished = await runSession(record, {
        store: this.store, provisioner: this.provisioner, signal: controller.signal, gate, emit,
        ...(createModel === undefined ? {} : { createModel }),
      });
    } catch (error) {
      process.stderr.write(`session ${record.id} crashed: ${errorText(error)}\n`);
      finished = { ...record, status: "failed", error: errorText(error) };
    } finally {
      this.active.delete(record.id);
      this.announceEnd(finished, emit);
      this.drainQueue();
    }
    assert(!this.active.has(record.id), "a finished session must leave the active set");
  }

  private announceEnd(record: SessionRecord, emit: ActiveSession["emit"]): void {
    const { status, verdict, durationMs, error } = record;
    assert(status !== "queued" && status !== "running", "an ended session has a final status");
    assert(verdict.length > 0, "an ended session has a verdict");
    emit("session.status", { status, verdict, durationMs, error });
    emit("session.done", { status, verdict, durationMs, error });
  }

  stop(id: string): boolean {
    assert(id.length > 0, "stop needs a session id");
    const active = this.active.get(id);
    if (active !== undefined) {
      active.controller.abort();
      return true;
    }
    const queued = this.queued.get(id);
    if (queued === undefined) return false;
    this.queued.delete(id);
    const finishedAt = Date.now();
    const record: SessionRecord = {
      ...queued, status: "stopped", error: "Stopped by user", finishedAt,
      durationMs: Math.max(0, finishedAt - queued.startedAt),
    };
    this.store.writeMeta(record);
    this.announceEnd(record, this.createEmitter(id));
    assert(!this.queued.has(id), "a stopped session must leave the queue");
    return true;
  }

  pause(id: string): boolean {
    assert(id.length > 0, "pause needs a session id");
    const active = this.active.get(id);
    if (active?.gate.pause() === true) active.emit("human.pause", { paused: true });
    return active?.gate.paused ?? false;
  }

  resume(id: string): boolean {
    assert(id.length > 0, "resume needs a session id");
    const active = this.active.get(id);
    if (active?.gate.resume() === true) active.emit("human.resume", { paused: false });
    return active?.gate.paused ?? false;
  }

  close(): void {
    assert(this.active.size <= ACTIVE_MAX, "active sessions must be bounded");
    for (const active of this.active.values()) active.controller.abort();
  }

  recover(): number {
    const interrupted = this.store.list().filter((session) =>
      session.finishedAt === null && ["queued", "running"].includes(session.status));
    for (const session of interrupted.slice(RECOVERED_MAX)) {
      this.store.writeMeta({
        ...session, status: "failed", finishedAt: Date.now(),
        error: "Too many sessions were interrupted by the restart. Start this one again." +
          leftoverHint(session),
      });
    }
    let recovered = 0;
    for (const session of interrupted.slice(0, RECOVERED_MAX)) {
      if (this.active.has(session.id) || this.queued.has(session.id)) continue;
      if (session.artifacts?.recordings === undefined || session.parallel === undefined) {
        this.store.writeMeta({
          ...session, status: "failed", finishedAt: Date.now(),
          error: "This session was started by an older version and cannot be resumed." +
            leftoverHint(session),
        });
        continue;
      }
      this.queued.set(session.id, { ...session, status: "queued" });
      recovered += 1;
    }
    this.drainQueue();
    assert(recovered <= RECOVERED_MAX, "recovered sessions must stay bounded");
    return recovered;
  }
}
