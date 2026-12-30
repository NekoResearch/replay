import { ArrowLeft, Loader2 } from "lucide-react";

import { fetchSessions } from "@/api";
import { useCachedQuery } from "@/cache";
import { ArmBadge } from "@/components/arm-badge";
import { CompareGrid } from "@/components/CompareGrid";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { formatDuration, formatTokens } from "@/format";
import type { DiscoveryArm, SessionRecord } from "@/types";

interface ArmSummary {
  readonly arm: DiscoveryArm | null;
  readonly sessions: number;
  readonly passed: number;
  readonly failed: number;
  readonly blocked: number;
  readonly inconclusive: number;
  readonly confirmed: number;
  readonly tokens: number;
  readonly avgDurationMs: number;
}

function summarizeArms(sessions: readonly SessionRecord[]): ArmSummary[] {
  const bounded = sessions.slice(0, 50);
  const groups = new Map<string, SessionRecord[]>();
  for (const session of bounded) {
    const key = session.arm ?? "unassigned";
    const list = groups.get(key) ?? [];
    list.push(session);
    groups.set(key, list);
  }
  const summaries: ArmSummary[] = [];
  for (const list of groups.values()) {
    const arm = list[0]?.arm ?? null;
    const duration = list.reduce((sum, session) => sum + (session.durationMs ?? 0), 0);
    summaries.push({
      arm,
      sessions: list.length,
      passed: list.filter((session) => session.verdict === "passed").length,
      failed: list.filter((session) => session.verdict === "failed").length,
      blocked: list.filter((session) => session.verdict === "blocked").length,
      inconclusive: list.filter((session) => session.verdict === "inconclusive").length,
      confirmed: list.reduce((sum, session) => sum + (session.referee?.confirmedFindings ?? 0), 0),
      tokens: list.reduce((sum, session) => sum + (session.usage?.totalTokens ?? 0), 0),
      avgDurationMs: list.length === 0 ? 0 : Math.round(duration / list.length),
    });
  }
  return summaries.slice(0, 4);
}

function VerdictCount({ label, count }: { readonly label: string; readonly count: number }) {
  if (count === 0) {
    return null;
  }
  return (
    <Badge variant="outline">
      {count} {label}
    </Badge>
  );
}

function ArmSummaryCard({ summary }: { readonly summary: ArmSummary }) {
  return (
    <div className="rounded-lg border border-border bg-muted/15 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <ArmBadge arm={summary.arm} />
        <span className="text-xs text-muted-foreground">
          {summary.sessions} session{summary.sessions === 1 ? "" : "s"}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        <VerdictCount count={summary.passed} label="passed" />
        <VerdictCount count={summary.failed} label="failed" />
        <VerdictCount count={summary.blocked} label="blocked" />
        <VerdictCount count={summary.inconclusive} label="inconclusive" />
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2 text-xs">
        <div>
          <div className="text-muted-foreground">Confirmed</div>
          <div className="font-medium text-foreground">{summary.confirmed}</div>
        </div>
        <div>
          <div className="text-muted-foreground">Tokens</div>
          <div className="font-medium text-foreground">{formatTokens(summary.tokens)}</div>
        </div>
        <div>
          <div className="text-muted-foreground">Avg time</div>
          <div className="font-medium text-foreground">
            {formatDuration(summary.avgDurationMs)}
          </div>
        </div>
      </div>
    </div>
  );
}

function ArmSummaryCards({ sessions }: { readonly sessions: readonly SessionRecord[] }) {
  const summaries = summarizeArms(sessions);
  if (summaries.length === 0) {
    return null;
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">Arms in this group</CardTitle>
      </CardHeader>
      <CardContent>
        <div className={summaries.length > 1 ? "grid gap-3 md:grid-cols-2" : "grid gap-3"}>
          {summaries.map((summary) => (
            <ArmSummaryCard key={summary.arm ?? "unassigned"} summary={summary} />
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

export function ComparePage({
  groupId,
  navigate,
}: {
  readonly groupId: string;
  readonly navigate: (path: string) => void;
}) {
  const query = useCachedQuery<{ sessions: SessionRecord[] }>("sessions", fetchSessions, {
    fetchOnMount: false,
  });
  const sessions = (query.data?.sessions ?? [])
    .filter((session) => session.groupId === groupId)
    .sort((left, right) => left.startedAt - right.startedAt);
  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 p-4 md:p-6">
      <div className="flex items-center justify-between gap-3">
        <Button onClick={() => navigate("/sessions")} size="sm" variant="ghost">
          <ArrowLeft />
          All sessions
        </Button>
        <span className="text-xs text-muted-foreground">
          {sessions.length} direction{sessions.length === 1 ? "" : "s"} in group
        </span>
      </div>
      <div>
        <h2 className="text-lg font-semibold text-foreground">Compare arms and directions</h2>
        <p className="text-sm text-muted-foreground">
          One prompt, parallel exploration branches. Compare black-box and white-box verdicts,
          tokens, steps and findings side by side.
        </p>
      </div>
      <ArmSummaryCards sessions={sessions} />
      {query.loading ? (
        <div className="grid h-48 place-items-center text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
        </div>
      ) : (
        <CompareGrid
          onOpen={(id) => navigate(`/sessions/${id}`)}
          sessionIds={sessions.map((session) => session.id)}
        />
      )}
    </div>
  );
}
