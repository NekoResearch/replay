import { ArrowLeft, Loader2 } from "lucide-react";

import { fetchSessions } from "@/api";
import { useCachedQuery } from "@/cache";
import { CompareGrid } from "@/components/CompareGrid";
import { Button } from "@/components/ui/button";
import type { SessionRecord } from "@/types";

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
        <h2 className="text-lg font-semibold text-foreground">Compare directions</h2>
        <p className="text-sm text-muted-foreground">
          One prompt, parallel exploration branches. Compare verdicts, steps and findings side by
          side.
        </p>
      </div>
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
