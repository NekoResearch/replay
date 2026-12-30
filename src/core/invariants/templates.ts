import { assert } from "../../manifest.ts";
import type { DiscoveryOracleTemplate } from "../discovery.ts";
import type { CapabilityKind } from "./model.ts";
import { makeProbe, probeAction, type InvariantKind,
  type InvariantOracleKind, type InvariantProbe, type InvariantProvenance,
  type InvariantScope } from "./invariant.ts";
import {
  TEMPLATE_PACKS_MAX,
  TEMPLATE_PACK_TEMPLATES_MAX,
} from "./limits.ts";

export interface InvariantTemplate {
  readonly id: string;
  readonly packId: string;
  readonly packVersion: string;
  readonly kind: InvariantKind;
  readonly scope: InvariantScope;
  readonly title: string;
  readonly statement: string;
  readonly legacyOracleTemplate: DiscoveryOracleTemplate;
  readonly provenance: InvariantProvenance;
  readonly oracleKind: InvariantOracleKind;
  readonly capabilityKinds: readonly CapabilityKind[];
  readonly requiredCapabilities: readonly string[];
  readonly anyCapabilities: readonly string[];
  readonly requiredSymbols: readonly string[];
  readonly formulaText?: string | null;
  readonly temporalKind?: "always" | "eventually" | "next" | "within" | "implies" | null;
  readonly withinSteps?: number | null;
  readonly priority?: number;
  readonly confirmationPolicy?: "default" | "fresh-only" | "strict";
  readonly probe: InvariantProbe;
  readonly cost: { readonly actions: number; readonly tokens: number };
  readonly tags: readonly string[];
  readonly version: string;
}

export interface InvariantTemplatePack {
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly templates: readonly InvariantTemplate[];
}

interface TemplateSpec {
  readonly id: string;
  readonly kind: InvariantKind;
  readonly scope: InvariantScope;
  readonly title: string;
  readonly statement: string;
  readonly legacy: DiscoveryOracleTemplate;
  readonly oracleKind?: InvariantOracleKind;
  readonly capabilityKinds?: readonly CapabilityKind[];
  readonly requiredCapabilities?: readonly string[];
  readonly anyCapabilities?: readonly string[];
  readonly requiredSymbols?: readonly string[];
  readonly provenance?: InvariantProvenance;
  readonly formula?: string | null;
  readonly temporal?: "always" | "eventually" | "next" | "within" | "implies" | null;
  readonly withinSteps?: number | null;
  readonly priority?: number;
  readonly confirmationPolicy?: "default" | "fresh-only" | "strict";
  readonly cost?: { readonly actions: number; readonly tokens: number };
  readonly tags?: readonly string[];
  readonly navigate?: string | null;
  readonly actions?: readonly ReturnType<typeof probeAction>[];
}

const DEFAULT_TEMPLATE_FORMULAS: Readonly<Record<string, string>> = {
  "implicit_runtime.blank_shell": "page.content == true",
  "implicit_runtime.stuck_loading": "page.loading == false",
  "implicit_runtime.unresponsive_interaction": "page.ready == true",
  "implicit_runtime.unexpected_4xx": "page.ready == true",
  "field.domain": "field.value in field.allowed",
  "field.range": "field.value >= field.min && field.value <= field.max",
  "field.format": "matches(field.value, field.pattern)",
  "field.required": "len(field.value) > 0",
  "field.default": "field.value == field.default",
  "field.normalization": "field.normalized == field.expected",
  "field.equality": "field.actual == field.expected",
  "field.uniqueness": "field.duplicate_count == 0",
  "field.monotonicity": "field.current >= field.previous",
  "field.finite_set": "field.value in field.allowed",
  "field.bounds": "field.value >= field.min && field.value <= field.max",
  "collection.count_equals_rows": "count == len(rows)",
  "collection.membership": "subset(expected, rows)",
  "collection.exclusion": "disjoint(excluded, rows)",
  "collection.uniqueness": "unique(rows, \"id\")",
  "collection.ordering": "sorted(rows, \"order\")",
  "collection.filter_subset": "subset(filtered, rows)",
  "collection.conjunction_narrowing": "len(narrowed) <= len(baseline)",
  "collection.sort_permutation":
    "len(sorted_rows) == len(rows) && subset(sorted_rows, rows) && subset(rows, sorted_rows)",
  "collection.pagination_partition": "len(page_rows) <= len(rows) && subset(page_rows, rows)",
  "collection.page_size_limits": "len(page_rows) <= page_size",
  "collection.reload_stability": "reloaded_rows == rows",
  "operation.navigation_ok": "page.ready == true",
  "operation.create_appears": "created_id in row_ids",
  "operation.edit_reflects": "edit_actual == edit_expected",
  "operation.delete_disappears": "deleted_count == 0",
  "operation.read_matches_write": "read_value == written_value",
  "operation.inverse_restores": "restored_state == original_state",
  "operation.stale_record_rejected": "stale_status >= 400",
  "operation.repeated_submit_idempotent": "duplicate_count <= 1",
  "operation.stale_dialog_handled": "stale_submit_status >= 400",
  "temporal.always": "page.ready == true",
  "temporal.eventually": "page.ready == true",
  "temporal.next": "page.ready == true",
  "temporal.within": "page.ready == true",
  "temporal.loading_resolves": "page.loading == false",
  "temporal.error_clears_or_actionable": "page.ready == true",
  "temporal.validation_preserves_input": "page.ready == true",
  "temporal.implies": "page.loading implies page.content == true",
  "metamorphic.input_permutation":
    "len(permuted) == len(rows) && subset(permuted, rows) && subset(rows, permuted)",
  "metamorphic.inclusion_exclusion": "len(restored) == len(rows)",
  "metamorphic.ordering": "len(sorted_rows) == len(rows) && subset(sorted_rows, rows)",
  "metamorphic.filtering": "subset(filtered, rows)",
  "metamorphic.pagination": "len(pages_rows) == len(rows)",
  "metamorphic.rename_propagation": "renamed_refs == expected_refs",
  "metamorphic.duplicate_submit": "duplicate_count <= 1",
  "metamorphic.role_difference": "role_mismatch_count == 0",
  "metamorphic.mode_parity": "mode_mismatch_count == 0",
  "metamorphic.api_ui_agreement": "api_value == ui_value",
  "differential.base_head": "base_value == head_value",
  "differential.role_difference": "role_mismatch_count == 0",
  "differential.list_detail": "list_value == detail_value",
  "differential.summary_count_rows": "summary_count == len(rows)",
  "differential.api_render": "api_value == ui_value",
  "differential.source_path": "path.failures == 0",
  "role_security.protected_route_auth": "unauthenticated_status >= 300",
  "role_security.role_visibility": "visible_forbidden_count == 0",
  "role_security.operation_permission": "unauthorized_status >= 400",
  "role_security.direct_url_boundary": "direct_access_status >= 300",
  "role_security.cross_tenant_boundary": "cross_tenant_leak_count == 0",
  "visual_layout.accessible_role_label":
    "all(page.elements, e => len(e.role) > 0 && len(e.label) > 0)",
  "inferred_observed.trace_regularity": "page.ready == true",
};

const DEFAULT_PROBE = makeProbe({
  strategy: "Observe current state, inspect relevant elements, and compare observed values.",
  actions: [probeAction("snapshot")],
  shrinkHints: ["Remove actions that do not affect the invariant observation."],
});

function template(pack: InvariantTemplatePack, spec: TemplateSpec): InvariantTemplate {
  assert(pack.id.length > 0 && spec.id.startsWith(`${pack.id}.`), "template id must use pack id");
  assert(spec.title.length > 0 && spec.statement.length > 0, "template needs title and statement");
  const probe = spec.actions === undefined && spec.navigate === undefined
    ? DEFAULT_PROBE
    : makeProbe({
        strategy: spec.title,
        navigate: spec.navigate ?? null,
        actions: spec.actions ?? [probeAction("snapshot")],
        shrinkHints: ["Remove actions that do not affect the invariant observation."],
      });
  const oracleKind = spec.oracleKind ?? "expression";
  const formulaText = spec.formula === undefined
    ? DEFAULT_TEMPLATE_FORMULAS[spec.id] ?? null
    : spec.formula;
  if (oracleKind === "expression") {
    assert(formulaText !== null, `expression template ${spec.id} needs a formula`);
  }
  const built: InvariantTemplate = {
    id: spec.id,
    packId: pack.id,
    packVersion: pack.version,
    kind: spec.kind,
    scope: spec.scope,
    title: spec.title,
    statement: spec.statement,
    legacyOracleTemplate: spec.legacy,
    provenance: spec.provenance ?? "template_pack",
    oracleKind,
    formulaText,
    temporalKind: spec.temporal ?? null,
    withinSteps: spec.withinSteps ?? null,
    priority: spec.priority ?? 3,
    confirmationPolicy: spec.confirmationPolicy ?? "default",
    capabilityKinds: [...(spec.capabilityKinds ?? [])],
    requiredCapabilities: [...(spec.requiredCapabilities ?? [])],
    anyCapabilities: [...(spec.anyCapabilities ?? [])],
    requiredSymbols: [...(spec.requiredSymbols ?? [])],
    probe,
    cost: spec.cost ?? { actions: 2, tokens: 200 },
    tags: [...(spec.tags ?? [])],
    version: pack.version,
  };
  assert(built.id === spec.id && built.packId === pack.id, "template identity must round-trip");
  return built;
}

function buildPack(
  id: string,
  version: string,
  description: string,
  specs: readonly TemplateSpec[],
): InvariantTemplatePack {
  assert(id.length > 0 && description.length > 0, "template pack needs identity");
  assert(specs.length >= 1 && specs.length <= TEMPLATE_PACK_TEMPLATES_MAX, "pack template count");
  const base: InvariantTemplatePack = { id, version, description, templates: [] };
  const templates = specs.map((spec) => template(base, spec));
  const pack: InvariantTemplatePack = { id, version, description, templates };
  assert(pack.templates.length <= TEMPLATE_PACK_TEMPLATES_MAX, "pack templates must be bounded");
  return pack;
}

const RUNTIME_PACK = buildPack("implicit_runtime", "1", "Runtime anomaly invariants", [
  { id: "implicit_runtime.page_error", kind: "universal_runtime", scope: "global",
    title: "Uncaught page error", statement: "{subject} raises no uncaught page errors.",
    legacy: "load_clean", oracleKind: "detector", capabilityKinds: ["runtime"],
    tags: ["runtime", "error"] },
  { id: "implicit_runtime.console_error", kind: "universal_runtime", scope: "global",
    title: "Console error", statement: "{subject} emits no console errors.",
    legacy: "load_clean", oracleKind: "detector", capabilityKinds: ["runtime"],
    tags: ["runtime", "error"] },
  { id: "implicit_runtime.http_5xx", kind: "universal_runtime", scope: "global",
    title: "Unexpected server error", statement: "{subject} triggers no unexpected 5xx response.",
    legacy: "load_clean", oracleKind: "detector", capabilityKinds: ["runtime", "api"],
    tags: ["runtime", "http"] },
  { id: "implicit_runtime.unexpected_4xx", kind: "universal_runtime", scope: "global",
    title: "Unexpected client error", statement: "{subject} triggers no unexpected 4xx response.",
    legacy: "load_clean", oracleKind: "detector", capabilityKinds: ["runtime", "api"],
    tags: ["runtime", "http"] },
  { id: "implicit_runtime.request_failure", kind: "universal_runtime", scope: "global",
    title: "Request failure", statement: "{subject} triggers no failed same-origin request.",
    legacy: "load_clean", oracleKind: "detector", capabilityKinds: ["runtime", "api"],
    tags: ["runtime", "network"] },
  { id: "implicit_runtime.blank_shell", kind: "universal_runtime", scope: "view",
    title: "Blank shell", statement: "{subject} renders visible content instead of an empty shell.",
    legacy: "load_clean", capabilityKinds: ["runtime", "control"],
    tags: ["runtime", "content"] },
  { id: "implicit_runtime.stuck_loading", kind: "universal_runtime", scope: "view",
    title: "Stuck loading",
      statement: "{subject} resolves loading indicators within a bounded wait.",
    legacy: "load_clean", capabilityKinds: ["runtime"], tags: ["runtime", "loading"] },
  { id: "implicit_runtime.unresponsive_interaction", kind: "universal_runtime", scope: "global",
    title: "Unresponsive interaction",
      statement: "{subject} responds observably to each interaction.",
    legacy: "load_clean", capabilityKinds: ["runtime", "control"],
      tags: ["runtime", "interaction"] },
]);

const FIELD_PACK = buildPack("field", "1", "Field and scalar invariants", [
  { id: "field.domain", kind: "field", scope: "field", title: "Field domain",
    statement: "{subject} only accepts values in its declared domain.", legacy: "validation_error",
    capabilityKinds: ["domain"], tags: ["field", "domain"] },
  { id: "field.range", kind: "field", scope: "field", title: "Field range",
    statement: "{subject} rejects values outside its declared numeric range.",
    legacy: "validation_error", capabilityKinds: ["domain"], tags: ["field", "range"] },
  { id: "field.format", kind: "field", scope: "field", title: "Field format",
    statement: "{subject} rejects values that violate its declared format.",
    legacy: "validation_error", capabilityKinds: ["domain"], tags: ["field", "format"] },
  { id: "field.required", kind: "field", scope: "field", title: "Required field",
    statement: "{subject} rejects missing required input and preserves user input.",
    legacy: "validation_error", capabilityKinds: ["domain", "control"], tags: ["field"] },
  { id: "field.default", kind: "field", scope: "field", title: "Field default",
    statement: "{subject} initializes an omitted field to its declared default.",
    legacy: "created_record_appears", capabilityKinds: ["domain"], tags: ["field", "default"] },
  { id: "field.normalization", kind: "field", scope: "field", title: "Field normalization",
    statement: "{subject} normalizes equivalent input consistently before storage.",
    legacy: "created_record_appears", capabilityKinds: ["domain"], tags: ["field"] },
  { id: "field.equality", kind: "field", scope: "field", title: "Round-trip equality",
    statement: "{subject} returns the same value written for an equal field.",
    legacy: "reload_persists", capabilityKinds: ["domain", "operation"],
    tags: ["field", "round-trip"] },
  { id: "field.uniqueness", kind: "field", scope: "field", title: "Unique field",
    statement: "{subject} rejects duplicate values where uniqueness is declared.",
    legacy: "validation_error", provenance: "schema", capabilityKinds: ["schema", "domain"],
    tags: ["field", "uniqueness"] },
  { id: "field.monotonicity", kind: "field", scope: "field", title: "Monotonic field",
    statement: "{subject} never decreases where monotonic growth is declared.",
    legacy: "created_record_appears", capabilityKinds: ["domain"], tags: ["field"] },
  { id: "field.finite_set", kind: "field", scope: "field", title: "Finite enum",
    statement: "{subject} only exposes declared enumeration values.",
    legacy: "api_contract", capabilityKinds: ["schema", "domain"], tags: ["field", "enum"] },
  { id: "field.bounds", kind: "field", scope: "field", title: "Field bounds",
    statement: "{subject} enforces length and magnitude bounds without crash.",
    legacy: "validation_error", capabilityKinds: ["domain"], tags: ["field", "bounds"] },
]);

const COLLECTION_PACK = buildPack("collection", "1", "Collection and query invariants", [
  { id: "collection.count_equals_rows", kind: "collection", scope: "query",
    title: "Count matches rows", statement: "{subject} displays a count equal to rendered rows.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["query", "count"] },
  { id: "collection.membership", kind: "collection", scope: "query",
    title: "Membership", statement: "{subject} includes every item that satisfies the query.",
    legacy: "created_record_appears", capabilityKinds: ["query"],
    tags: ["query", "membership"] },
  { id: "collection.exclusion", kind: "collection", scope: "query",
    title: "Exclusion", statement: "{subject} excludes items that fail the active filter.",
    legacy: "deleted_record_absent", capabilityKinds: ["query"], tags: ["query", "filter"] },
  { id: "collection.uniqueness", kind: "collection", scope: "query",
    title: "Row uniqueness", statement: "{subject} contains no duplicate rows by identity.",
    legacy: "custom_observed", capabilityKinds: ["query"], tags: ["query", "uniqueness"] },
  { id: "collection.ordering", kind: "collection", scope: "query", title: "Result ordering",
    statement: "{subject} orders rows according to the selected sort control.",
    legacy: "custom_observed", capabilityKinds: ["query"], tags: ["query", "sort"] },
  { id: "collection.filter_subset", kind: "collection", scope: "query",
    title: "Filter subset",
      statement: "{subject} filtered results are a subset of unfiltered results.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["query", "metamorphic"] },
  { id: "collection.conjunction_narrowing", kind: "collection", scope: "query",
    title: "Conjunction narrows", statement: "{subject} adding a filter never adds result rows.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["query"] },
  { id: "collection.sort_permutation", kind: "collection", scope: "query",
    title: "Sort permutes", statement: "{subject} sorting preserves the row set.",
    legacy: "custom_observed", capabilityKinds: ["query"], tags: ["query", "sort"] },
  { id: "collection.pagination_partition", kind: "collection", scope: "query",
    title: "Pagination partition", statement: "{subject} pages partition the full result set.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["query", "pagination"] },
  { id: "collection.page_size_limits", kind: "collection", scope: "query",
    title: "Page size bounds", statement: "{subject} never renders more rows than the page limit.",
    legacy: "custom_observed", capabilityKinds: ["query"], tags: ["query", "pagination"] },
  { id: "collection.reload_stability", kind: "collection", scope: "query",
    title: "Reload stability", statement: "{subject} preserves confirmed query state after reload.",
    legacy: "reload_persists", capabilityKinds: ["query"], tags: ["query", "reload"] },
]);

const OPERATION_PACK = buildPack("operation", "1", "Operation and transition invariants", [
  { id: "operation.navigation_ok", kind: "operation", scope: "operation",
    title: "Navigation reaches destination",
    statement: "{subject} navigation reaches the expected URL and content.",
    legacy: "navigation_ok", capabilityKinds: ["control"], tags: ["operation", "navigation"] },
  { id: "operation.create_appears", kind: "operation", scope: "operation",
    title: "Created record appears", statement: "{subject} shows a created record immediately.",
    legacy: "created_record_appears", capabilityKinds: ["operation"],
    tags: ["operation", "create"] },
  { id: "operation.edit_reflects", kind: "operation", scope: "operation",
    title: "Edit reflects",
      statement: "{subject} reflects an edited field in list and detail views.",
    legacy: "reload_persists", capabilityKinds: ["operation"], tags: ["operation", "update"] },
  { id: "operation.delete_disappears", kind: "operation", scope: "operation",
    title: "Deleted record disappears",
      statement: "{subject} removes deleted records from active views.",
    legacy: "deleted_record_absent", capabilityKinds: ["operation"],
    tags: ["operation", "delete"] },
  { id: "operation.read_matches_write", kind: "operation", scope: "operation",
    title: "Read matches write", statement: "{subject} reads back the exact value written.",
    legacy: "reload_persists", capabilityKinds: ["operation"], tags: ["operation", "round-trip"] },
  { id: "operation.inverse_restores", kind: "operation", scope: "transition",
    title: "Inverse restores state",
      statement: "{subject} inverse action restores the prior state.",
    legacy: "reload_persists", capabilityKinds: ["operation"], tags: ["operation"] },
  { id: "operation.stale_record_rejected", kind: "operation", scope: "operation",
    title: "Stale record rejected", statement: "{subject} rejects stale or deleted record access.",
    legacy: "deleted_record_absent", capabilityKinds: ["operation"], tags: ["operation"] },
  { id: "operation.repeated_submit_idempotent", kind: "operation", scope: "operation",
    title: "Repeated submit idempotent",
    statement: "{subject} repeated submit is idempotent or visibly rejected.",
    legacy: "repeated_submit_no_duplicate", capabilityKinds: ["operation", "control"],
    tags: ["operation", "idempotence"] },
  { id: "operation.stale_dialog_handled", kind: "transition", scope: "transition",
    title: "Stale dialog handled", statement: "{subject} stale dialog does not submit stale data.",
    legacy: "custom_observed", capabilityKinds: ["operation", "control"],
    tags: ["operation", "dialog"] },
]);

const TEMPORAL_PACK = buildPack("temporal", "1", "Temporal invariants", [
  { id: "temporal.always", kind: "temporal", scope: "global", title: "Always holds",
    statement: "{subject} holds on every observed state.", legacy: "custom_observed",
    oracleKind: "temporal", capabilityKinds: ["runtime"], tags: ["temporal", "always"] },
  { id: "temporal.eventually", kind: "temporal", scope: "global", title: "Eventually holds",
    statement: "{subject} eventually holds during the observed trace.", legacy: "custom_observed",
    oracleKind: "temporal", capabilityKinds: ["runtime"], tags: ["temporal", "eventually"] },
  { id: "temporal.next", kind: "temporal", scope: "transition", title: "Next state holds",
    statement: "{subject} holds on the next transition state.", legacy: "custom_observed",
    oracleKind: "temporal", capabilityKinds: ["runtime"], tags: ["temporal", "next"] },
  { id: "temporal.within", kind: "temporal", scope: "transition", title: "Within bound",
    statement: "{subject} holds within the bounded transition window.", legacy: "custom_observed",
    oracleKind: "temporal", capabilityKinds: ["runtime"], tags: ["temporal", "within"] },
  { id: "temporal.loading_resolves", kind: "temporal", scope: "view", title: "Loading resolves",
    statement: "{subject} loading state eventually clears or reports an error.",
    legacy: "load_clean", oracleKind: "temporal", capabilityKinds: ["runtime"],
    tags: ["temporal", "loading"] },
  { id: "temporal.error_clears_or_actionable", kind: "temporal", scope: "view",
    title: "Error clears or actionable",
    statement: "{subject} error state clears after recovery or remains actionable.",
    legacy: "custom_observed", oracleKind: "temporal", capabilityKinds: ["runtime"],
    tags: ["temporal", "error"] },
  { id: "temporal.implies", kind: "temporal", scope: "global",
    title: "Loading implies content",
    statement: "{subject} loading state appears alongside rendered content.",
    legacy: "custom_observed", oracleKind: "temporal", temporal: "implies",
    capabilityKinds: ["runtime"], tags: ["temporal", "implies"] },
  { id: "temporal.validation_preserves_input", kind: "temporal", scope: "field",
    title: "Validation preserves input",
    statement: "{subject} invalid submit preserves entered input and shows a recoverable error.",
    legacy: "validation_error", oracleKind: "temporal", capabilityKinds: ["control"],
    tags: ["temporal", "validation"] },
]);

const METAMORPHIC_PACK = buildPack("metamorphic", "1", "Metamorphic relation invariants", [
  { id: "metamorphic.input_permutation", kind: "metamorphic", scope: "query",
    title: "Input permutation",
      statement: "{subject} permuting input order preserves semantic result.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["metamorphic"] },
  { id: "metamorphic.inclusion_exclusion", kind: "metamorphic", scope: "query",
    title: "Inclusion and exclusion",
      statement: "{subject} adding and removing a filter is reversible.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["metamorphic"] },
  { id: "metamorphic.ordering", kind: "metamorphic", scope: "query", title: "Ordering relation",
    statement: "{subject} sorting transforms only order, not membership.", legacy: "api_contract",
    capabilityKinds: ["query"], tags: ["metamorphic"] },
  { id: "metamorphic.filtering", kind: "metamorphic", scope: "query", title: "Filter relation",
    statement: "{subject} filtering relates results by subset to the unfiltered baseline.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["metamorphic"] },
  { id: "metamorphic.pagination", kind: "metamorphic", scope: "query",
    title: "Pagination relation",
    statement: "{subject} concatenated pages equal the unpaginated sequence.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["metamorphic"] },
  { id: "metamorphic.rename_propagation", kind: "metamorphic", scope: "operation",
    title: "Rename propagates",
      statement: "{subject} renaming an entity updates every indexed view.",
    legacy: "created_record_appears", capabilityKinds: ["operation"], tags: ["metamorphic"] },
  { id: "metamorphic.duplicate_submit", kind: "metamorphic", scope: "operation",
    title: "Duplicate submit", statement: "{subject} duplicated submission has no extra effect.",
    legacy: "repeated_submit_no_duplicate", capabilityKinds: ["operation"],
    tags: ["metamorphic", "idempotence"] },
  { id: "metamorphic.role_difference", kind: "metamorphic", scope: "role",
    title: "Role difference",
    statement: "{subject} role-restricted actions differ only by authorized capability.",
    legacy: "auth_boundary", capabilityKinds: ["role"], tags: ["metamorphic", "role"] },
  { id: "metamorphic.mode_parity", kind: "metamorphic", scope: "global",
    title: "Mode parity", statement: "{subject} equivalent modes preserve shared visible behavior.",
    legacy: "api_contract", capabilityKinds: ["api"], tags: ["metamorphic", "mode"] },
  { id: "metamorphic.api_ui_agreement", kind: "metamorphic", scope: "query",
    title: "API and UI agree", statement: "{subject} API response agrees with rendered UI state.",
    legacy: "api_contract", capabilityKinds: ["api"], tags: ["metamorphic", "api"] },
]);

const DIFFERENTIAL_PACK = buildPack("differential", "1", "Differential invariants", [
  { id: "differential.base_head", kind: "differential", scope: "global",
    title: "Base and head parity",
    statement: "{subject} unchanged behavior matches the base revision where intended.",
    legacy: "api_contract", provenance: "diff", capabilityKinds: ["api"], tags: ["differential"] },
  { id: "differential.role_difference", kind: "differential", scope: "role",
    title: "Role differential", statement: "{subject} differs by role only for authorized actions.",
    legacy: "auth_boundary", capabilityKinds: ["role"], tags: ["differential", "role"] },
  { id: "differential.list_detail", kind: "differential", scope: "entity",
    title: "List and detail match", statement: "{subject} list summary matches detail view values.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["differential"] },
  { id: "differential.summary_count_rows", kind: "differential", scope: "query",
    title: "Summary count matches rows", statement: "{subject} summary count matches actual rows.",
    legacy: "api_contract", capabilityKinds: ["query"], tags: ["differential"] },
  { id: "differential.api_render", kind: "differential", scope: "view",
    title: "API matches render", statement: "{subject} rendered state matches API response.",
    legacy: "api_contract", capabilityKinds: ["api"], tags: ["differential"] },
  { id: "differential.source_path", kind: "differential", scope: "operation",
    title: "Changed branch and path coverage",
    statement: "{subject} changed control-flow path must be exercised at runtime.",
    legacy: "custom_observed", provenance: "diff", oracleKind: "expression",
    capabilityKinds: ["domain"], tags: ["differential", "white-box", "branch"] },
]);

const ROLE_PACK = buildPack("role_security", "1", "Role and security invariants", [
  { id: "role_security.protected_route_auth", kind: "role_security", scope: "role",
    title: "Protected route requires auth",
    statement: "{subject} protected route rejects unauthenticated access.",
    legacy: "auth_boundary", capabilityKinds: ["role"], tags: ["role", "security"] },
  { id: "role_security.role_visibility", kind: "role_security", scope: "role",
    title: "Role visibility", statement: "{subject} hides controls outside the current role scope.",
    legacy: "auth_boundary", capabilityKinds: ["role"], tags: ["role", "visibility"] },
  { id: "role_security.operation_permission", kind: "role_security", scope: "role",
    title: "Operation permission", statement: "{subject} rejects unauthorized operations.",
    legacy: "auth_boundary", capabilityKinds: ["role"], tags: ["role", "permission"] },
  { id: "role_security.direct_url_boundary", kind: "role_security", scope: "role",
    title: "Direct URL boundary", statement: "{subject} direct URL access obeys role boundaries.",
    legacy: "auth_boundary", capabilityKinds: ["role"], tags: ["role", "url"] },
  { id: "role_security.cross_tenant_boundary", kind: "role_security", scope: "role",
    title: "Cross-tenant boundary", statement: "{subject} tenant-scoped data stays within tenancy.",
    legacy: "auth_boundary", capabilityKinds: ["role"], tags: ["role", "tenancy"] },
]);

const VISUAL_PACK = buildPack("visual_layout", "1", "Visual and layout invariants", [
  { id: "visual_layout.element_within_viewport", kind: "visual_layout", scope: "viewport",
    title: "Element within viewport",
      statement: "{subject} essential control stays within viewport.",
    legacy: "responsive_layout", oracleKind: "layout_issue", capabilityKinds: ["responsive"],
    tags: ["visual", "viewport"] },
  { id: "visual_layout.no_unintentional_overlap", kind: "visual_layout", scope: "viewport",
    title: "No unintentional overlap", statement: "{subject} content has no unintentional overlap.",
    legacy: "responsive_layout", oracleKind: "layout_issue", capabilityKinds: ["responsive"],
    tags: ["visual", "overlap"] },
  { id: "visual_layout.essential_text_not_clipped", kind: "visual_layout", scope: "viewport",
    title: "Essential text not clipped", statement: "{subject} essential text is not clipped.",
    legacy: "responsive_layout", oracleKind: "layout_issue", capabilityKinds: ["responsive"],
    tags: ["visual", "clipping"] },
  { id: "visual_layout.accessible_role_label", kind: "visual_layout", scope: "view",
    title: "Accessible role and label",
      statement: "{subject} interactive controls expose role and label.",
    legacy: "custom_observed", capabilityKinds: ["control"], tags: ["visual", "accessibility"] },
  { id: "visual_layout.responsive_property", kind: "visual_layout", scope: "viewport",
    title: "Responsive property",
      statement: "{subject} declared responsive property holds at all presets.",
    legacy: "responsive_layout", oracleKind: "layout_issue", capabilityKinds: ["responsive"],
    tags: ["visual", "responsive"] },
]);

const INFERRED_PACK = buildPack("inferred_observed", "1", "Observed regularity hypotheses", [
  { id: "inferred_observed.trace_regularity", kind: "inferred_observed", scope: "global",
    title: "Observed trace regularity",
      statement: "{subject} observed regularity remains unchanged.",
    legacy: "custom_observed", provenance: "trace", capabilityKinds: ["runtime"],
    tags: ["trace", "hypothesis"] },
]);

export const BUILTIN_TEMPLATE_PACKS: readonly InvariantTemplatePack[] = [
  RUNTIME_PACK,
  FIELD_PACK,
  COLLECTION_PACK,
  OPERATION_PACK,
  TEMPORAL_PACK,
  METAMORPHIC_PACK,
  DIFFERENTIAL_PACK,
  ROLE_PACK,
  VISUAL_PACK,
  INFERRED_PACK,
];

export const BUILTIN_TEMPLATES: readonly InvariantTemplate[] =
  BUILTIN_TEMPLATE_PACKS.flatMap((pack) => pack.templates);

export function templateRegistry(
  extraPacks: readonly InvariantTemplatePack[] = [],
): ReadonlyMap<string, InvariantTemplate> {
  assert(BUILTIN_TEMPLATE_PACKS.length <= TEMPLATE_PACKS_MAX, "built-in packs must be bounded");
  const allPacks = [...BUILTIN_TEMPLATE_PACKS, ...extraPacks];
  if (allPacks.length > TEMPLATE_PACKS_MAX) {
    throw new Error(`template registry exceeds ${TEMPLATE_PACKS_MAX} packs`);
  }
  const registry = new Map<string, InvariantTemplate>();
  const packIds = new Set<string>();
  for (const pack of allPacks) {
    assert(pack.id.length > 0 && pack.version.length > 0, "template pack needs id and version");
    if (packIds.has(pack.id)) throw new Error(`duplicate template pack id: ${pack.id}`);
    packIds.add(pack.id);
    if (pack.templates.length > TEMPLATE_PACK_TEMPLATES_MAX) {
      throw new Error(`template pack ${pack.id} exceeds template limit`);
    }
    for (const item of pack.templates) {
      if (registry.has(item.id)) {
        throw new Error(`duplicate template id: ${item.id}`);
      }
      registry.set(item.id, item);
    }
  }
  assert(registry.size <= TEMPLATE_PACKS_MAX * TEMPLATE_PACK_TEMPLATES_MAX, "registry bounded");
  assert(registry.size >= BUILTIN_TEMPLATES.length, "registry must include built-ins");
  return registry;
}

export function templateById(id: string): InvariantTemplate | null {
  assert(id.length > 0, "template lookup needs an id");
  const registry = templateRegistry();
  return registry.get(id) ?? null;
}

export function templatesByPack(packId: string): readonly InvariantTemplate[] {
  assert(packId.length > 0, "template pack lookup needs an id");
  const pack = BUILTIN_TEMPLATE_PACKS.find((item) => item.id === packId);
  return pack?.templates ?? [];
}

export function packById(id: string): InvariantTemplatePack | null {
  assert(id.length > 0, "pack lookup needs an id");
  return BUILTIN_TEMPLATE_PACKS.find((pack) => pack.id === id) ?? null;
}

export function legacyOracleTemplates(): readonly DiscoveryOracleTemplate[] {
  const seen: DiscoveryOracleTemplate[] = [];
  for (const item of BUILTIN_TEMPLATES) {
    if (!seen.includes(item.legacyOracleTemplate)) seen.push(item.legacyOracleTemplate);
  }
  seen.push("custom_observed");
  assert(seen.length <= 32, "legacy oracle template projection must stay bounded");
  assert(seen.length >= 1, "legacy oracle template projection must not be empty");
  return seen;
}

export function validateTemplatePack(pack: InvariantTemplatePack): void {
  assert(pack.id.length > 0 && pack.version.length > 0, "template pack needs identity");
  assert(pack.templates.length <= TEMPLATE_PACK_TEMPLATES_MAX, "template pack count bounded");
  const ids = new Set<string>();
  for (const item of pack.templates) {
    if (!item.id.startsWith(`${pack.id}.`)) {
      throw new Error(`template ${item.id} must belong to pack ${pack.id}`);
    }
    if (ids.has(item.id)) throw new Error(`duplicate template id: ${item.id}`);
    ids.add(item.id);
  }
  assert(ids.size === pack.templates.length, "template ids must be unique");
}
