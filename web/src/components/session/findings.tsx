import { artifactUrl } from "@/api";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { verdictBadgeClass } from "@/components/result-badges";
import { Disclosure } from "@/components/session/disclosure";
import { verdictLabel } from "@/format";
import { isActive, severityRank } from "@/session";
import type { CheckOutcome, Finding, FindingSeverity, SessionRecord } from "@/types";

export function SeverityBadge({ severity }: { readonly severity: FindingSeverity }) {
  const serious = severity === "blocker" || severity === "major";
  return <Badge variant={serious ? "destructive" : "outline"}>{severity}</Badge>;
}

function Field({ label, text }: { readonly label: string; readonly text: string }) {
  if (text.trim().length === 0) {
    return null;
  }
  return (
    <div>
      <dt className="text-xs font-medium text-foreground">{label}</dt>
      <dd className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{text}</dd>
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
  const paths = (finding.evidence ?? []).map((item) =>
    typeof item === "string" ? item : item.path);
  if (paths.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap gap-2">
      {paths.map((path) => {
        const url = artifactUrl(sessionId, path) ?? undefined;
        return (
          <a href={url} key={path} rel="noreferrer" target="_blank" title={path}>
            {/\.(?:jpe?g|png)$/.test(path) ? (
              <img
                alt={`Evidence for ${finding.title}`}
                className="h-24 rounded-md border border-border object-cover"
                loading="lazy"
                src={url}
              />
            ) : (
              <span className="font-mono text-xs underline underline-offset-4">{path}</span>
            )}
          </a>
        );
      })}
    </div>
  );
}

function FindingRow({
  finding,
  sessionId,
  open,
}: {
  readonly finding: Finding;
  readonly sessionId: string;
  readonly open: boolean;
}) {
  const occurrences = finding.occurrences ?? 1;
  return (
    <Disclosure
      open={open}
      summary={
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">{finding.title}</span>
          <SeverityBadge severity={finding.severity} />
          {occurrences > 1 ? (
            <span className="text-xs text-muted-foreground">seen {occurrences} times</span>
          ) : null}
        </span>
      }
    >
      <dl className="space-y-3">
        <Field label="Steps" text={finding.steps} />
        <Field label="Expected" text={finding.expected} />
        <Field label="Actual" text={finding.actual} />
        <Field label="Reproduction" text={finding.reason ?? ""} />
        <EvidenceLinks finding={finding} sessionId={sessionId} />
      </dl>
    </Disclosure>
  );
}

function FindingGroup({
  title,
  findings,
  sessionId,
  openFirst = false,
}: {
  readonly title: string;
  readonly findings: readonly Finding[];
  readonly sessionId: string;
  readonly openFirst?: boolean;
}) {
  if (findings.length === 0) {
    return null;
  }
  const sorted = findings.toSorted((left, right) =>
    severityRank(left.severity) - severityRank(right.severity));
  return (
    <section>
      <h3 className="text-sm font-medium text-muted-foreground">
        {title} ({findings.length})
      </h3>
      <div className="divide-y divide-border">
        {sorted.map((finding, index) => (
          <FindingRow
            finding={finding}
            key={finding.id ?? `${index}-${finding.title}`}
            open={openFirst && index === 0}
            sessionId={sessionId}
          />
        ))}
      </div>
    </section>
  );
}

export function ResultCard({ session }: { readonly session: SessionRecord }) {
  const { findings, unverifiedFindings, dismissedFindings, summary, error } = session;
  const count = findings.length + unverifiedFindings.length + dismissedFindings.length;
  if (summary === null && error === null && count === 0) {
    return null;
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Result</CardTitle>
        {summary !== null ? (
          <CardDescription className="whitespace-pre-wrap">{summary}</CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-5">
        {error !== null ? (
          <p className="whitespace-pre-wrap break-words text-sm text-destructive">{error}</p>
        ) : null}
        <FindingGroup
          findings={findings}
          openFirst
          sessionId={session.id}
          title="Confirmed defects"
        />
        <FindingGroup findings={unverifiedFindings} sessionId={session.id} title="Unverified" />
        <FindingGroup findings={dismissedFindings} sessionId={session.id} title="Dismissed" />
        {count === 0 && !isActive(session) ? (
          <p className="text-sm text-muted-foreground">No defects were reported.</p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function OutcomeRow({
  name,
  outcome,
}: {
  readonly name: string;
  readonly outcome: CheckOutcome;
}) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2 text-sm">
      <span className="font-medium text-foreground">{name}</span>
      <Badge variant={outcome.outcome === "failed" ? "destructive" : "outline"}>
        {outcome.outcome}
      </Badge>
      <span className="text-muted-foreground">{outcome.reason}</span>
    </li>
  );
}

export function ChecksCard({ session }: { readonly session: SessionRecord }) {
  const { checks } = session;
  if (checks === null) {
    return null;
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          Checks
          <Badge className={verdictBadgeClass(checks.verdict)} variant="outline">
            {verdictLabel(checks.verdict)}
          </Badge>
        </CardTitle>
        <CardDescription>{checks.summary}</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {checks.claims.map((claim) => (
            <OutcomeRow
              key={claim.claimId}
              name={claim.required ? claim.claimId : `${claim.claimId} (optional)`}
              outcome={claim}
            />
          ))}
          {checks.regressions.map((regression) => (
            <OutcomeRow
              key={regression.regressionId}
              name={`Regression: ${regression.title}`}
              outcome={regression}
            />
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
