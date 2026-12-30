import { ArrowUpRight, CircleAlert, Film, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

import { apiGet, artifactUrl } from "@/api";
import { ArmBadge } from "@/components/arm-badge";
import { EvidenceImage } from "@/components/evidence-image";
import { Badge } from "@/components/ui/badge";
import { statusBadgeClass, verdictBadgeClass } from "@/components/result-badges";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  formatCost,
  formatDuration,
  formatTokens,
  truncate,
  verdictLabel,
} from "@/format";
import type { SessionDetail, SessionEvent, SessionRecord } from "@/types";

function isTerminal(status: SessionRecord["status"]): boolean {
  return status === "completed" || status === "completed_deadline" ||
    status === "failed" || status === "stopped";
}

function lastScreenshot(events: readonly SessionEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) {
      continue;
    }
    if (event.type !== "step" && event.type !== "initial_state") {
      continue;
    }
    const path = event.data["screenshot"];
    if (typeof path === "string" && path.length > 0) {
      return path;
    }
  }
  return null;
}

function stepCountOf(events: readonly SessionEvent[]): number {
  let count = 0;
  for (const event of events) {
    if (event.type === "step") {
      count += 1;
    }
  }
  return count;
}



function useCompareDetail(sessionId: string): {
  readonly detail: SessionDetail | null;
  readonly error: string | null;
} {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const load = async (): Promise<void> => {
      try {
        const next = await apiGet<SessionDetail>(
          `/api/sessions/${encodeURIComponent(sessionId)}`,
        );
        if (cancelled) {
          return;
        }
        setDetail(next);
        setError(null);
        if (!isTerminal(next.session.status)) {
          timer = window.setTimeout(() => void load(), 1_500);
        }
      } catch (caught) {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        window.clearTimeout(timer);
      }
    };
  }, [sessionId]);
  return { detail, error };
}

function CompareCardFooter({
  session,
  video,
  onOpen,
}: {
  readonly session: SessionRecord;
  readonly video: string | null;
  readonly onOpen: (id: string) => void;
}) {
  return (
    <div className="flex items-center gap-2 border-t border-border pt-3">
      <Button onClick={() => onOpen(session.id)} size="sm">
        Open replay
        <ArrowUpRight />
      </Button>
      {video !== null ? (
        <a
          className={
            "inline-flex items-center gap-1 text-xs text-muted-foreground " +
            "underline-offset-4 hover:text-foreground hover:underline"
          }
          href={video}
        >
          <Film className="size-3.5" />
          video
        </a>
      ) : null}
    </div>
  );
}

function CompareMeta({
  session,
  stepCount,
}: {
  readonly session: SessionRecord;
  readonly stepCount: number;
}) {
  const usage = session.usage ?? null;
  const usageText =
    usage === null
      ? ""
      : ` · ${formatTokens(usage.totalTokens)} tokens · ${formatCost(
          usage.costUsd,
          usage.estimated,
        )}`;
  return (
    <span className="ml-auto text-[11px] text-muted-foreground">
      {formatDuration(session.durationMs)} · {stepCount} steps{usageText}
    </span>
  );
}

function CompareClaimBadges({
  claims,
}: {
  readonly claims: NonNullable<SessionRecord["referee"]>["claims"];
}) {
  if (claims.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {claims.map((claim) => (
        <Badge
          key={`${claim.claimId}-${claim.outcome}`}
          variant={
            claim.outcome === "passed"
              ? "outline"
              : claim.outcome === "failed"
                ? "destructive"
                : "secondary"
          }
        >
          {claim.claimId}: {claim.outcome}
        </Badge>
      ))}
    </div>
  );
}

function CompareFindingBadges({
  findings,
  total,
}: {
  readonly findings: SessionRecord["findings"];
  readonly total: number;
}) {
  if (findings.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {findings.map((finding, index) => (
        <Badge key={`${finding.title}-${index}`} variant="destructive">
          {truncate(finding.title, 36)}
        </Badge>
      ))}
      {total > findings.length ? (
        <Badge variant="outline">+{total - findings.length}</Badge>
      ) : null}
    </div>
  );
}

function CompareCardBody({
  detail,
  onOpen,
}: {
  readonly detail: SessionDetail;
  readonly onOpen: (id: string) => void;
}) {
  const session = detail.session;
  const shot = lastScreenshot(detail.events);
  const video = artifactUrl(session.id, session.artifacts.video);
  const stepCount = Math.max(session.stepCount, stepCountOf(detail.events));
  const findings = session.findings.slice(0, 3);
  const claims = session.referee?.claims ?? [];
  return (
    <Card className="min-w-0 gap-3 overflow-hidden">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {session.arm ? <ArmBadge arm={session.arm} /> : null}
          <Badge variant="outline">{session.direction ?? "Run"}</Badge>
          <Badge className={statusBadgeClass(session.status)} variant="outline">
            {session.status === "running" ? <Loader2 className="animate-spin" /> : null}
            {session.status}
          </Badge>
          {session.verdict !== "unknown" ? (
            <Badge className={verdictBadgeClass(session.verdict)} variant="outline">
              {verdictLabel(session.verdict)}
            </Badge>
          ) : null}
          <CompareMeta session={session} stepCount={stepCount} />
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <button
          className={
            "block w-full rounded-lg text-left " +
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          }
          onClick={() => onOpen(session.id)}
          type="button"
        >
          <EvidenceImage
            alt={`Last screenshot for ${session.direction ?? session.id}`}
            relativePath={shot}
            running={!isTerminal(session.status)}
            sessionId={session.id}
          />
        </button>
        <p className="line-clamp-4 text-sm text-muted-foreground">
          {session.summary ?? session.error ?? "No result yet."}
        </p>
        <CompareClaimBadges claims={claims} />
        <CompareFindingBadges findings={findings} total={session.findings.length} />
        <CompareCardFooter onOpen={onOpen} session={session} video={video} />
      </CardContent>
    </Card>
  );
}

function CompareCard({
  sessionId,
  onOpen,
}: {
  readonly sessionId: string;
  readonly onOpen: (id: string) => void;
}) {
  const { detail, error } = useCompareDetail(sessionId);
  if (error !== null) {
    return (
      <Card>
        <CardContent className="flex items-center gap-2 p-5 text-sm text-destructive">
          <CircleAlert className="size-4" />
          {error}
        </CardContent>
      </Card>
    );
  }
  if (detail === null) {
    return (
      <Card className="min-h-64">
        <CardContent className="grid h-64 place-items-center text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
        </CardContent>
      </Card>
    );
  }
  return <CompareCardBody detail={detail} onOpen={onOpen} />;
}

export function CompareGrid({
  sessionIds,
  onOpen,
}: {
  readonly sessionIds: readonly string[];
  readonly onOpen: (id: string) => void;
}) {
  if (sessionIds.length === 0) {
    return (
      <div className="grid h-48 place-items-center text-sm text-muted-foreground">
        No sessions to compare.
      </div>
    );
  }
  return (
    <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2">
      {sessionIds.map((id) => (
        <CompareCard key={id} onOpen={onOpen} sessionId={id} />
      ))}
    </div>
  );
}
