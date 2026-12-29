import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert } from "../src/manifest.ts";
import type { DataValue } from "../src/core/invariants/expression.ts";
import {
  buildBlackBoxModel,
  deriveInvariantCandidates,
  profileExtractors,
} from "../src/core/invariants/derivation.ts";
import {
  evaluateInvariants,
  observationFromSymbols,
} from "../src/core/invariants/eval.ts";
import {
  hashInvariantProfile,
  parseInvariantProfile,
  type InvariantProfile,
  type SymbolExtractor,
} from "../src/core/invariants/profile.ts";
import { validateInvariants } from "../src/core/invariants/validation.ts";
import type { Invariant } from "../src/core/invariants/invariant.ts";
import { BrowserDriver } from "../src/server/browser.ts";
import { chromiumStatus } from "../src/server/chromium.ts";

export interface TargetContract {
  readonly id: string;
  readonly statement: string;
}

export interface TargetArchetype {
  readonly id: string;
  readonly entity: string;
  readonly contracts: readonly TargetContract[];
  readonly clean: Readonly<Record<string, DataValue>>;
  readonly buggy: Readonly<Record<string, DataValue>>;
}

export interface TargetAreaResult {
  readonly area: string;
  readonly profileId: string;
  readonly profileRevision: string;
  readonly profileHash: string;
  readonly contracts: number;
  readonly cleanFalsePositives: number;
  readonly defaultTemplateFalsePositives: number;
  readonly hits: number;
  readonly falseNegatives: number;
  readonly precision: number;
  readonly recall: number;
  readonly score: number;
  readonly estimatedTokenCost: number;
  readonly tokenCostSource: "invariant_cost_sum";
  readonly modelTokenCost: 0;
  readonly durationMs: number;
}

export interface TargetCalibrationReport {
  readonly version: 1;
  readonly areas: readonly TargetAreaResult[];
  readonly totalContracts: number;
  readonly totalHits: number;
  readonly totalCleanFalsePositives: number;
  readonly precision: number;
  readonly recall: number;
  readonly score: number;
  readonly estimatedTokenCost: number;
  readonly tokenCostSource: "invariant_cost_sum";
  readonly modelTokenCost: 0;
  readonly durationMs: number;
}

export const TARGET_ARCHETYPES: readonly TargetArchetype[] = [
  {
    id: "content-crud",
    entity: "bookmark",
    contracts: [
      { id: "bookmark-unique-id", statement: "unique(records, \"id\")" },
      { id: "bookmark-count", statement: "count == len(records)" },
      { id: "bookmark-title", statement: "all(records, r => len(r.title) > 0)" },
    ],
    clean: {
      records: [{ id: "b1", title: "Replay" }, { id: "b2", title: "Testing" }],
      count: 2,
    },
    buggy: {
      records: [{ id: "b1", title: "Replay" }, { id: "b1", title: "" }],
      count: 3,
    },
  },
  {
    id: "forms-workflows",
    entity: "form",
    contracts: [
      { id: "form-name-length", statement: "len(name) >= 3" },
      { id: "form-outcome", statement: "saved implies error_count == 0" },
    ],
    clean: { name: "valid", error_count: 0, saved: true },
    buggy: { name: "x", error_count: 2, saved: true },
  },
  {
    id: "query-analytics",
    entity: "query",
    contracts: [
      { id: "query-filter-subset", statement: "len(filtered) <= len(rows)" },
      { id: "query-sorted", statement: "sorted(rows, \"score\")" },
      { id: "query-sum", statement: "sum(values, v => v.value) == total" },
    ],
    clean: {
      rows: [{ score: 1 }, { score: 2 }],
      filtered: [{ score: 2 }],
      values: [{ value: 1 }, { value: 2 }],
      total: 3,
    },
    buggy: {
      rows: [{ score: 2 }, { score: 1 }],
      filtered: [{ score: 2 }, { score: 1 }, { score: 3 }],
      values: [{ value: 1 }, { value: 2 }],
      total: 4,
    },
  },
  {
    id: "commerce",
    entity: "cart",
    contracts: [
      {
        id: "cart-total",
        statement: "cart.total == sum(cart.rows, r => r.price * r.quantity)",
      },
      { id: "cart-quantity", statement: "all(cart.rows, r => r.quantity > 0)" },
    ],
    clean: {
      "cart.total": 26,
      "cart.rows": [{ price: 2, quantity: 3 }, { price: 4, quantity: 5 }],
    },
    buggy: {
      "cart.total": 999,
      "cart.rows": [{ price: 2, quantity: 0 }],
    },
  },
  {
    id: "project-management",
    entity: "task",
    contracts: [
      { id: "task-status-enum", statement: "all(tasks, t => t.status in allowed_statuses)" },
      { id: "task-count", statement: "count == len(tasks)" },
    ],
    clean: {
      tasks: [{ status: "todo" }, { status: "done" }],
      allowed_statuses: ["todo", "done"],
      count: 2,
    },
    buggy: {
      tasks: [{ status: "todo" }, { status: "blocked" }],
      allowed_statuses: ["todo", "done"],
      count: 3,
    },
  },
  {
    id: "auth-admin",
    entity: "user",
    contracts: [
      {
        id: "auth-protected-role",
        statement: "protected_visible implies session_role in allowed_roles",
      },
      { id: "auth-admin-count", statement: "admin_count <= user_count" },
    ],
    clean: {
      protected_visible: true,
      session_role: "admin",
      allowed_roles: ["user", "admin"],
      admin_count: 1,
      user_count: 2,
    },
    buggy: {
      protected_visible: true,
      session_role: "guest",
      allowed_roles: ["user", "admin"],
      admin_count: 3,
      user_count: 2,
    },
  },
];

function scalarType(value: DataValue): string {
  assert(value !== undefined, "scalar type value must exist");
  assert(typeof value !== "function" && typeof value !== "symbol", "scalar type data valid");
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return "collection";
  return "string";
}

function extractorForValue(name: string, value: DataValue): SymbolExtractor {
  assert(name.length > 0, "extractor name must be present");
  assert(name.length <= 200, "extractor name must be bounded");
  const selector = `[data-sym="${name}"]`;
  if (Array.isArray(value)) {
    const first = value[0];
    if (first !== null && first !== undefined && typeof first === "object" &&
      !Array.isArray(first)) {
      const fields: Record<string, SymbolExtractor> = {};
      for (const [field, sample] of Object.entries(first).slice(0, 16)) {
        fields[field] = {
          from: "dom",
          selector: `[data-f="${field}"]`,
          type: scalarType(sample as DataValue) as SymbolExtractor["type"],
        };
      }
      return { from: "dom", selector: `${selector} .item`, type: "collection", fields };
    }
    return {
      from: "dom",
      selector,
      type: "collection",
      fields: {},
    };
  }
  return {
    from: "dom",
    selector,
    type: scalarType(value) as SymbolExtractor["type"],
      fields: {},
  } as SymbolExtractor;
}

function extractorsForState(
  state: Readonly<Record<string, DataValue>>,
): Record<string, SymbolExtractor> {
  assert(state !== null && typeof state === "object", "extractor state must be an object");
  const extractors: Record<string, SymbolExtractor> = {};
  for (const [name, value] of Object.entries(state).slice(0, 64)) {
    extractors[name] = extractorForValue(name, value);
  }
  assert(Object.keys(extractors).length <= 64, "target extractors bounded");
  return extractors;
}

function escapeHtml(value: string): string {
  assert(typeof value === "string", "escape input must be text");
  assert(value.length >= 0, "escape input length must be non-negative");
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll("\"", "&quot;");
}

function renderValue(name: string, value: DataValue): string {
  assert(name.length > 0, "rendered symbol needs a name");
  assert(value !== undefined, "rendered symbol value must exist");
  if (Array.isArray(value)) {
    if (value.length > 0 && typeof value[0] === "object" && value[0] !== null &&
      !Array.isArray(value[0])) {
      const items = value.slice(0, 64).map((item) => {
        const record = item as Record<string, DataValue>;
        const fields = Object.entries(record).slice(0, 16).map(([field, fieldValue]) =>
          `<span data-f="${escapeHtml(field)}">${escapeHtml(String(fieldValue))}</span>`
        ).join("");
        return `<div class="item">${fields}</div>`;
      }).join("");
      return `<div data-sym="${escapeHtml(name)}">${items}</div>`;
    }
    return value.slice(0, 64).map((item) =>
      `<span data-sym="${escapeHtml(name)}">${escapeHtml(String(item))}</span>`
    ).join("");
  }
  return `<span data-sym="${escapeHtml(name)}">${escapeHtml(String(value))}</span>`;
}

function renderPage(state: Readonly<Record<string, DataValue>>): string {
  assert(state !== null && typeof state === "object", "rendered page needs state");
  assert(Object.keys(state).length <= 64, "rendered page state must be bounded");
  const body = Object.entries(state).slice(0, 64)
    .map(([name, value]) => renderValue(name, value)).join("\n");
  return `<!doctype html><html><head><title>Calibration target</title></head>` +
    `<body><main>${body}</main></body></html>`;
}

function targetProfile(archetype: TargetArchetype, state: Readonly<Record<string, DataValue>>) {
  assert(archetype.id.length > 0, "target archetype needs an id");
  assert(state !== null && typeof state === "object", "target profile needs state");
  return parseInvariantProfile({
    version: 1,
    id: `target-calibration-${archetype.id}`,
    revision: "1",
    domainPriors: {
      entities: [{ id: archetype.entity, name: archetype.entity }],
    },
    extractors: extractorsForState(state),
    contracts: archetype.contracts.map((contract) => ({
      id: contract.id,
      provenance: "user_contract" as const,
      statement: contract.statement,
      oracle: {
        kind: "expression" as const,
        compare: "boolean_true" as const,
        tolerance: 0.01,
      },
    })),
  });
}

function coreEvidence(archetype: TargetArchetype, url: string, snapshot: {
  readonly title: string;
  readonly elements: readonly { readonly ref: string; readonly role: string;
    readonly label: string; readonly detail: string }[];
  readonly text: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly layout?: readonly string[];
  readonly symbols?: Readonly<Record<string, DataValue>>;
}) {
  assert(archetype.id.length > 0, "core evidence needs archetype id");
  assert(url.length > 0, "core evidence needs target URL");
  return {
    targetId: archetype.id,
    targetName: archetype.id,
    targetDescription: "Local HTTP calibration target",
    targetUrl: url,
    instruction: "Evaluate derived invariants on the rendered target.",
    hasShell: false,
    snapshot: {
      url,
      title: snapshot.title,
      elements: snapshot.elements.map((element) => ({ ...element })),
      text: snapshot.text,
      viewport: snapshot.viewport ?? null,
      layoutWarnings: [...(snapshot.layout ?? [])],
      symbols: { ...(snapshot.symbols ?? {}) },
    },
  };
}

interface PageRunResult {
  readonly invariants: readonly Invariant[];
  readonly falsifiedIds: readonly string[];
  readonly contractIds: ReadonlySet<string>;
  readonly snapshotSymbols: Readonly<Record<string, DataValue>>;
  readonly profileId: string;
  readonly profileRevision: string;
  readonly profileHash: string;
}

function combinedExtractors(
  archetypes: readonly TargetArchetype[],
): Record<string, SymbolExtractor> {
  assert(archetypes.length <= 16, "combined extractor archetypes must be bounded");
  const extractors: Record<string, SymbolExtractor> = {};
  for (const archetype of archetypes) {
    for (const [name, value] of Object.entries(archetype.clean)) {
      if (extractors[name] !== undefined) continue;
      if (Object.keys(extractors).length >= 128) break;
      extractors[name] = extractorForValue(name, value);
    }
  }
  assert(Object.keys(extractors).length <= 128, "combined target extractors bounded");
  return extractors;
}


function evaluateSnapshot(
  archetype: TargetArchetype,
  url: string,
  snapshot: {
    readonly title: string;
    readonly elements: readonly { readonly ref: string; readonly role: string;
      readonly label: string; readonly detail: string }[];
    readonly text: string;
    readonly viewport?: { readonly width: number; readonly height: number };
    readonly layout?: readonly string[];
    readonly symbols?: Readonly<Record<string, DataValue>>;
  },
): PageRunResult {
  assert(archetype.id.length > 0, "snapshot evaluation needs archetype id");
  assert(url.length > 0, "snapshot evaluation needs URL");
  const state = Object.keys(archetype.clean).length > 0 ? archetype.clean : archetype.buggy;
  const profile = targetProfile(archetype, state);
  const hash = hashInvariantProfile(profile);
  const evidence = coreEvidence(archetype, url, snapshot);
  const model = buildBlackBoxModel(evidence, profile, {
    id: profile.id,
    revision: profile.revision,
    hash,
  });
  const derived = deriveInvariantCandidates({
    model,
    arm: "black-box",
    brief: "",
    instruction: evidence.instruction,
    profile,
    profileHash: hash,
  });
  const validated = validateInvariants(derived, { model, arm: "black-box" }).accepted;
  const evaluation = evaluateInvariants(validated, {
    observations: [observationFromSymbols({ ...(snapshot.symbols ?? {}) })],
  });
  const falsified = evaluation.filter((item) => item.status === "falsified")
    .map((item) => item.invariantId);
  const contractIds = new Set(validated.filter((invariant) =>
    invariant.templateId === "profile.contract"
  ).map((invariant) => invariant.id));
  return {
    invariants: validated,
    falsifiedIds: falsified,
    contractIds,
    snapshotSymbols: { ...(snapshot.symbols ?? {}) },
    profileId: profile.id,
    profileRevision: profile.revision,
    profileHash: hash,
  };
}

async function capturePage(
  browser: BrowserDriver,
  archetype: TargetArchetype,
  variant: "clean" | "buggy",
  url: string,
  stepSeq: number,
  initial: { readonly url: string; readonly snapshot: {
    readonly title: string;
    readonly elements: readonly { readonly ref: string; readonly role: string;
      readonly label: string; readonly detail: string }[];
    readonly text: string;
    readonly viewport?: { readonly width: number; readonly height: number };
    readonly layout?: readonly string[];
    readonly symbols?: Readonly<Record<string, DataValue>>;
  } } | null,
): Promise<PageRunResult> {
  assert(archetype.id.length > 0, "target page needs archetype id");
  assert(url.length > 0, "target page URL must be present");
  if (initial !== null && initial.url === url) {
    return evaluateSnapshot(archetype, url, initial.snapshot);
  }
  const outcome = await browser.execute("navigate", { url }, stepSeq);
  if (!outcome.ok || outcome.snapshot === null) {
    throw new Error(`navigation failed for ${archetype.id} ${variant}: ${outcome.error ?? ""}`);
  }
  return evaluateSnapshot(archetype, url, outcome.snapshot);
}

function round(value: number): number {
  assert(typeof value === "number", "rounding input must be numeric");
  assert(Number.isFinite(value), "rounding input must be finite");
  return Math.round(value * 10_000) / 10_000;
}

function aggregateArea(
  archetype: TargetArchetype,
  clean: PageRunResult,
  buggy: PageRunResult,
  durationMs: number,
): TargetAreaResult {
  assert(archetype.id.length > 0, "aggregate area needs archetype id");
  assert(clean.contractIds.size <= 128, "area contract count must be bounded");
  const cleanFalsified = new Set(clean.falsifiedIds);
  const buggyFalsified = new Set(buggy.falsifiedIds);
  const contractIds = [...clean.contractIds];
  const hits = contractIds.filter((id) => buggyFalsified.has(id)).length;
  const missed = contractIds.filter((id) => !buggyFalsified.has(id)).length;
  const cleanContractFalsePositives = contractIds.filter((id) => cleanFalsified.has(id)).length;
  const defaultTemplateFalsePositives = clean.invariants.filter((invariant) =>
    invariant.templateId !== "profile.contract" && cleanFalsified.has(invariant.id)
  ).length;
  const precision = hits + cleanFalsified.size === 0
    ? 0
    : hits / (hits + cleanFalsified.size);
  const recall = contractIds.length === 0 ? 0 : hits / contractIds.length;
  const score = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const tokens = buggy.invariants.reduce((sum, invariant) => sum + invariant.cost.tokens, 0);
  assert(cleanContractFalsePositives + hits <= contractIds.length ||
    contractIds.length === 0, "area outcomes bounded");
  assert(clean.profileHash === buggy.profileHash, "area variants must share a profile");
  return {
    area: archetype.id,
    profileId: clean.profileId,
    profileRevision: clean.profileRevision,
    profileHash: clean.profileHash,
    contracts: contractIds.length,
    cleanFalsePositives: cleanFalsified.size,
    defaultTemplateFalsePositives,
    hits,
    falseNegatives: missed,
    precision: round(precision),
    recall: round(recall),
    score: round(score),
    estimatedTokenCost: tokens,
    tokenCostSource: "invariant_cost_sum",
    modelTokenCost: 0,
    durationMs: round(durationMs),
  };
}

function summarizeAreas(
  areas: readonly TargetAreaResult[],
  durationMs: number,
): TargetCalibrationReport {
  assert(Number.isFinite(durationMs) && durationMs >= 0, "calibration duration valid");
  assert(areas.length >= 1 && areas.length <= 16, "target calibration areas bounded");
  const totalContracts = areas.reduce((sum, area) => sum + area.contracts, 0);
  const totalHits = areas.reduce((sum, area) => sum + area.hits, 0);
  const totalCleanFalsePositives = areas.reduce((sum, area) => sum + area.cleanFalsePositives, 0);
  const precision = totalHits + totalCleanFalsePositives === 0
    ? 0
    : totalHits / (totalHits + totalCleanFalsePositives);
  const recall = totalContracts === 0 ? 0 : totalHits / totalContracts;
  const score = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return {
    version: 1,
    areas,
    totalContracts,
    totalHits,
    totalCleanFalsePositives,
    precision: round(precision),
    recall: round(recall),
    score: round(score),
    estimatedTokenCost: areas.reduce((sum, area) => sum + area.estimatedTokenCost, 0),
    tokenCostSource: "invariant_cost_sum",
    modelTokenCost: 0,
    durationMs: round(durationMs),
  };
}

export async function runInvariantTargetCalibration(
  selected: readonly TargetArchetype[] = TARGET_ARCHETYPES,
): Promise<TargetCalibrationReport> {
  assert(selected.length >= 1 && selected.length <= 16, "selected target archetypes bounded");
  if (!chromiumStatus().installed) {
    throw new Error(`Chromium is required: ${chromiumStatus().installCommand}`);
  }
  assert(chromiumStatus().installed, "target calibration requires Chromium");
  const started = performance.now();
  const root = mkdtempSync(join(tmpdir(), "replay-target-calibration-"));
  const byId = new Map(selected.map((archetype) => [archetype.id, archetype]));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      const match = /^\/app\/([a-z0-9-]+)\/(clean|buggy)$/.exec(url.pathname);
      const archetype = match?.[1] === undefined ? undefined : byId.get(match[1]);
      const variant = match?.[2] === "buggy" ? "buggy" : "clean";
      if (archetype === undefined) {
        return new Response("not found", { status: 404 });
      }
      const state = variant === "clean" ? archetype.clean : archetype.buggy;
      return new Response(renderPage(state), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });
  const first = selected[0];
  assert(first !== undefined, "selected archetypes must contain a first item");
  const firstUrl = `http://127.0.0.1:${server.port}/app/${first.id}/clean`;
  const browser = new BrowserDriver({
    targetUrl: firstUrl,
    sessionId: "s-targetcal-12345678",
    artifactsDir: root,
    recording: "fast",
    symbolExtractors: combinedExtractors(selected),
    onLog: () => {},
  });
  try {
    const initialSnapshot = await browser.launch();
    const initial = { url: initialSnapshot.url, snapshot: initialSnapshot };
    const areas: TargetAreaResult[] = [];
    let stepSeq = 1;
    for (const archetype of selected) {
      const areaStarted = performance.now();
      const base = `http://127.0.0.1:${server.port}/app/${archetype.id}`;
      const cleanUrl = `${base}/clean`;
      const buggyUrl = `${base}/buggy`;
      const clean = await capturePage(
        browser, archetype, "clean", cleanUrl, stepSeq, stepSeq === 1 ? initial : null,
      );
      stepSeq += 1;
      const buggy = await capturePage(browser, archetype, "buggy", buggyUrl, stepSeq, null);
      stepSeq += 1;
      areas.push(aggregateArea(archetype, clean, buggy, performance.now() - areaStarted));
    }
    return summarizeAreas(areas, performance.now() - started);
  } finally {
    await browser.close().catch(() => undefined);
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const report = await runInvariantTargetCalibration();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.totalCleanFalsePositives > 0 || report.recall < 1 ? 1 : 0);
}
