import type { SessionStatus, SessionVerdict } from "@/types";

const GREEN = "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
const ORANGE = "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300";
const RED = "border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300";
const BLUE = "border-blue-500/40 bg-blue-500/15 text-blue-700 dark:text-blue-300";
const NEUTRAL = "border-border bg-muted/40 text-muted-foreground";

export function statusBadgeClass(status: SessionStatus): string {
  if (status === "running" || status === "queued") {
    return BLUE;
  }
  if (status === "completed" || status === "completed_deadline") {
    return GREEN;
  }
  if (status === "failed") {
    return RED;
  }
  return ORANGE;
}

export function verdictBadgeClass(verdict: SessionVerdict): string {
  if (verdict === "passed") {
    return GREEN;
  }
  if (verdict === "blocked") {
    return ORANGE;
  }
  if (verdict === "inconclusive") {
    return NEUTRAL;
  }
  if (verdict === "failed") {
    return RED;
  }
  return NEUTRAL;
}
