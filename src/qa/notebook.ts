import { z } from "zod";
import { assert } from "../manifest.ts";
import type { OracleSpec } from "../verifier/oracle.ts";
import type { ScenarioStep } from "../verifier/scenario.ts";
import { FINDING_SEVERITIES, type FindingSeverity } from "../verifier/verdict.ts";

export const CHARTERS_MAX = 64;
export const CHARTERS_QUEUED_MAX = 24;
export const REPLANS_MAX = 8;
export const SUSPICIONS_MAX = 96;
const CHARTER_ATTEMPTS_MAX = 2;
const RENDER_CHARS_MAX = 24_000;

const line = (max: number) => z.string().trim().min(1).max(max);
const path = z.string().trim().max(500).regex(/^\//, "must start with /");

export const charterDraftSchema = z.object({
  area: line(120).describe("Part of the app, for example 'Invoices list'"),
  mission: line(600).describe("The question this charter answers about the app"),
  scenarios: z.array(line(400)).min(1).max(8)
    .describe("Concrete scenarios with data and the expected result"),
  risks: z.array(line(300)).max(6).describe("What could plausibly be broken here, and why"),
  startPath: path.describe("Path to open first, or / when there is no page"),
  modifies: z.array(line(80)).max(6).default([])
    .describe("Shared things this changes for other testers, like 'account settings'"),
});

export const suspicionDraftSchema = z.object({
  title: line(200).describe("What is wrong, in one sentence"),
  severity: z.enum(FINDING_SEVERITIES),
  expected: line(800),
  actual: line(800),
  steps: z.array(line(400)).min(1).max(30)
    .describe("Steps from a fresh start that show the problem, with exact data"),
  startPath: path,
  signedOut: z.boolean().optional(),
});
export const filedSuspicionSchema = suspicionDraftSchema.extend({
  signedOut: z.boolean().describe(
    "True only if the steps must start signed out, like sign-in, sign-up or another user's view",
  ),
});

export type CharterDraft = z.infer<typeof charterDraftSchema>;
export type SuspicionDraft = z.infer<typeof suspicionDraftSchema>;
export type CharterOrigin = "survey" | "replan" | "follow-up";
export type CharterStatus = "queued" | "running" | "done" | "interrupted";
export type ReproductionOutcome = "confirmed" | "not_reproduced" | "not_a_bug" | "blocked";

export interface Charter extends CharterDraft {
  readonly id: string;
  readonly origin: CharterOrigin;
  readonly status: CharterStatus;
  readonly attempts: number;
  readonly outcome: string | null;
}

export interface Reproduction {
  readonly outcome: ReproductionOutcome;
  readonly reason: string;
  readonly steps: readonly string[];
  readonly evidence: readonly string[];
  readonly scenario: readonly ScenarioStep[];
  readonly oracle: OracleSpec | null;
}

export interface Suspicion extends SuspicionDraft {
  readonly id: string;
  readonly charterId: string;
  readonly evidence: readonly string[];
  readonly reproduction: Reproduction | null;
}

export interface Notebook {
  readonly version: 1;
  readonly surfaces: string | null;
  readonly charters: readonly Charter[];
  readonly suspicions: readonly Suspicion[];
  readonly replans: number;
}

export function createNotebook(): Notebook {
  const notebook: Notebook = {
    version: 1, surfaces: null, charters: [], suspicions: [], replans: 0,
  };
  assertNotebook(notebook);
  return notebook;
}

export function assertNotebook(notebook: Notebook): void {
  assert(notebook.version === 1, "notebook version must be 1");
  assert(notebook.charters.length <= CHARTERS_MAX, "charters must stay bounded");
  assert(notebook.suspicions.length <= SUSPICIONS_MAX, "suspicions must stay bounded");
  assert(notebook.replans <= REPLANS_MAX, "replans must stay bounded");
}

function normalized(text: string): string {
  const plain = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  assert(plain.length <= text.length, "normalized text cannot grow");
  return plain;
}

export function charterRoom(notebook: Notebook): number {
  const queued = notebook.charters.filter((charter) => charter.status === "queued").length;
  const room = Math.min(CHARTERS_MAX - notebook.charters.length, CHARTERS_QUEUED_MAX - queued);
  assert(queued <= notebook.charters.length, "queued charters are a subset");
  return Math.max(0, room);
}

export function addCharters(
  notebook: Notebook,
  drafts: readonly CharterDraft[],
  origin: CharterOrigin,
): { readonly notebook: Notebook; readonly added: readonly Charter[] } {
  assertNotebook(notebook);
  const seen = new Set(notebook.charters.map((charter) => normalized(charter.mission)));
  const added: Charter[] = [];
  const room = charterRoom(notebook);
  for (const draft of drafts) {
    const key = normalized(draft.mission);
    if (added.length >= room) break;
    if (seen.has(key)) continue;
    seen.add(key);
    const id = `C${notebook.charters.length + added.length + 1}`;
    added.push({ ...draft, id, origin, status: "queued", attempts: 0, outcome: null });
  }
  const next = { ...notebook, charters: [...notebook.charters, ...added] };
  assertNotebook(next);
  return { notebook: next, added };
}

function updateCharter(
  notebook: Notebook,
  id: string,
  change: (charter: Charter) => Partial<Charter>,
): Notebook {
  assert(notebook.charters.some((charter) => charter.id === id), "charter must exist");
  const charters = notebook.charters.map((charter) =>
    charter.id === id ? { ...charter, ...change(charter) } : charter);
  assert(charters.length === notebook.charters.length, "charter update keeps the count");
  return { ...notebook, charters };
}

export function startCharter(notebook: Notebook, id: string): Notebook {
  const charter = notebook.charters.find((item) => item.id === id);
  assert(charter?.status === "queued", "only a queued charter can start");
  assert(charter.attempts < CHARTER_ATTEMPTS_MAX, "charter attempts must stay bounded");
  return updateCharter(notebook, id, () => ({ status: "running", attempts: charter.attempts + 1 }));
}

export function finishCharter(notebook: Notebook, id: string, outcome: string): Notebook {
  assert(outcome.length > 0, "a finished charter needs an outcome");
  assert(id.length > 0, "a finished charter needs an id");
  return updateCharter(notebook, id, () => ({ status: "done", outcome: outcome.slice(0, 1_500) }));
}

export function interruptCharter(notebook: Notebook, id: string, reason: string): Notebook {
  assert(reason.length > 0, "an interrupted charter needs a reason");
  assert(id.length > 0, "an interrupted charter needs an id");
  return updateCharter(notebook, id, (charter) => ({
    status: charter.attempts < CHARTER_ATTEMPTS_MAX ? "queued" : "interrupted",
    outcome: reason.slice(0, 1_500),
  }));
}

export function nextCharter(notebook: Notebook): Charter | null {
  assertNotebook(notebook);
  const busy = new Set(notebook.charters.filter((charter) => charter.status === "running")
    .flatMap((charter) => charter.modifies.map(normalized)));
  const queued = notebook.charters.filter((charter) => charter.status === "queued");
  assert(queued.length <= CHARTERS_MAX, "queued charters must stay bounded");
  return queued.find((charter) =>
    charter.modifies.every((resource) => !busy.has(normalized(resource)))) ?? null;
}

export function addSuspicion(
  notebook: Notebook,
  charterId: string,
  draft: SuspicionDraft,
  evidence: readonly string[],
): { readonly notebook: Notebook; readonly suspicion: Suspicion; readonly duplicate: boolean } {
  assert(charterId.length > 0, "a suspicion needs its charter");
  const same = notebook.suspicions.find((item) =>
    normalized(item.title) === normalized(draft.title));
  if (same !== undefined) return { notebook, suspicion: same, duplicate: true };
  if (notebook.suspicions.length >= SUSPICIONS_MAX) {
    throw new Error(`the session already holds ${SUSPICIONS_MAX} suspicions`);
  }
  const suspicion: Suspicion = {
    ...draft,
    id: `S${notebook.suspicions.length + 1}`,
    charterId,
    evidence: evidence.slice(-4),
    reproduction: null,
  };
  const next = { ...notebook, suspicions: [...notebook.suspicions, suspicion] };
  assertNotebook(next);
  return { notebook: next, suspicion, duplicate: false };
}

export function nextSuspicion(notebook: Notebook, busy: ReadonlySet<string>): Suspicion | null {
  const open = notebook.suspicions.filter((item) =>
    item.reproduction === null && !busy.has(item.id));
  assert(open.length <= SUSPICIONS_MAX, "open suspicions must stay bounded");
  const rank = (severity: FindingSeverity): number => FINDING_SEVERITIES.indexOf(severity);
  const sorted = open.toSorted((left, right) => rank(left.severity) - rank(right.severity));
  assert(sorted.length === open.length, "sorting keeps every open suspicion");
  return sorted[0] ?? null;
}

export function recordReproduction(
  notebook: Notebook,
  id: string,
  reproduction: Reproduction,
): Notebook {
  const suspicion = notebook.suspicions.find((item) => item.id === id);
  assert(suspicion !== undefined, "reproduction needs a known suspicion");
  assert(suspicion.reproduction === null, "a suspicion is judged only once");
  const suspicions = notebook.suspicions.map((item) =>
    item.id === id ? { ...item, reproduction } : item);
  return { ...notebook, suspicions };
}

export function countReplan(notebook: Notebook): Notebook {
  assert(notebook.replans < REPLANS_MAX, "replans must stay bounded");
  const next = { ...notebook, replans: notebook.replans + 1 };
  assertNotebook(next);
  return next;
}

export function recoverNotebook(notebook: Notebook): Notebook {
  assertNotebook(notebook);
  const charters = notebook.charters.map((charter): Charter =>
    charter.status === "running"
      ? { ...charter, status: "queued", attempts: Math.max(0, charter.attempts - 1) }
      : charter);
  assert(charters.every((charter) => charter.status !== "running"), "no charter stays running");
  return { ...notebook, charters };
}

export interface NotebookView {
  readonly charters: readonly Charter[];
  readonly suspicions: readonly SuspicionView[];
  readonly replans: number;
}

export interface SuspicionView {
  readonly id: string;
  readonly charterId: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly outcome: ReproductionOutcome | null;
  readonly reason: string | null;
}

export function viewNotebook(notebook: Notebook): NotebookView {
  assertNotebook(notebook);
  const suspicions = notebook.suspicions.map((item) => ({
    id: item.id,
    charterId: item.charterId,
    title: item.title,
    severity: item.severity,
    outcome: item.reproduction?.outcome ?? null,
    reason: item.reproduction?.reason ?? null,
  }));
  assert(suspicions.length === notebook.suspicions.length, "the view lists every suspicion");
  return { charters: notebook.charters, suspicions, replans: notebook.replans };
}

export function renderNotebook(notebook: Notebook): string {
  assertNotebook(notebook);
  const charters = notebook.charters.map((charter) =>
    `${charter.id} [${charter.status}] ${charter.area}: ${charter.mission}` +
    (charter.outcome === null ? "" : `\n  outcome: ${charter.outcome}`));
  const suspicions = notebook.suspicions.map((item) =>
    `${item.id} (${item.charterId}, ${item.severity}) ${item.title}: ` +
    (item.reproduction === null ? "waiting for reproduction" : item.reproduction.outcome));
  const text = [
    `SURFACES\n${notebook.surfaces ?? "(survey still running)"}`,
    `CHARTERS\n${charters.join("\n") || "(none)"}`,
    `SUSPICIONS\n${suspicions.join("\n") || "(none)"}`,
  ].join("\n\n");
  assert(text.length > 0, "rendered notebook must not be empty");
  return text.length <= RENDER_CHARS_MAX ? text : `${text.slice(0, RENDER_CHARS_MAX)}\n(cut)`;
}
