import { z } from "zod";
import { assert } from "../manifest.ts";
import {
  assertNotebook,
  charterDraftSchema,
  suspicionDraftSchema,
  type Charter,
  type Notebook,
  type Suspicion,
} from "./notebook.ts";

const CHARTERS_KEPT_MAX = 32;
const SUSPICIONS_KEPT_MAX = 48;
const WORD_CHARS_MIN = 4;
const DISMISSED = ["not_reproduced", "not_a_bug"] as const;

const savedCharterSchema = charterDraftSchema.extend({
  id: z.string().regex(/^C\d{1,3}$/),
  status: z.enum(["queued", "running", "done", "interrupted"]),
  outcome: z.string().max(1_500).nullable(),
});

const savedSuspicionSchema = suspicionDraftSchema.extend({
  charterId: z.string().max(10),
  reproduction: z.object({
    outcome: z.enum(["confirmed", "blocked", ...DISMISSED]),
    reason: z.string().max(2_000),
  }).nullable(),
});

export const carriedNotesSchema = z.object({
  notebook: z.object({
    version: z.literal(1),
    charters: z.array(savedCharterSchema).max(64),
    suspicions: z.array(savedSuspicionSchema).max(96),
  }),
  changedFiles: z.array(z.string().min(1).max(1_000)).max(5_000),
});

export type CarriedNotes = z.infer<typeof carriedNotesSchema>;
type SavedCharter = CarriedNotes["notebook"]["charters"][number];
type SavedSuspicion = CarriedNotes["notebook"]["suspicions"][number];

function wordsOf(text: string): Set<string> {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .map((word) => word.replace(/s$/, ""))
    .filter((word) => word.length >= WORD_CHARS_MIN);
  assert(words.every((word) => word.length > 0), "a word must have letters");
  assert(words.length <= text.length, "words come from the text");
  return new Set(words);
}

function touchedCharters(
  charters: readonly SavedCharter[],
  changedFiles: readonly string[],
): ReadonlySet<SavedCharter> {
  const words = new Map(charters.map((charter) =>
    [charter, wordsOf(`${charter.area} ${charter.startPath}`)]));
  const touched = new Set<SavedCharter>();
  for (const file of changedFiles) {
    const parts = wordsOf(file);
    const reached = charters.filter((charter) =>
      [...(words.get(charter) ?? [])].some((word) => parts.has(word)));
    if (reached.length === 0) return new Set(charters);
    for (const charter of reached) touched.add(charter);
  }
  assert(touched.size <= charters.length, "touched charters are a subset");
  assert(changedFiles.length > 0 || touched.size === 0, "no change touches nothing");
  return touched;
}

function carrySuspicion(saved: SavedSuspicion, index: number, charterId: string): Suspicion {
  const { reproduction, charterId: _, ...draft } = saved;
  const isDismissed = reproduction !== null &&
    (DISMISSED as readonly string[]).includes(reproduction.outcome);
  assert(index >= 0, "a suspicion needs a position");
  assert(charterId.length > 0, "a suspicion needs its charter");
  return {
    ...draft, id: `S${index + 1}`, charterId, evidence: [],
    reproduction: isDismissed
      ? { ...reproduction, steps: [], evidence: [], scenario: [], oracle: null } : null,
  };
}

export function carryNotebook({ notebook, changedFiles }: CarriedNotes): Notebook {
  const kept = notebook.charters.slice(-CHARTERS_KEPT_MAX);
  const touched = touchedCharters(kept, changedFiles);
  const ids = new Map(kept.map((charter, index) => [charter.id, `C${index + 1}`]));
  const charters = kept.map((saved, index): Charter => {
    const isKept = saved.status === "done" && !touched.has(saved);
    return {
      ...saved, id: `C${index + 1}`, origin: "replan", attempts: 0,
      status: isKept ? "done" : "queued", outcome: isKept ? saved.outcome : null,
    };
  });
  const suspicions = notebook.suspicions.slice(-SUSPICIONS_KEPT_MAX).map((saved, index) =>
    carrySuspicion(saved, index, ids.get(saved.charterId) ?? "earlier"));
  const carried: Notebook = { version: 1, surfaces: null, charters, suspicions, replans: 0 };
  assertNotebook(carried);
  assert(charters.length === kept.length, "every kept charter is carried");
  return carried;
}
