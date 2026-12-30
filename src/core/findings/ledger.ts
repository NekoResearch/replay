import { assert } from "../../manifest.ts";

export const LEDGER_VERSION = 1;
export const CANDIDATE_LEDGER_EVENTS_MAX = 4_000;
export const CANDIDATE_TITLE_CHARS_MAX = 200;
export const CANDIDATE_BODY_CHARS_MAX = 600;
export const CANDIDATE_EVIDENCE_MAX = 32;
export const CANDIDATE_OCCURRENCES_MAX = 999;
export const CANDIDATE_REPORT_MAX = 30;

export type CandidateStatus =
  | "proposed"
  | "verifying"
  | "confirmed"
  | "unverified"
  | "disproved"
  | "rejected";
export type CandidateConfidence = "confirmed" | "supported" | "hypothesis";
export type CandidateSeverity = "blocker" | "major" | "minor" | "note";
export type CandidateVerificationOutcome = "confirmed" | "unverified" | "disproved" | "rejected";

export interface ReplayAnchor {
  readonly checkpointHash: string;
  readonly startStep: number;
  readonly endStep: number;
}

export interface CandidateVerificationAttempt {
  readonly attempt: number;
  readonly sliceMs: number;
  readonly startedAtMs: number;
  readonly finishedAtMs: number;
  readonly outcome: CandidateVerificationOutcome;
  readonly deterministic: boolean;
  readonly reason: string;
}

export interface LedgerCandidate {
  readonly id: string;
  readonly area: string;
  readonly title: string;
  readonly severity: CandidateSeverity;
  readonly expected: string;
  readonly actual: string;
  readonly invariantId: string | null;
  readonly oracleKind: string;
  readonly oracleSignature: string;
  readonly replayAnchor: ReplayAnchor;
  readonly evidencePaths: readonly string[];
  readonly dedupeKey: string;
  readonly occurrenceCount: number;
  readonly status: CandidateStatus;
  readonly confidence: CandidateConfidence;
  readonly verification: readonly CandidateVerificationAttempt[];
  readonly limitations: readonly string[];
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface ProposedCandidateInput {
  readonly id: string;
  readonly area: string;
  readonly title: string;
  readonly severity: CandidateSeverity;
  readonly expected: string;
  readonly actual: string;
  readonly invariantId: string | null;
  readonly oracleKind: string;
  readonly oracleSignature: string;
  readonly replayAnchor: ReplayAnchor;
  readonly evidencePaths: readonly string[];
  readonly dedupeKey: string;
  readonly createdAtMs: number;
  readonly occurrenceCount?: number;
}

export type CandidateLedgerEvent =
  | { readonly seq: number; readonly tsMs: number; readonly type: "proposed";
      readonly candidate: ProposedCandidateInput }
  | { readonly seq: number; readonly tsMs: number; readonly type: "verifying";
      readonly candidateId: string; readonly attempt: number; readonly sliceMs: number }
  | { readonly seq: number; readonly tsMs: number; readonly type: "verification";
      readonly candidateId: string; readonly attempt: number; readonly sliceMs: number;
      readonly outcome: CandidateVerificationOutcome; readonly deterministic: boolean;
      readonly confidence: CandidateConfidence; readonly reason: string;
      readonly limitations?: readonly string[] }
  | { readonly seq: number; readonly tsMs: number; readonly type: "duplicate";
      readonly candidateId: string }
  | { readonly seq: number; readonly tsMs: number; readonly type: "deadline_flush";
      readonly candidateId: string; readonly reason: string }
  | { readonly seq: number; readonly tsMs: number; readonly type: "rejected";
      readonly candidateId: string; readonly reason: string };

export interface CandidateLedger {
  readonly version: 1;
  readonly events: readonly CandidateLedgerEvent[];
}

export interface LedgerProjection {
  readonly confirmed: readonly LedgerCandidate[];
  readonly unverified: readonly LedgerCandidate[];
  readonly disproved: readonly LedgerCandidate[];
  readonly rejected: readonly LedgerCandidate[];
  readonly all: readonly LedgerCandidate[];
}

const SEVERITY_ORDER: Readonly<Record<CandidateSeverity, number>> = {
  blocker: 0,
  major: 1,
  minor: 2,
  note: 3,
};

function boundedText(value: string, limit: number, label: string): string {
  assert(typeof value === "string", `${label} must be text`);
  assert(value.length <= 1_000_000, `${label} input is too large`);
  const text = value.trim();
  assert(text.length > 0, `${label} must not be empty`);
  return text.slice(0, limit);
}

function assertNonNegativeInt(value: number, label: string): void {
  assert(Number.isInteger(value) && value >= 0, `${label} must be a non-negative integer`);
}

function assertTimestamp(value: number, label: string): void {
  assert(Number.isFinite(value) && value >= 0, `${label} must be a non-negative timestamp`);
}

function normalizeAnchor(anchor: ReplayAnchor): ReplayAnchor {
  assert(anchor !== null && typeof anchor === "object", "replay anchor required");
  assert(typeof anchor.checkpointHash === "string" && anchor.checkpointHash.length > 0,
    "replay anchor needs checkpoint hash");
  assert(anchor.checkpointHash.length <= 128, "replay anchor hash bounded");
  assertNonNegativeInt(anchor.startStep, "anchor start step");
  assertNonNegativeInt(anchor.endStep, "anchor end step");
  assert(anchor.startStep <= anchor.endStep, "anchor start must not exceed end");
  assert(anchor.endStep <= 100_000, "anchor end step bounded");
  return { ...anchor };
}

function normalizeProposed(input: ProposedCandidateInput): ProposedCandidateInput {
  assert(typeof input.id === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(input.id),
    "candidate id must be bounded and safe");
  const evidence = input.evidencePaths.slice(0, CANDIDATE_EVIDENCE_MAX);
  for (const path of evidence) {
    assert(typeof path === "string" && path.length > 0 && path.length <= 500,
      "candidate evidence path bounded");
  }
  const candidate: ProposedCandidateInput = {
    id: input.id,
    area: boundedText(input.area, 120, "candidate area"),
    title: boundedText(input.title, CANDIDATE_TITLE_CHARS_MAX, "candidate title"),
    severity: input.severity,
    expected: boundedText(input.expected, CANDIDATE_BODY_CHARS_MAX, "candidate expected"),
    actual: boundedText(input.actual, CANDIDATE_BODY_CHARS_MAX, "candidate actual"),
    invariantId: input.invariantId === null
      ? null
      : boundedText(input.invariantId, 80, "candidate invariant id"),
    oracleKind: boundedText(input.oracleKind, 80, "candidate oracle kind"),
    oracleSignature: boundedText(input.oracleSignature, 4_000, "candidate oracle signature"),
    replayAnchor: normalizeAnchor(input.replayAnchor),
    evidencePaths: evidence,
    dedupeKey: boundedText(input.dedupeKey, 500, "candidate dedupe key"),
    createdAtMs: input.createdAtMs,
    ...(input.occurrenceCount === undefined
      ? {}
      : { occurrenceCount: Math.max(1, Math.min(CANDIDATE_OCCURRENCES_MAX,
        Math.trunc(input.occurrenceCount))) }),
  };
  assert(["blocker", "major", "minor", "note"].includes(candidate.severity),
    "candidate severity invalid");
  assertTimestamp(candidate.createdAtMs, "candidate creation time");
  return candidate;
}

function compactLedger(ledger: CandidateLedger): CandidateLedger {
  assert(ledger.version === 1, "ledger compaction needs version 1");
  const candidates = deriveCandidates(ledger);
  const events: CandidateLedgerEvent[] = [];
  let seq = 0;
  type LedgerEventInput = CandidateLedgerEvent extends infer T
    ? T extends { readonly seq: number } ? Omit<T, "seq"> : never
    : never;
  const push = (event: LedgerEventInput): void => {
    seq += 1;
    events.push({ ...event, seq } as CandidateLedgerEvent);
  };
  for (const candidate of candidates) {
    push({
      tsMs: candidate.createdAtMs,
      type: "proposed",
      candidate: {
        id: candidate.id,
        area: candidate.area,
        title: candidate.title,
        severity: candidate.severity,
        expected: candidate.expected,
        actual: candidate.actual,
        invariantId: candidate.invariantId,
        oracleKind: candidate.oracleKind,
        oracleSignature: candidate.oracleSignature,
        replayAnchor: candidate.replayAnchor,
        evidencePaths: candidate.evidencePaths,
        dedupeKey: candidate.dedupeKey,
        createdAtMs: candidate.createdAtMs,
        occurrenceCount: candidate.occurrenceCount,
      },
    });
    if (candidate.status === "verifying") {
      push({
        tsMs: candidate.updatedAtMs,
        type: "verifying",
        candidateId: candidate.id,
        attempt: Math.max(1, Math.min(16, candidate.verification.length || 1)),
        sliceMs: 0,
      });
    } else if (candidate.status === "confirmed" || candidate.status === "unverified" ||
      candidate.status === "disproved") {
      push({
        tsMs: candidate.updatedAtMs,
        type: "verifying",
        candidateId: candidate.id,
        attempt: Math.max(1, Math.min(16, candidate.verification.length || 1)),
        sliceMs: 0,
      });
      push({
        tsMs: candidate.updatedAtMs,
        type: "verification",
        candidateId: candidate.id,
        attempt: Math.max(1, Math.min(16, candidate.verification.length || 1)),
        sliceMs: 0,
        outcome: candidate.status,
        deterministic: candidate.confidence === "confirmed",
        confidence: candidate.confidence,
        reason: candidate.verification.at(-1)?.reason ?? `compacted ${candidate.status}`,
        limitations: candidate.limitations.slice(0, 8),
      });
    } else if (candidate.status === "rejected") {
      push({
        tsMs: candidate.updatedAtMs,
        type: "rejected",
        candidateId: candidate.id,
        reason: candidate.limitations.at(-1) ?? "rejected",
      });
    }
  }
  const compacted: CandidateLedger = { version: 1, events };
  assert(compacted.events.length <= CANDIDATE_LEDGER_EVENTS_MAX, "compacted ledger bounded");
  return compacted;
}

function appendEvent(ledger: CandidateLedger, event: CandidateLedgerEvent): CandidateLedger {
  assert(ledger.version === 1, "ledger version must be 1");
  assert(event.tsMs >= 0, "ledger event time valid");
  const base = ledger.events.length >= CANDIDATE_LEDGER_EVENTS_MAX
    ? compactLedger(ledger)
    : ledger;
  assert(base.events.length < CANDIDATE_LEDGER_EVENTS_MAX, "candidate ledger compacted cap");
  const last = base.events[base.events.length - 1];
  const withSeq = { ...event, seq: (last?.seq ?? 0) + 1 } as CandidateLedgerEvent;
  const next: CandidateLedger = { version: 1, events: [...base.events, withSeq] };
  assert(next.events.length === base.events.length + 1, "ledger append must grow by one");
  return next;
}

function findByDedupeKey(
  candidates: readonly LedgerCandidate[],
  dedupeKey: string,
): LedgerCandidate | null {
  assert(dedupeKey.length > 0, "dedupe key required");
  return candidates.find((candidate) => candidate.dedupeKey === dedupeKey) ?? null;
}

function findCandidate(candidates: readonly LedgerCandidate[], id: string): LedgerCandidate | null {
  assert(id.length > 0, "candidate id required");
  return candidates.find((candidate) => candidate.id === id) ?? null;
}

const LEGAL_TRANSITIONS: Readonly<Record<CandidateStatus, readonly CandidateStatus[]>> = {
  proposed: ["verifying", "unverified", "rejected"],
  verifying: ["confirmed", "unverified", "disproved", "rejected"],
  confirmed: [],
  unverified: ["verifying", "rejected"],
  disproved: [],
  rejected: [],
};

export function canTransitionCandidate(from: CandidateStatus, to: CandidateStatus): boolean {
  assert(from.length > 0 && to.length > 0, "candidate statuses required");
  const allowed = LEGAL_TRANSITIONS[from];
  assert(Array.isArray(allowed), "candidate status must be known");
  return allowed.includes(to);
}

export function createCandidateLedger(): CandidateLedger {
  return { version: 1, events: [] };
}

export function deriveCandidates(ledger: CandidateLedger): LedgerCandidate[] {
  assert(ledger.version === 1, "ledger version must be 1");
  const candidates: LedgerCandidate[] = [];
  let eventCount = 0;
  for (const event of ledger.events) {
    eventCount += 1;
    assert(eventCount <= CANDIDATE_LEDGER_EVENTS_MAX, "ledger replay event bound");
    if (event.type === "proposed") {
      const normalized = normalizeProposed(event.candidate);
      const existing = findCandidate(candidates, normalized.id);
      if (existing === null) {
        candidates.push({
          id: normalized.id,
          area: normalized.area,
          title: normalized.title,
          severity: normalized.severity,
          expected: normalized.expected,
          actual: normalized.actual,
          invariantId: normalized.invariantId,
          oracleKind: normalized.oracleKind,
          oracleSignature: normalized.oracleSignature,
          replayAnchor: normalized.replayAnchor,
          evidencePaths: normalized.evidencePaths,
          dedupeKey: normalized.dedupeKey,
          occurrenceCount: normalized.occurrenceCount ?? 1,
          status: "proposed",
          confidence: "hypothesis",
          verification: [],
          limitations: [],
          createdAtMs: normalized.createdAtMs,
          updatedAtMs: normalized.createdAtMs,
        });
      }
      continue;
    }
    const index = candidates.findIndex((candidate) => candidate.id === event.candidateId);
    assert(index >= 0, `ledger event references unknown candidate ${event.candidateId}`);
    const candidate = candidates[index];
    assert(candidate !== undefined, "candidate must exist at index");
    if (event.type === "verifying") {
      assert(canTransitionCandidate(candidate.status, "verifying"), "candidate cannot verify");
      candidates[index] = {
        ...candidate,
        status: "verifying",
        updatedAtMs: event.tsMs,
      };
      continue;
    }
    if (event.type === "duplicate") {
      candidates[index] = {
        ...candidate,
        occurrenceCount: Math.min(CANDIDATE_OCCURRENCES_MAX, candidate.occurrenceCount + 1),
        updatedAtMs: event.tsMs,
      };
      continue;
    }
    if (event.type === "deadline_flush") {
      if (candidate.status !== "proposed" && candidate.status !== "verifying") {
        continue;
      }
      candidates[index] = {
        ...candidate,
        status: "unverified",
        confidence: "hypothesis",
        limitations: [...candidate.limitations, boundedText(event.reason, 200, "flush reason")],
        updatedAtMs: event.tsMs,
      };
      continue;
    }
    if (event.type === "rejected") {
      assert(canTransitionCandidate(candidate.status, "rejected"), "candidate cannot reject");
      const reason = boundedText(event.reason, 200, "rejection reason");
      candidates[index] = {
        ...candidate,
        status: "rejected",
        confidence: "hypothesis",
        limitations: [...candidate.limitations, reason],
        updatedAtMs: event.tsMs,
      };
      continue;
    }
    assert(event.type === "verification", "ledger event type must be known");
    assert(candidate.status === "verifying", "verification result needs verifying status");
    assert(
      canTransitionCandidate(candidate.status, event.outcome),
      "verification transition legal",
    );
    assertNonNegativeInt(event.attempt, "verification attempt");
    assert(event.attempt >= 1 && event.attempt <= 16, "verification attempt bounded");
    assertNonNegativeInt(event.sliceMs, "verification slice");
    assert(event.reason.length > 0 && event.reason.length <= 500, "verification reason bounded");
    const attempt: CandidateVerificationAttempt = {
      attempt: event.attempt,
      sliceMs: event.sliceMs,
      startedAtMs: Math.min(candidate.updatedAtMs, event.tsMs),
      finishedAtMs: event.tsMs,
      outcome: event.outcome,
      deterministic: event.deterministic,
      reason: event.reason.slice(0, 500),
    };
    const limitations = [
      ...candidate.limitations,
      ...(event.limitations ?? []).slice(0, 8).map((item) => boundedText(item, 200, "limitation")),
    ].slice(0, 16);
    candidates[index] = {
      ...candidate,
      status: event.outcome,
      confidence: event.outcome === "confirmed" ? "confirmed" : event.confidence,
      verification: [...candidate.verification, attempt].slice(-16),
      limitations,
      updatedAtMs: event.tsMs,
    };
  }
  assert(candidates.length <= 512, "ledger candidate count must stay bounded");
  return candidates;
}

export function proposeCandidate(
  ledger: CandidateLedger,
  input: ProposedCandidateInput,
): {
  readonly ledger: CandidateLedger;
  readonly candidate: LedgerCandidate;
  readonly duplicate: boolean;
} {
  const candidates = deriveCandidates(ledger);
  const duplicate = findByDedupeKey(candidates, input.dedupeKey);
  const tsMs = input.createdAtMs;
  if (duplicate !== null) {
    const next = appendEvent(ledger, {
      seq: ledger.events.length + 1,
      tsMs,
      type: "duplicate",
      candidateId: duplicate.id,
    });
    const updated = findCandidate(deriveCandidates(next), duplicate.id);
    assert(updated !== null, "duplicate candidate must remain readable");
    return { ledger: next, candidate: updated, duplicate: true };
  }
  const normalized = normalizeProposed(input);
  const next = appendEvent(ledger, {
    seq: ledger.events.length + 1,
    tsMs,
    type: "proposed",
    candidate: normalized,
  });
  const created = findCandidate(deriveCandidates(next), normalized.id);
  assert(created !== null, "proposed candidate must exist");
  return { ledger: next, candidate: created, duplicate: false };
}

export function beginVerification(
  ledger: CandidateLedger,
  candidateId: string,
  attempt: number,
  sliceMs: number,
  tsMs: number,
): CandidateLedger {
  assertNonNegativeInt(attempt, "verification attempt");
  assert(attempt >= 1 && attempt <= 16, "verification attempt bounded");
  assertNonNegativeInt(sliceMs, "verification slice");
  return appendEvent(ledger, {
    seq: ledger.events.length + 1,
    tsMs,
    type: "verifying",
    candidateId,
    attempt,
    sliceMs,
  });
}

export function finishVerification(
  ledger: CandidateLedger,
  candidateId: string,
  result: {
    readonly attempt: number;
    readonly sliceMs: number;
    readonly outcome: CandidateVerificationOutcome;
    readonly deterministic: boolean;
    readonly confidence: CandidateConfidence;
    readonly reason: string;
    readonly limitations?: readonly string[];
  },
  tsMs: number,
): CandidateLedger {
  assert(result.reason.length > 0, "verification result needs reason");
  return appendEvent(ledger, {
    seq: ledger.events.length + 1,
    tsMs,
    type: "verification",
    candidateId,
    attempt: result.attempt,
    sliceMs: result.sliceMs,
    outcome: result.outcome,
    deterministic: result.deterministic,
    confidence: result.confidence,
    reason: result.reason,
    ...(result.limitations === undefined ? {} : { limitations: result.limitations }),
  });
}

export function rejectCandidate(
  ledger: CandidateLedger,
  candidateId: string,
  reason: string,
  tsMs: number,
): CandidateLedger {
  assert(reason.trim().length > 0, "rejection needs reason");
  return appendEvent(ledger, {
    seq: ledger.events.length + 1,
    tsMs,
    type: "rejected",
    candidateId,
    reason: reason.slice(0, 200),
  });
}

export function flushLedgerForDeadline(
  ledger: CandidateLedger,
  reason: string,
  tsMs: number,
): CandidateLedger {
  assert(reason.trim().length > 0, "deadline flush needs reason");
  let next = ledger;
  const candidates = deriveCandidates(ledger);
  for (const candidate of candidates) {
    if (candidate.status !== "proposed" && candidate.status !== "verifying") {
      continue;
    }
    next = appendEvent(next, {
      seq: next.events.length + 1,
      tsMs,
      type: "deadline_flush",
      candidateId: candidate.id,
      reason: reason.slice(0, 200),
    });
  }
  const flushed = deriveCandidates(next);
  assert(flushed.every((candidate) => candidate.status !== "verifying"),
    "deadline flush must leave no verifying candidates");
  assert(flushed.every((candidate) => candidate.status !== "proposed"),
    "deadline flush must flush all proposed candidates");
  return next;
}

export function projectLedger(ledger: CandidateLedger): LedgerProjection {
  const all = deriveCandidates(ledger);
  const confirmed = all.filter((candidate) => candidate.status === "confirmed");
  const unverified = all.filter((candidate) => candidate.status === "unverified");
  const disproved = all.filter((candidate) => candidate.status === "disproved");
  const rejected = all.filter((candidate) => candidate.status === "rejected");
  assert(
    confirmed.length + unverified.length + disproved.length + rejected.length <= all.length,
    "projection partitions candidates",
  );
  return { confirmed, unverified, disproved, rejected, all };
}

function reportRank(candidate: LedgerCandidate): number {
  const statusRank = candidate.status === "confirmed" ? 0 : 1;
  return statusRank * 10_000 + SEVERITY_ORDER[candidate.severity] * 1_000 +
    Math.min(candidate.evidencePaths.length, 99) * 10 +
    Math.min(candidate.occurrenceCount, 9);
}

export function projectReportCandidates(
  ledger: CandidateLedger,
  maxCandidates = CANDIDATE_REPORT_MAX,
): { readonly submitted: readonly LedgerCandidate[]; readonly omitted: number } {
  assert(Number.isInteger(maxCandidates) && maxCandidates >= 1, "report cap must be positive");
  assert(maxCandidates <= CANDIDATE_REPORT_MAX, "report cap must stay bounded");
  const all = deriveCandidates(ledger);
  const reportable = all.filter((candidate) =>
    candidate.status === "confirmed" || candidate.status === "unverified"
  );
  const sorted = [...reportable].sort((left, right) => {
    const rank = reportRank(left) - reportRank(right);
    if (rank !== 0) return rank;
    return right.updatedAtMs - left.updatedAtMs;
  });
  const submitted = sorted.slice(0, maxCandidates);
  const omitted = Math.max(0, sorted.length - submitted.length);
  assert(submitted.length <= maxCandidates, "submitted candidates bounded");
  assert(submitted.every((candidate) =>
    candidate.status === "confirmed" || candidate.status === "unverified"
  ), "only confirmed or unverified candidates are submitted");
  return { submitted, omitted };
}

export function parseCandidateLedger(raw: unknown): CandidateLedger | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (record["version"] !== 1 || !Array.isArray(record["events"])) {
    return null;
  }
  if (record["events"].length > CANDIDATE_LEDGER_EVENTS_MAX) {
    return null;
  }
  const events: CandidateLedgerEvent[] = [];
  for (const item of record["events"]) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return null;
    }
    const event = item as CandidateLedgerEvent;
    if (typeof event.seq !== "number" || typeof event.tsMs !== "number" ||
      typeof event.type !== "string") {
      return null;
    }
    events.push(event);
  }
  const ledger: CandidateLedger = { version: 1, events };
  try {
    deriveCandidates(ledger);
    return ledger;
  } catch {
    return null;
  }
}
