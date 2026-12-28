import {
  CircleAlert,
  Compass,
  EyeOff,
  GitBranch,
  Loader2,
} from "lucide-react";
import { useEffect, useState } from "react";

import { apiGet, artifactUrl } from "@/api";
import { ArmBadge } from "@/components/arm-badge";
import { DirectionHypotheses } from "@/components/DirectionBoard";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  MAX_DISPLAY_BADGES,
  MAX_DISPLAY_DIRECTIONS,
  parseDirectionsArtifact,
  sourceDisplayLabel,
  usageFromEvents,
  type DirectionUsage,
} from "@/directions";
import { formatDuration, formatTokens, truncate } from "@/format";
import type {
  DirectionsArtifact,
  DiscoveryArm,
  DirectionBudget,
  PlannedDirection,
  SessionEvent,
  SessionRecord,
} from "@/types";

type ArtifactState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "loaded"; readonly artifact: DirectionsArtifact }
  | { readonly kind: "failed"; readonly message: string };

function useDirectionsArtifact(
  sessionId: string,
  relativePath: string | null,
): ArtifactState {
  const [state, setState] = useState<ArtifactState>({ kind: "idle" });
  useEffect(() => {
    if (relativePath === null || relativePath.length === 0) {
      setState({ kind: "idle" });
      return;
    }
    const href = artifactUrl(sessionId, relativePath);
    if (href === null) {
      setState({ kind: "idle" });
      return;
    }
    let cancelled = false;
    setState({ kind: "loading" });
    void apiGet<unknown>(href)
      .then((raw) => {
        if (cancelled) {
          return;
        }
        const artifact = parseDirectionsArtifact(raw);
        setState(
          artifact === null
            ? { kind: "failed", message: "directions.json did not match the expected shape" }
            : { kind: "loaded", artifact },
        );
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        setState({
          kind: "failed",
          message: caught instanceof Error ? caught.message : String(caught),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, relativePath]);
  return state;
}

function fallbackDirection(session: SessionRecord): PlannedDirection | null {
  if (session.direction === null || session.direction === undefined) {
    return null;
  }
  const arm: DiscoveryArm = session.arm === "white-box" ? "white-box" : "black-box";
  const budget: DirectionBudget = session.directionBudget ?? {
    browserActions: Math.max(1, session.maxSteps),
    sourceReads: 0,
    shellCalls: 0,
  };
  return {
    id: session.directionId ?? "direction",
    label: session.direction,
    brief: "",
    claimIds: [],
    regressionIds: [],
    roleIds: [],
    arm,
    source: arm === "white-box" ? "white-box-lens" : "black-box-lens",
    riskHypotheses: [],
    entryPaths: [],
    scope: [],
    suggestedChecks: [],
    priority: 3,
    budget,
  };
}

function FactChips({
  label,
  values,
}: {
  readonly label: string;
  readonly values: readonly string[];
}) {
  const visible = values.slice(0, MAX_DISPLAY_BADGES);
  if (visible.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      {visible.map((value) => (
        <Badge className="font-mono text-[10px]" key={value} variant="outline">
          {truncate(value, 64)}
        </Badge>
      ))}
    </div>
  );
}

function BudgetMeter({
  label,
  used,
  limit,
  withheld = false,
}: {
  readonly label: string;
  readonly used: number;
  readonly limit: number;
  readonly withheld?: boolean;
}) {
  const percent = limit <= 0 ? 0 : Math.min(100, Math.round((used / limit) * 100));
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px] text-muted-foreground">
        <span>{label}</span>
        <span className="font-mono">
          {withheld ? "withheld" : `${used} / ${limit}`}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div
          className={percent >= 100 ? "h-full bg-amber-500" : "h-full bg-foreground/60"}
          style={{ width: withheld ? "0%" : `${percent}%` }}
        />
      </div>
    </div>
  );
}

function UsageBudgets({
  budget,
  usage,
  arm,
}: {
  readonly budget: DirectionBudget;
  readonly usage: DirectionUsage;
  readonly arm: DiscoveryArm;
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-3">
      <BudgetMeter
        label="Browser actions"
        limit={budget.browserActions}
        used={usage.browserActions}
      />
      <BudgetMeter
        label="Source reads"
        limit={budget.sourceReads}
        used={usage.sourceReads}
        withheld={arm === "black-box"}
      />
      <BudgetMeter
        label="Shell calls"
        limit={budget.shellCalls}
        used={usage.shellCalls}
        withheld={budget.shellCalls <= 0}
      />
    </div>
  );
}

function PlannerNote({ artifact }: { readonly artifact: DirectionsArtifact }) {
  if (artifact.plannerError !== null) {
    return (
      <div
        className={
          "flex items-start gap-2 rounded-md border border-destructive/40 " +
          "bg-destructive/5 px-2.5 py-2 text-xs text-destructive"
        }
      >
        <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
        <div>
          <div className="font-medium">Risk planner fallback</div>
          <div className="mt-0.5 break-words">{artifact.plannerError}</div>
        </div>
      </div>
    );
  }
  const riskPlan = artifact.riskPlan;
  if (riskPlan === null) {
    return null;
  }
  return (
    <div className="text-[11px] text-muted-foreground">
      Risk planner: {riskPlan.directions.length} direction
      {riskPlan.directions.length === 1 ? "" : "s"} ·{" "}
      {formatTokens(riskPlan.usage.totalTokens)} tokens ·{" "}
      {formatDuration(riskPlan.durationMs)}
    </div>
  );
}

function GroupDirections({ artifact }: { readonly artifact: DirectionsArtifact }) {
  if (artifact.directions.length <= 1) {
    return null;
  }
  const others = artifact.directions
    .filter((direction) => direction.id !== artifact.selectedDirection.id)
    .slice(0, MAX_DISPLAY_DIRECTIONS);
  if (others.length === 0) {
    return null;
  }
  return (
    <details className="group/group rounded-md border border-border bg-muted/20">
      <summary
        className={
          "flex cursor-pointer list-none items-center gap-1.5 px-2.5 py-2 text-xs " +
          "font-medium text-foreground [&::-webkit-details-marker]:hidden"
        }
      >
        <span>Other directions in this group ({others.length})</span>
      </summary>
      <ul
        className={
          "space-y-1 border-t border-border px-2.5 py-2 text-[11px] " +
          "text-muted-foreground"
        }
      >
        {others.map((direction) => (
          <li className="flex flex-wrap items-center gap-1.5" key={direction.id}>
            <ArmBadge arm={direction.arm} />
            <span className="font-mono">{direction.id}</span>
            <span>{truncate(direction.label, 80)}</span>
            <span>· {sourceDisplayLabel(direction.source)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function SourceNotice({ session }: { readonly session: SessionRecord }) {
  if (session.arm === "black-box") {
    return (
      <div
        className={
          "flex items-center gap-2 rounded-md border border-dashed border-border " +
          "px-2.5 py-2 text-xs text-muted-foreground"
        }
      >
        <EyeOff className="size-3.5 shrink-0" />
        Source withheld: black-box sessions receive no repository, diff or read_file access.
      </div>
    );
  }
  if (session.arm === "white-box" && (session.source === null || session.source === undefined)) {
    return (
      <div
        className={
          "flex items-center gap-2 rounded-md border border-dashed border-border " +
          "px-2.5 py-2 text-xs text-muted-foreground"
        }
      >
        <GitBranch className="size-3.5 shrink-0" />
        White-box arm, but no repository source is attached to this session.
      </div>
    );
  }
  return null;
}

function DirectionCardContent({
  session,
  events,
  direction,
  artifact,
  artifactState,
}: {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
  readonly direction: PlannedDirection | null;
  readonly artifact: DirectionsArtifact | null;
  readonly artifactState: ArtifactState;
}) {
  const arm: DiscoveryArm = direction?.arm ?? session.arm ?? "black-box";
  const budget: DirectionBudget = direction?.budget ?? {
    browserActions: Math.max(1, session.maxSteps),
    sourceReads: 0,
    shellCalls: 0,
  };
  const usage = usageFromEvents(events);
  return (
    <CardContent className="space-y-3 text-xs">
      {direction?.brief ? (
        <p className="leading-relaxed text-muted-foreground">{direction.brief}</p>
      ) : null}
      <SourceNotice session={session} />
      {artifactState.kind === "failed" ? (
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
          <CircleAlert className="size-3.5" />
          {artifactState.message}
        </div>
      ) : null}
      {direction !== null ? (
        <>
          <DirectionHypotheses direction={direction} />
          <FactChips label="Entry" values={direction.entryPaths} />
          <FactChips label="Scope" values={direction.scope} />
          <FactChips label="Checks" values={direction.suggestedChecks} />
          <UsageBudgets arm={arm} budget={budget} usage={usage} />
        </>
      ) : null}
      {artifact !== null ? (
        <>
          <PlannerNote artifact={artifact} />
          <GroupDirections artifact={artifact} />
        </>
      ) : null}
    </CardContent>
  );
}

export function SessionDirectionCard({
  session,
  events,
}: {
  readonly session: SessionRecord;
  readonly events: readonly SessionEvent[];
}) {
  const artifactState = useDirectionsArtifact(
    session.id,
    session.artifacts.directions ?? null,
  );
  const artifact = artifactState.kind === "loaded" ? artifactState.artifact : null;
  const direction = artifact?.selectedDirection ?? fallbackDirection(session);
  if (direction === null && session.arm === null && session.arm === undefined) {
    return null;
  }
  const arm: DiscoveryArm = direction?.arm ?? session.arm ?? "black-box";
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <Compass className="size-4" />
          Direction
          <ArmBadge arm={arm} />
          {direction !== null ? (
            <>
              <Badge variant="outline">{direction.id}</Badge>
              <Badge variant="secondary">{sourceDisplayLabel(direction.source)}</Badge>
              <Badge variant="outline">P{direction.priority}</Badge>
            </>
          ) : null}
          {artifactState.kind === "loading" ? (
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
          ) : null}
        </CardTitle>
        <CardDescription>
          {direction?.label ?? "No direction metadata recorded for this session."}
        </CardDescription>
      </CardHeader>
      <DirectionCardContent
        artifact={artifact}
        artifactState={artifactState}
        direction={direction}
        events={events}
        session={session}
      />
    </Card>
  );
}
