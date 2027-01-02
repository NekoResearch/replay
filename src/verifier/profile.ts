import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { assert, type TargetManifest } from "../manifest.ts";
import { OracleError, parseOracle, type OracleSpec } from "./oracle.ts";
import type { RoleLoginSpec } from "./contracts.ts";
import { SCENARIO_STEPS_MAX } from "../core/limits.ts";
import {
  ScenarioError,
  parseScenarioSteps,
  type ScenarioStep,
} from "./scenario.ts";

export class VerificationProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerificationProfileError";
  }
}

const TERMINAL_SERVICE = "target";

export interface ShellProfile {
  readonly enabled: boolean;
  readonly defaultService: string | null;
  readonly allowedServices: readonly string[];
}

export interface VerificationClaim {
  readonly id: string;
  readonly title: string;
  readonly required: boolean;
  readonly role: string | null;
  readonly steps: readonly ScenarioStep[];
  readonly oracle: OracleSpec;
}

export interface VerificationRole {
  readonly id: string;
  readonly description: string | null;
  readonly usernameEnv: string | null;
  readonly passwordEnv: string | null;
  readonly login: RoleLoginSpec | null;
}

export type ResetProfile =
  | { readonly strategy: "fresh" }
  | { readonly strategy: "endpoint"; readonly path: string; readonly method: "POST" }
  | { readonly strategy: "snapshot" };

export const RESET_PROFILE_KEYS = new Set(["strategy", "path", "method"]);

export interface FaultRule {
  readonly id: string;
  readonly match: string;
  readonly action: "abort" | "status" | "delay";
  readonly count: number;
  readonly status: number;
  readonly delayMs: number;
  readonly method?: string | null;
}

export interface VerificationProfile {
  readonly version: 1;
  readonly shell: ShellProfile;
  readonly claims: readonly VerificationClaim[];
  readonly roles: readonly VerificationRole[];
  readonly reset: ResetProfile;
  readonly flows: readonly string[];
  readonly gaps: readonly string[];
  readonly faults: readonly FaultRule[];
  readonly proxyFaults: readonly FaultRule[];
  readonly faultPlans: Readonly<Record<string, readonly FaultRule[]>>;
}

const PROFILE_KEYS = new Set([
  "version",
  "shell",
  "claims",
  "roles",
  "reset",
  "flows",
  "gaps",
  "faults",
  "proxy_faults",
  "fault_plans",
]);
const SHELL_KEYS = new Set(["enabled", "defaultService", "allowedServices"]);
const CLAIM_KEYS = new Set(["id", "title", "required", "role", "steps", "oracle"]);
const ROLE_KEYS = new Set(["id", "description", "username_env", "password_env", "login"]);
const ROLE_LOGIN_KEYS = new Set([
  "path",
  "username_selector",
  "password_selector",
  "submit_selector",
  "success_path",
]);
const FAULT_KEYS = new Set(["id", "match", "action", "count", "status", "delayMs", "method"]);
const FAULT_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
const FAULTS_MAX = 16;
const FAULT_PLANS_MAX = 8;
const FAULT_PLAN_RULES_MAX = 8;
const MAX_PROFILE_BYTES = 65_536;
const MAX_SERVICES = 16;
const MAX_CLAIMS = 200;
const MAX_ROLES = 16;
const MAX_FLOWS = 200;
const MAX_GAPS = 100;
const MAX_TEXT_CHARS = 500;
const CLAIM_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FAULT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FAULT_ACTIONS = ["abort", "status", "delay"] as const;
const ENV_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const SERVICE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const LOGIN_PATH_PATTERN = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,499}$/;
const SELECTOR_PATTERN = /^[A-Za-z0-9#._\-\[\]="'(): >+~*,^$|]{1,200}$/;
const SECRET_KEY_PATTERN = /(secret|password|token|apikey|api_key|credential)/i;
const NON_SECRET_SELECTOR_KEYS = new Set(["password_selector"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNoSecretKeys(value: unknown, path: string, depth = 0): void {
  assert(depth >= 0 && depth <= 8, "profile nesting must stay bounded");
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoSecretKeys(item, path, depth + 1);
    }
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const allowed = key.endsWith("_env") || NON_SECRET_SELECTOR_KEYS.has(key);
    if (SECRET_KEY_PATTERN.test(key) && !allowed) {
      throw new VerificationProfileError(`${path}.${key} must not embed secrets`);
    }
    assertNoSecretKeys(child, `${path}.${key}`, depth + 1);
  }
}

function parseAllowedServices(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SERVICES) {
    throw new VerificationProfileError(
      `shell.allowedServices must contain 1 to ${MAX_SERVICES} service names`,
    );
  }
  const services: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !SERVICE_PATTERN.test(item)) {
      throw new VerificationProfileError(
        "shell.allowedServices entries must match a safe service name",
      );
    }
    if (services.includes(item)) {
      throw new VerificationProfileError(`duplicate shell service: ${item}`);
    }
    services.push(item);
  }
  assert(services.length >= 1 && services.length <= MAX_SERVICES, "services count bounded");
  return services;
}

function parseShellProfile(raw: unknown): ShellProfile {
  if (raw === undefined) {
    return { enabled: false, defaultService: null, allowedServices: [] };
  }
  if (!isRecord(raw)) {
    throw new VerificationProfileError("shell must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!SHELL_KEYS.has(key)) {
      throw new VerificationProfileError(`shell: unknown key "${key}"`);
    }
  }
  if (raw["enabled"] !== undefined && typeof raw["enabled"] !== "boolean") {
    throw new VerificationProfileError("shell.enabled must be a boolean");
  }
  const enabled = raw["enabled"] === true;
  const allowedRaw = raw["allowedServices"];
  const allowedServices = allowedRaw === undefined ? [] : parseAllowedServices(allowedRaw);
  const defaultRaw = raw["defaultService"];
  let defaultService: string | null = null;
  if (defaultRaw !== undefined && defaultRaw !== null) {
    if (typeof defaultRaw !== "string" || !SERVICE_PATTERN.test(defaultRaw)) {
      throw new VerificationProfileError("shell.defaultService must be a safe service name");
    }
    defaultService = defaultRaw;
  }
  if (enabled) {
    if (allowedServices.length === 0) {
      throw new VerificationProfileError("shell.enabled requires shell.allowedServices");
    }
    if (defaultService === null) {
      defaultService = allowedServices[0] ?? null;
    }
    assert(defaultService !== null, "enabled shell needs a default service");
    if (!allowedServices.includes(defaultService)) {
      throw new VerificationProfileError(
        "shell.defaultService must be listed in shell.allowedServices",
      );
    }
  } else if (defaultService !== null && !allowedServices.includes(defaultService)) {
    throw new VerificationProfileError(
      "shell.defaultService must be listed in shell.allowedServices when present",
    );
  }
  const profile: ShellProfile = { enabled, defaultService, allowedServices };
  if (profile.enabled) {
    assert(profile.defaultService !== null, "enabled shell profile needs default service");
  }
  return profile;
}

function parseClaim(raw: unknown): VerificationClaim {
  if (!isRecord(raw)) {
    throw new VerificationProfileError("claims entries must be objects");
  }
  for (const key of Object.keys(raw)) {
    if (!CLAIM_KEYS.has(key)) {
      throw new VerificationProfileError(`claim: unknown key "${key}"`);
    }
  }
  const id = raw["id"];
  const title = raw["title"];
  if (typeof id !== "string" || !CLAIM_ID_PATTERN.test(id)) {
    throw new VerificationProfileError("claim id must be a safe lowercase identifier");
  }
  if (typeof title !== "string" || title.trim().length === 0 || title.length > 200) {
    throw new VerificationProfileError("claim title must be 1 to 200 characters");
  }
  const required = raw["required"] === undefined ? true : raw["required"];
  if (typeof required !== "boolean") {
    throw new VerificationProfileError("claim required must be a boolean");
  }
  const roleRaw = raw["role"];
  let role: string | null = null;
  if (roleRaw !== undefined && roleRaw !== null) {
    if (typeof roleRaw !== "string" || !ROLE_ID_PATTERN.test(roleRaw)) {
      throw new VerificationProfileError("claim role must be a safe role id");
    }
    role = roleRaw;
  }
  let steps: ScenarioStep[];
  try {
    steps = parseScenarioSteps(raw["steps"] ?? []);
  } catch (error) {
    if (error instanceof ScenarioError) {
      throw new VerificationProfileError(`claim ${id} steps: ${error.message}`);
    }
    throw error;
  }
  let oracle: OracleSpec;
  try {
    oracle = parseOracle(raw["oracle"]);
  } catch (error) {
    if (error instanceof OracleError) {
      throw new VerificationProfileError(`claim ${id} oracle: ${error.message}`);
    }
    throw error;
  }
  assert(steps.length <= SCENARIO_STEPS_MAX, "claim steps must stay bounded");
  assert(oracle.kind.length > 0, "claim oracle must have a kind");
  return { id, title: title.trim(), required, role, steps, oracle };
}

function parseClaims(raw: unknown): VerificationClaim[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_CLAIMS) {
    throw new VerificationProfileError(`claims must be an array of at most ${MAX_CLAIMS} entries`);
  }
  const claims: VerificationClaim[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    const claim = parseClaim(item);
    if (ids.has(claim.id)) {
      throw new VerificationProfileError(`duplicate claim id: ${claim.id}`);
    }
    ids.add(claim.id);
    claims.push(claim);
  }
  assert(claims.length <= MAX_CLAIMS, "parsed claims must stay bounded");
  assert(ids.size === claims.length, "claim ids must be unique");
  return claims;
}

function parseEnvReference(raw: unknown, label: string): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "string" || !ENV_PATTERN.test(raw)) {
    throw new VerificationProfileError(`${label} must be an environment variable name`);
  }
  return raw;
}

function parseLoginPath(raw: unknown, label: string): string {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > 500 ||
    !LOGIN_PATH_PATTERN.test(raw) ||
    raw.startsWith("//")
  ) {
    throw new VerificationProfileError(`${label} must be a safe absolute path`);
  }
  assert(raw.startsWith("/"), "login path must be absolute");
  assert(!raw.startsWith("//"), "login path must not be protocol-relative");
  return raw;
}

function parseRoleLogin(raw: unknown, roleId: string): RoleLoginSpec | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isRecord(raw)) {
    throw new VerificationProfileError(`role ${roleId} login must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!ROLE_LOGIN_KEYS.has(key)) {
      throw new VerificationProfileError(`role ${roleId} login: unknown key "${key}"`);
    }
  }
  const path = parseLoginPath(raw["path"], `role ${roleId} login.path`);
  const selectors: string[] = [];
  for (const key of ["username_selector", "password_selector", "submit_selector"]) {
    const selector = raw[key];
    if (typeof selector !== "string" || !SELECTOR_PATTERN.test(selector)) {
      throw new VerificationProfileError(`role ${roleId} login.${key} must be a safe selector`);
    }
    assert(selector.length > 0 && selector.length <= 200, "login selector must be bounded");
    selectors.push(selector);
  }
  const successRaw = raw["success_path"];
  const successPath = successRaw === undefined || successRaw === null
    ? null
    : parseLoginPath(successRaw, `role ${roleId} login.success_path`);
  const login: RoleLoginSpec = {
    path,
    usernameSelector: selectors[0] ?? "",
    passwordSelector: selectors[1] ?? "",
    submitSelector: selectors[2] ?? "",
    successPath,
  };
  assert(login.usernameSelector.length > 0, "login username selector required");
  assert(login.passwordSelector.length > 0, "login password selector required");
  assert(login.submitSelector.length > 0, "login submit selector required");
  return login;
}

function parseRoles(raw: unknown): VerificationRole[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_ROLES) {
    throw new VerificationProfileError(`roles must be an array of at most ${MAX_ROLES} entries`);
  }
  const roles: VerificationRole[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new VerificationProfileError("roles entries must be objects");
    }
    for (const key of Object.keys(item)) {
      if (!ROLE_KEYS.has(key)) {
        throw new VerificationProfileError(`role: unknown key "${key}"`);
      }
    }
    const id = item["id"];
    if (typeof id !== "string" || !ROLE_ID_PATTERN.test(id) || ids.has(id)) {
      throw new VerificationProfileError("role id must be unique and safe");
    }
    const description = item["description"];
    if (description !== undefined && description !== null) {
      if (typeof description !== "string" || description.length === 0 ||
        description.length > MAX_TEXT_CHARS) {
        throw new VerificationProfileError("role description must be bounded");
      }
    }
    ids.add(id);
    const usernameEnv = parseEnvReference(item["username_env"], "role username_env");
    const passwordEnv = parseEnvReference(item["password_env"], "role password_env");
    if ((usernameEnv === null) !== (passwordEnv === null)) {
      throw new VerificationProfileError(`role ${id} must declare both env credential names`);
    }
    const login = parseRoleLogin(item["login"], id);
    if (login !== null && (usernameEnv === null || passwordEnv === null)) {
      throw new VerificationProfileError(`role ${id} login requires username_env and password_env`);
    }
    roles.push({
      id,
      description: typeof description === "string" ? description : null,
      usernameEnv,
      passwordEnv,
      login,
    });
  }
  assert(roles.length <= MAX_ROLES, "roles must stay bounded");
  assert(ids.size === roles.length, "role ids must be unique");
  return roles;
}

function parseReset(raw: unknown): ResetProfile {
  if (raw === undefined) {
    return { strategy: "fresh" };
  }
  if (!isRecord(raw)) {
    throw new VerificationProfileError("reset must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!RESET_PROFILE_KEYS.has(key)) {
      throw new VerificationProfileError(`reset: unknown key "${key}"`);
    }
  }
  const strategy = raw["strategy"];
  if (strategy === "fresh") {
    if (raw["path"] !== undefined || raw["method"] !== undefined) {
      throw new VerificationProfileError("fresh reset does not accept path or method");
    }
    return { strategy: "fresh" };
  }
  if (strategy === "snapshot") {
    if (raw["path"] !== undefined || raw["method"] !== undefined) {
      throw new VerificationProfileError("snapshot reset does not accept path or method");
    }
    return { strategy: "snapshot" };
  }
  if (strategy === "endpoint") {
    const path = raw["path"];
    const method = raw["method"] ?? "POST";
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      path.length > 500 ||
      !path.startsWith("/") ||
      /[\u0000-\u001f\u007f]/.test(path)
    ) {
      throw new VerificationProfileError("endpoint reset needs a safe absolute path");
    }
    if (method !== "POST") {
      throw new VerificationProfileError("endpoint reset method must be POST");
    }
    return { strategy: "endpoint", path, method };
  }
  throw new VerificationProfileError("reset.strategy must be fresh, endpoint or snapshot");
}

function parseTextList(raw: unknown, label: string, max: number): string[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > max) {
    throw new VerificationProfileError(`${label} must be an array of at most ${max} entries`);
  }
  const items: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0 || item.length > MAX_TEXT_CHARS) {
      throw new VerificationProfileError(`${label} entries must be bounded non-empty strings`);
    }
    items.push(item.trim());
  }
  assert(items.length <= max, `${label} count must stay bounded`);
  return items;
}

function parseFaultRule(raw: unknown, label: string, ids: Set<string>): FaultRule {
  if (!isRecord(raw)) {
    throw new VerificationProfileError(`${label} entries must be objects`);
  }
  for (const key of Object.keys(raw)) {
    if (!FAULT_KEYS.has(key)) {
      throw new VerificationProfileError(`${label}: unknown key "${key}"`);
    }
  }
  const id = raw["id"];
  const match = raw["match"];
  const action = raw["action"];
  if (typeof id !== "string" || !FAULT_ID_PATTERN.test(id) || ids.has(id)) {
    throw new VerificationProfileError(`${label}: fault id must be unique and safe`);
  }
  if (
    typeof match !== "string" ||
    match.length === 0 ||
    match.length > 200 ||
    !match.startsWith("/") ||
    /[\u0000-\u001f\u007f]/.test(match)
  ) {
    throw new VerificationProfileError(
      `${label}: fault match must be a safe absolute path pattern`,
    );
  }
  if (typeof action !== "string" || !FAULT_ACTIONS.includes(action as FaultRule["action"])) {
    throw new VerificationProfileError(`${label}: fault action must be abort, status or delay`);
  }
  const method = raw["method"];
  if (method !== undefined && method !== null) {
    if (typeof method !== "string" || !FAULT_METHODS.includes(method as never)) {
      throw new VerificationProfileError(`${label}: fault method must be an HTTP method`);
    }
  }
  const count = raw["count"] ?? 1;
  const status = raw["status"] ?? 503;
  const delayMs = raw["delayMs"] ?? 500;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 50) {
    throw new VerificationProfileError(`${label}: fault count must be an integer in [1, 50]`);
  }
  if (
    typeof status !== "number" ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  ) {
    throw new VerificationProfileError(`${label}: fault status must be an HTTP status code`);
  }
  if (
    typeof delayMs !== "number" ||
    !Number.isInteger(delayMs) ||
    delayMs < 10 ||
    delayMs > 5_000
  ) {
    throw new VerificationProfileError(`${label}: fault delayMs must be an integer in [10, 5000]`);
  }
  ids.add(id);
  assert(ids.size <= FAULTS_MAX, "fault id set must stay bounded");
  return {
    id,
    match,
    action: action as FaultRule["action"],
    count,
    status,
    delayMs,
    method: typeof method === "string" ? method : null,
  };
}

function parseFaultRules(raw: unknown, label: string, max: number): FaultRule[] {
  assert(max > 0 && max <= FAULTS_MAX, "fault rule bound out of range");
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > max) {
    throw new VerificationProfileError(`${label} must be an array of at most ${max} entries`);
  }
  const faults: FaultRule[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    faults.push(parseFaultRule(item, label, ids));
  }
  assert(faults.length <= max, "parsed fault list must stay bounded");
  assert(ids.size === faults.length, "fault ids must be unique");
  return faults;
}

function parseFaultPlans(raw: unknown): Record<string, FaultRule[]> {
  if (raw === undefined) {
    return {};
  }
  if (!isRecord(raw)) {
    throw new VerificationProfileError("fault_plans must be an object");
  }
  const keys = Object.keys(raw);
  if (keys.length > FAULT_PLANS_MAX) {
    throw new VerificationProfileError(
      `fault_plans must contain at most ${FAULT_PLANS_MAX} plans`,
    );
  }
  const plans: Record<string, FaultRule[]> = {};
  for (const name of keys) {
    if (!FAULT_ID_PATTERN.test(name)) {
      throw new VerificationProfileError("fault plan name must be a safe identifier");
    }
    plans[name] = parseFaultRules(raw[name], `fault_plans.${name}`, FAULT_PLAN_RULES_MAX);
  }
  assert(Object.keys(plans).length <= FAULT_PLANS_MAX, "fault plans must stay bounded");
  return plans;
}

export function parseVerificationProfile(raw: unknown): VerificationProfile {
  if (!isRecord(raw)) {
    throw new VerificationProfileError("verification profile must be a JSON object");
  }
  assertNoSecretKeys(raw, "profile");
  for (const key of Object.keys(raw)) {
    if (!PROFILE_KEYS.has(key)) {
      throw new VerificationProfileError(`profile: unknown key "${key}"`);
    }
  }
  if (raw["version"] !== 1) {
    throw new VerificationProfileError("verification profile version must be 1");
  }
  const shell = parseShellProfile(raw["shell"]);
  const roles = parseRoles(raw["roles"]);
  const claims = parseClaims(raw["claims"]);
  const roleIds = new Set(roles.map((role) => role.id));
  for (const claim of claims) {
    if (claim.role !== null && !roleIds.has(claim.role)) {
      throw new VerificationProfileError(
        `claim ${claim.id} references unknown role "${claim.role}"`,
      );
    }
  }
  const reset = parseReset(raw["reset"]);
  const flows = parseTextList(raw["flows"], "flows", MAX_FLOWS);
  const gaps = parseTextList(raw["gaps"], "gaps", MAX_GAPS);
  const faults = parseFaultRules(raw["faults"], "faults", FAULTS_MAX);
  const proxyFaults = parseFaultRules(raw["proxy_faults"], "proxy_faults", FAULTS_MAX);
  const faultPlans = parseFaultPlans(raw["fault_plans"]);
  const profile: VerificationProfile = {
    version: 1,
    shell,
    claims,
    roles,
    reset,
    flows,
    gaps,
    faults,
    proxyFaults,
    faultPlans,
  };
  assert(profile.version === 1, "profile version must stay 1");
  assert(profile.shell.enabled || profile.shell.defaultService === null, "disabled shell default");
  assert(profile.claims.length <= MAX_CLAIMS, "profile claims must stay bounded");
  assert(profile.roles.length <= MAX_ROLES, "profile roles must stay bounded");
  assert(
    profile.reset.strategy === "fresh" ||
      profile.reset.strategy === "endpoint" ||
      profile.reset.strategy === "snapshot",
    "profile reset strategy must be valid",
  );
  return profile;
}

export function verificationProfilePath(root: string): string {
  assert(root.length > 0, "target root must not be empty");
  const path = join(root, ".replay", "target", "verify.json");
  assert(path.endsWith("verify.json"), "profile path must end in verify.json");
  return path;
}

export function readVerificationProfile(root: string): VerificationProfile | null {
  assert(root.length > 0, "profile root must not be empty");
  const path = verificationProfilePath(root);
  if (!existsSync(path)) {
    return null;
  }
  const size = statSync(path).size;
  if (size > MAX_PROFILE_BYTES) {
    throw new VerificationProfileError(
      `verification profile exceeds ${MAX_PROFILE_BYTES} bytes`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new VerificationProfileError(`verification profile is not valid JSON: ${String(error)}`);
  }
  const profile = parseVerificationProfile(parsed);
  assert(profile.version === 1, "loaded profile version must be 1");
  assert(size >= 0, "loaded profile size must be non-negative");
  return profile;
}

export function faultRulesFor(
  profile: VerificationProfile | null,
  planName: string | null,
): readonly FaultRule[] {
  assert(planName === null || planName.length > 0, "fault plan name must not be empty");
  if (profile === null) {
    if (planName !== null) {
      throw new VerificationProfileError(`unknown fault plan "${planName}"`);
    }
    return [];
  }
  if (planName === null) {
    return profile.faults;
  }
  const rules = profile.faultPlans[planName];
  if (rules === undefined) {
    throw new VerificationProfileError(`unknown fault plan "${planName}"`);
  }
  assert(rules.length <= FAULT_PLAN_RULES_MAX, "selected fault plan must stay bounded");
  return rules;
}

function rawFaultRule(rule: FaultRule): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    id: rule.id,
    match: rule.match,
    action: rule.action,
    count: rule.count,
    status: rule.status,
    delayMs: rule.delayMs,
  };
  if (rule.method !== undefined && rule.method !== null) {
    raw["method"] = rule.method;
  }
  return raw;
}

function rawProfile(profile: VerificationProfile): Record<string, unknown> {
  assert(profile.version === 1, "profile serialization needs version 1");
  const shell: Record<string, unknown> = { enabled: profile.shell.enabled };
  if (profile.shell.defaultService !== null) {
    shell["defaultService"] = profile.shell.defaultService;
  }
  if (profile.shell.allowedServices.length > 0) {
    shell["allowedServices"] = [...profile.shell.allowedServices];
  }
  const roles = profile.roles.map((role) => {
    const raw: Record<string, unknown> = { id: role.id };
    if (role.description !== null) raw["description"] = role.description;
    if (role.usernameEnv !== null) raw["username_env"] = role.usernameEnv;
    if (role.passwordEnv !== null) raw["password_env"] = role.passwordEnv;
    if (role.login !== null) {
      raw["login"] = {
        path: role.login.path,
        username_selector: role.login.usernameSelector,
        password_selector: role.login.passwordSelector,
        submit_selector: role.login.submitSelector,
        ...(role.login.successPath === null ? {} : { success_path: role.login.successPath }),
      };
    }
    return raw;
  });
  const claims = profile.claims.map((claim) => {
    const raw: Record<string, unknown> = {
      id: claim.id,
      title: claim.title,
      required: claim.required,
      steps: claim.steps.map((step) => ({
        ...step,
        args: { ...step.args },
        evidence: [...step.evidence],
      })),
      oracle: claim.oracle,
    };
    if (claim.role !== null) raw["role"] = claim.role;
    return raw;
  });
  const reset = profile.reset.strategy === "endpoint"
    ? { strategy: "endpoint", path: profile.reset.path, method: profile.reset.method }
    : { strategy: profile.reset.strategy };
  const faultPlans: Record<string, unknown> = {};
  for (const [name, rules] of Object.entries(profile.faultPlans)) {
    faultPlans[name] = rules.map(rawFaultRule);
  }
  return {
    version: 1,
    shell,
    roles,
    reset,
    flows: [...profile.flows],
    gaps: [...profile.gaps],
    faults: profile.faults.map(rawFaultRule),
    proxy_faults: profile.proxyFaults.map(rawFaultRule),
    fault_plans: faultPlans,
    claims,
  };
}

export function serializeVerificationProfile(profile: VerificationProfile): string {
  const raw = rawProfile(profile);
  const reparsed = parseVerificationProfile(raw);
  assert(reparsed.version === 1, "serialized profile must round-trip version");
  const text = `${JSON.stringify(raw, null, 2)}\n`;
  assert(Buffer.byteLength(text, "utf8") <= MAX_PROFILE_BYTES, "profile output must stay bounded");
  assert(text.endsWith("\n"), "profile output must end with newline");
  return text;
}

export function writeVerificationProfile(
  root: string,
  raw: unknown,
): VerificationProfile {
  assert(root.length > 0, "profile write root must not be empty");
  const profile = parseVerificationProfile(raw);
  const text = serializeVerificationProfile(profile);
  const file = verificationProfilePath(root);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
  assert(existsSync(file), "verification profile must exist after write");
  assert(statSync(file).size <= MAX_PROFILE_BYTES, "written profile must stay bounded");
  return profile;
}

export function withTerminal(
  profile: VerificationProfile | null,
  manifest: TargetManifest,
): VerificationProfile | null {
  assert(manifest.version === 1, "a terminal belongs to a target");
  if (manifest.entryPort !== null || profile?.shell.enabled === true) return profile;
  const shell = {
    enabled: true, defaultService: TERMINAL_SERVICE, allowedServices: [TERMINAL_SERVICE],
  };
  const open = parseVerificationProfile({ version: 1, shell });
  assert(open.shell.enabled, "an application without a port is always used in its terminal");
  return profile === null ? open : { ...profile, shell: open.shell };
}

export function shellServiceAllowed(profile: VerificationProfile, service: string): boolean {
  assert(profile.version === 1, "shell allow check needs a profile");
  assert(service.length > 0, "shell service must not be empty");
  return profile.shell.enabled && profile.shell.allowedServices.includes(service);
}
