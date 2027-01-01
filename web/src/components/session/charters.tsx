import { Loader2 } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Disclosure } from "@/components/session/disclosure";
import { SeverityBadge } from "@/components/session/findings";
import type { Charter, Notebook, Suspicion } from "@/types";

const CHARTER_STATUS: Readonly<Record<Charter["status"], string>> = {
  queued: "Waiting",
  running: "Testing",
  done: "Done",
  interrupted: "Interrupted",
};
const OUTCOME: Readonly<Record<NonNullable<Suspicion["outcome"]>, string>> = {
  confirmed: "Confirmed",
  not_reproduced: "Not reproduced",
  not_a_bug: "Not a defect",
  blocked: "Could not check",
};

function SuspicionRow({
  suspicion,
  active,
  onSelectJob,
}: {
  readonly suspicion: Suspicion;
  readonly active: boolean;
  readonly onSelectJob: (job: string) => void;
}) {
  const label = suspicion.outcome === null
    ? active ? "Waiting for reproduction" : "Not checked"
    : OUTCOME[suspicion.outcome];
  return (
    <li className="space-y-1 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-foreground">{suspicion.title}</span>
        <SeverityBadge severity={suspicion.severity} />
        <Button onClick={() => onSelectJob(suspicion.id)} size="xs" variant="ghost">
          Show reproduction
        </Button>
      </div>
      <p className="text-muted-foreground">
        {label}
        {suspicion.reason !== null ? `. ${suspicion.reason}` : ""}
      </p>
    </li>
  );
}

function CharterRow({
  charter,
  suspicions,
  active,
  onSelectJob,
}: {
  readonly charter: Charter;
  readonly suspicions: readonly Suspicion[];
  readonly active: boolean;
  readonly onSelectJob: (job: string) => void;
}) {
  const running = active && charter.status === "running";
  const confirmed = suspicions.filter((item) => item.outcome === "confirmed").length;
  return (
    <Disclosure
      summary={
        <span className="grid min-w-0 flex-1 gap-1 sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-4">
          <span className="min-w-0">
            <span className="font-medium text-foreground">{charter.area}</span>
            <span className="block text-muted-foreground">{charter.mission}</span>
          </span>
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            {confirmed > 0 ? <Badge variant="destructive">{confirmed} confirmed</Badge> : null}
            {running ? <Loader2 aria-hidden="true" className="size-3.5 animate-spin" /> : null}
            {CHARTER_STATUS[charter.status]}
          </span>
        </span>
      }
    >
      <div className="space-y-3">
        <ul className="list-disc space-y-1 pl-4 text-sm text-muted-foreground">
          {charter.scenarios.map((scenario) => <li key={scenario}>{scenario}</li>)}
        </ul>
        {charter.outcome !== null ? (
          <p className="whitespace-pre-wrap text-sm text-foreground">{charter.outcome}</p>
        ) : null}
        {suspicions.length > 0 ? (
          <ul className="space-y-3">
            {suspicions.map((suspicion) => (
              <SuspicionRow
                active={active}
                key={suspicion.id}
                onSelectJob={onSelectJob}
                suspicion={suspicion}
              />
            ))}
          </ul>
        ) : null}
        <Button onClick={() => onSelectJob(charter.id)} size="xs" variant="outline">
          Show steps
        </Button>
      </div>
    </Disclosure>
  );
}

export function CharterBoard({
  notebook,
  active,
  onSelectJob,
}: {
  readonly notebook: Notebook | null;
  readonly active: boolean;
  readonly onSelectJob: (job: string) => void;
}) {
  if (notebook === null || (notebook.charters.length === 0 && !active)) {
    return null;
  }
  const { charters, suspicions } = notebook;
  const done = charters.filter((charter) => charter.status === "done").length;
  const waiting = suspicions.filter((item) => item.outcome === null).length;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Charters</CardTitle>
        <CardDescription>
          {charters.length === 0
            ? "Surveying the app to decide what to test."
            : `${done} of ${charters.length} done. ${suspicions.length} suspected ` +
              `${suspicions.length === 1 ? "defect" : "defects"}, ${waiting} not yet checked.`}
        </CardDescription>
      </CardHeader>
      {charters.length > 0 ? (
        <CardContent className="divide-y divide-border">
          {charters.map((charter) => (
            <CharterRow
              active={active}
              charter={charter}
              key={charter.id}
              onSelectJob={onSelectJob}
              suspicions={suspicions.filter((item) => item.charterId === charter.id)}
            />
          ))}
        </CardContent>
      ) : null}
    </Card>
  );
}
