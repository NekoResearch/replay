import { assert } from "../manifest.ts";
import type { BrowserSnapshot } from "./browser-snapshot.ts";
import type { Capability, SoftwareModel } from "./invariants/model.ts";
import type { InvariantProfile } from "./invariants/profile.ts";

export const PORTFOLIO_CAPABILITIES_MAX = 80;
export const PORTFOLIO_MISSIONS_MAX = 32;
export const PORTFOLIO_ROUTES_MAX = 40;
export const PORTFOLIO_CONTROLS_MAX = 16;
export const PORTFOLIO_STALL_TURNS_MAX = 6;
export const PORTFOLIO_STALL_MISSIONS_MAX = 3;
export const PORTFOLIO_COVERAGE_IDS_MAX = 128;

export type CapabilityCategory =
  | "navigation"
  | "form"
  | "operation"
  | "query"
  | "schema"
  | "dashboard"
  | "workflow"
  | "settings"
  | "role"
  | "responsive"
  | "api"
  | "runtime";
export type CapabilityConfidence = "low" | "medium" | "high";
export type CapabilitySource = "DOM" | "network" | "brief" | "invariant" | "profile";
export type MissionPriorityBand = "required" | "functional" | "data" | "error" | "visual";
export type MissionStatus = "pending" | "active" | "done" | "blocked" | "skipped";
export type MissionOutcome = "completed" | "blocked" | "no_yield" | "skipped";

export interface DiscoveredCapability {
  readonly id: string;
  readonly category: CapabilityCategory;
  readonly name: string;
  readonly route: string | null;
  readonly evidence: readonly string[];
  readonly confidence: CapabilityConfidence;
  readonly source: CapabilitySource;
  readonly controls: readonly string[];
  readonly prerequisites: readonly string[];
}

export interface CapabilityDiscoveryInput {
  readonly snapshot: BrowserSnapshot;
  readonly model?: SoftwareModel;
  readonly networkPaths?: readonly string[];
  readonly routes?: readonly string[];
  readonly roles?: readonly string[];
  readonly profile?: InvariantProfile;
  readonly hasShell?: boolean;
  readonly requiredClaims?: readonly string[];
}

export interface CapabilityDiscovery {
  readonly version: 1;
  readonly capabilities: readonly DiscoveredCapability[];
  readonly routes: readonly string[];
  readonly coverageIds: readonly string[];
}

export interface MissionTemplate {
  readonly id: string;
  readonly capabilityId: string;
  readonly category: CapabilityCategory;
  readonly band: MissionPriorityBand;
  readonly title: string;
  readonly objective: string;
  readonly prerequisites: readonly string[];
  readonly setup: readonly string[];
  readonly cleanup: readonly string[];
  readonly expectedSeconds: number;
  readonly steps: readonly string[];
}

export interface PlannedMission {
  readonly id: string;
  readonly templateId: string;
  readonly capabilityId: string;
  readonly category: CapabilityCategory;
  readonly band: MissionPriorityBand;
  readonly title: string;
  readonly objective: string;
  readonly prerequisites: readonly string[];
  readonly setup: readonly string[];
  readonly cleanup: readonly string[];
  readonly expectedSeconds: number;
  readonly steps: readonly string[];
  readonly expectedSeverityGain: number;
  readonly novelty: number;
  readonly uncertainty: number;
  readonly priority: number;
  readonly status: MissionStatus;
  readonly startedAtMs: number | null;
  readonly finishedAtMs: number | null;
  readonly candidateIds: readonly string[];
  readonly yieldScore: number;
  readonly stallCount: number;
}

export interface MissionPlannerState {
  readonly version: 1;
  readonly discovery: CapabilityDiscovery;
  readonly missions: readonly PlannedMission[];
  readonly activeMissionId: string | null;
  readonly completedCapabilityIds: readonly string[];
  readonly consecutiveNoYieldTurns: number;
  readonly consecutiveNoYieldMissions: number;
  readonly updatedAtMs: number;
}

export interface PortfolioOptions {
  readonly requiredClaims?: readonly string[];
  readonly regressionCount?: number;
  readonly maxMissions?: number;
  readonly nowMs?: number;
}

const BAND_ORDER: Readonly<Record<MissionPriorityBand, number>> = {
  required: 0,
  functional: 1,
  data: 2,
  error: 3,
  visual: 4,
};
const BAND_SEVERITY_GAIN: Readonly<Record<MissionPriorityBand, number>> = {
  required: 10,
  functional: 8,
  data: 7,
  error: 6,
  visual: 2,
};
const MAX_TEXT_SCAN_CHARS = 5_000;
const MAX_LABEL_CHARS = 120;

function scanText(snapshot: BrowserSnapshot): string {
  assert(snapshot.elements.length <= 500, "capability scan needs bounded elements");
  const labels = snapshot.elements.slice(0, 160)
    .map((element) => `${element.role} ${element.label} ${element.detail}`)
    .join(" ");
  const text = `${snapshot.title} ${labels} ${snapshot.text}`.slice(0, MAX_TEXT_SCAN_CHARS);
  assert(text.length <= MAX_TEXT_SCAN_CHARS, "capability scan text must stay bounded");
  return text.toLowerCase();
}

function routeOf(snapshot: BrowserSnapshot): string | null {
  assert(snapshot.url.length > 0, "capability discovery needs a URL");
  try {
    const parsed = new URL(snapshot.url);
    return `${parsed.pathname}${parsed.search}`.slice(0, 300);
  } catch {
    return null;
  }
}

function labelsFor(snapshot: BrowserSnapshot, pattern: RegExp): string[] {
  assert(pattern instanceof RegExp, "label pattern must be a RegExp");
  const labels: string[] = [];
  for (const element of snapshot.elements) {
    if (labels.length >= PORTFOLIO_CONTROLS_MAX) break;
    if (pattern.test(`${element.role} ${element.label}`.toLowerCase())) {
      labels.push(`${element.role}:${element.label}`.slice(0, MAX_LABEL_CHARS));
    }
  }
  return labels;
}

function addCapability(
  capabilities: readonly DiscoveredCapability[],
  candidate: Omit<DiscoveredCapability, "evidence" | "controls" | "prerequisites"> & {
    readonly evidence: readonly string[];
    readonly controls: readonly string[];
    readonly prerequisites?: readonly string[];
  },
): DiscoveredCapability[] {
  assert(candidate.id.length > 0 && candidate.id.length <= 120, "capability id bounded");
  if (capabilities.length >= PORTFOLIO_CAPABILITIES_MAX) {
    return [...capabilities];
  }
  const existing = capabilities.find((item) => item.id === candidate.id);
  if (existing !== undefined) {
    const evidence = [...new Set([...existing.evidence, ...candidate.evidence])].slice(0, 8);
    const controls = [...new Set([...existing.controls, ...candidate.controls])].slice(0, 8);
    const prerequisites = [
      ...new Set([...existing.prerequisites, ...(candidate.prerequisites ?? [])]),
    ].slice(0, 8);
    const merged: DiscoveredCapability = { ...existing, evidence, controls, prerequisites };
    return capabilities.map((item) => item.id === candidate.id ? merged : item);
  }
  return [...capabilities, { ...candidate, prerequisites: candidate.prerequisites ?? [] }];
}

function slug(value: string): string {
  assert(value.length > 0, "capability slug input required");
  const clean = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return (clean.length > 0 ? clean : "item").slice(0, 32);
}

function addPatternCapabilities(
  capabilities: readonly DiscoveredCapability[],
  snapshot: BrowserSnapshot,
  text: string,
  route: string | null,
  source: CapabilitySource,
): DiscoveredCapability[] {
  assert(text.length > 0, "pattern capability needs page text");
  let next = capabilities.map((item) => ({ ...item }));
  const rules: readonly {
    readonly id: string;
    readonly category: CapabilityCategory;
    readonly name: string;
    readonly pattern: RegExp;
    readonly controlPattern: RegExp;
  }[] = [
    { id: "operation.create", category: "operation", name: "Create or add record",
      pattern: /\b(create|new|add|save|submit|insert)\b/,
      controlPattern: /(button|link|textbox).*(create|new|add|save|submit)/ },
    { id: "operation.update", category: "operation", name: "Edit or update record",
      pattern: /\b(edit|update|modify|rename|save changes)\b/,
      controlPattern: /(button|link).*(edit|update|modify|rename)/ },
    { id: "operation.delete", category: "operation", name: "Delete or archive record",
      pattern: /\b(delete|remove|archive|trash|discard)\b/,
      controlPattern: /(button|link).*(delete|remove|archive)/ },
    { id: "query.filter", category: "query", name: "Filter and search data",
      pattern: /\b(filter|search|query|find|sort|order by|paginate|next page)\b/,
      controlPattern: /(textbox|combobox|button).*(search|filter|sort|query)/ },
    { id: "schema.data-model", category: "schema", name: "Data model or schema editing",
      pattern: /\b(data model|schema|object|entity|field|property|collection)\b/,
      controlPattern: /(button|link|tab).*(model|schema|object|field|property|entity)/ },
    { id: "dashboard.analytics", category: "dashboard", name: "Dashboard or analytics view",
      pattern: /\b(dashboard|chart|graph|widget|metric|report|analytics)\b/,
      controlPattern: /(button|link|tab).*(dashboard|chart|report|analytics)/ },
    { id: "workflow.automation", category: "workflow", name: "Workflow or automation builder",
      pattern: /\b(workflow|automation|trigger|approval|rule|pipeline|step)\b/,
      controlPattern: /(button|link|tab).*(workflow|automation|trigger|rule)/ },
    { id: "settings.preferences", category: "settings", name: "Settings or preferences",
      pattern: /\b(settings|preferences|configuration|config|general|profile|account)\b/,
      controlPattern: /(button|link|tab).*(settings|preferences|config|account)/ },
    { id: "role.permissions", category: "role", name: "Roles or permissions",
      pattern: /\b(role|permission|access|member|invite|team|owner|admin)\b/,
      controlPattern: /(button|link|tab).*(role|permission|member|invite|team)/ },
    { id: "form.validation", category: "form", name: "Form validation and submission",
      pattern: /\b(required|invalid|validation|form|password|email|error)\b/,
      controlPattern: /(textbox|combobox|checkbox|radio|button).*/ },
  ];
  for (const rule of rules) {
    if (!rule.pattern.test(text)) continue;
    const controls = labelsFor(snapshot, rule.controlPattern);
    next = addCapability(next, {
      id: rule.id,
      category: rule.category,
      name: rule.name,
      route,
      evidence: [rule.pattern.source.slice(0, 80), ...controls.slice(0, 2)],
      confidence: controls.length > 0 ? "high" : "medium",
      source,
      controls,
    });
  }
  return next;
}

function addModelCapabilities(
  capabilities: readonly DiscoveredCapability[],
  model: SoftwareModel | undefined,
  route: string | null,
): DiscoveredCapability[] {
  if (model === undefined) {
    return [...capabilities];
  }
  assert(model.capabilities.length <= 256, "software model capabilities bounded");
  let next = capabilities.map((item) => ({ ...item }));
  for (const capability of model.capabilities.slice(0, 64)) {
    const mapped = mapModelCapability(capability);
    if (mapped === null) continue;
    next = addCapability(next, {
      id: mapped.id,
      category: mapped.category,
      name: capability.name.slice(0, MAX_LABEL_CHARS),
      route,
      evidence: [`model:${capability.kind}`],
      confidence: capability.provenance === "DOM" ? "high" : "medium",
      source: capability.provenance === "network" ? "network" : "DOM",
      controls: [],
    });
  }
  for (const view of model.views.slice(0, 16)) {
    next = addCapability(next, {
      id: `navigation.route.${slug(view.id)}`,
      category: "navigation",
      name: view.title.slice(0, MAX_LABEL_CHARS),
      route: view.route.slice(0, 300),
      evidence: [`model:view:${view.id}`],
      confidence: "medium",
      source: view.provenance === "source" ? "brief" : "DOM",
      controls: view.controls.slice(0, 4),
    });
  }
  return next;
}

function mapModelCapability(capability: Capability): {
  readonly id: string;
  readonly category: CapabilityCategory;
} | null {
  assert(capability.id.length > 0, "model capability needs id");
  if (capability.kind === "query") return { id: "query.filter", category: "query" };
  if (capability.kind === "role") return { id: "role.permissions", category: "role" };
  if (capability.kind === "api") return { id: "api.backend", category: "api" };
  if (capability.kind === "responsive") return { id: "responsive.layout", category: "responsive" };
  if (capability.kind === "operation") {
    const kind = String(capability.details["kind"] ?? "workflow");
    if (kind === "create" || kind === "submit") {
      return { id: "operation.create", category: "operation" };
    }
    if (kind === "update") return { id: "operation.update", category: "operation" };
    if (kind === "delete" || kind === "archive") {
      return { id: "operation.delete", category: "operation" };
    }
    if (kind === "filter" || kind === "sort" || kind === "paginate") {
      return { id: "query.filter", category: "query" };
    }
    if (kind === "login") return { id: "auth.login", category: "form" };
    return { id: "operation.workflow", category: "operation" };
  }
  return null;
}

function addAdditionalCapabilities(
  capabilities: readonly DiscoveredCapability[],
  input: CapabilityDiscoveryInput,
  text: string,
  route: string | null,
): DiscoveredCapability[] {
  let next = capabilities.map((item) => ({ ...item }));
  const links = labelsFor(input.snapshot, /^link /);
  if (links.length > 0) {
    next = addCapability(next, {
      id: "navigation.links",
      category: "navigation",
      name: "Application navigation",
      route,
      evidence: links.slice(0, 4),
      confidence: "high",
      source: "DOM",
      controls: links,
    });
  }
  if (/\b(sign in|log in|login|password|email address|username)\b/.test(text)) {
    const controls = labelsFor(input.snapshot, /(textbox|button).*(sign|log|password|email|user)/);
    next = addCapability(next, {
      id: "auth.login",
      category: "form",
      name: "Authenticate to reach application surfaces",
      route,
      evidence: ["login affordance"],
      confidence: "high",
      source: "DOM",
      controls,
    });
  }
  const paths = input.networkPaths ?? [];
  if (paths.length > 0 || input.hasShell === true) {
    const evidence = paths.slice(0, 4).map((path) => path.slice(0, 80));
    next = addCapability(next, {
      id: "api.backend",
      category: "api",
      name: "API or backend state observable",
      route,
      evidence: evidence.length > 0 ? evidence : ["shell capability"],
      confidence: paths.length > 0 ? "high" : "medium",
      source: "network",
      controls: [],
    });
  }
  for (const role of (input.roles ?? []).slice(0, 8)) {
    if (role.trim().length === 0) continue;
    next = addCapability(next, {
      id: `role.${slug(role)}`,
      category: "role",
      name: `Role: ${role.slice(0, 60)}`,
      route,
      evidence: [`declared role:${role.slice(0, 40)}`],
      confidence: "medium",
      source: "profile",
      controls: [],
    });
  }
  if (input.profile !== undefined && input.profile.scope.viewports.length > 0) {
    next = addCapability(next, {
      id: "responsive.layout",
      category: "responsive",
      name: "Responsive viewport behavior",
      route,
      evidence: input.profile.scope.viewports.slice(0, 4).map((viewport) => viewport.label),
      confidence: "medium",
      source: "profile",
      controls: [],
    });
  }
  if (input.hasShell === true) {
    next = addCapability(next, {
      id: "runtime.runtime",
      category: "runtime",
      name: "Runtime health and backend state",
      route,
      evidence: ["runtime capability"],
      confidence: "medium",
      source: "profile",
      controls: [],
    });
  }
  return next;
}

export function discoverCapabilities(input: CapabilityDiscoveryInput): CapabilityDiscovery {
  assert(input !== null && typeof input === "object", "capability discovery input required");
  assert(input.snapshot !== null && typeof input.snapshot === "object", "snapshot required");
  const route = routeOf(input.snapshot);
  const text = scanText(input.snapshot);
  let capabilities: DiscoveredCapability[] = [];
  capabilities = addPatternCapabilities(capabilities, input.snapshot, text, route, "DOM");
  capabilities = addModelCapabilities(capabilities, input.model, route);
  capabilities = addAdditionalCapabilities(capabilities, input, text, route);
  for (const claimId of (input.requiredClaims ?? []).slice(0, 16)) {
    capabilities = addCapability(capabilities, {
      id: `required.${slug(claimId)}`,
      category: "runtime",
      name: `Required check: ${claimId.slice(0, 80)}`,
      route,
      evidence: [`claim:${claimId.slice(0, 80)}`],
      confidence: "high",
      source: "brief",
      controls: [],
    });
  }
  const routes = [...new Set([
    ...(route === null ? [] : [route]),
    ...(input.routes ?? []),
    ...(input.model?.views.map((view) => view.route) ?? []),
  ].filter((item) => item.length > 0))].slice(0, PORTFOLIO_ROUTES_MAX);
  const sorted = [...capabilities].sort((left, right) =>
    left.category.localeCompare(right.category) || left.id.localeCompare(right.id)
  );
  const coverageIds = sorted.flatMap((item) => {
    const ids = [`capability:${item.category}`];
    if (item.id.startsWith("operation.") || item.id.startsWith("query.") ||
      item.id.startsWith("schema.") || item.id.startsWith("workflow.")) {
      ids.push(`mission:${item.id}`);
    }
    return ids;
  });
  const boundedCoverage = [...new Set(coverageIds)].slice(0, PORTFOLIO_COVERAGE_IDS_MAX);
  const hasLogin = sorted.some((item) => item.id === "auth.login");
  const withPrerequisites = sorted.map((item) => {
    if (item.id === "auth.login" || item.category === "navigation" ||
      item.category === "responsive" || !hasLogin) {
      return item;
    }
    const prerequisites = [...new Set([...item.prerequisites, "auth.login"])].slice(0, 8);
    return prerequisites.length === item.prerequisites.length
      ? item
      : { ...item, prerequisites };
  });
  assert(withPrerequisites.length <= PORTFOLIO_CAPABILITIES_MAX,
    "discovered capabilities bounded");
  assert(routes.length <= PORTFOLIO_ROUTES_MAX, "discovered routes bounded");
  return { version: 1, capabilities: withPrerequisites, routes, coverageIds: boundedCoverage };
}

function missionTemplateForCapability(
  capability: DiscoveredCapability,
  index: number,
): MissionTemplate | null {
  assert(capability.id.length > 0 && index >= 0, "mission template input invalid");
  const prefix = "mission";
  const base = {
    id: `${prefix}-${slug(capability.id)}`,
    capabilityId: capability.id,
    category: capability.category,
    prerequisites: capability.prerequisites,
  };
  if (capability.id === "auth.login") {
    return {
      ...base,
      band: "functional",
      title: "Complete authentication and verify authenticated surface",
      objective: "Sign in with provided credentials, confirm the entry route settles, and " +
        "record new routes.",
      setup: ["load entry URL", "fill credential fields", "submit login"],
      cleanup: ["sign out or reset session when available"],
      expectedSeconds: 45,
      steps: ["locate login controls", "submit credentials", "verify authenticated page loads",
        "capture newly reachable routes"],
    };
  }
  if (capability.category === "operation") {
    return {
      ...base,
      band: "functional",
      title: `Exercise ${capability.name.toLowerCase()} end to end`,
      objective: "Drive the complete create/update/delete or submit workflow including " +
        "validation, reload and persistence.",
      setup: ["reach the primary entity view", "prepare valid and invalid input samples"],
      cleanup: ["restore edited or created records when practical"],
      expectedSeconds: 150,
      steps: ["open target surface", "submit primary workflow", "reload and verify persisted state",
        "test invalid, empty and boundary input", "verify delete/cancel or cleanup path"],
    };
  }
  if (capability.category === "query") {
    return {
      ...base,
      band: "data",
      title: "Exercise search, filtering, sorting and pagination",
      objective: "Apply filters and sorts, compare result counts and rows, test empty results " +
        "and pagination persistence.",
      setup: ["open list or query surface", "ensure records exist"],
      cleanup: ["clear filters and restore default view"],
      expectedSeconds: 120,
      steps: ["apply single and combined filters", "sort each displayed column",
        "paginate and compare counts", "test empty and reset states"],
    };
  }
  if (capability.category === "schema") {
    return {
      ...base,
      band: "data",
      title: "Create and persist a schema or field change",
      objective: "Create or edit an object/field, save it, reload and verify it persists " +
        "and validates.",
      setup: ["open schema or settings surface", "record existing schema state"],
      cleanup: ["remove created test schema objects"],
      expectedSeconds: 150,
      steps: ["create or edit schema item", "submit and handle validation",
        "reload and verify persistence", "test duplicate, empty and boundary definitions"],
    };
  }
  if (capability.category === "workflow") {
    return {
      ...base,
      band: "functional",
      title: "Exercise workflow builder defaults and execution",
      objective: "Create a workflow, inspect defaults, validate steps, run it and verify " +
        "persistence.",
      setup: ["open workflow surface", "prepare required trigger and step inputs"],
      cleanup: ["delete or disable test workflow"],
      expectedSeconds: 150,
      steps: ["create workflow", "inspect defaults", "validate invalid step",
        "execute workflow", "reload and verify saved definition"],
    };
  }
  if (capability.category === "dashboard") {
    return {
      ...base,
      band: "data",
      title: "Verify dashboard metrics and filters",
      objective: "Open dashboards, refresh data, apply filters and verify charts and counts " +
        "match underlying data.",
      setup: ["open dashboard surface", "record baseline counts"],
      cleanup: ["clear filters"],
      expectedSeconds: 100,
      steps: ["open dashboard", "refresh and check loading stability",
        "apply filters", "compare summaries with detail views"],
    };
  }
  if (capability.category === "settings") {
    return {
      ...base,
      band: "functional",
      title: "Exercise settings update and reload persistence",
      objective: "Change a setting, save, reload and verify persistence plus validation " +
        "and reset behavior.",
      setup: ["open settings surface"],
      cleanup: ["restore original setting value"],
      expectedSeconds: 90,
      steps: ["change setting", "save and reload", "test invalid value", "restore original"],
    };
  }
  if (capability.category === "role") {
    return {
      ...base,
      band: "data",
      title: "Verify role and permission boundaries",
      objective: "Check visible actions and direct routes for allowed and disallowed roles.",
      setup: ["sign in with available role credentials"],
      cleanup: ["restore default role session"],
      expectedSeconds: 100,
      steps: ["inspect actions for role", "attempt disallowed direct route or action",
        "verify error or hidden state does not leak"],
    };
  }
  if (capability.category === "form") {
    return {
      ...base,
      band: "error",
      title: "Verify form validation and submission edge cases",
      objective: "Submit empty, invalid, boundary and valid inputs and verify stable " +
        "error handling.",
      setup: ["open form surface"],
      cleanup: ["restore form state"],
      expectedSeconds: 90,
      steps: ["submit empty form", "submit invalid values", "submit valid values",
        "verify errors and persisted result"],
    };
  }
  if (capability.category === "responsive") {
    return {
      ...base,
      band: "visual",
      title: "Check responsive layout after functional flows are stable",
      objective: "Check configured viewport presets on stable states without repeating " +
        "identical snapshots.",
      setup: ["reach stable functional state"],
      cleanup: ["restore default viewport"],
      expectedSeconds: 60,
      steps: ["resize to each preset once", "capture stable layout warnings",
        "verify interactive controls remain reachable"],
    };
  }
  if (capability.category === "api") {
    return {
      ...base,
      band: "data",
      title: "Compare UI behavior with observable API responses",
      objective: "Inspect network or HTTP responses for failed saves, schema mismatches " +
        "and persistence gaps.",
      setup: ["reproduce a workflow while observing API responses"],
      cleanup: ["clear unrelated test data"],
      expectedSeconds: 100,
      steps: ["trigger mutation", "inspect status and payload", "reload and compare state"],
    };
  }
  return null;
}

export function buildMissionTemplates(
  discovery: CapabilityDiscovery,
  options: PortfolioOptions = {},
): MissionTemplate[] {
  assert(discovery.version === 1, "capability discovery version must be 1");
  assert(discovery.capabilities.length <= PORTFOLIO_CAPABILITIES_MAX, "capability list bounded");
  const maxMissions = Math.min(
    PORTFOLIO_MISSIONS_MAX,
    Math.max(1, options.maxMissions ?? PORTFOLIO_MISSIONS_MAX),
  );
  const templates: MissionTemplate[] = [];
  const required = (options.requiredClaims ?? []).slice(0, 8);
  if (required.length > 0) {
    templates.push({
      id: "mission-required-claims",
      capabilityId: "required.claims",
      category: "runtime",
      band: "required",
      title: "Verify required claims and regressions first",
      objective: "Run required deterministic checks before exploratory missions.",
      prerequisites: [],
      setup: ["prepare required target state"],
      cleanup: ["restore state after checks"],
      expectedSeconds: 60,
      steps: required.map((id) => `verify required check ${id.slice(0, 80)}`),
    });
  }
  if ((options.regressionCount ?? 0) > 0) {
    templates.push({
      id: "mission-regressions",
      capabilityId: "required.regressions",
      category: "runtime",
      band: "required",
      title: "Verify stored regressions first",
      objective: "Confirm stored regression scenarios remain fixed before exploratory work.",
      prerequisites: [],
      setup: ["load regression scenarios"],
      cleanup: ["restore state"],
      expectedSeconds: 60,
      steps: ["run selected regression scenarios"],
    });
  }
  let index = templates.length;
  const seen = new Set<string>();
  for (const capability of discovery.capabilities) {
    if (templates.length >= maxMissions) break;
    const template = missionTemplateForCapability(capability, index);
    if (template === null || seen.has(template.id)) continue;
    seen.add(template.id);
    templates.push(template);
    index += 1;
  }
  assert(templates.length <= maxMissions, "mission templates bounded");
  return templates;
}

function priorityFor(template: MissionTemplate): number {
  assert(template.expectedSeconds > 0, "mission expected seconds must be positive");
  const severity = BAND_SEVERITY_GAIN[template.band];
  const novelty = 1;
  const uncertainty = 1;
  const raw = Math.round((severity * novelty * uncertainty * 100) / template.expectedSeconds);
  assert(raw >= 0, "mission priority must be non-negative");
  return raw;
}

export function buildMissionPortfolio(
  discovery: CapabilityDiscovery,
  options: PortfolioOptions = {},
): MissionPlannerState {
  assert(discovery.version === 1, "portfolio needs discovery");
  const nowMs = options.nowMs ?? 0;
  assert(Number.isFinite(nowMs) && nowMs >= 0, "portfolio time must be non-negative");
  const templates = buildMissionTemplates(discovery, options);
  const missions: PlannedMission[] = templates.map((template) => ({
    ...template,
    templateId: template.id,
    expectedSeverityGain: BAND_SEVERITY_GAIN[template.band],
    novelty: 1,
    uncertainty: 1,
    priority: priorityFor(template),
    status: "pending",
    startedAtMs: null,
    finishedAtMs: null,
    candidateIds: [],
    yieldScore: 0,
    stallCount: 0,
  }));
  const state: MissionPlannerState = {
    version: 1,
    discovery,
    missions,
    activeMissionId: null,
    completedCapabilityIds: [],
    consecutiveNoYieldTurns: 0,
    consecutiveNoYieldMissions: 0,
    updatedAtMs: nowMs,
  };
  assert(state.missions.length <= PORTFOLIO_MISSIONS_MAX, "portfolio missions bounded");
  return state;
}

function missionRank(mission: PlannedMission): number {
  assert(mission.id.length > 0, "mission needs id");
  return BAND_ORDER[mission.band] * 1_000_000_000 - mission.priority;
}

export function selectNextMission(
  state: MissionPlannerState,
  nowMs: number,
): MissionPlannerState {
  assert(state.version === 1, "mission planner version must be 1");
  assert(Number.isFinite(nowMs) && nowMs >= 0, "mission selection time valid");
  if (state.activeMissionId !== null) {
    const active = state.missions.find((mission) => mission.id === state.activeMissionId);
    if (active !== undefined && active.status === "active") {
      return state;
    }
  }
  const pending = state.missions.filter((mission) => mission.status === "pending");
  if (pending.length === 0) {
    return { ...state, activeMissionId: null, updatedAtMs: nowMs };
  }
  const completed = new Set(state.completedCapabilityIds);
  const finished = new Set(state.missions
    .filter((mission) => mission.status === "done" || mission.status === "blocked" ||
      mission.status === "skipped")
    .map((mission) => mission.capabilityId));
  const eligible = pending.filter((mission) =>
    mission.prerequisites.every((prerequisite) =>
      completed.has(prerequisite) || finished.has(prerequisite)
    )
  );
  if (eligible.length === 0) {
    return { ...state, activeMissionId: null, updatedAtMs: nowMs };
  }
  const sorted = [...eligible].sort((left, right) => {
    const rank = missionRank(left) - missionRank(right);
    if (rank !== 0) return rank;
    return left.expectedSeconds - right.expectedSeconds;
  });
  const chosen = sorted[0];
  assert(chosen !== undefined, "pending mission must have a candidate");
  const missions = state.missions.map((mission) =>
    mission.id === chosen.id
      ? { ...mission, status: "active" as const, startedAtMs: nowMs }
      : mission
  );
  const next: MissionPlannerState = {
    ...state,
    missions,
    activeMissionId: chosen.id,
    updatedAtMs: nowMs,
  };
  assert(next.activeMissionId === chosen.id, "selected mission must become active");
  return next;
}

export function completeActiveMission(
  state: MissionPlannerState,
  outcome: MissionOutcome,
  details: {
    readonly candidateIds?: readonly string[];
    readonly yieldScore?: number;
    readonly nowMs: number;
    readonly limitations?: readonly string[];
  },
): MissionPlannerState {
  assert(state.version === 1, "complete mission needs planner state");
  assert(details.nowMs >= 0 && Number.isFinite(details.nowMs), "mission completion time valid");
  if (state.activeMissionId === null) {
    return state;
  }
  const active = state.missions.find((mission) => mission.id === state.activeMissionId);
  assert(active !== undefined, "active mission must exist");
  const nextStatus: MissionStatus = outcome === "completed"
    ? "done"
    : outcome === "skipped"
      ? "skipped"
      : "blocked";
  const defaultYield = outcome === "completed" ? 1 : 0;
  const yieldScore = Math.max(0, Math.round(details.yieldScore ?? defaultYield));
  const noYield = yieldScore <= 0 || outcome === "no_yield";
  const completedCapabilityIds = outcome === "completed"
    ? [...new Set([...state.completedCapabilityIds, active.capabilityId])].slice(
      0, PORTFOLIO_COVERAGE_IDS_MAX,
    )
    : [...state.completedCapabilityIds];
  const missions = state.missions.map((mission) =>
    mission.id === active.id
      ? {
        ...mission,
        status: nextStatus,
        finishedAtMs: details.nowMs,
        candidateIds: [...(details.candidateIds ?? [])].slice(0, 32),
        yieldScore,
        stallCount: noYield ? mission.stallCount + 1 : 0,
      }
      : mission
  );
  const noYieldMissions = noYield
    ? Math.min(PORTFOLIO_STALL_MISSIONS_MAX + 1, state.consecutiveNoYieldMissions + 1)
    : 0;
  return {
    ...state,
    missions,
    activeMissionId: null,
    completedCapabilityIds,
    consecutiveNoYieldTurns: 0,
    consecutiveNoYieldMissions: noYieldMissions,
    updatedAtMs: details.nowMs,
  };
}

export function recordPlannerTurn(
  state: MissionPlannerState,
  yielded: boolean,
  nowMs: number,
): MissionPlannerState {
  assert(state.version === 1 && nowMs >= 0, "planner turn input valid");
  const consecutiveNoYieldTurns = yielded
    ? 0
    : Math.min(PORTFOLIO_STALL_TURNS_MAX + 1, state.consecutiveNoYieldTurns + 1);
  if (yielded || state.activeMissionId === null ||
    consecutiveNoYieldTurns < PORTFOLIO_STALL_TURNS_MAX) {
    return { ...state, consecutiveNoYieldTurns, updatedAtMs: nowMs };
  }
  const active = state.missions.find((mission) => mission.id === state.activeMissionId);
  if (active === undefined) {
    return { ...state, activeMissionId: null, consecutiveNoYieldTurns, updatedAtMs: nowMs };
  }
  const blocked = state.missions.map((mission) =>
    mission.id === active.id
      ? {
        ...mission,
        status: "blocked" as const,
        finishedAtMs: nowMs,
        stallCount: mission.stallCount + 1,
      }
      : mission
  );
  return {
    ...state,
    missions: blocked,
    activeMissionId: null,
    consecutiveNoYieldTurns: 0,
    consecutiveNoYieldMissions: Math.min(
      PORTFOLIO_STALL_MISSIONS_MAX + 1,
      state.consecutiveNoYieldMissions + 1,
    ),
    updatedAtMs: nowMs,
  };
}

export function updateDiscovery(
  state: MissionPlannerState,
  discovery: CapabilityDiscovery,
  options: PortfolioOptions = {},
): MissionPlannerState {
  assert(state.version === 1 && discovery.version === 1, "discovery update versions valid");
  const existingTemplates = new Set(state.missions.map((mission) => mission.templateId));
  const capabilityMap = new Map<string, DiscoveredCapability>();
  for (const capability of [...state.discovery.capabilities, ...discovery.capabilities]) {
    const existing = capabilityMap.get(capability.id);
    if (existing === undefined) {
      capabilityMap.set(capability.id, capability);
      continue;
    }
    capabilityMap.set(capability.id, {
      ...existing,
      evidence: [...new Set([...existing.evidence, ...capability.evidence])].slice(0, 8),
      controls: [...new Set([...existing.controls, ...capability.controls])].slice(0, 8),
      confidence: existing.confidence === "high" || capability.confidence === "high"
        ? "high"
        : existing.confidence === "medium" || capability.confidence === "medium"
          ? "medium"
          : "low",
      prerequisites: [...new Set([...existing.prerequisites, ...capability.prerequisites])]
        .slice(0, 8),
    });
  }
  const mergedCapabilities = [...capabilityMap.values()]
    .sort((left, right) => left.category.localeCompare(right.category) ||
      left.id.localeCompare(right.id))
    .slice(0, PORTFOLIO_CAPABILITIES_MAX);
  const coverageIds = [...new Set([
    ...state.discovery.coverageIds,
    ...discovery.coverageIds,
  ])].slice(0, PORTFOLIO_COVERAGE_IDS_MAX);
  const routes = [...new Set([...state.discovery.routes, ...discovery.routes])]
    .slice(0, PORTFOLIO_ROUTES_MAX);
  const hasLogin = mergedCapabilities.some((item) => item.id === "auth.login");
  const capabilitiesWithPrerequisites = hasLogin
    ? mergedCapabilities.map((item) => {
      if (item.id === "auth.login" || item.category === "navigation" ||
        item.category === "responsive") return item;
      const prerequisites = [...new Set([...item.prerequisites, "auth.login"])].slice(0, 8);
      return { ...item, prerequisites };
    })
    : mergedCapabilities;
  const mergedDiscovery: CapabilityDiscovery = {
    version: 1,
    capabilities: capabilitiesWithPrerequisites,
    routes,
    coverageIds,
  };
  const templates = buildMissionTemplates(mergedDiscovery, options);
  const added: PlannedMission[] = [];
  for (const template of templates) {
    if (existingTemplates.has(template.id)) continue;
    if (state.missions.length + added.length >= PORTFOLIO_MISSIONS_MAX) break;
    added.push({
      ...template,
      templateId: template.id,
      expectedSeverityGain: BAND_SEVERITY_GAIN[template.band],
      novelty: 1,
      uncertainty: 1,
      priority: priorityFor(template),
      status: "pending",
      startedAtMs: null,
      finishedAtMs: null,
      candidateIds: [],
      yieldScore: 0,
      stallCount: 0,
    });
  }
  const next: MissionPlannerState = {
    ...state,
    discovery: mergedDiscovery,
    missions: [...state.missions, ...added],
    updatedAtMs: options.nowMs ?? state.updatedAtMs,
  };
  assert(next.missions.length <= PORTFOLIO_MISSIONS_MAX, "updated missions bounded");
  return next;
}

export function missionPromptLines(state: MissionPlannerState): string[] {
  assert(state.version === 1, "mission prompt needs planner state");
  const active = state.missions.find((mission) => mission.id === state.activeMissionId);
  if (active === undefined) {
    const pending = state.missions.filter((mission) => mission.status === "pending").length;
    return [
      `- Mission portfolio: no active mission (${pending} pending).`,
      "- Continue with the highest-value functional workflow before visual checks.",
    ];
  }
  const lines = [
    `- Active mission [${active.band}]: ${active.title}`,
    `- Objective: ${active.objective}`,
    `- Suggested steps: ${active.steps.slice(0, 5).join("; ")}`,
    `- Cleanup: ${active.cleanup.slice(0, 2).join("; ")}`,
    "- Call complete_mission when the mission is done, blocked, or stalled for several turns.",
  ];
  assert(lines.length >= 4 && lines.length <= 6, "mission prompt lines bounded");
  assert(lines.every((line) => line.length <= 500), "mission prompt lines bounded length");
  return lines;
}

export function portfolioCoverage(state: MissionPlannerState): {
  readonly total: number;
  readonly done: number;
  readonly blocked: number;
  readonly pending: number;
  readonly capabilitiesCovered: number;
} {
  assert(state.version === 1, "portfolio coverage needs planner state");
  const done = state.missions.filter((mission) => mission.status === "done").length;
  const blocked = state.missions.filter((mission) => mission.status === "blocked").length;
  const pending = state.missions.filter((mission) => mission.status === "pending").length;
  const total = state.missions.length;
  const result = {
    total,
    done,
    blocked,
    pending,
    capabilitiesCovered: state.completedCapabilityIds.length,
  };
  assert(result.done + result.blocked + result.pending <= total, "mission statuses partition");
  return result;
}

export function parseMissionPlannerState(raw: unknown): MissionPlannerState | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record["version"] !== 1 || !Array.isArray(record["missions"])) return null;
  if (record["missions"].length > PORTFOLIO_MISSIONS_MAX) return null;
  const discoveryRaw = record["discovery"];
  if (typeof discoveryRaw !== "object" || discoveryRaw === null || Array.isArray(discoveryRaw)) {
    return null;
  }
  const state = record as unknown as MissionPlannerState;
  if (state.discovery.version !== 1 || !Array.isArray(state.discovery.capabilities)) return null;
  if (state.discovery.capabilities.length > PORTFOLIO_CAPABILITIES_MAX) return null;
  return state;
}
