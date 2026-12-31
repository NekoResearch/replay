import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { artifactUrl } from "@/api";
import { EvidenceImage } from "@/components/evidence-image";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle,
} from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatClock, formatDuration } from "@/format";
import { cn } from "@/lib/utils";
import { lanesFrom, logsFrom, textOf, type JobLane, type LogLine, type Step } from "@/session";
import type { SessionEvent, SessionRecord, SessionRecording } from "@/types";

const ALL_JOBS = "all";
const PANEL_CLASS = "h-[560px] pr-3";

function laneName(lane: Pick<JobLane, "id" | "role">): string {
  return lane.role.length === 0 || lane.role === lane.id ? lane.id : `${lane.id} ${lane.role}`;
}

export function LiveWall({
  lanes,
  sessionId,
  onSelectJob,
}: {
  readonly lanes: readonly JobLane[];
  readonly sessionId: string;
  readonly onSelectJob: (job: string) => void;
}) {
  const running = lanes.filter((lane) => lane.running && lane.role !== "planner");
  if (running.length === 0) {
    return null;
  }
  return (
    <section aria-label="Live browsers" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      {running.map((lane) => {
        const latest = lane.steps.at(-1) ?? null;
        const shot = lane.steps.findLast((step) => step.screenshot !== null)?.screenshot ?? null;
        return (
          <button
            className={
              "min-w-0 rounded-lg text-left focus-visible:outline-none " +
              "focus-visible:ring-2 focus-visible:ring-ring"
            }
            key={lane.id}
            onClick={() => onSelectJob(lane.id)}
            type="button"
          >
            <EvidenceImage
              alt={`Latest screen of ${laneName(lane)}`}
              relativePath={shot}
              running
              sessionId={sessionId}
            />
            <span className="mt-1.5 block text-sm font-medium text-foreground">
              {laneName(lane)}
            </span>
            <span className="block truncate text-xs text-muted-foreground">
              {latest?.summary ?? "Opening the app"}
            </span>
          </button>
        );
      })}
    </section>
  );
}

function StepViewer({
  step,
  previous,
  next,
  position,
  sessionId,
  active,
  onSelect,
}: {
  readonly step: Step | null;
  readonly previous: Step | null;
  readonly next: Step | null;
  readonly position: string;
  readonly sessionId: string;
  readonly active: boolean;
  readonly onSelect: (seq: number) => void;
}) {
  const args = Object.entries(step?.args ?? {});
  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle className="text-base">{step?.summary || "No steps yet"}</CardTitle>
        <CardDescription className="break-all">{step?.url ?? ""}</CardDescription>
        <CardAction className="flex items-center gap-1">
          <Button
            aria-label="Previous step"
            disabled={previous === null}
            onClick={() => previous !== null && onSelect(previous.seq)}
            size="icon-sm"
            variant="ghost"
          >
            <ChevronLeft />
          </Button>
          <span className="min-w-14 text-center text-xs tabular-nums text-muted-foreground">
            {position}
          </span>
          <Button
            aria-label="Next step"
            disabled={next === null}
            onClick={() => next !== null && onSelect(next.seq)}
            size="icon-sm"
            variant="ghost"
          >
            <ChevronRight />
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <EvidenceImage
          alt={step === null ? "Page screenshot" : `Screen after: ${step.summary}`}
          relativePath={step?.screenshot ?? null}
          running={active}
          sessionId={sessionId}
        />
        {step?.error ? (
          <p className="whitespace-pre-wrap break-words text-destructive">{step.error}</p>
        ) : null}
        {args.length > 0 ? (
          <pre className="overflow-x-auto text-xs text-muted-foreground">
            {args.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n")}
          </pre>
        ) : null}
      </CardContent>
    </Card>
  );
}

function TimelinePanel({
  events,
  steps,
  job,
  selectedSeq,
  onSelect,
}: {
  readonly events: readonly SessionEvent[];
  readonly steps: readonly Step[];
  readonly job: string;
  readonly selectedSeq: number | null;
  readonly onSelect: (seq: number) => void;
}) {
  const bySeq = new Map(steps.map((step) => [step.seq, step]));
  return (
    <ScrollArea className={PANEL_CLASS}>
      <ol className="space-y-1">
        {events.map((event) => {
          if (event.type === "assistant") {
            const text = textOf(event.data, "text");
            if (job !== ALL_JOBS && textOf(event.data, "job") !== job) return null;
            return text.trim().length === 0 ? null : (
              <li
                className="line-clamp-4 whitespace-pre-wrap px-2 py-1 text-xs text-muted-foreground"
                key={event.seq}
              >
                {text}
              </li>
            );
          }
          const step = event.type === "step"
            ? bySeq.get(Number(event.data["seq"] ?? event.seq))
            : undefined;
          if (step === undefined) return null;
          return (
            <li key={event.seq}>
              <button
                aria-current={step.seq === selectedSeq}
                className={cn(
                  "flex w-full items-baseline gap-2 rounded-md px-2 py-1.5 text-left text-sm",
                  "hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2",
                  "focus-visible:ring-ring",
                  step.seq === selectedSeq ? "bg-accent" : "",
                )}
                onClick={() => onSelect(step.seq)}
                type="button"
              >
                {job === ALL_JOBS ? (
                  <span className="w-12 shrink-0 text-xs text-muted-foreground">{step.job}</span>
                ) : null}
                <span
                  className={cn("min-w-0 flex-1 truncate", step.ok ? "" : "text-destructive")}
                >
                  {step.summary || step.action}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {formatDuration(step.durationMs)}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </ScrollArea>
  );
}

function percent(ts: number, start: number, span: number): number {
  return Math.max(0, Math.min(100, ((ts - start) / span) * 100));
}

function LanesPanel({
  lanes,
  session,
  endTs,
  onSelect,
}: {
  readonly lanes: readonly JobLane[];
  readonly session: SessionRecord;
  readonly endTs: number;
  readonly onSelect: (seq: number) => void;
}) {
  const start = session.startedAt;
  const span = Math.max(1, endTs - start);
  return (
    <ScrollArea className={PANEL_CLASS}>
      <div className="mb-2 flex justify-between text-xs tabular-nums text-muted-foreground">
        <span>0s</span>
        <span>{formatDuration(span)}</span>
      </div>
      <ul className="space-y-2">
        {lanes.map((lane) => {
          const left = percent(lane.startedAt, start, span);
          const right = percent(lane.endedAt ?? endTs, start, span);
          return (
            <li key={lane.id}>
              <span className="text-xs text-muted-foreground">{laneName(lane)}</span>
              <div className="relative h-4 rounded bg-muted/40">
                <span
                  className="absolute inset-y-0 rounded bg-muted"
                  style={{ left: `${left}%`, width: `${Math.max(0.5, right - left)}%` }}
                />
                {lane.steps.map((step) => (
                  <button
                    aria-label={step.summary}
                    className={cn(
                      "absolute inset-y-0.5 w-1 rounded-sm hover:ring-2 hover:ring-ring",
                      step.ok ? "bg-foreground/50" : "bg-destructive",
                    )}
                    key={step.seq}
                    onClick={() => onSelect(step.seq)}
                    style={{ left: `${Math.min(99, percent(step.ts, start, span))}%` }}
                    title={step.summary}
                    type="button"
                  />
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    </ScrollArea>
  );
}

function LogsPanel({ logs }: { readonly logs: readonly LogLine[] }) {
  if (logs.length === 0) {
    return <p className="py-8 text-center text-sm text-muted-foreground">Nothing was logged.</p>;
  }
  return (
    <ScrollArea className={PANEL_CLASS}>
      <ul className="space-y-1.5 font-mono text-xs">
        {logs.map((line) => (
          <li className="break-words text-muted-foreground" key={line.seq}>
            <span className="tabular-nums">{formatClock(line.ts)}</span>{" "}
            <Badge variant={line.channel === "pageerror" ? "destructive" : "outline"}>
              {line.channel}
            </Badge>{" "}
            {line.text}
          </li>
        ))}
      </ul>
    </ScrollArea>
  );
}

export function RecordingsCard({ session }: { readonly session: SessionRecord }) {
  const recordings = session.artifacts.recordings
    .filter((item) => item.video !== null || item.trace !== null);
  const [selected, setSelected] = useState<SessionRecording | null>(null);
  const shown = selected ?? recordings.find((item) => item.video !== null) ?? null;
  if (recordings.length === 0) {
    return null;
  }
  const video = artifactUrl(session.id, shown?.video ?? null);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Recordings</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {recordings.map((item) => (
            <Button
              aria-pressed={item === shown}
              key={item.video ?? item.trace}
              onClick={() => setSelected(item)}
              size="xs"
              variant={item === shown ? "secondary" : "outline"}
            >
              {laneName({ id: item.job, role: item.role })}
            </Button>
          ))}
        </div>
        {video !== null ? (
          <video
            className="w-full rounded-lg border border-border bg-black"
            controls
            key={video}
            preload="metadata"
            src={video}
          />
        ) : null}
        {shown?.trace ? (
          <a
            className="text-sm underline underline-offset-4"
            href={artifactUrl(session.id, shown.trace) ?? undefined}
          >
            Download Playwright trace
          </a>
        ) : null}
      </CardContent>
    </Card>
  );
}

function JobSelect({
  job,
  lanes,
  onSelectJob,
}: {
  readonly job: string | null;
  readonly lanes: ReturnType<typeof lanesFrom>;
  readonly onSelectJob: (job: string | null) => void;
}) {
  return (
    <select
      aria-label="Show activity of"
      className="h-8 w-full rounded-lg border border-input bg-background px-2 text-sm"
      onChange={(event) =>
        onSelectJob(event.target.value === ALL_JOBS ? null : event.target.value)}
      value={job ?? ALL_JOBS}
    >
      <option value={ALL_JOBS}>All jobs</option>
      {lanes.map((lane) => (
        <option key={lane.id} value={lane.id}>{laneName(lane)}</option>
      ))}
    </select>
  );
}

interface ActivitySectionProps {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
  readonly steps: readonly Step[];
  readonly lanes: ReturnType<typeof lanesFrom>;
  readonly job: string | null;
  readonly active: boolean;
  readonly onSelectJob: (job: string | null) => void;
}

export function ActivitySection({
  session,
  events,
  steps,
  lanes,
  job,
  active,
  onSelectJob,
}: ActivitySectionProps) {
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  useEffect(() => setSelectedSeq(null), [job, session.id]);
  const visible = job === null ? steps : steps.filter((step) => step.job === job);
  const logs = useMemo(
    () => logsFrom(events).filter((line) => job === null || line.job === job),
    [events, job],
  );
  const found = visible.findIndex((step) => step.seq === selectedSeq);
  const index = found >= 0 ? found : visible.length - 1;
  const step = visible[index] ?? null;
  const endTs = session.finishedAt ?? events.at(-1)?.ts ?? session.startedAt;
  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]" id="activity">
      <StepViewer
        active={active}
        next={visible[index + 1] ?? null}
        onSelect={setSelectedSeq}
        position={`${index + 1} / ${visible.length}`}
        previous={visible[index - 1] ?? null}
        sessionId={session.id}
        step={step}
      />
      <Card className="min-w-0">
        <CardContent className="space-y-3">
          <JobSelect job={job} lanes={lanes} onSelectJob={onSelectJob} />
          <Tabs defaultValue="steps">
            <TabsList className="w-full">
              <TabsTrigger value="steps">Steps</TabsTrigger>
              <TabsTrigger value="lanes">Timing</TabsTrigger>
              <TabsTrigger value="logs">Logs ({logs.length})</TabsTrigger>
            </TabsList>
            <TabsContent className="mt-3" value="steps">
              <TimelinePanel
                events={events}
                job={job ?? ALL_JOBS}
                onSelect={setSelectedSeq}
                selectedSeq={step?.seq ?? null}
                steps={visible}
              />
            </TabsContent>
            <TabsContent className="mt-3" value="lanes">
              <LanesPanel
                endTs={endTs}
                lanes={lanes.filter((lane) => job === null || lane.id === job)}
                onSelect={setSelectedSeq}
                session={session}
              />
            </TabsContent>
            <TabsContent className="mt-3" value="logs">
              <LogsPanel logs={logs} />
            </TabsContent>
          </Tabs>
        </CardContent>
      </Card>
    </div>
  );
}
