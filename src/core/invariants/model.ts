import { assert } from "../../manifest.ts";
import type { DataValue, Expression } from "./expression.ts";
import {
  SOFTWARE_MODEL_CAPABILITIES_MAX,
  SOFTWARE_MODEL_ENTITIES_MAX,
  SOFTWARE_MODEL_FIELDS_MAX,
  SOFTWARE_MODEL_OPERATIONS_MAX,
  SOFTWARE_MODEL_ROLES_MAX,
  SOFTWARE_MODEL_STATES_MAX,
  SOFTWARE_MODEL_SYMBOLS_MAX,
  SOFTWARE_MODEL_TRANSITIONS_MAX,
  SOFTWARE_MODEL_VIEWS_MAX,
} from "./limits.ts";

export type ArmScope = "black-box" | "white-box" | "both";

export type ModelProvenance =
  | "brief"
  | "schema"
  | "DOM"
  | "network"
  | "source"
  | "diff"
  | "database"
  | "trace"
  | "profile"
  | "inferred";

export type FieldType =
  | "string"
  | "number"
  | "integer"
  | "money"
  | "boolean"
  | "date"
  | "datetime"
  | "url"
  | "email"
  | "enum"
  | "collection"
  | "object"
  | "unknown";

export type EntityLifecycleState = "active" | "archived" | "deleted" | "draft" | "pending";

export type OperationKind =
  | "create"
  | "read"
  | "update"
  | "delete"
  | "submit"
  | "approve"
  | "assign"
  | "filter"
  | "sort"
  | "paginate"
  | "import"
  | "export"
  | "login"
  | "invite"
  | "archive"
  | "unknown";

export type CapabilityKind =
  | "operation"
  | "control"
  | "query"
  | "role"
  | "schema"
  | "api"
  | "responsive"
  | "domain"
  | "runtime"
  | "visual";

export interface FieldBounds {
  readonly min: number | null;
  readonly max: number | null;
  readonly minLength: number | null;
  readonly maxLength: number | null;
  readonly pattern: string | null;
}

export interface Field {
  readonly id: string;
  readonly name: string;
  readonly type: FieldType;
  readonly format: string | null;
  readonly required: boolean;
  readonly defaultValue: DataValue | null;
  readonly normalization: readonly string[];
  readonly unique: boolean;
  readonly monotonic: boolean;
  readonly bounds: FieldBounds;
  readonly sampleShapes: readonly string[];
  readonly provenance: ModelProvenance;
  readonly entityId: string | null;
}

export interface EntityRelation {
  readonly targetEntityId: string;
  readonly kind: "parent" | "child" | "reference" | "many-to-many";
  readonly label: string;
}

export interface Entity {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly fields: readonly Field[];
  readonly lifecycle: readonly EntityLifecycleState[];
  readonly relations: readonly EntityRelation[];
  readonly provenance: ModelProvenance;
}

export interface Operation {
  readonly id: string;
  readonly kind: OperationKind;
  readonly entityId: string | null;
  readonly label: string;
  readonly route: string | null;
  readonly fieldIds: readonly string[];
  readonly roleIds: readonly string[];
  readonly provenance: ModelProvenance;
}

export interface State {
  readonly id: string;
  readonly name: string;
  readonly route: string | null;
  readonly selfCheck: Expression | null;
  readonly provenance: ModelProvenance;
}

export interface Transition {
  readonly id: string;
  readonly description: string;
  readonly fromStateIds: readonly string[];
  readonly toStateId: string | null;
  readonly operationId: string | null;
  readonly preconditions: readonly Expression[];
  readonly postconditions: readonly Expression[];
  readonly provenance: ModelProvenance;
}

export interface Role {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly usernameEnv: string | null;
  readonly passwordEnv: string | null;
  readonly visibility: readonly string[];
  readonly provenance: ModelProvenance;
}

export interface View {
  readonly id: string;
  readonly route: string;
  readonly title: string;
  readonly controls: readonly string[];
  readonly queryParams: readonly string[];
  readonly responsive: boolean;
  readonly layoutAreas: readonly string[];
  readonly provenance: ModelProvenance;
}

export interface Capability {
  readonly id: string;
  readonly kind: CapabilityKind;
  readonly name: string;
  readonly entityId: string | null;
  readonly operationId: string | null;
  readonly roleId: string | null;
  readonly details: Readonly<Record<string, string | number | boolean>>;
  readonly provenance: ModelProvenance;
}

export interface SymbolRecord {
  readonly id: string;
  readonly name: string;
  readonly type: FieldType;
  readonly unit: string | null;
  readonly value: DataValue | null;
  readonly provenance: ModelProvenance;
  readonly extractorId: string | null;
}

export interface ObservationSymbolGeometry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SymbolObservation {
  readonly url: string;
  readonly title: string;
  readonly viewport: { readonly width: number; readonly height: number } | null;
  readonly stateId: string | null;
  readonly roleId: string | null;
  readonly symbols: Readonly<Record<string, DataValue>>;
  readonly layoutWarnings: readonly string[];
  readonly detectorKinds: readonly string[];
}

export interface ViewportPreset {
  readonly label: string;
  readonly width: number;
  readonly height: number;
}

export interface TargetProfile {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly url: string;
  readonly modes: readonly string[];
  readonly locales: readonly string[];
  readonly timezones: readonly string[];
  readonly viewports: readonly ViewportPreset[];
  readonly observationSources: readonly ModelProvenance[];
  readonly revision?: string | null;
  readonly base?: string | null;
  readonly diffLines?: number;
  readonly featureFlags?: Readonly<Record<string, boolean>>;
  readonly seedAssumptions?: readonly string[];
  readonly resetHooks?: readonly string[];
}

export interface ProfileStamp {
  readonly id: string;
  readonly revision: string;
  readonly hash: string | null;
}

export interface SoftwareModel {
  readonly version: 1;
  readonly target: TargetProfile;
  readonly entities: readonly Entity[];
  readonly operations: readonly Operation[];
  readonly states: readonly State[];
  readonly transitions: readonly Transition[];
  readonly roles: readonly Role[];
  readonly views: readonly View[];
  readonly capabilities: readonly Capability[];
  readonly symbols: readonly SymbolRecord[];
  readonly profile: ProfileStamp | null;
  readonly missingCapabilities: readonly string[];
  readonly provenanceSummary: Readonly<Record<string, number>>;
}

export interface BlackBoxElement {
  readonly ref: string;
  readonly role: string;
  readonly label: string;
  readonly detail: string;
}

export interface BlackBoxSnapshotEvidence {
  readonly url: string;
  readonly title: string;
  readonly elements: readonly BlackBoxElement[];
  readonly text: string;
  readonly viewport: { readonly width: number; readonly height: number } | null;
  readonly layoutWarnings: readonly string[];
  readonly symbols?: Readonly<Record<string, DataValue>>;
}

export interface BlackBoxEvidence {
  readonly targetId: string;
  readonly targetName: string;
  readonly targetDescription: string | null;
  readonly targetUrl: string;
  readonly instruction: string;
  readonly snapshot: BlackBoxSnapshotEvidence;
  readonly hasShell: boolean;
  readonly srcCount?: number;
}

export interface WhiteBoxEvidence {
  readonly blackBox: BlackBoxEvidence;
  readonly changedFiles: readonly string[];
  readonly diff: string;
  readonly revision: string;
  readonly base: string | null;
  readonly claims: readonly {
    readonly id: string;
    readonly kind: "api" | "field" | "role" | "state" | "schema" | "database" | "diff" | "branch";
    readonly subject: string;
    readonly statement: string;
    readonly roleName?: string | null;
    readonly fieldType?: FieldType;
    readonly required?: boolean;
    readonly path?: string | null;
    readonly entryPath?: string | null;
    readonly provenance?: ModelProvenance;
    readonly roleId?: string | null;
    readonly templateId?: string | null;
    readonly formulaText?: string | null;
    readonly confidence?: "confirmed" | "supported" | "hypothesis";
  }[];
}

const DEFAULT_BOUNDS: FieldBounds = {
  min: null,
  max: null,
  minLength: null,
  maxLength: null,
  pattern: null,
};

function boundsOf(partial: Partial<FieldBounds> | undefined): FieldBounds {
  const bounds: FieldBounds = {
    min: partial?.min ?? null,
    max: partial?.max ?? null,
    minLength: partial?.minLength ?? null,
    maxLength: partial?.maxLength ?? null,
    pattern: partial?.pattern ?? null,
  };
  assert(bounds.min === null || Number.isFinite(bounds.min), "field minimum must be finite");
  assert(bounds.max === null || Number.isFinite(bounds.max), "field maximum must be finite");
  if (bounds.min !== null && bounds.max !== null) {
    assert(bounds.min <= bounds.max, "field minimum must not exceed maximum");
  }
  return bounds;
}

export function fieldBounds(partial?: Partial<FieldBounds>): FieldBounds {
  assert(partial === undefined || partial !== null, "field bounds must be defined");
  const bounds = boundsOf(partial);
  assert(bounds.minLength === null || bounds.minLength >= 0, "minLength must be non-negative");
  return bounds;
}

export function defaultFieldBounds(): FieldBounds {
  const bounds = boundsOf(undefined);
  assert(bounds === DEFAULT_BOUNDS || bounds.min === null, "default bounds must be empty");
  return bounds;
}

export function fieldLabel(field: Field): string {
  assert(field.id.length > 0 && field.name.length > 0, "field needs id and name");
  return field.name;
}

export function entityField(entity: Entity, name: string): Field | null {
  assert(entity.id.length > 0 && name.length > 0, "entity field lookup needs names");
  const found = entity.fields.find((field) => field.name === name || field.id === name);
  assert(found === undefined || found.entityId === null || found.entityId === entity.id, "field");
  return found ?? null;
}

export function hasCapability(model: SoftwareModel, capabilityId: string): boolean {
  assert(model.version === 1, "software model version must be one");
  assert(capabilityId.length > 0, "capability id must not be empty");
  return model.capabilities.some((capability) => capability.id === capabilityId);
}

export function capabilityById(model: SoftwareModel, id: string): Capability | null {
  assert(id.length > 0, "capability lookup needs an id");
  return model.capabilities.find((capability) => capability.id === id) ?? null;
}

export function hasAnyCapability(
  model: SoftwareModel,
  capabilityIds: readonly string[],
): boolean {
  assert(Array.isArray(capabilityIds), "capability list must be an array");
  if (capabilityIds.length === 0) return true;
  assert(capabilityIds.length <= SOFTWARE_MODEL_CAPABILITIES_MAX, "capability list bounded");
  return capabilityIds.some((id) => hasCapability(model, id));
}

export function capabilityNameFromRole(role: string, label: string): string {
  assert(role.length > 0 && label.length > 0, "control capability needs role and label");
  const slug = `${role}-${label}`.toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  assert(slug.length > 0, "control capability slug must exist");
  return `control.${slug}`;
}

export function capabilityMatchesId(actualId: string, required: string): boolean {
  assert(actualId.length > 0, "capability id must not be empty");
  assert(required.length > 0, "required capability must not be empty");
  return actualId === required || actualId.startsWith(`${required}.`) ||
    actualId.endsWith(`.${required}`);
}

export function capabilitySatisfies(capability: Capability, required: string): boolean {
  assert(capability.id.length > 0, "capability must have an id");
  assert(required.length > 0, "required capability must not be empty");
  return capability.kind === required || capabilityMatchesId(capability.id, required);
}

export function createCapability(
  id: string,
  kind: CapabilityKind,
  name: string,
  provenance: ModelProvenance,
  links?: {
    readonly entityId?: string | null;
    readonly operationId?: string | null;
    readonly roleId?: string | null;
    readonly details?: Readonly<Record<string, string | number | boolean>>;
  },
): Capability {
  assert(id.length > 0 && id.length <= 100, "capability id must be bounded");
  assert(name.length > 0 && name.length <= 200, "capability name must be bounded");
  const capability: Capability = {
    id,
    kind,
    name,
    entityId: links?.entityId ?? null,
    operationId: links?.operationId ?? null,
    roleId: links?.roleId ?? null,
    details: links?.details ?? {},
    provenance,
  };
  assert(capability.id === id, "capability id must round-trip");
  return capability;
}

export function createField(input: {
  readonly id: string;
  readonly name: string;
  readonly type?: FieldType;
  readonly format?: string | null;
  readonly required?: boolean;
  readonly defaultValue?: DataValue | null;
  readonly normalization?: readonly string[];
  readonly unique?: boolean;
  readonly monotonic?: boolean;
  readonly bounds?: Partial<FieldBounds>;
  readonly sampleShapes?: readonly string[];
  readonly provenance?: ModelProvenance;
  readonly entityId?: string | null;
}): Field {
  assert(input.id.length > 0 && input.id.length <= 100, "field id must be bounded");
  assert(input.name.length > 0 && input.name.length <= 160, "field name must be bounded");
  const field: Field = {
    id: input.id,
    name: input.name,
    type: input.type ?? "unknown",
    format: input.format ?? null,
    required: input.required ?? false,
    defaultValue: input.defaultValue ?? null,
    normalization: [...(input.normalization ?? [])],
    unique: input.unique ?? false,
    monotonic: input.monotonic ?? false,
    bounds: fieldBounds(input.bounds),
    sampleShapes: [...(input.sampleShapes ?? [])],
    provenance: input.provenance ?? "inferred",
    entityId: input.entityId ?? null,
  };
  assert(field.bounds !== null, "field bounds must be attached");
  return field;
}

export function createEntity(input: {
  readonly id: string;
  readonly name: string;
  readonly description?: string | null;
  readonly fields?: readonly Field[];
  readonly lifecycle?: readonly EntityLifecycleState[];
  readonly relations?: readonly EntityRelation[];
  readonly provenance?: ModelProvenance;
}): Entity {
  assert(input.id.length > 0 && input.name.length > 0, "entity needs id and name");
  const fields = [...(input.fields ?? [])];
  if (fields.length > SOFTWARE_MODEL_FIELDS_MAX) {
    throw new Error(`entity has more than ${SOFTWARE_MODEL_FIELDS_MAX} fields`);
  }
  const entity: Entity = {
    id: input.id,
    name: input.name,
    description: input.description ?? null,
    fields,
    lifecycle: [...(input.lifecycle ?? [])],
    relations: [...(input.relations ?? [])],
    provenance: input.provenance ?? "inferred",
  };
  assert(entity.fields.length <= SOFTWARE_MODEL_FIELDS_MAX, "entity fields must be bounded");
  return entity;
}

export function assertSoftwareModel(model: SoftwareModel): void {
  assert(model.version === 1, "software model version must be one");
  assert(model.target.url.length > 0, "software model target needs a URL");
  assert(model.entities.length <= SOFTWARE_MODEL_ENTITIES_MAX, "model entities bounded");
  assert(model.operations.length <= SOFTWARE_MODEL_OPERATIONS_MAX, "model operations bounded");
  assert(model.states.length <= SOFTWARE_MODEL_STATES_MAX, "model states bounded");
  assert(model.transitions.length <= SOFTWARE_MODEL_TRANSITIONS_MAX, "model transitions bounded");
  assert(model.roles.length <= SOFTWARE_MODEL_ROLES_MAX, "model roles bounded");
  assert(model.views.length <= SOFTWARE_MODEL_VIEWS_MAX, "model views bounded");
  assert(model.capabilities.length <= SOFTWARE_MODEL_CAPABILITIES_MAX, "model capabilities");
  assert(model.symbols.length <= SOFTWARE_MODEL_SYMBOLS_MAX, "model symbols bounded");
  const capabilityIds = new Set(model.capabilities.map((item) => item.id));
  assert(capabilityIds.size === model.capabilities.length, "capability ids must be unique");
  const symbolIds = new Set(model.symbols.map((item) => item.id));
  assert(symbolIds.size === model.symbols.length, "symbol ids must be unique");
  const entityIds = new Set(model.entities.map((item) => item.id));
  assert(entityIds.size === model.entities.length, "entity ids must be unique");
}

export function provenanceSummaryFor(
  model: Omit<SoftwareModel, "provenanceSummary">,
): Readonly<Record<string, number>> {
  assert(model.version === 1, "summary needs model version one");
  const summary: Record<string, number> = {};
  const add = (provenance: ModelProvenance): void => {
    summary[provenance] = (summary[provenance] ?? 0) + 1;
  };
  for (const entity of model.entities) add(entity.provenance);
  for (const operation of model.operations) add(operation.provenance);
  for (const state of model.states) add(state.provenance);
  for (const transition of model.transitions) add(transition.provenance);
  for (const role of model.roles) add(role.provenance);
  for (const view of model.views) add(view.provenance);
  for (const capability of model.capabilities) add(capability.provenance);
  for (const symbol of model.symbols) add(symbol.provenance);
  assert(Object.keys(summary).length <= 32, "provenance summary keys bounded");
  return summary;
}

export function finalizeSoftwareModel(
  model: Omit<SoftwareModel, "provenanceSummary">,
): SoftwareModel {
  assert(model.version === 1, "finalize needs model version one");
  const finalized: SoftwareModel = {
    ...model,
    provenanceSummary: provenanceSummaryFor(model),
  };
  assertSoftwareModel(finalized);
  return finalized;
}

export function modelWithSymbols(
  model: SoftwareModel,
  symbols: readonly SymbolRecord[],
): SoftwareModel {
  assert(model.version === 1, "symbol merge needs a valid model");
  if (symbols.length > SOFTWARE_MODEL_SYMBOLS_MAX) {
    throw new Error(`model symbols exceed ${SOFTWARE_MODEL_SYMBOLS_MAX}`);
  }
  assert(symbols.length <= SOFTWARE_MODEL_SYMBOLS_MAX, "merged symbols bounded");
  return finalizeSoftwareModel({ ...model, symbols: [...model.symbols, ...symbols] });
}

export function modelWithCapabilities(
  model: SoftwareModel,
  capabilities: readonly Capability[],
): SoftwareModel {
  assert(model.version === 1, "capability merge needs a valid model");
  const existing = new Set(model.capabilities.map((capability) => capability.id));
  const additions = capabilities.filter((capability) => !existing.has(capability.id));
  const total = model.capabilities.length + additions.length;
  if (total > SOFTWARE_MODEL_CAPABILITIES_MAX) {
    throw new Error(`model capabilities exceed ${SOFTWARE_MODEL_CAPABILITIES_MAX}`);
  }
  assert(total <= SOFTWARE_MODEL_CAPABILITIES_MAX, "merged capabilities bounded");
  return finalizeSoftwareModel({ ...model, capabilities: [...model.capabilities, ...additions] });
}
