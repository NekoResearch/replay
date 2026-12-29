import { z } from "zod";
import { assert } from "../manifest.ts";
import type { BrowserSnapshot } from "./browser-snapshot.ts";
import {
  buildBlackBoxModel,
  deriveInvariantCandidates,
  profileExtractors,
} from "./invariants/derivation.ts";
import {
  effectiveViewports,
  defaultInvariantProfile,
  type InvariantProfile,
  type ProfileViewport,
} from "./invariants/profile.ts";
import {
  BUILTIN_TEMPLATES,
  legacyOracleTemplates,
  type InvariantTemplate,
} from "./invariants/templates.ts";
import type { Invariant } from "./invariants/invariant.ts";
import type { SoftwareModel } from "./invariants/model.ts";
import type { DiscoveryArm } from "./arms.ts";
import { validateInvariants } from "./invariants/validation.ts";
import { filterInvariantsForArm } from "./invariants/policy.ts";
import {
  renderBoundaryGuidance,
  renderInvariantTasks,
  renderOracleTemplateLines,
  renderResponsivePromptLinesForViewports,
} from "./invariants/render.ts";

export type DiscoveryOracleTemplate =
  | "load_clean"
  | "created_record_appears"
  | "deleted_record_absent"
  | "reload_persists"
  | "validation_error"
  | "navigation_ok"
  | "auth_boundary"
  | "repeated_submit_no_duplicate"
  | "api_contract"
  | "responsive_layout"
  | "custom_observed";

export const DISCOVERY_ORACLE_TEMPLATES: readonly DiscoveryOracleTemplate[] =
  legacyOracleTemplates() as readonly DiscoveryOracleTemplate[];

export interface OracleTemplateGuide {
  readonly id: DiscoveryOracleTemplate;
  readonly oracleKinds: string;
  readonly description: string;
}

function sortedUnique<T extends string>(items: readonly T[]): T[] {
  assert(Array.isArray(items), "unique projection needs an array");
  const output: T[] = [];
  for (const item of items) if (!output.includes(item)) output.push(item);
  assert(output.length <= items.length, "dedupe cannot grow list");
  return output;
}

function oracleKindsFor(templates: readonly InvariantTemplate[]): string {
  assert(templates.length >= 1, "oracle guide needs at least one template");
  const kinds = sortedUnique(templates.map((template) => template.oracleKind));
  if (kinds.includes("detector")) return "detector";
  if (kinds.includes("layout_issue")) return "layout_issue, detector, text_present, http_status";
  if (kinds.includes("temporal")) {
    return "text_present, text_absent, http_status, http_json_equals, layout_issue, detector";
  }
  return "text_present, text_absent, url_contains, http_status, http_json_equals, " +
    "shell_stdout_contains, persists_after_reload, detector";
}

function oracleGuideFor(id: DiscoveryOracleTemplate): OracleTemplateGuide {
  assert(id.length > 0, "oracle guide needs id");
  const related = BUILTIN_TEMPLATES.filter((template) => template.legacyOracleTemplate === id);
  const descriptions = related.slice(0, 2).map((template) => template.statement
    .replaceAll("{subject}", "target")
    .slice(0, 100));
  const description = descriptions.length > 0
    ? descriptions.join(" ")
    : "Observed behavior uses another typed oracle from the schema.";
  const guide: OracleTemplateGuide = {
    id,
    oracleKinds: related.length > 0 ? oracleKindsFor(related) : "any typed oracle kind",
    description,
  };
  assert(guide.description.length <= 240, "oracle guide description bounded");
  return guide;
}

export const DISCOVERY_ORACLE_LIBRARY: readonly OracleTemplateGuide[] =
  DISCOVERY_ORACLE_TEMPLATES.map(oracleGuideFor);

export interface DiscoveryElement {
  readonly ref: string;
  readonly role: string;
  readonly label: string;
}

export interface DiscoveryInventory {
  readonly total: number;
  readonly links: number;
  readonly buttons: number;
  readonly inputs: number;
  readonly selects: number;
  readonly checkboxes: number;
  readonly elements: readonly DiscoveryElement[];
}

export interface DiscoveryCheck {
  readonly id: string;
  readonly goal: string;
  readonly template: DiscoveryOracleTemplate;
  readonly symbols: readonly string[];
  readonly steps: readonly string[];
  readonly priority: number;
}

export interface DiscoveryPlan {
  readonly version: 1;
  readonly checks: readonly DiscoveryCheck[];
}

export interface DiscoveryPrepass {
  readonly version: 1;
  readonly targetUrl: string;
  readonly title: string;
  readonly inventory: DiscoveryInventory;
  readonly checklist: readonly DiscoveryCheck[];
  readonly invariants: readonly Invariant[];
  readonly model: SoftwareModel;
  readonly oracleTemplates: readonly OracleTemplateGuide[];
  readonly shellAvailable: boolean;
  readonly responsive: boolean;
  readonly profileHash: string | null;
  readonly viewports: readonly ProfileViewport[];
  readonly arm: DiscoveryArm;
}

export interface DiscoveryPrepassInput {
  readonly targetUrl: string;
  readonly targetDescription: string | null;
  readonly snapshot: BrowserSnapshot;
  readonly hasShell: boolean;
  readonly instruction?: string;
  readonly profile?: InvariantProfile;
  readonly profileHash?: string | null;
  readonly targetName?: string | null;
  readonly model?: SoftwareModel;
  readonly invariants?: readonly Invariant[];
  readonly arm?: DiscoveryArm;
}

const RESPONSIVE_PATTERN = /\b(desktop|tablet|mobile|responsive|widths?|css pixels?)\b/i;
const MAX_CHECKLIST_CHECKS = 5;
const MAX_PLAN_CHECKS = 5;
const MAX_PLAN_STEPS = 10;
const MAX_PLAN_SYMBOLS = 8;
const MAX_INVENTORY_ELEMENTS = 30;
const MAX_SYMBOL_CHARS = 120;
const MAX_STEP_CHARS = 200;
const MAX_GOAL_CHARS = 200;
const MAX_ID_CHARS = 40;
const MAX_PREPASS_ELEMENTS = 500;
const CHECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

const discoveryCheckSchema = z
  .object({
    id: z.string().min(1).max(MAX_ID_CHARS).regex(CHECK_ID_PATTERN),
    goal: z.string().min(1).max(MAX_GOAL_CHARS),
    template: z.enum(DISCOVERY_ORACLE_TEMPLATES as [DiscoveryOracleTemplate,
      ...DiscoveryOracleTemplate[]]),
    symbols: z.array(z.string().min(1).max(MAX_SYMBOL_CHARS)).max(MAX_PLAN_SYMBOLS),
    steps: z.array(z.string().min(1).max(MAX_STEP_CHARS)).min(1).max(MAX_PLAN_STEPS),
    priority: z.number().int().min(1).max(5),
  })
  .strict();

export const discoveryPlanSchema = z
  .object({
    checks: z.array(discoveryCheckSchema).min(1).max(MAX_PLAN_CHECKS),
  })
  .strict();

function truncateText(value: string, limit: number): string {
  assert(limit > 0, "discovery truncate limit must be positive");
  const text = value.replace(/\s+/g, " ").trim();
  const result = text.length > limit ? text.slice(0, limit) : text;
  assert(result.length <= limit, "truncated discovery text must stay bounded");
  return result;
}

function isLinkRole(role: string): boolean {
  return role.includes("link");
}

function isButtonRole(role: string): boolean {
  return role.includes("button") || role.includes("menuitem") || role.includes("tab");
}

function isInputRole(role: string): boolean {
  return role.includes("textbox") || role.includes("searchbox") || role.includes("input");
}

function isSelectRole(role: string): boolean {
  return role.includes("combobox") || role.includes("listbox") || role.includes("select");
}

function isCheckboxRole(role: string): boolean {
  return role.includes("checkbox") || role.includes("radio") || role.includes("switch");
}

function inventoryElements(snapshot: BrowserSnapshot): DiscoveryElement[] {
  assert(snapshot.elements.length <= MAX_PREPASS_ELEMENTS, "snapshot elements must stay bounded");
  const elements: DiscoveryElement[] = [];
  for (const element of snapshot.elements.slice(0, MAX_INVENTORY_ELEMENTS)) {
    elements.push({
      ref: truncateText(element.ref, 40),
      role: truncateText(element.role, 40),
      label: truncateText(element.label, 80),
    });
  }
  assert(elements.length <= MAX_INVENTORY_ELEMENTS, "inventory elements bounded");
  return elements;
}

function buildInventory(snapshot: BrowserSnapshot): DiscoveryInventory {
  assert(snapshot.elements.length <= MAX_PREPASS_ELEMENTS, "snapshot element bound");
  let links = 0;
  let buttons = 0;
  let inputs = 0;
  let selects = 0;
  let checkboxes = 0;
  for (const element of snapshot.elements) {
    const role = element.role.toLowerCase();
    if (isLinkRole(role)) links += 1;
    if (isButtonRole(role)) buttons += 1;
    if (isInputRole(role)) inputs += 1;
    if (isSelectRole(role)) selects += 1;
    if (isCheckboxRole(role)) checkboxes += 1;
  }
  const elements = inventoryElements(snapshot);
  const inventory: DiscoveryInventory = {
    total: snapshot.elements.length,
    links,
    buttons,
    inputs,
    selects,
    checkboxes,
    elements,
  };
  assert(inventory.total >= elements.length, "inventory count covers elements");
  assert(inventory.elements.length <= MAX_INVENTORY_ELEMENTS, "inventory bounded");
  return inventory;
}

function symbolFor(snapshot: BrowserSnapshot, predicate: (role: string) => boolean): string[] {
  assert(snapshot.elements.length <= MAX_PREPASS_ELEMENTS, "symbol scan needs bounded elements");
  const symbols: string[] = [];
  for (const element of snapshot.elements) {
    const role = element.role.toLowerCase();
    if (!predicate(role)) continue;
    const label = truncateText(element.label, 60);
    const symbol = truncateText(`${element.ref} ${element.role} ${label}`, MAX_SYMBOL_CHARS);
    symbols.push(symbol);
    if (symbols.length >= 4) break;
  }
  assert(symbols.length <= 4, "control symbols must stay bounded");
  return symbols;
}

function invariantForTemplate(
  invariants: readonly Invariant[],
  templateId: string,
): Invariant | null {
  assert(templateId.length > 0, "checklist lookup needs template id");
  const found = invariants.find((invariant) => invariant.templateId === templateId);
  assert(found === undefined || found.id.length > 0, "found invariant must have id");
  return found ?? null;
}

function invariantForLegacy(
  invariants: readonly Invariant[],
  legacy: DiscoveryOracleTemplate,
): Invariant | null {
  assert(legacy.length > 0, "checklist lookup needs legacy template");
  const found = invariants.find((invariant) => {
    const template = BUILTIN_TEMPLATES.find((item) => item.id === invariant.templateId);
    return template?.legacyOracleTemplate === legacy;
  });
  return found ?? null;
}

function symbolsForCheck(
  snapshot: BrowserSnapshot,
  template: DiscoveryOracleTemplate,
  invariant: Invariant | null,
): string[] {
  assert(template.length > 0, "check symbols need template");
  if (invariant !== null && invariant.symbols.length > 0) {
    const symbols = invariant.symbols.slice(0, MAX_PLAN_SYMBOLS).map((symbol) =>
      truncateText(symbol, MAX_SYMBOL_CHARS)
    );
    assert(symbols.length <= MAX_PLAN_SYMBOLS, "invariant symbols bounded");
    return symbols;
  }
  if (template === "responsive_layout") {
    return ["resize", "LAYOUT WARNINGS"];
  }
  if (template === "auth_boundary" || template === "validation_error") {
    const inputs = symbolFor(snapshot, isInputRole);
    return inputs.length > 0 ? inputs : [truncateText("Sign In", MAX_SYMBOL_CHARS)];
  }
  if (template === "created_record_appears") {
    const merged = [
      ...symbolFor(snapshot, isInputRole).slice(0, 2),
      ...symbolFor(snapshot, isButtonRole).slice(0, 2),
    ];
    if (merged.length === 0) {
      merged.push(truncateText(`page: ${snapshot.title || snapshot.url}`, MAX_SYMBOL_CHARS));
    }
    return merged.slice(0, MAX_PLAN_SYMBOLS);
  }
  if (template === "navigation_ok") {
    const links = symbolFor(snapshot, isLinkRole);
    return links.length > 0 ? links : ["navigation"];
  }
  if (template === "api_contract") {
    return ["shell"];
  }
  return [truncateText(`page: ${snapshot.title || snapshot.url}`, MAX_SYMBOL_CHARS)];
}

function stepsForCheck(invariant: Invariant | null, template: DiscoveryOracleTemplate): string[] {
  assert(template.length > 0, "check steps need template");
  if (invariant === null) {
    return ["Observe the relevant state and compare it with the expected invariant."];
  }
  const steps: string[] = [];
  if (invariant.probe.navigate !== null) {
    steps.push(truncateText(`Open ${invariant.probe.navigate}.`, MAX_STEP_CHARS));
  }
  for (const action of invariant.probe.actions.slice(0, 4)) {
    const detail = action.target ?? action.value ?? "";
    const text = detail.length > 0
      ? `Perform ${action.kind} on ${detail}.`
      : `Perform ${action.kind}.`;
    steps.push(truncateText(text, MAX_STEP_CHARS));
  }
  if (steps.length === 0) {
    steps.push(truncateText(`Check ${invariant.statement}`, MAX_STEP_CHARS));
  }
  if (steps.length < MAX_PLAN_STEPS) {
    steps.push(truncateText(`Verify: ${invariant.statement}`, MAX_STEP_CHARS));
  }
  assert(steps.length >= 1 && steps.length <= MAX_PLAN_STEPS, "generated steps bounded");
  return steps;
}

function makeCheck(
  id: string,
  template: DiscoveryOracleTemplate,
  snapshot: BrowserSnapshot,
  invariant: Invariant | null,
  priority: number,
  goalOverride?: string,
): DiscoveryCheck {
  assert(id.length > 0 && priority >= 1 && priority <= 5, "check identity must be bounded");
  const goal = truncateText(
    goalOverride ?? invariant?.statement ?? `Check ${template}.`,
    MAX_GOAL_CHARS,
  );
  const check: DiscoveryCheck = {
    id: truncateText(id, MAX_ID_CHARS),
    goal,
    template,
    symbols: symbolsForCheck(snapshot, template, invariant),
    steps: stepsForCheck(invariant, template),
    priority,
  };
  assert(check.template === template, "check template must round-trip");
  return check;
}

function pushCheck(checks: DiscoveryCheck[], check: DiscoveryCheck): void {
  assert(checks.length <= MAX_CHECKLIST_CHECKS, "checklist must stay bounded");
  if (checks.length >= MAX_CHECKLIST_CHECKS) return;
  if (checks.some((existing) => existing.template === check.template)) return;
  checks.push(check);
  assert(checks.length <= MAX_CHECKLIST_CHECKS, "pushed checklist check must fit");
}

function checklistFor(
  snapshot: BrowserSnapshot,
  invariants: readonly Invariant[],
  responsive: boolean,
  hasShell: boolean,
  prepassProfile: InvariantProfile,
): DiscoveryCheck[] {
  assert(invariants.length <= 256, "checklist invariants bounded");
  const checks: DiscoveryCheck[] = [];
  const load = invariantForTemplate(invariants, "implicit_runtime.page_error") ??
    invariantForTemplate(invariants, "implicit_runtime.console_error") ??
    invariantForLegacy(invariants, "load_clean");
  pushCheck(checks, makeCheck("load-clean", "load_clean", snapshot, load, 1));
  const auth = invariantForTemplate(invariants, "role_security.protected_route_auth") ??
    invariantForLegacy(invariants, "auth_boundary");
  if (auth !== null) {
    pushCheck(checks, makeCheck("auth-boundary", "auth_boundary", snapshot, auth, 2));
  }
  const primary = invariantForLegacy(invariants, "created_record_appears") ??
    invariantForTemplate(invariants, "operation.create_appears") ??
    invariantForTemplate(invariants, "operation.navigation_ok");
  if (primary !== null) {
    pushCheck(checks, makeCheck("primary-flow", "created_record_appears", snapshot, primary, 2));
  }
  const validation = invariantForLegacy(invariants, "validation_error") ??
    invariantForTemplate(invariants, "field.required") ??
    invariantForTemplate(invariants, "field.format");
  if (validation !== null) {
    pushCheck(checks, makeCheck("invalid-input", "validation_error", snapshot, validation, 3));
  }
  if (responsive) {
    const layout = invariantForTemplate(invariants, "visual_layout.element_within_viewport") ??
      invariantForLegacy(invariants, "responsive_layout");
    pushCheck(checks, makeCheck("responsive-layout", "responsive_layout", snapshot, layout, 3));
  }
  const reload = invariantForLegacy(invariants, "reload_persists");
  if (reload !== null) {
    pushCheck(checks, makeCheck("reload-state", "reload_persists", snapshot, reload, 4));
  }
  const navigation = invariantForTemplate(invariants, "operation.navigation_ok") ??
    invariantForLegacy(invariants, "navigation_ok");
  if (navigation !== null) {
    pushCheck(checks, makeCheck("navigation", "navigation_ok", snapshot, navigation, 4));
  }
  if (hasShell) {
    const api = invariantForTemplate(invariants, "differential.api_render") ??
      invariantForTemplate(invariants, "metamorphic.api_ui_agreement") ??
      invariantForLegacy(invariants, "api_contract");
    pushCheck(checks, makeCheck("api-contract", "api_contract", snapshot, api, 4));
  }
  const deduped = checks.slice(0, MAX_CHECKLIST_CHECKS);
  assert(deduped.length >= 1 && deduped.length <= MAX_CHECKLIST_CHECKS, "checklist bounded");
  assert(deduped[0]?.template === "load_clean", "checklist must start with load check");
  assert(prepassProfile.version === 1, "prepass profile must be valid");
  return deduped;
}

function snapshotEvidence(
  input: DiscoveryPrepassInput,
  inventory: DiscoveryInventory,
): {
  readonly targetId: string;
  readonly targetName: string;
  readonly targetDescription: string | null;
  readonly targetUrl: string;
  readonly instruction: string;
  readonly hasShell: boolean;
  readonly snapshot: {
    readonly url: string;
    readonly title: string;
    readonly elements: readonly { readonly ref: string; readonly role: string;
      readonly label: string; readonly detail: string }[];
    readonly text: string;
    readonly viewport: { readonly width: number; readonly height: number } | null;
    readonly layoutWarnings: readonly string[];
    readonly symbols: Readonly<Record<string, import("./invariants/expression.ts").DataValue>>;
  };
} {
  assert(inventory.total === input.snapshot.elements.length, "inventory must cover snapshot");
  return {
    targetId: truncateText(input.targetUrl, 80),
    targetName: input.targetName ?? input.snapshot.title ?? "Target",
    targetDescription: input.targetDescription,
    targetUrl: input.targetUrl,
    instruction: input.instruction ?? "",
    hasShell: input.hasShell,
    snapshot: {
      url: input.snapshot.url,
      title: input.snapshot.title,
      elements: input.snapshot.elements.map((element) => ({
        ref: element.ref,
        role: element.role,
        label: element.label,
        detail: element.detail,
      })),
      text: input.snapshot.text,
      viewport: input.snapshot.viewport ?? null,
      layoutWarnings: [...(input.snapshot.layout ?? [])],
      symbols: { ...(input.snapshot.symbols ?? {}) },
    },
  };
}

export function buildDiscoveryPrepass(input: DiscoveryPrepassInput): DiscoveryPrepass {
  assert(input.targetUrl.length > 0, "discovery prepass needs target URL");
  assert(input.snapshot.elements.length <= MAX_PREPASS_ELEMENTS, "prepass elements bounded");
  const inventory = buildInventory(input.snapshot);
  const profile = input.profile ?? defaultInvariantProfile();
  const profileHash = input.profileHash ?? null;
  const evidence = snapshotEvidence(input, inventory);
  const stamp = { id: profile.id, revision: profile.revision, hash: profileHash };
  const model = input.model ?? buildBlackBoxModel(evidence, profile, stamp);
  const brief = `${input.targetDescription ?? ""}\n${input.instruction ?? ""}`;
  const arm = input.arm ?? "black-box";
  const invariants = input.invariants === undefined
    ? validateInvariants(deriveInvariantCandidates({
      model,
      arm,
      brief,
      instruction: input.instruction ?? "",
      profile,
      profileHash,
    }), { model, arm }).accepted
    : filterInvariantsForArm(input.invariants, arm);
  const responsive = model.capabilities.some((capability) => capability.id === "responsive") ||
    RESPONSIVE_PATTERN.test(`${input.instruction ?? ""}\n${input.targetDescription ?? ""}`);
  const checklist = checklistFor(
    input.snapshot,
    invariants,
    responsive,
    input.hasShell,
    profile,
  );
  const prepass: DiscoveryPrepass = {
    version: 1,
    targetUrl: input.targetUrl,
    title: truncateText(input.snapshot.title, 120),
    inventory,
    checklist,
    invariants,
    model,
    oracleTemplates: [...DISCOVERY_ORACLE_LIBRARY],
    shellAvailable: input.hasShell,
    responsive,
    profileHash,
    viewports: effectiveViewports(profile),
    arm,
  };
  assert(prepass.checklist.length >= 1 && prepass.checklist.length <= MAX_CHECKLIST_CHECKS,
    "prepass checklist bounded");
  assert(prepass.invariants.length >= 1 && prepass.invariants.length <= 256,
    "prepass invariants bounded");
  assert(profileExtractors(profile) !== null, "prepass profile extractors must build");
  return prepass;
}

export function parseDiscoveryPlan(raw: unknown): DiscoveryPlan {
  const parsed = discoveryPlanSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = issue === undefined ? "invalid discovery plan" : issue.message;
    throw new Error(`invalid discovery plan: ${detail}`.slice(0, 300));
  }
  const ids = new Set<string>();
  for (const check of parsed.data.checks) {
    if (ids.has(check.id)) {
      throw new Error(`duplicate discovery check id: ${check.id}`);
    }
    ids.add(check.id);
  }
  const plan: DiscoveryPlan = {
    version: 1,
    checks: parsed.data.checks.map((check) => ({
      id: check.id,
      goal: check.goal,
      template: check.template as DiscoveryOracleTemplate,
      symbols: [...check.symbols],
      steps: [...check.steps],
      priority: check.priority,
    })),
  };
  assert(plan.version === 1, "discovery plan version must be one");
  assert(plan.checks.length >= 1 && plan.checks.length <= MAX_PLAN_CHECKS, "plan checks bounded");
  assert(plan.checks.every((check) => check.steps.length >= 1), "plan checks need steps");
  return plan;
}

export function parseDiscoveryPlanOrNull(raw: unknown): DiscoveryPlan | null {
  if (raw === null || raw === undefined) return null;
  try {
    return parseDiscoveryPlan(raw);
  } catch {
    return null;
  }
}

export function discoveryPromptLines(prepass: DiscoveryPrepass): string[] {
  assert(prepass.checklist.length <= MAX_CHECKLIST_CHECKS, "prepass prompt checklist bounded");
  const inv = prepass.inventory;
  const lines = [
    "",
    "DETERMINISTIC DISCOVERY PREPASS:",
    `Route: ${prepass.targetUrl}`,
    `Inventory: total=${inv.total} links=${inv.links} buttons=${inv.buttons} ` +
      `inputs=${inv.inputs} selects=${inv.selects} checkboxes=${inv.checkboxes}`,
    "Checklist:",
  ];
  for (const check of prepass.checklist) {
    lines.push(`- ${check.id} [${check.template}] ${check.goal}`);
  }
  lines.push(...renderInvariantTasks(prepass.invariants, {
    maxTasks: 24,
    maxChars: 6_000,
    arm: prepass.arm,
  }));
  lines.push(...renderOracleTemplateLines(prepass.oracleTemplates));
  if (prepass.responsive) {
    lines.push(...renderResponsivePromptLinesForViewports(prepass.viewports));
  }
  if (!prepass.shellAvailable) {
    lines.push(
      "- Shell oracles are unavailable in this session; use browser, HTTP, detector or " +
        "layout_issue oracles instead.",
    );
  }
  lines.push(
    "Discovery workflow:",
    "- First call submit_discovery_plan with 1 to 5 concrete checks derived from the prepass.",
    "- Do not call browser or shell tools until the plan is accepted.",
    "- Execute one planned check at a time and record the observed state transitions.",
    ...renderBoundaryGuidance(prepass.invariants),
    "- If a check exposes a bug, call propose_finding with a typed oracle matching the " +
      "observed failure immediately, then continue or finish when the plan is covered.",
    "- For a custom expression invariant, use oracle kind invariant_expression with its " +
      "invariantId and an expression asserting the observed failure condition.",
    "- If a flow is not relevant after inspecting the app, say so in finish's summary.",
  );
  const text = lines.join("\n");
  assert(text.length > 0 && text.length <= 12_000, "discovery prompt lines must stay bounded");
  return lines;
}
