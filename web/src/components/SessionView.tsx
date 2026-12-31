import { CircleAlert, Loader2, Pause, Play, Square } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { apiPost, artifactUrl } from "@/api";
import { ArmBadge } from "@/components/arm-badge";
import { statusBadgeClass, verdictBadgeClass } from "@/components/result-badges";
import { ActivitySection, LiveWall, RecordingsCard } from "@/components/session/activity";
import { CharterBoard } from "@/components/session/charters";
import { Disclosure } from "@/components/session/disclosure";
import { ChecksCard, ResultCard } from "@/components/session/findings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle,
} from "@/components/ui/card";
import {
  formatCost, formatDate, formatDuration, formatTokens, statusLabel, verdictLabel,
} from "@/format";
import { cn } from "@/lib/utils";
import { isActive, isPaused, lanesFrom, stepsFrom } from "@/session";
import { useNotebook, useSessionDetail } from "@/session-feed";
import type { SessionEvent, SessionRecord, SourceContext } from "@/types";

function useElapsed(session: SessionRecord): number {
  const active = isActive(session);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return session.durationMs ?? Math.max(0, now - session.startedAt);
}

function Facts({
  session,
  stepCount,
}: {
  readonly session: SessionRecord;
  readonly stepCount: number;
}) {
  const elapsed = formatDuration(useElapsed(session));
  const usage = session.usage ?? null;
  const budget = session.timeBudgetMs === undefined ? "" : ` of ${formatDuration(
    session.timeBudgetMs,
  )}`;
  const facts = [
    formatDate(session.startedAt),
    isActive(session) ? `${elapsed}${budget}` : elapsed,
    `${stepCount} ${stepCount === 1 ? "step" : "steps"}`,
    usage === null ? null : `${formatTokens(usage.totalTokens)} tokens`,
    usage === null ? null : formatCost(usage.costUsd, usage.estimated),
    session.model,
  ].filter((fact) => fact !== null);
  const files = [
    { label: "Report", url: artifactUrl(session.id, session.artifacts.report) },
    { label: "Telemetry", url: artifactUrl(session.id, session.artifacts.telemetry) },
  ].filter((file) => file.url !== null);
  return (
    <CardContent className="space-y-1 text-sm text-muted-foreground">
      <p className="break-all font-mono text-xs">{session.targetUrl}</p>
      <p className="tabular-nums">{facts.join(" · ")}</p>
      {files.length > 0 ? (
        <p className="flex gap-3">
          {files.map((file) => (
            <a
              className="underline underline-offset-4 hover:text-foreground"
              href={file.url ?? undefined}
              key={file.label}
            >
              {file.label}
            </a>
          ))}
        </p>
      ) : null}
    </CardContent>
  );
}

function SessionControls({
  session,
  events,
}: {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const paused = isPaused(events);
  const send = async (action: "pause" | "resume" | "stop"): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await apiPost(`/api/sessions/${encodeURIComponent(session.id)}/${action}`, {});
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  if (!isActive(session)) {
    return null;
  }
  return (
    <CardAction className="row-span-1 flex flex-wrap items-center justify-end gap-2">
      <Button
        disabled={busy || session.status === "queued"}
        onClick={() => void send(paused ? "resume" : "pause")}
        size="sm"
        variant="outline"
      >
        {paused ? <Play /> : <Pause />}
        {paused ? "Resume" : "Pause"}
      </Button>
      <Button disabled={busy} onClick={() => void send("stop")} size="sm" variant="outline">
        <Square />
        Stop
      </Button>
      {error !== null ? <p className="w-full text-xs text-destructive">{error}</p> : null}
    </CardAction>
  );
}

function SessionHeader({
  session,
  events,
  stepCount,
}: {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
  readonly stepCount: number;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <Badge className={statusBadgeClass(session.status)} variant="outline">
            {session.status === "running" ? <Loader2 className="animate-spin" /> : null}
            {isPaused(events) && isActive(session) ? "Paused" : statusLabel(session.status)}
          </Badge>
          {session.verdict !== "unknown" ? (
            <Badge className={verdictBadgeClass(session.verdict)} variant="outline">
              {verdictLabel(session.verdict)}
            </Badge>
          ) : null}
          {session.arm ? <ArmBadge arm={session.arm} /> : null}
        </CardTitle>
        <CardDescription
          className="col-span-full line-clamp-3 text-foreground"
          title={session.instruction}
        >
          {session.label ?? session.instruction}
        </CardDescription>
        <SessionControls events={events} session={session} />
      </CardHeader>
      <Facts session={session} stepCount={stepCount} />
    </Card>
  );
}

function SourceCard({ source }: { readonly source: SourceContext }) {
  const count = source.changedFiles.length;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Source</CardTitle>
        <CardDescription>
          {source.branch} at {source.revision.slice(0, 12)}, compared with{" "}
          {source.baseBranch ?? "no base branch"}. {count} changed {count === 1 ? "file" : "files"}.
        </CardDescription>
      </CardHeader>
      {source.diff.length > 0 ? (
        <CardContent>
          <Disclosure summary={<span>{source.truncated ? "Diff (cut short)" : "Diff"}</span>}>
            <pre className="max-h-96 overflow-auto font-mono text-xs text-muted-foreground">
              {source.diffStat}
              {"\n\n"}
              {source.diff}
            </pre>
          </Disclosure>
        </CardContent>
      ) : null}
    </Card>
  );
}

function Fallback({ error }: { readonly error: string | null }) {
  const Icon = error === null ? Loader2 : CircleAlert;
  return (
    <Card>
      <CardContent
        className={cn(
          "flex items-center gap-2 text-sm",
          error === null ? "text-muted-foreground" : "text-destructive",
        )}
      >
        <Icon className={cn("size-4", error === null ? "animate-spin" : "")} />
        {error ?? "Loading session"}
      </CardContent>
    </Card>
  );
}

export function SessionView({ sessionId }: { readonly sessionId: string }) {
  const { detail, error } = useSessionDetail(sessionId);
  const events = detail?.events ?? [];
  const active = detail !== null && isActive(detail.session);
  const notebook = useNotebook(sessionId, events);
  const [job, setJob] = useState<string | null>(null);
  const steps = useMemo(() => stepsFrom(events), [events]);
  const lanes = useMemo(() => lanesFrom(events, steps, active), [events, steps, active]);
  useEffect(() => setJob(null), [sessionId]);
  if (detail === null) {
    return <Fallback error={error} />;
  }
  const { session } = detail;
  const showJob = (id: string): void => {
    setJob(id);
    document.getElementById("activity")?.scrollIntoView({ block: "start" });
  };
  return (
    <div className="space-y-4">
      {error !== null ? <Fallback error={error} /> : null}
      <SessionHeader
        events={events}
        session={session}
        stepCount={Math.max(session.stepCount, steps.length)}
      />
      <LiveWall lanes={lanes} onSelectJob={showJob} sessionId={session.id} />
      <ResultCard session={session} />
      <ChecksCard session={session} />
      <CharterBoard active={active} notebook={notebook} onSelectJob={showJob} />
      <ActivitySection
        active={active}
        events={events}
        job={job}
        lanes={lanes}
        onSelectJob={setJob}
        session={session}
        steps={steps}
      />
      <RecordingsCard session={session} />
      {session.source ? <SourceCard source={session.source} /> : null}
    </div>
  );
}
