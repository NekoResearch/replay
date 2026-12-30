import {
  Activity,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleDollarSign,
  Coins,
  Download,
  FileJson,
  Film,
  GitBranch,
  Globe,
  Loader2,
  Pause,
  Play,
  Square,
  Terminal,
  XCircle,
} from "lucide-react";
import type * as React from "react";
import { useEffect, useMemo, useState } from "react";

import { apiPost, artifactUrl, fetchSessionDetail } from "@/api";
import { ArmBadge } from "@/components/arm-badge";
import { SessionDirectionCard } from "@/components/SessionDirectionCard";
import { getCached, setCached } from "@/cache";
import { EvidenceImage } from "@/components/evidence-image";
import { ProviderIcon } from "@/components/ProviderIcon";
import { statusBadgeClass, verdictBadgeClass } from "@/components/result-badges";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  formatClock,
  formatCost,
  formatDate,
  formatDuration,
  formatTokens,
  sessionUsage,
  truncate,
  verdictLabel,
} from "@/format";
import { cn } from "@/lib/utils";
import type {
  BrowserSnapshot,
  Finding,
  RefereeReport,
  SessionArtifacts,
  SessionDetail,
  SessionEvent,
  SessionRecord,
  SourceContext,
} from "@/types";

type RefereeClaim = RefereeReport["claims"][number];
type RefereeCandidate = RefereeReport["candidates"][number];

interface StepData {
  readonly seq: number;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly ok: boolean;
  readonly summary: string;
  readonly error: string | null;
  readonly durationMs: number | null;
  readonly screenshot: string | null;
  readonly snapshot: BrowserSnapshot | null;
  readonly textPreview: string | null;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringOf(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function parseStep(event: SessionEvent): StepData {
  const data = recordOf(event.data);
  const snapshotRaw = data["snapshot"];
  const snapshot =
    typeof snapshotRaw === "object" && snapshotRaw !== null
      ? (snapshotRaw as BrowserSnapshot)
      : null;
  return {
    seq: typeof data["seq"] === "number" ? data["seq"] : 0,
    tool: stringOf(data, "tool"),
    args: recordOf(data["args"]),
    ok: data["ok"] === true,
    summary: stringOf(data, "summary"),
    error: stringOf(data, "error") || null,
    durationMs: typeof data["durationMs"] === "number" ? data["durationMs"] : null,
    screenshot: typeof data["screenshot"] === "string" ? data["screenshot"] : null,
    snapshot,
    textPreview: typeof data["textPreview"] === "string" ? data["textPreview"] : null,
  };
}

function statusBadge(status: SessionRecord["status"]) {
  const running = status === "running";
  return (
    <Badge className={cn("gap-1", statusBadgeClass(status))} variant="outline">
      {running ? <Loader2 className="animate-spin" /> : null}
      {status.charAt(0).toUpperCase() + status.slice(1)}
    </Badge>
  );
}

function verdictBadge(verdict: SessionRecord["verdict"]) {
  return (
    <Badge className={verdictBadgeClass(verdict)} variant="outline">
      {verdictLabel(verdict)}
    </Badge>
  );
}

function severityBadge(severity: Finding["severity"]) {
  const variant =
    severity === "blocker" || severity === "major"
      ? "destructive"
      : severity === "minor"
        ? "secondary"
        : "outline";
  return <Badge variant={variant}>{severity}</Badge>;
}

function formatFindingText(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return "(not provided)";
  }
  if (trimmed.includes("\n")) {
    return trimmed;
  }
  const markers = trimmed.match(/\d+\.\s/g);
  if (markers !== null && markers.length >= 2) {
    return trimmed.replace(/\s+(?=\d+\.\s)/g, "\n").trim();
  }
  return trimmed;
}

function DetailDisclosure({ title, text }: { readonly title: string; readonly text: string }) {
  return (
    <details className="group/detail rounded-md border border-border bg-background/60">
      <summary
        className={
          "flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-2 text-xs " +
          "font-medium text-foreground [&::-webkit-details-marker]:hidden"
        }
      >
        <ChevronRight
          aria-hidden="true"
          className={
            "size-3.5 text-muted-foreground transition-transform " +
            "group-open/detail:rotate-90"
          }
        />
        {title}
      </summary>
      <pre
        className={
          "whitespace-pre-wrap break-words border-t border-border px-2.5 py-2 " +
          "font-sans text-xs leading-relaxed text-muted-foreground"
        }
      >
        {formatFindingText(text)}
      </pre>
    </details>
  );
}

function ReproductionNote({ finding }: { readonly finding: Finding }) {
  const reproduction = finding.reproduction ?? null;
  if (reproduction === null) {
    return null;
  }
  return (
    <div className="rounded-md border border-border bg-background/60 px-2.5 py-2 text-xs">
      <div className="font-medium text-foreground">
        Reproduction: {reproduction.reproduced}/{reproduction.attempts} fresh attempts ·{" "}
        {reproduction.deterministic ? "deterministic" : "flaky"}
      </div>
      <div className="mt-1 text-muted-foreground">{reproduction.reason}</div>
    </div>
  );
}

function EvidenceLinks({
  finding,
  sessionId,
}: {
  readonly finding: Finding;
  readonly sessionId: string;
}) {
  const evidence = finding.evidence ?? [];
  if (evidence.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">Evidence:</span>
      {evidence.map((item) => {
        const href = artifactUrl(sessionId, item.path);
        return href !== null ? (
          <a
            className="underline decoration-border underline-offset-4 hover:text-foreground"
            href={href}
            key={item.path}
            title={`sha256 ${item.sha256} · ${item.bytes} bytes`}
          >
            {item.path}
          </a>
        ) : (
          <span key={item.path}>{item.path}</span>
        );
      })}
    </div>
  );
}

function FindingCard({
  finding,
  index,
  sessionId,
}: {
  readonly finding: Finding;
  readonly index: number;
  readonly sessionId: string;
}) {
  const reproduction = finding.reproduction ?? null;
  return (
    <details className="group/finding rounded-lg border border-border bg-muted/20">
      <summary
        className={
          "flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 " +
          "[&::-webkit-details-marker]:hidden"
        }
      >
        <ChevronRight
          aria-hidden="true"
          className={
            "size-3.5 shrink-0 text-muted-foreground transition-transform " +
            "group-open/finding:rotate-90"
          }
        />
        {severityBadge(finding.severity)}
        {reproduction !== null ? (
          <Badge variant={reproduction.outcome === "confirmed" ? "outline" : "secondary"}>
            {reproduction.outcome}
          </Badge>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {finding.title}
        </span>
        <span className="text-[11px] text-muted-foreground">#{index + 1}</span>
      </summary>
      <div className="grid gap-2 border-t border-border px-3 py-3">
        <DetailDisclosure text={finding.steps} title="Steps" />
        <DetailDisclosure text={finding.expected} title="Expected" />
        <DetailDisclosure text={finding.actual} title="Actual" />
        <ReproductionNote finding={finding} />
        <EvidenceLinks finding={finding} sessionId={sessionId} />
      </div>
    </details>
  );
}

function FindingsList({
  findings,
  sessionId,
  title = "Findings",
}: {
  readonly findings: readonly Finding[];
  readonly sessionId: string;
  readonly title?: string;
}) {
  if (findings.length === 0) {
    return null;
  }
  return (
    <div className="mt-4 space-y-2.5">
      <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {title} ({findings.length})
      </div>
      {findings.map((finding, index) => (
        <FindingCard
          finding={finding}
          index={index}
          key={`${finding.id ?? finding.title}-${index}`}
          sessionId={sessionId}
        />
      ))}
    </div>
  );
}

function RefereeClaimRows({ claims }: { readonly claims: readonly RefereeClaim[] }) {
  if (claims.length === 0) {
    return null;
  }
  return (
    <div className="space-y-1.5">
      <div className="font-medium uppercase tracking-wide text-muted-foreground">
        Claim coverage
      </div>
      {claims.map((claim) => (
        <div
          className={
            "flex flex-wrap items-center gap-2 rounded-md border border-border " +
            "px-2.5 py-2"
          }
          key={claim.claimId}
        >
          <Badge
            variant={
              claim.outcome === "passed"
                ? "outline"
                : claim.outcome === "failed"
                  ? "destructive"
                  : "secondary"
            }
          >
            {claim.outcome}
          </Badge>
          <span className="font-mono text-foreground">{claim.claimId}</span>
          <Badge variant="secondary">{claim.required ? "required" : "optional"}</Badge>
          <span className="text-muted-foreground">{claim.reason}</span>
        </div>
      ))}
    </div>
  );
}

function RefereeCandidateRows({
  candidates,
}: {
  readonly candidates: readonly RefereeCandidate[];
}) {
  if (candidates.length === 0) {
    return null;
  }
  return (
    <div className="space-y-1.5">
      <div className="font-medium uppercase tracking-wide text-muted-foreground">
        Candidate reproduction
      </div>
      {candidates.map((candidate) => (
        <div
          className={
            "flex flex-wrap items-center gap-2 rounded-md border border-border " +
            "px-2.5 py-2"
          }
          key={candidate.candidateId}
        >
          <Badge
            variant={
              candidate.outcome === "confirmed"
                ? "destructive"
                : candidate.outcome === "passed"
                  ? "outline"
                  : "secondary"
            }
          >
            {candidate.outcome}
          </Badge>
          <span className="font-medium text-foreground">{candidate.title}</span>
          <span className="text-muted-foreground">
            {candidate.reproduced}/{candidate.attempts} attempts ·{" "}
            {candidate.deterministic ? "deterministic" : "flaky"} · {candidate.reason}
          </span>
        </div>
      ))}
    </div>
  );
}

function RefereeStats({
  session,
  referee,
}: {
  readonly session: SessionRecord;
  readonly referee: RefereeReport;
}) {
  return (
    <div className="flex flex-wrap gap-3 text-muted-foreground">
      <span>Coverage met: {referee.coverageMet ? "yes" : "no"}</span>
      <span>Detector issues: {referee.detectorIssues}</span>
      <span>Unverified: {referee.unverifiedFindings}</span>
      <span>Deadline reached: {referee.deadlineReached === true ? "yes" : "no"}</span>
      <span>Budget exhausted: {referee.budgetExhausted ? "yes" : "no"}</span>
      {session.timeBudgetMs ? (
        <span>Time budget: {Math.round(session.timeBudgetMs / 1_000)}s</span>
      ) : null}
      <span>Runtime blocked: {referee.runtimeBlocked ? "yes" : "no"}</span>
      {session.artifacts.scenario ? (
        <a
          className="underline decoration-border underline-offset-4 hover:text-foreground"
          href={artifactUrl(session.id, session.artifacts.scenario) ?? undefined}
        >
          scenario.json
        </a>
      ) : null}
      {session.artifacts.timeline ? (
        <a
          className="underline decoration-border underline-offset-4 hover:text-foreground"
          href={artifactUrl(session.id, session.artifacts.timeline) ?? undefined}
        >
          timeline.json
        </a>
      ) : null}
      {session.artifacts.ledger ? (
        <a
          className="underline decoration-border underline-offset-4 hover:text-foreground"
          href={artifactUrl(session.id, session.artifacts.ledger) ?? undefined}
        >
          ledger.json
        </a>
      ) : null}
      {session.artifacts.missions ? (
        <a
          className="underline decoration-border underline-offset-4 hover:text-foreground"
          href={artifactUrl(session.id, session.artifacts.missions) ?? undefined}
        >
          missions.json
        </a>
      ) : null}
    </div>
  );
}

function RefereeCard({ session }: { readonly session: SessionRecord }) {
  const referee = session.referee;
  if (referee === undefined || referee === null) {
    return null;
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          Referee
          <Badge className={verdictBadgeClass(referee.verdict)} variant="outline">
            {verdictLabel(referee.verdict)}
          </Badge>
          <Badge variant="secondary">{referee.mode}</Badge>
        </CardTitle>
        <CardDescription>{referee.summary}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        <RefereeClaimRows claims={referee.claims} />
        <RefereeCandidateRows candidates={referee.candidates} />
        <RefereeStats referee={referee} session={session} />
      </CardContent>
    </Card>
  );
}

function ArtifactLink({
  href,
  icon,
  label,
}: {
  readonly href: string | null;
  readonly icon: React.ReactNode;
  readonly label: string;
}) {
  if (href === null) {
    return null;
  }
  return (
    <a
      className="inline-flex items-center gap-1 underline-offset-4 hover:underline"
      href={href}
    >
      {icon}
      {label}
    </a>
  );
}

function SessionStarted({
  session,
  stepCount,
}: {
  readonly session: SessionRecord;
  readonly stepCount: number;
}) {
  const running = session.status === "running" || session.status === "queued";
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [running]);
  const elapsed = session.durationMs ?? (running ? Math.max(0, now - session.startedAt) : null);
  return (
    <span className="text-xs font-normal text-muted-foreground">
      Started {formatDate(session.startedAt)} · {formatDuration(elapsed)} ·{" "}
      {stepCount} step{stepCount === 1 ? "" : "s"}
    </span>
  );
}

function SessionUsageMeta({ session }: { readonly session: SessionRecord }) {
  if (session.usage === undefined || session.usage === null) {
    return <span className="text-muted-foreground">Usage not recorded for this run</span>;
  }
  const usage = sessionUsage(session);
  return (
    <>
      <span
        className="inline-flex items-center gap-1.5"
        title={`${usage.inputTokens} input tokens, ${usage.outputTokens} output tokens`}
      >
        <Coins className="size-3.5" />
        {formatTokens(usage.inputTokens)} in · {formatTokens(usage.outputTokens)} out ·{" "}
        {formatTokens(usage.totalTokens)} tokens
      </span>
      <span className="inline-flex items-center gap-1.5">
        <CircleDollarSign className="size-3.5" />
        {formatCost(usage.costUsd, usage.estimated)}
        {usage.costUsd !== null && usage.estimated ? " est." : ""}
      </span>
    </>
  );
}

function SourceBadge({ source }: { readonly source: SourceContext }) {
  const base = source.baseBranch ?? "no base";
  return (
    <Badge
      className="max-w-[260px] gap-1 truncate"
      title={`${source.repoRoot} · ${source.revision} vs ${base}`}
      variant="outline"
    >
      <GitBranch className="size-3" />
      {source.branch}
    </Badge>
  );
}

function SessionDriverBadges({
  session,
  events,
}: {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
}) {
  const drivers = events
    .filter((event) => event.type === "driver")
    .map((event) => recordOf(event.data)["descriptor"])
    .filter((descriptor): descriptor is Record<string, unknown> => {
      return typeof descriptor === "object" && descriptor !== null && !Array.isArray(descriptor);
    })
    .map((descriptor) => stringOf(descriptor, "id"))
    .filter((id) => id.length > 0);
  const binding = session.targetBinding ?? null;
  return (
    <>
      {drivers.map((driver) => (
        <Badge className="font-mono" key={driver} variant="outline">
          {driver}
        </Badge>
      ))}
      {binding !== null ? (
        <Badge
          className="font-mono"
          title={`${binding.entryUrl} · image ${binding.imageId ?? "n/a"}`}
          variant="outline"
        >
          fresh · {binding.instance} · {binding.revision}
        </Badge>
      ) : null}
    </>
  );
}

function SessionExportLinks({ session }: { readonly session: SessionRecord }) {
  return (
    <>
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.playwrightExport ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="playwright export"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.pytestExport ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="pytest export"
      />
    </>
  );
}

function SessionMetaContent({
  session,
  events,
}: {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
}) {
  return (
    <CardContent
      className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground"
    >
      <span className="inline-flex items-center gap-1.5">
        <Globe className="size-3.5" />
        <span className="font-mono text-foreground">{session.targetUrl}</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <ProviderIcon className="size-3.5" providerId={session.model.split("/")[0] ?? ""} />
        {session.model}
      </span>
      <SessionDriverBadges events={events} session={session} />
      <SessionUsageMeta session={session} />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.trace)}
        icon={<Download className="size-3.5" />}
        label="trace.zip"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.video)}
        icon={<Film className="size-3.5" />}
        label="video.webm"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.scenario ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="scenario.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.plan ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="plan.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.report ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="report.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.states ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="states.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.coverage ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="coverage.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.discovery ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="discovery.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.directions ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="directions.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.model ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="model.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.invariants ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="invariants.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.crossLensLinks ?? null)}
        icon={<FileJson className="size-3.5" />}
        label="cross-lens-links.json"
      />
      <ArtifactLink
        href={artifactUrl(session.id, session.artifacts.telemetry)}
        icon={<FileJson className="size-3.5" />}
        label="telemetry.json"
      />
      <SessionExportLinks session={session} />
    </CardContent>
  );
}

function SessionActionButtons({
  running,
  paused,
  stopping,
  onTogglePause,
  onStop,
}: {
  readonly running: boolean;
  readonly paused: boolean;
  readonly stopping: boolean;
  readonly onTogglePause: () => void;
  readonly onStop: () => void;
}) {
  if (!running) {
    return null;
  }
  return (
    <CardAction className="flex items-center gap-2">
      <Button onClick={onTogglePause} size="sm" variant="outline">
        {paused ? <Play /> : <Pause />}
        {paused ? "Resume" : "Pause"}
      </Button>
      <Button disabled={stopping} onClick={onStop} size="sm" variant="outline">
        <Square />
        {stopping ? "Stopping" : "Stop"}
      </Button>
    </CardAction>
  );
}

const TAKEOVER_ACTIONS = [
  "snapshot",
  "click",
  "type",
  "press",
  "navigate",
  "scroll",
  "back",
  "reload",
] as const;

type TakeoverAction = (typeof TAKEOVER_ACTIONS)[number];

function TakeoverPanel({ sessionId }: { readonly sessionId: string }) {
  const [action, setAction] = useState<TakeoverAction>("snapshot");
  const [ref, setRef] = useState("");
  const [text, setText] = useState("");
  const [key, setKey] = useState("Enter");
  const [url, setUrl] = useState("/");
  const [direction, setDirection] = useState("down");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const buildArgs = (): Record<string, unknown> => {
    if (action === "click") {
      return { ref };
    }
    if (action === "type") {
      return { ref, text };
    }
    if (action === "press") {
      return { key };
    }
    if (action === "navigate") {
      return { url };
    }
    if (action === "scroll") {
      return { direction };
    }
    return {};
  };
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const response = await apiPost<{
        readonly ok?: boolean;
        readonly summary?: string;
        readonly error?: string | null;
      }>(`/api/sessions/${encodeURIComponent(sessionId)}/takeover`, {
        action,
        args: buildArgs(),
      });
      setResult(response.summary ?? (response.ok === true ? "Action complete" : "Action ran"));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };
  const needsRef = action === "click" || action === "type";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Human takeover</CardTitle>
        <CardDescription>
          The agent is paused before its next action. Execute one audited browser action.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => void submit(event)}>
          <div className="space-y-1">
            <Label htmlFor="takeover-action">Action</Label>
            <select
              className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm"
              id="takeover-action"
              onChange={(event) => setAction(event.target.value as TakeoverAction)}
              value={action}
            >
              {TAKEOVER_ACTIONS.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          {needsRef ? (
            <div className="space-y-1">
              <Label htmlFor="takeover-ref">Element ref</Label>
              <Input
                className="w-24"
                id="takeover-ref"
                onChange={(event) => setRef(event.target.value)}
                placeholder="e1"
                value={ref}
              />
            </div>
          ) : null}
          {action === "type" ? (
            <div className="space-y-1">
              <Label htmlFor="takeover-text">Text</Label>
              <Input
                className="w-48"
                id="takeover-text"
                onChange={(event) => setText(event.target.value)}
                value={text}
              />
            </div>
          ) : null}
          {action === "press" ? (
            <div className="space-y-1">
              <Label htmlFor="takeover-key">Key</Label>
              <Input
                className="w-28"
                id="takeover-key"
                onChange={(event) => setKey(event.target.value)}
                value={key}
              />
            </div>
          ) : null}
          {action === "navigate" ? (
            <div className="space-y-1">
              <Label htmlFor="takeover-url">Path or URL</Label>
              <Input
                className="w-64"
                id="takeover-url"
                onChange={(event) => setUrl(event.target.value)}
                value={url}
              />
            </div>
          ) : null}
          {action === "scroll" ? (
            <div className="space-y-1">
              <Label htmlFor="takeover-direction">Direction</Label>
              <select
                className="h-8 rounded-lg border border-input bg-transparent px-2.5 text-sm"
                id="takeover-direction"
                onChange={(event) => setDirection(event.target.value)}
                value={direction}
              >
                {["up", "down", "left", "right", "top", "bottom"].map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <Button disabled={busy} size="sm" type="submit">
            {busy ? <Loader2 className="animate-spin" /> : null}
            Run takeover action
          </Button>
        </form>
        {result !== null ? (
          <p className="mt-3 text-sm text-muted-foreground">{result}</p>
        ) : null}
        {error !== null ? (
          <p className="mt-3 text-sm text-destructive">{error}</p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function SessionHeader({
  session,
  events,
  paused,
  onTogglePause,
  stepCount,
  stopping,
  onStop,
}: {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
  readonly paused: boolean;
  readonly onTogglePause: () => void;
  readonly stepCount: number;
  readonly stopping: boolean;
  readonly onStop: () => void;
}) {
  const running = session.status === "running" || session.status === "queued";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          {statusBadge(session.status)}
          {session.verdict !== "unknown" ? verdictBadge(session.verdict) : null}
          {session.direction ? <Badge variant="secondary">{session.direction}</Badge> : null}
          {session.arm ? <ArmBadge arm={session.arm} /> : null}
          {session.source ? <SourceBadge source={session.source} /> : null}
          {session.verification ? (
            <Badge variant="secondary">{session.verification.kind}</Badge>
          ) : null}
          {paused ? <Badge variant="secondary">Paused</Badge> : null}
          <SessionStarted session={session} stepCount={stepCount} />
        </CardTitle>
        <CardDescription
          className="line-clamp-2 break-words text-sm text-foreground"
          title={session.instruction}
        >
          {session.label ?? session.instruction}
        </CardDescription>
        <SessionActionButtons
          onStop={onStop}
          onTogglePause={onTogglePause}
          paused={paused}
          running={running}
          stopping={stopping}
        />
      </CardHeader>
      <SessionMetaContent events={events} session={session} />
    </Card>
  );
}

function SummaryText({ text }: { readonly text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 280;
  return (
    <div className="space-y-1.5">
      <p
        className={cn(
          "whitespace-pre-wrap text-sm leading-relaxed text-foreground",
          !expanded && long ? "line-clamp-4" : "",
        )}
      >
        {text}
      </p>
      {long ? (
        <button
          className={
            "text-xs font-medium text-muted-foreground underline-offset-4 " +
            "hover:text-foreground hover:underline"
          }
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      ) : null}
    </div>
  );
}

function SummaryCard({ session }: { readonly session: SessionRecord }) {
  if (session.summary === null && session.error === null) {
    return null;
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          {session.error !== null ? (
            <CircleAlert className="size-4 text-destructive" />
          ) : (
            <CheckCircle2 className="size-4 text-foreground" />
          )}
          Result
        </CardTitle>
      </CardHeader>
      <CardContent className="text-sm">
        {session.summary !== null ? <SummaryText text={session.summary} /> : null}
        {session.error !== null ? (
          <p className="mt-2 whitespace-pre-wrap text-destructive">{session.error}</p>
        ) : null}
        <FindingsList findings={session.findings} sessionId={session.id} />
        <FindingsList
          findings={session.unverifiedFindings ?? []}
          sessionId={session.id}
          title="Unverified candidates"
        />
      </CardContent>
    </Card>
  );
}

function SourceCard({ source }: { readonly source: SourceContext }) {
  const count = source.changedFiles.length;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <GitBranch className="size-4" />
          Branch verification
        </CardTitle>
        <CardDescription>
          {source.branch} at {source.revision} vs {source.baseBranch ?? "no base branch"} ·{" "}
          {count} changed file{count === 1 ? "" : "s"}
          {source.truncated ? " · truncated" : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {count > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {source.changedFiles.map((file) => (
              <Badge className="font-mono" key={file} variant="outline">
                {file}
              </Badge>
            ))}
          </div>
        ) : (
          <p className="text-muted-foreground">No changed files against the base branch.</p>
        )}
        {source.diffStat.length > 0 ? (
          <pre
            className={
              "overflow-x-auto rounded-lg border border-border bg-muted/20 p-2.5 " +
              "font-mono text-[11px] leading-relaxed text-muted-foreground"
            }
          >
            {source.diffStat}
          </pre>
        ) : null}
        {source.diff.length > 0 ? (
          <details className="group/diff rounded-lg border border-border bg-muted/20">
            <summary className="cursor-pointer p-2.5 text-muted-foreground">
              Branch diff
            </summary>
            <pre
              className={
                "max-h-72 overflow-auto border-t border-border p-2.5 font-mono " +
                "text-[11px] leading-relaxed text-foreground"
              }
            >
              {source.diff}
            </pre>
          </details>
        ) : null}
        <p className="truncate font-mono text-[11px] text-muted-foreground">
          {source.repoRoot}
        </p>
      </CardContent>
    </Card>
  );
}

function SnapshotElements({
  elements,
}: {
  readonly elements: BrowserSnapshot["elements"];
}) {
  if (elements.length === 0) {
    return null;
  }
  return (
    <details className="group/elements rounded-md border border-border bg-background/60">
      <summary
        className={
          "flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-2 text-xs " +
          "font-medium text-foreground [&::-webkit-details-marker]:hidden"
        }
      >
        <ChevronRight
          aria-hidden="true"
          className={
            "size-3.5 text-muted-foreground transition-transform " +
            "group-open/elements:rotate-90"
          }
        />
        Interactive elements ({elements.length})
      </summary>
      <div className="flex flex-wrap gap-1.5 border-t border-border p-2.5">
        {elements.map((element) => (
          <span
            className={
              "rounded-md border border-border bg-muted/40 px-1.5 py-0.5 " +
              "font-mono text-[10px] text-muted-foreground"
            }
            key={element.ref}
            title={`${element.role} ${element.detail}`}
          >
            {element.ref} · {element.role} · {element.label || "(unlabeled)"}
          </span>
        ))}
      </div>
    </details>
  );
}

function SnapshotText({ snapshot }: { readonly snapshot: BrowserSnapshot | null }) {
  if (snapshot === null) {
    return null;
  }
  return (
    <details className="group/snapshot mt-3 rounded-lg border border-border bg-muted/20">
      <summary
        className={
          "flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs font-medium " +
          "text-foreground [&::-webkit-details-marker]:hidden"
        }
      >
        <ChevronRight
          aria-hidden="true"
          className={
            "size-3.5 text-muted-foreground transition-transform " +
            "group-open/snapshot:rotate-90"
          }
        />
        Page snapshot
        <span className="ml-auto font-normal text-muted-foreground">
          {snapshot.elements.length} interactive elements
        </span>
      </summary>
      <div className="space-y-3 border-t border-border p-3 text-xs">
        <div>
          <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            Page
          </div>
          <div className="mt-1 text-foreground">{snapshot.title || "(no title)"}</div>
        </div>
        <SnapshotElements elements={snapshot.elements} />
        <div>
          <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
            Visible text
          </div>
          <pre
            className={
              "mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap rounded-md border " +
              "border-border bg-background/70 p-2.5 font-mono text-[11px] leading-relaxed " +
              "text-muted-foreground"
            }
          >
            {snapshot.text || "(no text)"}
          </pre>
        </div>
      </div>
    </details>
  );
}

function StepPager({
  index,
  total,
  prevSeq,
  nextSeq,
  onSelectSeq,
}: {
  readonly index: number;
  readonly total: number;
  readonly prevSeq: number | null;
  readonly nextSeq: number | null;
  readonly onSelectSeq: (seq: number) => void;
}) {
  return (
    <CardAction className="flex items-center gap-1">
      <Button
        disabled={prevSeq === null}
        onClick={() => prevSeq !== null && onSelectSeq(prevSeq)}
        size="icon-sm"
        variant="ghost"
      >
        <ChevronLeft />
      </Button>
      <span className="min-w-12 text-center text-xs text-muted-foreground">
        {index + 1} / {total || 1}
      </span>
      <Button
        disabled={nextSeq === null}
        onClick={() => nextSeq !== null && onSelectSeq(nextSeq)}
        size="icon-sm"
        variant="ghost"
      >
        <ChevronRight />
      </Button>
    </CardAction>
  );
}

function StepFacts({ step }: { readonly step: StepData | null }) {
  if (step === null) {
    return null;
  }
  const args = JSON.stringify(step.args);
  return (
    <div className="mt-3 grid gap-2 text-xs text-muted-foreground">
      <div>
        <span className="font-medium text-foreground">Arguments:</span>{" "}
        <code className="break-all font-mono">{args}</code>
      </div>
      {step.durationMs !== null ? (
        <div>
          <span className="font-medium text-foreground">Duration:</span>{" "}
          {formatDuration(step.durationMs)}
        </div>
      ) : null}
    </div>
  );
}

function StateCard({
  session,
  step,
  initialScreenshot,
  selectedSeq,
  allSeqs,
  onSelectSeq,
}: {
  readonly session: SessionRecord;
  readonly step: StepData | null;
  readonly initialScreenshot: string | null;
  readonly selectedSeq: number;
  readonly allSeqs: readonly number[];
  readonly onSelectSeq: (seq: number) => void;
}) {
  const running = session.status === "running" || session.status === "queued";
  const index = allSeqs.indexOf(selectedSeq);
  const prevSeq = index > 0 ? (allSeqs[index - 1] ?? null) : null;
  const nextSeq = index >= 0 && index < allSeqs.length - 1 ? (allSeqs[index + 1] ?? null) : null;
  const description =
    step === null
      ? "First rendered state of the target before the agent acted."
      : truncate(step.summary + (step.error !== null ? ` · ${step.error}` : ""), 220);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          {step === null ? "Initial state" : `Step ${step.seq} · ${step.tool}`}
          {step === null ? null : step.ok ? (
            <CheckCircle2 className="size-4 text-emerald-400" />
          ) : (
            <XCircle className="size-4 text-destructive" />
          )}
        </CardTitle>
        <CardDescription>{description}</CardDescription>
        <StepPager
          index={index}
          nextSeq={nextSeq}
          onSelectSeq={onSelectSeq}
          prevSeq={prevSeq}
          total={allSeqs.length}
        />
      </CardHeader>
      <CardContent>
        <EvidenceImage
          alt={step === null ? "Initial page screenshot" : `Screenshot of step ${step.seq}`}
          relativePath={step?.screenshot ?? initialScreenshot}
          running={running}
          sessionId={session.id}
        />
        <StepFacts step={step} />
        <SnapshotText snapshot={step?.snapshot ?? null} />
      </CardContent>
    </Card>
  );
}

function logSummary(event: SessionEvent): string {
  const data = recordOf(event.data);
  const channel = stringOf(data, "channel");
  if (channel === "network") {
    const status = typeof data["status"] === "number" ? ` ${data["status"]}` : "";
    const eventName = stringOf(data, "event");
    return `${eventName}${status} ${stringOf(data, "method")} ${stringOf(data, "url")}`.trim();
  }
  if (channel === "blocked") {
    return `Blocked external request ${stringOf(data, "origin")}${stringOf(data, "path")}`;
  }
  if (channel === "pageerror") {
    return `Page error: ${stringOf(data, "message")}`;
  }
  if (channel === "fault") {
    const label = `Fault ${stringOf(data, "ruleId")}: ${stringOf(data, "action")}`;
    return `${label} ${stringOf(data, "path")}`;
  }
  const level = stringOf(data, "level");
  return `${level}: ${stringOf(data, "text")}`.trim();
}

function timelineButtonClass(selected: boolean): string {
  return cn(
    "w-full rounded-lg border p-2.5 text-left text-sm transition-colors",
    selected ? "border-foreground/30 bg-accent" : "border-border hover:bg-muted/40",
  );
}

function InitialTimelineButton({
  url,
  selected,
  onClick,
}: {
  readonly url: string;
  readonly selected: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button className={timelineButtonClass(selected)} onClick={onClick} type="button">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">Initial state</span>
        <Badge variant="outline">0</Badge>
      </div>
      <div className="mt-1 truncate text-xs text-muted-foreground">{url}</div>
    </button>
  );
}

function TimelineStepButton({
  step,
  selected,
  onClick,
}: {
  readonly step: StepData;
  readonly selected: boolean;
  readonly onClick: () => void;
}) {
  const detail = `${step.summary}${step.error !== null ? ` · ${step.error}` : ""}`;
  return (
    <button className={timelineButtonClass(selected)} onClick={onClick} type="button">
      <div className="flex items-center gap-2">
        <Badge variant={step.ok ? "outline" : "destructive"}>#{step.seq}</Badge>
        <span className="font-mono text-xs text-foreground">{step.tool}</span>
        <span className="ml-auto text-[11px] text-muted-foreground">
          {formatDuration(step.durationMs)}
        </span>
      </div>
      <div className="mt-1 truncate text-xs text-muted-foreground">{detail}</div>
    </button>
  );
}

function SourceEventRow({ event }: { readonly event: SessionEvent }) {
  const data = recordOf(event.data);
  const path = stringOf(data, "path") || "(source)";
  const detail = data["ok"] === true
    ? `lines ${String(data["startLine"])}-${String(data["endLine"])}${
        data["truncated"] === true ? " · truncated" : ""
      }`
    : stringOf(data, "error");
  return (
    <div
      className={
        "rounded-lg border border-dashed border-border p-2.5 text-xs " +
        "text-muted-foreground"
      }
    >
      <span className="font-medium text-foreground">Source read:</span>{" "}
      <span className="font-mono">{truncate(path, 90)}</span> · {detail}
    </div>
  );
}

function ShellTimelineRow({
  event,
  sessionId,
}: {
  readonly event: SessionEvent;
  readonly sessionId: string;
}) {
  const data = recordOf(event.data);
  const args = recordOf(data["args"]);
  const command = truncate(stringOf(args, "command"), 140);
  const service = stringOf(data, "service");
  const artifact = stringOf(data, "artifact");
  const href = artifact.length > 0 ? artifactUrl(sessionId, artifact) : null;
  return (
    <div className="rounded-lg border border-border p-2.5 text-xs">
      <div className="flex items-center gap-2">
        <Badge variant={data["ok"] === true ? "outline" : "destructive"}>
          {stringOf(data, "callId") || "shell"}
        </Badge>
        <span className="font-mono text-foreground">shell</span>
        {service.length > 0 ? <Badge variant="secondary">{service}</Badge> : null}
        <span className="ml-auto text-[11px] text-muted-foreground">
          exit {String(data["exitCode"] ?? "n/a")}
          {data["timedOut"] === true ? " · timed out" : ""}
        </span>
      </div>
      <div className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{command}</div>
      {data["error"] !== null && data["error"] !== undefined ? (
        <div className="mt-1 text-destructive">{stringOf(data, "error")}</div>
      ) : null}
      {href !== null ? (
        <a
          className={
            "mt-1 inline-block text-[11px] underline decoration-border " +
            "underline-offset-4 hover:text-foreground"
          }
          href={href}
        >
          {artifact}
        </a>
      ) : null}
    </div>
  );
}

function TimelinePanel({
  events,
  steps,
  sessionId,
  selectedSeq,
  onSelectSeq,
}: {
  readonly events: readonly SessionEvent[];
  readonly steps: readonly StepData[];
  readonly sessionId: string;
  readonly selectedSeq: number;
  readonly onSelectSeq: (seq: number) => void;
}) {
  const initial = events.find((event) => event.type === "initial_state");
  const initialUrl = initial ? stringOf(recordOf(initial.data), "url") : "page opened";
  return (
    <ScrollArea className="h-[640px] pr-3">
      <div className="space-y-2">
        <InitialTimelineButton
          onClick={() => onSelectSeq(0)}
          selected={selectedSeq === 0}
          url={initialUrl}
        />
        {events.map((event) => {
          if (event.type === "shell") {
            return (
              <ShellTimelineRow
                event={event}
                key={`shell-${event.seq}`}
                sessionId={sessionId}
              />
            );
          }
          if (event.type === "assistant") {
            return (
              <div
                className={
                  "rounded-lg border border-dashed border-border p-2.5 text-xs " +
                  "text-muted-foreground"
                }
                key={`assistant-${event.seq}`}
              >
                <span className="font-medium text-foreground">Agent:</span>{" "}
                {truncate(stringOf(recordOf(event.data), "text"), 300)}
              </div>
            );
          }
          if (event.type === "source") {
            return <SourceEventRow event={event} key={`source-${event.seq}`} />;
          }
          if (event.type !== "step") {
            return null;
          }
          const step = steps.find((item) => item.seq === Number(event.data["seq"]));
          if (step === undefined) {
            return null;
          }
          return (
            <TimelineStepButton
              key={`step-${event.seq}`}
              onClick={() => onSelectSeq(step.seq)}
              selected={selectedSeq === step.seq}
              step={step}
            />
          );
        })}
      </div>
    </ScrollArea>
  );
}

function LogsPanel({ events }: { readonly events: readonly SessionEvent[] }) {
  const logs = events.filter((event) => event.type === "log");
  if (logs.length === 0) {
    return (
      <div className="grid h-[640px] place-items-center text-sm text-muted-foreground">
        No console or network logs recorded.
      </div>
    );
  }
  return (
    <ScrollArea className="h-[640px] pr-3">
      <div className="space-y-1.5">
        {logs.map((event) => {
          const data = recordOf(event.data);
          const channel = stringOf(data, "channel");
          return (
            <div key={event.seq} className="rounded-lg border border-border p-2 text-xs">
              <div className="flex items-center gap-2">
                <Badge variant={channel === "pageerror" ? "destructive" : "outline"}>
                  {channel || "log"}
                </Badge>
                <span className="text-[11px] text-muted-foreground">
                  {formatClock(event.ts)}
                </span>
              </div>
              <div className="mt-1 break-words font-mono text-[11px] text-muted-foreground">
                {logSummary(event)}
              </div>
            </div>
          );
        })}
      </div>
    </ScrollArea>
  );
}

interface SessionData {
  readonly detail: SessionDetail | null;
  readonly error: string | null;
  readonly steps: readonly StepData[];
  readonly selectedSeq: number;
  readonly selectSeq: (seq: number) => void;
}

interface SessionFeedHandlers {
  readonly onDetail: (detail: SessionDetail) => void;
  readonly onError: (message: string) => void;
  readonly onEvent: (event: SessionEvent) => void;
}

function latestSeq(events: readonly SessionEvent[]): number {
  let seq = 0;
  for (const event of events) {
    seq = Math.max(seq, event.seq);
  }
  return seq;
}

function parseStreamEvent(raw: string): SessionEvent | null {
  try {
    const event = JSON.parse(raw) as SessionEvent;
    return typeof event.seq === "number" ? event : null;
  } catch {
    return null;
  }
}

function usageFromEvent(event: SessionEvent): SessionRecord["usage"] | null {
  if (event.type !== "usage") {
    return null;
  }
  const data = recordOf(event.data);
  const inputTokens = data["inputTokens"];
  const outputTokens = data["outputTokens"];
  const totalTokens = data["totalTokens"];
  const costUsd = data["costUsd"];
  const estimated = data["estimated"];
  const steps = data["steps"];
  if (
    typeof inputTokens !== "number" ||
    typeof outputTokens !== "number" ||
    typeof totalTokens !== "number" ||
    typeof steps !== "number" ||
    typeof estimated !== "boolean" ||
    (costUsd !== null && typeof costUsd !== "number")
  ) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd: costUsd === null ? null : (costUsd as number),
    estimated,
    steps,
  };
}

const ARTIFACT_KEYS: readonly (keyof SessionArtifacts)[] = [
  "video",
  "trace",
  "telemetry",
  "scenario",
  "plan",
  "report",
  "states",
  "coverage",
  "discovery",
  "directions",
  "model",
  "invariants",
  "crossLensLinks",
  "playwrightExport",
  "pytestExport",
];

function artifactsFromEvent(event: SessionEvent): Partial<SessionArtifacts> | null {
  if (event.type !== "artifacts") {
    return null;
  }
  const patch: Record<string, string | null> = {};
  let count = 0;
  for (const key of ARTIFACT_KEYS) {
    const value = event.data[key];
    if (typeof value === "string" || value === null) {
      patch[key] = value;
      count += 1;
    }
  }
  return count > 0 ? (patch as Partial<SessionArtifacts>) : null;
}

function applyStreamEvent(
  previous: SessionDetail | null,
  event: SessionEvent,
): SessionDetail | null {
  if (previous === null) {
    return previous;
  }
  const nextStatus =
    event.type === "session.status" ? String(event.data["status"] ?? "") : "";
  const usage = usageFromEvent(event);
  const artifacts = artifactsFromEvent(event);
  const session: SessionRecord = {
    ...previous.session,
    ...(nextStatus ? { status: nextStatus as SessionRecord["status"] } : {}),
    ...(usage !== null ? { usage } : {}),
    ...(artifacts !== null
      ? { artifacts: { ...previous.session.artifacts, ...artifacts } }
      : {}),
  };
  return { ...previous, session, events: [...previous.events, event] };
}

function startSessionFeed(
  sessionId: string,
  initialSeq: number,
  handlers: SessionFeedHandlers,
): () => void {
  let cancelled = false;
  let source: EventSource | null = null;
  let lastSeq = initialSeq;
  const refresh = async (): Promise<SessionDetail | null> => {
    try {
      const next = await fetchSessionDetail(sessionId);
      if (cancelled) {
        return null;
      }
      lastSeq = Math.max(lastSeq, latestSeq(next.events));
      handlers.onDetail(next);
      return next;
    } catch (caught) {
      if (!cancelled) {
        handlers.onError(caught instanceof Error ? caught.message : String(caught));
      }
      return null;
    }
  };
  const openStream = (): void => {
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/events?after=${lastSeq}`;
    source = new EventSource(url);
    source.onmessage = (message) => {
      if (cancelled) {
        return;
      }
      const event = parseStreamEvent(message.data);
      if (event === null || event.seq <= lastSeq) {
        return;
      }
      lastSeq = event.seq;
      handlers.onEvent(event);
      if (event.type === "session.done") {
        source?.close();
        source = null;
        void refresh();
      }
    };
    source.onerror = () => {
      if (!cancelled && source?.readyState === EventSource.CLOSED) {
        void refresh();
      }
    };
  };
  void refresh().then((initial) => {
    if (cancelled || initial === null) {
      return;
    }
    const status = initial.session.status;
    if (status === "running" || status === "queued") {
      openStream();
    }
  });
  return () => {
    cancelled = true;
    source?.close();
  };
}

function useSessionData(sessionId: string): SessionData {
  const cacheKey = `session:${sessionId}`;
  const [detail, setDetail] = useState<SessionDetail | null>(
    () => getCached<SessionDetail>(cacheKey) ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const [selectedSeq, setSelectedSeq] = useState<number>(-1);
  const [followLatest, setFollowLatest] = useState(true);

  useEffect(() => {
    const cached = getCached<SessionDetail>(`session:${sessionId}`);
    setDetail(cached ?? null);
    setError(null);
    setFollowLatest(true);
    setSelectedSeq(-1);
    const initialSeq = cached === undefined ? 0 : latestSeq(cached.events);
    return startSessionFeed(sessionId, initialSeq, {
      onDetail: (next) => {
        setDetail(next);
        setCached(`session:${sessionId}`, next);
        setError(null);
      },
      onError: (message) => setError(message),
      onEvent: (event) => {
        setDetail((previous) => applyStreamEvent(previous, event));
      },
    });
  }, [sessionId]);

  const events = detail?.events ?? [];
  const steps = useMemo(
    () => events.filter((event) => event.type === "step").map(parseStep),
    [events],
  );
  useEffect(() => {
    if (followLatest) {
      setSelectedSeq(steps.length > 0 ? (steps[steps.length - 1]?.seq ?? 0) : 0);
    }
  }, [steps, followLatest]);
  const selectSeq = (seq: number): void => {
    setFollowLatest(false);
    setSelectedSeq(seq);
  };
  return { detail, error, steps, selectedSeq, selectSeq };
}

function SessionFallback({ error }: { readonly error: string | null }) {
  return (
    <Card>
      <CardContent
        className={cn(
          "flex items-center gap-2 p-6 text-sm",
          error === null ? "text-muted-foreground" : "text-destructive",
        )}
      >
        {error === null ? (
          <>
            <Loader2 className="size-4 animate-spin" />
            Loading session…
          </>
        ) : (
          <>
            <CircleAlert className="size-4" />
            {error}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function VideoCard({ src }: { readonly src: string }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Film className="size-4" />
          Screen recording
        </CardTitle>
        <CardDescription>Full browser session recorded to video.webm.</CardDescription>
      </CardHeader>
      <CardContent>
        <video
          className="w-full rounded-lg border border-border bg-black"
          controls
          key={src}
          src={src}
        />
      </CardContent>
    </Card>
  );
}

interface TraceMark {
  readonly event: SessionEvent;
  readonly ts: number;
  readonly tone: string;
  readonly label: string;
}

function traceTone(event: SessionEvent): string {
  const data = recordOf(event.data);
  const channel = stringOf(data, "channel");
  if (channel === "pageerror") {
    return "bg-destructive";
  }
  if (channel === "blocked") {
    return "bg-sky-400";
  }
  if (channel === "console") {
    return stringOf(data, "level") === "error" ? "bg-destructive" : "bg-amber-400";
  }
  const status = typeof data["status"] === "number" ? data["status"] : 200;
  const failed = stringOf(data, "event") === "requestfailed" || status >= 400;
  return failed ? "bg-rose-400" : "bg-emerald-400";
}

function timelinePct(ts: number, start: number, span: number): number {
  return Math.max(0, Math.min(100, ((ts - start) / span) * 100));
}

function nearestStepSeq(stepEvents: readonly SessionEvent[], ts: number): number {
  let best: { seq: number; distance: number } | null = null;
  for (const event of stepEvents) {
    const distance = Math.abs(event.ts - ts);
    const seq = Number(event.data["seq"]);
    if (best === null || distance < best.distance) {
      best = { seq, distance };
    }
  }
  return best?.seq ?? 0;
}

function TraceStepRow({
  step,
  event,
  start,
  span,
  selected,
  onSelect,
}: {
  readonly step: StepData;
  readonly event: SessionEvent | undefined;
  readonly start: number;
  readonly span: number;
  readonly selected: boolean;
  readonly onSelect: (seq: number) => void;
}) {
  const left = timelinePct(event?.ts ?? start, start, span);
  const width = Math.max(1.5, ((step.durationMs ?? 1) / span) * 100);
  return (
    <button
      className="grid w-full grid-cols-[92px_minmax(0,1fr)] items-center gap-2 text-left"
      onClick={() => onSelect(step.seq)}
      title={`Step ${step.seq}: ${step.summary}`}
      type="button"
    >
      <span
        className={cn(
          "truncate font-mono text-[11px]",
          selected ? "text-foreground" : "text-muted-foreground",
        )}
      >
        #{step.seq} {step.tool}
      </span>
      <span className="relative h-5 rounded bg-muted/40">
        <span
          className={cn(
            "absolute top-1 h-3 min-w-1 rounded-full",
            step.ok ? "bg-emerald-400/80" : "bg-destructive/80",
            selected ? "ring-2 ring-foreground/40" : "",
          )}
          style={{ left: `${left}%`, width: `${Math.min(width, 100 - left)}%` }}
        />
      </span>
    </button>
  );
}

function TraceMarks({
  marks,
  stepEvents,
  start,
  span,
  onSelectSeq,
}: {
  readonly marks: readonly TraceMark[];
  readonly stepEvents: readonly SessionEvent[];
  readonly start: number;
  readonly span: number;
  readonly onSelectSeq: (seq: number) => void;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span
          className={
            "text-[11px] font-medium uppercase tracking-wide " + "text-muted-foreground"
          }
        >
          Network, console and errors
        </span>
        <span className="text-[11px] text-muted-foreground">{marks.length} marks</span>
      </div>
      <div className="relative h-6 rounded bg-muted/30">
        {marks.map((mark) => (
          <button
            className={cn(
              "absolute top-1.5 size-3 -translate-x-1/2 rounded-full " +
                "opacity-80 hover:opacity-100",
              mark.tone,
            )}
            key={mark.event.seq}
            onClick={() => onSelectSeq(nearestStepSeq(stepEvents, mark.ts))}
            style={{ left: `${timelinePct(mark.ts, start, span)}%` }}
            title={`${formatClock(mark.ts)} ${mark.label}`}
            type="button"
          />
        ))}
      </div>
      <div className="flex flex-wrap gap-3 text-[11px] text-muted-foreground">
        <span><i className="mr-1 inline-block size-2 rounded-full bg-emerald-400" />ok</span>
        <span><i className="mr-1 inline-block size-2 rounded-full bg-rose-400" />failed</span>
        <span><i className="mr-1 inline-block size-2 rounded-full bg-amber-400" />warning</span>
        <span><i className="mr-1 inline-block size-2 rounded-full bg-sky-400" />blocked</span>
      </div>
    </div>
  );
}

function TraceTimeline({
  session,
  events,
  steps,
  selectedSeq,
  onSelectSeq,
}: {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
  readonly steps: readonly StepData[];
  readonly selectedSeq: number;
  readonly onSelectSeq: (seq: number) => void;
}) {
  const start = session.startedAt;
  const lastTs = events.length > 0 ? (events[events.length - 1]?.ts ?? start) : start;
  const end = Math.max(session.finishedAt ?? lastTs, lastTs, start + 1);
  const span = end - start;
  const stepEvents = events.filter((event) => event.type === "step");
  const marks: TraceMark[] = events
    .filter((event) => event.type === "log")
    .map((event) => ({
      event,
      ts: event.ts,
      tone: traceTone(event),
      label: logSummary(event),
    }));
  return (
    <ScrollArea className="h-[640px] pr-3">
      <div className="space-y-4 text-xs">
        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span>start</span>
          <span>+{formatDuration(Math.round(span / 2))}</span>
          <span>+{formatDuration(span)}</span>
        </div>
        <div className="space-y-2">
          {steps.length === 0 ? (
            <p className="text-muted-foreground">No steps recorded yet.</p>
          ) : (
            steps.map((step) => {
              const event = stepEvents.find((item) => Number(item.data["seq"]) === step.seq);
              return (
                <TraceStepRow
                  event={event}
                  key={step.seq}
                  onSelect={onSelectSeq}
                  selected={selectedSeq === step.seq}
                  span={span}
                  start={start}
                  step={step}
                />
              );
            })
          )}
        </div>
        <TraceMarks
          marks={marks}
          onSelectSeq={onSelectSeq}
          span={span}
          start={start}
          stepEvents={stepEvents}
        />
      </div>
    </ScrollArea>
  );
}

function RunningNotice({ running }: { readonly running: boolean }) {
  if (!running) {
    return null;
  }
  return (
    <div
      className={
        "mt-3 flex items-center gap-2 border-t border-border pt-3 text-xs " +
        "text-muted-foreground"
      }
    >
      <Loader2 className="size-3 animate-spin" />
      Live session is recording. Steps appear as the agent acts.
    </div>
  );
}

function SessionTabs({
  session,
  events,
  steps,
  selectedSeq,
  selectSeq,
  running,
}: {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
  readonly steps: readonly StepData[];
  readonly selectedSeq: number;
  readonly selectSeq: (seq: number) => void;
  readonly running: boolean;
}) {
  const logCount = events.filter((event) => event.type === "log").length;
  return (
    <Card>
      <CardContent className="pt-0">
        <Tabs defaultValue="timeline">
          <TabsList className="w-full">
            <TabsTrigger className="flex-1" value="timeline">
              <Terminal />
              Timeline
            </TabsTrigger>
            <TabsTrigger className="flex-1" value="trace">
              <Activity />
              Trace
            </TabsTrigger>
            <TabsTrigger className="flex-1" value="logs">
              <FileJson />
              Logs ({logCount})
            </TabsTrigger>
          </TabsList>
          <TabsContent className="mt-3" value="timeline">
            <TimelinePanel
              events={events}
              onSelectSeq={selectSeq}
              selectedSeq={selectedSeq}
              sessionId={session.id}
              steps={steps}
            />
          </TabsContent>
          <TabsContent className="mt-3" value="trace">
            <TraceTimeline
              events={events}
              onSelectSeq={selectSeq}
              selectedSeq={selectedSeq}
              session={session}
              steps={steps}
            />
          </TabsContent>
          <TabsContent className="mt-3" value="logs">
            <LogsPanel events={events} />
          </TabsContent>
        </Tabs>
        <RunningNotice running={running} />
      </CardContent>
    </Card>
  );
}

export interface InvariantCoverageSummary {
  readonly invariantCoverage?: {
    readonly coveredCount?: number;
    readonly uncoveredCount?: number;
    readonly uncovered?: readonly string[];
  };
}

interface InvariantArtifactSummary {
  readonly profile?: {
    readonly id?: string;
    readonly revision?: string;
    readonly hash?: string | null;
  };
  readonly arm?: string;
  readonly coverageSummary?: string;
  readonly invariants?: readonly {
    readonly id: string;
    readonly title: string;
    readonly kind: string;
    readonly provenance: string;
    readonly confidence: string;
    readonly validationStatus: string;
  }[];
}

function InvariantModelCard({ session }: { readonly session: SessionRecord }) {
  const invariantsUrl = artifactUrl(session.id, session.artifacts.invariants ?? null);
  const coverageUrl = artifactUrl(session.id, session.artifacts.coverage ?? null);
  const [artifact, setArtifact] = useState<InvariantArtifactSummary | null>(null);
  const [coverage, setCoverage] = useState<InvariantCoverageSummary | null>(null);
  useEffect(() => {
    if (invariantsUrl === null) {
      setArtifact(null);
      setCoverage(null);
      return;
    }
    let cancelled = false;
    void fetch(invariantsUrl)
      .then((response) => (response.ok ? response.json() : null))
      .then((value: unknown) => {
        if (!cancelled && typeof value === "object" && value !== null) {
          setArtifact(value as InvariantArtifactSummary);
        }
      })
      .catch(() => undefined);
    if (coverageUrl !== null) {
      void fetch(coverageUrl)
        .then((response) => (response.ok ? response.json() : null))
        .then((value: unknown) => {
          if (!cancelled && typeof value === "object" && value !== null) {
            setCoverage(value as InvariantCoverageSummary);
          }
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [invariantsUrl, coverageUrl]);
  if (artifact === null) return null;
  const invariants = artifact.invariants ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Target invariant model</CardTitle>
        <CardDescription>
          Profile {artifact.profile?.id ?? "default"} rev {artifact.profile?.revision ?? "1"}
          {artifact.profile?.hash ? ` · ${artifact.profile.hash.slice(0, 12)}` : ""}
          {artifact.arm ? ` · ${artifact.arm}` : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        <div className="text-muted-foreground">
          {artifact.coverageSummary ?? `${invariants.length} invariants`}
          {coverage?.invariantCoverage ? (
            <span>
              {" "}· coverage {coverage.invariantCoverage.coveredCount ?? 0} covered,{" "}
              {coverage.invariantCoverage.uncoveredCount ?? 0} open
            </span>
          ) : null}
        </div>
        {coverage?.invariantCoverage?.uncovered?.length ? (
          <div className="font-mono text-[11px] text-muted-foreground">
            Open coverage: {coverage.invariantCoverage.uncovered.slice(0, 5).join(", ")}
          </div>
        ) : null}
        <div className="grid gap-2">
          {invariants.slice(0, 8).map((invariant) => (
            <div className="flex flex-wrap items-center gap-2" key={invariant.id}>
              <Badge variant={invariant.validationStatus === "held" ? "secondary" : "outline"}>
                {invariant.validationStatus}
              </Badge>
              <span className="font-mono text-muted-foreground">{invariant.provenance}</span>
              <span className="font-mono text-muted-foreground">{invariant.confidence}</span>
              <span className="min-w-0 truncate">{invariant.title}</span>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

export function SessionView({ sessionId }: { readonly sessionId: string }) {
  const data = useSessionData(sessionId);
  const [stopping, setStopping] = useState(false);
  const pausedFromEvents = useMemo(() => {
    let value = false;
    for (const event of data.detail?.events ?? []) {
      if (event.type === "human.pause") {
        value = true;
      } else if (event.type === "human.resume") {
        value = false;
      }
    }
    return value;
  }, [data.detail?.events]);
  const [paused, setPaused] = useState(pausedFromEvents);
  useEffect(() => {
    setPaused(pausedFromEvents);
  }, [pausedFromEvents]);
  if (data.error !== null) {
    return <SessionFallback error={data.error} />;
  }
  if (data.detail === null) {
    return <SessionFallback error={null} />;
  }
  const { session } = data.detail;
  const events = data.detail.events;
  const seqs = [0, ...data.steps.map((step) => step.seq)];
  const selectedStep = data.steps.find((step) => step.seq === data.selectedSeq) ?? null;
  const initialState = events.find((event) => event.type === "initial_state");
  const initialScreenshot =
    typeof initialState?.data["screenshot"] === "string"
      ? initialState.data["screenshot"]
      : null;
  const video = artifactUrl(session.id, session.artifacts.video);
  const running = session.status === "running" || session.status === "queued";
  const onStop = async (): Promise<void> => {
    setStopping(true);
    try {
      await apiPost(`/api/sessions/${encodeURIComponent(session.id)}/stop`, {});
    } finally {
      setStopping(false);
    }
  };
  const onTogglePause = async (): Promise<void> => {
    const action = paused ? "resume" : "pause";
    try {
      const result = await apiPost<{ paused?: boolean }>(
        `/api/sessions/${encodeURIComponent(session.id)}/${action}`,
        {},
      );
      setPaused(result.paused === true);
    } catch {
      return;
    }
  };
  return (
    <div className="space-y-4">
      <SessionHeader
        events={events}
        onStop={() => void onStop()}
        onTogglePause={() => void onTogglePause()}
        paused={paused}
        session={session}
        stepCount={Math.max(session.stepCount, data.steps.length)}
        stopping={stopping}
      />
      {running && paused ? <TakeoverPanel sessionId={session.id} /> : null}
      {video !== null ? <VideoCard src={video} /> : null}
      <SummaryCard session={session} />
      <SessionDirectionCard events={events} session={session} />
      <InvariantModelCard session={session} />
      <RefereeCard session={session} />
      {session.source ? <SourceCard source={session.source} /> : null}
      <div
        className={
          "grid grid-cols-1 items-start gap-4 min-[1700px]:grid-cols-[minmax(0,1fr)_420px]"
        }
      >
        <StateCard
          allSeqs={seqs}
          initialScreenshot={initialScreenshot}
          onSelectSeq={data.selectSeq}
          selectedSeq={data.selectedSeq}
          session={session}
          step={selectedStep}
        />
        <SessionTabs
          events={events}
          running={running}
          selectSeq={data.selectSeq}
          selectedSeq={data.selectedSeq}
          session={session}
          steps={data.steps}
        />
      </div>
    </div>
  );
}
