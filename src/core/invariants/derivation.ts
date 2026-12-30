import { assert } from "../../manifest.ts";
import { sha256Hex } from "./hash.ts";
import type { DiscoveryArm } from "../arms.ts";
import {
  parseExpression,
  temporalAlways,
  temporalEventually,
  temporalImplies,
  temporalNext,
  temporalPredicate,
  temporalWithin,
  type DataValue,
  type Expression,
  type TemporalFormula,
} from "./expression.ts";
import {
  makeInvariant,
  makeProbe,
  emptyAppliesWhen,
  probeAction,
  invariantWithStatus,
  type AppliesWhen,
  type Invariant,
  type InvariantKind,
  type InvariantOracle,
  type InvariantProbe,
  type InvariantProvenance,
  type InvariantScope,
} from "./invariant.ts";
import {
  capabilityNameFromRole,
  capabilitySatisfies,
  createCapability,
  createEntity,
  createField,
  finalizeSoftwareModel,
  type BlackBoxEvidence,
  type Capability,
  type CapabilityKind,
  type Entity,
  type Field,
  type ModelProvenance,
  type Operation,
  type OperationKind,
  type ProfileStamp,
  type Role,
  type SoftwareModel,
  type State,
  type SymbolObservation,
  type Transition,
  type View,
  type WhiteBoxEvidence,
} from "./model.ts";
import {
  PROVENANCE_POLICIES,
  armVisibilityFor,
  defaultConfidenceFor,
  filterInvariantsForArm,
  isProvenanceAdmissible,
  isSourceDerived,
} from "./policy.ts";
import {
  defaultInvariantProfile,
  isIgnoredRoute,
  type InvariantProfile,
  type ProfileContract,
  type SymbolExtractor,
} from "./profile.ts";
import { applicableMetamorphicRelations } from "./metamorphic.ts";
import {
  BUILTIN_TEMPLATES,
  templateRegistry,
  type InvariantTemplate,
  type InvariantTemplatePack,
} from "./templates.ts";
import {
  INVARIANTS_MAX,
  INVARIANT_ID_CHARS_MAX,
  SOFTWARE_MODEL_CAPABILITIES_MAX,
} from "./limits.ts";

export interface SourceClaim {
  readonly id: string;
  readonly kind: "field" | "schema" | "role" | "state" | "api" | "database" | "diff" | "branch";
  readonly subject: string;
  readonly statement: string;
  readonly provenance: "source" | "diff" | "database" | "schema" | "brief";
  readonly path: string | null;
  readonly entryPath?: string | null;
  readonly roleId: string | null;
  readonly templateId: string | null;
  readonly formulaText: string | null;
  readonly confidence: "confirmed" | "supported" | "hypothesis";
}

export interface DerivationInput {
  readonly model: SoftwareModel;
  readonly arm: DiscoveryArm;
  readonly brief: string;
  readonly instruction: string;
  readonly profile: InvariantProfile;
  readonly profileHash: string | null;
  readonly observations?: readonly {
    readonly symbols: Readonly<Record<string, DataValue>>;
    readonly url?: string;
  }[];
  readonly sourceClaims?: readonly SourceClaim[];
  readonly extraContracts?: readonly ProfileContract[];
  readonly templates?: ReadonlyMap<string, InvariantTemplate>;
}

const MAX_INFERRED_FIELDS = 24;
const MAX_BRIEF_REQUIREMENTS = 12;
const MAX_CONTRACT_SYMBOLS = 64;
const MAX_TRACE_REGULARITIES = 16;
const MAX_SOURCE_CLAIMS = 64;
const MAX_OBSERVATIONS = 500;
const TRACE_SYMBOL_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/;
const REQUIREMENT_CUE = new RegExp(
  "\\b(must|should|shall|required?|never|always|reject|unique|preserve|persist|" +
    "only|exactly|at least|at most)\\b",
  "i",
);
const LOGIN_CUE = /(sign in|log in|login|password|credential|logout)/i;
const RESPONSIVE_CUE = /\b(desktop|tablet|mobile|responsive|widths?|css pixels?)\b/i;
const QUERY_CUE = /\b(filter|search|sort|order|page|pagination|next|previous|rows?|count)\b/i;
const OPERATION_CUES: readonly { readonly pattern: RegExp; readonly kind: OperationKind }[] = [
  { pattern: /\b(add|create|new|save|submit)\b/i, kind: "create" },
  { pattern: /\b(edit|update|rename|save changes)\b/i, kind: "update" },
  { pattern: /\b(delete|remove|destroy|archive)\b/i, kind: "delete" },
  { pattern: /\b(approve|accept|confirm)\b/i, kind: "approve" },
  { pattern: /\b(assign|invite|share)\b/i, kind: "assign" },
  { pattern: /\b(filter|search|query)\b/i, kind: "filter" },
  { pattern: /\b(sort|order)\b/i, kind: "sort" },
  { pattern: /\b(page|pagination|next|previous)\b/i, kind: "paginate" },
  { pattern: /\b(import|upload)\b/i, kind: "import" },
  { pattern: /\b(export|download)\b/i, kind: "export" },
  { pattern: /\b(log ?in|sign in)\b/i, kind: "login" },
  { pattern: /\b(list|browse|view|open)\b/i, kind: "read" },
];

function slug(value: string, limit = 40): string {
  assert(typeof value === "string", "slug input must be text");
  assert(value.length <= 2_000, "slug input must stay bounded");
  assert(Number.isInteger(limit) && limit >= 1 && limit <= 200, "slug limit must be bounded");
  const normalized = value.toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const bounded = normalized.slice(0, limit).replace(/-+$/g, "");
  assert(bounded.length <= limit, "slug output must respect its limit");
  return bounded.length > 0 ? bounded : "item";
}

function stableId(prefix: string, parts: readonly string[]): string {
  assert(prefix.length > 0, "stable id prefix must be non-empty");
  assert(parts.length >= 1 && parts.length <= 4, "stable id parts must be bounded");
  const raw = `${prefix}.${parts.map((part) => slug(part, 24)).join(".")}`;
  const id = raw.slice(0, INVARIANT_ID_CHARS_MAX).replace(/-+$/g, "");
  assert(id.length > 0, "stable invariant id must not be empty");
  assert(id.length <= INVARIANT_ID_CHARS_MAX, "stable invariant id must be bounded");
  return id;
}

function stableContractId(contractId: string): string {
  assert(contractId.length > 0 && contractId.length <= 64, "contract id must be bounded");
  const base = slug(contractId, 24);
  if (base === contractId && contractId.length <= 24) return `contract.${base}`;
  const digest = sha256Hex(contractId).slice(0, 16);
  const prefix = base.slice(0, Math.max(1, 24 - digest.length - 1)).replace(/-+$/g, "");
  const id = `contract.${prefix.length > 0 ? prefix : "item"}:${digest}`;
  assert(digest.length === 16, "contract id digest must be bounded");
  assert(id.length <= INVARIANT_ID_CHARS_MAX, "contract id must stay bounded");
  return id;
}

function pushUniqueCapability(list: Capability[], capability: Capability): void {
  assert(capability.id.length > 0, "capability needs id");
  assert(list.length >= 0 && list.length <= SOFTWARE_MODEL_CAPABILITIES_MAX,
    "capability list bounded");
  if (list.length >= SOFTWARE_MODEL_CAPABILITIES_MAX) return;
  if (!list.some((item) => item.id === capability.id)) list.push(capability);
  assert(list.length <= SOFTWARE_MODEL_CAPABILITIES_MAX, "capability list stays bounded");
}

function roleFromSnapshot(text: string): string[] {
  assert(typeof text === "string", "role snapshot input must be text");
  assert(text.length <= 2_000, "role snapshot input must be bounded");
  const roles: string[] = [];
  const pattern = /\b([a-z][a-z0-9_-]{1,20})\s*\/\s*[a-z0-9_-]{1,40}/gi;
  for (const match of text.slice(0, 1_000).matchAll(pattern)) {
    const role = match[1]?.toLowerCase() ?? "";
    if (role.length >= 2 && !roles.includes(role)) roles.push(role);
    if (roles.length >= 4) break;
  }
  return roles;
}

function inferFieldType(label: string): Field["type"] {
  assert(typeof label === "string", "field type label must be text");
  assert(label.length <= 500, "field type label must be bounded");
  const lower = label.toLowerCase();
  if (lower.includes("email")) return "email";
  if (lower.includes("url") || lower.includes("link")) return "url";
  if (lower.includes("price") || lower.includes("amount") || lower.includes("total")) {
    return "money";
  }
  if (lower.includes("date") || lower.includes("due")) return "date";
  if (lower.includes("count") || lower.includes("quantity") || lower.includes("number")) {
    return "integer";
  }
  if (lower.includes("title") || lower.includes("name") || lower.includes("label")) {
    return "string";
  }
  return "unknown";
}

function inferOperations(
  evidence: BlackBoxEvidence,
  elements: readonly { readonly role: string; readonly label: string }[],
): Operation[] {
  assert(elements.length <= 500, "evidence elements bounded");
  const operations: Operation[] = [];
  const seen = new Set<OperationKind>();
  const add = (kind: OperationKind, label: string, route: string | null): void => {
    if (seen.has(kind) || operations.length >= 32) return;
    seen.add(kind);
    operations.push({
      id: `operation.${kind}`,
      kind,
      entityId: null,
      label: label.slice(0, 120),
      route,
      fieldIds: [],
      roleIds: [],
      provenance: "DOM",
    });
  };
  for (const element of elements) {
    const text = `${element.role} ${element.label}`;
    for (const cue of OPERATION_CUES) {
      if (cue.pattern.test(text)) add(cue.kind, element.label.trim() || cue.kind, null);
    }
  }
  if (operations.length === 0 && evidence.snapshot.text.trim().length > 0) {
    add("read", "Read visible content", null);
  }
  assert(operations.length <= 32, "inferred operations bounded");
  return operations;
}

function inferViews(
  evidence: BlackBoxEvidence,
  profile: InvariantProfile,
  controls: readonly string[],
): View[] {
  assert(controls.length <= 500, "view controls bounded");
  let route = "/";
  try {
    route = new URL(evidence.snapshot.url).pathname || "/";
  } catch {
    route = "/";
  }
  const views: View[] = [{
    id: "view.initial",
    route,
    title: evidence.snapshot.title || route,
    controls: controls.slice(0, 40),
    queryParams: [],
    responsive: profile.scope.viewports.length > 0 ||
      RESPONSIVE_CUE.test(`${evidence.instruction}\n${evidence.targetDescription ?? ""}`),
    layoutAreas: evidence.snapshot.layoutWarnings.length > 0 ? ["main"] : [],
    provenance: "DOM",
  }];
  for (const entry of profile.scope.entryPoints) {
    if (views.length >= 12 || entry === route) continue;
    if (isIgnoredRoute(profile, entry)) continue;
    views.push({
      id: `view.${slug(entry)}`,
      route: entry,
      title: entry,
      controls: [],
      queryParams: [],
      responsive: profile.scope.viewports.length > 0,
      layoutAreas: [],
      provenance: "profile",
    });
  }
  assert(views.length <= 16, "inferred views bounded");
  return views;
}

function buildDomainModel(profile: InvariantProfile): {
  readonly entities: Entity[];
  readonly capabilities: Capability[];
} {
  assert(profile.version === 1, "domain model needs a valid profile");
  const entities: Entity[] = [];
  const capabilities: Capability[] = [];
  for (const entity of profile.domainPriors.entities.slice(0, 100)) {
    const fields: Field[] = entity.fields.map((field) => createField({
      id: `field.${entity.id}.${slug(field.name)}`,
      name: field.name,
      type: field.type,
      format: field.format ?? null,
      required: field.required,
      unique: field.unique,
      monotonic: field.monotonic,
      defaultValue: field.defaultValue ?? null,
      normalization: field.normalization,
      bounds: field.bounds,
      provenance: "profile",
      entityId: `entity.${entity.id}`,
    }));
    entities.push(createEntity({
      id: `entity.${entity.id}`,
      name: entity.name,
      description: entity.description ?? null,
      fields,
      lifecycle: ["active", "deleted"],
      provenance: "profile",
    }));
    pushUniqueCapability(capabilities, createCapability(
      `domain.entity.${entity.id}`,
      "domain",
      entity.name,
      "profile",
      { entityId: `entity.${entity.id}` },
    ));
    for (const field of fields) {
      pushUniqueCapability(capabilities, createCapability(
        `domain.field.${field.id}`,
        "domain",
        field.name,
        "profile",
        { entityId: `entity.${entity.id}`, details: { type: field.type } },
      ));
    }
  }
  for (const [format, pattern] of Object.entries(profile.domainPriors.formats).slice(0, 32)) {
    pushUniqueCapability(capabilities, createCapability(
      `domain.format.${slug(format)}`,
      "domain",
      `Format ${format}`,
      "profile",
      { details: { pattern: pattern.slice(0, 200) } },
    ));
  }
  for (const unit of Object.keys(profile.domainPriors.units).slice(0, 32)) {
    pushUniqueCapability(capabilities, createCapability(
      `domain.unit.${slug(unit)}`,
      "domain",
      `Unit ${unit}`,
      "profile",
      { details: {} },
    ));
  }
  assert(entities.length <= 100, "domain entities bounded");
  return { entities, capabilities };
}

function inferFormFields(
  elements: readonly { readonly ref: string; readonly role: string;
    readonly label: string }[],
  pageTitle: string,
): Entity | null {
  assert(elements.length <= 500, "form inference needs bounded elements");
  const inputs = elements.filter((element) => {
    const role = element.role.toLowerCase();
    return role.includes("textbox") || role.includes("searchbox") ||
      role.includes("combobox") || role.includes("checkbox") || role.includes("radio") ||
      role.includes("switch") || role.includes("input");
  }).slice(0, MAX_INFERRED_FIELDS);
  if (inputs.length === 0) return null;
  const fields: Field[] = [];
  for (const input of inputs) {
    const label = input.label.trim() || input.role;
    const name = slug(label, 32);
    if (fields.some((field) => field.name === name)) continue;
    fields.push(createField({
      id: `field.page.${name}`,
      name,
      type: inferFieldType(`${label} ${input.role}`),
      provenance: "DOM",
      entityId: "entity.page",
    }));
  }
  if (fields.length === 0) return null;
  const entity = createEntity({
    id: "entity.page",
    name: pageTitle.trim() || "Page form",
    description: "Entity inferred from visible form controls.",
    fields,
    lifecycle: ["active"],
    provenance: "DOM",
  });
  assert(entity.fields.length <= MAX_INFERRED_FIELDS, "inferred form fields bounded");
  return entity;
}

function addControlCapabilities(
  elements: readonly { readonly role: string; readonly label: string }[],
  capabilities: Capability[],
): string[] {
  assert(elements.length <= 500, "control inference needs bounded elements");
  const labels: string[] = [];
  for (const element of elements.slice(0, 60)) {
    const label = element.label.trim().slice(0, 80);
    if (label.length > 0) labels.push(`${element.role}: ${label}`);
    const id = capabilityNameFromRole(element.role.trim() || "control", label || "unnamed");
    if (capabilities.length >= 200) break;
    pushUniqueCapability(capabilities, createCapability(
      id,
      "control",
      label || element.role,
      "DOM",
      { details: { role: element.role.slice(0, 40) } },
    ));
  }
  assert(labels.length <= 60, "inferred control labels bounded");
  return labels;
}

function addProfileRoles(
  profile: InvariantProfile,
  capabilities: Capability[],
): Role[] {
  assert(profile.version === 1, "profile role derivation needs a valid profile");
  const roles: Role[] = [];
  for (const role of profile.roles.slice(0, 32)) {
    roles.push({
      id: role.id,
      name: role.id,
      description: role.description ?? null,
      usernameEnv: role.usernameEnv ?? null,
      passwordEnv: role.passwordEnv ?? null,
      visibility: [...role.expectedCapabilities],
      provenance: "profile",
    });
    pushUniqueCapability(capabilities, createCapability(
      `role.${role.id}`,
      "role",
      role.id,
      "profile",
      { roleId: role.id },
    ));
    for (const expected of role.expectedCapabilities.slice(0, 16)) {
      pushUniqueCapability(capabilities, createCapability(
        expected.startsWith("role.") ? expected : `role.${role.id}.${slug(expected)}`,
        "role",
        expected,
        "profile",
        { roleId: role.id },
      ));
    }
  }
  assert(roles.length <= 32, "profile roles bounded");
  return roles;
}

function addInferredRoles(
  evidence: BlackBoxEvidence,
  capabilities: Capability[],
  roles: Role[],
): void {
  assert(evidence.snapshot.elements.length <= 500, "inferred roles need bounded evidence");
  const login = LOGIN_CUE.test(
    `${evidence.targetDescription ?? ""}\n${evidence.snapshot.text.slice(0, 2_000)}`,
  );
  if (login && roles.length === 0) {
    roles.push({
      id: "guest",
      name: "Guest",
      description: "Unauthenticated visitor inferred from login affordance.",
      usernameEnv: null,
      passwordEnv: null,
      visibility: [],
      provenance: "DOM",
    });
    pushUniqueCapability(capabilities, createCapability(
      "role.guest",
      "role",
      "Guest",
      "DOM",
      { roleId: "guest" },
    ));
  }
  const credentialRoles = roleFromSnapshot(evidence.targetDescription ?? "");
  for (const roleId of credentialRoles) {
    if (roles.length >= 32 || roles.some((role) => role.id === roleId)) continue;
    roles.push({
      id: roleId,
      name: roleId,
      description: "Role inferred from target notes.",
      usernameEnv: null,
      passwordEnv: null,
      visibility: [],
      provenance: "brief",
    });
    pushUniqueCapability(capabilities, createCapability(
      `role.${roleId}`,
      "role",
      roleId,
      "brief",
      { roleId },
    ));
  }
  assert(roles.length <= 32, "inferred roles bounded");
}

function addRoles(
  evidence: BlackBoxEvidence,
  profile: InvariantProfile,
  capabilities: Capability[],
): Role[] {
  assert(profile.version === 1, "role construction needs profile");
  const roles = addProfileRoles(profile, capabilities);
  addInferredRoles(evidence, capabilities, roles);
  assert(roles.length <= 32, "combined roles bounded");
  return roles;
}

function baseCapabilities(
  evidence: BlackBoxEvidence,
  profile: InvariantProfile,
  views: readonly View[],
  operations: readonly Operation[],
): Capability[] {
  assert(views.length <= 16 && operations.length <= 32, "base capability inputs bounded");
  const capabilities: Capability[] = [
    createCapability("runtime", "runtime", "Runtime observation", "DOM"),
  ];
  if (evidence.hasShell) {
    capabilities.push(createCapability("api", "api", "Backend probe", "network"));
  }
  for (const view of views) {
    if (view.responsive) {
      capabilities.push(createCapability(
        "responsive",
        "responsive",
        "Responsive viewport coverage",
        view.provenance,
      ));
    }
  }
  const labels = evidence.snapshot.elements.map((item) => `${item.role} ${item.label}`).join(" ");
  if (QUERY_CUE.test(`${evidence.snapshot.text.slice(0, 5_000)} ${labels}`)) {
    capabilities.push(createCapability("query", "query", "Query or list behavior", "DOM"));
  }
  for (const operation of operations) {
    capabilities.push(createCapability(
      `operation.${operation.kind}`,
      "operation",
      operation.label,
      operation.provenance,
      { operationId: operation.id },
    ));
  }
  const hasForm = evidence.snapshot.elements.some((element) => {
    const role = element.role.toLowerCase();
    return role.includes("textbox") || role.includes("combobox") ||
      role.includes("checkbox") || role.includes("radio") || role.includes("input");
  });
  const loginLikely = LOGIN_CUE.test(
    `${evidence.targetDescription ?? ""}\n${evidence.snapshot.text.slice(0, 2_000)}`,
  );
  if (hasForm || loginLikely) {
    capabilities.push(createCapability("form", "control", "Form input", "DOM"));
  }
  if (hasForm || loginLikely) {
    capabilities.push(createCapability("operation.login",
      "operation", "Sign in", "DOM"));
  }
  if (evidence.snapshot.elements.some((element) =>
    element.role.toLowerCase().includes("link"))) {
    capabilities.push(createCapability("control.link", "control", "Navigation link", "DOM"));
  }
  if (evidence.snapshot.elements.some((element) => element.role.toLowerCase().includes("button"))) {
    capabilities.push(createCapability("control.submit", "control", "Submit control", "DOM"));
  }
  const hasResponsive = capabilities.some((item) => item.id === "responsive");
  if (profile.scope.viewports.length > 0 && !hasResponsive) {
    capabilities.push(createCapability(
      "responsive",
      "responsive",
      "Configured viewports",
      "profile",
    ));
  }
  assert(capabilities.length <= 256, "base capabilities bounded");
  return capabilities;
}

function addFieldCapabilities(entities: readonly Entity[], capabilities: Capability[]): void {
  assert(entities.length <= 100, "field capabilities need bounded entities");
  for (const entity of entities) {
    for (const field of entity.fields) {
      pushUniqueCapability(capabilities, createCapability(
        `capability.field.${field.id}`,
        "domain",
        field.name,
        field.provenance,
        { entityId: entity.id, details: { type: field.type } },
      ));
      if (field.required) {
        pushUniqueCapability(capabilities, createCapability(
          `capability.field.${field.id}.required`,
          "domain",
          `${field.name} required`,
          field.provenance,
          { entityId: entity.id },
        ));
      }
      if (field.unique) {
        pushUniqueCapability(capabilities, createCapability(
          `capability.field.${field.id}.unique`,
          "domain",
          `${field.name} unique`,
          field.provenance,
          { entityId: entity.id },
        ));
      }
    }
  }
  assert(capabilities.length <= 256, "field capabilities bounded");
}

function addModelCapabilities(
  views: readonly View[],
  operations: readonly Operation[],
  capabilities: Capability[],
): void {
  assert(views.length <= 64, "view capability inputs bounded");
  assert(operations.length <= 200, "operation capability inputs bounded");
  for (const operation of operations) {
    pushUniqueCapability(capabilities, createCapability(
      `operation.${operation.kind}`,
      "operation",
      operation.label,
      operation.provenance,
      { operationId: operation.id },
    ));
  }
  if (views.some((view) => view.responsive)) {
    pushUniqueCapability(capabilities, createCapability(
      "responsive",
      "responsive",
      "Responsive viewport coverage",
      "DOM",
    ));
  }
  const hasForm = capabilities.some((item) => item.id === "form");
  const hasSubmit = capabilities.some((item) => item.id === "operation.submit");
  if (hasForm && !hasSubmit) {
    pushUniqueCapability(capabilities, createCapability(
      "operation.submit",
      "operation",
      "Submit form",
      "DOM",
    ));
  }
}

function modelStates(views: readonly View[]): State[] {
  assert(views.length <= 64, "state derivation needs bounded views");
  assert(views.every((view) => view.route.length >= 0), "state routes must exist");
  const selfCheck = parseExpression("page.ready == true");
  return views.map((view, index) => ({
    id: index === 0 ? "state.initial" : `state.view.${slug(view.id)}`,
    name: view.title,
    route: view.route,
    selfCheck,
    provenance: view.provenance,
  }));
}

function operationPostcondition(kind: Operation["kind"]): Expression {
  assert(typeof kind === "string" && kind.length > 0, "operation kind must be present");
  assert(kind.length <= 40, "operation kind must be bounded");
  const text = kind === "create" ? "created_id in row_ids" :
    kind === "update" ? "edit_actual == edit_expected" :
      kind === "delete" ? "deleted_count == 0" :
        kind === "submit" ? "duplicate_count <= 1" :
          kind === "login" ? "unauthenticated_status >= 300" : "page.ready == true";
  return parseExpression(text);
}

function modelTransitions(
  operations: readonly Operation[],
  states: readonly State[],
): Transition[] {
  assert(operations.length <= 200, "transition operations bounded");
  assert(states.length <= 128, "transition states bounded");
  const precondition = parseExpression("page.ready == true");
  return operations.map((operation) => ({
    id: `transition.${operation.kind}`,
    description: `${operation.kind} ${operation.label}`,
    fromStateIds: states[0] === undefined ? [] : [states[0].id],
    toStateId: null,
    operationId: operation.id,
    preconditions: [precondition],
    postconditions: [operationPostcondition(operation.kind)],
    provenance: operation.provenance,
  }));
}

function symbolType(value: DataValue): Field["type"] {
  assert(value !== undefined, "symbol value must exist");
  assert(typeof value !== "function" && typeof value !== "symbol", "symbol value must be data");
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return "collection";
  if (typeof value === "object" && value !== null) return "object";
  return "string";
}

function profileSymbolNames(profile: InvariantProfile): string[] {
  assert(profile.version === 1, "symbol names need profile");
  assert(Array.isArray(profile.contracts), "profile contracts must be an array");
  const names: string[] = [];
  for (const name of Object.keys(profile.extractors)) {
    if (names.length >= 256) break;
    if (!names.includes(name)) names.push(name);
  }
  for (const contract of profile.contracts) {
    for (const name of Object.keys(contract.symbols)) {
      if (names.length >= 400) break;
      if (!names.includes(name)) names.push(name);
    }
  }
  assert(names.length <= 400, "profile symbol names bounded");
  return names;
}

function modelSymbols(
  symbols: Readonly<Record<string, DataValue>> | undefined,
  profile?: InvariantProfile,
): SoftwareModel["symbols"] {
  const entries = Object.entries(symbols ?? {}).slice(0, 500);
  const names = new Set(entries.map(([name]) => name));
  if (profile !== undefined) {
    for (const name of profileSymbolNames(profile)) {
      if (entries.length >= 500) break;
      if (names.has(name)) continue;
      names.add(name);
      entries.push([name, null]);
    }
  }
  assert(entries.length <= 500, "model symbols bounded");
  return entries.map(([name, value], index) => ({
    id: `symbol.${slug(name)}.${index}`,
    name,
    type: value === null ? "unknown" as const : symbolType(value),
    unit: null,
    value,
    provenance: "profile" as const,
    extractorId: name,
  }));
}

function targetProfile(
  evidence: BlackBoxEvidence,
  profile: InvariantProfile,
): SoftwareModel["target"] {
  assert(profile.version === 1, "target profile needs a valid profile");
  assert(evidence.targetId.length > 0 && evidence.targetName.length > 0, "target needs identity");
  return {
    id: evidence.targetId,
    name: evidence.targetName,
    description: evidence.targetDescription,
    url: evidence.snapshot.url || evidence.targetUrl,
    modes: [...profile.environment.modes],
    locales: [...profile.scope.locales],
    timezones: [...profile.scope.timezones],
    viewports: profile.scope.viewports.map((viewport) => ({
      label: viewport.label,
      width: viewport.width,
      height: viewport.height,
    })),
    observationSources: ["brief", "DOM"],
    revision: null,
    base: null,
    diffLines: 0,
    featureFlags: { ...profile.environment.featureFlags },
    seedAssumptions: [...profile.environment.seedAssumptions],
    resetHooks: [...profile.environment.resetHooks],
  };
}

export function buildBlackBoxModel(
  evidence: BlackBoxEvidence,
  profile: InvariantProfile = defaultInvariantProfile(),
  stamp: ProfileStamp | null = null,
): SoftwareModel {
  assert(evidence.snapshot.elements.length <= 500, "snapshot elements bounded");
  const capabilities: Capability[] = [];
  const controls = addControlCapabilities(evidence.snapshot.elements, capabilities);
  for (const capability of baseCapabilities(evidence, profile, [], [])) {
    pushUniqueCapability(capabilities, capability);
  }
  const operations = inferOperations(evidence, evidence.snapshot.elements);
  const views = inferViews(evidence, profile, controls);
  const roleList = addRoles(evidence, profile, capabilities);
  const domain = buildDomainModel(profile);
  const entities: Entity[] = [...domain.entities];
  for (const capability of domain.capabilities) pushUniqueCapability(capabilities, capability);
  if (entities.length < 100) {
    const inferred = inferFormFields(evidence.snapshot.elements, evidence.snapshot.title);
    if (inferred !== null) entities.push(inferred);
  }
  addFieldCapabilities(entities, capabilities);
  addModelCapabilities(views, operations, capabilities);
  const states = modelStates(views);
  const model = finalizeSoftwareModel({
    version: 1,
    target: targetProfile(evidence, profile),
    entities,
    operations,
    states,
    transitions: modelTransitions(operations, states),
    roles: roleList,
    views,
    capabilities,
    symbols: modelSymbols(evidence.snapshot.symbols, profile),
    profile: stamp,
    missingCapabilities: missingCapabilitiesFor(profile, capabilities),
  });
  assert(model.capabilities.length <= 256, "model capabilities bounded");
  return model;
}

function missingCapabilitiesFor(
  profile: InvariantProfile,
  capabilities: readonly Capability[],
): string[] {
  assert(profile.version === 1, "missing capability check needs profile");
  const ids = new Set(capabilities.map((capability) => capability.id));
  const missing: string[] = [];
  for (const contract of profile.contracts) {
    const requested = [
      ...(contract.capability === null || contract.capability === undefined
        ? []
        : [contract.capability]),
      ...contract.capabilities,
      ...contract.anyCapabilities,
    ];
    for (const id of requested) {
      if (!ids.has(id) && !missing.includes(id) && missing.length < 64) missing.push(id);
    }
  }
  for (const role of profile.roles) {
    for (const expected of role.expectedCapabilities) {
      if (!ids.has(expected) && !missing.includes(expected) && missing.length < 64) {
        missing.push(expected);
      }
    }
  }
  assert(missing.length <= 64, "missing capability list must stay bounded");
  return missing;
}

function sourceClaimCapabilities(claims: readonly SourceClaim[]): Capability[] {
  assert(claims.length <= MAX_SOURCE_CLAIMS, "source claims bounded");
  const capabilities: Capability[] = [];
  for (const claim of claims.slice(0, MAX_SOURCE_CLAIMS)) {
    const provenance: ModelProvenance = claim.provenance === "database" ? "database" :
      claim.provenance === "diff" ? "diff" : claim.provenance === "schema" ? "schema" :
        claim.provenance === "source" ? "source" : "source";
    pushUniqueCapability(capabilities, createCapability(
      `source.${claim.kind}`,
      claim.kind === "api" ? "api" : claim.kind === "role" ? "role" : "schema",
      claim.subject.slice(0, 160),
      provenance,
      { details: { claimId: claim.id } },
    ));
    pushUniqueCapability(capabilities, createCapability(
      `source.claim.${slug(claim.id, 48)}`,
      "domain",
      claim.statement.slice(0, 160),
      provenance,
      { details: { kind: claim.kind } },
    ));
    if (claim.roleId !== null && claim.roleId.length > 0) {
      pushUniqueCapability(capabilities, createCapability(
        `role.${claim.roleId}`,
        "role",
        claim.roleId,
        provenance,
        { roleId: claim.roleId },
      ));
    }
  }
  assert(capabilities.length <= 200, "source claim capabilities bounded");
  return capabilities;
}

function diffClaims(evidence: WhiteBoxEvidence): SourceClaim[] {
  assert(evidence.diff.length <= 2_000_000, "white-box diff bounded");
  const lines = evidence.diff.split(/\r?\n/).slice(0, 4_000);
  const perFile = new Map<string, { added: number; removed: number }>();
  let current: string | null = null;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const match = /b\/([^\s]{1,300})$/.exec(line);
      current = match?.[1] ?? null;
      if (current !== null && !perFile.has(current) && perFile.size < 16) {
        perFile.set(current, { added: 0, removed: 0 });
      }
      continue;
    }
    if (current === null) continue;
    const counts = perFile.get(current);
    if (counts === undefined) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) counts.added += 1;
    if (line.startsWith("-") && !line.startsWith("---")) counts.removed += 1;
  }
  const claims: SourceClaim[] = [];
  for (const [path, counts] of perFile) {
    if (claims.length >= 16) break;
    const total = counts.added + counts.removed;
    if (total === 0) continue;
    claims.push({
      id: `diff-${String(claims.length + 1).padStart(2, "0")}`,
      kind: "diff",
      subject: path,
      statement: `Diff changes ${path} (${counts.added} added, ${counts.removed} removed) ` +
        "must preserve intended runtime behavior.",
      provenance: "diff",
      path,
      entryPath: null,
      roleId: null,
      templateId: "differential.base_head",
      formulaText: null,
      confidence: "hypothesis",
    });
  }
  assert(claims.length <= 16, "diff claims bounded");
  return claims;
}

function normalizeWhiteClaims(evidence: WhiteBoxEvidence): SourceClaim[] {
  assert(Array.isArray(evidence.claims), "white-box claims must be a list");
  assert(evidence.claims.length <= MAX_SOURCE_CLAIMS, "white-box claims bounded");
  return evidence.claims.slice(0, MAX_SOURCE_CLAIMS).map((claim): SourceClaim => ({
    id: claim.id,
    kind: claim.kind,
    subject: claim.subject,
    statement: claim.statement,
    provenance: claim.provenance === "diff" ? "diff" :
      claim.provenance === "database" ? "database" :
        claim.provenance === "schema" ? "schema" :
          claim.provenance === "brief" ? "brief" : "source",
    path: claim.path ?? null,
    entryPath: claim.entryPath ?? null,
    roleId: claim.roleId ?? claim.roleName ?? null,
    templateId: claim.templateId ?? null,
    formulaText: claim.formulaText ?? null,
    confidence: claim.confidence ?? "supported",
  }));
}

function changedEntityFor(claims: readonly SourceClaim[]): Entity | null {
  assert(claims.length <= MAX_SOURCE_CLAIMS, "changed entity claims must be bounded");
  const fields: Field[] = [];
  for (const claim of claims) {
    if (claim.kind !== "field" && claim.kind !== "schema" && claim.kind !== "database") {
      continue;
    }
    const name = slug(claim.subject, 32);
    if (fields.some((field) => field.name === name) || fields.length >= 32) continue;
    fields.push(createField({
      id: `field.changed.${name}`,
      name,
      type: "unknown",
      provenance: claim.provenance === "database" ? "database" : "source",
      entityId: "entity.changed",
    }));
  }
  if (fields.length === 0) return null;
  assert(fields.length <= 32, "changed entity fields bounded");
  return createEntity({
    id: "entity.changed",
    name: "Changed domain data",
    description: "Fields inferred from source claims.",
    fields,
    provenance: "source",
  });
}

export function buildWhiteBoxModel(
  evidence: WhiteBoxEvidence,
  profile: InvariantProfile = defaultInvariantProfile(),
  stamp: ProfileStamp | null = null,
): SoftwareModel {
  assert(evidence.changedFiles.length <= 60, "changed files bounded");
  const base = buildBlackBoxModel(evidence.blackBox, profile, stamp);
  const claims = [
    ...normalizeWhiteClaims(evidence),
    ...diffClaims(evidence),
  ].slice(0, MAX_SOURCE_CLAIMS);
  const capabilities = [...base.capabilities];
  for (const capability of sourceClaimCapabilities(claims)) {
    pushUniqueCapability(capabilities, capability);
  }
  pushUniqueCapability(capabilities, createCapability(
    "diff.changed",
    "domain",
    `Changed files: ${evidence.changedFiles.length}`,
    "diff",
    {
      details: {
        files: evidence.changedFiles.length,
        lines: evidence.diff.split(/\r?\n/).length,
      },
    },
  ));
  pushUniqueCapability(capabilities, createCapability(
    "diff.revision",
    "domain",
    `Revision ${evidence.revision.slice(0, 80)}`,
    "diff",
    { details: { revision: evidence.revision.slice(0, 80) } },
  ));
  if (evidence.base !== null && evidence.base.length > 0) {
    pushUniqueCapability(capabilities, createCapability(
      "diff.base",
      "domain",
      `Base ${evidence.base.slice(0, 80)}`,
      "diff",
      { details: { base: evidence.base.slice(0, 80) } },
    ));
  }
  const entities = [...base.entities];
  if (!entities.some((entity) => entity.id === "entity.changed")) {
    const changed = changedEntityFor(claims);
    if (changed !== null) entities.push(changed);
  }
  const observationSources = Array.from(new Set<ModelProvenance>([
    ...base.target.observationSources,
    "source",
    "diff",
  ]));
  const model = finalizeSoftwareModel({
    ...base,
    target: {
      ...base.target,
      observationSources,
      revision: evidence.revision.slice(0, 100),
      base: evidence.base === null ? null : evidence.base.slice(0, 100),
      diffLines: Math.min(4_000, evidence.diff.split(/\r?\n/).length),
    },
    entities,
    capabilities,
    missingCapabilities: missingCapabilitiesFor(profile, capabilities),
  });
  assert(model.capabilities.length <= 256, "white-box capabilities bounded");
  return model;
}

function customTemplatePack(
  pack: InvariantProfile["templatePacks"][number],
): InvariantTemplatePack | null {
  assert(pack.id.length > 0, "template pack config needs id");
  if (pack.templates.length === 0) return null;
  const templates: InvariantTemplate[] = pack.templates.map((item) => ({
    id: item.id,
    packId: pack.id,
    packVersion: pack.version,
    kind: item.kind,
    scope: item.scope,
    title: item.title,
    statement: item.statement,
    legacyOracleTemplate: item.legacyOracleTemplate,
    provenance: item.provenance,
    oracleKind: item.oracleKind,
    temporalKind: item.temporal ?? null,
    withinSteps: item.withinSteps ?? null,
    priority: pack.priority,
    confirmationPolicy: pack.confirmationPolicy,
    capabilityKinds: [...item.capabilityKinds],
    requiredCapabilities: [...item.requiredCapabilities],
    anyCapabilities: [...item.anyCapabilities],
    requiredSymbols: [...item.requiredSymbols],
    formulaText: item.formula ?? null,
    probe: makeProbe({
      strategy: item.probe.strategy,
      navigate: item.probe.navigate ?? null,
      actions: item.probe.actions.map((action) => probeAction(action.kind, {
        target: action.target ?? null,
        value: action.value ?? null,
        width: action.width ?? null,
        height: action.height ?? null,
      })),
      inputRequirements: item.probe.inputRequirements,
      shrinkHints: item.probe.shrinkHints,
    }),
    cost: { ...item.cost },
    tags: [...item.tags],
    version: item.version ?? pack.version,
  }));
  const built: InvariantTemplatePack = {
    id: pack.id,
    version: pack.version,
    description: `Profile template pack ${pack.id}`,
    templates,
  };
  assert(built.templates.length === templates.length, "custom templates preserved");
  return built;
}

function profileTemplatePacks(profile: InvariantProfile): InvariantTemplatePack[] {
  assert(profile.version === 1, "template pack derivation needs profile");
  const packs: InvariantTemplatePack[] = [];
  for (const config of profile.templatePacks) {
    const pack = customTemplatePack(config);
    if (pack !== null) packs.push(pack);
  }
  assert(packs.length <= profile.templatePacks.length, "custom pack count bounded");
  return packs;
}

function registryFor(
  input: DerivationInput,
): ReadonlyMap<string, InvariantTemplate> {
  assert(input.profile.version === 1, "registry needs profile");
  if (input.templates !== undefined) return input.templates;
  const custom = profileTemplatePacks(input.profile);
  return custom.length === 0 ? templateRegistry() : templateRegistry(custom);
}

function templateProbe(template: InvariantTemplate, navigate: string | null): InvariantProbe {
  assert(template.id.length > 0, "template needs id for probe");
  assert(navigate === null || navigate.length > 0, "template probe navigate must be valid");
  return {
    strategy: template.probe.strategy,
    navigate: navigate ?? template.probe.navigate,
    actions: [...template.probe.actions],
    inputRequirements: [...template.probe.inputRequirements],
    shrinkHints: [...template.probe.shrinkHints],
  };
}

function templateOracle(template: InvariantTemplate, tolerance: number): InvariantOracle {
  assert(template.id.length > 0, "template needs id for oracle");
  assert(Number.isFinite(tolerance) && tolerance >= 0, "template oracle tolerance must be valid");
  if (template.oracleKind === "detector") {
    const detector = template.id.includes("console") ? "console_error" :
      template.id.includes("page_error") ? "page_error" :
        template.id.includes("http_5xx") ? "http_5xx" :
          (template.id.includes("http_4xx") || template.id.includes("4xx")) ? "http_4xx" :
          template.id.includes("request_failure") ? "request_failure" : "any";
    return { kind: "detector", detector, tolerance: null };
  }
  if (template.oracleKind === "layout_issue") {
    return { kind: "layout_issue", warning: null, tolerance: null };
  }
  if (template.oracleKind === "temporal") {
    return { kind: "temporal", tolerance };
  }
  if (template.oracleKind === "expression") {
    return { kind: "expression", tolerance };
  }
  return { kind: "legacy", legacyKind: template.legacyOracleTemplate, tolerance };
}

const DEFAULT_IMPLICATION_CONSEQUENT = "page.ready == true";

function temporalFromOperator(
  operator: TemporalFormula["kind"],
  expression: Expression,
  withinSteps: number | null | undefined,
): TemporalFormula {
  assert(operator.length > 0, "temporal operator must exist");
  assert(expression.kind.length > 0, "temporal expression must exist");
  if (operator === "implies") {
    if (expression.kind === "binary" && expression.operator === "implies") {
      return temporalImplies(
        temporalPredicate(expression.left),
        temporalPredicate(expression.right),
      );
    }
    return temporalImplies(
      temporalPredicate(expression),
      temporalPredicate(parseExpression(DEFAULT_IMPLICATION_CONSEQUENT)),
    );
  }
  const predicate = temporalPredicate(expression);
  if (operator === "within") return temporalWithin(withinSteps ?? 3, predicate);
  if (operator === "next") return temporalNext(predicate);
  if (operator === "eventually") return temporalEventually(predicate);
  return temporalAlways(predicate);
}

function temporalForTemplate(
  template: InvariantTemplate,
  predicateExpression: Expression,
): TemporalFormula {
  assert(template.id.length > 0, "temporal template needs id");
  if (template.temporalKind !== null && template.temporalKind !== undefined) {
    return temporalFromOperator(template.temporalKind, predicateExpression,
      template.withinSteps);
  }
  if (template.id.endsWith(".implies")) {
    return temporalFromOperator("implies", predicateExpression, null);
  }
  if (template.id.endsWith(".within")) {
    return temporalFromOperator("within", predicateExpression, template.withinSteps);
  }
  if (template.id.endsWith(".next")) {
    return temporalFromOperator("next", predicateExpression, null);
  }
  if (template.id.endsWith(".eventually") || template.id.includes("loading_resolves") ||
    template.id.includes("error_clears")) {
    return temporalFromOperator("eventually", predicateExpression, null);
  }
  return temporalFromOperator("always", predicateExpression, null);
}

function templateFormulaState(
  template: InvariantTemplate,
  formula: Expression | null,
  temporal: TemporalFormula | null,
): { readonly formula: Expression | null; readonly temporal: TemporalFormula | null } {
  assert(template.id.length > 0, "template formula state needs template");
  if (template.oracleKind === "temporal") {
    if (temporal !== null) return { formula: null, temporal };
    assert(template.formulaText !== null && template.formulaText !== undefined,
      "temporal template needs a formula");
    const parsed = parseExpression(template.formulaText);
    return { formula: null, temporal: temporalForTemplate(template, parsed) };
  }
  if (template.oracleKind !== "expression") {
    return { formula: null, temporal: null };
  }
  if (formula !== null) return { formula, temporal: null };
  if (temporal !== null) return { formula: null, temporal };
  if (template.formulaText === null || template.formulaText === undefined) {
    return { formula: null, temporal: null };
  }
  return { formula: parseExpression(template.formulaText), temporal: null };
}

function templatePackPolicy(
  profile: InvariantProfile,
  template: InvariantTemplate,
): { readonly priority: number; readonly confirmationPolicy: string } {
  assert(profile.version === 1 && template.id.length > 0, "template policy needs inputs");
  const config = profile.templatePacks.find((pack) => pack.id === template.packId);
  const priority = config?.priority ?? template.priority ?? 3;
  const confirmationPolicy = config?.confirmationPolicy ?? template.confirmationPolicy ?? "default";
  assert(Number.isInteger(priority) && priority >= 1 && priority <= 5, "priority must be bounded");
  assert(confirmationPolicy.length > 0, "confirmation policy must exist");
  return { priority, confirmationPolicy };
}

function instantiateTemplate(
  template: InvariantTemplate,
  input: {
    readonly id: string;
    readonly subject: string;
    readonly kind?: InvariantKind;
    readonly scope?: InvariantScope;
    readonly provenance?: InvariantProvenance;
    readonly confidence?: Invariant["confidence"];
    readonly appliesWhen: AppliesWhen;
    readonly probe: InvariantProbe;
    readonly oracle: InvariantOracle;
    readonly profile: InvariantProfile;
    readonly profileHash: string | null;
    readonly symbols: readonly string[];
    readonly sourceRefs: readonly string[];
    readonly formula?: Expression | null;
    readonly temporal?: TemporalFormula | null;
    readonly statement?: string;
    readonly version?: string;
  },
): Invariant {
  assert(template.id.length > 0, "instantiate needs template id");
  const provenance = input.provenance ?? template.provenance;
  const confidence = input.confidence ?? defaultConfidenceFor(provenance);
  assert(isProvenanceAdmissible(provenance, "white-box") || provenance === "source" ||
    provenance === "diff" || provenance === "database", "provenance must be known");
  const parsed = templateFormulaState(
    template,
    input.formula ?? null,
    input.temporal ?? null,
  );
  const policy = templatePackPolicy(input.profile, template);
  const invariant = makeInvariant({
    id: input.id,
    title: template.title,
    kind: input.kind ?? template.kind,
    scope: input.scope ?? template.scope,
    statement: input.statement ??
      template.statement.replaceAll("{subject}", input.subject.slice(0, 120)),
    formula: parsed.formula,
    temporal: parsed.temporal,
    appliesWhen: input.appliesWhen,
    provenance,
    confidence,
    validationStatus: "untested",
    armVisibility: armVisibilityFor(provenance),
    probe: input.probe,
    oracle: input.oracle,
    cost: { ...template.cost },
    version: `${template.version}:${input.version ?? input.profile.revision}`,
    templateId: template.id,
    templatePack: template.packId,
    profileId: input.profile.id,
    profileRevision: input.profile.revision,
    profileHash: input.profileHash,
    sourceRefs: [...input.sourceRefs],
    symbols: [...input.symbols],
    tags: [
      ...template.tags,
      `priority:${policy.priority}`,
      `confirmation:${policy.confirmationPolicy}`,
      `collation:${input.profile.tolerances.collation}`,
      `subject:${sha256Hex(input.subject).slice(0, 16)}`,
    ],
  });
  assert(invariant.templateId === template.id, "instantiated invariant keeps template id");
  return invariant;
}

function applicability(
  template: InvariantTemplate,
  capabilities: readonly string[],
  symbols: readonly string[],
  responsive: boolean | null,
): AppliesWhen {
  assert(template.id.length > 0, "applicability needs template");
  assert(capabilities.length <= 256 && symbols.length <= 128, "applicability inputs bounded");
  return {
    ...emptyAppliesWhen(),
    allCapabilities: [...new Set([...template.requiredCapabilities, ...capabilities])],
    anyCapabilities: [...template.anyCapabilities],
    requiredSymbols: [...new Set([...template.requiredSymbols, ...symbols])],
    responsive,
  };
}

function disabledTemplatePacks(profile: InvariantProfile): ReadonlySet<string> {
  assert(profile.version === 1, "template disable list needs profile");
  const disabled = profile.templatePacks.filter((pack) => !pack.enabled)
    .map((pack) => pack.id);
  assert(disabled.length <= profile.templatePacks.length, "disabled pack subset bounded");
  return new Set(disabled);
}

function templateIsEnabled(
  template: InvariantTemplate,
  disabledPacks: ReadonlySet<string>,
): boolean {
  assert(template.id.length > 0, "template enable check needs template");
  assert(typeof disabledPacks.has === "function", "disabled packs must be a set");
  return !disabledPacks.has(template.packId);
}

function runtimeInvariants(
  input: DerivationInput,
  registry: ReadonlyMap<string, InvariantTemplate>,
  disabled: ReadonlySet<string>,
  navigate: string | null,
): Invariant[] {
  assert(registry.size >= BUILTIN_TEMPLATES.length, "registry must include built-ins");
  const output: Invariant[] = [];
  for (const template of registry.values()) {
    if (template.packId !== "implicit_runtime" || !templateIsEnabled(template, disabled)) continue;
    if (output.length >= 16) break;
    output.push(instantiateTemplate(template, {
      id: template.id,
      subject: "The application",
      appliesWhen: applicability(template, ["runtime"], [], null),
      probe: templateProbe(template, navigate),
      oracle: templateOracle(template, input.profile.tolerances.rounding),
      profile: input.profile,
      profileHash: input.profileHash,
      symbols: [],
      sourceRefs: [],
    }));
  }
  assert(output.length <= 16, "runtime invariants bounded");
  return output;
}

function templateInvariant(
  input: DerivationInput,
  templateId: string,
  subject: string,
  options: {
    readonly capabilities?: readonly string[];
    readonly symbols?: readonly string[];
    readonly navigate?: string | null;
    readonly provenance?: InvariantProvenance;
    readonly confidence?: Invariant["confidence"];
    readonly sourceRefs?: readonly string[];
    readonly formula?: Expression | null;
    readonly temporal?: TemporalFormula | null;
    readonly probe?: InvariantProbe;
    readonly oracle?: InvariantOracle;
  } = {},
): Invariant | null {
  assert(input.model.version === 1, "template invariant needs a valid model");
  assert(templateId.length > 0 && subject.length <= 500, "template invariant inputs bounded");
  const registry = registryFor(input);
  const template = registry.get(templateId);
  if (template === undefined) return null;
  const provenance = options.provenance ?? template.provenance;
  const navigate = options.navigate ?? null;
  return instantiateTemplate(template, {
    id: stableId(template.id, [subject]),
    subject,
    appliesWhen: applicability(
      template,
      options.capabilities ?? [],
      options.symbols ?? [],
      template.kind === "visual_layout" ? true : null,
    ),
    probe: options.probe ?? templateProbe(template, navigate),
    oracle: options.oracle ?? templateOracle(template, input.profile.tolerances.rounding),
    profile: input.profile,
    profileHash: input.profileHash,
    symbols: options.symbols ?? [],
    sourceRefs: options.sourceRefs ?? [],
    provenance,
    confidence: options.confidence,
    formula: options.formula ?? null,
    temporal: options.temporal ?? null,
  });
}

type InvariantAdder = (templateId: string, subject: string, extra?: {
  readonly capabilities?: readonly string[];
  readonly formula?: Expression | null;
}) => void;

function baseInvariantAdder(
  add: InvariantAdder,
): (templateId: string, subject: string, capability: string) => void {
  assert(typeof add === "function", "base invariant adder must be callable");
  return (templateId, subject, capability) => {
    add(templateId, subject, { capabilities: [capability] });
  };
}

function runtimeBaseInvariants(
  capabilities: ReadonlySet<string>,
  withCap: (templateId: string, subject: string, capability: string) => void,
): void {
  assert(capabilities instanceof Set, "runtime base needs capability set");
  assert(capabilities.size <= 256, "runtime base capabilities bounded");
  if (!capabilities.has("runtime")) return;
  withCap("temporal.always", "Ready state", "runtime");
  withCap("temporal.eventually", "Progress state", "runtime");
  withCap("temporal.loading_resolves", "Loading state", "runtime");
  withCap("temporal.error_clears_or_actionable", "Error recovery", "runtime");
  withCap("temporal.implies", "Loading to ready", "runtime");
  if (capabilities.has("control") || capabilities.has("control.submit") ||
    capabilities.has("operation.submit")) {
    withCap("temporal.next", "Next interaction state", "runtime");
    withCap("temporal.within", "Bounded transition state", "runtime");
  }
  if (capabilities.has("form")) {
    withCap("field.required", "Form inputs", "form");
    withCap("field.format", "Form fields", "form");
    withCap("temporal.validation_preserves_input", "Validation input", "form");
  }
}

function operationWriteInvariants(
  capabilities: ReadonlySet<string>,
  withCap: (templateId: string, subject: string, capability: string) => void,
): void {
  assert(capabilities instanceof Set, "operation write base needs capability set");
  assert(capabilities.size <= 256, "operation write capabilities bounded");
  if (capabilities.has("operation.update")) {
    withCap("operation.edit_reflects", "Edited record", "operation.update");
    withCap("operation.inverse_restores", "Inverse update", "operation.update");
    withCap("operation.stale_record_rejected", "Stale update", "operation.update");
  }
  if (capabilities.has("operation.delete")) {
    withCap("operation.delete_disappears", "Deleted record", "operation.delete");
    withCap("operation.inverse_restores", "Inverse delete", "operation.delete");
    withCap("operation.stale_record_rejected", "Stale delete", "operation.delete");
  }
  if (capabilities.has("operation.read")) {
    withCap("operation.read_matches_write", "Read after write", "operation.read");
  }
  if (capabilities.has("operation.create")) {
    withCap("operation.create_appears", "Created record", "operation.create");
  }
  if (capabilities.has("operation.login")) {
    withCap("role_security.protected_route_auth", "Login boundary", "operation.login");
  }
}

function operationBaseInvariants(
  capabilities: ReadonlySet<string>,
  model: DerivationInput["model"],
  withCap: (templateId: string, subject: string, capability: string) => void,
): void {
  assert(model.version === 1, "operation base needs model");
  assert(capabilities instanceof Set, "operation base needs capability set");
  operationWriteInvariants(capabilities, withCap);
  if (capabilities.has("control.submit")) {
    withCap("operation.repeated_submit_idempotent", "Repeated submission", "control.submit");
    withCap("operation.stale_dialog_handled", "Stale dialog", "control.submit");
  }
  if (capabilities.has("operation.submit")) {
    withCap("operation.repeated_submit_idempotent", "Submit", "operation.submit");
    withCap("operation.stale_dialog_handled", "Submit dialog", "operation.submit");
  }
  const linkCapability = model.capabilities.find((item) =>
    item.id === "control.link" || item.id.startsWith("control.link.")
  )?.id ?? "";
  if (linkCapability.length > 0) {
    withCap("operation.navigation_ok", "Visible navigation", linkCapability);
  }
}

function queryBaseInvariants(
  withCap: (templateId: string, subject: string, capability: string) => void,
): void {
  assert(typeof withCap === "function", "query base needs adder");
  const entries: readonly (readonly [string, string])[] = [
    ["collection.count_equals_rows", "List count and rows"],
    ["collection.membership", "Collection membership"],
    ["collection.exclusion", "Collection exclusion"],
    ["collection.uniqueness", "Row uniqueness"],
    ["collection.ordering", "Result ordering"],
    ["collection.filter_subset", "Filtered results"],
    ["collection.conjunction_narrowing", "Conjunction narrowing"],
    ["collection.sort_permutation", "Sort permutation"],
    ["collection.pagination_partition", "Pagination partition"],
    ["collection.page_size_limits", "Page size bounds"],
    ["collection.reload_stability", "Query state reload"],
    ["metamorphic.filtering", "Query filter relation"],
    ["metamorphic.pagination", "Query pagination relation"],
    ["differential.list_detail", "List detail parity"],
    ["differential.summary_count_rows", "Summary count rows"],
  ];
  for (const [templateId, subject] of entries) withCap(templateId, subject, "query");
  assert(entries.length <= 16, "query base entries bounded");
}

function domainBaseInvariants(
  capabilities: ReadonlySet<string>,
  withCap: (templateId: string, subject: string, capability: string) => void,
): void {
  assert(capabilities instanceof Set, "domain base needs capability set");
  assert(capabilities.size <= 256, "domain base capabilities bounded");
  if (capabilities.has("query")) queryBaseInvariants(withCap);
  if (capabilities.has("api")) {
    withCap("differential.api_render", "API and rendered state", "api");
    withCap("metamorphic.api_ui_agreement", "API and UI agreement", "api");
  }
  if (capabilities.has("responsive")) {
    withCap("visual_layout.element_within_viewport", "Primary controls", "responsive");
    withCap("visual_layout.no_unintentional_overlap", "Page content", "responsive");
    withCap("visual_layout.essential_text_not_clipped", "Essential text", "responsive");
    withCap("visual_layout.responsive_property", "Responsive layout", "responsive");
  }
  const controlCapability = [...capabilities].find((id) =>
    id === "control" || id.startsWith("control.")
  ) ?? "";
  if (controlCapability.length > 0) {
    withCap("visual_layout.accessible_role_label", "Accessible controls", controlCapability);
  }
}

function roleBaseInvariants(
  model: DerivationInput["model"],
  withCap: (templateId: string, subject: string, capability: string) => void,
): void {
  assert(model.version === 1, "role base needs model");
  const roleCapabilities = model.capabilities
    .filter((item) => item.kind === "role")
    .map((item) => item.id)
    .slice(0, 8);
  for (const roleCapability of roleCapabilities) {
    const label = roleCapability.slice(0, 80);
    withCap("role_security.protected_route_auth", `Protected routes ${label}`, roleCapability);
    withCap("role_security.role_visibility", `Role controls ${label}`, roleCapability);
    withCap("role_security.operation_permission", `Role operations ${label}`, roleCapability);
    withCap("role_security.direct_url_boundary", `Direct URL ${label}`, roleCapability);
    withCap("role_security.cross_tenant_boundary", `Tenant boundary ${label}`, roleCapability);
    withCap("metamorphic.role_difference", `Role difference ${label}`, roleCapability);
    withCap("differential.role_difference", `Role differential ${label}`, roleCapability);
  }
  assert(roleCapabilities.length <= 8, "role base capability subset bounded");
}

function diffBaseInvariants(
  capabilities: ReadonlySet<string>,
  withCap: (templateId: string, subject: string, capability: string) => void,
): void {
  assert(capabilities instanceof Set, "diff base needs capability set");
  assert(capabilities.size <= 256, "diff base capabilities bounded");
  if (!capabilities.has("diff.changed")) return;
  withCap("differential.base_head", "Base and head behavior", "diff.changed");
  withCap("differential.source_path", "Changed control-flow paths", "diff.changed");
}

function capabilityBaseInvariants(
  input: DerivationInput,
  add: InvariantAdder,
  capabilities: ReadonlySet<string>,
  firstRoute: string | null,
): void {
  assert(input.model.capabilities.length <= 256, "base capability invariants bounded");
  const withCap = baseInvariantAdder(add);
  runtimeBaseInvariants(capabilities, withCap);
  operationBaseInvariants(capabilities, input.model, withCap);
  domainBaseInvariants(capabilities, withCap);
  roleBaseInvariants(input.model, withCap);
  if (input.arm === "white-box") diffBaseInvariants(capabilities, withCap);
  assert(firstRoute === null || firstRoute.length > 0, "first route must be valid");
}

function metamorphicInvariants(
  input: DerivationInput,
  output: Invariant[],
  firstRoute: string | null,
): void {
  assert(output.length <= 120, "metamorphic output bounded before append");
  for (const relation of applicableMetamorphicRelations(input.model.capabilities)) {
    if (output.length >= 120) break;
    const template = registryFor(input).get(relation.templateId);
    if (template === undefined) continue;
    const invariant = templateInvariant(input, relation.templateId, relation.description, {
      navigate: firstRoute,
      capabilities: relation.requiredCapabilities,
    });
    if (invariant !== null) output.push(invariant);
  }
  assert(output.length <= 130, "metamorphic output bounded after append");
}

function fieldModelInvariants(input: DerivationInput, output: Invariant[]): void {
  assert(input.model.version === 1, "field invariants need a valid model");
  assert(output.length <= 230, "field invariant output must stay bounded");
  for (const entity of input.model.entities) {
    for (const field of entity.fields) {
      if (output.length >= 200) return;
      const subject = `${entity.name} ${field.name}`.trim();
      const caps = [`capability.field.${field.id}`];
      const addField = (templateId: string): void => {
        const invariant = templateInvariant(input, templateId, subject, { capabilities: caps });
        if (invariant !== null) output.push(invariant);
      };
      addField("field.equality");
      if (field.required) addField("field.required");
      if (field.unique) addField("field.uniqueness");
      if (field.type === "enum") {
        addField("field.domain");
        addField("field.finite_set");
      }
      if (field.format !== null || field.type === "email" || field.type === "url" ||
        field.type === "date") addField("field.format");
      if (field.defaultValue !== null) addField("field.default");
      if (field.normalization.length > 0) addField("field.normalization");
      if (field.monotonic) addField("field.monotonicity");
      const numeric = field.type === "number" || field.type === "integer" ||
        field.type === "money";
      const hasRange = field.bounds.min !== null || field.bounds.max !== null;
      if (hasRange || field.bounds.minLength !== null || field.bounds.maxLength !== null ||
        field.bounds.pattern !== null) {
        addField("field.bounds");
        if (numeric && hasRange) addField("field.range");
      }
    }
  }
}

function fieldDrivenInvariants(input: DerivationInput, output: Invariant[]): void {
  assert(input.model.version === 1, "field invariants need a model");
  fieldModelInvariants(input, output);
  assert(output.length <= 230, "field invariants bounded");
}

function customTemplateInvariants(input: DerivationInput, output: Invariant[]): void {
  const registry = registryFor(input);
  const builtinIds = new Set(BUILTIN_TEMPLATES.map((template) => template.id));
  const capabilities = input.model.capabilities;
  const firstRoute = input.model.views[0]?.route ?? null;
  for (const template of registry.values()) {
    if (output.length >= 220 || builtinIds.has(template.id)) continue;
    const config = input.profile.templatePacks.find((pack) => pack.id === template.packId);
    if (config !== undefined && !config.enabled) continue;
    if (template.requiredCapabilities.some((capability) =>
      !capabilities.some((item) => capabilitySatisfies(item, capability))
    )) {
      continue;
    }
    if (template.anyCapabilities.length > 0 &&
      !template.anyCapabilities.some((capability) =>
        capabilities.some((item) => capabilitySatisfies(item, capability))
      )) {
      continue;
    }
    const oracle = templateOracle(template, input.profile.tolerances.rounding);
    const invariant = templateInvariant(input, template.id, template.title, {
      navigate: firstRoute,
      capabilities: template.requiredCapabilities,
      symbols: template.requiredSymbols,
      provenance: template.provenance,
      probe: templateProbe(template, firstRoute),
      oracle,
    });
    if (invariant !== null) output.push(invariant);
  }
  assert(output.length <= 230, "custom template invariants bounded");
}

function capabilityDrivenInvariants(input: DerivationInput): Invariant[] {
  assert(input.model.capabilities.length <= 256, "capability-driven derivation bounded");
  const output: Invariant[] = [];
  const capabilities = new Set(input.model.capabilities.map((item) => item.id));
  const firstRoute = input.model.views[0]?.route ?? null;
  const add: InvariantAdder = (templateId, subject, extra) => {
    if (output.length >= 180) return;
    const invariant = templateInvariant(input, templateId, subject, {
      navigate: firstRoute,
      capabilities: extra?.capabilities,
      formula: extra?.formula,
    });
    if (invariant !== null) output.push(invariant);
  };
  capabilityBaseInvariants(input, add, capabilities, firstRoute);
  metamorphicInvariants(input, output, firstRoute);
  fieldDrivenInvariants(input, output);
  customTemplateInvariants(input, output);
  assert(output.length <= 240, "capability invariants bounded");
  return output;
}

function briefRequirements(brief: string): string[] {
  assert(typeof brief === "string", "brief must be text");
  const clauses = brief.split(/(?<=[.!?])\s+|\n+/)
    .map((clause) => clause.replace(/\s+/g, " ").trim())
    .filter((clause) => clause.length >= 12 && clause.length <= 300);
  const matched = clauses.filter((clause) => REQUIREMENT_CUE.test(clause));
  const selected = matched.slice(0, MAX_BRIEF_REQUIREMENTS);
  assert(selected.length <= MAX_BRIEF_REQUIREMENTS, "brief requirements bounded");
  assert(selected.every((clause) => clause.length > 0), "brief requirements non-empty");
  return selected;
}

function briefInvariants(input: DerivationInput): Invariant[] {
  assert(input.brief.length <= 20_000, "brief input must stay bounded");
  const requirements = briefRequirements(input.brief);
  const output: Invariant[] = [];
  const registry = registryFor(input);
  const template = registry.get("implicit_runtime.blank_shell") ??
    BUILTIN_TEMPLATES.find((item) => item.kind === "contract");
  if (template === undefined) return output;
  const navigate = input.model.views[0]?.route ?? null;
  for (let index = 0; index < requirements.length; index += 1) {
    const statement = requirements[index];
    if (statement === undefined) continue;
    const invariant = instantiateTemplate(template, {
      id: stableId("brief.requirement", [String(index + 1), statement]),
      subject: statement,
      kind: "contract",
      scope: "global",
      provenance: "brief",
      confidence: "confirmed",
      appliesWhen: applicability(template, [], [], null),
      probe: makeProbe({
        strategy: "Exercise the stated requirement with valid and invalid input.",
        navigate,
        actions: [probeAction("snapshot")],
        shrinkHints: ["Keep only actions needed to observe the requirement."],
      }),
      oracle: { kind: "legacy", legacyKind: "custom_observed", tolerance: null },
      profile: input.profile,
      profileHash: input.profileHash,
      symbols: [],
      sourceRefs: ["brief"],
      statement,
    });
    output.push(invariant);
  }
  assert(output.length <= MAX_BRIEF_REQUIREMENTS, "brief invariants bounded");
  return output;
}

function parseTemporalForContract(contract: ProfileContract): {
  readonly formula: Expression | null;
  readonly temporal: TemporalFormula | null;
} {
  assert(contract.id.length > 0, "contract needs id");
  if (contract.oracle.kind !== "expression") {
    return { formula: null, temporal: null };
  }
  const parsedExpression = parseExpression(contract.statement);
  const operator = contract.temporal;
  if (operator === null || operator === undefined) {
    const expression = contract.oracle.compare === "boolean_false"
      ? { kind: "unary" as const, operator: "not" as const, operand: parsedExpression }
      : parsedExpression;
    return { formula: expression, temporal: null };
  }
  const comparable = contract.oracle.compare === "boolean_false"
    ? { kind: "unary" as const, operator: "not" as const, operand: parsedExpression }
    : parsedExpression;
  const source = operator === "implies" && contract.oracle.compare === "boolean_true"
    ? parsedExpression
    : comparable;
  const temporal = temporalFromOperator(operator, source, contract.withinSteps);
  assert(temporal.kind === operator, "contract temporal operator must match");
  return { formula: null, temporal };
}

function contractOracle(contract: ProfileContract, rounding: number): InvariantOracle {
  assert(contract.id.length > 0, "contract oracle needs contract id");
  assert(Number.isFinite(rounding) && rounding >= 0, "contract rounding tolerance valid");
  const oracle = contract.oracle;
  if (oracle.kind === "detector") {
    return {
      kind: "detector",
      detector: oracle.detector ?? "any",
      tolerance: null,
    };
  }
  if (oracle.kind === "layout_issue") {
    return {
      kind: "layout_issue",
      warning: oracle.warning ?? null,
      tolerance: null,
    };
  }
  if (oracle.kind === "legacy") {
    return {
      kind: "legacy",
      legacyKind: oracle.legacyKind ?? "custom_observed",
      tolerance: null,
    };
  }
  const tolerance = oracle.compare === "numeric_equals"
    ? oracle.tolerance
    : Math.min(oracle.tolerance, rounding);
  return {
    kind: contract.temporal === null || contract.temporal === undefined
      ? "expression"
      : "temporal",
    tolerance,
  };
}

function contractAppliesWhen(contract: ProfileContract): AppliesWhen {
  assert(contract.id.length > 0, "contract applicability needs id");
  assert(Array.isArray(contract.capabilities), "contract capabilities must be a list");
  const alias = contract.applies_when;
  const all = [...contract.capabilities, ...(alias?.capabilities ?? [])];
  if (contract.capability !== null && contract.capability !== undefined) {
    all.push(contract.capability);
  }
  if (alias?.capability !== null && alias?.capability !== undefined) {
    all.push(alias.capability);
  }
  const any = [
    ...contract.anyCapabilities,
    ...(alias?.anyCapabilities ?? []),
    ...(alias?.any_capabilities ?? []),
  ];
  const symbols = [
    ...(alias?.symbols ?? []),
  ];
  return {
    allCapabilities: [...new Set(all)],
    anyCapabilities: [...new Set(any)],
    noneCapabilities: [],
    requiredSymbols: symbols.slice(0, MAX_CONTRACT_SYMBOLS),
    responsive: null,
  };
}

function contractProbe(contract: ProfileContract): InvariantProbe {
  assert(contract.id.length > 0, "contract probe needs id");
  assert(contract.probe.actions.length <= 32, "contract probe actions bounded");
  const actions = contract.probe.actions.map((action) => probeAction(action.kind, {
    target: action.target ?? null,
    value: action.value ?? null,
    width: action.width ?? null,
    height: action.height ?? null,
  }));
  const probe = makeProbe({
    strategy: `Execute custom contract: ${contract.title ?? contract.id}`,
    navigate: contract.probe.navigate ?? null,
    actions: actions.length > 0 ? actions : [probeAction("snapshot")],
    inputRequirements: contract.probe.inputRequirements,
    shrinkHints: contract.probe.shrinkHints.length > 0
      ? contract.probe.shrinkHints
      : ["Keep only actions required to evaluate the custom contract."],
  });
  return probe;
}

function profileContractInvariants(
  input: DerivationInput,
  contract: ProfileContract,
): Invariant {
  assert(contract.id.length > 0, "profile contract needs id");
  const parsed = parseTemporalForContract(contract);
  const oracle = contractOracle(contract, input.profile.tolerances.rounding);
  const probe = contractProbe(contract);
  const actions = contract.probe.actions;
  const invariant = makeInvariant({
    id: stableContractId(contract.id),
    title: contract.title ?? `Contract ${contract.id}`,
    kind: contract.kind === "data_relation" ? "contract" : contract.kind,
    scope: "global",
    statement: contract.statement,
    formula: parsed.formula,
    temporal: parsed.temporal,
    appliesWhen: contractAppliesWhen(contract),
    provenance: contract.provenance,
    confidence: defaultConfidenceFor(contract.provenance),
    validationStatus: "untested",
    armVisibility: armVisibilityFor(contract.provenance),
    probe,
    oracle,
    cost: {
      actions: Math.min(120, Math.max(2, actions.length + 1)),
      tokens: 400,
    },
    version: `profile:${input.profile.revision}`,
    templateId: "profile.contract",
    templatePack: "profile",
    profileId: input.profile.id,
    profileRevision: input.profile.revision,
    profileHash: input.profileHash,
    sourceRefs: [`contract:${contract.id}`],
    symbols: Object.keys(contract.symbols).slice(0, MAX_CONTRACT_SYMBOLS),
    tags: [
      "contract",
      "custom",
      `severity:${contract.severity}`,
      `collation:${input.profile.tolerances.collation}`,
    ],
  });
  assert(invariant.id.length > 0, "contract invariant needs id");
  return invariant;
}

function profileInvariants(input: DerivationInput): Invariant[] {
  assert(input.profile.version === 1, "profile invariants need profile");
  const contracts = [
    ...input.profile.contracts,
    ...(input.extraContracts ?? []),
  ].slice(0, 128);
  const output: Invariant[] = [];
  for (const contract of contracts) {
    if (output.length >= 160) break;
    output.push(profileContractInvariants(input, contract));
  }
  assert(output.length <= 160, "profile invariants bounded");
  return output;
}

function sourceClaimInvariants(input: DerivationInput): Invariant[] {
  assert((input.sourceClaims ?? []).length <= MAX_SOURCE_CLAIMS, "source claims bounded");
  const output: Invariant[] = [];
  for (const claim of (input.sourceClaims ?? []).slice(0, MAX_SOURCE_CLAIMS)) {
    if (output.length >= MAX_SOURCE_CLAIMS) break;
    if (!isProvenanceAdmissible(claim.provenance, "white-box")) continue;
    const templateId = claim.templateId ??
      (claim.kind === "field" ? "field.equality" :
        claim.kind === "schema" ? "schema.contract" :
          claim.kind === "role" ? "role_security.operation_permission" :
            claim.kind === "database" ? "field.uniqueness" :
              claim.kind === "diff" ? "differential.base_head" :
                claim.kind === "branch" ? "differential.source_path" :
                  claim.kind === "api" ? "differential.api_render" : "operation.create_appears");
    const template = registryFor(input).get(templateId) ??
      templateForKind(claim.kind);
    if (template === undefined) continue;
    const formula = claim.formulaText === null ? null : parseExpression(claim.formulaText);
    const capability = `source.claim.${slug(claim.id, 48)}`;
    const invariant = instantiateTemplate(template, {
      id: stableId("source", [claim.id]),
      subject: claim.subject,
      kind: template.kind,
      scope: claim.kind === "role" ? "role" : claim.kind === "field" ? "field" : "global",
      provenance: claim.provenance,
      confidence: claim.confidence,
      appliesWhen: applicability(template, [capability], [], null),
      probe: {
        ...templateProbe(template, claim.entryPath ?? null),
        inputRequirements: [claim.statement.slice(0, 160)],
      },
      oracle: claim.formulaText === null
        ? templateOracle(template, input.profile.tolerances.rounding)
        : { kind: "expression", tolerance: input.profile.tolerances.rounding },
      profile: input.profile,
      profileHash: input.profileHash,
      symbols: [],
      sourceRefs: [claim.path ?? claim.id],
      formula,
      statement: claim.statement,
    });
    output.push(invariant);
  }
  assert(output.length <= MAX_SOURCE_CLAIMS, "source invariants bounded");
  return output;
}

function templateForKind(kind: SourceClaim["kind"]): InvariantTemplate | undefined {
  assert(typeof kind === "string" && kind.length > 0, "source claim kind must exist");
  const registry = templateRegistry();
  assert(registry.size >= BUILTIN_TEMPLATES.length, "template kind map needs built-ins");
  if (kind === "field") return registry.get("field.equality");
  if (kind === "schema") return registry.get("metamorphic.api_ui_agreement");
  if (kind === "role") return registry.get("role_security.operation_permission");
  if (kind === "database") return registry.get("field.uniqueness");
  if (kind === "diff") return registry.get("differential.base_head");
  if (kind === "api") return registry.get("differential.api_render");
  if (kind === "branch") return registry.get("differential.source_path");
  return registry.get("operation.create_appears");
}

function traceInvariants(input: DerivationInput): Invariant[] {
  const observations = (input.observations ?? []).slice(0, MAX_OBSERVATIONS);
  assert(observations.length <= MAX_OBSERVATIONS, "trace observations bounded");
  if (observations.length < 3) return [];
  const candidates: { readonly path: string; readonly value: DataValue }[] = [];
  const paths = new Set<string>();
  for (const observation of observations.slice(0, 20)) {
    for (const key of Object.keys(observation.symbols)) {
      if (paths.size >= 64) break;
      paths.add(key);
    }
  }
  for (const path of [...paths].sort()) {
    const values: DataValue[] = [];
    for (const observation of observations) {
      if (!Object.hasOwn(observation.symbols, path)) {
        values.length = 0;
        break;
      }
      values.push(observation.symbols[path] as DataValue);
    }
    if (values.length < 3) continue;
    const first = values[0];
    if (first === undefined) continue;
    if (!TRACE_SYMBOL_PATTERN.test(path)) continue;
    if (values.every((value) => JSON.stringify(value) === JSON.stringify(first))) {
      candidates.push({ path, value: first });
    }
    if (candidates.length >= MAX_TRACE_REGULARITIES) break;
  }
  const registry = registryFor(input);
  const template = registry.get("inferred_observed.trace_regularity");
  if (template === undefined) return [];
  const output: Invariant[] = [];
  for (const candidate of candidates) {
    const literal = typeof candidate.value === "string"
      ? JSON.stringify(candidate.value)
      : typeof candidate.value === "number" || typeof candidate.value === "boolean"
        ? String(candidate.value)
        : null;
    if (literal === null) continue;
    const formula = parseExpression(`${candidate.path} == ${literal}`);
    const invariant = instantiateTemplate(template, {
      id: stableId("observed", [candidate.path]),
      subject: candidate.path,
      appliesWhen: applicability(template, [], [candidate.path], null),
      probe: templateProbe(template, null),
      oracle: { kind: "expression", tolerance: 1e-9 },
      profile: input.profile,
      profileHash: input.profileHash,
      symbols: [candidate.path],
      sourceRefs: ["trace"],
      formula,
      provenance: "trace",
      confidence: "hypothesis",
    });
    output.push(invariantWithStatus(invariant, "untested"));
  }
  assert(output.length <= MAX_TRACE_REGULARITIES, "trace invariants bounded");
  return output;
}

function invariantSignature(invariant: Invariant): string {
  assert(invariant.id.length > 0, "invariant signature needs id");
  assert(invariant.statement.length > 0, "invariant signature needs statement");
  return JSON.stringify({
    templateId: invariant.templateId,
    statement: invariant.statement,
    provenance: invariant.provenance,
    kind: invariant.kind,
    sourceRefs: invariant.sourceRefs.slice(0, 8),
    symbols: invariant.symbols.slice(0, 8),
    subjectTag: invariant.tags.find((tag) => tag.startsWith("subject:")) ?? "",
    allCapabilities: invariant.appliesWhen.allCapabilities.slice(0, 8),
    anyCapabilities: invariant.appliesWhen.anyCapabilities.slice(0, 8),
    noneCapabilities: invariant.appliesWhen.noneCapabilities.slice(0, 8),
  });
}

function uniqueInvariantId(
  baseId: string,
  signature: string,
  seen: Map<string, string>,
): string | null {
  assert(baseId.length > 0, "candidate invariant id must exist");
  assert(signature.length > 0, "candidate signature must exist");
  const existing = seen.get(baseId);
  if (existing === undefined) {
    seen.set(baseId, signature);
    return baseId;
  }
  if (existing === signature) return null;
  const digest = sha256Hex(`${baseId}\n${signature}`).slice(0, 12);
  const prefix = baseId.slice(0, Math.max(1, INVARIANT_ID_CHARS_MAX - digest.length - 1))
    .replace(/[-:]+$/g, "") || "inv";
  const candidate = `${prefix}:${digest}`;
  assert(candidate.length <= INVARIANT_ID_CHARS_MAX, "unique invariant id must be bounded");
  if (seen.get(candidate) === signature) return null;
  assert(!seen.has(candidate), "hash collision must not overwrite another invariant");
  seen.set(candidate, signature);
  return candidate;
}

function dedupeInvariantCandidates(
  raw: readonly Invariant[],
  maxInvariants: number,
  arm: DerivationInput["arm"],
  disabled: ReadonlySet<string>,
): Invariant[] {
  assert(Array.isArray(raw), "raw invariants must be an array");
  assert(maxInvariants >= 1 && maxInvariants <= INVARIANTS_MAX, "dedupe cap must be bounded");
  const seen = new Map<string, string>();
  const deduped: Invariant[] = [];
  for (const invariant of raw) {
    if (deduped.length >= maxInvariants) break;
    if (!isProvenanceAdmissible(invariant.provenance, "black-box") &&
      !isProvenanceAdmissible(invariant.provenance, "white-box")) {
      continue;
    }
    if (arm === "black-box" && isSourceDerived(invariant.provenance)) {
      continue;
    }
    if (invariant.templatePack !== "profile" && disabled.has(invariant.templatePack)) continue;
    const uniqueId = uniqueInvariantId(invariant.id, invariantSignature(invariant), seen);
    if (uniqueId === null) continue;
    deduped.push(uniqueId === invariant.id ? invariant : { ...invariant, id: uniqueId });
  }
  assert(deduped.length <= maxInvariants, "deduped invariants must stay bounded");
  return deduped;
}

export function deriveInvariantCandidates(input: DerivationInput): Invariant[] {
  assert(input.model.version === 1, "derivation needs a valid model");
  assert(input.brief.length <= 40_000 && input.instruction.length <= 4_000, "brief bounded");
  const registry = registryFor(input);
  const disabled = disabledTemplatePacks(input.profile);
  const navigate = input.model.views[0]?.route ?? null;
  const raw: Invariant[] = [
    ...runtimeInvariants(input, registry, disabled, navigate),
    ...capabilityDrivenInvariants(input),
    ...briefInvariants(input),
    ...profileInvariants(input),
    ...sourceClaimInvariants(input),
    ...traceInvariants(input),
  ];
  const maxInvariants = Math.min(
    INVARIANTS_MAX,
    input.profile.explorationPolicy.maxInvariants,
  );
  assert(maxInvariants >= 1 && maxInvariants <= INVARIANTS_MAX, "invariant cap bounded");
  const deduped = dedupeInvariantCandidates(raw, maxInvariants, input.arm, disabled);
  const visible = filterInvariantsForArm(deduped, input.arm);
  assert(visible.length <= maxInvariants, "derived invariants bounded");
  assert(visible.every((item) => item.profileHash === input.profileHash), "profile hash kept");
  return visible;
}

export function contractExtractors(
  contract: ProfileContract,
): Readonly<Record<string, SymbolExtractor>> {
  assert(contract.id.length > 0, "contract needs id");
  assert(Object.keys(contract.symbols).length <= MAX_CONTRACT_SYMBOLS, "contract symbols bounded");
  return contract.symbols;
}

export function profileExtractors(
  profile: InvariantProfile,
): Readonly<Record<string, SymbolExtractor>> {
  assert(profile.version === 1, "profile extractors need profile");
  const merged: Record<string, SymbolExtractor> = { ...profile.extractors };
  for (const contract of profile.contracts) {
    for (const [name, extractor] of Object.entries(contract.symbols)) {
      if (Object.keys(merged).length >= 128) break;
      if (!Object.hasOwn(merged, name)) merged[name] = extractor;
    }
  }
  assert(Object.keys(merged).length <= 128, "profile extractors bounded");
  return merged;
}


export interface TraceDerivationInput {
  readonly model: SoftwareModel;
  readonly arm: DiscoveryArm;
  readonly profile: InvariantProfile;
  readonly profileHash: string | null;
  readonly observations: readonly SymbolObservation[];
  readonly templates?: ReadonlyMap<string, InvariantTemplate>;
}

export function deriveTraceInvariants(input: TraceDerivationInput): Invariant[] {
  assert(input.model.version === 1, "trace derivation needs a model");
  assert(input.observations.length <= MAX_OBSERVATIONS, "trace derivation observations bounded");
  const candidates = traceInvariants({
    model: input.model,
    arm: input.arm,
    brief: "",
    instruction: "",
    profile: input.profile,
    profileHash: input.profileHash,
    observations: input.observations,
    templates: input.templates,
  });
  const visible = filterInvariantsForArm(candidates, input.arm);
  assert(visible.length <= MAX_TRACE_REGULARITIES, "trace invariant result bounded");
  assert(visible.every((invariant) => invariant.provenance === "trace"), "trace provenance");
  return visible;
}
