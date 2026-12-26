import type { SessionRecord, SessionUsage, SessionVerdict } from "./types";

export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return "n/a";
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

export function formatDate(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

export function verdictLabel(verdict: SessionVerdict): string {
  if (verdict === "passed") {
    return "Passed";
  }
  if (verdict === "failed") {
    return "Failed";
  }
  if (verdict === "blocked") {
    return "Blocked";
  }
  if (verdict === "inconclusive") {
    return "Inconclusive";
  }
  return "Unknown";
}

export function formatTokens(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return "0";
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }
  if (value >= 10_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return Math.round(value).toLocaleString("en-US");
}

export function formatCost(value: number | null | undefined, estimated = false): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return "cost n/a";
  }
  const abs = Math.abs(value);
  const digits = abs === 0 ? 2 : abs < 0.0001 ? 6 : abs < 0.01 ? 4 : abs < 1 ? 3 : 2;
  return `${estimated ? "~" : ""}$${value.toFixed(digits)}`;
}

export function sessionUsage(session: SessionRecord): SessionUsage {
  return session.usage ?? {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: null,
    estimated: false,
    steps: 0,
  };
}
