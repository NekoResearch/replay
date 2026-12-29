import { z } from "zod";
import { assert } from "../../manifest.ts";
import { sha256Hex } from "./hash.ts";
import { ExpressionError, parseExpression } from "./expression.ts";
import {
  INVARIANT_KINDS,
  INVARIANT_ORACLE_KINDS,
  INVARIANT_PROVENANCES,
  INVARIANT_SCOPES,
} from "./invariant.ts";
import {
  INVARIANT_PROFILE_BYTES_MAX,
  PROFILE_CONTRACTS_MAX,
  PROFILE_CONTRACT_SYMBOLS_MAX,
  PROFILE_ENTITIES_MAX,
  PROFILE_EXTRACTORS_MAX,
  PROFILE_FIELDS_MAX,
  PROFILE_ROLES_MAX,
  PROFILE_STRING_LIST_MAX,
  PROFILE_TEMPLATE_PACKS_MAX,
  PROFILE_VIEWPORTS_MAX,
  PROFILE_WAIVERS_MAX,
  TEMPLATE_PACKS_MAX,
} from "./limits.ts";

export class InvariantProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvariantProfileError";
  }
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PATH_PATTERN = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,499}$/;
const SELECTOR_PATTERN = /^[A-Za-z0-9#._\-\[\]="'(): >+~*,^$|]{1,200}$/;
const ENV_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_KEY_PATTERN = /(secret|password|token|apikey|api_key|credential)/i;
const SECRET_VALUE_PATTERN = new RegExp(
  "(bearer\\s+[a-z0-9._~+/-]{8,}|\\b(?:sk|pk)_[A-Za-z0-9_-]{16,}\\b|" +
    "\\b(?:ghp|gho|github_pat|xoxb|xoxp)_[A-Za-z0-9_]{16,}\\b|" +
    "\\bAKIA[0-9A-Z]{16}\\b)",
);
const RESERVED_TEMPLATE_PACK_IDS = new Set([
  "implicit_runtime", "field", "collection", "operation", "temporal",
  "metamorphic", "differential", "role_security", "visual_layout", "inferred_observed",
]);
const MAX_CUSTOM_TEMPLATE_PACKS = TEMPLATE_PACKS_MAX - RESERVED_TEMPLATE_PACK_IDS.size;
const IDENTIFIER_MAP_KEYS = new Set([
  "symbols", "extractors", "fields", "formats", "units", "actionWeights",
  "riskWeights", "severityMapping", "featureFlags", "storage", "headers",
]);
const ALLOWED_SECRET_KEYS = new Set([
  "password_env",
  "username_env",
  "credential_envs",
  "tokens",
  "passwordEnv",
  "usernameEnv",
  "credentialEnvs",
]);
const FIELD_TYPES = [
  "string", "number", "integer", "money", "boolean", "date", "datetime", "url", "email",
  "enum", "collection", "object", "unknown",
] as const;
const EXTRACTOR_SOURCES = [
  "dom", "aria", "url", "network", "json", "header", "storage", "geometry", "literal",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  assert(typeof value !== "function", "record check rejects functions");
  assert(typeof value !== "symbol", "record check rejects symbols");
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNoSecrets(value: unknown, path: string): void {
  assert(path.length > 0, "secret scan path must not be empty");
  const stack: Array<{
    readonly value: unknown;
    readonly path: string;
    readonly depth: number;
    readonly identifierMap: boolean;
  }> = [{ value, path, depth: 0, identifierMap: false }];
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) continue;
    visited += 1;
    if (visited > 20_000) throw new InvariantProfileError("profile is too complex");
    if (item.depth > 12) throw new InvariantProfileError("profile nesting is too deep");
    if (typeof item.value === "string" && SECRET_VALUE_PATTERN.test(item.value)) {
      throw new InvariantProfileError(`${item.path} must not embed secret values`);
    }
    if (Array.isArray(item.value)) {
      if (item.value.length > 20_000 || stack.length + item.value.length > 20_000) {
        throw new InvariantProfileError("profile is too complex");
      }
      for (const child of item.value) {
        stack.push({
          value: child,
          path: item.path,
          depth: item.depth + 1,
          identifierMap: false,
        });
      }
      continue;
    }
    if (!isRecord(item.value)) continue;
    const entries = Object.entries(item.value);
    if (entries.length > 20_000 || stack.length + entries.length > 20_000) {
      throw new InvariantProfileError("profile is too complex");
    }
    for (const [key, child] of entries) {
      if (!item.identifierMap && SECRET_KEY_PATTERN.test(key) &&
        !ALLOWED_SECRET_KEYS.has(key) && !key.endsWith("_env")) {
        throw new InvariantProfileError(`${item.path}.${key} must not embed secrets`);
      }
      stack.push({
        value: child,
        path: `${item.path}.${key}`,
        depth: item.depth + 1,
        identifierMap: IDENTIFIER_MAP_KEYS.has(key),
      });
    }
  }
  assert(visited <= 20_000, "profile value count must stay bounded");
}

const SECRET_ASSIGNMENT_PATTERN =
  /\b(?:secret|password|passwd|token|api[_-]?key|credential)\s*[:=]\s*\S/i;
const WEAK_PASSWORD_PATTERN =
  /^(?:hunter|password|passwd|secret|letmein|qwerty|admin)[0-9!@#$%^&*._-]+$/i;
const SAFE_LITERAL_PATTERN = /^[A-Za-z0-9!@#$%^&*._-]{1,200}$/;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

function looksLikeEmbeddedSecret(value: string): boolean {
  assert(typeof value === "string", "secret check value must be text");
  assert(value.length >= 0, "secret check value length must be non-negative");
  if (value.length > 2_000 || value.length === 0) return false;
  if (SECRET_VALUE_PATTERN.test(value) || SECRET_ASSIGNMENT_PATTERN.test(value) ||
    WEAK_PASSWORD_PATTERN.test(value) || JWT_PATTERN.test(value)) {
    return true;
  }
  if (!SAFE_LITERAL_PATTERN.test(value)) return false;
  return value.length >= 24 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value);
}

function assertNoSecretQuotedLiterals(text: string, label: string): void {
  assert(typeof text === "string", "secret literal text must be a string");
  assert(label.length > 0, "secret literal check needs a label");
  const literalPattern = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g;
  let matches = 0;
  for (const match of text.matchAll(literalPattern)) {
    matches += 1;
    if (matches > 64) break;
    const value = match[1] ?? match[2] ?? "";
    if (looksLikeEmbeddedSecret(value)) {
      throw new InvariantProfileError(`${label} must not embed secret literals`);
    }
  }
}

function assertSafeLiteralStrings(profile: InvariantProfile): void {
  assert(profile.version === 1, "literal secret check needs profile");
  assert(Array.isArray(profile.contracts), "literal secret check needs contracts");
  const extractors = [
    ...Object.values(profile.extractors),
    ...profile.contracts.flatMap((contract) => Object.values(contract.symbols)),
  ];
  for (const extractor of extractors) {
    if (extractor.from !== "literal" || typeof extractor.value !== "string") continue;
    if (looksLikeEmbeddedSecret(extractor.value)) {
      throw new InvariantProfileError("literal extractor value must not embed secrets");
    }
  }
  for (const contract of profile.contracts) {
    assertNoSecretQuotedLiterals(contract.statement, `contract ${contract.id} statement`);
    for (const action of contract.probe.actions) {
      if (typeof action.value === "string" && looksLikeEmbeddedSecret(action.value)) {
        throw new InvariantProfileError(
          `contract ${contract.id} probe action must not embed secrets`,
        );
      }
    }
  }
  for (const pack of profile.templatePacks) {
    for (const template of pack.templates) {
      if (template.formula !== undefined && template.formula !== null) {
        assertNoSecretQuotedLiterals(template.formula, `template ${template.id} formula`);
      }
      assertNoSecretQuotedLiterals(template.statement, `template ${template.id} statement`);
      for (const action of template.probe.actions) {
        if (typeof action.value === "string" && looksLikeEmbeddedSecret(action.value)) {
          throw new InvariantProfileError(
            `template ${template.id} probe action must not embed secrets`,
          );
        }
      }
    }
  }
}

function utf8ByteLength(text: string): number {
  assert(typeof text === "string", "byte length input must be text");
  const length = new TextEncoder().encode(text).length;
  assert(length >= 0, "utf8 byte length must be non-negative");
  return length;
}

const pathSchema = z.string().min(1).max(500).regex(PATH_PATTERN);
const idSchema = z.string().min(1).max(64).regex(ID_PATTERN);
const envSchema = z.string().min(1).max(64).regex(ENV_PATTERN);
const stringListSchema = z.array(z.string().min(1).max(200))
  .max(PROFILE_STRING_LIST_MAX).default([]);
const viewportSchema = z.object({
  label: z.string().min(1).max(40),
  width: z.number().int().min(320).max(2560),
  height: z.number().int().min(320).max(1600),
}).strict();
const toleranceSchema = z.number().finite().min(0).max(1_000_000);
const boundsSchema = z.object({
  min: z.number().finite().nullable().optional(),
  max: z.number().finite().nullable().optional(),
  minLength: z.number().int().min(0).max(100_000).nullable().optional(),
  maxLength: z.number().int().min(0).max(100_000).nullable().optional(),
  pattern: z.string().max(200).nullable().optional(),
}).strict();

const scopeSchema = z.object({
  entryPoints: z.array(pathSchema).min(1).max(32).default(["/"]),
  ignoredRoutes: z.array(pathSchema).max(64).default([]),
  destructiveActionGuardrails: stringListSchema,
  locales: z.array(z.string().min(1).max(40)).max(32).default([]),
  timezones: z.array(z.string().min(1).max(60)).max(32).default([]),
  viewports: z.array(viewportSchema).max(PROFILE_VIEWPORTS_MAX).default([]),
}).strict();

const roleSchema = z.object({
  id: idSchema,
  description: z.string().max(500).nullable().optional(),
  usernameEnv: envSchema.nullable().optional(),
  passwordEnv: envSchema.nullable().optional(),
  expectedCapabilities: stringListSchema,
}).strict();

const domainFieldSchema = z.object({
  name: z.string().min(1).max(160),
  type: z.enum(FIELD_TYPES).default("unknown"),
  format: z.string().max(100).nullable().optional(),
  required: z.boolean().default(false),
  unique: z.boolean().default(false),
  monotonic: z.boolean().default(false),
  defaultValue: z.union([z.string().max(200), z.number().finite(), z.boolean(), z.null()])
    .optional(),
  normalization: z.array(z.string().max(80)).max(16).default([]),
  bounds: boundsSchema.default({}),
}).strict();

const domainEntitySchema = z.object({
  id: idSchema,
  name: z.string().min(1).max(160),
  description: z.string().max(500).nullable().optional(),
  fields: z.array(domainFieldSchema).max(PROFILE_FIELDS_MAX).default([]),
}).strict();

const domainPriorsSchema = z.object({
  entities: z.array(domainEntitySchema).max(PROFILE_ENTITIES_MAX).default([]),
  formats: z.record(z.string(), z.string().max(200)).default({}),
  units: z.record(z.string(), z.string().max(80)).default({}),
  dataPacks: stringListSchema,
}).strict();

const extractorLeafSchema = z.object({
  from: z.enum(EXTRACTOR_SOURCES),
  selector: z.string().max(200).regex(SELECTOR_PATTERN).nullable().optional(),
  role: z.string().max(80).nullable().optional(),
  label: z.string().max(200).nullable().optional(),
  path: z.string().max(500).nullable().optional(),
  jsonPointer: z.string().max(300).nullable().optional(),
  header: z.string().max(100).nullable().optional(),
  storageKey: z.string().max(200).nullable().optional(),
  urlPattern: z.string().max(300).nullable().optional(),
  attribute: z.string().max(80).nullable().optional(),
  value: z.union([z.string(), z.number().finite(), z.boolean(), z.null()]).optional(),
  type: z.enum(FIELD_TYPES).default("unknown"),
  fields: z.record(z.string(), z.object({
    from: z.enum(EXTRACTOR_SOURCES),
    selector: z.string().max(200).regex(SELECTOR_PATTERN).nullable().optional(),
    attribute: z.string().max(80).nullable().optional(),
    type: z.enum(FIELD_TYPES).default("unknown"),
  }).strict()).optional(),
}).strict();

const probeActionSchema = z.object({
  kind: z.enum(["snapshot", "click", "type", "press", "navigate", "scroll", "resize", "back",
    "reload", "http", "shell"]),
  target: z.string().max(200).nullable().optional(),
  value: z.string().max(500).nullable().optional(),
  width: z.number().int().min(320).max(2560).nullable().optional(),
  height: z.number().int().min(320).max(1600).nullable().optional(),
}).strict();

const contractOracleSchema = z.object({
  kind: z.enum(["expression", "detector", "layout_issue", "legacy"]).default("expression"),
  compare: z.enum(["boolean_true", "boolean_false", "numeric_equals"]).default("boolean_true"),
  tolerance: toleranceSchema.default(1e-9),
  detector: z.enum([
    "any", "page_error", "console_error", "http_5xx", "http_4xx", "request_failure",
  ]).nullable().optional(),
  warning: z.string().max(300).nullable().optional(),
  legacyKind: z.string().max(80).nullable().optional(),
}).strict();

const contractSchema = z.object({
  id: idSchema,
  title: z.string().min(1).max(200).optional(),
  kind: z.enum([
    "contract", "data_relation", "schema", "field", "collection", "operation", "transition",
    "temporal", "metamorphic", "differential", "role_security", "visual_layout",
    "universal_runtime",
  ]).default("contract"),
  provenance: z.enum(["user_contract", "external_spec", "profile", "brief"])
    .default("user_contract"),
  capability: z.string().max(100).nullable().optional(),
  capabilities: stringListSchema,
  anyCapabilities: stringListSchema,
  applies_when: z.object({
    capability: z.string().max(100).nullable().optional(),
    capabilities: stringListSchema,
    anyCapabilities: stringListSchema,
    any_capabilities: stringListSchema,
    symbols: stringListSchema,
  }).strict().optional(),
  symbols: z.record(z.string(), extractorLeafSchema).default({}),
  statement: z.string().min(1).max(1_000),
  temporal: z.enum(["always", "eventually", "next", "within", "implies"])
    .nullable().optional(),
  withinSteps: z.number().int().min(1).max(500).nullable().optional(),
  probe: z.object({
    navigate: pathSchema.nullable().optional(),
    actions: z.array(probeActionSchema).max(32).default([]),
    inputRequirements: stringListSchema,
    shrinkHints: stringListSchema,
  }).strict().default({ actions: [], inputRequirements: [], shrinkHints: [] }),
  oracle: contractOracleSchema.default({
    kind: "expression",
    compare: "boolean_true",
    tolerance: 1e-9,
  }),
  severity: z.enum(["blocker", "major", "minor", "note"]).default("major"),
}).strict();

const ORACLE_TEMPLATE_IDS = [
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
const CAPABILITY_KINDS = [
  "operation",
  "control",
  "query",
  "role",
  "schema",
  "api",
  "responsive",
  "domain",
  "runtime",
  "visual",
] as const;

const customTemplateSchema = z.object({
  id: idSchema,
  kind: z.enum(INVARIANT_KINDS),
  scope: z.enum(INVARIANT_SCOPES),
  title: z.string().min(1).max(200),
  statement: z.string().min(1).max(500),
  legacyOracleTemplate: z.enum(ORACLE_TEMPLATE_IDS).default("custom_observed"),
  provenance: z.enum(INVARIANT_PROVENANCES).default("template_pack"),
  oracleKind: z.enum(INVARIANT_ORACLE_KINDS).default("expression"),
  capabilityKinds: z.array(z.enum(CAPABILITY_KINDS)).max(16).default([]),
  requiredCapabilities: stringListSchema,
  anyCapabilities: stringListSchema,
  requiredSymbols: stringListSchema,
  formula: z.string().min(1).max(1_000).nullable().optional(),
  temporal: z.enum(["always", "eventually", "next", "within", "implies"])
    .nullable().optional(),
  withinSteps: z.number().int().min(1).max(500).nullable().optional(),
  probe: z.object({
    strategy: z.string().min(1).max(300).default("Observe the relevant state."),
    navigate: pathSchema.nullable().optional(),
    actions: z.array(probeActionSchema).max(32).default([]),
    inputRequirements: stringListSchema,
    shrinkHints: stringListSchema,
  }).strict().default({
    strategy: "Observe the relevant state.",
    actions: [],
    inputRequirements: [],
    shrinkHints: [],
  }),
  cost: z.object({
    actions: z.number().int().min(0).max(120).default(2),
    tokens: z.number().int().min(0).max(100_000).default(200),
  }).strict().default({ actions: 2, tokens: 200 }),
  tags: stringListSchema,
  version: z.string().min(1).max(40).optional(),
}).strict();

const templatePackSchema = z.object({
  id: idSchema,
  version: z.string().min(1).max(40).default("1"),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(1).max(5).default(3),
  confirmationPolicy: z.enum(["default", "fresh-only", "strict"]).default("default"),
  templates: z.array(customTemplateSchema).max(128).default([]),
}).strict();

const explorationPolicySchema = z.object({
  maxProbes: z.number().int().min(1).max(128).default(64),
  maxInvariants: z.number().int().min(1).max(256).default(256),
  breadth: z.number().int().min(1).max(16).default(6),
  depth: z.number().int().min(1).max(32).default(8),
  actionWeights: z.record(z.string(), z.number().finite().min(0).max(100)).default({}),
  riskWeights: z.record(z.string(), z.number().finite().min(0).max(100)).default({}),
  stopConditions: stringListSchema,
  shrink: z.boolean().default(true),
  retry: z.number().int().min(0).max(5).default(1),
}).strict();

const reviewPolicySchema = z.object({
  severityMapping: z.record(z.string(), z.enum(["blocker", "major", "minor", "note"])).default({}),
  duplicateGrouping: z.enum(["oracle", "title", "root-cause"]).default("oracle"),
  waivers: z.array(z.object({
    id: idSchema,
    invariantId: z.string().min(1).max(80),
    owner: z.string().min(1).max(120),
    expiresAt: z.string().min(1).max(40),
    reason: z.string().min(1).max(500),
  }).strict()).max(PROFILE_WAIVERS_MAX).default([]),
}).strict();

const environmentSchema = z.object({
  modes: stringListSchema,
  featureFlags: z.record(z.string(), z.boolean()).default({}),
  seedAssumptions: stringListSchema,
  resetHooks: stringListSchema,
}).strict();

const invariantProfileSchema = z.object({
  version: z.literal(1).default(1),
  id: idSchema.default("default"),
  revision: z.string().min(1).max(64).default("1"),
  scope: scopeSchema.default({
    entryPoints: ["/"],
    ignoredRoutes: [],
    destructiveActionGuardrails: [],
    locales: [],
    timezones: [],
    viewports: [],
  }),
  roles: z.array(roleSchema).max(PROFILE_ROLES_MAX).default([]),
  domainPriors: domainPriorsSchema.default({
    entities: [],
    formats: {},
    units: {},
    dataPacks: [],
  }),
  contracts: z.array(contractSchema).max(PROFILE_CONTRACTS_MAX).default([]),
  extractors: z.record(idSchema, extractorLeafSchema).default({}),
  templatePacks: z.array(templatePackSchema).max(PROFILE_TEMPLATE_PACKS_MAX).default([]),
  explorationPolicy: explorationPolicySchema.default({
    maxProbes: 64,
    maxInvariants: 256,
    breadth: 6,
    depth: 8,
    actionWeights: {},
    riskWeights: {},
    stopConditions: [],
    shrink: true,
    retry: 1,
  }),
  tolerances: z.object({
    rounding: toleranceSchema.default(0.01),
    debounceMs: z.number().int().min(0).max(60_000).default(500),
    eventualConsistencyMs: z.number().int().min(0).max(120_000).default(5_000),
    collation: z.string().min(1).max(40).default("default"),
  }).strict().default({
    rounding: 0.01,
    debounceMs: 500,
    eventualConsistencyMs: 5_000,
    collation: "default",
  }),
  reviewPolicy: reviewPolicySchema.default({
    severityMapping: {},
    duplicateGrouping: "oracle",
    waivers: [],
  }),
  environment: environmentSchema.default({
    modes: [],
    featureFlags: {},
    seedAssumptions: [],
    resetHooks: [],
  }),
}).strict();

export type InvariantProfile = z.infer<typeof invariantProfileSchema>;
export type InvariantProfileInput = z.input<typeof invariantProfileSchema>;
export interface InvariantProfileBinding {
  readonly id: string;
  readonly revision: string;
  readonly hash: string;
  readonly config: InvariantProfile;
  readonly source: "default" | "file" | "session" | "layered";
}

export type ProfileContract = z.infer<typeof contractSchema>;
export type SymbolExtractor = z.infer<typeof extractorLeafSchema>;
export type ProfileViewport = z.infer<typeof viewportSchema>;

function formatZodError(error: z.ZodError): string {
  assert(error instanceof z.ZodError, "zod error formatter needs a zod error");
  assert(error.issues.length > 0, "zod error must contain an issue");
  return error.issues.slice(0, 3).map((issue) => {
    const path = issue.path.length === 0 ? "profile" : issue.path.join(".");
    return `${path}: ${issue.message}`;
  }).join("; ").slice(0, 500);
}

const SELECTOR_IDENT_START = /[A-Za-z_-]/;

function validateAttributeSelector(content: string, label: string): void {
  assert(content.length >= 0 && content.length <= 200, "attribute selector content bounded");
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    throw new InvariantProfileError(`${label} selector has an empty attribute selector`);
  }
  const nameMatch = /^[A-Za-z_*|][A-Za-z0-9_\-:|*]*/.exec(trimmed);
  if (nameMatch === null) {
    throw new InvariantProfileError(`${label} selector has an invalid attribute name`);
  }
  let rest = trimmed.slice(nameMatch[0].length).trimStart();
  if (rest.length === 0) return;
  const operator = /^[~|^$*]?=/.exec(rest);
  if (operator === null) {
    throw new InvariantProfileError(`${label} selector has an invalid attribute operator`);
  }
  rest = rest.slice(operator[0].length).trimStart();
  if (rest.length === 0) {
    throw new InvariantProfileError(`${label} selector attribute needs a value`);
  }
  const validFlag = (tail: string): boolean => {
    const trimmedTail = tail.trim();
    return trimmedTail.length === 0 || /^[is]$/i.test(trimmedTail);
  };
  const quote = rest[0] === '"' || rest[0] === "'" ? rest[0] : null;
  if (quote !== null) {
    const close = rest.indexOf(quote, 1);
    if (close === -1 || !validFlag(rest.slice(close + 1))) {
      throw new InvariantProfileError(`${label} selector has an invalid quoted attribute value`);
    }
    assert(close >= 1, "quoted attribute value closing quote must follow opening");
    return;
  }
  const parts = rest.split(/\s+/);
  if (parts.length === 0 || parts.length > 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0] ?? "")) {
    throw new InvariantProfileError(`${label} selector has an invalid unquoted attribute value`);
  }
  if (parts.length === 2 && !/^[is]$/i.test(parts[1] ?? "")) {
    throw new InvariantProfileError(`${label} selector has an invalid attribute flag`);
  }
  assert(parts[0] !== undefined && parts[0].length > 0, "unquoted attribute value exists");
}

function selectorFindClose(
  selector: string,
  label: string,
  open: string,
  close: string,
  from: number,
): number {
  assert(selector.length > 0 && from >= 0, "selector close scan needs inputs");
  assert(open.length === 1 && close.length === 1, "selector delimiters must be single chars");
  let quote: string | null = null;
  for (let cursor = from; cursor < selector.length; cursor += 1) {
    const char = selector[cursor] ?? "";
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === open) {
      throw new InvariantProfileError(`${label} selector has nested ${open}`);
    }
    if (char === close) return cursor;
  }
  return -1;
}

function selectorPseudoEnd(selector: string, label: string, index: number): number {
  assert(selector[index] === ":", "pseudo scan must start at colon");
  assert(index + 1 <= selector.length, "pseudo scan index must stay bounded");
  const doubleColon = selector[index + 1] === ":";
  const nameStart = index + (doubleColon ? 2 : 1);
  const first = selector[nameStart];
  if (first === undefined || !SELECTOR_IDENT_START.test(first)) {
    throw new InvariantProfileError(`${label} selector has an invalid pseudo selector`);
  }
  let cursor = nameStart + 1;
  while (cursor < selector.length && /[A-Za-z0-9_-]/.test(selector[cursor] ?? "")) {
    cursor += 1;
  }
  if (selector[cursor] === "(") {
    const close = selectorFindClose(selector, label, "(", ")", cursor + 1);
    if (close === -1) {
      throw new InvariantProfileError(`${label} selector has unbalanced parens`);
    }
    if (selector.slice(cursor + 1, close).trim().length === 0) {
      throw new InvariantProfileError(`${label} selector has an empty pseudo argument`);
    }
    cursor = close + 1;
  }
  assert(cursor > index, "pseudo selector scan must advance");
  return cursor;
}

function selectorCombinatorEnd(selector: string, label: string, index: number): number {
  assert(index >= 0 && index < selector.length, "combinator scan index must be valid");
  assert(">+~,".includes(selector[index] ?? ""), "combinator scan needs combinator char");
  const next = selector.slice(index + 1).trimStart()[0];
  if (next === undefined || next === ">" || next === "+" || next === "~" || next === ",") {
    throw new InvariantProfileError(`${label} selector has an invalid combinator`);
  }
  return index + 1;
}

function validateSelectorSyntax(selector: string, label: string): void {
  assert(selector.length > 0 && selector.length <= 200, "selector syntax input bounded");
  assert(label.length > 0, "selector syntax needs a label");
  let index = 0;
  while (index < selector.length) {
    const char = selector[index] ?? "";
    if (char === " " || char === "\t") {
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      throw new InvariantProfileError(`${label} selector has an unexpected quote`);
    }
    if (char === "[") {
      const close = selectorFindClose(selector, label, "[", "]", index + 1);
      if (close === -1) {
        throw new InvariantProfileError(`${label} selector has unbalanced brackets`);
      }
      validateAttributeSelector(selector.slice(index + 1, close), label);
      index = close + 1;
      continue;
    }
    if (char === "." || char === "#") {
      const next = selector[index + 1];
      if (next === undefined || !SELECTOR_IDENT_START.test(next)) {
        throw new InvariantProfileError(`${label} selector has an invalid class or id`);
      }
      index += 2;
      continue;
    }
    if (char === ":") {
      index = selectorPseudoEnd(selector, label, index);
      continue;
    }
    if (char === ">" || char === "+" || char === "~" || char === ",") {
      index = selectorCombinatorEnd(selector, label, index);
      continue;
    }
    if (/[A-Za-z0-9_*|-]/.test(char)) {
      index += 1;
      continue;
    }
    throw new InvariantProfileError(`${label} selector has unsupported syntax`);
  }
  assert(index === selector.length, "selector syntax scan must consume input");
}

function assertValidSelector(selector: string | null | undefined, label: string): void {
  assert(typeof label === "string", "selector validation label must be text");
  assert(label.length > 0, "selector validation needs a label");
  if (selector === undefined || selector === null) return;
  if (!SELECTOR_PATTERN.test(selector)) {
    throw new InvariantProfileError(`${label} selector has unsupported characters`);
  }
  let brackets = 0;
  let parens = 0;
  let quote: string | null = null;
  for (let index = 0; index < selector.length; index += 1) {
    const char = selector[index] ?? "";
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      continue;
    }
    if (char === "[") brackets += 1;
    if (char === "]") brackets -= 1;
    if (char === "(") parens += 1;
    if (char === ")") parens -= 1;
    if (brackets < 0 || parens < 0) {
      throw new InvariantProfileError(`${label} selector has unbalanced brackets`);
    }
  }
  if (quote !== null || brackets !== 0 || parens !== 0) {
    throw new InvariantProfileError(`${label} selector is not balanced`);
  }
  const trimmed = selector.trim();
  if (/^[>+~,]|[>+~,]$/.test(trimmed)) {
    throw new InvariantProfileError(`${label} selector starts or ends with a combinator`);
  }
  validateSelectorSyntax(trimmed, label);
}

function validateExtractorSelector(extractor: {
  readonly from: string;
  readonly selector?: string | null;
  readonly fields?: Readonly<Record<string, { readonly selector?: string | null }>>;
}, label: string): void {
  assert(extractor !== null && typeof extractor === "object", "extractor must be an object");
  assert(label.length > 0, "extractor validation needs a label");
  if (extractor.from === "dom" &&
    (extractor.selector === undefined || extractor.selector === null)) {
    throw new InvariantProfileError(`${label} dom extractor needs selector`);
  }
  if (extractor.selector !== undefined && extractor.selector !== null) {
    assertValidSelector(extractor.selector, label);
  }
  for (const [name, field] of Object.entries(extractor.fields ?? {}).slice(0, 32)) {
    if (field.selector !== undefined && field.selector !== null) {
      assertValidSelector(field.selector, `${label}.${name}`);
    }
  }
}

type CustomTemplate = InvariantProfile["templatePacks"][number]["templates"][number];

function validateCustomTemplate(
  template: CustomTemplate,
  packId: string,
  templateIds: Set<string>,
): void {
  assert(template.id.length > 0 && packId.length > 0, "template validation needs ids");
  assert(templateIds instanceof Set, "template validation needs id set");
  if (!template.id.startsWith(`${packId}.`)) {
    throw new InvariantProfileError(
      `template ${template.id} must start with pack id ${packId}`,
    );
  }
  if (templateIds.has(template.id)) {
    throw new InvariantProfileError(`duplicate template id: ${template.id}`);
  }
  templateIds.add(template.id);
  if (template.formula !== undefined && template.formula !== null) {
    try {
      parseExpression(template.formula);
    } catch (error) {
      if (error instanceof ExpressionError) {
        throw new InvariantProfileError(
          `template ${template.id} formula is invalid: ${error.message}`,
        );
      }
      throw error;
    }
  }
  if (template.temporal === "within") {
    const steps = template.withinSteps;
    if (steps === undefined || steps === null || !Number.isInteger(steps) || steps < 1 ||
      steps > 500) {
      throw new InvariantProfileError(
        `template ${template.id} within requires withinSteps in [1, 500]`,
      );
    }
  }
  if (template.oracleKind === "expression" &&
    (template.formula === undefined || template.formula === null)) {
    throw new InvariantProfileError(
      `template ${template.id} expression oracle requires a formula`,
    );
  }
  if (template.oracleKind === "temporal") {
    if (template.temporal === undefined || template.temporal === null) {
      throw new InvariantProfileError(
        `template ${template.id} temporal oracle requires a temporal operator`,
      );
    }
    if (template.formula === undefined || template.formula === null) {
      throw new InvariantProfileError(
        `template ${template.id} temporal oracle requires a formula`,
      );
    }
  }
}

function validateTemplatePacks(profile: InvariantProfile): void {
  assert(Array.isArray(profile.templatePacks), "template pack validation needs list");
  const templateIds = new Set<string>(); const packIds = new Set<string>();
  let customPacks = 0;
  for (const pack of profile.templatePacks) {
    if (packIds.has(pack.id)) {
      throw new InvariantProfileError(`duplicate template pack id: ${pack.id}`);
    }
    packIds.add(pack.id);
    if (RESERVED_TEMPLATE_PACK_IDS.has(pack.id)) {
      if (pack.templates.length > 0) {
        throw new InvariantProfileError(
          `template pack id ${pack.id} collides with a built-in pack`,
        );
      }
    } else {
      customPacks += 1;
    }
    if (customPacks > MAX_CUSTOM_TEMPLATE_PACKS) {
      throw new InvariantProfileError(
        `profile has more than ${MAX_CUSTOM_TEMPLATE_PACKS} custom template packs`,
      );
    }
    for (const template of pack.templates) validateCustomTemplate(template, pack.id, templateIds);
  }
  assert(templateIds.size >= 0, "template id set must exist");
}

function validateContracts(profile: InvariantProfile): void {
  assert(Array.isArray(profile.contracts), "contract validation needs contract list");
  for (const contract of profile.contracts) {
    if (contract.oracle.kind === "expression") {
      try {
        parseExpression(contract.statement);
      } catch (error) {
        if (error instanceof ExpressionError) {
          throw new InvariantProfileError(
            `contract ${contract.id} statement is not a valid expression: ${error.message}`,
          );
        }
        throw error;
      }
    } else if (contract.temporal !== null && contract.temporal !== undefined) {
      throw new InvariantProfileError(
        `contract ${contract.id} temporal operator requires expression oracle`,
      );
    }
    if (contract.temporal === "within") {
      const steps = contract.withinSteps;
      if (steps === undefined || steps === null || !Number.isInteger(steps) || steps < 1 ||
        steps > 500) {
        throw new InvariantProfileError("within contract requires withinSteps in [1, 500]");
      }
    }
    const symbolNames = Object.keys(contract.symbols);
    if (symbolNames.length > PROFILE_CONTRACT_SYMBOLS_MAX) {
      throw new InvariantProfileError(
        `contract ${contract.id} has more than ${PROFILE_CONTRACT_SYMBOLS_MAX} symbols`,
      );
    }
    for (const [name, extractor] of Object.entries(contract.symbols)) {
      validateExtractorSelector(extractor, `contract ${contract.id}.${name}`);
    }
  }
  assert(profile.contracts.length <= PROFILE_CONTRACTS_MAX, "contracts bounded");
}

function validateProfileIdentity(profile: InvariantProfile): void {
  const contractIds = new Set(profile.contracts.map((contract) => contract.id));
  if (contractIds.size !== profile.contracts.length) {
    throw new InvariantProfileError("contract ids must be unique");
  }
  const roleIds = new Set(profile.roles.map((role) => role.id));
  if (roleIds.size !== profile.roles.length) {
    throw new InvariantProfileError("profile role ids must be unique");
  }
  if (Object.keys(profile.extractors).length > PROFILE_EXTRACTORS_MAX) {
    throw new InvariantProfileError(
      `profile has more than ${PROFILE_EXTRACTORS_MAX} extractors`,
    );
  }
  for (const [name, extractor] of Object.entries(profile.extractors)) {
    validateExtractorSelector(extractor, `extractor ${name}`);
  }
  assert(Object.keys(profile.extractors).length <= PROFILE_EXTRACTORS_MAX, "extractors bounded");
  assert(contractIds.size === profile.contracts.length, "contract ids unique");
  assert(roleIds.size === profile.roles.length, "role ids unique");
}

export function parseInvariantProfile(raw: unknown): InvariantProfile {
  assert(raw !== null, "profile input must not be null");
  assertNoSecrets(raw, "profile");
  const serialized = JSON.stringify(raw);
  if (serialized === undefined || utf8ByteLength(serialized) > INVARIANT_PROFILE_BYTES_MAX) {
    throw new InvariantProfileError(
      `profile must be JSON within ${INVARIANT_PROFILE_BYTES_MAX} bytes`,
    );
  }
  const parsed = invariantProfileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new InvariantProfileError(`invalid invariant profile: ${formatZodError(parsed.error)}`);
  }
  validateProfileIdentity(parsed.data);
  assertSafeLiteralStrings(parsed.data);
  validateTemplatePacks(parsed.data);
  validateContracts(parsed.data);
  assert(parsed.data.version === 1, "profile version must remain one");
  assert(parsed.data.contracts.length <= PROFILE_CONTRACTS_MAX, "profile contracts bounded");
  return parsed.data;
}

export function defaultInvariantProfile(): InvariantProfile {
  const profile = parseInvariantProfile({ version: 1 });
  assert(profile.version === 1, "default profile version must be one");
  assert(profile.id === "default", "default profile id must be default");
  return profile;
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (Array.isArray(override)) return [...override];
  if (!isRecord(base) || !isRecord(override)) return structuredClone(override);
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    output[key] = structuredClone(value);
  }
  const stack: Array<{
    readonly target: Record<string, unknown>;
    readonly base: Record<string, unknown>;
    readonly override: Record<string, unknown>;
    readonly depth: number;
  }> = [{ target: output, base, override, depth: 0 }];
  let steps = 0;
  while (stack.length > 0) {
    steps += 1;
    if (steps > 5_000) throw new InvariantProfileError("profile merge exceeded limit");
    const frame = stack.pop();
    if (frame === undefined) continue;
    if (frame.depth > 8) throw new InvariantProfileError("profile merge depth exceeded");
    for (const [key, value] of Object.entries(frame.override)) {
      const baseValue = frame.base[key];
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        frame.target[key] = [...value];
        continue;
      }
      if (isRecord(value) && isRecord(baseValue)) {
        const child: Record<string, unknown> = {};
        for (const [childKey, childValue] of Object.entries(baseValue)) {
          child[childKey] = structuredClone(childValue);
        }
        frame.target[key] = child;
        stack.push({ target: child, base: baseValue, override: value, depth: frame.depth + 1 });
        continue;
      }
      frame.target[key] = structuredClone(value);
    }
  }
  assert(steps <= 5_000, "profile merge steps bounded");
  return output;
}

export function mergeProfileLayers(
  layers: readonly unknown[],
): InvariantProfile {
  assert(Array.isArray(layers) && layers.length >= 1 && layers.length <= 5, "profile layers");
  let merged: unknown = defaultInvariantProfile();
  let applied = 0;
  for (const layer of layers) {
    if (layer === undefined || layer === null) continue;
    if (!isRecord(layer)) {
      throw new InvariantProfileError("profile layer must be an object");
    }
    const normalizedLayer = layer["version"] === undefined ? { ...layer, version: 1 } : layer;
    parseInvariantProfile(normalizedLayer);
    merged = deepMerge(merged, normalizedLayer);
    applied += 1;
  }
  if (applied === 0) {
    throw new InvariantProfileError("at least one profile layer is required");
  }
  const profile = parseInvariantProfile(merged);
  assert(profile.version === 1, "merged profile must stay version one");
  assert(applied <= layers.length, "applied layer count must stay bounded");
  return profile;
}

export function canonicalProfileJson(profile: InvariantProfile): string {
  assert(profile.version === 1, "canonical profile needs version one");
  const parsed = parseInvariantProfile(profile);
  const text = JSON.stringify(parsed);
  assert(utf8ByteLength(text) <= INVARIANT_PROFILE_BYTES_MAX, "canonical profile size");
  return text;
}

export function hashInvariantProfile(profile: InvariantProfile): string {
  const hash = sha256Hex(canonicalProfileJson(profile));
  assert(hash.length === 64, "profile hash must be sha256");
  return hash;
}

export function profileExtractorNames(profile: InvariantProfile): readonly string[] {
  assert(profile.version === 1, "extractor names need valid profile");
  const names = Object.keys(profile.extractors);
  assert(names.length <= PROFILE_EXTRACTORS_MAX, "profile extractors bounded");
  return names;
}

export function validateProfileExtractorLimit(profile: InvariantProfile): void {
  assert(profile.version === 1, "extractor limit needs valid profile");
  const count = Object.keys(profile.extractors).length;
  if (count > PROFILE_EXTRACTORS_MAX) {
    throw new InvariantProfileError(`profile has more than ${PROFILE_EXTRACTORS_MAX} extractors`);
  }
}
export const DEFAULT_VIEWPORTS: readonly ProfileViewport[] = [
  { label: "desktop", width: 1440, height: 900 },
  { label: "tablet", width: 768, height: 1024 },
  { label: "mobile", width: 390, height: 844 },
];

export function effectiveViewports(
  profile: InvariantProfile,
): readonly ProfileViewport[] {
  assert(profile.version === 1, "viewport lookup needs a valid profile");
  if (profile.scope.viewports.length > 0) {
    assert(profile.scope.viewports.length <= PROFILE_VIEWPORTS_MAX, "profile viewports bounded");
    return profile.scope.viewports;
  }
  assert(DEFAULT_VIEWPORTS.length === 3, "default viewport presets must stay bounded");
  return DEFAULT_VIEWPORTS;
}

export function formatViewportPresets(viewports: readonly ProfileViewport[]): string {
  assert(viewports.length >= 1 && viewports.length <= PROFILE_VIEWPORTS_MAX, "viewport list");
  const rendered = viewports.map((viewport) =>
    `${viewport.label} ${viewport.width}x${viewport.height}`
  );
  const text = rendered.join(", ");
  assert(text.length > 0 && text.length <= 500, "viewport preset text bounded");
  return text;
}


function normalizedRoute(route: string): string {
  assert(route.length > 0 && route.length <= 2_000, "ignored route input bounded");
  try {
    const parsed = new URL(route, "http://replay.local");
    const pathname = `${parsed.pathname}${parsed.search}`;
    return pathname.length > 0 ? pathname : "/";
  } catch {
    return route.split("?")[0] ?? route;
  }
}

export function isIgnoredRoute(profile: InvariantProfile, route: string): boolean {
  assert(profile.version === 1, "ignored route check needs a valid profile");
  const candidate = normalizedRoute(route);
  const candidatePath = candidate.split("?")[0] ?? candidate;
  const ignored = profile.scope.ignoredRoutes.some((pattern) => {
    const normalized = normalizedRoute(pattern);
    const target = normalized.includes("?") ? candidate : candidatePath;
    if (normalized.endsWith("*")) {
      return target.startsWith(normalized.slice(0, -1));
    }
    return target === normalized;
  });
  assert(typeof ignored === "boolean", "ignored route result must be boolean");
  return ignored;
}
