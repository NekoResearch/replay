import { assert } from "../../manifest.ts";
import {
  effectiveViewports,
  formatViewportPresets,
  type InvariantProfile,
} from "./profile.ts";
import type { Invariant } from "./invariant.ts";
import { isSourceDerived } from "./policy.ts";
import type { DiscoveryArm } from "../arms.ts";

export interface RenderOptions {
  readonly maxTasks?: number;
  readonly maxChars?: number;
  readonly arm?: DiscoveryArm;
}

const RENDER_TASKS_MAX = 32;
const RENDER_CHARS_MAX = 8_000;
const RESPONSIVE_PROMPT_MAX = 1_200;

function invariantLine(invariant: Invariant): string {
  assert(invariant.id.length > 0, "rendering needs invariant id");
  const text = `- [${invariant.id}] (${invariant.kind}, ${invariant.provenance}, ` +
    `${invariant.confidence}) ${invariant.statement}`;
  assert(text.length <= 900, "rendered invariant line must stay bounded");
  return text;
}

function probeLine(invariant: Invariant): string {
  assert(invariant.id.length > 0, "probe rendering needs invariant id");
  const probe = invariant.probe;
  const navigate = probe.navigate === null ? "" : ` via ${probe.navigate}`;
  const actions = probe.actions.slice(0, 4).map((action) => action.kind).join(", ");
  const text = `  Probe${navigate}: ${probe.strategy} Actions: ${actions}.`;
  assert(text.length <= 500, "rendered probe line must stay bounded");
  return text;
}

function oracleLine(invariant: Invariant): string {
  assert(invariant.id.length > 0, "oracle rendering needs invariant id");
  const oracle = invariant.oracle;
  let detail: string;
  if (oracle.kind === "detector") detail = `detector ${oracle.detector}`;
  else if (oracle.kind === "layout_issue") {
    detail = oracle.warning === null ? "layout_issue" : `layout_issue "${oracle.warning}"`;
  } else if (oracle.kind === "temporal") {
    detail = `temporal expression tolerance ${oracle.tolerance ?? "none"}`;
  } else if (oracle.kind === "expression") {
    detail = `expression tolerance ${oracle.tolerance ?? "none"}`;
  } else detail = `legacy oracle ${oracle.legacyKind}`;
  const text = `  Oracle: ${detail}.`;
  assert(text.length <= 300, "rendered oracle line must stay bounded");
  return text;
}

function renderPriority(invariant: Invariant): number {
  assert(invariant.id.length > 0, "render priority needs invariant id");
  if (invariant.provenance === "user_contract" || invariant.provenance === "brief") return 5;
  if (invariant.provenance === "source" || invariant.provenance === "diff" ||
    invariant.provenance === "database" || invariant.provenance === "schema") return 4;
  if (invariant.provenance === "profile" || invariant.provenance === "external_spec") return 3;
  if (invariant.provenance === "trace") return 1;
  return 2;
}

export function renderInvariantTasks(
  invariants: readonly Invariant[],
  options: RenderOptions = {},
): string[] {
  assert(Array.isArray(invariants), "render needs invariant array");
  assert(invariants.length <= 256, "render invariants must be bounded");
  const maxTasks = Math.min(RENDER_TASKS_MAX, Math.max(1, options.maxTasks ?? RENDER_TASKS_MAX));
  const maxChars = Math.min(RENDER_CHARS_MAX, Math.max(500, options.maxChars ?? RENDER_CHARS_MAX));
  const lines: string[] = [
    "Target-derived invariants (apply only those matching observed capabilities and symbols):",
  ];
  let chars = lines[0]?.length ?? 0;
  let rendered = 0;
  const ordered = [...invariants].sort((left, right) =>
    renderPriority(right) - renderPriority(left) || left.id.localeCompare(right.id)
  );
  for (const invariant of ordered) {
    if (rendered >= maxTasks) break;
    if (invariant.validationStatus === "falsified" ||
      invariant.validationStatus === "quarantined") continue;
    if (options.arm !== undefined && options.arm === "black-box" &&
      isSourceDerived(invariant.provenance)) {
      continue;
    }
    const block = [invariantLine(invariant), probeLine(invariant), oracleLine(invariant)];
    const blockChars = block.reduce((sum, line) => sum + line.length + 1, 0);
    if (chars + blockChars > maxChars) break;
    lines.push(...block);
    chars += blockChars;
    rendered += 1;
  }
  const text = lines.join("\n");
  assert(text.length <= RENDER_CHARS_MAX, "rendered invariant tasks must stay bounded");
  assert(rendered <= maxTasks, "rendered task count must stay bounded");
  return lines;
}

export function renderResponsivePromptLines(profile: InvariantProfile): string[] {
  assert(profile.version === 1, "responsive rendering needs profile");
  return renderResponsivePromptLinesForViewports(effectiveViewports(profile));
}

export function renderResponsivePromptLinesForViewports(
  viewports: readonly { readonly label: string; readonly width: number; readonly height: number }[],
): string[] {
  assert(viewports.length >= 1, "responsive rendering needs viewports");
  const presets = formatViewportPresets(viewports.map((viewport) => ({
    label: viewport.label,
    width: viewport.width,
    height: viewport.height,
  })));
  const lines = [
    "Responsive testing:",
    `- Use resize(width, height) with these viewport presets: ${presets}.`,
    "- Snapshot each width and inspect LAYOUT WARNINGS for clipping, overlap or overflow.",
    "- Confirm a layout defect with oracle kind layout_issue and a warning substring.",
  ];
  const text = lines.join("\n");
  assert(text.length > 0 && text.length <= RESPONSIVE_PROMPT_MAX, "responsive prompt bounded");
  return lines;
}

export function renderBoundaryGuidance(invariants: readonly Invariant[]): string[] {
  assert(invariants.length <= 256, "boundary guidance needs bounded invariants");
  const field = invariants.some((invariant) => invariant.kind === "field");
  const operation = invariants.some((invariant) => invariant.kind === "operation" ||
    invariant.kind === "transition");
  const collection = invariants.some((invariant) => invariant.kind === "collection" ||
    invariant.kind === "metamorphic");
  const lines = [
    "Probe guidance:",
    "- Exercise each applicable invariant and record only observed runtime behavior.",
  ];
  if (field) {
    lines.push("- For form fields, probe empty, invalid, boundary and duplicate values.");
  }
  if (operation) {
    lines.push("- For operations, probe repeated submit and stale or deleted records.");
  }
  if (collection) {
    lines.push("- For lists and queries, probe count, sort, filter and pagination relations.");
  }
  lines.push("- If an observed behavior is not represented by a finding, leave it in coverage.");
  assert(lines.length >= 2 && lines.length <= 7, "boundary guidance bounded");
  return lines;
}

export function renderOracleTemplateLines(guides: readonly {
  readonly id: string;
  readonly oracleKinds: string;
  readonly description: string;
}[]): string[] {
  assert(guides.length >= 1 && guides.length <= 32, "oracle guide list must be bounded");
  const lines = ["Typed oracle templates (use the closest template when choosing an oracle):"];
  for (const guide of guides) {
    lines.push(`- ${guide.id}: ${guide.description} Oracle: ${guide.oracleKinds}.`);
  }
  const text = lines.join("\n");
  assert(text.length <= 4_000, "rendered oracle templates must stay bounded");
  return lines;
}

export function renderInvariantCoverageSummary(invariants: readonly Invariant[]): string {
  assert(invariants.length <= 256, "coverage summary needs bounded invariants");
  const counts = { held: 0, planned: 0, untested: 0, falsified: 0, quarantined: 0 };
  for (const invariant of invariants) counts[invariant.validationStatus] += 1;
  const text = `invariants=${invariants.length} held=${counts.held} planned=${counts.planned} ` +
    `untested=${counts.untested} falsified=${counts.falsified} ` +
    `quarantined=${counts.quarantined}`;
  assert(text.length <= 300, "coverage summary must be bounded");
  return text;
}
