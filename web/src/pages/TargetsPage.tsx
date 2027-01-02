import { Folder, Loader2, Plus, Search, SearchX } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { useTargetsQuery } from "@/targets";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { TablePagination } from "@/components/ui/table-pagination";
import { formatDate } from "@/format";
import type { Target } from "@/types";

const TARGETS_PAGE_SIZE = 8;

function matchesTarget(target: Target, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) {
    return true;
  }
  const haystack = `${target.name} ${target.url} ${target.repoRoot ?? ""} ${target.description ?? ""}`;
  return haystack.toLowerCase().includes(trimmed);
}

function TargetCard({ target, onOpen }: { readonly target: Target; readonly onOpen: () => void }) {
  return (
    <button
      className={
        "w-full min-w-0 rounded-xl border border-border bg-card p-4 text-left " +
        "transition-colors hover:bg-muted/30"
      }
      onClick={onOpen}
      type="button"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Folder aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="truncate text-sm font-medium text-foreground">{target.name}</span>
      </div>
      <p className="mt-2 truncate font-mono text-xs text-muted-foreground">{target.url}</p>
      {target.repoRoot !== null ? (
        <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
          {target.repoRoot}
        </p>
      ) : null}
      {target.description !== null ? (
        <p className="mt-2 line-clamp-2 text-xs text-muted-foreground">{target.description}</p>
      ) : null}
      <p className="mt-3 text-[11px] text-muted-foreground">
        Updated {formatDate(target.updatedAt)}
      </p>
    </button>
  );
}

function TargetsGrid({
  targets,
  loading,
  error,
  onOpen,
  onNew,
}: {
  readonly targets: readonly Target[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onOpen: (id: string) => void;
  readonly onNew: () => void;
}) {
  if (loading) {
    return (
      <div className="grid h-40 place-items-center text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
      </div>
    );
  }
  if (error !== null) {
    return (
      <Card>
        <CardContent className="p-6 text-sm text-destructive">{error}</CardContent>
      </Card>
    );
  }
  if (targets.length === 0) {
    return (
      <Card>
        <CardContent className="flex flex-col items-center justify-center gap-3 py-16 text-center">
          <Folder className="size-8 text-muted-foreground" />
          <div className="space-y-1">
            <p className="text-sm font-medium text-foreground">No targets recorded yet</p>
            <p className="text-sm text-muted-foreground">
              Add a deployed target URL so runs can target it by name.
            </p>
          </div>
          <Button onClick={onNew} size="sm">
            <Plus />
            Add target
          </Button>
        </CardContent>
      </Card>
    );
  }
  if (targets.length === 0) {
    return null;
  }
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      {targets.map((target) => (
        <TargetCard target={target} key={target.id} onOpen={() => onOpen(target.id)} />
      ))}
    </div>
  );
}

function useTargetPagination(targets: readonly Target[], search: string) {
  const [page, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(targets.length / TARGETS_PAGE_SIZE));
  const safePage = Math.min(page, pageCount);
  const visible = targets.slice(
    (safePage - 1) * TARGETS_PAGE_SIZE,
    safePage * TARGETS_PAGE_SIZE,
  );
  useEffect(() => {
    setPage(1);
  }, [search]);
  return { visible, pageCount, safePage, setPage };
}

function TargetsToolbar({
  search,
  setSearch,
  onNew,
}: {
  readonly search: string;
  readonly setSearch: (value: string) => void;
  readonly onNew: () => void;
}) {
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-foreground">Targets</h2>
          <p className="text-sm text-muted-foreground">
            Named deployments your agents can test. Search by target name or URL.
          </p>
        </div>
        <Button onClick={onNew} size="sm">
          <Plus />
          Add target
        </Button>
      </div>
      <div className="relative min-w-0 flex-1 sm:w-72">
        <Search
          aria-hidden="true"
          className={
            "pointer-events-none absolute top-1/2 left-2.5 size-4 " +
            "-translate-y-1/2 text-muted-foreground"
          }
        />
        <Input
          aria-label="Search targets"
          className="h-9 w-full pl-9"
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search targets by name or URL…"
          value={search}
        />
      </div>
    </>
  );
}

export function TargetsPage({
  navigate,
}: {
  readonly navigate: (path: string) => void;
}) {
  const query = useTargetsQuery();
  const [search, setSearch] = useState("");
  const targets = query.data?.targets ?? [];
  const filtered = useMemo(
    () => targets.filter((target) => matchesTarget(target, search)),
    [targets, search],
  );
  const pager = useTargetPagination(filtered, search);
  const empty = !query.loading && targets.length === 0 && query.error === null;
  return (
    <div className="mx-auto w-full max-w-5xl space-y-5 p-4 md:p-6">
      <TargetsToolbar
        onNew={() => navigate("/targets/new")}
        search={search}
        setSearch={setSearch}
      />
      {filtered.length === 0 && targets.length > 0 && !query.loading ? (
        <div
          className={
            "flex flex-col items-center gap-2 rounded-xl border border-dashed border-border " +
            "py-16 text-center text-sm text-muted-foreground"
          }
        >
          <SearchX className="size-6" />
          No targets match this search.
        </div>
      ) : (
        <>
          <TargetsGrid
            targets={pager.visible}
            error={query.error}
            loading={query.loading && !empty}
            onNew={() => navigate("/targets/new")}
            onOpen={(id) => navigate(`/targets/${encodeURIComponent(id)}`)}
          />
          {filtered.length > TARGETS_PAGE_SIZE ? (
            <TablePagination
              hasNext={pager.safePage < pager.pageCount}
              hasPrevious={pager.safePage > 1}
              loading={false}
              onNext={() =>
                pager.setPage(Math.min(pager.pageCount, pager.safePage + 1))
              }
              onPrevious={() => pager.setPage(Math.max(1, pager.safePage - 1))}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
