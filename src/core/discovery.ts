import { z } from "zod";
import { assert } from "../manifest.ts";
import type { BrowserSnapshot } from "./browser-snapshot.ts";

export const DISCOVERY_ORACLE_TEMPLATES = [
  "load_clean",
  "created_record_appears",
  "deleted_record_absent",
  "reload_persists",
  "validation_error",
  "navigation_ok",
  "auth_boundary",
  "repeated_submit_no_duplicate",
  "api_contract",
  "responsive_layout",
  "custom_observed",
] as const;
export type DiscoveryOracleTemplate = (typeof DISCOVERY_ORACLE_TEMPLATES)[number];

export interface OracleTemplateGuide {
  readonly id: DiscoveryOracleTemplate;
  readonly oracleKinds: string;
  readonly description: string;
}

export const DISCOVERY_ORACLE_LIBRARY: readonly OracleTemplateGuide[] = [
  {
    id: "load_clean",
    oracleKinds: "detector",
    description: "Page loads without console, page, request-failure or 5xx errors.",
  },
  {
    id: "created_record_appears",
    oracleKinds: "text_present, http_json_equals, persists_after_reload",
    description: "Newly created or submitted state appears in the UI or API.",
  },
  {
    id: "deleted_record_absent",
    oracleKinds: "text_absent, shell_stdout_absent",
    description: "Deleted or removed state disappears from the UI or API.",
  },
  {
    id: "reload_persists",
    oracleKinds: "persists_after_reload",
    description: "Changed state persists after a page reload.",
  },
  {
    id: "validation_error",
    oracleKinds: "text_present, text_absent",
    description: "Invalid input shows a visible error and does not corrupt state.",
  },
  {
    id: "navigation_ok",
    oracleKinds: "url_contains, text_present",
    description: "A navigation control reaches the expected URL and content.",
  },
  {
    id: "auth_boundary",
    oracleKinds: "url_contains, text_present, text_absent, http_status",
    description: "Protected behavior requires login or rejects unauthorized access.",
  },
  {
    id: "repeated_submit_no_duplicate",
    oracleKinds: "shell_stdout_absent, shell_stdout_contains, http_json_equals",
    description: "Repeated actions are idempotent or visibly rejected.",
  },
  {
    id: "api_contract",
    oracleKinds: "http_status, http_json_equals, shell_exit_zero, shell_stdout_contains",
    description: "Observed API or backend state matches the UI contract.",
  },
  {
    id: "responsive_layout",
    oracleKinds: "layout_issue, detector, text_present, http_status",
    description: "Widths around 1440, 768 and 390 render without clipping or overlap.",
  },
  {
    id: "custom_observed",
    oracleKinds: "any typed oracle kind",
    description: "Observed behavior needs another typed oracle from the schema.",
  },
];

export const DISCOVERY_INVARIANTS: readonly string[] = [
  "The entry page loads without console, page, request-failure or 5xx errors.",
  "Forms reject invalid input with a visible error and do not corrupt state.",
  "Create flows show the new record in the list immediately.",
  "Created or updated records persist after reload.",
  "Edit flows preserve the change and reflect it in the list or detail view.",
  "Delete flows remove the record from the list and reject stale access.",
  "Repeated submit is idempotent or visibly handled without duplicate records.",
  "Navigation and back or refresh keep the current state understandable.",
  "Protected routes and APIs require authentication and honor role boundaries.",
  "API status or JSON contracts agree with what the UI shows.",
];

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
  readonly invariants: readonly string[];
  readonly oracleTemplates: readonly OracleTemplateGuide[];
  readonly shellAvailable: boolean;
  readonly responsive: boolean;
}

export interface DiscoveryPrepassInput {
  readonly targetUrl: string;
  readonly targetDescription: string | null;
  readonly snapshot: BrowserSnapshot;
  readonly hasShell: boolean;
  readonly instruction?: string;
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
    template: z.enum(DISCOVERY_ORACLE_TEMPLATES),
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
  return text.length > limit ? text.slice(0, limit) : text;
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
  const symbols: string[] = [];
  for (const element of snapshot.elements) {
    const role = element.role.toLowerCase();
    if (!predicate(role)) continue;
    const label = truncateText(element.label, 60);
    const symbol = truncateText(`${element.ref} ${element.role} ${label}`, MAX_SYMBOL_CHARS);
    symbols.push(symbol);
    if (symbols.length >= 4) break;
  }
  return symbols;
}

function pushCheck(
  checks: DiscoveryCheck[],
  input: Omit<DiscoveryCheck, "priority">,
): void {
  assert(checks.length <= MAX_CHECKLIST_CHECKS, "checklist must stay bounded");
  if (checks.length >= MAX_CHECKLIST_CHECKS) {
    return;
  }
  checks.push({ ...input, priority: checks.length + 1 });
  assert(checks.length <= MAX_CHECKLIST_CHECKS, "pushed checklist check must fit");
}

function pushLoadCheck(checks: DiscoveryCheck[], snapshot: BrowserSnapshot): void {
  const pageSymbol = truncateText(`page: ${snapshot.title || snapshot.url}`, MAX_SYMBOL_CHARS);
  pushCheck(checks, {
    id: "load-clean",
    goal: "Confirm the entry page loads cleanly with no console, page, request or 5xx errors.",
    template: "load_clean",
    symbols: [pageSymbol],
    steps: [
      "Read the initial snapshot and current detector state.",
      "Stop this check if any page, console, failed-request or 5xx error appears.",
    ],
  });
}

function pushPrimaryFlowCheck(checks: DiscoveryCheck[], snapshot: BrowserSnapshot): void {
  pushCheck(checks, {
    id: "primary-flow",
    goal: "Exercise the primary create, edit or delete flow after any sign-in and verify state.",
    template: "created_record_appears",
    symbols: [
      ...symbolFor(snapshot, isInputRole).slice(0, 2),
      ...symbolFor(snapshot, isButtonRole).slice(0, 2),
      truncateText(`page: ${snapshot.title || snapshot.url}`, MAX_SYMBOL_CHARS),
    ],
    steps: [
      "If a sign-in form is shown, sign in with target notes credentials first.",
      "Identify the main create, edit, delete or submit flow in the app.",
      "Complete it with valid data and verify the resulting state is visible.",
    ],
  });
}

function pushValidationCheck(
  checks: DiscoveryCheck[],
  snapshot: BrowserSnapshot,
  inventory: DiscoveryInventory,
  loginLikelyPage: boolean,
): void {
  if (inventory.inputs === 0 && !loginLikelyPage) {
    return;
  }
  const symbols = symbolFor(snapshot, isInputRole);
  if (symbols.length === 0) {
    symbols.push("Sign In");
  }
  pushCheck(checks, {
    id: "invalid-input",
    goal: "Submit empty or invalid form input and verify a visible error blocks bad state.",
    template: "validation_error",
    symbols,
    steps: [
      "Sign in if needed, then snapshot the main form and identify required inputs.",
      "Submit invalid, duplicate, or whitespace-only input through the form.",
      "Verify a visible validation error and no unintended state change.",
    ],
  });
}

function pushResponsiveCheck(checks: DiscoveryCheck[]): void {
  pushCheck(checks, {
    id: "responsive-layout",
    goal: "Check desktop, tablet and mobile widths for clipping, overflow and overlap.",
    template: "responsive_layout",
    symbols: ["resize", "LAYOUT WARNINGS"],
    steps: [
      "Resize to 1440x900, 768x1024 and 390x844 and snapshot each width.",
      "Inspect LAYOUT WARNINGS for clipped, truncated, overlapping or overflowing content.",
      "Use oracle kind layout_issue with the warning substring when a layout defect appears.",
    ],
  });
}

function pushStateChecks(
  checks: DiscoveryCheck[],
  snapshot: BrowserSnapshot,
  inventory: DiscoveryInventory,
): void {
  const pageSymbol = truncateText(`page: ${snapshot.title || snapshot.url}`, MAX_SYMBOL_CHARS);
  if (inventory.inputs > 0 || inventory.buttons > 0 || inventory.links > 0) {
    pushCheck(checks, {
      id: "reload-state",
      goal: "Reload after changing state and verify the change persists or is visibly handled.",
      template: "reload_persists",
      symbols: [pageSymbol],
      steps: [
        "Observe a changed or submitted state.",
        "Reload the page.",
        "Verify the state persisted or the page explains the reset.",
      ],
    });
  }
  if (inventory.links > 0) {
    pushCheck(checks, {
      id: "navigation",
      goal: "Follow a visible link and verify the destination loads with expected content.",
      template: "navigation_ok",
      symbols: symbolFor(snapshot, isLinkRole),
      steps: [
        "Snapshot navigation controls.",
        "Activate a visible link.",
        "Verify the destination URL and page content.",
      ],
    });
  }
}

function loginLikely(
  snapshot: BrowserSnapshot,
  description: string | null,
): boolean {
  if (description !== null && /login|sign in|password|credential/i.test(description)) {
    return true;
  }
  return snapshot.elements.some((element) =>
    /password|sign in|log in/i.test(`${element.label} ${element.role}`)
  );
}

function pushAuthCheck(checks: DiscoveryCheck[], snapshot: BrowserSnapshot): void {
  pushCheck(checks, {
    id: "auth-boundary",
    goal: "Sign in through the login form and verify protected pages stay gated without it.",
    template: "auth_boundary",
    symbols: symbolFor(snapshot, isInputRole),
    steps: [
      "Snapshot the login form and note whether it requires credentials.",
      "Sign in with target notes credentials when available.",
      "Verify the authenticated page appears and protected routes remain gated.",
    ],
  });
}

function pushShellCheck(checks: DiscoveryCheck[], hasShell: boolean): void {
  if (!hasShell) {
    return;
  }
  pushCheck(checks, {
    id: "api-contract",
    goal: "Verify one API or backend response through shell matches the visible UI state.",
    template: "api_contract",
    symbols: ["shell"],
    steps: [
      "Use shell to inspect a health or data endpoint or datastore.",
      "Compare the backend state to the visible UI state.",
      "Record any mismatch with a typed oracle.",
    ],
  });
}

function buildChecklist(
  snapshot: BrowserSnapshot,
  inventory: DiscoveryInventory,
  description: string | null,
  hasShell: boolean,
  responsive: boolean,
): DiscoveryCheck[] {
  assert(inventory.total >= 0, "inventory total non-negative");
  const checks: DiscoveryCheck[] = [];
  pushLoadCheck(checks, snapshot);
  const loginPage = loginLikely(snapshot, description);
  if (loginPage) {
    pushAuthCheck(checks, snapshot);
  }
  pushPrimaryFlowCheck(checks, snapshot);
  pushValidationCheck(checks, snapshot, inventory, loginPage);
  if (responsive) {
    pushResponsiveCheck(checks);
  }
  pushStateChecks(checks, snapshot, inventory);
  pushShellCheck(checks, hasShell);
  assert(checks.length >= 1 && checks.length <= MAX_CHECKLIST_CHECKS, "checklist bounded");
  assert(checks[0]?.template === "load_clean", "checklist must start with load check");
  return checks;
}

export function buildDiscoveryPrepass(input: DiscoveryPrepassInput): DiscoveryPrepass {
  assert(input.targetUrl.length > 0, "discovery prepass needs target URL");
  assert(input.snapshot.elements.length <= MAX_PREPASS_ELEMENTS, "prepass elements bounded");
  const inventory = buildInventory(input.snapshot);
  const responsive = RESPONSIVE_PATTERN.test(
    `${input.instruction ?? ""}\n${input.targetDescription ?? ""}`,
  );
  const checklist = buildChecklist(
    input.snapshot,
    inventory,
    input.targetDescription,
    input.hasShell,
    responsive,
  );
  const prepass: DiscoveryPrepass = {
    version: 1,
    targetUrl: input.targetUrl,
    title: truncateText(input.snapshot.title, 120),
    inventory,
    checklist,
    invariants: [...DISCOVERY_INVARIANTS],
    oracleTemplates: [...DISCOVERY_ORACLE_LIBRARY],
    shellAvailable: input.hasShell,
    responsive,
  };
  assert(prepass.checklist.length >= 1 && prepass.checklist.length <= MAX_CHECKLIST_CHECKS,
    "prepass checklist bounded");
  assert(prepass.invariants.length === DISCOVERY_INVARIANTS.length, "invariants preserved");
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
  if (raw === null || raw === undefined) {
    return null;
  }
  try {
    return parseDiscoveryPlan(raw);
  } catch {
    return null;
  }
}

function appendOracleLibrary(lines: string[]): void {
  assert(lines.length >= 0, "prompt lines valid");
  lines.push("Typed oracle templates (use the closest template when choosing an oracle):");
  for (const template of DISCOVERY_ORACLE_LIBRARY) {
    lines.push(`- ${template.id}: ${template.description} Oracle: ${template.oracleKinds}.`);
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
  lines.push("Standard invariants:");
  for (const invariant of prepass.invariants) {
    lines.push(`- ${invariant}`);
  }
  appendOracleLibrary(lines);
  if (prepass.responsive) {
    lines.push(
      "Responsive testing:",
      "- The instruction requests responsive coverage. Use resize(width, height) with " +
        "1440x900, 768x1024 and 390x844, then snapshot each width.",
      "- Re-check lists, menus, labels, sidebars and dialogs at mobile width; report any " +
        "LAYOUT WARNINGS clipping, overlap, truncation or horizontal overflow.",
      "- Confirm a layout defect with oracle kind layout_issue and a warning substring.",
    );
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
    "- Test boundary cases for each form and list after the happy path: duplicate or " +
      "whitespace-only input, invalid formats, maximum lengths, special or wide characters, " +
      "decimal or negative numbers, repeated submits, sort order and counts after mutation, " +
      "stale or deleted records, direct URLs and reload persistence.",
    "- If a check exposes a bug, call propose_finding with a typed oracle matching the " +
      "observed failure immediately, then continue or finish when the plan is covered.",
    "- If a flow is not relevant after inspecting the app, say so in finish's summary.",
  );
  const text = lines.join("\n");
  assert(text.length > 0 && text.length <= 12_000, "discovery prompt lines must stay bounded");
  return lines;
}
