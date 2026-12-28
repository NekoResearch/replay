import {
  ChevronRight,
  CircleAlert,
  Compass,
  GitBranch,
  X,
} from "lucide-react";

import { ArmBadge } from "@/components/arm-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  armDisplayLabel,
  directionBudgetSummary,
  MAX_DISPLAY_DIRECTIONS,
  MAX_DISPLAY_HYPOTHESES,
  sourceDisplayLabel,
} from "@/directions";
import { formatDuration, formatTokens, truncate } from "@/format";
import type {
  DiscoveryArm,
  PlanPreviewResponse,
  PlannedDirection,
  RiskHypothesis,
  RiskPlanDropped,
} from "@/types";

function ChipRow({
  label,
  values,
}: {
  readonly label: string;
  readonly values: readonly string[];
}) {
  if (values.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      {values.map((value) => (
        <Badge className="font-mono text-[10px]" key={value} variant="outline">
          {truncate(value, 48)}
        </Badge>
      ))}
    </div>
  );
}

function HypothesisRow({ hypothesis }: { readonly hypothesis: RiskHypothesis }) {
  return (
    <li className="rounded-md border border-border bg-background/60 px-2.5 py-2">
      <div className="text-xs font-medium leading-snug text-foreground">
        {hypothesis.statement}
      </div>
      <div className="mt-1 text-[11px] leading-snug text-muted-foreground">
        Observe: {hypothesis.observable}
        {hypothesis.entryPath !== null ? (
          <span className="ml-1 font-mono text-[10px] text-foreground/70">
            {hypothesis.entryPath}
          </span>
        ) : null}
      </div>
    </li>
  );
}

export function DirectionHypotheses({
  direction,
}: {
  readonly direction: PlannedDirection;
}) {
  if (direction.riskHypotheses.length === 0) {
    return null;
  }
  const visible = direction.riskHypotheses.slice(0, MAX_DISPLAY_HYPOTHESES);
  return (
    <div className="space-y-1.5">
      <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
        Risk hypotheses ({direction.riskHypotheses.length})
      </div>
      <ul className="space-y-1.5">
        {visible.map((hypothesis) => (
          <HypothesisRow hypothesis={hypothesis} key={hypothesis.id} />
        ))}
      </ul>
    </div>
  );
}

function DirectionBoardCard({ direction }: { readonly direction: PlannedDirection }) {
  const claims = direction.claimIds.length;
  const regressions = direction.regressionIds.length;
  return (
    <div className="rounded-lg border border-border bg-muted/15 p-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[10px] font-mono text-muted-foreground">{direction.id}</span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {direction.label}
        </span>
        <Badge variant="outline">P{direction.priority}</Badge>
        <Badge variant="secondary">{sourceDisplayLabel(direction.source)}</Badge>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{direction.brief}</p>
      {claims > 0 || regressions > 0 ? (
        <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
          {claims > 0 ? <span>{claims} claim{claims === 1 ? "" : "s"}</span> : null}
          {regressions > 0 ? (
            <span>{regressions} regression{regressions === 1 ? "" : "s"}</span>
          ) : null}
        </div>
      ) : null}
      <div className="mt-2.5 space-y-2">
        <DirectionHypotheses direction={direction} />
        <ChipRow label="Entry" values={direction.entryPaths} />
        <ChipRow label="Scope" values={direction.scope} />
        <ChipRow label="Checks" values={direction.suggestedChecks} />
      </div>
      <div className="mt-2.5 text-[10px] text-muted-foreground">
        {directionBudgetSummary(direction.budget)}
      </div>
    </div>
  );
}

function ArmColumn({
  arm,
  directions,
}: {
  readonly arm: DiscoveryArm;
  readonly directions: readonly PlannedDirection[];
}) {
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-center gap-2">
        <ArmBadge arm={arm} />
        <span className="text-[11px] text-muted-foreground">
          {directions.length} direction{directions.length === 1 ? "" : "s"}
        </span>
      </div>
      {directions.length === 0 ? (
        <p
          className={
            "rounded-lg border border-dashed border-border px-3 py-4 " +
            "text-xs text-muted-foreground"
          }
        >
          No directions planned for this arm.
        </p>
      ) : (
        directions.map((direction) => (
          <DirectionBoardCard direction={direction} key={direction.id} />
        ))
      )}
    </div>
  );
}

function DroppedDirections({
  dropped,
}: {
  readonly dropped: readonly RiskPlanDropped[];
}) {
  if (dropped.length === 0) {
    return null;
  }
  return (
    <details className="group/dropped rounded-lg border border-border bg-muted/20">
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
            "group-open/dropped:rotate-90"
          }
        />
        Dropped planner directions ({dropped.length})
      </summary>
      <ul
        className={
          "space-y-1 border-t border-border px-2.5 py-2 text-[11px] " +
          "text-muted-foreground"
        }
      >
        {dropped.slice(0, MAX_DISPLAY_DIRECTIONS).map((item, index) => (
          <li key={`${item.index}-${index}`}>
            #{item.index + 1}: {item.reason}
          </li>
        ))}
      </ul>
    </details>
  );
}

function armsFor(plan: PlanPreviewResponse["plan"]): DiscoveryArm[] {
  const arms: DiscoveryArm[] = [];
  for (const arm of plan.arms) {
    if (!arms.includes(arm)) {
      arms.push(arm);
    }
  }
  for (const direction of plan.directions) {
    if (!arms.includes(direction.arm)) {
      arms.push(direction.arm);
    }
  }
  return arms.slice(0, 2);
}

function PlanSourceLine({ preview }: { readonly preview: PlanPreviewResponse }) {
  const source = preview.source;
  if (source === null) {
    return (
      <span className="text-xs text-muted-foreground">
        No repository attached — black-box directions use exploration lenses only.
      </span>
    );
  }
  const changed = source.changedFiles.length;
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <GitBranch className="size-3.5" />
      <span>{source.branch}</span>
      <span>· {changed} changed file{changed === 1 ? "" : "s"}</span>
      {source.truncated ? <span>· truncated</span> : null}
      {source.changedFiles.slice(0, 4).map((file) => (
        <Badge className="font-mono text-[10px]" key={file} variant="outline">
          {truncate(file, 44)}
        </Badge>
      ))}
    </div>
  );
}

function PlannerResult({ preview }: { readonly preview: PlanPreviewResponse }) {
  const planning = preview.planning;
  if (planning === null) {
    return null;
  }
  if (planning.error !== null) {
    return (
      <div
        className={
          "flex items-start gap-2 rounded-lg border border-destructive/40 " +
          "bg-destructive/5 px-3 py-2 text-xs text-destructive"
        }
      >
        <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
        <div>
          <div className="font-medium">Risk planner fallback</div>
          <div className="mt-0.5 break-words">{planning.error}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span>
        Risk planner: {planning.directions.length} direction
        {planning.directions.length === 1 ? "" : "s"} from{" "}
        {planning.changedFiles.length} changed file
        {planning.changedFiles.length === 1 ? "" : "s"}
      </span>
      <span>· {formatTokens(planning.usage.totalTokens)} tokens</span>
      <span>· {formatDuration(planning.durationMs)}</span>
      <span>· {planning.allowedFilesCount} files in scope</span>
    </div>
  );
}

export function PlanPreviewCard({
  preview,
  onClose,
}: {
  readonly preview: PlanPreviewResponse;
  readonly onClose: () => void;
}) {
  const plan = preview.plan;
  const directions = plan.directions.slice(0, MAX_DISPLAY_DIRECTIONS);
  const arms = armsFor(plan);
  const columnClass = arms.length > 1 ? "grid gap-4 md:grid-cols-2" : "grid gap-4";
  return (
    <Card className="mb-4">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          <Compass className="size-4" />
          Plan preview
          {arms.map((arm) => (
            <Badge key={arm} variant="outline">
              {armDisplayLabel(arm)}
            </Badge>
          ))}
          <span className="ml-auto text-xs font-normal text-muted-foreground">
            preview only · no sessions started
          </span>
          <Button
            aria-label="Close plan preview"
            onClick={onClose}
            size="icon-sm"
            variant="ghost"
          >
            <X />
          </Button>
        </CardTitle>
        <div className="text-xs text-muted-foreground">{plan.directionStrategy}</div>
      </CardHeader>
      <CardContent className="space-y-3">
        <PlanSourceLine preview={preview} />
        <PlannerResult preview={preview} />
        {preview.planning !== null ? (
          <DroppedDirections dropped={preview.planning.dropped} />
        ) : null}
        {directions.length === 0 ? (
          <p
            className={
              "rounded-lg border border-dashed border-border px-3 py-4 text-sm " +
              "text-muted-foreground"
            }
          >
            No directions were planned.
          </p>
        ) : (
          <div className={columnClass}>
            {arms.map((arm) => (
              <ArmColumn
                arm={arm}
                directions={directions.filter((direction) => direction.arm === arm)}
                key={arm}
              />
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
