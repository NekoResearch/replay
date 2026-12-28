import {
  ChevronDown,
  CircleAlert,
  Loader2,
  PlayCircle,
  RefreshCw,
  Search,
  SearchX,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { fetchSessions } from "@/api";
import { useCachedQuery } from "@/cache";
import { Badge } from "@/components/ui/badge";
import { statusBadgeClass, verdictBadgeClass } from "@/components/result-badges";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  formatCost,
  formatDate,
  formatDuration,
  formatTokens,
  truncate,
  verdictLabel,
} from "@/format";
import { TablePagination } from "@/components/ui/table-pagination";
import type { Target, SessionRecord } from "@/types";

type StatusFilter = "all" | SessionRecord["status"];
type VerdictFilter = "all" | SessionRecord["verdict"];
type ArmFilter = "all" | "black-box" | "white-box";

const STATUS_OPTIONS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All statuses" },
  { value: "running", label: "Running" },
  { value: "completed", label: "Completed" },
  { value: "failed", label: "Failed" },
  { value: "stopped", label: "Stopped" },
  { value: "queued", label: "Queued" },
];

const SESSIONS_PAGE_SIZE = 8;

const VERDICT_OPTIONS: ReadonlyArray<{ value: VerdictFilter; label: string }> = [
  { value: "all", label: "All verdicts" },
  { value: "passed", label: "Passed" },
  { value: "failed", label: "Failed" },
  { value: "blocked", label: "Blocked" },
  { value: "inconclusive", label: "Inconclusive" },
  { value: "unknown", label: "Unknown" },
];

const ARM_OPTIONS: ReadonlyArray<{ value: ArmFilter; label: string }> = [
  { value: "all", label: "All arms" },
  { value: "black-box", label: "Black-box" },
  { value: "white-box", label: "White-box" },
];

function optionLabel<T extends string>(
  options: ReadonlyArray<{ value: T; label: string }>,
  value: T,
): string {
  return options.find((option) => option.value === value)?.label ?? options[0]?.label ?? "";
}

function summaryBadge(session: SessionRecord) {
  return (
    <Badge className={statusBadgeClass(session.status)} variant="outline">
      {session.status === "running" ? <Loader2 className="animate-spin" /> : null}
      {session.status}
    </Badge>
  );
}

function verdictBadge(session: SessionRecord) {
  if (session.verdict === "unknown") {
    return null;
  }
  return (
    <Badge className={verdictBadgeClass(session.verdict)} variant="outline">
      {verdictLabel(session.verdict)}
    </Badge>
  );
}

function matchesQuery(session: SessionRecord, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) {
    return true;
  }
  const haystack = [
    session.id,
    session.label ?? "",
    session.instruction,
    session.targetUrl,
    session.targetName ?? "",
    session.direction ?? "",
    session.arm ?? "",
    session.summary ?? "",
    session.model,
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(trimmed);
}

function StaticFilter({
  label,
  value,
  options,
  onChange,
}: {
  readonly label: string;
  readonly value: string;
  readonly options: ReadonlyArray<{ value: string; label: string }>;
  readonly onChange: (value: string) => void;
}) {
  const selected = optionLabel(options, value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button className="h-9 gap-1.5" variant="outline">
          {selected}
          <ChevronDown aria-hidden="true" className="size-4 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuLabel>{label}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup onValueChange={onChange} value={value}>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SessionsToolbar({
  search,
  setSearch,
  statusFilter,
  setStatusFilter,
  verdictFilter,
  setVerdictFilter,
  armFilter,
  setArmFilter,
  onRefresh,
}: {
  readonly search: string;
  readonly setSearch: (value: string) => void;
  readonly statusFilter: StatusFilter;
  readonly setStatusFilter: (value: StatusFilter) => void;
  readonly verdictFilter: VerdictFilter;
  readonly setVerdictFilter: (value: VerdictFilter) => void;
  readonly armFilter: ArmFilter;
  readonly setArmFilter: (value: ArmFilter) => void;
  readonly onRefresh: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-0 flex-1 sm:w-72">
        <Search
          aria-hidden="true"
          className={
            "pointer-events-none absolute top-1/2 left-2.5 size-4 " +
            "-translate-y-1/2 text-muted-foreground"
          }
        />
        <Input
          aria-label="Search sessions"
          className="h-9 w-full pl-9"
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search instruction, target, arm, direction…"
          value={search}
        />
      </div>
      <StaticFilter
        label="Filter by status"
        onChange={(value) => setStatusFilter(value as StatusFilter)}
        options={STATUS_OPTIONS}
        value={statusFilter}
      />
      <StaticFilter
        label="Filter by verdict"
        onChange={(value) => setVerdictFilter(value as VerdictFilter)}
        options={VERDICT_OPTIONS}
        value={verdictFilter}
      />
      <StaticFilter
        label="Filter by arm"
        onChange={(value) => setArmFilter(value as ArmFilter)}
        options={ARM_OPTIONS}
        value={armFilter}
      />
      <Button aria-label="Refresh sessions" onClick={onRefresh} size="icon" variant="outline">
        <RefreshCw />
      </Button>
    </div>
  );
}

function SessionCard({
  session,
  onOpen,
}: {
  readonly session: SessionRecord;
  readonly onOpen: () => void;
}) {
  const usage = session.usage ?? null;
  return (
    <button
      className={
        "w-full min-w-0 rounded-xl border border-border bg-card p-4 text-left " +
        "transition-colors hover:bg-muted/30"
      }
      onClick={onOpen}
      type="button"
    >
      <div className="flex flex-wrap items-center gap-2">
        {summaryBadge(session)}
        {verdictBadge(session)}
        {session.direction ? <Badge variant="secondary">{session.direction}</Badge> : null}
        {session.arm ? <Badge variant="outline">{session.arm}</Badge> : null}
        <span className="ml-auto text-[11px] text-muted-foreground">
          {formatDate(session.startedAt)}
        </span>
      </div>
      <p className="mt-2 text-sm font-medium text-foreground">
        {truncate(session.label ?? session.instruction, 140)}
      </p>
      <div
        className={
          "mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground"
        }
      >
        <span>{formatDuration(session.durationMs)}</span>
        <span>{session.stepCount} steps</span>
        {usage !== null ? (
          <>
            <span>{formatTokens(usage.totalTokens)} tokens</span>
            <span>{formatCost(usage.costUsd, usage.estimated)}</span>
          </>
        ) : null}
        <span>{session.model}</span>
      </div>
    </button>
  );
}

function EmptySessions({ onOpenAgent }: { readonly onOpenAgent: () => void }) {
  return (
    <Card>
      <CardContent
        className="flex flex-col items-center justify-center gap-3 py-16 text-center"
      >
        <PlayCircle className="size-8 text-muted-foreground" />
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">No sessions recorded yet</p>
          <p className="text-sm text-muted-foreground">
            Start an agent run against a deployed target.
          </p>
        </div>
        <Button onClick={onOpenAgent} size="sm">
          Open Agent
        </Button>
      </CardContent>
    </Card>
  );
}

function SessionsHeader() {
  return (
    <div className="flex items-center justify-between gap-3">
      <div>
        <h2 className="text-lg font-semibold text-foreground">Recorded sessions</h2>
        <p className="text-sm text-muted-foreground">
          Stored agent runs with video, trace, steps and logs to replay.
        </p>
      </div>
    </div>
  );
}

interface SessionFilters {
  readonly search: string;
  readonly statusFilter: StatusFilter;
  readonly verdictFilter: VerdictFilter;
  readonly armFilter: ArmFilter;
  readonly setSearch: (value: string) => void;
  readonly setStatusFilter: (value: StatusFilter) => void;
  readonly setVerdictFilter: (value: VerdictFilter) => void;
  readonly setArmFilter: (value: ArmFilter) => void;
  readonly clearFilters: () => void;
}

function useSessionFilters(): SessionFilters {
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>("all");
  const [armFilter, setArmFilter] = useState<ArmFilter>("all");
  const clearFilters = (): void => {
    setSearch("");
    setStatusFilter("all");
    setVerdictFilter("all");
    setArmFilter("all");
  };
  return {
    search,
    statusFilter,
    verdictFilter,
    armFilter,
    setSearch,
    setStatusFilter,
    setVerdictFilter,
    setArmFilter,
    clearFilters,
  };
}

function filterSessions(
  sessions: readonly SessionRecord[],
  selectedTarget: Target | null,
  filters: SessionFilters,
): SessionRecord[] {
  return sessions.filter((session) => {
    if (selectedTarget !== null) {
      const matchesTarget =
        session.targetId === selectedTarget.id ||
        ((session.targetId === null || session.targetId === undefined) &&
          session.targetUrl === selectedTarget.url);
      if (!matchesTarget) {
        return false;
      }
    }
    if (filters.statusFilter !== "all" && session.status !== filters.statusFilter) {
      return false;
    }
    if (filters.verdictFilter !== "all" && session.verdict !== filters.verdictFilter) {
      return false;
    }
    if (filters.armFilter !== "all" && session.arm !== filters.armFilter) {
      return false;
    }
    return matchesQuery(session, filters.search);
  });
}

function PaginatedSessionGrid({
  filtered,
  resetKey,
  onOpen,
}: {
  readonly filtered: readonly SessionRecord[];
  readonly resetKey: string;
  readonly onOpen: (id: string) => void;
}) {
  const [page, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(filtered.length / SESSIONS_PAGE_SIZE));
  const safePage = Math.min(page, pageCount);
  const visible = filtered.slice(
    (safePage - 1) * SESSIONS_PAGE_SIZE,
    safePage * SESSIONS_PAGE_SIZE,
  );
  useEffect(() => {
    setPage(1);
  }, [resetKey]);
  return (
    <>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {visible.map((session) => (
          <SessionCard key={session.id} onOpen={() => onOpen(session.id)} session={session} />
        ))}
      </div>
      {filtered.length > SESSIONS_PAGE_SIZE ? (
        <TablePagination
          hasNext={safePage < pageCount}
          hasPrevious={safePage > 1}
          loading={false}
          onNext={() => setPage(Math.min(pageCount, safePage + 1))}
          onPrevious={() => setPage(Math.max(1, safePage - 1))}
        />
      ) : null}
    </>
  );
}

function SessionsBrowser({
  filters,
  filtered,
  total,
  resetKey,
  onRefresh,
  onOpen,
}: {
  readonly filters: SessionFilters;
  readonly filtered: readonly SessionRecord[];
  readonly total: number;
  readonly resetKey: string;
  readonly onRefresh: () => void;
  readonly onOpen: (id: string) => void;
}) {
  const filtersActive =
    filters.search.length > 0 ||
    filters.statusFilter !== "all" ||
    filters.verdictFilter !== "all" ||
    filters.armFilter !== "all";
  return (
    <>
      <SessionsToolbar
        armFilter={filters.armFilter}
        onRefresh={onRefresh}
        search={filters.search}
        setArmFilter={filters.setArmFilter}
        setSearch={filters.setSearch}
        setStatusFilter={filters.setStatusFilter}
        setVerdictFilter={filters.setVerdictFilter}
        statusFilter={filters.statusFilter}
        verdictFilter={filters.verdictFilter}
      />
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>
          {filtered.length} of {total} sessions
        </span>
        {filtersActive ? (
          <Button onClick={filters.clearFilters} size="sm" variant="ghost">
            Clear filters
          </Button>
        ) : null}
      </div>
      {filtered.length === 0 ? (
        <div
          className={
            "flex flex-col items-center gap-2 rounded-xl border " +
            "border-dashed border-border py-16 text-center text-sm " +
            "text-muted-foreground"
          }
        >
          <SearchX className="size-6" />
          No sessions match these filters.
        </div>
      ) : (
        <PaginatedSessionGrid filtered={filtered} onOpen={onOpen} resetKey={resetKey} />
      )}
    </>
  );
}

export function SessionsPage({
  navigate,
  selectedTarget,
}: {
  readonly navigate: (path: string) => void;
  readonly selectedTarget: Target | null;
}) {
  const query = useCachedQuery<{ sessions: SessionRecord[] }>("sessions", fetchSessions, {
    fetchOnMount: false,
  });
  const filters = useSessionFilters();
  const sessions = query.data?.sessions ?? [];
  const filtered = useMemo(
    () => filterSessions(sessions, selectedTarget, filters),
    [sessions, selectedTarget, filters],
  );
  const refresh = (): void => {
    void query.refresh();
  };
  return (
    <div className="mx-auto w-full max-w-5xl space-y-5 p-4 md:p-6">
      <SessionsHeader />
      {query.error !== null && sessions.length === 0 ? (
        <Card>
          <CardContent className="flex items-center gap-2 p-6 text-sm text-destructive">
            <CircleAlert className="size-4" />
            {query.error}
          </CardContent>
        </Card>
      ) : null}
      {query.loading ? (
        <div className="grid h-48 place-items-center text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
        </div>
      ) : sessions.length === 0 ? (
        <EmptySessions onOpenAgent={() => navigate("/")} />
      ) : (
        <SessionsBrowser
          filtered={filtered}
          filters={filters}
          onOpen={(id) => navigate(`/sessions/${id}`)}
          onRefresh={refresh}
          resetKey={
            `${selectedTarget?.id ?? "all"}|${filters.search}|` +
            `${filters.statusFilter}|${filters.verdictFilter}|${filters.armFilter}`
          }
          total={sessions.length}
        />
      )}
    </div>
  );
}
