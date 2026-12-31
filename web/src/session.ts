import type {
  FindingSeverity, SessionArtifacts, SessionEvent, SessionRecord, SessionRecording,
} from "./types";

export interface Step {
  readonly seq: number;
  readonly ts: number;
  readonly job: string;
  readonly role: string;
  readonly action: string;
  readonly args: Record<string, unknown>;
  readonly ok: boolean;
  readonly summary: string;
  readonly error: string | null;
  readonly durationMs: number;
  readonly screenshot: string | null;
  readonly url: string | null;
}

export interface JobLane {
  readonly id: string;
  readonly role: string;
  readonly running: boolean;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly steps: readonly Step[];
}

export interface LogLine {
  readonly seq: number;
  readonly ts: number;
  readonly job: string;
  readonly channel: string;
  readonly text: string;
}

const SEVERITIES: readonly FindingSeverity[] = ["blocker", "major", "minor", "note"];
const LOG_TEXT_KEYS = [
  "event", "level", "status", "method", "url", "origin", "path", "ruleId", "action",
  "message", "text", "error",
];

export function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function textOf(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

export function isActive(session: Pick<SessionRecord, "status">): boolean {
  return session.status === "running" || session.status === "queued";
}

function recordingsOf(artifacts: Record<string, unknown>): readonly SessionRecording[] {
  const recordings = artifacts["recordings"];
  if (Array.isArray(recordings)) return recordings as SessionRecording[];
  const video = textOf(artifacts, "video") || null;
  const trace = textOf(artifacts, "trace") || null;
  if (video === null && trace === null) return [];
  return [{ job: "session", role: "session", video, trace }];
}

export function normalizeSession(raw: SessionRecord): SessionRecord {
  const stored = recordOf(raw.artifacts);
  const artifacts: SessionArtifacts = {
    recordings: recordingsOf(stored),
    telemetry: textOf(stored, "telemetry") || null,
    report: textOf(stored, "report") || null,
  };
  return {
    ...raw,
    artifacts,
    findings: raw.findings ?? [],
    unverifiedFindings: raw.unverifiedFindings ?? [],
    dismissedFindings: raw.dismissedFindings ?? [],
    checks: raw.checks ?? null,
  };
}

export function severityRank(severity: FindingSeverity): number {
  return SEVERITIES.indexOf(severity);
}

export function stepsFrom(events: readonly SessionEvent[]): Step[] {
  return events.filter((event) => event.type === "step").map((event) => {
    const { data } = event;
    return {
      seq: Number(data["seq"] ?? event.seq),
      ts: event.ts,
      job: textOf(data, "job") || "session",
      role: textOf(data, "role"),
      action: textOf(data, "action") || textOf(data, "tool"),
      args: recordOf(data["args"]),
      ok: data["ok"] === true,
      summary: textOf(data, "summary"),
      error: textOf(data, "error") || null,
      durationMs: Number(data["durationMs"] ?? 0),
      screenshot: textOf(data, "screenshot") || null,
      url: textOf(data, "url") || null,
    };
  });
}

export function lanesFrom(
  events: readonly SessionEvent[],
  steps: readonly Step[],
  active: boolean,
): JobLane[] {
  const lanes = new Map<string, JobLane>();
  for (const event of events) {
    if (event.type !== "job") continue;
    const id = textOf(event.data, "id");
    const known = lanes.get(id);
    const started = textOf(event.data, "state") === "started";
    lanes.set(id, {
      id, role: textOf(event.data, "role"), running: started && active,
      startedAt: known?.startedAt ?? event.ts, endedAt: started ? null : event.ts, steps: [],
    });
  }
  for (const step of steps) {
    if (lanes.has(step.job)) continue;
    lanes.set(step.job, {
      id: step.job, role: step.role, running: active, startedAt: step.ts, endedAt: null, steps: [],
    });
  }
  return [...lanes.values()].map((lane) => ({
    ...lane, steps: steps.filter((step) => step.job === lane.id),
  }));
}

export function logsFrom(events: readonly SessionEvent[]): LogLine[] {
  return events.filter((event) => event.type === "log").map((event) => {
    const detail = { ...event.data, ...recordOf(event.data["data"]) };
    const parts = LOG_TEXT_KEYS.map((key) => detail[key])
      .filter((value) => typeof value === "string" || typeof value === "number");
    return {
      seq: event.seq, ts: event.ts, job: textOf(event.data, "job"),
      channel: textOf(event.data, "channel") || "log", text: parts.join(" "),
    };
  });
}

export function applyEvent(session: SessionRecord, event: SessionEvent): SessionRecord {
  if (event.type === "session.status") {
    return { ...session, status: textOf(event.data, "status") as SessionRecord["status"] };
  }
  if (event.type === "usage") {
    return { ...session, usage: event.data as unknown as SessionRecord["usage"] };
  }
  return session;
}

export function isPaused(events: readonly SessionEvent[]): boolean {
  const last = events.findLast((event) => event.type.startsWith("human."));
  return last?.type === "human.pause";
}
