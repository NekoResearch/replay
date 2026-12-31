import { ArrowLeft, Columns2 } from "lucide-react";

import { fetchSessionDetail } from "@/api";
import { useCachedQuery } from "@/cache";
import { SessionView } from "@/components/SessionView";
import { Button } from "@/components/ui/button";
import type { SessionDetail } from "@/types";

export function SessionDetailPage({
  sessionId,
  navigate,
}: {
  readonly sessionId: string;
  readonly navigate: (path: string) => void;
}) {
  const query = useCachedQuery<SessionDetail>(
    `session:${sessionId}`,
    () => fetchSessionDetail(sessionId),
    { fetchOnMount: false },
  );
  const groupId = query.data?.session.groupId ?? null;
  return (
    <div className="mx-auto w-full max-w-6xl space-y-4 p-4 md:p-6">
      <div className="flex items-center justify-between gap-3">
        <Button onClick={() => navigate("/sessions")} size="sm" variant="ghost">
          <ArrowLeft />
          All sessions
        </Button>
        {groupId !== null ? (
          <Button
            onClick={() => navigate(`/compare/${encodeURIComponent(groupId)}`)}
            size="sm"
            variant="outline"
          >
            <Columns2 />
            Compare with the other approach
          </Button>
        ) : null}
      </div>
      <SessionView sessionId={sessionId} />
    </div>
  );
}
