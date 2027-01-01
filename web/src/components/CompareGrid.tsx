import { CircleAlert, Loader2 } from "lucide-react";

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
  statusLabel,
  truncate,
  verdictLabel,
} from "@/format";
import { isActive, stepsFrom } from "@/session";
import { useSessionDetail } from "@/session-feed";
import type { SessionDetail, SessionRecord } from "@/types";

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
  const steps = stepsFrom(detail.events);
  const shot = steps.findLast((step) => step.screenshot !== null)?.screenshot ?? null;
  const stepCount = Math.max(session.stepCount, steps.length);
  const findings = session.findings.slice(0, 3);
  return (
    <Card className="min-w-0 gap-3 overflow-hidden">
      <CardHeader className="gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {session.arm ? <ArmBadge arm={session.arm} /> : null}
          <Badge className={statusBadgeClass(session.status)} variant="outline">
            {session.status === "running" ? <Loader2 className="animate-spin" /> : null}
            {statusLabel(session.status)}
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
            alt={`Last screenshot for ${session.arm ?? session.id}`}
            relativePath={shot}
            running={isActive(session)}
            sessionId={session.id}
          />
        </button>
        <p className="line-clamp-4 text-sm text-muted-foreground">
          {session.summary ?? session.error ?? "No result yet."}
        </p>
        <CompareFindingBadges findings={findings} total={session.findings.length} />
        <Button onClick={() => onOpen(session.id)} size="sm" variant="outline">
          Open session
        </Button>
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
  const { detail, error } = useSessionDetail(sessionId);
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
