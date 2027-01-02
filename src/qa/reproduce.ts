import { mkdirSync } from "node:fs";
import { z } from "zod";
import { assert } from "../manifest.ts";
import { createLanguageModel, pricingForModel } from "../server/providers.ts";
import { Mission } from "./mission.ts";
import { Recorder, type Recording } from "./recording.ts";
import { suspicionDraftSchema, type Notebook, type ReproductionOutcome } from "./notebook.ts";
import { SecretMask } from "./secrets.ts";
import { UsageMeter } from "./usage.ts";

const TIME_BUDGET_MS = 6 * 60_000;
const TOKENS_MAX = 5_000_000;
const COST_USD_MAX = 5;

export const claimSchema = z.object({
  instruction: z.string().trim().min(1).max(4_000),
  surfaces: z.string().max(8_000).nullable(),
  claim: suspicionDraftSchema,
});

export type ClaimFile = z.infer<typeof claimSchema>;

export interface ClaimVerdict {
  readonly outcome: ReproductionOutcome;
  readonly reason: string;
  readonly steps: readonly string[];
  readonly evidence: readonly string[];
  readonly costUsd: number | null;
  readonly recording: Recording | null;
}

export interface ReproduceOptions {
  readonly file: ClaimFile;
  readonly url: string;
  readonly model: string;
  readonly artifactsDir: string;
  readonly signal: AbortSignal;
  readonly isRecorded?: boolean;
  readonly createModel?: typeof createLanguageModel;
}

function claimNotebook(file: ClaimFile): Notebook {
  assert(file.claim.steps.length > 0, "a claim needs steps");
  assert(file.claim.title.length > 0, "a claim needs a title");
  return {
    version: 1, surfaces: file.surfaces ?? "(unknown)", charters: [], replans: 0,
    suspicions: [{ ...file.claim, id: "S1", charterId: "C0", evidence: [], reproduction: null }],
  };
}

export async function reproduceClaim(options: ReproduceOptions): Promise<ClaimVerdict> {
  const { file, url, model, artifactsDir, signal, createModel = createLanguageModel } = options;
  assert(url.startsWith("http"), "a claim is tried on a web address");
  mkdirSync(artifactsDir, { recursive: true });
  const deadlineAtMs = Date.now() + TIME_BUDGET_MS;
  const recorder = new Recorder(artifactsDir);
  const usage = new UsageMeter(
    pricingForModel(model), { tokens: TOKENS_MAX, costUsd: COST_USD_MAX },
  );
  const mission = new Mission({
    brief: { instruction: file.instruction, targetUrl: url, arm: "black-box", source: null },
    state: { notebook: claimNotebook(file), login: null, signedIn: false, secrets: [] },
    session: { model: createModel(model), usage, acceptsImages: true },
    artifactsDir, parallel: 1, signal, engine: "chromium", faults: [],
    recording: options.isRecorded === true ? "full" : "fast",
    schedule: {
      surveyMs: TIME_BUDGET_MS, charterStopAtMs: deadlineAtMs, finalizeAtMs: deadlineAtMs,
      deadlineAtMs,
    },
    shell: null,
    beforeTurn: async () => undefined, onState: () => undefined,
    onEvent: (type, data) => recorder.onEvent(type, data),
  });
  const { state, detail } = await mission.run();
  const mask = new SecretMask(state.secrets);
  const notebook = mask.hideNotebook(state.notebook);
  const found = notebook.suspicions[0]?.reproduction ?? null;
  assert(notebook.suspicions.length === 1, "one claim gives one verdict");
  return {
    outcome: found?.outcome ?? "blocked",
    reason: found?.reason ?? `Not verified: ${detail ?? "time ran out"}`,
    steps: found?.steps ?? [], evidence: found?.evidence ?? [],
    costUsd: usage.totals().costUsd, recording: recorder.save((text) => mask.hide(text)),
  };
}
